import { mnemonicToSeedSync } from 'bip39';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { nodeStorageView } from '../../../src/cli/node-storage-view';
import type { IAuxiliaryDualFunding } from '../../../src/lightning/channel/asset-opening-provider';
import type { FeatureFlags } from '../../../src/lightning/features/flags';
import { bip32RootFromSeed } from '../../../src/lightning/keys/wallet-keys';
import { LightningNode } from '../../../src/lightning/node/lightning-node';
import type {
	IFeeEstimator,
	IFundingProvider
} from '../../../src/lightning/node/types';
import { bindFinalDaemonView } from '../../../src/lightning/storage/final-daemon-admission';
import { SqliteStorage } from '../../../src/lightning/storage/sqlite-storage';
import { TestChain, TestChainBackend } from './auxiliary-chain';
import { referenceProvider } from './auxiliary-pair';
import {
	generateFinalGeneration,
	type FinalGeneration
} from './final-generation';
import { fixtureNetwork } from './final-network';
import type { IReleasedFinal } from './released-final';

/**
 * The six conversion members of step 3b: step 3a's three terms calls and
 * step 3b's three planner calls.
 */
export const CONVERSION_3B_MEMBERS = [
	'conversionTerms',
	'verifyConversionTerms',
	'abandonConversion',
	'proposeConversion',
	'describeConversion',
	'prepareConversion'
] as const;

/** The three signing members of #2151 Step 4b (contract section 9.3). */
export const CONVERSION_SIGNING_MEMBERS = [
	'signConversionExits',
	'verifyConversionExits',
	'retainConversionExits'
] as const;

/** The funding member of #2151 Step 4c1 (contract section 4). */
export const CONVERSION_FUNDING_MEMBERS = ['signConversionFunding'] as const;

/**
 * The lock members of #2151 Step 5a (contract section 8): members 11 and
 * 12, Step 5b's member 13, the host's retraction (5b contract 6.5), and
 * Step 6a's member 14, the host's revert (6a contract section 4, v1.1
 * item 16).
 */
export const CONVERSION_LOCK_MEMBERS = [
	'verifyConversionFunding',
	'confirmConversionFunding',
	'retractConversionFunding',
	'revertConversionFunding'
] as const;

/** The cancel member of #2151 Step 6c1 (contract section 1): member 15. */
export const CONVERSION_CANCEL_MEMBERS = ['signConversionCancel'] as const;

/**
 * The fifteen conversion members of a host, which
 * completeAssetConversionHost requires beside its version and margin
 * since Step 6c1 (6c1 contract section 1; fourteen since Step 6a, 6a
 * contract section 4; thirteen since Step 5b, contract 6.5; ten since Step
 * 4c1, contract section 4; nine since Step 4b, contract 9.5). On a base
 * before 6c1 the fifteenth is an extra member, which no gate reads.
 */
export const CONVERSION_HOST_MEMBERS = [
	...CONVERSION_3B_MEMBERS,
	...CONVERSION_SIGNING_MEMBERS,
	...CONVERSION_FUNDING_MEMBERS,
	...CONVERSION_LOCK_MEMBERS,
	...CONVERSION_CANCEL_MEMBERS
] as const;

/** Every key of the conversion surface: the six members, the version and the margin. */
export const CONVERSION_HOST_KEYS = [
	...CONVERSION_HOST_MEMBERS,
	'assetConversionVersion',
	'conversionFeerateMarginPerKw'
] as const;

