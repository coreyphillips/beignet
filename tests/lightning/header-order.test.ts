/**
 * Block headers reach ChainWatcher in the order the wallet holds them
 * (issue #2228).
 *
 * The real path, offline: the stubbed rn-electrum-client hands the shared
 * per-network header router its notifications as the client's emitter does
 * (fire and forget, back to back), each Electrum instance's _onNewBlock does
 * its wallet work and then calls onReceive, which is ElectrumBackend's
 * delegate, which calls the ChainWatcher's header callback. Only the wallet's
 * header write is shaped: how long it takes for each header (keyed by the
 * header's hash) and whether it fails. A script hash history read takes one
 * round trip.
 *
 * The 'block' heights recorded here are the heights LightningNode persists:
 * its 'block' listener runs runPerBlockWork(height), which saves the
 * blockHeight metadata.
 */

import { expect } from 'chai';
import * as net from 'net';
import * as tls from 'tls';
import crypto from 'crypto';
import sinon from 'sinon';
import * as bitcoin from 'bitcoinjs-lib';

import {
	EAddressType,
	EAvailableNetworks,
	EProtocol,
	IHeader,
	ok,
	Wallet
} from '../../src';
import { ElectrumBackend } from '../../src/lightning/chain/electrum-backend';
import {
	ChainWatcher,
	computeScriptHash
} from '../../src/lightning/chain/chain-watcher';
import { ChannelManager } from '../../src/lightning/channel/channel-manager';
import { getPublicKey } from '../../src/lightning/crypto/ecdh';
import { IChannelBasepoints } from '../../src/lightning/keys/derivation';
import { COMMIT_ALL } from './helpers/channel-persistence';

// The raw module.exports object, which src/electrum reads live.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const electrumHelpers = require('rn-electrum-client/helpers');

const sleep = (ms: number): Promise<void> =>
	new Promise((resolve): void => {
		setTimeout(resolve, ms);
	});

function makeBasepoints(seed: Buffer): IChannelBasepoints {
	const keys: Buffer[] = [];
	for (let i = 0; i < 6; i++) {
		const priv = crypto
			.createHash('sha256')
			.update(seed)
			.update(Buffer.from([i]))
			.digest();
		keys.push(getPublicKey(priv));
	}
	return {
		fundingPubkey: keys[0],
		revocationBasepoint: keys[1],
		paymentBasepoint: keys[2],
		delayedPaymentBasepoint: keys[3],
		htlcBasepoint: keys[4],
		firstPerCommitmentPoint: keys[5]
	};
}

const sha256 = (text: string): Buffer =>
	crypto.createHash('sha256').update(text).digest();

interface IHead {
	height: number;
	hex: string;
	hash: string;
}

/** Every header built here, by hash, so a block's parent can be found. */
const built = new Map<string, IHead>();

/** An 80 byte header on `parent` (a zero parent when there is none). `tag`
 *  tells two blocks on the same parent apart. */
function makeHead(parent: IHead | undefined, tag: string): IHead {
	const block = new bitcoin.Block();
	block.version = 0x20000000;
	block.prevHash = parent
		? bitcoin.Block.fromHex(parent.hex).getHash()
		: Buffer.alloc(32);
	block.merkleRoot = sha256(tag);
	block.timestamp = 1_700_000_000;
	block.bits = 0x207fffff;
	block.nonce = 0;
	const head = {
		height: parent ? parent.height + 1 : 100,
		hex: block.toHex(true),
		hash: block.getId()
	};
	built.set(head.hash, head);
	return head;
}

function parentOf(head: IHead): IHead {
	const prev = bitcoin.Block.fromHex(head.hex).prevHash!;
	const parent = built.get(Buffer.from(prev).reverse().toString('hex'));
	if (!parent) throw new Error('parent not built here');
	return parent;
}

const GENESIS = makeHead(undefined, 'genesis');
const HISTORY_MS = 150;

interface IFundingEvent {
	kind: 'confirmed' | 'lost';
	txid: string;
	tip: number;
}

interface IFixture {
	backend: ElectrumBackend;
	channelManager: ChannelManager;
	watcher: ChainWatcher;
	/** The watcher's 'block' heights: what LightningNode persists. */
	blocks: number[];
	/** Every height ChannelManager.handleNewBlock was called with. */
	managerHeights: number[];
	/** Whether each of those was told as built on the one before it. */
	managerLinked: Array<boolean | undefined>;
	fundingEvents: IFundingEvent[];
	/** forgetFinalFundingConfirmation calls: a tip read as replaced. */
	forgotten: { count: number };
}

