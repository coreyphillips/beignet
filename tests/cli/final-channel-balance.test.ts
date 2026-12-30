/**
 * The answers of a daemon over a wallet with an open plain final channel:
 * `GET /balance` and `GET /info` count the bitcoin that `GET /channels` lists,
 * and that one names each funding that the channel ran on.
 *
 * Two nodes open the channel over the fake chain of the tests, and their two
 * stores splice it once. The daemon then starts from the opener's own files, on
 * regtest, and dials a port nothing listens on. What its chain watcher would
 * tell it of the funding comes later, as after each start.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as path from 'path';
import { startDaemon, type IStartedDaemon } from '../../src/cli/daemon';
import {
	EXTENSION_API_VERSION,
	type IBeignetExtension
} from '../../src/cli/extension';
import type { LightningNode } from '../../src/lightning/node/lightning-node';
import { completeRecoveryHost } from '../lightning/helpers/asset-conversion-node';
import { referenceProvider } from '../lightning/helpers/auxiliary-pair';
import { scratch } from '../lightning/helpers/channel-type-pairs';
import { conversionInit } from '../lightning/helpers/conversion-managers';
import {
	channelOf,
	openPlainChannel,
	readyChannel
} from '../lightning/helpers/final-life';
import { boundParticipant } from '../lightning/helpers/final-opening-signing';
import { plainWire } from '../lightning/helpers/final-plain-wire';

/** A conversion wallet runs only with a complete asset host. */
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

describe('A daemon with a plain final channel', function () {
	this.timeout(120_000);
	const s = scratch('final-balance-cli-');
	const { HOME } = process.env;
	let daemon: IStartedDaemon | undefined;
	before((): void => {
		conversionInit();
		process.env.HOME = s.dir();
	});
	after(async (): Promise<void> => {
		await daemon?.stop();
		process.env.HOME = HOME;
		s.release();
	});

	const get = <T>(route: string): Promise<T> =>
		new Promise((resolve, reject): void => {
			const { port } = daemon!.server.address() as AddressInfo;
			http
				.get({ hostname: '127.0.0.1', port, path: route }, (res): void => {
					const chunks: Buffer[] = [];
					res.on('data', (chunk: Buffer): number => chunks.push(chunk));
					res.on('end', (): void => {
						const body = JSON.parse(Buffer.concat(chunks).toString());
						if (body.ok) resolve(body.result);
						else reject(new Error(JSON.stringify(body)));
					});
				})
				.on('error', reject);
		});

	it('has its bitcoin in lightning and total from the start on, as the channel list has it, and lists its fundings', async () => {
		const live = await openPlainChannel(s);
		await readyChannel(live);
		const [{ store, file, mnemonic }] = live.wallets;
		const id = channelOf(live);
		const opening = Transaction.fromHex(
			store.loadFinalOpening(id)!.fundingTxHex
		).getId();
		live.close();
		const wire = plainWire(
			live.wallets.map((wallet) => wallet.store),
			live.wallets.map(({ root, binding }) =>
				boundParticipant(root, 1, binding)
			),
			id
		);
		const splice = await wire.spliceOut();
		wire.adopt(splice);
		wire.destroy();
		const txid = splice.getId();
		store.close();
		daemon = await startDaemon({
			network: 'regtest',
			dataDir: path.dirname(file),
			mnemonic,
			daemonPort: 0,
			electrumHost: '127.0.0.1',
			electrumPort: 65529,
			electrumTls: false,
			autoBootstrap: false,
			autoReconnect: false,
			rapidGossipSync: false,
			autoGossipSync: false,
			logLevel: 'silent',
			finalTaprootWallet: true,
			assetConversion: true,
			extensions: [assets]
		});
		const answers = async (state: string): Promise<void> => {
			const [row] = await get<Record<string, unknown>[]>('/channels');
			expect(row).to.include({
				channelId: id,
				state,
				localBalanceSats: 389_500,
				fundingTxid: txid
			});
			expect(row.previousFundingTxids).to.deep.equal([opening]);
			expect(row.lockedFundingTxids).to.deep.equal([opening, txid]);
			expect(await get('/balance')).to.deep.equal({
				onchain: 0,
				lightning: 389_500,
				total: 389_500,
				unsettledSats: 0,
				splicingSats: 0
			});
			expect(await get('/info')).to.include({
				onchainBalanceSats: 0,
				lightningBalanceSats: 389_500,
				pendingCloseBalanceSats: 0,
				erroredBalanceSats: 0,
				splicingBalanceSats: 0
			});
		};
		await answers('AWAITING_FUNDING_CONFIRMED');
		const manager = (
			daemon.node as unknown as { node: LightningNode }
		).node.getChannelManager();
		manager.observeFinalFunding(id, txid, 100, false);
		manager.handleFundingConfirmed(Buffer.from(id, 'hex'), txid as never);
		await answers('AWAITING_REESTABLISH');
	});
});
