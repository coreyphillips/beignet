/**
 * The whole life of a generation 6 wallet's channels, in parts, on the
 * fixtures' network (final-network.ts): opened over the wire, paid both ways,
 * spliced, converted both ways, restarted, repaired, closed together, and
 * claimed from every commitment, also with data that is older than it. A fake
 * chain judges each exit and claim.
 *
 * Every part runs while a key of another network's coin type throws. A new
 * call for a key that no part reaches fails the last check: extend a part.
 */
import crypto from 'crypto';
import path from 'path';
import type { BIP32Interface } from 'bip32';
import { mnemonicToSeedSync } from 'bip39';
import { payments, Transaction } from 'bitcoinjs-lib';
import { expect } from 'chai';
import { finalWalletBinding } from '../../../src/cli/final-wallet-init';
import {
	finalChannelOutputClaims,
	type IFinalOutputClaim
} from '../../../src/lightning/chain/final-output-claims';
import type {
	IAssetOpenDescription,
	IAssetOpenExit,
	IAssetOpenFunding,
	IAssetOpenPlan,
	IAuxiliaryDualFunding
} from '../../../src/lightning/channel/asset-opening-provider';
import type { AssetUpdateChange } from '../../../src/lightning/channel/asset-splice-update-provider';
import { deriveV2ChannelId } from '../../../src/lightning/channel/validation';
import { getPublicKey } from '../../../src/lightning/crypto/ecdh';
import {
	randomBytes as engineRandomBytes,
	sha256
} from '../../../src/lightning/crypto/provider';
import { FeatureFlags } from '../../../src/lightning/features/flags';
import { bip32RootFromSeed } from '../../../src/lightning/keys/wallet-keys';
import {
	decodeAcceptChannel2Message,
	decodeOpenChannel2Message
} from '../../../src/lightning/message/dual-funding';
import { MessageType } from '../../../src/lightning/message/types';
import type {
	IFeeEstimator,
	IFundingProvider
} from '../../../src/lightning/node/types';
import { createTaprootFundingScript } from '../../../src/lightning/script/funding-taproot';
import type { FinalFundingWitnessSigner } from '../../../src/lightning/storage/final-opening-funding';
import type { IFinalSimpleCloseState } from '../../../src/lightning/storage/final-simple-close';
import { provesFinalDataLoss } from '../../../src/lightning/storage/final-data-loss';
import type { IFinalWalletBinding } from '../../../src/lightning/storage/final-wallet-format';
import { SqliteStorage } from '../../../src/lightning/storage/sqlite-storage';
import { ecc } from '../../../src/utils/ecc';
import { closed, run, start as startClose } from './asset-close-run';
import {
	announce,
	completeRecoveryHost,
	finalTestNode,
	type IFinalTestNode,
	type ProviderOf
} from './asset-conversion-node';
import {
	electrumScriptHash,
	TestChain,
	type TestChainBackend
} from './auxiliary-chain';
import {
	assetTypePair,
	keepFile,
	plainTypePair,
	scratch,
	type Scratch
} from './channel-type-pairs';
import {
	assetRound,
	exitOf,
	HTLC_ASSET_ID,
	plainRounds,
	type ITypeDevice
} from './channel-type-record';
import { withFixedMnemonics } from './claim-goldens';
import {
	adoptBoth,
	assetEraSplice,
	convertAgain,
	eraSplice,
	expectPayment,
	lockRun,
	observeAssetChild,
	settleLong,
	type IAssetEraChild,
	type ILockRun
} from './conversion-lock';
import {
	conversionInit,
	conversionPair,
	STUB_COIN,
	stubCoinKey
} from './conversion-managers';
import { feedOf, removeRows } from './conversion-restore';
import {
	finalGenerationFlags,
	generateFinalGeneration
} from './final-generation';
import {
	enterNetwork,
	fixtureNetwork,
	fixtureRecord,
	keySites,
	records,
	watchNetwork,
	type FixtureNetworkName
} from './final-network';
import { plainUpdates } from './final-plain-wire';
import { walletSigner, type Side } from './final-update-pair';
import { installRecordSplice, RECORD_SPLICE } from './record-splice-host';
import type { IReleasedFinal } from './released-final';

/** A wallet's file and what opens it. */
export interface ILifeWallet {
	file: string;
	mnemonic: string;
	binding: IFinalWalletBinding;
	root: BIP32Interface;
	store: SqliteStorage;
	/** An ordinary wallet, which an ordinary node runs. */
	ordinary?: boolean;
	/** An earlier release, which opens it and runs its node from the next start on. */
	release?: IReleasedFinal;
	/** Close the file, do `meanwhile` with it, and open it again from the words. */
	reopen(meanwhile?: () => void): SqliteStorage;
}

function lifeWallet(s: Scratch, release?: IReleasedFinal): ILifeWallet {
	const { mnemonic, binding } = release
		? release.generateFinalDaemonWallet(...finalGenerationFlags(6))
		: generateFinalGeneration(6);
	const { SqliteStorage: Storage } = release ?? { SqliteStorage };
	const file = path.join(s.dir(), fixtureNetwork().name + '.db');
	const wallet: ILifeWallet = {
		file,
		mnemonic,
		binding: finalWalletBinding(mnemonic, 6, fixtureRecord()),
		root: bip32RootFromSeed(mnemonicToSeedSync(mnemonic)),
		store: Storage.createFinalWallet(file, binding),
		reopen(meanwhile): SqliteStorage {
			wallet.store.close();
			meanwhile?.();
			wallet.store = Storage.openFinalWallet(file, wallet.binding);
			return wallet.store;
		}
	};
	s.closing((): void => wallet.store.close());
	return wallet;
}

