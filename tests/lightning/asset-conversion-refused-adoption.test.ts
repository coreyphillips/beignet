/**
 * #2366: a conversion whose adoption is refused for good once its
 * candidate is in a block at its lock depth holds the channel, instead of
 * leaving it listed NORMAL and usable on the parent the candidate spent.
 *
 * A refusal is final when a rule of the record writer refuses: at the dry
 * run before our lock, or at the adoption when the rules refuse dry after
 * the append. From it, at that side:
 * - the channel is held by the conversion hold (#2151 Step 5b): ERRORED
 *   with its balances, no usable HTLC, the conversion listed held;
 * - a local add and the peer's add are refused with the hold's text;
 * - the host is not asked to verify again, and no dry run runs;
 * - it survives a restart (the `conversion-adoption-refused` row);
 * - a force close takes the candidate's exit, whose claims build as before;
 * - the candidate leaving the chain gives the channel back as it was (the
 *   `conversion-refused-left` row), and its return at depth holds it again.
 * A refusal that can clear (an append whose rules pass) holds nothing, and
 * a conversion that adopts is unchanged.
 *
 * The refusal is staged two ways: a stub of the record writer's rules on
 * both pairs, and, for a plain parent converting to an asset, the probe's
 * fresh plain final channel whose acceptor holds nothing (#2365's reserve
 * case), which is skipped once that case no longer refuses at adoption.
 */
import { expect } from 'chai';
import { mnemonicToSeedSync } from 'bip39';
import { Transaction, payments } from 'bitcoinjs-lib';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { CONVERSION_LOCK_TEXTS } from '../../src/lightning/channel/asset-conversion-lock';
import {
	ChannelState,
	DEFAULT_CHANNEL_CONFIG,
	type IChannelConfig
} from '../../src/lightning/channel/types';
import { deriveV2ChannelId } from '../../src/lightning/channel/validation';
import { getPublicKey } from '../../src/lightning/crypto/ecdh';
import { FeatureFlags } from '../../src/lightning/features/flags';
import { bip32RootFromSeed } from '../../src/lightning/keys/wallet-keys';
import {
	decodeAcceptChannel2Message,
	decodeOpenChannel2Message
} from '../../src/lightning/message/dual-funding';
import {
	BEIGNET_CUSTOM_MESSAGE_TYPE,
	BeignetCustomSubtype,
	encodeCustomMessage
} from '../../src/lightning/message/custom';
import type { IFundingProvider } from '../../src/lightning/node/types';
import { finalBranchReaders } from '../../src/lightning/storage/final-branch-readers';
import { checkedFinalConversions } from '../../src/lightning/storage/final-conversion-exits';
import type { FinalFundingWitnessSigner } from '../../src/lightning/storage/final-opening-funding';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { electrumScriptHash } from './helpers/auxiliary-chain';
import {
	announce,
	finalTestNode,
	type IFinalTestNode,
	type ProviderOf
} from './helpers/asset-conversion-node';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { kindsOf, MessageType } from './helpers/conversion-funding';
import { conversionEvents } from './helpers/conversion-signing';
import {
	conversionPair,
	type IConversionPair
} from './helpers/conversion-managers';
import {
	adoptBoth,
	adopted,
	callsOf,
	deliverNow,
	DIRECTION,
	laggingProof,
	LOCK_BASE_TEXTS,
	LOCK_TEXTS,
	listingOf,
	lockBoth,
	lockRun,
	lockSide,
	outcome,
	PAIRS,
	paymentOf,
	payIn,
	reportsOf,
	settleLong,
	warnings,
	type ILockRun
} from './helpers/conversion-lock';
import {
	candidateConfirmed,
	candidateTx,
	DESTINATION,
	dispatcher,
	forceExit,
	listedState,
	parentOutpoint,
	spent
} from './helpers/conversion-two-exits';
import {
	generateFinalGeneration,
	type FinalGeneration
} from './helpers/final-generation';
import { walletSigner } from './helpers/final-update-pair';

/** The hold's text (#2366), exact. */
const HELD = 'Asset conversion funding confirmed but its adoption was refused';
/** The stub's refusal of the record writer's rules. */
const RULE = 'planted rule refusal';
/** #2365's refusal at adoption of the 0-balance acceptor. */
const RESERVE =
	LOCK_TEXTS.adoptionRefused + 'Channel type seed reserve does not verify';
const REFUSED_ROW = 'conversion-adoption-refused';
const LEFT_ROW = 'conversion-refused-left';

const other = (i: 0 | 1): 0 | 1 => (1 - i) as 0 | 1;

type Store = Record<string, unknown>;

