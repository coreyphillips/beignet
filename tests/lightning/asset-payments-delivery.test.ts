/**
 * #2187 Step 3b2, contract section 15 with v1.1: the delivery of each
 * round's committed changes to the payment layer, between two update
 * transports with an outbox port each (helpers/asset-payments-outbox.ts),
 * side 0 the opener.
 *
 * - D1 (5): rounds below the delivery start are never delivered; the start
 *   pass writes it at the head's next height.
 * - D2 (5, 6): each kind once, in order, only after both revocations: adds,
 *   a fulfil with its preimage, a fail, a malformed fail, and in a version
 *   1 round a 34-byte fail (read as malformed) and a plain fail.
 * - D4 (5): MUST 2: an add whose fail is in the outbox, or whose fulfil is
 *   in a remembered intent, before its delivery is acked with no event.
 * - D5 (5): `fulfilUndelivered` is true from the fulfil's irrevocability to
 *   its ack.
 */
import { expect } from 'chai';
import {
	fail,
	fulfil,
	hashOf,
	malformed,
	onionOf,
	preimageOf,
	v2Add,
	withPaymentsSwitch,
	type IAddOptions
} from './helpers/asset-payments-round';
import {
	changeText,
	outboxWorld,
	type IOutboxWorld
} from './helpers/asset-payments-outbox';
import {
	deliveryRecordsOf,
	fulfilUndeliveredOf,
	receivedHtlcOf
} from './helpers/asset-payments-delivery';
import type { AssetUpdateChange } from '../../src/lightning/channel/asset-splice-update-provider';

const T12 = 'Error: Asset update delivery failed: payment layer down';
const SHA = Buffer.alloc(32, 0x5a);
const REVOKE_AND_ACK = 133;
const hex8 = (b: Buffer): string => b.toString('hex').slice(0, 8);
/** An add of 1,000,000 msat at `id`, payment `n`. */
const add = (
	id: bigint,
	n: number,
	options: IAddOptions = {}
): AssetUpdateChange =>
	v2Add(id, n, undefined, { amountMsat: 1_000_000n, ...options });
const forwarded = (id: bigint, n: number): string =>
	`forwarded ${id} 1000000 ${hex8(hashOf(n))}`;
const fulfilled = (id: bigint, n: number): string =>
	`fulfilled ${id} ${hex8(preimageOf(n))}`;
const heads = (w: IOutboxWorld): string[] => [w.headText(0), w.headText(1)];
const roundAt = (w: IOutboxWorld, i: number, h: number | bigint): string[] =>
	(w.remembered(i, h)?.changes ?? []).map(changeText);
const records = (w: IOutboxWorld, i: number): string[] =>
	deliveryRecordsOf(w.store(i), w.id);
/** A side's revoke_and_ack frame. */
const revocation = (m: { type: number }): boolean => m.type === REVOKE_AND_ACK;

/** Side `from` admits adds `ids` (payment 100 + id) in one round, committed on both. */
async function adds(
	w: IOutboxWorld,
	from: number,
	ids: bigint[]
): Promise<void> {
	for (const id of ids)
		expect(w.admit(from, add(id, 100 + Number(id)), id)).to.deep.equal({
			ok: true
		});
	await w.drain();
	expect(w.queued(from)).to.deep.equal([]);
}

