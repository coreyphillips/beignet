/**
 * #2187 Step 5a: helpers for forwards whose outgoing leg is an asset
 * channel of the private splice profile (contract section 16 with v1.1).
 *
 * `profileForwardWorld` is probe 5-1's world: 4b's `profileNodePair`, built
 * inside `withPaymentsSwitch` by the caller, with the forwarder B as the
 * opener node and the payee C as the acceptor node, and the payer A stood
 * in by a plain final lane F at B through Step 1's manager seams (as
 * final-forward-world.ts's lanes). The lane is installed on every build of
 * B before it restores, so its restore and start passes read it.
 *
 * The step's new members are reached through narrow casts that fail at
 * run time with "not implemented: <name>". Texts are literals in the tests.
 */
import { expect } from 'chai';
import type { ChannelManager } from '../../../src/lightning/channel/channel-manager';
import {
	ChannelState,
	HtlcDirection,
	HtlcState,
	type ChannelResult,
	type IHtlcEntry
} from '../../../src/lightning/channel/types';
import type { IChannelInfo } from '../../../src/lightning/node/types';
import type { LightningNode } from '../../../src/lightning/node/lightning-node';
import type { IForwardingEvent } from '../../../src/lightning/storage/types';
import type { SqliteStorage } from '../../../src/lightning/storage/sqlite-storage';
import {
	constructOnionPacket,
	encodeOnionPacket
} from '../../../src/lightning/onion/construct';
import { computeSharedSecrets } from '../../../src/lightning/onion/sphinx-crypto';
import {
	createFailureMessage,
	decryptFailureMessage
} from '../../../src/lightning/onion/failures';
import { getPublicKey } from '../../../src/lightning/crypto/ecdh';
import { sha256 } from '../../../src/lightning/crypto/provider';
import type { Scratch } from './channel-type-pairs';
import type { IConversionPair } from './conversion-managers';
import { ASSET } from './asset-payments-round';
import { nextIdOf, pendingOf } from './asset-payments-outbox';
import {
	internals,
	profileNodePair,
	type IComeBackOptions,
	type ILogged,
	type IPairSide,
	type IProfileNodePair,
	type IProfileNodePairOptions
} from './asset-payments-node';

/** Fail cleanly where the build lacks a member of the step. */
function missing(name: string): never {
	throw new Error('not implemented: ' + name);
}

/** The payer A's identity, as the lane's peer. */
export const PAYER = '02' + '11'.repeat(32);
/** The session key of the lane's onions. */
export const LANE_SESSION = Buffer.alloc(32, 0x51);
/** A short channel id no channel of B has: a quote of B's host. */
export const QUOTE = Buffer.alloc(8, 9);
/** The engine's forwarding defaults: B's fee and delta. */
export const DEFAULT_FEE = { baseMsat: 1000n, propMillionths: 1n };
export const feeOf = (amountMsat: bigint): bigint =>
	DEFAULT_FEE.baseMsat + (amountMsat * DEFAULT_FEE.propMillionths) / 1_000_000n;
/** The default record of B's host: 2 bytes. */
export const HOST_RECORD = Buffer.from('abcd', 'hex');

export interface ILaneHtlc {
	id: bigint;
	amountMsat: bigint;
	paymentHash: Buffer;
	cltvExpiry: number;
	onion: Buffer;
}
export interface ILaneAdd {
	/** The next hop the onion names at B. */
	scid: Buffer;
	hash: Buffer;
	/** The payee's secret (default 32 bytes of 7). */
	secret?: Buffer;
	/** What the onion asks B to forward, and C to receive (default 5,000 msat). */
	amountMsat?: bigint;
	/** #2398, opt-in: the total C's onion names, for one part of a set (default the amount). */
	totalMsat?: bigint;
	/** What A's HTLC carries (default the amount and B's fee by the defaults). */
	incomingMsat?: bigint;
	/** A's HTLC's expiry (default the outgoing one plus 40). */
	cltv?: number;
	/** The outgoing expiry (default the tip plus 144). */
	outgoingCltv?: number;
	/** Opt-in (the mutation pins): false holds the add back from B. */
	deliver?: boolean;
}
/** The stand-in plain final channel F from A to B. */
export interface ILane {
	id: Buffer;
	/** A's HTLCs B holds, by id. */
	htlcs: Map<bigint, ILaneHtlc>;
	/** A's next id. */
	next: bigint;
	/** The listing row's state at B (NORMAL unless a test moves it). */
	state: ChannelState;
	/** B's fulfils of A's HTLCs: "<id> <preimage8>". */
	fulfilled: string[];
	/** B's fails, read at A: "<id> origin <i> code <c>", or "<id> malformed <code>". */
	failed: string[];
	/** What a delivery of an add threw. */
	threw: string[];
	/** Opt-in (the mutation pins): B's next fulfils and fails refused, this many. */
	refuseRemovals: number;
	/** A's add over F, delivered to B; returns its id. */
	add(o: ILaneAdd): bigint;
	/** Deliver A's add `id` to B again, as an unacked delivery is. */
	redeliver(id: bigint): void;
}

/** One `asset_forward:row:` key of B's store, decoded. */
export interface IStoredRow {
	key: string;
	row: Record<string, unknown> & {
		out?: Record<string, unknown>;
		ends?: Record<string, unknown>;
		ask?: Record<string, unknown>;
		taken?: Record<string, unknown>;
	};
}

