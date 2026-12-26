/**
 * Issues #2316 and #2321: a conversion's end and this side's broadcast retry
 * queue. A send of the candidate the network refuses waits in the chain
 * watcher's queue and is sent again at each block until it is voided, and
 * 12 retries later the watcher reports 'broadcast:permanent_failure'. The
 * watcher here is the node's: built over the side's real manager, on a
 * backend whose answers each case sets.
 * - R: a revert, of any cause, voids our candidate, and the child with it:
 *   the side that did not cancel (R1, R2), the hook by cast (R3), its
 *   containment (R4).
 * - P: a close of the parent at 6 deep voids both (since #2151 Step 6c2,
 *   a guard, green at the base).
 * - S: the stuck row voids our candidate (#2321), which the lock sent
 *   again at the reconcile: after a confirmation (S1), before one, with the
 *   child (S2), only once the row is written (S3), contained (S4).
 * - A: the adoption voids the child and never the candidate: its funding
 *   is confirmed, and until a funding watch sees a voided txid in a block,
 *   a later void of anything gives up every queued spend of it (a guard,
 *   green at the base).
 * - L: a lost cancel race: the voided candidate confirms and is adopted,
 *   and its commitment outlives a later void (#2321).
 * - C: the canceller's own path is unchanged (a guard, green at the base).
 * "Both" cases run on the plain parent (a conversion to an asset) and the
 * asset parent (to bitcoin).
 */
import { expect } from 'chai';
import sinon from 'sinon';
import * as bitcoin from 'bitcoinjs-lib';
import {
	ChainWatcher,
	type IChainBackend
} from '../../src/lightning/chain/chain-watcher';
import { scratch } from './helpers/channel-type-pairs';
import { PAIR_HEIGHT } from './helpers/conversion-managers';
import {
	adoptBoth,
	DIRECTION,
	lockBoth,
	lockRunOf,
	lockSide,
	PAIRS,
	remine
} from './helpers/conversion-lock';
import {
	conflictOf,
	revertCallsOf,
	revertSide
} from './helpers/conversion-revert';
import {
	candidateTx,
	exitOn,
	settleLong
} from './helpers/conversion-two-exits';
import {
	CONFLICT_HEIGHT,
	deep,
	factsOf,
	portOf,
	revertedRows,
	twoCoins,
	verdictOn
} from './helpers/conversion-conflict';
import {
	cancelPair,
	cancelled,
	type ICancelPair
} from './helpers/conversion-cancel';
import {
	absentOn,
	candidateCommitmentOf,
	closeLadder,
	confirmDown,
	STUCK_TEXTS,
	stuckRows,
	stuckRun,
	stuckVerdict
} from './helpers/conversion-stuck';
import { bumpPair, bumped } from './helpers/conversion-bump';

/** The refusal the taker heard in the regtest run, once the cancel spent the giver's coin. */
const SPENT = 'Failed to broadcast transaction: bad-txns-inputs-missingorspent';
/** A refusal of a transaction that can still confirm. */
const LOW_FEE = 'Failed to broadcast transaction: min relay fee not met';
/** Core's answer for a mined transaction, which the watcher takes as a success (#921). */
const MINED =
	'Failed to broadcast transaction: Transaction outputs already in utxo set';
/** The watcher's retry limit (MAX_BROADCAST_RETRIES) and one more block, when it gives up. */
const GIVE_UP_BLOCKS = 13;
/** The first block the watchers report, above every tip the cases' helpers set. */
const LATER = PAIR_HEIGHT + 20;

/** One side's chain watcher, as the node builds it, and what it did. */
interface IWatched {
	watcher: ChainWatcher;
	/** The backend's refusal per txid; a txid not listed is accepted. */
	answers: Map<string, string>;
	/** Every txid handed to the backend, in order. */
	sent: string[];
	/** The txid of each 'broadcast:permanent_failure'. */
	permanent: string[];
	/** Each 'broadcast:void' the side's manager emitted from the watcher's start. */
	voids: string[][];
	/** The headers the watcher subscribed. */
	headers: ((height: number) => void)[];
	/** The unspent outputs the backend lists, whatever the script. */
	coins: IUnspent[];
}

type IUnspent = Awaited<
	ReturnType<NonNullable<IChainBackend['listUnspent']>>
>[number];

const started: ChainWatcher[] = [];

