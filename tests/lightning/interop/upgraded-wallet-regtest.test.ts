/**
 * An ordinary channel with LND, Core Lightning and Eclair that was there before
 * its wallet was upgraded to one that can hold assets: it comes back, pays both
 * ways, and closes together. A node with an asset host offers no
 * `option_simple_close`, so the close goes the older way, whichever side begins
 * it.
 *
 * The whole node over its own files and the Electrum server of the stack
 * (bitcoin, electrum, lnd, cln, eclair). No container is restarted.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { generateMnemonic, mnemonicToSeedSync } from 'bip39';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { BeignetNode, BeignetNodeOptions } from '../../../src/cli/beignet-node';
import {
	EXTENSION_API_VERSION,
	type IBeignetExtension
} from '../../../src/cli/extension';
import { decode } from '../../../src/lightning/invoice';
import { deriveStorageKey } from '../../../src/lightning/storage/encryption';
import { SqliteStorage } from '../../../src/lightning/storage/sqlite-storage';
import { completeRecoveryHost } from '../helpers/asset-conversion-node';
import { referenceProvider } from '../helpers/auxiliary-pair';
import { CLN_P2P_HOST, CLN_P2P_PORT, createClnClient } from './cln-helpers';
import {
	createEclairClient,
	ECLAIR_P2P_HOST,
	ECLAIR_P2P_PORT
} from './eclair-helpers';
import { LND_P2P_HOST, LND_P2P_PORT, requireLnd } from './lnd-helpers';
import {
	bitcoinRpc,
	ensureBitcoindFunds,
	mineBlocks,
	sleep
} from './shared-helpers';

/** The asset host that an app attaches with the upgrade. */
const assets: IBeignetExtension = {
	id: 'assets',
	version: '1.0.0',
	api: EXTENSION_API_VERSION,
	attach: () => ({
		auxiliaryChannels: {
			provider: referenceProvider(),
			resolveIncoming: (): undefined => undefined,
			dualFunding: completeRecoveryHost()
		}
	})
};

/** What the test asks of the other node. */
interface IOther {
	pubkey: string;
	host: string;
	port: number;
	/** An invoice of the other node, and whether it is paid. */
	invoice(sats: number): Promise<{ bolt11: string; paid(): Promise<boolean> }>;
	pay(bolt11: string): Promise<void>;
	close(channelId: string, fundingTxid: string, index: number): Promise<void>;
	/** Whether it still runs this channel. */
	has(channelId: string, fundingTxid: string): Promise<boolean>;
}

const lnd = async (ctx: Mocha.Context): Promise<IOther> => {
	const client = await requireLnd(ctx, 'upgraded-wallet');
	return {
		pubkey: (await client.getInfo()).identity_pubkey,
		host: LND_P2P_HOST,
		port: LND_P2P_PORT,
		async invoice(sats): ReturnType<IOther['invoice']> {
			const { payment_request: bolt11, r_hash: hash } =
				await client.addInvoice(sats);
			const hex = Buffer.from(hash, 'base64').toString('hex');
			return {
				bolt11,
				paid: async (): Promise<boolean> =>
					(await client.lookupInvoice(hex)).state === 'SETTLED'
			};
		},
		async pay(bolt11): Promise<void> {
			expect((await client.sendPaymentSync(bolt11)).payment_error).to.equal('');
		},
		close: (_id, txid, index) => client.closeChannel(txid, index),
		has: async (_id, txid): Promise<boolean> =>
			((await client.listChannels()).channels || []).some((c) =>
				c.channel_point.startsWith(txid)
			)
	};
};

const cln = async (): Promise<IOther | null> => {
	const client = await createClnClient();
	if (!client) return null;
	return {
		pubkey: (await client.getInfo()).id,
		host: CLN_P2P_HOST,
		port: CLN_P2P_PORT,
		async invoice(sats): ReturnType<IOther['invoice']> {
			const label = `upgraded-${Date.now()}-${Math.random()}`;
			const { bolt11 } = await client.createInvoice(
				sats * 1000,
				label,
				'upgraded'
			);
			return {
				bolt11,
				paid: async (): Promise<boolean> =>
					(await client.listInvoices(label)).invoices[0].status === 'paid'
			};
		},
		async pay(bolt11): Promise<void> {
			expect((await client.pay(bolt11)).payment_preimage).to.match(
				/^[0-9a-f]+/
			);
		},
		async close(id): Promise<void> {
			await client.closeChannel(id);
		},
		has: async (id): Promise<boolean> =>
			(await client.listChannels()).channels.some(
				(c) => c.channel_id === id && c.state === 'CHANNELD_NORMAL'
			)
	};
};

