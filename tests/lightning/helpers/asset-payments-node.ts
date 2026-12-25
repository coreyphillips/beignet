/**
 * #2187 Step 4a: helpers for a LightningNode on one side of an asset
 * channel of the private splice profile, with the peer's ChannelManager
 * standing in for the final hop (contract section 17 with v1.1).
 *
 * The step's new members are reached through narrow casts that fail at
 * run time with "not implemented: <name>", so these tests load and fail
 * cleanly on a build without them. Texts are literals in the tests.
 *
 * `profileNodeWorld` is the contract's probe 4-1 recipe: a generation 5 or
 * 6 asset opening between two managers with the payments pair, both hosts
 * declaring the payments version, then side N's manager replaced by a
 * node over the same store, wired into the pair's link. The node's height
 * is aligned with the pair's tip, and asserted (v1.1 MUST-4).
 */
import { expect } from 'chai';
import type { ChannelManager } from '../../../src/lightning/channel/channel-manager';
import type { LightningNode } from '../../../src/lightning/node/lightning-node';
import type { ChannelResult } from '../../../src/lightning/channel/types';
import type {
	IPaymentInfo,
	ISendToRouteOptions
} from '../../../src/lightning/node/types';
import type { SqliteStorage } from '../../../src/lightning/storage/sqlite-storage';
import { RecoveryCriticality } from '../../../src/lightning/recovery/types';
import {
	constructOnionPacket,
	encodeOnionPacket
} from '../../../src/lightning/onion/construct';
import * as admissionModule from '../../../src/lightning/channel/asset-splice-update-outbox';
import {
	assetTypePair,
	nodeTypePair,
	type IAssetTypePair,
	type NodeTypePair,
	type Scratch
} from './channel-type-pairs';
import {
	PAIR_HEIGHT,
	conversionPair,
	type IConversionPair,
	type IPairOptions
} from './conversion-managers';
import {
	finalTestNode,
	type IFinalTestNode,
	type ProviderOf
} from './asset-conversion-node';
import { settleLong } from './conversion-two-exits';
import { TestChainBackend } from './auxiliary-chain';
import { ASSET, hashOf } from './asset-payments-round';
import { nextIdOf } from './asset-payments-outbox';

/** Fail cleanly where the build lacks a member of the step. */
function missing(name: string): never {
	throw new Error('not implemented: ' + name);
}

// ---------------------------------------------------------------------------
// The step's new members, reached by name
// ---------------------------------------------------------------------------

/** The info's HTLC, as these tests read it (section 2). */
export interface IProfileHtlcView {
	htlcId: bigint;
	direction: 'offered' | 'received';
	paymentHash: Buffer;
	wireAmountMsat: bigint;
	cltvExpiry: number;
	auxiliaryAmount?: bigint;
	customRecords: Map<bigint, Buffer>;
	allocations?: readonly { assetId: string; units: bigint }[];
	hostRecord?: Buffer;
}
/** `IAuxiliaryChannelInfo` with the step's fields (section 4), as these tests read it. */
export interface IProfileInfo {
	kind?: string;
	channelId: Buffer;
	temporaryChannelId: Buffer;
	peerPubkey: string;
	state: string;
	channelData: Buffer;
	localAssetBalance?: bigint;
	remoteAssetBalance?: bigint;
	nextLocalHtlcId: bigint;
	localBalanceMsat: bigint;
	remoteBalanceMsat: bigint;
	dustLimitSatoshis: bigint;
	shortChannelId?: Buffer;
	undeliveredOutcomes?: number;
	forwardsInFlight?: number;
	outbox?: number;
	undelivered?: number;
	roundInProgress?: true;
	roundStuck?: true;
	htlcs: IProfileHtlcView[];
}
/** `ChannelManager.assetPaymentsChannelInfo` (section 1). */
export function profileInfoOf(
	m: ChannelManager,
	id: Buffer
): IProfileInfo | undefined {
	const fn = (
		m as unknown as {
			assetPaymentsChannelInfo?: (i: Buffer) => IProfileInfo | undefined;
		}
	).assetPaymentsChannelInfo;
	if (typeof fn !== 'function') missing('assetPaymentsChannelInfo');
	return fn.call(m, id);
}

/** What `assetUpdateChannelView` gives (section 1), as these tests read it. */
export interface IChannelView {
	htlcs: {
		id: bigint;
		offeredBy: 'local' | 'peer';
		amountMsat: bigint;
		paymentHash: Buffer;
		cltvExpiry: number;
		allocations: { assetId: string; units: bigint }[];
		hostRecord?: Buffer;
	}[];
	nextLocalHtlcId: bigint;
	outbox: number;
	undelivered: number;
	outcomes: number;
	roundInProgress: boolean;
}
/** `assetUpdateChannelView` in the storage outbox module (section 1). */
export function channelViewOf(store: SqliteStorage, id: string): IChannelView {
	let fn: ((s: SqliteStorage, i: string) => IChannelView) | undefined;
	try {
		// eslint-disable-next-line @typescript-eslint/no-require-imports
		fn =
			require('../../../src/lightning/storage/asset-update-outbox').assetUpdateChannelView;
	} catch {
		fn = undefined;
	}
	return (fn ?? missing('assetUpdateChannelView'))(store, id);
}

// ---------------------------------------------------------------------------
// The node world
// ---------------------------------------------------------------------------

