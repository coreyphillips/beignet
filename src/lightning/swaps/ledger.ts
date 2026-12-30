/**
 * Swap ledger (issue #737, phase 2): the durable record of every swap a
 * provider has quoted, funded, paid, claimed or refunded, with its lifecycle
 * as compare-and-swap transitions on a DurableLedger row.
 *
 * Identity. A swap id is derived from the requesting peer and the payment
 * hash (keys.ts); the hash is an index, never the key.
 *
 * Reverse swap lifecycle (client pays Lightning, provider funds the chain):
 *
 *   CREATED -> HELD -> FUNDING -> FUNDING_BROADCAST -> FUNDED -> CLAIMED -> SETTLED
 *   FUNDED -> REFUND_PENDING -> REFUNDED          (nobody claimed; hold cancelled
 *                                                  only after REFUNDED)
 *   FUNDING_BROADCAST | REFUND_PENDING -> CLAIMED  (a claim at any depth wins)
 *   CREATED | HELD -> CANCELLED                    (nothing left the wallet)
 *   FUNDING -> FAILED                              (no transaction could be built,
 *                                                  or the hold went before any
 *                                                  bytes were signed)
 *   FUNDING | FUNDING_BROADCAST | FUNDED | REFUND_PENDING | CLAIMED -> EXPOSED
 *                                                  (the Lightning side was cancelled
 *                                                  under us; funds are, or may
 *                                                  be, on chain: signed bytes
 *                                                  whose broadcast threw count)
 *   EXPOSED -> FAILED                              (the funding never confirmed
 *                                                  and the refund height passed:
 *                                                  an input was spent elsewhere,
 *                                                  or the operator cancelled a
 *                                                  stranded row)
 *
 * Submarine swap lifecycle (client funds the chain, provider pays Lightning,
 * issue #743):
 *
 *   CREATED -> FUNDING_SEEN -> FUNDED -> PAYING -> PREIMAGE_KNOWN
 *           -> CLAIM_BROADCAST -> CLAIM_CONFIRMED
 *   PAYING -> PAYMENT_UNRESOLVED -> PREIMAGE_KNOWN | PAYMENT_FAILED
 *   PAYING -> PAYMENT_FAILED
 *   PAYMENT_FAILED -> PREIMAGE_KNOWN            (a late success is a success:
 *                                                  the preimage rides the move)
 *   FUNDING_SEEN | FUNDED -> FUNDING_LOST -> FUNDING_SEEN
 *   CREATED | FUNDING_SEEN | FUNDED | FUNDING_LOST -> CANCELLED
 *                                                  (nothing was paid)
 *   CREATED | FUNDING_SEEN | FUNDED -> FAILED       (the invoice expired or the
 *                                                  ceiling no longer fits
 *                                                  before anything was paid)
 *   PAYING | PAYMENT_UNRESOLVED | PREIMAGE_KNOWN | CLAIM_BROADCAST -> EXPOSED
 *                                                  (a payment is out while the
 *                                                  contract is not claimable:
 *                                                  the funding vanished, a
 *                                                  foreign spend confirmed, or,
 *                                                  from claimSafetyBlocks before
 *                                                  the refund height on, the
 *                                                  server refuses the
 *                                                  contract's history)
 *   EXPOSED -> CLAIM_BROADCAST | PAYMENT_FAILED    (the funding came back, or
 *                                                  every HTLC failed and
 *                                                  nothing was lost)
 *
 * Rules inherited from the held-forward ledger: durable write before memory,
 * every arrow a CAS, rehydrate before serve. Two rules of this ledger's own:
 * a preimage, once recorded, is never removed by any transition, and no
 * private key is ever stored (keys.ts re-derives them).
 */

import type {
	IDurableLedgerStore,
	ILedgerCodec,
	ILedgerRecord,
	ILedgerTransitionResult
} from '../storage/durable-ledger';
import { DurableLedger } from '../storage/durable-ledger';

export type SwapDirection = 'reverse' | 'submarine';

export type ReverseSwapState =
	| 'CREATED'
	| 'HELD'
	| 'FUNDING'
	| 'FUNDING_BROADCAST'
	| 'FUNDED'
	| 'CLAIMED'
	| 'SETTLED'
	| 'REFUND_PENDING'
	| 'REFUNDED'
	| 'EXPOSED'
	| 'CANCELLED'
	| 'FAILED';

