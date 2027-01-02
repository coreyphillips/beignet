import {
	assetUpdateMalformedOf,
	changesOf,
	copied
} from '../channel/asset-splice-update-intent';
import type { AssetUpdateChange } from '../channel/asset-splice-update-provider';
import type {
	IAssetUpdateDelivery,
	IAssetUpdateOutcome
} from '../channel/asset-splice-update-outbox';
import { HtlcDirection } from '../channel/types';
import { sha256 } from '../crypto/provider';
import {
	acknowledgedAndAbove,
	assetSpliceUpdateHead,
	assetUpdateHistory,
	type IAssetUpdateHistory,
	type IAssetUpdateIntentStage,
	type IAssetUpdateSavedHtlc
} from './asset-update-history';
import type { SqliteStorage } from './sqlite-storage';

/** Why a never-offered close ended its adds (#2187 Step 3b, section 1). */
export type AssetUpdateCloseCause =
	| 'exit'
	| 'expiry'
	| 'ledger'
	| 'refused'
	| 'dropped'
	| 'host';
/**
 * One admitted change of this side (#2187 Step 3b, section 1): a one-change
 * version 2 intent, hex, in the store's orientation.
 */
export interface IAssetUpdateOutboxRecord {
	kind: 'asset-update-outbox';
	bytes: string;
}
/**
 * A never-offered close (#2187 Step 3b, sections 1 and 5): the lowest closed
 * add and every later pending add, ascending, at the head's next height.
 */
export interface IAssetUpdateClosedRecord {
	kind: 'asset-update-closed';
	serial: number;
	ids: string[];
	cause: AssetUpdateCloseCause;
	height: string;
}
/** The ack of one never-offered delivery (#2187 Step 3b, section 1). */
export interface IAssetUpdateDeliveredRecord {
	kind: 'asset-update-delivered';
	closed: number;
	index: number;
}
/**
 * The start of a delivery stream (#2187 Step 3b, sections 1 and 8 with
 * v1.1 MUST-7 and NIT-6): rounds below its height are never delivered on
 * it. With `stream` the host's, which starts only with a host that takes
 * outcomes.
 */
export interface IAssetUpdateDeliveryStartRecord {
	kind: 'asset-update-delivery-start';
	height: string;
	stream?: 'outcomes';
}
/**
 * The ack of the delivery of a round's change at `index` (#2187 Step 3b,
 * section 8): to the payment layer, or with `stream` to the host.
 */
export interface IAssetUpdateRoundDeliveredRecord {
	kind: 'asset-update-delivered';
	height: string;
	index: number;
	stream?: 'outcomes';
}
/**
 * An HTLC of the private splice profile that ended on the chain (#2187
 * Step 6b, section 6), once per `offeredBy/htlcId`: a closed channel
 * reuses no id. Told to the host as a round's outcome is.
 */
export interface IAssetUpdateChainEndRecord {
	kind: 'asset-update-chain-end';
	offeredBy: 'local' | 'peer';
	htlcId: string;
	paymentHash: string;
	outcome: 'fulfilled' | 'failed';
	allocations: { assetId: string; units: string }[];
	preimageRevealed?: true;
}
/** The ack of a chain end: told, or owed none (#2187 Step 6b, section 6). */
export interface IAssetUpdateChainToldRecord {
	kind: 'asset-update-chain-told';
	offeredBy: 'local' | 'peer';
	htlcId: string;
}
export type AssetUpdateOutboxEvent =
	| IAssetUpdateOutboxRecord
	| IAssetUpdateClosedRecord
	| IAssetUpdateDeliveredRecord
	| IAssetUpdateDeliveryStartRecord
	| IAssetUpdateRoundDeliveredRecord
	| IAssetUpdateChainEndRecord
	| IAssetUpdateChainToldRecord;
/** A change of the outbox, with its journal sequence. */
export interface IAssetUpdateOutboxEntry {
	seq: number;
	change: AssetUpdateChange;
}
/** A pending add of the outbox, with its journal sequence. */
export interface IAssetUpdateOutboxAdd {
	seq: number;
	change: Extract<AssetUpdateChange, { kind: 'add' }>;
}
/** This side's fulfils and fails of peer HTLCs, keyed peer/<id>. What it gives is the caller's own. */
export type IAssetUpdateOwnResolutions = Pick<
	ReadonlyMap<string, AssetUpdateChange>,
	'has' | 'get'
