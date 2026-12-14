/**
 * #2151 Step 7 (contract sections 2, 3 and 11, file F): the generation 6
 * frame's stream heads and the snapshot's prefix check over every stream.
 * - the base's plaintext pinned, and the new layout pinned;
 * - each malformed `streams` shape refused;
 * - a frame of the base's writer restores with the asset splice head only;
 * - adding or stripping `streams` refused by the device's checkpoint;
 * - a planted frame per stream, differs and exceeds, and the update head
 *   at 0;
 * - a snapshot per stream, a tampered row and a planted extra row;
 * - G1 (a guard): a generation 5 frame has exactly the seven keys and
 *   restores.
 */
import { expect } from 'chai';
import { createHash, timingSafeEqual } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import type { ChannelManager } from '../../src/lightning/channel/channel-manager';
import {
	fileMac,
	readBackupMac,
	writeBackupMac
} from '../../src/cli/backup-mac';
import { writeAssetChannelFrame } from '../../src/cli/asset-channel-frame';
import {
	decodeFrame,
	encodeFrame,
	hashFrame
} from '../../src/lightning/recovery/frame-codec';
import type { RecoveryFrame } from '../../src/lightning/recovery/types';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { plainTypePair, scratch } from './helpers/channel-type-pairs';
import { STUB_COIN } from './helpers/conversion-managers';
import {
	adoptBoth,
	lockRun,
	payAndSettle,
	type ILockRun
} from './helpers/conversion-lock';
import { setupAssetSplicePeerTransport } from './helpers/asset-splice-peer-transport';
import {
	clearCrashedTimers,
	deviceCounts,
	fileOf,
	headsOf,
	legacyFrame,
	MAC,
	MISSING,
	plantFrame,
	removeRows,
	restartSide,
	sourceCounts,
	STREAMS,
	withStreams,
	type IRepairResult,
	type ISource,
	type StreamHeads,
	type StreamName
} from './helpers/conversion-restore';

/** `c2d6d59a`'s writer on a fixed synthetic frame, encoded once at that commit. */
const OLD_PLAINTEXT =
	'{"version":6,"writerEpoch":"1","sequence":"1","previousFrameHash":"0000000000000000000000000000000000000000000000000000000000000000","timestamp":1765497600000,"mutations":[],"outboundMessages":[],"durability":"local","originalDeviceChannel":{"channelId":"5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a","channelIndex":2,"fundingOutpoint":"7b7b7b7b7b7b7b7b7b7b7b7b7b7b7b7b7b7b7b7b7b7b7b7b7b7b7b7b7b7b7b7b:1","openingRecord":"enc1:record-fixture","openingNonces":"enc1:nonces-fixture","spliceSequence":0,"spliceHash":"f6a2586fbd7b538b76ec235bb97b551326e9348184aacc0f0e6602ac664ab1c5"}}';
const OLD_HASH =
	'663925f08ce81e3ea61a94c71b09deb77bc325317ac5bc83e5bacfd54c43e793';
/** The fixed heads of the new layout's pin. */
const HEADS: StreamHeads = {
	update: { sequence: 3, hash: '0a'.repeat(32) },
	splice: { sequence: 0, hash: '0b'.repeat(32) },
	channelType: { sequence: 1, hash: '0c'.repeat(32) },
	conversion: { sequence: 7, hash: '0d'.repeat(32) }
};
/** The same frame with HEADS, as the head encodes it: `streams` eighth, in order. */
const NEW_PLAINTEXT =
	OLD_PLAINTEXT.slice(0, -2) +
	',"streams":{"update":{"sequence":3,"hash":"' +
	'0a'.repeat(32) +
	'"},"splice":{"sequence":0,"hash":"' +
	'0b'.repeat(32) +
	'"},"channelType":{"sequence":1,"hash":"' +
	'0c'.repeat(32) +
	'"},"conversion":{"sequence":7,"hash":"' +
	'0d'.repeat(32) +
	'"}}}}';
