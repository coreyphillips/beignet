/**
 * #2187 Step 6c2, contract section 10 with v1.1: the conversion's two
 * preconditions, their order and every side (section 3.1), on K1's pair
 * of managers at generation 6 (asset-payments-close-managers.test.ts).
 * - C4 (guard, green at base, v1.1 NIT-8; its mutant: the hold read
 *   before the store's texts): a pending add and a standing round: T14
 *   first.
 * - C5: the acceptor's hold answering T5 (stubbed: a live round keeps an
 *   assess at its barrier, so the hold is reached there only once the
 *   round's queues are idle): its assess refuses T5, and the attempt ends
 *   with it, so the next start is taken.
 * - C6: the switch on and a forward link over another channel: the
 *   conversion starts; the hold answers undefined at every call, on both
 *   sides.
 * - C7 (v1.1 MUST-1): a refused round (the acceptor's host refuses an
 *   add, as V3): the opener's head unchanged, the outbox's `standing` true
 *   and no remembered record; the hold answers undefined on both sides,
 *   and the conversion starts.
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { decodeCustomMessage } from '../../src/lightning/message/custom';
import { scratch } from './helpers/channel-type-pairs';
import {
	PAIR_HEIGHT,
	agreeOnTerms,
	conversionPair,
	startConversion,
	track,
	type IConversionPair,
	type IWireMessage
} from './helpers/conversion-managers';
import { settleLong } from './helpers/conversion-two-exits';
import { PHASE, withPaymentsSwitch } from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	nextIdOf,
	pendingOf,
	profileAdd
} from './helpers/asset-payments-outbox';
import {
	T5,
	holdAnswers,
	holdOf,
	owe
} from './helpers/asset-payments-refusals';
import { assetUpdateOutbox } from '../../src/lightning/storage/asset-update-outbox';
import { rememberedAssetUpdate } from '../../src/lightning/storage/asset-update-history';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const T14 = 'Asset conversion requires no pending asset payment change';

function declare(p: IConversionPair): void {
	for (const h of p.dualFunding)
		(
			h as unknown as { assetSplicePaymentsVersion?: number }
		).assetSplicePaymentsVersion = 1;
}
const phaseOf = (m: IWireMessage): number | undefined =>
	m.name === 'asset_update'
		? decodeCustomMessage(m.payload).payload[41]
		: undefined;
async function start(p: IConversionPair): Promise<string | undefined> {
	agreeOnTerms(p);
	const t = track(
		startConversion(p.managers[p.opener], p.channelId, {
			reference: Buffer.alloc(8, 3)
		})
	);
	await settleLong(p);
	await t.done;
	return t.error;
}
async function standingRound(p: IConversionPair): Promise<void> {
	const A = (1 - p.opener) as 0 | 1;
	p.link.hold((m) => m.from === A && phaseOf(m) === PHASE.layout_ack, true);
	await p.managers[p.opener].startAssetSpliceUpdate(p.channelId, [
		{ kind: 'fee', feeratePerKw: 300 }
	]);
	await settleLong(p);
}
const pair = async (
	s: ReturnType<typeof scratch>
): Promise<IConversionPair> => {
	const p = await conversionPair(s, 'asset', {
		generations: [6, 6],
		payments: true
	});
	declare(p);
	return p;
};

describe('Routed asset payments: the conversion preconditions, their order and both sides (#2187 Step 6c2, section 10 with v1.1, C4 to C7)', function () {
	this.timeout(90000);
	withAssetOpens();
	const s = scratch('asset-payments-conversion-owed-2-');
	afterEach(() => s.release());

	it("C4 (guard, green at base; its mutant: the hold read before the store's texts). a pending add and a standing round: T14 first", async () => {
		await withPaymentsSwitch(async () => {
			const p = await pair(s);
			const O = p.opener;
			await standingRound(p);
			const id = nextIdOf(p.stores[O], p.id);
			expect(
				profileAdd(p.managers[O], p.channelId, id, 1, {
					cltvExpiry: PAIR_HEIGHT + 30
				})
			).to.deep.equal({ ok: true, actions: [] });
			await settleLong(p);
			expect(pendingOf(p.stores[O], p.id)).to.deep.equal(['add 0']);
			expect(await start(p)).to.equal(T14);
		});
	});

	it("C5. the acceptor's hold answering T5 (stubbed: a live round keeps its assess at the barrier): its assess refuses T5, and the attempt ends with it, so the next start is taken", async () => {
		await withPaymentsSwitch(async () => {
			const p = await pair(s);
			const A = (1 - p.opener) as 0 | 1;
			let hold: string | undefined = T5;
			(p.managers[A] as Any).conversionPaymentsHold = (): string | undefined =>
				hold;
			const answers = holdAnswers(p.managers[A]);
			expect(await start(p)).to.equal(undefined);
			expect(answers).to.deep.equal([T5]);
			hold = undefined;
			expect(await start(p)).to.equal(undefined);
			expect(answers.slice(1).every((a) => a === undefined)).to.equal(true);
		});
	});

	it('C6. the switch on and a forward link over another channel: the conversion starts; the hold answers undefined at every call, on both sides', async () => {
		await withPaymentsSwitch(async () => {
			const p = await pair(s);
			const O = p.opener,
				A = (1 - O) as 0 | 1;
			const other = 'ff'.repeat(32);
			owe(p.managers[O], (id) => id === other);
			owe(p.managers[A], (id) => id === other);
			const answers = [holdAnswers(p.managers[O]), holdAnswers(p.managers[A])];
			expect(await start(p)).to.equal(undefined);
			await settleLong(p);
			expect(answers[0].length, 'the opener read it').to.be.at.least(2);
			expect(answers[1].length, 'the acceptor read it').to.be.at.least(1);
			expect(
				[...answers[0], ...answers[1]].every((a) => a === undefined)
			).to.equal(true);
		});
	});

	it("C7 (v1.1 MUST-1). a refused round: the opener's head unchanged, standing true and no remembered record; the hold answers undefined on both sides and the conversion starts", async () => {
		await withPaymentsSwitch(async () => {
			const p = await pair(s);
			const O = p.opener,
				A = (1 - O) as 0 | 1;
			const host = p.dualFunding[A] as Any;
			const was = host.checkAssetUpdate;
			let refusing = true;
			host.checkAssetUpdate = (round: {
				changes: { kind: string }[];
			}): unknown => {
				if (refusing && round.changes.some((c) => c.kind === 'add'))
					throw new Error('No units');
				return was?.(round);
			};
			const next = assetUpdateOutbox(p.stores[O], p.id).head.nextNumber;
			const id = nextIdOf(p.stores[O], p.id);
			profileAdd(p.managers[O], p.channelId, id, 1, {
				cltvExpiry: PAIR_HEIGHT + 30
			});
			await settleLong(p);
			await settleLong(p);
			refusing = false;
			const box = assetUpdateOutbox(p.stores[O], p.id);
			expect(box.head.nextNumber, 'the head unchanged').to.equal(next);
			expect(!!box.head.inProgress).to.equal(false);
			expect(box.standing, 'standing').to.equal(true);
			expect(rememberedAssetUpdate(p.stores[O], p.id, next)).to.equal(
				undefined
			);
			expect(pendingOf(p.stores[O], p.id)).to.deep.equal([]);
			expect(holdOf(p.managers[O])(p.id)).to.equal(undefined);
			expect(holdOf(p.managers[A])(p.id)).to.equal(undefined);
			expect(await start(p)).to.equal(undefined);
		});
	});
});