const eclair = async (): Promise<IOther | null> => {
	const client = await createEclairClient();
	if (!client) return null;
	return {
		pubkey: (await client.getInfo()).nodeId,
		host: ECLAIR_P2P_HOST,
		port: ECLAIR_P2P_PORT,
		async invoice(sats): ReturnType<IOther['invoice']> {
			const { serialized, paymentHash } = await client.createInvoice(
				sats * 1000,
				'upgraded'
			);
			return {
				bolt11: serialized,
				paid: async (): Promise<boolean> =>
					(await client.getInvoice(paymentHash)).status.type === 'received'
			};
		},
		async pay(bolt11): Promise<void> {
			const id = await client.payInvoice(bolt11);
			const hash = decode(bolt11).paymentHash.toString('hex');
			let status = 'pending';
			await until('Eclair says how its payment ended', async () => {
				const tried = await client.getSentInfo(hash);
				status = tried.find((p) => p.parentId === id)?.status.type ?? status;
				return status !== 'pending';
			});
			if (status !== 'sent') throw new Error(`Eclair's payment: ${status}`);
		},
		async close(id): Promise<void> {
			await client.close(id);
		},
		has: async (id): Promise<boolean> =>
			(await client.channels()).some(
				(c) => c.channelId === id && c.state === 'NORMAL'
			)
	};
};

async function until(
	what: string,
	check: () => Promise<boolean> | boolean
): Promise<void> {
	const deadline = Date.now() + 90_000;
	while (!(await check())) {
		if (Date.now() > deadline) throw new Error(`Timed out: ${what}`);
		await sleep(500);
	}
}