export interface IWireMessage {
	from: 0 | 1;
	type: number;
	payload: Buffer;
}

/** One of two live nodes. */
export interface ILifeSide {
	coin?: Transaction;
	provider?: Partial<IFundingProvider>;
	host?: IAuxiliaryDualFunding;
	/** More fields of the node's `auxiliaryChannels`, beside the host. */
	auxiliary?: Record<string, unknown>;
	/** A regtest wallet under mainnet's rules (`mainnetRulesOnRegtest`). */
	rules?: boolean;
	feeEstimator?: IFeeEstimator;
	/** No host for asset channels, and the peers its operator names, by the ID of the other side. */
	peers?: (other: string) => string[];
	/** The value of the coin that funds the plain channels of `plainNodes`, in sats. */
	funds?: number;
	/** An earlier release, which runs this side's wallet and node. */
	release?: IReleasedFinal;
	/** An existing wallet, in place of a new one. */
	wallet?: ILifeWallet;
	/** The chain of this side, which then outlives a restart. Otherwise each node gets a new one. */
	chain?: TestChain;
	/** Enable BOLT 1 peer storage on this side. */
	peerStorageEnabled?: boolean;
	/** Recovery journal configuration on this side. */
	recovery?: NonNullable<Parameters<typeof finalTestNode>[1]>['recovery'];
}

/** Two nodes over two wallets, each with a chain of its own, and the wire between them. */
export interface ILiveNodes {
	wallets: [ILifeWallet, ILifeWallet];
	nodes: [IFinalTestNode, IFinalTestNode];
	chains: [TestChain, TestChain];
	backends: [TestChainBackend, TestChainBackend];
	sent: IWireMessage[];
	/** Deliver in order until the wire is idle, or until `stop` says so. */
	pump(stop?: () => boolean): Promise<void>;
	/** Lose what is in flight and take both nodes through a reconnect. */
	reconnect(): void;
	/** Stop node i and start another over its wallet, opened again from its file. */
	restart(i: 0 | 1): void;
	close(): void;
}

const tick = (): Promise<void> =>
	new Promise<void>((done): NodeJS.Immediate => setImmediate(done));

export function liveNodes(s: Scratch, sides: readonly ILifeSide[]): ILiveNodes {
	const wallets = sides.map(
		({ release, wallet }): ILifeWallet => wallet ?? lifeWallet(s, release)
	) as [ILifeWallet, ILifeWallet];
	const chains: TestChain[] = [];
	const backends: TestChainBackend[] = [];
	const nodes: IFinalTestNode[] = [];
	const sent: IWireMessage[] = [];
	const provider =
		(i: 0 | 1): ProviderOf =>
		(chain, backend): IFundingProvider => {
			chains[i] = chain;
			backends[i] = backend;
			for (const { coin } of sides) if (coin) chain.seed(coin);
			// The node reads a v2 input's coin through listUnspent.
			Object.assign(backend, {
				listUnspent: async (hash: string): Promise<unknown[]> =>
					chain
						.history(hash)
						.flatMap(({ txid, height }): unknown[] =>
							chain
								.transaction(txid)!
								.outs.flatMap((out, outputIndex): unknown[] =>
									electrumScriptHash(out.script) === hash &&
									chain.output(txid, outputIndex)
										? [{ txid, outputIndex, height, valueSat: out.value }]
										: []
								)
						)
			});
			const unexpected = async (): Promise<never> => {
				throw new Error('Unexpected funding call');
			};
			return {
				buildFundingTransaction: unexpected,
				broadcastTransaction: async (hex): Promise<string> =>
					backend.broadcastTransaction(hex),
				resolveFinalOpeningInputs: unexpected,
				supportsFixedOutputFees: (): boolean => true,
				sponsorCoinsReady: (): number => 1_000_000,
				...sides[i].provider
			};
		};
	const start = (i: 0 | 1): void => {
		const { store: db, mnemonic, ordinary } = wallets[i];
		const {
			host,
			auxiliary,
			rules,
			feeEstimator,
			peers,
			chain,
			peerStorageEnabled,
			recovery
		} = sides[i];
		const release = wallets[i].release ?? sides[i].release;
		if (rules) records().turnOnMainnetRules(db);
		nodes[i] = finalTestNode(6, {
			wallet: { db, mnemonic },
			provider: provider(i),
			...(ordinary && { ordinary }),
			...(chain && { chain }),
			...(host && { host }),
			...(auxiliary && { auxiliary }),
			...(peers && {
				withoutAssets: true,
				finalChannelPeers: peers(wallets[1 - i].binding.nodeId)
			}),
			...(feeEstimator && { feeEstimator }),
			...(release && { release }),
			...(peerStorageEnabled !== undefined && { peerStorageEnabled }),
			...(recovery && { recovery })
		});
		nodes[i].node.on('message:outbound', (_peer, type, payload): number =>
			sent.push({ from: i, type, payload: Buffer.from(payload) })
		);
	};
	const introduce = (): void => {
		for (const i of [0, 1])
			announce(
				nodes[1 - i].node,
				FeatureFlags.fromBuffer(nodes[i].node.getLocalFeatures().toBuffer())
			);
	};
	start(0);
	start(1);
	introduce();
	let delivered = 0;
	const each = (
		step: 'handlePeerDisconnected' | 'handlePeerReconnected'
	): void => {
		for (const [i, { node }] of nodes.entries())
			node.getChannelManager()[step](nodes[1 - i].node.getNodeId());
	};
	return {
		wallets,
		nodes: nodes as [IFinalTestNode, IFinalTestNode],
		chains: chains as [TestChain, TestChain],
		backends: backends as [TestChainBackend, TestChainBackend],
		sent,
		async pump(stop = (): boolean => false): Promise<void> {
			for (let idle = 0; idle < 6 && !stop(); ) {
				if (delivered === sent.length) {
					idle++;
					await tick();
					continue;
				}
				idle = 0;
				const m = sent[delivered++];
				nodes[1 - m.from].node.handlePeerMessage(
					nodes[m.from].node.getNodeId(),
					m.type,
					m.payload
				);
			}
		},
		reconnect(): void {
			delivered = sent.length;
			each('handlePeerDisconnected');
			each('handlePeerReconnected');
		},
		restart(i): void {
			nodes[i].close();
			wallets[i].reopen();
			start(i);
			introduce();
		},
		close(): void {
			for (const n of nodes) n.close();
		}
	};
}

