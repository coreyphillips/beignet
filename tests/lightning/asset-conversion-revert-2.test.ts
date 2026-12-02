/**
 * #2151 Step 6a, contract section 9 V1 as amended by v1.1 items 2, 4 and
 * 6: the refusals of a revert, each pinned by its text, and the writers
 * that refuse a reverted digest after it. Each case runs on both pairs:
 * the plain parent (a conversion to an asset) and the asset parent (to
 * bitcoin).
 *
 * v1.1 item 4 splits the refusals: the SS writer refuses on disk facts
 * (the parser's cases, an exit requested, a simple close started), the
 * hook on our chain view (a candidate in a block, a lock sample at a
 * height, an observed close other than a mempool-only close of the
 * parent). The writer's cases call the writer, the hook's call the hook.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import * as bitcoin from 'bitcoinjs-lib';
import type { IAssetSpliceAnchor } from '../../src/lightning/channel/asset-splice-lock';
import { finalBranchReaders } from '../../src/lightning/storage/final-branch-readers';
import { scratch } from './helpers/channel-type-pairs';
import {
	eventOf,
	fundingPair,
	giverSide,
	internalHash,
	startFunding
} from './helpers/conversion-funding';
import { never, PAIR_HEIGHT } from './helpers/conversion-managers';
import {
	branchesOf,
	candidateOutpoint,
	exitOn,
	parentOutpoint,
	releasedPair,
	report,
	settleLong,
	SCRIPT,
	spent,
	watchedAsset,
	type IExitPair
} from './helpers/conversion-two-exits';
import {
	adoptBoth,
	callsOf,
	DIRECTION,
	lockKinds,
	lockRun,
	lockSide,
	observeOf,
	PAIRS,
	quietOf
} from './helpers/conversion-lock';
import {
	digestOf,
	expectedRevertRow,
	REVERT_TEXTS,
	revertRows,
	revertSide,
	scopeKinds,
	scopeReads,
	writeRevert
} from './helpers/conversion-revert';

const throws = (text: string): string => 'throws: ' + text;

/** Settle the event loop `n` times. */
const tick = async (n = 40): Promise<void> => {
	for (let k = 0; k < n; k++) await new Promise((done) => setImmediate(done));
};

/** Run `run`, returning 'ok' or 'throws: <message>'. */
function outcome(run: () => unknown): string {
	try {
		run();
		return 'ok';
	} catch (e) {
		return 'throws: ' + (e instanceof Error ? e.message : String(e));
	}
}

/** Side i refuses the revert through the hook with `text`, writes nothing and stays quiet. */
async function refusedAt(
	x: IExitPair,
	i: 0 | 1,
	text: string,
	what: string
): Promise<void> {
	const kinds = scopeKinds(x, i);
	expect(await revertSide(x, i), what + ': side ' + i).to.equal(throws(text));
	expect(
		scopeKinds(x, i),
		what + ': side ' + i + ' writes nothing'
	).to.deep.equal(kinds);
	expect(quietOf(x, i), what + ': side ' + i + ' is still quiet').to.equal(
		true
	);
}

/** Plant a started simple close on side i, as its own record would read. */
function plantSimpleClose(x: IExitPair, i: 0 | 1): void {
	const journal = (
		x.p.stores[i] as unknown as {
			finalJournal(): {
				read(scope: string, id: string): unknown;
				append(scope: string, id: string, head: unknown, event: unknown): void;
			};
		}
	).finalJournal();
	journal.append('simple-close', x.p.id, journal.read('simple-close', x.p.id), {
		requestedScript: SCRIPT.toString('hex')
	});
}

