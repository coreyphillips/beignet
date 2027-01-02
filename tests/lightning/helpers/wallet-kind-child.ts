/**
 * Another program beside a wallet, and one that dies while it changes it. NOT
 * a test file: spawned by the tests of the upgrade as
 *
 *   node -r ts-node/register wallet-kind-child.ts <action> <file> <words> [step]
 *
 * `upgrade`, `downgrade` and `bind` do that to the wallet, and with `step` the
 * program kills itself with SIGKILL before it takes that step: a call that can
 * change a file, a change of the database's format, a commit, or the checkpoint
 * after one. Without it the result and the steps that were taken are printed.
 * `write` tries to write to the file, and `start` to open the wallet as a
 * node's start does; they print `done`. A refusal is printed as its code.
 */
import type Database from 'better-sqlite3';
import { finalWalletBinding } from '../../../src/cli/final-wallet-init';
import {
	nodeWalletFiles,
	type IFinalWalletFiles
} from '../../../src/lightning/storage/final-wallet-files';
import { loadBetterSqlite3 } from '../../../src/lightning/storage/sqlite-binding';
import { SqliteStorage } from '../../../src/lightning/storage/sqlite-storage';
import { fixtureRecord } from './final-network';

const [, , action, file, words, at] = process.argv;
const Sqlite = loadBetterSqlite3();
const steps: string[] = [];

/** One step: the program dies before the one it was told. */
function step(name: string): void {
	steps.push(name);
	if (at !== undefined && steps.length - 1 === Number(at)) {
		process.stdout.write(name);
		process.kill(process.pid, 'SIGKILL');
		for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
	}
}

/** Node's calls, each one a step that can change a file. */
const files = Object.fromEntries(
	Object.entries(nodeWalletFiles).map(([name, call]) => [
		name,
		(...args: unknown[]): unknown => {
			if (name !== 'exists' && name !== 'identity')
				step(
					`${name} ${String(args[0]).endsWith('-signer') ? 'signer' : 'db'}`
				);
			return (call as (...args: unknown[]) => unknown)(...args);
		}
	])
) as unknown as IFinalWalletFiles;

const binding = finalWalletBinding(words, 6, fixtureRecord());

type Run = (...args: unknown[]) => unknown;

/** Each commit of a database is a step. */
function commits(): void {
	const { transaction } = Sqlite.prototype;
	Sqlite.prototype.transaction = function (
		this: Database.Database,
		work: Run
	): unknown {
		let outer = false;
		const whole = transaction.call(this, (...args: unknown[]): unknown => {
			const commit = outer;
			outer = false;
			const result = work(...args);
			if (commit)
				step(`commit ${this.name.endsWith('-signer') ? 'signer' : 'db'}`);
			return result;
		}) as unknown as Run & Record<string, Run>;
		const top =
			(begin: Run): Run =>
			(...args): unknown => {
				outer = !this.inTransaction;
				return begin(...args);
			};
		return Object.assign(
			top(whole),
			Object.fromEntries(
				['deferred', 'immediate', 'exclusive'].map((how) => [
					how,
					top(whole[how])
				])
			)
		);
	} as unknown as typeof transaction;
}

function change(): unknown {
	commits();
	const { exec, pragma } = Sqlite.prototype;
	Sqlite.prototype.exec = function (
		this: Database.Database,
		sql: string
	): Database.Database {
		const format = /RENAME COLUMN|DROP TABLE|CREATE TABLE claims/.test(sql);
		if (format) step('before the format');
		const done = exec.call(this, sql);
		if (format) step('after the format');
		return done;
	};
	Sqlite.prototype.pragma = function (
		this: Database.Database,
		source: string,
		options?: Database.PragmaOptions
	): unknown {
		if (/wal_checkpoint/.test(source)) step('the checkpoint');
		return pragma.call(this, source, options);
	};
	if (action === 'upgrade')
		return SqliteStorage.upgradeToFinalWallet(file, binding, { files });
	if (action === 'downgrade')
		return SqliteStorage.downgradeFinalWallet(file, binding, files);
	const store = SqliteStorage.openFinalWallet(file, binding, {
		onlyCopy: true,
		files
	});
	const { signerAtStart } = store;
	store.close();
	return signerAtStart;
}

function run(): string {
	if (action === 'start') {
		SqliteStorage.openFinalWallet(file, binding, {}).close();
		return 'done';
	}
	if (action === 'write') {
		const db = new Sqlite(file, { timeout: 0 });
		db.exec('BEGIN IMMEDIATE; ROLLBACK');
		db.close();
		return 'done';
	}
	return JSON.stringify({ result: change(), steps });
}

try {
	process.stdout.write(run());
} catch (error) {
	process.stdout.write(String((error as { code?: string }).code ?? error));
}
