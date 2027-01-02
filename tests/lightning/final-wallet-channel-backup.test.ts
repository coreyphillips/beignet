/**
 * The channel backup that a peer keeps, of a wallet that was upgraded to hold
 * assets: its ordinary channels are in it as before, and come home from the
 * words alone.
 */
import path from 'path';
import { Transaction } from 'bitcoinjs-lib';
import { expect } from 'chai';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { conversionInit } from './helpers/conversion-managers';
import {
	existingNodes,
	openOrdinary,
	type IExistingNodes
} from './helpers/existing-wallet';

describe('The channel backup of an upgraded wallet', function () {
	this.timeout(240_000);
	let s: Scratch;
	let live: IExistingNodes;
	beforeEach(async (): Promise<void> => {
		conversionInit();
		s = scratch('channel-backup-');
		live = await existingNodes(s);
		live.pay(0, 100_000);
		await live.pump();
	});
	afterEach((): void => {
		live.close();
		s.release();
	});

	it('names the ordinary channels as before, and no final one', async () => {
		const { node } = live.nodes[0];
		const before = node.buildStaticChannelBackupData();
		expect(before.channels.map(({ channelId }) => channelId)).to.deep.equal([
			live.id
		]);
		live.upgrade(0);
		live.upgrade(1);
		await live.meet();
		await live.openFinal(600_000);
		expect(live.nodes[0].node.buildStaticChannelBackupData()).to.deep.equal(
			before
		);
	});

	it('brings an ordinary channel home from the words, in a wallet that is upgraded at once', async () => {
		live.upgrade(0);
		await live.meet();
		const { channels } = live.nodes[0].node.buildStaticChannelBackupData();
		live.change(0, (wallet) => {
			wallet.file = path.join(s.dir(), 'lightning.db');
			openOrdinary(wallet.file, wallet.binding.encryptionKey).close();
			wallet.upgrade();
		});
		const { node } = live.nodes[0];
		const { recovering } = await node.recoverFromStaticChannelBackup(channels);
		expect(recovering).to.deep.equal([live.id]);
		await live.meet();
		await live.mine(8);
		live.chain.advance(144);
		await live.pump();
		await live.mine(2);
		// The peer's commitment, and the 300,000 sats of this side on it, claimed.
		const close = [...live.chain.confirmed.values()]
			.map(({ tx }) => tx)
			.find(({ ins }) => {
				const from = Buffer.from(ins[0].hash).reverse().toString('hex');
				return (
					channels[0].fundingTxid ===
					Buffer.from(from, 'hex').reverse().toString('hex')
				);
			})!;
		const home = live.backends[0].published
			.map((raw) => Transaction.fromHex(raw))
			.filter(({ ins }) => ins[0].hash.equals(close.getHash()));
		expect(home).to.have.length.at.least(1);
		const { index } = home[0].ins[0];
		expect(close.outs[index].value).to.be.within(290_000, 300_000);
		expect(live.chain.output(close.getId(), index)).to.equal(undefined);
	});
});