/** A started chain watcher over side i's manager, the node's wiring of the two (LightningNode). */
async function watch(x: Pick<ICancelPair, 'p'>, i: 0 | 1): Promise<IWatched> {
	const m = x.p.managers[i];
	const w: Omit<IWatched, 'watcher'> = {
		answers: new Map(),
		sent: [],
		permanent: [],
		voids: [],
		headers: [],
		coins: []
	};
	const backend: IChainBackend = {
		subscribeToHeaders: async (cb: (height: number) => void): Promise<void> => {
			w.headers.push(cb);
		},
		subscribeToScriptHash: async (): Promise<void> => undefined,
		getScriptHashHistory: async (): Promise<
			{ txid: string; height: number }[]
		> => [],
		getTransaction: async (txid: string): Promise<Buffer> => {
			throw new Error('fixture: no transaction ' + txid);
		},
		listUnspent: async (): Promise<IUnspent[]> => w.coins,
		broadcastTransaction: async (hex: string): Promise<string> => {
			const txid = bitcoin.Transaction.fromHex(hex).getId();
			w.sent.push(txid);
			const refusal = w.answers.get(txid);
			if (refusal !== undefined) throw new Error(refusal);
			return txid;
		}
	};
	m.on('broadcast:void', (txids: string[]): void => {
		w.voids.push([...txids]);
	});
	const watcher = new ChainWatcher({
		backend,
		channelManager: m,
		missingDebounceMs: 0
	});
	watcher.on('error', (): void => undefined);
	watcher.on('broadcast:permanent_failure', (_e: Error, txid: string): void => {
		w.permanent.push(txid);
	});
	await watcher.start();
	started.push(watcher);
	return { ...w, watcher };
}

/** The txids in side w's retry queue, in queue order. */
const queued = (w: IWatched): string[] =>
	(
		w.watcher as unknown as { failedBroadcasts: { txidHex: string }[] }
	).failedBroadcasts.map((f): string => f.txidHex);

/** `count` blocks from `from`, each reported by every watcher in `ws`, the link settled after each. */
async function blocks(
	x: Pick<ICancelPair, 'p'>,
	ws: readonly IWatched[],
	from: number,
	count: number
): Promise<void> {
	for (let h = from; h < from + count; h++) {
		for (const w of ws) for (const cb of w.headers) cb(h);
		await settleLong(x.p);
	}
}

/** A transaction with nothing to do with the conversion, distinct per `tag`. */
function unrelated(tag: number): bitcoin.Transaction {
	const tx = new bitcoin.Transaction();
	tx.version = 2;
	tx.addInput(Buffer.alloc(32, tag), 0, 0xfffffffd);
	tx.addOutput(Buffer.from('0014' + 'ee'.repeat(20), 'hex'), 20_000);
	return tx;
}

/** Side i sends again what it holds of the candidate (and its child), at an absent tip (section 6, candidateAbsent). */
const resend = (
	x: ICancelPair,
	i: 0 | 1,
	tip = PAIR_HEIGHT + 1
): Promise<void> => absentOn(x, i, tip);

/** Every txid side w's manager voided. */
const voidedBy = (w: IWatched): string[] => w.voids.flat();

/** Both sides revert at 6 deep through the conflict exchange, on `holder`'s cancel of its own coin. */
async function revertOnCancel(
	x: ICancelPair,
	holder: 0 | 1,
	cancelTxid: string
): Promise<void> {
	const index = factsOf(x, holder).localInputs[0];
	portOf(x, (1 - holder) as 0 | 1).answer = deep(index, CONFLICT_HEIGHT);
	verdictOn(x, holder, cancelTxid, index);
	await settleLong(x.p);
	for (const i of [0, 1] as const)
		expect(
			revertedRows(x, i),
			'fixture: side ' + i + ' reverted'
		).to.deep.equal([
			{ conflictTxid: cancelTxid, inputIndex: index, height: CONFLICT_HEIGHT }
		]);
}

