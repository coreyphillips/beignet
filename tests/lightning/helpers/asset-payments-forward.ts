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
import { decryptFailureMessage } from '../../../src/lightning/onion/failures';
import type { Scratch } from './channel-type-pairs';
import type { IConversionPair } from './conversion-managers';
import { ASSET } from './asset-payments-round';
import { nextIdOf } from './asset-payments-outbox';
import {
	internals,
	profileNodePair,
	type IComeBackOptions,
	type ILogged,
	type IPairSide,
	type IProfileNodePair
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
	let B: 0 | 1 = 0;
	// The pair, once built: read lazily, never inside its construction.
	const world = (): IProfileNodePair => pair;
	const terms = (
		r: Record<string, unknown>,
		x: Record<string, unknown> = {}
	): unknown => {
		const w = world();
		return {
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
			if (!opener) return;
			B = side;
			installLane(node, lane, (): IConversionPair => world().p, side);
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
		close: (): void => world().close()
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
							totalMsat: amountMsat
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
 * add over the profile channel does. `lift` puts the store back before a
 * crash.
 */
export function stopB(
	w: IProfileForwardWorld,
	at: 'link' | 'add'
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
			if (Buffer.isBuffer(id) && id.equals(w.p.channelId)) {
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
