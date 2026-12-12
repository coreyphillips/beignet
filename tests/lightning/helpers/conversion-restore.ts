/**
 * #2151 Step 7 (contract section 11): restore a side of a conversion pair
 * at a state and compare it with a plain restart of the same side.
 *
 * A side's "restart" is the pair's crash (old manager silenced, a new one
 * built over the store), with the store closed and opened again in
 * `afterCrash`. In "restore" mode the channel's rows of the four tables
 * are deleted between the close and the open, `openFinalWallet` is tried
 * (it must refuse), and the repair runs from a frame or an authenticated
 * snapshot as `performAssetChannelRestore` runs it. Then the state's feed
 * runs (the chain watcher's reports at a start), the pair reconnects and
 * settles.
 *
 * What is compared, restore against restart:
 * - the store's reads of the channel (opening, decrypted nonces, type,
 *   records, exits, conversions, journals, update log head), and every
 *   table's rows outside the two re-encrypted ones;
 * - the start's actions, shape level: messages each side put on the link,
 *   host calls, broadcasts and watches by role, error texts, manager
 *   events by name, conversion kinds appended, timers added;
 * - the state's continuation, as plain data;
 * - the repair's result, and the reconnect promises against the device's
 *   after the open.
 *
 * Members the base lacks are reached through casts, so a red run shows the
 * assertion rather than a compile error.
 */
import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { createHash, timingSafeEqual } from 'crypto';
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import type { ChannelManager } from '../../../src/lightning/channel/channel-manager';
import {
	fileMac,
	readBackupMac,
	writeBackupMac
} from '../../../src/cli/backup-mac';
import {
	readAssetChannelFrame,
	writeAssetChannelFrame
} from '../../../src/cli/asset-channel-frame';
import {
	encodeFrame,
	hashFrame
} from '../../../src/lightning/recovery/frame-codec';
import type { RecoveryFrame } from '../../../src/lightning/recovery/types';
import type { FinalOpeningAuthority } from '../../../src/lightning/storage/final-opening-authority';
import { SqliteStorage } from '../../../src/lightning/storage/sqlite-storage';
import type { IConversionPair } from './conversion-managers';
import { PAIR_HEIGHT, STUB_COIN } from './conversion-managers';
import { conversionEvents } from './conversion-signing';
import { settleLong, type IExitPair } from './conversion-two-exits';
import { scratch, type Scratch } from './channel-type-pairs';

export const MAC = Buffer.alloc(32, 79);
export const MISSING = 'Original wallet is missing its authorized opening exit';
/** The restore tests' three tables, and R's fourth (the plain update log). */
export const TABLES = [
	'final_opening_candidates',
	'channel_key_indices',
	'final_lifecycle_log',
	'final_channel_update_log'
];
/** The two tables a repair writes again under a fresh encryption. */
const REENCRYPTED = ['channel_key_indices', 'final_opening_candidates'];
const SIGNER = '.opening-signer';

/** The four streams a generation 6 frame heads (contract 2.1), in order. */
export const STREAMS = [
	'update',
	'splice',
	'channelType',
	'conversion'
] as const;
export type StreamName = (typeof STREAMS)[number];
/** Each lifecycle stream's device scope; `update` is the plain log. */
export const STREAM_SCOPES = {
	splice: 'splice',
	channelType: 'channel-type',
	conversion: 'conversion'
} as const;
export type StreamCounts = Record<StreamName, number>;
export interface IStreamHead {
	sequence: number;
	hash: string;
}
export type StreamHeads = Record<StreamName, IStreamHead>;
export interface IStreamResult {
	snapshotSequence?: number;
	currentSequence: number;
}
/** The fields a generation 6 repair adds (contract 9.1). */
export interface IRepairResult {
	channelId: string;
	openingRestored: boolean;
	snapshotSequence: number;
	currentSequence: number;
	frameSequence?: number;
	currentType?: 'plain' | 'asset';
	streams?: Record<StreamName, IStreamResult>;
	unreadable?: string;
}

const sha = (b: Buffer | string): string =>
	createHash('sha256').update(b).digest('hex').slice(0, 16);
const hexify = (_k: string, v: unknown): unknown =>
	Buffer.isBuffer(v)
		? v.toString('hex')
		: v && typeof v === 'object' && (v as { type?: string }).type === 'Buffer'
		? Buffer.from((v as { data: number[] }).data).toString('hex')
		: typeof v === 'bigint'
		? v.toString()
		: v;
export const json = (v: unknown): string => JSON.stringify(v, hexify);
export function attempt<T>(run: () => T): T | string {
	try {
		return run();
	} catch (e) {
		return 'throws: ' + (e instanceof Error ? e.message : String(e));
	}
}

export const fileOf = (store: SqliteStorage): string =>
	(store as unknown as { dbPath: string }).dbPath;
const dbOf = (store: SqliteStorage): Database.Database =>
	(store as unknown as { db: Database.Database }).db;
const authorityOf = (store: SqliteStorage): FinalOpeningAuthority =>
	(store as unknown as { openingAuthority: FinalOpeningAuthority })
		.openingAuthority;

// ---------------------------------------------------------------------------
// The device, read directly
// ---------------------------------------------------------------------------

/** The device's slot count of each stream on `store`'s live authority. */
export function deviceCounts(store: SqliteStorage, id: string): StreamCounts {
	const authority = authorityOf(store);
	const count = (prefix: string): number => {
		let n = 0;
		while (authority.lifecycleEntry(prefix + '/' + id + '/' + (n + 1)) !== null)
			n++;
		return n;
	};
	return {
		update: count('update'),
		splice: count(STREAM_SCOPES.splice),
		channelType: count(STREAM_SCOPES.channelType),
		conversion: count(STREAM_SCOPES.conversion)
	};
}

