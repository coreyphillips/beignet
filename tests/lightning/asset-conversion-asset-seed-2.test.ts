/**
 * #2151 Step 5c2b2, contract section 3 with amendments v1.1 items 2 and 3
 * (decision 2): an asset splice at an asset record's seed of N = 2 (two
 * update_fee rounds before the conversion), where the parent has no HTLC
 * signatures. Started through side 0's manager with the record splice
 * host, which answers none for a seed member's parent (v1.1 item 9).
 *
 * - M3 (a): the hosts answer no `htlcSignatures` for the parent, and the
 *   splice goes: it binds state 2 with the record's seed digest as its
 *   prior digest, the hosts are asked HTLC shares (state 2 > 0), and it
 *   locks, is adopted, and a payment goes.
 * - M3 (b): a parent answer with a value is refused with the code's text
 *   (v1.1 item 2), a non-empty one and the empty string alike (one case
 *   each: a refused attempt leaves the channel busy), on each side;
 *   neither side assembles a child.
 * - M3 (c): a candidate answer with no `htlcSignatures` is still refused
 *   at a seed of N >= 1 (the candidate's record 65537), with the base's
 *   text; neither side assembles a child.
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { STUB_COIN } from './helpers/conversion-managers';
import type {
	ExitAnswer,
	RecordSpliceExits
} from './helpers/record-splice-host';
import type { IAssetSpliceExitEvidence } from '../../src/lightning/channel/asset-splice-signature-round';
import {
	assembledChildOf,
	assetEraSplice,
	childReceiptOf,
	expectPayment,
	LOCK_5C2B2_TEXTS,
	recordsOf,
	roundMembersOf,
	seedRun,
	startAssetEraSplice,
	type ILockRun
} from './helpers/conversion-lock';
import type { IFinalAssetSeed } from '../../src/lightning/storage/final-channel-type';

/** Evidence with no `htlcSignatures`. */
function withoutSignatures(
	e: IAssetSpliceExitEvidence
): IAssetSpliceExitEvidence {
	const copy = { ...e };
	delete copy.htlcSignatures;
	return copy;
}

/** An answer whose parent evidence carries `value` as both holders' HTLC signatures. */
const parentValue =
	(value: string): ExitAnswer =>
	(exits: RecordSpliceExits): RecordSpliceExits => ({
		...exits,
		parent: {
			local: { ...exits.parent.local, htlcSignatures: value },
			remote: { ...exits.parent.remote, htlcSignatures: value }
		}
	});

/** An answer whose candidate evidence carries no HTLC signatures. */
const candidateAbsent: ExitAnswer = (
	exits: RecordSpliceExits
): RecordSpliceExits => ({
	...exits,
	candidate: {
		local: withoutSignatures(exits.candidate.local),
		remote: withoutSignatures(exits.candidate.remote)
	}
});

/**
 * A start of side 0 at the seed with each side's answer changed by
 * `answer`: what each side reported since the start, and whether either
 * side assembled a child.
 */
async function refusedStart(
	r: ILockRun,
	label: string,
	answer: ExitAnswer
): Promise<{ out: string; reported: string[][]; assembled: boolean[] }> {
	const marks = [r.p.errors[0].length, r.p.errors[1].length];
	const before = [0, 1].map(
		(i): string | undefined => assembledChildOf(r, i as 0 | 1)?.getId()
	);
	const { out } = await startAssetEraSplice(r, label, {
		answers: [answer, answer]
	});
	return {
		out,
		reported: [0, 1].map((i): string[] => r.p.errors[i].slice(marks[i])),
		assembled: [0, 1].map(
			(i): boolean => assembledChildOf(r, i as 0 | 1)?.getId() !== before[i]
		)
	};
}

describe('Asset splices at an asset record seed 2 (#2151 Step 5c2b2, section 3: N = 2)', function () {
	this.timeout(180000);
	const s = scratch('conversion-asset-seed-2-');
	after((): void => s.release());
	afterEach((): void => {
		STUB_COIN.salt = '';
	});

	it("M3 (a) (P3, N = 2). the hosts answer no HTLC signatures for the seed member's parent and the splice goes: it binds state 2 with the record's seed digest, the hosts are asked HTLC shares, and it locks and is adopted; a payment goes", async (): Promise<void> => {
		const r = await seedRun(s, 'P3', 'M3 a', 2);
		const seen: (string | undefined)[][] = [[], []];
		const record =
			(i: 0 | 1): ExitAnswer =>
			(exits: RecordSpliceExits): RecordSpliceExits => {
				seen[i].push(
					exits.parent.local.htlcSignatures,
					exits.parent.remote.htlcSignatures
				);
				return exits;
			};
		const child = await assetEraSplice(r, 'M3 a', {
			answers: [record(0), record(1)]
		});
		expect(child.state, "side 0's splice binds the seed state, 2").to.equal(
			'2'
		);
		for (const i of [0, 1] as const) {
			expect(
				seen[i].length > 0 && seen[i].every((x): boolean => x === undefined),
				'side ' +
					i +
					"'s host answers no HTLC signatures for the parent at the seed (decision 2)"
			).to.equal(true);
			expect(
				childReceiptOf(r, i, child).priorDigest,
				'side ' +
					i +
					"'s receipt binds the record's seed digest at a seed of N >= 1 (v1.1 item 4)"
			).to.equal(
				(recordsOf(r, i).at(-1)!.seed as unknown as IFinalAssetSeed).digest
			);
			expect(
				child.calls[i],
				'side ' + i + "'s host is asked HTLC shares at state 2"
			).to.include('signSpliceExitHtlcs');
		}
		await expectPayment(r, r.G, 'M3 a after the adoption');
		for (const i of [0, 1] as const)
			expect(
				roundMembersOf(r, i),
				'side ' + i + "'s round after the adoption signs the child alone"
			).to.deep.equal([child.outpoint]);
	});

	for (const value of ['0a1b', ''])
		it(
			"M3 (b) (P3, N = 2), the parent answer '" +
				value +
				"'. a parent answer with a value, the empty string too, is refused at a seed member with the code's text on each side (v1.1 item 2); neither side assembles a child",
			async (): Promise<void> => {
				const r = await seedRun(s, 'P3', 'M3 b ' + (value || 'empty'), 2);
				expect(
					await refusedStart(
						r,
						'M3 b ' + (value || 'empty'),
						parentValue(value)
					),
					"each side's verification of the parent answer '" +
						value +
						"': refused with the code's text, and no child assembled"
				).to.deep.equal({
					out: 'ok',
					reported: [
						[LOCK_5C2B2_TEXTS.seedParentHtlcs],
						[LOCK_5C2B2_TEXTS.seedParentHtlcs]
					],
					assembled: [false, false]
				});
			}
		);

	it('M3 (c) (P3, N = 2). a candidate answer with no HTLC signatures is still refused at a seed of N >= 1, on each side; neither side assembles a child', async (): Promise<void> => {
		const r = await seedRun(s, 'P3', 'M3 c', 2);
		expect(
			await refusedStart(r, 'M3 c', candidateAbsent),
			"each side's verification of a candidate answer with no HTLC signatures: refused, and no child assembled"
		).to.deep.equal({
			out: 'ok',
			reported: [[LOCK_5C2B2_TEXTS.incomplete], [LOCK_5C2B2_TEXTS.incomplete]],
			assembled: [false, false]
		});
	});
});
