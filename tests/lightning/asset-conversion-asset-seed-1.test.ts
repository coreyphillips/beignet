/**
 * #2151 Step 5c2b2, contract sections 1, 2 and 6 with amendments v1.1 items
 * 4 and 7: an asset splice at an asset record's seed of N = 0, right after
 * the conversion, with no update round first. Started through side 0's
 * manager with the record splice host.
 *
 * - M1 (P3, a plain opening converted to asset): the splice binds state 0
 *   with no prior digest (decision 1), and no host is asked HTLC shares at
 *   state 0 (section 2, AST `drive`). While the child is pending the
 *   active funding is null, the type funds the record, and the listing
 *   says SPLICING with the child pending. The child locks and is adopted:
 *   the active funding, the type's funding and the listing name it. The
 *   first round runs over the child alone (section 4). After a restart,
 *   with the record's funding forgotten as the watcher does, the update
 *   height follows the child and the asset gate drives the depth (section
 *   6). A payment goes.
 * - M2: the same on the P4 shape (an asset opening, to plain, back to
 *   asset). Its depth pin follows the restart, as every depth pin on an
 *   asset opening does.
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { openingParent } from './helpers/channel-type-record';
import { STUB_COIN } from './helpers/conversion-managers';
import { ChannelState } from '../../src/lightning/channel/types';
import {
	activeOf,
	assetFundingOf,
	childReceiptOf,
	committedHeightOf,
	depthGates,
	expectPayment,
	forgetFunding,
	fundAssetEraSplice,
	importedOf,
	listedFundingOf,
	observeAssetChild,
	recordOutpoint,
	recordsOf,
	restartOver,
	roundMembersOf,
	seedRun,
	settleLong,
	spliceListingOf,
	typeFundingOf,
	updateHeightOf,
	type ILockRun
} from './helpers/conversion-lock';

/** The lock depth of the splices here. */
const DEPTH = 5;

/**
 * M1 on `r`, an asset record at its seed of 0: the splice at once, the
 * pending window, the lock and the adoption, the first round, a restart
 * with the depth pin, and a payment.
 */
async function spliceAtSeedOfZero(r: ILockRun, label: string): Promise<void> {
	const record = recordOutpoint(recordsOf(r, 0).at(-1)!);
	const recordTxid = record.split(':')[0];
	// Every funding before the splice: the opening's, then each record's.
	const before = [
		openingParent(r.p.stores[0], r.p.id).tx.getId(),
		...recordsOf(r, 0).map((rec) => recordOutpoint(rec).split(':')[0])
	];
	const child = await fundAssetEraSplice(r, label, { depth: DEPTH });
	expect(
		child.state,
		label + ": side 0's splice binds the seed state, 0"
	).to.equal('0');
	for (const i of [0, 1] as const) {
		expect(
			childReceiptOf(r, i, child).priorDigest,
			label +
				': side ' +
				i +
				"'s receipt binds no prior digest at the seed of 0 (decision 1)"
		).to.equal(undefined);
		expect(
			child.calls[i].includes('signSpliceExitHtlcs'),
			label +
				': side ' +
				i +
				"'s host is asked no HTLC shares at state 0 (section 2, AST drive)"
		).to.equal(false);
		expect(
			activeOf(r, i),
			label +
				': side ' +
				i +
				' has no active funding while the child is pending'
		).to.equal('none');
		expect(
			typeFundingOf(r, i),
			label +
				': side ' +
				i +
				"'s type still funds the record while the child is pending"
		).to.equal(record);
		expect(
			assetFundingOf(r, i),
			label +
				': side ' +
				i +
				"'s asset funding: the record's member active, the child pending"
		).to.deep.equal({ active: record, pending: [child.outpoint] });
		expect(
			spliceListingOf(r, i),
			label +
				': side ' +
				i +
				' lists the channel splicing, the child pending (section 6)'
		).to.deep.equal({
			state: ChannelState.SPLICING,
			fundingTxid: recordTxid,
			fundingOutputIndex: Number(record.split(':')[1]),
			fundingSatoshis: listedFundingOf(r, i).satoshis,
			payThroughSplice: false,
			pendingSpliceTxid: child.txid
		});
	}
	await observeAssetChild(r, child);
	for (const i of [0, 1] as const) {
		expect(
			importedOf(r, i),
			label + ': side ' + i + ' locks, adopts and imports the child'
		).to.include(child.txid);
		expect(
			[activeOf(r, i), typeFundingOf(r, i)],
			label + ': side ' + i + "'s active funding and type's funding: the child"
		).to.deep.equal([child.outpoint, child.outpoint]);
		const listing = r.p.managers[i].finalOpeningInfo(
			r.p.channelId
		)[0] as unknown as Record<string, unknown>;
		expect(
			{
				...listedFundingOf(r, i),
				previous: listing.previousFundingTxids,
				pending: listing.pendingSpliceTxid
			},
			label +
				': side ' +
				i +
				"'s listing names the child, its value, and every funding before it"
		).to.deep.equal({
			outpoint: child.outpoint,
			satoshis: String(child.value),
			previous: before,
			pending: undefined
		});
	}
	await expectPayment(r, r.G, label + ' the first round, over the child');
	for (const i of [0, 1] as const)
		expect(
			{
				members: roundMembersOf(r, i),
				pastSeed: BigInt(committedHeightOf(r, i)) > 0n
			},
			label +
				': side ' +
				i +
				"'s payment rounds, the first after the record, sign the child alone"
		).to.deep.equal({ members: [child.outpoint], pastSeed: true });
	await restartOver(r, [
		[r.cand, r.height],
		[child.txid, child.height!]
	]);
	await observeAssetChild(r, child);
	for (const i of [0, 1] as const) forgetFunding(r, i, r.cand);
	await settleLong(r.p);
	for (const i of [0, 1] as const) {
		expect(
			updateHeightOf(r, i),
			label +
				': side ' +
				i +
				"'s asset update height follows the child after a restart, the record forgotten (section 6)"
		).to.equal(r.chain.tipHeight);
		expect(
			depthGates(r, i),
			label +
				': side ' +
				i +
				"'s depth by the child's availability, through the asset gate (section 6)"
		).to.deep.equal([['assetSpliceSpendable', true]]);
	}
	await expectPayment(r, r.K, label + ' after a restart');
}

describe('Asset splices at an asset record seed 1 (#2151 Step 5c2b2, sections 1, 2 and 6: N = 0)', function () {
	this.timeout(180000);
	const s = scratch('conversion-asset-seed-1-');
	after((): void => s.release());
	afterEach((): void => {
		STUB_COIN.salt = '';
	});

	it("M1 (P3, N = 0). a plain opening converted to asset splices at once: the receipt binds state 0 with no prior digest and no HTLC shares are asked; while the child is pending the active funding is null and the listing says SPLICING; after the lock and the adoption the active funding, the type's funding and the listing name the child; the first round signs the child alone; after a restart the update height and the depth follow the child; a payment goes", async (): Promise<void> => {
		await spliceAtSeedOfZero(await seedRun(s, 'P3', 'M1'), 'M1');
	});

	it('M2 (P4, N = 0). an asset opening, to plain, back to asset: the same as M1', async (): Promise<void> => {
		await spliceAtSeedOfZero(await seedRun(s, 'P4', 'M2'), 'M2');
	});
});
