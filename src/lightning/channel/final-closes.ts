/**
 * What the chain shows of a closed final channel: which transaction closed it,
 * where each of its outputs of this side is, and whether more is to come. The
 * chain watcher's claims pass reports it, and the channel's row and the
 * balances read it. One `metadata` row for each channel keeps it, so that a
 * start has it before its first scan. Nothing on the chain is decided by it.
 */
import type { Transaction } from 'bitcoinjs-lib';
import {
	FinalCloseRead,
	type FinalClosePartKind,
	type IFinalClosePart,
	type IFinalCloseParts,
	type IFinalClosePass,
	type IFinalCloseSpend
} from '../chain/final-close';
import { IRREVOCABLE_DEPTH } from '../chain/types';
import type { ICloseStatus } from '../node/types';
import type { SqliteStorage } from '../storage/sqlite-storage';
import type { ChannelCloseReason } from './channel-state';

const ROWS = 'final-close/';
/** This deep a transaction counts as there to stay, as in the claims of an asset channel. */
const OVER_DEPTH = 6;

/**
 * What an output of a closed channel waits for. `block`: the transaction that
 * has it, or the one that spends it, is in no block. `time`: this side's claim
 * can be in a block from `fromHeight` on. `preimage`: a payment to this side
 * whose preimage it does not have. `fee`: its claim costs too much now, or
 * there is no estimate. `coin`: its claim needs a coin of the wallet. `host`:
 * the wallet host has yet to pay its units out, or to take them in. `server`:
 * the server has not taken the claim, or has not shown it. `depth`: it is home,
 * in a block that is not 6 deep.
 */
export type FinalCloseWait =
	| 'block'
	| 'time'
	| 'preimage'
	| 'fee'
	| 'coin'
	| 'host'
	| 'server'
	| 'depth';

/** An output of a closed final channel that is this side's, or may become it. */
export interface IFinalCloseOutput {
	/** Where it is now: the closing transaction, or the one that claimed a payment for this side. */
	txid: string;
	/** Absent for the units of an agreed close, whose outputs the wallet host knows. */
	vout?: number;
	valueSats: number;
	/** `sent` and `received`: a payment that was open; `penalty`: what the peer gave up with an old state. */
	kind: FinalClosePartKind;
	/** It carries units of an asset. */
	asset?: true;
	/** The address that an agreed close pays. */
	address?: string;
	/** A payment that is not decided: the peer can still take it. */
	unsettled?: true;
	/** Absent once nothing more is to come of it. */
	waitsFor?: FinalCloseWait;
	/** The first block that this side's claim can be in, while it waits for `time`. */
	fromHeight?: number;
	/** The expiry of a payment to this side, from which on the payer can take it back. */
	untilHeight?: number;
	/** The transaction that spends it. */
	spendingTxid?: string;
	/** The height of its block, or 0 in the mempool. */
	spendingHeight?: number;
	/** It is too small to pay for its own claim: it stays behind. */
	left?: true;
}

/** An output as it is kept. */
interface IPart {
	/** The output of the closing transaction that it comes from; none for the units of an agreed close. */
	from?: number;
	txid: string;
	vout?: number;
	value: number;
	kind: FinalClosePartKind;
	/** The height of the block with `txid`, or 0. */
	height: number;
	delay: number;
	/** Of a payment, until this side's second-level transaction holds it. */
	expiry?: number;
	asset?: true;
	/** An agreed close pays it out, so nothing has to claim it. */
	paid?: true;
	address?: string;
	undecided?: true;
	left?: true;
	waits?: FinalCloseRead['waits'];
	spend?: IFinalCloseSpend;
	/** Of units that an agreed close pays out: the wallet host has them. */
	imported?: true;
}

export interface IFinalClose {
	txid: string;
	/** 0 in the mempool. */
	height: number;
	/** `unknown`: a transaction that this side has no data of. */
	closer: 'local' | 'remote' | 'cooperative' | 'unknown';
	/** The outpoints that it spends, as `txid:index`. */
	spends: string[];
	/** It is an asset channel's. */
	asset?: true;
	/** A commitment that is newer than the data here (#2434). */
	later?: IFinalCloseParts['later'];
	/** Absent where this side does not know the transaction, or its balance on it. */
	parts?: IPart[];
	/** Up to which height all of it was settled, and how deep, at the last whole pass. */
	end?: { settled: number; depth: number };
}

