/**
 * What a channel held on an adopted zero-conf splice that can never confirm
 * refuses (issue #2248, part b2).
 *
 * Part b1 detects the confirmed competing spend of a splice input and
 * records the hold on the splice's entry. This part makes the channel act on
 * it. Below six confirmations the soft hold refuses new HTLCs both ways and
 * nothing else. From six the full hold refuses every update of ours, every
 * commitment of ours, the peer's commitment_signed (a warning and a
 * disconnect, never a revoke_and_ack), splices and cooperative closes both
 * ways and every force close; the HTLC deadline backstops and the stuck
 * scan stand down, and the peer is warned once per connection.
 * Reestablish, retransmissions of what was already sent, the peer's
 * revoke_and_ack and every chain path stay allowed.
 *
 * The channels run option_static_remotekey, option_anchors_zero_fee_htlc_tx
 * and option_zeroconf, and every splice here is a real zero-conf adoption on
 * both sides: two channel managers back to back for the wire cases, two
 * nodes over a loopback for what the node decides.
 */

import { expect } from 'chai';
import crypto from 'crypto';
import * as bitcoin from 'bitcoinjs-lib';
import * as ecc from '@bitcoinerlab/secp256k1';
import type { IChainBackend } from '../../src/lightning/chain/chain-watcher';
import { computeScriptHash } from '../../src/lightning/chain/chain-watcher';
import { CommitmentType } from '../../src/lightning/chain/types';
import type { Channel } from '../../src/lightning/channel/channel';
import type { ChannelAction } from '../../src/lightning/channel/channel-actions';
import {
	ChannelActionType,
	ChannelErrorCode
} from '../../src/lightning/channel/channel-actions';
import type { IChannelManagerConfig } from '../../src/lightning/channel/channel-manager';
import { ChannelManager } from '../../src/lightning/channel/channel-manager';
import {
	ChannelState,
	DEFAULT_CHANNEL_CONFIG,
	HtlcDirection,
	HtlcState
} from '../../src/lightning/channel/types';
import { Feature, FeatureFlags } from '../../src/lightning/features/flags';
import { getPublicKey } from '../../src/lightning/crypto/ecdh';
import type { IChannelBasepoints } from '../../src/lightning/keys/derivation';
import type { ISigner } from '../../src/lightning/keys/signer';
import {
	decodeCommitmentSignedMessage,
	encodeCommitmentSignedMessage
} from '../../src/lightning/message/channel-commitment';
import { decodeChannelReestablishMessage } from '../../src/lightning/message/channel-reestablish';
import { decodeErrorMessage } from '../../src/lightning/message/error';
import { decodeTxAbortMessage } from '../../src/lightning/message/interactive-tx';
import { encodeStartBatchMessage } from '../../src/lightning/message/splice';
import { MessageType } from '../../src/lightning/message/types';
import { LightningNode } from '../../src/lightning/node/lightning-node';
import type {
	ILightningError,
	IStructuredLog
} from '../../src/lightning/node/types';
import { SpliceRefusalCode } from '../../src/lightning/node/types';
import {
	constructOnionPacket,
	encodeOnionPacket
} from '../../src/lightning/onion/construct';
import { decryptFailureMessage } from '../../src/lightning/onion/failures';
import { EXPIRY_TOO_SOON } from '../../src/lightning/onion/types';
import { decodeUpdateFailHtlcMessage } from '../../src/lightning/message/channel-update';
import { serializeChannelState } from '../../src/lightning/storage/serialization';
import { BeignetNode } from '../../src/cli/beignet-node';
import { makeNodeConfig } from './helpers/loopback-nodes';
import { writableState } from './helpers/writable-state';
import { COMMIT_ALL } from './helpers/channel-persistence';

bitcoin.initEccLib(ecc);

const tick = (ms = 40): Promise<void> => new Promise((r) => setTimeout(r, ms));
const display = (b: Buffer): string => Buffer.from(b).reverse().toString('hex');
const sha = (b: Buffer): Buffer =>
	crypto.createHash('sha256').update(b).digest();
const TAG = 'splice-adopted-conflict-refusals';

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

type Side = 'o' | 'a';

interface IWireMessage {
	from: Side;
	type: number;
	payload: Buffer;
}

/**
 * A FIFO wire between two endpoints: a message sent while another is being
 * handled waits its turn, as on a socket, so each direction keeps its order
 * and a reply never overtakes the message before it. `paused` queues without
 * delivering; `drop` keeps a message off the wire (in `dropped`).
 */
class Wire {
	log: IWireMessage[] = [];
	dropped: IWireMessage[] = [];
	paused = false;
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
		this.flush();
	}
	flush(): void {
		if (this.delivering || this.paused) return;
		this.delivering = true;
		try {
			while (!this.paused && this.queue.length > 0) {
				const m = this.queue.shift()!;
				this.log.push(m);
				this.deliver(m);
			}
		} finally {
			this.delivering = false;
		}
	}
	from(side: Side): IWireMessage[] {
		return this.log.filter((m) => m.from === side);
	}
}

interface IPair {
	om: ChannelManager;
	am: ChannelManager;
	oCh: Channel;
	aCh: Channel;
	id: Buffer;
	f0Txid: Buffer;
	op: string;
	ap: string;
	wire: Wire;
	disconnects: Array<{ from: Side; reason: string }>;
	errors: Array<{ from: Side; message: string }>;
}

function pair(seed: number): IPair {
	const oc = makeConfig(seed);
	const ac = makeConfig(seed + 1);
	const op = oc.localBasepoints.fundingPubkey.toString('hex');
	const ap = ac.localBasepoints.fundingPubkey.toString('hex');
	const om = new ChannelManager(oc);
	const am = new ChannelManager(ac);
	const disconnects: IPair['disconnects'] = [];
	const errors: IPair['errors'] = [];
	om.on('error', (_id: unknown, message: string) =>
		errors.push({ from: 'o', message })
	);
	am.on('error', (_id: unknown, message: string) =>
		errors.push({ from: 'a', message })
	);
	om.on('peer:disconnect-needed', (_peer: string, reason: string) =>
		disconnects.push({ from: 'o', reason })
	);
	am.on('peer:disconnect-needed', (_peer: string, reason: string) =>
		disconnects.push({ from: 'a', reason })
	);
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
	return { om, am, oCh, aCh, id, f0Txid, op, ap, wire, disconnects, errors };
}

function signerOf(m: ChannelManager, ch: Channel): ISigner {
	return (
		m as unknown as { signerFor(c: Channel, h: boolean): ISigner }
	).signerFor(ch, true);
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
	preC: Buffer;
	/** The acceptor's commitment on the earlier funding, at the adoption. */
	acceptorF0: bitcoin.Transaction;
	/** The adopted splice, display order. */
	spliceTxid: string;
}

/**
 * A pair with HTLC A settled (both sides hold a balance), B offered by the
 * opener and C by the acceptor left committed, across a real zero-conf
 * splice-in of 100,000 sat by the opener that both sides adopted.
 */
function setup(seed: number): ISetup {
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
	expect(
		p.om.addHtlc(
			p.id,
			30_000_000n,
			sha(crypto.randomBytes(32)),
			500_100,
			crypto.randomBytes(1366)
		).ok
	).to.equal(true);
	const preC = crypto.randomBytes(32);
	expect(
		p.am.addHtlc(p.id, 5_000_000n, sha(preC), 500_200, crypto.randomBytes(1366))
			.ok
	).to.equal(true);
	const acceptorF0 = planTx(p.aCh, signerOf(p.am, p.aCh));
	const q = p.om.initiateQuiescence(p.id);
	expect(q.ok, q.ok ? '' : q.error).to.equal(true);
	const wallet = spliceInWallet(100_000n, `pair-${seed}`);
	p.oCh.setSpliceInInputs([wallet.walletInput], wallet.changeScript);
	const sp = p.om.initiateSplice(p.id, 100_000n, 253);
	expect(sp.ok, sp.ok ? '' : sp.error).to.equal(true);
	for (const ch of [p.oCh, p.aCh]) {
		const s = ch.getFullState();
		expect(s.state, 'adopted at zero confirmations').to.equal(
			ChannelState.NORMAL
		);
		expect(s.unconfirmedSpliceTxs).to.have.length(1);
		expect(s.fundingTxid!.equals(p.f0Txid)).to.equal(false);
	}
	return {
		p,
		preC,
		acceptorF0,
		spliceTxid: display(p.oCh.getFullState().fundingTxid!)
	};
}

/** The competing spend the hold records (b1 records it from the chain). */
const CONFLICT = {
	txid: crypto.randomBytes(32).toString('hex'),
	inputIndex: 1,
	height: 195
};

function hold(ch: Channel, spliceTxid: string): void {
	expect(ch.markAdoptedSpliceConflicted(spliceTxid, CONFLICT)).to.equal(true);
}

/**
 * The entry's kept signatures deleted, as on a row adopted before they were
 * kept: no commitment on the earlier funding is then safe to publish, and
 * every force close stays refused (part c opens that exit otherwise).
 */
function forgetKept(ch: Channel): void {
	const kept = writableState(ch).unconfirmedSpliceTxs![0].previous!;
	delete kept.remoteCommitmentSignature;
	delete kept.remoteHtlcSignatures;
}

/** b2's force close refusal with part c's reason for a row with no kept signatures. */
function forceCloseRefusal(C: string, earlier: string): string {
	return (
		`Cannot force close: ${C}, so a commitment on it cannot be mined; ` +
		`no commitment on the earlier funding ${earlier} is safe to publish ` +
		'(its signature was not kept (adopted before this version))'
	);
}

/** Section 3's core text C. */
function core(spliceTxid: string, c = CONFLICT): string {
	return (
		`the funding transaction ${spliceTxid} can never confirm: its input ` +
		`${c.inputIndex} was spent by ${c.txid} at height ${c.height}`
	);
}

function errorOf(actions: ChannelAction[]): string | undefined {
	const e = actions.find((a) => a.type === ChannelActionType.ERROR) as
		| { message: string }
		| undefined;
	return e?.message;
}

function rowOf(ch: Channel): string {
	return JSON.stringify(serializeChannelState(ch.getFullState()));
}

