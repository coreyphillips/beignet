/**
 * BOLT 5: Chain Watcher — bridges an Electrum-compatible chain backend
 * to the ChannelManager's event-driven chain monitoring.
 *
 * Subscribes to blockchain events (new blocks, funding confirmations,
 * output spends) and translates them into ChannelManager calls.
 */

import { collectFinalPeerSecretConflicts } from '../storage/final-peer-secrets';
import { CloseSearch, type ICloseCandidates } from './close-search';
import type { IPlaceHints } from './transaction-places';
import { clearReportMark, markReportCurrent } from './report-tip';
import {
	isRefusedHistory,
	isReported,
	isUnansweredRead,
	UNANSWERED_READS_REPORTED
} from './unanswered-read';
import { EventEmitter } from 'events';
import type { IAssetSpliceInclusionRecovery } from './asset-splice-inclusion';
import type { BlockAnswer, IBlockQuestion } from './block-proof';
import type {
	AssetSpliceInclusionLookup,
	AssetSpliceParentLookup
} from '../channel/asset-splice-confirmation';
import type { IFinalFundingReference } from '../channel/final-splice-candidate';
import type { IFinalFundingRead } from '../channel/final-resend';
import type { IFundingInput } from '../storage/final-branch-readers';
import { LostFunding } from './lost-funding';
import type { FinalExitWait } from '../channel/final-exit-waits';
import type { IAssetSpliceAnchor } from '../channel/asset-splice-lock';
import { sha256 } from '../crypto/provider';
import * as bitcoin from 'bitcoinjs-lib';
import { ecc } from '../../utils/ecc';
import type { Channel } from '../channel/channel';
import type { ChannelManagerEvents } from '../channel/events';
import { txidToDisplayHex, type TxidHex } from '../../utils/identifiers';
import { createFundingScript } from '../script/funding';
import { createTaprootFundingScript } from '../script/funding-taproot';
import { isTaprootChannel } from '../channel/types';
import { decodeShortChannelId } from '../gossip/types';
import type { FinalCloseRead, IFinalClosePass } from './final-close';
import type { IFinalOutputClaim } from './final-output-claims';
import type { IFundingSpendScan, SpendCheck } from './types';
import { IRREVOCABLE_DEPTH } from './types';

import {
	isDuplicateBroadcastRejection,
	isMissingInputRejection,
	isSpentInputRejection
} from './broadcast-rejection';
import { assetCloseBuild, carriesPreimage } from './asset-close-recovery';

/**
 * The depth at which an offered asset HTLC of the private splice profile
 * with no output on a confirmed commitment ends failed (#2187 Step 6a,
 * section 4.2): the claims' failBackDepth, kept here since this module
 * imports only types from the claims.
 */
const ASSET_FAIL_BACK_DEPTH = 6;
/** How the claim of an asset HTLC says that it needs a coin (ASSET_HTLC_CLAIM_TEXTS.waits). */
const CLAIM_NEEDS_COIN = 'Asset HTLC claim waits for a wallet coin: ';

bitcoin.initEccLib(ecc);

/**
 * A backend call that got no answer (not connected, timed out), as opposed to
 * one the server answered without the thing asked for. A caller deciding on
 * the result should ask again rather than read it as absence (issue #855).
 */
export class ChainBackendUnavailableError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'ChainBackendUnavailableError';
	}
}

/**
 * Abstract chain backend interface. Can be backed by Electrum, Esplora, etc.
 */
export interface IChainBackend {
	/**
	 * Subscribe to new block headers. Callback receives block height, and
	 * `linked` when the block is known to build on the one handed on before
	 * it. Without it a taller block can belong to a replacement chain (#2319).
	 */
	subscribeToHeaders(
		onNewBlock: (height: number, linked?: boolean) => void
	): Promise<void>;
	/** Changes, including the mempool. The returned disposer removes just this watch. */
	watchScriptHash?(
		scriptHash: string,
		onChange: () => void
	): Promise<() => void>;
	/** Subscribe to activity on a script hash. Callback fires when status changes. */
	subscribeToScriptHash(
		scriptHash: string,
		onChange: () => void
	): Promise<void>;
	/**
	 * Get transaction history for a script hash. Returns array of {txid,
	 * height}. height=0 means unconfirmed. It lists mempool transactions
	 * (height 0 or below): a released conversion's timeout reads a candidate
	 * missing from it as absent and cancels it (#2151 Step 6c1, section 7).
	 * An empty list says that the script has no transaction. A backend that
	 * could not learn it, or got an error for this script, rejects (#2440).
	 */
	getScriptHashHistory(
		scriptHash: string
	): Promise<Array<{ txid: string; height: number }>>;
	/** Get a raw transaction by txid. Returns the raw transaction buffer. */
	getTransaction(txid: string): Promise<Buffer>;
	/**
	 * What the server has by these txids, in one message: the transaction, null
	 * where it says that it has none, undefined where that is no answer. The
	 * list can be shorter than `txids`: a server that bears only so many
	 * questions of this kind is asked for the first ones. Without this method a
	 * spend is found only in the history of a script.
	 */
	findTransactions?(
		txids: readonly string[]
	): Promise<(Buffer | null | undefined)[]>;
	/**
	 * The height of the block that has a transaction, 0 while it is in the
	 * mempool, null where the server says that it has none, undefined where it
	 * does not tell, or not yet. Asked only where no history has an answer.
	 */
	getTransactionHeight?(
		txid: string,
		hints?: IPlaceHints
	): Promise<number | null | undefined>;
	/** Broadcast a raw transaction hex. Returns txid on success. */
	broadcastTransaction(rawTxHex: string): Promise<string>;
	/**
	 * Broadcast a transaction and the child that pays for it, in this order,
	 * for a mempool that judges the two together and refuses the first alone.
	 * False when the server takes no two at once; rejects when it refuses
	 * these.
	 */
	broadcastPackage?(rawTxHexes: string[]): Promise<boolean>;
	/**
	 * Get transaction position in a block. Returns { blockHeight, txIndex }.
	 * Optional. Rejects when the position is unknown rather than reporting a
	 * default, since index 0 is the coinbase.
	 */
	getTransactionMerkleProof?(
		txid: string,
		height: number
	): Promise<{ blockHeight: number; txIndex: number }>;
	/** Bind a splice's or a conversion's txid to its funding block and a locally accepted chain tip. */
	getAssetSpliceInclusion?(
		txid: string,
		height: number,
		recovery?: IAssetSpliceInclusionRecovery
	): Promise<{ txid: string; blockHash: string; confirmations: number }>;
	/** Whether `proveBlocks` proves anything here, known without a request. */
	provesBlocks?(): boolean;
	/** Whether each block is in the chain this backend follows. Never rejects. */
	proveBlocks?(blocks: readonly IBlockQuestion[]): Promise<BlockAnswer[]>;
	/**
	 * List unspent outputs for a script hash (Electrum
	 * blockchain.scripthash.listunspent). Optional; used to verify that a
	 * dual-funding peer's claimed prevout actually exists unspent on chain
	 * (issue #311). height 0 means unconfirmed.
	 */
	listUnspent?(scriptHash: string): Promise<
		Array<{
			txid: string;
			outputIndex: number;
			valueSat: number;
			height: number;
		}>
	>;
}

/** A funding output being watched for confirmation */
interface IWatchedFunding {
	/** A private final opening requires ongoing proof of this unspent amount at depth. */
	finalFundingValueSat?: number;
	channelId: Buffer;
	txid: string; // hex, display byte order (as Electrum history reports it)
	outputIndex: number;
	minimumDepth: number;
	scriptHash: string;
	confirmed: boolean;
	confirmationHeight: number;
	announcementTriggered: boolean;
	/**
	 * A spend by this txid is NOT a hostile close and must be ignored. Used for
	 * the pre-splice funding output during an in-flight splice: the splice tx
	 * legitimately spends it, but a revoked pre-splice commitment (a peer evicting
	 * our low-feerate splice from the mempool) spends the SAME outpoint with a
	 * different txid and must trigger the breach path.
	 */
	ignoreSpendTxid?: string;
	/** Current asset splice checks in a row whose read had no answer (#2383). */
	unansweredReads?: number;
	/** What the last check of a final funding showed, and the tip it began at. */
	finalRead?: IFinalFundingRead & { observation: number; ended?: true };
	/** Whether something else has spent what a final funding spends, asked once at a tip. */
	lostFunding?: {
		check: LostFunding;
		observation?: number;
		/** What the last answer said. */
		lost?: boolean;
		told?: true;
	};
	/**
	 * The newest read of the script's history that ended, and how many in a row
	 * had no answer for the funding, the first of them when.
	 */
	historyRead?: { order: number; unread: number; since: number };
	/** The spend that the server showed by its txid, at its height or 0. */
	spendByTxid?: { txid: string; height: number };
	/** Transactions of the scripts in `IFundingSpends` that do not spend it. */
	otherTxids?: Set<string>;
	/**
	 * Consecutive confirmation checks in which the funding tx was absent from
	 * the script's history entirely (neither mempool nor chain). A zero-conf
	 * channel is NORMAL the moment both sides trust it; if its funding tx is
	 * evicted or replaced, the channel silently becomes fiction, so absence is
	 * alarmed via 'funding:missing' after a debounce.
	 */
	missingChecks?: number;
	missingReported?: boolean;
	/** When the current run of absent answers began (ms since epoch). */
	missingSince?: number;
	/**
	 * The block height a candidate of this watch was last seen confirmed at,
	 * whatever the depth, and the candidate it was (issue #764). Drives the
	 * edge-triggered 'funding:seen' / 'funding:unseen' pair, which report the
	 * chain having the transaction at all, as opposed to 'funding:confirmed',
	 * which reports it reaching `minimumDepth`. A sighting is also what turns
	 * the spend scan on below that depth (issue #775).
	 */
	seenHeight?: number;
	seenTxid?: string;
	/**
	 * Every funding tx this open may still confirm as (post-signatures RBF,
	 * issue #360): the current attempt plus every superseded broadcastable
	 * attempt. All attempts pay the same funding script (the funding pubkeys
	 * never rotate across RBF), so ONE scripthash subscription covers the
	 * whole set; only the txid and output index differ per attempt. Absent =
	 * the single txid/outputIndex pair above. Whichever candidate confirms
	 * is adopted into txid/outputIndex, and 'funding:missing' means ALL
	 * candidates vanished.
	 */
	candidates?: Array<{ txid: string; outputIndex: number }>;
	/** The funding output's scriptPubkey, kept for candidate discovery. */
	script: Buffer;
	/**
	 * This watch was armed from a record that may be behind what the node
	 * actually did (a row restored from disk, issue #463), so its candidate
	 * txids are not the whole answer: a funding attempt the lost process
	 * replaced by RBF confirms under a txid the record never names, and
	 * filtering the script's history down to the recorded txids would report
	 * the funding ABSENT while it sits confirmed in that very history.
	 *
	 * When set, an otherwise-empty filter falls back to reading the funding
	 * script's history for a transaction that could be a replacement of these
	 * attempts. One entry per funding attempt the record knows, holding that
	 * attempt's input outpoints as `txid:vout`.
	 *
	 * LINEAGE, not shape, is what identifies the funding. The script is not
	 * unique: channelKeyDeriver is optional, and without it every channel with
	 * a given peer shares one set of funding pubkeys and therefore one script,
	 * so an older channel's own funding and close sit in this very history and
	 * a legitimate spend of it proves nothing about WHICH channel it was. The
	 * value is not fixed either: BOLT 2 lets a peer change its
	 * funding_output_contribution between RBF attempts, which this
	 * implementation supports, so a replacement can pay a different amount. A
	 * replacement must instead share an input with every attempt it replaces,
	 * which nothing outside this negotiation can arrange and which no other
	 * channel of ours can satisfy: its funding spends coins this one never
	 * pledged.
	 */
	discoverAttemptInputs?: string[][];
	/**
	 * Confirmed script-and-value matches that are not (yet) known to be this
	 * channel's funding: candidates, never conclusions. They keep the watch
	 * reading as PRESENT, so a restored channel whose funding the record
	 * cannot name is never forgotten by the BOLT 2 clock, but nothing else is
	 * done with them. The watched outpoint is not moved, no confirmation is
	 * reported and the recorded funding payload is not retired, because any
	 * of those would act on a transaction that may be a decoy.
	 *
	 * Binding waits for a SPEND of one of them. The output pays a 2-of-2 that
	 * only this channel's two parties can satisfy, so a transaction spending
	 * it exists only if both of them signed one, which nobody who merely
	 * copied the script can arrange. A decoy therefore stays provisional
	 * forever while the search continues past it (issue #463).
	 *
	 * Written only by checkFundingConfirmation, under the ticket check below.
	 * The set answers the same question absence does, and a scan that computed
	 * it before a newer one recorded absence must not put it back (issue #624).
	 */
	provisional?: Array<{ txid: string; outputIndex: number; height: number }>;
	/**
	 * Monotonic dispenser: every confirmation scan of this watch takes the
	 * next value before its first await (issue #463).
	 *
	 * CONFIRMATION half only. The spend half is arbitrated per CHANNEL
	 * instead, by `channelSpendScans`, because a channel has more than one
	 * watch once a splice leaves a pre-splice leg behind and those watches
	 * answer for one shared monitor; a per-watch counter cannot express that.
	 * Do not merge the two.
	 */
	nextScanTicket?: number;
	/**
	 * Ticket of the newest scan whose verdict this watch now holds: an
	 * adopted outpoint, a recorded confirmation, and equally an absence or a
	 * presence, which are verdicts about the same question and were once left
	 * out of the arbitration entirely (issue #593).
	 *
	 * Arbitrating on START order rather than on which scan finishes first is
	 * what makes the answer the same in both interleavings. Overlapping scans
	 * are routine (a subscription callback, a block and the recheck timer each
	 * start one) and each holds a history it fetched before its awaits, so
	 * "first to finish wins" discards the fresher evidence half the time.
	 */
	appliedScanTicket?: number;
	/**
	 * Per-txid results of the discovery scan, so each transaction in the
	 * history is fetched once and not again on every recheck. Transactions are
	 * immutable, so both halves keep: `out` is the index of an output paying
	 * the watched script for the watched value (null if none), and `ins` are
	 * the outpoints it spends, as `txid:vout`.
	 */
	discoveryScan?: Map<string, { out: number | null; ins: string[] }>;
	/**
	 * Whether each candidate txid is a coinbase, once known (issue #2045).
	 * A transaction never changes, so one answer per txid is final.
	 */
	coinbase?: Map<string, boolean>;
	/** Candidate txids whose coinbase answer is being fetched right now. */
	coinbaseLookups?: Set<string>;
}

/**
 * BOLT 2: a fundee MUST wait for at least this many blocks before
 * `channel_ready` when the funding transaction is a coinbase, because no
 * commitment spending it can confirm before then (issue #2045).
 */
const COINBASE_MATURITY = 100;

/** A generic output being watched for spends */
interface IWatchedOutput {
	txid: string;
	outputIndex: number;
	scriptHash: string;
	/**
	 * The spend we last reported to the monitor, if any. The watch is retained after
	 * a spend (not deleted) so a reorg that evicts the spend re-fires the scripthash
	 * subscription and is detected here; these record what we last saw so we can tell
	 * an idempotent re-fire from a genuine eviction.
	 */
	spendTxid?: string;
	spendHeight?: number;
	/**
	 * This spend was SEEDED from persisted state, not observed by this
	 * watcher, so it has not been verified against the chain yet (issue
	 * #576). The first successful check reports it to the monitor even when
	 * txid and height are unchanged: that report is the live evidence the
	 * monitor's finality clock waits for after a restart. Cleared once
	 * reported (or by the eviction branch, which reports on its own).
	 */
	spendUnverified?: boolean;
	/**
	 * Spend scan arbitration for this outpoint (issues #625, #621). One scan at
	 * a time: calls arriving during it request a single follow-up instead of
	 * queueing, so sweep backpressure cannot build an unbounded backlog and no
	 * scan is ever silenced by a later one starting.
	 *
	 * A script hash notification means the history the active scan fetched may
	 * already be wrong, so it invalidates that scan outright. A recheck carries
	 * no such news and only asks for a re-fetch before the verdict is published.
	 *
	 * `activeScanSequence` is the watcher-wide sequence of the scan running now,
	 * which is what a sibling of the same batched spend consults.
	 */
	scanInFlight: boolean;
	rescanRequested: boolean;
	activeScanInvalidated: boolean;
	activeScanSequence?: number;
	/** Settles when the scan running now, follow-ups included, has ended. */
	scanSettled?: Promise<void>;
	/** Whether the last read of the script ended without an answer. */
	unread?: boolean;
}

/**
 * Separates a pre-splice spend watch's registry key from the plain channelId
 * hex every other funding watch is keyed by (issue #479). The pre-splice leg
 * shares a channel with the watch on the post-splice outpoint, so it needs a
 * key of its own; nothing that looks a channel up by id can then reach it.
 */
const PRE_SPLICE_KEY_MARKER = ':presplice:';

/** Registry key for the pre-splice spend watch on one outpoint. */
function preSpliceWatchKey(
	channelId: Buffer,
	txid: string,
	outputIndex: number
): string {
	return `${channelId.toString(
		'hex'
	)}${PRE_SPLICE_KEY_MARKER}${txid}:${outputIndex}`;
}

/**
 * Confirmations a competing spend of a splice input must reach before the
 * splice is declared unconfirmable (issue #760). Six, like IRREVOCABLE_DEPTH:
 * the revert this verdict drives puts the channel back on the funding the
 * splice was meant to replace, and a reorg deep enough to undo six blocks
 * and confirm the splice after all would leave both sides on a spent
 * funding. A mempool-only conflict is never a verdict: the splice may still
 * win.
 */
export const SPLICE_CONFLICT_DEPTH = 6;

/**
 * One input of an in-flight splice this node does not vouch for (a
 * stranger's coin under a depth-locked splice, issue #760), watched for a
 * confirmed spend by anything other than the splice itself.
 */
interface IWatchedSpliceInput {
	channelId: Buffer;
	/** The splice's txid, display byte order. */
	spliceTxid: string;
	/** The input's position in the splice transaction. */
	inputIndex: number;
	/** The spent outpoint, txid in display byte order. */
	txid: string;
	vout: number;
	/**
	 * The outpoint's script hash. Absent when the record that armed the watch
	 * predates inputPrevouts and could not name the script; the first sweep
	 * reads it off the outpoint's own parent transaction, verified by hash.
	 */
	scriptHash?: string;
	/**
	 * The conflicting txid last reported for this input. The verdict fires
	 * once; it fires again only if the chain names a different spender.
	 */
	reportedConflictTxid?: string;
	/**
	 * Per-txid answer to "does this transaction spend the watched outpoint",
	 * so each history entry is fetched once rather than on every block.
	 * Transactions are immutable, so the answer keeps.
	 */
	spendsOutpoint: Map<string, boolean>;
	/**
	 * An input of a zero-conf splice the channel already adopted (issue
	 * #2248), rather than one in flight. Such a watch also reports a
	 * confirmed competing spend below SPLICE_CONFLICT_DEPTH, through
	 * 'splice:input-conflict-seen'.
	 */
	adopted?: boolean;
	/**
	 * The spender and depth last reported through
	 * 'splice:input-conflict-seen', so each depth is reported once.
	 */
	reportedSeen?: string;
	/**
	 * An adopted watch's last check failed fetching the outpoint's parent
	 * transaction, one the server may not hold at all (replaced or evicted,
	 * issue #763). Cleared once the parent is read.
	 */
	parentUnavailable?: boolean;
	/**
	 * That failure has been raised once through 'error' for this input and
	 * parent; later ones only go to 'splice:input-parent-missing', until the
	 * parent appears or the watch ends (issue #2248).
	 */
	parentErrorReported?: boolean;
}

/**
 * What one check of a watched splice input found (issue #2248): nothing,
 * a confirmed competing spend at its depth, or no answer yet because the
 * first header has not arrived. Internal to the watcher: `stale` (the watch
 * was replaced or the watcher restarted during the reads, or a header
 * arrived during them, so an emit was not current) and `unresolved`
 * (the parent transaction the server returned does not name the outpoint)
 * are mapped before a caller sees them.
 */
type SpliceInputCheck =
	| { outcome: 'none' }
	| {
			outcome: 'conflict';
			conflictTxid: string;
			height: number;
			depth: number;
	  }
	| { outcome: 'not-ready' }
	| { outcome: 'stale' }
	| { outcome: 'unresolved' };

/**
 * The per-input first read of an adopted splice's inputs (issue #2248,
 * readSpliceInputsNow), one answer per watched input the server gave a
 * history for.
 */
export type SpliceInputRead = { inputIndex: number } & (
	| { outcome: 'none' }
	| {
			outcome: 'conflict';
			conflictTxid: string;
			height: number;
			depth: number;
	  }
	| { outcome: 'not-ready' }
);

/**
 * A held splice's input read again (issue #2248, readSpliceInputConflict),
 * in precedence order: the splice in a block; a confirmed spender of the
 * outpoint, SPLICE_CONFLICT_DEPTH deep or not (any spender, so a record
 * whose conflict was replaced and mined moves to it); the splice in the
 * history unconfirmed; the recorded conflict in the history unconfirmed;
 * neither. Txids display byte order.
 */
export type SpliceConflictRead =
	| { state: 'splice-confirmed'; height: number }
	| {
			state: 'deep' | 'shallow';
			conflictTxid: string;
			inputIndex: number;
			height: number;
			depth: number;
	  }
	| { state: 'splice-seen' }
	| { state: 'mempool' }
	| { state: 'absent' };

/** Registry key for one watched splice input. */
function spliceInputWatchKey(
	channelId: Buffer,
	spliceTxid: string,
	inputIndex: number
): string {
	return `${channelId.toString('hex')}:${spliceTxid}:${inputIndex}`;
}

/**
 * The part of ChannelManager the watcher drives, so the chain layer does not
 * depend on the concrete manager. ChannelManager satisfies it.
 */
export interface IChainWatcherChannelManager {
	on<
		K extends
			| 'watch:funding'
			| 'broadcast:tx'
			| 'broadcast:void'
			| 'watch:output'
	>(
		event: K,
		listener: ChannelManagerEvents[K]
	): void;
	off<
		K extends
			| 'watch:funding'
			| 'broadcast:tx'
			| 'broadcast:void'
			| 'watch:output'
	>(
		event: K,
		listener: ChannelManagerEvents[K]
	): void;
	listChannels(): Channel[];
	handleNewBlock(blockHeight: number, linked?: boolean): void;
	handleFundingConfirmed(channelId: Buffer, confirmedTxidHex?: TxidHex): void;
	observeAssetFundingBroadcast?(txid: string, raw: Buffer): void;
	observeAssetOpeningPayout?(
		id: Buffer,
		parent: string,
		confirmed: boolean
	): void;
	/**
	 * #2360: one claims pass, at a tip this session has seen, found every
	 * claim of this node's on `close`, a commitment the asset builder
	 * matched with the profile's rules, done: each output it claims or may
	 * take, and each second-level output of its own, spent 6 deep, with
	 * each import of that spend answered. Called at each such pass until it
	 * answers true, the record held: that close is then read no more in
	 * this process (review NOTE-1).
	 */
	observeAssetCloseRecovered?(id: Buffer, close: bitcoin.Transaction): boolean;
	hasAssetSpliceWatch?(id: string, txid: string): boolean;
	/**
	 * Whether a spend of a final funding output is a released asset
	 * conversion candidate of the channel (#2151 Step 4c1, 7.3): its
	 * successor, not a close. A throw counts as false.
	 */
	observeConversionSpend?(
		channelIdHex: string,
		spendingTx: bitcoin.Transaction,
		height: number
	): boolean;
	/**
	 * Whether `spendingTxid`, spending the watched `spent` output, is the
	 * channel's next funding on its latest record's ancestor chain (#2151
	 * Step 5b, section 1): not a close. A throw counts as false.
	 */
	fundingLineageSpend?(
		channelIdHex: string,
		spent: { txid: string; outputIndex: number },
		spendingTxid: string
	): boolean;
	isAssetSpliceSuccessor?(
		id: string,
		txid: string,
		parentOutpoint: string
	): boolean;
	/**
	 * A transaction spends a final funding outpoint 6 deep (#2187 Step 6d,
	 * 3.1): the anchor groups of that outpoint's commitments end with it.
	 * `spender` fetches its raw only when a group waits.
	 */
	endAssetAnchorGroups?(
		id: string,
		outpoint: string,
		spender: () => Promise<Buffer>
	): Promise<void>;
	/**
	 * The part of `endAssetAnchorGroups` that ends an agreed asset close, for
	 * a spend whose anchor groups this node's anchor claim ends (#2283).
	 */
	endAssetClose?(
		id: string,
		outpoint: string,
		spender: () => Promise<Buffer>
	): Promise<void>;
	beginFinalFundingObservation?(
		id: string,
		txid: string,
		index: number,
		minimumDepth: number,
		current: () => boolean
	): (() => void) | undefined;
	suspendAssetSpliceFunding?(id: string, txid: string): void;
	/** Takes the watcher's spend check, or none (ChannelManager.setSpendCheck). */
	setSpendCheck?(check: SpendCheck | undefined): void;
	/** `unspent`: this scan found the splice's output unspent. `tip` is the watcher's (#2417). `proved` is told once the chain's part is read; what is left waits for the wallet host. */
	observeAssetSpliceFunding?(
		id: string,
		txid: string,
		height: number | undefined,
		prove: AssetSpliceInclusionLookup,
		current: () => boolean,
		proveMempoolParent?: AssetSpliceParentLookup,
		unspent?: boolean,
		tip?: number,
		proved?: () => void
	): Promise<void>;
	/** A released conversion candidate with a lock entry (#2151 Step 5a, 2.3). */
	hasConversionLock?(id: string, txid: string): boolean;
	/** Whether a view newer than `tip` left an adopted conversion out (#2417). */
	conversionLeftOutAfter?(id: string, txid: string, tip: number): boolean;
	/** The candidate observed at `height`; `prove` is absent when the backend has no inclusion lookup; `tip` is the watcher's (#2151 Step 5b); `unspent`: this scan found the candidate's output unspent (#2383). */
	observeConversionFunding?(
		id: string,
		txid: string,
		height: number | undefined,
		prove: ((height: number) => Promise<IAssetSpliceAnchor>) | undefined,
		fresh: () => boolean,
		tip?: number,
		unspent?: boolean
	): Promise<void>;
	/** `txid` is the watched funding's (#2151 Step 4c2, section 5). */
	assetOpeningAnchor?(
		id: string,
		txid?: string
	): { missingWitnesses: boolean } | undefined;
	observeAssetOpeningAnchor?(
		id: string,
		atDepth: boolean,
		observed?: bitcoin.Transaction,
		height?: number
	): void;
	finalSpliceParent?(
		id: string,
		txid: string
	): IFinalFundingReference | undefined;
	forgetFinalFundingConfirmation?(id: Buffer, txid?: string): void;
	observeFinalFunding?(
		id: string,
		txid: string,
		height: number | undefined,
		parentAtDepth: boolean
	): void;
	/** Whether the final channels run under mainnet's rules. */
	finalRules?(): boolean;
	noteFinalFundingRead?(id: string, txid: string, unspent?: boolean): void;
	/** A check of a final funding ended; `known`: its history had an answer. */
	finalFundingChecked?(id: string, txid: string, known: boolean): void;
	/** Whether `txid`, which goes to the server now, is the channel's requested exit. `lost`: the server took it before. */
	finalExitSent?(id: string, txid: string, lost: boolean): boolean;
	/** What the channel's end waits for, or null once a block has it. */
	noteFinalExit?(
		id: string,
		waitsFor: FinalExitWait | null,
		why?: string,
		idle?: boolean
	): void;
	/** The server shows a close of this final channel, or none by a read of each of its fundings at this tip. True where the channel goes on without one, under mainnet's rules. */
	noteFinalClose?(id: string, shown: boolean): boolean;
	/** What this final funding spends besides the channel's own output, while coins of this wallet wait for it. */
	finalFundingInputs?(id: string, txid: string): IFundingInput[] | undefined;
	/** Something else has spent an input of this final funding for good, or that does not hold (any more). */
	noteFundingLost?(id: string, txid: string, lost: boolean): void;
	finalResends?(id: string, reads: readonly IFinalFundingRead[]): Buffer[];
	finalEndings?(id: string, outpoint: string): bitcoin.Transaction[];
	finalCloseHeight?(id: string): number | undefined;
	/**
	 * A claims pass over `parent`, which closed the channel, begins: what it
	 * reads of the outputs goes to the channel's row. Undefined for a close
	 * that the manager does not hold.
	 */
	beginFinalClose?(
		id: string,
		parent: bitcoin.Transaction,
		height: number,
		claims: readonly IFinalOutputClaim[]
	): IFinalClosePass | undefined;
	handleFundingSpent(
		channelId: Buffer,
		spendingTx: bitcoin.Transaction,
		blockHeight: number,
		destinationScript: Buffer,
		feeRatePerVbyte?: number,
		revocationBasepointSecret?: Buffer,
		paymentPrivkey?: Buffer,
		network?: bitcoin.Network,
		spentOutpoint?: { txid: string; outputIndex: number }
	): void;
	handleFundingSpendAbsent(
		channelId: Buffer,
		scan?: IFundingSpendScan,
		feeRatePerVbyte?: number
	): boolean;
	handleOutputSpent(
		txid: string,
		outputIndex: number,
		spendingTx: bitcoin.Transaction,
		blockHeight: number
	): void;
	handleOutputUnspent(txid: string, outputIndex: number): void;
	/** Has each output of the refused penalty `raw` claimed on its own. True where that is so, and `raw` is given up. */
	splitPenalty?(raw: Buffer): boolean;
}

/** What the wallet knows of the transactions that can spend a funding. */
export interface IFundingSpends extends ICloseCandidates {
	/** Scripts that every commitment of the peer pays, four at most. */
	scripts(): readonly Buffer[];
	/** Whether the channel's own record has the funding in a block. */
	inBlock(): boolean;
	/** The height at which the channel's own record has this spend. */
	height(txid: string): number | undefined;
}