/** What both nodes of an opening ask for. */
const AMOUNTS = {
	fundingSatoshis: 400_000n,
	fundingFeeratePerkw: 1000,
	commitmentFeeratePerkw: 1000
};

/** Two nodes that can open a plain channel, which side 0's one P2WPKH coin funds. */
export function plainNodes(
	s: Scratch,
	sides: readonly [ILifeSide?, ILifeSide?] = []
): ILiveNodes {
	const key = Buffer.alloc(32, 7);
	const script = payments.p2wpkh({ pubkey: getPublicKey(key) }).output!;
	const funds = sides[0]?.funds ?? 500_000;
	const coin = new Transaction();
	coin.addInput(Buffer.alloc(32, 9), 0);
	coin.addOutput(script, funds);
	const input = {
		prevTx: coin.toBuffer(),
		prevOutputIndex: 0,
		value: BigInt(funds),
		sequence: 0xfffffffd,
		signWitness: (): Buffer[] => {
			throw new Error('The final opening signs through its store');
		}
	};
	const signer =
		(
			sign: FinalFundingWitnessSigner
		): (() => Promise<FinalFundingWitnessSigner>) =>
		async (): Promise<FinalFundingWitnessSigner> =>
			sign;
	return liveNodes(s, [
		{
			coin,
			provider: {
				resolveFinalOpeningInputs: signer(walletSigner(key, 0, [])),
				selectDualFundingInputs: async (): Promise<{
					inputs: (typeof input)[];
					changeScript: Buffer;
				}> => ({ inputs: [input], changeScript: script })
			},
			...sides[0]
		},
		{
			provider: { resolveFinalOpeningInputs: signer((): Buffer[][] => []) },
			...sides[1]
		}
	]);
}

/** Two nodes that open a plain channel, side 0 asking for `amounts`. */
export async function openPlainChannel(
	s: Scratch,
	amounts: Partial<typeof AMOUNTS> = AMOUNTS,
	sides?: readonly [ILifeSide?, ILifeSide?]
): Promise<ILiveNodes> {
	const live = plainNodes(s, sides);
	live.nodes[0].node.openChannelV2(live.nodes[1].node.getNodeId(), {
		fundingSatoshis: AMOUNTS.fundingSatoshis,
		...amounts,
		finalTaproot: true
	});
	await live.pump();
	return live;
}

/**
 * Both managers get a peer manager that hands their messages to the wire and
 * knows the other's init, which a splice asks for. Without `provider` no
 * splice spends a coin of the wallet, so there is nothing to sign. Set again
 * after a restart. Returns the sides that asked for a new connection.
 */
export function connectManagers(
	live: ILiveNodes,
	provider: Partial<IFundingProvider> = {
		resolveFinalSpliceInputs:
			async (): Promise<FinalFundingWitnessSigner> =>
			(_tx, indices): Buffer[][] =>
				indices.map((): Buffer[] => [])
	}
): number[] {
	const asked: number[] = [];
	for (const i of [0, 1] as const) {
		const features = FeatureFlags.fromBuffer(
			live.nodes[1 - i].node.getLocalFeatures().toBuffer()
		);
		const manager = live.nodes[i].node.getChannelManager();
		manager.setFundingProvider(provider as IFundingProvider);
		Object.assign(manager, {
			peerManager: {
				getPeer: (): object => ({
					getRemoteInit: (): object => ({ features })
				}),
				sendToPeer: (_: string, type: number, payload: Buffer): void => {
					live.sent.push({ from: i, type, payload });
				},
				recyclePeer: (): void => {
					asked.push(i);
				}
			}
		});
	}
	return asked;
}

/**
 * A P2WPKH coin of `sats` that a splice-in spends, and the funding provider
 * that chooses and signs it: for `connectManagers`, and for the node that asks.
 */
export function spliceCoin(sats: number): {
	coin: Transaction;
	provider: Partial<IFundingProvider>;
} {
	const key = Buffer.alloc(32, 0x77);
	const script = payments.p2wpkh({ pubkey: getPublicKey(key) }).output!;
	const coin = new Transaction();
	coin.addInput(Buffer.alloc(32, 0x78), 0);
	coin.addOutput(script, sats);
	return {
		coin,
		provider: {
			selectSpliceInputs: async () => ({
				inputs: [
					{
						prevTx: coin.toBuffer(),
						prevOutputIndex: 0,
						value: BigInt(sats),
						sequence: 0xfffffffd,
						signWitness: (): Buffer[] => {
							throw new Error('The final splice signs through its store');
						}
					}
				],
				changeScript: script
			}),
			resolveFinalSpliceInputs:
				async (): Promise<FinalFundingWitnessSigner> =>
				(tx, indices, prevouts): Buffer[][] =>
					indices.length
						? walletSigner(key, indices[0], [])(tx, indices, prevouts)
						: []
		}
	};
}

