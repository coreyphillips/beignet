/**
 * A chain watcher whose start failed starts again by itself.
 *
 * The node starts its watcher once, in the constructor. A server that did not
 * answer in that moment left the node without blocks until its next start: no
 * funding confirmed, no close was seen, and no payment ran out of time.
 */

import { expect } from 'chai';
import crypto from 'crypto';
import sinon from 'sinon';
import { ElectrumBackend } from '../../src/lightning/chain/electrum-backend';
import { IChainBackend } from '../../src/lightning/chain/chain-watcher';
import { getPublicKey } from '../../src/lightning/crypto/ecdh';
import { Network } from '../../src/lightning/invoice/types';
import { IChannelBasepoints } from '../../src/lightning/keys/derivation';
import { LightningNode } from '../../src/lightning/node/lightning-node';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { conversionInit } from './helpers/conversion-managers';
import { exitWorld, idle, type ExitWorld } from './helpers/final-exit-world';

const SECOND = 1000;

interface IStub extends IChainBackend {
	/** How many of the coming header subscriptions fail. */
	failing: number;
	connected: boolean;
	/** The times of the header subscriptions, in seconds since the start. */
	asked: number[];
	/** What the server counted as its own failures. */
	noted: number;
	monitors: number;
	header?: (height: number) => void;
	isConnected?(): boolean;
	noteFailure(): void;
	startReconnectMonitor(): void;
	stopReconnectMonitor(): void;
}

function stub(failing: number): IStub {
	const began = Date.now();
	const s: IStub = {
		failing,
		connected: true,
		asked: [],
		noted: 0,
		monitors: 0,
		async subscribeToHeaders(onNewBlock) {
			s.asked.push(Math.round((Date.now() - began) / SECOND));
			if (s.failing > 0) {
				s.failing--;
				throw new Error('Failed to subscribe to headers: no answer');
			}
			s.header = onNewBlock;
			onNewBlock(700);
		},
		async subscribeToScriptHash() {
			return undefined;
		},
		getScriptHashHistory: async () => [],
		getTransaction: async () => Buffer.alloc(0),
		getTransactionMerkleProof: async () => ({ blockHeight: 0, txIndex: 0 }),
		broadcastTransaction: async () => '',
		isConnected: () => s.connected,
		noteFailure: () => {
			s.noted++;
		},
		startReconnectMonitor: () => {
			s.monitors++;
		},
		stopReconnectMonitor: () => undefined
	};
	return s;
}

function basepoints(seed: Buffer): IChannelBasepoints {
	const key = (i: number): Buffer =>
		getPublicKey(
			crypto
				.createHash('sha256')
				.update(seed)
				.update(Buffer.from([i]))
				.digest()
		);
	return {
		fundingPubkey: key(0),
		revocationBasepoint: key(1),
		paymentBasepoint: key(2),
		delayedPaymentBasepoint: key(3),
		htlcBasepoint: key(4),
		firstPerCommitmentPoint: Buffer.alloc(33)
	};
}

