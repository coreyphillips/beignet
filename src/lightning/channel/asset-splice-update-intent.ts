import { MAX_LIGHTNING_PAYLOAD } from '../message/custom-records';
import type {
	AssetUpdateChange,
	IAssetUpdateAmount
} from './asset-splice-update-provider';

/** An update round's intent version (#2187 Step 3a, 3.2): 2 carries onions and host records. */
export type AssetUpdateIntentVersion = 1 | 2;

const hash = /^[a-f0-9]{64}$/;
/** The BOLT 4 onion of a version 2 add (#2187 Step 3a, 3.2). */
const ONION_BYTES = 1366;
/** The largest host record of a version 2 add (#2187 Step 3a, 3.2). */
const HOST_RECORD_LIMIT = 1024;
function decimal(value: unknown, positive = false): bigint {
	if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,19})$/.test(value))
		throw new Error('Invalid asset update amount');
	const n = BigInt(value);
	if (n > 0xffffffffffffffffn || (positive && n === 0n))
		throw new Error('Asset update amount out of range');
	return n;
}
function raw(value: unknown, exact?: number) {
	if (
		typeof value !== 'string' ||
		!/^(?:[a-f0-9]{2})+$/.test(value) ||
		(exact !== undefined && value.length !== 2 * exact)
	)
		throw new Error('Invalid asset update value');
	return Buffer.from(value, 'hex');
}
/** A version 2 host record: empty, or 1 to 1,024 bytes of lowercase hex. */
function record(value: unknown): Buffer {
	if (value === '') return Buffer.alloc(0);
	const b = raw(value);
	if (b.length > HOST_RECORD_LIMIT)
		throw new Error('Invalid asset update value');
	return b;
}
/** A BADONION failure code (#2187 Step 3a, 3.2): 32,768 to 65,535. */
const badOnion = (code: unknown): boolean =>
	Number.isSafeInteger(code) &&
	(code as number) >= 0x8000 &&
	(code as number) <= 0xffff;
function stringify(
	id: string,
	initiator: boolean,
	changes: readonly AssetUpdateChange[],
	version: AssetUpdateIntentVersion
): Buffer {
	if (
		!hash.test(id) ||
		typeof initiator !== 'boolean' ||
		!Array.isArray(changes) ||
		!changes.length ||
		changes.length > 967
	)
		throw new Error('Invalid asset update intent');
	const role = (dir: 'local' | 'peer') => {
		if (dir !== 'local' && dir !== 'peer')
			throw new Error('Unknown asset update sender');
		return (dir === 'local') === initiator ? 'initiator' : 'acceptor';
	};
	// Version 1 carries no onion, host record or malformed fail (#2187 Step 3a, 3.2).
	const versionTwo = (): void => {
		if (version !== 2)
			throw new Error('Asset update change needs intent version 2');
	};
	const list = changes.map((change) => {
		if (change.kind === 'add') {
			const h = change.htlc;
			const fields: unknown[] = [
				'add',
				role(h.offeredBy),
				String(h.id),
				String(h.amountMsat),
				h.paymentHash.toString('hex'),
				h.cltvExpiry,
				h.allocations
					.map((a: IAssetUpdateAmount) => [a.assetId, String(a.units)])
					.sort((a: string[], b: string[]) => a[0].localeCompare(b[0]))
			];
			if (change.onion !== undefined || change.hostRecord !== undefined)
				versionTwo();
			if (version === 2)
				fields.push(
					change.onion?.toString('hex') ?? '',
					change.hostRecord?.toString('hex') ?? ''
				);
			return fields;
		}
		if (change.kind === 'fee') return ['fee', change.feeratePerKw];
		if (change.kind === 'malformed') {
			versionTwo();
			return [
				'malformed',
				role(change.offeredBy),
				String(change.id),
				change.sha256OfOnion.toString('hex'),
				change.failureCode
			];
		}
		if (change.kind !== 'fulfill' && change.kind !== 'fail')
			throw new Error('Unknown asset update operation');
		return [
			change.kind,
			role(change.offeredBy),
			String(change.id),
			(change.kind === 'fulfill' ? change.preimage : change.reason).toString(
				'hex'
			)
		];
	});
	const bytes = Buffer.from(JSON.stringify([version, id, list]));
	if (bytes.length > MAX_LIGHTNING_PAYLOAD)
		throw new Error('Asset update intent exceeds its wire limit');
	return bytes;
}
/**
 * An intent of either version and its changes (#2187 Step 3a, 3.2): the
 * canonical JSON re-encoded in its own version and compared byte for byte.
 */
