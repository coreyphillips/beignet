/**
 * #2338: what a journal read costs, counted per store. `selected` is the rows
 * of `final_lifecycle_log` a store's statements hand back (each `all()` of a
 * statement prepared on its handle that reads the `record` column), and
 * `parsed` is the journal plaintexts parsed (each `JSON.parse` of a text that
 * starts as the journal's entries do, `{"sequence":`), in any scope.
 *
 * The caller's `sinon.restore()` removes the stubs.
 */
import type Database from 'better-sqlite3';
import sinon from 'sinon';
import type { SqliteStorage } from '../../../src/lightning/storage/sqlite-storage';

export interface IReadCounts {
	selected: number;
	parsed: number;
}
export interface IReadCounter {
	/** The rows selected and parsed since the counter started or last took. */
	take(): IReadCounts;
}

const ENTRY = '{"sequence":';
let parsed = 0;
/** Count journal plaintexts parsed, once per process run of a case. */
function countParses(): void {
	const parse = JSON.parse as unknown as { getCalls?: unknown };
	if (typeof parse.getCalls === 'function') return;
	const original = JSON.parse;
	sinon.stub(JSON, 'parse').callsFake(function (
		this: unknown,
		text: string,
		reviver?: (this: unknown, key: string, value: unknown) => unknown
	): unknown {
		if (typeof text === 'string' && text.startsWith(ENTRY)) parsed++;
		return original.call(JSON, text, reviver);
	});
}

/** The rows a store's handle selects from the journal table. */
const selectedBy = new WeakMap<Database.Database, { n: number }>();
function countSelects(db: Database.Database): { n: number } {
	const held = selectedBy.get(db);
	if (
		held &&
		typeof (db.prepare as { getCalls?: unknown }).getCalls === 'function'
	)
		return held;
	const box = { n: 0 };
	selectedBy.set(db, box);
	const prepare = db.prepare.bind(db);
	sinon.stub(db, 'prepare').callsFake((source: string) => {
		const statement = prepare(source);
		if (
			/\brecord\b/.test(source) &&
			/\bFROM final_lifecycle_log\b/.test(source)
		) {
			const all = statement.all.bind(statement);
			(statement as unknown as { all: (...a: unknown[]) => unknown[] }).all = (
				...args: unknown[]
			): unknown[] => {
				const rows = all(...args) as unknown[];
				box.n += rows.length;
				return rows;
			};
		}
		return statement;
	});
	return box;
}

/**
 * A counter over `store`'s handle (or the handle of the store `store()`
 * gives at each take, for a store reopened while counting).
 */
export function readCounter(
	store: SqliteStorage | (() => SqliteStorage)
): IReadCounter {
	countParses();
	const handle = (): Database.Database =>
		(
			(typeof store === 'function' ? store() : store) as unknown as {
				db: Database.Database;
			}
		).db;
	let box = countSelects(handle()),
		s = box.n,
		p = parsed;
	return {
		take(): IReadCounts {
			const now = countSelects(handle());
			if (now !== box) {
				box = now;
				s = 0;
			}
			const counts = { selected: box.n - s, parsed: parsed - p };
			s = box.n;
			p = parsed;
			return counts;
		}
	};
}
