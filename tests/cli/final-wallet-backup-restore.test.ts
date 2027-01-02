/**
 * CLI, HTTP, and BeignetNode coverage for:
 * - peer-storage enabled on upgraded generation 6 wallets (guardians stay GUARDIANS_ON)
 * - restore asset-channel asking SqliteStorage.walletGeneration instead of config flags
 * - live pair backup (BeignetNode.backupPair, POST /backup { withSigner }, storageFiles protection)
 * - restore db of a generation 6 pair, overwrite deletion (fresh inodes), older-signer refusal,
 *   replay-only backup() + intact signer reconstruction, and stray signer beside an ordinary DB
 * - --accept-lost-signer / acceptLostSigner: true on start
 */
import { expect } from 'chai';
import { spawn, spawnSync } from 'child_process';
import { once } from 'events';
import fs from 'fs';
import net from 'net';
import path from 'path';
import { generateMnemonic, mnemonicToSeedSync } from 'bip39';
import { BeignetNode } from '../../src/cli/beignet-node';
import {
	backupMacPath,
	deriveBackupMacKey,
	writeBackupMac
} from '../../src/cli/backup-mac';
import { startDaemon } from '../../src/cli/daemon';
import { finalWalletBinding } from '../../src/cli/final-wallet-init';
import { restoreDbFile } from '../../src/cli/restore';
import { noopLogger } from '../../src/logger';
import { deriveStorageKey } from '../../src/lightning/storage/encryption';
import { finalDataLoss } from '../../src/lightning/storage/final-data-loss';
import { SIGNER_SUFFIX } from '../../src/lightning/storage/final-opening-authority';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { scratch, type Scratch } from '../lightning/helpers/channel-type-pairs';
import { conversionInit } from '../lightning/helpers/conversion-managers';
import {
	existingNodes,
	openOrdinary
} from '../lightning/helpers/existing-wallet';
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

async function freePort(): Promise<number> {
	const srv = net.createServer().listen(0, '127.0.0.1');
	await once(srv, 'listening');
	const { port } = srv.address() as net.AddressInfo;
	srv.close();
	await once(srv, 'close');
	return port;
}

