/**
 * #2187 Step 7, contract section 9 with v1.1 (7b.2): the held settle on a
 * closing channel of the private splice profile. 6a's chain-claims world
 * on the book with wallet coins at R (6b's sponsorWorld): S pays R's hold
 * invoice (HTLC 0, 1,000 sat), R's fulfils refused by S's host, then R's
 * channel is closing (`requestExit` on R, or S's commitment seen by R).
 *
 * - H1 (5, 6): settleHeldHtlc returns true; the record COMPLETED naming
 *   the part, the preimage on disk; the fulfil appended to R's outbox with
 *   no round sent; hold:settled fires, S's payment unchanged; the claim on
 *   R's commitment carries the preimage.
 * - H2: the buffer edge, the height set without block work: E - 18
 *   throws Q2, the payment PENDING, nothing written; E - 19 settles.
 * - H3 (guard, green at base; control H1): a fail of the held part written
 *   after the exit while the set stays held (the manager's failHtlc): Q2,
 *   nothing written; cancelHeldHtlc then settleHeldHtlc: false, the invoice
 *   cancelled, no record written. H3b pins the refusal 'part' (at base the
 *   refusal is 'channel', so H3 asserts no reason).
 * - H4: S's commitment mined, R claiming: the success claim carries the
 *   preimage and a sponsor coin.
 * - H4b (v1.1 NIT-12): S's commitment in R's mempool: the settle is taken
 *   and the claim built against it; then mined, the same claim carries the
 *   preimage and a sponsor coin.
 * - H5 (guard, green at base; control H1): requireFeeCoinsToSettle on and
 *   no sponsor coin ready: FEE_COINS_SHORT with T2 before Q2, nothing
 *   written.
 * - H5b (v1.1 MUST-3): the option off and no coin ready: on the closing
 *   channel FEE_COINS_SHORT with T2, nothing written; on an open channel
 *   the settle is still taken.
 * - H6 (v1.1 MUST-1): a start before its first header (the stored height
 *   stale, chainTipSeen false) with the tip past the expiry: Q2 by
 *   'expiry', PENDING, no claim carries the preimage; after one block the
 *   sweeper cancels.
 * - G2 (guard, green at base): an open channel with `now` stubbed false
 *   still throws Q2 (D2's path).
 *
 * Texts are literals. Mutants are listed in the worker's mutants log.
 */
import { expect } from 'chai';
import type { Transaction } from 'bitcoinjs-lib';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { pendingOf } from './helpers/asset-payments-outbox';
import { internals, payInvoice } from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	carrierOf,
	carrierSat,
	claimsOfNode,
	DESTINATION,
	outputOfValue
} from './helpers/asset-payments-chain';
import {
	outpointOf,
	sponsorWorld,
	type ISponsorWorld
} from './helpers/asset-payments-sponsor';
import { option, readyAt, T2 } from './helpers/asset-payments-refusals';
import type { IFinalOutputClaim } from '../../src/lightning/chain/final-output-claims';

const Q2 =
	'settleHeldHtlc: a part on a channel of the private splice profile cannot take its fulfil now; the parts stay held';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

interface IHeldClosing {
	x: ISponsorWorld;
	/** The held HTLCs' hashes, by id. */
	held: Buffer[];
	/** R's node internals these tests reach. */
	n: Any;
	/** HTLC id's expiry at R. */
	expiryOf(id: bigint): number;
	preimageOf(hash: Buffer): Buffer;
	/** The claims on HTLC n's output of `parent`, built by R. */
	claimsOn(parent: Transaction, n: number): IFinalOutputClaim[];
	/** What R's settle did: "true", "false" or the thrown message. */
	settle(hash: Buffer): string;
	status(hash: Buffer): string | undefined;
}

