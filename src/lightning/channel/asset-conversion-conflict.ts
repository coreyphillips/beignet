/**
 * The conflict exchange of a released asset conversion (#2151 Step 6b).
 *
 * A released candidate spends coins of both peers. Once one of its own
 * (non-shared) inputs is spent elsewhere and that spend is
 * `SPLICE_CONFLICT_DEPTH` deep, the candidate can never confirm. Each side
 * then agrees with its peer through `splice_conflict` and
 * `splice_conflict_ack` (custom subtypes 64 and 65), on the released channel
 * itself and with no `stfu`: the released quiet already refuses every update
 * on both sides (Q5). Each side reverts through the manager's revert hook
 * (#2151 Step 6a), whose `conversion-reverted` row is the commit point.
 *
 * The chain is reached through a port the node attaches to its manager,
 * kept on a non-enumerable symbol, so neither the manager's config, its
 * events nor the API snapshot change. This module is not in the barrel.
 */
import type { ChannelManager } from './channel-manager';
import {
	BEIGNET_CUSTOM_MESSAGE_TYPE,
	BeignetCustomSubtype,
	encodeCustomMessage
} from '../message/custom';
import {
	decodeSpliceConflict,
	decodeSpliceConflictAck,
	encodeSpliceConflict,
	encodeSpliceConflictAck,
	SPLICE_CONFLICT_REASON_MAX,
	type ISpliceConflictAckMessage,
	type ISpliceConflictMessage
} from '../message/splice-conflict';
import type {
	IConversionConflict,
	IFinalBranchReaders,
	IReconciledConversion,
	IRevertedConversion
} from '../storage/final-branch-readers';
import {
	CONVERSION_STUCK_TEXTS,
	type IFinalConversionFunding
} from '../storage/final-conversion-exits';

/**
 * The request's timeout, the backoff after one and the refutation memo's
 * life (section 6). They equal the node's legacy constants, which a test
 * pins: importing the node from a channel module would make a cycle.
 */
export const CONVERSION_CONFLICT_TIMEOUT_MS = 60_000;
export const CONVERSION_CONFLICT_BACKOFF_MS = 600_000;
export const CONVERSION_CONFLICT_REFUTATION_TTL_MS = 30_000;

/** The peer reasons reported per digest, so a peer cannot flood the reports (v1.1 item 6). */
const MAX_REFUSED_REASONS = 8;

/**
 * The exchange's texts (section 10): the reasons it answers on the wire,
 * then the reports. ACT's unreadable text and 6a's refusal texts are passed
 * through as they are.
 */
export const ASSET_CONVERSION_CONFLICT_TEXTS = {
	unknown: 'Asset conversion candidate is not released here',
	shared: 'Asset conversion conflict names the shared input',
	notInput: 'Asset conversion conflict names no input of the candidate',
	noChain: 'Asset conversion cannot verify a conflict without a chain backend',
	/** The chain backend's message follows. */
	chainFailed: 'Asset conversion conflict check failed: ',
	/** After `chainFailed`: a check whose reads crossed a header (#2151 Step 6c2, v1.2 item 1). */
	tipMoved: 'the chain tip moved during the check',
	notDeep: 'Asset conversion conflict is not confirmed at depth here',
	conflicted:
		'Asset conversion funding was spent elsewhere; asking the peer to revert',
	reverted: 'Asset conversion reverted: its funding was spent elsewhere',
	/** The peer's reason follows, its control characters stripped. */
	refused: 'Asset conversion peer did not revert: ',
	/** Our own revert hook's message follows. */
	cannotRevert: 'Asset conversion peer reverted, but this side cannot: ',
	lockedReverted: 'Asset conversion peer reports a reverted candidate as locked'
} as const;
const T = ASSET_CONVERSION_CONFLICT_TEXTS;

/** One input watch: the coin's outpoint (txid in display order), its script and its index in the candidate. */
export interface IConversionInputWatch {
	txid: string;
	vout: number;
	script: Buffer;
	inputIndex: number;
}

/** What `verify` answers: the chain watcher's `verifySpliceInputConflict`. */
export type ConversionConflictCheck = {
	inputIndex: number;
	height: number;
	depth: number;
} | null;

/**
 * The chain port (section 1): the node's chain watcher, attached with
 * `attachConversionChain`. With no port there are no watches, no verdicts,
 * and a receiver answers `noChain`.
 */
