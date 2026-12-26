/**
 * The one safe exit of a channel held on an adopted zero-conf splice that
 * can never confirm (issue #2248, part c).
 *
 * Part b2 refuses every force close of a held channel: every commitment its
 * row can build on its own funding spends the dead splice's output. Part a
 * kept, on the splice's entry, the peer's signatures over our commitment on
 * the funding the splice spent, at the adoption's commitment number. While
 * that number is still ours and the kept signatures cover the bytes, that
 * commitment is safe to publish: its secret never left, and one secret
 * revokes a number on every funding. Every close path then takes it; any
 * other case keeps the hold and says why.
 *
 * The channels run option_static_remotekey, option_anchors_zero_fee_htlc_tx
 * and option_zeroconf, every splice a real zero-conf adoption on both sides:
 * two channel managers back to back for the plan and the monitor, two nodes
 * over a loopback for the callers, the restarts and the reorg.
 */

import { expect } from 'chai';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import * as bitcoin from 'bitcoinjs-lib';
import * as ecc from '@bitcoinerlab/secp256k1';
import type { IChainBackend } from '../../src/lightning/chain/chain-watcher';
import { computeScriptHash } from '../../src/lightning/chain/chain-watcher';
import type { ChainAction } from '../../src/lightning/chain/types';
import {
	ChainActionType,
	CommitmentType,
	OutputType
} from '../../src/lightning/chain/types';
import { Channel } from '../../src/lightning/channel/channel';
import type { IChannelManagerConfig } from '../../src/lightning/channel/channel-manager';
import { ChannelManager } from '../../src/lightning/channel/channel-manager';
import type { IChannelState } from '../../src/lightning/channel/channel-state';
import {
	getPerCommitmentPoint,
	previousFundingView
} from '../../src/lightning/channel/channel-helpers';
import { signRemoteCommitment } from '../../src/lightning/channel/commitment-builder';
import {
	ChannelState,
	DEFAULT_CHANNEL_CONFIG,
	HtlcDirection,
	HtlcState
} from '../../src/lightning/channel/types';
import { Feature, FeatureFlags } from '../../src/lightning/features/flags';
import { FforState } from '../../src/lightning/ffor/types';
import { getPublicKey } from '../../src/lightning/crypto/ecdh';
import type { IChannelBasepoints } from '../../src/lightning/keys/derivation';
import type { ISigner } from '../../src/lightning/keys/signer';
import { encodeErrorMessage } from '../../src/lightning/message/error';
import { MessageType } from '../../src/lightning/message/types';
import { LightningNode } from '../../src/lightning/node/lightning-node';
import type {
	ILightningError,
	IStructuredLog
} from '../../src/lightning/node/types';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { makeNodeConfig } from './helpers/loopback-nodes';
import { writableState } from './helpers/writable-state';
import { COMMIT_ALL } from './helpers/channel-persistence';

bitcoin.initEccLib(ecc);

const tick = (ms = 40): Promise<void> => new Promise((r) => setTimeout(r, ms));
const display = (b: Buffer): string => Buffer.from(b).reverse().toString('hex');
const sha = (b: Buffer): Buffer =>
	crypto.createHash('sha256').update(b).digest();
const TAG = 'splice-adopted-conflict-exit';

// ─────────────── Fixtures ───────────────

function makeSeed(id: number): Buffer {
	return crypto
		.createHash('sha256')
		.update(Buffer.from(`${TAG}-${id}`))
		.digest();
}

function makeBasepoints(seed: Buffer): IChannelBasepoints {
	const keys: Buffer[] = [];
	for (let i = 0; i < 5; i++) {
		keys.push(
			crypto
				.createHash('sha256')
				.update(seed)
				.update(Buffer.from([i]))
				.digest()
		);
	}
	return {
		fundingPubkey: getPublicKey(keys[0]),
		revocationBasepoint: getPublicKey(keys[1]),
		paymentBasepoint: getPublicKey(keys[2]),
		delayedPaymentBasepoint: getPublicKey(keys[3]),
		htlcBasepoint: getPublicKey(keys[4]),
		firstPerCommitmentPoint: Buffer.alloc(33)
	};
}

function makeConfig(seedId: number): IChannelManagerConfig {
	const seed = makeSeed(seedId);
	return {
		localConfig: { ...DEFAULT_CHANNEL_CONFIG },
		localBasepoints: makeBasepoints(seed),
		localPerCommitmentSeed: makeSeed(seedId + 100),
		localFundingPrivkey: crypto
			.createHash('sha256')
			.update(seed)
			.update(Buffer.from([0]))
			.digest(),
		htlcBasepointSecret: crypto
			.createHash('sha256')
			.update(seed)
			.update(Buffer.from([4]))
			.digest(),
		persistence: COMMIT_ALL
	};
}

interface IWallet {
	walletInput: {
		prevTx: Buffer;
		prevOutputIndex: number;
		value: bigint;
		sequence: number;
		signWitness: (
			tx: bitcoin.Transaction,
			inputIndex: number,
			value: bigint
		) => Buffer[];
	};
	changeScript: Buffer;
	parent: bitcoin.Transaction;
	script: Buffer;
}

/** A P2WPKH wallet coin spliced in, signed by a key the test holds. */
function spliceInWallet(amountSats: bigint, tag: string): IWallet {
	const priv = crypto.createHash('sha256').update(`${TAG}-${tag}`).digest();
	const pub = Buffer.from(ecc.pointFromScalar(priv, true)!);
	const script = bitcoin.payments.p2wpkh({ pubkey: pub }).output!;
	const scriptCode = bitcoin.payments.p2pkh({ pubkey: pub }).output!;
	const value = amountSats + 100_000n;
	const parent = new bitcoin.Transaction();
	parent.version = 2;
	parent.addInput(crypto.randomBytes(32), 0);
	parent.addOutput(script, Number(value));
	return {
		walletInput: {
			prevTx: parent.toBuffer(),
			prevOutputIndex: 0,
			value,
			sequence: 0xfffffffd,
			signWitness: (tx, inputIndex, inputValue): Buffer[] => {
				const digest = tx.hashForWitnessV0(
					inputIndex,
					scriptCode,
					Number(inputValue),
					bitcoin.Transaction.SIGHASH_ALL
				);
				return [
					bitcoin.script.signature.encode(
						Buffer.from(ecc.sign(digest, priv)),
						bitcoin.Transaction.SIGHASH_ALL
					),
					pub
				];
			}
		},
		changeScript: script,
		parent,
		script
	};
}

/**
 * option_static_remotekey, option_anchors_zero_fee_htlc_tx, option_zeroconf;
 * without anchors only where a case needs HTLC transactions that pay a fee.
 */
function anchorsZeroConf(base: Buffer | null, anchors = true): Buffer {
	const flags = base ? FeatureFlags.fromBuffer(base) : new FeatureFlags();
	flags.setOptional(Feature.ZERO_CONF);
	if (anchors) flags.setOptional(Feature.ANCHOR_ZERO_FEE_HTLC);
	else {
		flags.clearBit(Feature.ANCHOR_ZERO_FEE_HTLC);
		flags.clearBit(Feature.ANCHOR_ZERO_FEE_HTLC + 1);
	}
	flags.setOptional(Feature.STATIC_REMOTE_KEY);
	return flags.toBuffer();
}

/** The earlier funding's output index, apart from the splice's own. */
const F0_OUTPUT_INDEX = 1;

const DEST = bitcoin.payments.p2wpkh({ pubkey: Buffer.alloc(33, 2) }).output!;

/** Section 3's core text C. */
function core(
	spliceTxid: string,
	c: { txid: string; inputIndex: number; height: number }
): string {
	return (
		`the funding transaction ${spliceTxid} can never confirm: its input ` +
		`${c.inputIndex} was spent by ${c.txid} at height ${c.height}`
	);
}

/** b2's force close refusal with section 5's reason appended. */
function refusal(C: string, earlier: string, why: string): string {
	return (
		`Cannot force close: ${C}, so a commitment on it cannot be mined; ` +
		`no commitment on the earlier funding ${earlier} is safe to publish (${why})`
	);
}

const WHY = {
	later: 'a later commitment was signed after the adoption',
	notKept: 'its signature was not kept (adopted before this version)',
	earlier: 'an earlier splice is still unconfirmed',
	notCovered: 'the kept signatures do not cover the commitment'
};

function signerOf(m: ChannelManager, ch: Channel): ISigner {
	return (
		m as unknown as { signerFor(c: Channel, h: boolean): ISigner }
	).signerFor(ch, true);
}

/** The commitment a plan or close action list carries. */
function commitmentOf(actions: Array<{ type: string }>): bitcoin.Transaction {
	const a = actions.find((x) => x.type === 'BROADCAST_TX') as
		| { tx: Buffer }
		| undefined;
	expect(a, 'a commitment broadcast').to.not.equal(undefined);
	return bitcoin.Transaction.fromBuffer(a!.tx);
}

const spends = (
	tx: bitcoin.Transaction,
	txidDisplay: string,
	vout?: number
): boolean =>
	tx.ins.some(
		(i) =>
			display(Buffer.from(i.hash)) === txidDisplay &&
			(vout === undefined || i.index === vout)
	);

/** Every transaction a list of chain actions hands out. */
function txsOf(actions: ChainAction[]): bitcoin.Transaction[] {
	const out: bitcoin.Transaction[] = [];
	for (const a of actions) {
		if (
			a.type === ChainActionType.BROADCAST_TX ||
			a.type === ChainActionType.FEE_BUMP_AND_BROADCAST
		) {
			out.push(bitcoin.Transaction.fromBuffer((a as { tx: Buffer }).tx));
		}
	}
	return out;
}

/** The peer's signature in a second-level HTLC transaction's witness. */
function remoteSigOf(tx: bitcoin.Transaction): Buffer {
	return Buffer.from(
		bitcoin.script.signature.decode(tx.ins[0].witness[1]).signature
	);
}

// ─────────────── Two channel managers back to back ───────────────

type Side = 'o' | 'a';

interface IWireMessage {
	from: Side;
	type: number;
	payload: Buffer;
}

/** A FIFO wire: each direction keeps its order, as on a socket. */
class Wire {
	log: IWireMessage[] = [];
	dropped: IWireMessage[] = [];
	drop: (m: IWireMessage) => boolean = () => false;
	private queue: IWireMessage[] = [];
	private delivering = false;
	constructor(private readonly deliver: (m: IWireMessage) => void) {}
	send(m: IWireMessage): void {
		if (this.drop(m)) {
			this.dropped.push(m);
			return;
		}
		this.queue.push(m);
		if (this.delivering) return;
		this.delivering = true;
		try {
			while (this.queue.length > 0) {
				const next = this.queue.shift()!;
				this.log.push(next);
				this.deliver(next);
			}
		} finally {
			this.delivering = false;
		}
	}
}

interface IPair {
	om: ChannelManager;
	am: ChannelManager;
	oCh: Channel;
	aCh: Channel;
	id: Buffer;
	f0Txid: Buffer;
	wire: Wire;
}