export type SubmarineSwapState =
	| 'CREATED'
	| 'FUNDING_SEEN'
	| 'FUNDED'
	| 'FUNDING_LOST'
	| 'PAYING'
	| 'PAYMENT_UNRESOLVED'
	| 'PREIMAGE_KNOWN'
	| 'CLAIM_BROADCAST'
	| 'CLAIM_CONFIRMED'
	| 'PAYMENT_FAILED'
	| 'EXPOSED'
	| 'CANCELLED'
	| 'FAILED';

export type SwapState = ReverseSwapState | SubmarineSwapState;

export type SwapResolutionKind = 'claim' | 'refund' | 'unknown';
export type SwapPreimageSource =
	| 'onchain-claim'
	| 'lightning'
	| 'peer'
	| 'other';

/** A recorded spend of the swap output, with what the chain last said about it. */
export interface ISwapResolutionRecord {
	kind: SwapResolutionKind;
	txid: string;
	/** Raw transaction, when we built it ourselves. */
	txHex?: string;
	/** Confirmation height; absent while in the mempool. */
	height?: number;
	confirmations: number;
	/** False until the chain has been asked about it since the last restart. */
	verifiedThisSession: boolean;
}

/**
 * One swap. Bigints travel as decimal strings and buffers as hex so the row
 * is plain JSON. Fields are grouped by the phase that writes them; a phase
 * never rewrites an earlier phase's facts.
 */
export interface ISwapRecord extends ILedgerRecord {
	/** Swap id hex (keys.ts deriveSwapId). */
	id: string;
	state: SwapState;
	direction: SwapDirection;
	peerNodeIdHex: string;
	/** Index only: parts of one payment share it. */
	paymentHashHex: string;
	/** Contract terms; the on-chain roles are independent of direction. */
	claimPubkeyHex: string;
	refundPubkeyHex: string;
	refundHeight: number;
	outputScriptHex: string;
	address: string;
	network: 'bitcoin' | 'testnet' | 'regtest' | 'signet';
	/** Amounts, decimal strings. */
	onchainSat: string;
	invoiceMsat: string;
	totalFeeSat: string;
	minerFeeSat: string;
	/**
	 * Reverse: the funding rate, sat/vB, `minerFeeSat` was quoted at. The
	 * funding builds at it when no estimate is available (issue #2249).
	 * Absent on a row written before it was kept.
	 */
	quotedFeeRateSatPerVbyte?: number;
	createdAt: number;
	createdHeight: number;
	updatedAt: number;
	/** Invoice facts (reverse: ours; submarine: the client's). */
	bolt11?: string;
	invoiceExpiresAt?: number;
	/** Reverse: the admitted held set. */
	heldAt?: number;
	heldHeight?: number;
	/** The earliest height the node's own sweeper may cancel the hold at. */
	cancellationHeight?: number;
	/** Funding, once known. `fundingTxHex` only when we built it. */
	fundingAttempts: number;
	fundingTxHex?: string;
	fundingTxid?: string;
	fundingVout?: number;
	fundingValueSat?: string;
	/**
	 * Set BEFORE the first broadcast is attempted. Absent on a row with
	 * bytes, the bytes never left this process: a hold cancel may fail the
	 * swap and release the inputs. Present, they may be out (a broadcast
	 * that threw can have relayed), so the row is exposed and watched.
	 */
	fundingBroadcastAttemptedAt?: number;
	fundingBroadcastAt?: number;
	fundingHeight?: number;
	/**
	 * Submarine: the outgoing payment. `paymentDispatchedAt` is written in
	 * the same CAS that moves the row to PAYING, BEFORE the payment call: a
	 * PAYING row whose node has no payment record and no HTLC never
	 * dispatched, and may be re-dispatched once after the checks are redone.
	 */
	paymentDispatchedAt?: number;
	paymentDispatchedHeight?: number;
	/** Dispatch calls made for this row, counting the one before a crash. */
	paymentDispatchAttempts?: number;
	/** The absolute expiry ceiling every HTLC of the payment was bound by. */
	paymentMaxCltvExpiryHeight?: number;
	paymentMaxFeeMsat?: string;
	/** Height the row moved to PAYMENT_UNRESOLVED at. */
	paymentUnresolvedSince?: number;
	/** Submarine: our claim. Persisted before the first broadcast attempt. */
	claimTxHex?: string;
	claimTxid?: string;
	claimFeeSat?: string;
	/** Set BEFORE the first broadcast; status hands out the claim only after. */
	claimBroadcastAttemptedAt?: number;
	claimBroadcastHeight?: number;
	claimBumps?: number;
	/** Submarine: when the funding was last seen gone. */
	fundingLostAt?: number;
	/**
	 * Reverse, EXPOSED: the height this process first saw the funding absent
	 * past the refund height and resolution margin. Licenses the operator
	 * cancel; cleared when the funding reappears and on reload.
	 */
	strandedHeight?: number;
	/** Refund (reverse: ours) bookkeeping. */
	refundTxHex?: string;
	refundTxid?: string;
	refundFeeSat?: string;
	refundBroadcastHeight?: number;
	refundBumps: number;
	/** The winning spend as last observed. */
	resolution?: ISwapResolutionRecord;
	/** Any hash-matching preimage from any source; kept as long as the row. */
	preimageHex?: string;
	preimageSource?: SwapPreimageSource;
	settledAt?: number;
	/** Set once nothing of the hold is left parked. */
	holdCancelledAt?: number;
	/** Set alone while a cancel is still owed. */
	holdCancelReason?: string;
	failureReason?: string;
	lastError?: string;
}

