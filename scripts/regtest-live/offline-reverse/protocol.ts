/**
 * Regtest experiment only. These helpers are outside the package entry points.
 * The invoice alone is never authorization to send. The payer separately knows
 * the user's order, including the public key of the local claim signer.
 */
import assert from 'node:assert/strict';
import * as bitcoin from 'bitcoinjs-lib';
import { getPublicKey, sign, verify } from '../../../src/lightning/crypto/ecdh';
import { decode } from '../../../src/lightning/invoice/decode';
import {
	DEFAULT_EXPIRY,
	DEFAULT_MIN_FINAL_CLTV_EXPIRY,
	type IInvoice,
	Network
} from '../../../src/lightning/invoice/types';
import {
	buildSwapHtlc,
	type ISwapHtlc,
	type ISwapHtlcOutput
} from '../../../src/lightning/swaps/htlc';
import { assertBlockHeight } from '../../../src/lightning/swaps/validation';

// Experimental margins, not estimates of a worst-case chain resolution time.
export const recoveryBlocks = 72;
const network = bitcoin.networks.regtest;
const all = bitcoin.Transaction.SIGHASH_ALL;

export interface Order {
	provider: string;
	claimPubkey: string;
	destination: string;
	paySat: number;
	lockedSat: number;
	receiveSat: number;
}

export interface Offer {
	bolt11: string;
	refundPubkey: string;
	refundHeight: number;
	txid: string;
	vout: number;
}

// The payer retains this public handoff before dispatch. No browser secrets
// are needed after signing. Both parties can rebuild the same transaction.
export interface Ticket {
	order: Order;
	offer: Offer;
	signature: string;
}

function compressed(key: string): Buffer {
	assert(/^0[23][a-f0-9]{64}$/.test(key), 'Invalid public key');
	return Buffer.from(key, 'hex');
}

interface Terms extends ISwapHtlcOutput {
	invoice: IInvoice;
	htlc: ISwapHtlc;
}

interface Template extends Terms {
	claim: bitcoin.Transaction;
	digest: Buffer;
}

export function contract(order: Order, offer: Offer): Terms {
	const invoice = decode(offer.bolt11);
	assert.equal(invoice.network, Network.REGTEST, 'Regtest invoices only');
	assert(
		invoice.recoveredPubkey?.equals(compressed(order.provider)),
		'Wrong invoice signer'
	);
	for (const n of [order.paySat, order.lockedSat, order.receiveSat]) {
		assert(
			Number.isSafeInteger(n) && n > 0 && n <= 2_100_000_000_000_000,
			'Invalid amount'
		);
	}
	assert(
		order.paySat >= order.lockedSat && order.lockedSat > order.receiveSat,
		'Invalid fee breakdown'
	);
	assert.equal(
		invoice.amountMsat,
		BigInt(order.paySat) * 1000n,
		'Wrong invoice amount'
	);
	const claimPublicKey = compressed(order.claimPubkey);
	const refundPublicKey = compressed(offer.refundPubkey);
	assert(
		!claimPublicKey.equals(refundPublicKey),
		'Distinct claim and refund keys required'
	);
	const htlc = {
		claimPublicKey,
		refundPublicKey,
		refundHeight: offer.refundHeight,
		paymentHash: invoice.paymentHash
	};
	return { invoice, htlc, ...buildSwapHtlc(htlc, network) };
}

function template(order: Order, offer: Offer): Template {
	const terms = contract(order, offer);
	assert(/^[a-f0-9]{64}$/.test(offer.txid), 'Invalid transaction id');
	assert(
		Number.isSafeInteger(offer.vout) &&
			offer.vout >= 0 &&
			offer.vout < 0xffffffff,
		'Invalid output index'
	);
	const script = bitcoin.address.toOutputScript(order.destination, network);
	// Restrict this experiment to native regtest P2WPKH.
	assert(
		script.length === 22 &&
			script[0] === 0 &&
			script[1] === 20 &&
			order.receiveSat >= 294,
		'Expected non-dust P2WPKH payout'
	);
	const claim = new bitcoin.Transaction();
	claim.version = 2;
	claim.addInput(
		Buffer.from(offer.txid, 'hex').reverse(),
		offer.vout,
		0xfffffffd
	);
	claim.addOutput(script, order.receiveSat);
	const digest = claim.hashForWitnessV0(
		0,
		terms.witnessScript,
		order.lockedSat,
		all
	);
	return { ...terms, claim, digest };
}

