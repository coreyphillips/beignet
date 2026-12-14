/**
 * #2187 Step 3a: helpers for the version 2 round of routed asset payments
 * on the private splice profile (contract section 11).
 *
 * The members the step adds are reached through narrow casts that fail at
 * run time with "not implemented: <name>", so these tests load and fail
 * cleanly on a build without them. Texts are literals in the tests.
 *
 * `paymentsWorld` is the contract probes' world: two update transports over
 * a funded asset pair of `setupFundedAssetUpdatePair`, side 0 the opener,
 * with a chain height, a payments flag, a conversion refusal and a frame
 * filter per side.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { AssetSpliceUpdateTransport } from '../../../src/lightning/channel/asset-splice-update-transport';
import * as transportModule from '../../../src/lightning/channel/asset-splice-update-transport';
import type {
	AssetUpdateChange,
	IAssetSpliceUpdateHost,
	IAssetUpdateRound
} from '../../../src/lightning/channel/asset-splice-update-provider';
import * as intentModule from '../../../src/lightning/channel/asset-splice-update-intent';
import * as historyModule from '../../../src/lightning/storage/asset-update-history';
import * as switchModule from '../../../src/lightning/channel/auxiliary-switch';
import * as batchModule from '../../../src/lightning/channel/asset-splice-update-batch';
import * as fieldRules from '../../../src/lightning/message/field-rules';
import { Feature, FeatureFlags } from '../../../src/lightning/features/flags';
import { sha256 } from '../../../src/lightning/crypto/provider';
import {
	BEIGNET_CUSTOM_MESSAGE_TYPE,
	BeignetCustomSubtype,
	decodeCustomMessage,
	encodeCustomMessage
} from '../../../src/lightning/message/custom';
import type { SqliteStorage } from '../../../src/lightning/storage/sqlite-storage';
import {
	assetUpdateTestHost,
	setupFundedAssetUpdatePair
} from './asset-splice-update';

/** Fail cleanly where the build lacks a member of the step. */
function missing(name: string): never {
	throw new Error('not implemented: ' + name);
}

// ---------------------------------------------------------------------------
// The step's new members, reached by name
// ---------------------------------------------------------------------------

/** The build switch, `assetSplicePayments` (section 1). */
export function paymentsSwitch(): { enabled: boolean } {
	const s = (switchModule as unknown as Record<string, unknown>)
		.assetSplicePayments as { enabled: boolean } | undefined;
	return s ?? missing('assetSplicePayments');
}

/** Run `fn` with the switch on, restoring it after. */
export async function withPaymentsSwitch<T>(
	fn: () => Promise<T> | T
): Promise<T> {
	const s = paymentsSwitch();
	const before = s.enabled;
	s.enabled = true;
	try {
		return await fn();
	} finally {
		s.enabled = before;
	}
}

/**
 * Run `fn` with the switch off, restoring it after (#2187 Step 6d, 4.3):
 * a guard that pins the earlier behavior turns the switch off itself.
 */
export async function withPaymentsSwitchOff<T>(
	fn: () => Promise<T> | T
): Promise<T> {
	const s = paymentsSwitch();
	const before = s.enabled;
	s.enabled = false;
	try {
		return await fn();
	} finally {
		s.enabled = before;
	}
}

/** `Feature.OPTION_ASSET_SPLICE_PAYMENTS` (section 1). */
export function paymentsFeature(): number {
	const bit = (Feature as unknown as Record<string, number | undefined>)
		.OPTION_ASSET_SPLICE_PAYMENTS;
	return bit ?? missing('Feature.OPTION_ASSET_SPLICE_PAYMENTS');
}

/** `completeAssetSplicePaymentsHost` (section 1). */
export function completePaymentsHost(host: unknown): boolean {
	const fn = (transportModule as unknown as Record<string, unknown>)
		.completeAssetSplicePaymentsHost as ((h: unknown) => boolean) | undefined;
	return (fn ?? missing('completeAssetSplicePaymentsHost'))(host);
}

/** `assetSplicePaymentsNegotiated` in the new internal features module (section 1). */
export function paymentsNegotiated(
	local: FeatureFlags,
	remote: FeatureFlags | undefined
): boolean {
	let fn: ((l: FeatureFlags, r?: FeatureFlags) => boolean) | undefined;
	try {
		// eslint-disable-next-line @typescript-eslint/no-require-imports
		fn =
			require('../../../src/lightning/features/asset-splice-payments').assetSplicePaymentsNegotiated;
	} catch {
		fn = undefined;
	}
	return (fn ?? missing('assetSplicePaymentsNegotiated'))(local, remote);
}

