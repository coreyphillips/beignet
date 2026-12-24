import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { ChannelState } from '../../../src/lightning/channel/types';
import type { LightningNode } from '../../../src/lightning/node/lightning-node';
import { SqliteStorage } from '../../../src/lightning/storage/sqlite-storage';
import {
	freePort,
	makeSwapNode
} from '../../../tests/lightning/interop/swap-helpers';
import type { RegtestCore } from './core';

async function until(
	label: string,
	ready: () => boolean | Promise<boolean>
): Promise<void> {
	const deadline = Date.now() + 30_000;
	while (!(await ready())) {
		if (Date.now() >= deadline)
			throw new Error('Timed out waiting for ' + label);
		await sleep(100);
	}
}

/** Two independent Beignet nodes with one direct, Core-funded channel. */
export async function withChannel<T>(
	core: RegtestCore,
	directory: string,
	fn: (
		payer: LightningNode,
		provider: LightningNode,
		restart: () => LightningNode
	) => Promise<T>
): Promise<T> {
	const tag = randomBytes(16).toString('hex');
	function openPayer(): LightningNode {
		const storage = new SqliteStorage(join(directory, 'payer.sqlite'));
		storage.open();
		return makeSwapNode('payer-' + tag, {
			storage,
			fundingProvider: core.fundingProvider,
			maxPaymentRetries: 0
		});
	}
	let payer = openPayer();
	function restart(): LightningNode {
		payer.destroy();
		payer = openPayer();
		return payer;
	}
	const provider = makeSwapNode('provider-' + tag);
	try {
		const port = await freePort();
		const peer = provider.getNodeId();
		await provider.listen(port, '127.0.0.1');
		await payer.connectPeer(peer, '127.0.0.1', port);
		await until(
			'BOLT 8 peer initialization',
			() =>
				payer.peerFundingInfo(peer).peerKnown &&
				provider.peerFundingInfo(payer.getNodeId()).peerKnown
		);

		const capacity = 1_000_000n;
		const channel = payer.openChannel(peer, capacity);
		await until('channel funding broadcast', async () => {
			const hash = channel.getFullState().fundingTxid;
			if (!hash) return false;
			const txid = Buffer.from(hash).reverse().toString('hex');
			return (await core.rpc<string[]>('getrawmempool')).includes(txid);
		});
		const id = channel.getChannelId();
		const { fundingTxid, fundingOutputIndex } = channel.getFullState();
		assert(id && fundingTxid);
		const height = await core.mine(6);
		const output = await core.rpc<{
			confirmations: number;
			value: number;
		} | null>('gettxout', [
			Buffer.from(fundingTxid).reverse().toString('hex'),
			fundingOutputIndex
		]);
		assert(
			output &&
				output.confirmations >= 6 &&
				output.value === Number(capacity) / 1e8,
			'Missing confirmed channel output'
		);

		const nodes = [payer, provider];
		for (const node of nodes) {
			node.handleFundingConfirmed(id);
			node.handleNewBlock(height);
		}
		await until('both channel ends', () =>
			nodes.every(
				(node) =>
					node.getChannelManager().getChannel(id)?.getState() ===
					ChannelState.NORMAL
			)
		);
		return await fn(payer, provider, restart);
	} finally {
		payer.destroy();
		provider.destroy();
	}
}