export interface IConversionChain {
	/** Watch one of the candidate's own inputs for a spend elsewhere. */
	watch(id: string, candidate: string, input: IConversionInputWatch): void;
	/** Drop the candidate's input watches. */
	unwatch(id: string, candidate: string): void;
	/** Check a named conflict against our own chain view; a throw is a transport failure. */
	verify(
		unsigned: string,
		conflictTxid: string,
		sharedIndex: number
	): Promise<ConversionConflictCheck>;
	/** The node's structured log, for what the exchange logs and does not report. */
	log?(action: string, data: Record<string, unknown>): void;
	/**
	 * The giver's timeout lookup (#2151 Step 6c1, section 7, v1.1 item 1):
	 * `script` is the parent's funding output script, which every candidate
	 * spends, and `parent` its txid (display order). It answers the raw
	 * candidate when the script's history lists it at any height, mempool
	 * included; null only when that history lists the parent and not the
	 * candidate. A history without the parent, and any transport failure,
	 * throws: a failed lookup, never an absence. Without it the giver's
	 * timeout cancels nothing.
	 */
	find?(
		candidate: string,
		parent: string,
		script: Buffer
	): Promise<Buffer | null>;
	/**
	 * A raw transaction by txid (display order), or null: the prevouts of
	 * the inputs a host adds to its cancel (#2151 Step 6c1, v1.1 item 8).
	 * A throw is a transport failure. Without it, such a cancel is refused.
	 */
	fetch?(txid: string): Promise<Buffer | null>;
}

/** The handle `attachConversionChain` returns: the chain watcher's verdicts enter here. */
export interface IConversionChainHandle {
	/**
	 * `current` is false when a header arrived during the watcher's reads
	 * (#2151 Step 6c2, v1.3 item 1); undefined counts as current, as an
	 * emit with five arguments always did.
	 */
	verdict(
		id: string,
		candidate: string,
		conflictTxid: string,
		inputIndex: number,
		height: number,
		current?: boolean
	): void;
}

/** What a manager holds under the symbol: the port, and the exchange the handle feeds. */
interface IConversionChainSlot {
	chain?: IConversionChain;
	exchange?: IConversionChainHandle;
}

/**
 * Non-enumerable and private to this module, as the branch readers' key is,
 * so only this module's importers reach the port.
 */
const slotKey = Symbol('asset-conversion-chain');

function slotOf(cm: ChannelManager): IConversionChainSlot {
	const holder = cm as unknown as { [slotKey]?: IConversionChainSlot };
	const known = holder[slotKey];
	if (known) return known;
	const slot: IConversionChainSlot = {};
	Object.defineProperty(cm, slotKey, {
		value: slot,
		enumerable: false,
		configurable: true
	});
	return slot;
}

/**
 * Attach the node's chain port to its manager (section 1, v1.1 item 5).
 * The handle passes the watcher's verdicts to the manager's exchange, read
 * when each verdict arrives, so the order of the two does not matter.
 */
export function attachConversionChain(
	cm: ChannelManager,
	chain: IConversionChain
): IConversionChainHandle {
	const slot = slotOf(cm);
	slot.chain = chain;
	return {
		verdict: (id, candidate, conflictTxid, inputIndex, height, current): void =>
			slot.exchange?.verdict(
				id,
				candidate,
				conflictTxid,
				inputIndex,
				height,
				current
			)
	};
}

/** The manager's exchange, which the handle feeds. */
export function bindConversionConflict(
	cm: ChannelManager,
	exchange: IConversionChainHandle
): void {
	slotOf(cm).exchange = exchange;
}

/** The manager's chain port, if one is attached. */
export function conversionChainOf(
	cm: ChannelManager
): IConversionChain | undefined {
	return (cm as unknown as { [slotKey]?: IConversionChainSlot })[slotKey]
		?.chain;
}

/** A released entry as the exchange reads it (ACT's `conflictView`). */
export interface IConversionConflictView {
	peer: string;
	digest: string;
	/** The candidate's txid, display order; empty when the scope did not read. */
	candidate: string;
	/**
	 * The later candidates of the same parent (#2241). One of them spends the
	 * candidate's inputs with no conflict: the conversion still completes.
	 */
	replacements?: string[];
	/** Absent when the scope did not read; `unreadable` is then ACT's text. */
	funding?: IFinalConversionFunding;
	unreadable?: string;
}

/** What the transport tells the exchange (sections 2 and 7). */
export interface IConversionConflictHooks {
	/** The final connection is established, before channel_ready and the retransmissions. */
	established(id: string, peer: string): void;
	disconnected(peer: string): void;
	/** The released entry went: reverted or adopted. */
	cleared(id: string, digest: string): void;
	/** A peer's TLV 5 named a reverted candidate and was stripped. */
	lockedReverted(id: string): void;
}

