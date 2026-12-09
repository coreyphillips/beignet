/**
 * #2187 Step 6a: pins of the mutation check's survivors (the worker's
 * mutants-<head>.log names each), on 4b's node pair and the test chain
 * (helpers/asset-payments-chain.ts).
 *
 * - K1: the key already written before the spend is 6 deep (a stop between
 *   the record and the fail back): at 6 deep the payment fails, T1 is not
 *   logged, and S, whose channel closed, requests no exit at E + 6.
 * - K2 (v1.1 NIT-2): a revoked commitment carrying an HTLC a later round
 *   fulfilled: its penalty, stood in 6 deep, writes no key and no T1, and
 *   the payment stays COMPLETED.
 * - K3: a COMPLETED record of the hash that names another channel's HTLC
 *   decides nothing: R's claim of its held HTLC is not built (since #2187
 *   Step 6b, 5.1, the HTLC has only its tracking claim, with no tx).
 * - K4 (section 7): R's decided fulfil not admitted until E - 15: at the
 *   next block, the tip seen, it is admitted.
 * - K5 (section 7, the boundary): stopped at a stored height of exactly E -
 *   18: no admission at start.
 * - K6 (section 3): a decision whose preimage is not the hash's builds no
 *   claim of R's held HTLC; the same decision with the hash's preimage
 *   builds it (the control). Since Step 6b (5.1) the held HTLC without a
 *   claim has its one tracking claim, with no tx.
 *
 * Texts are literals. The comment above each pin names the mutants it
 * kills.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import type { ChannelManager } from '../../src/lightning/channel/channel-manager';
import { assetUpdateHistory } from '../../src/lightning/storage/asset-update-history';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { changeText, outboxOf } from './helpers/asset-payments-outbox';
import {
	internals,
	payInvoice,
	type IProfileNodePair
} from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	PERMISSIVE,
	carrierOf,
	carrierSat,
	claimsOfNode,
	outputOfValue,
	profileChainWorld,
	refuseFulfilsOf,
	stubDecided,
	type IProfileChainWorld
} from './helpers/asset-payments-chain';

const T1 = 'asset_htlc_timed_out_on_chain';

async function pay(
	w: IProfileNodePair,
	n: number,
	o: { hold?: boolean; delta?: number } = {}
): Promise<{ hash: Buffer; preimage: Buffer; E: number }> {
	const inv = w.receiver.node.createInvoice({
		amountMsat: 5000n,
		description: 'chain pins ' + n,
		...(o.hold && { hold: true })
	});
	payInvoice(w, inv, {
		wireAmountMsat: carrierOf(n),
		...(o.delta && { cltvDelta: o.delta })
	});
	await w.settle();
	return {
		hash: inv.paymentHash,
		preimage: internals(w.receiver.node).preimages.get(
			inv.paymentHash.toString('hex')
		)!,
		// A fulfilled HTLC is no longer offered (K2): no expiry to read.
		E:
			w.sender.manager
				.assetPaymentsOffered(w.p.channelId)
				?.htlcs.find((h) => h.id === BigInt(n))?.cltvExpiry ?? 0
	};
}
const ownOf = (w: IProfileNodePair, i: 0 | 1): string[] =>
	outboxOf(w.p.stores[i], w.p.id)
		.entries.map((e) => changeText(e.change))
		.filter((t) => !t.startsWith('add'));
function stopFulfils(m: ChannelManager): { armed: boolean } {
	const state = { armed: true };
	const own = m as unknown as Record<string, (...a: unknown[]) => unknown>;
	const call = own.fulfillHtlc.bind(m);
	own.fulfillHtlc = (...a: unknown[]): unknown => {
		if (state.armed) throw new Error('stop');
		return call(...a);
	};
	return state;
}

describe('Routed asset payments: pins of the Step 6a chain arms (#2187 Step 6a, K1 to K6)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-chain-pins-');
	let c: IProfileChainWorld | undefined;
	afterEach(() => {
		c?.close();
		c = undefined;
		s.release();
	});

	// E23 (the fail back only when the key is new) and X13 (a closed channel
	// still judged by the deadline arm).
	it('K1. the key written before the spend is 6 deep: at 6 deep the payment fails, no T1, and S requests no exit of its closed channel', async () => {
		await withPaymentsSwitch(async () => {
			c = await profileChainWorld(s, { generation: 5 });
			const x = await pay(c.w, 0, { hold: true });
			const parent = c.exit(c.R);
			await c.mine(parent);
			await c.advanceTo(x.E);
			const h = await c.standIn(parent, outputOfValue(parent, carrierSat(0)));
			await c.advanceTo(h + 5);
			expect(
				c.store(c.S).finalHtlcTimedOut(c.w.p.id, x.hash, 0n, true)
			).to.equal(true);
			expect(c.w.sender.node.getPayment(x.hash)?.status).to.equal('PENDING');
			await c.advanceTo(h + 6);
			expect(c.w.sender.node.getPayment(x.hash)?.status).to.equal('FAILED');
			expect(c.logsOf(c.S, T1)).to.deep.equal([]);
			expect(c.exitOf(c.S)).to.equal(undefined);
		});
	});

	// E20 (the timeout without NIT-2's offered read).
	it('K2 (v1.1 NIT-2). a revoked commitment carrying an HTLC a later round fulfilled: its penalty 6 deep writes no key and no T1, the payment stays COMPLETED', async () => {
		await withPaymentsSwitch(async () => {
			c = await profileChainWorld(s, { generation: 5 });
			const x = await pay(c.w, 0);
			expect(c.w.sender.node.getPayment(x.hash)?.status).to.equal('COMPLETED');
			const S = c.S;
			const head = c.store(S).assetSpliceUpdateHead(c.w.p.id);
			expect(head.committed!.htlcs).to.deep.equal([]);
			// The state that carried HTLC 0: R's commitment there is revoked.
			const history = assetUpdateHistory(c.store(S), c.w.p.id);
			const n = [...history.states.keys()].find((k) =>
				history.states.get(k)!.htlcs.some((h) => h.offeredBy === 'local')
			)!;
			const revoked = Transaction.fromHex(
				history.states.get(n)!.members[0].remoteCommitment
			);
			await c.mine(revoked, PERMISSIVE);
			const h = await c.standIn(revoked, outputOfValue(revoked, carrierSat(0)));
			await c.advanceTo(h + 7);
			expect(c.timedOut(S, x.hash, 0n)).to.equal(false);
			expect(c.logsOf(S, T1)).to.deep.equal([]);
			expect(c.w.sender.node.getPayment(x.hash)?.status).to.equal('COMPLETED');
		});
	});

	// D12 (any COMPLETED record of the hash decides).
	it("K3. a COMPLETED record of the hash naming another channel's HTLC decides nothing: R's held HTLC has no claim that spends, only its tracking claim", async () => {
		await withPaymentsSwitch(async () => {
			c = await profileChainWorld(s, { generation: 5 });
			const x = await pay(c.w, 0, { hold: true });
			const node = internals(c.w.receiver.node);
			const hex = x.hash.toString('hex');
			node.payments.set(hex, {
				...node.payments.get(hex)!,
				status: 'COMPLETED',
				preimage: x.preimage,
				settledHtlcs: ['ff'.repeat(32) + ':0']
			} as never);
			const parent = c.exit(c.R);
			const claims = claimsOfNode(
				c.w.receiver.node,
				c.w.p.channelId,
				parent,
				1
			).filter((cl) => parent.outs[cl.outputIndex].value === carrierSat(0));
			// #2187 Step 6b (5.1): no claim that spends; one tracking claim.
			expect(claims.filter((cl) => cl.tx || cl.recover)).to.deep.equal([]);
			expect(
				claims.map(
					(cl) => `${String(cl.tx)} ${String(cl.received)} ${String(cl.htlcId)}`
				)
			).to.deep.equal(['null true 0']);
		});
	});

	// S2 (the tip never marked seen).
	it("K4. R's decided fulfil not admitted until E - 15: at the next block, the tip seen, it is admitted", async () => {
		await withPaymentsSwitch(async () => {
			c = await profileChainWorld(s, { generation: 5 });
			const { w, R } = c;
			refuseFulfilsOf(w, R);
			const stopped = stopFulfils(w.receiver.manager);
			const x = await pay(w, 0);
			await c.advanceTo(x.E - 15);
			expect(ownOf(w, R)).to.deep.equal([]);
			stopped.armed = false;
			await c.advanceTo(x.E - 14);
			expect(ownOf(w, R)).to.deep.equal(['fulfill 0']);
		});
	});

	// S3 (the stale window one block narrower).
	it('K5. stopped at a stored height of exactly E - 18: no admission at start', async () => {
		await withPaymentsSwitch(async () => {
			c = await profileChainWorld(s, { generation: 5 });
			const { w, R } = c;
			refuseFulfilsOf(w, R);
			stopFulfils(w.receiver.manager);
			const x = await pay(w, 0);
			await c.advanceTo(x.E - 18);
			let atStart: string[] = [];
			await w.crash(R, {
				block: false,
				onBuilt: (): void => {
					atStart = ownOf(w, R);
				}
			});
			expect(atStart).to.deep.equal([]);
		});
	});

	// D4 (the decision's preimage not checked against the hash).
	it("K6. a decision whose preimage is not the hash's builds no claim of R's held HTLC, only its tracking claim; the hash's own preimage builds it", async () => {
		await withPaymentsSwitch(async () => {
			c = await profileChainWorld(s, { generation: 5 });
			const x = await pay(c.w, 0, { hold: true });
			const parent = c.exit(c.R);
			// #2187 Step 6b (5.1): the claims that spend, and the tracking claims
			// (no transaction) an undecided HTLC now has.
			const held = (): string => {
				const on = claimsOfNode(
					c!.w.receiver.node,
					c!.w.p.channelId,
					parent,
					1
				).filter(
					(cl) =>
						!cl.assetBalanceOutput &&
						parent.outs[cl.outputIndex].value === carrierSat(0)
				);
				const spends = on.filter((cl) => cl.tx || cl.recover).length;
				const tracks = on.filter((cl) => cl.tx === null && !cl.recover).length;
				return `spends ${spends} tracking ${tracks}`;
			};
			for (const [preimage, built] of [
				[Buffer.alloc(32, 7), 'spends 0 tracking 1'],
				[x.preimage, 'spends 1 tracking 0']
			] as const) {
				const restore = stubDecided(
					c.w.receiver.node,
					() => (): Buffer => preimage
				);
				try {
					expect(held(), preimage.toString('hex')).to.equal(built);
				} finally {
					restore();
				}
			}
		});
	});
});
