/**
 * #2187 Step 5b2, contract section 11 with v1.1: a forward from C over ch1
 * through B toward ch2, a second channel of the private splice profile to
 * D (helpers/asset-payments-forward-across.ts), with a stored preimage, a
 * link that names nothing offered, and an unacked delivery.
 *
 * - S3: B holds the hash's preimage when D fails: forward_fail_deferred,
 *   nothing relayed; the next block's owed pass settles C with it: C
 *   fulfilled once, never failed, no fail in ch1's outbox. The ends and
 *   history it writes are section 14's item 6 (a later PR), not asserted.
 * - D1 (section 5): B's manager's add over ch2 answers ok once without
 *   admitting: at the next block the drop commits, the host hears outgoing
 *   never-offered once, and C reads origin 0 code 4103 at that block; the
 *   link gone; the row retires after the incoming end.
 * - R1 (6): the add forwarded over ch2, its delivery's ack not written, a
 *   crash: the add delivered again and stopped by the link guard; the host
 *   asked once in all; D lists one add; D fulfils; C fulfilled once, one
 *   history row.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { preimageOf, withPaymentsSwitch } from './helpers/asset-payments-round';
import { internals, receivedOf } from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { orderOf } from './helpers/asset-payments-forward';
import {
	TCF,
	acrossWorld,
	endsText,
	failAcks,
	hex8,
	logsOf,
	receivedCount
} from './helpers/asset-payments-forward-across';
import { RecoveryCriticality } from '../../src/lightning/recovery/types';

const NEVER_OFFERED = 'the outgoing HTLC was never offered';
const hex = (b: Buffer): string => b.toString('hex');

describe('Routed asset payments: forwards between two channels of the private splice profile, a stored preimage, the block drop and an unacked delivery (#2187 Step 5b2, section 11 with v1.1, S3, D1, R1)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-forward-across-4-');
	afterEach(() => s.release());

	it("S3. B holds the hash's preimage when D fails: forward_fail_deferred, nothing relayed; the next block's owed pass settles C with it: C fulfilled once, never failed, no fail in ch1's outbox", async () => {
		await withPaymentsSwitch(async () => {
			const w = await acrossWorld(s, { generation: 5 });
			const preimage = preimageOf(81);
			const k = w.second.nextId();
			const add = w.cAdd({ scid: w.second.alias(), preimage });
			await w.settle();
			expect(receivedOf(w.second.D, w.second.channelId, k)).to.not.equal(
				undefined
			);
			// B holds the hash's preimage, committed.
			const node = internals(w.B.node);
			expect(
				node.commitMutations(
					'test preimage',
					[
						{
							type: 'payment_preimage',
							paymentHash: hex(add.hash),
							preimage
						}
					],
					RecoveryCriticality.SafetyCritical
				)
			).to.equal(true);
			node.preimages.set(hex(add.hash), preimage);
			const order = orderOf(w);
			const deferred = logsOf(w, 'forward_fail_deferred').length;
			expect(w.second.fail(k).ok).to.equal(true);
			await w.settle();
			expect(logsOf(w, 'forward_fail_deferred').length - deferred).to.equal(1);
			expect(w.cFailed).to.deep.equal([]);
			expect(w.cFulfilled).to.deep.equal([]);
			await w.block();
			expect(w.cFulfilled).to.deep.equal([`${add.id} ${hex8(preimage)}`]);
			expect(w.cFailed).to.deep.equal([]);
			expect(order.filter((x) => x.startsWith('outbox fail'))).to.deep.equal(
				[]
			);
			expect(order).to.include(`outbox fulfill ${add.id}`);
			expect(w.links()).to.deep.equal([]);
			w.close();
		});
	});

	it("D1 (section 5). the add over ch2 answers ok once without admitting: at the next block the drop commits, never-offered told once, and C reads origin 0 code 4103 at that block; the link gone; the incoming end told at the fail's round (7c) and the row retired", async () => {
		await withPaymentsSwitch(async () => {
			const w = await acrossWorld(s, { generation: 5 });
			const ch1 = w.p.channelId;
			const ch2 = w.second.channelId;
			const m = w.B.manager as unknown as Record<
				string,
				(id: Buffer, ...a: unknown[]) => unknown
			>;
			const addHtlc = m.addHtlc.bind(w.B.manager);
			let lie = 1;
			m.addHtlc = (id: Buffer, ...a: unknown[]): unknown =>
				Buffer.isBuffer(id) && id.equals(ch2) && lie-- > 0
					? { ok: true, actions: [] }
					: addHtlc(id, ...a);
			const k = w.second.nextId();
			const add = w.cAdd({ scid: w.second.alias(), preimage: preimageOf(82) });
			await w.settle();
			expect(lie).to.equal(0);
			expect(w.links()).to.deep.equal([
				`offered-${k} <- ${hex8(ch1)}:${add.id}`
			]);
			expect(receivedOf(w.second.D, ch2, k)).to.equal(undefined);
			expect(w.cFailed).to.deep.equal([]);
			const dropped = logsOf(w, 'forward_link_dropped').length;
			await w.block();
			expect(w.links()).to.deep.equal([]);
			expect(
				logsOf(w, 'forward_link_dropped')
					.slice(dropped)
					.map((d) => [d.outKey, d.reason])
			).to.deep.equal([[`${w.second.id}:offered-${k}`, NEVER_OFFERED]]);
			// The incoming end at the fail's round, in that block's settle
			// (#2187 Step 7, 7c, section 3).
			expect(endsText(w)).to.deep.equal([
				`outgoing never-offered ${hex8(ch2)}`,
				`incoming failed ${hex8(ch1)}`
			]);
			expect(w.cFailed).to.deep.equal([`${add.id} origin 0 code ${TCF}`]);
			expect(w.rows()).to.deep.equal([]);
			await w.block();
			expect(endsText(w).sort()).to.deep.equal([
				`incoming failed ${hex8(ch1)}`,
				`outgoing never-offered ${hex8(ch2)}`
			]);
			expect(w.rows()).to.deep.equal([]);
			expect(w.cFailed.length).to.equal(1);
			w.close();
		});
	});

	it("R1 (6). the add forwarded over ch2 and its delivery's ack not written, a crash: the add delivered again and stopped by the link guard; the host asked once in all; D lists one add; D fulfils; C fulfilled once, one history row", async () => {
		await withPaymentsSwitch(async () => {
			const w = await acrossWorld(s, { generation: 6 });
			const acks = failAcks(w);
			const preimage = preimageOf(83);
			const k = w.second.nextId();
			const add = w.cAdd({ scid: w.second.alias(), preimage });
			await w.settle();
			expect(acks.thrown).to.be.greaterThan(0);
			expect(w.asks.length).to.equal(1);
			expect(receivedOf(w.second.D, w.second.channelId, k)).to.not.equal(
				undefined
			);
			acks.armed = false;
			acks.lift();
			const delivered = receivedCount(w, add.id);
			await w.crash();
			expect(receivedCount(w, add.id)).to.be.greaterThan(delivered);
			expect(w.asks.length).to.equal(1);
			expect(w.second.nextId()).to.equal(k + 1n);
			expect(receivedOf(w.second.D, w.second.channelId, k + 1n)).to.equal(
				undefined
			);
			expect(w.links()).to.deep.equal([
				`offered-${k} <- ${hex8(w.p.channelId)}:${add.id}`
			]);
			expect(w.second.fulfil(k, preimage).ok).to.equal(true);
			await w.settle();
			expect(w.cFulfilled).to.deep.equal([`${add.id} ${hex8(preimage)}`]);
			expect(w.cFailed).to.deep.equal([]);
			expect(w.history().length).to.equal(1);
			w.close();
		});
	});
});