export interface IConversionConflictDeps {
	send: (peer: string, type: number, payload: Buffer) => void;
	/** The final transport's connection for the channel is established. */
	connected: (id: string) => boolean;
	/** A report: the manager's `error` event. */
	report: (id: string, reason: string) => void;
	height: () => number;
	/** The manager's revert hook (#2151 Step 6a); a throw is its refusal. */
	revert: (id: string, conflict: IConversionConflict) => void;
	/** The hook's refusal, dry (section 6). */
	refusal: (id: string) => string | undefined;
	/** The channel's released entry. Never throws. */
	released: (id: string) => IConversionConflictView | undefined;
	/** The channel's reverted conversions, read tolerantly. Never throws. */
	reverted: (id: string) => IRevertedConversion[];
	/** The channel's peer, from its opening session. Never throws. */
	peerOf: (id: string) => string | undefined;
	readers: () => IFinalBranchReaders | undefined;
	chain: () => IConversionChain | undefined;
	/** Test only: the request's timeout (v1.1 item 10), read when a request leaves. */
	timeoutMs?: number;
	/** Test only: the backoff after a timeout, read when it is set. */
	backoffMs?: number;
	/**
	 * The manager's block count (#2151 Step 6c2, v1.3 item 1): read around
	 * the receiver's chain check, so a check across a header is no answer.
	 */
	tipSeq?: () => number;
	/** Tell the host a conversion ended: the stuck row's member 14 call (#2151 Step 6c2, section 3.5). */
	ended?: (id: string, digest: string) => void;
}

/** One (channel, digest)'s requester state (v1.1 item 2); it exists only with a verdict. */
interface IExchange {
	id: string;
	digest: string;
	/** The released candidate's txid, display order. */
	candidate: string;
	peer: string;
	/** Our own chain view's conflict, in memory or read back from the row. */
	verdict: IConversionConflict;
	/** The verdict's row is not on disk yet: written again at each block. */
	unwritten: boolean;
	/** A request of ours waits for its ack. */
	pending: boolean;
	timer?: ReturnType<typeof setTimeout>;
	backoffUntil?: number;
	/** `conflicted` was reported, in this process or before the row was written. */
	reported: boolean;
	/** Our own revert threw on the peer's agreed = 1: nothing more is asked. */
	stopped: boolean;
	/** The dry refusal held a request back, logged once. */
	held: boolean;
	/** The peer's reasons reported so far. */
	refused: Set<string>;
}

const message = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);
/** The frames carry txids in internal order; rows and comparisons use display order (section 3). */
const wireTxid = (display: string): Buffer =>
	Buffer.from(display, 'hex').reverse();
const displayTxid = (wire: Buffer): string =>
	Buffer.from(wire).reverse().toString('hex');
const exchangeKey = (id: string, digest: string): string => id + ':' + digest;
/**
 * The release's own inputs. The candidate builder lists the shared input
 * apart from both wallet lists, so neither holds `sharedIndex`.
 */
const releaseInputs = (f: IFinalConversionFunding): number[] => [
	...f.localInputs,
	...f.peerInputs
];

/** A reason we send, cut to the codec's 256 UTF-8 bytes on a character boundary (v1.1 item 7). */
function clampReason(reason: string): string {
	const bytes = Buffer.from(reason, 'utf8');
	if (bytes.length <= SPLICE_CONFLICT_REASON_MAX) return reason;
	let end = SPLICE_CONFLICT_REASON_MAX;
	// Back off a cut that lands inside a character: its continuation bytes are 10xxxxxx.
	while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
	return bytes.subarray(0, end).toString('utf8');
}

/** A peer's reason with its control characters (C0, DEL and C1) stripped before it is reported. */
function printable(reason: string): string {
	return [...reason]
		.filter((c): boolean => {
			const code = c.codePointAt(0)!;
			return code >= 0x20 && (code < 0x7f || code > 0x9f);
		})
		.join('');
}

/**
 * The exchange of every released conversion of one manager. Its handlers
 * never throw, and a frame is handled synchronously up to its first await,
 * so an ack is taken in its routing turn, ahead of the frames behind it.
 */
