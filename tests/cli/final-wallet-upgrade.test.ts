/**
 * An existing wallet that becomes one that can hold assets, by its two ways:
 * the option `upgradeWallet` of an embedded node, and `beignet wallet upgrade`
 * for a daemon that is stopped. What it does to the files, and that no moment
 * of it can lose the wallet, is in tests/lightning/final-wallet-upgrade.test.ts.
 *
 * No case starts a node off regtest: there `init` is replaced, and nothing is
 * opened or dialled.
 */
import { expect } from 'chai';
import { spawn, spawnSync } from 'child_process';
import { once } from 'events';
import fs from 'fs';
import net from 'net';
import path from 'path';
import { generateMnemonic, mnemonicToSeedSync } from 'bip39';
import { BeignetNode } from '../../src/cli/beignet-node';
import { daemonOptions } from '../../src/cli/daemon-options';
import { finalWalletBinding } from '../../src/cli/final-wallet-init';
import {
	acquireInstanceLock,
	releaseInstanceLock
} from '../../src/cli/instance-lock';
import {
	downgradeStoppedWallet,
	upgradeStoppedWallet
} from '../../src/cli/wallet-upgrade';
import { noopLogger } from '../../src/logger';
import { deriveStorageKey } from '../../src/lightning/storage/encryption';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { scratch, type Scratch } from '../lightning/helpers/channel-type-pairs';
import { conversionInit } from '../lightning/helpers/conversion-managers';
import {
	existingNodes,
	openOrdinary
} from '../lightning/helpers/existing-wallet';
import { fixtureRecord } from '../lightning/helpers/final-network';
import { copyWallet } from '../lightning/helpers/wallet-files';
import { assertDistCliFresh, DIST_CLI } from './helpers/dist-cli';

type Options = NonNullable<Parameters<typeof BeignetNode.create>[0]>;
type Refusal = { code: string; message: string; details?: unknown };

const offline = {
	electrumHost: '127.0.0.1',
	electrumPort: 65529,
	electrumTls: false,
	autoBootstrap: false,
	autoReconnect: false
};
const UPGRADED = 'This wallet can hold assets from now on';
const BOUND =
	'This wallet was moved or restored from a copy, and is bound to its new place';
const MADE =
	'The signer file of this wallet was missing or not its own. No channel needed it, and it was made anew';
const SAID = [UPGRADED, BOUND, MADE];

const keyOf = (mnemonic: string): Buffer =>
	deriveStorageKey(mnemonicToSeedSync(mnemonic));
/** 6 of a wallet that can hold assets, 0 of an ordinary one. */
const generation = (file: string, mnemonic: string): number | undefined =>
	SqliteStorage.walletGeneration(file, keyOf(mnemonic));
/** Every file of a folder, by its bytes, but for what SQLite makes to read one. */
const files = (dir: string): string[] =>
	fs
		.readdirSync(dir)
		.filter((name) => !name.endsWith('-shm'))
		.map(
			(name) =>
				`${name} ${fs.readFileSync(path.join(dir, name)).toString('base64')}`
		)
		.filter((file) => !file.endsWith('-wal '));