/** Side i's record writer refuses its rules, dry and at the append, from now on. */
function refuseRules(r: Pick<ILockRun, 'p'>, i: 0 | 1, text = RULE): void {
	const store = r.p.stores[i] as unknown as Store;
	store.checkFinalChannelType = (): never => {
		throw new Error(text);
	};
	store.appendFinalChannelType = (): never => {
		throw new Error(text);
	};
}

/**
 * The run as payIn reads it to offer in the parent's type, since nothing
 * adopted: payIn offers in NEW_TYPE[kind], so the other pair's kind names
 * the parent's type.
 */
const parentKind = (r: ILockRun): ILockRun =>
	({ ...r, kind: r.kind === 'plain' ? 'asset' : 'plain' }) as ILockRun;

/** Side i offers an HTLC in the parent's type: undefined when it went, else the refusal. */
const addLocal = (
	r: ILockRun,
	i: 0 | 1,
	tag: string
): Promise<string | undefined> =>
	payIn(parentKind(r), i, paymentOf(tag + ' ' + i).hash);

/** The peer's add, in the parent's type, delivered to side i: the warnings side i sent. */
async function addFromPeer(r: ILockRun, i: 0 | 1): Promise<string[]> {
	const body = Buffer.concat([r.p.channelId, Buffer.alloc(96)]);
	const message =
		r.kind === 'plain'
			? { type: MessageType.UPDATE_ADD_HTLC, payload: body }
			: {
					type: BEIGNET_CUSTOM_MESSAGE_TYPE,
					payload: encodeCustomMessage(BeignetCustomSubtype.ASSET_UPDATE, body)
			  };
	const mark = r.p.link.sent.length;
	deliverNow(r, i, [message]);
	await settleLong(r.p);
	return warnings(r, i, mark);
}

/** Side i's listing as the hold changes it, with the conversion's held flag. */
function heldListing(
	r: ILockRun,
	i: 0 | 1
): ReturnType<typeof listingOf> & { held: unknown } {
	const info = r.p.managers[i].finalOpeningInfo(r.p.channelId)[0];
	return { ...listingOf(r, i), held: info?.conversion?.held };
}

/** The listing a hold makes of `before`. */
const heldOf = (
	before: ReturnType<typeof heldListing>
): ReturnType<typeof heldListing> => ({
	...before,
	state: ChannelState.ERRORED,
	htlcUsable: false,
	held: true
});

/** Side i's host verify calls so far. */
const verifies = (r: ILockRun, i: 0 | 1): number =>
	callsOf(r, i, 'verifyConversionFunding').length;

/** Side i's conversion rows of the hold. */
const holdRows = (r: ILockRun, i: 0 | 1): string[] =>
	kindsOf(r.p, i).filter((k) => k === REFUSED_ROW || k === LEFT_ROW);

/** Both sides refused with the candidate at its lock depth, both held: the listings before the refusal. */
async function refusedBoth(
	r: ILockRun,
	text = LOCK_TEXTS.adoptionRefused + RULE
): Promise<[ReturnType<typeof heldListing>, ReturnType<typeof heldListing>]> {
	const before: [
		ReturnType<typeof heldListing>,
		ReturnType<typeof heldListing>
	] = [heldListing(r, 0), heldListing(r, 1)];
	for (const i of [r.G, r.K]) expect(await lockSide(r, i)).to.equal('ok');
	for (const i of [0, 1] as const) {
		expect(
			reportsOf(r, i, LOCK_TEXTS.adoptionRefused),
			'side ' + i + ' refused'
		).to.deep.equal([text]);
		expect(adopted(r, i), 'side ' + i + ' adopted nothing').to.equal(false);
	}
	return before;
}

/**
 * Each of `sides` is held: its listing and its own add, then the peer's
 * add, each on a connection of its own, since a held side disconnects its
 * peer once. The pair ends connected.
 */
async function expectHeld(
	r: ILockRun,
	sides: readonly (0 | 1)[],
	before: readonly ReturnType<typeof heldListing>[],
	tag: string
): Promise<void> {
	for (const i of sides) {
		expect(
			heldListing(r, i),
			tag + ': side ' + i + ' lists held'
		).to.deep.equal(heldOf(before[i]));
		expect(
			await addLocal(r, i, tag),
			tag + ': side ' + i + ' refuses its own add'
		).to.equal(HELD);
	}
	for (const i of sides) {
		await r.p.reconnect();
		expect(
			await addFromPeer(r, i),
			tag + ': side ' + i + " refuses the peer's add"
		).to.deep.equal([HELD]);
	}
	await r.p.reconnect();
}

