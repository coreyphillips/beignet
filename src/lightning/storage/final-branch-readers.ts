/**
 * The internal readers that claim a commitment by the branch it spends
 * (#2151 step 2b). They are private members of SqliteStorage, kept out of
 * the API snapshot. Each store attaches them when it is built, so the claim
 * builders in src/lightning/chain reach them without a public member, and a
 * storage double without them takes today's path. The asset conversion
 * transport reads a conversion's parent the same way (#2151 step 3a), and
 * writes and reads its attempt records (#2151 Step 4a).
 */
import type { Transaction } from 'bitcoinjs-lib';
import type { IConversionStatus } from '../channel/asset-opening-provider';
import type { IFinalCommitmentType } from '../channel/final-opening-commitment';
import type {
	IConversionBumped,
	IConversionCancelled,
	IFinalConversionExits,
	IFinalConversionFunding
} from './final-conversion-exits';
import type {
	IConversionAttemptFields,
	IOpenConversionAttempt,
	ISweptConversionAttempt
} from './final-conversion-attempt';
import type { IFinalChannelTypeRecord } from './final-channel-type';
import type { IFinalOpeningCandidate } from './final-opening-candidate';
import type { IFinalFundingReference } from '../channel/final-splice-candidate';
import type { IFinalPeerSecret } from './final-peer-secrets';
import type { SqliteStorage } from './sqlite-storage';

/** One funding output a channel has had, with the type and era whose rules claim a commitment on it. */
export interface IFinalChannelFunding {
	txid: string;
	outputIndex: number;
	type: 'plain' | 'asset';
	/** The era of the opening (0) or of record k (k); a conversion candidate has its digest instead. */
	era?: number;
	source: 'opening' | 'record' | 'plain-splice' | 'asset-splice' | 'conversion';
	parent?: { txid: string; outputIndex: number };
	digest?: string;
}

/** The live parent of an asset conversion, once every precondition holds. */
export interface IAssetConversionParent {
	type: 'plain' | 'asset';
	channelType: string;
	funding: IFinalFundingReference;
	/** The live funding txid, in display order. */
	txid: string;
	outputIndex: number;
	/** The current state number N. */
	height: bigint;
	/** Whether this side opened the channel. */
	opener: boolean;
	commitmentFeeratePerKw: number;
	/** The balances at N before the commitment fee and the anchors (#2151 step 3b). */
	localBalanceMsat: bigint;
	remoteBalanceMsat: bigint;
	/** An asset parent's funding root, lowercase hex. */
	root?: string;
	/** The live funding output's value. */
	parentValueSats: bigint;
	/**
	 * An asset parent's committed state digest, lowercase hex: the committed
	 * round's, or at an asset record's seed, N = 0 included, the seed's
	 * digest (#2151 Step 5c2b2, v1.1 item 4); absent at an asset opening's
	 * state 0.
	 */
	priorDigest?: string;
}

/** A commitment of the peer, and what it gives the peer in bitcoin. */
export interface IFinalPeerCommitment {
	tx: Buffer;
	height: bigint;
	remoteBalanceMsat: bigint;
}

export type FinalResolutionStates = ReturnType<
	SqliteStorage['loadFinalResolutionStates']
>;