export function readAssetUpdateIntent(
	id: string,
	isOriginalInitiator: boolean,
	bytes: Buffer
): { version: AssetUpdateIntentVersion; changes: AssetUpdateChange[] } {
	if (
		!Buffer.isBuffer(bytes) ||
		!bytes.length ||
		bytes.length > MAX_LIGHTNING_PAYLOAD
	)
		throw new Error('Invalid asset update intent bytes');
	const v: unknown = JSON.parse(bytes.toString('utf8'));
	if (
		!Array.isArray(v) ||
		v.length !== 3 ||
		(v[0] !== 1 && v[0] !== 2) ||
		v[1] !== id ||
		!Array.isArray(v[2]) ||
		!v[2].length ||
		v[2].length > 967
	)
		throw new Error('Wrong asset update intent or channel');
	const version: AssetUpdateIntentVersion = v[0];
	const ops: AssetUpdateChange[] = v[2].map((r: unknown): AssetUpdateChange => {
		if (!Array.isArray(r)) throw new Error('Malformed asset update operation');
		if (
			r[0] === 'fee' &&
			r.length === 2 &&
			Number.isSafeInteger(r[1]) &&
			r[1] >= 253 &&
			r[1] <= 100000
		)
			return { kind: 'fee', feeratePerKw: r[1] };
		if (r[1] !== 'initiator' && r[1] !== 'acceptor')
			throw new Error('Invalid asset update participant');
		const offeredBy =
				(r[1] === 'initiator') === isOriginalInitiator ? 'local' : 'peer',
			htlcId = decimal(r[2]);
		if (
			r[0] === 'add' &&
			r.length === (version === 2 ? 9 : 7) &&
			Number.isSafeInteger(r[5]) &&
			r[5] > 0 &&
			r[5] < 500000000 &&
			Array.isArray(r[6]) &&
			r[6].length <= 483
		) {
			const seen = new Set<string>();
			const allocations = r[6].map((pair: unknown) => {
				if (
					!Array.isArray(pair) ||
					pair.length !== 2 ||
					typeof pair[0] !== 'string' ||
					!hash.test(pair[0]) ||
					seen.has(pair[0])
				)
					throw new Error('Invalid or duplicate HTLC issuance');
				seen.add(pair[0]);
				return { assetId: pair[0], units: decimal(pair[1], true) };
			});
			return {
				kind: 'add',
				htlc: {
					offeredBy,
					id: htlcId,
					amountMsat: decimal(r[3], true),
					paymentHash: raw(r[4], 32),
					cltvExpiry: r[5],
					allocations
				},
				// A decoded version 2 add always has both (#2187 Step 3a, 3.1).
				...(version === 2 && {
					onion: raw(r[7], ONION_BYTES),
					hostRecord: record(r[8])
				})
			};
		}
		if (r[0] === 'fulfill' && r.length === 4)
			return {
				kind: 'fulfill',
				offeredBy,
				id: htlcId,
				preimage: raw(r[3], 32)
			};
		if (r[0] === 'fail' && r.length === 4)
			return { kind: 'fail', offeredBy, id: htlcId, reason: raw(r[3]) };
		if (
			version === 2 &&
			r[0] === 'malformed' &&
			r.length === 5 &&
			badOnion(r[4])
		)
			return {
				kind: 'malformed',
				offeredBy,
				id: htlcId,
				sha256OfOnion: raw(r[3], 32),
				failureCode: r[4]
			};
		throw new Error('Unknown or malformed asset update operation');
	});
	if (!stringify(id, isOriginalInitiator, ops, version).equals(bytes))
		throw new Error('Noncanonical asset update intent');
	return { version, changes: ops };
}

