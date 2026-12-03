/**
 * #2151 Step 6c2, contract section 8 R (section 1 as amended by v1.1 items
 * 1, 3 and 6): a dropped candidate is sent again once per tip by the side
 * that holds it signed, at the watcher's absent report, and each guard
 * stops it. The absent report is driven by hand as the watcher's
 * conversion case gives it (P7): the manager's block, then
 * `observeConversionFunding` with no height and the watcher's tip, then the
 * funding report with none. R2, R4, R4b, R5, R6, R6b, R6c and R7 here,
 * with the code worker's survivor pins R5b, R6d and R6e; the rest of R in
 * asset-conversion-stuck-2 and -3. Each case runs on both
 * pairs: the plain parent (a conversion to an asset) and the asset parent
 * (to bitcoin).
 */
import { expect } from 'chai';
import sinon from 'sinon';
import * as bitcoin from 'bitcoinjs-lib';
import { scratch } from './helpers/channel-type-pairs';
import { PAIR_HEIGHT } from './helpers/conversion-managers';
import { DIRECTION, PAIRS } from './helpers/conversion-lock';
import { internalHash } from './helpers/conversion-funding';
import {
	exitOn,
	parentOutpoint,
	report,
	settleLong,
	spent,
	type IExitPair
} from './helpers/conversion-two-exits';
import {
	CONFLICT_HEIGHT,
	factsOf,
	verdictOn,
	writeLocalLockRow
} from './helpers/conversion-conflict';
import { cancelled, cancelPair, castsOf } from './helpers/conversion-cancel';
import {
	absentOn,
	REBROADCAST_STATE,
	storeMember
} from './helpers/conversion-stuck';

const T = PAIR_HEIGHT + 10;

/** Each side's sends of `txid` since `mark`. */
const sendsSince = (x: IExitPair, txid: string, mark: number[]): number[] =>
	[0, 1].map((i): number => castsOf(x, i as 0 | 1, txid) - mark[i]);
const markOf = (x: IExitPair, txid: string): number[] =>
	[0, 1].map((i): number => castsOf(x, i as 0 | 1, txid));

/** Both sides' absent reports at `tip`. */
async function absentBoth(x: IExitPair, tip: number): Promise<void> {
	for (const i of [0, 1] as const) await absentOn(x, i, tip);
}

/** A positive control: both sides send their candidate once at `tip`. */
async function controlBoth(
	x: IExitPair,
	tip: number,
	what: string
): Promise<void> {
	const mark = markOf(x, x.cand);
	await absentBoth(x, tip);
	expect(
		sendsSince(x, x.cand, mark),
		what + ': each side sends once'
	).to.deep.equal([1, 1]);
}

