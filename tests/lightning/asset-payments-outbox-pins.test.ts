/**
 * #2187 Step 3b1: pins for the mutation checks' survivors that a case can
 * kill (engine/2187/step3/3b/3b1/mutants-<head>.log), between two update
 * transports with an outbox port each (helpers/asset-payments-outbox.ts),
 * generation 5, side 0 the opener.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import {
	PHASE,
	fail,
	fee,
	fulfil,
	malformed,
	v1Add,
	v2Add,
	withPaymentsSwitch,
	type IAddOptions
} from './helpers/asset-payments-round';
import {
	changeText,
	outboxWorld,
	requestExit,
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

describe('Routed asset payments: pins of the outbox (#2187 Step 3b1, the mutation checks)', function () {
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

	it("off the profile admit refuses with the pair's text and writes nothing", async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			w.enabled[0] = false;
			const before = w.journal(0).length;
			expect(w.admit(0, add(0n, 1), 0n)).to.deep.equal({
				ok: false,
				error: 'Asset HTLC adds need the payments pair with the peer'
			});
			expect(w.journal(0).length).to.equal(before);
		});
	});

	it('off the profile the start pass closes nothing, though an exit is requested', async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			w.heights[0] = undefined;
			expect(w.admit(0, add(0n, 1), 0n)).to.deep.equal({ ok: true });
			w.enabled[0] = false;
			requestExit(w.store(0), w.id);
			w.deliver(0);
			await w.drain();
			expect(w.closes(0)).to.deep.equal([]);
			expect(w.queued(0)).to.deep.equal(['add 0']);
		});
	});

	it('a pump step queued while the channel is of the profile forms nothing once it no longer is', async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			expect(w.admit(0, add(0n, 1), 0n)).to.deep.equal({ ok: true });
			w.enabled[0] = false;
			await w.drain();
			expect(w.records(0, 'asset-update-peer')).to.deep.equal([]);
			expect(w.queued(0)).to.deep.equal(['add 0']);
		});
	});

	it('while the peer is away a pending resolution forms nothing and reports nothing, at its admission and at a block', async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			await adds(w, 1, [0n]);
			w.away[0] = true;
			expect(w.admit(0, fulfil(0n, 200))).to.deep.equal({ ok: true });
			await w.drain();
			w.block(0);
			await w.drain();
			expect(w.errors[0]).to.deep.equal([]);
			expect(w.queued(0)).to.deep.equal(['fulfill 0']);
		});
	});

	it('a busy funding at formation is not reported, and the round forms once it clears', async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			await adds(w, 1, [0n]);
			w.heights[0] = undefined;
			expect(w.admit(0, fulfil(0n, 200))).to.deep.equal({ ok: true });
			const store = w.store(0);
			const info = store.loadAssetSpliceFundingInfo.bind(store);
			const stub = sinon
				.stub(store, 'loadAssetSpliceFundingInfo')
				.callsFake((id: string) => ({ ...info(id), reconciliation: true }));
			try {
				w.heights[0] = 600900;
				w.block(0);
				await w.drain();
				expect(w.errors[0]).to.deep.equal([]);
				expect(w.queued(0)).to.deep.equal(['fulfill 0']);
			} finally {
				stub.restore();
			}
			w.block(0);
			await w.drain();
			expect(roundAt(w, 0, 2)).to.deep.equal(['fulfill 0']);
		});
	});

	it('after an exit, a never-offered delivery that threw goes again at the next trigger', async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			w.heights[0] = undefined;
			expect(w.admit(0, add(0n, 1), 0n)).to.deep.equal({ ok: true });
			requestExit(w.store(0), w.id);
			w.throwNext(0);
			w.block(0);
			await w.drain();
			expect(w.closes(0).map((c) => [c.ids, c.cause])).to.deep.equal([
				[['0'], 'exit']
			]);
			expect(w.acks(0)).to.deep.equal([]);
			w.block(0);
			await w.drain();
			expect(w.deliveries[0]).to.deep.equal([
				{ kind: 'never-offered', htlcId: 0n }
			]);
			expect(w.acks(0)).to.deep.equal([{ closed: 1, index: 0 }]);
		});
	});

	it("an add a standing round of this side carries is not closed within 24 blocks of its expiry while outside the ledger's window", async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			w.dropPhases(1, PHASE.layout_ack);
			expect(w.admit(0, add(0n, 1, { cltvExpiry: 600930 }), 0n)).to.deep.equal({
				ok: true
			});
			await w.drain();
			expect(roundAt(w, 0, 1)).to.deep.equal(['add 0']);
			w.tips[0] = 600909;
			w.block(0);
			await w.drain();
			expect(w.closes(0)).to.deep.equal([]);
			expect(w.queued(0)).to.deep.equal(['add 0']);
		});
	});

	it("this side's round past its offer is not dropped when its add comes within the ledger's window", async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			w.dropPhases(1, PHASE.authorization);
			expect(w.admit(0, add(0n, 1, { cltvExpiry: 600925 }), 0n)).to.deep.equal({
				ok: true
			});
			await w.drain();
			expect(w.stages(0, 1)).to.include('offer');
			w.heights[0] = w.heights[1] = 600907;
			w.block(0);
			await w.drain();
			expect(w.closes(0)).to.deep.equal([]);
			expect(w.records(0, 'asset-update-dropped')).to.deep.equal([]);
			expect(w.queued(0)).to.deep.equal(['add 0']);
		});
	});

	it("the acceptor's own round is held by the opener's stalled record until the opener drops it", async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			w.dropNext(1, (m) => m.phase === PHASE.layout_ack);
			expect(w.admit(0, add(0n, 1, { cltvExpiry: 600925 }), 0n)).to.deep.equal({
				ok: true
			});
			await w.drain();
			expect(w.headText(1)).to.equal('next=1 inProgress=true');
			// The opener's pump is held back, so it does not drop its record.
			w.enabled[0] = false;
			w.heights[0] = w.heights[1] = 600907;
			expect(await w.pay(1, [add(0n, 2)])).to.equal(
				'rejected: Another asset update is awaiting settlement'
			);
		});
	});

	it("this side's own version 1 record is never dropped as stalled: its receiver stages at once", async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [false, false] });
			// Version 1 adds from before the channel was of the profile.
			w.enabled[0] = w.enabled[1] = false;
			expect(
				await w.start(1, [v1Add(0n, 50, { amountMsat: 1_000_000n })])
			).to.equal('resolved');
			await w.drain();
			w.dropNext(1, (m) => m.phase === PHASE.layout_ack);
			expect(
				await w.start(0, [
					v1Add(0n, 1, { amountMsat: 1_000_000n, cltvExpiry: 600925 })
				])
			).to.equal('resolved');
			await w.drain();
			expect(w.remembered(0, 2)?.version).to.equal(1);
			w.enabled[0] = true;
			expect(w.admit(0, fail(0n))).to.deep.equal({ ok: true });
			await w.drain();
			w.heights[0] = w.heights[1] = 600907;
			w.block(0);
			await w.drain();
			expect(w.records(0, 'asset-update-dropped')).to.deep.equal([]);
			expect(w.remembered(0, 2)?.version).to.equal(1);
			expect(w.queued(0)).to.deep.equal(['fail 0']);
		});
	});

	it("the opener's stalled round is replaced at its height first: a fulfil queued after it goes at the next height", async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			await adds(w, 1, [0n, 1n]);
			w.heights[0] = undefined;
			expect(w.admit(0, fulfil(0n, 200))).to.deep.equal({ ok: true });
			expect(w.admit(0, add(0n, 1, { cltvExpiry: 600925 }), 0n)).to.deep.equal({
				ok: true
			});
			await w.drain();
			w.dropNext(1, (m) => m.phase === PHASE.layout_ack);
			w.heights[0] = 600900;
			w.block(0);
			await w.drain();
			expect(roundAt(w, 0, 3)).to.deep.equal(['fulfill 0', 'add 0']);
			expect(w.admit(0, fulfil(1n, 201))).to.deep.equal({ ok: true });
			await w.drain();
			w.heights[0] = w.heights[1] = 600907;
			w.block(0);
			await w.drain();
			expect(w.records(0, 'asset-update-dropped', 3)).to.have.length(1);
			w.block(0);
			await w.drain();
			expect(roundAt(w, 0, 3)).to.deep.equal(['fulfill 0']);
			expect(roundAt(w, 0, 4)).to.deep.equal(['fulfill 1']);
			expect(heads(w)).to.deep.equal([
				'next=5 inProgress=false',
				'next=5 inProgress=false'
			]);
		});
	});

	it("off the profile the opener's start is still held by the acceptor's stalled record, as before", async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			w.dropNext(0, (m) => m.phase === PHASE.layout_ack);
			expect(w.admit(1, add(0n, 1, { cltvExpiry: 600925 }), 0n)).to.deep.equal({
				ok: true
			});
			await w.drain();
			w.enabled[0] = w.enabled[1] = false;
			w.heights[0] = w.heights[1] = 600907;
			expect(await w.start(0, [fee(300)])).to.equal(
				'rejected: Another asset update is awaiting settlement'
			);
		});
	});
});
