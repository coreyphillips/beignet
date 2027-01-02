/**
 * #2187, the cached journal reader (contract section 15 with v1.1): each
 * asset journal's verified prefix is kept per open store, so a read checks
 * the device and decrypts only the records after it.
 *
 * Red on e712497a: J1, J2, J2b and J11 (every read decrypts and looks up
 * every record there). Guards, green there since the reader before the
 * cache equals the oracle: J3 to J9. Each guard's control is a mutant of the
 * new code that it must kill (the worker's mutants-<head>.log names each):
 * J3 kills M1 and M5, J4 kills M1, M5 and M7, J5 kills M1 and M5, J7 kills
 * M4, J8 kills M2 and M3, J9 kills M6 and M7. J1 (c) kills M8 and J11 kills
 * M9. J10, the rounds, is in final-journal-cache-rounds.test.ts.
 *
 * Every value or text the store's read gives is compared with the oracle
 * (`uncachedRead`) from the same rows, and both must leave the same rows.
 * Texts are literals.
 */
import { expect } from 'chai';
import Database from 'better-sqlite3';
import fs from 'fs';
import os from 'os';
import path from 'path';
import sinon from 'sinon';
import { isDeepStrictEqual } from 'util';
import { sha256 } from '../../src/lightning/crypto/provider';
import { encryptValue } from '../../src/lightning/storage/encryption';
import {
	FinalDeviceJournal,
	type IFinalJournalHead,
	type IFinalJournalRead
} from '../../src/lightning/storage/final-device-journal';
import type { FinalOpeningAuthority } from '../../src/lightning/storage/final-opening-authority';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import {
	counted,
	inside,
	journalKey,
	openedAssetStore,
	outcomeOf,
	restoreRows,
	rng,
	rowsOf,
	uncachedRead,
	type ICounts,
	type IOpenedAssetStore,
	type Outcome
} from './helpers/final-journal-cache';

/** An event of about `bytes` characters. */
const event = (n: number, bytes = 100): { n: number; blob: string } => ({
	n,
	blob: 'ab'.repeat(Math.max(1, Math.floor(bytes / 2)))
});
const counts = (decrypts: number, lookups: number): ICounts => ({
	decrypts,
	lookups
});