describe('A conversion refused at adoption after its funding holds the channel (#2366)', function () {
	this.timeout(240000);
	const s = scratch('conversion-refused-adoption-');
	afterEach(() => s.release());

	it('H0. the source exports the hold text exactly', () => {
		expect(
			(CONVERSION_LOCK_TEXTS as Record<string, string>).refusedHeld
		).to.equal(HELD);
	});

	for (const kind of PAIRS) {
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it("H1. a rule refusal at both sides with the candidate at its lock depth: both list the channel held and refuse an add at either side, their own and the peer's, with the hold text; the host is asked nothing more", async () => {
				const r = await lockRun(s, kind);
				for (const i of [0, 1] as const) refuseRules(r, i);
				const before = await refusedBoth(r);
				for (const i of [0, 1] as const) {
					expect(holdRows(r, i), 'side ' + i + ' row').to.deep.equal([
						REFUSED_ROW
					]);
					expect(reportsOf(r, i, HELD), 'reported once').to.deep.equal([HELD]);
				}
				await expectHeld(r, [0, 1], before, 'H1');
				const asked = [verifies(r, 0), verifies(r, 1)];
				r.chain.extend(r.chain.tipHeight + 5);
				for (const i of [0, 1] as const) {
					expect(await lockSide(r, i)).to.equal('ok');
					expect(verifies(r, i), 'side ' + i + ' asks nothing').to.equal(
						asked[i]
					);
					expect(
						reportsOf(r, i, LOCK_TEXTS.adoptionRefused),
						'side ' + i + ' reports once'
					).to.have.length(1);
				}
				// The chain watcher's report of the parent spent by the candidate is
				// its successor still, and changes nothing.
				for (const i of [0, 1] as const) {
					expect(
						spent(r, i, candidateTx(r), r.height, parentOutpoint(r)),
						'side ' + i + ': no chain action'
					).to.deep.equal([]);
					expect(heldListing(r, i), 'still held').to.deep.equal(
						heldOf(before[i])
					);
				}
			});

			it('H2. the adoption site: a side whose rules pass dry and refuse at the adoption is held; its peer waits, not held', async () => {
				const r = await lockRun(s, kind);
				const a = r.G;
				const store = r.p.stores[a] as unknown as Store;
				const check = store.checkFinalChannelType as (
					...x: unknown[]
				) => unknown;
				let dry = 0;
				store.checkFinalChannelType = function (
					this: unknown,
					...x: unknown[]
				): unknown {
					if (dry++ === 0) return check.apply(this, x);
					throw new Error(RULE);
				};
				store.appendFinalChannelType = (): never => {
					throw new Error('planted append refusal');
				};
				const before = [heldListing(r, 0), heldListing(r, 1)];
				await lockBoth(r, other(a));
				const b = other(a);
				expect(adopted(r, a)).to.equal(false);
				expect(reportsOf(r, a, LOCK_TEXTS.adoptionRefused)).to.deep.equal([
					LOCK_TEXTS.adoptionRefused + 'planted append refusal'
				]);
				expect(holdRows(r, a)).to.deep.equal([REFUSED_ROW]);
				await expectHeld(r, [a], before, 'H2');
				expect(adopted(r, b), 'the peer waits').to.equal(false);
				expect(holdRows(r, b), 'the peer writes nothing').to.deep.equal([]);
				expect(heldListing(r, b), 'the peer is not held').to.deep.equal(
					before[b]
				);
				// A record that adopts the candidate ends the refusal in the hold's
				// read, though no lock path writes one while it stands.
				delete store.checkFinalChannelType;
				delete store.appendFinalChannelType;
				const readers = finalBranchReaders(r.p.stores[a])!;
				r.p.stores[a].appendFinalChannelType(
					r.p.id,
					readers.conversionTypeInput(r.p.id, r.digest),
					r.p.roots[a]
				);
				expect(adopted(r, a), 'a record adopts it').to.equal(true);
				expect(
					readers.conversionAdoptionRefused(r.p.id),
					'no refusal stands'
				).to.equal(false);
				expect(readers.conversionHeld(r.p.id), 'not held').to.equal(false);
			});

			it('H3. a restart keeps both sides held', async () => {
				const r = await lockRun(s, kind);
				for (const i of [0, 1] as const) refuseRules(r, i);
				const before = await refusedBoth(r);
				for (const i of [0, 1] as const) {
					await r.p.restart(i);
					r.p.managers[i].handleNewBlock(r.chain.tipHeight);
					r.p.managers[i].restoreFinalOpeningBroadcasts();
					await settleLong(r.p);
					// Right after the start the last sighting is the refusal's
					// height at the lock depth: an absence at that tip is lagging.
					expect(await lockSide(r, i, { height: undefined })).to.equal('ok');
					expect(holdRows(r, i), 'an absence after the start').to.deep.equal([
						REFUSED_ROW
					]);
				}
				await r.p.reconnect();
				await expectHeld(r, [0, 1], before, 'H3');
				for (const i of [0, 1] as const) {
					const asked = verifies(r, i);
					expect(await lockSide(r, i)).to.equal('ok');
					expect(verifies(r, i), 'nothing asked after the start').to.equal(
						asked
					);
					expect(holdRows(r, i)).to.deep.equal([REFUSED_ROW]);
				}
			});

			it('H3b. a start whose rules now pass ends the refusal and gives the channel back; the next observations at the lock depth adopt at both sides', async () => {
				const r = await lockRun(s, kind);
				for (const i of [0, 1] as const) refuseRules(r, i);
				const before = await refusedBoth(r);
				for (const i of [0, 1] as const) {
					const store = r.p.stores[i] as unknown as Store;
					delete store.checkFinalChannelType;
					delete store.appendFinalChannelType;
					await r.p.restart(i);
					r.p.managers[i].handleNewBlock(r.chain.tipHeight);
					r.p.managers[i].restoreFinalOpeningBroadcasts();
					await settleLong(r.p);
				}
				await r.p.reconnect();
				for (const i of [0, 1] as const) {
					expect(holdRows(r, i), 'side ' + i + ' rows').to.deep.equal([
						REFUSED_ROW,
						LEFT_ROW
					]);
					expect(heldListing(r, i), 'side ' + i + ' given back').to.deep.equal(
						before[i]
					);
				}
				await lockBoth(r, r.G);
				for (const i of [0, 1] as const)
					expect(adopted(r, i), 'side ' + i + ' adopts').to.equal(true);
			});

			for (const side of ['giver', 'taker'] as const)
				it(`H4 (${side}). a force close from held takes the candidate's exit, lists FORCE_CLOSED, and its claims build`, async () => {
					const r = await lockRun(s, kind);
					for (const i of [0, 1] as const) refuseRules(r, i);
					const before = await refusedBoth(r);
					const i = side === 'giver' ? r.G : r.K;
					expect(heldListing(r, i), 'held').to.deep.equal(heldOf(before[i]));
					candidateConfirmed(r, i, r.height);
					await settleLong(r.p);
					const mark = r.p.broadcasts[i].length;
					expect(forceExit(r, i), 'the force close').to.deep.equal({
						ok: true,
						branch: 'candidate'
					});
					expect(listedState(r, i)).to.equal(ChannelState.FORCE_CLOSED);
					const exit = Transaction.fromBuffer(
						r.p.broadcasts[i].slice(mark).at(-1)!
					);
					expect(
						Buffer.from(exit.ins[0].hash).reverse().toString('hex'),
						'the exit spends the candidate'
					).to.equal(r.cand);
					const claims = dispatcher(r.p.stores[i], r.p.roots[i])(
						r.p.channelId,
						exit,
						DESTINATION,
						10
					);
					expect(claims.length, 'its claims build').to.be.greaterThan(0);
					// After the force close an absence never ends the hold.
					expect(
						await lockSide(r, i, {
							height: undefined,
							tip: r.chain.tipHeight + 3
						})
					).to.equal('ok');
					expect(
						holdRows(r, i),
						'an absence after the force close'
					).to.deep.equal([REFUSED_ROW]);
				});

			it('H5. the candidate reorganised out gives the channel back as it was (a lagging view does not); back at its depth it is held again', async () => {
				const r = await lockRun(s, kind);
				for (const i of [0, 1] as const) refuseRules(r, i);
				const released = [
					await addLocal(r, 0, 'H5 released'),
					await addLocal(r, 1, 'H5 released')
				];
				const before = await refusedBoth(r);
				// A lagging view, at no block height at the tip of the refusal,
				// changes nothing.
				for (const i of [0, 1] as const)
					expect(await lockSide(r, i, { height: undefined })).to.equal('ok');
				for (const i of [0, 1] as const) {
					expect(holdRows(r, i), 'lagging').to.deep.equal([REFUSED_ROW]);
					expect(heldListing(r, i), 'still held').to.deep.equal(
						heldOf(before[i])
					);
				}
				r.chain.vanish(r.cand);
				r.chain.extend(r.chain.tipHeight + 1);
				for (const i of [0, 1] as const) {
					expect(
						await lockSide(r, i, { height: undefined }),
						'side ' + i + ' sees it gone'
					).to.equal('ok');
					r.p.managers[i].observeFinalFunding(r.p.id, r.cand, undefined, false);
					r.p.managers[i].forgetFinalFundingConfirmation(r.p.channelId, r.cand);
				}
				await settleLong(r.p);
				for (const i of [0, 1] as const) {
					expect(holdRows(r, i)).to.deep.equal([REFUSED_ROW, LEFT_ROW]);
					expect(heldListing(r, i), 'listed as before').to.deep.equal(
						before[i]
					);
					expect(await addLocal(r, i, 'H5 back'), 'refused as before').to.equal(
						released[i]
					);
				}
				for (const i of [0, 1] as const) {
					await r.p.reconnect();
					expect(
						await addFromPeer(r, i),
						"the peer's add refused as before"
					).to.deep.equal([LOCK_BASE_TEXTS.releasedUpdate]);
				}
				await r.p.reconnect();
				r.chain.include(r.cand, r.height + 2, r.chain.tipHeight + r.depth + 2);
				for (const i of [0, 1] as const)
					expect(
						await lockSide(r, i, { height: r.height + 2 }),
						'side ' + i + ' sees it back'
					).to.equal('ok');
				for (const i of [0, 1] as const)
					expect(holdRows(r, i)).to.deep.equal([
						REFUSED_ROW,
						LEFT_ROW,
						REFUSED_ROW
					]);
				await expectHeld(r, [0, 1], before, 'H5 again');
			});

			it('H5b. an absence at a tip below the highest seen is a lagging view and keeps the hold; one above it ends the hold', async () => {
				const r = await lockRun(s, kind);
				for (const i of [0, 1] as const) refuseRules(r, i);
				const i = r.G;
				const tip = r.chain.tipHeight;
				// A view at a higher tip that proves the candidate below its lock
				// depth: no dry run, and the highest tip seen moves up.
				expect(
					await lockSide(r, i, {
						prove: laggingProof(r, r.chain.hashAt(r.height), 1),
						tip: tip + 5
					})
				).to.equal('ok');
				expect(holdRows(r, i), 'not at depth').to.deep.equal([]);
				expect(await lockSide(r, i, { tip })).to.equal('ok');
				expect(holdRows(r, i), 'refused at depth').to.deep.equal([REFUSED_ROW]);
				expect(
					await lockSide(r, i, { height: undefined, tip: tip + 2 })
				).to.equal('ok');
				expect(holdRows(r, i), 'a lower tip').to.deep.equal([REFUSED_ROW]);
				expect(
					await lockSide(r, i, { height: undefined, tip: tip + 6 })
				).to.equal('ok');
				expect(holdRows(r, i), 'a higher tip').to.deep.equal([
					REFUSED_ROW,
					LEFT_ROW
				]);
			});

			it('H8. the scope takes no local lock row while a refusal stands, no end with none standing, and one refusal at a time', async () => {
				const r = await lockRun(s, kind);
				const i = r.G;
				const released = conversionEvents(r.p.stores[i], r.p.id);
				const parse = (rows: unknown[]): string =>
					outcome((): unknown => checkedFinalConversions(rows));
				const INVALID = 'throws: Invalid conversion exits';
				const block = r.chain.hashAt(r.height);
				const refused = {
					kind: REFUSED_ROW,
					digest: r.digest,
					blockHash: block,
					height: r.height
				};
				const left = { kind: LEFT_ROW, digest: r.digest };
				const local = {
					kind: 'conversion-lock',
					digest: r.digest,
					event: {
						kind: 'local',
						blockHash: block,
						terms: {
							channelId: r.p.id,
							txid: r.cand,
							outputIndex: r.candIndex,
							finalDigest: r.digest,
							minimumDepth: r.depth
						}
					},
					blockHeight: r.height
				};
				expect(parse([...released, local]), 'a local').to.equal('ok');
				expect(parse([...released, refused]), 'a refusal').to.equal('ok');
				expect(
					parse([...released, refused, left, refused]),
					'a refusal after an end'
				).to.equal('ok');
				expect(
					parse([...released, refused, left, local]),
					'a local after an end'
				).to.equal('ok');
				expect(
					parse([...released, refused, local]),
					'a local while refused'
				).to.equal(INVALID);
				expect(parse([...released, left]), 'an end with none').to.equal(
					INVALID
				);
				expect(
					parse([...released, refused, refused]),
					'a second refusal'
				).to.equal(INVALID);
				// The lock's writer refuses a local while one stands, through the
				// parse.
				refuseRules(r, i);
				expect(await lockSide(r, i)).to.equal('ok');
				expect(holdRows(r, i)).to.deep.equal([REFUSED_ROW]);
				expect(
					outcome((): void =>
						finalBranchReaders(r.p.stores[i])!.recordFinalConversionLock(
							r.p.id,
							r.digest,
							local.event as never,
							r.height
						)
					),
					'the writer'
				).to.equal(INVALID);
			});

			it('H6. a refusal that can clear holds nothing: an append whose rules pass is retried and adopts', async () => {
				const r = await lockRun(s, kind);
				const b = r.K;
				const store = r.p.stores[b] as unknown as Store;
				const original = store.appendFinalChannelType;
				store.appendFinalChannelType = (): never => {
					throw new Error('planted write refusal');
				};
				const before = heldListing(r, b);
				await lockBoth(r, r.G);
				expect(adopted(r, b)).to.equal(false);
				expect(holdRows(r, b), 'no hold row').to.deep.equal([]);
				expect(heldListing(r, b), 'not held').to.deep.equal(before);
				store.appendFinalChannelType = original;
				await lockSide(r, b);
				expect(adopted(r, b), 'the next observation adopts').to.equal(true);
				expect(reportsOf(r, b, HELD)).to.deep.equal([]);
			});

			it('H6b. a missing root or a record input that does not read holds nothing at the dry run; with both back the next observation adopts', async () => {
				const r = await lockRun(s, kind);
				const a = r.G;
				const runtime = (
					r.p.managers[a] as unknown as {
						config: { finalOpening: { root?: unknown } };
					}
				).config.finalOpening;
				const root = runtime.root;
				const before = heldListing(r, a);
				runtime.root = undefined;
				expect(await lockSide(r, a)).to.equal('ok');
				expect(reportsOf(r, a, LOCK_TEXTS.adoptionRefused)).to.deep.equal([
					LOCK_TEXTS.adoptionRefused + CONVERSION_LOCK_TEXTS.noRoot
				]);
				expect(holdRows(r, a), 'no root: no hold row').to.deep.equal([]);
				expect(heldListing(r, a), 'no root: not held').to.deep.equal(before);
				runtime.root = root;
				const store = r.p.stores[a] as unknown as Store;
				store.conversionTypeInput = (): never => {
					throw new Error('planted input refusal');
				};
				r.chain.extend(r.chain.tipHeight + 1);
				expect(await lockSide(r, a)).to.equal('ok');
				expect(
					reportsOf(r, a, LOCK_TEXTS.adoptionRefused),
					'the input refusal reported'
				).to.include(LOCK_TEXTS.adoptionRefused + 'planted input refusal');
				expect(holdRows(r, a), 'no input: no hold row').to.deep.equal([]);
				expect(heldListing(r, a), 'no input: not held').to.deep.equal(before);
				delete store.conversionTypeInput;
				await lockBoth(r, a);
				expect(adopted(r, a), 'the next observation adopts').to.equal(true);
				expect(reportsOf(r, a, HELD)).to.deep.equal([]);
			});

			it('H6c. a missing root at the adoption holds nothing; with the root back the next observation adopts', async () => {
				const r = await lockRun(s, kind);
				const a = r.G;
				const b = other(a);
				const runtime = (
					r.p.managers[a] as unknown as {
						config: { finalOpening: { root?: unknown } };
					}
				).config.finalOpening;
				const root = runtime.root;
				const before = heldListing(r, a);
				expect(await lockSide(r, a)).to.equal('ok');
				runtime.root = undefined;
				expect(await lockSide(r, b)).to.equal('ok');
				await settleLong(r.p);
				expect(adopted(r, b), 'the peer adopts').to.equal(true);
				expect(adopted(r, a), 'refused at the adoption').to.equal(false);
				expect(reportsOf(r, a, LOCK_TEXTS.adoptionRefused)).to.deep.equal([
					LOCK_TEXTS.adoptionRefused + CONVERSION_LOCK_TEXTS.noRoot
				]);
				expect(holdRows(r, a), 'no hold row').to.deep.equal([]);
				expect(heldListing(r, a), 'not held').to.deep.equal(before);
				runtime.root = root;
				expect(await lockSide(r, a)).to.equal('ok');
				expect(adopted(r, a), 'the next observation adopts').to.equal(true);
				expect(reportsOf(r, a, HELD)).to.deep.equal([]);
			});

			it('H7. a conversion that adopts is unchanged: no hold row, no hold report, one verify per side, and each side listed as an adopted channel', async () => {
				const r = await lockRun(s, kind);
				await adoptBoth(r);
				for (const i of [0, 1] as const) {
					expect(holdRows(r, i)).to.deep.equal([]);
					expect(reportsOf(r, i, HELD)).to.deep.equal([]);
					expect(verifies(r, i), 'side ' + i + ' verified once').to.equal(1);
					const listed = heldListing(r, i);
					expect(listed.state).to.not.equal(ChannelState.ERRORED);
					expect(listed.held).to.equal(undefined);
				}
			});
		});
	}

	it("Z1. the probe's fresh plain channel whose acceptor holds nothing, to an asset: refused at adoption at both sides (#2365), both are held, refuse an add at either side, and the giver's force close takes the candidate's exit", async function () {
		const p = livePair(s);
		p.nodes[0].node.openChannelV2(p.nodeIds[1], {
			finalTaproot: true,
			...AMOUNTS
		});
		await p.pump();
		const id = channelIdOf(p);
		takeDown(await readyOver(s, p, id));
		const existing = {
			id,
			stores: p.stores,
			roots: p.roots,
			nodeIds: p.nodeIds
		};
		let r: ILockRun;
		try {
			r = await lockRun(s, 'plain', { existing });
		} catch (error) {
			// Once #2365 refuses this conversion at its start it is never
			// released, so it never reaches its adoption; the stub cases above
			// keep the hold covered.
			const released = ([0, 1] as const).some((i): boolean =>
				kindsOf(
					{ stores: p.stores, id } as unknown as IConversionPair,
					i
				).includes('conversion-released')
			);
			if (!released) this.skip();
			throw error;
		}
		const before = [heldListing(r, 0), heldListing(r, 1)];
		for (const i of [r.G, r.K]) expect(await lockSide(r, i)).to.equal('ok');
		const refused = [0, 1].map((i): string[] =>
			reportsOf(r, i as 0 | 1, LOCK_TEXTS.adoptionRefused)
		);
		// Once #2365 changes the reserve rule this channel no longer reaches a
		// refused adoption; the stub cases above keep the hold covered.
		if (!refused.every((t): boolean => t.includes(RESERVE))) this.skip();
		for (const i of [0, 1] as const)
			expect(holdRows(r, i)).to.deep.equal([REFUSED_ROW]);
		await expectHeld(r, [0, 1], before, 'Z1');
		candidateConfirmed(r, r.G, r.height);
		await settleLong(r.p);
		expect(forceExit(r, r.G)).to.deep.equal({ ok: true, branch: 'candidate' });
		expect(listedState(r, r.G)).to.equal(ChannelState.FORCE_CLOSED);
	});
});

