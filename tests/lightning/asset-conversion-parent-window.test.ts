/**
 * #2151 Step 5b, contract sections 1, 2, 3 and 8 with amendment v1.1
 * items 4, 5 and 12 and v1.2 items 9 and 10: the parent through the
 * reorganisation window.
 *
 * - Lineage (1): a spend of one of the channel's fundings by the next
 *   funding on the latest record's ancestor chain is not a close, through
 *   the watch and at a direct handleFundingSpent (with and without the
 *   spent outpoint), live and after a restart; a sibling is not lineage;
 *   no record reads one row count.
 * - Every earlier funding is watched at each start (2): the opening parent
 *   by its own watch; a plain splice parent, an asset splice parent and a
 *   grandparent each once, at the opening's depth; a commitment on the
 *   parent is still claimed by its branch.
 * - Exits after adoption (3): the three expected-green pins.
 * - No rebroadcast of the opening's funding with a record (8).
 *
 * Fixtures: the opening parent is a full pair (lockRun). The asset splice
 * parent is a full pair over a spliced asset channel (the conversion runs
 * over it). A full pair cannot convert over a plain splice parent at the
 * base ("Conversion parent differs from the current ledger's
 * commitments"), so the plain splice parent and the two-record chain are
 * 2a records over a real plain splice (plainWire, buildConversion), with
 * managers built over those stores.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import * as bitcoin from 'bitcoinjs-lib';
import {
	ChainWatcher,
	computeScriptHash
} from '../../src/lightning/chain/chain-watcher';
import {
	finalChannelOutputClaims,
	type IFinalOutputClaim
} from '../../src/lightning/chain/final-output-claims';
import type { ChannelManager } from '../../src/lightning/channel/channel-manager';
import { ChannelState } from '../../src/lightning/channel/types';
import { FinalDeviceJournal } from '../../src/lightning/storage/final-device-journal';
import type { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import {
	assetTypePair,
	plainTypePair,
	scratch
} from './helpers/channel-type-pairs';
import {
	appendBoth,
	assetHtlcRound,
	assetReporting,
	buildConversion,
	exitOf,
	openingParent,
	plainHtlcRound,
	typed,
	valueOutputs,
	type IConversion
} from './helpers/channel-type-record';
import { eventOf } from './helpers/conversion-funding';
import {
	conversionPair,
	type IConversionPair
} from './helpers/conversion-managers';
import {
	candidateTx,
	closeOf,
	exitOn,
	forceExit,
	listedState,
	observedBranch,
	SCRIPT,
	storedExitBytes,
	TwoExitBackend,
	writeStoredExitBytes,
	type IExitPair
} from './helpers/conversion-two-exits';
import { plainWire } from './helpers/final-plain-wire';
import {
	adoptBoth,
	adopted,
	DIRECTION,
	LOCK_5B_BASE_TEXTS,
	lineageSpend,
	lockBoth,
	lockRun,
	outcome,
	PAIRS,
	settleLong,
	typeInputOf,
	type ILockRun
} from './helpers/conversion-lock';

const other = (i: 0 | 1): 0 | 1 => (1 - i) as 0 | 1;
/** A height past the 2a fixtures' fundings, for direct spend reports. */
const PAIR_TIP = 600_010;
type Outpoint = { txid: string; outputIndex: number };
const outpointOf = (
	tx: bitcoin.Transaction,
	outputIndex: number
): Outpoint => ({
	txid: tx.getId(),
	outputIndex
});

// ---------------------------------------------------------------------------
// Watches and a chain watcher over a manager
// ---------------------------------------------------------------------------

interface IWatchArgs {
	txid: string;
	index: number;
	depth: number;
	script: Buffer;
	value: number;
	splice?: boolean;
}