/** The node's private state these tests read. */
export interface INodeInternals {
	htlcPaymentMap: Map<string, string>;
	payments: Map<string, IPaymentInfo>;
	preimages: Map<string, Buffer>;
	currentBlockHeight: number;
	scanStuckPayments(): void;
	cltvBaseHeight(hash: Buffer): number;
	commitMutations(
		label: string,
		mutations: unknown[],
		criticality?: unknown
	): boolean;
}
export const internals = (node: LightningNode): INodeInternals =>
	node as unknown as INodeInternals;

/** A peer manager stub that takes everything and answers nothing. */
const SINK = {
	sendToPeer: (): void => undefined,
	getPeer: (): undefined => undefined,
	recyclePeer: (): void => undefined,
	disconnectPeer: (): void => undefined
};

export interface IProfileNodeWorldOptions {
	generation: 5 | 6;
	/** The node's side of the channel (default the opener's). */
	side?: 'opener' | 'acceptor';
	/** More fields of the node's `auxiliaryChannels` (the hooks). */
	auxiliary?: Record<string, unknown>;
	/** Called with both pair hosts after they declare the payments version. */
	host?: (h: Record<string, unknown>, i: 0 | 1) => void;
	/**
	 * #2187 Step 4b, opt-in: each build of the node has its funding
	 * verified before any reconnect, as profileNodePair's, so its first
	 * reestablish finds the channel taking fulfils.
	 */
	verifyAtBuild?: boolean;
	/**
	 * #2187 Step 7, 7c (v1.1 SHOULD-2, as built), opt-in: each build of the
	 * node has its `channel:restore-ready` pass taken away before any
	 * reconnect, so a restored channel of the profile stays in
	 * `profileAwaitingRestore`, its adds undecided, until a block. Its live
	 * funding is verified as without it, so its rounds still complete.
	 */
	restoreHeld?: boolean;
}
export interface IProfileNodeWorld {
	p: IConversionPair;
	/** The node's side and the peer's. */
	N: 0 | 1;
	P: 0 | 1;
	readonly n: IFinalTestNode;
	readonly node: LightningNode;
	readonly manager: ChannelManager;
	/** The peer's manager, the final hop. */
	readonly peer: ChannelManager;
	/** Every context the node's host was given by onHtlcResolved, across builds. */
	outcomes: Record<string, unknown>[];
	/** While true the host's onHtlcResolved throws "host down". */
	hostDown: { value: boolean };
	/** Every node:error message, across builds. */
	nodeErrors: string[];
	/** Every payment:sent and payment:failed, across builds, as "<event> <hash8> <status>". */
	paymentLog: string[];
	/** The pair's tip, the node's height. */
	tip(): number;
	/** A block on both sides: the node's (with its per-block work) and the peer's. */
	block(): Promise<void>;
	settle(): Promise<void>;
	/**
	 * The node goes away and comes back over its store, with a teardown.
	 * #2187 Step 4b, opt-in: `{ connect: false }` returns before the reconnect.
	 */
	restart(o?: IComeBackOptions): Promise<void>;
	/** The node stops with no teardown, and comes back over its store (opt-in options as restart's). */
	crash(o?: IComeBackOptions): Promise<void>;
	/** The link goes down (both sides see a disconnect). */
	cut(): void;
	reconnect(): Promise<void>;
	store(i: 0 | 1): SqliteStorage;
	close(): void;
}

/** The manager's funding observations, as the chain watcher and the builds make them. */
const FUNDING_OBSERVATIONS = [
	'observeAssetOpeningAnchor',
	'observeFinalFunding',
	'handleFundingConfirmed'
] as const;
/**
 * #2187 Step 7, 7c: replace a manager's funding observations with
 * recorders, so its live funding is not verified; the returned call puts
 * them back and makes the recorded calls in order.
 */
function holdFunding(m: ChannelManager): () => void {
	const own = m as unknown as Record<string, unknown>;
	const calls: [string, unknown[]][] = [];
	for (const k of FUNDING_OBSERVATIONS)
		own[k] = (...a: unknown[]): void => {
			calls.push([k, a]);
		};
	return (): void => {
		for (const k of FUNDING_OBSERVATIONS) delete own[k];
		for (const [k, a] of calls.splice(0))
			(own[k] as (...x: unknown[]) => unknown).apply(m, a);
	};
}

/**
 * Probe 4-1's world (section 0) as a helper (section 17 with v1.1 MUST-4):
 * the node's height is the pair's tip, and `cltvBaseHeight` is asserted to
 * be the manager's tip.
 */
