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
import { networks, type Network as AddressFormat } from 'bitcoinjs-lib';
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
	/** How an address is written there. */
	readonly addresses: AddressFormat;
	/**
	 * The easiest target a header may claim in the proof of an asset funding, in
	 * the compact form of a header. Absent where the engine has no rule for
	 * headers, so that no funding is proved there.
	 */
	readonly headerFloor?: number;
	/**
	 * Under mainnet's rules, the most that the fee wallet's coins pay for the
	 * way out of an asset channel, whose payments have no worth in sats here:
	 * `claim` sats for one claim with its raises, and for all of them and the
	 * commitment's child together `payment` more for each payment open in it, up
	 * to `channel`.
	 */
	readonly assetFeeCaps?: {
		readonly claim: number;
		readonly payment: number;
		readonly channel: number;
	};
	/**
	 * Under mainnet's rules, the most sats that one final channel holds, both
	 * sides together. It keeps a channel from growing, and never from shrinking,
	 * from closing or from the way back to bitcoin, whatever a side adds there.
	 *
	 * A release that lowers it has more to do. After a restart an asset splice
	 * asks again, also one whose signing has begun, and a refusal there would
	 * leave it without an end: that release asks only before the signing.
	 */
	readonly channelCap?: number;
	/**
	 * Whether a channel can be opened with an asset in it. Where it cannot, a
	 * channel opens with bitcoin and is switched to the asset: the engine
	 * proves the funding of a switch, and not that of such an opening.
	 */
	readonly directAssetOpenings?: boolean;
}

const ASSET_FEE_CAPS = Object.freeze({
	claim: 25_000,
	payment: 15_000,
	channel: 265_000
});
const CHANNEL_CAP = 1_000_000;

/** The target of every regtest header. */
export const REGTEST_HEADER_TARGET = 0x207fffff;

/** Under the rules for real blocks no reorganisation reaches a block with this many on it. */
export const DEEP_BLOCKS = 144;

/**
 * An eighth of the difficulty in force when this was written: eight times the
 * target of block 981,792 (0x170238da, difficulty 126.67 T). A made-up header
 * costs at least this much work. Every proof stops once the network's own
 * difficulty is below it, so a release lowers it well before that; the largest
 * fall from a peak so far is 45%, in 2021. A release may raise it only as far
 * as the block of every funding still in use passes, today any since 697,536,
 * and every block the wallet host asks about: any since taproot is active, of
 * which 711,648 has the least difficulty, 22.34 T.
 */
const MAINNET_HEADER_FLOOR = 0x1711c6d0;

const REGTEST: IFinalWalletNetwork = Object.freeze({
	name: 'regtest',
	network: Network.REGTEST,
	chainHash: REGTEST_CHAIN_HASH,
	coinType: LnCoinType.REGTEST,
	electrumNetwork: 'bitcoinRegtest',
	addresses: networks.regtest,
	headerFloor: REGTEST_HEADER_TARGET,
	assetFeeCaps: ASSET_FEE_CAPS,
	channelCap: CHANNEL_CAP,
	directAssetOpenings: true
});
const MAINNET: IFinalWalletNetwork = Object.freeze({
	name: 'mainnet',
	network: Network.MAINNET,
	chainHash: BITCOIN_CHAIN_HASH,
	coinType: LnCoinType.BITCOIN,
	electrumNetwork: 'bitcoin',
	addresses: networks.bitcoin,
	headerFloor: MAINNET_HEADER_FLOOR,
	assetFeeCaps: ASSET_FEE_CAPS,
	channelCap: CHANNEL_CAP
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
		addresses: networks.testnet
	}),
	Object.freeze({
		name: 'signet',
		network: Network.SIGNET,
		chainHash: SIGNET_CHAIN_HASH,
		coinType: LnCoinType.SIGNET,
		electrumNetwork: 'bitcoinSignet',
		// Its addresses are written as testnet's.
		addresses: networks.testnet
	})
];

/**
 * Whether a generation 6 wallet may run on mainnet. Off: a final wallet is
 * refused on every network but regtest. Tests turn it on to drive a mainnet
 * wallet over a fake chain; nothing else may, and the package does not
 * export it.
 *
 * Once a release has it on, no later one may turn it off. Such a release would
 * refuse to open the wallets made in between, and nobody would watch their
 * channels. The brake is the record's `channelCap`: a release that lowers it
 * keeps channels from opening and growing. What else it has to do is said there.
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

/**
 * Whether whoever makes a wallet on this network has to accept first that its
 * channels are lost with its folder: wherever its coins have a worth.
 */
