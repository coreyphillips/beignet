import type { IAssetSpliceExitBranch } from './asset-splice-exit-proofs';
import { sha256 } from '../crypto/provider';
import {
	canonicalSpliceFunding,
	canonicalSpliceHolder
} from './asset-splice-recovery';
import {
	readAssetUpdateIntent,
	type AssetUpdateIntentVersion
} from '../channel/asset-splice-update-intent';
import type { AssetUpdateChange } from '../channel/asset-splice-update-provider';
import type { SqliteStorage } from './sqlite-storage';
import type {
	IFinalAssetSeed,
	IFinalChannelTypeRecord
} from './final-channel-type';

export interface IAssetUpdateSavedHtlc {
	id: string;
	offeredBy: 'local' | 'peer';
	amountMsat: string;
	paymentHash: string;
	cltvExpiry: number;
	allocations: { assetId: string; units: string }[];
}
export interface IAssetUpdateSecured {
	kind: 'asset-update-secured';
	id: string;
	height: string;
	digest: string;
	feerate: number;
	nextLocalId: string;
	nextPeerId: string;
	htlcs: IAssetUpdateSavedHtlc[];
	members: IAssetSpliceExitBranch[];
	peerCommitments: string[];
	localCommitments: string[];
}
/** The peer's side of one member, kept before this device signs the peer's commitment. */
export type IAssetUpdatePeerExit = Pick<
	IAssetSpliceExitBranch,
	| 'minimumDepth'
	| 'funding'
	| 'fundingTxid'
	| 'outputIndex'
	| 'fundingRoot'
	| 'fundingProofs'
	| 'remoteCommitment'
	| 'remoteProofs'
	| 'remoteRecovery'
>;
export interface IAssetUpdatePeerExits {
	feerate: number;
	htlcs: IAssetUpdateSavedHtlc[];
	members: IAssetUpdatePeerExit[];
}
export type AssetUpdateEvent =
	| IAssetUpdateSecured
	| {
			kind: 'asset-update-stage';
			id: string;
			height: string;
			digest: string;
			stage:
				| 'intent'
				// A version 2 round's intent (#2187 Step 3a, 3.5).
				| 'intent-v2'
				| 'offer'
				| 'peer-offer'
				| 'local-shares'
				| 'joint-shares'
				| 'local-htlcs'
				| 'verified'
				// Its members name their funding bundles (#2334, peerExitsBytes).
				| 'peer-exits'
				| 'local-commits'
				| 'local-revoke'
				| 'peer-revoke';
			bytes: string;
	  };
/**
 * A funding's proof bundle, kept once in the channel's journal under the
 * SHA-256 of its bytes (#2334). A round's secured members and its peer
 * exits name it as `{ bundle: hash }` in place of its hex, and the readers
 * put the hex back, so each gets the bytes the round wrote. The writer
 * appends a bundle before the first event that names it, so every prefix
 * of the journal holds each bundle it names. A member written before
 * #2334 carries its hex and reads as it is.
 */
export interface IAssetUpdateBundle {
	kind: 'asset-update-bundle';
	hash: string;
	bytes: string;
}
type Bundles = ReadonlyMap<string, string>;

function journalBundles(
	records: readonly { kind: string }[]
): Map<string, string> {
	const bundles = new Map<string, string>();
	for (const r of records) {
		if (r.kind !== 'asset-update-bundle') continue;
		const { hash, bytes } = r as IAssetUpdateBundle;
		// Its bytes are not scanned again at each read: the writer took them
		// from a checked funding record, and the journal authenticates them.
		if (
			!isHex(hash, 32) ||
			typeof bytes !== 'string' ||
			!bytes ||
			(bundles.get(hash) ?? bytes) !== bytes
		)
			throw new Error('Invalid asset update funding bundle');
		bundles.set(hash, bytes);
	}
	return bundles;
}