export const SWAP_LEDGER_PREFIX = 'swap';

const REVERSE_STATES: readonly ReverseSwapState[] = [
	'CREATED',
	'HELD',
	'FUNDING',
	'FUNDING_BROADCAST',
	'FUNDED',
	'CLAIMED',
	'SETTLED',
	'REFUND_PENDING',
	'REFUNDED',
	'EXPOSED',
	'CANCELLED',
	'FAILED'
];

const SUBMARINE_STATES: readonly SubmarineSwapState[] = [
	'CREATED',
	'FUNDING_SEEN',
	'FUNDED',
	'FUNDING_LOST',
	'PAYING',
	'PAYMENT_UNRESOLVED',
	'PREIMAGE_KNOWN',
	'CLAIM_BROADCAST',
	'CLAIM_CONFIRMED',
	'PAYMENT_FAILED',
	'EXPOSED',
	'CANCELLED',
	'FAILED'
];

const TERMINAL_STATES: ReadonlySet<SwapState> = new Set<SwapState>([
	'SETTLED',
	'REFUNDED',
	'CANCELLED',
	'FAILED',
	'CLAIM_CONFIRMED',
	'PAYMENT_FAILED'
]);

/** Legal arrows per direction: from -> the states it may move to. */
const REVERSE_TRANSITIONS: Readonly<
	Record<ReverseSwapState, readonly ReverseSwapState[]>
> = {
	CREATED: ['HELD', 'CANCELLED', 'FAILED'],
	HELD: ['FUNDING', 'CANCELLED', 'FAILED'],
	FUNDING: ['FUNDING_BROADCAST', 'FAILED', 'EXPOSED'],
	FUNDING_BROADCAST: ['FUNDED', 'CLAIMED', 'EXPOSED'],
	FUNDED: ['CLAIMED', 'REFUND_PENDING', 'EXPOSED'],
	CLAIMED: ['SETTLED', 'EXPOSED'],
	REFUND_PENDING: ['CLAIMED', 'REFUNDED', 'EXPOSED'],
	EXPOSED: ['FAILED'],
	SETTLED: [],
	REFUNDED: [],
	CANCELLED: [],
	FAILED: []
};

const SUBMARINE_TRANSITIONS: Readonly<
	Record<SubmarineSwapState, readonly SubmarineSwapState[]>
> = {
	CREATED: ['FUNDING_SEEN', 'CANCELLED', 'FAILED'],
	FUNDING_SEEN: ['FUNDED', 'FUNDING_LOST', 'CANCELLED', 'FAILED'],
	FUNDED: ['PAYING', 'FUNDING_LOST', 'CANCELLED', 'FAILED'],
	FUNDING_LOST: ['FUNDING_SEEN', 'CANCELLED'],
	PAYING: ['PREIMAGE_KNOWN', 'PAYMENT_UNRESOLVED', 'PAYMENT_FAILED', 'EXPOSED'],
	PAYMENT_UNRESOLVED: ['PREIMAGE_KNOWN', 'PAYMENT_FAILED', 'EXPOSED'],
	PREIMAGE_KNOWN: ['CLAIM_BROADCAST', 'EXPOSED'],
	CLAIM_BROADCAST: ['CLAIM_CONFIRMED', 'EXPOSED'],
	EXPOSED: ['CLAIM_BROADCAST', 'PAYMENT_FAILED'],
	CLAIM_CONFIRMED: [],
	// Terminal for the block loop, yet a preimage learned late (an on-chain
	// claim downstream, a fulfil after the record was failed) still promotes
	// the row: the move carries the preimage, since recordPreimage refuses
	// terminal rows.
	PAYMENT_FAILED: ['PREIMAGE_KNOWN'],
	CANCELLED: [],
	FAILED: []
};