export interface IChainWatcherConfig {
	/**
	 * What can spend these outputs, which are all of one channel, a private
	 * final one or an ordinary one. While the server has no answer for a
	 * funding, it is asked for them by txid.
	 */
	fundingSpends?: (
		channelId: Buffer,
		outpoints: readonly { txid: string; outputIndex: number }[],
		final: boolean
	) => IFundingSpends | undefined;
	/** Claims for an observed final commitment, using this wallet's destination and fee estimate. */
	finalOutputClaims?: (
		channelId: Buffer,
		parent: bitcoin.Transaction,
		destination: Buffer,
		feeRate: number,
		trimmed?: (hash: Buffer, htlcId: bigint, preimage?: Buffer) => void,
		absent?: (
			hash: Buffer,
			htlcId: bigint,
			preimage?: Buffer,
			received?: true
		) => void
	) => IFinalOutputClaim[];
	sponsorFinalClaim?: (
		id: Buffer,
		tx: bitcoin.Transaction,
		rate: number,
		/** The claim's own rate, by the number of the wallet's coins, in place of `rate`. */
		rateWith?: (coins: number) => number
	) => Promise<bitcoin.Transaction>;
	finalPreimage?: (hash: Buffer, preimage: Buffer) => void;
	finalTimeout?: (id: Buffer, hash: Buffer, htlcId: bigint) => void;
	/** An offered asset HTLC of the private splice profile ended failed on the chain (#2187 Step 6a). */
	finalAssetTimeout?: (id: Buffer, hash: Buffer, htlcId: bigint) => void;
	/** An offered asset HTLC of the private splice profile claimed with its preimage (#2187 Step 6a). */
	finalAssetClaimed?: (
		id: Buffer,
		hash: Buffer,
		htlcId: bigint,
		preimage: Buffer
	) => void;
	/**
	 * A received asset HTLC of the private splice profile ended on the
	 * chain (#2187 Step 6b), 6 deep: fulfilled by a spend that shows its
	 * preimage, failed by one that does not, or failed with no output on
	 * the confirmed commitment. On a revoked commitment every received HTLC
	 * ends failed.
	 */
	finalAssetReceived?: (
		id: Buffer,
		hash: Buffer,
		htlcId: bigint,
		outcome: 'fulfilled' | 'failed'
	) => void;
	backend: IChainBackend;
	channelManager: IChainWatcherChannelManager;
	/** Destination script for sweep outputs (P2WPKH). Falls back to zeros if not set. */
	destinationScript?: Buffer;
	/**
	 * Live sat/vB feerate for sweeps built when a funding spend (remote
	 * force-close / breach) is detected. Without it every sweep and penalty tx
	 * on this path is built at the hardcoded 10 sat/vB default and can sit
	 * below the market rate while the cheater's to_self_delay matures.
	 */
	getSweepFeeRatePerVbyte?: () => number;
	/**
	 * The least time a run of absent answers must span before
	 * 'funding:missing' fires, on top of the three-check debounce. Scans come
	 * in bursts (a subscription, then status notifications on its heels),
	 * so three absences can land within a hundred milliseconds of a watch
	 * moving to a splice output whose transaction has not been broadcast yet
	 * (issue #672). A real absence persists; a burst is not a verdict.
	 * Defaults to 30 seconds; tests pass 0.
	 */
	missingDebounceMs?: number;
	/**
	 * Bytes of confirmed transactions the spend scans keep so a sweep does not
	 * download them again; least recently used goes first. Defaults to 4 MiB;
	 * 0 turns the cache off.
	 */
	confirmedTxCacheBytes?: number;
}

const DEFAULT_MISSING_DEBOUNCE_MS = 30_000;

const errorText = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);

/** Whether `tx` spends the output `at`. */
function spendsOutpoint(
	tx: bitcoin.Transaction,
	at: { txid: string; outputIndex: number }
): boolean {
	return tx.ins.some(
		({ hash, index }) =>
			index === at.outputIndex && txidToDisplayHex(hash) === at.txid
	);
}

/**
 * Compute the Electrum-style script hash for a given scriptPubkey.
 * SHA256(scriptPubkey) with bytes reversed (little-endian hex).
 */
export function computeScriptHash(scriptPubkey: Buffer): string {
	const hash = sha256(scriptPubkey);
	return Buffer.from(hash).reverse().toString('hex');
}

/**
 * Chain verdict on a dual-funding peer's claimed prevout (issue #311).
 * 'unspent' = the outpoint exists unspent; 'spent-or-missing' = POSITIVE
 * evidence refutes the claim (the tx is confirmed on this script and its
 * output is no longer in the unspent set); 'unknown' = no conclusive answer
 * (disconnected, timeout, tx not indexed by this server) and callers must
 * fail open. Absence alone is NEVER conclusive: BOLT 2 permits unconfirmed
 * inputs, and a valid unconfirmed parent may simply not have reached this
 * server yet.
 */
export type RemoteInputVerdict = 'unspent' | 'spent-or-missing' | 'unknown';

/**
 * Best-effort chain verification that a peer-claimed prevout exists unspent
 * (issue #311). Interactive-tx validation is otherwise pure self-consistency
 * over bytes the peer chose. Queries the prevout script's unspent set and
 * history in parallel; only positive evidence of a spend reports
 * 'spent-or-missing'. Never throws.
 */
export async function classifyRemoteFundingInput(
	backend: IChainBackend,
	outpoint: { txidDisplayHex: string; vout: number; scriptPubKey: Buffer }
): Promise<RemoteInputVerdict> {
	// Without the unspent set there is no positive evidence path at all.
	if (!backend.listUnspent) return 'unknown';
	const scriptHash = computeScriptHash(outpoint.scriptPubKey);
	const [unspent, history] = await Promise.all([
		backend.listUnspent(scriptHash).catch(() => null),
		backend.getScriptHashHistory(scriptHash).catch(() => null)
	]);
	if (
		unspent?.some(
			(u) =>
				u.txid === outpoint.txidDisplayHex && u.outputIndex === outpoint.vout
		)
	) {
		return 'unspent';
	}
	if (!unspent || !history) return 'unknown';
	const entry = history.find((h) => h.txid === outpoint.txidDisplayHex);
	// Absent from the history: NOT conclusive. This server may simply not
	// have indexed a valid unconfirmed parent yet, and BOLT 2 permits
	// unconfirmed inputs, so treating absence as refutation would falsely
	// abort honest opens. Fail open.
	if (!entry) return 'unknown';
	// Confirmed on chain but not in the unspent set: the output provably
	// existed and has been spent. Unconfirmed (height <= 0): servers index
	// mempool utxos inconsistently, so absence from listunspent proves
	// nothing; fail open.
	return entry.height > 0 ? 'spent-or-missing' : 'unknown';
}

/**
 * Chain verdict on a gossiped channel's funding output (issue #1105).
 * 'proven' = unspent at the SCID's height, transaction index and output
 * index, paying the 2-of-2 of the announced bitcoin keys. 'refuted' = the
 * server answered with no such output although the SCID is deep enough to
 * need one: fabricated, or since closed. 'unknown' = the answer settles
 * nothing. 'unavailable' = no answer; ask again later.
 */
export type AnnouncedFundingVerdict =
	| 'proven'
	| 'refuted'
	| 'unknown'
	| 'unavailable';

/**
 * Confirmations after which a missing funding output refutes an
 * announcement: channels are announced at 6, and the other 6 cover a server
 * that lags the tip this node last recorded.
 */
const FUNDING_REFUTE_DEPTH = 12;

/**
 * Check a channel_announcement's SCID against the chain. Never throws.
 */
export async function classifyAnnouncedChannelFunding(
	backend: IChainBackend,
	announcement: {
		shortChannelId: Buffer;
		bitcoinKey1: Buffer;
		bitcoinKey2: Buffer;
	},
	tipHeight: number
): Promise<AnnouncedFundingVerdict> {
	if (!backend.listUnspent || !backend.getTransactionMerkleProof) {
		return 'unknown';
	}
	let scid: ReturnType<typeof decodeShortChannelId>;
	let scriptHash: string;
	try {
		scid = decodeShortChannelId(announcement.shortChannelId);
		scriptHash = computeScriptHash(
			createFundingScript(announcement.bitcoinKey1, announcement.bitcoinKey2)
				.p2wshOutput
		);
	} catch {
		return 'unknown';
	}
	let unspent: Awaited<ReturnType<NonNullable<IChainBackend['listUnspent']>>>;
	try {
		unspent = await backend.listUnspent(scriptHash);
	} catch {
		return 'unavailable';
	}
	// Height 0 is the mempool, which an SCID can never name.
	const candidates = unspent.filter(
		(u) =>
			u.height > 0 &&
			u.height === scid.block &&
			u.outputIndex === scid.outputIndex
	);
	for (const u of candidates) {
		let txIndex: number;
		try {
			txIndex = (await backend.getTransactionMerkleProof(u.txid, u.height))
				.txIndex;
		} catch {
			return 'unavailable';
		}
		// A backend that cannot place a transaction may still report index 0
		// (the coinbase), so index 0 can never prove a position.
		if (txIndex !== 0 && txIndex === scid.txIndex) return 'proven';
	}
	// The right output in a transaction at another index proves nothing
	// either way, for the same reason.
	if (candidates.length > 0) return 'unknown';
	return tipHeight - scid.block + 1 >= FUNDING_REFUTE_DEPTH
		? 'refuted'
		: 'unknown';
}

/**
 * Watches the blockchain for funding confirmations, output spends,
 * and new blocks, bridging these events to the ChannelManager.
 *
 * Events:
 * - 'funding:confirmed' (channelId: Buffer, txid: string): the watched txid
 *   (display byte order) that reached depth, so listeners can tell a splice
 *   confirmation from the original funding without trusting channel state
 * - 'funding:seen' (channelId: Buffer, txid: string, height: number): the
 *   watched txid (display byte order) is in a block, at whatever depth. The
 *   fact 'funding:confirmed' does not carry: a splice spends the old funding
 *   output the moment it is mined, while its lock waits for the depth (issue
 *   #764). Edge-triggered, and re-fired at a new height
 * - 'funding:unseen' (channelId: Buffer, txid: string): a transaction reported
 *   by 'funding:seen' is not in a block any more (reorged back to the mempool,
 *   or absent past the missing debounce)
 * - 'funding:depth-lost' (channelId: Buffer, txid: string): a final opening
 *   no longer has live evidence for its unspent funding at the required depth
 * - 'funding:spent' (channelId: Buffer, spendingTx: Transaction)
 * - 'funding:missing' (channelId: Buffer, txid: string): the watched funding
 *   tx disappeared from mempool AND chain before confirming (evicted/replaced).
 *   Latched: it fires once per continuous absence, so a consumer running a
 *   per-block policy against it must also poll getFundingPresence (issue #463)
 * - 'funding:recovered' (channelId: Buffer, txid: string): a funding reported
 *   missing is accounted for again, either back in mempool or chain or backed
 *   by provisional on-chain evidence. Edge-triggered on the report clearing,
 *   and the exact counterpart of the 'funding:missing' above (issue #593)
 * - 'funding:discovered' (channelId: Buffer, txid: string): a restored watch
 *   bound to a funding in the script's history that the restored record never
 *   named, having seen it spent by the two parties that alone can (issue #463)
 * - 'funding:presplice-retired' (channelId: Buffer, txid: string,
 *   outputIndex: number): a superseded pre-splice outpoint was seen spent by
 *   the splice, so its extra watch and the durable record behind it retire
 * - 'splice:input-conflict' (channelId: Buffer, spliceTxid: string,
 *   conflictTxid: string, inputIndex: number, height: number, current:
 *   boolean): an input of
 *   an in-flight splice that this node does not vouch for was spent by
 *   another transaction, confirmed SPLICE_CONFLICT_DEPTH deep while the
 *   splice itself is unconfirmed, so the splice can never confirm (issue
 *   #760). Once per watched input; again only if the spender changes. A
 *   mempool-only conflict is not reported. A released asset conversion's
 *   candidate watches all its non-shared inputs, its own included (#2151
 *   Step 6b), and `height` is the conflict's block height. The sixth
 *   argument, `current`, is false when a header arrived during the check's
 *   reads. Such an emit is not latched, and comes again at the next block
 *   while the conflict is still at depth (#2151 Step 6c2). An input of a
 *   zero-conf splice the channel already adopted (issue #2248) is watched
 *   the same way, this node's own wallet inputs included
 * - 'splice:input-conflict-seen' (channelId: Buffer, spliceTxid: string,
 *   conflictTxid: string, inputIndex: number, height: number, depth:
 *   number, current: boolean): an input of an adopted zero-conf splice
 *   (issue #2248) was spent by another transaction now confirmed, below
 *   SPLICE_CONFLICT_DEPTH. Once per spender and depth; `current` as for
 *   'splice:input-conflict', and a stale emit is not latched. Not a
 *   verdict: the splice may still win a reorg
 * - 'splice:input-parent-missing' (channelId: Buffer, spliceTxid: string,
 *   inputIndex: number, parentTxid: string, error: string): an adopted
 *   zero-conf splice's input could not be checked because the server gave
 *   no parent transaction for it (issue #2248). The first such failure per
 *   input and parent goes to 'error'; this reports the later ones, until the
 *   parent is read or the watch ends
 * - 'announcement:depth' (channelId: Buffer, height: number, txIndex: number)
 * - 'output:spent' (txid: string, outputIndex: number)
 * - 'output:unspent' (txid: string, outputIndex: number)
 * - 'watch:output:requested' (txid: string, outputIndex: number): this watcher
 *   needs an output watched and cannot arm it itself
 * - 'block' (height: number)
 * - 'broadcast:success' (txid: string): also when the backend refuses a
 *   transaction because it already has it, mined or in the mempool (issue
 *   #921)
 * - 'broadcast:failure' (error: Error, txid?: string): txid in display
 *   order when the payload decoded (issue #1062)
 * - 'broadcast:permanent_failure' (error: Error, txid: string): retries
 *   exhausted; the transaction leaves the watcher's queue
 * - 'error' (error: Error)
 *
 * CONTRACT: register an 'error' listener. Chain failures are reported there
 * and NOWHERE else, and with no listener attached they are dropped rather than
 * thrown. EventEmitter's default is to throw on an unhandled 'error', which for
 * a component that emits from a dozen promise catches means a background chain
 * failure terminates the process, including during shutdown. LightningNode
 * registers one (surfaced as node:error with code CHAIN_WATCHER_ERROR); a
 * consumer driving ChainWatcher directly must do the same.
 */
/**
 * A failed funding watch queued for retry: the registration itself, which the
 * retry re-subscribes in place. The watch is never rebuilt from its
 * parameters, so nothing it knows is lost to a retry: the candidate set and
 * the attempt lineage (a narrower re-arm would silently disable RBF
 * discovery, issues #360 and #463), the sighting a restored record seeded
 * (issue #764), and the absence debounce a watch that keeps failing to
 * subscribe is still counting through the per-block scans.
 *
 * A queued failure must not be replayed once a NEWER registration for the
 * same channel has taken its place: an RBF that re-armed the watch with the
 * replacement's candidate set would otherwise be clobbered back to the stale
 * set, and the attempt that actually confirmed would go unseen. Identity, not
 * equality: the entry is replayable only while it is still the watch the
 * registry holds.
 */
interface IFailedFundingWatch {
	key?: string;
	watched: IWatchedFunding;
}

/** A failed output watch queued for retry */
interface IFailedOutputWatch {
	/**
	 * Retry the registered object by identity. Rebuilding it would reset spend
	 * evidence and scan state, while retrying after replacement would revive a
	 * stale watch.
	 */
	key: string;
	watched: IWatchedOutput;
}

/** A failed broadcast queued for retry */
interface IFailedBroadcast {
	rawTx: Buffer;
	txidHex: string;
	retryCount: number;
	/** What the server said when it refused it last. */
	refusal?: string;
}

/** Maximum number of blocks to retry a failed broadcast before emitting permanent failure */
const MAX_BROADCAST_RETRIES = 12;

/** The blocks after which a claim goes again whose output is spent, as the server says. */
const REFUSED_CLAIM_BLOCKS = 6;

/** A penalty for several outputs that the server refuses again at so many blocks in a row is split, whatever for. */
const REFUSED_PENALTY_BLOCKS = 4;

/**
 * Safety-net re-check interval. New-block events drive confirmation detection,
 * but they only fire ~every 10 min and can be missed entirely if the header /
 * script-hash subscriptions failed to establish during an Electrum outage. This
 * timer re-checks watched funding outputs (and retries failed subscriptions)
 * independently of the subscription state, so a channel whose funding confirmed
 * while we were disconnected self-heals to NORMAL within this window.
 */
const RECHECK_INTERVAL_MS = 60_000;

/**
 * Default byte budget for the confirmed transactions the spend scans keep in
 * memory (issue #1678). Every block and every recheck re-reads each watched
 * script's history, and a spliced channel's history keeps every earlier
 * splice, so without this each sweep downloads those transactions again.
 */
const DEFAULT_CONFIRMED_TX_CACHE_BYTES = 4 * 1024 * 1024;

/** How many transactions of one script are read at a block, the newest, to find the spend of a funding. */
const SCRIPT_ENTRIES_READ = 20;

/**
 * What a confirmation scan hands the spend scan it starts (issue #775): the
 * outpoint it actually saw in a block, since a watch below `minimumDepth`
 * may still name another RBF attempt, and the history it already holds, so
 * both verdicts come from one round trip. The history is safe to reuse only
 * because the caller starts the spend scan synchronously after applying its
 * own verdict: the spend ticket is then taken in verdict order.
 */
interface IFundingSpendScanInput {
	outpoint?: { txid: string; outputIndex: number };
	history?:
		| Array<{ txid: string; height: number }>
		// Read once the scan has its ticket.
		| (() => Promise<Array<{ txid: string; height: number }>>);
}

/** Spend-scan arbitration state for one channel. */
interface IChannelSpendScan {
	/** Monotonic dispenser: every scan takes the next value when it starts. */
	nextTicket: number;
	/** Ticket of the scan whose verdict the channel's monitor now holds. */
	appliedTicket: number;
	/**
	 * Ticket of the newest scan that ran to COMPLETION, per outpoint
	 * ("txid:vout"). appliedTicket advances only when the monitor applies a
	 * verdict, and a successful no-spend scan of an outpoint the monitor
	 * holds nothing about applies none, so on its own it left an older scan
	 * stalled in getTransaction free to resume afterwards and report a spend
	 * the newer history no longer contained. Per outpoint, because a
	 * completed scan is evidence about ITS outpoint and nothing else.
	 */
	completedByOutpoint: Map<string, number>;
}

export class ChainWatcher extends EventEmitter {
	private backend: IChainBackend;
	private channelManager: IChainWatcherChannelManager;
	private watchedFundings: Map<string, IWatchedFunding> = new Map(); // channelIdHex → funding
	/**
	 * Spend-scan arbitration, per CHANNEL (issues #468, #479).
	 *
	 * A channel has more than one watch once a splice leaves a pre-splice leg
	 * behind, and every one of them reports into the same monitor, so "is my
	 * answer still the freshest" is a question about the channel and not about
	 * one watch. Overlapping scans are routine: a block, a script hash
	 * notification and the recheck timer each start one, and each carries a
	 * history it fetched before its awaits.
	 */
	private channelSpendScans: Map<string, IChannelSpendScan> = new Map();
	private watchedOutputs: Map<string, IWatchedOutput> = new Map(); // "txid:vout" → output
	/**
	 * Inputs of in-flight splices watched for a confirmed competing spend
	 * (issue #760), keyed by channel, splice txid and input index. Swept per
	 * block and by the recheck timer; a script hash subscription would buy
	 * nothing, since the verdict needs SPLICE_CONFLICT_DEPTH blocks anyway.
	 */
	private watchedSpliceInputs: Map<string, IWatchedSpliceInput> = new Map();

	/**
	 * Dispenser for output spend scans, watcher-wide rather than per outpoint. A
	 * batched spend (a penalty, an aggregated HTLC claim) is one transaction over
	 * several watched outpoints, and the monitor dates every input it spends from
	 * whichever report arrives, so "whose history is fresher" has to be a question
	 * two different outpoints can answer against each other (issue #621).
	 */
	private outputScanSequence = 0;
	/**
	 * The newest verdict each spending transaction has been given, keyed by its
	 * txid. A batched spend is one transaction over several watched outpoints,
	 * and the monitor dates a whole batch from whichever member reports, so the
	 * unit of evidence is the transaction: a per-outpoint counter cannot see a
	 * stale member coming, since that member is the newest scan its own outpoint
	 * ever had (issue #621). A transaction confirms at one height, so a scan that
	 * disagrees with a fresher one about it is simply out of date.
	 *
	 * Read only to decide whether a verdict needs re-checking before it is
	 * published, never to suppress one. A scan silenced by a sibling leaves its
	 * own outpoint unreported to the monitor, which fans a report out only to
	 * outputs already recorded against that transaction, and its watch holding
	 * evidence nothing will come back to correct.
	 */
	private outputSpendVerdicts: Map<
		string,
		{ height?: number; sequence: number }
	> = new Map();
	/**
	 * Raw bytes of transactions the spend scans read at a confirmed height,
	 * keyed by display txid, oldest use first. See
	 * DEFAULT_CONFIRMED_TX_CACHE_BYTES.
	 */
	private confirmedTxs: Map<string, Buffer> = new Map();
	private confirmedTxBytes = 0;
	private readonly confirmedTxCacheBytes: number;
	private failedFundingWatches: IFailedFundingWatch[] = [];
	private failedOutputWatches: IFailedOutputWatch[] = [];
	private failedBroadcasts: IFailedBroadcast[] = [];
	// Transactions the channel manager gave up, which are not retried: the
	// commitment of an asset channel and its children, once another
	// transaction spent the funding output in a block.
	private voidBroadcasts = new Set<string>();
	/** The transactions handed to the server since the last header. */
	private sentAtTip = new Set<string>();
	/**
	 * Under mainnet's rules, the refusals told of what a final channel sends
	 * again at each tip, by transaction and with their numbers left out.
	 */
	private finalRefusals = new Map<string, Set<string>>();
	/** The exits and closes among them that were refused for a spent funding. */
	private refusedAsSpent = new Set<string>();
	/** The exits that the server took, or showed. */
	private takenExits = new Set<string>();
	/**
	 * The child that last went with a transaction which the server does not
	 * show, by txid, and the height at which the two had no answer.
	 */
	private wentWith = new Map<string, { child: string; silentAt?: number }>();
	/** Whether the server's last answer was that it takes no two at once. */
	private noPackages = false;
	private currentBlockHeight = 0;
	private tipGeneration?: number;
	private tipObservation = 0;
	private started = false;
	/** Whether the recheck timer has run since the start. */
	private recheckRan = false;
	/**
	 * Bumped on every start() and stop(). Chain work captures the generation it
	 * began in and re-checks it after every await, so a request that resolves
	 * after teardown cannot advance the ChannelManager, and a stale callback
	 * from a previous run cannot act on a restarted watcher. `started` alone is
	 * not enough for the second case.
	 */
	private lifecycleGeneration = 0;
	/**
	 * Bumped by stop() alone. What was handed to the server, or waits to be,
	 * outlives a start that failed, and only a stop() ends it.
	 */
	private stops = 0;
	/**
	 * Whether the watcher will accept NEW chain work. True from construction, so
	 * registration on a watcher that has never been started keeps working, false
	 * from an explicit stop() until the next start().
	 *
	 * The generation alone cannot express this: it retires work that was already
	 * inside the watcher, but an operation that crosses its own await OUTSIDE
	 * the watcher (LightningNode.watchRecoveredFundingOutput fetching a funding
	 * tx, say) and calls in for the first time afterwards would default to the
	 * post-stop generation and pass every check.
	 */
	private acceptingWork = true;
	private destinationScript: Buffer;
	private readonly finalOutputClaims?: IChainWatcherConfig['finalOutputClaims'];
	/** Channel and height of each peer secret conflict already reported. */
	private reportedPeerSecretConflicts?: Set<string>;
	private readonly sponsorFinalClaim?: IChainWatcherConfig['sponsorFinalClaim'];
	private readonly finalPreimage?: IChainWatcherConfig['finalPreimage'];
	private readonly finalTimeout?: IChainWatcherConfig['finalTimeout'];
	private readonly finalAssetTimeout?: IChainWatcherConfig['finalAssetTimeout'];
	private readonly finalAssetClaimed?: IChainWatcherConfig['finalAssetClaimed'];
	private readonly finalAssetReceived?: IChainWatcherConfig['finalAssetReceived'];
	private readonly observedFinalTimeouts = new Set<string>();
	/** #2187 Step 6d (3.1): the outpoints whose anchor groups' end threw, reported once. */
	private readonly anchorEndFaults = new Set<string>();
	/**
	 * #2187 Step 6c1 (1.4 with v1.1 MUST-2 and NIT-9): each channel's last
	 * full claims pass, the coins each of its outputs' claims may still take.
	 */
	private readonly finalSponsorNeeds = new Map<string, Map<string, number>>();
	private readonly observedFinalPreimages = new Set<string>();
	/** Offered asset HTLC outputs already reported claimed (#2187 Step 6a, v1.1 MUST-2). */
	private readonly observedFinalAssetClaims = new Set<string>();
	/**
	 * The outputs of closes that were claimed while the server had no answer for
	 * their script. `again`: the height from which one goes again that it has
	 * refused since a block has a spend.
	 */
	private readonly unlistedClaims = new Map<string, { again?: number }>();
	/** Which transactions the server proves to be in a block, at the last tip. */
	private blockProofs = { tip: -1, of: new Map<string, Promise<boolean>>() };
	private readonly fundingSpends?: IChainWatcherConfig['fundingSpends'];
	private readonly closeSearch: CloseSearch<IWatchedFunding>;
	private historyReads = 0;
	/** Whether the last header is known to build on the one before it. */
	private tipLinked = false;

	private getSweepFeeRatePerVbyte?: () => number;
	private readonly missingDebounceMs: number;
	private _recheckTimer: ReturnType<typeof setInterval> | null = null;

	constructor(config: IChainWatcherConfig) {
		super();
		this.backend = config.backend;
		this.channelManager = config.channelManager;
		this.destinationScript = config.destinationScript || Buffer.alloc(22);
		this.getSweepFeeRatePerVbyte = config.getSweepFeeRatePerVbyte;
		this.finalOutputClaims = config.finalOutputClaims;
		this.sponsorFinalClaim = config.sponsorFinalClaim;
		this.finalPreimage = config.finalPreimage;
		this.finalTimeout = config.finalTimeout;
		this.finalAssetTimeout = config.finalAssetTimeout;
		this.finalAssetClaimed = config.finalAssetClaimed;
		this.finalAssetReceived = config.finalAssetReceived;
		this.missingDebounceMs =
			config.missingDebounceMs ?? DEFAULT_MISSING_DEBOUNCE_MS;
		this.confirmedTxCacheBytes =
			config.confirmedTxCacheBytes ?? DEFAULT_CONFIRMED_TX_CACHE_BYTES;
		this.fundingSpends = config.fundingSpends;
		this.closeSearch = new CloseSearch<IWatchedFunding>({
			ask: (txids) => this.backend.findTransactions!(txids),
			candidates: (watched) => this.spendsOf(watched),
			look: (watched) => this.spendByScripts(watched),
			found: (watched, txid, raw) => this.spendFound(watched, txid, raw),
			failed: (error) => this.emitError(error as Error)
		});

		this.wireChannelManagerEvents();
	}

	/**
	 * Every internal 'error' emit goes through here. EventEmitter THROWS when
	 * 'error' is emitted with no listener, and this class emits it from a dozen
	 * promise catches that can land at any time, including after teardown. A
	 * background chain failure must not become a process crash.
	 */
	private emitError(err: Error): void {
		if (this.listenerCount('error') === 0 || !isReported(err)) return;
		this.emit('error', err);
	}

	/**
	 * Update the destination script used when a force-close is detected and a
	 * new monitor is created. Lets the node redirect sweeps to a wallet-owned
	 * address once one becomes available (e.g. after Electrum connects).
	 */
	setDestinationScript(destinationScript: Buffer): void {
		this.destinationScript = destinationScript;
	}

	/** `starting` until the server has answered; after a refusal, `stopped`. */
	get state(): 'stopped' | 'starting' | 'running' {
		if (!this.started) return 'stopped';
		return this._recheckTimer ? 'running' : 'starting';
	}

	/**
	 * Start watching the blockchain. Subscribes to block headers.
	 */
	async start(): Promise<void> {
		if (this.started) return;
		this.acceptingWork = true;
		this.started = true;
		this.recheckRan = false;
		const generation = ++this.lifecycleGeneration;

		// stop() detaches the ChannelManager subscriptions, so a restarted
		// watcher has to re-arm them or it never sees another channel event.
		this.wireChannelManagerEvents();

		try {
			// The backend keeps this callback: ElectrumBackend holds one header
			// callback and re-invokes it across reconnects, and stopping the
			// watcher does not clear it. Gate it on the generation, or headers
			// arriving after teardown still advance the ChannelManager.
			await this.backend.subscribeToHeaders((height, linked) => {
				if (!this.isCurrentGeneration(generation)) return;
				this.handleNewBlock(height, linked);
			});
		} catch (err) {
			if (this.lifecycleGeneration === generation) {
				// A watcher with no header subscription and no recheck timer would
				// accept watches it can never check, so it stops accepting work
				// until a start() succeeds. The throw is the loud half of this.
				// What the ChannelManager sends meanwhile, a commitment for one,
				// it asks for once: that waits for the next start's first header.
				this.started = false;
				this.acceptingWork = false;
				++this.lifecycleGeneration;
				this.unwireWatchEvents();
			}
			throw err;
		}

		if (!this.isCurrentGeneration(generation)) return;

		// Safety net: periodically re-check watched funding outputs even without a
		// new-block event, so a confirmation missed during an Electrum outage is
		// picked up promptly instead of waiting for the next block (or forever, if
		// the header subscription itself failed to (re)establish).
		if (!this._recheckTimer) {
			this._recheckTimer = setInterval(() => {
				if (!this.isCurrentGeneration(generation)) return;
				this.recheckRan = true;
				this.recheckAllWatches();
			}, RECHECK_INTERVAL_MS);
			if (this._recheckTimer.unref) this._recheckTimer.unref();
		}
	}

	/**
	 * True while the watcher is still in the lifecycle generation the caller
	 * began in. Chain work must re-check this after every await before touching
	 * the ChannelManager or emitting.
	 *
	 * Deliberately not gated on `started`: watchFundingOutput, watchOutputByTxid
	 * and rearmAnnouncementTracking are public and documented to work on a
	 * watcher that has never been started, and requiring `started` would turn
	 * those into silent no-ops. stop() bumps the generation, so anything that
	 * needs retiring is retired either way.
	 */
	private isCurrentGeneration(generation: number): boolean {
		return this.acceptingWork && this.lifecycleGeneration === generation;
	}

