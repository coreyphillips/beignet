/**
 * A chain watcher whose start failed starts again by itself.
 *
 * The node starts its watcher once, in the constructor. A server that did not
 * answer in that moment left the node without blocks until its next start: no
 * funding confirmed, no close was seen, and no payment ran out of time.
 */

import { expect } from 'chai';
import crypto from 'crypto';
import { EventEmitter } from 'events';
import * as path from 'path';
import * as bitcoin from 'bitcoinjs-lib';
import sinon from 'sinon';
import {
	ChannelState,
	DEFAULT_CHANNEL_CONFIG
} from '../../src/lightning/channel/types';
import { ElectrumBackend } from '../../src/lightning/chain/electrum-backend';
import {
	ChainWatcher,
	IChainBackend
} from '../../src/lightning/chain/chain-watcher';
import { getPublicKey } from '../../src/lightning/crypto/ecdh';
import { Network } from '../../src/lightning/invoice/types';
import { IChannelBasepoints } from '../../src/lightning/keys/derivation';
import { LightningNode } from '../../src/lightning/node/lightning-node';
import { INodeConfig } from '../../src/lightning/node/types';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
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

const LATE = [{ action: 'watcher_started_late', data: { failures: 1 } }];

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

		// Shut down between two starts, and it waits for a payment under way.
		const fourth = stub(Infinity);
		const closing = open(fourth);
		await clock.tickAsync(1 * SECOND);
		const htlcs = new Map([[0, {}]]);
		(
			closing as unknown as { channelManager: { listChannels(): object[] } }
		).channelManager.listChannels = (): object[] =>
			htlcs.size ? [{ getFullState: (): object => ({ htlcs }) }] : [];
		const closed = closing.gracefulShutdown();
		await clock.tickAsync(20 * SECOND);
		expect(fourth.asked).to.deep.equal([0]);
		htlcs.clear();
		await clock.tickAsync(1 * SECOND);
		await closed;
	});

	it('a start made by hand meanwhile is the one that counts', async () => {
		const s = stub(1);
		const n = open(s);
		await clock.tickAsync(1 * SECOND);
		await n.startChainWatcher();
		expect(height(n)).to.equal(700);
		await clock.tickAsync(300 * SECOND);
		expect(s.asked).to.deep.equal([0, 1]);
		// The node makes no other one.
		expect(s.monitors).to.equal(1);
	});

	it('a start made by hand that fails while the next one is due ends nothing', async () => {
		const s = stub(1);
		const n = open(s);
		await clock.tickAsync(4 * SECOND);
		const { subscribeToHeaders } = s;
		s.subscribeToHeaders = (): Promise<void> =>
			new Promise((_, reject) => {
				setTimeout(() => reject(new Error('no answer')), 30 * SECOND);
			});
		const said = n.startChainWatcher().catch((err: Error) => err.message);
		await clock.tickAsync(29 * SECOND);
		// The node's own waits for it, and runs none of its later steps.
		expect(s.monitors).to.equal(0);
		s.subscribeToHeaders = subscribeToHeaders;
		await clock.tickAsync(1 * SECOND);
		expect(await said).to.equal('no answer');
		expect(height(n)).to.equal(0);
		await clock.tickAsync(1 * SECOND);
		expect(s.asked).to.deep.equal([0, 35]);
		expect(height(n)).to.equal(700);
	});

	it("a start made by hand that takes over from the node's own, and fails, is followed by another", async () => {
		const s = stub(2);
		const n = open(s);
		await clock.tickAsync(1 * SECOND);
		// The node's own renews the coins of its claims before it asks the
		// server, and that takes ten seconds here.
		const own = n as unknown as {
			fundingProvider: object;
			profilePaymentsOn(): boolean;
			profileClaimSelections(): object[];
			renewProfileClaimCoins(): Promise<void>;
		};
		own.fundingProvider = {};
		own.profilePaymentsOn = (): boolean => true;
		own.profileClaimSelections = (): object[] => [{}];
		own.renewProfileClaimCoins = (): Promise<void> =>
			new Promise((resolve) => setTimeout(resolve, 10 * SECOND));
		await clock.tickAsync(5 * SECOND);
		own.profilePaymentsOn = (): boolean => false;
		const said = await n.startChainWatcher().catch((err: Error) => err.message);
		expect(said).to.match(/no answer/);
		expect(s.asked).to.deep.equal([0, 6]);
		await clock.tickAsync(60 * SECOND);
		// Five seconds after the one that was overtaken has ended.
		expect(s.asked).to.deep.equal([0, 6, 20]);
		expect(height(n)).to.equal(700);
		expect(s.monitors).to.equal(1);
	});

	it("a start that fails in a step after the watcher's own is made once", async () => {
		const s = stub(0);
		const n = open(s);
		(
			n as unknown as { retryPendingFundingBroadcasts(): void }
		).retryPendingFundingBroadcasts = (): void => {
			throw new Error('a later step');
		};
		const id = crypto.randomBytes(32);
		await clock.tickAsync(1 * SECOND);
		expect(errors).to.deep.equal(['CHAIN_WATCHER_START_FAILED']);
		expect(height(n)).to.equal(700);
		// The fundings are read, and no failure of the server is counted.
		expect(
			await n.importEarlierSignature(id, {} as never)
		).to.not.have.property('code', 'FUNDINGS_UNREAD');
		await clock.tickAsync(300 * SECOND);
		expect(s.asked).to.deep.equal([0]);
		expect(s.noted).to.equal(0);
		expect(logs).to.deep.equal([]);
	});

	it('a start made by hand ends the waiting once it has read the restored fundings, also where it fails after that', async () => {
		const s = stub(1);
		const n = open(s);
		const id = crypto.randomBytes(32);
		const own = n as unknown as {
			restoreChainWatches(): Promise<void>;
			retryPendingFundingBroadcasts(): void;
		};
		await clock.tickAsync(1 * SECOND);
		own.restoreChainWatches = (): Promise<void> =>
			new Promise((resolve) => setTimeout(resolve, 20 * SECOND));
		own.retryPendingFundingBroadcasts = (): void => {
			throw new Error('a later step');
		};
		const said = n.startChainWatcher().catch((err: Error) => err.message);
		// The node's next one was due after four seconds of it.
		await clock.tickAsync(10 * SECOND);
		expect(height(n)).to.equal(700);
		expect(await n.importEarlierSignature(id, {} as never)).to.include({
			code: 'FUNDINGS_UNREAD'
		});
		expect(logs).to.deep.equal([]);
		await clock.tickAsync(10 * SECOND);
		expect(await said).to.equal('a later step');
		expect(logs).to.deep.equal(LATE);
		expect(
			await n.importEarlierSignature(id, {} as never)
		).to.not.have.property('code', 'FUNDINGS_UNREAD');
		await clock.tickAsync(300 * SECOND);
		expect(s.asked).to.deep.equal([0, 1]);
	});

	it('a watcher that is stopped by hand during its start stays stopped', async () => {
		const s = stub(0);
		const { subscribeToHeaders } = s;
		s.subscribeToHeaders = async (onNewBlock): Promise<void> => {
			await new Promise((resolve) => setTimeout(resolve, 10 * SECOND));
			return subscribeToHeaders(onNewBlock);
		};
		const n = open(s);
		await clock.tickAsync(1 * SECOND);
		n.getChainWatcher()!.stop();
		await clock.tickAsync(300 * SECOND);
		expect(s.asked).to.deep.equal([10]);
		expect(height(n)).to.equal(0);
	});

	for (const reads of [0, 20])
		it(`of two starts at once, the last to end ends the waiting, where one reads for ${reads} seconds`, async () => {
			const s = stub(1);
			const n = open(s);
			await clock.tickAsync(1 * SECOND);
			const { subscribeToHeaders } = s;
			s.subscribeToHeaders = async (onNewBlock): Promise<void> => {
				await new Promise((resolve) => setTimeout(resolve, 10 * SECOND));
				return subscribeToHeaders(onNewBlock);
			};
			// The node's own waits for its answer when one made by hand joins it.
			await clock.tickAsync(5 * SECOND);
			(
				n as unknown as { restoreChainWatches(): Promise<void> }
			).restoreChainWatches = (): Promise<void> =>
				new Promise((resolve) => setTimeout(resolve, reads * SECOND));
			void n.startChainWatcher();
			await clock.tickAsync(8 * SECOND);
			expect(height(n)).to.equal(0);
			expect(logs).to.deep.equal([]);
			// Its answer comes after 15 seconds, and the other's reads end after 26.
			await clock.tickAsync(11 * SECOND);
			expect(height(n)).to.equal(700);
			expect(logs).to.deep.equal(reads ? [] : LATE);
			await clock.tickAsync(2 * SECOND);
			expect(logs).to.deep.equal(LATE);
			expect(
				await n.importEarlierSignature(crypto.randomBytes(32), {} as never)
			).to.not.have.property('code', 'FUNDINGS_UNREAD');
		});

	it("a start made by hand that joins the node's own changes nothing about the next one, where that fails", async () => {
		const s = stub(1);
		const n = open(s);
		await clock.tickAsync(1 * SECOND);
		const { subscribeToHeaders } = s;
		s.subscribeToHeaders = async (): Promise<void> => {
			await new Promise((resolve) => setTimeout(resolve, 10 * SECOND));
			throw new Error('no answer');
		};
		await clock.tickAsync(5 * SECOND);
		await n.startChainWatcher();
		await clock.tickAsync(9 * SECOND);
		// The second failure, after 15 seconds: ten more to the next start.
		expect(s.noted).to.equal(2);
		s.subscribeToHeaders = subscribeToHeaders;
		await clock.tickAsync(60 * SECOND);
		expect(s.asked).to.deep.equal([0, 25]);
		expect(height(n)).to.equal(700);
	});

	it('an import has its answer after a start made by hand too, and waits for one that is under way', async () => {
		const s = stub(2);
		const n = open(s);
		const id = crypto.randomBytes(32);
		const said = async (): Promise<unknown> =>
			(await n.importEarlierSignature(id, {} as never)) as { code?: string };
		await clock.tickAsync(1 * SECOND);
		expect(await said()).to.include({ code: 'FUNDINGS_UNREAD' });

		// The second start waits for its answer when the import asks.
		const { subscribeToHeaders } = s;
		s.subscribeToHeaders = async (onNewBlock): Promise<void> => {
			await new Promise((resolve) => setTimeout(resolve, 10 * SECOND));
			s.failing = 0;
			return subscribeToHeaders(onNewBlock);
		};
		await clock.tickAsync(5 * SECOND);
		let during: unknown;
		void said().then((answer) => {
			during = answer;
		});
		await clock.tickAsync(8 * SECOND);
		expect(during).to.equal(undefined);
		await clock.tickAsync(2 * SECOND);
		expect(during).to.be.an('object');
		expect(during).to.not.have.property('code', 'FUNDINGS_UNREAD');

		// And one made by hand, between two of the node's own.
		const byHand = open(stub(1));
		await clock.tickAsync(1 * SECOND);
		await byHand.startChainWatcher();
		expect(
			await byHand.importEarlierSignature(id, {} as never)
		).to.not.have.property('code', 'FUNDINGS_UNREAD');
		n.destroy();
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

/** What a node with a channel of its own sees and sends. */
interface IChain extends IStub {
	sent: string[];
	/** The transactions that blocks have, with their heights. */
	mined: Array<{ raw: string; height: number }>;
	/** What becomes of a send, when not taken. */
	refusal?: () => Promise<string>;
	block(): void;
}

const FUNDING = crypto.createHash('sha256').update('a funding').digest();
const displayed = (txid: Buffer): string =>
	Buffer.from(txid).reverse().toString('hex');

function chain(failing: number): IChain {
	let tip = 700;
	const c = stub(failing) as IChain;
	c.sent = [];
	c.mined = [];
	c.getScriptHashHistory = async (): Promise<
		Array<{ txid: string; height: number }>
	> => [
		{ txid: displayed(FUNDING), height: 600 },
		...c.mined.map(({ raw, height }) => ({ txid: idOf(raw), height }))
	];
	c.getTransaction = async (txid): Promise<Buffer> => {
		const found = c.mined.find(({ raw }) => idOf(raw) === txid);
		if (!found) throw new Error('unknown');
		return Buffer.from(found.raw, 'hex');
	};
	c.broadcastTransaction = async (raw): Promise<string> => {
		if (c.refusal) return c.refusal();
		c.sent.push(raw);
		return idOf(raw);
	};
	c.block = (): void => c.header!(++tip);
	return c;
}

const idOf = (raw: string): string => bitcoin.Transaction.fromHex(raw).getId();

for (const anchors of [false, true]) {
	describe(`A close by force while no start has worked, ${
		anchors ? 'with anchors' : 'without anchors'
	}`, () => {
		let clock: sinon.SinonFakeTimers;
		let s: Scratch;
		let file: string;
		let nodes: LightningNode[];
		/** How often a child asked for coins. */
		let children: number;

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
			s = scratch('late-close-');
			file = path.join(s.dir(), 'wallet.db');
			nodes = [];
			children = 0;
		});
		afterEach(() => {
			for (const made of nodes) made.destroy();
			clock.restore();
			s.release();
		});

		/** Coins for the children of commitments. */
		function coins(): never {
			const pubkey = getPublicKey(FUNDING);
			const script = bitcoin.payments.p2wpkh({ pubkey }).output!;
			const prev = new bitcoin.Transaction();
			prev.addInput(crypto.randomBytes(32), 0);
			for (let i = 0; i < 40; i++) prev.addOutput(script, 60_000);
			return {
				selectFeeBumpInputs: async () => ({
					inputs: [
						{
							prevTx: prev.toBuffer(),
							prevOutputIndex: children++,
							value: 60_000n,
							sequence: 0xfffffffd,
							confirmed: true,
							signWitness: (): Buffer[] => [Buffer.alloc(71, 1), pubkey]
						}
					],
					changeScript: script
				})
			} as never;
		}

		function node(name: string, more: Partial<INodeConfig>): LightningNode {
			const key = (of: string): Buffer =>
				crypto.createHash('sha256').update(name).update(of).digest();
			const made = new LightningNode({
				nodePrivateKey: key('id'),
				network: Network.REGTEST,
				channelConfig: { ...DEFAULT_CHANNEL_CONFIG },
				channelBasepoints: {
					fundingPubkey: getPublicKey(key('0')),
					revocationBasepoint: getPublicKey(key('1')),
					paymentBasepoint: getPublicKey(key('2')),
					delayedPaymentBasepoint: getPublicKey(key('3')),
					htlcBasepoint: getPublicKey(key('4')),
					firstPerCommitmentPoint: Buffer.alloc(33)
				},
				perCommitmentSeed: key('seed'),
				fundingPrivkey: key('0'),
				revocationBasepointSecret: key('1'),
				paymentBasepointSecret: key('2'),
				delayedPaymentBasepointSecret: key('3'),
				htlcBasepointSecret: key('4'),
				...(anchors && { preferAnchors: true }),
				...more
			});
			made.on('node:error', () => undefined);
			nodes.push(made);
			return made;
		}

		/** This side, on the chain that it sees, with what it kept. */
		function wallet(c: IChain): LightningNode {
			const storage = new SqliteStorage(file);
			storage.open();
			return node('wallet', {
				chainBackend: c,
				storage,
				...(anchors && { fundingProvider: coins() })
			});
		}

		/** A channel of 1,000,000 sats between `mine` and a peer. */
		function channel(mine: LightningNode): Buffer {
			const peer = node('peer', {});
			for (const [from, to] of [
				[mine, peer],
				[peer, mine]
			]) {
				from.on('message:outbound', (id, type, payload) => {
					if (id === to.getNodeId())
						to.handlePeerMessage(from.getNodeId(), type, payload);
				});
			}
			// Opened with a transaction of the caller's, not of the wallet.
			const own = mine as unknown as { fundingProvider?: unknown };
			const { fundingProvider } = own;
			own.fundingProvider = undefined;
			const pending = mine.openChannel(
				peer.getNodeId(),
				1_000_000n,
				300_000_000n
			);
			own.fundingProvider = fundingProvider;
			const id = mine.createFunding(pending, FUNDING, 0, Buffer.alloc(64, 1))!;
			mine.handleFundingConfirmed(id);
			peer.handleFundingConfirmed(id);
			return id;
		}

		/** Closes `id` by force: the txid of the commitment. */
		function close(mine: LightningNode, id: Buffer): string {
			const to = Buffer.concat([
				Buffer.from('0014', 'hex'),
				Buffer.alloc(20, 7)
			]);
			const closed = mine.forceCloseChannel(id, to);
			expect(closed.ok, String(closed.error)).to.equal(true);
			return closed.commitmentTxid!;
		}

		/** Twelve blocks, ten minutes apart. */
		async function blocks(c: IChain): Promise<void> {
			for (let i = 0; i < 12; i++) {
				c.block();
				await clock.tickAsync(600 * SECOND);
			}
		}

		const times = (c: IChain, txid: string): number =>
			c.sent.filter((raw) => idOf(raw) === txid).length;
		const childrenOf = (c: IChain, txid: string): number =>
			c.sent.filter((raw) =>
				bitcoin.Transaction.fromHex(raw).ins.some(
					({ hash }) => displayed(hash) === txid
				)
			).length;

		it('sends the commitment, and its child, with the first block it hears of', async () => {
			const c = chain(1);
			const mine = wallet(c);
			await clock.tickAsync(1 * SECOND);
			const id = channel(mine);
			const txid = close(mine, id);
			await clock.tickAsync(3 * SECOND);
			expect(c.sent).to.deep.equal([]);
			await clock.tickAsync(2 * SECOND);
			expect(mine.getCurrentBlockHeight()).to.equal(700);
			expect(times(c, txid)).to.equal(1);
			expect(childrenOf(c, txid)).to.equal(anchors ? 1 : 0);
			await blocks(c);
			expect(times(c, txid)).to.equal(1);
		});

		it('sends a commitment that ran out of time during a start that failed', async () => {
			const c = chain(0);
			const { subscribeToHeaders } = c;
			c.subscribeToHeaders = (): Promise<void> =>
				new Promise((_, reject) => {
					setTimeout(() => reject(new Error('no answer')), 30 * SECOND);
				});
			c.refusal = (): Promise<string> =>
				new Promise((_, reject) => {
					setTimeout(() => reject(new Error('timed out')), 30 * SECOND);
				});
			const mine = wallet(c);
			await clock.tickAsync(10 * SECOND);
			const txid = close(mine, channel(mine));
			await clock.tickAsync(21 * SECOND);
			c.subscribeToHeaders = subscribeToHeaders;
			// The next start is there before the server's silence on the send is.
			await clock.tickAsync(5 * SECOND);
			expect(mine.getCurrentBlockHeight()).to.equal(700);
			c.refusal = undefined;
			await clock.tickAsync(10 * SECOND);
			expect(times(c, txid)).to.equal(0);
			c.block();
			await clock.tickAsync(1 * SECOND);
			expect(times(c, txid)).to.equal(1);
		});

		/** A wallet that closed its channel in the run before this one. */
		async function closedBefore(): Promise<{ id: Buffer; raw: string }> {
			const c = chain(0);
			const mine = wallet(c);
			await clock.tickAsync(1 * SECOND);
			const id = channel(mine);
			const txid = close(mine, id);
			await clock.tickAsync(1 * SECOND);
			mine.destroy();
			children = 0;
			return { id, raw: c.sent.find((raw) => idOf(raw) === txid)! };
		}

		it('sends the commitment of an earlier run once a start has worked', async () => {
			const { id, raw } = await closedBefore();
			const c = chain(2);
			const again = wallet(c);
			// Nothing is made before the chain was read.
			await clock.tickAsync(14 * SECOND);
			expect(children).to.equal(0);
			await clock.tickAsync(70 * SECOND);
			expect(again.getChannelManager().getChannel(id)!.getState()).to.equal(
				ChannelState.FORCE_CLOSED
			);
			expect(times(c, idOf(raw))).to.equal(1);
			expect(childrenOf(c, idOf(raw))).to.equal(anchors ? 1 : 0);
			await blocks(c);
			expect(times(c, idOf(raw))).to.equal(1);
		});

		it('pays for no child of a commitment that a block has meanwhile', async () => {
			const { raw } = await closedBefore();
			const c = chain(1);
			c.mined.push({ raw, height: 698 });
			wallet(c);
			await clock.tickAsync(70 * SECOND);
			expect(times(c, idOf(raw))).to.equal(0);
			expect(childrenOf(c, idOf(raw))).to.equal(0);
			expect(children).to.equal(0);
		});
	});
}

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

