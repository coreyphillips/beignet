/**
 * Ordinary wallets that are there before they can hold assets: a database made
 * as `BeignetNode` makes one, two live nodes with an ordinary channel between
 * them, and the upgrade of either in its place.
 */
import path from 'path';
import { generateMnemonic, mnemonicToSeedSync } from 'bip39';
import {
	address as addresses,
	networks,
	payments,
	Transaction
} from 'bitcoinjs-lib';
import { expect } from 'chai';
import { finalWalletBinding } from '../../../src/cli/final-wallet-init';
import type { ISpliceWalletInput } from '../../../src/lightning/channel/channel';
import { getPublicKey } from '../../../src/lightning/crypto/ecdh';
import { bip32RootFromSeed } from '../../../src/lightning/keys/wallet-keys';
import { MessageType } from '../../../src/lightning/message/types';
import { PaymentStatus } from '../../../src/lightning/node/types';
import { deriveStorageKey } from '../../../src/lightning/storage/encryption';
import type { FinalFundingWitnessSigner } from '../../../src/lightning/storage/final-opening-funding';
import { SqliteStorage } from '../../../src/lightning/storage/sqlite-storage';
import { TestChain } from './auxiliary-chain';
import type { Scratch } from './channel-type-pairs';
import {
	channelOf,
	liveNodes,
	type ILifeSide,
	type ILifeWallet,
	type ILiveNodes
} from './final-life';
import { fixtureRecord } from './final-network';
import { walletSigner } from './final-update-pair';

/** What the upgrade and the way back are called with, beside the file. */
type Upgrade = Parameters<typeof SqliteStorage.upgradeToFinalWallet>[2];

export interface IExistingWallet extends ILifeWallet {
	ordinary: boolean;
	/** The person's word for the next starts that no other copy of it runs. */
	onlyCopy?: boolean;
	/** Close the file and upgrade it. The next `reopen` opens what it is then. */
	upgrade(options?: Upgrade): { upgraded: boolean };
	/** Close the file and take the upgrade back. */
	downgrade(): { downgraded: boolean };
}

export function openOrdinary(
	file: string,
	encryptionKey: Buffer,
	Storage = SqliteStorage
): SqliteStorage {
	const store = new Storage(file, undefined, {
		encryptionKey: Buffer.from(encryptionKey)
	});
	store.open();
	return store;
}

/** A wallet with new words, as an ordinary one. */
export function existingWallet(
	s: Scratch,
	mnemonic = generateMnemonic()
): IExistingWallet {
	const seed = mnemonicToSeedSync(mnemonic);
	const file = path.join(s.dir(), 'lightning.db');
	const key = deriveStorageKey(seed);
	const wallet: IExistingWallet = {
		file,
		mnemonic,
		binding: finalWalletBinding(mnemonic, 6, fixtureRecord()),
		root: bip32RootFromSeed(seed),
		store: openOrdinary(file, key),
		ordinary: true,
		reopen(meanwhile): SqliteStorage {
			wallet.store.close();
			meanwhile?.();
			const Storage = wallet.release?.SqliteStorage ?? SqliteStorage;
			wallet.store = wallet.ordinary
				? openOrdinary(wallet.file, key, Storage)
				: Storage.openFinalWallet(wallet.file, wallet.binding, {
						onlyCopy: wallet.onlyCopy
				  });
			return wallet.store;
		},
		upgrade(options): { upgraded: boolean } {
			wallet.store.close();
			const done = SqliteStorage.upgradeToFinalWallet(
				wallet.file,
				wallet.binding,
				options
			);
			wallet.ordinary = false;
			return done;
		},
		downgrade(): { downgraded: boolean } {
			wallet.store.close();
			const done = SqliteStorage.downgradeFinalWallet(
				wallet.file,
				wallet.binding
			);
			wallet.ordinary = true;
			return done;
		}
	};
	s.closing((): void => wallet.store.close());
	return wallet;
}

