/**
 * The signer's second copy of an asset channel's journal: it has whole what the
 * database has whole, in the form in which it stands there, and of a row that the
 * database cut (asset-update-settled.test.ts) the SHA-256. So a database that lacks
 * rows, however many, gets every one of them back from it.
 *
 * Red on the base, which keeps every text in hex and encrypts it again. What C2,
 * C5 and C10 say holds there too, and has to go on.
 */
import { expect } from 'chai';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import sinon from 'sinon';
import type Database from 'better-sqlite3';
import { sha256 } from '../../src/lightning/crypto/provider';
import { encryptValue } from '../../src/lightning/storage/encryption';
import type {
	FinalDeviceJournal,
	IFinalJournalHead
} from '../../src/lightning/storage/final-device-journal';
import { FinalOpeningAuthority } from '../../src/lightning/storage/final-opening-authority';
import { finalDataLoss } from '../../src/lightning/storage/final-data-loss';
import { loadBetterSqlite3 } from '../../src/lightning/storage/sqlite-binding';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import {
	inside,
	openedAssetStore,
	outcomeOf,
	rowsOf,
	type IOpenedAssetStore
} from './helpers/final-journal-cache';

interface ISigner {
	db: Database.Database;
	claimKey(slot: string): Buffer;
}
const digestOf = (text: string): string =>
	sha256(Buffer.from(text)).toString('hex');
const CUT = /^sha256:[0-9a-f]{64}$/;