export interface IFinalBranchReaders {
	/** The channel's `output-claim` records, oldest first (#2187 Step 6b, 2.7). */
	finalOutputClaimRecords(
		channelId: string
	): { template: string; raw: string }[];
	/** The channel's `channel-type` and `conversion` rows: one count, generation 6 only. */
	finalBranchRows(channelId: string): number;
	finalChannelFundings(channelId: string): IFinalChannelFunding[];
	loadFinalEraResolutionStates(
		channelId: string,
		era: number
	): FinalResolutionStates;
	/**
	 * The peer's current commitment and the one in flight on each funding of a
	 * plain channel's ledger; null for a channel that has none now.
	 */
	finalCurrentPeerStates(channelId: string): IFinalPeerCommitment[] | null;
	loadFinalPeerSecret(
		channelId: string,
		height: bigint,
		point: Buffer
	): IFinalPeerSecret;
	/** The retained conversion of a digest, read only behind the row count. */
	finalConversion(
		channelId: string,
		digest: string
	): IFinalConversionExits | null;
	/** The exits of every retained conversion, dropped or not. */
	finalConversionExits(channelId: string): readonly IFinalConversionExits[];
	/**
	 * The retained conversion, dropped or not, whose plain parent is
	 * `outpoint` and holds the commitment `txid`, read tolerantly behind the
	 * row count (#2151 Step 5c1, section 2).
	 */
	finalConversionOfParent(
		channelId: string,
		outpoint: { txid: string; outputIndex: number },
		txid: string
	): IFinalConversionExits | null;
	/** The records, oldest first, which bound each era. */
	finalEraRecords(channelId: string): IFinalChannelTypeRecord[];
	/** The type a plain branch's builder passes, or none when it is the opening's own. */
	finalPlainBranchType(
		channelId: string,
		branch: IFinalChannelFunding
	): IFinalCommitmentType | undefined;
	/** Our own commitment at `height` of a past era, revoked since by a later era. */
	finalOwnCommitmentRevoked(
		channelId: string,
		era: number,
		height: bigint
	): boolean;
	/**
	 * What the data here has, over every era and funding (#2434): the number of
	 * this side's newest commitment, how many of its commitments it has revoked,
	 * and the highest number of a commitment that either side holds by it.
	 */
	finalOwnStates(channelId: string): {
		newest: number;
		revoked: number;
		signed: number;
	};
	/** Mark a channel whose data here is older than its peer's (storage/final-data-loss.ts). */
	markFinalDataLoss(channelId: string, point?: Buffer): void;
	/** Every peer secret by height, for diagnostics; it throws on a disagreement and is never on a claim path. */
	loadFinalPeerSecrets(channelId: string): Map<bigint, Buffer>;
	/** Run one claim build with each channel's secret sources read once for every height. */
	finalPeerSecretScope<T>(run: () => T): T;
	/** The channel's `conversion` rows alone: one count, generation 6 only (#2151 Step 4c1). */
	conversionRows(channelId: string): number;
	/**
	 * A conversion's parent, or a throw naming the first precondition it
	 * fails. With `digest` (#2151 Step 4c1, 5.1) the pending check skips
	 * exactly that undropped, unreleased candidate.
	 */
	assetConversionParent(
		channelId: string,
		digest?: string
	): IAssetConversionParent;
	/**
	 * Append a conversion's attempt record (#2151 Step 4a) and return its
	 * scope sequence. Refused while the channel's last record is open.
	 * `assetIds` are what it puts into the channel (`finalChannelAssetIds`).
	 */
	recordConversionAttempt(
		channelId: string,
		fields: IConversionAttemptFields,
		assetIds?: readonly string[]
	): number;
	/**
	 * Withdraw the record at scope sequence `sequence`: appended when it is
	 * the scope's last row, a no-op once the next row withdraws it, refused
	 * otherwise. `reason` must be canonical.
	 */
	withdrawConversionAttempt(
		channelId: string,
		sequence: number,
		attempt: string,
		reason: string
	): void;
	/** The startup sweep: withdraw every open record; a channel's failure is returned with it, not thrown. */
	withdrawOpenConversionAttempts(reason: string): ISweptConversionAttempt[];
	/**
	 * The start pass (#2308): release the device bindings of every ended
	 * conversion's own wallet inputs whose release is not recorded. Never
	 * throws.
	 */
	releaseEndedConversionInputs(): void;
	/** The scope's row count: one COUNT, generation 6 only. */
	conversionAttemptRows(channelId: string): number;
	/** Whether the channel's last record is open: its row count is odd. */
	conversionAttemptOpen(channelId: string): boolean;
	/** Whether any row of the channel's scope names `attempt` (lowercase hex): an authenticated read, generation 6 only. */
	conversionAttemptRecorded(channelId: string, attempt: string): boolean;
	/** The open record and its sequence, or null: an authenticated read, never on an update path. */
	openConversionAttempt(channelId: string): IOpenConversionAttempt | null;
	/** The signing authority of a conversion round: the original generation 6 device, outside a transaction (#2151 Step 4b). */
	conversionSigningAuthority(): import('./final-opening-authority').FinalOpeningAuthority;
	/** The current ledger's local and remote commitments at `height` on the live funding, or null. */
	currentLedgerCommitments(
		channelId: string,
		height: number
	): { local: string; remote: string } | null;
	/** A conversion's asset parent branch at N on the live funding, or null. */
	conversionAssetParent(
		channelId: string
	): import('./final-conversion-exits').IAssetExitBranch | null;
	/** Every retained conversion candidate's txid, dropped or not, read tolerantly (#2151 Step 4c1, 11.2). */
	finalConversionCandidates(channelId: string): string[];
	/** The channels with `conversion` rows: one query, generation 6 only (#2151 Step 5a, amendment v2.1 item 11). */
	conversionChannels(): string[];
	/** The `channel-type` record's input of an adopted conversion, from disk only (#2151 Step 5a, section 3). */
	conversionTypeInput(
		channelId: string,
		digest: string
	): import('./final-channel-type').IFinalChannelTypeInput;
	/** The record writer's checks, dry: every refusal of `appendFinalChannelType` (amendment v2.1 item 4). */
	checkFinalChannelType(
		channelId: string,
		input: import('./final-channel-type').IFinalChannelTypeInput,
		root: import('bip32').BIP32Interface
	): void;
	/** Append a released candidate's lock event (section 2.2). */
	recordFinalConversionLock(
		channelId: string,
		digest: string,
		event: import('../channel/asset-splice-lock').IAssetSpliceLockEvent,
		blockHeight?: number
	): void;
	/** Append the host's confirmation of an adopted candidate (section 4.3); false when already written. */
	recordFinalConversionConfirmed(
		channelId: string,
		digest: string,
		txid: string,
		blockHash: string
	): boolean;
	/** Close an adopted conversion's open attempt record at `sequence` (section 4.2). */
	closeAdoptedConversionAttempt(channelId: string, sequence: number): void;
	/**
	 * Revert a released candidate (#2151 Step 6a, section 1): its
	 * `conversion-reverted` row, refused on disk facts only (v1.1 item 4).
	 */
	revertFinalConversion(
		channelId: string,
		digest: string,
		conflict: IConversionConflict
	): void;
	/** Close a reverted conversion's open attempt record at `sequence` with the revert's reason (v1.1 item 1). */
	closeRevertedConversionAttempt(channelId: string, sequence: number): void;
	/** The channel's reverted conversions, read tolerantly behind the row count (v1.1 item 6). */
	revertedConversions(channelId: string): IRevertedConversion[];
	/** Append `conversion-revert-told` (section 4); false when already written. */
	recordConversionRevertTold(channelId: string, digest: string): boolean;
	/**
	 * Append our own verdict, `conversion-conflict` (#2151 Step 6b, section
	 * 2); false when the digest's last row says the same.
	 */
	recordConversionConflict(
		channelId: string,
		digest: string,
		conflict: IConversionConflict
	): boolean;
	/** The digest's last `conversion-conflict`, read tolerantly (#2151 Step 6b, section 2). */
	conversionConflict(
		channelId: string,
		digest: string
	): IConversionConflict | undefined;
	/**
	 * Append this side's cancel, `conversion-cancelled` (#2151 Step 6c1,
	 * section 2), checked as the parser checks it and refused for a
	 * reverted digest; false, with nothing appended, for an identical
	 * repeat. A different second cancel is refused.
	 */
	recordConversionCancelled(
		channelId: string,
		digest: string,
		cancel: IConversionCancelled
	): boolean;
	/**
	 * Whether the channel's latest released conversion, in the scope's
	 * order, was reverted, read tolerantly: false when none was or the scope
	 * does not read (#2151 Step 6c1, the cancel's check 3).
	 */
	latestConversionReverted(channelId: string): boolean;
	/** The digest's recorded cancel, read tolerantly: none when the scope does not read (#2151 Step 6c1, section 2). */
	conversionCancelled(
		channelId: string,
		digest: string
	): IConversionCancelled | undefined;
	/**
	 * Append this side's bump, `conversion-bumped` (#2151 Step 6d, section
	 * 3), checked as the parser checks it and refused for a reverted or
	 * parent-closed digest; false, with nothing appended, for an identical
	 * repeat. A different second row is refused (M3).
	 */
	recordConversionBumped(
		channelId: string,
		digest: string,
		bump: IConversionBumped
	): boolean;
	/** The digest's recorded bump, read tolerantly: none when the scope does not read (#2151 Step 6d, section 3). */
	conversionBumped(
		channelId: string,
		digest: string
	): IConversionBumped | undefined;
	/** `revertFinalConversion`'s refusal on disk facts, dry: its text, or undefined (#2151 Step 6b, section 6). */
	revertFinalConversionRefusal(
		channelId: string,
		digest: string
	): string | undefined;
	/**
	 * Our own commitment at `height` on a conversion candidate is revoked:
	 * the parent's current local commitment height is past it (#2151 Step
	 * 6a, v1.1 item 10). The claims' read: one that throws counts as
	 * unrevoked, so our claims are still built (v1.5 item 1).
	 */
	candidateOwnRevoked(channelId: string, height: bigint): boolean;
	/** Append the residual, `conversion-reverted-confirmed` (section 5, v1.4 item 1); false when already written. */
	recordConversionRevertedConfirmed(
		channelId: string,
		digest: string,
		txid: string,
		height: number
	): boolean;
	/**
	 * Append `conversion-adoption-refused` at the candidate's block (#2366):
	 * a rule of the record writer refused its adoption; false while one
	 * stands.
	 */
	recordConversionAdoptionRefused(
		channelId: string,
		digest: string,
		blockHash: string,
		height: number
	): boolean;
	/** Append `conversion-refused-left` (#2366): the refused candidate left the chain; false when no refusal stands. */
	recordConversionRefusedLeft(channelId: string, digest: string): boolean;
	/** Whether a released conversion's adoption refusal stands (#2366), read tolerantly. */
	conversionAdoptionRefused(channelId: string): boolean;
	/** A released conversion's lock events, confirmation, lock depth, adoption and standing refusal (#2366), read strictly; null when not released. */
	conversionLockState(
		channelId: string,
		digest: string
	): {
		locks: {
			event: import('../channel/asset-splice-lock').IAssetSpliceLockEvent;
			blockHeight?: number;
		}[];
		confirmed?: { txid: string; blockHash: string };
		dropped: boolean;
		minimumDepth: number;
		adopted: boolean;
		refused?: { blockHash: string; height: number };
	} | null;
	/** The next HTLC ids, by opening role, in the seed of the record that adopts a conversion, read strictly; undefined before the record. */
	conversionSeedHtlcIds(
		channelId: string,
		digest: string
	): { opener: string; acceptor: string } | undefined;
	/** The released, undropped conversions' attempt ids, each with whether a record adopts it (4.4), read strictly. */
	releasedConversionAttempts(
		channelId: string
	): { attempt: string; adopted: boolean }[];
	/** The current type's commitment height on the live funding, or undefined when it does not read (#2151 Step 5a, v2.4 item 5). */
	typeLedgerHeight(channelId: string): number | undefined;
	/**
	 * A final close of the channel, `closeTxid` spending `spends`: the wallet
	 * inputs of every splice of an output it spent, or built on such a
	 * splice or conversion, are released (#2311).
	 */
	releaseClosedSpliceInputs(
		id: string,
		closeTxid: string,
		spends: readonly string[]
	): void;
	/**
	 * The released conversion whose candidate is `txid`, read tolerantly: its
	 * lock depth and confirmation (v2.1 item 3), its parent's txid and the
	 * peer's N + 1 commit nonce on the candidate (section 7). Since #2151
	 * Step 5b (6.1) also the lock's source, so a confirmed conversion's entry
	 * is registered from disk at a start, and (6.3) the candidate as this
	 * side holds it signed: the taker's assembled candidate, the giver's
	 * `conversion-funded`.
	 */
	conversionOfFunding(
		channelId: string,
		txid: string
	): IConversionOfFunding | undefined;
	/**
	 * Whether the latest record's conversion holds `reconcile` after its
	 * adoption (#2151 Step 5b, 6.4 and v1.1 item 7), or a reverted
	 * candidate's residual is on disk (#2151 Step 6a, v1.1 item 8), or a
	 * refused adoption stands (#2366): one count of the
	 * channel's `channel-type` and `conversion` rows, generation 6 only, and
	 * the scope read again only when that count changed. It throws when the
	 * channel has a record and `conversion` rows whose scope does not read
	 * strictly, so its callers fail closed.
	 */
	conversionHeld(channelId: string): boolean;
	/**
	 * #2151 E1b (B3 step 3): the store's conversion status of the channel,
	 * none when it has no attempt row (one count). Memoized by the row
	 * counts of `conversion-attempt`, `conversion` and `channel-type` (S6);
	 * it throws when a scope does not read, also from the memo.
	 */
	conversionStatusRecords(channelId: string): IConversionStatus | undefined;
	/**
	 * The outputs `finalChannelFundings` lists, each with its funding
	 * reference and whether it is an aborted plain splice attempt's (#2151
	 * Step 5b, v1.1 item 5 and v1.2 item 9): the watches armed at a start.
	 */
	finalFundingReferences(channelId: string): IFinalFundingSource[];
	/**
	 * Keep the outputs of `tx` that can be the channel's next funding, where it
	 * spends one of the channel's and the data here does not have it: an older
	 * copy meets a splice so. Returns those that are kept.
	 */
	noteLaterFundings(
		channelId: string,
		tx: Transaction
	): IFinalFundingSource['ref'][];
	/**
	 * What the funding `txid` of the channel spends: the opening's, or that of a
	 * splice which still stands and has this side's signatures. Undefined for
	 * any other.
	 */
	fundingInputs(channelId: string, txid: string): IFundingInputs | undefined;
	/**
	 * Something else has spent an input of this funding for good, so it can
	 * never confirm, or that no longer holds. Its wallet inputs are free
	 * meanwhile, and nothing else changes. In memory only: each run reads the
	 * chain anew. False when this was known.
	 */
	noteFundingLost(channelId: string, txid: string, lost: boolean): boolean;
	/** The channel's fundings that can never confirm, by txid. */
	lostFundings(channelId: string): ReadonlySet<string>;
	/** The stored openings that hold wallet inputs: those whose funding can still confirm. */
	fundableOpenings(): IFinalOpeningCandidate[];
	/**
	 * #2151 Step 6c2 (section 1, v1.1 item 1): an exit is requested or a
	 * simple close started, the revert writer's two checks read directly;
	 * true when the read throws.
	 */
	conversionExitOrClosing(channelId: string): boolean;
	/**
	 * #2151 Step 6c2 (v1.1 items 3 and 6): the digest's recorded cancel,
	 * its `conversion-conflict` and whether a record adopts it, read
	 * strictly: it throws when the scope or the record does not read. Since
	 * #2151 Step 6d (section 3) also `child`, the recorded bump's
	 * transaction, lowercase hex, from the same read.
	 */
	conversionRebroadcastState(
		channelId: string,
		digest: string
	): {
		cancelled: boolean;
		conflict: boolean;
		adopted: boolean;
		child?: string;
	};
	/**
	 * #2151 Step 6c2 (section 2.2): append `conversion-parent-closed`,
	 * refused for a reverted or adopted digest and for anything the parser
	 * refuses; false, with nothing appended, for an identical repeat. Either
	 * way the conversion's inputs go back to the device. It throws only when
	 * the row does not read back.
	 */
	recordConversionParentClosed(
		channelId: string,
		digest: string,
		close: { txid: string; height: number }
	): boolean;
	/** #2151 Step 6c2 (section 2.2): close a parent-closed conversion's open attempt record at `sequence` with its reason. */
	closeParentClosedConversionAttempt(channelId: string, sequence: number): void;
	/** #2151 Step 6c2 (section 2.4): the channel's reverted, parent-closed and stuck conversions, read tolerantly. */
	endedConversions(channelId: string): IEndedConversion[];
	/**
	 * #2151 Step 6c2 (section 3.1): the conversion the latest record adopts
	 * with `reconcile` on disk, with its stuck row when one is; read
	 * tolerantly, so none when the scope does not read.
	 */
	reconciledConversion(channelId: string): IReconciledConversion | undefined;
	/**
	 * #2151 Step 6c2 (section 3.2): append `conversion-stuck`, refused for
	 * a digest no record adopts with `reconcile` on disk; false, with
	 * nothing appended, once a stuck row is on disk.
	 */
	recordConversionStuck(
		channelId: string,
		digest: string,
		conflict: IConversionConflict
	): boolean;
	/** #2151 Step 6c2 (v1.1 item 12): our own commitment at `height` in the current type, revoked, unrevoked, or unread when the read throws. */
	candidateOwnRevocation(
		channelId: string,
		height: bigint
	): 'revoked' | 'unrevoked' | 'unread';
	/**
	 * The channels that need the extension which runs asset channels, read
	 * strictly (#2403). `settled` names the `output-claim` records that end
	 * a channel's close, any one of them.
	 */
	finalAssetChannels(
		settled: (channelId: string) => readonly string[]
	): IFinalAssetChannels;
}