export interface IProfileForwardWorldOptions {
	generation: 5 | 6;
	/** More fields of both nodes' `auxiliaryChannels`. */
	auxiliary?: Record<string, unknown>;
	/** B's host without onForwardLegResolved (default with it). */
	legEnds?: boolean;
	/** B's host without prepareForward (default with it). */
	prepareForward?: boolean;
	/**
	 * #2187 Step 5b1, opt-in: the stand-in outgoing plain final lane G from
	 * B to a payee D, installed with the lane F on every build of B. As a
	 * function, called with it before the first build.
	 */
	outLane?: boolean | ((lane: IOutLane) => void);
	/** #2187 Step 5b2, opt-in: profileNodePair's, passed through. */
	afterTypePair?: IProfileNodePairOptions['afterTypePair'];
	typePair?: IProfileNodePairOptions['typePair'];
	onBuild?: IProfileNodePairOptions['onBuild'];
	/**
	 * #2187 Step 6a, opt-in: called on each build of either node before it
	 * restores, after the world's own (the chain world's replay).
	 */
	beforeRestore?: IProfileNodePairOptions['beforeRestore'];
	/** #2239, opt-in: B's funding provider, passed through. */
	openerProvider?: IProfileNodePairOptions['openerProvider'];
}
export interface IProfileForwardWorld {
	pair: IProfileNodePair;
	p: IConversionPair;
	/** The forwarder, the opener node. */
	readonly B: IPairSide;
	/** The payee, the acceptor node. */
	readonly C: IPairSide;
	lane: ILane;
	/** Every request B's host was asked with, across builds. */
	asks: Record<string, unknown>[];
	/** What B's host answers (default terms(request)). */
	answer: { terms: (r: Record<string, unknown>) => unknown };
	/** The default answer: a quote naming the profile channel, or terms for the named one. */
	terms(r: Record<string, unknown>, o?: Record<string, unknown>): unknown;
	/** Every leg end B's host took, across builds. */
	ends: Record<string, unknown>[];
	/** Every call of B's onForwardLegResolved, taken or not. */
	endCalls: Record<string, unknown>[];
	/** While true B's onForwardLegResolved throws "ends down". */
	endsDown: { value: boolean };
	/** B's structured logs, from before each build restores. */
	logs: ILogged[];
	/** B's `asset_forward:row:` keys, decoded. */
	rows(): IStoredRow[];
	/** B's forwarding history. */
	history(): IForwardingEvent[];
	/** B's links as "<offered-id> <- <F|hex8>:<id>". */
	links(): string[];
	/** C's invoice of `amountMsat` (default 5,000). */
	invoice(o?: { amountMsat?: bigint; hold?: boolean }): {
		paymentHash: Buffer;
		paymentSecret: Buffer;
	};
	/** B's local alias of the profile channel. */
	alias(): Buffer;
	/** The outbox's next local id at B. */
	nextId(): bigint;
	tip(): number;
	block(): Promise<void>;
	settle(): Promise<void>;
	restart(o?: IComeBackOptions): Promise<void>;
	crash(o?: IComeBackOptions): Promise<void>;
	cut(): void;
	reconnect(): Promise<void>;
	close(): void;
	/** #2187 Step 5b1: the outgoing plain final lane G (installed with `outLane`). */
	outLane: IOutLane;
	/** #2187 Step 5b1: C's add to B over the profile, its onion naming `scid` at B, then D. */
	cAdd(o: ICAdd): ICAdded;
	/** C's htlc:fulfilled events: "<id> <preimage8>". */
	cFulfilled: string[];
	/** C's htlc:failed events, read under C's session key: "<id> origin <i> code <c>". */
	cFailed: string[];
	/** The same failures, with their data. */
	cFailures: ICFailure[];
}

const hex8 = (b: Buffer): string => b.toString('hex').slice(0, 8);

/**
 * Probe 5-1's world (section 16 with v1.1): call inside
 * `withPaymentsSwitch`, or with it off for a guard.
 */
export async function profileForwardWorld(
	s: Scratch,
	o: IProfileForwardWorldOptions
): Promise<IProfileForwardWorld> {
	const asks: Record<string, unknown>[] = [];
	const ends: Record<string, unknown>[] = [];
	const endCalls: Record<string, unknown>[] = [];
	const endsDown = { value: false };
	const logs: ILogged[] = [];
	const lane = newLane();
	const outLane = newOutLane();
	if (typeof o.outLane === 'function') o.outLane(outLane);
	const cFulfilled: string[] = [];
	const cFailed: string[] = [];
	const cFailures: ICFailure[] = [];
	let B: 0 | 1 = 0;
	// The pair, once built: read lazily, never inside its construction.
	const world = (): IProfileNodePair => pair;
	const terms = (
		r: Record<string, unknown>,
		x: Record<string, unknown> = {}
	): unknown => {
		const w = world();
		// #2187 Step 5b1: an asset incoming leg is valued at the amount to
		// forward and B's default fee; toward bitcoin that is the whole answer.
		const amount = r.amountToForwardMsat as bigint;
		const value =
			(r.incoming as { auxiliaryChannel?: boolean } | undefined)
				?.auxiliaryChannel === true
				? { incomingValueMsat: amount + feeOf(amount) }
				: {};
		if (
			(r.outgoing as { auxiliaryChannel?: boolean } | undefined)
				?.auxiliaryChannel === false
		)
			return { ...value, ...x };
		return {
			...value,
			...(r.outgoing
				? {}
				: {
						outgoingChannel: {
							channelId: Buffer.from(w.p.channelId),
							peerPubkey: w.p.nodeIds[w.receiver.side]
						}
				  }),
			outgoingHtlc: {
				customRecords: new Map(),
				wireAmountMsat: 1_000_000n,
				allocations: [{ assetId: ASSET, units: 7n }],
				hostRecord: Buffer.from(HOST_RECORD),
				...x
			}
		};
	};
	const answer = { terms: (r: Record<string, unknown>): unknown => terms(r) };
	const hooks: Record<string, unknown> = {
		...(o.prepareForward !== false && {
			prepareForward: (r: Record<string, unknown>): unknown => {
				asks.push(r);
				return answer.terms(r);
			}
		}),
		...(o.legEnds !== false && {
			onForwardLegResolved: (e: Record<string, unknown>): void => {
				endCalls.push(e);
				if (endsDown.value) throw new Error('ends down');
				ends.push(e);
			}
		})
	};
	const pair: IProfileNodePair = await profileNodePair(s, {
		generation: o.generation,
		afterTypePair: o.afterTypePair,
		typePair: o.typePair,
		onBuild: o.onBuild,
		openerProvider: o.openerProvider,
		auxiliary: { ...o.auxiliary, ...hooks },
		// The payee forwards nothing.
		receiverAuxiliary: {
			prepareForward: undefined,
			onForwardLegResolved: undefined
		},
		beforeRestore: (node: LightningNode, side: 0 | 1): void => {
			// The forwarder is the opener node: the lane and the logs are its.
			const storage = (node as unknown as { storage: SqliteStorage }).storage;
			const opener = storage
				.loadFinalDaemonOpenings()
				.some(
					(x) =>
						storage.loadFinalOpening(x.candidate.channelId)?.isInitiator ===
						true
				);
			if (!opener) {
				// #2187 Step 5b1: C's view of its adds' ends, read under its session key.
				listenC(node, (): IConversionPair => world().p, side, {
					cFulfilled,
					cFailed,
					cFailures
				});
				o.beforeRestore?.(node, side);
				return;
			}
			B = side;
			installLane(node, lane, (): IConversionPair => world().p, side);
			if (o.outLane) installOutLane(node, outLane);
			const ownLogs = node as unknown as {
				emitStructuredLog(
					c: string,
					a: string,
					d: Record<string, unknown>
				): void;
			};
			const original = ownLogs.emitStructuredLog.bind(node);
			ownLogs.emitStructuredLog = (c, a, d): void => {
				logs.push({ category: c, action: a, data: d });
				original(c, a, d);
			};
			o.beforeRestore?.(node, side);
		}
	});
	B = pair.sender.side;
	const w: IProfileForwardWorld = {
		pair,
		p: pair.p,
		get B(): IPairSide {
			return world().sender;
		},
		get C(): IPairSide {
			return world().receiver;
		},
		lane,
		asks,
		answer,
		terms,
		ends,
		endCalls,
		endsDown,
		logs,
		rows: (): IStoredRow[] => rowsOf(world().sender.store),
		history: (): IForwardingEvent[] => world().sender.node.listForwards(),
		links: (): string[] =>
			[
				...(
					world().sender.node as unknown as {
						forwardedHtlcs: Map<
							string,
							{ inChannelId: Buffer; inHtlcId: bigint }
						>;
					}
				).forwardedHtlcs.entries()
			].map(
				([k, v]) =>
					`${k.split(':')[1]} <- ${
						v.inChannelId.equals(lane.id) ? 'F' : hex8(v.inChannelId)
					}:${v.inHtlcId}`
			),
		invoice: (x = {}): { paymentHash: Buffer; paymentSecret: Buffer } => {
			const inv = world().receiver.node.createInvoice({
				amountMsat: x.amountMsat ?? 5_000n,
				description: 'forward',
				...(x.hold && { hold: true })
			});
			return {
				paymentHash: inv.paymentHash,
				paymentSecret: inv.paymentSecret!
			};
		},
		alias: (): Buffer =>
			(
				world().sender.manager as unknown as {
					finalAliases(id: Buffer): { local?: Buffer }[];
				}
			).finalAliases(world().p.channelId)[0].local!,
		nextId: (): bigint => nextIdOf(world().sender.store, world().p.id),
		tip: (): number => world().tip(),
		block: (): Promise<void> => world().block(),
		settle: (): Promise<void> => world().settle(),
		restart: (x?: IComeBackOptions): Promise<void> => world().restart(B, x),
		crash: (x?: IComeBackOptions): Promise<void> => world().crash(B, x),
		cut: (): void => world().cut(),
		reconnect: (): Promise<void> => world().reconnect(),
		close: (): void => world().close(),
		outLane,
		cAdd: (x: ICAdd): ICAdded => cAddOf(w, x),
		cFulfilled,
		cFailed,
		cFailures
	};
	lane.add = (a: ILaneAdd): bigint => {
		const tip = w.tip();
		const amountMsat = a.amountMsat ?? 5_000n;
		const outgoingCltv = a.outgoingCltv ?? tip + 144;
		const keys = laneKeys(w.p, w.B.side, w.C.side);
		const onion = encodeOnionPacket(
			constructOnionPacket(
				LANE_SESSION,
				[
					{
						pubkey: keys[0],
						payload: {
							amountToForwardMsat: amountMsat,
							outgoingCltvValue: outgoingCltv,
							shortChannelId: a.scid
						}
					},
					{
						pubkey: keys[1],
						payload: {
							amountToForwardMsat: amountMsat,
							outgoingCltvValue: outgoingCltv,
							paymentSecret: a.secret ?? Buffer.alloc(32, 7),
							totalMsat: a.totalMsat ?? amountMsat
						}
					}
				],
				a.hash
			)
		);
		const id = lane.next++;
		lane.htlcs.set(id, {
			id,
			amountMsat: a.incomingMsat ?? amountMsat + feeOf(amountMsat),
			paymentHash: Buffer.from(a.hash),
			cltvExpiry: a.cltv ?? outgoingCltv + 40,
			onion
		});
		if (a.deliver !== false) lane.redeliver(id);
		return id;
	};
	lane.redeliver = (id: bigint): void => {
		const h = lane.htlcs.get(id);
		if (!h) throw new Error('lane: no such HTLC to deliver');
		try {
			(w.B.manager as unknown as { emit(...a: unknown[]): boolean }).emit(
				'htlc:forwarded',
				lane.id,
				h.id,
				h.amountMsat,
				h.paymentHash
			);
		} catch (err) {
			lane.threw.push(err instanceof Error ? err.message : String(err));
		}
	};
	return w;
}

