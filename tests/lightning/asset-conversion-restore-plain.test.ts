/**
 * #2151 Step 7 (contract sections 1 and 11, file A): a plain channel of a
 * generation 6 wallet restores by its type, against a plain restart of the
 * same side, and F1 at open moves a plain opening's reconnect promises
 * forward to the device's, never backward.
 * - P1 to P5: idle, fresh (sources older than the last reconnect), an HTLC
 *   in flight either side first, and two plain eras in one update log;
 * - P6: the crash window between the device's reconnect advance and the
 *   wallet's row (fact 6), on each side, and on a generation 2 pair;
 * - P7: an open with equal promises writes no row bytes;
 * - P8: a row ahead of or beside the device is left to today's checks:
 *   that channel alone is held, a second channel of the wallet pays.
 */
import { expect } from 'chai';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { encryptValue, hkdfKey } from '../../src/lightning/storage/encryption';
import { LightningNode } from '../../src/lightning/node/lightning-node';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import type { FinalOpeningAuthority } from '../../src/lightning/storage/final-opening-authority';
import { scratch } from './helpers/channel-type-pairs';
import { deviceAuthority } from './helpers/channel-type-record';
import {
	conversionPair,
	PAIR_HEIGHT,
	STUB_COIN,
	type IConversionPair
} from './helpers/conversion-managers';
import {
	adoptBoth,
	convertAgain,
	listingOf,
	lockRun,
	payAndSettle,
	paymentOf,
	restartBoth
} from './helpers/conversion-lock';
import { settleLong } from './helpers/conversion-two-exits';
import { fundReadyPair, generateSide } from './helpers/final-update-pair';
import { plainUpdates } from './helpers/final-plain-wire';
import {
	clearCrashedTimers,
	expectAsRestart,
	fileOf,
	frameAtBuild,
	promisesOf,
	restoreState,
	takeSource,
	type IStateRun
} from './helpers/conversion-restore';

const STALE =
	'Wallet requires a fresh authenticated reconnect before its first update';

function plainNextLocalId(store: SqliteStorage, id: string): string {
	const view = (
		store as unknown as {
			finalUpdateView(id: string): { views: { s: { nextLocalId: string } }[] };
		}
	).finalUpdateView(id);
	return String(view.views[0].s.nextLocalId);
}

const startFeed =
	(p: IConversionPair) =>
	(i: 0 | 1): void => {
		p.managers[i].handleNewBlock(PAIR_HEIGHT);
		p.managers[i].restoreFinalOpeningBroadcasts();
	};

const settled = (p: IConversionPair): unknown[] =>
	[0, 1].map((i) => {
		const l = listingOf({ p }, i as 0 | 1);
		return { state: l.state, htlcCount: l.htlcCount };
	});

/** The opening row's stored bytes. */
const rowBytes = (store: SqliteStorage, id: string): string =>
	(
		(store as unknown as { db: Database.Database }).db
			.prepare(
				'SELECT nonces_json FROM final_opening_candidates WHERE channel_id=?'
			)
			.get(id) as { nonces_json: string }
	).nonces_json;

type NoncesFn = (
	nonces: Record<string, unknown>,
	candidate: unknown,
	key: Buffer
) => unknown;
interface INoncesWriter {
	updateOpeningNonces(id: string, fn: NoncesFn): unknown;
}

/**
 * Make the wallet's row write throw once, after `field` changed: the
 * device keeps its advance, the wallet transaction rolls back (fact 6).
 */
function stopAfterAdvance(
	store: SqliteStorage,
	field: 'localReconnect' | 'peerReconnect'
): { fired(): boolean } {
	const s = store as unknown as INoncesWriter;
	const orig = s.updateOpeningNonces.bind(store);
	let fired = false;
	s.updateOpeningNonces = (id: string, fn: NoncesFn): unknown =>
		orig(id, (nonces, c, k) => {
			const before = JSON.stringify(nonces[field] ?? null);
			const out = fn(nonces, c, k);
			if (!fired && JSON.stringify(nonces[field] ?? null) !== before) {
				fired = true;
				throw new Error('test: a stop after the device advance');
			}
			return out;
		});
	return { fired: (): boolean => fired };
}

