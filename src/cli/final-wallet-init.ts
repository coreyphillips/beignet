import { createHash, randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { mnemonicToSeedSync, validateMnemonic } from 'bip39';
import { deriveStorageKey } from '../lightning/storage/encryption';
import {
	assertUnusedWalletPath,
	finishStagedDaemonWallet,
	type IFinalWalletBinding
} from '../lightning/storage/final-wallet-format';
import { SIGNER_SUFFIX } from '../lightning/storage/final-opening-authority';
import {
	finalWalletGeneration,
	generateFinalDaemonWallet,
	type FinalWalletModes
} from '../lightning/storage/final-wallet-generation';
import {
	finalNetworkOf,
	finalNodeKeysFromSeed,
	pendingFinalNetwork,
	pendingNetworkField,
	type IFinalWalletNetwork
} from '../lightning/storage/final-wallet-network';
import { ensurePrivateDir } from './fs-utils';
import type { BeignetConfig } from './types';

interface Pending {
	version: ReturnType<typeof finalWalletGeneration>;
	base: string;
	mnemonic: string;
	dataDir: string;
	/** Absent for regtest. */
	network?: IFinalWalletBinding['network'];
}

function syncDir(dir: string): void {
	if (process.platform === 'win32') return;
	const fd = fs.openSync(dir, 'r');
	try {
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
}

/** Publish complete seed material before making a wallet visible or retiring its recovery record. */
function publish(file: string, value: object, mnemonic?: string): void {
	const tag = mnemonic
		? createHash('sha256')
				.update('beignet-final-init-stage/' + mnemonic)
				.digest('hex')
		: randomUUID();
	const tmp = file + '.' + tag + '.tmp';
	if (mnemonic && fs.lstatSync(tmp, { throwIfNoEntry: false })) {
		// A kill before the rename can leave this seed-specific stage. Unlink its name
		// before a fresh exclusive create, without writing through a link.
		fs.unlinkSync(tmp);
	}
	const fd = fs.openSync(tmp, 'wx', 0o600);
	try {
		try {
			fs.writeFileSync(fd, JSON.stringify(value, null, 2) + '\n');
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		fs.renameSync(tmp, file);
		syncDir(path.dirname(file));
	} finally {
		fs.rmSync(tmp, { force: true });
	}
}

function loadPending(file: string): Pending | undefined {
	const stat = fs.lstatSync(file, { throwIfNoEntry: false });
	if (!stat) return;
	if (
		!stat.isFile() ||
		stat.size > 16384 ||
		(process.platform !== 'win32' && (stat.mode & 0o077) !== 0)
	)
		throw new Error('Invalid pending final wallet initialization');
	let p: Pending;
	try {
		p = JSON.parse(fs.readFileSync(file, 'utf8'));
	} catch {
		throw new Error('Invalid pending final wallet initialization');
	}
	if (
		!p ||
		Object.keys(p)
			.filter((k): boolean => k !== 'network')
			.sort()
			.join(',') !== 'base,dataDir,mnemonic,version' ||
		!pendingFinalNetwork(p) ||
		![1, 2, 3, 4, 5, 6].includes(p.version) ||
		typeof p.base !== 'string' ||
		!/^[a-f0-9]{64}$/.test(p.base) ||
		typeof p.mnemonic !== 'string' ||
		!validateMnemonic(p.mnemonic) ||
		typeof p.dataDir !== 'string' ||
		path.resolve(p.dataDir) !== p.dataDir
	)
		throw new Error('Invalid pending final wallet initialization');
	return p;
}

export function finalWalletBinding(
	words: string,
	generation: Pending['version'],
	network = finalNetworkOf()
): IFinalWalletBinding {
	const seed = mnemonicToSeedSync(words);
	return {
		network: network.name,
		finalCommitmentUpdates: generation === 2,
		dualFundedAssets: generation === 3,
		assetSplice: generation === 4,
		assetSpliceRecovery: generation === 5,
		assetConversion: generation === 6,
		nodeId: finalNodeKeysFromSeed(network, seed).nodePublicKey.toString('hex'),
		encryptionKey: deriveStorageKey(seed)
	};
}
function verifyEnrolledWallet(
	dataDir: string,
	words: string,
	generation: Pending['version'],
	network: IFinalWalletNetwork
): void {
	const { SqliteStorage } =
		require('../lightning/storage/sqlite-storage') as typeof import('../lightning/storage/sqlite-storage');
	const binding = finalWalletBinding(words, generation, network);
	const store = SqliteStorage.openFinalWallet(
		path.join(dataDir, network.name + '.db'),
		binding
	);
	try {
		store.assertFinalDaemonIdentity(binding.nodeId);
	} finally {
		store.close();
	}
}

/** Complete or recover the generated wallet without converting supplied entropy into a signer. */
export function provisionFinalConfig(
	configFile: string,
	config: BeignetConfig,
	fallbackDir: (words: string) => string,
	makeConfig: (words: string, dataDir: string) => BeignetConfig,
	...modes: FinalWalletModes
): BeignetConfig;
export function provisionFinalConfig(
	configFile: string,
	config: BeignetConfig,
	fallbackDir: (words: string) => string,
	makeConfig: (words: string, dataDir: string) => BeignetConfig,
	...args: [...modes: FinalWalletModes, network?: IFinalWalletNetwork]
): BeignetConfig;
export function provisionFinalConfig(
	configFile: string,
	config: BeignetConfig,
	fallbackDir: (words: string) => string,
	makeConfig: (words: string, dataDir: string) => BeignetConfig,
	updates = false,
	assets = false,
	assetSplice = false,
	assetSpliceRecovery = false,
	assetConversion = false,
	network = finalNetworkOf()
): BeignetConfig {
	const generation = finalWalletGeneration(
		updates,
		assets,
		assetSplice,
		assetSpliceRecovery,
		assetConversion
	);
	const dir = path.dirname(configFile);
	const pendingFile = path.join(dir, 'final-wallet-init.pending');
	const previous = loadPending(pendingFile);
	const started = previous && pendingFinalNetwork(previous);
	if (started && started !== network)
		throw new Error(
			`The unfinished final wallet is for ${started.name}. Run init with --network ${started.name} to finish it.`
		);
	const base = createHash('sha256')
		.update(JSON.stringify([path.resolve(configFile), config]))
		.digest('hex');
	const target = process.env.BEIGNET_DATA_DIR || config.dataDir;
	const dataDirFor = (words: string): string =>
		path.resolve(target || fallbackDir(words));
	if (!previous && config.mnemonic) {
		verifyEnrolledWallet(
			dataDirFor(config.mnemonic),
			config.mnemonic,
			generation,
			network
		);
		return config;
	}
	let pending: Pending | undefined = previous;
	if (pending) {
		if (pending.version !== generation)
			throw new Error(
				'Pending final wallet requires the original enrollment mode'
			);
		const complete =
			config.finalTaprootWallet === true &&
			finalWalletGeneration(
				config.finalCommitmentUpdates,
				config.dualFundedAssets,
				config.assetSplice,
				config.assetSpliceRecovery,
				config.assetConversion
			) === generation &&
			config.network === network.name &&
			config.mnemonic === pending.mnemonic &&
			config.dataDir === pending.dataDir;
		if (
			(!complete && (config.mnemonic !== undefined || base !== pending.base)) ||
			(target && path.resolve(target) !== pending.dataDir)
		)
			throw new Error(
				'Wallet configuration changed during final initialization'
			);
		const wallet = path.join(pending.dataDir, network.name + '.db');
		if (
			!complete &&
			!fs.lstatSync(wallet, { throwIfNoEntry: false }) &&
			fs.lstatSync(wallet + SIGNER_SUFFIX, { throwIfNoEntry: false })
		)
			finishStagedDaemonWallet(
				wallet,
				finalWalletBinding(pending.mnemonic, generation, network)
			);
		if (fs.lstatSync(wallet, { throwIfNoEntry: false })) {
			verifyEnrolledWallet(
				pending.dataDir,
				pending.mnemonic,
				generation,
				network
			);
			if (complete) {
				fs.unlinkSync(pendingFile);
				syncDir(dir);
				return config;
			}
		} else {
			if (complete) throw new Error('Enrolled final wallet is missing');
			assertUnusedWalletPath(wallet);
			// No installed wallet can use this pending seed. A retry may generate a new one.
			pending = undefined;
		}
	}
	if (!pending) {
		const fresh = generateFinalDaemonWallet(
			updates,
			assets,
			assetSplice,
			assetSpliceRecovery,
			assetConversion,
			network
		);
		const dataDir = dataDirFor(fresh.mnemonic);
		ensurePrivateDir(dataDir);
		const file = path.join(dataDir, network.name + '.db');
		assertUnusedWalletPath(file);
		pending = {
			version: generation,
			base,
			mnemonic: fresh.mnemonic,
			dataDir,
			...pendingNetworkField(network)
		};
		publish(pendingFile, pending);
		const { SqliteStorage } =
			require('../lightning/storage/sqlite-storage') as typeof import('../lightning/storage/sqlite-storage');
		SqliteStorage.createFinalWallet(file, fresh.binding).close();
	}
	const result = makeConfig(pending.mnemonic, pending.dataDir);
	publish(configFile, result, pending.mnemonic);
	fs.unlinkSync(pendingFile);
	syncDir(dir);
	return result;
}