/** Each stream's rows in a snapshot file (contract 3's `snapshotSequence`). */
export function sourceCounts(file: string, id: string): StreamCounts {
	const db = new Database(file, { readonly: true, fileMustExist: true });
	try {
		const lifecycle = (scope: string): number =>
			(
				db
					.prepare(
						'SELECT COUNT(*) AS n FROM final_lifecycle_log WHERE scope=? AND channel_id=?'
					)
					.get(scope, id) as { n: number }
			).n;
		return {
			update: (
				db
					.prepare(
						'SELECT COUNT(*) AS n FROM final_channel_update_log WHERE channel_id=?'
					)
					.get(id) as { n: number }
			).n,
			splice: lifecycle(STREAM_SCOPES.splice),
			channelType: lifecycle(STREAM_SCOPES.channelType),
			conversion: lifecycle(STREAM_SCOPES.conversion)
		};
	} finally {
		db.close();
	}
}

/** The stream heads a frame carries, or undefined for the old form. */
export function headsOf(frame: RecoveryFrame): StreamHeads | undefined {
	return (frame.originalDeviceChannel as unknown as { streams?: StreamHeads })
		.streams;
}

/** The reconnect promises of the opening row and of the device, as JSON. */
export function promisesOf(
	store: SqliteStorage,
	id: string
): { row: (string | null)[]; device: (string | null)[] } {
	const record = (
		store as unknown as {
			finalOpeningRecord(id: string): {
				nonces: Record<string, unknown>;
			} | null;
		}
	).finalOpeningRecord(id);
	const authority = authorityOf(store) as unknown as {
		read(slot: string): { result: string | null } | null;
	};
	return {
		row: ['localReconnect', 'peerReconnect'].map((f) =>
			record?.nonces[f] === undefined ? null : JSON.stringify(record.nonces[f])
		),
		device: ['local', 'peer'].map((side) => {
			const result = authority.read('channel-reestablish/' + side + '/' + id)
				?.result;
			return result ? Buffer.from(result, 'hex').toString() : null;
		})
	};
}

/** Whether the opening carries asset evidence. */
export function assetOpening(store: SqliteStorage, id: string): boolean {
	return !!(
		store as unknown as {
			finalOpeningRecord(id: string): {
				nonces: { session?: { assetEvidence?: unknown } };
			} | null;
		}
	).finalOpeningRecord(id)?.nonces.session?.assetEvidence;
}

// ---------------------------------------------------------------------------
// Sources
// ---------------------------------------------------------------------------

export type SourceKind = 'frame' | 'snapshot';
export interface ISource {
	kind: SourceKind;
	file: string;
	/** The error text when the source could not be taken. */
	error?: string;
	/**
	 * What the result's `snapshotSequence` per stream must be: a snapshot's
	 * rows, a frame's heads (the device's counts when it was taken), or
	 * none for a frame in the old form.
	 */
	counts?: StreamCounts;
	legacy?: boolean;
}

/** Side i's frame or authenticated snapshot of the channel, taken now. */
export async function takeSource(
	p: IConversionPair,
	i: 0 | 1,
	kind: SourceKind,
	dir: string,
	tag = ''
): Promise<ISource> {
	const file = path.join(dir, `${kind}-${i}${tag}.src`);
	try {
		if (kind === 'frame') {
			writeAssetChannelFrame(file, MAC, () =>
				p.stores[i].createAssetChannelRecoveryFrame(p.id)
			);
			return { kind, file, counts: deviceCounts(p.stores[i], p.id) };
		}
		await p.stores[i].backup(file);
		await writeBackupMac(MAC, file);
		return { kind, file, counts: sourceCounts(file, p.id) };
	} catch (e) {
		return { kind, file, error: (e as Error).message };
	}
}

/** Side i's frame in the base's form, written to a file (contract 2.7). */
export function takeLegacyFrame(
	p: IConversionPair,
	i: 0 | 1,
	dir: string,
	tag = ''
): ISource {
	const file = path.join(dir, `legacy-${i}${tag}.src`);
	writeAssetChannelFrame(file, MAC, () => legacyFrame(p.stores[i], p.id));
	return { kind: 'frame', file, legacy: true };
}

// ---------------------------------------------------------------------------
// The helpers the contract adds: the base's writer, a planted frame, the
// disk, and the read by type
// ---------------------------------------------------------------------------

interface IWriterView {
	db: Database.Database;
	requireOpeningAuthority(): FinalOpeningAuthority;
	assetRepairSource(
		db: Database.Database,
		id: string
	): {
		row: {
			channel_id: string;
			funding_outpoint: string;
			record_json: string;
			nonces_json: string;
		};
		index: number;
	};
	verifyRepairOpening(
		row: unknown,
		index: number,
		authority: FinalOpeningAuthority
	): unknown;
	finalJournal(): {
		read<T>(
			scope: string,
			id: string
		): { sequence: number; hash: string; records: T[] };
		append<T>(
			scope: string,
			id: string,
			head: { sequence: number; hash: string },
			event: T
		): unknown;
	};
}

/**
 * A copy of the `c2d6d59a` writer (SS:1648-1697 at the base): the seven
 * keys, its hash recorded on the device as the writer records it.
 */
