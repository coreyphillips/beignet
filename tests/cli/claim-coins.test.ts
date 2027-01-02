/**
 * What the daemon says and does of the coins that the asset host wants kept for
 * claims on the chain: the wallet's own payments leave them, a send of
 * everything is still one call, and the answers say what stays behind. Over the
 * real wallet and the rule of a real node with a final channel, whose host is
 * the two words that the node reads.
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
import { WalletFundingProvider } from '../../src/lightning/wallet/wallet-funding-provider';
import { scratch, type Scratch } from '../lightning/helpers/channel-type-pairs';
import { conversionInit } from '../lightning/helpers/conversion-managers';
import { exitWorld } from '../lightning/helpers/final-exit-world';

const MNEMONIC =
	'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
/** BIP 173's regtest vector: an address that no test wallet derives. */
const FOREIGN = 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080';
const COINS = [100_000, 12_000, 60_000, 9_000];
const KEPT = 21_000;

type Named = { count: number; mostSatoshis: bigint } | undefined;
interface IApp {
	node: BeignetNode;
	wallet: Wallet;
	provider?: WalletFundingProvider;
	/** What went to the server. */
	sent: Transaction[];
}

const refusal = (
	promise: Promise<unknown>
): Promise<{ code?: string; message: string }> =>
	promise.then(
		() => ({ message: 'done' }),
		({ code, message }) => ({ code, message })
	);