/** The signing side builds the transaction itself. Never sign a supplied digest. */
export function presign(order: Order, offer: Offer, claimKey: Buffer): Ticket {
	const { htlc, digest } = template(order, offer);
	assert(getPublicKey(claimKey).equals(htlc.claimPublicKey), 'Wrong claim key');
	return {
		order: { ...order },
		offer: { ...offer },
		signature: sign(digest, claimKey).toString('hex')
	};
}

function check(ticket: Ticket): Template & { signature: Buffer } {
	const terms = template(ticket.order, ticket.offer);
	assert(/^[a-f0-9]{128}$/.test(ticket.signature), 'Invalid compact signature');
	const signature = Buffer.from(ticket.signature, 'hex');
	assert(
		verify(terms.digest, terms.htlc.claimPublicKey, signature, true),
		'Invalid payout signature'
	);
	return { ...terms, signature };
}

function witness(signature: Buffer, receipt: Buffer, script: Buffer): Buffer[] {
	return [
		bitcoin.script.signature.encode(signature, all),
		Buffer.from(receipt),
		Buffer.from([1]),
		script
	];
}

// A provider may fill the witness, but cannot change the output or the fee.
// Deliberately no invoice freshness check here. An expired invoice does not
// invalidate a receipt or the holder's right to claim.
export function complete(ticket: Ticket, receipt: Buffer): bitcoin.Transaction {
	const { claim, htlc, signature, witnessScript } = check(ticket);
	assert(
		receipt.length === 32 &&
			bitcoin.crypto.sha256(receipt).equals(htlc.paymentHash),
		'Incorrect receipt'
	);
	claim.setWitness(0, witness(signature, receipt, witnessScript));
	return claim;
}

/** A snapshot from the payer's independent chain backend, never the provider. */
export interface Backing {
	txid: string;
	vout: number;
	height: number;
	confirmations: number;
	valueSat: number;
	scriptHex: string;
	minFeeSatPerKvB: number;
}

export function authorize(
	ticket: Ticket,
	approved: Order,
	backing: Backing,
	nowSeconds: number
): { paymentHash: Buffer; maxCltvExpiryHeight: number } {
	assert.deepEqual(
		ticket.order,
		approved,
		'Order differs from wallet approval'
	);
	const { invoice, outputScript, claim, signature, witnessScript } =
		check(ticket);
	assertBlockHeight(backing.height, 'Tip');
	assert(
		backing.txid === ticket.offer.txid && backing.vout === ticket.offer.vout,
		'Wrong backing outpoint'
	);
	assert(
		Number.isSafeInteger(backing.confirmations) && backing.confirmations >= 1,
		'Unconfirmed backing'
	);
	assert.equal(backing.valueSat, approved.lockedSat, 'Wrong backing amount');
	assert.equal(
		backing.scriptHex,
		outputScript.toString('hex'),
		'Wrong contract'
	);
	// The receipt has a known length. Measure the exact signed size without
	// needing the receipt yet. A fixed fee cannot handle future fee spikes.
	claim.setWitness(0, witness(signature, Buffer.alloc(32), witnessScript));
	const floor = backing.minFeeSatPerKvB;
	assert(
		Number.isSafeInteger(floor) &&
			floor >= 0 &&
			approved.lockedSat - approved.receiveSat >=
				Math.ceil((floor * claim.virtualSize()) / 1000),
		'Payout fee below local mempool minimum'
	);
	assert(
		Number.isSafeInteger(nowSeconds) &&
			invoice.timestamp <= nowSeconds &&
			nowSeconds < invoice.timestamp + (invoice.expiry ?? DEFAULT_EXPIRY),
		'Invoice outside validity window'
	);
	const maxCltvExpiryHeight = ticket.offer.refundHeight - recoveryBlocks;
	const minDelta = invoice.minFinalCltvExpiry ?? DEFAULT_MIN_FINAL_CLTV_EXPIRY;
	assert(
		minDelta > 0 && backing.height + minDelta <= maxCltvExpiryHeight,
		'Insufficient recovery window'
	);
	return { paymentHash: invoice.paymentHash, maxCltvExpiryHeight };
}
