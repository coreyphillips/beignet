/**
 * #2151 Step 7 (contract section 11, file R): a conversion pending before
 * its release, and a released conversion, unfunded and funded, each side
 * first, both parents, restored against a plain restart of the same side.
 * The first side restored takes a frame from before the conversion, the
 * second a snapshot at the state; the continuation is the conversion's
 * own (a later conversion, or the lock, adoption and a payment in the new
 * type).
 */
import { expect } from 'chai';
import { abandoned, never, PAIR_HEIGHT } from './helpers/conversion-managers';
import {
	adoptBoth,
	confirmFunding,
	currentTypeOf,
	lockRunOf,
	payAndSettle,
	PAIRS,
	startAgain
} from './helpers/conversion-lock';
import {
	fundingPair,
	giverSide,
	kindsOf,
	startFunding
} from './helpers/conversion-funding';
import { cancelPair, castsOf } from './helpers/conversion-cancel';
import { settleLong } from './helpers/conversion-two-exits';
import {
	expectAsRestart,
	feedOf,
	frameAtBuild,
	releasedFeed,
	restoreState,
	takeSource,
	type IStateRun
} from './helpers/conversion-restore';

describe('Restore by type: a pending and a released conversion (#2151 Step 7, file R)', function () {
	this.timeout(240000);

	for (const kind of PAIRS)
		it(`${kind} parent: pending before the release, then a later conversion releases`, async () => {
			const r = await restoreState('pending-' + kind, async (s, ev) => {
				const fh = frameAtBuild(() => s.dir(), ev.built);
				const p = await fundingPair(s, kind, {
					built: fh.built,
					fundingSigner: () => never()
				});
				const G = giverSide(p);
				const K = (1 - G) as 0 | 1;
				await startFunding(p, 0);
				await settleLong(p);
				expect(kindsOf(p, G), 'fixture: the giver retained').to.include(
					'conversion-exits'
				);
				expect(kindsOf(p, G), 'fixture: no release').to.not.include(
					'conversion-released'
				);
				const snap = await takeSource(p, K, 'snapshot', s.dir());
				return {
					p,
					roles: { [p.fundingTxid]: 'opening' },
					steps: [
						{ side: G, source: fh.frames[G]! },
						{ side: K, source: snap }
					],
					feed: feedOf(
						p,
						() => PAIR_HEIGHT,
						() => []
					),
					after: async (): Promise<Record<string, unknown>> => {
						const told = [abandoned(p, 0).length, abandoned(p, 1).length];
						for (const h of p.hosts) h.fundingSigner = 'sign';
						const later = await startAgain(p, ' later');
						return {
							kindsAtEnd: [kindsOf(p, 0), kindsOf(p, 1)],
							abandonTold: told,
							laterStartError: later.run.start.error,
							laterKinds: later.kinds,
							laterErrors: later.errors
						};
					}
				} satisfies IStateRun;
			});
			expectAsRestart(r, { types: [kind, kind] });
			expect(r.restore.after?.laterStartError).to.equal(undefined);
		});

	for (const kind of PAIRS)
		for (const shape of ['taker-held', 'released'] as const)
			for (const first of ['giver', 'taker'] as const) {
				const state = `released-${kind}-${
					shape === 'taker-held' ? 'unfunded' : 'funded'
				}-${first}-first`;
				it(`${state}: restored, then locked, adopted and paid in the new type`, async () => {
					const r = await restoreState(state, async (s, ev) => {
						const fh = frameAtBuild(() => s.dir(), ev.built);
						const x = await cancelPair(s, kind, { built: fh.built }, { shape });
						if (shape === 'taker-held') {
							// The taker's packet never reaches the giver.
							x.p.link.clearRules();
							x.p.link.held.splice(0);
						}
						const A = first === 'giver' ? x.G : x.K;
						const B = (1 - A) as 0 | 1;
						const snap = await takeSource(x.p, B, 'snapshot', s.dir());
						return {
							p: x.p,
							roles: {
								[x.p.fundingTxid]: 'opening',
								[x.parent]: 'parent',
								[x.cand]: 'cand'
							},
							steps: [
								{ side: A, source: fh.frames[A]! },
								{ side: B, source: snap }
							],
							feed: releasedFeed(x),
							after: async (): Promise<Record<string, unknown>> => {
								const atEnd = [kindsOf(x.p, x.G), kindsOf(x.p, x.K)];
								const casts = [
									castsOf(x, x.G, x.cand),
									castsOf(x, x.K, x.cand)
								];
								let adopted = 'ok';
								let pay: unknown;
								try {
									const lr = await lockRunOf(x.p);
									await adoptBoth(lr);
									// The start's reports of the record's funding, as after a restart.
									for (const m of lr.p.managers) {
										m.handleNewBlock(lr.chain.tipHeight);
										m.restoreFinalOpeningBroadcasts();
									}
									confirmFunding(lr.p, lr.cand, lr.height);
									// The adoption drops a connection reestablished while released,
									// so the next reestablish renews the nonces in the new type. A
									// node's peer manager redials it; this pair does not, so the
									// test reconnects.
									lr.p.disconnect();
									await lr.p.reconnect();
									await settleLong(lr.p);
									pay = await payAndSettle(lr, lr.G, 'new type');
								} catch (e) {
									adopted = (e as Error).message.split('\n')[0];
								}
								return {
									kindsAfterRestarts: atEnd,
									candidateBroadcasts: casts,
									adopted,
									types: [currentTypeOf(x, 0), currentTypeOf(x, 1)],
									pay
								};
							}
						} satisfies IStateRun;
					});
					expectAsRestart(r, { types: [kind, kind] });
					expect(r.restore.after?.adopted).to.equal('ok');
					expect(r.restore.after?.pay).to.deep.equal({ fulfil: undefined });
				});
			}
});
