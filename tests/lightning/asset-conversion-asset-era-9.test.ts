/**
 * #2151 Step 5c2b1, contract sections 2, 7 and 9 with the diff review's
 * SHOULD-3: a second in-era asset splice over an adopted child with no
 * update round since the first splice.
 *
 * - X1 (P3): a round, splice 1 adopted, then splice 2 over child 1 at the
 *   same committed state. Child 1 is a member of that state only through
 *   splice 1's receipt, so the test host reads it as the engine does
 *   (`assetUpdateFundingMembers`), and the signature round takes child
 *   1's HTLC signatures from splice 1's frame. Splice 2 spends child 1,
 *   locks and is adopted: the funding info, the active funding, the
 *   type's funding and the listing name child 2, with the record's funding
 *   and child 1 before it. Each child's commitments at the shared state
 *   are matched by their own receipt, with no round update. A payment, a
 *   restart and a payment go.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { scratch } from './helpers/channel-type-pairs';
import { STUB_COIN } from './helpers/conversion-managers';
import { matchedAssetPayoutViews } from '../../src/lightning/chain/asset-splice-output-view';
import { finalBranchReaders } from '../../src/lightning/storage/final-branch-readers';
import {
	activeOf,
	adoptBoth,
	assetEraSplice,
	assetFundingOf,
	committedHeightOf,
	expectPayment,
	listedFundingOf,
	lockRun,
	observeAssetChild,
	recordOutpoint,
	recordsOf,
	restartOver,
	spliceReceiptsOf,
	typeFundingOf
} from './helpers/conversion-lock';

describe('Asset splices on a converted channel 9 (#2151 Step 5c2b1, sections 2, 7 and 9: a second splice with no round since)', function () {
	// X1 runs about 80 s alone and came near 180 s under load: its budget
	// has headroom (#2151 Step 5c2b2, v1.1 item 11).
	this.timeout(360000);
	const s = scratch('conversion-asset-era-9-');
	after(() => s.release());
	afterEach(() => {
		STUB_COIN.salt = '';
	});

	it("X1 (P3), diff review SHOULD-3. a second in-era splice over child 1 with no round since splice 1: it binds the same state, spends child 1, locks and is adopted; the funding info, the active funding, the type's funding and the listing name child 2; each child's commitments at the shared state match their own receipt; a payment, a restart and a payment go", async () => {
		const r = await lockRun(s, 'plain');
		await adoptBoth(r);
		const recordTxid = recordOutpoint(recordsOf(r, 0).at(-1)!).split(':')[0];
		await expectPayment(r, r.G, 'X1 a round in the era');
		const state = committedHeightOf(r, 0);
		const first = await assetEraSplice(r, 'X1 first');
		const second = await assetEraSplice(r, 'X1 second');
		expect(
			[first.state, second.state, committedHeightOf(r, 0)],
			'X1: both splices bind the committed state, with no round since'
		).to.deep.equal([state, state, state]);
		expect(
			second.tx.ins.some(
				(input): boolean =>
					Buffer.from(input.hash).reverse().toString('hex') +
						':' +
						input.index ===
					first.outpoint
			),
			"X1: child 2 spends child 1's output"
		).to.equal(true);
		for (const i of [0, 1] as const) {
			expect(
				assetFundingOf(r, i),
				'X1: side ' + i + "'s asset funding: child 2 active"
			).to.deep.equal({ active: second.outpoint, pending: [] });
			expect(
				r.p.stores[i].loadAssetSpliceFundingInfo(r.p.id).previousFundingTxids,
				'X1: side ' + i + "'s previous fundings: the record's, then child 1"
			).to.deep.equal([recordTxid, first.txid]);
			expect(
				[activeOf(r, i), typeFundingOf(r, i), listedFundingOf(r, i).outpoint],
				'X1: side ' +
					i +
					"'s active funding, type's funding and listing name child 2"
			).to.deep.equal([second.outpoint, second.outpoint, second.outpoint]);
		}
		for (const child of [first, second]) {
			const receipt = spliceReceiptsOf(r, 0).find(
				(e): boolean => e.candidate.fundingTxid === child.txid
			);
			const branch = finalBranchReaders(r.p.stores[0])
				?.finalChannelFundings(r.p.id)
				.find(
					(f): boolean => f.txid === child.txid && f.outputIndex === child.index
				);
			for (const [holder, hex] of [
				['local', receipt!.candidate.localCommitment],
				['remote', receipt!.candidate.remoteCommitment]
			] as const)
				expect(
					matchedAssetPayoutViews(
						r.p.stores[0],
						r.p.id,
						Transaction.fromHex(hex),
						branch
					).map(
						(v): Record<string, unknown> => ({
							holder: v.holder,
							digest: v.splice?.finalDigest,
							update: v.update
						})
					),
					'X1: side 0 matches the ' +
						holder +
						' commitment on ' +
						child.outpoint +
						' by its own receipt'
				).to.deep.equal([{ holder, digest: child.digest, update: undefined }]);
		}
		await expectPayment(r, r.G, 'X1 after the second adoption');
		await restartOver(r, [
			[r.cand, r.height],
			[first.txid, first.height!],
			[second.txid, second.height!]
		]);
		await observeAssetChild(r, second);
		await expectPayment(r, r.K, 'X1 after a restart');
	});
});