const callbacks = [
	'contribution',
	'abandon',
	'propose',
	'describe',
	'prepare',
	'signExits',
	'verifyExits',
	'signFunding',
	'confirmFunding',
	'retractFunding',
	'recoverOutput',
	'recoverHtlc',
	'outputRecoveryReceipt',
	'restoreOutputReceipt',
	'proposeSplice',
	'spliceContribution',
	'abandonSplice',
	'describeSplice',
	'prepareSplice',
	'signSpliceExits',
	'verifySpliceExits',
	'retainSpliceExits',
	'signSpliceFunding',
	'verifySpliceFunding',
	'confirmSpliceFunding',
	'retractSpliceFunding',
	'signAssetUpdateViews',
	'signAssetUpdateHtlcs',
	'verifyAssetUpdateViews',
	'retainAssetUpdateViews',
	'retainAssetUpdatePeerViews',
	...CONVERSION_HOST_MEMBERS
];

/**
 * A stub host that passes completeAssetOpeningHost, completeAssetSpliceHost,
 * completeAssetSpliceRecoveryHost and completeAssetConversionHost, and is
 * never asked to act. Every callback records its name and throws, so a test
 * sees any call. `without` leaves out one key, or several: any callback,
 * `assetConversionVersion` or `conversionFeerateMarginPerKw`.
 */
export function completeRecoveryHost(
	calls: string[] = [],
	without?: string | readonly string[]
): IAuxiliaryDualFunding {
	const left = new Set<string>(
		without === undefined
			? []
			: typeof without === 'string'
			? [without]
			: without
	);
	return {
		version: 1,
		assetSpliceRecoveryVersion: 1,
		...(!left.has('assetConversionVersion') && { assetConversionVersion: 1 }),
		...(!left.has('conversionFeerateMarginPerKw') && {
			conversionFeerateMarginPerKw: 0
		}),
		...Object.fromEntries(
			callbacks
				.filter((name) => !left.has(name))
				.map((name) => [
					name,
					() => {
						calls.push(name);
						throw new Error('Stub asset host was asked to ' + name);
					}
				])
		)
	} as unknown as IAuxiliaryDualFunding;
}

export interface IFinalTestNode {
	node: LightningNode;
	db: SqliteStorage;
	calls: string[];
	errors: string[];
	close(): void;
}

/**
 * This side's exit for the time limit of a payment waits until the peer has
 * spoken (#2434, `final-exit-peer-word.test.ts`). Here every peer did so long
 * ago. An earlier release has no such wait.
 */
export function peersHaveSpoken(node: LightningNode): void {
	const { finalTransport } = node.getChannelManager() as unknown as {
		finalTransport?: { heardAt?: (id: string) => number };
	};
	if (finalTransport?.heardAt) finalTransport.heardAt = (): number => 0;
}

/** Makes a node's funding provider over the node's own chain. */
export type ProviderOf = (
	chain: TestChain,
	backend: TestChainBackend
) => IFundingProvider;

/**
 * A LightningNode over a final wallet, adapted from the factory of
 * dual-funded-assets-open.test.ts. Pass `wallet` to run a node over an
 * existing store (its seed and mnemonic), otherwise a fresh wallet of
 * `generation` is enrolled.
 */