describe('Asset conversion revert 2 (#2151 Step 6a, V1: the refusals)', function () {
	this.timeout(150000);
	const s = scratch('conversion-revert-2-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it('W1. the SS writer refuses our side once our local lock row is on disk, and takes the side with only the peer row (Q4, N7)', async () => {
				const r = await lockRun(s, kind);
				expect(await lockSide(r, r.G), 'the giver locks').to.equal('ok');
				await settleLong(r.p);
				expect(lockKinds(r, r.G), "the giver's lock rows").to.deep.equal([
					'local'
				]);
				expect(lockKinds(r, r.K), "the taker's lock rows").to.deep.equal([
					'peer'
				]);
				const kinds = scopeKinds(r, r.G);
				expect(writeRevert(r, r.G), 'the giver, with its local').to.equal(
					throws(REVERT_TEXTS.locked)
				);
				expect(scopeKinds(r, r.G), 'the giver writes nothing').to.deep.equal(
					kinds
				);
				expect(
					writeRevert(r, r.K),
					'the taker, with the peer row only'
				).to.equal('ok');
				expect(revertRows(r, r.K), "the taker's row").to.deep.equal([
					expectedRevertRow(r, r.K)
				]);
			});

			it('W2. the SS writer refuses an adopted and confirmed conversion on both sides (Q4, v1.1 item 6)', async () => {
				const r = await lockRun(s, kind);
				await adoptBoth(r);
				for (const i of [r.G, r.K]) {
					const kinds = scopeKinds(r, i);
					expect(writeRevert(r, i), 'side ' + i).to.equal(
						throws(REVERT_TEXTS.locked)
					);
					expect(
						scopeKinds(r, i),
						'side ' + i + ' writes nothing'
					).to.deep.equal(kinds);
				}
			});

			it('W3. an exit requested refuses the revert at the writer and through the hook (v1.1 item 4)', async () => {
				const x = await releasedPair(s, kind);
				x.p.stores[x.G].requestFinalOpeningExit(x.p.id, internalHash(x.parent));
				expect(writeRevert(x, x.G), 'the writer').to.equal(
					throws(REVERT_TEXTS.exitRequested)
				);
				await refusedAt(x, x.G, REVERT_TEXTS.exitRequested, 'the hook');
				expect(await revertSide(x, x.K), 'the taker, with no exit').to.equal(
					'ok'
				);
			});

			if (kind === 'plain')
				it('W4. a simple close started refuses the revert at the writer and through the hook; an asset channel has no simple close record (v1.1 item 4)', async () => {
					const x = await releasedPair(s, kind);
					plantSimpleClose(x, x.G);
					expect(
						x.p.stores[x.G].finalSimpleCloseStarted(x.p.id),
						'the close reads started'
					).to.equal(true);
					expect(writeRevert(x, x.G), 'the writer').to.equal(
						throws(REVERT_TEXTS.closing)
					);
					await refusedAt(x, x.G, REVERT_TEXTS.closing, 'the hook');
					expect(await revertSide(x, x.K), 'the taker, with no close').to.equal(
						'ok'
					);
				});

			it('K1. the hook refuses a candidate seen at a height and one at depth, and takes one in the mempool (Q4, v1.1 item 4)', async () => {
				const x = await releasedPair(s, kind);
				report(x, x.G, x.cand, PAIR_HEIGHT + 1, false);
				await settleLong(x.p);
				await refusedAt(x, x.G, REVERT_TEXTS.inBlock, 'at a height');
				x.p.managers[x.K].handleFundingConfirmed(
					x.p.channelId,
					x.cand as never
				);
				await refusedAt(x, x.K, REVERT_TEXTS.inBlock, 'at depth');
				// The same candidate back in the mempool, the parent at depth.
				report(x, x.G, x.cand, 0, true);
				x.p.managers[x.K].forgetFinalFundingConfirmation(x.p.channelId, x.cand);
				report(x, x.K, x.cand, 0, true);
				await settleLong(x.p);
				for (const i of [x.G, x.K]) {
					expect(
						await revertSide(x, i),
						'side ' + i + ', in the mempool'
					).to.equal('ok');
					expect(revertRows(x, i), 'side ' + i + "'s row").to.deep.equal([
						expectedRevertRow(x, i)
					]);
				}
			});

			it('K2. the hook refuses a candidate whose lock entry sampled it at a height, while our host verify is out, with no lock row written (Q4, v1.1 item 4)', async () => {
				const r = await lockRun(s, kind);
				const i = r.G;
				r.p.hosts[i].lockVerify = (): Promise<void> => never();
				r.p.managers[i].handleNewBlock(r.chain.tipHeight);
				void observeOf(r.p.managers[i])(
					r.p.id,
					r.cand,
					r.height,
					(h: number): Promise<IAssetSpliceAnchor> => r.chain.prove(r.cand, h),
					(): boolean => true,
					r.chain.tipHeight
				);
				for (let k = 0; k < 50; k++) {
					if (callsOf(r, i, 'verifyConversionFunding').length) break;
					await tick(10);
				}
				expect(
					callsOf(r, i, 'verifyConversionFunding').length,
					'the verify is out'
				).to.equal(1);
				await refusedAt(r, i, REVERT_TEXTS.inBlock, 'the sampled candidate');
				expect(lockKinds(r, i), 'no lock row').to.deep.equal([]);
				expect(await revertSide(r, r.K), 'the taker, with no sample').to.equal(
					'ok'
				);
			});

			it('K3. the hook refuses after a confirmed close, and takes a mempool-only close of the parent (v1.1 item 4)', async () => {
				const x = await releasedPair(s, kind);
				const parentExit = (i: 0 | 1): bitcoin.Transaction =>
					bitcoin.Transaction.fromBuffer(exitOn(x, i, x.parent));
				spent(x, x.G, parentExit(x.G), PAIR_HEIGHT + 2, parentOutpoint(x));
				await settleLong(x.p);
				await refusedAt(x, x.G, REVERT_TEXTS.closed, 'a confirmed close');
				spent(x, x.K, parentExit(x.K), 0, parentOutpoint(x));
				await settleLong(x.p);
				expect(
					await revertSide(x, x.K),
					'the taker, with the parent closing in the mempool'
				).to.equal('ok');
				expect(revertRows(x, x.K), "the taker's row").to.deep.equal([
					expectedRevertRow(x, x.K)
				]);
			});

			it("K4. the hook refuses after a mempool-only close that does not spend the parent: the peer's candidate commitment in the mempool (v1.1 item 4; pins hook-close-parent)", async () => {
				const x = await releasedPair(s, kind);
				const commit = bitcoin.Transaction.fromBuffer(exitOn(x, x.K, x.cand));
				spent(x, x.G, commit, 0, candidateOutpoint(x));
				await settleLong(x.p);
				await refusedAt(
					x,
					x.G,
					REVERT_TEXTS.closed,
					'a mempool close of the candidate'
				);
			});

			it('M2. after the revert every writer of a row the parser refuses refuses the reverted digest with "Conversion exits were reverted", the record writer with "Asset conversion was reverted", and the scope still reads (v1.1 items 2 and 6)', async () => {
				// An unfunded giver: the taker's tx_signatures never arrive.
				const p = await fundingPair(s, kind);
				const G = giverSide(p);
				const K = (1 - G) as 0 | 1;
				p.link.drop({ from: K, name: 'TX_SIGNATURES' });
				await startFunding(p, 0);
				p.link.clearRules();
				const x: IExitPair = {
					p,
					kind,
					G,
					K,
					...branchesOf(p.stores[G], p.id)
				};
				if (kind === 'asset') for (const i of [G, K]) await watchedAsset(x, i);
				const store = p.stores[G];
				const digest = digestOf(x, G);
				const readers = finalBranchReaders(store) as unknown as {
					recordFinalConversionLock(
						id: string,
						digest: string,
						event: unknown
					): void;
					recordFinalConversionConfirmed(
						id: string,
						digest: string,
						txid: string,
						blockHash: string
					): boolean;
					conversionTypeInput(id: string, digest: string): unknown;
					checkFinalChannelType(
						id: string,
						input: unknown,
						root: unknown
					): void;
				};
				const signed = p.stores[K].releasedFinalConversions(p.id)[0].funding
					.transaction!;
				const reserved = eventOf(
					store,
					p.id,
					'funding-reserved'
				) as unknown as {
					localOutpoints: string[];
				};
				const released = eventOf(
					store,
					p.id,
					'conversion-released'
				) as unknown as {
					funding: Parameters<typeof store.releaseFinalConversionExits>[2];
				};
				const exits = eventOf(
					store,
					p.id,
					'conversion-exits'
				) as unknown as Record<string, unknown>;
				const { kind: _kind, ...retained } = exits;
				const terms = {
					channelId: p.id,
					txid: x.cand,
					outputIndex: x.candIndex,
					finalDigest: digest,
					minimumDepth: (exits.candidate as { minimumDepth: number })
						.minimumDepth
				};
				// The record's input, while released.
				const input = readers.conversionTypeInput(p.id, digest);
				expect(await revertSide(x, G), 'the giver reverts').to.equal('ok');
				const kinds = scopeKinds(x, G);
				const refusals = {
					funded: outcome(() =>
						store.recordFinalConversionFunded(p.id, digest, signed)
					),
					unanswered: outcome(() =>
						store.recordFinalConversionUnanswered(p.id, digest)
					),
					reserve: outcome(() =>
						store.reserveFinalConversionFunding(
							p.id,
							digest,
							reserved.localOutpoints
						)
					),
					release: outcome(() =>
						store.releaseFinalConversionExits(p.id, digest, released.funding)
					),
					lock: outcome(() =>
						readers.recordFinalConversionLock(p.id, digest, {
							kind: 'peer',
							terms
						})
					),
					confirmed: outcome(() =>
						readers.recordFinalConversionConfirmed(
							p.id,
							digest,
							x.cand,
							'ab'.repeat(32)
						)
					),
					retain: outcome(() =>
						store.retainFinalConversionExits(
							p.id,
							retained as never,
							p.roots[G]
						)
					),
					typeInput: outcome(() => readers.conversionTypeInput(p.id, digest)),
					record: outcome(() =>
						readers.checkFinalChannelType(p.id, input, p.roots[G])
					)
				};
				const reverted = throws(REVERT_TEXTS.reverted);
				expect(refusals, 'each writer at the reverted giver').to.deep.equal({
					funded: reverted,
					unanswered: reverted,
					reserve: reverted,
					release: reverted,
					lock: reverted,
					confirmed: reverted,
					retain: reverted,
					typeInput: throws(REVERT_TEXTS.typeReverted),
					record: throws(REVERT_TEXTS.typeReverted)
				});
				expect(scopeKinds(x, G), 'nothing written').to.deep.equal(kinds);
				expect(scopeReads(x, G), 'the scope reads').to.equal('ok');
			});
		});
});