/** The pair on the book, `holds` HTLCs held at R (ids 0, 1, ...). */
async function heldClosing(
	s: ReturnType<typeof scratch>,
	generation: 5 | 6,
	holds = 1
): Promise<IHeldClosing> {
	const x = await sponsorWorld(s, {
		generation,
		// Sponsor coins enough for every settle here (MUST-3's closing arm).
		coins: { R: Array.from({ length: 8 }, (): number => 10_000) }
	});
	const w = x.w;
	x.refuseFulfils(x.R);
	const held: Buffer[] = [];
	for (let k = 0; k < holds; k++) {
		const inv = w.receiver.node.createInvoice({
			amountMsat: 5000n,
			description: 'held closing ' + k,
			hold: true
		});
		payInvoice(w, inv, { wireAmountMsat: carrierOf(k) });
		await w.settle();
		held.push(inv.paymentHash);
	}
	const m = w.receiver.manager;
	return {
		x,
		held,
		n: internals(w.receiver.node) as Any,
		expiryOf: (id): number =>
			m.assetPaymentsReceivedHtlc(w.p.channelId, id)!.cltvExpiry,
		preimageOf: (hash): Buffer =>
			internals(w.receiver.node).preimages.get(hash.toString('hex'))!,
		claimsOn: (parent, k): IFinalOutputClaim[] =>
			claimsOfNode(w.receiver.node, w.p.channelId, parent, 1).filter(
				(c): boolean => parent.outs[c.outputIndex].value === carrierSat(k)
			),
		settle(hash): string {
			try {
				return String(w.receiver.node.settleHeldHtlc(hash));
			} catch (err) {
				return (err as Error).message;
			}
		},
		status: (hash): string | undefined =>
			w.receiver.node.getPayment(hash)?.status
	};
}

/** The reasons R's profileFulfilRefusal answers from now on. */
function reasonsOf(h: IHeldClosing): string[] {
	const into: string[] = [];
	const refusal = h.n.profileFulfilRefusal.bind(h.x.w.receiver.node);
	h.n.profileFulfilRefusal = (...a: unknown[]): unknown => {
		const r = refusal(...a) as { reason?: string } | undefined;
		into.push(String(r?.reason));
		return r;
	};
	return into;
}

/** Whether a claim's witness carries `preimage`. */
const carries = (c: IFinalOutputClaim | undefined, preimage: Buffer): boolean =>
	!!c?.tx?.ins[0].witness.some((x): boolean => x.equals(preimage));

