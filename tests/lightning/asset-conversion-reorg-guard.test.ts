/**
 * #2151 Step 5b, contract amendment v1.1 item 1 with v1.2 items 3 and 7:
 * `reconcile` needs positive evidence. The guard in front of the lock's
 * observation, one pin per rule: a lower tip writes nothing; the same tip
 * with fewer than lockDepth confirmations on our block writes nothing; one
 * absence writes nothing; two absences at rising tips write `reconcile` at
 * the second; a good anchor clears the recorded tip; a different block
 * writes it at once. Each rule runs for a confirmed entry and for an
 * adopted, unconfirmed one, on both pairs. A stopped observation of an
 * unconfirmed entry runs no `settled`: its confirm, which throws here so
 * every settled asks it again, is not asked, and no splice_locked goes.
 * The tip is passed as the observation's appended argument and as the
 * manager's block (helpers/conversion-lock.ts, lockSide). The diff
 * review's pins: after a restart the entry starts at the tip its own lock
 * saw, so a server still below our lock block writes nothing (D1, V7);
 * and an absence seen before the adoption is never the first of the two
 * an adopted entry needs (D2, V8).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import {
	adoptBoth,
	adopted,
	anyLockedSent,
	callsOf,
	confirmedRows,
	DIRECTION,
	hasConversionLock,
	laggingProof,
	lockBoth,
	lockKinds,
	lockRun,
	lockSide,
	PAIRS,
	remine,
	settleLong,
	type ILockRun
} from './helpers/conversion-lock';

type State = 'confirmed' | 'unconfirmed';

describe('Asset conversion reorganisation guard (#2151 Step 5b, v1.1 item 1)', function () {
	this.timeout(180000);
	const s = scratch('conversion-reorg-guard-');
	after(() => s.release());

	/**
	 * A run whose giver is adopted: confirmed, or unconfirmed with a confirm
	 * that always throws. The highest tip the entry has seen is the headers'.
	 */
	async function adoptedRun(
		kind: (typeof PAIRS)[number],
		state: State
	): Promise<{ r: ILockRun; i: 0 | 1; tip: number }> {
		const r = await lockRun(s, kind);
		const i = r.G;
		if (state === 'confirmed') await adoptBoth(r);
		else {
			r.p.hosts[i].lockConfirm = (): never => {
				throw new Error('host busy');
			};
			await lockBoth(r, r.K);
			expect(adopted(r, i), 'adopted').to.equal(true);
			expect(confirmedRows(r, i), 'unconfirmed').to.deep.equal([]);
		}
		return { r, i, tip: r.chain.tipHeight };
	}

	/** What a stopped observation must leave as it was. */
	function snapshot(
		r: ILockRun,
		i: 0 | 1
	): { rows: string[]; confirms: number; sent: number } {
		return {
			rows: lockKinds(r, i),
			confirms: callsOf(r, i, 'confirmConversionFunding').length,
			sent: r.p.link.sent.length
		};
	}

	/** Nothing written, and for the unconfirmed entry no settled; the entry still observes. */
	async function expectStopped(
		r: ILockRun,
		i: 0 | 1,
		state: State,
		before: { rows: string[]; confirms: number; sent: number },
		tip: number
	): Promise<void> {
		expect(lockKinds(r, i), 'nothing written').to.deep.equal(before.rows);
		expect(
			hasConversionLock(r.p.managers[i], r.p.id, r.cand),
			'the ' + state + ' entry'
		).to.equal(true);
		if (state === 'unconfirmed') {
			expect(
				callsOf(r, i, 'confirmConversionFunding').length,
				'no settled: no confirm asked'
			).to.equal(before.confirms);
			expect(anyLockedSent(r, i, before.sent), 'no splice_locked').to.equal(0);
		}
		// The entry still observes: a re-mine at the highest tip reconciles.
		remine(r);
		expect(await lockSide(r, i, { tip })).to.equal('ok');
		expect(lockKinds(r, i).at(-1), 'then a re-mine writes it').to.equal(
			'reconcile'
		);
	}

	for (const kind of PAIRS)
		for (const state of ['confirmed', 'unconfirmed'] as const)
			describe(`${kind} parent (${DIRECTION[kind]}), ${state} entry`, () => {
				it('V1. a tip lower than the highest seen writes nothing, even with a lagging anchor on our block', async () => {
					const { r, i, tip } = await adoptedRun(kind, state);
					const before = snapshot(r, i);
					expect(
						await lockSide(r, i, {
							tip: tip - 1,
							prove: laggingProof(r, r.chain.hashAt(r.height), r.depth - 1)
						})
					).to.equal('ok');
					await expectStopped(r, i, state, before, tip);
				});

				it('V2. the same tip with fewer than lockDepth confirmations on our block writes nothing', async () => {
					const { r, i, tip } = await adoptedRun(kind, state);
					const before = snapshot(r, i);
					let proved = 0;
					const lagging = laggingProof(
						r,
						r.chain.hashAt(r.height),
						r.depth - 1
					);
					expect(
						await lockSide(r, i, {
							tip,
							prove: () => {
								proved++;
								return lagging();
							}
						})
					).to.equal('ok');
					expect(proved, 'the anchor was read').to.equal(1);
					await expectStopped(r, i, state, before, tip);
				});

				it('V3. one absence writes nothing', async () => {
					const { r, i, tip } = await adoptedRun(kind, state);
					const before = snapshot(r, i);
					expect(
						await lockSide(r, i, { tip: tip + 1, height: undefined })
					).to.equal('ok');
					await expectStopped(r, i, state, before, tip + 1);
				});

				it('V4. two absences at rising tips write reconcile at the second, and a second absence at the same tip does not', async () => {
					const { r, i, tip } = await adoptedRun(kind, state);
					const rows = lockKinds(r, i);
					await lockSide(r, i, { tip: tip + 1, height: undefined });
					expect(lockKinds(r, i), 'the first').to.deep.equal(rows);
					await lockSide(r, i, { tip: tip + 1, height: undefined });
					expect(lockKinds(r, i), 'again at the same tip').to.deep.equal(rows);
					expect(
						hasConversionLock(r.p.managers[i], r.p.id, r.cand),
						'the ' + state + ' entry'
					).to.equal(true);
					await lockSide(r, i, { tip: tip + 2, height: undefined });
					expect(lockKinds(r, i)).to.deep.equal([...rows, 'reconcile']);
				});

				it('V5. a good anchor between two absences clears the recorded tip', async () => {
					const { r, i, tip } = await adoptedRun(kind, state);
					const rows = lockKinds(r, i);
					await lockSide(r, i, { tip: tip + 1, height: undefined });
					r.chain.extend(tip + 2);
					expect(await lockSide(r, i, { tip: tip + 2 })).to.equal('ok');
					expect(lockKinds(r, i), 'the good anchor').to.deep.equal(rows);
					const mid = snapshot(r, i);
					await lockSide(r, i, { tip: tip + 3, height: undefined });
					await expectStopped(r, i, state, mid, tip + 3);
				});

				it(`V6. a different block writes reconcile at once${
					state === 'unconfirmed' ? ' (expected green: 5a B7)' : ''
				}`, async () => {
					const { r, i, tip } = await adoptedRun(kind, state);
					const rows = lockKinds(r, i);
					remine(r);
					expect(await lockSide(r, i, { tip })).to.equal('ok');
					expect(lockKinds(r, i)).to.deep.equal([...rows, 'reconcile']);
				});

				it("V7 (diff review D1). after a restart, two absences at rising tips below our own lock's tip write nothing", async () => {
					const { r, i } = await adoptedRun(kind, state);
					await r.p.restart(i);
					r.p.managers[i].restoreFinalOpeningBroadcasts();
					await settleLong(r.p);
					expect(
						hasConversionLock(r.p.managers[i], r.p.id, r.cand),
						'registered at the start'
					).to.equal(true);
					const rows = lockKinds(r, i);
					// A server still syncing: below our lock block, which our local
					// row proves the chain passed at lockDepth.
					await lockSide(r, i, { tip: r.height - 2, height: undefined });
					await lockSide(r, i, { tip: r.height - 1, height: undefined });
					expect(lockKinds(r, i), 'nothing written').to.deep.equal(rows);
				});
			});

	for (const kind of PAIRS)
		it(`V8 (diff review D2, ${kind} parent). one absence after the adoption writes nothing, whatever was absent before it`, async () => {
			const r = await lockRun(s, kind);
			const i = r.G;
			const tip = r.chain.tipHeight;
			// The candidate in the mempool before any lock: an absence.
			expect(
				await lockSide(r, i, { tip, height: undefined }),
				'the early absence'
			).to.equal('ok');
			expect(lockKinds(r, i), 'nothing written').to.deep.equal([]);
			await adoptBoth(r);
			expect(adopted(r, i), 'adopted').to.equal(true);
			const rows = lockKinds(r, i);
			expect(
				await lockSide(r, i, { tip: tip + 1, height: undefined })
			).to.equal('ok');
			expect(lockKinds(r, i), 'one absence writes nothing').to.deep.equal(rows);
		});
});