>;
/** A never-offered delivery not yet acked. */
export interface IAssetUpdateNeverOffered {
	serial: number;
	index: number;
	htlcId: bigint;
}
type JournalRecord = { kind: string } & Partial<
	Omit<IAssetUpdateClosedRecord, 'kind'> &
		Omit<IAssetUpdateDeliveredRecord, 'kind'> & {
			bytes: string;
			origin: boolean;
			stream: string;
		}
>;

/** The record with the intent of the round `height`. */
const intentAt = (
	{ intents }: IAssetUpdateHistory,
	height: bigint
): IAssetUpdateIntentStage | undefined =>
	intents.get(height + '/intent') ?? intents.get(height + '/intent-v2');

/**
 * The outbox of a channel of the private splice profile (#2187 Step 3b,
 * section 1), from one journal read and the head of the same store.
 *
 * A local add at id k is done once the acknowledged head's next local id
 * passes k; a resolution of the peer's HTLC k once k is below its next peer
 * id and its committed state holds no peer/k. Peer HTLCs leave only by this
 * side's resolution, and a closed add never commits (the bar), so nothing
 * is written for "done". Pending is not done, and for an add not named by a
 * close after it.
 */
export function assetUpdateOutbox(
	store: SqliteStorage,
	id: string
): {
	head: ReturnType<typeof assetSpliceUpdateHead>;
	/** Every outbox record, decoded, in journal order: shared, to be read alone. */
	entries: IAssetUpdateOutboxEntry[];
	closes: (IAssetUpdateClosedRecord & { seq: number })[];
	/** The acks of never-offered deliveries, in journal order. */
	acks: IAssetUpdateDeliveredRecord[];
	/** Pending resolutions, in journal order. */
	resolutions: IAssetUpdateOutboxEntry[];
	/** Pending adds, in id order: contiguous from the head's next local id. */
	adds: IAssetUpdateOutboxAdd[];
	ownResolutions: IAssetUpdateOwnResolutions;
	nextLocalHtlcId: bigint;
	undelivered: IAssetUpdateNeverOffered[];
	/** Pending changes. */
	outbox: number;
	/** The payment stream's start (#2187 Step 3b, section 8), if written. */
	start?: bigint;
	/** The host stream's start (v1.1 NIT-6), if written. */
	outcomeStart?: bigint;
	/** The acks of rounds' deliveries, in journal order. */
	delivered: IAssetUpdateRoundDeliveredRecord[];
	/**
	 * An `asset-update-peer` record of either origin at the head's next
	 * height, whatever follows it (#2187 Step 4a, section 1): a refused or
	 * dropped attempt there still counts as a round in progress.
	 */
	standing: boolean;
	/** The chain ends, in journal order, and the acked ones' keys (#2187 Step 6b, section 6). */
	chainEnds: IAssetUpdateChainEndRecord[];
	chainTold: Set<string>;
} {
	const opening = store.loadFinalOpening(id);
	if (!opening) throw new Error('Missing original asset update wallet');
	const head = assetSpliceUpdateHead(store, id);
	const records = store.readAssetSpliceJournal<JournalRecord>(id).records;
	const read = (record: JournalRecord): readonly AssetUpdateChange[] =>
		changesOf(id, opening.isInitiator, record as { bytes: string });
	const entries: IAssetUpdateOutboxEntry[] = [];
	const closes: (IAssetUpdateClosedRecord & { seq: number })[] = [];
	const acks: IAssetUpdateDeliveredRecord[] = [];
	const delivered: IAssetUpdateRoundDeliveredRecord[] = [];
	let start: bigint | undefined, outcomeStart: bigint | undefined;
	let standing = false;
	const chainEnds: IAssetUpdateChainEndRecord[] = [];
	const chainTold = new Set<string>();
	const next = String(head.nextNumber);
	const resolved = new Map<string, AssetUpdateChange>();
	// The first resolution of an HTLC is its own; admission refuses any other.
	const own = (change: AssetUpdateChange): void => {
		if (change.kind === 'add' || change.kind === 'fee') return;
		const key = 'peer/' + change.id;
		if (!resolved.has(key)) resolved.set(key, change);
	};
	for (const [i, r] of records.entries()) {
		if (r.kind === 'asset-update-peer' && r.height === next) standing = true;
		if (r.kind === 'asset-update-outbox') {
			const [change] = read(r);
			entries.push({ seq: i + 1, change });
			own(change);
		} else if (r.kind === 'asset-update-peer' && r.origin === true)
			for (const change of read(r)) own(change);
		else if (r.kind === 'asset-update-closed')
			closes.push({ ...(r as IAssetUpdateClosedRecord), seq: i + 1 });
		else if (r.kind === 'asset-update-delivered' && r.closed !== undefined)
			acks.push(r as IAssetUpdateDeliveredRecord);
		else if (r.kind === 'asset-update-delivered')
			delivered.push(r as unknown as IAssetUpdateRoundDeliveredRecord);
		// The first start of each stream holds; the pass writes one.
		else if (r.kind === 'asset-update-delivery-start' && r.stream)
			outcomeStart ??= BigInt(r.height!);
		else if (r.kind === 'asset-update-delivery-start')
			start ??= BigInt(r.height!);
		else if (r.kind === 'asset-update-chain-end')
			chainEnds.push(r as unknown as IAssetUpdateChainEndRecord);
		else if (r.kind === 'asset-update-chain-told') {
			const told = r as unknown as IAssetUpdateChainToldRecord;
			chainTold.add(told.offeredBy + '/' + told.htlcId);
		}
	}
	const acked = new Set(acks.map((a): string => a.closed + '/' + a.index));
	const committedPeer = new Set(
		(head.committed?.htlcs ?? [])
			.filter((h): boolean => h.offeredBy === 'peer')
			.map((h): string => h.id)
	);
	const resolutions: IAssetUpdateOutboxEntry[] = [];
	const adds: IAssetUpdateOutboxAdd[] = [];
	for (const e of entries) {
		const c = e.change;
		if (c.kind === 'add') {
			const k = c.htlc.id;
			if (
				head.nextLocalId <= k &&
				!closes.some((x): boolean => x.seq > e.seq && x.ids.includes(String(k)))
			)
				adds.push({ seq: e.seq, change: copied(c) });
		} else if (
			c.kind !== 'fee' &&
			!(c.id < head.nextPeerId && !committedPeer.has(String(c.id)))
		)
			resolutions.push(copied(e));
	}
	adds.sort((a, b): number =>
		a.change.htlc.id < b.change.htlc.id
			? -1
			: a.change.htlc.id > b.change.htlc.id
			? 1
			: 0
	);
	const undelivered: IAssetUpdateNeverOffered[] = [];
	for (const c of closes)
		for (const [index, htlcId] of c.ids.entries())
			if (!acked.has(c.serial + '/' + index))
				undelivered.push({ serial: c.serial, index, htlcId: BigInt(htlcId) });
	return {
		head,
		entries,
		closes,
		acks,
		resolutions,
		adds,
		ownResolutions: {
			has: (key): boolean => resolved.has(key),
			get: (key): AssetUpdateChange | undefined => copied(resolved.get(key))
		},
		nextLocalHtlcId: head.nextLocalId + BigInt(adds.length),
		undelivered,
		outbox: resolutions.length + adds.length,
		start,
		outcomeStart,
		delivered,
		standing,
		chainEnds,
		chainTold
	};
}

