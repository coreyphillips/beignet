/**
 * #2151 Step 5c2b2, contract sections 0, 2, 3 and 6: an asset splice at an
 * asset record's seed of N = 0 over an era 0 splice, a later conversion
 * over a seed child, and an HTLC after a seed splice.
 *
 * - M4 (P5, an asset opening that spliced in era 0 at state 0, to plain,
 *   back to asset): era 0's state-0 receipt does not collide with the
 *   record's seed of 0. The seed state's funding members are the record's
 *   funding alone; the splice at once binds state 0, locks and is
 *   adopted; the seed state's members are then the record's funding and
 *   the child, and a payment's rounds sign the child alone.
 * - M8 (P3): a later conversion over the adopted seed child, with no round
 *   since the splice. The storage's conversion parent reader passes, the
 *   conversion's parent is the child; it is released, locks and is
 *   adopted, the new record's parent is the child; a payment, a restart
 *   and a payment go.
 * - M9 (P4): an HTLC added after a seed splice is held by the round's
 *   member on the child, and side 0's own commitment on the child in that
 *   round claims it (section 3: claimed from its round).
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { scratch } from './helpers/channel-type-pairs';
import { STUB_COIN } from './helpers/conversion-managers';
import { dispatcher, SCRIPT } from './helpers/conversion-two-exits';
import { assetUpdateFundingMembers } from '../../src/lightning/storage/asset-splice-exit-proofs';
import { assetSpliceUpdateHead } from '../../src/lightning/storage/asset-update-history';
import {
	addAssetHtlc,
	adoptBoth,
	assetEraSplice,
	assetParentError,
	convertAgain,
	expectPayment,
	outcome,
	recordOutpoint,
	recordsOf,
	restartBoth,
	roundMembersOf,
	seedRun,
	spliceReceiptsOf,
	type ILockRun
} from './helpers/conversion-lock';

/** Side i's funding members of its seed state (the committed state at the seed), as sorted `txid:index`, or the reader's throw. */
function seedMembersOf(r: ILockRun, i: 0 | 1): string[] | string {
	const seed = assetSpliceUpdateHead(r.p.stores[i], r.p.id).committed!;
	let members: string[] = [];
	const out = outcome((): void => {
		members = assetUpdateFundingMembers(r.p.stores[i], r.p.id, seed)
			.map((m): string => m.fundingTxid + ':' + m.outputIndex)
			.sort();
	});
	return out === 'ok' ? members : out;
}

describe('Asset splices at an asset record seed 6 (#2151 Step 5c2b2, sections 0, 2, 3 and 6: P5, a later conversion, an HTLC)', function () {
	this.timeout(180000);
	const s = scratch('conversion-asset-seed-6-');
	after((): void => s.release());
	afterEach((): void => {
		STUB_COIN.salt = '';
	});

	it("M4 (P5, N = 0). era 0's state-0 receipt does not collide with the record's seed of 0: the seed state's members are the record's funding alone; the splice at once binds state 0, locks and is adopted; the seed state's members are then the record's funding and the child; a payment's rounds sign the child alone", async (): Promise<void> => {
		const r = await seedRun(s, 'P5', 'M4');
		const record = recordOutpoint(recordsOf(r, 0).at(-1)!);
		for (const i of [0, 1] as const) {
			expect(
				spliceReceiptsOf(r, i).some(
					(e): boolean => e.stateNumber === '0' && !e.priorDigest
				),
				'side ' + i + " holds era 0's receipt at state 0, with no digest"
			).to.equal(true);
			expect(
				seedMembersOf(r, i),
				'side ' +
					i +
					"'s seed state's funding members: the record's funding alone, era 0's receipt left out"
			).to.deep.equal([record]);
		}
		const child = await assetEraSplice(r, 'M4');
		expect(
			child.state,
			"side 0's splice binds the record's seed state, 0"
		).to.equal('0');
		for (const i of [0, 1] as const)
			expect(
				seedMembersOf(r, i),
				'side ' +
					i +
					"'s seed state's funding members after the adoption: the record's funding and the child"
			).to.deep.equal([record, child.outpoint].sort());
		await expectPayment(r, r.G, 'M4 after the adoption');
		for (const i of [0, 1] as const)
			expect(
				roundMembersOf(r, i),
				'side ' + i + "'s payment rounds sign the child alone"
			).to.deep.equal([child.outpoint]);
	});

	it("M8 (P3, N = 0). a later conversion over the adopted seed child, with no round since the splice: the conversion parent reader passes and the parent is the child; it is released, locks and is adopted with the child as the new record's parent; a payment, a restart and a payment go", async (): Promise<void> => {
		const r = await seedRun(s, 'P3', 'M8');
		const child = await assetEraSplice(r, 'M8');
		for (const i of [0, 1] as const)
			expect(
				assetParentError(r.p.stores[i], r.p.id),
				'side ' +
					i +
					"'s conversion parent reader passes over the seed child (assetParentMember)"
			).to.equal(undefined);
		const { r2 } = await convertAgain(r, ' M8 later');
		expect(
			r2.parent + ':' + r2.parentIndex,
			"G's later conversion parent is the seed child"
		).to.equal(child.outpoint);
		await adoptBoth(r2);
		for (const i of [0, 1] as const)
			expect(
				recordsOf(r2, i).at(-1)!.parent,
				'side ' + i + "'s new record's parent is the seed child"
			).to.deep.equal({ txid: child.txid, outputIndex: child.index });
		await expectPayment(r2, r2.K, 'M8 in the new type');
		await restartBoth(r2);
		await expectPayment(r2, r2.G, 'M8 after a restart');
	});

	it("M9 (P4, N = 0). an HTLC added after a seed splice is held by the round's member on the child, and side 0's own commitment on the child in that round claims it (section 3)", async (): Promise<void> => {
		const r = await seedRun(s, 'P4', 'M9');
		const child = await assetEraSplice(r, 'M9');
		const htlc = await addAssetHtlc(r, 0, 'M9 HTLC');
		const head = assetSpliceUpdateHead(r.p.stores[0], r.p.id).committed!;
		const member = head.members.find(
			(m): boolean =>
				m.fundingTxid === child.txid && m.outputIndex === child.index
		);
		expect(
			member && head.htlcs.map((h): string => h.id),
			"side 0's round holds the HTLC on the child"
		).to.deep.equal([String(htlc.id)]);
		expect(
			dispatcher(r.p.stores[0], r.p.roots[0])(
				r.p.channelId,
				Transaction.fromHex(member!.localCommitment),
				SCRIPT,
				2
			).flatMap((c): string[] =>
				c.htlcId === undefined ? [] : [String(c.htlcId)]
			),
			"side 0's own commitment on the child claims the HTLC from its round"
		).to.deep.equal([String(htlc.id)]);
	});
});
