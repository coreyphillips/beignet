/**
 * #2187 Step 3b1: helpers for the outbox of routed asset payments on the
 * private splice profile and its never-offered close (contract section 15
 * with v1.1).
 *
 * The members the step adds are reached through narrow casts that fail at
 * run time with "not implemented: <name>", so these tests load and fail
 * cleanly on a build without them. Texts are literals in the tests.
 *
 * `outboxWorld` is 3a's `paymentsWorld` with an outbox port on each side:
 * the port records each side's deliveries, can throw once, and answers the
 * tip, the HTLC bound and the profile predicate the test sets.
 */
import type { AssetSpliceUpdateTransport } from '../../../src/lightning/channel/asset-splice-update-transport';
import type { AssetUpdateChange } from '../../../src/lightning/channel/asset-splice-update-provider';
import type { ChannelManager } from '../../../src/lightning/channel/channel-manager';
import type { ChannelResult } from '../../../src/lightning/channel/types';
import type { SqliteStorage } from '../../../src/lightning/storage/sqlite-storage';
import { Transaction } from 'bitcoinjs-lib';
import {
	ASSET,
	hashOf,
	onionOf,
	paymentsWorld,
	type IPaymentsWorld,
	type IPaymentsWorldOptions
} from './asset-payments-round';

/** Fail cleanly where the build lacks a member of the step. */
function missing(name: string): never {
	throw new Error('not implemented: ' + name);
}

// ---------------------------------------------------------------------------
// The step's new members, reached by name
// ---------------------------------------------------------------------------

/** An admission's answer (section 2). */
export interface IAdmission {
	ok: boolean;
	error?: string;
}
type Admit = (
	id: string,
	change: unknown,
	expectedHtlcId?: bigint
) => IAdmission;
/** `AssetSpliceUpdateTransport.admit` (section 2). */
export function admitOf(t: AssetSpliceUpdateTransport): Admit {
	const fn = (t as unknown as { admit?: Admit }).admit;
	if (typeof fn !== 'function') missing('AssetSpliceUpdateTransport.admit');
	return fn.bind(t);
}

/** `AssetSpliceUpdateTransport.deliver`, the start pass (v1.1 SHOULD-1). */
export function deliverOf(t: AssetSpliceUpdateTransport): (id: string) => void {
	const fn = (t as unknown as { deliver?: (id: string) => void }).deliver;
	if (typeof fn !== 'function') missing('AssetSpliceUpdateTransport.deliver');
	return fn.bind(t);
}

/** `ChannelManager.deliverAssetSpliceUpdates` (v1.1 SHOULD-1). */
export function deliverAllOf(m: ChannelManager): () => void {
	const fn = (m as unknown as { deliverAssetSpliceUpdates?: () => void })
		.deliverAssetSpliceUpdates;
	if (typeof fn !== 'function')
		missing('ChannelManager.deliverAssetSpliceUpdates');
	return fn.bind(m);
}

/** What the outbox reader gives (section 1), as these tests read it. */
export interface IOutboxView {
	entries: { seq: number; change: AssetUpdateChange }[];
	closes: {
		serial: number;
		ids: string[];
		cause: string;
		height: string;
	}[];
	acks: { closed: number; index: number }[];
	resolutions: { seq: number; change: AssetUpdateChange }[];
	adds: { seq: number; change: AssetUpdateChange }[];
	nextLocalHtlcId: bigint;
	undelivered: { serial: number; index: number; htlcId: bigint }[];
	outbox: number;
}
/** `assetUpdateOutbox` in the new internal storage module (section 1). */
export function outboxOf(store: SqliteStorage, id: string): IOutboxView {
	let fn: ((s: SqliteStorage, i: string) => IOutboxView) | undefined;
	try {
		// eslint-disable-next-line @typescript-eslint/no-require-imports
		fn =
			require('../../../src/lightning/storage/asset-update-outbox').assetUpdateOutbox;
	} catch {
		fn = undefined;
	}
	return (fn ?? missing('assetUpdateOutbox'))(store, id);
}