export function legacyFrame(store: SqliteStorage, id: string): RecoveryFrame {
	const s = store as unknown as IWriterView;
	const authority = s.requireOpeningAuthority();
	return s.db
		.transaction((): RecoveryFrame => {
			const { row, index } = s.assetRepairSource(s.db, id);
			s.verifyRepairOpening(row, index, authority);
			const journal = s.finalJournal();
			const splice = journal.read('asset-splice', id);
			const prior = journal.read<string>('asset-recovery-frame', id);
			const previous = prior.records[prior.sequence - 1];
			const frame: RecoveryFrame = {
				version: 6,
				writerEpoch: 1n,
				sequence: BigInt(prior.sequence + 1),
				previousFrameHash: prior.sequence
					? Buffer.from(previous, 'hex')
					: Buffer.alloc(32),
				timestamp: Date.now(),
				mutations: [],
				outboundMessages: [],
				durability: 'local',
				originalDeviceChannel: {
					channelId: id,
					channelIndex: index,
					fundingOutpoint: row.funding_outpoint,
					openingRecord: row.record_json,
					openingNonces: row.nonces_json,
					spliceSequence: splice.sequence,
					spliceHash: splice.hash
				}
			};
			journal.append(
				'asset-recovery-frame',
				id,
				prior,
				hashFrame(encodeFrame(frame)).toString('hex')
			);
			return frame;
		})
		.immediate();
}

/**
 * Record a doctored frame's hash on the device through the journal's
 * append, as the writer does, as the next frame of the device's chain, so
 * a repair reaches the checks past the checkpoint.
 */
export function plantFrame(
	store: SqliteStorage,
	frame: RecoveryFrame
): RecoveryFrame {
	const s = store as unknown as IWriterView;
	const id = frame.originalDeviceChannel!.channelId;
	return s.db
		.transaction((): RecoveryFrame => {
			const journal = s.finalJournal();
			const prior = journal.read<string>('asset-recovery-frame', id);
			const planted: RecoveryFrame = {
				...frame,
				sequence: BigInt(prior.sequence + 1),
				previousFrameHash: prior.sequence
					? Buffer.from(prior.records[prior.sequence - 1], 'hex')
					: Buffer.alloc(32)
			};
			journal.append(
				'asset-recovery-frame',
				id,
				prior,
				hashFrame(encodeFrame(planted)).toString('hex')
			);
			return planted;
		})
		.immediate();
}

/** A frame with its `streams` replaced (or removed with undefined), as data. */
export function withStreams(
	frame: RecoveryFrame,
	streams: StreamHeads | undefined
): RecoveryFrame {
	const section = { ...frame.originalDeviceChannel! } as Record<
		string,
		unknown
	>;
	delete section.streams;
	if (streams !== undefined) section.streams = streams;
	return {
		...frame,
		originalDeviceChannel:
			section as unknown as RecoveryFrame['originalDeviceChannel']
	};
}

/**
 * The files a refused repair must leave as they were (contract 5, the
 * pin): the wallet and its `-wal`, the signer and its sidecars present,
 * and the channel's rows of the four tables. The wallet must be closed.
 */
export function disk(file: string, id: string): Record<string, string> {
	const out: Record<string, string> = {};
	// The rows first, through a handle that leaves no sidecar behind (a
	// read-only handle would leave its -wal and -shm), then the files.
	const db = new Database(file, { fileMustExist: true });
	try {
		for (const t of TABLES)
			out[t] = sha(
				json(
					db
						.prepare(`SELECT * FROM ${t} WHERE channel_id=? ORDER BY rowid`)
						.all(id)
				)
			);
	} finally {
		db.close();
	}
	for (const f of [
		file,
		file + '-wal',
		file + SIGNER,
		file + SIGNER + '-journal',
		file + SIGNER + '-wal',
		file + SIGNER + '-shm'
	])
		out[path.basename(f)] = fs.existsSync(f)
			? createHash('sha256').update(fs.readFileSync(f)).digest('hex')
			: 'absent';
	return out;
}

/**
 * The read by type (contract 4.2) on a live store, run as the repair runs
 * it: inside a transaction, with the channel's memo entry dropped first.
 * Answers 'ok', 'unreadable: <text>' or 'throws: <text>'.
 */
export function restoredReadOf(store: SqliteStorage, id: string): string {
	const s = store as unknown as {
		db: Database.Database;
		channelTypes: Map<string, unknown>;
		readRestoredByType(id: string): {
			currentType: string;
			unreadable?: string;
		};
	};
	try {
		s.channelTypes.delete(id);
		const out = s.db.transaction(() => s.readRestoredByType(id))();
		return out.unreadable === undefined
			? 'ok'
			: 'unreadable: ' + out.unreadable;
	} catch (e) {
		return 'throws: ' + (e instanceof Error ? e.message : String(e));
	}
}

/** Delete the channel's rows of `tables` (default the four) from a closed wallet file. */
export function removeRows(file: string, id: string, tables = TABLES): void {
	const db = new Database(file);
	try {
		db.transaction(() => {
			for (const t of tables)
				db.prepare(`DELETE FROM ${t} WHERE channel_id=?`).run(id);
		})();
	} finally {
		db.close();
	}
}

/** Run the repair from a source on a closed wallet file, as the CLI runs it (no lock). */
export async function repairFrom(
	file: string,
	binding: Parameters<typeof SqliteStorage.openFinalWallet>[1],
	source: ISource,
	id: string
): Promise<IRepairResult> {
	if (source.kind === 'frame') {
		const frame = readAssetChannelFrame(source.file, id, MAC);
		if (!frame) throw new Error('not a frame');
		return SqliteStorage.repairAssetChannelFrame(
			file,
			binding,
			frame
		) as unknown as IRepairResult;
	}
	const mac = readBackupMac(source.file);
	const staged = source.file + '.staged';
	fs.copyFileSync(source.file, staged);
	try {
		if (!mac || !timingSafeEqual(await fileMac(MAC, staged), mac))
			throw new Error('Asset channel backup MAC does not match');
		return SqliteStorage.repairAssetSpliceChannel(
			file,
			binding,
			staged,
			id
		) as unknown as IRepairResult;
	} finally {
		fs.rmSync(staged, { force: true });
	}
}

