/**
 * #2187 Step 6a, contract section 13 with v1.1: the claim by decision
 * (section 3) and the offered claims' mark (section 4.1), from the node's
 * own watcher builder (probe 6-1's `chainWatcher.finalOutputClaims`), in
 * 4b's node pair. S pays R twice: HTLC 0 (1,000 sat) to a hold invoice R
 * never decides, HTLC 1 (1,100 sat) to an invoice R decides at delivery,
 * its fulfil refused by S's host so it stays in R's outbox. R's store holds
 * both invoices' preimages.
 *
 * - G2 (guard, green at base; control C1): the switch turned off at claim
 *   time: the held HTLC's claim is built from the stored preimage, as at
 *   the base.
 * - C1 (5, 6): R's own commitment: the decided HTLC's second-level success
 *   is built with its preimage; the held one has no claim but, since #2187
 *   Step 6b (5.1), its tracking claim (no tx, marked received).
 * - C2 (5, 6): S's commitment at 1 sat/vB, R claiming: the decided HTLC's
 *   success claim, marked received since Step 6b, and the held one's
 *   tracking claim only.
 * - P1: each offered claim of S on R's commitment is marked with
 *   ASSET_FORWARD_FAIL_BACK_DEPTH, and the claims' constant equals it.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import type { IFinalOutputClaim } from '../../src/lightning/chain/final-output-claims';
import { scratch } from './helpers/channel-type-pairs';
import {
	paymentsSwitch,
	withPaymentsSwitch,
	withPaymentsSwitchOff
} from './helpers/asset-payments-round';
import { requestExit } from './helpers/asset-payments-outbox';
import {
	internals,
	payInvoice,
	profileNodePair,
	type IProfileNodePair
} from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	carrierOf,
	carrierSat,
	claimsFailBackDepth,
	claimsOfNode,
	failBackDepthOf,
	forwardFailBackDepth,
	refuseFulfilsOf
} from './helpers/asset-payments-chain';

interface IWorld {
	w: IProfileNodePair;
	held: Buffer;
	decided: Buffer;
	preimage(hash: Buffer): Buffer;
	exit(i: 0 | 1): Transaction;
}

/** The pair, HTLC 0 held and HTLC 1 decided with its fulfil in R's outbox. */
async function world(s: ReturnType<typeof scratch>, g: 5 | 6): Promise<IWorld> {
	const w = await profileNodePair(s, { generation: g });
	refuseFulfilsOf(w, w.receiver.side);
	const pay = async (n: number, hold: boolean): Promise<Buffer> => {
		const inv = w.receiver.node.createInvoice({
			amountMsat: 5000n,
			description: 'chain claims ' + n,
			...(hold && { hold: true })
		});
		payInvoice(w, inv, { wireAmountMsat: carrierOf(n) });
		await w.settle();
		return inv.paymentHash;
	};
	const held = await pay(0, true);
	const decided = await pay(1, false);
	expect(w.receiver.node.getPayment(decided)?.status).to.equal('COMPLETED');
	const R = w.receiver.side;
	for (const h of [held, decided])
		expect(
			!!w.p.stores[R].loadPreimage(h.toString('hex')),
			'the store holds both invoices preimages'
		).to.equal(true);
	return {
		w,
		held,
		decided,
		preimage: (hash): Buffer =>
			internals(w.receiver.node).preimages.get(hash.toString('hex'))!,
		exit(i): Transaction {
			requestExit(w.p.stores[i], w.p.id);
			return Transaction.fromBuffer(
				w.p.stores[i].loadFinalDaemonOpening(w.p.id)!.exitToBroadcast!
			);
		}
	};
}

/** The claims on HTLC n's output, by its carrier's value. */
const onHtlc = (
	claims: IFinalOutputClaim[],
	parent: Transaction,
	n: number
): IFinalOutputClaim[] =>
	claims.filter((c) => parent.outs[c.outputIndex].value === carrierSat(n));

/** A tracking claim as text: its tx, its received mark and its HTLC id. */
const tracking = (claims: IFinalOutputClaim[]): string[] =>
	claims.map(
		(c) => `${String(c.tx)} ${String(c.received)} ${String(c.htlcId)}`
	);

