/** Opt-in only. No normal reverse swap message or daemon setting enables this. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import * as bitcoin from 'bitcoinjs-lib';
import { getPublicKey } from '../../../src/lightning/crypto/ecdh';
import {
	LightningErrorCode,
	LightningPaymentError,
	PaymentStatus
} from '../../../src/lightning/node/types';
import {
	buildSwapRefundTx,
	extractSwapPreimage,
	type ISwapFunding
} from '../../../src/lightning/swaps/transactions';
import { withChannel } from './channel';
import { withRegtest, type RegtestCore } from './core';
import {
	complete,
	contract,
	presign,
	recoveryBlocks,
	type Offer,
	type Order,
	type Ticket
} from './protocol';
import { RegtestPayer } from './payer';

async function run(core: RegtestCore, directory: string): Promise<void> {
	await withChannel(core, directory, async (initial, provider, restart) => {
		let payer = initial;
		let wallet = new RegtestPayer(payer, core, directory);
		async function mine(n: number): Promise<number> {
			const tip = await core.mine(n);
			for (const node of [payer, provider]) node.handleNewBlock(tip);
			return tip;
		}
		async function reserve(): Promise<{
			order: Order;
			offer: Offer;
			funding: ISwapFunding;
			handoff: string;
			hash: Buffer;
			secret: Buffer;
			refundKey: Buffer;
		}> {
			const claimKey = randomBytes(32);
			// The receiving address belongs to neither the miner nor the provider.
			const recipient = bitcoin.payments.p2wpkh({
				pubkey: getPublicKey(randomBytes(32)),
				network: bitcoin.networks.regtest
			});
			const order: Order = {
				provider: provider.getNodeId(),
				claimPubkey: getPublicKey(claimKey).toString('hex'),
				destination: recipient.address!,
				paySat: 100600,
				lockedSat: 100000,
				receiveSat: 99500
			};
			const refundKey = randomBytes(32);
			// Only the provider knows this value. Deliberately never pass it to
			// the fallback path. The payer must learn it through the channel.
			const secret = randomBytes(32);
			const hash = bitcoin.crypto.sha256(secret);
			const invoice = provider.createInvoice({
				amountMsat: BigInt(order.paySat) * 1000n,
				description: 'Offline receive on regtest',
				paymentHash: hash,
				hold: true,
				minFinalCltvExpiry: 40
			});
			const offer = {
				bolt11: invoice.bolt11,
				refundPubkey: getPublicKey(refundKey).toString('hex'),
				refundHeight: payer.getCurrentBlockHeight() + 144,
				txid: '',
				vout: 0
			};
			const terms = contract(order, offer);
			offer.txid = await core.rpc<string>('sendtoaddress', [
				terms.address,
				order.lockedSat / 1e8
			]);
			const fundingTransaction = bitcoin.Transaction.fromHex(
				await core.rpc<string>('getrawtransaction', [offer.txid])
			);
			offer.vout = fundingTransaction.outs.findIndex((o) =>
				o.script.equals(terms.outputScript)
			);
			assert(offer.vout >= 0);
			const funding = {
				htlc: terms.htlc,
				fundingTransaction,
				outputIndex: offer.vout
			};
			// From here on the browser can disappear. Only the public handoff
			// survives. The payer does its own approval and funding checks.
			const handoff = JSON.stringify(presign(order, offer, claimKey));
			return { order, offer, funding, handoff, hash, secret, refundKey };
		}
		async function payout(
			mode: 'provider' | 'withhold' | 'restart'
		): Promise<void> {
			const { order, offer, handoff, hash, secret, funding } = await reserve();
			await assert.rejects(wallet.pay(order, handoff), /Unconfirmed backing/);
			assert(!payer.paymentHashInUse(hash));
			const fundedHeight = await mine(1);
			const dispatched = await wallet.pay(order, handoff);
			assert(dispatched.equals(hash));
			await assert.rejects(wallet.pay(order, handoff), /already in use|EEXIST/);
			const deadline = Date.now() + 15000;
			while (!provider.getHeldInvoiceSnapshot(hash)?.complete) {
				assert(Date.now() < deadline, 'Invoice did not reach the provider');
				await sleep(50);
			}
			const held = provider.getHeldInvoiceSnapshot(hash)!;
			assert.equal(held.committedMsat, BigInt(order.paySat) * 1000n);
			assert(held.parts.length > 0);
			for (const part of held.parts)
				assert(part.cltvExpiry <= offer.refundHeight - recoveryBlocks);
			assert.equal(await wallet.reconcile(hash), undefined);
			const settle = async (): Promise<string | undefined> => {
				assert(provider.settleHeldHtlc(hash, secret));
				if (mode !== 'provider') return undefined;
				const ticket: Ticket = JSON.parse(handoff);
				const claim = complete(ticket, secret);
				return core.rpc<string>('sendrawtransaction', [claim.toHex()]);
			};
			// The monitor gets no provider secret, browser key or hint about
			// which party broadcasts. Simulate one missed settlement event.
			const [observed, payment, providerTxid] = await Promise.all([
				mode === 'restart' ? undefined : wallet.follow(dispatched),
				payer.waitForPayment(hash, 15000),
				settle()
			]);
			assert.equal(payment.status, PaymentStatus.COMPLETED);
			let txid = observed;
			if (mode === 'restart') {
				assert.deepEqual(await core.rpc('getrawmempool'), []);
				payer = restart();
				wallet = new RegtestPayer(payer, core, directory);
				const resumed = await wallet.resume();
				txid = resumed.get(hash.toString('hex'));
			}
			assert(txid, 'No payout recovered');
			assert.equal(providerTxid, mode === 'provider' ? txid : undefined);
			assert.equal(await core.rpc<number>('getblockcount'), fundedHeight);
			assert((await core.rpc<string[]>('getrawmempool')).includes(txid));
			const published = bitcoin.Transaction.fromHex(
				await core.rpc<string>('getrawtransaction', [txid])
			);
			assert(extractSwapPreimage(published, funding)?.equals(secret));
			assert.equal(published.outs.length, 1);
			const output = published.outs[0];
			assert.equal(
				bitcoin.address.fromOutputScript(
					output.script,
					bitcoin.networks.regtest
				),
				order.destination
			);
			assert.equal(output.value, order.receiveSat);
			await mine(1);
			const coin = await core.rpc<{ confirmations: number }>('gettxout', [
				txid,
				0
			]);
			assert.equal(coin.confirmations, 1);
			assert.equal(await wallet.reconcile(hash), txid);
			console.log(
				'PASS',
				{
					provider: 'provider published payout',
					withhold: 'payer recovered withheld payout',
					restart: 'restarted payer recovered withheld payout from disk'
				}[mode],
				order.paySat,
				'sats paid,',
				output.value,
				'sats confirmed'
			);
		}

		await payout('provider');
		await payout('withhold');
		const { order, offer, handoff, hash, funding, refundKey } = await reserve();
		const position = await mine(1);
		const fundingBlock = await core.rpc<string>('getbestblockhash');
		await core.rpc('invalidateblock', [fundingBlock]);
		await assert.rejects(
			wallet.pay(order, handoff),
			/Unconfirmed backing|Funding unavailable/
		);
		assert(!payer.paymentHashInUse(hash));
		await core.rpc('reconsiderblock', [fundingBlock]);
		assert.equal(await core.rpc('getblockcount'), position);
		console.log('PASS reorg removed funding confirmation and stopped dispatch');
		await mine(
			offer.refundHeight - payer.getCurrentBlockHeight() - recoveryBlocks - 40
		);
		// The invoice minimum still fits, but the direct route also needs a
		// dispatch margin. Beignet must enforce the actual wire expiry.
		await assert.rejects(
			wallet.pay(order, handoff),
			(err: unknown) =>
				err instanceof LightningPaymentError &&
				(err.code === LightningErrorCode.NO_ROUTE ||
					err.code === LightningErrorCode.CLTV_EXCEEDS_MAX)
		);
		assert.equal(payer.getOutgoingHtlcs(hash).htlcs.length, 0);
		assert.equal(payer.getPayment(hash), undefined);
		await assert.rejects(wallet.pay(order, handoff), /EEXIST/);
		console.log(
			'PASS route exceeding the expiry cap refused and journal prevented replay'
		);
		await mine(1);
		await assert.rejects(
			wallet.pay(order, handoff),
			/Insufficient recovery window/
		);
		assert(!payer.paymentHashInUse(hash));
		assert.equal(provider.getHeldInvoiceSnapshot(hash)!.parts.length, 0);
		const refund = buildSwapRefundTx({
			...funding,
			destinationScript: bitcoin.address.toOutputScript(
				await core.rpc<string>('getnewaddress', ['', 'bech32']),
				bitcoin.networks.regtest
			),
			feeSatoshis: 500n,
			privateKey: refundKey
		});
		const [before] = await core.rpc<
			Array<{ allowed: boolean; 'reject-reason'?: string }>
		>('testmempoolaccept', [[refund.toHex()]]);
		assert(!before.allowed && before['reject-reason'] === 'non-final');
		await mine(offer.refundHeight - payer.getCurrentBlockHeight());
		const refundId = await core.rpc<string>('sendrawtransaction', [
			refund.toHex()
		]);
		await assert.rejects(wallet.pay(order, handoff), /Funding unavailable/);
		await mine(1);
		assert.equal(
			(await core.rpc<{ confirmations: number }>('gettxout', [refundId, 0]))
				.confirmations,
			1
		);
		console.log(
			'PASS late payment refused before dispatch, unpaid reservation refunded after timeout'
		);
		await payout('restart');
	});
}

async function main(): Promise<void> {
	assert.deepEqual(
		process.argv.slice(2),
		['--run'],
		'Pass --run to use a disposable Bitcoin Core regtest node'
	);
	const dir = mkdtempSync(join(tmpdir(), 'offline-reverse-'));
	try {
		await withRegtest((core) => run(core, dir));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
main().catch((e: unknown) => {
	console.error(e);
	process.exitCode = 1;
});