/** A stored member with its named bundle's hex in place. */
function withBundle<T extends { fundingProofs: string }>(
	m: T,
	bundles: Bundles
): T {
	const named: unknown = m.fundingProofs;
	if (typeof named === 'string') return m;
	const name = (named as { bundle?: unknown } | null)?.bundle,
		bytes = typeof name === 'string' ? bundles.get(name) : undefined;
	if (bytes === undefined)
		throw new Error('Missing asset update funding bundle');
	return { ...m, fundingProofs: bytes };
}

/**
 * Members as a round stores them (#2334): each funding's bundle named by
 * its hash, once a bundle event holds it. The ones the journal does not
 * hold yet are appended first.
 */
export function namedBundles<T extends { fundingProofs: string }>(
	store: SqliteStorage,
	id: string,
	members: readonly T[]
): (Omit<T, 'fundingProofs'> & { fundingProofs: { bundle: string } })[] {
	const read = store.readAssetSpliceJournal<{ kind: string }>(id),
		held = journalBundles(read.records);
	let head: ReturnType<SqliteStorage['appendAssetSpliceEvent']> = read;
	return members.map((m) => {
		const bytes = m.fundingProofs,
			hash = sha256(Buffer.from(bytes, 'hex')).toString('hex');
		if ((held.get(hash) ?? bytes) !== bytes)
			throw new Error('Invalid asset update funding bundle');
		if (!held.has(hash)) {
			head = store.appendAssetSpliceEvent(id, head, {
				kind: 'asset-update-bundle',
				hash,
				bytes
			} satisfies IAssetUpdateBundle);
			held.set(hash, bytes);
		}
		return { ...m, fundingProofs: { bundle: hash } };
	});
}

/**
 * A peer exits stage's bytes as the round packed them (#2334): a stage
 * that names its members' bundles is packed again with their hex in place,
 * which gives the same bytes, since it was packed from the same object
 * with that one value replaced. A stage is read only for a round in
 * flight, so the history keeps the stored stage and its readers call this.
 */
export function peerExitsBytes(raw: string, bundles: Bundles): Buffer {
	const bytes = Buffer.from(raw, 'hex'),
		v = JSON.parse(bytes.toString()) as Partial<IAssetUpdatePeerExits> | null,
		members = v?.members;
	if (
		!Array.isArray(members) ||
		members.every((m) => typeof m?.fundingProofs === 'string')
	)
		return bytes;
	return Buffer.from(
		JSON.stringify({
			...v,
			members: members.map((m) => withBundle(m, bundles))
		})
	);
}

/** The current asset record, whose seed starts the asset ledger at its state number (#2151). */
export function currentAssetRecord(
	store: SqliteStorage,
	id: string
): IFinalChannelTypeRecord | undefined {
	// A store without records (a test double or an older surface) has none.
	const records =
		typeof store.loadFinalChannelTypeRecords === 'function'
			? store.loadFinalChannelTypeRecords(id)
			: [];
	const latest = records.at(-1);
	return latest?.type === 'asset' ? latest : undefined;
}
/** The seed of an asset record as the secured state at its N. */
function seededState(
	id: string,
	r: IFinalChannelTypeRecord
): IAssetUpdateSecured {
	const seed = r.seed as IFinalAssetSeed;
	return {
		kind: 'asset-update-secured',
		id,
		height: r.stateNumber,
		digest: seed.digest,
		feerate: seed.feerate,
		nextLocalId: seed.nextLocalId,
		nextPeerId: seed.nextPeerId,
		htlcs: [],
		members: seed.members,
		peerCommitments: seed.members.map((m) => m.remoteCommitment),
		localCommitments: seed.members.map((m) => m.localCommitment)
	};
}
export function assetUpdateHistory(
	store: SqliteStorage,
	id: string
): ReturnType<typeof historyOf> {
	return historyOf(store, id, currentAssetRecord(store, id));
}

/**
 * The asset history of one era (#2151 step 2b), in the shape of
 * assetUpdateHistory: for era 0, the opening's events up to the first
 * record's N; for the era of an asset record, its seed at N and the events
 * above N up to the next record's N. The current asset era is
 * assetUpdateHistory itself. A plain era has no asset history.
 */
