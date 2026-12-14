/**
 * #2151 Step 5c2b1, contract section 8 with amendments v1.1 items 3 and
 * 17: reestablish of a converted channel with an in-era asset splice.
 *
 * - K6 (a) (P3 and P4): a reconnect after our splice_locked and before
 *   the peer's: no report, warning or exit on either side, our TLV 5 names
 *   the child, and both adopt once the peer locks.
 * - K6 (b) (P3 and P4, v1.1 item 3): a reconnect during an in-era
 *   construction, with the peer's channel_reestablish and its next frames
 *   delivered in one turn: the attempt resumes and both hold the funded
 *   child.
 * - Q1 (the 5c2b1 mutation checks, P5: an asset opening that spliced in
 *   era 0, to plain, back to asset): before the record era's first lock,
 *   each side's TLV 5 names the record's funding, the era's expected
 *   funding, not era 0's child, whose lock row is the scope's last
 *   (v1.1 item 17).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { MessageType } from './helpers/conversion-funding';
import { STUB_COIN, type IWireMessage } from './helpers/conversion-managers';
import {
	adoptBoth,
	assembledChildOf,
	convertAgain,
	deliverNow,
	expectPayment,
	fundAssetEraSplice,
	importedOf,
	lockFrom,
	lockRun,
	marksOf,
	observeAssetChild,
	quietReestablish,
	settleLong,
	splicedAssetRun,
	startAssetEraSplice,
	tlv5Names,
	type ILockRun
} from './helpers/conversion-lock';

/** The P3 asset record (a plain opening converted to asset), adopted. */
async function p3(s: ReturnType<typeof scratch>): Promise<ILockRun> {
	const r = await lockRun(s, 'plain');
	await adoptBoth(r);
	return r;
}

/** The P4 asset record (an asset opening, to plain, back to asset), adopted. */
async function p4(
	s: ReturnType<typeof scratch>,
	label: string
): Promise<ILockRun> {
	const r = await lockRun(s, 'asset');
	await adoptBoth(r);
	const { r2 } = await convertAgain(r, ' ' + label);
	await adoptBoth(r2);
	return r2;
}

/**
 * K6 (a) on `r`: side 0 locks the child alone (its splice_locked lost), a
 * reconnect, then side 1 locks: nothing is reported, warned or exited,
 * side 0's TLV 5 names the child, and both adopt.
 */
async function reestablishAfterOurLock(
	r: ILockRun,
	label: string
): Promise<void> {
	await expectPayment(r, r.G, label + ' a round in the era');
	const child = await fundAssetEraSplice(r, label);
	r.p.link.drop(lockFrom(0));
	await observeAssetChild(r, child, [0]);
	r.p.link.clearRules();
	expect(
		[importedOf(r, 0), importedOf(r, 1)],
		label + ': neither side adopts with only side 0 locked'
	).to.deep.equal([[], []]);
	const marks = [marksOf(r, 0), marksOf(r, 1)];
	const names = await tlv5Names(r);
	expect(
		names[0],
		label + "'s side 0 TLV 5 names the child it locked"
	).to.equal(child.txid);
	for (const i of [0, 1] as const) {
		expect(
			r.p.errors[i].slice(marks[i].errors),
			label + ': side ' + i + ' reports nothing across the reconnect'
		).to.deep.equal([]);
		quietReestablish(r, i, marks[i]);
	}
	await observeAssetChild(r, child, [1]);
	for (const i of [0, 1] as const)
		expect(
			importedOf(r, i),
			label + ': side ' + i + ' adopts the child'
		).to.include(child.txid);
	await expectPayment(r, r.K, label + ' after the adoption');
}

/**
 * K6 (b) on `r`: the in-era attempt stops in its construction (side 1's
 * construction checkpoint lost), both disconnect, and on the reconnect
 * side 1's channel_reestablish and the frames it sends on resuming reach
 * side 0 in one turn (v1.1 item 3): the attempt resumes and both hold the
 * same funded child.
 */
