/**
 * #2187 Step 6b2, contract section 9 with v1.1: the raise's three pure
 * rules (sections 2.2 to 2.4), reached by name through
 * helpers/asset-payments-raise.ts.
 *
 * - F1: `assetHtlcRaiseTarget`: from a first rate of 10 at a rate of 10,
 *   15, 22.5, 33.75, 50.625, 75.9375, 100, then null at 100; a rate of 40
 *   over a current 15 gives 40; a rate of 150 at a current 100 gives 150;
 *   never above `max(10 * first, rate)`.
 * - F2: `assetHtlcChildFee`: the package term alone with no record; a
 *   record of 2,000 for 110 vB over a package term of 2,050 gives 2,110; a
 *   178 vB child over a 2,945 sat, 110 vB record at least 4,766 (the rate
 *   term); the largest of two records counts; never below the vsize.
 * - F3 (v1.1 SHOULD-1): `assetHtlcRaiseDue` by kind: `htlc_success` every
 *   6 from its due height, every 2 from E - 18; `htlc_timeout` every 2
 *   from due when forwarded, else every 6; `htlc_revocation` and
 *   `second_level_delayed` every 6; `second_level_revocation` every 2
 *   from source + delay - 18; `since` counts.
 *
 * Mutants are listed in the worker's mutants log (the worker's
 * mutants-<head>.log names each).
 */
import { expect } from 'chai';
import {
	childFee,
	raiseDue,
	raiseTarget,
	type IRaiseDue
} from './helpers/asset-payments-raise';

/** The first tip after `since` at which a claim of `kind` is due. */
function firstDue(kind: string, o: Partial<IRaiseDue> = {}): number {
	const at: IRaiseDue = {
		kind,
		since: 1000,
		tip: 0,
		due: 1000,
		sourceHeight: 1000,
		cltvExpiry: 1100,
		toSelfDelay: 144,
		forwarded: false,
		...o
	};
	for (let tip = at.since + 1; tip < at.since + 50; tip++)
		if (raiseDue({ ...at, tip })) return tip;
	return -1;
}

describe('Routed asset payments: the raise rules of a sponsored asset HTLC claim (#2187 Step 6b2, section 9 with v1.1, F1 to F3)', function () {
	it('F1. assetHtlcRaiseTarget: 15, 22.5, 33.75, 50.625, 75.9375, 100, then null at 100; rate 40 over 15: 40; rate 150 at 100: 150; never above max(10 * first, rate)', () => {
		const seq: (number | null)[] = [];
		let current = 10;
		for (let n = 0; n < 8; n++) {
			const t = raiseTarget({ first: 10, current, rate: 10 });
			seq.push(t);
			if (t === null) break;
			current = t;
		}
		expect(seq).to.deep.equal([15, 22.5, 33.75, 50.625, 75.9375, 100, null]);
		expect(raiseTarget({ first: 10, current: 15, rate: 40 })).to.equal(40);
		expect(raiseTarget({ first: 10, current: 100, rate: 150 })).to.equal(150);
		for (const [first, cur, rate] of [
			[10, 90, 10],
			[10, 99, 20],
			[5, 40, 60],
			[20, 150, 10],
			[10, 10, 400]
		]) {
			const t = raiseTarget({ first, current: cur, rate });
			if (t !== null) expect(t).to.be.at.most(Math.max(10 * first, rate));
		}
	});

	it('F2. assetHtlcChildFee: the package term alone; 2,110 over a 2,000 sat, 110 vB record; at least 4,766 for 178 vB over a 2,945 sat, 110 vB record; the largest of two records; never below the vsize', () => {
		const at = { target: 15, claimFee: 2590, claimVsize: 259 };
		expect(childFee({ ...at, vsize: 110, children: [] })).to.equal(2945);
		expect(
			childFee({
				target: 5,
				claimFee: 0,
				claimVsize: 300,
				vsize: 110,
				children: [{ fee: 2000, vsize: 110 }]
			})
		).to.equal(2110);
		expect(
			childFee({ ...at, vsize: 178, children: [{ fee: 2945, vsize: 110 }] })
		).to.equal(4766);
		expect(
			childFee({
				target: 1,
				claimFee: 2590,
				claimVsize: 259,
				vsize: 110,
				children: [
					{ fee: 3000, vsize: 110 },
					{ fee: 1000, vsize: 110 }
				]
			})
		).to.equal(3110);
		expect(
			childFee({
				target: 0.001,
				claimFee: 2590,
				claimVsize: 259,
				vsize: 110,
				children: []
			})
		).to.equal(110);
	});

	it('F3 (v1.1 SHOULD-1). assetHtlcRaiseDue by kind: htlc_success every 6, every 2 from E - 18; htlc_timeout every 2 when forwarded, else 6; htlc_revocation and second_level_delayed every 6; second_level_revocation every 2 from source + delay - 18; since counts', () => {
		// htlc_success: E = 1100.
		expect(firstDue('htlc_success')).to.equal(1006);
		expect(firstDue('htlc_success', { since: 1003 })).to.equal(1009);
		expect(firstDue('htlc_success', { since: 1079 })).to.equal(1082);
		expect(firstDue('htlc_success', { since: 1080 })).to.equal(1082);
		// htlc_timeout: the due height is the deadline of a forward's leg.
		expect(firstDue('htlc_timeout', { forwarded: true })).to.equal(1002);
		expect(firstDue('htlc_timeout', { forwarded: false })).to.equal(1006);
		expect(firstDue('htlc_timeout', { cltvExpiry: 1001 })).to.equal(1006);
		// Penalties and the delayed claim: no deadline.
		expect(firstDue('htlc_revocation', { forwarded: true })).to.equal(1006);
		expect(firstDue('htlc_revocation', { cltvExpiry: 1001 })).to.equal(1006);
		expect(
			firstDue('second_level_delayed', { cltvExpiry: 1001, forwarded: true })
		).to.equal(1006);
		// second_level_revocation: the peer's delayed path opens at 1000 + 144.
		expect(firstDue('second_level_revocation')).to.equal(1006);
		expect(firstDue('second_level_revocation', { since: 1123 })).to.equal(1126);
		expect(firstDue('second_level_revocation', { since: 1124 })).to.equal(1126);
		expect(
			firstDue('second_level_revocation', { since: 1123, toSelfDelay: 200 })
		).to.equal(1129);
	});
});