export function isTerminalSwapState(state: SwapState): boolean {
	return TERMINAL_STATES.has(state);
}

export function swapStatesFor(direction: SwapDirection): readonly SwapState[] {
	return direction === 'reverse' ? REVERSE_STATES : SUBMARINE_STATES;
}

/** The states a swap of this direction may move to `to` from. */
export function swapSourcesFor(
	direction: SwapDirection,
	to: SwapState
): SwapState[] {
	const table: Readonly<Record<string, readonly SwapState[]>> =
		direction === 'reverse' ? REVERSE_TRANSITIONS : SUBMARINE_TRANSITIONS;
	return Object.keys(table).filter((from) =>
		table[from].includes(to)
	) as SwapState[];
}

/**
 * Whether a swap's principal is at risk right now: reverse rows from HELD
 * onward (our coins are or will be locked) until a resolution has met
 * policy, submarine rows from PAYING onward (a Lightning payment is out).
 * EXPOSED, in either direction, stays on the books until a resolution
 * verified in THIS process has reached policy depth.
 */
export function isSwapExposure(
	record: ISwapRecord,
	resolutionConfirmations = 1
): boolean {
	if (isTerminalSwapState(record.state)) return false;
	if (record.state === 'EXPOSED') {
		// Only a resolution verified in THIS process, at the configured
		// depth, takes the principal off the books: a reloaded flag is
		// history, and one confirmation is not policy depth. For a submarine
		// row that verified resolution is a realised loss or a refund that
		// beat us, no longer principal at risk.
		return !(
			record.resolution &&
			record.resolution.verifiedThisSession &&
			record.resolution.confirmations >= Math.max(1, resolutionConfirmations)
		);
	}
	if (record.direction === 'reverse') {
		return record.state !== 'CREATED';
	}
	return (
		record.state === 'PAYING' ||
		record.state === 'PAYMENT_UNRESOLVED' ||
		record.state === 'PREIMAGE_KNOWN' ||
		record.state === 'CLAIM_BROADCAST'
	);
}

/**
 * The depth of an EXPOSED row's resolution verified in this process, when
 * isSwapExposure counts the row only under a deeper policy. Every other
 * row counts at every depth or at none.
 */
function resolvedDepth(record: ISwapRecord): number | undefined {
	const resolution = record.resolution;
	if (record.state !== 'EXPOSED' || !resolution?.verifiedThisSession) {
		return undefined;
	}
	return resolution.confirmations >= 1 ? resolution.confirmations : undefined;
}

function addToIndex<K>(index: Map<K, Set<string>>, key: K, id: string): void {
	const ids = index.get(key);
	if (ids) ids.add(id);
	else index.set(key, new Set([id]));
}

function dropFromIndex<K>(
	index: Map<K, Set<string>>,
	key: K,
	id: string
): void {
	const ids = index.get(key);
	if (!ids) return;
	ids.delete(id);
	if (ids.size === 0) index.delete(key);
}

const HEX64 = /^[0-9a-f]{64}$/;

function isDecimal(value: unknown): boolean {
	return typeof value === 'string' && /^[0-9]+$/.test(value);
}

