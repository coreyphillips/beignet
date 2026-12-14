/**
 * #2151 Step 5c2b2, the mutation survivors Q10 and R4 (contract v1.1
 * items 3 and 8, NIT-12): a seed member is matched by txid and output
 * index, never by the output index alone. The record splice host puts the
 * child's funding output first (`fundingFirst`), so every child's funding
 * output is at the record funding's output index, 0, and only the txid
 * tells a child from the seed's member.
 *
 * The indices cannot be met by looping fixtures: the conversion's funding
 * output has the lowest output serial id (index 0), and the host's child
 * has its funding output after its change output (index 1) in every
 * fixture, so only the host's serial ids move it.
 *
 * - M10 (P3, N = 2), funding first: the second splice at the seed over
 *   child 1 goes, its parent's HTLC signatures answered from child 1's
 *   frame (child 1 is no seed member, though at the seed member's output
 *   index); the rounds while candidate 2 is pending sign both children,
 *   each taking its own construction's nonce; after the adoption, child 2
 *   alone (the survivors Q10 and R4).
 * - M5 (P3, N = 0), funding first: with the seed splice pending, a
 *   payment's rounds sign the record's funding and the child, the child
 *   taking its construction's nonce and the seed's member the seed's; after
 *   the adoption, the child alone (the survivor R4).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { STUB_COIN } from './helpers/conversion-managers';
import { updateMembers } from './helpers/record-splice-host';
import {
	expectPayment,
	fundAssetEraSplice,
	importedOf,
	observeAssetChild,
	recordOutpoint,
	recordsOf,
	roundMembersOf,
	secondSpliceAtSeed,
	seedRun,
	spliceReceiptsOf,
	type ILockRun
} from './helpers/conversion-lock';

/** The output index of side 0's record funding, `txid:index`'s index. */
const recordIndexOf = (r: ILockRun): number =>
	Number(recordOutpoint(recordsOf(r, 0).at(-1)!).split(':')[1]);

describe('Asset splices at an asset record seed 10 (#2151 Step 5c2b2, the survivors Q10 and R4: a child at the seed member output index)', function () {
	this.timeout(180000);
	const s = scratch('conversion-asset-seed-10-');
	after((): void => s.release());
	afterEach((): void => {
		STUB_COIN.salt = '';
	});

	it("M10 (P3, N = 2), funding first. both children's funding outputs are at the record funding's output index: the second splice at the seed over child 1 goes with child 1's frame record as its parent's HTLC signatures; while candidate 2 is pending a payment signs both children; after the adoption, child 2 alone", async (): Promise<void> => {
		const r = await seedRun(s, 'P3', 'M10 first', 2);
		await secondSpliceAtSeed(r, 2, 'M10 first', { fundingFirst: true });
		const index = recordIndexOf(r);
		expect(
			spliceReceiptsOf(r, 0).map((e): number => e.candidate.outputIndex),
			"M10 first: both children's funding outputs are at the record funding's output index, " +
				index
		).to.deep.equal([index, index]);
	});

	it("M5 (P3, N = 0), funding first. the child's funding output is at the record funding's output index: with the seed splice pending a payment's rounds sign the record's funding and the child; after the adoption, the child alone", async (): Promise<void> => {
		const label = 'M5 first';
		const r = await seedRun(s, 'P3', label);
		const record = recordOutpoint(recordsOf(r, 0).at(-1)!);
		const child = await fundAssetEraSplice(r, label, { fundingFirst: true });
		expect(
			child.index,
			label +
				": the child's funding output is at the record funding's output index"
		).to.equal(recordIndexOf(r));
		// The pair's update host asserts the members it is shown.
		updateMembers(r.p, 2);
		await expectPayment(r, r.G, label + ' while pending');
		for (const i of [0, 1] as const)
			expect(
				roundMembersOf(r, i),
				label +
					': side ' +
					i +
					"'s rounds while the seed splice is pending sign the record's funding and the child"
			).to.deep.equal([record, child.outpoint].sort());
		updateMembers(r.p, 1);
		await observeAssetChild(r, child);
		for (const i of [0, 1] as const)
			expect(
				importedOf(r, i),
				label + ': side ' + i + ' adopts the child'
			).to.include(child.txid);
		await expectPayment(r, r.K, label + ' after the adoption');
		for (const i of [0, 1] as const)
			expect(
				roundMembersOf(r, i),
				label +
					': side ' +
					i +
					"'s rounds after the adoption sign the child alone"
			).to.deep.equal([child.outpoint]);
	});
});