interface IRow {
	/** Why this side closed the channel. */
	reason?: ChannelCloseReason;
	/** The reason is that of an exit. */
	exit?: true;
	close?: IFinalClose;
}

/** What an agreed close pays this side. */
export interface IFinalClosePayout {
	value: number;
	/** Absent for its units. */
	vout?: number;
	address?: string;
}

/** The height at which an output was settled, or undefined while something is to come of it. */
function settledAt(part: IPart): number | undefined {
	const { spend, height } = part;
	if (part.left) return 0;
	// Without its preimage a payment is its payer's from the expiry on.
	if (part.undecided) return part.expiry;
	const at = part.paid ? height : spend?.height ?? 0;
	const units = part.asset && (part.paid || spend?.mine);
	if (at <= 0 || (units && !(part.imported ?? spend?.imported)))
		return undefined;
	return Math.max(at, height);
}

/** The height at which the last of a close was settled, or undefined while more is to come. */
function settledHeight(close: IFinalClose): number | undefined {
	if (close.height <= 0 || !close.parts) return undefined;
	let settled = close.height;
	for (const part of close.parts) {
		const at = settledAt(part);
		if (at === undefined) return undefined;
		settled = Math.max(settled, at);
	}
	return settled;
}

/**
 * What `end` says of `close` at `tip`, given what it said before. Only a whole
 * pass makes it deeper. A lower tip takes it back.
 */
function endOf(
	close: IFinalClose,
	was: IFinalClose['end'],
	tip: number,
	whole: boolean
): Pick<IFinalClose, 'end'> {
	const settled = settledHeight(close);
	if (settled === undefined) return {};
	const depth = Math.min(
		tip - settled,
		whole ? Infinity : was?.settled === settled ? was.depth : 0
	);
	const reached = [IRREVOCABLE_DEPTH, OVER_DEPTH].find((deep) => depth >= deep);
	return reached ? { end: { settled, depth: reached } } : {};
}

/** An output for the channel's row, or undefined once it is the peer's. */
function outputOf(part: IPart, tip: number): IFinalCloseOutput | undefined {
	const { txid, vout, height, spend, kind, expiry, undecided, left } = part;
	if (undecided ? tip >= expiry! : spend && !spend.mine && spend.height > 0)
		return undefined;
	const from = Math.max(
		height + part.delay,
		kind === 'sent' && expiry !== undefined ? expiry + 1 : 0
	);
	const at = part.paid ? height : spend?.height;
	const waits = (): FinalCloseWait | undefined => {
		if (at === undefined) {
			if (height <= 0) return 'block';
			if (undecided) return 'preimage';
			return tip + 1 < from ? 'time' : part.waits ?? 'server';
		}
		if (at <= 0) return 'block';
		const deep = tip - at >= OVER_DEPTH;
		// The host is told of an agreed close once it is deep.
		if (settledAt(part) === undefined && (deep || !part.paid)) return 'host';
		return deep ? undefined : 'depth';
	};
	const waitsFor = left ? undefined : waits();
	/** It is still where the closing transaction has it, and no claim of this side takes it. */
	const open = !left && expiry !== undefined && !spend?.mine;
	return {
		txid,
		...(vout !== undefined && { vout }),
		valueSats: part.value,
		kind,
		...(part.asset && { asset: true as const }),
		...(part.address && { address: part.address }),
		...(open && (undecided || kind === 'sent') && { unsettled: true as const }),
		...(waitsFor && { waitsFor }),
		...(waitsFor === 'time' && { fromHeight: from }),
		...(open && !spend && kind === 'received' && { untilHeight: expiry }),
		...(spend && { spendingTxid: spend.txid, spendingHeight: spend.height }),
		...(left && { left })
	};
}

export class FinalCloses {
	private rows?: Map<string, IRow>;
	/** Each row as the store has it. */
	private readonly stored = new Map<string, string>();
	/** The tip of the last run, until this one has seen its own. */
	private lastTip = 0;
	/** The last tip that this run has seen. */
	private seenTip = 0;
	/** The channels whose close this run has seen: their stored row alone says nothing more. */
	private readonly heard = new Set<string>();