export const swapCodec: ILedgerCodec<ISwapRecord> = {
	encode: (record) => JSON.stringify(record),
	decode: (raw) => {
		try {
			const parsed = JSON.parse(raw) as Partial<ISwapRecord>;
			if (
				typeof parsed.id !== 'string' ||
				!parsed.id ||
				(parsed.direction !== 'reverse' && parsed.direction !== 'submarine') ||
				!swapStatesFor(parsed.direction).includes(parsed.state as SwapState) ||
				typeof parsed.peerNodeIdHex !== 'string' ||
				typeof parsed.paymentHashHex !== 'string' ||
				!HEX64.test(parsed.paymentHashHex) ||
				typeof parsed.claimPubkeyHex !== 'string' ||
				typeof parsed.refundPubkeyHex !== 'string' ||
				!Number.isSafeInteger(parsed.refundHeight) ||
				typeof parsed.outputScriptHex !== 'string' ||
				typeof parsed.address !== 'string' ||
				typeof parsed.network !== 'string' ||
				!isDecimal(parsed.onchainSat) ||
				!isDecimal(parsed.invoiceMsat) ||
				!isDecimal(parsed.totalFeeSat) ||
				!isDecimal(parsed.minerFeeSat) ||
				typeof parsed.createdAt !== 'number' ||
				typeof parsed.createdHeight !== 'number' ||
				typeof parsed.fundingAttempts !== 'number' ||
				typeof parsed.refundBumps !== 'number'
			) {
				return null;
			}
			if (
				parsed.preimageHex !== undefined &&
				(typeof parsed.preimageHex !== 'string' ||
					!HEX64.test(parsed.preimageHex))
			) {
				return null;
			}
			// A resolution read back from storage was verified by an earlier
			// process against a chain that may have moved: it counts again
			// only once this one has observed it.
			if (parsed.resolution) {
				parsed.resolution = {
					...parsed.resolution,
					verifiedThisSession: false
				};
			}
			// Same for an absent funding: the operator cancel waits for this
			// process to look again.
			delete parsed.strandedHeight;
			return parsed as ISwapRecord;
		} catch {
			return null;
		}
	}
};

export type SwapTransition = ILedgerTransitionResult<ISwapRecord>;

/** Fields a caller supplies to open a record; the ledger fills the rest. */
export type ISwapRecordInput = Omit<
	ISwapRecord,
	'state' | 'updatedAt' | 'fundingAttempts' | 'refundBumps'
> &
	Partial<Pick<ISwapRecord, 'fundingAttempts' | 'refundBumps'>>;

/** Live exposure over a set of records. */
export interface ISwapExposureSummary {
	/** Unresolved rows of any state. */
	count: number;
	/** Rows whose principal is at risk (isSwapExposure). */
	exposedCount: number;
	/** Sum of onchainSat over exposed rows. */
	exposedSat: bigint;
}

export class SwapLedger {
	private readonly ledger: DurableLedger<ISwapRecord>;
	// Ids only, kept in step with every applied write, so the lookups a
	// peer's quote or create triggers never copy the whole ledger.
	private readonly idsByHash = new Map<string, Set<string>>();
	private readonly createdIdsByPeer = new Map<string, Set<string>>();
	private readonly idsByState = new Map<string, Set<string>>();
	private readonly atRiskIds = new Set<string>();
	// Resolved EXPOSED rows stay EXPOSED for good. Keyed by depth, a policy
	// reads only the ones still shallower than it.
	private readonly resolvedIdsByDepth = new Map<number, Set<string>>();

	constructor(store: IDurableLedgerStore<ISwapRecord>) {
		this.ledger = new DurableLedger(store);
	}

	rehydrate(): number {
		const count = this.ledger.rehydrate();
		this.idsByHash.clear();
		this.createdIdsByPeer.clear();
		this.idsByState.clear();
		this.atRiskIds.clear();
		this.resolvedIdsByDepth.clear();
		for (const record of this.ledger.list()) this.track(undefined, record);
		return count;
	}

	isRehydrated(): boolean {
		return this.ledger.isRehydrated();
	}

	get(swapIdHex: string): ISwapRecord | undefined {
		return this.ledger.get(swapIdHex);
	}

	list(): ISwapRecord[] {
		return this.ledger.list();
	}

	unresolved(): ISwapRecord[] {
		return this.ledger.find((r) => !isTerminalSwapState(r.state));
	}

	byPaymentHash(paymentHashHex: string): ISwapRecord[] {
		return this.copies(this.idsByHash.get(paymentHashHex));
	}

	/**
	 * Every row isSwapExposure counts at this depth: what admission judges
	 * against. A row joins only after passing admission, so the set follows
	 * the exposure caps, not the length of the ledger's history.
	 */
	atRisk(resolutionConfirmations = 1): ISwapRecord[] {
		const out = this.copies(this.atRiskIds);
		for (let depth = 1; depth < resolutionConfirmations; depth++) {
			out.push(...this.copies(this.resolvedIdsByDepth.get(depth)));
		}
		return out;
	}