describe('An existing wallet that becomes one that can hold assets', function () {
	this.timeout(150_000);
	let s: Scratch;
	let dataDir: string;
	let mnemonic: string;
	let file: string;
	before((): void => {
		conversionInit();
		assertDistCliFresh();
	});
	beforeEach((): void => {
		s = scratch('wallet-upgrade-cli-');
		dataDir = path.join(s.dir(), 'wallet');
		mnemonic = generateMnemonic();
		file = path.join(dataDir, 'regtest.db');
	});
	afterEach((): void => s.release());

	/** An ordinary wallet on the disk, with a row that only its words read. */
	const ordinary = (name = 'regtest'): void => {
		fs.mkdirSync(dataDir, { recursive: true });
		const store = openOrdinary(
			path.join(dataDir, `${name}.db`),
			keyOf(mnemonic)
		);
		store.saveMetadata('a-setting', 'kept');
		store.close();
	};
	const refusalOf = async (
		making: Promise<BeignetNode> | (() => unknown)
	): Promise<Refusal> => {
		try {
			if (typeof making === 'function') making();
			else await (await making).destroy();
		} catch (error) {
			return error as Refusal;
		}
		throw new Error('not refused');
	};

	describe('through create()', () => {
		/** What the last started node said of its wallet. */
		let said: string[];
		const start = (options: Partial<Options> = {}): Promise<BeignetNode> => {
			said = [];
			const hear = (text: string): void => {
				if (SAID.includes(text)) said.push(text);
			};
			return BeignetNode.create({
				...offline,
				network: 'regtest',
				dataDir,
				mnemonic,
				logLevel: 'info',
				logger: { ...noopLogger, info: hear, warn: hear },
				...options
			});
		};
		const BOTH = { finalTaprootWallet: true, assetConversion: true };

		it('is upgraded once, and starts from then on as what its database says', async () => {
			const ids = new Set<string>();
			const run = async (
				options?: Partial<Options>
			): Promise<[string[], number | undefined]> => {
				const node = await start(options);
				ids.add(node.getInfo().nodeId);
				await node.destroy();
				return [said, generation(file, mnemonic)];
			};
			expect(await run()).to.deep.equal([[], 0]);
			// The options for a new wallet change nothing of one that is there.
			expect(await run(BOTH)).to.deep.equal([[], 0]);
			expect(await run({ upgradeWallet: false })).to.deep.equal([[], 0]);
			expect(await run({ upgradeWallet: true })).to.deep.equal([[UPGRADED], 6]);
			expect(await run({ upgradeWallet: true })).to.deep.equal([[], 6]);
			for (const options of [{}, { finalTaprootWallet: false }, BOTH])
				expect(await run(options)).to.deep.equal([[], 6]);
			const wallet = { mnemonic, dataDir, network: 'regtest' };
			expect(downgradeStoppedWallet(wallet)).to.deep.equal({
				downgraded: true
			});
			expect(await run(BOTH)).to.deep.equal([[], 0]);
			expect(upgradeStoppedWallet(wallet)).to.deep.equal({ upgraded: true });
			expect(await run()).to.deep.equal([[], 6]);
			expect(ids.size, 'node IDs').to.equal(1);
		});

		it('is made where there is none yet', async () => {
			const node = await start({ upgradeWallet: true });
			expect(said).to.deep.equal([UPGRADED]);
			await node.destroy();
			expect(generation(file, mnemonic)).to.equal(6);
			await (await start()).destroy();
			expect(said).to.deep.equal([]);
		});

		it('says why it is refused, and has changed nothing', async () => {
			ordinary();
			const before = files(dataDir);
			for (const [code, options] of [
				['RECOVERY_MODE_ON', { recoveryMode: 'peer-storage' }],
				[
					'RECOVERY_MODE_ON',
					{ recoveryMode: 'peer-storage', recoveryAutoApply: true }
				],
				['GUARDIANS_ON', { recoveryMode: 'quorum' }],
				['GUARDIANS_ON', { recoveryGuardians: ['http://127.0.0.1:1/'] }],
				['INVALID_PARAMS', { mnemonic: undefined }],
				['INVALID_PARAMS', { storageEncryption: false }],
				['INVALID_PARAMS', { finalTaprootWallet: true, assetSplice: true }],
				['INVALID_PARAMS', { upgradeWallet: 'yes' }],
				['INVALID_PARAMS', { onlyCopy: 1 }]
			] as [string, object][]) {
				const refusal = await refusalOf(
					start({ upgradeWallet: true, ...options })
				);
				expect(refusal.code, JSON.stringify(options)).to.equal(code);
				expect(files(dataDir), JSON.stringify(options)).to.deep.equal(before);
			}
			for (const marker of [
				'regtest.capsule-restore.json',
				'regtest.db.restored'
			]) {
				fs.writeFileSync(path.join(dataDir, marker), '{}');
				expect((await refusalOf(start({ upgradeWallet: true }))).code).to.equal(
					'RESTORE_PENDING'
				);
				expect(generation(file, mnemonic)).to.equal(0);
				fs.rmSync(path.join(dataDir, marker));
			}
			// Its state was promised to guardians once, whatever the options say now.
			const store = openOrdinary(file, keyOf(mnemonic));
			store.setRecoveryMeta('journal_durability_floor', 'quorum');
			store.close();
			expect((await refusalOf(start({ upgradeWallet: true }))).code).to.equal(
				'GUARDIANS_ON'
			);
			expect(generation(file, mnemonic)).to.equal(0);
			const again = openOrdinary(file, keyOf(mnemonic));
			again.deleteRecoveryMeta('journal_durability_floor');
			again.close();
			await (await start({ upgradeWallet: true })).destroy();
			// One that can hold assets does not start with these either.
			for (const [code, options] of [
				['RECOVERY_MODE_ON', { recoveryMode: 'peer-storage' }],
				['GUARDIANS_ON', { recoveryMode: 'async-remote' }]
			] as [string, object][])
				expect((await refusalOf(start(options))).code).to.equal(code);
		});

		it('needs no further word on mainnet, where a new one is made only with one', async () => {
			const proto = BeignetNode.prototype as unknown as {
				init(options: Options): Promise<void>;
			};
			const { init } = proto;
			const started: Options[] = [];
			proto.init = async (options): Promise<void> => void started.push(options);
			try {
				ordinary('mainnet');
				const db = path.join(dataDir, 'mainnet.db');
				await start({ network: 'mainnet', upgradeWallet: true });
				expect(
					upgradeStoppedWallet({ mnemonic, dataDir, network: 'mainnet' })
				).to.deep.equal({ upgraded: true });
				expect(generation(db, mnemonic)).to.equal(6);
				await start({ network: 'mainnet' });
				expect(
					started.map((o) => [o.finalTaprootWallet, o.assetConversion])
				).to.deep.equal([
					[true, true],
					[true, true]
				]);
				const { code, message } = await refusalOf(
					start({ ...BOTH, network: 'mainnet', mnemonic: undefined })
				);
				expect(code).to.equal('INVALID_PARAMS');
				expect(message).to.contain('acceptDeviceBoundChannels');
			} finally {
				proto.init = init;
			}
		});

		it('starts from a copy by itself, and with a final channel on one word', async () => {
			await (await start({ upgradeWallet: true })).destroy();
			const from = file;
			const place = (source: string): void => {
				dataDir = path.join(s.dir(), 'moved');
				file = copyWallet(source, path.join(dataDir, 'regtest.db'));
			};
			place(from);
			for (const line of [[BOUND], []]) {
				await (await start()).destroy();
				expect(said).to.deep.equal(line);
			}
			fs.rmSync(file + '.opening-signer');
			for (const line of [[MADE], []]) {
				await (await start()).destroy();
				expect(said).to.deep.equal(line);
			}

			const live = await existingNodes(s);
			live.upgrade(0);
			live.upgrade(1);
			await live.meet();
			const id = await live.openFinal(600_000);
			live.close();
			const [wallet] = live.wallets;
			wallet.store.close();
			mnemonic = wallet.mnemonic;
			place(wallet.file);
			const { code, details } = await refusalOf(start());
			expect([code, details]).to.deep.equal([
				'WALLET_MOVED',
				{ channelIds: [id] }
			]);
			const node = await start({ onlyCopy: true });
			try {
				expect(said).to.deep.equal([BOUND]);
				const rows = Object.fromEntries(
					node
						.listChannels()
						.map((c) => [c.channelId, [c.kind, c.restoreRecencyUnproven]])
				);
				expect(rows).to.deep.equal({
					[live.id]: ['ordinary', undefined],
					[id]: ['final', true]
				});
				const refusal = await refusalOf(() => node.forceCloseChannel(id));
				expect(refusal.code).to.equal('INVALID_PARAMS');
				expect(refusal.message).to.match(
					/^This wallet was moved or restored from a copy, .* Connect to the peer and close then\./
				);
				// The person's word is for a close that goes out.
				const { node: engine } = node as unknown as {
					node: { forceCloseChannel?: () => { ok: boolean } };
				};
				const waits = (): boolean | undefined =>
					node.listChannels().find((c) => c.channelId === id)!
						.restoreRecencyUnproven;
				engine.forceCloseChannel = (): { ok: boolean } => {
					expect(waits()).to.equal(undefined);
					return { ok: false };
				};
				expect(node.forceCloseChannel(id, true).ok).to.equal(false);
				expect(waits()).to.equal(true);
				engine.forceCloseChannel = (): never => {
					throw new Error('no answer');
				};
				expect(() => node.forceCloseChannel(id, true)).to.throw('no answer');
				expect(waits()).to.equal(true);
				delete engine.forceCloseChannel;
			} finally {
				await node.destroy();
			}
			await (await start()).destroy();
			expect(said, 'the word is asked for once').to.deep.equal([]);
			fs.rmSync(file + '.opening-signer');
			const lost = await refusalOf(start({ onlyCopy: true }));
			expect([lost.code, lost.details]).to.deep.equal([
				'SIGNER_MISSING',
				{ channelIds: [id] }
			]);
		});
	});

	describe('on the command line', () => {
		let home: string;
		let config: string;
		beforeEach((): void => {
			home = s.dir();
			config = path.join(home, '.beignet', 'config.json');
			fs.mkdirSync(path.dirname(config), { mode: 0o700 });
		});
		const save = (over: object = {}): void =>
			fs.writeFileSync(
				config,
				JSON.stringify({
					mnemonic,
					network: 'regtest',
					dataDir,
					alias: 'kept',
					...over
				}),
				{ mode: 0o600 }
			);
		const saved = (): Record<string, unknown> => {
			const { mnemonic: words, ...rest } = JSON.parse(
				fs.readFileSync(config, 'utf8')
			);
			expect(words).to.equal(mnemonic);
			return rest;
		};
		const env = (over: object = {}): NodeJS.ProcessEnv => ({
			...Object.fromEntries(
				Object.entries(process.env).filter(([k]) => !k.startsWith('BEIGNET_'))
			),
			HOME: home,
			USERPROFILE: home,
			...over
		});
		/** Run `beignet` to its end. Returns its one line, or the signal that ended it. */
		const beignet = (
			args: string,
			{ preload, over }: { preload?: string; over?: object } = {}
		): unknown => {
			const { stdout, stderr, signal, status } = spawnSync(
				process.execPath,
				[...(preload ? ['-r', preload] : []), DIST_CLI, ...args.split(' ')],
				{ env: env(over), encoding: 'utf8', timeout: 90_000 }
			);
			if (signal) return signal;
			const line = JSON.parse(stdout) as { ok: boolean };
			expect(status, stderr).to.equal(line.ok ? 0 : 1);
			return line;
		};
		const done = (result: object): object => ({ ok: true, result });
		const code = (said: unknown): string | undefined =>
			(said as { error?: Refusal }).error?.code;

		it('is upgraded and taken back, and its config follows', () => {
			ordinary();
			save();
			const plain = { network: 'regtest', dataDir, alias: 'kept' };
			const assets = {
				...plain,
				finalTaprootWallet: true,
				assetConversion: true
			};
			for (const upgraded of [true, false]) {
				expect(beignet('wallet upgrade')).to.deep.equal(done({ upgraded }));
				expect(saved()).to.deep.equal(assets);
				expect(generation(file, mnemonic)).to.equal(6);
			}
			for (const downgraded of [true, false]) {
				expect(beignet('wallet downgrade')).to.deep.equal(done({ downgraded }));
				expect(saved()).to.deep.equal(plain);
				expect(generation(file, mnemonic)).to.equal(0);
			}
			expect(fs.statSync(config).mode & 0o777).to.equal(0o600);
			// The words of another wallet, or none in the file: it is left alone.
			for (const [over, words] of [
				[{ mnemonic: generateMnemonic() }, mnemonic],
				[{ network: undefined }, mnemonic]
			] as [object, string][]) {
				save(over);
				const before = fs.readFileSync(config, 'utf8');
				const upgrade = beignet('wallet upgrade --network regtest', {
					over: { BEIGNET_MNEMONIC: words, BEIGNET_DATA_DIR: dataDir }
				});
				expect(upgrade).to.have.property('ok', true);
				expect(fs.readFileSync(config, 'utf8')).to.equal(before);
			}
		});

		it('ends where it was to end after it died between the database and the config', async () => {
			const preload = path.join(home, 'die.cjs');
			fs.writeFileSync(
				preload,
				`
const fs = require('node:fs');
const rename = fs.renameSync;
fs.renameSync = function (from, to) {
	if (to === ${JSON.stringify(config)}) process.kill(process.pid, 'SIGKILL');
	return rename.apply(fs, arguments);
};
`
			);
			ordinary();
			save();
			for (const [action, kind] of [
				['upgrade', 6],
				['downgrade', 0]
			] as const) {
				const before = saved();
				expect(beignet(`wallet ${action}`, { preload })).to.equal('SIGKILL');
				expect(saved(), 'the config of before').to.deep.equal(before);
				expect(generation(file, mnemonic)).to.equal(kind);
				// A start goes by the database.
				const node = await BeignetNode.create({
					...daemonOptions(
						JSON.parse(fs.readFileSync(config, 'utf8')) as Parameters<
							typeof daemonOptions
						>[0],
						0
					),
					...offline,
					logLevel: 'silent'
				});
				await node.destroy();
				expect(generation(file, mnemonic)).to.equal(kind);
				// And so does the same command again, which writes the config.
				expect(beignet(`wallet ${action}`)).to.deep.equal(
					done({ [action + 'd']: false })
				);
				expect('finalTaprootWallet' in saved()).to.equal(kind === 6);
			}
		});

		it('says why it is refused', () => {
			expect(code(beignet('wallet upgrade'))).to.equal('NO_MNEMONIC');
			save();
			for (const action of ['upgrade', 'downgrade'])
				expect(code(beignet(`wallet ${action}`))).to.equal('NO_WALLET');
			ordinary();
			const before = files(dataDir);
			const lock = path.join(dataDir, 'regtest.lock');
			acquireInstanceLock(lock);
			for (const action of ['upgrade', 'downgrade'])
				expect(code(beignet(`wallet ${action}`))).to.equal(
					'INSTANCE_ALREADY_RUNNING'
				);
			releaseInstanceLock(lock);
			save({ network: 'simnet' });
			expect(code(beignet('wallet upgrade'))).to.equal('INVALID_PARAMS');
			save({ recoveryMode: 'peer-storage' });
			expect(code(beignet('wallet upgrade'))).to.equal('RECOVERY_MODE_ON');
			save({ recoveryMode: 'quorum' });
			expect(code(beignet('wallet upgrade'))).to.equal('GUARDIANS_ON');
			save({ mnemonic: generateMnemonic() });
			expect(code(beignet('wallet upgrade'))).to.equal('WALLET_ROW_UNREADABLE');
			expect(files(dataDir)).to.deep.equal(before);
		});

		it('starts a moved wallet with a final channel on --only-copy', async () => {
			const live = await existingNodes(s);
			live.upgrade(0);
			live.upgrade(1);
			await live.meet();
			const id = await live.openFinal(600_000);
			live.close();
			const [wallet] = live.wallets;
			wallet.store.close();
			mnemonic = wallet.mnemonic;
			fs.mkdirSync(dataDir);
			copyWallet(wallet.file, file);
			const probe = net.createServer().listen(0, '127.0.0.1');
			await once(probe, 'listening');
			const { port } = probe.address() as net.AddressInfo;
			probe.close();
			await once(probe, 'close');
			save({
				electrumHost: '127.0.0.1',
				electrumPort: 65529,
				electrumTls: false,
				daemonPort: port
			});
			const said = beignet('start') as { error: Refusal };
			expect([said.error.code, said.error.details]).to.deep.equal([
				'WALLET_MOVED',
				{ channelIds: [id] }
			]);
			for (const args of [['--only-copy'], []]) {
				const child = spawn(process.execPath, [DIST_CLI, 'start', ...args], {
					env: env()
				});
				let out = '';
				child.stderr.on('data', (chunk: Buffer) => (out += chunk.toString()));
				child.stdout.on('data', (chunk: Buffer): void => {
					const ran = out.includes('Node started');
					out += chunk.toString();
					if (!ran && out.includes('Node started')) child.kill('SIGINT');
				});
				const killer = setTimeout(() => child.kill('SIGKILL'), 60_000);
				const [status] = await once(child, 'close');
				clearTimeout(killer);
				expect(out, args.join()).to.contain('Node started');
				expect(status, out).to.equal(0);
			}
			expect(
				SqliteStorage.openFinalWallet(
					file,
					finalWalletBinding(mnemonic, 6, fixtureRecord())
				).signerAtStart
			).to.equal('kept');
		});
	});
});