function pair(seed: number, anchors = true): IPair {
	const oc = makeConfig(seed);
	const ac = makeConfig(seed + 1);
	const op = oc.localBasepoints.fundingPubkey.toString('hex');
	const ap = ac.localBasepoints.fundingPubkey.toString('hex');
	const om = new ChannelManager(oc);
	const am = new ChannelManager(ac);
	om.on('error', () => {});
	am.on('error', () => {});
	const wire = new Wire((m) =>
		m.from === 'o'
			? am.handleMessage(op, m.type, m.payload)
			: om.handleMessage(ap, m.type, m.payload)
	);
	om.on('message:outbound', (peer: string, type: number, payload: Buffer) => {
		if (peer === ap) wire.send({ from: 'o', type, payload });
	});
	am.on('message:outbound', (peer: string, type: number, payload: Buffer) => {
		if (peer === op) wire.send({ from: 'a', type, payload });
	});
	const oCh = om.openChannel(ap, 1_000_000n);
	const f0Txid = crypto.randomBytes(32);
	om.createFunding(oCh, f0Txid, F0_OUTPUT_INDEX, crypto.randomBytes(64));
	const id = oCh.getChannelId()!;
	om.handleFundingConfirmed(id);
	am.handleFundingConfirmed(id);
	const aCh = am.getChannelsByPeer(op)[0];
	for (const ch of [oCh, aCh]) {
		writableState(ch).channelType = anchorsZeroConf(
			ch.getFullState().channelType,
			anchors
		);
		writableState(ch).minimumDepth = 0;
	}
	return { om, am, oCh, aCh, id, f0Txid, wire };
}

/** The force-close plan's commitment; the plan must be accepted. */
function planTx(ch: Channel, signer: ISigner): bitcoin.Transaction {
	const plan = ch.prepareForceClose(signer);
	expect(plan.ok, plan.ok ? '' : plan.error).to.equal(true);
	return bitcoin.Transaction.fromBuffer(
		(plan as { commitmentTx: Buffer }).commitmentTx
	);
}

function planError(ch: Channel, m: ChannelManager): string {
	const plan = ch.prepareForceClose(signerOf(m, ch));
	expect(plan.ok, 'refused').to.equal(false);
	return (plan as { error: string }).error;
}

interface ISetup {
	p: IPair;
	preB: Buffer;
	preC: Buffer;
	/** Each side's commitment on the earlier funding, just before the splice. */
	openerF0: bitcoin.Transaction;
	acceptorF0: bitcoin.Transaction;
	/** The peer's HTLC signatures each side held before the splice. */
	openerHtlcSigs: Buffer[];
	acceptorHtlcSigs: Buffer[];
	/** The adopted splice, display order. */
	spliceTxid: string;
}

function spliceIn(p: IPair, amountSats: bigint, tag: string): void {
	const q = p.om.initiateQuiescence(p.id);
	expect(q.ok, q.ok ? '' : q.error).to.equal(true);
	const wallet = spliceInWallet(amountSats, tag);
	p.oCh.setSpliceInInputs([wallet.walletInput], wallet.changeScript);
	const sp = p.om.initiateSplice(p.id, amountSats, 253);
	expect(sp.ok, sp.ok ? '' : sp.error).to.equal(true);
	for (const ch of [p.oCh, p.aCh]) {
		expect(ch.getFullState().state, 'adopted at zero confirmations').to.equal(
			ChannelState.NORMAL
		);
	}
}

/**
 * A pair with HTLC A settled (both sides hold a balance), B offered by the
 * opener and C by the acceptor left committed, across a real zero-conf
 * splice-in of 100,000 sat by the opener that both sides adopted.
 */
function setup(seed: number, anchors = true): ISetup {
	const p = pair(seed, anchors);
	const preA = crypto.randomBytes(32);
	expect(
		p.om.addHtlc(
			p.id,
			20_000_000n,
			sha(preA),
			500_000,
			crypto.randomBytes(1366)
		).ok
	).to.equal(true);
	expect(p.am.fulfillHtlc(p.id, 0n, preA).ok).to.equal(true);
	const preB = crypto.randomBytes(32);
	expect(
		p.om.addHtlc(
			p.id,
			30_000_000n,
			sha(preB),
			500_100,
			crypto.randomBytes(1366)
		).ok
	).to.equal(true);
	const preC = crypto.randomBytes(32);
	expect(
		p.am.addHtlc(p.id, 5_000_000n, sha(preC), 500_200, crypto.randomBytes(1366))
			.ok
	).to.equal(true);
	const openerF0 = planTx(p.oCh, signerOf(p.om, p.oCh));
	const acceptorF0 = planTx(p.aCh, signerOf(p.am, p.aCh));
	const openerHtlcSigs = p.oCh
		.getFullState()
		.remoteHtlcSignatures.map((s) => Buffer.from(s));
	const acceptorHtlcSigs = p.aCh
		.getFullState()
		.remoteHtlcSignatures.map((s) => Buffer.from(s));
	expect(openerHtlcSigs).to.have.length(2);
	spliceIn(p, 100_000n, `pair-${seed}`);
	for (const ch of [p.oCh, p.aCh]) {
		const s = ch.getFullState();
		expect(s.unconfirmedSpliceTxs).to.have.length(1);
		expect(s.fundingTxid!.equals(p.f0Txid)).to.equal(false);
		expect(s.unconfirmedSpliceTxs![0].previous!.localCommitmentNumber).to.equal(
			s.localCommitmentNumber
		);
	}
	return {
		p,
		preB,
		preC,
		openerF0,
		acceptorF0,
		openerHtlcSigs,
		acceptorHtlcSigs,
		spliceTxid: display(p.oCh.getFullState().fundingTxid!)
	};
}

/** The competing spend a hold records (b1 records it from the chain). */
const CONFLICT = {
	txid: crypto.randomBytes(32).toString('hex'),
	inputIndex: 1,
	height: 195
};

function hold(ch: Channel, index = 0): void {
	const entry = ch.getFullState().unconfirmedSpliceTxs![index];
	expect(
		ch.markAdoptedSpliceConflicted(display(entry.txid), CONFLICT)
	).to.equal(true);
	expect(ch.fundingConflict()).to.not.equal(null);
}

/** The kept record of entry `index`, writable. */
function keptOf(
	ch: Channel,
	index = 0
): NonNullable<
	NonNullable<IChannelState['unconfirmedSpliceTxs']>[0]['previous']
> {
	return writableState(ch).unconfirmedSpliceTxs![index].previous!;
}

// ─────────────── Two nodes over a loopback ───────────────