/** The row's fields that differ from `before`, a rowOf string. */
function changedFields(ch: Channel, before: string): string[] {
	const a = JSON.parse(before) as Record<string, unknown>;
	const b = JSON.parse(rowOf(ch)) as Record<string, unknown>;
	return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(
		(k) => JSON.stringify(a[k]) !== JSON.stringify(b[k])
	);
}

function warningsFrom(wire: Wire, side: Side): string[] {
	return wire
		.from(side)
		.filter((m) => m.type === MessageType.WARNING)
		.map((m) => decodeErrorMessage(m.payload).data.toString('ascii'));
}

const DEST = bitcoin.payments.p2wpkh({ pubkey: Buffer.alloc(33, 2) }).output!;

// ─────────────── Two nodes over a loopback ───────────────

/** A chain backend whose tip, history, transactions and refusals a test sets. */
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
	dropTx(txid: string): void {
		this.txs.delete(txid);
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
		return bitcoin.Transaction.fromHex(hex).getId();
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
	channelId: Buffer;
	/** The earlier funding, display order. */
	f0: string;
	splice: bitcoin.Transaction;
	spliceTxid: string;
	coin: IWallet;
	coinScriptHash: string;
	coinInputIndex: number;
	conflict: bitcoin.Transaction;
	wire: { log: Array<{ from: 'a' | 'b'; type: number }> };
	/** Drop a message on its way, kept in `dropped` for a later delivery. */
	drop: (from: 'a' | 'b', type: number) => boolean;
	dropped: Array<{ from: 'a' | 'b'; type: number; payload: Buffer }>;
	deliver: (m: { from: 'a' | 'b'; type: number; payload: Buffer }) => void;
	errors: ILightningError[];
	logs: IStructuredLog[];
	channel: () => Channel;
	bobChannel: () => Channel;
	destroy: () => void;
}

/**
 * Alice (with a chain backend at tip 200) opens to Bob with 300,000 sat
 * pushed, both switch to anchors and zero-conf, and Alice splices in a coin
 * the test holds; both adopt. The coin's script history shows its parent
 * alone, so the first read finds nothing.
 */