/**
 * One delivery a round owes the payment layer (#2187 Step 3b, section 8),
 * until its ack: an event, MUST 2's skip of an add this side resolved
 * before its delivery, or a peer's version 1 add to fail back.
 */
export type AssetUpdateRoundDelivery = { height: bigint; index: number } & (
	| { kind: 'deliver'; delivery: IAssetUpdateDelivery }
	| { kind: 'skip' }
	| { kind: 'fail-back'; htlcId: bigint }
);
/** One outcome a round owes the host (#2187 Step 3b, section 8), until its ack. */
export interface IAssetUpdateRoundOutcome {
	height: bigint;
	index: number;
	outcome: IAssetUpdateOutcome;
}

/** What a round's change owes the payment layer (section 8): only the peer's changes. */
function paymentOf(
	c: AssetUpdateChange,
	own: IAssetUpdateOwnResolutions
):
	| { kind: 'deliver'; delivery: IAssetUpdateDelivery }
	| { kind: 'skip' }
	| { kind: 'fail-back'; htlcId: bigint }
	| undefined {
	if (c.kind === 'add') {
		const h = c.htlc;
		if (h.offeredBy !== 'peer') return undefined;
		// MUST 2: this side resolved it, in its outbox or a remembered
		// intent, so the payment layer is never told of it.
		if (own.has('peer/' + h.id)) return { kind: 'skip' };
		// A version 1 add carries no onion: it never reaches a hook.
		if (!c.onion) return { kind: 'fail-back', htlcId: h.id };
		return {
			kind: 'deliver',
			delivery: {
				kind: 'forwarded',
				htlcId: h.id,
				amountMsat: h.amountMsat,
				paymentHash: h.paymentHash
			}
		};
	}
	if (c.kind === 'fee' || c.offeredBy !== 'local') return undefined;
	const deliver = (
		delivery: IAssetUpdateDelivery
	): { kind: 'deliver'; delivery: IAssetUpdateDelivery } => ({
		kind: 'deliver',
		delivery
	});
	if (c.kind === 'fulfill')
		return deliver({ kind: 'fulfilled', htlcId: c.id, preimage: c.preimage });
	if (c.kind === 'malformed')
		return deliver({
			kind: 'malformed',
			htlcId: c.id,
			sha256OfOnion: c.sha256OfOnion,
			failureCode: c.failureCode
		});
	// A version 1 fail may carry a malformed fail (34 bytes).
	const bad = assetUpdateMalformedOf(c.reason);
	return deliver(
		bad
			? { kind: 'malformed', htlcId: c.id, ...bad }
			: { kind: 'failed', htlcId: c.id, reason: c.reason }
	);
}