	/** CREATED rows the peer opened, of one direction or of both. */
	createdCount(peerNodeIdHex: string, direction?: SwapDirection): number {
		const ids = this.createdIdsByPeer.get(peerNodeIdHex);
		if (!ids) return 0;
		if (!direction) return ids.size;
		let count = 0;
		for (const id of ids) {
			if (this.ledger.get(id)?.direction === direction) count++;
		}
		return count;
	}

	/** Rows of one direction in any of these states, across every peer. */
	countInStates(
		direction: SwapDirection,
		states: readonly SwapState[]
	): number {
		let count = 0;
		for (const state of states) {
			count += this.idsByState.get(`${direction}:${state}`)?.size ?? 0;
		}
		return count;
	}

	/**
	 * Terminal rows of one direction the chain is `retentionBlocks` past,
	 * counting from the refund height or, when later, the height the
	 * resolution confirmed at. PAYMENT_FAILED counts as terminal here: every
	 * HTLC already failed, and this far past the refund height a claim on a
	 * late preimage would only race the client's refund.
	 */
	pastRetention(
		direction: SwapDirection,
		height: number,
		retentionBlocks: number
	): ISwapRecord[] {
		const out: ISwapRecord[] = [];
		for (const state of TERMINAL_STATES) {
			for (const record of this.copies(
				this.idsByState.get(`${direction}:${state}`)
			)) {
				const ended = Math.max(
					record.refundHeight,
					record.resolution?.height ?? 0
				);
				if (height >= ended + retentionBlocks) out.push(record);
			}
		}
		return out;
	}

	byFundingOutpoint(txid: string, vout: number): ISwapRecord | undefined {
		return this.ledger.find(
			(r) => r.fundingTxid === txid && r.fundingVout === vout
		)[0];
	}

	static exposure(
		records: readonly ISwapRecord[],
		resolutionConfirmations = 1
	): ISwapExposureSummary {
		let count = 0;
		let exposedCount = 0;
		let exposedSat = 0n;
		for (const r of records) {
			if (isTerminalSwapState(r.state)) continue;
			count++;
			if (isSwapExposure(r, resolutionConfirmations)) {
				exposedCount++;
				exposedSat += BigInt(r.onchainSat);
			}
		}
		return { count, exposedCount, exposedSat };
	}

	/**
	 * Open a record in CREATED. Idempotent on the id: a repeat is `stale`
	 * with the existing row, never an overwrite.
	 */
	insert(input: ISwapRecordInput): SwapTransition {
		const now = Date.now();
		const result = this.ledger.insert({
			...input,
			state: 'CREATED',
			fundingAttempts: input.fundingAttempts ?? 0,
			refundBumps: input.refundBumps ?? 0,
			updatedAt: now
		});
		if (result.outcome === 'applied') this.track(undefined, result.record);
		return result;
	}

	/**
	 * Move a record to `to` along a legal arrow for its direction. The CAS
	 * runs against every state that may reach `to`; a record anywhere else
	 * is `stale`, which is how a late worker learns it lost.
	 */
	move(
		swapIdHex: string,
		to: SwapState,
		patch: Partial<ISwapRecord> = {}
	): SwapTransition {
		if (!this.ledger.isRehydrated()) return { outcome: 'not_rehydrated' };
		const current = this.ledger.get(swapIdHex);
		if (!current) return { outcome: 'missing' };
		const from = swapSourcesFor(current.direction, to);
		if (from.length === 0) {
			return { outcome: 'stale', record: current, actualState: current.state };
		}
		return this.tracked(
			current,
			this.ledger.transition(swapIdHex, from, to, {
				...this.withoutPreimageRemoval(current, patch),
				updatedAt: Date.now()
			})
		);
	}

	/**
	 * Update bookkeeping without changing state: invoice details, funding
	 * transaction bytes, refund bumps, resolution observations.
	 */
	patch(swapIdHex: string, patch: Partial<ISwapRecord>): SwapTransition {
		if (!this.ledger.isRehydrated()) return { outcome: 'not_rehydrated' };
		const current = this.ledger.get(swapIdHex);
		if (!current) return { outcome: 'missing' };
		return this.tracked(
			current,
			this.ledger.transition(swapIdHex, [current.state], current.state, {
				...this.withoutPreimageRemoval(current, patch),
				updatedAt: Date.now()
			})
		);
	}

