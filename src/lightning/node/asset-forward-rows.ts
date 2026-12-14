/**
 * #2187 Step 5a (contract section 2 with v1.1 MUST-1, MUST-2 and NIT-4): the
 * node's rows of forwards with a leg that has no `Channel` entry to keep it.
 * A channel of the private splice profile has no HTLC entries, and a plain
 * final channel none either, so what the overlay keeps on a `Channel`'s
 * entries (the ask mark, the host's terms, the outgoing leg and the ends
 * owed to the host) is kept here, one row per incoming HTLC.
 *
 * The rows live in the node's `metadata` table under
 * `asset_forward:row:<inChannelHex>:<inHtlcId>`, found by key scan: a new
 * recovery mutation type or a new column would break going back to an
 * earlier build, which never scans this prefix. Internal; not in the barrel.
 */
import type { IAssetUpdateAmount } from '../channel/asset-splice-update-provider';
import type { IAuxiliaryForwardLegResolution } from '../channel/auxiliary-forward';
import {
	MetadataLedgerStore,
	type ILedgerCodec,
	type ILedgerKeyValueStorage,
	type ILedgerRecord
} from '../storage/durable-ledger';

export const ASSET_FORWARD_LEDGER_PREFIX = 'asset_forward';

/** How the outgoing leg on a channel of the profile ended (v1.1 MUST-1). */
export type AssetForwardEnded = 'fulfilled' | 'failed' | 'never-offered';

/** The outgoing leg of a forward on a channel of the profile (section 2). */
export interface IAssetForwardOut {
	channelId: Buffer;
	htlcId: bigint;
	/** The next hop the onion named. */
	shortChannelId: Buffer;
	amountToForwardMsat: bigint;
	/** What the incoming leg was worth. */
	incomingValueMsat: bigint;
	/** The outgoing HTLC's carrier. */
	wireAmountMsat: bigint;
	allocations: IAssetUpdateAmount[];
	hostRecord?: Buffer;
	/** Written when the leg ends, whatever the hooks (v1.1 MUST-1). */
	ended?: AssetForwardEnded;
}

/**
 * The incoming leg of a forward on a channel of the profile (#2187 Step
 * 5b1, section 3 with v1.1 MUST-1 and SHOULD-1).
 */
export interface IAssetForwardIn {
	/** The incoming HTLC's carrier. */
	wireAmountMsat: bigint;
	allocations: IAssetUpdateAmount[];
	hostRecord?: Buffer;
	/** The host's worth of it, whatever the hooks (history needs it). */
	valueMsat?: bigint;
	/** Written before its fail is admitted. */
	decision?: 'fail';
	/** What this node admitted for it. */
	resolution?: 'fulfill' | 'fail';
	/** How a plain final outgoing leg ended, whatever the hooks. */
	outEnded?: AssetForwardEnded;
	/** Written with its own end, once its removal is irrevocable. */
	ended?: 'fulfilled' | 'failed';
}

/** One forward's row, by its incoming HTLC (section 2). */
export interface IAssetForwardRow extends ILedgerRecord {
	/** `<inChannelHex>:<inHtlcId>`. */
	id: string;
	state: 'open';
	paymentHash: Buffer;
	inChannelId: Buffer;
	inHtlcId: bigint;
	/** A plain final or profile inbound's ask mark. */
	ask?: { shortChannelId: Buffer; amountToForwardMsat: bigint };
	/** The host answered with terms (a host with onForwardLegResolved only). */
	taken?: { incomingValueMsat?: bigint };
	out?: IAssetForwardOut;
	in?: IAssetForwardIn;
	/** Leg ends owed to the host, one a leg for one try (v1.1 MUST-2). */
	ends?: {
		incoming?: IAuxiliaryForwardLegResolution;
		outgoing?: IAuxiliaryForwardLegResolution;
	};
}

/** The forward link key of an outgoing leg. */
export function outKeyOf(out: IAssetForwardOut): string {
	return `${out.channelId.toString('hex')}:offered-${out.htlcId}`;
}

/** A row's id. */
export function assetForwardRowId(
	inChannelId: Buffer,
	inHtlcId: bigint
): string {
	return `${inChannelId.toString('hex')}:${inHtlcId}`;
}

type Json = Record<string, unknown>;
const HEX = /^(?:[0-9a-f]{2})*$/;
const DECIMAL = /^(?:0|[1-9][0-9]*)$/;

