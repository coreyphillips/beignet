/**
 * The network of a final wallet, as one record per network. A wallet seals
 * its network in its identity when it is made, and final and asset code takes
 * what depends on it only from the record that identity names: the chain hash
 * of its digests and messages, the coin type of its keys, and the node's and
 * Electrum's name for the network. `open_channel2` alone carries the node's own
 * chain hash, which the daemon makes from the same name.
 *
 * The key helpers at the end are the only ones final and asset code calls.
 * They take the record, so no caller can spell a coin type.
 */
import type { BIP32Interface } from 'bip32';
import type { EElectrumNetworks } from '../../types/electrum';
import {
	BITCOIN_CHAIN_HASH,
	REGTEST_CHAIN_HASH,
	SIGNET_CHAIN_HASH,
	TESTNET_CHAIN_HASH
} from '../chain/hashes';
import { Network } from '../invoice/types';
import {
	deriveChannelKeys,
	deriveLightningKeys,
	deriveLightningKeysFromSeed,
	LnCoinType,
	type IChannelKeys,
	type ILightningKeysFromSeed
} from '../keys/wallet-keys';

export interface IFinalWalletNetwork {
	/** The name the identity seals, which also names the wallet's files. */
	readonly name: 'mainnet' | 'testnet' | 'regtest' | 'signet';
	readonly network: Network;
	/** In the byte order of the BOLT messages. */
	readonly chainHash: Buffer;
	/** Every key of the wallet is under m/1017'/coinType'. */
	readonly coinType: number;
	readonly electrumNetwork: `${EElectrumNetworks}`;
	/** Whether the engine can check this network's block headers, which the proof of an asset funding needs. */
	readonly checksHeaders: boolean;
}

const REGTEST: IFinalWalletNetwork = Object.freeze({
	name: 'regtest',
	network: Network.REGTEST,
	chainHash: REGTEST_CHAIN_HASH,
	coinType: LnCoinType.REGTEST,
	electrumNetwork: 'bitcoinRegtest',
	checksHeaders: true
});
const MAINNET: IFinalWalletNetwork = Object.freeze({
	name: 'mainnet',
	network: Network.MAINNET,
	chainHash: BITCOIN_CHAIN_HASH,
	coinType: LnCoinType.BITCOIN,
	electrumNetwork: 'bitcoin',
	checksHeaders: false
});
const NETWORKS: readonly IFinalWalletNetwork[] = [
	REGTEST,
	MAINNET,
	Object.freeze({
		name: 'testnet',
		network: Network.TESTNET,
		chainHash: TESTNET_CHAIN_HASH,
		coinType: LnCoinType.TESTNET,
		electrumNetwork: 'bitcoinTestnet',
		checksHeaders: false
	}),
	Object.freeze({
		name: 'signet',
		network: Network.SIGNET,
		chainHash: SIGNET_CHAIN_HASH,
		coinType: LnCoinType.SIGNET,
		electrumNetwork: 'bitcoinSignet',
		checksHeaders: false
	})
];

/**
 * Whether a generation 6 wallet may run on mainnet. Off: a final wallet is
 * refused on every network but regtest. Tests turn it on to drive a mainnet
 * wallet over a fake chain; nothing else may, and the package does not
 * export it.
 */
export const mainnetFinalWallets = { enabled: false };

/** The one gate: whether a wallet of this generation may run on this network. */
export function admitsFinalNetwork(
	generation: number,
	name: string | undefined
): boolean {
	return (
		name === REGTEST.name ||
		(name === MAINNET.name && generation === 6 && mainnetFinalWallets.enabled)
	);
}

export function finalNetworkNamed(
	name: string | undefined
): IFinalWalletNetwork | undefined {
	return NETWORKS.find((n): boolean => n.name === name);
}

/** The record a sealed identity, [generation, nodeId, network], names. */
export function finalNetworkOfIdentity(identity: string): IFinalWalletNetwork {
	const network = finalNetworkNamed(JSON.parse(identity)[2]);
	if (!network) throw new Error('Invalid final wallet network');
	return network;
}

export function admitsFinalIdentity(identity: string): boolean {
	const [generation, , name] = JSON.parse(identity);
	return admitsFinalNetwork(generation, name);
}

