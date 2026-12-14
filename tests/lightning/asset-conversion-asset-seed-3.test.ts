/**
 * #2151 Step 5c2b2, contract section 4 with amendment v1.1 item 8: the
 * first round after the record over a pending seed splice, the seed
 * member second by outpoint (each order has its own file).
 *
 * - M5 (P3, N = 0), the seed member second: with a seed splice pending, a
 *   payment's rounds sign both outputs, the record's funding and the
 *   child, and after the adoption the child alone. The sources are sorted
 *   by outpoint, and the record's funding txid and the child's change with
 *   every fixture, so the case loops fresh fixtures until its order is
 *   seen (v1.1 item 8).
 */
import { scratch } from './helpers/channel-type-pairs';
import { STUB_COIN } from './helpers/conversion-managers';
import { firstRoundInOrder } from './helpers/conversion-lock';

describe('Asset splices at an asset record seed 3 (#2151 Step 5c2b2, section 4: the seed member second)', function () {
	this.timeout(180000);
	const s = scratch('conversion-asset-seed-3-');
	after((): void => s.release());
	afterEach((): void => {
		STUB_COIN.salt = '';
	});

	it("M5 (P3, N = 0), the seed member second by outpoint. with a seed splice pending, a payment's rounds sign the record's funding and the child; after the adoption, the child alone (fresh fixtures until the order is seen)", async (): Promise<void> => {
		await firstRoundInOrder(s, 'second', 'M5 second');
	});
});