class Unreadable extends Error {}
const fail = (): never => {
	throw new Unreadable();
};
const text = (v: unknown): string => (typeof v === 'string' ? v : fail());
const buf = (v: unknown): Buffer => {
	const s = text(v);
	return HEX.test(s) ? Buffer.from(s, 'hex') : fail();
};
const big = (v: unknown): bigint => {
	const s = text(v);
	return DECIMAL.test(s) ? BigInt(s) : fail();
};
const obj = (v: unknown): Json =>
	v !== null && typeof v === 'object' && !Array.isArray(v)
		? (v as Json)
		: fail();
const opt = <T>(v: unknown, read: (x: unknown) => T): T | undefined =>
	v === undefined ? undefined : read(v);
/** One of `values`, or absent; anything else is unreadable. */
function oneOf<T extends string>(
	...values: T[]
): (v: unknown) => T | undefined {
	return (v: unknown): T | undefined =>
		v === undefined ? undefined : values.includes(v as T) ? (v as T) : fail();
}

const encodeAllocations = (a: readonly IAssetUpdateAmount[]): Json[] =>
	a.map((x): Json => ({ assetId: x.assetId, units: x.units.toString() }));
const decodeAllocations = (v: unknown): IAssetUpdateAmount[] =>
	Array.isArray(v)
		? v.map((x): IAssetUpdateAmount => {
				const o = obj(x);
				const assetId = text(o.assetId);
				return /^[0-9a-f]{64}$/.test(assetId)
					? { assetId, units: big(o.units) }
					: fail();
		  })
		: fail();

function encodeEnd(e: IAuxiliaryForwardLegResolution): Json {
	return {
		paymentHash: e.paymentHash.toString('hex'),
		incomingChannelId: e.incomingChannelId.toString('hex'),
		incomingHtlcId: e.incomingHtlcId.toString(),
		leg: e.leg,
		...(e.channelId && { channelId: e.channelId.toString('hex') }),
		...(e.htlcId !== undefined && { htlcId: e.htlcId.toString() }),
		outcome: e.outcome,
		onChain: e.onChain,
		...(e.auxiliaryAmount !== undefined && {
			auxiliaryAmount: e.auxiliaryAmount.toString()
		}),
		...(e.allocations && { allocations: encodeAllocations(e.allocations) }),
		customRecords: [...e.customRecords].map(([type, value]): string[] => [
			type.toString(),
			value.toString('hex')
		]),
		...(e.shortChannelId && {
			shortChannelId: e.shortChannelId.toString('hex')
		}),
		...(e.valueMsat !== undefined && { valueMsat: e.valueMsat.toString() }),
		...(e.preimageRevealed && { preimageRevealed: true })
	};
}

function decodeEnd(v: unknown): IAuxiliaryForwardLegResolution {
	const o = obj(v);
	const leg = o.leg === 'incoming' || o.leg === 'outgoing' ? o.leg : fail();
	const outcome =
		o.outcome === 'fulfilled' ||
		o.outcome === 'failed' ||
		o.outcome === 'never-offered'
			? o.outcome
			: fail();
	const records = Array.isArray(o.customRecords) ? o.customRecords : fail();
	const channelId = opt(o.channelId, buf);
	const htlcId = opt(o.htlcId, big);
	const auxiliaryAmount = opt(o.auxiliaryAmount, big);
	const allocations = opt(o.allocations, decodeAllocations);
	const shortChannelId = opt(o.shortChannelId, buf);
	const valueMsat = opt(o.valueMsat, big);
	return {
		paymentHash: buf(o.paymentHash),
		incomingChannelId: buf(o.incomingChannelId),
		incomingHtlcId: big(o.incomingHtlcId),
		leg,
		...(channelId && { channelId }),
		...(htlcId !== undefined && { htlcId }),
		outcome,
		onChain: typeof o.onChain === 'boolean' ? o.onChain : fail(),
		...(auxiliaryAmount !== undefined && { auxiliaryAmount }),
		...(allocations && { allocations }),
		customRecords: new Map(
			records.map((r): [bigint, Buffer] =>
				Array.isArray(r) && r.length === 2 ? [big(r[0]), buf(r[1])] : fail()
			)
		),
		...(shortChannelId && { shortChannelId }),
		...(valueMsat !== undefined && { valueMsat }),
		...(o.preimageRevealed === true && { preimageRevealed: true as const })
	};
}