/** The id (hex) of the channel two nodes opened, from their first messages. */
export function channelOf(live: ILiveNodes): string {
	const payload = (type: MessageType): Buffer =>
		live.sent.find((m): boolean => m.type === type)!.payload;
	return deriveV2ChannelId(
		decodeOpenChannel2Message(payload(MessageType.OPEN_CHANNEL2))
			.revocationBasepoint,
		decodeAcceptChannel2Message(payload(MessageType.ACCEPT_CHANNEL2))
			.revocationBasepoint
	).toString('hex');
}

/** What a part of the life put on the wire and on the chain, in order. */
export interface ILifeTrace {
	sent: readonly IWireMessage[];
	transactions: Transaction[];
}

/** Mine `blocks` on both chains, the first with `tx`, and deliver after each. */
export async function mineOnBoth(
	live: ILiveNodes,
	tx?: Transaction,
	blocks = 1
): Promise<void> {
	for (let n = 0; n < blocks; n++) {
		for (const chain of live.chains) chain.mine(n ? undefined : tx);
		await live.pump();
	}
}

/** Confirm the funding on both chains until both sides are ready. */
export async function readyChannel(live: ILiveNodes): Promise<void> {
	const { fundingTxHex } = live.wallets[0].store.loadFinalOpening(
		channelOf(live)
	)!;
	for (const { node } of live.nodes) await node.startChainWatcher();
	await mineOnBoth(live, Transaction.fromHex(fundingTxHex), 7);
	expect(
		live.sent.filter((m): boolean => m.type === MessageType.CHANNEL_READY)
			.length,
		'channel_ready messages'
	).to.equal(2);
}

/**
 * Confirm the funding on both chains, let both sides ready the channel if
 * `ready`, then mine side 0's commitment and pass its delay. The chains must
 * take everything the nodes broadcast.
 */
async function exitChannel(
	live: ILiveNodes,
	ready: boolean
): Promise<ILifeTrace> {
	const id = channelOf(live);
	const { store } = live.wallets[0];
	const funding = Transaction.fromHex(store.loadFinalOpening(id)!.fundingTxHex);
	const exit = Transaction.fromBuffer(store.loadFinalOpeningExit(id)!);
	if (ready) await readyChannel(live);
	else {
		for (const { node } of live.nodes) await node.startChainWatcher();
		for (const chain of live.chains) chain.mine(funding);
	}
	await mineOnBoth(live, exit);
	for (let n = 0; n < 4; n++) {
		for (const chain of live.chains) chain.advance(144);
		await live.pump();
	}
	expect(
		live.nodes.map((n): string[] => n.errors),
		'errors of either node'
	).to.deep.equal([[], []]);
	expect(
		live.backends.map((b): object[] => b.refused),
		'what the chains refused'
	).to.deep.equal([[], []]);
	const claims = live.backends.flatMap((b): Transaction[] =>
		[...new Set(b.published)]
			.map((hex): Transaction => Transaction.fromHex(hex))
			.filter((tx): boolean => tx.ins[0].hash.equals(exit.getHash()))
	);
	live.close();
	return { sent: live.sent, transactions: [funding, exit, ...claims] };
}

/** A plain channel opened over the wire and left at once by its opener's first commitment. */
async function openPlainAndExit(s: Scratch): Promise<ILifeTrace> {
	const trace = await exitChannel(await openPlainChannel(s), false);
	expect(trace.transactions, 'the opener claims its balance').to.have.length(3);
	return trace;
}

const FUNDING_ROOT = Buffer.alloc(32, 5);
/** Each side's coin for an asset opening: its value and its share of the funding. */
const ASSET_COINS = [
	{ key: Buffer.alloc(32, 41), value: 401_000, share: 400_000n },
	{ key: Buffer.alloc(32, 42), value: 201_000, share: 200_000n }
];

interface IAssetFunder {
	coin: Transaction;
	host: IAuxiliaryDualFunding;
}

/**
 * Asset wallet hosts that fund one channel from a taproot coin each. They
 * sign real Bitcoin inputs and take the asset evidence as given.
 */
