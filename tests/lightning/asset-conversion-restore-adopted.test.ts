/**
 * #2151 Step 7 (contract section 11, file D): adopted and reconciled
 * conversions restored by their recorded type, against a plain restart.
 * - adopted with new-type updates both ways, each direction, then a deep
 *   reorganisation after the restore;
 * - a reconcile after a deep reorganisation (`stuckRun`), each direction;
 * - released and funded, both sides from frames taken at the state;
 * - the tables outside the four: a repair writes none of them.
 */
import { expect } from 'chai';
import Database from 'better-sqlite3';
import { createHash } from 'crypto';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { scratch } from './helpers/channel-type-pairs';
import { STUB_COIN } from './helpers/conversion-managers';
import {
	adoptBoth,
	confirmedRows,
	currentTypeOf,
	listingOf,
	lockRows,
	lockRun,
	lockRunOf,
	lockSide,
	payAndSettle,
	PAIRS,
	remine,
	type ILockRun
} from './helpers/conversion-lock';
import { kindsOf } from './helpers/conversion-funding';
import { cancelPair } from './helpers/conversion-cancel';
import {
	endedOf,
	stuckRun,
	stuckVerdict,
	type IStuckRun
} from './helpers/conversion-stuck';
import {
	clearCrashedTimers,
	expectAsRestart,
	feedOf,
	fileOf,
	frameAtBuild,
	releasedFeed,
	removeRows,
	restoreState,
	TABLES,
	takeSource,
	type IStateRun
} from './helpers/conversion-restore';

const listed = (r: ILockRun): unknown[] =>
	[0, 1].map((i) => {
		const l = listingOf(r, i as 0 | 1);
		return { state: l.state, htlcUsable: l.htlcUsable, htlcCount: l.htlcCount };
	});
const other = (kind: 'plain' | 'asset'): 'plain' | 'asset' =>
	kind === 'plain' ? 'asset' : 'plain';

