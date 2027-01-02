/**
 * A final channel's exit for the time limit of a payment waits for the word of
 * the peer (#2434). The data here can be older than the peer's, as after a disk
 * was put back to an earlier day. The payment was settled long ago then, and
 * the exit is a commitment that this side has revoked since: sending it can
 * cost the channel's whole balance. The peer's channel_reestablish tells, so
 * until it was read in this run the exit goes out only once its wait is over.
 * The wait begins WAITS_AHEAD blocks before the exit is due, so that a wallet
 * that runs loses none of the blocks that its claim needs. It counts from the
 * first block at which a run asks for the payment, and the store keeps that
 * block, so that short runs of an app add up. In a wallet that was moved, or
 * put back from a copy, it waits for that word without an end.
 */
import type { SqliteStorage } from '../storage/sqlite-storage';
import type { IFinalExitWait } from './final-exit-waits';

/** The blocks that a payment waits which no time limit binds: this side sent it for itself. */
const OWN_PAYMENT = 144;
/** The blocks that any other one waits. */
const OTHER_PAYMENT = 6;
/** So long before the exit is due the wait begins. */
export const WAITS_AHEAD = OTHER_PAYMENT;
/** With this many left to its time limit the exit goes out, after one block of the wait at least. */
const LAST_BLOCKS = 12;
/** With so few left that one block more is one too many for a claim, there is only the first minute. */
const TOO_FEW = 2;
/** What a peer that is online needs to speak after a start, and to settle after its word. */
const PEER_MS = 60_000;
/** A run that has checked nothing for so long was asleep: the peer has its time anew. */
const ASLEEP_MS = 30 * PEER_MS;

/** The `metadata` row of a channel: by payment, the block that first wanted its exit. */
const ROWS = 'final-exit-wanted/';
type IRow = Record<string, number>;

/** A payment on a final channel whose time limit wants an exit. */
export interface IFinalDeadlinePayment {
	offeredBy: 'local' | 'peer';
	id: bigint;
	paymentHash: Buffer;
	cltvExpiry: number;
}

/** The block at which a wait ends that began at `from`. */
function waitEnds(from: number, limit: number | null): number {
	if (limit === null) return from + OWN_PAYMENT;
	const left = limit - from;
	return Math.max(
		left > 0 && left <= TOO_FEW ? from : from + 1,
		Math.min(from + OTHER_PAYMENT, limit - LAST_BLOCKS)
	);
}

export class FinalDeadlineWaits {
	private rows?: Map<string, IRow>;
	/** The channels that wait in this run: since when, and until which block. */
	private readonly waiting = new Map<
		string,
		{ since: number; untilHeight?: number }
	>();
	/** When this run last checked the deadlines, and since when without a gap. */
	private checkedAt = 0;
	private awakeSince = 0;

	constructor(
		private readonly on: {
			store: () => Pick<
				SqliteStorage,
				'loadMetadataByPrefix' | 'saveMetadata' | 'deleteMetadata'
			>;
			/** When the peer first spoke in this run, 0 where its word is known without that. */
			heard: (id: string) => number | undefined;
			/** Only the peer's word lets an exit go: see `finalUnproven`. */
			unproven: (id: string) => boolean;
			/** See `IChannelManagerConfig.finalPaymentLimit`. Undefined: no exit waits. */
			limit: (
				id: string,
				payment: IFinalDeadlinePayment
			) => number | null | undefined;
			/** A channel waits until this block, or for the peer alone, or waits no more. */
			waits: (id: string, until: number | 'peer' | null) => void;
			failed: (id: string, error: unknown) => void;
		}
	) {}

	private load(): Map<string, IRow> {
		if (!this.rows) {
			this.rows = new Map();
			try {
				for (const { key, value } of this.on.store().loadMetadataByPrefix(ROWS))
					this.rows.set(key.slice(ROWS.length), JSON.parse(value) as IRow);
			} catch (error) {
				this.on.failed('', error);
			}
		}
		return this.rows;
	}

	/** In memory first: a store that fails holds no exit back for good. */
	private save(id: string, row?: IRow): void {
		if (row) this.load().set(id, row);
		else this.load().delete(id);
		try {
			if (row) this.on.store().saveMetadata(ROWS + id, JSON.stringify(row));
			else this.on.store().deleteMetadata(ROWS + id);
		} catch (error) {
			this.on.failed(id, error);
		}
	}

	private ended(id: string): void {
		if (this.waiting.delete(id)) this.on.waits(id, null);
	}

	/** Whether the peer has had its time since then. A clock that was set back does not hold it up. */
	private hadTime(since: number | undefined): boolean {
		return since !== undefined && Math.abs(this.checkedAt - since) >= PEER_MS;
	}

	/** A check of the deadlines begins. `closes`: an exit of the channel was asked for, or its close is seen. */
	check(closes: (id: string) => boolean): void {
		const now = Date.now();
		if (now < this.checkedAt || now - this.checkedAt > ASLEEP_MS)
			this.awakeSince = now;
		this.checkedAt = now;
		for (const id of new Set([...this.load().keys(), ...this.waiting.keys()])) {
			if (!this.hadTime(this.on.heard(id)) && !closes(id)) continue;
			this.save(id);
			this.ended(id);
		}
	}

	/**
	 * Whether the exit that `payment` wants from block `due` on goes out at
	 * `tip`. Asked for each payment from WAITS_AHEAD blocks before that on.
	 */
	goes(
		id: string,
		payment: IFinalDeadlinePayment,
		due: number,
		tip: number
	): boolean {
		if (this.on.unproven(id)) {
			if (!this.waiting.has(id)) {
				this.waiting.set(id, { since: this.checkedAt });
				this.on.waits(id, 'peer');
			}
			return false;
		}
		const limit = this.on.limit(id, payment);
		if (limit === undefined || this.hadTime(this.on.heard(id)))
			return tip >= due;
		const name = `${payment.offeredBy}/${payment.id}`;
		const row = this.load().get(id) ?? {};
		// A height above the tip is one of another chain, and counts anew.
		const from = Math.min(row[name] ?? tip, tip);
		if (from !== row[name]) this.save(id, { ...row, [name]: from });
		const untilHeight = Math.max(due, waitEnds(from, limit));
		if (tip >= untilHeight && this.hadTime(this.awakeSince)) {
			this.ended(id);
			return true;
		}
		const last = this.waiting.get(id);
		if (!last || untilHeight < (last.untilHeight ?? Infinity)) {
			this.waiting.set(id, {
				since: last?.since ?? this.checkedAt,
				untilHeight
			});
			this.on.waits(id, untilHeight);
		}
		return false;
	}

	/** For the channel's row, while nothing closes it. */
	row(id: string): IFinalExitWait | undefined {
		const waits = this.waiting.get(id);
		return waits && this.on.heard(id) === undefined
			? { waitsFor: 'peer', ...waits }
			: undefined;
	}
}
