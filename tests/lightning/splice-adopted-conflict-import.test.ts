/**
 * The way out for a row held on an adopted zero-conf splice that can never
 * confirm, adopted before the earlier funding's record was kept (issue
 * #2248, part d).
 *
 * Part c opens the exit on the earlier funding from the record part a keeps
 * at the adoption. A row adopted before part a has none, and its exit stays
 * shut. The peer still holds its own signature over our commitment on that
 * funding, in the cache it keeps for retransmission: it exports it, and our
 * node imports it as the record part a would have written, once every input
 * of the bytes is pinned by a signature or a record of our own, or by the
 * operator, and part c's gate passes on it.
 *
 * The fixture is part c's pre-2248a row: a part a row with `previous`
 * deleted. The channels run option_static_remotekey,
 * option_anchors_zero_fee_htlc_tx and option_zeroconf, every splice a real
 * zero-conf adoption on both sides: two channel managers back to back for
 * the checks and the pins, two nodes over a loopback for the reads, the
 * write, the restarts and the re-drive.
 */

import { expect } from 'chai';
import crypto from 'crypto';
import sinon from 'sinon';
import fs from 'fs';
import os from 'os';
import path from 'path';
import * as bitcoin from 'bitcoinjs-lib';
import * as ecc from '@bitcoinerlab/secp256k1';
import type { IChainBackend } from '../../src/lightning/chain/chain-watcher';
import { computeScriptHash } from '../../src/lightning/chain/chain-watcher';
import type { ChainAction } from '../../src/lightning/chain/types';
import { ChainActionType, OutputType } from '../../src/lightning/chain/types';
import { Channel } from '../../src/lightning/channel/channel';
import type { IChannelManagerConfig } from '../../src/lightning/channel/channel-manager';
import { ChannelManager } from '../../src/lightning/channel/channel-manager';
import type { IChannelState } from '../../src/lightning/channel/channel-state';
import {
	getPerCommitmentPoint,
	previousFundingView
} from '../../src/lightning/channel/channel-helpers';
import { signRemoteCommitment } from '../../src/lightning/channel/commitment-builder';
import type {
	IEarlierSignatureExport,
	IEarlierSignatureOperatorValues
} from '../../src/lightning/channel/earlier-signature';
import {
	ChannelState,
	DEFAULT_CHANNEL_CONFIG,
	HtlcState
} from '../../src/lightning/channel/types';
import { Feature, FeatureFlags } from '../../src/lightning/features/flags';
import { getPublicKey } from '../../src/lightning/crypto/ecdh';
import type { IChannelBasepoints } from '../../src/lightning/keys/derivation';
import type { ISigner } from '../../src/lightning/keys/signer';
import { MessageType } from '../../src/lightning/message/types';
import { LightningNode } from '../../src/lightning/node/lightning-node';
import type {
	ILightningError,
	IStructuredLog
} from '../../src/lightning/node/types';
import { serializeChannelState } from '../../src/lightning/storage/serialization';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { makeNodeConfig } from './helpers/loopback-nodes';
import { writableState } from './helpers/writable-state';
import { COMMIT_ALL } from './helpers/channel-persistence';

bitcoin.initEccLib(ecc);

const tick = (ms = 40): Promise<void> => new Promise((r) => setTimeout(r, ms));
const display = (b: Buffer): string => Buffer.from(b).reverse().toString('hex');
const hex = (b: Buffer): string => Buffer.from(b).toString('hex');
const sha = (b: Buffer): Buffer =>
	crypto.createHash('sha256').update(b).digest();
const TAG = 'splice-adopted-conflict-import';

const IMPORT = 'Cannot import the earlier funding signature: ';
const EXPORT = 'Cannot export the earlier funding signature: ';
const F0_SATS = 1_000_000n;
const NOT_PINNED =
	'the split of the earlier funding is not pinned; give localOffsetMsat from your own records of the splice';
const notCovered = (L: bigint, n: bigint): string =>
	`no candidate earlier funding commitment at commitment number ${L} is covered by the signature (the export's signature is at commitment number ${n})`;
const NOT_KEPT = 'its signature was not kept (adopted before this version)';

// ─────────────── Fixtures (part c's) ───────────────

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

/** option_static_remotekey, option_anchors_zero_fee_htlc_tx, option_zeroconf. */
function anchorsZeroConf(base: Buffer | null): Buffer {
	const flags = base ? FeatureFlags.fromBuffer(base) : new FeatureFlags();
	flags.setOptional(Feature.ZERO_CONF);
	flags.setOptional(Feature.ANCHOR_ZERO_FEE_HTLC);
	flags.setOptional(Feature.STATIC_REMOTE_KEY);
	return flags.toBuffer();
}

/** The earlier funding's output index, apart from the splice's own. */
const F0_OUTPUT_INDEX = 1;

const DEST = bitcoin.payments.p2wpkh({ pubkey: Buffer.alloc(33, 2) }).output!;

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

type Side = 'o' | 'a';

interface IWireMessage {
	from: Side;
	type: number;
	payload: Buffer;
}

