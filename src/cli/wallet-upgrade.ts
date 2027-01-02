/**
 * An existing wallet becomes one that can hold assets, in its place, and the
 * way back (SqliteStorage.upgradeToFinalWallet). `beignet wallet upgrade` and
 * `wallet downgrade` do it for a daemon that is stopped, the option
 * `upgradeWallet` at the start of an embedded node. Of which kind a wallet is
 * says its database from then on: the two options of the config choose only
 * what is made where there is none yet.
 */
import * as path from 'path';
import { mnemonicToSeedSync } from 'bip39';
import {
	chainPromisedQuorum,
	deriveRecoveryMasterKey
} from '../lightning/recovery/journal';
import { deriveStorageKey } from '../lightning/storage/encryption';
import {
	FinalWalletError,
	type IFinalWalletBinding
} from '../lightning/storage/final-wallet-format';
import {
	finalNetworkNamed,
	finalNodeKeysFromSeed
} from '../lightning/storage/final-wallet-network';
import { nodeFs } from '../utils/node-builtins';
import type { BeignetNodeOptions } from './beignet-node';
import { BeignetError, type BeignetErrorCodeValue } from './errors';
import {
	InstanceLockError,
	acquireInstanceLock,
	releaseInstanceLock
} from './instance-lock';
import { dbRestoreMarkerPath } from './restore';

/** The settings that a wallet which can hold assets does not run with. */
type Settings = Pick<
	BeignetNodeOptions,
	'recoveryMode' | 'recoveryAutoApply' | 'recoveryGuardians'
>;

// Loaded when it is used: a wallet on a storage of its own has no SQLite.
function sqlite(): typeof import('../lightning/storage/sqlite-storage').SqliteStorage {
	return (
		require('../lightning/storage/sqlite-storage') as typeof import('../lightning/storage/sqlite-storage')
	).SqliteStorage;
}

/** The marker of a capsule restore that was staged and waits for the next start. */
export function capsuleRestoreMarkerPath(dbPath: string): string {
	return path.join(
		path.dirname(dbPath),
		`${path.basename(dbPath, '.db')}.capsule-restore.json`
	);
}

/** The marker outlives both renames and the enrollment of the restored database. */
export function pendingFinalCapsule(dbPath: string): boolean {
	try {
		const file = capsuleRestoreMarkerPath(dbPath);
		if (!nodeFs().existsSync(file)) return false;
		const marker = JSON.parse(nodeFs().readFileSync(file, 'utf8'));
		return (
			marker?.version === 1 && marker.tier === 2 && marker.finalGeneration === 6
		);
	} catch {
		// The install path reports malformed markers.
		return false;
	}
}

/** The refusals that `beignet start` prints under their own code: an app has an answer to each. */
export const START_REFUSALS: ReadonlySet<string> =
	new Set<BeignetErrorCodeValue>([
		'NO_WALLET',
		'WALLET_IN_USE',
		'WALLET_MOVED',
		'WALLET_OUTDATED',
		'SIGNER_MISSING',
		'RECOVERY_MODE_ON',
		'GUARDIANS_ON'
	]);

/** A refusal of the wallet's files, as the node's own error with the channels that it is about. */
export function walletRefusal(error: unknown): unknown {
	if (!(error instanceof FinalWalletError)) return error;
	const refusal = new BeignetError(error.code, error.message);
	if (error.channelIds.length)
		refusal.details = { channelIds: error.channelIds };
	return refusal;
}

/** What in the settings keeps a wallet from being upgraded. */
export function refuseUpgradeSettings(settings: Settings): void {
	const { recoveryMode = 'off' } = settings;
	if (
		settings.recoveryGuardians?.length ||
		recoveryMode === 'async-remote' ||
		recoveryMode === 'quorum'
	)
		throw new BeignetError('GUARDIANS_ON', GUARDIANS_ON);
}
const GUARDIANS_ON =
	'This wallet keeps its state with guardians, and one that can hold assets cannot: turn them off first';

/** A restore that the next start would finish. */
export function refusePendingRestore(dbPath: string): void {
	for (const marker of [
		dbPath + '.restoring-pair',
		capsuleRestoreMarkerPath(dbPath),
		dbRestoreMarkerPath(dbPath)
	])
		if (nodeFs().lstatSync(marker, { throwIfNoEntry: false }))
			throw new BeignetError(
				'RESTORE_PENDING',
				'This wallet was restored and has not started since: start it once first'
			);
}

