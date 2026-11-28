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
 * Part 2 of 3: a crash restart at each phase (B2) and a crash in
 * the echo window (Z1).
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { ChannelManager } from '../../src/lightning/channel/channel-manager';
import { attemptEvents } from './helpers/conversion-attempts';
import { abandoned, FENCE, settleOnce } from './helpers/conversion-managers';
import {
	allRows,
	conversionKinds,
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
	const { fresh } = exitWithdrawalPairs();

	describe('A crash restart (B2)', () => {
		for (const phase of PHASES)
			for (const i of [0, 1] as const)
				it(`B2. withdraws side ${i} in its rebuilt manager's sweep before any reconnect at ${phase}, dropping first where it retained`, async () => {
					const p = await fresh('plain');
					const base = marks(p);
					const parent = parentsOf(p);
					const at = await toPhase(p, phase, 0);
					const reconnected = sinon.spy(
						ChannelManager.prototype,
						'handlePeerReconnected'
					);
					p.crash(i);
					expect(reconnected.callCount, 'before any reconnect').to.equal(0);
					reconnected.restore();
					await settleOnce();
					// The initiator at P7b withdrew at its fence and told its host
					// then (Z1), before it crashed waiting for the echo.
					const crashedReason = phase === 'P7b' && i === 0 ? FENCE : R.restart;
					expect(
						attemptEvents(p.stores[i], p.id)
							.slice(base.attempts[i])
							.map((e) => e.kind),
						'side ' + i + ' withdrawn by the sweep'
					).to.deep.equal(['conversion-attempt', 'conversion-withdrawn']);
					expect(
						conversionKinds(p.stores[i], p.id).slice(base.conversions[i]),
						'side ' + i + ' dropped first where it retained'
					).to.deep.equal(
						retainedAt(phase) ? ['conversion-exits', 'conversion-dropped'] : []
					);
					await p.settle();
					expectEnded(p, i, base, retainedAt(phase), crashedReason);
					const rows = allRows(p);
					await lateAnswers(p, at);
					expect(
						allRows(p),
						"the old manager's late answer writes nothing"
					).to.deep.equal(rows);
					await expectParentWorks(p, parent);
				});
	});

	describe('A crash in the echo window (Z1)', () => {
		it("Z1. tells the initiator's host once, with the fence, when it crashes waiting for the fence's echo (P7b)", async () => {
			const p = await fresh('plain');
			const base = marks(p);
			await toPhase(p, 'P7b', 0);
			expect(
				p.hosts[0].calls('retainConversionExits'),
				'side 0 retained with its host'
			).to.have.length(1);
			expect(
				conversionKinds(p.stores[0], p.id).slice(base.conversions[0]),
				'side 0 dropped at its fence'
			).to.deep.equal(['conversion-exits', 'conversion-dropped']);
			p.crash(0);
			await p.settle();
			p.link.clearRules();
			p.link.held.splice(0);
			await p.reconnect();
			await p.settle();
			// 8.1 with Z1: the host that retained the candidate's exits is told
			// once that the attempt ended, at the fence, before the crash.
			expect(abandoned(p, 0), "side 0's host told once").to.deep.equal([FENCE]);
		});

		it("Z1. tells the initiator's host after its fence left, never inside the path that sends it (v2.5)", async () => {
			const p = await fresh('plain');
			// Read the host's call log the moment side 0's fence is put on the
			// link, inside the path that sends it.
			const toldAtFence: number[] = [];
			p.link.taps.push((m) => {
				if (m.from === 0 && m.name === 'TX_ABORT')
					toldAtFence.push(p.hosts[0].calls('abandonConversion').length);
			});
			await toPhase(p, 'P7b', 0);
			await p.settle();
			expect(
				toldAtFence,
				"side 0's host is not yet called when its fence leaves"
			).to.deep.equal([0]);
			expect(abandoned(p, 0), 'then told once, with the fence').to.deep.equal([
				FENCE
			]);
		});
	});
});