describe('Asset conversion end voids (#2316: the candidate leaves the broadcast retry queue)', function () {
	this.timeout(150000);
	const s = scratch('conversion-end-voids-');
	after(() => s.release());
	afterEach(() => {
		sinon.restore();
		for (const w of started.splice(0)) w.stop();
	});

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it("R1. the issue case: the giver cancels, the taker's send of its candidate is refused and queued, both revert at 6 deep: from the revert the taker queues nothing of the candidate, an unrelated queued send stays, and 13 blocks on there is no permanent failure and no send of the candidate", async () => {
				const x = await cancelPair(s, kind);
				const k = await watch(x, x.K);
				const other = unrelated(1);
				k.answers.set(x.cand, SPENT);
				k.answers.set(other.getId(), LOW_FEE);
				x.p.managers[x.K].emit('broadcast:tx', other.toBuffer());
				const r = await cancelled(x, x.G);
				await resend(x, x.K);
				expect(
					queued(k),
					'fixture: the candidate and the other send queued'
				).to.have.members([x.cand, other.getId()]);
				await revertOnCancel(x, x.G, r.cancelTxid);
				const afterRevert = queued(k);
				k.answers.delete(other.getId());
				const mark = k.sent.length;
				await blocks(x, [k], LATER, GIVE_UP_BLOCKS);
				expect(
					{
						voided: voidedBy(k).includes(x.cand),
						queuedAfterRevert: afterRevert,
						sentSince: k.sent.slice(mark),
						permanent: k.permanent,
						queuedAtEnd: queued(k)
					},
					'the candidate goes at the revert, the other stays and is sent once more'
				).to.deep.equal({
					voided: true,
					queuedAfterRevert: [other.getId()],
					sentSince: [other.getId()],
					permanent: [],
					queuedAtEnd: []
				});
			});

			it("R2. the giver bumped and did not cancel: the taker's cancel of its own coin (two coins) reverts both at 6 deep, and the giver's queued candidate and child both go; 13 blocks on there is no permanent failure", async () => {
				const x = await bumpPair(s, kind, {}, { prepare: twoCoins });
				const b = await bumped(x, x.G);
				const g = await watch(x, x.G);
				g.answers.set(x.cand, SPENT);
				g.answers.set(b.childTxid, SPENT);
				const r = await cancelled(x, x.K);
				await resend(x, x.G);
				expect(
					queued(g),
					'fixture: the candidate and the child queued'
				).to.have.members([x.cand, b.childTxid]);
				await revertOnCancel(x, x.K, r.cancelTxid);
				const afterRevert = queued(g);
				const mark = g.sent.length;
				await blocks(x, [g], LATER, GIVE_UP_BLOCKS);
				expect(
					{
						voided: [x.cand, b.childTxid].filter((t): boolean =>
							voidedBy(g).includes(t)
						),
						queuedAfterRevert: afterRevert,
						sentSince: g.sent.slice(mark),
						permanent: g.permanent
					},
					'both go at the revert, and nothing is sent again'
				).to.deep.equal({
					voided: [x.cand, b.childTxid],
					queuedAfterRevert: [],
					sentSince: [],
					permanent: []
				});
			});

			it('P. a close of the parent at 6 deep: each side queues nothing of the candidate or the child from the row, and 13 blocks on there is no permanent failure (a guard, green at the base)', async () => {
				const x = await bumpPair(s, kind);
				const b = await bumped(x, x.G);
				const g = await watch(x, x.G);
				const k = await watch(x, x.K);
				for (const w of [g, k]) {
					w.answers.set(x.cand, SPENT);
					w.answers.set(b.childTxid, SPENT);
				}
				await resend(x, x.G);
				await resend(x, x.K);
				expect(queued(g), "fixture: the giver's queue").to.have.members([
					x.cand,
					b.childTxid
				]);
				expect(queued(k), "fixture: the taker's queue").to.deep.equal([x.cand]);
				const close = bitcoin.Transaction.fromBuffer(exitOn(x, x.K, x.parent));
				await closeLadder(x, close, PAIR_HEIGHT + 8, [1, 6]);
				for (const [what, w] of [
					['the giver', g],
					['the taker', k]
				] as const) {
					expect(voidedBy(w), what + ': its candidate voided').to.include(
						x.cand
					);
					expect(queued(w), what + ': nothing queued').to.deep.equal([]);
				}
				const marks = [g.sent.length, k.sent.length];
				await blocks(x, [g, k], LATER, GIVE_UP_BLOCKS);
				expect(
					[g.permanent, k.permanent],
					'no permanent failure'
				).to.deep.equal([[], []]);
				expect(
					[g.sent.slice(marks[0]), k.sent.slice(marks[1])],
					'nothing sent again'
				).to.deep.equal([[], []]);
			});

			it("A. the adoption voids the child, never the candidate: a queued candidate is gone once mined (#921), and after the adoption the new funding's queued commitment outlives a later void of another transaction and is sent again (a guard, green at the base)", async () => {
				const x = await bumpPair(s, kind);
				const b = await bumped(x, x.G);
				const g = await watch(x, x.G);
				const k = await watch(x, x.K);
				for (const w of [g, k]) {
					w.answers.set(x.cand, LOW_FEE);
					w.answers.set(b.childTxid, LOW_FEE);
				}
				await resend(x, x.G, PAIR_HEIGHT);
				await resend(x, x.K, PAIR_HEIGHT);
				expect(queued(g), "fixture: the giver's queue").to.have.members([
					x.cand,
					b.childTxid
				]);
				expect(queued(k), "fixture: the taker's queue").to.deep.equal([x.cand]);
				// Mined at PAIR_HEIGHT + 1, the lock run's candidate block.
				for (const w of [g, k]) {
					w.answers.set(x.cand, MINED);
					w.answers.set(b.childTxid, MINED);
				}
				await blocks(x, [g, k], PAIR_HEIGHT + 1, 1);
				expect([queued(g), queued(k)], 'mined: none queued').to.deep.equal([
					[],
					[]
				]);
				await adoptBoth(await lockRunOf(x.p));
				expect(voidedBy(g), "the giver's adoption voids its child").to.include(
					b.childTxid
				);
				for (const [what, w] of [
					['the giver', g],
					['the taker', k]
				] as const)
					expect(
						voidedBy(w),
						what + ': the candidate never voided'
					).to.not.include(x.cand);
				for (const [i, w] of [
					[x.G, g],
					[x.K, k]
				] as const) {
					const commitment = candidateCommitmentOf(x, i);
					expect(
						Buffer.from(commitment.ins[0].hash).reverse().toString('hex'),
						'fixture: the commitment spends the candidate'
					).to.equal(x.cand);
					w.answers.set(commitment.getId(), LOW_FEE);
					x.p.managers[i].emit('broadcast:tx', commitment.toBuffer());
					await settleLong(x.p);
					expect(queued(w), 'side ' + i + ': fixture: queued').to.deep.equal([
						commitment.getId()
					]);
					x.p.managers[i].emit('broadcast:void', [unrelated(2 + i).getId()]);
					expect(
						queued(w),
						'side ' + i + ': it outlives the later void'
					).to.deep.equal([commitment.getId()]);
					w.answers.delete(commitment.getId());
				}
				const marks = [g.sent.length, k.sent.length];
				await blocks(x, [g, k], LATER, GIVE_UP_BLOCKS);
				expect(
					[g.sent.slice(marks[0]), k.sent.slice(marks[1])],
					'each commitment sent again, once'
				).to.deep.equal([
					[candidateCommitmentOf(x, x.G).getId()],
					[candidateCommitmentOf(x, x.K).getId()]
				]);
				expect(
					[g.permanent, k.permanent],
					'no permanent failure'
				).to.deep.equal([[], []]);
			});

			it("S1. a stuck conversion: each side's candidate, sent again at the reconcile and refused, leaves the queue at the stuck row, an unrelated queued send stays, and 13 blocks on there is no permanent failure and no send of the candidate", async () => {
				const ws: IWatched[] = [];
				const other = unrelated(1);
				const r = await stuckRun(s, kind, {}, async (y): Promise<void> => {
					for (const i of [0, 1] as const) {
						const w = await watch(y, i);
						w.answers.set(y.cand, SPENT);
						w.answers.set(other.getId(), LOW_FEE);
						y.p.managers[i].emit('broadcast:tx', other.toBuffer());
						ws.push(w);
					}
				});
				for (const i of [0, 1] as const) {
					const w = ws[i];
					expect(
						queued(w),
						'side ' + i + ': fixture: the reconcile sent the candidate'
					).to.have.members([other.getId(), r.cand]);
					stuckVerdict(r, i);
					expect(stuckRows(r, i), 'fixture: the stuck row').to.have.length(1);
					const afterRow = queued(w);
					w.answers.delete(other.getId());
					const mark = w.sent.length;
					await blocks(r, [w], LATER, GIVE_UP_BLOCKS);
					expect(
						{
							voided: voidedBy(w),
							queuedAfterRow: afterRow,
							sentSince: w.sent.slice(mark),
							permanent: w.permanent
						},
						'side ' + i
					).to.deep.equal({
						voided: [r.cand],
						queuedAfterRow: [other.getId()],
						sentSince: [other.getId()],
						permanent: []
					});
				}
			});

			it("L. a lost cancel race: the giver's cancel voids its candidate, which confirms and is adopted; once its funding watch sees it in a block, the queued commitment on it outlives a later void and is sent again", async () => {
				const x = await cancelPair(s, kind);
				const g = await watch(x, x.G);
				await cancelled(x, x.G);
				expect(voidedBy(g), 'fixture: voided').to.deep.equal([x.cand]);
				const r = await lockRunOf(x.p);
				await adoptBoth(r);
				const funding = candidateTx(x).outs[x.candIndex];
				g.coins.push({
					txid: x.cand,
					outputIndex: x.candIndex,
					valueSat: funding.value,
					height: r.height
				});
				await g.watcher.watchFinalFundingOutput(
					x.p.channelId,
					x.cand,
					x.candIndex,
					r.depth,
					funding.script,
					funding.value,
					true
				);
				await settleLong(x.p);
				const commitment = candidateCommitmentOf(x, x.G);
				g.answers.set(commitment.getId(), LOW_FEE);
				x.p.managers[x.G].emit('broadcast:tx', commitment.toBuffer());
				await settleLong(x.p);
				x.p.managers[x.G].emit('broadcast:void', [unrelated(2).getId()]);
				expect(queued(g), 'it outlives the later void').to.deep.equal([
					commitment.getId()
				]);
				g.answers.delete(commitment.getId());
				const mark = g.sent.length;
				await blocks(x, [g], LATER, 1);
				expect(g.sent.slice(mark), 'sent again').to.include(commitment.getId());
			});

			it("C. the canceller's own path is unchanged: its queued candidate and child are voided at the cancel's row, in one void before the cancel leaves; the cancel is never voided, and nothing of the candidate is sent again, through the revert and 13 blocks on (a guard, green at the base)", async () => {
				const x = await bumpPair(s, kind);
				const b = await bumped(x, x.G);
				const g = await watch(x, x.G);
				g.answers.set(x.cand, SPENT);
				g.answers.set(b.childTxid, SPENT);
				await resend(x, x.G);
				expect(
					queued(g),
					'fixture: the candidate and the child queued'
				).to.have.members([x.cand, b.childTxid]);
				const seen: string[] = [];
				x.p.managers[x.G].on('broadcast:void', (txids: string[]): void => {
					seen.push('void ' + txids.join(','));
				});
				x.p.managers[x.G].on('broadcast:tx', (raw: Buffer): void => {
					seen.push('tx ' + bitcoin.Transaction.fromBuffer(raw).getId());
				});
				const mark = g.sent.length;
				const r = await cancelled(x, x.G);
				expect(seen, 'one void, then the cancel').to.deep.equal([
					'void ' + x.cand + ',' + b.childTxid,
					'tx ' + r.cancelTxid
				]);
				expect(queued(g), 'nothing queued at the cancel').to.deep.equal([]);
				expect(g.sent.slice(mark), 'the cancel sent').to.deep.equal([
					r.cancelTxid
				]);
				await revertOnCancel(x, x.G, r.cancelTxid);
				await blocks(x, [g], LATER, GIVE_UP_BLOCKS);
				expect(voidedBy(g), 'the cancel never voided').to.not.include(
					r.cancelTxid
				);
				expect(
					g.sent.slice(mark).filter((t): boolean => t !== r.cancelTxid),
					'nothing of the candidate sent again'
				).to.deep.equal([]);
				expect(queued(g), 'nothing queued').to.deep.equal([]);
				expect(g.permanent, 'no permanent failure').to.deep.equal([]);
			});
		});

	describe('plain parent (to-asset)', () => {
		it('S2. stuck after an adoption with no confirmation, which voids no child: the queued candidate and child both go at the stuck row', async () => {
			const x = await bumpPair(s, 'plain');
			const b = await bumped(x, x.G);
			const g = await watch(x, x.G);
			g.answers.set(x.cand, SPENT);
			g.answers.set(b.childTxid, SPENT);
			await resend(x, x.G, PAIR_HEIGHT);
			const r = { ...x, ...(await lockRunOf(x.p)) };
			confirmDown(r.p);
			// The side that locks second has the peer's lock, and adopts.
			await lockBoth(r, r.K);
			remine(r);
			expect(
				await lockSide(r, r.G, { report: false }),
				'fixture: the giver reconciles'
			).to.equal('ok');
			expect(
				[queued(g).sort(), voidedBy(g)],
				'fixture: both queued, neither voided'
			).to.deep.equal([[x.cand, b.childTxid].sort(), []]);
			stuckVerdict(r, r.G);
			expect(stuckRows(r, r.G), 'fixture: the stuck row').to.have.length(1);
			expect(queued(g), 'both go').to.deep.equal([]);
			const mark = g.sent.length;
			await blocks(x, [g], LATER, GIVE_UP_BLOCKS);
			expect(
				{ sentSince: g.sent.slice(mark), permanent: g.permanent },
				'neither sent again'
			).to.deep.equal({ sentSince: [], permanent: [] });
		});

		it('S3. a stuck row that is not written voids nothing, and the verdict after it does both (the row is the commit point)', async () => {
			let w: IWatched | undefined;
			const r = await stuckRun(s, 'plain', {}, async (y): Promise<void> => {
				w = await watch(y, y.K);
				w.answers.set(y.cand, SPENT);
			});
			const k = w!;
			const write = sinon
				.stub(
					r.p.stores[r.K] as unknown as Record<string, () => void>,
					'recordConversionStuck'
				)
				.throws(new Error('disk I/O error'));
			stuckVerdict(r, r.K);
			expect(voidedBy(k), 'no void').to.deep.equal([]);
			expect(queued(k), 'still queued').to.deep.equal([r.cand]);
			write.restore();
			stuckVerdict(r, r.K);
			expect(stuckRows(r, r.K), 'the row').to.have.length(1);
			expect(voidedBy(k), 'voided').to.deep.equal([r.cand]);
			expect(queued(k), 'nothing queued').to.deep.equal([]);
		});

		it("S4. the stuck row's void is contained: with a 'broadcast:void' listener that throws, the report and the host's member 14 still follow", async () => {
			const r = await stuckRun(s, 'plain');
			r.p.managers[r.K].on('broadcast:void', (): void => {
				throw new Error('a listener that throws');
			});
			stuckVerdict(r, r.K);
			await settleLong(r.p);
			expect(
				r.p.errors[r.K].filter((e): boolean => e === STUCK_TEXTS.stuck),
				'reported'
			).to.have.length(1);
			expect(revertCallsOf(r, r.K), 'member 14 once').to.have.length(1);
		});

		it("R3. the hook by cast, a conflict on the giver's coin and no cancel anywhere: a row write that throws voids nothing and the candidate stays queued; the hook again records and voids it (the row is the commit point)", async () => {
			const x = await cancelPair(s, 'plain');
			const k = await watch(x, x.K);
			k.answers.set(x.cand, SPENT);
			await resend(x, x.K);
			expect(queued(k), 'fixture: queued').to.deep.equal([x.cand]);
			const write = sinon
				.stub(
					x.p.stores[x.K] as unknown as Record<string, () => void>,
					'revertFinalConversion'
				)
				.throws(new Error('disk I/O error'));
			expect(await revertSide(x, x.K, conflictOf(x, x.K))).to.equal(
				'throws: disk I/O error'
			);
			await settleLong(x.p);
			expect(voidedBy(k), 'no void').to.deep.equal([]);
			expect(queued(k), 'still queued').to.deep.equal([x.cand]);
			write.restore();
			expect(await revertSide(x, x.K, conflictOf(x, x.K))).to.equal('ok');
			await settleLong(x.p);
			expect(voidedBy(k), 'the candidate voided').to.include(x.cand);
			expect(queued(k), 'nothing queued').to.deep.equal([]);
		});

		it("R4. the revert's void is contained: a 'broadcast:void' listener that throws stops neither the revert nor its later steps, and the host hears member 14 once", async () => {
			const x = await cancelPair(s, 'plain');
			const k = await watch(x, x.K);
			k.answers.set(x.cand, SPENT);
			await resend(x, x.K);
			x.p.managers[x.K].on('broadcast:void', (): void => {
				throw new Error('a listener that throws');
			});
			expect(await revertSide(x, x.K, conflictOf(x, x.K))).to.equal('ok');
			await settleLong(x.p);
			expect(queued(k), 'the watcher heard it first').to.deep.equal([]);
			expect(revertCallsOf(x, x.K), 'member 14 once').to.have.length(1);
		});
	});
});