	constructor(
		private readonly on: {
			store: () => Pick<
				SqliteStorage,
				| 'loadMetadata'
				| 'loadMetadataByPrefix'
				| 'saveMetadata'
				| 'deleteMetadata'
			>;
			/** 0 before the first block of a run. */
			tip: () => number;
			failed: (id: string, error: unknown) => void;
		}
	) {}

	private get tip(): number {
		return this.on.tip() || this.lastTip;
	}

	private row(id: string): IRow {
		if (!this.rows) {
			this.rows = new Map();
			try {
				const store = this.on.store();
				this.lastTip = Number(store.loadMetadata('blockHeight')) || 0;
				for (const { key, value } of store.loadMetadataByPrefix(ROWS)) {
					const channel = key.slice(ROWS.length);
					this.rows.set(channel, JSON.parse(value) as IRow);
					this.stored.set(channel, value);
				}
			} catch (error) {
				this.on.failed(id, error);
			}
		}
		return this.rows.get(id) ?? {};
	}

	private save(id: string, row: IRow): void {
		this.rows!.set(id, row);
		const value = JSON.stringify(row);
		if (value === (this.stored.get(id) ?? '{}')) return;
		try {
			if (value === '{}') this.on.store().deleteMetadata(ROWS + id);
			else this.on.store().saveMetadata(ROWS + id, value);
			this.stored.set(id, value);
		} catch (error) {
			this.on.failed(id, error);
		}
	}

	/** Why this side closes the channel. An exit's reason stays. */
	because(id: string, reason: ChannelCloseReason, exit = false): void {
		const row = this.row(id);
		if (!row.exit)
			this.save(id, { ...row, reason, ...(exit && { exit: true as const }) });
	}

	reason(id: string): ChannelCloseReason | undefined {
		return this.row(id).reason;
	}

	/** The close on record as `txid`, or the one of an earlier run while this one has seen none. */
	get(id: string, txid?: string): IFinalClose | undefined {
		const { close } = this.row(id);
		return (txid ? close?.txid === txid : !this.heard.has(id))
			? close
			: undefined;
	}

	/**
	 * A new tip. One below the last takes back the ends that it does not reach,
	 * and blocks alone do not bring them again: only a whole pass does. The
	 * first one of a run can be below that of the run before.
	 */
	atTip(tip: number): void {
		const risen = !!this.seenTip && tip >= this.seenTip;
		this.seenTip = tip;
		if (risen) return;
		this.row('');
		for (const [id, row] of this.rows!) {
			if (!row.close?.end) continue;
			const { end, ...close } = row.close;
			if (tip - end.settled < end.depth)
				this.save(id, {
					...row,
					close: { ...close, ...endOf(close, end, tip, false) }
				});
		}
	}

	/** The close on record does not spend `funding`, a txid or an outpoint, any more. */
	forget(id: string, funding: string): void {
		const { close, ...row } = this.row(id);
		if (close?.spends.some((spend) => (spend + ':').startsWith(funding + ':')))
			this.save(id, row);
	}