/** What a round's change owes the host (section 8): each removal, of either author, read from the state before it. */
function outcomeOf(
	c: AssetUpdateChange,
	prior: readonly IAssetUpdateSavedHtlc[]
): IAssetUpdateOutcome | undefined {
	if (c.kind === 'add' || c.kind === 'fee') return undefined;
	const htlc = prior.find(
		(x): boolean => x.offeredBy === c.offeredBy && x.id === String(c.id)
	);
	// The ledger resolves only an HTLC of the state before the round.
	if (!htlc) throw new Error('Inconsistent original asset update journal');
	return {
		htlcId: c.id,
		direction:
			c.offeredBy === 'local' ? HtlcDirection.OFFERED : HtlcDirection.RECEIVED,
		paymentHash: Buffer.from(htlc.paymentHash, 'hex'),
		auxiliaryAmount: htlc.allocations.reduce(
			(sum, a): bigint => sum + BigInt(a.units),
			0n
		),
		// The removed HTLC's units by issuance (#2187 Step 4a, section 5).
		allocations: htlc.allocations.map(
			(a): { assetId: string; units: bigint } => ({
				assetId: a.assetId,
				units: BigInt(a.units)
			})
		),
		outcome: c.kind === 'fulfill' ? 'fulfilled' : 'failed'
	};
}

/**
 * The two streams a channel of the private splice profile owes (#2187 Step
 * 3b, sections 1 and 8 with v1.1 SHOULD-7), not yet acked, in order: every
 * round of the current era at or above a stream's start with both
 * revocations on disk, its intent read from its own stage in the one
 * history read (the batch's canonical intent, byte for byte the remembered
 * record's). Nothing before a start is written.
 */