/**
 * How the file of a wallet's unfinished creation names its network: not at
 * all for regtest, so that file stays as every release wrote it.
 */
export function pendingNetworkField(network: IFinalWalletNetwork): {
	network?: IFinalWalletNetwork['name'];
} {
	return network === REGTEST ? {} : { network: network.name };
}

/** The network of such a file, or undefined for a name that is never written there. */
export function pendingFinalNetwork(file: {
	network?: string;
}): IFinalWalletNetwork | undefined {
	if (!('network' in file)) return REGTEST;
	const named = finalNetworkNamed(file.network);
	return named === REGTEST ? undefined : named;
}

/**
 * A symbol-keyed value on a wallet's store and on its opening signer, not a
 * declared member, so it stays out of the public types. The node's fenced
 * view of a store hands it out as it is.
 */
const networkKey = Symbol('final-wallet-network');

/** Called once, where the holder is opened with the wallet's identity. */
export function bindFinalNetwork(holder: object, identity: string): void {
	Object.defineProperty(holder, networkKey, {
		value: finalNetworkOfIdentity(identity)
	});
}

/**
 * The network of the wallet a store or an opening signer belongs to. A holder
 * without an identity is an ordinary store about to be refused, or a test's
 * double. While the gate admits one network it is that one; with two there is
 * no right answer.
 */
export function finalNetworkOf(holder?: object): IFinalWalletNetwork {
	const bound = (
		holder as { [networkKey]?: IFinalWalletNetwork } | undefined
	)?.[networkKey];
	if (bound) return bound;
	if (mainnetFinalWallets.enabled)
		throw new Error('No final wallet identity names a network here');
	return REGTEST;
}

/**
 * One wallet's choice, so it is kept on that wallet's store and chain backend
 * and not in the record, which every wallet of the network shares.
 */
const rulesKey = Symbol('mainnet-rules-on-regtest');

/** Run a regtest wallet under mainnet's rules, for tests (`mainnetRulesOnRegtest`). */
export function turnOnMainnetRules(holder: object): void {
	if (finalNetworkOf(holder) !== REGTEST)
		throw new Error('Only a regtest wallet can turn on the rules of mainnet');
	Object.defineProperty(holder, rulesKey, { value: true });
}

/**
 * Whether a final wallet runs under mainnet's rules, asked of its store or
 * its chain backend: on every network but regtest, and on regtest where a
 * test turned them on. An ordinary wallet's store has no answer once the gate
 * admits two networks, as for finalNetworkOf.
 */
export function underMainnetRules(holder?: object): boolean {
	return (
		finalNetworkOf(holder) !== REGTEST ||
		(holder as { [rulesKey]?: true } | undefined)?.[rulesKey] === true
	);
}

/** Give a wallet's chain backend the network and the rules of its store, so the two cannot disagree. */
export function bindFinalBackend(store: object, backend: object): void {
	const network = finalNetworkOf(store);
	Object.defineProperty(backend, networkKey, { value: network });
	if (network === REGTEST && underMainnetRules(store))
		turnOnMainnetRules(backend);
}

/** Whether a chain hash is that of a network final wallets may run on. */
export function isFinalChainHash(hash: Buffer): boolean {
	return NETWORKS.some(
		(n): boolean => admitsFinalNetwork(6, n.name) && n.chainHash.equals(hash)
	);
}

/** Whether the engine can check the headers an Electrum server of this network serves. */
export function checksElectrumHeaders(electrumNetwork: string): boolean {
	return NETWORKS.some(
		(n): boolean => n.electrumNetwork === electrumNetwork && n.checksHeaders
	);
}

export function finalNodeKeys(
	network: IFinalWalletNetwork,
	root: BIP32Interface
): ILightningKeysFromSeed {
	return deriveLightningKeys(root, network.coinType);
}

export function finalNodeKeysFromSeed(
	network: IFinalWalletNetwork,
	seed: Buffer
): ILightningKeysFromSeed {
	return deriveLightningKeysFromSeed(seed, network.coinType);
}

export function finalChannelKeys(
	network: IFinalWalletNetwork,
	root: BIP32Interface,
	index: number
): IChannelKeys {
	return deriveChannelKeys(root, network.coinType, index);
}
