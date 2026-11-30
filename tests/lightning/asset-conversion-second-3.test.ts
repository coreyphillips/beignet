/**
 * #2151 Step 5c1, contract section 3.2 with amendment v1.1 item 7 and
 * v1.2 items 1(c), 3 and 4: D5, a third conversion over an asset opening
 * with an adopted era 0 asset splice.
 *
 * The opening goes asset to plain (record 1, over the asset splice), plain
 * to asset (record 2) and asset to plain (record 3). The second window's
 * depth follows record 1 by the plain gate (v1.2 item 1(c)). The third
 * conversion is not refused as a pending asset splice (v1.2 item 3), and
 * its host's parent root is record 2's seed root, never the opening's
 * evidence root or the era 0 receipt's root (v1.2 item 4).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { STUB_COIN } from './helpers/conversion-managers';
import {
	adoptBoth,
	convertAgain,
	expectParentGate,
	hostRoots,
	laterRun,
	LOCK_5C1_TEXTS,
	parentRootOf,
	recordRootOf,
	recordsOf,
	splicedAssetRun,
	startAgain
} from './helpers/conversion-lock';

describe('Asset conversion of a converted channel 3 (#2151 Step 5c1, section 3.2, v1.1 item 7)', function () {
	this.timeout(180000);
	const s = scratch('conversion-second-3-');
	after(() => s.release());
	afterEach(() => {
		STUB_COIN.salt = '';
	});

	it("D5. an asset opening with an adopted asset splice goes asset to plain to asset to plain: the second window's depth follows record 1 by the plain gate, the third conversion starts and adopts on both sides, and its host's parent root is record 2's, not the opening's or the asset splice receipt's (v1.1 item 7, v1.2 items 1(c), 3 and 4)", async () => {
		const { r, openingRoot, receiptRoot } = await splicedAssetRun(s);
		expect(
			[openingRoot, receiptRoot].every((x) => /^[0-9a-f]{64}$/.test(x)),
			'the opening and the receipt have roots'
		).to.equal(true);
		expect(receiptRoot, "the receipt's root is not the opening's").to.not.equal(
			openingRoot
		);
		await adoptBoth(r);
		const { r2 } = await convertAgain(r, ' D5 second');
		expect(r2.parent, 'the second parent is record 1').to.equal(r.cand);
		expectParentGate(r, r2, 'fundingDepth', 'D5 second window');
		await adoptBoth(r2);
		const root2 = recordRootOf(recordsOf(r2, 0)[1]);
		for (const i of [0, 1] as const)
			expect(
				recordsOf(r2, i).map((x) => x.type),
				'side ' + i + "'s records after the second adoption"
			).to.deep.equal(['plain', 'asset']);
		expect(
			[openingRoot, receiptRoot],
			"record 2's root is neither the opening's nor the receipt's"
		).to.not.include(root2);
		const marks = [0, 1].map((i) => r.p.hosts[i].calls().length);
		const third = await startAgain(r.p, ' D5 third');
		expect(
			third.run.start.error,
			'side 0 starts the third conversion, not refused as a pending splice (' +
				LOCK_5C1_TEXTS.pendingSplice +
				')'
		).to.equal(undefined);
		for (const i of [0, 1] as const) {
			expect(
				third.abandoned[i],
				'side ' + i + "'s host is told no abandon in the third conversion"
			).to.deep.equal([]);
			expect(
				third.kinds[i],
				'side ' + i + ' releases the third conversion'
			).to.include('conversion-released');
		}
		const r3 = laterRun(r2, 'asset');
		expect(r3.parent, 'the third parent is record 2').to.equal(r2.cand);
		for (const i of [0, 1] as const) {
			const calls = r.p.hosts[i].calls().slice(marks[i]);
			const prepare = calls.filter((c) => c.name === 'prepareConversion');
			expect(prepare.length, 'side ' + i + ' prepares').to.be.greaterThan(0);
			expect(
				prepare.map(parentRootOf),
				'side ' +
					i +
					"'s prepareConversion names record 2's root as the parent's"
			).to.deep.equal(prepare.map(() => root2));
			const roots = hostRoots(calls);
			expect(
				roots,
				'side ' + i + "'s third conversion host calls give record 2's root"
			).to.include(root2);
			expect(
				roots,
				'side ' +
					i +
					"'s third conversion host calls never give the opening's root"
			).to.not.include(openingRoot);
			expect(
				roots,
				'side ' +
					i +
					"'s third conversion host calls never give the asset splice receipt's root"
			).to.not.include(receiptRoot);
		}
		await adoptBoth(r3);
		for (const i of [0, 1] as const)
			expect(
				recordsOf(r3, i).map((x) => x.type),
				'side ' + i + "'s records after the third adoption"
			).to.deep.equal(['plain', 'asset', 'plain']);
	});
});