export async function profileNodeWorld(
	s: Scratch,
	options: IProfileNodeWorldOptions
): Promise<IProfileNodeWorld> {
	const gen = options.generation;
	const tp = await assetTypePair(s, 0, gen);
	const p = await conversionPair(s, 'asset', {
		generations: [gen, gen],
		payments: true,
		existing: {
			id: tp.id,
			stores: tp.devices.map((d) => d.store),
			roots: tp.devices.map((d) => d.root),
			nodeIds: [tp.bindings[0].nodeId, tp.bindings[1].nodeId]
		}
	});
	for (const [i, h] of p.dualFunding.entries()) {
		Object.assign(h, {
			assetSplicePaymentsVersion: 1,
			checkAssetUpdate: (): undefined => undefined,
			// #2187 Step 6d (section 5): required for bit 465.
			retireHtlcPayout: (): undefined => undefined
		});
		options.host?.(h as unknown as Record<string, unknown>, i as 0 | 1);
	}
	const N = (options.side === 'acceptor' ? 1 - p.opener : p.opener) as 0 | 1;
	const P = (1 - N) as 0 | 1;
	const outcomes: Record<string, unknown>[] = [];
	const hostDown = { value: false };
	const nodeErrors: string[] = [];
	const paymentLog: string[] = [];
	const auxiliary = {
		valueIncomingHtlc: (): bigint => 1000n,
		onHtlcResolved: (c: Record<string, unknown>): void => {
			if (hostDown.value) throw new Error('host down');
			outcomes.push(c);
		},
		...options.auxiliary
	};
	let height = PAIR_HEIGHT;
	p.disconnect();
	const old = p.managers[N];
	old.removeAllListeners();
	(old as unknown as { peerManager: unknown }).peerManager = SINK;
	const build = (): { n: IFinalTestNode; m: ChannelManager } => {
		const n = finalTestNode(gen, {
			wallet: { db: p.stores[N], mnemonic: tp.p.f.devices[N].mnemonic },
			host: p.dualFunding[N],
			auxiliary
		});
		const m = n.node.getChannelManager() as ChannelManager;
		if (options.restoreHeld) m.removeAllListeners('channel:restore-ready');
		(m as unknown as { peerManager: unknown }).peerManager = {
			sendToPeer: (_peer: string, type: number, payload: Buffer): void =>
				p.link.push(N, type, payload),
			getPeer: (peer: string): unknown =>
				peer === p.nodeIds[P] && p.link.connected
					? { getRemoteInit: () => ({ features: p.inits[P] }) }
					: undefined,
			recyclePeer: (): void => undefined,
			disconnectPeer: (): void => undefined
		};
		n.node.on('node:error', (e: { message?: string }) =>
			nodeErrors.push(String(e.message))
		);
		for (const e of ['payment:sent', 'payment:failed'] as const)
			n.node.on(e, (x: IPaymentInfo) =>
				paymentLog.push(
					`${e} ${x.paymentHash.toString('hex').slice(0, 8)} ${x.status}`
				)
			);
		p.managers[N] = m;
		// v1.1 MUST-4: the node's height is the pair's tip.
		n.node.handleNewBlock(height);
		expect(internals(n.node).cltvBaseHeight(hashOf(0))).to.equal(
			(m as unknown as { _currentBlockHeight: number })._currentBlockHeight
		);
		if (options.verifyAtBuild) {
			m.observeAssetOpeningAnchor(p.id, true, undefined, PAIR_HEIGHT - 10);
			m.observeFinalFunding(p.id, p.fundingTxid, PAIR_HEIGHT - 10, false);
			m.handleFundingConfirmed(p.channelId, p.fundingTxid);
		}
		return { n, m };
	};
	let { n, m } = build();
	await p.reconnect();
	await settleLong(p);
	const teardown = (crashed: boolean): void => {
		n.node.removeAllListeners();
		m.removeAllListeners();
		(m as unknown as { peerManager: unknown }).peerManager = SINK;
		if (crashed) p.link.lose();
		n.node.destroy();
	};
	const w: IProfileNodeWorld = {
		p,
		N,
		P,
		get n(): IFinalTestNode {
			return n;
		},
		get node(): LightningNode {
			return n.node;
		},
		get manager(): ChannelManager {
			return m;
		},
		get peer(): ChannelManager {
			return p.managers[P];
		},
		outcomes,
		hostDown,
		nodeErrors,
		paymentLog,
		tip: (): number => height,
		async block(): Promise<void> {
			height++;
			n.node.handleNewBlock(height);
			p.managers[P].handleNewBlock(height);
			await settleLong(p);
		},
		settle: (): Promise<void> => settleLong(p),
		async restart(o: IComeBackOptions = {}): Promise<void> {
			p.disconnect();
			teardown(false);
			({ n, m } = build());
			if (o.connect === false) return;
			await p.reconnect();
			await settleLong(p);
		},
		async crash(o: IComeBackOptions = {}): Promise<void> {
			teardown(true);
			({ n, m } = build());
			p.managers[P].handlePeerDisconnected(p.nodeIds[N]);
			if (o.connect === false) return;
			await p.reconnect();
			await settleLong(p);
		},
		cut(): void {
			p.disconnect();
		},
		async reconnect(): Promise<void> {
			await p.reconnect();
			await settleLong(p);
		},
		store: (i: 0 | 1): SqliteStorage => p.stores[i],
		close(): void {
			n.node.removeAllListeners();
			n.node.destroy();
		}
	};
	return w;
}

export interface ISendProfileOptions {
	allocations?: unknown;
	hostRecord?: unknown;
	customRecords?: unknown;
	wireAmountMsat?: unknown;
	/** The route's relative CLTV (default 144). */
	cltvDelta?: number;
	expectedHtlcId?: bigint;
	/** What the final hop receives (default 5,000 msat). */
	amountMsat?: bigint;
	totalMsat?: bigint;
	secret?: Buffer;
	/** Another first hop than the peer. */
	firstHop?: string;
	/** Another channel than the world's. */
	channelId?: Buffer;
}
/**
 * `sendPaymentToRoute` over a one-hop route to the peer, payment `n`, with
 * an asset payment in the profile's form (section 7): allocations (default
 * 7 units of ASSET), an optional host record and no custom records. Fields
 * are passed as given, so a test can pass a malformed one.
 */
