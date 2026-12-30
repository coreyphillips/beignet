/**
 * #2338: an asset journal read selects only the rows past those it already
 * holds, while the store's handle has changed none of them, and every read
 * still refuses what a full read refuses.
 *
 * Red on the base: R1 (every read there selects every row and parses every
 * record). Guards, green there: R2 (each way a row can change under a warm
 * journal, read as the oracle reads it: an UPDATE, a row moved to another
 * journal and back, foreign rows with a text and a real sequence, a delete
 * rolled back, a write in an open transaction, the tail deleted, another
 * connection's writes, a REPLACE of the last row) and R3 (nothing is
 * written to the wallet file: its schema and its rows are as a read leaves
 * them at the base). R5, added with the code since its method is new: a read after a
 * head returns only what follows a head the journal still extends, else
 * every record, and refuses as a read does. From the diff review: another
 * connection's commit during a handle's first read (MUST-1), R6 (G2, and a
 * backup comparing every row again) and the table renamed away (SHOULD-2).
 * Texts are literals.
 */
import { expect } from 'chai';
import Database from 'better-sqlite3';
import fs from 'fs';
import os from 'os';
import path from 'path';
import sinon from 'sinon';
import { isDeepStrictEqual } from 'util';
import {
	FinalDeviceJournal,
	type IFinalJournalHead
} from '../../src/lightning/storage/final-device-journal';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { sha256 } from '../../src/lightning/crypto/provider';
import * as encryption from '../../src/lightning/storage/encryption';
import { encryptValue } from '../../src/lightning/storage/encryption';
import {
	inside,
	journalKey,
	openedAssetStore,
	outcomeOf,
	restoreRows,
	rowsOf,
	uncachedRead,
	type IOpenedAssetStore,
	type Outcome
} from './helpers/final-journal-cache';
import { readCounter, type IReadCounts } from './helpers/journal-read-counts';

const event = (n: number, bytes = 100): { n: number; blob: string } => ({
	n,
	blob: 'ab'.repeat(Math.max(1, Math.floor(bytes / 2)))
});
const counts = (selected: number, parsed: number): IReadCounts => ({
	selected,
	parsed
});