type Version = 1 | 2;
/** `readAssetUpdateIntent` (3.2). */
export function readIntent(
	id: string,
	initiator: boolean,
	bytes: Buffer
): { version: Version; changes: AssetUpdateChange[] } {
	const fn = (intentModule as unknown as Record<string, unknown>)
		.readAssetUpdateIntent as
		| ((
				i: string,
				o: boolean,
				b: Buffer
		  ) => { version: Version; changes: AssetUpdateChange[] })
		| undefined;
	return (fn ?? missing('readAssetUpdateIntent'))(id, initiator, bytes);
}

/** `encodeAssetUpdateIntent` with its version (3.2). */
export function encodeIntent(
	id: string,
	initiator: boolean,
	changes: readonly unknown[],
	version: Version
): Buffer {
	const encode = intentModule.encodeAssetUpdateIntent as unknown as (
		i: string,
		o: boolean,
		c: readonly unknown[],
		v: Version
	) => Buffer;
	return encode(id, initiator, changes, version);
}

/** `decodeAssetUpdateIntent` (3.2). */
export function decodeIntent(
	id: string,
	initiator: boolean,
	bytes: Buffer
): AssetUpdateChange[] {
	return intentModule.decodeAssetUpdateIntent(id, initiator, bytes);
}

export interface IMalformed {
	kind: 'malformed';
	offeredBy: 'local' | 'peer';
	id: bigint;
	sha256OfOnion: Buffer;
	failureCode: number;
}
/** A malformed fail change (3.1), typed loosely for a build without it. */
export function malformed(
	offeredBy: 'local' | 'peer',
	id: bigint,
	sha256OfOnion: Buffer,
	failureCode: number
): AssetUpdateChange {
	return {
		kind: 'malformed',
		offeredBy,
		id,
		sha256OfOnion,
		failureCode
	} as unknown as AssetUpdateChange;
}

/** `malformedAsAssetUpdateFail` (3.2). */
export function malformedAsFail(change: AssetUpdateChange): AssetUpdateChange {
	const fn = (intentModule as unknown as Record<string, unknown>)
		.malformedAsAssetUpdateFail as
		| ((c: AssetUpdateChange) => AssetUpdateChange)
		| undefined;
	return (fn ?? missing('malformedAsAssetUpdateFail'))(change);
}

/** `assetUpdateMalformedOf` (3.2). */
export function malformedOf(
	reason: Buffer
): { sha256OfOnion: Buffer; failureCode: number } | undefined {
	const fn = (intentModule as unknown as Record<string, unknown>)
		.assetUpdateMalformedOf as
		| ((
				r: Buffer
		  ) => { sha256OfOnion: Buffer; failureCode: number } | undefined)
		| undefined;
	return (fn ?? missing('assetUpdateMalformedOf'))(reason);
}

export interface IRemembered {
	entry: {
		kind: string;
		height: string;
		attempt: string;
		origin: boolean;
		bytes: string;
	};
	version: Version;
	changes: AssetUpdateChange[];
}
/** `rememberedAssetUpdate` (3.6). */
export function rememberedOf(
	store: SqliteStorage,
	id: string,
	height: bigint
): IRemembered | undefined {
	const fn = (historyModule as unknown as Record<string, unknown>)
		.rememberedAssetUpdate as
		| ((s: SqliteStorage, i: string, h: bigint) => IRemembered | undefined)
		| undefined;
	return (fn ?? missing('rememberedAssetUpdate'))(store, id, height);
}

/** `AssetSpliceUpdateBatch.check` (section 2). */
export function batchCheck(batch: unknown, host: unknown): void {
	const fn = (batch as { check?: (h: unknown) => void }).check;
	if (typeof fn !== 'function') missing('AssetSpliceUpdateBatch.check');
	fn.call(batch, host);
}

/** The `AssetUpdateRefused` class (section 2). */
export function refusedClass(): new (...args: never[]) => Error {
	const c = (batchModule as unknown as Record<string, unknown>)
		.AssetUpdateRefused as (new (...args: never[]) => Error) | undefined;
	return c ?? missing('AssetUpdateRefused');
}

