/**
 * #2151 Step 5c2b1, contract sections 2, 3, 6 and 8 with amendments v1.1
 * items 16 and 23 and v1.2 item 5: an asset splice on a converted channel
 * whose current type is an asset record, past the seed, started through
 * the manager with the record splice host (contract section 9).
 *
 * - K1 (P3 shape, a plain opening converted to asset): a round in the era,
 *   then an asset splice-in. While the child is pending the active
 *   funding is null, the type still funds the record, and the listing
 *   says SPLICING with the child pending (v1.1 item 23). Both restart in
 *   the pending window: each coordinator holds the child again and the
 *   start's last watch of the child is at the receipt's depth (v1.1 item
 *   16, v1.2 item 6). The child then locks and is adopted on both sides:
 *   the active funding, `loadFinalChannelType().funding` and the listing
 *   (outpoint, value, the previous and locked fundings) name the child; a
 *   payment, a restart and a payment go.
 * - K2: the same on the P4 shape (an asset opening, to plain, back to
 *   asset).
 * - S3 (the 5c2b1 mutation checks, P3): a second in-era splice over the
 *   adopted child. The era rule places it through the child, which joins
 *   the era with its receipt, so it locks and is adopted; the funding
 *   info, the active funding, the type's funding and the listing name the
 *   second child, with the record's funding and the first child before
 *   it, and a payment goes.
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { openingParent } from './helpers/channel-type-record';
import { STUB_COIN } from './helpers/conversion-managers';
import { ChannelState } from '../../src/lightning/channel/types';
import {
	activeOf,
	adoptBoth,
	assetEraSplice,
	assetFundingOf,
	convertAgain,
	coordinatorHas,
	currentTypeOf,
	expectPayment,
	fundAssetEraSplice,
	importedOf,
	listedFundingOf,
	lockRun,
	observeAssetChild,
	recordOutpoint,
	recordsOf,
	restartOver,
	spliceListingOf,
	typeFundingOf,
	type IAssetEraChild,
	type ILockRun
} from './helpers/conversion-lock';

/** The lock depth of the splices here: not the opening's 3, so a watch at the opening's depth shows. */
const DEPTH = 5;

/**
 * Section 11's K1 run on an asset record: a round, an asset splice-in
 * funded and pending, a restart in the pending window, the lock and the
 * adoption, then a payment, a restart and a payment.
 */
async function spliceOnAssetRecord(
	r: ILockRun,
	label: string
): Promise<IAssetEraChild> {
	const record = recordOutpoint(recordsOf(r, 0).at(-1)!);
	const recordTxid = record.split(':')[0];
	// Every funding before the splice: the opening's, then each record's.
	const before = [
		openingParent(r.p.stores[0], r.p.id).tx.getId(),
		...recordsOf(r, 0).map((rec) => recordOutpoint(rec).split(':')[0])
	];
	for (const i of [0, 1] as const)
		expect(
			currentTypeOf(r, i),
			label + ': side ' + i + "'s current type is an asset record"
		).to.equal('asset');
	await expectPayment(r, r.G, label + ' a round in the era');
	const child = await fundAssetEraSplice(r, label, { depth: DEPTH });
	for (const i of [0, 1] as const) {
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
				' lists the channel splicing, the child pending (v1.1 item 23)'
		).to.deep.equal({
			state: ChannelState.SPLICING,
			fundingTxid: recordTxid,
			fundingOutputIndex: Number(record.split(':')[1]),
			fundingSatoshis: listedFundingOf(r, i).satoshis,
			payThroughSplice: false,
			pendingSpliceTxid: child.txid
		});
	}
	// A restart in the pending window: the start registers the child again,
	// at the receipt's depth, and the chain watcher reports the record.
	const marks = [0, 1].map((i) => r.p.watches[i].length);
	await restartOver(r, [[r.cand, r.height]]);
	for (const i of [0, 1] as const) {
		expect(
			coordinatorHas(r, i, child.txid),
			label +
				': side ' +
				i +
				"'s coordinator holds the pending child after the restart"
		).to.equal(true);
		expect(
			r.p.watches[i]
				.slice(marks[i])
				.filter((w) => w.txid === child.txid)
				.map((w) => w.depth)
				.at(-1),
			label +
				': side ' +
				i +
				"'s start watches the pending child last at the receipt's depth (v1.1 item 16)"
		).to.equal(DEPTH);
	}
	await observeAssetChild(r, child);
	for (const i of [0, 1] as const) {
		expect(
			importedOf(r, i),
			label + ': side ' + i + ' locks and adopts the child after the restart'
		).to.include(child.txid);
		expect(
			activeOf(r, i),
			label + ': side ' + i + "'s active funding is the child"
		).to.equal(child.outpoint);
		expect(
			typeFundingOf(r, i),
			label + ': side ' + i + "'s loadFinalChannelType().funding is the child"
		).to.equal(child.outpoint);
		const listing = r.p.managers[i].finalOpeningInfo(
			r.p.channelId
		)[0] as unknown as Record<string, unknown>;
		expect(
			{
				...listedFundingOf(r, i),
				previous: listing.previousFundingTxids,
				locked: listing.lockedFundingTxids,
				pending: listing.pendingSpliceTxid
			},
			label +
				': side ' +
				i +
				"'s listing names the child, its value, and every funding before it (v1.1 item 23)"
		).to.deep.equal({
			outpoint: child.outpoint,
			satoshis: String(child.value),
			previous: before,
			locked: [...before, child.txid],
			pending: undefined
		});
	}
	await expectPayment(r, r.G, label + ' after the adoption');
	await restartOver(r, [
		[r.cand, r.height],
		[child.txid, child.height!]
	]);
	await observeAssetChild(r, child);
	await expectPayment(r, r.K, label + ' after a restart');
	return child;
}