// ---------------------------------------------------------------------------
// Storage, byte level
// ---------------------------------------------------------------------------

interface ITableDump {
	/** Row content (JSON, no rowid) to its rowid (or -1). */
	rows: Map<string, number[]>;
}
export type Dump = Map<string, ITableDump>;

/** Every table's rows, read through the store's own handle (the wallet is held exclusively). */
export function dumpDb(store: SqliteStorage): Dump {
	const db = dbOf(store);
	const out: Dump = new Map();
	const tables = (
		db
			.prepare(
				"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
			)
			.all() as { name: string }[]
	).map((r) => r.name);
	for (const t of tables) {
		let rows: Record<string, unknown>[];
		let withRowid = true;
		try {
			rows = db
				.prepare(`SELECT rowid AS __rowid, * FROM "${t}"`)
				.all() as Record<string, unknown>[];
		} catch {
			withRowid = false;
			rows = db.prepare(`SELECT * FROM "${t}"`).all() as Record<
				string,
				unknown
			>[];
		}
		const map = new Map<string, number[]>();
		for (const r of rows) {
			const rowid = withRowid ? Number(r.__rowid) : -1;
			delete r.__rowid;
			const key = json(r);
			map.set(key, [...(map.get(key) ?? []), rowid]);
		}
		out.set(t, { rows: map });
	}
	return out;
}

/** A short label of a row of one of the channel tables. */
function rowLabel(table: string, key: string): string {
	const r = JSON.parse(key) as Record<string, unknown>;
	if (table === 'final_lifecycle_log')
		return `${String(r.scope)}#${String(r.sequence)}`;
	if (table === 'final_channel_update_log')
		return `update#${String(r.sequence)}`;
	if (table === 'final_opening_candidates')
		return `opening(nonces ${sha(String(r.nonces_json))}, record ${sha(
			String(r.record_json)
		)})`;
	if (table === 'metadata') return `metadata:${String(r.key)}`;
	return sha(key);
}

export interface IDumpDiff {
	/** Rows only before ("-") or only after ("+"), by table. */
	content: string[];
	/** Equal rows whose rowid moved, counted by table. */
	rowids: string[];
}

export function diffDumps(before: Dump, after: Dump): IDumpDiff {
	const content: string[] = [];
	const rowids: string[] = [];
	const names = new Set([...before.keys(), ...after.keys()]);
	for (const t of [...names].sort()) {
		const a = before.get(t)?.rows ?? new Map<string, number[]>();
		const b = after.get(t)?.rows ?? new Map<string, number[]>();
		const gone: string[] = [];
		const added: string[] = [];
		let moved = 0;
		for (const [k, ids] of a) {
			const other = b.get(k);
			if (!other || other.length < ids.length)
				for (let n = other?.length ?? 0; n < ids.length; n++)
					gone.push(rowLabel(t, k));
			else if (json([...ids].sort()) !== json([...other].sort())) moved++;
		}
		for (const [k, ids] of b) {
			const other = a.get(k);
			if (!other || other.length < ids.length)
				for (let n = other?.length ?? 0; n < ids.length; n++)
					added.push(rowLabel(t, k));
		}
		if (gone.length) content.push(`${t}: - ${gone.sort().join(', ')}`);
		if (added.length) content.push(`${t}: + ${added.sort().join(', ')}`);
		if (moved) rowids.push(`${t}: ${moved} rows at new rowids`);
	}
	return { content, rowids };
}

