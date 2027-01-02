/**
 * The upgrade of an existing wallet to one that can hold assets, and the way
 * back, in its files: what stays, what is refused, and a program that dies at
 * any step of it. `final-wallet-upgrade-channels.test.ts` runs the nodes.
 */
import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import { expect } from 'chai';
import { generateMnemonic } from 'bip39';
import type { IChainMonitorState } from '../../src/lightning/chain/chain-monitor';
import { MonitorState } from '../../src/lightning/chain/types';
import type { IChannelState } from '../../src/lightning/channel/channel-state';
import { Feature, FeatureFlags } from '../../src/lightning/features/flags';
import type { IFinalWalletBinding } from '../../src/lightning/storage/final-wallet-format';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { finalWalletBinding } from '../../src/cli/final-wallet-init';
import { ordinaryChannelState } from './helpers/auxiliary-state-fixture';
import {
	plainTypePair,
	scratch,
	type Scratch
} from './helpers/channel-type-pairs';
import { conversionInit } from './helpers/conversion-managers';
import { existingNodes, openOrdinary } from './helpers/existing-wallet';
import { generateFinalGeneration } from './helpers/final-generation';
import { fixtureRecord } from './helpers/final-network';
import {
	change,
	copyWallet,
	NamedFiles,
	otherProgram,
	rowsOf,
	SIGNER
} from './helpers/wallet-files';

/** What only a wallet that can hold assets has in its database. */
const FINAL_TABLES = [
	'final_channel_update_log',
	'final_lifecycle_log',
	'final_opening_candidates',
	'final_wallet_format'
];

const monitorOf = (
	monitorState: MonitorState,
	blockHeight?: number
): IChainMonitorState => ({
	monitorState,
	commitmentBroadcast: blockHeight ? ({ blockHeight } as never) : null,
	trackedOutputs: [],
	currentBlockHeight: 120
});

/** Sealed like any value, and not with the key of a wallet. */
const DAMAGED = 'enc1:' + Buffer.alloc(40, 5).toString('base64');