describe('Routed asset payments: the held settle on a closing channel of the private splice profile (#2187 Step 7, section 9 with v1.1, H1 to H6, H3b, G2)', function () {
	this.timeout(120000);
	withAssetOpens();
	const s = scratch('asset-payments-held-closing-');
	afterEach(() => s.release());

	for (const generation of [5, 6] as const)
		it(`H1 (${generation}). on a closing channel settleHeldHtlc returns true: COMPLETED naming the part, the preimage on disk, the fulfil in R's outbox with no round sent, hold:settled, S unchanged; the claim on R's commitment carries the preimage`, async () => {
			await withPaymentsSwitch(async () => {
				const h = await heldClosing(s, generation);
				const { x } = h;
				const w = x.w;
				const [hash] = h.held;
				const parent = x.exit(x.R);
				const events: string[] = [];
				const on = w.receiver.node as unknown as {
					on(event: string, f: () => void): void;
				};
				for (const name of [
					'hold:settled',
					'payment:received',
					'invoice:settled'
				])
					on.on(name, (): void => {
						events.push(name);
					});
				const head = x.store(x.R).assetSpliceUpdateHead(w.p.id).nextNumber;
				expect(h.settle(hash)).to.equal('true');
				expect(h.status(hash)).to.equal('COMPLETED');
				expect(
					(w.receiver.node.getPayment(hash) as { settledHtlcs?: string[] })
						.settledHtlcs
				).to.deep.equal([`${w.p.id}:0`]);
				expect(
					x
						.store(x.R)
						.loadPreimage(hash.toString('hex'))
						?.equals(h.preimageOf(hash))
				).to.equal(true);
				expect(pendingOf(x.store(x.R), w.p.id)).to.include('fulfill 0');
				await w.settle();
				expect(events).to.include('hold:settled');
				expect(w.sender.node.getPayment(hash)?.status).to.equal('PENDING');
				expect(x.store(x.R).assetSpliceUpdateHead(w.p.id).nextNumber).to.equal(
					head
				);
				const claims = h.claimsOn(parent, 0);
				expect(claims.filter((c) => c.tx).length).to.equal(1);
				expect(
					carries(
						claims.find((c) => c.tx),
						h.preimageOf(hash)
					)
				).to.equal(true);
				w.close();
			});
		});

	it('H2. the buffer edge, the height set without block work: E - 18 throws Q2 with the payment PENDING and nothing written; E - 19 settles', async () => {
		await withPaymentsSwitch(async () => {
			const h = await heldClosing(s, 5);
			const { x } = h;
			const w = x.w;
			const [hash] = h.held;
			x.exit(x.R);
			const E = h.expiryOf(0n);
			h.n.currentBlockHeight = E - 18;
			expect(h.settle(hash)).to.equal(Q2);
			expect(h.status(hash)).to.equal('PENDING');
			expect(pendingOf(x.store(x.R), w.p.id)).to.not.include('fulfill 0');
			h.n.currentBlockHeight = E - 19;
			expect(h.settle(hash)).to.equal('true');
			expect(h.status(hash)).to.equal('COMPLETED');
			w.close();
		});
	});

	it('H3 (guard, green at base; control H1). a fail of the held part written after the exit while the set stays held: Q2, nothing written; cancelHeldHtlc then settleHeldHtlc: false, the invoice cancelled, no record written', async () => {
		await withPaymentsSwitch(async () => {
			const h = await heldClosing(s, 5, 2);
			const { x } = h;
			const w = x.w;
			const [first, second] = h.held;
			x.exit(x.R);
			const failed = w.receiver.manager.failHtlc(
				w.p.channelId,
				0n,
				Buffer.alloc(292)
			);
			expect(failed.ok).to.equal(true);
			expect(h.settle(first)).to.equal(Q2);
			expect(h.status(first)).to.equal('PENDING');
			expect(pendingOf(x.store(x.R), w.p.id)).to.not.include('fulfill 0');
			// The cancel ends the set: nothing is left to settle.
			w.receiver.node.cancelHeldHtlc(second);
			expect(h.settle(second)).to.equal('false');
			expect(
				w.receiver.node.getInvoice(second.toString('hex'))?.cancelledAt
			).to.be.a('number');
			expect(h.status(second)).to.not.equal('COMPLETED');
			expect(pendingOf(x.store(x.R), w.p.id)).to.not.include('fulfill 1');
			w.close();
		});
	});

	it("H3b (pin of section 3.1's 'part'). the same fail written after the exit: the closing branch refuses it 'part', not 'channel'", async () => {
		await withPaymentsSwitch(async () => {
			const h = await heldClosing(s, 5);
			const { x } = h;
			const w = x.w;
			const [hash] = h.held;
			x.exit(x.R);
			const reasons = reasonsOf(h);
			expect(
				w.receiver.manager.failHtlc(w.p.channelId, 0n, Buffer.alloc(292)).ok
			).to.equal(true);
			expect(h.settle(hash)).to.equal(Q2);
			expect(reasons).to.deep.equal(['part']);
			w.close();
		});
	});

	it("H4. S's commitment mined, R claiming: the settle is taken, and the success claim R publishes carries the preimage and a sponsor coin", async () => {
		await withPaymentsSwitch(async () => {
			const h = await heldClosing(s, 5);
			const { x } = h;
			const w = x.w;
			const [hash] = h.held;
			const parent = x.exit(x.S);
			const at = outpointOf(parent, outputOfValue(parent, carrierSat(0)));
			const mined = await x.mine(parent);
			expect(
				w.receiver.manager.assetPaymentsReceivedHtlc(w.p.channelId, 0n)?.onChain
			).to.equal(true);
			expect(h.settle(hash)).to.equal('true');
			await x.advanceTo(mined + 1);
			const sent = x.spends(x.R, at);
			expect(sent).to.have.length.at.least(1);
			const claim = sent[sent.length - 1];
			expect(
				claim.ins[0].witness.some((y): boolean => y.equals(h.preimageOf(hash)))
			).to.equal(true);
			expect(claim.ins).to.have.length(2);
			w.close();
		});
	});

	it("H4b (v1.1 NIT-12). S's commitment in R's mempool: the settle is taken and the claim built against it; then mined, the claim R publishes carries the preimage and a sponsor coin", async () => {
		await withPaymentsSwitch(async () => {
			const h = await heldClosing(s, 5);
			const { x } = h;
			const w = x.w;
			const [hash] = h.held;
			const parent = x.exit(x.S);
			const index = outputOfValue(parent, carrierSat(0));
			// The watcher's report of a spend seen in the mempool (height 0),
			// as the chain's own mempool would give it before its next block.
			w.receiver.manager.handleFundingSpent(
				w.p.channelId,
				parent,
				0,
				DESTINATION,
				1
			);
			expect(
				w.receiver.manager.assetPaymentsReceivedHtlc(w.p.channelId, 0n)?.onChain
			).to.equal(true);
			expect(h.settle(hash)).to.equal('true');
			// Built against the commitment in the mempool: the decided claim,
			// not the undecided HTLC's tracking one.
			expect(
				h
					.claimsOn(parent, 0)
					.map((c): string => `${c.outputIndex} ${String(c.relativeDelay)}`)
			).to.deep.equal([`${index} 1`]);
			const mined = await x.mine(parent);
			await x.advanceTo(mined + 1);
			const sent = x.spends(x.R, outpointOf(parent, index));
			expect(sent).to.have.length.at.least(1);
			const claim = sent[sent.length - 1];
			expect(
				claim.ins[0].witness.some((y): boolean => y.equals(h.preimageOf(hash)))
			).to.equal(true);
			expect(claim.ins).to.have.length(2);
			w.close();
		});
	});

	it('H5 (guard, green at base; control H1). requireFeeCoinsToSettle on and no sponsor coin ready: FEE_COINS_SHORT with T2 before Q2, nothing written', async () => {
		await withPaymentsSwitch(async () => {
			const h = await heldClosing(s, 5);
			const { x } = h;
			const w = x.w;
			const [hash] = h.held;
			x.exit(x.R);
			option(w.receiver.node, true);
			readyAt(w.receiver.node, 0);
			// Q2 would refuse too.
			h.n.currentBlockHeight = h.expiryOf(0n) - 18;
			let code: string | undefined;
			try {
				w.receiver.node.settleHeldHtlc(hash);
			} catch (err) {
				code = `${String((err as { code?: string }).code)} ${
					(err as Error).message
				}`;
			}
			expect(code).to.equal(`FEE_COINS_SHORT ${T2}`);
			expect(h.status(hash)).to.equal('PENDING');
			expect(pendingOf(x.store(x.R), w.p.id)).to.not.include('fulfill 0');
			w.close();
		});
	});

	it('H5b (v1.1 MUST-3). the option off and no sponsor coin ready: on an open channel the settle is taken; on the closing channel FEE_COINS_SHORT with T2, nothing written', async () => {
		await withPaymentsSwitch(async () => {
			const h = await heldClosing(s, 5, 2);
			const { x } = h;
			const w = x.w;
			const [first, second] = h.held;
			option(w.receiver.node, false);
			readyAt(w.receiver.node, 0);
			expect(h.settle(second)).to.equal('true');
			x.exit(x.R);
			let code: string | undefined;
			try {
				w.receiver.node.settleHeldHtlc(first);
			} catch (err) {
				code = `${String((err as { code?: string }).code)} ${
					(err as Error).message
				}`;
			}
			expect(code).to.equal(`FEE_COINS_SHORT ${T2}`);
			expect(h.status(first)).to.equal('PENDING');
			expect(pendingOf(x.store(x.R), w.p.id)).to.not.include('fulfill 0');
			w.close();
		});
	});

	it("H6 (v1.1 MUST-1). a start before its first header, the stored height stale and the tip past the expiry: Q2 by 'expiry', PENDING, no claim carries the preimage; after one block the sweeper cancels", async () => {
		await withPaymentsSwitch(async () => {
			const h = await heldClosing(s, 5);
			const { x } = h;
			const w = x.w;
			const [hash] = h.held;
			const parent = x.exit(x.R);
			const E = h.expiryOf(0n);
			const stored = h.n.currentBlockHeight as number;
			const sweep = h.n.scanExpiringHeldHtlcs;
			h.n.scanExpiringHeldHtlcs = (): void => undefined;
			await x.advanceTo(E + 2);
			h.n.currentBlockHeight = stored;
			h.n.chainTipSeen = false;
			const reasons = reasonsOf(h);
			expect(h.settle(hash)).to.equal(Q2);
			expect(reasons).to.deep.equal(['expiry']);
			expect(h.status(hash)).to.equal('PENDING');
			expect(
				h.claimsOn(parent, 0).some((c) => carries(c, h.preimageOf(hash)))
			).to.equal(false);
			h.n.scanExpiringHeldHtlcs = sweep;
			await x.advanceTo(E + 3);
			expect(h.n.chainTipSeen).to.equal(true);
			expect(h.settle(hash)).to.equal('false');
			expect(h.status(hash)).to.not.equal('COMPLETED');
			w.close();
		});
	});

	it("G2 (guard, green at base). an open channel with the receive read's now stubbed false still throws Q2 (D2's path)", async () => {
		await withPaymentsSwitch(async () => {
			const h = await heldClosing(s, 5);
			const { x } = h;
			const w = x.w;
			const [hash] = h.held;
			const m = w.receiver.manager as unknown as Record<
				string,
				(id: Buffer) => unknown
			>;
			const receiving = m.assetPaymentsReceiving.bind(w.receiver.manager);
			m.assetPaymentsReceiving = (id: Buffer): unknown => {
				const r = receiving(id) as Record<string, unknown> | undefined;
				return r && { ...r, now: false };
			};
			expect(h.settle(hash)).to.equal(Q2);
			expect(h.status(hash)).to.equal('PENDING');
			w.close();
		});
	});
});
