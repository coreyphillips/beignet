/**
 * #2151 Step 4b, contract section 13, the exit withdrawals file: every end of
 * an attempt between the agreement and the fence goes through 4a's paths,
 * which since Step 4b drop a retained candidate before the withdrawal
 * (sections 7.3 and 8, V1, V2, V4, W1, W2). Numbers in titles are the
 * contract's (B1 to B18).
 *
 * The phases are section 13's (P1 to P7b), reached by `toPhase`. In each
 * case the withdrawal is written, and where a side retained (P7b) the drop
 * before it; quiet ends; the host is told once; a late host answer writes
 * nothing; and, where the peer stays, a reconnect gives the parent and an
 * update round on it works.
 *
 * Part 1 of 3: a disconnect at each phase (B1).
 */
import { expect } from 'chai';
import { FENCE } from './helpers/conversion-managers';
import {
	allRows,
	expectEnded,
	expectParentWorks,
	lateAnswers,
	marks,
	PHASES,
	retainedAt,
	toPhase
} from './helpers/conversion-signing';
import {
	exitWithdrawalPairs,
	parentsOf,
	R
} from './helpers/conversion-exit-withdrawals-suite';

describe('Every end of a signing attempt drops, then withdraws (#2151 step 4b, section 13, the exit withdrawals file)', function () {
	this.timeout(240000);
	const { shared } = exitWithdrawalPairs();

	describe('A disconnect (B1)', () => {
		for (const phase of PHASES)
			for (const [key, I] of [
				['plain', 0],
				['asset1', 1]
			] as const)
				it(`B1. withdraws on both sides at a disconnect at ${phase} (${key}, side ${I} initiating)`, async () => {
					const p = await shared(key);
					const base = marks(p);
					const parent = parentsOf(p);
					const at = await toPhase(p, phase, I);
					p.disconnect();
					await p.settle();
					// The giver is aborting at P7b (since #2151 Step 4c1 the giver,
					// the default terms' opener, ends at its declined funding, not
					// the initiator): its host was told with that text when its
					// tx_abort left (Z1); the disconnect ends the rest.
					const told: [string, string] = [R.disconnected, R.disconnected];
					if (phase === 'P7b') told[p.opener] = FENCE;
					for (const i of [0, 1] as const)
						expectEnded(p, i, base, retainedAt(phase), told[i]);
					const rows = allRows(p);
					await lateAnswers(p, at);
					expect(allRows(p), 'a late answer writes nothing').to.deep.equal(
						rows
					);
					await expectParentWorks(p, parent);
				});
	});
});