/** The store's reads of the channel, byte level (hashes of their JSON). */
export function storeView(
	store: SqliteStorage,
	id: string
): Record<string, string> {
	const s = store as unknown as Record<string, (...a: unknown[]) => unknown>;
	const call = (name: string, ...a: unknown[]): string => {
		const out = attempt(() => s[name].call(store, ...a));
		return typeof out === 'string' && out.startsWith('throws: ')
			? out
			: sha(json(out ?? null));
	};
	const db = dbOf(store);
	const log = attempt(
		() =>
			db
				.prepare(
					'SELECT COUNT(*) AS n, MAX(sequence) AS m FROM final_channel_update_log WHERE channel_id=?'
				)
				.get(id) as { n: number; m: number | null }
	);
	const last = attempt(() => {
		const r = db
			.prepare(
				'SELECT record FROM final_channel_update_log WHERE channel_id=? ORDER BY sequence DESC LIMIT 1'
			)
			.get(id) as { record: string } | undefined;
		return r ? sha(r.record) : 'none';
	});
	const scopes = attempt(() =>
		(
			db
				.prepare(
					'SELECT scope, COUNT(*) AS n FROM final_lifecycle_log WHERE channel_id=? GROUP BY scope ORDER BY scope'
				)
				.all(id) as { scope: string; n: number }[]
		)
			.map((r) => r.scope + ':' + r.n)
			.join(' ')
	);
	const type = attempt(
		() =>
			(
				s.loadFinalChannelType.call(store, id) as {
					type?: string;
				} | null
			)?.type ?? 'none'
	);
	const records = attempt(() =>
		(s.loadFinalChannelTypeRecords.call(store, id) as { type: string }[])
			.map((r) => r.type)
			.join(',')
	);
	const kinds = attempt(() =>
		conversionEvents(store, id)
			.map((e) => e.kind)
			.join(',')
	);
	const exits = attempt(() =>
		(
			s.loadFinalFundingExits.call(store, id) as {
				fundingTxid: Buffer;
				exit: Buffer;
			}[]
		)
			.map(
				(e) =>
					Buffer.from(e.fundingTxid).reverse().toString('hex').slice(0, 8) +
					'/' +
					sha(e.exit)
			)
			.sort()
			.join(' ')
	);
	const keyIndex = attempt(() =>
		String(
			(
				s.loadAllChannelKeyIndices.call(store) as {
					channelId: string;
					channelIndex: number;
				}[]
			).find((r) => r.channelId === id)?.channelIndex
		)
	);
	return {
		keyIndex: String(keyIndex),
		opening: call('loadFinalOpening', id),
		/** The decrypted opening nonces, field by field (hashes). */
		openingNonces: String(
			attempt(() => {
				const n = (
					s.finalOpeningRecord.call(store, id) as {
						nonces: Record<string, unknown>;
					} | null
				)?.nonces;
				return n
					? Object.keys(n)
							.sort()
							.map((k) => k + '=' + sha(json(n[k])).slice(0, 6))
							.join(' ')
					: 'none';
			})
		),
		type: String(type),
		typeView: call('loadFinalChannelType', id),
		records: String(records),
		active: call('loadFinalActiveFunding', id),
		exits: String(exits),
		kinds: String(kinds),
		released: call('releasedFinalConversions', id),
		assetJournal: attempt(() => {
			const j = store.readAssetSpliceJournal(id) as {
				sequence: number;
				hash: string;
			};
			return j.sequence + '/' + j.hash.slice(0, 16);
		}) as string,
		updateLog:
			typeof log === 'string'
				? log
				: `${log.n} rows, max ${String(log.m)}, last ${String(last)}`,
		scopes: String(scopes),
		spliceAttempts: call('loadFinalSpliceAttempts', id),
		resolution: call('loadFinalResolutionStates', id)
	};
}

export function diffViews(
	a: Record<string, string>,
	b: Record<string, string>
): string[] {
	const out: string[] = [];
	for (const k of Object.keys({ ...a, ...b }))
		if (a[k] !== b[k]) out.push(`${k}: ${a[k]} -> ${b[k]}`);
	return out;
}

// ---------------------------------------------------------------------------
// Events, by a `built` hook
// ---------------------------------------------------------------------------

export interface IEventLog {
	log: [string[], string[]];
	built(manager: ChannelManager, i: 0 | 1): void;
}

const QUIET_EVENTS = new Set(['error', 'broadcast:tx', 'watch:final-opening']);

/** Records every event name a built manager emits, by side (the three the pair records are left out). */
export function eventLog(): IEventLog {
	const log: [string[], string[]] = [[], []];
	return {
		log,
		built(manager: ChannelManager, i: 0 | 1): void {
			const target = manager as unknown as {
				emit(name: string | symbol, ...args: unknown[]): boolean;
			};
			const emit = target.emit.bind(manager);
			target.emit = (name: string | symbol, ...args: unknown[]): boolean => {
				if (typeof name === 'string' && !QUIET_EVENTS.has(name))
					log[i].push(name);
				return emit(name, ...args);
			};
		}
	};
}

// ---------------------------------------------------------------------------
// Actions, shape level
// ---------------------------------------------------------------------------

export interface IMarks {
	sent: number;
	host: number;
	broadcasts: number[];
	watches: number[];
	errors: number[];
	events: number[];
	kinds: number[];
	timers: number;
}

const timeouts = (): number =>
	(process as unknown as { getActiveResourcesInfo(): string[] })
		.getActiveResourcesInfo()
		.filter((r) => r === 'Timeout').length;

export function marksOf(p: IConversionPair, ev?: IEventLog): IMarks {
	const kinds = [0, 1].map((i) => {
		const k = attempt(() => conversionEvents(p.stores[i], p.id).length);
		return typeof k === 'number' ? k : 0;
	});
	return {
		sent: p.link.sent.length,
		host: p.hostLog.length,
		broadcasts: p.broadcasts.map((b) => b.length),
		watches: p.watches.map((w) => w.length),
		errors: p.errors.map((e) => e.length),
		events: ev ? ev.log.map((e) => e.length) : [0, 0],
		kinds,
		timers: timeouts()
	};
}

export interface ISideActions {
	sent: string[];
	host: string[];
	broadcasts: string[];
	watches: string[];
	errors: string[];
	events: string[];
	kindsAdded: string[];
}
export interface IActions {
	sides: [ISideActions, ISideActions];
	timersAdded: number;
}

/** Roles of txids, display order: role names for the comparison. */
export type Roles = Record<string, string>;
const roleOf = (roles: Roles, txid: string): string => roles[txid] ?? 'other';

/** A count summary of a list: "a x2, b". */
export function counted(list: readonly string[]): string {
	const m = new Map<string, number>();
	for (const x of list) m.set(x, (m.get(x) ?? 0) + 1);
	return [...m]
		.sort(([a], [b]) => (a < b ? -1 : 1))
		.map(([k, n]) => (n > 1 ? `${k} x${n}` : k))
		.join(', ');
}

