/**
 * A forward's downstream failure that is terminal on arrival, while the
 * inbound channel cannot take a fail, keeps its reason on the linkage
 * (#2187 Step 7, 7e).
 *
 * handleHtlcFailed relays a downstream fail at once when the outgoing
 * leg already reads failed for good as the fail arrives: a retransmitted
 * fail of an entry stored in the legacy encoding (no removal flags, read
 * as committed), or a channel that delivers a fail only once its round is
 * secured. failForwardUpstream refuses the fail while the inbound channel
 * cannot carry it (its peer is disconnected, or the channel is still
 * reestablishing), and the reason used to die there: the owed pass at the
 * inbound's return found no held bytes and synthesized
 * temporary_channel_failure, so the payer read a retryable failure of the
 * forwarder instead of the downstream's own. The deferred branch (issue
 * #623) already kept the bytes on the linkage; the terminal branch now
 * keeps them on a refusal the same way, in memory only.
 *
 * The world is the live three-node wire of forward-fail-replay.test.ts:
 * Alice pays Charlie through Bob, with no retries, so her record is her
 * read of the first failure. Bob's htlc:failed events for the outgoing
 * channel are held until the downstream removal round is over, which is
 * how the fail reaches Bob terminal on arrival. The payer's reads are
 * every update_fail_htlc Bob sends Alice, decrypted under the payment's
 * own shared secrets, and her record's failure code and source.
 *
 * - K1: the downstream's incorrect_or_unknown_payment_details reaches the
 *   payer once the inbound is back.
 * - K2: sent upstream once: a drain and an owed pass while the inbound is
 *   down send nothing, and after the relay neither finds anything.
 * - K3 (green at base): a fresh linkage without the memory (as a restart
 *   restores it) still sends the synthesized temporary_channel_failure.
 * - K4: a malformed downstream fail, whose reason Bob originates and so is
 *   pre-wrapped, keeps its flag: the payer decodes Bob's
 *   invalid_onion_hmac once, not wrapped twice.
 */

import { expect } from 'chai';
import crypto from 'crypto';
import { LightningNode } from '../../src/lightning/node/lightning-node';
import {
	INodeConfig,
	IPaymentInfo,
	PaymentStatus
} from '../../src/lightning/node/types';
import { Network } from '../../src/lightning/invoice/types';
import {
	BITCOIN_CHAIN_HASH,
	ChannelState,
	DEFAULT_CHANNEL_CONFIG,
	HtlcDirection
} from '../../src/lightning/channel/types';
import { IChannelBasepoints } from '../../src/lightning/keys/derivation';
import { getPublicKey } from '../../src/lightning/crypto/ecdh';
import { encodeShortChannelId } from '../../src/lightning/gossip/types';
import { MessageType } from '../../src/lightning/message/types';
import { decodeUpdateFailHtlcMessage } from '../../src/lightning/message/channel-update';
import { decryptFailureMessage } from '../../src/lightning/onion/failures';
import {
	INCORRECT_OR_UNKNOWN_PAYMENT_DETAILS,
	INVALID_ONION_HMAC,
	TEMPORARY_CHANNEL_FAILURE
} from '../../src/lightning/onion/types';
import { settle as waitUntil } from './helpers/settle';
import { writableState } from './helpers/writable-state';

// ─── Shared node plumbing ───

function makeSeed(id: number): Buffer {
	return crypto
		.createHash('sha256')
		.update(Buffer.from(`fwd-fail-reason-kept-${id}`))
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
			.digest(),
		htlcBasepointSecret: crypto
			.createHash('sha256')
			.update(seed)
			.update(Buffer.from([4]))
			.digest(),
		// The payer's record is its read of the first failure.
		maxPaymentRetries: 0
	};
}

function createNode(seedId: number): LightningNode {
	const node = new LightningNode(makeNodeConfig(seedId));
	node.on('node:error', () => {});
	return node;
}

function nodePubkey(seedId: number): Buffer {
	return getPublicKey(makeNodeConfig(seedId).nodePrivateKey);
}

