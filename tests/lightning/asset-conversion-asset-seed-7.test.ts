/**
 * #2151 Step 5c2b2, contract sections 3 and 4 with amendments v1.1 items 3
 * and 8 and v1.2 item 3: a second splice at an asset record's seed of N =
 * 2, over the adopted seed child (M10). Each N has its own file (the
 * recheck's RN-3).
 *
 * - M10 (P3, N = 2): a first splice at the seed adopts; a second splice at
 *   the seed over child 1 funds, its parent's HTLC signatures answered
 *   from child 1's frame (the parent is no seed member); a payment while it is pending
 *   signs child 1 and candidate 2, both non-seed sources; it locks and
 *   adopts; a payment signs child 2 alone.
 */
import { scratch } from './helpers/channel-type-pairs';
import { STUB_COIN } from './helpers/conversion-managers';
import { secondSpliceAtSeed, seedRun } from './helpers/conversion-lock';

describe('Asset splices at an asset record seed 7 (#2151 Step 5c2b2, sections 3 and 4: a second seed splice at N = 2)', function () {
	this.timeout(180000);
	const s = scratch('conversion-asset-seed-7-');
	after((): void => s.release());
	afterEach((): void => {
		STUB_COIN.salt = '';
	});

	it('M10 (P3, N = 2). a first splice at the seed adopts; a second splice at the seed over child 1 funds; a payment while it is pending signs child 1 and candidate 2; it locks and adopts; a payment signs child 2 alone', async (): Promise<void> => {
		await secondSpliceAtSeed(
			await seedRun(s, 'P3', 'M10 N = 2', 2),
			2,
			'M10 N = 2'
		);
	});
});