describe('A chain watcher whose start failed', () => {
	let clock: sinon.SinonFakeTimers;
	let node: LightningNode | undefined;
	let errors: string[];
	let logs: Array<{ action: string; data: Record<string, unknown> }>;

	beforeEach(() => {
		clock = sinon.useFakeTimers({
			toFake: [
				'setTimeout',
				'clearTimeout',
				'setInterval',
				'clearInterval',
				'Date'
			]
		});
		errors = [];
		logs = [];
	});

	afterEach(() => {
		node?.destroy();
		node = undefined;
		clock.restore();
	});

	function open(chainBackend: IChainBackend): LightningNode {
		const seed = crypto.randomBytes(32);
		node = new LightningNode({
			nodePrivateKey: crypto.randomBytes(32),
			channelBasepoints: basepoints(seed),
			perCommitmentSeed: seed,
			fundingPrivkey: crypto.randomBytes(32),
			network: Network.REGTEST,
			chainBackend
		});
		node.on('node:error', (e) => errors.push(e.code));
		node.on('log', (entry) => {
			const { action, data } = entry as unknown as (typeof logs)[number];
			if (action.startsWith('watcher_')) logs.push({ action, data });
		});
		return node;
	}

	const height = (n: LightningNode): number => n.getCurrentBlockHeight();

	it('starts again until the server answers, and follows the chain from there', async () => {
		const s = stub(3);
		const n = open(s);
		await clock.tickAsync(1 * SECOND);
		expect(height(n)).to.equal(0);
		expect(errors).to.deep.equal(['CHAIN_WATCHER_START_FAILED']);

		await clock.tickAsync(60 * SECOND);
		// 5, 10 and 20 seconds after the last one that failed.
		expect(s.asked).to.deep.equal([0, 5, 15, 35]);
		expect(height(n)).to.equal(700);
		s.header!(701);
		expect(height(n)).to.equal(701);
		// The rest of the start has run, once.
		expect(s.monitors).to.equal(1);
		// Said once as an error, and the rest in the log.
		expect(errors).to.deep.equal(['CHAIN_WATCHER_START_FAILED']);
		expect(
			logs.map(({ action, data }) => [action, data.failures])
		).to.deep.equal([
			['watcher_start_failed', 2],
			['watcher_start_failed', 3],
			['watcher_started_late', 3]
		]);

		// And no more starts.
		await clock.tickAsync(600 * SECOND);
		expect(s.asked).to.have.length(4);
	});

	it('never waits longer than a minute between two starts', async () => {
		const s = stub(Infinity);
		open(s);
		await clock.tickAsync(400 * SECOND);
		expect(s.asked).to.deep.equal([0, 5, 15, 35, 75, 135, 195, 255, 315, 375]);
	});

	it('asks nothing while the wallet is on no server, and starts within five seconds once it is', async () => {
		const s = stub(1);
		const n = open(s);
		s.connected = false;
		await clock.tickAsync(300 * SECOND);
		expect(s.asked).to.deep.equal([0]);
		s.connected = true;
		await clock.tickAsync(5 * SECOND);
		expect(s.asked).to.deep.equal([0, 305]);
		expect(height(n)).to.equal(700);
	});

	it('counts each start that failed, and half a minute without a server, as one failure of the server', async () => {
		const s = stub(2);
		open(s);
		await clock.tickAsync(1 * SECOND);
		expect(s.noted).to.equal(1);
		await clock.tickAsync(5 * SECOND);
		expect(s.noted).to.equal(2);
		s.connected = false;
		// Ten seconds of the pause, then six looks.
		await clock.tickAsync(9 * SECOND + 24 * SECOND);
		expect(s.noted).to.equal(2);
		await clock.tickAsync(2 * SECOND);
		expect(s.noted).to.equal(3);
		await clock.tickAsync(30 * SECOND);
		expect(s.noted).to.equal(4);
	});

	it('a backend that cannot say whether it is connected is asked each time', async () => {
		const s = stub(1);
		s.connected = false;
		delete s.isConnected;
		const n = open(s);
		await clock.tickAsync(6 * SECOND);
		expect(height(n)).to.equal(700);
	});

	it('ends with the node, also between two starts and inside one', async () => {
		const s = stub(Infinity);
		const n = open(s);
		await clock.tickAsync(1 * SECOND);
		n.destroy();
		await clock.tickAsync(300 * SECOND);
		expect(s.asked).to.deep.equal([0]);

		// Destroyed by the listener that hears of the failure.
		const second = stub(Infinity);
		const ended = open(second);
		ended.on('node:error', () => ended.destroy());
		await clock.tickAsync(300 * SECOND);
		expect(second.asked).to.have.length(1);

		// Destroyed while a start waits for its answer.
		const third = stub(0);
		let refuse: (err: Error) => void = () => undefined;
		third.subscribeToHeaders = (): Promise<void> => {
			third.asked.push(0);
			return new Promise((_, reject) => {
				refuse = reject;
			});
		};
		const waiting = open(third);
		await clock.tickAsync(1 * SECOND);
		waiting.destroy();
		refuse(new Error('too late'));
		await clock.tickAsync(300 * SECOND);
		expect(third.asked).to.have.length(1);
	});

	it('a start made by hand meanwhile is the one that counts', async () => {
		const s = stub(1);
		const n = open(s);
		await clock.tickAsync(1 * SECOND);
		await n.startChainWatcher();
		expect(height(n)).to.equal(700);
		await clock.tickAsync(300 * SECOND);
		expect(s.asked).to.deep.equal([0, 1]);
	});

	it('an import that needs the restored fundings is refused until then, and not after', async () => {
		const s = stub(1);
		const n = open(s);
		await clock.tickAsync(1 * SECOND);
		const id = crypto.randomBytes(32);
		const before = await n.importEarlierSignature(id, {} as never);
		expect(before).to.include({ ok: false, code: 'FUNDINGS_UNREAD' });
		await clock.tickAsync(5 * SECOND);
		const after = await n.importEarlierSignature(id, {} as never);
		expect(after).to.not.have.property('code', 'FUNDINGS_UNREAD');
	});
});

