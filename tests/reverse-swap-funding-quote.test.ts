/**
 * Issue #2263: a reverse swap quoted its miner fee on a fixed 200 vB (256 vB
 * below 2 sat/vB) and built its funding at the live rate, so the provider
 * paid the rest of any larger funding, any dust left with no change output,
 * and any rate drift. The quote is now the wallet's own price of the send,
 * and the funding builds at the quoted rate.
 *
 * The swap engine runs over a real Wallet and WalletFundingProvider. Fully
 * OFFLINE: the wallet never connects and the UTXOs are fabricated.
 */

import { expect } from 'chai';
import crypto from 'crypto';
import net from 'net';
import tls from 'tls';
import * as bitcoin from 'bitcoinjs-lib';

import {
	EAddressType,
	EAvailableNetworks,
	ECoinSelectPreference,
	IUtxo,
	Wallet
} from '../src';
import { BeignetCustomSubtype } from '../src/lightning/message/custom';
import {
	ISwapCreateAck,
	ISwapQuote,
	ISwapRecord,
	SwapWireDirection,
	decodeSwapCreateAck,
	decodeSwapQuote,
	encodeSwapCreate,
	encodeSwapQuoteRequest
} from '../src/lightning/swaps';
import { WalletFundingProvider } from '../src/lightning/wallet/wallet-funding-provider';
import {
	IClientSwap,
	ISwapHarness,
	clientSwap,
	harness,
	settle
} from './lightning/helpers/swap-harness';
import { writableData } from './writable-wallet-data';

const MNEMONIC =
	'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const AMOUNT = 20_000n;