	/** A claims pass over `tx`, which closed the channel. */
	begin(
		id: string,
		tx: Transaction,
		seen: Pick<IFinalClose, 'height' | 'closer' | 'spends' | 'later'> & {
			asset: boolean;
			/** The outputs that this side may have to claim. */
			parts?: readonly IFinalClosePart[];
			/** What an agreed close pays this side, asked once. */
			paid?: () => readonly IFinalClosePayout[];
			/** Whether the wallet host has the units of an agreed close. */
			imported?: () => boolean;
		}
	): IFinalClosePass {
		const { height, closer, spends } = seen;
		const txid = tx.getId();
		const last = this.get(id, txid);
		this.heard.add(id);
		const reads = (seen.parts ?? []).map(
			(part) =>
				new FinalCloseRead(part, tx, height, (at, index) => {
					const was = last?.parts?.find(
						(p) => p.txid === at && p.vout === index
					);
					if (was || at !== txid) return was?.spend && { ...was.spend };
					// The spend that holds it now.
					const now = last?.parts?.find(({ from }) => from === index);
					return (
						now && {
							txid: now.txid,
							height: now.height,
							mine: closer === 'local'
						}
					);
				})
		);
		const units = (part: IPart): boolean => !!part.paid && !!part.asset;
		const paid = (
			seen.paid
				? last?.parts?.filter((part) => part.paid) ??
				  seen.paid().map(
						({ value, vout, address }): IPart => ({
							...(vout !== undefined ? { from: vout, vout } : { asset: true }),
							txid,
							value,
							kind: 'balance',
							height,
							delay: 0,
							paid: true,
							...(address && { address })
						})
				  )
				: []
		).map(
			(part): IPart => ({
				...part,
				height,
				...(units(part) &&
					!part.imported &&
					seen.imported!() && { imported: true })
			})
		);
		const partOf = (read: FinalCloseRead): IPart => {
			const { part } = read;
			const says = (left: boolean | undefined): Partial<IPart> => ({
				...(part.undecided && { undecided: true }),
				...(left && { left: true })
			});
			const was = last?.parts?.find(({ from }) => from === part.outputIndex);
			if (was && !read.answered) {
				// Without an answer it stays where the last pass left it.
				const { undecided: _undecided, left, ...rest } = was;
				return was.txid === txid
					? { ...rest, ...says(part.left), height }
					: { ...rest, ...says(left) };
			}
			const at = read.last;
			const { outputIndex, delay, expiry } = at.part;
			return {
				from: part.outputIndex,
				txid: at.source.getId(),
				vout: outputIndex,
				value: at.source.outs[outputIndex].value,
				kind: part.kind,
				height: at.height,
				delay,
				...(expiry !== undefined && { expiry }),
				...(part.asset && { asset: true }),
				...says(at.part.left),
				...(at.waits && { waits: at.waits }),
				...(at.spend && { spend: at.spend })
			};
		};
		/** Keeps what the pass has read so far, and `whole`, all that there is. */
		const keep = (whole: boolean): IFinalClose => {
			const close: IFinalClose = {
				txid,
				height,
				closer,
				spends: [...spends],
				...(seen.asset && { asset: true }),
				...(seen.later && { later: seen.later }),
				...((seen.parts || seen.paid) && {
					parts: [...reads.map(partOf), ...paid]
				})
			};
			Object.assign(close, endOf(close, last?.end, this.tip, whole));
			this.save(id, { ...this.row(id), close });
			return close;
		};
		// Settled for good, it is not read any more.
		if (keep(false).end?.depth === IRREVOCABLE_DEPTH)
			return {
				reads: reads.filter(({ open }) => !open),
				over: true,
				end: (): void => undefined
			};
		return {
			reads,
			end: (whole): void => {
				try {
					// Meanwhile a read may have found the funding unspent.
					if (this.row(id).close?.txid === txid)
						keep(whole && reads.every((read) => read.whole));
				} catch (error) {
					this.on.failed(id, error);
				}
			}
		};
	}

	/** The wallet host has the units that the agreed close `txid` pays this side. */
	imported(id: string, txid: string): void {
		const row = this.row(id);
		if (row.close?.txid !== txid) return;
		const parts = row.close.parts?.map((part) =>
			part.paid && part.asset ? { ...part, imported: true as const } : part
		);
		const close = { ...row.close, ...(parts && { parts }) };
		// An agreed close has nothing else that a pass would read.
		Object.assign(close, endOf(close, close.end, this.tip, true));
		this.save(id, { ...row, close });
	}

	/** How far `close` is, for the channel's row. */
	progress(
		close: IFinalClose
	): Pick<
		ICloseStatus,
		| 'resolution'
		| 'over'
		| 'fundsAvailableHeight'
		| 'outputs'
		| 'unknownPayments'
	> {
		const { tip } = this;
		const { height, parts, closer, end, later } = close;
		const deep = (depth: number): boolean =>
			!!end && end.depth >= depth && tip - end.settled >= depth;
		const own =
			closer === 'local' && height > 0
				? parts?.find(({ kind, left }) => kind === 'balance' && !left)
				: undefined;
		return {
			resolution:
				height <= 0
					? 'pending'
					: deep(IRREVOCABLE_DEPTH)
					? 'resolved'
					: 'sweeping',
			...(own && { fundsAvailableHeight: height + own.delay }),
			...(parts && {
				outputs: parts.flatMap((part) => outputOf(part, tip) ?? [])
			}),
			...(later?.unknownPayments && {
				unknownPayments: later.unknownPayments
			}),
			over: deep(OVER_DEPTH)
		};
	}
}