export function actionsSince(
	p: IConversionPair,
	m: IMarks,
	roles: Roles,
	ev?: IEventLog
): IActions {
	const side = (i: 0 | 1): ISideActions => {
		const kindsNow = attempt(() =>
			conversionEvents(p.stores[i], p.id).map((e) => e.kind)
		);
		return {
			sent: p.link.sent
				.slice(m.sent)
				.filter((w) => w.from === i)
				.map((w) => w.name),
			host: p.hostLog
				.slice(m.host)
				.filter((c) => c.side === i)
				.map((c) => c.name),
			broadcasts: p.broadcasts[i]
				.slice(m.broadcasts[i])
				.map((raw) => roleOf(roles, Transaction.fromBuffer(raw).getId())),
			watches: p.watches[i]
				.slice(m.watches[i])
				.map((w) => `${roleOf(roles, w.txid)}:${w.outputIndex}@${w.depth}`),
			errors: p.errors[i].slice(m.errors[i]),
			events: ev ? ev.log[i].slice(m.events[i]) : [],
			kindsAdded:
				typeof kindsNow === 'string' ? [kindsNow] : kindsNow.slice(m.kinds[i])
		};
	};
	return { sides: [side(0), side(1)], timersAdded: timeouts() - m.timers };
}

/** Lines where two runs' actions differ, by side and field (as count summaries). */
export function diffActions(a: IActions, b: IActions): string[] {
	const out: string[] = [];
	for (const i of [0, 1] as const)
		for (const k of Object.keys(a.sides[i]) as (keyof ISideActions)[]) {
			const x = counted(a.sides[i][k]);
			const y = counted(b.sides[i][k]);
			if (x !== y) out.push(`side ${i} ${k}: [${x}] -> [${y}]`);
		}
	if (a.timersAdded !== b.timersAdded)
		out.push(`timers added: ${a.timersAdded} -> ${b.timersAdded}`);
	return out;
}

// ---------------------------------------------------------------------------
// The restart
// ---------------------------------------------------------------------------

/**
 * Clear a manager's asset splice expiry timers before its crash: the
 * crashed manager is gone, as a process would be, and a timer left armed
 * would read its closed store later in the process.
 */
export function clearCrashedTimers(manager: ChannelManager): void {
	const splice = (
		manager as unknown as {
			assetSplice?: { live: Map<string, { expires?: NodeJS.Timeout }> };
		}
	).assetSplice;
	for (const s of splice?.live.values() ?? [])
		if (s.expires) clearTimeout(s.expires);
}

export interface IRestartOptions {
	mode: 'plain' | 'restore';
	source?: ISource;
	binding: Parameters<typeof SqliteStorage.openFinalWallet>[1];
	/** The tables whose rows are deleted (default TABLES). */
	tables?: string[];
	/** The chain watcher's reports at the start, before the reconnect. */
	feed?: (i: 0 | 1) => void | Promise<void>;
	/** false: no reconnect after the feed. */
	reconnect?: boolean;
}

export interface IRestartResult {
	/** What openFinalWallet threw with the rows gone (restore mode). */
	threw?: string;
	repair?: IRepairResult;
	repairError?: string;
	openError?: string;
	storage: IDumpDiff;
	views: string[];
	/** Reached the start (the store opened and the manager was built). */
	started: boolean;
	/** What the start threw (the feed, the reconnect). */
	startErrors: string[];
	/** The device's stream counts right after the open. */
	counts?: StreamCounts;
	/** The row's and the device's reconnect promises right after the open. */
	promises?: { row: (string | null)[]; device: (string | null)[] };
}

/**
 * Restart side i in `mode`. In restore mode the repair runs inside the
 * crash, with the wallet closed, as `performAssetChannelRestore` runs it:
 * a frame through `readAssetChannelFrame` and `repairAssetChannelFrame`, a
 * snapshot through its MAC (checked before the crash, the only async part)
 * and `repairAssetSpliceChannel` on a staged copy. The instance lock and
 * the legacy marker check of the CLI wrapper are left out.
 */
export async function restartSide(
	p: IConversionPair,
	i: 0 | 1,
	options: IRestartOptions
): Promise<IRestartResult> {
	const id = p.id;
	const file = fileOf(p.stores[i]);
	const result: IRestartResult = {
		storage: { content: [], rowids: [] },
		views: [],
		started: false,
		startErrors: []
	};
	let staged: string | undefined;
	if (options.mode === 'restore') {
		const src = options.source;
		if (!src || src.error) {
			result.repairError = 'no source: ' + String(src?.error ?? 'none');
		} else if (src.kind === 'snapshot') {
			const mac = readBackupMac(src.file);
			staged = src.file + '.staged';
			fs.copyFileSync(src.file, staged);
			if (!mac || !timingSafeEqual(await fileMac(MAC, staged), mac))
				result.repairError = 'Asset channel backup MAC does not match';
		}
	}
	const before = dumpDb(p.stores[i]);
	const viewBefore = storeView(p.stores[i], id);
	let opened = false;
	clearCrashedTimers(p.managers[i]);
	try {
		p.crash(i, {
			afterCrash: () => {
				p.stores[i].close();
				if (options.mode === 'restore') {
					removeRows(file, id, options.tables ?? TABLES);
					try {
						SqliteStorage.openFinalWallet(file, options.binding).close();
					} catch (e) {
						result.threw = (e as Error).message;
					}
					if (!result.repairError)
						try {
							if (options.source!.kind === 'frame') {
								const frame = readAssetChannelFrame(
									options.source!.file,
									id,
									MAC
								);
								if (!frame) throw new Error('not a frame');
								result.repair = SqliteStorage.repairAssetChannelFrame(
									file,
									options.binding,
									frame
								) as unknown as IRepairResult;
							} else
								result.repair = SqliteStorage.repairAssetSpliceChannel(
									file,
									options.binding,
									staged!,
									id
								) as unknown as IRepairResult;
						} catch (e) {
							result.repairError = (e as Error).message;
						}
				}
				try {
					p.stores[i] = SqliteStorage.openFinalWallet(file, options.binding);
					opened = true;
					// Right after the open, before the manager's start writes.
					result.counts = deviceCounts(p.stores[i], id);
					result.promises = promisesOf(p.stores[i], id);
				} catch (e) {
					result.openError = (e as Error).message;
					// The pair then builds over a closed store; the case stops here.
				}
			}
		});
	} catch (e) {
		if (opened) throw e;
		result.openError =
			(result.openError ?? '') + ' / build: ' + (e as Error).message;
	}
	if (staged) fs.rmSync(staged, { force: true });
	if (!opened) return result;
	const after = dumpDb(p.stores[i]);
	const viewAfter = storeView(p.stores[i], id);
	result.storage = diffDumps(before, after);
	result.views = diffViews(viewBefore, viewAfter);
	result.started = true;
	// A throw at the start is recorded and the start goes on, as far as it can.
	try {
		await options.feed?.(i);
	} catch (e) {
		result.startErrors.push('feed: ' + (e as Error).message);
	}
	try {
		if (options.reconnect !== false) await p.reconnect();
		await settleLong(p);
	} catch (e) {
		result.startErrors.push('reconnect: ' + (e as Error).message);
	}
	return result;
}

