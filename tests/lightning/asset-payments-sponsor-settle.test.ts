/**
 * #2187 Step 6c2, contract section 10 with v1.1: the settle refusals of
 * `requireFeeCoinsToSettle` on a channel of the private splice profile
 * (sections 1.1 to 1.4). Carriers are 1,000 sat; the provider's
 * `sponsorCoinsReady` is stubbed (readyAt) unless a case says otherwise.
 * - G1 (guard, green at base, v1.1 SHOULD-2; control A1): the switch off,
 *   Step 1's plain final world: C's option on, a payment and a hold to C
 *   settled; C's status read 0 times.
 * - A1 (5, 6): ready 1, option on: the payment fails back
 *   temporary_node_failure at arrival, asset_settle_declined with T1, no
 *   COMPLETED record, no renewal; ready 2: the next payment refused too,
 *   ready 4: the next fulfilled (#2187 Step 6c4, 5.3: the first HTLC on a
 *   fresh channel adds the anchor child's 2).
 * - A1 keysend (v1.1 SHOULD-1): a keysend over the channel at ready 1 is
 *   refused with T1 and writes no record.
 * - A2: HTLC 0 decided with its fulfil refused (needed 4 from Step 6c4,
 *   taken at ready 4): at ready 5 HTLC 1 is refused; at ready 6 taken.
 * - A3 (guard, green at base, v1.1 NIT-8; its mutant: the option ignored):
 *   option off, ready 0: fulfilled, shortfall 4 (2 before Step 6c4), no
 *   asset_settle_declined.
 * - A4 (5, 6): a hold at ready 1: settleHeldHtlc throws FEE_COINS_SHORT,
 *   wait, T2; the part stays held; at ready 2 still (Step 6c4's anchor
 *   child), at ready 4 it settles.
 * - A1b (a mutant pin): the profile read throwing at the settle check
 *   refuses with T1.
 * - A4b (a mutant pin): a held part whose hash is COMPLETED already (as a
 *   stop between the decision and the fulfils leaves it), at ready 0:
 *   settleHeldHtlc fulfils it, as a COMPLETED hash is never refused, by
 *   the profile's check or the overlay's.
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	internals,
	peerAdd,
	profileNodeWorld
} from './helpers/asset-payments-node';
import { pay } from './helpers/asset-payments-sponsor';
import {
	heldWorld,
	status,
	type IHeldWorld
} from './helpers/asset-payments-held';
import {
	T1,
	T2,
	TEMPORARY_NODE_FAILURE,
	declined,
	option,
	readyAt,
	renewals,
	statusReads
} from './helpers/asset-payments-refusals';
import {
	finalForwardWorld,
	hopsToWallet,
	pay as payRoute,
	settle,
	type IWorld
} from './helpers/final-forward-world';
import {
	constructOnionPacket,
	encodeOnionPacket
} from '../../src/lightning/onion/construct';
import { sha256 } from '../../src/lightning/crypto/provider';
import { FixedOutputFeeError } from '../../src/lightning/wallet/fixed-output-fees';
import type { LightningNode } from '../../src/lightning/node/lightning-node';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const hex = (b: Buffer): string => b.toString('hex');
const statusOf = (node: LightningNode, hash: Buffer): string | undefined =>
	internals(node).payments.get(hex(hash))?.status;

describe('Routed asset payments: the settle refusals of the sponsor coins (#2187 Step 6c2, section 10 with v1.1, G1, A1 to A4)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-sponsor-settle-');
	let c: IHeldWorld | undefined;
	let f: IWorld | undefined;
	afterEach(() => {
		c?.close();
		c = undefined;
		f?.close();
		f = undefined;
		s.release();
	});

	it("G1 (guard, green at base; control A1). the switch off, Step 1's plain final world: C's option on, a payment and a hold settled; the status read 0 times", async () => {
		f = await finalForwardWorld({ tag: 'sponsor-settle-g1' });
		const C = f.C as Any;
		C.auxiliaryChannels = { requireFeeCoinsToSettle: true };
		const reads = statusReads(f.C);
		const inv = f.C.createInvoice({ amountMsat: 100_000n, description: 'g1' });
		payRoute(
			f.A,
			hopsToWallet(f, 'C', 100_000n),
			inv.paymentHash,
			inv.paymentSecret
		);
		await settle();
		expect(f.A.getPayment(inv.paymentHash)?.status).to.equal('COMPLETED');
		const held = f.C.createInvoice({
			amountMsat: 100_000n,
			description: 'g1 hold',
			hold: true
		});
		payRoute(
			f.A,
			hopsToWallet(f, 'C', 100_000n),
			held.paymentHash,
			held.paymentSecret
		);
		await settle();
		expect(f.C.settleHeldHtlc(held.paymentHash)).to.equal(true);
		await settle();
		expect(f.A.getPayment(held.paymentHash)?.status).to.equal('COMPLETED');
		expect(reads.count).to.equal(0);
	});

	for (const gen of [5, 6] as const)
		it(`A1 (${gen}). ready 1, option on: failed back temporary_node_failure at arrival with T1, no COMPLETED record, no renewal; ready 2: the next refused too; ready 4: the next fulfilled`, async () => {
			await withPaymentsSwitch(async () => {
				c = await heldWorld(s, { generation: gen });
				const node = c.node(c.R);
				option(node, true);
				readyAt(node, 1);
				const reasons = declined(node, 'asset_settle_declined');
				const order = renewals(node);
				const first = await pay(c, 0);
				expect(reasons).to.deep.equal([T1]);
				expect(c.w.sender.node.getPayment(first.hash)?.failureCode).to.equal(
					TEMPORARY_NODE_FAILURE
				);
				expect(statusOf(node, first.hash)).to.not.equal('COMPLETED');
				expect(order).to.deep.equal([]);
				// #2187 Step 6c4 (5.3): a fresh channel's first HTLC needs the
				// anchor child's 2 too, so ready 2 refuses it and ready 4 takes it.
				readyAt(node, 2);
				const second = await pay(c, 1);
				expect(reasons).to.deep.equal([T1, T1]);
				expect(statusOf(node, second.hash)).to.not.equal('COMPLETED');
				readyAt(node, 4);
				const third = await pay(c, 2);
				expect(reasons).to.deep.equal([T1, T1]);
				expect(statusOf(node, third.hash)).to.equal('COMPLETED');
				expect(c.w.sender.node.getPayment(third.hash)?.status).to.equal(
					'COMPLETED'
				);
			});
		});

	it('A1 keysend (v1.1 SHOULD-1). a keysend over the channel at ready 1: refused with T1, no record', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodeWorld(s, {
				generation: 5,
				verifyAtBuild: true,
				auxiliary: {
					valueIncomingHtlc: (x: Record<string, unknown>): bigint =>
						(x.hopPayload as { amountToForwardMsat: bigint })
							.amountToForwardMsat
				}
			});
			try {
				option(w.node, true);
				readyAt(w.node, 1);
				const reasons = declined(w.node, 'asset_settle_declined');
				const preimage = Buffer.alloc(32, 0x5a);
				const hash = sha256(preimage);
				const cltv = w.tip() + 144;
				const onion = encodeOnionPacket(
					constructOnionPacket(
						Buffer.alloc(32, 0x42),
						[
							{
								pubkey: Buffer.from(w.p.nodeIds[w.N], 'hex'),
								payload: {
									amountToForwardMsat: 5_000n,
									outgoingCltvValue: cltv,
									customRecords: new Map([[5482373484, preimage]])
								}
							}
						],
						hash
					)
				);
				expect(peerAdd(w, { hash, onion, cltvExpiry: cltv }).ok).to.equal(true);
				await w.settle();
				await w.settle();
				expect(reasons).to.deep.equal([T1]);
				expect(internals(w.node).payments.get(hex(hash))).to.equal(undefined);
			} finally {
				w.close();
			}
		});
	});

	it('A2. HTLC 0 decided with its fulfil refused (needed 4, its anchor child counted): at ready 5 HTLC 1 is refused; at ready 6 taken', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, { generation: 5 });
			const node = c.node(c.R);
			option(node, true);
			// #2187 Step 6c4 (5.3): HTLC 0 on a fresh channel needs its anchor
			// child's 2 as well, so the world is raised to take it, and each
			// threshold after it is 2 higher.
			readyAt(node, 4);
			c.refuseFulfils(c.R);
			const zero = await pay(c, 0);
			expect(statusOf(node, zero.hash)).to.equal('COMPLETED');
			expect(status(c, c.R).needed).to.equal(4);
			const reasons = declined(node, 'asset_settle_declined');
			readyAt(node, 5);
			const one = await pay(c, 1);
			expect(reasons).to.deep.equal([T1]);
			expect(statusOf(node, one.hash)).to.not.equal('COMPLETED');
			readyAt(node, 6);
			const two = await pay(c, 2);
			expect(reasons).to.deep.equal([T1]);
			expect(statusOf(node, two.hash)).to.equal('COMPLETED');
			expect(status(c, c.R).needed).to.equal(6);
		});
	});

	it('A3 (guard, green at base; its mutant: the option ignored). option off, ready 0: fulfilled, shortfall 4 with the anchor child, no asset_settle_declined', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, { generation: 5 });
			const node = c.node(c.R);
			option(node, false);
			readyAt(node, 0);
			const reasons = declined(node, 'asset_settle_declined');
			c.refuseFulfils(c.R);
			const zero = await pay(c, 0);
			expect(statusOf(node, zero.hash)).to.equal('COMPLETED');
			// #2187 Step 6c4 (5.2): the anchor child's 2 beside the claim's 2.
			expect(status(c, c.R).shortfall).to.equal(4);
			expect(reasons).to.deep.equal([]);
		});
	});

	for (const gen of [5, 6] as const)
		it(`A4 (${gen}). a hold at ready 1: settleHeldHtlc throws FEE_COINS_SHORT, wait, T2; the part stays held; at ready 2 still, at ready 4 it settles`, async () => {
			await withPaymentsSwitch(async () => {
				c = await heldWorld(s, { generation: gen });
				const node = c.node(c.R);
				option(node, true);
				readyAt(node, 1);
				const { hash } = await pay(c, 0, true);
				let error: unknown;
				try {
					node.settleHeldHtlc(hash);
				} catch (e) {
					error = e;
				}
				expect(error).to.be.instanceOf(FixedOutputFeeError);
				expect((error as FixedOutputFeeError).code).to.equal('FEE_COINS_SHORT');
				expect((error as FixedOutputFeeError).remedy).to.equal('wait');
				expect((error as Error).message).to.equal(T2);
				expect(
					(internals(node) as Any).heldHtlcs.get(hex(hash))
				).to.have.length(1);
				expect(statusOf(node, hash)).to.not.equal('COMPLETED');
				// #2187 Step 6c4 (5.3): with the anchor child's 2, ready 2 still
				// refuses and ready 4 settles.
				readyAt(node, 2);
				expect((): boolean => node.settleHeldHtlc(hash)).to.throw(T2);
				readyAt(node, 4);
				expect(node.settleHeldHtlc(hash)).to.equal(true);
				await c.w.settle();
				expect(statusOf(node, hash)).to.equal('COMPLETED');
			});
		});

	it('A1b (1.2, mutant pin). the profile read throwing at the settle check refuses: T1, no COMPLETED record', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, { generation: 5 });
			const node = c.node(c.R);
			option(node, true);
			readyAt(node, 100);
			const n = node as Any;
			const own = n.profileChannel.bind(node);
			let thrown = 0;
			n.profileChannel = (id: Buffer): boolean => {
				if (String(new Error().stack).includes('feeCoinsShortForSettle')) {
					thrown++;
					throw new Error('test: the predicate throws');
				}
				return own(id);
			};
			const reasons = declined(node, 'asset_settle_declined');
			const { hash } = await pay(c, 0);
			expect(thrown).to.be.at.least(1);
			expect(reasons).to.deep.equal([T1]);
			expect(statusOf(node, hash)).to.not.equal('COMPLETED');
		});
	});

	it('A4b (1.4, mutant pin). a held part whose hash is COMPLETED already (as a stop between the decision and the fulfils leaves it), at ready 0: settleHeldHtlc fulfils it, a COMPLETED hash never refused', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, { generation: 5 });
			const R = c.R;
			const node = c.node(R);
			const { hash, preimage } = await pay(c, 0, true);
			const n = internals(node) as Any;
			const hex0 = hex(hash);
			const record = n.payments.get(hex0);
			Object.assign(record, {
				status: 'COMPLETED',
				preimage,
				completedAt: Date.now(),
				settledHtlcs: [c.w.p.id + ':0'],
				auxiliary: true
			});
			expect(
				n.commitMutations('test record', [
					{ type: 'payment_preimage', paymentHash: hex0, preimage },
					{ type: 'payment_state', paymentHash: hex0, payment: record }
				])
			).to.equal(true);
			option(node, true);
			readyAt(node, 0);
			let error = 'none';
			try {
				node.settleHeldHtlc(hash);
			} catch (e) {
				error = (e as Error).message;
			}
			expect(error).to.equal('none');
			await c.w.settle();
			expect(c.w.sender.node.getPayment(hash)?.status).to.equal('COMPLETED');
		});
	});
});
