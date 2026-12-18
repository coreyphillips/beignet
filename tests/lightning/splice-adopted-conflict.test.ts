/**
 * An adopted zero-conf splice that a confirmed competing spend made
 * impossible to mine (issue #2248, part b1).
 *
 * A zero-conf channel adopts a splice at tx_signatures: its output becomes
 * the funding and the splice is kept for rebroadcast (issue #756). Should a
 * competing spend of one of its inputs then confirm, the splice can never be
 * mined, and the node used to rebroadcast it forever. The node now watches
 * every input of an adopted splice but the shared one (its own wallet coins
 * included), reads them as soon as the entry is armed, and at
 * SPLICE_CONFLICT_DEPTH records the conflict on the entry: the channel is
 * held, the retries stop, the hold is reported, listed and counted apart,
 * and only the chain showing the splice lifts it. The refusals the hold
 * brings (2248b2) and the exit on the earlier funding (2248c) come later.
 *
 * The channels run option_static_remotekey, option_anchors_zero_fee_htlc_tx
 * and option_zeroconf. Most cases graft the splice at its point of no return
 * on a real node and let the record drive the adoption, as the #756 node
 * fixture does, with a coin input beside the shared one.
 */

import { expect } from 'chai';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import * as bitcoin from 'bitcoinjs-lib';
import * as ecc from '@bitcoinerlab/secp256k1';
import {
	ChainWatcher,
	IChainBackend,
	SPLICE_CONFLICT_DEPTH,
	SpliceInputRead,
	computeScriptHash
} from '../../src/lightning/chain/chain-watcher';
import { Channel } from '../../src/lightning/channel/channel';
import { ChannelManager } from '../../src/lightning/channel/channel-manager';
import {
	createOpenerState,
	ISpliceInFlight
} from '../../src/lightning/channel/channel-state';
import {
	ChannelState,
	DEFAULT_CHANNEL_CONFIG
} from '../../src/lightning/channel/types';
import { Feature, FeatureFlags } from '../../src/lightning/features/flags';
import {
	deserializeChannelState,
	serializeChannelState
} from '../../src/lightning/storage/serialization';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { LightningNode } from '../../src/lightning/node/lightning-node';
import type {
	ILightningError,
	INodeConfig,
	IStructuredLog
} from '../../src/lightning/node/types';
import { MessageType } from '../../src/lightning/message/types';
import { IChannelBasepoints } from '../../src/lightning/keys/derivation';
import { getPublicKey } from '../../src/lightning/crypto/ecdh';
import { Network } from '../../src/lightning/invoice/types';
import { BeignetNode } from '../../src/cli/beignet-node';
import { writableState } from './helpers/writable-state';
import { COMMIT_ALL } from './helpers/channel-persistence';

bitcoin.initEccLib(ecc);

const tick = (ms = 40): Promise<void> => new Promise((r) => setTimeout(r, ms));
const display = (b: Buffer): string => Buffer.from(b).reverse().toString('hex');

// ─────────────── Fixtures ───────────────

function makeSeed(id: number): Buffer {
	return crypto
		.createHash('sha256')
		.update(Buffer.from(`splice-adopted-conflict-${id}`))
		.digest();
}

function makeBasepoints(seed: Buffer): IChannelBasepoints {
	const k: Buffer[] = [];
	for (let i = 0; i < 6; i++) {
		k.push(
			getPublicKey(
				crypto
					.createHash('sha256')
					.update(seed)
					.update(Buffer.from([i]))
					.digest()
			)
		);
	}
	return {
		fundingPubkey: k[0],
		revocationBasepoint: k[1],
		paymentBasepoint: k[2],
		delayedPaymentBasepoint: k[3],
		htlcBasepoint: k[4],
		firstPerCommitmentPoint: k[5]
	};
}

function makeNodeConfig(seedId: number): INodeConfig {
	const seed = makeSeed(seedId);
	return {
		nodePrivateKey: crypto
			.createHash('sha256')
			.update(seed)
			.update(Buffer.from('node-identity'))
			.digest(),
		network: Network.REGTEST,
		channelConfig: { ...DEFAULT_CHANNEL_CONFIG },
		channelBasepoints: makeBasepoints(seed),
		perCommitmentSeed: makeSeed(seedId + 100),
		fundingPrivkey: crypto
			.createHash('sha256')
			.update(seed)
			.update(Buffer.from([0]))
			.digest()
	};
}

/** option_static_remotekey, option_anchors_zero_fee_htlc_tx, option_zeroconf. */
function anchorsZeroConf(base: Buffer | null): Buffer {
	const flags = base ? FeatureFlags.fromBuffer(base) : new FeatureFlags();
	flags.setOptional(Feature.ZERO_CONF);
	flags.setOptional(Feature.ANCHOR_ZERO_FEE_HTLC);
	flags.setOptional(Feature.STATIC_REMOTE_KEY);
	return flags.toBuffer();
}

/** A P2WPKH coin. */
function makeCoin(valueSats = 50_000): {
	tx: bitcoin.Transaction;
	script: Buffer;
} {
	const script = bitcoin.payments.p2wpkh({
		pubkey: getPublicKey(crypto.randomBytes(32)),
		network: bitcoin.networks.regtest
	}).output!;
	const tx = new bitcoin.Transaction();
	tx.version = 2;
	tx.addInput(crypto.randomBytes(32), 0);
	tx.addOutput(script, valueSats);
	return { tx, script };
}

/** A transaction spending the given outpoint (display txid) to a fresh key. */
function spendOf(prevTxidDisplay: string, vout: number): bitcoin.Transaction {
	const tx = new bitcoin.Transaction();
	tx.version = 2;
	tx.addInput(Buffer.from(prevTxidDisplay, 'hex').reverse(), vout);
	tx.addOutput(
		bitcoin.payments.p2wpkh({
			pubkey: getPublicKey(crypto.randomBytes(32)),
			network: bitcoin.networks.regtest
		}).output!,
		9_000
	);
	tx.ins[0].witness = [Buffer.alloc(72, 1), Buffer.alloc(33, 2)];
	return tx;
}

const P2WSH_OUT = bitcoin.payments.p2wsh({
	redeem: { output: bitcoin.script.compile([bitcoin.opcodes.OP_TRUE]) }
}).output!;

/**
 * A signed-looking splice: input 0 spends the earlier funding (shared),
 * input 1 the coin, and any `extra` outpoints after; output 0 the new
 * funding.
 */
function spliceTxFor(
	fundingTxid: Buffer,
	fundingIndex: number,
	coin: bitcoin.Transaction,
	extra: Array<{ txid: Buffer; vout: number }> = []
): bitcoin.Transaction {
	const tx = new bitcoin.Transaction();
	tx.version = 2;
	tx.addInput(Buffer.from(fundingTxid), fundingIndex);
	tx.addInput(Buffer.from(coin.getHash()), 0);
	for (const e of extra) tx.addInput(Buffer.from(e.txid), e.vout);
	tx.addOutput(P2WSH_OUT, 1_040_000);
	tx.ins[0].witness = [
		Buffer.alloc(72, 1),
		Buffer.alloc(72, 2),
		Buffer.alloc(71, 3)
	];
	for (let i = 1; i < tx.ins.length; i++) {
		tx.ins[i].witness = [Buffer.alloc(72, 4), Buffer.alloc(33, 5)];
	}
	return tx;
}

function inflightFor(
	spliceTx: bitcoin.Transaction,
	coinScript: Buffer,
	ownInput: boolean
): ISpliceInFlight {
	return {
		spliceTxid: Buffer.from(spliceTx.getHash()),
		newFundingOutputIndex: 0,
		newFundingSatoshis: 1_040_000n,
		spliceTxHex: spliceTx.toHex(),
		fullySigned: true,
		isInitiator: true,
		// A splice-in of the coin's 40,000 sat, no fee from the channel.
		localRelativeSatoshis: 40_000n,
		remoteRelativeSatoshis: 0n,
		remoteFundingPubkey: makeBasepoints(Buffer.alloc(32, 9)).fundingPubkey,
		ourSharedInputSig: Buffer.alloc(64),
		ourWalletWitnesses: ownInput ? [[]] : [],
		ourWalletInputIndices: ownInput ? [1] : [],
		inputPrevouts: [
			{ script: Buffer.alloc(34, 0xaa), valueSats: 1_000_000n },
			{ script: coinScript, valueSats: 50_000n }
		],
		remoteCommitmentSig: crypto.randomBytes(64),
		sentTxSignatures: true,
		receivedTxSignatures: true,
		localSpliceLocked: false,
		remoteSpliceLocked: false,
		confirmed: false
	};
}

const completeSplice = (channel: Channel): void =>
	(channel as unknown as { completeSplice: () => void }).completeSplice();

/** A chain backend whose tip, history, transactions and refusals a test sets. */
class ChainBackend implements IChainBackend {
	private headerCbs: Array<(height: number) => void> = [];
	private history = new Map<string, Array<{ txid: string; height: number }>>();
	private txs = new Map<string, Buffer>();
	/** Every broadcast attempt, accepted or not, as hex. */
	attempts: string[] = [];
	/** A refusal reason, or null to accept. */
	refuse: string | null = null;
	/** History reads throw while set (a transport failure). */
	failHistory = false;
	/** Script hashes read, in order, with a shared sequence log. */
	reads: string[] = [];
	constructor(
		public tip = 0,
		private readonly sequence?: string[]
	) {}
	setHistory(sh: string, h: Array<{ txid: string; height: number }>): void {
		this.history.set(sh, h);
	}
	setTx(...txs: bitcoin.Transaction[]): void {
		for (const tx of txs) this.txs.set(tx.getId(), tx.toBuffer());
	}
	block(height: number): void {
		this.tip = height;
		for (const cb of [...this.headerCbs]) cb(height);
	}
	async subscribeToHeaders(cb: (height: number) => void): Promise<void> {
		this.headerCbs.push(cb);
		// An Electrum server answers the subscription with its tip.
		if (this.tip > 0) cb(this.tip);
	}
	async subscribeToScriptHash(): Promise<void> {}
	async getScriptHashHistory(
		sh: string
	): Promise<Array<{ txid: string; height: number }>> {
		if (this.failHistory) throw new Error('connection reset');
		this.reads.push(sh);
		this.sequence?.push(`history:${sh}`);
		return this.history.get(sh) ?? [];
	}
	async getTransaction(txid: string): Promise<Buffer> {
		const t = this.txs.get(txid);
		if (!t) throw new Error(`no tx ${txid}`);
		return t;
	}
	async broadcastTransaction(hex: string): Promise<string> {
		this.attempts.push(hex);
		if (this.refuse) throw new Error(this.refuse);
		return bitcoin.Transaction.fromHex(hex).getId();
	}
}