	/**
	 * Whether a queued failed funding watch has been overtaken by a newer
	 * registration for the same channel, and must therefore be dropped rather
	 * than retried.
	 *
	 * watchFundingOutput registers by map overwrite, so replaying a stale
	 * entry would reinstate the candidate set (and current txid) of a watch
	 * that has since been replaced — the shape a post-signatures RBF produces
	 * whenever the first registration's subscription failed and the
	 * replacement's succeeded. The confirmed attempt would then be absent from
	 * the watched set and go unnoticed. Compared by identity: the entry stays
	 * replayable only while the map still holds the very object it failed for.
	 */
	private isSupersededFundingWatch(entry: IFailedFundingWatch): boolean {
		return (
			this.watchedFundings.get(
				entry.key ?? entry.watched.channelId.toString('hex')
			) !== entry.watched
		);
	}

	/**
	 * Re-check every watched funding output for confirmation and retry any failed
	 * subscriptions, independently of new-block / subscription callbacks. Safe to
	 * call at any time (idempotent). Call it after the Electrum connection is
	 * (re)established for fast recovery; the periodic timer also invokes it.
	 */
	recheckAllWatches(): void {
		this.closeSearch.minute();
		// Retry failed funding-watch subscriptions (re-subscribe + immediate check).
		if (this.failedFundingWatches.length > 0) {
			const pending = [...this.failedFundingWatches];
			this.failedFundingWatches = [];
			for (const w of pending) {
				if (this.isSupersededFundingWatch(w)) continue;
				this.resubscribeFundingWatch(w, this.lifecycleGeneration).catch(() => {
					/* re-queued inside resubscribeFundingWatch */
				});
			}
		}
		// Retry failed output-watch subscriptions.
		this.retryFailedOutputSubscriptions(this.lifecycleGeneration);
		// Re-check unconfirmed fundings and watched output spends directly.
		for (const [key, watched] of this.watchedFundings) {
			if (!watched.confirmed || watched.finalFundingValueSat !== undefined) {
				this.checkFundingConfirmation(key).catch((err) => this.emitError(err));
				continue;
			}
			// A CONFIRMED watch is looking for one thing: the spend that closes
			// the channel. Its spend subscription can have failed, or been lost
			// with a reconnect, and nothing else would ever look again, so the
			// close would sit on chain unhandled forever. Fully resolved
			// watches are retired by the node, so anything still here is still
			// waiting for that spend (issue #463).
			this.checkFundingSpent(watched, this.lifecycleGeneration, key).catch(
				(err) => this.emitError(err)
			);
		}
		for (const key of this.watchedOutputs.keys()) {
			this.checkOutputSpend(key).catch((err) => this.emitError(err));
		}
		this.checkSpliceInputConflicts(this.lifecycleGeneration);
	}

	/**
	 * Remove a watched funding entry by channel ID (memory cleanup after channel close).
	 * Returns true if the entry was found and removed.
	 */
	removeWatchedFunding(channelId: Buffer): boolean {
		// Any pre-splice spend watch goes with it: the callers are the
		// channel:resolved handler and the funding-missing void, and after
		// either there is no channel left for a breach to be reported against
		// (issue #479). The return still answers for the channel's own entry.
		for (const key of this.preSpliceWatchKeysFor(channelId)) {
			this.watchedFundings.delete(key);
		}
		// Safe to drop the channel's spend-scan arbitration with its watches: a
		// scan still in flight is retired by the map-identity guard, which no
		// longer finds its watch, whatever the ticket state says.
		this.channelSpendScans.delete(channelId.toString('hex'));
		this.unwatchSpliceInputs(channelId);
		const key = channelId.toString('hex');
		const watched = this.watchedFundings.get(key);
		if (watched?.finalFundingValueSat !== undefined)
			this.setFinalFundingDepth(watched, 0);
		return this.watchedFundings.delete(key);
	}

	/**
	 * Stop watching. Clears all watched outputs.
	 */
	stop(): void {
		this.closeSearch.stop();
		this.unlistedClaims.clear();
		this.observedFinalTimeouts.clear();
		this.anchorEndFaults.clear();
		this.observedFinalPreimages.clear();
		this.observedFinalAssetClaims.clear();
		// Refuses new work as well as retiring work already in flight: an outer
		// operation that began before stop() can still call in for the first
		// time afterwards, and it would otherwise be handed this new generation.
		this.acceptingWork = false;
		this.started = false;
		// Retires every in-flight operation: anything that resolves from here on
		// sees a generation it does not own and returns without acting.
		++this.lifecycleGeneration;
		++this.stops;
		if (this._recheckTimer) {
			clearInterval(this._recheckTimer);
			this._recheckTimer = null;
		}
		for (const watched of this.watchedFundings.values()) {
			this.channelManager.suspendAssetSpliceFunding?.(
				watched.channelId.toString('hex'),
				watched.txid
			);
			if (watched.finalFundingValueSat !== undefined)
				this.channelManager.observeFinalFunding?.(
					watched.channelId.toString('hex'),
					watched.txid,
					undefined,
					false
				);
			if (watched.finalFundingValueSat !== undefined)
				this.setFinalFundingDepth(watched, 0);
		}
		this.watchedFundings.clear();
		this.channelSpendScans.clear();
		this.watchedOutputs.clear();
		this.outputSpendVerdicts.clear();
		this.watchedSpliceInputs.clear();
		this.confirmedTxs.clear();
		this.confirmedTxBytes = 0;
		this.failedFundingWatches.length = 0;
		this.failedOutputWatches.length = 0;
		this.failedBroadcasts.length = 0;
		this.voidBroadcasts.clear();
		this.sentAtTip.clear();
		this.finalRefusals.clear();
		this.refusedAsSpent.clear();
		this.takenExits.clear();
		this.wentWith.clear();
		this.noPackages = false;

		// Detach from the ChannelManager, so a stopped watcher stops acting on
		// channel events. It used to keep broadcasting after node.destroy().
		// start() re-arms these.
		this.unwireChannelManagerEvents();

		// Deliberately NOT removeAllListeners(): those are the consumer's
		// handlers, including the node's 'error' handler, and in-flight chain
		// requests still reject after stop(). Removing them turned an ordinary
		// shutdown into a crash, and left the watcher permanently deaf if it was
		// ever restarted.
	}

	/**
	 * Get the current block height as known by the watcher.
	 */
	getCurrentBlockHeight(): number {
		return this.currentBlockHeight;
	}

	/**
	 * Watch a funding output for confirmation.
	 */
	async watchFundingOutput(
		channelId: Buffer,
		txid: string,
		outputIndex: number,
		minimumDepth: number,
		scriptPubkey: Buffer,
		// Captured by whatever operation is registering this watch, so a stop()
		// during either await retires the whole registration.
		generation: number = this.lifecycleGeneration,
		// Post-signatures RBF: every candidate funding tx of this open
		// (display-order txids). All candidates pay scriptPubkey.
		candidates?: Array<{ txid: string; outputIndex: number }>,
		// Restored records only: the input lineage of every attempt the record
		// knows, to recognize a replacement it does not name (see
		// discoverAttemptInputs).
		discoverAttemptInputs?: string[][],
		// The sighting the caller's own durable record already holds (issue
		// #764). 'funding:seen' / 'funding:unseen' are edge-triggered off the
		// watch, so a watch re-armed with no prior sighting cannot retract one:
		// a splice reorged out while the node was offline would leave the record
		// naming a height the chain no longer has.
		seenHeight?: number
	): Promise<void> {
		return this.registerFundingWatch(
			channelId,
			txid,
			outputIndex,
			minimumDepth,
			scriptPubkey,
			generation,
			{
				seenHeight,
				seenTxid: seenHeight !== undefined ? txid : undefined,
				candidates: candidates?.length ? candidates : undefined,
				discoverAttemptInputs: discoverAttemptInputs?.length
					? discoverAttemptInputs
					: undefined
			}
		);
	}

	/** Keep checking the authenticated funding output of a final channel after it reaches depth. */
	watchFinalFundingOutput(
		channelId: Buffer,
		txid: string,
		outputIndex: number,
		minimumDepth: number,
		script: Buffer,
		valueSat: number,
		splice = false
	): Promise<void> {
		return this.registerFundingWatch(
			channelId,
			txid,
			outputIndex,
			minimumDepth,
			script,
			this.lifecycleGeneration,
			{ finalFundingValueSat: valueSat },
			splice
				? channelId.toString('hex') + '/' + txid + ':' + outputIndex
				: undefined
		);
	}

	private async registerFundingWatch(
		channelId: Buffer,
		txid: string,
		outputIndex: number,
		minimumDepth: number,
		script: Buffer,
		generation: number,
		options: Pick<
			IWatchedFunding,
			| 'seenHeight'
			| 'seenTxid'
			| 'candidates'
			| 'discoverAttemptInputs'
			| 'finalFundingValueSat'
		>,
		registryKey?: string
	): Promise<void> {
		if (!this.isCurrentGeneration(generation)) return;
		const scriptHash = computeScriptHash(script);
		const key = registryKey ?? channelId.toString('hex');
		const watched: IWatchedFunding = {
			channelId,
			txid,
			outputIndex,
			minimumDepth,
			script,
			scriptHash,
			confirmed: false,
			confirmationHeight: 0,
			announcementTriggered: false,
			...options
		};
		const previous = this.watchedFundings.get(key);
		if (previous?.finalFundingValueSat !== undefined)
			this.setFinalFundingDepth(previous, 0);

		this.watchedFundings.set(key, watched);

		// Subscribe to the funding script hash — queue for retry on failure
		try {
			await this.backend.subscribeToScriptHash(scriptHash, () => {
				// The backend retains this callback across reconnects, so a
				// callback registered before a stop() must not start a check that
				// captures the current generation and passes every guard.
				if (!this.isCurrentGeneration(generation)) return;
				this.onFundingScriptHashChange(key, generation);
			});
		} catch {
			// Queue for retry on next block, unless the watch was retired while
			// the subscription was in flight: stop() clears this queue, and
			// repopulating it afterwards revives a stale watch on the next start.
			if (
				this.isCurrentGeneration(generation) &&
				this.watchedFundings.get(key) === watched
			) {
				this.failedFundingWatches.push({ watched, key });
			}
			return;
		}

		if (
			!this.isCurrentGeneration(generation) ||
			this.watchedFundings.get(key) !== watched
		) {
			if (this.watchedFundings.get(key) === watched) {
				this.watchedFundings.delete(key);
			}
			return;
		}

		// Immediately check current status. Electrum's scripthash subscription only
		// fires the callback on FUTURE status changes, so a channel whose funding
		// (and possibly close) was confirmed while we were offline would otherwise
		// not be reconciled until the next new block arrives. This mirrors the
		// immediate checkFundingSpent() in watchFundingSpend().
		try {
			await this.checkFundingConfirmation(key, generation);
		} catch (err) {
			this.emitError(err);
		}
	}

	/**
	 * Re-arm the subscription of a funding watch whose attempt failed. The
	 * watch is re-subscribed in place, never replaced: it is still the object
	 * the registry holds, and everything it has learned stays with it.
	 *
	 * That matters because the per-block scan of an unconfirmed watch runs
	 * whether or not its subscription is up, so a watch that keeps failing to
	 * subscribe is still counting absent answers. Rebuilding it on every retry
	 * reset that count: the three-check absence debounce never completed, a
	 * splice reorged out while the node was down kept its sighting for good,
	 * and a force close kept spending a funding the chain no longer had
	 * (issue #764). The same retry used to drop the candidate set and the
	 * attempt lineage unless each was carried by hand.
	 */
	private async resubscribeFundingWatch(
		entry: IFailedFundingWatch,
		generation: number
	): Promise<void> {
		const watched = entry.watched;
		const key = entry.key ?? watched.channelId.toString('hex');
		const live = (): boolean =>
			this.isCurrentGeneration(generation) &&
			this.watchedFundings.get(key) === watched;
		if (!live()) return;
		try {
			await this.backend.subscribeToScriptHash(watched.scriptHash, () => {
				if (!this.isCurrentGeneration(generation)) return;
				this.onFundingScriptHashChange(key, generation);
			});
		} catch {
			// The same guard the first attempt applies: a watch retired while
			// the subscription was in flight must not be revived on the next
			// start.
			if (live()) this.failedFundingWatches.push(entry);
			return;
		}
		if (!live()) return;
		// The immediate check the first attempt never got to.
		try {
			await this.checkFundingConfirmation(key, generation);
		} catch (err) {
			this.emitError(err);
		}
	}

	/**
	 * Watch an ALREADY-CONFIRMED funding output for a hostile spend, ignoring one
	 * expected txid. Used for the pre-splice funding output during an in-flight
	 * splice: the new-outpoint watch (watchFundingOutput, keyed by channelId)
	 * scans only the NEW outpoint for spends, so the old output would
	 * otherwise have no spend subscription. A peer that evicts our low-feerate
	 * splice from the mempool and broadcasts a revoked pre-splice commitment
	 * spends the old outpoint with a different txid, which this detects and routes
	 * to handleFundingSpent (the breach path).
	 *
	 * The watch is held in watchedFundings under its OWN key (issue #479). It
	 * used to be held nowhere, so that it could not collide with the channel's
	 * new-outpoint watch, and the price was that neither recheckAllWatches nor
	 * handleNewBlock ever looked at it again: the outpoint got one check at arm
	 * time plus a script hash subscription the real Electrum client drops
	 * (issue #478), and a breach broadcast after that went undetected until a
	 * restart re-armed the watch. Keyed per OUTPOINT rather than per channel,
	 * because completeSplice nulls spliceInFlight as soon as splice_locked is
	 * sent, which on a zero-conf channel is the same action batch as the
	 * broadcast, so a second splice can legitimately need a second leg while the
	 * first one's tx is still unconfirmed.
	 *
	 * A confirmed, announcement-triggered entry falls straight through both
	 * sweep loops to checkFundingSpent, so re-polling, the map-identity guard
	 * and the stop() teardown all come for free.
	 */
	async watchFundingSpendDuringSplice(
		channelId: Buffer,
		txid: string,
		outputIndex: number,
		scriptPubkey: Buffer,
		ignoreSpendTxid: string
	): Promise<void> {
		// Read here, never accepted from the caller. The node keeps a startup
		// counter of its own with the same TYPE, so a caller passing "the
		// generation my operation started in" could hand this one a number from
		// the wrong object, and every arm would then return below without a
		// trace: no registry entry, no error, and nothing for the recheck timer
		// to recover. No caller outside this class has a value worth passing.
		const generation = this.lifecycleGeneration;
		// Ahead of the map write, not just inside watchFundingSpend: an outer
		// operation that began before stop() can still call in for the first
		// time afterwards, and an entry inserted then would survive into the
		// next start() and be swept against a channel that may be gone.
		if (!this.isCurrentGeneration(generation)) return;
		const key = preSpliceWatchKey(channelId, txid, outputIndex);
		const scriptHash = computeScriptHash(scriptPubkey);
		// Idempotent per outpoint. Re-arming is routine now that the channel
		// emits it in the batch reaching the point of no return as well as on
		// every watch:funding and at startup, and replacing a live entry with
		// an equivalent one would retire whatever scan is in flight against it
		// through the map-identity guard, for nothing.
		const existing = this.watchedFundings.get(key);
		if (
			existing &&
			existing.scriptHash === scriptHash &&
			existing.ignoreSpendTxid === ignoreSpendTxid
		) {
			return;
		}
		const watched: IWatchedFunding = {
			channelId,
			txid,
			outputIndex,
			minimumDepth: 0,
			scriptHash,
			script: scriptPubkey,
			confirmed: true,
			confirmationHeight: 0,
			announcementTriggered: true,
			ignoreSpendTxid
		};
		this.watchedFundings.set(key, watched);

		// The pre-splice leg's ONLY script hash subscription: the channel's
		// new-outpoint watch subscribes its own script in watchFundingOutput,
		// and nothing else covers this outpoint. Subscribed here rather than
		// in watchFundingSpend, which every confirmed channel watch also
		// reaches while already holding watchFundingOutput's subscription: a
		// second one there made every notification start two spend scans. The
		// callback routes through the same phase dispatcher, which re-reads
		// the watch from the registry, so a retired leg costs a map miss
		// rather than a stale scan. A failure must not cost the immediate
		// check below; the entry is registered, so the per-block sweeps
		// re-poll it regardless (issue #463).
		try {
			await this.backend.subscribeToScriptHash(scriptHash, () => {
				if (!this.isCurrentGeneration(generation)) return;
				this.onFundingScriptHashChange(key, generation);
			});
		} catch (err) {
			this.emitError(err as Error);
		}

		await this.watchFundingSpend(watched, generation, key);

		// Same retirement watchFundingOutput performs after its own awaits: a
		// registration overtaken by a stop() or by a newer one for the same
		// outpoint must not leave this entry behind.
		if (
			!this.isCurrentGeneration(generation) &&
			this.watchedFundings.get(key) === watched
		) {
			this.watchedFundings.delete(key);
		}
	}

	/**
	 * Watch one input of an in-flight splice for a competing spend (issue
	 * #760). The splice carries a coin this node does not vouch for: if its
	 * owner spends it elsewhere and that spend confirms, the splice can never
	 * confirm, BOLT 2 offers no abort after tx_signatures, and the channel
	 * would sit mid-splice forever. The per-block sweep reads the outpoint's
	 * script history, fetches every confirmed spender other than the splice,
	 * and reports 'splice:input-conflict' once the winner is
	 * SPLICE_CONFLICT_DEPTH deep while the splice is not on chain at all.
	 *
	 * Idempotent per (channel, splice, input). Nothing is subscribed: the
	 * verdict needs six blocks, and every block already sweeps the registry.
	 */
	watchSpliceInput(
		channelId: Buffer,
		spliceTxidDisplayHex: string,
		input: {
			txid: string;
			vout: number;
			script?: Buffer;
			inputIndex: number;
			/**
			 * An input of a zero-conf splice the channel already adopted
			 * (issue #2248): the watch also reports a confirmed competing spend
			 * below SPLICE_CONFLICT_DEPTH ('splice:input-conflict-seen').
			 */
			adopted?: boolean;
		}
	): void {
		if (!this.acceptingWork) return;
		const key = spliceInputWatchKey(
			channelId,
			spliceTxidDisplayHex,
			input.inputIndex
		);
		const existing = this.watchedSpliceInputs.get(key);
		if (
			existing &&
			existing.txid === input.txid &&
			existing.vout === input.vout &&
			existing.adopted === (input.adopted === true ? true : undefined)
		) {
			return;
		}
		this.watchedSpliceInputs.set(key, {
			channelId,
			spliceTxid: spliceTxidDisplayHex,
			inputIndex: input.inputIndex,
			txid: input.txid,
			vout: input.vout,
			scriptHash: input.script ? computeScriptHash(input.script) : undefined,
			spendsOutpoint: new Map(),
			...(input.adopted === true ? { adopted: true } : {})
		});
	}

	/**
	 * Drop the splice input watches of a channel: those of one splice when a
	 * txid is given, all of them otherwise. Called when the splice locks, is
	 * adopted, aborted or reverted, and when the channel goes (issue #760).
	 */
	unwatchSpliceInputs(channelId: Buffer, spliceTxidDisplayHex?: string): void {
		const prefix = `${channelId.toString('hex')}:${
			spliceTxidDisplayHex !== undefined ? `${spliceTxidDisplayHex}:` : ''
		}`;
		for (const key of [...this.watchedSpliceInputs.keys()]) {
			if (key.startsWith(prefix)) this.watchedSpliceInputs.delete(key);
		}
	}

	/**
	 * Drop the pre-splice spend leg of one outpoint (issue #760). A reverted
	 * splice is a transaction that will never confirm, so its leg would keep
	 * vouching for it as the expected spender of the funding the channel is
	 * back on. After the revert any spend of that outpoint is unexpected, and
	 * the channel's own re-armed watch reports it as such.
	 */
	unwatchPreSpliceSpend(
		channelId: Buffer,
		txid: string,
		outputIndex: number
	): boolean {
		return this.watchedFundings.delete(
			preSpliceWatchKey(channelId, txid, outputIndex)
		);
	}

	/** The splice input watches held for a channel, for tests and status. */
	spliceInputWatchesFor(channelId: Buffer): Array<{
		spliceTxid: string;
		inputIndex: number;
		txid: string;
		vout: number;
		adopted?: true;
	}> {
		const idHex = channelId.toString('hex');
		const out: Array<{
			spliceTxid: string;
			inputIndex: number;
			txid: string;
			vout: number;
			adopted?: true;
		}> = [];
		for (const w of this.watchedSpliceInputs.values()) {
			if (w.channelId.toString('hex') !== idHex) continue;
			out.push({
				spliceTxid: w.spliceTxid,
				inputIndex: w.inputIndex,
				txid: w.txid,
				vout: w.vout,
				...(w.adopted ? { adopted: true as const } : {})
			});
		}
		return out;
	}

	/**
	 * Read every watched input of one adopted splice now (issue #2248),
	 * rather than at the next block or the recheck timer: the hold must be
	 * in place before the channel's first update. Runs the per-block check
	 * itself, so a competing spend it finds is reported through the same
	 * events and latched the same way. One answer per watched input:
	 * `none`, `conflict` with its depth, or `not-ready` before the first
	 * header (or when the watch was replaced during the read, or a header
	 * overtook it, so what it reported was stale). An input whose history
	 * the server refuses is reported and has no answer: the caller still
	 * waits for the others' (#2440). Rejects on a transport failure, and when
	 * the server's parent transaction does not name the watched outpoint.
	 */
	async readSpliceInputsNow(
		channelId: Buffer,
		spliceTxidDisplayHex: string
	): Promise<SpliceInputRead[]> {
		const generation = this.lifecycleGeneration;
		const prefix = `${channelId.toString('hex')}:${spliceTxidDisplayHex}:`;
		const watches = [...this.watchedSpliceInputs].filter(([key]) =>
			key.startsWith(prefix)
		);
		const reads = await Promise.all(
			watches.map(async ([key, watched]): Promise<SpliceInputRead[]> => {
				let read: SpliceInputCheck;
				try {
					read = await this.checkSpliceInputConflict(key, watched, generation);
				} catch (err) {
					if (!isRefusedHistory(err)) throw err;
					this.reportSpliceInputCheckError(watched, err);
					return [];
				}
				switch (read.outcome) {
					case 'stale':
						return [{ inputIndex: watched.inputIndex, outcome: 'not-ready' }];
					case 'unresolved':
						throw new Error(
							`the server's transaction ${watched.txid} names no output ${watched.vout}`
						);
					default:
						return [{ inputIndex: watched.inputIndex, ...read }];
				}
			})
		);
		return reads.flat();
	}

	/**
	 * Read a held splice's competing spend again (issue #2248): the node asks
	 * once per block for each splice it holds, and only the chain showing the
	 * splice lifts the hold. `inputIndex` names the splice input the record
	 * holds; without it, or when it names the shared input, the input is
	 * found from the conflicting transaction itself. The answer is the
	 * outpoint's script history read with the precedence SpliceConflictRead
	 * states. Rejects on a transport failure, before the first header, and
	 * when the server's transactions do not match their txids.
	 */
	async readSpliceInputConflict(
		spliceTxHex: string,
		conflictTxidDisplayHex: string,
		sharedInputIndex: number | null,
		inputIndex?: number
	): Promise<SpliceConflictRead> {
		if (this.currentBlockHeight <= 0) {
			throw new Error('no chain tip yet');
		}
		const tip = this.currentBlockHeight;
		const splice = bitcoin.Transaction.fromHex(spliceTxHex);
		const spliceTxid = splice.getId();
		const outpointOf = (i: number): string =>
			`${Buffer.from(splice.ins[i].hash).reverse().toString('hex')}:${
				splice.ins[i].index
			}`;
		let index = inputIndex;
		if (
			index === undefined ||
			index === sharedInputIndex ||
			splice.ins[index] === undefined
		) {
			const raw = await this.backend.getTransaction(conflictTxidDisplayHex);
			const conflict = bitcoin.Transaction.fromBuffer(raw);
			if (conflict.getId() !== conflictTxidDisplayHex) {
				throw new Error(
					`the server's transaction ${conflictTxidDisplayHex} has another txid`
				);
			}
			const spent = new Set(
				conflict.ins.map(
					(i) => `${Buffer.from(i.hash).reverse().toString('hex')}:${i.index}`
				)
			);
			index = splice.ins.findIndex(
				(_input, i) => i !== sharedInputIndex && spent.has(outpointOf(i))
			);
			if (index < 0) {
				throw new Error(
					`${conflictTxidDisplayHex} spends no input of splice ${spliceTxid}`
				);
			}
		}
		const [prevTxid, prevVoutText] = outpointOf(index).split(':');
		const prevVout = Number(prevVoutText);
		const parent = bitcoin.Transaction.fromBuffer(
			await this.backend.getTransaction(prevTxid)
		);
		const prevout = parent.outs[prevVout];
		if (parent.getId() !== prevTxid || !prevout) {
			throw new Error(
				`the server's transaction ${prevTxid} names no output ${prevVout}`
			);
		}
		const history = await this.backend.getScriptHashHistory(
			computeScriptHash(Buffer.from(prevout.script))
		);
		const spliceEntry = history.find((h) => h.txid === spliceTxid);
		if (spliceEntry && spliceEntry.height > 0) {
			return { state: 'splice-confirmed', height: spliceEntry.height };
		}
		// Any confirmed spender of the outpoint, the recorded one first: a
		// conflict replaced in the mempool and then mined is the same verdict
		// under another txid. The parent and the splice share the script.
		const confirmed = history.filter(
			(h) => h.height > 0 && h.txid !== prevTxid && h.txid !== spliceTxid
		);
		const ordered = [
			...confirmed.filter((h) => h.txid === conflictTxidDisplayHex),
			...confirmed.filter((h) => h.txid !== conflictTxidDisplayHex)
		];
		for (const h of ordered) {
			if (h.txid !== conflictTxidDisplayHex) {
				const tx = bitcoin.Transaction.fromBuffer(
					await this.backend.getTransaction(h.txid)
				);
				// Never trust the name the server gave the bytes.
				const spends =
					tx.getId() === h.txid &&
					tx.ins.some(
						(i) =>
							Buffer.from(i.hash).reverse().toString('hex') === prevTxid &&
							i.index === prevVout
					);
				if (!spends) continue;
			}
			const depth = tip - h.height + 1;
			return {
				state: depth >= SPLICE_CONFLICT_DEPTH ? 'deep' : 'shallow',
				conflictTxid: h.txid,
				inputIndex: index,
				height: h.height,
				depth
			};
		}
		if (spliceEntry) return { state: 'splice-seen' };
		if (history.some((h) => h.txid === conflictTxidDisplayHex)) {
			return { state: 'mempool' };
		}
		return { state: 'absent' };
	}

	/**
	 * Sweep every watched splice input for a confirmed competing spend (issue
	 * #760). One scan per watch, each isolated: a failing fetch on one input
	 * costs nothing else, and the next block asks again.
	 */
	private checkSpliceInputConflicts(generation: number): void {
		for (const [key, watched] of this.watchedSpliceInputs) {
			this.checkSpliceInputConflict(key, watched, generation).catch((err) =>
				this.reportSpliceInputCheckError(watched, err)
			);
		}
	}

	/**
	 * A failed sweep of one splice input, through 'error' as before, except
	 * an adopted input whose parent transaction the server does not give
	 * (issue #2248): every zero-conf splice is watched, and a parent replaced
	 * or evicted (#763) would otherwise raise the same error on every block
	 * and every recheck. That one is raised once per input and parent, then
	 * only reported through 'splice:input-parent-missing' until the parent
	 * is read or the watch ends.
	 */
	private reportSpliceInputCheckError(
		watched: IWatchedSpliceInput,
		err: unknown
	): void {
		if (watched.adopted && watched.parentUnavailable) {
			if (watched.parentErrorReported) {
				this.emit(
					'splice:input-parent-missing',
					watched.channelId,
					watched.spliceTxid,
					watched.inputIndex,
					watched.txid,
					err instanceof Error ? err.message : String(err)
				);
				return;
			}
			watched.parentErrorReported = true;
		}
		this.emitError(err as Error);
	}