describe('Asset journal reads select only the rows past a held, unchanged prefix (#2338)', function () {
	this.timeout(60000);
	let dir: string;
	const closers: (() => void)[] = [];
	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'final-journal-trusted-'));
	});
	afterEach(() => {
		sinon.restore();
		for (const close of closers.splice(0).reverse()) outcomeOf(close);
		fs.rmSync(dir, { recursive: true, force: true });
	});

	function fresh(name = 'wallet.db'): IOpenedAssetStore {
		const opened = openedAssetStore(path.join(dir, name), 5);
		const authority = inside(opened.store).openingAuthority;
		closers.push((): void => {
			if (!inside(opened.store).db.open) return;
			if (authority && !inside(opened.store).openingAuthority)
				inside(opened.store).openingAuthority = authority;
			opened.store.close();
		});
		return opened;
	}
	function fill(
		store: SqliteStorage,
		id: string,
		count: number
	): IFinalJournalHead {
		let head: IFinalJournalHead = store.readAssetSpliceJournal(id);
		for (let i = 0; i < count; i++)
			head = store.appendAssetSpliceEvent(id, head, event(i, 100 + 37 * i));
		return head;
	}
	/**
	 * The store's read and the oracle from the same rows: the same value or
	 * the same text, leaving the same rows.
	 */
	function same(
		store: SqliteStorage,
		id: string,
		label: string,
		read: () => unknown = (): unknown => store.readAssetSpliceJournal(id),
		oracle: () => unknown = (): unknown => uncachedRead(store, id)
	): Outcome<unknown> {
		const start = rowsOf(store, id);
		const got = outcomeOf(read);
		const left = rowsOf(store, id);
		if (!isDeepStrictEqual(left, start)) restoreRows(store, id, start);
		const want = outcomeOf(oracle);
		expect(got, label).to.deep.equal(want);
		expect(left, label + ': the rows left').to.deep.equal(rowsOf(store, id));
		return got;
	}
	const textOf = (o: Outcome<unknown>): string =>
		'error' in o ? o.error : 'ok ' + (o.value as IFinalJournalHead).sequence;

	it('R1. a warm read selects and parses no row, an append only the rows past the last read, and the open leaves the journal warm (red)', () => {
		const { store, id, binding, file } = fresh();
		fill(store, id, 20);
		store.readAssetSpliceJournal(id);
		const n = readCounter(store);
		const reads = [0, 1].map((): IReadCounts => {
			store.readAssetSpliceJournal(id);
			return n.take();
		});
		// A read still returns fresh objects (#2187, the cached journal
		// reader, section 6), copied, not parsed again.
		expect(reads, 'two warm reads').to.deep.equal([counts(0, 0), counts(0, 0)]);
		// Three appends, then a read: each append's prior read takes in the
		// record the append before it wrote, and parses nothing else.
		let head: IFinalJournalHead = store.readAssetSpliceJournal(id);
		n.take();
		const each: IReadCounts[] = [];
		for (let i = 0; i < 3; i++) {
			head = store.appendAssetSpliceEvent(id, head, event(100 + i));
			each.push(n.take());
		}
		store.readAssetSpliceJournal(id);
		each.push(n.take());
		expect(each, 'three appends, then a read').to.deep.equal([
			counts(0, 0),
			counts(1, 1),
			counts(1, 1),
			counts(1, 1)
		]);
		// The open reconciles the journal at the top level, so its first read
		// after it is warm.
		const last = store.readAssetSpliceJournal(id);
		store.close();
		const reopened = SqliteStorage.openFinalWallet(file, binding);
		closers.push((): void => reopened.close());
		const m = readCounter(reopened);
		expect(reopened.readAssetSpliceJournal(id)).to.deep.equal(last);
		expect(m.take(), 'the first read after the open').to.deep.equal(
			counts(0, 0)
		);
	});

	it('R2. each way a row changes under a warm journal reads as the oracle reads it', () => {
		const { store, id } = fresh();
		const db = inside(store).db;
		fill(store, id, 6);
		const at = (s: number): string =>
			rowsOf(store, id).find((r) => r.sequence === s)!.record;
		const r = [0, 1, 2, 3, 4, 5, 6].map((s): string => (s ? at(s) : ''));
		const texts: string[] = [];
		/** A read first, so the change meets a held prefix when there is one. */
		const warm = (): unknown =>
			outcomeOf(() => store.readAssetSpliceJournal(id));
		const step = (label: string): void => {
			texts.push(label + ': ' + textOf(same(store, id, label)));
		};
		const run = (sql: string, ...args: unknown[]): void => {
			warm();
			db.prepare(sql).run(...args);
		};
		const update =
			"UPDATE final_lifecycle_log SET record=? WHERE scope='asset-splice' AND channel_id=? AND sequence=?";
		// An UPDATE, with another row's bytes and with damaged bytes.
		run(update, r[4], id, 2);
		step('row 2 updated to row 4');
		run(update, r[2], id, 2);
		step('row 2 updated back');
		// A row moved to another journal and back.
		run(
			"UPDATE final_lifecycle_log SET channel_id=? WHERE scope='asset-splice' AND channel_id=? AND sequence=3",
			'e1'.repeat(32),
			id
		);
		step('row 3 moved to another channel');
		run(
			"UPDATE final_lifecycle_log SET channel_id=? WHERE scope='asset-splice' AND channel_id=? AND sequence=3",
			id,
			'e1'.repeat(32)
		);
		step('row 3 moved back');
		run(
			"UPDATE final_lifecycle_log SET scope='splice' WHERE scope='asset-splice' AND channel_id=? AND sequence=5",
			id
		);
		step('row 5 moved to the splice scope');
		run(
			"UPDATE final_lifecycle_log SET scope='asset-splice' WHERE scope='splice' AND channel_id=? AND sequence=5",
			id
		);
		step('row 5 moved back');
		// Foreign rows whose sequence is text or real.
		const insert =
			"INSERT INTO final_lifecycle_log (scope,channel_id,sequence,record) VALUES('asset-splice',?,?,?)";
		const drop =
			"DELETE FROM final_lifecycle_log WHERE scope='asset-splice' AND channel_id=? AND sequence=?";
		run(insert, id, 'x', r[1]);
		step('a row with a text sequence');
		run(drop, id, 'x');
		step('the text row gone');
		run(insert, id, 2.5, r[1]);
		step('a row at 2.5');
		run(drop, id, 2.5);
		step('the row at 2.5 gone');
		run(insert, id, 9.5, r[1]);
		step('a row at 9.5');
		run(drop, id, 9.5);
		step('the row at 9.5 gone');
		// A delete rolled back, and a write inside an open transaction read
		// there, then rolled back.
		warm();
		outcomeOf(() =>
			db.transaction((): void => {
				db.prepare(drop).run(id, 4);
				throw new Error('roll back');
			})()
		);
		step('row 4 deleted, rolled back');
		warm();
		let inside1: Outcome<unknown> | undefined,
			oracle1: Outcome<unknown> | undefined;
		outcomeOf(() =>
			db.transaction((): void => {
				db.prepare(update).run(r[1], id, 3);
				inside1 = outcomeOf(() => store.readAssetSpliceJournal(id));
				throw new Error('roll back');
			})()
		);
		outcomeOf(() =>
			db.transaction((): void => {
				db.prepare(update).run(r[1], id, 3);
				oracle1 = outcomeOf(() => uncachedRead(store, id));
				throw new Error('roll back');
			})()
		);
		expect(inside1, 'row 3 rewritten in an open transaction').to.deep.equal(
			oracle1
		);
		texts.push('row 3 rewritten in an open transaction: ' + textOf(inside1!));
		step('that transaction rolled back');
		// The tail deleted: the device puts it back.
		run(
			"DELETE FROM final_lifecycle_log WHERE scope='asset-splice' AND channel_id=? AND sequence>3",
			id
		);
		step('rows 4 to 6 deleted');
		// No authority: a damaged row, then the row back.
		const authority = inside(store).openingAuthority;
		inside(store).openingAuthority = null;
		run(update, 'damaged', id, 6);
		step('row 6 damaged, no authority');
		run(update, r[6], id, 6);
		step('row 6 back, no authority');
		inside(store).openingAuthority = authority;
		step('the authority back');
		expect(texts).to.deep.equal([
			'row 2 updated to row 4: Final journal differs from the original device',
			'row 2 updated back: ok 6',
			'row 3 moved to another channel: Final journal has missing records',
			'row 3 moved back: ok 6',
			'row 5 moved to the splice scope: Final journal has missing records',
			'row 5 moved back: ok 6',
			'a row with a text sequence: Final journal has missing records',
			'the text row gone: ok 6',
			'a row at 2.5: Final journal has missing records',
			'the row at 2.5 gone: ok 6',
			'a row at 9.5: Final journal has missing records',
			'the row at 9.5 gone: ok 6',
			'row 4 deleted, rolled back: ok 6',
			'row 3 rewritten in an open transaction: Final journal differs from the original device',
			'that transaction rolled back: ok 6',
			'rows 4 to 6 deleted: ok 6',
			'row 6 damaged, no authority: Value is not encrypted (missing enc1: prefix)',
			'row 6 back, no authority: ok 6',
			'the authority back: ok 6'
		]);
	});

	it("R2, another connection: a second handle's writes reach a warm journal on the first", () => {
		const { store, id } = fresh();
		fill(store, id, 5);
		const key = inside(store).encryptionKey,
			identity = inside(store).walletIdentity;
		const file = path.join(dir, 'wallet.db');
		store.close();
		// Two plain handles on the file, neither with the store's lock.
		const a = new Database(file, { timeout: 0 }),
			b = new Database(file, { timeout: 0 });
		closers.push(
			(): void => {
				a.close();
			},
			(): void => {
				b.close();
			}
		);
		const journal = new FinalDeviceJournal(a, key, identity, null);
		const view = {
			db: a,
			encryptionKey: key,
			walletIdentity: identity,
			openingAuthority: null
		} as unknown as SqliteStorage;
		const read = (): Outcome<unknown> =>
			outcomeOf(() => journal.read('asset-splice', id));
		const oracle = (): Outcome<unknown> =>
			outcomeOf(() => uncachedRead(view, id));
		const rows = b
			.prepare(
				"SELECT sequence, record FROM final_lifecycle_log WHERE scope='asset-splice' AND channel_id=? ORDER BY sequence"
			)
			.all(id) as { sequence: number; record: string }[];
		const set = (s: number, record: string): void => {
			b.prepare(
				"UPDATE final_lifecycle_log SET record=? WHERE scope='asset-splice' AND channel_id=? AND sequence=?"
			).run(record, id, s);
		};
		const texts: string[] = [];
		const step = (label: string): void => {
			const got = read();
			expect(got, label).to.deep.equal(oracle());
			texts.push(label + ': ' + textOf(got));
		};
		read();
		step('warm');
		set(2, rows[3].record);
		set(3, rows[1].record);
		step('rows 2 and 3 swapped by the other handle');
		set(2, rows[1].record);
		set(3, rows[2].record);
		step('swapped back by the other handle');
		b.prepare(
			"DELETE FROM final_lifecycle_log WHERE scope='asset-splice' AND channel_id=? AND sequence>3"
		).run(id);
		step('rows 4 and 5 deleted by the other handle');
		expect(texts).to.deep.equal([
			'warm: ok 5',
			'rows 2 and 3 swapped by the other handle: Invalid final journal chain',
			'swapped back by the other handle: ok 5',
			'rows 4 and 5 deleted by the other handle: ok 3'
		]);
	});

	it("R2, another connection during a handle's first read: a commit while it runs is seen by the next read", () => {
		const { store, id } = fresh();
		fill(store, id, 5);
		const key = inside(store).encryptionKey,
			identity = inside(store).walletIdentity;
		const file = path.join(dir, 'wallet.db');
		store.close();
		const a = new Database(file, { timeout: 0 }),
			b = new Database(file, { timeout: 0 });
		closers.push(
			(): void => {
				a.close();
			},
			(): void => {
				b.close();
			}
		);
		const journal = new FinalDeviceJournal(a, key, identity, null);
		const view = {
			db: a,
			encryptionKey: key,
			walletIdentity: identity,
			openingAuthority: null
		} as unknown as SqliteStorage;
		const rows = b
			.prepare(
				"SELECT sequence, record FROM final_lifecycle_log WHERE scope='asset-splice' AND channel_id=? ORDER BY sequence"
			)
			.all(id) as { sequence: number; record: string }[];
		const set = (s: number, record: string): void => {
			b.prepare(
				"UPDATE final_lifecycle_log SET record=? WHERE scope='asset-splice' AND channel_id=? AND sequence=?"
			).run(record, id, s);
		};
		// The other handle swaps rows 2 and 3 at the first read's first
		// decrypt, after that read's snapshot began: the read is of the rows
		// before the swap, and the next read must not trust them.
		const decrypt = encryption.decryptValue;
		let swap = true;
		sinon
			.stub(encryption, 'decryptValue')
			.callsFake((k: Buffer, v: string): string => {
				if (swap) {
					swap = false;
					set(2, rows[2].record);
					set(3, rows[1].record);
				}
				return decrypt(k, v);
			});
		const first = outcomeOf(() => journal.read('asset-splice', id));
		sinon.restore();
		const second = outcomeOf(() => journal.read('asset-splice', id));
		expect(second).to.deep.equal(outcomeOf(() => uncachedRead(view, id)));
		expect([textOf(first), textOf(second)]).to.deep.equal([
			'ok 5',
			'Invalid final journal chain'
		]);
	});

	it('R6. G2 and a backup: a trusted read does not meet a row edited behind SQLite, and a backup compares every row and refuses it', async () => {
		const { store, id } = fresh();
		fill(store, id, 6);
		const db = inside(store).db;
		store.readAssetSpliceJournal(id);
		store.checkpoint();
		const record = rowsOf(store, id)[1].record;
		const file = path.join(dir, 'wallet.db');
		const probe = Buffer.from(record.slice(20, 80));
		const at = fs.readFileSync(file).indexOf(probe);
		expect(at, 'row 2 in the file').to.be.greaterThan(0);
		const fd = fs.openSync(file, 'r+');
		try {
			fs.writeSync(fd, Buffer.from(record[20] === 'A' ? 'B' : 'A'), 0, 1, at);
		} finally {
			fs.closeSync(fd);
		}
		// SQLite's page cache dropped, so the next statement reads the file.
		db.pragma('shrink_memory');
		expect(
			[
				textOf(outcomeOf(() => store.readAssetSpliceJournal(id))),
				textOf(outcomeOf(() => uncachedRead(store, id)))
			],
			'G2: the trusted read, then the oracle'
		).to.deep.equal(['ok 6', 'Final journal differs from the original device']);
		const copy = path.join(dir, 'backup.db');
		const backup = await store.backup(copy).then(
			(): string => 'ok',
			(err: Error): string => err.message
		);
		expect(backup).to.equal('Final journal differs from the original device');
	});

	it('R2 pin: the table renamed away and a copy put in its place, a later UPDATE of the copy reads as the oracle reads it', () => {
		const { store, id } = fresh();
		fill(store, id, 6);
		const db = inside(store).db;
		store.readAssetSpliceJournal(id);
		// The rename takes the TEMP triggers with the old table and leaves
		// the TEMP schema version as it was.
		db.exec('ALTER TABLE final_lifecycle_log RENAME TO old_log');
		db.exec(
			'CREATE TABLE final_lifecycle_log (scope TEXT NOT NULL, channel_id TEXT NOT NULL, sequence INTEGER NOT NULL, record TEXT NOT NULL, PRIMARY KEY(scope,channel_id,sequence))'
		);
		db.exec('INSERT INTO final_lifecycle_log SELECT * FROM old_log');
		const texts = [textOf(same(store, id, 'the copy in place'))];
		const rows = rowsOf(store, id);
		db.prepare(
			"UPDATE final_lifecycle_log SET record=? WHERE scope='asset-splice' AND channel_id=? AND sequence=2"
		).run(rows[3].record, id);
		texts.push(textOf(same(store, id, 'row 2 of the copy updated to row 4')));
		expect(texts).to.deep.equal([
			'ok 6',
			'Final journal differs from the original device'
		]);
	});

	it('R2 pin: the last row replaced in place under a warm journal reads as the oracle reads it', () => {
		const { store, id } = fresh();
		fill(store, id, 6);
		const db = inside(store).db;
		const rows = rowsOf(store, id);
		// A REPLACE of the last row: no row lies above it.
		const replace = (record: string): void => {
			db.prepare(
				"INSERT OR REPLACE INTO final_lifecycle_log (scope,channel_id,sequence,record) VALUES('asset-splice',?,6,?)"
			).run(id, record);
		};
		store.readAssetSpliceJournal(id);
		replace(rows[0].record);
		const texts = [textOf(same(store, id, 'row 6 replaced by row 1'))];
		replace(rows[5].record);
		texts.push(textOf(same(store, id, 'row 6 back')));
		expect(texts).to.deep.equal([
			'Final journal differs from the original device',
			'ok 6'
		]);
	});

	it('R5 pin: a read after a head returns the records after it when the journal extends it, else every record, and refuses as a read does', () => {
		const { store, id } = fresh();
		const db = inside(store).db;
		const h3 = fill(store, id, 3);
		fill(store, id, 2);
		const all = store.readAssetSpliceJournal(id);
		const tail = (after?: IFinalJournalHead): Outcome<unknown> =>
			outcomeOf(() => store.readAssetSpliceJournalAfter(id, after));
		const whole = { value: { ...all, after: 0 } };
		expect(tail(h3), 'after 3').to.deep.equal({
			value: {
				records: all.records.slice(3),
				sequence: 5,
				hash: all.hash,
				after: 3
			}
		});
		expect(tail(all), 'after the head').to.deep.equal({
			value: { records: [], sequence: 5, hash: all.hash, after: 5 }
		});
		expect(tail(), 'no head').to.deep.equal(whole);
		expect(
			tail({ sequence: 3, hash: '00'.repeat(32) }),
			'another hash'
		).to.deep.equal(whole);
		expect(tail({ sequence: 6, hash: all.hash }), 'past the end').to.deep.equal(
			whole
		);
		expect(tail({ sequence: 0, hash: all.hash }), 'at 0').to.deep.equal(whole);
		// A rewritten row: refused as a read refuses it.
		const rows = rowsOf(store, id);
		db.prepare(
			"UPDATE final_lifecycle_log SET record=? WHERE scope='asset-splice' AND channel_id=? AND sequence=2"
		).run(rows[3].record, id);
		expect(tail(h3), 'a rewritten row').to.deep.equal({
			error: 'Final journal differs from the original device'
		});
		restoreRows(store, id, rows);
		// Truncated with no device, then a forged continuation of the same
		// length: the head's sequence is there, its hash is not.
		const authority = inside(store).openingAuthority;
		inside(store).openingAuthority = null;
		db.prepare(
			"DELETE FROM final_lifecycle_log WHERE scope='asset-splice' AND channel_id=? AND sequence>3"
		).run(id);
		expect(tail(all), 'truncated to 3').to.deep.equal({
			value: {
				records: all.records.slice(0, 3),
				sequence: 3,
				hash: h3.hash,
				after: 0
			}
		});
		const key = journalKey(store, id);
		let previous = h3.hash;
		for (const sequence of [4, 5]) {
			const record = encryptValue(
				key,
				JSON.stringify({ sequence, previous, event: { forged: sequence } })
			);
			db.prepare(
				"INSERT INTO final_lifecycle_log (scope,channel_id,sequence,record) VALUES('asset-splice',?,?,?)"
			).run(id, sequence, record);
			previous = sha256(Buffer.from(record)).toString('hex');
		}
		const forged = tail(all);
		expect(forged).to.deep.equal({
			value: {
				records: [...all.records.slice(0, 3), { forged: 4 }, { forged: 5 }],
				sequence: 5,
				hash: previous,
				after: 0
			}
		});
		expect(tail(h3), 'after 3, forged').to.deep.equal({
			value: {
				records: [{ forged: 4 }, { forged: 5 }],
				sequence: 5,
				hash: previous,
				after: 3
			}
		});
		restoreRows(store, id, rows);
		inside(store).openingAuthority = authority;
		expect(tail(all)).to.deep.equal({
			value: { records: [], sequence: 5, hash: all.hash, after: 5 }
		});
	});

	it('R3. reads write nothing to the wallet file: its schema and its rows stay as they were', async () => {
		const { store, id, binding, file } = fresh();
		fill(store, id, 4);
		const schema = (db: Database.Database): unknown =>
			db
				.prepare(
					'SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name'
				)
				.all();
		const db = inside(store).db;
		const before = {
			schema: schema(db),
			version: db.pragma('schema_version', { simple: true }),
			rows: rowsOf(store, id)
		};
		for (let i = 0; i < 3; i++) store.readAssetSpliceJournal(id);
		expect(schema(db), 'the schema').to.deep.equal(before.schema);
		expect(db.pragma('schema_version', { simple: true })).to.equal(
			before.version
		);
		expect(rowsOf(store, id)).to.deep.equal(before.rows);
		// A backup, and the file after close, hold the same schema.
		const copy = path.join(dir, 'backup.db');
		await store.backup(copy);
		store.close();
		for (const name of [file, copy]) {
			const raw = new Database(name, { readonly: true });
			try {
				expect(schema(raw), name).to.deep.equal(before.schema);
			} finally {
				raw.close();
			}
		}
		const reopened = SqliteStorage.openFinalWallet(file, binding);
		closers.push((): void => reopened.close());
		expect(rowsOf(reopened, id)).to.deep.equal(before.rows);
	});
});