/** The final watches manager `m` arms for channel `id` from now on, with every argument. */
function captureWatches(m: ChannelManager, id: string): IWatchArgs[] {
	const out: IWatchArgs[] = [];
	m.on(
		'watch:final-opening',
		(
			cid: Buffer,
			txid: string,
			index: number,
			depth: number,
			script: Buffer,
			value: number,
			splice?: boolean
		) => {
			if (cid.toString('hex') === id)
				out.push({
					txid,
					index,
					depth,
					script: Buffer.from(script),
					value,
					...(splice !== undefined && { splice })
				});
		}
	);
	return out;
}

type ClaimBuilder = (
	id: Buffer,
	parent: bitcoin.Transaction,
	destination: Buffer,
	rate: number,
	trimmed?: (hash: Buffer, htlcId: bigint, preimage?: Buffer) => void
) => IFinalOutputClaim[];

/** The claim dispatcher of a wallet, as the node's chain watcher is given it. */
const dispatcher =
	(
		storage: SqliteStorage,
		root: import('bip32').BIP32Interface
	): ClaimBuilder =>
	(id, parent, destination, rate, trimmed): IFinalOutputClaim[] =>
		finalChannelOutputClaims(
			{ storage, root },
			id,
			parent,
			destination,
			rate,
			undefined,
			trimmed,
			(cid) => storage.loadFinalChannelKind(cid)
		);

interface ISpendWatch {
	/** handleFundingSpent's spending txids for the channel. */
	handled: string[];
	/** funding:spent's spending txids. */
	spent: string[];
	/** Each claim build: the commitment and the claims. */
	built: { parent: string; claims: IFinalOutputClaim[] }[];
	block(height: number): Promise<void>;
	stop(): void;
}

/**
 * A chain watcher on a mock backend over manager `m`, watching one funding
 * output with `history` on its script and no coin left, so a spend scan
 * runs; `build` answers the claims (none by default).
 */
async function spendWatch(
	m: ChannelManager,
	channelId: Buffer,
	watch: IWatchArgs,
	txs: bitcoin.Transaction[],
	history: { txid: string; height: number }[],
	tip: number,
	build: ClaimBuilder = (): IFinalOutputClaim[] => []
): Promise<ISpendWatch> {
	const out: ISpendWatch = {
		handled: [],
		spent: [],
		built: [],
		block: async () => undefined,
		stop: () => undefined
	};
	const backend = new TwoExitBackend();
	for (const tx of txs) backend.setTransaction(tx);
	backend.setHistory(computeScriptHash(watch.script), history);
	const handle = m.handleFundingSpent;
	m.handleFundingSpent = function (
		this: ChannelManager,
		...a: Parameters<ChannelManager['handleFundingSpent']>
	): ReturnType<ChannelManager['handleFundingSpent']> {
		if (a[0].equals(channelId)) out.handled.push(a[1].getId());
		return handle.apply(this, a);
	};
	const watcher = new ChainWatcher({
		backend,
		channelManager: m,
		missingDebounceMs: 0,
		finalOutputClaims: ((...a: Parameters<ClaimBuilder>) => {
			const claims = build(...a);
			out.built.push({ parent: a[1].getId(), claims });
			return claims;
		}) as ClaimBuilder
	} as never);
	watcher.on('error', (): undefined => undefined);
	watcher.on('funding:spent', (cid: Buffer, tx: bitcoin.Transaction) => {
		if (cid.equals(channelId)) out.spent.push(tx.getId());
	});
	await watcher.start();
	const tick = async (): Promise<void> => {
		for (let n = 0; n < 60; n++)
			await new Promise((done) => setImmediate(done));
	};
	backend.newBlock(tip);
	await watcher.watchFinalFundingOutput(
		channelId,
		watch.txid,
		watch.index,
		watch.depth,
		watch.script,
		watch.value,
		watch.splice
	);
	await tick();
	out.block = async (height: number): Promise<void> => {
		backend.newBlock(height);
		await tick();
	};
	out.stop = (): void => {
		watcher.stop();
		m.handleFundingSpent = handle;
	};
	return out;
}

