/**
 * What the daemon says of a channel that closes in the middle of a switch
 * between bitcoin and an asset (#2439): on its old funding, or on the switch's
 * own. The balance follows the commitment that closed it, and the row's own
 * type stays the old one. There are no payments under way in a switch. The
 * lines are read as in `closed-final-channel.test.ts`.
 */
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { switchClose } from './helpers/closed-asset';
import { Trail } from './helpers/closed-channel';
import { conversionInit } from './helpers/conversion-managers';
import { named, type ExitWorld } from './helpers/final-exit-world';

/** `parent`: on the old funding, `candidate`: on the switch's. */
const ENDS: {
	from: 'plain' | 'asset';
	on: 'parent' | 'candidate';
	by: 'us' | 'peer';
	side: 0 | 1;
	trail: string[];
}[] = [
	{
		from: 'plain',
		on: 'parent',
		by: 'us',
		side: 1,
		trail: [
			'600000 FORCE_CLOSED | P 50000 | local user seen pending | balance 50000 block',
			'600001 FORCE_CLOSED | P 50000 | local user 600001 sweeping | balance 50000 time from 600018',
			'600017 FORCE_CLOSED | O 48750 | local user 600001 sweeping | balance 50000 block claimed',
			'600018 FORCE_CLOSED | O 48750 | local user 600001 sweeping | balance 50000 depth claimed 600018',
			'600024 FORCE_CLOSED | O 48750 | local user 600001 sweeping over | balance 50000 claimed 600018'
		]
	},
	{
		from: 'plain',
		on: 'parent',
		by: 'peer',
		side: 0,
		trail: [
			'600000 FORCE_CLOSED | P 89096 | remote seen pending | balance 89096 block',
			'600001 FORCE_CLOSED | O 87926 | remote 600001 sweeping | balance 89096 block claimed',
			'600002 FORCE_CLOSED | O 87926 | remote 600001 sweeping | balance 89096 depth claimed 600002',
			'600008 FORCE_CLOSED | O 87926 | remote 600001 sweeping over | balance 89096 claimed 600002'
		]
	},
	{
		from: 'plain',
		on: 'candidate',
		by: 'us',
		side: 1,
		trail: [
			'600000 FORCE_CLOSED | C 50000 | local user asset seen pending | balance* 50000 block',
			'600001 FORCE_CLOSED | C 50000 | local user asset 600001 sweeping | balance* 50000 time from 600018',
			'600017 FORCE_CLOSED | C 50000 | local user asset 600001 sweeping | balance* 50000 block claimed',
			'600018 FORCE_CLOSED | nothing | local user asset 600001 sweeping | balance* 50000 depth claimed 600018',
			'600024 FORCE_CLOSED | nothing | local user asset 600001 sweeping over | balance* 50000 claimed 600018'
		]
	},
	{
		from: 'plain',
		on: 'candidate',
		by: 'peer',
		side: 0,
		trail: [
			'600000 FORCE_CLOSED | C 89096 | remote asset seen pending | balance* 89096 block',
			'600001 FORCE_CLOSED | C 89096 | remote asset 600001 sweeping | balance* 89096 block claimed',
			'600002 FORCE_CLOSED | nothing | remote asset 600001 sweeping | balance* 89096 depth claimed 600002',
			'600008 FORCE_CLOSED | nothing | remote asset 600001 sweeping over | balance* 89096 claimed 600002'
		]
	},
	{
		from: 'asset',
		on: 'parent',
		by: 'us',
		side: 1,
		trail: [
			'600000 FORCE_CLOSED | C 50000 | local user asset seen pending | balance* 50000 block',
			'600001 FORCE_CLOSED | C 50000 | local user asset 600001 sweeping | balance* 50000 time from 600018',
			'600017 FORCE_CLOSED | C 50000 | local user asset 600001 sweeping | balance* 50000 block claimed',
			'600018 FORCE_CLOSED | nothing | local user asset 600001 sweeping | balance* 50000 depth claimed 600018',
			'600024 FORCE_CLOSED | nothing | local user asset 600001 sweeping over | balance* 50000 claimed 600018'
		]
	},
	{
		from: 'asset',
		on: 'parent',
		by: 'peer',
		side: 0,
		trail: [
			'600000 FORCE_CLOSED | C 89096 | remote asset seen pending | balance* 89096 block',
			'600001 FORCE_CLOSED | C 89096 | remote asset 600001 sweeping | balance* 89096 block claimed',
			'600002 FORCE_CLOSED | nothing | remote asset 600001 sweeping | balance* 89096 depth claimed 600002',
			'600008 FORCE_CLOSED | nothing | remote asset 600001 sweeping over | balance* 89096 claimed 600002'
		]
	},
	{
		from: 'asset',
		on: 'candidate',
		by: 'us',
		side: 1,
		trail: [
			'600000 FORCE_CLOSED | P 50000 | local user seen pending | balance 50000 block',
			'600001 FORCE_CLOSED | P 50000 | local user 600001 sweeping | balance 50000 time from 600018',
			'600017 FORCE_CLOSED | O 48750 | local user 600001 sweeping | balance 50000 block claimed',
			'600018 FORCE_CLOSED | O 48750 | local user 600001 sweeping | balance 50000 depth claimed 600018',
			'600024 FORCE_CLOSED | O 48750 | local user 600001 sweeping over | balance 50000 claimed 600018'
		]
	},
	{
		from: 'asset',
		on: 'candidate',
		by: 'peer',
		side: 0,
		trail: [
			'600000 FORCE_CLOSED | P 86296 | remote seen pending | balance 86296 block',
			'600001 FORCE_CLOSED | O 85126 | remote 600001 sweeping | balance 86296 block claimed',
			'600002 FORCE_CLOSED | O 85126 | remote 600001 sweeping | balance 86296 depth claimed 600002',
			'600008 FORCE_CLOSED | O 85126 | remote 600001 sweeping over | balance 86296 claimed 600002'
		]
	}
];

const by = {
	us: (w: ExitWorld): unknown => w.forceClose(),
	peer: (w: ExitWorld): unknown => w.chain.admit(named(w, "the peer's exit"))
};

describe('A channel that closes in the middle of a switch', function () {
	this.timeout(300_000);
	let s: Scratch;
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('closed-switch-');
	});
	afterEach((): void => {
		s.release();
	});

	for (const { trail, ...end } of ENDS)
		describe(`from ${end.from}, on its ${end.on}, by ${end.by}`, () => {
			new Trail(trail).checks(() =>
				switchClose(s, { ...end, act: by[end.by] })
			);
		});
});
