/**
 * What the daemon says of an asset channel that has closed with payments under
 * way, block by block (#2439). The lines are read as in
 * `closed-final-channel.test.ts`; `*` is an output with units, whose sats count
 * until the wallet host has them.
 */
import { expect } from 'chai';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import {
	assetClose,
	type IAssetClose,
	type IAssetPayment
} from './helpers/closed-asset';
import { Trail } from './helpers/closed-channel';
import { conversionInit } from './helpers/conversion-managers';
import { idle, named } from './helpers/final-exit-world';

interface IEnd extends IAssetClose {
	name: string;
	/** Each change from the close on. */
	trail: string[];
	/** The same from the first reorganisation on. */
	undone?: string[];
}

/** One that the peer can still take, one that this side has settled, one of unknown preimage, and one in bitcoin alone. */
const ASSET_PAYMENTS: IAssetPayment[] = [
	{ n: 0, sat: 12_000, units: 3n, expiry: 230 },
	{ n: 1, received: true, sat: 9_000, units: 1n, expiry: 240 },
	{ n: 2, received: true, held: true, sat: 7_000, units: 2n, expiry: 250 },
	{ n: 3, sat: 5_000, units: 0n, expiry: 235 }
];
/** The payer of the one of unknown preimage takes it back. */
const PAID: Pick<IAssetClose, 'payments' | 'refund'> = {
	payments: ASSET_PAYMENTS,
	refund: [250, 7_000]
};