export function assetEraHistory(
	store: SqliteStorage,
	id: string,
	era: number
): ReturnType<typeof assetUpdateHistory> {
	const records =
		typeof store.loadFinalChannelTypeRecords === 'function'
			? store.loadFinalChannelTypeRecords(id)
			: [];
	if (!Number.isSafeInteger(era) || era < 0 || era > records.length)
		throw new Error('Unknown channel type era');
	const record = era ? records[era - 1] : undefined;
	const next = records[era];
	const asset = record
		? record.type === 'asset'
		: !!store.loadAssetOpeningEvidence(id);
	if (!asset) return emptyHistory();
	// The last era is the current one.
	if (!next) return assetUpdateHistory(store, id);
	return historyOf(store, id, record, BigInt(next.stateNumber));
}

function emptyHistory(): ReturnType<typeof assetUpdateHistory> {
	return {
		states: new Map<bigint, IAssetUpdateSecured>(),
		stages: new Map<string, string>(),
		digests: new Map<bigint, string>(),
		latest: undefined,
		seedHeight: undefined,
		seed: undefined,
		bundles: new Map<string, string>()
	};
}

function historyOf(
	store: SqliteStorage,
	id: string,
	record: IFinalChannelTypeRecord | undefined,
	upTo?: bigint
) {
	const seedHeight = record ? BigInt(record.stateNumber) : undefined;
	const records = store.readAssetSpliceJournal<
		AssetUpdateEvent | IAssetUpdateBundle
	>(id).records;
	// Every bundle of the channel, whatever its era (#2334).
	const bundles = journalBundles(records);
	const all = records.filter(
		(e): e is AssetUpdateEvent =>
			(e.kind === 'asset-update-stage' || e.kind === 'asset-update-secured') &&
			// The seed shadows every height at or below its N.
			(seedHeight === undefined ||
				!/^[0-9]+$/.test(e.height) ||
				BigInt(e.height) > seedHeight) &&
			// A later record ends the era at its N (#2151 step 2b).
			(upTo === undefined ||
				!/^[0-9]+$/.test(e.height) ||
				BigInt(e.height) <= upTo)
	);
	const states = new Map<bigint, IAssetUpdateSecured>(),
		stages = new Map<string, string>(),
		digests = new Map<bigint, string>();
	if (record && seedHeight !== undefined) {
		const seed = record.seed as IFinalAssetSeed;
		states.set(seedHeight, seededState(id, record));
		digests.set(seedHeight, seed.digest);
		if (seed.localRevoke)
			stages.set(seedHeight + '/local-revoke', seed.localRevoke);
		if (seed.peerRevoke)
			stages.set(seedHeight + '/peer-revoke', seed.peerRevoke);
	}
	for (const e of all) {
		const height = BigInt(e.height);
		if (
			e.id !== id ||
			height < 1n ||
			height.toString() !== e.height ||
			!/^[0-9a-f]{64}$/.test(e.digest) ||
			(digests.has(height) && digests.get(height) !== e.digest)
		)
			throw new Error('Inconsistent original asset update journal');
		digests.set(height, e.digest);
		if (e.kind === 'asset-update-secured') {
			if (
				states.has(height) ||
				!stages.has(height + '/local-commits') ||
				!Array.isArray(e.members)
			)
				throw new Error('Invalid secured asset update round');
			// Each member as the round wrote it, its bundle's hex in place
			// (#2334): a copy, the journal's records left as they are.
			states.set(height, {
				...e,
				members: e.members.map((m) => withBundle(m, bundles))
			});
			continue;
		}
		const key = height + '/' + e.stage;
		if (
			stages.has(key) ||
			(!states.has(height) &&
				(e.stage === 'local-revoke' || e.stage === 'peer-revoke')) ||
			!e.bytes ||
			!/^(?:[a-f0-9]{2})+$/.test(e.bytes)
		)
			throw new Error('Invalid asset update signing stage');
		stages.set(key, e.bytes);
	}
	return {
		states,
		stages,
		digests,
		latest: [...states.values()].at(-1),
		seedHeight,
		seed: record?.seed as IFinalAssetSeed | undefined,
		/** The channel's funding bundles by hash, for a peer exits stage (#2334). */
		bundles
	};
}