async function nodes(seed: number): Promise<INodes> {
	const backend = new ChainBackend(200);
	const alice = new LightningNode({
		...makeNodeConfig(TAG, seed),
		chainBackend: backend
	});
	const bob = new LightningNode(makeNodeConfig(TAG, seed + 1));
	const errors: ILightningError[] = [];
	const logs: IStructuredLog[] = [];
	alice.on('node:error', (e) => errors.push(e));
	alice.on('log', (l: IStructuredLog) => logs.push(l));
	bob.on('node:error', () => {});
	const fx = {
		wire: { log: [] as Array<{ from: 'a' | 'b'; type: number }> },
		drop: (_from: 'a' | 'b', _type: number): boolean => false,
		dropped: [] as INodes['dropped']
	};
	const deliver = (m: {
		from: 'a' | 'b';
		type: number;
		payload: Buffer;
	}): void => {
		fx.wire.log.push({ from: m.from, type: m.type });
		if (m.from === 'a')
			bob.handlePeerMessage(alice.getNodeId(), m.type, m.payload);
		else alice.handlePeerMessage(bob.getNodeId(), m.type, m.payload);
	};
	alice.on('message:outbound', (pk: string, type: number, payload: Buffer) => {
		if (pk !== bob.getNodeId()) return;
		if (fx.drop('a', type)) fx.dropped.push({ from: 'a', type, payload });
		else deliver({ from: 'a', type, payload });
	});
	bob.on('message:outbound', (pk: string, type: number, payload: Buffer) => {
		if (pk !== alice.getNodeId()) return;
		if (fx.drop('b', type)) fx.dropped.push({ from: 'b', type, payload });
		else deliver({ from: 'b', type, payload });
	});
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
	}
	const entry = aCh.getFullState().unconfirmedSpliceTxs![0];
	const splice = bitcoin.Transaction.fromHex(entry.txHex);
	const coinInputIndex = splice.ins.findIndex((i) =>
		Buffer.from(i.hash).equals(coin.parent.getHash())
	);
	expect(coinInputIndex).to.be.greaterThan(-1);
	const conflict = spendOf(coin.parent.getId(), 0);
	backend.setTx(splice, conflict);
	return Object.assign(fx, {
		alice,
		bob,
		backend,
		channelId,
		f0: display(f0Txid),
		splice,
		spliceTxid: splice.getId(),
		coin,
		coinScriptHash,
		coinInputIndex,
		conflict,
		deliver,
		errors,
		logs,
		channel: (): Channel => alice.getChannelManager().getChannel(channelId)!,
		bobChannel: (): Channel => bob.getChannelManager().getChannel(channelId)!,
		destroy: (): void => {
			alice.destroy();
			bob.destroy();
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
	const held = n.channel().fundingConflict();
	expect(held, 'the full hold').to.not.equal(null);
	return core(n.spliceTxid, {
		txid: n.conflict.getId(),
		inputIndex: n.coinInputIndex,
		height: 195
	});
}

function logsOf(n: INodes, action: string): IStructuredLog[] {
	return n.logs.filter((l) => l.action === action);
}

/** An HTLC of `amountMsat` from Bob to Alice, final at Alice, for her invoice. */
function bobPaysAlice(n: INodes, amountMsat: bigint): Buffer {
	const inv = n.alice.createInvoice({ amountMsat, description: 'r1' });
	const sessionKey = crypto.randomBytes(32);
	const alicePub = Buffer.from(n.alice.getNodeId(), 'hex');
	const packet = constructOnionPacket(
		sessionKey,
		[
			{
				pubkey: alicePub,
				payload: {
					amountToForwardMsat: amountMsat,
					outgoingCltvValue: 400,
					paymentSecret: inv.paymentSecret,
					totalMsat: amountMsat
				}
			}
		],
		inv.paymentHash
	);
	const added = n.bob
		.getChannelManager()
		.addHtlc(
			n.channelId,
			amountMsat,
			inv.paymentHash,
			400,
			encodeOnionPacket(packet)
		);
	expect(added.ok, added.ok ? '' : added.error).to.equal(true);
	return inv.paymentHash;
}

// ─────────────── r1 to r6 ───────────────

describe('An adopted zero-conf splice that can never confirm: the refusals (issue #2248, b2)', function () {
	this.timeout(30_000);

	it('r1 the full hold: every refusal of ours with its text, on a real adopted pair, and nothing written or sent', () => {
		const s = setup(2248_201);
		const { p } = s;
		hold(p.oCh, s.spliceTxid);
		forgetKept(p.oCh);
		const C = core(s.spliceTxid);
		const before = rowOf(p.oCh);
		const sent = p.wire.from('o').length;

		// Our adds.
		const add = p.om.addHtlc(
			p.id,
			1_000_000n,
			sha(crypto.randomBytes(32)),
			500_300,
			crypto.randomBytes(1366)
		);
		expect(add.ok).to.equal(false);
		expect(add.error).to.equal(
			`Cannot add HTLC: ${C}, so the channel signs no new commitments`
		);
		expect(add.code).to.equal(ChannelErrorCode.HELD);
		expect(p.oCh.canOfferHtlcSet([1_000_000n])).to.equal(false);
		expect(p.oCh.acceptsNewHtlcs()).to.equal(false);
		expect(p.oCh.isHtlcUsable(), 'still NORMAL').to.equal(true);

		// Our settles, fails and fee: the drains keep them queued.
		expect(p.oCh.canSettleHtlcs()).to.equal(false);
		expect(p.oCh.canFulfillHtlc(0n)).to.equal(false);
		expect(errorOf(p.oCh.fulfillHtlc(0n, s.preC))).to.equal(
			`Cannot settle HTLC: ${C}`
		);
		expect(errorOf(p.oCh.failHtlc(0n, Buffer.alloc(32)))).to.equal(
			`Cannot fail HTLC: ${C}`
		);
		expect(
			errorOf(
				p.oCh.failMalformedHtlc(0n, Buffer.alloc(32), 0x8000 | 0x4000 | 5)
			)
		).to.equal(`Cannot fail HTLC: ${C}`);
		expect(errorOf(p.oCh.updateFee(5_000))).to.equal(`Cannot update fee: ${C}`);

		// Our commitments.
		expect(errorOf(p.oCh.signCommitment(Buffer.alloc(64), []))).to.equal(
			`Cannot sign a commitment: ${C}`
		);
		const auto = p.om.autoSignAndSendCommitment(p.id);
		expect(auto.ok).to.equal(false);
		expect(auto.error).to.equal(`Cannot sign a commitment: ${C}`);

		// Splices: not a busy state, nothing transient about it.
		expect(p.oCh.spliceBusyReason()).to.equal(`Cannot splice: ${C}`);
		const splice = p.om.initiateSplice(p.id, 10_000n, 253);
		expect(splice.ok).to.equal(false);
		expect(splice.error).to.equal(`Cannot splice: ${C}`);
		expect(splice.code).to.equal(ChannelErrorCode.HELD);

		// Cooperative close.
		const shutdown = p.om.initiateShutdown(p.id, DEST);
		expect(shutdown.ok).to.equal(false);
		expect(shutdown.error).to.equal(
			`Cannot close cooperatively: ${C}, so no close of it can be mined`
		);
		expect(p.oCh.beginClosingNegotiationIfReady()).to.equal(false);

		// Force close.
		const plan = p.oCh.prepareForceClose(signerOf(p.om, p.oCh));
		expect(plan.ok).to.equal(false);
		expect((plan as { error: string }).error).to.equal(
			forceCloseRefusal(C, display(p.f0Txid))
		);

		expect(changedFields(p.oCh, before), 'nothing written').to.deep.equal([]);
		expect(p.wire.from('o').length, 'nothing sent').to.equal(sent);
	});

	it('r1 the soft hold below six: our add refused, the peer add failed back, nothing else refused, lifted by a mempool read', async () => {
		const n = await nodes(2248_211);
		const am = n.alice.getChannelManager();
		// A stale report and one naming the shared input are no hold.
		const watcher = n.alice.getChainWatcher()!;
		watcher.emit(
			'splice:input-conflict-seen',
			n.channelId,
			n.spliceTxid,
			n.conflict.getId(),
			n.coinInputIndex,
			201,
			1,
			false
		);
		watcher.emit(
			'splice:input-conflict-seen',
			n.channelId,
			n.spliceTxid,
			n.conflict.getId(),
			n.coinInputIndex === 0 ? 1 : 0,
			201,
			1,
			true
		);
		expect(n.channel().fundingConflictSeen()).to.equal(null);

		// One confirmation: the soft hold.
		conflictAt(n, 201);
		await blocks(n, 201);
		expect(n.channel().fundingConflictSeen()).to.deep.equal({
			spliceTxid: n.spliceTxid,
			depth: 1
		});
		expect(n.channel().fundingConflict(), 'not the full hold').to.equal(null);
		const info = n.alice
			.listChannels()
			.find((c) => c.channelId.equals(n.channelId))!;
		expect(info.htlcUsable).to.equal(false);
		expect(info.spendableOutboundMsat).to.equal(0n);
		expect(info.fundingConflict).to.equal(undefined);
		expect(logsOf(n, 'adopted_conflict_soft')).to.have.length(1);

		// Our add: refused with the soft text.
		const add = am.addHtlc(
			n.channelId,
			1_000_000n,
			sha(crypto.randomBytes(32)),
			500,
			crypto.randomBytes(1366)
		);
		expect(add.ok).to.equal(false);
		expect(add.error).to.equal(
			`Cannot add HTLC: a competing spend of the channel's funding transaction ${n.spliceTxid} is confirmed at depth 1`
		);
		expect(add.code).to.equal(ChannelErrorCode.HELD);
		expect(n.channel().canOfferHtlcSet([1_000_000n])).to.equal(false);

		// Nothing else: a fee round of ours completes.
		const L = n.channel().getFullState().localCommitmentNumber;
		expect(n.channel().canSettleHtlcs()).to.equal(true);
		expect(n.channel().spliceBusyReason()).to.equal(null);
		const fee = am.updateChannelFee(n.channelId, 2_000);
		expect(fee.ok, fee.ok ? '' : fee.error).to.equal(true);
		await tick(60);
		expect(n.channel().getFullState().localCommitmentNumber).to.equal(L + 1n);

		// The peer's add: committed, stamped, failed back, never settled.
		const hash = bobPaysAlice(n, 2_000_000n);
		await tick(120);
		const received = [...n.channel().getFullState().htlcs.values()].filter(
			(h) => h.direction === HtlcDirection.RECEIVED
		);
		expect(
			[...n.bobChannel().getFullState().htlcs.values()].filter((h) =>
				h.paymentHash.equals(hash)
			),
			"gone from bob's side: failed back and the removal signed"
		).to.have.length(0);
		expect(received, "and from alice's").to.have.length(0);
		expect(logsOf(n, 'refused_funding_conflict')).to.have.length(1);
		expect(
			n.wire.log.filter(
				(m) => m.from === 'a' && m.type === MessageType.UPDATE_FULFILL_HTLC
			)
		).to.have.length(0);
		expect(
			n.wire.log.filter(
				(m) => m.from === 'a' && m.type === MessageType.UPDATE_FAIL_HTLC
			)
		).to.have.length(1);

		// A mempool read lifts it, and the latch is reset with the watches.
		conflictAt(n, 0);
		await blocks(n, 202);
		expect(n.channel().fundingConflictSeen()).to.equal(null);
		expect(n.channel().canOfferHtlcSet([1_000_000n])).to.equal(true);
		expect(
			logsOf(n, 'adopted_conflict_soft_cleared').map((l) => l.data?.reason)
		).to.deep.equal(['mempool']);
		conflictAt(n, 203);
		await blocks(n, 203);
		expect(
			n.channel().fundingConflictSeen(),
			'a re-confirmation'
		).to.deep.equal({ spliceTxid: n.spliceTxid, depth: 1 });

		// The full hold takes over at six, the soft hold gone with it, even
		// when the soft hold's own read of that block fails (the coin's
		// parent no longer served; the watch already holds its script).
		n.backend.dropTx(n.coin.parent.getId());
		await blocks(n, 208);
		expect(n.channel().fundingConflict()).to.not.equal(null);
		expect(n.channel().fundingConflictSeen()).to.equal(null);
		n.destroy();
	});

	it('r1 an add admitted under the soft hold is failed back even once it lifted, and its stamp survives the row', async () => {
		const n = await nodes(2248_216);
		conflictAt(n, 201);
		await blocks(n, 201);
		expect(n.channel().fundingConflictSeen()).to.not.equal(null);
		// Bob's add lands; alice's revoke for it, and all she sends after it,
		// wait.
		let cut = false;
		n.drop = (from, type): boolean => {
			if (from === 'a' && type === MessageType.REVOKE_AND_ACK) cut = true;
			return from === 'a' && cut;
		};
		bobPaysAlice(n, 2_000_000n);
		await tick(60);
		const entry = [...n.channel().getFullState().htlcs.values()].find(
			(h) => h.direction === HtlcDirection.RECEIVED
		)!;
		expect(entry.addedWhileFundingConflicted).to.equal(true);
		expect(
			rowOf(n.channel()).includes('"addedWhileFundingConflicted":true'),
			'persisted'
		).to.equal(true);
		// The hold lifts before the round completes.
		conflictAt(n, 0);
		await blocks(n, 202);
		expect(n.channel().fundingConflictSeen()).to.equal(null);
		n.drop = (): boolean => false;
		for (const m of n.dropped.splice(0)) n.deliver(m);
		await tick(120);
		expect(logsOf(n, 'refused_funding_conflict')).to.have.length(1);
		expect(
			n.wire.log.filter(
				(m) => m.from === 'a' && m.type === MessageType.UPDATE_FULFILL_HTLC
			)
		).to.have.length(0);
		n.destroy();
	});

	it('r1 a received HTLC made irrevocable under the full hold is decided once the hold lifts, not dropped', async () => {
		const n = await nodes(2248_217);
		// Bob pays alice before any hold; bob's last revoke_and_ack, the one
		// that makes the add irrevocable at alice, is held back.
		n.drop = (from, type): boolean =>
			from === 'b' && type === MessageType.REVOKE_AND_ACK;
		const hash = bobPaysAlice(n, 2_000_000n);
		await tick(60);
		expect(n.dropped.map((m) => m.type)).to.deep.equal([
			MessageType.REVOKE_AND_ACK
		]);
		const entry = [...n.channel().getFullState().htlcs.values()].find((h) =>
			h.paymentHash.equals(hash)
		)!;
		expect(
			entry.addedWhileFundingConflicted,
			'admitted before any hold'
		).to.equal(undefined);
		await fullHold(n);
		// The revoke arrives under the hold: the add is irrevocable, and
		// nothing of ours answers it while held.
		n.drop = (): boolean => false;
		for (const m of n.dropped.splice(0)) n.deliver(m);
		await tick(60);
		const answered = (): number =>
			n.wire.log.filter(
				(m) =>
					m.from === 'a' &&
					(m.type === MessageType.UPDATE_FULFILL_HTLC ||
						m.type === MessageType.UPDATE_FAIL_HTLC)
			).length;
		expect(answered(), 'nothing while held').to.equal(0);
		// The chain shows the splice: the hold lifts on the live connection.
		n.backend.setHistory(n.coinScriptHash, [
			{ txid: n.coin.parent.getId(), height: 100 },
			{ txid: n.spliceTxid, height: 0 }
		]);
		await blocks(n, 202, 203);
		expect(n.channel().fundingConflict(), 'lifted').to.equal(null);
		expect(
			answered(),
			'decided once the hold lifts, not left to its expiry'
		).to.equal(1);
		n.destroy();
	});

	it('r1 a forward parked under the full hold on a restored row is offered once at the lift, not by the restore repair and the drain both', async () => {
		const n = await nodes(2248_219);
		const node = n.alice as unknown as {
			scidToChannelId: Map<string, Buffer>;
			forwardedHtlcs: Map<string, { inChannelId: Buffer; inHtlcId: bigint }>;
		};
		const scidHex = [...node.scidToChannelId.entries()].find(([, id]) =>
			id.equals(n.channelId)
		)?.[0];
		expect(scidHex, 'the channel has a short channel id').to.not.equal(
			undefined
		);
		// Bob pays his own invoice through alice, back over the same channel:
		// a forward at alice. Bob's last revoke_and_ack is held back.
		const inv = n.bob.createInvoice({
			amountMsat: 2_000_000n,
			description: 'r1 loop'
		});
		const onion = encodeOnionPacket(
			constructOnionPacket(
				crypto.randomBytes(32),
				[
					{
						pubkey: Buffer.from(n.alice.getNodeId(), 'hex'),
						payload: {
							shortChannelId: Buffer.from(scidHex!, 'hex'),
							amountToForwardMsat: 2_000_000n,
							outgoingCltvValue: 400
						}
					},
					{
						pubkey: Buffer.from(n.bob.getNodeId(), 'hex'),
						payload: {
							amountToForwardMsat: 2_000_000n,
							outgoingCltvValue: 400,
							paymentSecret: inv.paymentSecret,
							totalMsat: 2_000_000n
						}
					}
				],
				inv.paymentHash
			)
		);
		n.drop = (from, type): boolean =>
			from === 'b' && type === MessageType.REVOKE_AND_ACK;
		const added = n.bob
			.getChannelManager()
			.addHtlc(n.channelId, 2_100_000n, inv.paymentHash, 600, onion);
		expect(added.ok, added.ok ? '' : added.error).to.equal(true);
		await tick(60);
		const inId = [...n.channel().getFullState().htlcs.values()].find((h) =>
			h.paymentHash.equals(inv.paymentHash)
		)!.id;
		await fullHold(n);
		// As after a restart whose channel_reestablish came under the hold: the
		// one-shot restore repair is still armed.
		(
			n.alice.getChannelManager() as unknown as {
				channelsAwaitingRestoreRepair: Set<string>;
			}
		).channelsAwaitingRestoreRepair.add(n.channelId.toString('hex'));
		// Bob's revoke_and_ack arrives under the hold: the add is irrevocable,
		// and its dispatch is parked.
		n.drop = (): boolean => false;
		for (const m of n.dropped.splice(0)) n.deliver(m);
		await tick(60);
		const legs = (): string[] =>
			[...node.forwardedHtlcs.entries()]
				.filter(
					([, f]) => f.inChannelId.equals(n.channelId) && f.inHtlcId === inId
				)
				.map(([outKey]) => outKey);
		expect(legs(), 'nothing forwarded while held').to.deep.equal([]);
		// The lift: alice's messages wait on the wire, as on a real one.
		n.drop = (from): boolean => from === 'a';
		n.backend.setHistory(n.coinScriptHash, [
			{ txid: n.coin.parent.getId(), height: 100 },
			{ txid: n.spliceTxid, height: 0 }
		]);
		await blocks(n, 202, 203);
		expect(n.channel().fundingConflict(), 'lifted').to.equal(null);
		expect(legs(), 'one outgoing HTLC for one incoming').to.have.length(1);
		expect(
			n.dropped.filter(
				(m) => m.from === 'a' && m.type === MessageType.UPDATE_ADD_HTLC
			)
		).to.have.length(1);
		n.destroy();
	});

	it('r1 the restore repair leaves a parked HTLC to the drain: a part that neither forwards nor resolves is dispatched once at the lift', async () => {
		const n = await nodes(2248_222);
		// One part of a payment to alice's invoice, the set not yet complete:
		// a dispatch adds it to the set and leaves it unresolved, with no
		// outgoing leg. Bob's last revoke_and_ack is held back.
		const inv = n.alice.createInvoice({
			amountMsat: 4_000_000n,
			description: 'r1 part'
		});
		const onion = encodeOnionPacket(
			constructOnionPacket(
				crypto.randomBytes(32),
				[
					{
						pubkey: Buffer.from(n.alice.getNodeId(), 'hex'),
						payload: {
							amountToForwardMsat: 2_000_000n,
							outgoingCltvValue: 400,
							paymentSecret: inv.paymentSecret,
							totalMsat: 4_000_000n
						}
					}
				],
				inv.paymentHash
			)
		);
		n.drop = (from, type): boolean =>
			from === 'b' && type === MessageType.REVOKE_AND_ACK;
		const added = n.bob
			.getChannelManager()
			.addHtlc(n.channelId, 2_000_000n, inv.paymentHash, 400, onion);
		expect(added.ok, added.ok ? '' : added.error).to.equal(true);
		await tick(60);
		const inId = [...n.channel().getFullState().htlcs.values()].find((h) =>
			h.paymentHash.equals(inv.paymentHash)
		)!.id;
		await fullHold(n);
		// As after a restart whose channel_reestablish came under the hold.
		(
			n.alice.getChannelManager() as unknown as {
				channelsAwaitingRestoreRepair: Set<string>;
			}
		).channelsAwaitingRestoreRepair.add(n.channelId.toString('hex'));
		n.drop = (): boolean => false;
		for (const m of n.dropped.splice(0)) n.deliver(m);
		await tick(60);
		const dispatched = (): number =>
			logsOf(n, 'received').filter(
				(l) =>
					l.data?.channelId === n.channelId.toString('hex') &&
					l.data?.htlcId === inId.toString()
			).length;
		expect(dispatched(), 'parked, not dispatched').to.equal(1);
		n.backend.setHistory(n.coinScriptHash, [
			{ txid: n.coin.parent.getId(), height: 100 },
			{ txid: n.spliceTxid, height: 0 }
		]);
		await blocks(n, 202, 203);
		expect(n.channel().fundingConflict(), 'lifted').to.equal(null);
		expect(dispatched(), 'once more at the lift, by the drain alone').to.equal(
			2
		);
		n.destroy();
	});

	it('r1 the drain offers a parked HTLC only while it is unresolved: one forwarded or failed meanwhile is dropped from the park, the restore repair aside', async () => {
		for (const [seed, meanwhile] of [
			[2248_220, 'forwarded'],
			[2248_221, 'failed']
		] as const) {
			const n = await nodes(seed);
			const node = n.alice as unknown as {
				scidToChannelId: Map<string, Buffer>;
				forwardedHtlcs: Map<string, { inChannelId: Buffer; inHtlcId: bigint }>;
				parkedQuiescentHtlcs: Map<string, Array<{ htlcId: bigint }>>;
			};
			const scidHex = [...node.scidToChannelId.entries()].find(([, id]) =>
				id.equals(n.channelId)
			)![0];
			// A forward at alice, bob to bob over the one channel; bob's last
			// revoke_and_ack is held back.
			const inv = n.bob.createInvoice({
				amountMsat: 2_000_000n,
				description: `r1 drain ${meanwhile}`
			});
			const onion = encodeOnionPacket(
				constructOnionPacket(
					crypto.randomBytes(32),
					[
						{
							pubkey: Buffer.from(n.alice.getNodeId(), 'hex'),
							payload: {
								shortChannelId: Buffer.from(scidHex, 'hex'),
								amountToForwardMsat: 2_000_000n,
								outgoingCltvValue: 400
							}
						},
						{
							pubkey: Buffer.from(n.bob.getNodeId(), 'hex'),
							payload: {
								amountToForwardMsat: 2_000_000n,
								outgoingCltvValue: 400,
								paymentSecret: inv.paymentSecret,
								totalMsat: 2_000_000n
							}
						}
					],
					inv.paymentHash
				)
			);
			n.drop = (from, type): boolean =>
				from === 'b' && type === MessageType.REVOKE_AND_ACK;
			const added = n.bob
				.getChannelManager()
				.addHtlc(n.channelId, 2_100_000n, inv.paymentHash, 600, onion);
			expect(added.ok, added.ok ? '' : added.error).to.equal(true);
			await tick(60);
			const inId = [...n.channel().getFullState().htlcs.values()].find((h) =>
				h.paymentHash.equals(inv.paymentHash)
			)!.id;
			await fullHold(n);
			n.drop = (): boolean => false;
			for (const m of n.dropped.splice(0)) n.deliver(m);
			await tick(60);
			expect(
				node.parkedQuiescentHtlcs
					.get(n.channelId.toString('hex'))
					?.map((e) => e.htlcId),
				`${meanwhile}: parked`
			).to.deep.equal([inId]);
			// Resolved by another path while parked: its forward already out,
			// or the HTLC already failed back.
			if (meanwhile === 'forwarded') {
				// On a channel this node no longer lists, so the leg reads as
				// unresolved, not failed: nothing else retires it.
				node.forwardedHtlcs.set(`${'ee'.repeat(32)}:offered-99`, {
					inChannelId: n.channelId,
					inHtlcId: inId
				});
			} else {
				writableState(n.channel()).htlcs.get(`received-${inId}`)!.state =
					HtlcState.FAILED;
			}
			const offeredBefore = n.wire.log.filter(
				(m) => m.from === 'a' && m.type === MessageType.UPDATE_ADD_HTLC
			).length;
			// The lift: no restore repair is armed, so only the drain runs.
			n.drop = (from): boolean => from === 'a';
			n.backend.setHistory(n.coinScriptHash, [
				{ txid: n.coin.parent.getId(), height: 100 },
				{ txid: n.spliceTxid, height: 0 }
			]);
			await blocks(n, 202, 203);
			expect(n.channel().fundingConflict(), meanwhile).to.equal(null);
			expect(
				node.parkedQuiescentHtlcs.get(n.channelId.toString('hex')) ?? [],
				`${meanwhile}: dropped from the park`
			).to.deep.equal([]);
			expect(
				n.dropped.filter(
					(m) => m.from === 'a' && m.type === MessageType.UPDATE_ADD_HTLC
				).length +
					n.wire.log.filter(
						(m) => m.from === 'a' && m.type === MessageType.UPDATE_ADD_HTLC
					).length -
					offeredBefore,
				`${meanwhile}: not offered again`
			).to.equal(0);
			// No outgoing leg of the drain's: the stand-in leg aside, none for
			// this HTLC.
			expect(
				[...node.forwardedHtlcs.entries()].filter(
					([outKey, f]) =>
						!outKey.endsWith(':offered-99') &&
						f.inChannelId.equals(n.channelId) &&
						f.inHtlcId === inId
				),
				`${meanwhile}: no second outgoing leg`
			).to.deep.equal([]);
			n.destroy();
		}
	});

	it("r2 the peer's commitment_signed, plain and batched: a warning and a disconnect, no revoke_and_ack, nothing written", () => {
		const s = setup(2248_221);
		const { p } = s;
		hold(p.aCh, s.spliceTxid);
		const C = core(s.spliceTxid);
		const refusal = `Refusing commitment_signed: ${C}; this node signs no new commitments on it`;
		// The opener has not heard: it adds and signs. Its commitment_signed is
		// kept off the wire and handed over below.
		p.wire.drop = (m): boolean =>
			m.from === 'o' && m.type === MessageType.COMMITMENT_SIGNED;
		expect(
			p.om.addHtlc(
				p.id,
				1_000_000n,
				sha(crypto.randomBytes(32)),
				500_300,
				crypto.randomBytes(1366)
			).ok
		).to.equal(true);
		const signed = p.wire.dropped.find(
			(m) => m.type === MessageType.COMMITMENT_SIGNED
		)!;
		p.wire.drop = (): boolean => false;
		const L = p.aCh.getFullState().localCommitmentNumber;
		const before = rowOf(p.aCh);
		const sentBefore = p.wire.from('a').length;

		// Plain.
		p.am.handleMessage(p.op, MessageType.COMMITMENT_SIGNED, signed.payload);
		const plain = p.wire.from('a').slice(sentBefore);
		expect(plain.map((m) => m.type)).to.deep.equal([MessageType.WARNING]);
		expect(warningsFrom(p.wire, 'a')).to.deep.equal([refusal]);
		expect(p.disconnects).to.deep.equal([{ from: 'a', reason: refusal }]);
		expect(changedFields(p.aCh, before)).to.deep.equal([]);

		// Batched: the start_batch is taken, its first member meets the
		// refusal, and no batch reaches the batch handler.
		const ch = p.aCh as unknown as {
			_handleCommitmentSignedBatch: (...a: unknown[]) => unknown;
		};
		let batches = 0;
		const real = ch._handleCommitmentSignedBatch.bind(p.aCh);
		ch._handleCommitmentSignedBatch = (...a: unknown[]): unknown => {
			batches++;
			return real(...a);
		};
		p.am.handleMessage(
			p.op,
			MessageType.START_BATCH,
			encodeStartBatchMessage({
				channelId: p.id,
				batchSize: 2,
				messageType: MessageType.COMMITMENT_SIGNED
			})
		);
		expect(p.aCh.isCollectingBatch(), 'the batch is announced').to.equal(true);
		const member = encodeCommitmentSignedMessage({
			...decodeCommitmentSignedMessage(signed.payload),
			fundingTxid: Buffer.from(p.aCh.getFullState().fundingTxid!)
		});
		p.am.handleMessage(p.op, MessageType.COMMITMENT_SIGNED, member);
		expect(warningsFrom(p.wire, 'a'), 'at the first member').to.deep.equal([
			refusal,
			refusal
		]);
		expect(p.aCh.isCollectingBatch()).to.equal(false);
		p.am.handleMessage(p.op, MessageType.COMMITMENT_SIGNED, member);
		expect(batches).to.equal(0);
		expect(p.disconnects).to.have.length(3);
		expect(
			p.wire
				.from('a')
				.slice(sentBefore)
				.filter((m) => m.type !== MessageType.WARNING),
			'no revoke_and_ack, nothing else'
		).to.deep.equal([]);
		expect(p.aCh.getFullState().localCommitmentNumber).to.equal(L);
		expect(changedFields(p.aCh, before)).to.deep.equal([]);
	});

	it('r3 reconnect: our channel_reestablish names the adopted funding, one warning per connection, and what was already sent is retransmitted', () => {
		const s = setup(2248_231);
		const { p } = s;
		const C = core(s.spliceTxid);
		const warning = `${C}; this node signs no new commitments on this channel`;
		// The opener adds; the acceptor revokes and signs, and the connection
		// drops before either message leaves.
		p.wire.drop = (m): boolean => m.from === 'a';
		expect(
			p.om.addHtlc(
				p.id,
				1_000_000n,
				sha(crypto.randomBytes(32)),
				500_300,
				crypto.randomBytes(1366)
			).ok
		).to.equal(true);
		expect(p.wire.dropped.map((m) => m.type)).to.include.members([
			MessageType.REVOKE_AND_ACK,
			MessageType.COMMITMENT_SIGNED
		]);
		const aL = p.aCh.getFullState().localCommitmentNumber;
		p.wire.drop = (): boolean => false;
		p.wire.dropped = [];
		// The hold lands while apart.
		hold(p.aCh, s.spliceTxid);
		const reconnect = (): void => {
			p.om.handlePeerDisconnected(p.ap);
			p.am.handlePeerDisconnected(p.op);
			p.wire.paused = true;
			p.om.handlePeerReconnected(p.ap);
			p.am.handlePeerReconnected(p.op);
			p.wire.paused = false;
			p.wire.flush();
		};
		const from = p.wire.log.length;
		reconnect();
		const sentOnce = p.wire.log.slice(from).filter((m) => m.from === 'a');
		const reest = sentOnce.find(
			(m) => m.type === MessageType.CHANNEL_REESTABLISH
		)!;
		const decoded = decodeChannelReestablishMessage(reest.payload);
		expect(
			decoded.myCurrentFundingLocked?.txid.equals(
				p.aCh.getFullState().fundingTxid!
			),
			'TLV 5 names the adopted funding'
		).to.equal(true);
		const types = sentOnce.map((m) => m.type);
		expect(types, 'the revoke_and_ack already sent').to.include(
			MessageType.REVOKE_AND_ACK
		);
		expect(types, 'and the commitment_signed').to.include(
			MessageType.COMMITMENT_SIGNED
		);
		expect(types.indexOf(MessageType.CHANNEL_REESTABLISH)).to.equal(0);
		expect(
			warningsFrom(p.wire, 'a').filter((w) => w === warning)
		).to.have.length(1);
		// The peer's revoke_and_ack for the commitment signed before the hold
		// is taken.
		expect(p.aCh.getState()).to.equal(ChannelState.NORMAL);
		expect(p.aCh.getFullState().remoteRevocationNumber).to.equal(
			p.aCh.getFullState().remoteCommitmentNumber
		);
		expect(
			p.aCh.getFullState().localCommitmentNumber,
			'nothing new revoked'
		).to.equal(aL);
		// Once per connection: asked again on this one, nothing more.
		expect(p.aCh.takeFundingConflictWarning()).to.deep.equal([]);
		// The next connection is warned again.
		reconnect();
		expect(p.aCh.getState()).to.equal(ChannelState.NORMAL);
		expect(
			warningsFrom(p.wire, 'a').filter((w) => w === warning)
		).to.have.length(2);
		expect(
			p.wire.log
				.slice(from)
				.filter((m) => m.from === 'a' && m.type === MessageType.REVOKE_AND_ACK)
				.length,
			'no revoke_and_ack but the one sent before the hold'
		).to.equal(1);
		expect(p.aCh.getFullState().localCommitmentNumber).to.equal(aL);
	});

	it("r4 the peer's shutdown and splice_init are refused, the channel left as it was", () => {
		const s = setup(2248_241);
		const { p } = s;
		hold(p.aCh, s.spliceTxid);
		const C = core(s.spliceTxid);
		const before = rowOf(p.aCh);

		// shutdown: a warning and a disconnect, no shutdown back.
		expect(p.om.initiateShutdown(p.id, DEST).ok).to.equal(true);
		expect(warningsFrom(p.wire, 'a')).to.deep.equal([
			`Refusing shutdown: ${C}`
		]);
		expect(p.disconnects).to.deep.equal([
			{ from: 'a', reason: `Refusing shutdown: ${C}` }
		]);
		expect(
			p.wire.from('a').filter((m) => m.type === MessageType.SHUTDOWN)
		).to.have.length(0);
		expect(p.aCh.getState()).to.equal(ChannelState.NORMAL);
		expect(changedFields(p.aCh, before)).to.deep.equal([]);

		// splice_init: tx_abort on the wire, the quiescence unwound.
		const q = setup(2248_242);
		hold(q.p.aCh, q.spliceTxid);
		const C2 = core(q.spliceTxid);
		expect(q.p.om.initiateQuiescence(q.p.id).ok).to.equal(true);
		const wallet = spliceInWallet(50_000n, 'r4-second');
		q.p.oCh.setSpliceInInputs([wallet.walletInput], wallet.changeScript);
		const mark = q.p.wire.log.length;
		q.p.om.initiateSplice(q.p.id, 50_000n, 253);
		const fromAcceptor = q.p.wire.log.slice(mark).filter((m) => m.from === 'a');
		expect(fromAcceptor.map((m) => m.type)).to.deep.equal([
			MessageType.TX_ABORT
		]);
		expect(
			decodeTxAbortMessage(fromAcceptor[0].payload).data.toString()
		).to.equal('the channel funding can never confirm');
		expect(q.p.errors.map((e) => e.message)).to.include(`Cannot splice: ${C2}`);
		expect(q.p.aCh.getState()).to.equal(ChannelState.NORMAL);
		expect(q.p.aCh.isQuiescing()).to.equal(false);
		expect(q.p.aCh.getFullState().unconfirmedSpliceTxs).to.have.length(1);
	});

	it('r4 a close the shutdown exchange began before the hold signs nothing more and publishes nothing', () => {
		const p = pair(2248_245);
		const wallet = spliceInWallet(100_000n, 'r4-close');
		expect(p.om.initiateQuiescence(p.id).ok).to.equal(true);
		p.oCh.setSpliceInInputs([wallet.walletInput], wallet.changeScript);
		expect(p.om.initiateSplice(p.id, 100_000n, 253).ok).to.equal(true);
		const spliceTxid = display(p.oCh.getFullState().fundingTxid!);
		const C = core(spliceTxid);
		const broadcasts: Buffer[] = [];
		for (const m of [p.om, p.am]) {
			m.on('broadcast:tx', (tx: Buffer) => broadcasts.push(tx));
		}
		// Both shutdowns cross; the opener's first closing_signed waits.
		let cut = false;
		p.wire.drop = (m): boolean => {
			if (m.from === 'o' && m.type === MessageType.CLOSING_SIGNED) cut = true;
			return m.from === 'o' && cut;
		};
		expect(p.om.initiateShutdown(p.id, DEST).ok).to.equal(true);
		expect(p.oCh.getState()).to.equal(ChannelState.NEGOTIATING_CLOSING);
		expect(p.aCh.getState()).to.equal(ChannelState.NEGOTIATING_CLOSING);
		hold(p.oCh, spliceTxid);
		hold(p.aCh, spliceTxid);
		const mark = p.wire.log.length;
		p.wire.drop = (): boolean => false;
		for (const m of p.wire.dropped.splice(0)) p.wire.send(m);
		expect(warningsFrom(p.wire, 'a')).to.deep.equal([
			`Refusing closing_signed: ${C}`
		]);
		expect(
			p.wire.log
				.slice(mark)
				.filter((m) => m.from === 'a')
				.map((m) => m.type)
		).to.deep.equal([MessageType.WARNING]);
		// Our own stages, either negotiation, refuse.
		const ours = `Cannot close cooperatively: ${C}, so no close of it can be mined`;
		expect(errorOf(p.oCh.proposeClosingFee(Buffer.alloc(64)))).to.equal(ours);
		expect(
			errorOf(p.oCh.sendClosingComplete(1_000n, 0, () => Buffer.alloc(64)))
		).to.equal(ours);
		expect(
			errorOf(
				p.aCh.handleClosingComplete(
					{} as never,
					() => true,
					() => Buffer.alloc(64)
				)
			)
		).to.equal(`Refusing closing_complete: ${C}`);
		expect(errorOf(p.aCh.handleClosingSig({} as never, () => true))).to.equal(
			`Refusing closing_sig: ${C}`
		);
		// A channel still waiting in SHUTTING_DOWN does not move on to the
		// negotiation.
		writableState(p.aCh).state = ChannelState.SHUTTING_DOWN;
		expect(p.aCh.beginClosingNegotiationIfReady()).to.equal(false);
		expect(p.aCh.getState()).to.equal(ChannelState.SHUTTING_DOWN);
		writableState(p.aCh).state = ChannelState.NEGOTIATING_CLOSING;
		// A reconnect resumes nothing: the shutdowns go again, no proposal is
		// even tried.
		const again = p.wire.log.length;
		const errorsBefore = p.errors.length;
		p.om.handlePeerDisconnected(p.ap);
		p.am.handlePeerDisconnected(p.op);
		p.wire.paused = true;
		p.om.handlePeerReconnected(p.ap);
		p.am.handlePeerReconnected(p.op);
		p.wire.paused = false;
		p.wire.flush();
		const after = p.wire.log.slice(again).map((m) => m.type);
		expect(after).to.include(MessageType.SHUTDOWN);
		expect(after).to.not.include(MessageType.CLOSING_SIGNED);
		expect(after).to.not.include(MessageType.CLOSING_COMPLETE);
		expect(
			p.errors
				.slice(errorsBefore)
				.filter((e) => e.message.startsWith('Cannot close cooperatively'))
		).to.deep.equal([]);
		for (const ch of [p.oCh, p.aCh]) {
			expect(ch.getState()).to.equal(ChannelState.NEGOTIATING_CLOSING);
		}
		expect(broadcasts).to.deep.equal([]);
	});

	it('r4 a splice negotiation the hold races signs no commitment on the dead output', () => {
		const s = setup(2248_246);
		const { p } = s;
		expect(p.om.initiateQuiescence(p.id).ok).to.equal(true);
		const wallet = spliceInWallet(50_000n, 'r4-race');
		p.oCh.setSpliceInInputs([wallet.walletInput], wallet.changeScript);
		// The opener's tx_complete, and all it sends after, wait.
		let cut = false;
		p.wire.drop = (m): boolean => {
			if (m.from === 'o' && m.type === MessageType.TX_COMPLETE) cut = true;
			return m.from === 'o' && cut;
		};
		expect(p.om.initiateSplice(p.id, 50_000n, 253).ok).to.equal(true);
		expect(p.aCh.getState()).to.equal(ChannelState.SPLICING);
		hold(p.aCh, s.spliceTxid);
		const C = core(s.spliceTxid);
		const mark = p.wire.log.length;
		p.wire.drop = (): boolean => false;
		for (const m of p.wire.dropped.splice(0)) p.wire.send(m);
		expect(
			p.wire.log
				.slice(mark)
				.filter((m) => m.from === 'a')
				.map((m) => m.type),
			'no commitment_signed of ours'
		).to.not.include(MessageType.COMMITMENT_SIGNED);
		expect(
			p.errors.filter((e) => e.from === 'a').map((e) => e.message)
		).to.include(`Cannot sign a commitment: ${C}`);
		expect(p.aCh.getFullState().unconfirmedSpliceTxs).to.have.length(1);
	});

	it('r4 our splice when the hold lands: before our tx_signatures it is aborted', async () => {
		const n = await nodes(2248_243);
		const am = n.alice.getChannelManager();
		expect(am.initiateQuiescence(n.channelId).ok).to.equal(true);
		const second = spliceInWallet(50_000n, 'r4-ours');
		n.channel().setSpliceInInputs([second.walletInput], second.changeScript);
		// Bob's splice_ack is held up: the negotiation is live, nothing signed.
		n.drop = (from, type): boolean =>
			from === 'b' && type === MessageType.SPLICE_ACK;
		expect(am.initiateSplice(n.channelId, 50_000n, 253).ok).to.equal(true);
		expect(n.channel().getState()).to.equal(ChannelState.SPLICING);
		expect(n.channel().isSpliceBeforeOwnTxSignatures()).to.equal(true);
		const C = await fullHold(n);
		expect(n.channel().getState()).to.equal(ChannelState.NORMAL);
		expect(n.channel().isSpliceBeforeOwnTxSignatures()).to.equal(false);
		expect(n.channel().getFullState().spliceInFlight ?? null).to.equal(null);
		expect(
			n.wire.log.filter(
				(m) => m.from === 'a' && m.type === MessageType.TX_ABORT
			)
		).to.have.length(1);
		expect(n.channel().spliceBusyReason()).to.equal(`Cannot splice: ${C}`);
		n.destroy();
	});

	it('r4 a splice on top past our tx_signatures completes as a dead later entry, and nothing of it is published', async () => {
		const n = await nodes(2248_244);
		// Bob splices in on top: alice brought no input, so she signs first.
		const bobCoin = spliceInWallet(50_000n, 'r4-bob');
		n.backend.setTx(bobCoin.parent);
		const bm = n.bob.getChannelManager();
		expect(bm.initiateQuiescence(n.channelId).ok).to.equal(true);
		n.bobChannel().setSpliceInInputs(
			[bobCoin.walletInput],
			bobCoin.changeScript
		);
		// Bob's tx_signatures, and everything he sends after it, wait.
		let cut = false;
		n.drop = (from, type): boolean => {
			if (from === 'b' && type === MessageType.TX_SIGNATURES) cut = true;
			return from === 'b' && cut;
		};
		const broadcasts: string[] = [];
		n.alice
			.getChannelManager()
			.on('broadcast:tx', (tx: Buffer) =>
				broadcasts.push(bitcoin.Transaction.fromBuffer(tx).getId())
			);
		expect(bm.initiateSplice(n.channelId, 50_000n, 253).ok).to.equal(true);
		await tick(60);
		const inflight = n.channel().getFullState().spliceInFlight!;
		expect(inflight.sentTxSignatures, 'alice signed first').to.equal(true);
		const second = display(inflight.spliceTxid);
		await fullHold(n);
		expect(
			n.channel().getFullState().spliceInFlight,
			'not aborted'
		).to.not.equal(null);
		expect(n.channel().heldSpliceTxids()).to.include(second);
		// Bob's signatures arrive: alice completes and adopts it.
		n.drop = (): boolean => false;
		for (const m of n.dropped.splice(0)) n.deliver(m);
		await tick(120);
		const state = n.channel().getFullState();
		expect(
			state.unconfirmedSpliceTxs!.map((e) => display(e.txid))
		).to.deep.equal([n.spliceTxid, second]);
		expect(n.channel().fundingConflict()!.index).to.equal(0);
		expect(n.channel().heldSpliceTxids()).to.deep.equal([n.spliceTxid, second]);
		expect(broadcasts, 'never handed to the network').to.not.include(second);
		expect(
			n.errors.filter((e) => /Cannot abort splice/.test(e.message)),
			'no abort tried past our tx_signatures'
		).to.deep.equal([]);
		expect(
			n.backend.attempts.map((h) => bitcoin.Transaction.fromHex(h).getId())
		).to.not.include(second);
		n.destroy();
	});

	it("r5 the deadline backstops hold with HTLC_DEADLINE_HELD kind funding-conflict; 'user' and acceptStaleStateRisk refused", async () => {
		const n = await nodes(2248_251);
		const C = await fullHold(n);
		forgetKept(n.channel());
		// An offered HTLC of ours long past its expiry, its removal never signed.
		const hash = crypto.randomBytes(32);
		writableState(n.channel()).htlcs.set('offered-77', {
			id: 77n,
			amountMsat: 5_000_000n,
			paymentHash: hash,
			cltvExpiry: 150,
			onionRoutingPacket: Buffer.alloc(1366),
			direction: HtlcDirection.OFFERED,
			state: HtlcState.COMMITTED
		});
		// An inbound HTLC fulfilled, its removal never signed, at its claim
		// buffer; an inbound HTLC forwarded, its outgoing leg unresolved, at
		// its forward margin.
		writableState(n.channel()).htlcs.set('received-88', {
			id: 88n,
			amountMsat: 4_000_000n,
			paymentHash: crypto.randomBytes(32),
			cltvExpiry: 204,
			onionRoutingPacket: Buffer.alloc(1366),
			direction: HtlcDirection.RECEIVED,
			state: HtlcState.FULFILLED
		});
		writableState(n.channel()).htlcs.set('received-89', {
			id: 89n,
			amountMsat: 3_000_000n,
			paymentHash: crypto.randomBytes(32),
			cltvExpiry: 204,
			onionRoutingPacket: Buffer.alloc(1366),
			direction: HtlcDirection.RECEIVED,
			state: HtlcState.COMMITTED
		});
		(
			n.alice as unknown as {
				forwardedHtlcs: Map<string, { inChannelId: Buffer; inHtlcId: bigint }>;
			}
		).forwardedHtlcs.set(`${'ee'.repeat(32)}:offered-5`, {
			inChannelId: n.channelId,
			inHtlcId: 89n
		});
		await blocks(n, 202);
		const contexts = n.errors
			.filter((e) => e.code === 'HTLC_DEADLINE_HELD')
			.map((e) => /the (\w+) backstop is held/.exec(e.message)![1]);
		expect([...new Set(contexts)].sort()).to.deep.equal([
			'FORWARD_TIMEOUT_FORCE_CLOSE',
			'HTLC_CLAIM_FORCE_CLOSE',
			'HTLC_EXPIRY_FORCE_CLOSE'
		]);
		expect(
			n.errors.filter((e) =>
				[
					'HTLC_CLAIM_FORCE_CLOSE',
					'FORWARD_TIMEOUT_FORCE_CLOSE',
					'HTLC_EXPIRY_FORCE_CLOSE'
				].includes(e.code)
			),
			'no backstop claims a close'
		).to.deep.equal([]);
		const held = n.errors.filter(
			(e) =>
				e.code === 'HTLC_DEADLINE_HELD' &&
				e.message.includes('HTLC_EXPIRY_FORCE_CLOSE')
		);
		expect(held).to.have.length(1);
		const idHex = n.channelId.toString('hex');
		expect(held[0].message).to.equal(
			`channel ${idHex} HTLC 77 (payment hash ${hash.toString('hex')}) ` +
				`expires at height 150 and the chain is at 202, but the ` +
				`HTLC_EXPIRY_FORCE_CLOSE backstop is held: ${C}, so this node will ` +
				`not broadcast a commitment for it (funding-conflict hold). The ` +
				`HTLC's value is lost if nothing resolves it before the deadline. ` +
				`No commitment on the earlier funding ${n.f0} is safe for this node ` +
				`to publish; its funds come back through the peer's close of that ` +
				`funding, the chain taking the splice, or the peer's cooperation. ` +
				'HTLCs on this channel are lost unless the peer closes the earlier funding or cooperates.'
		);
		expect(
			logsOf(n, 'close_skipped_funding_conflict').length
		).to.be.greaterThanOrEqual(3);
		expect(n.channel().getState()).to.equal(ChannelState.NORMAL);

		// The operator's force close, with or without the acknowledgement.
		const refused = forceCloseRefusal(C, n.f0);
		const user = n.alice.forceCloseChannel(n.channelId, DEST);
		expect(user).to.deep.equal({ ok: false, error: refused });
		const bn = Object.create(BeignetNode.prototype) as BeignetNode;
		Object.assign(bn, { node: n.alice, sweepDestinationScript: DEST });
		expect(bn.forceCloseChannel(idHex, true)).to.deep.equal({
			ok: false,
			error: refused
		});
		expect(n.alice.closeChannel(n.channelId, DEST, true)).to.deep.include({
			ok: false,
			error: `Cannot close cooperatively: ${C}, so no close of it can be mined`
		});
		expect(n.channel().getState()).to.equal(ChannelState.NORMAL);
		n.destroy();
	});

	it('r5 the node around it: a splice-in refused for good, no fee round, nothing dispatched whatever its provenance, a held mutual close not rebroadcast', async () => {
		const n = await nodes(2248_254);
		const C = await fullHold(n);
		const node = n.alice as unknown as {
			fundingProvider: unknown;
			feeEstimator: unknown;
			lastKnownFeeratePerKw: number;
			checkAndUpdateFees(): Promise<void>;
			dispatchIncomingHtlc(
				id: Buffer,
				htlcId: bigint,
				amountMsat: bigint,
				hash: Buffer
			): void;
		};
		// The splice-in is refused, and not as a busy channel to retry.
		node.fundingProvider = {
			selectSpliceInputs: async (): Promise<never> => {
				throw new Error('never asked');
			}
		};
		expect(n.alice.spliceIn(n.channelId, 50_000n)).to.deep.equal({
			ok: false,
			error: `Cannot splice: ${C}`,
			code: SpliceRefusalCode.SPLICE_REFUSED
		});

		// The fee estimate moved: no update_fee is tried, so none fails.
		node.feeEstimator = { estimateFee: async (): Promise<number> => 50 };
		node.lastKnownFeeratePerKw = 0;
		await node.checkAndUpdateFees();
		expect(
			n.errors.filter((e) => e.code === 'UPDATE_FEE_FAILED')
		).to.deep.equal([]);

		// A received HTLC committed with no stamp, dispatched under the hold:
		// neither settled nor forwarded.
		const inv = n.alice.createInvoice({
			amountMsat: 3_000_000n,
			description: 'r5'
		});
		const alicePub = Buffer.from(n.alice.getNodeId(), 'hex');
		const onion = encodeOnionPacket(
			constructOnionPacket(
				crypto.randomBytes(32),
				[
					{
						pubkey: alicePub,
						payload: {
							amountToForwardMsat: 3_000_000n,
							outgoingCltvValue: 400,
							paymentSecret: inv.paymentSecret,
							totalMsat: 3_000_000n
						}
					}
				],
				inv.paymentHash
			)
		);
		writableState(n.channel()).htlcs.set('received-9', {
			id: 9n,
			amountMsat: 3_000_000n,
			paymentHash: inv.paymentHash,
			cltvExpiry: 400,
			onionRoutingPacket: onion,
			direction: HtlcDirection.RECEIVED,
			state: HtlcState.COMMITTED
		});
		node.dispatchIncomingHtlc(n.channelId, 9n, 3_000_000n, inv.paymentHash);
		await tick(40);
		expect(
			logsOf(n, 'refused_funding_conflict'),
			'parked, decided once the hold lifts'
		).to.have.length(0);
		expect(
			(
				n.alice as unknown as {
					parkedQuiescentHtlcs: Map<string, Array<{ htlcId: bigint }>>;
				}
			).parkedQuiescentHtlcs
				.get(n.channelId.toString('hex'))
				?.map((e) => e.htlcId)
		).to.deep.equal([9n]);
		expect(
			n.wire.log.filter(
				(m) =>
					m.from === 'a' &&
					(m.type === MessageType.UPDATE_FULFILL_HTLC ||
						m.type === MessageType.UPDATE_FAIL_HTLC)
			)
		).to.deep.equal([]);

		// A mutual close recorded on the dead output is not offered again.
		const before = n.backend.attempts.length;
		writableState(n.channel()).state = ChannelState.CLOSED;
		writableState(n.channel()).lastCooperativeCloseTxHex = n.conflict.toHex();
		expect(await n.alice.rebroadcastClose(n.channelId)).to.deep.equal({
			ok: false,
			error: `Cannot rebroadcast the close: ${C}, so no close of it can be mined`
		});
		expect(n.backend.attempts.length).to.equal(before);
		n.destroy();
	});

	it('r5 a restart publishes no mutual close of a held channel: the close on the dead output stays off the network', async () => {
		const n = await nodes(2248_255);
		await fullHold(n);
		// A mutual close on the splice's output, agreed before the hold and
		// never mined: the row is CLOSED and carries the signed close.
		const f1 = n.channel().getFullState();
		const close = spendOf(n.spliceTxid, f1.fundingOutputIndex).toHex();
		writableState(n.channel()).state = ChannelState.CLOSED;
		writableState(n.channel()).lastCooperativeCloseTxHex = close;
		expect(n.channel().fundingConflict(), 'held').to.not.equal(null);
		const before = n.backend.attempts.length;
		// What a start runs for every stored channel.
		await n.alice.restoreChainWatches();
		await tick(40);
		expect(
			n.backend.attempts.slice(before),
			'nothing published on the dead output'
		).to.not.include(close);
		n.destroy();
	});

	it('r5 the stuck scan skips a held channel, claims no close and drops its trackers, so a lifted hold brings no close', async () => {
		const n = await nodes(2248_252);
		await fullHold(n);
		forgetKept(n.channel());
		n.alice.getChannelManager().handlePeerDisconnected(n.bob.getNodeId());
		expect(n.channel().getState()).to.equal(ChannelState.AWAITING_REESTABLISH);
		const tracker = (
			n.alice as unknown as { _stuckChannelTracker: Map<string, number> }
		)._stuckChannelTracker;
		const idHex = n.channelId.toString('hex');
		const keys = [`reestablish:${idHex}`, `errored:${idHex}`, `stuck:${idHex}`];
		for (const k of keys) tracker.set(k, -5_000);
		await blocks(n, 202);
		expect(keys.filter((k) => tracker.has(k))).to.deep.equal([]);
		expect(
			n.errors.filter(
				(e) =>
					e.code === 'REESTABLISH_TIMEOUT_FORCE_CLOSED' ||
					/force-closing/.test(e.message)
			)
		).to.deep.equal([]);
		// The hold lifts while the channel is still apart from its peer.
		n.backend.setHistory(n.coinScriptHash, [
			{ txid: n.coin.parent.getId(), height: 100 },
			{ txid: n.spliceTxid, height: 0 }
		]);
		await blocks(n, 203);
		expect(n.channel().fundingConflict(), 'lifted').to.equal(null);
		await blocks(n, 204);
		expect(n.channel().getState()).to.equal(ChannelState.AWAITING_REESTABLISH);
		expect(
			n.errors.filter((e) => e.code === 'REESTABLISH_TIMEOUT_FORCE_CLOSED')
		).to.deep.equal([]);
		n.destroy();
	});

	it('r5 a hold that lifts on a live connection sends what it held back: an owed commitment_signed goes out without a reconnect, by either lift', async () => {
		for (const [seed, lift] of [
			[2248_256, 'splice-seen'],
			[2248_257, 'funding-watch']
		] as const) {
			const n = await nodes(seed);
			const am = n.alice.getChannelManager();
			const bm = n.bob.getChannelManager();
			// Crossed rounds: alice's add and commitment_signed wait on the wire
			// while bob adds and signs, so alice revokes for bob's add with her
			// own commitment_signed unrevoked, and owes the signature that covers
			// bob's add until bob's revoke_and_ack comes.
			n.drop = (from): boolean => from === 'a';
			for (const m of [am, bm]) {
				const added = m.addHtlc(
					n.channelId,
					1_000_000n,
					sha(crypto.randomBytes(32)),
					500,
					crypto.randomBytes(1366)
				);
				expect(added.ok, added.ok ? '' : added.error).to.equal(true);
			}
			await tick(40);
			expect(n.channel().needsCommitment(), 'owed').to.equal(true);
			// Alice's messages reach bob in order; bob's answers wait on the wire.
			n.drop = (from): boolean => from === 'b';
			for (const m of n.dropped.splice(0)) n.deliver(m);
			await tick(40);
			await fullHold(n);
			// Bob's revoke_and_ack arrives under the hold and is taken; nothing is
			// signed. His commitment_signed stays on the wire.
			const revoke = n.dropped.findIndex(
				(m) => m.type === MessageType.REVOKE_AND_ACK
			);
			expect(revoke).to.be.greaterThan(-1);
			n.deliver(n.dropped.splice(revoke, 1)[0]);
			await tick(40);
			expect(n.channel().needsCommitment(), 'still owed').to.equal(true);
			const signed = (): number =>
				n.wire.log.filter(
					(m) => m.from === 'a' && m.type === MessageType.COMMITMENT_SIGNED
				).length;
			const before = signed();
			// The chain shows the splice: the hold lifts, the connection stays up.
			if (lift === 'splice-seen') {
				n.backend.setHistory(n.coinScriptHash, [
					{ txid: n.coin.parent.getId(), height: 100 },
					{ txid: n.spliceTxid, height: 0 }
				]);
				await blocks(n, 202);
			} else {
				n.alice
					.getChainWatcher()!
					.emit('funding:confirmed', n.channelId, n.spliceTxid);
				await tick(80);
			}
			expect(n.channel().fundingConflict(), lift).to.equal(null);
			expect(n.channel().getState()).to.equal(ChannelState.NORMAL);
			expect(
				signed(),
				`the owed commitment_signed, at the ${lift} lift`
			).to.equal(before + 1);
			n.destroy();
		}
	});

	it('r5 the startup CPFP rearm of a close on the dead funding meets the refusal and returns quietly', async () => {
		const n = await nodes(2248_253);
		// A close of ours on the splice's output, before the hold.
		const closed = n.alice.forceCloseChannel(n.channelId, DEST);
		expect(closed.ok, closed.error ?? '').to.equal(true);
		expect(n.channel().getState()).to.equal(ChannelState.FORCE_CLOSED);
		forgetKept(n.channel());
		const C = await fullHold(n);
		const cm = n.alice.getChannelManager();
		const ch = n.channel();
		const plans: string[] = [];
		const forceClose = ch.forceClose.bind(ch);
		ch.forceClose = (
			...a: Parameters<Channel['forceClose']>
		): ChannelAction[] => {
			const actions = forceClose(...a);
			plans.push(errorOf(actions) ?? 'planned');
			return actions;
		};
		const broadcasts: Buffer[] = [];
		const errors: string[] = [];
		cm.on('broadcast:tx', (tx: Buffer) => broadcasts.push(tx));
		cm.on('error', (_id: unknown, message: string) => errors.push(message));
		const errorsBefore = n.errors.length;
		cm.rearmCommitmentCpfp(n.channelId, 10, 5);
		await tick(80);
		expect(plans).to.deep.equal([forceCloseRefusal(C, n.f0)]);
		expect(broadcasts).to.deep.equal([]);
		expect(errors).to.deep.equal([]);
		expect(n.errors.length).to.equal(errorsBefore);
		expect(ch.getState()).to.equal(ChannelState.FORCE_CLOSED);
		// A restart's restore of the row offers nothing on the dead output.
		const spendsF1 = (raw: Buffer | string): boolean =>
			(typeof raw === 'string'
				? bitcoin.Transaction.fromHex(raw)
				: bitcoin.Transaction.fromBuffer(raw)
			).ins.some((i) => display(Buffer.from(i.hash)) === n.spliceTxid);
		const attempts = n.backend.attempts.length;
		await n.alice.restoreChainWatches();
		await tick(80);
		expect(broadcasts.filter(spendsF1)).to.deep.equal([]);
		expect(n.backend.attempts.slice(attempts).filter(spendsF1)).to.deep.equal(
			[]
		);
		n.destroy();
	});

	it('r5 nothing is failed off chain while held: the margin fail and an owed refund wait and raise nothing, and the fail sent after the lift carries a readable reason', async () => {
		const n = await nodes(2248_258);
		await fullHold(n);
		const idHex = n.channelId.toString('hex');
		const node = n.alice as unknown as {
			receivedHtlcSharedSecrets: Map<string, Buffer>;
			owedHeldForwardFailures: Map<
				string,
				{ inChannelIdHex: string; fail: () => boolean }
			>;
		};
		// An inbound HTLC at the safety margin, dispatched long ago, with no
		// preimage and no forward: the margin fails it off chain. Its onion
		// secret is what makes the fail readable to the payer.
		const secret = crypto.randomBytes(32);
		writableState(n.channel()).htlcs.set('received-90', {
			id: 90n,
			amountMsat: 2_000_000n,
			paymentHash: crypto.randomBytes(32),
			cltvExpiry: 208,
			onionRoutingPacket: Buffer.alloc(1366),
			direction: HtlcDirection.RECEIVED,
			state: HtlcState.COMMITTED
		});
		node.receivedHtlcSharedSecrets.set(`${idHex}:90`, secret);
		// And a held-forward refund owed on another inbound HTLC.
		writableState(n.channel()).htlcs.set('received-91', {
			id: 91n,
			amountMsat: 2_000_000n,
			paymentHash: crypto.randomBytes(32),
			cltvExpiry: 400,
			onionRoutingPacket: Buffer.alloc(1366),
			direction: HtlcDirection.RECEIVED,
			state: HtlcState.COMMITTED
		});
		let owedTries = 0;
		node.owedHeldForwardFailures.set(`${idHex}:91`, {
			inChannelIdHex: idHex,
			fail: (): boolean => {
				owedTries++;
				return false;
			}
		});
		const refused = (): ILightningError[] =>
			n.errors.filter((e) => e.message.startsWith('Cannot fail HTLC'));
		await blocks(n, 202, 203);
		expect(refused(), 'no refusal raised on every block').to.deep.equal([]);
		expect(owedTries, 'the owed refund waits').to.equal(0);
		expect(node.receivedHtlcSharedSecrets.get(`${idHex}:90`)).to.deep.equal(
			secret
		);
		// The hold lifts; alice's messages are kept off the wire, bob knows
		// neither HTLC.
		n.drop = (from): boolean => from === 'a';
		n.backend.setHistory(n.coinScriptHash, [
			{ txid: n.coin.parent.getId(), height: 100 },
			{ txid: n.spliceTxid, height: 0 }
		]);
		await blocks(n, 204);
		expect(n.channel().fundingConflict(), 'lifted').to.equal(null);
		await blocks(n, 205);
		expect(owedTries, 'tried once the channel can settle').to.be.greaterThan(0);
		const fail = n.dropped.find(
			(m) =>
				m.type === MessageType.UPDATE_FAIL_HTLC &&
				decodeUpdateFailHtlcMessage(m.payload).id === 90n
		);
		expect(fail, 'the margin fail, after the lift').to.not.equal(undefined);
		const decrypted = decryptFailureMessage(
			[secret],
			decodeUpdateFailHtlcMessage(fail!.payload).reason
		);
		expect(decrypted?.failure.failureCode, 'readable').to.equal(
			EXPIRY_TOO_SOON
		);
		n.destroy();
	});

	it('r5 a row both restored unproven and held names the hold of the splice and its exit, not the acknowledged force close', async () => {
		const n = await nodes(2248_259);
		const C = await fullHold(n);
		writableState(n.channel()).restoreRecencyUnproven = true;
		writableState(n.channel()).htlcs.set('offered-78', {
			id: 78n,
			amountMsat: 5_000_000n,
			paymentHash: crypto.randomBytes(32),
			cltvExpiry: 150,
			onionRoutingPacket: Buffer.alloc(1366),
			direction: HtlcDirection.OFFERED,
			state: HtlcState.COMMITTED
		});
		await blocks(n, 202);
		const held = n.errors.filter((e) => e.code === 'HTLC_DEADLINE_HELD');
		expect(held).to.have.length(1);
		expect(held[0].message).to.include(`is held: ${C}, so this node`);
		expect(held[0].message).to.include('(funding-conflict hold)');
		expect(held[0].message).to.not.include('acceptStaleStateRisk');
		n.destroy();
	});

	it("r6 the peer's commitment on the earlier funding while held, also on a row force closed on the dead one: classified, swept, the record kept", () => {
		for (const [seed, closedFirst] of [
			[2248_261, false],
			[2248_262, true]
		] as const) {
			const s = setup(seed);
			const { p } = s;
			if (closedFirst) {
				const closed = p.om.forceClose(p.id, DEST, 10);
				expect(closed.ok, closed.error ?? '').to.equal(true);
				expect(p.oCh.getState()).to.equal(ChannelState.FORCE_CLOSED);
			}
			hold(p.oCh, s.spliceTxid);
			const acts = p.om.handleFundingSpent(
				p.id,
				s.acceptorF0,
				300,
				DEST,
				10,
				undefined,
				undefined,
				bitcoin.networks.regtest,
				{ txid: display(p.f0Txid), outputIndex: F0_OUTPUT_INDEX }
			);
			const label = closedFirst ? 'closed first' : 'held';
			expect(p.oCh.getState(), label).to.equal(ChannelState.FORCE_CLOSED);
			expect(
				p.om.getMonitor(p.id)!.getFullState().commitmentBroadcast!
					.commitmentType,
				label
			).to.equal(CommitmentType.THEIR_CURRENT_COMMITMENT);
			expect(
				acts.filter((a) => a.type === 'CHAIN_WATCH_OUTPUT').length,
				`${label}: its outputs swept`
			).to.be.greaterThan(0);
			const entry = p.oCh.getFullState().unconfirmedSpliceTxs![0];
			expect(entry.conflict, label).to.deep.include(CONFLICT);
			expect(entry.previous, label).to.not.equal(undefined);
		}
	});

	it('r6 its revoked commitment on the earlier funding after an update: the penalty', () => {
		const s = setup(2248_263);
		const { p } = s;
		// One round after the adoption revokes the acceptor's commitment at L_a.
		const pre = crypto.randomBytes(32);
		expect(
			p.om.addHtlc(
				p.id,
				5_000_000n,
				sha(pre),
				500_400,
				crypto.randomBytes(1366)
			).ok
		).to.equal(true);
		const id = [...p.aCh.getFullState().htlcs.values()].find((h) =>
			h.paymentHash.equals(sha(pre))
		)!.id;
		expect(p.am.fulfillHtlc(p.id, id, pre).ok).to.equal(true);
		hold(p.oCh, s.spliceTxid);
		const acts = p.om.handleFundingSpent(
			p.id,
			s.acceptorF0,
			300,
			DEST,
			10,
			undefined,
			undefined,
			bitcoin.networks.regtest,
			{ txid: display(p.f0Txid), outputIndex: F0_OUTPUT_INDEX }
		);
		expect(
			p.om.getMonitor(p.id)!.getFullState().commitmentBroadcast!.commitmentType
		).to.equal(CommitmentType.THEIR_REVOKED_COMMITMENT);
		expect(
			acts.filter((a) => a.type === 'CHAIN_BROADCAST_TX').length,
			'the justice transaction'
		).to.be.greaterThan(0);
		expect(
			p.oCh.getFullState().unconfirmedSpliceTxs![0].conflict
		).to.deep.include(CONFLICT);
	});
});