/** `declineReason` beside the BOLT 1 string rules (v1.1 SHOULD-3). */
export function declineReasonOf(bytes: Buffer): string {
	const fn = (fieldRules as unknown as Record<string, unknown>)
		.declineReason as ((b: Buffer) => string) | undefined;
	return (fn ?? missing('declineReason'))(bytes);
}

type PaymentRound = (id: string, changes: readonly unknown[]) => Promise<void>;
/** `AssetSpliceUpdateTransport.startPaymentRound` (4.1). */
export function paymentRoundOf(t: AssetSpliceUpdateTransport): PaymentRound {
	const fn = (t as unknown as { startPaymentRound?: PaymentRound })
		.startPaymentRound;
	if (typeof fn !== 'function') missing('startPaymentRound');
	return fn.bind(t);
}

/** `AssetSpliceUpdateTransport.block` (4.8). */
export function blockOf(t: AssetSpliceUpdateTransport): () => void {
	const fn = (t as unknown as { block?: () => void }).block;
	if (typeof fn !== 'function') missing('AssetSpliceUpdateTransport.block');
	return fn.bind(t);
}

/** `AssetSpliceUpdateTransport.roundStuck` (5.5). */
export function roundStuckOf(
	t: AssetSpliceUpdateTransport,
	id: string
): bigint | undefined {
	const fn = (
		t as unknown as { roundStuck?: (i: string) => bigint | undefined }
	).roundStuck;
	if (typeof fn !== 'function') missing('roundStuck');
	return fn.call(t, id);
}

/** The transport's `Params` for a channel, as the manager's callback answers them. */
export function paramsOf(
	t: AssetSpliceUpdateTransport,
	id: string
):
	| { peer: string; originalInitiator: boolean; payments?: boolean }
	| undefined {
	return (
		t as unknown as {
			channel: (
				i: string
			) =>
				| { peer: string; originalInitiator: boolean; payments?: boolean }
				| undefined;
		}
	).channel(id);
}

// ---------------------------------------------------------------------------
// Hosts and changes
// ---------------------------------------------------------------------------

export interface ICheckCall {
	side: number;
	stateNumber: bigint;
	digest: string;
	changes: readonly AssetUpdateChange[];
	/** Whether this side's store held any record of the round's height when it was called. */
	recordedBefore: boolean;
}
export interface IPaymentsHostOptions {
	/** A refusal text, or a function giving one (undefined passes). */
	refuse?: string | (() => string | undefined);
	/** What checkAssetUpdate returns instead (a thenable, for instance). */
	answer?: () => unknown;
	/** Throw this value as is. */
	throwValue?: () => unknown;
	/** Expected members for the update signer (default 2, the funded pair's). */
	expectedMembers?: number;
	/** Every check call, shared by both sides' hosts. */
	calls?: ICheckCall[];
	/** The store of this side, for the record spy. */
	store?: () => SqliteStorage;
	/** The channel id, for the record spy. */
	id?: () => string;
	/** No `assetSplicePaymentsVersion` (the member alone). */
	withoutVersion?: boolean;
}
export type PaymentsHost = IAssetSpliceUpdateHost & {
	assetSplicePaymentsVersion?: 1;
	checkAssetUpdate?(round: IAssetUpdateRound): unknown;
	/** #2187 Step 6d (section 5): required for bit 465. */
	retireHtlcPayout?(): undefined;
};
/**
 * `assetUpdateTestHost(i)` with the payments version and a
 * `checkAssetUpdate` that logs its rounds and can refuse.
 */
export function paymentsHost(
	i: number,
	options: IPaymentsHostOptions = {}
): PaymentsHost {
	return {
		...assetUpdateTestHost(i, [], options.expectedMembers ?? 2),
		...(!options.withoutVersion && { assetSplicePaymentsVersion: 1 as const }),
		// #2187 Step 6d (section 5): required for bit 465.
		retireHtlcPayout: (): undefined => undefined,
		checkAssetUpdate(round: IAssetUpdateRound): unknown {
			const store = options.store?.();
			const id = options.id?.();
			options.calls?.push({
				side: i,
				stateNumber: round.stateNumber,
				digest: round.digest.toString('hex'),
				changes: round.changes,
				recordedBefore:
					!!store &&
					!!id &&
					store
						.readAssetSpliceJournal<{ kind: string; height?: string }>(id)
						.records.some(
							(r) =>
								r.kind === 'asset-update-peer' &&
								r.height === String(round.stateNumber)
						)
			});
			if (options.throwValue) throw options.throwValue();
			const refusal =
				typeof options.refuse === 'function'
					? options.refuse()
					: options.refuse;
			if (refusal !== undefined) throw new Error(refusal);
			return options.answer?.();
		}
	};
}