export class AssetConversionConflict {
	/** Keyed `<channel id>:<digest>`. */
	private readonly exchanges = new Map<string, IExchange>();
	/** A refuted claim's answer, keyed `<channel id>:<candidate>:<conflict>` (section 3 check 7). */
	private readonly memo = new Map<
		string,
		{ height: number; at: number; reason: string }
	>();
	/** The channel's verification in flight, each its own token (v1.2 item 10). */
	private readonly checking = new Map<string, object>();
	/** The channels whose `lockedReverted` was reported in this process. */
	private readonly lockedReported = new Set<string>();
	/** The digests whose unverdicted ack was logged in this process, keyed as the exchanges are. */
	private readonly unverdicted = new Set<string>();
	private destroyed = false;

	constructor(private readonly deps: IConversionConflictDeps) {}

	/**
	 * The chain watcher's verdict (section 2): only for the channel's
	 * released candidate, on one of its own inputs. It is kept, written,
	 * reported and asked. Among verdicts on one conflict the lowest input index is kept
	 * (v1.1 item 1); another conflict replaces the kept one only when it is
	 * reported on the kept one's own input, its spender changed (v1.2 item 6).
	 * A stale verdict, read across a header, takes nothing (#2151 Step 6c2,
	 * v1.3 item 1): the watcher latched nothing for it and emits it again
	 * at the next block while it is still at depth. A verdict on the
	 * candidate the latest record adopted with `reconcile` on disk takes
	 * the stuck branch, released entry or not (#2151 Step 6c2, section 3.2
	 * and v1.1 item 3), and never this exchange.
	 */
	verdict(
		id: string,
		candidate: string,
		conflictTxid: string,
		inputIndex: number,
		height: number,
		current?: boolean
	): void {
		if (this.destroyed) return;
		if (current === false) return;
		const reconciled = this.reconciledOf(id);
		if (reconciled?.candidate === candidate) {
			this.stuck(id, reconciled, { txid: conflictTxid, inputIndex, height });
			return;
		}
		const e = this.deps.released(id);
		if (
			!e?.funding ||
			e.candidate !== candidate ||
			e.replacements?.includes(conflictTxid) ||
			!releaseInputs(e.funding).includes(inputIndex)
		)
			return;
		const next: IConversionConflict = {
			txid: conflictTxid,
			inputIndex,
			height
		};
		let x = this.exchangeOf(id, e);
		if (x) {
			const kept = x.verdict;
			if (
				kept.txid === conflictTxid
					? inputIndex >= kept.inputIndex
					: inputIndex !== kept.inputIndex
			)
				return;
			x.verdict = next;
			x.unwritten = true;
			this.write(x);
		} else {
			x = {
				id,
				digest: e.digest,
				candidate: e.candidate,
				peer: e.peer,
				verdict: next,
				unwritten: true,
				pending: false,
				reported: false,
				stopped: false,
				held: false,
				refused: new Set()
			};
			this.exchanges.set(exchangeKey(id, e.digest), x);
			this.write(x);
			// Reported at its first write, whether or not a request can leave
			// now, so a restart before the first ask does not lose it (v1.5
			// item 1). One the dry refusal holds is reported at its first ask
			// instead (v1.2 item 5).
			if (this.deps.refusal(id) === undefined) {
				x.reported = true;
				this.report(id, T.conflicted);
			}
		}
		this.ask(x);
	}

	/**
	 * The stuck case (#2151 Step 6c2, section 3.2): a conflict 6 deep on one
	 * of the reconciled candidate's own inputs, so it can never confirm.
	 * Each side records its own verdict, `conversion-stuck`, with no
	 * exchange: nothing on the parent ledger changes and no update round is
	 * open. Then its input watches go, the report says whether this side's
	 * parent exit is open (our commitment at N unrevoked, revoked, or its
	 * revocation unread), and the host hears member 14 once with cause
	 * 'stuck' (section 3.5). Nothing once a stuck row is on disk.
	 */
	private stuck(
		id: string,
		r: IReconciledConversion,
		conflict: IConversionConflict
	): void {
		if (r.stuck) return;
		if (!releaseInputs(r.funding).includes(conflict.inputIndex)) return;
		const readers = this.deps.readers();
		if (!readers) return;
		try {
			if (!readers.recordConversionStuck(id, r.digest, conflict)) return;
		} catch (error) {
			this.log('conversion_stuck_write_failed', {
				channelId: id,
				error: message(error)
			});
			return;
		}
		try {
			this.deps.chain()?.unwatch(id, r.candidate);
		} catch {
			// The watches end with the process; a start arms none after the row.
		}
		let revocation: ReturnType<IFinalBranchReaders['candidateOwnRevocation']>;
		try {
			revocation = readers.candidateOwnRevocation(id, BigInt(r.stateNumber));
		} catch {
			revocation = 'unread';
		}
		const S = CONVERSION_STUCK_TEXTS;
		this.report(
			id,
			revocation === 'unrevoked'
				? S.stuck
				: revocation === 'revoked'
				? S.stuckRevoked
				: S.stuckUnread
		);
		try {
			this.deps.ended?.(id, r.digest);
		} catch {
			// The start's told pass tells it again.
		}
	}

