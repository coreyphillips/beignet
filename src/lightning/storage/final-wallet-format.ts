import type Database from 'better-sqlite3';
import nodePath from 'path';
import {
	SIGNER_SUFFIX,
	SIGNER_TABLE,
	protectOriginalBackupDestination,
	verifyStagedDaemonDevice,
	markOpeningBackup,
	FinalOpeningAuthority
} from './final-opening-authority';
import {
	nodeWalletFiles,
	syncDirectory,
	syncPath,
	type IFinalWalletFiles
} from './final-wallet-files';
import { loadBetterSqlite3 } from './sqlite-binding';
import { nodeFs } from '../../utils/node-builtins';
import { CodedError } from '../../utils/errors';
import { isValidPublicKey } from '../crypto/ecdh';
import { finalWalletGeneration } from './final-wallet-generation';
import {
	admitsFinalIdentity,
	admitsFinalNetwork,
	finalNetworkNamed
} from './final-wallet-network';
import { decryptValue, encryptValue, hkdfKey } from './encryption';

export interface IFinalWalletBinding {
	/** Distinct identity for fresh wallets that can revoke earlier exits. */
	finalCommitmentUpdates?: boolean;
	/** Fresh regtest wallets with authority to open dual-funded asset channels. */
	dualFundedAssets?: boolean;
	/** Fresh regtest wallets capable of retaining multiple generations of asset funding. */
	assetSplice?: boolean;
	/** Fresh regtest enrollment with a distinct recoverable asset channel type. */
	assetSpliceRecovery?: boolean;
	/** Fresh enrollment, on regtest or mainnet, that runs plain final channels and recoverable asset channels side by side. */
	assetConversion?: boolean;
	encryptionKey: Buffer;
	nodeId: string;
	network: 'mainnet' | 'testnet' | 'regtest' | 'signet';
}

/**
 * Why a wallet does not change its kind, or why a final one does not start on
 * this device. `channelIds` are the channels that the reason is about.
 */
export class FinalWalletError extends CodedError<
	| 'NO_WALLET'
	| 'WALLET_IN_USE'
	| 'WALLET_ROW_UNREADABLE'
	| 'OLD_ASSET_CHANNEL'
	| 'FINAL_CHANNEL_OPEN'
	| 'WALLET_MOVED'
	| 'WALLET_OUTDATED'
	| 'SIGNER_MISSING'
> {
	constructor(
		code: FinalWalletError['code'],
		message: string,
		readonly channelIds: string[] = [],
		options?: { cause?: unknown }
	) {
		super(code, message, options);
		this.name = 'FinalWalletError';
	}
}

const MARKER_KEY_INFO = 'beignet-final-wallet-format-v1';
const sidecars = ['-wal', '-shm', '-journal'];

export function finalWalletIdentity(
	path: string,
	binding: IFinalWalletBinding
): string {
	if (
		!path ||
		path.trim() !== path ||
		path === ':memory:' ||
		path.includes('\0')
	)
		throw new Error('A final wallet requires a database file');
	if (
		!Buffer.isBuffer(binding.encryptionKey) ||
		binding.encryptionKey.length !== 32
	)
		throw new Error('A final wallet requires a 32-byte encryption key');
	if (
		typeof binding.nodeId !== 'string' ||
		!/^(02|03)[0-9a-f]{64}$/.test(binding.nodeId) ||
		!isValidPublicKey(Buffer.from(binding.nodeId, 'hex'))
	)
		throw new Error('Invalid final wallet node ID');
	if (!finalNetworkNamed(binding.network))
		throw new Error('Invalid final wallet network');
	const generation = finalWalletGeneration(
		binding.finalCommitmentUpdates,
		binding.dualFundedAssets,
		binding.assetSplice,
		binding.assetSpliceRecovery,
		binding.assetConversion
	);
	if (generation !== 1 && !admitsFinalNetwork(generation, binding.network))
		throw new Error('This final wallet generation requires regtest');
	return JSON.stringify([generation, binding.nodeId, binding.network]);
}