/** A chain backend whose tip, history, transactions and refusals a test sets. */
class ChainBackend implements IChainBackend {
	private headerCbs: Array<(height: number) => void> = [];
	private history = new Map<string, Array<{ txid: string; height: number }>>();
	private txs = new Map<string, Buffer>();
	attempts: string[] = [];
	refuse: string | null = null;
	constructor(public tip = 0) {}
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
		if (this.tip > 0) cb(this.tip);
	}
	async subscribeToScriptHash(): Promise<void> {}
	async getScriptHashHistory(
		sh: string
	): Promise<Array<{ txid: string; height: number }>> {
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
	sent(): bitcoin.Transaction[] {
		return this.attempts.map((h) => bitcoin.Transaction.fromHex(h));
	}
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

interface INodes {
	alice: LightningNode;
	bob: LightningNode;
	backend: ChainBackend;
	storage?: SqliteStorage;
	dbPath?: string;
	seed: number;
	channelId: Buffer;
	/** The earlier funding, display order. */
	f0: string;
	splice: bitcoin.Transaction;
	spliceTxid: string;
	coin: IWallet;
	coinScriptHash: string;
	coinInputIndex: number;
	conflict: bitcoin.Transaction;
	/** Drop a message on its way, kept in `dropped`. */
	drop: (from: 'a' | 'b', type: number) => boolean;
	dropped: Array<{ from: 'a' | 'b'; type: number; payload: Buffer }>;
	errors: ILightningError[];
	logs: IStructuredLog[];
	channel: () => Channel;
	bobChannel: () => Channel;
	destroy: () => void;
}

function observe(n: INodes): void {
	n.alice.on('node:error', (e) => n.errors.push(e));
	n.alice.on('log', (l: IStructuredLog) => n.logs.push(l));
}

function route(n: INodes): void {
	const deliver = (m: {
		from: 'a' | 'b';
		type: number;
		payload: Buffer;
	}): void => {
		if (m.from === 'a')
			n.bob.handlePeerMessage(n.alice.getNodeId(), m.type, m.payload);
		else n.alice.handlePeerMessage(n.bob.getNodeId(), m.type, m.payload);
	};
	n.alice.on(
		'message:outbound',
		(pk: string, type: number, payload: Buffer) => {
			if (pk !== n.bob.getNodeId()) return;
			if (n.drop('a', type)) n.dropped.push({ from: 'a', type, payload });
			else deliver({ from: 'a', type, payload });
		}
	);
	n.bob.removeAllListeners('message:outbound');
	n.bob.on('message:outbound', (pk: string, type: number, payload: Buffer) => {
		if (pk !== n.alice.getNodeId()) return;
		if (n.drop('b', type)) n.dropped.push({ from: 'b', type, payload });
		else deliver({ from: 'b', type, payload });
	});
}

/**
 * Alice (with a chain backend at tip 200, and storage when asked) opens to
 * Bob with 300,000 sat pushed, both switch to anchors and zero-conf, and
 * Alice splices in a coin the test holds; both adopt.
 */
async function nodes(
	seed: number,
	o: { storage?: boolean } = {}
): Promise<INodes> {
	const backend = new ChainBackend(200);
	let storage: SqliteStorage | undefined;
	let dbPath: string | undefined;
	if (o.storage) {
		dbPath = path.join(
			fs.mkdtempSync(path.join(os.tmpdir(), `${TAG}-`)),
			'alice.sqlite'
		);
		storage = new SqliteStorage(dbPath);
		storage.open();
	}
	const alice = new LightningNode({
		...makeNodeConfig(TAG, seed, storage),
		chainBackend: backend
	});
	const bob = new LightningNode(makeNodeConfig(TAG, seed + 1));
	bob.on('node:error', () => {});
	const n = {
		alice,
		bob,
		backend,
		storage,
		dbPath,
		seed,
		drop: (): boolean => false,
		dropped: [],
		errors: [],
		logs: []
	} as unknown as INodes;
	observe(n);
	route(n);
	const opened = alice.openChannel(bob.getNodeId(), 1_000_000n, 300_000_000n);
	const f0Txid = crypto.randomBytes(32);
	const channelId = alice.createFunding(
		opened,
		f0Txid,
		F0_OUTPUT_INDEX,
		crypto.randomBytes(64)
	)!;
	alice.handleFundingConfirmed(channelId);
	bob.handleFundingConfirmed(channelId);
	await tick(60);
	const aCh = alice.getChannelManager().getChannel(channelId)!;
	const bCh = bob.getChannelManager().getChannel(channelId)!;
	for (const ch of [aCh, bCh]) {
		writableState(ch).channelType = anchorsZeroConf(
			ch.getFullState().channelType
		);
		writableState(ch).minimumDepth = 0;
	}
	const coin = spliceInWallet(100_000n, `nodes-${seed}`);
	const coinScriptHash = computeScriptHash(coin.script);
	backend.setTx(coin.parent);
	backend.setHistory(coinScriptHash, [
		{ txid: coin.parent.getId(), height: 100 }
	]);
	const am = alice.getChannelManager();
	const q = am.initiateQuiescence(channelId);
	expect(q.ok, q.ok ? '' : q.error).to.equal(true);
	aCh.setSpliceInInputs([coin.walletInput], coin.changeScript);
	const sp = am.initiateSplice(channelId, 100_000n, 253);
	expect(sp.ok, sp.ok ? '' : sp.error).to.equal(true);
	await tick(80);
	for (const ch of [aCh, bCh]) {
		const s = ch.getFullState();
		expect(s.state, 'adopted at zero confirmations').to.equal(
			ChannelState.NORMAL
		);
		expect(s.unconfirmedSpliceTxs).to.have.length(1);
		expect(s.unconfirmedSpliceTxs![0].previous).to.not.equal(undefined);
	}
	const entry = aCh.getFullState().unconfirmedSpliceTxs![0];
	const splice = bitcoin.Transaction.fromHex(entry.txHex);
	const coinInputIndex = splice.ins.findIndex((i) =>
		Buffer.from(i.hash).equals(coin.parent.getHash())
	);
	expect(coinInputIndex).to.be.greaterThan(-1);
	const conflict = spendOf(coin.parent.getId(), 0);
	backend.setTx(splice, conflict);
	return Object.assign(n, {
		channelId,
		f0: display(f0Txid),
		splice,
		spliceTxid: splice.getId(),
		coin,
		coinScriptHash,
		coinInputIndex,
		conflict,
		channel: (): Channel => n.alice.getChannelManager().getChannel(channelId)!,
		bobChannel: (): Channel => n.bob.getChannelManager().getChannel(channelId)!,
		destroy: (): void => {
			n.alice.destroy();
			n.bob.destroy();
			try {
				n.storage?.close();
			} catch {
				/* closed already */
			}
		}
	});
}

/** The coin's history with the conflict at `height` (0: the mempool). */
function conflictAt(n: INodes, height: number): void {
	n.backend.setHistory(n.coinScriptHash, [
		{ txid: n.coin.parent.getId(), height: 100 },
		{ txid: n.conflict.getId(), height }
	]);
}

async function blocks(n: INodes, ...heights: number[]): Promise<void> {
	for (const h of heights) {
		n.backend.block(h);
		await tick(60);
	}
}

/** The full hold through the chain: the conflict seven deep at block 201. */
async function fullHold(n: INodes): Promise<string> {
	conflictAt(n, 195);
	await blocks(n, 201);
	expect(n.channel().fundingConflict(), 'the full hold').to.not.equal(null);
	return core(n.spliceTxid, {
		txid: n.conflict.getId(),
		inputIndex: n.coinInputIndex,
		height: 195
	});
}

function logsOf(n: INodes, action: string): IStructuredLog[] {
	return n.logs.filter((l) => l.action === action);
}

function codesOf(n: INodes, code: string): ILightningError[] {
	return n.errors.filter((e) => e.code === code);
}

function infoOf(n: INodes): ReturnType<LightningNode['listChannels']>[number] {
	return n.alice.listChannels().find((c) => c.channelId.equals(n.channelId))!;
}

/** The kept signatures deleted: an entry adopted before they were kept. */
function forgetKept(ch: Channel): void {
	const kept = keptOf(ch);
	delete kept.remoteCommitmentSignature;
	delete kept.remoteHtlcSignatures;
}

/**
 * What alice sent to the backend that spends the earlier funding, the
 * splice itself aside.
 */
function onEarlier(
	n: INodes,
	txs: bitcoin.Transaction[]
): bitcoin.Transaction[] {
	return txs.filter(
		(tx) => tx.getId() !== n.spliceTxid && spends(tx, n.f0, F0_OUTPUT_INDEX)
	);
}

function sentOnEarlier(n: INodes): bitcoin.Transaction[] {
	return onEarlier(n, n.backend.sent());
}

function sentOnSplice(n: INodes): bitcoin.Transaction[] {
	return n.backend.sent().filter((tx) => spends(tx, n.spliceTxid));
}

/** A closed row on the earlier funding: the state and the stamp. */
function expectClosedOnEarlier(n: INodes, label: string): void {
	const s = n.channel().getFullState();
	expect(s.state, label).to.equal(ChannelState.FORCE_CLOSED);
	expect(display(s.closeSpendsFundingTxid!), label).to.equal(n.f0);
	expect(s.closeSpendsSpliceTxid ?? null, label).to.equal(null);
}

type HtlcEntry = IChannelState['htlcs'] extends Map<string, infer E>
	? E
	: never;

/**
 * HTLCs the test puts on both rows, mirrored, out of the offerer's balance
 * on each, and Bob's signatures over Alice's commitment on the earlier
 * funding at the adoption's number for that HTLC set: what Bob would have
 * signed had they been committed before the splice. Each entry: Alice's
 * key, the amount, the hash and the expiry.
 */
function putAcrossSplice(
	n: INodes,
	htlcs: Array<{
		id: bigint;
		direction: HtlcDirection;
		amountMsat: bigint;
		paymentHash: Buffer;
		cltvExpiry: number;
	}>
): void {
	const a = writableState(n.channel());
	const b = writableState(n.bobChannel());
	for (const h of htlcs) {
		const entry = (direction: HtlcDirection): HtlcEntry =>
			({
				id: h.id,
				amountMsat: h.amountMsat,
				paymentHash: h.paymentHash,
				cltvExpiry: h.cltvExpiry,
				onionRoutingPacket: Buffer.alloc(1366),
				direction,
				state: HtlcState.COMMITTED
			}) as HtlcEntry;
		const offered = h.direction === HtlcDirection.OFFERED;
		a.htlcs.set(
			`${offered ? 'offered' : 'received'}-${h.id}`,
			entry(h.direction)
		);
		b.htlcs.set(
			`${offered ? 'received' : 'offered'}-${h.id}`,
			entry(offered ? HtlcDirection.RECEIVED : HtlcDirection.OFFERED)
		);
		if (offered) {
			a.localBalanceMsat -= h.amountMsat;
			b.remoteBalanceMsat -= h.amountMsat;
		} else {
			a.remoteBalanceMsat -= h.amountMsat;
			b.localBalanceMsat -= h.amountMsat;
		}
	}
	const kept = keptOf(n.channel());
	const bobView = previousFundingView(n.bobChannel().getFullState(), 0)!;
	const point = getPerCommitmentPoint(
		a.localPerCommitmentSeed,
		kept.localCommitmentNumber
	);
	const signed = signRemoteCommitment(
		bobView,
		signerOf(n.bob.getChannelManager(), n.bobChannel()),
		point,
		kept.localCommitmentNumber
	);
	kept.remoteCommitmentSignature = signed.signature;
	kept.remoteHtlcSignatures = signed.htlcSignatures;
	expect(
		n.alice.getChannelManager().fundingConflictExit(n.channelId),
		'the kept signatures cover the new HTLC set'
	).to.deep.equal({ exit: 'earlier-funding-close' });
}

/** Start alice again on her row, on the same backend. */
function restart(n: INodes): void {
	n.alice.destroy();
	n.storage!.close();
	n.bob.getChannelManager().handlePeerDisconnected(n.alice.getNodeId());
	const storage = new SqliteStorage(n.dbPath!);
	storage.open();
	n.storage = storage;
	n.alice = new LightningNode({
		...makeNodeConfig(TAG, n.seed, storage),
		chainBackend: n.backend
	});
	observe(n);
	route(n);
}

const persist = (n: INodes): void =>
	(n.alice as unknown as { persistChannel(id: Buffer): void }).persistChannel(
		n.channelId
	);

// ─────────────── x1 to x7 ───────────────

describe('An adopted zero-conf splice that can never confirm: the exit on the earlier funding (issue #2248, c)', function () {
	this.timeout(30_000);

	it('x1 A1: the close spends the earlier funding byte for byte, and the monitor claims every output with the kept signatures, an HTLC the peer fulfilled during the hold included', () => {
		const s = setup(2248_301);
		const { p } = s;
		hold(p.oCh);
		const L = p.oCh.getFullState().localCommitmentNumber;
		// The peer fulfils B during the hold: the preimage is taken, its
		// commitment_signed meets the warning, nothing is revoked.
		expect(p.am.fulfillHtlc(p.id, 1n, s.preB).ok).to.equal(true);
		expect(p.oCh.getFullState().htlcs.get('offered-1')!.state).to.equal(
			HtlcState.FULFILLED
		);
		expect(p.oCh.getFullState().localCommitmentNumber).to.equal(L);
		p.om.recordPreimage(sha(s.preC), s.preC);
		// A wallet that can bump: the anchor child is planned.
		p.om.setFundingProvider({
			selectFeeBumpInputs: async () => []
		} as unknown as Parameters<ChannelManager['setFundingProvider']>[0]);
		expect(p.om.fundingConflictExit(p.id)).to.deep.equal({
			exit: 'earlier-funding-close'
		});

		const closed = p.om.forceClose(p.id, DEST, 10);
		expect(closed.ok, closed.error ?? '').to.equal(true);
		const tx = commitmentOf(closed.actions);
		expect(tx.toHex(), 'the pre-splice commitment, byte for byte').to.equal(
			s.openerF0.toHex()
		);
		expect(spends(tx, display(p.f0Txid), F0_OUTPUT_INDEX)).to.equal(true);
		const st = p.oCh.getFullState();
		expect(st.state).to.equal(ChannelState.FORCE_CLOSED);
		expect(st.closeSpendsFundingTxid!.equals(p.f0Txid)).to.equal(true);
		expect(st.closeSpendsSpliceTxid ?? null).to.equal(null);
		expect(st.unconfirmedSpliceTxs![0].previous!.remoteCommitmentSignature).to
			.not.be.undefined;
		expect(
			p.oCh.getForceCloseBroadcastView()!.fundingTxid!.equals(p.f0Txid)
		).to.equal(true);
		const monitor = p.om.getMonitor(p.id)!;
		expect(monitor.getChannelState().fundingTxid!.equals(p.f0Txid)).to.equal(
			true
		);
		// The anchor child prices the parent off the earlier funding's value.
		const cpfp = (
			p.om as unknown as {
				_pendingCommitmentCpfp: Map<
					string,
					{ action: { commitmentTxid?: string; parentFeeSats?: bigint } }
				>;
			}
		)._pendingCommitmentCpfp.get(p.id.toString('hex'));
		expect(cpfp?.action.commitmentTxid).to.equal(tx.getId());
		const outTotal = tx.outs.reduce((t, o) => t + BigInt(o.value), 0n);
		expect(cpfp!.action.parentFeeSats).to.equal(1_000_000n - outTotal);

		// The close confirms: classified ours at the adoption's number, every
		// output tracked where it sits.
		const acts = p.om.handleFundingSpent(
			p.id,
			tx,
			300,
			DEST,
			10,
			undefined,
			undefined,
			bitcoin.networks.regtest,
			{ txid: display(p.f0Txid), outputIndex: F0_OUTPUT_INDEX }
		);
		const recorded = monitor.getFullState().commitmentBroadcast!;
		expect(recorded.commitmentType).to.equal(CommitmentType.OUR_COMMITMENT);
		expect(recorded.commitmentNumber).to.equal(L);
		// Our own commitment recorded on the earlier funding blocks nothing:
		// a close again rebuilds the same bytes.
		expect(p.om.fundingConflictExit(p.id)).to.deep.equal({
			exit: 'earlier-funding-close'
		});
		const again = p.om.forceClose(p.id, DEST, 10);
		expect(again.ok, again.error ?? '').to.equal(true);
		expect(commitmentOf(again.actions).getId()).to.equal(tx.getId());
		const vB = tx.outs.findIndex((o) => o.value === 30_000);
		const vC = tx.outs.findIndex((o) => o.value === 5_000);
		expect(vB).to.be.greaterThan(-1);
		expect(vC).to.be.greaterThan(-1);
		const tracked = monitor.getTrackedOutputs();
		expect(
			tracked.find((o) => o.outputType === OutputType.OFFERED_HTLC)
				?.outputIndex,
			'B, fulfilled during the hold, at its own index'
		).to.equal(vB);
		expect(
			tracked.find((o) => o.outputType === OutputType.RECEIVED_HTLC)
				?.outputIndex
		).to.equal(vC);
		expect(tracked.some((o) => o.outputType === OutputType.TO_LOCAL)).to.equal(
			true
		);

		// C by HTLC-success at once, B by timeout at its expiry, to_local
		// after the delay: each second-level spend carries the kept signature,
		// never the adopted funding's.
		const claims = [...txsOf(acts)];
		for (const h of [301, 302, 500_100, 500_101]) {
			claims.push(...txsOf(p.om.handleNewBlock(h)));
		}
		const live = p.oCh
			.getFullState()
			.remoteHtlcSignatures.map((x) => x.toString('hex'));
		const kept = s.openerHtlcSigs.map((x) => x.toString('hex'));
		const at = (vout: number): bitcoin.Transaction | undefined =>
			claims.find((c) => spends(c, tx.getId(), vout));
		const success = at(vC);
		expect(success, 'C claimed by HTLC-success').to.not.equal(undefined);
		expect(success!.ins[0].witness[3].equals(s.preC)).to.equal(true);
		const timeout = at(vB);
		expect(timeout, 'B claimed back by timeout').to.not.equal(undefined);
		expect(timeout!.locktime).to.equal(500_100);
		for (const second of [success!, timeout!]) {
			const sig = remoteSigOf(second).toString('hex');
			expect(kept).to.include(sig);
			expect(live).to.not.include(sig);
		}
	});

	it('x1 the acceptor too: its close spends the earlier funding byte for byte', () => {
		const s = setup(2248_303);
		const { p } = s;
		hold(p.aCh);
		const closed = p.am.forceClose(p.id, DEST, 10);
		expect(closed.ok, closed.error ?? '').to.equal(true);
		expect(commitmentOf(closed.actions).toHex()).to.equal(s.acceptorF0.toHex());
		expect(
			p.aCh.getFullState().closeSpendsFundingTxid!.equals(p.f0Txid)
		).to.equal(true);
	});

	it('x2 every refusal reason, on the opener and on the acceptor, each listed as what blocks the exit', () => {
		for (const [seed, side] of [
			[2248_311, 'o'],
			[2248_313, 'a']
		] as const) {
			const s = setup(seed);
			const { p } = s;
			const ch = side === 'o' ? p.oCh : p.aCh;
			const m = side === 'o' ? p.om : p.am;
			hold(ch);
			const C = core(s.spliceTxid, CONFLICT);
			const earlier = display(p.f0Txid);
			const kept = keptOf(ch);
			const blocked = (why: string): void => {
				expect(planError(ch, m), `${side}: ${why}`).to.equal(
					refusal(C, earlier, why)
				);
				expect(m.fundingConflictExit(p.id), `${side}: ${why}`).to.deep.equal({
					exit: 'none',
					blockedBy: why
				});
			};
			expect(m.fundingConflictExit(p.id)).to.deep.equal({
				exit: 'earlier-funding-close'
			});

			// The commitment signature, then one HTLC signature, not covering.
			const sig = kept.remoteCommitmentSignature!;
			const flipped = Buffer.from(sig);
			flipped[10] ^= 1;
			kept.remoteCommitmentSignature = flipped;
			blocked(WHY.notCovered);
			kept.remoteCommitmentSignature = sig;
			const htlcSig = kept.remoteHtlcSignatures![1];
			const flippedHtlc = Buffer.from(htlcSig);
			flippedHtlc[20] ^= 1;
			kept.remoteHtlcSignatures![1] = flippedHtlc;
			blocked(WHY.notCovered);
			kept.remoteHtlcSignatures![1] = htlcSig;

			// Signatures not kept, and no record at all.
			const htlcSigs = kept.remoteHtlcSignatures;
			delete kept.remoteCommitmentSignature;
			delete kept.remoteHtlcSignatures;
			blocked(WHY.notKept);
			kept.remoteCommitmentSignature = sig;
			kept.remoteHtlcSignatures = htlcSigs;
			const entry = writableState(ch).unconfirmedSpliceTxs![0];
			delete entry.previous;
			blocked(WHY.notKept);
			entry.previous = kept;

			// A later number: the secret for the kept one is out.
			const L = writableState(ch).localCommitmentNumber;
			writableState(ch).localCommitmentNumber = L + 1n;
			blocked(WHY.later);
			writableState(ch).localCommitmentNumber = L;

			// A state that admits no force close for any channel: the hold's
			// text alone. The never-broadcast refusal comes before the gate.
			const state = writableState(ch).state;
			writableState(ch).state = ChannelState.CLOSED;
			const closedText = `Cannot force close: ${C}, so a commitment on it cannot be mined`;
			expect(planError(ch, m)).to.equal(closedText);
			expect(m.fundingConflictExit(p.id)).to.deep.equal({
				exit: 'none',
				blockedBy: closedText
			});
			writableState(ch).state = state;
			writableState(ch).restoreRevokedRisk = true;
			const revoked =
				'Refusing to broadcast: the peer already holds the revocation for this commitment';
			expect(planError(ch, m)).to.equal(revoked);
			expect(m.fundingConflictExit(p.id)).to.deep.equal({
				exit: 'none',
				blockedBy: revoked
			});
			writableState(ch).restoreRevokedRisk = false;

			// The peer's commitment on the earlier funding recorded spending it.
			expect(m.fundingConflictExit(p.id)).to.deep.equal({
				exit: 'earlier-funding-close'
			});
			const theirs = side === 'o' ? s.acceptorF0 : s.openerF0;
			m.handleFundingSpent(
				p.id,
				theirs,
				0,
				DEST,
				10,
				undefined,
				undefined,
				bitcoin.networks.regtest,
				{ txid: earlier, outputIndex: F0_OUTPUT_INDEX }
			);
			const why = `the earlier funding is already spent by ${theirs.getId()}`;
			const closed = m.forceClose(p.id, DEST, 10);
			expect(closed.ok).to.equal(false);
			expect(closed.error).to.equal(refusal(C, earlier, why));
			expect(m.fundingConflictExit(p.id)).to.deep.equal({
				exit: 'none',
				blockedBy: why
			});
		}
	});

	it('x2 a real round after the adoption, and an earlier splice still unconfirmed, on both sides', () => {
		// A full update round: both sides moved past the kept number.
		const s = setup(2248_315);
		const { p } = s;
		expect(
			p.om.addHtlc(
				p.id,
				1_000_000n,
				sha(crypto.randomBytes(32)),
				500_300,
				crypto.randomBytes(1366)
			).ok
		).to.equal(true);
		const C = core(s.spliceTxid, CONFLICT);
		for (const [ch, m] of [
			[p.oCh, p.om],
			[p.aCh, p.am]
		] as const) {
			const st = ch.getFullState();
			expect(
				st.localCommitmentNumber >
					st.unconfirmedSpliceTxs![0].previous!.localCommitmentNumber
			).to.equal(true);
			hold(ch);
			expect(planError(ch, m)).to.equal(
				refusal(C, display(p.f0Txid), WHY.later)
			);
		}

		// A second zero-conf splice on top, the later one held: the funding it
		// spent is the first splice's output, not on chain.
		const t = setup(2248_317);
		spliceIn(t.p, 50_000n, 'second-2248_317');
		for (const [ch, m] of [
			[t.p.oCh, t.p.om],
			[t.p.aCh, t.p.am]
		] as const) {
			const entries = ch.getFullState().unconfirmedSpliceTxs!;
			expect(entries).to.have.length(2);
			hold(ch, 1);
			expect(planError(ch, m)).to.equal(
				refusal(
					core(display(entries[1].txid), CONFLICT),
					display(entries[0].txid),
					WHY.earlier
				)
			);
			// Without its record, the later entry says so first.
			const later = writableState(ch).unconfirmedSpliceTxs![1];
			const kept = later.previous;
			delete later.previous;
			expect(planError(ch, m)).to.equal(
				refusal(
					core(display(entries[1].txid), CONFLICT),
					display(entries[0].txid),
					WHY.notKept
				)
			);
			later.previous = kept;
		}
	});

	it("x2 a spend recorded on the splice's own output does not block the exit", () => {
		const s = setup(2248_319);
		const { p } = s;
		// The acceptor's commitment on the splice's output, seen in the
		// mempool by the opener before the hold.
		const theirs = planTx(p.aCh, signerOf(p.am, p.aCh));
		expect(spends(theirs, s.spliceTxid)).to.equal(true);
		hold(p.oCh);
		p.om.handleFundingSpent(
			p.id,
			theirs,
			0,
			DEST,
			10,
			undefined,
			undefined,
			bitcoin.networks.regtest,
			{
				txid: s.spliceTxid,
				outputIndex: p.oCh.getFullState().fundingOutputIndex
			}
		);
		expect(
			p.om.getMonitor(p.id)!.getFullState().commitmentBroadcast!.txid
		).to.equal(theirs.getId());
		expect(p.om.fundingConflictExit(p.id)).to.deep.equal({
			exit: 'earlier-funding-close'
		});
	});

	it('x5 the offset view after an add in flight: the opener closes on the earlier funding without it, the acceptor that revoked refuses', () => {
		const s = setup(2248_351);
		const { p } = s;
		// Our add D, the peer's revoke_and_ack taken, its commitment_signed
		// withheld: the opener is still at the kept number, the acceptor is not.
		p.wire.drop = (m): boolean =>
			m.from === 'a' && m.type === MessageType.COMMITMENT_SIGNED;
		expect(
			p.om.addHtlc(
				p.id,
				2_000_000n,
				sha(crypto.randomBytes(32)),
				500_400,
				crypto.randomBytes(1366)
			).ok
		).to.equal(true);
		const o = p.oCh.getFullState();
		const a = p.aCh.getFullState();
		expect(o.localCommitmentNumber).to.equal(
			o.unconfirmedSpliceTxs![0].previous!.localCommitmentNumber
		);
		expect(
			a.localCommitmentNumber >
				a.unconfirmedSpliceTxs![0].previous!.localCommitmentNumber
		).to.equal(true);
		hold(p.oCh);
		hold(p.aCh);
		const closed = p.om.forceClose(p.id, DEST, 10);
		expect(closed.ok, closed.error ?? '').to.equal(true);
		expect(commitmentOf(closed.actions).toHex(), 'live plus offsets').to.equal(
			s.openerF0.toHex()
		);
		expect(planError(p.aCh, p.am)).to.equal(
			refusal(core(s.spliceTxid, CONFLICT), display(p.f0Txid), WHY.later)
		);
	});

	it('x5 a row from before the add stamp: the fallback rebuild the kept signature covers is the one closed, and its view is kept', () => {
		const s = setup(2248_353);
		const { p } = s;
		p.wire.drop = (m): boolean =>
			m.from === 'a' && m.type === MessageType.COMMITMENT_SIGNED;
		const hash = sha(crypto.randomBytes(32));
		expect(
			p.om.addHtlc(p.id, 2_000_000n, hash, 500_400, crypto.randomBytes(1366)).ok
		).to.equal(true);
		const key = [...p.oCh.getFullState().htlcs.entries()].find(([, h]) =>
			h.paymentHash.equals(hash)
		)![0];
		// Written before addRemoteSigned existed: the first rebuild carries D.
		delete writableState(p.oCh).htlcs.get(key)!.addRemoteSigned;
		hold(p.oCh);
		const closed = p.om.forceClose(p.id, DEST, 10);
		expect(closed.ok, closed.error ?? '').to.equal(true);
		expect(commitmentOf(closed.actions).toHex()).to.equal(s.openerF0.toHex());
		const view = p.oCh.getForceCloseBroadcastView()!;
		expect(view.fundingTxid!.equals(p.f0Txid)).to.equal(true);
		expect(view.htlcs.get(key)!.addRemoteSigned, 'the rebuild closed').to.equal(
			false
		);
	});

	it('x5 an update_fee in flight: the kept HTLC signatures are asked at the rate they cover', () => {
		// Also on a channel without anchors, whose HTLC transactions pay a fee
		// at that rate (zero-fee anchors HTLC transactions carry none).
		for (const [seed, anchors] of [
			[2248_355, true],
			[2248_357, false]
		] as const) {
			const s = setup(seed, anchors);
			const { p } = s;
			p.wire.drop = (m): boolean =>
				m.type === MessageType.COMMITMENT_SIGNED ||
				m.type === MessageType.START_BATCH;
			const rate = p.oCh.getFullState().localConfig.feeratePerKw * 2;
			const fee = p.om.updateChannelFee(p.id, rate);
			expect(fee.ok, fee.ok ? '' : fee.error).to.equal(true);
			expect(p.aCh.getFullState().pendingFeeratePerKw).to.equal(rate);
			hold(p.aCh);
			const closed = p.am.forceClose(p.id, DEST, 10);
			expect(closed.ok, `anchors ${anchors}: ${closed.error ?? ''}`).to.equal(
				true
			);
			expect(commitmentOf(closed.actions).toHex()).to.equal(
				s.acceptorF0.toHex()
			);
		}
	});

	it('x3 the operator and the peer error close on the earlier funding, and refused each says why', async () => {
		// The operator.
		const n = await nodes(2248_321);
		await fullHold(n);
		expect(infoOf(n).fundingConflict).to.deep.include({
			exit: 'earlier-funding-close'
		});
		expect(infoOf(n).fundingConflict).to.not.have.property('exitBlockedBy');
		// The report's exit sentence follows the gate.
		const reported = codesOf(n, 'SPLICE_FUNDING_CONFLICT');
		expect(reported).to.have.length(1);
		expect(reported[0].message).to.include(
			`Our commitment on the earlier funding ${n.f0} is safe for this node to publish: ` +
				"a force close of this channel, the operator's or an automatic one, publishes it there, and the HTLCs on it are claimed on chain."
		);
		const closed = n.alice.forceCloseChannel(n.channelId, DEST);
		expect(closed.ok, closed.error ?? '').to.equal(true);
		await tick(60);
		expectClosedOnEarlier(n, 'operator');
		expect(sentOnEarlier(n).map((t) => t.getId())).to.include(
			closed.commitmentTxid
		);
		expect(sentOnSplice(n), 'nothing on the dead output').to.deep.equal([]);
		n.destroy();

		// Refused: the earlier funding kept no signatures.
		const r = await nodes(2248_323);
		const C2 = await fullHold(r);
		forgetKept(r.channel());
		const text = refusal(C2, r.f0, WHY.notKept);
		expect(r.alice.forceCloseChannel(r.channelId, DEST)).to.deep.equal({
			ok: false,
			error: text
		});
		expect(codesOf(r, 'FORCE_CLOSE_FAILED').map((e) => e.message)).to.include(
			text
		);
		expect(infoOf(r).fundingConflict).to.deep.include({
			exit: 'none',
			exitBlockedBy: WHY.notKept
		});
		expect(r.channel().getState()).to.equal(ChannelState.NORMAL);
		r.destroy();

		// The peer's error: the errored path closes on the earlier funding.
		const e = await nodes(2248_325);
		await fullHold(e);
		e.alice.handlePeerMessage(
			e.bob.getNodeId(),
			MessageType.ERROR,
			encodeErrorMessage({
				channelId: e.channelId,
				data: Buffer.from('internal error')
			})
		);
		await tick(60);
		expect(codesOf(e, 'CHANNEL_FAILED_FORCE_CLOSED')).to.have.length(1);
		expectClosedOnEarlier(e, 'peer error');
		expect(sentOnEarlier(e)).to.have.length.greaterThan(0);
		expect(sentOnSplice(e)).to.deep.equal([]);
		e.destroy();

		// Refused: the truth, the channel left ERRORED, nothing published.
		const f = await nodes(2248_327);
		const C4 = await fullHold(f);
		forgetKept(f.channel());
		f.alice.handlePeerMessage(
			f.bob.getNodeId(),
			MessageType.ERROR,
			encodeErrorMessage({
				channelId: f.channelId,
				data: Buffer.from('internal error')
			})
		);
		await tick(60);
		const failed = codesOf(f, 'CHANNEL_FAILED_FORCE_CLOSE_FAILED');
		expect(failed).to.have.length(1);
		expect(failed[0].message).to.include(refusal(C4, f.f0, WHY.notKept));
		expect(codesOf(f, 'CHANNEL_FAILED_FORCE_CLOSED')).to.deep.equal([]);
		expect(f.channel().getState()).to.equal(ChannelState.ERRORED);
		expect(sentOnEarlier(f)).to.deep.equal([]);
		expect(sentOnSplice(f)).to.deep.equal([]);
		f.destroy();
	});

	it('x3 each HTLC backstop closes on the earlier funding; refused, each holds with HTLC_DEADLINE_HELD', async () => {
		const cases = [
			{
				seed: 2248_331,
				code: 'HTLC_EXPIRY_FORCE_CLOSE',
				stage: (n: INodes): void =>
					putAcrossSplice(n, [
						{
							id: 77n,
							direction: HtlcDirection.OFFERED,
							amountMsat: 5_000_000n,
							paymentHash: crypto.randomBytes(32),
							cltvExpiry: 150
						}
					])
			},
			{
				seed: 2248_333,
				code: 'HTLC_CLAIM_FORCE_CLOSE',
				stage: (n: INodes): void => {
					const preimage = crypto.randomBytes(32);
					putAcrossSplice(n, [
						{
							id: 88n,
							direction: HtlcDirection.RECEIVED,
							amountMsat: 4_000_000n,
							paymentHash: sha(preimage),
							cltvExpiry: 204
						}
					]);
					(
						n.alice as unknown as { preimages: Map<string, Buffer> }
					).preimages.set(sha(preimage).toString('hex'), preimage);
				}
			},
			{
				seed: 2248_335,
				code: 'FORWARD_TIMEOUT_FORCE_CLOSE',
				stage: (n: INodes): void => {
					putAcrossSplice(n, [
						{
							id: 89n,
							direction: HtlcDirection.RECEIVED,
							amountMsat: 3_000_000n,
							paymentHash: crypto.randomBytes(32),
							cltvExpiry: 204
						}
					]);
					(
						n.alice as unknown as {
							forwardedHtlcs: Map<
								string,
								{ inChannelId: Buffer; inHtlcId: bigint }
							>;
						}
					).forwardedHtlcs.set(`${'ee'.repeat(32)}:offered-5`, {
						inChannelId: n.channelId,
						inHtlcId: 89n
					});
				}
			}
		];
		for (const c of cases) {
			const n = await nodes(c.seed);
			await fullHold(n);
			c.stage(n);
			await blocks(n, 202);
			expect(codesOf(n, c.code), c.code).to.have.length(1);
			expect(codesOf(n, 'HTLC_DEADLINE_HELD'), c.code).to.deep.equal([]);
			expectClosedOnEarlier(n, c.code);
			expect(sentOnEarlier(n), c.code).to.have.length.greaterThan(0);
			expect(sentOnSplice(n), c.code).to.deep.equal([]);
			n.destroy();
		}
		// Refused: the same three, the kept signatures gone.
		const r = await nodes(2248_337);
		await fullHold(r);
		for (const c of cases) c.stage(r);
		forgetKept(r.channel());
		await blocks(r, 202);
		const held = codesOf(r, 'HTLC_DEADLINE_HELD');
		expect(
			[
				...new Set(
					held.map((e) => /the (\w+) backstop is held/.exec(e.message)![1])
				)
			].sort()
		).to.deep.equal(cases.map((c) => c.code).sort());
		for (const e of held) {
			expect(e.message).to.include('(funding-conflict hold)');
			expect(e.message).to.include(
				`No commitment on the earlier funding ${r.f0} is safe for this node to publish`
			);
		}
		expect(r.channel().getState()).to.equal(ChannelState.NORMAL);
		expect(sentOnEarlier(r)).to.deep.equal([]);
		r.destroy();
	});

	it('x3 the stuck scan: the reestablish, errored and shutdown timeouts close on the earlier funding; refused, it skips and drops its trackers', async () => {
		const tracker = (n: INodes): Map<string, number> =>
			(n.alice as unknown as { _stuckChannelTracker: Map<string, number> })
				._stuckChannelTracker;
		const cases: Array<{
			seed: number;
			code: string;
			key: string;
			stage: (n: INodes) => void;
		}> = [
			{
				seed: 2248_341,
				code: 'REESTABLISH_TIMEOUT_FORCE_CLOSED',
				key: 'reestablish',
				stage: (n): void =>
					n.alice.getChannelManager().handlePeerDisconnected(n.bob.getNodeId())
			},
			{
				seed: 2248_343,
				code: 'ERRORED_TIMEOUT_FORCE_CLOSED',
				key: 'errored',
				stage: (n): void => {
					writableState(n.channel()).state = ChannelState.ERRORED;
				}
			},
			{
				seed: 2248_345,
				code: 'STUCK_CHANNEL_FORCE_CLOSED',
				key: 'stuck',
				stage: (n): void => {
					writableState(n.channel()).state = ChannelState.SHUTTING_DOWN;
				}
			}
		];
		for (const c of cases) {
			const n = await nodes(c.seed);
			await fullHold(n);
			c.stage(n);
			tracker(n).set(`${c.key}:${n.channelId.toString('hex')}`, -5_000);
			await blocks(n, 202);
			expect(codesOf(n, c.code), c.code).to.have.length(1);
			expect(codesOf(n, c.code)[0].message).to.match(/force-closing/);
			expectClosedOnEarlier(n, c.code);
			expect(sentOnEarlier(n), c.code).to.have.length.greaterThan(0);
			n.destroy();
		}

		// Refused: skipped, nothing claimed, the trackers dropped.
		const r = await nodes(2248_347);
		await fullHold(r);
		forgetKept(r.channel());
		r.alice.getChannelManager().handlePeerDisconnected(r.bob.getNodeId());
		const idHex = r.channelId.toString('hex');
		const keys = [`reestablish:${idHex}`, `errored:${idHex}`, `stuck:${idHex}`];
		for (const k of keys) tracker(r).set(k, -5_000);
		await blocks(r, 202);
		expect(keys.filter((k) => tracker(r).has(k))).to.deep.equal([]);
		expect(
			r.errors.filter((e) => /force-closing/.test(e.message))
		).to.deep.equal([]);
		expect(r.channel().getState()).to.equal(ChannelState.AWAITING_REESTABLISH);
		r.destroy();

		// Admitted, and the close still refused (a race): no close claimed,
		// said once for the hold, the tracker dropped, by each arm.
		for (const c of cases) {
			const q = await nodes(c.seed + 8);
			await fullHold(q);
			c.stage(q);
			const cm = q.alice.getChannelManager();
			cm.forceClose = (): ReturnType<ChannelManager['forceClose']> => ({
				ok: false,
				actions: [],
				error: 'raced'
			});
			const key = `${c.key}:${q.channelId.toString('hex')}`;
			tracker(q).set(key, -5_000);
			await blocks(q, 202);
			tracker(q).set(key, -5_000);
			await blocks(q, 203);
			expect(codesOf(q, c.code), c.code).to.deep.equal([]);
			const said = logsOf(q, 'stuck_close_refused_funding_conflict');
			expect(said, c.code).to.have.length(1);
			expect(said[0].data.code).to.equal(c.code);
			expect(tracker(q).has(key), c.code).to.equal(false);
			q.destroy();
		}
	});

	it('x3 rebroadcastClose, the re-drive, the startup CPFP rearm and rescueFforEpoch take the plan, and refused publish nothing on the dead output', async () => {
		// rebroadcastClose of the close on the earlier funding: the same bytes.
		const n = await nodes(2248_361);
		await fullHold(n);
		const closed = n.alice.forceCloseChannel(n.channelId, DEST);
		expect(closed.ok, closed.error ?? '').to.equal(true);
		const again = await n.alice.rebroadcastClose(n.channelId);
		expect(again.ok, again.error ?? '').to.equal(true);
		expect(again.txid).to.equal(closed.commitmentTxid);
		n.destroy();

		// rebroadcastClose of a close on the splice, refused: the reason.
		const r = await nodes(2248_363);
		writableState(r.channel()).state = ChannelState.FORCE_CLOSED;
		writableState(r.channel()).closeSpendsFundingTxid = Buffer.from(
			r.splice.getHash()
		);
		forgetKept(r.channel());
		const C = await fullHold(r);
		expect(await r.alice.rebroadcastClose(r.channelId)).to.deep.equal({
			ok: false,
			error: refusal(C, r.f0, WHY.notKept)
		});
		expect(sentOnSplice(r)).to.deep.equal([]);
		expect(sentOnEarlier(r)).to.deep.equal([]);
		r.destroy();

		// The startup CPFP rearm of a close on the splice, the hold read from
		// the row (no re-drive at a hold landing): the plan, its child priced
		// off the earlier funding, the monitor on its view.
		const c = await nodes(2248_365);
		const onSplice = c.alice.forceCloseChannel(c.channelId, DEST);
		expect(onSplice.ok, onSplice.error ?? '').to.equal(true);
		expect(
			display(c.channel().getFullState().closeSpendsFundingTxid!)
		).to.equal(c.spliceTxid);
		const hex = c.splice.getId();
		expect(
			c.channel().markAdoptedSpliceConflicted(hex, {
				txid: c.conflict.getId(),
				inputIndex: c.coinInputIndex,
				height: 195
			})
		).to.equal(true);
		const cm = c.alice.getChannelManager();
		const broadcasts: Buffer[] = [];
		cm.on('broadcast:tx', (tx: Buffer) => broadcasts.push(tx));
		cm.rearmCommitmentCpfp(c.channelId, 10, 5);
		await tick(80);
		const rearmed = broadcasts.map((b) => bitcoin.Transaction.fromBuffer(b));
		expect(onEarlier(c, rearmed)).to.have.length(1);
		expect(rearmed.filter((t) => spends(t, c.spliceTxid))).to.deep.equal([]);
		expectClosedOnEarlier(c, 'rearm');
		expect(
			cm.getMonitor(c.channelId)!.getChannelState().fundingTxid!.toString('hex')
		).to.equal(Buffer.from(c.f0, 'hex').reverse().toString('hex'));
		c.destroy();

		// rescueFforEpoch with the channel unreachable: the plan; refused, the
		// reason.
		for (const [seed, open] of [
			[2248_367, true],
			[2248_369, false]
		] as const) {
			const f = await nodes(seed);
			const C3 = await fullHold(f);
			if (!open) forgetKept(f.channel());
			f.alice.getChannelManager().handlePeerDisconnected(f.bob.getNodeId());
			(f.channel() as unknown as { getFforEpoch: () => unknown }).getFforEpoch =
				(): unknown => ({
					role: 'R',
					witnesses: [],
					state: FforState.ACTIVE,
					knownPreimages: []
				});
			const rescued = await f.alice.rescueFforEpoch(
				f.channelId.toString('hex'),
				{ forceCloseIfUnreachable: true, destinationScript: DEST }
			);
			if (open) {
				expect(rescued.action, rescued.error ?? '').to.equal('force-closed');
				expectClosedOnEarlier(f, 'rescue');
			} else {
				expect(rescued.action).to.equal('force-close-refused');
				expect(rescued.error).to.equal(refusal(C3, f.f0, WHY.notKept));
			}
			expect(sentOnSplice(f)).to.deep.equal([]);
			f.destroy();
		}
	});

	it('x6 a row force closed on the splice before the hold is re-driven onto the earlier funding when the hold lands; refused, the re-drive logs why', async () => {
		const n = await nodes(2248_371);
		const onSplice = n.alice.forceCloseChannel(n.channelId, DEST);
		expect(onSplice.ok, onSplice.error ?? '').to.equal(true);
		const before = n.backend.attempts.length;
		await fullHold(n);
		await tick(60);
		expectClosedOnEarlier(n, 'at the hold');
		expect(logsOf(n, 'splice_close_redriven')).to.have.length(1);
		const after = n.backend.sent().slice(before);
		expect(
			new Set(onEarlier(n, after).map((t) => t.getId())).size,
			'one commitment on the earlier funding'
		).to.equal(1);
		expect(after.filter((t) => spends(t, n.spliceTxid))).to.deep.equal([]);
		expect(infoOf(n).fundingConflict).to.deep.include({
			exit: 'earlier-funding-close'
		});
		expect(infoOf(n).fundingConflict).to.not.have.property('closeOnSplice');
		n.destroy();

		const r = await nodes(2248_373);
		expect(r.alice.forceCloseChannel(r.channelId, DEST).ok).to.equal(true);
		forgetKept(r.channel());
		await tick(60);
		const sentBefore = r.backend.attempts.length;
		const C = await fullHold(r);
		await tick(60);
		const refused = logsOf(r, 'splice_close_redrive_refused');
		expect(refused).to.have.length(1);
		expect(codesOf(r, 'SPLICE_FUNDING_CONFLICT')[0].message).to.include(
			`No commitment on the earlier funding ${r.f0} is safe for this node to publish`
		);
		expect(refused[0].data.error).to.equal(refusal(C, r.f0, WHY.notKept));
		expect(
			r.backend
				.sent()
				.slice(sentBefore)
				.filter((t) => spends(t, r.spliceTxid)),
			'nothing on the dead output after the hold'
		).to.deep.equal([]);
		expect(
			display(r.channel().getFullState().closeSpendsFundingTxid!)
		).to.equal(r.spliceTxid);
		expect(infoOf(r).fundingConflict).to.deep.include({
			closeOnSplice: true,
			exit: 'none',
			exitBlockedBy: WHY.notKept
		});
		r.destroy();
	});

	it('x6 and again when the hold is read from the row at a start', async () => {
		const n = await nodes(2248_375, { storage: true });
		// Force closed on the splice in a session that ended before any
		// monitor was written, the hold then recorded on the row.
		writableState(n.channel()).state = ChannelState.FORCE_CLOSED;
		writableState(n.channel()).closeSpendsFundingTxid = Buffer.from(
			n.splice.getHash()
		);
		expect(
			n.channel().markAdoptedSpliceConflicted(n.splice.getId(), {
				txid: n.conflict.getId(),
				inputIndex: n.coinInputIndex,
				height: 195
			})
		).to.equal(true);
		persist(n);
		conflictAt(n, 195);
		const before = n.backend.attempts.length;
		restart(n);
		await tick(400);
		expectClosedOnEarlier(n, 'at the start');
		const after = n.backend.sent().slice(before);
		expect(
			new Set(onEarlier(n, after).map((t) => t.getId())).size,
			'one commitment on the earlier funding'
		).to.equal(1);
		expect(after.filter((t) => spends(t, n.spliceTxid))).to.deep.equal([]);
		n.destroy();

		// The peer closed on the earlier funding while the node was down: the
		// restored watch reads it before the re-drive, which then publishes
		// nothing of ours there.
		const m = await nodes(2248_377, { storage: true });
		// Bob's own commitment on the earlier funding, from his kept record.
		const bobSigner = signerOf(m.bob.getChannelManager(), m.bobChannel());
		const bobEarlier = new Channel(
			previousFundingView(m.bobChannel().getFullState(), 0)!
		);
		bobEarlier.setSigner(bobSigner);
		const bobF0 = planTx(bobEarlier, bobSigner);
		expect(spends(bobF0, m.f0, F0_OUTPUT_INDEX)).to.equal(true);
		writableState(m.channel()).state = ChannelState.FORCE_CLOSED;
		writableState(m.channel()).closeSpendsFundingTxid = Buffer.from(
			m.splice.getHash()
		);
		expect(
			m.channel().markAdoptedSpliceConflicted(m.splice.getId(), {
				txid: m.conflict.getId(),
				inputIndex: m.coinInputIndex,
				height: 195
			})
		).to.equal(true);
		persist(m);
		conflictAt(m, 195);
		const leg = m.channel().getFullState().preSpliceSpendWatches![0];
		m.backend.setTx(bobF0);
		m.backend.setHistory(computeScriptHash(Buffer.from(leg.script, 'hex')), [
			{ txid: bobF0.getId(), height: 199 }
		]);
		const sentBefore = m.backend.attempts.length;
		restart(m);
		await tick(400);
		expect(
			m.alice.getChannelManager().getMonitor(m.channelId)!.getFullState()
				.commitmentBroadcast!.txid
		).to.equal(bobF0.getId());
		expect(
			onEarlier(m, m.backend.sent().slice(sentBefore)).filter(
				(t) => t.getId() !== bobF0.getId()
			),
			'nothing of ours on the earlier funding'
		).to.deep.equal([]);
		m.destroy();
	});

	it('x4 restarts between the plan and the broadcast, after it and after its confirmation: the view, the rearm and the claims stay on the earlier funding', async () => {
		const n = await nodes(2248_381, { storage: true });
		await fullHold(n);
		const preimage = crypto.randomBytes(32);
		putAcrossSplice(n, [
			{
				id: 66n,
				direction: HtlcDirection.OFFERED,
				amountMsat: 6_000_000n,
				paymentHash: crypto.randomBytes(32),
				cltvExpiry: 400
			},
			{
				id: 67n,
				direction: HtlcDirection.RECEIVED,
				amountMsat: 7_000_000n,
				paymentHash: sha(preimage),
				cltvExpiry: 420
			}
		]);
		const kept = keptOf(n.channel()).remoteHtlcSignatures!.map((x) =>
			x.toString('hex')
		);
		persist(n);

		// The plan applied, its broadcast refused by the backend.
		n.backend.refuse = 'connection refused';
		const closed = n.alice.forceCloseChannel(n.channelId, DEST);
		expect(closed.ok, closed.error ?? '').to.equal(true);
		const txid = closed.commitmentTxid!;
		await tick(60);
		n.backend.refuse = null;

		// Restart 1: the CPFP rearm sends the same commitment, its view the
		// earlier funding's.
		restart(n);
		await tick(400);
		expectClosedOnEarlier(n, 'restart 1');
		const view = n.alice.getChannelManager().getMonitor(n.channelId)!;
		expect(display(view.getChannelState().fundingTxid!)).to.equal(n.f0);
		const commitment = n.backend.sent().filter((t) => t.getId() === txid);
		expect(commitment.length, 'the same commitment again').to.be.greaterThan(1);

		// Restart 2: after the broadcast, the restored monitor on that view.
		restart(n);
		await tick(200);
		const restored = n.alice.getChannelManager().getMonitor(n.channelId)!;
		expect(display(restored.getChannelState().fundingTxid!)).to.equal(n.f0);
		expect(
			restored
				.getChannelState()
				.remoteHtlcSignatures.map((x: Buffer) => x.toString('hex'))
		).to.deep.equal(kept);

		// The close confirms; restart 3; the claims carry the kept signatures.
		const tx = commitment[0];
		n.alice
			.getChannelManager()
			.handleFundingSpent(
				n.channelId,
				tx,
				205,
				DEST,
				10,
				undefined,
				undefined,
				bitcoin.networks.regtest,
				{ txid: n.f0, outputIndex: F0_OUTPUT_INDEX }
			);
		await tick(40);
		restart(n);
		await tick(200);
		// The restored monitor builds the claims: the preimage learned now, the
		// offered HTLC's expiry reached now.
		const sentBefore = n.backend.attempts.length;
		n.alice.getChannelManager().recordPreimage(sha(preimage), preimage);
		await blocks(n, 206, 401);
		await tick(100);
		const claims = n.backend.sent().slice(sentBefore);
		const v66 = tx.outs.findIndex((o) => o.value === 6_000);
		const v67 = tx.outs.findIndex((o) => o.value === 7_000);
		const success = claims.find((c) => spends(c, txid, v67));
		expect(success, 'the received HTLC by HTLC-success').to.not.equal(
			undefined
		);
		expect(success!.ins[0].witness[3].equals(preimage)).to.equal(true);
		// The offered HTLC's timeout, held for its fee input on this node.
		const offered = n.alice
			.getChannelManager()
			.getMonitor(n.channelId)!
			.getTrackedOutputs()
			.find((o) => o.outputType === OutputType.OFFERED_HTLC)!;
		expect(offered.outputIndex).to.equal(v66);
		const timeout = bitcoin.Transaction.fromHex(offered.sweepTxHex!);
		expect(spends(timeout, txid, v66), 'the offered HTLC by timeout').to.equal(
			true
		);
		expect(timeout.locktime).to.equal(400);
		for (const second of [success!, timeout!]) {
			expect(kept).to.include(remoteSigOf(second).toString('hex'));
		}
		n.destroy();
	});

	it('x4 a restart before any monitor was written: the spend handler builds it on the earlier funding view, and its claims carry the kept signatures', async () => {
		const n = await nodes(2248_385, { storage: true });
		await fullHold(n);
		const preimage = crypto.randomBytes(32);
		putAcrossSplice(n, [
			{
				id: 67n,
				direction: HtlcDirection.RECEIVED,
				amountMsat: 7_000_000n,
				paymentHash: sha(preimage),
				cltvExpiry: 420
			}
		]);
		const kept = keptOf(n.channel()).remoteHtlcSignatures!.map((x) =>
			x.toString('hex')
		);
		persist(n);
		const closed = n.alice.forceCloseChannel(n.channelId, DEST);
		expect(closed.ok, closed.error ?? '').to.equal(true);
		await tick(60);
		const tx = n.backend
			.sent()
			.find((t) => t.getId() === closed.commitmentTxid)!;
		// The process ended before the monitor reached the disk.
		(
			n.storage as unknown as {
				db: { prepare(sql: string): { run(...a: unknown[]): unknown } };
			}
		).db
			.prepare('DELETE FROM chain_monitors WHERE channel_id = ?')
			.run(n.channelId.toString('hex'));
		restart(n);
		await tick(200);
		const cm = n.alice.getChannelManager();
		expect(cm.getMonitor(n.channelId), 'no monitor restored').to.equal(
			undefined
		);
		cm.recordPreimage(sha(preimage), preimage);
		const acts = cm.handleFundingSpent(
			n.channelId,
			tx,
			205,
			DEST,
			10,
			undefined,
			undefined,
			bitcoin.networks.regtest,
			{ txid: n.f0, outputIndex: F0_OUTPUT_INDEX }
		);
		const monitor = cm.getMonitor(n.channelId)!;
		expect(display(monitor.getChannelState().fundingTxid!)).to.equal(n.f0);
		expect(monitor.getFullState().commitmentBroadcast!.commitmentType).to.equal(
			CommitmentType.OUR_COMMITMENT
		);
		const v67 = tx.outs.findIndex((o) => o.value === 7_000);
		const claims = [...txsOf(acts), ...txsOf(cm.handleNewBlock(206))];
		const success = claims.find((c) => spends(c, tx.getId(), v67));
		expect(success, 'the received HTLC by HTLC-success').to.not.equal(
			undefined
		);
		expect(kept).to.include(remoteSigOf(success!).toString('hex'));
		n.destroy();
	});

	it('x5 the reorg race: the splice seen in a block lifts the hold and re-drives the close on the earlier funding onto the splice', async () => {
		const n = await nodes(2248_391);
		await fullHold(n);
		const closed = n.alice.forceCloseChannel(n.channelId, DEST);
		expect(closed.ok, closed.error ?? '').to.equal(true);
		expectClosedOnEarlier(n, 'closed');
		const before = n.backend.attempts.length;
		// Another txid in a block moves nothing.
		n.alice
			.getChainWatcher()!
			.emit('funding:seen', n.channelId, 'ab'.repeat(32), 205);
		await tick(40);
		expectClosedOnEarlier(n, 'another txid');
		// The chain takes the splice after all (the conflict's block reorged).
		n.alice
			.getChainWatcher()!
			.emit('funding:seen', n.channelId, n.spliceTxid, 205);
		await tick(60);
		expect(n.channel().fundingConflict(), 'lifted').to.equal(null);
		const s = n.channel().getFullState();
		expect(display(s.closeSpendsFundingTxid!)).to.equal(n.spliceTxid);
		const after = n.backend.sent().slice(before);
		expect(
			after.filter((t) => spends(t, n.spliceTxid, s.fundingOutputIndex))
		).to.have.length(1);
		expect(logsOf(n, 'splice_close_redriven')).to.have.length(1);
		expect(logsOf(n, 'adopted_conflict_cleared')).to.have.length(1);
		expect(n.channel().getForceCloseBroadcastView()).to.equal(null);

		// Reorged once more: the conflict held again, the close on the splice
		// re-driven onto the earlier funding, and that new close stands after
		// a lift on a mempool sighting, the earlier release gone with it.
		const node = n.alice as unknown as {
			holdAdoptedSplice(
				id: Buffer,
				t: string,
				c: { txid: string; inputIndex: number; height: number }
			): void;
			liftAdoptedSpliceConflict(id: Buffer, t: string, r: string): void;
		};
		node.holdAdoptedSplice(n.channelId, n.spliceTxid, {
			txid: n.conflict.getId(),
			inputIndex: n.coinInputIndex,
			height: 206
		});
		await tick(60);
		expectClosedOnEarlier(n, 'held again');
		const onEarlierAgain = onEarlier(n, n.backend.sent().slice(before));
		expect(onEarlierAgain).to.have.length.greaterThan(0);
		node.liftAdoptedSpliceConflict(n.channelId, n.spliceTxid, 'splice-seen');
		const again = await n.alice.rebroadcastClose(n.channelId);
		expect(again.ok, again.error ?? '').to.equal(true);
		expect(again.txid, 'the new close stands').to.equal(
			onEarlierAgain[0].getId()
		);
		expectClosedOnEarlier(n, 'after the rebroadcast');
		n.destroy();

		// A close already on the splice's output is what its sighting wants:
		// nothing re-driven.
		const m = await nodes(2248_393);
		const onSplice = m.alice.forceCloseChannel(m.channelId, DEST);
		expect(onSplice.ok, onSplice.error ?? '').to.equal(true);
		m.alice
			.getChainWatcher()!
			.emit('funding:seen', m.channelId, m.spliceTxid, 205);
		await tick(60);
		expect(logsOf(m, 'splice_close_redriven')).to.deep.equal([]);
		expect(
			display(m.channel().getFullState().closeSpendsFundingTxid!)
		).to.equal(m.spliceTxid);
		m.destroy();
	});

	it('x7 an offered HTLC absent from a confirmed close on the earlier funding fails its upstream off chain; one whose preimage the peer revealed settles instead', async () => {
		const n = await nodes(2248_395);
		await fullHold(n);
		// E, across the splice: on the close.
		const onClose = crypto.randomBytes(32);
		putAcrossSplice(n, [
			{
				id: 55n,
				direction: HtlcDirection.OFFERED,
				amountMsat: 9_000_000n,
				paymentHash: onClose,
				cltvExpiry: 600
			}
		]);
		const resigned = keptOf(n.channel());
		const lift = (
			n.alice as unknown as {
				liftAdoptedSpliceConflict(id: Buffer, t: string, r: string): void;
			}
		).liftAdoptedSpliceConflict.bind(n.alice);
		lift(n.channelId, n.spliceTxid, 'test');
		conflictAt(n, 0);
		expect(n.channel().fundingConflict()).to.equal(null);
		// D, added after the adoption: Bob revokes, his commitment_signed is
		// held back, so Alice is still at the kept number and D is on the
		// splice's output alone.
		n.drop = (from, type): boolean =>
			from === 'b' && type !== MessageType.REVOKE_AND_ACK;
		const hash = crypto.randomBytes(32);
		const added = n.alice
			.getChannelManager()
			.addHtlc(n.channelId, 8_000_000n, hash, 420, crypto.randomBytes(1366));
		expect(added.ok, added.error ?? '').to.equal(true);
		await tick(60);
		const st = n.channel().getFullState();
		const d = [...st.htlcs.values()].find((h) => h.paymentHash.equals(hash))!;
		expect(st.localCommitmentNumber).to.equal(
			st.unconfirmedSpliceTxs![0].previous!.localCommitmentNumber
		);
		expect(keptOf(n.channel()).remoteCommitmentSignature).to.equal(
			resigned.remoteCommitmentSignature
		);
		conflictAt(n, 195);
		await blocks(n, 202);
		expect(n.channel().fundingConflict(), 'held again').to.not.equal(null);
		const closed = n.alice.forceCloseChannel(n.channelId, DEST);
		expect(closed.ok, closed.error ?? '').to.equal(true);
		const tx = n.backend
			.sent()
			.find((t) => t.getId() === closed.commitmentTxid)!;
		expect(
			tx.outs.some((o) => o.value === 8_000),
			'D is not on the close'
		).to.equal(false);
		const cm = n.alice.getChannelManager();
		// Seen in the mempool only, at a tip past the irrevocable depth: not
		// a confirmation.
		cm.handleFundingSpent(
			n.channelId,
			tx,
			0,
			DEST,
			10,
			undefined,
			undefined,
			bitcoin.networks.regtest,
			{ txid: n.f0, outputIndex: F0_OUTPUT_INDEX }
		);
		cm.handleNewBlock(400);
		expect(
			(
				n.alice as unknown as {
					isOutgoingLegTerminallyFailed(k: string, h: Buffer): boolean;
				}
			).isOutgoingLegTerminallyFailed(
				`${n.channelId.toString('hex')}:offered-${d.id}`,
				hash
			),
			'a mempool sighting'
		).to.equal(false);
		cm.handleFundingSpent(
			n.channelId,
			tx,
			210,
			DEST,
			10,
			undefined,
			undefined,
			bitcoin.networks.regtest,
			{ txid: n.f0, outputIndex: F0_OUTPUT_INDEX }
		);
		const failed = (): boolean =>
			(
				n.alice as unknown as {
					isOutgoingLegTerminallyFailed(k: string, h: Buffer): boolean;
				}
			).isOutgoingLegTerminallyFailed(
				`${n.channelId.toString('hex')}:offered-${d.id}`,
				hash
			);
		cm.handleNewBlock(309);
		expect(failed(), 'not yet irrevocable').to.equal(false);
		cm.handleNewBlock(310);
		expect(failed(), 'absent from the irrevocable close').to.equal(true);
		expect(
			(
				n.alice as unknown as {
					isOutgoingLegTerminallyFailed(k: string, h: Buffer): boolean;
				}
			).isOutgoingLegTerminallyFailed(
				`${n.channelId.toString('hex')}:offered-55`,
				onClose
			),
			'E is on the close: its own output decides'
		).to.equal(false);
		// The peer revealed its preimage during the hold: it settles instead.
		(n.alice as unknown as { preimages: Map<string, Buffer> }).preimages.set(
			hash.toString('hex'),
			crypto.randomBytes(32)
		);
		expect(failed(), 'the preimage wins').to.equal(false);
		n.destroy();
	});

	// ─────────────── the diff review's pins ───────────────

	it('review-c 1: a close on the earlier funding stands after a lift on a mempool sighting; a rebroadcast resends it and keeps its view', async () => {
		const n = await nodes(2248_901);
		await fullHold(n);
		const closed = n.alice.forceCloseChannel(n.channelId, DEST);
		expect(closed.ok, closed.error ?? '').to.equal(true);
		expectClosedOnEarlier(n, 'closed');
		// The splice in a mempool again (the conflict's block reorged out, or
		// a lagging server): the hold lifts, and the splice is in no block.
		(
			n.alice as unknown as {
				liftAdoptedSpliceConflict(id: Buffer, t: string, r: string): void;
			}
		).liftAdoptedSpliceConflict(n.channelId, n.spliceTxid, 'splice-seen');
		expect(n.channel().fundingConflict(), 'lifted').to.equal(null);
		const before = n.backend.attempts.length;
		const again = await n.alice.rebroadcastClose(n.channelId);
		expect(again.ok, again.error ?? '').to.equal(true);
		expect(again.txid, 'the close on the network, again').to.equal(
			closed.commitmentTxid
		);
		expectClosedOnEarlier(n, 'after the rebroadcast');
		expect(
			display(n.channel().getForceCloseBroadcastView()!.fundingTxid!)
		).to.equal(n.f0);
		expect(
			n.backend
				.sent()
				.slice(before)
				.filter((t) => spends(t, n.spliceTxid))
		).to.deep.equal([]);
		n.destroy();
	});

	it('review-c 2: an offered HTLC on the close is never read absent because a same-hash HTLC took its output', async () => {
		const n = await nodes(2248_903);
		await fullHold(n);
		// E, across the splice: on the close.
		const hash = crypto.randomBytes(32);
		putAcrossSplice(n, [
			{
				id: 55n,
				direction: HtlcDirection.OFFERED,
				amountMsat: 9_000_000n,
				paymentHash: hash,
				cltvExpiry: 600
			}
		]);
		(
			n.alice as unknown as {
				liftAdoptedSpliceConflict(id: Buffer, t: string, r: string): void;
			}
		).liftAdoptedSpliceConflict(n.channelId, n.spliceTxid, 'test');
		conflictAt(n, 0);
		// D, another part of the same payment, added after the adoption with
		// the same amount and an earlier expiry; Bob revokes, his
		// commitment_signed held back, so D is on the splice's output alone.
		n.drop = (from, type): boolean =>
			from === 'b' && type !== MessageType.REVOKE_AND_ACK;
		const added = n.alice
			.getChannelManager()
			.addHtlc(n.channelId, 9_000_000n, hash, 420, crypto.randomBytes(1366));
		expect(added.ok, added.error ?? '').to.equal(true);
		await tick(60);
		const st = n.channel().getFullState();
		const d = [...st.htlcs.values()].find(
			(h) => h.paymentHash.equals(hash) && h.id !== 55n
		)!;
		expect(st.localCommitmentNumber).to.equal(
			st.unconfirmedSpliceTxs![0].previous!.localCommitmentNumber
		);
		conflictAt(n, 195);
		await blocks(n, 202);
		expect(n.channel().fundingConflict(), 'held again').to.not.equal(null);
		const closed = n.alice.forceCloseChannel(n.channelId, DEST);
		expect(closed.ok, closed.error ?? '').to.equal(true);
		const tx = n.backend
			.sent()
			.find((t) => t.getId() === closed.commitmentTxid)!;
		expect(
			tx.outs.filter((o) => o.value === 9_000),
			'one output for the hash: E'
		).to.have.length(1);
		const cm = n.alice.getChannelManager();
		cm.handleFundingSpent(
			n.channelId,
			tx,
			210,
			DEST,
			10,
			undefined,
			undefined,
			bitcoin.networks.regtest,
			{ txid: n.f0, outputIndex: F0_OUTPUT_INDEX }
		);
		cm.handleNewBlock(311);
		const offered = cm
			.getMonitor(n.channelId)!
			.getTrackedOutputs()
			.filter((o) => o.outputType === OutputType.OFFERED_HTLC);
		expect(offered, 'the one offered output').to.have.length(1);
		expect(offered[0].htlcId, 'attributed to E').to.equal(55n);
		// A monitor recorded before issue #2272 can name D here until the close
		// is reported to it again (issue #2345).
		offered[0].htlcId = d.id;
		expect(
			(
				n.alice as unknown as {
					isOutgoingLegTerminallyFailed(k: string, h: Buffer): boolean;
				}
			).isOutgoingLegTerminallyFailed(
				`${n.channelId.toString('hex')}:offered-55`,
				hash
			),
			"E's output is on the close: the peer can still claim it"
		).to.equal(false);
		n.destroy();
	});

	it('review-c 3: a closed row whose recorded mutual close spends the dead output closes on the earlier funding', () => {
		const s = setup(2248_905);
		const { p } = s;
		hold(p.oCh);
		const raw = writableState(p.oCh);
		raw.state = ChannelState.CLOSED;
		raw.lastCooperativeCloseTxHex = spendOf(
			s.spliceTxid,
			p.oCh.getFullState().fundingOutputIndex
		).toHex();
		expect(p.om.fundingConflictExit(p.id)).to.deep.equal({
			exit: 'earlier-funding-close'
		});
		const closed = p.om.forceClose(p.id, DEST, 10);
		expect(closed.ok, closed.error ?? '').to.equal(true);
		expect(commitmentOf(closed.actions).toHex()).to.equal(s.openerF0.toHex());
		expect(
			p.oCh.getFullState().closeSpendsFundingTxid!.equals(p.f0Txid)
		).to.equal(true);
		// A closed row with no recorded close, or one on a live output, still
		// admits none: the hold's text alone.
		const other = setup(2248_907);
		hold(other.p.oCh);
		writableState(other.p.oCh).state = ChannelState.CLOSED;
		expect(other.p.om.fundingConflictExit(other.p.id)).to.deep.include({
			exit: 'none'
		});
		writableState(other.p.oCh).lastCooperativeCloseTxHex = spendOf(
			display(other.p.f0Txid),
			F0_OUTPUT_INDEX
		).toHex();
		expect(
			other.p.om.fundingConflictExit(other.p.id),
			'a recorded close on an output the hold leaves alive'
		).to.deep.include({ exit: 'none' });
	});
});
