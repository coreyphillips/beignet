/**
 * Agreeing on an asset conversion (#2151 steps 3a and 3b). Two generation 6
 * peers agree, before quiescence, on terms both hosts confirm by digest,
 * then quiesce and exchange `splice_init` and `splice_ack` carrying the
 * terms digest and the target type. Each side then sends its host's
 * proposal as its `layout`, builds and checks the layout the hosts
 * describe, and sends its agreement digest in `layout_ack`. Once the two
 * agree (#2151 Step 4b), both sides consent and authorize the assets,
 * freeze the funding transaction, run its interactive construction, sign
 * and check both branches' exits and the candidate's first commitments,
 * and retain both branches. Then (#2151 Step 4c1) the quote giver signs
 * its funding first: it reserves its wallet inputs, has its host sign them,
 * releases the candidate and hands the channel to a released entry in one
 * synchronous step, and only then sends its `tx_signatures`. The taker
 * checks that packet, signs, assembles the candidate, releases it and
 * hands off the same way, and only then broadcasts it and sends its own.
 * From the release on the channel is quiet for good: nothing withdraws,
 * drops or tells the host, peer updates and local closes are refused, and
 * a reconnect replays the side's `tx_signatures` byte for byte.
 *
 * An attempt lives in memory, and nothing of it is replayed after a
 * reconnect until it is released.
 * From its `layout_ack` on, a side's attempt is also on disk (#2151 Step 4a):
 * the side writes its attempt record before the frame leaves, and its
 * withdrawal the moment it decides the attempt ends, before any `tx_abort`
 * of its own. While its live attempt holds the record the channel is quiet:
 * the manager refuses every local update and every splice or conversion
 * start. The manager's constructor withdraws whatever an earlier process
 * left open, and a record no live attempt holds is withdrawn when it is met.
 * The other durable writes are each side's candidate funding key
 * allocation, the signer's claims of the candidate's commitment signatures,
 * and the retained candidate (`conversion-exits`) with its drop.
 */
import { Transaction } from 'bitcoinjs-lib';
import { REGTEST_CHAIN_HASH } from '../chain/hashes';
import { MIN_FEERATE_PER_KW } from '../chain/types';
import { randomBytes, sha256 } from '../crypto/provider';
import { isValidPublicKey } from '../crypto/ecdh';
import { deriveChannelKeys } from '../keys/wallet-keys';
import { ASSET_SPLICE_RECOVERY_TYPE_HEX } from '../features/asset-opening';
import { assetConversionNegotiated } from '../features/asset-conversion';
import type { FeatureFlags } from '../features/flags';
import {
	ASSET_OPEN_CHUNK_SIZE,
	ASSET_OPEN_OBJECT_LIMIT,
	AssetOpenObjectReceiver,
	decodeAssetOpenFrame,
	encodeAssetOpenFrame,
	type IAssetOpenFrame
} from '../message/asset-open';
import {
	BEIGNET_CUSTOM_MESSAGE_TYPE,
	BeignetCustomSubtype,
	encodeCustomMessage
} from '../message/custom';
import { declineReason, encodeBolt1String } from '../message/field-rules';
import { decodeCommitmentSignedMessage } from '../message/channel-commitment';
import {
	decodeTxAbortMessage,
	decodeTxSignaturesMessage,
	encodeTxAbortMessage,
	encodeTxCompleteMessage
} from '../message/interactive-tx';
import {
	decodeSpliceAckMessage,
	decodeSpliceMessage,
	encodeSpliceAckMessage,
	encodeSpliceMessage
} from '../message/splice';
import { encodeStfuMessage } from '../message/stfu';
import { MessageType as M } from '../message/types';
import {
	finalBranchReaders,
	type IAssetConversionParent,
	type IEndedConversion,
	type IFinalBranchReaders,
	type IReconciledConversion
} from '../storage/final-branch-readers';
import {
	CONVERSION_ATTEMPT_TEXTS,
	canonicalConversionReason,
	sameConversionAttempt,
	type IConversionAttemptFields,
	type ISweptConversionAttempt
} from '../storage/final-conversion-attempt';
import type { SqliteStorage } from '../storage/sqlite-storage';
import type { ConversionLockCoordinator } from './asset-conversion-lock';
import type {
	IConversionChain,
	IConversionConflictHooks,
	IConversionConflictView,
	IConversionInputWatch
} from './asset-conversion-conflict';
import { SPLICE_CONFLICT_DEPTH } from '../chain/chain-watcher';
import {
	decodeChannelReestablishMessage,
	encodeChannelReestablishMessage
} from '../message/channel-reestablish';
import {
	conversionFundingFacts,
	CONVERSION_REVERT_TEXTS,
	FINAL_CONVERSION_TEXTS,
	type IConversionBumped,
	type IConversionCancelled,
	type IFinalConversionFunding,
	type IFinalConversionLayoutOutput,
	type IReleasedFinalConversion
} from '../storage/final-conversion-exits';
import {
	ASSET_CONVERSION_TEXTS as T,
	assetConversionBytesDigest,
	assetConversionTermsFailure,
	canonicalAssetConversionTerms,
	REFERENCE,
	replacementConversionTerms,
	replacementFeerateFloor,
	replacementTermsFailure,
	type IAssetConversionExpectation,
	type IAssetConversionTerms
} from './asset-conversion-terms';
import {
	ASSET_CONVERSION_LAYOUT_TEXTS,
	assetConversionAgreementDigest,
	assetConversionLayoutDigest,
	assetConversionCheckpointDigest,
	checkConversionLayout,
	describedConversionLayout,
	FROZEN_CONVERSION_TEXT,
	verifyConversionCandidate,
	type IAssetConversionLayout
} from './asset-conversion-layout';
import type {
	AssetOpenPair,
	IAssetConversionBitcoin,
	IAssetConversionBump,
	IAssetConversionBumpSigned,
	IAssetConversionContext,
	IAssetConversionParentFacts,
	IAssetConversionTermsContext,
	IAssetConversionCancel,
	IAssetConversionCancelSigned,
	IAssetConversionFunding,
	IAssetConversionHost,
	IAssetConversionPlan,
	IAssetConversionRevert,
	IConversionBumpResult,
	IConversionCancelResult,
	IConversionStatus
} from './asset-opening-provider';
import {
	CONVERSION_SIGNING_TEXTS,
	ConversionSigningExchange
} from './asset-conversion-signing';
import {
	CONVERSION_ROUND_TEXTS,
	ConversionSignatureRound,
	type IConversionFundingFacts,
	type VerifiedConversionExits
} from './asset-conversion-signature-round';
import * as finalSpliceFunding from './final-splice-funding';
import {
	finalSpliceFeeError,
	type IFinalFundingReference
} from './final-splice-candidate';
import { MAX_STANDARD_TX_WEIGHT } from '../interactive-tx/validation';
import { validateFundingWitness } from '../interactive-tx/funding-witness';
import { ecc } from '../../utils/ecc';
import type { IFinalOpeningRuntime } from './final-opening-runtime';
import { isFinalCommitmentUpdate } from './final-commitment-transport';
import { MAX_SPLICE_FEERATE_PERKW } from './splice-weight';

const NOT_OFFERED = 'Asset conversion is not offered by this node';
const NOT_CONNECTED = 'Asset conversion requires a connected peer';
const NOT_NEGOTIATED = 'Asset conversion is not negotiated with this peer';
const OTHER_ATTEMPT = 'Another conversion of this channel is in progress';
const DECLINED = 'Asset conversion host declined the terms';
const WITHDRAWN = 'Asset conversion withdrawn';
const TIMED_OUT = 'Asset conversion timed out';
const UNEXPECTED = 'Unexpected message during asset conversion';
const DISCONNECTED = 'Peer disconnected';
const PEER_FIRST = 'Peer started quiescence first';
const PEER_GOES_FIRST = "Peer's conversion of this channel goes first";
const PEER_UPDATED = 'Peer updated the channel during conversion quiescence';
const KEY_FAILED = 'Asset conversion could not allocate a funding key';
const INIT_MISMATCH = 'Asset conversion splice_init does not match its terms';
const ACK_MISMATCH = 'Asset conversion splice_ack does not match its terms';
/** A local close or a requested exit. */
const CLOSED = 'Asset conversion ended by a close';
const TOO_SOON = 'Asset conversion repeats a withdrawn attempt too soon';
/** The peer's attempt id is named by the channel's conversion-attempt scope. */
const REPEATED = 'Asset conversion attempt id was already used on this channel';
/** That scope does not read: a fixed text, so no storage text reaches the peer. */
const RECORDS_UNREAD = 'Asset conversion attempt records cannot be read';
const PROPOSE = 'Asset conversion host could not propose';
const DESCRIBE = ASSET_CONVERSION_LAYOUT_TEXTS.describe;
const PREPARE = 'Asset conversion host could not prepare the layout';
const DISAGREE = 'Peers disagree on the asset conversion layout';
const FRAME = 'Invalid asset conversion layout frame';
const PREMATURE = 'Premature asset conversion acknowledgement';
const NO_ESTIMATE = 'Asset conversion requires a feerate estimate';
const BELOW_FLOOR = 'Asset conversion funding feerate is below the local floor';
const MARGIN = 'Invalid asset conversion feerate margin';
const NOT_RECORDED = CONVERSION_ATTEMPT_TEXTS.notRecorded;
const WITHDRAWAL_FAILED = 'Asset conversion withdrawal could not be recorded: ';
const RESTART = 'Asset conversion ended by a restart';
// The signing phases (#2151 Step 4b).
const CONSENT = 'Asset conversion host could not consent';
const AUTHORIZE = 'Asset conversion host could not authorize the assets';
const FINALIZE = 'Asset conversion host could not finalize the funding';
const SIGN = CONVERSION_ROUND_TEXTS.sign;
const VERIFY = CONVERSION_ROUND_TEXTS.verify;
const RETAIN = CONVERSION_ROUND_TEXTS.retain;
const FINAL_ACK = 'Peers disagree on the final asset conversion funding';
const CHECKPOINT =
	'Asset conversion peers disagree on the frozen transaction or signing nonces';
const PREMATURE_SIGNING = CONVERSION_SIGNING_TEXTS.premature;
/** The funding step's and the released channel's texts (#2151 Step 4c1, section 13). */
export const ASSET_CONVERSION_FUNDING_TEXTS = {
	giverInput: ASSET_CONVERSION_LAYOUT_TEXTS.giverInput,
	takerFirst: 'Asset conversion taker signed its funding first',
	signFunding: 'Asset conversion host could not sign the funding',
	signedBefore: finalSpliceFunding.CONVERSION_FUNDING_TEXTS.signedBefore,
	inputSpent: 'Asset conversion peer input is spent or missing',
	inputUnverified: 'Asset conversion peer input is not verified unspent',
	giverFee: 'Asset conversion funding fee is too low for the signed inputs',
	takerFunding: 'Asset conversion taker funding is invalid: ',
	unanswered:
		'Asset conversion funding is unanswered; the channel stays quiet until the conversion is cancelled',
	releasedUpdate:
		'Peer updated a channel whose asset conversion funding is released',
	/**
	 * Since #2151 Step 4c2 it refuses only the cooperative close (2.2).
	 * Since Step 6c1 (section 8) it names the two ways out.
	 */
	releasedClose:
		'This channel cannot close while its asset conversion funding is released; cancel the conversion or wait for it to confirm',
	/** A force close of a released entry whose scope did not read (#2151 Step 4c2, 2.3). */
	unreadableClose:
		'This channel cannot force close while its asset conversion records do not read',
	/** A force close with no close observed, no exit recorded and neither branch observed (2.3). */
	unobservedClose:
		'Asset conversion close waits for an observed funding outpoint',
	unknownCandidate: 'Asset conversion candidate is not funded here',
	retransmit: 'Asset conversion does not retransmit candidate commitments',
	reserved: 'Asset conversion funding input is already reserved',
	walletHeld: 'Asset conversion records cannot be read; wallet funding is held',
	unreadable: FINAL_CONVERSION_TEXTS.unreadable
} as const;
const F = ASSET_CONVERSION_FUNDING_TEXTS;
/**
 * Why the revert hook would refuse, by kind (#2151 Step 6c1, v1.1 item 6):
 * our own lock, an exit requested or a simple close started (the store's
 * disk checks), the candidate seen in a block or a closed channel (the
 * hook's chain view), or anything else, such as a scope that does not
 * read. The cancel words each kind its own way.
 */
export type ConversionRevertKind =
	| 'lock'
	| 'exit'
	| 'closing'
	| 'inBlock'
	| 'closed'
	| 'other';
/** The revert hook's dry refusal: its kind and its own text. */
export interface IConversionRevertRefusal {
	kind: ConversionRevertKind;
	text: string;
}
/**
 * The cancel's refusals, each an Error's message, and its reports (#2151
 * Step 6c1, section 9 and v1.1 item 11). The four that end in ': ' take
 * a suffix: the error, the host's message or the invalid answer's reason.
 */
export const ASSET_CONVERSION_CANCEL_TEXTS = {
	notOffered: 'Asset conversion is not offered by this node',
	noReleased: 'This channel has no released asset conversion to cancel',
	/** 6a's `CONVERSION_REVERT_TEXTS.typeReverted`. */
	reverted: CONVERSION_REVERT_TEXTS.typeReverted,
	unreadable: F.unreadable,
	noInput:
		'This side added no input to the conversion, so only the peer can cancel it',
	lockOnDisk: 'Asset conversion cannot be cancelled once its lock is on disk',
	exitRequested:
		'Asset conversion cannot be cancelled once an exit is requested',
	closeStarted: 'Asset conversion cannot be cancelled once a close started',
	inBlock: 'Asset conversion cannot be cancelled: its candidate is in a block',
	closedChannel: 'Asset conversion cannot be cancelled on a closed channel',
	conflicted:
		'Asset conversion is already conflicted; it reverts once the peer agrees',
	noChain: 'Asset conversion cannot be cancelled without a chain backend',
	noFeerate: 'Asset conversion requires a feerate estimate',
	hostFailed: 'Asset conversion host could not sign the cancel: ',
	invalid: 'Asset conversion host returned an invalid cancel: ',
	/** The reports, as `node:error CHANNEL_ERROR`. */
	cancelled:
		'Asset conversion cancelled; the channel reverts once the cancel is 6 blocks deep',
	timeoutCancel:
		'Asset conversion funding is unanswered and not on chain; cancelling it',
	cancelLost: 'Asset conversion cancel lost: its candidate is in a block',
	lookupFailed: 'Asset conversion candidate lookup failed: '
} as const;
const C = ASSET_CONVERSION_CANCEL_TEXTS;
/** What every records-cannot-be-read text starts with, `unreadable` and `walletHeld` alike. */
const UNREADABLE_STEM = 'Asset conversion records cannot be read';
/**
 * The cancel's target feerate cap, 250,000 sat/kw (1,000 sat/vB), the
 * owner's 6c decision: whatever the target's source, an operator's rate
 * or the timeout's estimate, so a typo cannot make the host pay a fee it
 * can never sign again. It bounds the target only, the rate the host is
 * asked for. The fee floor (the candidate's whole fee plus 1 sat per vbyte
 * of the cancel's own size) is not capped and still applies above it, so
 * a cancel always outbids the candidate's own fee and rate, and against a
 * large candidate the host may have to pay more than the cap: the terms'
 * MAX_SPLICE_FEERATE_PERKW (100,000 sat/kw) bounds the candidate's fee
 * from below only, and outbidding needs its whole fee. Since #2151 Step 6d
 * it caps the bump's target too (section 4.2 check 11), and so the
 * `feeratePerKw` its row records.
 */
const MAX_CANCEL_FEERATE_PER_KW = 250_000;
/** Why the host's cancel is invalid (section 3 step 4, v1.1 items 8 and 20). */
const CANCEL_REASONS = {
	prevouts: 'its prevouts do not match its inputs',
	none: "it spends none of this side's reserved inputs",
	shared: 'it spends the shared input or a peer input',
	another: 'it spends another reserved input',
	twice: 'it spends an input twice or an output of the candidate',
	witness: 'a witness does not verify',
	final: 'it is not final',
	feerate: "its feerate is not above the candidate's",
	weight: 'its weight is not standard',
	/** A fetch that throws, after `hostFailed` (v1.2 item 4). */
	fetchFailed: 'its prevouts could not be fetched: ',
	/** The host call's 15 s bound (v1.3 item 1). */
	timedOut: 'timed out'
} as const;
const CR = CANCEL_REASONS;
/**
 * The bump's refusals, each an Error's message (#2151 Step 6d, section
 * 12.1 as amended by v1.1). The three that end in ': ' take a suffix: the
 * error, the host's message or the invalid answer's reason. Those the
 * cancel already words alike are its strings.
 */
export const ASSET_CONVERSION_BUMP_TEXTS = {
	notOffered: C.notOffered,
	noMember: 'Asset conversion host cannot bump a conversion',
	noReleased: 'This channel has no released asset conversion to bump',
	reverted: C.reverted,
	unreadable: C.unreadable,
	notPayer:
		"This side does not pay the conversion's funding fee, so only the peer can bump it",
	noOutput:
		'This side has no output of the candidate without asset units to bump it with',
	notSigned: 'Asset conversion candidate is not fully signed on this side yet',
	lockOnDisk: 'Asset conversion cannot be bumped once its lock is on disk',
	exitRequested: 'Asset conversion cannot be bumped once an exit is requested',
	closeStarted: 'Asset conversion cannot be bumped once a close started',
	inBlock: 'Asset conversion cannot be bumped: its candidate is in a block',
	closedChannel: 'Asset conversion cannot be bumped on a closed channel',
	cancelled:
		'Asset conversion was cancelled on this side; it reverts once the cancel is 6 blocks deep',
	conflicted: C.conflicted,
	noFeerate: C.noFeerate,
	notAbove: 'Asset conversion candidate already pays at least that feerate',
	hostFailed: 'Asset conversion host could not sign the bump: ',
	invalid: 'Asset conversion host returned an invalid bump: '
} as const;
const B = ASSET_CONVERSION_BUMP_TEXTS;
/** The fee-only replacement's refusals (#2241); those the bump already words alike are its strings. */
export const ASSET_CONVERSION_REPLACE_TEXTS = {
	notOffered: C.notOffered,
	noMember: 'Asset conversion host cannot replace a conversion',
	noReleased: 'This channel has no released asset conversion to replace',
	reverted: C.reverted,
	unreadable: C.unreadable,
	notPayer:
		"This side does not pay the conversion's funding fee, so only the peer can replace it",
	peerNotPayer:
		"Asset conversion can be replaced only by the payer of the candidate's funding fee",
	noTerms:
		'Asset conversion was released without its terms on record, so it cannot be replaced',
	notSigned: B.notSigned,
	different: T.replaces,
	locked: 'Asset conversion cannot be replaced once its lock is on disk',
	exitRequested:
		'Asset conversion cannot be replaced once an exit is requested',
	closeStarted: 'Asset conversion cannot be replaced once a close started',
	inBlock: 'Asset conversion cannot be replaced: its candidate is in a block',
	closedChannel: 'Asset conversion cannot be replaced on a closed channel',
	cancelled: B.cancelled,
	conflicted: C.conflicted,
	noFeerate: C.noFeerate,
	tooHigh:
		'Asset conversion replacement feerate is above the limit of ' +
		MAX_SPLICE_FEERATE_PERKW +
		' sat/kw',
	below: (floor: number): string =>
		'Asset conversion replacement feerate is below ' + floor + ' sat/kw',
	layout:
		'Asset conversion replacement layout differs from the candidate it replaces',
	fee: (floor: bigint): string =>
		'Asset conversion replacement fee is below ' + floor + ' sats'
} as const;
const X = ASSET_CONVERSION_REPLACE_TEXTS;
/** A revert refusal in the replacement's words. */
function replaceRefusalText(r: IConversionRevertRefusal): string {
	switch (r.kind) {
		case 'lock':
			return X.locked;
		case 'exit':
			return X.exitRequested;
		case 'closing':
			return X.closeStarted;
		case 'inBlock':
			return X.inBlock;
		case 'closed':
			return X.closedChannel;
		default:
			return X.unreadable + r.text;
	}
}
/** An input's virtual bytes at the most a wallet input adds, and an output's (#2241's relay floor). */
const REPLACEMENT_INPUT_VBYTES = 108;
const REPLACEMENT_OUTPUT_VBYTES = 43;
/**
 * Every fixed text a start can reject with that does not begin "Asset
 * conversion requires " (#2151 E1, A2.2): the gates, the store's pending
 * candidate, the terms' checks, the floor and the ends during an await. A
 * caller types these, and every text that begins "Asset conversion
 * requires ", as the start's refusals.
 */
export const ASSET_CONVERSION_START_TEXTS = {
	notOffered: NOT_OFFERED,
	reference: T.reference,
	notNegotiated: NOT_NEGOTIATED,
	held: T.held,
	otherAttempt: OTHER_ATTEMPT,
	/** The parent reader's own text for a retained candidate. */
	pending: 'Another conversion of this channel is pending',
	declined: DECLINED,
	invalid: T.invalid,
	version: T.version,
	parent: T.parent,
	target: T.target,
	parameters: T.parameters,
	units: T.units,
	amounts: T.amounts,
	feerate: T.feerate,
	agreement: T.agreement,
	expired: T.expired,
	lockDepth: T.lockDepth,
	tooSoon: TOO_SOON,
	margin: MARGIN,
	belowFloor: BELOW_FLOOR,
	withdrawn: WITHDRAWN,
	disconnected: DISCONNECTED,
	closed: CLOSED,
	peerFirst: PEER_GOES_FIRST
} as const;
/** Why the host's bump is invalid (section 4.4 as amended by v1.1, S7 and S8). */
const BUMP_REASONS = {
	prevouts: CR.prevouts,
	twice: 'it spends an input twice',
	input: 'it spends an input of the candidate',
	foreign: 'it spends the funding output or a peer output',
	none: "it spends none of this side's candidate outputs",
	another: CR.another,
	other: "it spends an input other than this side's candidate outputs",
	witness: CR.witness,
	final: CR.final,
	weight: CR.weight,
	timedOut: CR.timedOut
} as const;
const BR = BUMP_REASONS;
/**
 * The timeout's own refusals (v1.1 items 2 and 7): logged, never
 * reported, and never an operator's answer (v1.2 item 2).
 */
const TIMEOUT_FUNDED = 'Asset conversion candidate is funded';
const TIMEOUT_REFUSED =
	'Asset conversion host refused the timeout cancel in this process';
/** The manager's cancel: section 4's result without the node's broadcast fields (v1.1 item 17). */
export type ConversionCancelRecord = Omit<
	IConversionCancelResult,
	'broadcastOk' | 'broadcastError'
>;
/** A cancel's end: its result, or its refusal's text. */
type CancelOutcome =
	| { ok: true; result: ConversionCancelRecord; recorded: boolean }
	| { ok: false; error: string };
/** The host's answer fails a check of section 3 step 4: its reason. */
class InvalidCancel extends Error {}
/** A fetch of an added input's prevout threw (v1.2 item 4): not the host's refusal. */
class CancelFetchFailed extends Error {}
/** The manager's bump: section 5's result without the node's broadcast fields (#2151 Step 6d). */
export type ConversionBumpRecord = Omit<
	IConversionBumpResult,
	'broadcastOk' | 'broadcastError'
>;
/** A bump's end: its result, or its refusal's text. */
type BumpOutcome =
	| { ok: true; result: ConversionBumpRecord; recorded: boolean }
	| { ok: false; error: string };
/** The host's answer fails a check of section 4.4: its reason. */
class InvalidBump extends Error {}
/** `<txid>:<vout>`, the txid in display order. */
const outpointOf = (input: { hash: Buffer; index: number }): string =>
	Buffer.from(input.hash).reverse().toString('hex') + ':' + input.index;
const sumOf = (values: readonly bigint[]): bigint =>
	values.reduce((a, v): bigint => a + v, 0n);
const outputsOf = (tx: Transaction): bigint =>
	sumOf(tx.outs.map((o): bigint => BigInt(o.value)));
/** The candidate's own fee: its prevouts less its outputs (#2151 Step 6d, N6). */
function candidateFeeOf(f: IFinalConversionFunding): bigint {
	return (
		sumOf(f.values.map((v): bigint => BigInt(v))) -
		outputsOf(Transaction.fromHex(f.unsigned))
	);
}
/**
 * Section 3 step 2's request, built afresh from the release at each use:
 * the candidate with no witnesses, this side's reserved inputs with their
 * outpoints (txid in display order), scripts and values, and the
 * candidate's whole fee. Since #2151 Step 6d (section 7) that fee counts
 * this side's recorded child, which the cancel evicts with the candidate
 * (Core's replacement rules 3 and 4).
 */
function cancelRequest(
	f: IFinalConversionFunding,
	child?: IConversionBumped
): Pick<IAssetConversionCancel, 'unsigned' | 'inputs' | 'candidateFeeSats'> {
	const unsigned = Transaction.fromHex(f.unsigned);
	const values = f.values.map((v): bigint => BigInt(v));
	return {
		unsigned,
		inputs: f.localInputs.map(
			(i): IAssetConversionCancel['inputs'][number] => ({
				inputIndex: i,
				txid: Buffer.from(unsigned.ins[i].hash).reverse().toString('hex'),
				vout: unsigned.ins[i].index,
				script: Buffer.from(f.scripts[i], 'hex'),
				value: values[i]
			})
		),
		candidateFeeSats:
			sumOf(values) - outputsOf(unsigned) + (child ? BigInt(child.fee) : 0n)
	};
}
/** A revert refusal in the cancel's words (section 3 check 6, v1.1 item 6). */
function cancelRefusal(r: IConversionRevertRefusal): string {
	switch (r.kind) {
		case 'lock':
			return C.lockOnDisk;
		case 'exit':
			return C.exitRequested;
		case 'closing':
			return C.closeStarted;
		case 'inBlock':
			return C.inBlock;
		case 'closed':
			return C.closedChannel;
		default:
			return C.unreadable + r.text;
	}
}
/** A revert refusal in the bump's words (#2151 Step 6d, section 4.2 check 7). */
function bumpRefusal(r: IConversionRevertRefusal): string {
	switch (r.kind) {
		case 'lock':
			return B.lockOnDisk;
		case 'exit':
			return B.exitRequested;
		case 'closing':
			return B.closeStarted;
		case 'inBlock':
			return B.inBlock;
		case 'closed':
			return B.closedChannel;
		default:
			return B.unreadable + r.text;
	}
}
/** The side's own funding step: the unspent schedule's 12 s, the host bound and the phase bound (section 5.1a). */
const FUNDING_STEP_MS = 42_000;
/** The giver waits this long for the taker's packet after its release (section 9). */
const GIVER_REPLY_MS = 120_000;
/** The unspent check's waits before each pass (section 5.2). */
const UNSPENT_SCHEDULE_MS = [0, 250, 1250, 4000, 6500] as const;
/** The text a released attempt ends with: nothing is withdrawn, dropped or told. */
const RELEASED = 'Asset conversion funding released';
const NOT_RELEASED = 'Asset conversion release is not on disk';

/** Thrown when an await finds its attempt ended or moved on: nothing more is done. */
const STALE = new Error('Asset conversion attempt moved on');

/** The plain target type, without the alias bit. */
const PLAIN_TARGET_TYPE_HEX = '0100000000000000000000';
const HOST_BOUND_MS = 15_000;
const REPLY_BOUND_MS = 30_000;
const PHASE_BOUND_MS = 15_000;
const DEFAULT_DEADLINE_MS = 60_000;
/**
 * The largest conversion_terms object: the initiator's 32-byte nonce, then
 * terms of at most 65,536 bytes (#2151, the attempt-id nonce).
 */
const TERMS_LIMIT = 65568;
/** The initiator's nonce, the first bytes of the conversion_terms object. */
const NONCE_BYTES = 32;
const REASON_LIMIT = 200;

type State =
	// The initiator: before its terms are sent, then each step it took.
	| 'starting'
	| 'announced'
	| 'quiescing'
	| 'init-sent'
	// The acceptor: before its accept, then each step it took.
	| 'assessing'
	| 'accepted'
	| 'quiesced'
	// Either side: its own layout sent (#2151 step 3b).
	| 'laid-out'
	// Either side, after equal layout_acks (#2151 Step 4b): the consents,
	// authorizations and final_acks; the construction and its checkpoint;
	// the exit shares and both commitment_signed; then its retain returned.
	| 'agreed'
	| 'constructing'
	| 'securing'
	| 'secured'
	// Its own tx_abort sent, waiting for the echo.
	| 'aborting'
	// The acceptor's decline sent after its accept.
	| 'draining';

interface IAttempt {
	id: string;
	peer: string;
	initiator: boolean;
	state: State;
	held: boolean;
	attempt?: Buffer;
	/** The initiator's 32-byte nonce, sent before the terms and folded into the id. */
	nonce?: Buffer;
	digest?: Buffer;
	terms?: IAssetConversionTerms;
	/** The terms bytes alone, which D is the digest of. */
	bytes?: Buffer;
	reference?: string;
	ctx?: IAssetConversionContext;
	/** A fee-only replacement (#2241): the released candidate it replaces. */
	replaces?: { digest: string; txid: string };
	/** The initiator took the peer's accept or decline of its terms. */
	replied?: boolean;
	/** The host's verify call was reached, so the end is told to it. */
	verified: boolean;
	/** The acceptor sent its stfu(0). */
	ownStfu: boolean;
	/** The initiator received the peer's stfu(0). */
	peerStfu: boolean;
	/** The encoded splice_init and splice_ack. */
	init?: Buffer;
	ack?: Buffer;
	/** The local candidate funding key's index. */
	keyIndex?: number;
	/** The local host's proposal, then the peer's once assembled. */
	proposal?: Buffer;
	peerProposal?: Buffer;
	receiver?: AssetOpenObjectReceiver;
	/** The parent read at the proposal point. */
	snapshot?: IAssetConversionParent;
	/** From the attempt's first parent read on (#2151 E1b, R3). */
	direction?: IAssetConversionTerms['direction'];
	layoutSent: boolean;
	layoutDigest?: Buffer;
	planDigest?: Buffer;
	agreement?: Buffer;
	/** The peer's layout_ack value. */
	peerAck?: Buffer;
	/** The checked layout and the host's plan (#2151 Step 4b). */
	layout?: IAssetConversionLayout;
	plan?: IAssetConversionPlan;
	/** The attempt reached equal layout_acks. */
	signing?: boolean;
	exchange?: ConversionSigningExchange;
	round?: ConversionSignatureRound;
	/** The frozen candidate's txid, in internal byte order. */
	candidateHash?: Buffer;
	handle?: VerifiedConversionExits;
	/** Our candidate commitment_signed left. */
	ownCommitSent?: boolean;
	/** The peer's candidate commitment_signed was taken by handle. */
	peerCommitSeen?: boolean;
	peerCommit?: Buffer;
	/** The retained candidate's final digest. */
	retained?: string;
	/** The host was told of the end (#2151 Step 4b, Z1): at the side's own tx_abort, or at the end. */
	told?: boolean;
	/** The scope sequence of the side's attempt record, once it is on disk (#2151 Step 4a). */
	recorded?: number;
	/** The record's withdrawal was tried: written, or its failure handled. */
	withdrawing?: boolean;
	/** The record's withdrawal is on disk. */
	withdrawn?: boolean;
	/** The side has sent its own tx_abort. */
	abortSent?: boolean;
	/** The text of the side's own tx_abort or decline, which its end repeats. */
	sent?: string;
	/** The quote giver is this side (#2151 Step 4c1, section 2), set with the snapshot. */
	giver?: boolean;
	/** At the taker: the giver's tx_signatures, copied. */
	giverFunding?: Buffer;
	/** The funding step started (5.3 or 5.4). */
	fundingStarted?: boolean;
	/** In the funding step, until its hand-off or its failure: a peer tx_abort or tx_signatures is held here. */
	funding?: boolean;
	waiting?: { type: number; payload: Buffer }[];
	deadline?: ReturnType<typeof setTimeout>;
	reply?: ReturnType<typeof setTimeout>;
	phase?: ReturnType<typeof setTimeout>;
	chain: Promise<void>;
	ended: boolean;
	endText?: string;
}

/** A released candidate's channel (#2151 Step 4c1, section 8.1 step 4). */
interface IReleased {
	peer: string;
	digest: string;
	/** The candidate's txid, display order; empty when the scope did not read. */
	candidate: string;
	role: 'giver' | 'taker';
	/** The released attempt's id, when known: its frames are dropped. */
	attempt?: Buffer;
	/** Our exact tx_signatures, read back from disk; absent when the scope did not read. */
	wire?: Buffer;
	/** The taker's assembled candidate, read back from disk. */
	transaction?: Buffer;
	/** The giver's funded candidate. */
	funded?: Buffer;
	unanswered?: boolean;
	timer?: ReturnType<typeof setTimeout>;
	/** Refused once on this connection. */
	refused?: boolean;
	/** A peer tx_abort echoed once on this connection. */
	echoed?: boolean;
	/** The replay of 11.2 ran on this connection. */
	replayed?: boolean;
	/** The rebroadcast of 11.2 ran on this connection. */
	rebroadcast?: boolean;
	/** An invalid taker packet was reported on this connection (5.5). */
	takerReported?: boolean;
	funding?: IFinalConversionFunding;
	ref?: IFinalFundingReference;
	/**
	 * The peer's lock of the candidate passed on, or is on disk (#2151 Step
	 * 5a, 4.6 and amendment v2.1 item 1): the peer's updates are parked
	 * until our confirmation instead of refused.
	 */
	peerLocking?: boolean;
	/** The parked messages of this connection, in arrival order; a frame has its subtype. */
	parked?: { type: number; payload: Buffer; subtype?: number }[];
	/** This connection's channel_reestablish was handled before our record (v2.3 item 1). */
	reestablished?: boolean;
	/** The report of an entry whose scope did not read, which the conflict exchange answers with (#2151 Step 6b, section 3 check 3). */
	unread?: string;
	/** The host refused or threw for the timeout's cancel: the timeout does not ask again in this process (#2151 Step 6c1, v1.1 item 7). */
	hostRefused?: boolean;
	/** Our cancel lost to the candidate, reported once in this process (#2151 Step 6c1, section 5). */
	cancelLost?: boolean;
	/** The giver's timeout lookup is out (#2151 Step 6c1, section 7): one at a time. */
	looking?: boolean;
	/** The block height of the last lookup: one per block. */
	lookedAt?: number;
	/** lookupFailed was reported since the last lookup that read an answer (v1.1 item 16). */
	lookupReported?: boolean;
	/** The lookup found a candidate that does not check: never cancelled automatically. */
	lookupStopped?: boolean;
	/** The tip at which a clean absence last sent our candidate: once per tip (#2151 Step 6c2, section 1). */
	absentAt?: number;
	/** Its place among its parent's released candidates, oldest first (#2241). */
	order: number;
	/** The parent's other released candidates, on the channel's active entry only (#2241). */
	siblings?: IReleased[];
	/** The candidate branch is an asset's. */
	toAsset?: boolean;
}