/**
 * A re-ask is spaced by LightningNode.REAUTH_RETRY_MS; the test stands in
 * for the clock by forgetting the last attempt.
 */
function elapse(node: LightningNode): void {
	(
		node as unknown as { reauthAttempts: Map<string, number> }
	).reauthAttempts.clear();
}

function watcherQueue(node: LightningNode): {
	queued: string[];
	voided: Set<string>;
} {
	const w = node.getChainWatcher() as unknown as {
		failedBroadcasts: Array<{ txidHex: string }>;
		voidBroadcasts: Set<string>;
	};
	return {
		queued: w.failedBroadcasts.map((f) => f.txidHex),
		voided: w.voidBroadcasts
	};
}

interface IObserved {
	errors: ILightningError[];
	conflicted: Array<Record<string, unknown>>;
	cleared: Array<Record<string, unknown>>;
	logs: IStructuredLog[];
	outbound: number[];
}

function observe(node: LightningNode): IObserved {
	const seen: IObserved = {
		errors: [],
		conflicted: [],
		cleared: [],
		logs: [],
		outbound: []
	};
	node.on('node:error', (e) => seen.errors.push(e));
	node.on(
		'splice:funding-conflicted' as never,
		((e: Record<string, unknown>) => seen.conflicted.push(e)) as never
	);
	node.on(
		'splice:funding-conflict-cleared' as never,
		((e: Record<string, unknown>) => seen.cleared.push(e)) as never
	);
	node.on('log', (entry: IStructuredLog) => seen.logs.push(entry));
	return seen;
}

/** Route one direction of the loopback wire. */
function route(
	from: LightningNode,
	to: LightningNode,
	sent?: number[],
	sequence?: string[]
): void {
	from.on(
		'message:outbound',
		(pubkey: string, type: number, payload: Buffer) => {
			if (pubkey !== to.getNodeId()) return;
			sent?.push(type);
			if (type === MessageType.CHANNEL_REESTABLISH) {
				sequence?.push('reestablish');
			}
			to.handlePeerMessage(from.getNodeId(), type, payload);
		}
	);
}

interface IFixture {
	alice: LightningNode;
	bob: LightningNode;
	backend: ChainBackend;
	channelId: Buffer;
	/** The earlier funding, internal byte order. */
	f0Txid: Buffer;
	coin: bitcoin.Transaction;
	coinScriptHash: string;
	splice: bitcoin.Transaction;
	spliceTxid: string;
	conflict: bitcoin.Transaction;
	seen: IObserved;
	channel: () => Channel;
	spliceAttempts: () => number;
	destroy: () => void;
}

interface IAdoptOptions {
	/** The node's tip when it starts (0: no header yet). */
	tip?: number;
	/** The coin is this node's own wallet input (the issue's case). */
	ownInput?: boolean;
	/** Record the pre-splice leg naming the splice (issue #479). */
	leg?: boolean;
	/** A second wallet coin spending another output of the earlier funding. */
	siblingInput?: boolean;
	/** The coin's script history, set before the adoption. */
	history?: (f: {
		coin: bitcoin.Transaction;
		splice: bitcoin.Transaction;
		conflict: bitcoin.Transaction;
	}) => Array<{ txid: string; height: number }>;
	storage?: SqliteStorage;
	/** Hold the adoption's splice:complete back for the test to emit. */
	noComplete?: boolean;
	/** Run before splice:complete, after the adoption. */
	beforeComplete?: (f: IFixture) => void;
	/** The backend does not give the coin's own (parent) transaction. */
	withholdParent?: boolean;
}

/** A zero-conf channel that adopted a splice carrying a coin input. */
async function adopt(
	seedBase: number,
	o: IAdoptOptions = {}
): Promise<IFixture> {
	const backend = new ChainBackend(o.tip ?? 200);
	const configA = makeNodeConfig(seedBase);
	configA.chainBackend = backend;
	if (o.storage) configA.storage = o.storage;
	const alice = new LightningNode(configA);
	const bob = new LightningNode(makeNodeConfig(seedBase + 1));
	bob.on('node:error', () => {});
	const seen = observe(alice);
	route(alice, bob, seen.outbound);
	route(bob, alice);
	const opened = alice.openChannel(bob.getNodeId(), 1_000_000n);
	const channelId = alice.createFunding(
		opened,
		crypto.randomBytes(32),
		0,
		crypto.randomBytes(64)
	)!;
	alice.handleFundingConfirmed(channelId);
	bob.handleFundingConfirmed(channelId);
	await tick(60);
	const ch = alice.getChannelManager().getChannel(channelId)!;
	const raw = writableState(ch);
	raw.channelType = anchorsZeroConf(raw.channelType);
	const f0Txid = Buffer.from(raw.fundingTxid!);
	const { tx: coin, script: coinScript } = makeCoin();
	const splice = spliceTxFor(
		f0Txid,
		raw.fundingOutputIndex,
		coin,
		o.siblingInput ? [{ txid: f0Txid, vout: 1 }] : []
	);
	const conflict = spendOf(coin.getId(), 0);
	backend.setTx(splice, conflict);
	if (!o.withholdParent) backend.setTx(coin);
	const coinScriptHash = computeScriptHash(coinScript);
	if (o.history) {
		backend.setHistory(coinScriptHash, o.history({ coin, splice, conflict }));
	}
	raw.spliceInFlight = inflightFor(splice, coinScript, o.ownInput !== false);
	if (o.leg) {
		raw.preSpliceSpendWatches = [
			{
				txid: display(f0Txid),
				outputIndex: raw.fundingOutputIndex,
				script: `0020${'ab'.repeat(32)}`,
				spliceTxid: splice.getId()
			}
		];
	}
	completeSplice(ch);
	expect(ch.getFullState().unconfirmedSpliceTxs).to.have.length(1);
	const fx: IFixture = {
		alice,
		bob,
		backend,
		channelId,
		f0Txid,
		coin,
		coinScriptHash,
		splice,
		spliceTxid: splice.getId(),
		conflict,
		seen,
		channel: () => alice.getChannelManager().getChannel(channelId)!,
		spliceAttempts: () =>
			backend.attempts.filter((h) => h === splice.toHex()).length,
		destroy: (): void => {
			alice.destroy();
			bob.destroy();
		}
	};
	o.beforeComplete?.(fx);
	if (!o.noComplete) {
		alice.getChannelManager().emit('splice:complete', channelId);
		await tick(60);
	}
	return fx;
}

/** The coin's history with the conflict confirmed at `height`. */
const conflictAt =
	(height: number) =>
	(f: {
		coin: bitcoin.Transaction;
		splice: bitcoin.Transaction;
		conflict: bitcoin.Transaction;
	}): Array<{ txid: string; height: number }> => [
		{ txid: f.coin.getId(), height: 100 },
		{ txid: f.splice.getId(), height: 0 },
		{ txid: f.conflict.getId(), height }
	];

function codes(seen: IObserved, code: string): ILightningError[] {
	return seen.errors.filter((e) => e.code === code);
}

function entryOf(
	fx: IFixture
): NonNullable<
	ReturnType<Channel['getFullState']>['unconfirmedSpliceTxs']
>[number] {
	return fx.channel().getFullState().unconfirmedSpliceTxs![0];
}

/** The entry's kept signatures deleted, as on a row adopted before them. */
function forgetKept(fx: IFixture): void {
	const kept = writableState(fx.channel()).unconfirmedSpliceTxs![0].previous!;
	delete kept.remoteCommitmentSignature;
	delete kept.remoteHtlcSignatures;
}

async function blocks(fx: IFixture, ...heights: number[]): Promise<void> {
	for (const h of heights) {
		elapse(fx.alice);
		fx.backend.block(h);
		await tick(40);
	}
}

// ─────────────── d1 to d7, d9: on the node ───────────────

