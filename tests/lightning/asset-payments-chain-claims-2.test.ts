/**
 * #2187 Step 6a, contract section 13 with v1.1: the claim by decision's
 * sources (section 3), its containment, and its agreement with the
 * deadline arm (section 2), in 4b's node pair. S pays R; S's host refuses
 * every round with a fulfil, so R's fulfils stay in R's outbox. Each HTLC
 * n has its own carrier, 1,000 sat plus 100 sat a step.
 *
 * - C3: the sources, one an HTLC: a fulfil only in R's outbox (HTLC 0, the
 *   manager's fulfil of a hold); only a COMPLETED record (HTLC 1, the
 *   admission refusing); only a forward link with the preimage stored
 *   (HTLC 2, a link written by hand); an invoice's preimage alone (HTLC 3)
 *   gives none, only (since #2187 Step 6b, 5.1) its tracking claim with no
 *   tx. A remembered own intent is read by the same
 *   ownResolutions as the outbox.
 * - C4 (v1.1 SHOULD-6): the builder's outbox read throwing, the decision
 *   still claims; the decision's read throwing, the own fulfil still
 *   claims; the balance claims are there and the held HTLC 0 has none
 *   that spends, only its tracking claim (Step 6b, 5.1), in both.
 * - C5: the deadline arm and the claim agree: for each source of C3, an
 *   exit at E - 18 exactly when the claim is built.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import type { IFinalOutputClaim } from '../../src/lightning/chain/final-output-claims';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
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
	claimsOfNode,
	refuseFulfilsOf,
	stubDecided
} from './helpers/asset-payments-chain';

type Source = 'outbox' | 'completed' | 'link' | 'invoice';

interface IWorld {
	w: IProfileNodePair;
	hashes: Buffer[];
	/** R's admission refusing the COMPLETED source's fulfil, armed until lifted. */
	refusal: { armed: boolean };
	exit(): Transaction;
}

const exitOf = (w: IProfileNodePair): Buffer | undefined =>
	w.p.stores[w.receiver.side].loadFinalDaemonOpening(w.p.id)?.exitToBroadcast;

/** R's manager refuses its fulfils while `armed`. */
function refuseAdmission(w: IProfileNodePair): { armed: boolean } {
	const state = { armed: true };
	const m = w.receiver.manager as unknown as Record<
		string,
		(...a: unknown[]) => unknown
	>;
	const call = m.fulfillHtlc.bind(w.receiver.manager);
	m.fulfillHtlc = (...a: unknown[]): unknown =>
		state.armed
			? { ok: false, actions: [], error: 'refused by the test' }
			: call(...a);
	return state;
}

/** S pays R once per source, HTLC n for `sources[n]`, each source set up. */
async function world(
	s: ReturnType<typeof scratch>,
	sources: Source[]
): Promise<IWorld> {
	const w = await profileNodePair(s, { generation: 5 });
	const R = w.receiver.side;
	refuseFulfilsOf(w, R);
	const hashes: Buffer[] = [];
	let refusal = { armed: false };
	for (const [n, source] of sources.entries()) {
		if (source === 'completed') refusal = refuseAdmission(w);
		const inv = w.receiver.node.createInvoice({
			amountMsat: 5000n,
			description: 'chain claims 2 ' + n,
			...(source !== 'completed' && { hold: true })
		});
		payInvoice(w, inv, { wireAmountMsat: carrierOf(n) });
		await w.settle();
		hashes.push(inv.paymentHash);
		const preimage = internals(w.receiver.node).preimages.get(
			inv.paymentHash.toString('hex')
		)!;
		if (source === 'outbox')
			expect(
				w.receiver.manager.fulfillHtlc(w.p.channelId, BigInt(n), preimage).ok
			).to.equal(true);
		if (source === 'link')
			(
				internals(w.receiver.node) as unknown as {
					forwardedHtlcs: Map<string, unknown>;
				}
			).forwardedHtlcs.set('ff'.repeat(32) + ':offered-' + n, {
				inChannelId: w.p.channelId,
				inHtlcId: BigInt(n)
			});
		if (source === 'completed')
			expect(w.receiver.node.getPayment(inv.paymentHash)?.status).to.equal(
				'COMPLETED'
			);
		await w.settle();
	}
	return {
		w,
		hashes,
		refusal,
		exit(): Transaction {
			if (!exitOf(w)) requestExit(w.p.stores[R], w.p.id);
			return Transaction.fromBuffer(exitOf(w)!);
		}
	};
}

/**
 * The HTLCs with a claim on R's commitment that spends, by carrier, as
 * their indexes: since #2187 Step 6b (5.1) an undecided received HTLC also
 * has a tracking claim with no transaction, read apart (`tracking`).
 */
function claimed(claims: IFinalOutputClaim[], parent: Transaction): number[] {
	return claims
		.filter((c) => !c.assetBalanceOutput && (c.tx || c.recover))
		.map((c) => (parent.outs[c.outputIndex].value - 1000) / 100)
		.sort();
}

