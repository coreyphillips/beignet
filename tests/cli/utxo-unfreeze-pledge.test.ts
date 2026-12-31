/**
 * POST /utxo/unfreeze on a coin that an opening's talk had chosen (issue
 * #2431): the wallet's own sends get it back, and so does the next opening of
 * the same run. Over the real wallet and its freeze list.
 */
import { expect } from 'chai';
import net from 'net';
import tls from 'tls';
import { payments, Transaction } from 'bitcoinjs-lib';
import {
	createMemoryStorage,
	EAddressType,
	EAvailableNetworks,
	Wallet
} from '../../src';
import { BeignetNode } from '../../src/cli/beignet-node';
import { LightningNode } from '../../src/lightning/node/lightning-node';
import { WalletFundingProvider } from '../../src/lightning/wallet/wallet-funding-provider';

const MNEMONIC =
	'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

describe('A coin that a person unfreezes', function () {
	this.timeout(60_000);
	let wallet: Wallet;
	let provider: WalletFundingProvider;
	let node: BeignetNode;
	let coin: Transaction;
	beforeEach(async (): Promise<void> => {
		const made = await Wallet.create({
			mnemonic: MNEMONIC,
			name: 'unfreezepledge',
			network: EAvailableNetworks.regtest,
			storage: createMemoryStorage(new Map<string, string>()),
			electrumOptions: { net, tls },
			remainOffline: true
		});
		if (made.isErr()) throw made.error;
		wallet = made.value;
		await wallet.refreshWallet({});
		const at = wallet.data.addressIndex[EAddressType.p2wpkh];
		coin = new Transaction();
		coin.addInput(Buffer.alloc(32, 5), 0);
		coin.addOutput(
			payments.p2wpkh({ pubkey: Buffer.from(at.publicKey, 'hex') }).output!,
			100_000
		);
		const set = await wallet.updateData({
			utxos: [
				{
					address: at.address,
					index: at.index,
					path: at.path,
					scriptHash: at.scriptHash,
					publicKey: at.publicKey,
					tx_hash: coin.getId(),
					tx_pos: 0,
					value: 100_000,
					height: 100
				}
			],
			balance: 100_000
		});
		if (set.isErr()) throw set.error;
		wallet.electrum.getTransactions = (async (): Promise<object> => ({
			isErr: () => false,
			isOk: () => true,
			value: {
				data: [
					{
						data: { tx_hash: coin.getId() },
						result: { txid: coin.getId(), hex: coin.toHex() }
					}
				]
			}
		})) as never;
		provider = new WalletFundingProvider(wallet as never);
		node = Object.assign(Object.create(BeignetNode.prototype), {
			storage: { loadWalletData: (): null => null },
			networkName: 'regtest',
			_bootOpts: {},
			_onchainSendLock: Promise.resolve(),
			_fundingProvider: provider,
			wallet
		});
	});
	afterEach(async (): Promise<void> => {
		await wallet.stop();
	});

	const pick = (): Promise<string[]> =>
		provider.selectDualFundingInputs(60_000n, 253, true).then(
			({ inputs }) =>
				inputs.map(
					({ prevTx, prevOutputIndex }) =>
						`${Transaction.fromBuffer(prevTx).getId()}:${prevOutputIndex}`
				),
			(error) => [(error as Error).message]
		);

	it('is free for the next opening too', async () => {
		expect(await pick()).to.deep.equal([`${coin.getId()}:0`]);
		expect((await pick())[0]).to.match(/insufficient wallet funds/);
		await node.unfreezeUtxo(coin.getId() as never, 0);
		expect(await pick()).to.deep.equal([`${coin.getId()}:0`]);
	});

	it('is for no other opening while a signed funding still needs it', async () => {
		await pick();
		const funding = new Transaction();
		funding.addInput(coin.getHash(), 0);
		funding.addOutput(Buffer.alloc(34), 90_000);
		const channel = {
			getFullState: (): object => ({ pendingFundingTxHex: funding.toHex() }),
			heldSpliceTxids: (): string[] => []
		};
		Object.assign(node, {
			node: Object.assign(Object.create(LightningNode.prototype), {
				pendingFundingTxs: new Map(),
				finalClaimCoins: new Map(),
				channelManager: { listChannels: (): object[] => [channel] }
			})
		});
		await node.unfreezeUtxo(coin.getId() as never, 0);
		// As before, a send can take it now.
		expect(wallet.isUtxoFrozen({ txid: coin.getId(), vout: 0 })).to.equal(
			false
		);
		expect((await pick())[0]).to.match(/insufficient wallet funds/);
	});

	it('is theirs from then on: a freeze by hand holds, whatever ends the talk', async () => {
		await pick();
		await node.unfreezeUtxo(coin.getId() as never, 0);
		await node.freezeUtxo(coin.getId() as never, 0);
		await provider.releaseInputPledges([{ txid: coin.getId(), vout: 0 }]);
		expect(wallet.isUtxoFrozen({ txid: coin.getId(), vout: 0 })).to.equal(true);
	});
});