	/** The channel's reconciled conversion, read tolerantly. Never throws. */
	private reconciledOf(id: string): IReconciledConversion | undefined {
		try {
			return this.deps.readers()?.reconciledConversion(id);
		} catch {
			return undefined;
		}
	}

	/** Each block (section 6): a refuted claim is fetched again, and every verdict is written and asked. */
	block(height: number): void {
		if (this.destroyed) return;
		for (const [key, m] of this.memo)
			if (m.height !== height) this.memo.delete(key);
		for (const x of [...this.exchanges.values()]) {
			this.write(x);
			this.ask(x);
		}
	}

	/**
	 * The final connection is established (section 7 item 3), called before
	 * channel_ready and the retransmissions, and synchronous (v1.1 item 8):
	 * whatever it sends is ahead of them in the stream.
	 * - The reverted side sends one unprompted agreed = 1 for each reverted
	 *   conversion of the channel while our parent has not passed its N.
	 *   While the peer is released it refuses every update, so a completed
	 *   parent round past N proves the peer reverted; a failed read keeps
	 *   the ack going, which costs only a frame the peer ignores.
	 * - The released side with a verdict asks again.
	 * FOT refuses a second channel_reestablish on a connection, so this runs
	 * once per connection.
	 */
	established(id: string, peer: string): void {
		if (this.destroyed) return;
		for (const r of this.deps.reverted(id)) {
			let passed = false;
			try {
				passed = !!this.deps
					.readers()
					?.candidateOwnRevoked(id, BigInt(r.stateNumber));
			} catch {
				passed = false;
			}
			if (!passed) this.answer(peer, id, r.candidate, true, '');
		}
		const e = this.deps.released(id);
		if (!e) return;
		const x = this.exchangeOf(id, e);
		if (x) this.ask(x);
	}

	/** A peer's TLV 5 named a reverted candidate (section 7 item 1): reported once per process. */
	lockedReverted(id: string): void {
		if (this.lockedReported.has(id)) return;
		this.lockedReported.add(id);
		this.report(id, T.lockedReverted);
	}

	/** The peer's connection went: a pending request ends with no backoff, so the reconnect asks at once. */
	disconnected(peer: string): void {
		for (const x of this.exchanges.values())
			if (x.peer === peer) this.settle(x);
	}

	/**
	 * The channel's released entry went, reverted by any path or adopted
	 * (v1.1 item 2): the digest's verdict, request, timer, backoff and
	 * once-sets go with it, and the channel's refuted claims, which all named
	 * that candidate.
	 */
	cleared(id: string, digest: string): void {
		const key = exchangeKey(id, digest);
		const x = this.exchanges.get(key);
		if (x?.timer) clearTimeout(x.timer);
		this.exchanges.delete(key);
		this.unverdicted.delete(key);
		for (const memoKey of [...this.memo.keys()])
			if (memoKey.startsWith(id + ':')) this.memo.delete(memoKey);
	}

	/**
	 * Whether a verdict is held for the digest (#2151 Step 6c1, v1.1 item
	 * 11): in memory, or as its `conversion-conflict` row, read tolerantly.
	 * A cancel then is futile: the revert waits only for the peer.
	 */
	held(id: string, digest: string): boolean {
		return (
			this.exchanges.has(exchangeKey(id, digest)) ||
			// The row reader is tolerant: a scope that does not read gives none.
			!!this.deps.readers()?.conversionConflict(id, digest)
		);
	}

	/** Every timer stops, and nothing is sent or reverted from here on (v1.1 item 23). */
	destroy(): void {
		this.destroyed = true;
		for (const x of this.exchanges.values()) this.settle(x);
	}

