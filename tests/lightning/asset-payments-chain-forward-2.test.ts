/**
 * #2187 Step 6a, contract section 13 with v1.1: a forward between two
 * channels of the private splice profile (5b2's `acrossWorld`): C pays
 * through B over ch1 toward ch2, a channel from B to D.
 *
 * - X7 (profileExitDue): P1's out held by D: B's exit of ch1 at P1's
 *   inbound's E - 18; P2's out failed and its inbound's fail admitted
 *   instead: no exit of ch1 at P2's inbound's E - 18.
 * - F4 (on the test chain): D's commitment of ch2 mined and the out
 *   claimed with the preimage (a stand-in): B settles C in ch1; the out's
 *   end 'fulfilled', onChain; one history row; the row retired (v1.1
 *   MUST-2: the end before the settle).
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { preimageOf, withPaymentsSwitch } from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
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

const exited = (
	store: {
		loadFinalDaemonOpening(id: string): { exitToBroadcast?: Buffer } | null;
	},
	id: string
): boolean => !!store.loadFinalDaemonOpening(id)?.exitToBroadcast;
const endsOf = (ends: Record<string, unknown>[]): string[] =>
	ends.map(
		(e) => `${String(e.leg)} ${String(e.outcome)} onChain=${String(e.onChain)}`
	);

describe('Routed asset payments: chain exits and claims of a forward across the private splice profile (#2187 Step 6a, section 13 with v1.1, X7, F4)', function () {
	this.timeout(90000);
	withAssetOpens();
	const s = scratch('asset-payments-chain-forward-2-');
	let close: (() => void) | undefined;
	afterEach(() => {
		close?.();
		close = undefined;
		s.release();
	});

	it("X7. P1's out held by D: B exits ch1 at its inbound's E - 18; P2's out failed and its inbound failed back: no exit of ch1 at P2's E - 18", async () => {
		await withPaymentsSwitch(async () => {
			const w = await acrossWorld(s, { generation: 5 });
			close = (): void => w.close();
			const T = w.tip();
			const k2 = w.second.nextId();
			const p2 = w.cAdd({
				scid: w.second.alias(),
				preimage: preimageOf(102),
				outgoingCltv: T + 100
			});
			expect(p2.ok).to.equal(true);
			await w.settle();
			expect(w.second.fail(k2).ok).to.equal(true);
			await w.settle();
			expect(w.cFailed.map((f) => f.split(' ')[0])).to.deep.equal([
				String(p2.id)
			]);
			const p1 = w.cAdd({
				scid: w.second.alias(),
				preimage: preimageOf(101),
				outgoingCltv: T + 144
			});
			expect(p1.ok).to.equal(true);
			await w.settle();
			await w.jump(p2.cltv - 18);
			expect(exited(w.B.store, w.p.id)).to.equal(false);
			await w.jump(p1.cltv - 19);
			expect(exited(w.B.store, w.p.id)).to.equal(false);
			await w.jump(p1.cltv - 18);
			expect(exited(w.B.store, w.p.id)).to.equal(true);
			expect(exited(w.C.store, w.p.id)).to.equal(false);
		});
	});

	it("F4. D's commitment of ch2 mined, the out claimed with the preimage: B settles C in ch1; the out's end fulfilled, onChain; one history row; the row retired", async () => {
		await withPaymentsSwitch(async () => {
			const { w, book } = await onChainWorld((beforeRestore) =>
				acrossWorld(s, { generation: 5, beforeRestore })
			);
			close = (): void => w.close();
			const add = w.cAdd({ scid: w.second.alias(), preimage: preimageOf(204) });
			expect(add.ok).to.equal(true);
			await w.settle();
			const parent = exitTx(w.second.p.stores[1], w.second.id);
			await book.mine(parent);
			const h = await book.mine(
				standIn(parent, outputOfValue(parent, Number(OUT_CARRIER / 1000n)), {
					preimage: preimageOf(204)
				}),
				PERMISSIVE
			);
			await book.advanceTo(h + 1);
			expect(w.cFulfilled.map((f) => f.split(' ')[0])).to.deep.equal([
				String(add.id)
			]);
			expect(endsOf(w.ends)).to.include('outgoing fulfilled onChain=true');
			expect(w.history()).to.have.length(1);
			expect(w.links()).to.deep.equal([]);
			await book.advanceTo(h + 3);
			expect(w.rows()).to.deep.equal([]);
		});
	});
});
