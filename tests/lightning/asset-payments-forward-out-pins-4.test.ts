/**
 * #2187 Step 5a: a pin the mutation checks asked for (the worker's
 * mutants-<head>.log names it), in 4a's node world.
 *
 * - N38 (section 7 with v1.1 MUST-4): one round that fulfils one of the
 *   node's HTLCs and fails another: assetPaymentsOfferedEnd reads each
 *   HTLC's own removal.
 *
 * Texts are literals.
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import {
	hashOf,
	preimageOf,
	withPaymentsSwitch
} from './helpers/asset-payments-round';
import {
	attempt,
	profileNodeWorld,
	sendProfile
} from './helpers/asset-payments-node';
import { endText, offeredEndOf } from './helpers/asset-payments-forward';

const hex8 = (b: Buffer): string => b.toString('hex').slice(0, 8);

describe('Routed asset payments: the offered end of each HTLC a round removes (#2187 Step 5a, N38)', function () {
	this.timeout(60000);
	const s = scratch('asset-payments-forward-out-pins-4-');
	afterEach(() => s.release());

	it("N38 (v1.1 MUST-4). one round fulfils the node's HTLC 0 and fails its HTLC 1: each reads its own end", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodeWorld(s, { generation: 5 });
			const ch = w.p.channelId;
			expect(attempt(() => sendProfile(w, 1))).to.equal('returned PENDING');
			expect(attempt(() => sendProfile(w, 2))).to.equal('returned PENDING');
			await w.settle();
			expect(w.peer.fulfillHtlc(ch, 0n, preimageOf(1)).ok).to.equal(true);
			expect(w.peer.failHtlc(ch, 1n, Buffer.alloc(292, 7)).ok).to.equal(true);
			await w.settle();
			await w.block();
			expect(endText(offeredEndOf(w.manager, ch, 0n, hashOf(1)))).to.equal(
				`fulfilled ${hex8(preimageOf(1))}`
			);
			expect(endText(offeredEndOf(w.manager, ch, 1n, hashOf(2)))).to.equal(
				'failed'
			);
			w.close();
		});
	});
});