	private async checkSpliceInputConflict(
		key: string,
		watched: IWatchedSpliceInput,
		generation: number
	): Promise<SpliceInputCheck> {
		// The tip this check's reads begin at, taken before the first await:
		// a header during them makes its emit stale (#2151 Step 6c2, v1.3
		// item 1).
		const tip = this.tipObservation;
		// No height, no depth: the first header has not arrived.
		if (this.currentBlockHeight <= 0) return { outcome: 'not-ready' };
		if (watched.scriptHash === undefined) {
			// The record could not name the script: the parent transaction can,
			// and it answers for itself by hash.
			let parentRaw: Buffer;
			try {
				parentRaw = await this.backend.getTransaction(watched.txid);
			} catch (err) {
				watched.parentUnavailable = true;
				throw err;
			}
			watched.parentUnavailable = false;
			if (!this.isCurrentGeneration(generation)) return { outcome: 'stale' };
			if (this.watchedSpliceInputs.get(key) !== watched) {
				return { outcome: 'stale' };
			}
			const parent = bitcoin.Transaction.fromBuffer(parentRaw);
			const prevout = parent.outs[watched.vout];
			if (parent.getId() !== watched.txid || !prevout) {
				return { outcome: 'unresolved' };
			}
			watched.scriptHash = computeScriptHash(Buffer.from(prevout.script));
		}
		const history = await this.backend.getScriptHashHistory(watched.scriptHash);
		if (!this.isCurrentGeneration(generation)) return { outcome: 'stale' };
		if (this.watchedSpliceInputs.get(key) !== watched) {
			return { outcome: 'stale' };
		}
		// The splice on chain settles the question the other way: nothing
		// competing can have confirmed, whatever else the history holds.
		const spliceEntry = history.find((h) => h.txid === watched.spliceTxid);
		if (spliceEntry && spliceEntry.height > 0) return { outcome: 'none' };
		// An adopted splice's input (issue #2248): a competing spend below
		// the verdict's depth is reported too, once the scan has looked for
		// a deeper one.
		let shallow: { txid: string; height: number; depth: number } | undefined;
		for (const entry of history) {
			// The outpoint's own parent shares this script, as does the splice
			// (unconfirmed, or it would have returned above). A mempool spender
			// is a warning and not a verdict: the splice may still win.
			if (entry.txid === watched.txid || entry.txid === watched.spliceTxid) {
				continue;
			}
			if (entry.height <= 0) continue;
			let spends = watched.spendsOutpoint.get(entry.txid);
			if (spends === undefined) {
				const raw = await this.backend.getTransaction(entry.txid);
				if (!this.isCurrentGeneration(generation)) return { outcome: 'stale' };
				if (this.watchedSpliceInputs.get(key) !== watched) {
					return { outcome: 'stale' };
				}
				const tx = bitcoin.Transaction.fromBuffer(raw);
				// Never trust the name the server gave the bytes.
				spends =
					tx.getId() === entry.txid &&
					tx.ins.some(
						(input) =>
							Buffer.from(input.hash).reverse().toString('hex') ===
								watched.txid && input.index === watched.vout
					);
				watched.spendsOutpoint.set(entry.txid, spends);
			}
			if (!spends) continue;
			const depth = this.currentBlockHeight - entry.height + 1;
			if (depth < SPLICE_CONFLICT_DEPTH) {
				if (watched.adopted && !shallow) {
					shallow = { txid: entry.txid, height: entry.height, depth };
				}
				continue;
			}
			const found: SpliceInputCheck = {
				outcome: 'conflict',
				conflictTxid: entry.txid,
				height: entry.height,
				depth
			};
			if (watched.reportedConflictTxid === entry.txid) return found;
			// Latched only on a current emit: a stale one may come from a
			// chain the new header replaced, so the next block's check reads
			// again and emits it again while it is still at depth. Both
			// listeners take a repeat of a conflict they took as a no-op.
			const current = this.tipObservation === tip;
			if (current) watched.reportedConflictTxid = entry.txid;
			this.emit(
				'splice:input-conflict',
				watched.channelId,
				watched.spliceTxid,
				entry.txid,
				watched.inputIndex,
				entry.height,
				current
			);
			// A stale verdict records nothing, so it is no answer for a first
			// read either: that read goes again rather than release a
			// reestablish before the hold (issue #2248).
			return current ? found : { outcome: 'stale' };
		}
		if (!shallow) return { outcome: 'none' };
		// Once per spender and depth, latched only on a current emit, as the
		// verdict is.
		const seen = `${shallow.txid}:${shallow.depth}`;
		let current = true;
		if (watched.reportedSeen !== seen) {
			current = this.tipObservation === tip;
			if (current) watched.reportedSeen = seen;
			this.emit(
				'splice:input-conflict-seen',
				watched.channelId,
				watched.spliceTxid,
				shallow.txid,
				watched.inputIndex,
				shallow.height,
				shallow.depth,
				current
			);
		}
		if (!current) return { outcome: 'stale' };
		return {
			outcome: 'conflict',
			conflictTxid: shallow.txid,
			height: shallow.height,
			depth: shallow.depth
		};
	}

	/**
	 * Independent chain check of a peer's claim that a splice input was spent
	 * elsewhere (issue #760): the receiving side of SPLICE_CONFLICT never
	 * reverts on the peer's word. Fetches the named transaction, requires it
	 * to spend one of the splice's inputs other than the shared 2-of-2 funding
	 * input (which the peer co-signs and could spend in a commitment, a
	 * different matter entirely), reads the spent outpoint's script from its
	 * own parent transaction, and requires the spender to sit
	 * SPLICE_CONFLICT_DEPTH deep in that script's history while the splice
	 * itself has no confirmed entry there. Null on any shortfall; never throws
	 * for a chain answer (a transport failure still rejects, so the caller
	 * can tell "refuted" from "could not check").
	 */
	async verifySpliceInputConflict(
		spliceTxHex: string,
		conflictTxidDisplayHex: string,
		sharedInputIndex: number
	): Promise<{ inputIndex: number; height: number; depth: number } | null> {
		if (this.currentBlockHeight <= 0) return null;
		const splice = bitcoin.Transaction.fromHex(spliceTxHex);
		const spliceTxid = splice.getId();
		if (conflictTxidDisplayHex === spliceTxid) return null;
		const raw = await this.backend.getTransaction(conflictTxidDisplayHex);
		const conflict = bitcoin.Transaction.fromBuffer(raw);
		if (conflict.getId() !== conflictTxidDisplayHex) return null;
		const spent = new Set(
			conflict.ins.map(
				(i) => `${Buffer.from(i.hash).reverse().toString('hex')}:${i.index}`
			)
		);
		let inputIndex = -1;
		for (let i = 0; i < splice.ins.length; i++) {
			if (i === sharedInputIndex) continue;
			const outpoint = `${Buffer.from(splice.ins[i].hash)
				.reverse()
				.toString('hex')}:${splice.ins[i].index}`;
			if (spent.has(outpoint)) {
				inputIndex = i;
				break;
			}
		}
		if (inputIndex < 0) return null;
		const prevTxid = Buffer.from(splice.ins[inputIndex].hash)
			.reverse()
			.toString('hex');
		const prevVout = splice.ins[inputIndex].index;
		const parentRaw = await this.backend.getTransaction(prevTxid);
		const parent = bitcoin.Transaction.fromBuffer(parentRaw);
		if (parent.getId() !== prevTxid) return null;
		const prevout = parent.outs[prevVout];
		if (!prevout) return null;
		const history = await this.backend.getScriptHashHistory(
			computeScriptHash(Buffer.from(prevout.script))
		);
		const spliceEntry = history.find((h) => h.txid === spliceTxid);
		if (spliceEntry && spliceEntry.height > 0) return null;
		const entry = history.find((h) => h.txid === conflictTxidDisplayHex);
		if (!entry || entry.height <= 0) return null;
		const depth = this.currentBlockHeight - entry.height + 1;
		if (depth < SPLICE_CONFLICT_DEPTH) return null;
		return { inputIndex, height: entry.height, depth };
	}

	/**
	 * Every pre-splice spend watch armed for this channel (issue #479). Read
	 * off the registry rather than tracked separately, so retirement has one
	 * home.
	 */
	private preSpliceWatchKeysFor(channelId: Buffer): string[] {
		const prefix = `${channelId.toString('hex')}${PRE_SPLICE_KEY_MARKER}`;
		const keys: string[] = [];
		for (const key of this.watchedFundings.keys()) {
			if (key.startsWith(prefix)) keys.push(key);
		}
		return keys;
	}

	/**
	 * Watch an output for spends (e.g., commitment outputs for sweep detection).
	 */
	async watchOutput(
		txid: string,
		outputIndex: number,
		scriptPubkey: Buffer,
		// Seed a previously recorded spend (its txid + confirmation height) so that
		// after a restart checkOutputSpend can detect a REORG that evicts it. Without
		// this seed watched.spendTxid is undefined and the eviction branch never
		// fires, hiding a reorg-then-theft of a penalty / HTLC claim.
		spendTxid?: string,
		spendHeight?: number,
		// Taken at the start of whatever operation is registering this watch, so
		// a stop() during either await retires the whole registration rather
		// than just the part that had not started yet.
		generation: number = this.lifecycleGeneration
	): Promise<void> {
		if (!this.isCurrentGeneration(generation)) return;
		const scriptHash = computeScriptHash(scriptPubkey);
		const key = `${txid}:${outputIndex}`;

		const watched: IWatchedOutput = {
			txid,
			outputIndex,
			scriptHash,
			spendTxid,
			spendHeight,
			scanInFlight: false,
			rescanRequested: false,
			activeScanInvalidated: false,
			// A seeded spend is recorded state, not something this watcher
			// saw: the monitor's finality clock stays parked until the first
			// live check confirms it (issue #576).
			...(spendTxid !== undefined ? { spendUnverified: true } : {})
		};
		this.watchedOutputs.set(key, watched);

		await this.subscribeToOutputSpend(key, watched, generation);

		// Retired while subscribing: drop our own entry if it somehow outlived
		// the clear in stop(). Never touch an entry a later generation owns.
		if (
			!this.isCurrentGeneration(generation) &&
			this.watchedOutputs.get(key) === watched
		) {
			this.watchedOutputs.delete(key);
		}
	}

	private async subscribeToOutputSpend(
		key: string,
		watched: IWatchedOutput,
		generation: number
	): Promise<void> {
		try {
			await this.backend.subscribeToScriptHash(watched.scriptHash, () => {
				// The backend retains this callback and re-invokes it across
				// reconnects; stop() cannot reach into it. Without this check a
				// callback registered before a stop could start a fresh check that
				// captured the CURRENT generation and passed every guard.
				if (!this.isCurrentGeneration(generation)) return;
				this.checkOutputSpend(key, generation, true).catch((err) => {
					this.emitError(err);
				});
			});
		} catch {
			// Queue for retry on next block, unless the watch was retired while
			// the subscription was in flight: stop() clears this queue, and
			// repopulating it afterwards revives a stale watch on the next start.
			if (
				this.isCurrentGeneration(generation) &&
				this.watchedOutputs.get(key) === watched &&
				!this.failedOutputWatches.some((entry) => entry.watched === watched)
			) {
				this.failedOutputWatches.push({ key, watched });
				this.outputUnread(watched);
			}
		}
	}

	private retryFailedOutputSubscriptions(generation: number): void {
		if (this.failedOutputWatches.length === 0) return;
		const pending = [...this.failedOutputWatches];
		this.failedOutputWatches = [];
		for (const entry of pending) {
			if (this.watchedOutputs.get(entry.key) !== entry.watched) continue;
			this.subscribeToOutputSpend(entry.key, entry.watched, generation).catch(
				(err) => this.emitError(err)
			);
		}
	}

	/**
	 * Watch an output by fetching the transaction and extracting the script.
	 * Used to handle 'watch:output:requested' events.
	 */
	async watchOutputByTxid(
		txid: string,
		outputIndex: number,
		// Forwarded to watchOutput so a restored watch re-seeds any previously
		// recorded spend and stays reorg-eviction aware.
		spendTxid?: string,
		spendHeight?: number
	): Promise<void> {
		// Captured before the fetch: resolving after a stop() and then installing
		// a fresh watch would hand checkOutputSpend a map entry and a generation
		// that both look current, so every downstream guard would pass.
		const generation = this.lifecycleGeneration;
		const rawTx = await this.backend.getTransaction(txid);
		if (!this.isCurrentGeneration(generation)) return;
		const tx = bitcoin.Transaction.fromBuffer(rawTx);
		if (outputIndex >= tx.outs.length) {
			throw new Error(
				`Output index ${outputIndex} out of range for tx ${txid}`
			);
		}
		const scriptPubkey = tx.outs[outputIndex].script;
		await this.watchOutput(
			txid,
			outputIndex,
			scriptPubkey,
			spendTxid,
			spendHeight,
			generation
		);
	}

	/**
	 * Broadcast a transaction via the chain backend.
	 */
	async broadcastTransaction(rawTx: Buffer): Promise<string> {
		const { stops } = this;
		const txid = await this.backend.broadcastTransaction(rawTx.toString('hex'));
		// The txid still goes back to the caller; only the event is suppressed,
		// so a stop() mid-broadcast does not announce a success to consumers that
		// have already torn down.
		if (this.stops === stops) {
			this.broadcastSucceeded(txid, rawTx);
		}
		return txid;
	}

	/** Sends this side's claim of an output of a final channel's close. */
	private async sendFinalClaim(
		tx: bitcoin.Transaction,
		seen: FinalCloseRead | undefined
	): Promise<void> {
		try {
			await this.broadcastTransaction(tx.toBuffer());
		} catch (err) {
			if (this.isDuplicateRejection(err)) seen?.sent(tx);
			else if (isMissingInputRejection(errorText(err)))
				await this.noteMissingInput(tx);
			throw err;
		}
		seen?.sent(tx);
	}

	private broadcastSucceeded(txid: string, raw: Buffer): void {
		this.channelManager.observeAssetFundingBroadcast?.(txid, raw);
		this.emit('broadcast:success', txid);
	}

	// ─────────────── Private ───────────────

	/** A broadcast refusal that says the network already has the tx. */
	private isDuplicateRejection(err: unknown): boolean {
		return isDuplicateBroadcastRejection(errorText(err));
	}

	/**
	 * ChannelManager subscriptions are held as named handlers so stop() can
	 * detach them. Registered inline, a stopped watcher kept receiving channel
	 * events and still broadcast transactions after the node was destroyed.
	 */
	private onWatchFunding = (
		fundingTxid: Buffer,
		fundingOutputIndex: number,
		minimumDepth: number
	): void => {
		// Convert to display byte order without mutating the source Buffer
		const displayTxid = Buffer.from(fundingTxid).reverse().toString('hex');

		// Find the channel matching this funding outpoint
		const channel = this.findChannelByFunding(displayTxid, fundingOutputIndex);
		if (!channel) {
			this.emitError(
				new Error(
					`watch:funding: no channel found for ${displayTxid}:${fundingOutputIndex}`
				)
			);
			return;
		}

		const state = channel.getFullState();
		if (!state.remoteBasepoints) {
			this.emitError(
				new Error(
					`watch:funding: channel missing remoteBasepoints for ${displayTxid}:${fundingOutputIndex}`
				)
			);
			return;
		}

		// Reconstruct the funding scriptPubKey. Simple-taproot channels fund a
		// P2TR MuSig2 key-spend output, so watching the witness-v0 P2WSH
		// scripthash would never match and the funding spend would go
		// undetected.
		const fundingScript = isTaprootChannel(state.channelType)
			? createTaprootFundingScript(
					state.localBasepoints.fundingPubkey,
					state.remoteBasepoints.fundingPubkey,
					undefined,
					state.fundingTaprootMerkleRoot
			  ).p2trOutput
			: createFundingScript(
					state.localBasepoints.fundingPubkey,
					state.remoteBasepoints.fundingPubkey
			  ).p2wshOutput;

		const channelId = state.channelId || state.temporaryChannelId;
		// Post-signatures RBF: superseded broadcastable attempts can still
		// confirm (they pay the same funding script), so the watch carries
		// every candidate outpoint alongside the armed attempt's.
		const previous = state.v2PreviousAttempts ?? [];
		const candidates = previous.length
			? [
					{ txid: displayTxid, outputIndex: fundingOutputIndex },
					...previous.map((rec) => ({
						txid: Buffer.from(rec.fundingTxid).reverse().toString('hex'),
						outputIndex: rec.fundingOutputIndex
					}))
			  ]
			: undefined;
		this.watchFundingOutput(
			channelId,
			displayTxid,
			fundingOutputIndex,
			minimumDepth,
			fundingScript,
			undefined,
			candidates
		).catch((err) => {
			this.emitError(err);
		});
	};

	/**
	 * The channel manager gave these transactions up: they are not retried.
	 * Neither is a queued transaction that spends one of them, which can
	 * never confirm either (issue #2248): a commitment on a dead splice's
	 * output, the anchor child of a dead commitment. Each is given up with
	 * its parent.
	 */
	private onBroadcastVoid = (txids: string[]): void => {
		for (const txid of txids) this.voidBroadcasts.add(txid);
		for (let grew = true; grew; ) {
			grew = false;
			for (const fb of this.failedBroadcasts) {
				if (this.voidBroadcasts.has(fb.txidHex)) continue;
				let spendsVoid = false;
				try {
					spendsVoid = bitcoin.Transaction.fromBuffer(fb.rawTx).ins.some((i) =>
						this.voidBroadcasts.has(
							Buffer.from(i.hash).reverse().toString('hex')
						)
					);
				} catch {
					// Queued only once decoded; nothing to decide here.
				}
				if (spendsVoid) {
					this.voidBroadcasts.add(fb.txidHex);
					grew = true;
				}
			}
		}
		this.failedBroadcasts = this.failedBroadcasts.filter(
			(fb) => !this.voidBroadcasts.has(fb.txidHex)
		);
	};

	private onBroadcastTx = (tx: Buffer): void => {
		if (!Buffer.isBuffer(tx)) {
			// A non-Buffer payload (e.g. a bitcoin.Transaction emitted by mistake)
			// hex-encodes to "[object Object]" and cannot be broadcast; drop it
			// loudly instead of letting the failure path below throw an unhandled
			// rejection when it calls Transaction.fromBuffer on a non-Buffer.
			this.emit(
				'broadcast:failure',
				new Error('broadcast:tx received a non-Buffer payload; dropped')
			);
			return;
		}
		let exit: string | undefined;
		let watched: IWatchedFunding | undefined;
		try {
			const txid = bitcoin.Transaction.fromBuffer(tx).getId();
			// A transaction that was given up and is offered again counts again.
			this.voidBroadcasts.delete(txid);
			// The last start failed: the next one's first header sends it.
			if (!this.acceptingWork) {
				this.queueBroadcast({
					rawTx: Buffer.from(tx),
					txidHex: txid,
					retryCount: 0
				});
				return;
			}
			this.sentAtTip.add(txid);
			watched = this.finalFundingOf(tx);
			if (this.exitSent(watched, txid)) exit = txid;
		} catch {
			// Not a decodable transaction: the failure path below says so.
		}
		const { stops } = this;
		const taken = (): void => {
			if (exit) this.takenExits.add(exit);
		};
		this.broadcastTransaction(tx).then(taken, async (err) => {
			// A rejection that lands after teardown must not repopulate the retry
			// queue of a watcher that is no longer retrying anything.
			if (this.stops !== stops) return;
			// Guard the decode so a malformed payload is logged and dropped
			// rather than throwing an unhandled rejection inside this catch
			// handler (which would crash the process).
			let txidHex: string | undefined;
			try {
				txidHex = bitcoin.Transaction.fromBuffer(tx).getId();
			} catch {
				// Not a decodable transaction; nothing to queue for retry.
			}
			// The network already has this exact transaction, mined or in the
			// mempool: that is the success path. Queued, every retry would hear
			// the same answer until the permanent failure (issue #921).
			if (txidHex !== undefined && this.isDuplicateRejection(err)) {
				taken();
				this.broadcastSucceeded(txidHex, tx);
				return;
			}
			if (exit && (await this.sendWithChild(watched!, tx, err))) return taken();
			if (this.stops !== stops) return;
			// What a final channel sends at each tip is not queued.
			const final = txidHex !== undefined ? this.finalFundingOf(tx) : undefined;
			if (final && !this.tellFinalRefusal(final, tx, err)) return;
			if (!final && txidHex !== undefined)
				this.retryAtNextBlock(
					{ rawTx: Buffer.from(tx), txidHex, retryCount: 0 },
					err
				);
			// The txid rides as a second argument (issue #1062) so the node
			// can say which transaction, and whose channel, the failure is
			// about. Undefined when the payload did not decode.
			this.emit('broadcast:failure', err, txidHex);
		});
	};

	/**
	 * Has the next block send `failed`, unless it was given up. Returns what
	 * waits for that block.
	 */
	private queueBroadcast(
		failed: IFailedBroadcast
	): IFailedBroadcast | undefined {
		const { txidHex } = failed;
		if (this.voidBroadcasts.has(txidHex)) return undefined;
		const queued = this.failedBroadcasts.find((fb) => fb.txidHex === txidHex);
		if (!queued) this.failedBroadcasts.push(failed);
		return queued ?? failed;
	}

	/** The server refused `failed` with `err`: it goes again at the next block. */
	private retryAtNextBlock(failed: IFailedBroadcast, err: unknown): void {
		const waits = this.queueBroadcast(failed);
		if (!waits) return;
		waits.refusal = errorText(err);
		this.splitRefusedPenalty(waits);
	}

	/**
	 * One output holds up a penalty for several of them where the server refuses
	 * that
	 * - since another spend of an output is in its mempool, or
	 * - since an output is spent, and the last read of the script of one ended
	 *   without an answer, or
	 * - at some blocks in a row, whatever for.
	 * Each output is then claimed by a transaction of its own.
	 */
	private splitRefusedPenalty(failed: IFailedBroadcast): void {
		const { rawTx, txidHex, refusal = '', retryCount } = failed;
		const unread = (): boolean =>
			bitcoin.Transaction.fromBuffer(rawTx).ins.some(
				({ hash, index }) =>
					this.watchedOutputs.get(txidToDisplayHex(hash) + ':' + index)?.unread
			);
		if (
			retryCount < REFUSED_PENALTY_BLOCKS &&
			!(isMissingInputRejection(refusal)
				? unread()
				: isSpentInputRejection(refusal))
		)
			return;
		try {
			if (this.channelManager.splitPenalty?.(rawTx))
				this.onBroadcastVoid([txidHex]);
		} catch (error) {
			this.emitError(error as Error);
		}
	}

	/**
	 * Under mainnet's rules, the watched final funding that `raw` creates or
	 * spends: what the channel sends again at each tip by itself.
	 */
	private finalFundingOf(raw: Buffer): IWatchedFunding | undefined {
		if (!this.channelManager.finalRules?.()) return undefined;
		const tx = bitcoin.Transaction.fromBuffer(raw);
		const watches = [...this.watchedFundings.values()].filter(
			(w) => w.finalFundingValueSat !== undefined
		);
		return (
			watches.find((w) => w.txid === tx.getId()) ??
			watches.find((w) => spendsOutpoint(tx, w))
		);
	}

	/** Whether `txid` is the exit that a final channel asked for, with nothing in the server's mempool in its place. */
	private exitSent(
		watched: IWatchedFunding | undefined,
		txid: string
	): boolean {
		return (
			!!watched &&
			!watched.finalRead?.spentBy &&
			!!this.channelManager.finalExitSent?.(
				watched.channelId.toString('hex'),
				txid,
				this.takenExits.delete(txid)
			)
		);
	}

	/**
	 * An exit that the server refused goes again, now with the child that pays
	 * for the two. True once the server took them, which its mempool has yet
	 * to show. Otherwise the channel's word says what keeps them.
	 */
	private async sendWithChild(
		watched: IWatchedFunding,
		raw: Buffer,
		error: unknown,
		again = false
	): Promise<boolean> {
		const generation = this.lifecycleGeneration;
		let word: FinalExitWait = 'server';
		let why = errorText(error);
		const note = (): false => {
			if (this.isCurrentGeneration(generation) && !watched.finalRead?.spentBy)
				this.channelManager.noteFinalExit?.(
					watched.channelId.toString('hex'),
					word,
					why
				);
			return false;
		};
		// A child needs the tip that it is made at.
		if (isSpentInputRejection(why) || this.tipGeneration !== generation)
			return note();
		if (!this.backend.broadcastPackage) {
			word = 'package';
			return note();
		}
		const parent = bitcoin.Transaction.fromBuffer(raw);
		const went = this.wentWith.get(parent.getId());
		if (went?.silentAt === this.currentBlockHeight) return false;
		let child: bitcoin.Transaction | null | undefined;
		try {
			child = await this.finalOutputClaims?.(
				watched.channelId,
				parent,
				this.destinationScript,
				this.getSweepFeeRatePerVbyte?.() ?? 10
			).find((claim) => claim.anchor)?.anchor!({
				tip: this.currentBlockHeight,
				fundingValue: watched.finalFundingValueSat!,
				refused: true,
				offered: !this.noPackages,
				went: went?.child,
				waits: (what, reason): void => {
					word = what;
					why = reason;
				}
			});
		} catch (err) {
			why = errorText(err);
			if (this.firstRefusal(parent.getId(), why)) this.emitError(err);
		}
		if (!child || !this.isCurrentGeneration(generation)) return note();
		if (again && child.getId() === went?.child) return note();
		try {
			if (await this.sendTogether(parent, child)) return true;
			word = 'package';
			why = errorText(error);
		} catch (err) {
			why = errorText(err);
			// After a start nothing says whether the server refused the child on
			// record before. Now it has, and a higher one may be due.
			if (
				!went &&
				child.locktime < this.currentBlockHeight &&
				!isUnansweredRead(err)
			)
				return this.sendWithChild(watched, raw, error, true);
		}
		return note();
	}

	/** Offer the server a transaction with its child: false where it takes no two at once. */
	private async sendTogether(
		parent: bitcoin.Transaction,
		child: bitcoin.Transaction
	): Promise<boolean> {
		const generation = this.lifecycleGeneration;
		const tip = this.currentBlockHeight;
		let taken = true;
		let silentAt: number | undefined;
		try {
			taken = await this.backend.broadcastPackage!([
				parent.toHex(),
				child.toHex()
			]);
		} catch (error) {
			// Not again at this height: a server that closes the connection at the
			// method would do so at each new one.
			if (isUnansweredRead(error)) silentAt = tip;
			throw error;
		} finally {
			this.noPackages = !taken;
			if (taken)
				this.wentWith.set(parent.getId(), { child: child.getId(), silentAt });
		}
		if (taken && this.isCurrentGeneration(generation))
			for (const tx of [parent, child])
				this.broadcastSucceeded(tx.getId(), tx.toBuffer());
		return taken;
	}

	/**
	 * Under mainnet's rules, a claim with a deadline that the server refused goes
	 * again with a child of its change. True once the server took them.
	 */
	private async sendClaimWithChild(
		claim: IFinalOutputClaim,
		tx: bitcoin.Transaction,
		at: { sourceHeight: number; tip: number },
		error: unknown
	): Promise<boolean> {
		if (
			!claim.raise ||
			!this.backend.broadcastPackage ||
			!this.channelManager.finalRules?.() ||
			this.wentWith.get(tx.getId())?.silentAt === at.tip ||
			this.isDuplicateRejection(error) ||
			isSpentInputRejection(errorText(error))
		)
			return false;
		const generation = this.lifecycleGeneration;
		try {
			const child = await claim.raise(tx, {
				...at,
				refused: true,
				offered: !this.noPackages
			});
			return (
				!!child &&
				this.isCurrentGeneration(generation) &&
				(await this.sendTogether(tx, child))
			);
		} catch (err) {
			if (this.firstRefusal(tx.getId(), errorText(err))) this.emitError(err);
			return false;
		}
	}

	/** Whether the server's `reason` to refuse `txid`, its numbers left out, is a new one. */
	private firstRefusal(txid: string, reason: string): boolean {
		const told = this.finalRefusals.get(txid) ?? new Set<string>();
		this.finalRefusals.set(txid, told);
		const text = reason.replace(/\d+/g, '#');
		if (told.has(text)) return false;
		told.add(text);
		return true;
	}

	/**
	 * Whether to report that the server refused what a final channel sends at
	 * each tip: once for each reason, and never once a block has the
	 * channel's close. A refusal of an exit or a close that something else
	 * spends the funding goes to the log as well, once.
	 */
	private tellFinalRefusal(
		watched: IWatchedFunding,
		raw: Buffer,
		error: unknown
	): boolean {
		const tx = bitcoin.Transaction.fromBuffer(raw);
		const txid = tx.getId();
		const id = watched.channelId.toString('hex');
		const reason = errorText(error);
		if (this.channelManager.finalCloseHeight?.(id) !== undefined) return false;
		if (
			watched.txid !== txid &&
			watched.finalRead?.known !== false &&
			isSpentInputRejection(reason) &&
			!this.refusedAsSpent.has(txid)
		) {
			this.refusedAsSpent.add(txid);
			this.emit('final:refused-as-spent', watched.channelId, txid, reason);
		}
		return this.firstRefusal(txid, reason);
	}

	private onWatchOutput = (txid: string, outputIndex: number): void => {
		this.emit('watch:output:requested', txid, outputIndex);
	};

	private wireChannelManagerEvents(): void {
		// Detach first: start() re-wires after a stop(), and registering the same
		// handler twice would broadcast twice.
		this.unwireChannelManagerEvents();
		// Watch funding outputs when channels enter AWAITING_FUNDING_CONFIRMED
		this.channelManager.on('watch:funding', this.onWatchFunding);
		// Broadcast transactions (closing/sweep txs)
		this.channelManager.on('broadcast:tx', this.onBroadcastTx);
		this.channelManager.on('broadcast:void', this.onBroadcastVoid);
		// Watch outputs (from chain monitor)
		this.channelManager.on('watch:output', this.onWatchOutput);
		// A raise reads the spends of what it bids for first.
		this.channelManager.setSpendCheck?.(this.settleSpendScans);
	}

	private unwireChannelManagerEvents(): void {
		this.unwireWatchEvents();
		this.channelManager.off('broadcast:tx', this.onBroadcastTx);
		this.channelManager.off('broadcast:void', this.onBroadcastVoid);
	}

	/** What a watcher without blocks cannot do: watch, and read a spend. */
	private unwireWatchEvents(): void {
		this.channelManager.off('watch:funding', this.onWatchFunding);
		this.channelManager.off('watch:output', this.onWatchOutput);
		this.channelManager.setSpendCheck?.(undefined);
	}

	/**
	 * The spend check this watcher gives its channel manager: each watched
	 * output's spend and each confirmed funding watch's spend read again
	 * from the backend and reported, waiting out a scan already running
	 * (which takes the call as a request for one more pass). An output
	 * with no watch yet is read once (readUnwatchedSpend). A scan that
	 * fails is reported as its other callers report it, and leaves the
	 * caller to act as it would have: this never rejects.
	 */
	private settleSpendScans: SpendCheck = async ({
		outputs,
		channels
	}): Promise<void> => {
		const generation = this.lifecycleGeneration;
		const reported = (scan: Promise<void>): Promise<void> =>
			scan.catch((err: unknown): void => {
				try {
					this.emitError(err as Error);
				} catch {
					// A listener that throws: the scan's end is what counts here.
				}
			});
		const scans: Array<Promise<void>> = [];
		for (const { txid, outputIndex } of outputs) {
			const key = `${txid}:${outputIndex}`;
			const watched = this.watchedOutputs.get(key);
			if (!watched) {
				scans.push(
					reported(this.readUnwatchedSpend(txid, outputIndex, generation))
				);
				continue;
			}
			scans.push(
				reported(
					(async (): Promise<void> => {
						await this.checkOutputSpend(key, generation);
						if (watched.scanInFlight) await watched.scanSettled;
					})()
				)
			);
		}
		for (const channelId of channels) {
			const key = channelId.toString('hex');
			const watched = this.watchedFundings.get(key);
			if (!watched?.confirmed) continue;
			scans.push(reported(this.checkFundingSpent(watched, generation, key)));
		}
		await Promise.allSettled(scans);
	};