describe('What a watcher was asked to send, while its start has failed', () => {
	/** A transaction of its own that spends output 0 of `parent`. */
	function spending(parent: Buffer): bitcoin.Transaction {
		const tx = new bitcoin.Transaction();
		tx.addInput(parent, 0);
		tx.addOutput(Buffer.alloc(22, 1), 1000);
		return tx;
	}

	function watcher(
		c: IChain,
		over: object = {}
	): {
		manager: EventEmitter;
		watcher: ChainWatcher;
		sent: () => string[];
	} {
		const manager = Object.assign(new EventEmitter(), {
			handleNewBlock: () => undefined,
			...over
		});
		return {
			manager,
			watcher: new ChainWatcher({
				backend: c,
				channelManager: manager as never
			}),
			sent: () => c.sent.map(idOf)
		};
	}

	const settled = (): Promise<void> =>
		new Promise((resolve) => setImmediate(resolve));
	const failed = (w: ChainWatcher): Promise<unknown> =>
		w.start().then(
			() => expect.fail('the start worked'),
			() => undefined
		);

	it('goes out in its order, each once, but for what was given up meanwhile', async () => {
		const c = chain(2);
		const { manager, watcher: w, sent } = watcher(c);
		await failed(w);
		const [parent, dead, more] = ['a', 'b', 'c'].map((of) =>
			spending(crypto.createHash('sha256').update(of).digest())
		);
		const child = spending(parent.getHash());
		const deadChild = spending(dead.getHash());
		for (const tx of [parent, child, dead, deadChild, parent])
			manager.emit('broadcast:tx', tx.toBuffer());
		await failed(w);
		manager.emit('broadcast:void', [dead.getId()]);
		manager.emit('broadcast:tx', more.toBuffer());
		await settled();
		expect(sent()).to.deep.equal([]);

		await w.start();
		await settled();
		expect(sent()).to.deep.equal([parent, child, more].map((tx) => tx.getId()));
		c.block();
		await settled();
		expect(sent()).to.have.length(3);
		w.stop();
	});

	it('ends with a stop, and not with a start that fails', async () => {
		const c = chain(1);
		const { manager, watcher: w, sent } = watcher(c);
		await failed(w);
		const tx = spending(FUNDING);
		manager.emit('broadcast:tx', tx.toBuffer());
		// The next start sends it, is refused, and fails after its first block.
		const { subscribeToHeaders } = c;
		c.refusal = async (): Promise<string> => {
			throw new Error('min relay fee not met');
		};
		c.subscribeToHeaders = async (onNewBlock): Promise<void> => {
			await subscribeToHeaders(onNewBlock);
			throw new Error('no answer');
		};
		await failed(w);
		await settled();
		c.subscribeToHeaders = subscribeToHeaders;
		c.refusal = undefined;
		await w.start();
		await settled();
		expect(sent()).to.deep.equal([tx.getId()]);
		w.stop();

		c.failing = 1;
		await failed(w);
		manager.emit('broadcast:tx', tx.toBuffer());
		w.stop();
		await w.start();
		await settled();
		expect(sent()).to.have.length(1);
		w.stop();
	});

	it('is told as sent, also when that start failed before the answer', async () => {
		const c = chain(1);
		const told: string[] = [];
		const { manager, watcher: w } = watcher(c);
		w.on('broadcast:success', (txid: string) => told.push(txid));
		const answers: Array<() => void> = [];
		c.refusal = (): Promise<string> =>
			new Promise((resolve) => {
				answers.push(() => resolve('taken'));
			});
		const tx = spending(FUNDING).toBuffer();
		const start = failed(w);
		manager.emit('broadcast:tx', tx);
		await start;
		answers.shift()!();
		await settled();
		expect(told).to.deep.equal(['taken']);

		// Not after a stop.
		await w.start();
		manager.emit('broadcast:tx', tx);
		w.stop();
		answers.shift()!();
		await settled();
		expect(told).to.deep.equal(['taken']);
	});

	it('is not kept once it was given up while the server had it in hand', async () => {
		const c = chain(0);
		const { manager, watcher: w, sent } = watcher(c);
		await w.start();
		const tx = spending(FUNDING);
		c.refusal = async (): Promise<string> => {
			throw new Error('min relay fee not met');
		};
		manager.emit('broadcast:tx', tx.toBuffer());
		manager.emit('broadcast:void', [tx.getId()]);
		await settled();
		c.refusal = undefined;
		c.block();
		await settled();
		expect(sent()).to.deep.equal([]);
		w.stop();
	});

	it('waits for no read of a spend meanwhile', async () => {
		const c = chain(1);
		const checks: boolean[] = [];
		const { watcher: w } = watcher(c, {
			setSpendCheck: (check: unknown) => checks.push(!!check)
		});
		expect(checks.pop()).to.equal(true);
		await failed(w);
		expect(checks.pop()).to.equal(false);
		await w.start();
		expect(checks.pop()).to.equal(true);
		w.stop();
	});

	it('leaves what a final channel sends at each block to the channel', async () => {
		const c = chain(1);
		const {
			manager,
			watcher: w,
			sent
		} = watcher(c, {
			finalRules: () => true
		});
		await failed(w);
		const exit = spending(FUNDING);
		manager.emit('broadcast:tx', exit.toBuffer());
		c.refusal = async (): Promise<string> => {
			c.sent.push(exit.toHex());
			throw new Error('min relay fee not met');
		};
		await w.start();
		await settled();
		expect(sent()).to.deep.equal([exit.getId()]);
		// Its funding is watched from here on.
		(
			w as unknown as { watchedFundings: Map<string, unknown> }
		).watchedFundings.set('final', {
			channelId: Buffer.alloc(32),
			txid: displayed(FUNDING),
			outputIndex: 0,
			finalFundingValueSat: 1000n,
			confirmed: true
		});
		c.block();
		await settled();
		expect(sent()).to.deep.equal([exit.getId()]);
		w.stop();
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

	it('counts anew from a start that worked', async () => {
		const answer = (ok: boolean): object => ({
			isErr: (): boolean => !ok,
			value: { height: 700, hash: '', hex: '' },
			error: 'no'
		});
		const backend = new ElectrumBackend(
			electrum({
				connectedServer: 'electrum.example|ssl|50002',
				subscribeToHeader: async () => answer(true),
				pingHeaderSubscription: async () => answer(false)
			})
		);
		const asked: number[] = [];
		backend.onFailoverNeeded = (n): void => {
			asked.push(n);
		};
		// Two starts that failed.
		backend.noteFailure();
		backend.noteFailure();
		const clock = sinon.useFakeTimers({
			toFake: ['setInterval', 'clearInterval']
		});
		try {
			await backend.subscribeToHeaders(() => undefined);
			expect(backend.getConsecutiveFailures()).to.equal(0);
			// The server answers for headers and fails the rest: the third such
			// ping asks for another one, however well each headers request went.
			for (let i = 0; i < 3; i++) {
				expect(asked).to.deep.equal([]);
				clock.tick(30 * SECOND);
				for (let j = 0; j < 20; j++) await Promise.resolve();
			}
			expect(asked).to.deep.equal([3]);
		} finally {
			backend.stopReconnectMonitor();
			clock.restore();
		}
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