function newLane(): ILane {
	return {
		id: Buffer.alloc(32, 0xf1),
		htlcs: new Map(),
		next: 0n,
		state: ChannelState.NORMAL,
		fulfilled: [],
		failed: [],
		threw: [],
		refuseRemovals: 0,
		add: (): bigint => missing('lane.add'),
		redeliver: (): void => missing('lane.redeliver')
	};
}

/** B's and C's node keys, in onion order. */
function laneKeys(p: IConversionPair, b: 0 | 1, c: 0 | 1): Buffer[] {
	return [Buffer.from(p.nodeIds[b], 'hex'), Buffer.from(p.nodeIds[c], 'hex')];
}

/**
 * Step 1's seams for a plain final inbound F at B (final-forward-world.ts's
 * lane): its update status, received HTLC, listing row and peer, and B's
 * fulfils and fails of A's HTLCs, a fail read under A's session key.
 */
function installLane(
	node: LightningNode,
	lane: ILane,
	pairOf: () => IConversionPair,
	side: 0 | 1
): void {
	const cm = node.getChannelManager() as unknown as Record<
		string,
		(...a: never[]) => unknown
	>;
	const orig = {
		info: cm.finalOpeningInfo.bind(cm) as (id?: Buffer) => IChannelInfo[],
		status: cm.finalUpdateStatus.bind(cm) as (id: string) => unknown,
		received: cm.finalReceivedHtlc.bind(cm) as (
			id: Buffer,
			htlcId: bigint
		) => IHtlcEntry | undefined,
		peer: cm.getPeerForChannel.bind(cm) as (id: Buffer) => string | undefined,
		fulfil: cm.fulfillHtlc.bind(cm) as (...a: unknown[]) => ChannelResult,
		fail: cm.failHtlc.bind(cm) as (...a: unknown[]) => ChannelResult,
		malformed: cm.failMalformedHtlc.bind(cm) as (
			...a: unknown[]
		) => ChannelResult
	};
	const isF = (id: Buffer | string): boolean =>
		typeof id === 'string'
			? id === lane.id.toString('hex')
			: Buffer.isBuffer(id) && id.equals(lane.id);
	const entryOf = (h: ILaneHtlc): IHtlcEntry => ({
		id: h.id,
		direction: HtlcDirection.RECEIVED,
		state: HtlcState.COMMITTED,
		amountMsat: h.amountMsat,
		paymentHash: Buffer.from(h.paymentHash),
		cltvExpiry: h.cltvExpiry,
		onionRoutingPacket: Buffer.from(h.onion),
		addLocallyRevoked: true,
		addRemotelyRevoked: true
	});
	const removal = (id: bigint, what: () => string): ChannelResult => {
		if (lane.refuseRemovals > 0) {
			lane.refuseRemovals--;
			return { ok: false, actions: [], error: 'lane: refused' };
		}
		if (!lane.htlcs.has(id))
			return {
				ok: false,
				actions: [],
				error: 'Multiple resolutions for one HTLC'
			};
		lane.htlcs.delete(id);
		const said = what();
		if (said.startsWith('fulfil')) lane.fulfilled.push(said.slice(7));
		else lane.failed.push(said);
		return { ok: true, actions: [] };
	};
	const stubs: Record<string, unknown> = {
		finalOpeningInfo: (id?: Buffer): IChannelInfo[] =>
			id && isF(id)
				? [
						{
							channelId: Buffer.from(lane.id),
							channelType: Buffer.from('0100000000000000000000', 'hex'),
							peerPubkey: PAYER,
							state: lane.state,
							localBalanceMsat: 50_000_000n,
							remoteBalanceMsat: 50_000_000n,
							fundingSatoshis: 100_000n,
							htlcUsable: lane.state === ChannelState.NORMAL,
							spendableOutboundMsat: 40_000_000n,
							isPrivate: true,
							htlcCount: lane.htlcs.size
						} as unknown as IChannelInfo
				  ]
				: id
				? orig.info(id)
				: orig.info(),
		finalUpdateStatus: (id: string): unknown =>
			isF(id)
				? {
						nextLocalHtlcId: 0n,
						nextPeerHtlcId: lane.next,
						localHeight: 1n,
						remoteHeight: 1n,
						localBalanceMsat: 50_000_000n,
						remoteBalanceMsat: 50_000_000n,
						spendableOutboundMsat: 40_000_000n,
						pending: null,
						needsPeerCommitment: false,
						htlcs: [...lane.htlcs.values()].map((h) => ({
							id: h.id,
							offeredBy: 'peer',
							amountMsat: h.amountMsat,
							paymentHash: h.paymentHash,
							cltvExpiry: h.cltvExpiry,
							onionPacket: h.onion
						}))
				  }
				: orig.status(id),
		finalReceivedHtlc: (id: Buffer, htlcId: bigint): IHtlcEntry | undefined => {
			if (!isF(id)) return orig.received(id, htlcId);
			const h = lane.htlcs.get(htlcId);
			return h && entryOf(h);
		},
		getPeerForChannel: (id: Buffer): string | undefined =>
			isF(id) ? PAYER : orig.peer(id),
		fulfillHtlc: (
			id: Buffer,
			htlcId: bigint,
			preimage: Buffer
		): ChannelResult =>
			isF(id)
				? removal(htlcId, () => `fulfil ${htlcId} ${hex8(preimage)}`)
				: orig.fulfil(id, htlcId, preimage),
		failHtlc: (
			id: Buffer,
			htlcId: bigint,
			reason: Buffer,
			...rest: unknown[]
		): ChannelResult => {
			if (!isF(id)) return orig.fail(id, htlcId, reason, ...rest);
			return removal(htlcId, () => {
				const p = pairOf();
				const keys = laneKeys(p, side, (1 - side) as 0 | 1);
				const read = decryptFailureMessage(
					computeSharedSecrets(LANE_SESSION, keys).sharedSecrets,
					reason
				);
				return `${htlcId} origin ${String(read?.originIndex)} code ${String(
					read?.failure.failureCode
				)}`;
			});
		},
		failMalformedHtlc: (
			id: Buffer,
			htlcId: bigint,
			sha256OfOnion: Buffer,
			code: number
		): ChannelResult =>
			isF(id)
				? removal(htlcId, () => `${htlcId} malformed ${code}`)
				: orig.malformed(id, htlcId, sha256OfOnion, code)
	};
	Object.assign(cm, stubs);
}