describe('Asset splices on a converted channel 1 (#2151 Step 5c2b1, sections 2, 3, 6 and 8)', function () {
	this.timeout(180000);
	const s = scratch('conversion-asset-era-1-');
	after(() => s.release());
	afterEach(() => {
		STUB_COIN.salt = '';
	});

	it("K1 (P3). a plain opening converted to asset: a round, then an asset splice-in; while the child is pending the active funding is null, the type funds the record and the listing says SPLICING; a restart in the pending window registers the child at the receipt's depth and the coordinator locks it; after the adoption the active funding, the type's funding and the listing name the child; a payment, a restart and a payment go", async () => {
		const r = await lockRun(s, 'plain');
		await adoptBoth(r);
		await spliceOnAssetRecord(r, 'K1');
	});

	it('K2 (P4). an asset opening, to plain, back to asset: the same as K1', async () => {
		const r = await lockRun(s, 'asset');
		await adoptBoth(r);
		const { r2 } = await convertAgain(r, ' K2 second');
		await adoptBoth(r2);
		await spliceOnAssetRecord(r2, 'K2');
	});

	it("S3 (P3), the 5c2b1 mutation checks. a second in-era splice over the adopted child is placed in the record's era through the child: it locks and is adopted, and the funding info, the active funding, the type's funding and the listing name it, with the record's funding and the first child before it (section 2)", async () => {
		const r = await lockRun(s, 'plain');
		await adoptBoth(r);
		const recordTxid = recordOutpoint(recordsOf(r, 0).at(-1)!).split(':')[0];
		await expectPayment(r, r.G, 'S3 a round in the era');
		const first = await assetEraSplice(r, 'S3 first');
		await expectPayment(r, r.K, 'S3 a round on the first child');
		const second = await assetEraSplice(r, 'S3 second');
		expect(
			second.tx.ins.some(
				(input) =>
					Buffer.from(input.hash).reverse().toString('hex') +
						':' +
						input.index ===
					first.outpoint
			),
			"S3: the second child spends the first child's output"
		).to.equal(true);
		for (const i of [0, 1] as const) {
			expect(
				assetFundingOf(r, i),
				'S3: side ' + i + "'s asset funding: the second child active"
			).to.deep.equal({ active: second.outpoint, pending: [] });
			expect(
				r.p.stores[i].loadAssetSpliceFundingInfo(r.p.id).previousFundingTxids,
				'S3: side ' +
					i +
					"'s previous fundings: the record's, then the first child"
			).to.deep.equal([recordTxid, first.txid]);
			expect(
				[activeOf(r, i), typeFundingOf(r, i), listedFundingOf(r, i).outpoint],
				'S3: side ' +
					i +
					"'s active funding, type's funding and listing name the second child"
			).to.deep.equal([second.outpoint, second.outpoint, second.outpoint]);
		}
		await expectPayment(r, r.G, 'S3 after the second adoption');
	});
});
