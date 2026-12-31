/**
 * How many openings of one peer wait for their funding (#1394), with final
 * channels. One whose funding was in a block is none of them: also once the
 * channel is closed, and after a restart, before the chain is read again. A
 * peer that closed four channels could not open another one otherwise.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { deriveV2TemporaryChannelId } from '../../src/lightning/channel/validation';
import { getPublicKey } from '../../src/lightning/crypto/ecdh';
import {
	decodeOpenChannel2Message,
	encodeOpenChannel2Message
} from '../../src/lightning/message/dual-funding';
import { decodeErrorMessage } from '../../src/lightning/message/error';
import { MessageType } from '../../src/lightning/message/types';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { conversionInit } from './helpers/conversion-managers';
import {
	channelOf,
	mineOnBoth,
	openPlainChannel,
	readyChannel,
	type ILiveNodes
} from './helpers/final-life';

describe('The openings of a peer that wait for their funding, with final channels', function () {
	this.timeout(60_000);
	let s: Scratch;
	let live: ILiveNodes;
	before((): void => {
		conversionInit();
	});
	beforeEach(async (): Promise<void> => {
		s = scratch('final-open-cap-');
		live = await openPlainChannel(s);
	});
	afterEach((): void => {
		live.close();
		s.release();
	});

	/** How many more openings one side takes at once from the other, or from another peer, with nothing on their way. */
	const room = (side: 0 | 1 = 1, peer?: string): number => {
		const [opener, acceptor] = [live.nodes[1 - side], live.nodes[side]];
		const first = decodeOpenChannel2Message(
			live.sent.find(({ type }) => type === MessageType.OPEN_CHANNEL2)!.payload
		);
		for (let taken = 0; ; taken++) {
			const revocationBasepoint = getPublicKey(Buffer.alloc(32, 60 + taken));
			const from = live.sent.length;
			acceptor.node.handlePeerMessage(
				peer ?? opener.node.getNodeId(),
				MessageType.OPEN_CHANNEL2,
				encodeOpenChannel2Message({
					...first,
					revocationBasepoint,
					channelId: deriveV2TemporaryChannelId(revocationBasepoint)
				})
			);
			const [answer, ...more] = live.sent.slice(from);
			expect(more).to.deep.equal([]);
			if (answer.type === MessageType.ACCEPT_CHANNEL2) continue;
			expect(answer.type).to.equal(MessageType.ERROR);
			expect(decodeErrorMessage(answer.payload).data.toString()).to.match(
				/ 4 opens from this peer are already pending$/
			);
			return taken;
		}
	};
	const funding = (): Transaction =>
		Transaction.fromHex(
			live.wallets[0].store.loadFinalOpening(channelOf(live))!.fundingTxHex
		);
	/** Side 0's own commitment. */
	const exit = (): Transaction =>
		Transaction.fromBuffer(
			live.wallets[0].store.loadFinalOpeningExit(channelOf(live))!
		);
	const watch = async (): Promise<void> => {
		for (const { node } of live.nodes) await node.startChainWatcher();
	};

	it('has room for three while the funding is in no block, before and after a restart', () => {
		expect(room()).to.equal(3);
		live.restart(1);
		expect(room()).to.equal(3);
	});

	it('has room for four at the side that opened the channel itself', () => {
		expect(room(0)).to.equal(4);
	});

	it('has room for four for another peer', () => {
		const peer = getPublicKey(Buffer.alloc(32, 59)).toString('hex');
		expect(room(1, peer)).to.equal(4);
	});

	it('has room for four with a channel that is open, before and after a restart', async () => {
		await readyChannel(live);
		expect(room()).to.equal(4);
		live.restart(1);
		expect(room()).to.equal(4);
	});

	it('has room for four with a channel whose funding got deep enough while the peer was away', async () => {
		await watch();
		const opener = live.nodes[0].node.getNodeId();
		const manager = live.nodes[1].node.getChannelManager();
		manager.handlePeerDisconnected(opener);
		for (let n = 0; n < 7; n++) {
			live.chains[1].mine(n ? undefined : funding());
			await live.pump();
		}
		manager.handlePeerReconnected(opener);
		expect(
			live.wallets[1].store.loadFinalLocalChannelReady(channelOf(live))
		).to.equal(null);
		expect(room()).to.equal(4);
	});

	it('has room for four with a channel that both sides closed, before and after a restart', async () => {
		await readyChannel(live);
		const id = channelOf(live);
		const script = Buffer.concat([Buffer.of(0, 20), Buffer.alloc(20, 3)]);
		live.nodes[0].node.closeChannel(Buffer.from(id, 'hex'), script);
		await live.pump();
		const { localTransaction } =
			live.wallets[0].store.loadFinalSimpleClose(id)!;
		await mineOnBoth(live, Transaction.fromHex(localTransaction!));
		expect(room()).to.equal(4);
		live.restart(1);
		expect(room()).to.equal(4);
	});

	it('has room for four with a channel that one side closed, before and after a restart', async () => {
		await readyChannel(live);
		await mineOnBoth(live, exit());
		expect(room()).to.equal(4);
		live.restart(1);
		expect(room()).to.equal(4);
	});

	it('has room for four with a channel that was closed before it was ready, before and after a restart', async () => {
		await watch();
		await mineOnBoth(live, funding());
		await mineOnBoth(live, exit());
		expect(
			live.wallets[1].store.loadFinalLocalChannelReady(channelOf(live))
		).to.equal(null);
		expect(room()).to.equal(4);
		live.restart(1);
		expect(room()).to.equal(4);
	});

	it('has room for three while the funding and what closes the channel are in no block', async () => {
		await watch();
		for (const tx of [funding(), exit()])
			for (const backend of live.backends)
				await backend.broadcastTransaction(tx.toHex());
		await live.pump();
		expect(room()).to.equal(3);
	});
});