export function asksForConsent(network: IFinalWalletNetwork): boolean {
	return network !== REGTEST;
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

const rulesTurnedOn = (holder?: object): boolean =>
	(holder as { [rulesKey]?: true } | undefined)?.[rulesKey] === true;

/**
 * Whether a final wallet runs under mainnet's rules, asked of its store or
 * its chain backend: on every network but regtest, and on regtest where a
 * test turned them on. An ordinary wallet's store has no answer once the gate
 * admits two networks, as for finalNetworkOf.
 */
export function underMainnetRules(holder?: object): boolean {
	return finalNetworkOf(holder) !== REGTEST || rulesTurnedOn(holder);
}

/**
 * Under mainnet's rules, the most payments that each side of an asset channel
 * may have open, so that each has its part of what the wallet's coins pay.
 */
export function mostAssetPayments(store: object): number {
	const caps = finalNetworkOf(store).assetFeeCaps;
	return caps && underMainnetRules(store)
		? Math.floor((caps.channel - caps.claim) / caps.payment / 2)
		: Infinity;
}

/**
 * Why a final channel of this wallet may not come to hold `capacity` sats,
 * or null. `now` is what it holds already.
 */
export function finalCapacityRefusal(
	store: object,
	capacity: bigint,
	now = 0n
): string | null {
	const { channelCap } = finalNetworkOf(store);
	return channelCap !== undefined &&
		underMainnetRules(store) &&
		capacity > BigInt(channelCap) &&
		capacity > now
		? `A final channel holds at most ${channelCap} sats, and this one would hold ${capacity}`
		: null;
}

/** The sats that still fit in a final channel that holds `now`, or undefined without a cap. */
export function finalChannelRoom(
	store: object,
	now: bigint
): bigint | undefined {
	const { channelCap } = finalNetworkOf(store);
	if (channelCap === undefined || !underMainnetRules(store)) return undefined;
	return now < BigInt(channelCap) ? BigInt(channelCap) - now : 0n;
}

/** Give a wallet's chain backend the network and the rules of its store, so the two cannot disagree. */
export function bindFinalBackend(store: object, backend: object): void {
	const network = finalNetworkOf(store);
	Object.defineProperty(backend, networkKey, { value: network });
	if (network === REGTEST && underMainnetRules(store))
		turnOnMainnetRules(backend);
}

/**
 * Mark another view of a store like the store, so that whoever holds only the
 * view asks for the right network and rules. An ordinary wallet's store has
 * no mark, and its view gets none.
 */
export function markFinalView(store: object, view: object): void {
	if (networkKey in store) bindFinalBackend(store, view);
}

/** Whether a chain hash is that of a network final wallets may run on. */
export function isFinalChainHash(hash: Buffer): boolean {
	return NETWORKS.some(
		(n): boolean => admitsFinalNetwork(6, n.name) && n.chainHash.equals(hash)
	);
}

/** How a chain backend proves an asset funding. */
export interface IFundingProofRule {
	/** By the rules for real blocks, or by regtest's own. */
	realBlocks: boolean;
	headerFloor: number;
}

/**
 * The rule for the backend's Electrum network, or undefined where no funding
 * is proved: a network that no final wallet may run on, one without a floor,
 * or another than its wallet's.
 */
export function fundingProofRule(
	backend: object,
	electrumNetwork: string
): IFundingProofRule | undefined {
	const network = NETWORKS.find(
		(n): boolean => n.electrumNetwork === electrumNetwork
	);
	const bound = (backend as { [networkKey]?: IFinalWalletNetwork })[networkKey];
	if (
		!network?.headerFloor ||
		!admitsFinalNetwork(6, network.name) ||
		(bound && bound !== network)
	)
		return undefined;
	return {
		// Not underMainnetRules, which has no answer for a backend that was never
		// bound to a store once the gate admits two networks.
		realBlocks: network !== REGTEST || rulesTurnedOn(backend),
		headerFloor: network.headerFloor
	};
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
