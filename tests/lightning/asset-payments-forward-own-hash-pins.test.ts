/**
 * #2187 Before Step 6, the ends PR: pins for the mutation check's
 * survivors, each named by the branch it holds, in 5a's direction (the lane
 * F at B out over the private splice profile to C,
 * helpers/asset-payments-forward.ts).
 *
 * - P1 (endOutSettled's never-offered arm): B's manager answers the profile
 *   add ok without admitting it, and B learns the forward's own preimage on
 *   the chain: the settle tells outgoing never-offered, never fulfilled; F
 *   settled; no history row.
 * - P2 (the history term's read made again, a throw counting as not
 *   fulfilled): B holds the preimage, C fails (deferred), and B's read of
 *   the offered end throws through the next block: F settled, no outgoing
 *   end, P9, no history row; lifted, the close pass tells outgoing failed.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { sha256 } from '../../src/lightning/crypto/provider';
import { RecoveryCriticality } from '../../src/lightning/recovery/types';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { internals } from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	QUOTE,
	profileForwardWorld,
	type IProfileForwardWorld
} from './helpers/asset-payments-forward';
import { member } from './helpers/final-forward-world';

const P9 = 'asset_forward_row_failed';
const hex = (b: Buffer): string => b.toString('hex');
const hex8 = (b: Buffer): string => b.toString('hex').slice(0, 8);
const outsText = (w: IProfileForwardWorld): string[] =>
	w.ends
		.filter((e) => e.leg === 'outgoing')
		.map(
			(e) =>
				`${String(e.leg)} ${String(e.outcome)} ${
					e.channelId ? hex8(e.channelId as Buffer) : '-'
				}`
		);
const count = (w: IProfileForwardWorld, action: string): number =>
	w.logs.filter((l) => l.action === action).length;

/** One forward from the lane by a quote to C's invoice, which C holds. */
async function heldAtC(
	w: IProfileForwardWorld
): Promise<{ hash: Buffer; preimage: Buffer }> {
	const inv = w.invoice({ hold: true });
	w.lane.add({ scid: QUOTE, hash: inv.paymentHash, secret: inv.paymentSecret });
	await w.settle();
	await w.settle();
	expect(w.links()).to.have.length(1);
	const preimage = internals(w.C.node).preimages.get(hex(inv.paymentHash));
	if (!preimage) throw new Error('test: C keeps no preimage of its invoice');
	return { hash: inv.paymentHash, preimage };
}

describe("Routed asset payments: pins of the ends PR's mutation check (#2187 Before Step 6, the ends PR, section 2 with v1.1, P1, P2)", function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-forward-own-hash-pins-');
	afterEach(() => s.release());

	it("P1. the profile add answered ok without being admitted, and the forward's own preimage learned on the chain: the settle tells outgoing never-offered once, never fulfilled; F settled; no history row", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const m = w.B.manager as unknown as Record<
				string,
				(id: Buffer, ...a: unknown[]) => unknown
			>;
			const addHtlc = m.addHtlc.bind(w.B.manager);
			let lie = 1;
			m.addHtlc = (id: Buffer, ...a: unknown[]): unknown =>
				Buffer.isBuffer(id) && id.equals(w.p.channelId) && lie-- > 0
					? { ok: true, actions: [] }
					: addHtlc(id, ...a);
			const { preimage } = await heldAtC(w);
			expect(lie).to.equal(0);
			member<(hash: Buffer, preimage: Buffer) => void>(
				w.B.node,
				'handleOnChainPreimageLearned'
			)(sha256(preimage), preimage);
			await w.settle();
			expect(w.lane.fulfilled.length).to.equal(1);
			expect(outsText(w)).to.deep.equal([
				`outgoing never-offered ${hex8(w.p.channelId)}`
			]);
			await w.block();
			expect(outsText(w).length).to.equal(1);
			expect(w.history()).to.deep.equal([]);
			delete m.addHtlc;
			w.close();
		});
	});

	it("P2. B holds the preimage, C fails (deferred), and B's read of the offered end throws through the next block: F settled with no outgoing end, P9 logged, no history row; lifted, the close pass tells outgoing failed once", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const { hash, preimage } = await heldAtC(w);
			const node = internals(w.B.node);
			expect(
				node.commitMutations(
					'test preimage',
					[{ type: 'payment_preimage', paymentHash: hex(hash), preimage }],
					RecoveryCriticality.SafetyCritical
				)
			).to.equal(true);
			node.preimages.set(hex(hash), preimage);
			const deferred = count(w, 'forward_fail_deferred');
			expect(w.C.node.cancelHeldHtlc(hash)).to.not.equal(false);
			await w.settle();
			await w.settle();
			expect(count(w, 'forward_fail_deferred') - deferred).to.equal(1);
			const m = w.B.manager as unknown as Record<
				string,
				(...a: unknown[]) => unknown
			>;
			let down = true;
			const read = m.assetPaymentsOfferedEnd.bind(w.B.manager);
			m.assetPaymentsOfferedEnd = (...a: unknown[]): unknown => {
				if (down) throw new Error('store busy');
				return read(...a);
			};
			const p9 = count(w, P9);
			await w.block();
			expect(w.lane.fulfilled.length).to.equal(1);
			expect(count(w, P9)).to.be.greaterThan(p9);
			expect(outsText(w)).to.deep.equal([]);
			expect(w.history()).to.deep.equal([]);
			down = false;
			await w.block();
			expect(outsText(w)).to.deep.equal([
				`outgoing failed ${hex8(w.p.channelId)}`
			]);
			expect(w.history()).to.deep.equal([]);
			delete m.assetPaymentsOfferedEnd;
			w.close();
		});
	});
});