export function assetUpdateDeliveries(
	store: SqliteStorage,
	id: string,
	outbox: ReturnType<typeof assetUpdateOutbox> = assetUpdateOutbox(store, id),
	/** A history read the caller shares (#2187 Step 4a, section 1); read here when absent. */
	shared?: ReturnType<typeof assetUpdateHistory>
): {
	outbox: ReturnType<typeof assetUpdateOutbox>;
	start?: bigint;
	outcomeStart?: bigint;
	payments: AssetUpdateRoundDelivery[];
	outcomes: IAssetUpdateRoundOutcome[];
	/** #2187 Step 6b (section 6): each chain end with no ack, whatever the starts. */
	chainEnds: {
		offeredBy: 'local' | 'peer';
		htlcId: string;
		outcome: IAssetUpdateOutcome;
	}[];
} {
	const { start, outcomeStart } = outbox;
	const payments: AssetUpdateRoundDelivery[] = [];
	const outcomes: IAssetUpdateRoundOutcome[] = [];
	const chainEnds = outbox.chainEnds
		.filter((e): boolean => !outbox.chainTold.has(e.offeredBy + '/' + e.htlcId))
		.map(
			(
				e
			): {
				offeredBy: 'local' | 'peer';
				htlcId: string;
				outcome: IAssetUpdateOutcome;
			} => ({
				offeredBy: e.offeredBy,
				htlcId: e.htlcId,
				outcome: {
					htlcId: BigInt(e.htlcId),
					direction:
						e.offeredBy === 'local'
							? HtlcDirection.OFFERED
							: HtlcDirection.RECEIVED,
					paymentHash: Buffer.from(e.paymentHash, 'hex'),
					auxiliaryAmount: e.allocations.reduce(
						(sum, a): bigint => sum + BigInt(a.units),
						0n
					),
					allocations: e.allocations.map(
						(a): { assetId: string; units: bigint } => ({
							assetId: a.assetId,
							units: BigInt(a.units)
						})
					),
					outcome: e.outcome,
					...(e.preimageRevealed && { preimageRevealed: true as const })
				}
			})
		);
	if (start === undefined && outcomeStart === undefined)
		return { outbox, start, outcomeStart, payments, outcomes, chainEnds };
	const isInitiator = store.loadFinalOpening(id)!.isInitiator;
	const history = shared ?? assetUpdateHistory(store, id);
	const key = (a: { height: string | bigint; index: number }): string =>
		a.height + '/' + a.index;
	const paid = new Set(
		outbox.delivered.filter((a): boolean => !a.stream).map(key)
	);
	const told = new Set(
		outbox.delivered.filter((a): boolean => !!a.stream).map(key)
	);
	const floor = (history.seedHeight ?? 0n) + 1n;
	const heights = [...history.states.keys()]
		.filter((h): boolean => h >= floor)
		.sort((a, b): number => (a < b ? -1 : a > b ? 1 : 0));
	for (const height of heights) {
		const toPay = start !== undefined && height >= start;
		const toTell = outcomeStart !== undefined && height >= outcomeStart;
		const stage = (name: string): string | undefined =>
			history.stages.get(height + '/' + name);
		if ((!toPay && !toTell) || !stage('local-revoke') || !stage('peer-revoke'))
			continue;
		const intent = intentAt(history, height);
		if (!intent) throw new Error('Inconsistent original asset update journal');
		const changes = changesOf(id, isInitiator, intent);
		const prior = history.states.get(height - 1n)?.htlcs ?? [];
		for (const [index, c] of changes.entries()) {
			const at = { height, index };
			const owed =
				toPay && !paid.has(key(at)) && paymentOf(c, outbox.ownResolutions);
			if (owed) payments.push({ ...at, ...copied(owed) });
			const tell = toTell && !told.has(key(at)) && outcomeOf(c, prior);
			if (tell) outcomes.push({ ...at, outcome: tell });
		}
	}
	return { outbox, start, outcomeStart, payments, outcomes, chainEnds };
}

/**
 * #2187 Step 6b (section 6 with v1.1 SHOULD-5): write the chain end of an
 * HTLC of the acknowledged state or the one state above it, with its
 * allocations there. One a delivered round removed is in neither, so it
 * gets none. False when it is written already or not found.
 */
export function assetUpdateChainEnd(
	store: SqliteStorage,
	id: string,
	end: {
		offeredBy: 'local' | 'peer';
		htlcId: bigint;
		paymentHash: Buffer;
		outcome: 'fulfilled' | 'failed';
		preimageRevealed?: true;
	}
): boolean {
	const journal = store.readAssetSpliceJournal<JournalRecord>(id);
	const htlcId = String(end.htlcId);
	if (
		journal.records.some(
			(r): boolean =>
				r.kind === 'asset-update-chain-end' &&
				(r as unknown as IAssetUpdateChainEndRecord).offeredBy ===
					end.offeredBy &&
				(r as unknown as IAssetUpdateChainEndRecord).htlcId === htlcId
		)
	)
		return false;
	const { current, next } = acknowledgedAndAbove(assetUpdateHistory(store, id));
	const htlc = [...(current?.htlcs ?? []), ...(next?.htlcs ?? [])].find(
		(h): boolean =>
			h.offeredBy === end.offeredBy &&
			h.id === htlcId &&
			h.paymentHash === end.paymentHash.toString('hex')
	);
	if (!htlc) return false;
	const record: IAssetUpdateChainEndRecord = {
		kind: 'asset-update-chain-end',
		offeredBy: end.offeredBy,
		htlcId,
		paymentHash: htlc.paymentHash,
		outcome: end.outcome,
		allocations: htlc.allocations.map(
			(a): { assetId: string; units: string } => ({
				assetId: a.assetId,
				units: String(a.units)
			})
		),
		...(end.preimageRevealed && { preimageRevealed: true as const })
	};
	store.appendAssetSpliceEvent(id, journal, record);
	return true;
}

/**
 * Whether the peer's fulfil of this side's add `htlcId` is in an
 * irrevocable round at or above the start and not yet delivered (#2187
 * Step 3b, section 8): the twin of Step 1's finalFulfilUndelivered, so
 * nothing reads the add as failed meanwhile.
 */