/** A change as a short text: "add 3", "fulfill 2", "fail 1", "malformed 0". */
export function changeText(c: AssetUpdateChange): string {
	if (c.kind === 'add') return 'add ' + c.htlc.id;
	if (c.kind === 'fee') return 'fee ' + c.feeratePerKw;
	return c.kind + ' ' + c.id;
}
/** The pending changes: resolutions in journal order, then adds by id. */
export const pendingOf = (store: SqliteStorage, id: string): string[] => {
	const o = outboxOf(store, id);
	return [...o.resolutions, ...o.adds].map((e): string => changeText(e.change));
};
/** The never-offered closes, as written. */
export const closesOf = (
	store: SqliteStorage,
	id: string
): { serial: number; ids: string[]; cause: string; height: string }[] =>
	outboxOf(store, id).closes.map((c) => ({
		serial: c.serial,
		ids: c.ids,
		cause: c.cause,
		height: c.height
	}));
/** The acks of never-offered deliveries. */
export const acksOf = (
	store: SqliteStorage,
	id: string
): { closed: number; index: number }[] =>
	outboxOf(store, id).acks.map((a) => ({ closed: a.closed, index: a.index }));
/** The next local HTLC id: the committed next id plus the pending adds. */
export const nextIdOf = (store: SqliteStorage, id: string): bigint =>
	outboxOf(store, id).nextLocalHtlcId;

/**
 * Request the channel's exit on one store, from the opening's own funding
 * or, when that is not selectable, the other live member's.
 */
export function requestExit(store: SqliteStorage, id: string): void {
	const o = store.loadFinalOpening(id)!;
	try {
		store.requestFinalOpeningExit(
			id,
			Transaction.fromHex(o.fundingTxHex).getHash(),
			o.fundingOutputIndex
		);
	} catch {
		const info = store.loadAssetSpliceFundingInfo(id);
		const other = info.pending[0] ?? info.active;
		store.requestFinalOpeningExit(
			id,
			Buffer.from(other!.candidate.fundingTxid, 'hex').reverse(),
			other!.candidate.outputIndex
		);
	}
}

// ---------------------------------------------------------------------------
// The transports' world
// ---------------------------------------------------------------------------

/** One delivery the port took. */
export interface IDelivered {
	kind: string;
	htlcId: bigint;
}
export interface IOutboxWorldOptions extends IPaymentsWorldOptions {
	/** The port's maxHtlcs on both sides (default 20, the world's limit). */
	maxHtlcs?: number;
}
export interface IOutboxWorld extends IPaymentsWorld {
	/** The deliveries each side's port took, in order. */
	deliveries: IDelivered[][];
	/** The port's tip per side; undefined follows the side's height. */
	tips: (number | undefined)[];
	/** The manager's profile predicate per side (default true). */
	enabled: boolean[];
	/** Side i sees no channel while true. */
	away: boolean[];
	/** A conversion holds side i while true. */
	holds: boolean[];
	maxHtlcs: number[];
	/** Side i's port throws "consumer down" at its next `count` deliveries. */
	throwNext(i: number, count?: number): void;
	/** Called inside side i's port with each delivery, before it returns. */
	onDeliver: (((d: IDelivered) => void) | undefined)[];
	admit(i: number, change: AssetUpdateChange, expected?: bigint): IAdmission;
	/** Side i's start pass. */
	deliver(i: number): void;
	/** Side i's pending changes (section 1): resolutions, then adds by id. */
	queued(i: number): string[];
	closes(i: number): ReturnType<typeof closesOf>;
	acks(i: number): ReturnType<typeof acksOf>;
	nextId(i: number): bigint;
	/** Journal records of kind `asset-update-outbox` on side i. */
	outboxRecords(i: number): number;
}

