/**
 * #2187 Step 6c2, contract section 10 with v1.1: the forward refusal's
 * out leg from a bitcoin in, the node's own send, a faulted read, and the
 * renewal at a forward (sections 1.6, 2.1 to 2.3). B's provider's
 * `sponsorCoinsReady` is stubbed (readyAt).
 * - F5: bitcoin in, profile out (5a's forward-out world): ready 1 refused
 *   at 2.2 (the named channel, before the ask) with T3 (1 and 4, the out
 *   leg's 2 and, from #2187 Step 6c4, its fresh channel's anchor child's
 *   2); ready 4 forwarded.
 * - F6 (guard, green at base, v1.1 NIT-8; its mutant: a send refused):
 *   B's own payment over the channel of the profile at ready 0: sent and
 *   settled.
 * - F7: B's `assetPaymentsReceiving` throws once for ch1 when the in leg
 *   is judged: refused with T4.
 * - F8 (v1.1 SHOULD-4): a forward taken across B: one renewal, made once
 *   the link exists; profile in, bitcoin out, taken: one renewal once the
 *   link exists (a mutant pin), and ch1's read faulting then counts its
 *   in leg's 2 taken since (diff review MUST-1) and, from Step 6c4 (v1.1
 *   SHOULD-5), its anchor child's 2: 4. Then the count falling by one before the
 *   forward is placed (as at the release of a
 *   forward the async receive hold parked, which is placed through
 *   forwardHtlcOnto): refused at the placement with T3.
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { preimageOf, withPaymentsSwitch } from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { payInvoice } from './helpers/asset-payments-node';
import { profileForwardWorld } from './helpers/asset-payments-forward';
import {
	TCF,
	TWO,
	acrossWorld,
	reasonsSince
} from './helpers/asset-payments-forward-across';
import {
	T3,
	T4,
	readyAt,
	renewals,
	renewsOf
} from './helpers/asset-payments-refusals';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

describe('Routed asset payments: the forward refusal from a bitcoin in, the own send, a faulted read and the renewal (#2187 Step 6c2, section 10 with v1.1, F5 to F8)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-sponsor-forward-2-');
	afterEach(() => s.release());

	it('F5. bitcoin in, profile out: at ready 1 refused at 2.2 with T3 (1 and 4), unasked; at ready 4 forwarded', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			readyAt(w.B.node, 1);
			const n0 = w.logs.length;
			const inv = w.invoice();
			w.lane.add({
				scid: w.alias(),
				hash: inv.paymentHash,
				secret: inv.paymentSecret
			});
			await w.settle();
			await w.settle();
			// #2187 Step 6c4 (5.3): the out leg's fresh channel's anchor child.
			expect(reasonsSince(w, n0)).to.deep.equal([T3(1, 4)]);
			expect(w.asks.length).to.equal(0);
			expect(w.lane.failed).to.deep.equal([`0 origin 0 code ${TCF}`]);
			readyAt(w.B.node, 4);
			const n1 = w.logs.length;
			const again = w.invoice();
			w.lane.add({
				scid: w.alias(),
				hash: again.paymentHash,
				secret: again.paymentSecret
			});
			await w.settle();
			await w.settle();
			expect(reasonsSince(w, n1)).to.deep.equal([]);
			expect(w.asks.length).to.equal(1);
			expect(w.lane.fulfilled).to.have.length(1);
			w.close();
		});
	});

	it("F6 (guard, green at base; its mutant: a send refused). B's own payment over the channel of the profile at ready 0: sent and settled", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			readyAt(w.B.node, 0);
			const inv = w.invoice();
			expect(w.pair.sender.node).to.equal(w.B.node);
			expect(payInvoice(w.pair, inv).status).to.equal('PENDING');
			await w.settle();
			await w.settle();
			expect(w.B.node.getPayment(inv.paymentHash)?.status).to.equal(
				'COMPLETED'
			);
			w.close();
		});
	});

	it('F7. the in leg read throwing once: refused with T4', async () => {
		await withPaymentsSwitch(async () => {
			const w = await acrossWorld(s, { generation: 5 });
			const ch1 = w.p.channelId;
			const m = w.B.manager as Any;
			const receiving = m.assetPaymentsReceiving.bind(m);
			let thrown = 0;
			m.assetPaymentsReceiving = (id: Buffer): unknown => {
				if (
					thrown === 0 &&
					Buffer.isBuffer(id) &&
					id.equals(ch1) &&
					String(new Error().stack).includes('refuseIncomingFee')
				) {
					thrown++;
					throw new Error('test: the receive read throws');
				}
				return receiving(id);
			};
			const n0 = w.logs.length;
			const add = w.cAdd({
				scid: w.second.alias(),
				preimage: preimageOf(71),
				allocations: TWO
			});
			await w.settle();
			expect(thrown).to.equal(1);
			expect(reasonsSince(w, n0)).to.deep.equal([
				T4 + 'test: the receive read throws'
			]);
			expect(w.asks.length).to.equal(0);
			expect(w.cFailed).to.deep.equal([`${add.id} origin 0 code ${TCF}`]);
			w.close();
		});
	});

	it('F8 (v1.1 SHOULD-4). a forward taken: one renewal, once the link exists, across B and from a profile in to a bitcoin out; the count falling before the placement: refused there with T3', async () => {
		await withPaymentsSwitch(async () => {
			const w = await acrossWorld(s, { generation: 5 });
			const order = renewals(w.B.node, () => 'links=' + w.links().length);
			w.cAdd({
				scid: w.second.alias(),
				preimage: preimageOf(72),
				allocations: TWO
			});
			await w.settle();
			expect(w.links()).to.have.length(1);
			expect(renewsOf(order)).to.deep.equal(['renew links=1']);
			w.close();
			// Profile in, bitcoin out, taken: one renewal once the link exists
			// (forwardHtlcOnto's).
			const v = await profileForwardWorld(s, { generation: 5, outLane: true });
			const outOrder = renewals(v.B.node, () => 'links=' + v.links().length);
			v.cAdd({
				scid: v.outLane.alias,
				preimage: preimageOf(74),
				allocations: TWO
			});
			await v.settle();
			expect(v.outLane.adds.map((x) => x.answer)).to.deep.equal(['ok']);
			expect(renewsOf(outOrder)).to.deep.equal(['renew links=1']);
			// ch1's read faulting counts the in leg's 2 taken since its last
			// good read at the placement (diff review MUST-1, a round 3 pin).
			const b = v.B.node as Any;
			const own = b.profileChannel.bind(b);
			b.profileChannel = (id: Buffer): boolean => {
				if (id.equals(v.p.channelId)) throw new Error('test: the read fails');
				return own(id);
			};
			try {
				// #2187 Step 6c4 (5.3, v1.1 SHOULD-5): with its anchor child's 2.
				expect(b.getFinalSponsorStatus().needed, 'ch1 faulting').to.equal(4);
			} finally {
				delete b.profileChannel;
			}
			// The placement judged again (forwardHtlcOnto): the count falls by
			// one between the in leg's check and the placement.
			const needed = (v.B.node as Any).getFinalSponsorStatus().needed as number;
			readyAt(v.B.node, needed + 2);
			const node = v.B.node as Any;
			const onto = node.forwardHtlcOnto.bind(node);
			node.forwardHtlcOnto = (...a: unknown[]): unknown => {
				readyAt(v.B.node, needed + 1);
				return onto(...a);
			};
			const n0 = v.logs.length;
			const add = v.cAdd({
				scid: v.outLane.alias,
				preimage: preimageOf(73),
				allocations: TWO
			});
			await v.settle();
			expect(v.asks.length).to.equal(2);
			expect(reasonsSince(v, n0)).to.deep.equal([T3(needed + 1, needed + 2)]);
			expect(v.cFailed).to.deep.equal([`${add.id} origin 0 code ${TCF}`]);
			expect(v.outLane.adds).to.have.length(1);
			v.close();
		});
	});
});
