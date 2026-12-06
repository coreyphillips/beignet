/**
 * #2187 Step 5b2, contract section 11 with v1.1: a stop of B with a
 * forward from C over ch1 toward ch2, a second channel of the private
 * splice profile to D, fulfilled by D while B stops
 * (helpers/asset-payments-forward-across.ts). In its own file for the
 * time of asset-payments-forward-across-restart.test.ts.
 *
 * - R3: D fulfils while every commit of B from the first payment_preimage
 *   on is refused: no preimage on disk, C's fulfil not admitted; lifted, a
 *   crash: the owed pass reads the preimage from ch2's round, commits it
 *   and admits C's fulfil; C fulfilled once, never failed, one history row.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { preimageOf, withPaymentsSwitch } from './helpers/asset-payments-round';
import { receivedOf } from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { stopProfileB } from './helpers/asset-payments-forward';
import { acrossWorld, hex8 } from './helpers/asset-payments-forward-across';

const hex = (b: Buffer): string => b.toString('hex');

describe('Routed asset payments: forwards between two channels of the private splice profile, a stop at the preimage (#2187 Step 5b2, section 11 with v1.1, R3)', function () {
	this.timeout(120000);
	withAssetOpens();
	const s = scratch('asset-payments-forward-across-restart-2-');
	afterEach(() => s.release());

	it("R3. D fulfils while every commit of B from the first payment_preimage on is refused: no preimage on disk, C's fulfil not admitted; lifted, a crash: the owed pass reads the preimage from ch2's round, commits it and admits C's fulfil; C fulfilled once, never failed, one history row", async () => {
		await withPaymentsSwitch(async () => {
			const w = await acrossWorld(s, { generation: 5 });
			const preimage = preimageOf(93);
			const k = w.second.nextId();
			const add = w.cAdd({ scid: w.second.alias(), preimage });
			await w.settle();
			expect(receivedOf(w.second.D, w.second.channelId, k)).to.not.equal(
				undefined
			);
			const stop = stopProfileB(w, {
				commit: (types) => types.includes('payment_preimage')
			});
			expect(w.second.fulfil(k, preimage).ok).to.equal(true);
			await w.settle();
			expect(stop.dead.value).to.equal(true);
			expect(w.B.store.loadPreimage(hex(add.hash))).to.equal(null);
			expect(w.cFulfilled).to.deep.equal([]);
			stop.lift();
			await w.crash();
			await w.settle();
			expect(w.cFulfilled).to.deep.equal([`${add.id} ${hex8(preimage)}`]);
			expect(w.cFailed).to.deep.equal([]);
			expect(w.B.store.loadPreimage(hex(add.hash))?.equals(preimage)).to.equal(
				true
			);
			expect(w.links()).to.deep.equal([]);
			expect(w.history().length).to.equal(1);
			w.close();
		});
	});
});
