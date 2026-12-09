/**
 * #2187 Step 6c1, contract section 10 with v1.1 (MUST-5, SHOULD-6): the
 * coin size against the sponsored spends at generation 6, on the test
 * chain (helpers/asset-payments-held.ts). Carriers are 1,000 sat; the
 * watcher's rate is its default 10 sat/vB.
 *
 * - F2 at generation 6: each sponsored spend measured with a coin and
 *   its change (the five claims and the second-level spend); the largest
 *   S and the child of the change alone K: S and ceil(0.75 (S + K + 99))
 *   at most `ASSET_SPONSOR_COIN_VBYTES`, a multiple of 10.
 *
 * Mutants are listed in the worker's mutants log (the worker's
 * mutants-<head>.log names each).
 */
import { scratch } from './helpers/channel-type-pairs';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	checkSizes,
	measureSponsored
} from './helpers/asset-payments-held';

describe('Routed asset payments: the sponsor coin size (#2187 Step 6c1, section 10 with v1.1, F2 at 6)', function () {
	this.timeout(120000);
	withAssetOpens();
	const s = scratch('asset-payments-sponsor-sizes-2-');
	afterEach(() => {
		s.release();
	});

	it('F2 (generation 6). each sponsored spend with a coin and change fits the coin size, and so does its first raise', async () => {
		checkSizes(await measureSponsored(s, 6));
	});
});