function assetHosts(): IAssetFunder[] {
	const coins = ASSET_COINS.map(({ key, value }, i): Transaction => {
		const tx = new Transaction();
		tx.addInput(Buffer.alloc(32, 3 + i), 0);
		tx.addOutput(
			Buffer.concat([
				Buffer.from('5120', 'hex'),
				Buffer.from(ecc.pointFromScalar(key, true)!).subarray(1)
			]),
			value
		);
		return tx;
	});
	const layout: IAssetOpenDescription = {
		inputs: coins.map((tx, i): IAssetOpenDescription['inputs'][number] => ({
			serialId: BigInt(i),
			prevTx: tx.toBuffer(),
			txid: tx.getHash(),
			vout: 0,
			sequence: 0xfffffffd
		})),
		outputs: [
			{
				serialId: 2n,
				kind: 'funding',
				valueSats: 600_000n,
				descriptorHash: FUNDING_ROOT
			}
		]
	};
	return ASSET_COINS.map(({ key, share }, side): IAssetFunder => {
		const members: Partial<IAuxiliaryDualFunding> = {
			contribution: (): bigint => share,
			abandon: async (): Promise<void> => undefined,
			propose: async (): Promise<Buffer> => Buffer.of(side + 1),
			describe: async (): Promise<IAssetOpenDescription> => layout,
			prepare: async (ctx, _proposals, digest): Promise<IAssetOpenPlan> => {
				const tx = new Transaction();
				tx.version = 2;
				tx.locktime = ctx.open.locktime;
				for (const i of layout.inputs) tx.addInput(i.txid, i.vout, i.sequence);
				tx.addOutput(
					createTaprootFundingScript(
						ctx.open.fundingPubkey,
						ctx.accept.fundingPubkey,
						undefined,
						FUNDING_ROOT
					).p2trOutput,
					600_000
				);
				return {
					digest,
					consent: async (): Promise<Buffer> => Buffer.alloc(64, side + 1),
					authorize: async (): Promise<Buffer> => Buffer.of(side + 1),
					finalize: async (): Promise<IAssetOpenFunding> => ({
						transaction: tx.toBuffer(),
						fundingRoot: FUNDING_ROOT,
						proofDigest: Buffer.alloc(32, 6),
						fundingProofs: Buffer.of(7)
					})
				};
			},
			signExits: async (): Promise<Buffer> => Buffer.of(42 + side),
			verifyExits: async (
				_ctx,
				shares
			): Promise<Record<'local' | 'remote', IAssetOpenExit>> => {
				expect(shares.map((b): number => b[0])).to.deep.equal([42, 43]);
				const exit = {
					toLocal: { script: '6a0141' },
					toRemote: { script: '6a0142' },
					proofs: '01'
				};
				return { local: exit, remote: exit };
			},
			signFunding: async (
				_candidate,
				_proofs,
				tx,
				indices,
				prevouts
			): Promise<Buffer[][]> =>
				indices.map((i): Buffer[] => [
					Buffer.from(
						ecc.signSchnorr(
							tx.hashForWitnessV1(
								i,
								prevouts.scripts,
								prevouts.values.map(Number),
								Transaction.SIGHASH_DEFAULT
							),
							key
						)
					)
				]),
			confirmFunding: async (): Promise<void> => undefined,
			retractFunding: async (): Promise<void> => undefined,
			outputRecoveryReceipt: (): Buffer => Buffer.of(1),
			restoreOutputReceipt: async (): Promise<void> => undefined,
			recoverOutput: async (ctx): Promise<Transaction> => {
				const tx = new Transaction();
				tx.version = 2;
				tx.addInput(ctx.parent.getHash(), ctx.outputIndex, ctx.delay);
				tx.addOutput(
					Buffer.concat([
						Buffer.from('0014', 'hex'),
						Buffer.alloc(20, side + 1)
					]),
					ctx.parent.outs[ctx.outputIndex].value - 1000
				);
				tx.setWitness(0, ctx.signSweep(tx, [ctx.parent]));
				return tx;
			}
		};
		return {
			coin: coins[side],
			host: {
				...completeRecoveryHost(),
				...members
			} as IAuxiliaryDualFunding
		};
	});
}

/** Two nodes that can open a channel with an asset in it, which both fund. */
export function assetNodes(s: Scratch, side: ILifeSide = {}): ILiveNodes {
	return liveNodes(
		s,
		assetHosts().map((host): ILifeSide => ({ ...side, ...host }))
	);
}

/** Side i asks its peer for any channel, and takes any, as one of another build may. */
export function withoutOpeningLimits(live: ILiveNodes, i: 0 | 1): void {
	Object.assign(live.nodes[i].node.getChannelManager(), {
		finalOpeningLimit: (): null => null,
		finalCapacityLimit: (): null => null
	});
}

/**
 * An asset channel both sides fund over the wire, then left by side 0's first
 * commitment. Side 0 loses power between remembering the opening and its own
 * last nonce, and comes back from its file: its reestablish has to derive
 * that nonce again.
 */
async function openAssetAndExit(s: Scratch): Promise<ILifeTrace> {
	const live = assetNodes(s);
	// A mainnet wallet opens no such channel (final-opening-limits.test.ts).
	// Past that limit it uses the keys of mainnet all the same.
	if (fixtureNetwork().name === 'mainnet')
		for (const i of [0, 1] as const) withoutOpeningLimits(live, i);
	let cut = false;
	live.wallets[0].store.finalOpeningTxComplete = (): never => {
		cut = true;
		throw new Error('power cut');
	};
	live.nodes[0].node.openChannelV2(live.nodes[1].node.getNodeId(), {
		...AMOUNTS,
		dualFundedAssets: true
	});
	await live.pump((): boolean => cut);
	expect(cut, 'side 0 remembered the opening').to.equal(true);
	live.restart(0);
	live.reconnect();
	await live.pump();
	const trace = await exitChannel(live, true);
	expect(trace.transactions, 'each side claims its balance').to.have.length(4);
	return trace;
}

/** Both managers start: the chain watcher reports the run's fundings, then the peers connect. */
async function startBoth(
	r: ILockRun,
	fundings: readonly [string, number][],
	child?: IAssetEraChild
): Promise<void> {
	const feed = feedOf(
		r.p,
		(): number => r.chain.tipHeight,
		(): typeof fundings => fundings
	);
	feed(0);
	feed(1);
	if (child) await observeAssetChild(r, child);
	await r.p.reconnect();
	await settleLong(r.p);
}

/**
 * A plain channel opened over the wire, converted to an asset, paid both ways
 * and spliced by both sides at once; both files lose the channel, one is
 * repaired from its recovery frame and the other from a snapshot; then it is
 * converted back, paid both ways, spliced, restarted and closed together.
 */