describe('An adopted zero-conf splice that can never confirm (issue #2248, b1)', function () {
	this.timeout(20_000);

	it('d1 the issue case: read at arming, recorded, reported once, no rebroadcast, the watcher queue voided', async () => {
		// Tip 200, the conflict mined at 195: six deep before the adoption.
		const fx = await adopt(2248_001, {
			history: conflictAt(195),
			noComplete: true
		});
		// A first broadcast the backend refused sits in the watcher's queue.
		fx.backend.refuse = 'bad-txns-inputs-missingorspent';
		fx.alice.getChannelManager().emit('broadcast:tx', fx.splice.toBuffer());
		await tick(40);
		expect(watcherQueue(fx.alice).queued).to.include(fx.spliceTxid);

		// The adoption arms the watches and reads them at once: no block has
		// come since, and none is delivered before these checks.
		const tipBefore = fx.backend.tip;
		fx.alice.getChannelManager().emit('splice:complete', fx.channelId);
		await tick(80);
		expect(fx.backend.tip).to.equal(tipBefore);
		const held = fx.channel().fundingConflict();
		expect(held, 'recorded at arming').to.not.equal(null);
		expect(held!.index).to.equal(0);
		expect(display(held!.spliceTxid)).to.equal(fx.spliceTxid);
		expect(held!.conflict).to.include({
			txid: fx.conflict.getId(),
			inputIndex: 1,
			height: 195
		});
		const reported = codes(fx.seen, 'SPLICE_FUNDING_CONFLICT');
		expect(reported).to.have.length(1);
		expect(reported[0].channelId!.equals(fx.channelId)).to.equal(true);
		expect(reported[0].message).to.equal(
			`splice ${
				fx.spliceTxid
			} was adopted but can never confirm: input 1 was spent by ${fx.conflict.getId()} at height 195. ` +
				'The node no longer rebroadcasts it and the channel signs no new commitments until the chain shows the splice. ' +
				// The adoption kept the earlier commitment and nothing moved
				// since: the exit is open (part c), and the sentence says so.
				`Our commitment on the earlier funding ${display(
					fx.f0Txid
				)} is safe for this node to publish: a force close of this channel, the operator's or an automatic one, publishes it there, and the HTLCs on it are claimed on chain.`
		);
		expect(fx.seen.conflicted).to.have.length(1);
		expect(fx.seen.conflicted[0]).to.include({
			spliceTxid: fx.spliceTxid,
			conflictTxid: fx.conflict.getId(),
			inputIndex: 1,
			height: 195,
			previousFundingTxid: display(fx.f0Txid)
		});
		expect(
			fx.seen.logs.filter((l) => l.action === 'adopted_conflict')
		).to.have.length(1);
		// The watcher stops retrying it.
		const queue = watcherQueue(fx.alice);
		expect(queue.queued).to.not.include(fx.spliceTxid);
		expect(queue.voided.has(fx.spliceTxid)).to.equal(true);

		// Nothing goes out on the next two blocks, nothing is re-reported,
		// and the unchanged record is not written again.
		const before = fx.spliceAttempts();
		const node = fx.alice as unknown as {
			persistChannel(id: Buffer): unknown;
		};
		const persist = node.persistChannel.bind(node);
		let writes = 0;
		node.persistChannel = (id: Buffer): unknown => {
			if (id.equals(fx.channelId)) writes++;
			return persist(id);
		};
		await blocks(fx, 201, 202);
		expect(writes).to.equal(0);
		expect(fx.spliceAttempts()).to.equal(before);
		expect(codes(fx.seen, 'SPLICE_FUNDING_CONFLICT')).to.have.length(1);
		expect(fx.seen.conflicted).to.have.length(1);
		// Nothing is rolled back.
		const state = fx.channel().getFullState();
		expect(display(state.fundingTxid!)).to.equal(fx.spliceTxid);
		expect(state.unconfirmedSpliceTxs).to.have.length(1);
		expect(state.unconfirmedSpliceTxs![0].previous).to.not.equal(undefined);
		fx.destroy();
	});

	it('d1 the funding watch the adoption asks for arms and reads the entries too', async () => {
		const fx = await adopt(2248_002, {
			history: conflictAt(195),
			noComplete: true
		});
		expect(
			fx.alice.getChainWatcher()!.spliceInputWatchesFor(fx.channelId)
		).to.deep.equal([]);
		// watch:funding for the adopted funding, with no splice:complete.
		fx.alice
			.getChannelManager()
			.emit('watch:funding', Buffer.from(fx.splice.getHash()), 0, 0);
		await tick(120);
		expect(
			fx.alice
				.getChainWatcher()!
				.spliceInputWatchesFor(fx.channelId)
				.map((w) => w.inputIndex)
		).to.deep.equal([1]);
		expect(fx.channel().fundingConflict()).to.not.equal(null);
		fx.destroy();
	});

	it('d2 our own wallet input is watched, the shared input never; a leg names the shared input, without one only funded txids are skipped', async () => {
		const withLeg = await adopt(2248_011, { leg: true, siblingInput: true });
		const watches = (fx: IFixture): number[] =>
			fx.alice
				.getChainWatcher()!
				.spliceInputWatchesFor(fx.channelId)
				.filter((w) => w.spliceTxid === fx.spliceTxid)
				.map((w) => {
					expect(w.adopted, 'marked adopted').to.equal(true);
					return w.inputIndex;
				})
				.sort();
		// Input 1 is this node's own coin; input 2 spends another output of
		// the earlier funding's transaction, a wallet coin and not the leg's
		// outpoint, so it is watched too.
		expect(watches(withLeg)).to.deep.equal([1, 2]);
		withLeg.destroy();

		const noLeg = await adopt(2248_012, { siblingInput: true });
		// No leg: input 2 spends an output of a txid the channel funded on.
		expect(watches(noLeg)).to.deep.equal([1]);

		// A verdict naming the shared input is not recorded, nor is a stale
		// emit (it comes again); a current one for a watched input is.
		const watcher = noLeg.alice.getChainWatcher()!;
		const emit = (inputIndex: number, current: boolean): void => {
			watcher.emit(
				'splice:input-conflict',
				noLeg.channelId,
				noLeg.spliceTxid,
				noLeg.conflict.getId(),
				inputIndex,
				150,
				current
			);
		};
		emit(0, true);
		emit(2, true);
		emit(1, false);
		await tick();
		expect(noLeg.channel().fundingConflict()).to.equal(null);
		expect(codes(noLeg.seen, 'SPLICE_FUNDING_CONFLICT')).to.have.length(0);
		emit(1, true);
		await tick();
		expect(noLeg.channel().fundingConflict()!.conflict.inputIndex).to.equal(1);
		noLeg.destroy();

		// Someone else's coin (the acceptor's view) is watched the same way,
		// and a later splice aborting leaves the adopted one's watches armed.
		const theirs = await adopt(2248_013, { ownInput: false });
		expect(watches(theirs)).to.deep.equal([1]);
		theirs.alice
			.getChannelManager()
			.emit('splice:aborted', theirs.channelId, 'a later splice gave up');
		await tick();
		expect(watches(theirs)).to.deep.equal([1]);
		theirs.destroy();
	});

	it('d2 an input whose parent the server does not give is raised once, then only logged, until the parent appears', async () => {
		const fx = await adopt(2248_014, {
			history: conflictAt(195),
			withholdParent: true
		});
		const missing = (): ILightningError[] =>
			codes(fx.seen, 'CHAIN_WATCHER_ERROR').filter((e) =>
				e.message.includes(fx.coin.getId())
			);
		const logged = (): number =>
			fx.seen.logs.filter((l) => l.action === 'adopted_input_parent_missing')
				.length;
		// The first read at the adoption failed and said so in its own log.
		expect(
			fx.seen.logs.some((l) => l.action === 'adopted_conflict_read_failed')
		).to.equal(true);
		await blocks(fx, 201, 202, 203);
		(
			fx.alice.getChainWatcher() as unknown as { recheckAllWatches(): void }
		).recheckAllWatches();
		await tick();
		expect(missing(), 'raised once, not on every block').to.have.length(1);
		expect(logged()).to.equal(3);
		expect(fx.channel().fundingConflict()).to.equal(null);
		// The parent appears: the input is read again, and the conflict holds.
		fx.backend.setTx(fx.coin);
		await blocks(fx, 204);
		expect(fx.channel().fundingConflict()).to.not.equal(null);
		expect(missing()).to.have.length(1);
		fx.destroy();
	});

	it('d3 nothing records below depth 6, for a mempool spend, any refusal text or absence: the rebroadcast continues (#756)', async () => {
		const cases: Array<{
			label: string;
			history?: IAdoptOptions['history'];
			refuse?: string;
		}> = [
			{ label: 'depth 5', history: conflictAt(196) },
			{
				label: 'a mempool spend',
				history: (f) => [
					{ txid: f.coin.getId(), height: 100 },
					{ txid: f.conflict.getId(), height: 0 }
				]
			},
			{ label: 'missing inputs', refuse: 'bad-txns-inputs-missingorspent' },
			{ label: 'a mempool conflict', refuse: 'txn-mempool-conflict' },
			{ label: 'a missing parent', refuse: 'missing-inputs' },
			{
				label: 'absence',
				history: (f) => [{ txid: f.coin.getId(), height: 100 }]
			}
		];
		let seed = 2248_020;
		for (const c of cases) {
			const fx = await adopt(seed++, { history: c.history });
			if (c.refuse) fx.backend.refuse = c.refuse;
			await blocks(fx, 200, 200);
			const entry = entryOf(fx);
			expect(entry.conflict, c.label).to.equal(undefined);
			expect(codes(fx.seen, 'SPLICE_FUNDING_CONFLICT'), c.label).to.have.length(
				0
			);
			const before = fx.spliceAttempts();
			await blocks(fx, 200);
			expect(fx.spliceAttempts(), `${c.label}: still sent`).to.be.greaterThan(
				before
			);
			fx.destroy();
		}
	});

	it('d4 a chain of two entries: a conflict on the later one holds it alone, one on the earlier holds both', async () => {
		const fx = await adopt(2248_031, { noComplete: true });
		// A second zero-conf splice on top of the first, carrying its own coin.
		const ch = fx.channel();
		const raw = writableState(ch);
		const f1 = Buffer.from(raw.fundingTxid!);
		const { tx: coinB, script: coinBScript } = makeCoin();
		const second = spliceTxFor(f1, raw.fundingOutputIndex, coinB);
		const conflictB = spendOf(coinB.getId(), 0);
		fx.backend.setTx(coinB, second, conflictB);
		raw.spliceInFlight = inflightFor(second, coinBScript, true);
		completeSplice(ch);
		const entries = ch.getFullState().unconfirmedSpliceTxs!;
		expect(entries.map((e) => display(e.txid))).to.deep.equal([
			fx.spliceTxid,
			second.getId()
		]);
		// A row that names only the first retired funding: the second splice's
		// shared input is known by the entry before it.
		raw.previousFundingTxids = [fx.f0Txid];
		fx.alice.getChannelManager().emit('splice:complete', fx.channelId);
		await tick(60);
		// Each entry's coin is watched; neither shared input is.
		const watched = fx.alice
			.getChainWatcher()!
			.spliceInputWatchesFor(fx.channelId)
			.map((w) => `${w.spliceTxid}:${w.inputIndex}`)
			.sort();
		expect(watched).to.deep.equal(
			[`${fx.spliceTxid}:1`, `${second.getId()}:1`].sort()
		);

		const hexA = fx.splice.toHex();
		const hexB = second.toHex();
		const sent = (hex: string): number =>
			fx.backend.attempts.filter((h) => h === hex).length;

		// The later splice's coin is spent elsewhere, six deep.
		fx.backend.setHistory(computeScriptHash(coinBScript), [
			{ txid: coinB.getId(), height: 100 },
			{ txid: conflictB.getId(), height: 196 }
		]);
		await blocks(fx, 201);
		const held = ch.fundingConflict();
		expect(held!.index).to.equal(1);
		expect(display(held!.spliceTxid)).to.equal(second.getId());
		expect(ch.heldSpliceTxids()).to.deep.equal([second.getId()]);
		expect(ch.getFullState().unconfirmedSpliceTxs![0].conflict).to.equal(
			undefined
		);
		// The earlier one is still owed and still sent; the later one is not.
		const a0 = sent(hexA);
		const b0 = sent(hexB);
		await blocks(fx, 202, 203);
		expect(sent(hexA), 'the earlier entry is retried').to.be.greaterThan(a0);
		expect(sent(hexB), 'the held one is not').to.equal(b0);
		expect(
			ch
				.buildSpliceRebroadcastActions()
				.filter((a) => 'tx' in a)
				.map((a) => (a as { tx: Buffer }).tx.toString('hex'))
		).to.deep.equal([hexA]);

		// The earlier splice's coin is spent too: both are dead now.
		fx.backend.setHistory(fx.coinScriptHash, conflictAt(199)(fx));
		await blocks(fx, 204);
		expect(ch.fundingConflict()!.index).to.equal(0);
		expect(ch.heldSpliceTxids()).to.deep.equal([fx.spliceTxid, second.getId()]);
		const a1 = sent(hexA);
		const b1 = sent(hexB);
		await blocks(fx, 205, 206);
		expect(sent(hexA)).to.equal(a1);
		expect(sent(hexB)).to.equal(b1);
		expect(ch.buildSpliceRebroadcastActions()).to.deep.equal([]);
		expect(codes(fx.seen, 'SPLICE_FUNDING_CONFLICT')).to.have.length(2);
		fx.destroy();
	});

	it('d5 status: fundingConflict, htlcUsable false, nothing sendable, the balance counted apart, out of the liquidity snapshots', async () => {
		const fx = await adopt(2248_041, { history: conflictAt(195) });
		const info = fx.alice
			.listChannels()
			.find((c) => c.channelId.equals(fx.channelId))!;
		expect(info.state).to.equal(ChannelState.NORMAL);
		expect(info.fundingConflict).to.deep.equal({
			spliceTxid: fx.spliceTxid,
			conflictTxid: fx.conflict.getId(),
			inputIndex: 1,
			height: 195,
			previousFundingTxid: display(fx.f0Txid),
			previousFundingOutputIndex: 0,
			exit: 'earlier-funding-close'
		});
		expect(info.htlcUsable).to.equal(false);
		expect(info.spendableOutboundMsat).to.equal(0n);

		// The balance leaves the three figures for its own, counted on the
		// earlier funding: live plus the adoption's offset, the 40,000 sat the
		// splice-in brought taken back out.
		const live = fx.channel().getFullState().localBalanceMsat;
		const offset = entryOf(fx).previous!.localOffsetMsat;
		expect(offset).to.equal(-40_000_000n);
		const balance = fx.alice.getBalance();
		expect(balance.localBalanceMsat).to.equal(0n);
		expect(balance.remoteBalanceMsat).to.equal(0n);
		expect(balance.unsettledBalanceMsat).to.equal(0n);
		expect(balance.conflictedBalanceMsat).to.equal(live + offset);
		expect(balance).to.not.have.property('conflictedBalanceIncludesSplice');

		// The daemon's balance carries it in sats, out of lightning and total.
		const bn = Object.create(BeignetNode.prototype) as BeignetNode;
		Object.assign(bn, {
			node: fx.alice,
			wallet: { getBalance: (): number => 0 }
		});
		const bnBalance = bn.getBalance();
		expect(bnBalance.lightning).to.equal(0);
		expect(bnBalance.conflictedSats).to.equal(Number((live + offset) / 1000n));

		// The engine's liquidity snapshot still counts the channel, not as
		// active; the daemon's leaves its balance out of the sendable figures.
		const snapshot = fx.alice.getLiquiditySnapshot();
		expect(snapshot.channelCount).to.equal(1);
		expect(snapshot.activeChannelCount).to.equal(0);
		const daemonSnapshot = bn.getLiquiditySnapshot();
		expect(daemonSnapshot.sendableSats).to.equal(0);
		expect(daemonSnapshot.reserveSats).to.equal(0);

		// A splice adopted before the offsets were kept: the live figure,
		// flagged.
		delete writableState(fx.channel()).unconfirmedSpliceTxs![0].previous;
		const flagged = fx.alice.getBalance();
		expect(flagged.conflictedBalanceMsat).to.equal(live);
		expect(flagged.conflictedBalanceIncludesSplice).to.equal(true);
		expect(bn.getBalance().conflictedIncludesSplice).to.equal(true);
		// Still listed with the earlier funding, from the splice itself.
		const again = fx.alice
			.listChannels()
			.find((c) => c.channelId.equals(fx.channelId))!;
		expect(again.fundingConflict!.previousFundingTxid).to.equal(
			display(fx.f0Txid)
		);
		fx.destroy();
	});

	it('d5 a held channel errored or force closed on the splice counts on the earlier funding in the daemon figures too', async () => {
		const fx = await adopt(2248_045, { history: conflictAt(195) });
		expect(fx.channel().fundingConflict()).to.not.equal(null);
		const live = fx.channel().getFullState().localBalanceMsat;
		const offset = entryOf(fx).previous!.localOffsetMsat;
		expect(offset).to.equal(-40_000_000n);
		const bn = Object.create(BeignetNode.prototype) as BeignetNode;
		Object.assign(bn, {
			node: fx.alice,
			wallet: { getBalance: (): number => 0, transactions: {} }
		});
		const figures = bn as unknown as {
			getErroredBalanceSats(): number;
			getPendingCloseBalanceSats(): number;
		};
		// The splice-in's coins come back on chain as their pledges lapse, so
		// neither figure may count them in the live balance as well.
		const raw = writableState(fx.channel());
		raw.state = ChannelState.ERRORED;
		expect(figures.getErroredBalanceSats()).to.equal(
			Number((live + offset) / 1000n)
		);
		raw.state = ChannelState.FORCE_CLOSED;
		raw.closeSpendsFundingTxid = Buffer.from(fx.splice.getHash());
		expect(figures.getPendingCloseBalanceSats()).to.equal(
			Number((live + offset) / 1000n)
		);
		fx.destroy();
	});

	it('d6 the record round-trips through the row; a malformed one is dropped on read and the entry kept', () => {
		const state = createOpenerState({
			temporaryChannelId: crypto.randomBytes(32),
			fundingSatoshis: 1_000_000n,
			pushMsat: 0n,
			localConfig: { ...DEFAULT_CHANNEL_CONFIG },
			localBasepoints: makeBasepoints(Buffer.alloc(32, 1)),
			localPerCommitmentSeed: Buffer.alloc(32, 3)
		});
		state.channelId = crypto.randomBytes(32);
		state.fundingTxid = crypto.randomBytes(32);
		const txid = crypto.randomBytes(32);
		const conflict = {
			txid: crypto.randomBytes(32).toString('hex'),
			inputIndex: 1,
			height: 195,
			at: 1_765_000_000_000
		};
		state.unconfirmedSpliceTxs = [{ txid, txHex: '00', conflict }];
		const written = JSON.parse(JSON.stringify(serializeChannelState(state)));
		expect(written.unconfirmedSpliceTxs[0].conflict).to.deep.equal(conflict);
		expect(
			deserializeChannelState(written).unconfirmedSpliceTxs![0].conflict
		).to.deep.equal(conflict);
		const spoilers: Array<[string, (c: Record<string, unknown>) => void]> = [
			['a short txid', (c): void => void (c.txid = 'abcd')],
			['a txid that is not hex', (c): void => void (c.txid = 'zz'.repeat(32))],
			['a negative input', (c): void => void (c.inputIndex = -1)],
			['a height as a string', (c): void => void (c.height = '195')],
			['no time', (c): void => void delete c.at]
		];
		for (const [label, spoil] of spoilers) {
			const row = JSON.parse(JSON.stringify(written));
			spoil(row.unconfirmedSpliceTxs[0].conflict);
			const read = deserializeChannelState(row).unconfirmedSpliceTxs!;
			expect(read, label).to.have.length(1);
			expect(read[0].txid.equals(txid), label).to.equal(true);
			expect(read[0], label).to.not.have.property('conflict');
		}
	});

	describe('d6 restart', function () {
		let dir: string;
		beforeEach(() => {
			dir = fs.mkdtempSync(path.join(os.tmpdir(), 'splice-adopted-conflict-'));
		});
		afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

		/** Adopt, hold, and stop; `prepare` may change the row before. */
		async function heldOnDisk(
			seed: number,
			prepare?: (fx: IFixture) => void
		): Promise<{ fx: IFixture; dbPath: string }> {
			const dbPath = path.join(dir, 'alice.sqlite');
			const storage = new SqliteStorage(dbPath);
			storage.open();
			const fx = await adopt(seed, {
				history: conflictAt(195),
				storage
			});
			expect(fx.channel().fundingConflict()).to.not.equal(null);
			// The node wrote the record itself; a fixture that changes the row
			// writes it again.
			if (prepare) {
				prepare(fx);
				(
					fx.alice as unknown as { persistChannel(id: Buffer): void }
				).persistChannel(fx.channelId);
			}
			fx.alice.destroy();
			storage.close();
			fx.bob.getChannelManager().handlePeerDisconnected(fx.alice.getNodeId());
			return { fx, dbPath };
		}

		/** Start alice again on the same row, with a fresh backend. */
		function restart(
			fx: IFixture,
			seed: number,
			dbPath: string,
			tip: number,
			sequence?: string[],
			prepare?: (backend: ChainBackend) => void
		): {
			alice: LightningNode;
			backend: ChainBackend;
			storage: SqliteStorage;
			sent: number[];
			seen: IObserved;
		} {
			const storage = new SqliteStorage(dbPath);
			storage.open();
			const backend = new ChainBackend(tip, sequence);
			backend.setTx(fx.coin, fx.splice, fx.conflict);
			backend.setHistory(fx.coinScriptHash, conflictAt(195)(fx));
			prepare?.(backend);
			const config = makeNodeConfig(seed);
			config.chainBackend = backend;
			config.storage = storage;
			const alice = new LightningNode(config);
			const seen = observe(alice);
			const sent: number[] = [];
			fx.bob.removeAllListeners('message:outbound');
			route(alice, fx.bob, sent, sequence);
			route(fx.bob, alice);
			return { alice, backend, storage, sent, seen };
		}

		function connect(alice: LightningNode, bob: LightningNode): void {
			const cm = alice.getChannelManager();
			for (const ch of cm.listChannels()) {
				if (ch.getState() !== ChannelState.AWAITING_REESTABLISH) {
					cm.handlePeerDisconnected(bob.getNodeId());
					break;
				}
			}
			cm.handlePeerReconnected(bob.getNodeId());
		}

		it('a row with no splice in flight: held from the row before any chain read, watched, nothing rebroadcast, read before channel_reestablish', async () => {
			const { fx, dbPath } = await heldOnDisk(2248_051);
			expect(fx.channel().getFullState().spliceInFlight).to.equal(null);
			const sequence: string[] = [];
			// No header yet: the first read can only answer not-ready.
			const r = restart(fx, 2248_051, dbPath, 0, sequence);
			const ch = r.alice.getChannelManager().getChannel(fx.channelId)!;
			expect(ch.fundingConflict(), 'from the row').to.not.equal(null);
			expect(r.backend.reads, 'before any chain read').to.deep.equal([]);
			await tick(80);
			expect(
				r.alice
					.getChainWatcher()!
					.spliceInputWatchesFor(fx.channelId)
					.map((w) => [w.inputIndex, w.adopted])
			).to.deep.equal([[1, true]]);

			// The peer connects before the first header: our reestablish waits,
			// and the peer's own waits with it.
			connect(r.alice, fx.bob);
			fx.bob.getChannelManager().handlePeerReconnected(r.alice.getNodeId());
			await tick(80);
			expect(r.sent).to.not.include(MessageType.CHANNEL_REESTABLISH);
			expect(r.backend.reads).to.not.include(fx.coinScriptHash);
			expect(ch.getState(), 'the peer reestablish parked').to.equal(
				ChannelState.AWAITING_REESTABLISH
			);

			// The header comes: the read answers, then the reestablish goes and
			// the peer's is taken.
			r.backend.block(201);
			await tick(120);
			expect(r.sent).to.include(MessageType.CHANNEL_REESTABLISH);
			expect(ch.getState()).to.not.equal(ChannelState.AWAITING_REESTABLISH);
			const firstRead = sequence.indexOf(`history:${fx.coinScriptHash}`);
			expect(firstRead).to.be.greaterThan(-1);
			expect(firstRead).to.be.lessThan(sequence.indexOf('reestablish'));
			expect(ch.fundingConflict(), 'still held').to.not.equal(null);
			// Nothing rebroadcast at startup or on the next blocks.
			for (const h of [202, 203]) {
				elapse(r.alice);
				r.backend.block(h);
				await tick(40);
			}
			expect(r.backend.attempts.filter((h) => h === fx.splice.toHex())).to.be
				.empty;
			r.alice.destroy();
			fx.bob.destroy();
			r.storage.close();
		});

		it('a row already force closed on the splice: held from the row, watched, nothing rebroadcast, listed closeOnSplice', async () => {
			const { fx, dbPath } = await heldOnDisk(2248_052, (f) => {
				const raw = writableState(f.channel());
				raw.state = ChannelState.FORCE_CLOSED;
				raw.closeSpendsFundingTxid = Buffer.from(f.splice.getHash());
				// No signatures kept: the start re-drives nothing onto the
				// earlier funding (part c), and the close stays listed.
				forgetKept(f);
			});
			const r = restart(fx, 2248_052, dbPath, 200);
			const ch = r.alice.getChannelManager().getChannel(fx.channelId)!;
			expect(ch.getState()).to.equal(ChannelState.FORCE_CLOSED);
			expect(ch.fundingConflict()).to.not.equal(null);
			await tick(120);
			expect(
				r.alice
					.getChainWatcher()!
					.spliceInputWatchesFor(fx.channelId)
					.map((w) => w.inputIndex)
			).to.deep.equal([1]);
			for (const h of [201, 202]) {
				elapse(r.alice);
				r.backend.block(h);
				await tick(40);
			}
			expect(r.backend.attempts.filter((h) => h === fx.splice.toHex())).to.be
				.empty;
			const info = r.alice
				.listChannels()
				.find((c) => c.channelId.equals(fx.channelId))!;
			expect(info.fundingConflict!.closeOnSplice).to.equal(true);
			expect(info.fundingConflict!.exit).to.equal('none');
			r.alice.destroy();
			fx.bob.destroy();
			r.storage.close();
		});

		it('a disconnect during the wait drops the peer: a read answering then sends nothing to it', async () => {
			const { fx, dbPath } = await heldOnDisk(2248_054);
			const r = restart(fx, 2248_054, dbPath, 0);
			const ch = r.alice.getChannelManager().getChannel(fx.channelId)!;
			await tick(80);
			connect(r.alice, fx.bob);
			await tick(40);
			r.alice.getChannelManager().handlePeerDisconnected(fx.bob.getNodeId());
			// The header comes with nobody connected: the read answers and the
			// hold ends, owing nothing.
			r.backend.block(201);
			await tick(120);
			expect(r.sent).to.not.include(MessageType.CHANNEL_REESTABLISH);
			expect(ch.getState()).to.equal(ChannelState.AWAITING_REESTABLISH);
			// The next connection reestablishes as it always has.
			r.alice.getChannelManager().handlePeerReconnected(fx.bob.getNodeId());
			await tick(40);
			expect(r.sent).to.include(MessageType.CHANNEL_REESTABLISH);
			r.alice.destroy();
			fx.bob.destroy();
			r.storage.close();
		});

		it('a disconnect during the wait drops the timer and the parked reestablish: the next connection waits on its own bound', async () => {
			const { fx, dbPath } = await heldOnDisk(2248_055);
			const r = restart(fx, 2248_055, dbPath, 0);
			const ch = r.alice.getChannelManager().getChannel(fx.channelId)!;
			(
				r.alice.getChannelManager() as unknown as {
					reestablishHoldMs: number;
				}
			).reestablishHoldMs = 400;
			await tick(80);
			// The peer's reestablish is parked on this connection, which then
			// goes.
			connect(r.alice, fx.bob);
			fx.bob.getChannelManager().handlePeerReconnected(r.alice.getNodeId());
			await tick(40);
			r.alice.getChannelManager().handlePeerDisconnected(fx.bob.getNodeId());
			// Past the first connection's bound: nothing fires for it.
			await tick(600);
			expect(r.sent).to.not.include(MessageType.CHANNEL_REESTABLISH);
			expect(ch.getState()).to.equal(ChannelState.AWAITING_REESTABLISH);
			// A new connection waits on its own bound, the read still pending.
			r.alice.getChannelManager().handlePeerReconnected(fx.bob.getNodeId());
			await tick(100);
			expect(r.sent, 'still held').to.not.include(
				MessageType.CHANNEL_REESTABLISH
			);
			// The read answers: ours goes, and the first connection's parked
			// reestablish is not taken on this one.
			r.backend.block(201);
			await tick(120);
			expect(r.sent).to.include(MessageType.CHANNEL_REESTABLISH);
			expect(ch.getState(), 'no stale peer reestablish').to.equal(
				ChannelState.AWAITING_REESTABLISH
			);
			r.alice.destroy();
			fx.bob.destroy();
			r.storage.close();
		});

		it('a first read that throws releases the wait', async () => {
			const { fx, dbPath } = await heldOnDisk(2248_056);
			const r = restart(fx, 2248_056, dbPath, 200, undefined, (b) => {
				b.failHistory = true;
			});
			await tick(120);
			connect(r.alice, fx.bob);
			await tick(60);
			expect(r.sent).to.include(MessageType.CHANNEL_REESTABLISH);
			// The read failed (its log was written before this observer was
			// attached), and the hold from the row stands.
			expect(
				r.alice.getChannelManager().getChannel(fx.channelId)!.fundingConflict()
			).to.not.equal(null);
			r.alice.destroy();
			fx.bob.destroy();
			r.storage.close();
		});

		it('the wait on not-ready is bounded, counted from the connection', async () => {
			const { fx, dbPath } = await heldOnDisk(2248_053);
			const r = restart(fx, 2248_053, dbPath, 0);
			const cm = r.alice.getChannelManager() as unknown as {
				reestablishHoldMs: number;
			};
			cm.reestablishHoldMs = 400;
			// Longer than the bound, before anyone connects: the clock has
			// not started.
			await tick(600);
			connect(r.alice, fx.bob);
			await tick(200);
			expect(r.sent, 'within the bound').to.not.include(
				MessageType.CHANNEL_REESTABLISH
			);
			await tick(400);
			expect(r.sent, 'the bound ran out').to.include(
				MessageType.CHANNEL_REESTABLISH
			);
			r.alice.destroy();
			fx.bob.destroy();
			r.storage.close();
		});
	});

	it('d6 a first read overtaken by headers reads again at once, at most three times, then waits for the next header', async () => {
		const fx = await adopt(2248_058);
		const watcher = fx.alice.getChainWatcher()!;
		const real = watcher.readSpliceInputsNow.bind(watcher);
		let reads = 0;
		const stub = watcher as unknown as {
			readSpliceInputsNow: ChainWatcher['readSpliceInputsNow'];
		};
		// A tip is known, and every read is overtaken.
		stub.readSpliceInputsNow = async (): Promise<SpliceInputRead[]> => {
			reads++;
			return [{ inputIndex: 1, outcome: 'not-ready' }];
		};
		const cm = fx.alice.getChannelManager();
		const holds = (cm as unknown as { _reestablishHolds: Map<string, unknown> })
			._reestablishHolds;
		const idHex = fx.channelId.toString('hex');
		cm.holdReestablish(fx.channelId);
		const done = (
			fx.alice as unknown as {
				readAdoptedSpliceInputsFirst(id: Buffer, gate: boolean): Promise<void>;
			}
		).readAdoptedSpliceInputsFirst(fx.channelId, true);
		await tick();
		expect(reads, 'once, then three times at once').to.equal(4);
		expect(holds.has(idHex), 'still waiting').to.equal(true);
		// The next header: an answer, and the wait ends.
		stub.readSpliceInputsNow = real;
		fx.backend.block(201);
		await done;
		expect(reads).to.equal(4);
		expect(holds.has(idHex)).to.equal(false);
		fx.destroy();
	});

	it('d6 the restore releases the wait for a row it never reaches and when it is superseded', async () => {
		const fx = await adopt(2248_057);
		const node = fx.alice as unknown as {
			_adoptedFirstReadPending: Set<string>;
			chainStartupGeneration: number;
		};
		const cm = fx.alice.getChannelManager();
		const holds = (cm as unknown as { _reestablishHolds: Map<string, unknown> })
			._reestablishHolds;
		const idHex = fx.channelId.toString('hex');
		const hold = (): void => {
			node._adoptedFirstReadPending.add(idHex);
			cm.holdReestablish(fx.channelId);
			expect(holds.has(idHex)).to.equal(true);
		};
		// A row the restore skips (an SCB-style row with no peer keys).
		const raw = writableState(fx.channel());
		const keys = raw.remoteBasepoints;
		raw.remoteBasepoints = null;
		hold();
		await fx.alice.restoreChainWatches();
		expect(holds.has(idHex), 'never reached').to.equal(false);
		raw.remoteBasepoints = keys;
		// A restore a newer start superseded returns before any row.
		hold();
		await fx.alice.restoreChainWatches(node.chainStartupGeneration - 1);
		expect(holds.has(idHex), 'superseded').to.equal(false);
		expect(node._adoptedFirstReadPending.size).to.equal(0);
		fx.destroy();
	});

	it('d7 re-reading keeps on mempool, a shallow re-mine, absence with a refused offer and a throw; the record follows another spender', async () => {
		const fx = await adopt(2248_061, { history: conflictAt(195) });
		const ch = fx.channel();
		expect(ch.fundingConflict()).to.not.equal(null);
		const set = (h: Array<{ txid: string; height: number }>): void =>
			fx.backend.setHistory(fx.coinScriptHash, h);
		const coinAt = { txid: fx.coin.getId(), height: 100 };

		// Back in the mempool (a reorg of its block): kept.
		set([coinAt, { txid: fx.conflict.getId(), height: 0 }]);
		await blocks(fx, 201);
		expect(ch.fundingConflict()!.conflict.height).to.equal(195);
		// Mined again higher, two deep: kept, the record follows its height.
		set([coinAt, { txid: fx.conflict.getId(), height: 201 }]);
		await blocks(fx, 202);
		expect(ch.fundingConflict()!.conflict).to.include({
			txid: fx.conflict.getId(),
			height: 201
		});
		expect(
			codes(fx.seen, 'SPLICE_FUNDING_CONFLICT'),
			'the same conflict is not reported again'
		).to.have.length(1);
		// A transport failure: kept.
		fx.backend.failHistory = true;
		await blocks(fx, 203);
		fx.backend.failHistory = false;
		expect(ch.fundingConflict()).to.not.equal(null);
		expect(
			fx.seen.logs.some((l) => l.action === 'adopted_conflict_read_failed')
		).to.equal(true);
		// Neither in the history: the splice is offered once, the refusal
		// keeps the hold, and the watcher queues nothing.
		set([coinAt]);
		fx.backend.refuse = 'bad-txns-inputs-missingorspent';
		const before = fx.spliceAttempts();
		await blocks(fx, 204);
		expect(fx.spliceAttempts()).to.equal(before + 1);
		expect(ch.fundingConflict()).to.not.equal(null);
		expect(watcherQueue(fx.alice).queued).to.not.include(fx.spliceTxid);
		// Its refusal is not reported as retried on every block.
		const refused = codes(fx.seen, 'BROADCAST_FAILED').filter(
			(e) => e.txid === fx.spliceTxid
		);
		expect(refused).to.have.length(1);
		expect(refused[0].retained).to.equal(false);
		expect(
			fx.seen.logs.filter((l) => l.action === 'adopted_conflict_offered')
		).to.have.length(1);
		// One offer a block, never more.
		await blocks(fx, 205);
		expect(fx.spliceAttempts()).to.equal(before + 2);
		expect(watcherQueue(fx.alice).queued).to.not.include(fx.spliceTxid);

		// The conflict was replaced in the mempool and the replacement mined:
		// the record moves to it, a new conflict reported.
		const other = spendOf(fx.coin.getId(), 0);
		fx.backend.setTx(other);
		set([coinAt, { txid: other.getId(), height: 201 }]);
		await blocks(fx, 206);
		expect(ch.fundingConflict()!.conflict).to.include({
			txid: other.getId(),
			height: 201
		});
		expect(codes(fx.seen, 'SPLICE_FUNDING_CONFLICT')).to.have.length(2);
		expect(fx.seen.cleared).to.have.length(0);
		fx.destroy();
	});

	it('d7 an accepted offer shows as splice-seen and lifts; the re-armed watch reports a re-confirmation', async () => {
		const fx = await adopt(2248_062, { history: conflictAt(195) });
		const ch = fx.channel();
		const coinAt = { txid: fx.coin.getId(), height: 100 };
		fx.backend.setHistory(fx.coinScriptHash, [coinAt]);
		await blocks(fx, 201);
		expect(fx.spliceAttempts(), 'offered').to.equal(1);
		expect(ch.fundingConflict(), 'an offer alone lifts nothing').to.not.equal(
			null
		);
		// The backend took it: the next read sees the splice unconfirmed.
		fx.backend.setHistory(fx.coinScriptHash, [
			coinAt,
			{ txid: fx.spliceTxid, height: 0 }
		]);
		await blocks(fx, 202);
		expect(ch.fundingConflict()).to.equal(null);
		expect(entryOf(fx).conflict).to.equal(undefined);
		expect(fx.seen.cleared).to.deep.equal([
			{
				channelId: fx.channelId,
				spliceTxid: fx.spliceTxid,
				conflictTxid: fx.conflict.getId()
			}
		]);
		expect(
			fx.alice.getChainWatcher()!.spliceInputWatchesFor(fx.channelId)
		).to.have.length(1);
		// Retried again from the next block.
		const before = fx.spliceAttempts();
		await blocks(fx, 203);
		expect(fx.spliceAttempts()).to.be.greaterThan(before);

		// The conflict confirms again and reaches depth: reported again.
		fx.backend.setHistory(fx.coinScriptHash, [
			coinAt,
			{ txid: fx.conflict.getId(), height: 204 }
		]);
		await blocks(fx, 209);
		expect(ch.fundingConflict()!.conflict.height).to.equal(204);
		expect(codes(fx.seen, 'SPLICE_FUNDING_CONFLICT')).to.have.length(2);
		expect(fx.seen.conflicted).to.have.length(2);
		fx.destroy();
	});

	it('d7 an offer refused through a fresh authorization on every block is raised once per hold and conflict, and logged each time', async () => {
		const fx = await adopt(2248_064, { history: conflictAt(195) });
		expect(fx.channel().fundingConflict()).to.not.equal(null);
		fx.backend.setHistory(fx.coinScriptHash, [
			{ txid: fx.coin.getId(), height: 100 }
		]);
		fx.backend.refuse = 'bad-txns-inputs-missingorspent';
		const authorized = (
			fx.alice as unknown as { authorizedSpliceBroadcasts: Set<string> }
		).authorizedSpliceBroadcasts;
		const before = fx.spliceAttempts();
		for (const h of [201, 202, 203]) {
			// No authorization held in this process (a restart, a refused
			// barrier): each offer asks for its own.
			authorized.clear();
			await blocks(fx, h);
		}
		expect(fx.spliceAttempts(), 'offered on each block').to.equal(before + 3);
		expect(
			codes(fx.seen, 'BROADCAST_FAILED').filter(
				(e) => e.txid === fx.spliceTxid
			),
			'raised once'
		).to.have.length(1);
		expect(
			fx.seen.logs.filter((l) => l.action === 'adopted_conflict_offer_refused')
				.length,
			'logged every time'
		).to.equal(3);
		expect(watcherQueue(fx.alice).queued).to.not.include(fx.spliceTxid);
		expect(fx.channel().fundingConflict()).to.not.equal(null);
		fx.destroy();
	});

	it('d7 precedence, and the lifts: splice-confirmed over a confirmed conflict over splice-seen over mempool; the F1 funding watch', async () => {
		const coinAt = (f: IFixture): { txid: string; height: number } => ({
			txid: f.coin.getId(),
			height: 100
		});
		// A confirmed conflict outranks the splice in the mempool: kept.
		const a = await adopt(2248_071, { history: conflictAt(195) });
		a.backend.setHistory(a.coinScriptHash, conflictAt(195)(a));
		await blocks(a, 201);
		expect(a.channel().fundingConflict()).to.not.equal(null);
		// The splice in a block outranks it: lifted.
		a.backend.setHistory(a.coinScriptHash, [
			coinAt(a),
			{ txid: a.spliceTxid, height: 201 },
			{ txid: a.conflict.getId(), height: 195 }
		]);
		await blocks(a, 202);
		expect(a.channel().fundingConflict()).to.equal(null);
		expect(a.seen.cleared).to.have.length(1);
		a.destroy();

		// The splice in the mempool outranks the conflict in it: lifted.
		const b = await adopt(2248_072, { history: conflictAt(195) });
		b.backend.setHistory(b.coinScriptHash, [
			coinAt(b),
			{ txid: b.spliceTxid, height: 0 },
			{ txid: b.conflict.getId(), height: 0 }
		]);
		await blocks(b, 201);
		expect(b.channel().fundingConflict()).to.equal(null);
		b.destroy();

		// The funding watch reporting the splice confirmed lifts too.
		const c = await adopt(2248_073, { history: conflictAt(195) });
		expect(c.channel().fundingConflict()).to.not.equal(null);
		c.alice
			.getChainWatcher()!
			.emit('funding:confirmed', c.channelId, c.spliceTxid);
		await tick();
		expect(c.channel().fundingConflict()).to.equal(null);
		expect(c.channel().getFullState().unconfirmedSpliceTxs).to.deep.equal([]);
		expect(c.seen.cleared).to.have.length(1);
		expect(
			c.alice.getChainWatcher()!.spliceInputWatchesFor(c.channelId)
		).to.deep.equal([]);
		c.destroy();
	});

	it('d9 a lift re-arms the close of ours on the splice that the hold gave up, by either lift', async () => {
		for (const [seed, lift] of [
			[2248_095, 'splice-seen'],
			[2248_096, 'funding-confirmed']
		] as const) {
			const fx = await adopt(seed, { history: conflictAt(195) });
			expect(fx.channel().fundingConflict(), lift).to.not.equal(null);
			const raw = writableState(fx.channel());
			raw.state = ChannelState.FORCE_CLOSED;
			raw.closeSpendsFundingTxid = Buffer.from(fx.splice.getHash());
			const cm = fx.alice.getChannelManager();
			const rearmed: string[] = [];
			cm.rearmCommitmentCpfp = (id: Buffer): void => {
				rearmed.push(id.toString('hex'));
			};
			// Still held: nothing re-armed on a block.
			await blocks(fx, 201);
			expect(rearmed, lift).to.deep.equal([]);
			if (lift === 'splice-seen') {
				fx.backend.setHistory(fx.coinScriptHash, [
					{ txid: fx.coin.getId(), height: 100 },
					{ txid: fx.spliceTxid, height: 0 }
				]);
				await blocks(fx, 202);
			} else {
				fx.alice
					.getChainWatcher()!
					.emit('funding:confirmed', fx.channelId, fx.spliceTxid);
				await tick();
			}
			expect(fx.channel().fundingConflict(), lift).to.equal(null);
			// The commitment and its CPFP the void ended go out again.
			expect(rearmed, lift).to.deep.equal([fx.channelId.toString('hex')]);
			fx.destroy();
		}
	});

	it('d9 a lift re-arms nothing for a close the hold never gave up, or for one still dead', async () => {
		// A close on the earlier funding: not on a dead splice's output.
		const a = await adopt(2248_097, { history: conflictAt(195) });
		const rawA = writableState(a.channel());
		rawA.state = ChannelState.FORCE_CLOSED;
		rawA.closeSpendsFundingTxid = Buffer.from(a.f0Txid);
		const rearmedA: string[] = [];
		a.alice.getChannelManager().rearmCommitmentCpfp = (id: Buffer): void => {
			rearmedA.push(id.toString('hex'));
		};
		a.backend.setHistory(a.coinScriptHash, [
			{ txid: a.coin.getId(), height: 100 },
			{ txid: a.spliceTxid, height: 0 }
		]);
		await blocks(a, 201);
		expect(a.channel().fundingConflict()).to.equal(null);
		expect(rearmedA, 'never given up').to.deep.equal([]);
		a.destroy();

		// Two held entries, a close on the later one's output: lifting the
		// later one leaves its output dead behind the earlier hold.
		const b = await adopt(2248_098, { noComplete: true });
		const ch = b.channel();
		const raw = writableState(ch);
		const f1 = Buffer.from(raw.fundingTxid!);
		const { tx: coinB, script: coinBScript } = makeCoin();
		const second = spliceTxFor(f1, raw.fundingOutputIndex, coinB);
		const conflictB = spendOf(coinB.getId(), 0);
		b.backend.setTx(coinB, second, conflictB);
		raw.spliceInFlight = inflightFor(second, coinBScript, true);
		completeSplice(ch);
		b.backend.setHistory(b.coinScriptHash, conflictAt(195)(b));
		b.backend.setHistory(computeScriptHash(coinBScript), [
			{ txid: coinB.getId(), height: 100 },
			{ txid: conflictB.getId(), height: 195 }
		]);
		b.alice.getChannelManager().emit('splice:complete', b.channelId);
		await tick(80);
		expect(
			ch.getFullState().unconfirmedSpliceTxs!.map((e) => e.conflict?.txid)
		).to.deep.equal([b.conflict.getId(), conflictB.getId()]);
		raw.state = ChannelState.FORCE_CLOSED;
		raw.closeSpendsFundingTxid = Buffer.from(second.getHash());
		const rearmedB: string[] = [];
		b.alice.getChannelManager().rearmCommitmentCpfp = (id: Buffer): void => {
			rearmedB.push(id.toString('hex'));
		};
		b.backend.setHistory(computeScriptHash(coinBScript), [
			{ txid: coinB.getId(), height: 100 },
			{ txid: second.getId(), height: 0 }
		]);
		await blocks(b, 201);
		expect(ch.getFullState().unconfirmedSpliceTxs![1].conflict).to.equal(
			undefined
		);
		expect(ch.fundingConflict()!.index).to.equal(0);
		expect(rearmedB, 'still dead').to.deep.equal([]);
		b.destroy();
	});

	it("d9 a row already force closed on the splice: that close's queued commitment and anchor child are voided with the splice", async () => {
		// Five deep at adoption: no hold yet.
		const fx = await adopt(2248_091, { history: conflictAt(196) });
		expect(fx.channel().fundingConflict()).to.equal(null);
		// A close of ours on the splice's output, before the hold. Its entry
		// kept no signatures, so the hold re-drives nothing onto the earlier
		// funding (part c) and the stale close is what the hold voids.
		const raw = writableState(fx.channel());
		raw.state = ChannelState.FORCE_CLOSED;
		raw.closeSpendsFundingTxid = Buffer.from(fx.splice.getHash());
		forgetKept(fx);
		const commitment = spendOf(fx.spliceTxid, 0);
		const child = spendOf(commitment.getId(), 1);
		const unrelated = spendOf(crypto.randomBytes(32).toString('hex'), 0);
		fx.backend.refuse = 'bad-txns-inputs-missingorspent';
		const cm = fx.alice.getChannelManager();
		for (const tx of [fx.splice, commitment, child, unrelated]) {
			cm.emit('broadcast:tx', tx.toBuffer());
		}
		// Its CPFP package, as the force close left it.
		const cpfp = (
			cm as unknown as {
				_pendingCommitmentCpfp: Map<string, unknown>;
			}
		)._pendingCommitmentCpfp;
		cpfp.set(fx.channelId.toString('hex'), {
			action: {
				type: 'FEE_BUMP_AND_BROADCAST',
				kind: 'anchor-cpfp',
				tx: commitment.toBuffer(),
				commitmentTxid: commitment.getId()
			},
			broadcastHeight: 200,
			lastFeeRate: 2
		});
		await tick();
		expect(watcherQueue(fx.alice).queued).to.include.members([
			fx.spliceTxid,
			commitment.getId(),
			child.getId(),
			unrelated.getId()
		]);

		// The conflict reaches depth 6: the hold lands.
		await blocks(fx, 201);
		expect(fx.channel().fundingConflict()).to.not.equal(null);
		const queue = watcherQueue(fx.alice);
		expect(queue.queued).to.deep.equal([unrelated.getId()]);
		for (const txid of [fx.spliceTxid, commitment.getId(), child.getId()]) {
			expect(queue.voided.has(txid), txid).to.equal(true);
		}
		expect(cpfp.has(fx.channelId.toString('hex'))).to.equal(false);
		const info = fx.alice
			.listChannels()
			.find((c) => c.channelId.equals(fx.channelId))!;
		expect(info.fundingConflict!.closeOnSplice).to.equal(true);

		// The void names the stale close and its child itself, and ends the
		// package's CPFP, even with no queued copy left to drop.
		const idHex = fx.channelId.toString('hex');
		const rearm = (): void => {
			cpfp.set(idHex, {
				action: {
					type: 'FEE_BUMP_AND_BROADCAST',
					kind: 'anchor-cpfp',
					tx: commitment.toBuffer(),
					commitmentTxid: commitment.getId()
				},
				broadcastHeight: 201,
				lastFeeRate: 2,
				children: { txids: [child.getId()], inputs: [] }
			});
		};
		rearm();
		expect(cm.voidHeldSpliceBroadcasts(fx.channelId)).to.deep.equal([
			fx.spliceTxid,
			commitment.getId(),
			child.getId()
		]);
		expect(cpfp.has(idHex)).to.equal(false);
		// A close on the earlier funding is not this hold's to give up.
		raw.closeSpendsFundingTxid = Buffer.from(fx.f0Txid);
		rearm();
		expect(cm.voidHeldSpliceBroadcasts(fx.channelId)).to.deep.equal([
			fx.spliceTxid
		]);
		expect(cpfp.has(idHex)).to.equal(true);
		cpfp.delete(idHex);
		fx.destroy();
	});
});