function encodeIn(i: IAssetForwardIn): Json {
	return {
		wireAmountMsat: i.wireAmountMsat.toString(),
		allocations: encodeAllocations(i.allocations),
		...(i.hostRecord && { hostRecord: i.hostRecord.toString('hex') }),
		...(i.valueMsat !== undefined && { valueMsat: i.valueMsat.toString() }),
		...(i.decision && { decision: i.decision }),
		...(i.resolution && { resolution: i.resolution }),
		...(i.outEnded && { outEnded: i.outEnded }),
		...(i.ended && { ended: i.ended })
	};
}

function decodeIn(v: unknown): IAssetForwardIn {
	const o = obj(v);
	const hostRecord = opt(o.hostRecord, buf);
	const valueMsat = opt(o.valueMsat, big);
	const decision = oneOf('fail')(o.decision);
	const resolution = oneOf('fulfill', 'fail')(o.resolution);
	const outEnded = oneOf('fulfilled', 'failed', 'never-offered')(o.outEnded);
	const ended = oneOf('fulfilled', 'failed')(o.ended);
	return {
		wireAmountMsat: big(o.wireAmountMsat),
		allocations: decodeAllocations(o.allocations),
		...(hostRecord && { hostRecord }),
		...(valueMsat !== undefined && { valueMsat }),
		...(decision && { decision }),
		...(resolution && { resolution }),
		...(outEnded && { outEnded }),
		...(ended && { ended })
	};
}

/**
 * The rows' codec: JSON with bigints as decimal strings and Buffers as hex.
 * A row decodes with every field it knows read exactly, or not at all
 * (null, which the store reports as a corrupt row); a field it does not
 * know is ignored, so a later step's fields leave an earlier build's rows
 * readable (v1.1 NIT-4).
 */
export const assetForwardCodec: ILedgerCodec<IAssetForwardRow> = {
	encode(r: IAssetForwardRow): string {
		const out = r.out;
		return JSON.stringify({
			id: r.id,
			state: r.state,
			paymentHash: r.paymentHash.toString('hex'),
			inChannelId: r.inChannelId.toString('hex'),
			inHtlcId: r.inHtlcId.toString(),
			...(r.ask && {
				ask: {
					shortChannelId: r.ask.shortChannelId.toString('hex'),
					amountToForwardMsat: r.ask.amountToForwardMsat.toString()
				}
			}),
			...(r.taken && {
				taken: {
					...(r.taken.incomingValueMsat !== undefined && {
						incomingValueMsat: r.taken.incomingValueMsat.toString()
					})
				}
			}),
			...(out && {
				out: {
					channelId: out.channelId.toString('hex'),
					htlcId: out.htlcId.toString(),
					shortChannelId: out.shortChannelId.toString('hex'),
					amountToForwardMsat: out.amountToForwardMsat.toString(),
					incomingValueMsat: out.incomingValueMsat.toString(),
					wireAmountMsat: out.wireAmountMsat.toString(),
					allocations: encodeAllocations(out.allocations),
					...(out.hostRecord && { hostRecord: out.hostRecord.toString('hex') }),
					...(out.ended && { ended: out.ended })
				}
			}),
			...(r.in && { in: encodeIn(r.in) }),
			...(r.ends &&
				(r.ends.incoming || r.ends.outgoing) && {
					ends: {
						...(r.ends.incoming && { incoming: encodeEnd(r.ends.incoming) }),
						...(r.ends.outgoing && { outgoing: encodeEnd(r.ends.outgoing) })
					}
				})
		});
	},
	decode(raw: string): IAssetForwardRow | null {
		try {
			const o = obj(JSON.parse(raw));
			const ask = opt(o.ask, obj);
			const taken = opt(o.taken, obj);
			const out = opt(o.out, obj);
			const ends = opt(o.ends, obj);
			const ended =
				out?.ended === undefined
					? undefined
					: out.ended === 'fulfilled' ||
					  out.ended === 'failed' ||
					  out.ended === 'never-offered'
					? out.ended
					: fail();
			const incoming = ends && opt(ends.incoming, decodeEnd);
			const outgoing = ends && opt(ends.outgoing, decodeEnd);
			const takenValue = taken && opt(taken.incomingValueMsat, big);
			const hostRecord = out && opt(out.hostRecord, buf);
			const inLeg = opt(o.in, decodeIn);
			return {
				id: text(o.id),
				state: o.state === 'open' ? 'open' : fail(),
				paymentHash: buf(o.paymentHash),
				inChannelId: buf(o.inChannelId),
				inHtlcId: big(o.inHtlcId),
				...(ask && {
					ask: {
						shortChannelId: buf(ask.shortChannelId),
						amountToForwardMsat: big(ask.amountToForwardMsat)
					}
				}),
				...(taken && {
					taken: {
						...(takenValue !== undefined && { incomingValueMsat: takenValue })
					}
				}),
				...(out && {
					out: {
						channelId: buf(out.channelId),
						htlcId: big(out.htlcId),
						shortChannelId: buf(out.shortChannelId),
						amountToForwardMsat: big(out.amountToForwardMsat),
						incomingValueMsat: big(out.incomingValueMsat),
						wireAmountMsat: big(out.wireAmountMsat),
						allocations: decodeAllocations(out.allocations),
						...(hostRecord && { hostRecord }),
						...(ended && { ended })
					}
				}),
				...(inLeg && { in: inLeg }),
				...((incoming || outgoing) && {
					ends: {
						...(incoming && { incoming }),
						...(outgoing && { outgoing })
					}
				})
			};
		} catch {
			return null;
		}
	}
};