const isHex = (v: unknown, bytes?: number): v is string =>
	typeof v === 'string' &&
	v.length > 0 &&
	v.length % 2 === 0 &&
	(bytes === undefined || v.length === bytes * 2) &&
	/^[0-9a-f]+$/.test(v);

/**
 * The acknowledged state, by assetSpliceUpdateHead's rule, and the one
 * state above it, secured or in flight once this side signed it (#2187
 * Step 6a, section 4.2): the states whose HTLCs a confirmed commitment can
 * still end, and the ones a chain end is written for (Step 6b, section 6).
 */
export function acknowledgedAndAbove(
	history: ReturnType<typeof assetUpdateHistory>
): {
	current?: IAssetUpdateSecured;
	next?: { htlcs: IAssetUpdateSavedHtlc[] };
} {
	const newest = history.latest;
	const last = newest ? BigInt(newest.height) : 0n;
	const acknowledged =
		newest &&
		(history.seedHeight === last ||
			(history.stages.has(last + '/local-revoke') &&
				history.stages.has(last + '/peer-revoke')));
	const current = acknowledged ? newest : history.states.get(last - 1n);
	const above = current ? BigInt(current.height) + 1n : 1n;
	const next =
		history.states.get(above) ??
		(history.stages.has(above + '/local-commits')
			? inFlightAssetUpdates(history).get(above)
			: undefined);
	return { current, next };
}

/**
 * Peer commitments this device has signed in a round it has not secured yet.
 * The peer can publish one before it returns its own signatures.
 */
export function inFlightAssetUpdates(
	history: ReturnType<typeof assetUpdateHistory>
): Map<bigint, IAssetUpdatePeerExits & { digest: string }> {
	const pending = new Map<bigint, IAssetUpdatePeerExits & { digest: string }>();
	for (const [key, raw] of history.stages) {
		const [h, stage] = key.split('/');
		const height = BigInt(h);
		if (stage !== 'peer-exits' || history.states.has(height)) continue;
		const v = JSON.parse(
			peerExitsBytes(raw, history.bundles).toString()
		) as unknown;
		const r = v as Partial<IAssetUpdatePeerExits>;
		if (
			!r ||
			!Number.isSafeInteger(r.feerate) ||
			!Array.isArray(r.htlcs) ||
			!Array.isArray(r.members) ||
			!r.members.length
		)
			throw new Error('Invalid in-flight asset update peer exits');
		const members = r.members.map((m) => {
			if (
				!isHex(m.fundingTxid, 32) ||
				!Number.isSafeInteger(m.outputIndex) ||
				!Number.isSafeInteger(m.minimumDepth) ||
				!isHex(m.fundingRoot, 32) ||
				!isHex(m.fundingProofs) ||
				!isHex(m.remoteCommitment) ||
				!isHex(m.remoteProofs)
			)
				throw new Error('Invalid in-flight asset update peer exit');
			return {
				...m,
				funding: canonicalSpliceFunding(m.funding),
				remoteRecovery: canonicalSpliceHolder(m.remoteRecovery)
			};
		});
		pending.set(height, {
			digest: history.digests.get(height)!,
			feerate: r.feerate!,
			htlcs: r.htlcs,
			members
		});
	}
	return pending;
}

/** A remembered round intent, kept before its layout leaves or is answered. */
export interface IAssetUpdatePeerRecord {
	kind: 'asset-update-peer';
	height: string;
	attempt: string;
	origin: boolean;
	bytes: string;
}
/**
 * The records that end an attempt without a round (#2187 Step 3a, section
 * 7): the peer's `layout_refused`, and the opener's drop of a version 2
 * intent when the payments pair is not negotiated.
 */
export type AssetUpdateEndRecord =
	| {
			kind: 'asset-update-refused';
			height: string;
			attempt: string;
			reason: string;
	  }
	| { kind: 'asset-update-dropped'; height: string; attempt: string };

