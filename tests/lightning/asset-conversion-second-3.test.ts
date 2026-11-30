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
 *
 * The 5c1 diff review (M1) adds to D5's second window, before any restart,
 * the chain watcher's own path: its lookup of the second candidate's
 * parent finds record 1 on both sides, and the candidate seen in the
 * mempool with that parent at depth keeps the depth through the release's
 * hold. D5 (control) does the same on an asset opening with no splice.
 */
import { expect } from 'chai';
import * as bitcoin from 'bitcoinjs-lib';
import { scratch } from './helpers/channel-type-pairs';
import { STUB_COIN } from './helpers/conversion-managers';
import { dropParent, report } from './helpers/conversion-two-exits';
import {
	adoptBoth,
	convertAgain,
	depthGates,
	expectParentGate,
	hostRoots,
	laterRun,
	lockRun,
	LOCK_5C1_TEXTS,
	parentRootOf,
	recordRootOf,
	recordsOf,
	setFundingDepth,
	splicedAssetRun,
	startAgain,
	type ILockRun
} from './helpers/conversion-lock';

/** The parent side i's chain watcher finds for the released candidate (`finalSpliceParent`), as `txid:index`, or 'none'. */
function watcherParentOf(r: ILockRun, i: 0 | 1): string {
	const parent = r.p.managers[i].finalSpliceParent(r.p.id, r.cand);
	return parent
		? bitcoin.Transaction.fromHex(parent.fundingTxHex).getId() +
				':' +
				parent.fundingOutputIndex
		: 'none';
}

/**
 * The second window seen through the chain watcher (the 5c1 diff review,
 * M1), on both sides: the candidate's parent is record 1; then, as the
 * watcher reports it, record 1's output spent in the mempool and the
 * candidate seen there with its parent at depth only when one was found.
 * The depth is then held by the release, by record 1's plain gate. Each
 * side is put back to the chain's view of record 1 after.
 */
function expectWatcherHold(r: ILockRun, r2: ILockRun, label: string): void {
	const record1 = r2.parent + ':' + r2.parentIndex;
	expect(r2.parent, label + ': the second parent is record 1').to.equal(r.cand);
	for (const i of [0, 1] as const) {
		const found = watcherParentOf(r2, i);
		expect(
			found,
			label +
				': side ' +
				i +
				"'s chain watcher finds record 1 as the second candidate's parent"
		).to.equal(record1);
		dropParent(r2, i);
		report(r2, i, r2.cand, 0, found !== 'none');
		expect(
			depthGates(r2, i),
			label +
				': side ' +
				i +
				"'s depth is held by the release with the candidate in the mempool, by the plain gate"
		).to.deep.equal([['fundingDepth', true]]);
		setFundingDepth(r2, i, r2.cand, false);
		setFundingDepth(r2, i, r.cand, true);
		r2.p.managers[i].observeFinalFunding(r2.p.id, r.cand, r.height, false);
	}
}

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
		expectWatcherHold(r, r2, 'D5 second window');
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

	it("D5 (control). an asset opening with no splice converts to plain and back: in the second window, before any restart, the chain watcher finds record 1 as the second candidate's parent on both sides, and the candidate in the mempool keeps the depth, by the plain gate (the 5c1 diff review, M1)", async () => {
		const r = await lockRun(s, 'asset');
		await adoptBoth(r);
		const { r2 } = await convertAgain(r, ' D5 control');
		expectWatcherHold(r, r2, 'D5 control');
	});
});