/** A FIFO wire: each direction keeps its order, as on a socket. */
class Wire {
	drop: (m: IWireMessage) => boolean = () => false;
	private queue: IWireMessage[] = [];
	private delivering = false;
	constructor(private readonly deliver: (m: IWireMessage) => void) {}
	send(m: IWireMessage): void {
		if (this.drop(m)) return;
		this.queue.push(m);
		if (this.delivering) return;
		this.delivering = true;
		try {
			while (this.queue.length > 0) this.deliver(this.queue.shift()!);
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

function pair(seed: number): IPair {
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
			ch.getFullState().channelType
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

interface ISetup {
	p: IPair;
	preB: Buffer;
	preC: Buffer;
}

/** A real zero-conf splice-in of `amountSats` by `by`, adopted by both. */
function spliceIn(
	p: IPair,
	amountSats: bigint,
	tag: string,
	by: Side = 'o'
): void {
	const [m, ch] = by === 'o' ? [p.om, p.oCh] : [p.am, p.aCh];
	const q = m.initiateQuiescence(p.id);
	expect(q.ok, q.ok ? '' : q.error).to.equal(true);
	const wallet = spliceInWallet(amountSats, tag);
	ch.setSpliceInInputs([wallet.walletInput], wallet.changeScript);
	const sp = m.initiateSplice(p.id, amountSats, 253);
	expect(sp.ok, sp.ok ? '' : sp.error).to.equal(true);
	for (const c of [p.oCh, p.aCh]) {
		expect(c.getFullState().state, 'adopted at zero confirmations').to.equal(
			ChannelState.NORMAL
		);
	}
}

/**
 * A pair with HTLC A settled (both sides hold a balance), B offered by the
 * opener and C by the acceptor left committed, across a real zero-conf
 * splice-in of 100,000 sat by `by` that both sides adopted.
 */
function setup(seed: number, by: Side = 'o'): ISetup {
	const p = pair(seed);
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
	spliceIn(p, 100_000n, `pair-${seed}`, by);
	for (const ch of [p.oCh, p.aCh]) {
		expect(ch.getFullState().unconfirmedSpliceTxs).to.have.length(1);
	}
	return { p, preB, preC };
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
}

type Prev = NonNullable<
	NonNullable<IChannelState['unconfirmedSpliceTxs']>[0]['previous']
>;

/** The kept record of entry `index`, writable. */
function keptOf(ch: Channel, index = 0): Prev {
	return writableState(ch).unconfirmedSpliceTxs![index].previous!;
}

/**
 * A row adopted before part a: entry `index` without `previous`, as part
 * c's x2 makes one. Answers the record part a kept, as it was.
 */
function forgetRecord(ch: Channel, index = 0): Prev {
	const entry = writableState(ch).unconfirmedSpliceTxs![index];
	const kept = { ...entry.previous! };
	delete entry.previous;
	return kept;
}

/** The row as it reaches storage: what "nothing written" compares. */
const rowOf = (ch: Channel): string =>
	JSON.stringify(serializeChannelState(ch.getFullState()));

function exportOf(m: ChannelManager, id: Buffer): IEarlierSignatureExport {
	const r = m.exportEarlierSignature(id);
	if (!r || !r.ok) {
		expect.fail(r ? r.error : 'the channel is not here');
	}
	return r.file;
}

/** The manager's import with the chain's value LightningNode would read. */
function importOn(
	m: ChannelManager,
	id: Buffer,
	file: unknown,
	operator?: IEarlierSignatureOperatorValues,
	chainFundingSatoshis: bigint | null = F0_SATS
): ReturnType<ChannelManager['importEarlierSignature']> {
	return m.importEarlierSignature(id, file, operator, { chainFundingSatoshis });
}

/** Refused with `reason`, and the row byte for byte as it was. */
function refused(
	ch: Channel,
	m: ChannelManager,
	id: Buffer,
	file: unknown,
	reason: string,
	operator?: IEarlierSignatureOperatorValues,
	chain: bigint | null = F0_SATS
): void {
	const before = rowOf(ch);
	expect(importOn(m, id, file, operator, chain), reason).to.deep.equal({
		ok: false,
		error: IMPORT + reason
	});
	expect(rowOf(ch), `nothing written: ${reason}`).to.equal(before);
}

const sidesOf = (
	p: IPair,
	side: Side
): [Channel, ChannelManager, Channel, ChannelManager] =>
	side === 'o' ? [p.oCh, p.om, p.aCh, p.am] : [p.aCh, p.am, p.oCh, p.om];

// ─────────────── Two nodes over a loopback ───────────────

/** A chain backend whose tip, history and transactions a test sets. */
class ChainBackend implements IChainBackend {
	private headerCbs: Array<(height: number) => void> = [];
	private history = new Map<string, Array<{ txid: string; height: number }>>();
	private txs = new Map<string, Buffer>();
	attempts: string[] = [];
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
	async broadcastTransaction(raw: string): Promise<string> {
		this.attempts.push(raw);
		return bitcoin.Transaction.fromHex(raw).getId();
	}
	sent(): bitcoin.Transaction[] {
		return this.attempts.map((h) => bitcoin.Transaction.fromHex(h));
	}
}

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
	/** The earlier funding, display order, and its transaction. */
	f0: string;
	f0Tx: bitcoin.Transaction;
	splice: bitcoin.Transaction;
	spliceTxid: string;
	coin: IWallet;
	coinScriptHash: string;
	coinInputIndex: number;
	conflict: bitcoin.Transaction;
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
	n.alice.on(
		'message:outbound',
		(pk: string, type: number, payload: Buffer) => {
			if (pk === n.bob.getNodeId())
				n.bob.handlePeerMessage(n.alice.getNodeId(), type, payload);
		}
	);
	n.bob.removeAllListeners('message:outbound');
	n.bob.on('message:outbound', (pk: string, type: number, payload: Buffer) => {
		if (pk === n.alice.getNodeId())
			n.alice.handlePeerMessage(n.bob.getNodeId(), type, payload);
	});
}

/**
 * Alice (with a chain backend at tip 200, and storage when asked) opens to
 * Bob with 300,000 sat pushed, from an earlier funding transaction whose
 * output 1 holds the channel (`f0Tx`, given to the backend only when
 * `chainHasF0`), both switch to anchors and zero-conf, and Alice splices in
 * a coin the test holds; both adopt.
 */
async function nodes(
	seed: number,
	o: { storage?: boolean; chainHasF0?: boolean } = {}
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
		errors: [],
		logs: []
	} as unknown as INodes;
	observe(n);
	route(n);
	const opened = alice.openChannel(bob.getNodeId(), 1_000_000n, 300_000_000n);
	const f0Tx = new bitcoin.Transaction();
	f0Tx.version = 2;
	f0Tx.addInput(crypto.randomBytes(32), 0);
	f0Tx.addOutput(DEST, 50_000);
	f0Tx.addOutput(
		bitcoin.payments.p2wsh({ redeem: { output: DEST } }).output!,
		1_000_000
	);
	if (o.chainHasF0) backend.setTx(f0Tx);
	const channelId = alice.createFunding(
		opened,
		f0Tx.getHash(),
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
	// A fee round before the splice: Bob's last commitment_signed, the cache
	// he exports, signs Alice's commitment at the number she adopts at (the
	// opening's signatures ride in funding_signed, which is not cached).
	const am = alice.getChannelManager();
	const fee = am.updateChannelFee(channelId, 506);
	expect(fee.ok, fee.ok ? '' : fee.error).to.equal(true);
	await tick(60);
	expect(bCh.getFullState().lastSentCommitmentSigned).to.not.equal(null);
	const coin = spliceInWallet(100_000n, `nodes-${seed}`);
	const coinScriptHash = computeScriptHash(coin.script);
	backend.setTx(coin.parent);
	backend.setHistory(coinScriptHash, [
		{ txid: coin.parent.getId(), height: 100 }
	]);
	const q = am.initiateQuiescence(channelId);
	expect(q.ok, q.ok ? '' : q.error).to.equal(true);
	aCh.setSpliceInInputs([coin.walletInput], coin.changeScript);
	const sp = am.initiateSplice(channelId, 100_000n, 253);
	expect(sp.ok, sp.ok ? '' : sp.error).to.equal(true);
	await tick(80);
	for (const ch of [aCh, bCh]) {
		expect(ch.getFullState().unconfirmedSpliceTxs).to.have.length(1);
	}
	const entry = aCh.getFullState().unconfirmedSpliceTxs![0];
	const splice = bitcoin.Transaction.fromHex(entry.txHex);
	const coinInputIndex = splice.ins.findIndex((i) =>
		Buffer.from(i.hash).equals(coin.parent.getHash())
	);
	const conflict = spendOf(coin.parent.getId(), 0);
	backend.setTx(splice, conflict);
	return Object.assign(n, {
		channelId,
		f0: f0Tx.getId(),
		f0Tx,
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

/** The coin's history with the conflict at `height`. */
function conflictAt(n: INodes, height: number): void {
	n.backend.setHistory(n.coinScriptHash, [
		{ txid: n.coin.parent.getId(), height: 100 },
		{ txid: n.conflict.getId(), height }
	]);
}

/** The full hold through the chain: the conflict seven deep at block 201. */
async function fullHold(n: INodes): Promise<void> {
	conflictAt(n, 195);
	n.backend.block(201);
	await tick(60);
	expect(n.channel().fundingConflict(), 'the full hold').to.not.equal(null);
}

const logsOf = (n: INodes, action: string): IStructuredLog[] =>
	n.logs.filter((l) => l.action === action);

function infoOf(n: INodes): ReturnType<LightningNode['listChannels']>[number] {
	return n.alice.listChannels().find((c) => c.channelId.equals(n.channelId))!;
}

/** Bob's export, through his node. */
function bobExport(n: INodes): IEarlierSignatureExport {
	const r = n.bob.exportEarlierSignature(n.channelId);
	expect(r.ok, r.ok ? '' : r.error).to.equal(true);
	return (r as { file: IEarlierSignatureExport }).file;
}

const onEarlier = (
	n: INodes,
	txs: bitcoin.Transaction[]
): bitcoin.Transaction[] =>
	txs.filter(
		(tx) => tx.getId() !== n.spliceTxid && spends(tx, n.f0, F0_OUTPUT_INDEX)
	);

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

/** Bob's own commitment on the earlier funding, from his kept record. */
function bobEarlierClose(n: INodes): bitcoin.Transaction {
	const signer = signerOf(n.bob.getChannelManager(), n.bobChannel());
	const earlier = new Channel(
		previousFundingView(n.bobChannel().getFullState(), 0)!
	);
	earlier.setSigner(signer);
	return planTx(earlier, signer);
}

// ─────────────── i1 to i7 ───────────────

describe('An adopted zero-conf splice that can never confirm: the import of the earlier signature (issue #2248, d)', function () {
	this.timeout(60_000);

	it("i1 the round trip, opener and acceptor: the peer's export imports as the record part a would have written, the close is part a's byte for byte, and the monitor sweeps every output", () => {
		for (const side of ['o', 'a'] as const) {
			const s = setup(side === 'o' ? 2248_401 : 2248_403);
			const { p } = s;
			const [ch, m, peer, pm] = sidesOf(p, side);
			hold(ch);
			const L = ch.getFullState().localCommitmentNumber;
			const close2248a = planTx(ch, signerOf(m, ch)).toHex();
			const original = forgetRecord(ch);
			// R1: the peer's cache holds the record's signatures, byte for byte.
			const ps = peer.getFullState();
			expect(
				ps.lastSentCommitmentSigned!.equals(original.remoteCommitmentSignature!)
			).to.equal(true);
			expect(ps.lastSentHtlcSignatures.map(hex)).to.deep.equal(
				original.remoteHtlcSignatures!.map(hex)
			);
			expect(m.fundingConflictExit(p.id)).to.deep.equal({
				exit: 'none',
				blockedBy: NOT_KEPT
			});

			// The export: read only, its seven fields.
			const peerRow = rowOf(peer);
			const file = exportOf(pm, p.id);
			expect(rowOf(peer), 'the export writes nothing').to.equal(peerRow);
			expect(file).to.deep.equal({
				version: 1,
				channelId: hex(p.id),
				commitmentSignature: hex(original.remoteCommitmentSignature!),
				htlcSignatures: original.remoteHtlcSignatures!.map(hex),
				remoteCommitmentNumber: L.toString(),
				lastSentWasRevoke: ps.lastSentWasRevoke === true,
				fundingPubkey: hex(ps.localBasepoints.fundingPubkey)
			});
			if (side === 'o') {
				// The peer settles B during the hold, after its export: its
				// commitment_signed replaces its cache and meets the warning,
				// nothing is revoked, and the export taken before still imports.
				expect(p.am.fulfillHtlc(p.id, 1n, s.preB).ok).to.equal(true);
				expect(p.oCh.getFullState().htlcs.get('offered-1')!.state).to.equal(
					HtlcState.FULFILLED
				);
				expect(
					p.aCh
						.getFullState()
						.lastSentCommitmentSigned!.equals(
							original.remoteCommitmentSignature!
						)
				).to.equal(false);
				expect(p.oCh.getFullState().localCommitmentNumber).to.equal(L);
			}

			expect(importOn(m, p.id, file)).to.deep.equal({
				ok: true,
				localCommitmentNumber: L,
				valueSource: 'chain',
				splitSource: 'pinned',
				feeratePerKw: original.lastSignedCommitFeeratePerKw
			});
			expect(keptOf(ch), 'the record part a kept').to.deep.equal(original);
			expect(m.fundingConflictExit(p.id)).to.deep.equal({
				exit: 'earlier-funding-close'
			});

			// The close is part a's row's, and the monitor sweeps it with the
			// imported signatures.
			const [received, pre, offeredExpiry] =
				side === 'o' ? [5_000, s.preC, 500_100] : [30_000, s.preB, 500_200];
			const offered = side === 'o' ? 30_000 : 5_000;
			m.recordPreimage(sha(pre), pre);
			const closed = m.forceClose(p.id, DEST, 10);
			expect(closed.ok, closed.error ?? '').to.equal(true);
			const tx = commitmentOf(closed.actions);
			expect(tx.toHex(), 'part a row close, byte for byte').to.equal(
				close2248a
			);
			expect(spends(tx, display(p.f0Txid), F0_OUTPUT_INDEX)).to.equal(true);
			const acts = m.handleFundingSpent(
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
			const claims = [...txsOf(acts)];
			for (const h of [301, 302, offeredExpiry, offeredExpiry + 1]) {
				claims.push(...txsOf(m.handleNewBlock(h)));
			}
			const at = (amount: number): bitcoin.Transaction | undefined => {
				const vout = tx.outs.findIndex((o) => o.value === amount);
				expect(vout, `the HTLC of ${amount}`).to.be.greaterThan(-1);
				return claims.find((c) => spends(c, tx.getId(), vout));
			};
			const success = at(received);
			const timeout = at(offered);
			expect(success, 'claimed by HTLC-success').to.not.equal(undefined);
			expect(success!.ins[0].witness[3].equals(pre)).to.equal(true);
			expect(timeout, 'claimed back by timeout').to.not.equal(undefined);
			expect(timeout!.locktime).to.equal(offeredExpiry);
			const live = ch
				.getFullState()
				.remoteHtlcSignatures.map((x) => x.toString('hex'));
			for (const second of [success!, timeout!]) {
				const sig = hex(remoteSigOf(second));
				expect(file.htlcSignatures).to.include(sig);
				expect(live).to.not.include(sig);
			}
			const monitor = m.getMonitor(p.id)!;
			expect(
				monitor
					.getTrackedOutputs()
					.some((o) => o.outputType === OutputType.TO_LOCAL)
			).to.equal(true);
		}
	});

	it('i2 the file and the operator values: each malformed field, another channel, an extra key, a wrong key; nothing written', () => {
		const { p } = setup(2248_411);
		hold(p.oCh);
		forgetRecord(p.oCh);
		const file = exportOf(p.am, p.id);
		const no = (
			f: unknown,
			reason: string,
			operator?: IEarlierSignatureOperatorValues
		): void => refused(p.oCh, p.om, p.id, f, reason, operator);
		const malformed = (field: string): string =>
			`the file is malformed (${field})`;
		for (const f of ['a file', [file], null, undefined]) {
			no(f, malformed('file'));
		}
		no({ ...file, version: 2 }, malformed('version'));
		no({ ...file, channelId: 'ab'.repeat(32) }, malformed('channelId'));
		no(
			{ ...file, commitmentSignature: file.commitmentSignature.slice(2) },
			malformed('commitmentSignature')
		);
		no(
			{ ...file, htlcSignatures: file.htlcSignatures[0] },
			malformed('htlcSignatures')
		);
		no(
			{ ...file, htlcSignatures: [...file.htlcSignatures, 'zz'.repeat(64)] },
			malformed('htlcSignatures')
		);
		no(
			{ ...file, remoteCommitmentNumber: 4 },
			malformed('remoteCommitmentNumber')
		);
		no(
			{ ...file, remoteCommitmentNumber: '-4' },
			malformed('remoteCommitmentNumber')
		);
		no({ ...file, lastSentWasRevoke: 'true' }, malformed('lastSentWasRevoke'));
		no(
			{ ...file, fundingPubkey: file.fundingPubkey.slice(2) },
			malformed('fundingPubkey')
		);
		// An operator value inside the file is the peer's, never taken.
		no({ ...file, localOffsetMsat: '0' }, malformed('localOffsetMsat'));
		no(
			{ ...file, earlierFundingSatoshis: 1_000_000 },
			malformed('earlierFundingSatoshis')
		);
		no(
			{ ...file, fundingPubkey: hex(getPublicKey(crypto.randomBytes(32))) },
			"the export's funding key is not the earlier funding's"
		);
		const operator = (field: string): string =>
			`the operator value is malformed (${field})`;
		for (const v of [-1, 1.5, '1000000', 2 ** 53]) {
			no(file, operator('earlierFundingSatoshis'), {
				earlierFundingSatoshis: v
			} as unknown as IEarlierSignatureOperatorValues);
		}
		for (const v of [5, '1.5', '0x10', '']) {
			no(file, operator('localOffsetMsat'), {
				localOffsetMsat: v
			} as unknown as IEarlierSignatureOperatorValues);
		}
		no(file, operator('remoteFundingPubkey'), {
			remoteFundingPubkey: file.fundingPubkey
		} as unknown as IEarlierSignatureOperatorValues);
		// The file is read first: an unknown channel with another channel's
		// file is malformed; with its own, it is not here.
		const unknown = crypto.randomBytes(32);
		expect(importOn(p.om, unknown, file)).to.deep.equal({
			ok: false,
			error: IMPORT + malformed('channelId')
		});
		expect(
			importOn(p.om, unknown, { ...file, channelId: hex(unknown) })
		).to.equal(null);
		// The same file, untouched, imports.
		expect(importOn(p.om, p.id, file)!.ok).to.equal(true);
	});

	it('i2 the channel and the entry: taproot, not held, held past entry 0, a state without force close, each never-broadcast cause, a kept signature, a later splice without its record', () => {
		const { p } = setup(2248_421);
		forgetRecord(p.oCh);
		const file = exportOf(p.am, p.id);
		const no = (reason: string): void =>
			refused(p.oCh, p.om, p.id, file, reason);
		const w = writableState(p.oCh);
		no('the channel is not held on its first unconfirmed splice');
		hold(p.oCh);
		const type = w.channelType;
		const taproot = FeatureFlags.fromBuffer(type!);
		taproot.setOptional(Feature.OPTION_TAPROOT);
		w.channelType = taproot.toBuffer();
		no('taproot channels are not covered');
		w.channelType = type;
		w.state = ChannelState.CLOSED;
		no("the channel's state admits no force close");
		w.state = ChannelState.NORMAL;
		for (const [flag, text] of [
			[
				'dataLossDetected',
				'Refusing to broadcast stale commitment after data loss'
			],
			[
				'restoreRevokedRisk',
				'Refusing to broadcast: the peer already holds the revocation for this commitment'
			],
			[
				'stateUncertain',
				'Refusing to broadcast: restored state is not proven current'
			]
		] as const) {
			(w as unknown as Record<string, boolean>)[flag] = true;
			no(text);
			(w as unknown as Record<string, boolean>)[flag] = false;
		}
		// The record part a kept: nothing to import.
		const t = setup(2248_423);
		hold(t.p.oCh);
		refused(
			t.p.oCh,
			t.p.om,
			t.p.id,
			exportOf(t.p.am, t.p.id),
			'its signature is already kept'
		);

		// Two stacked entries: held on the second alone, and a later entry
		// without its record.
		const u = setup(2248_425);
		spliceIn(u.p, 50_000n, 'second-2248_425');
		forgetRecord(u.p.oCh, 0);
		const stacked = exportOf(u.p.am, u.p.id);
		hold(u.p.oCh, 1);
		refused(
			u.p.oCh,
			u.p.om,
			u.p.id,
			stacked,
			'the channel is not held on its first unconfirmed splice'
		);
		hold(u.p.oCh, 0);
		const later = forgetRecord(u.p.oCh, 1);
		refused(
			u.p.oCh,
			u.p.om,
			u.p.id,
			stacked,
			'a later splice has no earlier funding record'
		);
		writableState(u.p.oCh).unconfirmedSpliceTxs![1].previous = later;
		expect(importOn(u.p.om, u.p.id, stacked)!.ok).to.equal(true);
	});

	it('i2 the export refuses a taproot channel and a channel that sent nothing, writing nothing; an unknown channel is not here', () => {
		const { p } = setup(2248_427);
		const w = writableState(p.aCh);
		const before = rowOf(p.aCh);
		const type = w.channelType;
		const taproot = FeatureFlags.fromBuffer(type!);
		taproot.setOptional(Feature.OPTION_TAPROOT);
		w.channelType = taproot.toBuffer();
		expect(p.am.exportEarlierSignature(p.id)).to.deep.equal({
			ok: false,
			error: EXPORT + 'taproot channels are not covered'
		});
		w.channelType = type;
		const sent = w.lastSentCommitmentSigned;
		w.lastSentCommitmentSigned = null;
		expect(p.am.exportEarlierSignature(p.id)).to.deep.equal({
			ok: false,
			error: EXPORT + 'no commitment signature was sent on this channel'
		});
		w.lastSentCommitmentSigned = sent;
		expect(rowOf(p.aCh)).to.equal(before);
		expect(p.am.exportEarlierSignature(crypto.randomBytes(32))).to.equal(null);
	});

	it('i2 the leg and the value: no leg, a splice input that does not match it, an unknown value, a chain value and an operator value our splice signature does not verify', () => {
		const { p } = setup(2248_431);
		hold(p.oCh);
		forgetRecord(p.oCh);
		const file = exportOf(p.am, p.id);
		const no = (
			reason: string,
			operator?: IEarlierSignatureOperatorValues,
			chain: bigint | null = F0_SATS
		): void => refused(p.oCh, p.om, p.id, file, reason, operator, chain);
		const w = writableState(p.oCh);
		const legs = w.preSpliceSpendWatches!;
		w.preSpliceSpendWatches = [];
		no('no spend watch names the earlier funding');
		const leg = legs[0];
		for (const tampered of [
			{
				...leg,
				script: bitcoin.payments
					.p2wsh({ redeem: { output: DEST } })
					.output!.toString('hex')
			},
			{ ...leg, outputIndex: leg.outputIndex + 1 }
		]) {
			w.preSpliceSpendWatches = [tampered];
			no('the splice does not spend the earlier funding as recorded');
		}
		w.preSpliceSpendWatches = legs;

		no(
			'the earlier funding value is unknown; give earlierFundingSatoshis',
			undefined,
			null
		);
		const tried = (...v: string[]): string =>
			`the earlier funding value does not match our own signature on the splice (tried ${v.join(
				', '
			)})`;
		no(tried('999999'), undefined, 999_999n);
		no(tried('1100000'), undefined, 1_100_000n);
		no(tried('999999'), { earlierFundingSatoshis: 999_999 }, null);
		no(
			tried('999999', '1000001'),
			{ earlierFundingSatoshis: 1_000_001 },
			999_999n
		);
		no(tried('999999'), { earlierFundingSatoshis: 999_999 }, 999_999n);
	});

	it('i2 the split not pinned: our own cache replaced by a commitment_signed we sent after the adoption, no operator value', () => {
		const { p } = setup(2248_441);
		// Our add after the adoption, its commitment_signed lost: our cache
		// now signs the splice's funding, the peer never signed again.
		p.wire.drop = (msg): boolean =>
			msg.from === 'o' && msg.type === MessageType.COMMITMENT_SIGNED;
		const L = p.oCh.getFullState().localCommitmentNumber;
		const peerCache = Buffer.from(
			p.aCh.getFullState().lastSentCommitmentSigned!
		);
		const ours = Buffer.from(p.oCh.getFullState().lastSentCommitmentSigned!);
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
		expect(o.lastSentCommitmentSigned!.equals(ours)).to.equal(false);
		expect(
			p.aCh.getFullState().lastSentCommitmentSigned!.equals(peerCache)
		).to.equal(true);
		expect(o.localCommitmentNumber).to.equal(L);
		hold(p.oCh);
		const original = forgetRecord(p.oCh);
		const file = exportOf(p.am, p.id);
		refused(p.oCh, p.om, p.id, file, NOT_PINNED);
		// The operator's split, from its own records, is the way out.
		expect(
			importOn(p.om, p.id, file, {
				localOffsetMsat: original.localOffsetMsat.toString()
			})
		).to.deep.include({ ok: true, splitSource: 'operator' });
		expect(keptOf(p.oCh)).to.deep.equal(original);
	});

	it("i2 steered signatures, made with the peer's own signer: a fresh one at a wrong amount, and one over the wrong default split, are refused", () => {
		const { p } = setup(2248_451);
		hold(p.oCh);
		const original = forgetRecord(p.oCh);
		const file = exportOf(p.am, p.id);
		const st = p.oCh.getFullState();
		const L = st.localCommitmentNumber;
		const point = getPerCommitmentPoint(st.localPerCommitmentSeed, L);
		const peerView = previousFundingView(p.aCh.getFullState(), 0)!;
		const sign = (view: IChannelState): IEarlierSignatureExport => {
			const signed = signRemoteCommitment(
				view,
				signerOf(p.am, p.aCh),
				point,
				L
			);
			return {
				...file,
				commitmentSignature: hex(signed.signature),
				htlcSignatures: signed.htlcSignatures.map(hex)
			};
		};
		// The method: re-signing the honest view gives the export's bytes.
		expect(sign(peerView).commitmentSignature).to.equal(
			file.commitmentSignature
		);
		const S = original.localOffsetMsat;
		// F0 1,000 sat short, taken from the peer's side.
		const wrongAmount = sign({
			...peerView,
			fundingSatoshis: 999_000n,
			localBalanceMsat: peerView.localBalanceMsat - 1_000_000n
		} as IChannelState);
		refused(p.oCh, p.om, p.id, wrongAmount, notCovered(L, L));
		refused(
			p.oCh,
			p.om,
			p.id,
			wrongAmount,
			'the earlier funding value does not match our own signature on the splice (tried 999000)',
			{ earlierFundingSatoshis: 999_000 },
			null
		);
		// "All theirs", the default the opener's splice-in is not: what the
		// splice-in added on our side moved to the peer's.
		const wrongSplit = sign({
			...peerView,
			localBalanceMsat: peerView.localBalanceMsat + S,
			remoteBalanceMsat: peerView.remoteBalanceMsat - S
		} as IChannelState);
		refused(p.oCh, p.om, p.id, wrongSplit, notCovered(L, L));
		expect(importOn(p.om, p.id, file)!.ok).to.equal(true);
	});

	it("i2 the gate's reasons: a signature over the splice's funding, one bit changed, an HTLC signature changed or missing, a spend of the earlier funding recorded", () => {
		// R3: the peer's cache after a commitment_signed it sent after the
		// adoption signs our commitment on the splice's funding, at L + 1.
		const r = setup(2248_461);
		r.p.wire.drop = (msg): boolean =>
			msg.from === 'a' && msg.type === MessageType.COMMITMENT_SIGNED;
		expect(
			r.p.om.addHtlc(
				r.p.id,
				2_000_000n,
				sha(crypto.randomBytes(32)),
				500_400,
				crypto.randomBytes(1366)
			).ok
		).to.equal(true);
		const L = r.p.oCh.getFullState().localCommitmentNumber;
		hold(r.p.oCh);
		const original = forgetRecord(r.p.oCh);
		const replaced = exportOf(r.p.am, r.p.id);
		expect(replaced.remoteCommitmentNumber).to.equal((L + 1n).toString());
		refused(r.p.oCh, r.p.om, r.p.id, replaced, NOT_PINNED);
		refused(r.p.oCh, r.p.om, r.p.id, replaced, notCovered(L, L + 1n), {
			localOffsetMsat: original.localOffsetMsat.toString()
		});

		const { p } = setup(2248_463);
		hold(p.oCh);
		forgetRecord(p.oCh);
		const file = exportOf(p.am, p.id);
		const at = BigInt(file.remoteCommitmentNumber);
		const flip = (h: string, i: number): string => {
			const b = Buffer.from(h, 'hex');
			b[i] ^= 1;
			return hex(b);
		};
		const no = (f: IEarlierSignatureExport): void =>
			refused(p.oCh, p.om, p.id, f, notCovered(at, at));
		no({ ...file, commitmentSignature: flip(file.commitmentSignature, 10) });
		no({
			...file,
			htlcSignatures: [file.htlcSignatures[0], flip(file.htlcSignatures[1], 20)]
		});
		no({ ...file, htlcSignatures: file.htlcSignatures.slice(0, 1) });
		// The peer's own commitment on the earlier funding recorded spending
		// it: the gate's reason passes through.
		const theirs = new Channel(previousFundingView(p.aCh.getFullState(), 0)!);
		theirs.setSigner(signerOf(p.am, p.aCh));
		const peerClose = planTx(theirs, signerOf(p.am, p.aCh));
		p.om.handleFundingSpent(
			p.id,
			peerClose,
			0,
			DEST,
			10,
			undefined,
			undefined,
			bitcoin.networks.regtest,
			{ txid: display(p.f0Txid), outputIndex: F0_OUTPUT_INDEX }
		);
		refused(
			p.oCh,
			p.om,
			p.id,
			file,
			`the earlier funding is already spent by ${peerClose.getId()}`
		);
		// A caller's own chain facts (outside the type) never replace the
		// manager's (diff review N5).
		const before = rowOf(p.oCh);
		expect(
			p.om.importEarlierSignature(p.id, file, undefined, {
				chainFundingSatoshis: F0_SATS,
				chain: { recordedFundingSpend: null }
			} as never)
		).to.deep.equal({
			ok: false,
			error:
				IMPORT + `the earlier funding is already spent by ${peerClose.getId()}`
		});
		expect(rowOf(p.oCh)).to.equal(before);
	});

	it('i2 the retired record (R4): after a full round both caches sign later numbers; nothing verifies at ours', () => {
		const { p } = setup(2248_465);
		expect(
			p.om.addHtlc(
				p.id,
				1_000_000n,
				sha(crypto.randomBytes(32)),
				500_300,
				crypto.randomBytes(1366)
			).ok
		).to.equal(true);
		hold(p.oCh);
		const kept = keptOf(p.oCh);
		const L = p.oCh.getFullState().localCommitmentNumber;
		expect(kept.remoteCommitmentSignature, 'retired').to.equal(undefined);
		expect(L).to.equal(kept.localCommitmentNumber + 1n);
		const file = exportOf(p.am, p.id);
		refused(p.oCh, p.om, p.id, file, NOT_PINNED);
		refused(
			p.oCh,
			p.om,
			p.id,
			file,
			notCovered(L, BigInt(file.remoteCommitmentNumber)),
			{
				localOffsetMsat: kept.localOffsetMsat.toString()
			}
		);
	});

	it("i3 a splice-in by the acceptor, on both sides with no operator value; a two-sided split through the operator's argument alone; the value from the operator", () => {
		const s = setup(2248_471, 'a');
		for (const side of ['o', 'a'] as const) {
			const [ch, m, , pm] = sidesOf(s.p, side);
			hold(ch);
			const original = forgetRecord(ch);
			// The acceptor spliced in: the opener's own side did not move.
			expect(
				side === 'o' ? original.localOffsetMsat : original.remoteOffsetMsat
			).to.equal(0n);
			expect(importOn(m, s.p.id, exportOf(pm, s.p.id))).to.deep.include({
				ok: true,
				splitSource: 'pinned'
			});
			expect(keptOf(ch)).to.deep.equal(original);
		}

		// Two-sided: the row says the splice also moved X from the peer's
		// side to ours. No default covers it; only the operator's does.
		const t = setup(2248_473);
		hold(t.p.oCh);
		const original = forgetRecord(t.p.oCh);
		const file = exportOf(t.p.am, t.p.id);
		const X = 7_000_000n;
		const w = writableState(t.p.oCh);
		w.localBalanceMsat += X;
		w.remoteBalanceMsat -= X;
		refused(t.p.oCh, t.p.om, t.p.id, file, NOT_PINNED);
		const local = original.localOffsetMsat - X;
		expect(
			importOn(t.p.om, t.p.id, file, { localOffsetMsat: local.toString() })
		).to.deep.include({ ok: true, splitSource: 'operator' });
		expect(keptOf(t.p.oCh)).to.deep.equal({
			...original,
			localOffsetMsat: local,
			remoteOffsetMsat: original.remoteOffsetMsat + X
		});
		expect(t.p.om.fundingConflictExit(t.p.id)).to.deep.equal({
			exit: 'earlier-funding-close'
		});

		// The value from the operator: with no chain value, and over a wrong
		// one (the chain's is tried first, and does not block it).
		for (const [seed, chain] of [
			[2248_475, null],
			[2248_477, 999_999n]
		] as const) {
			const u = setup(seed);
			hold(u.p.oCh);
			const kept = forgetRecord(u.p.oCh);
			expect(
				importOn(
					u.p.om,
					u.p.id,
					exportOf(u.p.am, u.p.id),
					{ earlierFundingSatoshis: 1_000_000 },
					chain
				)
			).to.deep.include({ ok: true, valueSource: 'operator' });
			expect(keptOf(u.p.oCh)).to.deep.equal(kept);
		}
	});

	it("i3 the committed-rate fallback when a fee round was in flight at the adoption; the side that sent it has its own cache replaced and needs the operator's split", () => {
		const { p } = setup(2248_481);
		// Each side's export, before the round.
		const fromOpener = exportOf(p.om, p.id);
		const fromAcceptor = exportOf(p.am, p.id);
		// The opener's update_fee, both commitment_signed lost (R9).
		p.wire.drop = (msg): boolean =>
			msg.type === MessageType.COMMITMENT_SIGNED ||
			msg.type === MessageType.START_BATCH;
		const committed = p.oCh.getFullState().localConfig.feeratePerKw;
		const staged = committed * 2;
		expect(p.om.updateChannelFee(p.id, staged).ok).to.equal(true);
		expect(p.aCh.getFullState().pendingFeeratePerKw).to.equal(staged);
		// Part a's a2 shape: an adoption whose splice-side signature carried
		// no rate takes the live one, which on the acceptor is the staged rate.
		writableState(p.aCh).lastSignedCommitFeeratePerKw = staged;

		hold(p.aCh);
		const acceptor = forgetRecord(p.aCh);
		expect(acceptor.lastSignedCommitFeeratePerKw).to.equal(committed);
		expect(importOn(p.am, p.id, fromOpener)).to.deep.include({
			ok: true,
			splitSource: 'pinned',
			feeratePerKw: committed
		});
		expect(keptOf(p.aCh)).to.deep.equal(acceptor);

		// The opener sent the round: its cache signs the new rate, so no
		// default is pinned; its own records give the split.
		hold(p.oCh);
		const opener = forgetRecord(p.oCh);
		refused(p.oCh, p.om, p.id, fromAcceptor, NOT_PINNED);
		expect(
			importOn(p.om, p.id, fromAcceptor, {
				localOffsetMsat: opener.localOffsetMsat.toString()
			})
		).to.deep.include({ ok: true, splitSource: 'operator' });
		expect(keptOf(p.oCh)).to.deep.equal(opener);
	});

	it("i3 the stacked row (R2): a second splice on top, F1's capacity from the next entry's record, for the opener and the acceptor", () => {
		const t = setup(2248_485);
		spliceIn(t.p, 50_000n, 'second-2248_485');
		for (const side of ['o', 'a'] as const) {
			const [ch, m, , pm] = sidesOf(t.p, side);
			const entries = ch.getFullState().unconfirmedSpliceTxs!;
			expect(entries).to.have.length(2);
			expect(entries[1].previous!.fundingSatoshis).to.equal(1_100_000n);
			expect(ch.getFullState().fundingSatoshis).to.equal(1_150_000n);
			hold(ch, 0);
			const original = forgetRecord(ch, 0);
			expect(importOn(m, t.p.id, exportOf(pm, t.p.id))).to.deep.include({
				ok: true,
				splitSource: 'pinned'
			});
			expect(keptOf(ch, 0)).to.deep.equal(original);
			expect(m.fundingConflictExit(t.p.id)).to.deep.equal({
				exit: 'earlier-funding-close'
			});
		}
	});

	it("i2 the kept splice's script: neither key ours, or ours twice, is refused at the leg or the key, and our own signature does not verify over a script it did not sign", () => {
		const { p } = setup(2248_431);
		hold(p.oCh);
		forgetRecord(p.oCh);
		const file = exportOf(p.am, p.id);
		const w = writableState(p.oCh);
		const entry = w.unconfirmedSpliceTxs![0];
		const leg = w.preSpliceSpendWatches![0];
		const input = bitcoin.Transaction.fromHex(entry.txHex).ins.findIndex(
			(i) => display(i.hash) === leg.txid && i.index === leg.outputIndex
		);
		expect(input).to.be.greaterThan(-1);
		const ours = Buffer.from(w.localBasepoints.fundingPubkey);
		const theirs = Buffer.from(file.fundingPubkey, 'hex');
		// The kept splice and the leg made to agree on a script of these keys.
		const script = (k1: Buffer, k2: Buffer): void => {
			const witnessScript = bitcoin.script.compile([
				bitcoin.opcodes.OP_2,
				k1,
				k2,
				bitcoin.opcodes.OP_2,
				bitcoin.opcodes.OP_CHECKMULTISIG
			]);
			const tx = bitcoin.Transaction.fromHex(entry.txHex);
			const kept = tx.ins[input].witness;
			tx.ins[input].witness = [kept[0], kept[1], kept[2], witnessScript];
			w.unconfirmedSpliceTxs = [
				{ ...entry, txHex: tx.toHex() },
				...w.unconfirmedSpliceTxs!.slice(1)
			];
			w.preSpliceSpendWatches = [
				{
					...leg,
					script: bitcoin.payments
						.p2wsh({ redeem: { output: witnessScript } })
						.output!.toString('hex')
				}
			];
		};
		script(theirs, getPublicKey(crypto.randomBytes(32)));
		refused(
			p.oCh,
			p.om,
			p.id,
			file,
			'the splice does not spend the earlier funding as recorded'
		);
		script(ours, ours);
		refused(
			p.oCh,
			p.om,
			p.id,
			file,
			"the export's funding key is not the earlier funding's"
		);
		refused(
			p.oCh,
			p.om,
			p.id,
			{ ...file, fundingPubkey: hex(ours) },
			'the earlier funding value does not match our own signature on the splice (tried 1000000)'
		);
	});

	it("i3 both main outputs of the peer's earlier commitment trimmed under both defaults: our cache covers both, so neither is pinned, and the operator's split imports", () => {
		const p = pair(2248_487);
		// The acceptor holds 12,000 sat, settled while the dust limits are
		// the defaults. Then its dust limit is raised to 20,000 sat on both
		// rows, with no reserves, and the opener keeps 18,000 sat beside one
		// large HTLC (20,000 after the splice-in, the reserve at the new
		// capacity). The opener pays the commitment fee and the anchors, so
		// with a splice-in of 2,000 sat on either side both main outputs of the
		// acceptor's earlier commitment stay trimmed, and it is the same
		// transaction under both defaults.
		const preA = crypto.randomBytes(32);
		expect(
			p.om.addHtlc(
				p.id,
				12_000_000n,
				sha(preA),
				500_000,
				crypto.randomBytes(1366)
			).ok
		).to.equal(true);
		expect(p.am.fulfillHtlc(p.id, 0n, preA).ok).to.equal(true);
		const o = writableState(p.oCh);
		const a = writableState(p.aCh);
		o.localConfig = { ...o.localConfig, channelReserveSatoshis: 0n };
		o.remoteConfig = {
			...o.remoteConfig,
			channelReserveSatoshis: 0n,
			dustLimitSatoshis: 20_000n
		};
		a.localConfig = {
			...a.localConfig,
			channelReserveSatoshis: 0n,
			dustLimitSatoshis: 20_000n
		};
		a.remoteConfig = { ...a.remoteConfig, channelReserveSatoshis: 0n };
		const added = p.om.addHtlc(
			p.id,
			970_000_000n,
			sha(crypto.randomBytes(32)),
			500_100,
			crypto.randomBytes(1366)
		);
		expect(added.ok, added.ok ? '' : added.error).to.equal(true);
		spliceIn(p, 2_000n, 'dust-2248_487');
		hold(p.oCh);
		const original = forgetRecord(p.oCh);
		expect(original.localOffsetMsat).to.equal(-2_000_000n);
		expect(original.remoteOffsetMsat).to.equal(0n);
		const file = exportOf(p.am, p.id);
		refused(p.oCh, p.om, p.id, file, NOT_PINNED);
		expect(
			importOn(p.om, p.id, file, {
				localOffsetMsat: original.localOffsetMsat.toString()
			})
		).to.deep.include({ ok: true, splitSource: 'operator' });
		expect(keptOf(p.oCh)).to.deep.equal(original);
	});

	it('i4 a durable write that throws is one that did not commit: the row is restored and the import refuses (diff review N4)', () => {
		const { p } = setup(2248_489);
		hold(p.oCh);
		forgetRecord(p.oCh);
		const file = exportOf(p.am, p.id);
		const before = rowOf(p.oCh);
		let asked = 0;
		expect(
			p.om.importEarlierSignature(p.id, file, undefined, {
				chainFundingSatoshis: F0_SATS,
				commit: (): boolean => {
					asked++;
					expect(
						keptOf(p.oCh).remoteCommitmentSignature,
						'written before the commit'
					).to.not.equal(undefined);
					throw new Error('the journal is unreachable');
				}
			})
		).to.deep.equal({
			ok: false,
			error: IMPORT + 'the write did not commit; nothing was imported'
		});
		expect(asked).to.equal(1);
		expect(rowOf(p.oCh)).to.equal(before);
	});

	it('i4 on the node: the value read from the chain, the write committed and kept across a restart, the listing and the balance; a write that does not commit leaves the row as it was', async () => {
		const n = await nodes(2248_491, { storage: true, chainHasF0: true });
		const original = forgetRecord(n.channel());
		expect(
			n
				.bobChannel()
				.getFullState()
				.lastSentCommitmentSigned!.equals(original.remoteCommitmentSignature!),
			"Bob's cache is the record's signature"
		).to.equal(true);
		persist(n);
		await fullHold(n);
		expect(infoOf(n).fundingConflict).to.deep.include({
			exit: 'none',
			exitBlockedBy: NOT_KEPT
		});
		const live = n.channel().getFullState();
		expect(n.alice.getBalance()).to.deep.include({
			conflictedBalanceMsat: live.localBalanceMsat,
			conflictedBalanceIncludesSplice: true
		});
		const file = bobExport(n);

		const before = rowOf(n.channel());
		const node = n.alice as unknown as Record<string, unknown>;
		node.persistChannelCommitted = (): boolean => false;
		expect(
			await n.alice.importEarlierSignature(n.channelId, file)
		).to.deep.equal({
			ok: false,
			error: IMPORT + 'the write did not commit; nothing was imported'
		});
		delete node.persistChannelCommitted;
		expect(rowOf(n.channel())).to.equal(before);
		expect(infoOf(n).fundingConflict).to.deep.include({ exit: 'none' });
		expect(logsOf(n, 'earlier_signature_imported')).to.deep.equal([]);

		const L = live.localCommitmentNumber;
		expect(
			await n.alice.importEarlierSignature(n.channelId, file)
		).to.deep.equal({
			ok: true,
			imported: true,
			exit: 'earlier-funding-close',
			localCommitmentNumber: L,
			redriven: false
		});
		expect(keptOf(n.channel())).to.deep.equal(original);
		const logs = logsOf(n, 'earlier_signature_imported');
		expect(logs.map((l) => l.data)).to.deep.equal([
			{
				channelId: hex(n.channelId),
				localCommitmentNumber: L.toString(),
				valueSource: 'chain',
				splitSource: 'pinned',
				feeratePerKw: original.lastSignedCommitFeeratePerKw
			}
		]);
		expect(infoOf(n).fundingConflict).to.deep.include({
			exit: 'earlier-funding-close'
		});
		const balance = n.alice.getBalance();
		expect(balance.conflictedBalanceMsat).to.equal(
			live.localBalanceMsat + original.localOffsetMsat
		);
		expect(balance).to.not.have.property('conflictedBalanceIncludesSplice');
		expect(
			await n.alice.importEarlierSignature(n.channelId, file)
		).to.deep.equal({
			ok: false,
			error: IMPORT + 'its signature is already kept'
		});

		restart(n);
		await tick(300);
		expect(keptOf(n.channel()), 'read back whole').to.deep.equal(original);
		expect(infoOf(n).fundingConflict).to.deep.include({
			exit: 'earlier-funding-close'
		});
		n.destroy();
	});

	it('i5 a row already force closed on the dead splice is re-driven onto the earlier funding by the import; the value from the operator when the chain has no transaction', async () => {
		const n = await nodes(2248_493);
		expect(n.alice.forceCloseChannel(n.channelId, DEST).ok).to.equal(true);
		forgetRecord(n.channel());
		await tick(60);
		const sentBefore = n.backend.attempts.length;
		await fullHold(n);
		await tick(60);
		expect(logsOf(n, 'splice_close_redrive_refused')).to.have.length(1);
		expect(
			display(n.channel().getFullState().closeSpendsFundingTxid!)
		).to.equal(n.spliceTxid);
		const file = bobExport(n);
		expect(
			await n.alice.importEarlierSignature(n.channelId, file)
		).to.deep.equal({
			ok: false,
			error:
				IMPORT +
				'the earlier funding value is unknown; give earlierFundingSatoshis'
		});
		const r = await n.alice.importEarlierSignature(n.channelId, file, {
			earlierFundingSatoshis: 1_000_000
		});
		expect(r).to.deep.include({ ok: true, redriven: true });
		expect(logsOf(n, 'earlier_signature_imported')[0].data).to.deep.include({
			valueSource: 'operator'
		});
		await tick(100);
		const s = n.channel().getFullState();
		expect(s.state).to.equal(ChannelState.FORCE_CLOSED);
		expect(display(s.closeSpendsFundingTxid!)).to.equal(n.f0);
		expect(logsOf(n, 'splice_close_redriven')).to.have.length(1);
		const after = n.backend.sent().slice(sentBefore);
		expect(
			new Set(onEarlier(n, after).map((t) => t.getId())).size,
			'one commitment on the earlier funding'
		).to.equal(1);
		expect(after.filter((t) => spends(t, n.spliceTxid))).to.deep.equal([]);
		n.destroy();
	});

	it("i7 on the node: the import waits for the restored funding watches, so a peer close of the earlier funding read at the start refuses with the gate's reason", async () => {
		const m = await nodes(2248_495, { storage: true });
		const file = bobExport(m);
		const bobF0 = bobEarlierClose(m);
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
		forgetRecord(m.channel());
		persist(m);
		conflictAt(m, 195);
		const leg = m.channel().getFullState().preSpliceSpendWatches![0];
		m.backend.setTx(bobF0);
		m.backend.setHistory(computeScriptHash(Buffer.from(leg.script, 'hex')), [
			{ txid: bobF0.getId(), height: 199 }
		]);
		restart(m);
		// Asked at once: it answers only after the first read.
		const r = await m.alice.importEarlierSignature(m.channelId, file, {
			earlierFundingSatoshis: 1_000_000
		});
		expect(r).to.deep.equal({
			ok: false,
			error: IMPORT + `the earlier funding is already spent by ${bobF0.getId()}`
		});
		expect(
			m.alice.getChannelManager().getMonitor(m.channelId)!.getFullState()
				.commitmentBroadcast!.txid
		).to.equal(bobF0.getId());
		expect(keptOf(m.channel(), 0), 'nothing written').to.equal(undefined);
		m.destroy();
	});

	it('i7 on the node: a node stopped before its funding watches read, and one whose chain watcher did not start, refuse; the export reads through the node, an unknown channel is not found', async () => {
		const hanging = new ChainBackend(200);
		hanging.subscribeToHeaders = (): Promise<void> => new Promise(() => {});
		const stopping = new LightningNode({
			...makeNodeConfig(TAG, 2248_497),
			chainBackend: hanging
		});
		const pending = stopping.importEarlierSignature(crypto.randomBytes(32), {});
		await tick(20);
		stopping.destroy();
		const stopped = {
			ok: false,
			error: IMPORT + 'the node stopped before its funding watches read'
		};
		expect(await pending).to.deep.equal(stopped);
		expect(
			await stopping.importEarlierSignature(crypto.randomBytes(32), {})
		).to.deep.equal(stopped);

		// The wait the 60 s timer ends, not the read: answered as unread
		// (diff review N3).
		const clock = sinon.useFakeTimers({
			now: Date.now(),
			toFake: ['setTimeout', 'clearTimeout']
		});
		let late: LightningNode | undefined;
		try {
			const slow = new ChainBackend(200);
			slow.subscribeToHeaders = (): Promise<void> => new Promise(() => {});
			late = new LightningNode({
				...makeNodeConfig(TAG, 2248_496),
				chainBackend: slow
			});
			let answered: unknown;
			void late
				.importEarlierSignature(crypto.randomBytes(32), {})
				.then((r) => (answered = r));
			await clock.tickAsync(59_000);
			expect(answered, 'still waiting').to.equal(undefined);
			await clock.tickAsync(1_000);
			expect(answered).to.deep.equal({
				ok: false,
				error:
					IMPORT +
					'the restored funding watches were not read within 60 s; try again once the chain watcher has read them',
				code: 'FUNDINGS_UNREAD'
			});
		} finally {
			clock.restore();
			late?.destroy();
		}

		const failing = new ChainBackend(200);
		failing.subscribeToHeaders = async (): Promise<void> => {
			throw new Error('no electrum');
		};
		const unread = new LightningNode({
			...makeNodeConfig(TAG, 2248_498),
			chainBackend: failing
		});
		unread.on('node:error', () => {});
		expect(
			await unread.importEarlierSignature(crypto.randomBytes(32), {})
		).to.deep.equal({
			ok: false,
			error:
				IMPORT +
				'the chain watcher did not start in this run, so no funding watch was read; restart the node once Electrum answers',
			code: 'FUNDINGS_UNREAD'
		});
		unread.destroy();

		const n = await nodes(2248_499);
		const unknown = crypto.randomBytes(32);
		expect(n.bob.exportEarlierSignature(unknown)).to.deep.equal({
			ok: false,
			error: `Channel not found: ${hex(unknown)}`,
			code: 'CHANNEL_NOT_FOUND'
		});
		expect(
			await n.alice.importEarlierSignature(unknown, {
				...bobExport(n),
				channelId: hex(unknown)
			})
		).to.deep.equal({
			ok: false,
			error: `Channel not found: ${hex(unknown)}`,
			code: 'CHANNEL_NOT_FOUND'
		});
		n.destroy();
	});
});