	/**
	 * One read of the confirmed spend of an output this watcher does not
	 * watch, reported as its watch would report it. A start hears its first
	 * header before the node arms its output watches again
	 * (restoreChainWatches), so without this a spend that confirmed while
	 * the node was away is bid again at that header. An output that cannot
	 * be read is left to the caller, as before; only a throw of the report
	 * itself rejects, as a scan's does.
	 */
	private async readUnwatchedSpend(
		txid: string,
		outputIndex: number,
		generation: number
	): Promise<void> {
		let found: { tx: bitcoin.Transaction; height: number } | undefined;
		try {
			const parent = bitcoin.Transaction.fromBuffer(
				await this.backend.getTransaction(txid)
			);
			const out = parent.outs[outputIndex];
			if (!out || !this.isCurrentGeneration(generation)) return;
			const history = await this.backend.getScriptHashHistory(
				computeScriptHash(Buffer.from(out.script))
			);
			for (const entry of history) {
				if (entry.txid === txid || entry.height <= 0) continue;
				const spend = bitcoin.Transaction.fromBuffer(
					await this.getHistoryTransaction(entry.txid, entry.height)
				);
				if (spend.getId() !== entry.txid) continue;
				const spendsOurs = spend.ins.some(
					(input): boolean =>
						input.index === outputIndex &&
						Buffer.from(input.hash).reverse().toString('hex') === txid
				);
				if (spendsOurs) {
					found = { tx: spend, height: entry.height };
					break;
				}
			}
		} catch {
			// Unread: the raise goes out as it did before the check.
			return;
		}
		if (!found || !this.isCurrentGeneration(generation)) return;
		this.channelManager.handleOutputSpent(
			txid,
			outputIndex,
			found.tx,
			found.height
		);
	}

	private handleNewBlock(height: number, linked?: boolean): void {
		// A retained backend header callback can fire after teardown. Advancing
		// the ChannelManager then would resolve HTLCs and drive closes for a
		// watcher that is no longer watching.
		if (!this.started) return;
		const generation = this.lifecycleGeneration;
		const replacedTip =
			this.tipGeneration === generation && height <= this.currentBlockHeight;
		// What a start sent before its first header counts for that tip.
		if (this.tipGeneration === generation) this.sentAtTip.clear();
		this.tipGeneration = generation;
		this.currentBlockHeight = height;
		++this.tipObservation;
		this.tipLinked = !!linked;
		this.closeSearch.block();
		if (replacedTip) {
			this.unlistedClaims.clear();
			const cleared = new Set<string>();
			for (const watched of this.watchedFundings.values()) {
				if (watched.finalFundingValueSat === undefined) continue;
				const id = watched.channelId.toString('hex');
				if (!cleared.has(id)) {
					this.channelManager.forgetFinalFundingConfirmation?.(
						watched.channelId
					);
					cleared.add(id);
				}
				this.setFinalFundingDepth(watched, 0);
			}
		}

		// Retry failed funding watch subscriptions
		if (this.failedFundingWatches.length > 0) {
			const pending = [...this.failedFundingWatches];
			this.failedFundingWatches = [];
			for (const watch of pending) {
				if (this.isSupersededFundingWatch(watch)) continue;
				this.resubscribeFundingWatch(watch, generation).catch(() => {
					/* still failing: re-queued inside resubscribeFundingWatch */
				});
			}
		}

		// Retry failed output watch subscriptions
		this.retryFailedOutputSubscriptions(generation);

		// Retry failed broadcasts
		if (this.failedBroadcasts.length > 0) {
			const { stops } = this;
			const pendingBroadcasts = [...this.failedBroadcasts];
			this.failedBroadcasts = [];
			for (const fb of pendingBroadcasts) {
				// Queued before its watch was armed: the channel sends it.
				if (this.finalFundingOf(fb.rawTx)) continue;
				fb.retryCount++;
				if (fb.retryCount > MAX_BROADCAST_RETRIES) {
					// The txid as a second argument (issue #1062): the node
					// resolves the channel and whether it still holds the
					// transaction itself from it.
					this.emit(
						'broadcast:permanent_failure',
						new Error(
							`Broadcast permanently failed after ${MAX_BROADCAST_RETRIES} retries: ${fb.txidHex}`
						),
						fb.txidHex
					);
					continue;
				}
				this.broadcastTransaction(fb.rawTx).catch((err) => {
					// A rejection landing after teardown must not repopulate the
					// queue stop() just cleared, or the next start retries it.
					if (this.stops !== stops) return;
					// Mined or in the mempool by now: done, as on a success.
					if (this.isDuplicateRejection(err)) {
						this.broadcastSucceeded(fb.txidHex, fb.rawTx);
						return;
					}
					// Still failing — re-queue with dedup
					this.retryAtNextBlock(fb, err);
				});
			}
		}

		// Advance all chain monitors
		this.channelManager.handleNewBlock(height, linked);

		// Check all watched fundings for confirmation, announcement depth and
		// the spend that closes the channel.
		for (const [key, watched] of this.watchedFundings) {
			if (!watched.confirmed || watched.finalFundingValueSat !== undefined) {
				this.checkFundingConfirmation(key, generation).catch((err) => {
					this.emitError(err);
				});
				continue;
			}
			if (!watched.announcementTriggered && watched.confirmationHeight > 0) {
				// Check if 6 confirmations reached for channel announcement
				const depth = height - watched.confirmationHeight + 1;
				if (depth >= 6) {
					watched.announcementTriggered = true;
					this.triggerAnnouncementDepth(watched).catch((err) => {
						this.emitError(err);
					});
				}
			}
			// A confirmed watch is waiting for exactly one thing: the spend that
			// closes the channel. A block is the event that can turn "no spend"
			// into "spend", and the header subscription is the one notification
			// this watcher can rely on being delivered, so the close is found
			// here rather than whenever the 60s recheck timer next happens to
			// fire (issue #468). Nothing new is asked of the backend either:
			// recheckAllWatches already runs this same sweep, ten times more
			// often than a block arrives on mainnet.
			this.checkFundingSpent(watched, generation, key).catch((err) => {
				this.emitError(err);
			});
		}

		// Inputs of in-flight splices this node does not vouch for (issue
		// #760): a block is what turns a competing spend into a verdict.
		this.checkSpliceInputConflicts(generation);

		this.emit('block', height);
	}

	/**
	 * Re-arm announcement-depth tracking for a channel's funding watch.
	 *
	 * After a splice the channel lives on a NEW funding outpoint and must be
	 * re-announced with its new SCID. The new funding is watched during the
	 * splice (for splice_locked), but its one-shot announcement trigger may
	 * have fired while the channel was still SPLICING — when it cannot sign
	 * announcements — burning the trigger with no announcement sent. Calling
	 * this after splice completion resets the trigger for the watch matching
	 * the new funding txid; if announcement depth has already been reached the
	 * announcement fires immediately, otherwise on the next block.
	 */
	rearmAnnouncementTracking(channelId: Buffer, txidDisplayHex: string): void {
		for (const watched of this.watchedFundings.values()) {
			if (
				!watched.channelId.equals(channelId) ||
				watched.txid !== txidDisplayHex
			) {
				continue;
			}
			watched.announcementTriggered = false;
			if (
				watched.confirmed &&
				watched.confirmationHeight > 0 &&
				this.currentBlockHeight - watched.confirmationHeight + 1 >= 6
			) {
				watched.announcementTriggered = true;
				this.triggerAnnouncementDepth(watched).catch((err) => {
					this.emitError(err);
				});
			}
		}
	}

	private async triggerAnnouncementDepth(
		watched: IWatchedFunding
	): Promise<void> {
		const generation = this.lifecycleGeneration;
		let txIndex = 0;
		if (this.backend.getTransactionMerkleProof) {
			let proof: { blockHeight: number; txIndex: number };
			try {
				proof = await this.backend.getTransactionMerkleProof(
					watched.txid,
					watched.confirmationHeight
				);
			} catch (err) {
				// The SCID is built from this position, so there is nothing to
				// announce without it. Re-armed, the next block asks again.
				if (this.isCurrentGeneration(generation)) {
					watched.announcementTriggered = false;
				}
				throw err;
			}
			if (!this.isCurrentGeneration(generation)) return;
			txIndex = proof.txIndex;
		}
		this.emit(
			'announcement:depth',
			watched.channelId,
			watched.confirmationHeight,
			txIndex
		);
	}

	/**
	 * Route a funding script hash notification to whichever check the watch is
	 * still waiting on: the confirmation before minimumDepth (which, from the
	 * first sighting in a block, also scans the same history for the spend,
	 * issue #775), and after it the spend that closes the channel.
	 *
	 * One callback covers both phases so each watch subscribes its script hash
	 * exactly once. It first existed because the Electrum client answered a
	 * repeat subscription with "Already Subscribed." and never wired the new
	 * callback, leaving the confirmation callback (which returns on its first
	 * line once the watch is confirmed) the only one delivered, so a close had
	 * nothing pushing it and waited on the recheck timer (issue #468). Now that
	 * the backend delivers a notification to EVERY callback registered for a
	 * script hash (issue #478), the single phase-routed subscription is also
	 * what keeps one notification to one scan.
	 */
	private onFundingScriptHashChange(key: string, generation: number): void {
		const watched = this.watchedFundings.get(key);
		if (!watched) return;
		// A script notification can be a spend or a reorg. Revalidate before replay.
		if (watched.finalFundingValueSat !== undefined)
			this.setFinalFundingDepth(watched, 0);
		if (!watched.confirmed || watched.finalFundingValueSat !== undefined) {
			this.checkFundingConfirmation(key, generation).catch((err) => {
				this.emitError(err);
			});
			return;
		}
		this.checkFundingSpent(watched, generation, key).catch((err) => {
			this.emitError(err);
		});
	}

	/**
	 * The funding is accounted for: reset the absence debounce and, if an
	 * absence was actually REPORTED, tell listeners it is over (issue #593).
	 *
	 * One helper rather than an assignment at each site, because a consumer
	 * holding a restriction raised by 'funding:missing' needs the counterpart
	 * from EVERY arm that clears the report, not just the one that motivated
	 * it: a lift that a provisional finding reaches but a mempool reappearance
	 * does not is a channel left quarantined by the arm nobody wired.
	 * Edge-triggered, so an ordinary present check emits nothing.
	 */
	private clearMissingReport(watched: IWatchedFunding): void {
		watched.missingChecks = 0;
		watched.missingSince = undefined;
		if (!watched.missingReported) return;
		watched.missingReported = false;
		this.emit('funding:recovered', watched.channelId, watched.txid);
	}

	/**
	 * A watched funding transaction is in a block, at whatever depth (issue
	 * #764).
	 *
	 * Reported independently of `minimumDepth`, because for a splice the two
	 * facts differ and both matter: the pre-splice funding output is spent the
	 * moment the splice is mined, so a force close from then on has to spend
	 * the new one, while splice_locked waits for the depth. Edge-triggered, and
	 * re-fired if the transaction turns up at a different height (a reorg
	 * re-mining it), so a consumer holding the height stays right.
	 */
	private reportFundingSeen(
		watched: IWatchedFunding,
		txid: string,
		height: number
	): void {
		if (watched.seenTxid === txid && watched.seenHeight === height) return;
		watched.seenTxid = txid;
		watched.seenHeight = height;
		this.emit('funding:seen', watched.channelId, txid, height);
	}

	/**
	 * The counterpart: a transaction this watch reported in a block is not in
	 * one any more. Edge-triggered, so a watch that never reported a sighting
	 * emits nothing.
	 */
	private reportFundingUnseen(watched: IWatchedFunding): void {
		if (watched.seenHeight === undefined) return;
		const txid = watched.seenTxid ?? watched.txid;
		watched.seenTxid = undefined;
		watched.seenHeight = undefined;
		this.releaseSpliceConflictLatch(watched.channelId, txid);
		this.emit('funding:unseen', watched.channelId, txid);
	}

	/**
	 * Re-arm the conflict verdict on a splice whose sighting was just
	 * retracted (issue #776). A verdict is emitted once per competing
	 * spender, and the listener refuses one for a splice the chain has
	 * (markSpliceConflicted, issue #764). The refusal can rest on a sighting
	 * that a reorg has since taken back, and a latch with no re-arm would
	 * then keep the verdict from ever reaching the channel again: a splice
	 * that can never confirm, and can never be reverted either, until a
	 * restart re-arms the watch. A verdict the channel did take is unaffected:
	 * it records the conflict durably and answers a repeat with "unchanged".
	 */
	private releaseSpliceConflictLatch(
		channelId: Buffer,
		spliceTxid: string
	): void {
		const idHex = channelId.toString('hex');
		for (const watched of this.watchedSpliceInputs.values()) {
			if (watched.spliceTxid !== spliceTxid) continue;
			if (watched.channelId.toString('hex') !== idHex) continue;
			watched.reportedConflictTxid = undefined;
		}
	}

	private setFinalFundingDepth(watched: IWatchedFunding, height: number): void {
		const atDepth =
			this.tipGeneration === this.lifecycleGeneration &&
			Number.isSafeInteger(height) &&
			height > 0 &&
			this.currentBlockHeight - height + 1 >= watched.minimumDepth;
		watched.confirmationHeight = height;
		if (atDepth === watched.confirmed) return;
		watched.confirmed = atDepth;
		if (atDepth) {
			try {
				this.channelManager.handleFundingConfirmed(
					watched.channelId,
					watched.txid
				);
			} catch (error) {
				// Retry preparing or delivering ready on the next live chain observation.
				this.setFinalFundingDepth(watched, 0);
				throw error;
			}
			this.emit('funding:confirmed', watched.channelId, watched.txid);
		} else {
			this.emit('funding:depth-lost', watched.channelId, watched.txid);
		}
	}

	/**
	 * Report a final funding whose check failed. The depth goes first: the
	 * manager weighs the report against the depths it holds, and an old one
	 * clears a confirmed close.
	 */
	private loseFinalFunding(watched: IWatchedFunding): void {
		this.setFinalFundingDepth(watched, 0);
		this.channelManager.observeFinalFunding?.(
			watched.channelId.toString('hex'),
			watched.txid,
			undefined,
			false
		);
	}

	/** Rebuild from the observed commitment on every header and after restart.
	 * A confirmed sweep disappears from the unspent set. An orphaned one may be retried.
	 */
	private async claimFinalOutputs(
		channelId: Buffer,
		parent: bitcoin.Transaction,
		height: number,
		superseded: () => boolean,
		/** The funding output's value (#2187 Step 6c4, 2.2). */
		fundingValue?: number
	): Promise<boolean> {
		if (superseded()) return false;
		const idHex = channelId.toString('hex');
		if (height > 0) this.channelManager.noteFinalExit?.(idHex, null);
		if (!this.backend.listUnspent || !this.finalOutputClaims) return false;
		const rate = this.getSweepFeeRatePerVbyte?.() ?? 10;
		const irrevocable =
			height > 0 && this.currentBlockHeight - height >= IRREVOCABLE_DEPTH;
		const trimmed = (hash: Buffer, htlcId: bigint, preimage?: Buffer): void => {
			const key = parent.getId() + ':trimmed:' + htlcId;
			if (this.observedFinalTimeouts.has(key)) return;
			if (preimage) this.finalPreimage?.(hash, preimage);
			else this.finalTimeout?.(channelId, hash, htlcId);
			this.observedFinalTimeouts.add(key);
		};
		// #2187 Step 6a (section 4.2 with v1.1 MUST-1 and MUST-2): an offered
		// asset HTLC of the profile with no output on this confirmed
		// commitment ends claimed at once by a disclosed preimage, else failed
		// at 6 blocks, at a tip this session has seen.
		const absent = (
			hash: Buffer,
			htlcId: bigint,
			preimage?: Buffer,
			received?: true
		): void => {
			const key =
				parent.getId() + (received ? ':absent-received:' : ':absent:') + htlcId;
			if (
				height <= 0 ||
				this.tipGeneration !== this.lifecycleGeneration ||
				this.observedFinalTimeouts.has(key)
			)
				return;
			// #2187 Step 6b (5.3 with v1.1 MUST-3): a received HTLC ends 6
			// deep, fulfilled by this side's own fulfil of it, else failed.
			if (received) {
				if (this.currentBlockHeight - height < ASSET_FAIL_BACK_DEPTH) return;
				this.finalAssetReceived?.(
					channelId,
					hash,
					htlcId,
					preimage ? 'fulfilled' : 'failed'
				);
			} else if (preimage) {
				this.finalAssetClaimed?.(channelId, hash, htlcId, preimage);
				if (!this.observedFinalPreimages.has(hash.toString('hex'))) {
					this.finalPreimage?.(hash, preimage);
					this.observedFinalPreimages.add(hash.toString('hex'));
				}
			} else if (this.currentBlockHeight - height >= ASSET_FAIL_BACK_DEPTH)
				this.finalAssetTimeout?.(channelId, hash, htlcId);
			else return;
			this.observedFinalTimeouts.add(key);
		};
		const build = this.finalOutputClaims;
		const { value: claims, conflicts } = collectFinalPeerSecretConflicts(() =>
			build(
				channelId,
				parent,
				this.destinationScript,
				rate,
				irrevocable ? trimmed : undefined,
				absent
			)
		);
		// Disagreeing peer secrets never stop a claim: they are reported once
		// per channel and height (#2151 step 2b).
		for (const c of conflicts) {
			const key = c.channelId + ':' + c.height;
			this.reportedPeerSecretConflicts ??= new Set();
			if (this.reportedPeerSecretConflicts.has(key)) continue;
			this.reportedPeerSecretConflicts.add(key);
			this.emitError(
				new Error(
					'Inconsistent peer revocation secrets for channel ' +
						c.channelId +
						' at height ' +
						c.height +
						'; claims use the secret that matches the commitment'
				)
			);
		}
		const balances = new Set(
			claims
				.filter((claim) => claim.assetBalanceOutput)
				.map((claim) => claim.outputIndex)
		);
		const confirmed = new Set<number>();
		// #2187 Step 6c1 (1.4 with v1.1 MUST-2): built afresh at each pass,
		// so a lost commitment's outputs go with it; a confirmed commitment
		// with no claim of the profile needs nothing.
		const needs =
			height > 0 || claims.some((claim): boolean => 'need' in claim)
				? new Map<string, number>()
				: undefined;
		const last = this.finalSponsorNeeds.get(channelId.toString('hex'));
		// #2360: a build the asset builder marked, its commitment 6 deep at a
		// current tip: each claim's pass says whether its output is settled.
		const close = assetCloseBuild(claims);
		const observation = this.tipObservation;
		const settled =
			close &&
			!this.observedFinalTimeouts.has(parent.getId() + ':recovered') &&
			height > 0 &&
			this.currentBlockHeight - height >= ASSET_FAIL_BACK_DEPTH &&
			this.tipGeneration === this.lifecycleGeneration
				? new Set<number>()
				: undefined;
		const pass = this.channelManager.beginFinalClose?.(
			idHex,
			parent,
			height,
			claims
		);
		const reads = new Map<number, FinalCloseRead>();
		for (const read of pass?.reads ?? []) {
			const { outputIndex, left, next } = read.part;
			// 0.47.12 paid for a payment's second stage at any price.
			if (read.open || (left && next)) reads.set(outputIndex, read);
			// What can never pay for its own claim holds up no recovered close.
			if (left) settled?.add(outputIndex);
		}
		let waitsFor: FinalExitWait = 'block';
		let why: string | undefined;
		for (const claim of claims) {
			try {
				// #2187 Step 6c4 (2.2): this node's anchor takes its own arm.
				if (claim.anchor)
					await this.claimFinalAnchor(
						parent,
						height,
						claim,
						fundingValue,
						superseded,
						needs,
						(what, reason): void => {
							waitsFor = what;
							why = reason;
						}
					);
				else
					await this.claimFinalOutput(
						channelId,
						parent,
						height,
						claim,
						rate,
						superseded,
						() => confirmed.add(claim.outputIndex),
						needs,
						settled &&
							((spend, index): void => {
								// #2360 review: a received claim with no child and no
								// import (its decision not read in this pass) is not
								// settled by this node's own success of it.
								if (
									claim.received &&
									!claim.child &&
									!claim.confirmAssetPayout &&
									carriesPreimage(spend, index, claim.paymentHash)
								)
									return;
								settled.add(claim.outputIndex);
							}),
						reads.get(claim.outputIndex),
						pass?.over
					);
			} catch (err) {
				const at = parent.getId() + ':' + claim.outputIndex;
				if (
					!this.isDuplicateRejection(err) &&
					// A claim without an answer for its script goes at each tip.
					(!this.unlistedClaims.has(at) ||
						isRefusedHistory(err) ||
						this.firstRefusal(at, errorText(err)))
				)
					this.emitError(err);
				// #2187 Step 6c1 (1.5): an output whose pass threw keeps its
				// last count, or its own with none: too many, never too few.
				const was = needs?.has(at) ? undefined : last?.get(at) ?? claim.need;
				if (needs && was !== undefined) needs.set(at, was);
			}
		}
		if (
			height <= 0 &&
			this.tipGeneration === this.lifecycleGeneration &&
			!superseded()
		) {
			this.takenExits.add(parent.getId());
			this.wentWith.delete(parent.getId());
			this.channelManager.noteFinalExit?.(idHex, waitsFor, why, !claims.length);
		}
		if (needs && !superseded()) this.finalSponsorNeeds.set(idHex, needs);
		if (
			balances.size &&
			!superseded() &&
			this.tipGeneration === this.lifecycleGeneration
		)
			this.channelManager.observeAssetOpeningPayout?.(
				channelId,
				parent.getId(),
				confirmed.size === balances.size
			);
		if (close && settled)
			await this.reportAssetCloseRecovered(
				channelId,
				parent,
				height,
				claims,
				close.unclaimed,
				close.ownHashes,
				settled,
				rate,
				(): boolean => superseded() || this.tipObservation !== observation
			);
		if (pass) {
			for (const claim of claims) reads.delete(claim.outputIndex);
			for (const [outputIndex, read] of reads)
				if (read.open)
					await this.readFinalOutput(
						channelId,
						parent,
						height,
						outputIndex,
						rate,
						superseded,
						read
					);
			if (!superseded())
				pass.end(
					this.tipGeneration === this.lifecycleGeneration &&
						this.tipObservation === observation
				);
		}
		// #2187 Step 6d (3.1): this node's anchor claim ends the outpoint's
		// groups itself, 6 deep.
		return claims.some((claim): boolean => !!claim.anchor);
	}

	/**
	 * #2360: after the claims pass of a marked build whose commitment is 6
	 * deep, once every listed claim but the anchor is settled: each output
	 * the build gave no claim for is read as a claim with nothing to build,
	 * and once each is settled too, the manager hears the close recovered.
	 * Contained, so the pass's anchor arms are as before: a throw is
	 * reported and the next pass reads again.
	 */
	private async reportAssetCloseRecovered(
		channelId: Buffer,
		parent: bitcoin.Transaction,
		height: number,
		claims: readonly IFinalOutputClaim[],
		unclaimed: readonly number[],
		ownHashes: ReadonlyMap<number, Buffer> | undefined,
		settled: Set<number>,
		rate: number,
		superseded: () => boolean
	): Promise<void> {
		if (
			claims.some(
				(claim): boolean => !claim.anchor && !settled.has(claim.outputIndex)
			)
		)
			return;
		try {
			for (const outputIndex of unclaimed) {
				if (settled.has(outputIndex)) continue;
				await this.claimFinalOutput(
					channelId,
					parent,
					height,
					{ outputIndex, relativeDelay: 0, absoluteHeight: 0, tx: null },
					rate,
					superseded,
					undefined,
					undefined,
					(spend, index): void => {
						// #2360 review: this node's second-level success of it
						// leaves an output of its own.
						if (!carriesPreimage(spend, index, ownHashes?.get(outputIndex)))
							settled.add(outputIndex);
					}
				);
				if (!settled.has(outputIndex)) return;
			}
			if (superseded() || this.tipGeneration !== this.lifecycleGeneration)
				return;
			// Review NOTE-1: once held, that close is read no more this process.
			if (this.channelManager.observeAssetCloseRecovered?.(channelId, parent))
				this.observedFinalTimeouts.add(parent.getId() + ':recovered');
		} catch (err) {
			if (!superseded())
				this.emitError(err instanceof Error ? err : new Error(String(err)));
		}
	}

	/**
	 * #2187 Step 6c4 (2.2 with v1.1 MUST-1 and NIT-1): this node's anchor on
	 * a commitment of the profile. Above height 0 it counts nothing and, 6
	 * deep at a current tip, ends once a process. At height 0, at a current
	 * tip with the funding value, its hook gives a new child, or the top
	 * again, to broadcast; the count is read after it, so child 0's coins
	 * are not counted once it is recorded. A superseded pass broadcasts
	 * nothing; the child stays recorded and the next pass sends it.
	 */
	private async claimFinalAnchor(
		parent: bitcoin.Transaction,
		height: number,
		claim: IFinalOutputClaim,
		fundingValue: number | undefined,
		superseded: () => boolean,
		needs: Map<string, number> | undefined,
		waits: (what: 'coin' | 'fee' | 'server', why: string) => void
	): Promise<void> {
		if (superseded()) return;
		const at = parent.getId() + ':' + claim.outputIndex;
		if (height > 0) {
			if (needs && 'need' in claim) needs.set(at, 0);
			const ended = at + ':ended';
			if (
				claim.ended &&
				this.currentBlockHeight - height >= ASSET_FAIL_BACK_DEPTH &&
				this.tipGeneration === this.lifecycleGeneration &&
				!this.observedFinalTimeouts.has(ended)
			)
				try {
					claim.ended(parent);
					this.observedFinalTimeouts.add(ended);
				} catch {
					// Reported by the claim (T2); the next pass writes it.
				}
			return;
		}
		if (
			this.tipGeneration !== this.lifecycleGeneration ||
			fundingValue === undefined
		) {
			if (needs && claim.need !== undefined) needs.set(at, claim.need);
			return;
		}
		const tx = await claim.anchor!({
			tip: this.currentBlockHeight,
			fundingValue,
			waits
		});
		if (needs && claim.need !== undefined) needs.set(at, claim.need);
		if (superseded() || !tx) return;
		try {
			await this.broadcastTransaction(tx.toBuffer());
		} catch (err) {
			// It goes again at each tip, so a refusal is told once.
			if (!this.channelManager.finalRules?.() || this.isDuplicateRejection(err))
				throw err;
			waits('server', errorText(err));
			if (this.firstRefusal(tx.getId(), errorText(err))) throw err;
		}
	}

	/** Reads an output that no claim is built for, for the channel's row. */
	private async readFinalOutput(
		id: Buffer,
		parent: bitcoin.Transaction,
		height: number,
		outputIndex: number,
		rate: number,
		superseded: () => boolean,
		seen: FinalCloseRead
	): Promise<void> {
		try {
			await this.claimFinalOutput(
				id,
				parent,
				height,
				{ outputIndex, relativeDelay: 0, absoluteHeight: 0, tx: null },
				rate,
				superseded,
				undefined,
				undefined,
				undefined,
				seen
			);
		} catch (err) {
			this.emitError(err as Error);
		}
	}

	/**
	 * What the server says of the output that `claim` is for. Under mainnet's
	 * rules, while it has no answer for the output's script: the spend on record,
	 * as long as it has that, and else the output itself, once it proves that a
	 * block has `parent`. Once the close is `over` for good, both are empty then.
	 */
	private finalOutputReads(
		parent: bitcoin.Transaction,
		height: number,
		{ outputIndex }: IFinalOutputClaim,
		seen: FinalCloseRead | undefined,
		over?: true
	): {
		/** `none`: empty where the server does not have the spend on record either. */
		history(none?: boolean): ReturnType<IChainBackend['getScriptHashHistory']>;
		unspent(): ReturnType<NonNullable<IChainBackend['listUnspent']>>;
	} {
		const { script, value: valueSat } = parent.outs[outputIndex];
		const scriptHash = computeScriptHash(script);
		const txid = parent.getId();
		const at = txid + ':' + outputIndex;
		let asked: ReturnType<ChainWatcher['spendOnRecord']> | undefined;
		const onRecord = (): ReturnType<ChainWatcher['spendOnRecord']> =>
			(asked ??= this.spendOnRecord(seen, height));
		return {
			history: async (none) => {
				try {
					return await this.backend.getScriptHashHistory(scriptHash);
				} catch (error) {
					if (over) return [];
					const spend = await onRecord();
					if (spend) return [spend];
					if (none && spend === null) return [];
					throw error;
				}
			},
			unspent: async () => {
				try {
					const coins = await this.backend.listUnspent!(scriptHash);
					this.unlistedClaims.delete(at);
					return coins;
				} catch (error) {
					if (over) return [];
					const spend = await onRecord();
					const { again = 0 } = this.unlistedClaims.get(at) ?? {};
					if (spend || again > this.currentBlockHeight) return [];
					if (spend === undefined || !(await this.provesBlock(txid, height)))
						throw error;
					if (!this.unlistedClaims.has(at)) this.unlistedClaims.set(at, {});
					return [{ txid, outputIndex, valueSat, height }];
				}
			}
		};
	}

	/**
	 * Under mainnet's rules, the spend of an output that is on record, as the
	 * server has it now: null where it has none, undefined where it does not
	 * tell. The output's own transaction is in the block at `since`.
	 */
	private async spendOnRecord(
		seen: FinalCloseRead | undefined,
		since: number
	): Promise<{ txid: string; height: number } | null | undefined> {
		if (!this.channelManager.finalRules?.()) return undefined;
		if (!seen?.spend) return null;
		const { txid, height: known } = seen.spend;
		const height = await this.backend
			.getTransactionHeight?.(txid, { known, since })
			.catch(() => undefined);
		return typeof height === 'number' ? { txid, height } : height;
	}

	/** Whether the server proves that the block at `height` has `txid`. Asked once at a tip. */
	private provesBlock(txid: string, height: number): Promise<boolean> {
		const prove = this.backend.getAssetSpliceInclusion;
		if (!prove || height <= 0) return Promise.resolve(false);
		if (this.blockProofs.tip !== this.tipObservation)
			this.blockProofs = { tip: this.tipObservation, of: new Map() };
		const { of } = this.blockProofs;
		const key = txid + ':' + height;
		const proved =
			of.get(key) ??
			prove.call(this.backend, txid, height).then(
				() => true,
				() => false
			);
		of.set(key, proved);
		return proved;
	}

