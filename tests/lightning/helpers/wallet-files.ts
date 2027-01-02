/** What tests of a wallet's own files share: their rows, copies of them, and another program beside them. */
import { spawnSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { expect } from 'chai';
import type { IFinalWalletFiles } from '../../../src/lightning/storage/final-wallet-files';
import { loadBetterSqlite3 } from '../../../src/lightning/storage/sqlite-binding';

const ROOT = path.join(__dirname, '..', '..', '..');
const CHILD = path.join(__dirname, 'wallet-kind-child.ts');
export const SIGNER = '.opening-signer';

type Row = Record<string, unknown>;

/** A long value by its hash, so that a difference can be read. */
const short = (value: unknown): unknown =>
	typeof value === 'string' && value.length > 80
		? crypto.createHash('sha256').update(value).digest('hex').slice(0, 16)
		: value;

/** A row as it is stored, by either name of the channels' column. */
function plain({ channel_state_v2: state, ...row }: Row): string {
	return JSON.stringify(
		Object.entries({
			...row,
			...(state !== undefined && { state_json: state })
		})
			.map(([column, value]) => [column, short(value)])
			.sort()
	);
}

/** Every table of a database, with its rows. */
export function rowsOf(file: string): Record<string, string[]> {
	const Sqlite = loadBetterSqlite3();
	const db = new Sqlite(file, { readonly: true });
	try {
		const tables = db
			.prepare(
				"SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
			)
			.all() as { name: string }[];
		return Object.fromEntries(
			tables.map(({ name }) => [
				name,
				(db.prepare(`SELECT * FROM "${name}"`).all() as Row[]).map(plain).sort()
			])
		);
	} finally {
		db.close();
	}
}

/** Run `sql` on a closed database file. */
export function change(file: string, sql: string, ...values: unknown[]): void {
	const Sqlite = loadBetterSqlite3();
	const db = new Sqlite(file);
	try {
		expect(db.prepare(sql).run(...values).changes, sql).to.be.greaterThan(0);
	} finally {
		db.close();
	}
}

/** Copy the database `from`, and its signer where it has one, to `to`. New files, as a restore makes them. */
export function copyWallet(from: string, to: string): string {
	fs.mkdirSync(path.dirname(to), { recursive: true });
	for (const suffix of ['', '-wal', SIGNER])
		if (fs.existsSync(from + suffix))
			fs.copyFileSync(from + suffix, to + suffix);
	return to;
}

/** Another program (`wallet-kind-child.ts`). Returns what it printed, and what ended it. */
export function otherProgram(
	action: 'upgrade' | 'downgrade' | 'bind' | 'write' | 'start',
	file: string,
	words: string,
	step?: number
): { said: string; signal: string | null } {
	const { stdout, stderr, signal, status } = spawnSync(
		process.execPath,
		[
			'-r',
			'ts-node/register',
			CHILD,
			action,
			file,
			words,
			...(step === undefined ? [] : [String(step)])
		],
		{
			cwd: ROOT,
			encoding: 'utf8',
			env: { ...process.env, TS_NODE_TRANSPILE_ONLY: '1' }
		}
	);
	if (signal === null) expect(status, stderr).to.equal(0);
	return { said: stdout, signal };
}

/**
 * The files of a device without inodes, birth times and folders to sync. It
 * opens a database by its name, and keeps an ID for each outside of them.
 */
export class NamedFiles implements IFinalWalletFiles {
	readonly calls: string[] = [];
	constructor(private readonly ids = new Map<string, string>()) {}

	/** The same device after an app update, which changed the path, or another one. */
	another(sameDevice: boolean): NamedFiles {
		return new NamedFiles(sameDevice ? this.ids : new Map());
	}
	private at(call: string, file: string): string {
		const name = path.basename(file);
		this.calls.push(`${call} ${name}`);
		return name;
	}
	exists(file: string): boolean {
		this.at('exists', file);
		return fs.existsSync(file);
	}
	identity(file: string): string {
		const id = this.ids.get(this.at('identity', file));
		if (!id) throw new Error('This device has no ID for that database');
		return id;
	}
	settle(file: string): void {
		const name = this.at('settle', file);
		if (!this.ids.has(name))
			this.ids.set(name, crypto.randomBytes(16).toString('hex'));
	}
	create(file: string): void {
		this.remove(file);
		this.settle(file);
	}
	sync(file: string): void {
		this.at('sync', file);
	}
	remove(file: string): void {
		this.ids.delete(this.at('remove', file));
		for (const suffix of ['', '-wal', '-shm', '-journal'])
			fs.rmSync(file + suffix, { force: true });
	}
	rename(file: string, to: string): void {
		const id = this.ids.get(this.at('rename', file));
		this.ids.delete(path.basename(file));
		if (id) this.ids.set(path.basename(to), id);
		for (const suffix of ['', '-wal', '-shm', '-journal'])
			if (fs.existsSync(file + suffix))
				fs.renameSync(file + suffix, to + suffix);
	}
	open: IFinalWalletFiles['open'] = (file, options) => {
		this.at('open', file);
		const Sqlite = loadBetterSqlite3();
		// A device opens a database that is not there as an empty one.
		return new Sqlite(file, { ...options, fileMustExist: false });
	};
}