	/** Subtype 64 or 65 from `peer` (section 3): one that does not decode is logged and dropped. */
	frame(peer: string, subtype: number, raw: Buffer): void {
		if (this.destroyed) return;
		let request: ISpliceConflictMessage | undefined;
		let ack: ISpliceConflictAckMessage | undefined;
		try {
			if (subtype === BeignetCustomSubtype.SPLICE_CONFLICT)
				request = decodeSpliceConflict(raw);
			else ack = decodeSpliceConflictAck(raw);
		} catch (error) {
			this.log('conversion_conflict_frame_dropped', {
				pubkey: peer,
				subtype,
				error: message(error)
			});
			return;
		}
		if (request) void this.request(peer, request);
		else if (ack) this.ack(peer, ack);
	}

	/** The digest's exchange: in memory, else its row read back, else none. */
	private exchangeOf(
		id: string,
		e: IConversionConflictView
	): IExchange | undefined {
		const key = exchangeKey(id, e.digest);
		const known = this.exchanges.get(key);
		if (known) return known;
		let row: IConversionConflict | undefined;
		try {
			row = this.deps.readers()?.conversionConflict(id, e.digest);
		} catch {
			row = undefined;
		}
		if (!row) return undefined;
		// A row on disk was reported at its write (v1.5 item 1), or, held then
		// by the dry refusal, at its first ask: not reported again. A held
		// verdict whose process ended before that ask is never reported, a
		// named limit; its request still leaves and its outcome is reported.
		const x: IExchange = {
			id,
			digest: e.digest,
			candidate: e.candidate,
			peer: e.peer,
			verdict: row,
			unwritten: false,
			pending: false,
			reported: true,
			stopped: false,
			held: false,
			refused: new Set()
		};
		this.exchanges.set(key, x);
		return x;
	}

	/**
	 * The verdict's row (section 2). A failed write keeps the verdict in
	 * memory, which still asks, and the next block writes it again.
	 */
	private write(x: IExchange): void {
		if (!x.unwritten) return;
		try {
			this.deps
				.readers()
				?.recordConversionConflict(x.id, x.digest, { ...x.verdict });
			x.unwritten = false;
		} catch (error) {
			this.log('conversion_conflict_write_failed', {
				channelId: x.id,
				error: message(error)
			});
		}
	}

	/**
	 * Put the verdict to the peer (section 6): the released entry still of
	 * the digest, the connection established, no request pending, outside
	 * the backoff, and our own revert not refused, so a peer's agreed = 1
	 * strands us only through a change of our own between the ask and the
	 * ack, or Q4's deep reorganisation (v1.1 item 13). A verdict the dry
	 * refusal held at its write is reported here, at its first request.
	 */
	private ask(x: IExchange): void {
		if (this.destroyed || x.stopped || x.pending) return;
		if (this.deps.released(x.id)?.digest !== x.digest) return;
		if (!this.deps.connected(x.id)) return;
		if (x.backoffUntil !== undefined) {
			if (Date.now() < x.backoffUntil) return;
			x.backoffUntil = undefined;
		}
		const refusal = this.deps.refusal(x.id);
		if (refusal !== undefined) {
			// Kept and written, held back here until the refusal clears
			// (v1.1 item 14, v1.2 item 5).
			if (!x.held) {
				x.held = true;
				this.log('conversion_conflict_held', {
					channelId: x.id,
					candidate: x.candidate,
					reason: refusal
				});
			}
			return;
		}
		if (!x.reported) {
			x.reported = true;
			this.report(x.id, T.conflicted);
		}
		this.send(
			x.peer,
			BeignetCustomSubtype.SPLICE_CONFLICT,
			encodeSpliceConflict({
				channelId: Buffer.from(x.id, 'hex'),
				spliceTxid: wireTxid(x.candidate),
				conflictTxid: wireTxid(x.verdict.txid),
				inputIndex: x.verdict.inputIndex
			})
		);
		x.pending = true;
		// No disconnect at the timeout: the legacy one reset quiescence, which
		// a conversion never opens (section 6).
		x.timer = setTimeout((): void => {
			x.timer = undefined;
			x.pending = false;
			x.backoffUntil =
				Date.now() + (this.deps.backoffMs ?? CONVERSION_CONFLICT_BACKOFF_MS);
			this.log('conversion_conflict_timeout', {
				channelId: x.id,
				candidate: x.candidate,
				pubkey: x.peer
			});
		}, this.deps.timeoutMs ?? CONVERSION_CONFLICT_TIMEOUT_MS);
		(x.timer as { unref?: () => void }).unref?.();
	}

	/** The pending request and its timer end; the verdict and the backoff stay. */
	private settle(x: IExchange): void {
		x.pending = false;
		if (x.timer) clearTimeout(x.timer);
		x.timer = undefined;
	}

