/**
 * #2151 Step 7 (contract section 11, file E): each ended state of a
 * released conversion, both parents, restored against a plain restart:
 * reverted (6a), parent closed and stuck (6c2), and bumped with
 * `localOutputs` (6c3, the giver's child). The giver is restored from a
 * frame taken before the conversion; the taker from a snapshot holding a
 * shorter `conversion` prefix, taken before the end rows, so the end rows
 * come back authenticated from the device. One tampered end row is
 * refused.
 */
import { expect } from 'chai';
import path from 'path';
import fs from 'fs';
import Database from 'better-sqlite3';
import * as bitcoin from 'bitcoinjs-lib';
import { writeBackupMac } from '../../src/cli/backup-mac';
import { PAIR_HEIGHT, STUB_COIN } from './helpers/conversion-managers';
import {
	currentTypeOf,
	listingOf,
	PAIRS,
	startAgain,
	type ILockRun
} from './helpers/conversion-lock';
import { kindsOf } from './helpers/conversion-funding';
import { cancelPair, castsOf } from './helpers/conversion-cancel';
import { revertBoth } from './helpers/conversion-revert';
import {
	closeLadder,
	endedOf,
	parentClosedRows,
	stuckRun,
	stuckVerdict,
	type IStuckRun
} from './helpers/conversion-stuck';
import {
	bumped,
	bumpPair,
	localOutputsOf,
	recordedChild
} from './helpers/conversion-bump';
import { exitOn, type IExitPair } from './helpers/conversion-two-exits';
import { scratch } from './helpers/channel-type-pairs';
import {
	expectAsRestart,
	feedOf,
	fileOf,
	frameAtBuild,
	MAC,
	releasedFeed,
	repairFrom,
	restoreState,
	takeSource,
	type ISource,
	type IStateRun
} from './helpers/conversion-restore';

const T = PAIR_HEIGHT + 10;
const listed = (x: Pick<IExitPair, 'p'>): unknown[] =>
	[0, 1].map((i) => listingOf(x, i as 0 | 1).state);
const ended = (x: IExitPair): unknown[] =>
	[0, 1].map((i) => {
		try {
			return endedOf(x, i as 0 | 1).map(
				(e) => e.cause + (e.told ? '+told' : '')
			);
		} catch (e) {
			return (e as Error).message;
		}
	});
const shorter = (early: ISource, late: number): void => {
	expect(early.counts!.conversion, 'a shorter conversion prefix').to.be.below(
		late
	);
};
const conversionCount = (x: IExitPair, i: 0 | 1): number =>
	kindsOf(x.p, i).length;