async function liveInBothTypes(s: Scratch): Promise<ILifeTrace> {
	const live = await openPlainChannel(s);
	const id = channelOf(live);
	live.close();
	const { wallets } = live;
	const stores = wallets.map((w): SqliteStorage => w.reopen());
	const roots = wallets.map((w): BIP32Interface => w.root);
	const existing = {
		id,
		stores,
		roots,
		nodeIds: wallets.map((w): string => w.binding.nodeId) as [string, string]
	};
	const transactions: Transaction[] = [];
	const devices = (): ITypeDevice[] =>
		stores.map((store, i): ITypeDevice => ({ store, root: roots[i] }));
	const commitments = (): number =>
		transactions.push(...devices().map((d): Transaction => exitOf(d, id)));

	// Ready it, and pay the acceptor its reserve, which a conversion asks for.
	const first = await conversionPair(s, 'plain', { existing });
	for (const [i, m] of first.managers.entries()) {
		m.handlePeerDisconnected(first.nodeIds[1 - i]);
		m.stopAssetOpenings();
		m.removeAllListeners();
	}
	const reserve = plainUpdates(
		stores,
		roots.map((root): object => ({ root })) as Side[],
		id
	);
	reserve.add();
	reserve.fulfill();
	commitments();

	const scripts = [0x11, 0x22].map(
		(byte): Buffer =>
			Buffer.concat([Buffer.from('0014', 'hex'), Buffer.alloc(20, byte)])
	);
	const asset = await lockRun(s, 'plain', {
		existing,
		built: (m, i): void => m.setMonitorDestinationScript(scripts[i])
	});
	const { p } = asset;
	/** Side i loses power and starts from its file, `meanwhile` done to it. */
	const restart = (i: 0 | 1, meanwhile?: (file: string) => void): void =>
		p.crash(i, {
			afterCrash: (): void => {
				stores[i] = wallets[i].reopen((): void => meanwhile?.(wallets[i].file));
			}
		});
	try {
		await adoptBoth(asset);
		commitments();
		await expectPayment(asset, 0, 'asset, from the opener');
		await expectPayment(asset, 1, 'asset, from the acceptor');
		commitments();
		// Both sides start a splice at once, and the acceptor gives way.
		installRecordSplice(p, 'asset');
		await p.managers[1].startAssetSplice(p.channelId, {
			fundingFeeratePerkw: RECORD_SPLICE.feerate,
			minimumDepth: 3
		});
		const child = await assetEraSplice(asset, 'asset');
		commitments();

		const frame = stores[0].createAssetChannelRecoveryFrame(id);
		const snapshot = path.join(s.dir(), 'snapshot.db');
		await stores[1].backup(snapshot);
		restart(0, (file): void => {
			removeRows(file, id);
			SqliteStorage.repairAssetChannelFrame(file, wallets[0].binding, frame);
		});
		restart(1, (file): void => {
			removeRows(file, id);
			SqliteStorage.repairAssetSpliceChannel(
				file,
				wallets[1].binding,
				snapshot,
				id
			);
		});
		await startBoth(asset, [[asset.cand, asset.height]], child);
		await expectPayment(asset, 0, 'after the repair');
		commitments();

		const { r2: plain } = await convertAgain(asset, ' back');
		await adoptBoth(plain);
		commitments();
		await expectPayment(plain, 0, 'plain, from the opener');
		await expectPayment(plain, 1, 'plain, from the acceptor');
		commitments();
		const spliced = await eraSplice(plain, 'plain');
		commitments();
		restart(0);
		restart(1);
		await startBoth(plain, [[spliced.txid, spliced.height!]]);
		expect(p.managers[0].initiateShutdown(p.channelId, scripts[0])).to.include({
			ok: true
		});
		await settleLong(p);
		// Each side signs a close of its own, which the peer completes.
		const closes = stores.map(
			(store): IFinalSimpleCloseState => store.loadFinalSimpleClose(id)!
		);
		for (const i of [0, 1]) {
			const { localTransaction } = closes[i];
			expect(localTransaction, 'side ' + i + "'s close").to.be.a('string');
			expect(localTransaction).to.equal(closes[1 - i].peerTransaction);
			transactions.push(Transaction.fromHex(localTransaction!));
		}
		expect(p.errors, 'errors of either side').to.deep.equal([[], []]);
	} finally {
		STUB_COIN.salt = '';
	}
	return {
		sent: [...live.sent, ...first.link.sent, ...p.link.sent],
		transactions
	};
}

/** A converted channel closed together while it is an asset channel. */
async function closeAssetChannel(s: Scratch): Promise<ILifeTrace> {
	const r = await run(s, 'era');
	expect(startClose(r, r.O)).to.include({ ok: true });
	await settleLong(r.p);
	return { sent: r.p.link.sent, transactions: [closed(r)] };
}

const DESTINATION = Buffer.concat([
	Buffer.from('0014', 'hex'),
	Buffer.alloc(20, 0xcd)
]);

/** An asset wallet that signs the payout the engine drew up for it, as it is. */
const claimingHost = (): IAuxiliaryDualFunding => ({
	...completeRecoveryHost(),
	outputRecoveryReceipt: (): Buffer => Buffer.of(1),
	restoreOutputReceipt: async (): Promise<void> => undefined,
	recoverOutput: async (ctx): Promise<Transaction> => {
		const tx = new Transaction();
		tx.version = 2;
		tx.addInput(ctx.parent.getHash(), ctx.outputIndex, ctx.delay);
		tx.addOutput(DESTINATION, ctx.parent.outs[ctx.outputIndex].value - 1000);
		tx.setWitness(0, ctx.signSweep(tx, [ctx.parent]));
		return tx;
	},
	recoverHtlc: async (ctx): Promise<Transaction> => {
		const tx = ctx.transaction.clone();
		// The spend of our own commitment's HTLC comes signed.
		if (!ctx.kind.startsWith('htlc_second_level_'))
			tx.setWitness(0, ctx.signSweep(tx));
		return tx;
	}
});

/** Pay the fee of a claim that leaves it to the wallet, with a coin of the test's. */
function sponsor(chain: TestChain, claim: Transaction): Transaction {
	const { secret, script } = stubCoinKey();
	const coin = new Transaction();
	coin.addInput(claim.getHash(), 0);
	coin.addOutput(script, 10_000);
	chain.seed(coin);
	const tx = claim.clone();
	const spent = chain.output(
		Buffer.from(tx.ins[0].hash).reverse().toString('hex'),
		tx.ins[0].index
	)!;
	tx.addInput(coin.getHash(), 0);
	tx.addOutput(script, 9_000);
	tx.setWitness(1, [
		Buffer.from(
			ecc.signSchnorr(
				tx.hashForWitnessV1(
					1,
					[spent.script, script],
					[spent.value, 10_000],
					Transaction.SIGHASH_DEFAULT
				),
				secret
			)
		)
	]);
	return tx;
}

