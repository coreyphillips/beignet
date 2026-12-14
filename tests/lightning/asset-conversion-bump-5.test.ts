/**
 * #2151 Step 6d, contract section 15 B1 and B3 to B5 as amended by v1.1:
 * our child after our candidate (section 6 as amended by M5, which drops
 * the reconnect site and B2, and S2, which holds the child back at a start
 * after a close is observed or an exit or simple close is on disk), and
 * the voids of the child (section 6). "Both" cases run on the plain
 * parent (a conversion to an asset) and the asset parent (to bitcoin).
 */
import { expect } from 'chai';
import sinon from 'sinon';
import * as bitcoin from 'bitcoinjs-lib';
import { scratch } from './helpers/channel-type-pairs';
import { PAIR_HEIGHT } from './helpers/conversion-managers';
import {
	adoptBoth,
	DIRECTION,
	lockRunOf,
	PAIRS,
	plantClose
} from './helpers/conversion-lock';
import { revertSide } from './helpers/conversion-revert';
import { exitOn, settleLong } from './helpers/conversion-two-exits';
import { plantSimpleClose } from './helpers/conversion-conflict';
import { cancelled, type ICancelPair } from './helpers/conversion-cancel';
import { absentOn, closeLadder } from './helpers/conversion-stuck';
import {
	bumpPair,
	bumped,
	conversionSendsSince,
	sendsSince
} from './helpers/conversion-bump';

const T = PAIR_HEIGHT + 7;

/** Side i restarts and runs the node's start broadcasts; its sends since. */
async function started(
	x: ICancelPair,
	i: 0 | 1,
	child: string,
	before?: () => void
): Promise<string[]> {
	await x.p.restart(i);
	before?.();
	const mark = x.p.broadcasts[i].length;
	x.p.managers[i].restoreFinalOpeningBroadcasts();
	await settleLong(x.p);
	return conversionSendsSince(x, i, mark, child);
}

describe('Asset conversion bump 5 (#2151 Step 6d, B: the child after the candidate, and its voids)', function () {
	this.timeout(150000);
	const s = scratch('conversion-bump-5-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it('B1. a restart of both sides: the giver sends its candidate and then its child, once each; the taker its candidate alone (section 6, restoreActions)', async () => {
				const x = await bumpPair(s, kind);
				const r = await bumped(x, x.G);
				expect(await started(x, x.G, r.childTxid), 'the giver').to.deep.equal([
					'candidate',
					'child'
				]);
				expect(await started(x, x.K, r.childTxid), 'the taker').to.deep.equal([
					'candidate'
				]);
			});

			it('B3. absent tips: the giver sends its candidate and then its child once per tip, nothing more on a second report at a tip; the taker its candidate alone (section 6, candidateAbsent)', async () => {
				const x = await bumpPair(s, kind);
				const r = await bumped(x, x.G);
				const marks = [x.p.broadcasts[0].length, x.p.broadcasts[1].length];
				for (const tip of [T, T + 1])
					for (const i of [x.G, x.K]) {
						await absentOn(x, i, tip);
						await absentOn(x, i, tip, { block: false });
					}
				expect(
					conversionSendsSince(x, x.G, marks[x.G], r.childTxid),
					'the giver'
				).to.deep.equal(['candidate', 'child', 'candidate', 'child']);
				expect(
					conversionSendsSince(x, x.K, marks[x.K], r.childTxid),
					'the taker'
				).to.deep.equal(['candidate', 'candidate']);
			});
		});

	describe('plain parent (to-asset)', () => {
		it('B1b. at a start after a simple close started, or with a close observed, the candidate goes alone (section 6, S2: guards 6 and 7a for the child)', async () => {
			const x = await bumpPair(s, 'plain');
			const r = await bumped(x, x.G);
			expect(
				await started(x, x.G, r.childTxid, (): void =>
					plantClose(x, x.G, x.parent + ':' + x.parentIndex)
				),
				'a close observed'
			).to.deep.equal(['candidate']);
			plantSimpleClose(x, x.G);
			expect(
				await started(x, x.G, r.childTxid),
				'a simple close started'
			).to.deep.equal(['candidate']);
		});

		it('B4a. after our cancel, with no child, neither a start nor an absent tip sends our candidate (a guard, green at the base; its control B4b)', async () => {
			const x = await bumpPair(s, 'plain');
			const c = await cancelled(x, x.G, { feeratePerKw: 1000 });
			const sends = await started(x, x.G, c.cancelTxid);
			expect(sends, 'a start').to.not.include('candidate');
			const mark = x.p.broadcasts[x.G].length;
			await absentOn(x, x.G, T);
			expect(sendsSince(x, x.G, mark), 'an absent tip').to.not.include(
				'candidate'
			);
		});

		it('B4b. after a bump and then our cancel, neither a start nor an absent tip sends our candidate or our child (section 6: every guard that stops the candidate stops the child)', async () => {
			const x = await bumpPair(s, 'plain');
			const r = await bumped(x, x.G);
			await cancelled(x, x.G, { feeratePerKw: 1000 });
			expect(await started(x, x.G, r.childTxid), 'a start').to.deep.equal([]);
			const mark = x.p.broadcasts[x.G].length;
			await absentOn(x, x.G, T);
			expect(
				conversionSendsSince(x, x.G, mark, r.childTxid),
				'an absent tip'
			).to.deep.equal([]);
		});

		it('B5. the child is voided at the adoption, the revert and the parent close (section 6, dropConflict)', async () => {
			for (const end of [
				'the adoption',
				'the revert',
				'the parent close'
			] as const) {
				const x = await bumpPair(s, 'plain');
				const r = await bumped(x, x.G);
				const voids: string[][] = [];
				x.p.managers[x.G].on('broadcast:void', (txids: string[]): void => {
					voids.push([...txids]);
				});
				if (end === 'the adoption') await adoptBoth(await lockRunOf(x.p));
				else if (end === 'the revert')
					expect(await revertSide(x, x.G), 'the giver reverts').to.equal('ok');
				else {
					const close = bitcoin.Transaction.fromBuffer(
						exitOn(x, x.K, x.parent)
					);
					await closeLadder(x, close, T + 1, [1, 6]);
				}
				await settleLong(x.p);
				expect(
					voids.some((v): boolean => v.includes(r.childTxid)),
					end + ': the child voided'
				).to.equal(true);
			}
		});
	});
});