describe('Restore by type: ended conversions (#2151 Step 7, file E)', function () {
	this.timeout(240000);
	afterEach(() => {
		STUB_COIN.salt = '';
	});

	for (const kind of PAIRS) {
		it(`reverted-${kind}: restored with the end rows from the device, then a later conversion releases`, async () => {
			const types: ('plain' | 'asset')[] = [];
			const r = await restoreState('reverted-' + kind, async (s, ev) => {
				const fh = frameAtBuild(() => s.dir(), ev.built);
				const x = await cancelPair(s, kind, { built: fh.built });
				const early = await takeSource(x.p, x.K, 'snapshot', s.dir());
				await revertBoth(x);
				shorter(early, conversionCount(x, x.K));
				types.splice(0, 2, currentTypeOf(x, x.G), currentTypeOf(x, x.K));
				return {
					p: x.p,
					roles: {
						[x.p.fundingTxid]: 'opening',
						[x.parent]: 'parent',
						[x.cand]: 'cand'
					},
					steps: [
						{ side: x.G, source: fh.frames[x.G]! },
						{ side: x.K, source: early }
					],
					feed: releasedFeed(x),
					after: async (): Promise<Record<string, unknown>> => {
						const out: Record<string, unknown> = {
							kinds: [kindsOf(x.p, x.G), kindsOf(x.p, x.K)],
							listed: listed(x),
							ended: ended(x)
						};
						const later = await startAgain(x.p, ' after revert');
						return {
							...out,
							laterStartError: later.run.start.error,
							laterKinds: later.kinds,
							laterErrors: later.errors
						};
					}
				} satisfies IStateRun;
			});
			expectAsRestart(r, { types });
			expect(r.restore.after?.laterStartError).to.equal(undefined);
		});

		it(`parent-closed-${kind}: restored with the end rows from the device`, async () => {
			const types: ('plain' | 'asset')[] = [];
			const r = await restoreState('parent-closed-' + kind, async (s, ev) => {
				const fh = frameAtBuild(() => s.dir(), ev.built);
				const x = await cancelPair(s, kind, { built: fh.built });
				const early = await takeSource(x.p, x.K, 'snapshot', s.dir());
				const close = bitcoin.Transaction.fromBuffer(exitOn(x, x.K, x.parent));
				await closeLadder(x, close, T + 1, [1, 6]);
				for (const i of [0, 1] as const)
					expect(
						parentClosedRows(x, i),
						'fixture: side ' + i + "'s row"
					).to.have.length(1);
				shorter(early, conversionCount(x, x.K));
				types.splice(0, 2, currentTypeOf(x, x.G), currentTypeOf(x, x.K));
				return {
					p: x.p,
					roles: {
						[x.p.fundingTxid]: 'opening',
						[x.parent]: 'parent',
						[x.cand]: 'cand',
						[close.getId()]: 'close'
					},
					steps: [
						{ side: x.G, source: fh.frames[x.G]! },
						{ side: x.K, source: early }
					],
					feed: (i: 0 | 1): void => {
						releasedFeed(x)(i);
						x.p.managers[i].handleNewBlock(T + 6);
					},
					after: async (): Promise<Record<string, unknown>> => ({
						kinds: [kindsOf(x.p, x.G), kindsOf(x.p, x.K)],
						listed: listed(x),
						ended: ended(x),
						parentClosed: [
							parentClosedRows(x, 0).length,
							parentClosedRows(x, 1).length
						],
						candCasts: [castsOf(x, 0, x.cand), castsOf(x, 1, x.cand)]
					})
				} satisfies IStateRun;
			});
			expectAsRestart(r, { types });
		});

		it(`stuck-${kind}: restored with the reconcile and stuck rows from the device`, async () => {
			const types: ('plain' | 'asset')[] = [];
			const r = await restoreState('stuck-' + kind, async (s, ev) => {
				const fh = frameAtBuild(() => s.dir(), ev.built);
				let early!: ISource;
				const run: IStuckRun = await stuckRun(
					s,
					kind,
					{ built: fh.built },
					async (x) => {
						early = await takeSource(x.p, x.K, 'snapshot', s.dir());
					}
				);
				for (const i of [0, 1] as const) stuckVerdict(run, i);
				await new Promise((d) => setTimeout(d, 50));
				shorter(early, conversionCount(run, run.K));
				types.splice(
					0,
					2,
					currentTypeOf(run, run.G),
					currentTypeOf(run, run.K)
				);
				return {
					p: run.p,
					roles: {
						[run.p.fundingTxid]: 'opening',
						[run.parent]: 'parent',
						[run.cand]: 'cand'
					},
					steps: [
						{ side: run.G, source: fh.frames[run.G]! },
						{ side: run.K, source: early }
					],
					feed: feedOf(
						run.p,
						() => (run as ILockRun).chain.tipHeight,
						() => []
					),
					after: async (): Promise<Record<string, unknown>> => ({
						kinds: [kindsOf(run.p, 0), kindsOf(run.p, 1)],
						listed: listed(run),
						ended: ended(run)
					})
				} satisfies IStateRun;
			});
			expectAsRestart(r, { types });
		});

		it(`bumped-${kind}: restored with localOutputs, the giver's child rebroadcast as at a restart`, async () => {
			const types: ('plain' | 'asset')[] = [];
			const r = await restoreState('bumped-' + kind, async (s, ev) => {
				const fh = frameAtBuild(() => s.dir(), ev.built);
				const x = await bumpPair(s, kind, { built: fh.built });
				const early = await takeSource(x.p, x.K, 'snapshot', s.dir());
				await bumped(x, x.G);
				const child = recordedChild(x, x.G);
				types.splice(0, 2, currentTypeOf(x, x.G), currentTypeOf(x, x.K));
				return {
					p: x.p,
					roles: {
						[x.p.fundingTxid]: 'opening',
						[x.parent]: 'parent',
						[x.cand]: 'cand',
						[child.getId()]: 'child'
					},
					steps: [
						{ side: x.G, source: fh.frames[x.G]! },
						{ side: x.K, source: early }
					],
					feed: releasedFeed(x),
					after: async (): Promise<Record<string, unknown>> => ({
						kinds: [kindsOf(x.p, x.G), kindsOf(x.p, x.K)],
						localOutputs: [localOutputsOf(x, x.G), localOutputsOf(x, x.K)],
						childCasts: [
							castsOf(x, 0, child.getId()),
							castsOf(x, 1, child.getId())
						],
						listed: listed(x)
					})
				} satisfies IStateRun;
			});
			expectAsRestart(r, { types });
		});
	}

	it('a tampered end row in a snapshot is refused: "Backup conversion history differs from the original device"', async () => {
		const s = scratch('restore-ended-tampered-');
		try {
			const x = await cancelPair(s, 'plain', {});
			await revertBoth(x);
			const i = x.K;
			const file = path.join(s.dir(), 'tampered.db');
			await x.p.stores[i].backup(file);
			const db = new Database(file);
			try {
				const row = db
					.prepare(
						"SELECT rowid AS r, record FROM final_lifecycle_log WHERE scope='conversion' AND channel_id=? ORDER BY sequence DESC LIMIT 1"
					)
					.get(x.p.id) as { r: number; record: string };
				const at = Math.floor(row.record.length / 2);
				db.prepare('UPDATE final_lifecycle_log SET record=? WHERE rowid=?').run(
					row.record.slice(0, at) +
						(row.record[at] === 'a' ? 'b' : 'a') +
						row.record.slice(at + 1),
					row.r
				);
			} finally {
				db.close();
			}
			await writeBackupMac(MAC, file);
			const store = x.p.stores[i];
			const wallet = fileOf(store);
			store.close();
			let outcome = 'ok';
			try {
				await repairFrom(
					wallet,
					x.p.bindings![i],
					{ kind: 'snapshot', file },
					x.p.id
				);
			} catch (e) {
				outcome = (e as Error).message;
			}
			expect(outcome).to.equal(
				'Backup conversion history differs from the original device'
			);
			expect(fs.existsSync(wallet)).to.equal(true);
		} finally {
			s.release();
		}
	});
});