describe('Routed asset payments: delivery to the payment layer (#2187 Step 3b2, section 15, D1, D2, D4 and D5)', function () {
	this.timeout(150000);
	let w: IOutboxWorld | undefined;
	afterEach(() => {
		w?.close();
		w = undefined;
	});

	it('D1. rounds below the delivery start are never delivered: the start pass writes the start at the next height, and a round at it is delivered', async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			// Off the profile, as before the switch: a round with a peer add.
			w.enabled[0] = w.enabled[1] = false;
			expect(await w.pay(1, [add(0n, 100)])).to.equal('resolved');
			await w.drain();
			expect(heads(w)).to.deep.equal([
				'next=2 inProgress=false',
				'next=2 inProgress=false'
			]);
			expect(records(w, 0)).to.deep.equal([]);
			// The start pass: round 1 is below the start.
			w.enabled[0] = w.enabled[1] = true;
			w.deliver(0);
			w.deliver(1);
			await w.drain();
			expect(records(w, 0)).to.deep.equal(['start 2']);
			expect(records(w, 1)).to.deep.equal(['start 2']);
			expect(w.rounds[0]).to.deep.equal([]);
			// A round at the start is delivered, and acked.
			await adds(w, 1, [1n]);
			expect(w.rounds[0]).to.deep.equal([forwarded(1n, 101)]);
			expect(records(w, 0)).to.deep.equal(['start 2', 'ack 2/0']);
			// Another start pass and a block deliver nothing again.
			w.deliver(0);
			w.block(0);
			await w.drain();
			expect(w.rounds[0]).to.deep.equal([forwarded(1n, 101)]);
			expect(records(w, 0)).to.deep.equal(['start 2', 'ack 2/0']);
		});
	});

	for (const g of [5, 6] as const)
		it(`D2 (generation ${g}). each kind is delivered once, in order, only after both revocations: adds, a fulfil with its preimage, a fail and a malformed fail, then in a version 1 round a 34-byte fail as malformed and a plain fail`, async () => {
			await withPaymentsSwitch(async () => {
				w = await outboxWorld({ generation: g, payments: [true, true] });
				// Side 1's three adds in one round, its revocation to side 0 lost:
				// side 0 holds the round without both revocations.
				w.dropNext(1, revocation);
				await adds(w, 1, [0n, 1n, 2n]);
				expect(roundAt(w, 0, 1)).to.deep.equal(['add 0', 'add 1', 'add 2']);
				expect(w.stages(0, 1)).to.include('local-revoke');
				expect(w.stages(0, 1)).to.not.include('peer-revoke');
				expect(w.rounds[0]).to.deep.equal([]);
				await w.reconnect();
				expect(w.stages(0, 1)).to.include('peer-revoke');
				expect(w.rounds[0]).to.deep.equal([
					forwarded(0n, 100),
					forwarded(1n, 101),
					forwarded(2n, 102)
				]);
				// The profile twin of finalReceivedHtlc reads the round's onion.
				const received = receivedHtlcOf(w.store(0), w.id, 1n)!;
				expect(received.amountMsat).to.equal(1_000_000n);
				expect(received.paymentHash.equals(hashOf(101))).to.equal(true);
				expect(received.onion?.equals(onionOf(101))).to.equal(true);
				expect(receivedHtlcOf(w.store(0), w.id, 3n)).to.equal(undefined);
				// Side 0's fulfil, fail and malformed fail in one round, its
				// revocation to side 1 lost.
				w.dropNext(0, revocation);
				expect(w.admit(0, fulfil(0n, 100))).to.deep.equal({ ok: true });
				expect(w.admit(0, fail(1n))).to.deep.equal({ ok: true });
				expect(
					w.admit(0, malformed('peer', 2n, SHA, 0x8000 | 4))
				).to.deep.equal({ ok: true });
				await w.drain();
				expect(roundAt(w, 1, 2)).to.deep.equal([
					'fulfill 0',
					'fail 1',
					'malformed 2'
				]);
				expect(w.rounds[1]).to.deep.equal([]);
				await w.reconnect();
				const resolved = [
					fulfilled(0n, 100),
					'failed 1 292',
					`malformed 2 ${hex8(SHA)} ${0x8000 | 4}`
				];
				expect(w.rounds[1]).to.deep.equal(resolved);
				// Two more adds; then the pair is lost, and side 0's malformed fail
				// goes as its 34-byte fail in a version 1 round, beside a plain one.
				await adds(w, 1, [3n, 4n]);
				w.payments[0] = w.payments[1] = false;
				await w.reconnect();
				expect(
					w.admit(0, malformed('peer', 3n, SHA, 0x8000 | 5))
				).to.deep.equal({ ok: true });
				expect(w.admit(0, fail(4n))).to.deep.equal({ ok: true });
				await w.drain();
				expect(w.remembered(1, 4)?.version).to.equal(1);
				expect(w.rounds[1]).to.deep.equal([
					...resolved,
					`malformed 3 ${hex8(SHA)} ${0x8000 | 5}`,
					'failed 4 292'
				]);
				// Each once: blocks and a reestablish deliver nothing again.
				w.block(0);
				w.block(1);
				await w.drain();
				await w.reconnect();
				expect(w.rounds[0]).to.have.length(5);
				expect(w.rounds[1]).to.have.length(5);
				expect(records(w, 0).filter((r) => r.startsWith('ack'))).to.have.length(
					5
				);
				expect(records(w, 1).filter((r) => r.startsWith('ack'))).to.have.length(
					5
				);
				expect(heads(w)).to.deep.equal([
					'next=5 inProgress=false',
					'next=5 inProgress=false'
				]);
			});
		});

	it('D4. MUST 2: an add whose fail is in the outbox, or whose fulfil is in an intent this side remembers, before its delivery is acked with no event', async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			// Side 0's payment layer is down: the adds stay undelivered.
			w.roundsDown[0] = true;
			await adds(w, 1, [0n, 1n]);
			expect(w.errors[0]).to.include(T12);
			expect(w.rounds[0]).to.deep.equal([]);
			expect(records(w, 0)).to.deep.equal(['start 1']);
			// The fulfil of 1 in an intent side 0 remembers (3a's internal
			// round entry, no outbox record), committed.
			expect(await w.pay(0, [fulfil(1n, 101)])).to.equal('resolved');
			await w.drain();
			expect(w.outboxRecords(0)).to.equal(0);
			// The fail of 0 in the outbox, held there (funding unverified).
			w.heights[0] = undefined;
			expect(w.admit(0, fail(0n))).to.deep.equal({ ok: true });
			await w.drain();
			expect(w.queued(0)).to.deep.equal(['fail 0']);
			w.roundsDown[0] = false;
			w.block(0);
			await w.drain();
			expect(w.rounds[0]).to.deep.equal([]);
			expect(records(w, 0)).to.deep.equal(['start 1', 'ack 1/0', 'ack 1/1']);
			// The fail then commits, and nothing is delivered again.
			w.heights[0] = 600900;
			w.block(0);
			await w.drain();
			expect(w.queued(0)).to.deep.equal([]);
			expect(w.head(0).committed!.htlcs).to.deep.equal([]);
			expect(w.rounds[0]).to.deep.equal([]);
		});
	});

	it("D5. fulfilUndelivered is true from the irrevocability of the peer's fulfil of this side's add to its ack, and false for a fail, another id and before", async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			expect(w.admit(0, add(0n, 1), 0n)).to.deep.equal({ ok: true });
			expect(w.admit(0, add(1n, 2), 1n)).to.deep.equal({ ok: true });
			await w.drain();
			const undelivered = (k: bigint): boolean =>
				fulfilUndeliveredOf(w!.store(0), w!.id, k);
			expect(undelivered(0n)).to.equal(false);
			// Side 1 fulfils 0 and fails 1; its revocation to side 0 is lost.
			w.roundsDown[0] = true;
			w.dropNext(1, revocation);
			expect(w.admit(1, fulfil(0n, 1))).to.deep.equal({ ok: true });
			expect(w.admit(1, fail(1n))).to.deep.equal({ ok: true });
			await w.drain();
			expect(w.stages(0, 2)).to.not.include('peer-revoke');
			expect(undelivered(0n)).to.equal(false);
			// Irrevocable, and its delivery fails.
			await w.reconnect();
			expect(w.stages(0, 2)).to.include('peer-revoke');
			expect(w.rounds[0]).to.deep.equal([]);
			expect(undelivered(0n)).to.equal(true);
			expect(undelivered(1n)).to.equal(false);
			expect(undelivered(2n)).to.equal(false);
			// Delivered and acked.
			w.roundsDown[0] = false;
			w.block(0);
			await w.drain();
			expect(w.rounds[0]).to.deep.equal([fulfilled(0n, 1), 'failed 1 292']);
			expect(undelivered(0n)).to.equal(false);
		});
	});
});
