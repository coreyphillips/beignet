/**
 * Issue #1543: a quote capped below 2 sat/vB left out the 256 vB size floor
 * updateFee prices at that rate. A 500-sat consolidate send quoted at 2 sat/vB
 * advertised 1 sat/vB for 166 sats, and updateFee then refused 256 sats
 * against the 250-sat half-output limit. Issue #2249: a reverse swap quoted
 * its funding below 2 sat/vB without the same floor.
 *
 * Fully OFFLINE: the wallet never connects (remainOffline) and the UTXOs are
 * fabricated.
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
	getScriptHash,
	IUtxo,
	Wallet
} from '../src';
import { BeignetCustomSubtype } from '../src/lightning/message/custom';
import {
	SwapWireDirection,
	decodeSwapQuote,
	encodeSwapQuoteRequest
} from '../src/lightning/swaps';
import { WalletFundingProvider } from '../src/lightning/wallet/wallet-funding-provider';
import { harness, settle } from './lightning/helpers/swap-harness';
import { writableData } from './writable-wallet-data';

const MNEMONIC =
	'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const RECIPIENT = 'bcrt1q6rz28mcfaxtmd6v789l9rrlrusdprr9pz3cppk';
const network = EAvailableNetworks.regtest;
const PATH = "m/84'/1'/0'/0/0";
const INPUT_VALUE = 1_000;
const PAYMENT = 500;
const RATE = 2;

const electrumOptions = { net, tls };

describe('Capped fee quote below 2 sat/vB (#1543)', function () {
	this.timeout(60000);

	let wallet: Wallet;
	let changeAddress: string;
	let inputs: IUtxo[];

	before(async () => {
		const res = await Wallet.create({
			mnemonic: MNEMONIC,
			network,
			addressType: EAddressType.p2wpkh,
			coinSelectPreference: ECoinSelectPreference.consolidate,
			electrumOptions,
			remainOffline: true,
			name: 'cappedquotesizefloor'
		});
		if (res.isErr()) throw res.error;
		wallet = res.value;
		// Populates the change address; the Electrum sync fails harmlessly
		// offline.
		await wallet.refreshWallet({});
		changeAddress = wallet.data.changeAddressIndex[EAddressType.p2wpkh].address;
		expect(changeAddress).to.match(/^bcrt1q/);

		const address = await wallet.getAddress({
			index: '0',
			addressType: EAddressType.p2wpkh
		});
		const node = wallet.derivePublicNode(PATH);
		if (node.isErr()) throw node.error;
		inputs = [0, 1].map((tx_pos) => ({
			address,
			index: 0,
			path: PATH,
			scriptHash: getScriptHash({ address, network }),
			height: 100,
			tx_hash: '11'.repeat(32),
			tx_pos,
			value: INPUT_VALUE,
			publicKey: node.value.publicKey.toString('hex')
		}));
	});

	after(async () => {
		await wallet?.stop();
	});

	it('rechecks funds when capping below the requested rate', async () => {
		await wallet.transaction.resetSendTransaction();
		const staged = wallet.transaction.updateSendTransaction({
			transaction: {
				inputs: [{ ...inputs[0], value: 1_700 }],
				outputs: [{ address: RECIPIENT, value: 1_472, index: 0 }],
				changeAddress
			}
		});
		if (staged.isErr()) throw staged.error;

		const quote = wallet.transaction.getTotalFeeObj({ satsPerByte: 1.5 });
		if (quote.isErr()) throw quote.error;
		expect(quote.value.maxSatPerByte).to.equal(0);
		expect(quote.value.satsPerByte).to.equal(0);
		expect(quote.value.totalFee).to.equal(228);

		const fee = wallet.transaction.updateFee({
			satsPerByte: quote.value.satsPerByte
		});
		if (fee.isErr()) throw fee.error;
		expect(fee.value.fee).to.equal(quote.value.totalFee);
	});

	[1, 2].forEach((inputCount) => {
		it(`advertises a rate updateFee accepts for ${inputCount} input(s)`, async () => {
			await wallet.transaction.resetSendTransaction();
			const staged = wallet.transaction.updateSendTransaction({
				transaction: {
					inputs: inputs.slice(0, inputCount),
					outputs: [{ address: RECIPIENT, value: PAYMENT, index: 0 }],
					changeAddress,
					satsPerByte: RATE
				}
			});
			if (staged.isErr()) throw staged.error;

			const quote = wallet.transaction.getTotalFeeObj({ satsPerByte: RATE });
			if (quote.isErr()) throw quote.error;
			// At 1 sat/vB the floor prices 256 vB, which is over half the payment.
			expect(quote.value.maxSatPerByte).to.equal(0);
			expect(quote.value.satsPerByte).to.equal(0);

			const fee = wallet.transaction.updateFee({
				satsPerByte: quote.value.satsPerByte
			});
			if (fee.isErr()) throw new Error(fee.error.message);
			expect(fee.value.fee).to.equal(quote.value.totalFee);
		});
	});

	it("quotes a reverse swap's funding at no less than updateFee prices it at 1 sat/vB (#2249)", async () => {
		// The funding send: two P2WPKH coins, a fixed 20,000 sat P2WSH output
		// and ample change.
		await wallet.transaction.resetSendTransaction();
		const contract = bitcoin.payments.p2wsh({
			hash: Buffer.alloc(32, 1),
			network: bitcoin.networks.regtest
		}).address!;
		const staged = wallet.transaction.updateSendTransaction({
			transaction: {
				inputs: inputs.map((input) => ({ ...input, value: 15_000 })),
				outputs: [{ address: contract, value: 20_000, index: 0 }],
				changeAddress
			}
		});
		if (staged.isErr()) throw staged.error;
		const fee = wallet.transaction.updateFee({ satsPerByte: 1 });
		if (fee.isErr()) throw new Error(fee.error.message);
		expect(fee.value.fee).to.equal(256);

		// The issue's terms: no flat fee, 1,000 ppm, 1 sat/vB.
		const h = await harness({
			feeRate: 1,
			config: { flatFeeSat: 0n, feePpm: 1_000 }
		});
		try {
			h.client.sendCustomMessage(
				h.provider.id,
				BeignetCustomSubtype.SWAP_QUOTE_REQUEST,
				encodeSwapQuoteRequest({
					requestId: crypto.randomBytes(8),
					direction: SwapWireDirection.REVERSE,
					amountSat: 20_000n
				})
			);
			await settle();
			const quotes = h.provider.sent.filter(
				(s) => s.subtype === BeignetCustomSubtype.SWAP_QUOTE
			);
			expect(quotes).to.have.length(1);
			const quote = decodeSwapQuote(quotes[0].payload);
			expect(quote.accepted, quote.reasonText).to.equal(true);
			expect(quote.minerFeeSat >= BigInt(fee.value.fee)).to.equal(
				true,
				`${quote.minerFeeSat} sat quoted, ${fee.value.fee} sat paid`
			);
			expect(quote.minerFeeSat).to.equal(256n);
			expect(quote.invoiceAmountMsat).to.equal(20_276_000n);
		} finally {
			h.engine.stop();
		}
	});

	it("quotes a reverse swap's funding at what the funding provider pays below 2 sat/vB, for each shape up to 256 vB (#2249)", async () => {
		// The engine's miner fee at each rate, on the issue's terms.
		const quoted = new Map<number, bigint>();
		for (const rate of [1, 1.5, 1.99]) {
			const h = await harness({
				feeRate: rate,
				config: { flatFeeSat: 0n, feePpm: 1_000 }
			});
			try {
				h.client.sendCustomMessage(
					h.provider.id,
					BeignetCustomSubtype.SWAP_QUOTE_REQUEST,
					encodeSwapQuoteRequest({
						requestId: crypto.randomBytes(8),
						direction: SwapWireDirection.REVERSE,
						amountSat: 20_000n
					})
				);
				await settle();
				const quotes = h.provider.sent.filter(
					(s) => s.subtype === BeignetCustomSubtype.SWAP_QUOTE
				);
				expect(quotes).to.have.length(1);
				const quote = decodeSwapQuote(quotes[0].payload);
				expect(quote.accepted, quote.reasonText).to.equal(true);
				quoted.set(rate, quote.minerFeeSat);
			} finally {
				h.engine.stop();
			}
		}

		// The send the node's fundOutput asks for: the funding provider's
		// buildFundingTransaction, through wallet.send and its own coin
		// selection, paying 20,000 sats to a P2WSH contract.
		const contract = bitcoin.payments.p2wsh({
			hash: Buffer.alloc(32, 1),
			network: bitcoin.networks.regtest
		}).address!;
		for (const addressType of [EAddressType.p2wpkh, EAddressType.p2tr]) {
			const res = await Wallet.create({
				mnemonic: MNEMONIC,
				network,
				addressType,
				electrumOptions,
				remainOffline: true,
				name: `cappedquotefunding${addressType}`
			});
			if (res.isErr()) throw res.error;
			const funder = res.value;
			try {
				await funder.refreshWallet({});
				const source = funder.data.addressIndex[addressType];
				let next = 0;
				const coin = (value: number): IUtxo => ({
					address: source.address,
					index: source.index,
					path: source.path,
					scriptHash: source.scriptHash,
					height: 100,
					tx_hash: (++next).toString(16).padStart(64, '0'),
					tx_pos: 0,
					value,
					publicKey: source.publicKey
				});
				// One coin and two, each with change: every shape the provider
				// builds that the 256 vB minimum covers.
				for (const values of [[60_000], [12_000, 12_000]]) {
					for (const [rate, minerFeeSat] of quoted) {
						const coins = values.map(coin);
						const data = writableData(funder);
						data.utxos = coins;
						data.balance = coins.reduce((sum, c) => sum + c.value, 0);
						const built = await new WalletFundingProvider(
							funder as never
						).buildFundingTransaction(contract, 20_000n, rate);
						const tx = bitcoin.Transaction.fromHex(built.txHex);
						const label = `${addressType}, ${values.length} coin(s), ${rate} sat/vB`;
						expect(tx.ins, label).to.have.length(values.length);
						expect(tx.outs, label).to.have.length(2);
						expect(tx.virtualSize(), label).to.be.below(256);
						const paid =
							coins.reduce((sum, c) => sum + c.value, 0) -
							tx.outs.reduce((sum, o) => sum + o.value, 0);
						expect(paid, label).to.equal(Number(minerFeeSat));
					}
				}
			} finally {
				await funder.stop();
			}
		}
	});
});