	/**
	 * The receiver (section 3, in the order of v1.1 items 3 and 18). Each
	 * refusal answers agreed = 0 with its reason and changes nothing. The
	 * peer, the channel and the candidate are taken from the frame, so what
	 * is sent after the hook does not depend on what the hook cleared
	 * (v1.2 item 10).
	 */
	private async request(
		peer: string,
		m: ISpliceConflictMessage
	): Promise<void> {
		const id = m.channelId.toString('hex');
		// 1. Only the channel's peer is answered.
		if (this.deps.peerOf(id) !== peer) return;
		const candidate = displayTxid(m.spliceTxid);
		const conflict = displayTxid(m.conflictTxid);
		const refuse = (reason: string): void =>
			this.answer(peer, id, candidate, false, reason);
		const agree = (): void => this.answer(peer, id, candidate, true, '');
		const e = this.deps.released(id);
		// 3, ahead of 2 (v1.1 item 3): an entry whose scope did not read
		// answers so whatever it names; the late answer cannot read it either.
		if (e && !e.funding) return refuse(e.unreadable ?? '');
		// 2. The released candidate, else the late answer (section 8).
		if (!e || e.candidate !== candidate) {
			if (
				this.deps.reverted(id).some((r): boolean => r.candidate === candidate)
			)
				return agree();
			return refuse(T.unknown);
		}
		const f = e.funding!;
		// 4.
		if (m.inputIndex === f.sharedIndex) return refuse(T.shared);
		if (!releaseInputs(f).includes(m.inputIndex)) return refuse(T.notInput);
		// A replacement of the candidate completes the conversion (#2241).
		if (e.replacements?.includes(conflict)) return refuse(T.notDeep);
		// 7. A refuted claim is answered from memory within its block.
		const memoKey = id + ':' + candidate + ':' + conflict;
		const refuted = this.memo.get(memoKey);
		if (
			refuted &&
			refuted.height === this.deps.height() &&
			Date.now() - refuted.at < CONVERSION_CONFLICT_REFUTATION_TTL_MS
		)
			return refuse(refuted.reason);
		// 8. One verification per channel at a time; the requester's timer
		// bounds a dropped one.
		if (this.checking.has(id)) return;
		// 5. Before any fetch.
		const refusal = this.deps.refusal(id);
		if (refusal !== undefined) return refuse(refusal);
		// 6.
		const chain = this.deps.chain();
		if (!chain) return refuse(T.noChain);
		// 9. Our own watcher already checked this conflict at its depth; the
		// input index is the requester's hint, not a condition (v1.1 item 1).
		const own = this.exchangeOf(id, e)?.verdict;
		let found: { inputIndex: number; height: number } | undefined =
			own?.txid === conflict ? own : undefined;
		if (!found) {
			// 10.
			const token = {};
			this.checking.set(id, token);
			let checked: ConversionConflictCheck;
			// The manager's block count around the fetch (#2151 Step 6c2, v1.3
			// item 1): a check whose reads crossed a header is no answer.
			const seq = this.deps.tipSeq?.();
			try {
				checked = await chain.verify(f.unsigned, conflict, f.sharedIndex);
			} catch (error) {
				if (this.destroyed) return;
				return refuse(T.chainFailed + message(error));
			} finally {
				// Only its own marker, so a later request's survives (v1.2 item 10).
				if (this.checking.get(id) === token) this.checking.delete(id);
			}
			if (this.destroyed) return;
			const crossed = seq !== undefined && this.deps.tipSeq?.() !== seq;
			if (!checked) {
				// Never kept in the memo, so the requester asks again at the
				// next block and is answered from a read inside one tip.
				if (crossed) return refuse(T.chainFailed + T.tipMoved);
				this.memo.set(memoKey, {
					height: this.deps.height(),
					at: Date.now(),
					reason: T.notDeep
				});
				return refuse(T.notDeep);
			}
			found = checked;
			// 11. The channel may have moved during the fetch.
			if (this.deps.released(id)?.digest !== e.digest) {
				if (this.deps.reverted(id).some((r): boolean => r.digest === e.digest))
					return agree();
				return refuse(T.unknown);
			}
			// After check 11, whose answers read the disk, not the chain: an
			// adoption in the same block keeps its answer (#2151 Step 6c2,
			// v1.4 item 6).
			if (crossed) return refuse(T.chainFailed + T.tipMoved);
		}
		// 12. Our own view is recorded: our verdict's when we hold one.
		try {
			this.deps.revert(id, {
				txid: conflict,
				inputIndex: found.inputIndex,
				height: found.height
			});
		} catch (error) {
			return refuse(message(error));
		}
		// The row is on disk: agreed = 1 describes what a restart finds.
		this.report(id, T.reverted);
		agree();
	}