/** This side holds the entry's candidate fully signed. */
const signedOf = (e: IReleased): Buffer | undefined =>
	e.role === 'taker' ? e.transaction : e.funded;
/** Every released candidate of the entry's parent, oldest first (#2241). */
const groupOf = (e: IReleased): IReleased[] =>
	e.siblings?.length
		? [...e.siblings, e].sort((a, b): number => a.order - b.order)
		: [e];
/** The outpoints a release's inputs at `indexes` spend. */
const releaseOutpoints = (
	f: IFinalConversionFunding,
	indexes: readonly number[]
): string[] => {
	const { ins } = Transaction.fromHex(f.unsigned);
	return indexes.map((i): string => outpointOf(ins[i]));
};
/** The terms a release recorded, or undefined for one from before #2241. */
function releasedTerms(
	f: IFinalConversionFunding
): IAssetConversionTerms | undefined {
	if (f.conversionTerms === undefined) return undefined;
	const terms = canonicalAssetConversionTerms(
		JSON.parse(
			Buffer.from(f.conversionTerms, 'hex').toString('utf8')
		) as IAssetConversionTerms
	);
	// A replacement repeats the trade, not the name of what it replaced.
	const { replaces: _replaced, ...trade } = terms;
	return trade;
}

/** A channel's conversion as a reestablish sees it (#2151 Step 5a, section 7). */
interface IMixedState {
	/** The released candidate has a live lock entry. */
	live: boolean;
	/** The candidate's txid and its parent's, display order. */
	candidate: string;
	parent: string;
	/** Our record adopts the candidate. */
	adopted: boolean;
	/** The peer's N + 1 commit nonce on the candidate, from its tx_complete. */
	peerNextNonce?: string;
}

/** What the exit readers take of a released candidate (#2151 Step 4c2). */
export interface IReleasedConversionExit {
	/** The candidate's txid, display order; empty when the scope did not read. */
	candidate: string;
	/** The candidate's funding output, `txid:index`. */
	candidateOutpoint?: string;
	/** The parent output the release's terms name, `txid:index`. */
	parentOutpoint?: string;
	/** The output the candidate's shared input spends, `txid:index`. */
	sharedOutpoint?: string;
	/** The parent's other released candidates (#2241), any of which may confirm instead. */
	siblings?: { candidate: string; candidateOutpoint: string }[];
}

interface IAssembly {
	attempt: Buffer;
	receiver: AssetOpenObjectReceiver;
	timer: ReturnType<typeof setTimeout>;
}

const HOST_MEMBERS = [
	'conversionTerms',
	'verifyConversionTerms',
	'abandonConversion',
	'proposeConversion',
	'describeConversion',
	'prepareConversion',
	'signConversionExits',
	'verifyConversionExits',
	'retainConversionExits',
	'signConversionFunding',
	// #2151 Step 5a (section 8): the lock's verify and the adoption's confirm.
	'verifyConversionFunding',
	'confirmConversionFunding',
	// #2151 Step 5b (6.5): the retraction after a reorganisation.
	'retractConversionFunding',
	// #2151 Step 6a (section 4, Q3): the revert, so bit 463 needs it.
	'revertConversionFunding',
	// #2151 Step 6c1 (section 1): the cancel. A released conversion whose
	// host cannot sign one has no way back but a force close.
	'signConversionCancel'
] as const;

/** The states after equal layout_acks (#2151 Step 4b). */
const SIGNING: ReadonlySet<State> = new Set<State>([
	'agreed',
	'constructing',
	'securing',
	'secured'
]);
/** What a released channel's peer may not send (10.2), besides the commitment updates. */
const RELEASED_REFUSED: ReadonlySet<number> = new Set([
	M.REVOKE_AND_ACK,
	M.START_BATCH,
	M.SHUTDOWN,
	M.CLOSING_COMPLETE,
	M.CLOSING_SIG,
	M.SPLICE,
	M.SPLICE_ACK,
	M.STFU,
	M.TX_INIT_RBF,
	M.TX_ACK_RBF
]);
/** What a released entry parks once the peer locked (#2151 Step 5a, v2.1 item 9), besides the commitment updates and commitment_signed. */
const RELEASED_PARKED: ReadonlySet<number> = new Set([
	M.REVOKE_AND_ACK,
	M.START_BATCH,
	M.SHUTDOWN
]);
/** The parked messages a connection holds before the next one is refused (v2.1 item 10). */
const PARKED_LIMIT = 16;
/** What a released entry drops with no warning (section 8.2). */
const RELEASED_DROPPED: ReadonlySet<number> = new Set([
	M.SPLICE_LOCKED,
	M.TX_ADD_INPUT,
	M.TX_ADD_OUTPUT,
	M.TX_REMOVE_INPUT,
	M.TX_REMOVE_OUTPUT,
	M.TX_COMPLETE
]);
/** What an attempt in a signing state owns, besides its candidate's commitment_signed. */
const SIGNING_TYPES: ReadonlySet<number> = new Set([
	M.STFU,
	M.SPLICE,
	M.SPLICE_ACK,
	M.TX_ABORT,
	M.TX_ADD_INPUT,
	M.TX_ADD_OUTPUT,
	M.TX_REMOVE_INPUT,
	M.TX_REMOVE_OUTPUT,
	M.TX_COMPLETE,
	M.TX_SIGNATURES,
	M.TX_INIT_RBF,
	M.TX_ACK_RBF
]);
/** The construction messages a signing attempt drops while it aborts. */
const CONSTRUCTION: ReadonlySet<number> = new Set([
	M.TX_ADD_INPUT,
	M.TX_ADD_OUTPUT,
	M.TX_REMOVE_INPUT,
	M.TX_REMOVE_OUTPUT,
	M.TX_COMPLETE
]);
/** The turns the construction takes. */
const TURNS: ReadonlySet<number> = new Set([
	M.TX_ADD_INPUT,
	M.TX_ADD_OUTPUT,
	M.TX_COMPLETE
]);

const bytesIn = (v: unknown, min: number, max: number): v is Buffer =>
	Buffer.isBuffer(v) && v.length >= min && v.length <= max;
const pairCopy = (p: AssetOpenPair<Buffer>): AssetOpenPair<Buffer> => [
	Buffer.from(p[0]),
	Buffer.from(p[1])
];
const isRecord = (v: unknown): v is Record<string, unknown> =>
	!!v && typeof v === 'object' && !Array.isArray(v);

const validMargin = (margin: unknown): margin is number =>
	Number.isSafeInteger(margin) &&
	(margin as number) >= 0 &&
	(margin as number) <= MAX_SPLICE_FEERATE_PERKW;

/**
 * Whether a host has the whole conversion surface: version 1, a margin in
 * bounds and the fifteen members. `signConversionBump` (Step 6d) is
 * optional.
 */
export function completeAssetConversionHost(
	host: unknown
): host is IAssetConversionHost {
	const h = host as Partial<IAssetConversionHost> | null | undefined;
	return (
		!!h &&
		h.assetConversionVersion === 1 &&
		validMargin(h.conversionFeerateMarginPerKw) &&
		HOST_MEMBERS.every((name) => typeof h[name] === 'function')
	);
}

export interface IAssetConversionDeps {
	/** The node's live init. */
	localFeatures: () => FeatureFlags | undefined;
	/** The peer's live init. */
	remoteFeatures: (peer: string) => FeatureFlags | undefined;
	/** The final transport's connection for the channel is established. */
	connected: (id: string) => boolean;
	/** The live funding reached its depth. */
	hasDepth: (id: string) => boolean;
	/** A plain splice is quiescent or an asset splice is negotiating. */
	busy: (id: string) => boolean;
	/**
	 * #2187 Step 6c2 (3.1): why the channel's asset payments hold a
	 * conversion now (an asset update round in flight or standing, or a
	 * settle or fail owed upstream for a forward over it), or undefined.
	 */
	paymentsHold?: (id: string) => string | undefined;
	/** Resolves once the final and asset update queues ran what they held. */
	settled: (id: string) => Promise<void>;
	height: () => number;
	send: (peer: string, type: number, payload: Buffer) => void;
	disconnect: (peer: string) => void;
	report: (id: string, reason: string) => void;
	/** The quiescence deadline. */
	timeoutMs?: number;
	/**
	 * The final opening's store, offered or not: the attempt records are
	 * written and read through its branch readers (#2151 Step 4a).
	 */
	storage?: SqliteStorage;
	/** The local funding feerate estimate in sat/kw; none counts as no estimate. */
	feerateEstimate?: () => Promise<number | null | undefined>;
	/** Whether a peer wallet input is unspent (#2151 Step 4c1, 5.2). */
	verifyInput?: (input: {
		txid: Buffer;
		vout: number;
		scriptPubKey: Buffer;
	}) => Promise<'unspent' | 'spent-or-missing' | 'spent' | 'unknown'>;
	/** Broadcast a transaction (7.1). */
	broadcast?: (raw: Buffer) => void;
	/** Watch a candidate's funding output at the channel's minimum depth (7.1). */
	watch?: (id: string, ref: IFinalFundingReference) => void;
	/** Refuse a released channel's peer: a warning, then a disconnect (10.2). */
	refuse?: (peer: string, id: string, text: string) => void;
	/** The released candidates' lock and adoption (#2151 Step 5a). */
	lock?: ConversionLockCoordinator;
	/** The channel is held: its adopted conversion's funding left the chain (#2151 Step 5b, 6.4). */
	held?: (id: string) => boolean;
	/** Refuse a held channel's peer: a warning, and with `disconnect` a recycle (v1.1 item 7). */
	refuseHeld?: (peer: string, id: string, disconnect: boolean) => void;
	/** A held channel's refused update_fulfill_htlc, for its preimage (v1.1 item 8, v1.2 item 2). */
	heldFulfil?: (id: string, payload: Buffer) => void;
	/** Test only: the giver's reply timer (section 9). */
	giverReplyMs?: number;
	/** Watch a released candidate's own inputs for a spend elsewhere (#2151 Step 6b, section 1). */
	watchInputs?: (
		id: string,
		candidate: string,
		inputs: IConversionInputWatch[]
	) => void;
	/** Drop a candidate's input watches (section 1). */
	unwatchInputs?: (id: string, candidate: string) => void;
	/** The conflict exchange (#2151 Step 6b, sections 2 and 7). */
	conflict?: IConversionConflictHooks;
	/** The revert hook's dry refusal with its kind: the cancel's check 6 (#2151 Step 6c1, v1.1 item 6). */
	revertRefusal?: (id: string) => IConversionRevertRefusal | undefined;
	/** A verdict is held for the digest, in memory or as its row: the cancel's check 6b (v1.1 item 11). */
	conflictHeld?: (id: string, digest: string) => boolean;
	/** The chain watcher forgets these txids' queued broadcasts (v1.1 item 4). */
	voidBroadcast?: (txids: string[]) => void;
	/** The node's chain port, read at each use (#2151 Step 6b, section 1). */
	chain?: () => IConversionChain | undefined;
	/** A close of the channel is observed, a mempool-only one included (#2151 Step 6c2, section 1 guard 6). */
	closeObserved?: (id: string) => boolean;
	/**
	 * An exit is requested or a simple close started, read directly; true
	 * when the read throws (#2151 Step 6c2, v1.1 item 1, guard 7a).
	 */
	exitOrClosing?: (id: string) => boolean;
}

const message = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);
/**
 * The end that settles a release's attempt record (#2151 Steps 6a and
 * 6c2): a revert or a parent close. A stuck conversion was adopted first,
 * so its record is the adoption's.
 */
const settledEnd = (
	ended: readonly IEndedConversion[],
	attempt: string
): 'conflict' | 'parent-close' | undefined => {
	for (const r of ended)
		if (r.attempt === attempt && r.cause !== 'stuck') return r.cause;
	return undefined;
};
const roleOf = (opener: boolean): 'opener' | 'acceptor' =>
	opener ? 'opener' : 'acceptor';
const directionOf = (
	parent: IAssetConversionParent
): IAssetConversionTerms['direction'] =>
	parent.type === 'plain' ? 'to-asset' : 'to-plain';
const unref = (timer: ReturnType<typeof setTimeout>): void => {
	(timer as { unref?: () => void }).unref?.();
};
const termsCopy = (terms: IAssetConversionTerms): IAssetConversionTerms =>
	JSON.parse(JSON.stringify(terms)) as IAssetConversionTerms;

/**
 * sha256('asset-conversion-attempt/v2\0' || id || txid (internal order) ||
 * u32 BE index || D || role || nonce), where role is 0x00 when the opening's
 * opener initiates and 0x01 when its acceptor does, and nonce is the
 * initiator's 32 bytes. The two sides' attempts on one agreement therefore
 * never share an id (amendment v3.5), and two attempts with identical terms
 * on an unchanged parent get different ids (#2151, the attempt-id nonce).
 */
function attemptId(
	id: string,
	txid: string,
	outputIndex: number,
	digest: Buffer,
	openerInitiates: boolean,
	nonce: Buffer
): Buffer {
	if (!Buffer.isBuffer(nonce) || nonce.length !== NONCE_BYTES)
		throw new Error('Asset conversion nonce must be 32 bytes');
	const index = Buffer.alloc(4);
	index.writeUInt32BE(outputIndex);
	return sha256(
		Buffer.concat([
			Buffer.from('asset-conversion-attempt/v2\0', 'ascii'),
			Buffer.from(id, 'hex'),
			Buffer.from(txid, 'hex').reverse(),
			index,
			digest,
			Buffer.from([openerInitiates ? 0 : 1]),
			nonce
		])
	);
}

/** The host's context, rebuilt from an attempt record (#2151 Step 4a). */
function recordContext(
	channelId: string,
	r: IConversionAttemptFields
): IAssetConversionContext {
	return {
		channelId,
		peer: r.peer,
		attempt: Buffer.from(r.attempt, 'hex'),
		isInitiator: r.isInitiator,
		isOpener: r.isOpener,
		parent: { ...r.parent },
		direction: r.direction
	};
}

/** The key of a withdrawn attempt: its channel and its attempt id. */
const withdrawnKey = (id: string, attempt: Buffer): string =>
	id + ':' + attempt.toString('hex');

/** A seen candidate's witnesses against the released facts (7.3): the shared key-path spend and every wallet witness. */
function checkConversionWitnesses(
	f: ReturnType<typeof conversionFundingFacts>,
	tx: Transaction
): void {
	const { c } = f;
	if (tx.getId() !== c.tx.getId() || tx.ins.length !== c.tx.ins.length)
		throw new Error('Asset conversion candidate differs from its release');
	const prevouts = { scripts: c.scripts, values: c.values.map(BigInt) };
	for (const [index, input] of tx.ins.entries()) {
		if (index === c.sharedIndex) {
			const w = input.witness;
			if (
				w.length !== 1 ||
				w[0].length !== 64 ||
				!ecc.verifySchnorr(c.digest, c.scripts[index].subarray(2), w[0])
			)
				throw new Error('Invalid shared funding signature');
			continue;
		}
		const error = validateFundingWitness(tx, index, input.witness, prevouts);
		if (error) throw new Error(error);
	}
}

/**
 * The conversion side of a channel manager. Without the generation 6
 * original wallet, the final transport and the three host members it
 * offers nothing: it answers terms with a decline and holds nothing.
 */
export class AssetConversionTransport {
	private readonly attempts = new Map<string, IAttempt>();
	private readonly assembling = new Map<string, IAssembly>();
	/** The no-transport responder's last attempt answered, per peer. */
	private readonly answered = new Map<string, string>();
	/**
	 * Attempts the initiator ended in `announced` before any reply, by
	 * channel and attempt id, each for the reply bound. The peer's reply may
	 * still be on the wire, so a retry with the same id could take that
	 * stale reply as its own. Each start draws a fresh nonce, so the id
	 * repeats only through a repeating random source: this guards against
	 * that alone, kept as a second line (#2151, the attempt-id nonce).
	 */
	private readonly withdrawn = new Map<
		string,
		{ peer: string; attempt: Buffer; timer: ReturnType<typeof setTimeout> }
	>();
	/**
	 * Withdrawals that failed and were reported (#2151 Step 4a, amendment
	 * B1), by channel: the record's scope sequence, its attempt id when
	 * known and the canonical reason its end chose. The orphan at that
	 * sequence is withdrawn with that reason, and its failures are not
	 * reported again.
	 */
	private readonly unwithdrawn = new Map<
		string,
		{ sequence: number; attempt?: string; reason: string }
	>();
	/** The memory end of each channel (#2151 E1b, B3 step 2), until its next attempt opens. */
	private readonly ends = new Map<string, IConversionStatus>();
	/**
	 * The startup sweep could not list the scope (amendment B1): its error,
	 * until the first orphan met reports it.
	 */
	private unswept?: { error?: string };
	/**
	 * Pre-restart records the host has not heard of (amendment D1), by
	 * channel: the sequence of an open record from before this process. The
	 * sweep notes each record it listed but could not read. After a failed
	 * listing, a channel's first COUNT notes its odd count: every own record
	 * follows a `start` or `assess`, which counts first. The key stays, with
	 * no sequence, once the host is told or when that first count was even.
	 */
	private readonly untold = new Map<string, number | undefined>();
	/**
	 * The candidate of the channel's last attempt that reached `finalize`
	 * (#2151 Step 4b, W1), until the peer disconnects: a late
	 * `commitment_signed` naming it is dropped, and writes nothing.
	 */
	private readonly tombstones = new Map<
		string,
		{ peer: string; candidate: Buffer }
	>();
	/** Each received commitment_signed's decoded funding_txid, decoded once. */
	private readonly fundingTxids = new WeakMap<Buffer, Buffer | null>();
	/** Released candidates' channels (#2151 Step 4c1, section 8), quiet for good. */
	private readonly released = new Map<string, IReleased>();
	/** Channels whose scope the sweep could not read, left to their first use (8.4). */
	private readonly unsettled = new Set<string>();
	/**
	 * The open record's sequence of each channel the sweep left to its first
	 * use: once that read settles with no release, the orphan rule tells its
	 * host in the same start (#2151 Step 4c2, 6).
	 */
	private readonly unsettledSequence = new Map<string, number>();
	/** Channels read on their first use (8.4), once per channel per process; only ids with a final opening. */
	private readonly firstUse = new Set<string>();
	/** Our tx_abort for a candidate not funded here, by channel, for this connection (section 11.2): its one echo is dropped. */
	private readonly unknownSent = new Map<string, { peer: string }>();
	/**
	 * Channels whose conversion-attempt scope did not read for the recorded-id
	 * check, with their peer: reported once per channel per connection, so a
	 * burst of terms makes one report (#2151, the attempt-id nonce).
	 */
	private readonly unreadReported = new Map<string, { peer: string }>();
	/** Tells of `abandonConversion` the host has not answered, by channel and attempt id, with their count. */
	private readonly pendingTells = new Map<string, number>();
	/** Attempts told in this start, by channel and attempt id (section 12). */
	private readonly toldNow = new Set<string>();
	/** Reverts whose host call is out, by channel and final digest (#2151 Step 6a, section 4). */
	private readonly revertTells = new Set<string>();
	/** Attempts whose host answered while their record was an orphan: marked told at its withdrawal. */
	private readonly toldOk = new Set<string>();
	/** `restoreReleased` ran: a later first-use entry restores its own watch and rebroadcast (section 8.4). */
	private restoredReleased = false;
	/** A next_funding_txid the conversion took on this connection, answered once it is established (11.2). */
	private readonly reconnects = new Map<
		string,
		{ peer: string; txid: string }
	>();
	/**
	 * The hold's peer refusals by channel (#2151 Step 5b, v1.1 item 7): a
	 * warning went on this connection, and the peer was disconnected in this
	 * process.
	 */
	private readonly heldRefusals = new Map<
		string,
		{ peer: string; warned: boolean; disconnected: boolean }
	>();
	/** Cancels in flight, by channel and digest (#2151 Step 6c1, v1.1 item 7). */
	private readonly cancelling = new Map<string, Promise<CancelOutcome>>();
	/** Bumps in flight, by channel and digest (#2151 Step 6d, section 4.5). */
	private readonly bumping = new Map<string, Promise<BumpOutcome>>();

	constructor(
		private readonly runtime: IFinalOpeningRuntime | undefined,
		private readonly host: IAssetConversionHost | undefined,
		private readonly deps: IAssetConversionDeps
	) {}

	private get offered(): boolean {
		return !!this.runtime && !!this.host;
	}

	/** Whether local starts of adds, fee updates, splices and conversions are refused. */
	held(id: string): boolean {
		return !!this.attempts.get(id)?.held;
	}

	/**
	 * The channel's conversion status for its listing row (#2151 E1b, B3):
	 * the live attempt, then the memory end, then the store's fold. Only
	 * those three are read, never a member that may withdraw, restore or
	 * mark (S5), so a listing changes no transport state; a read that throws
	 * gives `unreadable` and the listing still answers.
	 */
	status(id: string): IConversionStatus | undefined {
		try {
			const a = this.attempts.get(id);
			// A replacement in negotiation leaves the released candidate the
			// channel's conversion (#2241).
			if (a?.replaces && !a.ended) {
				const status = this.records?.conversionStatusRecords(id);
				return status && { ...status, replacing: true };
			}
			if (a && !a.ended)
				return {
					state: 'pending',
					// R3: each field from the step that makes it. An acceptor's id
					// is the peer's until its parent read, which its id check
					// follows in the same turn.
					...(a.attempt &&
						a.terms &&
						(a.initiator || a.direction) && {
							attempt: a.attempt.toString('hex'),
							giver: a.terms.giver,
							isInitiator: a.initiator
						}),
					...(a.direction && { direction: a.direction }),
					...(a.recorded !== undefined &&
						a.agreement && { agreementDigest: a.agreement.toString('hex') })
				};
			const end = this.ends.get(id);
			if (end) return { ...end };
			return this.records?.conversionStatusRecords(id);
		} catch {
			return { state: 'unreadable' };
		}
	}

	/** The store's branch readers, for the attempt records. */
	private get records(): IFinalBranchReaders | undefined {
		return this.deps.storage
			? finalBranchReaders(this.deps.storage)
			: undefined;
	}

	/**
	 * Quiet (#2151 Step 4a, section 3.1 and amendment B1): the scope's count
	 * is odd and a live attempt of this process holds the record at that
	 * count, which is one COUNT and a map lookup. An odd count that no live
	 * attempt holds is an orphan: it is withdrawn here and never makes the
	 * channel quiet, since nothing is signed in this build.
	 */
	quiet(id: string): boolean {
		// A released channel is quiet for good (#2151 Step 4c1, 10.1).
		if (this.releasedFor(id)) return true;
		const count = this.count(id);
		if (count === undefined || count % 2 === 0) return false;
		if (this.holds(id, count)) return true;
		this.orphan(id, count);
		return false;
	}

	/**
	 * Whether a record refuses a new conversion of the channel (amendment
	 * B1): a live attempt holds it, or it is an orphan that could not be
	 * withdrawn when met here.
	 */
	private recordOpen(id: string): boolean {
		if (this.releasedFor(id)) return true;
		const count = this.count(id);
		if (count === undefined || count % 2 === 0) return false;
		return this.holds(id, count) || !this.orphan(id, count);
	}

	/**
	 * The scope's count, one COUNT, read only when the storage can convert
	 * asset channels (amendment D2): a copy never runs the orphan rule, and
	 * its own gates refuse its updates and splices. After a failed listing,
	 * a channel's first count notes its pre-restart record (D1).
	 */
	private count(id: string): number | undefined {
		const records = this.records;
		if (!records || !this.deps.storage?.canConvertAssetChannels)
			return undefined;
		const count = records.conversionAttemptRows(id);
		if (this.unswept && !this.untold.has(id))
			this.untold.set(id, count % 2 === 1 ? count : undefined);
		return count;
	}

	/** A live attempt holds its record at `count` until it tries the withdrawal. */
	private holds(id: string, count: number): boolean {
		const a = this.attempts.get(id);
		return !!a && !a.ended && !a.withdrawing && a.recorded === count;
	}

	/**
	 * Withdraw the orphan record at `count` (amendment B1), by sequence: with
	 * the reason of the end whose withdrawal failed when this process has
	 * it, else "Asset conversion ended by a restart". A failure is reported
	 * once per record. The host hears of a pre-restart record it has not
	 * heard of (amendment D1) once the record is read, and only once; any
	 * other orphan's end already told it. When the startup sweep could not
	 * list the scope, the listing's failure is reported through the first
	 * orphan met. Reports and host calls run in one microtask, outside any
	 * update path. True once nothing is open at `count`. Since #2151 Step 6a
	 * (v1.1 item 1) a reverted release's record is closed with the revert's
	 * reason instead, and its host never hears `abandonConversion`; since
	 * #2151 Step 6c2 (section 2.2) a parent-closed release's the same way,
	 * with its own reason.
	 */
	private orphan(id: string, count: number): boolean {
		const known = this.unwithdrawn.get(id);
		const entry = known?.sequence === count ? known : undefined;
		const reason = entry?.reason ?? RESTART;
		const unswept = this.unswept;
		// A record from before this process that the host has not heard of
		// (amendment D1). Any other orphan, such as a record of an attempt
		// this process ended, was told by that end.
		const tell = this.offered && this.untold.get(id) === count;
		let attempt = entry?.attempt;
		let record: IConversionAttemptFields | undefined;
		let failure: string | undefined;
		let withdrawn = false;
		let ended = false;
		try {
			const records = this.records!;
			if (attempt === undefined || tell) {
				const open = records.openConversionAttempt(id);
				if (open && open.sequence !== count) throw new Error(NOT_RECORDED);
				if (open) {
					const { sequence: _sequence, ...fields } = open;
					record = fields;
					attempt = open.attempt;
				}
			}
			// A reverted release is settled (#2151 Step 6a, v1.1 item 1): the
			// row is on disk and its record's close is not, as after a crash
			// between the two or a failed close. So is a parent-closed one,
			// closed with its own reason (#2151 Step 6c2, section 2.2). A
			// stuck one was adopted, and its record closed as such.
			const end =
				attempt !== undefined
					? settledEnd(records.endedConversions(id), attempt)
					: undefined;
			ended = end !== undefined;
			if (end === 'parent-close')
				records.closeParentClosedConversionAttempt(id, count);
			else if (end === 'conflict')
				records.closeRevertedConversionAttempt(id, count);
			// No open record: the read pulled in its withdrawal from the device.
			else if (attempt !== undefined)
				records.withdrawConversionAttempt(id, count, attempt, reason);
			withdrawn = true;
		} catch (error) {
			if (!entry) {
				failure = WITHDRAWAL_FAILED + message(error);
				this.unwithdrawn.set(id, {
					sequence: count,
					...(attempt !== undefined && { attempt }),
					reason
				});
			} else if (entry.attempt === undefined) entry.attempt = attempt;
		}
		if (withdrawn && known) this.unwithdrawn.delete(id);
		if (
			withdrawn &&
			attempt !== undefined &&
			this.toldOk.delete(id + ':' + attempt)
		)
			this.toldDrops(id, attempt);
		const listing = unswept?.error;
		if (unswept) unswept.error = undefined;
		// An ended release's host hears nothing here: it is told of the
		// revert or the parent close instead (section 4).
		const host = tell && record && !ended ? this.host : undefined;
		if (host || ended) this.untold.set(id, undefined);
		if (listing === undefined && failure === undefined && !host)
			return withdrawn;
		queueMicrotask(() => {
			try {
				if (listing !== undefined)
					this.deps.report(id, WITHDRAWAL_FAILED + listing);
				if (failure !== undefined) this.deps.report(id, failure);
				if (!host || !record) return;
				const ctx = recordContext(id, record);
				const told = record.attempt;
				this.toldNow.add(id + ':' + told);
				void this.abandonCall(id, ctx, RESTART).then((r) => {
					if (r.ok) this.toldDrops(id, told);
					else if (r.error !== undefined)
						this.deps.report(
							id,
							'Asset conversion host abandon failed: ' + r.error
						);
				});
			} catch {
				// Contained: nothing reaches the reader.
			}
		});
		return withdrawn;
	}

	/**
	 * The startup sweep (#2151 Step 4a, section 4.5 and amendments A6 and
	 * B1), run by the manager's constructor before any peer can connect:
	 * every record an earlier process left open is withdrawn at once. A
	 * channel whose withdrawal fails is left an orphan, withdrawn when it is
	 * met. When the node offers conversion, the host hears the end of every
	 * open record found, written or not, and the failures are reported, both
	 * in one microtask after the constructor returns, once the node listens.
	 * A record listed but not read is told when an orphan read first learns
	 * its attempt id (amendment D1). Nothing reaches the constructor: when
	 * the scope cannot be listed, every open record is an orphan, the host
	 * hears of the one at each channel's first count when it is met, and the
	 * failure is reported with the first.
	 */
	sweep(): void {
		let swept: ISweptConversionAttempt[] = [];
		try {
			if (!this.deps.storage?.canConvertAssetChannels) return;
			const run = this.records?.withdrawOpenConversionAttempts;
			if (!run) return;
			swept = run(RESTART);
			// #2308: the ended conversions' wallet inputs go back to the
			// device before any attempt can bind them. It never throws.
			this.records?.releaseEndedConversionInputs();
			for (const s of swept) {
				// A released candidate keeps its record open and its host untold
				// (#2151 Step 4c1, 10.1); a scope that did not read is left to
				// its first use (section 8.4), not filed as a failed withdrawal.
				if (s.released) {
					this.restoreSwept(s);
					continue;
				}
				if (s.unreadable) {
					this.unsettled.add(s.channelId);
					this.unsettledSequence.set(s.channelId, s.sequence);
					continue;
				}
				if (s.error === undefined) continue;
				this.unwithdrawn.set(s.channelId, {
					sequence: s.sequence,
					...(s.record && { attempt: s.record.attempt }),
					reason: RESTART
				});
				if (!s.record) this.untold.set(s.channelId, s.sequence);
			}
		} catch (error) {
			this.unswept = { error: message(error) };
			this.queueTold();
			this.queueRevertTold();
			return;
		}
		this.registerReleased();
		swept = swept.filter((s) => !s.released && !s.unreadable);
		if (swept.length) {
			const host = this.offered ? this.host : undefined;
			queueMicrotask(() => {
				for (const s of swept)
					try {
						if (s.error !== undefined)
							this.deps.report(s.channelId, WITHDRAWAL_FAILED + s.error);
						if (!host || !s.record) continue;
						const ctx = recordContext(s.channelId, s.record);
						const told = s.record.attempt;
						this.toldNow.add(s.channelId + ':' + told);
						void this.abandonCall(s.channelId, ctx, RESTART).then((r) => {
							if (r.ok) this.toldDrops(s.channelId, told);
							else if (r.error !== undefined)
								this.deps.report(
									s.channelId,
									'Asset conversion host abandon failed: ' + r.error
								);
						});
					} catch {
						// Contained: the next record is still told.
					}
			});
		}
		this.queueTold();
		this.queueRevertTold();
	}

	/**
	 * Every released, unconfirmed candidate gets its entry at start (#2151
	 * Step 5a, 6.2 and amendment v2.1 item 11), at any parity of its attempt
	 * count: the channels come from the `conversion` rows, not the sweep's
	 * listing of open records. A scope that does not read stays with the
	 * sweep's paths, and fails closed when a record could rest on it.
	 */
	private registerReleased(): void {
		const storage = this.deps.storage!;
		const readers = this.records;
		if (!readers) return;
		for (const id of readers.conversionChannels()) {
			if (this.released.has(id) || this.unsettled.has(id)) continue;
			try {
				const session = storage.loadFinalOpeningSession(id);
				if (!session) continue;
				let found: IReleasedFinalConversion[];
				try {
					found = storage.releasedFinalConversions(id);
				} catch {
					// An odd count is the sweep's; an even one fails closed only
					// when a record could rest on the unread scope.
					if (readers.conversionAttemptRows(id) % 2 === 0 && this.recorded(id))
						this.unsettled.add(id);
					continue;
				}
				if (found.length) this.restore(id, session.peer, found);
			} catch {
				this.unsettled.add(id);
			}
		}
	}

	/** Whether the channel has a `channel-type` record; a read that throws counts as one. */
	private recorded(id: string): boolean {
		try {
			return !!this.deps.storage?.loadFinalChannelTypeRecords(id).length;
		} catch {
			return true;
		}
	}

	/**
	 * A swept channel with a released candidate: its entry, read strictly,
	 * or its first use (8.3, 8.4). A swept record of a reverted release is
	 * settled (#2151 Step 6a, v1.1 item 1): the sweep closed it, or left it
	 * to the orphan guard, so it has no entry and no first use; so is one of
	 * a parent-closed release (#2151 Step 6c2, section 2.2).
	 */
	private restoreSwept(s: ISweptConversionAttempt): void {
		const storage = this.deps.storage!;
		try {
			const peer =
				s.record?.peer ?? storage.loadFinalOpeningSession(s.channelId)?.peer;
			const found = storage.releasedFinalConversions(s.channelId);
			const attempt = s.record?.attempt;
			if (
				!found.length &&
				attempt !== undefined &&
				this.records &&
				settledEnd(this.records.endedConversions(s.channelId), attempt)
			)
				return;
			if (!found.length || peer === undefined) throw new Error(NOT_RELEASED);
			this.restore(
				s.channelId,
				peer,
				found,
				s.record ? Buffer.from(s.record.attempt, 'hex') : undefined
			);
		} catch {
			this.unsettled.add(s.channelId);
			this.unsettledSequence.set(s.channelId, s.sequence);
		}
	}