export interface IExistingNodes extends ILiveNodes {
	wallets: [IExistingWallet, IExistingWallet];
	/** The one chain that both are on, through every restart. */
	chain: TestChain;
	/** Mine `blocks`, with what the chain has in its pool, and deliver after each. */
	mine(blocks?: number): Promise<void>;
	/** The id of their ordinary channel. */
	id: string;
	/** Stop node i and close its wallet, do `act`, and start it again. */
	change(i: 0 | 1, act: (wallet: IExistingWallet) => void): void;
	/** Stop node i, upgrade its wallet, and start the node that such a wallet has. */
	upgrade(i: 0 | 1): void;
	/** The way back of node i's wallet. */
	downgrade(i: 0 | 1): void;
	/** Side `from` pays an invoice of the other. Returns what the payer has of it. */
	pay(from: 0 | 1, sats: number, hold?: boolean): IPaid;
	/** What side i has in the channel, and the other side, in millisatoshi. */
	balances(i: 0 | 1): [bigint, bigint];
	/** Both sides say the same of the channel, and neither had an error. */
	agree(): [bigint, bigint];
	/** Both watch the chain and come back to each other. */
	meet(): Promise<void>;
	/** Side 0 opens a plain final channel of `sats` beside the other one. Returns its id. */
	openFinal(sats: number): Promise<string>;
	/** Side 0 opens an ordinary channel beside the other one. Returns its id. */
	openOrdinary(): Promise<string>;
}

export interface IPaid {
	hash: Buffer;
	status(): PaymentStatus | undefined;
}

const KEY = Buffer.alloc(32, 7);
const SCRIPT = payments.p2wpkh({ pubkey: getPublicKey(KEY) }).output!;
/** What side 0 puts into the ordinary channel, in sats. */
export const ORDINARY_FUNDING = 400_000;

/** A coin of side 0. `tag` names it. */
function coinOf(tag: number, sats: number): Transaction {
	const coin = new Transaction();
	coin.addInput(Buffer.alloc(32, tag), 0);
	coin.addOutput(SCRIPT, sats);
	return coin;
}