describe('Restore by type: a plain channel of a generation 6 wallet (#2151 Step 7, file A)', function () {
	this.timeout(240000);
	afterEach(() => {
		STUB_COIN.salt = '';
	});

	it('P1. idle: restored from a frame and from a snapshot, as a plain restart', async () => {
		const r = await restoreState('plain-idle', async (s, ev) => {
			const p = await conversionPair(s, 'plain', { built: ev.built });
			const dir = s.dir();
			const frame = await takeSource(p, 0, 'frame', dir);
			await payAndSettle({ p }, 0, 'idle round');
			const snap = await takeSource(p, 1, 'snapshot', dir);
			return {
				p,
				roles: { [p.fundingTxid]: 'opening' },
				steps: [
					{ side: 0, source: frame },
					{ side: 1, source: snap }
				],
				feed: startFeed(p),
				after: async (): Promise<Record<string, unknown>> => ({
					pay: await payAndSettle({ p }, 1, 'after'),
					listing: settled(p),
					ready: [p.ready(0), p.ready(1)]
				})
			} satisfies IStateRun;
		});
		expectAsRestart(r, { types: ['plain', 'plain'] });
		expect(r.restore.after?.ready).to.deep.equal([true, true]);
	});

	it('P2. fresh: no update since the opening, both sources older than the last reconnect, each side', async () => {
		const r = await restoreState('plain-fresh', async (s, ev) => {
			const fh = frameAtBuild(() => s.dir(), ev.built);
			const p = await conversionPair(s, 'plain', { built: fh.built });
			const snap = await takeSource(p, 1, 'snapshot', s.dir());
			// A restart of both sides: each reconnect renews the promises.
			for (const i of [0, 1] as const) await p.restart(i);
			return {
				p,
				roles: { [p.fundingTxid]: 'opening' },
				steps: [
					{ side: 0, source: fh.frames[0]! },
					{ side: 1, source: snap }
				],
				feed: startFeed(p),
				after: async (): Promise<Record<string, unknown>> => ({
					pay: await payAndSettle({ p }, 0, 'first'),
					listing: settled(p),
					ready: [p.ready(0), p.ready(1)]
				})
			} satisfies IStateRun;
		});
		expectAsRestart(r, { types: ['plain', 'plain'] });
		expect(r.restore.after?.pay).to.deep.equal({ fulfil: undefined });
	});

	for (const restoreFirst of [0, 1] as const)
		it(`P${
			3 + restoreFirst
		}. an HTLC in flight from side 0, side ${restoreFirst} (the ${
			restoreFirst === 0 ? 'offerer' : 'receiver'
		}) restored first: fulfilled once, ids not reused`, async () => {
			const r = await restoreState(
				'plain-htlc-' + restoreFirst,
				async (s, ev) => {
					const p = await conversionPair(s, 'plain', { built: ev.built });
					const dir = s.dir();
					const frame = await takeSource(p, restoreFirst, 'frame', dir);
					const pm = paymentOf('restore in flight');
					const id0 = plainNextLocalId(p.stores[0], p.id);
					const add = p.managers[0].addHtlc(
						p.channelId,
						1_000_000n,
						pm.hash,
						PAIR_HEIGHT + 200,
						Buffer.alloc(1366)
					);
					expect(add.ok, 'fixture: the add goes').to.equal(true);
					await settleLong(p);
					expect(listingOf({ p }, 1).htlcCount, 'fixture: in flight').to.equal(
						1
					);
					const other = (1 - restoreFirst) as 0 | 1;
					const snap = await takeSource(p, other, 'snapshot', dir);
					const before = [0, 1].map((i) =>
						BigInt(String(listingOf({ p }, i as 0 | 1).localBalanceMsat))
					);
					return {
						p,
						roles: { [p.fundingTxid]: 'opening' },
						steps: [
							{ side: restoreFirst, source: frame },
							{ side: other, source: snap }
						],
						feed: startFeed(p),
						after: async (): Promise<Record<string, unknown>> => {
							const listed = [0, 1].map(
								(i) => listingOf({ p }, i as 0 | 1).htlcCount
							);
							const out = p.managers[1].fulfillHtlc(
								p.channelId,
								BigInt(id0),
								pm.preimage
							) as unknown as { ok?: boolean; error?: string };
							await settleLong(p);
							const after = [0, 1].map((i) => listingOf({ p }, i as 0 | 1));
							return {
								inFlightAfterStart: listed,
								fulfil: out?.ok === false ? out.error : undefined,
								htlcCountAfter: after.map((l) => l.htlcCount),
								balanceDeltaMsat: after.map((l, i) =>
									String(BigInt(String(l.localBalanceMsat)) - before[i])
								),
								nextLocalIds: [
									id0,
									plainNextLocalId(p.stores[0], p.id),
									String((await payAndSettle({ p }, 0, 'next')).fulfil),
									plainNextLocalId(p.stores[0], p.id)
								]
							};
						}
					} satisfies IStateRun;
				}
			);
			expectAsRestart(r, { types: ['plain', 'plain'] });
			const after = r.restore.after!;
			expect(after.inFlightAfterStart).to.deep.equal([1, 1]);
			expect(after.fulfil).to.equal(undefined);
			expect(after.htlcCountAfter).to.deep.equal([0, 0]);
			expect(after.balanceDeltaMsat).to.deep.equal(['0', '1000000']);
			const ids = after.nextLocalIds as string[];
			expect(Number(ids[1])).to.equal(Number(ids[0]) + 1);
			expect(Number(ids[3])).to.equal(Number(ids[1]) + 1);
		});

	it('P5. two plain eras in one update log: every row pulled back from the device, then a payment', async () => {
		const r = await restoreState('two-plain-eras', async (s, ev) => {
			const fh = frameAtBuild(() => s.dir(), ev.built);
			const run = await lockRun(s, 'plain', { built: fh.built, rounds: 1 });
			await adoptBoth(run);
			await payAndSettle(run, run.G, 'asset era');
			await restartBoth(run);
			const { r2 } = await convertAgain(run, ' second');
			await adoptBoth(r2);
			await payAndSettle(r2, r2.K, 'second plain era');
			const snap = await takeSource(r2.p, r2.K, 'snapshot', s.dir());
			return {
				p: r2.p,
				roles: {
					[r2.p.fundingTxid]: 'opening',
					[run.cand]: 'cand1',
					[r2.cand]: 'cand2'
				},
				steps: [
					{ side: r2.G, source: fh.frames[r2.G]! },
					{ side: r2.K, source: snap }
				],
				feed: (i: 0 | 1): void => {
					const m = r2.p.managers[i];
					m.handleNewBlock(r2.chain.tipHeight);
					m.restoreFinalOpeningBroadcasts();
					for (const [txid, height] of [
						[run.cand, run.height],
						[r2.cand, r2.height]
					] as const) {
						m.observeFinalFunding(r2.p.id, txid, height, false);
						m.handleFundingConfirmed(r2.p.channelId, txid as never);
					}
				},
				after: async (): Promise<Record<string, unknown>> => ({
					pay: await payAndSettle(r2, r2.G, 'after restore')
				})
			} satisfies IStateRun;
		});
		expectAsRestart(r, { types: ['plain', 'plain'] });
		const first = r.restore.restarts[0].repair!.streams!.update;
		// The frame holds the first era's opening round; the rows of both
		// plain eras after it come back from the device.
		expect(first.snapshotSequence, 'the rows at the frame').to.equal(4);
		expect(first.currentSequence, 'the rows of both eras').to.equal(16);
		expect(r.restore.after?.pay).to.deep.equal({ fulfil: undefined });
	});

	for (const field of ['localReconnect', 'peerReconnect'] as const)
		it(`P6. the crash window (${field}): the device one generation ahead of the row starts, reconnects and pays`, async () => {
			const s = scratch('restore-crash-window-');
			try {
				const p = await conversionPair(s, 'plain');
				const stop = stopAfterAdvance(p.stores[0], field);
				await p.restart(0).catch(() => undefined);
				await p.settle();
				expect(stop.fired(), 'fixture: the device advanced alone').to.equal(
					true
				);
				const stale = promisesOf(p.stores[0], p.id);
				const k = field === 'localReconnect' ? 0 : 1;
				expect(stale.row[k], 'fixture: the row is behind').to.not.equal(
					stale.device[k]
				);
				clearCrashedTimers(p.managers[0]);
				p.crash(0, { reopen: true });
				const opened = promisesOf(p.stores[0], p.id);
				expect(opened.row, 'the open moved the row forward').to.deep.equal(
					opened.device
				);
				const errors: string[] = [];
				try {
					startFeed(p)(0);
				} catch (e) {
					errors.push((e as Error).message);
				}
				await p.reconnect();
				await settleLong(p);
				expect(errors, 'the start').to.deep.equal([]);
				expect([p.ready(0), p.ready(1)]).to.deep.equal([true, true]);
				expect(await payAndSettle({ p }, 0, 'after')).to.deep.equal({
					fulfil: undefined
				});
			} finally {
				s.release();
			}
		});

	it('P6. the crash window on a generation 2 pair, each side: the start reads, a reconnect and a payment go', async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-g2-'));
		const stores: SqliteStorage[] = [];
		try {
			const sides = [generateSide(), generateSide()];
			const files = [path.join(dir, 'a.db'), path.join(dir, 'b.db')];
			for (const i of [0, 1])
				stores[i] = SqliteStorage.createFinalWallet(files[i], sides[i].binding);
			const id = fundReadyPair(stores[0], stores[1], sides[0], sides[1]);
			const reconnect = (): void => {
				const na = stores[0].renewFinalReestablishNonce(id, sides[0].root);
				const nb = stores[1].renewFinalReestablishNonce(id, sides[1].root);
				stores[1].rememberFinalPeerReestablishNonce(id, na);
				stores[0].rememberFinalPeerReestablishNonce(id, nb);
			};
			reconnect();
			for (const field of ['localReconnect', 'peerReconnect'] as const) {
				const stop = stopAfterAdvance(stores[0], field);
				// The stop: side 0's renew (local), or its remember (peer).
				try {
					const na = stores[0].renewFinalReestablishNonce(id, sides[0].root);
					const nb = stores[1].renewFinalReestablishNonce(id, sides[1].root);
					stores[1].rememberFinalPeerReestablishNonce(id, na);
					stores[0].rememberFinalPeerReestablishNonce(id, nb);
				} catch {
					// The row write that never landed.
				}
				expect(stop.fired(), field + ': the device advanced alone').to.equal(
					true
				);
				stores[0].close();
				stores[0] = SqliteStorage.openFinalWallet(files[0], sides[0].binding);
				const opened = promisesOf(stores[0], id);
				expect(opened.row, field + ': the open').to.deep.equal(opened.device);
				expect(
					() => stores[0].loadFinalUpdateDeliveries(id),
					field + ': the start reads the plain ledger'
				).to.not.throw();
				reconnect();
			}
			const wire = plainUpdates(stores, sides, id);
			wire.add();
			wire.fulfill();
			expect(stores[0].loadFinalUpdateDeliveries(id)).to.be.an('array');
		} finally {
			for (const st of stores)
				try {
					st.close();
				} catch {
					// Closed.
				}
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it('P7. an open with equal promises writes no row bytes', async () => {
		const s = scratch('restore-equal-');
		try {
			const p = await conversionPair(s, 'plain');
			const before = rowBytes(p.stores[0], p.id);
			const promises = promisesOf(p.stores[0], p.id);
			expect(promises.row, 'fixture: equal').to.deep.equal(promises.device);
			expect(promises.row[0], 'fixture: a promise').to.not.equal(null);
			clearCrashedTimers(p.managers[0]);
			p.crash(0, { reopen: true });
			expect(rowBytes(p.stores[0], p.id)).to.equal(before);
		} finally {
			s.release();
		}
	});

	describe('P8. a row ahead of or beside the device: the open writes nothing, that channel alone is held', () => {
		type Plant = (p: IConversionPair) => void;
		const authorityOf = (p: IConversionPair): FinalOpeningAuthority =>
			deviceAuthority(p.stores[0]);
		const slot = (p: IConversionPair): string =>
			'channel-reestablish/local/' + p.id;
		const deviceLocal = (
			p: IConversionPair
		): { generation: number; nonce: string } =>
			JSON.parse(promisesOf(p.stores[0], p.id).device[0]!);
		const plantRow = (
			p: IConversionPair,
			promise: { generation: number; nonce: string }
		): void => {
			(p.stores[0] as unknown as INoncesWriter).updateOpeningNonces(
				p.id,
				(nonces) => {
					nonces.localReconnect = promise;
				}
			);
		};
		const cases: [string, boolean, Plant][] = [
			[
				'a row promise one generation above the device',
				true,
				(p): void => {
					const device = deviceLocal(p);
					plantRow(p, {
						generation: device.generation + 1,
						nonce: device.nonce
					});
				}
			],
			[
				'a row promise beside the device: its generation, another nonce',
				true,
				(p): void => {
					const device = deviceLocal(p);
					// Two valid points, never a nonce of this channel.
					const point =
						'0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
					plantRow(p, { generation: device.generation, nonce: point + point });
				}
			],
			[
				'a row promise with no device slot',
				false,
				(p): void => {
					expect(
						promisesOf(p.stores[0], p.id).device[0],
						'fixture: no slot'
					).to.equal(null);
					// Two valid points, never a nonce of this channel.
					const point =
						'0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
					plantRow(p, { generation: 1, nonce: point + point });
				}
			],
			[
				'a device slot whose result does not parse',
				true,
				(p): void => {
					const a = authorityOf(p) as unknown as {
						db: Database.Database;
						secret: Buffer;
						read(slot: string): { transcript: string } | null;
					};
					const name = slot(p);
					const transcript = a.read(name)!.transcript;
					const key = hkdfKey(
						a.secret,
						'beignet-opening-transcript-v1/' + name
					);
					a.db.prepare('UPDATE claims SET claim=? WHERE slot=?').run(
						encryptValue(
							key,
							JSON.stringify({
								transcript,
								result: Buffer.from('not a promise').toString('hex')
							})
						),
						name
					);
				}
			]
		];
		for (const [title, connect, plant] of cases)
			it(title, async () => {
				const s = scratch('restore-p8-');
				try {
					const p = await conversionPair(s, 'plain', {
						extraChannel: true,
						...(!connect && { connect: false })
					});
					plant(p);
					const planted = promisesOf(p.stores[0], p.id);
					expect(planted.row[0], 'fixture: unequal').to.not.equal(
						planted.device[0]
					);
					const before = rowBytes(p.stores[0], p.id);
					// The reopened store lists the held channel first, so the
					// second channel is reached after the held one throws, in the
					// start's restoreFinalOpeningBroadcasts and in the final
					// transport's reconnect (#2222).
					const file = fileOf(p.stores[0]);
					clearCrashedTimers(p.managers[0]);
					p.crash(0, {
						afterCrash: () => {
							p.stores[0].close();
							const store = SqliteStorage.openFinalWallet(file, p.bindings![0]);
							const openings = store.loadFinalOpenings.bind(store);
							const heldFirst = (o: { channelId: string }): number =>
								o.channelId === p.id ? 0 : 1;
							store.loadFinalOpenings = (): ReturnType<typeof openings> =>
								openings().sort((a, b) => heldFirst(a) - heldFirst(b));
							store.loadFinalOpeningIds = (): string[] =>
								store.loadFinalOpenings().map((o) => o.channelId);
							p.stores[0] = store;
						}
					});
					expect(rowBytes(p.stores[0], p.id), 'no row bytes').to.equal(before);
					const reports: string[] = [];
					p.managers[0].on('error', (id: Buffer | null, message: string) =>
						reports.push((id ? id.toString('hex') : 'none') + ': ' + message)
					);
					expect(
						() => p.managers[0].restoreFinalOpeningBroadcasts(),
						'the start goes on'
					).to.not.throw();
					expect(reports, 'the start reports the held channel').to.deep.equal([
						p.id + ': ' + STALE
					]);
					reports.length = 0;
					p.managers[0].handleNewBlock(PAIR_HEIGHT);
					if (connect) await p.reconnect();
					else {
						// The pair was built silent: its first connect, as the pair's.
						p.link.connected = true;
						p.managers.forEach((m, i) =>
							m.handlePeerReconnected(p.nodeIds[1 - i])
						);
						await settleLong(p);
						for (const m of p.managers)
							for (const c of [p, p.extra!])
								try {
									m.observeFinalFunding(
										c.id,
										c.fundingTxid,
										PAIR_HEIGHT - 10,
										false
									);
									m.handleFundingConfirmed(c.channelId, c.fundingTxid);
								} catch {
									// The held channel.
								}
					}
					await settleLong(p);
					expect(
						reports,
						'the reconnect reports the held channel by its id'
					).to.include(p.id + ': ' + STALE);
					const extra = {
						...p,
						id: p.extra!.id,
						channelId: p.extra!.channelId
					};
					expect(
						await payAndSettle({ p: extra }, 0, 'the second channel'),
						'the second channel pays'
					).to.deep.equal({ fulfil: undefined });
					// The held channel is out of the listing and the routes, and the
					// second is still in both (#2337).
					reports.length = 0;
					const node: LightningNode = Object.assign(
						Object.create(LightningNode.prototype),
						{ channelManager: p.managers[0] }
					);
					const second = node.getChannel(p.extra!.channelId)!;
					expect(second.htlcUsable, 'fixture: usable').to.equal(true);
					expect(node.listChannels(), 'the listing').to.deep.equal([second]);
					const minimum = p.managers[0].finalRemoteHtlcMinimum(
						p.extra!.channelId
					);
					expect(minimum > 0n, 'fixture: a minimum').to.equal(true);
					// The edge is built from the listing's own read, so a session
					// that no longer reads does not stop it.
					const session = p.stores[0].loadFinalOpeningSession;
					p.stores[0].loadFinalOpeningSession = (): never => {
						throw new Error('disk I/O error');
					};
					try {
						expect(
							node['getLocalChannelEdges']().map((e) => [
								e.shortChannelId.toString('hex'),
								e.outboundMsat,
								e.htlcMinimumMsat
							]),
							'the first hops'
						).to.deep.equal([
							[second.shortChannelId, second.spendableOutboundMsat, minimum]
						]);
					} finally {
						p.stores[0].loadFinalOpeningSession = session;
					}
					expect(reports, 'named once').to.deep.equal([
						p.id + ': Channel left out of the channel list: ' + STALE
					]);
					let held: string;
					try {
						held = JSON.stringify(
							await payAndSettle({ p }, 0, 'the held channel')
						);
					} catch (e) {
						held = (e as Error).message;
					}
					expect(held, 'the held channel').to.equal(STALE);
					expect(rowBytes(p.stores[0], p.id), 'still unwritten').to.equal(
						before
					);
				} finally {
					s.release();
				}
			});
	});
});