/** A store's `asset_forward:row:` keys, decoded as JSON. */
export function rowsOf(store: SqliteStorage): IStoredRow[] {
	return store
		.loadMetadataByPrefix('asset_forward:row:')
		.map(({ key, value }) => ({
			key,
			row: JSON.parse(value) as IStoredRow['row']
		}));
}

/** What `ChannelManager.assetPaymentsOfferedEnd` answers (section 7 with v1.1 MUST-4). */
export interface IOfferedEnd {
	end: string;
	preimage?: Buffer;
}
/** `ChannelManager.assetPaymentsOfferedEnd` (section 7 with v1.1 MUST-4). */
export function offeredEndOf(
	m: ChannelManager,
	channelId: Buffer,
	htlcId: bigint,
	hash?: Buffer
): IOfferedEnd | undefined {
	const fn = (
		m as unknown as {
			assetPaymentsOfferedEnd?: (
				c: Buffer,
				i: bigint,
				h?: Buffer
			) => IOfferedEnd | undefined;
		}
	).assetPaymentsOfferedEnd;
	if (typeof fn !== 'function') missing('assetPaymentsOfferedEnd');
	return fn.call(m, channelId, htlcId, hash);
}
/** An end as text: "<end>" or "<end> <preimage8>". */
export const endText = (e: IOfferedEnd | undefined): string =>
	e === undefined
		? 'undefined'
		: e.preimage
		? `${e.end} ${hex8(e.preimage)}`
		: e.end;

/**
 * The stop recipe of Step 1's R3 (v1.1 MUST-6): from the stop on, every
 * commit of B's node fails and every write of an `asset_forward:` key
 * throws; at `link` the link's commit throws "stop", at `add` the outbox
 * add over the profile channel does (or over `channelId`, #2187 Step 5b2).
 * `lift` puts the store back before a crash.
 */
export function stopB(
	w: IProfileForwardWorld,
	at: 'link' | 'add',
	channelId: Buffer = w.p.channelId
): { dead: { value: boolean }; lift(): void } {
	const dead = { value: false };
	const node = w.B.node as unknown as {
		recovery: {
			commit: (input: { mutations: { type: string }[] }) => unknown;
		};
	};
	const recovery = node.recovery;
	const commit = recovery.commit.bind(recovery);
	recovery.commit = (input): unknown => {
		if (dead.value)
			return { committed: false, error: new Error('stop'), released: [] };
		if (
			at === 'link' &&
			input.mutations.some((m) => m.type === 'forwarded_htlc')
		) {
			dead.value = true;
			throw new Error('stop');
		}
		return commit(input);
	};
	const store = w.B.store as unknown as Record<string, unknown>;
	const kept = ['saveMetadata', 'deleteMetadata'].map(
		(name): [string, boolean, unknown] => [
			name,
			Object.prototype.hasOwnProperty.call(store, name),
			store[name]
		]
	);
	for (const [name, , before] of kept) {
		const call = (before as (...a: unknown[]) => unknown).bind(w.B.store);
		store[name] = (key: string, ...a: unknown[]): unknown => {
			if (dead.value && key.startsWith('asset_forward:'))
				throw new Error('stop');
			return call(key, ...a);
		};
	}
	if (at === 'add') {
		const m = w.B.manager as unknown as {
			addHtlc: (id: Buffer, ...a: unknown[]) => unknown;
		};
		const add = m.addHtlc.bind(w.B.manager);
		m.addHtlc = (id: Buffer, ...a: unknown[]): unknown => {
			if (Buffer.isBuffer(id) && id.equals(channelId)) {
				dead.value = true;
				throw new Error('stop');
			}
			return add(id, ...a);
		};
	}
	return {
		dead,
		lift(): void {
			for (const [name, has, before] of kept)
				if (has) store[name] = before;
				else delete store[name];
		}
	};
}

/** B's node internals these tests reach. */
export function nodeOf(w: IProfileForwardWorld): Record<string, unknown> {
	return internals(w.B.node) as unknown as Record<string, unknown>;
}

/** Assert B's history has no row. */
export function noHistory(w: IProfileForwardWorld): void {
	expect(w.history()).to.deep.equal([]);
}

/**
 * B's writes, tagged in order: "row:ask", "row:taken", "row:out" (an
 * `asset_forward:row:` key by its fullest part), "row:delete", "link",
 * "unlink" and "outbox" (an outbox record of the profile channel).
 */