export function assertUnusedWalletPath(path: string): void {
	const fs = nodeFs();
	for (const suffix of [
		'',
		...sidecars,
		SIGNER_SUFFIX,
		...sidecars.map((s) => SIGNER_SUFFIX + s)
	]) {
		if (fs.lstatSync(path + suffix, { throwIfNoEntry: false }))
			throw new Error('Final wallet creation requires an unused database path');
	}
}

/**
 * Inspect a restore source or destination without migrating it. A complete
 * SQLite image has at least one 512-byte page. Short files have no schema.
 */
export function assertLegacyWalletFile(path: string): void {
	if (nodeFs().lstatSync(path + SIGNER_SUFFIX, { throwIfNoEntry: false }))
		throw new Error('An original final wallet requires its bound opener');
	assertLegacyWalletDatabase(path);
}

/** Inspect the database even if a stray signer is beside it. */
export function assertLegacyWalletDatabase(path: string): void {
	if (hasFinalWalletFormat(path))
		throw new Error('Final wallet requires its bound opener');
}

export function hasFinalWalletFormat(path: string): boolean {
	const status = nodeFs().statSync(path, { throwIfNoEntry: false });
	if (!status || status.size < 512) return false;
	const Sqlite = loadBetterSqlite3();
	const db = new Sqlite(path, {
		readonly: true,
		fileMustExist: true,
		timeout: 0
	});
	try {
		if (
			db
				.prepare("SELECT 1 FROM sqlite_master WHERE name='final_wallet_format'")
				.get()
		)
			return true;
		// Partial final schemas and signer files are not ordinary databases.
		checkWalletFormat(db);
		return false;
	} finally {
		db.close();
	}
}

export function assertExistingWalletFile(
	path: string,
	files: IFinalWalletFiles = nodeWalletFiles
): void {
	if (!files.exists(path))
		throw new FinalWalletError('NO_WALLET', `There is no wallet at ${path}`);
}

/** Publish the finished, closed SQLite image without replacing a racing creator. */
export function installFreshWallet(
	path: string,
	initialize: (file: string) => void
): void {
	assertUnusedWalletPath(path);
	const fs = nodeFs();
	const stage = fs.mkdtempSync(path + '.new-');
	const file = stage + '/wallet.db';
	try {
		initialize(file);
		syncPath(file);
		assertUnusedWalletPath(path);
		syncPath(file + SIGNER_SUFFIX);
		fs.linkSync(file + SIGNER_SUFFIX, path + SIGNER_SUFFIX);
		try {
			// Make the authority durable before the wallet can refer to it.
			syncDirectory(stage + '/..');
			fs.linkSync(file, path);
		} catch (error) {
			const ours = fs.statSync(file + SIGNER_SUFFIX, { bigint: true });
			const installed = fs.lstatSync(path + SIGNER_SUFFIX, {
				bigint: true,
				throwIfNoEntry: false
			});
			if (installed?.dev === ours.dev && installed.ino === ours.ino)
				fs.unlinkSync(path + SIGNER_SUFFIX);
			throw error;
		}
		syncDirectory(stage + '/..');
	} finally {
		// This directory was created uniquely for this attempt.
		fs.rmSync(stage, { recursive: true, force: true });
	}
}

