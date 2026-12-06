/**
 * #2187 Step 5b2, the mutation pins of forwards between two channels of
 * the private splice profile (helpers/asset-payments-forward-across.ts).
 *
 * - N1 (section 4): E2's flow with the host's hook throwing: the close
 *   pass ends the out (its end owed, refused) and then the inbound in one
 *   pass; the inbound's put keeps the out's end owed, so once the hook
 *   returns the host hears each end once.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { preimageOf, withPaymentsSwitch } from './helpers/asset-payments-round';
import { receivedOf } from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	acrossWorld,
	endsText,
	hex8,
	type IAcrossWorld
} from './helpers/asset-payments-forward-across';

const infoOf = (w: IAcrossWorld, id: Buffer): Record<string, unknown> =>
	w.B.node.getAuxiliaryChannelInfo(id) as unknown as Record<string, unknown>;

describe('Routed asset payments: forwards between two channels of the private splice profile, mutation pins (#2187 Step 5b2, N1)', function () {
	this.timeout(120000);
	withAssetOpens();
	const s = scratch('asset-payments-forward-across-pins-');
	afterEach(() => s.release());

	it("N1 (section 4). E2's flow with the hook throwing: the close pass ends both legs in one pass and keeps both ends owed (one on each channel); lifted, the host hears each once and the row goes", async () => {
		await withPaymentsSwitch(async () => {
			const w = await acrossWorld(s, { generation: 5 });
			const ch1 = w.p.channelId;
			const ch2 = w.second.channelId;
			const preimage = preimageOf(111);
			const k = w.second.nextId();
			w.cAdd({ scid: w.second.alias(), preimage });
			await w.settle();
			expect(receivedOf(w.second.D, ch2, k)).to.not.equal(undefined);
			// The first row write that carries the out's fulfilled end throws.
			const store = w.B.store as unknown as Record<
				string,
				(...a: unknown[]) => unknown
			>;
			const save = store.saveMetadata.bind(w.B.store);
			let thrown = 0;
			store.saveMetadata = (
				key: unknown,
				value: unknown,
				...a: unknown[]
			): unknown => {
				if (
					thrown === 0 &&
					String(key).startsWith('asset_forward:row:') &&
					(JSON.parse(String(value)) as { out?: { ended?: string } }).out
						?.ended === 'fulfilled'
				) {
					thrown++;
					throw new Error('store busy');
				}
				return save(key, value, ...a);
			};
			w.endsDown.value = true;
			expect(w.second.fulfil(k, preimage).ok).to.equal(true);
			await w.settle();
			expect(thrown).to.equal(1);
			expect(w.cFulfilled.length).to.equal(1);
			// The close pass ends both legs, each end refused and kept.
			await w.block();
			expect(w.ends).to.deep.equal([]);
			expect(infoOf(w, ch1).undeliveredForwardLegEnds).to.equal(1);
			expect(infoOf(w, ch2).undeliveredForwardLegEnds).to.equal(1);
			w.endsDown.value = false;
			await w.block();
			expect(endsText(w).sort()).to.deep.equal([
				`incoming fulfilled ${hex8(ch1)}`,
				`outgoing fulfilled ${hex8(ch2)}`
			]);
			expect(w.rows()).to.deep.equal([]);
			delete store.saveMetadata;
			w.close();
		});
	});
});