export function writesOf(w: IProfileForwardWorld): string[] {
	const into: string[] = [];
	const store = w.B.store as unknown as Record<
		string,
		(...a: unknown[]) => unknown
	>;
	const wrap = (
		name: string,
		tag: (...a: unknown[]) => string | undefined
	): void => {
		const call = store[name].bind(w.B.store);
		store[name] = (...a: unknown[]): unknown => {
			const t = tag(...a);
			const out = call(...a);
			if (t) into.push(t);
			return out;
		};
	};
	wrap('saveMetadata', (key, value) => {
		if (!String(key).startsWith('asset_forward:row:')) return undefined;
		const row = JSON.parse(String(value)) as Record<string, unknown>;
		return row.out ? 'row:out' : row.taken ? 'row:taken' : 'row:ask';
	});
	wrap('deleteMetadata', (key) =>
		String(key).startsWith('asset_forward:row:') ? 'row:delete' : undefined
	);
	wrap('saveForwardedHtlc', () => 'link');
	wrap('deleteForwardedHtlc', () => 'unlink');
	wrap('appendAssetSpliceEvent', (id, _head, record) =>
		id === w.p.id &&
		(record as { kind?: string })?.kind === 'asset-update-outbox'
			? 'outbox'
			: undefined
	);
	return into;
}

/** An overlay channel's stand-in at B, by its id and alias (M1, G1). */
export interface IStandInOverlay {
	id: Buffer;
	alias: Buffer;
	peer: string;
}
/**
 * A stand-in asset channel of the overlay at B: `getChannel` answers a
 * Channel with an auxiliary state that takes an HTLC, its peer is known,
 * and its alias is in B's forwarding map.
 */
export function standInOverlay(w: IProfileForwardWorld): IStandInOverlay {
	const overlay: IStandInOverlay = {
		id: Buffer.alloc(32, 0xa7),
		alias: Buffer.alloc(8, 0xa7),
		peer: '02' + '33'.repeat(32)
	};
	const state = {
		channelId: overlay.id,
		temporaryChannelId: overlay.id,
		state: ChannelState.NORMAL,
		channelType: Buffer.from('0100000000000000000000', 'hex'),
		auxiliaryState: {
			channelData: Buffer.alloc(0),
			localBalance: 100n,
			remoteBalance: 100n,
			resolvedHtlcs: new Map()
		},
		htlcs: new Map(),
		localHtlcCounter: 0n,
		localConfig: { dustLimitSatoshis: 354n, htlcMinimumMsat: 1n },
		remoteConfig: { dustLimitSatoshis: 354n, htlcMinimumMsat: 1n }
	};
	const channel = {
		getFullState: (): unknown => state,
		getState: (): ChannelState => ChannelState.NORMAL,
		getChannelId: (): Buffer => overlay.id,
		acceptsNewHtlcs: (): boolean => true,
		validateOutgoingHtlc: (): unknown[] => [],
		isQuiescing: (): boolean => false
	};
	const install = (): void => {
		const m = w.B.manager as unknown as Record<
			string,
			(...a: never[]) => unknown
		>;
		const get = m.getChannel.bind(m) as (id: Buffer) => unknown;
		const peer = m.getPeerForChannel.bind(m) as (id: Buffer) => unknown;
		m.getChannel = ((id: Buffer): unknown =>
			Buffer.isBuffer(id) && id.equals(overlay.id)
				? channel
				: get(id)) as never;
		m.getPeerForChannel = ((id: Buffer): unknown =>
			Buffer.isBuffer(id) && id.equals(overlay.id)
				? overlay.peer
				: peer(id)) as never;
		(
			w.B.node as unknown as { scidToChannelId: Map<string, Buffer> }
		).scidToChannelId.set(overlay.alias.toString('hex'), overlay.id);
	};
	install();
	return overlay;
}

/** The outbox records B's store has for the profile channel, as a count. */
export function outboxCount(w: IProfileForwardWorld): number {
	return w.B.store
		.readAssetSpliceJournal<{ kind: string }>(w.p.id)
		.records.filter((r) => r.kind === 'asset-update-outbox').length;
}

/** The node's forward rows (section 2), as these tests reach them. */
export interface IRowsApi {
	put(row: Record<string, unknown>): void;
	get(id: string): Record<string, unknown> | undefined;
}
/** B's `assetForwardRows` (section 2). */
export function rowsApiOf(w: IProfileForwardWorld): IRowsApi {
	const rows = (w.B.node as unknown as { assetForwardRows?: IRowsApi })
		.assetForwardRows;
	if (!rows || typeof rows.put !== 'function') missing('assetForwardRows');
	return rows;
}

// ---------------------------------------------------------------------------
// #2187 Step 5b1 (contract section 13 with v1.1): C pays through B toward a
// stand-in outgoing plain final lane G from B to a payee D. Opt-in: the
// lane is installed only with `outLane`, and nothing above changes for a
// world without it.
// ---------------------------------------------------------------------------

/** D's identity key, the payee behind G. */
export const PAYEE_KEY = Buffer.alloc(32, 0xd4);
/** D's node id. */
export const PAYEE = getPublicKey(PAYEE_KEY).toString('hex');
/** The session key of C's onions. */
export const C_SESSION = Buffer.alloc(32, 0x5c);
/** D's failure code by default: temporary_node_failure (NODE, no data). */
export const PAYEE_FAILURE = 0x2000 | 2;

/** One add B made over G, as G recorded it. */
export interface IOutLaneAdd {
	/** The id G gave it, or -1 for a refused add. */
	id: bigint;
	amountMsat: bigint;
	paymentHash: Buffer;
	cltvExpiry: number;
	onion: Buffer;
	options?: Record<string, unknown>;
	/** What G answered: "ok", or the refusal's text. */
	answer: string;
}
/** The stand-in outgoing plain final channel G from B to D. */
export interface IOutLane {
	id: Buffer;
	/** B's local alias of G, in B's forwarding map from its restore. */
	alias: Buffer;
	/** G's next local id at B. */
	next: bigint;
	/** Every add B made over G, answered or refused. */
	adds: IOutLaneAdd[];
	/** The offered HTLCs G lists, by id. */
	offered: Map<bigint, IOutLaneAdd>;
	/** The listing row's state at B (NORMAL unless a test moves it). */
	state: ChannelState;
	/** Opt-in: "G add <id>" pushed here at each add G takes. */
	trace?: string[];
	/** D's shared secret of each of C's onions, by payment hash hex (cAdd). */
	secrets: Map<string, Buffer>;
	/**
	 * #2187 Before Step 6, the ends PR: the preimage of each of D's fulfils,
	 * by payment hash hex, as G's ledger history keeps it (`fulfil` records
	 * it before its emit); B's manager reads it for G.
	 */
	ledger: Map<string, Buffer>;
	/** While true, B's history read of G throws. */
	ledgerThrows: boolean;
	/** D fulfils `id`: B's manager records the preimage, then emits htlc:fulfilled. */
	fulfil(id: bigint, preimage: Buffer): void;
	/** D fails `id` under D's key (default PAYEE_FAILURE): the offer removed, then htlc:failed. */
	fail(id: bigint, code?: number): void;
	/** The next add over G is refused with `error`. */
	refuse(error: string): void;
	/** G forgets `id`, as if its add never staged: the offer goes and the next id is `id` again (S5). */
	forget(id: bigint): void;
}
/** C's add to B (`cAdd`). */
export interface ICAdd {
	/** The next hop the onion names at B. */
	scid: Buffer;
	preimage: Buffer;
	/** Default 7 units of ASSET. */
	allocations?: { assetId: string; units: bigint }[];
	hostRecord?: Buffer;
	/** What the onion asks B to forward (default 5,000 msat). */
	amountMsat?: bigint;
	/** The carrier of C's HTLC (default 1,000,000 msat). */
	carrierMsat?: bigint;
	/** C's HTLC's expiry (default the outgoing one plus 40). */
	cltv?: number;
	/** The outgoing expiry (default the tip plus 144). */
	outgoingCltv?: number;
}
/** What C's add was. */
export interface ICAdded {
	/** C's id of the HTLC. */
	id: bigint;
	hash: Buffer;
	/** C's admission answered ok. */
	ok: boolean;
	cltv: number;
	outgoingCltv: number;
}
/** One failure C read. */
export interface ICFailure {
	id: bigint;
	origin?: number;
	code?: number;
	data?: Buffer;
	malformed?: number;
}

