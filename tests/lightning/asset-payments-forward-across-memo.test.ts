/**
 * #2187 Before Step 6, the memo PR (contract section 7 with v1.1): O8, 5b2's
 * world (helpers/asset-payments-forward-across.ts) at generation 5 with the
 * switch on: B holds two asset openings of the private splice profile, and
 * C's forward over ch1 toward ch2 is held by D. B's blocks read both
 * openings many times; with each channel's opening kept, they check none in
 * full (helpers/final-opening-memo.ts counts B's store only).
 *
 * - O8 (red at the base): after one block, 3 blocks make 0 full checks at B,
 *   with T2's results: C failed nothing, the link kept, both channels listed
 *   CHANNEL_READY.
 *
 * Mutants are listed in the worker's mutants log (the worker's
 * mutants-<head>.log names each).
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { scratch } from './helpers/channel-type-pairs';
import { preimageOf, withPaymentsSwitch } from './helpers/asset-payments-round';
import { receivedOf } from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { acrossWorld, hex8 } from './helpers/asset-payments-forward-across';
import { fullChecks } from './helpers/final-opening-memo';

describe("Routed asset payments: a forwarder's blocks over two channels of the private splice profile check neither opening in full (#2187 Before Step 6, the memo PR, section 7 with v1.1: O8)", function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-forward-across-memo-');
	afterEach(() => {
		sinon.restore();
		s.release();
	});

	it("O8 (red at base). C's forward held by D: after one block, 3 blocks make 0 full checks at B, with T2's results (C failed nothing, the link, both channels CHANNEL_READY)", async () => {
		await withPaymentsSwitch(async () => {
			const w = await acrossWorld(s, { generation: 5 });
			const tip = w.tip();
			const k = w.second.nextId();
			const add = w.cAdd({
				scid: w.second.alias(),
				preimage: preimageOf(64),
				outgoingCltv: tip + 25,
				cltv: tip + 65
			});
			expect(add.ok, "C's add").to.equal(true);
			await w.settle();
			expect(
				receivedOf(w.second.D, w.second.channelId, k),
				'D holds the add'
			).to.not.equal(undefined);
			await w.block();
			const counter = fullChecks(w.B.store);
			for (let b = 0; b < 3; b++) await w.block();
			const counts = counter.take();
			expect(w.cFailed, 'C failed nothing').to.deep.equal([]);
			expect(w.links(), 'the link').to.deep.equal([
				`offered-${k} <- ${hex8(w.p.channelId)}:${add.id}`
			]);
			expect(
				w.B.node
					.listChannels()
					.map((c): string => `${hex8(c.channelId)} ${String(c.state)}`)
					.sort(),
				'both channels'
			).to.deep.equal(
				[
					`${hex8(w.p.channelId)} CHANNEL_READY`,
					`${hex8(w.second.channelId)} CHANNEL_READY`
				].sort()
			);
			expect(counts.reads, "B's opening reads in 3 blocks").to.be.greaterThan(
				0
			);
			expect(counts.checks, "B's full checks in 3 blocks").to.equal(0);
			w.close();
		});
	});
});