describe('Header order into the chain watcher (issue #2228)', function () {
	this.timeout(120000);

	let headerDispatch: ((data: unknown[]) => Promise<void>) | null = null;
	/** A fresh answer for the next header subscribe, in place of "Already
	 *  Subscribed.": a client that lost its subscription asks again. */
	let nextAnswer: { height: number; hex: string } | null = null;
	/** A block notified in the same socket read as that answer, and how long
	 *  the answer takes to come back out of the client after it. */
	let sameRead: { head: IHead; answerMs: number } | null = null;
	let wallet: Wallet;
	/** How long the wallet's header write takes, and whether it fails, by
	 *  header hash. */
	const writes = new Map<string, { ms: number; fail?: boolean }>();
	let failChecks = 0;
	/** Holds the wallet's work on a rollback open, its reconciliation or its
	 *  refresh, until the promise settles. */
	const held: { reconciliation?: Promise<void>; refresh?: Promise<void> } = {};
	const histories = new Map<string, Array<{ txid: string; height: number }>>();
	const unspent = new Map<
		string,
		Array<{
			txid: string;
			outputIndex: number;
			valueSat: number;
			height: number;
		}>
	>();
	let sandbox: sinon.SinonSandbox;
	let fixture: IFixture | undefined;
	let extraWatchers: ChainWatcher[] = [];

	before(async function () {
		sinon.stub(electrumHelpers, 'subscribeAddress').resolves({
			error: false,
			data: { id: 1, jsonrpc: '2.0', result: null }
		});
		sinon.stub(electrumHelpers, 'subscribeHeader').callsFake(
			async ({
				onReceive
			}: {
				onReceive?: (data: unknown[]) => Promise<void>;
			} = {}): Promise<unknown> => {
				if (!headerDispatch) {
					headerDispatch = onReceive ?? null;
					return {
						error: false,
						data: { height: GENESIS.height, hex: GENESIS.hex }
					};
				}
				if (nextAnswer) {
					const answer = nextAnswer;
					nextAnswer = null;
					if (sameRead) {
						// The client's parser emits the notification before anything
						// awaiting the answer resumes.
						const { head, answerMs } = sameRead;
						sameRead = null;
						void fire(head);
						if (answerMs) await sleep(answerMs);
					}
					return { error: false, data: answer };
				}
				return { error: false, data: 'Already Subscribed.' };
			}
		);

		const res = await Wallet.create({
			mnemonic:
				'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
			network: EAvailableNetworks.regtest,
			addressType: EAddressType.p2wpkh,
			disableRefreshOnCreate: true,
			electrumOptions: {
				net,
				tls,
				servers: {
					host: '127.0.0.1',
					ssl: 65527,
					tcp: 65527,
					protocol: EProtocol.tcp
				}
			}
		});
		if (res.isErr()) throw res.error;
		wallet = res.value;
		const deadline = Date.now() + 20000;
		while (wallet.isRefreshing && Date.now() < deadline) await sleep(25);
		wallet.electrum.stopConnectionPolling();

		// Each header's wallet work is its write plus one quick
		// checkUnconfirmedTransactions call (no full refresh owed), and a
		// rollback's full refresh answers at once.
		(
			wallet.electrum as unknown as { _fullRefreshOwed: boolean }
		)._fullRefreshOwed = false;
		(wallet as unknown as { _refreshFailed: boolean })._refreshFailed = false;
		sinon.stub(wallet, 'coinbaseMatured').get((): boolean => false);
		sinon.stub(wallet, 'updateFeeEstimates').resolves(ok(wallet.feeEstimates));
		sinon
			.stub(wallet, 'getUnconfirmedTransactions')
			.returns({ ['ab'.repeat(32)]: {} } as never);
		sinon
			.stub(wallet, 'checkUnconfirmedTransactions')
			.callsFake(async (reorgDetected = false): Promise<never> => {
				if (reorgDetected) await held.reconciliation;
				if (failChecks > 0) {
					failChecks--;
					throw new Error('transaction check failed');
				}
				return ok('checked') as never;
			});
		sinon
			.stub(
				wallet as unknown as { _refresh: () => Promise<unknown> },
				'_refresh'
			)
			.callsFake(async (): Promise<unknown> => {
				await held.refresh;
				return ok(true);
			});
		const realUpdate = wallet.updateHeader.bind(wallet);
		sinon
			.stub(wallet, 'updateHeader')
			.callsFake(async (header: IHeader): Promise<void> => {
				// The in-memory header is replaced before the storage write is
				// awaited, as the real one does.
				const written = realUpdate(header);
				await written;
				const shape = writes.get(header.hash);
				if (shape) await sleep(shape.ms);
				if (shape?.fail) throw new Error('header write failed');
			});
	});

	after(async function () {
		sinon.restore();
		wallet.isRefreshing = false;
		await wallet.stop();
	});

	beforeEach(function () {
		sandbox = sinon.createSandbox();
		writes.clear();
		failChecks = 0;
	});

	afterEach(function () {
		fixture?.watcher.stop();
		fixture?.backend.stopReconnectMonitor();
		for (const watcher of extraWatchers) watcher.stop();
		extraWatchers = [];
		fixture = undefined;
		// Each test's backend wraps the instance's onReceive: unwrap it.
		wallet.electrum.onReceive = undefined;
		sandbox.restore();
	});

	const walletTip = (): IHead => {
		const { hash } = wallet.electrum.getBlockHeader();
		const head = built.get(hash);
		if (!head) throw new Error('wallet tip not built here');
		return head;
	};

	const fire = (head: IHead): Promise<void> =>
		headerDispatch!([{ height: head.height, hex: head.hex }]);

	/** A reconnect: the restore run after every successful connect, whose
	 *  header subscribe a new client answers with the server's tip. */
	const reconnect = async (head: IHead): Promise<void> => {
		nextAnswer = { height: head.height, hex: head.hex };
		const electrum = wallet.electrum as unknown as {
			electrumNetwork: string;
			restoreSubscriptions: (network: string) => Promise<void>;
		};
		await electrum.restoreSubscriptions(electrum.electrumNetwork);
		expect(nextAnswer, 'answered fresh').to.equal(null);
	};

	const managerTip = (f: IFixture): number =>
		(f.channelManager as unknown as { _currentBlockHeight: number })
			._currentBlockHeight;

	const setup = async (): Promise<IFixture> => {
		const backend = new ElectrumBackend(wallet.electrum);
		sandbox.stub(backend, 'subscribeToScriptHash').resolves();
		sandbox
			.stub(backend, 'getScriptHashHistory')
			.callsFake(
				async (
					sh: string
				): Promise<Array<{ txid: string; height: number }>> => {
					const snapshot = histories.get(sh) ?? [];
					await sleep(HISTORY_MS);
					return snapshot;
				}
			);
		sandbox.stub(backend, 'listUnspent').callsFake(
			async (
				sh: string
			): Promise<
				Array<{
					txid: string;
					outputIndex: number;
					valueSat: number;
					height: number;
				}>
			> => unspent.get(sh) ?? []
		);
		const channelManager = new ChannelManager({
			localBasepoints: makeBasepoints(crypto.randomBytes(32)),
			localPerCommitmentSeed: crypto.randomBytes(32),
			localFundingPrivkey: crypto.randomBytes(32),
			persistence: COMMIT_ALL
		});
		channelManager.on('error', (): void => {});
		const managerHeights: number[] = [];
		const managerLinked: Array<boolean | undefined> = [];
		const realHandle = channelManager.handleNewBlock.bind(channelManager);
		channelManager.handleNewBlock = (
			h: number,
			linked?: boolean
		): ReturnType<ChannelManager['handleNewBlock']> => {
			managerHeights.push(h);
			managerLinked.push(linked);
			return realHandle(h, linked);
		};
		const forgotten = { count: 0 };
		const realForget =
			channelManager.forgetFinalFundingConfirmation.bind(channelManager);
		channelManager.forgetFinalFundingConfirmation = (
			id: Buffer,
			txid?: string
		): void => {
			forgotten.count++;
			realForget(id, txid);
		};
		const watcher = new ChainWatcher({
			backend,
			channelManager,
			missingDebounceMs: 0
		});
		const blocks: number[] = [];
		watcher.on('block', (h: number): void => {
			blocks.push(h);
		});
		const fundingEvents: IFundingEvent[] = [];
		watcher.on('funding:confirmed', (_id: Buffer, txid: string): void => {
			fundingEvents.push({
				kind: 'confirmed',
				txid,
				tip: watcher.getCurrentBlockHeight()
			});
		});
		watcher.on('funding:depth-lost', (_id: Buffer, txid: string): void => {
			fundingEvents.push({
				kind: 'lost',
				txid,
				tip: watcher.getCurrentBlockHeight()
			});
		});
		await watcher.start();
		expect(headerDispatch, 'header dispatcher captured').to.not.equal(null);
		expect(
			watcher.getCurrentBlockHeight(),
			'started at the wallet tip'
		).to.equal(walletTip().height);
		fixture = {
			backend,
			channelManager,
			watcher,
			blocks,
			managerHeights,
			managerLinked,
			fundingEvents,
			forgotten
		};
		return fixture;
	};

	/** Forget what start() recorded, so a test reads only its own headers. */
	const clear = (f: IFixture): void => {
		f.blocks.length = 0;
		f.managerHeights.length = 0;
		f.managerLinked.length = 0;
		f.fundingEvents.length = 0;
		f.forgotten.count = 0;
	};

	/** An ordinary funding watch (minimum depth 6), confirmed at `height`. */
	const addFunding = async (
		f: IFixture,
		label: string,
		height: number
	): Promise<string> => {
		const script = Buffer.concat([Buffer.from('0020', 'hex'), sha256(label)]);
		const txid = sha256(`tx-${label}`).toString('hex');
		histories.set(computeScriptHash(script), [{ txid, height }]);
		await f.watcher.watchFundingOutput(
			sha256(`ch-${label}`),
			txid,
			0,
			6,
			script
		);
		await sleep(HISTORY_MS + 50); // the arm-time check settles
		return txid;
	};

	/** A final funding watch (minimum depth 3), its output confirmed at
	 *  `height`. */
	const addFinalFunding = async (
		f: IFixture,
		label: string,
		height: number
	): Promise<string> => {
		const script = Buffer.concat([Buffer.from('5120', 'hex'), sha256(label)]);
		const txid = sha256(`tx-${label}`).toString('hex');
		unspent.set(computeScriptHash(script), [
			{ txid, outputIndex: 0, valueSat: 50000, height }
		]);
		await f.watcher.watchFinalFundingOutput(
			sha256(`ch-${label}`),
			txid,
			0,
			3,
			script,
			50000
		);
		await sleep(50);
		return txid;
	};

	/** Never below a height already taken, and ending at `highest`. */
	const expectNeverBack = (
		label: string,
		heights: number[],
		highest: number
	): void => {
		for (let i = 1; i < heights.length; i++) {
			expect(
				heights[i],
				`${label} stepped back: ${heights.join(', ')}`
			).to.be.at.least(heights[i - 1]);
		}
		expect(heights[heights.length - 1], `${label} ends at the tip`).to.equal(
			highest
		);
	};

	it('pin: forwards each header whose wallet work settled before the next one arrived', async function () {
		const f = await setup();
		clear(f);
		const one = makeHead(walletTip(), 'seq-1');
		const two = makeHead(one, 'seq-2');
		await fire(one);
		await fire(two);
		await sleep(50);
		expect(f.blocks).to.deep.equal([one.height, two.height]);
		expect(f.managerHeights).to.deep.equal([one.height, two.height]);
		expect(f.watcher.getCurrentBlockHeight()).to.equal(two.height);
	});

	it('tells the manager a block builds on the last one only when its header names it, so a taller fork and a skipped block do not (#2319)', async function () {
		const f = await setup();
		clear(f);
		const one = makeHead(walletTip(), 'linked-1');
		const fork = makeHead(makeHead(parentOf(one), 'linked-fork'), 'linked-2');
		const skipped = makeHead(makeHead(fork, 'linked-3'), 'linked-4');
		const next = makeHead(skipped, 'linked-5');
		for (const head of [one, fork, skipped, next]) await fire(head);
		await sleep(50);
		expect(f.managerHeights).to.deep.equal([
			one.height,
			fork.height,
			skipped.height,
			next.height
		]);
		expect(f.managerLinked).to.deep.equal([true, false, false, true]);
	});

	it('two headers whose handlers finish in reverse order never step the tip back, and a 6-deep funding confirms at its sixth block', async function () {
		const f = await setup();
		const base = walletTip();
		// Six deep at base + 2.
		const txid = await addFunding(f, 'reorder', base.height - 3);
		expect(f.fundingEvents, 'four deep at arm time').to.deep.equal([]);
		clear(f);
		const slow = makeHead(base, 'reorder-1');
		const quick = makeHead(slow, 'reorder-2');
		writes.set(slow.hash, { ms: 60 });
		void fire(slow);
		void fire(quick);
		await sleep(HISTORY_MS + 300);
		expect(
			wallet.electrum.getBlockHeader().hash,
			'the wallet holds the later one'
		).to.equal(quick.hash);
		// The overtaken header is dropped, not delivered late.
		expect(f.blocks, 'persisted heights').to.deep.equal([quick.height]);
		expect(f.managerHeights).to.deep.equal([quick.height]);
		expectNeverBack('persisted height', f.blocks, quick.height);
		expectNeverBack('manager tip', f.managerHeights, quick.height);
		expect(f.watcher.getCurrentBlockHeight(), 'watcher tip').to.equal(
			quick.height
		);
		expect(managerTip(f), 'manager tip').to.equal(quick.height);
		expect(f.fundingEvents, 'confirmed at its sixth block').to.deep.equal([
			{ kind: 'confirmed', txid, tip: quick.height }
		]);
	});

	it('a same-height block that overtakes the one it replaces is the tip, and the replaced one is not delivered after it', async function () {
		const f = await setup();
		const base = walletTip();
		clear(f);
		const replaced = makeHead(base, 'same-a');
		const replacement = makeHead(base, 'same-b');
		writes.set(replaced.hash, { ms: 60 });
		void fire(replaced);
		void fire(replacement);
		await sleep(250);
		expect(wallet.electrum.getBlockHeader().hash).to.equal(replacement.hash);
		// Delivered once, for the replacement. The replaced block delivered
		// after it would count as a replaced tip, for a block the wallet no
		// longer holds.
		expect(f.blocks).to.deep.equal([replacement.height]);
		expect(f.managerHeights).to.deep.equal([replacement.height]);
		expect(f.watcher.getCurrentBlockHeight()).to.equal(replacement.height);
	});

	it('pin: a reorganisation to a lower height still reaches the watcher and moves the tip down', async function () {
		const f = await setup();
		const base = walletTip();
		const finalTxid = await addFinalFunding(f, 'reorg-final', base.height - 4);
		expect(f.fundingEvents.map((e): string => e.kind)).to.deep.equal([
			'confirmed'
		]);
		clear(f);
		// A block one below the tip, on the tip's grandparent: the tip and its
		// parent are orphaned.
		const lower = makeHead(parentOf(parentOf(base)), 'reorg-lower');
		expect(lower.height).to.equal(base.height - 1);
		await fire(lower);
		await sleep(100);
		expect(wallet.electrum.getBlockHeader().hash).to.equal(lower.hash);
		expect(f.blocks).to.deep.equal([lower.height]);
		expect(f.managerHeights).to.deep.equal([lower.height]);
		expect(f.watcher.getCurrentBlockHeight()).to.equal(lower.height);
		expect(managerTip(f)).to.equal(lower.height);
		// Handled as a replaced tip: the final funding's confirmation is
		// forgotten and read again at the new tip.
		expect(f.forgotten.count).to.equal(1);
		expect(f.fundingEvents[0]).to.deep.equal({
			kind: 'lost',
			txid: finalTxid,
			tip: lower.height
		});
	});

	it('a reorganisation that overtakes a slower header is the tip the watcher ends at', async function () {
		const f = await setup();
		const base = walletTip();
		clear(f);
		const slow = makeHead(base, 'overtaken-growth');
		// The tip replaced at its own height, below the slow header.
		const replacement = makeHead(parentOf(base), 'overtaking-reorg');
		writes.set(slow.hash, { ms: 60 });
		void fire(slow);
		void fire(replacement);
		await sleep(250);
		expect(wallet.electrum.getBlockHeader().hash).to.equal(replacement.hash);
		expect(f.blocks).to.deep.equal([replacement.height]);
		expect(f.watcher.getCurrentBlockHeight()).to.equal(replacement.height);
		expect(managerTip(f)).to.equal(replacement.height);
	});

	it('a reorganisation overtaken by the next block on it still reads as a replaced tip, and the watcher ends at that block', async function () {
		const f = await setup();
		const base = walletTip();
		const finalTxid = await addFinalFunding(
			f,
			'overtaken-reorg-final',
			base.height - 4
		);
		expect(f.fundingEvents.map((e): string => e.kind)).to.deep.equal([
			'confirmed'
		]);
		clear(f);
		// The tip replaced at its own height, and the next block on the
		// replacement landing while the replacement's wallet work (a
		// reconciliation and a full refresh) still runs.
		const replacement = makeHead(parentOf(base), 'overtaken-reorg');
		const next = makeHead(replacement, 'overtaken-reorg-next');
		writes.set(replacement.hash, { ms: 60 });
		void fire(replacement);
		void fire(next);
		await sleep(250);
		expect(wallet.electrum.getBlockHeader().hash).to.equal(next.hash);
		expect(f.forgotten.count, 'read as a replaced tip').to.equal(1);
		expect(f.fundingEvents[0]).to.deep.equal({
			kind: 'lost',
			txid: finalTxid,
			tip: base.height
		});
		expectNeverBack('persisted height', f.blocks, next.height);
		expect(f.blocks).to.deep.equal([base.height, next.height]);
		expect(f.watcher.getCurrentBlockHeight()).to.equal(next.height);
		expect(managerTip(f)).to.equal(next.height);
	});

	it('pin: a same-height replacement by a different block is still handled as a replaced tip', async function () {
		const f = await setup();
		const base = walletTip();
		const finalTxid = await addFinalFunding(
			f,
			'replace-final',
			base.height - 4
		);
		expect(f.fundingEvents.map((e): string => e.kind)).to.deep.equal([
			'confirmed'
		]);
		clear(f);
		const replacement = makeHead(parentOf(base), 'replace-same-height');
		await fire(replacement);
		await sleep(100);
		expect(wallet.electrum.getBlockHeader().hash).to.equal(replacement.hash);
		expect(f.blocks).to.deep.equal([base.height]);
		expect(f.managerHeights).to.deep.equal([base.height]);
		expect(f.forgotten.count).to.equal(1);
		expect(f.fundingEvents[0]).to.deep.equal({
			kind: 'lost',
			txid: finalTxid,
			tip: base.height
		});
	});

	it('a resubscribe, or a notification, that repeats the tip changes nothing, and a final funding keeps its confirmation', async function () {
		const f = await setup();
		const base = walletTip();
		const finalTxid = await addFinalFunding(f, 'repeat-final', base.height - 2);
		expect(f.fundingEvents).to.deep.equal([
			{ kind: 'confirmed', txid: finalTxid, tip: base.height }
		]);
		clear(f);
		// subscribeToHeaders answers with the current tip on every resubscribe.
		await f.backend.resubscribeAll();
		await sleep(100);
		expect(f.blocks, 'after the resubscribe').to.deep.equal([]);
		expect(f.managerHeights).to.deep.equal([]);
		expect(f.forgotten.count).to.equal(0);
		expect(f.fundingEvents, 'no funding:depth-lost').to.deep.equal([]);
		// The same block notified again.
		await fire(base);
		await sleep(100);
		expect(f.blocks, 'after the repeated notification').to.deep.equal([]);
		expect(f.managerHeights).to.deep.equal([]);
		expect(f.forgotten.count).to.equal(0);
		expect(f.fundingEvents).to.deep.equal([]);
		expect(f.watcher.getCurrentBlockHeight()).to.equal(base.height);
	});

	it('a resubscribe answered by a server one block behind does not step the tip back', async function () {
		const f = await setup();
		const base = walletTip();
		const finalTxid = await addFinalFunding(f, 'behind-final', base.height - 2);
		expect(f.fundingEvents.map((e): string => e.txid)).to.deep.equal([
			finalTxid
		]);
		clear(f);
		// The wallet keeps its tip (the parent, reported, is ignored), so the
		// watcher keeps it too.
		const parent = parentOf(base);
		nextAnswer = { height: parent.height, hex: parent.hex };
		await f.backend.resubscribeAll();
		await sleep(100);
		expect(nextAnswer, 'answered fresh').to.equal(null);
		expect(wallet.electrum.getBlockHeader().hash).to.equal(base.hash);
		expect(f.blocks).to.deep.equal([]);
		expect(f.watcher.getCurrentBlockHeight()).to.equal(base.height);
		expect(f.forgotten.count).to.equal(0);
		expect(f.fundingEvents).to.deep.equal([]);
		// The next block on the tip still arrives.
		const next = makeHead(base, 'behind-next');
		await fire(next);
		await sleep(50);
		expect(f.blocks).to.deep.equal([next.height]);
	});

	it('a reconnect answered by a different block at the tip height reads as a replaced tip (issue #2231)', async function () {
		const f = await setup();
		const base = walletTip();
		const finalTxid = await addFinalFunding(
			f,
			'reconnect-same-final',
			base.height - 4
		);
		clear(f);
		const replacement = makeHead(parentOf(base), 'reconnect-same');
		await reconnect(replacement);
		await sleep(100);
		expect(wallet.electrum.getBlockHeader().hash).to.equal(replacement.hash);
		// Once, with no next header and no resubscribe.
		expect(f.blocks).to.deep.equal([base.height]);
		expect(f.managerHeights).to.deep.equal([base.height]);
		expect(f.forgotten.count).to.equal(1);
		expect(f.fundingEvents[0]).to.deep.equal({
			kind: 'lost',
			txid: finalTxid,
			tip: base.height
		});
		// The same answer again is a repeat.
		clear(f);
		await reconnect(replacement);
		await f.backend.resubscribeAll();
		await sleep(100);
		expect(f.blocks).to.deep.equal([]);
		expect(f.forgotten.count).to.equal(0);
	});

	it('a reconnect answered by a block one below the tip, on another chain, reads as a replaced tip (issue #2231)', async function () {
		const f = await setup();
		// A parent and a grandparent to fork from, whatever ran before.
		await fire(makeHead(walletTip(), 'reconnect-lower-1'));
		await fire(makeHead(walletTip(), 'reconnect-lower-2'));
		const base = walletTip();
		const finalTxid = await addFinalFunding(
			f,
			'reconnect-lower-final',
			base.height - 4
		);
		clear(f);
		const lower = makeHead(parentOf(parentOf(base)), 'reconnect-lower');
		expect(lower.height).to.equal(base.height - 1);
		await reconnect(lower);
		await sleep(100);
		expect(wallet.electrum.getBlockHeader().hash).to.equal(lower.hash);
		expect(f.blocks).to.deep.equal([lower.height]);
		expect(f.managerHeights).to.deep.equal([lower.height]);
		expect(f.watcher.getCurrentBlockHeight()).to.equal(lower.height);
		expect(managerTip(f)).to.equal(lower.height);
		expect(f.forgotten.count).to.equal(1);
		expect(f.fundingEvents[0]).to.deep.equal({
			kind: 'lost',
			txid: finalTxid,
			tip: lower.height
		});
	});

	it('a rollback in a reconnect answer, overtaken by the next block on it, still reads as a replaced tip', async function () {
		const f = await setup();
		const base = walletTip();
		await addFinalFunding(f, 'reconnect-overtaken-final', base.height - 4);
		clear(f);
		// The next block lands while the answer is still being written, so the
		// answer itself is never replayed.
		const replacement = makeHead(parentOf(base), 'reconnect-overtaken');
		const next = makeHead(replacement, 'reconnect-overtaken-next');
		writes.set(replacement.hash, { ms: 60 });
		const restored = reconnect(replacement);
		await sleep(20);
		expect(wallet.electrum.getBlockHeader().hash).to.equal(replacement.hash);
		void fire(next);
		await restored;
		await sleep(100);
		expect(wallet.electrum.getBlockHeader().hash).to.equal(next.hash);
		expect(f.blocks).to.deep.equal([base.height, next.height]);
		expect(f.forgotten.count, 'read as a replaced tip').to.equal(1);
		expect(f.watcher.getCurrentBlockHeight()).to.equal(next.height);
		expect(managerTip(f)).to.equal(next.height);
	});

	for (const answerMs of [0, 30]) {
		it(`a rollback in a reconnect answer still reads as a replaced tip when the next block came in the same socket read${
			answerMs ? ' and was handed on first' : ''
		}`, async function () {
			const f = await setup();
			const label = `reconnect-same-read-${answerMs}`;
			// A parent to fork from, whatever ran before.
			await fire(makeHead(walletTip(), `${label}-base`));
			const base = walletTip();
			const finalTxid = await addFinalFunding(
				f,
				`${label}-final`,
				base.height - 4
			);
			clear(f);
			const replacement = makeHead(parentOf(base), label);
			const next = makeHead(replacement, `${label}-next`);
			sameRead = { head: next, answerMs };
			await reconnect(replacement);
			await sleep(100);
			expect(wallet.electrum.getBlockHeader().hash).to.equal(next.hash);
			expect(f.blocks).to.deep.equal([
				...(answerMs ? [next.height] : []),
				base.height,
				next.height
			]);
			expect(f.forgotten.count, 'read as a replaced tip').to.equal(1);
			expect(f.fundingEvents[0]).to.deep.equal({
				kind: 'lost',
				txid: finalTxid,
				tip: base.height
			});
			expect(f.watcher.getCurrentBlockHeight()).to.equal(next.height);
			expect(managerTip(f)).to.equal(next.height);
		});
	}

	it('a rollback in a reconnect answer reaches a watcher one block behind the wallet, when the next block came in the same socket read', async function () {
		const f = await setup();
		// A parent to fork from, whatever ran before.
		await fire(makeHead(walletTip(), 'reconnect-trailing-base'));
		const base = walletTip();
		const finalTxid = await addFinalFunding(
			f,
			'reconnect-trailing-final',
			base.height - 4
		);
		clear(f);
		// The wallet holds this block, but its write is still running, so the
		// watcher has not been handed it.
		const late = makeHead(base, 'reconnect-trailing-late');
		writes.set(late.hash, { ms: 60 });
		void fire(late);
		const replacement = makeHead(parentOf(base), 'reconnect-trailing');
		const next = makeHead(replacement, 'reconnect-trailing-next');
		expect(next.height).to.equal(late.height);
		sameRead = { head: next, answerMs: 0 };
		await reconnect(replacement);
		await sleep(100);
		expect(wallet.electrum.getBlockHeader().hash).to.equal(next.hash);
		expect(f.blocks).to.deep.equal([base.height, next.height]);
		expect(f.forgotten.count, 'read as a replaced tip').to.equal(1);
		expect(f.fundingEvents[0]).to.deep.equal({
			kind: 'lost',
			txid: finalTxid,
			tip: base.height
		});
		expect(f.watcher.getCurrentBlockHeight()).to.equal(next.height);
		expect(managerTip(f)).to.equal(next.height);
	});

	for (const behind of [1, 2]) {
		it(`a rollback in a reconnect answer, above a watcher ${behind} behind the wallet, reads as a replaced tip when the watcher's block is gone too`, async function () {
			const f = await setup();
			const label = `reconnect-above-${behind}`;
			// A parent to fork from, whatever ran before.
			await fire(makeHead(walletTip(), `${label}-base`));
			const base = walletTip();
			const finalTxid = await addFinalFunding(
				f,
				`${label}-final`,
				base.height - 4
			);
			clear(f);
			// The wallet holds these blocks, but their writes are still running,
			// so the watcher stays at `base`. The fork replaces that one as well.
			let late = base;
			let replacement = makeHead(parentOf(base), `${label}-fork`);
			for (let i = 1; i <= behind; i++) {
				late = makeHead(late, `${label}-late-${i}`);
				writes.set(late.hash, { ms: 60 });
				void fire(late);
				replacement = makeHead(replacement, `${label}-fork-${i}`);
			}
			expect(wallet.electrum.getBlockHeader().hash).to.equal(late.hash);
			expect(replacement.height).to.equal(late.height);
			await reconnect(replacement);
			await sleep(100);
			expect(wallet.electrum.getBlockHeader().hash).to.equal(replacement.hash);
			expect(f.blocks).to.deep.equal([base.height, replacement.height]);
			expect(f.forgotten.count, 'read as a replaced tip').to.equal(1);
			expect(f.fundingEvents[0]).to.deep.equal({
				kind: 'lost',
				txid: finalTxid,
				tip: base.height
			});
			expect(f.watcher.getCurrentBlockHeight()).to.equal(replacement.height);
			expect(managerTip(f)).to.equal(replacement.height);
		});
	}

	it('a rollback in a reconnect answer that is built on the block a trailing watcher holds is growth to it', async function () {
		const f = await setup();
		const base = walletTip();
		await addFinalFunding(f, 'reconnect-kept-final', base.height - 4);
		clear(f);
		const late = makeHead(base, 'reconnect-kept-late');
		writes.set(late.hash, { ms: 60 });
		void fire(late);
		const replacement = makeHead(base, 'reconnect-kept');
		await reconnect(replacement);
		await sleep(100);
		expect(wallet.electrum.getBlockHeader().hash).to.equal(replacement.hash);
		expect(f.blocks).to.deep.equal([replacement.height]);
		expect(f.forgotten.count).to.equal(0);
	});

	for (const work of ['reconciliation', 'refresh'] as const) {
		for (const overtaken of [false, true]) {
			it(`a rollback in a reconnect answer${
				overtaken ? ', overtaken in the same socket read,' : ''
			} reaches the watcher while the wallet's ${work} is still running`, async function () {
				const f = await setup();
				const label = `reconnect-held-${work}-${overtaken}`;
				// A parent to fork from, whatever ran before.
				await fire(makeHead(walletTip(), `${label}-base`));
				const base = walletTip();
				const finalTxid = await addFinalFunding(
					f,
					`${label}-final`,
					base.height - 4
				);
				clear(f);
				let release = (): void => {};
				held[work] = new Promise((resolve): void => {
					release = resolve;
				});
				const replacement = makeHead(parentOf(base), label);
				// Not built on the tip, so this block owes the same wallet work.
				const next = makeHead(replacement, `${label}-next`);
				if (overtaken) sameRead = { head: next, answerMs: 0 };
				const heights = [base.height, ...(overtaken ? [next.height] : [])];
				const restored = reconnect(replacement);
				try {
					await sleep(100);
					expect(f.blocks, `before the ${work} ends`).to.deep.equal(heights);
					expect(managerTip(f)).to.equal(heights[heights.length - 1]);
					expect(f.forgotten.count, 'read as a replaced tip').to.equal(1);
					expect(f.fundingEvents[0]).to.deep.equal({
						kind: 'lost',
						txid: finalTxid,
						tip: base.height
					});
				} finally {
					delete held[work];
					release();
				}
				await restored;
				await sleep(100);
				expect(f.blocks, 'and only once').to.deep.equal(heights);
			});
		}
	}

	it('a reconnect answer that repeats the tip, or is its parent, adds nothing to the next block from the same socket read', async function () {
		const f = await setup();
		for (const answerOf of [(h: IHead): IHead => h, parentOf]) {
			const base = walletTip();
			clear(f);
			const next = makeHead(base, 'same-read-growth');
			sameRead = { head: next, answerMs: 0 };
			await reconnect(answerOf(base));
			await sleep(100);
			expect(wallet.electrum.getBlockHeader().hash).to.equal(next.hash);
			expect(f.blocks).to.deep.equal([next.height]);
		}
	});

	it('a header whose wallet work throws is still delivered while it is the tip, and dropped once overtaken', async function () {
		const f = await setup();
		clear(f);
		// The header write fails after the in-memory header was replaced.
		const writeFails = makeHead(walletTip(), 'throw-write');
		writes.set(writeFails.hash, { ms: 0, fail: true });
		await fire(writeFails);
		await sleep(50);
		expect(f.blocks, 'a failed header write').to.deep.equal([
			writeFails.height
		]);
		// The transaction check after the write fails.
		const checkFails = makeHead(writeFails, 'throw-check');
		failChecks = 1;
		await fire(checkFails);
		await sleep(50);
		expect(failChecks, 'the check ran and threw').to.equal(0);
		expect(f.blocks, 'a failed transaction check').to.deep.equal([
			writeFails.height,
			checkFails.height
		]);
		// Still subject to the tip rule: an overtaken header that throws is
		// dropped.
		const slow = makeHead(checkFails, 'throw-overtaken');
		const quick = makeHead(slow, 'throw-overtaking');
		writes.set(slow.hash, { ms: 60, fail: true });
		void fire(slow);
		void fire(quick);
		await sleep(250);
		expect(f.blocks).to.deep.equal([
			writeFails.height,
			checkFails.height,
			quick.height
		]);
		expect(f.watcher.getCurrentBlockHeight()).to.equal(quick.height);
	});

	it('pin: after a height handed on through notifyNewBlock, the tip repeated is handed on again', async function () {
		const f = await setup();
		const tip = walletTip();
		clear(f);
		// An outside caller of the public entry hands on a height alone.
		f.backend.notifyNewBlock(tip.height - 1);
		expect(f.watcher.getCurrentBlockHeight()).to.equal(tip.height - 1);
		// The resubscribe answers with the tip, the block this callback was
		// handed last before that height: the watcher is no longer at it.
		await f.backend.resubscribeAll();
		await sleep(50);
		expect(f.blocks).to.deep.equal([tip.height - 1, tip.height]);
		expect(f.watcher.getCurrentBlockHeight()).to.equal(tip.height);
	});

	it('pin: a watcher started on the same backend after another stopped still gets the tip', async function () {
		const f = await setup();
		const tip = walletTip();
		f.watcher.stop();
		const second = new ChainWatcher({
			backend: f.backend,
			channelManager: f.channelManager,
			missingDebounceMs: 0
		});
		extraWatchers.push(second);
		const blocks: number[] = [];
		second.on('block', (h: number): void => {
			blocks.push(h);
		});
		await second.start();
		expect(second.getCurrentBlockHeight()).to.equal(tip.height);
		expect(blocks).to.deep.equal([tip.height]);
	});

	it('a resubscribe that repeats the tip keeps a released conversion candidate confirmed and its observation fresh', async function () {
		const f = await setup();
		const base = walletTip();
		// A released conversion candidate (#2151): a final funding watch whose
		// channel holds a conversion lock for it. The lock's observation runs
		// apart from the watch and reads its freshness when it settles.
		const observations: Array<{ tip: number | undefined; fresh?: boolean }> =
			[];
		let candidate = '';
		f.channelManager.hasConversionLock = (_id: string, txid: string): boolean =>
			txid === candidate;
		f.channelManager.observeConversionFunding = async (
			_id: string,
			_txid: string,
			_height: number | undefined,
			_prove: unknown,
			fresh: () => boolean,
			tip?: number
		): Promise<void> => {
			const seen: { tip: number | undefined; fresh?: boolean } = { tip };
			observations.push(seen);
			await sleep(150);
			seen.fresh = fresh();
		};
		candidate = sha256('tx-conversion-final').toString('hex');
		const txid = await addFinalFunding(f, 'conversion-final', base.height - 2);
		expect(txid).to.equal(candidate);
		expect(f.fundingEvents).to.deep.equal([
			{ kind: 'confirmed', txid, tip: base.height }
		]);
		expect(observations).to.have.length(1);
		clear(f);
		// The repeat lands while the lock's observation is still reading.
		await f.backend.resubscribeAll();
		await sleep(250);
		expect(f.blocks).to.deep.equal([]);
		expect(f.forgotten.count).to.equal(0);
		expect(f.fundingEvents, 'no funding:depth-lost').to.deep.equal([]);
		expect(observations, 'observed once, and still fresh').to.deep.equal([
			{ tip: base.height, fresh: true }
		]);
	});

	// Last: it stops the wallet's Electrum instance.
	it('pin: a header still in flight when the instance stops is not delivered', async function () {
		const f = await setup();
		const tip = walletTip();
		clear(f);
		const late = makeHead(tip, 'stopped');
		writes.set(late.hash, { ms: 60 });
		const handled = fire(late);
		// disconnect() marks the instance stopped before its first await, so
		// the header write is still in flight.
		const stopped = wallet.electrum.disconnect().catch((): void => {});
		await handled;
		await stopped;
		expect(wallet.electrum.getBlockHeader().hash).to.equal(late.hash);
		expect(f.blocks).to.deep.equal([]);
		expect(f.watcher.getCurrentBlockHeight()).to.equal(tip.height);
	});
});
