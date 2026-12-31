/**
 * What comes home, and what the daemon says, when a final channel closes whose
 * stored data is older than its peer's: a wallet file that was put back to an
 * earlier day (#2434). Only the peer can close such a channel. The lines are
 * those of `closed-final-channel.test.ts`, with `older` where the row says so,
 * and with what the balance does not count or cannot tell.
 */
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { Trail, type Watched } from './helpers/closed-channel';
import { conversionInit } from './helpers/conversion-managers';
import { named, type ExitWorld } from './helpers/final-exit-world';
import { meet, olderAsset, olderPlain, PAID } from './helpers/older-data';

/** The peer closes with its latest commitment. */
const closes = (w: ExitWorld): unknown =>
	w.chain.admit(named(w, "the peer's latest commitment"));
/** It has said before how far it is. */
const saysAndCloses = async (w: ExitWorld): Promise<void> => {
	await meet(w);
	closes(w);
};
/** The balance alone comes home, and the row says that there were payments. */
const BALANCE_ALONE = [
	'200 FORCE_CLOSED older | P 76747 | remote seen pending | balance 76747 block | 3 payments unknown',
	'201 FORCE_CLOSED older | O 75577 | remote 201 sweeping | balance 76747 block claimed | 3 payments unknown',
	'202 FORCE_CLOSED older | O 75577 | remote 201 sweeping | balance 76747 depth claimed 202 | 3 payments unknown',
	'208 FORCE_CLOSED older | O 75577 | remote 201 sweeping over | balance 76747 claimed 202 | 3 payments unknown'
];