describe('The cached journal reader (#2187, contract section 15 with v1.1)', function () {
	this.timeout(60000);
	let dir: string;
	const closers: (() => void)[] = [];
	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'final-journal-cache-'));
	});
	afterEach(() => {
		sinon.restore();
		for (const close of closers.splice(0).reverse()) outcomeOf(close);
		fs.rmSync(dir, { recursive: true, force: true });
	});

	/** Close `store` after the case, with its authority put back. */
	function keep(
		store: SqliteStorage,
		authority: FinalOpeningAuthority | null
	): SqliteStorage {
		closers.push((): void => {
			if (!inside(store).db.open) return;
			if (authority && !inside(store).openingAuthority)
				inside(store).openingAuthority = authority;
			store.close();
		});
		return store;
	}
	/** A fresh original wallet with one enrolled asset opening. */
	function fresh(
		generation: 5 | 6 = 5,
		name = 'wallet.db'
	): IOpenedAssetStore & { authority: FinalOpeningAuthority } {
		const opened = openedAssetStore(path.join(dir, name), generation);
		const authority = inside(opened.store).openingAuthority!;
		expect(authority, 'the original device').to.not.equal(null);
		keep(opened.store, authority);
		return { ...opened, authority };
	}
	/** `count` appends of the given size through the store. */
	function fill(
		store: SqliteStorage,
		id: string,
		count: number,
		size = (i: number): number => 100 + i
	): IFinalJournalHead {
		let head: IFinalJournalHead = store.readAssetSpliceJournal(id);
		for (let i = 0; i < count; i++)
			head = store.appendAssetSpliceEvent(id, head, event(i, size(i)));
		return head;
	}
	/**
	 * The store's read and the oracle from the same rows: the same value or
	 * the same text, leaving the same rows. The rows are snapshotted before
	 * the read and put back before the oracle runs.
	 */
	function same<T = unknown>(
		store: SqliteStorage,
		id: string,
		label: string,
		read: () => unknown = (): unknown => store.readAssetSpliceJournal(id),
		oracle: () => unknown = (): unknown => uncachedRead(store, id)
	): Outcome<T> {
		const start = rowsOf(store, id);
		const got = outcomeOf(read);
		const left = rowsOf(store, id);
		if (!isDeepStrictEqual(left, start)) restoreRows(store, id, start);
		const want = outcomeOf(oracle);
		expect(got, label).to.deep.equal(want);
		expect(left, label + ': the rows left').to.deep.equal(rowsOf(store, id));
		return got as Outcome<T>;
	}
	const textOf = (o: Outcome<unknown>): string =>
		'error' in o ? o.error : 'ok ' + (o.value as IFinalJournalHead).sequence;
	/** Row edits through the store's own handle. */
	function rowsAt(
		store: SqliteStorage,
		id: string
	): {
		at(sequence: number): string;
		set(sequence: number, record: string): void;
		drop(sequence: number): void;
	} {
		const db = inside(store).db;
		return {
			at: (sequence: number): string =>
				rowsOf(store, id).find((r) => r.sequence === sequence)!.record,
			set: (sequence: number, record: string): void => {
				db.prepare(
					'INSERT OR REPLACE INTO final_lifecycle_log (scope,channel_id,sequence,record) VALUES(?,?,?,?)'
				).run('asset-splice', id, sequence, record);
			},
			drop: (sequence: number): void => {
				db.prepare(
					"DELETE FROM final_lifecycle_log WHERE scope='asset-splice' AND channel_id=? AND sequence=?"
				).run(id, sequence);
			}
		};
	}

	it('J1. B1 and B2: the open reads the journal cold once, then each read decrypts and asks the device only past the held prefix (red)', () => {
		const { store, id, binding, file } = fresh(5);
		fill(store, id, 30, (i: number): number => 1024 * (1 + (i % 10)));
		const last = store.readAssetSpliceJournal(id);
		store.close();
		// (a) The open's reconcile is the handle's first read.
		const box: { store?: SqliteStorage } = {};
		const c = counted((): SqliteStorage => box.store!, id);
		const reopened = (box.store = keep(
			SqliteStorage.openFinalWallet(file, binding),
			null
		));
		// Two more looks past the end: for rounds to close, and what closed ones left.
		expect(c.take(), '(a) the open').to.deep.equal(counts(30, 33));
		const first = reopened.readAssetSpliceJournal(id);
		expect(c.take(), '(a) the first read after the open').to.deep.equal(
			counts(0, 1)
		);
		expect(first).to.deep.equal(last);
		// (b) A second read.
		reopened.readAssetSpliceJournal(id);
		expect(c.take(), '(b) a second read').to.deep.equal(counts(0, 1));
		// (c) Three appends, then a read: each append's prior read takes in
		// the record the append before it wrote.
		const each: ICounts[] = [];
		let head: IFinalJournalHead = first;
		for (let i = 0; i < 3; i++) {
			head = reopened.appendAssetSpliceEvent(id, head, event(100 + i));
			each.push(c.take());
		}
		expect(reopened.readAssetSpliceJournal(id).sequence).to.equal(33);
		each.push(c.take());
		expect(each, '(c) the appends, then the read').to.deep.equal([
			counts(0, 1),
			counts(1, 2),
			counts(1, 2),
			counts(1, 2)
		]);
	});

	it('J2. B3: an append after a warm read decrypts nothing in its prior read (red)', () => {
		const { store, id } = fresh(5);
		fill(store, id, 5);
		const warm = store.readAssetSpliceJournal(id);
		const c = counted(store, id);
		const head = store.appendAssetSpliceEvent(id, warm, event(9));
		expect(c.take()).to.deep.equal(counts(0, 1));
		expect(head.sequence).to.equal(6);
	});

	it("J2b. the counts after J4's checkpoint reads, after J8 (c)'s reads through another key, and after J5 (b)'s append rolled back (red)", () => {
		const { store, id, authority } = fresh(5);
		const db = inside(store).db;
		const head = fill(store, id, 5);
		store.readAssetSpliceJournal(id);
		const c = counted(store, id);
		// J4's checkpoint reads.
		const journal = inside(store).finalJournal();
		for (const checkpoint of [
			{ sequence: -1, hash: head.hash },
			{ sequence: 2, hash: '00'.repeat(32) },
			{ sequence: 8, hash: head.hash }
		])
			expect(
				outcomeOf(() => journal.read('asset-splice', id, checkpoint))
			).to.have.property('error');
		c.take();
		store.readAssetSpliceJournal(id);
		expect(c.take(), "after J4's checkpoint reads").to.deep.equal(counts(0, 1));
		// J8 (c): another wallet key, with the store's authority and with none.
		const other = Buffer.alloc(32, 7);
		for (const a of [authority, null])
			expect(
				outcomeOf(() =>
					new FinalDeviceJournal(
						db,
						other,
						inside(store).walletIdentity,
						a
					).read('asset-splice', id)
				)
			).to.have.property('error');
		c.take();
		store.readAssetSpliceJournal(id);
		expect(c.take(), 'after J8 (c)').to.deep.equal(counts(0, 1));
		// J5 (b): an append rolled back after its device commit.
		const warm = store.readAssetSpliceJournal(id);
		expect(
			outcomeOf(() =>
				db.transaction((): void => {
					inside(store)
						.finalJournal()
						.append('asset-splice', id, warm, { rolled: true });
					throw new Error('roll back');
				})()
			)
		).to.deep.equal({ error: 'roll back' });
		c.take();
		expect(store.readAssetSpliceJournal(id).sequence).to.equal(6);
		expect(c.take(), 'after J5 (b)').to.deep.equal(counts(1, 2));
		expect(rowsOf(store, id)).to.have.length(6);
	});

	describe('J3. equivalence over generated sequences of appends, tampering, rollbacks, authority and key changes', () => {
		/** One seed's sequence of `steps` steps (section 15, J3, v1.1 SHOULD-1). */
		function run(seed: number, generation: 5 | 6, steps: number): void {
			const { store, id, authority } = fresh(
				generation,
				'seed-' + seed + '.db'
			);
			const db = inside(store).db;
			const random = rng(seed);
			const pick = (n: number): number => Math.floor(random() * n);
			const edit = rowsAt(store, id);
			const wrongKey = Buffer.alloc(32, 0x40 + seed);
			// Other journals' bytes: another channel's asset-splice rows and
			// this channel's splice rows.
			const otherId = 'e1'.repeat(32);
			const others: string[] = [];
			for (const [scope, channel] of [
				['asset-splice', otherId],
				['splice', id]
			] as const) {
				const journal = inside(store).finalJournal();
				let h: IFinalJournalHead = journal.read(scope, channel);
				for (let i = 0; i < 2; i++)
					h = journal.append(scope, channel, h, { other: i });
				others.push(...rowsOf(store, channel, scope).map((r) => r.record));
			}
			const trail: string[] = [];
			let head: IFinalJournalHead | undefined;
			const check = (
				what: string,
				read?: () => unknown,
				oracle?: () => unknown
			): void => {
				const got = same(
					store,
					id,
					`seed ${seed}, step ${trail.length} (${trail
						.slice(-5)
						.join('; ')}): ${what}`,
					read,
					oracle
				);
				if (!read)
					head = 'value' in got ? (got.value as IFinalJournalHead) : undefined;
			};
			const live = (): boolean => inside(store).openingAuthority !== null;
			const max = (): number => {
				const rows = rowsOf(store, id);
				return rows.length ? rows[rows.length - 1].sequence : 0;
			};
			const anyRow = (): number | undefined => {
				const rows = rowsOf(store, id);
				return rows.length ? rows[pick(rows.length)].sequence : undefined;
			};
			const ev = (): object => ({
				step: trail.length,
				blob: 'cd'.repeat(random() < 0.5 ? 50 : 512 * (1 + pick(10)))
			});
			const actions: { name: string; weight: number; run(): boolean }[] = [
				{
					name: 'append',
					weight: 30,
					run(): boolean {
						if (!live() || !head) return false;
						store.appendAssetSpliceEvent(id, head, ev());
						check('after an append');
						return true;
					}
				},
				{
					name: 'the last rows deleted',
					weight: 8,
					run(): boolean {
						const m = max();
						if (!m) return false;
						const k = 1 + pick(Math.min(3, m));
						db.prepare(
							"DELETE FROM final_lifecycle_log WHERE scope='asset-splice' AND channel_id=? AND sequence>?"
						).run(id, m - k);
						check(`rows ${m - k + 1} to ${m} deleted`);
						return true;
					}
				},
				{
					name: 'a read rolled back',
					weight: 6,
					run(): boolean {
						const start = rowsOf(store, id);
						let got: Outcome<unknown> | undefined;
						let want: Outcome<unknown> | undefined;
						outcomeOf(() =>
							db.transaction((): void => {
								got = outcomeOf(() => store.readAssetSpliceJournal(id));
								throw new Error('roll back');
							})()
						);
						expect(rowsOf(store, id), 'rolled back').to.deep.equal(start);
						outcomeOf(() =>
							db.transaction((): void => {
								want = outcomeOf(() => uncachedRead(store, id));
								throw new Error('roll back');
							})()
						);
						expect(got, `seed ${seed}: a read rolled back`).to.deep.equal(want);
						check('after a read rolled back');
						return true;
					}
				},
				{
					name: 'an append rolled back',
					weight: 6,
					run(): boolean {
						const h = head;
						if (!live() || !h) return false;
						expect(
							outcomeOf(() =>
								db.transaction((): void => {
									inside(store)
										.finalJournal()
										.append('asset-splice', id, h, ev());
									throw new Error('roll back');
								})()
							)
						).to.deep.equal({ error: 'roll back' });
						check('the device one ahead');
						return true;
					}
				},
				{
					name: 'a middle row deleted',
					weight: 6,
					run(): boolean {
						const m = max();
						if (m < 2) return false;
						const s = 1 + pick(m - 1),
							saved = edit.at(s);
						edit.drop(s);
						check(`row ${s} deleted`);
						edit.set(s, saved);
						check(`row ${s} back`);
						return true;
					}
				},
				{
					name: 'a row rewritten',
					weight: 6,
					run(): boolean {
						const s = anyRow();
						if (s === undefined) return false;
						const saved = edit.at(s),
							t = anyRow()!;
						edit.set(s, t !== s && random() < 0.6 ? edit.at(t) : 'damaged');
						check(`row ${s} rewritten`);
						edit.set(s, saved);
						check(`row ${s} restored`);
						return true;
					}
				},
				{
					name: 'a foreign row',
					weight: 4,
					run(): boolean {
						const m = max(),
							t = anyRow();
						edit.set(m + 2, t === undefined ? 'damaged' : edit.at(t));
						check(`a foreign row at ${m + 2}`);
						edit.drop(m + 2);
						check('the foreign row gone');
						return true;
					}
				},
				{
					name: "another journal's row",
					weight: 4,
					run(): boolean {
						const s = anyRow();
						if (s === undefined) return false;
						const saved = edit.at(s);
						edit.set(s, others[pick(others.length)]);
						check(`row ${s} from another journal`);
						edit.set(s, saved);
						check(`row ${s} restored`);
						return true;
					}
				},
				{
					name: 'a row ahead of the device',
					weight: 4,
					run(): boolean {
						const t = anyRow();
						if (t === undefined) return false;
						const m = max();
						edit.set(m + 1, edit.at(t));
						check(`a row at ${m + 1}`);
						edit.drop(m + 1);
						check(`row ${m + 1} gone`);
						return true;
					}
				},
				{
					name: 'the authority',
					weight: 5,
					run(): boolean {
						if (!live()) {
							inside(store).openingAuthority = authority;
							check('the authority back');
							return true;
						}
						inside(store).openingAuthority = null;
						check('no authority');
						const rows = rowsOf(store, id);
						if (rows.length > 1) {
							const a = pick(rows.length);
							const b = (a + 1 + pick(rows.length - 1)) % rows.length;
							edit.set(rows[a].sequence, rows[b].record);
							edit.set(rows[b].sequence, rows[a].record);
							check(
								`rows ${rows[a].sequence} and ${rows[b].sequence} swapped, no authority`
							);
							restoreRows(store, id, rows);
							check('swapped back, no authority');
						}
						return true;
					}
				},
				{
					name: 'a wrong wallet key',
					weight: 4,
					run(): boolean {
						const current = inside(store).openingAuthority;
						const other = new FinalDeviceJournal(
							db,
							wrongKey,
							inside(store).walletIdentity,
							current
						);
						check(
							'a second journal with a wrong wallet key',
							(): unknown => other.read('asset-splice', id),
							(): unknown =>
								uncachedRead(store, id, {
									walletKey: wrongKey,
									authority: current
								})
						);
						check('the store after the wrong key');
						return true;
					}
				}
			];
			const total = actions.reduce((n, a) => n + a.weight, 0);
			check('the start');
			for (let i = 0; i < 10; i++) {
				trail.push('append');
				actions[0].run();
			}
			while (trail.length < steps) {
				let r = pick(total);
				const action = actions.find((a) => (r -= a.weight) < 0)!;
				trail.push(action.name);
				if (!action.run()) trail.pop();
			}
			expect(new Set(trail).size, 'every kind of step ran').to.equal(
				actions.length
			);
			if (!live()) inside(store).openingAuthority = authority;
		}

		it('J3, seed 1 (generation 5)', () => run(1, 5, 150));
		it('J3, seed 2 (generation 5)', () => run(2, 5, 150));
		it('J3, seed 3 (generation 6)', () => run(3, 6, 150));
	});

	it("J4. each text of section 2's table once, on a warm journal, equals the oracle; the checkpoint texts are the base's", () => {
		const { store, id, authority } = fresh(5);
		const db = inside(store).db;
		const head = fill(store, id, 6);
		store.readAssetSpliceJournal(id);
		const edit = rowsAt(store, id);
		const r = [0, 1, 2, 3, 4, 5, 6].map((s): string => (s ? edit.at(s) : ''));
		const texts: string[] = [];
		const at = (label: string): void => {
			texts.push(label + ': ' + textOf(same(store, id, label)));
		};
		// Missing: a middle row, then a foreign row.
		edit.drop(3);
		at('row 3 deleted');
		edit.set(3, r[3]);
		at('row 3 back');
		edit.set(8, r[1]);
		at('a foreign row at 8');
		edit.drop(8);
		at('the foreign row gone');
		// Differs: a rewrite, then a row ahead of the device.
		edit.set(2, r[4]);
		at('row 2 rewritten');
		edit.set(2, r[2]);
		at('row 2 back');
		edit.set(7, r[1]);
		at('a row ahead at 7');
		edit.drop(7);
		at('the row ahead gone');
		// The chain, with no authority; then a record that does not decrypt.
		inside(store).openingAuthority = null;
		at('no authority');
		edit.set(2, r[3]);
		edit.set(3, r[2]);
		at('rows 2 and 3 swapped, no authority');
		edit.set(2, r[2]);
		edit.set(3, r[3]);
		at('swapped back, no authority');
		edit.set(4, 'damaged');
		at('row 4 damaged, no authority');
		edit.set(4, r[4]);
		at('row 4 back, no authority');
		inside(store).openingAuthority = authority;
		at('the authority back');
		expect(texts).to.deep.equal([
			'row 3 deleted: Final journal has missing records',
			'row 3 back: ok 6',
			'a foreign row at 8: Final journal has missing records',
			'the foreign row gone: ok 6',
			'row 2 rewritten: Final journal differs from the original device',
			'row 2 back: ok 6',
			'a row ahead at 7: Final journal differs from the original device',
			'the row ahead gone: ok 6',
			'no authority: ok 6',
			'rows 2 and 3 swapped, no authority: Invalid final journal chain',
			'swapped back, no authority: ok 6',
			'row 4 damaged, no authority: Value is not encrypted (missing enc1: prefix)',
			'row 4 back, no authority: ok 6',
			'the authority back: ok 6'
		]);
		// The identity, before any use of a held prefix.
		const journal = inside(store).finalJournal();
		const identity = outcomeOf(() => journal.read('asset-splice', 'zz'));
		expect(identity).to.deep.equal(outcomeOf(() => uncachedRead(store, 'zz')));
		expect(identity).to.deep.equal({ error: 'Invalid final journal identity' });
		// The checkpoint texts: a bad shape, a wrong hash at 2, a sequence past
		// the end; a checkpoint at the head reads as the oracle.
		const read = (c: IFinalJournalHead): Outcome<unknown> =>
			outcomeOf(() => journal.read('asset-splice', id, c));
		expect(read({ sequence: -1, hash: head.hash })).to.deep.equal({
			error: 'Invalid final journal checkpoint'
		});
		expect(read({ sequence: 2, hash: '00'.repeat(32) })).to.deep.equal({
			error: 'Recovery frame splice history differs from the original device'
		});
		expect(read({ sequence: 9, hash: head.hash })).to.deep.equal({
			error: 'Recovery frame splice history exceeds the original device'
		});
		expect(read({ sequence: head.sequence, hash: head.hash })).to.deep.equal(
			outcomeOf(() => uncachedRead(store, id))
		);
		// The append's own texts, with the reader as its prior read.
		expect(
			outcomeOf(() =>
				store.appendAssetSpliceEvent(
					id,
					{ sequence: 5, hash: head.hash },
					event(1)
				)
			)
		).to.deep.equal({ error: 'Final journal head changed' });
		expect(
			outcomeOf(() =>
				new FinalDeviceJournal(
					db,
					inside(store).encryptionKey,
					inside(store).walletIdentity,
					null
				).append('asset-splice', id, head, event(1))
			)
		).to.deep.equal({
			error: 'Final journal requires the original wallet device'
		});
		expect(store.readAssetSpliceJournal(id)).to.deep.equal(
			uncachedRead(store, id)
		);
	});

	it('J4, last, on its own store (v1.1 NIT-3): the signer file changed under a warm journal, then a closed handle', () => {
		const { store, id, file } = fresh(5, 'files.db');
		fill(store, id, 3);
		store.readAssetSpliceJournal(id);
		const signer = file + '.opening-signer';
		fs.copyFileSync(signer, signer + '.copy');
		fs.renameSync(signer + '.copy', signer);
		expect(same(store, id, 'the signer file on a new inode')).to.deep.equal({
			error: 'Original opening signer files have changed'
		});
		const db = inside(store).db;
		const key = inside(store).encryptionKey,
			identity = inside(store).walletIdentity;
		store.close();
		const closed = outcomeOf(() =>
			new FinalDeviceJournal(db, key, identity, null).read('asset-splice', id)
		);
		expect(closed).to.deep.equal(outcomeOf(() => uncachedRead(store, id)));
		expect(closed).to.deep.equal({
			error: 'The database connection is not open'
		});
	});

	it('J5. rollbacks: a read that put a row back is rolled back, and an append is rolled back after its device commit', () => {
		const { store, id } = fresh(5);
		const db = inside(store).db;
		fill(store, id, 5);
		store.readAssetSpliceJournal(id);
		// (a) Row 5 deleted; a read in an outer transaction puts it back; the
		// transaction rolls back.
		rowsAt(store, id).drop(5);
		let inner: Outcome<unknown> | undefined;
		let innerRows = 0;
		expect(
			outcomeOf(() =>
				db.transaction((): void => {
					inner = outcomeOf(() => store.readAssetSpliceJournal(id));
					innerRows = rowsOf(store, id).length;
					throw new Error('roll back');
				})()
			)
		).to.deep.equal({ error: 'roll back' });
		expect(innerRows, '(a) put back inside').to.equal(5);
		expect(rowsOf(store, id), '(a) rolled back').to.have.length(4);
		let want: Outcome<unknown> | undefined;
		outcomeOf(() =>
			db.transaction((): void => {
				want = outcomeOf(() => uncachedRead(store, id));
				throw new Error('roll back');
			})()
		);
		expect(inner, '(a) the read inside').to.deep.equal(want);
		expect(textOf(same(store, id, '(a) the next read'))).to.equal('ok 5');
		expect(rowsOf(store, id), '(a) put back').to.have.length(5);
		// (b) An append through the journal in a transaction that throws: the
		// device is one ahead.
		const head = store.readAssetSpliceJournal(id);
		expect(
			outcomeOf(() =>
				db.transaction((): void => {
					inside(store)
						.finalJournal()
						.append('asset-splice', id, head, { rolled: true });
					throw new Error('roll back');
				})()
			)
		).to.deep.equal({ error: 'roll back' });
		expect(rowsOf(store, id), '(b) rolled back').to.have.length(5);
		const b = same<IFinalJournalRead<unknown>>(
			store,
			id,
			'(b) the device one ahead'
		);
		expect(textOf(b)).to.equal('ok 6');
		expect('value' in b && b.value.records[5]).to.deep.equal({ rolled: true });
		expect(rowsOf(store, id), '(b) inserted').to.have.length(6);
	});

	it('J6. a restart, one handle per file, a new instance after close, and a backup with no authority', async () => {
		const { store: a, id, binding, file } = fresh(5);
		fill(a, id, 4);
		const beforeClose = a.readAssetSpliceJournal(id);
		a.close();
		// (a) Close and reopen: the first read equals the last before close.
		const a2 = keep(SqliteStorage.openFinalWallet(file, binding), null);
		expect(a2.readAssetSpliceJournal(id), '(a)').to.deep.equal(beforeClose);
		same(a2, id, '(a) the reopened store');
		fill(a2, id, 2);
		same(a2, id, '(a) after two appends');
		// (b) While it is open, no other handle can open or read the file.
		expect(() => SqliteStorage.openFinalWallet(file, binding)).to.throw(
			'database is locked'
		);
		const raw = new Database(file, { timeout: 0 });
		try {
			expect(() =>
				raw.prepare('SELECT COUNT(*) FROM final_lifecycle_log').get()
			).to.throw('database is locked');
		} finally {
			raw.close();
		}
		// (c) After it closes, C opens with the authority and reads as it did.
		const last = a2.readAssetSpliceJournal(id);
		a2.close();
		const c = keep(SqliteStorage.openFinalWallet(file, binding), null);
		expect(inside(c).openingAuthority, '(c) the authority').to.not.equal(null);
		expect(c.readAssetSpliceJournal(id), '(c)').to.deep.equal(last);
		same(c, id, '(c) the new instance');
		// (d) A backup opened as B has no authority. Rows deleted at the end
		// through its own handle end its prefix there, with no device.
		const copy = path.join(dir, 'backup.db');
		await c.backup(copy);
		const b = keep(SqliteStorage.openFinalWallet(copy, binding), null);
		expect(inside(b).openingAuthority, '(d) no authority').to.equal(null);
		expect(textOf(same(b, id, '(d) the backup'))).to.equal('ok 6');
		inside(b)
			.db.prepare(
				"DELETE FROM final_lifecycle_log WHERE scope='asset-splice' AND channel_id=? AND sequence>4"
			)
			.run(id);
		expect(textOf(same(b, id, '(d) rows 5 and 6 deleted'))).to.equal('ok 4');
		expect(rowsOf(b, id), '(d) no device to restore them').to.have.length(4);
		expect(textOf(same(c, id, '(d) the original'))).to.equal('ok 6');
	});

	it('J7. shared records: each read gives its own list of the same records, which no writer can change', () => {
		interface INested {
			n: number;
			list: unknown[];
			map: { a?: { b: string } };
		}
		const { store, id } = fresh(5);
		let head: IFinalJournalHead = store.readAssetSpliceJournal(id);
		for (let i = 0; i < 4; i++)
			head = store.appendAssetSpliceEvent(id, head, {
				n: i,
				list: [i, [i + 1, { deep: [i, 'x'] }]],
				map: { a: { b: 'y' + i } }
			});
		const pristine = uncachedRead<INested>(store, id);
		for (let round = 0; round < 3; round++) {
			const r = store.readAssetSpliceJournal<INested>(id);
			expect(r, 'round ' + round).to.deep.equal(pristine);
			const nested = (k: number): unknown[] =>
				r.records[k].list[1] as unknown[];
			for (const [i, kept] of store
				.readAssetSpliceJournal<INested>(id)
				.records.entries())
				expect(r.records[i], 'the same record').to.equal(kept);
			for (const write of [
				(): unknown => (r.records[0].n = 99),
				(): unknown => r.records[1].list.push('pushed'),
				(): unknown => nested(1).splice(0, 1),
				(): unknown => (nested(2)[1] as { deep: unknown[] }).deep.push(7),
				(): unknown => (r.records[2].map.a!.b = 'written'),
				(): unknown => delete r.records[3].map.a
			])
				expect(write).to.throw(TypeError);
			r.records.push({ n: -1, list: [], map: {} });
			r.records.splice(1, 1);
			r.records.reverse();
			r.sequence = 0;
			r.hash = '';
			same(store, id, 'after round ' + round + "'s writes");
		}
		expect(store.readAssetSpliceJournal(id)).to.deep.equal(pristine);
	});

	it('J8. per key and authority: a forged continuation read with no authority, the authority back, and another wallet key', () => {
		const { store, id, authority } = fresh(5);
		const db = inside(store).db;
		fill(store, id, 4);
		const head = store.readAssetSpliceJournal(id);
		const n = head.sequence;
		// (a) No authority, and a forged row n + 1 that continues the chain.
		inside(store).openingAuthority = null;
		const forged = encryptValue(
			journalKey(store, id),
			JSON.stringify({
				sequence: n + 1,
				previous: head.hash,
				event: { forged: true }
			})
		);
		db.prepare(
			"INSERT INTO final_lifecycle_log (scope,channel_id,sequence,record) VALUES('asset-splice',?,?,?)"
		).run(id, n + 1, forged);
		expect(
			textOf(same(store, id, '(a) the forged row, no authority'))
		).to.equal('ok 5');
		// (b) The authority back: the forged row is not on the device.
		inside(store).openingAuthority = authority;
		expect(textOf(same(store, id, '(b) the authority back'))).to.equal(
			'Final journal differs from the original device'
		);
		rowsAt(store, id).drop(n + 1);
		expect(textOf(same(store, id, '(b) the forged row gone'))).to.equal('ok 4');
		// (c) Another wallet key, with the store's own authority, then none.
		const other = Buffer.alloc(32, 9);
		for (const a of [authority, null]) {
			const journal = new FinalDeviceJournal(
				db,
				other,
				inside(store).walletIdentity,
				a
			);
			expect(
				same(
					store,
					id,
					'(c) another key, ' + (a ? "the store's authority" : 'none'),
					(): unknown => journal.read('asset-splice', id),
					(): unknown =>
						uncachedRead(store, id, { walletKey: other, authority: a })
				)
			).to.deep.equal({
				error: 'Unsupported state or unable to authenticate data'
			});
		}
		expect(textOf(same(store, id, '(c) the store after'))).to.equal('ok 4');
	});

	it('J9. scope: the other scopes open each record once and ask the device for it at every read, and a checkpoint read of asset-splice opens every record', () => {
		const { store, id } = fresh(6);
		// The asset-splice journal first: the store reads the channel-type
		// scope with each of its reads in generation 6.
		const head = fill(store, id, 3);
		store.readAssetSpliceJournal(id);
		const journal = inside(store).finalJournal();
		const scopes = [
			'splice',
			'channel-type',
			'conversion',
			'conversion-attempt',
			'asset-recovery-frame'
		] as const;
		for (const scope of scopes) {
			let h: IFinalJournalHead = journal.read(scope, id);
			for (let i = 0; i < 3; i++)
				h = journal.append(scope, id, h, { scope, n: i });
		}
		const seen: string[] = [];
		for (const scope of scopes) {
			const c = counted(store, id, scope);
			const d: string[] = [];
			for (let k = 0; k < 2; k++) {
				expect(journal.read(scope, id).sequence).to.equal(3);
				const { decrypts, lookups } = c.take();
				d.push(`${decrypts} of ${lookups - 1}`);
			}
			seen.push(scope + ' ' + d.join(', then '));
		}
		const c = counted(store, id);
		const d: number[] = [];
		for (let k = 0; k < 2; k++) {
			expect(journal.read('asset-splice', id, head).sequence).to.equal(3);
			d.push(c.take().decrypts);
		}
		seen.push('asset-splice with a checkpoint ' + d.join(' and '));
		expect(seen).to.deep.equal([
			'splice 1 of 3, then 0 of 3',
			'channel-type 1 of 3, then 0 of 3',
			'conversion 1 of 3, then 0 of 3',
			'conversion-attempt 1 of 3, then 0 of 3',
			'asset-recovery-frame 1 of 3, then 0 of 3',
			'asset-splice with a checkpoint 3 and 3'
		]);
	});

	it('J11. the bound: a journal stays warm past 7 other journals read, and reads cold after 8 more (red)', () => {
		const { store, id } = fresh(5);
		fill(store, id, 5);
		store.readAssetSpliceJournal(id);
		const journal = inside(store).finalJournal();
		const others = (from: number, count: number): void => {
			for (let k = from; k < from + count; k++)
				expect(
					journal.read('asset-splice', k.toString(16).padStart(64, '0'))
						.sequence
				).to.equal(0);
		};
		const c = counted(store, id);
		others(1, 7);
		c.take();
		const warm = store.readAssetSpliceJournal(id);
		expect(c.take(), 'after 7 others').to.deep.equal(counts(0, 1));
		expect(warm).to.deep.equal(uncachedRead(store, id));
		others(8, 8);
		c.take();
		const cold = store.readAssetSpliceJournal(id);
		expect(c.take(), 'after 8 more').to.deep.equal(counts(5, 6));
		expect(cold).to.deep.equal(uncachedRead(store, id));
	});

	// Pins of the mutation check's survivors (the worker's mutants-<head>.log
	// names each): one case per survivor a case can kill without a race.

	/** Read `count` empty journals of `scope`, ids from `from` (no rows). */
	function readOthers(
		store: SqliteStorage,
		from: number,
		count: number,
		scope: 'asset-splice' | 'splice' = 'asset-splice',
		checkpointed = false
	): void {
		const journal = inside(store).finalJournal();
		for (let k = from; k < from + count; k++) {
			const other = k.toString(16).padStart(64, '0');
			const checkpoint = checkpointed
				? {
						sequence: 0,
						hash: sha256(Buffer.from(scope + '/' + other)).toString('hex')
				  }
				: undefined;
			expect(journal.read(scope, other, checkpoint).sequence).to.equal(0);
		}
	}

	it('J4 pin: rows renumbered past a gap, their bytes in the held order, are missing records', () => {
		const { store, id } = fresh(5);
		fill(store, id, 5);
		store.readAssetSpliceJournal(id);
		const rows = rowsOf(store, id);
		restoreRows(
			store,
			id,
			rows.map((r) =>
				r.sequence < 3 ? r : { sequence: r.sequence + 1, record: r.record }
			)
		);
		expect(textOf(same(store, id, 'rows 3 to 5 moved to 4 to 6'))).to.equal(
			'Final journal has missing records'
		);
		restoreRows(store, id, rows);
		expect(textOf(same(store, id, 'put back'))).to.equal('ok 5');
	});

	it('J11 pin: a hit makes the journal the most recently used, though its read then throws', () => {
		const { store, id } = fresh(5);
		fill(store, id, 5);
		store.readAssetSpliceJournal(id);
		const edit = rowsAt(store, id);
		readOthers(store, 1, 7);
		edit.set(6, edit.at(1));
		expect(outcomeOf(() => store.readAssetSpliceJournal(id))).to.deep.equal({
			error: 'Final journal differs from the original device'
		});
		edit.drop(6);
		readOthers(store, 8, 1);
		const c = counted(store, id);
		const read = store.readAssetSpliceJournal(id);
		expect(c.take(), 'still held').to.deep.equal(counts(0, 1));
		expect(read).to.deep.equal(uncachedRead(store, id));
	});

	it('J11 pin: a read that replaces a held journal makes it the most recently used', () => {
		const { store, id } = fresh(5);
		fill(store, id, 5);
		store.readAssetSpliceJournal(id);
		readOthers(store, 1, 7);
		// No authority is another authority object: it misses the held
		// prefix, reads in full and replaces it.
		const bare = new FinalDeviceJournal(
			inside(store).db,
			inside(store).encryptionKey,
			inside(store).walletIdentity,
			null
		);
		expect(bare.read('asset-splice', id).sequence).to.equal(5);
		readOthers(store, 8, 1);
		const c = counted(store, id);
		const read = bare.read('asset-splice', id);
		expect(c.take().decrypts, 'still held').to.equal(0);
		expect(read).to.deep.equal(uncachedRead(store, id, { authority: null }));
	});

	it('J11 pin: reads of another scope and checkpoint reads keep nothing, so they evict no journal (section 7)', () => {
		const { store, id } = fresh(5);
		fill(store, id, 5);
		store.readAssetSpliceJournal(id);
		const c = counted(store, id);
		readOthers(store, 1, 8, 'splice');
		c.take();
		store.readAssetSpliceJournal(id);
		expect(c.take(), 'after 8 splice journals').to.deep.equal(counts(0, 1));
		readOthers(store, 9, 8, 'asset-splice', true);
		c.take();
		store.readAssetSpliceJournal(id);
		expect(c.take(), 'after 8 checkpoint reads').to.deep.equal(counts(0, 1));
	});
});
