/**
 * #2187 Step 5b2, contract section 11 with v1.1 (MUST-1): a forward from C
 * over ch1 through B toward ch2, a second channel of the private splice
 * profile to D (helpers/asset-payments-forward-across.ts), near C's
 * expiry. The heights are jumped (`w.jump`): a block cost B about 1.5 s
 * in this world before the opening memo kept each channel's opening (#2187
 * Before Step 6, the memo PR), and about 70 ms since.
 *
 * C's expiry is the least the bounds allow: the outgoing expiry 25 past
 * the tip (P6) and C's 40 above it.
 *
 * - T1: the owed pass stubbed; D fails while B's fail of C is refused once:
 *   jumped to 20 blocks from C's expiry, nothing; jumped to 19, the scan
 *   fails C, 4110.
 * - T2: D holds: jumped to 20, 19 and 18 blocks from C's expiry, no fail of
 *   C, no FORWARD_TIMEOUT_FORCE_CLOSE, the link and the row kept. Since
 *   #2187 Step 6a (contract section 2) the deadline arm exits ch2 at the
 *   out's expiry plus 6, so it is listed FORCE_CLOSED from 20, and ch1 at
 *   C's expiry less the claim buffer, so from 18; before 6a both were
 *   listed CHANNEL_READY at all three heights.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { preimageOf, withPaymentsSwitch } from './helpers/asset-payments-round';
import { internals, receivedOf } from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { cRowOf, refuseProfileB } from './helpers/asset-payments-forward';
import {
	acrossWorld,
	hex8,
	type IAcrossWorld
} from './helpers/asset-payments-forward-across';

const EXPIRY_TOO_SOON = 0x1000 | 14;

/** C's add over ch1 naming ch2 at the least expiry the bounds allow. */
async function shortAdd(
	w: IAcrossWorld,
	n: number
): Promise<{ id: bigint; cltv: number; k: bigint }> {
	const outgoingCltv = w.tip() + 25;
	const cltv = outgoingCltv + 40;
	const k = w.second.nextId();
	const add = w.cAdd({
		scid: w.second.alias(),
		preimage: preimageOf(n),
		outgoingCltv,
		cltv
	});
	expect(add.ok).to.equal(true);
	await w.settle();
	expect(receivedOf(w.second.D, w.second.channelId, k)?.cltvExpiry).to.equal(
		outgoingCltv
	);
	return { id: add.id, cltv, k };
}

describe('Routed asset payments: forwards between two channels of the private splice profile near the incoming expiry (#2187 Step 5b2, section 11 with v1.1, T1, T2)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-forward-across-time-');
	afterEach(() => s.release());

	it("T1 (v1.1 MUST-1). the owed pass stubbed, D fails while B's fail of C is refused once: jumped to 20 blocks from C's expiry nothing; jumped to 19 the scan fails C, 4110", async () => {
		await withPaymentsSwitch(async () => {
			const w = await acrossWorld(s, { generation: 5 });
			const { id, cltv, k } = await shortAdd(w, 101);
			(
				internals(w.B.node) as unknown as {
					settleForwardsOwedUpstream: (id: Buffer) => void;
				}
			).settleForwardsOwedUpstream = (): void => undefined;
			const refused = refuseProfileB(w, 'failHtlc');
			expect(w.second.fail(k).ok).to.equal(true);
			await w.settle();
			expect(refused.refused).to.equal(1);
			expect(w.cFailed).to.deep.equal([]);
			await w.jump(cltv - 20);
			expect(w.cFailed).to.deep.equal([]);
			expect(w.links().length).to.equal(1);
			await w.jump(cltv - 19);
			expect(w.cFailed).to.deep.equal([
				`${id} origin 0 code ${EXPIRY_TOO_SOON}`
			]);
			expect(w.links()).to.deep.equal([]);
			w.close();
		});
	});

	it("T2 (v1.1 MUST-1). D holds: jumped to 20, 19 and 18 blocks from C's expiry, no fail of C, no FORWARD_TIMEOUT_FORCE_CLOSE, ch2 exited (Step 6a) and ch1 at 18, the link and the row kept", async () => {
		await withPaymentsSwitch(async () => {
			const w = await acrossWorld(s, { generation: 5 });
			const { id, cltv, k } = await shortAdd(w, 102);
			const errors: string[] = [];
			w.B.node.on('node:error', (e: { code?: string }) =>
				errors.push(String(e.code))
			);
			// Step 6a's deadline arm: ch2 at the out's expiry plus 6 (C's
			// expiry less 34), ch1 at C's expiry less 18.
			const listed = (left: number): string[] =>
				[
					`${hex8(w.p.channelId)} ${
						left <= 18 ? 'FORCE_CLOSED' : 'CHANNEL_READY'
					}`,
					`${hex8(w.second.channelId)} FORCE_CLOSED`
				].sort();
			for (const left of [20, 19, 18]) {
				await w.jump(cltv - left);
				expect(w.cFailed, String(left)).to.deep.equal([]);
				expect(w.links(), String(left)).to.deep.equal([
					`offered-${k} <- ${hex8(w.p.channelId)}:${id}`
				]);
				expect(cRowOf(w, id), String(left)).to.not.equal(undefined);
				expect(errors, String(left)).to.not.include(
					'FORWARD_TIMEOUT_FORCE_CLOSE'
				);
				expect(
					w.B.node
						.listChannels()
						.map((c) => `${hex8(c.channelId)} ${String(c.state)}`)
						.sort(),
					String(left)
				).to.deep.equal(listed(left));
			}
			w.close();
		});
	});
});