async function reestablishInConstruction(
	r: ILockRun,
	label: string
): Promise<void> {
	await expectPayment(r, r.G, label + ' a round in the era');
	const checkpoint = (m: IWireMessage): boolean =>
		m.from === 1 && m.name === 'asset_splice:6';
	r.p.link.drop(checkpoint, true);
	const { out } = await startAssetEraSplice(r, label);
	expect(out, label + ': side 0 starts the asset splice').to.equal('ok');
	expect(
		r.p.stores[0]
			.readAssetSpliceJournal<{ kind: string }>(r.p.id)
			.records.some((x) => x.kind === 'construction-start'),
		label + ': side 0 is in the construction'
	).to.equal(true);
	expect(
		[assembledChildOf(r, 0), assembledChildOf(r, 1)],
		label + ': neither side has assembled a child yet'
	).to.deep.equal([undefined, undefined]);
	r.p.link.clearRules();
	r.p.disconnect();
	await r.p.settle();
	r.p.link.hold((m: IWireMessage): boolean => m.from === 1);
	await r.p.reconnect();
	await settleLong(r.p);
	const held = r.p.link.held.splice(0);
	r.p.link.clearRules();
	expect(
		held[0]?.type,
		label + ": side 1's first held message is its channel_reestablish"
	).to.equal(MessageType.CHANNEL_REESTABLISH);
	expect(
		held.some((m) => m.name.startsWith('asset_splice')),
		label + ': side 1 sends an exchange frame on resuming'
	).to.equal(true);
	deliverNow(r, 0, held);
	for (let k = 0; k < 4; k++) await settleLong(r.p);
	const children = [
		assembledChildOf(r, 0)?.getId(),
		assembledChildOf(r, 1)?.getId()
	];
	expect(
		children[0],
		label + ': side 0 assembles the child after the reconnect'
	).to.be.a('string');
	expect(children[1], label + ': side 1 assembles the same child').to.equal(
		children[0]
	);
}

describe('Asset splices on a converted channel 4 (#2151 Step 5c2b1, section 8)', function () {
	this.timeout(180000);
	const s = scratch('conversion-asset-era-4-');
	after(() => s.release());
	afterEach(() => {
		STUB_COIN.salt = '';
	});

	it("K6 (a). a reconnect after our splice_locked and before the peer's: nothing reported, warned or exited, our TLV 5 names the child, and both adopt once the peer locks, on P3 and P4 (section 8)", async () => {
		await reestablishAfterOurLock(await p3(s), 'K6 (a) P3');
		await reestablishAfterOurLock(await p4(s, 'K6 (a) P4'), 'K6 (a) P4');
	});

	it("Q1 (P5), the 5c2b1 mutation checks. before the record era's first lock, each side's TLV 5 names the record's funding, not era 0's child, whose lock row is the scope's last (v1.1 item 17)", async () => {
		const { r } = await splicedAssetRun(s);
		await adoptBoth(r);
		const { r2 } = await convertAgain(r, ' Q1 second');
		await adoptBoth(r2);
		for (const i of [0, 1] as const)
			expect(
				r2.p.stores[i]
					.readAssetSpliceJournal<{
						kind: string;
						event?: { kind: string; terms: { txid: string } };
					}>(r2.p.id)
					.records.filter(
						(x): boolean =>
							x.kind === 'asset-splice-lock' && x.event?.kind === 'local'
					)
					.map((x): string => x.event!.terms.txid),
				'Q1: side ' + i + "'s only local lock rows are era 0's child's"
			).to.deep.equal([r.parent]);
		expect(
			await tlv5Names(r2),
			"Q1: both sides' TLV 5 names the asset record's funding"
		).to.deep.equal([r2.cand, r2.cand]);
	});

	it("K6 (b). a reconnect during an in-era construction, the peer's channel_reestablish and its next frames delivered in one turn: the attempt resumes and both hold the funded child, on P3 and P4 (v1.1 item 3)", async () => {
		await reestablishInConstruction(await p3(s), 'K6 (b) P3');
		await reestablishInConstruction(await p4(s, 'K6 (b) P4'), 'K6 (b) P4');
	});
});