/** What a wallet's records say of its channels' assets (#2403). */
export interface IFinalAssetChannels {
	/** The channels with units of this side at stake, by channel id. */
	channels: string[];
	/** The channels whose records do not say, by channel id with the reason. */
	unreadable: Map<string, string>;
}

/** A released conversion of a funding, read tolerantly (#2151 Steps 5a and 5b). */
export interface IConversionOfFunding {
	minimumDepth: number;
	confirmed: boolean;
	parent: string;
	peerNextNonce?: string;
	/** The conversion's final digest, lowercase hex. */
	digest: string;
	/** The candidate's funding output index. */
	fundingIndex: number;
	/** The released attempt's id, lowercase hex. */
	attempt: string;
	direction: 'to-asset' | 'to-bitcoin';
	/** The signed candidate this side holds, hex, when it has one. */
	transaction?: string;
}

/** The conflict a revert records (#2151 Step 6a, section 1): its txid, display order, the candidate's input it spends and its block height. */
export interface IConversionConflict {
	txid: string;
	inputIndex: number;
	height: number;
}

/** A reverted conversion, read tolerantly (#2151 Step 6a, v1.1 item 6). */
export interface IRevertedConversion {
	/** The conversion's final digest, lowercase hex. */
	digest: string;
	/** The candidate's txid, display order, and its funding output. */
	candidate: string;
	candidateIndex: number;
	/** The conversion's state number N, decimal. */
	stateNumber: string;
	/** The released attempt's id, lowercase hex. */
	attempt: string;
	direction: 'to-asset' | 'to-bitcoin';
	conflict: IConversionConflict;
	/** The conflict spends one of our own inputs. */
	localInput: boolean;
	/** `conversion-revert-told` is on disk. */
	told: boolean;
	/** `conversion-reverted-confirmed`: the candidate seen at a block height after the revert. */
	residual?: { txid: string; height: number };
}

