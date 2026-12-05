/**
 * #2187 Step 3b1, contract section 15 with v1.1: the pump's batching,
 * between two update transports with an outbox port each
 * (helpers/asset-payments-outbox.ts), side 0 the opener.
 *
 * - B1: resolutions oldest first, then adds by id, in one round.
 * - B2: 14 adds with 1,024-byte records: 13, then the 14th.
 * - B3: two peer HTLCs inside the window go together.
 * - B4 (5, 6): an add its reserve refuses after a fee round closes with
 *   every later add, and a fulfil behind them commits.
 * - B4b: a lone add its reserve refuses closes, and its id is reused after
 *   the ack (v1.1 MUST-4).
 * - B5: an add cut only by another HTLC's window waits.
 */
import { expect } from 'chai';
import {
	fail,
	fee,
	fulfil,
	malformed,
	recordOf,
	v2Add,
	withPaymentsSwitch,
	type IAddOptions
} from './helpers/asset-payments-round';
import {
	changeText,
	outboxWorld,
	type IOutboxWorld
} from './helpers/asset-payments-outbox';
import type { AssetUpdateChange } from '../../src/lightning/channel/asset-splice-update-provider';

const SHA = Buffer.alloc(32, 0x33);
const add = (
	id: bigint,
	n: number,
	options: IAddOptions = {}
): AssetUpdateChange =>
	v2Add(id, n, undefined, { amountMsat: 1_000_000n, ...options });
const heads = (w: IOutboxWorld): string[] => [w.headText(0), w.headText(1)];
/** The changes of side 0's standing record at height h. */
const roundAt = (w: IOutboxWorld, h: number | bigint): string[] =>
	(w.remembered(0, h)?.changes ?? []).map(changeText);

/** Side 1 adds peer HTLCs `ids` to side 0, committed on both sides. */
async function peerAdds(
	w: IOutboxWorld,
	ids: bigint[],
	options: IAddOptions = {}
): Promise<void> {
	for (const id of ids) {
		expect(w.admit(1, add(id, 100 + Number(id), options), id)).to.deep.equal({
			ok: true
		});
		await w.drain();
	}
	expect(w.queued(1)).to.deep.equal([]);
}