async function settle(rounds = 8): Promise<void> {
	for (let i = 0; i < rounds; i++) {
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
}

async function waitFor(
	predicate: () => boolean,
	what: string,
	timeoutMs = 10_000
): Promise<void> {
	try {
		await waitUntil(predicate, timeoutMs);
	} catch {
		throw new Error(`timed out waiting for ${what} (${timeoutMs}ms)`);
	}
}

// ─── Live three-node wire ───

interface ICut {
	val: boolean;
}

interface IWireGate {
	hold: boolean;
	queue: Array<{ to: LightningNode; from: string; type: number; p: Buffer }>;
}

/** One message a node sent another, recorded as it left, cut or not. */
interface ISent {
	from: string;
	to: string;
	type: number;
	p: Buffer;
}

/** Rewrites a message on its way (K4's corrupted onion). */
type TEdit = (from: string, type: number, p: Buffer) => Buffer;

/**
 * Event-relay wire for one node pair with a cut switch and an optional hold
 * gate (a live reconnect delivers both channel_reestablish messages before
 * any response they trigger), recording every message sent.
 */
function wire(
	a: LightningNode,
	b: LightningNode,
	cut: ICut,
	sent: ISent[],
	gate?: IWireGate,
	edit?: TEdit
): void {
	const route = (from: LightningNode, to: LightningNode): void => {
		from.on('message:outbound', (pk: string, t: number, p: Buffer) => {
			if (pk !== to.getNodeId()) return;
			const payload = edit ? edit(from.getNodeId(), t, p) : p;
			sent.push({
				from: from.getNodeId(),
				to: pk,
				type: t,
				p: Buffer.from(payload)
			});
			if (cut.val) return;
			if (gate?.hold) {
				gate.queue.push({ to, from: from.getNodeId(), type: t, p: payload });
				return;
			}
			to.handlePeerMessage(from.getNodeId(), t, payload);
		});
	};
	route(a, b);
	route(b, a);
}

async function openReadyChannel(
	opener: LightningNode,
	acceptor: LightningNode
): Promise<Buffer> {
	const channel = opener.openChannel(acceptor.getNodeId(), 1_000_000n);
	const channelId = opener.createFunding(
		channel,
		crypto.randomBytes(32),
		0,
		crypto.randomBytes(64)
	)!;
	await waitFor(
		() => channel.getState() !== ChannelState.SENT_FUNDING_CREATED,
		'funding_signed to arrive'
	);
	opener.handleFundingConfirmed(channelId);
	acceptor.handleFundingConfirmed(channelId);
	await waitFor(
		() => channel.getState() === ChannelState.NORMAL,
		'the opened channel to reach NORMAL'
	);
	return channelId;
}

function addGraphChannel(
	node: LightningNode,
	scid: Buffer,
	pubA: Buffer,
	pubB: Buffer
): void {
	const aIs1 = Buffer.compare(pubA, pubB) < 0;
	node.getGraph().addChannelAnnouncement({
		nodeSignature1: Buffer.alloc(64),
		nodeSignature2: Buffer.alloc(64),
		bitcoinSignature1: Buffer.alloc(64),
		bitcoinSignature2: Buffer.alloc(64),
		features: Buffer.alloc(0),
		chainHash: BITCOIN_CHAIN_HASH,
		shortChannelId: scid,
		nodeId1: aIs1 ? pubA : pubB,
		nodeId2: aIs1 ? pubB : pubA,
		bitcoinKey1: Buffer.alloc(33, 2),
		bitcoinKey2: Buffer.alloc(33, 3)
	});
	for (const dir of [0, 1]) {
		node.getGraph().applyChannelUpdate({
			signature: Buffer.alloc(64),
			chainHash: BITCOIN_CHAIN_HASH,
			shortChannelId: scid,
			timestamp: Math.floor(Date.now() / 1000),
			messageFlags: 1,
			channelFlags: dir,
			cltvExpiryDelta: 40,
			htlcMinimumMsat: 1000n,
			feeBaseMsat: 1000,
			feeProportionalMillionths: 1,
			htlcMaximumMsat: 1_000_000_000n
		});
	}
}

interface IWorld {
	alice: LightningNode;
	bob: LightningNode;
	charlie: LightningNode;
	abChannelId: Buffer;
	bcChannelId: Buffer;
	cutAB: ICut;
	gateAB: IWireGate;
	sent: ISent[];
	destroy: () => void;
}

/** Alice -> Bob -> Charlie, Bob's policy base 5000 / ppm 0, as forward-fail-replay's. */
async function setupWorld(seedBase: number, editBC?: TEdit): Promise<IWorld> {
	const alice = createNode(seedBase);
	const bob = createNode(seedBase + 1);
	const charlie = createNode(seedBase + 2);
	const cutAB: ICut = { val: false };
	const gateAB: IWireGate = { hold: false, queue: [] };
	const sent: ISent[] = [];
	wire(alice, bob, cutAB, sent, gateAB);
	wire(bob, charlie, { val: false }, sent, undefined, editBC);

	const abChannelId = await openReadyChannel(alice, bob);
	const bcChannelId = await openReadyChannel(bob, charlie);
	await waitFor(
		() =>
			[alice, bob, charlie].every((n) =>
				n
					.getChannelManager()
					.listChannels()
					.every((c) => c.getState() === ChannelState.NORMAL)
			),
		'every channel on every node to reach NORMAL'
	);

	const scidAB = encodeShortChannelId({
		block: 850,
		txIndex: 1,
		outputIndex: 0
	});
	const scidBC = encodeShortChannelId({
		block: 850,
		txIndex: 2,
		outputIndex: 0
	});
	bob.registerChannelScid(abChannelId, scidAB);
	bob.registerChannelScid(bcChannelId, scidBC);
	alice.registerChannelScid(abChannelId, scidAB);
	writableState(
		bob.getChannelManager().getChannel(bcChannelId)!
	).remoteScidAlias = scidBC;
	writableState(
		charlie.getChannelManager().getChannel(bcChannelId)!
	).remoteScidAlias = scidBC;
	addGraphChannel(
		alice,
		scidAB,
		nodePubkey(seedBase),
		nodePubkey(seedBase + 1)
	);
	bob.setChannelPolicy(bcChannelId, {
		feeBaseMsat: 5000,
		feeProportionalMillionths: 0
	});

	return {
		alice,
		bob,
		charlie,
		abChannelId,
		bcChannelId,
		cutAB,
		gateAB,
		sent,
		destroy: (): void => {
			alice.destroy();
			bob.destroy();
			charlie.destroy();
		}
	};
}

/** The Alice/Bob link goes down: Bob's inbound cannot take a fail. */
async function dropAB(w: IWorld): Promise<void> {
	w.cutAB.val = true;
	w.alice.getChannelManager().handlePeerDisconnected(w.bob.getNodeId());
	w.bob.getChannelManager().handlePeerDisconnected(w.alice.getNodeId());
	await settle();
}

/** The Alice/Bob link comes back: both reestablish, the wire drained in order. */
async function reconnectAB(w: IWorld): Promise<void> {
	w.cutAB.val = false;
	w.gateAB.hold = true;
	w.alice.getChannelManager().handlePeerReconnected(w.bob.getNodeId());
	w.bob.getChannelManager().handlePeerReconnected(w.alice.getNodeId());
	while (w.gateAB.queue.length > 0) {
		const m = w.gateAB.queue.shift()!;
		m.to.handlePeerMessage(m.from, m.type, m.p);
	}
	w.gateAB.hold = false;
	await settle();
}

interface IHeldFails {
	/** The held events' arguments: channelId, htlcId, reason, malformedCode. */
	held: unknown[][];
	/** Stop holding, and deliver the held events in order. */
	release(): void;
}

/**
 * Hold a node's htlc:failed events for one channel until release, so the
 * fail reaches the node only once its removal round is over: terminal on
 * arrival, as a round the channel secures before it delivers the fail.
 */
function holdFails(node: LightningNode, channelId: Buffer): IHeldFails {
	const manager = node.getChannelManager() as unknown as {
		emit(event: string, ...args: unknown[]): boolean;
	};
	const emit = manager.emit.bind(manager);
	const held: unknown[][] = [];
	let holding = true;
	manager.emit = (event: string, ...args: unknown[]): boolean => {
		if (
			holding &&
			event === 'htlc:failed' &&
			Buffer.isBuffer(args[0]) &&
			args[0].equals(channelId)
		) {
			held.push(args);
			return true;
		}
		return emit(event, ...args);
	};
	return {
		held,
		release: (): void => {
			holding = false;
			for (const args of held.splice(0)) emit('htlc:failed', ...args);
		}
	};
}

interface IBobInternals {
	forwardedHtlcs: Map<string, { inChannelId: Buffer; inHtlcId: bigint }>;
	drainForwardsAwaitingRemoval(outChannelId: Buffer): void;
	settleForwardsOwedUpstream(inChannelId: Buffer): void;
}

const internalsOf = (node: LightningNode): IBobInternals =>
	node as unknown as IBobInternals;

/** Bob's offered HTLCs on the outgoing channel. */
const offeredOn = (w: IWorld): string[] =>
	[
		...w.bob
			.getChannelManager()
			.getChannel(w.bcChannelId)!
			.getFullState()
			.htlcs.values()
	]
		.filter((h) => h.direction === HtlcDirection.OFFERED)
		.map((h) => `${h.id} ${h.state}`);

/**
 * The payer's reads: every update_fail_htlc Bob sent Alice, decrypted under
 * the payment's own shared secrets, as "origin <i> code <c>".
 */
function payerReads(w: IWorld, secrets: Buffer[]): string[] {
	return w.sent
		.filter(
			(m) =>
				m.from === w.bob.getNodeId() &&
				m.to === w.alice.getNodeId() &&
				m.type === MessageType.UPDATE_FAIL_HTLC
		)
		.map((m) => {
			const read = decryptFailureMessage(
				secrets,
				decodeUpdateFailHtlcMessage(m.p).reason
			);
			return read
				? `origin ${read.originIndex} code ${read.failure.failureCode}`
				: 'undecryptable';
		});
}

/** The payer's record, read once it failed: "origin <i> code <c>". */
const recordRead = (payment: IPaymentInfo): string =>
	`origin ${String(payment.failureSourceIndex)} code ${String(
		payment.failureCode
	)}`;

interface IParked {
	payment: IPaymentInfo;
	secrets: Buffer[];
	paymentHash: Buffer;
}

/** Alice pays Charlie's hold invoice through Bob; the HTLC parks at Charlie. */
async function parkAtCharlie(w: IWorld): Promise<IParked> {
	const invoice = w.charlie.createInvoice({
		amountMsat: 80_000n,
		description: 'reason kept',
		hold: true
	});
	const payment = w.alice.sendPayment(invoice.bolt11);
	const secrets = [...(payment.sharedSecrets ?? [])];
	expect(secrets.length, "the payment's route secrets").to.equal(2);
	await waitFor(
		() => w.charlie.listHoldInvoices().some((h) => h.state === 'ACCEPTED'),
		'the HTLC to park at Charlie'
	);
	return { payment, secrets, paymentHash: invoice.paymentHash };
}

/**
 * K1 to K3's start: the HTLC parks at Charlie, Bob's fails are held, the
 * Alice/Bob link goes down, Charlie cancels and the downstream removal round
 * completes; then the held fail reaches Bob, terminal on arrival, and its
 * upstream fail is refused.
 */
async function refusedOnArrival(w: IWorld): Promise<IParked> {
	const parked = await parkAtCharlie(w);
	const fails = holdFails(w.bob, w.bcChannelId);
	await dropAB(w);
	w.charlie.cancelHoldInvoice(parked.paymentHash);
	await settle(12);
	expect(fails.held.length, "Charlie's fail reached Bob's channel").to.equal(1);
	expect(offeredOn(w), 'the downstream removal round is over').to.deep.equal(
		[]
	);
	fails.release();
	await settle();
	expect(
		internalsOf(w.bob).forwardedHtlcs.size,
		'the refused fail keeps the linkage'
	).to.equal(1);
	expect(
		payerReads(w, parked.secrets),
		'nothing sent upstream while the inbound is down'
	).to.deep.equal([]);
	expect(parked.payment.status).to.equal(PaymentStatus.PENDING);
	return parked;
}

const CHARLIE_READ = `origin 1 code ${INCORRECT_OR_UNKNOWN_PAYMENT_DETAILS}`;

describe('A forward fail refused on arrival keeps its reason (#2187 Step 7, 7e)', () => {
	it("K1. a downstream fail terminal on arrival while the inbound is down: once the inbound is back, the payer reads the downstream's incorrect_or_unknown_payment_details, not temporary_channel_failure", async function () {
		this.timeout(30_000);
		const w = await setupWorld(7110);
		const parked = await refusedOnArrival(w);

		await reconnectAB(w);
		await waitFor(
			() => parked.payment.status === PaymentStatus.FAILED,
			'the payer to be refunded after the reconnect'
		);
		expect(payerReads(w, parked.secrets)).to.deep.equal([CHARLIE_READ]);
		expect(recordRead(parked.payment)).to.equal(CHARLIE_READ);
		expect(
			internalsOf(w.bob).forwardedHtlcs.size,
			'linkage cleared by the refund'
		).to.equal(0);
		w.destroy();
	});

	it('K2. the kept reason is sent upstream once: a drain and an owed pass while the inbound is down send nothing, and once it is relayed neither finds anything', async function () {
		this.timeout(30_000);
		const w = await setupWorld(7120);
		const parked = await refusedOnArrival(w);
		const bob = internalsOf(w.bob);

		bob.drainForwardsAwaitingRemoval(w.bcChannelId);
		bob.settleForwardsOwedUpstream(w.abChannelId);
		await settle();
		expect(payerReads(w, parked.secrets), 'refused again').to.deep.equal([]);
		expect(bob.forwardedHtlcs.size, 'the linkage stays').to.equal(1);

		await reconnectAB(w);
		await waitFor(
			() => parked.payment.status === PaymentStatus.FAILED,
			'the payer to be refunded after the reconnect'
		);
		bob.settleForwardsOwedUpstream(w.abChannelId);
		bob.drainForwardsAwaitingRemoval(w.bcChannelId);
		await settle();
		expect(payerReads(w, parked.secrets), 'one fail upstream').to.deep.equal([
			CHARLIE_READ
		]);
		expect(bob.forwardedHtlcs.size).to.equal(0);
		w.destroy();
	});

	it('K3 (green at base). a fresh linkage without the memory between the refusal and the reconnect, as a restart restores it: the payer reads the synthesized temporary_channel_failure of the forwarder', async function () {
		this.timeout(30_000);
		const w = await setupWorld(7130);
		const parked = await refusedOnArrival(w);
		const links = internalsOf(w.bob).forwardedHtlcs;
		const [outKey, link] = [...links][0];
		links.set(outKey, {
			inChannelId: link.inChannelId,
			inHtlcId: link.inHtlcId
		});

		await reconnectAB(w);
		await waitFor(
			() => parked.payment.status === PaymentStatus.FAILED,
			'the payer to be refunded after the reconnect'
		);
		const synthesized = `origin 0 code ${TEMPORARY_CHANNEL_FAILURE}`;
		expect(payerReads(w, parked.secrets)).to.deep.equal([synthesized]);
		expect(recordRead(parked.payment)).to.equal(synthesized);
		expect(links.size).to.equal(0);
		w.destroy();
	});

	it("K4. a malformed downstream fail, whose reason Bob originates pre-wrapped, keeps its flag: the payer decodes Bob's invalid_onion_hmac once, not wrapped twice", async function () {
		this.timeout(30_000);
		// Bob's add to Charlie carries an onion whose HMAC is broken on the
		// wire, so Charlie fails it by update_fail_malformed_htlc.
		const ONION_HMAC_END = 32 + 8 + 8 + 32 + 4 + 1366 - 1;
		let bobId = '';
		const w = await setupWorld(7140, (from, type, p) => {
			if (from !== bobId || type !== MessageType.UPDATE_ADD_HTLC) return p;
			const broken = Buffer.from(p);
			broken[ONION_HMAC_END] ^= 0xff;
			return broken;
		});
		bobId = w.bob.getNodeId();
		const fails = holdFails(w.bob, w.bcChannelId);
		const invoice = w.charlie.createInvoice({
			amountMsat: 80_000n,
			description: 'reason kept, malformed'
		});
		const payment = w.alice.sendPayment(invoice.bolt11);
		const secrets = [...(payment.sharedSecrets ?? [])];
		await waitFor(
			() => fails.held.length === 1 && offeredOn(w).length === 0,
			"Charlie's malformed fail and the end of its removal round"
		);
		expect(fails.held[0][3], 'failed by update_fail_malformed_htlc').to.equal(
			INVALID_ONION_HMAC
		);
		await dropAB(w);
		fails.release();
		await settle();
		expect(internalsOf(w.bob).forwardedHtlcs.size).to.equal(1);
		expect(payerReads(w, secrets)).to.deep.equal([]);

		await reconnectAB(w);
		await waitFor(
			() => payment.status === PaymentStatus.FAILED,
			'the payer to be refunded after the reconnect'
		);
		const bobRead = `origin 0 code ${INVALID_ONION_HMAC}`;
		expect(payerReads(w, secrets)).to.deep.equal([bobRead]);
		expect(recordRead(payment)).to.equal(bobRead);
		w.destroy();
	});
});