describe('Asset conversion stuck 1 (#2151 Step 6c2, R: a dropped candidate and its guards)', function () {
	this.timeout(150000);
	const s = scratch('conversion-stuck-1-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it('R2. a second absent report at the same tip sends nothing more; the next tip sends once again (section 1, guard 8, absentAt)', async () => {
				const x = await cancelPair(s, kind);
				const mark = markOf(x, x.cand);
				await absentBoth(x, T);
				expect(sendsSince(x, x.cand, mark), 'once at the tip').to.deep.equal([
					1, 1
				]);
				for (const i of [0, 1] as const)
					await absentOn(x, i, T, { block: false });
				expect(
					sendsSince(x, x.cand, mark),
					'nothing more at the same tip'
				).to.deep.equal([1, 1]);
				await absentBoth(x, T + 1);
				expect(sendsSince(x, x.cand, mark), 'once at the next').to.deep.equal([
					2, 2
				]);
			});

			it('R4. the giver after its own cancel: each block the cancel and never its candidate; the taker, which did not cancel, sends its own each block (section 1, guard 4)', async () => {
				const x = await cancelPair(s, kind);
				const r = await cancelled(x, x.G);
				const cand = markOf(x, x.cand);
				const cancel = markOf(x, r.cancelTxid);
				for (let n = 1; n <= 3; n++) await absentBoth(x, T + n);
				expect(sendsSince(x, x.cand, cand), 'the candidate').to.deep.equal(
					x.G === 0 ? [0, 3] : [3, 0]
				);
				expect(
					sendsSince(x, r.cancelTxid, cancel)[x.G],
					"the giver's cancel, each block"
				).to.equal(3);
			});

			it('R4b. a cancel row on disk with the strict read throwing sends nothing, also with the readers 6c1 used throwing; the taker sends (v1.1 item 6, v1.2 item 5)', async () => {
				const x = await cancelPair(s, kind);
				await cancelled(x, x.G);
				const store = x.p.stores[x.G];
				storeMember(store, REBROADCAST_STATE);
				for (const name of [
					REBROADCAST_STATE,
					'conversionCancelled',
					'conversionConflict'
				])
					sinon
						.stub(store as unknown as Record<string, () => unknown>, name)
						.throws(new Error('disk I/O error'));
				expect(
					store.releasedFinalConversions(x.p.id),
					'fixture: the release still reads'
				).to.have.length(1);
				const mark = markOf(x, x.cand);
				await absentBoth(x, T);
				expect(sendsSince(x, x.cand, mark)[x.G], 'the giver: nothing').to.equal(
					0
				);
				expect(
					sendsSince(x, x.cand, mark)[x.K],
					'the taker: its candidate'
				).to.equal(1);
			});

			it("R5. a verdict held, in memory and then as its row after a restart, stops the side's sends; the peer, with none, sends (section 1, guard 5)", async () => {
				const x = await cancelPair(s, kind);
				x.p.link.drop((m): boolean => m.name === 'custom:64');
				const index = factsOf(x, x.G).localInputs[0];
				verdictOn(x, x.G, 'cd'.repeat(32), index, CONFLICT_HEIGHT);
				await settleLong(x.p);
				let mark = markOf(x, x.cand);
				await absentBoth(x, T);
				expect(sendsSince(x, x.cand, mark)[x.G], 'in memory: nothing').to.equal(
					0
				);
				expect(sendsSince(x, x.cand, mark)[x.K], 'the peer sends').to.equal(1);
				await x.p.restart(x.G);
				await settleLong(x.p);
				mark = markOf(x, x.cand);
				await absentBoth(x, T + 1);
				expect(
					sendsSince(x, x.cand, mark)[x.G],
					'its row after a restart: nothing'
				).to.equal(0);
				expect(sendsSince(x, x.cand, mark)[x.K], 'the peer sends').to.equal(1);
			});

			it("R5b. a verdict held in memory only, its row unwritten (the verdict writer failing), stops the side's sends; the peer sends (section 1, guard 5; the survivor pin of r-verdict-mem)", async () => {
				const x = await cancelPair(s, kind);
				await controlBoth(x, T, 'control');
				x.p.link.drop((m): boolean => m.name === 'custom:64');
				sinon
					.stub(
						x.p.stores[x.G] as unknown as Record<string, () => unknown>,
						'recordConversionConflict'
					)
					.throws(new Error('disk I/O error'));
				const index = factsOf(x, x.G).localInputs[0];
				verdictOn(x, x.G, 'cd'.repeat(32), index, CONFLICT_HEIGHT);
				await settleLong(x.p);
				expect(
					x.p.stores[x.G].releasedFinalConversions(x.p.id),
					'fixture: still released'
				).to.have.length(1);
				const mark = markOf(x, x.cand);
				await absentBoth(x, T + 1);
				expect(
					sendsSince(x, x.cand, mark)[x.G],
					'in memory only: nothing'
				).to.equal(0);
				expect(sendsSince(x, x.cand, mark)[x.K], 'the peer sends').to.equal(1);
			});

			it("R6. an exit requested on the parent's branch, and on the candidate's while it was seen at a height, stops the sends (section 1, guard 7a, v1.1 item 1)", async () => {
				const x = await cancelPair(s, kind);
				await controlBoth(x, T, 'control');
				x.p.stores[x.G].requestFinalOpeningExit(
					x.p.id,
					internalHash(x.parent),
					x.parentIndex
				);
				report(x, x.K, x.cand, PAIR_HEIGHT + 3);
				x.p.stores[x.K].requestFinalOpeningExit(
					x.p.id,
					internalHash(x.cand),
					x.candIndex
				);
				const mark = markOf(x, x.cand);
				await absentBoth(x, T + 1);
				await absentBoth(x, T + 2);
				expect(
					sendsSince(x, x.cand, mark),
					'nothing on either side'
				).to.deep.equal([0, 0]);
			});

			it("R6b. an exit requested with our local on disk, and one with the previous tip's sighting at a height, stop the sends though the revert refusal reads lock or inBlock (v1.1 item 1)", async () => {
				const x = await cancelPair(s, kind);
				await controlBoth(x, T, 'control');
				writeLocalLockRow(x, x.G);
				x.p.stores[x.G].requestFinalOpeningExit(
					x.p.id,
					internalHash(x.parent),
					x.parentIndex
				);
				x.p.stores[x.K].requestFinalOpeningExit(
					x.p.id,
					internalHash(x.parent),
					x.parentIndex
				);
				report(x, x.K, x.cand, PAIR_HEIGHT + 3);
				const mark = markOf(x, x.cand);
				for (const i of [0, 1] as const) await absentOn(x, i, T + 1);
				expect(
					sendsSince(x, x.cand, mark),
					'nothing on either side'
				).to.deep.equal([0, 0]);
			});

			it("R6d. a simple close started with our local on disk stops the side's sends, though the revert refusal reads lock; the peer sends (v1.1 item 1, guard 7a's close half; the survivor pin of ss-exit-closing)", async () => {
				const x = await cancelPair(s, kind);
				await controlBoth(x, T, 'control');
				writeLocalLockRow(x, x.G);
				sinon
					.stub(
						x.p.stores[x.G] as unknown as Record<string, () => unknown>,
						'finalSimpleCloseStarted'
					)
					.returns(true);
				const mark = markOf(x, x.cand);
				await absentBoth(x, T + 1);
				expect(sendsSince(x, x.cand, mark)[x.G], 'the giver: nothing').to.equal(
					0
				);
				expect(sendsSince(x, x.cand, mark)[x.K], 'the peer sends').to.equal(1);
			});

			it("R6e. with our local on disk, an exit read that throws stops the side's sends: guard 7a fails closed though the revert refusal reads lock; the peer sends (v1.1 item 1; the survivor pin of ss-exit-catch)", async () => {
				const x = await cancelPair(s, kind);
				await controlBoth(x, T, 'control');
				writeLocalLockRow(x, x.G);
				sinon
					.stub(
						x.p.stores[x.G] as unknown as Record<string, () => unknown>,
						'finalExitRequested'
					)
					.throws(new Error('disk I/O error'));
				const mark = markOf(x, x.cand);
				await absentBoth(x, T + 1);
				expect(sendsSince(x, x.cand, mark)[x.G], 'the giver: nothing').to.equal(
					0
				);
				expect(sendsSince(x, x.cand, mark)[x.K], 'the peer sends').to.equal(1);
			});

			it("R6c. a revert refusal of another kind (the hook's check throwing) stops the sends; the peer sends (section 1, guard 7b)", async () => {
				const x = await cancelPair(s, kind);
				sinon
					.stub(
						x.p.managers[x.G] as unknown as Record<string, () => unknown>,
						'revertChecks'
					)
					.throws(new Error('disk I/O error'));
				const mark = markOf(x, x.cand);
				await absentBoth(x, T);
				expect(sendsSince(x, x.cand, mark)[x.G], 'the giver: nothing').to.equal(
					0
				);
				expect(sendsSince(x, x.cand, mark)[x.K], 'the taker sends').to.equal(1);
			});

			it('R7. a mempool-only close of the parent stops the sends on both sides, and so does the same close confirmed (section 1, guard 6)', async () => {
				const x = await cancelPair(s, kind);
				await controlBoth(x, T, 'control');
				const close = bitcoin.Transaction.fromBuffer(exitOn(x, x.K, x.parent));
				for (const i of [0, 1] as const)
					spent(x, i, close, 0, parentOutpoint(x));
				await settleLong(x.p);
				let mark = markOf(x, x.cand);
				await absentBoth(x, T + 1);
				expect(
					sendsSince(x, x.cand, mark),
					'a mempool-only close: nothing'
				).to.deep.equal([0, 0]);
				for (const i of [0, 1] as const)
					spent(x, i, close, T + 2, parentOutpoint(x));
				await settleLong(x.p);
				mark = markOf(x, x.cand);
				await absentBoth(x, T + 2);
				expect(
					sendsSince(x, x.cand, mark),
					'a confirmed close: nothing'
				).to.deep.equal([0, 0]);
			});
		});
});
