/**
 * #2151 Step 7 (contract sections 4, 5, 6 and 11, file G): the refusals
 * and the fail-closed rule.
 * - every refusal class of section 5 leaves the disk as it was: the wallet
 *   and its `-wal`, the signer and its sidecars, and the channel's rows of
 *   the four tables (no `conversion` rows inserted, probe finding 4);
 * - a `channel-type` scope or a plain log that does not read is refused
 *   before commit, with the text a restart of the same device refuses;
 * - a `conversion` scope that does not read commits with `unreadable`, the
 *   signer untouched, and starts held as a plain restart does;
 * - the result's fields;
 * - the exit-choice class: an exit the device chose that the restored
 *   opening cannot select is refused before commit, where a plain restart
 *   opens and broadcasts it;
 * - NOTE-1: a state 0 receipt under an asset record at N >= 1 is refused
 *   by both entry points; an asset opening's state 0 receipt loads.
 */
import { expect } from 'chai';
import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import {
	hkdfKey,
	encryptValue,
	decryptValue
} from '../../src/lightning/storage/encryption';
import {
	loadAssetSpliceExitProofs,
	retainAssetSpliceExitProofs
} from '../../src/lightning/storage/asset-splice-exit-proofs';
import type { RecoveryFrame } from '../../src/lightning/recovery/types';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { scratch, assetTypePair } from './helpers/channel-type-pairs';
import {
	deviceAuthority,
	type IChannelTypeRecord
} from './helpers/channel-type-record';
import { conversionPair, STUB_COIN } from './helpers/conversion-managers';
import {
	adoptBoth,
	fundAssetEraSplice,
	lockRun,
	payAndSettle,
	plantRecord,
	recordsOf,
	spliceReceiptsOf,
	type ILockRun
} from './helpers/conversion-lock';
import { eventOf, plant } from './helpers/conversion-funding';
import { cancelPair } from './helpers/conversion-cancel';
import {
	candidateConfirmed,
	exitOn,
	forceExit,
	plantR5,
	releasedPair
} from './helpers/conversion-two-exits';
import {
	clearCrashedTimers,
	disk,
	expectAsRestart,
	fileOf,
	frameAtBuild,
	headsOf,
	plantFrame,
	releasedFeed,
	removeRows,
	restoreState,
	STREAMS,
	withStreams,
	type IRepairResult,
	type IStateRun,
	type StreamHeads
} from './helpers/conversion-restore';
import type { IConversionPair } from './helpers/conversion-managers';

const PREDECESSOR = 'Asset splice needs its irrevocable signed predecessor';
const NAMES = {
	update: 'commitment',
	splice: 'plain splice',
	channelType: 'channel type',
	conversion: 'conversion'
} as const;
const SCOPES = {
	splice: 'splice',
	channelType: 'channel-type',
	conversion: 'conversion'
} as const;

type Attempt = () => unknown;
interface IRefusal {
	outcome: string;
	unchanged: boolean;
}

/**
 * Side i with its wallet closed and the channel's rows of the four tables
 * removed, as a restore meets it: each attempt's outcome and whether the
 * disk is as it was before the attempt. The wallet file comes back as it
 * was before the removal, and the side is built again over it.
 */
function refusals(
	p: IConversionPair,
	i: 0 | 1,
	attempts: Attempt[],
	reopen = true
): IRefusal[] {
	const file = fileOf(p.stores[i]);
	const out: IRefusal[] = [];
	const run = (): void => {
		p.stores[i].close();
		const keep = file + '.keep';
		fs.copyFileSync(file, keep);
		removeRows(file, p.id);
		for (const attempt of attempts) {
			const before = disk(file, p.id);
			let outcome = 'ok';
			try {
				attempt();
			} catch (e) {
				outcome = (e as Error).message;
			}
			out.push({
				outcome,
				unchanged: JSON.stringify(disk(file, p.id)) === JSON.stringify(before)
			});
		}
		for (const suffix of ['-wal', '-shm'])
			fs.rmSync(file + suffix, { force: true });
		fs.copyFileSync(keep, file);
		fs.rmSync(keep);
		if (reopen)
			p.stores[i] = SqliteStorage.openFinalWallet(file, p.bindings![i]);
	};
	clearCrashedTimers(p.managers[i]);
	if (reopen) p.crash(i, { afterCrash: run });
	else run();
	return out;
}