	/**
	 * Section 12's told pass, in its own microtask, with a
	 * complete host only: every dropped candidate with an attempt and no
	 * `conversion-told` is told once more with RESTART, unless this start
	 * told its attempt already, and marked told once the host answered.
	 */
	private queueTold(only?: string): void {
		if (!this.offered) return;
		queueMicrotask(() => {
			try {
				const storage = this.deps.storage!;
				for (const d of storage.untoldFinalConversionDrops()) {
					const key = d.channelId + ':' + d.attempt;
					if (
						(only !== undefined && d.channelId !== only) ||
						!d.record ||
						this.toldNow.has(key) ||
						this.holdsRelease(d.channelId, d.attempt)
					)
						continue;
					this.toldNow.add(key);
					const ctx = recordContext(d.channelId, d.record);
					void this.abandonCall(d.channelId, ctx, RESTART).then((r) => {
						if (r.ok) this.markTold(d.channelId, d.digest);
						else if (r.error !== undefined)
							this.deps.report(
								d.channelId,
								'Asset conversion host abandon failed: ' + r.error
							);
					});
				}
			} catch {
				// Contained: the next start tells again.
			}
		});
	}

	/** The host answered the tell of `attempt`: its dropped candidates are marked told (section 12). */
	private toldDrops(id: string, attempt: string): void {
		try {
			if (this.holdsRelease(id, attempt)) return;
			for (const d of this.deps.storage?.untoldFinalConversionDrops() ?? [])
				if (d.channelId === id && d.attempt === attempt)
					this.markTold(id, d.digest);
		} catch {
			// Contained: the told pass of the next start tells again.
		}
	}

	/**
	 * Whether the told pass holds a drop of `attempt` (section 12): the
	 * channel has a released, undropped candidate, or its scope does not
	 * read. Before the record the skip is per channel, not per id: every
	 * untold drop of the channel stays untold. From the record on (#2151
	 * Step 5a, 4.4) only a drop under an adopted release's attempt id is
	 * held, and every one when that cannot be read.
	 */
	private holdsRelease(id: string, attempt: string): boolean {
		const readers = this.records;
		if (!readers) return this.released.has(id);
		try {
			const releases = readers.releasedConversionAttempts(id);
			if (!releases.length) return this.released.has(id);
			if (releases.some((r): boolean => !r.adopted)) return true;
			return releases.some((r): boolean => r.attempt === attempt);
		} catch {
			return true;
		}
	}

	/** The told pass for one channel, in its own microtask (#2151 Step 5a, 4.4): run at its confirmation. */
	queueToldFor(id: string): void {
		this.queueTold(id);
	}

	private markTold(id: string, digest: string): void {
		try {
			this.deps.storage?.recordFinalConversionTold(id, digest);
		} catch {
			// Not dropped, or not writable: the next start tells again.
		}
	}

	// ---- Released candidates (#2151 Step 4c1, sections 8 to 11) ----

	/**
	 * The channel's released entry: one a hand-off or the sweep created,
	 * else, for a channel the sweep did not settle (its listing threw or its
	 * scope did not read), the strict read on its first use, once per
	 * channel per process (8.4).
	 */
	private releasedFor(id: string): IReleased | undefined {
		const known = this.released.get(id);
		if (known) return known;
		// Fail closed (section 9): the manager refuses such a store first.
		if (!this.records && this.deps.storage?.canConvertAssetChannels)
			return this.missingReaders(id);
		if (!this.unswept && !this.unsettled.has(id)) return undefined;
		if (
			typeof id !== 'string' ||
			!/^[0-9a-f]{64}$/.test(id) ||
			this.firstUse.has(id)
		)
			return undefined;
		const storage = this.deps.storage;
		if (!storage?.canConvertAssetChannels) return undefined;
		if (!this.records?.conversionRows(id)) return undefined;
		const session = storage.loadFinalOpeningSession(id);
		if (!session) return undefined;
		this.firstUse.add(id);
		this.unsettled.delete(id);
		const sequence = this.unsettledSequence.get(id);
		this.unsettledSequence.delete(id);
		// The listing's own failure is reported with the first channel met.
		const listing = this.unswept?.error;
		if (this.unswept && listing !== undefined) {
			this.unswept.error = undefined;
			queueMicrotask(() => {
				try {
					this.deps.report(id, WITHDRAWAL_FAILED + listing);
				} catch {
					// Contained.
				}
			});
		}
		let found: IReleasedFinalConversion[];
		try {
			found = storage.releasedFinalConversions(id);
		} catch (error) {
			return this.unreadable(id, session.peer, error);
		}
		if (!found.length) {
			// Read cleanly with no release (#2151 Step 4c2, 6): the sweep's
			// open record is a pre-restart one its host has not heard of, so
			// the orphan rule tells it when it withdraws it.
			if (sequence !== undefined && sequence % 2 === 1 && !this.untold.has(id))
				this.untold.set(id, sequence);
			return undefined;
		}
		// The released attempt's id comes from the release (#2151 Step 5a,
		// section 1), so its frames are dropped (section 8.2).
		return this.restore(id, session.peer, found, undefined, true, true);
	}

	/** A conversion store whose readers this module copy cannot reach: unreadable, quiet and refused (section 9). */
	private missingReaders(id: string): IReleased | undefined {
		if (
			typeof id !== 'string' ||
			!/^[0-9a-f]{64}$/.test(id) ||
			this.firstUse.has(id)
		)
			return undefined;
		this.firstUse.add(id);
		const session = this.deps.storage?.loadFinalOpeningSession(id);
		return session
			? this.unreadable(
					id,
					session.peer,
					new Error("This engine cannot read its conversion wallet's records")
			  )
			: undefined;
	}

	/** A released channel of `peer`, if the payload names one. */
	private releasedOf(peer: string, payload: Buffer): IReleased | undefined {
		if (!Buffer.isBuffer(payload) || payload.length < 32) return undefined;
		const e = this.releasedFor(payload.subarray(0, 32).toString('hex'));
		return e && e.peer === peer ? e : undefined;
	}

	/** An entry whose scope did not read: quiet and refused, with no replay, watch or timer; reported once (8.4). */
	private unreadable(
		id: string,
		peer: string,
		error: unknown,
		role: 'giver' | 'taker' = 'taker',
		digest = '',
		attempt?: Buffer
	): IReleased {
		const text = F.unreadable + message(error);
		const entry: IReleased = {
			peer,
			digest,
			candidate: '',
			role,
			order: 0,
			...(attempt && { attempt: Buffer.from(attempt) }),
			unread: text
		};
		this.released.set(id, entry);
		queueMicrotask(() => {
			try {
				this.deps.report(id, text);
			} catch {
				// Contained.
			}
		});
		return entry;
	}

	/**
	 * The channel's released candidates read from disk (8.1 step 4, 8.3),
	 * oldest first. More than one is a replacement group (#2241): the active
	 * entry is the one our lock names, else the newest, passing over a
	 * giver's unanswered one while an older is signed.
	 */
	private restore(
		id: string,
		peer: string,
		found: readonly IReleasedFinalConversion[],
		attempt?: Buffer,
		arm = true,
		late = false
	): IReleased {
		const entries = found.map(
			(r, i): IReleased => this.releasedEntry(id, peer, r, i, attempt)
		);
		const newest = [...entries].reverse();
		const entry =
			(entries.length > 1
				? entries.find((e): boolean => this.ownLock(id, e)) ??
				  newest.find((e): boolean => !!signedOf(e) || !e.unanswered)
				: undefined) ?? newest[0];
		if (entries.length > 1)
			entry.siblings = entries.filter((e): boolean => e !== entry);
		this.activate(id, entry);
		if (arm) this.armGiverTimer(id, entry);
		// Read on its first use after the startup restore (section 8.4): its
		// watch and rebroadcast run now, as section 8.3's do.
		if (late && this.restoredReleased) this.restoreActions(id, entry);
		return entry;
	}

	private releasedEntry(
		id: string,
		peer: string,
		r: IReleasedFinalConversion,
		order: number,
		attempt?: Buffer
	): IReleased {
		let ref: IFinalFundingReference | undefined;
		let toAsset = false;
		try {
			const exits = this.records?.finalConversion(id, r.digest);
			ref = exits?.candidate.funding;
			toAsset = exits?.candidate.type === 'asset';
		} catch {
			ref = undefined;
		}
		// The release names its attempt (#2151 Step 5a, section 1).
		const released = /^[0-9a-f]{64}$/.test(r.funding.attempt ?? '')
			? Buffer.from(r.funding.attempt, 'hex')
			: attempt;
		return {
			peer,
			digest: r.digest,
			candidate: r.candidate,
			role: r.funding.role,
			order,
			toAsset,
			...(released && { attempt: Buffer.from(released) }),
			wire: Buffer.from(r.funding.wire, 'hex'),
			...(r.funding.transaction && {
				transaction: Buffer.from(r.funding.transaction, 'hex')
			}),
			...(r.funded && { funded: Buffer.from(r.funded, 'hex') }),
			...(r.unanswered && { unanswered: true }),
			funding: r.funding,
			...(ref && { ref: { ...ref } })
		};
	}

	/** Make `entry` the channel's released entry, with the candidate's lock entry (#2151 Step 5a, 2.1 and 6.2). */
	private activate(id: string, entry: IReleased): void {
		this.released.set(id, entry);
		// Parking follows a peer lock already on disk.
		const lock = this.deps.lock;
		const f = entry.funding;
		if (lock && f)
			this.contained(id, (): void => {
				lock.register(id, {
					peer: entry.peer,
					digest: entry.digest,
					candidate: entry.candidate,
					fundingIndex: f.fundingIndex,
					attempt: f.attempt,
					direction: entry.toAsset ? 'to-asset' : 'to-bitcoin'
				});
				if (lock.peerLockedOnDisk(id)) entry.peerLocking = true;
			});
	}

	/** Our own lock of the entry's candidate is on disk, so the peer may have adopted it. An unread state counts as one. */
	private ownLock(id: string, e: IReleased): boolean {
		try {
			return !!this.records
				?.conversionLockState(id, e.digest)
				?.locks.some((l): boolean => l.event.kind === 'local');
		} catch {
			return true;
		}
	}

	/** Whether `txid` is one of the channel's released candidates (#2241). Never throws. */
	releasedCandidate(id: string, txid: string): boolean {
		const e = this.released.get(id);
		return !!e && groupOf(e).some((x): boolean => x.candidate === txid);
	}

	/**
	 * One of the parent's released candidates is seen at a block height, or
	 * the peer locked it (#2241): it becomes the channel's entry, whichever
	 * replaced which, and a replacement still in negotiation ends. Never away
	 * from a candidate our own lock names, since the peer adopts on it.
	 */
	elect(id: string, txid: string): boolean {
		const e = this.released.get(id);
		if (!e) return false;
		const a = this.attempts.get(id);
		if (a?.replaces) this.fail(a, X.locked);
		if (e.candidate === txid) return true;
		const next = e.siblings?.find((x): boolean => x.candidate === txid);
		if (!next || this.ownLock(id, e)) return false;
		next.siblings = groupOf(e).filter((x): boolean => x !== next);
		e.siblings = undefined;
		if (e.timer) clearTimeout(e.timer);
		e.timer = undefined;
		next.refused = e.refused;
		next.echoed = e.echoed;
		next.reestablished = e.reestablished;
		next.parked = e.parked;
		next.peerLocking = false;
		e.parked = undefined;
		this.contained(id, (): void => this.deps.lock?.unregister(id, e.candidate));
		this.activate(id, next);
		return true;
	}

	/** Run one action of a released entry: a throw is reported once and ends nothing (8.1). */
	private contained(id: string, run: () => void): void {
		try {
			run();
		} catch (error) {
			try {
				this.deps.report(id, message(error));
			} catch {
				// Contained.
			}
		}
	}

	/** The giver's reply timer (section 9), from its send or from startup. */
	private armGiverTimer(id: string, e: IReleased): void {
		if (e.role !== 'giver' || !e.wire || e.funded || e.unanswered || e.timer)
			return;
		e.timer = this.timer(this.deps.giverReplyMs ?? GIVER_REPLY_MS, () => {
			e.timer = undefined;
			this.contained(id, () => this.unanswered(id, e));
		});
	}

	/** No answer from the taker (section 9): recorded and reported once; the channel stays quiet. */
	private unanswered(id: string, e: IReleased): void {
		if (e.role !== 'giver' || !e.wire || e.funded || e.unanswered) return;
		if (e.timer) clearTimeout(e.timer);
		e.timer = undefined;
		e.unanswered = true;
		this.deps.storage!.recordFinalConversionUnanswered(id, e.digest);
		this.deps.report(id, F.unanswered);
		// An unanswered replacement leaves the signed candidate it would have
		// replaced (#2241), so nothing is stranded and nothing is cancelled.
		const signed = groupOf(e)
			.reverse()
			.find((x): boolean => !!signedOf(x));
		if (signed) {
			this.elect(id, signed.candidate);
			return;
		}
		// The giver's timeout (#2151 Step 6c1, section 7): the candidate is
		// looked up now, after a peer tx_abort too, and at each block after.
		void this.lookup(id, e);
	}

	/** The giver records the funded candidate once, and broadcasts it unless it is already out (5.5, 7.3). */
	private recordFunded(
		id: string,
		e: IReleased,
		tx: Transaction,
		broadcast: boolean
	): void {
		if (e.funded) return;
		const storage = this.deps.storage!;
		storage.recordFinalConversionFunded(id, e.digest, tx.toHex());
		// What is broadcast is read back from the committed record, never the
		// copy in memory (section 8.1).
		const funded = storage
			.releasedFinalConversions(id)
			.find((r) => r.digest === e.digest)?.funded;
		if (!funded) throw new Error(NOT_RELEASED);
		e.funded = Buffer.from(funded, 'hex');
		if (e.timer) clearTimeout(e.timer);
		e.timer = undefined;
		// After our own cancel our candidate stays down, whichever caller
		// funds it (#2151 Step 6c1, section 5 and v1.1 item 4).
		if (broadcast && !this.cancelledHere(id, e))
			this.contained(id, () => this.deps.broadcast?.(Buffer.from(e.funded!)));
	}

	/** A peer message for a released channel (8.2, 10.2): true when consumed. */
	private releasedMessage(
		id: string,
		e: IReleased,
		type: number,
		payload: Buffer
	): boolean {
		if (type === M.TX_SIGNATURES) {
			this.contained(id, () =>
				this.takerFunding(id, this.namedBy(e, payload) ?? e, payload)
			);
			return true;
		}
		if (type === M.TX_ABORT) {
			this.contained(id, () => this.releasedAbort(id, e, payload));
			return true;
		}
		if (type === M.SPLICE_LOCKED) {
			// A lock naming the candidate goes on to the lock, and parking
			// starts (#2151 Step 5a, 2.5 and v2.1 item 1); any other is dropped.
			const locked =
				payload.length === 64 ? this.namedBy(e, payload) : undefined;
			if (
				locked &&
				this.elect(id, locked.candidate) &&
				this.deps.lock?.has(id, locked.candidate)
			) {
				locked.peerLocking = true;
				return false;
			}
			return true;
		}
		if (type === M.COMMITMENT_SIGNED) {
			const txid = this.fundingTxidOf(payload);
			const names =
				!!e.candidate &&
				!!txid &&
				Buffer.from(txid).reverse().toString('hex') === e.candidate;
			// A late copy of round N stays a silent drop (v2.1 item 2), also one
			// of another candidate of the group (#2241).
			if (names && e.funding?.peerCommit === payload.toString('hex'))
				return true;
			if (
				!names &&
				e.siblings?.some(
					(x): boolean => x.funding?.peerCommit === payload.toString('hex')
				)
			)
				return true;
			// Only one naming the candidate is parked (v2.1 items 2 and 9); any
			// other is refused as before the lock.
			if (names && e.peerLocking) {
				this.park(id, e, type, payload);
				return true;
			}
			if (names) return true;
			this.refuseReleased(id, e);
			return true;
		}
		if (RELEASED_DROPPED.has(type)) return true;
		if (
			e.peerLocking &&
			(RELEASED_PARKED.has(type) || isFinalCommitmentUpdate(type))
		) {
			this.park(id, e, type, payload);
			return true;
		}
		if (RELEASED_REFUSED.has(type) || isFinalCommitmentUpdate(type)) {
			this.refuseReleased(id, e);
			return true;
		}
		return false;
	}

	/** The released candidate a payload names by its txid at bytes 32 to 64, as tx_signatures and splice_locked do. */
	private namedBy(e: IReleased, payload: Buffer): IReleased | undefined {
		if (!e.candidate || payload.length < 64) return undefined;
		const txid = Buffer.from(payload.subarray(32, 64))
			.reverse()
			.toString('hex');
		return groupOf(e).find((x): boolean => x.candidate === txid);
	}

	/** Park a peer message until our confirmation (4.6); the 17th of a connection is refused (v2.1 item 10). */
	private park(
		id: string,
		e: IReleased,
		type: number,
		payload: Buffer,
		subtype?: number
	): void {
		const parked = (e.parked ??= []);
		if (parked.length >= PARKED_LIMIT) {
			this.refuseReleased(id, e);
			return;
		}
		parked.push({
			type,
			payload: Buffer.from(payload),
			...(subtype !== undefined && { subtype })
		});
	}

	/**
	 * Parking starts (`on`) or ends with a refusal of what it held (#2151
	 * Step 5a, v2.1 items 1 and 4): a peer lock that was not written, or an
	 * adoption still refused after it.
	 */
	lockParking(id: string, on: boolean): void {
		const e = this.released.get(id);
		if (!e) return;
		if (on) {
			e.peerLocking = true;
			// Before the lock closes the attempt record, which would then be the
			// replacement's own (#2241).
			const a = this.attempts.get(id);
			if (a?.replaces) this.fail(a, X.locked);
			return;
		}
		e.peerLocking = false;
		const held = e.parked;
		e.parked = undefined;
		// Under the hold what parking held is dropped silently: the hold's
		// own refusal covers the peer (#2151 Step 5b, v1.2 item 5).
		if (held?.length && !this.heldChannel(id)) this.refuseReleased(id, e);
	}

	/** The channel is held (#2151 Step 5b, 6.4). Never throws. */
	private heldChannel(id: string): boolean {
		try {
			return !!this.deps.held?.(id);
		} catch {
			return false;
		}
	}

	/** The held channel of `peer` that `payload` names, else undefined (#2151 Step 5b, v1.1 item 7). Never throws. */
	private heldOf(peer: string, payload: Buffer): string | undefined {
		if (!this.deps.held || !Buffer.isBuffer(payload) || payload.length < 32)
			return undefined;
		const id = payload.subarray(0, 32).toString('hex');
		try {
			return this.deps.held(id) &&
				this.deps.storage?.loadFinalOpeningSession(id)?.peer === peer
				? id
				: undefined;
		} catch {
			return undefined;
		}
	}

	/**
	 * A held channel's peer message, consumed in the routing turn before the
	 * final transport or the asset updates read it (#2151 Step 5b, v1.1 item
	 * 7): a warning with the hold's text once per connection, a disconnect
	 * at most once per process, and from then on a silent drop. A refused
	 * fulfil still gives its preimage to a plain record (v1.1 item 8).
	 */
	private refuseHeld(
		peer: string,
		id: string,
		type: number,
		payload: Buffer
	): true {
		let r = this.heldRefusals.get(id);
		if (!r || r.peer !== peer) {
			r = { peer, warned: false, disconnected: !!r?.disconnected };
			this.heldRefusals.set(id, r);
		}
		if (!r.warned) {
			r.warned = true;
			const disconnect = !r.disconnected;
			r.disconnected = true;
			this.contained(
				id,
				(): void => this.deps.refuseHeld?.(peer, id, disconnect)
			);
		}
		if (type === M.UPDATE_FULFILL_HTLC)
			this.contained(id, (): void => this.deps.heldFulfil?.(id, payload));
		return true;
	}

	/**
	 * The adopted candidate is confirmed (#2151 Step 5a, 4.1 and 4.5): its
	 * released entry goes, with its giver reply timer, and the parked
	 * messages are handed back in arrival order for the manager to replay.
	 * A connection reestablished before our record exchanged its nonces in
	 * the parent's type (v2.3 item 1): its parked messages are dropped, and
	 * `reconnect` asks the manager to reconnect it once.
	 */
	confirmedAdoption(id: string): {
		parked: { type: number; payload: Buffer; subtype?: number }[];
		reconnect: boolean;
	} {
		const e = this.released.get(id);
		if (!e) return { parked: [], reconnect: false };
		if (e.timer) clearTimeout(e.timer);
		e.timer = undefined;
		this.released.delete(id);
		this.reconnects.delete(id);
		// The candidate confirmed: its input watches and its conflict
		// exchange go (#2151 Step 6b, section 1 and v1.1 item 2).
		this.dropConflict(id, e);
		// The candidates it outran can never confirm (#2241).
		if (e.siblings?.length) {
			const lost = e.siblings.map((x): string => x.candidate);
			this.contained(id, (): void => this.deps.voidBroadcast?.(lost));
		}
		const reconnect = !!e.reestablished;
		const parked = reconnect ? [] : e.parked ?? [];
		e.parked = undefined;
		return { parked, reconnect };
	}

	/**
	 * The channel's released conversion was reverted (#2151 Step 6a, section
	 * 3), the twin of `confirmedAdoption`, called only once the revert's row
	 * is on disk: the released entry goes with its giver reply timer and its
	 * reconnect entry, and what it parked is dropped silently. Quiet, the
	 * depth hold and the reconnect fields end with the entry; the manager
	 * reads the depth again.
	 */
	revert(id: string): void {
		const e = this.released.get(id);
		if (!e) return;
		if (e.timer) clearTimeout(e.timer);
		e.timer = undefined;
		e.parked = undefined;
		this.released.delete(id);
		this.reconnects.delete(id);
		// Every path to a revert runs here, the exchange's and 6a's hook
		// reached by cast alike (#2151 Step 6b, v1.1 item 2).
		this.dropConflict(id, e);
	}

	/**
	 * A close of the parent ended the channel's released conversion (#2151
	 * Step 6c2, section 2.3 step 4), the twin of `revert`, called only once
	 * the row is on disk: the giver's reply timer is cleared, what the
	 * entry parked is dropped, the entry and its reconnect entry go, and
	 * with them the input watches and the conflict exchange. The cancel's
	 * rebroadcast, the timeout's lookup and the candidate's rebroadcast end
	 * with the entry.
	 */
	parentClosed(id: string): void {
		const e = this.released.get(id);
		if (!e) return;
		if (e.timer) clearTimeout(e.timer);
		e.timer = undefined;
		e.parked = undefined;
		this.released.delete(id);
		this.reconnects.delete(id);
		this.dropConflict(id, e);
	}

	/**
	 * A released entry went: its input watches and its conflict exchange go
	 * with it. Since #2151 Step 6d (section 6) the watcher also forgets any
	 * queued send of our recorded child, read tolerantly: the adoption, the
	 * revert and the parent close all end here. Our candidate is the
	 * manager's to void, at a revert (#2316) and at a parent close. An
	 * adopted one is confirmed, and is not voided: the watcher keeps a
	 * voided txid, and a later void of anything gives up each queued spend
	 * of it, the new funding's commitment among them.
	 */
	private dropConflict(id: string, e: IReleased): void {
		for (const x of e.siblings ?? []) {
			if (x.timer) clearTimeout(x.timer);
			x.timer = undefined;
			this.dropConflict(id, x);
		}
		this.contained(id, (): void => this.deps.unwatchInputs?.(id, e.candidate));
		this.contained(id, (): void => this.deps.conflict?.cleared(id, e.digest));
		const child = this.recordedBump(id, e.digest);
		if (child)
			this.contained(
				id,
				(): void =>
					this.deps.voidBroadcast?.([
						Transaction.fromHex(child.transaction).getId()
					])
			);
	}

	/**
	 * The channel's released entry as the conflict exchange reads it (#2151
	 * Step 6b, section 3): one whose scope did not read has no funding and
	 * carries its report. Runs the first-use read (8.4). Never throws.
	 */
	conflictView(id: string): IConversionConflictView | undefined {
		let e: IReleased | undefined;
		try {
			e = this.releasedFor(id);
		} catch {
			return undefined;
		}
		if (!e) return undefined;
		// The oldest candidate stands for its group (#2241): both sides hold
		// it, and every replacement spends its inputs.
		const [base, ...rest] = groupOf(e);
		return {
			peer: base.peer,
			digest: base.digest,
			candidate: base.candidate,
			...(rest.length && {
				replacements: rest.map((x): string => x.candidate)
			}),
			...(base.funding
				? { funding: base.funding }
				: { unreadable: base.unread })
		};
	}

	/**
	 * The candidate's own inputs, watched for a spend elsewhere (#2151 Step
	 * 6b, section 1): every index of the release's two wallet lists, with its
	 * coin's outpoint (txid in display order, v1.1 item 12) and script. Our
	 * own coins are watched too, so our own cancel reaches the exchange. The
	 * shared input is in neither list, so it is never watched.
	 */
	private armInputs(id: string, e: IReleased): void {
		const [base] = groupOf(e);
		if (base.funding) this.watchRelease(id, base.candidate, base.funding);
	}

	/**
	 * The channel's reconciled conversion's inputs watched again (#2151 Step
	 * 6c2, section 3.1), as `armInputs` watches a release's, for the stuck
	 * case: at the reconcile, at each start, and when its candidate leaves
	 * the chain again (v1.1 item 15). Only while no stuck row is on disk,
	 * and never beside a live released entry of the same candidate, which
	 * watches them already (v1.1 item 3 change 3). Never throws.
	 */
	armReconciled(id: string): void {
		let r: IReconciledConversion | undefined;
		try {
			r = this.records?.reconciledConversion(id);
		} catch {
			return;
		}
		if (!r || r.stuck) return;
		if (this.released.get(id)?.candidate === r.candidate) return;
		const { candidate, funding } = r;
		this.contained(id, (): void => this.watchRelease(id, candidate, funding));
	}

	/** Whether the channel's reconciled conversion of `candidate` has its stuck row on disk; a read that throws counts as none (#2151 Step 6c2, v1.2 item 6). */
	private stuckOnDisk(id: string, candidate: string): boolean {
		try {
			const r = this.records?.reconciledConversion(id);
			return !!r?.stuck && r.candidate === candidate;
		} catch {
			return false;
		}
	}

	/** Each of the release's own inputs watched under `candidate`, in 6b's byte order (v1.1 item 12). */
	private watchRelease(
		id: string,
		candidate: string,
		f: IFinalConversionFunding
	): void {
		const watch = this.deps.watchInputs;
		if (!watch) return;
		const unsigned = Transaction.fromHex(f.unsigned);
		watch(
			id,
			candidate,
			[...f.localInputs, ...f.peerInputs].map(
				(i): IConversionInputWatch => ({
					txid: Buffer.from(unsigned.ins[i].hash).reverse().toString('hex'),
					vout: unsigned.ins[i].index,
					script: Buffer.from(f.scripts[i], 'hex'),
					inputIndex: i
				})
			)
		);
	}

	/** Whether `txid` (display order) is a reverted candidate of the channel (#2151 Step 6b, section 7). Never throws. */
	private revertedCandidate(id: string, txid: string): boolean {
		try {
			return !!this.records
				?.revertedConversions(id)
				.some((r): boolean => r.candidate === txid);
		} catch {
			return false;
		}
	}

	// ---- The cancel (#2151 Step 6c1, sections 3 to 5) ----

	/**
	 * Cancel the channel's released conversion (section 3): the host signs
	 * this side's own double-spend of its reserved input, which is checked,
	 * recorded and broadcast. Both sides revert once it is 6 blocks deep
	 * (6b's exchange). A repeat answers the recorded cancel and broadcasts
	 * it again; it never asks the host. A refusal throws its text.
	 */
	async cancel(
		id: string,
		feeratePerKw: number | undefined,
		cause: 'operator' | 'timeout'
	): Promise<ConversionCancelRecord> {
		const out = await this.cancelOutcome(id, feeratePerKw, cause);
		if (!out.ok) throw new Error(out.error);
		return out.result;
	}

	/**
	 * One cancel per digest at a time (v1.1 item 7, v1.2 item 2): a caller
	 * that finds one in flight awaits it, and takes its result only when it
	 * recorded the row. Otherwise it runs its own steps with its own cause,
	 * so an operator never receives a timeout's own refusal. Each cancel is
	 * bound to one digest, the timeout's to the entry it looked up for and
	 * the operator's to the one released when it asked, so a conversion
	 * released during one of its awaits is never cancelled by it.
	 */
	private async cancelOutcome(
		id: string,
		feeratePerKw: number | undefined,
		cause: 'operator' | 'timeout',
		digest = this.releasedDigest(id, true)
	): Promise<CancelOutcome> {
		// No released entry, or one whose scope did not read: the checks
		// answer its refusal.
		if (digest === undefined) {
			const checked = this.cancelChecks(id);
			return {
				ok: false,
				error: 'refusal' in checked ? checked.refusal : C.noReleased
			};
		}
		const key = id + ':' + digest;
		for (;;) {
			// A bump of the digest goes first (#2151 Step 6d, section 4.5): the
			// cancel's request then counts its child.
			const bumping = this.bumping.get(key);
			if (bumping) {
				await bumping;
				continue;
			}
			const flight = this.cancelling.get(key);
			if (!flight) break;
			const settled = await flight;
			if (settled.ok && settled.recorded)
				return {
					ok: true,
					result: { ...settled.result, repeated: true },
					recorded: false
				};
		}
		const run = this.cancelSteps(id, feeratePerKw, cause, digest).catch(
			(error: unknown): CancelOutcome => ({ ok: false, error: message(error) })
		);
		this.cancelling.set(key, run);
		void run.then((): void => {
			if (this.cancelling.get(key) === run) this.cancelling.delete(key);
		});
		return run;
	}

	/** The channel's released digest, or undefined. Never throws. */
	private releasedDigest(id: string, newest = false): string | undefined {
		try {
			const e = this.releasedFor(id);
			return (newest && e ? groupOf(e).at(-1)! : e)?.digest || undefined;
		} catch {
			return undefined;
		}
	}

	/**
	 * Section 3 step 1's checks 1.1 to 1.8 with 6b (v1.1 item 11), in order,
	 * with nothing written: the first refusal, or the recorded cancel
	 * (check 7, after checks 6 and 6b), or the entry to cancel.
	 */
	private cancelChecks(
		id: string
	):
		| { refusal: string }
		| { e: IReleased; recorded: IConversionCancelled }
		| { e: IReleased; f: IFinalConversionFunding } {
		if (!this.offered) return { refusal: C.notOffered };
		let e: IReleased | undefined;
		try {
			e = this.releasedFor(id);
		} catch (error) {
			return { refusal: C.unreadable + message(error) };
		}
		if (!e)
			return {
				refusal: this.latestReverted(id) ? C.reverted : C.noReleased
			};
		// A cancel outbids the newest candidate of a replacement group, which
		// pays the most, and spends an input of the oldest, which every
		// candidate spends, so none of them can confirm after it (#2241).
		const recorded = this.groupCancel(id, e);
		const [base] = groupOf(e);
		e = groupOf(e).at(-1)!;
		const own = e.funding;
		// An entry whose scope did not read carries its report, which is
		// this text with the error.
		if (!own || !base.funding) return { refusal: e.unread ?? C.unreadable };
		const common = new Set(
			releaseOutpoints(base.funding, base.funding.localInputs)
		);
		const unsigned = Transaction.fromHex(own.unsigned);
		const f: IFinalConversionFunding =
			base === e
				? own
				: {
						...own,
						localInputs: own.localInputs.filter((i): boolean =>
							common.has(outpointOf(unsigned.ins[i]))
						)
				  };
		if (!f.localInputs.length) return { refusal: C.noInput };
		// A cancel our own revert would refuse would leave us quiet for
		// good: this check is the cancel's safety bound.
		const refusal = this.deps.revertRefusal?.(id);
		if (refusal) return { refusal: cancelRefusal(refusal) };
		if (this.verdictHeld(id, e)) return { refusal: C.conflicted };
		if (recorded) return { e, recorded };
		// With no port no verdict would ever come.
		if (!this.deps.chain?.()) return { refusal: C.noChain };
		return { e, f };
	}

	/** Section 3's steps: the checks, the request, the host, its answer's checks, then the checks again with the row and the broadcast in one turn. */
	private async cancelSteps(
		id: string,
		feeratePerKw: number | undefined,
		cause: 'operator' | 'timeout',
		digest: string
	): Promise<CancelOutcome> {
		const refuse = (error: string): CancelOutcome => ({ ok: false, error });
		const timeout = cause === 'timeout';
		let checked = this.cancelChecks(id);
		if ('refusal' in checked) return refuse(checked.refusal);
		// Another conversion released since: not this cancel's to cancel.
		if (checked.e.digest !== digest) return refuse(C.noReleased);
		if ('recorded' in checked)
			return this.repeat(id, checked.e, checked.recorded);
		// A funded candidate is on its way: the timeout never cancels it
		// (v1.1 item 2). The operator may, on purpose.
		if (timeout && checked.e.funded) return refuse(TIMEOUT_FUNDED);
		if (timeout && checked.e.hostRefused) return refuse(TIMEOUT_REFUSED);
		let feerate = feeratePerKw;
		// The timeout passes its own estimate, so only an operator awaits
		// here.
		if (feerate === undefined) {
			feerate = await this.feerateEstimate();
			// The checks again after the await (v1.1 item 18), on the same
			// digest.
			checked = this.cancelChecks(id);
			if ('refusal' in checked) return refuse(checked.refusal);
			if (checked.e.digest !== digest) return refuse(C.noReleased);
			if ('recorded' in checked)
				return this.repeat(id, checked.e, checked.recorded);
		}
		if (feerate === undefined || !Number.isFinite(feerate) || feerate <= 0)
			return refuse(C.noFeerate);
		const { e, f } = checked;
		// Capped before the host is asked and before the fee checks, so the
		// host's target and the floor's rate term agree; the floor's
		// candidate term is not capped.
		const target = Math.min(Math.ceil(feerate), MAX_CANCEL_FEERATE_PER_KW);
		// Our recorded child is part of what the cancel evicts (#2151 Step 6d,
		// section 7). No bump runs while this cancel does (section 4.5), so
		// it is the same at the record.
		const child = this.recordedBump(id, e.digest);
		let ctx: IAssetConversionCancel;
		try {
			ctx = this.cancelContext(id, e, f, target, cause, child);
		} catch (error) {
			// Never a guessed direction: the host re-anchors an asset input's
			// units by it (section 1).
			return refuse(C.unreadable + message(error));
		}
		const host = this.host!;
		const answer = await this.hostCall(
			(): Promise<IAssetConversionCancelSigned> =>
				host.signConversionCancel(ctx)
		);
		if (!answer.ok) {
			if (timeout) e.hostRefused = true;
			return refuse(C.hostFailed + (answer.error ?? CR.timedOut));
		}
		let tx: Transaction;
		let fee: bigint;
		try {
			({ tx, fee } = await this.checkedCancel(
				e,
				f,
				target,
				answer.value,
				child
			));
		} catch (error) {
			if (error instanceof CancelFetchFailed)
				return refuse(C.hostFailed + error.message);
			if (!(error instanceof InvalidCancel)) return refuse(message(error));
			if (timeout) e.hostRefused = true;
			return refuse(C.invalid + error.message);
		}
		// Step 5, in one synchronous turn with the row, the void and the
		// broadcast (v1.1 item 18): the checks again, the same digest, and
		// the added inputs' reservations again, since the fetch awaited
		// (v1.2 item 4). A cancel recorded meanwhile is the answer.
		checked = this.cancelChecks(id);
		if ('refusal' in checked) return refuse(checked.refusal);
		if (checked.e.digest !== digest) return refuse(C.noReleased);
		if ('recorded' in checked)
			return this.repeat(id, checked.e, checked.recorded);
		if (timeout && checked.e.funded) return refuse(TIMEOUT_FUNDED);
		try {
			this.checkAddedUnheld(f, tx);
		} catch (error) {
			if (!(error instanceof InvalidCancel)) return refuse(message(error));
			if (timeout) e.hostRefused = true;
			return refuse(C.invalid + error.message);
		}
		// The commit point: the row before any byte leaves (section 3 step 6).
		try {
			this.records!.recordConversionCancelled(id, e.digest, {
				transaction: tx.toHex(),
				cause,
				fee: fee.toString()
			});
		} catch (error) {
			return refuse(C.unreadable + message(error));
		}
		// The watcher drops any queued copy of our candidate (v1.1 item 4), and
		// of our child, which the cancel evicts with it (#2151 Step 6d,
		// section 6).
		this.contained(
			id,
			(): void =>
				this.deps.voidBroadcast?.([
					...groupOf(this.released.get(id) ?? e).flatMap((x): string[] => {
						const bump =
							x.digest === e.digest ? child : this.recordedBump(id, x.digest);
						return [
							x.candidate,
							...(bump ? [Transaction.fromHex(bump.transaction).getId()] : [])
						];
					})
				])
		);
		this.contained(id, (): void => this.deps.broadcast?.(tx.toBuffer()));
		this.contained(id, (): void =>
			this.deps.report(id, timeout ? C.timeoutCancel : C.cancelled)
		);
		return {
			ok: true,
			result: this.cancelResult(id, e, f, tx, fee, false),
			recorded: true
		};
	}

