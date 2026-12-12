/**
 * #2151 Step 7 (contract 4.2 step 4, 4.3 and section 11, file X): an exit
 * requested, each side restored from a source taken before the request,
 * against a plain restart of the same side. The open selects the exit as
 * a restart does, so the restore's start broadcasts the same exit and the
 * row's `exitRequested` and `conversionExit` come back as the restart's.
 * - a force close on a released candidate's branch (the conversion scope
 *   reads), both parents, each side;
 * - a force close on a plain channel with no conversion, each side;
 * - a force close on a plain channel with no update, from a source older
 *   than its last reconnect (the repair's selection runs on the forward
 *   view of the promises, as the open's);
 * - the same on a released plain parent with no update, from a frame
 *   taken at the build.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import type { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import {
	conversionPair,
	PAIR_HEIGHT,
	STUB_COIN
} from './helpers/conversion-managers';
import { payAndSettle, PAIRS } from './helpers/conversion-lock';
import {
	candidateConfirmed,
	exitOn,
	forceExit,
	releasedPair,
	report,
	type IExitPair
} from './helpers/conversion-two-exits';
import {
	expectAsRestart,
	frameAtBuild,
	releasedFeed,
	restoreState,
	takeSource,
	type IStateReport,
	type IStateRun
} from './helpers/conversion-restore';

interface IExitView {
	exitToBroadcast: string;
	exitRequested: unknown;
	conversionExit: string;
}

/** The outpoint an exit spends: the branch it closes. */
function spentBy(raw: Buffer): string {
	const input = Transaction.fromBuffer(raw).ins[0];
	return Buffer.from(input.hash).reverse().toString('hex') + ':' + input.index;
}

/**
 * The started side's exit, by the outpoint it spends (an asset exit's
 * bytes are signed again at each start): the exit the start broadcasts and
 * the row's two fields.
 */
function exitView(store: SqliteStorage, id: string, exit: Buffer): IExitView {
	const o = store.loadFinalDaemonOpening(id);
	const signing = (
		store as unknown as {
			finalOpeningRecord(id: string): {
				nonces: {
					signing?: { exitRequested?: unknown; conversionExit?: string };
				};
			} | null;
		}
	).finalOpeningRecord(id)?.nonces.signing;
	const named = (raw: Buffer): string =>
		spentBy(raw) === spentBy(exit) ? 'the requested exit' : 'another exit';
	return {
		exitToBroadcast: o?.exitToBroadcast ? named(o.exitToBroadcast) : 'none',
		exitRequested: signing?.exitRequested ?? null,
		conversionExit:
			signing?.conversionExit === undefined
				? 'absent'
				: named(Buffer.from(signing.conversionExit, 'hex'))
	};
}

/**
 * The restored start's exit, equal to the plain restart's (the state
 * proof's continuation): requested, broadcast, and the branch requested.
 */
function expectExit(r: IStateReport, conversionExit: string): void {
	const after = r.restore.after as unknown as { exit: IExitView };
	expect(after.exit.exitRequested, 'exitRequested').to.equal(true);
	expect(after.exit.exitToBroadcast, 'the branch').to.equal(
		'the requested exit'
	);
	expect(after.exit.conversionExit, 'conversionExit').to.equal(conversionExit);
}

/**
 * The start's reports after the candidate confirmed: the tip, the startup
 * restore and, on the asset pair, the opening's anchor, then the candidate
 * at its height with the parent's coin gone, as candidateConfirmed reported
 * it before the restart. releasedFeed's parent at a height would instead
 * re-request the parent's exit at the start (two-exits-2 E3b), in the
 * restart as in the restore.
 */
function candidateFeed(x: IExitPair): (i: 0 | 1) => void {
	return (i: 0 | 1): void => {
		const m = x.p.managers[i];
		m.handleNewBlock(PAIR_HEIGHT);
		m.restoreFinalOpeningBroadcasts();
		if (x.kind === 'asset')
			m.observeAssetOpeningAnchor(x.p.id, true, undefined, PAIR_HEIGHT);
		candidateConfirmed(x, i);
	};
}

