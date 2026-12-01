/**
 * #2151 Step 5c2b1, contract sections 5 and 7 with amendment v1.1 item 15:
 * the rounds and the exits of a converted channel's asset era with an
 * in-era asset splice.
 *
 * - L1 (P3): rounds sign the live output, pinned by the round's members,
 *   not by a payment's success: while the child is pending a payment's
 *   rounds hold the record's funding and the child; once the child is
 *   adopted, the child alone.
 * - L3 (P3 and P4, v1.1 item 15): a force close right after the adoption,
 *   before any round, with the record's funding forgotten as the watcher
 *   does: the exit broadcast spends the child, and our claim of it
 *   follows. A regression pin of the exit choice (v1.2 item 5).
 * - L7 (P4): an HTLC added after an in-era splice is claimed from its
 *   round: our commitment on the child in that round claims it.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { STUB_COIN } from './helpers/conversion-managers';
import { dispatcher, SCRIPT, spendsOf } from './helpers/conversion-two-exits';
import { updateMembers } from './helpers/record-splice-host';
import {
	addAssetHtlc,
	adoptBoth,
	assetEraSplice,
	convertAgain,
	expectPayment,
	forgetFunding,
	fundAssetEraSplice,
	importedOf,
	lockRun,
	observeAssetChild,
	recordOutpoint,
	recordsOf,
	roundMembersOf,
	type ILockRun
} from './helpers/conversion-lock';
import { assetSpliceUpdateHead } from '../../src/lightning/storage/asset-update-history';

/** The P3 or P4 asset record, adopted. */
async function shape(
	s: Scratch,
	kind: 'P3' | 'P4',
	label: string
): Promise<ILockRun> {
	const r = await lockRun(s, kind === 'P3' ? 'plain' : 'asset');
	await adoptBoth(r);
	if (kind === 'P3') return r;
	const { r2 } = await convertAgain(r, ' ' + label);
	await adoptBoth(r2);
	return r2;
}

/** Side i's claims of `tx` through its claim dispatcher. */
const claimsOf = (
	r: ILockRun,
	i: 0 | 1,
	tx: Transaction
): ReturnType<ReturnType<typeof dispatcher>> =>
	dispatcher(r.p.stores[i], r.p.roots[i])(r.p.channelId, tx, SCRIPT, 2);

describe('Asset splices on a converted channel 5 (#2151 Step 5c2b1, sections 5 and 7)', function () {
	this.timeout(180000);
	const s = scratch('conversion-asset-era-5-');
	after(() => s.release());
	afterEach(() => {
		STUB_COIN.salt = '';
	});

	it("L1 (P3). the rounds' members are the record's funding and the child while the child is pending, and the child alone once it is adopted (section 5)", async () => {
		const r = await shape(s, 'P3', 'L1');
		const record = recordOutpoint(recordsOf(r, 0).at(-1)!);
		await expectPayment(r, r.G, 'L1 a round in the era');
		for (const i of [0, 1] as const)
			expect(
				roundMembersOf(r, i),
				'side ' + i + "'s round members before the splice: the record's funding"
			).to.deep.equal([record]);
		const child = await fundAssetEraSplice(r, 'L1');
		// The pair's update host asserts the members it is shown (section 9).
		updateMembers(r.p, 2);
		await expectPayment(r, r.G, 'L1 while the child is pending');
		for (const i of [0, 1] as const)
			expect(
				roundMembersOf(r, i),
				'side ' +
					i +
					"'s round members while the child is pending: both outputs"
			).to.deep.equal([record, child.outpoint].sort());
		updateMembers(r.p, 1);
		await observeAssetChild(r, child);
		for (const i of [0, 1] as const)
			expect(importedOf(r, i), 'side ' + i + ' adopts the child').to.include(
				child.txid
			);
		await expectPayment(r, r.K, 'L1 after the adoption');
		for (const i of [0, 1] as const)
			expect(
				roundMembersOf(r, i),
				'side ' + i + "'s round members after the adoption: the child alone"
			).to.deep.equal([child.outpoint]);
	});

	for (const kind of ['P3', 'P4'] as const)
		it(
			'L3 (' +
				kind +
				"), v1.1 item 15. a force close right after the adoption, before any round, with the record's funding forgotten as the watcher does: the exit spends the child and our claim of it follows (a regression pin of the exit choice)",
			async () => {
				const r = await shape(s, kind, 'L3 ' + kind);
				await expectPayment(r, r.G, 'L3 a round in the era');
				const child = await assetEraSplice(r, 'L3 ' + kind);
				const i = 0 as const;
				forgetFunding(r, i, r.cand);
				const out = r.p.managers[i].forceClose(r.p.channelId, SCRIPT);
				expect(
					{ ok: out.ok, error: out.error },
					kind + ": side 0's force close"
				).to.deep.equal({ ok: true, error: undefined });
				const raw = (
					out.actions.find((a) => 'tx' in a) as { tx?: Buffer } | undefined
				)?.tx;
				expect(raw, kind + ': side 0 broadcasts an exit').to.not.equal(
					undefined
				);
				expect(
					spendsOf(raw!),
					kind + ": side 0's exit spends the child"
				).to.equal(child.txid);
				expect(
					claimsOf(r, i, Transaction.fromBuffer(raw!)).filter(
						(c) => c.relativeDelay > 0
					).length,
					kind + ': side 0 claims its delayed output of the exit'
				).to.be.greaterThan(0);
			}
		);

	it('L7 (P4). an HTLC added after an in-era splice is claimed from its round: our commitment on the child in that round claims the HTLC (section 7)', async () => {
		const r = await shape(s, 'P4', 'L7');
		await expectPayment(r, r.G, 'L7 a round in the era');
		const child = await assetEraSplice(r, 'L7');
		const htlc = await addAssetHtlc(r, 0, 'L7 HTLC');
		const head = assetSpliceUpdateHead(r.p.stores[0], r.p.id).committed!;
		const member = head.members.find(
			(m) => m.fundingTxid === child.txid && m.outputIndex === child.index
		);
		expect(
			member && head.htlcs.map((h) => h.id),
			"side 0's round holds the HTLC on the child"
		).to.deep.equal([String(htlc.id)]);
		const ours = Transaction.fromHex(member!.localCommitment);
		expect(
			claimsOf(r, 0, ours).flatMap((c) =>
				c.htlcId === undefined ? [] : [String(c.htlcId)]
			),
			"side 0's own commitment on the child claims the HTLC from its round"
		).to.deep.equal([String(htlc.id)]);
	});
});
