/**
 * #2187 Step 3b1: pins for the mutation checks' survivors that a case can
 * kill (engine/2187/step3/3b/3b1/mutants-<head>.log), between two update
 * transports with an outbox port each (helpers/asset-payments-outbox.ts),
 * generation 5, side 0 the opener.
 */
import { expect } from 'chai';
import {
	PHASE,
	fail,
	fee,
	fulfil,
	malformed,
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

const SHA = Buffer.alloc(32, 0x66);
const add = (
	id: bigint,
	n: number,
	options: IAddOptions = {}
): AssetUpdateChange =>
	v2Add(id, n, undefined, { amountMsat: 1_000_000n, ...options });
const heads = (w: IOutboxWorld): string[] => [w.headText(0), w.headText(1)];
const roundAt = (w: IOutboxWorld, i: number, h: number | bigint): string[] =>
	(w.remembered(i, h)?.changes ?? []).map(changeText);

/** Side `from` adds HTLCs `ids` to the other side, committed on both. */
async function adds(
	w: IOutboxWorld,
	from: number,
	ids: bigint[],
	options: IAddOptions = {}
): Promise<void> {
	for (const id of ids) {
		expect(
			w.admit(from, add(id, 100 * (from + 1) + Number(id), options), id)
		).to.deep.equal({ ok: true });
		await w.drain();
	}
	expect(w.queued(from)).to.deep.equal([]);
}

describe('Routed asset payments: pins of the outbox, resolutions and formation (#2187 Step 3b1, the mutation checks)', function () {
	this.timeout(150000);
	let w: IOutboxWorld | undefined;
	afterEach(() => {
		w?.close();
		w = undefined;
	});

	it("the peer's resolution of this side's add k is not this side's resolution of the peer's HTLC k, and a resolution is done though this side's own HTLC k stays", async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			await adds(w, 0, [0n, 1n]);
			await adds(w, 1, [0n, 1n]);
			expect(w.admit(1, fulfil(0n, 100))).to.deep.equal({ ok: true });
			await w.drain();
			expect(w.admit(0, fail(0n))).to.deep.equal({ ok: true });
			expect(w.admit(0, fail(1n))).to.deep.equal({ ok: true });
			await w.drain();
			expect(w.queued(0)).to.deep.equal([]);
			expect(
				w.head(0).committed!.htlcs.map((h) => h.offeredBy + '/' + h.id)
			).to.deep.equal(['local/1']);
			expect(heads(w)).to.deep.equal([
				'next=7 inProgress=false',
				'next=7 inProgress=false'
			]);
		});
	});

	it("an HTLC's first resolution is this side's: after an outbox fulfil, a later round of 3a's internal entry that fails it does not change what a second identical fulfil answers", async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			await adds(w, 1, [0n]);
			w.heights[0] = undefined;
			expect(w.admit(0, fulfil(0n, 200))).to.deep.equal({ ok: true });
			await w.drain();
			w.heights[0] = 600900;
			w.dropPhases(0, PHASE.layout);
			expect(await w.pay(0, [fail(0n)])).to.equal('resolved');
			await w.drain();
			expect(w.admit(0, fulfil(0n, 200))).to.deep.equal({ ok: true });
		});
	});

	it('a second fail of one HTLC with another reason is refused T6', async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			await adds(w, 1, [0n]);
			w.heights[0] = undefined;
			expect(w.admit(0, fail(0n))).to.deep.equal({ ok: true });
			expect(w.admit(0, fail(0n, Buffer.alloc(292, 8)))).to.deep.equal({
				ok: false,
				error: 'Multiple resolutions for one HTLC'
			});
		});
	});

	it('a resolution is admitted while a pending add fails its reserve: check 9 runs the pending resolutions only (v1.1 SHOULD-3)', async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			await adds(w, 1, [0n]);
			const started = w.start(0, [fee(2500)]);
			expect(
				w.admit(0, add(0n, 1, { amountMsat: 87_000_000n }), 0n)
			).to.deep.equal({ ok: true });
			// The pump is held back while the fee round ends.
			w.enabled[0] = false;
			await w.drain();
			expect(await started).to.equal('resolved');
			w.enabled[0] = true;
			expect(w.queued(0)).to.deep.equal(['add 0']);
			expect(w.admit(0, fulfil(0n, 200))).to.deep.equal({ ok: true });
		});
	});

	it('without the pair a pending malformed fail goes as its 34-byte fail in a version 1 round', async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			await adds(w, 1, [0n]);
			w.payments[0] = w.payments[1] = false;
			expect(w.admit(0, malformed('peer', 0n, SHA, 0x8000 | 6))).to.deep.equal({
				ok: true
			});
			await w.drain();
			const r = w.remembered(0, 2);
			expect(r?.version).to.equal(1);
			expect(r?.changes.map(changeText)).to.deep.equal(['fail 0']);
			expect(heads(w)).to.deep.equal([
				'next=3 inProgress=false',
				'next=3 inProgress=false'
			]);
		});
	});

	it('while a conversion holds the channel a round takes the pending resolutions, and its adds wait unclosed', async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			await adds(w, 1, [0n]);
			w.heights[0] = undefined;
			expect(w.admit(0, add(0n, 1), 0n)).to.deep.equal({ ok: true });
			expect(w.admit(0, fulfil(0n, 200))).to.deep.equal({ ok: true });
			w.holds[0] = true;
			w.heights[0] = 600900;
			w.block(0);
			await w.drain();
			expect(roundAt(w, 0, 2)).to.deep.equal(['fulfill 0']);
			expect(w.queued(0)).to.deep.equal(['add 0']);
			expect(w.closes(0)).to.deep.equal([]);
			expect(w.errors[0]).to.deep.equal([]);
		});
	});
});
