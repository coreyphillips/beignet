/**
 * Under mainnet's rules the coins of a child, and what it gives back, are set
 * aside from the moment that it is recorded: the app's next send, boost or
 * direct payment leaves them out although no block came since, and nobody can
 * free them by hand before the close is deep. Over the real wallet, which
 * lists its own unconfirmed change and would spend it.
 */
import { expect } from 'chai';
import net from 'net';
import tls from 'tls';
import { networks, Transaction } from 'bitcoinjs-lib';
import {
	createMemoryStorage,
	EAddressType,
	EAvailableNetworks,
	EBoostType,
	Wallet
} from '../../src';
import { BeignetNode } from '../../src/cli/beignet-node';
import { directFundingWallet } from '../../src/cli/direct-funding';
import type { ISponsorCoinRule } from '../../src/lightning/node/types';
import { WalletFundingProvider } from '../../src/lightning/wallet/wallet-funding-provider';
import { scratch, type Scratch } from '../lightning/helpers/channel-type-pairs';
import { conversionInit } from '../lightning/helpers/conversion-managers';
import {
	exitWorld,
	idle,
	type ExitWorld,
	type IExitWorldOptions
} from '../lightning/helpers/final-exit-world';
import { named } from '../lightning/helpers/final-network';

const MNEMONIC =
	'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
/** BIP 173's regtest vector: an address that no test wallet derives. */
const FOREIGN = 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080';
const NOTHING_LEFT = /No inputs specified in setupTransaction/;
const UNTIL = /set aside for a channel's close until that is 6 blocks deep/;

const inputsOf = (tx: Transaction): string[] =>
	tx.ins.map(
		({ hash, index }) =>
			Buffer.from(hash).reverse().toString('hex') + ':' + index
	);
const outcome = (promise: Promise<unknown>): Promise<string> =>
	promise.then(
		(): string => 'done',
		(error): string => (error as Error).message
	);