export function sendProfile(
	w: IProfileNodeWorld,
	n: number,
	o: ISendProfileOptions = {}
): IPaymentInfo {
	const delta = o.cltvDelta ?? 144;
	const assetPayment: Record<string, unknown> = {
		channelId: o.channelId ?? w.p.channelId,
		wireAmountMsat: 'wireAmountMsat' in o ? o.wireAmountMsat : 1_000_000n,
		customRecords: 'customRecords' in o ? o.customRecords : new Map(),
		allocations:
			'allocations' in o ? o.allocations : [{ assetId: ASSET, units: 7n }],
		...('hostRecord' in o && { hostRecord: o.hostRecord }),
		...(o.expectedHtlcId !== undefined && { expectedHtlcId: o.expectedHtlcId })
	};
	if (assetPayment.customRecords === undefined)
		delete assetPayment.customRecords;
	if (assetPayment.allocations === undefined) delete assetPayment.allocations;
	return w.node.sendPaymentToRoute(
		{
			hops: [
				{
					pubkey: Buffer.from(o.firstHop ?? w.p.nodeIds[w.P], 'hex'),
					shortChannelId: Buffer.alloc(8, 1),
					amountToForwardMsat: o.amountMsat ?? 5_000n,
					outgoingCltvValue: delta
				}
			]
		},
		hashOf(n),
		delta,
		o.secret ?? Buffer.alloc(32, 2),
		o.totalMsat,
		undefined,
		undefined,
		undefined,
		{ assetPayment } as unknown as ISendToRouteOptions
	);
}

/**
 * A send's throw as "<code> <message>", the channel an asset payment error
 * names left out, or "returned <status>".
 */
export function attempt(f: () => { status?: string } | undefined): string {
	try {
		return 'returned ' + String(f()?.status);
	} catch (e) {
		const code = (e as { code?: string }).code;
		return (
			(code ? code + ' ' : '') +
			(e as Error).message.replace(/ \(channel [0-9a-f]{64}\)$/, '')
		);
	}
}

/** The record and mapping state of payment `n` on the node, as text. */
export function paymentText(w: IProfileNodeWorld, n: number): string {
	const node = internals(w.node);
	const hex = hashOf(n).toString('hex');
	const pay = node.payments.get(hex);
	const mapped = [...node.htlcPaymentMap.entries()]
		.filter(([, h]) => h === hex)
		.map(([k]) => k.split(':')[1]);
	return `${String(pay?.status)} mapped=[${mapped.join(',')}]`;
}

/** Payment `n`'s outgoing view as "<state>/<terminal>" per HTLC. */
export function outgoingText(w: IProfileNodeWorld, n: number): string {
	return w.node
		.getOutgoingHtlcs(hashOf(n))
		.htlcs.map((h) => h.state + '/' + String(h.terminal))
		.join(',');
}

/**
 * Write payment `n`'s record and its mapping at `id` by hand, as review
 * probe R3 does: one HTLC of 5,000 msat, created at `createdAt`.
 */
export function recordByHand(
	w: IProfileNodeWorld,
	n: number,
	id: bigint,
	createdAt = Date.now()
): void {
	const node = internals(w.node);
	const key = `${w.p.id}:offered-${id}`;
	const hex = hashOf(n).toString('hex');
	const payment = {
		paymentHash: hashOf(n),
		amountMsat: 1_000_000n,
		status: 'PENDING',
		direction: 'OUTGOING',
		createdAt,
		auxiliary: true,
		metadata: {
			_auxiliaryChannelId: w.p.id,
			_auxiliaryPartAmounts: JSON.stringify({ [key]: '5000' })
		},
		route: {
			hops: [
				{
					pubkey: Buffer.from(w.p.nodeIds[w.P], 'hex'),
					shortChannelId: Buffer.alloc(8, 1),
					amountToForwardMsat: 5000n,
					outgoingCltvValue: 144,
					feeBaseMsat: 0,
					feeProportionalMillionths: 0,
					cltvExpiryDelta: 40
				}
			],
			totalAmountMsat: 5000n,
			totalCltvDelta: 40,
			totalFeeMsat: 0n
		},
		sharedSecrets: [Buffer.alloc(32, 5)]
	} as unknown as IPaymentInfo;
	node.payments.set(hex, payment);
	node.htlcPaymentMap.set(key, hex);
	expect(
		node.commitMutations(
			'test record',
			[
				{ type: 'payment_state', paymentHash: hex, payment },
				{ type: 'htlc_payment_mapping', htlcKey: key, paymentHash: hex }
			],
			RecoveryCriticality.SafetyCritical
		)
	).to.equal(true);
}

// ---------------------------------------------------------------------------
// #2187 Step 4b: receives (contract section 18 with v1.1)
// ---------------------------------------------------------------------------

/** What `ChannelManager.assetPaymentsReceivedHtlc` gives (section 1). */
export interface IProfileReceived {
	amountMsat: bigint;
	paymentHash: Buffer;
	cltvExpiry: number;
	allocations: { assetId: string; units: bigint }[];
	onion?: Buffer;
	hostRecord?: Buffer;
	resolved?: 'fulfill' | 'fail';
}
/** `ChannelManager.assetPaymentsReceivedHtlc` (section 1). */
export function receivedOf(
	m: ChannelManager,
	id: Buffer,
	htlcId: bigint
): IProfileReceived | undefined {
	const fn = (
		m as unknown as {
			assetPaymentsReceivedHtlc?: (
				i: Buffer,
				h: bigint
			) => IProfileReceived | undefined;
		}
	).assetPaymentsReceivedHtlc;
	if (typeof fn !== 'function') missing('assetPaymentsReceivedHtlc');
	return fn.call(m, id, htlcId);
}
/** What `ChannelManager.assetPaymentsReceiving` gives (section 1). */
export interface IProfileReceiving {
	now: boolean;
	later: boolean;
	maxHtlcs: number;
}
/** `ChannelManager.assetPaymentsReceiving` (section 1). */
export function receivingOf(
	m: ChannelManager,
	id: Buffer
): IProfileReceiving | undefined {
	const fn = (
		m as unknown as {
			assetPaymentsReceiving?: (i: Buffer) => IProfileReceiving | undefined;
		}
	).assetPaymentsReceiving;
	if (typeof fn !== 'function') missing('assetPaymentsReceiving');
	return fn.call(m, id);
}
/**
 * Replace `assetPaymentsReceiving` on one manager (a stub of section 1's
 * read). The original, if the build has one, is given to `f`.
 */