export const ASSET = '4c'.repeat(32);
/** A deterministic 1,366-byte onion. */
export const onionOf = (n: number): Buffer =>
	Buffer.from(Array.from({ length: 1366 }, (_, k) => (n * 31 + k) & 0xff));
/** A deterministic host record of `size` bytes. */
export const recordOf = (n: number, size = 32): Buffer =>
	Buffer.alloc(size, 0x70 + (n % 16));
export const preimageOf = (n: number): Buffer => Buffer.alloc(32, n);
export const hashOf = (n: number): Buffer => sha256(preimageOf(n));

export interface IAddOptions {
	offeredBy?: 'local' | 'peer';
	amountMsat?: bigint;
	cltvExpiry?: number;
	allocations?: { assetId: string; units: bigint }[];
	/** The host record; undefined for none (an empty record on the wire). */
	record?: Buffer;
	/** No onion: a version 1 add. */
	v1?: boolean;
}
/** An add with a 1,366-byte onion (a version 2 add), HTLC id `id`, payment `n`. */
export function v2Add(
	id: bigint,
	n: number,
	record?: Buffer,
	options: IAddOptions = {}
): AssetUpdateChange {
	return {
		kind: 'add',
		htlc: {
			id,
			offeredBy: options.offeredBy ?? 'local',
			paymentHash: hashOf(n),
			amountMsat: options.amountMsat ?? 5_000_000n,
			cltvExpiry: options.cltvExpiry ?? 601_000,
			allocations: options.allocations ?? [{ assetId: ASSET, units: 3n }]
		},
		...(!options.v1 && { onion: onionOf(n) }),
		...(!options.v1 && record !== undefined && { hostRecord: record })
	} as AssetUpdateChange;
}
/** A version 1 add (no onion, no record). */
export const v1Add = (
	id: bigint,
	n: number,
	options: IAddOptions = {}
): AssetUpdateChange => v2Add(id, n, undefined, { ...options, v1: true });
export const fulfil = (id: bigint, n: number): AssetUpdateChange => ({
	kind: 'fulfill',
	offeredBy: 'peer',
	id,
	preimage: preimageOf(n)
});
export const fail = (
	id: bigint,
	reason = Buffer.alloc(292, 7)
): AssetUpdateChange => ({
	kind: 'fail',
	offeredBy: 'peer',
	id,
	reason
});
export const fee = (feeratePerKw: number): AssetUpdateChange => ({
	kind: 'fee',
	feeratePerKw
});

// ---------------------------------------------------------------------------
// Frames
// ---------------------------------------------------------------------------

/** Envelope phase bytes (message/asset-open.ts order). */
export const PHASE = {
	layout: 0,
	authorization: 1,
	final: 2,
	exit: 3,
	layout_ack: 4,
	layout_refused: 9
} as const;

/**
 * A `layout_refused` subtype 100 payload built by hand (5.1): channel id,
 * height, then the envelope frame with phase byte 9, the attempt as its
 * digest, total the reason's length and offset 0.
 */
export function refusalPayload(
	id: string,
	height: bigint,
	attempt: Buffer,
	reason: Buffer
): Buffer {
	const h = Buffer.alloc(8);
	h.writeBigUInt64BE(height);
	const frame = Buffer.alloc(74 + reason.length);
	frame[0] = 1;
	frame[1] = PHASE.layout_refused;
	attempt.copy(frame, 2);
	attempt.copy(frame, 34);
	frame.writeUInt32BE(reason.length, 66);
	frame.writeUInt32BE(0, 70);
	reason.copy(frame, 74);
	return Buffer.concat([Buffer.from(id, 'hex'), h, frame]);
}

/** The attempt id of an intent at a height (asset-update-peer/v1). */
export function attemptOf(id: string, height: bigint, intent: Buffer): Buffer {
	const h = Buffer.alloc(8);
	h.writeBigUInt64BE(height);
	return sha256(
		Buffer.concat([
			Buffer.from('asset-update-peer/v1\0'),
			Buffer.from(id, 'hex'),
			h,
			intent
		])
	);
}

