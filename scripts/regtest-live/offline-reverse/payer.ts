import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Network } from '../../../src/lightning/invoice/types';
import type { LightningNode } from '../../../src/lightning/node/lightning-node';
import type { RegtestCore } from './core';
import {
	authorize,
	complete,
	type Backing,
	type Order,
	type Ticket
} from './protocol';

interface Coin {
	bestblock: string;
	confirmations: number;
	coinbase: boolean;
	value: number;
	scriptPubKey: { hex: string };
}

// Core is the payer's local test backend. The offer supplies only a locator.
// Include the mempool so a pending spend also closes admission.
async function backing(core: RegtestCore, ticket: Ticket): Promise<Backing> {
	const { txid, vout } = ticket.offer;
	const tip = await core.rpc<{
		chain: string;
		blocks: number;
		bestblockhash: string;
	}>('getblockchaininfo');
	assert.equal(tip.chain, 'regtest');
	const policy = await core.rpc<{ mempoolminfee: number }>('getmempoolinfo');
	const coin = await core.rpc<Coin | null>('gettxout', [txid, vout, true]);
	assert(coin && !coin.coinbase, 'Funding unavailable');
	assert.equal(
		coin.bestblock,
		tip.bestblockhash,
		'Chain changed during verification'
	);
	return {
		txid,
		vout,
		minFeeSatPerKvB: Math.round(policy.mempoolminfee * 1e8),
		height: tip.blocks,
		confirmations: coin.confirmations,
		valueSat: Math.round(coin.value * 1e8),
		scriptHex: coin.scriptPubKey.hex
	};
}

// One local journal per payer. A failed or interrupted attempt can be
// reconciled by payment hash but never automatically dispatched again.
export class RegtestPayer {
	constructor(
		private readonly node: LightningNode,
		private readonly core: RegtestCore,
		private readonly directory: string
	) {
		assert.equal(node.getNodeInfo().network, Network.REGTEST);
	}
	private file(hash: Buffer): string {
		assert.equal(hash.length, 32);
		return join(this.directory, hash.toString('hex') + '.json');
	}

	async pay(approved: Order, handoff: string): Promise<Buffer> {
		const order = { ...approved };
		const ticket: Ticket = JSON.parse(handoff);
		const coin = await backing(this.core, ticket);
		const { paymentHash, maxCltvExpiryHeight } = authorize(
			ticket,
			order,
			coin,
			Math.floor(Date.now() / 1000)
		);
		assert.equal(
			this.node.getCurrentBlockHeight(),
			coin.height,
			'Wallet is out of sync'
		);
		assert(
			!this.node.paymentHashInUse(paymentHash),
			'Payment hash already in use'
		);
		// Persist the exact signed payout before any HTLC can escape. Exclusive
		// creation also prevents two concurrent submissions of the same handoff.
		writeFileSync(this.file(paymentHash), handoff, {
			flag: 'wx',
			mode: 0o600,
			flush: true
		});
		this.node.sendPaymentWithOptions(ticket.offer.bolt11, {
			maxCltvExpiryHeight,
			maxFeeMsat: 0n
		});
		return paymentHash;
	}

	// A payment failure or timeout never proves the absence of a receipt.
	// Query the HTLC evidence, even if the application lost the payment event.
	async reconcile(hash: Buffer): Promise<string | undefined> {
		const receipt = this.node.getOutgoingHtlcs(hash).preimage;
		if (!receipt) return undefined;
		const stored: Ticket = JSON.parse(readFileSync(this.file(hash), 'utf8'));
		const claim = complete(stored, receipt);
		// An old payout may have been spent by now. Use the test node's
		// transaction index so a spent payout never blocks a newer one.
		try {
			await this.core.rpc('getrawtransaction', [claim.getId()]);
			return claim.getId();
		} catch (err) {
			// Only Core RPC_INVALID_ADDRESS_OR_KEY (unknown txid) is a miss.
			if (
				!(
					err instanceof Error &&
					'stderr' in err &&
					/^error code: -5\b/m.test(String(err.stderr))
				)
			)
				throw err;
		}
		const txid = await this.core.rpc<string>('sendrawtransaction', [
			claim.toHex()
		]);
		assert.equal(txid, claim.getId());
		return txid;
	}

	// Rebuild the list only from the wallet's own directory. An interrupted
	// dispatch without a receipt stays pending and must never be paid again.
	async resume(): Promise<Map<string, string>> {
		const payouts = new Map<string, string>();
		for (const file of readdirSync(this.directory)) {
			const match = /^([a-f0-9]{64})\.json$/.exec(file);
			if (!match) continue;
			const txid = await this.reconcile(Buffer.from(match[1], 'hex'));
			if (txid) payouts.set(match[1], txid);
		}
		return payouts;
	}

	// A bounded wait keeps the test harness from hanging. Timing out never
	// cancels the HTLC, removes the journal or authorizes another payment.
	async follow(hash: Buffer): Promise<string> {
		const deadline = Date.now() + 15_000;
		do {
			const txid = await this.reconcile(hash);
			if (txid) return txid;
			await sleep(100);
		} while (Date.now() < deadline);
		throw new Error('Receipt still pending in the test wallet');
	}
}
