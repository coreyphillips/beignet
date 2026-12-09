/**
 * #2187 Step 6a, contract section 13 with v1.1: a forward's outgoing leg
 * over the private splice profile ends on the chain (sections 4 and 5),
 * in 5a's lane world and 5b2's `acrossWorld` on the test chain
 * (helpers/asset-payments-chain.ts): B's and C's nodes take the book.
 *
 * - F1: the lane F in, B's out to C: C's commitment mined, the out stood in
 *   timed out: at 6 deep the lane's inbound is failed; the out's end
 *   'failed', onChain, told (then the lane's own incoming end, off the
 *   chain); the row retired; no history row.
 * - F2: C pays through B over ch1 toward ch2, D holding: B's commitment of
 *   ch2 mined, the out stood in timed out: B fails C's inbound in ch1 at 6
 *   deep, before its E - 19; ch1 stays open (no exit at its E - 18).
 * - F3 (6): the same with the out on no output of B's confirmed commitment
 *   (D's commitment and revocation dropped): failed back at 6.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { preimageOf, withPaymentsSwitch } from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { profileForwardWorld } from './helpers/asset-payments-forward';
import {
	OUT_CARRIER,
	acrossWorld
} from './helpers/asset-payments-forward-across';
import {
	PERMISSIVE,
	exitTx,
	onChainWorld,
	outputOfValue,
	standIn
} from './helpers/asset-payments-chain';

const COMMITMENT_SIGNED = 132;
const REVOKE_AND_ACK = 133;

/** The ends B's host took, as "<leg> <outcome> onChain=<b>". */
const endsOf = (ends: Record<string, unknown>[]): string[] =>
	ends.map(
		(e) => `${String(e.leg)} ${String(e.outcome)} onChain=${String(e.onChain)}`
	);
const exited = (
	store: {
		loadFinalDaemonOpening(id: string): { exitToBroadcast?: Buffer } | null;
	},
	id: string
): boolean => !!store.loadFinalDaemonOpening(id)?.exitToBroadcast;

describe('Routed asset payments: a forward out over the private splice profile ends on the chain (#2187 Step 6a, section 13 with v1.1, F1 to F3)', function () {
	this.timeout(90000);
	withAssetOpens();
	const s = scratch('asset-payments-chain-forward-');
	let close: (() => void) | undefined;
	afterEach(() => {
		close?.();
		close = undefined;
		s.release();
	});

	it("F1. the lane in, B's out to C: C's commitment mined, the out stood in timed out: at 6 deep the lane's inbound is failed; the out's end failed, onChain, told; the row retired; no history row", async () => {
		await withPaymentsSwitch(async () => {
			const { w, book } = await onChainWorld((beforeRestore) =>
				profileForwardWorld(s, { generation: 5, beforeRestore })
			);
			close = (): void => w.close();
			const inv = w.invoice({ hold: true });
			w.lane.add({
				scid: w.alias(),
				hash: inv.paymentHash,
				secret: inv.paymentSecret
			});
			await w.settle();
			const E = w.B.manager.assetPaymentsOffered(w.p.channelId)!.htlcs[0]
				.cltvExpiry;
			const parent = exitTx(w.C.store, w.p.id);
			await book.mine(parent);
			await book.advanceTo(E);
			const h = await book.mine(
				standIn(parent, outputOfValue(parent, 1000)),
				PERMISSIVE
			);
			await book.advanceTo(h + 5);
			expect(w.lane.failed).to.deep.equal([]);
			await book.advanceTo(h + 6);
			expect(w.lane.failed.map((f) => f.split(' ')[0])).to.deep.equal(['0']);
			// The lane's own end follows: a plain final inbound, off the chain.
			expect(endsOf(w.ends)).to.deep.equal([
				'outgoing failed onChain=true',
				'incoming failed onChain=false'
			]);
			expect(w.rows()).to.deep.equal([]);
			expect(w.history()).to.deep.equal([]);
		});
	});

	it("F2. B's commitment of ch2 mined, the out stood in timed out: B fails C's inbound in ch1 at 6 deep, before its E - 19; no exit of ch1 at its E - 18", async () => {
		await withPaymentsSwitch(async () => {
			const { w, book } = await onChainWorld((beforeRestore) =>
				acrossWorld(s, { generation: 5, beforeRestore })
			);
			close = (): void => w.close();
			const add = w.cAdd({ scid: w.second.alias(), preimage: preimageOf(201) });
			expect(add.ok).to.equal(true);
			await w.settle();
			const parent = exitTx(w.B.store, w.second.id);
			await book.mine(parent);
			await book.advanceTo(add.outgoingCltv);
			const h = await book.mine(
				standIn(parent, outputOfValue(parent, Number(OUT_CARRIER / 1000n))),
				PERMISSIVE
			);
			await book.advanceTo(h + 5);
			expect(w.cFailed).to.deep.equal([]);
			await book.advanceTo(h + 6);
			expect(h + 6).to.be.lessThan(add.cltv - 19);
			expect(w.cFailed.map((f) => f.split(' ')[0])).to.deep.equal([
				String(add.id)
			]);
			await book.advanceTo(add.cltv - 18);
			expect([
				exited(w.B.store, w.p.id),
				exited(w.C.store, w.p.id)
			]).to.deep.equal([false, false]);
		});
	});

	it("F3 (6). the out on no output of B's confirmed commitment, D's commitment and revocation dropped: C's inbound failed back at 6 deep", async () => {
		await withPaymentsSwitch(async () => {
			const { w, book } = await onChainWorld((beforeRestore) =>
				acrossWorld(s, { generation: 6, beforeRestore })
			);
			close = (): void => w.close();
			w.second.p.link.drop(
				(m) =>
					m.from === 1 &&
					(m.type === COMMITMENT_SIGNED || m.type === REVOKE_AND_ACK)
			);
			const add = w.cAdd({ scid: w.second.alias(), preimage: preimageOf(202) });
			expect(add.ok).to.equal(true);
			await w.settle();
			const parent = exitTx(w.B.store, w.second.id);
			expect(
				parent.outs.some((o) => o.value === Number(OUT_CARRIER / 1000n)),
				'the out has no output'
			).to.equal(false);
			const h = await book.mine(parent);
			await book.advanceTo(h + 5);
			expect(w.cFailed).to.deep.equal([]);
			await book.advanceTo(h + 6);
			expect(w.cFailed.map((f) => f.split(' ')[0])).to.deep.equal([
				String(add.id)
			]);
		});
	});
});
