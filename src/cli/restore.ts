/**
 * Offline database restore for the CLI (`beignet restore db <file>`).
 *
 * This is a LOCAL file operation, not a daemon call: the node must be stopped,
 * because copying a database under a live SQLite writer corrupts it. The
 * daemon-not-running guarantee comes from holding the same single-instance
 * lock BeignetNode acquires at startup for the whole copy, so a daemon can
 * neither be running nor start mid-restore.
 *
 * The database is encrypted at rest under a seed-derived key, so a restored
 * file is only readable by a node running with the same mnemonic. That key
 * gives no integrity (plaintext rows are accepted), so the backup must also
 * carry a MAC under the same seed (see backup-mac.ts).
 *
 * The MAC proves the backup is ours, not that it is current, so the channels
 * it brings back are held on the next boot (holdDbRestoredChannels).
 */

import { timingSafeEqual } from 'crypto';
import path from 'path';
import {
	FinalWalletError,
	assertLegacyWalletFile,
	hasFinalWalletFormat,
	assertLegacyWalletDatabase,
	type IFinalWalletBinding
} from '../lightning/storage/final-wallet-format';
import {
	SIGNER_SUFFIX,
	setSignerAside
} from '../lightning/storage/final-opening-authority';
import {
	nodeWalletFiles,
	syncDirectory,
	syncPath
} from '../lightning/storage/final-wallet-files';
import { loadBetterSqlite3 } from '../lightning/storage/sqlite-binding';
import { nodeFs } from '../utils/node-builtins';
import { acquireInstanceLock, releaseInstanceLock } from './instance-lock';
import { SECRET_FILE_MODE, tightenMode, writeFileAtomic } from './fs-utils';
import { readAssetChannelFrame } from './asset-channel-frame';
import { backupMacPath, fileMac, readBackupMac } from './backup-mac';
import { ChannelState } from '../lightning/channel/types';
import type { IStorageBackend } from '../lightning/storage/types';

/** First 16 bytes of every SQLite 3 database file. */
export const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'ascii');

/**
 * True when the file starts with the 16-byte SQLite 3 header. Guards against
 * restoring an SCB blob, a truncated copy, or an arbitrary file over the DB.
 */
export function isSqliteFile(filePath: string): boolean {
	const fs = nodeFs();
	let fd: number;
	try {
		fd = fs.openSync(filePath, 'r');
	} catch {
		return false;
	}
	try {
		const header = Buffer.alloc(SQLITE_HEADER.length);
		const read = fs.readSync(fd, header, 0, header.length, 0);
		return read === SQLITE_HEADER.length && header.equals(SQLITE_HEADER);
	} finally {
		fs.closeSync(fd);
	}
}

/** Safety-copy path for the database being overwritten by a restore. */
export function preRestoreBackupPath(
	dbPath: string,
	now: number = Date.now()
): string {
	return `${dbPath}.pre-restore-${now}`;
}

/**
 * Marker a restore leaves beside the database for the next boot. Its
 * presence is the signal; the contents are only reported.
 */
export function dbRestoreMarkerPath(dbPath: string): string {
	return `${dbPath}.restored`;
}

export interface IDbRestoreOptions {
	/** The wallet's backup MAC key (deriveBackupMacKey). */
	macKey: Buffer;
	/**
	 * Accept a backup with no MAC file, as made before backups were
	 * authenticated. A MAC file that is present must still match.
	 */
	allowUnauthenticated?: boolean;
	now?: number;
	/** Generation 6 wallet identity binding, required when restoring a final wallet backup. */
	binding?: IFinalWalletBinding;
	/** Explicit opening-signer file path for generation 6 pair restore or reconstruction. */
	signerFile?: string;
	/** Owner's word to proceed when a final wallet's signer is missing, damaged, older, or outdated. */
	acceptLostSigner?: boolean;
}

export interface IDbRestoreResult {
	dbPath: string;
	/** Where the pre-existing database was preserved; null if none existed. */
	preRestorePath: string | null;
	/** False only for a backup restored without a MAC. */
	authenticated: boolean;
	/** Placed opening-signer path when a final wallet signer was installed, or null. */
	signerPath?: string | null;
	/** Where a pre-existing opening-signer was preserved, or null. */
	preRestoreSignerPath?: string | null;
}

