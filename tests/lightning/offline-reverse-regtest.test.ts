import assert from 'node:assert/strict';
import * as bitcoin from 'bitcoinjs-lib';
import {
	authorize,
	complete,
	contract,
	presign,
	recoveryBlocks
} from '../../scripts/regtest-live/offline-reverse/protocol';
import { getPublicKey } from '../../src/lightning/crypto/ecdh';
import { encode } from '../../src/lightning/invoice/encode';
import { Network } from '../../src/lightning/invoice/types';
import { extractSwapPreimage } from '../../src/lightning/swaps/transactions';

describe('Regtest offline reverse handoff', () => {
	const network = bitcoin.networks.regtest;
	const claimKey = Buffer.alloc(32, 1);
	const providerKey = Buffer.alloc(32, 2);
	const refundKey = Buffer.alloc(32, 3);
	const receipt = Buffer.alloc(32, 4);
	const payout = bitcoin.payments.p2wpkh({
		pubkey: getPublicKey(claimKey),
		network
	});
	const order = {
		provider: getPublicKey(providerKey).toString('hex'),
		claimPubkey: getPublicKey(claimKey).toString('hex'),
		destination: payout.address!,
		paySat: 100_600,
		lockedSat: 100_000,
		receiveSat: 99_700
	};
	const invoice = {
		network: Network.REGTEST,
		timestamp: 1_700_000_000,
		expiry: 600,
		minFinalCltvExpiry: 40,
		amountMsat: BigInt(order.paySat) * 1000n,
		paymentHash: bitcoin.crypto.sha256(receipt),
		paymentSecret: Buffer.alloc(32, 5),
		privateKey: providerKey,
		description: 'Regtest payout'
	};
	const offer = {
		bolt11: encode(invoice),
		refundPubkey: getPublicKey(refundKey).toString('hex'),
		refundHeight: 1144,
		txid: '',
		vout: 1
	};
	const { htlc, outputScript } = contract(order, offer);
	const fundingTransaction = new bitcoin.Transaction();
	fundingTransaction.addInput(Buffer.alloc(32, 6), 0);
	fundingTransaction.addOutput(payout.output!, 500);
	fundingTransaction.addOutput(outputScript, order.lockedSat);
	offer.txid = fundingTransaction.getId();
	const backing = {
		txid: offer.txid,
		vout: offer.vout,
		minFeeSatPerKvB: 1000,
		height: 1000,
		confirmations: 1,
		valueSat: order.lockedSat,
		scriptHex: outputScript.toString('hex')
	};
	const ticket = presign(order, offer, claimKey);
	const now = invoice.timestamp;

	it('expires payment authorization without expiring the signed claim', () => {
		const expiry = now + invoice.expiry;
		authorize(ticket, order, backing, expiry - 1);
		for (const time of [now - 1, expiry]) {
			assert.throws(
				() => authorize(ticket, order, backing, time),
				/validity window/
			);
		}
		const claim = complete(ticket, receipt);
		assert.equal(claim.ins.length, 1);
		assert.equal(claim.locktime, 0);
		assert.equal(claim.ins[0].sequence, 0xfffffffd);
		assert.equal(
			bitcoin.script.signature.decode(claim.ins[0].witness[0]).hashType,
			bitcoin.Transaction.SIGHASH_ALL
		);
		assert.deepEqual(claim.outs, [
			{ script: payout.output, value: order.receiveSat }
		]);
		const funding = { htlc, fundingTransaction, outputIndex: offer.vout };
		assert.deepEqual(extractSwapPreimage(claim, funding), receipt);
		claim.outs[0].value--;
		assert.equal(extractSwapPreimage(claim, funding), undefined);
	});

	it('rejects a bad receipt or a different payout or funding outpoint', () => {
		assert.throws(() => complete(ticket, Buffer.alloc(32)), /receipt/);
		const other = bitcoin.payments.p2wpkh({
			pubkey: getPublicKey(refundKey),
			network
		});
		for (const changed of [
			{ order: { ...order, destination: other.address! } },
			{ order: { ...order, receiveSat: order.receiveSat - 1 } },
			{ offer: { ...offer, txid: 'ab'.repeat(32) } },
			{ offer: { ...offer, vout: 0 } }
		]) {
			assert.throws(
				() => complete({ ...ticket, ...changed }, receipt),
				/signature/
			);
		}
	});

	it('requires independent approval even for a validly signed replacement order', () => {
		const replacement = presign(
			{ ...order, claimPubkey: order.provider },
			offer,
			providerKey
		);
		assert.throws(
			() => authorize(replacement, order, backing, now),
			/approval/
		);
	});

	it('checks the signature before dispatching any payment', () => {
		const invalid = { ...ticket, signature: '00'.repeat(64) };
		assert.throws(() => authorize(invalid, order, backing, now), /signature/);
	});

	it('binds the invoice to the regtest network, approved signer and amount', () => {
		for (const changed of [
			{ network: Network.MAINNET },
			{ privateKey: refundKey },
			{ amountMsat: invoice.amountMsat + 1n }
		]) {
			const bolt11 = encode({ ...invoice, ...changed });
			assert.throws(
				() => presign(order, { ...offer, bolt11 }, claimKey),
				/invoice/i
			);
		}
	});

	it('rejects unconfirmed, short or unrelated backing', () => {
		for (const changed of [
			{ txid: 'ab'.repeat(32) },
			{ vout: offer.vout - 1 },
			{ confirmations: 0 },
			{ valueSat: order.lockedSat - 1 },
			{ scriptHex: payout.output!.toString('hex') }
		]) {
			assert.throws(
				() => authorize(ticket, order, { ...backing, ...changed }, now),
				/backing|contract/
			);
		}
	});

	it('checks the fee floor using the full size of the signed claim', () => {
		const size = complete(ticket, receipt).virtualSize();
		const maxRate = Math.floor(
			((order.lockedSat - order.receiveSat) * 1000) / size
		);
		authorize(ticket, order, { ...backing, minFeeSatPerKvB: maxRate }, now);
		assert.throws(
			() =>
				authorize(
					ticket,
					order,
					{ ...backing, minFeeSatPerKvB: maxRate + 1 },
					now
				),
			/mempool minimum/
		);
	});

	it('keeps the outgoing expiry cap fixed as the tip approaches the refund', () => {
		const cap = offer.refundHeight - recoveryBlocks;
		const last = cap - invoice.minFinalCltvExpiry;
		for (const height of [backing.height, last]) {
			assert.deepEqual(authorize(ticket, order, { ...backing, height }, now), {
				paymentHash: invoice.paymentHash,
				maxCltvExpiryHeight: cap
			});
		}
		assert.throws(
			() => authorize(ticket, order, { ...backing, height: last + 1 }, now),
			/recovery window/
		);
	});
});