// ---------------------------------------------------------------------------
// The two runs
// ---------------------------------------------------------------------------

export interface IStateRun {
	p: IConversionPair;
	roles: Roles;
	/** The sides to restart, in order, each with its source. */
	steps: { side: 0 | 1; source: ISource }[];
	feed?: (i: 0 | 1) => void | Promise<void>;
	/** false: no reconnect after a restart's feed. */
	reconnect?: boolean;
	/** Checks after the restarts (both runs), as plain data. */
	after?: () => Promise<Record<string, unknown>>;
}

export interface IRunResult {
	mode: 'plain' | 'restore';
	restarts: (IRestartResult & { side: 0 | 1; source: ISource })[];
	actions: IActions[];
	after?: Record<string, unknown>;
	error?: string;
}

export async function runState(
	mode: 'plain' | 'restore',
	prefix: string,
	build: (s: Scratch, ev: IEventLog) => Promise<IStateRun>
): Promise<IRunResult> {
	// Each run starts with the stub coins of a fresh pair (a later
	// conversion's salt would otherwise carry over from the first run).
	STUB_COIN.salt = '';
	const s = scratch(prefix + '-' + mode + '-');
	const ev = eventLog();
	const out: IRunResult = { mode, restarts: [], actions: [] };
	try {
		const run = await build(s, ev);
		for (const step of run.steps) {
			const binding = run.p.bindings?.[step.side];
			if (!binding) throw new Error('the pair has no bindings');
			const m = marksOf(run.p, ev);
			const r = await restartSide(run.p, step.side, {
				mode,
				source: step.source,
				binding,
				feed: run.feed,
				reconnect: run.reconnect
			});
			out.restarts.push({ ...r, side: step.side, source: step.source });
			out.actions.push(actionsSince(run.p, m, run.roles, ev));
			if (!r.started) break;
		}
		if (run.after && out.restarts.every((r) => r.started))
			out.after = await run.after();
	} catch (e) {
		out.error = (e as Error).stack ?? String(e);
	} finally {
		s.release();
		STUB_COIN.salt = '';
	}
	return out;
}

export interface IStateReport {
	state: string;
	plain: IRunResult;
	restore: IRunResult;
	/** Per restart: the action lines that differ (plain -> restore). */
	actionDiffs: string[][];
	afterDiff: string[];
}

/** Run a state twice, a plain restart then a restore, and compare. */
export async function restoreState(
	state: string,
	build: (s: Scratch, ev: IEventLog) => Promise<IStateRun>
): Promise<IStateReport> {
	const plain = await runState('plain', 'restore-' + state, build);
	const restore = await runState('restore', 'restore-' + state, build);
	const actionDiffs = restore.actions.map((b, k) =>
		plain.actions[k] ? diffActions(plain.actions[k], b) : ['no plain run']
	);
	const afterDiff: string[] = [];
	for (const k of Object.keys({ ...plain.after, ...restore.after }))
		if (json(plain.after?.[k]) !== json(restore.after?.[k]))
			afterDiff.push(
				`${k}: ${json(plain.after?.[k])} -> ${json(restore.after?.[k])}`
			);
	return { state, plain, restore, actionDiffs, afterDiff };
}

/** One line per restart, for the log. */
export function summary(r: IStateReport): string {
	const lines = [`== ${r.state}`];
	for (const [k, x] of r.restore.restarts.entries()) {
		const a = r.plain.restarts[k];
		lines.push(
			`  restart ${k} side ${x.side} from ${x.source.kind}: threw=${String(
				x.threw
			)} startErrors=${json(x.startErrors)} repair=${
				x.repairError ? 'ERROR ' + x.repairError : json(x.repair)
			} open=${x.openError ?? 'ok'} started=${x.started}`
		);
		lines.push(
			`    storage(restore): ${json(x.storage)} views: ${json(x.views)}`
		);
		if (a)
			lines.push(
				`    storage(plain): ${json(a.storage)} views: ${json(
					a.views
				)} startErrors(plain): ${json(a.startErrors)}`
			);
		lines.push(`    actions diff: ${json(r.actionDiffs[k])}`);
	}
	if (r.plain.error) lines.push('  plain run error: ' + r.plain.error);
	if (r.restore.error) lines.push('  restore run error: ' + r.restore.error);
	lines.push('  after diff: ' + json(r.afterDiff));
	return lines.join('\n');
}