function newOutLane(): IOutLane {
	return {
		id: Buffer.alloc(32, 0xd1),
		alias: Buffer.alloc(8, 0x2d),
		next: 0n,
		adds: [],
		offered: new Map(),
		state: ChannelState.NORMAL,
		secrets: new Map(),
		ledger: new Map(),
		ledgerThrows: false,
		fulfil: (): void => missing('outLane (profileForwardWorld outLane)'),
		fail: (): void => missing('outLane (profileForwardWorld outLane)'),
		refuse: (): void => missing('outLane (profileForwardWorld outLane)'),
		forget: (): void => missing('outLane (profileForwardWorld outLane)')
	};
}

/**
 * Step 1's seams for an outgoing plain final channel G at B
 * (final-forward-world.ts's lanes): its update status, alias, listing row
 * and peer, its offers, and B's adds over it, refusing what a final add
 * refuses. D's fulfils and fails reach B's node through B's manager.
 */
function installOutLane(node: LightningNode, lane: IOutLane): void {
	const cm = node.getChannelManager() as unknown as Record<
		string,
		(...a: never[]) => unknown
	> & {
		emit(...a: unknown[]): boolean;
		recordPreimage(h: Buffer, p: Buffer): void;
	};
	const orig = {
		info: cm.finalOpeningInfo.bind(cm) as (id?: Buffer) => IChannelInfo[],
		status: cm.finalUpdateStatus.bind(cm) as (id: string) => unknown,
		aliases: cm.finalAliases.bind(cm) as (
			id?: Buffer
		) => { channelId: Buffer; local?: Buffer; peer?: Buffer }[],
		peer: cm.getPeerForChannel.bind(cm) as (id: Buffer) => string | undefined,
		add: cm.addHtlc.bind(cm) as (...a: unknown[]) => ChannelResult,
		offered: cm.finalOfferedHtlc.bind(cm) as (
			id: string,
			htlcId: bigint,
			hash: Buffer
		) => unknown,
		undelivered: cm.finalFulfilUndelivered.bind(cm) as (
			id: string,
			htlcId: bigint
		) => boolean,
		// The manager's own history read, when the build has one.
		ledger:
			typeof cm.finalLedgerPreimage === 'function'
				? (cm.finalLedgerPreimage.bind(cm) as (
						id: string,
						hash: Buffer
				  ) => Buffer | undefined)
				: undefined
	};
	const isG = (id: Buffer | string): boolean =>
		typeof id === 'string'
			? id === lane.id.toString('hex')
			: Buffer.isBuffer(id) && id.equals(lane.id);
	let refusal: string | undefined;
	const row = (): { channelId: Buffer; local: Buffer } => ({
		channelId: Buffer.from(lane.id),
		local: Buffer.from(lane.alias)
	});
	const stubs: Record<string, unknown> = {
		finalOpeningInfo: (id?: Buffer): IChannelInfo[] =>
			id && isG(id)
				? [
						{
							channelId: Buffer.from(lane.id),
							channelType: Buffer.from('0100000000000000000000', 'hex'),
							peerPubkey: PAYEE,
							state: lane.state,
							localBalanceMsat: 50_000_000n,
							remoteBalanceMsat: 50_000_000n,
							fundingSatoshis: 100_000n,
							shortChannelId: lane.alias.toString('hex'),
							htlcUsable: lane.state === ChannelState.NORMAL,
							spendableOutboundMsat: 40_000_000n,
							isPrivate: true,
							htlcCount: lane.offered.size
						} as unknown as IChannelInfo
				  ]
				: id
				? orig.info(id)
				: orig.info(),
		finalAliases: (
			id?: Buffer
		): { channelId: Buffer; local?: Buffer; peer?: Buffer }[] =>
			id ? (isG(id) ? [row()] : orig.aliases(id)) : [...orig.aliases(), row()],
		finalUpdateStatus: (id: string): unknown =>
			isG(id)
				? {
						nextLocalHtlcId: lane.next,
						nextPeerHtlcId: 0n,
						localHeight: 1n,
						remoteHeight: 1n,
						localBalanceMsat: 50_000_000n,
						remoteBalanceMsat: 50_000_000n,
						spendableOutboundMsat: 40_000_000n,
						pending: null,
						needsPeerCommitment: false,
						htlcs: [...lane.offered.values()].map((h) => ({
							id: h.id,
							offeredBy: 'local',
							amountMsat: h.amountMsat,
							paymentHash: h.paymentHash,
							cltvExpiry: h.cltvExpiry,
							onionPacket: h.onion
						}))
				  }
				: orig.status(id),
		getPeerForChannel: (id: Buffer): string | undefined =>
			isG(id) ? PAYEE : orig.peer(id),
		finalOfferedHtlc: (id: string, htlcId: bigint, hash: Buffer): unknown => {
			if (!isG(id)) return orig.offered(id, htlcId, hash);
			const h = lane.offered.get(htlcId);
			return h && h.paymentHash.equals(hash)
				? {
						amountMsat: h.amountMsat,
						cltvExpiry: h.cltvExpiry,
						onChain: false,
						terminal: false
				  }
				: null;
		},
		finalFulfilUndelivered: (id: string, htlcId: bigint): boolean =>
			isG(id) ? false : orig.undelivered(id, htlcId),
		finalLedgerPreimage: (id: string, hash: Buffer): Buffer | undefined => {
			if (!isG(id)) return orig.ledger?.(id, hash);
			if (lane.ledgerThrows) throw new Error('outLane: ledger unreadable');
			return lane.ledger.get(hash.toString('hex'));
		},
		addHtlc: (
			id: Buffer,
			amountMsat: bigint,
			paymentHash: Buffer,
			cltvExpiry: number,
			onion: Buffer,
			...rest: unknown[]
		): ChannelResult => {
			if (!isG(id))
				return orig.add(
					id,
					amountMsat,
					paymentHash,
					cltvExpiry,
					onion,
					...rest
				);
			const options = rest[2] as Record<string, unknown> | undefined;
			const add: IOutLaneAdd = {
				id: -1n,
				amountMsat,
				paymentHash: Buffer.from(paymentHash),
				cltvExpiry,
				onion: Buffer.from(onion),
				...(options && { options: { ...options } }),
				answer: 'ok'
			};
			lane.adds.push(add);
			const refused = (error: string): ChannelResult => {
				add.answer = error;
				return { ok: false, actions: [], error, admissionRejected: true };
			};
			if (
				options?.customRecords ||
				options?.forwardOf ||
				options?.forwardTerms ||
				(options?.expectedHtlcId !== undefined &&
					options.expectedHtlcId !== lane.next)
			)
				return refused('Final HTLC parameters cannot be admitted');
			if (refusal !== undefined) {
				const error = refusal;
				refusal = undefined;
				return refused(error);
			}
			add.id = lane.next++;
			lane.offered.set(add.id, add);
			lane.trace?.push(`G add ${add.id}`);
			return { ok: true, actions: [] };
		}
	};
	Object.assign(cm, stubs);
	lane.fulfil = (id: bigint, preimage: Buffer): void => {
		lane.ledger.set(sha256(preimage).toString('hex'), preimage);
		lane.offered.delete(id);
		cm.recordPreimage(sha256(preimage), preimage);
		cm.emit('htlc:fulfilled', Buffer.from(lane.id), id, preimage, true);
	};
	lane.fail = (id: bigint, code = PAYEE_FAILURE): void => {
		const h = lane.offered.get(id);
		if (!h) throw new Error('outLane: no such offer to fail');
		// D's failure under D's shared secret of C's onion (cAdd keeps it).
		const secret = lane.secrets.get(h.paymentHash.toString('hex'));
		if (!secret) throw new Error('outLane: no onion of C for this hash');
		lane.offered.delete(id);
		cm.emit(
			'htlc:failed',
			Buffer.from(lane.id),
			id,
			createFailureMessage(secret, code),
			undefined
		);
	};
	lane.refuse = (error: string): void => {
		refusal = error;
	};
	lane.forget = (id: bigint): void => {
		lane.offered.delete(id);
		lane.next = id;
	};
}