	/** The local estimate in sat/kw under the host bound, or undefined. */
	private async feerateEstimate(): Promise<number | undefined> {
		const estimate = this.deps.feerateEstimate;
		if (!estimate) return undefined;
		const answer = await this.hostCall(estimate);
		const value = answer.ok ? answer.value : undefined;
		return typeof value === 'number' && Number.isFinite(value) && value > 0
			? value
			: undefined;
	}

	/** Member 15's context (section 3 step 2), with our recorded child since #2151 Step 6d (S4). */
	private cancelContext(
		id: string,
		e: IReleased,
		f: IFinalConversionFunding,
		feeratePerKw: number,
		cause: 'operator' | 'timeout',
		child?: IConversionBumped
	): IAssetConversionCancel {
		return {
			channelId: id,
			peer: e.peer,
			attempt: Buffer.from(f.attempt, 'hex'),
			direction: this.directionOf(id, e.digest),
			finalDigest: e.digest,
			candidateTxid: e.candidate,
			...cancelRequest(f, child),
			feeratePerKw,
			cause,
			...(child && { child: Transaction.fromHex(child.transaction) })
		};
	}

	/**
	 * The conversion's direction, from its exits. A read that throws, or
	 * the tolerant read's null for a scope that does not read, throws, so
	 * the cancel refuses unreadable instead of guessing.
	 */
	private directionOf(id: string, digest: string): 'to-asset' | 'to-bitcoin' {
		const exits = this.records!.finalConversion(id, digest);
		if (!exits) throw new Error('Invalid conversion exits');
		return exits.candidate.type === 'asset' ? 'to-asset' : 'to-bitcoin';
	}

	/**
	 * Section 3 step 4: the host's answer checked against the release and
	 * the chain, in this order. It throws `InvalidCancel` with its reason,
	 * or `CancelFetchFailed`; the cancel and its fee otherwise.
	 */
	private async checkedCancel(
		e: IReleased,
		f: IFinalConversionFunding,
		feeratePerKw: number,
		signed: IAssetConversionCancelSigned,
		child?: IConversionBumped
	): Promise<{ tx: Transaction; fee: bigint }> {
		// A copy, so a host that keeps its object cannot change what is
		// checked and recorded.
		let tx: Transaction;
		try {
			tx = Transaction.fromBuffer(signed.transaction.toBuffer());
		} catch {
			throw new InvalidCancel(CR.prevouts);
		}
		const pv = signed.prevouts;
		if (
			!pv ||
			!Array.isArray(pv.scripts) ||
			!Array.isArray(pv.values) ||
			pv.scripts.length !== tx.ins.length ||
			pv.values.length !== tx.ins.length
		)
			throw new InvalidCancel(CR.prevouts);
		let scripts: Buffer[];
		let values: bigint[];
		try {
			scripts = pv.scripts.map((b): Buffer => Buffer.from(b));
			values = pv.values.map((v): bigint => BigInt(v));
		} catch {
			throw new InvalidCancel(CR.prevouts);
		}
		// The engine's own copy of the request: the host may have changed
		// the context it was handed. Its fee counts our child (#2151 Step 6d,
		// section 7).
		const { unsigned, inputs, candidateFeeSats } = cancelRequest(f, child);
		const candidate = new Set(unsigned.ins.map(outpointOf));
		const mine = new Map(
			inputs.map((i): [string, IAssetConversionCancel['inputs'][number]] => [
				i.txid + ':' + i.vout,
				i
			])
		);
		const spends = tx.ins.map(outpointOf);
		if (
			new Set(spends).size !== spends.length ||
			tx.ins.some(
				(i): boolean =>
					Buffer.from(i.hash).reverse().toString('hex') === e.candidate
			)
		)
			throw new InvalidCancel(CR.twice);
		spends.forEach((o, n): void => {
			if (!candidate.has(o)) return;
			const reserved = mine.get(o);
			if (!reserved) throw new InvalidCancel(CR.shared);
			// The release's own prevout, never the host's claim, is what a
			// reserved input spends.
			if (!scripts[n].equals(reserved.script) || values[n] !== reserved.value)
				throw new InvalidCancel(CR.prevouts);
		});
		if (!spends.some((o): boolean => mine.has(o)))
			throw new InvalidCancel(CR.none);
		const added = spends.flatMap((o, n): number[] =>
			candidate.has(o) ? [] : [n]
		);
		if (added.length) {
			this.checkAddedUnheld(f, tx);
			await this.checkAddedPrevouts(tx, added, scripts, values);
		}
		// Every prevout is known now, as a taproot sighash needs.
		spends.forEach((o, n): void => {
			if (!mine.has(o)) return;
			if (validateFundingWitness(tx, n, tx.ins[n].witness, { scripts, values }))
				throw new InvalidCancel(CR.witness);
		});
		if (tx.locktime !== 0 && tx.locktime > this.deps.height())
			throw new InvalidCancel(CR.final);
		if (
			tx.version >= 2 &&
			tx.ins.some(
				(i): boolean =>
					(i.sequence & 0x80000000) === 0 && (i.sequence & 0xffff) > 0
			)
		)
			throw new InvalidCancel(CR.final);
		const fee = sumOf(values) - outputsOf(tx);
		const vsize = tx.virtualSize();
		const weight = tx.weight();
		const relay = candidateFeeSats + BigInt(vsize);
		const target = BigInt(Math.ceil((feeratePerKw * weight) / 1000));
		const floor = relay > target ? relay : target;
		if (fee < floor)
			throw new InvalidCancel('its fee is below ' + floor.toString() + ' sats');
		// The candidate's feerate on its signed bytes when this side holds
		// them, its unsigned ones otherwise (a higher rate, so a stricter
		// check).
		const held = e.role === 'taker' ? e.transaction : e.funded;
		let candidateVsize = unsigned.virtualSize();
		try {
			if (held) candidateVsize = Transaction.fromBuffer(held).virtualSize();
		} catch {
			candidateVsize = unsigned.virtualSize();
		}
		// Against the candidate alone, its direct conflict (Core's rule 6),
		// and against the candidate and our child together, the package the
		// cancel evicts (#2151 Step 6d, section 7): vsize rounding can put the
		// package's rate under the candidate's own.
		const childVsize = child
			? Transaction.fromHex(child.transaction).virtualSize()
			: 0;
		if (
			fee * BigInt(candidateVsize) <= candidateFeeOf(f) * BigInt(vsize) ||
			fee * BigInt(candidateVsize + childVsize) <=
				candidateFeeSats * BigInt(vsize)
		)
			throw new InvalidCancel(CR.feerate);
		if (weight > MAX_STANDARD_TX_WEIGHT) throw new InvalidCancel(CR.weight);
		return { tx, fee };
	}

	/**
	 * No input the host added is held by another conversion or a splice
	 * (v1.1 item 8). The strict read's own throw is the records' text.
	 */
	private checkAddedUnheld(f: IFinalConversionFunding, tx: Transaction): void {
		const unsigned = Transaction.fromHex(f.unsigned);
		const candidate = new Set(unsigned.ins.map(outpointOf));
		const added = tx.ins
			.map(outpointOf)
			.filter((o): boolean => !candidate.has(o));
		if (!added.length) return;
		let held: Set<string>;
		try {
			held = this.deps.storage!.loadFinalSpliceWalletOutpoints();
		} catch (error) {
			// The strict read's own text (walletHeld) already says the records
			// cannot be read, so it is not prefixed again.
			const text = message(error);
			throw new Error(
				text.startsWith(UNREADABLE_STEM) ? text : C.unreadable + text
			);
		}
		if (added.some((o): boolean => held.has(o)))
			throw new InvalidCancel(CR.another);
	}

	/** Each added input's prevout, fetched, equals the host's claim (v1.1 item 8, v1.2 item 4). */
	private async checkAddedPrevouts(
		tx: Transaction,
		added: number[],
		scripts: Buffer[],
		values: bigint[]
	): Promise<void> {
		const chain = this.deps.chain?.();
		if (!chain?.fetch) throw new InvalidCancel(CR.prevouts);
		for (const n of added) {
			const input = tx.ins[n];
			let raw: Buffer | null;
			try {
				raw = await chain.fetch(
					Buffer.from(input.hash).reverse().toString('hex')
				);
			} catch (error) {
				throw new CancelFetchFailed(CR.fetchFailed + message(error));
			}
			let out: { script: Buffer; value: number } | undefined;
			try {
				out = raw ? Transaction.fromBuffer(raw).outs[input.index] : undefined;
			} catch {
				out = undefined;
			}
			if (
				!out ||
				!Buffer.from(out.script).equals(scripts[n]) ||
				BigInt(out.value) !== values[n]
			)
				throw new InvalidCancel(CR.prevouts);
		}
	}

	/** A recorded cancel again (check 7): broadcast, the stored fee answered, and the host not asked. */
	private repeat(
		id: string,
		e: IReleased,
		recorded: IConversionCancelled
	): CancelOutcome {
		const tx = Transaction.fromHex(recorded.transaction);
		this.contained(id, (): void => this.deps.broadcast?.(tx.toBuffer()));
		return {
			ok: true,
			result: this.cancelResult(
				id,
				e,
				e.funding!,
				tx,
				BigInt(recorded.fee),
				true
			),
			recorded: false
		};
	}

	/** Section 4's result, without the node's broadcast fields. */
	private cancelResult(
		id: string,
		e: IReleased,
		f: IFinalConversionFunding,
		tx: Transaction,
		fee: bigint,
		repeated: boolean
	): ConversionCancelRecord {
		const unsigned = Transaction.fromHex(f.unsigned);
		const reserved = new Set(
			f.localInputs.map((i): string => outpointOf(unsigned.ins[i]))
		);
		return {
			cancelled: true,
			repeated,
			channelId: id,
			candidateTxid: e.candidate,
			cancelTxid: tx.getId(),
			spends: tx.ins.map(outpointOf).filter((o): boolean => reserved.has(o)),
			feeSats: Number(fee),
			satsPerVbyte: Math.round((Number(fee) / tx.virtualSize()) * 10) / 10,
			revertsAtDepth: SPLICE_CONFLICT_DEPTH
		};
	}

	/**
	 * Whether the channel's latest released conversion was reverted (check
	 * 3): a later one adopted answers noReleased, not reverted. Never
	 * throws.
	 */
	private latestReverted(id: string): boolean {
		try {
			return !!this.records?.latestConversionReverted(id);
		} catch {
			return false;
		}
	}

	/** Our own cancel is recorded for the entry's candidate (section 5): our candidate is never broadcast again. Never throws. */
	private cancelledHere(id: string, e: IReleased): boolean {
		return this.groupCancel(id, e) !== undefined;
	}

	/** The cancel recorded for any candidate of the channel's group: it ends them all (#2241). */
	private groupCancel(
		id: string,
		e: IReleased
	): IConversionCancelled | undefined {
		for (const x of groupOf(this.released.get(id) ?? e)) {
			const recorded = this.recordedCancel(id, x.digest);
			if (recorded) return recorded;
		}
		return undefined;
	}

	/** A verdict is held for the channel's group, which the exchange keeps under its oldest digest (#2241). */
	private verdictHeld(id: string, e: IReleased): boolean {
		return groupOf(this.released.get(id) ?? e).some(
			(x): boolean => !!this.deps.conflictHeld?.(id, x.digest)
		);
	}

	/**
	 * Our recorded cancel again (section 5, v1.1 item 3), at a start and at
	 * each block: only while no verdict is held and our revert is not
	 * refused for our lock or a sighting of the candidate. A lock stops it
	 * for good. A sighting holds it back, reported once per process as
	 * cancelLost, and it goes again if the candidate leaves the chain before
	 * our `local`. The revert ends the entry, and with it this.
	 */
	private rebroadcastCancel(id: string, e: IReleased): void {
		const recorded = this.groupCancel(id, e);
		if (!recorded) return;
		if (this.verdictHeld(id, e)) return;
		const refusal = this.deps.revertRefusal?.(id);
		if (refusal?.kind === 'lock') return;
		if (refusal?.kind === 'inBlock') {
			if (!e.cancelLost) {
				e.cancelLost = true;
				this.deps.report(id, C.cancelLost);
			}
			return;
		}
		this.deps.broadcast?.(Buffer.from(recorded.transaction, 'hex'));
	}

	/**
	 * Our signed candidate again after a clean absence (#2151 Step 6c2,
	 * section 1 as amended by v1.1 items 1, 3 and 6): the watcher reports
	 * one only once its unspent list and the script history both answered
	 * without the candidate. At most once per tip, and only while every
	 * guard holds: the report is fresh; it names the released entry's own
	 * candidate, whose bytes are sent (the digest binding); this side holds
	 * it signed (the taker's assembled candidate, the giver's funded one);
	 * no record adopts it, no cancel of ours and no verdict is recorded,
	 * read strictly once, and no verdict is held in memory; no close is
	 * observed; no exit is requested and no simple close started; and our
	 * revert's dry refusal is none, `lock` (a candidate our `local` locked
	 * and a reorganisation removed must come back) or `inBlock` (the
	 * sighting it reads is the previous block's). Nothing is reported or
	 * logged. Since #2151 Step 6d (section 6) our recorded child follows the
	 * candidate. Never throws.
	 */
	candidateAbsent(
		id: string,
		txid: string,
		tip: number,
		fresh: () => boolean
	): void {
		try {
			if (!fresh()) return;
			const e = this.released.get(id);
			if (!e?.wire || !e.funding || e.candidate !== txid) return;
			const raw = e.role === 'taker' ? e.transaction : e.funded;
			if (!raw) return;
			const records = this.records;
			if (!records) return;
			// Guards 4 and 5, and the adoption, from one strict read: a read
			// that throws sends nothing, and the next absence asks again.
			const state = records.conversionRebroadcastState(id, e.digest);
			if (state.adopted || state.cancelled || state.conflict) return;
			if (this.cancelledHere(id, e) || this.verdictHeld(id, e)) return;
			if (this.deps.closeObserved?.(id)) return;
			// With no reader, as if an exit were requested: fail closed.
			if (this.deps.exitOrClosing?.(id) ?? true) return;
			const refusal = this.deps.revertRefusal?.(id);
			if (refusal && refusal.kind !== 'lock' && refusal.kind !== 'inBlock')
				return;
			if (e.absentAt === tip) return;
			e.absentAt = tip;
			// Our recorded child follows, from the same strict read (#2151 Step
			// 6d, section 6).
			this.sendCandidate(raw, state.child);
		} catch {
			// Nothing is sent; the next absence asks again.
		}
	}

	/**
	 * At each block (#2151 Step 6c1, sections 5 and 7): every recorded
	 * cancel again, under its gate, and each unanswered giver's lookup,
	 * also the first block after a start.
	 */
	block(): void {
		for (const [id, e] of [...this.released]) {
			this.contained(id, (): void => this.rebroadcastCancel(id, e));
			if (e.unanswered) void this.lookup(id, e);
		}
	}

	/**
	 * Whether an unanswered giver's timeout goes on (v1.1 item 16, v1.2
	 * item 9): the entry is live (not reverted or adopted) and unfunded,
	 * with no cancel recorded, no verdict held, our revert not refused and
	 * the host not refused in this process. Never throws.
	 */
	private timeoutLive(id: string, e: IReleased): boolean {
		try {
			return (
				this.released.get(id) === e &&
				!e.funded &&
				!e.hostRefused &&
				!e.lookupStopped &&
				!this.cancelledHere(id, e) &&
				!this.verdictHeld(id, e) &&
				!this.deps.revertRefusal?.(id)
			);
		} catch {
			return false;
		}
	}

	/**
	 * The giver's timeout lookup (section 7, v1.1 item 1): the candidate,
	 * looked up by the parent's funding output script, which every
	 * candidate spends. Found, it is checked and recorded as funded; absent,
	 * the giver cancels with cause timeout; a failed lookup is reported
	 * once and tried again at the next block. With no port or no `find` the
	 * timeout does what it did before. One lookup at a time and one per
	 * block; never throws.
	 */
	private async lookup(id: string, e: IReleased): Promise<void> {
		const chain = this.deps.chain?.();
		if (!chain?.find || e.looking) return;
		const height = this.deps.height();
		if (e.lookedAt === height || !this.timeoutLive(id, e)) return;
		e.looking = true;
		e.lookedAt = height;
		try {
			// The estimate first, so nothing awaits between the lookup's
			// answer and the cancel's checks and host call.
			const feerate = await this.feerateEstimate();
			if (feerate === undefined) {
				chain.log?.('conversion_cancel_no_estimate', { channelId: id });
				return;
			}
			if (!this.timeoutLive(id, e)) return;
			// An unanswered entry is a read release: it has its funding.
			const f = e.funding!;
			let raw: Buffer | null;
			try {
				raw = await chain.find(
					e.candidate,
					Transaction.fromHex(f.terms.parent).getId(),
					Buffer.from(f.scripts[f.sharedIndex], 'hex')
				);
			} catch (error) {
				if (e.lookupReported)
					chain.log?.('conversion_lookup_failed', {
						channelId: id,
						error: message(error)
					});
				else {
					e.lookupReported = true;
					this.deps.report(id, C.lookupFailed + message(error));
				}
				return;
			}
			e.lookupReported = false;
			if (raw) {
				// Only for the entry looked up, which a revert or an adoption
				// may have ended while the find was out. Not timeoutLive: our
				// own cancel recorded meanwhile still records funded.
				if (this.released.get(id) === e) this.foundCandidate(id, e, f, raw);
				return;
			}
			// The find was an await: the loop's conditions again, and the
			// cancel bound to the digest looked up for, so a conversion
			// released meanwhile is never cancelled by this lookup.
			if (!this.timeoutLive(id, e)) return;
			const out = await this.cancelOutcome(id, feerate, 'timeout', e.digest);
			// Logged, not reported: the next block checks again.
			if (!out.ok)
				chain.log?.('conversion_cancel_refused', {
					channelId: id,
					error: out.error
				});
		} catch (error) {
			chain.log?.('conversion_lookup_error', {
				channelId: id,
				error: message(error)
			});
		} finally {
			e.looking = false;
		}
	}

	/**
	 * The lookup found the candidate (section 7): checked as a seen
	 * candidate is, then recorded as funded and broadcast, as the taker's
	 * packet would be. One that does not check is today's invalid packet,
	 * and is never cancelled automatically.
	 */
	private foundCandidate(
		id: string,
		e: IReleased,
		f: IFinalConversionFunding,
		raw: Buffer
	): void {
		let tx: Transaction;
		try {
			tx = Transaction.fromBuffer(raw);
			checkConversionWitnesses(conversionFundingFacts(f), tx);
		} catch (error) {
			e.lookupStopped = true;
			if (!e.takerReported) {
				e.takerReported = true;
				this.deps.report(id, F.takerFunding + message(error));
			}
			return;
		}
		this.contained(id, (): void => this.recordFunded(id, e, tx, true));
	}

	/** The digest's recorded cancel. Never throws: a scope that does not read is refused elsewhere. */
	private recordedCancel(
		id: string,
		digest: string
	): IConversionCancelled | undefined {
		try {
			return this.records?.conversionCancelled(id, digest);
		} catch {
			return undefined;
		}
	}

	/**
	 * Tell the host of an ended conversion (#2151 Step 6a, section 4 and
	 * v1.2 item 4; since #2151 Step 6c2, section 2.4, any end), with a
	 * complete host only, the context rebuilt from disk by its cause: the
	 * row (a revert's or a stuck row's conflict, or a parent close), the
	 * release's attempt and inputs, the exits' direction and candidate, and
	 * the opening session's peer. One call per digest is out at a time in a
	 * process. Once the host answers `conversion-revert-told` is written; a
	 * throw is reported, and the next start tells again. Never throws.
	 */
	tellEnded(id: string, digest: string): void {
		// The host is set only when the conversion is offered: complete.
		const host = this.host;
		const records = this.records;
		const key = id + ':' + digest;
		if (!host || !records || this.revertTells.has(key)) return;
		let ctx: IAssetConversionRevert;
		try {
			const r = records
				.endedConversions(id)
				.find((c): boolean => c.digest === digest);
			const peer = this.deps.storage?.loadFinalOpeningSession(id)?.peer;
			if (!r || r.told || peer === undefined) return;
			ctx = {
				channelId: id,
				peer,
				attempt: Buffer.from(r.attempt, 'hex'),
				cause: r.cause,
				direction: r.direction,
				finalDigest: r.digest,
				fundingTxid: r.candidate,
				fundingOutputIndex: r.candidateIndex,
				conflictTxid: r.conflict.txid,
				conflictHeight: r.conflict.height,
				inputIndex: r.conflict.inputIndex,
				localInput: r.localInput
			};
		} catch {
			// Unread: the next start tells again.
			return;
		}
		this.revertTells.add(key);
		void this.hostCall(
			(): Promise<void> => host.revertConversionFunding(ctx)
		).then((answer): void => {
			this.revertTells.delete(key);
			if (answer.ok)
				this.contained(id, (): void => {
					records.recordConversionRevertTold(id, digest);
				});
			else if (answer.error !== undefined)
				this.contained(id, (): void =>
					this.deps.report(
						id,
						CONVERSION_REVERT_TEXTS.hostFailed + answer.error
					)
				);
		});
	}

	// ---- The bump (#2151 Step 6d, sections 4 to 6) ----

	/**
	 * Raise the fee of the channel's released conversion (section 4): the
	 * host signs a child of this side's own candidate outputs, which is
	 * checked, recorded, then sent after our candidate. A repeat answers the
	 * recorded child and sends both again; it never asks the host (M3). A
	 * refusal throws its text.
	 */
	async bump(
		id: string,
		feeratePerKw: number | undefined
	): Promise<ConversionBumpRecord> {
		const out = await this.bumpOutcome(id, feeratePerKw);
		if (!out.ok) throw new Error(out.error);
		return out.result;
	}

	/**
	 * One bump per digest at a time, and never beside a cancel of the
	 * digest (section 4.5): a caller awaits any cancel in flight, then any
	 * bump, taking a bump's result only when it recorded the child, and
	 * registers its own flight in the same turn as its last look. Each bump
	 * is bound to the digest released when it asked (section 4.6).
	 */
	private async bumpOutcome(
		id: string,
		feeratePerKw: number | undefined
	): Promise<BumpOutcome> {
		// Checks 1 and 2 before anything is read (section 1).
		const gate = this.bumpGate();
		if (gate !== undefined) return { ok: false, error: gate };
		const digest = this.releasedDigest(id);
		// No released entry, or one whose scope did not read: the checks
		// answer its refusal.
		if (digest === undefined) {
			const checked = this.bumpChecks(id);
			return {
				ok: false,
				error: 'refusal' in checked ? checked.refusal : B.noReleased
			};
		}
		const key = id + ':' + digest;
		for (;;) {
			const cancelling = this.cancelling.get(key);
			if (cancelling) {
				await cancelling;
				continue;
			}
			const flight = this.bumping.get(key);
			if (!flight) break;
			const settled = await flight;
			if (settled.ok && settled.recorded)
				return {
					ok: true,
					result: { ...settled.result, repeated: true },
					recorded: false
				};
		}
		const run = this.bumpSteps(id, feeratePerKw, digest).catch(
			(error: unknown): BumpOutcome => ({ ok: false, error: message(error) })
		);
		this.bumping.set(key, run);
		void run.then((): void => {
			if (this.bumping.get(key) === run) this.bumping.delete(key);
		});
		return run;
	}

	/** Section 4.2's checks 1 and 2: the conversion offered, and member 16. */
	private bumpGate(): string | undefined {
		if (!this.offered) return B.notOffered;
		if (typeof this.host!.signConversionBump !== 'function') return B.noMember;
		return undefined;
	}

	/**
	 * Section 4.2's checks 1 to 10 and 12 (M3), in order, with nothing
	 * written: the first refusal, or the recorded child, or the entry with
	 * this side's signed candidate and its own outputs.
	 */
	private bumpChecks(id: string):
		| { refusal: string }
		| {
				e: IReleased;
				f: IFinalConversionFunding;
				raw: Buffer;
				recorded: IConversionBumped;
		  }
		| { e: IReleased; f: IFinalConversionFunding; raw: Buffer; own: number[] } {
		const gate = this.bumpGate();
		if (gate !== undefined) return { refusal: gate };
		let e: IReleased | undefined;
		try {
			e = this.releasedFor(id);
		} catch (error) {
			return { refusal: B.unreadable + message(error) };
		}
		if (!e)
			return {
				refusal: this.latestReverted(id) ? B.reverted : B.noReleased
			};
		const f = e.funding;
		// An entry whose scope did not read carries its report.
		if (!f) return { refusal: e.unread ?? B.unreadable };
		// Check 4 (section 4.1): only a side whose budget pays the funding
		// fee; a side held to a fee of 0 would pay what the terms gave the
		// peer.
		if (BigInt(f.terms.localFeeBudget) <= 0n) return { refusal: B.notPayer };
		const own = f.localOutputs;
		if (!own?.length) return { refusal: B.noOutput };
		// Check 6 (N1): a taker's release always holds its candidate, a giver
		// holds it once funded.
		const raw = e.role === 'taker' ? e.transaction : e.funded;
		if (!raw) return { refusal: B.notSigned };
		const refusal = this.deps.revertRefusal?.(id);
		if (refusal) return { refusal: bumpRefusal(refusal) };
		// Check 8: check 7 lets a mempool-only close of the parent through,
		// and our candidate is never pushed against a close.
		if (this.deps.closeObserved?.(id)) return { refusal: B.closeStarted };
		if (this.cancelledHere(id, e)) return { refusal: B.cancelled };
		if (this.verdictHeld(id, e)) return { refusal: B.conflicted };
		const recorded = this.recordedBump(id, e.digest);
		if (recorded) return { e, f, raw, recorded };
		return { e, f, raw, own };
	}

	/**
	 * Section 4's steps: the checks, the target, the host, then in one
	 * synchronous turn the checks again, the answer's checks, the row and
	 * the sends.
	 */
	private async bumpSteps(
		id: string,
		feeratePerKw: number | undefined,
		digest: string
	): Promise<BumpOutcome> {
		const refuse = (error: string): BumpOutcome => ({ ok: false, error });
		let checked = this.bumpChecks(id);
		if ('refusal' in checked) return refuse(checked.refusal);
		// Another conversion released since: not this bump's (section 4.6).
		if (checked.e.digest !== digest) return refuse(B.noReleased);
		// Check 12 before check 11 (M3): a repeat needs no estimate.
		if ('recorded' in checked) return this.bumpRepeat(id, checked);
		let feerate = feeratePerKw;
		if (feerate === undefined) {
			feerate = await this.feerateEstimate();
			// The checks again after the await, on the same digest.
			checked = this.bumpChecks(id);
			if ('refusal' in checked) return refuse(checked.refusal);
			if (checked.e.digest !== digest) return refuse(B.noReleased);
			if ('recorded' in checked) return this.bumpRepeat(id, checked);
		}
		if (feerate === undefined || !Number.isFinite(feerate) || feerate <= 0)
			return refuse(B.noFeerate);
		const { e, f, raw, own } = checked;
		// The cancel's cap bounds the bump's target too (check 11).
		const target = Math.min(Math.ceil(feerate), MAX_CANCEL_FEERATE_PER_KW);
		const candidate = Transaction.fromBuffer(raw);
		const candidateFee = candidateFeeOf(f);
		// Check 13, on the signed bytes: a child cannot raise a candidate that
		// already pays the target.
		if (BigInt(target) * BigInt(candidate.weight()) <= candidateFee * 1000n)
			return refuse(B.notAbove);
		let ctx: IAssetConversionBump;
		try {
			ctx = this.bumpContext(id, e, f, candidate, candidateFee, target);
		} catch (error) {
			// Never a guessed direction, as for the cancel.
			return refuse(B.unreadable + message(error));
		}
		const host = this.host!;
		const answer = await this.hostCall(
			(): Promise<IAssetConversionBumpSigned> => host.signConversionBump!(ctx)
		);
		if (!answer.ok) return refuse(B.hostFailed + (answer.error ?? BR.timedOut));
		// From here to the sends nothing awaits (section 4.6): the checks
		// again on the same digest, the answer's checks with the held set,
		// the row and the sends share one turn.
		checked = this.bumpChecks(id);
		if ('refusal' in checked) return refuse(checked.refusal);
		if (checked.e.digest !== digest) return refuse(B.noReleased);
		if ('recorded' in checked) return this.bumpRepeat(id, checked);
		let tx: Transaction;
		let fee: bigint;
		try {
			({ tx, fee } = this.checkedBump(
				f,
				own,
				candidate,
				candidateFee,
				target,
				answer.value
			));
		} catch (error) {
			if (!(error instanceof InvalidBump)) return refuse(message(error));
			return refuse(B.invalid + error.message);
		}
		// The commit point: the row before any byte leaves.
		try {
			this.records!.recordConversionBumped(id, e.digest, {
				transaction: tx.toHex(),
				fee: fee.toString(),
				feeratePerKw: target
			});
		} catch (error) {
			return refuse(B.unreadable + message(error));
		}
		this.contained(id, (): void => this.sendCandidate(raw, tx.toHex()));
		return {
			ok: true,
			result: this.bumpResult(id, e, f, candidate, tx, fee, false),
			recorded: true
		};
	}

	/**
	 * Member 16's context (section 4.3): the release's own outputs with
	 * the unsigned candidate's scripts and values, a copy of the signed
	 * candidate, and the candidate's own fee (N6), never the cancel's.
	 */
	private bumpContext(
		id: string,
		e: IReleased,
		f: IFinalConversionFunding,
		candidate: Transaction,
		candidateFee: bigint,
		feeratePerKw: number
	): IAssetConversionBump {
		const unsigned = Transaction.fromHex(f.unsigned);
		return {
			channelId: id,
			peer: e.peer,
			attempt: Buffer.from(f.attempt, 'hex'),
			direction: this.directionOf(id, e.digest),
			finalDigest: e.digest,
			candidateTxid: e.candidate,
			candidate: Transaction.fromBuffer(candidate.toBuffer()),
			outputs: (f.localOutputs ?? []).map(
				(i): IAssetConversionBump['outputs'][number] => ({
					outputIndex: i,
					script: Buffer.from(unsigned.outs[i].script),
					value: BigInt(unsigned.outs[i].value)
				})
			),
			candidateFeeSats: candidateFee,
			feeratePerKw
		};
	}