	/**
	 * The server refused a claim since one of its inputs is spent in a block or
	 * was never there. Where it has the coins that pay the fee, that is the
	 * output of the close, which it does not list. A claim that takes such a coin
	 * is not sent again, and one without after some blocks.
	 */
	private async noteMissingInput(tx: bitcoin.Transaction): Promise<void> {
		const inputs = tx.ins.map(({ hash, index }) => ({
			txid: Buffer.from(hash).reverse().toString('hex'),
			index
		}));
		const claims = inputs.flatMap(
			({ txid, index }) => this.unlistedClaims.get(txid + ':' + index) ?? []
		);
		if (claims.length !== 1) return;
		for (const { txid, index } of inputs) {
			if (this.unlistedClaims.has(txid + ':' + index)) continue;
			try {
				const { outs } = bitcoin.Transaction.fromBuffer(
					await this.backend.getTransaction(txid)
				);
				const coins = await this.backend.listUnspent!(
					computeScriptHash(outs[index].script)
				);
				if (!coins.some((c) => c.txid === txid && c.outputIndex === index))
					return;
			} catch {
				return;
			}
		}
		claims[0].again =
			inputs.length > 1
				? Infinity
				: this.currentBlockHeight + REFUSED_CLAIM_BLOCKS;
	}

	private async claimFinalOutput(
		id: Buffer,
		parent: bitcoin.Transaction,
		height: number,
		claim: IFinalOutputClaim,
		rate: number,
		superseded: () => boolean,
		confirmedPayout?: () => void,
		needs?: Map<string, number>,
		/** #2360: called with the spend when the output is settled (see reportAssetCloseRecovered). */
		settled?: (spend: bitcoin.Transaction, index: number) => void,
		/** Notes what is read of the output, for the channel's row. Decides nothing here. */
		seen?: FinalCloseRead,
		/** The close is over for good. */
		over?: true
	): Promise<void> {
		if (superseded()) return;
		const out = parent.outs[claim.outputIndex];
		const at = parent.getId() + ':' + claim.outputIndex;
		const read = this.finalOutputReads(parent, height, claim, seen, over);
		/** Its spend settles nothing but the output. */
		const plain =
			!settled &&
			!claim.child &&
			!claim.raise &&
			!claim.paymentHash &&
			!claim.assetBalanceOutput &&
			!claim.confirmAssetPayout &&
			!claim.ended;
		if (plain && seen?.spend && !seen.part.next) {
			const { txid } = seen.spend;
			const history = await read.history(true);
			if (superseded()) return;
			const entry = history.find((e) => e.txid === txid);
			if (entry) return seen.still(entry.height);
		}
		const waits = (what: NonNullable<FinalCloseRead['waits']>): void => {
			if (seen) seen.waits = what;
		};
		const coins = await read.unspent();
		if (superseded()) return;
		const coin = coins.find(
			(c) =>
				c.txid === parent.getId() &&
				c.outputIndex === claim.outputIndex &&
				c.valueSat === out.value
		);
		if (coin) {
			seen?.unspent();
			if (needs && claim.need !== undefined) needs.set(at, claim.need);
			if (!claim.tx && !claim.recover) {
				waits(seen?.part.asset ? 'host' : 'fee');
				return;
			}
			if (claim.recover && this.tipGeneration !== this.lifecycleGeneration)
				return;
			if (
				Math.max(0, coin.height) !== height ||
				(claim.confirmedOnly && height <= 0) ||
				(claim.relativeDelay > 0 &&
					(height <= 0 ||
						this.currentBlockHeight - height + 1 < claim.relativeDelay)) ||
				this.currentBlockHeight < claim.absoluteHeight
			)
				return;
			const now = { sourceHeight: height, tip: this.currentBlockHeight };
			/**
			 * Whether the output is still there as it was, once its claim has been
			 * built: that can span a tip change or a spend of it. Asked in place of
			 * superseded(). A newer scan that went by meanwhile was given no claim,
			 * since none is built twice at once, and would leave this one unsent.
			 */
			const still = async (): Promise<boolean> => {
				if (this.tipGeneration !== this.lifecycleGeneration) return false;
				const unspent = await read.unspent();
				return (
					this.tipGeneration === this.lifecycleGeneration &&
					this.currentBlockHeight - height + 1 >= claim.relativeDelay &&
					this.currentBlockHeight >= claim.absoluteHeight &&
					unspent.some(
						(c) =>
							c.txid === parent.getId() &&
							c.outputIndex === claim.outputIndex &&
							c.valueSat === out.value &&
							c.height === height
					)
				);
			};
			if (claim.bid) {
				waits('coin');
				const tx = await claim.bid(now);
				waits(tx ? 'server' : 'fee');
				if (tx && (!superseded() || (await still())))
					await this.sendFinalClaim(tx, seen);
				return;
			}
			if (claim.sponsor) waits('coin');
			if (claim.sponsor && !this.sponsorFinalClaim)
				throw new Error('Final HTLC claim needs a wallet fee input');
			const sponsored = claim.sponsor
				? await this.sponsorFinalClaim!(id, claim.tx!, rate, claim.sponsorRate)
				: undefined;
			if (superseded()) return;
			let tx = sponsored ?? claim.tx;
			if (claim.recover)
				try {
					waits('host');
					tx = await claim.recover(sponsored, { ...now, waits });
				} catch (err) {
					if (errorText(err).startsWith(CLAIM_NEEDS_COIN)) waits('coin');
					throw err;
				}
			if (tx) waits('server');
			if (!tx || (claim.recover ? !(await still()) : superseded())) return;
			try {
				await this.sendFinalClaim(tx, seen);
			} catch (err) {
				if (await this.sendClaimWithChild(claim, tx, now, err)) {
					seen?.sent(tx);
					return;
				}
				const above =
					superseded() ||
					this.isDuplicateRejection(err) ||
					isSpentInputRejection(errorText(err))
						? null
						: claim.above?.();
				if (!above) throw err;
				await this.sendFinalClaim(above, seen);
			}
			return;
		}
		if (plain && !seen) return;
		for (const entry of await read.history()) {
			if (superseded()) return;
			if (entry.txid === parent.getId()) continue;
			// A revoked balance's claim that waits can rise.
			const rises = !!claim.raise && entry.height <= 0;
			const early =
				claim.assetBalanceOutput &&
				!rises &&
				(height <= 0 ||
					entry.height < height ||
					entry.height > this.currentBlockHeight);
			if (early && (!seen || entry.height > 0)) continue;
			if (early && seen!.spend?.txid === entry.txid) {
				seen!.still(entry.height);
				continue;
			}
			const raw = await this.getHistoryTransaction(entry.txid, entry.height);
			if (superseded()) return;
			const spend = bitcoin.Transaction.fromBuffer(raw);
			if (spend.getId() !== entry.txid) continue;
			const index = spend.ins.findIndex(
				(i) => i.index === claim.outputIndex && i.hash.equals(parent.getHash())
			);
			if (index < 0) continue;
			const moved = seen?.spentBy(spend, index, entry.height);
			if (early) continue;
			// #2187 Step 6c1 (v1.1 MUST-2): while a spend waits in the mempool
			// its raise may take the child coin; a confirmed spend needs
			// nothing, whatever a later entry of the history reads.
			if (needs && claim.need !== undefined) {
				if (entry.height > 0) needs.set(at, 0);
				else if (claim.raise && needs.get(at) !== 0) needs.set(at, claim.need);
			}
			let imported = !claim.confirmAssetPayout;
			if (
				claim.confirmAssetPayout &&
				this.tipGeneration === this.lifecycleGeneration &&
				height > 0 &&
				entry.height >= height &&
				entry.height <= this.currentBlockHeight
			) {
				const tip = this.tipObservation;
				imported = await claim.confirmAssetPayout(spend);
				if (superseded() || this.tipObservation !== tip) return;
			}
			if (imported) seen?.taken();
			// #2360: a spend 6 deep at a current tip settles the output once
			// its import (if any) answered just above, and the child of it, if
			// any, is settled: true is this node's payout, imported; false
			// counts only when no payout of this node's has the spend's txid,
			// the peer's spend (review SHOULD-1), as false can also mean that
			// the import could not tell.
			const deep =
				!!settled &&
				height > 0 &&
				entry.height >= height &&
				entry.height <= this.currentBlockHeight &&
				this.currentBlockHeight - entry.height >= ASSET_FAIL_BACK_DEPTH &&
				this.tipGeneration === this.lifecycleGeneration &&
				(!claim.confirmAssetPayout ||
					imported ||
					claim.ownAssetPayout?.(spend) === false);
			if (claim.assetBalanceOutput && !rises) {
				if (
					imported &&
					(!claim.matchesAssetPayout || claim.matchesAssetPayout(spend))
				) {
					confirmedPayout?.();
					if (deep) settled!(spend, index);
					break;
				}
				if (deep) settled!(spend, index);
				continue;
			}
			if (claim.paymentHash && claim.received) {
				// #2187 Step 6b (5.2): a received HTLC of the profile ends at its
				// depth by the spend itself, at a tip this session has seen.
				const hash = claim.paymentHash;
				const key = parent.getId() + ':' + claim.outputIndex + ':received';
				if (
					claim.htlcId !== undefined &&
					claim.failBackDepth !== undefined &&
					entry.height > 0 &&
					this.currentBlockHeight - entry.height >= claim.failBackDepth &&
					this.tipGeneration === this.lifecycleGeneration &&
					!this.observedFinalTimeouts.has(key)
				) {
					const preimage = spend.ins[index].witness.some(
						(w): boolean => w.length === 32 && sha256(w).equals(hash)
					);
					this.finalAssetReceived?.(
						id,
						hash,
						claim.htlcId,
						preimage ? 'fulfilled' : 'failed'
					);
					this.observedFinalTimeouts.add(key);
				}
			} else if (claim.paymentHash) {
				const hash = claim.paymentHash;
				const preimage = spend.ins[index].witness.find(
					(w) => w.length === 32 && sha256(w).equals(hash)
				);
				const key = parent.getId() + ':' + claim.outputIndex;
				// #2187 Step 6a (section 4.2 with v1.1 MUST-2): the out's end
				// before the settle that reads it.
				if (
					preimage &&
					claim.failBackDepth !== undefined &&
					claim.htlcId !== undefined &&
					!this.observedFinalAssetClaims.has(key)
				) {
					this.finalAssetClaimed?.(id, hash, claim.htlcId, preimage);
					this.observedFinalAssetClaims.add(key);
				}
				if (
					preimage &&
					!this.observedFinalPreimages.has(hash.toString('hex'))
				) {
					this.finalPreimage?.(hash, preimage);
					this.observedFinalPreimages.add(hash.toString('hex'));
				} else if (
					!preimage &&
					claim.failBackDepth !== undefined &&
					claim.htlcId !== undefined &&
					entry.height > 0 &&
					this.currentBlockHeight - entry.height >= claim.failBackDepth &&
					this.tipGeneration === this.lifecycleGeneration
				) {
					// #2187 Step 6a (section 4.2): the profile's offered HTLC ends
					// at its own depth, and the 100-deep arm below skips it.
					if (!this.observedFinalTimeouts.has(key)) {
						this.finalAssetTimeout?.(id, hash, claim.htlcId);
						this.observedFinalTimeouts.add(key);
					}
				} else if (
					!preimage &&
					claim.failBackDepth === undefined &&
					claim.htlcId !== undefined &&
					entry.height > 0 &&
					this.currentBlockHeight - entry.height >= IRREVOCABLE_DEPTH
				) {
					if (!this.observedFinalTimeouts.has(key)) {
						this.finalTimeout?.(id, hash, claim.htlcId);
						this.observedFinalTimeouts.add(key);
					}
				}
			}
			const child = claim.child?.(spend, index);
			let childSettled = !child;
			if (child)
				try {
					await this.claimFinalOutput(
						id,
						spend,
						Math.max(0, entry.height),
						child,
						rate,
						superseded,
						undefined,
						needs,
						settled && ((): void => void (childSettled = true)),
						moved,
						over
					);
				} catch (err) {
					// A refused history of the child holds up nothing below, which
					// is this claim's own (#2440).
					if (!isRefusedHistory(err)) throw err;
					this.emitError(err as Error);
				}
			else if (moved?.open)
				await this.readFinalOutput(
					id,
					spend,
					Math.max(0, entry.height),
					moved.part.outputIndex,
					rate,
					superseded,
					moved
				);
			// #2187 Step 6b2 (section 1 with v1.1 NIT-2): a claim in the mempool
			// is raised by a wallet child of its change; a fault is reported as
			// the claims pass reports one, and the loop goes on.
			if (
				claim.raise &&
				entry.height <= 0 &&
				!superseded() &&
				this.tipGeneration === this.lifecycleGeneration
			)
				try {
					const raised = await claim.raise(spend, {
						sourceHeight: height,
						tip: this.currentBlockHeight
					});
					if (superseded()) return;
					if (raised) await this.sendFinalClaim(raised, seen);
				} catch (err) {
					if (!this.isDuplicateRejection(err)) this.emitError(err);
				}
			// #2187 Step 6c1 (2.1 with v1.1 NIT-3): a spend 6 deep at a current
			// tip ends the claim's hold, once a process, marked only once
			// written; a write that throws is the claim's to report.
			const ended = at + ':ended';
			if (
				claim.ended &&
				entry.height > 0 &&
				this.currentBlockHeight - entry.height >= ASSET_FAIL_BACK_DEPTH &&
				this.tipGeneration === this.lifecycleGeneration &&
				!this.observedFinalTimeouts.has(ended)
			)
				try {
					claim.ended(spend);
					this.observedFinalTimeouts.add(ended);
				} catch {
					// Reported by the claim (T2); the next pass writes it.
				}
			if (deep && childSettled) settled!(spend, index);
		}
	}

	/**
	 * #2187 Step 6c1 (1.4 with v1.1 NIT-9): the coins a channel's claims
	 * may still take, from its last full claims pass; undefined for a
	 * channel the watcher has not passed.
	 */
	private finalSponsorNeed(channelId: string): number | undefined {
		const needs = this.finalSponsorNeeds.get(channelId);
		if (!needs) return undefined;
		let sum = 0;
		for (const need of needs.values()) sum += need;
		return sum;
	}

	private async checkFinalFundingDepth(
		key: string,
		watched: IWatchedFunding,
		generation: number
	): Promise<void> {
		const tipObservation = this.tipObservation;
		const ticket = (watched.nextScanTicket ?? 0) + 1;
		watched.nextScanTicket = ticket;
		const current = (): boolean =>
			this.isCurrentGeneration(generation) &&
			this.watchedFundings.get(key) === watched &&
			watched.nextScanTicket === ticket;
		const finish = this.channelManager.beginFinalFundingObservation?.(
			watched.channelId.toString('hex'),
			watched.txid,
			watched.outputIndex,
			watched.minimumDepth,
			() => current() && this.tipObservation === tipObservation
		);
		const { txid, outputIndex } = watched;
		const read: IWatchedFunding['finalRead'] = {
			txid,
			outputIndex,
			observation: tipObservation
		};
		watched.finalRead = read;
		let spendScan: Promise<void> | undefined;
		const startSpendScan = (listError?: unknown): void => {
			spendScan = this.checkFinalSpend(watched, generation, key).catch(
				(err) => {
					if (
						this.isCurrentGeneration(generation) &&
						this.watchedFundings.get(key) === watched &&
						// The list's own error is reported, in an outage the same one.
						String(err) !== String(listError)
					)
						this.emitError(err);
				}
			);
		};
		let left: { host?: Promise<void> } | void = undefined;
		try {
			left = await this.readFinalFundingDepth(
				key,
				watched,
				generation,
				tipObservation,
				current,
				startSpendScan,
				finish
			);
		} finally {
			if (!left?.host) finish?.();
			await spendScan;
			if (current()) {
				read.ended = true;
				if (read.known === undefined) read.spentBy ??= this.foundSpend(watched);
				this.channelManager.finalFundingChecked?.(
					watched.channelId.toString('hex'),
					watched.txid,
					read.known !== undefined
				);
				this.finalFundingChecked(watched.channelId);
				// Beside the checks, which wait for nothing here.
				void this.checkLostFunding(key, watched, generation, read);
			}
		}
		await left?.host;
	}

	/**
	 * After a check of a final channel's funding at a tip that is known: its
	 * deadlines, which a start's first block passes over, and what it sends
	 * again at each tip.
	 */
	private finalFundingChecked(channelId: Buffer): void {
		if (this.tipGeneration !== this.lifecycleGeneration) return;
		this.emit('final:checked', channelId, !this.recheckRan);
		const fundings = this.finalFundings(channelId);
		const reads = fundings.flatMap(({ finalRead }) =>
			finalRead?.ended && finalRead.observation === this.tipObservation
				? [finalRead]
				: []
		);
		const id = channelId.toString('hex');
		if (
			reads.length === fundings.length &&
			reads.every(
				({ unspent, known, spentBy }) =>
					// A funding that the server does not have is spent by nothing.
					(!spentBy && (unspent !== undefined || known === false)) ||
					// A splice's own reads show what spends it.
					fundings.some(({ txid }) => txid === spentBy?.txid)
			) &&
			this.channelManager.noteFinalClose?.(id, false)
		)
			// The claims on a commitment that is gone need no coin any more.
			this.finalSponsorNeeds.delete(id);
		const now = new Set<string>();
		for (const raw of this.channelManager.finalResends?.(id, reads) ?? []) {
			const tx = bitcoin.Transaction.fromBuffer(raw);
			// Once a tip, and after the transaction that it spends.
			if (
				this.sentAtTip.has(tx.getId()) &&
				!tx.ins.some(({ hash }) => now.has(txidToDisplayHex(hash)))
			)
				continue;
			now.add(tx.getId());
			this.onBroadcastTx(raw);
		}
	}

	/**
	 * Under mainnet's rules, after a check that did not find this final funding:
	 * whether something else has spent one of its inputs for good, so that the
	 * coins that wait for it are free. Asked once at a tip. Where the block of
	 * that spend cannot be proved, or a read fails again and again, the coins
	 * wait on, which is told once.
	 */
	private async checkLostFunding(
		key: string,
		watched: IWatchedFunding,
		generation: number,
		{ known, unspent, observation }: IFinalFundingRead & { observation: number }
	): Promise<void> {
		const { channelId, txid } = watched;
		const id = channelId.toString('hex');
		if (this.tipGeneration !== this.lifecycleGeneration) return;
		if (known || unspent !== undefined) {
			if (watched.lostFunding) watched.lostFunding.lost = false;
			return this.channelManager.noteFundingLost?.(id, txid, false);
		}
		if (known === undefined || watched.lostFunding?.observation === observation)
			return;
		const inputs = this.channelManager.finalFundingInputs?.(id, txid);
		if (!inputs) return;
		const run = (watched.lostFunding ??= { check: new LostFunding(txid) });
		run.observation = observation;
		const current = (): boolean =>
			this.isCurrentGeneration(generation) &&
			this.watchedFundings.get(key) === watched &&
			this.tipObservation === observation;
		const prove = this.backend.getAssetSpliceInclusion;
		try {
			const lost = await run.check.check(inputs, {
				tip: this.currentBlockHeight,
				// The id fixes all that is read of it, so it is kept as one in a block.
				transaction: (of) => this.getHistoryTransaction(of, 1),
				history: (script) =>
					this.backend.getScriptHashHistory(computeScriptHash(script)),
				...(prove && {
					prove: (of, height): Promise<IAssetSpliceAnchor> =>
						prove.call(this.backend, of, height)
				})
			});
			if (!current() || lost === undefined) return;
			run.lost = lost;
			this.channelManager.noteFundingLost?.(id, txid, lost);
		} catch (error) {
			// While it is lost the coins are free, whatever the server fails to say.
			if (!current() || run.lost || run.told) return;
			run.told = true;
			this.emit('final:coins-held', channelId, txid, errorText(error));
		}
	}

	/** The watches of a final channel's fundings, those of its splices among them. */
	private finalFundings(channelId: Buffer): IWatchedFunding[] {
		return [...this.watchedFundings.values()].filter(
			({ channelId: id, finalFundingValueSat }) =>
				finalFundingValueSat !== undefined && id.equals(channelId)
		);
	}

	/**
	 * `checkFundingSpent` for a final funding. Where its history has no answer,
	 * the exit and the closes of this side that spend it are looked for in the
	 * history of their own outputs, under mainnet's rules.
	 */
	private async checkFinalSpend(
		watched: IWatchedFunding,
		generation: number,
		key: string
	): Promise<void> {
		try {
			await this.checkFundingSpent(watched, generation, key);
		} catch (error) {
			let ended = false;
			const { txid, outputIndex } = watched;
			const endings =
				this.channelManager.finalEndings?.(
					watched.channelId.toString('hex'),
					txid + ':' + outputIndex
				) ?? [];
			for (const tx of endings) {
				const seen = await this.historyByOutputs(tx);
				if (
					!this.isCurrentGeneration(generation) ||
					this.watchedFundings.get(key) !== watched
				)
					return;
				if (!seen) continue;
				ended = true;
				await this.checkFundingSpent(watched, generation, key, {
					history: [seen],
					outpoint: { txid, outputIndex }
				});
				break;
			}
			if (!ended) this.searchUnread(watched);
			throw error;
		}
		this.searchUnread(watched);
	}

	/** The search for the spend of a funding whose last history had no answer for it. */
	private searchUnread(watched: IWatchedFunding): void {
		if (watched.historyRead?.unread) this.closeSearch.unread(watched);
	}

	/**
	 * The history of a watch's script. While it has no answer for the funding,
	 * the spend is looked for by its txid.
	 */
	private fundingHistory(
		watched: IWatchedFunding
	): Promise<Array<{ txid: string; height: number }>> {
		const order = ++this.historyReads;
		const ended = (answered: boolean): void => {
			const last = watched.historyRead;
			// One that began later has ended before.
			if (last && last.order > order) return;
			watched.historyRead = {
				order,
				unread: answered ? 0 : (last?.unread ?? 0) + 1,
				since: last?.unread ? last.since : Date.now()
			};
			if (answered) this.closeSearch.answered(watched);
			// A final channel's own exit and closes are looked for first.
			else if (watched.finalFundingValueSat === undefined)
				this.searchUnread(watched);
		};
		const answers = (history: readonly { txid: string }[]): boolean => {
			const fundings = this.outpointsOf(watched).map(({ txid }) => txid);
			return (
				history.some(({ txid }) => fundings.includes(txid)) ||
				// Some servers give an empty list in place of an error.
				// Without a new branch, a funding that a block had is on it.
				!this.tipLinked ||
				!(watched.confirmed || this.spendsOf(watched)?.inBlock())
			);
		};
		const history = this.backend.getScriptHashHistory(watched.scriptHash);
		// Beside the caller, who goes on with it no later than without this.
		history
			.then(
				(entries) => ended(answers(entries)),
				() => ended(false)
			)
			.catch((error) => this.emitError(error));
		return history;
	}

	/** The outputs that this watch is about: before a block has one, those of each attempt. */
	private outpointsOf(
		watched: IWatchedFunding
	): Array<{ txid: string; outputIndex: number }> {
		const { txid, outputIndex, candidates } = watched;
		return candidates?.length ? candidates : [{ txid, outputIndex }];
	}

	/**
	 * What can spend the funding of this watch, or undefined where it is not
	 * looked for: the watch is gone, or nobody can be asked.
	 */
	private spendsOf(watched: IWatchedFunding): IFundingSpends | undefined {
		const final = watched.finalFundingValueSat !== undefined;
		if (
			!this.backend.findTransactions ||
			this.keyOf(watched) === undefined ||
			(final && !this.channelManager.finalRules?.())
		)
			return undefined;
		try {
			return this.fundingSpends?.(
				watched.channelId,
				this.outpointsOf(watched),
				final
			);
		} catch (error) {
			// A channel that cannot be read must not stop the check itself.
			this.emitError(error as Error);
			return undefined;
		}
	}

	private keyOf(watched: IWatchedFunding): string | undefined {
		for (const [key, other] of this.watchedFundings)
			if (other === watched) return key;
		return undefined;
	}

	/**
	 * The server has `raw` by this txid. If it is that and spends the funding,
	 * it is handled as when the history had listed it.
	 */
	private spendFound(
		watched: IWatchedFunding,
		txid: string,
		raw: Buffer,
		height?: number
	): boolean {
		const key = this.keyOf(watched);
		if (key === undefined || !this.hashesTo(raw, txid)) return false;
		const tx = bitcoin.Transaction.fromBuffer(raw);
		const outpoint = this.outpointsOf(watched).find((at) =>
			spendsOutpoint(tx, at)
		);
		if (!outpoint) return false;
		this.cacheConfirmedTransaction(txid, raw);
		this.checkFundingSpent(watched, this.lifecycleGeneration, key, {
			outpoint,
			history: async () => {
				const spend = {
					txid,
					height: height ?? (await this.spendHeight(watched, tx))
				};
				watched.spendByTxid = spend;
				return [spend];
			}
		}).catch((error) => this.emitError(error));
		return true;
	}

	/**
	 * The height of a spend that the server has: as the history of one of its
	 * outputs shows it, else as the server says, else as it is on record. 0 in
	 * the mempool, and while nobody tells: then it is asked for at each minute.
	 */
	private async spendHeight(
		watched: IWatchedFunding,
		tx: bitcoin.Transaction
	): Promise<number> {
		const txid = tx.getId();
		for (const { script } of tx.outs.slice(0, 4)) {
			const history = await this.historyOf(script);
			const seen = history.find((entry) => entry.txid === txid);
			if (seen) return seen.height;
		}
		const known = this.spendsOf(watched)?.height(txid);
		// The funding's block on record is what the peer said: no floor for it.
		const told = await this.backend
			.getTransactionHeight?.(txid, { known })
			.catch(() => undefined);
		if (told === undefined) this.closeSearch.again(watched);
		return told ?? known ?? 0;
	}

	/** The history of another script, empty where it has no answer. */
	private historyOf(
		script: Buffer
	): Promise<Array<{ txid: string; height: number }>> {
		return this.backend
			.getScriptHashHistory(computeScriptHash(script))
			.catch(() => []);
	}

	/**
	 * Every commitment of the peer pays some of the same scripts. Their
	 * histories show any of them, also one that is not on the wallet's list.
	 */
	private async spendByScripts(
		watched: IWatchedFunding
	): Promise<string | undefined> {
		const scripts = this.spendsOf(watched)?.scripts() ?? [];
		const histories = await Promise.all(
			scripts.map((script) => this.historyOf(script))
		);
		const others = (watched.otherTxids ??= new Set());
		for (const history of histories) {
			const fresh = history.filter(({ txid }) => !others.has(txid));
			for (const { txid, height } of fresh.slice(-SCRIPT_ENTRIES_READ)) {
				const raw = await this.getHistoryTransaction(txid, height).catch(
					() => undefined
				);
				if (!raw) continue;
				if (this.spendFound(watched, txid, raw, height)) return txid;
				others.add(txid);
			}
		}
		return undefined;
	}

	/** The spend that the server has by its txid while it has no answer for the funding. */
	private foundSpend(
		watched: IWatchedFunding
	): { txid: string; height: number } | undefined {
		const { spendByTxid } = watched;
		const found = this.closeSearch.foundFor(watched);
		return found !== undefined && found === spendByTxid?.txid
			? spendByTxid
			: undefined;
	}

	/** Where the server has `tx`, by the first of its outputs whose history has an answer. */
	private async historyByOutputs(
		tx: bitcoin.Transaction
	): Promise<{ txid: string; height: number } | undefined> {
		for (const { script } of tx.outs)
			try {
				const history = await this.backend.getScriptHashHistory(
					computeScriptHash(script)
				);
				return history.find((entry) => entry.txid === tx.getId());
			} catch (error) {
				if (!isRefusedHistory(error)) return undefined;
			}
		return undefined;
	}