/** The watch arguments of a funding output, at `depth`. */
function watchOf(
	tx: bitcoin.Transaction,
	index: number,
	depth: number,
	splice?: boolean
): IWatchArgs {
	return {
		txid: tx.getId(),
		index,
		depth,
		script: Buffer.from(tx.outs[index].script),
		value: tx.outs[index].value,
		...(splice !== undefined && { splice })
	};
}

/** The parent's funding transaction of a released pair, from its retained exits. */
function parentTx(x: IExitPair, i: 0 | 1): bitcoin.Transaction {
	const exits = eventOf(
		x.p.stores[i],
		x.p.id,
		'conversion-exits'
	) as unknown as {
		parent: { funding: { fundingTxHex: string } };
	};
	return bitcoin.Transaction.fromHex(exits.parent.funding.fundingTxHex);
}

// ---------------------------------------------------------------------------
// The 2a fixtures over a real plain splice
// ---------------------------------------------------------------------------

interface ISplicedPlain {
	p: IConversionPair;
	opening: { tx: bitcoin.Transaction; index: number };
	splice: { tx: bitcoin.Transaction; index: number };
	records: IConversion[];
	/** The peer's commitment on the splice at the first record's state. */
	commitment: bitcoin.Transaction;
}

/**
 * A plain channel spliced once (adopted), with a record to asset over the
 * splice and, with `twoRecords`, a round on the splice first and a second
 * record back to plain over the first record's funding. Managers are built
 * over the stores (a start), with no reestablish.
 */
async function splicedPlain(
	s: ReturnType<typeof scratch>,
	twoRecords = false
): Promise<ISplicedPlain> {
	const pair = plainTypePair(s, 0);
	const { id, devices, stores, sides } = pair;
	const opening = openingParent(stores[0], id);
	const wire = plainWire(stores, sides, id);
	const child = await wire.spliceOut();
	wire.adopt(child);
	wire.destroy();
	const splice = {
		tx: child,
		index: stores[0].loadFinalActiveFunding(id)!.fundingOutputIndex
	};
	// The peer's commitment on the splice at the first record's state. (A
	// plain round on the splice before the record, to revoke it, makes the
	// 2a record refuse "Channel type seed revocations does not verify".)
	const commitment = exitOf(devices[1], id);
	const n = 0;
	const records = [
		buildConversion(devices, id, {
			type: 'asset',
			stateNumber: n,
			parent: splice
		})
	];
	appendBoth(devices, records[0]);
	if (twoRecords) {
		records.push(
			buildConversion(
				devices,
				id,
				{
					type: 'plain',
					stateNumber: n,
					parent: { tx: records[0].tx, index: 0 }
				},
				'asset'
			)
		);
		appendBoth(devices, records[1]);
	}
	const p = await conversionPair(s, 'plain', {
		existing: {
			id,
			stores,
			roots: sides.map((x) => x.root),
			nodeIds: [sides[0].binding.nodeId, sides[1].binding.nodeId]
		},
		connect: false,
		skipDepth: true
	});
	return { p, opening, splice, records, commitment };
}

/**
 * A full pair over an adopted asset splice, converted to plain and
 * confirmed: its parent is the asset splice. `beforeAdoption` reads what
 * only the parent's era offers, such as its exits.
 */
async function splicedAsset(
	s: ReturnType<typeof scratch>,
	beforeAdoption?: (r: ILockRun) => void
): Promise<ILockRun> {
	const spliced = await assetTypePair(s, 0);
	await spliced.p.start();
	await spliced.p.drain();
	await spliced.p.adopt();
	const r = await lockRun(s, 'asset', {
		existing: {
			id: spliced.id,
			stores: spliced.devices.map((d) => d.store),
			roots: spliced.devices.map((d) => d.root),
			nodeIds: [spliced.bindings[0].nodeId, spliced.bindings[1].nodeId]
		}
	});
	const opening = openingParent(r.p.stores[0], r.p.id).tx.getId();
	expect(r.parent, 'the parent is the asset splice').to.not.equal(opening);
	beforeAdoption?.(r);
	await adoptBoth(r);
	return r;
}