/** What the intent in a record of the journal says, and for whom it was read. */
interface IReadIntent {
	id: string;
	isOriginalInitiator: boolean;
	bytes: string;
	changes: readonly AssetUpdateChange[];
}
/**
 * By the record itself: every read of the journal gives the same frozen one, and
 * of a row that is another one, or was taken back, another.
 */
const readIntents = new WeakMap<object, IReadIntent>();

/**
 * The changes of the intent in a record of an asset channel's journal. It is
 * decoded and checked once, and its readers share what it says: what goes on to
 * others is `copied`. One that is refused is refused each time.
 */
export function changesOf(
	id: string,
	isOriginalInitiator: boolean,
	from: { bytes: string }
): readonly AssetUpdateChange[] {
	const { bytes } = from;
	const read = readIntents.get(from);
	if (
		read?.bytes === bytes &&
		read.id === id &&
		read.isOriginalInitiator === isOriginalInitiator
	)
		return read.changes;
	const { changes } = readAssetUpdateIntent(
		id,
		isOriginalInitiator,
		Buffer.from(bytes, 'hex')
	);
	readIntents.set(from, { id, isOriginalInitiator, bytes, changes });
	return changes;
}

/** `value` once more, with objects and buffers of its own. */
export function copied<T>(value: T): T {
	if (Buffer.isBuffer(value)) return Buffer.from(value) as unknown as T;
	if (Array.isArray(value)) return value.map(copied) as unknown as T;
	if (!value || typeof value !== 'object') return value;
	return Object.fromEntries(
		Object.entries(value).map(([key, v]) => [key, copied(v)])
	) as T;
}

export function decodeAssetUpdateIntent(
	id: string,
	isOriginalInitiator: boolean,
	bytes: Buffer
): AssetUpdateChange[] {
	return readAssetUpdateIntent(id, isOriginalInitiator, bytes).changes;
}
export function encodeAssetUpdateIntent(
	id: string,
	isOriginalInitiator: boolean,
	changes: readonly AssetUpdateChange[],
	version: AssetUpdateIntentVersion = 1
): Buffer {
	const exact = stringify(id, isOriginalInitiator, changes, version);
	decodeAssetUpdateIntent(id, isOriginalInitiator, exact);
	return exact;
}
/**
 * A malformed fail as a version 1 fail (#2187 Step 3a, 3.2): its reason is
 * the 32-byte `sha256_of_onion` and the 2-byte `failure_code`, 34 bytes,
 * shorter than any BOLT 4 failure.
 */
export function malformedAsAssetUpdateFail(
	change: Extract<AssetUpdateChange, { kind: 'malformed' }>
): Extract<AssetUpdateChange, { kind: 'fail' }> {
	const code = Buffer.alloc(2);
	code.writeUInt16BE(change.failureCode);
	return {
		kind: 'fail',
		offeredBy: change.offeredBy,
		id: change.id,
		reason: Buffer.concat([change.sha256OfOnion, code])
	};
}
/**
 * The malformed fail a version 1 fail's reason carries, if any (#2187 Step
 * 3a, 3.2): exactly 34 bytes whose last two read a code with BADONION set.
 */
export function assetUpdateMalformedOf(
	reason: Buffer
): { sha256OfOnion: Buffer; failureCode: number } | undefined {
	if (reason.length !== 34) return undefined;
	const failureCode = reason.readUInt16BE(32);
	if (!(failureCode & 0x8000)) return undefined;
	return { sha256OfOnion: Buffer.from(reason.subarray(0, 32)), failureCode };
}