/** C's manager's ends of its adds, read under C's session key toward B and D. */
function listenC(
	node: LightningNode,
	pairOf: () => IConversionPair,
	side: 0 | 1,
	into: { cFulfilled: string[]; cFailed: string[]; cFailures: ICFailure[] }
): void {
	const m = node.getChannelManager() as unknown as {
		on(e: string, f: (...a: never[]) => void): void;
	};
	m.on(
		'htlc:fulfilled',
		(_id: Buffer, htlcId: bigint, preimage: Buffer): void => {
			into.cFulfilled.push(`${htlcId} ${hex8(preimage)}`);
		}
	);
	m.on(
		'htlc:failed',
		(_id: Buffer, htlcId: bigint, reason: Buffer, malformed?: number): void => {
			if (malformed !== undefined) {
				into.cFailures.push({ id: htlcId, malformed });
				into.cFailed.push(`${htlcId} malformed ${malformed}`);
				return;
			}
			const p = pairOf();
			const read = decryptFailureMessage(
				computeSharedSecrets(C_SESSION, [
					Buffer.from(p.nodeIds[(1 - side) as 0 | 1], 'hex'),
					getPublicKey(PAYEE_KEY)
				]).sharedSecrets,
				reason
			);
			into.cFailures.push({
				id: htlcId,
				origin: read?.originIndex,
				code: read?.failure.failureCode,
				data: read?.failure.failureData
			});
			into.cFailed.push(
				`${htlcId} origin ${String(read?.originIndex)} code ${String(
					read?.failure.failureCode
				)}`
			);
		}
	);
}

/**
 * C's add to B over the profile (contract section 13): C's manager admits
 * it at C's next id with its allocations and record, its onion naming
 * `scid` at B, then D. D's shared secret is kept for `outLane.fail`.
 */
function cAddOf(w: IProfileForwardWorld, o: ICAdd): ICAdded {
	const tip = w.tip();
	const amountMsat = o.amountMsat ?? 5_000n;
	const outgoingCltv = o.outgoingCltv ?? tip + 144;
	const cltv = o.cltv ?? outgoingCltv + 40;
	const hash = sha256(o.preimage);
	const keys = [
		Buffer.from(w.p.nodeIds[w.B.side], 'hex'),
		getPublicKey(PAYEE_KEY)
	];
	const onion = encodeOnionPacket(
		constructOnionPacket(
			C_SESSION,
			[
				{
					pubkey: keys[0],
					payload: {
						amountToForwardMsat: amountMsat,
						outgoingCltvValue: outgoingCltv,
						shortChannelId: o.scid
					}
				},
				{
					pubkey: keys[1],
					payload: {
						amountToForwardMsat: amountMsat,
						outgoingCltvValue: outgoingCltv,
						paymentSecret: Buffer.alloc(32, 7),
						totalMsat: amountMsat
					}
				}
			],
			hash
		)
	);
	w.outLane.secrets.set(
		hash.toString('hex'),
		computeSharedSecrets(C_SESSION, keys).sharedSecrets[1]
	);
	const id = nextIdOf(w.C.store, w.p.id);
	const result = (
		w.C.manager.addHtlc.bind(w.C.manager) as unknown as (
			...a: unknown[]
		) => ChannelResult
	)(
		w.p.channelId,
		o.carrierMsat ?? 1_000_000n,
		hash,
		cltv,
		onion,
		undefined,
		undefined,
		{
			expectedHtlcId: id,
			allocations: o.allocations ?? [{ assetId: ASSET, units: 7n }],
			...(o.hostRecord && { hostRecord: o.hostRecord })
		}
	);
	return { id, hash, ok: result.ok === true, cltv, outgoingCltv };
}

/** B's row of C's HTLC `id`, decoded, or undefined. */
export function cRowOf(
	w: IProfileForwardWorld,
	id: bigint
): IStoredRow['row'] | undefined {
	return w.rows().find((r) => r.key === `asset_forward:row:${w.p.id}:${id}`)
		?.row;
}

/**
 * B's writes and admissions in order (sections 3 and 4): "row <changes>"
 * for each `asset_forward:row:` put, its changed fields against what the
 * store held ("+ask", "+in", "+taken", "+in.valueMsat", "+in.decision",
 * "+in.resolution", "+in.outEnded", "+in.ended", "+ends.incoming",
 * "-ends.outgoing", ...), "row delete", "commit <types>" for each recovery
 * commit B's node makes (committed or not), "outbox <change>" for each
 * outbox record of the profile channel, and "G add <id>". Opt-in. With a
 * second channel of the profile (#2187 Step 5b2), its outbox records are
 * "outbox2 <change>".
 */
