/**
 * #2187 Step 6c1, contract section 10 with v1.1 (Q1 (a), section 7): a
 * kept coin is frozen in the wallet, so the real `Wallet`'s own sends and
 * send max leave it. The wallet is built offline as
 * tests/utxo-freeze.test.ts builds it, its coins injected confirmed, with
 * a `WalletFundingProvider` over it.
 *
 * - M1: coins 10,000, 20,000 and 100,000, a rule keeping one coin of at
 *   least 4,030: `sendMax` sends 120,000 less its fee, the 10,000 coin
 *   unspent; the max estimate equal.
 * - M2: M1: a send of 125,000 refused with the wallet's own text; a send
 *   of 100,000 built.
 * - M3 (guard): no rule: `sendMax` sweeps all three.
 *
 * Mutants are listed in the worker's mutants log (the worker's
 * mutants-<head>.log names each).
 */
import { expect } from 'chai';
import net from 'net';
import tls from 'tls';
import {
	decodeRawTransaction,
	EAddressType,
	EAvailableNetworks,
	IUtxo,
	Wallet,
	createMemoryStorage
} from '../../../src';
import { WalletFundingProvider } from '../../../src/lightning/wallet/wallet-funding-provider';
import { member } from '../helpers/asset-payments-held';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const MNEMONIC =
	'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
/** BIP 173's regtest vector: an address no test wallet derives. */
const FOREIGN = 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080';

async function walletWith(
	name: string,
	values: number[]
): Promise<{ wallet: Wallet; coins: IUtxo[] }> {
	const res = await Wallet.create({
		mnemonic: MNEMONIC,
		name,
		network: EAvailableNetworks.regtest,
		storage: createMemoryStorage(new Map<string, string>()),
		electrumOptions: { net, tls },
		remainOffline: true
	});
	if (res.isErr()) throw res.error;
	const wallet = res.value;
	await wallet.refreshWallet({});
	const source = wallet.data.addressIndex[EAddressType.p2wpkh];
	const coins = values.map(
		(value, n): IUtxo => ({
			address: source.address,
			index: source.index,
			path: source.path,
			scriptHash: source.scriptHash,
			height: 100,
			tx_hash: (n + 1).toString(16).padStart(2, '0').repeat(32),
			tx_pos: 0,
			value,
			publicKey: source.publicKey
		})
	);
	const set = await wallet.updateData({
		utxos: [...wallet.data.utxos, ...coins],
		balance: wallet.data.balance + values.reduce((a, b) => a + b, 0)
	});
	if (set.isErr()) throw set.error;
	return { wallet, coins };
}

/** The inputs and the output total of a built transaction. */
function readTx(wallet: Wallet, hex: string): { vin: string[]; out: number } {
	const decoded = decodeRawTransaction(hex, wallet.network);
	if (decoded.isErr()) throw decoded.error;
	return {
		vin: decoded.value.vin.map((v: Any) => v.txid as string),
		out: decoded.value.vout.reduce((a: number, v: Any) => a + v.value, 0)
	};
}

describe('Routed asset payments: the wallet sends and send max leave the kept coins (#2187 Step 6c1, section 10 with v1.1, M1 to M3)', function () {
	this.timeout(60000);
	let wallet: Wallet | undefined;
	afterEach(async () => {
		await wallet?.stop();
		wallet = undefined;
	});

	/** M1's wallet with its 10,000 coin kept by the provider's rule. */
	async function keptWallet(name: string): Promise<IUtxo[]> {
		const made = await walletWith(name, [10_000, 20_000, 100_000]);
		wallet = made.wallet;
		const p: Any = new WalletFundingProvider(wallet as never);
		member<(r: () => unknown) => void>(
			p,
			'keepSponsorCoins'
		)(() => ({
			held: new Set<string>(),
			spends: 1,
			coinSatoshis: 4_030n
		}));
		await p.renewFinalOpeningPledges();
		expect(wallet.isUtxoFrozen(made.coins[0].tx_hash, 0)).to.equal(true);
		return made.coins;
	}

	it('M1. a kept 10,000 coin: send max sends 120,000 less its fee and leaves the kept coin; the estimate equal', async () => {
		const coins = await keptWallet('sponsorm1');
		const estimate = wallet!.transaction.estimateTransactionCosts({
			customFeeRate: 2
		});
		if (estimate.isErr()) throw estimate.error;
		expect(estimate.value.amount + estimate.value.fee).to.equal(120_000);
		const res = await wallet!.sendMax({
			address: FOREIGN,
			satsPerByte: 2,
			broadcast: false
		});
		if (res.isErr()) throw res.error;
		const tx = readTx(wallet!, res.value);
		expect(tx.vin.sort()).to.deep.equal(
			[coins[1].tx_hash, coins[2].tx_hash].sort()
		);
		expect(tx.out).to.equal(estimate.value.amount);
		await wallet!.resetSendTransaction();
	});

	it("M2. a send the kept coin would cover is refused with the wallet's own text; one that leaves it is built", async () => {
		const coins = await keptWallet('sponsorm2');
		const refused = await wallet!.send({
			address: FOREIGN,
			amount: 125_000,
			satsPerByte: 2,
			broadcast: false
		});
		expect(refused.isErr()).to.equal(true);
		expect(String((refused as Any).error.message)).to.not.match(
			/SPONSOR_COINS_RESERVED/
		);
		await wallet!.resetSendTransaction();
		const sent = await wallet!.send({
			address: FOREIGN,
			amount: 100_000,
			satsPerByte: 2,
			broadcast: false
		});
		if (sent.isErr()) throw sent.error;
		expect(readTx(wallet!, sent.value).vin).to.not.include(coins[0].tx_hash);
		await wallet!.resetSendTransaction();
	});

	it('M3 (guard). no rule: send max sweeps all three', async () => {
		const made = await walletWith('sponsorm3', [10_000, 20_000, 100_000]);
		wallet = made.wallet;
		const p: Any = new WalletFundingProvider(wallet as never);
		await p.renewFinalOpeningPledges();
		const res = await wallet.sendMax({
			address: FOREIGN,
			satsPerByte: 2,
			broadcast: false
		});
		if (res.isErr()) throw res.error;
		expect(readTx(wallet, res.value).vin.sort()).to.deep.equal(
			made.coins.map((c) => c.tx_hash).sort()
		);
		await wallet.resetSendTransaction();
	});
});
