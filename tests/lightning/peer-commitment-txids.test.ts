/**
 * The list of the peer's commitments that a store keeps for an ordinary
 * channel, by txid (storage/peer-commitment-txids.ts): each one is there
 * before the peer can send it, and it goes with the channel's row.
 */
import { mkdtempSync, rmSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { expect } from 'chai';
import type Database from 'better-sqlite3';
import { Transaction } from 'bitcoinjs-lib';
import { LightningNode } from '../../src/lightning/node/lightning-node';
import { PEER_COMMITMENT_TXIDS_KEPT } from '../../src/lightning/storage/peer-commitment-txids';
import { MemoryStorage } from '../../src/lightning/storage/memory-storage';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import {
	ordinaryWorld,
	type OrdinaryKind,
	type OrdinaryWorld
} from './helpers/unread-ordinary';

const KINDS: OrdinaryKind[] = ['static_remotekey', 'anchors', 'taproot'];
const FUNDING = 'ab'.repeat(32);

describe("the list of the peer's commitments in the store", function () {
	this.timeout(60_000);
	let world: OrdinaryWorld | undefined;
	afterEach(() => {
		world?.stop();
		world = undefined;
	});

	for (const kind of KINDS)
		it(`${kind}: has each one before the message with its signature leaves`, async () => {
			const w = (world = await ordinaryWorld(kind, 0));
			// The first one, from before the funding was sent.
			expect(w.listed).to.deep.equal([w.states[0].getId()]);
			let list = w.listed;
			let messages = 0;
			const missing: string[] = [];
			// The peer has heard the message before this one, and no other.
			w.beforeMessage = (): void => {
				const held = w.peerCommitment().getId();
				if (!list.includes(held)) missing.push(held);
				list = w.listed;
				messages++;
			};
			for (let n = 0; n < 6; n++) w.pay(n, n % 2 === 0);
			w.beforeMessage();
			expect(missing).to.be.empty;
			expect(messages).to.be.above(12);
			expect(w.listed).to.deep.equal([
				...new Set(w.states.map((state) => state.getId()))
			]);
		});

	it('has only the newest ones in a store that a restore wrote, and an old one is found without it', async () => {
		const w = (world = await ordinaryWorld('static_remotekey', 4));
		const before = w.listed;
		await w.restore();
		const [newest] = w.listed.slice(-1);
		expect(before).to.include.members(w.listed);
		expect(newest).to.equal(before[before.length - 1]);
		expect(w.listed.length).to.be.within(1, 2);
		expect(w.listed).to.not.include(w.states[2].getId());

		// By what all states pay.
		w.silence(w.script);
		await w.minute();
		await w.block(w.states[2]);
		expect(w.close).to.include({
			type: 'THEIR_REVOKED_COMMITMENT',
			txid: w.states[2].getId()
		});
		expect(w.errors).to.be.empty;
	});

	it('says so where the store cannot drop the one of an old funding, and goes on', () => {
		const said: { code: string; message: string }[] = [];
		const { prototype } = LightningNode as unknown as {
			prototype: Record<string, (...args: unknown[]) => unknown>;
		};
		const node = {
			channelManager: {
				getChannel: () => ({ retirePreSpliceSpendWatch: () => true })
			},
			storage: {
				deletePeerCommitmentTxids: (): void => {
					throw new Error('the disk is full');
				}
			},
			persistChannel: (): void => undefined,
			safeStorage: prototype.safeStorage,
			emit: (_name: string, error: (typeof said)[number]) => said.push(error)
		};
		prototype.retirePreSpliceSpendWatch.call(
			node,
			Buffer.alloc(32),
			FUNDING,
			1
		);
		expect(said.map(({ message }) => message)).to.deep.equal([
			'delete_peer_commitment_txids: the disk is full'
		]);
	});

	describe('its chunks', () => {
		const commitment = (n: number): Transaction => {
			const tx = new Transaction();
			tx.addInput(Buffer.from(FUNDING, 'hex').reverse(), 1);
			tx.addOutput(Buffer.alloc(22, 1), n);
			return tx;
		};
		const txidOf = (n: number): string => commitment(n).getId();
		let store: SqliteStorage | MemoryStorage;
		let state: ReturnType<SqliteStorage['loadChannel']>;
		beforeEach(async () => {
			world = await ordinaryWorld('static_remotekey', 0);
			state = world.store.loadChannel(world.id.toString('hex'));
		});
		afterEach(() => store.close());

		/** Saves the channel with these commitments of the peer. */
		const save = (...numbers: number[]): void => {
			state!.state.watchtowerRemoteCommitmentTxs = new Map([
				['point', numbers.map((n) => commitment(n).toBuffer())]
			]);
			store.saveChannel('c', state!.state, state!.peerPubkey);
		};
		const listed = (): string[] =>
			store
				.loadPeerCommitmentTxids('c', `${FUNDING}:1`)
				.toString('hex')
				.match(/.{64}/g) ?? [];
		const sqlite = (): Database.Database => {
			const own = new SqliteStorage(':memory:');
			own.open();
			store = own;
			return (own as unknown as { db: Database.Database }).db;
		};
		const chunks = (db: Database.Database): [number, number][] =>
			(
				db
					.prepare(
						'SELECT chunk, length(txids) / 32 AS size ' +
							'FROM peer_commitment_txids ORDER BY chunk'
					)
					.all() as { chunk: number; size: number }[]
			).map(({ chunk, size }) => [chunk, size]);

		it('take 120 each, in the order of the states', () => {
			const db = sqlite();
			for (let n = 1; n <= 119; n++) save(n);
			// The last of one chunk and the first of the next in one save.
			save(119, 120, 121);
			expect(chunks(db)).to.deep.equal([
				[0, 120],
				[1, 1]
			]);
			// The row still has those before, also the one that ends the first chunk.
			save(120, 121, 122);
			save(122);
			expect(chunks(db)).to.deep.equal([
				[0, 120],
				[1, 2]
			]);
			expect(listed()).to.deep.equal(
				Array.from({ length: 122 }, (_each, i) => txidOf(i + 1))
			);
		});

		it('are not written where the row has nothing new', () => {
			const db = sqlite();
			save(1, 2);
			db.exec(
				'CREATE TRIGGER written BEFORE INSERT ON peer_commitment_txids ' +
					"BEGIN SELECT RAISE(ABORT, 'written'); END"
			);
			save(1, 2);
			save(2);
			expect(() => save(3)).to.throw('written');
			// The row and its list are one write.
			db.exec('DROP TRIGGER written');
			expect(listed()).to.deep.equal([txidOf(1), txidOf(2)]);
			const { state: kept } = store.loadChannel('c')!;
			expect(kept.watchtowerRemoteCommitmentTxs!.get('point')).to.deep.equal([
				commitment(2).toBuffer()
			]);
		});

		it('are 2,500 at most, the oldest goes', () => {
			expect(PEER_COMMITMENT_TXIDS_KEPT).to.equal(300_000);
			const db = sqlite();
			save(1);
			const insert = db.prepare(
				'INSERT OR REPLACE INTO peer_commitment_txids VALUES (?, ?, ?, ?)'
			);
			db.transaction(() => {
				for (let chunk = 0; chunk < 2500; chunk++)
					insert.run('c', `${FUNDING}:1`, chunk, Buffer.alloc(120 * 32, 1));
			})();
			insert.run('c', 'another', 0, Buffer.alloc(32, 2));
			save(2);
			const list = listed();
			expect(list).to.have.length(300_000 - 119);
			expect(list[list.length - 1]).to.equal(txidOf(2));
			expect(store.loadPeerCommitmentTxids('c', 'another')).to.have.length(32);
			expect(chunks(db).filter(([chunk]) => chunk === 0)).to.have.length(1);
		});

		it('are kept to the same number in memory', () => {
			store = new MemoryStorage();
			save(1);
			const table = (
				store as unknown as {
					peerCommitmentTxids: {
						entries(): Iterable<[string, Buffer]>;
						put(key: string, value: Buffer): void;
					};
				}
			).peerCommitmentTxids;
			const [[key]] = [...table.entries()];
			table.put(key, Buffer.alloc(300_000 * 32, 1));
			save(2);
			const list = listed();
			expect(list).to.have.length(300_000);
			expect(list[list.length - 1]).to.equal(txidOf(2));
		});

		it('cost each save one page more', () => {
			const folder = mkdtempSync(join(tmpdir(), 'peer-txids-'));
			try {
				const own = new SqliteStorage(join(folder, 'store.db'));
				own.open();
				store = own;
				const { db } = own as unknown as { db: Database.Database };
				for (let n = 0; n < 150; n++) save(n);
				/** What a save writes, in pages. */
				const written = (n: number): number => {
					db.pragma('wal_checkpoint(TRUNCATE)');
					save(n);
					const size = statSync(join(folder, 'store.db-wal')).size - 32;
					return (
						size / (24 + (db.pragma('page_size', { simple: true }) as number))
					);
				};
				for (let n = 150; n < 180; n++)
					expect(written(n) - written(n), String(n)).to.equal(1);
			} finally {
				store.close();
				rmSync(folder, { recursive: true });
			}
		});

		it('do not stop the save of a row with bytes that are no transaction', () => {
			sqlite();
			save(1);
			state!.state.watchtowerRemoteCommitmentTxs = new Map([
				['point', [Buffer.from('no transaction'), commitment(2).toBuffer()]]
			]);
			store.saveChannel('c', state!.state, state!.peerPubkey);
			expect(listed()).to.deep.equal([txidOf(1), txidOf(2)]);
		});
	});
});