	/**
	 * Section 4.4: the host's answer checked against the release, in this
	 * order (v1.1: no step 6; step 7 is S7's held set over every input and
	 * S8's refusal of any input but this side's candidate outputs). It
	 * throws `InvalidBump` with its reason, or the held-set read's own
	 * error; the child and its fee otherwise. It awaits nothing.
	 */
	private checkedBump(
		f: IFinalConversionFunding,
		own: number[],
		candidate: Transaction,
		candidateFee: bigint,
		feeratePerKw: number,
		signed: IAssetConversionBumpSigned
	): { tx: Transaction; fee: bigint } {
		// Step 1, on a copy, so a host that keeps its object cannot change
		// what is checked and recorded.
		let tx: Transaction;
		try {
			tx = Transaction.fromBuffer(signed.transaction.toBuffer());
		} catch {
			throw new InvalidBump(BR.prevouts);
		}
		const pv = signed.prevouts;
		if (
			!pv ||
			!Array.isArray(pv.scripts) ||
			!Array.isArray(pv.values) ||
			pv.scripts.length !== tx.ins.length ||
			pv.values.length !== tx.ins.length
		)
			throw new InvalidBump(BR.prevouts);
		let scripts: Buffer[];
		let values: bigint[];
		try {
			scripts = pv.scripts.map((b): Buffer => Buffer.from(b));
			values = pv.values.map((v): bigint => BigInt(v));
		} catch {
			throw new InvalidBump(BR.prevouts);
		}
		const unsigned = Transaction.fromHex(f.unsigned);
		const txid = unsigned.getId();
		const spends = tx.ins.map(outpointOf);
		if (new Set(spends).size !== spends.length) throw new InvalidBump(BR.twice);
		// Step 3: an input of the candidate would make it a cancel or a
		// conflict, never a bump.
		const inputs = new Set(unsigned.ins.map(outpointOf));
		if (spends.some((o): boolean => inputs.has(o)))
			throw new InvalidBump(BR.input);
		// Step 4: each candidate output it spends is this side's own, and the
		// candidate's own prevout, never the host's claim, is what it spends.
		const outputs = tx.ins.flatMap((i, n): number[] =>
			Buffer.from(i.hash).reverse().toString('hex') === txid ? [n] : []
		);
		for (const n of outputs) {
			const index = tx.ins[n].index;
			if (!own.includes(index)) throw new InvalidBump(BR.foreign);
			const out = unsigned.outs[index];
			if (!scripts[n].equals(out.script) || values[n] !== BigInt(out.value))
				throw new InvalidBump(BR.prevouts);
		}
		if (!outputs.length) throw new InvalidBump(BR.none);
		// Step 7: no input is held by another conversion or a splice, which an
		// unconfirmed candidate output may fund (S7); and the child adds no
		// input of its own (S8).
		this.checkBumpUnheld(spends);
		if (outputs.length !== tx.ins.length) throw new InvalidBump(BR.other);
		// Step 8: every prevout is known now, as a taproot sighash needs.
		tx.ins.forEach((input, n): void => {
			if (validateFundingWitness(tx, n, input.witness, { scripts, values }))
				throw new InvalidBump(BR.witness);
		});
		// Step 9: final at the node's own height.
		if (
			(tx.version !== 1 && tx.version !== 2) ||
			(tx.locktime !== 0 && tx.locktime > this.deps.height())
		)
			throw new InvalidBump(BR.final);
		if (
			tx.version === 2 &&
			tx.ins.some(
				(i): boolean =>
					(i.sequence & 0x80000000) === 0 && (i.sequence & 0xffff) > 0
			)
		)
			throw new InvalidBump(BR.final);
		// Step 10: 1 sat per vbyte of its own, and the package at the target.
		const fee = sumOf(values) - outputsOf(tx);
		const vsize = BigInt(tx.virtualSize());
		const pkg =
			BigInt(
				Math.ceil((feeratePerKw * (candidate.weight() + tx.weight())) / 1000)
			) - candidateFee;
		const floor = vsize > pkg ? vsize : pkg;
		if (fee < floor)
			throw new InvalidBump('its fee is below ' + floor.toString() + ' sats');
		if (tx.weight() > MAX_STANDARD_TX_WEIGHT) throw new InvalidBump(BR.weight);
		return { tx, fee };
	}

	/**
	 * No input of the child is held by another conversion or a splice
	 * (S7). The strict read's own throw is the records' text.
	 */
	private checkBumpUnheld(spends: string[]): void {
		let held: Set<string>;
		try {
			held = this.deps.storage!.loadFinalSpliceWalletOutpoints();
		} catch (error) {
			// The strict read's own text (walletHeld) already says the records
			// cannot be read, so it is not prefixed again.
			const text = message(error);
			throw new Error(
				text.startsWith(UNREADABLE_STEM) ? text : B.unreadable + text
			);
		}
		if (spends.some((o): boolean => held.has(o)))
			throw new InvalidBump(BR.another);
	}

	/**
	 * A recorded child again (check 12, M3): our candidate and the child
	 * sent again, the stored fee answered, and the host not asked.
	 */
	private bumpRepeat(
		id: string,
		checked: {
			e: IReleased;
			f: IFinalConversionFunding;
			raw: Buffer;
			recorded: IConversionBumped;
		}
	): BumpOutcome {
		const { e, f, raw, recorded } = checked;
		this.contained(id, (): void =>
			this.sendCandidate(raw, recorded.transaction)
		);
		return {
			ok: true,
			result: this.bumpResult(
				id,
				e,
				f,
				Transaction.fromBuffer(raw),
				Transaction.fromHex(recorded.transaction),
				BigInt(recorded.fee),
				true
			),
			recorded: false
		};
	}

	/** Section 5's result, without the node's broadcast fields. */
	private bumpResult(
		id: string,
		e: IReleased,
		f: IFinalConversionFunding,
		candidate: Transaction,
		tx: Transaction,
		fee: bigint,
		repeated: boolean
	): ConversionBumpRecord {
		const pkg = candidateFeeOf(f) + fee;
		return {
			bumped: true,
			repeated,
			channelId: id,
			candidateTxid: e.candidate,
			childTxid: tx.getId(),
			spends: tx.ins
				.map(outpointOf)
				.filter((o): boolean => o.startsWith(e.candidate + ':')),
			feeSats: Number(fee),
			packageFeeSats: Number(pkg),
			packageSatsPerVbyte:
				Math.round(
					(Number(pkg) / (candidate.virtualSize() + tx.virtualSize())) * 10
				) / 10
		};
	}

	/**
	 * Our signed candidate, then our recorded child when there is one
	 * (section 6): the watcher hands them to the backend in that order, and
	 * a child refused for its missing parent waits in the retry queue.
	 */
	private sendCandidate(raw: Buffer, child: string | undefined): void {
		this.deps.broadcast?.(Buffer.from(raw));
		if (child !== undefined) this.deps.broadcast?.(Buffer.from(child, 'hex'));
	}

	/** The digest's recorded child. Never throws: a scope that does not read is refused elsewhere. */
	private recordedBump(
		id: string,
		digest: string
	): IConversionBumped | undefined {
		try {
			return this.records?.conversionBumped(id, digest);
		} catch {
			return undefined;
		}
	}

	/**
	 * The revert's told pass (#2151 Step 6a, v1.2 item 4), queued by the
	 * sweep beside section 12's, in its own microtask: every ended
	 * conversion (#2151 Step 6c2, section 2.4) is offered to `tellEnded`,
	 * which tells again each one with no `conversion-revert-told` on disk.
	 */
	private queueRevertTold(): void {
		if (!this.offered) return;
		queueMicrotask((): void => {
			try {
				const records = this.records;
				if (!records) return;
				for (const id of records.conversionChannels())
					for (const r of records.endedConversions(id))
						this.tellEnded(id, r.digest);
			} catch {
				// Contained: the next start tells again.
			}
		});
	}

	/** Refused once per connection: a warning, then a disconnect (10.2). */
	private refuseReleased(id: string, e: IReleased): void {
		if (e.refused) return;
		e.refused = true;
		this.contained(id, () => {
			if (this.deps.refuse) this.deps.refuse(e.peer, id, F.releasedUpdate);
			else {
				this.deps.report(id, F.releasedUpdate);
				this.deps.disconnect(e.peer);
			}
		});
	}

	/** The taker's packet at a released giver (5.5); a taker drops every copy. */
	private takerFunding(id: string, e: IReleased, payload: Buffer): void {
		if (e.role !== 'giver' || !e.wire || !e.funding || e.funded) return;
		let tx: Transaction;
		try {
			const f = conversionFundingFacts(e.funding);
			tx = finalSpliceFunding.assembleFinalSplice(
				f.c,
				f.terms,
				Buffer.from(id, 'hex'),
				f.localNonce,
				f.peerNonce,
				Buffer.from(e.wire),
				Buffer.from(payload)
			);
		} catch (error) {
			// Once per connection, so a taker cannot flood the reports.
			if (!e.takerReported) {
				e.takerReported = true;
				this.deps.report(id, F.takerFunding + message(error));
			}
			return;
		}
		this.recordFunded(id, e, tx, true);
		// A late answer to a replacement given up as unanswered (#2241).
		if (this.released.get(id) !== e && e.funded) this.elect(id, e.candidate);
	}

	/** A peer tx_abort after the release (section 9): echoed once per connection; at an unfunded giver, unanswered. */
	private releasedAbort(id: string, e: IReleased, payload: Buffer): void {
		if (!e.echoed) {
			e.echoed = true;
			let data: Buffer;
			try {
				data = decodeTxAbortMessage(payload).data;
			} catch {
				data = payload.subarray(32);
			}
			this.contained(id, () =>
				this.deps.send(
					e.peer,
					M.TX_ABORT,
					encodeTxAbortMessage({ channelId: Buffer.from(id, 'hex'), data })
				)
			);
		}
		this.unanswered(id, e);
	}

	/**
	 * Our channel_reestablish's fields (section 11.1): only a giver whose release
	 * has its packet, with no funded candidate, on a connection with bit 463
	 * names the candidate, with no retransmit request and no nonce entry.
	 * Once a record adopts the candidate it names nothing (#2151 Step 5b,
	 * 5.3).
	 */
	reconnectFields(
		id: string,
		peer: string
	):
		| { nextFundingTxid: Buffer; nextFundingRetransmitFlags: number }
		| undefined {
		try {
			const e = this.releasedFor(id);
			// The newest unanswered candidate: its taker may hold it (#2241).
			const named =
				e &&
				groupOf(e)
					.reverse()
					.find((x): boolean => x.role === 'giver' && !x.funded);
			if (
				!e ||
				!named?.wire ||
				e.peer !== peer ||
				!named.candidate ||
				!this.negotiated(id, peer) ||
				groupOf(e).some((x): boolean => this.candidateAdopted(id, x.candidate))
			)
				return undefined;
			return {
				nextFundingTxid: Buffer.from(named.candidate, 'hex').reverse(),
				nextFundingRetransmitFlags: 0
			};
		} catch {
			return undefined;
		}
	}

	/**
	 * A peer's channel_reestablish (section 11.2): the conversion takes a
	 * next_funding_txid naming a candidate of its scope, or, on a generation
	 * 6 channel with bit 463, one the branch's validator would not read. It
	 * then hands the branch the payload without it, its retransmit flags, its
	 * commit nonce and any nonce entry naming it, and answers once the
	 * connection is established. Retransmit flag 1 is refused. Anything else,
	 * and a payload that does not decode, passes unchanged. Once a record
	 * adopts the candidate (#2151 Step 5b, 5.3 and v1.1 item 11) it is taken
	 * and answered with nothing, and a nonce entry naming it, the record
	 * funding's, stays.
	 */
	reconnect(
		id: string,
		peer: string,
		payload: Buffer,
		known: (txid: Buffer) => boolean
	): Buffer | null {
		let msg: ReturnType<typeof decodeChannelReestablishMessage>;
		try {
			msg = decodeChannelReestablishMessage(payload, { finalTaproot: true });
		} catch {
			return payload;
		}
		// The peer's my_current_funding_locked (#2151 Step 5a, section 7 and
		// amendment v2.1 item 14): naming the candidate it is the peer's lock;
		// naming the parent once our record exists it is 5b's. Either is
		// stripped before the branch's validator reads it.
		const mixed = this.mixedState(id, peer);
		let changed = false;
		// Naming a reverted candidate it is a lock only a reorganisation
		// deeper than the lock depth allows (#2151 Step 6b, section 7 item 1
		// and Q4): stripped too, so the reestablish completes on the parent,
		// and reported once.
		const locked = msg.myCurrentFundingLocked?.txid;
		if (
			locked &&
			this.revertedCandidate(id, Buffer.from(locked).reverse().toString('hex'))
		) {
			const { myCurrentFundingLocked: _reverted, ...without } = msg;
			msg = without;
			changed = true;
			this.contained(id, (): void => this.deps.conflict?.lockedReverted(id));
		}
		if (
			this.peerFundingLocked(id, peer, msg.myCurrentFundingLocked?.txid, mixed)
		) {
			const { myCurrentFundingLocked: _locked, ...without } = msg;
			msg = without;
			changed = true;
		}
		const renamed = mixed && this.mixedNonces(msg.nextLocalNonces, mixed);
		// This connection's nonces are exchanged in the parent's type: our
		// confirmation reconnects it once (#2151 Step 5a, v2.3 item 1).
		if (mixed?.live && !mixed.adopted) {
			const e = this.released.get(id);
			if (e?.peer === peer) e.reestablished = true;
		}
		if (renamed) {
			msg = { ...msg, nextLocalNonces: renamed };
			changed = true;
		}
		if (changed) payload = encodeChannelReestablishMessage(msg);
		const txid = msg.nextFundingTxid;
		if (!txid) return payload;
		const display = Buffer.from(txid).reverse().toString('hex');
		let take = false;
		try {
			const storage = this.deps.storage;
			if (!storage?.canConvertAssetChannels) return payload;
			const e = this.releasedFor(id);
			take =
				(!!e &&
					e.peer === peer &&
					!!e.wire &&
					this.releasedCandidate(id, display)) ||
				!!this.records?.finalConversionCandidates(id).includes(display) ||
				(this.negotiated(id, peer) && !known(Buffer.from(txid)));
		} catch {
			return payload;
		}
		if (!take) return payload;
		if ((msg.nextFundingRetransmitFlags ?? 0) !== 0) {
			const e = this.releasedFor(id);
			this.contained(id, () => {
				if (this.deps.refuse) this.deps.refuse(peer, id, F.retransmit);
				else {
					this.deps.report(id, F.retransmit);
					this.deps.disconnect(peer);
				}
			});
			if (e) e.refused = true;
			return null;
		}
		const adopted = this.candidateAdopted(id, display);
		if (!adopted) this.reconnects.set(id, { peer, txid: display });
		const {
			nextFundingTxid: _txid,
			nextFundingRetransmitFlags: _flags,
			currentCommitNonce: _nonce,
			nextLocalNonces,
			...rest
		} = msg;
		const nonces = adopted
			? nextLocalNonces
			: nextLocalNonces?.filter((n) => !n.fundingTxid.equals(txid));
		return encodeChannelReestablishMessage({
			...rest,
			...(nonces && nonces.length && { nextLocalNonces: nonces })
		});
	}

	/** Whether a `channel-type` record of the channel has `txid` (display order) as its funding (#2151 Step 5b, 5.3). Never throws. */
	private candidateAdopted(id: string, txid: string): boolean {
		try {
			return !!this.deps.storage
				?.loadFinalChannelTypeRecords(id)
				.some(
					(r): boolean =>
						Transaction.fromHex(r.funding.fundingTxHex).getId() === txid
				);
		} catch {
			return false;
		}
	}

	/**
	 * Whether the peer's TLV 5 `txid` (internal order) is the conversion's
	 * (v2.1 item 14): the released candidate, taken as the peer's lock as
	 * its splice_locked is, or the parent once our record adopted the
	 * candidate. Never throws.
	 */
	private peerFundingLocked(
		id: string,
		peer: string,
		txid: Buffer | undefined,
		mixed: IMixedState | undefined
	): boolean {
		const lock = this.deps.lock;
		if (!txid || !lock || !mixed) return false;
		const display = Buffer.from(txid).reverse().toString('hex');
		if (mixed.live && display === mixed.candidate) {
			const e = this.released.get(id);
			if (e) e.peerLocking = true;
			lock.peerLocked(id, peer, display);
			return true;
		}
		return mixed.adopted && display === mixed.parent;
	}

	/** A peer channel_reestablish whose TLV 5 names a released candidate with a lock entry: parking starts and the peer's lock is taken. Never throws. */
	private reestablishLock(peer: string, payload: Buffer): void {
		try {
			const e = this.releasedOf(peer, payload);
			if (!e?.candidate) return;
			const msg = decodeChannelReestablishMessage(payload, {
				finalTaproot: true
			});
			const txid = msg.myCurrentFundingLocked?.txid;
			const id = payload.subarray(0, 32).toString('hex');
			if (!txid) return;
			const display = Buffer.from(txid).reverse().toString('hex');
			const locked = groupOf(e).find((x): boolean => x.candidate === display);
			if (
				!locked ||
				!this.elect(id, display) ||
				!this.deps.lock?.has(id, display)
			)
				return;
			locked.peerLocking = true;
			this.deps.lock.peerLocked(id, peer, display);
		} catch {
			// The reestablish hook reads it again.
		}
	}

	/**
	 * A channel's conversion as a reestablish sees it (#2151 Step 5a, section
	 * 7): a live lock entry for its released candidate, or a record a
	 * conversion adopted while the channel still stands at the record's
	 * state, with the parent and candidate txids and whether our record
	 * exists. Undefined for any other channel. Never throws.
	 */
	private mixedState(id: string, peer: string): IMixedState | undefined {
		const storage = this.deps.storage;
		const readers = this.records;
		if (!storage?.canConvertAssetChannels || !readers) return undefined;
		try {
			const e = this.releasedFor(id);
			const lock = this.deps.lock;
			if (
				e &&
				e.peer === peer &&
				e.candidate &&
				e.funding &&
				lock?.has(id, e.candidate)
			)
				return {
					live: true,
					candidate: e.candidate,
					parent: Transaction.fromHex(e.funding.terms.parent).getId(),
					adopted: lock.adoptedUnconfirmed(id),
					peerNextNonce: readers.conversionOfFunding(id, e.candidate)
						?.peerNextNonce
				};
			if (e) return undefined;
			const record = storage.loadFinalChannelTypeRecords(id).at(-1);
			// It ends with the record's state: once a commitment round in the
			// new type completed, the peer's reestablish reaches the validators
			// unchanged (v2.4 item 5).
			if (
				!record ||
				readers.typeLedgerHeight(id) !== Number(record.stateNumber)
			)
				return undefined;
			const candidate = Transaction.fromHex(
				record.funding.fundingTxHex
			).getId();
			const c = readers.conversionOfFunding(id, candidate);
			return c
				? {
						live: false,
						candidate,
						parent: c.parent,
						adopted: true,
						peerNextNonce: c.peerNextNonce
				  }
				: undefined;
		} catch {
			return undefined;
		}
	}

	/**
	 * The peer's nonce entries across the mixed state (section 7): with our
	 * record, an entry naming the parent becomes the candidate's with the
	 * peer's N + 1 nonce from its tx_complete, which our seed holds; without
	 * it, an entry naming the candidate becomes the parent's. Undefined when
	 * nothing changes.
	 */
	private mixedNonces(
		nonces: { fundingTxid: Buffer; nonce: Buffer }[] | undefined,
		m: IMixedState
	): { fundingTxid: Buffer; nonce: Buffer }[] | undefined {
		if (!nonces?.length) return undefined;
		const hash = (display: string): Buffer =>
			Buffer.from(display, 'hex').reverse();
		const names = (n: { fundingTxid: Buffer }, display: string): boolean =>
			n.fundingTxid.equals(hash(display));
		const [from, to] = m.adopted
			? [m.parent, m.candidate]
			: [m.candidate, m.parent];
		if (
			!nonces.some((n): boolean => names(n, from)) ||
			nonces.some((n): boolean => names(n, to))
		)
			return undefined;
		if (m.adopted && !m.peerNextNonce) return undefined;
		return nonces.map((n): { fundingTxid: Buffer; nonce: Buffer } =>
			names(n, from)
				? {
						fundingTxid: hash(to),
						nonce: m.adopted ? Buffer.from(m.peerNextNonce!, 'hex') : n.nonce
				  }
				: n
		);
	}

	/**
	 * Our TLV 5 while a released candidate has its lock entry (#2151 Step
	 * 5a, 4.6 and v2.1 item 4): the candidate once our `local` is written and
	 * the peer has not locked, else the parent in place of a candidate the
	 * branch named. Undefined leaves the branch's own. Never throws.
	 */
	reconnectLocked(
		id: string,
		peer: string,
		current: { txid: Buffer; retransmitFlags: number } | undefined
	): { txid: Buffer; retransmitFlags: number } | undefined {
		const lock = this.deps.lock;
		if (!current || !lock) return undefined;
		try {
			const e = this.releasedFor(id);
			if (
				!e ||
				e.peer !== peer ||
				!e.candidate ||
				!e.funding ||
				!lock.has(id, e.candidate)
			)
				return undefined;
			const candidate = Buffer.from(e.candidate, 'hex').reverse();
			if (lock.locked(id) === e.candidate)
				return { txid: candidate, retransmitFlags: 0 };
			if (current.txid.equals(candidate))
				return {
					txid: Transaction.fromHex(e.funding.terms.parent).getHash(),
					retransmitFlags: 0
				};
			return undefined;
		} catch {
			return undefined;
		}
	}

	/** The connection is established (11.2): our packet again, or tx_abort for a candidate not funded here. */
	reconnectEstablished(id: string, peer: string): void {
		// The conflict exchange first (#2151 Step 6b, section 7 item 3): FOT
		// calls this before channel_ready and the retransmissions, so its
		// unprompted ack or its request is ahead of them.
		this.contained(id, (): void => this.deps.conflict?.established(id, peer));
		const r = this.reconnects.get(id);
		if (!r || r.peer !== peer) return;
		this.reconnects.delete(id);
		const active = this.releasedFor(id);
		if (active && active.peer === peer && !active.wire) return;
		const e =
			active?.peer === peer
				? groupOf(active).find((x): boolean => x.candidate === r.txid)
				: undefined;
		if (e) {
			// A side that cancelled replays nothing (#2151 Step 6c1, v1.1 item
			// 10): its tx_signatures would hand the peer the candidate.
			if (this.cancelledHere(id, e)) return;
			// Nor after a stuck row (#2151 Step 6c2, v1.2 item 7): the
			// candidate can never confirm.
			if (this.stuckOnDisk(id, e.candidate)) return;
			if (!e.replayed) {
				e.replayed = true;
				this.contained(id, () =>
					this.deps.send(peer, M.TX_SIGNATURES, Buffer.from(e.wire!))
				);
			}
			const raw = e.role === 'taker' ? e.transaction : e.funded;
			if (raw && !e.rebroadcast) {
				e.rebroadcast = true;
				this.contained(id, () => this.deps.broadcast?.(Buffer.from(raw)));
			}
			return;
		}
		// A reverted candidate is funded nowhere now (section 7 item 2): the
		// released peer hears our unprompted ack instead, and a tx_abort
		// would make an unfunded giver record `conversion-unanswered`.
		if (this.revertedCandidate(id, r.txid)) return;
		this.unknownSent.set(id, { peer });
		this.contained(id, () =>
			this.deps.send(
				peer,
				M.TX_ABORT,
				encodeTxAbortMessage({
					channelId: Buffer.from(id, 'hex'),
					data: Buffer.from(F.unknownCandidate, 'utf8')
				})
			)
		);
	}

	/** At startup (8.3): each released candidate's watch, and a funded one rebroadcast. */
	restoreReleased(): void {
		for (const [id, e] of this.released) this.restoreActions(id, e);
		this.restoredReleased = true;
		// Channels the sweep left to their first use (8.4) are read now, so
		// their watch and rebroadcast run at startup too (section 8.3).
		if (!this.unswept && !this.unsettled.size) return;
		let ids: string[] = [];
		try {
			ids = this.unswept
				? (this.deps.storage?.loadFinalDaemonOpenings() ?? []).map(
						(o) => o.candidate.channelId
				  )
				: [...this.unsettled];
		} catch {
			ids = [...this.unsettled];
		}
		for (const id of ids) this.contained(id, () => void this.releasedFor(id));
	}

	/**
	 * A released entry's startup actions (8.3): its watch, and a funded
	 * candidate rebroadcast, each contained. After a force close on the
	 * parent the candidate is not rebroadcast (#2151 Step 4c2, 2.4). Since
	 * #2151 Step 6d (section 6) our recorded child follows it.
	 */
	private restoreActions(id: string, e: IReleased): void {
		if (!e.wire) return;
		for (const x of groupOf(e))
			this.contained(id, () => this.watchCandidate(id, x));
		// After a stuck row no input is watched and nothing is sent: the
		// candidate can never confirm (#2151 Step 6c2, v1.1 item 3 change 7
		// and item 9). A read that throws counts as none (v1.2 item 6).
		if (this.stuckOnDisk(id, e.candidate)) return;
		this.contained(id, (): void => this.armInputs(id, e));
		// Our recorded cancel goes instead of our candidate, under its gate
		// (#2151 Step 6c1, section 5 and v1.1 item 3).
		if (this.cancelledHere(id, e)) {
			this.contained(id, (): void => this.rebroadcastCancel(id, e));
			return;
		}
		// The newest candidate this side holds signed, our own lock's aside.
		const sent = this.ownLock(id, e)
			? e
			: groupOf(e)
					.reverse()
					.find((x): boolean => !!signedOf(x)) ?? e;
		const raw = signedOf(sent);
		if (raw && !this.parentExitRecorded(id, e))
			this.contained(id, (): void =>
				this.sendCandidate(raw, this.startChild(id, sent))
			);
	}

	/**
	 * Our recorded child at a start (#2151 Step 6d, section 6), read
	 * tolerantly: only while no close is observed and no exit is requested
	 * and no simple close started (S2, 6c2's guards 6 and 7a), since a child
	 * would only raise what a close must outbid. Never throws.
	 */
	private startChild(id: string, e: IReleased): string | undefined {
		if (this.deps.closeObserved?.(id)) return undefined;
		if (this.deps.exitOrClosing?.(id) ?? true) return undefined;
		return this.recordedBump(id, e.digest)?.transaction;
	}

	/** The channel's recorded exit spends the release's parent output (2.4). Never throws. */
	private parentExitRecorded(id: string, e: IReleased): boolean {
		try {
			const exit =
				this.deps.storage?.loadFinalDaemonOpening(id)?.exitToBroadcast;
			if (!exit || !e.funding) return false;
			const input = Transaction.fromBuffer(exit).ins[0];
			return (
				input.hash.equals(
					Transaction.fromHex(e.funding.terms.parent).getHash()
				) && input.index === e.funding.terms.parentIndex
			);
		} catch {
			return false;
		}
	}

	/**
	 * The channel's released candidate as the exit readers see it (#2151
	 * Step 4c2): the candidate's txid, empty when the scope did not read, and
	 * its funding, parent and shared input outputs. Runs the first-use read
	 * (8.4). A read that throws gives none, so the chain callbacks keep the
	 * base's ways on a channel that never converted; with `strict` the
	 * throw goes to the caller, which is how the force close refuses it.
	 */
	releasedExit(
		id: string,
		strict = false
	): IReleasedConversionExit | undefined {
		let e: IReleased | undefined;
		try {
			e = this.releasedFor(id);
		} catch (error) {
			if (strict) throw error;
			return undefined;
		}
		if (!e) return undefined;
		const view: IReleasedConversionExit = { candidate: e.candidate };
		if (!e.candidate || !e.funding) return view;
		try {
			const f = e.funding;
			const outpoint = (txid: string, index: number): string =>
				txid + ':' + index;
			const unsigned = Transaction.fromHex(f.unsigned);
			const shared = unsigned.ins[f.sharedIndex];
			// A guard only: the release computes its candidate from these bytes.
			if (unsigned.getId() !== e.candidate || !shared) return view;
			return {
				candidate: e.candidate,
				candidateOutpoint: outpoint(
					e.candidate,
					e.ref?.fundingOutputIndex ?? f.fundingIndex
				),
				parentOutpoint: outpoint(
					Transaction.fromHex(f.terms.parent).getId(),
					f.terms.parentIndex
				),
				sharedOutpoint: outpoint(
					Buffer.from(shared.hash).reverse().toString('hex'),
					shared.index
				),
				...(e.siblings?.length && {
					siblings: e.siblings.map(
						(x): { candidate: string; candidateOutpoint: string } => ({
							candidate: x.candidate,
							candidateOutpoint: outpoint(
								x.candidate,
								x.ref?.fundingOutputIndex ?? x.funding!.fundingIndex
							)
						})
					)
				})
			};
		} catch {
			return view;
		}
	}

	/** The candidate's watch (7.2), at the channel's minimum depth. */
	private watchCandidate(id: string, e: IReleased): void {
		if (e.ref && e.wire) this.deps.watch?.(id, { ...e.ref });
	}

	/**
	 * Why a local cooperative close is refused (10.3): a released candidate
	 * of the channel, also one whose scope did not read. Since #2151 Step
	 * 4c2 (2.1) the force close and the two close hooks take an exit of the
	 * observed branch instead, and only `initiateShutdown` asks this.
	 */
	refusesClose(id: string): string | undefined {
		return this.releasedFor(id) ? F.releasedClose : undefined;
	}

	/**
	 * Whether `tx` is a released candidate of the channel (section 7.3): the
	 * parent's watch then reads it as the successor, not a close. With
	 * `record`, a giver without conversion-funded checks its witnesses against
	 * the released facts and records it once. An entry whose scope did not
	 * read names the candidate from the signer's enforceable-exit claim
	 * (section 8.4). Never throws.
	 */
	releasedSpend(id: string, tx: Transaction, record: boolean): boolean {
		try {
			const active = this.releasedFor(id);
			if (!active) return false;
			const txid = tx.getId();
			if (!active.candidate) return this.claimedCandidate(id, txid);
			const e = groupOf(active).find((x): boolean => x.candidate === txid);
			if (!e) return false;
			if (record && e.role === 'giver' && !e.funded && e.funding)
				this.contained(id, () => {
					checkConversionWitnesses(conversionFundingFacts(e.funding!), tx);
					this.recordFunded(id, e, tx, false);
				});
			return true;
		} catch {
			// A read that throws is a scope that does not read: the signer's
			// claim still names the candidate (8.4, the Invariant).
			try {
				return this.claimedCandidate(id, tx.getId());
			} catch {
				return false;
			}
		}
	}

	/** The signer claimed an enforceable exit on `txid` for the channel (FSF's claim, outside the conversion scope). */
	private claimedCandidate(id: string, txid: string): boolean {
		const storage = this.deps.storage;
		const authority = storage?.canConvertAssetChannels
			? this.records?.conversionSigningAuthority()
			: undefined;
		return !!authority?.claimed('splice/enforceable-exit/' + id + '/' + txid);
	}

	/** Subtype 98 and 99 frames naming a released attempt of the peer: dropped with no warning (8.2). */
	dropsFrame(peer: string, subtype: number, raw: Buffer): boolean {
		if (!Buffer.isBuffer(raw)) return false;
		const attempt =
			subtype === BeignetCustomSubtype.ASSET_SPLICE
				? raw.subarray(2, 34)
				: raw.subarray(1, 33);
		if (attempt.length !== 32) return false;
		for (const e of this.released.values())
			if (
				e.peer === peer &&
				groupOf(e).some((x): boolean => !!x.attempt?.equals(attempt))
			)
				return true;
		return false;
	}

	// ---- The initiator's start ----

	/**
	 * Start a conversion of `channelId` (hex) under the host's agreement
	 * `reference`. Rejects with the end's text when the attempt ends before
	 * its terms are sent, and resolves once they are sent, with the attempt
	 * id, the terms digest (both lowercase hex) and the direction (#2151 E1,
	 * A1.1).
	 */
	async start(
		channelId: string,
		request: { reference: Buffer }
	): Promise<{
		attempt: string;
		termsDigest: string;
		direction: IAssetConversionTerms['direction'];
	}> {
		const id = channelId;
		if (!this.offered || !this.host) throw new Error(NOT_OFFERED);
		// Before any gate, so a bad argument runs none (E1, A1.1): TERMS's
		// bound, 1 to 64 bytes.
		if (
			!Buffer.isBuffer(request?.reference) ||
			!REFERENCE.test(request.reference.toString('hex'))
		)
			throw new Error(T.reference);
		const storage = this.runtime!.storage;
		const session =
			typeof id === 'string' && /^[0-9a-f]{64}$/.test(id)
				? storage.loadFinalOpeningSession(id)
				: null;
		if (!session || !this.deps.connected(id)) throw new Error(NOT_CONNECTED);
		if (!this.negotiated(id, session.peer)) throw new Error(NOT_NEGOTIATED);
		if (this.attempts.has(id)) throw new Error(T.held);
		if (this.recordOpen(id)) throw new Error(OTHER_ATTEMPT);
		const a = this.open(id, session.peer, true);
		a.reference = request.reference.toString('hex');
		const host = this.host;
		try {
			await this.barrier(a);
			this.live(a);
			const parent = this.preconditions(id);
			a.direction = directionOf(parent);
			const base = this.context(a, parent);
			// From the read the check below makes, so terms a host builds from
			// the context alone pass it (E1, A3.2).
			const facts = this.facts(id, parent);
			const proposed = await this.hostCall(() =>
				host.conversionTerms(
					{ ...base, parent: { ...base.parent }, facts },
					{
						reference: Buffer.from(request.reference)
					}
				)
			);
			this.live(a);
			if (!proposed.ok) throw new Error(DECLINED);
			let terms: IAssetConversionTerms;
			try {
				terms = canonicalAssetConversionTerms(proposed.value);
			} catch {
				throw new Error(T.invalid);
			}
			// Only `replace` names a replaced candidate (#2241).
			if (terms.replaces !== undefined) throw new Error(T.invalid);
			return await this.announce(a, parent, base, terms);
		} catch (error) {
			if (!a.ended) this.end(a, message(error));
			throw new Error(a.endText);
		}
	}

	/** The start's second half, shared with a replacement's: the terms' checks, the host's word, then the terms on the wire. */
	private async announce(
		a: IAttempt,
		parent: IAssetConversionParent,
		base: Omit<IAssetConversionContext, 'attempt'>,
		terms: IAssetConversionTerms
	): Promise<{
		attempt: string;
		termsDigest: string;
		direction: IAssetConversionTerms['direction'];
	}> {
		const id = a.id;
		const host = this.host!;
		const failure = assetConversionTermsFailure(
			terms,
			this.expectation(id, parent, a.reference),
			Date.now()
		);
		if (failure) throw new Error(failure);
		a.terms = terms;
		a.bytes = Buffer.from(JSON.stringify(terms), 'utf8');
		a.digest = assetConversionBytesDigest(a.bytes);
		// One draw per start; a draw that throws ends the start here,
		// before verifyConversionTerms, so no host is told of its end.
		a.nonce = this.drawNonce();
		a.attempt = attemptId(
			id,
			parent.txid,
			parent.outputIndex,
			a.digest,
			parent.opener,
			a.nonce
		);
		// Also while the host has not answered the abandon of an earlier
		// attempt with this id. With a fresh nonce per start, both guard
		// only against a repeating random source (a second line).
		if (
			this.withdrawn.has(withdrawnKey(id, a.attempt)) ||
			this.pendingTells.has(withdrawnKey(id, a.attempt))
		)
			throw new Error(TOO_SOON);
		const floor = await this.floorFailure(terms);
		this.live(a);
		if (floor) throw new Error(floor);
		a.ctx = { ...base, attempt: Buffer.from(a.attempt) };
		a.verified = true;
		const ctx = this.termsCtx(a, parent);
		const verdict = await this.hostCall(() =>
			host.verifyConversionTerms(
				ctx,
				JSON.parse(JSON.stringify(terms)) as IAssetConversionTerms,
				Buffer.from(a.digest!)
			)
		);
		this.live(a);
		if (!verdict.ok || verdict.value !== true) throw new Error(DECLINED);
		await this.barrier(a);
		this.live(a);
		parent = this.preconditions(id);
		this.recheck(a, parent);
		this.sendTerms(a);
		a.state = 'announced';
		a.reply = this.timer(REPLY_BOUND_MS, () =>
			this.enqueue(a, () => {
				if (a.state === 'announced') this.fail(a, WITHDRAWN);
			})
		);
		return {
			attempt: a.attempt.toString('hex'),
			termsDigest: a.digest!.toString('hex'),
			direction: terms.direction
		};
	}

