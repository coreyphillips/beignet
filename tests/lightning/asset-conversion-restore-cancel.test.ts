/**
 * #2151 Step 7 (contract section 11, file C; review SHOULD 1): the 6c1
 * end rows and one side locked, both parents, each restored from a frame
 * taken before the row, against a plain restart of the same side: the
 * cancel's rebroadcast, the rows, the lock entry and the continuation
 * equal.
 * - cancelled by the operator, the cancel in the mempool;
 * - the giver's timeout (`conversion-unanswered`, then
 *   `conversion-cancelled` with cause `timeout`);
 * - the cancel's conflict confirmed 6 deep;
 * - one side locked (its `conversion-lock` written, the peer's not).
 */
import { expect } from 'chai';
import { STUB_COIN } from './helpers/conversion-managers';
import {
	adoptBoth,
	lockRows,
	lockRun,
	lockSide,
	payAndSettle,
	PAIRS
} from './helpers/conversion-lock';
import { kindsOf } from './helpers/conversion-funding';
import {
	cancelled,
	cancelPair,
	cancelRows,
	castsOf,
	recordedCancel,
	until
} from './helpers/conversion-cancel';
import {
	CONFLICT_HEIGHT,
	factsOf,
	verdictOn
} from './helpers/conversion-conflict';
import { settleLong, type IExitPair } from './helpers/conversion-two-exits';
import {
	expectAsRestart,
	feedOf,
	frameAtBuild,
	releasedFeed,
	restoreState,
	type IStateRun
} from './helpers/conversion-restore';

const kindsBoth = (x: Pick<IExitPair, 'p'>): string[][] => [
	kindsOf(x.p, 0),
	kindsOf(x.p, 1)
];