export function finalTestNode(
	generation: FinalGeneration,
	options: {
		host?: IAuxiliaryDualFunding | null;
		wallet?: { db: SqliteStorage; mnemonic: string };
		localFeatures?: FeatureFlags;
		/** #2187 Step 3a: more fields of `auxiliaryChannels` (valueIncomingHtlc, for instance). Opt-in. */
		auxiliary?: Record<string, unknown>;
		/** #2187 Step 5a: the node's `beforeRestore`, called before it restores. Opt-in. */
		beforeRestore?: (node: LightningNode) => void;
		/** #2239, opt-in: the node's funding provider, in place of the stub. */
		provider?: ProviderOf;
		/** #2359, opt-in: no `auxiliaryChannels` at all, a wallet without asset channels. */
		withoutAssets?: boolean;
		/** Opt-in: `wallet` is an ordinary one, and so is its node. */
		ordinary?: boolean;
		/** Opt-in: the chain that the node is on, in place of a new one. */
		chain?: TestChain;
		/** Opt-in: the peers that the node's operator names. */
		finalChannelPeers?: string[];
		/** Opt-in: the node's fee estimator, which it has none of otherwise. */
		feeEstimator?: IFeeEstimator;
		/** Opt-in: an earlier release that runs the node over `wallet`, a store of its own. */
		release?: IReleasedFinal;
		/** Opt-in: enable BOLT 1 peer storage on this node. */
		peerStorageEnabled?: boolean;
		/** Opt-in: recovery journal config on this node. */
		recovery?: NonNullable<
			Parameters<typeof LightningNode.fromMnemonic>[1]
		>['recovery'];
	} = {}
): IFinalTestNode {
	const release = options.release ?? {
		LightningNode,
		bindFinalDaemonView,
		nodeStorageView
	};
	const dir = mkdtempSync(join(tmpdir(), 'asset-conversion-node-'));
	let db: SqliteStorage, mnemonic: string;
	if (options.wallet) ({ db, mnemonic } = options.wallet);
	else {
		const fresh = generateFinalGeneration(generation);
		mnemonic = fresh.mnemonic;
		db = SqliteStorage.createFinalWallet(
			join(dir, 'lightning.db'),
			fresh.binding
		);
	}
	const seed = mnemonicToSeedSync(mnemonic);
	const storage = release.nodeStorageView(db) as SqliteStorage;
	const chain = options.chain ?? new TestChain();
	const chainBackend = new TestChainBackend(chain);
	const calls: string[] = [];
	const unexpected = async (): Promise<never> => {
		calls.push('unexpected funding call');
		throw Error('Funding is not part of this test');
	};
	const fundingProvider: IFundingProvider = options.provider?.(
		chain,
		chainBackend
	) ?? {
		buildFundingTransaction: unexpected,
		broadcastTransaction: async (hex) => chainBackend.broadcastTransaction(hex),
		resolveFinalOpeningInputs: unexpected,
		supportsFixedOutputFees: () => true,
		// #2187 Step 6c2 (section 10): the forward worlds test forwards, not
		// coins; a refusal case sets its own number (readyAt).
		sponsorCoinsReady: (): number => 1_000_000
	};
	if (!options.ordinary)
		release.bindFinalDaemonView(
			storage,
			bip32RootFromSeed(seed),
			fundingProvider,
			chainBackend
		);
	const host =
		options.host === undefined ? completeRecoveryHost(calls) : options.host;
	const node = release.LightningNode.fromMnemonic(mnemonic, {
		network: fixtureNetwork().network,
		coinType: fixtureNetwork().coinType,
		seed,
		storage,
		chainBackend,
		fundingProvider,
		peerStorageEnabled: options.peerStorageEnabled ?? false,
		...(options.recovery && { recovery: options.recovery }),
		...(options.finalChannelPeers && {
			finalChannelPeers: options.finalChannelPeers
		}),
		...(options.feeEstimator && { feeEstimator: options.feeEstimator }),
		...(options.localFeatures && { localFeatures: options.localFeatures }),
		...(!(options.withoutAssets || options.ordinary) && {
			auxiliaryChannels: {
				provider: referenceProvider(),
				resolveIncoming: (): undefined => undefined,
				...(host && { dualFunding: host }),
				...options.auxiliary
			}
		}),
		...(options.beforeRestore && { beforeRestore: options.beforeRestore })
	});
	peersHaveSpoken(node);
	const errors: string[] = [];
	node.getChannelManager().on('error', (_id, message) => errors.push(message));
	return {
		node,
		db,
		calls,
		errors,
		close() {
			node.destroy();
			chainBackend.close();
			if (!options.wallet) db.close();
			rmSync(dir, { recursive: true, force: true });
		}
	};
}

/** The transport supplies these init vectors before delivering channel messages. */
export function announce(node: LightningNode, remote: FeatureFlags): void {
	(node as unknown as { peerInitFeatures(): FeatureFlags }).peerInitFeatures =
		() => remote;
}