/** A content diff without the two tables a repair re-encrypts. */
const kept = (d: IDumpDiff): string[] =>
	d.content.filter(
		(line) => !REENCRYPTED.some((t) => line.startsWith(t + ':'))
	);

export interface IExpected {
	/** The restored channel's current type at each restart, in order. */
	types: ('plain' | 'asset')[];
}

/**
 * The state proof (contract section 11): each restore repairs and starts
 * as the plain restart does, in reads, rows, actions and continuation; the
 * result names the type and every stream's sequences; and after the open
 * the opening row's reconnect promises are the device's.
 */
export function expectAsRestart(r: IStateReport, expected: IExpected): void {
	const where = (k: number, what: string): string =>
		`${r.state}, restart ${k}: ${what}\n${summary(r)}`;
	expect(r.plain.error, where(-1, 'the plain run')).to.equal(undefined);
	expect(r.restore.error, where(-1, 'the restore run')).to.equal(undefined);
	expect(r.restore.restarts.length, where(-1, 'restarts')).to.equal(
		expected.types.length
	);
	for (const [k, x] of r.restore.restarts.entries()) {
		const plain = r.plain.restarts[k];
		expect(x.threw, where(k, 'the rows gone')).to.equal(MISSING);
		expect(x.repairError, where(k, 'the repair')).to.equal(undefined);
		expect(x.openError, where(k, 'the open')).to.equal(undefined);
		expect(x.started, where(k, 'started')).to.equal(true);
		const repair = x.repair!;
		expect(repair.openingRestored, where(k, 'openingRestored')).to.equal(true);
		expect(repair.currentType, where(k, 'currentType')).to.equal(
			expected.types[k]
		);
		expect(repair.streams, where(k, 'streams')).to.not.equal(undefined);
		for (const name of STREAMS) {
			const got = repair.streams?.[name];
			expect(got?.currentSequence, where(k, name + ' current')).to.equal(
				x.counts![name]
			);
			expect(got?.snapshotSequence, where(k, name + ' snapshot')).to.equal(
				x.source.legacy ? undefined : x.source.counts![name]
			);
			if (got?.snapshotSequence !== undefined)
				expect(got.snapshotSequence).to.be.at.most(got.currentSequence);
		}
		expect(x.views, where(k, 'the store reads')).to.deep.equal(plain.views);
		expect(kept(x.storage), where(k, 'the rows')).to.deep.equal(
			kept(plain.storage)
		);
		expect(x.startErrors, where(k, 'the start')).to.deep.equal(
			plain.startErrors
		);
		expect(r.actionDiffs[k], where(k, 'the actions')).to.deep.equal([]);
		expect(x.promises!.row, where(k, 'the promises')).to.deep.equal(
			x.promises!.device
		);
	}
	expect(r.afterDiff, where(-1, 'the continuation')).to.deep.equal([]);
}

// ---------------------------------------------------------------------------
// Sources taken before a state: a frame at the first build of each side
// ---------------------------------------------------------------------------

export interface IFrameHook {
	frames: [ISource | undefined, ISource | undefined];
	built(manager: ChannelManager, i: 0 | 1): void;
}

/**
 * A `built` hook that writes side i's frame of the pair's channel at the
 * first build of side i's manager (before any conversion), and passes
 * every build to `also`.
 */
export function frameAtBuild(
	dir: () => string,
	also?: (manager: ChannelManager, i: 0 | 1) => void
): IFrameHook {
	const frames: IFrameHook['frames'] = [undefined, undefined];
	let where: string | undefined;
	return {
		frames,
		built(manager: ChannelManager, i: 0 | 1): void {
			also?.(manager, i);
			if (frames[i]) return;
			where ??= dir();
			const store = (
				manager as unknown as {
					config: { finalOpening: { storage: SqliteStorage } };
				}
			).config.finalOpening.storage;
			const file = path.join(where, `frame-before-${i}.src`);
			try {
				const id = store.loadFinalOpenings()[0].channelId;
				writeAssetChannelFrame(file, MAC, () =>
					store.createAssetChannelRecoveryFrame(id)
				);
				frames[i] = { kind: 'frame', file, counts: deviceCounts(store, id) };
			} catch (e) {
				frames[i] = { kind: 'frame', file, error: (e as Error).message };
			}
		}
	};
}

/** The start's chain reports: the tip, the startup restore, then each funding at its height. */
export function feedOf(
	p: IConversionPair,
	tip: () => number,
	observed: () => readonly (readonly [string, number])[]
): (i: 0 | 1) => void {
	return (i: 0 | 1): void => {
		const m = p.managers[i];
		m.handleNewBlock(tip());
		m.restoreFinalOpeningBroadcasts();
		for (const [txid, height] of observed()) {
			m.observeFinalFunding(p.id, txid, height, false);
			m.handleFundingConfirmed(p.channelId, txid as never);
		}
	};
}

/** The start's reports as `watchedAsset` and the pair's reconnect make them. */
export function releasedFeed(x: IExitPair): (i: 0 | 1) => void {
	return (i: 0 | 1): void => {
		const m = x.p.managers[i];
		m.handleNewBlock(PAIR_HEIGHT);
		m.restoreFinalOpeningBroadcasts();
		if (x.kind === 'asset') {
			m.observeAssetOpeningAnchor(x.p.id, true, undefined, PAIR_HEIGHT);
			m.observeFinalFunding(x.p.id, x.parent, PAIR_HEIGHT, false);
		}
	};
}