describe("The signer's second copy of an asset channel's journal", function () {
	this.timeout(120000);
	let dir: string;
	let w: IOpenedAssetStore;
	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'second-copy-'));
		size = 900;
		w = openedAssetStore(path.join(dir, 'wallet.db'), 6);
	});
	afterEach(() => {
		sinon.restore();
		outcomeOf(() => w.store.close());
		fs.rmSync(dir, { recursive: true, force: true });
	});

	const signer = (): ISigner =>
		inside(w.store).openingAuthority as unknown as ISigner;
	const logged: string[] = [];
	function restart(): void {
		w.store.close();
		logged.splice(0);
		w.store = SqliteStorage.openFinalWallet(w.file, w.binding, {
			log: (m) => logged.push(m)
		});
	}
	let size = 900;
	const body = (n: number): object => ({
		kind: 'note',
		n,
		text: 'x'.repeat(size)
	});
	/** The records in their order, null for one that is cut. */
	const read = (): (number | null)[] =>
		w.store
			.readAssetSpliceJournal<{ kind: string; n: number }>(w.id)
			.records.map((r) => (r.kind === 'asset-update-cut' ? null : r.n));
	function append(count: number, from = read().length): void {
		for (let n = from; n < from + count; n++)
			w.store.appendAssetSpliceEvent(
				w.id,
				w.store.readAssetSpliceJournal(w.id),
				body(n)
			);
	}
	const upTo = (n: number): number[] => [...Array(n).keys()];
	/** Append a record that stands for the rows `cuts`, and cut them in both files. */
	function settle(cuts: number[]): boolean {
		const journal: FinalDeviceJournal = inside(w.store).finalJournal();
		const { sequence } = w.store.appendAssetSpliceEvent(
			w.id,
			w.store.readAssetSpliceJournal(w.id),
			{
				kind: 'asset-update-settled',
				id: w.id,
				n: read().length,
				cuts,
				rounds: []
			}
		);
		return journal.cutRows(w.id, sequence, () => true);
	}
	/** What the signer's file has of each record: its text, null for one in the form of before, or none. */
	function texts(): (string | null | undefined)[] {
		const rows = signer()
			.db.prepare(
				"SELECT slot, claim FROM claims WHERE slot GLOB 'lifecycle/asset-splice/*'"
			)
			.all() as { slot: string; claim: string }[];
		const out: (string | null | undefined)[] = [];
		for (const { slot, claim } of rows)
			out[Number(slot.slice(slot.lastIndexOf('/') + 1)) - 1] =
				claim.split('\n')[1] ?? (claim.length < 200 ? undefined : null);
		return out;
	}
	const wholeOnes = (): number[] =>
		texts().flatMap((t, k) => (t === undefined ? [] : [k + 1]));
	const drop = (after: number): void => {
		inside(w.store)
			.db.prepare(
				"DELETE FROM final_lifecycle_log WHERE scope='asset-splice' AND channel_id=? AND sequence>?"
			)
			.run(w.id, after);
	};
	/** The signer's entries as 0.47.15 wrote them: the text in hex, encrypted again. */
	function asBefore(): void {
		const { db } = signer();
		const key = signer().claimKey.bind(inside(w.store).openingAuthority);
		const write = db.prepare('UPDATE claims SET claim=? WHERE slot=?');
		for (const { sequence, record } of rowsOf(w.store, w.id)) {
			const slot = `lifecycle/asset-splice/${w.id}/${sequence}`;
			write.run(
				encryptValue(
					key(slot),
					JSON.stringify({
						transcript: digestOf(record),
						result: Buffer.from(record).toString('hex')
					})
				),
				slot
			);
		}
	}

	it('C1. every record stands in the signer as it stands in the database, and once it is cut there its SHA-256', () => {
		append(12);
		const rows = rowsOf(w.store, w.id).map((r) => r.record);
		expect(texts()).to.deep.equal(rows);
		expect(read()).to.deep.equal(upTo(12));
		expect(settle([2, 3, 7])).to.equal(true);
		const left = upTo(13).map((n) => ([1, 2, 6].includes(n) ? null : n));
		for (const again of [false, true]) {
			if (again) restart();
			expect(wholeOnes()).to.deep.equal([1, 4, 5, 6, 8, 9, 10, 11, 12, 13]);
			expect(read()).to.deep.equal(left);
			const now = rowsOf(w.store, w.id).map((r) => r.record);
			expect(now.slice(0, 12)).to.deep.equal(
				rows.map((r, k) => (left[k] === null ? 'sha256:' + digestOf(r) : r))
			);
			expect(texts()).to.deep.equal(
				now.map((r) => (CUT.test(r) ? undefined : r))
			);
		}
		append(3);
		expect(wholeOnes()).to.have.length(13);
		expect(logged).to.deep.equal([]);
	});

	it('C2. a database that lacks records, however many, is filled up from the signer, byte for byte', () => {
		append(12);
		const rows = rowsOf(w.store, w.id);
		for (const after of [11, 7, 0]) {
			drop(after);
			expect(read()).to.deep.equal(upTo(12));
			expect(rowsOf(w.store, w.id)).to.deep.equal(rows);
			drop(after);
			restart();
			expect(rowsOf(w.store, w.id)).to.deep.equal(rows);
		}
		expect(finalDataLoss(w.store, w.id)).to.equal(undefined);
	});

	it('C3. what was cut comes back as its SHA-256, and a database that has such a row still whole keeps it and reads the same', () => {
		append(8);
		const whole = rowsOf(w.store, w.id);
		settle([2, 3, 4]);
		const rows = rowsOf(w.store, w.id);
		const now = read();
		for (const after of [8, 3, 1, 0]) {
			drop(after);
			restart();
			expect(rowsOf(w.store, w.id)).to.deep.equal(rows);
			expect(read()).to.deep.equal(now);
		}
		// As in a database from before: two of the three are there.
		const put = inside(w.store).db.prepare(
			"UPDATE final_lifecycle_log SET record=? WHERE scope='asset-splice' AND channel_id=? AND sequence=?"
		);
		for (const n of [2, 3]) put.run(whole[n - 1].record, w.id, n);
		expect(read()).to.deep.equal(
			now.map((v, k) => ([1, 2].includes(k) ? k : v))
		);
		// One with another text is not that record.
		put.run(whole[4].record, w.id, 2);
		expect(read).to.throw('Final journal differs from the original device');
		// And the SHA-256 alone, with no later record for it, is none at all.
		put.run(whole[1].record, w.id, 2);
		put.run('sha256:' + digestOf(whole[5].record), w.id, 6);
		expect(read).to.throw('Final journal has missing records');
	});

	/**
	 * Change one letter of a text in the files, as a disk does: no program of this
	 * process sees it. Everywhere it stands, since SQLite leaves old bytes of a row
	 * in room that it does not use.
	 */
	function changeOnDisk(text: string, files: string[]): void {
		execFileSync(process.execPath, [
			'-e',
			`const fs = require('fs'); const [text, ...files] = process.argv.slice(1);
			let changed = 0;
			for (const file of files.filter((f) => fs.existsSync(f))) {
				const all = fs.readFileSync(file);
				const fd = fs.openSync(file, 'r+');
				for (let at = all.indexOf(text); at > 0; at = all.indexOf(text, at + 1))
					changed += fs.writeSync(fd, all[at + 40] === 65 ? 'B' : 'A', at + 40);
				fs.closeSync(fd);
			}
			if (!changed) throw new Error('not in the files');`,
			text.slice(0, 80),
			...files
		]);
	}

	/** Between the cut in the database and the one in the signer. */
	function beforeTheSigner(change: () => void): void {
		const real = FinalOpeningAuthority.prototype.cutRecords;
		const stub = sinon
			.stub(FinalOpeningAuthority.prototype, 'cutRecords')
			.callsFake(function (
				this: FinalOpeningAuthority,
				...args: Parameters<typeof real>
			) {
				stub.restore();
				change();
				return real.apply(this, args);
			});
	}

	it('C4. the signer cuts after the database is read from the disk again, not from what its program keeps in memory', () => {
		append(6);
		restart();
		const written = sinon.spy(
			FinalOpeningAuthority.prototype,
			'commitLifecycleEntry'
		);
		beforeTheSigner(() =>
			changeOnDisk(written.lastCall.args[1], [w.file, w.file + '-wal'])
		);
		expect(settle([2, 3])).to.equal(false);
		expect(wholeOnes()).to.deep.equal([1, 2, 3, 4, 5, 6, 7]);
	});

	it('C4b. a text that is damaged in the signer is not cut: its SHA-256 would stand for something else', () => {
		append(6);
		restart();
		beforeTheSigner(() =>
			changeOnDisk(texts()[2]!, [w.file + '.opening-signer'])
		);
		expect(() => settle([2, 3])).to.throw('Invalid opening signer transcript');
		expect(wholeOnes()).to.deep.equal([1, 2, 3, 4, 5, 6, 7]);
	});

	it('C5. a record whose row is not committed yet keeps its text, and is there again after a rollback', () => {
		append(6);
		read();
		const { db } = inside(w.store);
		const journal = inside(w.store).finalJournal();
		expect(() =>
			db.transaction(() => {
				for (let n = 6; n < 16; n++)
					journal.append(
						'asset-splice',
						w.id,
						journal.read('asset-splice', w.id),
						body(n)
					);
				expect(wholeOnes()).to.deep.equal(upTo(17).slice(1));
				throw new Error('back');
			})()
		).to.throw('back');
		expect(rowsOf(w.store, w.id)).to.have.length(6);
		expect(read()).to.deep.equal(upTo(16));
		// And nothing is cut inside of another transaction.
		expect(() =>
			db.transaction(() => journal.cutRows(w.id, 16, () => true))()
		).to.throw('are cut by themselves');
		append(1);
		expect(wholeOnes()).to.deep.equal(upTo(18).slice(1));
	});

	it('C6. the signer of an earlier version is read in its own form, fills a database up, and is cut like any other', () => {
		size = 9000;
		append(34);
		asBefore();
		const rows = rowsOf(w.store, w.id);
		const before = fs.statSync(w.file + '.opening-signer').size;
		drop(3);
		restart();
		expect(rowsOf(w.store, w.id)).to.deep.equal(rows);
		expect(texts().slice(0, 34)).to.deep.equal(Array(34).fill(null));
		expect(settle(upTo(31).slice(1))).to.equal(true);
		expect(wholeOnes()).to.deep.equal([31, 32, 33, 34, 35]);
		expect(fs.statSync(w.file + '.opening-signer').size).to.be.lessThan(
			before / 4
		);
		restart();
		expect(read().slice(30)).to.deep.equal([30, 31, 32, 33, 34]);
	});

	it('C8. a receipt under another name, one that its text does not fit, and one with a text in another journal are refused', () => {
		append(8);
		settle([1, 2]);
		const { db } = signer();
		const slot = (n: number): string => `lifecycle/asset-splice/${w.id}/${n}`;
		const claimOf = (n: number): string =>
			db
				.prepare('SELECT claim FROM claims WHERE slot=?')
				.pluck()
				.get(slot(n)) as string;
		const claims = [1, 2, 7, 8].map(claimOf);
		w.store.close();
		const raw = (n: number, claim: string): void => {
			const file = new (loadBetterSqlite3())(w.file + '.opening-signer');
			file
				.prepare('UPDATE claims SET claim=? WHERE slot=?')
				.run(claim, slot(n));
			file.close();
		};
		/** Whether the signer is taken. Not a start, which would make this wallet without an open channel a new one. */
		const open = (): boolean => {
			w.store = SqliteStorage.openFinalWallet(w.file, w.binding);
			const taken = inside(w.store).openingAuthority !== null;
			w.store.close();
			return taken;
		};
		for (const [n, claim] of [
			[2, claims[0]],
			[8, claims[3].split('\n')[0] + '\n' + claims[2].split('\n')[1]],
			[8, claims[3] + 'A'],
			[8, claims[3] + '\n'],
			[1, claims[0] + '\n' + claims[3].split('\n')[1]]
		] as [number, string][]) {
			raw(n, claim);
			expect(open(), `${n}`).to.equal(false);
			raw(n, claims[[1, 2, 7, 8].indexOf(n)]);
		}
		expect(open()).to.equal(true);
	});

	it('C9. what stays of a record takes little room: the small rows share their pages again', () => {
		const pages = (): number =>
			signer().db.pragma('page_count', { simple: true }) as number;
		const at = pages();
		size = 2500;
		append(100);
		// Each text has a page of its own; 95 receipts go on a few.
		expect(pages() - at).to.be.greaterThan(90);
		settle(upTo(96).slice(1));
		expect(pages() - at).to.be.lessThan(40);
		expect(wholeOnes()).to.deep.equal([96, 97, 98, 99, 100, 101]);
	});

	it('C10. the other journals of a channel stay whole in the signer, all of them', () => {
		const journal = inside(w.store).finalJournal();
		let head: IFinalJournalHead = journal.read('conversion', w.id);
		for (let n = 0; n < 12; n++)
			head = journal.append('conversion', w.id, head, { n });
		const rows = rowsOf(w.store, w.id, 'conversion');
		inside(w.store)
			.db.prepare("DELETE FROM final_lifecycle_log WHERE scope='conversion'")
			.run();
		restart();
		expect(rowsOf(w.store, w.id, 'conversion')).to.deep.equal(rows);
	});
});