const frameRepair =
	(p: IConversionPair, i: 0 | 1, frame: RecoveryFrame): Attempt =>
	(): unknown =>
		SqliteStorage.repairAssetChannelFrame(
			fileOf(p.stores[i]),
			p.bindings![i],
			frame
		);
const snapshotRepair =
	(p: IConversionPair, i: 0 | 1, file: string): Attempt =>
	(): unknown =>
		SqliteStorage.repairAssetSpliceChannel(
			fileOf(p.stores[i]),
			p.bindings![i],
			file,
			p.id
		);

/** A copy of a snapshot file changed by `change`. */
function changed(
	snapshot: string,
	tag: string,
	change: (db: Database.Database) => void
): string {
	const file = snapshot + '.' + tag;
	fs.copyFileSync(snapshot, file);
	const db = new Database(file);
	try {
		change(db);
	} finally {
		db.close();
	}
	return file;
}

const flip = (record: string): string => {
	const at = Math.floor(record.length / 2);
	return (
		record.slice(0, at) +
		(record[at] === 'a' ? 'b' : 'a') +
		record.slice(at + 1)
	);
};

describe('Restore by type: the refusals and the fail-closed rule (#2151 Step 7, file G)', function () {
	this.timeout(240000);
	afterEach(() => {
		STUB_COIN.salt = '';
	});

	describe('An adopted plain-to-asset channel with plain payments', () => {
		const s = scratch('restore-guards-');
		let run: ILockRun;
		let snapshot: string;
		let early: RecoveryFrame;
		before(async () => {
			STUB_COIN.salt = '';
			run = await lockRun(s, 'plain', { rounds: 1 });
			await adoptBoth(run);
			expect(await payAndSettle(run, run.G, 'asset era')).to.deep.equal({
				fulfil: undefined
			});
			snapshot = path.join(s.dir(), 'snapshot.db');
			await run.p.stores[run.G].backup(snapshot);
			early = run.p.stores[run.G].createAssetChannelRecoveryFrame(run.p.id);
		});
		after(() => s.release());

		it('every refusal class leaves the wallet, the signer and the four tables as they were, with no conversion rows', () => {
			const { p, G } = { p: run.p, G: run.G };
			const store = p.stores[G];
			const id = p.id;
			expect(headsOf(early), 'the new form').to.not.equal(undefined);
			const heads = headsOf(early)!;
			const classes: [string, Attempt, string][] = [];
			classes.push([
				'a frame not on the device',
				frameRepair(p, G, { ...early, timestamp: early.timestamp + 1 }),
				'Recovery frame differs from the original device checkpoint'
			]);
			for (const name of STREAMS) {
				for (const [how, head, text] of [
					[
						'differs',
						{ ...heads[name], hash: 'e7'.repeat(32) },
						'differs from'
					],
					[
						'exceeds',
						{ ...heads[name], sequence: heads[name].sequence + 1 },
						'exceeds'
					]
				] as const) {
					const streams: StreamHeads = { ...heads, [name]: head };
					classes.push([
						`the frame's ${name} head ${how}`,
						frameRepair(p, G, plantFrame(store, withStreams(early, streams))),
						`Recovery frame ${NAMES[name]} history ${text} the original device`
					]);
				}
			}
			const db = new Database(snapshot, { readonly: true });
			const updates = (
				db
					.prepare(
						'SELECT COUNT(*) AS n FROM final_channel_update_log WHERE channel_id=?'
					)
					.get(id) as { n: number }
			).n;
			const counts = Object.fromEntries(
				(['splice', 'channelType', 'conversion'] as const).map((name) => [
					name,
					(
						db
							.prepare(
								'SELECT COUNT(*) AS n FROM final_lifecycle_log WHERE scope=? AND channel_id=?'
							)
							.get(SCOPES[name], id) as { n: number }
					).n
				])
			) as Record<'splice' | 'channelType' | 'conversion', number>;
			db.close();
			classes.push([
				"the snapshot's commitment row differs",
				snapshotRepair(
					p,
					G,
					changed(snapshot, 'update-differs', (d) => {
						const row = d
							.prepare(
								'SELECT rowid AS r, record FROM final_channel_update_log WHERE channel_id=? ORDER BY sequence DESC LIMIT 1'
							)
							.get(id) as { r: number; record: string };
						d.prepare(
							'UPDATE final_channel_update_log SET record=? WHERE rowid=?'
						).run(flip(row.record), row.r);
					})
				),
				'Backup commitment history differs from the original device'
			]);
			classes.push([
				"the snapshot's commitment row exceeds",
				snapshotRepair(
					p,
					G,
					changed(snapshot, 'update-exceeds', (d) => {
						d.prepare(
							'INSERT INTO final_channel_update_log (channel_id, sequence, record) VALUES (?, ?, ?)'
						).run(id, updates + 1, 'enc1:planted');
					})
				),
				'Backup commitment history exceeds the original device'
			]);
			for (const name of ['splice', 'channelType', 'conversion'] as const) {
				classes.push([
					`the snapshot's ${name} rows differ`,
					snapshotRepair(
						p,
						G,
						changed(snapshot, name + '-differs', (d) => {
							if (!counts[name]) {
								d.prepare(
									'INSERT INTO final_lifecycle_log (scope, channel_id, sequence, record) VALUES (?, ?, ?, ?)'
								).run(SCOPES[name], id, 2, 'enc1:planted');
								return;
							}
							const row = d
								.prepare(
									'SELECT rowid AS r, record FROM final_lifecycle_log WHERE scope=? AND channel_id=? ORDER BY sequence LIMIT 1'
								)
								.get(SCOPES[name], id) as { r: number; record: string };
							d.prepare(
								'UPDATE final_lifecycle_log SET record=? WHERE rowid=?'
							).run(flip(row.record), row.r);
						})
					),
					`Backup ${NAMES[name]} history differs from the original device`
				]);
				classes.push([
					`the snapshot's ${name} rows exceed`,
					snapshotRepair(
						p,
						G,
						changed(snapshot, name + '-exceeds', (d) => {
							d.prepare(
								'INSERT INTO final_lifecycle_log (scope, channel_id, sequence, record) VALUES (?, ?, ?, ?)'
							).run(SCOPES[name], id, counts[name] + 1, 'enc1:planted');
						})
					),
					`Backup ${NAMES[name]} history exceeds the original device`
				]);
			}
			// The opening differs: its session names another peer, re-sealed
			// under the channel's key and recorded as a frame on the device.
			const record = (
				store as unknown as {
					finalOpeningRecord(id: string): {
						nonceKey: Buffer;
					};
				}
			).finalOpeningRecord(id);
			const nonces = JSON.parse(
				decryptValue(
					record.nonceKey,
					early.originalDeviceChannel!.openingNonces
				)
			) as { session: { peer: string } };
			nonces.session.peer =
				'0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
			const otherOpening: RecoveryFrame = {
				...early,
				originalDeviceChannel: {
					...early.originalDeviceChannel!,
					openingNonces: encryptValue(record.nonceKey, JSON.stringify(nonces))
				}
			};
			classes.push([
				'an opening that differs',
				frameRepair(p, G, plantFrame(store, otherOpening)),
				'Backup opening differs from the original device'
			]);
			const out = refusals(
				p,
				G,
				classes.map(([, attempt]) => attempt)
			);
			expect(
				classes.map(
					([what], k) =>
						`${what}: ${out[k].outcome} (${
							out[k].unchanged ? 'unchanged' : 'CHANGED'
						})`
				)
			).to.deep.equal(
				classes.map(([what, , text]) => `${what}: ${text} (unchanged)`)
			);
		});

		it('the result fields: a snapshot and a frame repair of a recorded channel name the type and every stream', () => {
			const { p, G } = { p: run.p, G: run.G };
			const frame = p.stores[G].createAssetChannelRecoveryFrame(p.id);
			let results: unknown[] = [];
			clearCrashedTimers(p.managers[G]);
			p.crash(G, {
				afterCrash: () => {
					p.stores[G].close();
					results = [
						SqliteStorage.repairAssetSpliceChannel(
							fileOf(p.stores[G]),
							p.bindings![G],
							snapshot,
							p.id
						),
						SqliteStorage.repairAssetChannelFrame(
							fileOf(p.stores[G]),
							p.bindings![G],
							frame
						)
					];
					p.stores[G] = SqliteStorage.openFinalWallet(
						fileOf(p.stores[G]),
						p.bindings![G]
					);
				}
			});
			const [bySnapshot, byFrame] = results as IRepairResult[];
			expect(Object.keys(bySnapshot)).to.deep.equal([
				'channelId',
				'openingRestored',
				'snapshotSequence',
				'currentSequence',
				'currentType',
				'streams'
			]);
			expect(Object.keys(byFrame)).to.deep.equal([
				'channelId',
				'openingRestored',
				'snapshotSequence',
				'currentSequence',
				'frameSequence',
				'currentType',
				'streams'
			]);
			for (const result of [bySnapshot, byFrame]) {
				expect(result.openingRestored).to.equal(false);
				expect(result.currentType).to.equal('asset');
				expect(Object.keys(result.streams!)).to.deep.equal([...STREAMS]);
				for (const name of STREAMS)
					expect(Object.keys(result.streams![name])).to.deep.equal([
						'snapshotSequence',
						'currentSequence'
					]);
			}
		});

		it('a plain log that does not read is refused before commit, with the text a restart refuses', () => {
			const { p, G } = { p: run.p, G: run.G };
			const store = p.stores[G];
			const id = p.id;
			const frame = store.createAssetChannelRecoveryFrame(id);
			const nonceKey = (
				store as unknown as {
					finalOpeningRecord(id: string): { nonceKey: Buffer };
				}
			).finalOpeningRecord(id).nonceKey;
			const n = headsOf(frame)?.update.sequence ?? 0;
			// A well-sealed next record whose parent is not the chain's.
			deviceAuthority(store).commitLifecycleEntry(
				'update/' + id + '/' + (n + 1),
				encryptValue(
					hkdfKey(nonceKey, 'final-update-record/' + (n + 1)),
					JSON.stringify({
						sequence: n + 1,
						parent: '00'.repeat(32),
						state: {}
					})
				)
			);
			const out = refusals(
				p,
				G,
				[frameRepair(p, G, frame), snapshotRepair(p, G, snapshot)],
				false
			);
			let restart = 'opens';
			try {
				SqliteStorage.openFinalWallet(fileOf(store), p.bindings![G]).close();
			} catch (e) {
				restart = (e as Error).message;
			}
			expect(restart, 'a restart').to.equal(
				'Invalid final commitment journal chain'
			);
			expect(out).to.deep.equal([
				{ outcome: restart, unchanged: true },
				{ outcome: restart, unchanged: true }
			]);
		});
	});

	it('a channel-type scope that does not read is refused before commit, with the text a restart refuses', async () => {
		const s = scratch('restore-guards-type-');
		try {
			const p = await conversionPair(s, 'plain');
			const frame = p.stores[0].createAssetChannelRecoveryFrame(p.id);
			const snapshot = path.join(s.dir(), 'snapshot.db');
			await p.stores[0].backup(snapshot);
			plantRecord({ p }, 0, {
				type: 'asset',
				planted: true
			} as unknown as IChannelTypeRecord);
			const out = refusals(
				p,
				0,
				[frameRepair(p, 0, frame), snapshotRepair(p, 0, snapshot)],
				false
			);
			let restart = 'opens';
			try {
				SqliteStorage.openFinalWallet(
					fileOf(p.stores[0]),
					p.bindings![0]
				).close();
			} catch (e) {
				restart = (e as Error).message;
			}
			expect(restart, 'a restart').to.equal(
				'Invalid stored channel type record'
			);
			expect(out).to.deep.equal([
				{ outcome: restart, unchanged: true },
				{ outcome: restart, unchanged: true }
			]);
		} finally {
			s.release();
		}
	});

	it('a conversion scope that does not read commits with unreadable, the signer untouched', async () => {
		STUB_COIN.salt = '';
		const s = scratch('restore-guards-unreadable-');
		try {
			const x = await cancelPair(s, 'plain', {});
			const G = x.G;
			const frame = x.p.stores[G].createAssetChannelRecoveryFrame(x.p.id);
			plantR5(x, G);
			const file = fileOf(x.p.stores[G]);
			const signer = (): string[] =>
				['', '-journal', '-wal', '-shm'].map((suffix) => {
					const f = file + '.opening-signer' + suffix;
					return fs.existsSync(f)
						? createHash('sha256').update(fs.readFileSync(f)).digest('hex')
						: 'absent';
				});
			let result: IRepairResult | string = 'not run';
			let before: string[] = [];
			let after: string[] = [];
			clearCrashedTimers(x.p.managers[G]);
			x.p.crash(G, {
				afterCrash: () => {
					x.p.stores[G].close();
					removeRows(file, x.p.id);
					before = signer();
					try {
						result = SqliteStorage.repairAssetChannelFrame(
							file,
							x.p.bindings![G],
							frame
						) as unknown as IRepairResult;
					} catch (e) {
						result = (e as Error).message;
					}
					after = signer();
					x.p.stores[G] = SqliteStorage.openFinalWallet(file, x.p.bindings![G]);
				}
			});
			expect((result as unknown as IRepairResult).unreadable).to.equal(
				'Asset conversion records cannot be read: Invalid conversion exits'
			);
			expect((result as unknown as IRepairResult).openingRestored).to.equal(
				true
			);
			expect(after, 'the signer').to.deep.equal(before);
		} finally {
			s.release();
		}
	});

	it('a conversion scope that does not read: the restored start is the held start of a plain restart', async () => {
		const r = await restoreState('unreadable-conversion', async (s, ev) => {
			const fh = frameAtBuild(() => s.dir(), ev.built);
			const x = await cancelPair(s, 'plain', { built: fh.built });
			plant(x.p.stores[x.G], x.p.id, {
				kind: 'conversion-other',
				digest: eventOf(x.p.stores[x.G], x.p.id, 'conversion-exits')!.digest
			});
			return {
				p: x.p,
				roles: {
					[x.p.fundingTxid]: 'opening',
					[x.parent]: 'parent',
					[x.cand]: 'cand'
				},
				steps: [{ side: x.G, source: fh.frames[x.G]! }],
				feed: releasedFeed(x),
				after: async (): Promise<Record<string, unknown>> => ({
					errors: x.p.errors[x.G].map((e) => e.slice(0, 60)),
					forceClose: forceExit(x, x.G)
				})
			} satisfies IStateRun;
		});
		expectAsRestart(r, { types: ['plain'] });
		expect(r.restore.restarts[0].repair?.unreadable).to.equal(
			'Asset conversion records cannot be read: Invalid conversion exits'
		);
		expect(r.restore.after?.forceClose).to.deep.include({ ok: false });
	});

	it('the exit-choice class: a chosen candidate exit the restored opening cannot select is refused before commit; a plain restart opens and broadcasts it', async () => {
		STUB_COIN.salt = '';
		const s = scratch('restore-guards-exit-');
		try {
			const x = await releasedPair(s, 'plain');
			const G = x.G;
			const snapshot = path.join(s.dir(), 'snapshot.db');
			await x.p.stores[G].backup(snapshot);
			candidateConfirmed(x, G);
			expect(forceExit(x, G), 'fixture: the force close').to.deep.include({
				ok: true,
				branch: 'candidate'
			});
			const chosen = exitOn(x, G, x.cand);
			plantR5(x, G);
			const out = refusals(x.p, G, [snapshotRepair(x.p, G, snapshot)]);
			expect(out).to.deep.equal([
				{
					outcome: 'Requested exit does not match a current funding commitment',
					unchanged: true
				}
			]);
			const restarted = x.p.stores[G].loadFinalDaemonOpening(x.p.id);
			expect(
				restarted?.exitToBroadcast?.equals(chosen),
				'the restart'
			).to.equal(true);
		} finally {
			s.release();
		}
	});

	describe('NOTE-1: a state 0 receipt under an asset record at N >= 1', () => {
		it('is refused by retainAssetSpliceExitProofs and by loadAssetSpliceExitProofs', async () => {
			STUB_COIN.salt = '';
			const s = scratch('restore-note1-');
			try {
				const r = await lockRun(s, 'plain', { rounds: 9 });
				await adoptBoth(r);
				expect(recordsOf(r, 0).at(-1)!.stateNumber, 'fixture: N = 9').to.equal(
					'9'
				);
				await fundAssetEraSplice(r, 'NOTE-1');
				const store = r.p.stores[0];
				const receipt = spliceReceiptsOf(r, 0).at(-1)!;
				expect(receipt.stateNumber, 'fixture: the receipt at 9').to.equal('9');
				const { priorDigest, ...rest } = receipt;
				void priorDigest;
				const zero = {
					...rest,
					stateNumber: '0',
					finalDigest: 'f1'.repeat(32)
				};
				const outcome = (run: () => unknown): string => {
					try {
						run();
						return 'ok';
					} catch (e) {
						return (e as Error).message;
					}
				};
				const retained = outcome(() =>
					retainAssetSpliceExitProofs(store, r.p.id, zero as never)
				);
				const planted = { ...zero, finalDigest: 'f2'.repeat(32) };
				const head = store.readAssetSpliceJournal(r.p.id);
				(
					store as unknown as {
						appendAssetSpliceEvent(
							id: string,
							head: unknown,
							event: unknown
						): void;
					}
				).appendAssetSpliceEvent(r.p.id, head, {
					kind: 'exit-proofs',
					evidence: planted
				});
				const loaded = outcome(() =>
					loadAssetSpliceExitProofs(store, r.p.id, planted.finalDigest)
				);
				expect({ retained, loaded }).to.deep.equal({
					retained: PREDECESSOR,
					loaded: PREDECESSOR
				});
			} finally {
				s.release();
			}
		});

		it("(guard) an asset opening's state 0 receipt with no record still loads", async () => {
			const s = scratch('restore-note1-guard-');
			try {
				const spliced = await assetTypePair(s, 0);
				await spliced.p.start();
				await spliced.p.drain();
				await spliced.p.adopt();
				const store = spliced.devices[0].store;
				const receipts = store
					.readAssetSpliceJournal<{
						kind: string;
						evidence?: { stateNumber: string; finalDigest: string };
					}>(spliced.id)
					.records.flatMap((x) =>
						x.kind === 'exit-proofs' && x.evidence ? [x.evidence] : []
					);
				expect(
					receipts.map((e) => e.stateNumber),
					'fixture: one at 0'
				).to.deep.equal(['0']);
				expect(
					loadAssetSpliceExitProofs(store, spliced.id, receipts[0].finalDigest)
						.stateNumber
				).to.equal('0');
			} finally {
				s.release();
			}
		});
	});
});