/**
 * The last `asset-update-peer` record at a height, or none when an
 * `asset-update-refused` or `asset-update-dropped` of that height and
 * attempt follows it (#2187 Step 3a, 3.6 with v1.1 NIT-1), decoded in the
 * store's orientation.
 */
export function rememberedAssetUpdate(
	store: SqliteStorage,
	id: string,
	height: bigint
):
	| {
			entry: IAssetUpdatePeerRecord;
			version: AssetUpdateIntentVersion;
			changes: AssetUpdateChange[];
	  }
	| undefined {
	const at = String(height);
	const records = store
		.readAssetSpliceJournal<IAssetUpdatePeerRecord | AssetUpdateEndRecord>(id)
		.records.filter(
			(r): boolean =>
				(r.kind === 'asset-update-peer' ||
					r.kind === 'asset-update-refused' ||
					r.kind === 'asset-update-dropped') &&
				r.height === at
		);
	let last = -1;
	for (const [i, r] of records.entries())
		if (r.kind === 'asset-update-peer') last = i;
	if (last < 0) return undefined;
	const entry = records[last] as IAssetUpdatePeerRecord;
	if (
		records
			.slice(last + 1)
			.some(
				(r): boolean =>
					r.kind !== 'asset-update-peer' && r.attempt === entry.attempt
			)
	)
		return undefined;
	const opening = store.loadFinalOpening(id);
	if (!opening) throw new Error('Missing original asset update wallet');
	return {
		entry,
		...readAssetUpdateIntent(
			id,
			opening.isInitiator,
			Buffer.from(entry.bytes, 'hex')
		)
	};
}

/**
 * This side's own record at a height when the peer refused it: the last
 * `asset-update-peer` record there is this side's (`origin`) and an
 * `asset-update-refused` of its attempt follows it (#2187 Step 6d, 1.2
 * with v1.1 MUST-3). The drained stop's read; `droppedAt`, the outbox pump
 * and the replacement of a dropped record read none of it.
 */
export function ownRefusedAt(
	store: SqliteStorage,
	id: string,
	height: bigint
): IAssetUpdatePeerRecord | undefined {
	const at = String(height);
	const records = store
		.readAssetSpliceJournal<IAssetUpdatePeerRecord | AssetUpdateEndRecord>(id)
		.records.filter(
			(r): boolean =>
				(r.kind === 'asset-update-peer' || r.kind === 'asset-update-refused') &&
				r.height === at
		);
	let last = -1;
	for (const [i, r] of records.entries())
		if (r.kind === 'asset-update-peer') last = i;
	const entry = records[last] as IAssetUpdatePeerRecord | undefined;
	return entry?.origin &&
		records
			.slice(last + 1)
			.some(
				(r): boolean =>
					r.kind === 'asset-update-refused' && r.attempt === entry.attempt
			)
		? entry
		: undefined;
}

export function assetSpliceUpdateHead(store: SqliteStorage, id: string) {
	const opening = store.loadFinalOpening(id);
	if (!opening || !store.canSpliceDualFundedAssets)
		throw new Error('Missing original asset update wallet');
	const history = assetUpdateHistory(store, id),
		newest = history.latest;
	const last = newest ? BigInt(newest.height) : 0n;
	const acknowledged =
		newest &&
		(history.seedHeight === last ||
			(history.stages.has(last + '/local-revoke') &&
				history.stages.has(last + '/peer-revoke')));
	const current = acknowledged ? newest : history.states.get(last - 1n);
	const nextNumber = current ? BigInt(current.height) + 1n : 1n;
	const intent =
		history.stages.get(nextNumber + '/intent') ??
		history.stages.get(nextNumber + '/intent-v2');
	// A version 2 round's receiver stages only once the origin's offer
	// arrives (#2187 Step 3a, 4.4), so until then the peer's standing
	// version 2 record is the round in progress (4.5).
	const standing = intent
		? undefined
		: rememberedAssetUpdate(store, id, nextNumber);
	const changes = intent
		? readAssetUpdateIntent(id, opening.isInitiator, Buffer.from(intent, 'hex'))
				.changes
		: standing && !standing.entry.origin && standing.version === 2
		? standing.changes
		: undefined;
	return {
		nextNumber,
		nextLocalId: BigInt(current?.nextLocalId ?? 0),
		nextPeerId: BigInt(current?.nextPeerId ?? 0),
		committed: current,
		...(changes && {
			inProgress: {
				stateNumber: nextNumber,
				changes
			}
		})
	};
}