describe("Reverse swap quotes at the wallet's price of the funding (#2263)", function () {
	this.timeout(60000);

	const wallets = new Map<EAddressType, Wallet>();
	let nextTxid = 0;

	before(async () => {
		for (const addressType of [EAddressType.p2wpkh, EAddressType.p2tr]) {
			const res = await Wallet.create({
				mnemonic: MNEMONIC,
				network: EAvailableNetworks.regtest,
				addressType,
				electrumOptions: { net, tls },
				remainOffline: true,
				name: `reverseswapfundingquote${addressType}`
			});
			if (res.isErr()) throw res.error;
			// Populates the addresses; the Electrum sync fails harmlessly offline.
			await res.value.refreshWallet({});
			wallets.set(addressType, res.value);
		}
	});

	after(async () => {
		for (const wallet of wallets.values()) await wallet.stop();
	});

	/** Give the wallet these coins and no others. */
	function setCoins(
		values: number[],
		addressType = EAddressType.p2wpkh
	): { wallet: Wallet; coins: IUtxo[] } {
		const wallet = wallets.get(addressType)!;
		const source = wallet.data.addressIndex[addressType];
		const coins = values.map((value) => ({
			address: source.address,
			index: source.index,
			path: source.path,
			scriptHash: source.scriptHash,
			height: 100,
			tx_hash: (++nextTxid).toString(16).padStart(64, '0'),
			tx_pos: 0,
			value,
			publicKey: source.publicKey
		}));
		const data = writableData(wallet);
		data.utxos = coins;
		data.balance = values.reduce((sum, value) => sum + value, 0);
		return { wallet, coins };
	}

	/** The engine with the closures the node gives it, over a real wallet. */
	function engineOver(wallet: Wallet, feeRate: number): Promise<ISwapHarness> {
		const provider = new WalletFundingProvider(wallet as never);
		return harness({
			feeRate,
			config: { flatFeeSat: 0n, feePpm: 1_000 },
			deps: {
				quoteFundingFee: (address, amountSat, rate) =>
					provider.quoteFundingFee(address, amountSat, rate),
				fundOutput: async (address, amountSat, rate) => {
					const built = await provider.buildFundingTransaction(
						address,
						amountSat,
						rate
					);
					return {
						txHex: built.txHex,
						txid: built.txid,
						vout: built.outputIndex
					};
				}
			}
		});
	}

	async function askQuote(h: ISwapHarness): Promise<ISwapQuote> {
		h.client.sendCustomMessage(
			h.provider.id,
			BeignetCustomSubtype.SWAP_QUOTE_REQUEST,
			encodeSwapQuoteRequest({
				requestId: crypto.randomBytes(8),
				direction: SwapWireDirection.REVERSE,
				amountSat: AMOUNT
			})
		);
		await settle();
		const frame = h.provider.sent.find(
			(s) => s.subtype === BeignetCustomSubtype.SWAP_QUOTE
		);
		return decodeSwapQuote(frame!.payload);
	}

	async function quote(h: ISwapHarness): Promise<ISwapQuote> {
		const answer = await askQuote(h);
		expect(answer.accepted, answer.reasonText).to.equal(true);
		return answer;
	}

	async function create(
		h: ISwapHarness,
		swap: IClientSwap
	): Promise<ISwapCreateAck> {
		h.client.sendCustomMessage(
			h.provider.id,
			BeignetCustomSubtype.SWAP_CREATE,
			encodeSwapCreate({
				requestId: crypto.randomBytes(8),
				direction: SwapWireDirection.REVERSE,
				paymentHash: swap.paymentHash,
				claimPubkey: swap.claimPubkey,
				onchainAmountSat: AMOUNT,
				maxTotalFeeSat: 10_000n
			})
		);
		await settle();
		const frame = h.provider.sent.find(
			(s) => s.subtype === BeignetCustomSubtype.SWAP_CREATE_ACK
		);
		return decodeSwapCreateAck(frame!.payload);
	}

	/** Create the swap, move the live rate, pay the hold, and fund. */
	async function fund(h: ISwapHarness, liveRate: number): Promise<ISwapRecord> {
		const swap = clientSwap();
		const ack = await create(h, swap);
		expect(ack.accepted, ack.reasonText).to.equal(true);
		h.feeRate = liveRate;
		const [created] = h.ledger.list();
		const funded = new Promise<void>((resolve, reject) => {
			h.engine.on('swap:funding', () => resolve());
			h.engine.on('swap:failed', (e) => reject(new Error(String(e.reason))));
		});
		h.holds.hold(
			swap.paymentHash,
			BigInt(created.invoiceMsat),
			created.refundHeight + 60
		);
		await funded;
		return h.ledger.get(created.id)!;
	}

	const cases: Array<{
		name: string;
		values: number[];
		rate: number;
		addressType?: EAddressType;
		prefer?: ECoinSelectPreference;
		freezeFirst?: boolean;
		/** Coins at the end of the list under a pledge that has expired. */
		expiredPledges?: number;
		ins: number;
		outs: number;
	}> = [
		{ name: 'one coin', values: [60_000], rate: 2, ins: 1, outs: 2 },
		{
			name: "two coins, the issue's case",
			values: [12_000, 12_000],
			rate: 2,
			ins: 2,
			outs: 2
		},
		{
			name: 'three coins below 2 sat/vB',
			values: [9_000, 9_000, 9_000],
			rate: 1,
			ins: 3,
			outs: 2
		},
		{
			name: 'twelve coins',
			values: Array(12).fill(5_000),
			rate: 3.5,
			ins: 12,
			outs: 2
		},
		{
			name: 'a leftover too small for change',
			values: [20_500],
			rate: 2,
			ins: 1,
			outs: 1
		},
		{
			name: 'three P2TR coins',
			values: [9_000, 9_000, 9_000],
			rate: 1.5,
			addressType: EAddressType.p2tr,
			ins: 3,
			outs: 2
		},
		{
			name: 'only the coins the preference selects',
			values: [9_000, 60_000, 9_000],
			rate: 2,
			prefer: ECoinSelectPreference.large,
			ins: 1,
			outs: 2
		},
		{
			name: 'no frozen coin',
			values: [60_000, 60_000],
			rate: 2,
			freezeFirst: true,
			ins: 1,
			outs: 2
		},
		{
			name: 'coins whose pledges have expired',
			values: [60_000, ...Array(11).fill(5_000)],
			rate: 3.5,
			expiredPledges: 11,
			ins: 12,
			outs: 2
		}
	];
	for (const c of cases) {
		// Live rates either side of the quoted one, inside the refusal bound.
		for (const drift of [0.95, 1, 1.9]) {
			it(`quotes what the funding pays: ${c.name}, live rate x${drift}`, async () => {
				const { wallet, coins } = setCoins(c.values, c.addressType);
				const preference = wallet.coinSelectPreference;
				if (c.prefer) wallet.updateCoinSelectPreference(c.prefer);
				if (c.freezeFirst) {
					const frozen = await wallet.freezeUtxo({
						txid: coins[0].tx_hash,
						index: 0
					});
					if (frozen.isErr()) throw frozen.error;
				}
				if (c.expiredPledges) {
					for (const coin of coins.slice(-c.expiredPledges)) {
						const pledged = await wallet.freezeUtxo({
							txid: coin.tx_hash,
							index: 0,
							tag: 'funding-pledge'
						});
						if (pledged.isErr()) throw pledged.error;
						const entry = wallet
							.listFrozenUtxos()
							.find((f) => f.tx_hash === coin.tx_hash)!;
						entry.frozenAt = Date.now() - 11 * 60_000;
					}
				}
				const h = await engineOver(wallet, c.rate);
				try {
					const quoted = await quote(h);
					const record = await fund(h, c.rate * drift);
					const tx = bitcoin.Transaction.fromHex(record.fundingTxHex!);
					expect(tx.ins).to.have.length(c.ins);
					expect(tx.outs).to.have.length(c.outs);
					const values = new Map(coins.map((u) => [u.tx_hash, u.value]));
					const paid =
						tx.ins.reduce(
							(sum, i) =>
								sum +
								values.get(Buffer.from(i.hash).reverse().toString('hex'))!,
							0
						) - tx.outs.reduce((sum, o) => sum + o.value, 0);
					expect(paid).to.equal(Number(quoted.minerFeeSat));
					expect(record.minerFeeSat).to.equal(String(paid));
				} finally {
					h.engine.stop();
					wallet.updateCoinSelectPreference(preference);
				}
			});
		}
	}

	it('prices without staging or freezing anything in the wallet', async () => {
		const { wallet, coins } = setCoins([12_000, 12_000]);
		await wallet.transaction.resetSendTransaction();
		const h = await engineOver(wallet, 2);
		try {
			await quote(h);
			expect(wallet.transaction.data.inputs).to.have.length(0);
			expect(wallet.transaction.data.outputs).to.have.length(0);
			for (const coin of coins)
				expect(wallet.isUtxoFrozen(coin.tx_hash, coin.tx_pos)).to.equal(false);
		} finally {
			h.engine.stop();
		}
	});

	it('falls back to the fixed estimate while the wallet is short of coins', async () => {
		for (const values of [[], [12_000]]) {
			const { wallet } = setCoins(values);
			const h = await engineOver(wallet, 2);
			try {
				expect((await quote(h)).minerFeeSat).to.equal(400n);
			} finally {
				h.engine.stop();
			}
		}
	});

	it('refuses the swap at a rate the wallet refuses to send at', async () => {
		// The fee is over half the payment: on one coin, on twenty, and on so
		// many that the wallet refuses every rate.
		for (const [values, rate] of [
			[[60_000], 100],
			[Array(20).fill(5_000), 10],
			[Array(150).fill(5_000), 2]
		] as Array<[number[], number]>) {
			const { wallet } = setCoins(values);
			const h = await engineOver(wallet, rate);
			try {
				expect((await askQuote(h)).accepted).to.equal(false);
				expect((await create(h, clientSwap())).accepted).to.equal(false);
				expect(h.ledger.list()).to.have.length(0);
				expect(h.holds.invoices.size).to.equal(0);
			} finally {
				h.engine.stop();
			}
		}
	});

	it('has no price from a wallet without getFeeInfo', async () => {
		const provider = new WalletFundingProvider({} as never);
		expect(await provider.quoteFundingFee('unused', AMOUNT, 2)).to.equal(null);
	});
});
