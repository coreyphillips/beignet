/**
 * #2151 Step 6c2, contract section 8 R (section 1 as amended by v1.1 items
 * 1, 3 and 6, v1.2 item 2), continued: R8, R9, R10, R12, R13 and R14, the
 * absent report driven by hand as in asset-conversion-stuck-1. R12 is
 * written as R12a (a revert through the exchange), R12b (the confirmed
 * adoption) and R12c (section 2's row), each with the send before the end
 * as its positive control. Each case runs on both pairs: the plain parent
 * (a conversion to an asset) and the asset parent (to bitcoin).
 */
import { expect } from 'chai';
import sinon from 'sinon';
import * as bitcoin from 'bitcoinjs-lib';
import { scratch } from './helpers/channel-type-pairs';
import { PAIR_HEIGHT } from './helpers/conversion-managers';
import { kindsOf } from './helpers/conversion-funding';
import { adoptBoth, DIRECTION, PAIRS } from './helpers/conversion-lock';
import {
	exitOn,
	report,
	settleLong,
	type IExitPair
} from './helpers/conversion-two-exits';
import {
	CONFLICT_HEIGHT,
	conflictLockRun,
	deep,
	factsOf,
	portOf,
	revertedRows,
	verdictOn,
	writeLocalLockRow
} from './helpers/conversion-conflict';
import { cancelled, cancelPair, castsOf } from './helpers/conversion-cancel';
import {
	absentOn,
	closeLadder,
	eWorld,
	parentClosedRows
} from './helpers/conversion-stuck';

const T = PAIR_HEIGHT + 10;

const sendsSince = (x: IExitPair, txid: string, mark: number[]): number[] =>
	[0, 1].map((i): number => castsOf(x, i as 0 | 1, txid) - mark[i]);
const markOf = (x: IExitPair, txid: string): number[] =>
	[0, 1].map((i): number => castsOf(x, i as 0 | 1, txid));

async function absentBoth(x: IExitPair, tip: number): Promise<void> {
	for (const i of [0, 1] as const) await absentOn(x, i, tip);
}