describe('Asset conversion parent window (#2151 Step 5b, sections 1, 2, 3 and 8)', function () {
	this.timeout(180000);
	const s = scratch('conversion-parent-window-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	for (const kind of PAIRS) {
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it("W1. after the confirmation the record funding's spend of the parent is a lineage spend: its watch calls no handleFundingSpent, emits no funding:spent and builds no claim, and the listing stays across three blocks, live and after a restart (1, v1.1 item 4)", async () => {
				const r = await lockRun(s, kind);
				await adoptBoth(r);
				const i = r.K;
				const parent = parentTx(r, i);
				const cand = candidateTx(r);
				const depth = r.p.stores[i].loadFinalOpening(r.p.id)!.minimumDepth;
				for (const when of ['live', 'after a restart'] as const) {
					if (when === 'after a restart') {
						await r.p.restart(i);
						r.p.managers[i].restoreFinalOpeningBroadcasts();
						await settleLong(r.p);
					}
					const m = r.p.managers[i];
					const listed = listedState(r, i);
					const w = await spendWatch(
						m,
						r.p.channelId,
						watchOf(parent, r.parentIndex, depth),
						[parent, cand],
						[
							{ txid: parent.getId(), height: r.height - 10 },
							{ txid: r.cand, height: r.height }
						],
						r.chain.tipHeight
					);
					const states: unknown[] = [];
					try {
						for (let k = 1; k <= 3; k++) {
							await w.block(r.chain.tipHeight + k);
							states.push(listedState(r, i));
						}
						expect(w.handled, when + ': no handleFundingSpent').to.deep.equal(
							[]
						);
						expect(w.spent, when + ': no funding:spent').to.deep.equal([]);
						expect(w.built, when + ': no claim').to.deep.equal([]);
						expect(closeOf(m, r.p.id), when + ': no close').to.equal(undefined);
						expect(states, when + ': the listing stays').to.deep.equal([
							listed,
							listed,
							listed
						]);
					} finally {
						w.stop();
					}
				}
				expect(
					lineageSpend(
						r.p.managers[i],
						r.p.id,
						outpointOf(parent, r.parentIndex),
						r.cand
					),
					'a lineage spend'
				).to.equal(true);
			});

			it("W2 (expected green). after a restart the peer's commitment at N on the opening parent still reaches handleFundingSpent and is claimed by its branch (2, v1.1 item 5)", async () => {
				const r = await lockRun(s, kind);
				const i = r.K;
				const parent = parentTx(r, i);
				// The peer's commitment on the parent at N, signed before adoption.
				const commitment = bitcoin.Transaction.fromBuffer(
					exitOn(r, other(i), r.parent)
				);
				await adoptBoth(r);
				await r.p.restart(i);
				const watches = captureWatches(r.p.managers[i], r.p.id);
				r.p.managers[i].restoreFinalOpeningBroadcasts();
				await settleLong(r.p);
				const watch = watches.find((x) => x.txid === r.parent);
				expect(watch, "the opening parent's watch").to.not.equal(undefined);
				const w = await spendWatch(
					r.p.managers[i],
					r.p.channelId,
					watch!,
					[parent, commitment],
					[
						{ txid: parent.getId(), height: r.height - 10 },
						{ txid: commitment.getId(), height: r.height }
					],
					r.chain.tipHeight,
					dispatcher(r.p.stores[i], r.p.roots[i])
				);
				try {
					expect(w.handled, 'a close').to.deep.equal([commitment.getId()]);
					expect(w.spent).to.deep.equal([commitment.getId()]);
					expect(
						w.built.map((b) => b.parent),
						'claimed'
					).to.deep.equal([commitment.getId()]);
					expect(w.built[0].claims.length, 'our output').to.be.greaterThan(0);
				} finally {
					w.stop();
				}
			});

			it('W3 (expected green). after a record the exit readers offer only exits on the record funding (3)', async () => {
				const r = await lockRun(s, kind);
				await adoptBoth(r);
				const i = r.G;
				const exits = r.p.stores[i]
					.loadFinalFundingExits(r.p.id)
					.map((e) => Buffer.from(e.fundingTxid).reverse().toString('hex'));
				expect(exits.length, 'an exit').to.be.greaterThan(0);
				expect(
					exits.filter((t) => t !== r.cand),
					'only on the record funding'
				).to.deep.equal([]);
				// To an asset the observed exit needs the record marker (section
				// 4), so at the base it is none; it is never the parent's.
				expect(['candidate', 'undefined']).to.include(observedBranch(r, i));
				expect(forceExit(r, i), 'the force close').to.deep.equal({
					ok: true,
					branch: 'candidate'
				});
			});

			it('W3b (expected green). the stored conversion exit is never cleared: it reads back after the adoption, the confirmation and a restart (3)', async () => {
				const r = await lockRun(s, kind);
				const A = r.G;
				// Only an exit request writes it (requestFinalOpeningExit), and a
				// requested exit refuses the record (W4): it is written here
				// through the wallet's own commit, with no request.
				const bytes = exitOn(r, A, r.cand).toString('hex');
				writeStoredExitBytes(r.p.stores[A], r.p.id, bytes);
				expect(storedExitBytes(r.p.stores[A], r.p.id), 'written').to.equal(
					bytes
				);
				await adoptBoth(r);
				expect(adopted(r, A), 'adopted').to.equal(true);
				expect(
					storedExitBytes(r.p.stores[A], r.p.id),
					'after the adoption and the confirmation'
				).to.equal(bytes);
				await r.p.restart(A);
				expect(
					storedExitBytes(r.p.stores[A], r.p.id),
					'after a restart'
				).to.equal(bytes);
			});

			it('W4 (expected green). a channel with a requested exit never adopts: the record writer refuses it with the root passed (3)', async () => {
				const r = await lockRun(s, kind);
				const i = r.G;
				r.p.managers[i].observeFinalFunding(r.p.id, r.cand, r.height, false);
				expect(forceExit(r, i).ok, 'the exit is requested').to.equal(true);
				const input = typeInputOf(r, i);
				expect(
					outcome(() =>
						typed(r.p.stores[i]).appendFinalChannelType(
							r.p.id,
							input as never,
							r.p.roots[i]
						)
					)
				).to.equal('throws: ' + LOCK_5B_BASE_TEXTS.openChannel);
				await lockBoth(r, other(i));
				expect(adopted(r, i), 'never adopted').to.equal(false);
			});

			it("W5. a start with a record rebroadcasts no opening funding; without one the opening's rebroadcast is unchanged (8)", async () => {
				const r = await lockRun(s, kind);
				const opening = openingParent(r.p.stores[0], r.p.id).tx.getId();
				const count = (marks: number[]): number =>
					[0, 1]
						.map(
							(j) =>
								r.p.broadcasts[j]
									.slice(marks[j])
									.filter(
										(b) => bitcoin.Transaction.fromBuffer(b).getId() === opening
									).length
						)
						.reduce((a, b) => a + b, 0);
				const start = async (): Promise<number[]> => {
					const marks = [r.p.broadcasts[0].length, r.p.broadcasts[1].length];
					for (const j of [0, 1] as const) {
						await r.p.restart(j);
						r.p.managers[j].restoreFinalOpeningBroadcasts();
					}
					await settleLong(r.p);
					return marks;
				};
				expect(
					count(await start()),
					'without a record (pin)'
				).to.be.greaterThan(0);
				await adoptBoth(r);
				expect(count(await start()), 'with a record').to.equal(0);
			});
		});
	}

	describe('a revoked commitment on the opening parent (2a records after an HTLC round)', () => {
		for (const kind of PAIRS)
			it(`W2b (expected green, ${kind} parent). after a start a revoked commitment below N on the opening parent is claimed by its branch through the opening's watch, a penalty of every value output (2, v1.1 item 5)`, async () => {
				const pair =
					kind === 'plain' ? plainTypePair(s, 0) : await assetTypePair(s, 0);
				const { id, devices } = pair;
				let revoked: bitcoin.Transaction | undefined;
				const added = (): void => {
					revoked = exitOf(devices[1], id);
				};
				const n = Number(
					(kind === 'plain'
						? plainHtlcRound(devices, id, { added })
						: await assetHtlcRound(devices, id, { added })
					).settled
				);
				const opening = openingParent(devices[0].store, id);
				appendBoth(
					devices,
					buildConversion(devices, id, {
						type: kind === 'plain' ? 'asset' : 'plain',
						stateNumber: n,
						parent: opening
					})
				);
				const nodeIds: [string, string] =
					'sides' in pair
						? [pair.sides[0].binding.nodeId, pair.sides[1].binding.nodeId]
						: [pair.bindings[0].nodeId, pair.bindings[1].nodeId];
				const p = await conversionPair(s, kind, {
					existing: {
						id,
						stores: devices.map((d) => d.store),
						roots: devices.map((d) => d.root),
						nodeIds
					},
					connect: false,
					skipDepth: true
				});
				const m = p.managers[0];
				const watches = captureWatches(m, id);
				m.restoreFinalOpeningBroadcasts();
				const watch = watches.find((x) => x.txid === opening.tx.getId());
				expect(watch, "the opening's watch").to.not.equal(undefined);
				const w = await spendWatch(
					m,
					p.channelId,
					watch!,
					[opening.tx, revoked!],
					[
						{ txid: opening.tx.getId(), height: PAIR_TIP - 20 },
						{ txid: revoked!.getId(), height: PAIR_TIP }
					],
					PAIR_TIP + 1,
					dispatcher(p.stores[0], p.roots[0])
				);
				try {
					expect(w.handled, 'a close').to.deep.equal([revoked!.getId()]);
					expect(w.built.map((b) => b.parent)).to.deep.equal([
						revoked!.getId()
					]);
					const claims = w.built[0].claims;
					expect(
						claims.map((c) => c.outputIndex).sort((a, b) => a - b),
						'a penalty of every value output'
					).to.deep.equal(valueOutputs(revoked!));
					expect(
						claims.filter(assetReporting).length,
						"by the parent's type"
					).to.equal(kind === 'plain' ? 0 : claims.length);
				} finally {
					w.stop();
				}
			});
	});

	describe('a plain splice parent (2a records over a real plain splice)', () => {
		it("W6. the adopted plain splice's spend of the opening is a lineage spend: handleFundingSpent records no close, with or without the spent outpoint, live and after a restart; a sibling candidate is not lineage (1, v1.1 item 4, v1.2 item 10)", async () => {
			const f = await splicedPlain(s);
			const { p, opening, splice, records } = f;
			const spent = outpointOf(opening.tx, opening.index);
			// A sibling candidate on the opening, never adopted, planted in the funding reader.
			const sibling = new bitcoin.Transaction();
			sibling.version = 2;
			sibling.addInput(opening.tx.getHash(), opening.index);
			sibling.addOutput(SCRIPT, 1000);
			const store = p.stores[0] as unknown as {
				finalChannelFundings(id: string): unknown[];
			};
			const fundings = store.finalChannelFundings.bind(store);
			sinon.stub(store, 'finalChannelFundings').callsFake((id: string) => [
				...fundings(id),
				{
					txid: sibling.getId(),
					outputIndex: 0,
					type: 'plain',
					era: 0,
					source: 'plain-splice',
					parent: spent
				}
			]);
			for (const when of ['live', 'after a restart'] as const) {
				if (when === 'after a restart') await p.restart(0);
				const m = p.managers[0];
				for (const outpoint of [spent, undefined]) {
					m.handleFundingSpent(
						p.channelId,
						splice.tx,
						PAIR_TIP,
						SCRIPT,
						10,
						undefined,
						undefined,
						undefined,
						outpoint
					);
					expect(
						closeOf(m, p.id),
						when + ': no close, outpoint ' + (outpoint ? 'named' : 'derived')
					).to.equal(undefined);
				}
				expect(
					lineageSpend(m, p.id, spent, splice.tx.getId()),
					when + ': the splice'
				).to.equal(true);
				expect(
					lineageSpend(
						m,
						p.id,
						outpointOf(splice.tx, splice.index),
						records[0].tx.getId()
					),
					when + ': the record over the splice'
				).to.equal(true);
				expect(
					lineageSpend(m, p.id, spent, records[0].tx.getId()),
					when + ': the record does not spend the opening'
				).to.equal(false);
				expect(
					lineageSpend(m, p.id, spent, sibling.getId()),
					when + ': a sibling'
				).to.equal(false);
				expect(
					m.finalOpeningInfo(p.channelId)[0]?.state,
					when + ': listed'
				).to.not.equal(ChannelState.FORCE_CLOSED);
			}
			// The sibling's spend is a close, as today.
			p.managers[0].handleFundingSpent(
				p.channelId,
				sibling,
				PAIR_TIP,
				SCRIPT,
				10,
				undefined,
				undefined,
				undefined,
				spent
			);
			expect(closeOf(p.managers[0], p.id)?.txid, 'the sibling closes').to.equal(
				sibling.getId()
			);
		});

		it('W7. a start watches the plain splice parent once at the opening depth, with the opening and the record funding (2, v1.1 item 5)', async () => {
			const { p, opening, splice, records } = await splicedPlain(s);
			const watches = captureWatches(p.managers[0], p.id);
			p.managers[0].restoreFinalOpeningBroadcasts();
			const depth = p.stores[0].loadFinalOpening(p.id)!.minimumDepth;
			const of = (txid: string): [number, number][] =>
				watches.filter((x) => x.txid === txid).map((x) => [x.index, x.depth]);
			expect(of(splice.tx.getId()), 'the splice parent').to.deep.equal([
				[splice.index, depth]
			]);
			expect(of(opening.tx.getId()), 'the opening').to.have.length(1);
			expect(of(records[0].tx.getId()), 'the record funding').to.have.length(1);
		});

		it('W8. with two records over the splice, a start watches the grandparent splice and the earlier record, each once at the opening depth (2, v1.1 item 5)', async () => {
			const f = await splicedPlain(s, true);
			const { p, splice, records } = f;
			const m = p.managers[0];
			const watches = captureWatches(m, p.id);
			m.restoreFinalOpeningBroadcasts();
			const depth = p.stores[0].loadFinalOpening(p.id)!.minimumDepth;
			const of = (txid: string): IWatchArgs[] =>
				watches.filter((x) => x.txid === txid);
			expect(
				of(records[0].tx.getId()).map((x) => [x.index, x.depth]),
				'the earlier record'
			).to.deep.equal([[0, depth]]);
			const grandparent = of(splice.tx.getId());
			expect(
				grandparent.map((x) => [x.index, x.depth]),
				'the grandparent splice'
			).to.deep.equal([[splice.index, depth]]);
		});
	});

	describe('an asset splice parent (a full pair over a spliced asset channel)', () => {
		it("W9. the asset splice's spend of the opening is a lineage spend and records no close, live and after a restart, the start watches the asset splice parent once at the opening depth, and the peer's commitment on that parent is claimed by the asset type through that watch (1, 2, v1.1 items 4 and 5; the diff review's D4)", async () => {
			// The peer's commitment on the asset splice parent at N, read
			// before the adoption: after it the exit readers offer only the
			// record's funding (section 3).
			let commitment: bitcoin.Transaction | undefined;
			const r = await splicedAsset(s, (x) => {
				commitment = bitcoin.Transaction.fromBuffer(
					exitOn(x, other(x.K), x.parent)
				);
			});
			const i = r.K;
			const opening = openingParent(r.p.stores[i], r.p.id);
			const splice = parentTx(r, i);
			const spent = outpointOf(opening.tx, opening.index);
			const spend = (m: ChannelManager): void => {
				m.handleFundingSpent(
					r.p.channelId,
					splice,
					r.height,
					SCRIPT,
					10,
					undefined,
					undefined,
					undefined,
					spent
				);
			};
			spend(r.p.managers[i]);
			expect(closeOf(r.p.managers[i], r.p.id), 'live: no close').to.equal(
				undefined
			);
			await r.p.restart(i);
			const m = r.p.managers[i];
			const watches = captureWatches(m, r.p.id);
			m.restoreFinalOpeningBroadcasts();
			await settleLong(r.p);
			const depth = r.p.stores[i].loadFinalOpening(r.p.id)!.minimumDepth;
			expect(
				watches
					.filter((x) => x.txid === r.parent)
					.map((x) => [x.index, x.depth]),
				'the asset splice parent'
			).to.deep.equal([[r.parentIndex, depth]]);
			spend(m);
			expect(closeOf(m, r.p.id), 'after a restart: no close').to.equal(
				undefined
			);
			expect(listedState(r, i)).to.not.equal(ChannelState.FORCE_CLOSED);
			expect(
				lineageSpend(m, r.p.id, spent, splice.getId()),
				'the asset splice'
			).to.equal(true);
			const watch = watches.find((x) => x.txid === r.parent);
			const w = await spendWatch(
				m,
				r.p.channelId,
				watch!,
				[splice, commitment!],
				[
					{ txid: splice.getId(), height: r.height - 10 },
					{ txid: commitment!.getId(), height: r.height }
				],
				r.chain.tipHeight,
				dispatcher(r.p.stores[i], r.p.roots[i])
			);
			try {
				expect(w.handled, 'a close').to.deep.equal([commitment!.getId()]);
				expect(
					w.built.map((b) => b.parent),
					'claimed'
				).to.deep.equal([commitment!.getId()]);
				const claims = w.built[0].claims;
				expect(claims.length, 'our output').to.be.greaterThan(0);
				expect(
					claims.filter(assetReporting).length,
					'by the asset type'
				).to.equal(claims.length);
			} finally {
				w.stop();
			}
		});
	});

	describe('no record (v1.1 item 4)', () => {
		it('W10. fundingLineageSpend is false for a channel with no record, after one row count and with no scope read, and for a released channel with no funding read', async () => {
			const plain = await conversionPair(s, 'plain');
			const released = await lockRun(s, 'plain');
			for (const [label, p] of [
				['no conversion row', plain],
				['released, not adopted', released.p]
			] as const) {
				const store = p.stores[0];
				const opening = openingParent(store, p.id);
				const read = sinon.spy(FinalDeviceJournal.prototype, 'read');
				const fundings = sinon.spy(
					store as unknown as { finalChannelFundings(): unknown },
					'finalChannelFundings'
				);
				try {
					expect(
						lineageSpend(
							p.managers[0],
							p.id,
							outpointOf(opening.tx, opening.index),
							'ab'.repeat(32)
						),
						label
					).to.equal(false);
					const scopes: string[] = read
						.getCalls()
						.map((c: { args: unknown[] }) => String(c.args[0]));
					expect(
						scopes.filter((x) => x === 'conversion'),
						label + ': no conversion scope read'
					).to.deep.equal([]);
					if (label === 'no conversion row')
						expect(
							scopes.filter((x) => x === 'channel-type'),
							label + ': no channel-type scope read'
						).to.deep.equal([]);
					expect(fundings.callCount, label + ': no funding read').to.equal(0);
				} finally {
					read.restore();
					fundings.restore();
				}
			}
		});
	});
});