export function stubReceiving(
	m: ChannelManager,
	f: (
		id: Buffer,
		original: (i: Buffer) => IProfileReceiving | undefined
	) => IProfileReceiving | undefined
): void {
	const own = m as unknown as {
		assetPaymentsReceiving?: (i: Buffer) => IProfileReceiving | undefined;
	};
	const original = own.assetPaymentsReceiving?.bind(m);
	own.assetPaymentsReceiving = (id: Buffer): IProfileReceiving | undefined =>
		f(id, original ?? ((): never => missing('assetPaymentsReceiving')));
}

/** One structured log of a node, as the pair records it. */
export interface ILogged {
	category: string;
	action: string;
	data: Record<string, unknown>;
}
/** Record a node's `htlc` and `payment` structured logs into `into`. */
export function recordLogs(node: LightningNode, into: ILogged[]): void {
	const own = node as unknown as {
		emitStructuredLog(c: string, a: string, d: Record<string, unknown>): void;
	};
	const original = own.emitStructuredLog.bind(node);
	own.emitStructuredLog = (
		category: string,
		action: string,
		data: Record<string, unknown>
	): void => {
		if (category === 'htlc' || category === 'payment')
			into.push({ category, action, data });
		original(category, action, data);
	};
}

/** One side of a node pair. */
export interface IPairSide {
	/** The pair's index of this side. */
	readonly side: 0 | 1;
	readonly n: IFinalTestNode;
	readonly node: LightningNode;
	readonly manager: ChannelManager;
	readonly store: SqliteStorage;
}
export interface IProfileNodePairOptions {
	generation: 5 | 6;
	/** More fields of both nodes' `auxiliaryChannels`. */
	auxiliary?: Record<string, unknown>;
	/** More fields of the receiver's `auxiliaryChannels`, after `auxiliary`. */
	receiverAuxiliary?: Record<string, unknown>;
	/**
	 * #2187 Step 5a, opt-in: called with each build of either side's node
	 * before it restores (the node's `beforeRestore`), so a stand-in its
	 * restore reads is in place first.
	 */
	beforeRestore?: (node: LightningNode, side: 0 | 1) => void;
	/**
	 * #2187 Step 5b2, opt-in: called with the type pair right after it is
	 * made, before any node is built (a second opening in a store).
	 */
	afterTypePair?: (tp: IAssetTypePair) => void;
	/**
	 * Issue #2240, opt-in: the wallets of a pair another process ran, in
	 * place of fresh ones. The first connection is the two nodes' own.
	 */
	typePair?: NodeTypePair;
	/**
	 * #2187 Step 5b2, opt-in: called at the end of each build of a side,
	 * after its peerManager is set and its funding observed.
	 */
	onBuild?: (side: 0 | 1, node: LightningNode, manager: ChannelManager) => void;
	/**
	 * #2239, opt-in: the opener's funding provider, on each of its builds.
	 * The peer's view of the opener's init follows it: no 451 without a pool.
	 */
	openerProvider?: ProviderOf;
}
/** How a side comes back (v1.1 SHOULD-6). */
export interface IComeBackOptions {
	/** Reconnect once built (default true). */
	connect?: boolean;
	/** Give the new node the pair's tip with its block work (default true). */
	block?: boolean;
	/**
	 * Called with the new node the moment its construction returns; the
	 * chain's headers its construction subscribed to are held until then,
	 * so it sees the start pass before any block work (opt-in).
	 */
	onBuilt?: (node: LightningNode) => void;
	/**
	 * #2187 Step 7, 7c, opt-in (profileNodePair only): the build's funding
	 * observations, and the chain's, are held from the moment the node's
	 * construction returns, so its first reestablish runs before its live
	 * funding is verified (the regtest's order); `fund` makes them.
	 */
	fundingLate?: boolean;
}
export interface IProfileNodePair {
	p: IConversionPair;
	/** The opener's side. */
	readonly sender: IPairSide;
	/** The acceptor's side. */
	readonly receiver: IPairSide;
	/** Each side's valueIncomingHtlc contexts, by side index, across builds. */
	asked: [Record<string, unknown>[], Record<string, unknown>[]];
	/** What each side's host answers when asked (default the onion's amount). */
	valuation: { value: (c: Record<string, unknown>) => unknown };
	/** Each side's onHtlcResolved contexts, by side index, across builds. */
	outcomes: [Record<string, unknown>[], Record<string, unknown>[]];
	/** Each side's node:error messages, by side index, across builds. */
	nodeErrors: [string[], string[]];
	/** Each side's manager 'error' messages, by side index, across builds. */
	managerErrors: [string[], string[]];
	/** Each side's htlc and payment structured logs, by side index, across builds. */
	logs: [ILogged[], ILogged[]];
	/** Each side's payment:received hashes (8 hex digits), across builds. */
	received: [string[], string[]];
	tip(): number;
	/** A block on both sides, with their block work. */
	block(): Promise<void>;
	/**
	 * #2187 Step 5b2, opt-in: the pair's tip moves to `height`, and each
	 * node takes it once with its block work, then the pair settles.
	 */
	jump(height: number): Promise<void>;
	settle(): Promise<void>;
	/** Give side `i`'s node the pair's tip with its block work, and assert it. */
	align(i: 0 | 1): void;
	/** Side `i` goes away with a teardown and comes back over its store. */
	restart(i: 0 | 1, o?: IComeBackOptions): Promise<void>;
	/** Side `i` stops with no teardown and comes back over its store. */
	crash(i: 0 | 1, o?: IComeBackOptions): Promise<void>;
	/**
	 * #2187 Step 7, 7c: side `i`'s funding observations are made: those its
	 * `fundingLate` build held, in order, else the build's three again;
	 * then the pair settles.
	 */
	fund(i: 0 | 1): Promise<void>;
	cut(): void;
	reconnect(): Promise<void>;
	close(): void;
}