/**
 * A conversion that ended (#2151 Step 6c2, section 2.4): reverted (cause
 * `conflict`), ended by a close of its parent (`parent-close`), or
 * double-spent after its adoption (`stuck`). Read tolerantly.
 */
export interface IEndedConversion {
	/** The conversion's final digest, lowercase hex. */
	digest: string;
	/** The candidate's txid, display order, and its funding output. */
	candidate: string;
	candidateIndex: number;
	/** The conversion's state number N, decimal. */
	stateNumber: string;
	/** The released attempt's id, lowercase hex. */
	attempt: string;
	direction: 'to-asset' | 'to-bitcoin';
	cause: 'conflict' | 'parent-close' | 'stuck';
	/** The revert's or the stuck row's conflict; for a parent close, the close's txid and height and the candidate's shared input. */
	conflict: IConversionConflict;
	/** The conflict spends one of our own inputs; false for a parent close. */
	localInput: boolean;
	/** `conversion-revert-told` is on disk. */
	told: boolean;
}

/** The conversion the latest record adopts with `reconcile` on disk (#2151 Step 6c2, section 3.1). */
export interface IReconciledConversion {
	/** The conversion's final digest, lowercase hex. */
	digest: string;
	/** The candidate's txid, display order, and its funding output. */
	candidate: string;
	candidateIndex: number;
	/** The conversion's state number N, decimal. */
	stateNumber: string;
	funding: IFinalConversionFunding;
	/** Its `conversion-stuck` row, once on disk. */
	stuck?: { conflictTxid: string; inputIndex: number; height: number };
}