	// ---- The fee-only replacement (#2241) ----

	/**
	 * Replace the channel's released candidate with one that pays more: the
	 * same parent, trade, inputs and outputs, a higher feerate paid by the
	 * terms' funding payer, and new signatures from both sides. The payer
	 * alone starts it, as the initiator of its own quiescence. Resolves once
	 * the terms are sent. The first candidate stays released and watched, so
	 * whichever confirms is adopted.
	 */
	async replace(
		id: string,
		feeratePerKw?: number
	): Promise<{
		attempt: string;
		termsDigest: string;
		direction: IAssetConversionTerms['direction'];
		candidateTxid: string;
		feeratePerKw: number;
	}> {
		let checked = this.replaceChecks(id, true);
		if ('refusal' in checked) throw new Error(checked.refusal);
		let feerate = feeratePerKw;
		if (feerate === undefined) {
			const { digest } = checked.e;
			feerate = await this.feerateEstimate();
			checked = this.replaceChecks(id, true);
			if ('refusal' in checked) throw new Error(checked.refusal);
			if (checked.e.digest !== digest) throw new Error(X.noReleased);
		}
		if (feerate === undefined || !Number.isFinite(feerate) || feerate <= 0)
			throw new Error(X.noFeerate);
		const { e, base: trade } = checked;
		if (!this.deps.connected(id)) throw new Error(NOT_CONNECTED);
		if (!this.negotiated(id, e.peer)) throw new Error(NOT_NEGOTIATED);
		if (this.attempts.has(id)) throw new Error(T.held);
		const rate = Math.ceil(feerate);
		const size = Transaction.fromBuffer(signedOf(e)!);
		const least = this.replacementFeeFloor(id, e, size.virtualSize());
		const floor = Math.max(
			replacementFeerateFloor(trade.fees.feeratePerKw),
			Math.ceil((Number(least) * 1000) / size.weight())
		);
		if (rate > MAX_SPLICE_FEERATE_PERKW) throw new Error(X.tooHigh);
		if (rate < floor) throw new Error(X.below(floor));
		// The budget follows the rate, so the share it left over the fee does.
		const old = BigInt(trade.fees.budgets[trade.fees.fundingPayer]);
		const from = BigInt(trade.fees.feeratePerKw);
		const scaled = (old * BigInt(rate) + from - 1n) / from;
		const terms = replacementConversionTerms(
			trade,
			e.candidate,
			rate,
			scaled > least ? scaled : least
		);
		const a = this.open(id, e.peer, true);
		a.replaces = { digest: e.digest, txid: e.candidate };
		a.reference = trade.agreement.reference;
		try {
			await this.barrier(a);
			this.live(a);
			const parent = this.preconditions(id);
			a.direction = directionOf(parent);
			const sent = await this.announce(
				a,
				parent,
				this.context(a, parent),
				terms
			);
			return { ...sent, candidateTxid: e.candidate, feeratePerKw: rate };
		} catch (error) {
			if (!a.ended) this.end(a, message(error));
			throw new Error(a.endText);
		}
	}

	/**
	 * Whether the channel's released candidate can be replaced now, with
	 * nothing written: the first refusal, or the entry with its release and
	 * trade. `ours` is whether this side starts it, so whether this side or
	 * the peer must be the fee's payer.
	 */
	private replaceChecks(
		id: string,
		ours: boolean
	):
		| { refusal: string }
		| {
				e: IReleased;
				f: IFinalConversionFunding;
				base: IAssetConversionTerms;
		  } {
		if (!this.offered) return { refusal: X.notOffered };
		if (this.host!.assetConversionReplacementVersion !== 1)
			return { refusal: X.noMember };
		let e: IReleased | undefined;
		try {
			e = this.releasedFor(id);
		} catch (error) {
			return { refusal: X.unreadable + message(error) };
		}
		if (!e)
			return {
				refusal: this.latestReverted(id) ? X.reverted : X.noReleased
			};
		const f = e.funding;
		if (!f) return { refusal: e.unread ?? X.unreadable };
		let base: IAssetConversionTerms | undefined;
		let opener: boolean;
		try {
			base = releasedTerms(f);
			opener = !!this.runtime!.storage.loadFinalOpening(id)?.isInitiator;
		} catch (error) {
			return { refusal: X.unreadable + message(error) };
		}
		if (!base) return { refusal: X.noTerms };
		const payer = base.fees.fundingPayer;
		if (
			(payer === roleOf(opener)) !== ours ||
			BigInt(base.fees.budgets[payer]) <= 0n
		)
			return { refusal: ours ? X.notPayer : X.peerNotPayer };
		if (!signedOf(e)) return { refusal: X.notSigned };
		// Before the chain view's checks: our `local` and the peer's lock both
		// mean the candidate confirmed.
		if (
			e.peerLocking ||
			this.ownLock(id, e) ||
			this.deps.lock?.peerLockedOnDisk(id)
		)
			return { refusal: X.locked };
		const refusal = this.deps.revertRefusal?.(id);
		if (refusal) return { refusal: replaceRefusalText(refusal) };
		if (this.deps.closeObserved?.(id)) return { refusal: X.closeStarted };
		if (this.cancelledHere(id, e)) return { refusal: X.cancelled };
		if (this.verdictHeld(id, e)) return { refusal: X.conflicted };
		return { e, f, base };
	}

	/** What a replacement pays at least: the replaced fee, our child's with it, and 1 sat per vbyte of its own (BIP 125 rules 3 and 4). */
	private replacementFeeFloor(id: string, e: IReleased, vsize: number): bigint {
		const child = this.recordedBump(id, e.digest);
		return (
			candidateFeeOf(e.funding!) +
			(child ? BigInt(child.fee) : 0n) +
			BigInt(vsize)
		);
	}

	/**
	 * Why a live attempt that names a replaced candidate may not go on, or
	 * undefined: the candidate must still be replaceable and the terms its
	 * trade with a higher fee. An ordinary attempt names none.
	 */
	private replacementFailure(a: IAttempt): string | undefined {
		if (!a.replaces)
			return a.terms?.replaces === undefined ? undefined : T.invalid;
		const checked = this.replaceChecks(a.id, a.initiator);
		if ('refusal' in checked) return checked.refusal;
		if (
			checked.e.digest !== a.replaces.digest ||
			checked.e.candidate !== a.replaces.txid
		)
			return X.different;
		return a.terms
			? replacementTermsFailure(a.terms, checked.base, a.replaces.txid)
			: undefined;
	}

	/**
	 * A replacement's layout keeps the replaced candidate's (#2241): each of
	 * its inputs under the same owner, with inputs added by the payer only,
	 * and each output's owner, role, sats and units, except the payer's
	 * change without units, which the higher fee comes out of. An output's
	 * script may change, as an asset output's does with its split. The fee
	 * then covers the replaced package and its own relay.
	 */
	private replacementLayoutFailure(
		a: IAttempt,
		layout: IAssetConversionLayout
	): string | undefined {
		if (!a.replaces) return undefined;
		const checked = this.replaceChecks(a.id, a.initiator);
		if ('refusal' in checked) return checked.refusal;
		const { e, f } = checked;
		const mine = (serialId: bigint): boolean =>
			(serialId % 2n === 0n) === a.initiator;
		const old = new Map<string, boolean>([
			...releaseOutpoints(f, f.localInputs).map((o): [string, boolean] => [
				o,
				true
			]),
			...releaseOutpoints(f, f.peerInputs).map((o): [string, boolean] => [
				o,
				false
			])
		]);
		let added = 0;
		let total = a.snapshot!.parentValueSats;
		for (const i of layout.inputs) {
			if (i.isShared) continue;
			const o =
				Buffer.from(i.prevTxid).reverse().toString('hex') +
				':' +
				i.prevOutputIndex;
			total += BigInt(
				Transaction.fromBuffer(i.prevTx!).outs[i.prevOutputIndex].value
			);
			const owner = old.get(o);
			if (owner === undefined) {
				if (mine(i.serialId) !== a.initiator) return X.layout;
				added++;
			} else if (owner !== mine(i.serialId)) return X.layout;
			old.delete(o);
		}
		if (old.size) return X.layout;
		const named = (o: IFinalConversionLayoutOutput, free: boolean): string =>
			[o.owner ?? '', o.role, free ? '' : o.sats, ...o.units].join('/');
		// The payer's change without units: the one output whose sats move.
		const free = (o: IFinalConversionLayoutOutput): boolean =>
			o.role === 'change' &&
			!o.units.length &&
			(o.owner === 'local') === a.initiator;
		const outputs = this.layoutOutputs(a, layout);
		const kept = (list: IFinalConversionLayoutOutput[]): string =>
			list
				.filter((o): boolean => !free(o))
				.map((o): string => named(o, false))
				.sort()
				.join('|');
		if (kept(outputs) !== kept(f.layoutOutputs!)) return X.layout;
		const extra = outputs.length - f.layoutOutputs!.length;
		const vsize =
			Transaction.fromBuffer(signedOf(e)!).virtualSize() +
			added * REPLACEMENT_INPUT_VBYTES +
			Math.max(extra, 0) * REPLACEMENT_OUTPUT_VBYTES;
		const fee =
			total - outputs.reduce((sum, o): bigint => sum + BigInt(o.sats), 0n);
		const floor = this.replacementFeeFloor(a.id, e, vsize);
		return fee < floor ? X.fee(floor) : undefined;
	}

	/** The layout's outputs as a release records them, ordered as the candidate's, by serial. */
	private layoutOutputs(
		a: IAttempt,
		layout: IAssetConversionLayout
	): IFinalConversionLayoutOutput[] {
		return [...layout.outputs]
			.sort((x, y): number =>
				x.serialId < y.serialId ? -1 : x.serialId > y.serialId ? 1 : 0
			)
			.map((o): IFinalConversionLayoutOutput => {
				const units = new Map<string, bigint>();
				for (const m of layout.movements)
					if (m.outputSerial === o.serialId)
						units.set(m.assetId, (units.get(m.assetId) ?? 0n) + m.units);
				return {
					...(o.role !== 'funding' && {
						owner:
							(o.serialId % 2n === 0n) === a.initiator
								? ('local' as const)
								: ('peer' as const)
					}),
					role: o.role,
					sats: String(o.amountSats),
					units: [...units]
						.filter(([, n]): boolean => n > 0n)
						.map(([asset, n]): string => asset + ':' + n)
						.sort()
				};
			});
	}

	/**
	 * A peer message for a released channel that a replacement in negotiation
	 * takes instead: what its state owns, except a packet or a signature
	 * naming a candidate already released, and a late signature of one that
	 * ended.
	 */
	private replacementOwns(
		e: IReleased,
		peer: string,
		id: string,
		type: number,
		payload: Buffer
	): boolean {
		if (this.tombstoned(peer, id, type, payload)) return true;
		const a = this.attempts.get(id);
		if (!a?.replaces || a.ended || a.peer !== peer) return false;
		// An initiator that only announced owns no quiescence of the peer's.
		if (a.state === 'announced') return false;
		if (type === M.TX_SIGNATURES && this.namedBy(e, payload)) return false;
		return this.owns(a, type, payload);
	}

	/** The released candidate's open record is closed as replaced, so the replacement's own can open. */
	private closeReplaced(a: IAttempt): void {
		const records = this.records;
		const open = records?.openConversionAttempt(a.id);
		if (!records || !open) return;
		const e = this.released.get(a.id);
		if (
			e &&
			groupOf(e).some(
				(x): boolean => x.attempt?.toString('hex') === open.attempt
			)
		)
			records.closeReplacedConversionAttempt(a.id, open.sequence);
		// Else an earlier replacement's record, whose withdrawal failed.
		else if (!this.orphan(a.id, open.sequence)) throw new Error(OTHER_ATTEMPT);
	}

	// ---- Routing ----

	/**
	 * A peer message the channel's attempt owns in its state. An `STFU`
	 * that the initiator's announced state only observes is shown here and
	 * then left to today's routing.
	 */
	handle(peer: string, type: number, payload: Buffer): boolean {
		if (payload.length < 32) return false;
		const id = payload.subarray(0, 32).toString('hex');
		const a = this.attempts.get(id);
		// The one echo of our tx_abort for a candidate not funded here.
		if (type === M.TX_ABORT && !a && this.unknownSent.get(id)?.peer === peer) {
			this.unknownSent.delete(id);
			return true;
		}
		if (!a || a.peer !== peer || !this.owns(a, type, payload))
			return this.tombstoned(peer, id, type, payload);
		if (a.state === 'announced') {
			// Observed only.
			if (payload.length === 33 && payload[32] === 1) this.end(a, PEER_FIRST);
			return false;
		}
		// During a funding step a peer tx_abort or tx_signatures is held, in
		// arrival order, and judged at the hand-off (section 2).
		if (a.funding && (type === M.TX_ABORT || type === M.TX_SIGNATURES)) {
			a.waiting!.push({ type, payload: Buffer.from(payload) });
			return true;
		}
		if (type === M.TX_SIGNATURES && SIGNING.has(a.state)) {
			this.peerFunding(a, payload);
			return true;
		}
		if (type === M.TX_ABORT) {
			// Taken at once, not behind the attempt's queue, except once our
			// candidate commitment_signed left and the peer's arrived: then it
			// waits behind that commitment_signed's handler, so our retain
			// comes first (#2151 Step 4b, W2).
			if (
				(a.state === 'securing' || a.state === 'secured') &&
				a.ownCommitSent &&
				a.peerCommitSeen
			) {
				const raw = Buffer.from(payload);
				this.enqueue(a, () => this.peerAbort(a, raw));
			} else this.peerAbort(a, payload);
			return true;
		}
		if (type === M.COMMITMENT_SIGNED && SIGNING.has(a.state)) {
			a.peerCommitSeen = true;
			// A second copy is judged at once (V5): an identical one is
			// dropped, and one that differs is unexpected.
			if (a.peerCommit) {
				if (!a.peerCommit.equals(payload)) this.fail(a, UNEXPECTED);
				return true;
			}
		}
		if (
			a.state === 'accepted' &&
			type === M.STFU &&
			payload.length === 33 &&
			payload[32] === 1
		)
			// The acceptor owns all from here.
			a.state = 'quiesced';
		if (
			a.state === 'quiescing' &&
			type === M.STFU &&
			payload.length === 33 &&
			payload[32] === 0
		)
			// The observer covers the initiator from here.
			a.peerStfu = true;
		const raw = Buffer.from(payload);
		this.enqueue(a, () => this.receive(a, type, raw));
		return true;
	}

	/**
	 * A peer's update in the quiet window: the attempt sends `tx_abort` and
	 * goes aborting, and the update is then delivered as today. Called for
	 * every peer message before any other routing.
	 */
	observe(peer: string, type: number, payload: Buffer): boolean {
		// The peer's TLV 5 naming a released candidate is its lock, taken in
		// the routing turn as its splice_locked is (#2151 Step 5a, section 7
		// and v2.1 item 1); the reestablish goes on.
		if (type === M.CHANNEL_REESTABLISH) {
			this.reestablishLock(peer, payload);
			return false;
		}
		// A held channel's peer (#2151 Step 5b, v1.1 item 7 and v1.2 item 5):
		// refused ahead of the released path.
		if (
			type === M.COMMITMENT_SIGNED ||
			RELEASED_REFUSED.has(type) ||
			isFinalCommitmentUpdate(type)
		) {
			const held = this.heldOf(peer, payload);
			if (held) return this.refuseHeld(peer, held, type, payload);
		}
		// A released channel's peer (#2151 Step 4c1, 8.2 and 10.2): consumed.
		if (
			type === M.TX_SIGNATURES ||
			type === M.TX_ABORT ||
			type === M.COMMITMENT_SIGNED ||
			RELEASED_REFUSED.has(type) ||
			RELEASED_DROPPED.has(type) ||
			isFinalCommitmentUpdate(type)
		) {
			const e = this.releasedOf(peer, payload);
			const id = payload.subarray(0, 32).toString('hex');
			if (e && !this.replacementOwns(e, peer, id, type, payload))
				return this.releasedMessage(id, e, type, payload);
			if (e) return false;
		}
		if (
			!isFinalCommitmentUpdate(type) &&
			type !== M.COMMITMENT_SIGNED &&
			type !== M.REVOKE_AND_ACK &&
			type !== M.START_BATCH
		)
			return false;
		// The candidate's commitment_signed is not a peer update (#2151 Step
		// 4b), and nor is a late one naming a tombstoned candidate.
		if (type === M.COMMITMENT_SIGNED && payload.length >= 32) {
			const id = payload.subarray(0, 32).toString('hex');
			const a = this.attempts.get(id);
			if (
				(a && a.peer === peer && this.namesCandidate(a, payload)) ||
				this.tombstoned(peer, id, type, payload)
			)
				return false;
		}
		this.observeChannel(peer, payload);
		return false;
	}

	/** A commitment_signed's decoded funding_txid (internal order), decoded once; null when it has none or does not decode. */
	private fundingTxidOf(payload: Buffer): Buffer | null {
		const known = this.fundingTxids.get(payload);
		if (known !== undefined) return known;
		let txid: Buffer | null = null;
		try {
			txid = decodeCommitmentSignedMessage(payload).fundingTxid ?? null;
		} catch {
			txid = null;
		}
		this.fundingTxids.set(payload, txid);
		return txid;
	}

	/** A commitment_signed of a signing or aborting attempt naming its candidate. */
	private namesCandidate(a: IAttempt, payload: Buffer): boolean {
		if (!a.candidateHash || !(SIGNING.has(a.state) || a.state === 'aborting'))
			return false;
		return !!this.fundingTxidOf(payload)?.equals(a.candidateHash);
	}

	/** A late commitment_signed naming the channel's tombstoned candidate: dropped. */
	private tombstoned(
		peer: string,
		id: string,
		type: number,
		payload: Buffer
	): boolean {
		if (type !== M.COMMITMENT_SIGNED) return false;
		const t = this.tombstones.get(id);
		return (
			!!t &&
			t.peer === peer &&
			!!this.fundingTxidOf(payload)?.equals(t.candidate)
		);
	}

	/** An `ASSET_UPDATE` frame, which begins with its channel id: refused for a released channel (10.2), then true. */
	observeAssetUpdate(peer: string, raw: Buffer): boolean {
		// A held channel's frame first (#2151 Step 5b, v1.1 item 7).
		const held = this.heldOf(peer, raw);
		if (held) return this.refuseHeld(peer, held, 0, raw);
		const e = this.releasedOf(peer, raw);
		if (e) {
			const id = raw.subarray(0, 32).toString('hex');
			// Parked once the peer locked (#2151 Step 5a, 4.6).
			if (e.peerLocking)
				this.park(id, e, 0, raw, BeignetCustomSubtype.ASSET_UPDATE);
			else this.refuseReleased(id, e);
			return true;
		}
		this.observeChannel(peer, raw);
		return false;
	}

	private observeChannel(peer: string, payload: Buffer): void {
		if (payload.length < 32) return;
		const a = this.attempts.get(payload.subarray(0, 32).toString('hex'));
		if (
			!a ||
			a.peer !== peer ||
			!(
				(a.state === 'quiescing' && a.peerStfu) ||
				a.state === 'init-sent' ||
				a.state === 'laid-out' ||
				SIGNING.has(a.state) ||
				(a.state === 'quiesced' && a.ownStfu)
			)
		)
			return;
		this.abort(a, PEER_UPDATED);
	}

	/**
	 * Whether a subtype 98 frame names a live attempt of the peer's that
	 * owns envelope frames: a layout or layout_ack the initiator's in
	 * `init-sent` or either side's in `laid-out`, and a signing frame (phases
	 * 1, 2, 3, 5 and 6) either side's in a signing state (#2151 Step 4b).
	 * Side-effect free.
	 */
	ownsFrame(peer: string, raw: Buffer): boolean {
		return !!this.frameOwner(peer, raw);
	}

	private frameOwner(peer: string, raw: Buffer): IAttempt | undefined {
		if (!Buffer.isBuffer(raw) || raw.length < 34) return undefined;
		const attempt = raw.subarray(2, 34);
		const signing = raw[1] !== 0 && raw[1] !== 4;
		for (const a of this.attempts.values())
			if (
				a.peer === peer &&
				!a.ended &&
				!!a.attempt?.equals(attempt) &&
				(signing
					? SIGNING.has(a.state)
					: a.state === 'laid-out' ||
					  SIGNING.has(a.state) ||
					  (a.initiator && a.state === 'init-sent'))
			)
				return a;
		return undefined;
	}

	/**
	 * Whether a consent of subtype 99 names, at its bytes 1 to 33, a live
	 * attempt of the peer's in `laid-out` or a signing state (#2151 Step 4b).
	 * Side-effect free.
	 */
	ownsConsent(peer: string, raw: Buffer): boolean {
		return !!this.consentOwner(peer, raw);
	}

	private consentOwner(peer: string, raw: Buffer): IAttempt | undefined {
		if (!Buffer.isBuffer(raw) || raw.length < 33) return undefined;
		const attempt = raw.subarray(1, 33);
		for (const a of this.attempts.values())
			if (
				a.peer === peer &&
				!a.ended &&
				!!a.attempt?.equals(attempt) &&
				(a.state === 'laid-out' || SIGNING.has(a.state))
			)
				return a;
		return undefined;
	}

	/** A consent the attempt owns, in its queue: premature before the agreement. */
	consent(peer: string, raw: Buffer): void {
		const a = this.consentOwner(peer, raw);
		if (!a) return;
		const copy = Buffer.from(raw);
		this.enqueue(a, async () => {
			if (a.state === 'laid-out') {
				this.fail(a, PREMATURE_SIGNING);
				return;
			}
			if (!SIGNING.has(a.state)) return;
			let fresh: boolean;
			try {
				fresh = a.exchange!.receiveConsent(copy);
			} catch (error) {
				this.fail(a, message(error));
				return;
			}
			if (fresh) await this.advance(a);
		});
	}

	/**
	 * A conversion envelope frame of subtype 98: terms and replies (phase
	 * byte 7 or 8), or a layout or layout_ack (0 or 4) the attempt owns.
	 */
	custom(peer: string, raw: Buffer): void {
		const owner = raw[1] <= 6 ? this.frameOwner(peer, raw) : undefined;
		if (owner && raw[1] !== 0 && raw[1] !== 4) {
			// A signing frame is judged when it arrives (#2151 Step 4b), not
			// behind a host call the queue awaits; its step runs in the queue.
			let fresh: boolean;
			try {
				fresh = owner.exchange!.receiveFrame(Buffer.from(raw));
			} catch (error) {
				this.fail(owner, message(error));
				return;
			}
			if (fresh) this.enqueue(owner, () => this.advance(owner));
			return;
		}
		if (owner) {
			const frame = Buffer.from(raw);
			this.enqueue(owner, () => this.receiveFrame(owner, frame));
			return;
		}
		let f: IAssetOpenFrame;
		try {
			f = decodeAssetOpenFrame(raw);
		} catch {
			return;
		}
		if (f.phase === 'conversion_reply') {
			this.receiveReply(peer, f);
			return;
		}
		if (f.phase !== 'conversion_terms') return;
		if (!this.offered) {
			// Once per attempt, on the frame at offset 0.
			const attempt = f.attempt.toString('hex');
			if (f.offset !== 0 || this.answered.get(peer) === attempt) return;
			this.answered.set(peer, attempt);
			this.sendReply(peer, f.attempt, f.digest, NOT_OFFERED);
			return;
		}
		this.assemble(peer, f);
	}

	// ---- Lifecycle ----

	/** Every attempt of the peer ends; nothing is sent. */
	disconnected(peer: string): void {
		this.deps.conflict?.disconnected(peer);
		this.answered.delete(peer);
		this.dropAssembly(peer);
		for (const a of [...this.attempts.values()])
			if (a.peer === peer) this.end(a, DISCONNECTED);
		// A reply from the old connection can no longer arrive.
		for (const [key, w] of [...this.withdrawn])
			if (w.peer === peer) this.forgetWithdrawn(key);
		for (const [id, t] of [...this.tombstones])
			if (t.peer === peer) this.tombstones.delete(id);
		// A released entry's per-connection state starts again (10.2, 11.2);
		// its parked messages go, since the peer retransmits (4.6).
		for (const e of this.released.values())
			if (e.peer === peer)
				for (const x of groupOf(e)) {
					x.refused =
						x.echoed =
						x.replayed =
						x.rebroadcast =
						x.takerReported =
							false;
					x.parked = undefined;
					x.reestablished = undefined;
				}
		for (const [id, u] of [...this.unknownSent])
			if (u.peer === peer) this.unknownSent.delete(id);
		for (const [id, u] of [...this.unreadReported])
			if (u.peer === peer) this.unreadReported.delete(id);
		for (const [id, r] of [...this.reconnects])
			if (r.peer === peer) this.reconnects.delete(id);
	}

	/**
	 * A new connection to `peer` (#2151 Step 5b, v1.1 item 7): the hold warns
	 * once on it. Messages that arrive after the hold's disconnect still
	 * belong to the old connection, so a disconnect alone does not reset it.
	 */
	reconnected(peer: string): void {
		for (const r of this.heldRefusals.values())
			if (r.peer === peer) r.warned = false;
	}

	/** Every attempt ends; nothing is sent. A released entry stays, its timer stopped. */
	destroy(): void {
		for (const active of this.released.values())
			for (const e of groupOf(active)) {
				if (e.timer) clearTimeout(e.timer);
				e.timer = undefined;
			}
		for (const peer of [...this.assembling.keys()]) this.dropAssembly(peer);
		this.answered.clear();
		for (const a of [...this.attempts.values()]) this.end(a, DISCONNECTED);
		for (const key of [...this.withdrawn.keys()]) this.forgetWithdrawn(key);
		this.tombstones.clear();
	}

	/** A local close or a requested exit ends the channel's attempt by the failure rule. */
	closed(id: string): void {
		const a = this.attempts.get(id);
		if (a) this.fail(a, CLOSED);
	}

	// ---- The acceptor ----

	private assemble(peer: string, f: IAssetOpenFrame): void {
		let assembly = this.assembling.get(peer);
		if (assembly && !assembly.attempt.equals(f.attempt)) {
			// One object per peer: the first is kept.
			if (f.offset === 0)
				this.sendReply(
					peer,
					f.attempt,
					f.digest,
					'Asset conversion terms are already arriving'
				);
			return;
		}
		if (!assembly) {
			if (f.offset !== 0) return;
			assembly = {
				attempt: Buffer.from(f.attempt),
				receiver: new AssetOpenObjectReceiver(
					f.attempt,
					'conversion_terms',
					TERMS_LIMIT
				),
				timer: this.timer(this.deadlineMs, () => this.dropAssembly(peer))
			};
			this.assembling.set(peer, assembly);
		}
		let bytes: Buffer | undefined;
		try {
			bytes = assembly.receiver.receive(f);
		} catch {
			this.dropAssembly(peer);
			this.sendReply(peer, f.attempt, f.digest, T.invalid);
			return;
		}
		if (!bytes) return;
		this.dropAssembly(peer);
		this.receiveTerms(peer, Buffer.from(f.attempt), bytes);
	}

	private dropAssembly(peer: string): void {
		const assembly = this.assembling.get(peer);
		if (!assembly) return;
		clearTimeout(assembly.timer);
		this.assembling.delete(peer);
	}

	/** The initiator's nonce for one start: 32 bytes from the crypto provider. */
	private drawNonce(): Buffer {
		return randomBytes(NONCE_BYTES);
	}

	private receiveTerms(peer: string, attempt: Buffer, object: Buffer): void {
		// The object is the initiator's nonce, then the terms bytes. One with
		// no terms names no channel, so it is dropped silently, as unparsable
		// terms are.
		if (object.length <= NONCE_BYTES) return;
		const nonce = Buffer.from(object.subarray(0, NONCE_BYTES));
		const bytes = object.subarray(NONCE_BYTES);
		const storage = this.runtime!.storage;
		const digest = assetConversionBytesDigest(bytes);
		let parsed: unknown;
		try {
			parsed = JSON.parse(bytes.toString('utf8'));
		} catch {
			return;
		}
		const id = (parsed as { channelId?: unknown } | null)?.channelId;
		// Terms naming a channel that is not the sender's are dropped silently.
		if (
			typeof id !== 'string' ||
			!/^[0-9a-f]{64}$/.test(id) ||
			storage.loadFinalOpeningSession(id)?.peer !== peer
		)
			return;
		const existing = this.attempts.get(id);
		if (existing) {
			if (
				existing.initiator &&
				(existing.state === 'starting' || existing.state === 'announced')
			) {
				// Crossing terms: the opening's opener's attempt continues.
				if (storage.loadFinalOpening(id)?.isInitiator) {
					this.sendReply(peer, attempt, digest, OTHER_ATTEMPT);
					return;
				}
				// Withdraw its own announced terms, so an opener that has no
				// attempt by the time they arrive does not take them up. The
				// ids are per side, so this names no attempt of the opener's.
				if (existing.state === 'announced')
					this.sendReply(peer, existing.attempt!, existing.digest!, WITHDRAWN);
				this.end(existing, PEER_GOES_FIRST);
			} else {
				const same =
					!!existing.attempt?.equals(attempt) &&
					!!existing.digest?.equals(digest);
				if (
					existing.state === 'aborting' ||
					existing.state === 'draining' ||
					(same &&
						(existing.state === 'assessing' || existing.state === 'accepted'))
				)
					return;
				this.sendReply(peer, attempt, digest, OTHER_ATTEMPT);
				return;
			}
		}
		let terms: IAssetConversionTerms;
		try {
			terms = canonicalAssetConversionTerms(parsed as IAssetConversionTerms);
			if (!Buffer.from(JSON.stringify(terms), 'utf8').equals(bytes))
				throw new Error(T.invalid);
		} catch {
			this.sendReply(peer, attempt, digest, T.invalid);
			return;
		}
		const a = this.open(id, peer, false);
		a.attempt = attempt;
		a.nonce = nonce;
		a.digest = digest;
		a.terms = terms;
		a.bytes = Buffer.from(bytes);
		this.enqueue(a, () => this.assess(a));
	}

	private async assess(a: IAttempt): Promise<void> {
		const host = this.host!;
		try {
			if (!this.deps.connected(a.id)) throw new Error(NOT_CONNECTED);
			if (!this.negotiated(a.id, a.peer)) throw new Error(NOT_NEGOTIATED);
			if (a.terms!.replaces !== undefined) {
				const checked = this.replaceChecks(a.id, false);
				if ('refusal' in checked) throw new Error(checked.refusal);
				a.replaces = {
					digest: checked.e.digest,
					txid: checked.e.candidate
				};
			} else if (this.recordOpen(a.id)) throw new Error(OTHER_ATTEMPT);
			await this.barrier(a);
			this.live(a);
			let parent = this.preconditions(a.id);
			a.direction = directionOf(parent);
			this.recheck(a, parent);
			// The peer initiates, so its role names the id.
			if (
				!attemptId(
					a.id,
					parent.txid,
					parent.outputIndex,
					a.digest!,
					!parent.opener,
					a.nonce!
				).equals(a.attempt!)
			)
				throw new Error(T.invalid);
			// An id the channel's scope names is refused before the host hears
			// of it again.
			if (this.attemptRecorded(a)) throw new Error(REPEATED);
			// The peer's terms wait, as a start does, while the host has not
			// answered the abandon of an earlier attempt with this id: one
			// this side never recorded, ended before its layout_ack, whose
			// nonce the peer reuses (a second line).
			if (this.pendingTells.has(withdrawnKey(a.id, a.attempt!)))
				throw new Error(TOO_SOON);
			const floor = await this.floorFailure(a.terms!);
			this.live(a);
			if (floor) throw new Error(floor);
			a.ctx = { ...this.context(a, parent), attempt: Buffer.from(a.attempt!) };
			a.verified = true;
			const ctx = this.termsCtx(a, parent);
			const verdict = await this.hostCall(() =>
				host.verifyConversionTerms(
					ctx,
					JSON.parse(JSON.stringify(a.terms)) as IAssetConversionTerms,
					Buffer.from(a.digest!)
				)
			);
			this.live(a);
			if (!verdict.ok || verdict.value !== true) throw new Error(DECLINED);
			await this.barrier(a);
			this.live(a);
			parent = this.preconditions(a.id);
			this.recheck(a, parent);
		} catch (error) {
			if (a.ended) return;
			const text = message(error);
			this.sendReply(a.peer, a.attempt!, a.digest!, text);
			this.end(a, text);
			return;
		}
		a.state = 'accepted';
		a.held = true;
		this.armDeadline(a);
		this.sendReply(a.peer, a.attempt!, a.digest!);
	}

	/**
	 * Whether any row of the channel's conversion-attempt scope names the
	 * peer's attempt id (#2151, the attempt-id nonce). Fails closed: with no
	 * readers, or when the read throws, it throws RECORDS_UNREAD, and a read's
	 * error is reported once per channel per connection.
	 */
	private attemptRecorded(a: IAttempt): boolean {
		const records = this.records;
		if (!records) throw new Error(RECORDS_UNREAD);
		try {
			return records.conversionAttemptRecorded(
				a.id,
				a.attempt!.toString('hex')
			);
		} catch (error) {
			if (!this.unreadReported.has(a.id)) {
				this.unreadReported.set(a.id, { peer: a.peer });
				this.deps.report(a.id, message(error));
			}
			throw new Error(RECORDS_UNREAD);
		}
	}

	// ---- Events ----

