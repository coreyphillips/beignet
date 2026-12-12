/**
 * #2187 Step 6c2, contract section 10 with v1.1: the forward refusal on
 * every node, whatever the option (section 2). B's provider's
 * `sponsorCoinsReady` is stubbed (readyAt); B holds no other HTLC, so
 * `needed` is 0 before each forward.
 * - G2 (guard, green at base; control F1): the switch off, Step 1's plain
 *   final forward world: A pays C across B; the forward goes; B's status
 *   read 0 times.
 * From #2187 Step 6c4 (5.3) a leg on a fresh channel of the profile adds
 * that channel's anchor child's 2: the incoming leg's check (2.1) needs 4,
 * and across B the outgoing leg's (2.2) 8.
 * - F1 (5, 6): across B (profile in, profile out) at ready 7: refused at
 *   2.2 before the ask (the host not asked); C sees
 *   temporary_channel_failure; T3 names 7 and 8. At ready 8: forwarded.
 * - F2: across B at ready 1: refused at 2.1 (T3 with 1 and 4), unasked.
 * - F3: a quote (the onion names a short channel id B's host claims for
 *   ch2) at ready 7: refused after the terms, the host told never-offered
 *   naming ch2, as for any later refusal; at ready 8 forwarded.
 * - F4: profile in, bitcoin out (5b1's forward-in world): ready 1 refused
 *   at 2.1 (T3 with 1 and 4), unasked; ready 4 forwarded.
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { preimageOf, withPaymentsSwitch } from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { QUOTE, profileForwardWorld } from './helpers/asset-payments-forward';
import {
	TCF,
	TWO,
	acrossWorld,
	endsText,
	hex8,
	reasonsSince
} from './helpers/asset-payments-forward-across';
import { readyAt, statusReads, T3 } from './helpers/asset-payments-refusals';
import {
	finalForwardWorld,
	hopsToWallet,
	pay as payRoute,
	settle,
	type IWorld
} from './helpers/final-forward-world';

describe('Routed asset payments: the forward refusal of the sponsor coins (#2187 Step 6c2, section 10 with v1.1, G2, F1 to F4)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-sponsor-forward-');
	let f: IWorld | undefined;
	afterEach(() => {
		f?.close();
		f = undefined;
		s.release();
	});

	it("G2 (guard, green at base; control F1). the switch off, Step 1's plain final forward world: the forward goes; B's status read 0 times", async () => {
		f = await finalForwardWorld({ tag: 'sponsor-forward-g2' });
		const reads = statusReads(f.B);
		const inv = f.C.createInvoice({ amountMsat: 100_000n, description: 'g2' });
		payRoute(
			f.A,
			hopsToWallet(f, 'C', 100_000n),
			inv.paymentHash,
			inv.paymentSecret
		);
		await settle();
		expect(f.A.getPayment(inv.paymentHash)?.status).to.equal('COMPLETED');
		expect(reads.count).to.equal(0);
	});

	for (const gen of [5, 6] as const)
		it(`F1 (${gen}). across B at ready 7: refused at 2.2 before the ask, temporary_channel_failure at C, T3 with 7 and 8; at ready 8 forwarded`, async () => {
			await withPaymentsSwitch(async () => {
				const w = await acrossWorld(s, { generation: gen });
				// #2187 Step 6c4 (5.3): 2.1 passes at 4, 2.2 needs 8.
				readyAt(w.B.node, 7);
				const n0 = w.logs.length;
				const add = w.cAdd({
					scid: w.second.alias(),
					preimage: preimageOf(61),
					allocations: TWO
				});
				await w.settle();
				expect(reasonsSince(w, n0)).to.deep.equal([T3(7, 8)]);
				expect(w.asks.length, 'the host not asked').to.equal(0);
				expect(w.cFailed).to.deep.equal([`${add.id} origin 0 code ${TCF}`]);
				expect(w.links()).to.deep.equal([]);
				readyAt(w.B.node, 8);
				const n1 = w.logs.length;
				const k = w.second.nextId();
				w.cAdd({
					scid: w.second.alias(),
					preimage: preimageOf(62),
					allocations: TWO
				});
				await w.settle();
				expect(reasonsSince(w, n1)).to.deep.equal([]);
				expect(w.asks.length).to.equal(1);
				expect(w.second.nextId()).to.equal(k + 1n);
				expect(w.links()).to.have.length(1);
				w.close();
			});
		});

	it('F2. across B at ready 1: refused at 2.1 with T3 (1 and 4), the host not asked', async () => {
		await withPaymentsSwitch(async () => {
			const w = await acrossWorld(s, { generation: 5 });
			readyAt(w.B.node, 1);
			const n0 = w.logs.length;
			const add = w.cAdd({
				scid: w.second.alias(),
				preimage: preimageOf(63),
				allocations: TWO
			});
			await w.settle();
			// #2187 Step 6c4 (5.3): the incoming leg's anchor child's 2 too.
			expect(reasonsSince(w, n0)).to.deep.equal([T3(1, 4)]);
			expect(w.asks.length).to.equal(0);
			expect(w.cFailed).to.deep.equal([`${add.id} origin 0 code ${TCF}`]);
			w.close();
		});
	});

	it("F3. a quote for ch2 at ready 7: refused after the terms with T3 (7 and 8), the host told never-offered naming ch2, and incoming failed at the fail's round (7c); at ready 8 forwarded", async () => {
		await withPaymentsSwitch(async () => {
			const w = await acrossWorld(s, { generation: 5 });
			const ch2 = w.second.channelId;
			w.answer.terms = (r): unknown => w.second.terms(r);
			// #2187 Step 6c4 (5.3): 2.1 passes at 4, the terms' check needs 8.
			readyAt(w.B.node, 7);
			const n0 = w.logs.length;
			const told = w.ends.length;
			const k = w.second.nextId();
			const add = w.cAdd({
				scid: QUOTE,
				preimage: preimageOf(64),
				allocations: TWO
			});
			await w.settle();
			expect(reasonsSince(w, n0)).to.deep.equal([T3(7, 8)]);
			expect(w.asks.length).to.equal(1);
			expect(w.cFailed).to.deep.equal([`${add.id} origin 0 code ${TCF}`]);
			// The incoming end joins it at the fail's round (#2187 Step 7, 7c,
			// section 3).
			expect(endsText(w, told)).to.deep.equal([
				`outgoing never-offered ${hex8(ch2)}`,
				`incoming failed ${hex8(w.p.channelId)}`
			]);
			expect(w.second.nextId()).to.equal(k);
			readyAt(w.B.node, 8);
			const n1 = w.logs.length;
			w.cAdd({ scid: QUOTE, preimage: preimageOf(65), allocations: TWO });
			await w.settle();
			expect(reasonsSince(w, n1)).to.deep.equal([]);
			expect(w.asks.length).to.equal(2);
			expect(w.second.nextId()).to.equal(k + 1n);
			w.close();
		});
	});

	it('F4. profile in, bitcoin out: at ready 1 refused at 2.1 with T3 (1 and 4), unasked; at ready 4 forwarded', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			readyAt(w.B.node, 1);
			const n0 = w.logs.length;
			const add = w.cAdd({
				scid: w.outLane.alias,
				preimage: preimageOf(66),
				allocations: TWO
			});
			await w.settle();
			// #2187 Step 6c4 (5.3): the incoming leg's anchor child's 2 too.
			expect(reasonsSince(w, n0)).to.deep.equal([T3(1, 4)]);
			expect(w.asks.length).to.equal(0);
			expect(w.cFailed).to.deep.equal([`${add.id} origin 0 code ${TCF}`]);
			expect(w.outLane.adds).to.have.length(0);
			readyAt(w.B.node, 4);
			const n1 = w.logs.length;
			w.cAdd({
				scid: w.outLane.alias,
				preimage: preimageOf(67),
				allocations: TWO
			});
			await w.settle();
			expect(reasonsSince(w, n1)).to.deep.equal([]);
			expect(w.asks.length).to.equal(1);
			expect(w.outLane.adds.map((x) => x.answer)).to.deep.equal(['ok']);
			w.close();
		});
	});
});
