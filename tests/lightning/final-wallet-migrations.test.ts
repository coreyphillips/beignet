/**
 * Future tables and columns reach an existing final wallet (generation 6)
 * inside openBoundDatabase's exclusive transaction, after format validation.
 */
import { expect } from 'chai';
import Database from 'better-sqlite3';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { conversionInit } from './helpers/conversion-managers';
import { existingNodes } from './helpers/existing-wallet';

function withRawDb(file: string, fn: (db: Database.Database) => void): void {
	const db = new Database(file, { fileMustExist: true });
	try {
		fn(db);
	} finally {
		db.close();
	}
}

describe('Final wallet schema migrations on startup', function () {
	this.timeout(180_000);
	let s: Scratch;
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('final-migrations-');
	});
	afterEach((): void => s.release());

	it('recreates a dropped table (peer_commitment_txids), keeps channels, and records new data', async () => {
		const live = await existingNodes(s);
		try {
			live.upgrade(0);
			live.upgrade(1);
			await live.meet();
			const finalId = await live.openFinal(600_000);
			live.pay(0, 50_000);
			await live.pump();

			live.change(0, ({ file }) => {
				withRawDb(file, (db) => {
					db.exec('DROP TABLE peer_commitment_txids');
				});
			});

			const store = live.wallets[0].store;
			expect(store.loadAllChannels().map((c) => c.channelId)).to.deep.equal([
				live.id
			]);
			expect(store.openFinalChannelIds()).to.deep.equal([finalId]);

			// Prove the recreated table actually accepts and stores new data.
			await live.meet();
			live.pay(1, 25_000);
			await live.pump();
			live.change(0, ({ file }) => {
				withRawDb(file, (db) => {
					const row = db
						.prepare(
							"SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'peer_commitment_txids'"
						)
						.get() as { name: string } | undefined;
					expect(row?.name).to.equal('peer_commitment_txids');
					const count = db
						.prepare('SELECT COUNT(*) AS c FROM peer_commitment_txids')
						.get() as { c: number };
					expect(count.c).to.be.greaterThan(0);
				});
			});
		} finally {
			live.close();
		}
	});

	it('migrates an older schema_version forward, adding missing columns and tables', async () => {
		const live = await existingNodes(s);
		try {
			live.upgrade(0);
			live.upgrade(1);
			await live.meet();
			const finalId = await live.openFinal(600_000);

			live.change(0, ({ file }) => {
				withRawDb(file, (db) => {
					db.exec(`
						DROP TABLE peer_commitment_txids;
						DROP TABLE forwarding_events;
						CREATE TABLE forwarding_events (
							id INTEGER PRIMARY KEY AUTOINCREMENT,
							settled_at INTEGER NOT NULL,
							in_channel_id TEXT NOT NULL,
							out_channel_id TEXT NOT NULL,
							in_scid TEXT,
							out_scid TEXT,
							amount_in_msat TEXT NOT NULL,
							amount_out_msat TEXT NOT NULL,
							fee_msat TEXT NOT NULL
						);
						DELETE FROM schema_version WHERE version > 20;
					`);
				});
			});

			const store = live.wallets[0].store;
			expect(store.getSchemaVersion()).to.equal(
				SqliteStorage.CURRENT_SCHEMA_VERSION
			);
			expect(store.openFinalChannelIds()).to.deep.equal([finalId]);
			expect(store.loadAllChannels().map((c) => c.channelId)).to.deep.equal([
				live.id
			]);
			live.change(0, ({ file }) => {
				withRawDb(file, (db) => {
					const cols = (
						db.pragma('table_info(forwarding_events)') as { name: string }[]
					).map((c) => c.name);
					expect(cols).to.include('auxiliary_json');
				});
			});
		} finally {
			live.close();
		}
	});

	it('runs migration 18->19 against channel_state_v2 without referencing state_json', async () => {
		const live = await existingNodes(s);
		try {
			live.upgrade(0);
			live.change(0, ({ file }) => {
				withRawDb(file, (db) => {
					db.exec('DELETE FROM schema_version WHERE version > 18');
				});
			});
			const store = live.wallets[0].store;
			expect(store.getSchemaVersion()).to.equal(
				SqliteStorage.CURRENT_SCHEMA_VERSION
			);
			expect(store.loadAllChannels().map((c) => c.channelId)).to.deep.equal([
				live.id
			]);
		} finally {
			live.close();
		}
	});

	it('refuses a schema_version above current or at zero, and refuses invalid format before migrating', async () => {
		const live = await existingNodes(s);
		try {
			live.upgrade(0);
			const { file, binding } = live.wallets[0];
			live.close();
			live.wallets[0].store.close();

			// Version > CURRENT_SCHEMA_VERSION is refused.
			withRawDb(file, (db) => {
				db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(
					SqliteStorage.CURRENT_SCHEMA_VERSION + 1
				);
			});
			expect(() => SqliteStorage.openFinalWallet(file, binding, {})).to.throw(
				'Unsupported final wallet schema version'
			);

			// Version 0 (empty schema_version) is refused.
			withRawDb(file, (db) => {
				db.exec('DELETE FROM schema_version');
			});
			expect(() => SqliteStorage.openFinalWallet(file, binding, {})).to.throw(
				'Unsupported final wallet schema version'
			);

			// Restore version 20, break final format, drop peer_commitment_txids:
			// format check must fail BEFORE any migration recreates the table.
			withRawDb(file, (db) => {
				for (let v = 1; v <= 20; v++) {
					db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(v);
				}
				db.exec(
					'DROP TABLE peer_commitment_txids; ALTER TABLE channels ADD COLUMN state_json TEXT'
				);
			});
			expect(() => SqliteStorage.openFinalWallet(file, binding, {})).to.throw(
				'Invalid final wallet database format'
			);
			withRawDb(file, (db) => {
				const table = db
					.prepare(
						"SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'peer_commitment_txids'"
					)
					.get();
				expect(table).to.equal(undefined);
				const max = db
					.prepare('SELECT MAX(version) AS v FROM schema_version')
					.get() as { v: number };
				expect(max.v).to.equal(20);
			});
		} finally {
			live.close();
		}
	});

	it('rolls back atomically if a migration fails inside the exclusive transaction', async () => {
		const live = await existingNodes(s);
		try {
			live.upgrade(0);
			const { file, binding } = live.wallets[0];
			live.close();
			live.wallets[0].store.close();

			withRawDb(file, (db) => {
				db.exec(`
					DROP TABLE peer_commitment_txids;
					DELETE FROM schema_version WHERE version > 20;
					CREATE TRIGGER abort_v21 BEFORE INSERT ON schema_version
					WHEN NEW.version = 21
					BEGIN
						SELECT RAISE(ABORT, 'simulated migration failure');
					END;
				`);
			});

			expect(() => SqliteStorage.openFinalWallet(file, binding, {})).to.throw(
				'simulated migration failure'
			);

			// Exclusive transaction rolled back: table still absent, version still 20.
			withRawDb(file, (db) => {
				const table = db
					.prepare(
						"SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'peer_commitment_txids'"
					)
					.get();
				expect(table).to.equal(undefined);
				const max = db
					.prepare('SELECT MAX(version) AS v FROM schema_version')
					.get() as { v: number };
				expect(max.v).to.equal(20);
				db.exec('DROP TRIGGER abort_v21');
			});

			// Once the fault clears, startup migrates cleanly.
			const reopened = SqliteStorage.openFinalWallet(file, binding, {});
			try {
				expect(reopened.getSchemaVersion()).to.equal(
					SqliteStorage.CURRENT_SCHEMA_VERSION
				);
				expect(
					reopened.loadAllChannels().map((c) => c.channelId)
				).to.deep.equal([live.id]);
			} finally {
				reopened.close();
			}
		} finally {
			live.close();
		}
	});
});