	private receiveReply(peer: string, f: IAssetOpenFrame): void {
		const a = [...this.attempts.values()].find(
			(x) => x.peer === peer && !!x.attempt?.equals(f.attempt)
		);
		const accept = f.bytes.length === 1 && f.bytes[0] === 0;
		const decline = f.bytes[0] === 1;
		if (!a) {
			// A decline is the peer's last reply for an attempt, so a withdrawn
			// one has nothing more on the wire once its decline arrived.
			if (decline)
				for (const [key, w] of [...this.withdrawn])
					if (w.peer === peer && w.attempt.equals(f.attempt))
						this.forgetWithdrawn(key);
			return;
		}
		if (!accept && !decline) return;
		if (!a.initiator) {
			// The initiator withdrew. The acceptor ends at once, not behind its
			// queue, so terms that follow in the same burst find no live attempt.
			if (decline && (a.state === 'assessing' || a.state === 'accepted'))
				this.end(a, WITHDRAWN);
			return;
		}
		// A decline is the peer's last reply for the attempt, even when an
		// end runs before the queued handler does.
		if (decline && a.state === 'announced') a.replied = true;
		const reason = decline ? declineReason(f.bytes.subarray(1)) : '';
		this.enqueue(a, async () => {
			if (a.state !== 'announced') return;
			if (decline) {
				a.replied = true;
				this.end(a, reason);
				return;
			}
			// An accept must carry D.
			if (!f.digest.equals(a.digest!)) return;
			a.replied = true;
			if (a.reply) clearTimeout(a.reply);
			a.reply = undefined;
			await this.barrier(a);
			if (a.ended || a.state !== 'announced') return;
			try {
				this.recheck(a, this.preconditions(a.id));
			} catch (error) {
				this.fail(a, message(error));
				return;
			}
			this.send(a, M.STFU, encodeStfuMessage(this.stfu(a, true)));
			a.state = 'quiescing';
		});
	}

	private async receive(
		a: IAttempt,
		type: number,
		payload: Buffer
	): Promise<void> {
		if (a.ended || a.state === 'aborting') return;
		if (a.state === 'draining') {
			// One answer: a side that has sent its tx_abort sends no other.
			if (type === M.STFU && payload[32] === 1 && !a.abortSent)
				this.sendAbort(a, WITHDRAWN);
			return;
		}
		const stfu =
			type === M.STFU && payload.length === 33 && payload[32] <= 1
				? payload[32]
				: undefined;
		switch (a.state) {
			case 'accepted':
				// stfu(0) from the initiator, before the acceptor's own.
				this.fail(a, UNEXPECTED);
				return;
			case 'quiescing':
				if (stfu === 0) await this.quiesced(a);
				else this.abort(a, UNEXPECTED);
				return;
			case 'init-sent':
				if (type === M.SPLICE_ACK) await this.acknowledged(a, payload);
				else this.abort(a, UNEXPECTED);
				return;
			case 'quiesced':
				if (!a.ownStfu && stfu === 1) await this.answerStfu(a);
				else if (a.ownStfu && type === M.SPLICE)
					await this.proposed(a, payload);
				else this.abort(a, UNEXPECTED);
				return;
			case 'laid-out':
				this.abort(a, UNEXPECTED);
				return;
			case 'agreed':
			case 'constructing':
			case 'securing':
			case 'secured':
				await this.signingMessage(a, type, payload);
				return;
		}
	}

	/**
	 * A Lightning message a signing attempt owns (#2151 Step 4b): a
	 * construction turn while constructing, and the peer's candidate
	 * commitment_signed while securing, after both exit shares; an identical
	 * copy of it is dropped. Anything else is unexpected.
	 */
	private async signingMessage(
		a: IAttempt,
		type: number,
		payload: Buffer
	): Promise<void> {
		if (type === M.COMMITMENT_SIGNED) {
			if (a.peerCommit) {
				if (!a.peerCommit.equals(payload)) this.fail(a, UNEXPECTED);
				return;
			}
			if (a.state !== 'securing' || !a.exchange?.both('exit')) {
				this.fail(a, UNEXPECTED);
				return;
			}
			a.peerCommit = Buffer.from(payload);
			await this.advance(a);
			return;
		}
		if (a.state === 'constructing' && TURNS.has(type)) {
			try {
				a.round!.construction().receive(type, payload);
			} catch (error) {
				this.fail(a, message(error));
				return;
			}
			await this.advance(a);
			return;
		}
		this.fail(a, UNEXPECTED);
	}

	/**
	 * The peer's tx_abort, at once: in `aborting` or `draining` it ends the
	 * attempt with the side's own text, and a `draining` side that has sent
	 * no tx_abort answers it first; otherwise it is echoed with its data and
	 * the attempt ends with its canonical text (#2151 Step 4b). The attempt
	 * ends even when a send
	 * throws, and a failed withdrawal is reported after the end (amendment
	 * B4).
	 */
	private peerAbort(a: IAttempt, payload: Buffer): void {
		if (a.state === 'aborting' || a.state === 'draining') {
			try {
				if (a.state === 'draining' && !a.abortSent)
					this.sendAbort(a, WITHDRAWN);
			} finally {
				this.end(a, a.sent!);
			}
			return;
		}
		let data: Buffer;
		try {
			data = decodeTxAbortMessage(payload).data;
		} catch {
			data = payload.subarray(32);
		}
		// The withdrawal before the echo, its reason escaped from the raw bytes.
		const failure = this.withdraw(a, data);
		try {
			this.send(
				a,
				M.TX_ABORT,
				encodeTxAbortMessage({ channelId: this.channelId(a), data })
			);
		} finally {
			try {
				// The end repeats the canonical reason (#2151 Step 4b, B6).
				this.end(a, canonicalConversionReason(data));
			} finally {
				if (failure) this.deps.report(a.id, failure);
			}
		}
	}

	/** I on the peer's stfu(0): checks, the proposal, key, splice_init. */
	private async quiesced(a: IAttempt): Promise<void> {
		await this.barrier(a);
		if (a.ended || a.state !== 'quiescing') return;
		try {
			this.recheck(a, this.preconditions(a.id));
		} catch (error) {
			this.fail(a, message(error));
			return;
		}
		const parent = await this.propose(a, 'quiescing');
		if (!parent || !this.still(a, 'quiescing')) return;
		const key = this.fundingKey(a);
		if (!key) return;
		const t = a.terms!;
		const init = encodeSpliceMessage({
			channelId: this.channelId(a),
			relativeSatoshis: BigInt(t.contributions[roleOf(parent.opener)]),
			fundingFeeratePerkw: t.fees.feeratePerKw,
			locktime: this.deps.height(),
			fundingPubkey: key,
			lockDepth: t.lockDepth,
			conversion: this.conversion(a)
		});
		a.init = init;
		this.send(a, M.SPLICE, init);
		a.state = 'init-sent';
	}

	/** A on the initiator's stfu(1): checks, then its own stfu(0). */
	private async answerStfu(a: IAttempt): Promise<void> {
		await this.barrier(a);
		if (a.ended || a.state !== 'quiesced' || a.ownStfu) return;
		try {
			this.recheck(a, this.preconditions(a.id));
		} catch (error) {
			this.fail(a, message(error));
			return;
		}
		this.send(a, M.STFU, encodeStfuMessage(this.stfu(a, false)));
		a.ownStfu = true;
	}

	/** A on the initiator's splice_init: match, checks, the proposal, key, splice_ack and layout. */
	private async proposed(a: IAttempt, payload: Buffer): Promise<void> {
		const t = a.terms!;
		const opener = !!this.runtime!.storage.loadFinalOpening(a.id)?.isInitiator;
		let problem: string | undefined;
		try {
			const msg = decodeSpliceMessage(payload);
			problem = this.conversionProblem(a, msg.conversion, INIT_MISMATCH);
			if (
				!problem &&
				(!encodeSpliceMessage(msg).equals(payload) ||
					!isValidPublicKey(msg.fundingPubkey) ||
					msg.locktime > this.deps.height() + 1 ||
					msg.relativeSatoshis !== BigInt(t.contributions[roleOf(!opener)]) ||
					msg.fundingFeeratePerkw !== t.fees.feeratePerKw ||
					msg.lockDepth !== t.lockDepth ||
					msg.requireConfirmedInputs)
			)
				problem = INIT_MISMATCH;
		} catch {
			problem = INIT_MISMATCH;
		}
		if (problem) {
			this.abort(a, problem);
			return;
		}
		await this.barrier(a);
		if (a.ended || a.state !== 'quiesced') return;
		try {
			this.recheck(a, this.preconditions(a.id));
		} catch (error) {
			this.fail(a, message(error));
			return;
		}
		const parent = await this.propose(a, 'quiesced');
		if (!parent || !this.still(a, 'quiesced')) return;
		const key = this.fundingKey(a);
		if (!key) return;
		const ack = encodeSpliceAckMessage({
			channelId: this.channelId(a),
			relativeSatoshis: BigInt(t.contributions[roleOf(parent.opener)]),
			fundingPubkey: key,
			lockDepth: t.lockDepth,
			conversion: this.conversion(a)
		});
		a.init = Buffer.from(payload);
		a.ack = ack;
		this.send(a, M.SPLICE_ACK, ack);
		this.sendLayout(a);
		a.state = 'laid-out';
	}

	/** I on the acceptor's splice_ack: its layout, or the ack's refusal. */
	private async acknowledged(a: IAttempt, payload: Buffer): Promise<void> {
		const t = a.terms!;
		const opener = !!this.runtime!.storage.loadFinalOpening(a.id)?.isInitiator;
		let problem: string | undefined;
		try {
			const msg = decodeSpliceAckMessage(payload);
			problem = this.conversionProblem(a, msg.conversion, ACK_MISMATCH);
			if (
				!problem &&
				(!encodeSpliceAckMessage(msg).equals(payload) ||
					!isValidPublicKey(msg.fundingPubkey) ||
					msg.relativeSatoshis !== BigInt(t.contributions[roleOf(!opener)]) ||
					msg.lockDepth !== t.lockDepth ||
					msg.requireConfirmedInputs)
			)
				problem = ACK_MISMATCH;
		} catch {
			problem = ACK_MISMATCH;
		}
		if (problem) {
			this.abort(a, problem);
			return;
		}
		a.ack = Buffer.from(payload);
		this.sendLayout(a);
		a.state = 'laid-out';
		// A layout of the acceptor's that arrived in init-sent is used now.
		if (a.peerProposal) await this.layoutSteps(a);
	}

	// ---- The proposal and the layout (#2151 step 3b) ----