/**
 * Confirm a commitment of channel `id` and have the device claim it, each
 * claim once its delay or its height is reached and then its second level.
 * The chain judges every signature. Returns the transactions it took.
 */
async function claimCommitment(
	{ store, root }: ITypeDevice,
	id: string,
	commitment: Transaction
): Promise<Transaction[]> {
	const chain = new TestChain();
	chain.seed(Transaction.fromHex(store.loadFinalOpening(id)!.fundingTxHex));
	chain.mine(commitment);
	const taken: Transaction[] = [];
	const take = async (
		claim: IFinalOutputClaim,
		at: { txid: string; index: number }
	): Promise<void> => {
		chain.advance(
			Math.max(claim.relativeDelay, claim.absoluteHeight - chain.height)
		);
		let tx = claim.tx;
		if (tx && claim.sponsor) tx = sponsor(chain, tx);
		if (claim.recover) tx = await claim.recover(tx ?? undefined);
		expect(tx, 'a claim of ' + at.txid + ':' + at.index).to.not.equal(null);
		chain.mine(tx!);
		taken.push(tx!);
		const next = claim.child?.(tx!, 0);
		if (next) await take(next, { txid: tx!.getId(), index: next.outputIndex });
	};
	for (const claim of finalChannelOutputClaims(
		{ storage: store, root },
		Buffer.from(id, 'hex'),
		commitment,
		DESTINATION,
		1,
		claimingHost(),
		undefined,
		(channelId): 'plain' | 'asset' | null =>
			store.loadFinalChannelKind(channelId)
	))
		await take(claim, { txid: commitment.getId(), index: claim.outputIndex });
	return taken;
}

const HTLC_PREIMAGE = Buffer.alloc(32, 0x5e);

/**
 * Side 0 pays side 1 in a channel of `kind`. Each side claims from its own
 * commitment and from the peer's, and from the one the peer revoked last:
 * once with the payment pending and once with it settled.
 */
async function claimEveryCommitment(
	s: Scratch,
	kind: 'plain' | 'asset'
): Promise<ILifeTrace> {
	const transactions: Transaction[] = [];
	for (const settled of [false, true]) {
		const pair =
			kind === 'plain' ? plainTypePair(s, 0) : await assetTypePair(s, 0);
		const { id, devices } = pair;
		const commitments = (): Transaction[] =>
			devices.map((d): Transaction => exitOf(d, id));
		const claim = async (i: number, commitment: Transaction): Promise<void> => {
			transactions.push(...(await claimCommitment(devices[i], id, commitment)));
		};
		const side = (i: number): 'local' | 'peer' => (i ? 'peer' : 'local');
		const plain =
			'stores' in pair ? plainUpdates(pair.stores, pair.sides, id) : undefined;
		const change = async (
			changes: (i: number) => AssetUpdateChange[]
		): Promise<void> => {
			await assetRound(devices, id, changes);
		};
		const add = async (): Promise<void> =>
			plain
				? plain.add()
				: change((i): AssetUpdateChange[] => [
						{
							kind: 'add',
							htlc: {
								offeredBy: side(i),
								id: 0n,
								amountMsat: 5_000_000n,
								cltvExpiry: 601_000,
								paymentHash: sha256(HTLC_PREIMAGE),
								allocations: [{ assetId: HTLC_ASSET_ID, units: 3n }]
							}
						}
				  ]);
		const settle = async (): Promise<void> =>
			plain
				? plain.fulfill()
				: change((i): AssetUpdateChange[] => [
						{
							kind: 'fulfill',
							offeredBy: side(i),
							id: 0n,
							preimage: HTLC_PREIMAGE
						}
				  ]);
		let revoked = commitments();
		await add();
		if (settled) {
			revoked = commitments();
			await settle();
		}
		const current = commitments();
		transactions.push(...revoked, ...current);
		for (const i of [0, 1]) {
			await claim(i, current[i]);
			await claim(i, current[1 - i]);
			await claim(i, revoked[1 - i]);
		}
	}
	return { sent: [], transactions };
}

/**
 * Side 0 comes back with the file of an earlier state (#2434). The peer proves
 * that, and side 0 claims from a commitment that its data does not have.
 */
async function claimWithOlderData(s: Scratch): Promise<ILifeTrace> {
	const pair = plainTypePair(s, 1);
	const { id, devices, sides, stores } = pair;
	const putBack = keepFile(stores[0]);
	plainRounds(devices, id, 1, (): number => 700);
	putBack(stores[0]);
	const store = pair.restart(0);
	const word = stores[1].finalUpdateReestablish(id, sides[1].root);
	expect(provesFinalDataLoss(store, id, sides[0].root, word)).to.equal(true);
	const commitment = exitOf(devices[1], id);
	const claims = await claimCommitment(devices[0], id, commitment);
	expect(claims, 'the balance').to.have.length(1);
	return { sent: [], transactions: [commitment, ...claims] };
}

// ---------------------------------------------------------------------------
// The tests
// ---------------------------------------------------------------------------

