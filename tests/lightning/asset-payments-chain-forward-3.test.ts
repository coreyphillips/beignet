/**
 * #2187 Step 6a, contract section 13 with v1.1: a forward across the
 * private splice profile (5b2's `acrossWorld`) whose inbound settles on a
 * closing channel, and whose out the peer fulfilled in a round B never
 * acknowledged, on the test chain (helpers/asset-payments-chain.ts).
 *
 * - F5 (sections 1 and 6): D holds the out; B exits ch2 at the out's E + 6
 *   and ch1 at the inbound's E - 18 (X7's world); D then claims the out
 *   with the preimage on the chain: B's fulfil of C's HTLC is admitted
 *   after ch1's exit, the link deleted, one history row; B's claim on its
 *   ch1 commitment takes that fulfil; the incoming end 'fulfilled',
 *   onChain, since #2187 Step 6b (5.5) at B's claim of the inbound 6 deep
 *   (ch1 mined and the claim stood in); the row retired.
 * - F6 (v1.1 MUST-1 and MUST-2): D fulfils the out in D's round, D's
 *   revoke_and_ack to B dropped; D's commitment of that round, with no
 *   output of it, mined: B settles C's inbound in ch1, the out's end
 *   'fulfilled', onChain, one history row.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';

import { scratch } from './helpers/channel-type-pairs';
import { preimageOf, withPaymentsSwitch } from './helpers/asset-payments-round';
import { changeText, outboxOf } from './helpers/asset-payments-outbox';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	OUT_CARRIER,
	acrossWorld
} from './helpers/asset-payments-forward-across';
import {
	PERMISSIVE,
	claimsOfNode,
	exitTx,
	onChainWorld,
	outputOfValue,
	standIn
} from './helpers/asset-payments-chain';

const REVOKE_AND_ACK = 133;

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

describe('Routed asset payments: a forward across the private splice profile settled on the chain (#2187 Step 6a, section 13 with v1.1, F5, F6)', function () {
	this.timeout(90000);
	withAssetOpens();
	const s = scratch('asset-payments-chain-forward-3-');
	let close: (() => void) | undefined;
	afterEach(() => {
		close?.();
		close = undefined;
		s.release();
	});

	it("F5. ch2 and then ch1 exit, D claims the out with the preimage: B's fulfil of C's HTLC is admitted after the exit, the link deleted, one history row; B's ch1 claim takes it; the incoming end fulfilled, onChain; the row retired", async () => {
		await withPaymentsSwitch(async () => {
			const { w, book } = await onChainWorld((beforeRestore) =>
				acrossWorld(s, { generation: 5, beforeRestore })
			);
			close = (): void => w.close();
			const preimage = preimageOf(205);
			const add = w.cAdd({ scid: w.second.alias(), preimage });
			expect(add.ok).to.equal(true);
			await w.settle();
			await book.advanceTo(add.outgoingCltv + 6);
			expect(exited(w.B.store, w.second.id), 'ch2 exits').to.equal(true);
			const ch2 = exitTx(w.B.store, w.second.id);
			await book.mine(ch2);
			await book.advanceTo(add.cltv - 19);
			expect(exited(w.B.store, w.p.id)).to.equal(false);
			await book.advanceTo(add.cltv - 18);
			expect(exited(w.B.store, w.p.id), 'ch1 exits').to.equal(true);
			const ch1 = exitTx(w.B.store, w.p.id);
			const h = await book.mine(
				standIn(ch2, outputOfValue(ch2, Number(OUT_CARRIER / 1000n)), {
					preimage
				}),
				PERMISSIVE
			);
			await book.advanceTo(h + 1);
			expect(
				outboxOf(w.B.store, w.p.id).entries.map((e) => changeText(e.change))
			).to.include(`fulfill ${add.id}`);
			expect(w.links()).to.deep.equal([]);
			expect(w.history()).to.have.length(1);
			// #2187 Step 6b (5.1): the received claim now carries its mark.
			const claims = claimsOfNode(w.B.node, w.p.channelId, ch1, 1).filter(
				(c) =>
					c.received === true &&
					c.tx?.ins[0].witness.some((x) => x.equals(preimage))
			);
			expect(claims).to.have.length(1);
			await book.advanceTo(h + 3);
			expect(endsOf(w.ends)).to.include('outgoing fulfilled onChain=true');
			// #2187 Step 6b (5.5): the incoming end waits for B's claim of the
			// inbound 6 deep, not this node's resolution: ch1 mined, and the
			// claim stood in with the preimage.
			expect(endsOf(w.ends)).to.not.include('incoming fulfilled onChain=true');
			// B's own chain mined its exit already: the book takes it there.
			const at = book.chains
				.get(String(w.B.side))!
				.confirmed.get(ch1.getId())!.height;
			book.confirmed.push({ tx: ch1, height: at });
			for (const chain of book.chains.values())
				if (!chain.confirmed.has(ch1.getId()))
					(
						book as unknown as {
							seedAt(c: typeof chain, t: typeof ch1, h: number): void;
						}
					).seedAt(chain, ch1, at);
			const k = await book.mine(
				standIn(ch1, outputOfValue(ch1, 1_000), { preimage }),
				PERMISSIVE
			);
			await book.advanceTo(k + 6);
			expect(endsOf(w.ends)).to.include('incoming fulfilled onChain=true');
			expect(w.rows()).to.deep.equal([]);
		});
	});

	it("F6. D fulfils the out in D's round, its revocation dropped; D's commitment of that round mined: B settles C's inbound, the out's end fulfilled, onChain, one history row", async () => {
		await withPaymentsSwitch(async () => {
			const { w, book } = await onChainWorld((beforeRestore) =>
				acrossWorld(s, { generation: 5, beforeRestore })
			);
			close = (): void => w.close();
			const preimage = preimageOf(206);
			const k = w.second.nextId();
			const add = w.cAdd({ scid: w.second.alias(), preimage });
			expect(add.ok).to.equal(true);
			await w.settle();
			w.second.p.link.drop((m) => m.from === 1 && m.type === REVOKE_AND_ACK);
			expect(w.second.fulfil(k, preimage).ok).to.equal(true);
			await w.settle();
			expect(
				w.B.manager.assetPaymentsOfferedEnd(w.second.channelId, k, add.hash)
					?.end
			).to.equal('offered');
			expect(w.cFulfilled).to.deep.equal([]);
			const parent = exitTx(w.second.p.stores[1], w.second.id);
			expect(
				parent.outs.some((o) => o.value === Number(OUT_CARRIER / 1000n)),
				'no output of the out'
			).to.equal(false);
			const h = await book.mine(parent);
			await book.advanceTo(h + 1);
			expect(w.cFulfilled.map((f) => f.split(' ')[0])).to.deep.equal([
				String(add.id)
			]);
			expect(endsOf(w.ends)).to.include('outgoing fulfilled onChain=true');
			expect(w.history()).to.have.length(1);
		});
	});
});
