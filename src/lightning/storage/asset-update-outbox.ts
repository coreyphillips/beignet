import { readAssetUpdateIntent } from '../channel/asset-splice-update-intent';
import type { AssetUpdateChange } from '../channel/asset-splice-update-provider';
import { assetSpliceUpdateHead } from './asset-update-history';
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
export type AssetUpdateOutboxEvent =
	| IAssetUpdateOutboxRecord
	| IAssetUpdateClosedRecord
	| IAssetUpdateDeliveredRecord;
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
		}
>;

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
	/** Every outbox record, decoded, in journal order. */
	entries: IAssetUpdateOutboxEntry[];
	closes: (IAssetUpdateClosedRecord & { seq: number })[];
	/** The acks of never-offered deliveries, in journal order. */
	acks: IAssetUpdateDeliveredRecord[];
	/** Pending resolutions, in journal order. */
	resolutions: IAssetUpdateOutboxEntry[];
	/** Pending adds, in id order: contiguous from the head's next local id. */
	adds: IAssetUpdateOutboxAdd[];
	/** This side's fulfils and fails of peer HTLCs, keyed peer/<id>. */
	ownResolutions: Map<string, AssetUpdateChange>;
	nextLocalHtlcId: bigint;
	undelivered: IAssetUpdateNeverOffered[];
	/** Pending changes. */
	outbox: number;
} {
	const opening = store.loadFinalOpening(id);
	if (!opening) throw new Error('Missing original asset update wallet');
	const head = assetSpliceUpdateHead(store, id);
	const records = store.readAssetSpliceJournal<JournalRecord>(id).records;
	const read = (bytes: string): AssetUpdateChange[] =>
		readAssetUpdateIntent(id, opening.isInitiator, Buffer.from(bytes, 'hex'))
			.changes;
	const entries: IAssetUpdateOutboxEntry[] = [];
	const closes: (IAssetUpdateClosedRecord & { seq: number })[] = [];
	const acks: IAssetUpdateDeliveredRecord[] = [];
	const ownResolutions = new Map<string, AssetUpdateChange>();
	// The first resolution of an HTLC is its own; admission refuses any other.
	const own = (change: AssetUpdateChange): void => {
		if (change.kind === 'add' || change.kind === 'fee') return;
		const key = 'peer/' + change.id;
		if (!ownResolutions.has(key)) ownResolutions.set(key, change);
	};
	for (const [i, r] of records.entries()) {
		if (r.kind === 'asset-update-outbox') {
			const [change] = read(r.bytes!);
			entries.push({ seq: i + 1, change });
			own(change);
		} else if (r.kind === 'asset-update-peer' && r.origin === true)
			for (const change of read(r.bytes!)) own(change);
		else if (r.kind === 'asset-update-closed')
			closes.push({ ...(r as IAssetUpdateClosedRecord), seq: i + 1 });
		else if (r.kind === 'asset-update-delivered' && r.closed !== undefined)
			acks.push(r as IAssetUpdateDeliveredRecord);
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
				adds.push({ seq: e.seq, change: c });
		} else if (
			c.kind !== 'fee' &&
			!(c.id < head.nextPeerId && !committedPeer.has(String(c.id)))
		)
			resolutions.push(e);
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
		ownResolutions,
		nextLocalHtlcId: head.nextLocalId + BigInt(adds.length),
		undelivered,
		outbox: resolutions.length + adds.length
	};
}
