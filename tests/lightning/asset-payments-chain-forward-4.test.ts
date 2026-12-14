/**
 * #2187 Step 6b, contract section 12 with v1.1: a forward's inbound of the
 * private splice profile ends exactly on the chain (sections 5.4 and 5.5),
 * and its claim reads the out's undelivered fulfil (section 7, NOTE-5), on
 * the test chain (helpers/asset-payments-chain.ts). C pays through B: in
 * over the profile channel ch1, out over G (5a's `profileForwardWorld`),
 * or over the profile channel ch2 (5b2's `acrossWorld`).
 *
 * - F1: C's commitment of ch1 mined, the out fulfilled: the row's incoming
 *   end waits (no end by decision); B's claim of the inbound stood in with
 *   the preimage, 6 deep: incoming fulfilled, onChain, told once; the row
 *   retired.
 * - F2: F1 with the payer's timeout stood in, 6 deep: incoming failed,
 *   onChain; B's host outcome carries preimageRevealed.
 * - F3 (NOTE-5): the out over ch2 fulfilled and its fulfil undelivered
 *   (B's payment layer throws): B's claim of the inbound on its ch1
 *   commitment carries that preimage.
 * - N7 (v1.1 MUST-3): B fulfils C's HTLC in a round whose revocation C
 *   withholds; C's commitment of that round mined: the inbound row ends
 *   fulfilled, onChain, at 6 deep.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { preimageOf, withPaymentsSwitch } from './helpers/asset-payments-round';
import { internals } from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { profileForwardWorld } from './helpers/asset-payments-forward';
import { acrossWorld } from './helpers/asset-payments-forward-across';
import {
	PERMISSIVE,
	claimsOfNode,
	exitTx,
	onChainWorld,
	outputOfValue,
	standIn
} from './helpers/asset-payments-chain';
import { outcomeText } from './helpers/asset-payments-sponsor';

const REVOKE_AND_ACK = 133;
/** C's HTLC's default carrier, in sat. */
const IN_CARRIER = 1_000;

const endsOf = (ends: Record<string, unknown>[]): string[] =>
	ends.map(
		(e) => `${String(e.leg)} ${String(e.outcome)} onChain=${String(e.onChain)}`
	);
const incoming = (ends: Record<string, unknown>[]): string[] =>
	endsOf(ends).filter((e) => e.startsWith('incoming'));

describe("Routed asset payments: a forward's inbound of the private splice profile ends exactly on the chain (#2187 Step 6b, section 12 with v1.1, F1, F2, F3, N7)", function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-chain-forward-4-');
	let close: (() => void) | undefined;
	afterEach(() => {
		close?.();
		close = undefined;
		s.release();
	});

	for (const form of ['fulfilled', 'timed out'] as const)
		it(`${
			form === 'fulfilled' ? 'F1' : 'F2'
		}. C's commitment of ch1 mined, the out fulfilled: the incoming end waits; ${
			form === 'fulfilled'
				? "B's claim stood in with the preimage, 6 deep: incoming fulfilled, onChain, once; the row retired"
				: "the payer's timeout stood in, 6 deep: incoming failed, onChain; B's host outcome carries preimageRevealed"
		}`, async () => {
			await withPaymentsSwitch(async () => {
				const { w, book } = await onChainWorld((beforeRestore) =>
					profileForwardWorld(s, {
						generation: 5,
						outLane: true,
						beforeRestore
					})
				);
				close = (): void => w.close();
				const preimage = preimageOf(form === 'fulfilled' ? 211 : 212);
				const out = w.outLane.next;
				const add = w.cAdd({ scid: w.outLane.alias, preimage });
				await w.settle();
				expect(w.outLane.offered.has(out)).to.equal(true);
				const parent = exitTx(w.C.store, w.p.id);
				const m = await book.mine(parent);
				w.outLane.fulfil(out, preimage);
				await w.settle();
				await book.advanceTo(m + 1);
				expect(incoming(w.ends)).to.deep.equal([]);
				if (form === 'timed out') await book.advanceTo(add.cltv);
				const h = await book.mine(
					standIn(parent, outputOfValue(parent, IN_CARRIER), {
						...(form === 'fulfilled' && { preimage })
					}),
					PERMISSIVE
				);
				await book.advanceTo(h + 5);
				expect(incoming(w.ends)).to.deep.equal([]);
				await book.advanceTo(h + 6);
				await book.advanceTo(h + 7);
				expect(incoming(w.ends)).to.deep.equal([
					`incoming ${
						form === 'fulfilled' ? 'fulfilled' : 'failed'
					} onChain=true`
				]);
				if (form === 'fulfilled') expect(w.rows()).to.deep.equal([]);
				else
					expect(
						w.pair.outcomes[w.B.side]
							.filter((x) => x.direction === 'RECEIVED')
							.map((x) => outcomeText(x))
							.slice(-1)
					).to.deep.equal([`RECEIVED failed ${add.id} revealed=true`]);
			});
		});

	it("F3 (NOTE-5). the out over ch2 fulfilled, its fulfil undelivered: B's claim of the inbound carries that preimage", async () => {
		await withPaymentsSwitch(async () => {
			const { w } = await onChainWorld((beforeRestore) =>
				acrossWorld(s, { generation: 5, beforeRestore })
			);
			close = (): void => w.close();
			const preimage = preimageOf(213);
			const k = w.second.nextId();
			const add = w.cAdd({ scid: w.second.alias(), preimage });
			expect(add.ok).to.equal(true);
			await w.settle();
			const node = internals(w.B.node) as unknown as Record<string, unknown>;
			node.handleHtlcFulfilled = (): never => {
				throw new Error('consumer down');
			};
			expect(w.second.fulfil(k, preimage).ok).to.equal(true);
			await w.settle();
			expect(
				w.B.manager.assetPaymentsOfferedEnd(w.second.channelId, k, add.hash)
					?.end
			).to.equal('fulfil-undelivered');
			const ch1 = exitTx(w.B.store, w.p.id);
			const claims = claimsOfNode(w.B.node, w.p.channelId, ch1, 1).filter(
				(c) => c.tx?.ins[0].witness.some((x) => x.equals(preimage))
			);
			expect(claims).to.have.length(1);
		});
	});

	it("N7 (v1.1 MUST-3). B fulfils C's HTLC in a round whose revocation C withholds; C's commitment of that round mined: the inbound ends fulfilled, onChain, at 6 deep", async () => {
		await withPaymentsSwitch(async () => {
			const { w, book } = await onChainWorld((beforeRestore) =>
				profileForwardWorld(s, { generation: 5, outLane: true, beforeRestore })
			);
			close = (): void => w.close();
			const preimage = preimageOf(214);
			const out = w.outLane.next;
			w.cAdd({ scid: w.outLane.alias, preimage });
			await w.settle();
			const C = w.C.side;
			w.p.link.drop((m) => m.from === C && m.type === REVOKE_AND_ACK);
			w.outLane.fulfil(out, preimage);
			await w.settle();
			const parent = exitTx(w.C.store, w.p.id);
			expect(
				parent.outs.some((o) => o.value === IN_CARRIER),
				'no HTLC output'
			).to.equal(false);
			const h = await book.mine(parent);
			await book.advanceTo(h + 5);
			expect(incoming(w.ends)).to.deep.equal([]);
			await book.advanceTo(h + 6);
			await book.advanceTo(h + 7);
			expect(incoming(w.ends)).to.deep.equal([
				'incoming fulfilled onChain=true'
			]);
		});
	});
});