export function assetUpdateFulfilUndelivered(
	store: SqliteStorage,
	id: string,
	htlcId: bigint
): boolean {
	return assetUpdateDeliveries(store, id).payments.some(
		(p): boolean =>
			p.kind === 'deliver' &&
			p.delivery.kind === 'fulfilled' &&
			p.delivery.htlcId === htlcId
	);
}

/**
 * How this side's add `htlcId` of a channel of the private splice profile
 * ended, as the node reads a forward's outgoing leg (#2187 Step 5a, section
 * 7 with v1.1 MUST-4 and SHOULD-1). The first that holds:
 * - 'offered': the acknowledged state lists it, or a pending add is at it;
 * - 'fulfil-undelivered': a peer's fulfil of it is owed the payment layer;
 * - 'fulfilled' (with its preimage) or 'failed': the round that removed it
 *   is in the history, at or below the acknowledged height;
 * - 'closed': a never-offered close names it after its last add;
 * - 'none': the outbox has no add of it (of this hash, when given).
 * An add whose end the journal does not show yet reads 'offered', so a
 * leg is never read failed or never offered on an absence.
 */
export interface IAssetUpdateOfferedEnd {
	end:
		| 'offered'
		| 'fulfil-undelivered'
		| 'fulfilled'
		| 'failed'
		| 'closed'
		| 'none';
	preimage?: Buffer;
}
export function assetUpdateOfferedEnd(
	store: SqliteStorage,
	id: string,
	htlcId: bigint,
	paymentHash?: Buffer
): IAssetUpdateOfferedEnd {
	const outbox = assetUpdateOutbox(store, id);
	const history = assetUpdateHistory(store, id);
	const hashHex = paymentHash?.toString('hex');
	const ofHash = (hex: string): boolean =>
		hashHex === undefined || hex === hashHex;
	// SHOULD-1: an id is reused only after a close, so each answer is of
	// the add of this hash.
	if (
		(outbox.head.committed?.htlcs ?? []).some(
			(h): boolean =>
				h.offeredBy === 'local' &&
				BigInt(h.id) === htlcId &&
				ofHash(h.paymentHash)
		) ||
		outbox.adds.some(
			(e): boolean =>
				e.change.htlc.id === htlcId &&
				ofHash(e.change.htlc.paymentHash.toString('hex'))
		)
	)
		return { end: 'offered' };
	// MUST 1: a fulfil not yet delivered is never read as a fail. #2187
	// Step 6b (section 7, NOTE-5): with its preimage, from an irrevocable round.
	for (const p of assetUpdateDeliveries(store, id, outbox, history).payments)
		if (
			p.kind === 'deliver' &&
			p.delivery.kind === 'fulfilled' &&
			p.delivery.htlcId === htlcId &&
			ofHash(sha256(p.delivery.preimage).toString('hex'))
		)
			return {
				end: 'fulfil-undelivered',
				preimage: Buffer.from(p.delivery.preimage)
			};
	// MUST-4: the removal itself, read as outcomeOf reads one, so a fulfil
	// whose preimage missed the node's disk still reads fulfilled.
	const acknowledged = outbox.head.nextNumber - 1n;
	const floor = (history.seedHeight ?? 0n) + 1n;
	const lists = (h: bigint): boolean =>
		(history.states.get(h)?.htlcs ?? []).some(
			(x): boolean =>
				x.offeredBy === 'local' &&
				BigInt(x.id) === htlcId &&
				ofHash(x.paymentHash)
		);
	if (htlcId < outbox.head.nextLocalId)
		for (const height of [...history.states.keys()].sort((a, b): number =>
			a < b ? -1 : a > b ? 1 : 0
		)) {
			if (height < floor || height > acknowledged) continue;
			if (!lists(height - 1n) || lists(height)) continue;
			const intent = intentAt(history, height);
			if (!intent) continue;
			const isInitiator = store.loadFinalOpening(id)!.isInitiator;
			for (const c of changesOf(id, isInitiator, intent)) {
				if (c.kind === 'add' || c.kind === 'fee') continue;
				if (c.offeredBy !== 'local' || c.id !== htlcId) continue;
				return c.kind === 'fulfill'
					? { end: 'fulfilled', preimage: Buffer.from(c.preimage) }
					: { end: 'failed' };
			}
		}
	let last: number | undefined;
	for (const e of outbox.entries)
		if (
			e.change.kind === 'add' &&
			e.change.htlc.id === htlcId &&
			ofHash(e.change.htlc.paymentHash.toString('hex'))
		)
			last = e.seq;
	if (last === undefined) return { end: 'none' };
	const after = last;
	if (
		outbox.closes.some(
			(c): boolean => c.seq > after && c.ids.includes(String(htlcId))
		)
	)
		return { end: 'closed' };
	return { end: 'offered' };
}