describe('Final wallet backup, restore db, peer-storage, and lost-signer CLI', function () {
	this.timeout(240_000);
	let s: Scratch;
	before((): void => {
		conversionInit();
		assertDistCliFresh();
	});
	beforeEach((): void => {
		s = scratch('final-cli-br-');
	});
	afterEach((): void => s.release());

	const refusalOf = async (
		run: Promise<unknown> | (() => unknown)
	): Promise<Refusal> => {
		try {
			const res = typeof run === 'function' ? run() : await run;
			if (res && typeof (res as BeignetNode).destroy === 'function')
				await (res as BeignetNode).destroy();
		} catch (err) {
			return err as Refusal;
		}
		throw new Error('Expected refusal');
	};

	it('allows peer-storage and peerStorageEnabled on upgraded wallets while keeping GUARDIANS_ON', async () => {
		const dataDir = path.join(s.dir(), 'wallet');
		const mnemonic = generateMnemonic();
		const node = await BeignetNode.create({
			...offline,
			network: 'regtest',
			dataDir,
			mnemonic,
			upgradeWallet: true,
			recoveryMode: 'peer-storage',
			recoveryAutoApply: true,
			logLevel: 'silent',
			logger: noopLogger
		});
		try {
			expect(node.getRecoverySurfaceStatus().mode).to.equal('peer-storage');
			expect(
				(node as unknown as { peerStorageEnabled: boolean }).peerStorageEnabled
			).to.equal(true);
			// Live signer file is protected by storageFiles().
			const liveDb = path.join(dataDir, 'regtest.db');
			expect(node.storageFiles()).to.include(
				fs.realpathSync.native(liveDb) + SIGNER_SUFFIX
			);
		} finally {
			await node.destroy();
		}

		// Guardians remain refused on generation 6.
		for (const bad of [
			{ recoveryMode: 'quorum' },
			{ recoveryMode: 'async-remote' },
			{ recoveryGuardians: ['http://127.0.0.1:1/'] }
		] as Partial<Options>[]) {
			const r = await refusalOf(
				BeignetNode.create({
					...offline,
					network: 'regtest',
					dataDir,
					mnemonic,
					logLevel: 'silent',
					...bad
				})
			);
			expect(r.code, JSON.stringify(bad)).to.equal('GUARDIANS_ON');
		}
	});

	it('backs up both files via BeignetNode.backupPair and POST /backup { withSigner: true }, and restores via restoreDbFile with fresh inodes', async () => {
		const live = await existingNodes(s);
		let mnemonic = '';
		let finalId = '';

		let liveFile = '';
		let binding!: ReturnType<typeof finalWalletBinding>;
		try {
			live.upgrade(0);
			live.upgrade(1);
			await live.meet();
			finalId = await live.openFinal(600_000);
			live.pay(0, 450_000);
			await live.pump();
			mnemonic = live.wallets[0].mnemonic;
			binding = live.wallets[0].binding;
			liveFile = live.wallets[0].file;
		} finally {
			live.close();
			live.wallets[0].store.close();
		}

		// Start daemon on the upgraded wallet's dataDir and copy the live pair over HTTP.
		const targetDir = path.join(s.dir(), 'daemon-dir');
		fs.mkdirSync(targetDir, { recursive: true });
		const daemonDb = path.join(targetDir, 'regtest.db');
		fs.copyFileSync(liveFile, daemonDb);
		fs.copyFileSync(liveFile + SIGNER_SUFFIX, daemonDb + SIGNER_SUFFIX);

		const port = await freePort();
		const token = 'test-token-pair-backup';
		const started = await startDaemon({
			...offline,
			network: 'regtest',
			dataDir: targetDir,
			mnemonic,
			onlyCopy: true,
			daemonPort: port,
			apiToken: token,
			logLevel: 'silent'
		});
		const backupDir = fs.realpathSync.native(s.dir());
		const pairDest = path.join(backupDir, 'live-pair.db');
		try {
			const res = await fetch(`http://127.0.0.1:${port}/backup`, {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					authorization: `Bearer ${token}`
				},
				body: JSON.stringify({ destPath: pairDest, withSigner: true })
			});
			const json = (await res.json()) as {
				ok: boolean;
				result?: {
					path: string;
					macPath: string;
					signerPath: string;
					signerMacPath: string;
				};
			};
			expect(json.ok, JSON.stringify(json)).to.equal(true);
			expect(json.result?.signerPath).to.equal(pairDest + SIGNER_SUFFIX);
			expect(fs.existsSync(pairDest)).to.equal(true);
			expect(fs.existsSync(backupMacPath(pairDest))).to.equal(true);
			expect(fs.existsSync(pairDest + SIGNER_SUFFIX)).to.equal(true);
			expect(fs.existsSync(backupMacPath(pairDest + SIGNER_SUFFIX))).to.equal(
				true
			);

			// Refuses overwriting the live signer file via POST /backup.
			const badRes = await fetch(`http://127.0.0.1:${port}/backup`, {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					authorization: `Bearer ${token}`
				},
				body: JSON.stringify({
					destPath: daemonDb + SIGNER_SUFFIX,
					overwrite: true
				})
			});
			const badJson = (await badRes.json()) as { ok: boolean };
			expect(badJson.ok).to.equal(false);
		} finally {
			await started.stop();
		}

		// Overwrite existing target files via restoreDbFile: must delete existing target
		// files first so inodes change, and write .restored marker for ordinary channels.
		const oldDbInode = fs.statSync(daemonDb).ino;
		const oldSignerInode = fs.statSync(daemonDb + SIGNER_SUFFIX).ino;
		const macKey = deriveBackupMacKey(mnemonicToSeedSync(mnemonic));
		const restored = await restoreDbFile(pairDest, daemonDb, {
			macKey,
			binding
		});
		expect(restored.preRestorePath).to.be.a('string');
		expect(fs.statSync(daemonDb).ino).to.not.equal(oldDbInode);
		expect(fs.statSync(daemonDb + SIGNER_SUFFIX).ino).to.not.equal(
			oldSignerInode
		);
		expect(fs.existsSync(daemonDb + '.restored')).to.equal(true);

		// Starting without onlyCopy refuses with WALLET_MOVED (proving overwrite was noticed!).
		const moved = await refusalOf(
			BeignetNode.create({
				...offline,
				network: 'regtest',
				dataDir: targetDir,
				mnemonic,
				logLevel: 'silent'
			})
		);
		expect(moved.code).to.equal('WALLET_MOVED');

		// Starting with onlyCopy succeeds, holds ordinary channels via .restored AND final channels via final-unproven.
		const node = await BeignetNode.create({
			...offline,
			network: 'regtest',
			dataDir: targetDir,
			mnemonic,
			onlyCopy: true,
			logLevel: 'silent'
		});
		try {
			expect(fs.existsSync(daemonDb + '.restored')).to.equal(false);
			const rows = Object.fromEntries(
				node.listChannels().map((c) => [c.channelId, c.restoreRecencyUnproven])
			);
			expect(rows[finalId]).to.equal(true);
			expect(rows[live.id]).to.equal(true);
		} finally {
			await node.destroy();
		}
	});

	for (const withPair of [false, true]) {
		it(
			'restores a damaged DB with its newer live signer using ' +
				(withPair ? 'an older paired backup' : 'a replay-only backup'),
			async () => {
				const live = await existingNodes(s);
				const backup = path.join(s.dir(), 'old.db');
				const dataDir = s.dir();
				const db = path.join(dataDir, 'regtest.db');
				const { mnemonic } = live.wallets[0];
				let id = '';
				let balance = 0n;
				try {
					live.upgrade(0);
					live.upgrade(1);
					await live.meet();
					id = await live.openFinal(600_000);
					const balanceNow = (): bigint =>
						live.nodes[0].node.getChannel(Buffer.from(id, 'hex'))!
							.localBalanceMsat;
					const old = balanceNow();
					const { store } = live.wallets[0];
					if (withPair) await store.backupPair(backup);
					else await store.backup(backup);
					live.pay(0, 450_000);
					await live.pump();
					balance = balanceNow();
					expect(balance < old).to.equal(true);
				} finally {
					live.close();
					live.wallets[0].store.close();
				}
				const key = deriveBackupMacKey(mnemonicToSeedSync(mnemonic));
				await writeBackupMac(key, backup);
				if (withPair) await writeBackupMac(key, backup + SIGNER_SUFFIX);
				fs.writeFileSync(db, 'damaged');
				fs.copyFileSync(
					live.wallets[0].file + SIGNER_SUFFIX,
					db + SIGNER_SUFFIX
				);
				const home = s.dir();
				fs.mkdirSync(path.join(home, '.beignet'), { mode: 0o700 });
				fs.writeFileSync(
					path.join(home, '.beignet', 'config.json'),
					JSON.stringify({ network: 'regtest', mnemonic, dataDir }),
					{ mode: 0o600 }
				);
				const result = spawnSync(
					process.execPath,
					[DIST_CLI, 'restore', 'db', backup],
					{
						env: {
							...Object.fromEntries(
								Object.entries(process.env).filter(
									([name]) => !name.startsWith('BEIGNET_')
								)
							),
							HOME: home,
							USERPROFILE: home
						},
						timeout: 60000,
						encoding: 'utf8'
					}
				);
				const reply = JSON.parse(result.stdout);
				expect(reply.ok, result.stdout).to.equal(true);
				expect(reply.result.note).to.include('ordinary channel');
				expect(reply.result.note).to.include('peer confirmation');
				const node = await BeignetNode.create({
					...offline,
					network: 'regtest',
					dataDir,
					mnemonic,
					onlyCopy: true,
					logLevel: 'silent'
				});
				try {
					expect(
						node.getNode().getChannel(Buffer.from(id, 'hex'))!.localBalanceMsat
					).to.equal(balance);
				} finally {
					await node.destroy();
				}
			}
		);
	}

	it('checks an external signer, restores a cold pair, and preserves a stray signer on ordinary restore', async () => {
		const live = await existingNodes(s);
		let mnemonic = '';
		let finalId = '';
		let binding!: ReturnType<typeof finalWalletBinding>;

		const olderPair = path.join(s.dir(), 'older-pair.db');
		const newestPair = path.join(s.dir(), 'newest-pair.db');
		try {
			live.upgrade(0);
			live.upgrade(1);
			await live.meet();
			finalId = await live.openFinal(600_000);
			live.pay(0, 450_000);
			await live.pump();

			await live.wallets[0].store.backupPair(olderPair);

			live.pay(1, 50_000);
			await live.pump();
			await live.wallets[0].store.backupPair(newestPair);

			mnemonic = live.wallets[0].mnemonic;
			binding = live.wallets[0].binding;
		} finally {
			live.close();
		}

		const macKey = deriveBackupMacKey(mnemonicToSeedSync(mnemonic));

		await writeBackupMac(macKey, newestPair);
		await writeBackupMac(macKey, olderPair + SIGNER_SUFFIX);

		// 1. Refuse older signer beside newer DB in restoreDbFile.
		const rejectDir = path.join(s.dir(), 'reject-older');
		fs.mkdirSync(rejectDir, { recursive: true });
		const rejectDb = path.join(rejectDir, 'regtest.db');
		const olderRefusal = await refusalOf(
			restoreDbFile(newestPair, rejectDb, {
				macKey,
				binding,
				signerFile: olderPair + SIGNER_SUFFIX
			})
		);
		expect(olderRefusal.code).to.equal('SIGNER_MISSING');

		await restoreDbFile(newestPair, rejectDb, {
			macKey,
			binding,
			signerFile: olderPair + SIGNER_SUFFIX,
			acceptLostSigner: true
		});
		const replaced = SqliteStorage.openFinalWallet(rejectDb, binding, {
			onlyCopy: true
		});
		try {
			expect(finalDataLoss(replaced, finalId)).to.not.equal(undefined);
			expect(() => replaced.requestFinalOpeningExit(finalId)).to.throw();
		} finally {
			replaced.close();
		}

		const pairedSigner = newestPair + SIGNER_SUFFIX;
		const cold = path.join(s.dir(), 'cold.db');
		const missingMac = await refusalOf(
			restoreDbFile(newestPair, cold, { macKey, binding })
		);
		expect(missingMac.message).to.include('not authenticated');
		await writeBackupMac(macKey, pairedSigner);
		fs.appendFileSync(pairedSigner, '!');
		const mismatch = await refusalOf(
			restoreDbFile(newestPair, cold, { macKey, binding })
		);
		expect(mismatch.message).to.include('MAC does not match');
		expect(fs.existsSync(cold)).to.equal(false);
		fs.truncateSync(pairedSigner, fs.statSync(pairedSigner).size - 1);
		await restoreDbFile(newestPair, cold, { macKey, binding });
		const opened = SqliteStorage.openFinalWallet(cold, binding, {
			onlyCopy: true
		});
		try {
			expect(opened.openFinalChannelIds()).to.deep.equal([finalId]);
		} finally {
			opened.close();
		}

		// 3. Stray signer beside an ordinary database is cleaned up / set aside cleanly by restoreDbFile.
		const ordDir = path.join(s.dir(), 'stray-ord');
		fs.mkdirSync(ordDir, { recursive: true });
		const ordMnemonic = generateMnemonic();
		const ordSeed = mnemonicToSeedSync(ordMnemonic);
		const ordKey = deriveStorageKey(ordSeed);
		const ordMac = deriveBackupMacKey(ordSeed);
		const ordDb = path.join(ordDir, 'regtest.db');
		const ordBackup = path.join(s.dir(), 'ord-backup.db');
		const ordStore = openOrdinary(ordDb, ordKey);
		ordStore.saveWalletData('k', 'v');
		await ordStore.backup(ordBackup);
		ordStore.close();
		await writeBackupMac(ordMac, ordBackup);
		// Leave an empty stray signer beside the ordinary DB.
		fs.writeFileSync(ordDb + SIGNER_SUFFIX, 'not-a-db');
		await restoreDbFile(ordBackup, ordDb, { macKey: ordMac });
		expect(fs.existsSync(ordDb + SIGNER_SUFFIX)).to.equal(false);

		// Leave a SIGNED stray signer beside the ordinary DB: it is preserved as .opening-signer.1!
		fs.copyFileSync(newestPair + SIGNER_SUFFIX, ordDb + SIGNER_SUFFIX);
		await restoreDbFile(ordBackup, ordDb, { macKey: ordMac });
		expect(fs.existsSync(ordDb + SIGNER_SUFFIX)).to.equal(false);
		expect(fs.existsSync(ordDb + SIGNER_SUFFIX + '.1')).to.equal(true);

		// 4. CLI: beignet start --accept-lost-signer recovers a wallet whose signer is missing,
		// and beignet restore asset-channel works without config flags (asks walletGeneration).
		const home = s.dir();
		const cfgDir = path.join(home, '.beignet');
		fs.mkdirSync(cfgDir, { mode: 0o700 });
		const cliDataDir = path.join(s.dir(), 'cli-lost');
		fs.mkdirSync(cliDataDir, { recursive: true });
		const cliDb = path.join(cliDataDir, 'regtest.db');
		fs.copyFileSync(newestPair, cliDb);
		// Intentionally omit cliDb + SIGNER_SUFFIX!
		const startPort = await freePort();
		fs.writeFileSync(
			path.join(cfgDir, 'config.json'),
			JSON.stringify({
				mnemonic,
				network: 'regtest',
				dataDir: cliDataDir,
				electrumHost: '127.0.0.1',
				electrumPort: 65529,
				electrumTls: false,
				daemonPort: startPort
			}),
			{ mode: 0o600 }
		);
		const cliEnv: NodeJS.ProcessEnv = {
			...Object.fromEntries(
				Object.entries(process.env).filter(([k]) => !k.startsWith('BEIGNET_'))
			),
			HOME: home,
			USERPROFILE: home
		};
		// Without --accept-lost-signer -> SIGNER_MISSING.
		const failedStart = spawnSync(process.execPath, [DIST_CLI, 'start'], {
			env: cliEnv,
			encoding: 'utf8',
			timeout: 60_000
		});
		expect(JSON.parse(failedStart.stdout).error?.code).to.equal(
			'SIGNER_MISSING'
		);

		// With --accept-lost-signer -> starts cleanly.
		const child = spawn(
			process.execPath,
			[DIST_CLI, 'start', '--accept-lost-signer'],
			{ env: cliEnv }
		);
		let out = '';
		child.stderr.on('data', (c: Buffer) => (out += c.toString()));
		child.stdout.on('data', (c: Buffer): void => {
			const startedNow = out.includes('Node started');
			out += c.toString();
			if (!startedNow && out.includes('Node started')) child.kill('SIGINT');
		});
		const killer = setTimeout(() => child.kill('SIGKILL'), 60_000);
		const [status] = await once(child, 'close');
		clearTimeout(killer);
		expect(out).to.contain('Node started');
		expect(status, out).to.equal(0);

		// Now test restore asset-channel via CLI WITHOUT finalTaprootWallet/assetConversion flags in config.json!
		const repairDir = path.join(s.dir(), 'cli-repair');
		fs.mkdirSync(repairDir, { recursive: true });
		const repairDb = path.join(repairDir, 'regtest.db');
		fs.copyFileSync(newestPair, repairDb);
		fs.copyFileSync(newestPair + SIGNER_SUFFIX, repairDb + SIGNER_SUFFIX);
		const boundStore = SqliteStorage.openFinalWallet(repairDb, binding, {
			onlyCopy: true
		});
		const repairBackup = path.join(s.dir(), 'repair-frame.db');
		await boundStore.backup(repairBackup);
		boundStore.close();
		await writeBackupMac(macKey, repairBackup);
		fs.writeFileSync(
			path.join(cfgDir, 'config.json'),
			JSON.stringify({
				mnemonic,
				network: 'regtest',
				dataDir: repairDir
			}),
			{ mode: 0o600 }
		);
		const repairRun = spawnSync(
			process.execPath,
			[DIST_CLI, 'restore', 'asset-channel', finalId, repairBackup],
			{ env: cliEnv, encoding: 'utf8', timeout: 60_000 }
		);
		const repairOut = JSON.parse(repairRun.stdout) as {
			ok: boolean;
			result?: { channelId: string };
		};
		expect(repairOut.ok, repairRun.stdout + repairRun.stderr).to.equal(true);
		expect(repairOut.result?.channelId).to.equal(finalId);
	});

	it('refuses incomplete or ambiguous restore commands before opening any wallet file', () => {
		const home = s.dir();
		for (const args of [
			['--signer'],
			['--signer', '--accept-lost-signer'],
			['--signer', 'a', '--signer', 'b'],
			['unexpected']
		]) {
			const result = spawnSync(
				process.execPath,
				[DIST_CLI, 'restore', 'db', 'missing.db', ...args],
				{
					env: {
						HOME: home,
						USERPROFILE: home,
						PATH: process.env.PATH,
						BEIGNET_NETWORK: 'regtest'
					},
					encoding: 'utf8',
					timeout: 60000
				}
			);
			expect(JSON.parse(result.stdout).error?.code).to.equal('INVALID_PARAMS');
		}
	});
	it('validates acceptLostSigner option type in BeignetNode.create', async () => {
		const dataDir = path.join(s.dir(), 'bad-opt');
		const r = await refusalOf(
			BeignetNode.create({
				...offline,
				network: 'regtest',
				dataDir,
				mnemonic: generateMnemonic(),
				acceptLostSigner: 'yes' as unknown as boolean,
				logLevel: 'silent'
			})
		);
		expect(r.code).to.equal('INVALID_PARAMS');
	});
});