/**
 * Whether the channel holds a payment of the node's, or its round in
 * progress adds one (#2403). Those adds are version 2, each with an onion;
 * a version 1 add is the host's own, which its own rounds settle.
 */
export function assetPaymentInFlight(
	store: SqliteStorage,
	id: string
): boolean {
	const { committed, inProgress } = assetSpliceUpdateHead(store, id);
	const payments = (changes: readonly AssetUpdateChange[]): string[] =>
		changes.flatMap((c): string[] =>
			c.kind === 'add' && c.onion ? [c.htlc.offeredBy + '/' + c.htlc.id] : []
		);
	if (inProgress && payments(inProgress.changes).length) return true;
	if (!committed?.htlcs.length) return false;
	const held = new Set(
		committed.htlcs.map((h): string => h.offeredBy + '/' + h.id)
	);
	const { isInitiator } = store.loadFinalOpening(id)!;
	return [...assetUpdateHistory(store, id).stages].some(
		([stage, bytes]): boolean =>
			stage.endsWith('/intent-v2') &&
			payments(
				readAssetUpdateIntent(id, isInitiator, Buffer.from(bytes, 'hex'))
					.changes
			).some((key): boolean => held.has(key))
	);
}

/**
 * The prior digest an asset splice binds at a secured state (#2151 Step
 * 5c2b2, decision 1): none at an asset record's seed of 0, as at an
 * opening's state 0, else the state's own. The record keeps its seed's
 * digest, and a conversion over the seed, the first update round and the
 * claim views of the record's own commitments still bind it (v1.2 item 4);
 * only what an asset splice binds and checks at state 0 changes. The rule
 * keys on the era's seed height, not on the state's height alone (v1.1
 * item 12), so a past era's history reads it as the current one does.
 */
export function spliceBoundDigest(
	seedHeight: bigint | undefined,
	state: Pick<IAssetUpdateSecured, 'height' | 'digest'> | undefined
): string | undefined {
	if (!state || (seedHeight === 0n && state.height === '0')) return undefined;
	return state.digest;
}

/** The current asset record's state number N, the seed height of `assetUpdateHistory`; none with no asset record. */
export function currentAssetSeedHeight(
	store: SqliteStorage,
	id: string
): bigint | undefined {
	const record = currentAssetRecord(store, id);
	return record && BigInt(record.stateNumber);
}

/**
 * The asset splice refusal of a converted channel, by its current type
 * (#2151 Step 5c2b1, section 1 with v1.1 items 9 and 13 and v1.2 items 2
 * and 3), at every site that refused a record in #2151 step 2a: the
 * transport's start, the peer's STFU and its binding, the signature round
 * and the proof retention. A record whose type is plain keeps step 2a's
 * text. An asset record splices at any secured state, its seed included
 * (#2151 Step 5c2b2, section 1): at the seed the parent is a member the
 * conversion created, whose commitments are transactions and hold no HTLC
 * (section 3), and at a seed of 0 the splice binds no prior digest
 * (decision 1). A channel with no record is not refused here.
 */
export function refuseRecordedAssetSplice(
	store: SqliteStorage,
	id: string
): void {
	const record = (
		typeof store.loadFinalChannelTypeRecords === 'function'
			? store.loadFinalChannelTypeRecords(id)
			: []
	).at(-1);
	if (record && record.type !== 'asset')
		throw new Error(
			'Splices of a channel with a recorded type change are not supported yet'
		);
}