export interface IUpdateFrame {
	from: number;
	type: number;
	wire: Buffer;
	/** The envelope phase byte of a subtype 100 frame. */
	phase?: number;
	/** The subtype 100 payload (channel id, height and frame). */
	payload?: Buffer;
}

/** Every complete layout among `frames`, by attempt, assembled from its chunks. */
export function layoutsOf(frames: readonly IUpdateFrame[]): Buffer[] {
	const byAttempt = new Map<string, Buffer[]>();
	for (const f of frames) {
		if (f.phase !== PHASE.layout || !f.payload) continue;
		const frame = f.payload.subarray(40);
		const key = frame.subarray(2, 34).toString('hex') + ':' + f.from;
		const offset = frame.readUInt32BE(70);
		const parts = byAttempt.get(key) ?? [];
		if (offset === 0 && parts.length) {
			byAttempt.set(key + ':' + byAttempt.size, parts.splice(0));
		}
		parts.push(frame.subarray(74));
		byAttempt.set(key, parts);
	}
	return [...byAttempt.values()].map((p) => Buffer.concat(p));
}

// ---------------------------------------------------------------------------
// The world
// ---------------------------------------------------------------------------

export interface IPaymentsWorldOptions {
	generation?: 5 | 6;
	heights?: (number | undefined)[];
	payments?: boolean[];
	/** Each side's host (default `assetUpdateTestHost(i)`). */
	hosts?: (i: number) => PaymentsHost;
	/**
	 * #2187 Step 3b1: each side's outbox port, passed as the transport's
	 * trailing parameter. Opt-in: absent, the transports are built as before.
	 */
	port?: (i: number) => unknown;
	/** #2187 Step 3b1: whether a conversion holds side i (default never). Opt-in. */
	held?: (i: number) => boolean;
	/**
	 * #2187 Step 3b1: side i's manager sees no channel (its peer away, or an
	 * exit) while `away[i]` is true. Opt-in; the test may change the array.
	 */
	away?: boolean[];
}

/** The funded pair of `setupFundedAssetUpdatePair`. */
type FundedPair = Awaited<ReturnType<typeof setupFundedAssetUpdatePair>>['f'];
export interface IPaymentsWorld {
	f: FundedPair;
	dir: string;
	id: string;
	sides: AssetSpliceUpdateTransport[];
	hosts: PaymentsHost[];
	errors: string[][];
	pending: IUpdateFrame[];
	sent: IUpdateFrame[];
	heights: (number | undefined)[];
	payments: boolean[];
	refusals: (string | undefined)[];
	drop: ((m: IUpdateFrame) => boolean)[];
	drain(): Promise<void>;
	peerOf(i: number): string;
	store(i: number): SqliteStorage;
	journal(i: number): IJournalRecord[];
	stages(i: number, h: number | bigint): string[];
	records(i: number, kind: string, h?: number | bigint): IJournalRecord[];
	head(i: number): ReturnType<SqliteStorage['assetSpliceUpdateHead']>;
	headText(i: number): string;
	guard(i: number): string;
	append(i: number, e: object): void;
	start(i: number, changes: readonly AssetUpdateChange[]): Promise<string>;
	pay(i: number, changes: readonly unknown[]): Promise<string>;
	block(i: number): void;
	stuck(i: number): bigint | undefined;
	remembered(i: number, h: number | bigint): IRemembered | undefined;
	dropPhases(i: number, ...phases: number[]): void;
	dropNext(
		i: number,
		match: (m: IUpdateFrame) => boolean,
		count?: number
	): void;
	deliverAll(): void;
	reconnect(): Promise<void>;
	restart(i: number): void;
	inject(from: number, payload: Buffer): void;
	handOff(target: string): Promise<void>;
	close(): void;
}
export type PaymentsWorld = IPaymentsWorld;

/** A record of the channel's asset journal, as the tests read it. */
export interface IJournalRecord {
	kind: string;
	height?: string;
	stage?: string;
	attempt?: string;
	reason?: string;
	origin?: boolean;
	bytes?: string;
}

/** Catch a promise's outcome as text. */
export const outcome = (p: Promise<unknown>): Promise<string> =>
	p.then(
		() => 'resolved',
		(e) => 'rejected: ' + (e instanceof Error ? e.message : String(e))
	);