describe('Restore by type: adopted and reconciled conversions (#2151 Step 7, file D)', function () {
	this.timeout(240000);
	afterEach(() => {
		STUB_COIN.salt = '';
	});

	for (const kind of PAIRS)
		it(`adopted-${kind}: adopted with new-type updates both ways, restored, then a deep reorganisation`, async () => {
			const r = await restoreState('adopted-' + kind, async (s, ev) => {
				const fh = frameAtBuild(() => s.dir(), ev.built);
				const run = await lockRun(s, kind, { built: fh.built });
				await adoptBoth(run);
				const pays = [
					await payAndSettle(run, run.G, 'new type 1'),
					await payAndSettle(run, run.K, 'new type 2')
				];
				const frameAt = await takeSource(run.p, run.K, 'frame', s.dir(), '-at');
				return {
					p: run.p,
					roles: {
						[run.p.fundingTxid]: 'opening',
						[run.parent]: 'parent',
						[run.cand]: 'cand'
					},
					steps: [
						{ side: run.G, source: fh.frames[run.G]! },
						{ side: run.K, source: frameAt }
					],
					feed: feedOf(
						run.p,
						() => run.chain.tipHeight,
						() => [[run.cand, run.height]]
					),
					after: async (): Promise<Record<string, unknown>> => {
						const before = {
							pays,
							types: [currentTypeOf(run, 0), currentTypeOf(run, 1)],
							listed: listed(run)
						};
						const pay = await payAndSettle(run, run.G, 'after restore');
						const mined = remine(run);
						const reorg: string[] = [];
						for (const i of [0, 1] as const)
							reorg.push(await lockSide(run, i, { report: false }));
						return {
							...before,
							payAfter: pay,
							remined: mined.before !== mined.after,
							reorg,
							lockKinds: [lockRows(run, 0), lockRows(run, 1)].map((rows) =>
								rows.map((x) => x.kind)
							),
							confirmed: [
								confirmedRows(run, 0).length,
								confirmedRows(run, 1).length
							],
							kinds: [kindsOf(run.p, 0), kindsOf(run.p, 1)],
							listedAfterReorg: listed(run),
							hostRetracts: run.p.hostLog
								.filter((c) => /retract/i.test(c.name))
								.map((c) => c.side + ':' + c.name)
						};
					}
				} satisfies IStateRun;
			});
			expectAsRestart(r, { types: [other(kind), other(kind)] });
			expect(r.restore.after?.payAfter).to.deep.equal({ fulfil: undefined });
			expect(r.restore.after?.remined).to.equal(true);
		});

	for (const kind of PAIRS)
		it(`reconciled-${kind}: a reconcile after a deep reorganisation, restored, then the stuck verdict`, async () => {
			const types: ('plain' | 'asset')[] = [];
			const r = await restoreState('reconciled-' + kind, async (s, ev) => {
				const fh = frameAtBuild(() => s.dir(), ev.built);
				const run: IStuckRun = await stuckRun(
					s,
					kind,
					{ built: fh.built },
					async (x) => {
						await payAndSettle(x, x.G, 'before the re-mine');
					}
				);
				const snap = await takeSource(run.p, run.K, 'snapshot', s.dir());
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
						{ side: run.K, source: snap }
					],
					feed: feedOf(
						run.p,
						() => run.chain.tipHeight,
						() => []
					),
					after: async (): Promise<Record<string, unknown>> => {
						const kinds = [kindsOf(run.p, 0), kindsOf(run.p, 1)];
						const l = listed(run);
						let verdict = 'ok';
						try {
							for (const i of [0, 1] as const) stuckVerdict(run, i);
						} catch (e) {
							verdict = (e as Error).message;
						}
						await new Promise((d) => setTimeout(d, 50));
						return {
							kinds,
							listed: l,
							verdict,
							ended: [endedOf(run, 0), endedOf(run, 1)].map((e) =>
								e.map((x) => x.cause)
							),
							kindsAfterVerdict: [kindsOf(run.p, 0), kindsOf(run.p, 1)]
						};
					}
				} satisfies IStateRun;
			});
			expectAsRestart(r, { types });
			expect(r.restore.after?.verdict).to.equal('ok');
		});

	it('released and funded, plain parent: both sides restored from frames taken at the state, then locked and adopted', async () => {
		const r = await restoreState(
			'released-plain-funded-frames-at',
			async (s, ev) => {
				const x = await cancelPair(s, 'plain', { built: ev.built });
				const dir = s.dir();
				const frames = [
					await takeSource(x.p, 0, 'frame', dir, '-at'),
					await takeSource(x.p, 1, 'frame', dir, '-at')
				];
				return {
					p: x.p,
					roles: {
						[x.p.fundingTxid]: 'opening',
						[x.parent]: 'parent',
						[x.cand]: 'cand'
					},
					steps: [
						{ side: x.G, source: frames[x.G] },
						{ side: x.K, source: frames[x.K] }
					],
					feed: releasedFeed(x),
					after: async (): Promise<Record<string, unknown>> => {
						let adopted = 'ok';
						try {
							const lr = await lockRunOf(x.p);
							await adoptBoth(lr);
						} catch (e) {
							adopted = (e as Error).message.split('\n')[0];
						}
						return { kinds: [kindsOf(x.p, 0), kindsOf(x.p, 1)], adopted };
					}
				} satisfies IStateRun;
			}
		);
		expectAsRestart(r, { types: ['plain', 'plain'] });
		expect(r.restore.after?.adopted).to.equal('ok');
	});

	it('the tables outside the four: none names the channel, and a repair of an adopted channel with payments writes none of them', async () => {
		STUB_COIN.salt = '';
		const s = scratch('restore-tables-');
		try {
			const run = await lockRun(s, 'plain');
			await adoptBoth(run);
			await payAndSettle(run, run.G, 'one');
			await payAndSettle(run, run.K, 'two');
			const i = run.G;
			const snap = await takeSource(run.p, i, 'snapshot', s.dir());
			const file = fileOf(run.p.stores[i]);
			const dump = (): Record<string, string> => {
				const db = new Database(file, { fileMustExist: true });
				try {
					const out: Record<string, string> = {};
					for (const { name } of db
						.prepare(
							"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
						)
						.all() as { name: string }[]) {
						if (TABLES.includes(name)) continue;
						const rows = db.prepare(`SELECT * FROM "${name}"`).all();
						out[name] = createHash('sha256')
							.update(
								JSON.stringify(rows, (_k, v) =>
									Buffer.isBuffer(v)
										? v.toString('hex')
										: typeof v === 'bigint'
										? v.toString()
										: v
								)
							)
							.digest('hex');
					}
					return out;
				} finally {
					db.close();
				}
			};
			// But for the names of the assets that a switch put in, which only
			// GET /channels shows: a channel is whole without them.
			const names = `"key":"final-assets/${run.p.id}/`;
			const naming = (): string[] => {
				const db = new Database(file, { fileMustExist: true });
				try {
					return (
						db
							.prepare(
								"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
							)
							.all() as { name: string }[]
					)
						.map((t) => t.name)
						.filter(
							(t) =>
								!TABLES.includes(t) &&
								(db.prepare(`SELECT * FROM "${t}"`).all() as unknown[])
									.map((row) =>
										JSON.stringify(row, (_k, v) =>
											Buffer.isBuffer(v)
												? v.toString('hex')
												: typeof v === 'bigint'
												? v.toString()
												: v
										)
									)
									.some((row) => row.includes(run.p.id) && !row.includes(names))
						);
				} finally {
					db.close();
				}
			};
			let before: Record<string, string> = {};
			let after: Record<string, string> = {};
			let named: string[] = [];
			let outcome = 'not run';
			let reopened = 'ok';
			const crash = {
				afterCrash: (): void => {
					run.p.stores[i].close();
					named = naming();
					before = dump();
					removeRows(file, run.p.id);
					try {
						SqliteStorage.repairAssetSpliceChannel(
							file,
							run.p.bindings![i],
							snap.file,
							run.p.id
						);
						outcome = 'ok';
					} catch (e) {
						outcome = (e as Error).message;
					}
					after = dump();
					run.p.stores[i] = SqliteStorage.openFinalWallet(
						file,
						run.p.bindings![i]
					);
				}
			};
			try {
				clearCrashedTimers(run.p.managers[i]);
				run.p.crash(i, crash);
			} catch (e) {
				reopened = (e as Error).message;
			}
			expect(outcome, 'the repair').to.equal('ok');
			expect(reopened, 'the open').to.equal('ok');
			// No table outside the four names the channel (the probe's finding),
			// so the four are the whole channel a repair puts back.
			expect(named, 'tables outside the four naming the channel').to.deep.equal(
				[]
			);
			expect(outcome).to.equal('ok');
			expect(after).to.deep.equal(before);
		} finally {
			s.release();
		}
	});
});