	/**
	 * Reads a final funding and reports what the chain shows of it. The wallet
	 * host can need longer than a block for an asset splice, so what waits for
	 * it is left as `host`: a check ends without it.
	 */
	private async readFinalFundingDepth(
		key: string,
		watched: IWatchedFunding,
		generation: number,
		tipObservation: number,
		current: () => boolean,
		startSpendScan: (listError?: unknown) => void,
		finish?: () => void
	): Promise<{ host?: Promise<void> } | void> {
		const fresh = (): boolean =>
			current() && tipObservation === this.tipObservation;
		const left: { host?: Promise<void> } = {};
		let coins;
		try {
			if (!this.backend.listUnspent)
				throw new Error('Final funding requires an unspent output lookup');
			coins = await this.backend.listUnspent(watched.scriptHash);
		} catch (error) {
			finish?.();
			if (!current()) return;
			const channelId = watched.channelId.toString('hex');
			this.channelManager.suspendAssetSpliceFunding?.(channelId, watched.txid);
			this.channelManager.noteFinalFundingRead?.(channelId, watched.txid);
			this.loseFinalFunding(watched);
			// The history shows the spends that the list would have led to.
			if (this.channelManager.finalRules?.()) startSpendScan(error);
			throw error;
		}
		if (!current()) return;
		const funding = coins.find(
			(coin) =>
				coin.txid === watched.txid &&
				coin.outputIndex === watched.outputIndex &&
				coin.valueSat === watched.finalFundingValueSat
		);
		if (watched.finalRead) watched.finalRead.unspent = funding?.height;
		this.channelManager.noteFinalFundingRead?.(
			watched.channelId.toString('hex'),
			watched.txid,
			!!funding
		);
		if (
			!funding?.height ||
			funding.height < 1 ||
			this.currentBlockHeight - funding.height + 1 < watched.minimumDepth
		) {
			finish?.();
			// Before the reads below: another watch can report a confirmed close
			// meanwhile, and the manager clears one while this depth stands.
			this.setFinalFundingDepth(watched, 0);
		}
		const id = watched.channelId.toString('hex');
		if (funding) {
			this.closeSearch.answered(watched);
			// This UTXO also supersedes any spend lookup still reading an older history.
			const outpoint = watched.txid + ':' + watched.outputIndex;
			this.recordScanCompleted(id, outpoint, this.beginSpendScan(id));
		}
		const splice = this.channelManager.hasAssetSpliceWatch?.(id, watched.txid);
		if (splice && !funding) {
			this.channelManager.observeFinalFunding?.(
				id,
				watched.txid,
				undefined,
				false
			);
			// A close can have a mature claim while the historical funding proof
			// is still running. Each check retains its own observation ticket.
			startSpendScan();
		}
		const asset =
			!splice && this.channelManager.assetOpeningAnchor?.(id, watched.txid);
		// A released conversion candidate (#2151 Step 5a, 2.3): the splice's
		// height lookup, then the lock's observation; it keeps no splice watch.
		const conversion =
			!splice &&
			!asset &&
			!!this.channelManager.hasConversionLock?.(id, watched.txid);
		// A close can spend the candidate while our host still verifies it:
		// the spend scan starts before any await, as a splice's does (#2151
		// Step 5a, v2.4 item 1).
		if (conversion && !funding) startSpendScan();
		if ((asset || splice || conversion) && this.tipGeneration === generation) {
			let height = funding?.height;
			let mempoolCandidate = height === 0 || height === -1;
			if (height === undefined) {
				// A valid funding transaction can be spent and still be deep enough for its proofs.
				let history;
				try {
					history = await this.backend.getScriptHashHistory(watched.scriptHash);
				} catch (error) {
					// No answer, and so no absence: as with the list above (#2440).
					if (!current()) return;
					this.loseFinalFunding(watched);
					if (asset) startSpendScan();
					throw error;
				}
				if (!current()) return;
				height = history.find((e) => e.txid === watched.txid)?.height;
				if (splice && (height === 0 || height === -1)) {
					// A mempool child can consume the candidate before listunspent sees either member.
					const spends = [];
					for (const row of history) {
						if (row.txid === watched.txid) continue;
						const raw = await this.getHistoryTransaction(row.txid, row.height);
						if (!current()) return;
						const spend = bitcoin.Transaction.fromBuffer(raw);
						if (spend.getId() !== row.txid)
							throw new Error(
								'Wrong transaction in asset splice funding history'
							);
						if (
							spend.ins.some(
								(input) =>
									input.index === watched.outputIndex &&
									Buffer.from(input.hash).reverse().toString('hex') ===
										watched.txid
							)
						)
							spends.push(row.height);
					}
					mempoolCandidate =
						spends.length === 1 && (spends[0] === 0 || spends[0] === -1);
				}
			}
			const atDepth =
				height !== undefined &&
				height > 0 &&
				this.currentBlockHeight - height + 1 >= watched.minimumDepth;
			let observed: bitcoin.Transaction | undefined;
			if (atDepth && asset && asset.missingWitnesses) {
				const raw = await this.getHistoryTransaction(watched.txid, height!);
				if (!current()) return;
				observed = bitcoin.Transaction.fromBuffer(raw);
			}
			if (conversion) {
				const prove = this.backend.getAssetSpliceInclusion;
				// The lock's observation, and the host's verify in it, run on the
				// lock's per-entry chain: the watcher never waits on them, so a
				// host that does not answer holds no check of any watch (#2151
				// Step 5a, v2.4 item 1). Freshness is the observation's own.
				void this.channelManager
					.observeConversionFunding?.(
						id,
						watched.txid,
						height,
						prove
							? (h): Promise<IAssetSpliceAnchor> =>
									prove.call(this.backend, watched.txid, h)
							: undefined,
						fresh,
						// The tip of this check, which the lock's guard compares
						// (#2151 Step 5b, v1.1 item 1).
						this.currentBlockHeight,
						// Whether the candidate is still the live funding (#2383).
						!!funding
					)
					?.catch((error: unknown): void => {
						if (current()) this.emitError(error as Error);
					});
			} else if (splice) {
				const prove = this.backend.getAssetSpliceInclusion;
				if (prove) {
					const observe = async (proved: () => void): Promise<void> => {
						try {
							await this.channelManager.observeAssetSpliceFunding?.(
								id,
								watched.txid,
								height,
								(h, recovery): Promise<IAssetSpliceAnchor> =>
									prove
										.call(this.backend, watched.txid, h, recovery)
										.then((anchor): IAssetSpliceAnchor => {
											// An answer ends a run of unanswered reads (#2383).
											watched.unansweredReads = undefined;
											return anchor;
										}),
								fresh,
								mempoolCandidate
									? (parent, recovery): Promise<boolean> =>
											this.proveMempoolSpliceParent(
												watched.txid,
												parent,
												recovery,
												fresh,
												(): void => {
													// An answer ends a run of unanswered reads (#2383).
													watched.unansweredReads = undefined;
												}
											)
									: undefined,
								!!funding,
								this.currentBlockHeight,
								proved
							);
						} catch (error) {
							finish?.();
							// A read the server answered with an error is asked again
							// at the next block, and reported only once it fails that
							// many current checks in a row (#2383).
							if (
								current() &&
								this.reportedSpliceFailure(watched, error, fresh())
							)
								this.emitError(error as Error);
						}
					};
					await new Promise<void>((proved): void => {
						left.host = observe(proved).then((): void => {
							left.host = undefined;
							proved();
						});
					});
					if (!fresh()) return;
				}
			} else
				this.channelManager.observeAssetOpeningAnchor?.(
					id,
					atDepth,
					observed,
					height !== undefined && height <= this.currentBlockHeight
						? height
						: undefined
				);
		}
		const parent =
			funding && this.channelManager.finalSpliceParent?.(id, watched.txid);
		let parentAtDepth = false;
		if (parent) {
			const tx = bitcoin.Transaction.fromHex(parent.fundingTxHex);
			try {
				const history = await this.backend.getScriptHashHistory(
					computeScriptHash(tx.outs[parent.fundingOutputIndex].script)
				);
				if (!current()) return;
				const inclusion = history.find((v) => v.txid === tx.getId());
				parentAtDepth =
					this.tipGeneration === generation &&
					!!inclusion &&
					inclusion.height > 0 &&
					this.currentBlockHeight - inclusion.height + 1 >=
						watched.minimumDepth;
			} catch (err) {
				// The list gave the funding's own height, which a refused history
				// of its parent does not take back (#2440).
				if (isRefusedHistory(err)) {
					if (!current()) return;
					this.emitError(err as Error);
				} else {
					finish?.();
					if (!current()) return;
					this.loseFinalFunding(watched);
					throw err;
				}
			}
		}
		// An older view does not bring back a conversion that a newer one left out.
		const height = this.channelManager.conversionLeftOutAfter?.(
			id,
			watched.txid,
			this.currentBlockHeight
		)
			? undefined
			: funding?.height;
		const report = (): void => {
			this.channelManager.observeFinalFunding?.(
				id,
				watched.txid,
				height,
				parentAtDepth
			);
			this.setFinalFundingDepth(watched, height ?? 0);
		};
		report();
		if (!funding && !splice && !conversion)
			await this.checkFinalSpend(watched, generation, key);
		return {
			// Its answer opens the channel for payments or closes it, so the same
			// is reported again while no newer check has read the funding.
			host: left.host
				?.then((): void => {
					if (fresh()) report();
				})
				.catch((error): void => this.emitError(error as Error))
				.then(finish)
		};
	}

	/**
	 * Whether an asset splice check's failure is reported (#2383): a refusal
	 * always, a read the server answered with an error only at the current
	 * check that makes it fail that many in a row, once a row. A refusal and
	 * an answered lookup end the row; a check that looks nothing up does not.
	 */
	private reportedSpliceFailure(
		watched: IWatchedFunding,
		error: unknown,
		fresh: boolean
	): boolean {
		if (!isUnansweredRead(error)) {
			watched.unansweredReads = undefined;
			return true;
		}
		// Stale here only on a fault path: a throw in handleNewBlock before its
		// funding loop leaves the tip moved with no new check of the watch.
		if (!fresh) return false;
		watched.unansweredReads = (watched.unansweredReads ?? 0) + 1;
		return watched.unansweredReads === UNANSWERED_READS_REPORTED;
	}

	/**
	 * A known mempool splice can hide its confirmed parent from listunspent.
	 * `answered` is told when the parent's inclusion lookup answers (#2383).
	 */
	private async proveMempoolSpliceParent(
		candidate: string,
		parent: IFinalFundingReference,
		recovery: IAssetSpliceInclusionRecovery,
		current: () => boolean,
		answered?: () => void
	): Promise<boolean> {
		const tx = bitcoin.Transaction.fromHex(parent.fundingTxHex);
		const txid = tx.getId(),
			index = parent.fundingOutputIndex;
		const history = await this.backend.getScriptHashHistory(
			computeScriptHash(tx.outs[index].script)
		);
		if (!current()) return false;
		const parents = history.filter((row) => row.txid === txid);
		const children = history.filter((row) => row.txid === candidate);
		if (
			parents.length !== 1 ||
			children.length !== 1 ||
			(children[0].height !== 0 && children[0].height !== -1)
		)
			return false;
		const height = parents[0].height;
		if (
			!Number.isSafeInteger(height) ||
			height <= 0 ||
			height > this.currentBlockHeight
		)
			return false;
		for (const row of history) {
			if (row.txid === candidate || row.txid === txid) continue;
			const raw = await this.getHistoryTransaction(row.txid, row.height);
			if (!current()) return false;
			const other = bitcoin.Transaction.fromBuffer(raw);
			if (
				other.getId() !== row.txid ||
				other.ins.some((i) => i.index === index && i.hash.equals(tx.getHash()))
			)
				return false;
		}
		const proof = await this.backend.getAssetSpliceInclusion!(
			txid,
			height,
			recovery
		);
		answered?.();
		return (
			current() &&
			proof.txid === txid &&
			/^[0-9a-f]{64}$/.test(proof.blockHash) &&
			proof.confirmations === this.currentBlockHeight - height + 1
		);
	}

	private async checkFundingConfirmation(
		key: string,
		// Defaults to the current generation for callers that ARE the start of
		// the operation; callers reached through an earlier await pass theirs.
		generation: number = this.lifecycleGeneration
	): Promise<void> {
		if (!this.isCurrentGeneration(generation)) return;
		const watched = this.watchedFundings.get(key);
		if (!watched) return;
		if (watched.finalFundingValueSat !== undefined)
			return this.checkFinalFundingDepth(key, watched, generation);
		if (watched.confirmed) return;
		// Checks for one watch can overlap (a subscription callback, a block
		// and the recheck timer all start them), and each one holds a history
		// it fetched before its awaits. Whatever this scan concludes is only
		// safe to apply while no scan that STARTED LATER has concluded
		// anything since: its history is the fresher of the two.
		const ticket = watched.nextScanTicket ?? 0;
		watched.nextScanTicket = ticket + 1;
		const superseded = (): boolean =>
			!this.isCurrentGeneration(generation) ||
			this.watchedFundings.get(key) !== watched ||
			watched.confirmed ||
			(watched.appliedScanTicket ?? -1) > ticket;

		const history = await this.fundingHistory(watched);

		// stop() may have run while that request was in flight. Acting now would
		// advance the ChannelManager for a watcher that is no longer watching,
		// and the map identity check catches the entry being replaced by a
		// restart rather than merely cleared.
		if (superseded()) return;

		// Find our funding tx in the history. With RBF candidates the set is
		// "any attempt of this open": the attempts double-spend one another,
		// so at most one can confirm, and the replaced ones legitimately
		// vanish from the mempool — absence only matters when EVERY candidate
		// is gone.
		const candidates = watched.candidates?.length
			? watched.candidates
			: [{ txid: watched.txid, outputIndex: watched.outputIndex }];
		let entries = history.filter((h) =>
			candidates.some((c) => c.txid === h.txid)
		);
		if (entries.length > 0) {
			// The recorded attempt answers for itself; nothing provisional
			// applies any more.
			watched.provisional = undefined;
		} else if (watched.discoverAttemptInputs?.length) {
			// A restored record whose attempt the chain does not know: read the
			// funding out of the history instead of insisting on the txid the
			// record happens to name (issue #463).
			const discovery = await this.discoverRestoredFunding(
				watched,
				history,
				superseded
			);
			if (superseded()) return;
			// A scan that could not read the whole history and found nothing has
			// concluded nothing: its empty candidate set may be no more than the
			// entries it failed to fetch. Recording that would wipe the set an
			// older but COMPLETE scan is about to report, and claiming the ticket
			// would silence that scan for good, leaving live funding marked
			// absent. Candidates it did find still count, because an unreadable
			// entry can only add to the set.
			if (
				!discovery.complete &&
				!discovery.bound &&
				!discovery.provisional?.length
			) {
				return;
			}
			// The candidate set is a verdict about the same question absence and
			// presence answer, so it is applied HERE, under the scan-order check,
			// and never inside the scan that computed it. Discovery reads the
			// whole history a transaction at a time, which is the longest stall in
			// this method: a scan overtaken in there would otherwise restore
			// candidates the newer scan already found gone, and a stale 'present'
			// lifts a missing-funding quarantine and stops BOLT 2's forget clock
			// (issue #624).
			watched.appliedScanTicket = ticket;
			watched.provisional = discovery.provisional;
			if (discovery.bound) {
				const bound = discovery.bound;
				watched.txid = bound.txid;
				watched.outputIndex = bound.outputIndex;
				watched.candidates = undefined;
				watched.provisional = undefined;
				watched.discoveryScan = undefined;
				this.emit('funding:discovered', watched.channelId, bound.txid);
				entries = history.filter((h) => h.txid === bound.txid);
			} else if (!discovery.complete) {
				// Part of the history could not be read, so this scan does not
				// know whether the funding is there. Absence is a verdict and
				// this is not one: leave the debounce untouched and ask again.
				// It reached here holding candidates, so the ticket above stands:
				// that set is the newest answer anything has to that question.
				return;
			} else if (watched.provisional?.length) {
				// Unproven but real enough to stop the clock: something is
				// sitting on chain that pays this channel's funding script for
				// its funding value. It is NOT reported as a confirmation and
				// the watched outpoint does not move, because the evidence
				// that it is ours has not arrived yet.
				this.clearMissingReport(watched);
				return;
			}
		}
		if (entries.length === 0) {
			// No funding candidate is in the mempool or a block: evicted or
			// replaced (e.g. an input double-spent by a foreign tx). For a
			// zero-conf channel that is already NORMAL this means the channel
			// no longer exists on the network. Alarm after a debounce so a
			// transient Electrum hiccup does not cry wolf.
			watched.appliedScanTicket = ticket;
			watched.missingChecks = (watched.missingChecks ?? 0) + 1;
			watched.missingSince ??= Date.now();
			if (
				watched.missingChecks >= 3 &&
				Date.now() - watched.missingSince >= this.missingDebounceMs &&
				!watched.missingReported
			) {
				watched.missingReported = true;
				// Behind the same debounce as the alarm: a sighting is retracted
				// only on an absence the watcher is prepared to call real.
				this.reportFundingUnseen(watched);
				this.emit('funding:missing', watched.channelId, watched.txid);
			}
			return;
		}
		// Present again (mempool or chain): a reorg can bounce a tx back.
		watched.appliedScanTicket = ticket;
		this.clearMissingReport(watched);
		const entry = entries.find((h) => h.height > 0);
		if (!entry) {
			// In the mempool, not yet confirmed. For a watch that HAD reported a
			// sighting this is a reorg taking the confirmation back, and it is
			// the chain saying so directly rather than an absence (issue #764).
			this.reportFundingUnseen(watched);
			return;
		}
		this.reportFundingSeen(watched, entry.txid, entry.height);

		// The candidate the chain has. Re-read the candidate set from the
		// watch: discovery above can have bound an outpoint the set computed
		// at the top of this method never held, and indexing that stale array
		// threw rather than adopting.
		const active = watched.candidates?.length
			? watched.candidates
			: [{ txid: watched.txid, outputIndex: watched.outputIndex }];
		const seen = active.find((c) => c.txid === entry.txid);
		if (!seen) return;

		// Calculate confirmations
		const confirmations = this.currentBlockHeight - entry.height + 1;
		if (
			confirmations >= watched.minimumDepth &&
			(confirmations >= COINBASE_MATURITY ||
				this.isKnownNonCoinbase(watched, key, generation, seen.txid))
		) {
			// Adopt the winning candidate into the watch itself, so spend
			// detection and the announcement proof key off the tx that is
			// actually on chain.
			watched.appliedScanTicket = ticket;
			watched.txid = seen.txid;
			watched.outputIndex = seen.outputIndex;
			watched.candidates = undefined;
			watched.confirmed = true;
			watched.confirmationHeight = entry.height;

			this.channelManager.handleFundingConfirmed(
				watched.channelId,
				watched.txid
			);
			this.emit('funding:confirmed', watched.channelId, watched.txid);
		}

		// Watch for the funding output being spent (force close detection)
		// from the first sighting, not from minimumDepth (issue #775): a
		// commitment mined in the blocks between the two used to go
		// unreported until the depth branch ran its first scan, up to five
		// blocks for a depth-locked splice. Every check that finds the funding
		// in a block scans, against the candidate it saw, on the history it
		// already holds. Started synchronously here, with no await between
		// the verdict applied above and the ticket the scan takes, which is
		// what makes reusing that history sound. A mempool or absent answer
		// returned above, so a sighting a reorg took back scans nothing until
		// the transaction is mined again.
		this.watchFundingSpend(watched, generation, key, {
			outpoint: seen,
			history
		}).catch((err) => {
			this.emitError(err);
		});
	}

	/**
	 * Whether this candidate is known NOT to be a coinbase (issue #2045).
	 * Unknown answers false, so the depth waits rather than guesses.
	 *
	 * The channel's own record holds the transaction whenever we built or
	 * co-signed it (v1 funder, both sides of v2, splices), and those can never
	 * be coinbases. Only a v1 fundee has just a txid, so its answer comes from
	 * the backend. That fetch is not awaited here: the spend scan this check
	 * starts must follow its verdict with no await between them. Its answer
	 * starts a fresh check instead, and a failed fetch is retried by the next.
	 *
	 * A watch no channel answers to has no channel_ready to hold
	 * (handleFundingConfirmed ignores an unknown channel), so it asks nothing.
	 */
	private isKnownNonCoinbase(
		watched: IWatchedFunding,
		key: string,
		generation: number,
		txid: string
	): boolean {
		const known = watched.coinbase?.get(txid);
		if (known !== undefined) return !known;
		if (watched.coinbaseLookups?.has(txid)) return false;
		const local = this.localFundingTransaction(watched.channelId, txid);
		if (local === undefined) return true;
		if (local) {
			const coinbase = local.isCoinbase();
			(watched.coinbase ??= new Map()).set(txid, coinbase);
			return !coinbase;
		}
		const lookups = (watched.coinbaseLookups ??= new Set());
		lookups.add(txid);
		this.backend
			.getTransaction(txid)
			.then((raw) => {
				const tx = bitcoin.Transaction.fromBuffer(raw);
				if (tx.getId() !== txid) {
					throw new Error(`backend answered ${txid} with ${tx.getId()}`);
				}
				return tx.isCoinbase();
			})
			.then(
				(coinbase) => {
					lookups.delete(txid);
					if (
						!this.isCurrentGeneration(generation) ||
						this.watchedFundings.get(key) !== watched
					) {
						return;
					}
					(watched.coinbase ??= new Map()).set(txid, coinbase);
					// A coinbase needs no fresh check: the per-block sweep reaches
					// it again, and only depth can release it now.
					if (coinbase) return;
					this.checkFundingConfirmation(key, generation).catch((err) => {
						this.emitError(err);
					});
				},
				(err) => {
					lookups.delete(txid);
					if (!this.isCurrentGeneration(generation)) return;
					this.emitError(
						new Error(
							`Cannot tell whether funding ${txid} is a coinbase, so its confirmation waits: ${
								(err as Error).message
							}`
						)
					);
				}
			);
		return false;
	}

	/**
	 * The funding transaction with this txid from the watched channel's own
	 * record: null when the record does not hold it (a v1 fundee), undefined
	 * when no channel has this id.
	 */
	private localFundingTransaction(
		channelId: Buffer,
		txid: string
	): bitcoin.Transaction | null | undefined {
		let found = false;
		for (const channel of this.channelManager.listChannels()) {
			const state = channel.getFullState();
			const id = state.channelId ?? state.temporaryChannelId;
			if (!id?.equals(channelId)) continue;
			found = true;
			const held = [
				state.fundingTxHex,
				state.pendingFundingTxHex,
				state.v2InFlight?.fundingTxHex,
				...(state.v2PreviousAttempts ?? []).map((rec) => rec.fundingTxHex),
				state.spliceInFlight?.spliceTxHex
			];
			for (const hex of held) {
				if (!hex) continue;
				try {
					const tx = bitcoin.Transaction.fromHex(hex);
					if (tx.getId() === txid) return tx;
				} catch {
					// An unparseable copy says nothing; the backend can still answer.
				}
			}
		}
		return found ? null : undefined;
	}

	/**
	 * Two-phase discovery of a restored channel's funding, for a watch whose
	 * recorded attempts the chain does not know.
	 *
	 * Phase one collects PROVISIONAL candidates: confirmed transactions in the
	 * funding script's history that pay that script and share an input with
	 * every attempt the record knows. That lineage is what identifies the
	 * funding, because neither the script nor the value can. See
	 * discoverAttemptInputs. Nothing is bound on it: an attacker cannot forge
	 * the lineage, but a candidate that merely looks like a replacement is
	 * still not known to be the one this channel ended up with.
	 *
	 * Phase two waits for one of those outputs to be SPENT, and binds to that
	 * one. The output pays a 2-of-2 of this channel's funding pubkeys, so a
	 * spend of it exists only because both parties signed one. Lineage says
	 * the coins came from this negotiation; the spend says the negotiation
	 * finished on this outpoint. A candidate that is never spent stays
	 * provisional, which is the honest answer: the channel is not forgotten,
	 * and nothing has shown which output is the one that funded it.
	 *
	 * `complete` is false when any history entry could not be read. An
	 * incomplete scan must never be reported as absence: a backend that fails
	 * selectively would otherwise run BOLT 2's forget clock against a funding
	 * that is sitting on chain.
	 *
	 * Reports the candidate set rather than writing it to the watch (issue
	 * #624). Every transaction in the history is an await this scan can be
	 * overtaken in, and the caller is where the scan-order check lives, so the
	 * result is applied there or not at all. `superseded` is that same check,
	 * so a scan already answered for stops fetching instead of reading out a
	 * history nothing will use.
	 */
	private async discoverRestoredFunding(
		watched: IWatchedFunding,
		history: Array<{ txid: string; height: number }>,
		superseded: () => boolean
	): Promise<{
		bound: { txid: string; outputIndex: number } | null;
		complete: boolean;
		provisional:
			| Array<{ txid: string; outputIndex: number; height: number }>
			| undefined;
	}> {
		const lineage = watched.discoverAttemptInputs ?? [];
		if (lineage.length === 0) {
			return { bound: null, complete: true, provisional: undefined };
		}
		const scan = (watched.discoveryScan ??= new Map());
		let complete = true;
		for (const entry of history) {
			if (scan.has(entry.txid)) continue;
			let tx: import('bitcoinjs-lib').Transaction;
			try {
				const raw = await this.backend.getTransaction(entry.txid);
				if (superseded()) {
					return { bound: null, complete: false, provisional: undefined };
				}
				tx = bitcoin.Transaction.fromBuffer(raw);
			} catch {
				// Not cached as a verdict: the next check asks again, and until
				// it can be read this scan knows less than the whole history.
				complete = false;
				continue;
			}
			const out = tx.outs.findIndex((o) => o.script.equals(watched.script));
			scan.set(entry.txid, {
				out: out < 0 ? null : out,
				ins: tx.ins.map(
					(i) => `${Buffer.from(i.hash).reverse().toString('hex')}:${i.index}`
				)
			});
		}

		// Phase one: confirmed, pays the script, and descends from every
		// attempt the record knows. Ordered by depth so a bind has a stable
		// order to choose in.
		const provisional = history
			.filter((h) => {
				if (h.height <= 0) return false;
				const scanned = scan.get(h.txid);
				if (!scanned || scanned.out == null) return false;
				return lineage.every((attemptInputs) =>
					attemptInputs.some((outpoint) => scanned.ins.includes(outpoint))
				);
			})
			.map((h) => ({
				txid: h.txid,
				outputIndex: scan.get(h.txid)!.out!,
				height: h.height
			}))
			.sort((a, b) => a.height - b.height);
		const found = provisional.length ? provisional : undefined;
		if (provisional.length === 0) {
			return { bound: null, complete, provisional: found };
		}

		// Phase two: one of them spent, by anyone, at any depth.
		const spent = new Set<string>();
		for (const [, scanned] of scan) {
			for (const outpoint of scanned.ins) spent.add(outpoint);
		}
		for (const candidate of provisional) {
			if (!spent.has(`${candidate.txid}:${candidate.outputIndex}`)) continue;
			return {
				bound: { txid: candidate.txid, outputIndex: candidate.outputIndex },
				complete,
				provisional: found
			};
		}
		return { bound: null, complete, provisional: found };
	}

	/**
	 * Whether this watch is holding an unproven funding: something on chain
	 * descends from the recorded attempts and pays the funding script, but
	 * nothing has spent it, so the channel cannot be resolved and must not be
	 * forgotten either (issue #463).
	 */
	hasProvisionalFunding(channelId: Buffer): boolean {
		const watched = this.watchedFundings.get(channelId.toString('hex'));
		return !!watched?.provisional?.length;
	}

	/**
	 * Since when, in ms since the epoch, the server has no answer for the
	 * funding of an ordinary channel, from the third read in a row on. A busy
	 * server refuses one now and then.
	 */
	fundingUnreadSince(channelId: Buffer): number | undefined {
		const read = this.watchedFundings.get(channelId.toString('hex'))
			?.historyRead;
		return read && read.unread >= UNANSWERED_READS_REPORTED
			? read.since
			: undefined;
	}

	/**
	 * Presence of a watched funding as the chain last answered it, for the
	 * node's per-block review of the BOLT 2 forget clock (issue #463).
	 * 'unknown' until a check has actually succeeded, and until the absence
	 * debounce has run its course, so a restart never reads a fresh watch as
	 * evidence of anything.
	 */
	getFundingPresence(channelId: Buffer): 'present' | 'absent' | 'unknown' {
		const watched = this.watchedFundings.get(channelId.toString('hex'));
		if (!watched) return 'unknown';
		if (watched.confirmed || watched.missingChecks === 0) return 'present';
		// Something on chain pays this channel's funding script for its
		// funding value. Unproven, but not absent: the BOLT 2 forget clock
		// must not run against it (issue #463).
		if (watched.provisional?.length) return 'present';
		if (watched.missingReported) return 'absent';
		return 'unknown';
	}

	private async watchFundingSpend(
		watched: IWatchedFunding,
		generation: number = this.lifecycleGeneration,
		// Registry key of this watch. Required: every watch this class arms is
		// held in watchedFundings, the pre-splice legs included since issue
		// #479, and the map-identity guard the key enables is what retires a
		// scan whose watch was replaced or whose channel is gone.
		key: string,
		// From a confirmation scan: the outpoint it saw and the history it
		// holds (issue #775). Absent for the legs, which scan for themselves.
		input?: IFundingSpendScanInput
	): Promise<void> {
		if (!this.isCurrentGeneration(generation)) return;
		// No subscription of its own. Every watch reaching this method already
		// holds one whose callback dispatches by phase
		// (onFundingScriptHashChange): the channel watches from
		// watchFundingOutput, which reaches here from the first sighting of
		// the funding in a block (issue #775), the pre-splice legs from
		// watchFundingSpendDuringSplice. The backend delivers a notification
		// to EVERY callback registered for a script hash (issue #478), so a
		// second subscription here made each notification start two identical
		// spend scans, arbitrated only after both history requests had begun.

		// Immediately check if the output was already spent (e.g., after restart
		// where the force-close tx was confirmed while we were offline).
		//
		// Guarded for the same reason the subscribe above is, and the same
		// reason watchFundingOutput guards its own immediate check: ARMING must
		// not fail because the first look failed. An Electrum error here used
		// to propagate out of watchFundingSpendDuringSplice and abort the
		// caller's entire restore loop, taking every later channel's watch, the
		// pending-broadcast retries and the reconnect monitor with it. The scan
		// itself keeps throwing for its other launch sites, which catch.
		try {
			await this.checkFundingSpent(watched, generation, key, input);
		} catch (err) {
			this.emitError(err as Error);
		}
	}