/**
 * Probe 4b-1's world as a helper (section 18): probe 4-1's recipe applied
 * to both sides, so both are nodes over their stores. The opener sends and
 * the acceptor receives. Both nodes' heights are the pair's tip, asserted
 * as 4a's MUST-4.
 */
export async function profileNodePair(
	s: Scratch,
	options: IProfileNodePairOptions
): Promise<IProfileNodePair> {
	const gen = options.generation;
	let tp = options.typePair;
	if (!tp) {
		const fresh = await assetTypePair(s, 0, gen);
		options.afterTypePair?.(fresh);
		tp = nodeTypePair(fresh);
	}
	const { mnemonics } = tp;
	const pairOptions: IPairOptions = {
		generations: [gen, gen],
		payments: true,
		existing: {
			id: tp.id,
			stores: tp.devices.map((d) => d.store),
			roots: tp.devices.map((d) => d.root),
			nodeIds: [tp.bindings[0].nodeId, tp.bindings[1].nodeId]
		},
		// The pair's own managers take nothing of a reopened channel: the
		// nodes built below do, as at a start.
		...(options.typePair && { connect: false })
	};
	const p = await conversionPair(s, 'asset', pairOptions);
	delete pairOptions.connect;
	for (const h of p.dualFunding)
		Object.assign(h, {
			assetSplicePaymentsVersion: 1,
			checkAssetUpdate: (): undefined => undefined,
			// #2187 Step 6d (section 5): required for bit 465.
			retireHtlcPayout: (): undefined => undefined
		});
	const S = p.opener;
	const R = (1 - S) as 0 | 1;
	const asked: IProfileNodePair['asked'] = [[], []];
	const outcomes: IProfileNodePair['outcomes'] = [[], []];
	const nodeErrors: IProfileNodePair['nodeErrors'] = [[], []];
	const managerErrors: IProfileNodePair['managerErrors'] = [[], []];
	const logs: IProfileNodePair['logs'] = [[], []];
	const received: IProfileNodePair['received'] = [[], []];
	const valuation: IProfileNodePair['valuation'] = {
		value: (c: Record<string, unknown>): unknown =>
			(c.hopPayload as { amountToForwardMsat: bigint }).amountToForwardMsat
	};
	let height = PAIR_HEIGHT;
	p.disconnect();
	const built: [
		{ n: IFinalTestNode; m: ChannelManager } | undefined,
		{ n: IFinalTestNode; m: ChannelManager } | undefined
	] = [undefined, undefined];
	const assert = (i: 0 | 1): void => {
		const { n, m } = built[i]!;
		expect(internals(n.node).cltvBaseHeight(hashOf(0))).to.equal(
			(m as unknown as { _currentBlockHeight: number })._currentBlockHeight
		);
		expect(internals(n.node).currentBlockHeight).to.equal(height);
	};
	// #2187 Step 7, 7c: each side's held funding observations, if any.
	const held: [(() => void) | undefined, (() => void) | undefined] = [
		undefined,
		undefined
	];
	const observeFunding = (m: ChannelManager): void => {
		m.observeAssetOpeningAnchor(p.id, true, undefined, PAIR_HEIGHT - 10);
		m.observeFinalFunding(p.id, p.fundingTxid, PAIR_HEIGHT - 10, false);
		m.handleFundingConfirmed(p.channelId, p.fundingTxid);
	};
	const comeBack = (
		i: 0 | 1,
		o: IComeBackOptions
	): ((node: LightningNode) => void) | undefined =>
		o.fundingLate
			? (node: LightningNode): void => {
					held[i] = holdFunding(node.getChannelManager() as ChannelManager);
					o.onBuilt?.(node);
			  }
			: o.onBuilt;
	const build = (
		i: 0 | 1,
		block: boolean,
		onBuilt?: (node: LightningNode) => void
	): void => {
		held[i] = undefined;
		const auxiliary = {
			receiveInParts: true,
			valueIncomingHtlc: (c: Record<string, unknown>): unknown => {
				asked[i].push(c);
				return valuation.value(c);
			},
			onHtlcResolved: (c: Record<string, unknown>): void => {
				outcomes[i].push(c);
			},
			...options.auxiliary,
			...(i === R ? options.receiverAuxiliary : {})
		};
		// With onBuilt, the chain's headers that the node's construction
		// subscribes to are held until onBuilt returns, so it sees the start
		// pass alone, before any block work.
		const proto = TestChainBackend.prototype as unknown as {
			subscribeToHeaders(cb: (height: number) => void): Promise<void>;
		};
		const subscribe = proto.subscribeToHeaders;
		const headers: (() => void)[] = [];
		let holding = !!onBuilt;
		if (onBuilt)
			proto.subscribeToHeaders = function (
				this: unknown,
				cb: (height: number) => void
			): Promise<void> {
				return subscribe.call(this, (tip: number): void => {
					if (holding) headers.push((): void => cb(tip));
					else cb(tip);
				});
			};
		let n: IFinalTestNode;
		try {
			n = finalTestNode(gen, {
				wallet: { db: p.stores[i], mnemonic: mnemonics[i] },
				host: p.dualFunding[i],
				auxiliary,
				...(i === S && { provider: options.openerProvider }),
				...(options.beforeRestore && {
					beforeRestore: (node: LightningNode): void =>
						options.beforeRestore!(node, i)
				})
			});
		} finally {
			proto.subscribeToHeaders = subscribe;
		}
		if (!n.node.getLocalFeatures().hasBit(451)) p.inits[i].clearBit(451);
		onBuilt?.(n.node);
		holding = false;
		for (const header of headers.splice(0)) header();
		const m = n.node.getChannelManager() as ChannelManager;
		(m as unknown as { peerManager: unknown }).peerManager = {
			sendToPeer: (_peer: string, type: number, payload: Buffer): void =>
				p.link.push(i, type, payload),
			getPeer: (peer: string): unknown =>
				peer === p.nodeIds[1 - i] && p.link.connected
					? { getRemoteInit: () => ({ features: p.inits[1 - i] }) }
					: undefined,
			recyclePeer: (): void => undefined,
			disconnectPeer: (): void => undefined
		};
		n.node.on('node:error', (e: { message?: string }) =>
			nodeErrors[i].push(String(e.message))
		);
		m.on('error', (_id: unknown, message: string) =>
			managerErrors[i].push(message)
		);
		n.node.on('payment:received', (x: IPaymentInfo) =>
			received[i].push(x.paymentHash.toString('hex').slice(0, 8))
		);
		recordLogs(n.node, logs[i]);
		p.managers[i] = m;
		built[i] = { n, m };
		if (block) {
			n.node.handleNewBlock(height);
			assert(i);
		}
		// The funding verified before any reconnect, as the chain watcher
		// reports it at start, so the first reestablish finds the channel
		// taking fulfils (section 7). With `fundingLate` these are held.
		observeFunding(m);
		options.onBuild?.(i, n.node, m);
	};
	for (const i of [0, 1] as const) {
		const old = p.managers[i];
		old.removeAllListeners();
		(old as unknown as { peerManager: unknown }).peerManager = SINK;
		build(i, true);
	}
	await p.reconnect();
	await settleLong(p);
	const teardown = (i: 0 | 1, crashed: boolean): void => {
		const { n, m } = built[i]!;
		n.node.removeAllListeners();
		m.removeAllListeners();
		(m as unknown as { peerManager: unknown }).peerManager = SINK;
		if (crashed) p.link.lose();
		n.node.destroy();
	};
	const side = (i: 0 | 1): IPairSide => ({
		side: i,
		get n(): IFinalTestNode {
			return built[i]!.n;
		},
		get node(): LightningNode {
			return built[i]!.n.node;
		},
		get manager(): ChannelManager {
			return built[i]!.m;
		},
		// #2187 Step 7 (section 9): read each time, so a store reopened after
		// a repair is the one read.
		get store(): SqliteStorage {
			return p.stores[i];
		}
	});
	const sender = side(S);
	const receiver = side(R);
	return {
		p,
		sender,
		receiver,
		asked,
		valuation,
		outcomes,
		nodeErrors,
		managerErrors,
		logs,
		received,
		tip: (): number => height,
		async block(): Promise<void> {
			height++;
			for (const i of [0, 1] as const) built[i]!.n.node.handleNewBlock(height);
			await settleLong(p);
		},
		async jump(to: number): Promise<void> {
			height = to;
			for (const i of [0, 1] as const) built[i]!.n.node.handleNewBlock(height);
			await settleLong(p);
		},
		settle: (): Promise<void> => settleLong(p),
		align(i: 0 | 1): void {
			built[i]!.n.node.handleNewBlock(height);
			assert(i);
		},
		async restart(i: 0 | 1, o: IComeBackOptions = {}): Promise<void> {
			p.disconnect();
			teardown(i, false);
			build(i, o.block !== false, comeBack(i, o));
			if (o.connect === false) return;
			await p.reconnect();
			await settleLong(p);
		},
		async crash(i: 0 | 1, o: IComeBackOptions = {}): Promise<void> {
			teardown(i, true);
			build(i, o.block !== false, comeBack(i, o));
			p.managers[1 - i].handlePeerDisconnected(p.nodeIds[i]);
			if (o.connect === false) return;
			await p.reconnect();
			await settleLong(p);
		},
		async fund(i: 0 | 1): Promise<void> {
			const release = held[i];
			held[i] = undefined;
			if (release) release();
			else observeFunding(built[i]!.m);
			await settleLong(p);
		},
		cut(): void {
			p.disconnect();
		},
		async reconnect(): Promise<void> {
			await p.reconnect();
			await settleLong(p);
		},
		close(): void {
			for (const i of [0, 1] as const) {
				built[i]!.n.node.removeAllListeners();
				built[i]!.n.node.destroy();
			}
		}
	};
}