describe("Mainnet's rules: the wallet's own sends after a child went out", function () {
	this.timeout(180_000);
	let s: Scratch;
	let real: Wallet | undefined;
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('final-exit-wallet-hold-');
	});
	afterEach(async (): Promise<void> => {
		s.release();
		await real?.stop();
		real = undefined;
	});

	interface IApp {
		w: ExitWorld;
		node: BeignetNode;
		provider: WalletFundingProvider;
		wallet: Wallet;
		/** What the app handed to its server. */
		sent: Transaction[];
		/** The wallet hears of the coins that the chain has for it now. */
		refresh(): Promise<void>;
	}
	/** The app over a node whose exit went out with a child, before any block. */
	const app = async (
		options: Partial<IExitWorldOptions> = {}
	): Promise<IApp & { child: Transaction }> => {
		const w = exitWorld(s, {
			rules: true,
			packages: 'taken',
			estimate: 15,
			coins: [200_000],
			payments: [{ received: true, sat: 40_000, expiry: 260 }],
			...options
		});
		await w.start();
		const made = await Wallet.create({
			mnemonic: MNEMONIC,
			name: 'exithold',
			network: EAvailableNetworks.regtest,
			storage: createMemoryStorage(new Map<string, string>()),
			electrumOptions: { net, tls },
			remainOffline: true
		});
		if (made.isErr()) throw made.error;
		const wallet = (real = made.value);
		await wallet.refreshWallet({});
		const at = wallet.data.addressIndex[EAddressType.p2wpkh];
		const refresh = async (): Promise<void> => {
			const coins = w.fees.wallet.listUtxos!();
			const set = await wallet.updateData({
				utxos: coins.map(({ tx_hash, tx_pos, value, height }) => ({
					address: at.address,
					index: at.index,
					path: at.path,
					scriptHash: at.scriptHash,
					publicKey: at.publicKey,
					tx_hash,
					tx_pos,
					value,
					height
				})),
				balance: coins.reduce((a, { value }) => a + value, 0)
			});
			if (set.isErr()) throw set.error;
		};
		// The node gives its rule to the provider that it was made with.
		const provider = new WalletFundingProvider(wallet as never);
		provider.keepSponsorCoins(
			(): ISponsorCoinRule =>
				(
					w.started!.node as unknown as {
						sponsorCount(): { rule: ISponsorCoinRule };
					}
				).sponsorCount().rule
		);
		const sent: Transaction[] = [];
		const node: BeignetNode = Object.assign(
			Object.create(BeignetNode.prototype),
			{
				storage: w.store,
				networkName: 'regtest',
				_bootOpts: { finalTaprootWallet: true },
				_onchainSendLock: Promise.resolve(),
				_fundingProvider: provider,
				wallet,
				_broadcastRawTx: async (hex: string): Promise<object> => {
					sent.push(Transaction.fromHex(hex));
					return {};
				}
			}
		);
		w.take();
		w.forceClose();
		await idle();
		const child = childOf(w);
		await refresh();
		return { w, node, provider, wallet, sent, refresh, child };
	};
	const childOf = (w: ExitWorld): Transaction =>
		w.children(w.take(), w.ours).pop()!.tx;
	const change = (child: Transaction): string => child.getId() + ':0';

	it('a send of everything leaves its change, right after the close and right after a raise', async () => {
		const { w, node, wallet, sent, refresh, child } = await app({
			coins: [200_000, 50_000]
		});
		const other = wallet
			.listUtxos()
			.map((u) => `${u.tx_hash}:${u.tx_pos}`)
			.filter((at) => at !== change(child));
		await node.sendMaxOnchain(FOREIGN, 15);
		expect(sent.map(inputsOf)).to.deep.equal([other]);

		await w.block(6);
		const raised = childOf(w);
		expect(raised.getId()).to.not.equal(child.getId());
		await refresh();
		await node.sendMaxOnchain(FOREIGN, 15);
		expect(sent.map(inputsOf)).to.deep.equal([other, other]);
	});

	it('says that nothing is left where the wallet has no other coin', async () => {
		const { node, sent, child } = await app();
		expect(await outcome(node.sendMaxOnchain(FOREIGN, 15))).to.match(
			NOTHING_LEFT
		);
		expect(await outcome(node.sendOnchain(FOREIGN, 5_000, 15))).to.match(
			NOTHING_LEFT
		);
		expect(sent).to.deep.equal([]);
		expect(
			node.listUtxos().map(({ txid, vout, frozen }) => [txid, vout, frozen])
		).to.deep.equal([[child.getId(), 0, true]]);
	});

	it('a boost does not spend its change', async () => {
		const { node, wallet, child } = await app();
		const reached: string[] = [];
		wallet.electrum.broadcastTransaction = async ({
			rawTx
		}): Promise<never> => {
			reached.push(rawTx);
			throw new Error('reached the server');
		};
		expect(
			await outcome(node['_boost'](child.getId(), EBoostType.cpfp, 30))
		).to.match(/No spendable UTXOs found/);
		expect(reached).to.deep.equal([]);
	});

	it('a direct payment is not offered its change', async () => {
		const { node, wallet, child } = await app({ coins: [200_000, 50_000] });
		const offered: string[] = [];
		Object.assign(node, {
			directFundingSender: {
				isReplay: (): boolean => false,
				quote: (): object => ({ amountSat: 5_000n, maxTotalFeeSat: 500n }),
				send: async (): Promise<object> => {
					offered.push(
						...directFundingWallet(wallet as never, networks.regtest)
							.listSpendable()
							.map(({ txidHex, vout }) => `${txidHex}:${vout}`)
					);
					return { status: 'ABORTED' };
				}
			}
		});
		await node.sendDirectFunding({ request: 'a request' });
		expect(offered).to.have.length(1);
		expect(offered).to.not.include(change(child));
	});

	it('nobody frees it by hand before the close is 6 blocks deep, and it is free then', async () => {
		const { w, node, provider, wallet, refresh, child } = await app();
		await outcome(node.sendMaxOnchain(FOREIGN, 15));
		const [txid] = change(child).split(':');
		for (const act of ['unfreezeUtxo', 'freezeUtxo'] as const)
			expect(await outcome(node[act](txid, 0)), act).to.match(UNTIL);
		expect(wallet.isUtxoFrozen({ txid, vout: 0 })).to.equal(true);
		await w.mine();
		await w.block(7);
		await refresh();
		await provider.renewFinalOpeningPledges();
		expect(wallet.isUtxoFrozen({ txid, vout: 0 })).to.equal(false);
		expect(await outcome(node.sendMaxOnchain(FOREIGN, 15))).to.equal('done');
	});

	it('a send does not wait for a selection that waits for it', async () => {
		const { node, provider, sent, child } = await app({
			coins: [200_000, 50_000]
		});
		const built = outcome(provider.buildFundingTransaction(FOREIGN, 10_000n));
		const mine = outcome(node.sendMaxOnchain(FOREIGN, 15));
		const both = await Promise.race([
			Promise.all([built, mine]).then(() => 'both'),
			new Promise((done) => setTimeout(done, 10_000, 'each waits'))
		]);
		expect(both).to.equal('both');
		expect(sent.flatMap(inputsOf)).to.not.include(change(child));
	});

	it('without the rules a send picks as before', async () => {
		const { w, node, provider, sent, child } = await app();
		Object.assign(node, { storage: named({}) });
		provider.keepSponsorCoins(() => {
			throw new Error('the rule was asked');
		});
		expect(await outcome(node.sendMaxOnchain(FOREIGN, 15))).to.equal('done');
		expect(sent.map(inputsOf)).to.deep.equal([[change(child)]]);
		w.stop();
	});
});
