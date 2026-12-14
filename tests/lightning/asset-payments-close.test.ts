/**
 * #2187 Step 3b1, contract section 15 with v1.1: the never-offered close,
 * between two update transports with an outbox port each
 * (helpers/asset-payments-outbox.ts), generation 5, side 0 the opener.
 *
 * - C2: a layout refused by the peer's ledger (its tip ahead) or its
 *   checkAssetUpdate, and the origin's own host refusal: the adds close,
 *   the height is free, and a queued fulfil commits at it.
 * - C2b: a refusal for another HTLC's window closes nothing (v1.1
 *   SHOULD-2).
 * - C3: the opener's drop closes its add; the replacement carries the
 *   fulfil.
 * - C4: a never-offered consumer that throws once.
 * - C4b: a consumer that writes inside its delivery (v1.1 SHOULD-4 (a)).
 * - C5: the bar.
 * - C6: a close at expiry, then the tip moved back.
 */
import { expect } from 'chai';
import {
	PHASE,
	fulfil,
	paymentsHost,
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

const T3 = 'Asset HTLC ids wait for never-offered deliveries';
const add = (
	id: bigint,
	n: number,
	options: IAddOptions = {}
): AssetUpdateChange =>
	v2Add(id, n, undefined, { amountMsat: 1_000_000n, ...options });
const heads = (w: IOutboxWorld): string[] => [w.headText(0), w.headText(1)];
const roundAt = (w: IOutboxWorld, i: number, h: number | bigint): string[] =>
	(w.remembered(i, h)?.changes ?? []).map(changeText);
const never = (...ids: bigint[]): { kind: string; htlcId: bigint }[] =>
	ids.map((htlcId) => ({ kind: 'never-offered', htlcId }));

/** Side `from` adds HTLCs `ids` to the other side, committed on both. */
async function adds(
	w: IOutboxWorld,
	from: number,
	ids: bigint[],
	options: IAddOptions = {}
): Promise<void> {
	for (const id of ids) {
		expect(w.admit(from, add(id, 100 + Number(id), options), id)).to.deep.equal(
			{
				ok: true
			}
		);
		await w.drain();
	}
	expect(w.queued(from)).to.deep.equal([]);
}

describe('Routed asset payments: the never-offered close (#2187 Step 3b1, section 15, C2 to C6)', function () {
	this.timeout(150000);
	let w: IOutboxWorld | undefined;
	afterEach(() => {
		w?.close();
		w = undefined;
	});

	it("C2. a layout refused by the peer's ledger with its tip ahead, by its checkAssetUpdate, and by the origin's own host: the round's adds close with every later add, the height is free, and the queued fulfil commits at it", async () => {
		await withPaymentsSwitch(async () => {
			const refuse: (string | undefined)[] = [undefined, undefined];
			w = await outboxWorld({
				payments: [true, true],
				hosts: (i) => paymentsHost(i, { refuse: () => refuse[i] })
			});
			await adds(w, 1, [0n, 1n, 2n]);
			const queue = (n: number, k: bigint, peer: bigint): void => {
				w!.heights[0] = undefined;
				expect(w!.admit(0, fulfil(peer, 100 + Number(peer)))).to.deep.equal({
					ok: true
				});
				expect(w!.admit(0, add(k, n), k)).to.deep.equal({ ok: true });
				expect(w!.admit(0, add(k + 1n, n + 1), k + 1n)).to.deep.equal({
					ok: true
				});
				w!.heights[0] = 600900;
			};
			// The peer's ledger, its tip 90 blocks ahead.
			w.heights[1] = 600990;
			queue(1, 0n, 0n);
			w.block(0);
			await w.drain();
			expect(w.records(0, 'asset-update-refused', 4)).to.have.length(1);
			expect(w.errors[0].at(-1)).to.equal(
				'Error: Asset update refused by the peer: Invalid or near-expiry asset HTLC'
			);
			expect(w.closes(0)).to.deep.equal([
				{ serial: 1, ids: ['0', '1'], cause: 'refused', height: '4' }
			]);
			expect(w.deliveries[0]).to.deep.equal(never(0n, 1n));
			expect(heads(w)).to.deep.equal([
				'next=4 inProgress=false',
				'next=4 inProgress=false'
			]);
			expect(w.queued(0)).to.deep.equal(['fulfill 0']);
			// A refusal does not queue the pump; the next trigger forms again.
			w.heights[1] = 600900;
			w.block(0);
			await w.drain();
			expect(roundAt(w, 0, 4)).to.deep.equal(['fulfill 0']);
			expect(w.headText(0)).to.equal('next=5 inProgress=false');
			// The peer's checkAssetUpdate.
			refuse[1] = 'The host holds no such units';
			queue(3, 0n, 1n);
			w.block(0);
			await w.drain();
			refuse[1] = undefined;
			expect(w.errors[0].at(-1)).to.equal(
				'Error: Asset update refused by the peer: The host holds no such units'
			);
			expect(w.closes(0).map((c) => [c.ids, c.cause])).to.deep.equal([
				[['0', '1'], 'refused'],
				[['0', '1'], 'refused']
			]);
			w.block(0);
			await w.drain();
			expect(roundAt(w, 0, 5)).to.deep.equal(['fulfill 1']);
			// The origin's own host, before anything is recorded.
			refuse[0] = 'The host holds no such units';
			queue(5, 0n, 2n);
			w.block(0);
			await w.drain();
			refuse[0] = undefined;
			expect(w.records(0, 'asset-update-peer', 6)).to.deep.equal([]);
			expect(w.closes(0).at(-1)).to.deep.equal({
				serial: 3,
				ids: ['0', '1'],
				cause: 'host',
				height: '6'
			});
			expect(w.errors[0].at(-1)).to.equal(
				'Error: The host holds no such units'
			);
			w.block(0);
			await w.drain();
			expect(roundAt(w, 0, 6)).to.deep.equal(['fulfill 2']);
			expect(heads(w)).to.deep.equal([
				'next=7 inProgress=false',
				'next=7 inProgress=false'
			]);
			expect(w.deliveries[0]).to.have.length(6);
			expect(w.acks(0)).to.have.length(6);
			expect(w.nextId(0)).to.equal(0n);
		});
	});

	it("C2b. a peer one block ahead refuses for another HTLC's window: the add closes nothing, stays pending, and is offered once the window clears (v1.1 SHOULD-2)", async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			// The peer's HTLC expires at 600,919, under the admission floor, so
			// it goes as 3a's internal round.
			expect(
				await w.pay(1, [
					v2Add(0n, 100, undefined, {
						amountMsat: 1_000_000n,
						cltvExpiry: 600919
					})
				])
			).to.equal('resolved');
			await w.drain();
			w.heights[1] = 600901;
			expect(w.admit(0, add(0n, 1), 0n)).to.deep.equal({ ok: true });
			await w.drain();
			expect(w.records(0, 'asset-update-refused', 2)).to.have.length(1);
			expect(w.errors[0].at(-1)).to.equal(
				'Error: Asset update refused by the peer: A pending asset HTLC needs a timely chain exit'
			);
			expect(w.closes(0)).to.deep.equal([]);
			expect(w.deliveries[0]).to.deep.equal([]);
			expect(w.queued(0)).to.deep.equal(['add 0']);
			expect(w.admit(0, fulfil(0n, 100))).to.deep.equal({ ok: true });
			await w.drain();
			expect(roundAt(w, 0, 2)).to.deep.equal(['fulfill 0', 'add 0']);
			expect(heads(w)).to.deep.equal([
				'next=3 inProgress=false',
				'next=3 inProgress=false'
			]);
		});
	});

	it("C3. the opener's drop of its own unacknowledged version 2 intent closes its add as dropped, and the replacement carries the fulfil", async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			await adds(w, 1, [0n]);
			w.heights[0] = undefined;
			expect(w.admit(0, fulfil(0n, 100))).to.deep.equal({ ok: true });
			expect(w.admit(0, add(0n, 1), 0n)).to.deep.equal({ ok: true });
			w.dropNext(1, (m) => m.phase === PHASE.layout_ack);
			w.heights[0] = 600900;
			w.block(0);
			await w.drain();
			expect(roundAt(w, 0, 2)).to.deep.equal(['fulfill 0', 'add 0']);
			w.payments[0] = w.payments[1] = false;
			await w.reconnect();
			expect(w.records(0, 'asset-update-dropped', 2)).to.have.length(1);
			expect(w.closes(0)).to.deep.equal([
				{ serial: 1, ids: ['0'], cause: 'dropped', height: '2' }
			]);
			expect(w.deliveries[0]).to.deep.equal(never(0n));
			expect(roundAt(w, 0, 2)).to.deep.equal(['fulfill 0']);
			expect(w.remembered(0, 2)?.version).to.equal(1);
			expect(heads(w)).to.deep.equal([
				'next=3 inProgress=false',
				'next=3 inProgress=false'
			]);
		});
	});

	it('C4. a never-offered consumer that throws once: reported, adds refused T3 until the ack, then admitted at the lowest closed id and committed', async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			w.heights[0] = undefined;
			expect(w.admit(0, add(0n, 1, { cltvExpiry: 600930 }), 0n)).to.deep.equal({
				ok: true
			});
			expect(w.admit(0, add(1n, 2), 1n)).to.deep.equal({ ok: true });
			w.throwNext(0);
			w.tips[0] = 600906;
			w.block(0);
			await w.drain();
			expect(w.errors[0]).to.deep.equal([
				'Error: Asset HTLC never-offered delivery failed: consumer down'
			]);
			expect(w.closes(0)).to.deep.equal([
				{ serial: 1, ids: ['0', '1'], cause: 'expiry', height: '1' }
			]);
			expect(w.acks(0)).to.deep.equal([]);
			expect(w.admit(0, add(0n, 3), 0n)).to.deep.equal({
				ok: false,
				error: T3
			});
			w.block(0);
			await w.drain();
			expect(w.deliveries[0]).to.deep.equal(never(0n, 1n));
			expect(w.acks(0)).to.deep.equal([
				{ closed: 1, index: 0 },
				{ closed: 1, index: 1 }
			]);
			w.tips[0] = undefined;
			w.heights[0] = 600900;
			expect(w.admit(0, add(0n, 3), 0n)).to.deep.equal({ ok: true });
			await w.drain();
			expect(roundAt(w, 0, 1)).to.deep.equal(['add 0']);
			expect(
				w.head(0).committed?.htlcs.map((h) => h.paymentHash)
			).to.have.length(1);
			expect(heads(w)).to.deep.equal([
				'next=2 inProgress=false',
				'next=2 inProgress=false'
			]);
		});
	});

	it('C4b. a consumer that admits a fulfil inside its never-offered delivery: the fulfil and the ack are both written with the head read just before each, and nothing is reported (v1.1 SHOULD-4 (a))', async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			await adds(w, 1, [0n]);
			w.heights[0] = undefined;
			expect(w.admit(0, add(0n, 1, { cltvExpiry: 600930 }), 0n)).to.deep.equal({
				ok: true
			});
			const inside: unknown[] = [];
			w.onDeliver[0] = (): void => {
				inside.push(w!.admit(0, fulfil(0n, 100)));
			};
			w.tips[0] = 600906;
			w.block(0);
			await w.drain();
			expect(inside).to.deep.equal([{ ok: true }]);
			expect(w.acks(0)).to.deep.equal([{ closed: 1, index: 0 }]);
			expect(w.errors[0]).to.deep.equal([]);
			w.onDeliver[0] = undefined;
			w.tips[0] = undefined;
			w.heights[0] = 600900;
			w.block(0);
			await w.drain();
			expect(roundAt(w, 0, 2)).to.deep.equal(['fulfill 0']);
		});
	});

	it('C5. the bar: a session whose intent carries an add a later close names writes no stage and reports it', async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			w.dropNext(1, (m) => m.phase === PHASE.layout_ack);
			expect(w.admit(0, add(0n, 1), 0n)).to.deep.equal({ ok: true });
			await w.drain();
			expect(w.stages(0, 1)).to.deep.equal([]);
			w.append(0, {
				kind: 'asset-update-closed',
				serial: 1,
				ids: ['0'],
				cause: 'exit',
				height: '1'
			});
			// The block resends the layout, the peer acks it again, and the
			// session meets the bar.
			w.block(0);
			await w.drain();
			expect(w.stages(0, 1)).to.deep.equal([]);
			expect(w.errors[0]).to.include(
				'Error: Asset update carries an add closed as never offered'
			);
			expect(w.stages(1, 1)).to.deep.equal([]);
		});
	});

	it('C6. a close at expiry, then the tip moved back: nothing commits the closed add', async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			w.heights[0] = undefined;
			expect(w.admit(0, add(0n, 1, { cltvExpiry: 600930 }), 0n)).to.deep.equal({
				ok: true
			});
			w.tips[0] = 600906;
			w.block(0);
			await w.drain();
			expect(w.closes(0)).to.deep.equal([
				{ serial: 1, ids: ['0'], cause: 'expiry', height: '1' }
			]);
			w.tips[0] = undefined;
			w.heights[0] = 600900;
			w.block(0);
			w.sides[0].resume(w.peerOf(0), w.id);
			await w.drain();
			expect(w.records(0, 'asset-update-peer')).to.deep.equal([]);
			expect(heads(w)).to.deep.equal([
				'next=1 inProgress=false',
				'next=1 inProgress=false'
			]);
			expect(w.queued(0)).to.deep.equal([]);
			expect(w.deliveries[0]).to.deep.equal(never(0n));
		});
	});
});