const ENDS: IEnd[] = [
	{
		name: 'this side with payments under way',
		...PAID,
		act: (w) => w.forceClose(),
		trail: [
			'200 FORCE_CLOSED | U 24000 C 79517 O -3637 | local user asset seen pending | balance* 70517 block, sent 5000 open block, received* 7000 open block until 250, received* 9000 block until 240, sent* 12000 open block',
			'201 FORCE_CLOSED | U 24000 C 79517 O -6477 | local user asset 201 sweeping | balance* 70517 time from 262, sent 5000 open time from 236, received* 7000 open preimage until 250, received* 2nd 9000 block, sent* 12000 open time from 231',
			'202 FORCE_CLOSED | U 24000 C 79517 O -6477 | local user asset 201 sweeping | balance* 70517 time from 262, sent 5000 open time from 236, received* 7000 open preimage until 250, received* 2nd 9000 time from 263, sent* 12000 open time from 231',
			'230 FORCE_CLOSED | U 12000 C 91517 O -9167 | local user asset 201 sweeping | balance* 70517 time from 262, sent 5000 open time from 236, received* 7000 open preimage until 250, received* 2nd 9000 time from 263, sent* 2nd 12000 block',
			'231 FORCE_CLOSED | U 12000 C 91517 O -9167 | local user asset 201 sweeping | balance* 70517 time from 262, sent 5000 open time from 236, received* 7000 open preimage until 250, received* 2nd 9000 time from 263, sent* 2nd 12000 time from 292',
			'235 FORCE_CLOSED | U 7000 C 96517 O -11777 | local user asset 201 sweeping | balance* 70517 time from 262, sent 2nd 5000 block, received* 7000 open preimage until 250, received* 2nd 9000 time from 263, sent* 2nd 12000 time from 292',
			'236 FORCE_CLOSED | U 7000 C 96517 O -11777 | local user asset 201 sweeping | balance* 70517 time from 262, sent 2nd 5000 time from 297, received* 7000 open preimage until 250, received* 2nd 9000 time from 263, sent* 2nd 12000 time from 292',
			'250 FORCE_CLOSED | C 96517 O -11777 | local user asset 201 sweeping | balance* 70517 time from 262, sent 2nd 5000 time from 297, received* 2nd 9000 time from 263, sent* 2nd 12000 time from 292',
			'261 FORCE_CLOSED | C 96517 O -11777 | local user asset 201 sweeping | balance* 70517 block claimed, sent 2nd 5000 time from 297, received* 2nd 9000 time from 263, sent* 2nd 12000 time from 292',
			'262 FORCE_CLOSED | C 26000 O -11777 | local user asset 201 sweeping | balance* 70517 depth claimed 262, sent 2nd 5000 time from 297, received* 2nd 9000 block claimed, sent* 2nd 12000 time from 292',
			'263 FORCE_CLOSED | C 17000 O -11777 | local user asset 201 sweeping | balance* 70517 depth claimed 262, sent 2nd 5000 time from 297, received* 2nd 9000 depth claimed 263, sent* 2nd 12000 time from 292',
			'268 FORCE_CLOSED | C 17000 O -11777 | local user asset 201 sweeping | balance* 70517 claimed 262, sent 2nd 5000 time from 297, received* 2nd 9000 depth claimed 263, sent* 2nd 12000 time from 292',
			'269 FORCE_CLOSED | C 17000 O -11777 | local user asset 201 sweeping | balance* 70517 claimed 262, sent 2nd 5000 time from 297, received* 2nd 9000 claimed 263, sent* 2nd 12000 time from 292',
			'291 FORCE_CLOSED | C 17000 O -11777 | local user asset 201 sweeping | balance* 70517 claimed 262, sent 2nd 5000 time from 297, received* 2nd 9000 claimed 263, sent* 2nd 12000 block claimed',
			'292 FORCE_CLOSED | C 5000 O -11777 | local user asset 201 sweeping | balance* 70517 claimed 262, sent 2nd 5000 time from 297, received* 2nd 9000 claimed 263, sent* 2nd 12000 depth claimed 292',
			'296 FORCE_CLOSED | O -7947 | local user asset 201 sweeping | balance* 70517 claimed 262, sent 2nd 5000 block claimed, received* 2nd 9000 claimed 263, sent* 2nd 12000 depth claimed 292',
			'297 FORCE_CLOSED | O -7947 | local user asset 201 sweeping | balance* 70517 claimed 262, sent 2nd 5000 depth claimed 297, received* 2nd 9000 claimed 263, sent* 2nd 12000 depth claimed 292',
			'298 FORCE_CLOSED | O -7947 | local user asset 201 sweeping | balance* 70517 claimed 262, sent 2nd 5000 depth claimed 297, received* 2nd 9000 claimed 263, sent* 2nd 12000 claimed 292',
			'303 FORCE_CLOSED | O -7947 | local user asset 201 sweeping over | balance* 70517 claimed 262, sent 2nd 5000 claimed 297, received* 2nd 9000 claimed 263, sent* 2nd 12000 claimed 292'
		]
	},
	{
		name: 'the peer with payments under way',
		...PAID,
		act: (w) => w.chain.admit(w.peers),
		trail: [
			'200 FORCE_CLOSED | U 24000 C 79517 O -3637 | remote asset seen pending | balance* 70517 block, sent 5000 open block, received* 7000 open block until 250, received* 9000 block until 240, sent* 12000 open block',
			'201 FORCE_CLOSED | U 24000 C 79517 O -3637 | remote asset 201 sweeping | balance* 70517 block claimed, sent 5000 open time from 236, received* 7000 open preimage until 250, received* 9000 block claimed, sent* 12000 open time from 231',
			'202 FORCE_CLOSED | U 24000 O -3637 | remote asset 201 sweeping | balance* 70517 depth claimed 202, sent 5000 open time from 236, received* 7000 open preimage until 250, received* 9000 depth claimed 202, sent* 12000 open time from 231',
			'208 FORCE_CLOSED | U 24000 O -3637 | remote asset 201 sweeping | balance* 70517 claimed 202, sent 5000 open time from 236, received* 7000 open preimage until 250, received* 9000 claimed 202, sent* 12000 open time from 231',
			'230 FORCE_CLOSED | U 12000 C 12000 O -3637 | remote asset 201 sweeping | balance* 70517 claimed 202, sent 5000 open time from 236, received* 7000 open preimage until 250, received* 9000 claimed 202, sent* 12000 block claimed',
			'231 FORCE_CLOSED | U 12000 O -3637 | remote asset 201 sweeping | balance* 70517 claimed 202, sent 5000 open time from 236, received* 7000 open preimage until 250, received* 9000 claimed 202, sent* 12000 depth claimed 231',
			'235 FORCE_CLOSED | U 7000 O 103 | remote asset 201 sweeping | balance* 70517 claimed 202, sent 5000 block claimed, received* 7000 open preimage until 250, received* 9000 claimed 202, sent* 12000 depth claimed 231',
			'236 FORCE_CLOSED | U 7000 O 103 | remote asset 201 sweeping | balance* 70517 claimed 202, sent 5000 depth claimed 236, received* 7000 open preimage until 250, received* 9000 claimed 202, sent* 12000 depth claimed 231',
			'237 FORCE_CLOSED | U 7000 O 103 | remote asset 201 sweeping | balance* 70517 claimed 202, sent 5000 depth claimed 236, received* 7000 open preimage until 250, received* 9000 claimed 202, sent* 12000 claimed 231',
			'242 FORCE_CLOSED | U 7000 O 103 | remote asset 201 sweeping | balance* 70517 claimed 202, sent 5000 claimed 236, received* 7000 open preimage until 250, received* 9000 claimed 202, sent* 12000 claimed 231',
			'250 FORCE_CLOSED | O 103 | remote asset 201 sweeping | balance* 70517 claimed 202, sent 5000 claimed 236, received* 9000 claimed 202, sent* 12000 claimed 231',
			'256 FORCE_CLOSED | O 103 | remote asset 201 sweeping over | balance* 70517 claimed 202, sent 5000 claimed 236, received* 9000 claimed 202, sent* 12000 claimed 231'
		]
	},
	{
		name: 'the peer with an old state that has payments',
		payments: ASSET_PAYMENTS,
		later: true,
		act: (w) => w.chain.admit(named(w, "the peer's old state")),
		trail: [
			'200 FORCE_CLOSED | C 132517 O 4010 | remote asset seen pending | balance* 70517 block, penalty* 34000 block claimed, penalty 5000 block claimed, penalty* 7000 block, penalty* 9000 block, penalty* 12000 block',
			'201 FORCE_CLOSED | C 98517 O 4010 | remote asset 201 sweeping | balance* 70517 block claimed, penalty* 34000 depth claimed 201, penalty 5000 depth claimed 201, penalty* 7000 block claimed, penalty* 9000 block claimed, penalty* 12000 block claimed',
			'202 FORCE_CLOSED | O 4010 | remote asset 201 sweeping | balance* 70517 depth claimed 202, penalty* 34000 depth claimed 201, penalty 5000 depth claimed 201, penalty* 7000 depth claimed 202, penalty* 9000 depth claimed 202, penalty* 12000 depth claimed 202',
			'207 FORCE_CLOSED | O 4010 | remote asset 201 sweeping | balance* 70517 depth claimed 202, penalty* 34000 claimed 201, penalty 5000 claimed 201, penalty* 7000 depth claimed 202, penalty* 9000 depth claimed 202, penalty* 12000 depth claimed 202',
			'208 FORCE_CLOSED | O 4010 | remote asset 201 sweeping over | balance* 70517 claimed 202, penalty* 34000 claimed 201, penalty 5000 claimed 201, penalty* 7000 claimed 202, penalty* 9000 claimed 202, penalty* 12000 claimed 202'
		],
		undone: [
			'200 FORCE_CLOSED | C 132517 O 4010 | remote asset seen pending | balance* 70517 block, penalty* 34000 block claimed, penalty 5000 block claimed, penalty* 7000 block claimed, penalty* 9000 block claimed, penalty* 12000 block claimed',
			'201 FORCE_CLOSED | C 70517 O 4010 | remote asset 201 sweeping | balance* 70517 block claimed, penalty* 34000 depth claimed 201, penalty 5000 depth claimed 201, penalty* 7000 depth claimed 201, penalty* 9000 depth claimed 201, penalty* 12000 depth claimed 201',
			'202 FORCE_CLOSED | O 4010 | remote asset 201 sweeping | balance* 70517 depth claimed 202, penalty* 34000 depth claimed 201, penalty 5000 depth claimed 201, penalty* 7000 depth claimed 201, penalty* 9000 depth claimed 201, penalty* 12000 depth claimed 201',
			'207 FORCE_CLOSED | O 4010 | remote asset 201 sweeping | balance* 70517 depth claimed 202, penalty* 34000 claimed 201, penalty 5000 claimed 201, penalty* 7000 claimed 201, penalty* 9000 claimed 201, penalty* 12000 claimed 201',
			'208 FORCE_CLOSED | O 4010 | remote asset 201 sweeping over | balance* 70517 claimed 202, penalty* 34000 claimed 201, penalty 5000 claimed 201, penalty* 7000 claimed 201, penalty* 9000 claimed 201, penalty* 12000 claimed 201'
		]
	},
	{
		name: "this side with payments, under mainnet's rules",
		...PAID,
		options: { rules: true },
		act: (w) => w.forceClose(),
		trail: [
			'200 FORCE_CLOSED | U 24000 C 79517 O -3637 | exit block',
			'201 FORCE_CLOSED | U 24000 C 79517 O -6477 | local user asset 201 sweeping | balance* 70517 time from 262, sent 5000 open time from 236, received* 7000 open preimage until 250, received* 2nd 9000 block, sent* 12000 open time from 231',
			'202 FORCE_CLOSED | U 24000 C 79517 O -6477 | local user asset 201 sweeping | balance* 70517 time from 262, sent 5000 open time from 236, received* 7000 open preimage until 250, received* 2nd 9000 time from 263, sent* 12000 open time from 231',
			'230 FORCE_CLOSED | U 12000 C 91517 O -9167 | local user asset 201 sweeping | balance* 70517 time from 262, sent 5000 open time from 236, received* 7000 open preimage until 250, received* 2nd 9000 time from 263, sent* 2nd 12000 block',
			'231 FORCE_CLOSED | U 12000 C 91517 O -9167 | local user asset 201 sweeping | balance* 70517 time from 262, sent 5000 open time from 236, received* 7000 open preimage until 250, received* 2nd 9000 time from 263, sent* 2nd 12000 time from 292',
			'235 FORCE_CLOSED | U 7000 C 96517 O -11777 | local user asset 201 sweeping | balance* 70517 time from 262, sent 2nd 5000 block, received* 7000 open preimage until 250, received* 2nd 9000 time from 263, sent* 2nd 12000 time from 292',
			'236 FORCE_CLOSED | U 7000 C 96517 O -11777 | local user asset 201 sweeping | balance* 70517 time from 262, sent 2nd 5000 time from 297, received* 7000 open preimage until 250, received* 2nd 9000 time from 263, sent* 2nd 12000 time from 292',
			'250 FORCE_CLOSED | C 96517 O -11777 | local user asset 201 sweeping | balance* 70517 time from 262, sent 2nd 5000 time from 297, received* 2nd 9000 time from 263, sent* 2nd 12000 time from 292',
			'261 FORCE_CLOSED | C 96517 O -11777 | local user asset 201 sweeping | balance* 70517 block claimed, sent 2nd 5000 time from 297, received* 2nd 9000 time from 263, sent* 2nd 12000 time from 292',
			'262 FORCE_CLOSED | C 26000 O -11777 | local user asset 201 sweeping | balance* 70517 depth claimed 262, sent 2nd 5000 time from 297, received* 2nd 9000 block claimed, sent* 2nd 12000 time from 292',
			'263 FORCE_CLOSED | C 17000 O -11777 | local user asset 201 sweeping | balance* 70517 depth claimed 262, sent 2nd 5000 time from 297, received* 2nd 9000 depth claimed 263, sent* 2nd 12000 time from 292',
			'268 FORCE_CLOSED | C 17000 O -11777 | local user asset 201 sweeping | balance* 70517 claimed 262, sent 2nd 5000 time from 297, received* 2nd 9000 depth claimed 263, sent* 2nd 12000 time from 292',
			'269 FORCE_CLOSED | C 17000 O -11777 | local user asset 201 sweeping | balance* 70517 claimed 262, sent 2nd 5000 time from 297, received* 2nd 9000 claimed 263, sent* 2nd 12000 time from 292',
			'291 FORCE_CLOSED | C 17000 O -11777 | local user asset 201 sweeping | balance* 70517 claimed 262, sent 2nd 5000 time from 297, received* 2nd 9000 claimed 263, sent* 2nd 12000 block claimed',
			'292 FORCE_CLOSED | C 5000 O -11777 | local user asset 201 sweeping | balance* 70517 claimed 262, sent 2nd 5000 time from 297, received* 2nd 9000 claimed 263, sent* 2nd 12000 depth claimed 292',
			'296 FORCE_CLOSED | O -6894 | local user asset 201 sweeping | balance* 70517 claimed 262, sent 2nd 5000 block claimed, received* 2nd 9000 claimed 263, sent* 2nd 12000 depth claimed 292',
			'297 FORCE_CLOSED | O -6894 | local user asset 201 sweeping | balance* 70517 claimed 262, sent 2nd 5000 depth claimed 297, received* 2nd 9000 claimed 263, sent* 2nd 12000 depth claimed 292',
			'298 FORCE_CLOSED | O -6894 | local user asset 201 sweeping | balance* 70517 claimed 262, sent 2nd 5000 depth claimed 297, received* 2nd 9000 claimed 263, sent* 2nd 12000 claimed 292',
			'303 FORCE_CLOSED | O -6894 | local user asset 201 sweeping over | balance* 70517 claimed 262, sent 2nd 5000 claimed 297, received* 2nd 9000 claimed 263, sent* 2nd 12000 claimed 292'
		]
	}
];

describe('An asset channel that closed with payments under way', function () {
	this.timeout(300_000);
	let s: Scratch;
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('closed-asset-payments-');
	});
	afterEach((): void => {
		s.release();
	});

	for (const { name, trail, undone, ...end } of ENDS)
		describe(`by ${name}`, () => {
			new Trail(trail, undone).checks(() => assetClose(s, end));
		});

	it('counts the sats under its payments before the close is seen as well', async () => {
		const x = await assetClose(s, PAID);
		expect(x.line).to.equal('AWAITING_REESTABLISH | U 33000 A 73000');
		// Nobody has the exit that this side asks for.
		x.w.refuse = (): string => 'min relay fee not met';
		x.w.forceClose();
		await idle();
		expect(x.line).to.equal(
			'FORCE_CLOSED | U 33000 C 73000 | local user unseen pending | ?'
		);
	});
});