describe('The upgrade of an existing wallet, in its files', function () {
	this.timeout(240_000);
	let kept: Scratch;
	let s: Scratch;
	/** An ordinary wallet that has lived: a channel, payments both ways, one of them held, labels. */
	let lived: { file: string; words: string; binding: IFinalWalletBinding };
	before(async (): Promise<void> => {
		conversionInit();
		kept = scratch('lived-wallet-');
		const live = await existingNodes(kept);
		for (const [from, sats] of [
			[0, 50_000],
			[1, 2_000]
		] as [0 | 1, number][]) {
			const paid = live.pay(from, sats);
			await live.pump();
			expect(paid.status()).to.equal('COMPLETED');
		}
		live.pay(1, 3_000, true);
		await live.pump();
		const { store, file, mnemonic, binding } = live.wallets[0];
		store.saveWalletData('transaction-labels', '{"aa":"rent"}');
		store.saveMetadata('a-setting', 'kept');
		store.saveChainMonitor(live.id, monitorOf(MonitorState.WATCHING));
		live.close();
		store.close();
		lived = { file, words: mnemonic, binding };
	});
	after((): void => kept.release());
	beforeEach((): void => {
		s = scratch('wallet-upgrade-');
	});
	afterEach((): void => s.release());

	/** The wallet that has lived, as files of its own. */
	const place = (): string =>
		copyWallet(lived.file, path.join(s.dir(), 'lightning.db'));
	const generation = (file: string, files?: NamedFiles): number | undefined =>
		SqliteStorage.walletGeneration(file, lived.binding.encryptionKey, files);
	const upgrade = (
		file: string,
		options?: Parameters<typeof SqliteStorage.upgradeToFinalWallet>[2]
	): { upgraded: boolean } =>
		SqliteStorage.upgradeToFinalWallet(file, lived.binding, options);
	const downgrade = (
		file: string,
		binding = lived.binding
	): { downgraded: boolean } =>
		SqliteStorage.downgradeFinalWallet(file, binding);
	/** The rows an ordinary wallet has too. */
	const ordinaryRows = (file: string): Record<string, string[]> => {
		const rows = rowsOf(file);
		for (const table of FINAL_TABLES) delete rows[table];
		return rows;
	};
	/** Without the two that SQLite keeps beside a database that a look at it opened. */
	const filesIn = (file: string): string[] =>
		fs
			.readdirSync(path.dirname(file))
			.filter((name) => !/-(wal|shm)$/.test(name))
			.sort();
	/** The code that `act` is refused with, and that neither the rows nor the files changed. */
	const refusal = (file: string, act: () => unknown): string => {
		const [rows, files] = [rowsOf(file), filesIn(file)];
		let code = 'not refused';
		try {
			act();
		} catch (error) {
			code = String((error as { code?: string }).code ?? error);
		}
		expect(rowsOf(file)).to.deep.equal(rows);
		expect(filesIn(file)).to.deep.equal(files);
		return code;
	};

	it('keeps every row and key index, and is done once', () => {
		const file = place();
		const before = rowsOf(file);
		for (const table of ['channels', 'payments', 'invoices', 'chain_monitors'])
			expect(before[table], table).to.have.length.greaterThan(0);
		expect(generation(file)).to.equal(0);
		expect(upgrade(file)).to.deep.equal({ upgraded: true });
		expect(generation(file)).to.equal(6);
		expect(filesIn(file)).to.deep.equal([
			'lightning.db',
			'lightning.db' + SIGNER
		]);
		expect(ordinaryRows(file)).to.deep.equal(before);
		const bytes = (): Buffer[] =>
			[file, file + SIGNER].map((each) => fs.readFileSync(each));
		const had = bytes();
		expect(upgrade(file)).to.deep.equal({ upgraded: false });
		expect(bytes()).to.deep.equal(had);

		const store = SqliteStorage.openFinalWallet(file, lived.binding, {});
		expect(store.signerAtStart).to.equal('kept');
		expect(store.loadAllChannels()).to.have.length(1);
		expect(store.loadWalletData('transaction-labels')).to.equal(
			'{"aa":"rent"}'
		);
		// Beyond every index that an ordinary channel was given.
		expect(store.allocateFinalChannelKeyIndex(1)).to.be.greaterThan(
			store.loadNextChannelIndex()
		);
		store.close();
	});

	it('makes the tables that came after the release that ran the wallet last', () => {
		const file = place();
		// This one came with 0.47.15. The start of a final wallet makes none.
		const db = new Database(file);
		db.exec('DROP TABLE peer_commitment_txids');
		db.close();
		expect(upgrade(file)).to.deep.equal({ upgraded: true });
		SqliteStorage.openFinalWallet(file, lived.binding, {}).close();
		expect(rowsOf(file).peer_commitment_txids).to.deep.equal([]);
	});

	it('goes back to the ordinary wallet, and forward again', () => {
		const file = place();
		const before = rowsOf(file);
		const indexes: number[] = [];
		for (let n = 0; n < 3; n++) {
			expect(upgrade(file)).to.deep.equal({ upgraded: true });
			const store = SqliteStorage.openFinalWallet(file, lived.binding, {});
			indexes.push(store.allocateFinalChannelKeyIndex(1));
			store.close();
			expect(downgrade(file)).to.deep.equal({ downgraded: true });
			expect(generation(file)).to.equal(0);
			expect(filesIn(file)).to.deep.equal(['lightning.db']);
			const after = rowsOf(file);
			expect(Object.keys(after).sort()).to.deep.equal(
				Object.keys(before).sort()
			);
			for (const table of Object.keys(before))
				if (table !== 'metadata')
					expect(after[table], table).to.deep.equal(before[table]);
			// The mark of the key indexes that are used has moved on, and nothing else.
			const others = (rows: string[]): string[] =>
				rows.filter((row) => !row.includes('"channel_key_index_allocated"'));
			expect(others(after.metadata)).to.deep.equal(others(before.metadata));
			expect(after.metadata).to.have.length(before.metadata.length);
			expect(downgrade(file)).to.deep.equal({ downgraded: false });
		}
		expect(indexes[1]).to.be.greaterThan(indexes[0]);
		expect(indexes[2]).to.be.greaterThan(indexes[1]);
		const store = openOrdinary(file, lived.binding.encryptionKey);
		expect(store.loadAllChannels()).to.have.length(1);
		store.close();
	});

	it('makes an ordinary wallet of one that was made for assets', () => {
		const file = path.join(s.dir(), 'lightning.db');
		const { binding } = generateFinalGeneration(6);
		const made = SqliteStorage.createFinalWallet(file, binding);
		made.saveMetadata('a-setting', 'kept');
		made.close();
		expect(SqliteStorage.upgradeToFinalWallet(file, binding)).to.deep.equal({
			upgraded: false
		});
		expect(downgrade(file, binding)).to.deep.equal({ downgraded: true });
		expect(filesIn(file)).to.deep.equal(['lightning.db']);
		expect(
			SqliteStorage.walletGeneration(file, binding.encryptionKey)
		).to.equal(0);
		const store = openOrdinary(file, binding.encryptionKey);
		expect(store.loadMetadata('a-setting')).to.equal('kept');
		const other = openOrdinary(place(), lived.binding.encryptionKey);
		const [channel] = other.loadAllChannels();
		other.close();
		store.saveChannel(channel.channelId, channel.state, channel.peerPubkey);
		expect(store.loadAllChannels()).to.deep.equal([channel]);
		store.close();
		expect(SqliteStorage.upgradeToFinalWallet(file, binding)).to.deep.equal({
			upgraded: true
		});
	});

	it('takes no row of a final channel back', () => {
		const file = place();
		upgrade(file);
		const store = SqliteStorage.openFinalWallet(file, lived.binding);
		const metadata = (): string[] =>
			rowsOf(file).metadata.filter((row) => row.includes('final-'));
		for (const key of ['final-close/', 'final-assets/', 'final-unproven/'])
			store.saveMetadata(key + 'ab'.repeat(32), '{}');
		store.close();
		expect(metadata()).to.have.length(3);
		expect(downgrade(file)).to.deep.equal({ downgraded: true });
		expect(metadata()).to.deep.equal([]);
	});

	it('takes a signer away that an earlier way back left', () => {
		const file = place();
		fs.writeFileSync(file + SIGNER, 'left behind');
		expect(downgrade(file)).to.deep.equal({ downgraded: false });
		expect(filesIn(file)).to.deep.equal(['lightning.db']);
		fs.writeFileSync(file + SIGNER, 'left behind');
		expect(upgrade(file)).to.deep.equal({ upgraded: true });
		SqliteStorage.openFinalWallet(file, lived.binding, {}).close();
	});

	describe('refuses, and changes nothing:', () => {
		it('no wallet there', () => {
			const file = path.join(s.dir(), 'lightning.db');
			for (const act of [upgrade, downgrade])
				expect(() => act(file))
					.to.throw()
					.with.property('code', 'NO_WALLET');
			expect(filesIn(file)).to.deep.equal([]);
			expect(generation(file)).to.equal(undefined);
		});

		it('a wallet that is open, here or in another program', () => {
			const file = place();
			const both = (open: () => SqliteStorage): void => {
				const rows = rowsOf(file);
				const store = open();
				for (const act of [upgrade, downgrade])
					expect(() => act(file))
						.to.throw()
						.with.property('code', 'WALLET_IN_USE');
				for (const action of ['upgrade', 'downgrade'] as const)
					expect(otherProgram(action, file, lived.words).said).to.equal(
						'WALLET_IN_USE'
					);
				store.close();
				expect(rowsOf(file)).to.deep.equal(rows);
			};
			both(() => openOrdinary(file, lived.binding.encryptionKey));
			expect(upgrade(file)).to.deep.equal({ upgraded: true });
			both(() => SqliteStorage.openFinalWallet(file, lived.binding, {}));
		});

		for (const [what, sql] of [
			['a channel', 'UPDATE channels SET state_json = ?'],
			['a monitor', 'UPDATE chain_monitors SET state_json = ?'],
			['a preimage', 'UPDATE preimages SET preimage = ?'],
			['a setting', "UPDATE metadata SET value = ? WHERE key = 'a-setting'"],
			['the on-chain wallet', 'UPDATE wallet_data SET value = ?']
		])
			it(`data that does not read: ${what}`, () => {
				const file = place();
				change(file, sql, DAMAGED);
				expect(refusal(file, () => upgrade(file))).to.equal(
					'WALLET_ROW_UNREADABLE'
				);
			});

		it('the words of another wallet', () => {
			const file = place();
			const other = finalWalletBinding(generateMnemonic(), 6, fixtureRecord());
			expect(
				refusal(file, () => SqliteStorage.upgradeToFinalWallet(file, other))
			).to.equal('WALLET_ROW_UNREADABLE');
		});

		it('what the caller finds', () => {
			const file = place();
			const check = (wallet: SqliteStorage): void => {
				expect(wallet.loadAllChannels()).to.have.length(1);
				throw Object.assign(new Error('not now'), { code: 'NOT_NOW' });
			};
			expect(refusal(file, () => upgrade(file, { check }))).to.equal('NOT_NOW');
		});

		it('an open final channel, for the way back', () => {
			const pair = plainTypePair(s);
			for (const store of pair.stores) store.close();
			const [file] = pair.files;
			const { binding } = pair.sides[0];
			expect(() => downgrade(file, binding))
				.to.throw(pair.id)
				.with.deep.include({
					code: 'FINAL_CHANNEL_OPEN',
					channelIds: [pair.id]
				});
			const store = SqliteStorage.openFinalWallet(file, binding, {});
			expect(store.signerAtStart).to.equal('kept');
			expect(store.loadFinalUpdateStatus(pair.id)).to.not.equal(null);
			store.close();
		});
	});

	describe('with an asset channel of the older kind', () => {
		const ID = '5a'.repeat(32);
		/** One beside the ordinary channel, and what its monitor says of its close. */
		const withOlder = (
			monitor?: MonitorState,
			blockHeight?: number
		): string => {
			const file = place();
			const store = openOrdinary(file, lived.binding.encryptionKey);
			const [{ peerPubkey }] = store.loadAllChannels();
			const overlay = FeatureFlags.empty();
			overlay.setCompulsory(Feature.OPTION_TAPROOT_OVERLAY);
			store.saveChannel(
				ID,
				{
					...ordinaryChannelState('taproot'),
					channelId: Buffer.from(ID, 'hex'),
					channelType: overlay.toBuffer(),
					fundingTaprootMerkleRoot: Buffer.alloc(32, 7),
					htlcs: new Map(),
					auxiliaryState: {
						channelData: Buffer.of(1),
						localBalance: 40n,
						remoteBalance: 2n,
						localCommitments: new Map(),
						remoteCommitments: new Map()
					} as IChannelState['auxiliaryState']
				},
				peerPubkey
			);
			if (monitor !== undefined)
				store.saveChainMonitor(ID, monitorOf(monitor, blockHeight));
			store.close();
			return file;
		};
		for (const [what, monitor, height] of [
			['open', undefined, undefined],
			['watched', MonitorState.WATCHING, undefined],
			['whose close waits for its claims', MonitorState.RESOLVING, 120],
			['whose close is not in a block', MonitorState.FULLY_RESOLVED, undefined]
		] as [string, MonitorState?, number?][])
			it(`refuses one ${what}`, () => {
				const file = withOlder(monitor, height);
				let ids: unknown;
				expect(
					refusal(file, () => {
						try {
							upgrade(file);
						} catch (error) {
							ids = (error as { channelIds?: string[] }).channelIds;
							throw error;
						}
					})
				).to.equal('OLD_ASSET_CHANNEL');
				expect(ids).to.deep.equal([ID]);
			});

		it('refuses one whose row does not read', () => {
			const file = withOlder();
			const store = openOrdinary(file, lived.binding.encryptionKey);
			const { db, _dec, _enc } = store as unknown as {
				db: { prepare(sql: string): { get(id: string): { v: string } } };
				_dec(v: string): string;
				_enc(v: string): string;
			};
			const row = db
				.prepare('SELECT state_json AS v FROM channels WHERE channel_id = ?')
				.get(ID).v;
			const broken = _enc.call(
				store,
				JSON.stringify({
					...JSON.parse(_dec.call(store, row)),
					channel: { htlcs: 5 }
				})
			);
			store.close();
			change(
				file,
				'UPDATE channels SET state_json = ? WHERE channel_id = ?',
				broken,
				ID
			);
			expect(refusal(file, () => upgrade(file))).to.equal('OLD_ASSET_CHANNEL');
		});

		it('lets one go whose close is settled for good', () => {
			const file = withOlder(MonitorState.FULLY_RESOLVED, 120);
			const before = rowsOf(file);
			expect(upgrade(file)).to.deep.equal({ upgraded: true });
			const after = ordinaryRows(file);
			for (const table of ['payments', 'invoices', 'metadata', 'wallet_data'])
				expect(after[table], table).to.deep.equal(before[table]);
			const store = SqliteStorage.openFinalWallet(file, lived.binding, {});
			expect(
				store.loadAllChannels().map(({ channelId }) => channelId)
			).to.not.include(ID);
			expect(store.loadAllChannels()).to.have.length(1);
			store.close();
		});
	});

	describe('whenever the program dies', () => {
		/** Let it die before each step of `action`, and after each look at what it left. */
		const everyStep = (
			action: 'upgrade' | 'downgrade',
			start: () => string,
			look: (file: string, where: string) => void
		): string[] => {
			const whole = otherProgram(action, start(), lived.words);
			const { steps } = JSON.parse(whole.said) as { steps: string[] };
			for (const [n, name] of steps.entries()) {
				const file = start();
				const died = otherProgram(action, file, lived.words, n);
				expect(died, `step ${n}, ${name}`).to.deep.equal({
					said: name,
					signal: 'SIGKILL'
				});
				look(file, `before step ${n}, ${name}`);
			}
			return steps;
		};

		it('is the one wallet or the other, and the upgrade goes through', () => {
			const before = rowsOf(lived.file);
			const kinds: (number | undefined)[] = [];
			const steps = everyStep('upgrade', place, (file, where) => {
				const now = generation(file);
				kinds.push(now);
				expect(ordinaryRows(file), where).to.deep.equal(before);
				// It starts as what it is.
				if (now === 0) openOrdinary(file, lived.binding.encryptionKey).close();
				else SqliteStorage.openFinalWallet(file, lived.binding, {}).close();
				expect(upgrade(file), where).to.deep.equal({ upgraded: now === 0 });
				const store = SqliteStorage.openFinalWallet(file, lived.binding, {});
				expect(store.signerAtStart, where).to.equal('kept');
				expect(store.loadAllChannels(), where).to.have.length(1);
				store.close();
			});
			expect(steps).to.include.members([
				'before the format',
				'after the format',
				'create signer',
				'sync signer',
				'the checkpoint'
			]);
			// Final from the commit on, which is right before the checkpoint.
			const checkpoint = steps.indexOf('the checkpoint');
			expect(kinds.indexOf(6)).to.equal(checkpoint);
			expect(new Set(kinds.slice(0, checkpoint))).to.deep.equal(new Set([0]));
			expect(new Set(kinds.slice(checkpoint))).to.deep.equal(new Set([6]));
		});

		it('is the one wallet or the other, and the way back goes through', () => {
			const before = rowsOf(lived.file);
			const upgraded = (): string => {
				const file = place();
				upgrade(file);
				return file;
			};
			const kinds: (number | undefined)[] = [];
			const steps = everyStep('downgrade', upgraded, (file, where) => {
				const now = generation(file);
				kinds.push(now);
				expect(ordinaryRows(file), where).to.deep.equal(before);
				if (now === 0) openOrdinary(file, lived.binding.encryptionKey).close();
				else SqliteStorage.openFinalWallet(file, lived.binding, {}).close();
				expect(downgrade(file), where).to.deep.equal({ downgraded: now === 6 });
				expect(filesIn(file), where).to.deep.equal(['lightning.db']);
				expect(rowsOf(file), where).to.deep.equal(before);
			});
			const checkpoint = steps.indexOf('the checkpoint');
			expect(kinds.indexOf(0)).to.equal(checkpoint);
			expect(steps.slice(-1)).to.deep.equal(['remove signer']);
		});
	});

	it('lets no other program in between', () => {
		const file = place();
		const said: string[] = [];
		const files = new NamedFiles();
		const ask = (): void => {
			said.push(otherProgram('write', file, lived.words).said);
		};
		const { settle, sync } = files;
		files.settle = function (each): void {
			settle.call(this, each);
			ask();
		};
		files.sync = function (each): void {
			sync.call(this, each);
			ask();
		};
		// Also between the look at the wallet and its transaction.
		expect(upgrade(file, { files, check: ask })).to.deep.equal({
			upgraded: true
		});
		expect(said).to.have.length.greaterThan(3);
		expect(new Set(said)).to.deep.equal(new Set(['SQLITE_BUSY']));

		// The same with Node's calls, asked from the last step before the commit.
		const other = place();
		const { nodeWalletFiles } =
			require('../../src/lightning/storage/final-wallet-files') as typeof import('../../src/lightning/storage/final-wallet-files');
		const asked: string[] = [];
		expect(
			upgrade(other, {
				files: {
					...nodeWalletFiles,
					sync(each): void {
						nodeWalletFiles.sync(each);
						asked.push(otherProgram('write', other, lived.words).said);
					}
				}
			})
		).to.deep.equal({ upgraded: true });
		expect(asked).to.deep.equal(['SQLITE_BUSY']);
		expect(otherProgram('write', other, lived.words).said).to.equal('done');
	});

	it('asks nothing of a device but what its files say of themselves', () => {
		const file = place();
		const device = new NamedFiles();
		expect(upgrade(file, { files: device })).to.deep.equal({ upgraded: true });
		const start = (at: string, files: NamedFiles): string => {
			const store = SqliteStorage.openFinalWallet(at, lived.binding, { files });
			const found = store.signerAtStart;
			expect(store.allocateFinalChannelKeyIndex(1)).to.be.greaterThan(2);
			store.close();
			return found;
		};
		expect(start(file, device)).to.equal('kept');
		// An app update: the same device and files, under another path.
		const moved = path.join(s.dir(), 'another', 'lightning.db');
		fs.mkdirSync(path.dirname(moved));
		for (const suffix of ['', SIGNER])
			fs.renameSync(file + suffix, moved + suffix);
		const updated = device.another(true);
		expect(start(moved, updated)).to.equal('kept');
		// The same files on another device, which has no ID for them yet.
		const elsewhere = device.another(false);
		expect(start(moved, elsewhere)).to.equal('bound');
		expect(start(moved, elsewhere)).to.equal('kept');
		expect(
			SqliteStorage.downgradeFinalWallet(moved, lived.binding, elsewhere)
		).to.deep.equal({ downgraded: true });
		expect(filesIn(moved)).to.deep.equal(['lightning.db']);
	});
});