export function orderOf(w: IProfileForwardWorld): string[] {
	const into: string[] = [];
	const store = w.B.store as unknown as Record<
		string,
		(...a: unknown[]) => unknown
	>;
	const read = (key: string): Record<string, unknown> | undefined => {
		const hit = w.B.store.loadMetadataByPrefix(key).find((r) => r.key === key);
		return hit && (JSON.parse(hit.value) as Record<string, unknown>);
	};
	const fields = (
		r: Record<string, unknown> | undefined
	): Map<string, string> => {
		const out = new Map<string, string>();
		for (const k of ['ask', 'taken', 'out'])
			if (r?.[k] !== undefined) out.set(k, JSON.stringify(r[k]));
		for (const k of ['in', 'ends'])
			for (const [k2, v2] of Object.entries(
				(r?.[k] as Record<string, unknown> | undefined) ?? {}
			))
				out.set(`${k}.${k2}`, JSON.stringify(v2));
		return out;
	};
	const save = store.saveMetadata.bind(w.B.store);
	store.saveMetadata = (
		key: unknown,
		value: unknown,
		...a: unknown[]
	): unknown => {
		const k = String(key);
		if (!k.startsWith('asset_forward:row:')) return save(key, value, ...a);
		const before = fields(read(k));
		const out = save(key, value, ...a);
		const after = fields(JSON.parse(String(value)) as Record<string, unknown>);
		const changes: string[] = [];
		for (const [f, v] of after)
			if (!before.has(f)) changes.push('+' + f);
			else if (before.get(f) !== v) changes.push('~' + f);
		for (const f of before.keys()) if (!after.has(f)) changes.push('-' + f);
		into.push(`row ${changes.sort().join(' ')}`.trim());
		return out;
	};
	const del = store.deleteMetadata.bind(w.B.store);
	store.deleteMetadata = (key: unknown, ...a: unknown[]): unknown => {
		const out = del(key, ...a);
		if (String(key).startsWith('asset_forward:row:')) into.push('row delete');
		return out;
	};
	const append = store.appendAssetSpliceEvent.bind(w.B.store);
	const second = (w as { second?: { id: string } }).second?.id;
	store.appendAssetSpliceEvent = (id: unknown, ...a: unknown[]): unknown => {
		const record = a[1] as { kind?: string } | undefined;
		if (
			(id !== w.p.id && (second === undefined || id !== second)) ||
			record?.kind !== 'asset-update-outbox'
		)
			return append(id, ...a);
		const before = pendingOf(w.B.store, String(id));
		const out = append(id, ...a);
		const added = pendingOf(w.B.store, String(id)).filter(
			(c) => !before.includes(c)
		);
		const tag = id === w.p.id ? 'outbox' : 'outbox2';
		into.push(`${tag} ${added.join(' ')}`.trim());
		return out;
	};
	const recovery = (
		w.B.node as unknown as {
			recovery: {
				commit: (input: { mutations: { type: string }[] }) => unknown;
			};
		}
	).recovery;
	const commit = recovery.commit.bind(recovery);
	recovery.commit = (input): unknown => {
		into.push(`commit ${input.mutations.map((m) => m.type).join(',')}`);
		return commit(input);
	};
	w.outLane.trace = into;
	return into;
}

/**
 * #2187 Step 7, 7c (v1.1 NIT-3), opt-in: `f` is called with each change
 * B's outbox takes on the profile channel ("fail 3", "fulfill 2", "add 4"),
 * right after its `asset-update-outbox` append, before that change's
 * round can end. Returns the call that puts the store back.
 */
export function onOutboxChange(
	w: IProfileForwardWorld,
	f: (change: string) => void
): () => void {
	const store = w.B.store as unknown as Record<string, unknown>;
	const has = Object.prototype.hasOwnProperty.call(
		store,
		'appendAssetSpliceEvent'
	);
	const before = store.appendAssetSpliceEvent;
	const append = (before as (...a: unknown[]) => unknown).bind(w.B.store);
	store.appendAssetSpliceEvent = (id: unknown, ...a: unknown[]): unknown => {
		const record = a[1] as { kind?: string } | undefined;
		if (id !== w.p.id || record?.kind !== 'asset-update-outbox')
			return append(id, ...a);
		const pending = pendingOf(w.B.store, w.p.id);
		const out = append(id, ...a);
		for (const c of pendingOf(w.B.store, w.p.id))
			if (!pending.includes(c)) f(c);
		return out;
	};
	return (): void => {
		if (has) store.appendAssetSpliceEvent = before;
		else delete store.appendAssetSpliceEvent;
	};
}

/**
 * A stop of B at the profile channel (v1.1 MUST-2): while `dead`, every
 * recovery commit of B's node is refused, every write of an
 * `asset_forward:` key throws "stop", and B's manager's fulfillHtlc and
 * failHtlc on the profile channel throw "stop" (the outbox's admission is a
 * journal append, which the commits do not cover). `at` sets the flag:
 * `fulfil` at the profile fulfillHtlc itself, `commit` when a commit's
 * types answer true (that commit refused), `row` right after a row write
 * that answers true. `lift` puts the store back before a crash.
 */
export function stopProfileB(
	w: IProfileForwardWorld,
	at: {
		fulfil?: boolean;
		commit?: (types: string[]) => boolean;
		row?: (row: Record<string, unknown>) => boolean;
	} = {}
): { dead: { value: boolean }; lift(): void } {
	const dead = { value: false };
	const recovery = (
		w.B.node as unknown as {
			recovery: {
				commit: (input: { mutations: { type: string }[] }) => unknown;
			};
		}
	).recovery;
	const commit = recovery.commit.bind(recovery);
	recovery.commit = (input): unknown => {
		if (!dead.value && at.commit?.(input.mutations.map((m) => m.type)))
			dead.value = true;
		if (dead.value)
			return { committed: false, error: new Error('stop'), released: [] };
		return commit(input);
	};
	const store = w.B.store as unknown as Record<string, unknown>;
	const kept = ['saveMetadata', 'deleteMetadata'].map(
		(name): [string, boolean, unknown] => [
			name,
			Object.prototype.hasOwnProperty.call(store, name),
			store[name]
		]
	);
	for (const [name, , before] of kept) {
		const call = (before as (...a: unknown[]) => unknown).bind(w.B.store);
		store[name] = (key: string, ...a: unknown[]): unknown => {
			if (dead.value && key.startsWith('asset_forward:'))
				throw new Error('stop');
			const out = call(key, ...a);
			if (
				name === 'saveMetadata' &&
				key.startsWith('asset_forward:row:') &&
				at.row?.(JSON.parse(String(a[0])) as Record<string, unknown>)
			)
				dead.value = true;
			return out;
		};
	}
	const m = w.B.manager as unknown as Record<
		string,
		(id: Buffer, ...a: unknown[]) => unknown
	>;
	for (const name of ['fulfillHtlc', 'failHtlc']) {
		const call = m[name].bind(w.B.manager);
		m[name] = (id: Buffer, ...a: unknown[]): unknown => {
			if (Buffer.isBuffer(id) && id.equals(w.p.channelId)) {
				if (name === 'fulfillHtlc' && at.fulfil) dead.value = true;
				if (dead.value) throw new Error('stop');
			}
			return call(id, ...a);
		};
	}
	return {
		dead,
		lift(): void {
			for (const [name, has, before] of kept)
				if (has) store[name] = before;
				else delete store[name];
		}
	};
}

/** B's manager refuses its next `n` fulfils or fails on the profile channel (S3, S4, T1). */
export function refuseProfileB(
	w: IProfileForwardWorld,
	what: 'fulfillHtlc' | 'failHtlc',
	n = 1
): { refused: number } {
	const count = { refused: 0 };
	const m = w.B.manager as unknown as Record<
		string,
		(id: Buffer, ...a: unknown[]) => unknown
	>;
	const call = m[what].bind(w.B.manager);
	m[what] = (id: Buffer, ...a: unknown[]): unknown => {
		if (Buffer.isBuffer(id) && id.equals(w.p.channelId) && count.refused < n) {
			count.refused++;
			return { ok: false, actions: [], error: 'refused by the test' };
		}
		return call(id, ...a);
	};
	return count;
}