// ─────────────── d8: the chain watcher ───────────────

class WatcherBackend implements IChainBackend {
	private headerCbs: Array<(height: number) => void> = [];
	private history = new Map<string, Array<{ txid: string; height: number }>>();
	private txs = new Map<string, Buffer>();
	failHistory = false;
	setHistory(sh: string, h: Array<{ txid: string; height: number }>): void {
		this.history.set(sh, h);
	}
	setTx(...txs: bitcoin.Transaction[]): void {
		for (const tx of txs) this.txs.set(tx.getId(), tx.toBuffer());
	}
	block(height: number): void {
		for (const cb of [...this.headerCbs]) cb(height);
	}
	async subscribeToHeaders(cb: (height: number) => void): Promise<void> {
		this.headerCbs.push(cb);
	}
	async subscribeToScriptHash(): Promise<void> {}
	async getScriptHashHistory(
		sh: string
	): Promise<Array<{ txid: string; height: number }>> {
		if (this.failHistory) throw new Error('connection reset');
		return this.history.get(sh) ?? [];
	}
	async getTransaction(txid: string): Promise<Buffer> {
		const t = this.txs.get(txid);
		if (!t) throw new Error(`no tx ${txid}`);
		return t;
	}
	async broadcastTransaction(hex: string): Promise<string> {
		throw new Error(`refused ${bitcoin.Transaction.fromHex(hex).getId()}`);
	}
}