/** A peer's HTLC of the latest acknowledged state, with its add's onion and host record (#2187 Step 3b, section 1). */
export interface IAssetUpdateReceivedHtlc {
	id: bigint;
	amountMsat: bigint;
	paymentHash: Buffer;
	cltvExpiry: number;
	allocations: { assetId: string; units: bigint }[];
	/** Absent for a version 1 add. */
	onion?: Buffer;
	hostRecord?: Buffer;
}
/**
 * The profile twin of the manager's finalReceivedHtlc (#2187 Step 3b,
 * section 1): the latest acknowledged state's peer HTLC `htlcId`, with the
 * onion and host record of the round that added it, read from that
 * round's intent stage.
 */
export function assetUpdateReceivedHtlc(
	store: SqliteStorage,
	id: string,
	htlcId: bigint
): IAssetUpdateReceivedHtlc | undefined {
	const htlc = assetSpliceUpdateHead(store, id).committed?.htlcs.find(
		(h): boolean => h.offeredBy === 'peer' && h.id === String(htlcId)
	);
	if (!htlc) return undefined;
	const isInitiator = store.loadFinalOpening(id)!.isInitiator;
	const history = assetUpdateHistory(store, id);
	let add: Extract<AssetUpdateChange, { kind: 'add' }> | undefined;
	// Newest height first, stopping at the add, as the view's record walk
	// does: a peer id is added once per era (#2187 Step 4b, section 1).
	const heights = [...history.states.keys()].sort((a, b): number =>
		a > b ? -1 : a < b ? 1 : 0
	);
	for (const height of heights) {
		const intent = intentAt(history, height);
		if (!intent) continue;
		add = changesOf(id, isInitiator, intent)
			.filter(
				(c): c is Extract<AssetUpdateChange, { kind: 'add' }> =>
					c.kind === 'add'
			)
			.find(
				(c): boolean => c.htlc.offeredBy === 'peer' && c.htlc.id === htlcId
			);
		if (add) break;
	}
	return {
		id: htlcId,
		amountMsat: BigInt(htlc.amountMsat),
		paymentHash: Buffer.from(htlc.paymentHash, 'hex'),
		cltvExpiry: htlc.cltvExpiry,
		allocations: htlc.allocations.map(
			(a): { assetId: string; units: bigint } => ({
				assetId: a.assetId,
				units: BigInt(a.units)
			})
		),
		...(add?.onion && { onion: copied(add.onion) }),
		...(add?.hostRecord && { hostRecord: copied(add.hostRecord) })
	};
}

/**
 * How many of the peer's HTLCs before `htlcId` the latest acknowledged state
 * still holds, without those that this side has failed. They only get fewer.
 */
export function assetUpdateTakenBefore(
	{
		head,
		ownResolutions
	}: Pick<ReturnType<typeof assetUpdateOutbox>, 'head' | 'ownResolutions'>,
	htlcId: bigint
): number {
	return (head.committed?.htlcs ?? []).filter(
		(h): boolean =>
			h.offeredBy === 'peer' &&
			BigInt(h.id) < htlcId &&
			(ownResolutions.get('peer/' + h.id)?.kind ?? 'fulfill') === 'fulfill'
	).length;
}

/** One HTLC of a channel of the private splice profile as the node reads it (#2187 Step 4a, section 1). */
export interface IAssetUpdateViewHtlc {
	id: bigint;
	offeredBy: 'local' | 'peer';
	amountMsat: bigint;
	paymentHash: Buffer;
	cltvExpiry: number;
	allocations: { assetId: string; units: bigint }[];
	/** Present when its add carried a non-empty one. */
	hostRecord?: Buffer;
}
/** What the node reads of a channel of the private splice profile (#2187 Step 4a, section 1). */
export interface IAssetUpdateChannelView {
	/**
	 * The acknowledged state's HTLCs, less each peer HTLC this side has
	 * resolved in its outbox or a remembered intent, then this side's
	 * pending adds in id order.
	 */
	htlcs: IAssetUpdateViewHtlc[];
	nextLocalHtlcId: bigint;
	/** Pending changes of the outbox. */
	outbox: number;
	/** Never-offered and round deliveries to the payment layer not acked. */
	undelivered: number;
	/** Outcomes the host has not taken. */
	outcomes: number;
	/** A round at the next height, or a record of one there of either origin. */
	roundInProgress: boolean;
}