const ENDS: {
	name: string;
	make: (s: Scratch) => Promise<Watched>;
	/** Each change from the close on. */
	trail: string[];
}[] = [
	{
		name: 'the peer, which has said how far it is',
		make: (s) => olderPlain(s, { rounds: [1, 2], act: saysAndCloses }),
		trail: [
			'200 FORCE_CLOSED older | P 88952 | remote seen pending | balance 88952 block',
			'201 FORCE_CLOSED older | O 87782 | remote 201 sweeping | balance 88952 block claimed',
			'202 FORCE_CLOSED older | O 87782 | remote 201 sweeping | balance 88952 depth claimed 202',
			'208 FORCE_CLOSED older | O 87782 | remote 201 sweeping over | balance 88952 claimed 202'
		]
	},
	{
		name: 'the peer, before it said a word, with a copy of the first state',
		make: (s) => olderPlain(s, { rounds: [0, 1], acceptor: true, act: closes }),
		trail: [
			'200 FORCE_CLOSED older | P 50000 | remote seen pending | balance 50000 block',
			'201 FORCE_CLOSED older | O 48830 | remote 201 sweeping | balance 50000 block claimed',
			'202 FORCE_CLOSED older | O 48830 | remote 201 sweeping | balance 50000 depth claimed 202',
			'208 FORCE_CLOSED older | O 48830 | remote 201 sweeping over | balance 50000 claimed 202'
		]
	},
	{
		name: 'the peer, with payments that the copy has',
		make: (s) => olderPlain(s, { ...PAID, act: saysAndCloses }),
		trail: [
			'200 FORCE_CLOSED older | U 19000 P 85747 | remote seen pending | balance 76747 block, sent 12000 open block, received 9000 block until 240, received 7000 open block until 250',
			'201 FORCE_CLOSED older | U 19000 O 83177 | remote 201 sweeping | balance 76747 block claimed, sent 12000 open time from 231, received 9000 block claimed, received 7000 open preimage until 250',
			'202 FORCE_CLOSED older | U 19000 O 83177 | remote 201 sweeping | balance 76747 depth claimed 202, sent 12000 open time from 231, received 9000 depth claimed 202, received 7000 open preimage until 250',
			'208 FORCE_CLOSED older | U 19000 O 83177 | remote 201 sweeping | balance 76747 claimed 202, sent 12000 open time from 231, received 9000 claimed 202, received 7000 open preimage until 250',
			'230 FORCE_CLOSED older | U 7000 O 93917 | remote 201 sweeping | balance 76747 claimed 202, sent 12000 block claimed, received 9000 claimed 202, received 7000 open preimage until 250',
			'231 FORCE_CLOSED older | U 7000 O 93917 | remote 201 sweeping | balance 76747 claimed 202, sent 12000 depth claimed 231, received 9000 claimed 202, received 7000 open preimage until 250',
			'237 FORCE_CLOSED older | U 7000 O 93917 | remote 201 sweeping | balance 76747 claimed 202, sent 12000 claimed 231, received 9000 claimed 202, received 7000 open preimage until 250',
			'250 FORCE_CLOSED older | O 93917 | remote 201 sweeping | balance 76747 claimed 202, sent 12000 claimed 231, received 9000 claimed 202',
			'256 FORCE_CLOSED older | O 93917 | remote 201 sweeping over | balance 76747 claimed 202, sent 12000 claimed 231, received 9000 claimed 202'
		]
	},
	{
		name: "the peer, with payments that the copy has, under mainnet's rules",
		make: (s) =>
			olderPlain(s, { ...PAID, options: { rules: true }, act: saysAndCloses }),
		trail: [
			'200 FORCE_CLOSED older | U 19000 P 85747 O -3115 | exit fee',
			'201 FORCE_CLOSED older | U 19000 O 81115 | remote 201 sweeping | balance 76747 block claimed, sent 12000 open time from 231, received 9000 block claimed, received 7000 open preimage until 250',
			'202 FORCE_CLOSED older | U 19000 O 81115 | remote 201 sweeping | balance 76747 depth claimed 202, sent 12000 open time from 231, received 9000 depth claimed 202, received 7000 open preimage until 250',
			'208 FORCE_CLOSED older | U 19000 O 81115 | remote 201 sweeping | balance 76747 claimed 202, sent 12000 open time from 231, received 9000 claimed 202, received 7000 open preimage until 250',
			'230 FORCE_CLOSED older | U 7000 O 91855 | remote 201 sweeping | balance 76747 claimed 202, sent 12000 block claimed, received 9000 claimed 202, received 7000 open preimage until 250',
			'231 FORCE_CLOSED older | U 7000 O 91855 | remote 201 sweeping | balance 76747 claimed 202, sent 12000 depth claimed 231, received 9000 claimed 202, received 7000 open preimage until 250',
			'237 FORCE_CLOSED older | U 7000 O 91855 | remote 201 sweeping | balance 76747 claimed 202, sent 12000 claimed 231, received 9000 claimed 202, received 7000 open preimage until 250',
			'250 FORCE_CLOSED older | O 91855 | remote 201 sweeping | balance 76747 claimed 202, sent 12000 claimed 231, received 9000 claimed 202',
			'256 FORCE_CLOSED older | O 91855 | remote 201 sweeping over | balance 76747 claimed 202, sent 12000 claimed 231, received 9000 claimed 202'
		]
	},
	{
		name: 'the peer, with payments since the copy',
		make: (s) =>
			olderPlain(s, {
				...PAID,
				knows: false,
				before: undefined,
				act: saysAndCloses
			}),
		trail: BALANCE_ALONE
	},
	{
		name: 'the peer, with payments that the copy has, before it said a word',
		make: (s) => olderPlain(s, { ...PAID, before: undefined, act: closes }),
		trail: BALANCE_ALONE
	},
	{
		name: 'this side, with a commitment since the copy',
		make: (s) =>
			olderPlain(s, {
				rounds: [1, 2],
				act: (w) => w.chain.admit(named(w, 'our latest commitment'))
			}),
		trail: [
			'200 FORCE_CLOSED older | P 88952 | local seen pending | balance 88952 block',
			'201 FORCE_CLOSED older | P 88952 | local 201 sweeping | balance 88952 time from 262',
			'261 FORCE_CLOSED older | O 87702 | local 201 sweeping | balance 88952 block claimed',
			'262 FORCE_CLOSED older | O 87702 | local 201 sweeping | balance 88952 depth claimed 262',
			'268 FORCE_CLOSED older | O 87702 | local 201 sweeping over | balance 88952 claimed 262'
		]
	},
	{
		name: 'the peer of an asset channel, this side with bitcoin alone',
		make: (s) => olderAsset(s, { bare: true, act: closes }),
		trail: [
			'200 FORCE_CLOSED older | C 87695 | remote asset seen pending | balance 87695 block',
			'201 FORCE_CLOSED older | O 86525 | remote asset 201 sweeping | balance 87695 block claimed',
			'202 FORCE_CLOSED older | O 86525 | remote asset 201 sweeping | balance 87695 depth claimed 202',
			'208 FORCE_CLOSED older | O 86525 | remote asset 201 sweeping over | balance 87695 claimed 202'
		]
	},
	{
		name: 'the peer of an asset channel, this side with units',
		make: (s) => olderAsset(s, { act: closes }),
		trail: [
			'200 FORCE_CLOSED older | nothing | 1 balance unknown | unknown asset seen pending | ?',
			'201 FORCE_CLOSED older | nothing | 1 balance unknown | unknown asset 201 sweeping | ?'
		]
	}
];

describe('A final channel with older data, closed', function () {
	this.timeout(300_000);
	let s: Scratch;
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('older-channel-');
	});
	afterEach((): void => {
		s.release();
	});

	for (const { name, make, trail } of ENDS)
		describe(`by ${name}`, () => {
			new Trail(trail).checks(() => make(s));
		});
});