	/**
	 * Record a hash-matching preimage from any source, in any non-terminal
	 * state (and, deliberately, in EXPOSED). Write once: a later source never
	 * replaces an earlier one, though the call still reports `applied`.
	 */
	recordPreimage(
		swapIdHex: string,
		preimageHex: string,
		source: SwapPreimageSource
	): SwapTransition {
		if (!this.ledger.isRehydrated()) return { outcome: 'not_rehydrated' };
		const current = this.ledger.get(swapIdHex);
		if (!current) return { outcome: 'missing' };
		if (isTerminalSwapState(current.state)) {
			return { outcome: 'stale', record: current, actualState: current.state };
		}
		if (current.preimageHex) return { outcome: 'applied', record: current };
		return this.tracked(
			current,
			this.ledger.transition(swapIdHex, [current.state], current.state, {
				preimageHex,
				preimageSource: source,
				updatedAt: Date.now()
			})
		);
	}

	/** Drop a terminal record. Refuses anything still unresolved. */
	forget(swapIdHex: string): boolean {
		const current = this.ledger.get(swapIdHex);
		if (!current || !isTerminalSwapState(current.state)) return false;
		if (!this.ledger.remove(swapIdHex)) return false;
		this.track(current, undefined);
		return true;
	}

	/**
	 * Drop terminal records in one store transaction. Refuses the lot when
	 * any is missing or unresolved.
	 */
	forgetAll(swapIdHexes: readonly string[]): boolean {
		const rows: ISwapRecord[] = [];
		for (const id of new Set(swapIdHexes)) {
			const row = this.ledger.get(id);
			if (!row || !isTerminalSwapState(row.state)) return false;
			rows.push(row);
		}
		if (!this.ledger.removeSet(rows.map((r) => r.id))) return false;
		for (const row of rows) this.track(row, undefined);
		return true;
	}

	private tracked(before: ISwapRecord, result: SwapTransition): SwapTransition {
		if (result.outcome === 'applied') this.track(before, result.record);
		return result;
	}

	/** Move one row's ids from what it was to what it is now. */
	private track(before?: ISwapRecord, after?: ISwapRecord): void {
		const id = (after ?? before)!.id;
		// Left alone when unchanged, so byPaymentHash keeps insertion order.
		if (before?.paymentHashHex !== after?.paymentHashHex) {
			if (before) dropFromIndex(this.idsByHash, before.paymentHashHex, id);
			if (after) addToIndex(this.idsByHash, after.paymentHashHex, id);
		}
		if (before?.state === 'CREATED') {
			dropFromIndex(this.createdIdsByPeer, before.peerNodeIdHex, id);
		}
		if (after?.state === 'CREATED') {
			addToIndex(this.createdIdsByPeer, after.peerNodeIdHex, id);
		}
		const beforeState = before && `${before.direction}:${before.state}`;
		const afterState = after && `${after.direction}:${after.state}`;
		if (beforeState !== afterState) {
			if (beforeState) dropFromIndex(this.idsByState, beforeState, id);
			if (afterState) addToIndex(this.idsByState, afterState, id);
		}
		const beforeDepth = before && resolvedDepth(before);
		const afterDepth = after && resolvedDepth(after);
		if (beforeDepth !== afterDepth) {
			if (beforeDepth) dropFromIndex(this.resolvedIdsByDepth, beforeDepth, id);
			if (afterDepth) addToIndex(this.resolvedIdsByDepth, afterDepth, id);
		}
		// At depth 1 a row with a resolved depth no longer counts, so these
		// are the rows every depth counts.
		if (after && isSwapExposure(after)) this.atRiskIds.add(id);
		else this.atRiskIds.delete(id);
	}

	private copies(ids: ReadonlySet<string> | undefined): ISwapRecord[] {
		const out: ISwapRecord[] = [];
		for (const id of ids ?? []) {
			const record = this.ledger.get(id);
			if (record) out.push(record);
		}
		return out;
	}

	private withoutPreimageRemoval(
		current: ISwapRecord,
		patch: Partial<ISwapRecord>
	): Partial<ISwapRecord> {
		if (!current.preimageHex) return patch;
		const { preimageHex: _p, preimageSource: _s, ...rest } = patch;
		return rest;
	}
}