describe('Restore by type: a requested exit restored from before the request (#2151 Step 7, file X)', function () {
	this.timeout(240000);
	afterEach(() => {
		STUB_COIN.salt = '';
	});

	for (const kind of PAIRS)
		for (const who of ['giver', 'taker'] as const)
			it(`a force close on a released candidate's branch, ${kind} parent, the ${who} restored from a snapshot before it`, async () => {
				const r = await restoreState(
					`exit-candidate-${kind}-${who}`,
					async (s) => {
						const x = await releasedPair(s, kind);
						const i = who === 'giver' ? x.G : x.K;
						const snap = await takeSource(x.p, i, 'snapshot', s.dir());
						candidateConfirmed(x, i);
						const forced = forceExit(x, i);
						expect(forced, 'fixture: the force close').to.deep.include({
							ok: true,
							branch: 'candidate'
						});
						const chosen = exitOn(x, i, x.cand);
						return {
							p: x.p,
							roles: {
								[x.p.fundingTxid]: 'opening',
								[x.parent]: 'parent',
								[x.cand]: 'cand'
							},
							steps: [{ side: i, source: snap }],
							feed: candidateFeed(x),
							reconnect: false,
							after: async (): Promise<Record<string, unknown>> => ({
								exit: exitView(x.p.stores[i], x.p.id, chosen)
							})
						} satisfies IStateRun;
					}
				);
				expectAsRestart(r, { types: [kind] });
				expectExit(r, 'the requested exit');
			});

	for (const side of [0, 1] as const)
		it(`a force close on a plain channel with no conversion, side ${side} restored from a snapshot before it`, async () => {
			const r = await restoreState('exit-plain-' + side, async (s) => {
				const p = await conversionPair(s, 'plain');
				await payAndSettle({ p }, 0, 'before');
				const snap = await takeSource(p, side, 'snapshot', s.dir());
				const exit = p.stores[side].requestFinalOpeningExit(p.id);
				return {
					p,
					roles: { [p.fundingTxid]: 'opening' },
					steps: [{ side, source: snap }],
					feed: (i: 0 | 1): void => {
						p.managers[i].handleNewBlock(600_000);
						p.managers[i].restoreFinalOpeningBroadcasts();
					},
					reconnect: false,
					after: async (): Promise<Record<string, unknown>> => ({
						exit: exitView(p.stores[side], p.id, exit)
					})
				} satisfies IStateRun;
			});
			expectAsRestart(r, { types: ['plain'] });
			expectExit(r, 'absent');
		});

	it('a force close on a plain channel with no update, from a snapshot older than its last reconnect: the repair commits and the start broadcasts the exit', async () => {
		const r = await restoreState('exit-stale-promise', async (s) => {
			const p = await conversionPair(s, 'plain');
			const snap = await takeSource(p, 0, 'snapshot', s.dir());
			// A restart of side 0: its reconnect advances both promises on the device.
			await p.restart(0);
			const exit = p.stores[0].requestFinalOpeningExit(p.id);
			return {
				p,
				roles: { [p.fundingTxid]: 'opening' },
				steps: [{ side: 0, source: snap }],
				feed: (i: 0 | 1): void => {
					p.managers[i].handleNewBlock(600_000);
					p.managers[i].restoreFinalOpeningBroadcasts();
				},
				reconnect: false,
				after: async (): Promise<Record<string, unknown>> => ({
					exit: exitView(p.stores[0], p.id, exit)
				})
			} satisfies IStateRun;
		});
		expectAsRestart(r, { types: ['plain'] });
		expectExit(r, 'absent');
	});

	it('the same on a released plain parent with no update, from a frame taken at the build', async () => {
		const r = await restoreState('exit-stale-released', async (s, ev) => {
			const fh = frameAtBuild(() => s.dir(), ev.built);
			const x = await releasedPair(s, 'plain', { built: fh.built });
			const i = x.G;
			const exit = exitOn(x, i, x.parent);
			// The parent observed at depth: the force close takes its branch.
			report(x, i, x.parent, 600_000 - 10);
			const forced = forceExit(x, i);
			expect(forced, 'fixture: the force close').to.deep.include({
				ok: true,
				branch: 'parent'
			});
			return {
				p: x.p,
				roles: {
					[x.p.fundingTxid]: 'opening',
					[x.parent]: 'parent',
					[x.cand]: 'cand'
				},
				steps: [{ side: i, source: fh.frames[i]! }],
				feed: releasedFeed(x),
				reconnect: false,
				after: async (): Promise<Record<string, unknown>> => ({
					exit: exitView(x.p.stores[i], x.p.id, exit)
				})
			} satisfies IStateRun;
		});
		expectAsRestart(r, { types: ['plain'] });
		const after = r.restore.after as unknown as { exit: IExitView };
		expect(after.exit.exitToBroadcast).to.equal('the requested exit');
		expect(after.exit.exitRequested).to.equal(true);
	});
});