/** #2187 Step 6b (5.1): the tracking claims, as "<index> <tx> <received> <htlcId> <relativeDelay> <absoluteHeight>". */
function tracking(claims: IFinalOutputClaim[], parent: Transaction): string[] {
	return claims
		.filter((c) => !c.assetBalanceOutput && !c.tx && !c.recover)
		.map(
			(c) =>
				`${(parent.outs[c.outputIndex].value - 1000) / 100} ${String(
					c.tx
				)} ${String(c.received)} ${String(c.htlcId)} ${c.relativeDelay} ${
					c.absoluteHeight
				}`
		)
		.sort();
}

describe('Routed asset payments: the claim by decision, its sources, containment and the deadline (#2187 Step 6a, section 13 with v1.1, C3 to C5)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-chain-claims-2-');
	let w: IProfileNodePair | undefined;
	afterEach(() => {
		w?.close();
		w = undefined;
		s.release();
	});

	it("C3. the sources, one an HTLC: a fulfil only in R's outbox, only a COMPLETED record, only a forward link with the preimage stored claim; an invoice's preimage alone gives none", async () => {
		await withPaymentsSwitch(async () => {
			const x = await world(s, ['outbox', 'completed', 'link', 'invoice']);
			w = x.w;
			const parent = x.exit();
			expect(
				parent.outs
					.map((o) => o.value)
					.filter((v) => v >= carrierSat(0) && v <= carrierSat(3))
			).to.have.length(4);
			const claims = claimsOfNode(w.receiver.node, w.p.channelId, parent, 1);
			expect(claimed(claims, parent)).to.deep.equal([0, 1, 2]);
			// #2187 Step 6b (5.1): HTLC 3, undecided, is watched by one tracking claim.
			expect(tracking(claims, parent)).to.deep.equal(['3 null true 3 0 0']);
		});
	});

	it('C4. the outbox read throwing, the decision still claims; the decision read throwing, the own fulfil still claims; the balance claims are there and the held HTLC has none, in both', async () => {
		await withPaymentsSwitch(async () => {
			const x = await world(s, ['invoice', 'completed']);
			w = x.w;
			const pair = w;
			x.refusal.armed = false;
			// HTLC 1's fulfil, its COMPLETED record written, joins R's outbox.
			const preimage = internals(pair.receiver.node).preimages.get(
				x.hashes[1].toString('hex')
			)!;
			expect(
				pair.receiver.manager.fulfillHtlc(pair.p.channelId, 1n, preimage).ok
			).to.equal(true);
			await pair.settle();
			const parent = x.exit();
			const build = (): IFinalOutputClaim[] =>
				claimsOfNode(pair.receiver.node, pair.p.channelId, parent, 1);
			const balances = build().filter((c) => c.assetBalanceOutput).length;
			expect(balances).to.be.greaterThan(0);
			// eslint-disable-next-line @typescript-eslint/no-require-imports
			const mod =
				require('../../src/lightning/storage/asset-update-outbox') as Record<
					string,
					(...a: unknown[]) => unknown
				>;
			const real = mod.assetUpdateOutbox;
			mod.assetUpdateOutbox = (): never => {
				throw new Error('test: outbox down');
			};
			let outboxDown: IFinalOutputClaim[];
			try {
				outboxDown = build();
			} finally {
				mod.assetUpdateOutbox = real;
			}
			expect(claimed(outboxDown, parent), 'outbox down').to.deep.equal([1]);
			// #2187 Step 6b (5.1): the held HTLC 0 has only its tracking claim.
			expect(tracking(outboxDown, parent), 'outbox down').to.deep.equal([
				'0 null true 0 0 0'
			]);
			expect(outboxDown.filter((c) => c.assetBalanceOutput).length).to.equal(
				balances
			);
			const restore = stubDecided(pair.receiver.node, () => (): never => {
				throw new Error('test: decision down');
			});
			let decisionDown: IFinalOutputClaim[];
			try {
				decisionDown = build();
			} finally {
				restore();
			}
			expect(claimed(decisionDown, parent), 'decision down').to.deep.equal([1]);
			expect(tracking(decisionDown, parent), 'decision down').to.deep.equal([
				'0 null true 0 0 0'
			]);
			expect(decisionDown.filter((c) => c.assetBalanceOutput).length).to.equal(
				balances
			);
		});
	});

	for (const source of ['outbox', 'completed', 'link', 'invoice'] as const)
		it(`C5 (${source}). the deadline arm and the claim agree: an exit at E - 18 exactly when the claim is built`, async () => {
			await withPaymentsSwitch(async () => {
				const x = await world(s, [source]);
				w = x.w;
				const E = w.sender.manager.assetPaymentsOffered(w.p.channelId)!.htlcs[0]
					.cltvExpiry;
				const expected = source !== 'invoice';
				await w.jump(E - 19);
				expect(!!exitOf(w)).to.equal(false);
				await w.jump(E - 18);
				expect(!!exitOf(w), 'the exit').to.equal(expected);
				const parent = x.exit();
				expect(
					claimed(
						claimsOfNode(w.receiver.node, w.p.channelId, parent, 1),
						parent
					),
					'the claim'
				).to.deep.equal(expected ? [0] : []);
			});
		});
});