/** Finish only the second exclusive link of a fresh, authenticated final wallet. */
export function finishStagedDaemonWallet(
	file: string,
	binding: IFinalWalletBinding
): void {
	const fs = nodeFs();
	const identity = finalWalletIdentity(file, binding);
	if (!admitsFinalIdentity(identity))
		throw new Error('Expected a final wallet that may run on its network');
	const signerFile = file + SIGNER_SUFFIX;
	const installed = fs.lstatSync(signerFile, { bigint: true });
	if (!installed.isFile())
		throw new Error('Expected an original opening signer');
	for (const suffix of [
		'',
		...sidecars,
		...sidecars.map((s) => SIGNER_SUFFIX + s)
	])
		if (fs.lstatSync(file + suffix, { throwIfNoEntry: false }))
			throw new Error('Opening wallet destination is occupied');
	const parent = nodePath.dirname(file);
	const prefix = nodePath.basename(file) + '.new-';
	const stages = fs
		.readdirSync(parent, { withFileTypes: true })
		.filter((entry) => {
			if (
				!entry.isDirectory() ||
				!entry.name.startsWith(prefix) ||
				!/^[A-Za-z0-9]{6}$/.test(entry.name.slice(prefix.length))
			)
				return false;
			const stageSigner =
				nodePath.join(parent, entry.name, 'wallet.db') + SIGNER_SUFFIX;
			const stat = fs.lstatSync(stageSigner, {
				bigint: true,
				throwIfNoEntry: false
			});
			return (
				stat?.isFile() &&
				stat.dev === installed.dev &&
				stat.ino === installed.ino
			);
		});
	if (stages.length !== 1)
		throw new Error(
			'Cannot identify the interrupted original wallet installation'
		);
	const stage = nodePath.join(parent, stages[0].name);
	const staged = nodePath.join(stage, 'wallet.db');
	const source = fs.lstatSync(staged, { bigint: true });
	if (!source.isFile()) throw new Error('Invalid original wallet stage');
	for (const suffix of sidecars)
		if (
			fs.lstatSync(staged + suffix, { throwIfNoEntry: false }) ||
			fs.lstatSync(staged + SIGNER_SUFFIX + suffix, { throwIfNoEntry: false })
		)
			throw new Error('Staged wallet contains unfinished SQLite state');
	const Sqlite = loadBetterSqlite3();
	const ro = { readonly: true, fileMustExist: true, timeout: 0 };
	// SQLite can create WAL sidecars even on a read-only open. Inspect private
	// copies so interruption during validation cannot leave either original dirty.
	const scratch = fs.mkdtempSync(nodePath.join(stage, 'verify-'));
	try {
		const snapshot = nodePath.join(scratch, 'wallet.db');
		fs.copyFileSync(staged, snapshot);
		fs.copyFileSync(signerFile, snapshot + SIGNER_SUFFIX);
		const db = new Sqlite(snapshot, ro);
		try {
			checkWalletFormat(db, binding.encryptionKey, identity);
			if (
				db.prepare('SELECT 1 FROM final_opening_candidates LIMIT 1').get() ||
				db.prepare('SELECT 1 FROM channels LIMIT 1').get()
			)
				throw new Error('Staged final wallet already holds channels');
			const signer = new Sqlite(snapshot + SIGNER_SUFFIX, ro);
			try {
				verifyStagedDaemonDevice(
					db,
					signer,
					staged,
					file,
					binding.encryptionKey,
					identity
				);
			} finally {
				signer.close();
			}
		} finally {
			db.close();
		}
	} finally {
		fs.rmSync(scratch, { recursive: true, force: true });
	}
	const current = fs.lstatSync(staged, { bigint: true });
	const companion = fs.lstatSync(signerFile, { bigint: true });
	if (
		current.dev !== source.dev ||
		current.ino !== source.ino ||
		companion.dev !== installed.dev ||
		companion.ino !== installed.ino
	)
		throw new Error('Opening wallet stage changed before publication');
	fs.linkSync(staged, file);
	syncDirectory(parent);
	// Remove only the two authenticated aliases. Leave unrelated files in the directory.
	fs.unlinkSync(staged);
	fs.unlinkSync(staged + SIGNER_SUFFIX);
	if (fs.readdirSync(stage).length === 0) fs.rmdirSync(stage);
	syncDirectory(parent);
}

type SchemaEntry = { type: string; name: string; sql: string | null };
type BackupTable = { name: string; type: string; wr: number };
const appendOnlyTrigger =
	"CREATE TRIGGER recovery_frames_append_only BEFORE UPDATE ON recovery_frames BEGIN SELECT RAISE(ABORT, 'recovery_frames is append-only'); END";