export async function outboxWorld(
	options: IOutboxWorldOptions = {}
): Promise<IOutboxWorld> {
	const heights = options.heights ?? [600900, 600900];
	const deliveries: IDelivered[][] = [[], []];
	const tips: (number | undefined)[] = [undefined, undefined];
	const enabled = [true, true];
	const away = [false, false];
	const holds = [false, false];
	const maxHtlcs = [options.maxHtlcs ?? 20, options.maxHtlcs ?? 20];
	const throws = [0, 0];
	const onDeliver: (((d: IDelivered) => void) | undefined)[] = [
		undefined,
		undefined
	];
	const w = await paymentsWorld({
		...options,
		heights,
		away,
		held: (i): boolean => holds[i],
		port: (i) => ({
			enabled: (): boolean => enabled[i],
			tip: (): number => tips[i] ?? heights[i] ?? 600900,
			maxHtlcs: (): number => maxHtlcs[i],
			deliver: (_id: string, d: IDelivered): void => {
				if (throws[i] > 0) {
					throws[i]--;
					throw new Error('consumer down');
				}
				deliveries[i].push({ kind: d.kind, htlcId: d.htlcId });
				onDeliver[i]?.(d);
			}
		})
	});
	const ow: IOutboxWorld = Object.assign(w, {
		deliveries,
		tips,
		enabled,
		away,
		holds,
		maxHtlcs,
		onDeliver,
		throwNext(i: number, count = 1): void {
			throws[i] = count;
		},
		admit(i: number, change: AssetUpdateChange, expected?: bigint): IAdmission {
			return admitOf(w.sides[i])(w.id, change, expected);
		},
		deliver(i: number): void {
			deliverOf(w.sides[i])(w.id);
		},
		queued: (i: number): string[] => pendingOf(w.store(i), w.id),
		closes: (i: number): ReturnType<typeof closesOf> =>
			closesOf(w.store(i), w.id),
		acks: (i: number): ReturnType<typeof acksOf> => acksOf(w.store(i), w.id),
		nextId: (i: number): bigint => nextIdOf(w.store(i), w.id),
		outboxRecords: (i: number): number =>
			w.journal(i).filter((r) => r.kind === 'asset-update-outbox').length
	});
	return ow;
}

// ---------------------------------------------------------------------------
// Managers
// ---------------------------------------------------------------------------

export interface IProfileAddOptions {
	amountMsat?: bigint;
	cltvExpiry: number;
	allocations?: { assetId: string; units: bigint }[];
	hostRecord?: Buffer;
	onion?: Buffer;
	blindingPoint?: Buffer;
	skimmedFeeMsat?: bigint;
	/** More fields of addHtlc's options. */
	extra?: Record<string, unknown>;
}
/**
 * `addHtlc` with allocations, a 1,366-byte onion and `expectedHtlcId`
 * (section 11's options), payment `n`.
 */
export function profileAdd(
	m: ChannelManager,
	channelId: Buffer,
	expectedHtlcId: bigint | undefined,
	n: number,
	o: IProfileAddOptions
): ChannelResult {
	const add = m.addHtlc.bind(m) as unknown as (
		...args: unknown[]
	) => ChannelResult;
	return add(
		channelId,
		o.amountMsat ?? 1_000_000n,
		hashOf(n),
		o.cltvExpiry,
		o.onion ?? onionOf(n),
		o.blindingPoint,
		o.skimmedFeeMsat,
		{
			...(expectedHtlcId !== undefined && { expectedHtlcId }),
			allocations: o.allocations ?? [{ assetId: ASSET, units: 3n }],
			...(o.hostRecord && { hostRecord: o.hostRecord }),
			...o.extra
		}
	);
}

/** Each 'htlc:never-offered' a manager emits, as "<channel>/<id>". */
export function neverOffered(
	m: ChannelManager,
	into: string[],
	throwing?: () => boolean
): void {
	(
		m as unknown as {
			on(e: string, f: (id: Buffer, htlcId: bigint) => void): void;
		}
	).on('htlc:never-offered', (id: Buffer, htlcId: bigint): void => {
		if (throwing?.()) throw new Error('listener down');
		into.push(id.toString('hex').slice(0, 8) + '/' + htlcId);
	});
}
