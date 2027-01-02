/**
 * The coins that a host wants kept for the claims of asset payments to come,
 * over the real `Wallet`, built offline with coins put into it: which ones the
 * provider keeps, that the wallet's own payments leave them, and when they are
 * free again.
 */
import { expect } from 'chai';
import net from 'net';
import tls from 'tls';
import { address, networks, Transaction } from 'bitcoinjs-lib';
import {
	createMemoryStorage,
	EAddressType,
	EAvailableNetworks,
	err,
	IUtxo,
	ok,
	Wallet
} from '../../../src';
import type { ISponsorCoinRule } from '../../../src/lightning/node/types';
import { WalletFundingProvider } from '../../../src/lightning/wallet/wallet-funding-provider';

const MNEMONIC =
	'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
/** BIP 173's regtest vector: an address that no test wallet derives. */
const FOREIGN = 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080';
/** What a coin needs to pay for a claim at 10 sat/vB. */
const CLAIM = 4_030n;
/** An hour and a half, longer than a pledge of a talk stands. */
const LATER = 90 * 60_000;

describe('The coins that a host wants kept for claims to come', function () {
	this.timeout(60_000);
	const { now } = Date;
	let wallet: Wallet;
	let provider: WalletFundingProvider;
	let rule: ISponsorCoinRule | undefined;
	let reads: number;

	afterEach(async (): Promise<void> => {
		Date.now = now;
		await wallet?.stop();
	});

	/** The provider of a run over the wallet, which asks for the rule each time. */
	const run = (): void => {
		reads = 0;
		provider = new WalletFundingProvider(wallet as never);
		provider.keepSponsorCoins((): ISponsorCoinRule | undefined => {
			reads++;
			return rule;
		});
	};
	const withCoins = async (
		...coins: (number | Partial<IUtxo>)[]
	): Promise<void> => {
		const made = await Wallet.create({
			mnemonic: MNEMONIC,
			name: 'claimcoins',
			network: EAvailableNetworks.regtest,
			storage: createMemoryStorage(new Map<string, string>()),
			electrumOptions: { net, tls },
			remainOffline: true
		});
		if (made.isErr()) throw made.error;
		wallet = made.value;
		await wallet.refreshWallet({});
		const at = wallet.data.addressIndex[EAddressType.p2wpkh];
		const script = address.toOutputScript(at.address, networks.regtest);
		const before = new Map<string, string>();
		const utxos = coins.map((coin, n): IUtxo => {
			const { value = 0, height = 100 } =
				typeof coin === 'number' ? { value: coin } : coin;
			const tx = new Transaction();
			tx.addInput(Buffer.alloc(32, 1), n);
			tx.addOutput(script, value);
			before.set(tx.getId(), tx.toHex());
			return {
				address: at.address,
				index: at.index,
				path: at.path,
				scriptHash: at.scriptHash,
				publicKey: at.publicKey,
				height,
				tx_hash: tx.getId(),
				tx_pos: 0,
				value
			};
		});
		wallet.electrum.getTransactions = (async ({
			txHashes
		}: {
			txHashes: { tx_hash: string }[];
		}) =>
			ok({
				data: txHashes.map(({ tx_hash }) => ({
					data: { tx_hash },
					result: { txid: tx_hash, hex: before.get(tx_hash) }
				}))
			})) as never;
		const set = await wallet.updateData({
			utxos,
			balance: utxos.reduce((sum, { value }) => sum + value, 0)
		});
		if (set.isErr()) throw set.error;
		run();
	};
	/** What the host names, beside what the payments under way need. */
	const names = (
		count: number,
		mostSatoshis = 20_000n,
		of: Partial<ISponsorCoinRule> = {}
	): void => {
		rule = {
			held: new Set(),
			spends: 0,
			coinSatoshis: CLAIM,
			toCome: { count, mostSatoshis },
			...of
		};
	};
	const valueOf = (key: string): number =>
		wallet
			.listUtxos()
			.find(({ tx_hash, tx_pos }) => `${tx_hash}:${tx_pos}` === key)!.value;
	const txidOf = (sats: number): string =>
		wallet.listUtxos().find(({ value }) => value === sats)!.tx_hash;
	const sorted = (values: number[]): number[] => values.sort((a, b) => a - b);
	/** What the wallet has set aside, which is what the provider says it has. */
	const kept = (): number[] => {
		const frozen = sorted(wallet.listFrozenUtxos().map(({ value }) => value));
		expect(sorted([...provider.claimCoins()].map(valueOf))).to.deep.equal(
			frozen
		);
		return frozen;
	};
	const spent = (hex: string): number[] =>
		sorted(
			Transaction.fromHex(hex).ins.map(({ hash }) =>
				valueOf(Buffer.from(hash).reverse().toString('hex') + ':0')
			)
		);

	it('are the smallest that pay for a claim, no more than it names and none larger than it says', async () => {
		await withCoins(4_029, 100_000, 20_000, 12_000, 9_000, 20_001);
		names(2);
		await provider.renewClaimCoins();
		expect(kept()).to.deep.equal([9_000, 12_000]);
		names(9);
		await provider.renewClaimCoins();
		expect(kept()).to.deep.equal([9_000, 12_000, 20_000]);
	});

	it('are confirmed', async () => {
		await withCoins({ value: 9_000, height: 0 }, 12_000);
		names(2);
		await provider.renewClaimCoins();
		expect(kept()).to.deep.equal([12_000]);
	});

	it('hold those for the payments under way among them', async () => {
		await withCoins(9_000, 12_000, 20_000, 100_000);
		names(3, 20_000n, { spends: 1 });
		await provider.renewClaimCoins();
		expect(kept()).to.deep.equal([9_000, 12_000, 20_000]);
		// What is under way takes a large one too, as it always did.
		names(1, 20_000n, { spends: 4 });
		await provider.renewClaimCoins();
		expect(kept()).to.deep.equal([9_000, 12_000, 20_000, 100_000]);
	});

	it('stay where the wallet sends, and where it sends everything', async () => {
		await withCoins(9_000, 12_000, 50_000, 100_000);
		names(2);
		await provider.renewClaimCoins();
		const payment = await wallet.send({
			address: FOREIGN,
			amount: 120_000,
			satsPerByte: 2,
			broadcast: false
		});
		if (payment.isErr()) throw payment.error;
		expect(spent(payment.value)).to.deep.equal([50_000, 100_000]);
		const all = await wallet.sendMax({
			address: FOREIGN,
			satsPerByte: 2,
			broadcast: false
		});
		if (all.isErr()) throw all.error;
		expect(spent(all.value)).to.deep.equal([50_000, 100_000]);
	});

	it('stay where a channel is opened, and one that is named is refused with the reason', async () => {
		await withCoins(50_000, 80_000, 60_000, 12_000, 9_000);
		names(2);
		await provider.renewClaimCoins();
		const { inputs } = await provider.selectMaxDualFundingInputs();
		expect(inputs).to.have.length(3);
		expect(sorted([...provider.claimCoins()].map(valueOf))).to.deep.equal([
			9_000, 12_000
		]);
		const refused = await provider
			.selectDualFundingInputs(5_000n, 1_000, true, false, {
				utxos: [{ txid: txidOf(9_000), vout: 0 }]
			})
			.then(
				(): string => 'taken',
				(error): string => (error as Error).message
			);
		expect(refused).to.match(/^SPONSOR_COINS_RESERVED: /);
	});

	it('are free again at the next asking after it names fewer, and after it names none', async () => {
		await withCoins(9_000, 12_000, 20_000);
		names(3);
		await provider.renewClaimCoins();
		expect(kept()).to.have.length(3);
		names(1);
		await provider.renewClaimCoins();
		expect(kept()).to.deep.equal([9_000]);
		names(0);
		await provider.renewClaimCoins();
		expect(kept()).to.deep.equal([]);
	});

	it('are free again once they no longer pay for a claim', async () => {
		await withCoins(9_000, 12_000, 20_000);
		names(3);
		await provider.renewClaimCoins();
		names(3, 60_000n, { coinSatoshis: 12_001n });
		await provider.renewClaimCoins();
		expect(kept()).to.deep.equal([20_000]);
	});

	it('are asked for at each block', async () => {
		await withCoins(9_000, 12_000);
		names(2);
		await provider.renewFinalOpeningPledges();
		expect(kept()).to.deep.equal([9_000, 12_000]);
		names(0);
		await provider.renewFinalOpeningPledges();
		expect(kept()).to.deep.equal([]);
	});

	it('are taken by a claim first, and the next ones take their place', async () => {
		await withCoins(9_000, 12_000, 20_000, 100_000);
		names(2);
		await provider.renewClaimCoins();
		const { inputs } = await provider.selectFeeBumpInputs(2_000n, 1_000, {
			confirmedOnly: true,
			sponsorCoins: 'first'
		} as never);
		expect(inputs).to.have.length(1);
		expect(Transaction.fromBuffer(inputs[0].prevTx).getId()).to.equal(
			txidOf(9_000)
		);
		names(2, 20_000n, { held: new Set([txidOf(9_000) + ':0']) });
		await provider.renewClaimCoins();
		// The one that the claim holds is for a claim as well.
		expect(kept()).to.deep.equal([9_000, 12_000, 20_000]);
	});

	it('are the same ones after a start, and free where the wallet starts without the host', async () => {
		await withCoins(9_000, 12_000, 20_000);
		names(2);
		await provider.renewClaimCoins();
		run();
		await provider.renewFinalOpeningPledges();
		expect(
			await provider.releaseUnfinishedPledges(() => new Set<string>())
		).to.equal(true);
		expect(kept()).to.deep.equal([9_000, 12_000]);
		run();
		names(0);
		delete rule!.toCome;
		await provider.renewFinalOpeningPledges();
		expect(
			await provider.releaseUnfinishedPledges(() => new Set<string>())
		).to.equal(true);
		expect(wallet.listFrozenUtxos()).to.deep.equal([]);
	});

	it('outlast a long time without a block', async () => {
		await withCoins(9_000, 12_000, 20_000);
		names(2);
		await provider.renewClaimCoins();
		Date.now = (): number => now() + LATER;
		await provider.renewClaimCoins();
		expect(kept()).to.deep.equal([9_000, 12_000]);
	});

	it('are none where the rule has no such number: nothing is asked or said between blocks', async () => {
		await withCoins(9_000, 12_000, 20_000);
		names(0, 0n, { spends: 1 });
		delete rule!.toCome;
		await provider.renewFinalOpeningPledges();
		expect(wallet.listFrozenUtxos().map(({ value }) => value)).to.deep.equal([
			9_000
		]);
		expect([...provider.claimCoins()]).to.deep.equal([]);
		const before = reads;
		rule!.spends = 2;
		await provider.renewClaimCoins();
		expect(reads).to.equal(before);
		expect(wallet.listFrozenUtxos()).to.have.length(1);
		// Nor by the first asking of a run, or in a wallet whose node has no rule.
		for (const first of [rule, undefined]) {
			rule = first;
			run();
			await provider.renewClaimCoins();
			expect(wallet.listFrozenUtxos()).to.have.length(1);
			expect([...provider.claimCoins()]).to.deep.equal([]);
		}
	});

	it('are nothing to wait for where the node has no rule', async () => {
		await withCoins(50_000, 100_000);
		rule = undefined;
		const order: string[] = [];
		const sending = wallet.withSendLock(
			() => new Promise<void>((done) => void setTimeout(done, 100))
		);
		const opening = provider
			.buildFundingTransaction(FOREIGN, 60_000n, 2)
			.then((): unknown => order.push('opening'));
		await provider.renewClaimCoins();
		order.push('asked');
		await Promise.all([sending, opening]);
		expect(order).to.deep.equal(['asked', 'opening']);
	});

	it('are not said to stay where the wallet refused to freeze them', async () => {
		await withCoins(9_000, 12_000, 20_000);
		const freeze = wallet.freezeUtxoIfUnfrozen.bind(wallet);
		const refused = txidOf(9_000);
		wallet.freezeUtxoIfUnfrozen = async (coin): ReturnType<typeof freeze> =>
			coin.txid === refused ? err('the disk is full') : freeze(coin);
		names(2);
		await provider.renewClaimCoins();
		expect(kept()).to.deep.equal([12_000]);
	});

	it('wait for a choice of coins that is under way, which may wait for a payment of the wallet', async () => {
		await withCoins(9_000, 12_000, 50_000, 100_000);
		names(2);
		const order: string[] = [];
		const opening = provider
			.buildFundingTransaction(FOREIGN, 60_000n, 2)
			.then((): unknown => order.push('opening'));
		const payment = provider.renewClaimCoins().then(() =>
			wallet.withSendLock(async (locked) => {
				order.push('payment');
				return locked.sendMax({
					address: FOREIGN,
					satsPerByte: 2,
					broadcast: false
				});
			})
		);
		await Promise.all([opening, payment]);
		expect(order).to.deep.equal(['opening', 'payment']);
		expect(sorted([...provider.claimCoins()].map(valueOf))).to.deep.equal([
			9_000, 12_000
		]);
	});
});