describe('Asset conversion stuck 2 (#2151 Step 6c2, R: the guards, continued)', function () {
	this.timeout(150000);
	const s = scratch('conversion-stuck-2-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it("R8. our local on disk, the candidate then gone: still sent; also with the previous tip's sighting at a height (section 1, guard 7b: lock and inBlock do not stop it)", async () => {
				const x = await cancelPair(s, kind);
				writeLocalLockRow(x, x.G);
				report(x, x.K, x.cand, PAIR_HEIGHT + 3);
				const mark = markOf(x, x.cand);
				for (const i of [0, 1] as const) await absentOn(x, i, T);
				expect(sendsSince(x, x.cand, mark), 'each side sends').to.deep.equal([
					1, 1
				]);
			});

			it('R9. an unfunded giver sends nothing and reports nothing; the taker sends (section 1, guard 3)', async () => {
				const x = await cancelPair(s, kind, {}, { shape: 'taker-held' });
				expect(kindsOf(x.p, x.G), 'fixture: unfunded').to.not.include(
					'conversion-funded'
				);
				const errors = x.p.errors[x.G].length;
				const mark = markOf(x, x.cand);
				await absentBoth(x, T);
				expect(sendsSince(x, x.cand, mark)[x.G], 'the giver: nothing').to.equal(
					0
				);
				expect(
					x.p.errors[x.G].slice(errors),
					'the giver: no report'
				).to.deep.equal([]);
				expect(sendsSince(x, x.cand, mark)[x.K], 'the taker sends').to.equal(1);
			});

			it('R10. a report naming another txid, and one that is not fresh, send nothing; the next fresh report of the candidate sends (section 1, guards 1 and 2)', async () => {
				const x = await cancelPair(s, kind);
				const before = [0, 1].map((i): number => x.p.broadcasts[i].length);
				for (const i of [0, 1] as const)
					await absentOn(x, i, T, { txid: x.parent, report: false });
				for (const i of [0, 1] as const)
					await absentOn(x, i, T + 1, { fresh: (): boolean => false });
				expect(
					[0, 1].map((i): number => x.p.broadcasts[i].length - before[i]),
					'nothing at all'
				).to.deep.equal([0, 0]);
				const mark = markOf(x, x.cand);
				await absentBoth(x, T + 2);
				expect(sendsSince(x, x.cand, mark), 'control').to.deep.equal([1, 1]);
			});

			it('R12a. after a revert through the exchange nothing is sent; before it each side sent (section 1: the entry ends)', async () => {
				const x = await cancelPair(s, kind);
				let mark = markOf(x, x.cand);
				await absentBoth(x, T);
				expect(sendsSince(x, x.cand, mark), 'control').to.deep.equal([1, 1]);
				const index = factsOf(x, x.G).localInputs[0];
				for (const i of [x.G, x.K])
					portOf(x, i).answer = deep(index, CONFLICT_HEIGHT);
				verdictOn(x, x.G, 'cd'.repeat(32), index);
				await settleLong(x.p);
				for (const i of [0, 1] as const)
					expect(
						revertedRows(x, i),
						'fixture: side ' + i + ' reverted'
					).to.have.length(1);
				mark = markOf(x, x.cand);
				await absentBoth(x, T + 1);
				expect(sendsSince(x, x.cand, mark), 'after the revert').to.deep.equal([
					0, 0
				]);
			});

			it('R12b. after the confirmed adoption nothing is sent; before it each side sent (section 1: the entry ends)', async () => {
				const r = await conflictLockRun(s, kind);
				let mark = markOf(r, r.cand);
				await absentBoth(r, r.chain.tipHeight - 1);
				expect(sendsSince(r, r.cand, mark), 'control').to.deep.equal([1, 1]);
				await adoptBoth(r);
				mark = markOf(r, r.cand);
				await absentBoth(r, r.chain.tipHeight + 1);
				expect(sendsSince(r, r.cand, mark), 'after the adoption').to.deep.equal(
					[0, 0]
				);
			});

			it("R12c. after section 2's row nothing is sent; before the close each side sent (section 1: the entry ends)", async () => {
				const x = await cancelPair(s, kind);
				let mark = markOf(x, x.cand);
				await absentBoth(x, T);
				expect(sendsSince(x, x.cand, mark), 'control').to.deep.equal([1, 1]);
				const close = bitcoin.Transaction.fromBuffer(exitOn(x, x.K, x.parent));
				await closeLadder(x, close, T + 1, [1, 6]);
				for (const i of [0, 1] as const)
					expect(
						parentClosedRows(x, i),
						'fixture: side ' + i + "'s row"
					).to.have.length(1);
				mark = markOf(x, x.cand);
				await absentBoth(x, T + 7);
				expect(sendsSince(x, x.cand, mark), 'after the row').to.deep.equal([
					0, 0
				]);
			});

			it("R13. the taker after the giver's cancel: its candidate each block until its own verdict 6 deep, then nothing (section 1, guard 5, the noise's bound)", async () => {
				const x = await cancelPair(s, kind);
				const r = await cancelled(x, x.G);
				x.p.link.drop((m): boolean => m.name === 'custom:64');
				let mark = markOf(x, x.cand);
				await absentOn(x, x.K, T + 1);
				await absentOn(x, x.K, T + 2);
				expect(
					sendsSince(x, x.cand, mark)[x.K],
					'each block before the verdict'
				).to.equal(2);
				verdictOn(x, x.K, r.cancelTxid, factsOf(x, x.G).localInputs[0]);
				await settleLong(x.p);
				mark = markOf(x, x.cand);
				await absentOn(x, x.K, T + 3);
				await absentOn(x, x.K, T + 4);
				expect(
					sendsSince(x, x.cand, mark)[x.K],
					'none after the verdict'
				).to.equal(0);
			});

			it("R14. probe E's taker: its adopted, unconfirmed, reconciled candidate absent from every history is never sent per block; its giver, locked and not adopted, sends (v1.1 item 3, change 2; v1.2 item 2)", async () => {
				const x = await eWorld(s, kind);
				const mark = markOf(x, x.cand);
				for (let n = 1; n <= 3; n++) await absentBoth(x, T + 10 + n);
				expect(sendsSince(x, x.cand, mark)[x.K], 'the taker: none').to.equal(0);
				expect(
					sendsSince(x, x.cand, mark)[x.G],
					'the giver: one per block'
				).to.equal(3);
			});
		});
});