	/**
	 * The requester (sections 4, 5 and 8). An agreed = 1 for the released
	 * candidate is taken on our own verdict, also with no request pending:
	 * the reverted side's unprompted ack at a reconnect (section 7). An
	 * agreed = 0 is taken only as the answer to a pending request.
	 */
	private ack(peer: string, m: ISpliceConflictAckMessage): void {
		const id = m.channelId.toString('hex');
		if (this.deps.peerOf(id) !== peer) return;
		const candidate = displayTxid(m.spliceTxid);
		// Section 8: a reverted candidate's ack ends that digest's request,
		// and nothing else.
		const gone = this.deps
			.reverted(id)
			.find((r): boolean => r.candidate === candidate);
		if (gone) {
			const x = this.exchanges.get(exchangeKey(id, gone.digest));
			if (x) this.settle(x);
			return;
		}
		// The binding (v1.1 item 2): the released candidate, on its own
		// digest's verdict.
		const e = this.deps.released(id);
		if (!e || e.candidate !== candidate) return;
		const x = this.exchangeOf(id, e);
		if (!m.agreed) {
			if (!x?.pending) return;
			this.settle(x);
			// The unreleased peer (#2151 Step 6c1, section 6): it never
			// released, so it has nothing to revert and answers unknown. Our
			// own verdict at depth means the candidate cannot confirm short of
			// a reorganisation deeper than the conflict's 6 blocks, and the
			// peer adopts only after our `local`, which refuses the revert: we
			// revert alone, through 6a's hook as on agreed = 1.
			if (m.reason === T.unknown && this.deps.refusal(id) === undefined)
				try {
					this.deps.revert(id, { ...x.verdict });
					this.report(id, T.reverted);
					return;
				} catch (error) {
					// Not cannotRevert: that peer never reverted. The refusal is
					// reported below and the next block asks again, so a store
					// failure can heal with no restart (v1.2 item 1).
					this.log('conversion_conflict_revert_failed', {
						channelId: id,
						error: message(error)
					});
				}
			// The verdict stays: the next block asks again, with no backoff.
			const reason = printable(m.reason);
			if (x.refused.has(reason) || x.refused.size >= MAX_REFUSED_REASONS)
				return;
			x.refused.add(reason);
			this.report(id, T.refused + reason);
			return;
		}
		if (!x) {
			// One-sided with no verdict of ours (section 7 item 5): the next
			// verdict, 6c's cancel or a force close ends it.
			const key = exchangeKey(id, e.digest);
			if (!this.unverdicted.has(key)) {
				this.unverdicted.add(key);
				this.log('conversion_conflict_ack_unverdicted', {
					channelId: id,
					candidate,
					pubkey: peer
				});
			}
			return;
		}
		if (x.stopped) return;
		try {
			this.deps.revert(id, { ...x.verdict });
		} catch (error) {
			// Q4's remaining case: only a force close ends it.
			x.stopped = true;
			this.settle(x);
			this.report(id, T.cannotRevert + message(error));
			return;
		}
		this.report(id, T.reverted);
	}

	/** A `splice_conflict_ack` in the custom envelope, its reason clamped. */
	private answer(
		peer: string,
		id: string,
		candidate: string,
		agreed: boolean,
		reason: string
	): void {
		this.send(
			peer,
			BeignetCustomSubtype.SPLICE_CONFLICT_ACK,
			encodeSpliceConflictAck({
				channelId: Buffer.from(id, 'hex'),
				spliceTxid: wireTxid(candidate),
				agreed,
				reason: clampReason(reason)
			})
		);
	}

	private send(peer: string, subtype: number, payload: Buffer): void {
		try {
			this.deps.send(
				peer,
				BEIGNET_CUSTOM_MESSAGE_TYPE,
				encodeCustomMessage(subtype, payload)
			);
		} catch {
			// A send that throws is a closed connection: the next ask or
			// reconnect covers it.
		}
	}

	private report(id: string, text: string): void {
		try {
			this.deps.report(id, text);
		} catch {
			// A throwing observer must not end the exchange.
		}
	}

	private log(action: string, data: Record<string, unknown>): void {
		try {
			this.deps.chain()?.log?.(action, data);
		} catch {
			// Logs are diagnostics only.
		}
	}
}
