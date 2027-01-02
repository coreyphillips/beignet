/**
 * What a final wallet asks of the place where its two files are: the database
 * and, beside it, its signer. The upgrade of an existing wallet, its binding to
 * this device and its opening use nothing else of a file system, so a device
 * without one can give its own answers. Node's calls are the default.
 */
import type Database from 'better-sqlite3';
import path from 'path';
import { nodeFs } from '../../utils/node-builtins';
import { loadBetterSqlite3 } from './sqlite-binding';

export interface IFinalWalletFiles {
	/** Whether the database `file` is there. Throws where its name is not that of a plain file. */
	exists(file: string): boolean;
	/**
	 * What names `file` on this device. The same at every start, for as long as
	 * it is this file, and another one for every copy that can run beside it or
	 * after it: so it is not kept in the file, nor in a backup of it. It throws
	 * where it cannot be read, and the wallet signs nothing new then. A new path
	 * alone may change it, which costs the person one word, but need not.
	 */
	identity(file: string): string;
	/**
	 * From here on `identity` stands. SQLite can have `file` open: a system that
	 * counts locks by process drops them all when the file is opened here too and
	 * closed again, so this must not do that.
	 */
	settle(file: string): void;
	/** Makes an empty file, settled, in place of one that is there. */
	create(file: string): void;
	/** From here on `file`, which nothing has open, and its name outlive a power cut. */
	sync(file: string): void;
	/** Takes `file` away, and what SQLite keeps beside it. */
	remove(file: string): void;
	/** Gives `file`, which nothing has open, and what SQLite keeps beside it the name `to`, which is free. */
	rename(file: string, to: string): void;
	open(file: string, options: Database.Options): Database.Database;
}

const SIDECARS = ['-wal', '-shm', '-journal'];

/** Longer than the clock of a kernel stands still. */
const CLOCK_MS = 20;

export function syncPath(file: string): void {
	const fs = nodeFs();
	const fd = fs.openSync(file, 'r');
	try {
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
}

export function syncDirectory(directory: string): void {
	// Windows does not expose directory handles through fs.openSync.
	if (process.platform !== 'win32') syncPath(directory);
}

export const nodeWalletFiles: IFinalWalletFiles = {
	exists(file): boolean {
		const fs = nodeFs();
		const info = fs.lstatSync(file, { throwIfNoEntry: false });
		if (!info) return false;
		if (!info.isFile())
			throw new Error('Final wallet path must name a regular file');
		for (const suffix of SIDECARS) {
			const sidecar = fs.lstatSync(file + suffix, { throwIfNoEntry: false });
			if (sidecar && !sidecar.isFile())
				throw new Error('Invalid final wallet sidecar');
		}
		return true;
	},

	/**
	 * The path, the inode and the birth time. Not the device number: the system
	 * hands it out at each mount, so a reboot can change it (#2399). A file copy
	 * differs in one of the others; a clone or snapshot of the whole volume does
	 * not. Where there is no birth time the number is in it: two volumes can give
	 * two files the same inode. There Node gives 0, or the change time, which
	 * moves with every write.
	 */
	identity(file): string {
		const fs = nodeFs();
		const info = fs.lstatSync(file, { bigint: true });
		if (!info.isFile() || info.ino === 0n)
			throw new Error('Invalid original wallet file');
		const born =
			info.birthtimeNs === info.ctimeNs ? '0' : String(info.birthtimeNs);
		return JSON.stringify([
			path.join(fs.realpathSync(path.dirname(file)), path.basename(file)),
			...(born === '0' ? [String(info.dev)] : []),
			String(info.ino),
			born
		]);
	},

	/**
	 * The change time is not the birth time then. They are the same right after
	 * the file was made, and for good where there is no birth time and the system
	 * gives the change time in its place.
	 */
	settle(file): void {
		const fs = nodeFs();
		const { birthtimeNs, ctimeNs } = fs.lstatSync(file, { bigint: true });
		if (birthtimeNs !== ctimeNs) return;
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, CLOCK_MS);
		fs.chmodSync(file, 0o600);
	},

	create(file): void {
		const fs = nodeFs();
		nodeWalletFiles.remove(file);
		fs.closeSync(fs.openSync(file, 'wx', 0o600));
		nodeWalletFiles.settle(file);
	},

	sync(file): void {
		syncPath(file);
		syncDirectory(path.dirname(file));
	},

	remove(file): void {
		for (const suffix of ['', ...SIDECARS])
			nodeFs().rmSync(file + suffix, { force: true });
	},

	rename(file, to): void {
		const fs = nodeFs();
		for (const suffix of [...SIDECARS, ''])
			if (fs.lstatSync(file + suffix, { throwIfNoEntry: false }))
				fs.renameSync(file + suffix, to + suffix);
		syncDirectory(path.dirname(file));
	},

	open(file, options): Database.Database {
		const Sqlite = loadBetterSqlite3();
		return new Sqlite(file, options);
	}
};