/** A deep enough copy of a row that no caller shares its buffers or arrays. */
function copyRow(r: IAssetForwardRow): IAssetForwardRow {
	return assetForwardCodec.decode(assetForwardCodec.encode(r))!;
}

/**
 * The rows, in memory over the metadata store (section 2): the map changes
 * only after the store's write returns, and `put` and `delete` throw what
 * the store throws. Rows are read only once `load` returns; until then the
 * node takes no forward that needs them (v1.1 MUST-3).
 */
export class AssetForwardRows {
	private readonly store: MetadataLedgerStore<IAssetForwardRow>;
	private rows = new Map<string, IAssetForwardRow>();
	private loaded = false;

	constructor(
		storage: ILedgerKeyValueStorage,
		onCorruptRow: (key: string) => void
	) {
		this.store = new MetadataLedgerStore<IAssetForwardRow>(
			storage,
			ASSET_FORWARD_LEDGER_PREFIX,
			assetForwardCodec,
			onCorruptRow,
			{ scanRows: true }
		);
	}

	/** Read every row; throws what the store throws, and the rows stay unloaded. */
	load(): void {
		const rows = new Map<string, IAssetForwardRow>();
		for (const r of this.store.loadAll()) rows.set(r.id, r);
		this.rows = rows;
		this.loaded = true;
	}

	isLoaded(): boolean {
		return this.loaded;
	}

	get(id: string): IAssetForwardRow | undefined {
		const r = this.rows.get(id);
		return r && copyRow(r);
	}

	/**
	 * The row whose outgoing leg at `outKey` (`<channelHex>:offered-<id>`)
	 * has not ended: it holds that id (v1.1 MUST-1). An id is reused after a
	 * close, so an ended leg at the same key is another forward's.
	 */
	byOut(outKey: string): IAssetForwardRow | undefined {
		for (const r of this.rows.values())
			if (r.out && !r.out.ended && outKeyOf(r.out) === outKey)
				return copyRow(r);
		return undefined;
	}

	/** The row of a forward's incoming HTLC, when its outgoing leg is `outKey`. */
	ofLink(
		outKey: string,
		forward: { inChannelId: Buffer; inHtlcId: bigint }
	): IAssetForwardRow | undefined {
		const r = this.rows.get(
			assetForwardRowId(forward.inChannelId, forward.inHtlcId)
		);
		return r?.out && outKeyOf(r.out) === outKey ? copyRow(r) : undefined;
	}

	/** Each row as stored, for a count; never to be changed. */
	peek(): readonly Readonly<IAssetForwardRow>[] {
		return [...this.rows.values()];
	}

	put(row: IAssetForwardRow): void {
		const kept = copyRow(row);
		this.store.put(kept);
		this.rows.set(kept.id, kept);
	}

	delete(id: string): void {
		this.store.delete(id);
		this.rows.delete(id);
	}

	all(): IAssetForwardRow[] {
		return [...this.rows.values()].map(copyRow);
	}
}