	/**
	 * Check 9: the terms' funding feerate against the floor, the local
	 * estimate less the host's live margin. Its text, or undefined.
	 */
	private async floorFailure(
		terms: IAssetConversionTerms
	): Promise<string | undefined> {
		const margin = this.host?.conversionFeerateMarginPerKw;
		if (!validMargin(margin)) return MARGIN;
		const estimate = this.deps.feerateEstimate;
		const answer = estimate
			? await this.hostCall(estimate)
			: { ok: false as const };
		const value = answer.ok ? answer.value : undefined;
		if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)
			return NO_ESTIMATE;
		if (terms.fees.feeratePerKw < Math.max(MIN_FEERATE_PER_KW, value - margin))
			return BELOW_FLOOR;
		return undefined;
	}

	/**
	 * A proposal point: the floor, the host's proposal, then the barrier and
	 * the re-check, whose parent is the snapshot. Undefined once the attempt
	 * failed, ended or left `state`; nothing is sent then.
	 */
	private async propose(
		a: IAttempt,
		state: 'quiescing' | 'quiesced'
	): Promise<IAssetConversionParent | undefined> {
		const host = this.host!;
		const floor = await this.floorFailure(a.terms!);
		if (!this.still(a, state)) return undefined;
		if (floor) {
			this.fail(a, floor);
			return undefined;
		}
		const ctx = this.ctxCopy(a);
		const terms = termsCopy(a.terms!);
		const proposal = await this.hostCall(() =>
			host.proposeConversion(ctx, terms)
		);
		if (!this.still(a, state)) return undefined;
		if (
			!proposal.ok ||
			!Buffer.isBuffer(proposal.value) ||
			proposal.value.length < 1 ||
			proposal.value.length > ASSET_OPEN_OBJECT_LIMIT
		) {
			this.fail(a, PROPOSE);
			return undefined;
		}
		a.proposal = Buffer.from(proposal.value);
		await this.barrier(a);
		if (!this.still(a, state)) return undefined;
		try {
			const parent = this.preconditions(a.id);
			this.recheck(a, parent);
			a.snapshot = parent;
			// The quote giver signs first (#2151 Step 4c1, section 2).
			a.giver = a.terms!.giver === roleOf(parent.opener);
			return parent;
		} catch (error) {
			this.fail(a, message(error));
			return undefined;
		}
	}

	/** A layout or layout_ack frame the attempt owns, in its queue. */
	private async receiveFrame(a: IAttempt, raw: Buffer): Promise<void> {
		// After the agreement a layout_ack is still compared (a different one
		// is a disagreement) and a layout replay is still taken by its
		// receiver, as in laid-out.
		if (SIGNING.has(a.state)) {
			try {
				const f = decodeAssetOpenFrame(raw);
				if (f.phase === 'layout_ack') await this.peerLayoutAck(a, f.digest);
				else a.receiver?.receive(f);
			} catch {
				this.fail(a, FRAME);
			}
			return;
		}
		if (a.state !== 'init-sent' && a.state !== 'laid-out') return;
		let bytes: Buffer | undefined;
		try {
			const f = decodeAssetOpenFrame(raw);
			if (f.phase === 'layout_ack') {
				await this.peerLayoutAck(a, f.digest);
				return;
			}
			a.receiver ??= new AssetOpenObjectReceiver(
				a.attempt!,
				'layout',
				ASSET_OPEN_OBJECT_LIMIT
			);
			bytes = a.receiver.receive(f);
		} catch {
			this.fail(a, FRAME);
			return;
		}
		if (!bytes) return;
		a.peerProposal = bytes;
		if (a.state === 'laid-out') await this.layoutSteps(a);
	}

	private async peerLayoutAck(a: IAttempt, digest: Buffer): Promise<void> {
		if (!a.layoutSent) {
			this.fail(a, PREMATURE);
			return;
		}
		if (a.peerAck) {
			if (!a.peerAck.equals(digest)) this.fail(a, DISAGREE);
			return;
		}
		a.peerAck = Buffer.from(digest);
		await this.compare(a);
	}

	/**
	 * Once both agreement digests are present: the disagreement, or the
	 * agreement, which starts signing (#2151 Step 4b) under a deadline armed
	 * again here.
	 */
	private async compare(a: IAttempt): Promise<void> {
		if (!a.agreement || !a.peerAck || a.state !== 'laid-out') return;
		if (!a.agreement.equals(a.peerAck)) {
			this.fail(a, DISAGREE);
			return;
		}
		a.state = 'agreed';
		a.signing = true;
		if (a.deadline) clearTimeout(a.deadline);
		this.armDeadline(a);
		a.exchange = new ConversionSigningExchange(
			a.attempt!,
			a.agreement,
			a.initiator,
			(subtype, payload) =>
				this.send(
					a,
					BEIGNET_CUSTOM_MESSAGE_TYPE,
					encodeCustomMessage(subtype, payload)
				)
		);
		await this.advance(a);
	}

	// ---- Signing (#2151 Step 4b) ----

	/** Run the signing steps as far as the material held allows; a failed step fails the attempt with its text. */
	private async advance(a: IAttempt): Promise<void> {
		try {
			await this.signingSteps(a);
		} catch (error) {
			if (error === STALE || a.ended) return;
			this.fail(a, message(error));
		}
	}

	/**
	 * A host call under its bound, then the await rule (section 6.3): the
	 * attempt is still in `state`, and the parent is unchanged; then the
	 * answer, or the member's text.
	 */
	private async ask<V>(
		a: IAttempt,
		state: State,
		call: () => V | Promise<V>,
		text: string
	): Promise<V> {
		const answer = await this.hostCall(call);
		if (!this.still(a, state)) throw STALE;
		this.parentUnchanged(a);
		if (!answer.ok) throw new Error(text);
		return answer.value;
	}

	/**
	 * Section 1's steps, ours first: consent, authorization and the frozen
	 * funding's final_ack; the construction and its checkpoint; the exit
	 * share, the verify and our commitment_signed; the peer's
	 * commitment_signed, the host's retain and our own; then, at the
	 * initiator, the fence.
	 */
	private async signingSteps(a: IAttempt): Promise<void> {
		const ex = a.exchange!;
		if (a.state === 'agreed') {
			const plan = a.plan!;
			if (!ex.ours('consent')) {
				const consent = await this.ask(
					a,
					'agreed',
					() => plan.consent(),
					CONSENT
				);
				if (!bytesIn(consent, 64, 64)) throw new Error(CONSENT);
				ex.publish('consent', consent);
			}
			const consents = ex.both('consent');
			if (!consents) return;
			if (!ex.ours('authorization')) {
				const auth = await this.ask(
					a,
					'agreed',
					() => plan.authorize(pairCopy(consents)),
					AUTHORIZE
				);
				if (!bytesIn(auth, 1, ASSET_OPEN_OBJECT_LIMIT))
					throw new Error(AUTHORIZE);
				ex.publish('authorization', auth);
			}
			const auths = ex.both('authorization');
			if (!auths) return;
			if (!a.round) {
				const funding = await this.ask(
					a,
					'agreed',
					() => plan.finalize(pairCopy(consents), pairCopy(auths)),
					FINALIZE
				);
				if (
					!isRecord(funding) ||
					!Buffer.isBuffer(funding.layoutDigest) ||
					!Buffer.isBuffer(funding.transaction) ||
					!Buffer.isBuffer(funding.proofDigest)
				)
					throw new Error(FINALIZE);
				const f = funding as IAssetConversionFunding;
				let frozen: Transaction;
				try {
					frozen = Transaction.fromBuffer(f.transaction);
				} catch {
					throw new Error(FROZEN_CONVERSION_TEXT);
				}
				const verified = verifyConversionCandidate(
					a.layout!,
					{
						layoutDigest: a.layoutDigest!,
						agreement: a.agreement!,
						planDigest: a.planDigest!
					},
					a.initiator,
					frozen,
					f,
					auths
				);
				// To an asset the proof digest must be the hash of the
				// candidate's funding proofs, so equal final_acks mean equal
				// proofs. After the candidate's own checks, which keep their texts.
				if (
					a.terms!.direction === 'to-asset' &&
					(!Buffer.isBuffer(f.fundingProofs) ||
						!f.proofDigest.equals(sha256(f.fundingProofs)))
				)
					throw new Error(FINALIZE);
				a.candidateHash = verified.candidate.tx.getHash();
				// Section 2.6's checks, before any construction turn.
				a.round = new ConversionSignatureRound(
					this.runtime!.storage,
					this.runtime!.root,
					{
						channelId: a.id,
						attempt: Buffer.from(a.attempt!),
						isInitiator: a.initiator,
						keyIndex: a.keyIndex!,
						layout: a.layout!,
						parent: a.snapshot!,
						targetType: a.terms!.targetType,
						lockDepth: a.terms!.lockDepth,
						commitmentFeeratePerKw:
							a.terms!.firstCommitment.commitmentFeeratePerKw,
						verified
					}
				);
				ex.publish('final_ack', verified.finalDigest);
			}
			const peerFinal = ex.theirs('final_ack');
			if (!peerFinal) return;
			if (!peerFinal.equals(ex.ours('final_ack')!)) throw new Error(FINAL_ACK);
			a.state = 'constructing';
		}
		if (a.state === 'constructing') {
			const round = a.round!;
			const core = round.construction();
			const turn = core.next();
			if (turn) this.send(a, turn.type, turn.payload);
			const built = core.agreement();
			if (!built) return;
			round.agreement();
			if (!ex.ours('construction_checkpoint')) {
				const local = encodeTxCompleteMessage(built.local);
				const peer = encodeTxCompleteMessage(built.peer);
				ex.publish(
					'construction_checkpoint',
					assetConversionCheckpointDigest(
						ex.ours('final_ack')!,
						built.candidate.tx.getHash(),
						a.initiator ? [local, peer] : [peer, local]
					)
				);
			}
			const peerCheckpoint = ex.theirs('construction_checkpoint');
			if (!peerCheckpoint) return;
			if (!peerCheckpoint.equals(ex.ours('construction_checkpoint')!))
				throw new Error(CHECKPOINT);
			a.state = 'securing';
		}
		if (a.state === 'secured') {
			await this.fundingStep(a);
			return;
		}
		if (a.state !== 'securing') return;
		const round = a.round!;
		const host = this.host!;
		if (!ex.ours('exit')) {
			const views = round.hostViews();
			const share = await this.ask(
				a,
				'securing',
				() => host.signConversionExits(this.ctxCopy(a), views),
				SIGN
			);
			ex.publish('exit', round.exitShare(share));
		}
		const shares = ex.both('exit');
		if (!shares) return;
		if (!a.handle) {
			const views = round.hostViews();
			const evidence = await this.ask(
				a,
				'securing',
				() =>
					host.verifyConversionExits(this.ctxCopy(a), views, pairCopy(shares)),
				VERIFY
			);
			if (!isRecord(evidence)) throw new Error(VERIFY);
			a.handle = round.checkEvidence(evidence);
			this.send(a, M.COMMITMENT_SIGNED, round.commitmentSigned(a.handle));
			a.ownCommitSent = true;
		}
		if (!a.peerCommit) return;
		round.acceptCommitmentSigned(a.handle, a.peerCommit);
		const exact = round.exact(a.handle);
		const views = round.hostViews();
		const receipt = await this.ask(
			a,
			'securing',
			() => host.retainConversionExits(this.ctxCopy(a), views, exact),
			RETAIN
		);
		if (!isRecord(receipt)) throw new Error(RETAIN);
		const exits = round.checkReceipt(receipt as never, a.handle);
		this.runtime!.storage.retainFinalConversionExits(
			a.id,
			exits,
			this.runtime!.root,
			a.replaces?.digest
		);
		a.retained = exits.digest;
		a.state = 'secured';
		// The agreement deadline gives way to the funding deadline, which does
		// not depend on quiescenceTimeoutMs; the taker first waits for the
		// giver's packet (section 5.1a). The hand-off clears it.
		if (a.deadline) clearTimeout(a.deadline);
		a.deadline = this.timer(
			a.giver ? FUNDING_STEP_MS : 2 * FUNDING_STEP_MS,
			this.bounded(a, () => {
				if (!a.ended) this.fail(a, TIMED_OUT);
			})
		);
		await this.fundingStep(a);
	}

	// ---- The funding step (#2151 Step 4c1, section 5) ----

	/**
	 * The peer's tx_signatures in a signing state, outside a funding step
	 * (section 2): the giver fails, since the taker never signs first; the
	 * taker keeps the first copy in `securing` or `secured`, drops an
	 * identical second one and fails on a different one, and runs its step
	 * once it is secured. In `agreed` and `constructing` it is unexpected.
	 */
	private peerFunding(a: IAttempt, payload: Buffer): void {
		if (a.giver) {
			this.fail(a, F.takerFirst);
			return;
		}
		if (a.state !== 'securing' && a.state !== 'secured') {
			this.fail(a, UNEXPECTED);
			return;
		}
		if (a.giverFunding) {
			if (!a.giverFunding.equals(payload)) this.fail(a, UNEXPECTED);
			return;
		}
		let names = false;
		try {
			const msg = decodeTxSignaturesMessage(payload, { taproot: true });
			names =
				msg.channelId.equals(this.channelId(a)) &&
				!!a.candidateHash &&
				msg.txid.equals(a.candidateHash);
		} catch {
			names = false;
		}
		if (!names) {
			this.fail(a, UNEXPECTED);
			return;
		}
		a.giverFunding = Buffer.from(payload);
		if (a.state === 'secured') this.enqueue(a, () => this.advance(a));
	}

	/**
	 * A side's funding step, once it is secured (the taker also needs the
	 * giver's packet): 5.3 at the giver, 5.4 at the taker. Every check fails
	 * the attempt by 4b's rule; the hand-off is the release.
	 */
	private async fundingStep(a: IAttempt): Promise<void> {
		if (a.fundingStarted || (!a.giver && !a.giverFunding)) return;
		a.fundingStarted = true;
		a.funding = true;
		a.waiting = [];
		const host = this.host!;
		const storage = this.runtime!.storage;
		const f = a.round!.fundingFacts(a.handle!);
		const id = this.channelId(a);
		this.fundingCurrent(a);
		if (!a.giver)
			finalSpliceFunding.verifyFinalSpliceContribution(
				f.c,
				f.terms,
				id,
				a.giverFunding!,
				false,
				f.localNonce,
				f.peerNonce
			);
		await this.verifyPeerInputs(a, f);
		this.fundingCurrent(a);
		// A local coin another conversion or a splice holds, refused before any
		// claim, lock or host call.
		const local = f.c.localInputs.map(
			(i) =>
				Buffer.from(f.c.tx.ins[i].hash).reverse().toString('hex') +
				':' +
				f.c.tx.ins[i].index
		);
		if (local.length) {
			const held = storage.loadFinalSpliceWalletOutpoints();
			const shared = this.groupInputs(a, 'localInputs');
			if (local.some((o) => held.has(o) && !shared.has(o)))
				throw new Error(F.reserved);
		}
		const ours = await finalSpliceFunding.signConversionSpliceFunding(
			f.c,
			f.terms,
			id,
			f.key,
			f.localNonce,
			f.peerNonce,
			f.authority,
			f.exits,
			(outpoints) =>
				storage.reserveFinalConversionFunding(a.id, a.retained!, outpoints),
			async (unsigned, indices, prevouts) => {
				const answer = await this.hostCall(() =>
					host.signConversionFunding(
						this.ctxCopy(a),
						Buffer.from(f.finalDigest),
						unsigned,
						[...indices],
						prevouts
					)
				);
				this.fundingCurrent(a);
				const value: unknown = answer.ok ? answer.value : undefined;
				if (
					!Array.isArray(value) ||
					value.length !== indices.length ||
					value.some(
						(w) => !Array.isArray(w) || w.some((item) => !Buffer.isBuffer(item))
					)
				)
					throw new Error(F.signFunding);
				return (value as Buffer[][]).map((w) => w.map((b) => Buffer.from(b)));
			}
		);
		this.fundingCurrent(a);
		let transaction: Transaction | undefined;
		if (a.giver) this.giverFee(f, ours);
		else
			transaction = finalSpliceFunding.assembleFinalSplice(
				f.c,
				f.terms,
				id,
				f.localNonce,
				f.peerNonce,
				ours,
				a.giverFunding!
			);
		this.handOff(a, f, ours, transaction);
	}

	/**
	 * The post-retain recheck (5.1): the attempt is live and secured, no exit
	 * is requested, the parent reads with this digest's pending check
	 * skipped, the terms hold, and the parent is the snapshot's.
	 */
	private fundingCurrent(a: IAttempt): void {
		if (!this.still(a, 'secured')) throw STALE;
		if (this.records?.conversionSigningAuthority().exitRequest(a.id))
			throw new Error(CLOSED);
		const s = a.snapshot!;
		const parent = this.preconditions(a.id, a.retained);
		this.recheck(a, parent);
		if (
			parent.txid !== s.txid ||
			parent.outputIndex !== s.outputIndex ||
			parent.height !== s.height ||
			parent.localBalanceMsat !== s.localBalanceMsat ||
			parent.remoteBalanceMsat !== s.remoteBalanceMsat
		)
			throw new Error(T.parent);
	}

	/** The unspent check of the peer's wallet inputs (5.2), on its schedule. */
	private async verifyPeerInputs(
		a: IAttempt,
		f: IConversionFundingFacts
	): Promise<void> {
		const { c } = f;
		// The replaced candidate spends its own inputs in the mempool, and they
		// were checked before it was signed (#2241).
		const shared = this.groupInputs(a, 'peerInputs');
		const inputs = c.peerInputs.filter(
			(i): boolean => !shared.has(outpointOf(c.tx.ins[i]))
		);
		if (!inputs.length) return;
		const verify = this.deps.verifyInput;
		if (!verify) throw new Error(F.inputUnverified);
		for (const wait of UNSPENT_SCHEDULE_MS) {
			if (wait)
				await new Promise<void>((done) => {
					this.timer(wait, done);
				});
			this.fundingCurrent(a);
			let unspent = true;
			for (const index of inputs) {
				const input = c.tx.ins[index];
				const answer = await this.hostCall(() =>
					verify({
						txid: Buffer.from(input.hash),
						vout: input.index,
						scriptPubKey: Buffer.from(c.scripts[index])
					})
				);
				this.fundingCurrent(a);
				const verdict = answer.ok ? answer.value : 'unknown';
				if (verdict === 'unknown') unspent = false;
				else if (verdict !== 'unspent') throw new Error(F.inputSpent);
			}
			if (unspent) return;
		}
		throw new Error(F.inputUnverified);
	}

	/** The inputs one side already spends in the candidates a replacement replaces; none for an ordinary attempt. */
	private groupInputs(
		a: IAttempt,
		side: 'localInputs' | 'peerInputs'
	): Set<string> {
		const e = a.replaces && this.released.get(a.id);
		return new Set(
			(e ? groupOf(e) : []).flatMap((x): string[] =>
				x.funding ? releaseOutpoints(x.funding, x.funding[side]) : []
			)
		);
	}

	/** The giver's fee check (section 5.3): its own witnesses, and each taker input at two 73-byte items. */
	private giverFee(f: IConversionFundingFacts, ours: Buffer): void {
		const { c } = f;
		const msg = decodeTxSignaturesMessage(ours, { taproot: true });
		const tx = c.tx.clone();
		tx.setWitness(c.sharedIndex, [Buffer.alloc(64)]);
		for (const [pos, index] of c.localInputs.entries())
			tx.setWitness(index, msg.witnesses[pos]);
		for (const index of c.peerInputs)
			tx.setWitness(index, [Buffer.alloc(73), Buffer.alloc(73)]);
		const fee =
			c.values.reduce((sum, v) => sum + BigInt(v), 0n) -
			tx.outs.reduce((sum, o) => sum + BigInt(o.value), 0n);
		if (
			tx.weight() > MAX_STANDARD_TX_WEIGHT ||
			finalSpliceFeeError(fee, tx.weight(), f.terms, tx.ins.length === 1)
		)
			throw new Error(F.giverFee);
	}

	/** The release's `funding` (section 6.1). */
	private releaseRecord(
		a: IAttempt,
		f: IConversionFundingFacts,
		ours: Buffer,
		transaction?: Transaction
	): IFinalConversionFunding {
		const { c, terms } = f;
		const hex = (b: Buffer): string => Buffer.from(b).toString('hex');
		const roots = terms.conversionRoots ?? {};
		return {
			role: a.giver ? 'giver' : 'taker',
			wire: hex(ours),
			...(!a.giver && {
				peerWire: hex(a.giverFunding!),
				transaction: transaction!.toHex()
			}),
			unsigned: c.tx.toHex(),
			fundingIndex: c.fundingIndex,
			sharedIndex: c.sharedIndex,
			localInputs: [...c.localInputs],
			peerInputs: [...c.peerInputs],
			scripts: c.scripts.map(hex),
			values: c.values.map((v) => String(v)),
			localNonce: hex(f.localNonce),
			peerNonce: hex(f.peerNonce),
			localTxComplete: hex(f.localTxComplete),
			peerTxComplete: hex(f.peerTxComplete),
			// #2151 Step 5a (section 1): the plain seed's `local.signed`, and
			// the released attempt's id once its record is closed.
			peerCommit: hex(a.peerCommit!),
			attempt: hex(a.attempt!),
			terms: {
				parent: terms.parent.toHex(),
				parentIndex: terms.parentIndex,
				oldLocalKey: hex(terms.oldLocalKey),
				oldPeerKey: hex(terms.oldPeerKey),
				newLocalKey: hex(terms.newLocalKey),
				newPeerKey: hex(terms.newPeerKey),
				conversionRoots: {
					...(roots.parent && { parent: hex(roots.parent) }),
					...(roots.candidate && { candidate: hex(roots.candidate) })
				},
				localIsSpliceInitiator: terms.localIsSpliceInitiator,
				localDelta: String(terms.localDelta),
				peerDelta: String(terms.peerDelta),
				localFeeBudget: String(terms.localFeeBudget),
				feerate: terms.feerate,
				dust: String(terms.dust),
				locktime: terms.locktime
			},
			// #2151 Step 6d (section 2, M1): this side's own outputs with no
			// asset units, which a fee payer's child may spend.
			localOutputs: [...f.localOutputs],
			// #2241: what a fee-only replacement must repeat.
			conversionTerms: hex(a.bytes!),
			layoutOutputs: this.layoutOutputs(a, a.layout!),
			...(a.replaces && { replaces: a.replaces.digest })
		};
	}

	/**
	 * The release and the hand-off (section 8.1): one synchronous step. The held
	 * peer messages first, then the release, then a strict read of the
	 * scope: the packet sent is the one read back from disk. The live
	 * attempt then ends with nothing withdrawn, dropped or told, and the
	 * released entry takes the channel. Only after that are the packet sent,
	 * the candidate broadcast and watched and the giver's timer armed, each
	 * contained.
	 */
	private handOff(
		a: IAttempt,
		f: IConversionFundingFacts,
		ours: Buffer,
		transaction?: Transaction
	): void {
		const waiting = a.waiting ?? [];
		a.funding = false;
		a.waiting = undefined;
		for (const m of waiting) {
			if (m.type === M.TX_ABORT) {
				this.peerAbort(a, m.payload);
				return;
			}
			if (a.giver) {
				// A held tx_abort, also one after this packet, is the peer's end
				// (section 2).
				const held = waiting.find((x) => x.type === M.TX_ABORT);
				if (held) this.peerAbort(a, held.payload);
				else this.fail(a, F.takerFirst);
				return;
			}
			if (!m.payload.equals(a.giverFunding!)) {
				// A held tx_abort, also one after this packet, is the peer's end
				// (section 2), as at the giver.
				const held = waiting.find((x) => x.type === M.TX_ABORT);
				if (held) this.peerAbort(a, held.payload);
				else this.fail(a, UNEXPECTED);
				return;
			}
		}
		const storage = this.runtime!.storage;
		const digest = a.retained!;
		let failure: unknown;
		try {
			storage.releaseFinalConversionExits(
				a.id,
				digest,
				this.releaseRecord(a, f, ours, transaction)
			);
		} catch (error) {
			failure = error;
		}
		let found: IReleasedFinalConversion | undefined;
		try {
			found = storage
				.releasedFinalConversions(a.id)
				.find((r) => r.digest === digest);
		} catch (error) {
			// Nothing is known to be on disk: quiet and refused, nothing sent.
			this.end(a, RELEASED, true);
			this.unreadable(
				a.id,
				a.peer,
				error,
				a.giver ? 'giver' : 'taker',
				digest,
				a.attempt
			);
			return;
		}
		if (!found) {
			this.fail(a, failure === undefined ? NOT_RELEASED : message(failure));
			return;
		}
		this.end(a, RELEASED, true);
		const id = a.id;
		// The candidate it replaces stays released and watched beside it
		// (#2241): either may confirm.
		const replaced = a.replaces && this.released.get(id);
		const siblings = replaced ? groupOf(replaced) : [];
		const e = this.releasedEntry(
			id,
			a.peer,
			found,
			siblings.length ? siblings.at(-1)!.order + 1 : 0,
			a.attempt
		);
		if (replaced) {
			e.siblings = siblings;
			e.refused = replaced.refused;
			e.echoed = replaced.echoed;
			replaced.siblings = undefined;
			this.contained(
				id,
				(): void => this.deps.lock?.unregister(id, replaced.candidate)
			);
		}
		this.activate(id, e);
		if (failure !== undefined)
			this.contained(id, () => this.deps.report(id, message(failure)));
		// A cancel needs this release on disk first, so none is recorded
		// here; the guard keeps section 5's rule at every broadcast of our
		// candidate (#2151 Step 6c1).
		if (e.role === 'taker' && e.transaction && !this.cancelledHere(id, e))
			this.contained(
				id,
				() => this.deps.broadcast?.(Buffer.from(e.transaction!))
			);
		this.contained(id, () =>
			this.deps.send(e.peer, M.TX_SIGNATURES, Buffer.from(e.wire!))
		);
		this.contained(id, () => this.watchCandidate(id, e));
		this.contained(id, (): void => this.armInputs(id, e));
		this.armGiverTimer(id, e);
	}

	/** Section 3's layout steps, once the side holds both proposals; then its layout_ack. */
	private async layoutSteps(a: IAttempt): Promise<void> {
		const host = this.host!;
		const t = a.terms!;
		const s = a.snapshot!;
		const proposals: AssetOpenPair<Buffer> = a.initiator
			? [a.proposal!, a.peerProposal!]
			: [a.peerProposal!, a.proposal!];
		const args = (): [
			IAssetConversionContext,
			AssetOpenPair<Buffer>,
			IAssetConversionBitcoin
		] => [
			this.ctxCopy(a),
			[Buffer.from(proposals[0]), Buffer.from(proposals[1])],
			this.bitcoin(a)
		];
		const described = await this.hostCall(() =>
			host.describeConversion(...args())
		);
		if (!this.still(a, 'laid-out')) return;
		if (!described.ok) {
			this.fail(a, DESCRIBE);
			return;
		}
		const order = this.order(a);
		let layout: IAssetConversionLayout;
		try {
			layout = describedConversionLayout(
				this.layoutBase(a, proposals),
				order(t.contributions).map(BigInt) as [bigint, bigint],
				described.value
			);
			checkConversionLayout(layout, {
				terms: termsCopy(t),
				isInitiator: a.initiator,
				isOpener: s.opener,
				parentValueSats: s.parentValueSats,
				relativeSatoshis: order(t.contributions).map(BigInt) as [bigint, bigint]
			});
			const failure = this.replacementLayoutFailure(a, layout);
			if (failure) throw new Error(failure);
		} catch (error) {
			this.fail(a, message(error));
			return;
		}
		await this.barrier(a);
		if (!this.still(a, 'laid-out')) return;
		try {
			this.parentUnchanged(a);
		} catch (error) {
			this.fail(a, message(error));
			return;
		}
		a.layout = layout;
		const layoutDigest = assetConversionLayoutDigest(layout);
		const prepared = await this.hostCall(() =>
			host.prepareConversion(...args(), Buffer.from(layoutDigest))
		);
		if (!this.still(a, 'laid-out')) return;
		const value = prepared.ok
			? (prepared.value as Partial<IAssetConversionPlan> | null | undefined)
			: undefined;
		const plan = value?.digest;
		// The plan signs too since Step 4b: its three members must be there.
		if (
			!Buffer.isBuffer(plan) ||
			plan.length !== 32 ||
			typeof value?.consent !== 'function' ||
			typeof value.authorize !== 'function' ||
			typeof value.finalize !== 'function'
		) {
			this.fail(a, PREPARE);
			return;
		}
		// The parent again, after prepare and before the record (#2151 Step 4a,
		// section 1.4). From here to the layout_ack all is synchronous.
		try {
			this.parentUnchanged(a);
		} catch (error) {
			this.fail(a, message(error));
			return;
		}
		a.layoutDigest = layoutDigest;
		a.planDigest = Buffer.from(plan);
		a.plan = value as IAssetConversionPlan;
		a.agreement = assetConversionAgreementDigest(layoutDigest, a.planDigest);
		if (!this.record(a)) return;
		this.sendLayoutAck(a);
		await this.compare(a);
	}

	/** The rules and the terms against the parent now, and the parent against the snapshot. */
	private parentUnchanged(a: IAttempt): void {
		const s = a.snapshot!;
		const parent = this.preconditions(a.id);
		this.recheck(a, parent);
		if (
			parent.txid !== s.txid ||
			parent.outputIndex !== s.outputIndex ||
			parent.height !== s.height ||
			parent.localBalanceMsat !== s.localBalanceMsat ||
			parent.remoteBalanceMsat !== s.remoteBalanceMsat
		)
			throw new Error(T.parent);
	}

	// ---- The attempt record (#2151 Step 4a) ----

	/** The record's fields: the snapshot's parent, the digests and the candidate key. */
	private attemptFields(a: IAttempt): IConversionAttemptFields {
		const s = a.snapshot!;
		return {
			attempt: a.attempt!.toString('hex'),
			peer: a.peer,
			isInitiator: a.initiator,
			isOpener: s.opener,
			giver: a.terms!.giver,
			direction: a.ctx!.direction,
			parent: {
				txid: s.txid,
				outputIndex: s.outputIndex,
				stateNumber: s.height.toString(),
				type: s.type,
				channelType: s.channelType
			},
			termsDigest: a.digest!.toString('hex'),
			layoutDigest: a.layoutDigest!.toString('hex'),
			planDigest: a.planDigest!.toString('hex'),
			agreement: a.agreement!.toString('hex'),
			keyIndex: a.keyIndex!
		};
	}

	/**
	 * Write the attempt record before the layout_ack (section 4.1 and
	 * amendment A3). A failed write first reads the scope again: a last row
	 * equal to this record in every field landed after all, and the attempt
	 * is marked recorded so that its end withdraws it. The attempt then fails
	 * with a fixed text, and the storage error is reported last. False once
	 * the attempt failed.
	 */
	private record(a: IAttempt): boolean {
		const fields = this.attemptFields(a);
		try {
			const records = this.records;
			if (!records) throw new Error(NOT_RECORDED);
			// An orphan of the channel is withdrawn first (amendment B1).
			if (a.replaces) this.closeReplaced(a);
			else if (this.recordOpen(a.id)) throw new Error(OTHER_ATTEMPT);
			a.recorded = records.recordConversionAttempt(a.id, fields);
			return true;
		} catch (error) {
			try {
				const open = this.records?.openConversionAttempt(a.id);
				if (open) {
					const { sequence, ...record } = open;
					if (sameConversionAttempt(record, fields)) a.recorded = sequence;
				}
			} catch {
				// Not recorded, as far as this side can tell.
			}
			try {
				this.fail(a, NOT_RECORDED);
			} finally {
				this.deps.report(a.id, message(error));
			}
			return false;
		}
	}

	/**
	 * Withdraw the side's record, once (section 4.2): the canonical form of
	 * `reason`, the side's own text or the peer's raw bytes. After a failed
	 * write the record is an orphan, no longer held by the attempt: it goes
	 * into the set of reported failures with its reason, and is withdrawn
	 * when it is met (amendment B1). Returns the failure's report, which the
	 * caller gives once its own state has changed (amendment A3).
	 */
	private withdraw(a: IAttempt, reason: string | Buffer): string | undefined {
		if (a.recorded === undefined || a.withdrawing) return undefined;
		a.withdrawing = true;
		const sequence = a.recorded;
		const attempt = a.attempt!.toString('hex');
		const text = canonicalConversionReason(reason);
		try {
			const records = this.records;
			if (!records) throw new Error(NOT_RECORDED);
			records.withdrawConversionAttempt(a.id, sequence, attempt, text);
			a.withdrawn = true;
			return undefined;
		} catch (error) {
			this.unwithdrawn.set(a.id, { sequence, attempt, reason: text });
			return WITHDRAWAL_FAILED + message(error);
		}
	}

	/** The engine's bitcoin facts for the host, fresh copies each call. */
	private bitcoin(a: IAttempt): IAssetConversionBitcoin {
		const t = a.terms!;
		const s = a.snapshot!;
		const order = this.order(a);
		const init = decodeSpliceMessage(a.init!);
		const ack = decodeSpliceAckMessage(a.ack!);
		return {
			fundingKeys: [
				Buffer.from(init.fundingPubkey),
				Buffer.from(ack.fundingPubkey)
			],
			lockTime: init.locktime,
			minimumDepth: t.lockDepth,
			feeratePerKw: t.fees.feeratePerKw,
			parent: {
				type: s.type,
				channelType: s.channelType,
				valueSats: s.parentValueSats,
				fundingKeys: this.parentKeys(a),
				...(s.root !== undefined && { root: Buffer.from(s.root, 'hex') })
			},
			candidate: {
				type: s.type === 'plain' ? 'asset' : 'plain',
				channelType: t.targetType,
				maxAcceptedHtlcs: order(t.candidate.maxAcceptedHtlcs),
				dustLimitSats: order(t.candidate.dustLimitSats).map(BigInt) as [
					bigint,
					bigint
				]
			}
		};
	}

	/** The layout fields the engine fills from the attempt and the terms. */
	private layoutBase(
		a: IAttempt,
		proposals: AssetOpenPair<Buffer>
	): Parameters<typeof describedConversionLayout>[0] {
		const t = a.terms!;
		const s = a.snapshot!;
		const order = this.order(a);
		const pair = (p: { opener: string; acceptor: string }): [bigint, bigint] =>
			order(p).map(BigInt) as [bigint, bigint];
		return {
			attempt: Buffer.from(a.attempt!),
			chainHash: Buffer.from(REGTEST_CHAIN_HASH),
			channelId: this.channelId(a),
			init: Buffer.from(a.init!),
			ack: Buffer.from(a.ack!),
			termsDigest: Buffer.from(a.digest!),
			targetType: Buffer.from(t.targetType, 'hex'),
			direction: t.direction,
			parent: Transaction.fromHex(s.funding.fundingTxHex),
			parentIndex: s.outputIndex,
			parentKeys: this.parentKeys(a),
			parentType: s.type,
			...(s.root !== undefined && { parentRoot: Buffer.from(s.root, 'hex') }),
			...(s.priorDigest !== undefined && {
				priorDigest: Buffer.from(s.priorDigest, 'hex')
			}),
			stateNumber: s.height,
			parentBalancesMsat: a.initiator
				? [s.localBalanceMsat, s.remoteBalanceMsat]
				: [s.remoteBalanceMsat, s.localBalanceMsat],
			feeratePerKw: t.fees.feeratePerKw,
			feeBudgets: pair(t.fees.budgets),
			candidateMaxAcceptedHtlcs: order(t.candidate.maxAcceptedHtlcs),
			candidateDustSats: pair(t.candidate.dustLimitSats),
			firstCommitment: {
				balanceMsat: pair(t.firstCommitment.balanceMsat),
				units: (t.firstCommitment.units ?? []).map((u) => {
					const [initiator, acceptor] = pair(u);
					return { assetId: u.assetId, initiator, acceptor };
				})
			},
			proposalDigests: [sha256(proposals[0]), sha256(proposals[1])]
		};
	}

	/** The parent funding keys, initiator first. */
	private parentKeys(a: IAttempt): [Buffer, Buffer] {
		const f = a.snapshot!.funding;
		const local = Buffer.from(f.localFundingPubkey, 'hex');
		const remote = Buffer.from(f.remoteFundingPubkey, 'hex');
		return a.initiator ? [local, remote] : [remote, local];
	}

	/** A role pair in initiator order. */
	private order(a: IAttempt): <V>(p: { opener: V; acceptor: V }) => [V, V] {
		const openerInitiates = a.initiator === a.snapshot!.opener;
		return <V>(p: { opener: V; acceptor: V }): [V, V] =>
			openerInitiates ? [p.opener, p.acceptor] : [p.acceptor, p.opener];
	}

	/** The await rule: the handler goes on only in the state it started in. */
	private still(a: IAttempt, state: State): boolean {
		return !a.ended && a.state === state;
	}

	private ctxCopy(a: IAttempt): IAssetConversionContext {
		const ctx = a.ctx!;
		return {
			...ctx,
			attempt: Buffer.from(ctx.attempt),
			parent: { ...ctx.parent },
			...(ctx.replaces && {
				replaces: {
					...ctx.replaces,
					attempt: Buffer.from(ctx.replaces.attempt),
					candidate: ctx.replaces.candidate.clone()
				}
			})
		};
	}

	/** The splice TLV against the live terms: the target type's text, or `mismatch`. */
	private conversionProblem(
		a: IAttempt,
		conversion: { termsDigest: Buffer; targetType: Buffer } | undefined,
		mismatch: string
	): string | undefined {
		if (!conversion) return mismatch;
		if (conversion.targetType.toString('hex') !== a.terms!.targetType)
			return T.target;
		if (!conversion.termsDigest.equals(a.digest!)) return mismatch;
		return undefined;
	}

	// ---- The failure rule and the end ----

	/**
	 * Any failed check, key failure, host refusal, close or exit. Before the
	 * side's own stfu it declines (the acceptor drains after its accept);
	 * from it on, it sends tx_abort.
	 */
	private fail(a: IAttempt, text: string): void {
		if (a.ended) return;
		switch (a.state) {
			case 'starting':
				this.end(a, text);
				return;
			case 'announced':
			case 'assessing':
				this.sendReply(a.peer, a.attempt!, a.digest!, text);
				this.end(a, text);
				return;
			case 'accepted':
				this.sendReply(a.peer, a.attempt!, a.digest!, text);
				a.sent = text;
				this.enter(a, 'draining', () => this.end(a, text));
				return;
			case 'aborting':
			case 'draining':
				return;
			default:
				this.abort(a, text);
		}
	}

	/**
	 * Send tx_abort with `text` and wait for the echo. A recorded attempt's
	 * withdrawal is written first, so it precedes the tx_abort on the wire
	 * (#2151 Step 4a, section 4.2). The attempt is aborting before the send
	 * and before any report, so a listener that re-enters finds it so and
	 * sends no second tx_abort. The host is told with the same text once the
	 * withdrawal has landed, in a microtask after the tx_abort left, so no
	 * host code runs inside this path (#2151 Step 4b, Z1 and v2.5).
	 */
	private abort(a: IAttempt, text: string): void {
		if (a.ended || a.state === 'aborting') return;
		// A failed funding step takes a held peer tx_abort as the peer's end,
		// and drops a held tx_signatures (section 2).
		if (a.funding) {
			const held = a.waiting?.find((m) => m.type === M.TX_ABORT);
			a.funding = false;
			a.waiting = undefined;
			if (held) {
				this.peerAbort(a, held.payload);
				return;
			}
		}
		const failure = this.withdraw(a, text);
		a.sent = text;
		// After our candidate commitment_signed left, the peer may be finishing
		// its own retain first: the echo bound adds the host bound (V2).
		this.enter(
			a,
			'aborting',
			() => {
				// No echo: disconnect the peer.
				this.end(a, text);
				this.deps.disconnect(a.peer);
			},
			a.ownCommitSent ? HOST_BOUND_MS + PHASE_BOUND_MS : PHASE_BOUND_MS
		);
		try {
			this.sendAbort(a, text);
		} finally {
			// The host hears of the end once the withdrawal has landed (Z1),
			// with the text the tx_abort carries. The call waits for a
			// microtask, so a host that re-enters runs after this path and
			// after the tx_abort; an end that comes first tells it instead.
			queueMicrotask(() => this.tell(a, text));
			if (failure) this.deps.report(a.id, failure);
		}
	}

	private enter(
		a: IAttempt,
		state: 'aborting' | 'draining',
		expire: () => void,
		bound = PHASE_BOUND_MS
	): void {
		a.state = state;
		this.clearTimers(a);
		// At once, outside the queue (#2151 Step 4a, section 1.2).
		a.phase = this.timer(
			bound,
			this.bounded(a, () => {
				if (!a.ended && a.state === state) expire();
			})
		);
	}

	/**
	 * Release the hold, forget the attempt, withdraw its record when neither
	 * abort nor the peer's tx_abort did (a disconnect, a destroy or the
	 * phase bound), then tell the host when it verified the terms and was
	 * not told at the side's own tx_abort (Z1).
	 */
	private end(a: IAttempt, text: string, released = false): void {
		if (a.ended) return;
		a.ended = true;
		a.endText = text;
		a.held = false;
		a.funding = false;
		a.waiting = undefined;
		this.clearTimers(a);
		if (this.attempts.get(a.id) === a) this.attempts.delete(a.id);
		// A released attempt (8.1 step 3): no tombstone, no withdrawal, no tell.
		if (released) return;
		// B3 step 2 (M1): only a start of this side, past its attempt id, that
		// wrote no record. An acceptor's end would hide a release the store
		// shows, and a start refused before its id gave its caller the text.
		// Nor a replacement's (#2241): the candidate it named is still released.
		if (
			a.initiator &&
			a.attempt &&
			a.terms &&
			a.recorded === undefined &&
			!a.replaces
		)
			this.ends.set(a.id, {
				state: 'withdrawn',
				attempt: a.attempt.toString('hex'),
				direction: a.terms.direction,
				giver: a.terms.giver,
				isInitiator: true,
				reason: canonicalConversionReason(text)
			});
		// A late commitment_signed naming the candidate is dropped (W1).
		if (a.candidateHash)
			this.tombstones.set(a.id, {
				peer: a.peer,
				candidate: Buffer.from(a.candidateHash)
			});
		const failure = this.withdraw(a, text);
		if (a.initiator && a.state === 'announced' && !a.replied && a.attempt)
			this.rememberWithdrawn(a.id, a.peer, a.attempt);
		this.tell(a, text);
		if (failure) this.deps.report(a.id, failure);
	}

	/**
	 * Ask the host `abandonConversion` under the host bound. The attempt id
	 * is pending until the host answers or the bound passes: a start or the
	 * peer's terms with the same id are refused meanwhile, so no call for a
	 * new attempt with that id reaches the host before the abandon settled.
	 * An id repeats here only when a peer reuses its nonce for an attempt
	 * this side never recorded, or through a repeating random source: the
	 * hold is kept as a second line (#2151, the attempt-id nonce).
	 */
	private abandonCall(
		id: string,
		ctx: IAssetConversionContext,
		reason: string
	): Promise<{ ok: true; value: void } | { ok: false; error?: string }> {
		const host = this.host!;
		const key = withdrawnKey(id, ctx.attempt);
		this.pendingTells.set(key, (this.pendingTells.get(key) ?? 0) + 1);
		return this.hostCall(() => host.abandonConversion(ctx, reason)).then(
			(r) => {
				const n = (this.pendingTells.get(key) ?? 1) - 1;
				if (n > 0) this.pendingTells.set(key, n);
				else this.pendingTells.delete(key);
				return r;
			}
		);
	}

	/** Tell the host once that an attempt it verified ended, with `text`; never awaited. */
	private tell(a: IAttempt, text: string): void {
		if (a.told || !a.verified || !a.ctx || !this.host) return;
		a.told = true;
		const ctx = this.ctxCopy(a);
		void this.abandonCall(a.id, ctx, text).then((r) => {
			// A dropped candidate is marked told once the host answered,
			// after its withdrawal: an orphan's is marked when it is withdrawn.
			// Every drop naming the attempt counts, also one of exits that
			// landed only on the device.
			if (r.ok) {
				if (!a.signing || !a.attempt) return;
				const told = a.attempt.toString('hex');
				if (a.withdrawn) this.toldDrops(a.id, told);
				else this.toldOk.add(a.id + ':' + told);
			} else if (r.error !== undefined)
				this.deps.report(
					a.id,
					'Asset conversion host abandon failed: ' + r.error
				);
		});
	}

	private rememberWithdrawn(id: string, peer: string, attempt: Buffer): void {
		const key = withdrawnKey(id, attempt);
		this.forgetWithdrawn(key);
		this.withdrawn.set(key, {
			peer,
			attempt: Buffer.from(attempt),
			timer: this.timer(REPLY_BOUND_MS, () => this.forgetWithdrawn(key))
		});
	}

	private forgetWithdrawn(key: string): void {
		const w = this.withdrawn.get(key);
		if (!w) return;
		clearTimeout(w.timer);
		this.withdrawn.delete(key);
	}

	// ---- Helpers ----

	private open(id: string, peer: string, initiator: boolean): IAttempt {
		const a: IAttempt = {
			id,
			peer,
			initiator,
			state: initiator ? 'starting' : 'assessing',
			held: initiator,
			verified: false,
			ownStfu: false,
			peerStfu: false,
			layoutSent: false,
			chain: Promise.resolve(),
			ended: false
		};
		this.attempts.set(id, a);
		// B3 step 2: the next attempt of either side clears the memory end.
		this.ends.delete(id);
		// The initiator's deadline runs from its start, the acceptor's from its accept.
		if (initiator) this.armDeadline(a);
		return a;
	}

	/** The deadline runs at once, outside the queue (#2151 Step 4a, section 1.2). */
	private armDeadline(a: IAttempt): void {
		a.deadline = this.timer(
			this.deadlineMs,
			this.bounded(a, () => {
				if (a.ended) return;
				if (a.state === 'announced' || a.state === 'starting')
					this.fail(a, WITHDRAWN);
				else this.fail(a, TIMED_OUT);
			})
		);
	}

	private get deadlineMs(): number {
		return this.deps.timeoutMs ?? DEFAULT_DEADLINE_MS;
	}

	private clearTimers(a: IAttempt): void {
		for (const t of [a.deadline, a.reply, a.phase]) if (t) clearTimeout(t);
		a.deadline = a.reply = a.phase = undefined;
	}

	private timer(ms: number, run: () => void): ReturnType<typeof setTimeout> {
		const t = setTimeout(run, ms);
		unref(t);
		return t;
	}

	/** Run the attempt's events one at a time. */
	private enqueue(a: IAttempt, run: () => void | Promise<void>): void {
		a.chain = a.chain
			.then(async () => {
				if (!a.ended) await run();
			})
			.catch((error: unknown) => {
				if (a.ended) return;
				this.deps.report(a.id, message(error));
				this.fail(a, message(error));
			});
	}

	/**
	 * A bound's callback, run at once and contained as the queue contains its
	 * work (amendment A2): a throw fails the attempt and is then reported
	 * once (amendment B5). The attempt ends with the error's text when that
	 * fail throws too, or when the attempt is left aborting, whose tx_abort
	 * may never have left (amendment A9). Nothing escapes the timer.
	 */
	private bounded(a: IAttempt, run: () => void): () => void {
		return () => {
			try {
				run();
			} catch (error) {
				if (a.ended) return;
				const text = message(error);
				let failed = false;
				try {
					this.fail(a, text);
				} catch {
					failed = true;
				}
				try {
					if (failed || a.state === 'aborting') this.end(a, text);
				} catch {
					// Nothing escapes a timer.
				}
				try {
					this.deps.report(a.id, text);
				} catch {
					// Nothing escapes a timer.
				}
			}
		};
	}

	/** Throws the end's text once the attempt ended. */
	private live(a: IAttempt): void {
		if (a.ended) throw new Error(a.endText);
	}

	/** Wait for the final and asset update queues, outside both. */
	private async barrier(a: IAttempt): Promise<void> {
		await this.deps.settled(a.id);
	}

	private negotiated(id: string, peer: string): boolean {
		const local = this.deps.localFeatures();
		const current = this.runtime?.storage.loadFinalChannelType(id);
		if (!local || !current) return false;
		const plain =
			current.type === 'plain' ? current.channelType : PLAIN_TARGET_TYPE_HEX;
		return assetConversionNegotiated(
			local,
			this.deps.remoteFeatures(peer),
			Buffer.from(plain, 'hex')
		);
	}

	/** Section 4's rules: the storage reader's, then the funding depth and the splice transports. */
	private preconditions(id: string, digest?: string): IAssetConversionParent {
		const reader = this.runtime
			? finalBranchReaders(this.runtime.storage)?.assetConversionParent
			: undefined;
		if (!reader)
			throw new Error(
				'Asset conversion requires an original conversion wallet'
			);
		const a = this.attempts.get(id);
		const parent = reader(id, digest, !!a?.replaces);
		const refusal = a && this.replacementFailure(a);
		if (refusal) throw new Error(refusal);
		if (!this.deps.hasDepth(id))
			throw new Error('Asset conversion requires a confirmed live funding');
		if (this.deps.busy(id))
			throw new Error('Asset conversion requires no pending splice');
		// #2187 Step 6c2 (3.1): after the store's texts, at every call.
		const hold = this.deps.paymentsHold?.(id);
		if (hold) throw new Error(hold);
		return parent;
	}

	/** The engine's checks of the attempt's terms against the parent now. */
	private recheck(a: IAttempt, parent: IAssetConversionParent): void {
		const failure = assetConversionTermsFailure(
			a.terms!,
			this.expectation(a.id, parent, a.reference),
			Date.now()
		);
		if (failure) throw new Error(failure);
	}

	private expectation(
		id: string,
		parent: IAssetConversionParent,
		reference?: string
	): IAssetConversionExpectation {
		const session = this.runtime!.storage.loadFinalOpeningSession(id)!;
		const { terms } = session;
		const limits = session.updateLimits!;
		const byRole = <V>(local: V, remote: V): { opener: V; acceptor: V } =>
			parent.opener
				? { opener: local, acceptor: remote }
				: { opener: remote, acceptor: local };
		const toAsset = parent.type === 'plain';
		return {
			channelId: id,
			parent: {
				txid: parent.txid,
				outputIndex: parent.outputIndex,
				stateNumber: parent.height.toString()
			},
			direction: toAsset ? 'to-asset' : 'to-plain',
			targetType: toAsset
				? ASSET_SPLICE_RECOVERY_TYPE_HEX
				: PLAIN_TARGET_TYPE_HEX,
			dustLimitSats: byRole(
				String(terms.localDustLimitSatoshis),
				String(terms.remoteDustLimitSatoshis)
			),
			maxAcceptedHtlcs: byRole(
				limits.local.maxAcceptedHtlcs,
				limits.remote.maxAcceptedHtlcs
			),
			commitmentFeeratePerKw: parent.commitmentFeeratePerKw,
			...(reference !== undefined && { reference })
		};
	}

	/**
	 * The parent's facts (E1, A3.2), from their own expectation of `parent`
	 * with every pair copied, so no object is shared with a check's
	 * expectation, `a.ctx` or the other terms call's facts. The value and
	 * the balances are the read's own, by role.
	 */
	private facts(
		id: string,
		parent: IAssetConversionParent
	): IAssetConversionParentFacts {
		const x = this.expectation(id, parent);
		const local = String(parent.localBalanceMsat);
		const remote = String(parent.remoteBalanceMsat);
		return {
			targetType: x.targetType,
			dustLimitSats: { ...x.dustLimitSats },
			maxAcceptedHtlcs: { ...x.maxAcceptedHtlcs },
			commitmentFeeratePerKw: x.commitmentFeeratePerKw,
			parentValueSats: String(parent.parentValueSats),
			balanceMsat: parent.opener
				? { opener: local, acceptor: remote }
				: { opener: remote, acceptor: local }
		};
	}

	/** The verify call's context: a copy of `a.ctx` with its own facts (E1, A3.3). */
	private termsCtx(
		a: IAttempt,
		parent: IAssetConversionParent
	): IAssetConversionTermsContext {
		return { ...this.ctxCopy(a), facts: this.facts(a.id, parent) };
	}

	private context(
		a: IAttempt,
		parent: IAssetConversionParent
	): Omit<IAssetConversionContext, 'attempt'> {
		return {
			channelId: a.id,
			peer: a.peer,
			isInitiator: a.initiator,
			isOpener: parent.opener,
			parent: {
				txid: parent.txid,
				outputIndex: parent.outputIndex,
				stateNumber: parent.height.toString(),
				type: parent.type,
				channelType: parent.channelType
			},
			direction: directionOf(parent),
			...(a.replaces && { replaces: this.replacedContext(a) })
		};
	}

	/** The replaced candidate as the host knows it (#2241). */
	private replacedContext(
		a: IAttempt
	): NonNullable<IAssetConversionContext['replaces']> {
		const e = this.released.get(a.id);
		if (!e?.funding || e.digest !== a.replaces!.digest)
			throw new Error(X.different);
		return {
			attempt: Buffer.from(e.funding.attempt, 'hex'),
			finalDigest: e.digest,
			candidateTxid: e.candidate,
			candidate: Transaction.fromHex(e.funding.unsigned)
		};
	}

	/** Allocate and derive this side's candidate funding key, or fail the attempt. */
	private fundingKey(a: IAttempt): Buffer | undefined {
		const { storage, root } = this.runtime!;
		try {
			const index = storage.allocateFinalChannelKeyIndex(1);
			a.keyIndex = index;
			return deriveChannelKeys(root, 1, index).channelBasepoints.fundingPubkey;
		} catch {
			this.fail(a, KEY_FAILED);
			return undefined;
		}
	}

	private conversion(a: IAttempt): { termsDigest: Buffer; targetType: Buffer } {
		return {
			termsDigest: Buffer.from(a.digest!),
			targetType: Buffer.from(a.terms!.targetType, 'hex')
		};
	}

	private channelId(a: IAttempt): Buffer {
		return Buffer.from(a.id, 'hex');
	}

	private stfu(
		a: IAttempt,
		initiator: boolean
	): { channelId: Buffer; initiator: boolean } {
		return { channelId: this.channelId(a), initiator };
	}

	/** The types the attempt receives in its state. */
	private owns(a: IAttempt, type: number, payload: Buffer): boolean {
		if (SIGNING.has(a.state))
			return (
				SIGNING_TYPES.has(type) ||
				(type === M.COMMITMENT_SIGNED && this.namesCandidate(a, payload))
			);
		// An aborting signing attempt drops its construction messages and its
		// candidate's commitment_signed (W1).
		if (
			a.state === 'aborting' &&
			a.signing &&
			(CONSTRUCTION.has(type) ||
				(type === M.COMMITMENT_SIGNED && this.namesCandidate(a, payload)))
		)
			return true;
		switch (a.state) {
			case 'announced':
			case 'accepted':
				return type === M.STFU;
			case 'draining':
				return type === M.STFU || type === M.TX_ABORT;
			case 'quiescing':
			case 'init-sent':
			case 'quiesced':
			case 'laid-out':
			case 'aborting':
				return (
					type === M.STFU ||
					type === M.SPLICE ||
					type === M.SPLICE_ACK ||
					type === M.TX_ABORT
				);
			default:
				return false;
		}
	}

	private send(a: IAttempt, type: number, payload: Buffer): void {
		this.deps.send(a.peer, type, payload);
	}

	private sendAbort(a: IAttempt, text: string): void {
		a.abortSent = true;
		this.send(
			a,
			M.TX_ABORT,
			encodeTxAbortMessage({
				channelId: this.channelId(a),
				data: Buffer.from(text, 'utf8')
			})
		);
	}

	/** The conversion_terms object: the nonce, then the terms bytes. */
	private sendTerms(a: IAttempt): void {
		this.sendObject(a, 'conversion_terms', Buffer.concat([a.nonce!, a.bytes!]));
	}

	/** The local proposal as this side's layout. */
	private sendLayout(a: IAttempt): void {
		this.sendObject(a, 'layout', a.proposal!);
		a.layoutSent = true;
	}

	private sendLayoutAck(a: IAttempt): void {
		this.sendFrame(a, {
			phase: 'layout_ack',
			attempt: a.attempt!,
			digest: a.agreement!,
			total: 0,
			offset: 0,
			bytes: Buffer.alloc(0)
		});
	}

	private sendObject(
		a: IAttempt,
		phase: 'conversion_terms' | 'layout',
		bytes: Buffer
	): void {
		const digest = sha256(bytes);
		for (let offset = 0; offset < bytes.length; offset += ASSET_OPEN_CHUNK_SIZE)
			this.sendFrame(a, {
				phase,
				attempt: a.attempt!,
				digest,
				total: bytes.length,
				offset,
				bytes: bytes.subarray(offset, offset + ASSET_OPEN_CHUNK_SIZE)
			});
	}

	private sendFrame(a: IAttempt, frame: IAssetOpenFrame): void {
		this.deps.send(
			a.peer,
			BEIGNET_CUSTOM_MESSAGE_TYPE,
			encodeCustomMessage(
				BeignetCustomSubtype.ASSET_SPLICE,
				encodeAssetOpenFrame(frame)
			)
		);
	}

	/** An accept, or a decline carrying `reason`. */
	private sendReply(
		peer: string,
		attempt: Buffer,
		digest: Buffer,
		reason?: string
	): void {
		let bytes = Buffer.of(0);
		if (reason !== undefined) {
			let text: Buffer;
			try {
				text = encodeBolt1String(reason, 'conversion_reply reason');
			} catch {
				text = Buffer.from(declineReason(Buffer.from(reason, 'utf8')), 'utf8');
			}
			bytes = Buffer.concat([Buffer.of(1), text.subarray(0, REASON_LIMIT)]);
		}
		this.deps.send(
			peer,
			BEIGNET_CUSTOM_MESSAGE_TYPE,
			encodeCustomMessage(
				BeignetCustomSubtype.ASSET_SPLICE,
				encodeAssetOpenFrame({
					phase: 'conversion_reply',
					attempt,
					digest,
					total: bytes.length,
					offset: 0,
					bytes
				})
			)
		);
	}

	/** A host call, made at once, under the 15 second bound. */
	private async hostCall<V>(
		call: () => V | Promise<V>
	): Promise<{ ok: true; value: V } | { ok: false; error?: string }> {
		let answer: Promise<V>;
		try {
			answer = Promise.resolve(call());
		} catch (error) {
			return { ok: false, error: message(error) };
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		const bound = new Promise<{ ok: false }>((done) => {
			timer = setTimeout(() => done({ ok: false }), HOST_BOUND_MS);
			unref(timer);
		});
		try {
			return await Promise.race([
				answer.then((value) => ({ ok: true as const, value })),
				bound
			]);
		} catch (error) {
			return { ok: false, error: message(error) };
		} finally {
			if (timer) clearTimeout(timer);
		}
	}
}