describe('A channel whose wallet started without an answer from the server', function () {
	this.timeout(120_000);
	let s: Scratch;
	let w: ExitWorld | undefined;
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('late-start-');
	});
	afterEach((): void => {
		w?.stop();
		w = undefined;
		s.release();
	});

	it('finds the close of its peer, and claims from it, once the server answers', async () => {
		w = exitWorld(s, { rules: true });
		let answers = false;
		w.prepare = (built): void => {
			const { backend } = (
				built as unknown as { chainWatcher: { backend: IChainBackend } }
			).chainWatcher;
			const subscribe = backend.subscribeToHeaders.bind(backend);
			backend.subscribeToHeaders = async (onNewBlock): Promise<void> => {
				if (!answers) throw new Error('no answer');
				return subscribe(onNewBlock);
			};
		};
		// The helper asks for a start of its own too, and it fails as well.
		await w.start().catch((err: Error) => {
			expect(err.message).to.equal('no answer');
		});
		// The peer closes with its commitment while this side hears of no block.
		await w.mine(w.peers);
		await w.block(2);
		const { node } = w.started!;
		expect(node.getCurrentBlockHeight()).to.equal(0);
		expect(w.sends()).to.deep.equal([]);

		answers = true;
		await new Promise((resolve) => setTimeout(resolve, 5_500));
		await idle();
		expect(node.getCurrentBlockHeight()).to.equal(w.chain.height);
		const [claim, ...more] = w.events.filter(({ tx }) => tx);
		expect(more).to.deep.equal([]);
		expect(claim.said).to.equal('taken');
		expect(
			claim.tx!.ins.map(({ hash }) =>
				Buffer.from(hash).reverse().toString('hex')
			)
		).to.deep.equal([w.peers.getId()]);
	});
});

describe('ElectrumBackend for a watcher that has not started', () => {
	const electrum = (over: Record<string, unknown>): never =>
		({ onReceive: undefined, ...over }) as never;

	it('is connected only while the wallet is on a server that it chose', () => {
		expect(
			new ElectrumBackend(electrum({ connectedServer: '' })).isConnected()
		).to.equal(false);
		expect(
			new ElectrumBackend(
				electrum({ connectedServer: 'electrum.example|ssl|50002' })
			).isConnected()
		).to.equal(true);
	});

	it('asks for another server from the third failure on, and not for a wallet that was stopped', () => {
		const wallet = { connectedServer: '', isDisconnected: false };
		const backend = new ElectrumBackend(electrum(wallet));
		const asked: number[] = [];
		backend.onFailoverNeeded = (n): void => {
			asked.push(n);
		};
		for (let i = 0; i < 4; i++) backend.noteFailure();
		expect(asked).to.deep.equal([3, 4]);

		const stopped = new ElectrumBackend(
			electrum({ ...wallet, isDisconnected: true })
		);
		stopped.onFailoverNeeded = backend.onFailoverNeeded;
		for (let i = 0; i < 4; i++) stopped.noteFailure();
		expect(asked).to.deep.equal([3, 4]);
		expect(stopped.getConsecutiveFailures()).to.equal(0);
	});
});
