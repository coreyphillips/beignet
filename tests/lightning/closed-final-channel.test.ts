/**
 * What the daemon says of a plain final channel that has closed, block by
 * block: which transaction closed it, where each sat of this side is, and when
 * nothing more is to come (#2439, #2426). The node runs over its real store,
 * manager and `ChainWatcher`, and the chain judges every spend.
 *
 * Each line of a trail is one change: the height, the row's state, every figure
 * of `GET /balance` and `GET /info` that is not 0, with `O` for what the wallet
 * gained, and `closeStatus` with its outputs.
 */
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import {
	PAYMENTS,
	plainClose,
	Trail,
	type IPlainClose
} from './helpers/closed-channel';
import { conversionInit } from './helpers/conversion-managers';
import { named } from './helpers/final-exit-world';

interface IEnd extends IPlainClose {
	name: string;
	/** Each change from the close on. */
	trail: string[];
}

/** The payer of the held one takes it back. */
const REFUND: [number, number] = [250, 7_000];
const PAID = { payments: PAYMENTS };
/** A round at another feerate, so that the peer's first commitment is an old one. */
const OLD = { ...PAID, feeratePerKw: 500 };

const ENDS: IEnd[] = [
	{
		name: 'this side',
		act: (w) => w.forceClose(),
		trail: [
			'200 FORCE_CLOSED | P 89050 | local user seen pending | balance 89050 block',
			'201 FORCE_CLOSED | P 89050 | local user 201 sweeping | balance 89050 time from 262',
			'261 FORCE_CLOSED | O 87800 | local user 201 sweeping | balance 89050 block claimed',
			'262 FORCE_CLOSED | O 87800 | local user 201 sweeping | balance 89050 depth claimed 262',
			'268 FORCE_CLOSED | O 87800 | local user 201 sweeping over | balance 89050 claimed 262'
		]
	},
	{
		name: 'the peer',
		act: (w) => w.chain.admit(w.peers),
		trail: [
			'200 FORCE_CLOSED | P 89050 | remote seen pending | balance 89050 block',
			'201 FORCE_CLOSED | O 87880 | remote 201 sweeping | balance 89050 block claimed',
			'202 FORCE_CLOSED | O 87880 | remote 201 sweeping | balance 89050 depth claimed 202',
			'208 FORCE_CLOSED | O 87880 | remote 201 sweeping over | balance 89050 claimed 202'
		]
	},
	{
		name: 'this side with payments under way',
		options: PAID,
		refund: REFUND,
		act: (w) => w.forceClose(),
		trail: [
			'200 FORCE_CLOSED | U 19000 P 85895 | local user seen pending | balance 76895 block, received 7000 open block until 250, received 9000 block until 240, sent 12000 open block',
			'201 FORCE_CLOSED | U 19000 P 85895 O -2760 | local user 201 sweeping | balance 76895 time from 262, received 7000 open preimage until 250, received 2nd 9000 block, sent 12000 open time from 231',
			'202 FORCE_CLOSED | U 19000 P 85895 O -2760 | local user 201 sweeping | balance 76895 time from 262, received 7000 open preimage until 250, received 2nd 9000 time from 263, sent 12000 open time from 231',
			'230 FORCE_CLOSED | U 7000 P 97895 O -5370 | local user 201 sweeping | balance 76895 time from 262, received 7000 open preimage until 250, received 2nd 9000 time from 263, sent 2nd 12000 block',
			'231 FORCE_CLOSED | U 7000 P 97895 O -5370 | local user 201 sweeping | balance 76895 time from 262, received 7000 open preimage until 250, received 2nd 9000 time from 263, sent 2nd 12000 time from 292',
			'250 FORCE_CLOSED | P 97895 O -5370 | local user 201 sweeping | balance 76895 time from 262, received 2nd 9000 time from 263, sent 2nd 12000 time from 292',
			'261 FORCE_CLOSED | P 21000 O 70275 | local user 201 sweeping | balance 76895 block claimed, received 2nd 9000 time from 263, sent 2nd 12000 time from 292',
			'262 FORCE_CLOSED | P 12000 O 78105 | local user 201 sweeping | balance 76895 depth claimed 262, received 2nd 9000 block claimed, sent 2nd 12000 time from 292',
			'263 FORCE_CLOSED | P 12000 O 78105 | local user 201 sweeping | balance 76895 depth claimed 262, received 2nd 9000 depth claimed 263, sent 2nd 12000 time from 292',
			'268 FORCE_CLOSED | P 12000 O 78105 | local user 201 sweeping | balance 76895 claimed 262, received 2nd 9000 depth claimed 263, sent 2nd 12000 time from 292',
			'269 FORCE_CLOSED | P 12000 O 78105 | local user 201 sweeping | balance 76895 claimed 262, received 2nd 9000 claimed 263, sent 2nd 12000 time from 292',
			'291 FORCE_CLOSED | O 88935 | local user 201 sweeping | balance 76895 claimed 262, received 2nd 9000 claimed 263, sent 2nd 12000 block claimed',
			'292 FORCE_CLOSED | O 88935 | local user 201 sweeping | balance 76895 claimed 262, received 2nd 9000 claimed 263, sent 2nd 12000 depth claimed 292',
			'298 FORCE_CLOSED | O 88935 | local user 201 sweeping over | balance 76895 claimed 262, received 2nd 9000 claimed 263, sent 2nd 12000 claimed 292'
		]
	},
	{
		name: 'the peer with payments under way',
		options: PAID,
		refund: REFUND,
		act: (w) => w.chain.admit(w.peers),
		trail: [
			'200 FORCE_CLOSED | U 19000 P 85895 | remote seen pending | balance 76895 block, received 7000 open block until 250, received 9000 block until 240, sent 12000 open block',
			'201 FORCE_CLOSED | U 19000 O 83325 | remote 201 sweeping | balance 76895 block claimed, received 7000 open preimage until 250, received 9000 block claimed, sent 12000 open time from 231',
			'202 FORCE_CLOSED | U 19000 O 83325 | remote 201 sweeping | balance 76895 depth claimed 202, received 7000 open preimage until 250, received 9000 depth claimed 202, sent 12000 open time from 231',
			'208 FORCE_CLOSED | U 19000 O 83325 | remote 201 sweeping | balance 76895 claimed 202, received 7000 open preimage until 250, received 9000 claimed 202, sent 12000 open time from 231',
			'230 FORCE_CLOSED | U 7000 O 94065 | remote 201 sweeping | balance 76895 claimed 202, received 7000 open preimage until 250, received 9000 claimed 202, sent 12000 block claimed',
			'231 FORCE_CLOSED | U 7000 O 94065 | remote 201 sweeping | balance 76895 claimed 202, received 7000 open preimage until 250, received 9000 claimed 202, sent 12000 depth claimed 231',
			'237 FORCE_CLOSED | U 7000 O 94065 | remote 201 sweeping | balance 76895 claimed 202, received 7000 open preimage until 250, received 9000 claimed 202, sent 12000 claimed 231',
			'250 FORCE_CLOSED | O 94065 | remote 201 sweeping | balance 76895 claimed 202, received 9000 claimed 202, sent 12000 claimed 231',
			'256 FORCE_CLOSED | O 94065 | remote 201 sweeping over | balance 76895 claimed 202, received 9000 claimed 202, sent 12000 claimed 231'
		]
	},
	{
		name: 'the peer with an old state',
		options: OLD,
		act: (w) => w.chain.admit(w.peersOld),
		trail: [
			'200 FORCE_CLOSED | P 89050 O 48670 | remote seen pending | balance 89050 block, penalty 50000 block claimed',
			'201 FORCE_CLOSED | O 136550 | remote 201 sweeping | balance 89050 block claimed, penalty 50000 depth claimed 201',
			'202 FORCE_CLOSED | O 136550 | remote 201 sweeping | balance 89050 depth claimed 202, penalty 50000 depth claimed 201',
			'207 FORCE_CLOSED | O 136550 | remote 201 sweeping | balance 89050 depth claimed 202, penalty 50000 claimed 201',
			'208 FORCE_CLOSED | O 136550 | remote 201 sweeping over | balance 89050 claimed 202, penalty 50000 claimed 201'
		]
	},
	{
		name: 'the peer with an old state that has payments',
		// The peer took the sent one since, and the channel went on.
		options: { payments: [PAYMENTS[0], PAYMENTS[2]] },
		before: (w) => w.settle(0),
		act: (w) => w.chain.admit(w.peers),
		trail: [
			'200 FORCE_CLOSED | P 76947 O 58690 | remote seen pending | balance 76947 block, penalty 43000 block claimed, penalty 7000 block claimed, penalty 12000 block claimed',
			'201 FORCE_CLOSED | O 134467 | remote 201 sweeping | balance 76947 block claimed, penalty 43000 depth claimed 201, penalty 7000 depth claimed 201, penalty 12000 depth claimed 201',
			'202 FORCE_CLOSED | O 134467 | remote 201 sweeping | balance 76947 depth claimed 202, penalty 43000 depth claimed 201, penalty 7000 depth claimed 201, penalty 12000 depth claimed 201',
			'207 FORCE_CLOSED | O 134467 | remote 201 sweeping | balance 76947 depth claimed 202, penalty 43000 claimed 201, penalty 7000 claimed 201, penalty 12000 claimed 201',
			'208 FORCE_CLOSED | O 134467 | remote 201 sweeping over | balance 76947 claimed 202, penalty 43000 claimed 201, penalty 7000 claimed 201, penalty 12000 claimed 201'
		]
	},
	{
		name: "both, in this side's version",
		before: (w) => w.closeTogether([600, 300]),
		trail: [
			'200 CLOSED | O 89595 | cooperative seen pending | balance 89595 block',
			'201 CLOSED | O 89595 | cooperative 201 sweeping | balance 89595 depth',
			'207 CLOSED | O 89595 | cooperative 201 sweeping over | balance 89595'
		]
	},
	{
		name: "both, in the peer's version",
		before: (w) => w.closeTogether([300, 600]),
		act: (w) => w.chain.admit(named(w, "the peer's close")),
		trail: [
			'200 CLOSED | O 90000 | cooperative seen pending | balance 90000 block',
			'201 CLOSED | O 90000 | cooperative 201 sweeping | balance 90000 depth',
			'207 CLOSED | O 90000 | cooperative 201 sweeping over | balance 90000'
		]
	},
	{
		name: "this side with payments, under mainnet's rules",
		options: { ...PAID, rules: true },
		refund: REFUND,
		act: (w) => w.forceClose(),
		trail: [
			'200 FORCE_CLOSED | U 19000 P 85895 O -2489 | exit fee',
			'201 FORCE_CLOSED | U 19000 P 85895 O -5249 | local user 201 sweeping | balance 76895 time from 262, received 7000 open preimage until 250, received 2nd 9000 block, sent 12000 open time from 231',
			'202 FORCE_CLOSED | U 19000 P 85895 O -5249 | local user 201 sweeping | balance 76895 time from 262, received 7000 open preimage until 250, received 2nd 9000 time from 263, sent 12000 open time from 231',
			'230 FORCE_CLOSED | U 7000 P 97895 O -7859 | local user 201 sweeping | balance 76895 time from 262, received 7000 open preimage until 250, received 2nd 9000 time from 263, sent 2nd 12000 block',
			'231 FORCE_CLOSED | U 7000 P 97895 O -7859 | local user 201 sweeping | balance 76895 time from 262, received 7000 open preimage until 250, received 2nd 9000 time from 263, sent 2nd 12000 time from 292',
			'250 FORCE_CLOSED | P 97895 O -7859 | local user 201 sweeping | balance 76895 time from 262, received 2nd 9000 time from 263, sent 2nd 12000 time from 292',
			'261 FORCE_CLOSED | P 21000 O 68911 | local user 201 sweeping | balance 76895 block claimed, received 2nd 9000 time from 263, sent 2nd 12000 time from 292',
			'262 FORCE_CLOSED | P 12000 O 77794 | local user 201 sweeping | balance 76895 depth claimed 262, received 2nd 9000 block claimed, sent 2nd 12000 time from 292',
			'263 FORCE_CLOSED | P 12000 O 77794 | local user 201 sweeping | balance 76895 depth claimed 262, received 2nd 9000 depth claimed 263, sent 2nd 12000 time from 292',
			'268 FORCE_CLOSED | P 12000 O 77794 | local user 201 sweeping | balance 76895 claimed 262, received 2nd 9000 depth claimed 263, sent 2nd 12000 time from 292',
			'269 FORCE_CLOSED | P 12000 O 77794 | local user 201 sweeping | balance 76895 claimed 262, received 2nd 9000 claimed 263, sent 2nd 12000 time from 292',
			'291 FORCE_CLOSED | O 89677 | local user 201 sweeping | balance 76895 claimed 262, received 2nd 9000 claimed 263, sent 2nd 12000 block claimed',
			'292 FORCE_CLOSED | O 89677 | local user 201 sweeping | balance 76895 claimed 262, received 2nd 9000 claimed 263, sent 2nd 12000 depth claimed 292',
			'298 FORCE_CLOSED | O 89677 | local user 201 sweeping over | balance 76895 claimed 262, received 2nd 9000 claimed 263, sent 2nd 12000 claimed 292'
		]
	},
	{
		name: "the peer with payments, under mainnet's rules",
		options: { ...PAID, rules: true },
		refund: REFUND,
		act: (w) => w.chain.admit(w.peers),
		trail: [
			'200 FORCE_CLOSED | U 19000 P 85895 O -3145 | exit fee',
			'201 FORCE_CLOSED | U 19000 O 81233 | remote 201 sweeping | balance 76895 block claimed, received 7000 open preimage until 250, received 9000 block claimed, sent 12000 open time from 231',
			'202 FORCE_CLOSED | U 19000 O 81233 | remote 201 sweeping | balance 76895 depth claimed 202, received 7000 open preimage until 250, received 9000 depth claimed 202, sent 12000 open time from 231',
			'208 FORCE_CLOSED | U 19000 O 81233 | remote 201 sweeping | balance 76895 claimed 202, received 7000 open preimage until 250, received 9000 claimed 202, sent 12000 open time from 231',
			'230 FORCE_CLOSED | U 7000 O 91973 | remote 201 sweeping | balance 76895 claimed 202, received 7000 open preimage until 250, received 9000 claimed 202, sent 12000 block claimed',
			'231 FORCE_CLOSED | U 7000 O 91973 | remote 201 sweeping | balance 76895 claimed 202, received 7000 open preimage until 250, received 9000 claimed 202, sent 12000 depth claimed 231',
			'237 FORCE_CLOSED | U 7000 O 91973 | remote 201 sweeping | balance 76895 claimed 202, received 7000 open preimage until 250, received 9000 claimed 202, sent 12000 claimed 231',
			'250 FORCE_CLOSED | O 91973 | remote 201 sweeping | balance 76895 claimed 202, received 9000 claimed 202, sent 12000 claimed 231',
			'256 FORCE_CLOSED | O 91973 | remote 201 sweeping over | balance 76895 claimed 202, received 9000 claimed 202, sent 12000 claimed 231'
		]
	},
	{
		name: "the peer with an old state, under mainnet's rules",
		options: { ...OLD, rules: true },
		act: (w) => w.chain.admit(w.peersOld),
		trail: [
			'200 FORCE_CLOSED | P 89050 O 48670 | exit block',
			'201 FORCE_CLOSED | O 137603 | remote 201 sweeping | balance 89050 block claimed, penalty 50000 depth claimed 201',
			'202 FORCE_CLOSED | O 137603 | remote 201 sweeping | balance 89050 depth claimed 202, penalty 50000 depth claimed 201',
			'207 FORCE_CLOSED | O 137603 | remote 201 sweeping | balance 89050 depth claimed 202, penalty 50000 claimed 201',
			'208 FORCE_CLOSED | O 137603 | remote 201 sweeping over | balance 89050 claimed 202, penalty 50000 claimed 201'
		]
	}
];

describe('A closed plain final channel', function () {
	this.timeout(300_000);
	let s: Scratch;
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('closed-channel-');
	});
	afterEach((): void => {
		s.release();
	});

	for (const { name, trail, ...end } of ENDS)
		describe(`by ${name}`, () => {
			new Trail(trail).checks(() => plainClose(s, end));
		});
});