describe('Routed asset payments: the claim by decision on a channel of the private splice profile (#2187 Step 6a, section 13 with v1.1, G2, C1, C2, P1)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-chain-claims-');
	let w: IProfileNodePair | undefined;
	afterEach(() => {
		w?.close();
		w = undefined;
		s.release();
	});

	it('G2 (guard; control C1). the switch turned off at claim time: the held HTLC is claimed with the stored preimage, as at the base', async () => {
		const x = await withPaymentsSwitch(() => world(s, 5));
		w = x.w;
		const pair = x.w;
		// #2187 Step 6d (4.3): the switch is on by default, so the guard
		// turns it off itself after the build.
		await withPaymentsSwitchOff(async () => {
			expect(paymentsSwitch().enabled).to.equal(false);
			const parent = x.exit(pair.receiver.side);
			const claims = claimsOfNode(
				pair.receiver.node,
				pair.p.channelId,
				parent,
				1
			);
			const held = onHtlc(claims, parent, 0);
			expect(held).to.have.length(1);
			expect(
				held[0].tx?.ins[0].witness.some((x2) => x2.equals(x.preimage(x.held)))
			).to.equal(true);
			expect(onHtlc(claims, parent, 1)).to.have.length(1);
		});
	});

	for (const g of [5, 6] as const)
		it(`C1 (${g}). R's own commitment: the decided HTLC's second-level success is built with its preimage; the held one has only its tracking claim`, async () => {
			await withPaymentsSwitch(async () => {
				const x = await world(s, g);
				w = x.w;
				const parent = x.exit(w.receiver.side);
				const claims = claimsOfNode(w.receiver.node, w.p.channelId, parent, 1);
				const decided = onHtlc(claims, parent, 1);
				expect(decided).to.have.length(1);
				expect(decided[0].sponsor).to.equal(true);
				expect(
					decided[0].tx?.ins[0].witness.some((x2) =>
						x2.equals(x.preimage(x.decided))
					)
				).to.equal(true);
				// #2187 Step 6b (5.1): the held HTLC has one tracking claim.
				expect(tracking(onHtlc(claims, parent, 0))).to.deep.equal([
					'null true 0'
				]);
			});
		});

	for (const g of [5, 6] as const)
		it(`C2 (${g}). S's commitment at 1 sat/vB, R claiming: the decided HTLC's success claim, marked received, and the held one's tracking claim only`, async () => {
			await withPaymentsSwitch(async () => {
				const x = await world(s, g);
				w = x.w;
				const parent = x.exit(w.sender.side);
				const claims = claimsOfNode(w.receiver.node, w.p.channelId, parent, 1);
				const decided = onHtlc(claims, parent, 1);
				expect(decided).to.have.length(1);
				// #2187 Step 6b (5.1): the decided claim carries the received
				// mark, and the held HTLC has one tracking claim.
				expect(decided[0].paymentHash).to.deep.equal(x.decided);
				expect(decided[0].received).to.equal(true);
				expect(decided[0].absoluteHeight).to.equal(0);
				expect(tracking(onHtlc(claims, parent, 0))).to.deep.equal([
					'null true 0'
				]);
			});
		});

	it("P1. each offered claim of S on R's commitment is marked with ASSET_FORWARD_FAIL_BACK_DEPTH, and the claims' constant equals it", async () => {
		await withPaymentsSwitch(async () => {
			const x = await world(s, 5);
			w = x.w;
			expect(claimsFailBackDepth()).to.equal(forwardFailBackDepth());
			const parent = x.exit(w.receiver.side);
			const claims = claimsOfNode(w.sender.node, w.p.channelId, parent, 1);
			const offered = claims.filter((c) => c.paymentHash !== undefined);
			expect(offered.map((c) => String(c.htlcId)).sort()).to.deep.equal([
				'0',
				'1'
			]);
			for (const c of offered)
				expect(failBackDepthOf(c)).to.equal(forwardFailBackDepth());
		});
	});
});
