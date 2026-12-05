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
import type {
	IPaymentInfo,
	ISendToRouteOptions
} from '../../../src/lightning/node/types';
import type { SqliteStorage } from '../../../src/lightning/storage/sqlite-storage';
import { RecoveryCriticality } from '../../../src/lightning/recovery/types';
import { assetTypePair, type Scratch } from './channel-type-pairs';
import {
	PAIR_HEIGHT,
	conversionPair,
	type IConversionPair
} from './conversion-managers';
import { finalTestNode, type IFinalTestNode } from './asset-conversion-node';
import { settleLong } from './conversion-two-exits';
import { ASSET, hashOf } from './asset-payments-round';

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
	/** The node goes away and comes back over its store, with a teardown. */
	restart(): Promise<void>;
	/** The node stops with no teardown, and comes back over its store. */
	crash(): Promise<void>;
	/** The link goes down (both sides see a disconnect). */
	cut(): void;
	reconnect(): Promise<void>;
	store(i: 0 | 1): SqliteStorage;
	close(): void;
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
			checkAssetUpdate: (): undefined => undefined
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
		async restart(): Promise<void> {
			p.disconnect();
			teardown(false);
			({ n, m } = build());
			await p.reconnect();
			await settleLong(p);
		},
		async crash(): Promise<void> {
			teardown(true);
			({ n, m } = build());
			p.managers[P].handlePeerDisconnected(p.nodeIds[N]);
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