/** One input of a funding, with the script that it spends where the store has it. */
export interface IFundingInput {
	txid: string;
	vout: number;
	script?: Buffer;
}

/** What a channel's funding spends. */
export interface IFundingInputs {
	/** All but the channel's own output. */
	inputs: IFundingInput[];
	/** Those of this wallet, as `txid:vout`. */
	own: string[];
	/** The channel's output that a splice spends, as `txid:vout`. */
	parent?: string;
	/** Whether this side's signatures have left. */
	signed: boolean;
}

/** One funding output a channel has had, with its reference (#2151 Step 5b). */
export interface IFinalFundingSource {
	txid: string;
	outputIndex: number;
	/** `later` of one that the data here does not have: see `noteLaterFundings`. */
	source: IFinalChannelFunding['source'] | 'later';
	/** The funding transaction and output a watch needs. */
	ref: Pick<IFinalFundingReference, 'fundingTxHex' | 'fundingOutputIndex'>;
	/** An aborted plain splice attempt's candidate. */
	aborted: boolean;
}

/**
 * A symbol-keyed function on the store, not a declared member: it reaches
 * through the node's fenced storage view, which wraps every function it
 * hands out, so a closed view refuses it like any other call. The symbol is
 * private to this module, so only its importers reach the readers.
 */
const readersKey = Symbol('final-branch-readers');

export function registerFinalBranchReaders(
	storage: object,
	readers: IFinalBranchReaders
): void {
	Object.defineProperty(storage, readersKey, {
		value: (): IFinalBranchReaders => readers,
		enumerable: false,
		// A proxy may hand out a wrapper only for a configurable property.
		configurable: true
	});
}

/** The branch readers of an original store, or none for a storage double. */
export function finalBranchReaders(
	storage: object
): IFinalBranchReaders | undefined {
	const get = (storage as { [readersKey]?: () => IFinalBranchReaders })[
		readersKey
	];
	return typeof get === 'function' ? get() : undefined;
}