describe('Adopted splice input reads on the chain watcher (issue #2248, d8)', function () {
	let backend: WatcherBackend;
	let cm: ChannelManager;
	let watcher: ChainWatcher;
	const channelId = crypto.randomBytes(32);

	beforeEach(async () => {
		backend = new WatcherBackend();
		cm = new ChannelManager({
			localBasepoints: makeBasepoints(crypto.randomBytes(32)),
			localPerCommitmentSeed: crypto.randomBytes(32),
			localFundingPrivkey: crypto.randomBytes(32),
			persistence: COMMIT_ALL
		});
		cm.on('error', () => {});
		watcher = new ChainWatcher({ backend, channelManager: cm });
		watcher.on('error', () => {});
		await watcher.start();
	});
	afterEach(() => watcher.stop());

	function fixture(): {
		coin: bitcoin.Transaction;
		scriptHash: string;
		splice: bitcoin.Transaction;
		conflict: bitcoin.Transaction;
	} {
		const { tx: coin, script } = makeCoin();
		const splice = spliceTxFor(crypto.randomBytes(32), 0, coin);
		const conflict = spendOf(coin.getId(), 0);
		backend.setTx(coin, splice, conflict);
		return { coin, scriptHash: computeScriptHash(script), splice, conflict };
	}

	function watch(
		f: ReturnType<typeof fixture>,
		adopted: boolean
	): Array<{ event: string; args: unknown[] }> {
		const events: Array<{ event: string; args: unknown[] }> = [];
		for (const event of [
			'splice:input-conflict',
			'splice:input-conflict-seen'
		]) {
			watcher.on(event, (...args: unknown[]) =>
				events.push({ event, args: args.slice(1) })
			);
		}
		watcher.watchSpliceInput(channelId, f.splice.getId(), {
			txid: f.coin.getId(),
			vout: 0,
			inputIndex: 1,
			adopted
		});
		return events;
	}

	it('reports a competing spend below depth 6 once per depth for an adopted input only, and the verdict at 6 as before', async () => {
		const f = fixture();
		backend.setHistory(f.scriptHash, [
			{ txid: f.coin.getId(), height: 100 },
			{ txid: f.splice.getId(), height: 0 },
			{ txid: f.conflict.getId(), height: 150 }
		]);
		const events = watch(f, true);
		const recheck = async (): Promise<void> => {
			(watcher as unknown as { recheckAllWatches(): void }).recheckAllWatches();
			await tick();
		};
		for (let h = 150; h <= 155; h++) {
			backend.block(h);
			await tick();
			// The recheck timer's pass at the same height says nothing new,
			// below the verdict's depth and at it.
			if (h === 152 || h === 155) await recheck();
		}
		expect(events.map((e) => [e.event, ...e.args])).to.deep.equal([
			...[1, 2, 3, 4, 5].map((depth) => [
				'splice:input-conflict-seen',
				f.splice.getId(),
				f.conflict.getId(),
				1,
				150,
				depth,
				true
			]),
			[
				'splice:input-conflict',
				f.splice.getId(),
				f.conflict.getId(),
				1,
				150,
				true
			]
		]);
		expect(SPLICE_CONFLICT_DEPTH).to.equal(6);
	});

	it('an in-flight (#760) watch reports nothing below depth 6', async () => {
		const f = fixture();
		backend.setHistory(f.scriptHash, [
			{ txid: f.coin.getId(), height: 100 },
			{ txid: f.conflict.getId(), height: 150 }
		]);
		const events = watch(f, false);
		for (let h = 150; h <= 154; h++) {
			backend.block(h);
			await tick();
		}
		expect(events).to.deep.equal([]);
	});

	it('the per-input first read answers not-ready before the first header, then none or the conflict with its depth, and rejects on a transport failure', async () => {
		const f = fixture();
		const events = watch(f, true);
		const read = (): ReturnType<ChainWatcher['readSpliceInputsNow']> =>
			watcher.readSpliceInputsNow(channelId, f.splice.getId());
		expect(await read()).to.deep.equal([
			{ inputIndex: 1, outcome: 'not-ready' }
		]);
		backend.block(160);
		await tick();
		backend.setHistory(f.scriptHash, [{ txid: f.coin.getId(), height: 100 }]);
		expect(await read()).to.deep.equal([{ inputIndex: 1, outcome: 'none' }]);
		backend.setHistory(f.scriptHash, [
			{ txid: f.coin.getId(), height: 100 },
			{ txid: f.conflict.getId(), height: 158 }
		]);
		expect(await read()).to.deep.equal([
			{
				inputIndex: 1,
				outcome: 'conflict',
				conflictTxid: f.conflict.getId(),
				height: 158,
				depth: 3
			}
		]);
		backend.setHistory(f.scriptHash, [
			{ txid: f.coin.getId(), height: 100 },
			{ txid: f.conflict.getId(), height: 155 }
		]);
		expect(await read()).to.deep.equal([
			{
				inputIndex: 1,
				outcome: 'conflict',
				conflictTxid: f.conflict.getId(),
				height: 155,
				depth: 6
			}
		]);
		// The read reported through the verdict and latched it.
		expect(
			events.filter((e) => e.event === 'splice:input-conflict')
		).to.have.length(1);
		expect(await read()).to.have.length(1);
		expect(
			events.filter((e) => e.event === 'splice:input-conflict')
		).to.have.length(1);
		backend.failHistory = true;
		let failed = undefined as Error | undefined;
		await read().catch((err: Error) => {
			failed = err;
		});
		expect(failed?.message).to.equal('connection reset');
		// A parent the server names wrongly is no answer either.
		backend.failHistory = false;
		const liar = makeCoin().tx;
		(backend as unknown as { txs: Map<string, Buffer> }).txs.set(
			f.coin.getId(),
			liar.toBuffer()
		);
		watcher.unwatchSpliceInputs(channelId);
		watch(f, true);
		failed = undefined as Error | undefined;
		await read().catch((err: Error) => {
			failed = err;
		});
		expect(failed?.message).to.match(/names no output/);
	});

	it('a first read overtaken by a header answers not-ready: its stale verdict recorded nothing', async () => {
		const f = fixture();
		const events = watch(f, true);
		backend.block(160);
		await tick();
		backend.setHistory(f.scriptHash, [
			{ txid: f.coin.getId(), height: 100 },
			{ txid: f.conflict.getId(), height: 155 }
		]);
		// A header lands while the read is between its awaits, without the
		// per-block pass it would start.
		const history = backend.getScriptHashHistory.bind(backend);
		backend.getScriptHashHistory = async (
			sh: string
		): Promise<Array<{ txid: string; height: number }>> => {
			const h = await history(sh);
			(watcher as unknown as { tipObservation: number }).tipObservation++;
			return h;
		};
		const answer = await watcher.readSpliceInputsNow(
			channelId,
			f.splice.getId()
		);
		// The verdict went out stale, so the node took nothing from it: the
		// read is no answer the startup wait may release on.
		expect(
			events
				.filter((e) => e.event === 'splice:input-conflict')
				.map((e) => e.args[e.args.length - 1])
		).to.deep.equal([false]);
		expect(answer).to.deep.equal([{ inputIndex: 1, outcome: 'not-ready' }]);
		// Read again on the same tip, current: the conflict, as before.
		backend.getScriptHashHistory = history;
		expect(
			await watcher.readSpliceInputsNow(channelId, f.splice.getId())
		).to.deep.equal([
			{
				inputIndex: 1,
				outcome: 'conflict',
				conflictTxid: f.conflict.getId(),
				height: 155,
				depth: 6
			}
		]);

		// The same below the verdict's depth: a seen report a header overtook
		// is no answer either.
		const g = fixture();
		const seenEvents = watch(g, true);
		backend.setHistory(g.scriptHash, [
			{ txid: g.coin.getId(), height: 100 },
			{ txid: g.conflict.getId(), height: 158 }
		]);
		backend.getScriptHashHistory = async (
			sh: string
		): Promise<Array<{ txid: string; height: number }>> => {
			const h = await history(sh);
			(watcher as unknown as { tipObservation: number }).tipObservation++;
			return h;
		};
		expect(
			await watcher.readSpliceInputsNow(channelId, g.splice.getId())
		).to.deep.equal([{ inputIndex: 1, outcome: 'not-ready' }]);
		expect(
			seenEvents
				.filter((e) => e.event === 'splice:input-conflict-seen')
				.map((e) => e.args[e.args.length - 1])
		).to.deep.equal([false]);
		backend.getScriptHashHistory = history;
		expect(
			await watcher.readSpliceInputsNow(channelId, g.splice.getId())
		).to.deep.equal([
			{
				inputIndex: 1,
				outcome: 'conflict',
				conflictTxid: g.conflict.getId(),
				height: 158,
				depth: 3
			}
		]);
	});

	it('readSpliceInputConflict answers each state with its precedence, follows any confirmed spender, and finds the input from the conflict', async () => {
		const f = fixture();
		backend.block(200);
		await tick();
		const coinAt = { txid: f.coin.getId(), height: 100 };
		const read = (
			inputIndex?: number
		): ReturnType<ChainWatcher['readSpliceInputConflict']> =>
			watcher.readSpliceInputConflict(
				f.splice.toHex(),
				f.conflict.getId(),
				0,
				inputIndex
			);
		const cases: Array<
			[string, Array<{ txid: string; height: number }>, unknown]
		> = [
			[
				'splice confirmed, over a confirmed conflict',
				[
					coinAt,
					{ txid: f.splice.getId(), height: 199 },
					{ txid: f.conflict.getId(), height: 195 }
				],
				{ state: 'splice-confirmed', height: 199 }
			],
			[
				'a deep conflict, over the splice unconfirmed',
				[
					coinAt,
					{ txid: f.splice.getId(), height: 0 },
					{ txid: f.conflict.getId(), height: 195 }
				],
				{
					state: 'deep',
					conflictTxid: f.conflict.getId(),
					inputIndex: 1,
					height: 195,
					depth: 6
				}
			],
			[
				'a shallow conflict',
				[coinAt, { txid: f.conflict.getId(), height: 199 }],
				{
					state: 'shallow',
					conflictTxid: f.conflict.getId(),
					inputIndex: 1,
					height: 199,
					depth: 2
				}
			],
			[
				'the splice unconfirmed, over the conflict unconfirmed',
				[
					coinAt,
					{ txid: f.splice.getId(), height: 0 },
					{ txid: f.conflict.getId(), height: 0 }
				],
				{ state: 'splice-seen' }
			],
			[
				'the conflict unconfirmed',
				[coinAt, { txid: f.conflict.getId(), height: 0 }],
				{ state: 'mempool' }
			],
			['neither', [coinAt], { state: 'absent' }]
		];
		for (const [label, history, want] of cases) {
			backend.setHistory(f.scriptHash, history);
			expect(await read(1), label).to.deep.equal(want);
		}
		// Another confirmed spender of the outpoint counts; a same-script
		// transaction that spends something else does not.
		const other = spendOf(f.coin.getId(), 0);
		const sameScript = spendOf(crypto.randomBytes(32).toString('hex'), 0);
		backend.setTx(other, sameScript);
		backend.setHistory(f.scriptHash, [
			coinAt,
			{ txid: sameScript.getId(), height: 190 },
			{ txid: other.getId(), height: 196 }
		]);
		expect(await read(1)).to.deep.equal({
			state: 'shallow',
			conflictTxid: other.getId(),
			inputIndex: 1,
			height: 196,
			depth: 5
		});
		// Without an input index, or naming the shared input, the conflict
		// itself names it.
		backend.setHistory(f.scriptHash, [
			coinAt,
			{ txid: f.conflict.getId(), height: 195 }
		]);
		for (const index of [undefined, 0]) {
			expect(await read(index)).to.include({ state: 'deep', inputIndex: 1 });
		}
		backend.failHistory = true;
		let failed = undefined as Error | undefined;
		await read(1).catch((err: Error) => {
			failed = err;
		});
		expect(failed?.message).to.equal('connection reset');
	});

	it('an adopted input whose parent the server does not give is raised once, then reported quietly; a later transport failure is raised as before', async () => {
		const f = fixture();
		(backend as unknown as { txs: Map<string, Buffer> }).txs.delete(
			f.coin.getId()
		);
		backend.setHistory(f.scriptHash, [{ txid: f.coin.getId(), height: 100 }]);
		const errors: Error[] = [];
		watcher.on('error', (e: Error) => errors.push(e));
		const quiet: unknown[][] = [];
		watcher.on('splice:input-parent-missing', (...args: unknown[]) =>
			quiet.push(args)
		);
		watcher.watchSpliceInput(channelId, f.splice.getId(), {
			txid: f.coin.getId(),
			vout: 0,
			inputIndex: 1,
			adopted: true
		});
		for (const h of [160, 161, 162]) {
			backend.block(h);
			await tick();
		}
		(watcher as unknown as { recheckAllWatches(): void }).recheckAllWatches();
		await tick();
		expect(errors.map((e) => e.message)).to.deep.equal([
			`no tx ${f.coin.getId()}`
		]);
		expect(quiet).to.have.length(3);
		expect((quiet[0][0] as Buffer).equals(channelId)).to.equal(true);
		expect(quiet[0].slice(1)).to.deep.equal([
			f.splice.getId(),
			1,
			f.coin.getId(),
			`no tx ${f.coin.getId()}`
		]);
		// The parent appears and is read; a transport failure after that is
		// no parent miss.
		backend.setTx(f.coin);
		backend.block(163);
		await tick();
		expect(errors).to.have.length(1);
		backend.failHistory = true;
		backend.block(164);
		await tick();
		expect(errors.map((e) => e.message)).to.deep.equal([
			`no tx ${f.coin.getId()}`,
			'connection reset'
		]);
		expect(quiet).to.have.length(3);
	});

	it('readSpliceInputConflict rejects before the first header', async () => {
		const f = fixture();
		let failed = undefined as Error | undefined;
		await watcher
			.readSpliceInputConflict(f.splice.toHex(), f.conflict.getId(), 0, 1)
			.catch((err: Error) => {
				failed = err;
			});
		expect(failed?.message).to.equal('no chain tip yet');
	});

	it('a void drops queued transactions spending what it gave up, and nothing else', async () => {
		const parent = spendOf(crypto.randomBytes(32).toString('hex'), 0);
		const child = spendOf(parent.getId(), 0);
		const grandchild = spendOf(child.getId(), 0);
		const unrelated = spendOf(crypto.randomBytes(32).toString('hex'), 0);
		for (const tx of [child, grandchild, unrelated]) {
			cm.emit('broadcast:tx', tx.toBuffer());
		}
		await tick();
		const queue = (): string[] =>
			(
				watcher as unknown as { failedBroadcasts: Array<{ txidHex: string }> }
			).failedBroadcasts.map((q) => q.txidHex);
		expect(queue()).to.have.members([
			child.getId(),
			grandchild.getId(),
			unrelated.getId()
		]);
		cm.emit('broadcast:void', [parent.getId()]);
		expect(queue()).to.deep.equal([unrelated.getId()]);
	});
});