/**
 * Copy an authenticated SQLite backup over the node's database file.
 *
 * The backup is copied next to the database and checked there, so the bytes
 * that are verified are the bytes that go live. Never destroys data: an
 * existing database (and its -wal/-shm sidecars, which belong to the OLD file
 * and would corrupt the restored one if left behind) is moved to a
 * pre-restore path first. An interrupted pair install blocks startup until
 * the offline restore is repeated.
 *
 * For a generation 6 final wallet backup, also locates and verifies the
 * companion opening signer (explicit `signerFile`, then the in-place
 * `<dbPath>.opening-signer`, then `<backupFile>.opening-signer`), restores origin binding on
 * replay-only `backup()` files, refuses older/missing/outdated signers unless
 * `acceptLostSigner` is true, and stages fresh files so target inodes change.
 */
export async function restoreDbFile(
	backupFile: string,
	dbPath: string,
	opts: IDbRestoreOptions
): Promise<IDbRestoreResult> {
	const fs = nodeFs();
	const now = opts.now ?? Date.now();
	if (!fs.existsSync(backupFile)) {
		throw new Error(`Backup file not found: ${backupFile}`);
	}
	const expectedMac = readBackupMac(backupFile);
	if (!expectedMac && !opts.allowUnauthenticated) {
		throw new Error(
			`Backup is not authenticated: ${backupMacPath(backupFile)} not found. ` +
				'Backups made before this release have no MAC; restore one only if ' +
				'you are sure it was not modified, with --unauthenticated.'
		);
	}

	// A private stage has neither a stale WAL nor any of the previous files'
	// identities. An interruption here leaves the current wallet alone.
	const dir = fs.mkdtempSync(dbPath + '.restoring-');
	const staged = path.join(dir, 'wallet.db');
	const liveSignerPath = dbPath + SIGNER_SUFFIX;
	const stagedSigner = staged + SIGNER_SUFFIX;
	const markerPath = dbRestoreMarkerPath(dbPath);
	const pairMarker = dbPath + '.restoring-pair';
	const sidecars = ['-wal', '-shm', '-journal'];
	const pre = preRestoreBackupPath(dbPath, now);
	const copy = (source: string, destination: string): void => {
		fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL);
		tightenMode(destination, SECRET_FILE_MODE);
	};
	let markerWritten = false;
	let pairStarted = false;
	try {
		copy(backupFile, staged);
		if (!isSqliteFile(staged)) {
			throw new Error(
				`Not a SQLite database (missing 'SQLite format 3' header): ${backupFile}`
			);
		}
		if (
			expectedMac &&
			!timingSafeEqual(await fileMac(opts.macKey, staged), expectedMac)
		) {
			throw new Error(
				`Backup MAC does not match: ${backupFile} was modified after it ` +
					'was made, or was made by a different wallet.'
			);
		}

		const final = hasFinalWalletFormat(staged);
		let authenticated = expectedMac !== null;
		if (!final) {
			assertLegacyWalletFile(staged);
			assertLegacyWalletDatabase(dbPath);
			if (
				opts.signerFile !== undefined ||
				opts.acceptLostSigner ||
				fs.existsSync(pairMarker)
			)
				throw new Error('An ordinary restore does not take an opening signer');
		} else {
			if (!opts.binding?.assetConversion)
				throw new Error(
					'Final wallet backup requires generation 6 wallet binding to restore'
				);
			const { SqliteStorage } =
				require('../lightning/storage/sqlite-storage') as typeof import('../lightning/storage/sqlite-storage');
			if (
				SqliteStorage.walletGeneration(staged, opts.binding.encryptionKey) !== 6
			)
				throw new Error('Final wallet requires its bound opener');
			// A damaged database may have no readable schema. Its intact signer can
			// still recover a verified backup. Keep the previous files in either case.
			if (fs.existsSync(dbPath)) {
				try {
					if (
						hasFinalWalletFormat(dbPath) &&
						SqliteStorage.walletGeneration(
							dbPath,
							opts.binding.encryptionKey
						) !== 6
					)
						throw new Error('Final wallet requires its bound opener');
				} catch (error) {
					if (
						!['SQLITE_NOTADB', 'SQLITE_CORRUPT'].includes(
							(error as { code?: string }).code ?? ''
						)
					)
						throw error;
				}
			}
			const backupSignerPath = `${backupFile}${SIGNER_SUFFIX}`;
			// The intact signer on this device can hold payments made since a
			// paired backup. Never silently replace it with that older snapshot.
			const signer =
				opts.signerFile ??
				(fs.existsSync(liveSignerPath) ? liveSignerPath : backupSignerPath);
			if (fs.existsSync(signer)) {
				copy(signer, stagedSigner);
				if (path.resolve(signer) === path.resolve(liveSignerPath)) {
					for (const suffix of sidecars)
						if (fs.existsSync(signer + suffix))
							copy(signer + suffix, stagedSigner + suffix);
				} else {
					const mac = readBackupMac(signer);
					if (!mac && !opts.allowUnauthenticated)
						throw new Error(
							'Signer backup is not authenticated. Keep its .hmac file with it.'
						);
					if (
						mac &&
						!timingSafeEqual(await fileMac(opts.macKey, stagedSigner), mac)
					)
						throw new Error('Signer backup MAC does not match');
					if (!mac) authenticated = false;
				}
			} else if (
				opts.signerFile !== undefined &&
				opts.acceptLostSigner !== true
			)
				throw new FinalWalletError(
					'SIGNER_MISSING',
					'Opening signer file not found'
				);
			try {
				SqliteStorage.prepareFinalPairRestore(
					staged,
					opts.binding,
					opts.acceptLostSigner === true
				);
			} catch (error) {
				if (
					opts.acceptLostSigner !== true ||
					!(error instanceof FinalWalletError) ||
					!['SIGNER_MISSING', 'WALLET_OUTDATED'].includes(error.code)
				)
					throw error;
				nodeWalletFiles.remove(stagedSigner);
				SqliteStorage.prepareFinalPairRestore(staged, opts.binding, true);
			}
			if (fs.existsSync(stagedSigner)) {
				const Sqlite = loadBetterSqlite3();
				const signerCopy = new Sqlite(stagedSigner, { fileMustExist: true });
				try {
					signerCopy.pragma('journal_mode = DELETE');
				} finally {
					signerCopy.close();
				}
				syncPath(stagedSigner);
			}
			syncPath(staged);
		}
		const previous = (file: string, to: string): string | null => {
			if (!fs.existsSync(file)) return null;
			for (const suffix of ['', ...sidecars]) {
				if (fs.existsSync(file + suffix)) {
					copy(file + suffix, to + suffix);
					if (final) syncPath(to + suffix);
				}
			}
			return to;
		};
		const preRestorePath = previous(dbPath, pre);
		const preRestoreSignerPath = final
			? previous(liveSignerPath, pre + SIGNER_SUFFIX)
			: null;
		const pending = fs.existsSync(markerPath);
		writeFileAtomic(
			markerPath,
			JSON.stringify({ version: 1, restoredAt: now, backupFile, authenticated })
		);
		markerWritten = !pending;
		if (final) {
			// Keep the normal recency hold marker throughout. No start between the
			// two renames may combine one file from each wallet, even with onlyCopy.
			writeFileAtomic(
				pairMarker,
				JSON.stringify({ preRestorePath, preRestoreSignerPath })
			);
			pairStarted = true;
			syncPath(markerPath);
			nodeWalletFiles.sync(pairMarker);
		}
		for (const suffix of sidecars) fs.rmSync(dbPath + suffix, { force: true });
		let signerPath: string | null = null;
		if (final) {
			for (const suffix of sidecars)
				fs.rmSync(liveSignerPath + suffix, { force: true });
			if (fs.existsSync(stagedSigner)) {
				fs.renameSync(stagedSigner, liveSignerPath);
				signerPath = liveSignerPath;
			} else fs.rmSync(liveSignerPath, { force: true });
		} else if (fs.existsSync(liveSignerPath))
			setSignerAside(dbPath, nodeWalletFiles);
		// A rename, even over an existing file, replaces its inode.
		fs.renameSync(staged, dbPath);
		if (final) {
			syncDirectory(path.dirname(dbPath));
			fs.unlinkSync(pairMarker);
			syncDirectory(path.dirname(dbPath));
		}
		return {
			dbPath,
			preRestorePath,
			authenticated,
			...(final && { signerPath, preRestoreSignerPath })
		};
	} catch (error) {
		if (markerWritten && !pairStarted) fs.rmSync(markerPath, { force: true });
		throw error;
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

/**
 * Perform the offline DB restore while holding the wallet's single-instance
 * lock. Throws InstanceLockError when a live daemon holds the lock, so a
 * running node is never overwritten. Unlike daemon startup this stays
 * fail-closed on a lock recorded under another hostname (e.g. restore run
 * from the host against a container's data dir): liveness cannot be verified
 * from here, so the lock is refused rather than reclaimed.
 */
export async function performDbRestore(
	backupFile: string,
	dbPath: string,
	lockPath: string,
	opts: IDbRestoreOptions
): Promise<IDbRestoreResult> {
	acquireInstanceLock(lockPath);
	try {
		return await restoreDbFile(backupFile, dbPath, opts);
	} finally {
		releaseInstanceLock(lockPath);
	}
}

/** Repair one funded asset channel from the exact authenticated copy while the original daemon is stopped. */
export async function performAssetChannelRestore(
	backupFile: string,
	dbPath: string,
	lockPath: string,
	binding: IFinalWalletBinding,
	channelId: string,
	macKey: Buffer
) {
	const fs = nodeFs();
	acquireInstanceLock(lockPath, { refuseOwnPid: true });
	try {
		if (
			[
				dbRestoreMarkerPath(dbPath),
				path.join(
					path.dirname(dbPath),
					`${binding.network}.capsule-restore.json`
				)
			].some((p) => fs.lstatSync(p, { throwIfNoEntry: false }))
		)
			throw new Error('Final wallet has a pending legacy restore');
		const { SqliteStorage } =
			require('../lightning/storage/sqlite-storage') as typeof import('../lightning/storage/sqlite-storage');
		const frame = readAssetChannelFrame(backupFile, channelId, macKey);
		if (frame)
			return SqliteStorage.repairAssetChannelFrame(dbPath, binding, frame);
		const mac = readBackupMac(backupFile);
		if (!mac)
			throw new Error(
				'Asset channel repair requires an authenticated backup with its MAC'
			);
		const dir = fs.mkdtempSync(
			path.join(path.dirname(dbPath), '.asset-channel-restore-')
		);
		try {
			const staged = path.join(dir, 'snapshot.db');
			fs.copyFileSync(backupFile, staged);
			tightenMode(staged, SECRET_FILE_MODE);
			if (!timingSafeEqual(await fileMac(macKey, staged), mac))
				throw new Error('Asset channel backup MAC does not match');
			return SqliteStorage.repairAssetSpliceChannel(
				dbPath,
				binding,
				staged,
				channelId
			);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	} finally {
		releaseInstanceLock(lockPath);
	}
}

export interface IDbRestoreHold {
	/** Channels the hold was applied to. */
	held: number;
	/** When the restore ran, if the marker could be read. */
	restoredAt: number | null;
	/** False when unreadable rows kept the marker for the next boot. */
	markerCleared: boolean;
}

/**
 * On the first boot after a `restore db`, put every channel it brought back
 * under the recency hold a capsule restore gets (restoreRecencyUnproven).
 * Returns null when no restore is pending.
 *
 * A backup is a checkpoint, so its latest commitment may already be revoked
 * in the peer's view, and a peer can under-report compatible reestablish
 * counters while holding a newer state. The hold stops every broadcast of our
 * commitment the node would make on its own (HTLC deadline and error-driven
 * closes) and takes no new HTLCs, while the channel still resumes. Not
 * stateUncertain, which would have every peer force-close on reconnect even
 * when the backup was current.
 *
 * The marker is cleared only once every row decoded: a row this key cannot
 * read (a wrong mnemonic, say) would otherwise load unheld on a later boot.
 */
export function holdDbRestoredChannels(
	dbPath: string,
	storage: IStorageBackend
): IDbRestoreHold | null {
	const fs = nodeFs();
	const markerPath = dbRestoreMarkerPath(dbPath);
	if (!fs.existsSync(markerPath)) return null;
	let restoredAt: number | null = null;
	try {
		const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
		if (typeof marker?.restoredAt === 'number') restoredAt = marker.restoredAt;
	} catch {
		// Presence alone requires the hold.
	}
	const corruptBefore = storage.corruptRowCount?.() ?? 0;
	let held = 0;
	for (const row of storage.loadAllChannels()) {
		// Terminal rows never reestablish and have nothing left to broadcast.
		if (
			row.state.state === ChannelState.CLOSED ||
			row.state.state === ChannelState.FORCE_CLOSED
		) {
			continue;
		}
		row.state.restoreRecencyUnproven = true;
		storage.saveChannel(row.channelId, row.state, row.peerPubkey);
		held++;
	}
	const markerCleared = (storage.corruptRowCount?.() ?? 0) === corruptBefore;
	if (markerCleared) fs.unlinkSync(markerPath);
	return { held, restoredAt, markerCleared };
}