/** Two nodes over existing wallets with an ordinary channel, funded by side 0 and ready. */
export async function existingNodes(
	s: Scratch,
	options: {
		sides?: readonly [ILifeSide?, ILifeSide?];
	} = {}
): Promise<IExistingNodes> {
	const coin = coinOf(9, ORDINARY_FUNDING + 10_000);
	const finalCoins = [coinOf(10, 1_000_000), coinOf(12, 1_000_000)];
	/** What the ordinary channels are funded with, one after the other. */
	const coins = [coin, coinOf(11, ORDINARY_FUNDING + 10_000)];
	const chain = new TestChain();
	chain.witnessScriptsOnTrust = true;
	for (const input of finalCoins) chain.seed(input);
	chain.seed(coins[1]);
	const wallets: [IExistingWallet, IExistingWallet] = [
		existingWallet(s),
		existingWallet(s)
	];
	const live = liveNodes(s, [
		{
			coin,
			chain,
			wallet: wallets[0],
			...options.sides?.[0],
			provider: {
				buildFundingTransaction: async (
					address,
					sats
				): Promise<{ txHex: string; txid: Buffer; outputIndex: number }> => {
					const spent = coins.shift()!;
					const tx = new Transaction();
					tx.version = 2;
					tx.addInput(spent.getHash(), 0);
					tx.addOutput(
						addresses.toOutputScript(address, networks.regtest),
						Number(sats)
					);
					const [witness] = walletSigner(KEY, 0, [])(tx, [0], {
						scripts: [SCRIPT],
						values: [BigInt(spent.outs[0].value)]
					});
					tx.setWitness(0, witness);
					return { txHex: tx.toHex(), txid: tx.getHash(), outputIndex: 0 };
				},
				selectDualFundingInputs: async (): Promise<{
					inputs: ISpliceWalletInput[];
					changeScript: Buffer;
				}> => {
					const beside = finalCoins.shift()!;
					return {
						inputs: [
							{
								prevTx: beside.toBuffer(),
								prevOutputIndex: 0,
								value: BigInt(beside.outs[0].value),
								sequence: 0xfffffffd,
								signWitness: (): Buffer[] => {
									throw new Error('The final opening signs through its store');
								}
							}
						],
						changeScript: SCRIPT
					};
				},
				resolveFinalOpeningInputs:
					async (): Promise<FinalFundingWitnessSigner> =>
						walletSigner(KEY, 0, []),
				...options.sides?.[0]?.provider
			}
		},
		{
			chain,
			wallet: wallets[1],
			provider: {
				resolveFinalOpeningInputs:
					async (): Promise<FinalFundingWitnessSigner> => (): Buffer[][] => []
			},
			...options.sides?.[1]
		}
	]);
	const nodes: IExistingNodes = {
		...live,
		wallets,
		chain,
		id: '',
		async mine(blocks = 1): Promise<void> {
			for (let n = 0; n < blocks; n++) {
				chain.mine();
				await live.pump();
			}
		},
		change(i, act): void {
			live.nodes[i].close();
			wallets[i].store.close();
			act(wallets[i]);
			live.restart(i);
		},
		upgrade(i): void {
			nodes.change(i, (wallet) =>
				expect(wallet.upgrade()).to.deep.equal({ upgraded: true })
			);
		},
		downgrade(i): void {
			nodes.change(i, (wallet) =>
				expect(wallet.downgrade()).to.deep.equal({ downgraded: true })
			);
		},
		pay(from, sats, hold = false): IPaid {
			const { bolt11, paymentHash } = live.nodes[1 - from].node.createInvoice({
				amountMsat: BigInt(sats) * 1000n,
				description: 'existing',
				hold
			});
			live.nodes[from].node.sendPayment(bolt11);
			return {
				hash: paymentHash,
				status: (): PaymentStatus | undefined =>
					live.nodes[from].node.getPayment(paymentHash)?.status
			};
		},
		balances(i): [bigint, bigint] {
			const channel = live.nodes[i].node
				.listChannels()
				.find((c) => c.channelId.toString('hex') === nodes.id)!;
			return [channel.localBalanceMsat, channel.remoteBalanceMsat];
		},
		agree(): [bigint, bigint] {
			const [mine, theirs] = nodes.balances(0);
			expect(nodes.balances(1), 'what both sides have').to.deep.equal([
				theirs,
				mine
			]);
			expect(
				live.nodes.map((n): string[] => n.errors),
				'errors of either node'
			).to.deep.equal([[], []]);
			return [mine, theirs];
		},
		async meet(): Promise<void> {
			for (const { node } of live.nodes) await node.startChainWatcher();
			live.reconnect();
			await live.pump();
		},
		async openFinal(sats): Promise<string> {
			const from = live.sent.length;
			live.nodes[0].node.openChannelV2(live.nodes[1].node.getNodeId(), {
				fundingSatoshis: BigInt(sats),
				fundingFeeratePerkw: 1000,
				commitmentFeeratePerkw: 1000,
				finalTaproot: true
			});
			await live.pump();
			await nodes.mine(7);
			expect(
				live.sent
					.slice(from)
					.filter((m): boolean => m.type === MessageType.CHANNEL_READY),
				'channel_ready messages'
			).to.have.length(2);
			return channelOf({ ...live, sent: live.sent.slice(from) });
		},
		async openOrdinary(): Promise<string> {
			const ids = (): string[] =>
				live.nodes[0].node
					.listChannels()
					.map((c): string => c.channelId.toString('hex'));
			const before = ids();
			await fund();
			await nodes.mine(7);
			return ids().find((id): boolean => !before.includes(id))!;
		}
	};
	const fund = async (): Promise<void> => {
		live.nodes[0].node.openChannel(
			live.nodes[1].node.getNodeId(),
			BigInt(ORDINARY_FUNDING)
		);
		await live.pump((): boolean => chain.mempool.size > 0);
	};
	await fund();
	for (const { node } of live.nodes) await node.startChainWatcher();
	await nodes.mine(7);
	const [channel] = live.nodes[0].node.listChannels();
	nodes.id = channel.channelId.toString('hex');
	return nodes;
}