describe('Restore by type: cancelled, timed out, conflicted and half-locked conversions (#2151 Step 7, file C)', function () {
	this.timeout(240000);
	afterEach(() => {
		STUB_COIN.salt = '';
	});

	for (const kind of PAIRS) {
		it(`${kind} parent: cancelled by the operator, the cancel in the mempool`, async () => {
			const r = await restoreState('cancelled-' + kind, async (s, ev) => {
				const fh = frameAtBuild(() => s.dir(), ev.built);
				const x = await cancelPair(s, kind, { built: fh.built });
				await cancelled(x, x.G);
				const cancel = recordedCancel(x, x.G);
				return {
					p: x.p,
					roles: {
						[x.p.fundingTxid]: 'opening',
						[x.parent]: 'parent',
						[x.cand]: 'cand',
						[cancel.getId()]: 'cancel'
					},
					steps: [{ side: x.G, source: fh.frames[x.G]! }],
					feed: releasedFeed(x),
					after: async (): Promise<Record<string, unknown>> => ({
						kinds: kindsBoth(x),
						cancelCasts: [
							castsOf(x, 0, cancel.getId()),
							castsOf(x, 1, cancel.getId())
						],
						cancels: cancelRows(x, x.G).map((row) => row.cause)
					})
				} satisfies IStateRun;
			});
			expectAsRestart(r, { types: [kind] });
			expect(
				(r.restore.after?.kinds as string[][])[r.restore.restarts[0].side]
			).to.include('conversion-cancelled');
		});

		it(`${kind} parent: the giver's timeout, unanswered then cancelled`, async () => {
			const r = await restoreState('timeout-' + kind, async (s, ev) => {
				const fh = frameAtBuild(() => s.dir(), ev.built);
				const x = await cancelPair(
					s,
					kind,
					{ built: fh.built },
					{ shape: 'unreleased', giverReplyMs: 100 }
				);
				expect(
					await until(x, (): boolean => cancelRows(x, x.G).length === 1),
					'fixture: the giver cancels'
				).to.equal(true);
				expect(kindsOf(x.p, x.G), 'fixture: unanswered').to.include(
					'conversion-unanswered'
				);
				const cancel = recordedCancel(x, x.G);
				return {
					p: x.p,
					roles: {
						[x.p.fundingTxid]: 'opening',
						[x.parent]: 'parent',
						[x.cand]: 'cand',
						[cancel.getId()]: 'cancel'
					},
					steps: [{ side: x.G, source: fh.frames[x.G]! }],
					feed: releasedFeed(x),
					after: async (): Promise<Record<string, unknown>> => ({
						kinds: kindsBoth(x),
						cancelCasts: [
							castsOf(x, 0, cancel.getId()),
							castsOf(x, 1, cancel.getId())
						],
						causes: cancelRows(x, x.G).map((row) => row.cause)
					})
				} satisfies IStateRun;
			});
			expectAsRestart(r, { types: [kind] });
			expect(r.restore.after?.causes).to.deep.equal(['timeout']);
		});

		it(`${kind} parent: the cancel's conflict confirmed 6 deep`, async () => {
			const r = await restoreState('conflict-' + kind, async (s, ev) => {
				const fh = frameAtBuild(() => s.dir(), ev.built);
				const x = await cancelPair(s, kind, { built: fh.built });
				await cancelled(x, x.G);
				const cancel = recordedCancel(x, x.G);
				verdictOn(x, x.G, cancel.getId(), factsOf(x, x.G).localInputs[0]);
				await new Promise((d) => setTimeout(d, 20));
				x.p.managers[x.G].handleNewBlock(CONFLICT_HEIGHT + 5);
				await new Promise((d) => setTimeout(d, 20));
				expect(kindsOf(x.p, x.G), 'fixture: the conflict').to.include(
					'conversion-conflict'
				);
				return {
					p: x.p,
					roles: {
						[x.p.fundingTxid]: 'opening',
						[x.parent]: 'parent',
						[x.cand]: 'cand',
						[cancel.getId()]: 'cancel'
					},
					steps: [{ side: x.G, source: fh.frames[x.G]! }],
					feed: (i: 0 | 1): void => {
						releasedFeed(x)(i);
						x.p.managers[i].handleNewBlock(CONFLICT_HEIGHT + 5);
					},
					after: async (): Promise<Record<string, unknown>> => ({
						kinds: kindsBoth(x),
						cancelCasts: [
							castsOf(x, 0, cancel.getId()),
							castsOf(x, 1, cancel.getId())
						]
					})
				} satisfies IStateRun;
			});
			expectAsRestart(r, { types: [kind] });
		});

		it(`${kind} parent: one side locked, then the other locks and both adopt`, async () => {
			const r = await restoreState('locked-one-' + kind, async (s, ev) => {
				const fh = frameAtBuild(() => s.dir(), ev.built);
				const run = await lockRun(s, kind, { built: fh.built });
				// The taker's splice_locked never reaches the giver.
				run.p.link.hold({ from: run.K, name: 'SPLICE_LOCKED' });
				expect(await lockSide(run, run.K), 'fixture: the taker locks').to.equal(
					'ok'
				);
				expect(lockRows(run, run.K), 'fixture: its lock row').to.have.length(1);
				expect(
					lockRows(run, run.G),
					'fixture: the giver has none'
				).to.have.length(0);
				return {
					p: run.p,
					roles: {
						[run.p.fundingTxid]: 'opening',
						[run.parent]: 'parent',
						[run.cand]: 'cand'
					},
					steps: [{ side: run.K, source: fh.frames[run.K]! }],
					feed: feedOf(
						run.p,
						() => run.chain.tipHeight,
						() => [[run.cand, run.height]]
					),
					after: async (): Promise<Record<string, unknown>> => {
						const locks = [lockRows(run, 0), lockRows(run, 1)].map((rows) =>
							rows.map((x) => x.kind)
						);
						run.p.link.clearRules();
						run.p.link.held.splice(0);
						let adopted = 'ok';
						let pay: unknown;
						try {
							await adoptBoth(run);
							// The adoption drops a connection reestablished while released,
							// so the next reestablish renews the nonces in the new type. A
							// node's peer manager redials it; this pair does not, so the
							// test reconnects.
							run.p.disconnect();
							await run.p.reconnect();
							await settleLong(run.p);
							pay = await payAndSettle(run, run.G, 'after the lock');
						} catch (e) {
							adopted = (e as Error).message.split('\n')[0];
						}
						return { locks, adopted, pay, kinds: kindsBoth(run) };
					}
				} satisfies IStateRun;
			});
			expectAsRestart(r, { types: [kind] });
			expect(r.restore.after?.adopted).to.equal('ok');
			expect(r.restore.after?.pay).to.deep.equal({ fulfil: undefined });
		});
	}
});