const INVALID = 'Invalid original-device asset channel recovery frame';
const NONCANONICAL =
	'Noncanonical original-device asset channel recovery frame';
const CHECKPOINT = 'Recovery frame differs from the original device checkpoint';
/** The text name of each stream (contract 8). */
const NAMES: Record<StreamName, string> = {
	update: 'commitment',
	splice: 'plain splice',
	channelType: 'channel type',
	conversion: 'conversion'
};
const SCOPES: Record<Exclude<StreamName, 'update'>, string> = {
	splice: 'splice',
	channelType: 'channel-type',
	conversion: 'conversion'
};

const decodeOriginal = (text: string): RecoveryFrame =>
	decodeFrame(Buffer.from(text), { originalDevice: true });
const outcome = (run: () => unknown): string => {
	try {
		run();
		return 'ok';
	} catch (e) {
		return (e as Error).message;
	}
};

describe('Restore by type: the frame format (#2151 Step 7, file F)', function () {
	this.timeout(240000);

	describe('The two forms (2.3, 2.7)', () => {
		it("the base's plaintext decodes with no streams, re-encodes byte for byte and hashes the same", () => {
			const frame = decodeOriginal(OLD_PLAINTEXT);
			expect(Object.keys(frame.originalDeviceChannel!)).to.deep.equal([
				'channelId',
				'channelIndex',
				'fundingOutpoint',
				'openingRecord',
				'openingNonces',
				'spliceSequence',
				'spliceHash'
			]);
			expect(encodeFrame(frame).toString()).to.equal(OLD_PLAINTEXT);
			expect(hashFrame(Buffer.from(OLD_PLAINTEXT)).toString('hex')).to.equal(
				OLD_HASH
			);
		});

		it('the same frame with heads encodes in the new layout, eighth and in order, and decodes back', () => {
			const frame = withStreams(decodeOriginal(OLD_PLAINTEXT), HEADS);
			expect(encodeFrame(frame).toString()).to.equal(NEW_PLAINTEXT);
			const back = decodeOriginal(NEW_PLAINTEXT);
			expect(headsOf(back)).to.deep.equal(HEADS);
			expect(encodeFrame(back).toString()).to.equal(NEW_PLAINTEXT);
			expect(
				hashFrame(Buffer.from(NEW_PLAINTEXT)).toString('hex')
			).to.not.equal(OLD_HASH);
		});

		it('each malformed streams shape is refused, by the shape check or the canonical form', () => {
			const at = (streams: string): string =>
				OLD_PLAINTEXT.slice(0, -2) + ',"streams":' + streams + '}}';
			const head = (n: number | string, h: string): string =>
				'{"sequence":' + n + ',"hash":"' + h + '"}';
			const good = head(1, 'ab'.repeat(32));
			const four = (u: string, s = good, t = good, c = good): string =>
				'{"update":' +
				u +
				',"splice":' +
				s +
				',"channelType":' +
				t +
				',"conversion":' +
				c +
				'}';
			const invalid: [string, string][] = [
				['null', 'null'],
				['an array', '[]'],
				['a string', '"x"'],
				['a number', '7'],
				[
					'a key missing',
					'{"update":' +
						good +
						',"splice":' +
						good +
						',"channelType":' +
						good +
						'}'
				],
				['an extra key', four(good).slice(0, -1) + ',"other":' + good + '}'],
				['a head of null', four('null')],
				['a head missing its hash', four('{"sequence":1}')],
				[
					'a head with an extra field',
					four('{"sequence":1,"hash":"' + 'ab'.repeat(32) + '","x":1}')
				],
				['a negative sequence', four(head(-1, 'ab'.repeat(32)))],
				['a fractional sequence', four(head(1.5, 'ab'.repeat(32)))],
				['a string sequence', four(head('"1"', 'ab'.repeat(32)))],
				['an unsafe sequence', four(head(2 ** 53, 'ab'.repeat(32)))],
				['an uppercase hash', four(head(1, 'AB'.repeat(32)))],
				['a short hash', four(head(1, 'ab'.repeat(31)))]
			];
			for (const [what, streams] of invalid)
				expect(
					outcome(() => decodeOriginal(at(streams))),
					what
				).to.equal(INVALID);
			const noncanonical: [string, string][] = [
				[
					'the streams reordered',
					'{"splice":' +
						good +
						',"update":' +
						good +
						',"channelType":' +
						good +
						',"conversion":' +
						good +
						'}'
				],
				[
					'a head reordered',
					four('{"hash":"' + 'ab'.repeat(32) + '","sequence":1}')
				]
			];
			for (const [what, streams] of noncanonical)
				expect(
					outcome(() => decodeOriginal(at(streams))),
					what
				).to.equal(NONCANONICAL);
			// A key out of place: streams before spliceHash.
			const early = OLD_PLAINTEXT.replace(
				',"spliceHash"',
				',"streams":' + four(good) + ',"spliceHash"'
			);
			expect(
				outcome(() => decodeOriginal(early)),
				'streams early'
			).to.equal(NONCANONICAL);
			// The writer refuses the same shapes before any bytes exist.
			const frame = decodeOriginal(OLD_PLAINTEXT);
			for (const bad of [null, [], { update: HEADS.update }])
				expect(
					outcome(() =>
						encodeFrame(withStreams(frame, bad as unknown as StreamHeads))
					)
				).to.equal(INVALID);
		});
	});

	describe('Repairs of a generation 6 asset channel converted and adopted (2.5, 2.7, 3)', () => {
		const s = scratch('restore-format-');
		let run: ILockRun;
		const legacy: (ISource | undefined)[] = [undefined, undefined];
		let G: 0 | 1, K: 0 | 1;
		/** Each side's frame of the base's writer, at its first build (before the conversion). */
		const legacyAt =
			(dir: () => string) =>
			(manager: ChannelManager, i: 0 | 1): void => {
				if (legacy[i]) return;
				const store = (
					manager as unknown as {
						config: { finalOpening: { storage: SqliteStorage } };
					}
				).config.finalOpening.storage;
				const file = path.join(dir(), 'legacy-' + i + '.src');
				const id = store.loadFinalOpenings()[0].channelId;
				writeAssetChannelFrame(file, MAC, () => legacyFrame(store, id));
				legacy[i] = { kind: 'frame', file, legacy: true };
			};
		before(async () => {
			STUB_COIN.salt = '';
			run = await lockRun(s, 'asset', { built: legacyAt(() => s.dir()) });
			await adoptBoth(run);
			expect(await payAndSettle(run, run.G, 'plain era')).to.deep.equal({
				fulfil: undefined
			});
			G = run.G;
			K = run.K;
		});
		after(() => {
			s.release();
			STUB_COIN.salt = '';
		});

		it('every stream of side G has its rows on the device (the fixture)', () => {
			const counts = deviceCounts(run.p.stores[G], run.p.id);
			expect(counts.update, 'plain updates').to.be.at.least(1);
			expect(counts.channelType, 'the record').to.equal(1);
			expect(counts.conversion, 'the conversion').to.be.at.least(1);
		});

		it('a fresh frame carries every head at the device count, and restores with each sequence', () => {
			const store = run.p.stores[G];
			const frame = store.createAssetChannelRecoveryFrame(run.p.id);
			const counts = deviceCounts(store, run.p.id);
			const heads = headsOf(frame);
			expect(heads, 'the new form').to.not.equal(undefined);
			expect(Object.keys(heads!)).to.deep.equal([...STREAMS]);
			for (const name of STREAMS) {
				expect(heads![name].sequence, name).to.equal(counts[name]);
				expect(Object.keys(heads![name])).to.deep.equal(['sequence', 'hash']);
			}
			expect(heads!.update.hash, 'the update head').to.equal(
				updateHash(store, run.p.id, counts.update)
			);
			let out: IRepairResult | string = 'not run';
			clearCrashedTimers(run.p.managers[G]);
			run.p.crash(G, {
				afterCrash: () => {
					store.close();
					out = attemptRepair(() =>
						SqliteStorage.repairAssetChannelFrame(
							fileOf(store),
							run.p.bindings![G],
							frame
						)
					);
					run.p.stores[G] = SqliteStorage.openFinalWallet(
						fileOf(store),
						run.p.bindings![G]
					);
				}
			});
			const result = out as unknown as IRepairResult;
			expect(result.openingRestored).to.equal(false);
			expect(result.currentType).to.equal('plain');
			for (const name of STREAMS)
				expect(result.streams?.[name], name).to.deep.equal({
					snapshotSequence: counts[name],
					currentSequence: counts[name]
				});
		});

		it('adding or stripping streams is refused by the checkpoint', () => {
			const store = run.p.stores[G];
			const fresh = store.createAssetChannelRecoveryFrame(run.p.id);
			const old = legacyFrame(store, run.p.id);
			const outcomes = repairsOn(run, G, [
				withStreams(fresh, undefined),
				withStreams(old, headsOf(fresh))
			]);
			expect(outcomes).to.deep.equal([CHECKPOINT, CHECKPOINT]);
		});

		it('a planted frame per stream: a head that differs, a head that exceeds, and the update head at 0', () => {
			const store = run.p.stores[G];
			const id = run.p.id;
			const base = store.createAssetChannelRecoveryFrame(id);
			expect(headsOf(base), 'the new form').to.not.equal(undefined);
			const heads = headsOf(base)!;
			const cases: [string, StreamHeads, string][] = [];
			for (const name of STREAMS) {
				cases.push([
					name + ' differs',
					{ ...heads, [name]: { ...heads[name], hash: 'e7'.repeat(32) } },
					`Recovery frame ${NAMES[name]} history differs from the original device`
				]);
				cases.push([
					name + ' exceeds',
					{
						...heads,
						[name]: { ...heads[name], sequence: heads[name].sequence + 1 }
					},
					`Recovery frame ${NAMES[name]} history exceeds the original device`
				]);
			}
			const zero = createHash('sha256')
				.update('update/' + id)
				.digest('hex');
			cases.push([
				'the update head at 0',
				{ ...heads, update: { sequence: 0, hash: zero } },
				'ok'
			]);
			cases.push([
				'the update head at 0, another hash',
				{ ...heads, update: { sequence: 0, hash: 'e7'.repeat(32) } },
				'Recovery frame commitment history differs from the original device'
			]);
			const planted = cases.map(([, streams]) =>
				plantFrame(store, withStreams(base, streams))
			);
			const outcomes = repairsOn(run, G, planted);
			expect(cases.map(([what], k) => what + ': ' + outcomes[k])).to.deep.equal(
				cases.map(([what, , text]) => what + ': ' + text)
			);
		});

		it('a snapshot per stream: a tampered row differs, a planted extra row exceeds, each re-MACed', async () => {
			const store = run.p.stores[G];
			const id = run.p.id;
			const dir = s.dir();
			const snapshot = path.join(dir, 'base.db');
			await store.backup(snapshot);
			const counts = sourceCounts(snapshot, id);
			const cases: [string, (db: Database.Database) => void, string][] = [];
			const tamper =
				(table: string, where: string, args: unknown[]) =>
				(db: Database.Database): void => {
					const row = db
						.prepare(
							`SELECT rowid AS r, record FROM ${table} WHERE ${where} ORDER BY sequence DESC LIMIT 1`
						)
						.get(...args) as { r: number; record: string };
					const at = Math.floor(row.record.length / 2);
					db.prepare(`UPDATE ${table} SET record=? WHERE rowid=?`).run(
						row.record.slice(0, at) +
							(row.record[at] === 'a' ? 'b' : 'a') +
							row.record.slice(at + 1),
						row.r
					);
				};
			cases.push([
				'update tampered',
				tamper('final_channel_update_log', 'channel_id=?', [id]),
				'Backup commitment history differs from the original device'
			]);
			cases.push([
				'update extra',
				(db): void => {
					db.prepare(
						'INSERT INTO final_channel_update_log (channel_id, sequence, record) VALUES (?, ?, ?)'
					).run(id, counts.update + 1, 'enc1:planted');
				},
				'Backup commitment history exceeds the original device'
			]);
			for (const name of ['splice', 'channelType', 'conversion'] as const) {
				const scope = SCOPES[name];
				cases.push([
					name + (counts[name] ? ' tampered' : ' with a gap'),
					counts[name]
						? tamper('final_lifecycle_log', 'scope=? AND channel_id=?', [
								scope,
								id
						  ])
						: (db): void => {
								db.prepare(
									'INSERT INTO final_lifecycle_log (scope, channel_id, sequence, record) VALUES (?, ?, ?, ?)'
								).run(scope, id, 2, 'enc1:planted');
						  },
					`Backup ${NAMES[name]} history differs from the original device`
				]);
				cases.push([
					name + ' extra',
					(db): void => {
						db.prepare(
							'INSERT INTO final_lifecycle_log (scope, channel_id, sequence, record) VALUES (?, ?, ?, ?)'
						).run(scope, id, counts[name] + 1, 'enc1:planted');
					},
					`Backup ${NAMES[name]} history exceeds the original device`
				]);
			}
			const sources: ISource[] = [];
			for (const [k, [, change]] of cases.entries()) {
				const file = path.join(dir, 'case-' + k + '.db');
				fs.copyFileSync(snapshot, file);
				const db = new Database(file);
				try {
					change(db);
				} finally {
					db.close();
				}
				await writeBackupMac(MAC, file);
				sources.push({ kind: 'snapshot', file });
			}
			const outcomes = await snapshotRepairsOn(run, G, sources);
			expect(cases.map(([what], k) => what + ': ' + outcomes[k])).to.deep.equal(
				cases.map(([what, , text]) => what + ': ' + text)
			);
		});

		it("a frame of the base's writer, taken before the conversion, restores the adopted channel with the asset splice head only", async () => {
			// Side G was built again by the repairs above: both sides take the
			// start's chain reports.
			const feed = (i: 0 | 1): void => {
				const m = run.p.managers[i];
				m.handleNewBlock(run.chain.tipHeight);
				m.restoreFinalOpeningBroadcasts();
				m.observeFinalFunding(run.p.id, run.cand, run.height, false);
				m.handleFundingConfirmed(run.p.channelId, run.cand as never);
			};
			feed(G);
			const r = await restartSide(run.p, K, {
				mode: 'restore',
				source: legacy[K]!,
				binding: run.p.bindings![K],
				feed
			});
			expect(r.threw).to.equal(MISSING);
			expect(r.repairError, 'the repair').to.equal(undefined);
			const repair = r.repair!;
			expect(repair.openingRestored).to.equal(true);
			expect(repair.currentType).to.equal('plain');
			expect(repair.snapshotSequence, 'the asset splice head').to.equal(0);
			for (const name of STREAMS)
				expect(repair.streams?.[name], name).to.deep.equal({
					currentSequence: r.counts![name]
				});
			expect(r.startErrors).to.deep.equal([]);
			expect(r.promises!.row).to.deep.equal(r.promises!.device);
			expect(
				await payAndSettle(run, K, 'after the legacy restore')
			).to.deep.equal({ fulfil: undefined });
		});
	});

	it('G1b (guard). a plain opening of a generation 5 wallet is refused by the frame writer with the asset text (1.1)', () => {
		const s = scratch('restore-g5-plain-');
		try {
			const p = plainTypePair(s, 0, 5);
			expect(
				outcome(() => p.stores[0].createAssetChannelRecoveryFrame(p.id))
			).to.equal('A ready and funded asset opening is required in the backup');
		} finally {
			s.release();
		}
	});

	it('G1 (guard). a generation 5 frame has exactly the seven keys and restores', async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-g5-'));
		const pair = setupAssetSplicePeerTransport(dir, undefined, 5);
		try {
			const d = pair.f.devices[0];
			const id = pair.f.id;
			const frame = d.store.createAssetChannelRecoveryFrame(id);
			const plaintext = encodeFrame(frame);
			const section = (
				JSON.parse(plaintext.toString()) as {
					originalDeviceChannel: Record<string, unknown>;
				}
			).originalDeviceChannel;
			expect(Object.keys(section)).to.deep.equal([
				'channelId',
				'channelIndex',
				'fundingOutpoint',
				'openingRecord',
				'openingNonces',
				'spliceSequence',
				'spliceHash'
			]);
			d.store.close();
			removeRows(d.file, id, [
				'channel_key_indices',
				'final_lifecycle_log',
				'final_opening_candidates'
			]);
			const result = SqliteStorage.repairAssetChannelFrame(
				d.file,
				d.party.binding,
				frame
			) as unknown as IRepairResult;
			expect(result).to.deep.equal({
				channelId: id,
				openingRestored: true,
				snapshotSequence: 0,
				currentSequence: 0,
				frameSequence: 1
			});
			d.store = SqliteStorage.openFinalWallet(d.file, d.party.binding);
		} finally {
			pair.close();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

/** FUJ's record hash of the update record at n, or the prefix's at 0. */
function updateHash(store: SqliteStorage, id: string, n: number): string {
	const authority = (
		store as unknown as {
			openingAuthority: { lifecycleEntry(slot: string): string | null };
		}
	).openingAuthority;
	return createHash('sha256')
		.update(
			n ? authority.lifecycleEntry('update/' + id + '/' + n)! : 'update/' + id
		)
		.digest('hex');
}

function attemptRepair(run: () => unknown): IRepairResult | string {
	try {
		return run() as IRepairResult;
	} catch (e) {
		return (e as Error).message;
	}
}

/** Repair side i from each frame with its wallet closed; each outcome, 'ok' or the text. */
function repairsOn(run: ILockRun, i: 0 | 1, frames: RecoveryFrame[]): string[] {
	const store = run.p.stores[i];
	const out: string[] = [];
	clearCrashedTimers(run.p.managers[i]);
	run.p.crash(i, {
		afterCrash: () => {
			store.close();
			for (const frame of frames) {
				const r = attemptRepair(() =>
					SqliteStorage.repairAssetChannelFrame(
						fileOf(store),
						run.p.bindings![i],
						frame
					)
				);
				out.push(typeof r === 'string' ? r : 'ok');
			}
			run.p.stores[i] = SqliteStorage.openFinalWallet(
				fileOf(store),
				run.p.bindings![i]
			);
		}
	});
	return out;
}

/** Repair side i from each snapshot (its MAC checked first) with its wallet closed. */
async function snapshotRepairsOn(
	run: ILockRun,
	i: 0 | 1,
	sources: ISource[]
): Promise<string[]> {
	for (const source of sources) {
		const mac = readBackupMac(source.file);
		expect(
			!!mac && timingSafeEqual(await fileMac(MAC, source.file), mac),
			're-MACed'
		).to.equal(true);
	}
	const store = run.p.stores[i];
	const out: string[] = [];
	clearCrashedTimers(run.p.managers[i]);
	run.p.crash(i, {
		afterCrash: () => {
			store.close();
			for (const source of sources) {
				const r = attemptRepair(() =>
					SqliteStorage.repairAssetSpliceChannel(
						fileOf(store),
						run.p.bindings![i],
						source.file,
						run.p.id
					)
				);
				out.push(typeof r === 'string' ? r : 'ok');
			}
			run.p.stores[i] = SqliteStorage.openFinalWallet(
				fileOf(store),
				run.p.bindings![i]
			);
		}
	});
	return out;
}