describe('Routed asset payments: the pump (#2187 Step 3b1, section 15, B1 to B5)', function () {
	this.timeout(150000);
	let w: IOutboxWorld | undefined;
	afterEach(() => {
		w?.close();
		w = undefined;
	});

	it('B1. one round takes the pending fulfils, fails and malformed fails oldest first, then the adds by id', async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			await peerAdds(w, [0n, 1n, 2n]);
			w.heights[0] = undefined;
			for (const [change, id] of [
				[add(0n, 1), 0n],
				[malformed('peer', 2n, SHA, 0x8000 | 4), undefined],
				[fulfil(0n, 100), undefined],
				[add(1n, 2), 1n],
				[fail(1n), undefined]
			] as const)
				expect(w.admit(0, change, id)).to.deep.equal({ ok: true });
			// The admissions' pump steps run while the funding is unverified,
			// so the block is what forms the round.
			await w.drain();
			expect(w.records(0, 'asset-update-peer', 4)).to.deep.equal([]);
			w.heights[0] = 600900;
			w.block(0);
			await w.drain();
			expect(roundAt(w, 4)).to.deep.equal([
				'malformed 2',
				'fulfill 0',
				'fail 1',
				'add 0',
				'add 1'
			]);
			expect(w.remembered(0, 4)?.version).to.equal(2);
			expect(heads(w)).to.deep.equal([
				'next=5 inProgress=false',
				'next=5 inProgress=false'
			]);
			expect(w.queued(0)).to.deep.equal([]);
		});
	});

	it('B2. 14 adds with 1,024-byte records: 13 go in one round and the 14th in the next', async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true], maxHtlcs: 14 });
			w.heights[0] = undefined;
			for (let k = 0; k < 14; k++)
				expect(
					w.admit(
						0,
						v2Add(BigInt(k), k + 1, recordOf(k, 1024), {
							amountMsat: 1_000_000n
						}),
						BigInt(k)
					)
				).to.deep.equal({ ok: true });
			w.heights[0] = 600900;
			w.block(0);
			await w.drain();
			expect(roundAt(w, 1)).to.have.length(13);
			expect(roundAt(w, 2)).to.deep.equal(['add 13']);
			expect(heads(w)).to.deep.equal([
				'next=3 inProgress=false',
				'next=3 inProgress=false'
			]);
		});
	});

	it('B3. two peer HTLCs inside the window: with one fulfil pending nothing forms, and it goes with the second in one round', async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			await peerAdds(w, [0n, 1n], { cltvExpiry: 600930 });
			w.heights[0] = w.heights[1] = 600915;
			expect(w.admit(0, fulfil(0n, 100))).to.deep.equal({ ok: true });
			await w.drain();
			expect(w.records(0, 'asset-update-peer', 3)).to.deep.equal([]);
			expect(w.queued(0)).to.deep.equal(['fulfill 0']);
			expect(w.admit(0, fulfil(1n, 101))).to.deep.equal({ ok: true });
			await w.drain();
			expect(roundAt(w, 3)).to.deep.equal(['fulfill 0', 'fulfill 1']);
			expect(heads(w)).to.deep.equal([
				'next=4 inProgress=false',
				'next=4 inProgress=false'
			]);
			expect(w.errors).to.deep.equal([[], []]);
		});
	});

	for (const g of [5, 6] as const)
		it(`B4 (generation ${g}). an add its reserve refuses after a fee round closes with every later add, never-offered in id order, and the fulfil behind them commits`, async () => {
			await withPaymentsSwitch(async () => {
				w = await outboxWorld({ generation: g, payments: [true, true] });
				await peerAdds(w, [0n]);
				// The fee round stands while the changes are admitted at the
				// committed feerate.
				const started = w.start(0, [fee(2500)]);
				expect(w.admit(0, fulfil(0n, 100))).to.deep.equal({ ok: true });
				expect(
					w.admit(0, add(0n, 1, { amountMsat: 87_000_000n }), 0n)
				).to.deep.equal({ ok: true });
				expect(w.admit(0, add(1n, 2), 1n)).to.deep.equal({ ok: true });
				await w.drain();
				expect(await started).to.equal('resolved');
				expect(roundAt(w, 2)).to.deep.equal(['fee 2500']);
				expect(w.closes(0)).to.deep.equal([
					{ serial: 1, ids: ['0', '1'], cause: 'ledger', height: '3' }
				]);
				expect(w.deliveries[0]).to.deep.equal([
					{ kind: 'never-offered', htlcId: 0n },
					{ kind: 'never-offered', htlcId: 1n }
				]);
				expect(w.acks(0)).to.deep.equal([
					{ closed: 1, index: 0 },
					{ closed: 1, index: 1 }
				]);
				expect(roundAt(w, 3)).to.deep.equal(['fulfill 0']);
				expect(heads(w)).to.deep.equal([
					'next=4 inProgress=false',
					'next=4 inProgress=false'
				]);
				expect(w.nextId(0)).to.equal(0n);
			});
		});

	it('B4b. with no resolution pending, a lone add its reserve refuses after a fee round closes, never-offered is delivered, and a new add is admitted at its id after the ack (v1.1 MUST-4)', async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			const started = w.start(0, [fee(2500)]);
			expect(
				w.admit(0, add(0n, 1, { amountMsat: 86_000_000n }), 0n)
			).to.deep.equal({ ok: true });
			await w.drain();
			expect(await started).to.equal('resolved');
			expect(w.closes(0)).to.deep.equal([
				{ serial: 1, ids: ['0'], cause: 'ledger', height: '2' }
			]);
			expect(w.deliveries[0]).to.deep.equal([
				{ kind: 'never-offered', htlcId: 0n }
			]);
			expect(w.queued(0)).to.deep.equal([]);
			expect(w.admit(0, add(0n, 2), 0n)).to.deep.equal({ ok: true });
			await w.drain();
			expect(roundAt(w, 2)).to.deep.equal(['add 0']);
			expect(heads(w)).to.deep.equal([
				'next=3 inProgress=false',
				'next=3 inProgress=false'
			]);
		});
	});

	it("B5. an add cut only by another HTLC's window waits and is not closed, and goes once that HTLC is resolved", async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			await peerAdds(w, [0n], { cltvExpiry: 600930 });
			w.heights[0] = w.heights[1] = 600915;
			expect(w.admit(0, add(0n, 1), 0n)).to.deep.equal({ ok: true });
			await w.drain();
			w.block(0);
			await w.drain();
			expect(w.closes(0)).to.deep.equal([]);
			expect(w.queued(0)).to.deep.equal(['add 0']);
			expect(w.records(0, 'asset-update-peer', 2)).to.deep.equal([]);
			expect(w.admit(0, fail(0n))).to.deep.equal({ ok: true });
			await w.drain();
			expect(roundAt(w, 2)).to.deep.equal(['fail 0', 'add 0']);
			expect(heads(w)).to.deep.equal([
				'next=3 inProgress=false',
				'next=3 inProgress=false'
			]);
		});
	});
});