export async function paymentsWorld(
	options: IPaymentsWorldOptions = {}
): Promise<IPaymentsWorld> {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asset-payments-'));
	const { f } = await setupFundedAssetUpdatePair(dir, options.generation ?? 5);
	const id: string = f.id;
	const errors: string[][] = [[], []];
	const pending: IUpdateFrame[] = [];
	const sent: IUpdateFrame[] = [];
	const heights = options.heights ?? [600900, 600900];
	const payments = options.payments ?? [false, false];
	const refusals: (string | undefined)[] = [undefined, undefined];
	/** Frames of side i for which drop[i] answers true are lost. */
	const drop: ((m: IUpdateFrame) => boolean)[] = [
		(): boolean => false,
		(): boolean => false
	];
	const hosts = [0, 1].map(
		(i): PaymentsHost => options.hosts?.(i) ?? assetUpdateTestHost(i)
	);
	const peerOf = (i: number): string => f.devices[1 - i].party.binding.nodeId;
	// The port is a trailing parameter of the transport's constructor that
	// an earlier build does not have (#2187 Step 3b1).
	const Transport = AssetSpliceUpdateTransport as unknown as new (
		...args: unknown[]
	) => AssetSpliceUpdateTransport;
	const build = (i: number): AssetSpliceUpdateTransport =>
		new Transport(
			{ storage: f.devices[i].store, root: f.devices[i].party.root },
			hosts[i],
			() =>
				options.away?.[i]
					? undefined
					: ({
							peer: peerOf(i),
							originalInitiator: i === 0,
							payments: payments[i]
					  } as never),
			() => heights[i],
			(_p: string, type: number, wire: Buffer) => {
				const m: IUpdateFrame = { from: i, type, wire };
				if (type === BEIGNET_CUSTOM_MESSAGE_TYPE) {
					m.payload = decodeCustomMessage(wire).payload;
					m.phase = m.payload[41];
				}
				sent.push(m);
				if (!drop[i](m)) pending.push(m);
			},
			async () => undefined,
			(_id: string, e: string) => errors[i].push(e),
			() => false,
			(): boolean => options.held?.(i) ?? false,
			() => refusals[i],
			...(options.port ? [options.port(i)] : [])
		);
	const sides = [build(0), build(1)];
	const idle = (): boolean =>
		!pending.length &&
		!sides.some(
			(s) => (s as unknown as { queues: Map<string, unknown> }).queues.size
		);
	const drain = async (): Promise<void> => {
		for (let k = 0; k < 2000; k++) {
			const p = pending.shift();
			if (p) {
				const side = sides[1 - p.from],
					peer = peerOf(1 - p.from);
				if (p.type === BEIGNET_CUSTOM_MESSAGE_TYPE)
					side.custom(peer, p.payload!);
				else side.handle(peer, p.type, p.wire);
			}
			await new Promise<void>((r) => setImmediate(r));
			if (idle()) return;
		}
	};
	const store = (i: number): SqliteStorage => f.devices[i].store;
	/** The stores were handed off and stay on disk. */
	let kept = false;
	const journal = (i: number): IJournalRecord[] =>
		store(i).readAssetSpliceJournal<{
			kind: string;
			height?: string;
			stage?: string;
			attempt?: string;
			reason?: string;
			origin?: boolean;
			bytes?: string;
		}>(id).records;
	const w: IPaymentsWorld = {
		f,
		dir,
		id,
		sides,
		hosts,
		errors,
		pending,
		sent,
		heights,
		payments,
		refusals,
		drop,
		drain,
		peerOf,
		store,
		journal,
		stages: (i: number, h: number | bigint): string[] =>
			journal(i)
				.filter(
					(r) => r.kind === 'asset-update-stage' && r.height === String(h)
				)
				.map((r) => r.stage!),
		records: (i: number, kind: string, h?: number | bigint): IJournalRecord[] =>
			journal(i).filter(
				(r) => r.kind === kind && (h === undefined || r.height === String(h))
			),
		head: (i: number): ReturnType<SqliteStorage['assetSpliceUpdateHead']> =>
			store(i).assetSpliceUpdateHead(id),
		headText: (i: number): string => {
			const h = store(i).assetSpliceUpdateHead(id);
			return `next=${h.nextNumber} inProgress=${!!h.inProgress}`;
		},
		guard: (i: number): string => {
			try {
				store(i).assertAssetSpliceCanStart(id);
				return 'splice allowed';
			} catch (e) {
				return 'refused: ' + (e as Error).message;
			}
		},
		append: (i: number, e: object): void => {
			store(i).appendAssetSpliceEvent(
				id,
				store(i).readAssetSpliceJournal(id),
				e
			);
		},
		start: (
			i: number,
			changes: readonly AssetUpdateChange[]
		): Promise<string> => outcome(sides[i].start(id, changes)),
		pay: (i: number, changes: readonly unknown[]): Promise<string> =>
			outcome(
				Promise.resolve().then(() => paymentRoundOf(sides[i])(id, changes))
			),
		block: (i: number): void => blockOf(sides[i])(),
		stuck: (i: number): bigint | undefined => roundStuckOf(sides[i], id),
		remembered: (i: number, h: number | bigint): IRemembered | undefined =>
			rememberedOf(store(i), id, BigInt(h)),
		/** Drop side i's frames whose phase is one of `phases` (all its frames when none). */
		dropPhases(i: number, ...phases: number[]): void {
			drop[i] = (m): boolean =>
				!phases.length || (m.phase !== undefined && phases.includes(m.phase));
		},
		/** Drop only the next `count` of side i's frames that match. */
		dropNext(i: number, match: (m: IUpdateFrame) => boolean, count = 1): void {
			let left = count;
			drop[i] = (m): boolean => {
				if (left > 0 && match(m)) {
					left--;
					return true;
				}
				return false;
			};
		},
		deliverAll(): void {
			drop[0] = drop[1] = (): boolean => false;
		},
		/** Both sides see a disconnect, then a reestablish: resume on both. */
		async reconnect(): Promise<void> {
			await drain();
			pending.length = 0;
			for (const i of [0, 1]) sides[i].disconnected(peerOf(i));
			for (const i of [0, 1]) sides[i].resume(peerOf(i), id);
			await drain();
		},
		/** Side i restarts: a new transport over its store and host; the peer sees a disconnect. */
		restart(i: number): void {
			sides[i].disconnected(peerOf(i));
			sides[1 - i].disconnected(peerOf(1 - i));
			sides[i] = build(i);
		},
		/** A subtype 100 frame from side `from` to the other side, built by hand. */
		inject(from: number, payload: Buffer): void {
			sides[1 - from].custom(peerOf(1 - from), payload);
		},
		/**
		 * G2 (section 11): hand both stores, closed and in place, to an
		 * earlier build. An original wallet opens only from its own file
		 * (its location and inode bind the signer), so the stores stay where
		 * they are and `target`'s world.json names each wallet's path,
		 * mnemonic and binding. The world is done after this; `close` keeps
		 * the stores.
		 */
		async handOff(target: string): Promise<void> {
			await drain();
			pending.length = 0;
			for (const i of [0, 1]) sides[i].disconnected(peerOf(i));
			for (const d of f.devices) d.store.close();
			kept = true;
			fs.mkdirSync(target, { recursive: true });
			fs.writeFileSync(
				path.join(target, 'world.json'),
				JSON.stringify(
					{
						id,
						devices: f.devices.map((d) => ({
							file: d.file,
							mnemonic: d.mnemonic,
							binding: {
								...d.party.binding,
								encryptionKey: Buffer.from(
									d.party.binding.encryptionKey
								).toString('hex')
							}
						}))
					},
					null,
					1
				)
			);
		},
		close(): void {
			for (const d of f.devices) {
				try {
					d.store.close();
				} catch {
					// already closed
				}
			}
			if (!kept && !process.env.ASSET_PAYMENTS_KEEP)
				fs.rmSync(dir, { recursive: true, force: true });
		}
	};
	return w;
}

/** A plain init carrying the payments pair's optional bit, for negotiation tests. */
export function initWith465(base?: FeatureFlags): FeatureFlags {
	const flags = base
		? FeatureFlags.fromBuffer(base.toBuffer())
		: FeatureFlags.empty();
	flags.setBit(465);
	return flags;
}

/** The subtype 100 custom message of a payload. */
export const updateMessage = (payload: Buffer): Buffer =>
	encodeCustomMessage(BeignetCustomSubtype.ASSET_UPDATE, payload);