function quoteIdentifier(name: string): string {
	return '"' + name.replace(/"/g, '""') + '"';
}

/** Serialize comparison and replacement on the destination's own SQLite writer lock. */
function updateFinalBackup(
	destination: string,
	snapshot: Database.Database,
	key: Buffer,
	identity: string,
	lineage: string | null,
	checkProgress: (old: Database.Database, next: Database.Database) => void
): void {
	assertExistingWalletFile(destination);
	if (
		nodeFs().lstatSync(destination + SIGNER_SUFFIX, { throwIfNoEntry: false })
	)
		throw new Error('Cannot replace an original final wallet with a backup');
	const Sqlite = loadBetterSqlite3();
	const db = new Sqlite(destination, { fileMustExist: true });
	try {
		db.pragma('synchronous = FULL');
		db.prepare('ATTACH DATABASE ? AS snapshot').run(snapshot.name);
		db.transaction(() => {
			checkWalletFormat(db, key, identity);
			protectOriginalBackupDestination(db, destination, key, identity, lineage);
			checkProgress(db, snapshot);
			const schema = (name: 'main' | 'snapshot'): SchemaEntry[] =>
				db
					.prepare(
						`SELECT type,name,sql FROM ${name}.sqlite_schema ORDER BY type,name`
					)
					.all() as SchemaEntry[];
			// A backup from before the wallet had this table gets it here.
			const added = ({ type, name }: SchemaEntry): boolean =>
				type === 'table' && name === 'peer_commitment_txids';
			const { sql } = schema('snapshot').find(added) ?? {};
			if (sql && !schema('main').some(added)) db.exec(sql);
			const objects = schema('main');
			if (JSON.stringify(objects) !== JSON.stringify(schema('snapshot')))
				throw new Error('Cannot update backups with different SQLite schemas');
			for (const field of ['application_id', 'user_version']) {
				if (
					db.pragma('main.' + field, { simple: true }) !==
					db.pragma('snapshot.' + field, { simple: true })
				)
					throw new Error(
						'Cannot update backups with different SQLite headers'
					);
			}
			if (
				objects.some(
					(object) =>
						object.type === 'trigger' &&
						object.sql?.replace(/\s+/g, ' ').trim() !== appendOnlyTrigger
				)
			)
				throw new Error(
					'Cannot update a final backup with unsupported triggers'
				);
			const tables = db.pragma('main.table_list') as BackupTable[];
			if (
				tables.some(
					(table) =>
						!['table', 'view'].includes(table.type) ||
						(table.name.startsWith('sqlite_') &&
							!['sqlite_schema', 'sqlite_sequence'].includes(table.name))
				)
			)
				throw new Error(
					'Cannot update a final backup with unsupported SQLite tables'
				);
			// Preserve rowids, including gaps, and copy the sequence high-water marks last.
			for (const { name, wr, type } of tables) {
				if (type !== 'table' || name.startsWith('sqlite_')) continue;
				const table = quoteIdentifier(name);
				const fields = db
					.prepare('SELECT name FROM pragma_table_info(?, ?) ORDER BY cid')
					.all(name, 'main') as { name: string }[];
				const names = fields.map((f) => quoteIdentifier(f.name));
				if (!wr) names.unshift('rowid');
				const columns = names.join(',');
				db.exec(`DELETE FROM main.${table}`);
				const inserted = db
					.prepare(
						`INSERT INTO main.${table} (${columns}) SELECT ${columns} FROM snapshot.${table}`
					)
					.run();
				const total = db
					.prepare(`SELECT COUNT(*) AS count FROM snapshot.${table}`)
					.get() as { count: number };
				if (inserted.changes !== total.count)
					throw new Error('Incomplete final wallet backup table');
			}
			if (
				objects.some((o) => o.type === 'table' && o.name === 'sqlite_sequence')
			)
				db.exec(
					'DELETE FROM main.sqlite_sequence; INSERT INTO main.sqlite_sequence (rowid,name,seq) SELECT rowid,name,seq FROM snapshot.sqlite_sequence'
				);
			// Check the copied recovery records in the opposite direction before committing.
			checkProgress(snapshot, db);
		}).immediate();
	} finally {
		db.close();
	}
}

/**
 * A backup begun at an unused path must not race a new wallet into the same
 * file. Publish the completed image without replacement. Existing backups
 * retain SQLite's online update semantics after their format is checked.
 */
export async function backUpWalletFile(
	db: Database.Database,
	path: string,
	key: Buffer | undefined,
	identity: string | undefined,
	checkProgress: (old: Database.Database, next: Database.Database) => void
): Promise<void> {
	// The SQLite binding trims the path before opening it.
	const destination = path.trim();
	if (!destination || destination === ':memory:')
		throw new Error('Invalid backup filename');
	const fs = nodeFs();
	if (!identity || !key) {
		// Exclusive create prevents a racing final wallet installation even on
		// removable filesystems without hard links. SQLite handles the copy.
		if (!fs.lstatSync(destination, { throwIfNoEntry: false })) {
			assertUnusedWalletPath(destination);
			let reserved: import('fs').BigIntStats | undefined;
			try {
				const fd = fs.openSync(destination, 'wx', 0o600);
				try {
					reserved = fs.fstatSync(fd, { bigint: true });
				} finally {
					fs.closeSync(fd);
				}
			} catch (err) {
				if (err.code !== 'EEXIST') throw err;
			}
			if (reserved) {
				try {
					await db.backup(destination);
				} catch (err) {
					const current = fs.lstatSync(destination, {
						bigint: true,
						throwIfNoEntry: false
					});
					if (
						current?.dev === reserved.dev &&
						current.ino === reserved.ino &&
						current.size === 0n
					)
						fs.unlinkSync(destination);
					throw err;
				}
				return;
			}
		}
		assertLegacyWalletFile(destination);
		await db.backup(destination);
		return;
	}

	const stage = fs.mkdtempSync(destination + '.backup-');
	const file = stage + '/wallet.db';
	try {
		await db.backup(file);
		if (process.platform !== 'win32') fs.chmodSync(file, 0o600);
		const Sqlite = loadBetterSqlite3();
		const backup = new Sqlite(file, { fileMustExist: true });
		try {
			// The role must be durable before publishing any externally visible copy.
			backup.pragma('journal_mode = DELETE');
			const lineage = markOpeningBackup(backup, key, identity);
			syncPath(file);
			if (!fs.lstatSync(destination, { throwIfNoEntry: false })) {
				assertUnusedWalletPath(destination);
				try {
					fs.linkSync(file, destination);
					syncDirectory(stage + '/..');
					return;
				} catch (err) {
					if (err.code !== 'EEXIST') throw err;
				}
			}
			updateFinalBackup(
				destination,
				backup,
				key,
				identity,
				lineage,
				checkProgress
			);
		} finally {
			backup.close();
		}
	} finally {
		fs.rmSync(stage, { recursive: true, force: true });
	}
}

/**
 * Capture the database before the signer so any difference can be replayed.
 * Use the live SQLite handles only. Closing an fs descriptor to either file
 * here would drop this process's SQLite locks.
 */
export async function backUpWalletPair(
	db: Database.Database,
	signer: FinalOpeningAuthority,
	destination: string,
	key: Buffer,
	identity: string,
	overwrite: boolean,
	checkProgress: (old: Database.Database, next: Database.Database) => void
): Promise<void> {
	const fs = nodeFs();
	const Sqlite = loadBetterSqlite3();
	const signerPath = destination + SIGNER_SUFFIX;
	const stage = fs.mkdtempSync(destination + '.backup-');
	const dbFile = nodePath.join(stage, 'wallet.db');
	const signerFile = dbFile + SIGNER_SUFFIX;
	const parent = nodePath.dirname(destination);
	const files = [signerFile, dbFile];
	try {
		for (let attempt = 0; attempt < 3; attempt++) {
			for (const file of files) nodeWalletFiles.remove(file);
			await db.backup(dbFile);
			await signer.backup(signerFile);
			for (const file of files) {
				if (process.platform !== 'win32') fs.chmodSync(file, 0o600);
				const copy = new Sqlite(file, { fileMustExist: true });
				try {
					copy.pragma('journal_mode = DELETE');
				} finally {
					copy.close();
				}
				syncPath(file);
			}
			const next = new Sqlite(dbFile, { readonly: true, fileMustExist: true });
			try {
				const known = next.prepare(
					'SELECT 1 FROM final_opening_candidates WHERE channel_id=?'
				);
				// A whole new channel cannot be reconstructed from signer records.
				if (!signer.signedOpenings().every((id) => known.get(id))) continue;
				const existing = [destination, signerPath].map((file) => {
					const status = fs.lstatSync(file, { throwIfNoEntry: false });
					if (status && (!overwrite || !status.isFile() || status.nlink !== 1))
						throw new Error('Backup destination already exists: ' + file);
					if (
						sidecars.some((s) =>
							fs.lstatSync(file + s, { throwIfNoEntry: false })
						)
					)
						throw new Error('Backup destination has SQLite sidecars');
					return !!status;
				});
				const replace = existing.every(Boolean);
				if (replace) {
					const old = new Sqlite(destination, {
						readonly: true,
						fileMustExist: true,
						timeout: 0
					});
					try {
						checkWalletFormat(old, key, identity);
						const previous = FinalOpeningAuthority.find(
							old,
							destination,
							key,
							identity,
							nodeWalletFiles
						);
						try {
							if (!previous || !signer.mayReplace(previous))
								throw new Error(
									'Only an older backup pair of this wallet can be replaced'
								);
							checkProgress(old, next);
						} finally {
							previous?.close();
						}
					} finally {
						old.close();
					}
				} else if (existing.some(Boolean))
					throw new Error('Cannot replace an incomplete backup pair');
				// Publish in reverse order. Interruption cannot leave a newer DB
				// with an older signer. A new backup never replaces a racing writer.
				for (const [from, to] of [
					[signerFile, signerPath],
					[dbFile, destination]
				]) {
					if (replace) fs.renameSync(from, to);
					else fs.linkSync(from, to);
					syncDirectory(parent);
				}
				return;
			} finally {
				next.close();
			}
		}
		throw new Error('Final channel opening raced with pair backup, retry');
	} finally {
		fs.rmSync(stage, { recursive: true, force: true });
	}
}

/**
 * Called on a private, freshly initialized database before publication, or in
 * the transaction that upgrades an existing wallet.
 */
export function installWalletMarker(
	db: Database.Database,
	key: Buffer,
	identity: string
): void {
	db.transaction(() => {
		db.exec(`
			ALTER TABLE channels RENAME COLUMN state_json TO channel_state_v2;
			CREATE TABLE final_wallet_format (
				id INTEGER PRIMARY KEY CHECK (id = 1),
				identity TEXT NOT NULL
			);
			CREATE TABLE final_opening_candidates (
				channel_id TEXT NOT NULL PRIMARY KEY,
				funding_outpoint TEXT NOT NULL UNIQUE,
				record_json TEXT NOT NULL,
				nonces_json TEXT NOT NULL
			);
		`);
		const generation = JSON.parse(identity)[0];
		if (
			generation === 2 ||
			generation === 4 ||
			generation === 5 ||
			generation === 6
		)
			db.exec(`
				CREATE TABLE final_lifecycle_log (
					scope TEXT NOT NULL,
					channel_id TEXT NOT NULL,
					sequence INTEGER NOT NULL,
					record TEXT NOT NULL,
					PRIMARY KEY(scope,channel_id,sequence)
				)
			`);
		if (generation === 2 || generation === 6)
			db.exec(`
				CREATE TABLE final_channel_update_log (
					channel_id TEXT NOT NULL,
					sequence INTEGER NOT NULL,
					record TEXT NOT NULL,
					PRIMARY KEY (channel_id, sequence)
				)
			`);
		db.prepare(
			'INSERT INTO final_wallet_format (id, identity) VALUES (1, ?)'
		).run(encryptValue(hkdfKey(key, MARKER_KEY_INFO), identity));
	})();
}

/**
 * The way back of `installWalletMarker`: an ordinary wallet's database again.
 * It keeps the key indexes of every channel, so none is used twice.
 */
export function removeWalletMarker(db: Database.Database): void {
	db.transaction(() =>
		db.exec(`
			ALTER TABLE channels RENAME COLUMN channel_state_v2 TO state_json;
			DROP TABLE final_wallet_format;
			DROP TABLE final_opening_candidates;
			DROP TABLE final_lifecycle_log;
			DROP TABLE final_channel_update_log;
			DELETE FROM metadata WHERE key GLOB 'final-*';
		`)
	)();
}

/** The generation that a wallet's database is sealed for, and 0 for an ordinary wallet's. */
export function storedWalletGeneration(
	db: Database.Database,
	key: Buffer
): number {
	if (
		!db
			.prepare("SELECT 1 FROM sqlite_master WHERE name = 'final_wallet_format'")
			.get()
	)
		return 0;
	const row = db
		.prepare('SELECT identity FROM final_wallet_format WHERE id = 1')
		.get() as { identity: string };
	return JSON.parse(
		decryptValue(hkdfKey(key, MARKER_KEY_INFO), row.identity)
	)[0];
}

export function checkWalletFormat(
	db: Database.Database,
	key?: Buffer,
	identity?: string
): void {
	const object = db.prepare(
		'SELECT type FROM sqlite_master WHERE name = ? COLLATE NOCASE'
	);
	if (object.get(SIGNER_TABLE))
		throw new Error('An opening signer is separate from a wallet database');
	const marker = object.get('final_wallet_format') as
		| { type: string }
		| undefined;
	const candidates = object.get('final_opening_candidates') as
		| { type: string }
		| undefined;
	const columns = db.pragma('table_info(channels)') as Array<{ name: string }>;
	const names = columns.map(({ name }) => name.toLowerCase());
	const final = names.includes('channel_state_v2');
	if (identity === undefined) {
		if (final || marker || candidates)
			throw new Error('Final wallet requires its bound opener');
		return;
	}
	if (
		!final ||
		names.includes('state_json') ||
		marker?.type !== 'table' ||
		candidates?.type !== 'table' ||
		!key
	)
		throw new Error('Invalid final wallet database format');
	const rows = db
		.prepare('SELECT id, identity FROM final_wallet_format LIMIT 2')
		.all() as Array<{ id: number; identity: string }>;
	if (
		rows.length !== 1 ||
		rows[0].id !== 1 ||
		decryptValue(hkdfKey(key, MARKER_KEY_INFO), rows[0].identity) !== identity
	)
		throw new Error('Final wallet binding does not match');
	const fields = db.pragma('table_info(final_opening_candidates)') as Array<{
		name: string;
		type: string;
		notnull: number;
		pk: number;
	}>;
	if (
		fields.length !== 4 ||
		!['channel_id', 'funding_outpoint', 'record_json', 'nonces_json'].every(
			(name) =>
				fields.some(
					(field) =>
						field.name === name &&
						field.type === 'TEXT' &&
						field.notnull === 1 &&
						field.pk === (name === 'channel_id' ? 1 : 0)
				)
		)
	)
		throw new Error('Invalid final opening candidate table');
	const indexes = db.pragma('index_list(final_opening_candidates)') as Array<{
		name: string;
		unique: number;
		partial: number;
	}>;
	const keys = new Set<string>();
	for (const index of indexes) {
		if (!index.unique || index.partial) continue;
		const indexedColumns = db
			.prepare('SELECT name FROM pragma_index_info(?)')
			.all(index.name) as Array<{ name: string }>;
		if (indexedColumns.length === 1) keys.add(indexedColumns[0].name);
	}
	if (!keys.has('channel_id') || !keys.has('funding_outpoint'))
		throw new Error('Invalid final opening candidate keys');
}