/** Upgrade the wallet at `dbPath`, which the caller has locked. False: there was nothing to do. */
export function upgradeWalletFile(
	dbPath: string,
	binding: IFinalWalletBinding,
	nodeSecret: Buffer,
	settings: Settings
): boolean {
	refuseUpgradeSettings(settings);
	refusePendingRestore(dbPath);
	try {
		return sqlite().upgradeToFinalWallet(dbPath, binding, {
			check: (wallet) => {
				if (
					chainPromisedQuorum(
						wallet,
						deriveRecoveryMasterKey(nodeSecret),
						Buffer.from(binding.nodeId, 'hex')
					)
				)
					throw new BeignetError('GUARDIANS_ON', GUARDIANS_ON);
			}
		}).upgraded;
	} catch (error) {
		throw walletRefusal(error);
	}
}

/**
 * The options for the wallet of `opts.mnemonic` that is at `dbPath`. Its
 * database says whether it can hold assets. One of an earlier generation, one
 * that another program has open, and one that does not read go by the options.
 */
export function optionsForWallet(
	opts: BeignetNodeOptions & { mnemonic: string },
	dbPath: string
): BeignetNodeOptions {
	if (
		opts.finalCommitmentUpdates ||
		opts.dualFundedAssets ||
		opts.assetSplice ||
		opts.assetSpliceRecovery ||
		(opts.finalTaprootWallet && !opts.assetConversion)
	) {
		if (opts.upgradeWallet)
			throw new BeignetError(
				'INVALID_PARAMS',
				'upgradeWallet does not go with the options of an earlier wallet format'
			);
		return opts;
	}
	let generation: number | undefined;
	try {
		if (nodeFs().existsSync(dbPath))
			generation = sqlite().walletGeneration(
				dbPath,
				deriveStorageKey(mnemonicToSeedSync(opts.mnemonic))
			);
	} catch {
		// Its opening says what is wrong with it.
	}
	const assets =
		opts.upgradeWallet || generation === 6 || pendingFinalCapsule(dbPath);
	if (!assets && generation !== 0) return opts;
	if (assets) refuseUpgradeSettings(opts);
	return {
		...opts,
		finalTaprootWallet: assets,
		assetConversion: assets,
		...(assets && generation === 6 && { upgradeWallet: false })
	};
}

/** The wallet of a stopped daemon, as its config names it. */
export interface IStoppedWallet extends Settings {
	mnemonic: string;
	dataDir: string;
	network: string;
}

/** Run `work` on the wallet of a stopped daemon, under the daemon's lock. */
function onStoppedWallet<T>(
	wallet: IStoppedWallet,
	work: (dbPath: string, binding: IFinalWalletBinding, secret: Buffer) => T
): T {
	const { mnemonic, dataDir } = wallet;
	const network = finalNetworkNamed(wallet.network);
	if (!network)
		throw new BeignetError(
			'INVALID_PARAMS',
			`No wallet on ${wallet.network} can hold assets`
		);
	const dbPath = path.join(dataDir, `${network.name}.db`);
	if (!nodeFs().existsSync(dbPath))
		throw new BeignetError('NO_WALLET', `There is no wallet at ${dbPath}`);
	const lock = path.join(dataDir, `${network.name}.lock`);
	try {
		acquireInstanceLock(lock, { reclaimForeignHost: true });
	} catch (error) {
		throw error instanceof InstanceLockError
			? new BeignetError('INSTANCE_ALREADY_RUNNING', error.message)
			: error;
	}
	try {
		const seed = mnemonicToSeedSync(mnemonic);
		const keys = finalNodeKeysFromSeed(network, seed);
		return work(
			dbPath,
			{
				network: network.name,
				assetConversion: true,
				nodeId: keys.nodePublicKey.toString('hex'),
				encryptionKey: deriveStorageKey(seed)
			},
			keys.nodePrivateKey
		);
	} catch (error) {
		throw walletRefusal(error);
	} finally {
		releaseInstanceLock(lock);
	}
}

/** `beignet wallet upgrade`. */
export function upgradeStoppedWallet(wallet: IStoppedWallet): {
	upgraded: boolean;
} {
	return onStoppedWallet(wallet, (dbPath, binding, secret) => ({
		upgraded: upgradeWalletFile(dbPath, binding, secret, wallet)
	}));
}

/** `beignet wallet downgrade`. */
export function downgradeStoppedWallet(wallet: IStoppedWallet): {
	downgraded: boolean;
} {
	return onStoppedWallet(wallet, (dbPath, binding) =>
		sqlite().downgradeFinalWallet(dbPath, binding)
	);
}