// ---------------------------------------------------------------------------
// The probe's live plain opening: the opener funds 400000 from one coin, the
// acceptor contributes nothing. On this base both sides run a config that
// fits the asset type (at most 83 accepted HTLCs; the dust limit is 354 by
// default), so the channel can convert.
// ---------------------------------------------------------------------------

const AMOUNTS = {
	fundingSatoshis: 400_000n,
	fundingFeeratePerkw: 1000,
	commitmentFeeratePerkw: 1000
};
const FIT_CONFIG: IChannelConfig = {
	...DEFAULT_CHANNEL_CONFIG,
	dustLimitSatoshis: 354n,
	maxAcceptedHtlcs: 83
};

interface IWire {
	from: 0 | 1;
	type: number;
	payload: Buffer;
}

type Root = ReturnType<typeof bip32RootFromSeed>;

interface ILivePair {
	nodes: [IFinalTestNode, IFinalTestNode];
	stores: [SqliteStorage, SqliteStorage];
	roots: [Root, Root];
	nodeIds: [string, string];
	sent: IWire[];
	pump(): Promise<void>;
}

function livePair(s: Scratch, generation: FinalGeneration = 6): ILivePair {
	const dir = mkdtempSync(join(tmpdir(), 'refused-adoption-'));
	const key = Buffer.alloc(32, 7);
	const script = payments.p2wpkh({ pubkey: getPublicKey(key) }).output!;
	const coin = new Transaction();
	coin.addInput(Buffer.alloc(32, 9), 0);
	coin.addOutput(script, 500_000);
	const sent: IWire[] = [];
	const wallets = [0, 1].map((i): { mnemonic: string; db: SqliteStorage } => {
		const fresh = generateFinalGeneration(generation);
		return {
			mnemonic: fresh.mnemonic,
			db: SqliteStorage.createFinalWallet(join(dir, i + '.db'), fresh.binding)
		};
	});
	const provider =
		(i: 0 | 1): ProviderOf =>
		(chain, backend): IFundingProvider => {
			chain.seed(coin);
			// The node reads a v2 input's coin through listUnspent.
			Object.assign(backend, {
				async listUnspent(hash: string): Promise<unknown[]> {
					return chain
						.history(hash)
						.flatMap(({ txid, height }): unknown[] =>
							chain
								.transaction(txid)!
								.outs.flatMap((out, outputIndex): unknown[] =>
									electrumScriptHash(out.script) === hash &&
									chain.output(txid, outputIndex)
										? [{ txid, outputIndex, height, valueSat: out.value }]
										: []
								)
						);
				}
			});
			const unexpected = async (): Promise<never> => {
				throw Error('Unexpected funding call');
			};
			const coinInput = {
				prevTx: coin.toBuffer(),
				prevOutputIndex: 0,
				value: 500_000n,
				sequence: 0xfffffffd,
				signWitness: (): Buffer[] => {
					throw Error('The final opening signs through its store');
				}
			};
			return {
				buildFundingTransaction: unexpected,
				broadcastTransaction: async (hex): Promise<string> =>
					backend.broadcastTransaction(hex),
				resolveFinalOpeningInputs:
					async (): Promise<FinalFundingWitnessSigner> =>
						i === 0
							? walletSigner(key, 0, [])
							: (_tx, indices): Buffer[][] => {
									expect(indices).to.deep.equal([]);
									return [];
							  },
				supportsFixedOutputFees: (): boolean => true,
				sponsorCoinsReady: (): number => 1_000_000,
				...(i === 0 && {
					selectDualFundingInputs: async (): Promise<{
						inputs: (typeof coinInput)[];
						changeScript: Buffer;
					}> => ({ inputs: [coinInput], changeScript: script })
				})
			};
		};
	const nodes = ([0, 1] as const).map((i): IFinalTestNode => {
		const n = finalTestNode(generation, {
			wallet: wallets[i],
			provider: provider(i)
		});
		(
			n.node.getChannelManager() as unknown as {
				config: { localConfig?: IChannelConfig };
			}
		).config.localConfig = FIT_CONFIG;
		n.node.on('message:outbound', (_peer, type, payload): void => {
			sent.push({ from: i, type, payload });
		});
		return n;
	}) as [IFinalTestNode, IFinalTestNode];
	for (const i of [0, 1] as const)
		announce(
			nodes[1 - i].node,
			FeatureFlags.fromBuffer(nodes[i].node.getLocalFeatures().toBuffer())
		);
	let delivered = 0;
	const pair: ILivePair = {
		nodes,
		stores: [wallets[0].db, wallets[1].db],
		roots: wallets.map(
			(w): Root => bip32RootFromSeed(mnemonicToSeedSync(w.mnemonic))
		) as [Root, Root],
		nodeIds: [nodes[0].node.getNodeId(), nodes[1].node.getNodeId()],
		sent,
		async pump(): Promise<void> {
			for (let idle = 0; idle < 3; ) {
				if (delivered === sent.length) {
					idle++;
					await new Promise<void>((done): void => {
						setImmediate(done);
					});
					continue;
				}
				idle = 0;
				const m = sent[delivered++];
				nodes[1 - m.from].node.handlePeerMessage(
					nodes[m.from].node.getNodeId(),
					m.type,
					m.payload
				);
			}
		}
	};
	s.closing((): void => {
		for (const n of nodes) n.close();
		for (const w of wallets) w.db.close();
		rmSync(dir, { recursive: true, force: true });
	});
	return pair;
}