describe('Interop: an existing channel of an upgraded wallet (regtest)', function () {
	this.timeout(600_000);
	before(async function () {
		try {
			await bitcoinRpc('getblockchaininfo');
		} catch {
			this.skip();
		}
		await ensureBitcoindFunds();
		await mineBlocks(1);
	});

	for (const [name, connect] of [
		['LND', lnd],
		['Core Lightning', cln],
		['Eclair', eclair]
	] as [string, (ctx: Mocha.Context) => Promise<IOther | null>][])
		for (const by of ['the wallet', name])
			it(`${name}: comes back, pays both ways, and is closed by ${by}`, async function () {
				const other = await connect(this);
				if (!other) this.skip();
				const dataDir = fs.mkdtempSync(
					path.join(os.tmpdir(), 'beignet-upgraded-')
				);
				const options: BeignetNodeOptions = {
					mnemonic: generateMnemonic(),
					network: 'regtest',
					dataDir,
					electrumHost: '127.0.0.1',
					electrumPort: 60001,
					electrumTls: false,
					feeEstimationSource: 'electrum',
					autoBootstrap: false,
					autoReconnect: false,
					autoGossipSync: false,
					rapidGossipSync: false,
					logLevel: 'silent'
				};
				const file = path.join(dataDir, 'regtest.db');
				const generation = (): number | undefined =>
					SqliteStorage.walletGeneration(
						file,
						deriveStorageKey(mnemonicToSeedSync(options.mnemonic!))
					);
				const errors: string[] = [];
				let node!: BeignetNode;
				const start = async (upgradeWallet = false): Promise<void> => {
					node = await BeignetNode.create({
						...options,
						...(upgradeWallet && { upgradeWallet, extensions: [assets] }),
						onError: ({ message }) => errors.push(message)
					});
					await node.waitForInitialSync();
					await node.connectPeer(other.pubkey, other.host, other.port);
				};
				const row = (): ReturnType<BeignetNode['listChannels']>[0] =>
					node.listChannels()[0];
				/** A payment is over when both have signed it away. */
				const settled = (sats: number): Promise<void> =>
					until(
						`the balance is ${sats}`,
						() => row().localBalanceSats === sats && !row().htlcCount
					);
				const pay = async (sats: number): Promise<void> => {
					const theirs = await other.invoice(sats);
					const sent = await node.payInvoice(theirs.bolt11);
					expect(sent.status).to.equal('COMPLETED');
					await until('their invoice is paid', theirs.paid);
				};
				const getPaid = async (sats: number): Promise<void> => {
					const ours = node.createInvoice(sats, 'upgraded');
					const received = node.waitForPayment(ours.paymentHash);
					// Eclair counts on a channel only 10 seconds after a reconnect.
					let refused: unknown;
					await until('they pay', () =>
						other.pay(ours.bolt11).then(
							() => true,
							(error) => {
								refused = error;
								return false;
							}
						)
					).catch(() => {
						throw refused;
					});
					expect((await received).status).to.equal('COMPLETED');
				};
				try {
					await start();
					const address = await node.getNewAddress();
					await bitcoinRpc('sendtoaddress', [address, 0.01]);
					await mineBlocks(1);
					await until('the coin', async () => {
						await node.refreshWallet();
						return node.listUtxos().length > 0;
					});
					node.openChannel(other.pubkey, 500_000);
					await until(
						'the funding',
						() => node.listChannels()[0]?.fundingTxid !== undefined
					);
					const [{ channelId, fundingTxid, fundingOutputIndex }] =
						node.listChannels();
					await until('the funding in the pool', async () =>
						((await bitcoinRpc('getrawmempool')) as string[]).includes(
							fundingTxid!
						)
					);
					// Eclair waits for more than 6.
					await mineBlocks(10);
					await node.waitForChannelReady(channelId, 90_000);
					await until('their channel is up', () =>
						other.has(channelId, fundingTxid!)
					);
					// Eclair pays nothing back over it before they have met again.
					await pay(150_000);
					await settled(350_000);
					const { nodeId } = node.getInfo();
					await node.destroy();
					expect(generation()).to.equal(0);

					await start(true);
					expect(node.getInfo().nodeId).to.equal(nodeId);
					await until('the channel is back', () => row().state === 'NORMAL');
					const { channelId: id, kind, localBalanceSats } = row();
					expect([id, kind, localBalanceSats]).to.deep.equal([
						channelId,
						'ordinary',
						350_000
					]);
					await pay(30_000);
					await settled(320_000);
					await getPaid(10_000);
					await settled(330_000);

					if (by === name)
						await other.close(channelId, fundingTxid!, fundingOutputIndex!);
					else
						expect(await node.closeChannel(channelId)).to.have.property(
							'ok',
							true
						);
					let close: Transaction | undefined;
					await until('the close in the pool', async () => {
						for (const txid of (await bitcoinRpc(
							'getrawmempool'
						)) as string[]) {
							const tx = Transaction.fromHex(
								(await bitcoinRpc('getrawtransaction', [txid])) as string
							);
							if (
								tx.ins.some(
									({ hash, index }) =>
										index === fundingOutputIndex &&
										Buffer.from(hash).reverse().toString('hex') === fundingTxid
								)
							)
								close = tx;
						}
						return close !== undefined;
					});
					// BOLT 3: a close by closing_signed, and not by option_simple_close.
					expect(close!.ins[0].sequence).to.equal(0xffffffff);
					expect(close!.locktime).to.equal(0);
					await mineBlocks(6);
					await until('the close is over', () => row().state === 'CLOSED');
					await until(
						'their channel is over',
						async () => !(await other.has(channelId, fundingTxid!))
					);
					// LND sends its last closing_signed again, to an ordinary wallet too.
					expect(errors).to.deep.equal(
						name === 'LND' ? ['Unexpected closing_signed'] : []
					);
					await node.destroy();
					expect(generation()).to.equal(6);
				} finally {
					await node?.destroy().catch((): void => undefined);
					fs.rmSync(dataDir, { recursive: true, force: true });
				}
			});
});