export interface IPayInvoiceOptions {
	allocations?: { assetId: string; units: bigint }[];
	hostRecord?: Buffer;
	/** What the final hop receives (default 5,000 msat). */
	amountMsat?: bigint;
	totalMsat?: bigint;
	/** The route's relative CLTV (default 144). */
	cltvDelta?: number;
	/** The carrier (default 1,000,000 msat). */
	wireAmountMsat?: bigint;
}
/**
 * The sender's send in the profile's form to the receiver's invoice
 * (section 18): its hash and secret, one hop over the pair's channel.
 */
export function payInvoice(
	pair: IProfileNodePair,
	invoice: { paymentHash: Buffer; paymentSecret: Buffer },
	o: IPayInvoiceOptions = {}
): IPaymentInfo {
	const delta = o.cltvDelta ?? 144;
	return pair.sender.node.sendPaymentToRoute(
		{
			hops: [
				{
					pubkey: Buffer.from(pair.p.nodeIds[pair.receiver.side], 'hex'),
					shortChannelId: Buffer.alloc(8, 1),
					amountToForwardMsat: o.amountMsat ?? 5_000n,
					outgoingCltvValue: delta
				}
			]
		},
		invoice.paymentHash,
		delta,
		invoice.paymentSecret,
		o.totalMsat,
		undefined,
		undefined,
		undefined,
		{
			assetPayment: {
				channelId: pair.p.channelId,
				wireAmountMsat: o.wireAmountMsat ?? 1_000_000n,
				customRecords: new Map(),
				allocations: o.allocations ?? [{ assetId: ASSET, units: 7n }],
				...(o.hostRecord && { hostRecord: o.hostRecord })
			}
		} as unknown as ISendToRouteOptions
	);
}

