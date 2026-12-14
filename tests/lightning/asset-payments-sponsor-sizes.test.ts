/**
 * #2187 Step 6c1, contract section 10 with v1.1 (MUST-5, SHOULD-6): the
 * coin size against the sponsored spends at generation 5, on the test
 * chain (helpers/asset-payments-held.ts). Carriers are 1,000 sat; the
 * watcher's rate is its default 10 sat/vB.
 *
 * - F2 at generation 5: each sponsored spend measured with a coin and
 *   its change (the five claims and the second-level spend); the largest
 *   S and the child of the change alone K: S and ceil(0.75 (S + K + 99))
 *   at most `ASSET_SPONSOR_COIN_VBYTES`, a multiple of 10.
 * - F5: R's claim at 10 sat/vB on a coin of exactly the size: its first
 *   raise (child 0 at h + 6) takes the change and a second coin of the
 *   size, its output not dust.
 *
 * Mutants are listed in the worker's mutants log (the worker's
 * mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { children, stall, stalledClaim } from './helpers/asset-payments-raise';
import {
	checkSizes,
	claimsExport,
	heldWorld,
	measureSponsored,
	type IHeldWorld
} from './helpers/asset-payments-held';

describe('Routed asset payments: the sponsor coin size (#2187 Step 6c1, section 10 with v1.1, F2 at 5, F5)', function () {
	this.timeout(120000);
	withAssetOpens();
	const s = scratch('asset-payments-sponsor-sizes-');
	let c: IHeldWorld | undefined;
	afterEach(() => {
		c?.close();
		c = undefined;
		s.release();
	});

	it('F2 (generation 5). each sponsored spend with a coin and change fits the coin size, and so does its first raise', async () => {
		checkSizes(await measureSponsored(s, 5));
	});

	it('F5. a claim on a coin of exactly the size: its first raise takes the change and a second coin of the size, its output not dust', async () => {
		const coin = claimsExport<(rate: number) => number>(
			'assetSponsorCoinSatoshis'
		)(10);
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, { generation: 5, coins: { R: [coin, coin] } });
			const R = c.R;
			const { claim, h } = await stalledClaim(c);
			expect([claim.ins.length, claim.outs.length]).to.deep.equal([2, 2]);
			await stall(c, h + 6, { skip: true });
			const [k0] = children(c, R, claim);
			expect(k0, 'child 0').to.not.equal(undefined);
			expect(k0.ins.length).to.equal(2);
			expect(k0.outs[0].value).to.be.at.least(294);
		});
	});
});