/** The v2 channel id of the opening on the wire. */
function channelIdOf(p: ILivePair): string {
	const raw = (type: MessageType): Buffer => {
		const m = p.sent.find((w): boolean => w.type === type);
		if (!m) throw new Error('fixture: no ' + MessageType[type]);
		return m.payload;
	};
	const open = decodeOpenChannel2Message(raw(MessageType.OPEN_CHANNEL2));
	const accept = decodeAcceptChannel2Message(raw(MessageType.ACCEPT_CHANNEL2));
	return deriveV2ChannelId(
		open.revocationBasepoint,
		accept.revocationBasepoint
	).toString('hex');
}

/** The live stores under the conversion pair's managers, ready at both sides. */
async function readyOver(
	s: Scratch,
	p: ILivePair,
	id: string
): Promise<IConversionPair> {
	for (const n of p.nodes) n.node.destroy();
	const pair = await conversionPair(s, 'plain', {
		existing: { id, stores: p.stores, roots: p.roots, nodeIds: p.nodeIds }
	});
	expect([pair.ready(0), pair.ready(1)], 'ready').to.deep.equal([true, true]);
	return pair;
}

function takeDown(pair: IConversionPair): void {
	for (const [i, m] of pair.managers.entries()) {
		m.handlePeerDisconnected(pair.nodeIds[1 - i]);
		m.stopAssetOpenings();
		m.removeAllListeners();
	}
}