const savedHtlc = (
	h: IAssetUpdateSavedHtlc
): Omit<IAssetUpdateViewHtlc, 'hostRecord'> => ({
	id: BigInt(h.id),
	offeredBy: h.offeredBy,
	amountMsat: BigInt(h.amountMsat),
	paymentHash: Buffer.from(h.paymentHash, 'hex'),
	cltvExpiry: h.cltvExpiry,
	allocations: h.allocations.map((a): { assetId: string; units: bigint } => ({
		assetId: a.assetId,
		units: BigInt(a.units)
	}))
});
const withRecord = (record: Buffer | undefined): { hostRecord?: Buffer } =>
	record?.length ? { hostRecord: Buffer.from(record) } : {};

/**
 * A channel of the private splice profile in one read (#2187 Step 4a,
 * section 1): one outbox read with its head, then one history read that
 * the deliveries and the peer HTLCs' records share.
 */
export function assetUpdateChannelView(
	store: SqliteStorage,
	id: string
): IAssetUpdateChannelView {
	const outbox = assetUpdateOutbox(store, id);
	const history = assetUpdateHistory(store, id);
	const owed = assetUpdateDeliveries(store, id, outbox, history);
	const committed = (outbox.head.committed?.htlcs ?? []).filter(
		(h): boolean =>
			h.offeredBy === 'local' || !outbox.ownResolutions.has('peer/' + h.id)
	);
	// This side's committed add takes its record from the last outbox add
	// of that id and hash: an id is reused only after a close.
	const ownRecord = (h: IAssetUpdateSavedHtlc): Buffer | undefined => {
		let found: Buffer | undefined;
		for (const e of outbox.entries)
			if (
				e.change.kind === 'add' &&
				e.change.htlc.id === BigInt(h.id) &&
				e.change.htlc.paymentHash.toString('hex') === h.paymentHash
			)
				found = e.change.hostRecord;
		return found;
	};
	// A peer HTLC's record is in the intent stage of the round that added
	// it: newest height first, until every listed one is found.
	const peerRecords = new Map<string, Buffer | undefined>();
	const wanted = new Set(
		committed
			.filter((h): boolean => h.offeredBy === 'peer')
			.map((h): string => h.id)
	);
	if (wanted.size) {
		const isInitiator = store.loadFinalOpening(id)!.isInitiator;
		const heights = [...history.states.keys()].sort((a, b): number =>
			a > b ? -1 : a < b ? 1 : 0
		);
		for (const height of heights) {
			if (peerRecords.size === wanted.size) break;
			const intent = intentAt(history, height);
			if (!intent) continue;
			for (const c of changesOf(id, isInitiator, intent))
				if (
					c.kind === 'add' &&
					c.htlc.offeredBy === 'peer' &&
					wanted.has(String(c.htlc.id)) &&
					!peerRecords.has(String(c.htlc.id))
				)
					peerRecords.set(String(c.htlc.id), c.hostRecord);
		}
	}
	const htlcs: IAssetUpdateViewHtlc[] = [
		...committed.map(
			(h): IAssetUpdateViewHtlc => ({
				...savedHtlc(h),
				...withRecord(
					h.offeredBy === 'local' ? ownRecord(h) : peerRecords.get(h.id)
				)
			})
		),
		...outbox.adds.map(
			(e): IAssetUpdateViewHtlc => ({
				id: e.change.htlc.id,
				offeredBy: 'local',
				amountMsat: e.change.htlc.amountMsat,
				paymentHash: Buffer.from(e.change.htlc.paymentHash),
				cltvExpiry: e.change.htlc.cltvExpiry,
				allocations: e.change.htlc.allocations.map(
					(a): { assetId: string; units: bigint } => ({
						assetId: a.assetId,
						units: a.units
					})
				),
				...withRecord(e.change.hostRecord)
			})
		)
	];
	return {
		htlcs,
		nextLocalHtlcId: outbox.nextLocalHtlcId,
		outbox: outbox.outbox,
		undelivered: outbox.undelivered.length + owed.payments.length,
		// #2187 Step 6b (v1.1 SHOULD-5): untold chain ends count.
		outcomes: owed.outcomes.length + owed.chainEnds.length,
		roundInProgress: !!outbox.head.inProgress || outbox.standing
	};
}