export interface IPeerAddOptions {
	hash: Buffer;
	secret?: Buffer;
	/** The onion's amount to the final hop (default 5,000 msat). */
	amountMsat?: bigint;
	totalMsat?: bigint;
	/** The HTLC's absolute expiry (default the tip plus 144). */
	cltvExpiry?: number;
	/** The carrier (default 1,000,000 msat). */
	wireAmountMsat?: bigint;
	/** Default 3 units of ASSET; `[]` stubs the peer's admission check 6 for this call. */
	allocations?: { assetId: string; units: bigint }[];
	hostRecord?: Buffer;
	/** An onion as given (onionOf(n) for one that does not peel). */
	onion?: Buffer;
	/** A next hop, so the node is not the final one. */
	nextHop?: Buffer;
}
/**
 * In 4a's node world, the node receiving (section 18): the peer manager's
 * addHtlc with a one-hop onion for the node's key, at the peer's next id.
 */
/**
 * The onion peerAdd gives the node (section 18): one hop for the node's
 * key, or two with `nextHop`, under the session key 32 bytes of 0x42.
 */
export function nodeOnion(w: IProfileNodeWorld, o: IPeerAddOptions): Buffer {
	const cltvExpiry = o.cltvExpiry ?? w.tip() + 144;
	const amountMsat = o.amountMsat ?? 5_000n;
	const nodeKey = Buffer.from(w.p.nodeIds[w.N], 'hex');
	const final = {
		amountToForwardMsat: amountMsat,
		outgoingCltvValue: cltvExpiry,
		...(o.secret && { paymentSecret: o.secret }),
		...(o.totalMsat !== undefined && { totalMsat: o.totalMsat })
	};
	return encodeOnionPacket(
		constructOnionPacket(
			Buffer.alloc(32, 0x42),
			o.nextHop
				? [
						{
							pubkey: nodeKey,
							payload: {
								amountToForwardMsat: amountMsat,
								outgoingCltvValue: cltvExpiry - 40,
								shortChannelId: Buffer.alloc(8, 7)
							}
						},
						{ pubkey: o.nextHop, payload: final }
				  ]
				: [{ pubkey: nodeKey, payload: final }],
			o.hash
		)
	);
}
export function peerAdd(
	w: IProfileNodeWorld,
	o: IPeerAddOptions
): ChannelResult {
	const cltvExpiry = o.cltvExpiry ?? w.tip() + 144;
	const onion = o.onion ?? nodeOnion(w, o);
	const allocations = o.allocations ?? [{ assetId: ASSET, units: 3n }];
	const add = (): ChannelResult =>
		(
			w.peer.addHtlc.bind(w.peer) as unknown as (
				...a: unknown[]
			) => ChannelResult
		)(
			w.p.channelId,
			o.wireAmountMsat ?? 1_000_000n,
			o.hash,
			cltvExpiry,
			onion,
			undefined,
			undefined,
			{
				expectedHtlcId: nextIdOf(w.store(w.P), w.p.id),
				allocations,
				...(o.hostRecord && { hostRecord: o.hostRecord })
			}
		);
	if (allocations.length > 0) return add();
	// The peer's admission check 6 takes 1 to 483 allocations: for this one
	// call, it judges the add as if it carried one.
	const mod = admissionModule as unknown as Record<string, unknown>;
	const original = mod.assetUpdateAdmissionRefusal as (
		...a: unknown[]
	) => unknown;
	mod.assetUpdateAdmissionRefusal = (...a: unknown[]): unknown => {
		const change = a[3] as {
			kind: string;
			htlc?: { allocations: unknown[] };
		};
		return original(
			...a.slice(0, 3),
			change.kind === 'add' && change.htlc?.allocations.length === 0
				? {
						...change,
						htlc: {
							...change.htlc,
							allocations: [{ assetId: ASSET, units: 1n }]
						}
				  }
				: change,
			...a.slice(4)
		);
	};
	try {
		return add();
	} finally {
		mod.assetUpdateAdmissionRefusal = original;
	}
}