const PARTS: Record<string, (s: Scratch) => Promise<ILifeTrace>> = {
	'opens a plain channel over the wire and leaves it': openPlainAndExit,
	'opens an asset channel over the wire and leaves it': openAssetAndExit,
	'pays, splices and converts both ways, is repaired, and closes together':
		liveInBothTypes,
	'closes an asset channel together': closeAssetChannel,
	'claims from every commitment of a plain channel': (s): Promise<ILifeTrace> =>
		claimEveryCommitment(s, 'plain'),
	'claims from every commitment of an asset channel': (
		s
	): Promise<ILifeTrace> => claimEveryCommitment(s, 'asset'),
	'claims with data that is older than the commitment': claimWithOlderData
};

/** The call sites no part reaches, each with its reason. */
const UNREACHED: Record<string, string> = {
	'cli/wallet-upgrade.ts onStoppedWallet 1':
		'the command for a stopped daemon, which tests/cli/final-wallet-upgrade.test.ts runs',
	'lightning/channel/asset-splice-signature-round.ts AssetSpliceSignatureRound.constructor 5':
		'compares node ids only when both sides bring the same value',
	'lightning/channel/final-splice-session.ts FinalSpliceSession.localSignsFirst 1':
		'compares node ids only when both sides bring the same value'
};

/** The digests that carry the chain hash, by their tag. */
const CHAIN_DIGESTS = [
	'asset-close-layout/v1',
	'beignet/asset-conversion/layout/v1',
	'beignet/asset-opening/layout/v1',
	'beignet/asset-splice/layout/v1'
];

/** What a part put on the wire and on the chain, as a golden holds it. */
export interface ILifeDigest {
	messages: number;
	wire: string;
	transactions: string[];
}

export function digestOf({ sent, transactions }: ILifeTrace): ILifeDigest {
	return {
		messages: sent.length,
		wire: sha256(
			Buffer.concat(
				sent.flatMap(({ from, type, payload }): Buffer[] => {
					const head = Buffer.alloc(7);
					head.writeUInt8(from, 0);
					head.writeUInt16BE(type, 1);
					head.writeUInt32BE(payload.length, 3);
					return [head, payload];
				})
			)
		).toString('hex'),
		// With the witnesses, so that every signature counts.
		transactions: transactions.map(
			(tx): string => tx.getId() + ' ' + sha256(tx.toBuffer()).toString('hex')
		)
	};
}

/**
 * Run `part` with fixed wallet words, randomness and time, so that what it
 * sends and signs is the same in every run.
 */
export async function repeatable<T>(
	label: string,
	part: () => Promise<T>
): Promise<T> {
	const { now } = Date;
	const { randomBytes } = crypto;
	// The provider tests its randomness on the first draw.
	engineRandomBytes(1);
	let draws = 0;
	Object.assign(crypto, {
		randomBytes: (size: number): Buffer => {
			const n = draws++;
			return Buffer.concat(
				Array.from(
					{ length: Math.ceil(size / 32) },
					(_, i): Buffer =>
						crypto.createHash('sha256').update(`${label}/${n}/${i}`).digest()
				)
			).subarray(0, size);
		}
	});
	Date.now = (): number => 1_800_000_000_000;
	try {
		return await withFixedMnemonics('final life/' + label, part);
	} finally {
		Date.now = now;
		Object.assign(crypto, { randomBytes });
	}
}

/**
 * Follow the life on `name`, one test per part, then check that it reached
 * every call for a key. `check` gets what each part put on the wire and on
 * the chain.
 */
export function itLivesOn(
	name: FixtureNetworkName,
	check?: (title: string, digest: ILifeDigest) => void
): void {
	const callers = new Set<string>();
	const digests = new Set<string>();
	let finished = 0;

	// Made once per process, over a wallet of its own: not inside whichever
	// part asks first, since a part must come out the same without the others.
	before((): void => {
		const leave = enterNetwork(name);
		try {
			conversionInit();
		} finally {
			leave();
		}
	});

	for (const [title, part] of Object.entries(PARTS))
		it(title, async function () {
			const leave = enterNetwork(name);
			const watch = watchNetwork();
			const s = scratch('final-life-');
			let trace: ILifeTrace | undefined;
			let failure: unknown;
			try {
				trace = await repeatable(title, (): Promise<ILifeTrace> => part(s));
				watch.sent(trace.sent);
			} catch (error) {
				failure = error;
			} finally {
				s.release();
				watch.stop();
				leave();
			}
			// First, since they name the place that made a part fail.
			expect(watch.wrongKeys, 'keys of another coin type').to.deep.equal([]);
			expect(watch.wrongHashes, "another network's chain hash").to.deep.equal(
				[]
			);
			if (!trace) throw failure;
			for (const caller of watch.callers) callers.add(caller);
			for (const digest of watch.digests) digests.add(digest);
			finished++;
			check?.(title, digestOf(trace));
		});

	it('got a key at every place that asks for one, and nowhere else', function () {
		if (finished < Object.keys(PARTS).length) this.skip();
		const sites = keySites();
		const at = (caller: string): string | undefined => {
			const [file, line] = caller.split(':');
			const site = sites.find(
				(k): boolean => k.file === file && k.from <= +line && +line <= k.to
			);
			return site && `${site.file} ${site.label}`;
		};
		const reached = new Set([...callers].map(at));
		expect(
			sites
				.map((k): string => `${k.file} ${k.label}`)
				.filter((label): boolean => !reached.has(label)),
			'calls for a key that no part of the life reaches'
		).to.have.members(Object.keys(UNREACHED));
		expect(
			[
				...new Set(
					[...callers]
						.filter((c): boolean => !at(c))
						.map((c): string => c.split(':')[0])
				)
			],
			'keys derived past the helpers of final-wallet-network.ts'
		).to.have.members([
			// The node is built from the words first, and compared with the wallet.
			'lightning/node/lightning-node.ts',
			// The fixtures of this test.
			'a test'
		]);
		expect([...digests], 'digests over the chain hash').to.include.members(
			CHAIN_DIGESTS
		);
	});
}