	private async checkFundingSpent(
		watched: IWatchedFunding,
		// The lifecycle generation the CALLER started in, not a fresh read: a
		// stop() during this scan's awaits must retire it, and capturing here
		// would pick up the post-stop value and pass every guard.
		generation: number = this.lifecycleGeneration,
		// Registry key of this watch. Required: a pre-splice leg is held in
		// watchedFundings under its own per-outpoint key since issue #479, so
		// there is no longer a watch this cannot be compared against.
		key: string,
		input?: IFundingSpendScanInput
	): Promise<void> {
		if (!this.isCurrentGeneration(generation)) return;
		// Whatever this scan concludes is only safe to apply while it is still
		// answering for the current watch and no FRESHER scan of this channel
		// has concluded anything since it started. A splice replaces the
		// channel's watch with one on the new outpoint, and a scan still
		// running against the old one would report the splice tx itself as the
		// close; a scan that started earlier and finished later would demote a
		// confirmation back to the mempool height it happened to fetch (issue
		// #468).
		//
		// The ticket is taken here, before the first await, because it records
		// when this scan's evidence was gathered.
		const idHex = watched.channelId.toString('hex');
		// The outpoint this scan is evidence about: the one the confirmation
		// scan saw in a block, when it started this scan below minimumDepth
		// (the watch may still name another RBF attempt there), else the
		// watch's own (issue #775).
		const outpoint = input?.outpoint ?? {
			txid: watched.txid,
			outputIndex: watched.outputIndex
		};
		const outKey = `${outpoint.txid}:${outpoint.outputIndex}`;
		const ticket = this.beginSpendScan(idHex);
		// The tip this scan's reads begin at, with its ticket: a final
		// watch's report carries whether it is still the tip (#2151 Step 6c2,
		// v1.2 item 1).
		const scanObservation = this.tipObservation;
		const superseded = (): boolean =>
			!this.isCurrentGeneration(generation) ||
			this.watchedFundings.get(key) !== watched ||
			this.spendScanOvertaken(idHex, ticket) ||
			this.outpointScanOvertaken(idHex, outKey, ticket);

		const given = input?.history;
		const history =
			typeof given === 'function'
				? await given()
				: given ?? (await this.fundingHistory(watched));
		if (superseded()) return;
		const read =
			watched.finalRead?.observation === scanObservation
				? watched.finalRead
				: undefined;
		if (read && !input)
			read.known = history.some(({ txid }) => txid === outpoint.txid);
		const spentBy = ({
			txid,
			height
		}: {
			txid: string;
			height: number;
		}): void => {
			if (read) read.spentBy = { txid, height: Math.max(0, height) };
		};

		// Look for the transaction that spends our funding output. The script's
		// history can contain MULTIPLE non-spending entries sharing the same
		// script — splices reuse the 2-of-2 funding script, so every funding
		// generation (and the splice txs between them) appears here. Checking
		// only the first non-self entry therefore missed real closes; every
		// candidate must be examined. Include both confirmed (height > 0) and
		// mempool (height <= 0) spends.
		//
		// A pre-splice leg retires on its own evidence, so the one entry it
		// skips by name is remembered rather than merely skipped (issue #479).
		let ignoredSpend: { txid: string; height: number } | null = null;
		// An expected spender is a property of the OUTPOINT, not of one watch.
		// Between our splice tx_signatures leaving and the broadcast, the
		// channel's own funding watch is still on the old outpoint and carries
		// no ignore of its own, so a peer that assembles and publishes the
		// splice while withholding its signatures would be reported by that
		// watch as a spend of the funding - and classification has no branch
		// for "this is a splice", so the channel gets marked closed on chain
		// while it is very much alive. The leg vouches for the splice on behalf
		// of every watch of the same outpoint.
		let expectedSpender = this.expectedSpenderFor(watched);
		// #2187 Step 6d (3.1 with v1.1 NIT-4): a spend of a final funding
		// outpoint 6 deep, read at the tip this scan began at, ends the
		// anchor groups of its commitments, once a spender a process: the
		// expected spender, a successor, and a close whose claims hold no
		// anchor claim of this node's (one that does ends them itself). A
		// throw is reported once and tried again at the next block. True
		// when the scan is superseded. `anchored` is a close whose groups end
		// with this node's claim: only an agreed asset close ends here (#2283).
		const endAnchorGroups = async (
			entry: {
				txid: string;
				height: number;
			},
			anchored = false
		): Promise<boolean> => {
			const anchors =
				outKey + ':' + entry.txid + (anchored ? ':close' : ':anchors');
			const end = anchored ? 'endAssetClose' : 'endAssetAnchorGroups';
			if (superseded()) return true;
			if (
				watched.finalFundingValueSat === undefined ||
				!this.channelManager[end] ||
				entry.height <= 0 ||
				this.currentBlockHeight - entry.height < ASSET_FAIL_BACK_DEPTH ||
				scanObservation !== this.tipObservation ||
				this.observedFinalTimeouts.has(anchors)
			)
				return false;
			// Another spender's marks go: a reorganisation can bring it back.
			for (const mark of this.observedFinalTimeouts)
				if (
					mark.startsWith(outKey + ':') &&
					!mark.startsWith(outKey + ':' + entry.txid + ':')
				)
					this.observedFinalTimeouts.delete(mark);
			// Before the answer: the wallet host can need longer than the time
			// between two scans, and is not asked again meanwhile (#2452).
			this.observedFinalTimeouts.add(anchors);
			try {
				await this.channelManager[end]!(
					idHex,
					outKey,
					(): Promise<Buffer> =>
						this.getHistoryTransaction(entry.txid, entry.height)
				);
			} catch (err) {
				if (!this.isCurrentGeneration(generation)) return true;
				this.observedFinalTimeouts.delete(anchors);
				if (!this.anchorEndFaults.has(anchors)) {
					this.anchorEndFaults.add(anchors);
					this.emitError(err instanceof Error ? err : new Error(String(err)));
				}
			}
			return superseded();
		};

		for (const entry of history) {
			if (entry.txid === outpoint.txid) continue;
			// A legitimate splice spends the pre-splice funding output; only a
			// DIFFERENT spender (a revoked/force-close commitment) is a breach.
			if (expectedSpender !== undefined && entry.txid === expectedSpender) {
				// Only the leg itself retires on this evidence, so only the leg
				// remembers it: see the retirement branch below.
				if (entry.height > 0 && entry.txid === watched.ignoreSpendTxid) {
					ignoredSpend = { txid: entry.txid, height: entry.height };
				}
				spentBy(entry);
				// #2187 Step 6d (diff review NOTE-5): a final watch only, so a
				// plain or overlay scan takes no new await here.
				if (
					watched.finalFundingValueSat !== undefined &&
					(await endAnchorGroups(entry))
				)
					return;
				continue;
			}

			const rawTx = await this.getHistoryTransaction(entry.txid, entry.height);
			if (superseded()) return;
			const spendingTx = bitcoin.Transaction.fromBuffer(rawTx);

			// Bind the reported depth to the transaction before final wallet decisions.
			if (
				watched.finalFundingValueSat !== undefined &&
				spendingTx.getId() !== entry.txid
			)
				throw new Error(
					'Final funding history transaction does not match its txid'
				);
			// Verify this tx actually spends our funding output
			const spendsOurs = spendingTx.ins.some((txIn) => {
				const inputTxid = Buffer.from(txIn.hash).reverse().toString('hex');
				return (
					inputTxid === outpoint.txid && txIn.index === outpoint.outputIndex
				);
			});
			if (!spendsOurs) continue;
			if (
				watched.finalFundingValueSat !== undefined &&
				(this.channelManager.isAssetSpliceSuccessor?.(
					idHex,
					entry.txid,
					outKey
				) ||
					this.conversionSuccessor(
						idHex,
						spendingTx,
						entry.height > 0 ? entry.height : 0
					) ||
					// Asked only when neither is the successor, so a giver's
					// conversion-funded is still written (#2151 Step 5b, v1.1
					// item 4).
					this.lineageSuccessor(idHex, outpoint, entry.txid))
			) {
				// A known splice spends this outpoint without settling the channel.
				// A sibling funding watch can still be recovering its closing payout.
				expectedSpender = entry.txid;
				spentBy(entry);
				// #2187 Step 6d (3.1): a successor ends the outpoint's groups.
				if (await endAnchorGroups(entry)) return;
				continue;
			}

			// Use 0 for mempool txs (Electrum returns height <= 0 for unconfirmed)
			const height = entry.height > 0 ? entry.height : 0;
			spentBy(entry);
			this.recordSpendVerdict(idHex, ticket);
			this.recordScanCompleted(idHex, outKey, ticket);
			// A final watch's scan always reads its own history, so whether
			// its reads began at this tip is known here: the manager ends a
			// released conversion at its parent's close only on a current
			// report (#2151 Step 6c2, v1.2 item 1). The mark lives for this
			// synchronous call only.
			const finalWatch = watched.finalFundingValueSat !== undefined;
			if (finalWatch)
				markReportCurrent(
					this.channelManager,
					scanObservation === this.tipObservation
				);
			try {
				this.channelManager.handleFundingSpent(
					watched.channelId,
					spendingTx,
					height,
					this.destinationScript,
					this.getSweepFeeRatePerVbyte?.() ?? 10,
					undefined,
					undefined,
					undefined,
					// WHICH outpoint this spends is what the monitor records as its
					// own durable ownership of the channel's spend verdict, and the
					// only thing that lets a retraction be scoped correctly after a
					// restart (issue #479). Last in the list because the arguments
					// before it are a published API this must not renumber.
					{ txid: outpoint.txid, outputIndex: outpoint.outputIndex }
				);
			} finally {
				if (finalWatch) clearReportMark(this.channelManager);
			}
			this.emit('funding:spent', watched.channelId, spendingTx);
			let anchored = false;
			try {
				if (
					watched.finalFundingValueSat !== undefined &&
					this.finalOutputClaims
				) {
					anchored = await this.claimFinalOutputs(
						watched.channelId,
						spendingTx,
						height,
						superseded,
						watched.finalFundingValueSat
					);
				}
			} finally {
				// #2187 Step 6d (3.1): a close with no anchor claim of this
				// node's (no output of its own, or a builder that throws) ends
				// the outpoint's groups here, after the claims. A final watch
				// only (diff review NOTE-5).
				if (watched.finalFundingValueSat !== undefined)
					await endAnchorGroups(entry, anchored);
			}
			return;
		}

		// No breach on a pre-splice leg, and the splice tx it exists to ignore
		// is buried: the old outpoint is spent for good, so the leg retires
		// itself (issue #479). Depth is the right signal and splice_locked is
		// not: on a zero-conf channel splice_locked leaves in the same action
		// batch as the broadcast, so retiring on it would drop the watch inside
		// the very window a mempool-eviction breach lives in. A reorg that
		// un-confirms the splice tx simply leaves the leg armed.
		if (
			// The leg's own evidence about its own expected spender. The
			// channel's own watch may share the skip above, but it must not
			// retire a leg it does not own.
			watched.ignoreSpendTxid !== undefined &&
			ignoredSpend !== null &&
			this.currentBlockHeight > 0 &&
			// The monitor's own boundary, `blockHeight - confirmationHeight >=
			// IRREVOCABLE_DEPTH` (chain-monitor.ts, OUTPUT_RESOLVED). A `+ 1`
			// depth here would retire a block EARLY, which for a breach watch
			// means going blind for the last block before the spend is
			// irrevocable.
			this.currentBlockHeight - ignoredSpend.height >= IRREVOCABLE_DEPTH
		) {
			// Confirm it really spent THIS outpoint before acting on it. The
			// funding script is shared by every splice generation, so a txid
			// sitting in that history proves it is on chain and nothing more,
			// and reading the wrong one as final would retire a breach watch
			// early. The fetch is gated on the depth test, so it happens once,
			// at retirement, and not on every sweep.
			const rawIgnored = await this.getHistoryTransaction(
				ignoredSpend.txid,
				ignoredSpend.height
			);
			if (superseded()) return;
			const ignoredTx = bitcoin.Transaction.fromBuffer(rawIgnored);
			const spendsOurs = ignoredTx.ins.some((txIn) => {
				const inputTxid = Buffer.from(txIn.hash).reverse().toString('hex');
				return (
					inputTxid === outpoint.txid && txIn.index === outpoint.outputIndex
				);
			});
			if (spendsOurs && this.watchedFundings.get(key) === watched) {
				this.recordScanCompleted(idHex, outKey, ticket);
				this.watchedFundings.delete(key);
				// The node keeps a durable record of this outpoint so a restart
				// can re-arm the watch; retiring the watch retires that too
				// (issue #479).
				this.emit(
					'funding:presplice-retired',
					watched.channelId,
					watched.txid,
					watched.outputIndex
				);
				return;
			}
		}

		// History fetched successfully and NO spender of THIS outpoint found. If
		// the channel's monitor has a confirmed spend recorded, that spend was
		// reorged out without even re-entering the mempool, and its
		// irrevocable-depth clock must stop counting against the vanished
		// height (issue 352). No-op for a channel with no recorded spend.
		//
		// WHICH watch may say that is no longer decided here (issue #479). A
		// channel has more than one watch once a splice leaves a pre-splice leg
		// behind, and this watcher used to answer it from a flag it kept in
		// memory: after a restart nothing owned the verdict, a re-armed leg
		// could not retract a breach it had itself reported, and the finality
		// clock ran on against a height no longer in the chain.
		//
		// So the scan reports the outpoint it is evidence about, plus the one
		// spender it deliberately ignores, and the MONITOR decides. Its record
		// carries the outpoint it belongs to and is persisted, so ownership
		// survives the process. A sibling's silence and a leg's silence then
		// fall out of the same question instead of needing rules of their own.
		//
		// A list without the funding itself is no such evidence while the server
		// has a spend of it by its txid.
		if (!input && this.closeSearch.foundFor(watched)) return;
		const retracted =
			this.channelManager.handleFundingSpendAbsent?.(
				watched.channelId,
				{
					txid: outpoint.txid,
					outputIndex: outpoint.outputIndex,
					// The channel-scoped answer, not this watch's own field: during
					// the splice window the channel's own watch shares the leg's
					// expected spender, and without it here that watch would offer
					// to retract a monitor record of the splice transaction itself
					// - a demotion nothing could ever undo.
					expectedSpendTxid: expectedSpender
				},
				// Prices the CPFP the manager re-arms when this retraction demotes
				// our own confirmed commitment (issue #578).
				this.getSweepFeeRatePerVbyte?.() ?? 10
			) ?? false;
		// Completion advances the outpoint's freshness whether or not the
		// monitor had anything to retract: this scan's history IS the newest
		// evidence about the outpoint, and an older scan still stalled in an
		// await must retire against it rather than resume and report a spend
		// this history no longer contains.
		this.recordScanCompleted(idHex, outKey, ticket);
		if (retracted) this.recordSpendVerdict(idHex, ticket);
	}

	/**
	 * The transaction some watch of this channel expects to spend `watched`'s
	 * outpoint, and which is therefore not a breach (issue #479).
	 *
	 * Read across the channel's watches rather than off the one scanning,
	 * because during a splice two of them cover the same outpoint: the leg,
	 * which knows the splice transaction by name, and the channel's own
	 * funding watch, which does not and would otherwise report that
	 * transaction as the close. Self-correcting: once WATCH_FUNDING moves the
	 * channel's watch to the new outpoint the two no longer match, and it is
	 * restart-safe because the leg is re-armed from disk.
	 */
	private expectedSpenderFor(watched: IWatchedFunding): string | undefined {
		const idHex = watched.channelId.toString('hex');
		for (const other of this.watchedFundings.values()) {
			if (other.ignoreSpendTxid === undefined) continue;
			if (other.channelId.toString('hex') !== idHex) continue;
			if (other.txid !== watched.txid) continue;
			if (other.outputIndex !== watched.outputIndex) continue;
			// At most one: legs are keyed per outpoint, and the channel's own
			// funding watch never carries an ignore of its own.
			return other.ignoreSpendTxid;
		}
		return undefined;
	}

	/**
	 * A ticket for a spend scan starting now. Taken BEFORE the scan's first
	 * await, so it records when the scan's evidence was gathered.
	 */
	private beginSpendScan(idHex: string): number {
		const state = this.channelSpendScans.get(idHex) ?? {
			nextTicket: 0,
			appliedTicket: 0,
			completedByOutpoint: new Map<string, number>()
		};
		this.channelSpendScans.set(idHex, state);
		return ++state.nextTicket;
	}

	/**
	 * Whether a scan that STARTED LATER than this one has already applied a
	 * verdict for the channel.
	 *
	 * Start order, not completion order. The later scan holds the fresher
	 * history whichever of the two happens to finish first, so arbitrating on
	 * completion gets one of the two interleavings wrong: it discards a
	 * canonical scan that began after an older one and merely finished behind
	 * it.
	 */
	private spendScanOvertaken(idHex: string, ticket: number): boolean {
		return (this.channelSpendScans.get(idHex)?.appliedTicket ?? 0) > ticket;
	}

	/**
	 * Whether a scan of the SAME outpoint that started later than this one has
	 * already run to completion. Completion, not application: a successful
	 * no-spend scan applies no verdict when the monitor is still WATCHING, so
	 * the channel-wide appliedTicket never moved, and an older scan stalled in
	 * getTransaction could resume afterwards and report a spend the newer
	 * history had already dropped. Scoped per outpoint because a completed
	 * scan is evidence about its own outpoint only; verdicts the monitor
	 * actually applied keep arbitrating channel-wide via appliedTicket.
	 */
	private outpointScanOvertaken(
		idHex: string,
		outKey: string,
		ticket: number
	): boolean {
		return (
			(this.channelSpendScans.get(idHex)?.completedByOutpoint.get(outKey) ??
				0) > ticket
		);
	}

	/** Record that this scan of this outpoint ran to completion. */
	private recordScanCompleted(
		idHex: string,
		outKey: string,
		ticket: number
	): void {
		const state = this.channelSpendScans.get(idHex);
		if (!state) return;
		const prev = state.completedByOutpoint.get(outKey) ?? 0;
		if (ticket > prev) state.completedByOutpoint.set(outKey, ticket);
	}

	/**
	 * The manager's conversion successor test (#2151 Step 4c1, 7.3), wrapped:
	 * a throw counts as false, and the manager's handleFundingSpent guards
	 * the same candidate again.
	 */
	private conversionSuccessor(
		idHex: string,
		spendingTx: bitcoin.Transaction,
		height: number
	): boolean {
		try {
			return !!this.channelManager.observeConversionSpend?.(
				idHex,
				spendingTx,
				height
			);
		} catch {
			return false;
		}
	}

	/**
	 * The manager's lineage test (#2151 Step 5b, section 1), wrapped: a throw
	 * counts as false, and the manager's handleFundingSpent asks it again.
	 */
	private lineageSuccessor(
		idHex: string,
		spent: { txid: string; outputIndex: number },
		spendingTxid: string
	): boolean {
		try {
			return !!this.channelManager.fundingLineageSpend?.(
				idHex,
				{ txid: spent.txid, outputIndex: spent.outputIndex },
				spendingTxid
			);
		} catch {
			return false;
		}
	}

	/**
	 * Record that this scan reached the monitor, so scans that started before
	 * it retire instead of overwriting what it saw.
	 *
	 * Freshness is about WHEN THE EVIDENCE WAS GATHERED, not about whether the
	 * monitor's state changed as a result. A scan that re-observes the spend
	 * already recorded has confirmed it at ITS OWN, later moment, so an older
	 * scan still holding a history from before that must not be allowed to
	 * contradict it afterwards with an absence or a different spender. Skipping
	 * the advance because the monitor deduplicated the report left exactly that
	 * hole.
	 *
	 * This does NOT starve a sibling. The only verdict a pre-splice leg
	 * repeats is a breach on the superseded outpoint, which means the splice
	 * was evicted, which means the outpoint it would have created does not
	 * exist and the channel's own watch has nothing to report; and while both
	 * watches still cover the SAME outpoint they agree. A verdict the monitor
	 * refuses (an absence about an outpoint its record does not name) never
	 * reaches here at all.
	 */
	private recordSpendVerdict(idHex: string, ticket: number): void {
		const state = this.channelSpendScans.get(idHex);
		if (!state) return;
		state.appliedTicket = Math.max(state.appliedTicket, ticket);
	}

	/**
	 * The transaction behind a script history entry, from memory when a
	 * confirmed entry has already been read (issue #1678). Only a confirmed
	 * read is kept, and only once the bytes hash to the txid asked for: a
	 * server that answered with the wrong transaction must not have that
	 * answer replayed to every later scan. A hit is served whatever the
	 * entry's height now, since the txid fixes everything a scan reads.
	 */
	private async getHistoryTransaction(
		txid: string,
		height: number
	): Promise<Buffer> {
		const cached = this.confirmedTxs.get(txid);
		if (cached) {
			this.confirmedTxs.delete(txid);
			this.confirmedTxs.set(txid, cached);
			// A copy: a parsed transaction's inputs are views into its buffer,
			// and the parsed transaction goes on to the ChannelManager.
			return Buffer.from(cached);
		}
		const raw = await this.backend.getTransaction(txid);
		if (height > 0 && this.hashesTo(raw, txid)) {
			this.cacheConfirmedTransaction(txid, raw);
		}
		return raw;
	}

	private hashesTo(raw: Buffer, txid: string): boolean {
		try {
			return bitcoin.Transaction.fromBuffer(raw).getId() === txid;
		} catch {
			return false;
		}
	}

	private cacheConfirmedTransaction(txid: string, raw: Buffer): void {
		if (raw.length > this.confirmedTxCacheBytes) return;
		const previous = this.confirmedTxs.get(txid);
		if (previous) {
			this.confirmedTxs.delete(txid);
			this.confirmedTxBytes -= previous.length;
		}
		// Not Buffer.from: a small copy is a slice of the shared allocation
		// pool, and keeping it would pin the whole pool slab.
		const copy = Buffer.alloc(raw.length);
		raw.copy(copy);
		this.confirmedTxs.set(txid, copy);
		this.confirmedTxBytes += copy.length;
		for (const [oldest, bytes] of this.confirmedTxs) {
			if (this.confirmedTxBytes <= this.confirmedTxCacheBytes) break;
			this.confirmedTxs.delete(oldest);
			this.confirmedTxBytes -= bytes.length;
		}
	}

	private findChannelByFunding(
		txidHex: string,
		outputIndex: number
	): Channel | undefined {
		for (const channel of this.channelManager.listChannels()) {
			const state = channel.getFullState();
			// Match the current funding outpoint.
			if (state.fundingTxid) {
				const chanTxidHex = Buffer.from(state.fundingTxid)
					.reverse()
					.toString('hex');
				if (
					chanTxidHex === txidHex &&
					state.fundingOutputIndex === outputIndex
				) {
					return channel;
				}
			}
			// Match a pending splice outpoint (during AWAITING_SPLICE_LOCKED, before
			// completeSplice swaps it into fundingTxid).
			if (state.spliceFundingTxid) {
				const spliceTxidHex = Buffer.from(state.spliceFundingTxid)
					.reverse()
					.toString('hex');
				if (
					spliceTxidHex === txidHex &&
					state.spliceFundingOutputIndex === outputIndex
				) {
					return channel;
				}
			}
			// Match a superseded RBF attempt's outpoint (post-signatures RBF:
			// any candidate may still confirm).
			for (const rec of state.v2PreviousAttempts ?? []) {
				const recTxidHex = Buffer.from(rec.fundingTxid)
					.reverse()
					.toString('hex');
				if (recTxidHex === txidHex && rec.fundingOutputIndex === outputIndex) {
					return channel;
				}
			}
		}
		return undefined;
	}

	private async checkOutputSpend(
		key: string,
		generation: number = this.lifecycleGeneration,
		invalidateInFlight = false
	): Promise<void> {
		if (!this.isCurrentGeneration(generation)) return;
		const watched = this.watchedOutputs.get(key);
		if (!watched) return;
		if (watched.scanInFlight) {
			watched.rescanRequested = true;
			if (invalidateInFlight) watched.activeScanInvalidated = true;
			return;
		}

		watched.scanInFlight = true;
		let scanEnded: () => void = (): void => undefined;
		watched.scanSettled = new Promise<void>((resolve): void => {
			scanEnded = resolve;
		});
		let retryAfterFailure = false;
		try {
			do {
				watched.rescanRequested = false;
				watched.activeScanInvalidated = false;
				await this.runOutputSpendScan(key, watched, generation);
			} while (
				this.isCurrentGeneration(generation) &&
				this.watchedOutputs.get(key) === watched &&
				watched.rescanRequested
			);
		} catch (err) {
			retryAfterFailure =
				this.isCurrentGeneration(generation) &&
				this.watchedOutputs.get(key) === watched &&
				watched.rescanRequested;
			throw err;
		} finally {
			watched.scanInFlight = false;
			delete watched.activeScanSequence;
			scanEnded();
			if (retryAfterFailure) {
				this.checkOutputSpend(key, generation).catch((err) => {
					this.emitError(err);
				});
			}
		}
	}

	/** The history of a watched output's script. */
	private async outputHistory(
		watched: IWatchedOutput
	): Promise<Array<{ txid: string; height: number }>> {
		try {
			const history = await this.backend.getScriptHashHistory(
				watched.scriptHash
			);
			watched.unread = false;
			return history;
		} catch (error) {
			this.outputUnread(watched);
			throw error;
		}
	}

	private outputUnread(watched: IWatchedOutput): void {
		watched.unread = true;
		for (const failed of [...this.failedBroadcasts])
			this.splitRefusedPenalty(failed);
	}

	private async runOutputSpendScan(
		key: string,
		watched: IWatchedOutput,
		generation: number
	): Promise<void> {
		// Both values date this scan's evidence. A header arriving during the
		// fetch cannot add depth to history that predates it.
		let sequence = ++this.outputScanSequence;
		watched.activeScanSequence = sequence;
		let tipAtScan = this.currentBlockHeight;
		const superseded = (): boolean =>
			!this.isCurrentGeneration(generation) ||
			this.watchedOutputs.get(key) !== watched ||
			watched.activeScanInvalidated;

		let history = await this.outputHistory(watched);
		if (superseded()) return;

		for (;;) {
			// Find the confirmed spend of our output. The script's history may
			// contain unrelated entries when an address is reused.
			let spend: {
				tx: bitcoin.Transaction;
				txid: string;
				height: number;
			} | null = null;
			for (const entry of history) {
				if (entry.txid === watched.txid || entry.height <= 0) continue;

				const rawTx = await this.getHistoryTransaction(
					entry.txid,
					entry.height
				);
				if (superseded()) return;
				const spendingTx = bitcoin.Transaction.fromBuffer(rawTx);

				const spendsOurs = spendingTx.ins.some((input) => {
					const inputTxid = Buffer.from(input.hash).reverse().toString('hex');
					return (
						inputTxid === watched.txid && input.index === watched.outputIndex
					);
				});
				if (!spendsOurs) continue;

				spend = { tx: spendingTx, txid: entry.txid, height: entry.height };
				break;
			}

			// Re-fetch before publishing whenever the history this verdict rests on
			// may already have moved: a recheck arrived mid-scan, or a fresher scan
			// of the same batched spend is around. Re-checking rather than standing
			// aside is the whole point. A scan that stays silent leaves its own
			// outpoint unreported, and the sibling that spoke over it covers the
			// rest of the batch only once the monitor has already recorded this
			// spending transaction against them (issue #621).
			if (
				watched.rescanRequested ||
				this.outputVerdictContested(watched, spend, sequence)
			) {
				sequence = ++this.outputScanSequence;
				watched.activeScanSequence = sequence;
				tipAtScan = this.currentBlockHeight;
				const validatedHistory = await this.outputHistory(watched);
				if (superseded()) return;
				watched.rescanRequested = false;
				const unchanged =
					history.length === validatedHistory.length &&
					history.every(
						(entry, index) =>
							entry.txid === validatedHistory[index].txid &&
							entry.height === validatedHistory[index].height
					);
				if (!unchanged) {
					history = validatedHistory;
					continue;
				}
			}

			if (spend) {
				this.recordOutputSpendVerdict(spend.txid, spend.height, sequence);
				// Idempotent: the subscription re-fires on any scripthash change, so skip
				// re-reporting a spend we already recorded. Two cases are NOT idempotent
				// re-fires and must reach the monitor (issue #576): a spend seeded from
				// persisted state, which nothing has verified against the chain this
				// session and whose finality clock is parked until this report, and a
				// recorded spend that has since been re-mined at a DIFFERENT height,
				// whose depth must be recounted from where it actually sits.
				if (
					watched.spendTxid !== spend.txid ||
					watched.spendUnverified === true ||
					watched.spendHeight !== spend.height
				) {
					watched.spendTxid = spend.txid;
					watched.spendHeight = spend.height;
					delete watched.spendUnverified;
					this.channelManager.handleOutputSpent(
						watched.txid,
						watched.outputIndex,
						spend.tx,
						spend.height
					);
					this.emit('output:spent', watched.txid, watched.outputIndex);
				}
				// Retain the watch until the spend is buried deep enough to be final, so a
				// reorg before then re-fires this check and is caught by the branch below.
				// The boundary is the monitor's own, `blockHeight - confirmationHeight >=
				// IRREVOCABLE_DEPTH` (chain-monitor.ts, OUTPUT_RESOLVED): retiring on a
				// `+ 1` depth drops the watch a block early, and a reorg in that gap has
				// nothing left to report the eviction (issue #625).
				//
				// Retirement is measured against the tip this scan's own history was
				// fetched against, never the current one: a header arriving mid-scan is
				// depth the history cannot vouch for, and a watch retired on it is gone
				// for good. The history behind it was re-checked above if anything
				// suggested it had moved.
				if (tipAtScan > 0 && tipAtScan - spend.height >= IRREVOCABLE_DEPTH) {
					this.watchedOutputs.delete(key);
					this.pruneOutputSpendVerdicts(spend.txid);
				}
				return;
			}

			// No spend in the current history. A prior spend was evicted, so the
			// monitor must rebroadcast any penalty or HTLC claim.
			if (watched.spendTxid !== undefined) {
				this.recordOutputSpendVerdict(watched.spendTxid, undefined, sequence);
				watched.spendTxid = undefined;
				watched.spendHeight = undefined;
				delete watched.spendUnverified;
				this.channelManager.handleOutputUnspent(
					watched.txid,
					watched.outputIndex
				);
				this.emit('output:unspent', watched.txid, watched.outputIndex);
			}
			return;
		}
	}

	/**
	 * Would this verdict move a spending transaction a fresher scan has a say in?
	 *
	 * A fresher scan is one that recorded a different height for the same
	 * transaction, or one still in flight over another outpoint the transaction
	 * spends. Pending counts: it fetched its history later, so it is the fresher
	 * of the two whether or not it has come back yet. Only a verdict that would
	 * MOVE the transaction asks the question, so the ordinary sweep, where
	 * every member of a batch re-confirms the height already recorded, costs
	 * nothing extra.
	 *
	 * The answer is a reason to re-fetch, never a reason to stay quiet, so it can
	 * afford to be asked across parent transactions as well as within one: the
	 * spend that batches them is a single transaction at a single height, but the
	 * monitor's report of it is per outpoint and reaches only one parent's
	 * outputs.
	 */
	private outputVerdictContested(
		watched: IWatchedOutput,
		spend: { tx: bitcoin.Transaction; txid: string; height: number } | null,
		sequence: number
	): boolean {
		// An absence answers for the spend it retracts; with none recorded there
		// is no transaction in question, and nothing is reported either.
		const spendTxid = spend?.txid ?? watched.spendTxid;
		if (spendTxid === undefined) return false;
		const height = spend?.height;

		const recorded = this.outputSpendVerdicts.get(spendTxid);
		if (recorded !== undefined && recorded.height === height) return false;
		if (recorded !== undefined && recorded.sequence > sequence) return true;

		for (const sibling of this.watchedOutputs.values()) {
			if (sibling === watched) continue;
			if ((sibling.activeScanSequence ?? 0) <= sequence) continue;
			const shared = spend
				? spend.tx.ins.some(
						(input) =>
							input.index === sibling.outputIndex &&
							Buffer.from(input.hash).reverse().toString('hex') === sibling.txid
				  )
				: sibling.spendTxid === spendTxid;
			if (shared) return true;
		}
		return false;
	}

	/** Record the freshest verdict a spending transaction has been given. */
	private recordOutputSpendVerdict(
		spendTxid: string,
		height: number | undefined,
		sequence: number
	): void {
		const recorded = this.outputSpendVerdicts.get(spendTxid);
		if (recorded !== undefined && recorded.sequence > sequence) return;
		this.outputSpendVerdicts.set(spendTxid, { height, sequence });
	}

	/**
	 * Drop a retired spend's verdict once no watch still answers for it. A scan
	 * in flight anywhere holds it back: that scan may come back holding this
	 * transaction at a height a reorg has since moved, and the record is the only
	 * thing left that can tell it so once the members that saw the move retire.
	 */
	private pruneOutputSpendVerdicts(spendTxid: string): void {
		for (const watched of this.watchedOutputs.values()) {
			if (watched.spendTxid === spendTxid || watched.scanInFlight) return;
		}
		this.outputSpendVerdicts.delete(spendTxid);
	}
}