describe('The coins that the asset host wants kept for claims, in the daemon', function () {
	this.timeout(180_000);
	let s: Scratch;
	let wallets: Wallet[];
	let named: Named;
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('claim-coins-');
		wallets = [];
		named = { count: 2, mostSatoshis: 20_000n };
	});
	afterEach(async (): Promise<void> => {
		for (const wallet of wallets) await wallet.stop();
		s.release();
	});

	const walletWith = async (values: number[]): Promise<Wallet> => {
		const made = await Wallet.create({
			mnemonic: MNEMONIC,
			name: 'claimcoins',
			network: EAvailableNetworks.regtest,
			storage: createMemoryStorage(new Map<string, string>()),
			electrumOptions: { net, tls },
			remainOffline: true
		});
		if (made.isErr()) throw made.error;
		const wallet = made.value;
		wallets.push(wallet);
		await wallet.refreshWallet({});
		const at = wallet.data.addressIndex[EAddressType.p2wpkh];
		const set = await wallet.updateData({
			utxos: values.map((value, n) => ({
				address: at.address,
				index: at.index,
				path: at.path,
				scriptHash: at.scriptHash,
				publicKey: at.publicKey,
				height: 100,
				tx_hash: (n + 1).toString(16).padStart(2, '0').repeat(32),
				tx_pos: 0,
				value
			})),
			balance: values.reduce((sum, value) => sum + value, 0)
		});
		if (set.isErr()) throw set.error;
		return wallet;
	};
	/**
	 * The daemon of a wallet of generation 6, whose node takes payments in an
	 * asset, or has a host and takes none, or has no host.
	 */
	const final = async (
		host: 'payments' | 'no payments' | 'none' = 'payments',
		values = COINS
	): Promise<IApp> => {
		const w = exitWorld(s, { rules: true });
		await w.start();
		const wallet = await walletWith(values);
		const provider = new WalletFundingProvider(wallet as never);
		const engine = w.started!.node;
		const inside = engine as unknown as {
			auxiliaryChannels: unknown;
			fundingProvider: unknown;
			giveSponsorRule(): void;
		};
		if (host !== 'none')
			inside.auxiliaryChannels = {
				dualFunding:
					host === 'payments' ? { assetSplicePaymentsVersion: 1 } : {},
				claimCoins: (): Named => named
			};
		inside.fundingProvider = provider;
		inside.giveSponsorRule();
		return app(wallet, {
			node: engine,
			storage: w.store,
			_bootOpts: { finalTaprootWallet: true },
			_fundingProvider: provider
		});
	};
	const app = (wallet: Wallet, more: object): IApp => {
		const sent: Transaction[] = [];
		const node: BeignetNode = Object.assign(
			Object.create(BeignetNode.prototype),
			{
				networkName: 'regtest',
				_onchainSendLock: Promise.resolve(),
				wallet,
				_broadcastRawTx: async (hex: string): Promise<object> => {
					const tx = Transaction.fromHex(hex);
					sent.push(tx);
					return { txid: tx.getId(), hex };
				}
			},
			more
		);
		const { _fundingProvider: provider } = node as unknown as {
			_fundingProvider?: WalletFundingProvider;
		};
		return { node, wallet, sent, provider };
	};
	const spent = ({ wallet, sent }: IApp): number[][] =>
		sent.map((tx) =>
			tx.ins
				.map(
					({ hash }) =>
						wallet
							.listUtxos()
							.find(
								({ tx_hash }) =>
									tx_hash === Buffer.from(hash).reverse().toString('hex')
							)!.value
				)
				.sort((a, b) => a - b)
		);
	const paid = ({ sent }: IApp): number =>
		sent[0].outs.reduce((sum, { value }) => sum + value, 0);

	describe('a send of everything', () => {
		it('is one call and one transaction of all the rest, and says what stayed', async () => {
			const at = await final();
			const quote = await at.node.quoteOnchain({
				address: FOREIGN,
				satsPerVbyte: 5,
				max: true
			});
			const answer = await at.node.sendMaxOnchain(FOREIGN, 5);
			expect(spent(at)).to.deep.equal([[60_000, 100_000]]);
			expect(answer).to.deep.equal({
				txid: at.sent[0].getId(),
				hex: at.sent[0].toHex(),
				keptSats: KEPT
			});
			expect(quote.keptSats).to.equal(KEPT);
			expect(quote.maxSendSats).to.equal(paid(at));
			expect(quote.maxSendSats! + quote.feeSats + quote.keptSats!).to.equal(
				COINS.reduce((sum, value) => sum + value, 0)
			);
			expect(
				await at.node.quoteOnchain({ amountSats: 5_000, satsPerVbyte: 5 })
			).to.not.have.property('keptSats');
		});

		it('says what stayed under a limit for each payment as well', async () => {
			const at = await final();
			Object.assign(at.node, { _maxPaymentSats: 1_000_000 });
			expect(await at.node.sendMaxOnchain(FOREIGN, 5)).to.include({
				keptSats: KEPT
			});
		});

		it('into a channel is quoted without them, before the next block as well', async () => {
			const at = await final();
			const { node } = at.node as unknown as {
				node: { peerFundingInfo: unknown };
			};
			node.peerFundingInfo = (): object => ({
				peerKnown: true,
				dualFund: true
			});
			expect(
				await at.node.quoteChannelFunding({
					peerPubkey: '02'.repeat(33),
					satsPerVbyte: 5
				})
			).to.include({ method: 'v2', spendableSats: 160_000, inputCount: 2 });
		});

		it('takes all once the host names none any more', async () => {
			const at = await final();
			await at.node.sendMaxOnchain(FOREIGN, 5);
			named = undefined;
			const answer = await at.node.sendMaxOnchain(FOREIGN, 5);
			expect(spent(at)[1]).to.deep.equal([9_000, 12_000, 60_000, 100_000]);
			expect(Object.keys(answer)).to.deep.equal(['txid', 'hex']);
		});

		it('is the same to the byte without a host, and in an ordinary wallet', async () => {
			const plain = await walletWith(COINS);
			const before = await plain.sendMax({
				address: FOREIGN,
				satsPerByte: 5,
				rbf: plain.rbf,
				broadcast: false
			});
			if (before.isErr()) throw before.error;
			const ordinary = await walletWith(COINS);
			for (const at of [
				await final('none'),
				await final('no payments'),
				app(ordinary, {
					_fundingProvider: new WalletFundingProvider(ordinary as never)
				}),
				app(await walletWith(COINS), {})
			]) {
				const quote = await at.node.quoteOnchain({
					satsPerVbyte: 5,
					max: true
				});
				expect(quote).to.not.have.property('keptSats');
				expect(await at.node.sendMaxOnchain(FOREIGN, 5)).to.deep.equal({
					txid: Transaction.fromHex(before.value).getId(),
					hex: before.value
				});
				expect(at.node.listUtxos()[0]).to.have.all.keys(
					'txid',
					'vout',
					'address',
					'valueSats',
					'height',
					'frozen'
				);
			}
		});
	});

	describe('a wallet that has only such coins', () => {
		const only = (): Promise<IApp> => final('payments', [9_000, 12_000]);

		it('says so to a payment, to a send of everything and to a quote, with the sats', async () => {
			const at = await only();
			for (const asked of [
				(): Promise<unknown> => at.node.sendOnchain(FOREIGN, 5_000, 5),
				(): Promise<unknown> => at.node.sendMaxOnchain(FOREIGN, 5),
				(): Promise<unknown> =>
					at.node.quoteOnchain({ amountSats: 5_000, satsPerVbyte: 5 }),
				(): Promise<unknown> =>
					at.node.quoteOnchain({ satsPerVbyte: 5, max: true })
			]) {
				const { code, message } = await refusal(asked());
				expect(code).to.equal('SPONSOR_COINS_RESERVED');
				expect(message).to.match(
					/^SPONSOR_COINS_RESERVED: the wallet keeps 21000 sat in 2 coin\(s\) for claims on the chain, and 0 sat are free: ./
				);
			}
			expect(at.sent).to.deep.equal([]);
		});

		it('is short of funds as ever where they would not have paid for it either', async () => {
			const at = await only();
			expect(
				(await refusal(at.node.sendOnchain(FOREIGN, 22_000, 5))).code
			).to.equal('SEND_FAILED');
			named = undefined;
			expect(
				(await refusal(at.node.sendOnchain(FOREIGN, 22_000, 5))).code
			).to.equal('SEND_FAILED');
		});
	});

	it('name themselves where the free coins fall short, and not where something else is wrong', async () => {
		const at = await final();
		const short = await refusal(at.node.sendOnchain(FOREIGN, 170_000, 5));
		expect(short.code).to.equal('SPONSOR_COINS_RESERVED');
		expect(short.message).to.match(/ 160000 sat are free: /);
		at.wallet.sendMax = at.wallet.send = (async (): Promise<unknown> => ({
			isErr: (): boolean => true,
			error: new Error('something else')
		})) as never;
		for (const other of [
			(): Promise<unknown> => at.node.sendOnchain(FOREIGN, 50_000, 5),
			(): Promise<unknown> => at.node.sendMaxOnchain(FOREIGN, 5)
		]) {
			at.wallet.withSendLock = ((run: (locked: Wallet) => unknown): unknown =>
				run(at.wallet)) as never;
			expect(await refusal(other())).to.deep.equal({
				code: 'SEND_FAILED',
				message: 'something else'
			});
		}
	});

	it('are in the balance as a part of it, and in the list of the coins', async () => {
		const at = await final();
		const before = at.node.getBalance();
		expect(before).to.not.have.property('keptForClaimsSats');
		await at.node.quoteOnchain({ satsPerVbyte: 5, max: true });
		expect(at.node.getBalance()).to.deep.equal({
			...before,
			keptForClaimsSats: KEPT
		});
		expect(
			at.node
				.listUtxos()
				.map(({ valueSats, frozen, keptFor }) => [valueSats, frozen, keptFor])
		).to.deep.equal([
			[100_000, false, undefined],
			[12_000, true, 'claims'],
			[60_000, false, undefined],
			[9_000, true, 'claims']
		]);
		named = undefined;
		await at.node.quoteOnchain({ satsPerVbyte: 5, max: true });
		expect(at.node.getBalance()).to.deep.equal(before);
	});

	it('are left by a payment, a consolidation, a fee bump and a direct payment that come before the next block', async () => {
		const payment = await final();
		await payment.node.sendOnchain(FOREIGN, 120_000, 5);
		expect(spent(payment)).to.deep.equal([[60_000, 100_000]]);

		const joined = await final();
		joined.node.getNewAddress = async (): Promise<string> => FOREIGN;
		const { utxosConsolidated } = await joined.node.consolidateUtxos(5);
		expect(spent(joined)).to.deep.equal([[60_000, 100_000]]);
		expect(utxosConsolidated).to.equal(2);

		const free = ({ wallet }: IApp): number[] =>
			directFundingWallet(wallet as never, networks.regtest)
				.listSpendable()
				.map(({ valueSat }) => Number(valueSat))
				.sort((a, b) => a - b);
		const bumped = await final();
		const seen: number[][] = [];
		bumped.wallet.boost = (async (): Promise<never> => {
			seen.push(free(bumped));
			throw new Error('seen');
		}) as never;
		await refusal(bumped.node['_boost']('01'.repeat(32), EBoostType.cpfp, 30));
		const direct = await final();
		Object.assign(direct.node, {
			directFundingSender: {
				isReplay: (): boolean => false,
				quote: (): object => ({ amountSat: 5_000n, maxTotalFeeSat: 500n }),
				send: async (): Promise<object> => {
					seen.push(free(direct));
					return { status: 'ABORTED' };
				}
			}
		});
		await direct.node.sendDirectFunding({ request: 'a request' });
		expect(seen).to.deep.equal([
			[60_000, 100_000],
			[60_000, 100_000]
		]);
	});

	it('are not freed by hand while the host wants them, and are after', async () => {
		const at = await final();
		await at.node.quoteOnchain({ satsPerVbyte: 5, max: true });
		const coin = '04'.repeat(32);
		const refused = await refusal(at.node.unfreezeUtxo(coin, 0));
		expect(refused.code).to.equal('INVALID_PARAMS');
		expect(refused.message).to.match(/kept for claims on the chain/);
		expect(at.wallet.isUtxoFrozen({ txid: coin, vout: 0 })).to.equal(true);
		// Another coin that a person froze is theirs to free.
		await at.node.freezeUtxo('01'.repeat(32), 0);
		await at.node.unfreezeUtxo('01'.repeat(32), 0);
		expect(at.node.listUtxos()[0]).to.not.have.property('keptFor');
		named = undefined;
		await at.node.quoteOnchain({ satsPerVbyte: 5, max: true });
		expect(at.wallet.isUtxoFrozen({ txid: coin, vout: 0 })).to.equal(false);
	});
});
