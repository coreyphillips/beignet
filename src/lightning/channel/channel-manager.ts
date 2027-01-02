import {
	AssetSpliceUpdateTransport,
	completeAssetSpliceRecoveryHost,
	hasAssetUpdateHost,
	OUTSIDE_STORED_OPENING,
	type IAssetUpdateShutdown
} from './asset-splice-update-transport';
import {
	ASSET_CLOSE_TEXTS,
	AssetCloseTransport,
	type IAssetClosePorts
} from './asset-close-transport';
import { completeAssetCloseHost } from './asset-close-provider';
import { assetCloseNegotiated } from '../features/asset-close';
import { assetConversionNegotiated } from '../features/asset-conversion';
import {
	channelTypeRecordsOf,
	fundingOutpoint,
	currentKindOf,
	type IFinalChannelTypeRecord
} from '../storage/final-channel-type';
import {
	readUpdateHtlc,
	releasedAssetUpdateFunding
} from './asset-splice-update-ledger';
import { publishableAssetSpliceEvidence } from '../storage/asset-splice-exit-proofs';
import type {
	AssetUpdateChange,
	IAssetUpdateAmount
} from './asset-splice-update-provider';
import {
	ASSET_UPDATE_OUTBOX_TEXTS,
	assetUpdateExitDue,
	assetUpdateUnofferedDue,
	type AssetUpdateOutboxChange,
	type IAssetUpdateDelivery,
	type IAssetUpdateOutcome,
	type IAssetUpdatePaymentsPort
} from './asset-splice-update-outbox';
import {
	assetUpdateChannelView,
	assetUpdateOfferedEnd,
	assetUpdateOutbox,
	assetUpdateReceivedHtlc,
	assetUpdateTakenBefore
} from '../storage/asset-update-outbox';
import {
	ownRefusedAt,
	rememberedAssetUpdate
} from '../storage/asset-update-history';
import { isWhole } from '../storage/asset-update-given-up';
import { BeignetCustomSubtype } from '../message/custom';
import {
	AssetSpliceTransport,
	completeAssetSpliceHost,
	type IStartAssetSplice
} from './asset-splice-transport';
import { assetSpliceNegotiated } from '../features/asset-splice';
import { assetSplicePaymentsNegotiated } from '../features/asset-splice-payments';
import {
	AssetSpliceConfirmationCoordinator,
	type AssetSpliceInclusionLookup,
	type AssetSpliceParentLookup
} from './asset-splice-confirmation';
import { finalHtlcLimits } from './final-commitment-reserve';
import { offeredFeerateRefusal, type IFinalFeerate } from './final-feerates';
import {
	FinalDeadlineWaits,
	WAITS_AHEAD,
	type IFinalDeadlinePayment
} from './final-deadline-waits';
import { FinalExitWaits, type FinalExitWait } from './final-exit-waits';
import { FinalQuiet } from './final-quiet';
import {
	FinalCloses,
	type IFinalClose,
	type IFinalClosePayout
} from './final-closes';
import {
	finalEndings,
	finalResends,
	requestedExit,
	type ContainedRead,
	type IFinalFundingRead
} from './final-resend';
import { finalFundingSpends } from './final-funding-spends';
import {
	AssetOpeningCoordinator,
	completeAssetOpeningHost
} from './asset-opening-coordinator';
import {
	isAssetOpeningType,
	ASSET_OPENING_TYPE_HEX,
	ASSET_SPLICE_RECOVERY_TYPE_HEX
} from '../features/asset-opening';
import { releasedFinalSpliceFunding } from './final-splice-state';
import { FinalSpliceTransport } from './final-splice-transport';
import type { FinalSplicePlan } from './final-splice-session';
import type { IFinalFundingReference } from './final-splice-candidate';
import {
	finalCapacityRefusal,
	finalChannelKeys,
	finalChannelRoom,
	finalNetworkOf,
	mostAssetPayments,
	underMainnetRules
} from '../storage/final-wallet-network';
import { InteractiveTxState } from '../interactive-tx/types';
import { v2ReserveWeKeep, v2ReserveWeEnforce } from './htlc-policy';
import type { SqliteStorage } from '../storage/sqlite-storage';
import type { ForwardingRow } from '../storage/types';
import type { IFinalOpeningRuntime } from './final-opening-runtime';
import {
	FinalUpdateDataLossError,
	type IFinalUpdateLimits
} from '../storage/final-channel-updates';
import { finalDataLoss, finalUnproven } from '../storage/final-data-loss';
import { isFinalCommitmentUpdate } from './final-commitment-transport';
import {
	ASSET_CONVERSION_BUMP_TEXTS,
	ASSET_CONVERSION_CANCEL_TEXTS,
	ASSET_CONVERSION_FUNDING_TEXTS,
	ASSET_CONVERSION_START_TEXTS,
	AssetConversionTransport,
	completeAssetConversionHost,
	type ConversionRevertKind,
	type IConversionRevertRefusal,
	type IReleasedConversionExit
} from './asset-conversion-transport';
import type {
	IConversionBumpResult,
	IConversionCancelResult,
	IConversionStartResult
} from './asset-opening-provider';
import {
	CONVERSION_LOCK_TEXTS,
	ConversionLockCoordinator,
	type ConversionInclusionLookup
} from './asset-conversion-lock';
import {
	AssetConversionConflict,
	bindConversionConflict,
	conversionChainOf,
	type IConversionConflictView
} from './asset-conversion-conflict';
import {
	finalBranchReaders,
	type IConversionConflict,
	type IFinalBranchReaders,
	type IFinalChannelFunding,
	type IFinalFundingSource,
	type IFundingInput,
	type IRevertedConversion
} from '../storage/final-branch-readers';
import {
	CONVERSION_PARENT_CLOSE_TEXTS,
	CONVERSION_REVERT_TEXTS,
	type IReleasedFinalConversion
} from '../storage/final-conversion-exits';
import { assetCloseUnitSats } from '../storage/asset-close';
import type { IFinalSimpleCloseState } from '../storage/final-simple-close';
import { recordsClaims } from '../chain/anchor-children';
import { claimsHoldCoins } from '../chain/asset-claim-holds';
import { endAnchorGroups } from '../chain/asset-anchor-child';
import {
	assetCloseAbandonedKey,
	assetCloseImportedKey,
	assetCloseRecoveredKey
} from '../chain/asset-close-recovery';
import {
	SPLICE_CONFLICT_DEPTH,
	type IFundingSpends
} from '../chain/chain-watcher';
import { hasCommitmentForm } from '../chain/later-commitment';
import { reportCurrent } from '../chain/report-tip';
import { ASSET_CONVERSION_TEXTS } from './asset-conversion-terms';
import type { IFinalOpeningMessage } from './final-opening-runtime';
import { FinalOpeningTransport } from './final-opening-transport';
import {
	disposableFinalTxComplete,
	enrollFinalNegotiation,
	isFinalNegotiation,
	isAssetNegotiation,
	snapshotFinalOpening
} from './final-opening-negotiation';
import { recordPeerTxComplete } from '../storage/final-opening-nonces';
/**
 * BOLT 2: Channel Manager.
 *
 * Glue layer that maps PeerManager messages to Channel instances,
 * handling multiplexing and dispatch. Bridges the transport-agnostic
 * Channel state machine to the actual transport layer.
 */

import {
	auxiliaryMaxHtlcs,
	auxiliaryProviderError,
	copyAuxiliaryCommitment
} from './auxiliary';
import type { IAuxiliaryHtlcDecision } from './auxiliary';
import { AuxiliaryOpenError } from './auxiliary-guard';
import { holdAuxiliaryRevokedView } from './auxiliary-revoked';
import { classifyCommitmentTx } from '../chain/output-resolver';
import { applyAuxiliaryClose } from './auxiliary-close';
import { auxiliaryChannelOpens, assetSplicePayments } from './auxiliary-switch';
import type { CustomRecords } from '../message/custom-records';
import { TypedEmitter } from '../../utils/typed-emitter';
import { txidToDisplayHex, type TxidHex } from '../../utils/identifiers';
import type { ChannelManagerEvents } from './events';
import { randomBytes, sha256 } from '../crypto/provider';
import { MessageType } from '../message/types';
import {
	decodeOpenChannelMessage,
	decodeAcceptChannelMessage
} from '../message/channel-open';
import {
	decodeFundingCreatedMessage,
	decodeFundingSignedMessage,
	decodeChannelReadyMessage
} from '../message/channel-funding';
import {
	encodeUpdateAddHtlcMessage,
	encodeUpdateFailHtlcMessage,
	encodeUpdateFulfillHtlcMessage,
	encodeUpdateFailMalformedHtlcMessage,
	decodeUpdateAddHtlcMessage,
	decodeUpdateFulfillHtlcMessage,
	decodeUpdateFailHtlcMessage,
	decodeUpdateFailMalformedHtlcMessage,
	decodeUpdateFeeMessage,
	encodeUpdateFeeMessage,
	decodeUpdateBlockheightMessage
} from '../message/channel-update';
import {
	decodeCommitmentSignedMessage,
	decodeRevokeAndAckMessage
} from '../message/channel-commitment';
import type { IClosingCompleteMessage } from '../message/channel-close';
import {
	decodeShutdownMessage,
	encodeShutdownMessage,
	decodeClosingSignedMessage,
	decodeClosingCompleteMessage,
	decodeClosingSigMessage,
	ClosingSigVariant
} from '../message/channel-close';
import {
	canScopeWireError,
	decodeErrorMessage,
	encodeErrorMessage,
	getErrorText
} from '../message/error';
import { decodeChannelReestablishMessage } from '../message/channel-reestablish';
import { decodeStfuMessage } from '../message/stfu';
import { normalizeHexPubkey } from '../validation';
import {
	decodeSpliceMessage,
	decodeSpliceAckMessage,
	decodeSpliceLockedMessage,
	decodeStartBatchMessage
} from '../message/splice';
import type {
	ChannelAction,
	IBroadcastTxAction,
	IChannelPersistence,
	IChannelPersistOutbox,
	IChannelPersistResult,
	IErrorAction,
	ISendMessageAction,
	IWireDurabilityBarrier
} from './channel-actions';
import {
	ChannelActionType,
	ChannelErrorCode,
	QUORUM_BARRIER_MESSAGE_TYPES,
	RETRANSMITTABLE_MESSAGE_TYPES,
	SUPERSEDED_ON_REVOKE_MESSAGE_TYPES
} from './channel-actions';
import * as bitcoin from 'bitcoinjs-lib';
import { noDeadlineSpendMayAsk } from './fixed-output-reserve';
import { ChainMonitor } from '../chain/chain-monitor';
import type {
	ChainAction,
	IFeeBumpAndBroadcastChainAction,
	IFundingSpendScan,
	SpendCheck
} from '../chain/types';
import {
	ChainActionType,
	CommitmentType,
	IRREVOCABLE_DEPTH,
	MonitorState,
	OutputStatus,
	OutputType,
	FIXED_OUTPUT_FEE_TIMING,
	fixedOutputFeeWaitMakesDeadline,
	fixedOutputHtlcFeeActionId,
	parseFixedOutputHtlcFeeActionId,
	satPerVbyteToSatPerKw
} from '../chain/types';

import {
	attachFeeInputsToZeroFeeHtlcTx,
	buildAnchorCpfpTx
} from '../chain/sweep';
import {
	ANCHOR_OUTPUT_VALUE,
	buildAnchorOutput,
	buildAnchorScript
} from '../script/anchor';
import { finalCloseParts, type IFinalClosePass } from '../chain/final-close';
import type { IFinalOutputClaim } from '../chain/final-output-claims';
import type {
	IFundingProvider,
	IChannelInfo,
	ICloseStatus
} from '../node/types';
import {
	finalOpeningWalletOutpoints,
	type IFinalOpeningCandidate
} from '../storage/final-opening-candidate';
import {
	canSelectDualFundingInputs,
	releaseInputPledgesBestEffort,
	selectDualFundingContribution,
	verifyDirectedSelection
} from '../node/funding-selection';
import type { IDualFundingSelection } from '../node/funding-selection';
import type { ISigner, SignerFactory } from '../keys/signer';
import { ChannelSigner } from '../keys/signer';
import {
	signRemoteCommitment,
	signRemoteCommitmentPartial,
	signRemoteHtlcSignaturesTaproot
} from './commitment-builder';
import { generateNonce, type SessionKey } from '../crypto/musig';
import {
	taprootCommitmentSighash,
	startCommitmentSigningSession,
	verifyPartialCommitmentSig,
	aggregateCommitmentSig
} from './commitment-musig';
import {
	createTaprootFundingScript,
	buildTaprootKeySpendWitness
} from '../script/funding-taproot';
import { buildTaprootAnchorOutput } from '../script/commitment-taproot';
import { ecc } from '../../utils/ecc';
import type {
	IForceCloseChainFacts,
	ISpliceWalletInput,
	ITaprootClosingCache
} from './channel';
import { Channel } from './channel';
import type {
	IEarlierSignatureExport,
	IEarlierSignatureOperatorValues
} from './earlier-signature';
import {
	EARLIER_SIGNATURE_IMPORT_REFUSED,
	readEarlierSignatureImport
} from './earlier-signature';
import { fundingConflictReason } from './channel-helpers';
import type {
	IAuxiliaryCommitmentData,
	IAuxiliaryOpeningCsvState
} from './auxiliary';
import {
	auxiliaryCsvPolicyError,
	createAuxiliaryOpeningCsvPolicy
} from './auxiliary-csv';
import type {
	IAuxiliaryChannelConfig,
	IAuxiliaryChannelHtlc,
	IAuxiliaryChannelInfo,
	IAuxiliaryFundingDescriptor
} from './auxiliary-funding';
import {
	MAX_AUXILIARY_FUNDING_DATA_BYTES,
	applyAuxiliaryFunding,
	assetTypeChannelConfig,
	auxiliaryCarrierError,
	auxiliaryDustLimit,
	validateAuxiliaryFunding
} from './auxiliary-funding';
import type { ChannelCloseReason, IChannelState } from './channel-state';
import { createOpenerState, createAcceptorState } from './channel-state';
import {
	assertLegacyCommitmentProfile,
	isFinalTaprootTypeHex
} from './commitment-profile';
import {
	deriveChannelId,
	deriveV2TemporaryChannelId,
	isValidShutdownScript
} from './validation';
import type {
	IChannelConfig,
	ChannelResult,
	IHtlcForwardTerms,
	IHtlcEntry
} from './types';
import {
	DEFAULT_CHANNEL_CONFIG,
	ChannelState,
	ChannelRole,
	HtlcDirection,
	HtlcState,
	hasScidAliasChannelType,
	isAnchorChannel,
	isTaprootChannel,
	finalTaprootOpenRefusal,
	hasSimpleTaprootBit,
	scidAliasAnnounceRefusal,
	validateV2ChannelType,
	MAX_FUNDING_SATOSHIS,
	MAX_WUMBO_FUNDING_SATOSHIS,
	isOverlayChannel,
	isFixedAssetHtlcChannel,
	sameForwardTerms
} from './types';
import type { IChannelBasepoints } from '../keys/derivation';
import {
	perCommitmentPointFromSecret,
	derivePublicKey,
	derivePrivateKey
} from '../keys/derivation';
import { getPublicKey } from '../crypto/ecdh';
import { generateFromSeed } from '../keys/shachain';
import type { PeerManager } from '../transport/peer-manager';
import { PeerError, PeerErrorCode } from '../transport/peer-manager';
import { ZeroConfManager } from './zero-conf';
import {
	encodeOpenChannel2Message,
	encodeAcceptChannel2Message,
	decodeOpenChannel2Message,
	decodeAcceptChannel2Message
} from '../message/dual-funding';
import type { ITxAddInputMessage } from '../message/interactive-tx';
import {
	decodeTxAddInputMessage,
	decodeTxAddOutputMessage,
	decodeTxRemoveInputMessage,
	decodeTxRemoveOutputMessage,
	decodeTxCompleteMessage,
	decodeTxSignaturesMessage,
	decodeTxInitRbfMessage,
	decodeTxAckRbfMessage,
	decodeTxAbortMessage
} from '../message/interactive-tx';
import type { DualFundingSession, IDualFundingParams } from './dual-funding';
import { DualFundingState } from './dual-funding';
import type { ILeaseRates } from '../gossip/types';
import {
	LEASE_DURATION_BLOCKS,
	signWillFund,
	verifyWillFund
} from './liquidity-ads';
import { decodeAnnouncementSignaturesMessage } from '../gossip/messages';
import { Feature, FeatureFlags } from '../features/flags';
import { sign as signWithNodeKey } from '../crypto/ecdh';
import { decodeFforHeader } from '../ffor/messages';
import type {
	IFforSettlePolicy,
	FforSlotState,
	IFforBookEntry,
	IFforEpochRecord
} from '../ffor/types';
import {
	FF_ACTIVATION_TIMEOUT_MS,
	FforAbortReason,
	FforState,
	isFforConcurrentVersion
} from '../ffor/types';
import type { IFforWitnessProvision } from '../ffor/witness-types';
import type { IFforVoucherArchive } from '../ffor/voucher-archive';

/**
 * The outpoints a raw transaction spends, txid in display-order hex (the
 * form the funding provider keys its pledges by). Unreadable hex cannot
 * name a pledge, so it maps to no outpoints; the pledge TTL covers it.
 */
export function txInputOutpoints(
	txHex: string
): Array<{ txid: string; vout: number }> {
	try {
		return bitcoin.Transaction.fromHex(txHex).ins.map((input) => ({
			txid: Buffer.from(input.hash).reverse().toString('hex'),
			vout: input.index
		}));
	} catch {
		return [];
	}
}

/** Per-channel key set returned by the channel key deriver callback. */
export interface IPerChannelKeys {
	fundingPrivkey: Buffer;
	basepoints: IChannelBasepoints;
	perCommitmentSeed: Buffer;
	htlcBasepointSecret?: Buffer;
	revocationBasepointSecret?: Buffer;
	paymentBasepointSecret?: Buffer;
	delayedPaymentBasepointSecret?: Buffer;
}

/** A batch suffix parked behind the quorum barrier (Recovery 5.8). */
interface IHeldBatch {
	actions: ChannelAction[];
	/** Index in `actions` the held run resumes from. */
	from: number;
	/** The journal frame the batch's persist landed in. */
	frameSequence: bigint | null;
	/**
	 * The held suffix carries a message the barrier gates, so it may not be
	 * dispatched until `frameSequence` is quorum durable.
	 *
	 * False for a batch queued purely to preserve wire ORDER behind one that
	 * does. Those carry no frame of their own, and putting them to the barrier
	 * anyway would refuse a shutdown, a closing_signed round or an stfu for
	 * doing nothing that needs durability. They wait for their turn, not for a
	 * receipt.
	 */
	requiresDurability: boolean;
	/** Outbox rows to mark sent once the bytes actually leave. */
	outboxIds: Array<number | null>;
}

/** Observable progress through one synchronous action dispatch. */
interface IActionDispatchProgress {
	/** Action currently being attempted, or -1 before dispatch starts. */
	index: number;
	/** Last action that returned normally, or -1 when none completed. */
	completedIndex: number;
	/** Wire message types whose transport call was attempted. */
	attemptedMessageTypes: Set<number>;
	/** A failed persist withheld one or more wire effects. */
	sendsWithheld: boolean;
	/**
	 * One or more sends were parked behind the quorum durability barrier, or
	 * dropped for want of frame attribution, instead of reaching the transport.
	 * Kept apart from `sendsWithheld` because the two have opposite dispositions
	 * here: a withheld batch committed nothing, while a held one committed its
	 * state and is waiting for a receipt that may still be refused.
	 */
	sendsHeld: boolean;
}

function newDispatchProgress(): IActionDispatchProgress {
	return {
		index: -1,
		completedIndex: -1,
		attemptedMessageTypes: new Set<number>(),
		sendsWithheld: false,
		sendsHeld: false
	};
}

/** One run of a batch through `_dispatchActions`, and what it has learned. */
interface IDispatchContext {
	peerPubkey: string;
	channel: Channel;
	actions: ChannelAction[];
	/**
	 * What the batch's persist authorizes, or null when its answer gates
	 * nothing (no permanent channel id yet, or a run with no persist ahead).
	 */
	outbox: IChannelPersistOutbox | null;
	/** The persistence's answer for an `outbox`, once the persist ran. */
	persisted: IChannelPersistResult | null;
	/**
	 * The channel id the batch started under. The barrier queue and the
	 * withheld-send record are keyed by it, whatever a nested dispatch does
	 * to the channel meanwhile.
	 */
	channelIdHex: string | null;
	/** Index the run starts from; a held suffix resumes past its persist. */
	startIndex: number;
	/** The batch's one persist already ran before this run started. */
	persistAlreadySeen: boolean;
	/**
	 * Nothing the persist authorized may leave: it failed, or the suffix is
	 * being run for its internal effects only.
	 */
	sendsBlocked: boolean;
	/**
	 * A live batch, whose persist may park its remainder behind the quorum
	 * barrier. A resumed or terminal run is never held again.
	 */
	holdable: boolean;
	progress?: IActionDispatchProgress;
}

/** Why a new channel is refused once the recovery namespace is finished. */
const NAMESPACE_LOST_REFUSAL =
	'recovery: this namespace lost its guardian backfill, so a new channel ' +
	'could never be proven durable; close the existing channels and provision ' +
	'a new namespace';

/**
 * What a fenced inbound open is told on the wire (issue #906 review).
 *
 * The fence's own reason names our recovery state: a capsule restore that
 * has not resolved, a chain tip we do not know yet. Put verbatim in a BOLT 1
 * error it tells the counterparty exactly when our channel state is least
 * certain, which is an invitation nobody needs to send. The peer only has to
 * learn that this open was refused and that retrying later is worth its
 * while; the reason stays local, on the 'error' event every refusal already
 * emits, where the operator and the daemon's log can read it.
 */
const NEW_CHANNEL_FENCE_WIRE_REASON = 'new channels are temporarily refused';
/** #2187 Step 6c2 (section 5): the conversion's two payment preconditions. */
const CONVERSION_PAYMENTS_TEXTS = {
	/** T5. */
	round: 'Asset conversion requires no asset update round in progress',
	/** T6. */
	owed: 'Asset conversion requires no settle or fail owed upstream for a forward over the channel'
} as const;
/**
 * #2187 Step 6d (2.3): a final channel whose observed close is this deep is
 * closed, the depth every end of the private splice profile uses.
 */
const FINAL_CLOSED_DEPTH = 6;
/** The states of a final channel that signs no further commitment. */
const FINAL_ENDING: ReadonlySet<ChannelState> = new Set([
	ChannelState.SHUTTING_DOWN,
	ChannelState.NEGOTIATING_CLOSING,
	ChannelState.CLOSED,
	ChannelState.FORCE_CLOSED,
	ChannelState.ERRORED
]);

/** The address of a script on the network of `holder`, if it has one. */
function addressOf(script: Buffer, holder: object): string | undefined {
	const { addresses } = finalNetworkOf(holder);
	try {
		return bitcoin.address.fromOutputScript(script, addresses);
	} catch {
		return undefined;
	}
}

/** One channel's held batches, released strictly in order. */
interface IBarrierQueue {
	peerPubkey: string;
	channel: Channel;
	batches: IHeldBatch[];
}

/** How long the host may take to validate one step of an asset opening. */
const AUXILIARY_FUNDING_GATE_TIMEOUT_MS = 120_000;
/** The most asset opening steps that may wait on the host at once. */
const MAX_AUXILIARY_FUNDING_GATES = 64;
/** #2187 Step 6d (1.2, T1): the drained stop's fee round could not start. */
const DRAIN_ROUND_TEXT =
	"Drained stop could not move past this side's asset update record: ";

/**
 * A failure of the host's own callbacks, or of what they returned, while an
 * inbound asset opening is judged. Kept apart from the node's own refusals
 * because its text is never sent to a peer.
 */
class AuxiliaryHostError extends Error {
	constructor(cause: unknown) {
		super(cause instanceof Error ? cause.message : String(cause));
		this.name = 'AuxiliaryHostError';
	}
}

/** Run one host callback, marking whatever it throws as the host's. */
function askAuxiliaryHost<T>(ask: () => T): T {
	try {
		return ask();
	} catch (err) {
		throw err instanceof AuxiliaryHostError ? err : new AuxiliaryHostError(err);
	}
}

export interface IChannelManagerConfig {
	/** Available only on the specifically enrolled final wallet daemon. */
	finalOpening?: IFinalOpeningRuntime;
	getFinalPreviousTransaction?: (displayTxid: string) => Promise<Buffer>;
	finalOpeningNegotiated?: (peerPubkey: string, channelType: Buffer) => boolean;
	/**
	 * Set for a conversion wallet under mainnet's rules without a host: the
	 * only peers a plain final channel opens with, by either side.
	 */
	finalChannelPeers?: ReadonlySet<string>;
	/**
	 * Where each batch's PERSIST_STATE commits before the sends it authorizes
	 * leave (Recovery Protocol 5.1). Required, and the constructor throws
	 * without it: the answer `persist` returns is the only thing that releases
	 * those sends. LightningNode supplies one backed by its storage.
	 */
	persistence: IChannelPersistence;
	/**
	 * Whether the monitor row of a channel, as the last `monitor:updated`
	 * announced it, is stored. Asked before a spend of the units of an asset
	 * channel is broadcast, and only then: without an answer of true such a
	 * spend does not leave. LightningNode supplies one backed by its storage.
	 */
	isMonitorPersisted?: (channelIdHex: string) => boolean;
	/**
	 * The height at which money is lost where a payment on a final channel is
	 * not decided by then: its own time limit if this side receives it, that of
	 * the payment it goes on if this side forwards it, the ceiling that it was
	 * sent with if there is one, Infinity where that is not known. Null for any
	 * other one that this side sent for itself. Given, this side's exit for a
	 * time limit waits for the word of the peer (`FinalDeadlineWaits`).
	 */
	finalPaymentLimit?: (
		channelId: string,
		payment: IFinalDeadlinePayment
	) => number | null;
	/**
	 * The view of one revoked commitment of an asset channel, from the
	 * storage's store of revoked views. Asked when a revoked commitment of
	 * an asset channel is seen on the chain and its view has left memory.
	 * LightningNode supplies one backed by its storage.
	 */
	loadAuxiliaryRevokedCommitment?: (
		channelIdHex: string,
		commitmentNumber: bigint
	) => IAuxiliaryCommitmentData | null | undefined;
	/**
	 * Asset channel support (issue #2093). Unset, the manager opens and
	 * accepts ordinary channels only and none of the asset code runs.
	 */
	auxiliaryChannels?: IAuxiliaryChannelConfig;
	/**
	 * Set while this node accepts no asset channel (issue #2093): an
	 * incoming asset open is refused with it before the host is asked.
	 */
	auxiliaryOpenRefusal?: Error;
	/**
	 * Issue #2098, step 6: asked at each incoming asset open, after
	 * auxiliaryOpenRefusal: a refusal of the node's own when its fee policy
	 * cannot cover the HTLCs a channel of its bound may hold on the chain.
	 */
	auxiliaryOpenFeeRefusal?: () => Error | undefined;
	/**
	 * What a peer advertised in its init, for the asset channel checks. A
	 * node always supplies this, and with it an asset opening is refused
	 * whenever the peer's features, or this node's own, cannot be read. A
	 * manager driven without a node falls back to its peer manager, and
	 * with neither (tests and in-process harnesses that exchange no init)
	 * has nothing to consult.
	 */
	auxiliaryPeerFeatures?(peerPubkey: string): FeatureFlags | undefined;
	zeroReserve?: import('./zero-reserve').IZeroReserveConfig;
	/** Durable book lookup supplied by the node's voucher custody index. */
	fforVoucherLookup?: (paymentHash: string) => IFforVoucherArchive | undefined;
	localConfig?: IChannelConfig;
	localBasepoints: IChannelBasepoints;
	localPerCommitmentSeed: Buffer;
	localFundingPrivkey: Buffer;
	/** HTLC basepoint secret for signing HTLC second-level transactions */
	htlcBasepointSecret?: Buffer;
	/** Revocation basepoint secret for penalty sweeps */
	revocationBasepointSecret?: Buffer;
	/** Payment basepoint secret for to_remote claims */
	paymentBasepointSecret?: Buffer;
	/** Delayed payment basepoint secret for to_local claims */
	delayedPaymentBasepointSecret?: Buffer;
	/** Prefer anchor channels (option_anchors_zero_fee_htlc_tx) */
	preferAnchors?: boolean;
	/**
	 * Propose simple taproot channels (option_taproot). MuSig2 funding and
	 * commitment signing (deterministic verification nonces) are fully wired;
	 * the complete lifecycle is validated against LND on regtest. Off by
	 * default because the feature bit is still in staging upstream (180/181).
	 */
	preferTaproot?: boolean;
	/**
	 * Quorum durability barrier (docs/RECOVERY-PROTOCOL.md 5.8, Phase 6).
	 * Absent, or present but not enforcing, leaves dispatch entirely
	 * synchronous. When enforcing, a batch carrying a barrier-class message
	 * holds the rest of its actions until the journal frame behind it has
	 * reached a quorum of guardians.
	 */
	durabilityBarrier?: IWireDurabilityBarrier;
	/** Chain hash for open_channel messages (defaults to Bitcoin mainnet) */
	chainHash?: Buffer;
	/** Node identity private key (for announcements) */
	nodePrivateKey?: Buffer;
	/**
	 * Per-channel key derivation callback. If provided, each new channel gets
	 * unique keys. MUST be pure and deterministic: an index has to answer
	 * with the same material every time, since basepoints are committed to on
	 * chain while signing secrets are re-derived at restart and recovery.
	 */
	channelKeyDeriver?: (channelIndex: number) => IPerChannelKeys;
	/**
	 * Record that `channelIndex` has been handed out (issue #917), called
	 * inside deriveKeysForNewChannel BEFORE the counter advances and before
	 * any key is derived from it, so the allocation is durable before
	 * anything carrying those keys (accept_channel, open_channel,
	 * funding_created, funding_signed) can leave the node.
	 *
	 * Until this existed, an index was recorded durably only when the
	 * channel ROW persisted, and an open killed between the wire and that
	 * row handed the same index to the next channel: the same funding key,
	 * the same basepoints and the same per-commitment seed the peer had
	 * already seen, which is the reuse #906 describes with the crash as its
	 * cause instead of a restore.
	 *
	 * MUST be synchronous and MUST throw if the allocation could not be made
	 * durable. A throw refuses the derivation with the counter untouched, so
	 * nothing is burned and nothing reaches the wire; returning normally is
	 * the promise that a restart will not hand this index out again. The
	 * implementation must be monotone: an index handed back by
	 * _releaseUnusedChannelIndex is NOT un-recorded, and a later, lower
	 * index must never lower the record. Unset, nothing is recorded and the
	 * pre-#917 behaviour stands (a node with no storage has no durability
	 * to add).
	 */
	onChannelIndexAllocated?: (channelIndex: number) => void;
	/** An original device can retain a higher index than a restored database. */
	allocateChannelKeyIndex?: (minimum: number) => number;
	/**
	 * Fence on brand-new channels (issue #906). Consulted by every path that
	 * would consume a fresh channel key index, the inbound acceptors
	 * included, and read anew each time. A non-null answer is the reason the
	 * open is refused with: as a throw for an outbound open, and locally on
	 * the 'error' event for an inbound one, whose peer gets a BOLT 1 error
	 * that says only that new channels are refused for now (the reason can
	 * name our recovery state, which is not the counterparty's business);
	 * no index is consumed either way. The daemon supplies it during active
	 * capsule auto-apply or a rebuild, and while its block height is zero.
	 * Idle or refused auto-apply permits opens at a nonzero height. Unset,
	 * every open is allowed exactly as before.
	 */
	newChannelsRefused?: () => string | null;
	/**
	 * Custom {@link ISigner} factory (e.g. a remote/external signer). When
	 * set, it replaces the internal ChannelSigner construction for every
	 * channel signer, keyed by the channel's key index (0 for node-level
	 * shared keys). The raw key Buffers in this config remain required for
	 * non-signer paths (sweeps, monitors); library-level injection only.
	 */
	signerFactory?: SignerFactory;
	/**
	 * Liquidity ads (bLIP-0051): when set, this node sells inbound liquidity at
	 * these rates — it answers a buyer's request_funds with a signed will_fund
	 * and contributes the requested funds as the acceptor.
	 */
	leaseRates?: ILeaseRates;
	/**
	 * Our own advertised init features. Used to gate per-peer feature-dependent
	 * behavior (e.g. option_simple_close) on BOTH sides having advertised it.
	 * When absent, feature-gated behavior stays on the legacy path.
	 */
	localFeatures?: FeatureFlags;
	/**
	 * option_wumbo (large_channels, bit 18): lift the 2^24 sat funding cap to
	 * MAX_WUMBO_FUNDING_SATOSHIS for peers that ALSO advertised the bit. Off by
	 * default: every open/accept/v2/splice keeps the BOLT 2 cap.
	 */
	largeChannels?: boolean;
	/**
	 * Live on-chain feerate (sat/kw) for cooperative closing transactions.
	 * Called at each closing entry point. Anchor channels pin the commitment
	 * feerate to the 253 sat/kw floor, so without this the closing fee is
	 * derived from that floor and spec peers reject the negotiation as below
	 * their minimum acceptable fee. When absent (or returning undefined) the
	 * channel falls back to its commitment feerate.
	 */
	getClosingFeeratePerKw?: () => number | undefined;
	/**
	 * Optional chain-backed, best-effort verification of a v2 peer's
	 * tx_add_input prevout (issue #311). Every local prev_tx check is
	 * self-consistency over bytes the peer chose. Called fire-and-forget as
	 * peer inputs arrive; only 'spent-or-missing' (positive evidence the
	 * prevout was spent) aborts the negotiation, anything else proceeds
	 * (fail open; absence from a server's view is never conclusive, since
	 * BOLT 2 permits unconfirmed inputs). `txid` is internal byte order.
	 * Absent means no verification.
	 */
	verifyRemoteFundingInput?: (input: {
		txid: Buffer;
		vout: number;
		scriptPubKey: Buffer;
	}) => Promise<'unspent' | 'spent-or-missing' | 'unknown'>;
	/**
	 * Node-wide ceiling on the prev_tx bytes peers' tx_add_input messages may
	 * have live interactive-tx sessions retain, v2 opens and splices together
	 * (issue #1457). An input that would cross it fails its negotiation.
	 * Defaults to DEFAULT_MAX_RETAINED_PEER_PREVTX_BYTES.
	 */
	maxRetainedPeerPrevTxBytes?: number;
	/**
	 * Whether a durable channel row a restart could restore survives for
	 * this id (issue #311). Consulted before releasing the funding pledges
	 * of an abandoned v2 open: the node's channel:abandoned listener can
	 * leave a row untouched when the store cannot answer, and a restart
	 * would then resume an open whose inputs are no longer reserved.
	 * Implementations must answer true when unsure (a read failure keeps
	 * the pledge; the TTL is the backstop). Absent means no durable rows
	 * exist (no storage).
	 */
	hasResumableChannelRow?: (channelId: Buffer) => boolean;
	/**
	 * BOLT 2 quiescence watchdog window in ms (default 60_000): "MUST
	 * disconnect after 60 seconds of quiescence if the HTLCs are pending".
	 * Injectable so tests can shrink it.
	 */
	quiescenceTimeoutMs?: number;
	/**
	 * The local funding feerate estimate in sat/kw that an asset conversion's
	 * feerate floor starts from (#2151). Without it, or when it answers
	 * nothing, a conversion is refused.
	 */
	conversionFeerateEstimate?: () => Promise<number | null | undefined>;
	/**
	 * How long an inbound channel_reestablish naming a channel this node has
	 * NO record of is held before it is answered with the BOLT 1 error
	 * (docs/RECOVERY-PROTOCOL.md 5.7, issue #462). Absent or 0 keeps the
	 * historical conduct: the error goes out immediately.
	 *
	 * Set only by a node that may be an INCOMPLETE restore target, which
	 * today means peer-storage recovery mode: its database is deliberately
	 * empty until the operator applies a Recovery Capsule, and the capsule
	 * arrives in the same instant as the peer's reestablish, so erroring
	 * makes the peer force-close a channel the restore is about to resume.
	 * A peer waits indefinitely for an unanswered reestablish, but reads an
	 * error as a permanent failure, so holding is the recoverable direction.
	 *
	 * The hold covers the unknown-channel case ONLY. FORCE_CLOSED, CLOSED
	 * and ERRORED are channels this node does know about, and their answer
	 * is never deferred. The error is deferred, never dropped: one window
	 * per (peer, channel) per process, after which the peer gets exactly the
	 * reply it gets today.
	 */
	unknownChannelReestablishHoldMs?: number;
}

/**
 * Blocks to wait between re-CPFP attempts on a stuck anchor force-close commitment
 * package (matches the ChainMonitor sweep rebroadcast cadence).
 */
const COMMITMENT_CPFP_REBUMP_INTERVAL = 6;

/**
 * How long a raise, or a commitment CPFP re-bid, waits for the spend check
 * that comes before it (ChannelManager.setSpendCheck): a read that never
 * answers must not hold a raise back for good.
 */
const SPEND_CHECK_WAIT_MS = 60_000;

/**
 * Nothing on our commitment has to confirm by a deadline: no HTLC is on it.
 * Every HTLC stays in `htlcs` until its removal is committed by both sides,
 * so an empty map means none is on the commitment, and none can be added
 * once the channel is force closed.
 */
function commitmentHasNoDeadline(state: Readonly<IChannelState>): boolean {
	return state.htlcs.size === 0;
}

/**
 * The output a held spend of an asset channel's units spends, its first
 * input, which every form of that spend shares: a raise adds or replaces
 * only fee inputs after it. A transaction that cannot be read is kept by
 * its own bytes.
 */
function heldSpendOutput(tx: Buffer): string {
	try {
		const input = bitcoin.Transaction.fromBuffer(tx).ins[0];
		if (input) {
			return `${Buffer.from(input.hash).reverse().toString('hex')}:${
				input.index
			}`;
		}
	} catch {
		// Kept by its bytes below.
	}
	return tx.toString('hex');
}

// BOLT 7: a channel_announcement is not sent before its funding has this
// many confirmations.
const ANNOUNCEMENT_MIN_CONFIRMATIONS = 6;

/** BOLT 2: "MUST disconnect after 60 seconds of quiescence if the HTLCs are pending". */
const DEFAULT_QUIESCENCE_TIMEOUT_MS = 60_000;

/**
 * Ceiling on held unknown-channel reestablishes PER PEER (issue #462). A peer
 * streaming fabricated channel ids would otherwise buy a timer and a payload
 * buffer per id. Per peer rather than global so that spending it is always
 * self-inflicted: a peer that exhausts its own quota gets the immediate error
 * for its next id, and every other peer keeps a full quota of its own. Far
 * above any real topology (nodes rarely hold more than a handful of channels
 * with one peer), so a genuine restore never reaches it.
 *
 * Spent windows stay in the map and count toward this, so the ceiling bounds
 * windows granted per peer per process, not just windows open at once.
 */
const MAX_HELD_UNKNOWN_REESTABLISH_PER_PEER = 64;

/**
 * Ceiling across all peers, a memory backstop rather than a policy: the
 * per-peer quota is what protects honest peers, and this only bounds what a
 * flood of distinct peer identities can cost. Reaching it declines the hold,
 * which is the safe direction (it is what an unconfigured node does).
 */
const MAX_HELD_UNKNOWN_REESTABLISH = 1024;

/**
 * Ceiling on inbound opens one peer may hold unfunded at once (issues #1394,
 * #1456). Each costs a derived key set and a retained Channel, a v2 one an
 * interactive-tx session as well. A temporary one lives until disconnect and
 * a promoted one whose funding never appears for 2016 blocks, so a peer could
 * otherwise pile them up without bound.
 * Per peer only, so reaching it is always self-inflicted. LDK allows four
 * and counts unconfirmed channels the same way; an honest opener rarely has
 * more than one channel waiting on us or the chain.
 */
const MAX_PENDING_INBOUND_OPENS_PER_PEER = 4;

/**
 * Default ceiling on peer prev_tx bytes retained across every live
 * interactive-tx session (issue #1457). A memory backstop rather than a
 * policy: MAX_PEER_PREVTX_BYTES_PER_SESSION bounds one negotiation, and this
 * bounds many together, since channel peers bypass the inbound connection
 * cap. 32 full sessions, eight peers at their four-open quota.
 */
const DEFAULT_MAX_RETAINED_PEER_PREVTX_BYTES = 32 * 1024 * 1024;

/**
 * setTimeout turns anything past 2^31-1 ms into a 1 ms delay, which would
 * make an over-large hold window fire instantly and look like no hold at all.
 * Out-of-range windows decline the hold outright instead (issue #462).
 */
const MAX_UNKNOWN_REESTABLISH_HOLD_MS = 2_147_483_647;

/**
 * How long a channel_reestablish waits on the node's first chain read of the
 * channel's adopted zero-conf splices (issue #2248), counted from the peer's
 * connection. Past it the channel reestablishes as it always has.
 */
export const REESTABLISH_CHAIN_READ_WAIT_MS = 30_000;

/** BOLT 1 length-prefixes the error `data` field with a u16. */
const MAX_WIRE_ERROR_DATA_BYTES = 0xffff;

/**
 * Issue #906: how many channel key indices the chain-tip floor spaces per
 * block. A birth boot (no key-index row, no persisted floor) starts the next
 * index at tip * CHANNEL_INDEX_FLOOR_STRIDE rather than at the tip itself,
 * because a device can consume several indices between two blocks while the
 * floor advances only once. A refused open hands its index straight back
 * (see _releaseUnusedChannelIndex), so what counts against the budget is
 * opens this node ANSWERED: accepted ones, funded or abandoned, and its own
 * outbound attempts. The spacing budget is 128 of those per elapsed block,
 * and no allocation rate limit enforces it. Same-block restores and
 * allocations beyond that budget can still collide (see
 * _channelIndexTipFloor). The index is a hardened
 * BIP32 child in the default deriver, so it must stay under 0x7fffffff
 * (2^31 - 1, MAX_BIP32_DERIVATION_INDEX in backup/scb.ts): 0x7fffffff / 128
 * is 16,777,215 blocks, over 300 years of mainnet at ten minutes a block and
 * several times testnet3's storm-inflated height, so 128 times any plausible
 * tip stays under the limit; CHANNEL_INDEX_FLOOR_MAX clamps the product for
 * a height that is not plausible.
 */
export const CHANNEL_INDEX_FLOOR_STRIDE = 128;

/**
 * Issue #906: the ceiling on the floored value. The height the floor
 * multiplies is the chain backend's word, unvalidated, and the product must
 * stay a derivable hardened index: 0x7fffffff (2^31 - 1) is the last one,
 * and a height above 16,777,215 (0x7fffffff / 128, rounded down) would
 * carry the counter past it in one step, after which every derivation
 * throws. The ceiling stops 2^20 short of the limit, 0x7fffffff - 0x100000
 * = 0x7fefffff = 2,146,435,071, so a database clamped here still has
 * 1,048,576 indices to hand out before the deriver refuses. Heights up to
 * 16,769,023 (0x7fefffff / 128, rounded down) floor unclamped; no real
 * chain reaches that.
 */
export const CHANNEL_INDEX_FLOOR_MAX = 0x7fffffff - 2 ** 20;

/** The text of a thrown value. String() itself throws on an object with no prototype. */
function describeThrown(error: unknown): string {
	try {
		return String(error instanceof Error ? error.message : error);
	} catch {
		return 'something that could not be read';
	}
}

/** A refusal's message, and its code when the refusing arm set one. */
function refusalFields(action: IErrorAction): {
	error: string;
	code?: ChannelErrorCode;
} {
	return action.code
		? { error: action.message, code: action.code }
		: { error: action.message };
}

/**
 * `reason` as wire bytes, clamped to what the length prefix can carry.
 *
 * Not every reason is ours: abortPendingOpen quotes an IFundingProvider error
 * verbatim, so an embedder that throws more than 64 KiB of text would otherwise
 * take encodeErrorMessage down with it. Clamped rather than refused because the
 * peer is mid-negotiation: a truncated cancellation still frees it, while no
 * message at all leaves it parked on an open that will never answer.
 *
 * The cut backs off over any UTF-8 continuation bytes it orphaned, so the
 * operator at the far end never reads a split character.
 *
 * @param reason - Human-readable text for the peer's operator
 * @returns The data field, at most MAX_WIRE_ERROR_DATA_BYTES long
 */
function clampWireErrorData(reason: string): Buffer {
	const data = Buffer.from(reason, 'utf8');
	if (data.length <= MAX_WIRE_ERROR_DATA_BYTES) return data;
	let end = MAX_WIRE_ERROR_DATA_BYTES;
	while (end > 0 && (data[end] & 0xc0) === 0x80) end--;
	return data.subarray(0, end);
}

/**
 * The payload for a BOLT 1 error scoped to `channelId`, or null when this id
 * cannot carry one (canScopeWireError says which, and why).
 *
 * The manager-layer twin of Channel.wireErrorFor, returning a payload rather
 * than an action because some of the sites here hand it straight to
 * sendMessage while others wrap it in a SEND_MESSAGE action. Every wire error
 * this class produces routes through it, for the reason refuseInboundOpen used
 * to give for its own inline copy: a caller-side check protects only the caller
 * that remembers to make it, and several of these sites take an id straight off
 * the wire whose safety currently rests on a guard in a DIFFERENT handler
 * (funding_created quotes the temporary id open_channel screened). A null here
 * suppresses the wire half only; the local refusal, the cleanup and the event
 * still stand.
 *
 * @param channelId - The id the error would be scoped to
 * @param reason - Human-readable text for the peer's operator
 * @returns The encoded error payload, or null when the id cannot carry one
 */
function wireErrorPayloadFor(channelId: Buffer, reason: string): Buffer | null {
	if (!canScopeWireError(channelId)) return null;
	return encodeErrorMessage({
		channelId,
		data: clampWireErrorData(reason)
	});
}

/**
 * A Map that counts its writes, so an index derived from it can tell it is
 * stale without a hook at each of the manager's many write sites.
 */
class CountedMap<K, V> extends Map<K, V> {
	writes = 0;

	set(key: K, value: V): this {
		this.writes++;
		return super.set(key, value);
	}

	delete(key: K): boolean {
		this.writes++;
		return super.delete(key);
	}

	clear(): void {
		this.writes++;
		super.clear();
	}
}

/**
 * Manages multiple channels, dispatching messages between PeerManager
 * and Channel instances. Its events and their listener signatures are
 * ChannelManagerEvents (./events.ts).
 */
export class ChannelManager extends TypedEmitter<ChannelManagerEvents> {
	private config: IChannelManagerConfig;
	private channels: CountedMap<string, Channel> = new CountedMap();
	private tempChannels: CountedMap<string, Channel> = new CountedMap();
	private channelPeers: CountedMap<string, string> = new CountedMap();
	/**
	 * Every channel by each scid naming it, and the peers of every channel
	 * with a channel id, for per-message gossip checks. Rebuilt on the first
	 * read after the maps above or any channel's scids change.
	 */
	private ownChannelIndex: {
		revision: number;
		byScid: Map<string, Channel[]>;
		peers: Map<string, number>;
	} | null = null;
	/** Synchronous funding promotions reserved across reentrant observers. */
	private channelIdReservations: Map<string, Channel> = new Map();
	/**
	 * Channels restored from persistence in THIS process whose node-level
	 * repair pass has not run yet (see 'channel:restore-ready'). Emptied one
	 * channel at a time as each completes reestablishment, so the repair can
	 * never run for a channel that has been live all along.
	 */
	private channelsAwaitingRestoreRepair: Set<string> = new Set();
	/**
	 * BOLT 2 quiescence watchdog: one timer per quiescing channel. Timer
	 * presence doubles as the "was quiescing" latch, so clearing one emits
	 * 'quiescence:ended'. Timers are unref'd and cleared on detach.
	 */
	private quiescenceTimers: Map<string, ReturnType<typeof setTimeout>> =
		new Map();
	/**
	 * Inbound channel_reestablish messages parked because they name a channel
	 * this node has no record of and the node is an incomplete restore target
	 * (issue #462; see unknownChannelReestablishHoldMs). Keyed
	 * `${peerPubkey}:${channelIdHex}`.
	 *
	 * `deadline` is absolute and outlives its timer, so a disconnect can drop
	 * the timer while the entry keeps the clock: a peer that reconnects gets
	 * the REMAINDER of its original window, never a fresh one. An entry whose
	 * deadline has passed stays in the map as a tombstone, which is what makes
	 * the window one-per-(peer, channel) for the life of the process.
	 */
	private heldUnknownReestablish: Map<
		string,
		{
			peerPubkey: string;
			channelId: Buffer;
			payload: Buffer;
			deadline: number;
			timer: ReturnType<typeof setTimeout> | null;
		}
	> = new Map();
	/**
	 * Channels whose channel_reestablish waits on the node's first chain read
	 * of their adopted zero-conf splices (issue #2248), keyed by channel id
	 * hex: the hold a confirmed competing spend would raise must be in place
	 * before the channel's first update. `peer` is the connection that owes
	 * our reestablish, `parked` the peer's own reestablish while we wait, and
	 * `timer` the bound, counted from that connection.
	 */
	private readonly _reestablishHolds = new Map<
		string,
		{
			peer?: string;
			parked?: Buffer;
			timer?: ReturnType<typeof setTimeout>;
		}
	>();
	/** The bound on that wait, from the peer's connection; tests shorten it. */
	private reestablishHoldMs = REESTABLISH_CHAIN_READ_WAIT_MS;
	/**
	 * HTLC settle operations deferred because their channel was quiescing
	 * when they were requested (BOLT 2: no update messages after stfu, issue
	 * 430). Drained when quiescence ends, after reestablish, and retried per
	 * block; purged on terminal states (they resolve on-chain). In-memory
	 * only: a restart re-derives settles from durable state via the node's
	 * recovery passes.
	 */
	private pendingQuiescentSettles: Map<
		string,
		Array<
			| { kind: 'fulfill'; htlcId: bigint; preimage: Buffer }
			| {
					kind: 'fail';
					htlcId: bigint;
					reason: Buffer;
					direction: HtlcDirection;
			  }
			| {
					kind: 'failMalformed';
					htlcId: bigint;
					sha256OfOnion: Buffer;
					failureCode: number;
			  }
		>
	> = new Map();
	private peerManager: PeerManager | null = null;
	private monitors: Map<string, ChainMonitor> = new Map();
	/**
	 * Spends of the units of an asset channel that wait for the monitor row
	 * with their asset side to be stored, by channel, and in a channel by the
	 * output each spends (its first input): the newest spend of each output,
	 * in the order they came. Empty on a node without asset channels.
	 */
	private auxiliarySpendsHeld: Map<string, Map<string, Buffer>> = new Map();
	// Latest block height seen (for stamping when a force-close CPFP was broadcast).
	private _currentBlockHeight = 0;
	/**
	 * Every handleNewBlock, counted (#2151 Step 6c2, v1.3 item 1): a
	 * conversion receiver's chain check that crossed a header is no answer.
	 */
	private _tipSeq = 0;
	/**
	 * Channels whose parent-close write failed in this process: logged once
	 * (#2151 Step 6c2, section 2.3 step 2), and each block looks for the row
	 * the device may hold all the same (#2352).
	 */
	private readonly parentCloseFailed = new Set<string>();
	// Channels whose channel_announcement is signed by both sides but whose
	// SCID is not yet 6 blocks deep (BOLT 7). Rebuilt and released by the block
	// that takes it there.
	private readonly _announcementsHeldForDepth = new Set<string>();
	// announcement_signatures that arrived before this side sent channel_ready,
	// by channel id hex. Handled once the channel is NORMAL (BOLT 7 asks to
	// defer it, not drop it).
	private readonly _earlyAnnouncementSigs = new Map<
		string,
		{ peerPubkey: string; payload: Buffer }
	>();
	// Anchor force-close commitment CPFPs awaiting confirmation, keyed by channelId
	// hex. Retained so a stuck commitment package can be re-CPFP'd at a higher feerate
	// each block (reCpfpStuckCommitments) until the commitment reaches irrevocable depth.
	private _pendingCommitmentCpfp: Map<
		string,
		{
			action: IFeeBumpAndBroadcastChainAction;
			broadcastHeight: number;
			lastFeeRate: number;
			// Our own commitment with no HTLC on it: nothing in the package has
			// to confirm by a deadline, so each re-bid is at the no-deadline rate
			// when the caller gives one. Absent for a commitment that carries an
			// HTLC, and for the peer's commitment, which is only ever bumped for
			// an HTLC we can claim.
			noDeadline?: boolean;
			// Set when the last CPFP-child build/broadcast actually failed (e.g. no
			// confirmed wallet UTXOs). While true, reCpfpStuckCommitments retries next
			// cycle even at an unchanged feerate, so a CPFP is re-attempted once wallet
			// change confirms instead of being permanently blocked by the feerate gate.
			lastAttemptFailed?: boolean;
			// The tracked commitment has been seen CONFIRMED while this entry was
			// parked. If it ever reads unconfirmed again a reorg demoted it, and the
			// package may be out of the mempool entirely, so the next re-CPFP pass
			// skips the pacing gates instead of waiting them out (issue #578). Set
			// by the re-CPFP pass and by a report that demotes the record itself,
			// since a confirmation and its demotion can land between two passes.
			sawConfirmation?: boolean;
			// An asset channel: the children built for this commitment and
			// the wallet coins they took, so that both can be let go once the
			// funding output is spent in a block.
			children?: {
				txids: string[];
				inputs: Array<{ txid: string; vout: number }>;
			};
			// A re-bid waits for the funding's spend to be read first
			// (setSpendCheck): no second one is started meanwhile.
			spendCheckPending?: boolean;
		}
	> = new Map();
	// Learned payment preimages, retained so monitors created later (on
	// force-close) can claim received HTLCs on-chain. Fed by recordPreimage().
	private _knownPreimages: Map<string, Buffer> = new Map();
	private zeroConfManager: ZeroConfManager = new ZeroConfManager();
	private _nextChannelIndex = 1;
	/**
	 * Issue #906: armed on a boot whose database has no record of the next
	 * channel key index yet (no key-index row and no persisted floor, see
	 * LightningNode.restoreFromStorage). While armed, the FIRST real height
	 * learned, a header or a height the node already knew, floors the next
	 * index at max(current, tip * CHANNEL_INDEX_FLOOR_STRIDE) and disarms:
	 * the floor fires once per database, the node persists the value it
	 * reached, and every later boot seeds the counter from that row beside
	 * the table's own high-water mark, with no header moving it again.
	 * For unclamped heights H > H0, sequential allocation from H0 * 128
	 * leaves every consumed index below a fresh boot's H * 128 while at
	 * most 128 * (H - H0) indices have been consumed. Count every open this
	 * node ANSWERED, accepted but abandoned ones included, not just funded
	 * channels; an open it refused gave its index back.
	 * This is bounded spacing, not a uniqueness guarantee or an enforced rate
	 * limit. Same-block restores start at the same index, and stale heights
	 * or allocations beyond the budget can also collide. The auto-apply
	 * fence protects its active restore window; it does not fence another
	 * running device or resolve these remaining collisions.
	 */
	private _channelIndexTipFloor = false;
	/** Wallet-owned destination for cooperative-close payouts, if configured. */
	private _walletDestinationScript: Buffer | null = null;
	/** Funding provider used to attach wallet inputs for anchor fee bumps. */
	private fundingProvider: IFundingProvider | null = null;
	private readonly assetSplice?: AssetSpliceTransport;
	private readonly assetUpdates?: AssetSpliceUpdateTransport;
	/** The cooperative close of the private splice profile's asset channels (#2226). */
	private readonly assetClose?: AssetCloseTransport;
	private readonly assetSpliceConfirmation?: AssetSpliceConfirmationCoordinator;
	/** A released conversion candidate's lock and adoption (#2151 Step 5a). */
	private readonly conversionLock?: ConversionLockCoordinator;
	/** A released conversion's conflict exchange (#2151 Step 6b). */
	private readonly conversionConflict?: AssetConversionConflict;
	/**
	 * #2187 Step 6c2 (3.3): whether a forward whose outgoing leg is over the
	 * channel owes its upstream settle or fail, from the node's links. The
	 * node writes it once, after the manager is built; none reads false.
	 */
	private conversionForwardOwed?: (id: string) => boolean;
	/**
	 * The hold of each channel read in this process (#2151 Step 5b, 6.4 and
	 * v1.1 item 7), so the update gates do not read the conversion scope on
	 * each call; a `reconcile` written here drops the channel's entry.
	 */
	private readonly conversionHolds = new Map<string, boolean>();
	/**
	 * Channels held in this process by a reverted candidate's spend of the
	 * parent (#2151 Step 6a, v1.2 item 2): the memo is set held at once, a
	 * mempool sighting included, and the hold's text is the late
	 * confirmation's.
	 */
	private readonly revertHolds = new Set<string>();
	/** Channels whose late confirmation was reported in this process (#2151 Step 6a, v1.4 item 7). */
	private readonly revertReports = new Set<string>();
	/** Channels whose unreadable conversion scope the hold reported (#2151 Step 5b). */
	private readonly conversionReadReports = new Set<string>();
	/** Channels whose lineage read the lineage test reported (#2151 Step 5b). */
	private readonly lineageReports = new Set<string>();
	/** Channels whose funding list a start's earlier-funding watches reported (#2151 Step 5b). */
	private readonly earlierWatchReports = new Set<string>();
	/** Channels whose confirmation reconnected a parent-type connection, reported once (v2.3 item 1). */
	private readonly conversionReconnected = new Set<string>();
	private readonly assetOpening?: AssetOpeningCoordinator;
	private readonly finalTransport?: FinalOpeningTransport;
	private readonly finalSplice?: FinalSpliceTransport;
	/** Agreeing on an asset conversion (#2151); without its wallet and host it offers nothing. */
	private readonly assetConversion?: AssetConversionTransport;
	private readonly finalFundingChecks = new Map<string, () => boolean>();
	private readonly finalObservedFunding = new Map<
		string,
		Map<string, { height: number; parentAtDepth: boolean }>
	>();
	private readonly assetFundingChannels = new Map<string, string>();
	private readonly assetCollateral = new Map<
		string,
		{
			accepted: boolean;
			confirmed: boolean;
			present: boolean;
			spentPayoutParent?: string;
			/** The latest asset record's funding txid, for a record's marker (#2151 Step 5b, section 4). */
			record?: string;
		}
	>();
	private readonly finalDepthByChannel = new Map<string, Set<string>>();
	/**
	 * The channels of the private splice profile whose deliveries the start
	 * pass ran, until their first reestablish, which emits
	 * `channel:restore-ready` then or once the live funding is verified
	 * (#2187 Step 4b, section 1; Step 7, 7c).
	 */
	private readonly assetPaymentsRestored = new Set<string>();
	/**
	 * #2187 Step 7, 7c (1.1 with v1.1 MUST-2): a channel of the profile
	 * restored at this start, from its first reestablish until its one
	 * `channel:restore-ready`, at once when its live funding is verified
	 * then. Memory only: a closed channel keeps its entry, read once a block.
	 */
	private readonly assetPaymentsAwaitingFunding = new Set<string>();
	/**
	 * #2187 Step 6d (1.2): the next height at which the drained stop started
	 * each channel's fee round, so a height takes one.
	 */
	private readonly drainRounds = new Map<string, bigint>();
	/**
	 * #2187 Step 6d (diff review NOTE-3): the next height at which each
	 * channel's drained stop last reported its fee round's start rejected
	 * (T1), so a height reports it once.
	 */
	private readonly drainRoundFaults = new Map<string, bigint>();
	/**
	 * The close seen for a channel; `spends` lists the outpoints it spent, as
	 * `txid:index`; `height` is the height the spend was reported at, 0 or -1
	 * in the mempool; `absent` once a later scan of its outpoint did not find
	 * it (#2350); `outranked` holds the fundings a confirmed close outranks
	 * (`outrankedByClose`).
	 */
	private readonly finalObservedClose = new Map<
		string,
		{
			txid: string;
			state: ChannelState;
			spends?: readonly string[];
			height?: number;
			absent?: boolean;
			outranked?: Set<string>;
		}
	>();
	/** Contained exit switch failures reported, by channel and text, until a switch succeeds (#2151 Step 4c2, 1.4). */
	private readonly exitSwitchReports = new Map<string, Set<string>>();
	/**
	 * Channels whose requested exit a start failed to hand to the broadcaster,
	 * or could not tell was requested, until a later scan or close sends it
	 * (#2362). Memory only: every start sends a requested exit.
	 */
	private readonly missedStartExits = new Set<string>();
	/**
	 * Reverted candidates a report showed leaving the chain, by channel and
	 * txid, until one shows them at a height again (#2151 Step 6a, v1.4 item
	 * 3): until then a confirmed one counts as present.
	 */
	private readonly revertedLeft = new Set<string>();
	/**
	 * Under mainnet's rules, for each final channel and funding, whether its
	 * last read had no answer, and whether the last answer had it unspent.
	 */
	private readonly finalReads = new Map<
		string,
		Map<string, { unread: boolean; unspent: boolean }>
	>();
	/** What a read for `finalResends` threw, by channel and text. */
	private readonly finalReadReports = new Set<string>();
	private readonly finalExitWaits = new FinalExitWaits({
		rules: () => this.finalRules(),
		asked: (id, txid) =>
			!!this.containedFinalRead(id)(() =>
				requestedExit(this.config.finalOpening!.storage, id)
			)?.some((exit) => txid === undefined || exit.getId() === txid),
		exit: (id, waitsFor, why) =>
			this.emitContained(
				'final:exit-waits',
				Buffer.from(id, 'hex'),
				waitsFor,
				why
			),
		funding: (id, txid, unread) =>
			this.emitContained(
				'final:funding-unread',
				Buffer.from(id, 'hex'),
				txid,
				unread
			)
	});
	private closes?: FinalCloses;
	/** Made on first use, so a manager built from its prototype has it too. */
	private get finalCloses(): FinalCloses {
		return (this.closes ??= new FinalCloses({
			store: () => this.config.finalOpening!.storage,
			tip: () => this._currentBlockHeight,
			failed: (id, error) =>
				this.containedFinalRead(id)(() => {
					throw error;
				})
		}));
	}
	private readonly finalQuiet = new FinalQuiet({
		store: () => this.config.finalOpening!.storage,
		asked: (id) =>
			this.config.finalOpening!.storage.finalOpeningExitRequested(id),
		holds: (id) => claimsHoldCoins(this.config.finalOpening!.storage, id),
		changed: (id) =>
			this.emitContained('final:coins-changed', Buffer.from(id, 'hex'))
	});
	private waits?: FinalDeadlineWaits;
	private get deadlineWaits(): FinalDeadlineWaits {
		return (this.waits ??= new FinalDeadlineWaits({
			store: () => this.config.finalOpening!.storage,
			heard: (id) =>
				this.finalDataIsOlder(id)
					? 0
					: this.finalUnproven(id)
					? undefined
					: this.finalTransport?.heardAt(id),
			unproven: (id) => this.finalUnproven(id),
			limit: (id, payment) => this.config.finalPaymentLimit?.(id, payment),
			waits: (id, until) =>
				this.emitContained(
					'final:exit-waits',
					Buffer.from(id, 'hex'),
					until === null ? null : 'peer',
					until === null
						? undefined
						: until === 'peer'
						? 'until the peer has spoken'
						: `until block ${until}`
				),
			failed: (id, error) =>
				this.containedFinalRead(id)(() => {
					throw error;
				})
		}));
	}
	/** The final channels whose deadlines were checked at this tip. */
	private readonly deadlinesChecked = new Set<string>();
	/** The tip at which such a check last threw an error, by channel and text. */
	private readonly deadlineErrors = new Map<string, number>();
	private readonly finalPeerComplete = new WeakMap<
		Channel,
		{ tx: string; payload: Buffer; localSent: boolean }
	>();
	/**
	 * Peer funding outpoints already submitted to verifyRemoteFundingInput,
	 * keyed per channel instance as `txidHex:vout` (issue #311). Dedups the
	 * chain queries an RBF's re-added inputs would repeat; bounded by the
	 * interactive-tx input and message caps.
	 */
	private _verifiedPeerInputs = new WeakMap<Channel, Set<string>>();
	/**
	 * Numbers standing in for the channel and session a pending peer input
	 * check must still find when its verdict lands (issue #1500). Holding the
	 * objects instead would keep a dropped negotiation's builder, prev_txs
	 * included, alive outside the node-wide budget until the backend answers.
	 */
	private _peerInputCheckIds = new WeakMap<
		Channel | DualFundingSession,
		number
	>();
	private _nextPeerInputCheckId = 0;
	/**
	 * Channels whose funding pledges were already released (issue #311 for
	 * v2 opens, issue #412 for v1). Several terminal sites can fire for one
	 * death (an ERROR action in the teardown batch plus the tx_abort
	 * finally, an error sweep plus a later disconnect); the provider release
	 * is idempotent, but releasing once keeps the call sites honest and
	 * observable.
	 */
	private _fundingPledgesReleased = new WeakSet<Channel>();
	/** Cached local node id (pubkey) for the tx_signatures ordering tie-break. */
	private localNodeIdCache: Buffer | null = null;
	/**
	 * A recovery-outbox supersede staged by handleRevokeAndAck for the batch
	 * it is about to process, consumed by processActions into that batch's
	 * persist request so the row deletions commit in the same transaction as
	 * the revoke's channel state (never eagerly, never on a failed persist).
	 */
	private _pendingOutboxSupersede: {
		channelIdHex: string;
		messageTypes: number[];
	} | null = null;
	/**
	 * Messages held behind the quorum barrier, keyed by channel. Per channel
	 * rather than node wide on purpose: one channel waiting on its frame must
	 * not stop an unrelated channel from sending, which is the section 9
	 * requirement that guardian latency not stall unrelated channels.
	 */
	private readonly barrierQueues = new Map<string, IBarrierQueue>();
	/**
	 * Channels whose held tx_signatures were dropped rather than released, so
	 * the record says released while nothing reached the peer. Cleared by the
	 * retransmission that finally puts one on the wire.
	 */
	private readonly txSignaturesDropped = new Set<string>();
	/**
	 * Channels a failed persist withheld sends from on the current connection
	 * (issue #1303). A withheld update stays in the channel's queue, and our
	 * next commitment_signed signs that queue, so a signature made on this
	 * connection would cover an update the peer never received. Signing waits
	 * for the reconnect, whose reestablish replays the queue first.
	 */
	private readonly sendsWithheldOnConnection = new Set<string>();
	/**
	 * Channels whose latest persist failed, so memory holds state the disk
	 * does not (issue #1425). Unlike the set above it survives a disconnect:
	 * only a persist that lands clears it.
	 */
	private readonly persistFailed = new Set<string>();
	private readonly persistence: IChannelPersistence;

	constructor(config: IChannelManagerConfig) {
		super();
		// No default. The one a manager used to fall back on answered
		// committed for every write, so a consumer that wired no storage sent
		// commitment signatures nothing would remember after a restart.
		if (typeof config?.persistence?.persist !== 'function') {
			throw new TypeError(
				'ChannelManager requires config.persistence: channel state must ' +
					'be committed before the messages it authorizes are sent'
			);
		}
		this.config = config;
		this.persistence = config.persistence;
		if (config.finalOpening?.storage.canSpliceDualFundedAssets) {
			this.assetSpliceConfirmation = new AssetSpliceConfirmationCoordinator(
				config.finalOpening.storage,
				config.auxiliaryChannels?.dualFunding ??
					config.finalOpening.dualFunding,
				(id, ref, depth) => this.watchFinalSplice(id, ref, depth),
				(peer, raw) => this.sendMessage(peer, MessageType.SPLICE_LOCKED, raw),
				(id, txid): void => {
					// An asset record's marker follows its era's live funding to the
					// adopted child (#2151 Step 5c2b1, v1.2 item 4), in its own
					// containment.
					try {
						this.recordMarker(id);
					} catch (error) {
						this.emitContained(
							'error',
							Buffer.from(id, 'hex'),
							error instanceof Error ? error.message : String(error)
						);
					}
					this.emit(
						'splice:complete',
						Buffer.from(id, 'hex'),
						Buffer.from(txid, 'hex').reverse()
					);
				},
				(id, outpoint) =>
					!!this.finalObservedClose.get(id)?.spends?.includes(outpoint),
				// A landed import changes what the depth gate reads (#2333).
				(id): void => this.settleAssetSpliceDepth(id),
				(id, outpoint): boolean =>
					this.finalFundingChecks.get(id + '/' + outpoint)?.() === true,
				// The depth that ends a released conversion at its parent's close.
				(id, parent): boolean => {
					const close = this.finalObservedClose.get(id);
					return (
						!!close?.height &&
						close.height > 0 &&
						this._currentBlockHeight - close.height + 1 >=
							SPLICE_CONFLICT_DEPTH &&
						!!close.spends &&
						!close.spends.includes(parent)
					);
				}
			);
		}
		if (config.finalOpening && config.verifyRemoteFundingInput) {
			this.finalSplice = new FinalSpliceTransport(
				config.finalOpening,
				() => this.fundingProvider,
				config.verifyRemoteFundingInput,
				config.getFinalPreviousTransaction,
				(peer, type, payload) => this.sendMessage(peer, type, payload),
				(id, f) => this.watchFinalSplice(id, f),
				(raw) => this.emit('broadcast:tx', raw),
				(id, txid) => {
					this.updateFinalDepth(id);
					this.emit(
						'splice:complete',
						Buffer.from(id, 'hex'),
						Buffer.from(txid, 'hex').reverse()
					);
				},
				(id, txid) => !!this.finalDepthByChannel.get(id)?.has(txid),
				(id, reason) =>
					this.emitContained('splice:aborted', Buffer.from(id, 'hex'), reason)
			);
			this.finalTransport = new FinalOpeningTransport(
				{
					...config.finalOpening,
					dualFunding: config.auxiliaryChannels?.dualFunding
				},
				config.verifyRemoteFundingInput,
				() => this.fundingProvider,
				(peer, type, payload) => this.sendMessage(peer, type, payload),
				(candidate, raw) => {
					const hash = bitcoin.Transaction.fromBuffer(raw).getHash();
					this.emit('broadcast:tx', raw);
					this.emit(
						'channel:opening',
						Buffer.from(candidate.channelId, 'hex'),
						hash
					);
					this.assetOpening?.funded(candidate.channelId);
				},
				(id, reason) => this.emitContained('error', id, reason),
				(peer) => {
					const local = this.config.localFeatures;
					const remote = this.peerManager?.getPeer(peer)?.getRemoteInit()
						?.features;
					const both = (feature: Feature): boolean =>
						!!local?.hasFeature(feature) && !!remote?.hasFeature(feature);
					return {
						alias: both(Feature.SCID_ALIAS),
						splice: both(Feature.SPLICE) && both(Feature.QUIESCE)
					};
				},
				(peer, id, reason) => {
					const storage = config.finalOpening!.storage;
					const hex = id.toString('hex');
					if (storage.loadFinalFundingTransaction(hex)) {
						// A released conversion takes the observed branch's exit, or
						// reports why it cannot (#2151 Step 4c2, 2.1).
						const lifted = this.conversionForceExit(hex);
						if (lifted && 'error' in lifted)
							this.emitContained('error', id, lifted.error);
						else {
							const exit =
								lifted?.exit ??
								storage.requestFinalOpeningExit(
									hex,
									this.observedFinalExit(hex)
								);
							this.finalTransport?.closed(peer, hex);
							this.assetConversion?.closed(hex);
							this.broadcastFinalExit(hex, exit);
							const wire = wireErrorPayloadFor(id, reason);
							if (wire) this.sendMessage(peer, MessageType.ERROR, wire);
						}
					}
					this.emitContained('error', id, reason);
				},
				(id, message) =>
					this.deliverFinalUpdate(Buffer.from(id, 'hex'), message),
				(id) => !this.finalSpliceQuiescent(id),
				() => ({
					script: this.getDefaultShutdownScript(),
					blockHeight: this._currentBlockHeight,
					feeratePerKw:
						this.config.getClosingFeeratePerKw?.() ??
						this.config.localConfig?.feeratePerKw ??
						1000
				}),
				(raw) => this.emit('broadcast:tx', raw),
				this.finalSplice,
				(peer) => this.peerManager?.recyclePeer(peer, 1000),
				(peer, id, peerCurrent): void => {
					this.assetSplice?.resume(peer, id);
					this.assetUpdates?.resume(peer, id, peerCurrent);
					this.assetClose?.resume(peer, id);
					// A channel of the private splice profile restored at start
					// has finished its first reestablish, as a restored Channel
					// reports it (#2187 Step 4b, section 1 with v1.1 MUST-2),
					// once its live funding is verified too (#2187 Step 7, 7c,
					// 1.2). The resume queued the pump itself.
					if (this.assetPaymentsRestored.delete(id))
						this.assetPaymentsAwaitingFunding.add(id);
					this.assetPaymentsFundingVerified(id, false);
				},
				(id) => !!this.assetConversion?.held(id),
				(id): string | undefined => this.conversionRefusal(id),
				// #2187 Step 1, section 1: the node enters the alias and sends its policy.
				(_peer, id): void =>
					this.emitContained('channel:final-usable', Buffer.from(id, 'hex')),
				// #2187 Step 7, 7c (1.4 (a)) and #2310: the opening's depth.
				(id): void => this.assetFundingVerified(id),
				(id): void => this.assetPaymentsUsable(id),
				(id): boolean => {
					try {
						return this.assetUpdateHeight(id) !== undefined;
					} catch {
						return false;
					}
				},
				(id): void => this.assetSpliceGateOpened(id),
				(candidate, reason): void => {
					this.assetOpening?.abandoned(candidate.channelId);
					releaseInputPledgesBestEffort(
						this.fundingProvider,
						[...finalOpeningWalletOutpoints([candidate])].map(
							(o): { txid: string; vout: number } => {
								const [txid, vout] = o.split(':');
								return { txid, vout: Number(vout) };
							}
						)
					);
					this.emitContained(
						'opening:abandoned',
						Buffer.from(candidate.channelId, 'hex'),
						reason
					);
				}
			);
			const host = config.auxiliaryChannels?.dualFunding;
			const recovery = config.finalOpening.storage.canRecoverAssetSplice;
			const assetType = recovery
				? ASSET_SPLICE_RECOVERY_TYPE_HEX
				: ASSET_OPENING_TYPE_HEX;
			const profileSupported =
				!recovery || completeAssetSpliceRecoveryHost(host);
			if (
				profileSupported &&
				config.finalOpening.storage.canSpliceDualFundedAssets &&
				completeAssetSpliceHost(host) &&
				completeAssetOpeningHost(host)
			) {
				this.assetSplice = new AssetSpliceTransport(
					config.finalOpening,
					host,
					(peer, id) => {
						const open =
							config.finalOpening!.storage.loadFinalOpeningSession(id);
						const features = config.localFeatures;
						// An asset record splices on either opening (#2151 Step 5c2b1,
						// section 3); the opening's evidence decides with no record.
						const record = channelTypeRecordsOf(
							config.finalOpening!.storage,
							id
						).at(-1);
						return (
							!!open &&
							(record ? record.type === 'asset' : !!open.assetEvidence) &&
							open.peer === peer &&
							!!this.finalTransport?.connected(id) &&
							!!features &&
							assetSpliceNegotiated(
								assetType,
								features,
								this.peerManager?.getPeer(peer)?.getRemoteInit()?.features
							)
						);
					},
					(id, txid, opening) =>
						!this.finalObservedClose.has(id) &&
						(opening
							? !!this.finalTransport?.hasDepth(id)
							: this.isAssetSpliceFundingAvailable(id, txid)),
					() => this._currentBlockHeight,
					(peer, type, raw) => this.sendMessage(peer, type, raw),
					config.verifyRemoteFundingInput,
					(id) => this.restoreAssetSpliceWatches(id),
					(raw) => this.emit('broadcast:tx', raw),
					(id, reason) =>
						this.emitContained('error', Buffer.from(id, 'hex'), reason),
					{
						timeoutMs: config.quiescenceTimeoutMs,
						observingFunding: (id, txid, index): boolean =>
							!this.finalObservedClose.has(id) &&
							this.finalFundingChecks.get(id + '/' + txid + ':' + index)?.() ===
								true,
						disconnect: (peer) => this.peerManager?.recyclePeer(peer, 1000),
						goes: (id, expiry, due) => this.spliceExitGoes(id, expiry, due),
						close: (id) => {
							// With older data it has no exit, and its row says so (#2434).
							if (this.finalObservedClose.has(id) || this.finalDataIsOlder(id))
								return;
							// A released conversion takes the observed branch's exit, or
							// reports why it cannot (#2151 Step 4c2, 2.1).
							const lifted = this.conversionForceExit(id);
							if (lifted && 'error' in lifted) {
								this.emitContained(
									'error',
									Buffer.from(id, 'hex'),
									lifted.error
								);
								return;
							}
							const storage = config.finalOpening!.storage;
							const session = storage.loadFinalOpeningSession(id)!;
							const exit =
								lifted?.exit ??
								storage.requestFinalOpeningExit(id, this.observedFinalExit(id));
							this.finalTransport?.closed(session.peer, id);
							this.assetConversion?.closed(id);
							this.broadcastFinalExit(id, exit);
						}
					},
					(id): string | undefined => this.conversionRefusal(id, true),
					(id, again): void => this.assetClose?.wake(id, again)
				);
				if (hasAssetUpdateHost(host)) {
					// The peer of an update round, whatever the connection's state.
					const updatePeer = (id: string, peer: string): boolean => {
						const opening =
							config.finalOpening!.storage.loadFinalDaemonOpening(id);
						return (
							!!opening?.readyExchanged &&
							!opening.exitToBroadcast &&
							this.currentAssetType(id, !!opening.session.assetEvidence) &&
							opening.session.peer === peer &&
							!!config.localFeatures &&
							assetSpliceNegotiated(
								assetType,
								config.localFeatures,
								this.peerManager?.getPeer(peer)?.getRemoteInit()?.features
							)
						);
					};
					// The host's outcomes, while it has the callback (#2187 Step 3b,
					// section 8).
					const outcomes = (): IAssetUpdatePaymentsPort['outcome'] =>
						this.config.auxiliaryChannels?.onHtlcResolved
							? (id, o): void => this.assetOutcome(Buffer.from(id, 'hex'), o)
							: undefined;
					this.assetUpdates = new AssetSpliceUpdateTransport(
						config.finalOpening,
						host,
						(id) => {
							const opening =
								config.finalOpening!.storage.loadFinalDaemonOpening(id);
							const peer = opening?.session.peer,
								features = config.localFeatures;
							const remote = peer
								? this.peerManager?.getPeer(peer)?.getRemoteInit()?.features
								: undefined;
							if (
								!peer ||
								!opening?.readyExchanged ||
								opening.exitToBroadcast ||
								!this.currentAssetType(id, !!opening.session.assetEvidence) ||
								!this.finalTransport?.connected(id) ||
								!features ||
								!assetSpliceNegotiated(assetType, features, remote)
							)
								return;
							// The inits are read when a round starts (#2187 Step 3a, section 1).
							return {
								peer,
								originalInitiator: opening.candidate.isInitiator,
								payments: assetSplicePaymentsNegotiated(features, remote)
							};
						},
						(id) => this.assetUpdateHeight(id),
						(peer, type, raw) => this.sendMessage(peer, type, raw),
						(id): Promise<void> => {
							// #2187 Step 7, 7c (section 3): the round's removals are
							// final, so the node closes its rows now. A throw of the
							// predicate emits nothing: the block's pass covers it.
							try {
								if (this.assetPaymentsChannel(id))
									this.emitContained(
										'channel:asset-round-irrevocable',
										Buffer.from(id, 'hex')
									);
							} catch {
								// Contained: see above.
							}
							this.assetClose?.wake(id);
							return this.retryAssetSpliceLocks(id);
						},
						(id, reason) =>
							this.emitContained('error', Buffer.from(id, 'hex'), reason),
						updatePeer,
						(id) => !!this.assetConversion?.held(id),
						(id): string | undefined => this.conversionRefusal(id),
						// The outbox's port (#2187 Step 3b, section 4 with v1.1
						// NIT-2 and SHOULD-6).
						{
							enabled: (id): boolean => this.assetPaymentsChannel(id),
							tip: (): number => this._currentBlockHeight,
							maxHtlcs: (): number => this.maxAssetHtlcs(),
							deliver: (id, d): void =>
								this.deliverAssetUpdate(Buffer.from(id, 'hex'), d),
							// A close seen with no exit of this side (#2187 Step 6a,
							// diff review MUST-1).
							closing: (id): boolean => this.finalObservedClose.has(id),
							// Read at each pass: a host without onHtlcResolved
							// takes no outcome and is owed none (#2187 Step 3b,
							// section 8 with v1.1 NIT-6).
							get outcome(): IAssetUpdatePaymentsPort['outcome'] {
								return outcomes();
							}
						},
						(id): IAssetUpdateShutdown | undefined => {
							const close =
								config.finalOpening!.storage.loadFinalSimpleClose(id);
							return close
								? { peer: !!close.peerShutdown, signed: !!close.locked }
								: undefined;
						},
						// A round's message read in the turn of its sender's
						// reestablish waits for it.
						(id, peer): boolean =>
							!!this.finalTransport?.reestablishing(id) && updatePeer(id, peer)
					);
					if (recovery && completeAssetCloseHost(host))
						this.assetClose = new AssetCloseTransport(
							config.finalOpening,
							host,
							this.assetClosePorts()
						);
				}
			}
			if (
				profileSupported &&
				config.finalOpening.storage.canOpenDualFundedAssets &&
				completeAssetOpeningHost(host)
			) {
				const verify = config.verifyRemoteFundingInput;
				this.assetOpening = new AssetOpeningCoordinator(
					config.finalOpening,
					host,
					(peer, type, raw) => this.sendMessage(peer, type, raw),
					async (tx, vout) =>
						(await verify({
							txid: tx.getHash(),
							vout,
							scriptPubKey: tx.outs[vout].script
						})) === 'unspent',
					(peer, candidate, nonce, early, reestablish, reconnected) => {
						const id = candidate.channelId;
						const channel = this.findChannelByChannelIdInTemp(
							Buffer.from(id, 'hex')
						);
						if (channel) this.removeCurrentTempChannel(peer, channel);
						this.finalTransport!.opened(peer, id, reconnected);
						this.watchFinalOpening(candidate);
						if (reestablish) {
							this.finalTransport!.queue(peer, id, {
								type: MessageType.CHANNEL_REESTABLISH,
								payload: reestablish
							});
						}
						if (reconnected) return;
						this.finalTransport!.queue(peer, id, {
							type: MessageType.TX_COMPLETE,
							payload: nonce
						});
						if (early)
							this.finalTransport!.queue(peer, id, {
								type: MessageType.COMMITMENT_SIGNED,
								payload: early
							});
					},
					(peer, id, reason) => {
						const channel = this.findChannelByChannelIdInTemp(id);
						if (channel) this.removeCurrentTempChannel(peer, channel);
						this.refuseInboundOpen(peer, id, reason, 'Asset opening refused');
					}
				);
			}
		}
		const conversionHost = config.auxiliaryChannels?.dualFunding;
		const conversionStore = config.finalOpening?.storage;
		// The two-copies guard (#2151 Step 5a, section 9): a conversion
		// wallet's records are reached through its own module copy's readers.
		if (
			conversionStore?.canConvertAssetChannels &&
			!finalBranchReaders(conversionStore)
		)
			throw new Error(
				"This engine cannot read its conversion wallet's records"
			);
		const conversionOffered =
			!!this.finalTransport &&
			!!conversionStore?.canConvertAssetChannels &&
			completeAssetConversionHost(conversionHost);
		if (conversionStore?.canConvertAssetChannels) {
			const runtime = config.finalOpening!;
			this.conversionLock = new ConversionLockCoordinator({
				storage: conversionStore,
				readers: (): ReturnType<typeof finalBranchReaders> =>
					finalBranchReaders(conversionStore),
				host: (): typeof conversionHost =>
					conversionOffered ? conversionHost : undefined,
				root: (): typeof runtime.root => runtime.root,
				send: (peer, raw): void =>
					this.sendMessage(peer, MessageType.SPLICE_LOCKED, raw),
				report: (id, reason): void =>
					this.emitContained('error', Buffer.from(id, 'hex'), reason),
				closed: (id): boolean => this.conversionLockClosed(id),
				parking: (id, on): void => this.assetConversion?.lockParking(id, on),
				confirmed: (id, txid, height): void =>
					this.conversionConfirmed(id, txid, height),
				// #2151 Step 5b: the tip for an observation that carries none,
				// the candidate's rebroadcast and the hold's memo.
				tip: (): number => this._currentBlockHeight,
				broadcast: (raw): void => {
					this.emit('broadcast:tx', raw);
				},
				reconciled: (id): void => {
					this.conversionHolds.delete(id);
					// The candidate's inputs watched again, for the stuck case
					// (#2151 Step 6c2, section 3.1).
					this.assetConversion?.armReconciled(id);
				},
				// The new era's asset splice entries alone, as at a start (#2151
				// Step 5c2b1, v1.1 item 18). An adoption to plain while connected
				// sends no new ready, so the channel is told usable here (#2187
				// Step 1, section 1).
				adopted: (id): void => {
					this.restoreAssetSpliceWatches(id);
					if (this.finalTransport?.updatesReady(id))
						this.emitContained('channel:final-usable', Buffer.from(id, 'hex'));
					else this.finalTransport?.assetAdopted(id);
				},
				// #2366: a refused adoption's hold, or its end, is on disk.
				heldChanged: (id): void => {
					this.conversionHolds.delete(id);
				},
				// #2383: a close of the channel 6 deep, or another unspent
				// funding above the candidate 6 deep: the lineage's head, which
				// descends from it.
				buried: (id, txid, height): boolean => {
					const deep = (at: number | undefined): boolean =>
						at !== undefined &&
						at > 0 &&
						this._currentBlockHeight - at + 1 >= SPLICE_CONFLICT_DEPTH;
					if (deep(this.finalObservedClose.get(id)?.height)) return true;
					for (const [other, seen] of this.finalObservedFunding.get(id) ?? [])
						if (other !== txid && seen.height > height && deep(seen.height))
							return true;
					return false;
				}
			});
		}
		this.assetConversion = new AssetConversionTransport(
			conversionOffered ? config.finalOpening : undefined,
			conversionOffered ? conversionHost : undefined,
			{
				localFeatures: (): FeatureFlags | undefined =>
					this.config.localFeatures,
				remoteFeatures: (peer): FeatureFlags | undefined =>
					this.peerManager?.getPeer(peer)?.getRemoteInit()?.features,
				connected: (id): boolean => !!this.finalTransport?.connected(id),
				hasDepth: (id): boolean => !!this.finalTransport?.hasDepth(id),
				busy: (id): boolean =>
					this.finalSpliceQuiescent(id) || !!this.assetSplice?.negotiating(id),
				paymentsHold: (id): string | undefined =>
					this.conversionPaymentsHold(id),
				settled: async (id): Promise<void> => {
					await Promise.all([
						this.finalTransport?.settled(id),
						this.assetUpdates?.settled(id)
					]);
				},
				ended: (id): void => this.assetClose?.wake(id),
				height: (): number => this._currentBlockHeight,
				send: (peer, type, payload): void =>
					this.sendMessage(peer, type, payload),
				disconnect: (peer): void => this.peerManager?.recyclePeer(peer, 1000),
				report: (id, reason): void =>
					this.emitContained('error', Buffer.from(id, 'hex'), reason),
				timeoutMs: config.quiescenceTimeoutMs,
				storage: config.finalOpening?.storage,
				// Called as a method of the config, as its other callbacks are.
				feerateEstimate: config.conversionFeerateEstimate
					? (): Promise<number | null | undefined> =>
							config.conversionFeerateEstimate!()
					: undefined,
				// #2151 Step 4c1 (7.1): the funding step and the released entries.
				verifyInput: config.verifyRemoteFundingInput
					? (input): Promise<'unspent' | 'spent-or-missing' | 'unknown'> =>
							config.verifyRemoteFundingInput!(input)
					: undefined,
				broadcast: (raw): void => {
					this.emit('broadcast:tx', raw);
				},
				watch: (id, ref): void => this.watchFinalSplice(id, ref),
				refuse: (peer, id, text): void =>
					this.refuseReleasedPeer(peer, id, text),
				lock: this.conversionLock,
				// #2151 Step 5b (6.4, v1.1 items 7 and 8, v1.2 item 2): the hold,
				// its peer refusal and the preimage of a refused fulfil.
				held: (id): boolean => this.conversionHeld(id),
				refuseHeld: (peer, id, disconnect): void =>
					this.refuseHeldPeer(peer, id, disconnect),
				heldFulfil: (id, payload): void => this.heldFulfil(id, payload),
				// #2151 Step 6b (sections 1, 2 and 7): the input watches through
				// the node's chain port, and the conflict exchange, built below.
				watchInputs: (id, candidate, inputs): void => {
					const chain = conversionChainOf(this);
					if (chain)
						for (const input of inputs) chain.watch(id, candidate, input);
				},
				unwatchInputs: (id, candidate): void =>
					conversionChainOf(this)?.unwatch(id, candidate),
				// #2151 Step 6c1 (sections 3 and 7, v1.1 items 4, 6 and 11): the
				// cancel's checks 6 and 6b, the void of our candidate's queued
				// broadcasts, and the node's chain port for the added inputs'
				// prevouts and the giver's lookup.
				revertRefusal: (id): IConversionRevertRefusal | undefined =>
					this.revertRefusal(id),
				conflictHeld: (id, digest): boolean =>
					!!this.conversionConflict?.held(id, digest),
				voidBroadcast: (txids): void => {
					this.emit('broadcast:void', txids);
				},
				chain: (): ReturnType<typeof conversionChainOf> =>
					conversionChainOf(this),
				// #2151 Step 6c2 (section 1, v1.1 item 1): the dropped candidate's
				// guards 6 and 7a.
				closeObserved: (id): boolean => this.finalObservedClose.has(id),
				exitOrClosing: (id): boolean => {
					const storage = this.config.finalOpening?.storage;
					const readers = storage && finalBranchReaders(storage);
					return readers ? readers.conversionExitOrClosing(id) : true;
				},
				conflict: {
					established: (id, peer): void =>
						this.conversionConflict?.established(id, peer),
					disconnected: (peer): void =>
						this.conversionConflict?.disconnected(peer),
					cleared: (id, digest): void =>
						this.conversionConflict?.cleared(id, digest),
					lockedReverted: (id): void =>
						this.conversionConflict?.lockedReverted(id)
				}
			}
		);
		// The conversion's reconnect hooks (#2151 Step 4c1, section 11).
		const conversion = this.assetConversion;
		this.finalTransport?.setConversionReconnect({
			fields: (id, peer) => conversion.reconnectFields(id, peer),
			locked: (
				id,
				peer,
				current
			): { txid: Buffer; retransmitFlags: number } | undefined =>
				conversion.reconnectLocked(id, peer, current),
			reconnect: (id, peer, payload, known) =>
				conversion.reconnect(id, peer, payload, known),
			established: (id, peer) => conversion.reconnectEstablished(id, peer),
			peerHolds: (id) => conversion.peerHolds(id)
		});
		// The startup sweep (#2151 Step 4a, section 4.5): every attempt record
		// an earlier process left open is withdrawn here, before anything can
		// dial or accept a peer. It never throws.
		this.assetConversion.sweep();
		// The conflict exchange (#2151 Step 6b): the one caller of the revert
		// hook. Its chain port is attached by the node, so with none attached
		// there are no watches and no verdicts.
		if (conversionStore?.canConvertAssetChannels) {
			this.conversionConflict = new AssetConversionConflict({
				send: (peer, type, payload): void =>
					this.sendMessage(peer, type, payload),
				connected: (id): boolean => !!this.finalTransport?.connected(id),
				report: (id, reason): void =>
					this.emitContained('error', Buffer.from(id, 'hex'), reason),
				height: (): number => this._currentBlockHeight,
				revert: (id, conflict): void => this.revertConversion(id, conflict),
				refusal: (id): string | undefined => this.revertRefusal(id)?.text,
				released: (id): IConversionConflictView | undefined =>
					conversion.conflictView(id),
				reverted: (id): IRevertedConversion[] => this.revertedConversions(id),
				unreleased: (id, peer): void => {
					conversion.peerLetGo(id, peer);
					this.finalTransport?.resumeClose(id);
					this.assetClose?.wake(id);
				},
				peerOf: (id): string | undefined => {
					try {
						return conversionStore.loadFinalOpeningSession(id)?.peer;
					} catch {
						return undefined;
					}
				},
				readers: (): ReturnType<typeof finalBranchReaders> =>
					finalBranchReaders(conversionStore),
				chain: (): ReturnType<typeof conversionChainOf> =>
					conversionChainOf(this),
				// #2151 Step 6c2 (v1.3 item 1, section 3.5): the receiver's check
				// across a header, and the stuck row's host call.
				tipSeq: (): number => this._tipSeq,
				ended: (id, digest): void => this.assetConversion?.tellEnded(id, digest)
			});
			bindConversionConflict(this, this.conversionConflict);
		}
	}

	/**
	 * Whether a live conversion attempt of the channel holds its open record
	 * on disk, so the channel is quiet (#2151 Step 4a, section 3 and
	 * amendment B1): no local update and no splice start of either kind.
	 * Separate from the in-memory hold.
	 */
	private conversionQuiet(id: string): boolean {
		return !!this.assetConversion?.quiet(id);
	}

	/**
	 * The hold (#2151 Step 5b, 6.4 and v1.1 item 7): the latest record's
	 * conversion holds `reconcile` after its adoption, read from disk once
	 * per channel in this process and again after a `reconcile` is written
	 * here. A recorded channel whose conversion scope does not read
	 * strictly is held (fail closed), reported once. A channel with no
	 * `channel-type` or `conversion` row costs one count and is not kept.
	 */
	private conversionHeld(id: string): boolean {
		const known = this.conversionHolds.get(id);
		if (known !== undefined) return known;
		const storage = this.config.finalOpening?.storage;
		const readers = storage && finalBranchReaders(storage);
		if (!readers || !/^[0-9a-f]{64}$/.test(id)) return false;
		// A count that throws keeps today's behaviour: nothing is known held.
		let rows = 0;
		try {
			rows = readers.finalBranchRows(id);
		} catch {
			return false;
		}
		if (!rows) return false;
		let held: boolean;
		try {
			held = readers.conversionHeld(id);
		} catch (error) {
			held = true;
			if (!this.conversionReadReports.has(id)) {
				this.conversionReadReports.add(id);
				this.emitContained(
					'error',
					Buffer.from(id, 'hex'),
					ASSET_CONVERSION_FUNDING_TEXTS.unreadable +
						(error instanceof Error ? error.message : String(error))
				);
			}
		}
		this.conversionHolds.set(id, held);
		return held;
	}

	/**
	 * Why a conversion refuses a local update or splice start, or nothing
	 * (#2151 Step 5b, v1.1 item 7): the hold's text first, then the
	 * in-progress text of an attempt's record on disk or, with `attempt`, of
	 * a live attempt's hold in memory.
	 */
	private conversionRefusal(id: string, attempt = false): string | undefined {
		if (this.conversionHeld(id)) return this.holdText(id);
		if ((attempt && this.assetConversion?.held(id)) || this.conversionQuiet(id))
			return ASSET_CONVERSION_TEXTS.held;
		return undefined;
	}

	/**
	 * A held channel's peer sent an update (#2151 Step 5b, v1.1 item 7): a
	 * warning with the hold's text on this connection, and with `disconnect`
	 * the peer is recycled, once in this process.
	 */
	private refuseHeldPeer(peer: string, id: string, disconnect: boolean): void {
		const text = this.holdText(id);
		const channelId = Buffer.from(id, 'hex');
		if (canScopeWireError(channelId))
			this.sendMessage(
				peer,
				MessageType.WARNING,
				encodeErrorMessage({ channelId, data: clampWireErrorData(text) })
			);
		if (disconnect) this.disconnectPeerForViolation(peer, text, true);
	}

	/**
	 * A held plain record's refused `update_fulfill_htlc` (#2151 Step 5b,
	 * v1.1 item 8 and v1.2 item 2): its preimage is recorded and the upstream
	 * settled, as `deliverFinalUpdate`'s fulfil arm does, only when its id
	 * names an HTLC we offered, still on our ledger, whose payment hash the
	 * preimage hashes to. The message itself stays refused.
	 */
	private heldFulfil(id: string, payload: Buffer): void {
		const storage = this.config.finalOpening?.storage;
		if (!storage?.canUpdateFinalCommitments) return;
		if (channelTypeRecordsOf(storage, id).at(-1)?.type !== 'plain') return;
		const done = decodeUpdateFulfillHtlcMessage(payload);
		if (done.channelId.toString('hex') !== id) return;
		const htlc = storage
			.loadFinalUpdateStatus(id)
			?.htlcs.find((h): boolean => h.offeredBy === 'local' && h.id === done.id);
		const hash = sha256(done.paymentPreimage);
		if (!htlc || !hash.equals(htlc.paymentHash)) return;
		this.recordPreimage(hash, done.paymentPreimage);
		this.emit(
			'htlc:fulfilled',
			Buffer.from(id, 'hex'),
			done.id,
			done.paymentPreimage,
			true
		);
	}

	/**
	 * No lock while the channel is exited or closed (#2151 Step 5a, 2.4 step
	 * 2 and 2.7): a requested exit, or any observed close other than a
	 * mempool-only close of the parent that the confirmed candidate
	 * supersedes. A read that throws counts as closed.
	 */
	private conversionLockClosed(id: string): boolean {
		try {
			if (
				this.config.finalOpening?.storage.loadFinalDaemonOpening(id)
					?.exitToBroadcast
			)
				return true;
			if (!this.finalObservedClose.has(id)) return false;
			const e = this.releasedConversion(id);
			return !e || !this.parentCloseSuperseded(id, e);
		} catch {
			return true;
		}
	}

	/**
	 * `conversion-confirmed` is on disk (#2151 Step 5a, 4.5 and amendment
	 * v2.1 item 8), in one synchronous step: the released entry goes, the
	 * depth follows the record, the parked messages are replayed in arrival
	 * order, `splice:complete` is emitted and the told pass is queued. Our
	 * verified lock's height is the record funding's observed height until
	 * the chain watcher reports one, so the depth does not flap. Since #2151
	 * Step 5b (section 7) the depth and a record to an asset's marker each
	 * run in their own containment, and the step goes on past a throw.
	 */
	private conversionConfirmed(id: string, txid: string, height: number): void {
		const conversion = this.assetConversion;
		if (!conversion) return;
		const { parked, reconnect } = conversion.confirmedAdoption(id);
		let peer: string | undefined;
		try {
			peer =
				this.config.finalOpening?.storage.loadFinalOpeningSession(id)?.peer;
		} catch {
			peer = undefined;
		}
		let recycled = false;
		const recycle = (): void => {
			if (!peer || recycled) return;
			recycled = true;
			this.peerManager?.recyclePeer(peer, 1000);
		};
		const report = (error: unknown): void =>
			this.emitContained(
				'error',
				Buffer.from(id, 'hex'),
				error instanceof Error ? error.message : String(error)
			);
		// The depth in its own containment: a throw is reported and the step
		// goes on (#2151 Step 5b, section 7).
		try {
			const seen = this.finalObservedFunding.get(id) ?? new Map();
			if (!seen.has(txid)) {
				seen.set(txid, { height, parentAtDepth: false });
				this.finalObservedFunding.set(id, seen);
			}
			this.updateFinalDepth(id);
		} catch (error) {
			report(error);
		}
		// A record to an asset gets its collateral marker (#2151 Step 5b,
		// section 4), in its own containment.
		try {
			this.recordMarker(id);
		} catch (error) {
			report(error);
		}
		try {
			// A connection reestablished before our record holds the parent's
			// nonces: it reconnects once, with no warning, and the peer
			// retransmits what it parked (v2.3 item 1).
			if (peer && reconnect) {
				if (!this.conversionReconnected.has(id)) {
					this.conversionReconnected.add(id);
					this.emitContained(
						'error',
						Buffer.from(id, 'hex'),
						"Asset conversion reconnects to exchange the new type's nonces"
					);
				}
				recycle();
			} else if (peer)
				for (const m of parked) {
					if (m.subtype !== undefined)
						this.handleAssetOpenFrame(peer, m.subtype, m.payload);
					else this.handleMessage(peer, m.type, m.payload);
				}
			this.emitContained(
				'splice:complete',
				Buffer.from(id, 'hex'),
				Buffer.from(txid, 'hex').reverse()
			);
			conversion.queueToldFor(id);
		} catch (error) {
			// The entry is gone: what it parked is dropped, and the peer
			// reconnects once to retransmit it (v2.4 item 8).
			recycle();
			report(error);
		}
	}

	/**
	 * Revert the channel's released conversion (#2151 Step 6a, section 8 and
	 * v1.1 items 3 and 4), on a conflict that reached its depth: a private
	 * hook, which the conflict exchange reaches (#2151 Step 6b, section 9)
	 * and tests reach by a cast. In one synchronous turn, before any write,
	 * it refuses by a throw a candidate seen at a block height or at depth on
	 * our chain view, or sampled at one by its lock entry (Q4), and an
	 * observed close other than a mempool-only close of the parent; the
	 * store's writer then refuses on disk facts. The row is the commit point
	 * (v1.2 item 3): after it the attempt record's close, the transport's
	 * revert, the void of our candidate (#2316), the lock's unregister, the
	 * depth and the host each run, a failure reported, and the next start's
	 * sweep closes a record left open.
	 */
	private revertConversion(id: string, conflict: IConversionConflict): void {
		const { readers, found } = this.revertChecks(id);
		const txid = found.candidate;
		readers.revertFinalConversion(id, found.digest, conflict);
		const report = (error: unknown): void =>
			this.emitContained(
				'error',
				Buffer.from(id, 'hex'),
				error instanceof Error ? error.message : String(error)
			);
		try {
			const open = readers.openConversionAttempt(id);
			if (open && open.attempt === found.funding.attempt)
				readers.closeRevertedConversionAttempt(id, open.sequence);
		} catch (error) {
			report(error);
		}
		this.assetConversion?.revert(id);
		// The watcher stops retrying our candidate, which cannot confirm now
		// (#2316), as at a close of the parent: a side that did not cancel
		// still holds a refused send of it. Our child went with the entry.
		this.emitContained('broadcast:void', [txid]);
		this.conversionLock?.unregister(id, txid);
		try {
			this.updateFinalDepth(id);
		} catch (error) {
			report(error);
		}
		// The host last (section 4): it never throws here.
		this.assetConversion?.tellEnded(id, found.digest);
	}

	/**
	 * A close of the channel just reported on a released branch of
	 * `handleFundingSpent` (#2151 Step 6c2, section 2.3 as amended by v1.1
	 * items 2 and 3 and v1.2 item 1). It ends the released conversion when
	 * the close spends the candidate's parent output and is 6 deep at the
	 * manager's tip, from a report whose reads began at that tip, while the
	 * candidate is neither observed at a height or at depth nor sampled by
	 * its lock entry. Only a report counts: a close the map holds and no
	 * report repeats is never read for depth, since a reorganisation that
	 * put the candidate where the close was leaves it stale. Never throws;
	 * `handleFundingSpent`'s answer is unchanged.
	 */
	private parentCloseReported(
		id: string,
		blockHeight: number,
		txid: string,
		spends: readonly string[]
	): void {
		if (blockHeight <= 0) return;
		this.releaseClosedSplices(id, blockHeight, txid, spends);
		try {
			// A stale report counts nothing: the next block's scan, which
			// starts at the new tip, reports again.
			if (reportCurrent(this) === false) return;
			const e = this.releasedConversion(id);
			const close = this.finalObservedClose.get(id);
			if (
				!e?.candidate ||
				!close ||
				!ChannelManager.closeSpendsParent(close, e)
			)
				return;
			if (this._currentBlockHeight - blockHeight + 1 < SPLICE_CONFLICT_DEPTH)
				return;
			if (
				this.candidateObserved(id, e.candidate)?.confirmed ||
				this.conversionLock?.sampled(id, e.candidate)
			)
				return;
			this.endOnParentClose(id, e.candidate, {
				txid: close.txid,
				height: blockHeight
			});
		} catch {
			// Contained: the next report tries again.
		}
	}

	/**
	 * The same report ends every splice of an output the close spent, at the
	 * same depth (#2311): none can confirm, so their wallet inputs are free.
	 */
	private releaseClosedSplices(
		id: string,
		blockHeight: number,
		txid: string,
		spends: readonly string[]
	): void {
		try {
			if (
				reportCurrent(this) === false ||
				this._currentBlockHeight - blockHeight + 1 < SPLICE_CONFLICT_DEPTH
			)
				return;
			const storage = this.config.finalOpening?.storage;
			if (storage)
				finalBranchReaders(storage)?.releaseClosedSpliceInputs(
					id,
					txid,
					spends
				);
		} catch {
			// Contained: the inputs stay bound and the next report tries again.
		}
	}

	/**
	 * End the channel's released conversion at a close of its parent
	 * (#2151 Step 6c2, sections 2.3 to 2.5), in one synchronous turn. The
	 * conversion is read strictly and bound to the released entry's
	 * candidate, so a conversion released since is never ended by an older
	 * close; one a record adopts writes nothing (v1.1 item 3). The row is
	 * the commit point: a throw before it is logged once per process and
	 * the next report tries again. A throw can also hide a row the device
	 * holds: the released entry then still stands, and each block calls this
	 * with no `close`, which writes nothing and finishes the end from that
	 * row, since a reorganisation may leave no close to report. After the row
	 * the attempt record's close, the transport's entry, the voided
	 * broadcasts, the lock's unregister, the depth, the report and the host
	 * each run, a failure reported, and the next start's sweep closes a
	 * record left open. The depth is not read again while a close is
	 * observed: the close branch of `handleFundingSpent` turned it off.
	 */
	private endOnParentClose(
		id: string,
		candidate: string,
		close?: { txid: string; height: number }
	): void {
		const storage = this.config.finalOpening?.storage;
		const readers = storage && finalBranchReaders(storage);
		if (!storage?.canConvertAssetChannels || !readers) return;
		let ended: { digest: string; attempt: string };
		try {
			const found = storage.releasedFinalConversions(id)[0];
			if (found?.candidate === candidate) {
				if (!close) return;
				const { digest, funding } = found;
				if (readers.conversionRebroadcastState(id, digest).adopted) return;
				readers.recordConversionParentClosed(id, digest, close);
				ended = { digest, attempt: funding.attempt };
			} else {
				const row = readers
					.endedConversions(id)
					.find(
						(c): boolean =>
							c.candidate === candidate && c.cause === 'parent-close'
					);
				if (!row) return;
				// With the row's own close, which a report's may differ from, it
				// is a repeat: nothing is appended.
				readers.recordConversionParentClosed(id, row.digest, row.conflict);
				ended = row;
			}
		} catch (error) {
			if (this.parentCloseFailed.has(id)) return;
			this.parentCloseFailed.add(id);
			try {
				conversionChainOf(this)?.log?.('conversion_parent_close_failed', {
					channelId: id,
					error: error instanceof Error ? error.message : String(error)
				});
			} catch {
				// A log is a diagnostic only.
			}
			return;
		}
		const report = (text: unknown): void =>
			this.emitContained(
				'error',
				Buffer.from(id, 'hex'),
				text instanceof Error ? text.message : String(text)
			);
		try {
			const open = readers.openConversionAttempt(id);
			if (open && open.attempt === ended.attempt)
				readers.closeParentClosedConversionAttempt(id, open.sequence);
		} catch (error) {
			report(error);
		}
		this.assetConversion?.parentClosed(id);
		// The watcher stops retrying our candidate and our recorded cancel,
		// neither of which can confirm now.
		let cancel: string | undefined;
		try {
			const recorded = readers.conversionCancelled(id, ended.digest);
			if (recorded)
				cancel = bitcoin.Transaction.fromHex(recorded.transaction).getId();
		} catch {
			cancel = undefined;
		}
		this.emitContained('broadcast:void', [
			candidate,
			...(cancel ? [cancel] : [])
		]);
		this.conversionLock?.unregister(id, candidate);
		// A reorganisation that put the candidate where the close was cleared
		// the close, and the entry that just went held the depth.
		if (!this.finalObservedClose.has(id))
			try {
				this.updateFinalDepth(id);
			} catch (error) {
				report(error);
			}
		report(CONVERSION_PARENT_CLOSE_TEXTS.parentClosed);
		this.assetConversion?.tellEnded(id, ended.digest);
	}

	/**
	 * Why the revert hook would refuse now, with nothing written (#2151 Step
	 * 6b, section 6): its own checks, then the store writer's disk checks,
	 * dry, each the same code as the hook's, so the two cannot drift. The
	 * exchange asks only while this is undefined, so a peer's agreed = 1
	 * strands us only through a change of our own between the ask and the
	 * ack, or Q4's deep reorganisation (v1.1 item 13). It does not check
	 * that a named candidate is the released one; the receiver checks that
	 * first. Since #2151 Step 6c1 (v1.1 item 6) the text comes with its
	 * kind, for the cancel's own wording; the texts are unchanged. Never
	 * throws.
	 */
	private revertRefusal(id: string): IConversionRevertRefusal | undefined {
		let text: string | undefined;
		try {
			const { readers, found } = this.revertChecks(id);
			text = readers.revertFinalConversionRefusal(id, found.digest);
		} catch (error) {
			text = error instanceof Error ? error.message : String(error);
		}
		if (text === undefined) return undefined;
		// Each kind by its exported text: the store's disk checks give lock,
		// exit and closing, the hook's chain view inBlock and closed; any
		// other throw has no kind of its own.
		const T = CONVERSION_REVERT_TEXTS;
		const kind: ConversionRevertKind =
			text === T.locked
				? 'lock'
				: text === T.exitRequested
				? 'exit'
				: text === T.closing
				? 'closing'
				: text === T.inBlock
				? 'inBlock'
				: text === T.closed
				? 'closed'
				: 'other';
		return { kind, text };
	}

	/**
	 * Start converting a generation 6 channel to its other type under the
	 * host's agreement `reference`, 1 to 64 bytes (#2151 E1, A1.2). Either
	 * side may start. It resolves once the terms are sent, with the attempt
	 * they were sent under, and rejects with the end's text when the attempt
	 * ends before (`ASSET_CONVERSION_START_TEXTS`, and every text that begins
	 * "Asset conversion requires ", are its refusals).
	 */
	async startConversion(
		channelId: Buffer,
		request: { reference: Buffer }
	): Promise<IConversionStartResult> {
		const conversion = this.assetConversion;
		if (!conversion) throw new Error(ASSET_CONVERSION_START_TEXTS.notOffered);
		const id = channelId.toString('hex');
		const started = await conversion.start(id, request);
		return { started: true, channelId: id, ...started };
	}

	/**
	 * Cancel the channel's released conversion (#2151 Step 6c1, section 3):
	 * the host signs this side's own double-spend of its reserved input,
	 * which is checked, recorded, then broadcast. Both sides revert once it
	 * is 6 blocks deep. A repeat answers the recorded cancel, `repeated`,
	 * and broadcasts it again; the host is never asked twice for one
	 * record. Without `feeratePerKw` the conversion feerate estimate is the
	 * target. The target is capped at 250,000 sat/kw (1,000 sat/vB), whatever
	 * its source; the fee floor (the candidate's whole fee plus 1 sat per
	 * vbyte) is not, so the host may pay more than the cap. A refusal throws
	 * its text (`ASSET_CONVERSION_CANCEL_TEXTS`).
	 */
	async cancelConversion(
		channelId: Buffer,
		options: { feeratePerKw?: number } = {}
	): Promise<Omit<IConversionCancelResult, 'broadcastOk' | 'broadcastError'>> {
		const conversion = this.assetConversion;
		if (!conversion) throw new Error(ASSET_CONVERSION_CANCEL_TEXTS.notOffered);
		return conversion.cancel(
			channelId.toString('hex'),
			options.feeratePerKw,
			'operator'
		);
	}

	/**
	 * Raise the fee of the channel's released conversion with a child of
	 * this side's own candidate output (#2151 Step 6d, section 4): the fee
	 * payer's host signs it, and it is checked, recorded, then sent after
	 * our candidate. A repeat answers the recorded child, `repeated`, and
	 * sends both again; once a child is recorded the host is not asked again.
	 * Without `feeratePerKw` the conversion feerate estimate is the target,
	 * capped at 250,000 sat/kw (1,000 sat/vB) as the cancel's is. A refusal
	 * throws its text (`ASSET_CONVERSION_BUMP_TEXTS`).
	 */
	async bumpConversion(
		channelId: Buffer,
		options: { feeratePerKw?: number } = {}
	): Promise<Omit<IConversionBumpResult, 'broadcastOk' | 'broadcastError'>> {
		const conversion = this.assetConversion;
		if (!conversion) throw new Error(ASSET_CONVERSION_BUMP_TEXTS.notOffered);
		return conversion.bump(channelId.toString('hex'), options.feeratePerKw);
	}

	/**
	 * The revert hook's refusals before its write (#2151 Step 6a, v1.1 item
	 * 4), shared with its dry run: the wallet, the release, our chain view's
	 * sighting of the candidate, and an observed close. It throws the first.
	 */
	private revertChecks(id: string): {
		readers: IFinalBranchReaders;
		found: IReleasedFinalConversion;
	} {
		const storage = this.config.finalOpening?.storage;
		const readers = storage && finalBranchReaders(storage);
		if (!storage?.canConvertAssetChannels || !readers)
			throw new Error('Conversion exits require an original conversion wallet');
		const found = storage.releasedFinalConversions(id)[0];
		if (!found) throw new Error('Conversion exits were not released');
		const T = CONVERSION_REVERT_TEXTS;
		const txid = found.candidate;
		const seen = this.finalObservedFunding.get(id)?.get(txid);
		if (
			(seen && seen.height > 0) ||
			this.finalDepthByChannel.get(id)?.has(txid) ||
			this.conversionLock?.sampled(id, txid)
		)
			throw new Error(T.inBlock);
		// Only a mempool-only close of the parent leaves the revert open: the
		// candidate and that close spend one output.
		const close = this.finalObservedClose.get(id);
		const parent =
			bitcoin.Transaction.fromHex(found.funding.terms.parent).getId() +
			':' +
			found.funding.terms.parentIndex;
		if (
			close &&
			(ChannelManager.confirmedClose(close) || !close.spends?.includes(parent))
		)
			throw new Error(T.closed);
		return { readers, found };
	}

	/** The channel's reverted conversions, read tolerantly; none on a store that cannot convert (#2151 Step 6a). */
	private revertedConversions(id: string): IRevertedConversion[] {
		const storage = this.config.finalOpening?.storage;
		if (!storage?.canConvertAssetChannels) return [];
		try {
			return finalBranchReaders(storage)?.revertedConversions(id) ?? [];
		} catch {
			return [];
		}
	}

	/** The reverted conversion whose candidate is `txid`, display order. */
	private revertedCandidate(
		id: string,
		txid: string
	): IRevertedConversion | undefined {
		return this.revertedConversions(id).find(
			(r): boolean => r.candidate === txid
		);
	}

	/**
	 * A splice_locked naming a reverted candidate, from the channel's peer
	 * (#2151 Step 6a, v1.1 item 5): dropped with no report and no warning,
	 * since the peer may lock before it hears of the revert. Never throws.
	 */
	private revertedConversionLock(peer: string, payload: Buffer): boolean {
		try {
			if (payload.length !== 64) return false;
			const storage = this.config.finalOpening?.storage;
			if (!storage?.canConvertAssetChannels) return false;
			const id = payload.subarray(0, 32).toString('hex');
			if (storage.loadFinalOpeningSession(id)?.peer !== peer) return false;
			const txid = Buffer.from(payload.subarray(32, 64))
				.reverse()
				.toString('hex');
			return !!this.revertedCandidate(id, txid);
		} catch {
			return false;
		}
	}

	/**
	 * A splice_locked naming the funding of the channel's latest record, from
	 * the channel's peer, once a conversion adopted that record (#2151 Step
	 * 5a, 2.5): dropped with no warning. Never throws.
	 */
	private adoptedConversionLock(peer: string, payload: Buffer): boolean {
		try {
			if (payload.length !== 64) return false;
			const storage = this.config.finalOpening?.storage;
			if (!storage?.canConvertAssetChannels) return false;
			const id = payload.subarray(0, 32).toString('hex');
			const latest = channelTypeRecordsOf(storage, id).at(-1);
			if (!latest || storage.loadFinalOpeningSession(id)?.peer !== peer)
				return false;
			const txid = Buffer.from(payload.subarray(32, 64))
				.reverse()
				.toString('hex');
			return (
				bitcoin.Transaction.fromHex(latest.funding.fundingTxHex).getId() ===
					txid &&
				finalBranchReaders(storage)?.conversionOfFunding(id, txid) !== undefined
			);
		} catch {
			return false;
		}
	}

	/**
	 * A released conversion's peer sent an update (#2151 Step 4c1, 10.2): a
	 * warning when the channel id can carry one, then a disconnect, so the
	 * next connection starts again from channel_reestablish.
	 */
	private refuseReleasedPeer(peer: string, id: string, text: string): void {
		const channelId = Buffer.from(id, 'hex');
		if (canScopeWireError(channelId))
			this.sendMessage(
				peer,
				MessageType.WARNING,
				encodeErrorMessage({ channelId, data: clampWireErrorData(text) })
			);
		this.disconnectPeerForViolation(peer, text, true);
	}

	/**
	 * Whether `spendingTx`, spending the channel's live funding, is a released
	 * asset conversion candidate (#2151 Step 4c1, 7.3): the parent's watch
	 * then reads it as the successor, not a close. A giver without
	 * `conversion-funded` records it once. Contained: never throws.
	 * @internal
	 */
	observeConversionSpend(
		idHex: string,
		spendingTx: bitcoin.Transaction,
		_height: number
	): boolean {
		// A reverted candidate first (#2151 Step 6a, v1.1 item 8), with the
		// spend's height; the parameter keeps its published name.
		if (this.revertedSpend(idHex, spendingTx, _height)) return true;
		return !!this.assetConversion?.releasedSpend(idHex, spendingTx, true);
	}

	/**
	 * A reverted candidate's spend of the parent (#2151 Step 6a, section 5,
	 * v1.1 item 8 and v1.2 item 2): neither a close nor a successor, as
	 * whichever of the chain watcher's successor test and handleFundingSpent
	 * sees it first reads it. At any height, the mempool included, the
	 * channel is held in memory at once and the late confirmation reported
	 * once per process; at a block height the residual is written as well,
	 * after which the hold reads from disk. No funds move. A held channel's
	 * claims run as usual. Never throws.
	 */
	private revertedSpend(
		id: string,
		tx: bitcoin.Transaction,
		height: number
	): boolean {
		const r = this.revertedCandidate(id, tx.getId());
		if (!r) return false;
		this.conversionHolds.set(id, true);
		this.revertHolds.add(id);
		if (!this.revertReports.has(id)) {
			this.revertReports.add(id);
			this.emitContained(
				'error',
				Buffer.from(id, 'hex'),
				CONVERSION_REVERT_TEXTS.confirmedLate
			);
		}
		if (height > 0)
			try {
				finalBranchReaders(
					this.config.finalOpening!.storage
				)?.recordConversionRevertedConfirmed(id, r.digest, r.candidate, height);
			} catch (error) {
				// The next sighting at a height writes it.
				this.emitContained(
					'error',
					Buffer.from(id, 'hex'),
					error instanceof Error ? error.message : String(error)
				);
			}
		return true;
	}

	/**
	 * The hold's text (#2151 Step 6a, section 5): the late confirmation's
	 * once a reverted candidate was seen spending the parent, in this
	 * process or with its residual on disk; then, since #2366, a refused
	 * adoption's while it stands; else 5b's.
	 */
	private holdText(id: string): string {
		if (
			this.revertHolds.has(id) ||
			this.revertedConversions(id).some((r): boolean => !!r.residual)
		)
			return CONVERSION_REVERT_TEXTS.confirmedLate;
		return this.conversionRefusedHold(id)
			? CONVERSION_LOCK_TEXTS.refusedHeld
			: CONVERSION_LOCK_TEXTS.leftChain;
	}

	/** Whether a refused adoption holds the channel (#2366), read tolerantly: a throw answers false. */
	private conversionRefusedHold(id: string): boolean {
		const storage = this.config.finalOpening?.storage;
		if (!storage?.canConvertAssetChannels) return false;
		try {
			return !!finalBranchReaders(storage)?.conversionAdoptionRefused(id);
		} catch {
			return false;
		}
	}

	/**
	 * Whether `spendingTxid`, spending the channel's funding output `spent`,
	 * is the channel's next funding (#2151 Step 5b, section 1 and v1.1 item
	 * 4): walking from the live funding back through each funding's parent,
	 * the funding whose parent is `spent` has that txid. The live funding is
	 * the current era's adopted plain splice, else the latest
	 * `channel-type` record's funding (#2151 Step 5c2a, section 5), so a
	 * spend of the record's funding by its adopted in-era splice is lineage.
	 * Such a spend is the type change or an adopted splice, not a close.
	 * Read behind the row count, then the records, then the fundings; a
	 * channel with no record answers false with no scope read. Contained: a
	 * throw answers false and is reported once.
	 * @internal
	 */
	fundingLineageSpend(
		idHex: string,
		spent: { txid: string; outputIndex: number },
		spendingTxid: string
	): boolean {
		return this.lineageSpends(idHex, spendingTxid, [spent]);
	}

	/**
	 * Whether `txid`, spending `spends`, is an asset record's own pending
	 * in-era candidate (#2151 Step 5c2b1, section 7 and v1.1 item 21): the
	 * coordinator names it a splice, or it is a candidate in the era's
	 * pending list, which holds it when the coordinator has no entry (5c2a
	 * v1.1 item 12). The candidate is fixed and signed by us, so its spend
	 * is never a close. A commitment on the record's funding is in neither.
	 * A read that throws answers false, so the spend is read as a close.
	 */
	private assetEraSuccessor(
		id: string,
		txid: string,
		spends: readonly string[]
	): boolean {
		if (
			this.assetSpliceConfirmation?.fundingSpend(id, txid, spends) === 'splice'
		)
			return true;
		try {
			return this.config
				.finalOpening!.storage.loadAssetSpliceFundingInfo(id)
				.pending.some((e): boolean => e.candidate.fundingTxid === txid);
		} catch {
			return false;
		}
	}

	/** The lineage test over several spent outputs: any of them (v1.2 item 10). */
	private lineageSpends(
		idHex: string,
		spendingTxid: string,
		spends: readonly { txid: string; outputIndex: number }[]
	): boolean {
		const storage = this.config.finalOpening?.storage;
		const readers = storage && finalBranchReaders(storage);
		if (!readers) return false;
		try {
			if (!readers.finalBranchRows(idHex)) return false;
			if (!channelTypeRecordsOf(storage, idHex).length) return false;
			const live = storage.loadFinalChannelType(idHex)!.funding;
			const key = (o: { txid: string; outputIndex: number }): string =>
				o.txid + ':' + o.outputIndex;
			const fundings = new Map(
				readers
					.finalChannelFundings(idHex)
					.map((f): [string, IFinalChannelFunding] => [key(f), f])
			);
			const targets = new Set(spends.map(key));
			const seen = new Set<string>();
			let f = fundings.get(key(live));
			while (f?.parent && !seen.has(key(f))) {
				seen.add(key(f));
				if (targets.has(key(f.parent))) return f.txid === spendingTxid;
				f = fundings.get(key(f.parent));
			}
			return false;
		} catch (error) {
			if (!this.lineageReports.has(idHex)) {
				this.lineageReports.add(idHex);
				this.emitContained(
					'error',
					Buffer.from(idHex, 'hex'),
					error instanceof Error ? error.message : String(error)
				);
			}
			return false;
		}
	}

	private deliverFinalUpdate(
		channelId: Buffer,
		message: IFinalOpeningMessage
	): void {
		switch (message.type) {
			case MessageType.UPDATE_ADD_HTLC: {
				const add = decodeUpdateAddHtlcMessage(message.payload);
				this.emit(
					'htlc:forwarded',
					channelId,
					add.id,
					add.amountMsat,
					add.paymentHash
				);
				return;
			}
			case MessageType.UPDATE_FULFILL_HTLC: {
				const done = decodeUpdateFulfillHtlcMessage(message.payload);
				this.recordPreimage(sha256(done.paymentPreimage), done.paymentPreimage);
				this.emit(
					'htlc:fulfilled',
					channelId,
					done.id,
					done.paymentPreimage,
					true
				);
				return;
			}
			case MessageType.UPDATE_FAIL_HTLC: {
				const failed = decodeUpdateFailHtlcMessage(message.payload);
				this.emit(
					'htlc:failed',
					channelId,
					failed.id,
					failed.reason,
					undefined
				);
				return;
			}
			case MessageType.UPDATE_FAIL_MALFORMED_HTLC: {
				const failed = decodeUpdateFailMalformedHtlcMessage(message.payload);
				this.emit(
					'htlc:failed',
					channelId,
					failed.id,
					failed.sha256OfOnion,
					failed.failureCode
				);
				return;
			}
		}
	}

	private sendFinalUpdate(
		id: string,
		type: MessageType,
		payload: Buffer
	): ChannelResult {
		try {
			if (!this.finalTransport) throw new Error('Final transport unavailable');
			this.finalTransport.localUpdate(id, type, payload);
			return { ok: true, actions: [] };
		} catch (err) {
			const pending = this.finalUpdateStatus(id, true)?.pending;
			// Once admitted, a send or signer failure is recoverable through reestablish.
			// The node must retain the payment record and mapping to this HTLC.
			// `pending` is the oldest waiting update, so an add staged behind
			// another is found by its id instead: the id is the ledger's next,
			// read in this same turn, so an offer at it is this add (#2187
			// Step 1, the diff review's MUST-1).
			if (
				(pending?.direction === 'local' &&
					pending.type === type &&
					pending.payload.equals(payload)) ||
				(type === MessageType.UPDATE_ADD_HTLC &&
					!!this.config.finalOpening?.storage.loadFinalOfferedHtlc(
						id,
						payload.readBigUInt64BE(32)
					))
			)
				return { ok: true, actions: [], sendsWithheld: true };
			return {
				ok: false,
				actions: [],
				admissionRejected: true,
				// A conversion's hold reads as its own text (#2151 Step 5b, the
				// hold's too, since Step 6a, v1.4 item 2, the late
				// confirmation's, and since #2366 a refused adoption's).
				error:
					err instanceof Error &&
					(err.message === ASSET_CONVERSION_TEXTS.held ||
						err.message === CONVERSION_LOCK_TEXTS.leftChain ||
						err.message === CONVERSION_REVERT_TEXTS.confirmedLate ||
						err.message === CONVERSION_LOCK_TEXTS.refusedHeld)
						? err.message
						: String(err)
			};
		}
	}

	/**
	 * #2187 Step 6c2 (3.2 with v1.1 MUST-1): why the channel's asset
	 * payments hold a conversion now, behind the switch, a host that
	 * declares the payments version and a final opening store: T5 while
	 * its asset update round is in flight, or a record of one stands at its
	 * next height that no refusal or drop of its attempt follows (the
	 * outbox's `standing` is not read: it stays true on an idle channel
	 * after a refused round); T6 while a forward over it owes its upstream
	 * settle or fail. A read that throws answers its message.
	 */
	private conversionPaymentsHold(id: string): string | undefined {
		const storage = this.config.finalOpening?.storage;
		if (
			!assetSplicePayments.enabled ||
			this.config.auxiliaryChannels?.dualFunding?.assetSplicePaymentsVersion !==
				1 ||
			!storage
		)
			return undefined;
		try {
			if (this.assetProfileChannel(id)) {
				const head = storage.assetSpliceUpdateHead(id);
				if (
					head.inProgress ||
					rememberedAssetUpdate(storage, id, head.nextNumber)
				)
					return CONVERSION_PAYMENTS_TEXTS.round;
			}
			if (this.conversionForwardOwed?.(id))
				return CONVERSION_PAYMENTS_TEXTS.owed;
		} catch (err) {
			return err instanceof Error ? err.message : String(err);
		}
		return undefined;
	}

	/**
	 * An asset channel of the private splice profile whose HTLCs go through
	 * the outbox (#2187 Step 3b, section 3): the switch, read live, and a
	 * host that declares the payments version. False otherwise, and every
	 * method runs as before.
	 */
	private assetPaymentsChannel(idHex: string): boolean {
		if (
			!assetSplicePayments.enabled ||
			!this.assetUpdates ||
			this.config.auxiliaryChannels?.dualFunding?.assetSplicePaymentsVersion !==
				1
		)
			return false;
		return this.assetProfileChannel(idHex);
	}

	/** What the asset close reads of the manager (#2226). */
	private assetClosePorts(): IAssetClosePorts {
		const storage = this.config.finalOpening!.storage;
		// The close's peer, with the connection's state read by `connection`.
		const closePeer = (
			id: string,
			connection: (id: string) => boolean | undefined
		): string | undefined => {
			const opening = storage.loadFinalDaemonOpening(id);
			const peer = opening?.session.peer;
			return peer &&
				opening.readyExchanged &&
				!opening.exitToBroadcast &&
				!this.finalObservedClose.has(id) &&
				this.assetProfileChannel(id) &&
				connection(id) &&
				assetCloseNegotiated(
					this.config.localFeatures,
					this.peerManager?.getPeer(peer)?.getRemoteInit()?.features
				)
				? peer
				: undefined;
		};
		return {
			knownPeer: (id) => storage.loadFinalOpeningSession(id)?.peer,
			peer: (id): string | undefined =>
				closePeer(
					id,
					(k) =>
						this.finalTransport?.connected(k) &&
						!this.assetConversion?.peerHolds(k)
				),
			// A peer's shutdown read in the turn of its reestablish waits for it.
			reestablishing: (id): string | undefined =>
				closePeer(id, (k) => this.finalTransport?.reestablishing(k)),
			live: (id): boolean => {
				try {
					return this.assetUpdateHeight(id) !== undefined;
				} catch {
					return false;
				}
			},
			splicing: (id) => !!this.assetSplice?.negotiating(id),
			busy: (id) =>
				!!this.assetSplice?.negotiating(id) ||
				this.conversionRefusal(id, true) !== undefined ||
				this.assetConversion?.refusesClose(id) !== undefined ||
				this.conversionPaymentsHold(id) !== undefined,
			terms: () => ({
				script: this.getDefaultShutdownScript(),
				feeratePerKw:
					this.config.getClosingFeeratePerKw?.() ??
					this.config.localConfig?.feeratePerKw ??
					1000
			}),
			height: () => this._currentBlockHeight,
			send: (peer, type, payload): void =>
				this.sendMessage(peer, type, payload),
			broadcast: (raw): void => {
				this.emit('broadcast:tx', raw);
			},
			report: (id, reason): void =>
				this.emitContained('error', Buffer.from(id, 'hex'), reason),
			closing: (id): void => {
				this.assetUpdates?.shutdown(id);
				this.assetSplice?.endForClose(id);
			}
		};
	}

	/**
	 * An asset channel of the private splice profile by its stored opening
	 * alone, whatever the switch and the host (#2187 Step 4a, v1.1 MUST-3):
	 * no `Channel`, and an opening whose current type is asset. The node's
	 * outgoing view reads a mapped part on one as offered until its end is
	 * delivered, never as gone. The requested exit is not selected: the chain
	 * watcher reports an HTLC's end once, and a throw here would lose it (#2363).
	 */
	private assetProfileChannel(idHex: string): boolean {
		if (this.channels.has(idHex)) return false;
		const storage = this.config.finalOpening?.storage;
		if (!storage?.canRecoverAssetSplice) return false;
		const session = storage.loadFinalOpeningSession(idHex);
		return !!session && this.currentAssetType(idHex, !!session.assetEvidence);
	}

	/**
	 * Whether a final channel is going to the chain: a close was observed,
	 * or its opening holds an exit. The node reads it for an offered part of
	 * a channel of the private splice profile too (#2187 Step 4a, v1.1
	 * MUST-3).
	 */
	private finalChannelClosing(idHex: string): boolean {
		return (
			this.finalObservedClose.has(idHex) ||
			!!this.config.finalOpening?.storage.loadFinalDaemonOpening(idHex)
				?.exitToBroadcast
		);
	}

	/**
	 * Whether a final channel's observed close is confirmed and 6 deep at
	 * `tip` (#2187 Step 6d, 2.3): its commitment is fixed, the claims read
	 * their decisions themselves, and no exit is left to request. Nothing
	 * is read from the store. The node reads it by name.
	 */
	// @ts-expect-error read only by the node, by name, so this file sees no read
	private finalChannelClosed(idHex: string, tip: number): boolean {
		const height = this.finalObservedClose.get(idHex)?.height;
		return (
			height !== undefined && height > 0 && tip - height >= FINAL_CLOSED_DEPTH
		);
	}

	/**
	 * This side's offered HTLCs of a channel of the private splice profile,
	 * committed and pending, and its next HTLC id, from one outbox read
	 * (#2187 Step 4a, v1.1 SHOULD-1); undefined off the profile. No delivery,
	 * intent stage or listing row is read. The node's outgoing view and its
	 * never-sent pass read it, not the whole info.
	 */
	assetPaymentsOffered(channelId: Buffer):
		| {
				htlcs: {
					id: bigint;
					paymentHash: Buffer;
					amountMsat: bigint;
					cltvExpiry: number;
				}[];
				nextLocalHtlcId: bigint;
		  }
		| undefined {
		const idHex = channelId.toString('hex');
		if (!this.assetPaymentsChannel(idHex)) return undefined;
		const outbox = assetUpdateOutbox(this.config.finalOpening!.storage, idHex);
		return {
			htlcs: [
				...(outbox.head.committed?.htlcs ?? [])
					.filter((h): boolean => h.offeredBy === 'local')
					.map(
						(
							h
						): {
							id: bigint;
							paymentHash: Buffer;
							amountMsat: bigint;
							cltvExpiry: number;
						} => ({
							id: BigInt(h.id),
							paymentHash: Buffer.from(h.paymentHash, 'hex'),
							amountMsat: BigInt(h.amountMsat),
							cltvExpiry: h.cltvExpiry
						})
					),
				...outbox.adds.map(
					(
						e
					): {
						id: bigint;
						paymentHash: Buffer;
						amountMsat: bigint;
						cltvExpiry: number;
					} => ({
						id: e.change.htlc.id,
						paymentHash: Buffer.from(e.change.htlc.paymentHash),
						amountMsat: e.change.htlc.amountMsat,
						cltvExpiry: e.change.htlc.cltvExpiry
					})
				)
			],
			nextLocalHtlcId: outbox.nextLocalHtlcId
		};
	}

	/**
	 * How this side's add `htlcId` of a channel of the private splice
	 * profile ended (#2187 Step 5a, section 7 with v1.1 MUST-4 and
	 * SHOULD-1), from one outbox read and one history read: 'offered',
	 * 'fulfil-undelivered', 'fulfilled' with its preimage, 'failed', 'closed'
	 * (never offered) or 'none' (no add of it with `paymentHash`). Undefined
	 * off the profile, before any read. The node reads a forward's outgoing
	 * leg by it, never by an absence. An add still offered that the chain
	 * timed out reads 'timed-out' (#2187 Step 6a, section 4.4).
	 */
	assetPaymentsOfferedEnd(
		channelId: Buffer,
		htlcId: bigint,
		paymentHash?: Buffer
	):
		| {
				end:
					| 'offered'
					| 'fulfil-undelivered'
					| 'fulfilled'
					| 'failed'
					| 'closed'
					| 'none'
					| 'timed-out';
				preimage?: Buffer;
		  }
		| undefined {
		const idHex = channelId.toString('hex');
		if (!this.assetPaymentsChannel(idHex)) return undefined;
		const storage = this.config.finalOpening!.storage;
		const read = assetUpdateOfferedEnd(storage, idHex, htlcId, paymentHash);
		// The chain's record, the existing htlc-timeout key, read with no write.
		return read.end === 'offered' &&
			paymentHash &&
			storage.finalHtlcTimedOut(idHex, paymentHash, htlcId)
			? { end: 'timed-out' }
			: read;
	}

	/**
	 * Issue #2404: the height at which this side's add of a channel of the
	 * private splice profile is closed as never offered, while it is in no
	 * round of this side; undefined once it is in one, and off the profile.
	 * The node reads it by name.
	 */
	// @ts-expect-error read only by the node, by name, so this file sees no read
	private assetPaymentsUnofferedDue(
		channelId: Buffer,
		htlcId: bigint,
		paymentHash: Buffer
	): number | undefined {
		const idHex = channelId.toString('hex');
		if (!this.assetPaymentsChannel(idHex)) return undefined;
		const storage = this.config.finalOpening!.storage;
		return assetUpdateUnofferedDue(
			storage,
			idHex,
			assetUpdateOutbox(storage, idHex),
			htlcId,
			paymentHash
		);
	}

	/**
	 * A peer's HTLC of a channel of the private splice profile as the
	 * acknowledged state lists it, with its add's onion and host record, and
	 * how this side resolved it in its outbox or a remembered intent (#2187
	 * Step 4b, section 1): one received-HTLC read and one outbox read.
	 * Undefined off the profile, before any read, and when the state lists
	 * no peer HTLC at that id. The node's final hop, its sets and its hold
	 * sweeper read it, since no public view carries the onion.
	 */
	assetPaymentsReceivedHtlc(
		channelId: Buffer,
		htlcId: bigint
	):
		| {
				amountMsat: bigint;
				paymentHash: Buffer;
				cltvExpiry: number;
				allocations: IAssetUpdateAmount[];
				onion?: Buffer;
				hostRecord?: Buffer;
				resolved?: 'fulfill' | 'fail';
				/** Under mainnet's rules: the peer already has as many open as this side takes. */
				overLimit?: true;
				onChain?: true;
		  }
		| undefined {
		const idHex = channelId.toString('hex');
		if (!this.assetPaymentsChannel(idHex)) return undefined;
		const storage = this.config.finalOpening!.storage;
		const htlc = assetUpdateReceivedHtlc(storage, idHex, htlcId);
		if (!htlc) return undefined;
		const outbox = assetUpdateOutbox(storage, idHex);
		const own = outbox.ownResolutions.get('peer/' + htlcId);
		const overLimit =
			this.finalRules() &&
			assetUpdateTakenBefore(outbox, htlcId) >= this.maxAssetHtlcs();
		return {
			amountMsat: htlc.amountMsat,
			paymentHash: Buffer.from(htlc.paymentHash),
			cltvExpiry: htlc.cltvExpiry,
			allocations: htlc.allocations.map(
				(a): IAssetUpdateAmount => ({ assetId: a.assetId, units: a.units })
			),
			...(htlc.onion && { onion: Buffer.from(htlc.onion) }),
			...(htlc.hostRecord?.length && {
				hostRecord: Buffer.from(htlc.hostRecord)
			}),
			// A malformed fail is a fail.
			...(own && {
				resolved:
					own.kind === 'fulfill' ? ('fulfill' as const) : ('fail' as const)
			}),
			...(overLimit && { overLimit: true as const }),
			// The channel is going to the chain (#2187 Step 6a, section 6).
			...(this.finalChannelClosing(idHex) && { onChain: true as const })
		};
	}

	/**
	 * Whether a channel of the private splice profile takes the fulfils of
	 * a received HTLC now, or once its peer is back, and how many HTLCs it
	 * holds toward this node at once (#2187 Step 4b, section 1). Undefined
	 * off the profile, before any read. Ready is the opening's exchanged
	 * ready, no close or exit, no conversion refusal or hold, and its
	 * funding verified, or an adopted splice being proved again (#2398);
	 * now adds the pair on the connection, later the peer away. The count
	 * is the fewer of the HTLCs either side accepts, 0 without negotiated
	 * limits, and under mainnet's rules no more than `maxAssetHtlcs`. No
	 * journal is read.
	 */
	assetPaymentsReceiving(
		channelId: Buffer
	): { now: boolean; later: boolean; maxHtlcs: number } | undefined {
		const idHex = channelId.toString('hex');
		if (!this.assetPaymentsChannel(idHex)) return undefined;
		// The node's profile predicate is this read, so the exit is not selected
		// here either (see assetProfileChannel).
		const storage = this.config.finalOpening!.storage;
		const ready =
			!!storage.loadFinalLocalChannelReady(idHex) &&
			!!storage.loadFinalPeerChannelReady(idHex) &&
			!this.finalChannelClosing(idHex) &&
			this.conversionRefusal(idHex) === undefined &&
			!this.assetConversion?.held(idHex) &&
			(this.assetUpdateHeight(idHex) !== undefined ||
				this.assetSpliceReproving(idHex));
		const limits = storage.loadFinalOpeningSession(idHex)?.updateLimits;
		return {
			now: ready && this.assetUpdates!.takesAdds(idHex),
			later: ready && !this.finalTransport?.connected(idHex),
			maxHtlcs: limits
				? Math.min(
						limits.local.maxAcceptedHtlcs,
						limits.remote.maxAcceptedHtlcs,
						this.finalRules() ? this.maxAssetHtlcs() : Infinity
				  )
				: 0
		};
	}

	/**
	 * Whether this node fulfilled a peer's HTLC of `paymentHash` on a channel
	 * of the private splice profile, read off its own resolution, which the
	 * journal keeps after the HTLC has left the channel (issue #2240): one
	 * outbox read. False off the profile, before any read.
	 */
	assetPaymentsReceivedFulfilled(
		channelId: Buffer,
		htlcId: bigint,
		paymentHash: Buffer
	): boolean {
		const idHex = channelId.toString('hex');
		if (!this.assetPaymentsChannel(idHex)) return false;
		const own = assetUpdateOutbox(
			this.config.finalOpening!.storage,
			idHex
		).ownResolutions.get('peer/' + htlcId);
		return own?.kind === 'fulfill' && sha256(own.preimage).equals(paymentHash);
	}

	/**
	 * An asset channel of the private splice profile in the shape of
	 * `IAuxiliaryChannelInfo` (#2187 Step 4a, section 1 with v1.1 SHOULD-2),
	 * from one read of its view: undefined unless the switch is on and the
	 * host declares the payments version, and for any other channel. It
	 * reports no asset balances, which the host keeps from the views it
	 * signed. It throws what the store throws: every send path reads it
	 * before anything is written.
	 */
	assetPaymentsChannelInfo(
		channelId: Buffer
	): IAuxiliaryChannelInfo | undefined {
		const idHex = channelId.toString('hex');
		if (!this.assetPaymentsChannel(idHex)) return undefined;
		const storage = this.config.finalOpening!.storage;
		const view = assetUpdateChannelView(storage, idHex);
		const row = this.finalOpeningInfo(channelId)[0];
		const peerPubkey = this.getPeerForChannel(channelId);
		const terms = storage.loadFinalDaemonOpening(idHex)?.session.terms;
		if (!row || !peerPubkey || !terms) return undefined;
		const alias = this.finalAliases(channelId)[0]?.local;
		const dust = Math.max(
			terms.localDustLimitSatoshis,
			terms.remoteDustLimitSatoshis
		);
		return {
			kind: 'profile',
			channelId: Buffer.from(channelId),
			temporaryChannelId: Buffer.from(channelId),
			peerPubkey,
			// NORMAL while the channel takes an add now, as the overlay's
			// (v1.1 SHOULD-2); the listing row's state otherwise.
			state:
				row.state === ChannelState.CHANNEL_READY &&
				this.assetUpdates!.takesAdds(idHex)
					? ChannelState.NORMAL
					: row.state,
			channelData: Buffer.alloc(0),
			nextLocalHtlcId: view.nextLocalHtlcId,
			localBalanceMsat: row.localBalanceMsat,
			remoteBalanceMsat: row.remoteBalanceMsat,
			dustLimitSatoshis: BigInt(dust),
			...(alias && { shortChannelId: Buffer.from(alias) }),
			...(view.outcomes > 0 && { undeliveredOutcomes: view.outcomes }),
			...(view.outbox > 0 && { outbox: view.outbox }),
			...(view.undelivered > 0 && { undelivered: view.undelivered }),
			...(view.roundInProgress && { roundInProgress: true as const }),
			...(this.assetUpdates!.roundStuck(idHex) !== undefined && {
				roundStuck: true as const
			}),
			...(this.assetCloseRecovered(idHex) && { closeRecovered: true as const }),
			htlcs: view.htlcs.map(
				(h): IAuxiliaryChannelHtlc => ({
					htlcId: h.id,
					direction: h.offeredBy === 'local' ? 'offered' : 'received',
					paymentHash: Buffer.from(h.paymentHash),
					wireAmountMsat: h.amountMsat,
					cltvExpiry: h.cltvExpiry,
					auxiliaryAmount: h.allocations.reduce(
						(sum, a): bigint => sum + a.units,
						0n
					),
					customRecords: new Map(),
					allocations: h.allocations.map(
						(a): IAssetUpdateAmount => ({ assetId: a.assetId, units: a.units })
					),
					...(h.hostRecord && { hostRecord: Buffer.from(h.hostRecord) })
				})
			)
		};
	}

	/**
	 * The drained stop's read of a channel of the private splice profile
	 * (#2187 Step 6d, 1.2 with v1.1 MUST-1 and MUST-3): undefined off the
	 * profile. `nextHeight` is the head's next height, `committed` whether
	 * a round is committed at all, `resumedAt` the height the last resume
	 * task of this process ended at, and `behind` how many of its resume
	 * tasks found the peer behind (diff review MUST-1). `own` names
	 * this side's role when no round is in progress and the last record at
	 * the next height is this side's own, refused. With `move`, the
	 * opener starts a fee round at the committed feerate there, once a
	 * height a process, so an earlier build finds a committed round; its
	 * throw is reported (T1), once a height, and a start that wrote no
	 * record is started again at the next read (diff review NOTE-3).
	 * Throws what the store throws. The node reads it by name (v1.1
	 * NIT-1).
	 */
	// @ts-expect-error read only by the node, by name, so this file sees no read
	private assetPaymentsDrainRead(
		channelId: Buffer,
		move: boolean
	):
		| {
				own?: 'opener' | 'acceptor';
				resumedAt?: bigint;
				nextHeight: bigint;
				committed: boolean;
				behind: number;
		  }
		| undefined {
		const idHex = channelId.toString('hex');
		if (!this.assetPaymentsChannel(idHex)) return undefined;
		const storage = this.config.finalOpening!.storage;
		const head = storage.assetSpliceUpdateHead(idHex);
		const resumedAt = this.assetUpdates!.resumedAt(idHex);
		const read = {
			nextHeight: head.nextNumber,
			committed: !!head.committed,
			behind: this.assetUpdates!.resumedBehind(idHex),
			...(resumedAt !== undefined && { resumedAt })
		};
		if (head.inProgress || !ownRefusedAt(storage, idHex, head.nextNumber))
			return read;
		const opening = storage.loadFinalOpening(idHex);
		if (!opening) return read;
		const own = opening.isInitiator
			? ('opener' as const)
			: ('acceptor' as const);
		// The acceptor's record needs no round: its earlier build's next
		// start replaces it (1.1).
		if (
			move &&
			own === 'opener' &&
			this.drainRounds.get(idHex) !== head.nextNumber
		) {
			const feeratePerKw =
				head.committed?.feerate ??
				storage.loadFinalOpeningSession(idHex)!.terms.commitmentFeeratePerKw;
			const height = head.nextNumber;
			const sequence = storage.readAssetSpliceJournal(idHex).sequence;
			this.drainRounds.set(idHex, height);
			this.startAssetSpliceUpdate(channelId, [
				{ kind: 'fee', feeratePerKw }
			]).catch((err: unknown): void => {
				// #2187 Step 6d (diff review NOTE-3): a start that wrote no
				// record formed no round (the peer offline, the funding not yet
				// verified), so the next poll starts it again; one that formed a
				// round stays once a height. A read that throws keeps the mark.
				try {
					if (
						this.drainRounds.get(idHex) === height &&
						storage.readAssetSpliceJournal(idHex).sequence === sequence
					)
						this.drainRounds.delete(idHex);
				} catch {
					// Once a height, as a round that formed.
				}
				if (this.drainRoundFaults.get(idHex) === height) return;
				this.drainRoundFaults.set(idHex, height);
				this.emitContained(
					'error',
					channelId,
					DRAIN_ROUND_TEXT +
						(err instanceof Error ? err.message : String(err)) +
						' (channel ' +
						idHex +
						')'
				);
			});
		}
		return { ...read, own };
	}

	/** An outbox admission's answer (#2187 Step 3b, section 3): no 'error' event, and admitted means written. */
	private admitAssetPayment(
		idHex: string,
		change: AssetUpdateOutboxChange,
		expectedHtlcId?: bigint
	): ChannelResult {
		const r = this.assetUpdates!.admit(idHex, change, expectedHtlcId);
		return r.ok ? { ok: true, actions: [] } : this.assetPaymentRefusal(r.error);
	}

	private assetPaymentRefusal(error: string): ChannelResult {
		return { ok: false, actions: [], error, admissionRejected: true };
	}

	/**
	 * A delivery of the outbox to the payment layer (#2187 Step 3b, sections
	 * 5 and 8 with v1.1 SHOULD-1): an add of this node that ended before it
	 * was offered, or what an irrevocable round committed for the peer, each
	 * as the final branch's event of that kind (deliverFinalUpdate).
	 */
	private deliverAssetUpdate(
		channelId: Buffer,
		delivery: IAssetUpdateDelivery
	): void {
		switch (delivery.kind) {
			case 'never-offered':
				this.emit('htlc:never-offered', channelId, delivery.htlcId);
				return;
			case 'forwarded':
				this.emit(
					'htlc:forwarded',
					channelId,
					delivery.htlcId,
					delivery.amountMsat,
					delivery.paymentHash
				);
				return;
			case 'fulfilled':
				// The preimage before the event, as the final branch.
				this.recordPreimage(sha256(delivery.preimage), delivery.preimage);
				this.emit(
					'htlc:fulfilled',
					channelId,
					delivery.htlcId,
					delivery.preimage,
					true
				);
				return;
			case 'failed':
				this.emit(
					'htlc:failed',
					channelId,
					delivery.htlcId,
					delivery.reason,
					undefined
				);
				return;
			case 'malformed':
				this.emit(
					'htlc:failed',
					channelId,
					delivery.htlcId,
					delivery.sha256OfOnion,
					delivery.failureCode
				);
		}
	}

	/**
	 * Tell the host one removal of an asset HTLC on a channel of the private
	 * splice profile (#2187 Step 3b, section 8), with its allocations and no
	 * `state` (#2187 Step 4a, section 5). Only a host that declares the
	 * payments version is called, and only with the switch on (the port's
	 * predicate). The peer falls back to the stored session, so a channel of
	 * the profile always has one; with none the outcome stays unacked
	 * (v1.1 NIT-2).
	 */
	private assetOutcome(channelId: Buffer, outcome: IAssetUpdateOutcome): void {
		const callback = this.config.auxiliaryChannels?.onHtlcResolved;
		const peerPubkey = this.getPeerForChannel(channelId);
		if (!peerPubkey) throw new Error('Missing original asset update wallet');
		callback?.({ ...outcome, channelId, peerPubkey });
	}

	/**
	 * Run each asset channel's deliveries of the private splice profile at
	 * start, before any peer connects: its rounds' (#2187 Step 3b, section
	 * 8), then its never-offered closes and theirs (v1.1 SHOULD-1). The node
	 * calls it once its links are loaded.
	 */
	deliverAssetSpliceUpdates(): void {
		const storage = this.config.finalOpening?.storage;
		// #2187 Step 6d (diff review SHOULD-1): the host's version before any
		// read, so a node whose host declares none reads nothing more.
		if (
			!assetSplicePayments.enabled ||
			!this.assetUpdates ||
			!storage ||
			this.config.auxiliaryChannels?.dualFunding?.assetSplicePaymentsVersion !==
				1
		)
			return;
		for (const { channelId } of storage.loadFinalOpenings())
			try {
				if (this.assetPaymentsChannel(channelId)) {
					// Its first reestablish tells the node (#2187 Step 4b, section 1).
					this.assetPaymentsRestored.add(channelId);
					this.assetUpdates.deliver(channelId);
				}
			} catch (err) {
				// It runs inside the node's restore: one unreadable channel is
				// reported, and the others and the start go on (#2187 Step 3b).
				this.emitContained(
					'error',
					Buffer.from(channelId, 'hex'),
					err instanceof Error ? err.message : String(err)
				);
			}
	}

	/** What each side of a final channel takes of the other's payments. */
	finalUpdateLimits(id: Buffer): IFinalUpdateLimits | undefined {
		return this.config.finalOpening?.storage.loadFinalOpeningSession(
			id.toString('hex')
		)?.updateLimits;
	}

	finalRemoteHtlcMinimum(id: Buffer): bigint {
		return BigInt(this.finalUpdateLimits(id)?.remote.htlcMinimumMsat ?? '0');
	}

	finalOfferedHtlc(
		id: string,
		htlcId: bigint,
		hash: Buffer
	): {
		amountMsat: bigint;
		cltvExpiry: number;
		onChain: boolean;
		terminal: boolean;
	} | null {
		const storage = this.config.finalOpening?.storage;
		if (!storage?.canUpdateFinalCommitments) return null;
		const offer = storage.loadFinalOfferedHtlc(id, htlcId);
		if (!offer?.paymentHash.equals(hash)) return null;
		const terminal = storage.finalHtlcTimedOut(id, hash, htlcId);
		return {
			amountMsat: offer.amountMsat,
			cltvExpiry: offer.cltvExpiry,
			onChain: terminal || this.finalChannelClosing(id),
			terminal
		};
	}

	/**
	 * A preimage of `hash` that a fulfil in this plain final channel's
	 * ledger history carried, as the plain claims and the deadline exit read
	 * it (#2187 Before Step 6, the ends PR, section 1): a peer's fulfil of
	 * our add stays there after its delivery is acked, whether or not its
	 * preimage reached the node's disk. Undefined with no plain update
	 * status.
	 */
	finalLedgerPreimage(id: string, hash: Buffer): Buffer | undefined {
		const storage = this.config.finalOpening?.storage;
		if (!storage?.canUpdateFinalCommitments) return undefined;
		return storage
			.loadFinalResolutionStates(id, true)
			?.preimages.find((p): boolean => sha256(p).equals(hash));
	}

	/**
	 * Whether the peer's fulfil of our offered HTLC `htlcId` is locked and
	 * not yet delivered (#2187 Step 1, MUST 1): the offer has left the ledger,
	 * and only that delivery tells the node the preimage.
	 */
	finalFulfilUndelivered(id: string, htlcId: bigint): boolean {
		const storage = this.config.finalOpening?.storage;
		if (!storage?.canUpdateFinalCommitments) return false;
		return storage
			.loadFinalUpdateDeliveries(id)
			.some(
				(d): boolean =>
					d.direction === 'peer' &&
					d.type === MessageType.UPDATE_FULFILL_HTLC &&
					d.payload.readBigUInt64BE(32) === htlcId
			);
	}

	/**
	 * Each final opening's (or the one's) short channel id aliases, from its
	 * stored channel_ready messages (#2187 Step 1, section 1): `local` is the
	 * alias this node sent and resolves, `peer` the one the peer sent.
	 */
	finalAliases(
		id?: Buffer
	): { channelId: Buffer; local?: Buffer; peer?: Buffer }[] {
		const storage = this.config.finalOpening?.storage;
		if (!storage) return [];
		// By session, with no exit read: the node's construction lists these, and
		// one channel's unreadable exit must not stop it.
		const ids = (
			id
				? [id.toString('hex')]
				: storage.loadFinalOpenings().map((o) => o.channelId)
		).filter((hex) => !!storage.loadFinalOpeningSession(hex));
		const aliasOf = (ready: Buffer | null): Buffer | undefined =>
			ready ? decodeChannelReadyMessage(ready).shortChannelId : undefined;
		return ids.map(
			(hex): { channelId: Buffer; local?: Buffer; peer?: Buffer } => {
				const local = aliasOf(storage.loadFinalLocalChannelReady(hex));
				const peer = aliasOf(storage.loadFinalPeerChannelReady(hex));
				return {
					channelId: Buffer.from(hex, 'hex'),
					...(local && { local }),
					...(peer && { peer })
				};
			}
		);
	}

	/** With `marked` also of a channel whose data is known to be older than its peer's. */
	finalReceivedHtlc(
		id: Buffer,
		htlcId: bigint,
		marked = false
	): IHtlcEntry | undefined {
		const htlc = this.finalUpdateStatus(id.toString('hex'), marked)?.htlcs.find(
			(entry) => entry.offeredBy === 'peer' && entry.id === htlcId
		);
		return (
			htlc && {
				id: htlc.id,
				direction: HtlcDirection.RECEIVED,
				state: HtlcState.COMMITTED,
				amountMsat: htlc.amountMsat,
				paymentHash: htlc.paymentHash,
				cltvExpiry: htlc.cltvExpiry,
				onionRoutingPacket: htlc.onionPacket,
				blindingPoint: htlc.blindingPoint,
				addLocallyRevoked: true,
				addRemotelyRevoked: true
			}
		);
	}

	/**
	 * Throws where the data here is known to be older than the peer's (#2434),
	 * but with `marked`: then it is what this side still knows.
	 */
	finalUpdateStatus(
		id: string,
		marked = false
	): ReturnType<SqliteStorage['loadFinalUpdateStatus']> {
		const storage = this.config.finalOpening?.storage;
		return storage?.canUpdateFinalCommitments
			? storage.loadFinalUpdateStatus(id, marked)
			: null;
	}

	/** The payments under way on a final channel whose type is an asset now. */
	finalAssetHtlcs(id: string): readonly { amountMsat: string }[] {
		return (
			this.config.finalOpening?.storage.assetSpliceUpdateHead(id).committed
				?.htlcs ?? []
		);
	}

	/**
	 * Provide the wallet funding provider used to fund anchor fee bumps
	 * (zero-fee second-level HTLC txs and commitment CPFP). Without it, anchor
	 * fee-bump broadcasts fall back to broadcasting the unbumped transaction.
	 */
	setFundingProvider(fundingProvider: IFundingProvider | null): void {
		this.fundingProvider = fundingProvider;
	}

	/**
	 * Get the next channel index (for per-channel key derivation).
	 */
	get nextChannelIndex(): number {
		return this._nextChannelIndex;
	}

	/**
	 * Raise the next channel index (e.g. after restoring from storage). The
	 * counter never moves down (issue #906): a lower value is ignored, since
	 * every index below the current one may already be burned.
	 */
	set nextChannelIndex(value: number) {
		if (value > this._nextChannelIndex) this._nextChannelIndex = value;
	}

	/**
	 * Arm the chain-tip floor on the next channel index (issue #906). The
	 * node calls this on a birth boot: no key-index row and no persisted
	 * floor, so nothing records what a previous device holding this seed
	 * handed out, and a counter left at 1 would give the next channel,
	 * opened OR accepted, byte for byte the funding key, basepoints and
	 * per-commitment seed of whichever channel that device held at index 1.
	 * The floor is max(current, tip * CHANNEL_INDEX_FLOOR_STRIDE), the
	 * product clamped at CHANNEL_INDEX_FLOOR_MAX, taken ONCE from the first
	 * real height (the one passed here when the node already knows it, else
	 * the first header), after which it disarms; it only ever raises the
	 * counter. A table that was populated on every boot of its life never
	 * arms it: allocation continues from its stored high-water mark instead.
	 */
	armChannelIndexTipFloor(knownTipHeight = 0): void {
		this._channelIndexTipFloor = true;
		this._applyChannelIndexTipFloor(knownTipHeight);
	}

	/**
	 * True while the chain-tip floor is armed and no real height has fired
	 * it yet (issue #906): the node persists the floor the moment this turns
	 * false, and a restart before then is a birth boot again.
	 */
	get channelIndexTipFloorArmed(): boolean {
		return this._channelIndexTipFloor;
	}

	private _applyChannelIndexTipFloor(height: number): void {
		if (!this._channelIndexTipFloor) return;
		// A height that is not a finite number is not a tip. NaN fails every
		// comparison, so a bare `tip <= 0` would let it through, disarm the
		// floor and leave the counter where it was, after which the node
		// persists that unfloored value as the floor and every later boot
		// reads it (issue #906 review): the birth window would close with
		// the counter still at 1. Each side is dropped on its own, so a
		// height already poisoned by such a call cannot hold a real header
		// hostage through Math.max either.
		const given = Number.isFinite(height) ? height : 0;
		const known = Number.isFinite(this._currentBlockHeight)
			? this._currentBlockHeight
			: 0;
		const tip = Math.max(given, known);
		if (tip <= 0) return;
		this._channelIndexTipFloor = false;
		// Clamped: an implausible height must not carry the counter past the
		// hardened derivation limit (see CHANNEL_INDEX_FLOOR_MAX).
		const floor = Math.min(
			tip * CHANNEL_INDEX_FLOOR_STRIDE,
			CHANNEL_INDEX_FLOOR_MAX
		);
		if (floor > this._nextChannelIndex) this._nextChannelIndex = floor;
	}

	/**
	 * The fence on brand-new channels (issue #906), or null. Read on every
	 * consultation rather than latched: both answers below change as the
	 * node learns its chain tip and the daemon's restore lane settles.
	 *
	 * The library fences itself first. An armed-but-unfired floor means this
	 * database has no record of the next channel key index AND no tip to
	 * floor it at, so the counter still stands at 1: the very state in which
	 * an inbound open (the liquidity peer's automatic one included) would
	 * derive the funding key, basepoints and per-commitment seed of whatever
	 * channel a previous device held at index 1. The configured predicate
	 * cannot be relied on for that window, since only the daemon supplies
	 * one and a plain embedder leaves it unset (issue #906 review). It lifts
	 * by itself the moment a real height fires the floor, which is the first
	 * header any chain-connected node sees.
	 *
	 * Only with a channelKeyDeriver, because only then is there an index to
	 * protect: without one every channel takes the node-level shared keys at
	 * index 0 and the counter is never consumed, so refusing that open would
	 * buy nothing. Such a node reuses key material between ALL its channels
	 * by construction, which is a separate and deliberately out of scope
	 * gap (#906's "Node built without channelKeyDeriver"), not something a
	 * chain tip could fix.
	 */
	/**
	 * The reason a brand-new channel would be refused right now, or null.
	 *
	 * The same answer the acceptors and openers act on, read-only, for
	 * callers that need to know BEFORE they promise a counterparty a channel
	 * this node would then refuse on the wire. A JIT receive invoice is the
	 * case that matters: it is a promise that an LSP may open a channel to
	 * us, minted long before the open arrives.
	 */
	newChannelRefusal(): string | null {
		return this._newChannelRefusal();
	}

	private _newChannelRefusal(): string | null {
		if (this._channelIndexTipFloor && this.config.channelKeyDeriver) {
			return (
				'new channels are refused until the chain tip is known: the ' +
				'channel key index floor is armed'
			);
		}
		return this.config.newChannelsRefused?.() ?? null;
	}

	/**
	 * Hand back a channel key index that no channel ever used (issue #906).
	 *
	 * The inbound acceptors derive keys BEFORE the channel validates the
	 * open's parameters, so an open the channel then rejects (amount,
	 * reserve, dust, feerate, channel_type) consumes an index. Left
	 * consumed, a peer offering junk opens burns the chain-tip floor's whole
	 * per-block budget for free and walks the counter into the range a
	 * freshly restored device would floor itself at, reinstating the very
	 * collision the floor exists to prevent.
	 *
	 * Releasing is provably safe only for the index handed out LAST: nothing
	 * else can have been derived in between, so no live channel carries it.
	 * Callers use it only where nothing carrying those keys reached the
	 * wire, which for an acceptor means no accept_channel/accept_channel2
	 * was emitted (our basepoints leave the node in nothing else), and the
	 * shared-keys fallback (index 0, no counter moved) never qualifies.
	 *
	 * IN MEMORY ONLY (issue #917). The durable allocation record
	 * (onChannelIndexAllocated) is monotone and is never lowered here: it
	 * says which indices may have been handed out, and a release is the
	 * weaker claim that this one was not used. So a rejected open costs
	 * nothing while the process lives (the floor's per-block budget is
	 * intact, which is what this release is for) and costs one index in the
	 * sequence across a restart, which is harmless: a gap in the indices is
	 * only a gap, while a repeat is key reuse.
	 */
	private _releaseUnusedChannelIndex(index: number): void {
		if (index < 1) return;
		if (index !== this._nextChannelIndex - 1) return;
		this._nextChannelIndex = index;
	}

	/**
	 * Dispatch an inbound open's answer, releasing the key index it consumed
	 * when that answer was a refusal (issue #906).
	 *
	 * `acceptType` is the only message that carries our basepoints and our
	 * first per-commitment point to the opener. When the batch holds an
	 * ERROR and no accept, nothing derived for this channel ever reached the
	 * wire and the open is over (the ERROR action drops the temporary
	 * channel), so its index is unused and goes back.
	 *
	 * Released BEFORE the batch is dispatched: an observer reached from
	 * processActions (an 'error' listener, a disconnect handler) can open a
	 * channel of its own reentrantly, and the release is only provable while
	 * this index is still the last one handed out.
	 */
	private dispatchInboundOpenActions(
		peerPubkey: string,
		channel: Channel,
		actions: ChannelAction[],
		channelIndex: number,
		acceptType: MessageType.ACCEPT_CHANNEL | MessageType.ACCEPT_CHANNEL2
	): void {
		const accepted = actions.some(
			(a) =>
				a.type === ChannelActionType.SEND_MESSAGE &&
				a.messageType === acceptType
		);
		const refused = actions.some((a) => a.type === ChannelActionType.ERROR);
		if (refused && !accepted) this._releaseUnusedChannelIndex(channelIndex);
		// An asset opening is answered only once the host has finished its
		// own side of it; the accept waits, and is dropped if that fails.
		const beforeAccept = this.config.auxiliaryChannels?.beforeAccept;
		if (
			accepted &&
			!refused &&
			beforeAccept &&
			channel.getFullState().auxiliaryState
		) {
			this.gateAuxiliaryFunding(
				peerPubkey,
				channel,
				'accept',
				Buffer.alloc(0),
				() => beforeAccept(channel, peerPubkey),
				() => this.processActions(peerPubkey, channel, actions)
			);
			return;
		}
		this.processActions(peerPubkey, channel, actions);
	}

	/**
	 * Derive per-channel keys for a new channel, or fall back to shared keys.
	 */
	private deriveKeysForNewChannel(): {
		basepoints: IChannelBasepoints;
		perCommitmentSeed: Buffer;
		fundingPrivkey: Buffer;
		htlcBasepointSecret?: Buffer;
		channelIndex: number;
	} {
		// The one place every brand-new channel passes through, and the one that
		// consumes a key index, so a refusal here cannot burn one. Every caller
		// already refuses ahead of this with a message scoped to its own
		// channel id, which is the better error; this is the backstop that
		// keeps a SIXTH entry point, written later, from silently opening a
		// channel into a namespace that can never record it. Restore does not
		// come through here (it derives from a recorded index via
		// getRecoveryChannelMaterial), so recovering an old channel is never
		// refused.
		this._assertNamespaceCanRecordANewChannel();
		// Issue #906: the configured fence, in the same backstop role. The
		// acceptors answer the wire from their own pre-check and the openers
		// surface this throw; either way it sits ahead of the consumption
		// below, so a refusal never burns an index.
		const refusal = this._newChannelRefusal();
		if (refusal) throw new Error(refusal);
		if (this.config.channelKeyDeriver) {
			const minimum = this._nextChannelIndex;
			const idx = this.config.allocateChannelKeyIndex
				? this.config.allocateChannelKeyIndex(minimum)
				: minimum;
			if (!Number.isSafeInteger(idx) || idx < minimum || idx > 0x7fffffff)
				throw new Error('Channel key allocator returned an invalid index');
			// Issue #917: the allocation is made durable HERE, before the
			// counter moves and before a single key is derived from the
			// index, because everything downstream of this line can put our
			// basepoints on the wire (accept_channel, open_channel,
			// funding_created, funding_signed) while the channel ROW that
			// used to be the only durable record of the index lands later,
			// or never. A hook that throws refuses the derivation with the
			// counter still standing where it was, which burns nothing: the
			// same contract the fence above relies on.
			this.config.onChannelIndexAllocated?.(idx);
			this._nextChannelIndex = idx + 1;
			const keys = this.config.channelKeyDeriver(idx);
			return {
				basepoints: keys.basepoints,
				perCommitmentSeed: keys.perCommitmentSeed,
				fundingPrivkey: keys.fundingPrivkey,
				htlcBasepointSecret: keys.htlcBasepointSecret,
				channelIndex: idx
			};
		}
		return {
			basepoints: this.config.localBasepoints,
			perCommitmentSeed: this.config.localPerCommitmentSeed,
			fundingPrivkey: this.config.localFundingPrivkey,
			htlcBasepointSecret: this.config.htlcBasepointSecret,
			channelIndex: 0
		};
	}

	/**
	 * Construct the signer for a channel's keys: the injected signerFactory
	 * when configured (keys live out of process), else the in-process
	 * ChannelSigner over the raw key material.
	 */
	private makeSigner(
		channelKeyIndex: number,
		fundingPrivkey: Buffer,
		htlcBasepointSecret?: Buffer
	): ISigner {
		if (this.config.signerFactory) {
			return this.config.signerFactory(channelKeyIndex);
		}
		return new ChannelSigner(fundingPrivkey, htlcBasepointSecret);
	}

	/**
	 * Signer for an already-tracked channel: its own signer when set, else a
	 * fallback over the node-level keys (via the injected factory when
	 * configured). `includeHtlcSecret` preserves each call site's historical
	 * fallback shape — closing paths never needed HTLC keys.
	 */
	private signerFor(channel: Channel, includeHtlcSecret: boolean): ISigner {
		return (
			channel.getSigner() ||
			this.makeSigner(
				channel.channelKeyIndex ?? 0,
				this.config.localFundingPrivkey,
				includeHtlcSecret ? this.config.htlcBasepointSecret : undefined
			)
		);
	}

	/**
	 * Attach to a PeerManager to send/receive messages.
	 */
	attachToPeerManager(peerManager: PeerManager): void {
		this.peerManager = peerManager;

		const channelMsgTypes = [
			MessageType.OPEN_CHANNEL,
			MessageType.ACCEPT_CHANNEL,
			MessageType.FUNDING_CREATED,
			MessageType.FUNDING_SIGNED,
			MessageType.CHANNEL_READY,
			MessageType.UPDATE_ADD_HTLC,
			MessageType.UPDATE_FULFILL_HTLC,
			MessageType.UPDATE_FAIL_HTLC,
			MessageType.UPDATE_FAIL_MALFORMED_HTLC,
			MessageType.COMMITMENT_SIGNED,
			MessageType.REVOKE_AND_ACK,
			MessageType.UPDATE_FEE,
			MessageType.UPDATE_BLOCKHEIGHT,
			MessageType.SHUTDOWN,
			MessageType.CLOSING_SIGNED,
			MessageType.CLOSING_COMPLETE,
			MessageType.CLOSING_SIG,
			MessageType.CHANNEL_REESTABLISH,
			MessageType.STFU,
			MessageType.SPLICE,
			MessageType.SPLICE_ACK,
			MessageType.SPLICE_LOCKED,
			MessageType.START_BATCH,
			MessageType.OPEN_CHANNEL2,
			MessageType.ACCEPT_CHANNEL2,
			MessageType.TX_ADD_INPUT,
			MessageType.TX_ADD_OUTPUT,
			MessageType.TX_REMOVE_INPUT,
			MessageType.TX_REMOVE_OUTPUT,
			MessageType.TX_COMPLETE,
			MessageType.TX_SIGNATURES,
			MessageType.TX_INIT_RBF,
			MessageType.TX_ACK_RBF,
			MessageType.TX_ABORT,
			MessageType.ANNOUNCEMENT_SIGNATURES,
			// FFOR Variant D (docs/specs/ffor-offline-receive.md section 14).
			MessageType.FF_INIT,
			MessageType.FF_ACCEPT,
			MessageType.FF_INVOICES,
			MessageType.FF_ERROR,
			MessageType.FF_ACTIVATE,
			MessageType.FF_ACTIVATE_ACK,
			MessageType.FF_ABORT,
			MessageType.FF_CLOSE,
			MessageType.FF_CLOSE_ACK,
			MessageType.FF_SYNC,
			MessageType.FF_SYNC_REPLY,
			// BOLT 1 error/warning: without these registrations a remote error is
			// silently dropped — the channel never gets marked ERRORED and the node
			// reconnect-loops against a peer that fails it on every reestablish.
			MessageType.ERROR,
			MessageType.WARNING
		];

		for (const type of channelMsgTypes) {
			peerManager.onMessage(type, (pubkey, msgType, payload) => {
				this.handleMessage(pubkey, msgType, payload);
			});
		}
	}

	/**
	 * Detach from the PeerManager.
	 */
	detachFromPeerManager(): void {
		for (const timer of this.auxiliaryFundingTimers) clearTimeout(timer);
		this.auxiliaryFundingTimers.clear();
		this.auxiliaryFundingGates.clear();
		this.peerManager = null;
		for (const timer of this.quiescenceTimers.values()) {
			clearTimeout(timer);
		}
		this.quiescenceTimers.clear();
		this._clearHeldUnknownReestablish();
		for (const hold of this._reestablishHolds.values()) {
			if (hold.timer) clearTimeout(hold.timer);
		}
		this._reestablishHolds.clear();
	}

	// ─────────────── Zero-Conf Trusted Peers ───────────────

	/**
	 * Add a trusted peer for zero-conf channels.
	 */
	addTrustedPeer(pubkeyHex: string): void {
		this.zeroConfManager.addTrustedPeer(pubkeyHex);
	}

	/**
	 * Remove a trusted peer.
	 */
	removeTrustedPeer(pubkeyHex: string): void {
		this.zeroConfManager.removeTrustedPeer(pubkeyHex);
	}

	/**
	 * Check if a peer is trusted for zero-conf.
	 */
	isTrustedPeer(pubkeyHex: string): boolean {
		return this.zeroConfManager.isTrustedPeer(pubkeyHex);
	}

	/**
	 * List trusted peers.
	 */
	listTrustedPeers(): string[] {
		return this.zeroConfManager.listTrustedPeers();
	}

	/** Authorize only our own outbound funding for an allocated receive channel. */
	setFforFundingClient(peer: string, enabled: boolean): void {
		this.zeroConfManager.setFforFundingClient(peer, enabled);
	}

	/**
	 * Replace the set of peers whose JIT receive intent authorizes an OUTBOUND
	 * zero-conf open from us (issue #594). Separate from the trusted set, which
	 * is symmetric; see ZeroConfManager.setJitClients.
	 */
	setJitClients(pubkeyHexes: Iterable<string>): void {
		this.zeroConfManager.setJitClients(pubkeyHexes);
	}

	/** Is this peer a JIT client with a live receive intent? */
	isJitClient(pubkeyHex: string): boolean {
		return this.zeroConfManager.isJitClient(pubkeyHex);
	}

	/**
	 * May WE open a zero-conf channel to this peer? Delegated rather than
	 * rebuilt from isTrustedPeer/isJitClient by a caller (direct funding, issue
	 * #613), so the two copies of the predicate cannot drift.
	 */
	canOpenZeroConfTo(pubkeyHex: string): boolean {
		return this.zeroConfManager.canOpenZeroConfTo(pubkeyHex);
	}

	/**
	 * Open a zero-conf channel with a peer.
	 * Peer must be in the trusted set.
	 *
	 * LOW-LEVEL, v1-ONLY primitive: this always sends a v1 open_channel and
	 * MUST NOT be called for a peer that negotiated option_dual_fund (BOLT 2
	 * forbids open_channel after that). Callers go through
	 * LightningNode.openChannel(..., trusted = true), which routes v1/v2 by
	 * the negotiated features; this stays public only for embedders and tests
	 * that drive v1 negotiation directly.
	 */
	openZeroConfChannel(
		peerPubkey: string,
		fundingSatoshis: bigint,
		pushMsat?: bigint
	): Channel | null {
		peerPubkey = normalizeHexPubkey(peerPubkey);
		if (!this.zeroConfManager.canOpenZeroConfTo(peerPubkey)) {
			this.emit('error', null, 'Peer is not trusted for zero-conf channels');
			return null;
		}
		// A finished namespace refuses a new channel through EVERY entry point,
		// and this one is a v1 primitive an embedder can still reach directly.
		// It matters most here: a zero-conf open sets minimumDepth 0 and
		// delivers push_msat in the INITIAL commitment, so nothing later in the
		// handshake is barrier-class and the whole capacity plus the push
		// reaches the chain on frames the guardians will never hold. Null
		// rather than a throw, matching this method's own disposition above.
		if (this._namespaceCannotRecordANewChannel()) {
			this.emit('error', null, NAMESPACE_LOST_REFUSAL);
			return null;
		}

		const chKeys = this.deriveKeysForNewChannel();
		const state = createOpenerState({
			temporaryChannelId: randomBytes(32),
			fundingSatoshis,
			pushMsat: pushMsat || 0n,
			localConfig: this.config.localConfig || DEFAULT_CHANNEL_CONFIG,
			localBasepoints: chKeys.basepoints,
			localPerCommitmentSeed: chKeys.perCommitmentSeed
		});

		// Enable zero-conf
		state.zeroConfEnabled = true;
		state.trustedPeer = true;
		state.minimumDepth = 0;

		const signer = this.makeSigner(
			chKeys.channelIndex,
			chKeys.fundingPrivkey,
			chKeys.htlcBasepointSecret
		);
		const channel = new Channel(state, signer);
		channel.setBlockHeight(this._currentBlockHeight);
		if (this.config.chainHash) {
			channel.announcementChainHash = this.config.chainHash;
		}
		channel.channelKeyIndex = chKeys.channelIndex;
		channel.setMaxFundingSatoshis(this.maxFundingForPeer(peerPubkey));
		this.configureZeroReserve(channel, peerPubkey);
		const tempId = state.temporaryChannelId.toString('hex');
		this.tempChannels.set(tempId, channel);
		this.channelPeers.set(tempId, peerPubkey);

		const actions = channel.initiateOpen(
			this.config.chainHash,
			this.config.preferAnchors,
			this.config.preferTaproot
		);
		this.processActions(peerPubkey, channel, actions);

		this.emit('channel:opened', channel.getTemporaryChannelId());
		return channel;
	}

	/**
	 * Open a new channel with a peer.
	 *
	 * opts.trusted opens a zero-conf channel: the zero_conf channel type goes
	 * on the wire and both sides fast-track channel_ready, so the channel is
	 * usable before the funding confirms. The peer must already be in the
	 * zero-conf trusted set. All other parameters (reserve included) stay
	 * standard BOLT 2.
	 */
	openChannel(
		peerPubkey: string,
		fundingSatoshis: bigint,
		pushMsat?: bigint,
		beforeNegotiate?: (temporaryChannelId: Buffer) => void,
		opts?: {
			trusted?: boolean;
			auxiliary?: IAuxiliaryFundingDescriptor;
			/** `false`: the channel is not announced. */
			announce?: boolean;
		}
	): Channel {
		peerPubkey = normalizeHexPubkey(peerPubkey);
		// Verify peer is connected before creating channel state
		if (this.peerManager && !this.peerManager.getPeer(peerPubkey)) {
			throw new PeerError(
				PeerErrorCode.NOT_CONNECTED,
				`Not connected to peer ${peerPubkey}`
			);
		}
		this._assertNamespaceCanRecordANewChannel();
		if (opts?.trusted && !this.zeroConfManager.canOpenZeroConfTo(peerPubkey)) {
			throw new Error(
				`Peer ${peerPubkey} is not in the trusted set; add it with addTrustedPeer (or let it register a JIT receive intent) before a trusted open`
			);
		}

		// An asset opening is settled first: its descriptor, the HTLC mode
		// agreed with the peer and its CSV policy can each refuse it, and a
		// refusal here has not spent a key index.
		const auxiliaryOpen = opts?.auxiliary
			? this.prepareAuxiliaryOpen(
					peerPubkey,
					opts.auxiliary,
					fundingSatoshis,
					pushMsat || 0n
			  )
			: undefined;
		const baseConfig = this.config.localConfig || DEFAULT_CHANNEL_CONFIG;

		const chKeys = this.deriveKeysForNewChannel();
		const state = createOpenerState({
			temporaryChannelId: opts?.auxiliary
				? Buffer.from(opts.auxiliary.temporaryChannelId)
				: randomBytes(32),
			fundingSatoshis,
			pushMsat: pushMsat || 0n,
			localConfig: auxiliaryOpen?.csvPolicy
				? { ...baseConfig, toSelfDelay: auxiliaryOpen.csvPolicy.localDelay }
				: baseConfig,
			localBasepoints: chKeys.basepoints,
			localPerCommitmentSeed: chKeys.perCommitmentSeed
		});
		if (opts?.auxiliary) {
			applyAuxiliaryFunding(state, opts.auxiliary, this.maxAssetHtlcs());
			if (auxiliaryOpen?.csvPolicy) {
				state.auxiliaryState!.openingCsvPolicy = auxiliaryOpen.csvPolicy;
			}
		}

		if (opts?.trusted) {
			state.zeroConfEnabled = true;
			state.trustedPeer = true;
			state.minimumDepth = 0;
		}
		if (opts?.announce === false) state.announceChannel = false;

		const signer = this.makeSigner(
			chKeys.channelIndex,
			chKeys.fundingPrivkey,
			chKeys.htlcBasepointSecret
		);
		const channel = new Channel(
			state,
			signer,
			this.config.auxiliaryChannels?.provider
		);
		channel.setBlockHeight(this._currentBlockHeight);
		if (this.config.chainHash) {
			channel.announcementChainHash = this.config.chainHash;
		}
		channel.channelKeyIndex = chKeys.channelIndex;
		channel.setMaxFundingSatoshis(this.maxFundingForPeer(peerPubkey));
		this.configureZeroReserve(channel, peerPubkey);
		const tempId = state.temporaryChannelId.toString('hex');
		this.tempChannels.set(tempId, channel);
		this.channelPeers.set(tempId, peerPubkey);

		// Give the caller its ONLY safe point to attach per-open state keyed by
		// the temporary channel id (the requested funding fee rate, a max-funding
		// marker). With a synchronous transport, the peer's accept_channel — and
		// therefore channel:accepted and auto-funding — fires INSIDE
		// processActions below, so state recorded only after this method returns
		// is recorded too late and the open funds with defaults. Only the id is
		// exposed: the caller has no business mutating the channel here.
		beforeNegotiate?.(state.temporaryChannelId);

		const actions = channel.initiateOpen(
			this.config.chainHash,
			this.config.preferAnchors,
			this.config.preferTaproot,
			auxiliaryOpen
				? {
						fixedHtlcOutputs: auxiliaryOpen.fixed,
						childCustody: auxiliaryOpen.childCustody
				  }
				: undefined
		);
		this.processActions(peerPubkey, channel, actions);

		this.emit('channel:opened', channel.getTemporaryChannelId());
		return channel;
	}

	/**
	 * Tear down a negotiated-but-unfunded channel after local funding failed
	 * (buildFundingTransaction threw: insufficient funds, the max-funding
	 * mismatch guard). The channel is still keyed by its temporary id; without
	 * this it sits in SENT_OPEN/SENT_ACCEPT forever, the local channel list
	 * accumulates un-fundable entries, and the peer holds a half-open channel
	 * it will never see funded.
	 *
	 * Sends a BOLT 1 error for the temporary channel id so the peer forgets
	 * the channel, marks it ERRORED locally, removes it from the temp map, and
	 * emits channel:aborted. A no-op once the channel has been promoted to its
	 * permanent id (funding_created already went out; failing it here would be
	 * wrong) or was already cleaned up.
	 */
	abortPendingOpen(channel: Channel, reason: string): void {
		const tempIdBuf = channel.getTemporaryChannelId();
		const tempId = tempIdBuf?.toString('hex');
		if (!tempId || this.tempChannels.get(tempId) !== channel) return;
		// Temp-map membership alone does not prove the open is still pending:
		// handleAutoFunding's catch covers everything downstream of
		// buildFundingTransaction, and with a synchronous transport the whole
		// funding_created -> funding_signed -> permanent-map promotion chain
		// can run (and then a listener can throw) before createFunding unwinds
		// and deletes the temp entry. The reliable boundary is the permanent
		// channel id, which exists exactly from createFunding onward. Once
		// funding_created is out, BOLT 2 has switched the channel to that id
		// (a temp-id error would be misaddressed), and after funding_signed we
		// are obliged to broadcast — either way, no longer an abortable
		// pending open.
		if (channel.getChannelId()) return;
		const peerPubkey = this.channelPeers.get(tempId);
		channel.markErrored();
		if (!peerPubkey) {
			if (
				this.tempChannels.get(tempId) === channel &&
				!this.channelPeers.has(tempId)
			) {
				this.tempChannels.delete(tempId);
				this.emitContained('channel:aborted', tempIdBuf, reason);
			}
			return;
		}
		try {
			// Inside the guard, encoding included: the channel is already
			// ERRORED by here, so anything that throws on the way to the wire
			// must still leave the registration cleaned up and channel:aborted
			// emitted rather than stranding a failed channel in tempChannels.
			const wire = wireErrorPayloadFor(tempIdBuf, reason);
			if (wire) {
				this.sendMessage(peerPubkey, MessageType.ERROR, wire);
			}
		} finally {
			if (this.removeCurrentTempChannel(peerPubkey, channel)) {
				this.emitContained('channel:aborted', tempIdBuf, reason);
			}
		}
	}

	/**
	 * Asset openings of this node whose row holds the peer's funding_signed,
	 * by channel id hex: set when a write of the channel past funding_signed
	 * commits, and for every such channel restored from its row. An opening
	 * is irrevocable exactly when it is in here, whatever memory says.
	 */
	private readonly auxiliaryOpensCommitted = new Set<string>();
	private readonly _auxiliaryFundingSignedInFlight = new Set<string>();
	/** Openers whose host is told on the next tick (auxiliaryRowWritten). */
	private readonly _auxiliaryFundingSignedDue = new Set<string>();
	/** The channel whose row a dispatch is writing: it tells the host itself. */
	private _auxiliaryDispatchWrite: Channel | undefined;

	/** An asset channel this node opened, with the peer's funding_signed taken in. */
	private _isAuxiliaryOpenPastFundingSigned(channel: Channel): boolean {
		const state = channel.getFullState();
		return (
			state.auxiliaryState !== undefined &&
			state.role === ChannelRole.OPENER &&
			state.channelId !== undefined &&
			state.channelId !== null &&
			!!state.fundingTxid &&
			state.fundingOutputIndex !== undefined &&
			state.state !== ChannelState.SENT_OPEN &&
			state.state !== ChannelState.SENT_ACCEPT &&
			state.state !== ChannelState.SENT_FUNDING_CREATED
		);
	}

	/**
	 * A write of the channel has committed. If it is an asset opening past
	 * funding_signed, its row now holds the peer's signature: the opening
	 * is irrevocable, and a host that has not been told is told. The batch
	 * that carries funding_signed tells it at its
	 * AUTHORIZE_FUNDING_BROADCAST, in the order it always has.
	 */
	private _auxiliaryOpenRowCommitted(ctx: IDispatchContext): void {
		const { channel } = ctx;
		if (!channel.getFullState().auxiliaryState) return;
		if (!this._isAuxiliaryOpenPastFundingSigned(channel)) return;
		this.auxiliaryOpensCommitted.add(channel.getChannelId()!.toString('hex'));
		if (
			ctx.actions.some(
				(action) =>
					action.type === ChannelActionType.AUTHORIZE_FUNDING_BROADCAST
			)
		) {
			return;
		}
		this._notifyAuxiliaryFundingSigned(ctx.peerPubkey, channel);
	}

	/**
	 * A write of this channel's row has committed outside a dispatch of its
	 * own: the node wrote the channel itself, or the manager did beside a
	 * batch. For an asset opener past funding_signed whose host has not
	 * been told, the row that makes the opening irrevocable is on disk
	 * whichever write put it there: the opening counts as committed from
	 * here, as it would when restored, and the host is told on the next
	 * tick, outside the operation the write sits in. A host that threw is
	 * asked again the same way. A dispatch tells the host itself
	 * (_auxiliaryOpenRowCommitted) and is left to it. Nothing is looked at
	 * for a channel without asset state.
	 */
	auxiliaryRowWritten(channel: Channel): void {
		if (this._auxiliaryDispatchWrite === channel) return;
		const auxiliary = channel.getFullState().auxiliaryState;
		if (!auxiliary || auxiliary.fundingSignedDelivered === true) return;
		if (!this._isAuxiliaryOpenPastFundingSigned(channel)) return;
		const hex = channel.getChannelId()!.toString('hex');
		if (this.channels.get(hex) !== channel) return;
		this.auxiliaryOpensCommitted.add(hex);
		if (
			!this.config.auxiliaryChannels?.onFundingSigned ||
			this._auxiliaryFundingSignedDue.has(hex)
		) {
			return;
		}
		this._auxiliaryFundingSignedDue.add(hex);
		setImmediate(() => {
			this._auxiliaryFundingSignedDue.delete(hex);
			const peerPubkey = this.channelPeers.get(hex);
			if (this.channels.get(hex) !== channel || !peerPubkey) return;
			this._notifyAuxiliaryFundingSigned(peerPubkey, channel);
		});
	}

	/**
	 * Tell the host that an asset opening is past its point of no return
	 * (onFundingSigned): the peer's funding_signed is verified and the row
	 * that holds it has committed. A throw is reported, never propagated:
	 * the opening is irrevocable whatever the host does with the news.
	 *
	 * The host is told until it has taken the news. Once the callback
	 * returns, the channel's asset state is marked and written, and nothing
	 * more is delivered. Without the mark (the callback threw, the process
	 * died before or in it, or the row could not be written at the time) it
	 * is called again: when the channel is restored, and after the next
	 * write of the channel that commits. The callback is idempotent by
	 * contract. Never called inside a storage transaction.
	 */
	private _notifyAuxiliaryFundingSigned(
		peerPubkey: string,
		channel: Channel,
		options: { persist?: boolean } = {}
	): void {
		const callback = this.config.auxiliaryChannels?.onFundingSigned;
		const state = channel.getFullState();
		const auxiliary = state.auxiliaryState;
		if (
			!callback ||
			!auxiliary ||
			!state.channelId ||
			!state.fundingTxid ||
			state.fundingOutputIndex === undefined
		) {
			return;
		}
		const hex = state.channelId.toString('hex');
		if (
			auxiliary.fundingSignedDelivered === true ||
			!this.auxiliaryOpensCommitted.has(hex) ||
			this._auxiliaryFundingSignedInFlight.has(hex)
		) {
			return;
		}
		this._auxiliaryFundingSignedInFlight.add(hex);
		try {
			callback({
				channelId: Buffer.from(state.channelId),
				temporaryChannelId: Buffer.from(state.temporaryChannelId),
				peerPubkey,
				fundingTxid: Buffer.from(state.fundingTxid),
				fundingOutputIndex: state.fundingOutputIndex
			});
		} catch (error) {
			this.emitContained(
				'error',
				state.channelId,
				`Asset funding callback failed (channel ${hex}): ${
					error instanceof Error ? error.message : String(error)
				}`
			);
			return;
		} finally {
			this._auxiliaryFundingSignedInFlight.delete(hex);
		}
		auxiliary.fundingSignedDelivered = true;
		if (options.persist === false) return;
		// Written now, so that a restart does not tell the host again. A
		// write that does not commit leaves the mark to the next one.
		try {
			this.persistence.persist({
				channel,
				peerPubkey,
				channelId: state.channelId
			});
		} catch (error) {
			this.emitContained(
				'error',
				state.channelId,
				`Asset funding marker was not written (channel ${hex}): ${
					error instanceof Error ? error.message : String(error)
				}`
			);
		}
	}

	/**
	 * Give up an asset opening this node began, at the host's request, while
	 * it can still be undone: any time before the peer's funding_signed is
	 * verified. `id` is the opening's temporary channel id or, once
	 * funding_created went out, its channel id. The peer is sent an error
	 * for the channel so it forgets it, the opening leaves this node like an
	 * opening that died with its connection does, and it has no row: none
	 * is written before funding_signed. Returns the funding transaction's
	 * id when funding_created had been sent, for the caller to drop what it
	 * kept for it.
	 *
	 * Throws an AuxiliaryOpenError once the row that holds the peer's
	 * funding_signed has committed (ASSET_OPEN_IRREVOCABLE: the funding may
	 * already be on its way to the chain), and for an id that is not an
	 * asset opening of this node (ASSET_OPEN_UNKNOWN). The committed row
	 * decides, not memory: a funding_signed that was verified and could not
	 * be written authorized nothing, the host was not told of it, and the
	 * opening can still be given up.
	 */
	abandonAuxiliaryOpen(id: Buffer, reason: string): Buffer | undefined {
		const named = (channel: Channel): boolean =>
			channel.getTemporaryChannelId().equals(id) ||
			channel.getChannelId()?.equals(id) === true;
		const isAssetOpening = (channel: Channel): boolean => {
			const state = channel.getFullState();
			return (
				state.role === ChannelRole.OPENER &&
				(state.auxiliaryState !== undefined ||
					state.fundingTaprootMerkleRoot !== undefined)
			);
		};
		const channel =
			[...this.tempChannels.values()].find(named) ??
			[...this.channels.values()].find(named);
		if (!channel || !isAssetOpening(channel)) {
			throw new AuxiliaryOpenError(
				'ASSET_OPEN_UNKNOWN',
				id,
				'No asset opening of this node has that id'
			);
		}
		const abandonable = new Set([
			ChannelState.SENT_OPEN,
			ChannelState.SENT_ACCEPT,
			ChannelState.SENT_FUNDING_CREATED
		]);
		const committedHex = channel.getChannelId()?.toString('hex');
		if (
			!abandonable.has(channel.getState()) &&
			committedHex !== undefined &&
			this.auxiliaryOpensCommitted.has(committedHex)
		) {
			throw new AuxiliaryOpenError(
				'ASSET_OPEN_IRREVOCABLE',
				id,
				channel.getFullState().remoteCommitmentSignature
					? "The peer's funding_signed is verified: the asset opening can no longer be abandoned"
					: `An asset opening in state ${channel.getState()} can no longer be abandoned`
			);
		}
		const channelId = channel.getChannelId();
		if (!channelId) {
			// funding_created has not gone out: the path of a funding that
			// failed locally.
			this.abortPendingOpen(channel, reason);
			return undefined;
		}
		// funding_created is out and funding_signed is not in. BOLT 2 has the
		// channel under its permanent id already, so that is the id the
		// peer is told to forget.
		const fundingTxid = channel.getFullState().fundingTxid;
		const temporaryChannelId = channel.getTemporaryChannelId();
		const peerPubkey =
			this.channelPeers.get(channelId.toString('hex')) ??
			this.channelPeers.get(temporaryChannelId.toString('hex'));
		channel.failOpenOnDisconnect();
		this.auxiliaryFundingGates.delete(temporaryChannelId.toString('hex'));
		// A write of it that was refused leaves nothing owed.
		this.persistFailed.delete(channelId.toString('hex'));
		this.sendsWithheldOnConnection.delete(channelId.toString('hex'));
		if (peerPubkey) this.removeCurrentChannelLifecycle(peerPubkey, channel);
		try {
			const wire = peerPubkey && wireErrorPayloadFor(channelId, reason);
			if (peerPubkey && wire) {
				this.sendMessage(peerPubkey, MessageType.ERROR, wire);
			}
		} finally {
			this.emitContained('channel:aborted', temporaryChannelId, reason);
		}
		return fundingTxid ? Buffer.from(fundingTxid) : undefined;
	}

	/**
	 * Create funding for a channel and send funding_created.
	 * Returns the permanent channel ID.
	 */
	createFunding(
		channel: Channel,
		fundingTxid: Buffer,
		fundingOutputIndex: number,
		signature: Buffer
	): Buffer | null {
		const peerPubkey = this.findPeerForChannel(channel);
		if (!peerPubkey) return null;
		const csvState = channel.getFullState();
		const csvError = auxiliaryCsvPolicyError(
			csvState.auxiliaryState?.openingCsvPolicy,
			csvState.localConfig.toSelfDelay,
			csvState.remoteConfig.toSelfDelay
		);
		if (csvError) {
			this.abortPendingOpen(channel, csvError);
			return null;
		}
		const proposedChannelId = deriveChannelId(fundingTxid, fundingOutputIndex);
		if (
			!this.channelIdAvailableForLifecycle(
				proposedChannelId.toString('hex'),
				peerPubkey,
				channel
			)
		) {
			this.abortPendingOpen(
				channel,
				'Cannot create funding: channel_id is already in use'
			);
			return null;
		}

		// Sign the acceptor's initial commitment ourselves rather than trusting a
		// caller-supplied signature. The acceptor now verifies this signature in
		// handleFundingCreated (BOLT 2), so it must be a real signature over their
		// initial commitment (#0). Mirrors the acceptor-side signing in
		// handleFundingCreated above. Falls back to the passed signature only if
		// the remote's per-commitment point isn't available yet.
		channel.setFundingOutpoint(fundingTxid, fundingOutputIndex);
		const fundingState = channel.getFullState();
		let initialSignature = signature;
		let partialSignatureWithNonce: Buffer | undefined;
		if (fundingState.remoteCurrentPerCommitmentPoint) {
			const signer = this.signerFor(channel, true);
			if (isTaprootChannel(fundingState.channelType)) {
				// option_taproot: co-sign the acceptor's commitment #0 with a MuSig2
				// partial signature instead of ECDSA.
				try {
					partialSignatureWithNonce = this.signFundingPartial(
						fundingState,
						signer,
						fundingState.remoteCurrentPerCommitmentPoint
					);
				} catch (err) {
					// The provider of an asset channel can refuse its first
					// commitment. Nothing has been sent for this funding, so the
					// opening ends here, by name, instead of staying half open.
					if (!fundingState.auxiliaryState) throw err;
					const detail = err instanceof Error ? err.message : String(err);
					const temporaryId = channel.getTemporaryChannelId().toString('hex');
					this.abortPendingOpen(channel, 'Asset channel funding failed');
					throw new Error(
						`Asset channel funding failed (channel ${temporaryId}): ${detail}`
					);
				}
			} else {
				const signed = signRemoteCommitment(
					fundingState,
					signer,
					fundingState.remoteCurrentPerCommitmentPoint
				);
				initialSignature = signed.signature;
			}
		}

		const actions = channel.createFundingCreated(
			fundingTxid,
			fundingOutputIndex,
			initialSignature,
			partialSignatureWithNonce
		);
		const channelId = channel.getChannelId();
		const hasError = actions.some(
			(action) => action.type === ChannelActionType.ERROR
		);
		const reservedId =
			channelId && !hasError ? channelId.toString('hex') : null;
		if (reservedId) this.channelIdReservations.set(reservedId, channel);
		try {
			this.processActions(peerPubkey, channel, actions);
			if (
				channelId &&
				!hasError &&
				!this.promoteChannelLifecycle(peerPubkey, channel)
			) {
				this.emitContained(
					'error',
					channelId,
					'Cannot promote funding: channel_id is already in use'
				);
				return null;
			}

			return channelId;
		} finally {
			if (
				reservedId &&
				this.channelIdReservations.get(reservedId) === channel
			) {
				this.channelIdReservations.delete(reservedId);
			}
		}
	}

	/**
	 * option_taproot: produce our 98-byte partial_signature_with_nonce over the
	 * peer's initial commitment (#0). We generate a fresh single-use SIGNING nonce
	 * here, combine it with the peer's VERIFICATION nonce (state.remoteNonce, from
	 * open_channel/accept_channel), and emit `partial(32) || pubSigningNonce(66)`.
	 * The signing nonce is used exactly once and then discarded.
	 */
	private signFundingPartial(
		state: IChannelState,
		signer: ISigner,
		remotePerCommitmentPoint: Buffer
	): Buffer {
		const signed: { auxiliary?: IAuxiliaryCommitmentData } = {};
		const partial = this.signCommitmentPartial(
			state,
			signer,
			remotePerCommitmentPoint,
			0n,
			signed
		);
		// Asset channels: the first commitment has no HTLC, so this partial
		// is every signature it carries, and its asset view is kept now. A
		// later commitment's view is kept by Channel.signCommitment, once
		// the provider has signed for its HTLCs.
		if (signed.auxiliary && state.auxiliaryState) {
			state.auxiliaryState.remoteCommitments.set(
				0n,
				copyAuxiliaryCommitment(signed.auxiliary)
			);
		}
		return partial;
	}

	/**
	 * option_taproot: produce our 98-byte partial_signature_with_nonce over the
	 * peer's commitment `commitmentNumber`. We generate a FRESH single-use SIGNING
	 * nonce and combine it with the peer's current VERIFICATION nonce
	 * (state.remoteNonce, seeded by channel_ready and rotated by each
	 * revoke_and_ack); the signing nonce is used exactly once and discarded.
	 * Returns `partial(32) || pubSigningNonce(66)`.
	 */
	private signCommitmentPartial(
		state: IChannelState,
		signer: ISigner,
		remotePerCommitmentPoint: Buffer,
		commitmentNumber: bigint,
		signed?: { auxiliary?: IAuxiliaryCommitmentData }
	): Buffer {
		if (!state.remoteNonce || state.remoteNonce.length !== 66) {
			throw new Error(
				'Cannot co-sign taproot commitment: missing peer verification nonce'
			);
		}
		const signingNonce = generateNonce({
			publicKey: state.localBasepoints.fundingPubkey,
			sessionId: randomBytes(32)
		});
		const partial = signRemoteCommitmentPartial(
			state,
			signer,
			signingNonce,
			state.remoteNonce,
			remotePerCommitmentPoint,
			commitmentNumber,
			signed
		);
		return Buffer.concat([partial, Buffer.from(signingNonce)]);
	}

	/**
	 * Derive a ChannelResult from the actions a Channel returned.
	 *
	 * A Channel refuses an update by returning an ERROR action, not by throwing,
	 * so a wrapper that hardcodes ok:true reports every refusal as a success.
	 * That is how a forward whose outgoing add was refused (for want of outbound
	 * liquidity, or because the channel was no longer usable) still looked
	 * delivered to the node layer, which then never failed the incoming HTLC
	 * back. Callers already branch on ok; this makes the flag mean what they
	 * assume it means. Matches the shape used by initiateShutdown and forceClose.
	 */
	private resultFromActions(actions: ChannelAction[]): ChannelResult {
		const errorAction = actions.find((a) => a.type === ChannelActionType.ERROR);
		if (errorAction) {
			return {
				ok: false,
				actions,
				...refusalFields(errorAction as IErrorAction)
			};
		}
		return { ok: true, actions };
	}

	/**
	 * Add an HTLC to a channel.
	 *
	 * A refusal comes back in the result and is also emitted as `error`,
	 * unless `options.emitRefusal` is false. The forwarding path passes false
	 * and reports its refusal itself (`htlc:forward-refused`), because a
	 * channel turning away someone else's payment is not a fault of this node.
	 */
	addHtlc(
		channelId: Buffer,
		amountMsat: bigint,
		paymentHash: Buffer,
		cltvExpiry: number,
		onionRoutingPacket: Buffer,
		blindingPoint?: Buffer,
		skimmedFeeMsat?: bigint,
		options?: {
			emitRefusal?: boolean;
			/** The asset side of the HTLC. Only an asset channel takes them. */
			customRecords?: CustomRecords;
			/**
			 * The HTLC id the caller prepared this add for. When the channel's
			 * next id is another, nothing is added.
			 */
			expectedHtlcId?: bigint;
			/**
			 * Issue #2098, step 5: the incoming HTLC of the forward this is the
			 * outgoing leg of, kept on the entry so that its end is told to the
			 * host (IHtlcEntry.forwardOf).
			 */
			forwardOf?: { channelId: Buffer; htlcId: bigint };
			/**
			 * Issue #2098, step 7: the terms of the forward with an asset leg
			 * this is the outgoing leg of, kept on the entry
			 * (IHtlcEntry.forwardTerms).
			 */
			forwardTerms?: IHtlcForwardTerms;
			/**
			 * #2187 Step 3b: the units of an add on an asset channel of the
			 * private splice profile, by asset ID. Every other channel ignores
			 * them.
			 */
			allocations?: readonly IAssetUpdateAmount[];
			/**
			 * #2187 Step 3b: the host's record of such an add, 0 to 1,024
			 * bytes. Every other channel ignores it.
			 */
			hostRecord?: Buffer;
		}
	): ChannelResult {
		const emitRefusal = options?.emitRefusal !== false;
		const idHex = channelId.toString('hex');
		const channel = this.channels.get(idHex);
		// An asset channel of the private splice profile takes the add into
		// its outbox (#2187 Step 3b, section 3). Its id is the caller's
		// prepared one, checked at admission.
		if (this.assetPaymentsChannel(idHex)) {
			if (
				blindingPoint ||
				skimmedFeeMsat !== undefined ||
				options?.customRecords ||
				options?.forwardOf ||
				options?.forwardTerms
			)
				return this.assetPaymentRefusal(ASSET_UPDATE_OUTBOX_TEXTS.parameters);
			return this.admitAssetPayment(
				idHex,
				{
					kind: 'add',
					htlc: {
						id: options?.expectedHtlcId ?? -1n,
						offeredBy: 'local',
						amountMsat,
						paymentHash,
						cltvExpiry,
						allocations: options?.allocations ?? []
					},
					onion: onionRoutingPacket,
					hostRecord: options?.hostRecord ?? Buffer.alloc(0)
				},
				options?.expectedHtlcId
			);
		}
		const update = !channel && this.finalUpdateStatus(idHex);
		if (update) {
			if (
				options?.customRecords ||
				options?.forwardTerms ||
				options?.forwardOf ||
				(options?.expectedHtlcId !== undefined &&
					options.expectedHtlcId !== update.nextLocalHtlcId) ||
				!Number.isSafeInteger(cltvExpiry) ||
				this._currentBlockHeight < 1 ||
				cltvExpiry <= this._currentBlockHeight ||
				cltvExpiry >= 500000000 ||
				cltvExpiry - this._currentBlockHeight >
					Channel.MAX_HTLC_CLTV_EXPIRY_DELTA
			) {
				return {
					ok: false,
					actions: [],
					error: 'Final HTLC parameters cannot be admitted',
					admissionRejected: true
				};
			}
			return this.sendFinalUpdate(
				idHex,
				MessageType.UPDATE_ADD_HTLC,
				encodeUpdateAddHtlcMessage({
					channelId,
					id: update.nextLocalHtlcId,
					amountMsat,
					paymentHash,
					cltvExpiry,
					onionRoutingPacket,
					blindingPoint,
					skimmedFeeMsat
				})
			);
		}
		if (!channel) {
			const error = `Channel not found: ${idHex}`;
			if (emitRefusal) this.emit('error', channelId, error);
			return { ok: false, actions: [], error, admissionRejected: true };
		}
		const peerPubkey = this.channelPeers.get(idHex);
		if (!peerPubkey) {
			const error = `Peer not found for channel: ${idHex}`;
			if (emitRefusal) this.emit('error', channelId, error);
			return { ok: false, actions: [], error, admissionRejected: true };
		}

		const nextHtlcId = channel.getFullState().localHtlcCounter;
		if (
			options?.expectedHtlcId !== undefined &&
			options.expectedHtlcId !== nextHtlcId
		) {
			const error = `Asset HTLC circuit changed before admission (channel ${idHex})`;
			if (emitRefusal) this.emit('error', channelId, error);
			return { ok: false, actions: [], error, admissionRejected: true };
		}
		const actions = channel.addHtlc(
			amountMsat,
			paymentHash,
			cltvExpiry,
			onionRoutingPacket,
			blindingPoint,
			skimmedFeeMsat,
			options?.customRecords,
			options?.forwardOf,
			options?.forwardTerms
		);
		// A refused add changed nothing in the channel and its ERROR carries no
		// cleanup, so dropping it from the dispatch only drops the event.
		this.processActions(
			peerPubkey,
			channel,
			emitRefusal
				? actions
				: actions.filter((a) => a.type !== ChannelActionType.ERROR)
		);

		// BOLT 2: after sending update_add_htlc we must send commitment_signed so
		// the peer commits the HTLC. This kicks off the commitment exchange.
		// autoSignAndSendCommitment is a no-op if the add failed (needsCommitment
		// stays false), so an errored add does not trigger a commitment.
		if (channel.getChannelId()) {
			this.autoSignAndSendCommitment(channel.getChannelId()!);
		}
		const result = this.resultFromActions(actions);
		// A refused add that spent no HTLC id admitted nothing.
		return !result.ok && channel.getFullState().localHtlcCounter === nextHtlcId
			? { ...result, admissionRejected: true }
			: result;
	}

	/**
	 * Fulfill an HTLC on a channel. With `apart` it pays this node itself
	 * (`IPaymentItself.due`) over an asset channel, whose host can refuse it: the
	 * chain monitors then learn the preimage once the channel has taken the
	 * fulfil, and still before that is written or sent.
	 */
	fulfillHtlc(
		channelId: Buffer,
		htlcId: bigint,
		preimage: Buffer,
		apart = false
	): ChannelResult {
		const idHex = channelId.toString('hex');
		const channel = this.channels.get(idHex);
		// The preimage first, as the final branch (#2187 Step 3b, section 3).
		if (this.assetPaymentsChannel(idHex)) {
			this.recordPreimage(sha256(preimage), preimage);
			return this.admitAssetPayment(idHex, {
				kind: 'fulfill',
				offeredBy: 'peer',
				id: htlcId,
				preimage
			});
		}
		if (!channel && this.finalUpdateStatus(idHex, true)) {
			this.recordPreimage(sha256(preimage), preimage);
			return this.sendFinalUpdate(
				idHex,
				MessageType.UPDATE_FULFILL_HTLC,
				encodeUpdateFulfillHtlcMessage({
					channelId,
					id: htlcId,
					paymentPreimage: preimage
				})
			);
		}
		if (!channel) {
			const error = `Channel not found: ${idHex}`;
			this.emit('error', channelId, error);
			return { ok: false, actions: [], error };
		}
		const peerPubkey = this.channelPeers.get(idHex);
		if (!peerPubkey) {
			const error = `Peer not found for channel: ${idHex}`;
			this.emit('error', channelId, error);
			return { ok: false, actions: [], error };
		}

		// Structural fund-safety invariant (security finding C4): whenever we
		// settle an HTLC by revealing its preimage, deliver that preimage to the
		// chain monitors first. recordPreimage is idempotent, so callers that
		// already record (the node settle paths) cost nothing — but any future
		// settle path that forgets is covered here, making the C4 class of bug
		// (preimage learned but never wired to the monitor → on-chain loss)
		// structurally impossible rather than relying on every caller.
		const preimageHash = sha256(preimage);
		if (!apart) this.recordPreimage(preimageHash, preimage);

		// BOLT 2 quiescence: no update messages after stfu (issue 430). The
		// preimage is already with the monitors (above); the wire half waits.
		if (
			this._deferSettleIfQuiescing(idHex, channel, {
				kind: 'fulfill',
				htlcId,
				preimage
			})
		) {
			return { ok: true, actions: [] };
		}

		const actions = channel.fulfillHtlc(htlcId, preimage);
		if (apart && this.resultFromActions(actions).ok)
			this.recordPreimage(preimageHash, preimage);
		const progress = newDispatchProgress();
		this.processActions(peerPubkey, channel, actions, progress);

		// BOLT 2: after sending update_fulfill_htlc, send commitment_signed to
		// commit the removal. autoSignAndSendCommitment is a no-op unless we owe a
		// commitment, so when the fulfill is already being driven reactively (via
		// handleRevokeAndAck) this does not double-commit.
		//
		// This runs whatever the dispatch reports. A batch the quorum barrier
		// parked (progress.sendsHeld) committed its state and owes the wire in
		// order, and the commitment that removes the HTLC has to queue behind
		// it or nothing ever signs the removal: the restart re-drive of a
		// forwarded fulfil is exactly such a proactive settle, with nobody
		// else to drive the round. After a failed persist (sendsWithheld) the
		// auto-sign defers until the reconnect that transition:blocked forces,
		// whose reestablish replays the fulfil and then signs it.
		if (channel.getChannelId()) {
			this.autoSignAndSendCommitment(channel.getChannelId()!);
		}
		const result = this.resultFromActions(actions);
		// Reports, not dispositions, and kept apart because they mean opposite
		// things: sendsWithheld is a failed persist (nothing durable, the
		// update_fulfill_htlc is not on the wire and only a reconnect retries
		// it); sendsHeld is the quorum barrier parking a committed batch whose
		// sends leave in order once the receipt arrives. The FFOR delegated
		// settle reads the first to leave its slot SETTLING; every other
		// caller settles exactly as it always has.
		if (progress.sendsWithheld) result.sendsWithheld = true;
		if (progress.sendsHeld) result.sendsHeld = true;
		this._noteAuxiliaryRemoval(channel, result, {
			channelId,
			htlcId,
			kind: 'fulfill',
			preimage
		});
		return result;
	}

	/**
	 * Asset channels: the settlements and failures of received HTLCs that
	 * the asset provider refused, by `<channel id hex>:<HTLC id>`. Each is
	 * owed until the channel takes it or no longer holds the HTLC. In
	 * memory only: after a restart the HTLC is still committed and
	 * unresolved in the channel's row, and its replay asks again.
	 */
	private readonly _auxiliaryRemovalsOwed = new Map<
		string,
		{
			channelId: Buffer;
			htlcId: bigint;
			kind: 'fulfill' | 'fail';
			preimage?: Buffer;
			reason?: Buffer;
		}
	>();
	/** Retry attempts made per asset channel in the current interval. */
	private readonly _auxiliaryRetryWindows = new Map<
		string,
		{ since: number; attempts: number }
	>();
	/** The interval the retry attempts of one asset channel are counted in. */
	static readonly AUXILIARY_RETRY_INTERVAL_MS = 60_000;
	/** See Channel.AUXILIARY_MAX_UNDELIVERED_OUTCOMES. */
	static readonly AUXILIARY_MAX_UNDELIVERED_OUTCOMES =
		Channel.AUXILIARY_MAX_UNDELIVERED_OUTCOMES;
	/** The most retry attempts made on one asset channel per interval. */
	static readonly AUXILIARY_RETRY_ATTEMPTS_PER_INTERVAL = 3;

	/** Record or clear what fulfillHtlc or failHtlc left owed on an asset channel. */
	private _noteAuxiliaryRemoval(
		channel: Channel,
		result: ChannelResult,
		removal: {
			channelId: Buffer;
			htlcId: bigint;
			kind: 'fulfill' | 'fail';
			preimage?: Buffer;
			reason?: Buffer;
		}
	): void {
		if (!channel.getFullState().auxiliaryState) return;
		const key = `${removal.channelId.toString('hex')}:${removal.htlcId}`;
		if (result.ok) {
			this._auxiliaryRemovalsOwed.delete(key);
		} else if (result.code === ChannelErrorCode.ASSET_PROVIDER_REFUSED) {
			this._auxiliaryRemovalsOwed.set(key, removal);
		}
	}

	/** True when a settlement or a failure of this received HTLC is owed. */
	owesAuxiliaryRemoval(channelId: Buffer, htlcId: bigint): boolean {
		return this._auxiliaryRemovalsOwed.has(
			`${channelId.toString('hex')}:${htlcId}`
		);
	}

	/**
	 * Take up again what a refusal of the asset provider left owed on the
	 * asset channels: the settlement or the failure of an HTLC, and the
	 * commitment that covers updates already made. Called from the node's
	 * periodic work and on each block. Nothing is owed by a channel without
	 * asset state, and a channel that is not connected is left to its
	 * reestablish, which asks again.
	 *
	 * At most AUXILIARY_RETRY_ATTEMPTS_PER_INTERVAL attempts are made on one
	 * channel per AUXILIARY_RETRY_INTERVAL_MS, however often it is called.
	 * Every attempt the provider refuses raises the one 'error' the refusal
	 * raised the first time. A settlement is given up once its HTLC has
	 * expired: the preimage is not revealed for an HTLC the peer can already
	 * take back on chain.
	 *
	 * `settle`, when given, makes the settlement of an HTLC the caller keeps
	 * a record for, and answers undefined for one it does not. Returns what
	 * the channels took.
	 */
	retryAuxiliaryOwed(
		settle?: (
			channelId: Buffer,
			htlcId: bigint,
			kind: 'fulfill' | 'fail'
		) => ChannelResult | undefined,
		now: number = Date.now()
	): Array<{ channelId: Buffer; htlcId: bigint; kind: 'fulfill' | 'fail' }> {
		const taken: Array<{
			channelId: Buffer;
			htlcId: bigint;
			kind: 'fulfill' | 'fail';
		}> = [];
		if (!this.config.auxiliaryChannels) return taken;
		for (const [hex, channel] of [...this.channels]) {
			const state = channel.getFullState();
			if (!state.auxiliaryState || !state.channelId) continue;
			const owed: Array<{
				channelId: Buffer;
				htlcId: bigint;
				kind: 'fulfill' | 'fail';
				preimage?: Buffer;
				reason?: Buffer;
			}> = [];
			for (const [key, removal] of [...this._auxiliaryRemovalsOwed]) {
				if (!key.startsWith(`${hex}:`)) continue;
				const htlc = state.htlcs.get(`received-${removal.htlcId}`);
				if (!htlc || htlc.state !== HtlcState.COMMITTED) {
					this._auxiliaryRemovalsOwed.delete(key);
					continue;
				}
				if (
					removal.kind === 'fulfill' &&
					this._currentBlockHeight > 0 &&
					htlc.cltvExpiry <= this._currentBlockHeight
				) {
					this._auxiliaryRemovalsOwed.delete(key);
					this.emitContained(
						'error',
						state.channelId,
						`The settlement of HTLC ${removal.htlcId} that the asset provider refused is given up at its expiry ${htlc.cltvExpiry} (channel ${hex})`
					);
					continue;
				}
				owed.push(removal);
			}
			if (
				state.state !== ChannelState.NORMAL &&
				state.state !== ChannelState.SHUTTING_DOWN
			) {
				continue;
			}
			const owesRound =
				channel.needsCommitment() && !channel.isAwaitingRemoteRevocation();
			if (owed.length === 0 && !owesRound) continue;
			const window = this._auxiliaryRetryWindows.get(hex);
			if (
				!window ||
				now - window.since >= ChannelManager.AUXILIARY_RETRY_INTERVAL_MS
			) {
				this._auxiliaryRetryWindows.set(hex, { since: now, attempts: 1 });
			} else if (
				window.attempts >= ChannelManager.AUXILIARY_RETRY_ATTEMPTS_PER_INTERVAL
			) {
				continue;
			} else {
				window.attempts++;
			}
			for (const removal of owed) {
				const result =
					settle?.(removal.channelId, removal.htlcId, removal.kind) ??
					(removal.kind === 'fulfill'
						? this.fulfillHtlc(
								removal.channelId,
								removal.htlcId,
								removal.preimage!
						  )
						: this.failHtlc(
								removal.channelId,
								removal.htlcId,
								removal.reason!
						  ));
				if (result.ok) {
					taken.push({
						channelId: removal.channelId,
						htlcId: removal.htlcId,
						kind: removal.kind
					});
				}
			}
			if (channel.needsCommitment()) {
				this.autoSignAndSendCommitment(state.channelId);
			}
		}
		return taken;
	}

	/**
	 * Fail a received HTLC on a channel. Direction defaults to RECEIVED; an
	 * offered id must be passed explicitly so channel.failHtlc can reject it
	 * rather than cancel an unrelated same-id received HTLC.
	 *
	 * sendsWithheld means the fail is not on disk: this persist failed, or
	 * memory already had the fail from one that did and nothing has landed
	 * since, or quiescence deferred it to a memory-only queue. A restart
	 * before the next landed persist forgets it.
	 */
	failHtlc(
		channelId: Buffer,
		htlcId: bigint,
		reason: Buffer,
		direction: HtlcDirection = HtlcDirection.RECEIVED
	): ChannelResult {
		const idHex = channelId.toString('hex');
		const channel = this.channels.get(idHex);
		// #2187 Step 3b, section 3.
		if (this.assetPaymentsChannel(idHex)) {
			if (direction !== HtlcDirection.RECEIVED)
				return this.assetPaymentRefusal(ASSET_UPDATE_OUTBOX_TEXTS.notIncoming);
			return this.admitAssetPayment(idHex, {
				kind: 'fail',
				offeredBy: 'peer',
				id: htlcId,
				reason
			});
		}
		if (!channel && this.finalUpdateStatus(idHex, true)) {
			if (direction !== HtlcDirection.RECEIVED)
				return { ok: false, actions: [], error: 'Final HTLC is not incoming' };
			return this.sendFinalUpdate(
				idHex,
				MessageType.UPDATE_FAIL_HTLC,
				encodeUpdateFailHtlcMessage({ channelId, id: htlcId, reason })
			);
		}
		if (!channel) {
			const error = `Channel not found: ${idHex}`;
			this.emit('error', channelId, error);
			return { ok: false, actions: [], error };
		}
		const peerPubkey = this.channelPeers.get(idHex);
		if (!peerPubkey) {
			const error = `Peer not found for channel: ${idHex}`;
			this.emit('error', channelId, error);
			return { ok: false, actions: [], error };
		}

		// BOLT 2 quiescence: no update messages after stfu (issue 430).
		if (
			this._deferSettleIfQuiescing(idHex, channel, {
				kind: 'fail',
				htlcId,
				reason,
				direction
			})
		) {
			return { ok: true, actions: [], sendsWithheld: true };
		}

		const actions = channel.failHtlc(htlcId, reason, direction);
		this.processActions(peerPubkey, channel, actions);

		// BOLT 2: after sending update_fail_htlc, send commitment_signed to commit
		// the removal. No-op unless we owe a commitment, so this does not
		// double-commit when the fail is already driven reactively.
		if (channel.getChannelId()) {
			this.autoSignAndSendCommitment(channel.getChannelId()!);
		}
		const result = this.resultFromActions(actions);
		if (this.persistFailed.has(idHex)) result.sendsWithheld = true;
		if (direction === HtlcDirection.RECEIVED) {
			this._noteAuxiliaryRemoval(channel, result, {
				channelId,
				htlcId,
				kind: 'fail',
				reason
			});
		}
		return result;
	}

	/**
	 * Fail a received HTLC with update_fail_malformed_htlc (BOLT 2). Used for
	 * unparseable onions and for invalid_onion_blinding at a non-introduction
	 * blinded hop (BOLT 4 route blinding).
	 */
	failMalformedHtlc(
		channelId: Buffer,
		htlcId: bigint,
		sha256OfOnion: Buffer,
		failureCode: number
	): ChannelResult {
		const idHex = channelId.toString('hex');
		const channel = this.channels.get(idHex);
		// #2187 Step 3b, section 3.
		if (this.assetPaymentsChannel(idHex))
			return this.admitAssetPayment(idHex, {
				kind: 'malformed',
				offeredBy: 'peer',
				id: htlcId,
				sha256OfOnion,
				failureCode
			});
		if (!channel && this.finalUpdateStatus(idHex, true)) {
			return this.sendFinalUpdate(
				idHex,
				MessageType.UPDATE_FAIL_MALFORMED_HTLC,
				encodeUpdateFailMalformedHtlcMessage({
					channelId,
					id: htlcId,
					sha256OfOnion,
					failureCode
				})
			);
		}
		if (!channel) {
			const error = `Channel not found: ${idHex}`;
			this.emit('error', channelId, error);
			return { ok: false, actions: [], error };
		}
		const peerPubkey = this.channelPeers.get(idHex);
		if (!peerPubkey) {
			const error = `Peer not found for channel: ${idHex}`;
			this.emit('error', channelId, error);
			return { ok: false, actions: [], error };
		}

		// BOLT 2 quiescence: no update messages after stfu (issue 430).
		if (
			this._deferSettleIfQuiescing(idHex, channel, {
				kind: 'failMalformed',
				htlcId,
				sha256OfOnion,
				failureCode
			})
		) {
			return { ok: true, actions: [] };
		}

		const actions = channel.failMalformedHtlc(
			htlcId,
			sha256OfOnion,
			failureCode
		);
		this.processActions(peerPubkey, channel, actions);

		// BOLT 2: commit the removal, exactly as failHtlc.
		if (channel.getChannelId()) {
			this.autoSignAndSendCommitment(channel.getChannelId()!);
		}
		return this.resultFromActions(actions);
	}

	/**
	 * Sign and send commitment on a channel.
	 */
	signCommitment(
		channelId: Buffer,
		signature: Buffer,
		htlcSignatures: Buffer[]
	): ChannelResult {
		const idHex = channelId.toString('hex');
		const channel = this.channels.get(idHex);
		if (!channel) {
			const error = `Channel not found: ${idHex}`;
			this.emit('error', channelId, error);
			return { ok: false, actions: [], error };
		}
		const peerPubkey = this.channelPeers.get(idHex);
		if (!peerPubkey) {
			const error = `Peer not found for channel: ${idHex}`;
			this.emit('error', channelId, error);
			return { ok: false, actions: [], error };
		}

		const actions = channel.signCommitment(signature, htlcSignatures);
		this.processActions(peerPubkey, channel, actions);
		return this.resultFromActions(actions);
	}

	/**
	 * Build, sign, and send commitment_signed for a channel.
	 * Called after any update message (fulfill, fail, add, fee) per BOLT 2.
	 */
	autoSignAndSendCommitment(channelId: Buffer): ChannelResult {
		const idHex = channelId.toString('hex');
		const channel = this.channels.get(idHex);
		if (!channel) {
			return { ok: false, actions: [], error: `Channel not found: ${idHex}` };
		}
		const fforRefusal = channel.fforCommitmentRefusal?.();
		if (fforRefusal) return { ok: false, actions: [], error: fforRefusal };
		// The full hold (issue #2248): nothing is signed on a funding that can
		// never confirm. Answered quietly, as the FFOR freeze is: every update
		// asks, and the channel's own refusal is the backstop.
		const heldReason = channel.isFundingConflictHeld()
			? fundingConflictReason(channel.getFullState())
			: null;
		if (heldReason) {
			return {
				ok: false,
				actions: [],
				error: `Cannot sign a commitment: ${heldReason}`
			};
		}

		// BOLT 2: only send commitment_signed when we have pending updates the
		// remote has not yet committed. Re-committing an unchanged state would
		// loop the commitment exchange and reuse stale per-commitment points.
		if (!channel.needsCommitment()) {
			return { ok: true, actions: [] };
		}
		// Commitment-round alternation: never pipeline a second
		// commitment_signed while the previous one is unrevoked. The channel's
		// revocation bookkeeping binds each incoming revoke_and_ack to the one
		// outstanding commitment, and the reestablish retransmit cache holds a
		// single commitment_signed. needsCommitment stays set, so the deferred
		// signature goes out from the revoke_and_ack handler below.
		if (channel.isAwaitingRemoteRevocation()) {
			return { ok: true, actions: [] };
		}
		// Deferred the same way: needsCommitment stays set, and the
		// reestablish tail signs once the withheld updates have been replayed.
		if (this.sendsWithheldOnConnection.has(idHex)) {
			return { ok: true, actions: [] };
		}
		const peerPubkey = this.channelPeers.get(idHex);
		if (!peerPubkey) {
			return {
				ok: false,
				actions: [],
				error: `Peer not found for channel: ${idHex}`
			};
		}

		const signer = channel.getSigner();
		if (!signer) {
			return {
				ok: false,
				actions: [],
				error: 'No signer available for channel'
			};
		}

		const state = channel.getFullState();
		// Use the NEXT per-commitment point (for the next commitment we're signing)
		const perCommitPoint =
			state.remoteNextPerCommitmentPoint ||
			state.remoteCurrentPerCommitmentPoint;
		if (!perCommitPoint) {
			return {
				ok: false,
				actions: [],
				error: 'No remote per-commitment point'
			};
		}

		// Use next commitment number (current + 1) for post-update signing
		const nextCommitNum = state.remoteCommitmentNumber + 1n;

		let actions: ChannelAction[];
		if (state.auxiliaryState) {
			// Asset channels: the commitment is built with the provider's
			// answer. If that cannot be had, nothing of this round is signed,
			// sent or stored, and the caller is told so by name; the updates
			// stay owed a commitment, which retryAuxiliaryOwed signs from the
			// node's periodic work and on each block.
			let partial: Buffer;
			let htlcSigs: Buffer[];
			try {
				partial = this.signCommitmentPartial(
					state,
					signer,
					perCommitPoint,
					nextCommitNum
				);
				htlcSigs = signRemoteHtlcSignaturesTaproot(
					state,
					signer,
					perCommitPoint,
					nextCommitNum
				);
			} catch (err) {
				const error = auxiliaryProviderError(state, 'a commitment', err);
				this.emitContained('error', channelId, error.message);
				return {
					ok: false,
					actions: [],
					error: error.message,
					code: ChannelErrorCode.ASSET_PROVIDER_REFUSED
				};
			}
			actions = channel.signCommitment(Buffer.alloc(64), htlcSigs, partial);
		} else if (isTaprootChannel(state.channelType)) {
			// option_taproot: co-sign the peer's next commitment with a MuSig2 partial
			// (fresh single-use signing nonce + peer's verification nonce), plus a
			// BIP340 Schnorr signature per HTLC second-level tx.
			const partial = this.signCommitmentPartial(
				state,
				signer,
				perCommitPoint,
				nextCommitNum
			);
			const htlcSigs = signRemoteHtlcSignaturesTaproot(
				state,
				signer,
				perCommitPoint,
				nextCommitNum
			);
			actions = channel.signCommitment(Buffer.alloc(64), htlcSigs, partial);
		} else {
			const { signature, htlcSignatures } = signRemoteCommitment(
				state,
				signer,
				perCommitPoint,
				nextCommitNum
			);
			if (channel.isSplicePendingLock()) {
				// Fully-signed splice awaiting its lock: every commitment update
				// signs BOTH active fundings (current + pending splice) and goes
				// out as a start_batch batch answered by one revoke_and_ack.
				const spliced = channel.getSplicedStateForSigning();
				if (!spliced) {
					return {
						ok: false,
						actions: [],
						error: 'Pending splice: spliced state unavailable for batch signing'
					};
				}
				const spliceSigned = signRemoteCommitment(
					spliced,
					signer,
					perCommitPoint,
					nextCommitNum
				);
				actions = channel.signCommitment(signature, htlcSignatures, undefined, {
					spliceSignature: spliceSigned.signature,
					spliceHtlcSignatures: spliceSigned.htlcSignatures
				});
			} else {
				actions = channel.signCommitment(signature, htlcSignatures);
			}
		}
		this.processActions(peerPubkey, channel, actions);
		if (state.auxiliaryState) {
			// A refused signature is an answer, not a success.
			const refused = actions.find(
				(a): a is IErrorAction => a.type === ChannelActionType.ERROR
			);
			if (refused) {
				return { ok: false, actions, ...refusalFields(refused) };
			}
		}
		return { ok: true, actions };
	}

	quoteCooperativeClose(
		channelId: Buffer,
		scriptPubkey: Buffer,
		acceptStaleStateRisk = false
	): import('../chain/closing').ICooperativeCloseQuote {
		const channel = this.channels.get(channelId.toString('hex'));
		if (!channel) throw new Error('Channel not found');
		const peer = this.channelPeers.get(channelId.toString('hex'));
		if (!peer) throw new Error('Peer not found for channel');
		return channel.quoteCooperativeClose(
			scriptPubkey,
			this.peerNegotiatedSimpleClose(peer),
			this.config.getClosingFeeratePerKw?.() ?? 0,
			acceptStaleStateRisk
		);
	}

	/** Initiate cooperative shutdown on a channel. */
	initiateShutdown(
		channelId: Buffer,
		scriptPubkey: Buffer,
		acceptStaleStateRisk = false,
		externalDestination = false
	): ChannelResult {
		const idHex = channelId.toString('hex');
		const channel = this.channels.get(idHex);
		if (!channel) {
			// A conversion's hold refuses the cooperative close (#2151 Step 5b,
			// v1.1 item 7).
			if (this.conversionHeld(idHex))
				return {
					ok: false,
					actions: [],
					error: this.holdText(idHex)
				};
			// A released conversion refuses the cooperative close (#2151 Step
			// 4c1, 10.3), on either parent kind (Step 4c2, 2.2).
			// Without a release of this side the same close can succeed later (#2454).
			const refused = this.assetConversion?.refusesClose(idHex);
			if (refused)
				return {
					ok: false,
					actions: [],
					error: refused,
					...(refused !== ASSET_CONVERSION_FUNDING_TEXTS.releasedClose && {
						code: ChannelErrorCode.BUSY,
						transient: true
					})
				};
		}
		if (!channel && this.finalUpdateStatus(idHex)) {
			try {
				if (!this.finalTransport)
					throw new Error('Final transport unavailable');
				// A local close start ends a conversion attempt first (#2151).
				this.assetConversion?.closed(idHex);
				this.finalTransport.initiateShutdown(idHex, scriptPubkey);
				this.finalCloses.because(idHex, 'user');
				return { ok: true, actions: [] };
			} catch (err) {
				return { ok: false, actions: [], error: String(err) };
			}
		}
		// An asset channel of the private splice profile (#2226).
		if (!channel && this.assetProfileChannel(idHex)) {
			try {
				if (!this.assetClose) throw new Error(ASSET_CLOSE_TEXTS.unsupported);
				// A refused close leaves a conversion attempt alone; a started
				// one ends it first (#2151).
				this.assetClose.assertCanStart(idHex, scriptPubkey);
				this.assetConversion?.closed(idHex);
				this.assetClose.start(idHex, scriptPubkey);
				this.finalCloses.because(idHex, 'user');
				return { ok: true, actions: [] };
			} catch (err) {
				return { ok: false, actions: [], error: String(err) };
			}
		}
		if (!channel) {
			const error = `Channel not found: ${idHex}`;
			this.emit('error', channelId, error);
			return { ok: false, actions: [], error };
		}
		const peerPubkey = this.channelPeers.get(idHex);
		if (!peerPubkey) {
			const error = `Peer not found for channel: ${idHex}`;
			this.emit('error', channelId, error);
			return { ok: false, actions: [], error };
		}

		const before = channel.getFullState();
		const previous = {
			state: before.state,
			localShutdownScript: before.localShutdownScript,
			externalClose: before.externalClose,
			staleCloseRiskAccepted: before.staleCloseRiskAccepted,
			simpleClose: before.simpleClose
		};
		// Stamp the negotiation path from the init-feature intersection before
		// the state machine runs (its script rules depend on it). Not on a
		// channel held on an adopted splice that can never confirm (issue
		// #2248): it refuses the close and nothing of it is written.
		if (!channel.isFundingConflictHeld()) {
			channel.setSimpleClose(this.peerNegotiatedSimpleClose(peerPubkey));
			this.applyClosingFeerate(channel);
		}

		const actions = channel.initiateShutdown(
			scriptPubkey,
			acceptStaleStateRisk,
			externalDestination
		);
		const progress = newDispatchProgress();
		this.processActions(peerPubkey, channel, actions, progress);
		if (
			externalDestination &&
			progress.sendsWithheld &&
			!progress.sendsHeld &&
			!progress.attemptedMessageTypes.has(MessageType.SHUTDOWN)
		) {
			channel.rollbackShutdown(previous);
			return {
				ok: false,
				actions: [],
				error: 'External close intent was not persisted'
			};
		}
		const errorAction = actions.find((a) => a.type === ChannelActionType.ERROR);
		if (errorAction) {
			return {
				ok: false,
				actions,
				...refusalFields(errorAction as IErrorAction)
			};
		}
		this.emit('channel:pending-close', channelId, 'local');
		return { ok: true, actions };
	}

	/**
	 * Update the fee rate on a channel (opener only).
	 */
	updateChannelFee(channelId: Buffer, feeratePerKw: number): ChannelResult {
		const idHex = channelId.toString('hex');
		const channel = this.channels.get(idHex);
		const final = !channel && this.finalUpdateStatus(idHex);
		if (final) {
			if (
				!Number.isSafeInteger(feeratePerKw) ||
				feeratePerKw < 253 ||
				feeratePerKw > 100000
			)
				return {
					ok: false,
					actions: [],
					error: 'Commitment feerate is outside the permitted range'
				};
			const highest = final.highestFeeratePerKw;
			if (this.finalRules() && highest !== null) {
				// The peer may have payments, or room for more, out of an update
				// under way that this side's ledger does not show yet.
				if (final.pending)
					return {
						ok: false,
						actions: [],
						error:
							'Another update of the channel is under way, try again shortly'
					};
				if (feeratePerKw > Math.max(highest, final.feeratePerKw))
					return {
						ok: false,
						actions: [],
						error: `Commitment feerate ${feeratePerKw} sat/kw needs more than this side has beyond its reserve and what the peer could add: ${highest} sat/kw is the highest`
					};
			}
			return this.sendFinalUpdate(
				idHex,
				MessageType.UPDATE_FEE,
				encodeUpdateFeeMessage({ channelId, feeratePerKw })
			);
		}
		if (!channel) {
			const error = `Channel not found: ${idHex}`;
			this.emit('error', channelId, error);
			return { ok: false, actions: [], error };
		}
		const peerPubkey = this.channelPeers.get(idHex);
		if (!peerPubkey) {
			const error = `Peer not found for channel: ${idHex}`;
			this.emit('error', channelId, error);
			return { ok: false, actions: [], error };
		}

		// BOLT 2 quiescence: update_fee is an update message too. Dropped, not
		// deferred: fee refresh is periodic and idempotent, the next cycle
		// re-proposes once the session ends.
		if (channel.isQuiescing()) {
			return {
				ok: false,
				actions: [],
				error: 'Cannot update fee: channel is quiescing'
			};
		}

		const actions = channel.updateFee(feeratePerKw);
		this.processActions(peerPubkey, channel, actions);
		// Check for errors in actions
		const errorAction = actions.find((a) => a.type === ChannelActionType.ERROR);
		if (errorAction) {
			return {
				ok: false,
				actions,
				...refusalFields(errorAction as IErrorAction)
			};
		}

		// BOLT 2: update_fee only takes effect once committed. Like the HTLC
		// update paths, we must follow it with commitment_signed so the new
		// feerate is actually committed (promoted from pendingFeeratePerKw on
		// revoke_and_ack). Without this the fee stays staged forever, and the
		// next commitment built at the uncommitted feerate desyncs against the
		// peer — producing "invalid commitment signature" on the next HTLC.
		// autoSignAndSendCommitment is a no-op unless we owe a commitment.
		if (channel.getChannelId()) {
			const signed = this.autoSignAndSendCommitment(channel.getChannelId()!);
			if (!signed.ok && channel.getFullState().auxiliaryState) {
				return { ...signed, actions };
			}
		}
		return { ok: true, actions };
	}

	/**
	 * Provide the caller-owed tx_signatures witnesses for a v2 open: the
	 * public answer to channel:txsigs-needed (issue 307). During the live
	 * exchange the channel still lives in the temporary map (promotion
	 * happens once the open leaves AWAITING_TX_SIGNATURES) while the event
	 * carries the PERMANENT id, so the lookup covers both maps; getChannel
	 * alone cannot resolve it inside the notification callback. Dispatches
	 * the resulting actions (persist, wire send, funding watch) through the
	 * normal action path and promotes a completed exchange, mirroring the
	 * inbound tx_signatures handler.
	 */
	provideTxSignatures(
		channelId: Buffer,
		txid: Buffer,
		outputIndex: number,
		witnesses: Buffer[][]
	): ChannelResult {
		const idHex = channelId.toString('hex');
		const channel =
			this.channels.get(idHex) ?? this.findChannelByChannelIdInTemp(channelId);
		if (!channel) {
			const error = `Channel not found: ${idHex}`;
			this.emit('error', channelId, error);
			return { ok: false, actions: [], error };
		}
		// A temp-resident channel's peer binding is keyed by its temporary id.
		const peerPubkey =
			this.channelPeers.get(idHex) ??
			this.channelPeers.get(channel.getTemporaryChannelId().toString('hex'));
		if (!peerPubkey) {
			const error = `Peer not found for channel: ${idHex}`;
			this.emit('error', channelId, error);
			return { ok: false, actions: [], error };
		}

		const actions = channel.sendTxSignatures(txid, outputIndex, witnesses);
		this.processActions(peerPubkey, channel, actions);
		this._promoteV2ChannelIfReady(peerPubkey, channel);
		const errorAction = actions.find((a) => a.type === ChannelActionType.ERROR);
		if (errorAction) {
			return {
				ok: false,
				actions,
				...refusalFields(errorAction as IErrorAction)
			};
		}
		return { ok: true, actions };
	}

	/**
	 * Deliver a third-party input owner's witness for an EXTERNAL funding
	 * input of a v2 open (issue #572): the out-of-band answer to the
	 * externalInputIndices half of channel:txsigs-needed. The channel
	 * validates the witness against the recorded prevouts before storing it,
	 * and the last delivery releases our withheld tx_signatures. The same
	 * dual-map lookup as provideTxSignatures applies: during the live
	 * exchange the channel may still be temp-resident while the signal
	 * carries the PERMANENT id. Promotion after dispatch keeps the fork's
	 * promote-on-ready guarantee (97df373): when the peer signed first, this
	 * flush is the last step of the open and the channel must leave the temp
	 * map before its early channel_ready or confirmation dispatch arrives.
	 */
	provideV2ExternalWitness(
		channelId: Buffer,
		prevTxid: Buffer,
		prevOutputIndex: number,
		witness: Buffer[]
	): ChannelResult {
		const idHex = channelId.toString('hex');
		const channel =
			this.channels.get(idHex) ?? this.findChannelByChannelIdInTemp(channelId);
		if (!channel) {
			const error = `Channel not found: ${idHex}`;
			this.emit('error', channelId, error);
			return { ok: false, actions: [], error };
		}
		// A temp-resident channel's peer binding is keyed by its temporary id.
		const peerPubkey =
			this.channelPeers.get(idHex) ??
			this.channelPeers.get(channel.getTemporaryChannelId().toString('hex'));
		if (!peerPubkey) {
			const error = `Peer not found for channel: ${idHex}`;
			this.emit('error', channelId, error);
			return { ok: false, actions: [], error };
		}

		let actions: ChannelAction[];
		try {
			actions = channel.provideV2ExternalWitness(
				prevTxid,
				prevOutputIndex,
				witness
			);
		} catch (err) {
			// The channel throws WITHOUT touching state: a refusal of the
			// caller's delivery, not a channel failure. Nothing to dispatch
			// and no 'error' event (the initiateFundingRbf refusal
			// convention); the caller retries with a correct witness.
			return { ok: false, actions: [], error: (err as Error).message };
		}
		// The caller's obligation to the input owner is discharged by the
		// tx_signatures this release sends, not by the channel accepting the
		// witness, so a dispatch that stopped short of the wire has to reach it.
		const progress = newDispatchProgress();
		this.processActions(peerPubkey, channel, actions, progress);
		this._promoteV2ChannelIfReady(peerPubkey, channel);
		const errorAction = actions.find((a) => a.type === ChannelActionType.ERROR);
		if (errorAction) {
			return {
				ok: false,
				actions,
				...refusalFields(errorAction as IErrorAction)
			};
		}
		return {
			ok: true,
			actions,
			sendsWithheld:
				progress.sendsWithheld ||
				progress.sendsHeld ||
				this.txSignaturesStillHeld(channel)
		};
	}

	/**
	 * Deliver a third-party input owner's witness for an EXTERNAL input of a
	 * splice-in (issue #592): the answer to channel:splice-txsigs-needed. The
	 * channel validates the witness against the recorded prevouts before
	 * storing it, and the last delivery releases our withheld tx_signatures,
	 * which is what makes the splice broadcastable. Permanent map only: a
	 * splice exists only on an established channel.
	 */
	provideSpliceExternalWitness(
		channelId: Buffer,
		prevTxid: Buffer,
		prevOutputIndex: number,
		witness: Buffer[]
	): ChannelResult {
		const idHex = channelId.toString('hex');
		const channel = this.channels.get(idHex);
		if (!channel) {
			const error = `Channel not found: ${idHex}`;
			this.emit('error', channelId, error);
			return { ok: false, actions: [], error };
		}
		const peerPubkey = this.channelPeers.get(idHex);
		if (!peerPubkey) {
			const error = `Peer not found for channel: ${idHex}`;
			this.emit('error', channelId, error);
			return { ok: false, actions: [], error };
		}

		let actions: ChannelAction[];
		try {
			actions = channel.provideSpliceExternalWitness(
				prevTxid,
				prevOutputIndex,
				witness
			);
		} catch (err) {
			// The channel throws WITHOUT touching state: a refusal of the
			// caller's delivery, not a channel failure. Nothing to dispatch and
			// no 'error' event (the initiateFundingRbf refusal convention); the
			// caller retries with a correct witness.
			return { ok: false, actions: [], error: (err as Error).message };
		}
		const progress = newDispatchProgress();
		this.processActions(peerPubkey, channel, actions, progress);
		const errorAction = actions.find((a) => a.type === ChannelActionType.ERROR);
		if (errorAction) {
			return {
				ok: false,
				actions,
				...refusalFields(errorAction as IErrorAction)
			};
		}
		return {
			ok: true,
			actions,
			sendsWithheld:
				progress.sendsWithheld ||
				progress.sendsHeld ||
				this.txSignaturesStillHeld(channel)
		};
	}

	/**
	 * Handle peer disconnection: mark all channels with this peer as AWAITING_REESTABLISH.
	 * `cause` (who closed, and the transport's reason) goes into the error
	 * an open that dies here reports.
	 */
	handlePeerDisconnected(
		peerPubkey: string,
		cause?: { initiator: 'local' | 'remote'; reason?: string }
	): void {
		// Before the channels forget their pre-commitment splices: a composite
		// splice (issue #1922) ends with the connection and must hear it first.
		this.assetConversion?.disconnected(peerPubkey);
		this.assetOpening?.disconnect(peerPubkey);
		this.assetSplice?.disconnected(peerPubkey);
		this.assetUpdates?.disconnected(peerPubkey);
		this.assetClose?.disconnected(peerPubkey);
		this.assetSpliceConfirmation?.disconnected(peerPubkey);
		this.conversionLock?.disconnected(peerPubkey);
		this.finalTransport?.disconnected(peerPubkey);
		this.emit('peer:disconnected', peerPubkey);
		const openDiedOnDisconnect = (state: ChannelState): string => {
			const base = `Peer disconnected during channel open (state: ${state})`;
			if (!cause) return base;
			const side = cause.initiator === 'remote' ? 'peer' : 'us';
			return cause.reason
				? `${base}: closed by ${side}: ${cause.reason}`
				: `${base}: closed by ${side}`;
		};
		// A parked reestablish (issue #462) describes a connection that is now
		// gone, so its timer is retired. The entry stays with its ORIGINAL
		// deadline: the peer that reconnects and re-sends gets what is left of
		// the one window it was granted, not another one.
		for (const entry of this.heldUnknownReestablish.values()) {
			if (entry.peerPubkey !== peerPubkey || !entry.timer) continue;
			clearTimeout(entry.timer);
			entry.timer = null;
		}
		// The same for a reestablish held on a chain read (issue #2248): the
		// connection that owed it is gone, and the next one starts its own
		// bound. The hold itself stays until the read answers.
		for (const hold of this._reestablishHolds.values()) {
			if (hold.peer !== peerPubkey) continue;
			if (hold.timer) clearTimeout(hold.timer);
			hold.timer = undefined;
			hold.peer = undefined;
			hold.parked = undefined;
		}
		// Established channels → mark for reestablish
		for (const channel of this.getChannelsByPeer(peerPubkey)) {
			// Anything held behind the quorum barrier goes FIRST, and is
			// dropped rather than flushed. markForReestablish rolls the channel
			// backward under it: uncommitted received HTLCs are deleted and
			// their balance credited back, offered HTLCs are un-fulfilled and
			// un-failed, an uncommitted fee update is rolled back and the
			// splice driver is reset. A held message describes the view before
			// all of that, so releasing it later would put a description of
			// state this channel no longer has onto the wire. What is
			// retransmittable comes back through the outbox and the reestablish
			// rules; what is not was a negotiation that restarts.
			const channelIdHex = channel.getChannelId()?.toString('hex');
			if (channelIdHex) {
				this.purgeBarrierQueue(channelIdHex);
				this.sendsWithheldOnConnection.delete(channelIdHex);
			}
			// A promoted v1 opener still awaiting funding_signed has no
			// commitment to resume: BOLT 2 has no reestablish before
			// funding_signed, and the peers (eclair, LND) forget the attempt
			// on disconnect. markForReestablish does nothing for this state,
			// so without this arm the channel sat in the permanent map
			// forever and its funding pledges renewed for the life of the
			// process (issue #412). Drop the whole lifecycle and free the
			// inputs; the channel object keeps its historical state, exactly
			// as a refused funding_signed leaves it.
			if (
				channel.getState() === ChannelState.SENT_FUNDING_CREATED &&
				channel.getFullState().fundingVersion !== 2
			) {
				this.removeCurrentChannelLifecycle(peerPubkey, channel);
				this.emit(
					'error',
					channel.getChannelId() ?? channel.getTemporaryChannelId(),
					openDiedOnDisconnect(ChannelState.SENT_FUNDING_CREATED)
				);
				this.releaseRefusedV1FundingPledges(channel);
				continue;
			}
			this._rollbackForReestablish(channel);
			// Quiescence never survives a disconnect (BOLT 2); retire the
			// watchdog and release anything parked behind the session.
			this._syncQuiescenceWatchdog(channel);
			// The disconnect dropped any un-acked RBF request; coins selected
			// to raise its contribution are free again.
			this.releaseDanglingV2Pledges(channel);
			// A dead unfunded v2 open: either the drop branch just abandoned
			// a committed RBF renegotiation nothing was signed for, or the
			// channel was already ERRORED by an abort whose echo never
			// arrived. Remove it entirely, mirroring the restart path (which
			// deletes the row). Leaving it ERRORED left a silent permanent
			// channel that no reestablish, disposition or cleanup ever
			// touches; a peer that still asks after removal gets the
			// unknown-channel error and ends the attempt on its side.
			//
			// Not for a record this process only read off disk: nothing has
			// checked it against the peer or the chain, and a restore can hand
			// back an older view of an open that has since funded. Such a
			// channel is retained here and removed, if it really is dead, by
			// the funding-missing watchdog, which asks the chain and then waits
			// out BOLT 2's 2016 blocks (issue #463).
			if (
				channel.isAbandonedV2Open() &&
				channelIdHex &&
				!channel.isRecordRestoredFromDisk()
			) {
				this.channels.delete(channelIdHex);
				this.channelPeers.delete(channelIdHex);
				this.txSignaturesDropped.delete(channelIdHex);
				this.emit(
					'channel:abandoned',
					channel.getChannelId()!,
					'dead unfunded v2 open removed on disconnect'
				);
				this.releaseAbandonedV2Pledges(channel);
			}
		}

		// Early-stage channels → abort (BOLT 2: no reestablish before
		// funding_signed for v1; before the initial commitment_signed for v2)
		const earlyStates = new Set([
			ChannelState.NONE,
			ChannelState.SENT_OPEN,
			ChannelState.SENT_ACCEPT,
			ChannelState.SENT_FUNDING_CREATED,
			ChannelState.DUAL_FUNDING_V2,
			ChannelState.AWAITING_TX_SIGNATURES
		]);

		for (const [tempId, channel] of this.tempChannels) {
			if (this.channelPeers.get(tempId) !== peerPubkey) continue;
			const finalId = channel.getChannelId()?.toString('hex');
			if (
				finalId &&
				isFinalNegotiation(channel) &&
				(this.config.finalOpening?.storage.loadFinalOpeningSession(finalId) ||
					(isAssetNegotiation(channel) && this.assetOpening?.pending(finalId)))
			)
				continue;
			const state = channel.getState();
			// A dead unfunded v2 open still in the temp map: it errored as
			// the tx_abort responder and the aborting peer disconnected
			// before this side ever heard back. ERRORED is not an early
			// state, so the sweep below skipped it forever. Remove it and
			// let the node delete any row via channel:abandoned.
			if (channel.isAbandonedV2Open()) {
				this.tempChannels.delete(tempId);
				this.channelPeers.delete(tempId);
				this.emit(
					'channel:abandoned',
					channel.getChannelId() ?? channel.getTemporaryChannelId(),
					'dead unfunded v2 open removed on disconnect'
				);
				this.releaseAbandonedV2Pledges(channel);
				continue;
			}
			if (!earlyStates.has(state)) continue;

			// A v2 open past its point of no return (the durable record exists)
			// is NOT abortable: BOLT 2 requires the signature exchange to
			// resume over reestablish. The promotion normally happened with the
			// batch that created the record; catch any channel the disconnect
			// beat to it, then treat it like the established loop above.
			if (channel.getFullState().v2InFlight != null) {
				this._promoteV2ChannelIfReady(peerPubkey, channel);
				const idHex = channel.getChannelId()?.toString('hex');
				if (idHex && this.channels.has(idHex)) {
					this.purgeBarrierQueue(idHex);
					this.sendsWithheldOnConnection.delete(idHex);
					this._rollbackForReestablish(channel);
					this.releaseDanglingV2Pledges(channel);
					continue;
				}
			}

			channel.failOpenOnDisconnect();
			this.tempChannels.delete(tempId);
			this.channelPeers.delete(tempId);
			this.emit(
				'error',
				channel.getTemporaryChannelId(),
				openDiedOnDisconnect(state)
			);
			// A live record-less v2 negotiation died with its peer: nothing
			// was ever signed, so its funding pledges release at once
			// (issue #311). The getter answers empty for the v1 states in
			// this sweep.
			this.releaseAbandonedV2Pledges(channel);
		}
	}

	/**
	 * Handle peer reconnection: send channel_reestablish for all peer channels.
	 */
	handlePeerReconnected(peerPubkey: string): void {
		// Each reconnect handler runs in its own containment: one that throws
		// is reported and never skips the others, so the coordinator's import
		// retry, the final transport and every channel_reestablish still run
		// (#2177).
		const contained = (run: () => void): void => {
			try {
				run();
			} catch (error) {
				this.emitContained(
					'error',
					null,
					error instanceof Error ? error.message : String(error)
				);
			}
		};
		contained((): void => this.assetConversion?.reconnected(peerPubkey));
		contained((): void => this.assetOpening?.reconnect(peerPubkey));
		contained((): void => this.assetSplice?.reconnected(peerPubkey));
		contained((): void => {
			const confirmation = this.assetSpliceConfirmation;
			if (!confirmation) return;
			void confirmation
				// The reconnect's re-proof is followed by no report: its end
				// settles the gate, as a receive's and a retry's do (#2300,
				// #2333). The gate's own rule applies, so a closed gate stays
				// closed while a proof is still in its lookup, and an evaluation
				// that changes nothing wakes nothing. An open gate stays open for
				// the lookup, so what waited for it is woken here: the updates
				// (#2304) and a stored close (#2314).
				.reconnected(peerPubkey, (id, txid): void => {
					this.assetSpliceChecked(id, txid);
					this.settleAssetSpliceDepth(id);
					this.assetFundingVerified(id);
				})
				.catch((error): void =>
					this.emitContained('error', null, error.message)
				);
		});
		contained((): void => {
			void this.conversionLock
				?.reconnected(peerPubkey)
				.catch((error): void =>
					this.emitContained('error', null, error.message)
				);
		});
		contained((): void => this.finalTransport?.reconnected(peerPubkey));
		for (const channel of this.getChannelsByPeer(peerPubkey)) {
			if (channel.getState() === ChannelState.AWAITING_REESTABLISH) {
				// Waiting on the node's first chain read (issue #2248).
				if (this._deferReestablish(peerPubkey, channel)) continue;
				this.sendReestablish(peerPubkey, channel);
			} else if (channel.getState() === ChannelState.ERRORED) {
				// Recovery 5.6 liveness: the peer-close request survives
				// crashes as a persisted disposition, not as a wire message.
				// Repeat it on every reconnect until the peer's force close
				// resolves the channel on chain; empty for ordinary errors.
				const actions = channel.buildRecoveryCloseActions();
				if (actions.length > 0) {
					this.processActions(peerPubkey, channel, actions);
				}
			}
		}
	}

	/**
	 * Build and dispatch this channel's `channel_reestablish`, and announce a
	 * reestablish this node could NOT build (issue #919).
	 *
	 * Every caller goes through here so the announcement can never be
	 * forgotten at one site. The notice is taken and emitted BEFORE the
	 * dispatch: it describes a LOCAL storage fault, which is true whatever
	 * the batch then does, and dispatching first would risk losing it to a
	 * re-entrant handler throwing out of the action loop.
	 */
	private sendReestablish(peerPubkey: string, channel: Channel): void {
		channel.setSpliceNegotiated(this.peerSupportsSplicing(peerPubkey));
		const actions = channel.createReestablish();
		const missing = channel.takeReestablishSecretMissingNotice();
		if (missing) {
			this.emit(
				'reestablish:secret-missing',
				channel.getChannelId() ?? channel.getTemporaryChannelId(),
				missing.revocationIndex,
				missing.secretIndex
			);
		}
		this.processActions(peerPubkey, channel, actions);
	}

	/**
	 * Make this channel's channel_reestablish wait for the node's first chain
	 * read of its adopted zero-conf splices (issue #2248), until
	 * releaseReestablish. A connection that comes up meanwhile gets ours on
	 * the release, or when the bound runs out, counted from that connection;
	 * the peer's own reestablish waits with it. Idempotent.
	 */
	holdReestablish(channelId: Buffer): void {
		const idHex = channelId.toString('hex');
		if (!this._reestablishHolds.has(idHex)) {
			this._reestablishHolds.set(idHex, {});
		}
	}

	/**
	 * End the wait holdReestablish began (issue #2248): the first read
	 * answered, failed, or ran out of its bound. A connection that came up
	 * meanwhile gets our channel_reestablish now, and the peer's parked one
	 * is handled after it, as on any reconnect. A no-op without a hold.
	 */
	releaseReestablish(channelId: Buffer): void {
		const idHex = channelId.toString('hex');
		const hold = this._reestablishHolds.get(idHex);
		if (!hold) return;
		this._reestablishHolds.delete(idHex);
		if (hold.timer) clearTimeout(hold.timer);
		const peer = hold.peer;
		if (!peer || this.channelPeers.get(idHex) !== peer) return;
		const channel = this.channels.get(idHex);
		if (channel?.getState() === ChannelState.AWAITING_REESTABLISH) {
			try {
				this.sendReestablish(peer, channel);
			} catch (err) {
				this.emitContained(
					'error',
					channelId,
					`Error sending a channel_reestablish held for a chain read: ${
						err instanceof Error ? err.message : String(err)
					}`
				);
			}
		}
		// Through handleMessage, so the peer's message meets every screen it
		// would have met on arrival.
		if (hold.parked) {
			this.handleMessage(peer, MessageType.CHANNEL_REESTABLISH, hold.parked);
		}
	}

	/**
	 * A connection came up for a channel whose reestablish is held (issue
	 * #2248): owe it ours, and start the bound from this connection. False
	 * when the channel is not held, so the caller sends at once.
	 */
	private _deferReestablish(peerPubkey: string, channel: Channel): boolean {
		const channelId = channel.getChannelId() ?? channel.getTemporaryChannelId();
		const idHex = channelId.toString('hex');
		const hold = this._reestablishHolds.get(idHex);
		if (!hold) return false;
		if (hold.timer) clearTimeout(hold.timer);
		// A message parked on an earlier connection was dropped with it
		// (handlePeerDisconnected); one parked on this connection, before a
		// repeated bring-up, is the peer's answer and stays.
		hold.peer = peerPubkey;
		hold.timer = setTimeout(
			() => this.releaseReestablish(channelId),
			this.reestablishHoldMs
		);
		hold.timer.unref?.();
		return true;
	}

	/**
	 * Give up every broadcast a held channel can never get mined (issue
	 * #2248): its dead splices, the held one and each after it, and, on a
	 * row already force closed on one of their outputs, that close's
	 * commitment and its anchor child, whose CPFP stops re-bidding. The
	 * watcher drops them from its retry queue, with any queued transaction
	 * spending one of them. Returns the txids given up, display order; empty
	 * when the channel holds nothing.
	 */
	voidHeldSpliceBroadcasts(channelId: Buffer): string[] {
		const idHex = channelId.toString('hex');
		const channel = this.channels.get(idHex);
		if (!channel) return [];
		const dead = channel.heldSpliceTxids();
		if (dead.length === 0) return [];
		const txids = [...dead];
		const state = channel.getFullState();
		const closeOnDead =
			state.state === ChannelState.FORCE_CLOSED &&
			state.closeSpendsFundingTxid !== undefined &&
			dead.includes(
				Buffer.from(state.closeSpendsFundingTxid).reverse().toString('hex')
			);
		const cpfp = closeOnDead
			? this._pendingCommitmentCpfp.get(idHex)
			: undefined;
		if (cpfp) {
			this._pendingCommitmentCpfp.delete(idHex);
			const children = cpfp.children;
			if (children && children.inputs.length > 0) {
				releaseInputPledgesBestEffort(
					this.fundingProvider,
					children.inputs.splice(0)
				);
			}
			if (cpfp.action.commitmentTxid) txids.push(cpfp.action.commitmentTxid);
			txids.push(...(children?.txids ?? []));
		}
		this.emitContained('broadcast:void', txids);
		return txids;
	}

	/**
	 * Offer a held splice to the network once (issue #2248), through the
	 * authorization a rebroadcast takes: for a block whose read finds neither
	 * the competing spend nor the splice. Returns whether it was dispatched.
	 */
	offerHeldSplice(channelId: Buffer, spliceTxidDisplayHex: string): boolean {
		return this._dispatchReauthorization(channelId, (channel) =>
			channel.buildHeldSpliceOfferActions(spliceTxidDisplayHex)
		);
	}

	/**
	 * Send the durable peer-close request NOW, rather than waiting for the
	 * next reconnect to regenerate it (recovery 5.6 liveness).
	 *
	 * handlePeerReconnected repeats the request on every reconnect, which
	 * covers a crash between the ERRORED persist and the socket. It does not
	 * cover a channel that reaches the held ERRORED state while the peer is
	 * ALREADY connected, which is the ordinary case for a capsule-restored
	 * channel the peer errors: nothing automatic will close it, and without
	 * this both sides would sit waiting on each other until something else
	 * happens to reconnect them (issue #469).
	 *
	 * Returns whether a request was actually sent; empty for a channel with no
	 * recovery-close disposition, which is every ordinary error.
	 */
	sendRecoveryCloseRequest(channelId: Buffer): boolean {
		const idHex = channelId.toString('hex');
		const channel = this.getChannel(channelId);
		const peerPubkey = this.channelPeers.get(idHex);
		if (!channel || !peerPubkey) return false;
		if (channel.getState() !== ChannelState.ERRORED) return false;
		const actions = channel.buildRecoveryCloseActions();
		if (actions.length === 0) return false;
		this.processActions(peerPubkey, channel, actions);
		return true;
	}

	/**
	 * markForReestablish plus the report its rollback owes the node.
	 *
	 * Deferred out of this turn, exactly as the deferred-settle drain is: at
	 * startup this runs from restoreChannel, and the node's forwarding
	 * linkages, payment records and htlc-to-payment map are all loaded AFTER
	 * the channels are, so a synchronous emit would look them up before they
	 * exist. The durable backstops behind it (the owed-upstream pass, and the
	 * stuck-payment sweep) cover a crash in between, so nothing here needs a
	 * persisted marker of its own.
	 */
	private _rollbackForReestablish(channel: Channel): void {
		// A row already wrapped in AWAITING_REESTABLISH gets the unsigned-add
		// rollback WITHOUT being re-wrapped: markForReestablish refuses that
		// state on purpose, because wrapping it again would overwrite
		// preReestablishState with AWAITING_REESTABLISH and lose the state the
		// channel is meant to return to. A capsule can hold exactly such a row,
		// and without this the add it carries survives to be replayed (issue
		// #469).
		const abandoned =
			channel.getState() === ChannelState.AWAITING_REESTABLISH
				? channel.dropUnsignedHeldAdds()
				: channel.markForReestablish();
		if (abandoned.length === 0) return;
		const channelId = channel.getChannelId() ?? channel.getTemporaryChannelId();
		setImmediate(() => {
			try {
				this.emit('htlc:local-add-abandoned', channelId, abandoned);
			} finally {
				// Asset channels: an abandoned add that carried units left a
				// failed outcome in the channel's asset state. The host is
				// told now, and again from the row until it has taken it.
				if (channel.getFullState().auxiliaryState) {
					this._notifyAuxiliaryResolutions(channel);
				}
				// Issue #2098, step 5: and the end of an outgoing leg it was.
				this._notifyForwardLegEnds(channel);
			}
		});
	}

	/**
	 * Restore a channel from persisted state.
	 * Channels in NORMAL state are transitioned to AWAITING_REESTABLISH
	 * since we need to send channel_reestablish before resuming operations.
	 *
	 * @param keyIndex - If provided and channelKeyDeriver exists, re-derives
	 *   per-channel keys instead of using shared global keys.
	 * @param perChannelKeys - Key material ALREADY derived for `keyIndex` (see
	 *   getRecoveryChannelMaterial). Passing it keeps the deriver, a caller
	 *   supplied callback, to a single evaluation per channel, so the state's
	 *   basepoints and the signer's secrets cannot come from two different
	 *   answers. Omit it and the deriver is called here, as before.
	 */
	restoreChannel(
		channel: Channel,
		peerPubkey: string,
		keyIndex?: number | null,
		perChannelKeys?: IPerChannelKeys | null
	): void {
		assertLegacyCommitmentProfile(channel.getFullState());
		// Rows written before opens lowercased the caller's pubkey can carry
		// any case, and inbound connections register the lowercase form.
		peerPubkey = normalizeHexPubkey(peerPubkey);
		if (this.config.chainHash) {
			channel.announcementChainHash = this.config.chainHash;
		}
		const channelId = channel.getChannelId();
		if (channelId) {
			// Wire signer — use per-channel keys when available
			let fundingPrivkey = this.config.localFundingPrivkey;
			let htlcBasepointSecret = this.config.htlcBasepointSecret;

			// 0 is the node-level shared-key signer; a per-channel restore
			// replaces it with the channel's own index below.
			let signerKeyIndex = 0;
			if (
				keyIndex != null &&
				(perChannelKeys || this.config.channelKeyDeriver)
			) {
				const keys = perChannelKeys ?? this.config.channelKeyDeriver!(keyIndex);
				fundingPrivkey = keys.fundingPrivkey;
				htlcBasepointSecret = keys.htlcBasepointSecret;
				// Preserve key index on channel for future persists
				channel.channelKeyIndex = keyIndex;
				// Advance _nextChannelIndex past any restored index
				if (keyIndex >= this._nextChannelIndex) {
					this._nextChannelIndex = keyIndex + 1;
				}
				signerKeyIndex = keyIndex;
			}

			const signer = this.makeSigner(
				signerKeyIndex,
				fundingPrivkey,
				htlcBasepointSecret
			);
			channel.setSigner(signer);

			// Rebuild the in-memory splice session/driver for a persisted in-flight
			// splice BEFORE markForReestablish, so the splice survives the
			// reconnect handling (markForReestablish keeps it only when present).
			channel.restoreSpliceInFlight();
			// Same for a v2 open past its initial commitment_signed: rebuild the
			// builder-less session from the durable record so the signature
			// exchange resumes over channel_reestablish.next_funding.
			channel.restoreV2InFlight();
			// And refuse to resume one whose commitment #0 has no outputs to
			// broadcast, while our witnesses can still keep the funding off
			// chain (issue #387). The disposal is in memory only, so it is
			// reported for the node to persist: without that the unsafe row
			// stays on disk as AWAITING_TX_SIGNATURES and is resurrected on
			// every restart, and an ERRORED channel is never reconnected, so
			// nothing else would ever clean it up.
			const disposition = channel.refuseUnviableV2InFlight();
			// Rows written before the open sites derived the enforced reserve
			// carry the configured static value forever (issues #381, #387).
			// Lower it to what their capacity prices. Derived from the row alone,
			// never from this node's current configuration: that configuration is
			// mutable between runs, and a row is not less broken because the
			// operator has since changed it.
			channel.repairEnforcedChannelReserve();
			// And the mirror: the reserve a v2 row KEEPS was never negotiated,
			// so a row that predates the derivation carries the configured
			// constant, which above 1,000,000 sat is LESS than the peer
			// requires of us. Raise it (issue #387).
			channel.repairKeptChannelReserve();
			// Rows written before lockedFundingTxids existed get what they prove
			// (issue #1899). The method reads through a wrapped state, so the
			// order against markForReestablish does not matter. Not persisted
			// here: the next write of the row carries it.
			channel.backfillLockedFundingTxids();

			// Mark channels for reestablishment — after a restart the peer
			// connection is lost, so we must complete channel_reestablish
			// before resuming normal operations (BOLT 2 §5).
			const st = channel.getState();
			if (
				st === ChannelState.NORMAL ||
				st === ChannelState.AWAITING_FUNDING_CONFIRMED ||
				st === ChannelState.AWAITING_CHANNEL_READY ||
				st === ChannelState.SHUTTING_DOWN ||
				// A close under negotiation must complete channel_reestablish
				// before it resumes, exactly like any other operational state,
				// and markForReestablish has always handled it; only this list
				// left it out. A held channel makes the omission matter: it
				// sends no reestablish, so it never reaches its timeout either.
				st === ChannelState.NEGOTIATING_CLOSING ||
				// Already wrapped by the session that persisted it. It is not
				// re-wrapped, but it still owes the unsigned-add rollback.
				st === ChannelState.AWAITING_REESTABLISH ||
				st === ChannelState.SPLICING ||
				// A v2 open is only reestablishable when the durable record made
				// it resumable; a row persisted before the record existed keeps
				// its legacy shape (an inert AWAITING_TX_SIGNATURES orphan, and
				// the quorum startup guard still gets to see it). DUAL_FUNDING_V2
				// rows never reach here: they are RBF-renegotiation residue and
				// the node removes them durably before restoring channels.
				(st === ChannelState.AWAITING_TX_SIGNATURES &&
					channel.getFullState().v2InFlight != null)
			) {
				this._rollbackForReestablish(channel);
				// After the rollback, which can drop the only pending update.
				channel.repairWatchtowerCommitmentCache();
			}
			this.channels.set(channelId.toString('hex'), channel);
			this.channelPeers.set(channelId.toString('hex'), peerPubkey);
			this._notifyAuxiliaryResolutions(channel, { deferWrite: true });
			this._notifyForwardLegEnds(channel, { deferWrite: true });
			// A row exists only from funding_signed on: an asset opening that
			// is restored is irrevocable, and a host that was never told, or
			// whose callback threw, is told now. The mark rides the next
			// write of the row.
			if (this._isAuxiliaryOpenPastFundingSigned(channel)) {
				this.auxiliaryOpensCommitted.add(channelId.toString('hex'));
				this._notifyAuxiliaryFundingSigned(peerPubkey, channel, {
					persist: false
				});
			}
			// After registering: the listener looks the channel up.
			this._handOffRevokedCommitments(
				channelId,
				peerPubkey,
				channel,
				channel.takeOwedWatchtowerBackups()
			);
			// Reported only now: a listener persists the disposal, and both the
			// channel and its peer mapping have to be registered before it can.
			if (disposition !== 'none') {
				this.emit('channel:v2-open-disposed', channelId, disposition);
				this.emit(
					'error',
					channelId,
					disposition === 'refused'
						? 'v2 open refused on restore: commitment #0 has no broadcastable output'
						: 'v2 open replacement abandoned on restore: commitment #0 has no broadcastable output'
				);
			}
			// This channel came from persistence, so the node-level state that
			// would resolve its committed inbound HTLCs (MPP part sets, held
			// forwards, the forwarding machinery's view) died with the previous
			// process. Arm the one-shot repair; reestablish fires it.
			this.channelsAwaitingRestoreRepair.add(channelId.toString('hex'));
		}
	}

	/**
	 * Register a channel as one whose record came off disk at startup.
	 *
	 * Called by the node's storage restore ONLY. Deliberately not inside
	 * restoreChannel, which is also the live re-restore path for a blocked
	 * persist resync and for both abandonment reverts: those re-read a row
	 * this process itself negotiated, and marking them would disable the
	 * removals that keep dead opens from accumulating.
	 */
	markChannelRestoredFromDisk(channelId: Buffer): void {
		this.channels.get(channelId.toString('hex'))?.markRecordRestoredFromDisk();
	}

	/**
	 * Whether this channel's record was loaded from disk at startup and has
	 * therefore never been checked against anything but itself. Callers that
	 * would DELETE a channel on a local inference must refuse while this is
	 * true and let the chain answer instead (issue #463).
	 */
	isChannelRestoredFromDisk(channelId: Buffer): boolean {
		return (
			this.channels
				.get(channelId.toString('hex'))
				?.isRecordRestoredFromDisk() ?? false
		);
	}

	/**
	 * Get the peer pubkey for a channel.
	 */
	getPeerForChannel(channelId: Buffer): string | undefined {
		const id = channelId.toString('hex');
		return (
			this.channelPeers.get(id) ??
			this.config.finalOpening?.storage.loadFinalOpeningSession(id)?.peer
		);
	}

	/**
	 * Get a channel by its channel ID (checks both permanent and temp maps).
	 */
	getChannel(channelId: Buffer): Channel | undefined {
		const hex = channelId.toString('hex');
		return this.channels.get(hex) || this.tempChannels.get(hex);
	}

	/**
	 * Get a temp channel by its temporary channel ID.
	 */
	getTempChannel(tempChannelId: Buffer): Channel | undefined {
		return this.tempChannels.get(tempChannelId.toString('hex'));
	}

	/**
	 * Get all channels for a specific peer.
	 */
	getChannelsByPeer(peerPubkey: string): Channel[] {
		peerPubkey = normalizeHexPubkey(peerPubkey);
		const result: Channel[] = [];
		for (const [id, channel] of this.channels) {
			if (this.channelPeers.get(id) === peerPubkey) {
				result.push(channel);
			}
		}
		return result;
	}

	/**
	 * List all channels (including pending opens in tempChannels).
	 */
	listChannels(): Channel[] {
		return [...this.channels.values(), ...this.tempChannels.values()];
	}

	/**
	 * Distinct pubkeys of every peer we track a channel with, pending opens
	 * included.
	 */
	listChannelPeers(): string[] {
		return [
			...new Set([...this.channelPeers.values(), ...this.finalOpeningPeers()])
		];
	}

	stopAssetOpenings(): void {
		this.conversionConflict?.destroy();
		this.assetConversion?.destroy();
		this.assetOpening?.destroy();
		this.assetClose?.destroy();
		this.assetSplice?.destroy();
	}

	handleAssetOpenFrame(peer: string, subtype: number, raw: Buffer): void {
		// A final channel's conflict exchange (#2151 Step 6b, section 3): the
		// node hands it subtypes 64 and 65 when no legacy channel has the id.
		if (
			subtype === BeignetCustomSubtype.SPLICE_CONFLICT ||
			subtype === BeignetCustomSubtype.SPLICE_CONFLICT_ACK
		) {
			this.conversionConflict?.frame(peer, subtype, raw);
			return;
		}
		if (
			subtype === BeignetCustomSubtype.ASSET_CLOSE ||
			subtype === BeignetCustomSubtype.ASSET_CLOSE_CONSENT
		) {
			this.assetClose?.frame(peer, subtype, raw);
			return;
		}
		if (subtype === BeignetCustomSubtype.ASSET_UPDATE) {
			if (this.assetConversion?.observeAssetUpdate(peer, raw)) return;
			this.assetUpdates?.custom(peer, raw);
			return;
		}
		// A released conversion's own frames are dropped (#2151 Step 4c1, 8.2).
		if (
			(subtype === BeignetCustomSubtype.ASSET_SPLICE ||
				subtype === BeignetCustomSubtype.ASSET_SPLICE_CONSENT) &&
			this.assetConversion?.dropsFrame(peer, subtype, raw)
		)
			return;
		// The conversion phases (#2151) of subtype 98: terms and replies, and
		// a layout, layout_ack or signing frame (Step 4b) under a live
		// conversion's own attempt.
		if (
			subtype === BeignetCustomSubtype.ASSET_SPLICE &&
			raw.length >= 2 &&
			(raw[1] === 7 ||
				raw[1] === 8 ||
				(raw[1] <= 6 && !!this.assetConversion?.ownsFrame(peer, raw)))
		) {
			this.assetConversion?.custom(peer, raw);
			return;
		}
		// A consent under a live conversion's own attempt (#2151 Step 4b).
		if (
			subtype === BeignetCustomSubtype.ASSET_SPLICE_CONSENT &&
			!!this.assetConversion?.ownsConsent(peer, raw)
		) {
			this.assetConversion.consent(peer, raw);
			return;
		}
		if (
			subtype === BeignetCustomSubtype.ASSET_SPLICE ||
			subtype === BeignetCustomSubtype.ASSET_SPLICE_CONSENT
		)
			this.assetSplice?.custom(peer, subtype, raw);
		else this.assetOpening?.custom(peer, subtype, raw);
	}

	finalOpeningPeers(): string[] {
		return [
			...new Set([
				...(this.finalTransport?.peers() ?? []),
				...(this.assetOpening?.peers() ?? [])
			])
		];
	}

	/**
	 * Channels whose real SCID or either side's alias equals `scid`, in
	 * listChannels order. More than one when a peer-chosen alias collides
	 * with another channel's SCID.
	 */
	getChannelsByScid(scid: Buffer): readonly Channel[] {
		return this.getOwnChannelIndex().byScid.get(scid.toString('hex')) ?? [];
	}

	/**
	 * Whether `pubkey` is the peer of a channel that has a channel id. Unlike
	 * listChannelPeers, a peer with only a pending open does not count.
	 */
	hasChannelWithPeer(pubkey: string): boolean {
		return this.countChannelsWithPeer(pubkey) > 0;
	}

	/** How many of `pubkey`'s channels hasChannelWithPeer counts. */
	countChannelsWithPeer(pubkey: string): number {
		return (
			(this.getOwnChannelIndex().peers.get(pubkey) ?? 0) +
			(this.finalTransport?.count(pubkey) ?? 0)
		);
	}

	private getOwnChannelIndex(): {
		byScid: Map<string, Channel[]>;
		peers: Map<string, number>;
	} {
		// Every counter only grows, so the sum changes whenever any of them does.
		const revision =
			this.channels.writes +
			this.tempChannels.writes +
			this.channelPeers.writes +
			Channel.getScidRevision();
		if (this.ownChannelIndex?.revision === revision)
			return this.ownChannelIndex;
		const byScid = new Map<string, Channel[]>();
		const peers = new Map<string, number>();
		for (const map of [this.channels, this.tempChannels]) {
			for (const channel of map.values()) {
				const state = channel.getFullState();
				for (const scid of [
					state.shortChannelId,
					state.scidAlias,
					state.remoteScidAlias
				]) {
					if (!scid) continue;
					const key = scid.toString('hex');
					const named = byScid.get(key);
					if (!named) byScid.set(key, [channel]);
					else if (named[named.length - 1] !== channel) named.push(channel);
				}
				const channelId = channel.getChannelId();
				const peer = channelId && this.getPeerForChannel(channelId);
				if (peer) peers.set(peer, (peers.get(peer) ?? 0) + 1);
			}
		}
		this.ownChannelIndex = { revision, byScid, peers };
		return this.ownChannelIndex;
	}

	/**
	 * Notify that a funding transaction has been confirmed.
	 * `confirmedTxidHex` (display byte order) names WHICH candidate reached
	 * depth when the watcher tracks several (post-signatures RBF); omitted
	 * means the channel's current funding tx.
	 */
	handleFundingConfirmed(channelId: Buffer, confirmedTxidHex?: TxidHex): void {
		const id = channelId.toString('hex');
		const storage = this.config.finalOpening?.storage;
		// The session alone, so an unreadable exit cannot hold the depth (#2293).
		if (storage?.loadFinalOpeningSession(id)) {
			if (confirmedTxidHex) {
				const known = this.finalDepthByChannel.get(id) ?? new Set<string>();
				known.add(confirmedTxidHex);
				this.finalDepthByChannel.set(id, known);
				this.finalObservedClose.get(id)?.outranked?.delete(confirmedTxidHex);
				const a =
					storage.canUpdateFinalCommitments &&
					storage.loadFinalSpliceAttempts(id).slice(-1)[0];
				if (
					a &&
					a.funded &&
					bitcoin.Transaction.fromHex(a.funded).getId() === confirmedTxidHex
				)
					this.finalSplice?.depth(
						id,
						confirmedTxidHex,
						!!this.finalTransport?.connected(id)
					);
				const close = this.finalObservedClose.get(id);
				this.updateFinalDepth(id);
				// This funding's height was reported while the close of another
				// still held the exit there (#2350). A close of this one holds the
				// exit here, where choosing again could take a stale sighting.
				if (
					close &&
					!this.finalObservedClose.has(id) &&
					!close.spends?.some((o): boolean =>
						o.startsWith(confirmedTxidHex + ':')
					)
				)
					this.reselectPlainExit(id, confirmedTxidHex);
			}
			return;
		}
		const channel = this.channels.get(id);
		if (!channel) return;

		const peerPubkey = this.channelPeers.get(id);
		if (!peerPubkey) return;

		const confirmedTxid = confirmedTxidHex
			? Buffer.from(confirmedTxidHex, 'hex').reverse()
			: undefined;
		const actions = channel.fundingConfirmed(confirmedTxid);
		this.processActions(peerPubkey, channel, actions);
	}

	/**
	 * Resolve the per-channel on-chain signing secrets for a channel's monitor.
	 *
	 * Channels opened with a per-channel key deriver hold basepoints that are NOT
	 * the node-level base secrets, so on-chain claims — our to_remote on a remote
	 * force-close, plus to_local/HTLC sweeps on our own commitment — must be signed
	 * with the channel's own keys. Returns null for channels created without
	 * per-channel keys, in which case callers fall back to node-level base secrets.
	 */
	private perChannelMonitorKeys(channel: Channel | undefined): {
		revocationBasepointSecret: Buffer;
		paymentBasepointSecret: Buffer;
		delayedPaymentBasepointSecret?: Buffer;
		htlcBasepointSecret?: Buffer;
	} | null {
		const keyIndex = channel?.channelKeyIndex;
		if (!this.config.channelKeyDeriver || keyIndex == null) return null;
		const k = this.config.channelKeyDeriver(keyIndex);
		if (!k.revocationBasepointSecret || !k.paymentBasepointSecret) return null;
		return {
			revocationBasepointSecret: k.revocationBasepointSecret,
			paymentBasepointSecret: k.paymentBasepointSecret,
			delayedPaymentBasepointSecret: k.delayedPaymentBasepointSecret,
			htlcBasepointSecret: k.htlcBasepointSecret
		};
	}

	/**
	 * Resolve per-channel monitor signing secrets by channel ID (used by the node
	 * when restoring persisted monitors). Returns null when per-channel keys are
	 * not in use for the channel.
	 */
	getMonitorSigningKeys(channelId: Buffer): {
		revocationBasepointSecret: Buffer;
		paymentBasepointSecret: Buffer;
		delayedPaymentBasepointSecret?: Buffer;
		htlcBasepointSecret?: Buffer;
	} | null {
		return this.perChannelMonitorKeys(
			this.channels.get(channelId.toString('hex'))
		);
	}

	/**
	 * Resolve the LOCAL key material for a channel being reconstructed from a
	 * static channel backup: the per-channel deriver keys for a non-null
	 * channelKeyIndex, or the node-level basepoints for legacy channels. Also
	 * returns the local channel config the manager would use for a new channel.
	 * Never advances the next-channel index (restoreChannel handles that).
	 *
	 * `perChannelKeys` is the deriver's WHOLE answer, returned so the caller
	 * can hand it back to restoreChannel: the reconstructed state's
	 * basepoints and the signer's secrets then provably come from ONE
	 * evaluation of the callback, rather than two that a non-deterministic
	 * implementation could answer differently.
	 */
	getRecoveryChannelMaterial(channelKeyIndex: number | null): {
		basepoints: IChannelBasepoints;
		perCommitmentSeed: Buffer;
		localConfig: IChannelConfig;
		perChannelKeys: IPerChannelKeys | null;
	} {
		if (this.config.channelKeyDeriver && channelKeyIndex != null) {
			const keys = this.config.channelKeyDeriver(channelKeyIndex);
			return {
				basepoints: keys.basepoints,
				perCommitmentSeed: keys.perCommitmentSeed,
				localConfig: this.config.localConfig || DEFAULT_CHANNEL_CONFIG,
				perChannelKeys: keys
			};
		}
		return {
			basepoints: this.config.localBasepoints,
			perCommitmentSeed: this.config.localPerCommitmentSeed,
			localConfig: this.config.localConfig || DEFAULT_CHANNEL_CONFIG,
			perChannelKeys: null
		};
	}

	/**
	 * Update the sweep destination on every existing chain monitor. Used when a
	 * wallet-owned sweep address becomes available after startup, so pending
	 * force-close recoveries redirect to the wallet instead of the funding key.
	 */
	setMonitorDestinationScript(destinationScript: Buffer): void {
		this._walletDestinationScript = destinationScript;
		for (const monitor of this.monitors.values()) {
			monitor.setDestinationScript(destinationScript);
		}
	}

	/**
	 * Force close a channel by broadcasting the latest local commitment.
	 *
	 * `feeRatePerVbyte` prices the anchor CPFP child and the monitor's first
	 * sweeps. With `noDeadlineFeeRatePerVbyte`, a commitment that holds no
	 * HTLC is priced at that rate instead: nothing on it has to confirm by a
	 * deadline (see forceClosePackageRate).
	 */
	forceClose(
		channelId: Buffer,
		destinationScript: Buffer,
		feeRatePerVbyte = 10,
		network?: import('bitcoinjs-lib').Network,
		noDeadlineFeeRatePerVbyte?: number
	): ChannelResult {
		const idHex = channelId.toString('hex');
		const storage = this.config.finalOpening?.storage;
		const finalSession = storage?.loadFinalOpeningSession(idHex);
		if (storage && finalSession) {
			let exit: Buffer;
			try {
				// Unsigned, it has nothing to broadcast and can only be dropped.
				if (this.finalTransport?.abandon(idHex, 'Opening closed locally'))
					return { ok: true, actions: [] };
				exit = this.requestFinalExit(idHex, finalSession.peer, 'user');
			} catch (err) {
				return {
					ok: false,
					actions: [],
					error: err instanceof Error ? err.message : String(err)
				};
			}
			this.broadcastFinalExit(idHex, exit);
			return {
				ok: true,
				actions: [{ type: ChannelActionType.BROADCAST_TX, tx: exit }]
			};
		}
		const channel = this.channels.get(idHex);
		if (!channel) {
			const error = `Channel not found: ${idHex}`;
			this.emit('error', channelId, error);
			return { ok: false, actions: [], error };
		}

		const signer = this.signerFor(channel, true);
		// PLAN, then abandon, then APPLY. The order is the whole point.
		//
		// A force close is the operator's exit and must not queue behind a
		// barrier that may never release: its batch carries no persist, so the
		// wire-order rule would park it behind whatever this channel is already
		// holding, and a refusal there would suppress the commitment broadcast
		// while the CHANNEL_CLOSED beside it still ran and this method still
		// answered ok. But abandoning the queue is irreversible, and a close
		// legitimately refuses for several reasons (an uncertain or stale
		// restored state, a missing remote signature or taproot nonce, a splice
		// it cannot adopt), so it cannot be done first either: a REFUSED close
		// would consume the very batch it was meant to replace, including a
		// held recovery declaration.
		//
		// Planning separates the two. Everything that can refuse happens before
		// the queue is touched and before the channel moves; once the plan is
		// ready nothing is left that can decline, so ending the off-chain
		// protocol and preserving off-chain order behind an unreachable quorum
		// are no longer in tension.
		//
		// The channel holds no monitor, so the fact only this side knows travels
		// with the request: a CLOSED channel whose recorded mutual close is
		// already on chain has no dead end to rescue (issue #622). A restored
		// monitor cannot say which it is until its watch reports, and travels as
		// that third answer rather than as a no.
		const existingMonitor = this.monitors.get(idHex);
		const plan = channel.prepareForceClose(
			signer,
			this._forceCloseChainFacts(idHex)
		);
		if (!plan.ok) {
			this.emit('error', channelId, plan.error);
			return {
				ok: false,
				actions: [
					{ type: ChannelActionType.ERROR, message: plan.error }
				] as ChannelAction[],
				error: plan.error
			};
		}

		// Detach, apply, dispatch, THEN settle. Nothing between the plan and
		// its application may run a listener: an observer that throws would
		// leave the queue gone and the close never applied, and one that
		// synchronously re-enters this manager would move the channel out from
		// under a commitment already built against it. So the teardown is
		// split, and only its callback-free half runs in that gap.
		const detached = this._detachQueueForTerminalClose(idHex);
		const actions = channel.applyForceClosePlan(plan);
		const peerPubkey = this.channelPeers.get(channelId.toString('hex'));
		if (peerPubkey) {
			this._dispatchTerminalForceClose(peerPubkey, channel, actions);
		}
		// What the detached batches still owed, with their wire half suppressed
		// and every observer failure contained. After the dispatch above, so a
		// listener re-entering this channel meets a FORCE_CLOSED one.
		this._settleDetachedQueueAfterTerminalClose(idHex, detached);
		this.emit('channel:force-closing', channelId, 'local');

		// The view the broadcast commitment was built from. Live state, except
		// for a close against a splice that is on chain but below its lock
		// depth (issue #764): the channel deliberately stays on the pre-splice
		// funding there, so anything that has to recognise the transaction we
		// are broadcasting - the anchor CPFP child, the monitor's
		// classification and sweeps - has to read the plan's view instead.
		// A close on the funding a held splice spent (issue #2248) is the same
		// case: the channel stays on the dead splice's funding.
		const state =
			plan.provisionalSpliceClose?.view ??
			plan.earlierFundingClose?.view ??
			channel.getFullState();
		// What this commitment's package bids: the deadline rate while an HTLC
		// is on it, the no-deadline rate when none is. The monitor starts at
		// the same rate, so a sweep it builds before the next fee estimate
		// (the to_local sweep, built when the commitment is first seen) is
		// priced like the package it belongs to.
		const packageRate = this.forceClosePackageRate(
			state,
			feeRatePerVbyte,
			noDeadlineFeeRatePerVbyte
		);

		// Anchor channels: the commitment is broadcast at a low feerate, so attach
		// a wallet-funded CPFP child spending our local anchor to speed confirmation.
		this._maybeCpfpAnchorCommitment(
			channelId,
			state,
			actions,
			feeRatePerVbyte,
			noDeadlineFeeRatePerVbyte
		);

		// A fresh monitor starts blank: no tracked outputs, no classification and
		// no irrevocable-depth clock. Handing one to a channel whose funding spend
		// is already CONFIRMED destroys the record of the transaction that
		// actually settled and leaves the replacement waiting on a commitment that
		// can never confirm, so the close never resolves and the watch is never
		// retired (issue #622). Keep the existing monitor instead, aiming its
		// sweeps at this call's destination.
		//
		// An adoption is the exception: the plan moved the close onto a NEW
		// funding outpoint, so the confirmed spend the monitor recorded belongs to
		// the outpoint the channel just left and a monitor of the new one is
		// exactly what is needed. A close against a splice below its lock depth
		// is the same case (issue #764): the channel did not move, but the
		// transaction we broadcast spends the new outpoint all the same.
		//
		// A confirmation this session has yet to re-prove keeps the monitor for
		// the same reason: the record it holds is the only copy, and discarding
		// it on a height the restore itself zeroed would destroy it over an
		// unanswered question.
		let monitor: ChainMonitor;
		if (
			existingMonitor !== undefined &&
			(existingMonitor.isCommitmentConfirmed() ||
				existingMonitor.isCommitmentReverifyPending()) &&
			plan.spliceAdoption === null &&
			plan.provisionalSpliceClose === null &&
			plan.v2Adoption === null
		) {
			monitor = existingMonitor;
			monitor.setDestinationScript(destinationScript);
		} else {
			// Signing with the channel's own per-channel keys when present,
			// falling back to node-level base secrets.
			const perCh = this.perChannelMonitorKeys(channel);
			monitor = new ChainMonitor(
				state,
				destinationScript,
				packageRate,
				perCh?.revocationBasepointSecret ||
					this.config.revocationBasepointSecret ||
					this.config.localFundingPrivkey,
				perCh?.paymentBasepointSecret ||
					this.config.paymentBasepointSecret ||
					this.config.localFundingPrivkey,
				network,
				perCh?.delayedPaymentBasepointSecret ||
					this.config.delayedPaymentBasepointSecret ||
					this.config.localFundingPrivkey,
				perCh?.htlcBasepointSecret || this.config.htlcBasepointSecret
			);
		}
		this.monitors.set(idHex, monitor);
		this.applyFixedOutputFeeRules(idHex, monitor);
		this._seedMonitorPreimages(idHex, monitor);
		// Persist the monitor NOW. Without this it only reaches storage once the
		// funding spend is detected on-chain — if the session ends first, the
		// next restore sees FORCE_CLOSED with no monitor, never re-watches the
		// funding, and the to_local sweep is silently orphaned.
		this.emit('monitor:updated', idHex, monitor);

		return { ok: true, actions };
	}

	/**
	 * What this manager's monitor of a channel says about the chain, for the
	 * force close refusals the channel cannot decide alone: whether a spend
	 * of the funding is recorded confirmed, or only unproved this session,
	 * and the spend recorded, with whose it is and the outpoint it spends
	 * (issue #2248).
	 */
	private _forceCloseChainFacts(idHex: string): IForceCloseChainFacts {
		const monitor = this.monitors.get(idHex);
		if (!monitor) {
			return {
				fundingSpendConfirmed: false,
				fundingSpendReverifyPending: false,
				recordedFundingSpend: null
			};
		}
		const recorded = monitor.getFullState().commitmentBroadcast;
		return {
			fundingSpendConfirmed: monitor.isCommitmentConfirmed(),
			fundingSpendReverifyPending: monitor.isCommitmentReverifyPending(),
			recordedFundingSpend: recorded
				? {
						txid: recorded.txid,
						ours: recorded.commitmentType === CommitmentType.OUR_COMMITMENT,
						...(recorded.spentOutpoint
							? { spentOutpoint: { ...recorded.spentOutpoint } }
							: {})
				  }
				: null
		};
	}

	/**
	 * The exit of a channel held on an adopted zero-conf splice that can
	 * never confirm (issue #2248), asked of the channel with its signer and
	 * this manager's chain facts, signing nothing: `'earlier-funding-close'`
	 * when every close of it publishes our commitment on the funding the
	 * held splice spent, else `'none'` with what blocks it. Null for a
	 * channel that is not held or not here.
	 */
	fundingConflictExit(
		channelId: Buffer
	):
		| { exit: 'earlier-funding-close' }
		| { exit: 'none'; blockedBy: string }
		| null {
		const idHex = channelId.toString('hex');
		const channel = this.channels.get(idHex);
		if (!channel) return null;
		return channel.fundingConflictExit(
			this.signerFor(channel, true),
			this._forceCloseChainFacts(idHex)
		);
	}

	/**
	 * This side's cached signature over the peer's commitment, as the file
	 * a held peer's import reads (issue #2248, d; Channel's
	 * exportEarlierSignature). Read only. Null for a channel not here.
	 */
	exportEarlierSignature(
		channelId: Buffer
	):
		| { ok: true; file: IEarlierSignatureExport }
		| { ok: false; error: string }
		| null {
		const channel = this.channels.get(channelId.toString('hex'));
		return channel ? channel.exportEarlierSignature() : null;
	}

	/**
	 * Import the peer's export onto a held row adopted before the earlier
	 * funding's record was kept (issue #2248, d; Channel's
	 * importEarlierSignature), with this manager's signer and chain facts,
	 * as the exit is asked. The file and the operator's values are checked
	 * first, so a malformed file is refused for any channel id. `reads`
	 * carries the chain's value of the earlier funding, read by the caller
	 * beforehand, and `commit`, its durable write of the row. Null for a
	 * channel not here.
	 */
	importEarlierSignature(
		channelId: Buffer,
		file: unknown,
		operator?: IEarlierSignatureOperatorValues,
		reads: {
			chainFundingSatoshis?: bigint | null;
			commit?: () => boolean;
		} = {}
	):
		| {
				ok: true;
				localCommitmentNumber: bigint;
				valueSource: 'chain' | 'operator';
				splitSource: 'pinned' | 'operator';
				feeratePerKw: number;
		  }
		| { ok: false; error: string }
		| null {
		const idHex = channelId.toString('hex');
		const read = readEarlierSignatureImport(file, idHex, operator);
		if (!read.ok) {
			return {
				ok: false,
				error: `${EARLIER_SIGNATURE_IMPORT_REFUSED}${read.reason}`
			};
		}
		const channel = this.channels.get(idHex);
		if (!channel) return null;
		return channel.importEarlierSignature(
			file,
			operator,
			this.signerFor(channel, true),
			// The manager's own chain facts, after the caller's reads: a
			// caller's `chain` never replaces them.
			{ ...reads, chain: this._forceCloseChainFacts(idHex) }
		);
	}

	/**
	 * Handle when a channel's funding outpoint is spent on-chain.
	 * Creates a ChainMonitor if one doesn't exist, then processes chain actions.
	 */
	handleFundingSpent(
		channelId: Buffer,
		spendingTx: import('bitcoinjs-lib').Transaction,
		blockHeight: number,
		destinationScript: Buffer,
		feeRatePerVbyte = 10,
		revocationBasepointSecret?: Buffer,
		paymentPrivkey?: Buffer,
		network?: import('bitcoinjs-lib').Network,
		// Which funding outpoint the reporting watch saw this transaction
		// spend (issue #479). APPENDED, never inserted: ChannelManager is
		// exported, and moving an existing optional argument breaks a
		// TypeScript consumer's build and silently shifts a JavaScript
		// consumer's key material and network into the wrong slots. The one
		// production caller passing it writes the intervening arguments out,
		// which is the cost of not breaking everyone else's.
		spentOutpoint?: { txid: string; outputIndex: number }
	): ChainAction[] {
		const channelIdHex = channelId.toString('hex');
		const runtime = this.config.finalOpening;
		// A reverted candidate spending its parent, before any other arm
		// (#2151 Step 6a, v1.1 item 8).
		if (runtime && this.revertedSpend(channelIdHex, spendingTx, blockHeight))
			return [];
		const records = runtime
			? channelTypeRecordsOf(runtime.storage, channelIdHex)
			: [];
		// A record's funding spending its parent is the channel's type change,
		// not a close: no close is observed for it in either branch below.
		if (
			records.some(
				(r): boolean =>
					bitcoin.Transaction.fromHex(r.funding.fundingTxHex).getId() ===
					spendingTx.getId()
			)
		)
			return [];
		// A released conversion candidate spending its parent is its
		// successor, not a close (#2151 Step 4c1, 7.3).
		if (
			runtime &&
			this.assetConversion?.releasedSpend(channelIdHex, spendingTx, false)
		)
			return [];
		if (runtime?.storage.canOpenDualFundedAssets) {
			// Not loadFinalDaemonOpening: a requested exit that cannot be selected
			// would throw here and hold the spend's report and claims (#2363).
			const candidate = runtime.storage.loadFinalOpening(channelIdHex);
			// The asset branch is the opening era's: it follows the current type,
			// on the opening's evidence, while no record exists. A recorded
			// channel of either type takes the plain branch below, as an asset
			// record on a plain opening always has (#2151 Step 5c2a, section 1):
			// the asset splice coordinator holds no entry for a record's funding,
			// so this branch saw no close of an asset record on an asset opening,
			// and after a restart it read an era 0 asset splice's spend of the
			// opening as one. The plain branch reads the era's splice attempts
			// and the record chain's lineage, and drives the depth off by the
			// current kind.
			if (
				candidate &&
				runtime.storage.loadAssetOpeningEvidence(channelIdHex) &&
				!records.length &&
				this.currentAssetType(channelIdHex, true)
			) {
				const spends = spendingTx.ins.map(
					(input) =>
						Buffer.from(input.hash).reverse().toString('hex') +
						':' +
						input.index
				);
				const kind = this.assetSpliceConfirmation?.fundingSpend(
					channelIdHex,
					spendingTx.getId(),
					spends
				);
				if (kind === 'splice') return [];

				const funding = bitcoin.Transaction.fromHex(candidate.fundingTxHex);
				// A commitment on a released conversion candidate closes the
				// channel too, matched by its inputs (#2151 Step 4c2, section 3);
				// no fundingDepth, so the opening's anchor and the host's
				// retractFunding stay as they are. So does one on a reverted
				// candidate, matched through the reverted digests reader (#2151
				// Step 6a, v1.1 item 8); the close outranks the hold.
				const released =
					kind !== 'close' &&
					this.releasedConversion(channelIdHex)?.candidateOutpoint;
				if (
					kind === 'close' ||
					spendingTx.ins.some(
						(input) =>
							input.hash.equals(funding.getHash()) &&
							input.index === candidate.fundingOutputIndex
					) ||
					(!!released && spends.includes(released)) ||
					this.revertedConversions(channelIdHex).some((r): boolean =>
						spends.includes(r.candidate + ':' + r.candidateIndex)
					)
				) {
					this.finalObservedClose.set(channelIdHex, {
						txid: spendingTx.getId(),
						state: runtime.storage.matchFinalSimpleCloseSpend(
							channelIdHex,
							spendingTx.toBuffer(),
							runtime.root
						)
							? ChannelState.CLOSED
							: ChannelState.FORCE_CLOSED,
						spends,
						height: blockHeight,
						outranked: this.fundingsOutranked(channelIdHex, blockHeight)
					});
					this.noteFinalClose(channelIdHex, true);
					this.finalTransport?.assetFundingSpendable(channelIdHex, false);
					// A close of the released candidate's parent 6 deep ends the
					// conversion (#2151 Step 6c2, v1.1 item 2).
					this.parentCloseReported(
						channelIdHex,
						blockHeight,
						spendingTx.getId(),
						spends
					);
				}
				return [];
			}
		}
		if (
			runtime?.storage.canUpdateFinalCommitments &&
			runtime.storage.loadFinalOpeningSession(channelIdHex)
		) {
			const txid = spendingTx.getId();
			const spends = spendingTx.ins.map(
				(input): string =>
					Buffer.from(input.hash).reverse().toString('hex') + ':' + input.index
			);
			const assetCurrent = records.at(-1)?.type === 'asset';
			// A spend by the channel's next funding is not a close either
			// (#2151 Step 5b, section 1): with no spent outpoint named, the
			// spending transaction's inputs name it (v1.2 item 10). An asset
			// record's own pending in-era candidate is its era's next funding
			// (#2151 Step 5c2b1, section 7).
			const splice =
				(assetCurrent && this.assetEraSuccessor(channelIdHex, txid, spends)) ||
				runtime.storage.loadFinalSpliceAttempts(channelIdHex).some((a) => {
					const funding = releasedFinalSpliceFunding(a);
					return (
						funding &&
						bitcoin.Transaction.fromHex(funding.fundingTxHex).getId() === txid
					);
				}) ||
				this.lineageSpends(
					channelIdHex,
					txid,
					spentOutpoint
						? [spentOutpoint]
						: spendingTx.ins.map(
								(input): { txid: string; outputIndex: number } => ({
									txid: Buffer.from(input.hash).reverse().toString('hex'),
									outputIndex: input.index
								})
						  )
				);
			if (!splice) {
				const mutual = runtime.storage.matchFinalSimpleCloseSpend(
					channelIdHex,
					spendingTx.toBuffer(),
					runtime.root
				);
				if (
					!mutual &&
					this.followLaterFunding(channelIdHex, spendingTx, spends)
				)
					return [];
				// A close names its funding by what it spends: a released
				// conversion's branch (#2151 Step 4c2, V2-S1), a plain era's
				// exit (#2350), and an asset current type's candidate, which
				// the asset splice coordinator then stops verifying (#2151
				// Step 5c2b1, v1.1 item 8).
				this.finalObservedClose.set(channelIdHex, {
					txid,
					state: mutual ? ChannelState.CLOSED : ChannelState.FORCE_CLOSED,
					height: blockHeight,
					spends,
					outranked: this.fundingsOutranked(channelIdHex, blockHeight)
				});
				this.noteFinalClose(channelIdHex, true);
				this.finalTransport?.fundingDepth(channelIdHex, false);
				// A close of the released candidate's parent 6 deep ends the
				// conversion (#2151 Step 6c2, v1.1 item 2).
				this.parentCloseReported(channelIdHex, blockHeight, txid, spends);
				// A splice seen before this block can have taken the saved exit,
				// and no later report of it moves the exit back (#2350).
				if (blockHeight > 0) this.reselectPlainExit(channelIdHex);
			} else if (spentOutpoint)
				// The scan found the channel's next funding, no close.
				this.finalCloseAbsent(channelIdHex, {
					...spentOutpoint,
					expectedSpendTxid: txid
				});
			return [];
		}
		let monitor = this.monitors.get(channelIdHex);
		const owner = this.channels.get(channelIdHex);
		// Which funding the spend consumed decides the view the monitor
		// classifies it against (issue #764): the peer's second-level HTLC
		// signatures are per-funding, so a commitment on the splice output is
		// only readable from the spliced view, and a confirmed commitment on
		// the pre-splice output is the chain saying the splice is not in it,
		// whatever sighting the channel still holds. Done before the monitor
		// exists or classifies, so nothing is derived from the wrong view.
		const reconciled =
			owner && spentOutpoint
				? owner.closeViewForSpentOutpoint(spentOutpoint, blockHeight > 0)
				: null;
		if (reconciled?.changed && owner) {
			// The durable record moved (a sighting retracted, or the splice
			// named as what the close spends), and the state machine below
			// may not flip, so the persist cannot ride 'channel:closed'.
			const peerPubkey = this.findPeerForChannel(owner);
			if (peerPubkey) {
				this.persistence.persist({ channel: owner, peerPubkey, channelId });
			}
		}

		if (!monitor) {
			const channel = owner;
			if (!channel) return [];

			// The view the close on the network answers to: the reconciled
			// one, else whatever the durable record says the close spends
			// (a restart restoring a FORCE_CLOSED channel with no monitor
			// yet), else live state.
			const state =
				reconciled?.view ??
				channel.getForceCloseBroadcastView() ??
				channel.getFullState();
			// Prefer explicitly-passed secrets, then the channel's per-channel keys,
			// then node-level base secrets. Per-channel keys are essential here: on a
			// remote force-close our balance sits in the to_remote output, which is
			// locked to this channel's payment basepoint — not the base key.
			const perCh = this.perChannelMonitorKeys(channel);
			monitor = new ChainMonitor(
				state,
				destinationScript,
				feeRatePerVbyte,
				revocationBasepointSecret ||
					perCh?.revocationBasepointSecret ||
					this.config.revocationBasepointSecret ||
					this.config.localFundingPrivkey,
				paymentPrivkey ||
					perCh?.paymentBasepointSecret ||
					this.config.paymentBasepointSecret ||
					this.config.localFundingPrivkey,
				network,
				perCh?.delayedPaymentBasepointSecret ||
					this.config.delayedPaymentBasepointSecret ||
					this.config.localFundingPrivkey,
				perCh?.htlcBasepointSecret || this.config.htlcBasepointSecret
			);
			this.monitors.set(channelIdHex, monitor);
			this.applyFixedOutputFeeRules(channelIdHex, monitor);
			this._seedMonitorPreimages(channelIdHex, monitor);
		} else if (reconciled?.view) {
			monitor.setChannelState(reconciled.view);
		}

		// Captured BEFORE the report so a DEMOTION (a confirmed spend pushed back
		// to the mempool by a reorg, or its clock stopped by a valid competing
		// mempool spend) can be told from an ordinary mempool-first sighting.
		// A revoked commitment of an asset channel: the asset side of that
		// commitment is read back before its outputs are told apart.
		const monitorState =
			typeof monitor.getChannelState === 'function'
				? monitor.getChannelState()
				: undefined;
		if (monitorState?.auxiliaryState) {
			const seen = classifyCommitmentTx(spendingTx, monitorState);
			if (seen.type === CommitmentType.THEIR_REVOKED_COMMITMENT) {
				this.holdRevokedAuxiliaryView(
					channelIdHex,
					monitorState,
					seen.commitmentNumber
				);
			}
		}

		const wasCommitmentConfirmed = monitor.isCommitmentConfirmed();
		if (blockHeight <= 0) this.startMonitorAtTip(monitor);
		const chainActions = monitor.handleFundingSpent(
			spendingTx,
			blockHeight,
			spentOutpoint
		);
		this.processChainActions(channelId, chainActions);

		// Reconcile the channel state machine with the on-chain close so that
		// listChannels() reflects reality after an offline close is detected on
		// restart. The monitor records the classified commitment for us.
		const broadcast = monitor.getFullState().commitmentBroadcast;
		// An asset channel whose funding output is spent in a block: the
		// coins the children of a commitment took are free again, and a
		// commitment that is not the one in the block is given up with them.
		if (
			broadcast &&
			monitorState?.auxiliaryState &&
			monitor.isCommitmentConfirmed()
		) {
			this.settleCommitmentCpfp(channelIdHex, broadcast.txid);
		}
		if (broadcast) {
			const channel = this.channels.get(channelIdHex);
			if (channel) {
				const isCoop =
					broadcast.commitmentType === CommitmentType.COOPERATIVE_CLOSE;
				// An asset channel: every spend of the funding output that is
				// no commitment is taken for the cooperative close, also one
				// this node never signed and holds no close payload for. The
				// channel ends as it does, and the row says which transaction
				// that was, so that the host is told with the close, once, and
				// can still read it after a restart.
				const assetClose = channel.getFullState().auxiliaryState;
				const unrecordedChanged = assetClose
					? channel.markUnrecordedAuxiliaryClose(
							isCoop && !assetClose.closeTransactions?.has(broadcast.txid)
								? broadcast.txid
								: null
					  )
					: false;
				let closedNow = false;
				// An asset channel the host was already told the end of: a
				// force close of this node's own, and then the cooperative
				// transaction it had signed confirms (the last closing_signed
				// was lost), or the other way round.
				const endedBefore =
					assetClose !== undefined &&
					(channel.getState() === ChannelState.CLOSED ||
						channel.getState() === ChannelState.FORCE_CLOSED);
				// A peer commitment seen only in the MEMPOOL must not close the
				// channel yet (issue #559): flipping to FORCE_CLOSED here disarms
				// the scanExpiringHtlcs deadline backstop, so a peer parking a
				// below-floor commitment could wait out cltv_expiry with our own
				// CPFP-able commitment never broadcast as a competing spend, while
				// our preimage claim on their tx (CSV-1) stays unreleasable until
				// THEY choose to confirm. The funding watch re-reports the spend
				// with its current height every block, so the flip and its events
				// simply move to confirmation. OUR commitment is exempt
				// (forceClose() already moved the state), and so is a FUTURE
				// commitment: our state is provably stale there, and the backstop
				// broadcasting it would forfeit the balance to the justice path.
				const mempoolOnlyPeerCommitment =
					broadcast.blockHeight <= 0 &&
					(broadcast.commitmentType ===
						CommitmentType.THEIR_CURRENT_COMMITMENT ||
						broadcast.commitmentType ===
							CommitmentType.THEIR_REVOKED_COMMITMENT);
				if (mempoolOnlyPeerCommitment) {
					// Only when the record describes THIS report: a mempool sighting
					// of a competitor to an already-recorded spend keeps the old
					// record (demotion, issue 352) and must not CPFP the newcomer.
					if (broadcast.txid === spendingTx.getId()) {
						this._maybeCpfpTheirCommitment(
							channelId,
							channel.getFullState(),
							spendingTx,
							feeRatePerVbyte
						);
					}
				} else if (channel.markClosedOnChain(!isCoop)) {
					closedNow = true;
					// A non-coop spend of a channel we did not already force-close
					// is the peer's unilateral close (current, future, or revoked
					// commitment). Our own broadcast emits at forceClose() time.
					if (
						!isCoop &&
						broadcast.commitmentType !== CommitmentType.OUR_COMMITMENT
					) {
						this.emit('channel:force-closing', channelId, 'remote');
					}
					if (endedBefore && !unrecordedChanged) {
						// The move between the two closed states is written, and
						// the end of the channel is not told a second time.
						const peerPubkey = this.findPeerForChannel(channel);
						if (peerPubkey) {
							this.persistence.persist({ channel, peerPubkey, channelId });
						}
					} else {
						this.emit('channel:closed', channelId);
					}
				}
				if (unrecordedChanged && !closedNow) {
					// The mark moved on a channel that was closed already: the
					// write cannot ride 'channel:closed'.
					const peerPubkey = this.findPeerForChannel(channel);
					if (peerPubkey) {
						this.persistence.persist({ channel, peerPubkey, channelId });
					}
				}
				this._maybeRearmDemotedOurCommitment(
					channelId,
					broadcast,
					wasCommitmentConfirmed,
					monitor.isCommitmentConfirmed(),
					feeRatePerVbyte
				);
			}
		}

		this.emit('monitor:updated', channelIdHex, monitor);
		return chainActions;
	}

	/**
	 * OUR commitment was confirmed and this report demoted it back to
	 * unconfirmed. The per-block re-CPFP entry is memory-only, so a restart
	 * during the confirmed window leaves nothing to resume and the demoted
	 * floor-feerate commitment rides unbumped past cltv_expiry (issue #578).
	 * rearmCommitmentCpfp re-broadcasts the commitment and re-attaches a CPFP
	 * child; it no-ops when a parked entry is already resuming, and carries the
	 * guards that keep us off a peer's (possibly revoked) close.
	 *
	 * Keyed on the classification the report LEFT behind, not the one it found:
	 * a re-report that repairs OUR -> THEIR_CURRENT (issue #573) is not a
	 * demotion of our commitment, and re-broadcasting ours over theirs would
	 * forgo a justice claim.
	 */
	private _maybeRearmDemotedOurCommitment(
		channelId: Buffer,
		broadcast: { commitmentType: CommitmentType; txid: string },
		wasConfirmed: boolean,
		isConfirmed: boolean,
		feeRatePerVbyte: number
	): void {
		if (!wasConfirmed || isConfirmed) return;
		if (broadcast.commitmentType !== CommitmentType.OUR_COMMITMENT) return;
		// A still-parked entry makes rearmCommitmentCpfp a no-op, and only the
		// re-CPFP loop's own confirmed pass sets sawConfirmation. The report that
		// confirms and the one that demotes can both land between two passes (the
		// funding watch fetches history off its own schedule), which would leave
		// the demoted package waiting out the re-bump interval and the feerate
		// gate. Mark it here so the next pass skips both.
		const entry = this._pendingCommitmentCpfp.get(channelId.toString('hex'));
		if (entry && entry.action.commitmentTxid === broadcast.txid) {
			entry.sawConfirmation = true;
		}
		// The report that demoted it is the read the re-arm would wait for.
		this._rearmCommitmentCpfpNow(channelId, feeRatePerVbyte);
	}

	/**
	 * The funding watch fetched the funding script's history successfully and
	 * found NO spender: whatever spend this channel's monitor has recorded as
	 * confirmed is no longer in the chain or the mempool (issue 352). Let the
	 * monitor stop its irrevocable-depth clock until positive evidence returns.
	 *
	 * `scan` names the outpoint that evidence is about. The monitor decides
	 * whether its record answers to it, because the record is the durable half
	 * and the watcher's is not (issue #479). Returns whether anything was
	 * actually retracted, so the caller can tell a verdict that landed from one
	 * that was refused.
	 */
	handleFundingSpendAbsent(
		channelId: Buffer,
		scan?: IFundingSpendScan,
		// Live force-close feerate, used only to re-arm OUR commitment's CPFP
		// when the retraction demotes a confirmed close. APPENDED, never
		// inserted, for the same published-API reason as handleFundingSpent.
		feeRatePerVbyte = 10
	): boolean {
		const channelIdHex = channelId.toString('hex');
		// Only a final channel's scan names a splice that it found: an ordinary
		// channel's leg names the one it ignores, there or not.
		if (scan && this.config.finalOpening && !this.channels.has(channelIdHex))
			this.finalCloseAbsent(channelIdHex, scan);
		const monitor = this.monitors.get(channelIdHex);
		if (!monitor) return false;
		const wasCommitmentConfirmed = monitor.isCommitmentConfirmed();
		if (!monitor.handleFundingSpendAbsent(scan)) return false;
		this.emit('monitor:updated', channelIdHex, monitor);
		// A spend absent from a successfully fetched history is gone from the
		// chain AND the mempool, so an unbumped commitment here is the same
		// fund-loss shape the re-report path guards (issue #578).
		const broadcast = monitor.getFullState().commitmentBroadcast;
		if (broadcast) {
			this._maybeRearmDemotedOurCommitment(
				channelId,
				broadcast,
				wasCommitmentConfirmed,
				monitor.isCommitmentConfirmed(),
				feeRatePerVbyte
			);
		}
		return true;
	}

	/**
	 * A scan of a final channel's funding output found no close: no spend, or
	 * the splice `expectedSpendTxid`. A reorganisation took a close seen there
	 * before off the chain, so it has no say in the exit any more, and the exit
	 * is chosen again: the funding that is back on the chain can have reported
	 * before this scan did (#2350). The same whenever a splice was found: an
	 * adopted one in the mempool does not name itself, nor does one whose coin a
	 * commitment in the mempool spends.
	 */
	private finalCloseAbsent(id: string, scan: IFundingSpendScan): void {
		this.finalCloses.forget(id, scan.txid + ':' + scan.outputIndex);
		const close = this.finalObservedClose.get(id);
		const left =
			!!close &&
			!close.absent &&
			!!close.spends?.includes(scan.txid + ':' + scan.outputIndex);
		if (left) close.absent = true;
		if (left || scan.expectedSpendTxid)
			this.reselectPlainExit(id, undefined, scan);
	}

	/**
	 * The exit chosen again, for a close that names its funding by a block or
	 * no longer names one, or for the splice that `scan` found (#2350).
	 * `unspent` is the funding the report found unspent, if any.
	 */
	private reselectPlainExit(
		id: string,
		unspent?: string,
		scan?: IFundingSpendScan
	): void {
		const storage = this.config.finalOpening?.storage;
		// A conversion's exits stay where a confirmed close left them, as in
		// `observeFinalFunding`.
		if (
			storage?.canUpdateFinalCommitments &&
			storage.loadFinalChannelKind(id) === 'plain' &&
			!this.releasedConversion(id) &&
			!this.offeredRevertedCandidate(id) &&
			!this.offeredStuckParent(id)
		)
			this.switchFinalExitContained(
				id,
				storage,
				unspent,
				'Exit switch failed: ',
				scan
			);
	}

	/**
	 * Set by a chain watcher: reads the spends of these outputs, and of these
	 * channels' funding outputs, from its backend and reports them, and
	 * resolves once that is done (it never rejects). With one set, the spends
	 * a block raises, and a commitment CPFP the block bids again or a restart
	 * re-arms (rearmCommitmentCpfp), go out only after it, and only for what
	 * is still unconfirmed: the block that confirms a spend is the block its
	 * raise would be refused at, or its child paid for nothing at. With none,
	 * as before.
	 */
	setSpendCheck(check: SpendCheck | undefined): void {
		this._spendCheck = check;
		for (const monitor of this.monitors.values()) {
			monitor.deferRaises?.(check !== undefined);
		}
	}

	private _spendCheck: SpendCheck | undefined;

	/**
	 * Counts the blocks handleNewBlock has taken, so that the raises of a
	 * block whose spend check ends after the next header do nothing: that
	 * header's own pass reads and raises everything due then.
	 */
	private _blockPass = 0;

	/**
	 * Per channel, the block raises waiting for their spend check. An asset
	 * channel's among them make fixedOutputFeesWaiting true, as a raise made
	 * in the block did.
	 */
	private readonly _raisesPending = new Map<string, number>();

	/**
	 * Forward new block to all active chain monitors. `linked` says that the
	 * block is known to build on the last one.
	 */
	handleNewBlock(blockHeight: number, linked = false): ChainAction[] {
		this._currentBlockHeight = blockHeight;
		if (this.config.finalOpening) this.finalCloses.atTip(blockHeight);
		if (!linked) {
			this.assetSpliceConfirmation?.tipUnlinked();
			this.conversionLock?.tipUnlinked();
		}
		// First, before anything this block starts, so no check started in
		// this block sees its own block's increment (#2151 Step 6c2, v1.3
		// item 1).
		this._tipSeq++;
		// Before the feature's block hooks, as on master: a hook that throws
		// leaves no earlier block's pending raise to act at this tip unread.
		this._blockPass++;
		// Before the conversion's own block work, which an ended one is past.
		for (const id of this.parentCloseFailed) {
			const candidate = this.releasedConversion(id)?.candidate;
			if (candidate) this.endOnParentClose(id, candidate);
		}
		// A conversion's conflict asks again, and a refuted claim may be
		// fetched again (#2151 Step 6b, section 6).
		this.conversionConflict?.block(blockHeight);
		// A recorded conversion cancel goes again, and an unanswered giver
		// looks its candidate up (#2151 Step 6c1, sections 5 and 7).
		this.assetConversion?.block();
		// An unacknowledged or kept update layout goes again, and a dropped
		// intent's replacement is tried again (#2187 Step 3a, 4.8).
		this.assetUpdates?.block();
		// A drained or refused close takes its next step (#2226).
		this.assetClose?.block();
		// A splice whose inputs the server had no answer for asks again.
		this.finalTransport?.block();
		this.assetSplice?.block();
		// A restored channel whose funding no other trigger reported
		// (#2187 Step 7, 7c, 1.4 (c)).
		for (const id of [...this.assetPaymentsAwaitingFunding])
			this.assetPaymentsFundingVerified(id, true);
		this._applyChannelIndexTipFloor(blockHeight);
		// Update block height on all channels for CLTV validation
		for (const channel of this.channels.values()) {
			channel.setBlockHeight(blockHeight);
		}
		this._releaseAnnouncementsAtDepth();

		// Invariant keeper for settles deferred during quiescence (issue 430):
		// terminal quiescence exits and reestablish gaps have no event to drain
		// on, so retry every parked channel each block.
		for (const channelIdHex of [...this.pendingQuiescentSettles.keys()]) {
			this._drainDeferredSettles(channelIdHex);
		}

		// Asset channels: what the host's callback has not taken is offered
		// again, whatever the state of the channel's monitor.
		this._redeliverAuxiliaryResolutions();
		// Issue #2098, step 5: and so are the ends of forward legs.
		this._redeliverForwardLegEnds();

		const allActions: ChainAction[] = [];

		for (const [channelIdHex, monitor] of this.monitors) {
			// Before the skip: a fee action can outlive everything else of
			// its channel, when its retirement failed or the node was not
			// running when its output was settled for good.
			this.reconcileFixedOutputFees(channelIdHex);
			if (monitor.isFullyResolved()) {
				// Asset channels: an ending whose row could not be written
				// when its output was settled for good is recorded here.
				this.recordAuxiliaryChainEndings(channelIdHex);
				this.recordForwardLegChainEnds(channelIdHex);
				continue;
			}

			const actions = monitor.handleNewBlock(blockHeight);
			// Persist the block transition before routing terminal or broadcast
			// actions. A channel:resolved listener can close the channel immediately,
			// so the monitor must already be marked dirty at that boundary.
			this.emit('monitor:updated', channelIdHex, monitor);
			if (this.auxiliarySpendsHeld.size > 0) {
				this.releaseHeldAuxiliarySpends(channelIdHex);
			}
			this.recordAuxiliaryChainEndings(channelIdHex);
			this.recordForwardLegChainEnds(channelIdHex);

			if (actions.length > 0) {
				const channelId = Buffer.from(channelIdHex, 'hex');
				this.processChainActions(channelId, actions);
				allActions.push(...actions);
				// REBUILD_SWEEP is applied while actions are processed and can replace
				// tracked sweep metadata. Persist that post-action state as well.
				this.emit('monitor:updated', channelIdHex, monitor);
			}
			this.raiseAfterSpendCheck(channelIdHex, monitor);
		}

		// Once the monitors have taken the block: the fee pool's free coins go
		// back to the wallet when no asset channel can need them any more.
		this.releaseFreeFixedOutputFeeCoins();

		// Asset markers follow the current type; read after the per-channel work.
		this.rereadAssetMarkers();
		return allActions;
	}

	/**
	 * The raises of a block, once the spends of the outputs they bid for
	 * have been read (setSpendCheck): an output whose spend that read
	 * recorded is not bid again, and the rest are raised at the tip then.
	 * Contained: nothing here reaches the block's caller.
	 */
	private raiseAfterSpendCheck(
		channelIdHex: string,
		monitor: ChainMonitor
	): void {
		if (
			!this._spendCheck ||
			typeof monitor.stuckSpendsDue !== 'function' ||
			typeof monitor.raiseStuckSpends !== 'function'
		) {
			return;
		}
		const channelId = Buffer.from(channelIdHex, 'hex');
		const raise = (): void => {
			const raises = monitor.raiseStuckSpends(this._currentBlockHeight);
			if (raises.length === 0) return;
			// Persist the raise's marks before routing it, then what routing
			// changed, as handleNewBlock does.
			this.emit('monitor:updated', channelIdHex, monitor);
			this.processChainActions(channelId, raises);
			this.emit('monitor:updated', channelIdHex, monitor);
		};
		let outputs: Array<{ txid: string; outputIndex: number }>;
		try {
			outputs = monitor.stuckSpendsDue();
		} catch (err) {
			// What is due could not be listed: raise as before the check.
			this.reportSpendCheckFailure(channelId, err);
			try {
				raise();
			} catch (raiseErr) {
				this.reportSpendCheckFailure(channelId, raiseErr);
			}
			return;
		}
		if (outputs.length === 0) return;
		const pass = this._blockPass;
		this._raisesPending.set(
			channelIdHex,
			(this._raisesPending.get(channelIdHex) ?? 0) + 1
		);
		this.afterSpendCheck(
			channelId,
			{ outputs, channels: [] },
			(): void => {
				if (
					this._blockPass !== pass ||
					this.monitors.get(channelIdHex) !== monitor
				) {
					return;
				}
				raise();
			},
			(): void => {
				const left = (this._raisesPending.get(channelIdHex) ?? 1) - 1;
				if (left > 0) this._raisesPending.set(channelIdHex, left);
				else this._raisesPending.delete(channelIdHex);
			}
		);
	}

	/**
	 * `act` once the spend check of `what` has settled, or once it has run
	 * SPEND_CHECK_WAIT_MS without settling: a read that never answers must
	 * not hold a raise back for good. Nothing is done when the check that
	 * was asked is no longer this manager's (the watcher stopped). Contained:
	 * a throw of the check, of `act`, of an 'error' listener or of `settled`
	 * never reaches the caller, and `settled` always runs.
	 */
	private afterSpendCheck(
		channelId: Buffer,
		what: Parameters<SpendCheck>[0],
		act: () => void,
		settled: () => void = (): void => undefined
	): void {
		const check = this._spendCheck;
		let read: Promise<void> = Promise.resolve();
		try {
			if (check) read = Promise.resolve(check(what));
		} catch {
			// The check could not start: act as before it.
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		const waited = new Promise<void>((resolve): void => {
			timer = setTimeout(resolve, SPEND_CHECK_WAIT_MS);
			timer.unref?.();
		});
		void Promise.race([read.catch((): undefined => undefined), waited])
			.then((): void => {
				clearTimeout(timer);
				if (this._spendCheck !== check) return;
				act();
			})
			.catch((err: unknown): void => {
				this.reportSpendCheckFailure(channelId, err);
			})
			.finally((): void => {
				try {
					settled();
				} catch {
					// Nothing more to undo.
				}
			});
	}

	/** A contained failure of a spend check's follow-up, told as an error. */
	private reportSpendCheckFailure(channelId: Buffer, err: unknown): void {
		try {
			this.emit(
				'error',
				channelId,
				`spend check follow-up failed: ${
					err instanceof Error ? err.message : String(err)
				}`
			);
		} catch {
			// A listener that throws: nothing more to tell.
		}
	}

	/**
	 * Handle when a tracked output is spent on-chain.
	 */
	handleOutputSpent(
		txid: string,
		outputIndex: number,
		spendingTx: import('bitcoinjs-lib').Transaction,
		blockHeight: number
	): ChainAction[] {
		// Find which monitor tracks this output
		for (const [channelIdHex, monitor] of this.monitors) {
			const tracked = monitor.getTrackedOutputs();
			const hasOutput = tracked.some(
				(o) => o.txid === txid && o.outputIndex === outputIndex
			);

			if (hasOutput) {
				const actions = monitor.handleOutputSpent(
					txid,
					outputIndex,
					spendingTx,
					blockHeight
				);
				const channelId = Buffer.from(channelIdHex, 'hex');
				this.emit('monitor:updated', channelIdHex, monitor);
				this.processChainActions(channelId, actions);
				if (actions.length > 0) {
					this.emit('monitor:updated', channelIdHex, monitor);
				}
				this._emitReceivedHtlcClaims(channelId, monitor, spendingTx);
				return actions;
			}
		}

		return [];
	}

	/**
	 * The server keeps refusing the penalty `raw` for several outputs of an old
	 * state: each is claimed by a transaction of its own
	 * (ChainMonitor.splitPenalty). True where that is so, and `raw` is given up.
	 */
	splitPenalty(raw: Buffer): boolean {
		for (const [channelIdHex, monitor] of this.monitors) {
			const actions = monitor.splitPenalty(raw);
			if (!actions) continue;
			// On record before one of them is sent, then with what sending changed.
			this.emit('monitor:updated', channelIdHex, monitor);
			this.processChainActions(Buffer.from(channelIdHex, 'hex'), actions);
			this.emit('monitor:updated', channelIdHex, monitor);
			return true;
		}
		return false;
	}

	/**
	 * 'htlc:claimed-onchain' for each received HTLC output `spendingTx` spends
	 * with the preimage in its witness, other than the peer's HTLC-timeout,
	 * which can carry it too: what is left is our claim, confirmed. A
	 * preimage we already knew teaches the monitor nothing, so no
	 * preimage:learned marks it. Runs on every report, including the
	 * re-report each restart makes of a recorded spend, so a listener must
	 * be idempotent and gets a second chance after a crash.
	 */
	private _emitReceivedHtlcClaims(
		channelId: Buffer,
		monitor: ChainMonitor,
		spendingTx: import('bitcoinjs-lib').Transaction
	): void {
		const tracked = monitor.getTrackedOutputs();
		for (const input of spendingTx.ins) {
			const txid = Buffer.from(input.hash).reverse().toString('hex');
			const output = tracked.find(
				(o) =>
					o.txid === txid &&
					o.outputIndex === input.index &&
					o.outputType === OutputType.RECEIVED_HTLC
			);
			const paymentHash = output?.paymentHash;
			if (!paymentHash) continue;
			const preimage = (input.witness ?? []).find(
				(el) => el.length === 32 && sha256(el).equals(paymentHash)
			);
			if (!preimage || monitor.isPeerHtlcTimeout(output!, input, spendingTx))
				continue;
			this.emit(
				'htlc:claimed-onchain',
				channelId,
				paymentHash,
				Buffer.from(preimage),
				spendingTx.getId()
			);
		}
	}

	/**
	 * Reorg recovery: a previously-observed spend of a tracked output has been evicted
	 * from the active chain. Route it to the owning monitor so it can re-arm and
	 * re-broadcast our sweep (penalty / HTLC-success / to_local) before the
	 * counterparty's competing timelock matures.
	 */
	handleOutputUnspent(txid: string, outputIndex: number): ChainAction[] {
		for (const [channelIdHex, monitor] of this.monitors) {
			const tracked = monitor.getTrackedOutputs();
			if (
				tracked.some((o) => o.txid === txid && o.outputIndex === outputIndex)
			) {
				const actions = monitor.handleSpendUnconfirmed(txid, outputIndex);
				this.emit('monitor:updated', channelIdHex, monitor);
				if (actions.length > 0) {
					this.processChainActions(Buffer.from(channelIdHex, 'hex'), actions);
					this.emit('monitor:updated', channelIdHex, monitor);
				}
				return actions;
			}
		}
		return [];
	}

	/**
	 * Restore a chain monitor from persisted state.
	 */
	restoreMonitor(channelId: string, monitor: ChainMonitor): void {
		this.monitors.set(channelId, monitor);
		this.applyFixedOutputFeeRules(channelId, monitor);
		if (typeof monitor.getChannelState === 'function') {
			const monitorState = monitor.getChannelState();
			const broadcast = monitor.getFullState().commitmentBroadcast;
			if (
				monitorState?.auxiliaryState &&
				broadcast?.commitmentType === CommitmentType.THEIR_REVOKED_COMMITMENT
			) {
				this.holdRevokedAuxiliaryView(
					channelId,
					monitorState,
					broadcast.commitmentNumber
				);
			}
		}
		// Before the harvest, so the only preimages dropped are ones the node
		// read back from its own store, never one durable only in this monitor.
		const trimmed =
			typeof monitor.dropUnusedPreimages === 'function' &&
			monitor.dropUnusedPreimages(this._knownPreimages) > 0;
		this._harvestMonitorPreimages(monitor);
		this._seedMonitorPreimages(channelId, monitor, trimmed);
	}

	/**
	 * Recover a preimage that is durable only in a restored monitor's state
	 * (issue 557). handleOutputSpent persists the monitor, whose spend scan
	 * already stored the learned preimage in knownPreimages, and routes the
	 * PREIMAGE_LEARNED action into a separate later commit; a crash between
	 * the two strands the preimage here. The next boot's re-reported spend is
	 * dropped as already recorded and the fresh scan is suppressed by the
	 * knownPreimages dedup, so without this harvest the inbound HTLC of the
	 * forward is never fulfilled and the forwarded amount is lost. The node
	 * re-records every stored preimage into _knownPreimages before monitors
	 * are restored, so an entry missing from it is exactly a stranded one:
	 * re-emitting preimage:learned re-runs the full consumption path (durable
	 * node-store save, monitor seeding, upstream settle now or at the
	 * reestablish tail). The typeof guard tolerates stub monitors.
	 */
	private _harvestMonitorPreimages(monitor: ChainMonitor): void {
		if (typeof monitor.getKnownPreimages !== 'function') return;
		for (const [hashHex, preimage] of monitor.getKnownPreimages()) {
			if (this._knownPreimages.has(hashHex)) continue;
			this._knownPreimages.set(hashHex, preimage);
			this.emit('preimage:learned', Buffer.from(hashHex, 'hex'), preimage);
		}
	}

	/**
	 * Get the chain monitor for a specific channel.
	 */
	/**
	 * Record a learned payment preimage and deliver it to the chain monitors
	 * whose channel carries an HTLC of that hash, so a received HTLC can be
	 * claimed on-chain after a force-close. Without this wiring node-held
	 * preimages never reach the monitors (ChainMonitor.addPreimage had no
	 * production caller), so an inbound HTLC that must be settled on-chain
	 * — a hold-invoice, or a crash between learning the preimage and fulfilling —
	 * would fall to the counterparty's timeout path: direct loss of the HTLC value.
	 * Preimages are retained so monitors created later (on force-close) are seeded.
	 */
	recordPreimage(paymentHash: Buffer, preimage: Buffer): void {
		this._knownPreimages.set(paymentHash.toString('hex'), preimage);
		for (const [channelIdHex, monitor] of this.monitors) {
			// A monitor that does not want it stores and builds nothing, so it
			// is not saved either. A stub that cannot answer is fed as before.
			if (
				typeof monitor.wantsPreimage === 'function' &&
				!monitor.wantsPreimage(paymentHash)
			) {
				continue;
			}
			const actions = monitor.addPreimage(paymentHash, preimage);
			// Request persistence of the preimage and any newly built sweep before
			// exposing a broadcast side effect. This also covers an uneconomic claim
			// that emits no transaction but must be retried after a fee change.
			this.emit('monitor:updated', channelIdHex, monitor);
			if (actions.length > 0) {
				this.processChainActions(Buffer.from(channelIdHex, 'hex'), actions);
				this.emit('monitor:updated', channelIdHex, monitor);
			}
		}
	}

	/**
	 * Forget a recorded preimage that was never used: that of a hold invoice
	 * whose settle was given up before any HTLC took it. `held` names the
	 * HTLCs the settle was for. Refused, with nothing forgotten, while a
	 * chain monitor wants or holds a preimage for the hash (a claim on chain
	 * may carry it), or while another received HTLC of the hash is in a
	 * channel (its claim may still need it).
	 */
	forgetPreimage(
		paymentHash: Buffer,
		held: ReadonlyArray<{ channelId: Buffer; htlcId: bigint }>
	): boolean {
		if (!this.canForgetPreimage(paymentHash, held)) return false;
		this._knownPreimages.delete(paymentHash.toString('hex'));
		return true;
	}

	/**
	 * Whether forgetPreimage would forget the preimage of `paymentHash` for
	 * the HTLCs `held` names, changing nothing: no chain monitor wants or
	 * holds a preimage for the hash, and no other received HTLC of the hash
	 * is in a channel.
	 */
	canForgetPreimage(
		paymentHash: Buffer,
		held: ReadonlyArray<{ channelId: Buffer; htlcId: bigint }>
	): boolean {
		const hashHex = paymentHash.toString('hex');
		for (const monitor of this.monitors.values()) {
			if (
				typeof monitor.wantsPreimage !== 'function' ||
				monitor.wantsPreimage(paymentHash) ||
				(typeof monitor.getKnownPreimages === 'function' &&
					monitor.getKnownPreimages().has(hashHex))
			) {
				return false;
			}
		}
		for (const [idHex, channel] of this.channels) {
			for (const [key, htlc] of channel.getFullState().htlcs) {
				if (
					!key.startsWith('received-') ||
					!htlc.paymentHash?.equals(paymentHash)
				) {
					continue;
				}
				const settleWasForIt = held.some(
					(h) =>
						h.channelId.toString('hex') === idHex &&
						`received-${h.htlcId}` === key
				);
				if (!settleWasForIt) return false;
			}
		}
		return true;
	}

	/**
	 * Seed a freshly created/restored monitor with the known preimages it
	 * wants (ChainMonitor.wantsPreimage).
	 *
	 * Skip redundant saves only for fully resolved monitors that already
	 * hold every preimage they want. Active monitors can build held claims
	 * without returning an action, so they must still be saved. A monitor
	 * that cannot report its preimages or resolution state is saved as before.
	 * `changed` says the caller already changed the monitor, so it is saved.
	 */
	private _seedMonitorPreimages(
		channelIdHex: string,
		monitor: ChainMonitor,

		changed = false
	): void {
		if (this._knownPreimages.size === 0) return;

		const channelId = Buffer.from(channelIdHex, 'hex');
		const pendingActions: ChainAction[] = [];
		const fullyResolved =
			typeof monitor.isFullyResolved === 'function' &&
			monitor.isFullyResolved();
		const held =
			typeof monitor.getKnownPreimages === 'function'
				? monitor.getKnownPreimages()
				: null;
		let learned = false;
		for (const [hashHex, preimage] of this._preimagesWantedBy(monitor)) {
			// Read before addPreimage, which writes the same map.
			if (!held?.get(hashHex)?.equals(preimage)) learned = true;
			const actions = monitor.addPreimage(
				Buffer.from(hashHex, 'hex'),
				preimage
			);
			pendingActions.push(...actions);
		}
		if (fullyResolved && !learned && !changed && pendingActions.length === 0) {
			return;
		}

		// Request a save of every seeded preimage and built claim before routing.
		this.emit('monitor:updated', channelIdHex, monitor);
		if (pendingActions.length > 0) {
			this.processChainActions(channelId, pendingActions);
			this.emit('monitor:updated', channelIdHex, monitor);
		}
	}

	/**
	 * The known preimages a monitor wants, looked up by its own payment hashes
	 * rather than by offering it every preimage the node has learned. A
	 * monitor that cannot list them is offered all of them, as before.
	 */
	private _preimagesWantedBy(
		monitor: ChainMonitor
	): Iterable<[string, Buffer]> {
		if (typeof monitor.getWantedPaymentHashes !== 'function') {
			return this._knownPreimages;
		}
		const wanted: [string, Buffer][] = [];
		for (const hashHex of monitor.getWantedPaymentHashes()) {
			const preimage = this._knownPreimages.get(hashHex);
			if (preimage) wanted.push([hashHex, preimage]);
		}
		return wanted;
	}

	getMonitor(channelId: Buffer): ChainMonitor | undefined {
		return this.monitors.get(channelId.toString('hex'));
	}

	/**
	 * Get all chain monitors, keyed by channel id hex.
	 */
	getMonitors(): Map<string, ChainMonitor> {
		return this.monitors;
	}

	/**
	 * Feed a fresh fee estimate to chain monitors and act on what it unblocks.
	 *
	 * updateFeeRate is not purely a setter: a breach claim declined as uneconomic
	 * at a spiked feerate becomes affordable when the spike passes, and it is
	 * retried right here rather than waiting for the next block. Looping monitors
	 * without routing the returned actions would build those sweeps and never
	 * broadcast them.
	 *
	 * @param feeRatePerKw Fee rate in sat/kw.
	 * @param channelIds Channel id hexes to update; every monitor when omitted.
	 */
	updateMonitorFeeRates(feeRatePerKw: number, channelIds?: string[]): void {
		const targets = channelIds ?? [...this.monitors.keys()];
		for (const channelIdHex of targets) {
			const monitor = this.monitors.get(channelIdHex);
			// Restored/injected monitors are not guaranteed to implement it.
			if (!monitor || typeof monitor.updateFeeRate !== 'function') continue;
			const sweepHexBefore = new Map(
				monitor
					.getTrackedOutputs()
					.map(
						(output) =>
							[
								`${output.txid}:${output.outputIndex}`,
								output.sweepTxHex
							] as const
					)
			);
			const actions = monitor.updateFeeRate(feeRatePerKw) ?? [];
			// A CSV-held sweep stores its template and maturity without emitting an
			// action until it matures. Persist that actionless mutation too.
			const storedSweep = monitor
				.getTrackedOutputs()
				.some(
					(output) =>
						sweepHexBefore.get(`${output.txid}:${output.outputIndex}`) !==
						output.sweepTxHex
				);
			if (actions.length === 0 && !storedSweep) continue;
			// Request a save of newly built sweeps and decline metadata before any
			// broadcast or operator event is routed.
			this.emit('monitor:updated', channelIdHex, monitor);
			if (actions.length > 0) {
				this.processChainActions(Buffer.from(channelIdHex, 'hex'), actions);
				this.emit('monitor:updated', channelIdHex, monitor);
			}
		}
	}

	/**
	 * Mark a closing channel as fully resolved on-chain (all tracked outputs of
	 * the close irrevocably swept/claimed) by transitioning it to CLOSED.
	 *
	 * @returns true if the channel transitioned, false if it was missing or not
	 *   in a closing state (idempotent).
	 */
	markChannelResolved(channelId: Buffer): boolean {
		const channel = this.channels.get(channelId.toString('hex'));
		if (!channel) return false;
		return channel.markResolved();
	}

	/**
	 * Channel-scoped messages that lead with a 32-byte channel_id and are only
	 * ever valid from the peer that owns that lifecycle. Dispatching one from
	 * any other peer must be refused BEFORE it reaches the channel state machine:
	 * several of these can drive the machine to emit a BOLT 1 error (a bad
	 * commitment signature, a reestablish with next_commitment_number 0), which
	 * now force-closes the channel. Resolving the channel globally by id would
	 * let peer X close peer Y's channel with a single forged message.
	 *
	 * The resolver covers permanent channels, direct temporary ids and derived
	 * v2 ids that still live in tempChannels. This protects both interactive v2
	 * opens and the same message family when it is reused for a live splice.
	 *
	 * ERROR/WARNING are excluded, since handleErrorMsg has its own BOLT 1
	 * ownership and all-channels handling. OPEN_CHANNEL and OPEN_CHANNEL2 create
	 * new lifecycles, while ACCEPT_CHANNEL2 has its own exact owner check.
	 */
	private static readonly OWNED_CHANNEL_MESSAGES: ReadonlySet<number> =
		new Set<number>([
			MessageType.ACCEPT_CHANNEL,
			MessageType.FUNDING_CREATED,
			MessageType.FUNDING_SIGNED,
			MessageType.CHANNEL_READY,
			MessageType.UPDATE_ADD_HTLC,
			MessageType.UPDATE_FULFILL_HTLC,
			MessageType.UPDATE_FAIL_HTLC,
			MessageType.UPDATE_FAIL_MALFORMED_HTLC,
			MessageType.COMMITMENT_SIGNED,
			MessageType.REVOKE_AND_ACK,
			MessageType.UPDATE_FEE,
			MessageType.UPDATE_BLOCKHEIGHT,
			MessageType.SHUTDOWN,
			MessageType.CLOSING_SIGNED,
			MessageType.CLOSING_COMPLETE,
			MessageType.CLOSING_SIG,
			MessageType.CHANNEL_REESTABLISH,
			MessageType.STFU,
			MessageType.SPLICE,
			MessageType.SPLICE_ACK,
			MessageType.SPLICE_LOCKED,
			MessageType.START_BATCH,
			MessageType.ANNOUNCEMENT_SIGNATURES,
			// Interactive-tx is shared by temporary v2 opens and permanent
			// splices. The resolver below guards every supported id shape.
			MessageType.TX_ADD_INPUT,
			MessageType.TX_ADD_OUTPUT,
			MessageType.TX_REMOVE_INPUT,
			MessageType.TX_REMOVE_OUTPUT,
			MessageType.TX_COMPLETE,
			MessageType.TX_SIGNATURES,
			MessageType.TX_INIT_RBF,
			MessageType.TX_ACK_RBF,
			MessageType.TX_ABORT,
			// FFOR Variant D: every message begins [32: channel_id][32: epoch_id].
			MessageType.FF_INIT,
			MessageType.FF_ACCEPT,
			MessageType.FF_INVOICES,
			MessageType.FF_ERROR,
			MessageType.FF_ACTIVATE,
			MessageType.FF_ACTIVATE_ACK,
			MessageType.FF_ABORT,
			MessageType.FF_CLOSE,
			MessageType.FF_CLOSE_ACK,
			MessageType.FF_SYNC,
			MessageType.FF_SYNC_REPLY
		]);

	/**
	 * Refuse a channel message that names a channel the sending peer does not
	 * own. Resolve the same permanent, derived and temporary id shapes used by
	 * the handlers so an interactive open is protected before promotion too.
	 * Unknown ids fall through to the handler. Returns true when the message
	 * should be dropped.
	 */
	private isForeignChannelMessage(
		peerPubkey: string,
		type: number,
		payload: Buffer
	): boolean {
		if (!ChannelManager.OWNED_CHANNEL_MESSAGES.has(type)) return false;
		if (payload.length < 32) return false;
		const channelId = payload.subarray(0, 32);
		const channel =
			this.findChannelByChannelId(channelId) ||
			this.findChannelByChannelIdInTemp(channelId) ||
			this.findTempChannel(channelId);
		if (!channel) return false;
		const owner = this.findPeerForChannel(channel);
		return owner !== undefined && owner !== peerPubkey;
	}

	/**
	 * Central message dispatch handler.
	 */
	handleMessage(peerPubkey: string, type: number, payload: Buffer): void {
		try {
			// A peer update in a conversion's quiet window aborts it, then goes
			// on; a released conversion's peer is refused or dropped (#2151 Step
			// 4c1, 10.2).
			if (this.assetConversion?.observe(peerPubkey, type, payload)) return;
			// A released candidate's lock from its peer (#2151 Step 5a, 2.5),
			// a late copy of it once the adopted record is the funding, and a
			// late one naming a reverted candidate (#2151 Step 6a, v1.1 item 5).
			if (
				type === MessageType.SPLICE_LOCKED &&
				(this.conversionLock?.receive(peerPubkey, payload) ||
					this.adoptedConversionLock(peerPubkey, payload) ||
					this.revertedConversionLock(peerPubkey, payload))
			)
				return;
			if (
				this.assetUpdates?.collect(peerPubkey, type, payload) ||
				this.finalTransport?.collectCommitmentBatch(peerPubkey, type, payload)
			)
				return;
			if (this.isForeignChannelMessage(peerPubkey, type, payload)) {
				// A peer quoting another peer's channel_id: drop it silently. BOLT 1
				// only requires an error reply for our own closed/unknown channels,
				// and replying here would leak that the channel exists and hand the
				// sender a second way to provoke traffic about it.
				this.emit(
					'error',
					payload.subarray(0, 32),
					`Ignoring ${type} for a channel owned by another peer`
				);
				return;
			}
			if (this.assetConversion?.handle(peerPubkey, type, payload)) return;
			if (this.assetOpening?.handle(peerPubkey, type, payload)) return;
			if (
				this.assetSplice &&
				payload.length >= 32 &&
				type === MessageType.SPLICE_LOCKED &&
				this.hasAssetSpliceWatch(
					payload.subarray(0, 32).toString('hex'),
					Buffer.from(payload.subarray(32, 64)).reverse().toString('hex')
				)
			) {
				void this.receiveAssetSpliceLocked(peerPubkey, payload).catch((err) =>
					this.emitContained('error', payload.subarray(0, 32), err.message)
				);
				return;
			}
			if (
				this.assetUpdates?.handle(peerPubkey, type, payload) ||
				this.assetSplice?.handle(peerPubkey, type, payload)
			)
				return;
			if (
				this.assetClose &&
				type === MessageType.SHUTDOWN &&
				payload.length >= 32 &&
				this.assetClose.shutdown(
					peerPubkey,
					payload.subarray(0, 32).toString('hex'),
					payload
				)
			)
				return;
			if (
				this.finalTransport &&
				payload.length >= 32 &&
				(ChannelManager.OWNED_CHANNEL_MESSAGES.has(type) ||
					type === MessageType.ERROR ||
					type === MessageType.WARNING)
			) {
				const wireId = payload.subarray(0, 32);
				const id = wireId.toString('hex');
				const channel =
					this.findChannelByChannelIdInTemp(wireId) ||
					this.findTempChannel(wireId);
				const finalId =
					channel && isFinalNegotiation(channel)
						? channel.getChannelId()?.toString('hex')
						: undefined;
				const session =
					this.config.finalOpening!.storage.loadFinalOpeningSession(
						finalId ?? id
					);
				if (session) {
					if (session.peer !== peerPubkey || (finalId && finalId !== id))
						return;
					if (
						type === MessageType.ERROR &&
						this.finalTransport.reestablishing(id)
					) {
						const storage = this.config.finalOpening!.storage;
						const candidate = storage.loadFinalOpening(id);
						if (
							candidate &&
							!storage.loadFinalLocalTxSignatures(id) &&
							candidate.inputs.some((input) => input.isLocal)
						) {
							let reason: string | undefined;
							try {
								const err = decodeErrorMessage(payload);
								if (err.channelId.equals(wireId)) {
									reason =
										err.data.toString('utf8').replace(/\0/g, '').trim() ||
										'Peer rejected final opening';
								}
							} catch {
								// Malformed ERROR payload does not abandon.
							}
							if (
								reason !== undefined &&
								this.finalTransport.abandon(id, reason, false)
							)
								return;
						}
					}
					if (
						this.finalSplice?.handles(id, type, payload) ||
						type === MessageType.TX_INIT_RBF ||
						type === MessageType.TX_ACK_RBF ||
						type === MessageType.TX_ABORT ||
						type === MessageType.TX_COMPLETE ||
						type === MessageType.COMMITMENT_SIGNED ||
						type === MessageType.TX_SIGNATURES ||
						type === MessageType.CHANNEL_READY ||
						type === MessageType.CHANNEL_REESTABLISH ||
						(this.config.finalOpening!.storage.canUpdateFinalCommitments &&
							!this.currentAssetType(id, !!session.assetEvidence) &&
							(isFinalCommitmentUpdate(type) ||
								type === MessageType.REVOKE_AND_ACK ||
								type === MessageType.SHUTDOWN ||
								type === MessageType.CLOSING_COMPLETE ||
								type === MessageType.CLOSING_SIG))
					)
						this.finalTransport.queue(peerPubkey, id, {
							type,
							payload: Buffer.from(payload)
						});
					else this.emitContained('error', wireId, OUTSIDE_STORED_OPENING);
					return;
				}
				if (
					channel &&
					isFinalNegotiation(channel) &&
					type !== MessageType.TX_ADD_INPUT &&
					type !== MessageType.TX_ADD_OUTPUT &&
					type !== MessageType.TX_REMOVE_INPUT &&
					type !== MessageType.TX_REMOVE_OUTPUT &&
					type !== MessageType.TX_COMPLETE &&
					type !== MessageType.TX_ABORT &&
					type !== MessageType.ERROR &&
					type !== MessageType.WARNING
				) {
					this.emitContained(
						'error',
						wireId,
						'Unexpected message before final opening agreement'
					);
					return;
				}
			}
			switch (type) {
				case MessageType.OPEN_CHANNEL:
					this.handleOpenChannel(peerPubkey, payload);
					break;
				case MessageType.ACCEPT_CHANNEL:
					this.handleAcceptChannel(peerPubkey, payload);
					break;
				case MessageType.FUNDING_CREATED:
					if (this.config.auxiliaryChannels?.beforeFundingCreated) {
						this.handleAuxiliaryFundingCreated(peerPubkey, payload);
					} else {
						this.handleFundingCreated(peerPubkey, payload);
					}
					break;
				case MessageType.FUNDING_SIGNED:
					this.handleFundingSigned(peerPubkey, payload);
					break;
				case MessageType.CHANNEL_READY:
					this.handleChannelReady(peerPubkey, payload);
					break;
				case MessageType.UPDATE_ADD_HTLC:
					this.handleUpdateAddHtlc(peerPubkey, payload);
					break;
				case MessageType.UPDATE_FULFILL_HTLC:
					this.handleUpdateFulfillHtlc(peerPubkey, payload);
					break;
				case MessageType.UPDATE_FAIL_HTLC:
					this.handleUpdateFailHtlc(peerPubkey, payload);
					break;
				case MessageType.UPDATE_FAIL_MALFORMED_HTLC:
					this.handleUpdateFailMalformedHtlc(peerPubkey, payload);
					break;
				case MessageType.COMMITMENT_SIGNED:
					this.handleCommitmentSigned(peerPubkey, payload);
					break;
				case MessageType.REVOKE_AND_ACK:
					this.handleRevokeAndAck(peerPubkey, payload);
					break;
				case MessageType.UPDATE_FEE:
					this.handleUpdateFeeMsg(peerPubkey, payload);
					break;
				case MessageType.UPDATE_BLOCKHEIGHT:
					this.handleUpdateBlockheightMsg(peerPubkey, payload);
					break;
				case MessageType.SHUTDOWN:
					this.handleShutdownMsg(peerPubkey, payload);
					break;
				case MessageType.CLOSING_SIGNED:
					this.handleClosingSignedMsg(peerPubkey, payload);
					break;
				case MessageType.CLOSING_COMPLETE:
					this.handleClosingCompleteMsg(peerPubkey, payload);
					break;
				case MessageType.CLOSING_SIG:
					this.handleClosingSigMsg(peerPubkey, payload);
					break;
				case MessageType.CHANNEL_REESTABLISH:
					this.handleChannelReestablish(peerPubkey, payload);
					break;
				case MessageType.STFU:
					this.handleStfu(peerPubkey, payload);
					break;
				case MessageType.SPLICE:
					this.handleSpliceMsg(peerPubkey, payload);
					break;
				case MessageType.SPLICE_ACK:
					this.handleSpliceAckMsg(peerPubkey, payload);
					break;
				case MessageType.SPLICE_LOCKED:
					this.handleSpliceLockedMsg(peerPubkey, payload);
					break;
				case MessageType.START_BATCH:
					this.handleStartBatchMsg(peerPubkey, payload);
					break;
				case MessageType.OPEN_CHANNEL2:
					this.handleOpenChannel2(peerPubkey, payload);
					break;
				case MessageType.ACCEPT_CHANNEL2:
					this.handleAcceptChannel2Msg(peerPubkey, payload);
					break;
				case MessageType.TX_ADD_INPUT:
					this.handleTxAddInput(peerPubkey, payload);
					break;
				case MessageType.TX_ADD_OUTPUT:
					this.handleTxAddOutput(peerPubkey, payload);
					break;
				case MessageType.TX_REMOVE_INPUT:
					this.handleTxRemoveInput(peerPubkey, payload);
					break;
				case MessageType.TX_REMOVE_OUTPUT:
					this.handleTxRemoveOutput(peerPubkey, payload);
					break;
				case MessageType.TX_COMPLETE:
					this.handleTxCompleteMsg(peerPubkey, payload);
					break;
				case MessageType.TX_SIGNATURES:
					this.handleTxSignaturesMsg(peerPubkey, payload);
					break;
				case MessageType.TX_INIT_RBF:
					this.handleTxInitRbfMsg(peerPubkey, payload);
					break;
				case MessageType.TX_ACK_RBF:
					this.handleTxAckRbfMsg(peerPubkey, payload);
					break;
				case MessageType.TX_ABORT:
					this.handleTxAbortMsg(peerPubkey, payload);
					break;
				case MessageType.ANNOUNCEMENT_SIGNATURES:
					this.handleAnnouncementSignaturesMsg(peerPubkey, payload);
					break;
				case MessageType.ERROR:
					this.handleErrorMsg(peerPubkey, payload);
					break;
				case MessageType.WARNING:
					this.handleWarningMsg(peerPubkey, payload);
					break;
				case MessageType.FF_INIT:
				case MessageType.FF_ACCEPT:
				case MessageType.FF_INVOICES:
				case MessageType.FF_ERROR:
				case MessageType.FF_ACTIVATE:
				case MessageType.FF_ACTIVATE_ACK:
				case MessageType.FF_ABORT:
				case MessageType.FF_CLOSE:
				case MessageType.FF_CLOSE_ACK:
				case MessageType.FF_SYNC:
				case MessageType.FF_SYNC_REPLY:
					this.handleFforMessage(peerPubkey, type, payload);
					break;
				default:
					break;
			}
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			this.emit(
				'error',
				null,
				`Error handling message type ${type}: ${message}`
			);
		}
	}

	// ─────────────── Message Handlers ───────────────

	private handleOpenChannel(peerPubkey: string, payload: Buffer): void {
		let msg: ReturnType<typeof decodeOpenChannelMessage>;
		try {
			msg = decodeOpenChannelMessage(payload);
		} catch (err) {
			const detail = err instanceof Error ? err.message : String(err);
			const reason = `Undecodable open_channel: ${detail}`;
			// No channel exists to fail; refuse the open the way the decoded
			// refusals below do. The temporary_channel_id sits at 32..64,
			// after the chain_hash; below 64 bytes there is no id that means
			// what we would mean by it, so the refusal stays local.
			if (payload.length >= 64) {
				this.refuseInboundOpen(
					peerPubkey,
					Buffer.from(payload.subarray(32, 64)),
					reason
				);
			} else {
				this.emitContained('error', null, reason);
			}
			return;
		}

		// BOLT 1 reserves the all-zero channel_id for "all channels with this
		// peer", so an open under it is unanswerable: every refusal below is
		// scoped to the id the opener chose, and one scoped to THIS id would read
		// as "fail every channel you have with me" rather than "this open is
		// refused". Dropped first, ahead of the chain, namespace and duplicate-id
		// refusals as well as any key derivation, because those refusals are
		// wire-visible too and would each carry the same instruction.
		// refuseInboundOpen suppresses it a second time, for the v2 callers and
		// for anything added later that reaches it another way.
		if (msg.temporaryChannelId.every((b) => b === 0)) {
			this.emitContained(
				'error',
				msg.temporaryChannelId,
				'open_channel refused: temporary_channel_id is the reserved all-zero id'
			);
			return;
		}

		// Reject opens for a chain we do not operate on (same guard as the v2
		// open_channel2 path below).
		if (
			this.config.chainHash &&
			msg.chainHash &&
			!msg.chainHash.equals(this.config.chainHash)
		) {
			this.refuseInboundOpen(
				peerPubkey,
				msg.temporaryChannelId,
				`open_channel for unknown chain ${msg.chainHash.toString('hex')}`
			);
			return;
		}
		if (this._namespaceCannotRecordANewChannel()) {
			this.refuseInboundOpen(
				peerPubkey,
				msg.temporaryChannelId,
				NAMESPACE_LOST_REFUSAL
			);
			return;
		}
		// Issue #906: the new-channel fence answers the wire here, before any
		// key is derived or any temporary channel retained, exactly like the
		// namespace refusal above; the throw inside deriveKeysForNewChannel is
		// only the backstop. The peer is told nothing beyond "refused for
		// now" (NEW_CHANNEL_FENCE_WIRE_REASON); the reason is local.
		const fence = this._newChannelRefusal();
		if (fence) {
			this.refuseInboundOpen(
				peerPubkey,
				msg.temporaryChannelId,
				fence,
				NEW_CHANNEL_FENCE_WIRE_REASON
			);
			return;
		}
		const tempId = msg.temporaryChannelId.toString('hex');
		if (this.channelIdInUse(tempId)) {
			this.refuseInboundOpen(
				peerPubkey,
				msg.temporaryChannelId,
				'open_channel refused: temporary_channel_id is already in use'
			);
			return;
		}
		// Issue #1394: ahead of the key derivation, so a refused open costs no
		// EC work and retains nothing.
		if (this._pendingInboundOpensFull(peerPubkey)) {
			this.refuseInboundOpen(
				peerPubkey,
				msg.temporaryChannelId,
				`open_channel refused: ${MAX_PENDING_INBOUND_OPENS_PER_PEER} opens from this peer are already pending`
			);
			return;
		}
		const finalRefusal = finalTaprootOpenRefusal(msg.channelType);
		if (finalRefusal) {
			this.refuseInboundOpen(peerPubkey, msg.temporaryChannelId, finalRefusal);
			return;
		}
		// Asset channels (issue #2093). Only a node with a provider looks:
		// without one this does not run, and an open of the overlay type is
		// refused by the channel like any type this node cannot build.
		let auxiliaryOpen:
			| ReturnType<ChannelManager['resolveIncomingAuxiliaryOpen']>
			| undefined;
		if (this.config.auxiliaryChannels) {
			try {
				auxiliaryOpen = this.resolveIncomingAuxiliaryOpen(peerPubkey, msg);
			} catch (err) {
				// What the host threw, or described wrongly, is this node's to
				// know and never the peer's to read.
				const detail = err instanceof Error ? err.message : String(err);
				this.refuseInboundOpen(
					peerPubkey,
					msg.temporaryChannelId,
					`open_channel refused: ${detail}`,
					err instanceof AuxiliaryHostError
						? 'open_channel refused: the asset channel could not be accepted'
						: `open_channel refused: ${detail}`
				);
				return;
			}
		}
		// Issue #906: the index is consumed HERE, ahead of the parameter
		// validation the channel does below (amount, reserve, dust, feerate,
		// channel_type), so an open that never becomes a channel must give
		// it back. Everything from here to the answer runs under the release:
		// a throw on the way (an external signer factory, the temporary
		// channel registration) unwinds the same way a refusal does.
		const chKeys = this.deriveKeysForNewChannel();
		let channel: Channel;
		let actions: ChannelAction[];
		/** Set once the open is in tempChannels, so a throw can undo it. */
		let registered: Channel | null = null;
		try {
			const state = createAcceptorState({
				temporaryChannelId: msg.temporaryChannelId,
				fundingSatoshis: msg.fundingSatoshis,
				pushMsat: msg.pushMsat,
				localConfig: auxiliaryOpen?.csvPolicy
					? {
							...(this.config.localConfig || DEFAULT_CHANNEL_CONFIG),
							toSelfDelay: auxiliaryOpen.csvPolicy.localDelay
					  }
					: this.config.localConfig || DEFAULT_CHANNEL_CONFIG,
				localBasepoints: chKeys.basepoints,
				localPerCommitmentSeed: chKeys.perCommitmentSeed,
				remoteBasepoints: {
					fundingPubkey: msg.fundingPubkey,
					revocationBasepoint: msg.revocationBasepoint,
					paymentBasepoint: msg.paymentBasepoint,
					delayedPaymentBasepoint: msg.delayedPaymentBasepoint,
					htlcBasepoint: msg.htlcBasepoint,
					firstPerCommitmentPoint: msg.firstPerCommitmentPoint
				},
				remoteConfig: {
					dustLimitSatoshis: msg.dustLimitSatoshis,
					maxHtlcValueInFlightMsat: msg.maxHtlcValueInFlightMsat,
					channelReserveSatoshis: msg.channelReserveSatoshis,
					htlcMinimumMsat: msg.htlcMinimumMsat,
					toSelfDelay: msg.toSelfDelay,
					maxAcceptedHtlcs: msg.maxAcceptedHtlcs,
					feeratePerKw: msg.feeratePerKw
				}
			});

			const signer = this.makeSigner(
				chKeys.channelIndex,
				chKeys.fundingPrivkey,
				chKeys.htlcBasepointSecret
			);
			if (auxiliaryOpen) {
				applyAuxiliaryFunding(
					state,
					auxiliaryOpen.descriptor,
					this.maxAssetHtlcs()
				);
				if (auxiliaryOpen.csvPolicy) {
					state.auxiliaryState!.openingCsvPolicy = auxiliaryOpen.csvPolicy;
				}
			}
			channel = new Channel(
				state,
				signer,
				this.config.auxiliaryChannels?.provider
			);
			channel.setBlockHeight(this._currentBlockHeight);
			if (this.config.chainHash) {
				channel.announcementChainHash = this.config.chainHash;
			}
			channel.channelKeyIndex = chKeys.channelIndex;
			channel.setMaxFundingSatoshis(this.maxFundingForPeer(peerPubkey));
			this.configureZeroReserve(channel, peerPubkey);
			this.tempChannels.set(tempId, channel);
			this.channelPeers.set(tempId, peerPubkey);
			registered = channel;

			// Record trust-set membership only. Zero-conf semantics (minimum_depth 0,
			// fast-tracked channel_ready) are flipped by handleOpenChannel itself and
			// ONLY when the opener explicitly proposed the zero_conf channel type:
			// membership alone must not change how ordinary opens validate.
			if (this.zeroConfManager.isTrustedPeer(peerPubkey)) {
				channel.setTrustedPeer();
			}

			actions = channel.handleOpenChannel(msg);
		} catch (err) {
			// Nothing was answered, so nothing carrying these keys is on the
			// wire. Drop the half-built open's registration first: releasing
			// the index while a temporary channel still held it would let the
			// next open derive the same keys twice over.
			if (registered) this.removeCurrentTempChannel(peerPubkey, registered);
			this._releaseUnusedChannelIndex(chKeys.channelIndex);
			throw err;
		}
		this.dispatchInboundOpenActions(
			peerPubkey,
			channel,
			actions,
			chKeys.channelIndex,
			MessageType.ACCEPT_CHANNEL
		);
	}

	private handleAcceptChannel(peerPubkey: string, payload: Buffer): void {
		let msg: ReturnType<typeof decodeAcceptChannelMessage>;
		try {
			msg = decodeAcceptChannelMessage(payload);
		} catch (err) {
			this.failChannelForUndecodablePayload(
				peerPubkey,
				payload,
				'accept_channel',
				err
			);
			return;
		}
		const channel = this.tempChannels.get(
			msg.temporaryChannelId.toString('hex')
		);
		if (!channel) {
			this.emit(
				'error',
				null,
				'Unknown temporary_channel_id in accept_channel'
			);
			return;
		}

		const actions = channel.handleAcceptChannel(msg);
		this.processActions(peerPubkey, channel, actions);

		// Only emit channel:accepted if accept was successful (no errors)
		const hasError = actions.some((a) => a.type === ChannelActionType.ERROR);
		if (!hasError) {
			this.emit('channel:accepted', channel, peerPubkey);
		}
	}

	// ─────────────── Asset channel opening (issue #2093) ───────────────

	/** Peers whose opening CSV policy a mode read is consulting right now. */
	private readonly _auxiliaryModeReads = new Set<string>();

	/**
	 * The asset HTLC mode a new asset channel with this peer would have,
	 * without opening anything: for a host to check before its wallet
	 * prepares funding. Throws where the opening itself would be refused.
	 *
	 * The host's openingCsvPolicy is consulted for that, and may itself ask
	 * for the mode. A read made from inside the policy answers the mode
	 * without consulting the policy again, so the two cannot call each
	 * other without end.
	 */
	getAuxiliaryHtlcMode(peerPubkey: string): 'fixed' | 'legacy' {
		peerPubkey = normalizeHexPubkey(peerPubkey);
		const config = this.config.auxiliaryChannels;
		if (!config) throw new Error('Asset channel provider is required');
		if (this.peerManager && !this.peerManager.getPeer(peerPubkey)) {
			throw new PeerError(
				PeerErrorCode.NOT_CONNECTED,
				`Not connected to peer ${peerPubkey}`
			);
		}
		const mode = this.negotiateAuxiliaryHtlcMode(peerPubkey);
		if (!this._auxiliaryModeReads.has(peerPubkey)) {
			this._auxiliaryModeReads.add(peerPubkey);
			try {
				createAuxiliaryOpeningCsvPolicy(
					config.openingCsvPolicy?.(peerPubkey),
					(this.config.localConfig || DEFAULT_CHANNEL_CONFIG).toSelfDelay
				);
			} finally {
				this._auxiliaryModeReads.delete(peerPubkey);
			}
		}
		return mode.fixed ? 'fixed' : 'legacy';
	}

	/**
	 * Replace the asset funding data of an opening that has not signed
	 * anything yet, once the host holds the proofs it could only assemble
	 * after the peer accepted. Refused from the first signature on.
	 */
	setAuxiliaryFundingData(
		peerPubkey: string,
		temporaryChannelId: Buffer,
		data: Buffer
	): void {
		peerPubkey = normalizeHexPubkey(peerPubkey);
		const channel = this.tempChannels.get(temporaryChannelId.toString('hex'));
		if (!channel || this.findPeerForChannel(channel) !== peerPubkey) {
			throw new Error('Asset funding peer or channel mismatch');
		}
		const state = channel.getFullState();
		if (
			!state.auxiliaryState ||
			state.fundingTxid ||
			(state.state !== ChannelState.SENT_OPEN &&
				state.state !== ChannelState.SENT_ACCEPT) ||
			state.auxiliaryState.localCommitments.size > 0 ||
			state.auxiliaryState.remoteCommitments.size > 0
		) {
			throw new Error('Asset funding data is already committed');
		}
		if (
			!Buffer.isBuffer(data) ||
			data.length === 0 ||
			data.length > MAX_AUXILIARY_FUNDING_DATA_BYTES
		) {
			throw new Error('Invalid asset funding data size');
		}
		// Kept in memory only: a channel has no row before it has a channel
		// id, and this one gets its id, and its first write, at funding.
		state.auxiliaryState.channelData = Buffer.from(data);
	}

	/**
	 * The asset HTLC mode of a new asset channel with this peer, or a throw
	 * that refuses the opening. Both sides have to advertise the overlay.
	 * Fixed HTLC outputs are used when both advertise them, and then need a
	 * funding provider that can prepare their fees; otherwise the host has
	 * to allow the older signatures for this peer. Child custody rides on
	 * fixed outputs only. A proposed type has to say exactly what was
	 * agreed: neither mode is taken from, or given up to, the peer's word.
	 */
	private negotiateAuxiliaryHtlcMode(
		peerPubkey: string,
		proposed?: Buffer
	): { fixed: boolean; childCustody: boolean } {
		const config = this.config.auxiliaryChannels;
		if (!config) throw new Error('Asset channel provider is required');
		const local = this.config.localFeatures;
		let remote: FeatureFlags | undefined;
		if (this.config.auxiliaryPeerFeatures) {
			// Driven by a node: both feature sets have to be there to read.
			remote = this.config.auxiliaryPeerFeatures(peerPubkey);
			if (!local || !remote) {
				throw new Error('Asset channel peer features cannot be read');
			}
		} else if (this.peerManager) {
			remote = this.peerManager.getPeer(peerPubkey)?.getRemoteInit()?.features;
			if (!remote) {
				throw new Error('Asset channel peer feature negotiation is incomplete');
			}
		}
		// Otherwise this manager is driven directly, with no node and no peer
		// manager: the path of tests and in-process harnesses, which exchange
		// no init. There is nothing to consult, and only what is known is
		// checked. A node never takes this path (auxiliaryPeerFeatures).
		if (local && !local.hasFeature(Feature.OPTION_TAPROOT_OVERLAY)) {
			throw new Error('This node does not advertise asset channels');
		}
		if (remote && !remote.hasFeature(Feature.OPTION_TAPROOT_OVERLAY)) {
			throw new Error('Peer did not advertise asset channels');
		}
		const both = (feature: Feature): boolean =>
			local?.hasFeature(feature) === true &&
			remote?.hasFeature(feature) === true;
		const fixed = both(Feature.OPTION_ASSET_FIXED_HTLC_OUTPUTS);
		const childCustody =
			fixed &&
			config.allowRevokedChildCustody === true &&
			both(Feature.OPTION_ASSET_CHILD_CUSTODY);
		if (childCustody && !config.provider.prepareRevokedChild) {
			throw new Error(
				'Child custody requires an asset recovery capsule provider'
			);
		}
		if (proposed) {
			if (isFixedAssetHtlcChannel(proposed) !== fixed) {
				throw new Error(
					fixed
						? 'Fixed asset HTLC outputs cannot be downgraded'
						: 'Fixed asset HTLC outputs were not mutually negotiated'
				);
			}
			if (
				FeatureFlags.fromBuffer(proposed).hasFeature(
					Feature.OPTION_ASSET_CHILD_CUSTODY
				) !== childCustody
			) {
				throw new Error('Asset child custody mode was not mutually selected');
			}
		}
		if (fixed) {
			if (this.fundingProvider?.supportsFixedOutputFees?.() !== true) {
				throw new Error(
					'Fixed asset HTLC outputs require durable bounded fee preparation'
				);
			}
		} else if (
			askAuxiliaryHost(() => config.allowLegacyHtlcSignatures?.(peerPubkey)) !==
			true
		) {
			throw new Error(
				'New asset channels require fixed HTLC outputs or explicit peer compatibility'
			);
		}
		return { fixed, childCustody };
	}

	/** Everything that can refuse an asset opening of ours, before any key is derived. */
	private prepareAuxiliaryOpen(
		peerPubkey: string,
		descriptor: IAuxiliaryFundingDescriptor,
		fundingSatoshis: bigint,
		pushMsat: bigint
	): {
		fixed: boolean;
		childCustody: boolean;
		csvPolicy: IAuxiliaryOpeningCsvState | undefined;
	} {
		const config = this.config.auxiliaryChannels;
		if (!config) throw new Error('Asset channel provider is required');
		if (!auxiliaryChannelOpens.enabled) {
			throw new Error('Asset channels are not enabled in this build');
		}
		validateAuxiliaryFunding(descriptor);
		if (this.channelIdInUse(descriptor.temporaryChannelId.toString('hex'))) {
			throw new Error('Temporary channel id is already in use');
		}
		// The peer's dust limit is not known before it answers; the channel
		// asks again with it when the accept arrives.
		const baseConfig = this.config.localConfig || DEFAULT_CHANNEL_CONFIG;
		const carrierError = auxiliaryCarrierError({
			fundingSatoshis,
			pushMsat,
			feeratePerKw: baseConfig.feeratePerKw,
			openerAssetBalance: descriptor.localBalance,
			acceptorAssetBalance: descriptor.remoteBalance,
			dustLimitSatoshis: auxiliaryDustLimit(baseConfig.dustLimitSatoshis)
		});
		if (carrierError) throw new Error(carrierError);
		const mode = this.negotiateAuxiliaryHtlcMode(peerPubkey);
		const csvPolicy = createAuxiliaryOpeningCsvPolicy(
			config.openingCsvPolicy?.(peerPubkey),
			(this.config.localConfig || DEFAULT_CHANNEL_CONFIG).toSelfDelay
		);
		return { ...mode, csvPolicy };
	}

	/**
	 * The asset funding of an inbound open_channel, undefined for an
	 * ordinary open, or a throw that refuses it. An open that does not
	 * propose the overlay type is an ordinary open and nothing more is asked
	 * about it: the host is not consulted, so nothing a host does can touch
	 * an ordinary channel. An open that does propose it is an asset opening,
	 * and is refused unless the host's asset protocol announced one for this
	 * peer and temporary id, so an overlay channel never opens without its
	 * funding.
	 */
	private resolveIncomingAuxiliaryOpen(
		peerPubkey: string,
		msg: ReturnType<typeof decodeOpenChannelMessage>
	):
		| {
				descriptor: IAuxiliaryFundingDescriptor;
				csvPolicy: IAuxiliaryOpeningCsvState | undefined;
		  }
		| undefined {
		if (!isOverlayChannel(msg.channelType)) return undefined;
		if (!auxiliaryChannelOpens.enabled) {
			throw new Error('asset channels are not enabled');
		}
		if (this.config.auxiliaryOpenRefusal) {
			throw new AuxiliaryHostError(this.config.auxiliaryOpenRefusal);
		}
		const feeRefusal = this.config.auxiliaryOpenFeeRefusal?.();
		if (feeRefusal) throw new AuxiliaryHostError(feeRefusal);
		const config = this.config.auxiliaryChannels!;
		const descriptor = askAuxiliaryHost(() => {
			const answer = config.resolveIncoming(
				peerPubkey,
				Buffer.from(msg.temporaryChannelId)
			);
			if (answer) validateAuxiliaryFunding(answer);
			return answer;
		});
		if (!descriptor) {
			throw new Error('no asset funding was negotiated for this channel');
		}
		if (!descriptor.temporaryChannelId.equals(msg.temporaryChannelId)) {
			throw new AuxiliaryHostError(new Error('Invalid asset funding identity'));
		}
		const baseConfig = this.config.localConfig || DEFAULT_CHANNEL_CONFIG;
		const localDust = auxiliaryDustLimit(baseConfig.dustLimitSatoshis);
		const carrierError = auxiliaryCarrierError({
			fundingSatoshis: msg.fundingSatoshis,
			pushMsat: msg.pushMsat,
			feeratePerKw: msg.feeratePerKw,
			openerAssetBalance: descriptor.remoteBalance,
			acceptorAssetBalance: descriptor.localBalance,
			dustLimitSatoshis:
				msg.dustLimitSatoshis > localDust ? msg.dustLimitSatoshis : localDust
		});
		if (carrierError) throw new Error(carrierError);
		this.negotiateAuxiliaryHtlcMode(peerPubkey, msg.channelType);
		const csvPolicy = createAuxiliaryOpeningCsvPolicy(
			askAuxiliaryHost(() => config.openingCsvPolicy?.(peerPubkey)),
			baseConfig.toSelfDelay,
			msg.toSelfDelay
		);
		return { descriptor, csvPolicy };
	}

	/** Host validations in flight, by peer, temporary channel id and stage. */
	private readonly auxiliaryFundingGates = new Map<
		string,
		{ payload: Buffer; channel: Channel }
	>();
	private readonly auxiliaryFundingTimers = new Set<
		ReturnType<typeof setTimeout>
	>();

	/**
	 * Hold one step of an asset opening until the host's validation
	 * settles, then run it, or abort the opening if the validation fails or
	 * takes longer than two minutes. The same message arriving again while
	 * it waits is ignored; a different one for the same step aborts the
	 * opening. Nothing runs if the channel was replaced or removed meanwhile.
	 */
	private gateAuxiliaryFunding(
		peerPubkey: string,
		channel: Channel,
		stage: string,
		payload: Buffer,
		prepare: () => Promise<void>,
		proceed: () => void
	): void {
		const id = channel.getTemporaryChannelId().toString('hex');
		const key = `${peerPubkey}:${id}:${stage}`;
		const prior = this.auxiliaryFundingGates.get(key);
		// A gate left by an opening this one replaced (the peer reconnected
		// and proposed it again while the host was still looking at the
		// first) is not this opening's: it is superseded below, and its
		// outcome, when it comes, finds it is no longer current.
		if (prior && prior.channel === channel) {
			if (!prior.payload.equals(payload)) {
				this.abortPendingOpen(channel, 'Conflicting asset funding message');
			}
			return;
		}
		if (
			!prior &&
			this.auxiliaryFundingGates.size >= MAX_AUXILIARY_FUNDING_GATES
		) {
			this.abortPendingOpen(
				channel,
				'Asset funding validation capacity exceeded'
			);
			return;
		}
		const copy = { payload: Buffer.from(payload), channel };
		this.auxiliaryFundingGates.set(key, copy);
		let timeout: ReturnType<typeof setTimeout> | undefined;
		const expired = new Promise<never>((_, reject) => {
			timeout = setTimeout(
				() => reject(new Error('Asset funding validation timed out')),
				AUXILIARY_FUNDING_GATE_TIMEOUT_MS
			);
			timeout.unref?.();
			this.auxiliaryFundingTimers.add(timeout);
		});
		void Promise.race([Promise.resolve().then(prepare), expired])
			.then(
				() => true,
				() => false
			)
			.then((validated) => {
				if (timeout) {
					clearTimeout(timeout);
					this.auxiliaryFundingTimers.delete(timeout);
				}
				const current =
					this.auxiliaryFundingGates.get(key) === copy &&
					this.tempChannels.get(id) === channel &&
					this.findPeerForChannel(channel) === peerPubkey;
				if (this.auxiliaryFundingGates.get(key) === copy) {
					this.auxiliaryFundingGates.delete(key);
				}
				if (!current) return;
				if (!validated) {
					this.abortPendingOpen(channel, 'Asset funding validation failed');
					return;
				}
				try {
					proceed();
				} catch (err) {
					// This runs outside handleMessage, so its catch is repeated.
					const message = err instanceof Error ? err.message : String(err);
					this.emitContained(
						'error',
						null,
						`Error completing asset channel ${stage}: ${message}`
					);
					if (this.tempChannels.get(id) === channel) {
						this.abortPendingOpen(channel, 'Asset funding could not proceed');
					}
				}
			});
	}

	/**
	 * funding_created for an asset opening waits for the host to validate
	 * the funding proofs it was sent, before this node signs the opener's
	 * first commitment. Any other funding_created goes straight on.
	 */
	private handleAuxiliaryFundingCreated(
		peerPubkey: string,
		payload: Buffer
	): void {
		const beforeFundingCreated =
			this.config.auxiliaryChannels?.beforeFundingCreated;
		let temporaryChannelId: Buffer | undefined;
		try {
			temporaryChannelId =
				decodeFundingCreatedMessage(payload).temporaryChannelId;
		} catch {
			// handleFundingCreated reports an undecodable payload itself.
		}
		const channel = temporaryChannelId
			? this.tempChannels.get(temporaryChannelId.toString('hex'))
			: undefined;
		if (
			!beforeFundingCreated ||
			!channel?.getFullState().auxiliaryState ||
			this.findPeerForChannel(channel) !== peerPubkey
		) {
			this.handleFundingCreated(peerPubkey, payload);
			return;
		}
		const held = Buffer.from(payload);
		this.gateAuxiliaryFunding(
			peerPubkey,
			channel,
			'funding-created',
			held,
			() => beforeFundingCreated(channel, peerPubkey),
			() => this.handleFundingCreated(peerPubkey, held)
		);
	}

	private handleFundingCreated(peerPubkey: string, payload: Buffer): void {
		let msg: ReturnType<typeof decodeFundingCreatedMessage>;
		try {
			msg = decodeFundingCreatedMessage(payload);
		} catch (err) {
			this.failChannelForUndecodablePayload(
				peerPubkey,
				payload,
				'funding_created',
				err
			);
			return;
		}
		const channel = this.tempChannels.get(
			msg.temporaryChannelId.toString('hex')
		);
		if (!channel) {
			this.emit(
				'error',
				null,
				'Unknown temporary_channel_id in funding_created'
			);
			return;
		}
		const permanentId = deriveChannelId(
			msg.fundingTxid,
			msg.fundingOutputIndex
		);
		if (
			!this.channelIdAvailableForLifecycle(
				permanentId.toString('hex'),
				peerPubkey,
				channel
			)
		) {
			const reason = 'funding_created refused: channel_id is already in use';
			this.processActions(
				peerPubkey,
				channel,
				this.refusalActions(msg.temporaryChannelId, reason)
			);
			return;
		}

		// Set funding outpoint on state before signing (handleFundingCreated also sets these)
		channel.setFundingOutpoint(msg.fundingTxid, msg.fundingOutputIndex);
		const channelState = channel.getFullState();

		// Sign the remote's initial commitment transaction with the channel's signer
		const signer = this.signerFor(channel, true);

		let signature = Buffer.alloc(64);
		let partialSignatureWithNonce: Buffer | undefined;
		if (isTaprootChannel(channelState.channelType)) {
			// option_taproot: co-sign the opener's commitment #0 with a MuSig2
			// partial signature instead of ECDSA.
			try {
				partialSignatureWithNonce = this.signFundingPartial(
					channelState,
					signer,
					channelState.remoteCurrentPerCommitmentPoint!
				);
			} catch (err) {
				// As for the opener: an asset channel whose provider refuses its
				// first commitment ends here, by name, and the peer is told.
				if (!channelState.auxiliaryState) throw err;
				const detail = err instanceof Error ? err.message : String(err);
				const temporaryId = msg.temporaryChannelId.toString('hex');
				this.abortPendingOpen(channel, 'Asset channel funding failed');
				this.emitContained(
					'error',
					msg.temporaryChannelId,
					`Asset channel funding failed (channel ${temporaryId}): ${detail}`
				);
				return;
			}
		} else {
			signature = signRemoteCommitment(
				channelState,
				signer,
				channelState.remoteCurrentPerCommitmentPoint!
			).signature;
		}

		const actions = channel.handleFundingCreated(
			msg,
			signature,
			partialSignatureWithNonce
		);

		const hasError = actions.some(
			(action) => action.type === ChannelActionType.ERROR
		);
		// Successful funding_created state is persisted under its permanent id.
		// Reserve that id before dispatch, but never promote a rejected open.
		if (!hasError && !this.promoteChannelLifecycle(peerPubkey, channel)) {
			const reason = 'funding_created refused: channel_id is already in use';
			this.processActions(
				peerPubkey,
				channel,
				this.refusalActions(msg.temporaryChannelId, reason)
			);
			return;
		}

		this.processActions(peerPubkey, channel, actions);
	}

	private handleFundingSigned(peerPubkey: string, payload: Buffer): void {
		let msg: ReturnType<typeof decodeFundingSignedMessage>;
		try {
			msg = decodeFundingSignedMessage(payload);
		} catch (err) {
			this.failChannelForUndecodablePayload(
				peerPubkey,
				payload,
				'funding_signed',
				err
			);
			return;
		}
		const channel = this.findChannelByChannelId(msg.channelId);
		if (!channel) {
			// Try by scanning temp channels that have a channel ID set
			const ch = this.findChannelByChannelIdInTemp(msg.channelId);
			if (!ch) {
				this.emit(
					'error',
					msg.channelId,
					'Unknown channel_id in funding_signed'
				);
				return;
			}
			const actions = ch.handleFundingSigned(msg);
			const hasError = actions.some(
				(action) => action.type === ChannelActionType.ERROR
			);
			if (!hasError && !this.promoteChannelLifecycle(peerPubkey, ch)) {
				const reason = 'funding_signed refused: channel_id is already in use';
				this.processActions(
					peerPubkey,
					ch,
					this.refusalActions(msg.channelId, reason)
				);
				return;
			}

			this.processActions(peerPubkey, ch, actions);

			// Emit zero-conf ready if applicable
			if (ch.getFullState().zeroConfEnabled) {
				this.emit(
					'channel:zero-conf-ready',
					ch.getChannelId() || msg.channelId
				);
			}

			return;
		}

		const actions = channel.handleFundingSigned(msg);
		this.processActions(peerPubkey, channel, actions);

		// Emit zero-conf ready if applicable
		if (channel.getFullState().zeroConfEnabled) {
			this.emit(
				'channel:zero-conf-ready',
				channel.getChannelId() || msg.channelId
			);
		}
	}

	private handleChannelReady(peerPubkey: string, payload: Buffer): void {
		let msg: ReturnType<typeof decodeChannelReadyMessage>;
		try {
			msg = decodeChannelReadyMessage(payload);
		} catch (err) {
			this.failChannelForUndecodablePayload(
				peerPubkey,
				payload,
				'channel_ready',
				err
			);
			return;
		}
		// A zero-conf v2 peer sends channel_ready right behind tx_signatures,
		// while the channel still lives in tempChannels (keyed by its derived
		// channelId) — fall back to the temp lookup and promote it.
		const channel =
			this.findChannelByChannelId(msg.channelId) ||
			this.findChannelByChannelIdInTemp(msg.channelId);
		if (!channel) {
			this.emit('error', msg.channelId, 'Unknown channel_id in channel_ready');
			return;
		}

		const actions = channel.handleChannelReady(msg);
		this.processActions(peerPubkey, channel, actions);
		this._promoteV2ChannelIfReady(peerPubkey, channel);
	}

	private handleUpdateAddHtlc(peerPubkey: string, payload: Buffer): void {
		let msg: ReturnType<typeof decodeUpdateAddHtlcMessage>;
		try {
			// Custom records are read on an asset channel only; for any other
			// the standard reader stands.
			msg = decodeUpdateAddHtlcMessage(payload, {
				customRecords: this.readsCustomRecords(payload)
			});
		} catch (err) {
			this.failChannelForUndecodablePayload(
				peerPubkey,
				payload,
				'update_add_htlc',
				err
			);
			return;
		}
		const channel = this.findChannelByChannelId(msg.channelId);
		if (!channel) return;

		const actions = channel.handleUpdateAddHtlc(msg);
		this.processActions(peerPubkey, channel, actions);
	}

	private handleUpdateFulfillHtlc(peerPubkey: string, payload: Buffer): void {
		let msg: ReturnType<typeof decodeUpdateFulfillHtlcMessage>;
		try {
			msg = decodeUpdateFulfillHtlcMessage(payload);
		} catch (err) {
			this.failChannelForUndecodablePayload(
				peerPubkey,
				payload,
				'update_fulfill_htlc',
				err
			);
			return;
		}
		const channel = this.findChannelByChannelId(msg.channelId);
		if (!channel) return;

		const actions = channel.handleUpdateFulfillHtlc(msg);
		this.processActions(peerPubkey, channel, actions);
	}

	private handleUpdateFailHtlc(peerPubkey: string, payload: Buffer): void {
		let msg: ReturnType<typeof decodeUpdateFailHtlcMessage>;
		try {
			msg = decodeUpdateFailHtlcMessage(payload);
		} catch (err) {
			this.failChannelForUndecodablePayload(
				peerPubkey,
				payload,
				'update_fail_htlc',
				err
			);
			return;
		}
		const channel = this.findChannelByChannelId(msg.channelId);
		if (!channel) return;

		const actions = channel.handleUpdateFailHtlc(msg);
		this.processActions(peerPubkey, channel, actions);
	}

	private handleUpdateFailMalformedHtlc(
		peerPubkey: string,
		payload: Buffer
	): void {
		let msg: ReturnType<typeof decodeUpdateFailMalformedHtlcMessage>;
		try {
			msg = decodeUpdateFailMalformedHtlcMessage(payload);
		} catch (err) {
			this.failChannelForUndecodablePayload(
				peerPubkey,
				payload,
				'update_fail_malformed_htlc',
				err
			);
			return;
		}
		const channel = this.findChannelByChannelId(msg.channelId);
		if (!channel) return;

		const actions = channel.handleUpdateFailMalformedHtlc(msg);
		this.processActions(peerPubkey, channel, actions);
	}

	/**
	 * Whether a channel message is for a channel with asset state, read from
	 * the channel_id every such message starts with. Only those channels read
	 * custom records (TLV types at or above 65536); a message for any other
	 * channel is decoded as it always was, an unknown even type refused.
	 */
	private readsCustomRecords(payload: Buffer): boolean {
		if (payload.length < 32) return false;
		const channelId = payload.subarray(0, 32);
		const channel =
			this.findChannelByChannelId(channelId) ||
			this.findChannelByChannelIdInTemp(channelId);
		return channel?.getFullState().auxiliaryState !== undefined;
	}

	private handleCommitmentSigned(peerPubkey: string, payload: Buffer): void {
		let msg: ReturnType<typeof decodeCommitmentSignedMessage>;
		try {
			msg = decodeCommitmentSignedMessage(payload, {
				customRecords: this.readsCustomRecords(payload)
			});
		} catch (err) {
			this.failChannelForUndecodablePayload(
				peerPubkey,
				payload,
				'commitment_signed',
				err
			);
			return;
		}
		// A v2 open exchanges commitment_signed while the channel still lives in
		// tempChannels (keyed by its now-derived channelId), so fall back to the
		// temp lookup.
		const channel =
			this.findChannelByChannelId(msg.channelId) ||
			this.findChannelByChannelIdInTemp(msg.channelId);
		if (!channel) return;

		const actions = channel.handleCommitmentSigned(msg);
		const hasError = actions.some((a) => a.type === ChannelActionType.ERROR);
		this.processActions(peerPubkey, channel, actions);
		this._promoteV2ChannelIfReady(peerPubkey, channel);

		// BOLT 2: After sending revoke_and_ack, send commitment_signed to commit
		// any pending updates on the remote's side. autoSignAndSendCommitment is a
		// no-op unless we actually owe a commitment (channel.needsCommitment()), so
		// this does not loop. Skip if handleCommitmentSigned returned an error, and
		// skip while a start_batch batch is mid-collection — the reply belongs
		// AFTER the whole batch (one logical update) has been verified and revoked.
		if (!hasError && channel.getChannelId() && !channel.isCollectingBatch()) {
			this.autoSignAndSendCommitment(channel.getChannelId()!);
			// Our revoke_and_ack may have been the last message the channel
			// needed before its close can be negotiated.
			this.maybeStartClosingNegotiation(peerPubkey, channel);
		}
	}

	private handleRevokeAndAck(peerPubkey: string, payload: Buffer): void {
		let msg: ReturnType<typeof decodeRevokeAndAckMessage>;
		try {
			msg = decodeRevokeAndAckMessage(payload);
		} catch (err) {
			this.failChannelForUndecodablePayload(
				peerPubkey,
				payload,
				'revoke_and_ack',
				err
			);
			return;
		}
		const channel = this.findChannelByChannelId(msg.channelId);
		if (!channel) return;

		// Watchtower: hand the revoked tx over before the revoke is applied, so
		// the tower backlog is on disk before the persist that records the
		// revocation. A crash in between leaves the row unrevoked and the peer
		// resends revoke_and_ack. A cache hit proves the secret belongs to a
		// commitment we signed, so the backup is valid even if the channel then
		// rejects the message. Nothing of the revoke is applied yet, so a
		// listener that re-enters acts as if it ran before the message arrived.
		// Earlier hand-offs that failed go first.
		const revChannelId = channel.getChannelId();
		if (revChannelId) {
			const revoked = channel.takeOwedWatchtowerBackups();
			for (const tx of channel.takeRevokedCommitmentTxs(
				msg.perCommitmentSecret
			)) {
				revoked.push({ perCommitmentSecret: msg.perCommitmentSecret, tx });
			}
			this._handOffRevokedCommitments(
				revChannelId,
				peerPubkey,
				channel,
				revoked
			);
		}

		const actions = channel.handleRevokeAndAck(msg);
		const hadError = actions.some((a) => a.type === ChannelActionType.ERROR);

		// Recovery outbox: the peer's revocation proves it holds every update we
		// sent and the commitment_signed that covered them, so BOLT 2 can never
		// ask us to retransmit them again. This mirrors channel.ts clearing its
		// in-memory _lastSentBatch on the same event, and is what keeps the
		// table bounded to roughly one commitment round per channel.
		//
		// The supersede is STAGED here rather than executed: processActions
		// folds it into the batch's persist request, so the row deletions
		// commit in the SAME transaction as the revoke's channel state. Deleted
		// eagerly, a persist failure (or a crash before the commit) would leave
		// disk holding pre-revoke state whose retransmission bytes are already
		// gone. Staging it before dispatch also keeps the original re-entrancy
		// property: the persist runs at the batch's leading PERSIST_STATE,
		// before any re-entrant dispatch can insert rows for messages the peer
		// has proven nothing about.
		if (!hadError && channel.getChannelId()) {
			this._pendingOutboxSupersede = {
				channelIdHex: channel.getChannelId()!.toString('hex'),
				messageTypes: [...SUPERSEDED_ON_REVOKE_MESSAGE_TYPES]
			};
		}

		this.processActions(peerPubkey, channel, actions);

		const channelId = channel.getChannelId();

		// This revoke_and_ack is what makes the removals it covers irrevocable:
		// it flips removalRemoteCommitted and drops the settled entries. A node
		// holding an upstream refund back until its DOWNSTREAM leg is terminally
		// failed has no other event to learn that from, so announce the round
		// rather than leave it to the next block (issue #623). Emitted after
		// processActions so the state the listener reads is the persisted one.
		if (!hadError && channelId) {
			this.emit('commitment:revoked', channelId);
		}

		// BOLT 2: After processing revoke_and_ack, an HTLC_FORWARDED event above may
		// have triggered a local fulfill/fail (setting needsCommitment). Send
		// commitment_signed to commit those updates on the remote's side.
		// autoSignAndSendCommitment is a no-op unless we owe a commitment, so this
		// does not loop.
		if (channelId) {
			this.autoSignAndSendCommitment(channelId);
		}
		// The peer's revoke_and_ack may have been the last message the channel
		// needed before its close can be negotiated.
		if (!hadError) {
			this.maybeStartClosingNegotiation(peerPubkey, channel);
		}
	}

	private handleUpdateFeeMsg(peerPubkey: string, payload: Buffer): void {
		let msg: ReturnType<typeof decodeUpdateFeeMessage>;
		try {
			msg = decodeUpdateFeeMessage(payload);
		} catch (err) {
			this.failChannelForUndecodablePayload(
				peerPubkey,
				payload,
				'update_fee',
				err
			);
			return;
		}
		const channel = this.findChannelByChannelId(msg.channelId);
		if (!channel) return;

		const actions = channel.handleUpdateFee(msg);
		this.processActions(peerPubkey, channel, actions);
	}

	private handleUpdateBlockheightMsg(
		peerPubkey: string,
		payload: Buffer
	): void {
		let msg: ReturnType<typeof decodeUpdateBlockheightMessage>;
		try {
			msg = decodeUpdateBlockheightMessage(payload);
		} catch (err) {
			this.failChannelForUndecodablePayload(
				peerPubkey,
				payload,
				'update_blockheight',
				err
			);
			return;
		}
		const channel = this.findChannelByChannelId(msg.channelId);
		if (!channel) return;

		const actions = channel.handleUpdateBlockheight(msg);
		this.processActions(peerPubkey, channel, actions);
	}

	/**
	 * A payload that failed to DECODE (wrong-length TLV, truncated record, a
	 * lying count) never reaches the handler whose content checks would
	 * wire-fail it; without this, the codec throw died in handleMessage's
	 * catch as a null-id local error. Every guarded message leads with a
	 * 32-byte id at offset 0: funding_created the temporary_channel_id;
	 * shutdown, closing_signed, funding_signed and commitment_signed the
	 * channel_id, which for a v2 open may still be temp-resident. So the
	 * channel can be identified and failed with a properly scoped wire
	 * error. The lookup chain mirrors isForeignChannelMessage, and the owner
	 * check is repeated here rather than relied on from the pre-screen:
	 * accept_channel2 is not in OWNED_CHANNEL_MESSAGES (its handler does its
	 * own owner check, which an undecodable payload never reaches), so a
	 * third party quoting someone else's id in garbage must be refused HERE
	 * or it could fail the victim's channel (issue 426).
	 */
	private failChannelForUndecodablePayload(
		peerPubkey: string,
		payload: Buffer,
		name: string,
		err: unknown
	): void {
		const detail = err instanceof Error ? err.message : String(err);
		const channelId =
			payload.length >= 32 ? Buffer.from(payload.subarray(0, 32)) : null;
		const channel = channelId
			? this.findChannelByChannelId(channelId) ||
			  this.findChannelByChannelIdInTemp(channelId) ||
			  this.findTempChannel(channelId)
			: null;
		if (!channel) {
			this.emit('error', channelId, `Undecodable ${name}: ${detail}`);
			return;
		}
		const owner = this.findPeerForChannel(channel);
		if (owner !== undefined && owner !== peerPubkey) {
			this.emit(
				'error',
				channelId,
				`Ignoring undecodable ${name} for a channel owned by another peer`
			);
			return;
		}
		this.processActions(
			peerPubkey,
			channel,
			channel.failFromMalformedPeerMessage(`Undecodable ${name}: ${detail}`)
		);
	}

	/**
	 * An undecodable closing_complete or closing_sig for a channel that is
	 * mid cooperative close. Unlike the other undecodable payloads this one
	 * does not fail the channel: nothing about the balances is in dispute,
	 * only the shape of the closing message, and the ERRORED path would
	 * broadcast our commitment over a disagreement the next reconnect can
	 * settle (channel_reestablish restarts the close from shutdown). The peer
	 * gets a BOLT 1 warning scoped to the channel and is disconnected; the
	 * channel keeps its closing state. The reason this exists is LND 0.21,
	 * which answers a taproot shutdown with closing_complete carrying its
	 * partial signatures in TLVs 5 to 7, including even type 6 (issue #1929).
	 *
	 * A channel in any other state, an unknown id and another peer's channel
	 * all take the usual path, with its ownership check.
	 */
	private refuseUndecodableClosingMessage(
		peerPubkey: string,
		payload: Buffer,
		name: string,
		err: unknown
	): void {
		const channelId =
			payload.length >= 32 ? Buffer.from(payload.subarray(0, 32)) : null;
		const channel = channelId ? this.findChannelByChannelId(channelId) : null;
		const state = channel?.getState();
		const owner = channel ? this.findPeerForChannel(channel) : undefined;
		if (
			!channel ||
			!channelId ||
			(state !== ChannelState.SHUTTING_DOWN &&
				state !== ChannelState.NEGOTIATING_CLOSING) ||
			(owner !== undefined && owner !== peerPubkey)
		) {
			this.failChannelForUndecodablePayload(peerPubkey, payload, name, err);
			return;
		}
		const detail = err instanceof Error ? err.message : String(err);
		const reason = `Undecodable ${name}: ${detail}`;
		const actions: ChannelAction[] = [
			{ type: ChannelActionType.ERROR, message: reason },
			{ type: ChannelActionType.DISCONNECT_PEER, reason }
		];
		if (canScopeWireError(channelId)) {
			actions.unshift({
				type: ChannelActionType.SEND_MESSAGE,
				messageType: MessageType.WARNING,
				payload: encodeErrorMessage({
					channelId,
					data: clampWireErrorData(reason)
				})
			});
		}
		this.processActions(peerPubkey, channel, actions);
	}

	/** How long the warning ahead of a DISCONNECT_PEER may take to leave. */
	private static readonly VIOLATION_WARNING_FLUSH_MS = 2_000;

	/**
	 * The DISCONNECT_PEER action: drop the connection after a warning, so the
	 * channel_reestablish on the next one restarts what the violation broke.
	 * With `recycle` the PeerManager dials the peer again on its backoff
	 * (recyclePeer); without it, the drop cancels any dial. A peer the
	 * PeerManager does not hold gets its messages through 'message:outbound'
	 * (see sendMessage), so the host that carries them is asked instead, and
	 * whether to dial again is the host's.
	 */
	private disconnectPeerForViolation(
		peerPubkey: string,
		reason: string,
		recycle = false
	): void {
		if (this.peerManager?.getPeer(peerPubkey)) {
			try {
				if (recycle) {
					this.peerManager.recyclePeer(
						peerPubkey,
						ChannelManager.VIOLATION_WARNING_FLUSH_MS
					);
				} else {
					this.peerManager.disconnectPeer(
						peerPubkey,
						ChannelManager.VIOLATION_WARNING_FLUSH_MS
					);
				}
			} catch {
				// Already gone, or the teardown raced: the warning and the local
				// error have run, and nothing after this action depends on it.
			}
			return;
		}
		this.emit('peer:disconnect-needed', peerPubkey, reason);
	}

	private handleShutdownMsg(peerPubkey: string, payload: Buffer): void {
		let msg: ReturnType<typeof decodeShutdownMessage>;
		try {
			msg = decodeShutdownMessage(payload, {
				customRecords: this.readsCustomRecords(payload)
			});
		} catch (err) {
			this.failChannelForUndecodablePayload(
				peerPubkey,
				payload,
				'shutdown',
				err
			);
			return;
		}
		const channel = this.findChannelByChannelId(msg.channelId);
		if (!channel) return;

		// Stamp the negotiation path BEFORE processing (handleShutdown's script
		// validation and re-send rules depend on it). Not on a channel held on
		// an adopted splice that can never confirm (issue #2248): it refuses
		// the shutdown and nothing of the channel is written.
		if (!channel.isFundingConflictHeld()) {
			channel.setSimpleClose(this.peerNegotiatedSimpleClose(peerPubkey));
		}

		// Derive default P2WPKH shutdown script from local funding pubkey
		const defaultScript = this.getDefaultShutdownScript();
		// A shutdown for a channel not already closing means the PEER initiated
		// the coop close (a reply to OUR shutdown arrives in SHUTTING_DOWN).
		const wasClosing =
			channel.getState() === ChannelState.SHUTTING_DOWN ||
			channel.getState() === ChannelState.NEGOTIATING_CLOSING;
		const actions = channel.handleShutdown(msg, defaultScript);
		this.processActions(peerPubkey, channel, actions);
		if (
			!wasClosing &&
			(channel.getState() === ChannelState.SHUTTING_DOWN ||
				channel.getState() === ChannelState.NEGOTIATING_CLOSING ||
				channel.getState() === ChannelState.CLOSED)
		) {
			this.emit('channel:pending-close', msg.channelId, 'remote');
		}

		// With anything still in flight the channel stays in SHUTTING_DOWN and
		// the negotiation starts from maybeStartClosingNegotiation instead.
		if (channel.getState() !== ChannelState.NEGOTIATING_CLOSING) return;
		this.startClosingNegotiation(peerPubkey, channel);
	}

	/**
	 * Our first move of a closing negotiation, for a channel that has just
	 * reached NEGOTIATING_CLOSING or resumes there after a reestablish.
	 */
	private startClosingNegotiation(peerPubkey: string, channel: Channel): void {
		// A channel held on an adopted splice that can never confirm (issue
		// #2248) signs no close: not proposed at all, on a shutdown exchange
		// that crossed the hold or on a reconnect.
		if (channel.isFundingConflictHeld()) return;
		if (channel.isSimpleClose()) {
			// option_simple_close: BOTH sides SHOULD send closing_complete.
			this.startSimpleClose(peerPubkey, channel);
			return;
		}

		// BOLT 2: opener must send first closing_signed after both shutdowns exchanged
		if (channel.getRole() === ChannelRole.OPENER) {
			this.applyClosingFeerate(channel);
			const closingActions = channel.proposeClosingFee((feeSatoshis: bigint) =>
				this.signClosingTx(channel, feeSatoshis)
			);
			this.processActions(peerPubkey, channel, closingActions);
		}
	}

	/**
	 * Start the closing negotiation of a channel that was waiting in
	 * SHUTTING_DOWN for its last HTLC, the moment it is empty (issue #1307).
	 *
	 * The shutdown exchange only starts the negotiation when it finds the
	 * channel already empty. Otherwise the channel becomes empty at the end of
	 * a commitment round, on a revoke_and_ack we receive or one we send, and
	 * nothing else would ever look again: the close sat in SHUTTING_DOWN until
	 * a reconnect retransmitted the shutdowns or the stuck-channel timer
	 * force closed it. Called after both messages, once any signature we owe
	 * has gone out. On the wire our revoke_and_ack precedes the proposal, so
	 * the peer is empty too by the time it reads it.
	 */
	private maybeStartClosingNegotiation(
		peerPubkey: string,
		channel: Channel
	): void {
		if (!channel.beginClosingNegotiationIfReady()) return;
		this.processActions(peerPubkey, channel, [
			{ type: ChannelActionType.PERSIST_STATE }
		]);
		this.startClosingNegotiation(peerPubkey, channel);
	}

	private getDefaultShutdownScript(): Buffer {
		// Prefer the wallet-owned destination (same script force-close sweeps use)
		// so cooperative-close payouts land at a regular wallet address rather than
		// at P2WPKH(funding_pubkey) — which reuses the funding key and previously
		// left funds stranded at an address the wallet doesn't watch. Only use it
		// if it is a valid standard shutdown script.
		if (
			this._walletDestinationScript &&
			isValidShutdownScript(this._walletDestinationScript, true)
		) {
			return this._walletDestinationScript;
		}
		const pubkey = this.config.localBasepoints.fundingPubkey;
		// Fallback (no wallet script configured): P2WPKH output script OP_0 <20-byte-hash>
		return bitcoin.payments.p2wpkh({ pubkey }).output!;
	}

	private handleClosingSignedMsg(peerPubkey: string, payload: Buffer): void {
		let msg: ReturnType<typeof decodeClosingSignedMessage>;
		try {
			msg = decodeClosingSignedMessage(payload);
		} catch (err) {
			this.failChannelForUndecodablePayload(
				peerPubkey,
				payload,
				'closing_signed',
				err
			);
			return;
		}
		const channel = this.findChannelByChannelId(msg.channelId);
		if (!channel) return;

		// Responder side: the acceptable-fee range is initialized lazily on the
		// first closing_signed, so the live feerate must be in place first.
		this.applyClosingFeerate(channel);
		const actions = channel.handleClosingSigned(
			msg,
			(feeSatoshis: bigint) => this.signClosingTx(channel, feeSatoshis),
			// Gate the CLOSED transition on a valid peer signature over the agreed tx,
			// so a bad-sig fee-echo cannot close the channel + tear down the funding
			// watch (which would leave a later revoked broadcast unpunished).
			(feeSatoshis: bigint, signature: Buffer) =>
				this.verifyPeerClosingSig(channel, feeSatoshis, signature)
		);

		// On agreement, verify the peer's closing signature and broadcast the
		// mutual-close ourselves rather than trusting the peer to do it (BOLT 2).
		const agreed = actions.some(
			(a) => a.type === ChannelActionType.CHANNEL_CLOSED
		);
		if (agreed) {
			// Taproot channels carry the peer's MuSig2 partial in TLV 6; the fixed
			// ECDSA field is zeroed. agreed=true implies the channel already
			// validated the right one is present.
			const theirSig = isTaprootChannel(channel.getFullState().channelType)
				? msg.partialSignature!
				: msg.signature;
			const closeTx = this.buildSignedMutualCloseTx(
				channel,
				msg.feeSatoshis,
				theirSig
			);
			if (closeTx) {
				// Persist the signed close tx BEFORE processActions emits channel:closed
				// (which triggers persistChannel upstream) so a restart in the
				// pre-confirmation window can rebroadcast it and keep the funding watch.
				channel.recordCooperativeCloseTx(
					Buffer.from(closeTx).toString('hex'),
					channel.getFullState().role === ChannelRole.OPENER
						? msg.feeSatoshis
						: 0n
				);
				// An asset channel's close is written, with the provider's payload
				// for it, before the transaction leaves.
				if (
					channel.getFullState().externalClose ||
					channel.getFullState().auxiliaryState
				) {
					actions.unshift(
						{ type: ChannelActionType.PERSIST_STATE },
						{ type: ChannelActionType.BROADCAST_TX, tx: closeTx }
					);
				} else {
					this.emit('broadcast:tx', closeTx);
				}
				this.processActions(peerPubkey, channel, actions);
			} else {
				// Defense in depth: handleClosingSigned already gated CLOSED on a valid
				// sig, so we should not reach here — but if the close tx can't be built,
				// do NOT process CHANNEL_CLOSED (keep the channel + funding watch alive).
				// The channel committed CLOSED internally before the build ran, so a
				// bare filter would strand it falsely CLOSED with nothing broadcast:
				// no rebroadcast, no force-close route, and a restart would persist
				// the lie. Roll it back to NEGOTIATING_CLOSING and persist THAT, so
				// every recovery path (retry, reconnect with fresh session, operator
				// force close) stays open.
				channel.markNegotiatingClosing();
				this.emit(
					'error',
					msg.channelId,
					'Coop-close: peer closing signature failed to verify'
				);
				this.processActions(peerPubkey, channel, [
					{ type: ChannelActionType.PERSIST_STATE },
					...actions.filter((a) => a.type !== ChannelActionType.CHANNEL_CLOSED)
				]);
			}
		} else {
			this.processActions(peerPubkey, channel, actions);
		}
	}

	/**
	 * Verify a peer's cooperative-close signature over the closing tx built at the
	 * given fee (same tx we would broadcast). Used to gate the CLOSED transition so a
	 * bad-sig fee-echo cannot force close + funding-watch teardown.
	 */
	private verifyPeerClosingSig(
		channel: Channel,
		feeSatoshis: bigint,
		theirSig: Buffer
	): boolean {
		// An asset channel: the session the signature is judged over is built
		// first and on its own. That it could not be built is this node's
		// failure, its provider's refusal, and is thrown to the channel under
		// the typed error. Only a signature that does not verify over a
		// session that was built is the peer's.
		let assetSession: ITaprootClosingCache | null | undefined;
		const assetState = channel.getFullState();
		if (assetState.auxiliaryState) {
			try {
				assetSession = this.getOrCreateTaprootClosingSession(
					channel,
					feeSatoshis
				);
			} catch (err) {
				throw auxiliaryProviderError(assetState, 'a cooperative close', err);
			}
		}
		try {
			if (isTaprootChannel(channel.getFullState().channelType)) {
				const cache =
					assetSession !== undefined
						? assetSession
						: this.getOrCreateTaprootClosingSession(channel, feeSatoshis);
				if (!cache) return false;
				const remoteNonce = channel.getClosingNonces().remote;
				if (!remoteNonce) return false;
				return verifyPartialCommitmentSig(
					cache.session as SessionKey,
					theirSig,
					channel.getFullState().remoteBasepoints!.fundingPubkey,
					remoteNonce
				);
			}
			return (
				this.buildVerifiedLegacyCloseTx(channel, feeSatoshis, theirSig) !== null
			);
		} catch {
			return false;
		}
	}

	/**
	 * Build the legacy (non-taproot) closing tx VARIANT the peer's signature
	 * actually covers, or null if it covers neither. BOLT 2 permits the signer
	 * to eliminate its OWN output from the closing transaction, so a valid
	 * signature may be over the canonical two-output tx or over the tx with
	 * the peer's output removed (its value donated to fees); a verifier pinned
	 * to the canonical variant falsely rejects the second, and this PR made
	 * that rejection fatal. Our own output is present in both variants.
	 */
	private buildVerifiedLegacyCloseTx(
		channel: Channel,
		feeSatoshis: bigint,
		theirSig: Buffer
	): {
		tx: import('bitcoinjs-lib').Transaction;
		witnessScript: Buffer;
		fundingSatoshis: bigint;
		localFundingPubkey: Buffer;
		remoteFundingPubkey: Buffer;
	} | null {
		const signer = this.signerFor(channel, false);
		const covers = (
			built: ReturnType<ChannelManager['buildClosingTxAndScript']>
		): boolean =>
			signer.verifyCommitmentSig(
				built.tx,
				theirSig,
				built.remoteFundingPubkey,
				built.witnessScript,
				Number(built.fundingSatoshis)
			);
		const canonical = this.buildClosingTxAndScript(channel, feeSatoshis);
		if (covers(canonical)) return canonical;
		// The eliminated variant only differs when the remote output survived
		// the dust filter in the canonical build.
		if (canonical.tx.outs.length < 2) return null;
		const eliminated = this.buildClosingTxAndScript(channel, feeSatoshis, true);
		return covers(eliminated) ? eliminated : null;
	}

	private buildClosingTxAndScript(
		channel: Channel,
		feeSatoshis: bigint,
		omitRemoteOutput = false
	): {
		tx: import('bitcoinjs-lib').Transaction;
		witnessScript: Buffer;
		fundingSatoshis: bigint;
		localFundingPubkey: Buffer;
		remoteFundingPubkey: Buffer;
		/** An asset channel: the provider's payload for this transaction. */
		auxiliaryCloseData?: Buffer;
	} {
		const { buildClosingTx } = require('../chain/closing');
		const { createFundingScript } = require('../script/funding');

		const state = channel.getFullState();
		const localBalanceSat = state.localBalanceMsat / 1000n;
		const remoteBalanceSat = state.remoteBalanceMsat / 1000n;

		// Fee deducted from opener's balance
		const localIsOpener = state.role === ChannelRole.OPENER;
		const localAmount = localIsOpener
			? localBalanceSat - feeSatoshis
			: localBalanceSat;
		// BOLT 2 lets the signer eliminate its OWN output (value to fees);
		// forcing the amount to zero drops it through the dust filter below.
		const remoteAmount = omitRemoteOutput
			? 0n
			: localIsOpener
			? remoteBalanceSat
			: remoteBalanceSat - feeSatoshis;

		const { tx, outputMap } = buildClosingTx({
			fundingTxid: state.fundingTxid!.toString('hex'),
			fundingOutputIndex: state.fundingOutputIndex!,
			fundingAmount: state.fundingSatoshis,
			localScriptPubkey: state.localShutdownScript!,
			remoteScriptPubkey: state.remoteShutdownScript!,
			localAmount,
			remoteAmount,
			feeAmount: feeSatoshis,
			localDustLimit: state.localConfig.dustLimitSatoshis,
			remoteDustLimit: state.remoteConfig.dustLimitSatoshis,
			// LND builds the taproot coop-close tx RBF-signalled; the sequence
			// is part of the MuSig2 sighash, so it must match exactly.
			sequence: isTaprootChannel(state.channelType) ? 0xfffffffd : 0xffffffff
		});

		// An asset channel: its provider lays the asset outputs over the
		// payouts before anything is signed or verified. Nothing is touched
		// for any other channel. Which output is whose comes from the
		// builder's own map, never from a search for a script.
		const auxiliaryCloseData = applyAuxiliaryClose(
			state,
			tx,
			feeSatoshis,
			outputMap
		);

		const { witnessScript } = createFundingScript(
			state.localBasepoints.fundingPubkey,
			state.remoteBasepoints!.fundingPubkey
		);

		return {
			tx,
			witnessScript,
			fundingSatoshis: state.fundingSatoshis,
			localFundingPubkey: state.localBasepoints.fundingPubkey,
			remoteFundingPubkey: state.remoteBasepoints!.fundingPubkey,
			...(auxiliaryCloseData ? { auxiliaryCloseData } : {})
		};
	}

	private signClosingTx(channel: Channel, feeSatoshis: bigint): Buffer {
		if (isTaprootChannel(channel.getFullState().channelType)) {
			return this.signTaprootClosingPartial(channel, feeSatoshis);
		}
		const { tx, witnessScript, fundingSatoshis } = this.buildClosingTxAndScript(
			channel,
			feeSatoshis
		);
		channel.recordExternalCloseCandidate(
			tx.toHex(),
			channel.getFullState().role === ChannelRole.OPENER ? feeSatoshis : 0n
		);
		const signer = this.signerFor(channel, false);
		return signer.signClosingTx(tx, witnessScript, Number(fundingSatoshis));
	}

	// ─────────────── taproot cooperative close (MuSig2) ───────────────

	/**
	 * Get (or build) the MuSig2 signing session for the taproot closing tx at
	 * the given fee. The cache lives on the channel, which clears it whenever
	 * the closing nonces refresh (shutdown (re)transmission). Returns null when
	 * the nonce exchange hasn't completed — the caller treats that as
	 * "cannot sign/verify yet", never as a fallback to ECDSA.
	 *
	 * NONCE SAFETY: one closing session ever signs ONE sighash. If we already
	 * produced a partial in this session, a request at a DIFFERENT fee is
	 * refused (returns null) — a second sighash under the same nonce would leak
	 * the funding key.
	 */
	private getOrCreateTaprootClosingSession(
		channel: Channel,
		feeSatoshis: bigint
	): ITaprootClosingCache | null {
		const cached = channel.getTaprootClosingCache();
		if (cached && cached.feeSatoshis === feeSatoshis) return cached;
		if (cached && cached.ourPartialSig) return null;

		const nonces = channel.getClosingNonces();
		if (!nonces.local || !nonces.remote) return null;

		const state = channel.getFullState();
		if (!state.remoteBasepoints) return null;
		const { tx, fundingSatoshis, auxiliaryCloseData } =
			this.buildClosingTxAndScript(channel, feeSatoshis);
		// An asset channel's funding key commits to its asset root, and the
		// close spends that key.
		const { p2trOutput } = createTaprootFundingScript(
			state.localBasepoints.fundingPubkey,
			state.remoteBasepoints.fundingPubkey,
			undefined,
			state.fundingTaprootMerkleRoot
		);
		const sighash = taprootCommitmentSighash(
			tx,
			p2trOutput,
			Number(fundingSatoshis)
		);
		const session = startCommitmentSigningSession(
			sighash,
			state.localBasepoints.fundingPubkey,
			state.remoteBasepoints.fundingPubkey,
			nonces.local,
			nonces.remote,
			state.fundingTaprootMerkleRoot
		);
		const cache: ITaprootClosingCache = {
			feeSatoshis,
			session,
			tx,
			ourPartialSig: null,
			...(auxiliaryCloseData ? { auxiliaryCloseData } : {})
		};
		channel.setTaprootClosingCache(cache);
		return cache;
	}

	/**
	 * Produce our 32-byte MuSig2 partial over the closing tx at the given fee.
	 * Idempotent per closing session: the partial is cached and the secret
	 * nonce is consumed exactly once (the musig library purges it after one
	 * partialSign, and the channel's sign-once latch prevents re-entry).
	 */
	private signTaprootClosingPartial(
		channel: Channel,
		feeSatoshis: bigint
	): Buffer {
		const cache = this.getOrCreateTaprootClosingSession(channel, feeSatoshis);
		if (!cache) {
			throw new Error(
				'Taproot closing session unavailable (nonce exchange incomplete or nonce already used at another fee)'
			);
		}
		if (cache.ourPartialSig) return cache.ourPartialSig;
		channel.recordExternalCloseCandidate(
			cache.tx.toHex(),
			channel.getFullState().role === ChannelRole.OPENER ? feeSatoshis : 0n
		);
		// An asset channel: the provider's payload for the transaction is
		// kept from the moment a signature of ours can exist for it.
		if (cache.auxiliaryCloseData) {
			channel.recordAuxiliaryCloseCandidate(
				cache.tx.getId(),
				cache.auxiliaryCloseData
			);
		}
		const nonces = channel.getClosingNonces();
		const signer = this.signerFor(channel, false);
		const partial = signer.signCommitmentPartial(
			cache.session as SessionKey,
			nonces.local!
		);
		cache.ourPartialSig = partial;
		return partial;
	}

	/**
	 * Build the fully-signed mutual-close transaction at the agreed fee, AFTER
	 * verifying the counterparty's closing signature. Returns the serialized tx
	 * to broadcast, or null if their signature does not verify. Previously the
	 * coop-close path reached agreement on fee alone, marked the channel CLOSED,
	 * and relied entirely on the peer to broadcast a valid close — a peer that
	 * echoed the fee with a garbage signature (or never broadcast) left funds in
	 * limbo. We now validate their signature and broadcast the close ourselves.
	 */
	private buildSignedMutualCloseTx(
		channel: Channel,
		feeSatoshis: bigint,
		theirSig: Buffer
	): Buffer | null {
		// Whole-body guard like buildSignedSimpleMutualCloseTx: the taproot
		// path verifies a peer-supplied MuSig2 partial, and garbage bytes make
		// the musig library throw rather than return false (issue 415). A null
		// keeps the channel + funding watch alive at the caller.
		try {
			if (isTaprootChannel(channel.getFullState().channelType)) {
				return this.buildSignedTaprootMutualCloseTx(
					channel,
					feeSatoshis,
					theirSig
				);
			}
			// Sign and broadcast the VARIANT the peer's signature covers (the
			// canonical tx or the one with the peer's own output eliminated);
			// signing the canonical tx against an eliminated-variant signature
			// would assemble an unbroadcastable witness.
			const built = this.buildVerifiedLegacyCloseTx(
				channel,
				feeSatoshis,
				theirSig
			);
			if (!built) {
				return null;
			}
			const signer = this.signerFor(channel, false);
			const ourSig = signer.signClosingTx(
				built.tx,
				built.witnessScript,
				Number(built.fundingSatoshis)
			);
			built.tx.setWitness(
				0,
				ChannelSigner.buildFundingWitness(
					ourSig,
					theirSig,
					built.localFundingPubkey,
					built.remoteFundingPubkey,
					built.witnessScript
				)
			);
			return built.tx.toBuffer();
		} catch {
			return null;
		}
	}

	/**
	 * Taproot mutual close: aggregate our cached partial with the peer's into
	 * the final 64-byte key-spend witness. NEVER signs here — our partial must
	 * already exist in the session cache (made once via signClosingTx); a
	 * missing partial is an internal-ordering error and returns null (the
	 * caller keeps the channel + funding watch alive). Belt-and-braces: the
	 * aggregated signature is verified against the funding output key before
	 * the tx is released for broadcast (mirrors the force-close aggregation
	 * pattern).
	 */
	private buildSignedTaprootMutualCloseTx(
		channel: Channel,
		feeSatoshis: bigint,
		theirPartialSig: Buffer
	): Buffer | null {
		const cache = channel.getTaprootClosingCache();
		if (!cache || cache.feeSatoshis !== feeSatoshis || !cache.ourPartialSig) {
			return null;
		}
		const state = channel.getFullState();
		if (!state.remoteBasepoints) return null;
		const remoteNonce = channel.getClosingNonces().remote;
		if (!remoteNonce) return null;

		// Defense in depth: re-verify the peer's partial against the session
		// even though handleClosingSigned already gated CLOSED on it.
		if (
			!verifyPartialCommitmentSig(
				cache.session as SessionKey,
				theirPartialSig,
				state.remoteBasepoints.fundingPubkey,
				remoteNonce
			)
		) {
			return null;
		}

		const finalSig = aggregateCommitmentSig(
			cache.session as SessionKey,
			cache.ourPartialSig,
			theirPartialSig
		);

		const { p2trOutput, outputKey } = createTaprootFundingScript(
			state.localBasepoints.fundingPubkey,
			state.remoteBasepoints.fundingPubkey,
			undefined,
			state.fundingTaprootMerkleRoot
		);
		const sighash = taprootCommitmentSighash(
			cache.tx,
			p2trOutput,
			Number(state.fundingSatoshis)
		);
		if (!ecc.verifySchnorr(sighash, outputKey, finalSig)) {
			return null;
		}

		cache.tx.setWitness(0, buildTaprootKeySpendWitness(finalSig));
		return cache.tx.toBuffer();
	}

	// ─────────────── option_simple_close ───────────────

	/**
	 * Kick off (or restart) the simple-close signing flow: send our
	 * closing_complete as closer. Both sides do this independently; each
	 * side's fee comes out of its own output. Skipped when our balance can't
	 * cover a relayable fee — we then simply act as closee for the peer's
	 * closing_complete.
	 */
	/**
	 * Inject the live closing feerate (when a provider is configured) so the
	 * closing fee is priced for the CURRENT chain, not the channel's
	 * commitment feerate (pinned to the 253 sat/kw floor on anchors).
	 */
	private applyClosingFeerate(channel: Channel): void {
		const rate = this.config.getClosingFeeratePerKw?.();
		if (rate !== undefined && rate > 0) {
			channel.setClosingFeeratePerKw(rate);
		}
	}

	private startSimpleClose(peerPubkey: string, channel: Channel): void {
		const { estimateSimpleCloseFee } = require('../chain/closing');
		this.applyClosingFeerate(channel);
		const state = channel.getFullState();
		const localScript = state.localShutdownScript;
		const remoteScript = state.remoteShutdownScript;
		if (!localScript || localScript.length === 0 || !remoteScript) return;

		const feeratePerKw = channel.getClosingFeeratePerKw();
		const fee: bigint = estimateSimpleCloseFee(
			feeratePerKw,
			localScript.length,
			remoteScript.length
		);
		const localSat = state.localBalanceMsat / 1000n;
		if (localSat < fee) {
			// Nothing (or not enough) at stake on our side to pay for a close tx;
			// wait for the peer's closing_complete instead.
			return;
		}

		const actions = channel.sendClosingComplete(
			fee,
			0,
			(variant, feeSatoshis, locktime, closerScript, closeeScript) =>
				this.signSimpleClosingTx(
					channel,
					variant,
					feeSatoshis,
					locktime,
					true,
					closerScript,
					closeeScript
				)
		);
		this.processActions(peerPubkey, channel, actions);
	}

	/**
	 * Build the simple-close tx + funding witness data for one signature
	 * variant. Unlike the legacy builder (opener pays), the CLOSER pays the
	 * whole fee — closerIsLocal maps our/their balances onto closer/closee.
	 */
	private buildSimpleClosingTxAndScript(
		channel: Channel,
		variant: ClosingSigVariant,
		feeSatoshis: bigint,
		locktime: number,
		closerIsLocal: boolean,
		closerScript: Buffer,
		closeeScript: Buffer
	): {
		tx: import('bitcoinjs-lib').Transaction;
		witnessScript: Buffer;
		fundingSatoshis: bigint;
		localFundingPubkey: Buffer;
		remoteFundingPubkey: Buffer;
	} {
		const { buildSimpleClosingTx } = require('../chain/closing');
		const { createFundingScript } = require('../script/funding');

		const state = channel.getFullState();
		const localBalanceSat = state.localBalanceMsat / 1000n;
		const remoteBalanceSat = state.remoteBalanceMsat / 1000n;

		const { tx } = buildSimpleClosingTx({
			fundingTxid: state.fundingTxid!.toString('hex'),
			fundingOutputIndex: state.fundingOutputIndex!,
			closerScriptPubkey: closerScript,
			closeeScriptPubkey: closeeScript,
			closerAmount: closerIsLocal ? localBalanceSat : remoteBalanceSat,
			closeeAmount: closerIsLocal ? remoteBalanceSat : localBalanceSat,
			feeSatoshis,
			locktime,
			variant: variant as number
		});

		const { witnessScript } = createFundingScript(
			state.localBasepoints.fundingPubkey,
			state.remoteBasepoints!.fundingPubkey
		);

		return {
			tx,
			witnessScript,
			fundingSatoshis: state.fundingSatoshis,
			localFundingPubkey: state.localBasepoints.fundingPubkey,
			remoteFundingPubkey: state.remoteBasepoints!.fundingPubkey
		};
	}

	private signSimpleClosingTx(
		channel: Channel,
		variant: ClosingSigVariant,
		feeSatoshis: bigint,
		locktime: number,
		closerIsLocal: boolean,
		closerScript: Buffer,
		closeeScript: Buffer
	): Buffer {
		const { tx, witnessScript, fundingSatoshis } =
			this.buildSimpleClosingTxAndScript(
				channel,
				variant,
				feeSatoshis,
				locktime,
				closerIsLocal,
				closerScript,
				closeeScript
			);
		channel.recordExternalCloseCandidate(
			tx.toHex(),
			closerIsLocal ? feeSatoshis : 0n
		);
		const signer = this.signerFor(channel, false);
		return signer.signClosingTx(tx, witnessScript, Number(fundingSatoshis));
	}

	/**
	 * Verify the peer's signature over the simple-close tx we would broadcast.
	 * Gates every CLOSED transition in the simple-close flow (same posture as
	 * verifyPeerClosingSig on the legacy path).
	 */
	private verifyPeerSimpleClosingSig(
		channel: Channel,
		variant: ClosingSigVariant,
		feeSatoshis: bigint,
		locktime: number,
		closerIsLocal: boolean,
		closerScript: Buffer,
		closeeScript: Buffer,
		theirSig: Buffer
	): boolean {
		try {
			const { tx, witnessScript, fundingSatoshis, remoteFundingPubkey } =
				this.buildSimpleClosingTxAndScript(
					channel,
					variant,
					feeSatoshis,
					locktime,
					closerIsLocal,
					closerScript,
					closeeScript
				);
			const signer = this.signerFor(channel, false);
			return signer.verifyCommitmentSig(
				tx,
				theirSig,
				remoteFundingPubkey,
				witnessScript,
				Number(fundingSatoshis)
			);
		} catch {
			return false;
		}
	}

	/**
	 * Build the fully-signed simple-close tx (after re-verifying the peer's
	 * signature) for broadcast. Returns null if their signature does not verify
	 * — defense in depth behind the state machine's own verify gate, mirroring
	 * buildSignedMutualCloseTx on the legacy path.
	 */
	private buildSignedSimpleMutualCloseTx(
		channel: Channel,
		variant: ClosingSigVariant,
		feeSatoshis: bigint,
		locktime: number,
		closerIsLocal: boolean,
		closerScript: Buffer,
		closeeScript: Buffer,
		theirSig: Buffer
	): Buffer | null {
		try {
			const {
				tx,
				witnessScript,
				fundingSatoshis,
				localFundingPubkey,
				remoteFundingPubkey
			} = this.buildSimpleClosingTxAndScript(
				channel,
				variant,
				feeSatoshis,
				locktime,
				closerIsLocal,
				closerScript,
				closeeScript
			);
			const signer = this.signerFor(channel, false);
			const ourSig = signer.signClosingTx(
				tx,
				witnessScript,
				Number(fundingSatoshis)
			);
			if (
				!signer.verifyCommitmentSig(
					tx,
					theirSig,
					remoteFundingPubkey,
					witnessScript,
					Number(fundingSatoshis)
				)
			) {
				return null;
			}
			tx.setWitness(
				0,
				ChannelSigner.buildFundingWitness(
					ourSig,
					theirSig,
					localFundingPubkey,
					remoteFundingPubkey,
					witnessScript
				)
			);
			return tx.toBuffer();
		} catch {
			return null;
		}
	}

	/** Extract the single (variant, sig) pair from a simple-close message. */
	private static singleClosingSig(
		msg: IClosingCompleteMessage
	): { variant: ClosingSigVariant; sig: Buffer } | null {
		const sigs: Array<{ variant: ClosingSigVariant; sig: Buffer }> = [];
		if (msg.closerOutputOnlySig) {
			sigs.push({
				variant: ClosingSigVariant.CLOSER_OUTPUT_ONLY,
				sig: msg.closerOutputOnlySig
			});
		}
		if (msg.closeeOutputOnlySig) {
			sigs.push({
				variant: ClosingSigVariant.CLOSEE_OUTPUT_ONLY,
				sig: msg.closeeOutputOnlySig
			});
		}
		if (msg.closerAndCloseeSig) {
			sigs.push({
				variant: ClosingSigVariant.CLOSER_AND_CLOSEE,
				sig: msg.closerAndCloseeSig
			});
		}
		return sigs.length === 1 ? sigs[0] : null;
	}

	/**
	 * closing_complete from the peer: we are the CLOSEE. On success the channel
	 * emits closing_sig + CHANNEL_CLOSED; we then broadcast the peer's close tx
	 * ourselves (never trusting the peer to broadcast), with the same
	 * defense-in-depth CHANNEL_CLOSED strip as the legacy path.
	 */
	private handleClosingCompleteMsg(peerPubkey: string, payload: Buffer): void {
		let msg: ReturnType<typeof decodeClosingCompleteMessage>;
		try {
			msg = decodeClosingCompleteMessage(payload);
		} catch (err) {
			this.refuseUndecodableClosingMessage(
				peerPubkey,
				payload,
				'closing_complete',
				err
			);
			return;
		}
		const channel = this.findChannelByChannelId(msg.channelId);
		if (!channel) return;

		const actions = channel.handleClosingComplete(
			msg,
			(variant, feeSatoshis, locktime, closerScript, closeeScript, sig) =>
				this.verifyPeerSimpleClosingSig(
					channel,
					variant,
					feeSatoshis,
					locktime,
					false,
					closerScript,
					closeeScript,
					sig
				),
			(variant, feeSatoshis, locktime, closerScript, closeeScript) =>
				this.signSimpleClosingTx(
					channel,
					variant,
					feeSatoshis,
					locktime,
					false,
					closerScript,
					closeeScript
				)
		);

		// Success is signalled by the closing_sig reply (present even in the
		// concurrent-close race where the channel is already CLOSED and no
		// CHANNEL_CLOSED action is re-emitted). Recover the signed variant from it.
		const replyAction = actions.find(
			(a) =>
				a.type === ChannelActionType.SEND_MESSAGE &&
				(a as { messageType: MessageType }).messageType ===
					MessageType.CLOSING_SIG
		) as { payload: Buffer } | undefined;
		if (!replyAction) {
			this.processActions(peerPubkey, channel, actions);
			return;
		}
		const reply = replyAction
			? decodeClosingSigMessage(replyAction.payload)
			: null;
		const chosen = reply ? ChannelManager.singleClosingSig(reply) : null;
		const theirSig = chosen
			? {
					[ClosingSigVariant.CLOSER_OUTPUT_ONLY]: msg.closerOutputOnlySig,
					[ClosingSigVariant.CLOSEE_OUTPUT_ONLY]: msg.closeeOutputOnlySig,
					[ClosingSigVariant.CLOSER_AND_CLOSEE]: msg.closerAndCloseeSig
			  }[chosen.variant]
			: undefined;

		const closeTx =
			chosen && theirSig
				? this.buildSignedSimpleMutualCloseTx(
						channel,
						chosen.variant,
						msg.feeSatoshis,
						msg.locktime,
						false,
						msg.closerScriptPubkey,
						msg.closeeScriptPubkey,
						theirSig
				  )
				: null;
		if (closeTx) {
			channel.recordCooperativeCloseTx(
				Buffer.from(closeTx).toString('hex'),
				0n
			);
			if (channel.getFullState().externalClose) {
				actions.unshift(
					{ type: ChannelActionType.PERSIST_STATE },
					{ type: ChannelActionType.BROADCAST_TX, tx: closeTx }
				);
			} else {
				this.emit('broadcast:tx', closeTx);
			}
			this.processActions(peerPubkey, channel, actions);
		} else {
			// Defense in depth: the state machine verified the sig already, so we
			// should not get here — but never process CHANNEL_CLOSED (funding-watch
			// teardown) without a broadcastable, verified close tx.
			this.emit(
				'error',
				msg.channelId,
				'Simple close: failed to build verified closing tx'
			);
			this.processActions(
				peerPubkey,
				channel,
				actions.filter((a) => a.type !== ChannelActionType.CHANNEL_CLOSED)
			);
		}
	}

	/**
	 * closing_sig from the peer: we are the CLOSER; broadcast our close tx.
	 */
	private handleClosingSigMsg(peerPubkey: string, payload: Buffer): void {
		let msg: ReturnType<typeof decodeClosingSigMessage>;
		try {
			msg = decodeClosingSigMessage(payload);
		} catch (err) {
			this.refuseUndecodableClosingMessage(
				peerPubkey,
				payload,
				'closing_sig',
				err
			);
			return;
		}
		const channel = this.findChannelByChannelId(msg.channelId);
		if (!channel) return;

		const actions = channel.handleClosingSig(
			msg,
			(variant, feeSatoshis, locktime, closerScript, closeeScript, sig) =>
				this.verifyPeerSimpleClosingSig(
					channel,
					variant,
					feeSatoshis,
					locktime,
					true,
					closerScript,
					closeeScript,
					sig
				)
		);

		// Success = no ERROR action (the concurrent-close race succeeds with an
		// empty action list: already CLOSED, but our alternative tx broadcasts).
		const failed = actions.some((a) => a.type === ChannelActionType.ERROR);
		if (failed) {
			this.processActions(peerPubkey, channel, actions);
			return;
		}

		const chosen = ChannelManager.singleClosingSig(msg);
		const closeTx = chosen
			? this.buildSignedSimpleMutualCloseTx(
					channel,
					chosen.variant,
					msg.feeSatoshis,
					msg.locktime,
					true,
					msg.closerScriptPubkey,
					msg.closeeScriptPubkey,
					chosen.sig
			  )
			: null;
		if (closeTx) {
			channel.recordCooperativeCloseTx(
				Buffer.from(closeTx).toString('hex'),
				msg.feeSatoshis
			);
			if (channel.getFullState().externalClose) {
				actions.unshift(
					{ type: ChannelActionType.PERSIST_STATE },
					{ type: ChannelActionType.BROADCAST_TX, tx: closeTx }
				);
			} else {
				this.emit('broadcast:tx', closeTx);
			}
			this.processActions(peerPubkey, channel, actions);
		} else {
			this.emit(
				'error',
				msg.channelId,
				'Simple close: failed to build verified closing tx'
			);
			this.processActions(
				peerPubkey,
				channel,
				actions.filter((a) => a.type !== ChannelActionType.CHANNEL_CLOSED)
			);
		}
	}

	/**
	 * RBF entry: bump our simple-close fee (option_simple_close only). Callable
	 * once the previous closing_complete round was answered.
	 */
	bumpCloseFee(channelId: Buffer, feeSatoshis: bigint): ChannelResult {
		const idHex = channelId.toString('hex');
		const channel = this.channels.get(idHex);
		if (!channel) {
			const error = `Channel not found: ${idHex}`;
			this.emit('error', channelId, error);
			return { ok: false, actions: [], error };
		}
		const peerPubkey = this.channelPeers.get(idHex);
		if (!peerPubkey) {
			const error = `Peer not found for channel: ${idHex}`;
			this.emit('error', channelId, error);
			return { ok: false, actions: [], error };
		}

		const actions = channel.bumpClosingFee(
			feeSatoshis,
			0,
			(variant, fee, locktime, closerScript, closeeScript) =>
				this.signSimpleClosingTx(
					channel,
					variant,
					fee,
					locktime,
					true,
					closerScript,
					closeeScript
				)
		);
		this.processActions(peerPubkey, channel, actions);
		const errorAction = actions.find((a) => a.type === ChannelActionType.ERROR);
		if (errorAction) {
			return {
				ok: false,
				actions,
				...refusalFields(errorAction as IErrorAction)
			};
		}
		return { ok: true, actions };
	}

	/**
	 * Propose initial closing fee on a channel (opener-side).
	 */
	proposeClosingFee(channelId: Buffer, signature: Buffer): ChannelResult {
		const idHex = channelId.toString('hex');
		const channel = this.channels.get(idHex);
		if (!channel) {
			const error = `Channel not found: ${idHex}`;
			this.emit('error', channelId, error);
			return { ok: false, actions: [], error };
		}
		const peerPubkey = this.channelPeers.get(idHex);
		if (!peerPubkey) {
			const error = `Peer not found for channel: ${idHex}`;
			this.emit('error', channelId, error);
			return { ok: false, actions: [], error };
		}

		this.applyClosingFeerate(channel);
		const actions = channel.proposeClosingFee(signature);
		this.processActions(peerPubkey, channel, actions);
		return { ok: true, actions };
	}

	/**
	 * Park a peer's channel_reestablish for a channel we have no record of,
	 * rather than answering it with the BOLT 1 error (issue #462). True when
	 * the message was parked and the caller must not reply.
	 *
	 * Declines, so the error goes out immediately, when: no hold window is
	 * configured; this peer has spent its quota (or the global backstop is
	 * reached); or this (peer, channel) already had its window and it elapsed.
	 * Parking is therefore bounded twice over, by the per-peer quota and by one
	 * window per key per process.
	 */
	private _holdUnknownChannelReestablish(
		peerPubkey: string,
		channelId: Buffer,
		payload: Buffer
	): boolean {
		const holdMs = this.config.unknownChannelReestablishHoldMs;
		if (
			holdMs === undefined ||
			!Number.isFinite(holdMs) ||
			holdMs <= 0 ||
			holdMs > MAX_UNKNOWN_REESTABLISH_HOLD_MS
		) {
			return false;
		}
		const key = `${peerPubkey}:${channelId.toString('hex')}`;
		const now = Date.now();
		const existing = this.heldUnknownReestablish.get(key);
		if (existing) {
			// The window is over: this key already had its one grace period, so
			// the peer gets the answer it would have got without the hold.
			if (now >= existing.deadline) return false;
			// Re-arm after a disconnect cleared the timer, for what is LEFT of
			// the original window. A flapping peer cannot renew it.
			if (!existing.timer) {
				existing.timer = this._armUnknownReestablishTimer(
					key,
					existing.deadline - now
				);
			}
			// A retransmit inside the window replaces the payload: the newest
			// message is the one worth replaying when the window ends.
			existing.payload = payload;
			return true;
		}
		if (
			this.heldUnknownReestablish.size >= MAX_HELD_UNKNOWN_REESTABLISH ||
			this._heldUnknownReestablishForPeer(peerPubkey) >=
				MAX_HELD_UNKNOWN_REESTABLISH_PER_PEER
		) {
			return false;
		}
		const deadline = now + holdMs;
		this.heldUnknownReestablish.set(key, {
			peerPubkey,
			channelId: Buffer.from(channelId),
			payload,
			deadline,
			timer: this._armUnknownReestablishTimer(key, holdMs)
		});
		this.emit('reestablish:held', peerPubkey, Buffer.from(channelId), deadline);
		return true;
	}

	/**
	 * Windows this peer has been granted, spent ones included. A linear scan
	 * over a map the global ceiling keeps small, run only when a reestablish
	 * names a channel we have no record of, which is rare outside a restore.
	 */
	private _heldUnknownReestablishForPeer(peerPubkey: string): number {
		let count = 0;
		for (const entry of this.heldUnknownReestablish.values()) {
			if (entry.peerPubkey === peerPubkey) count++;
		}
		return count;
	}

	/** One unref'd timer that replays a held reestablish when its window ends. */
	private _armUnknownReestablishTimer(
		key: string,
		delayMs: number
	): ReturnType<typeof setTimeout> {
		const timer = setTimeout(() => {
			const entry = this.heldUnknownReestablish.get(key);
			if (!entry) return;
			// Keep the entry as a tombstone: its elapsed deadline is what makes
			// the replay fall through to the error instead of re-parking.
			entry.timer = null;
			this._replayHeldReestablish(
				entry.peerPubkey,
				entry.channelId,
				entry.payload
			);
		}, delayMs);
		if (typeof timer.unref === 'function') timer.unref();
		return timer;
	}

	/**
	 * Deliver a parked reestablish now that its window has closed. Replayed
	 * rather than answered from scratch: if a restore installed the channel
	 * meanwhile the peer gets the real reestablish handling it has been waiting
	 * for, and if not the unknown-channel error goes out as it would have.
	 */
	private _replayHeldReestablish(
		peerPubkey: string,
		channelId: Buffer,
		payload: Buffer
	): void {
		// A channel that appeared DURING the window never went through peer
		// bring-up, so nobody has sent our channel_reestablish for it, and
		// shouldRetransmitReestablish() is false in AWAITING_REESTABLISH.
		// Without this the peer would be answered by a node that never
		// introduced itself, and BOLT 2 has both sides transmit (and wait)
		// before any other message for the channel. Ours goes first, exactly as
		// handlePeerReconnected would have sent it at bring-up.
		//
		// A double send cannot arise: parking means the channel was unknown at
		// that moment, and a disconnect retires the timer, so a reconnect
		// re-drives bring-up rather than reaching here.
		const channel = this.findChannelByChannelId(channelId);
		if (
			channel &&
			channel.getState() === ChannelState.AWAITING_REESTABLISH &&
			this.getPeerForChannel(channel.getChannelId() ?? channelId) === peerPubkey
		) {
			// Contained: this runs from a timer, where a throw would be an
			// uncaught exception rather than a failed message. The dispatch
			// below still runs, because the peer is owed an answer either way
			// (handleMessage has the same containment for the same reason).
			try {
				this.sendReestablish(peerPubkey, channel);
			} catch (err) {
				this.emit(
					'error',
					channel.getChannelId() ?? channelId,
					`Error reestablishing a channel restored under a hold: ${
						err instanceof Error ? err.message : String(err)
					}`
				);
			}
		}
		// Through handleMessage, never the handler directly: the parked id may
		// have been restored as ANOTHER peer's channel while the window ran, and
		// only the foreign-channel screen there keeps this sender's counters
		// away from a channel it does not own.
		this.handleMessage(peerPubkey, MessageType.CHANNEL_REESTABLISH, payload);
	}

	/**
	 * Reestablishes parked right now (issue #462), for the recovery status
	 * surface: which peer is waiting on which channel, and how long the
	 * operator has left to apply a capsule before the peer is told the
	 * channel is unknown. Reports only what is genuinely still waiting, so it
	 * excludes both spent windows and entries whose peer has disconnected (no
	 * armed timer): those describe a connection nobody is holding open.
	 */
	heldUnknownChannelReestablish(): Array<{
		peer: string;
		channelId: string;
		expiresAt: number;
	}> {
		const now = Date.now();
		const held: Array<{ peer: string; channelId: string; expiresAt: number }> =
			[];
		for (const entry of this.heldUnknownReestablish.values()) {
			if (!entry.timer || entry.deadline <= now) continue;
			held.push({
				peer: entry.peerPubkey,
				channelId: entry.channelId.toString('hex'),
				expiresAt: entry.deadline
			});
		}
		return held;
	}

	/** Drop every parked reestablish and its timer. */
	private _clearHeldUnknownReestablish(): void {
		for (const entry of this.heldUnknownReestablish.values()) {
			if (entry.timer) clearTimeout(entry.timer);
		}
		this.heldUnknownReestablish.clear();
	}

	private handleChannelReestablish(peerPubkey: string, payload: Buffer): void {
		let msg: ReturnType<typeof decodeChannelReestablishMessage>;
		try {
			const unknownFinal =
				!!this.finalTransport &&
				payload.length >= 32 &&
				!this.findChannelByChannelId(payload.subarray(0, 32));
			msg = decodeChannelReestablishMessage(
				payload,
				unknownFinal ? { finalTaproot: true } : undefined
			);
		} catch (err) {
			this.failChannelForUndecodablePayload(
				peerPubkey,
				payload,
				'channel_reestablish',
				err
			);
			return;
		}

		// BOLT 1 reserves the all-zero channel_id for "all channels with this
		// peer", so a reestablish naming it identifies no channel and there is
		// no id we could answer under that means what we mean: the arm below
		// would send its "unknown or closed channel" error scoped to the
		// reserved id, which the peer reads as an instruction to fail EVERY
		// channel it has with us. Our own handleErrorMsg implements exactly
		// that rule, so one such message between two beignet nodes force-closes
		// every shared channel (issue #466). refuseInboundOpen and
		// Channel.wireErrorFor already refuse the same id for the same reason.
		//
		// Ahead of BOTH the lookup and the recovery hold below. An id that names
		// no channel is not a channel a Recovery Capsule can restore, so parking
		// it would spend one of the peer's hold windows, emit reestablish:held
		// and put an all-zero row on the recovery status surface for a message
		// that can never be answered. The decoder fixes channelId at 32 bytes,
		// so the reserved id is the only case canScopeWireError can refuse here.
		if (!canScopeWireError(msg.channelId)) {
			this.emitContained(
				'error',
				msg.channelId,
				'channel_reestablish dropped: channel_id is the reserved all-zero id'
			);
			return;
		}

		const channel = this.findChannelByChannelId(msg.channelId);

		// Our own channel_reestablish waits on a chain read (issue #2248), so
		// the peer's waits with it: answering it first would resume the
		// channel before we have introduced ourselves. Only on the connection
		// that owes ours: one brought up before the hold already has it.
		if (channel && channel.getState() === ChannelState.AWAITING_REESTABLISH) {
			const hold = this._reestablishHolds.get(
				(channel.getChannelId() ?? msg.channelId).toString('hex')
			);
			if (hold?.peer === peerPubkey) {
				hold.parked = Buffer.from(payload);
				return;
			}
		}

		// Recovery 5.7 (issue #462): a node that may still be an incomplete
		// restore target holds an unknown channel's reestablish instead of
		// failing it, because the state that would answer it may be minutes
		// away in a Recovery Capsule. Only the UNKNOWN case: the arm below
		// answers for channels this node has a record of.
		if (
			!channel &&
			this._holdUnknownChannelReestablish(peerPubkey, msg.channelId, payload)
		) {
			return;
		}

		// BOLT 2: reestablish for a channel we consider closed (or never knew)
		// must be answered with an error so the peer force-closes and stops
		// retrying it on every reconnect. Silently ignoring it leaves the peer
		// with a zombie channel it reestablishes forever, which is why the hold
		// above defers this reply rather than dropping it: an expired window
		// arrives back here.
		const deadState = channel?.getState();
		if (
			!channel ||
			deadState === ChannelState.FORCE_CLOSED ||
			deadState === ChannelState.CLOSED ||
			deadState === ChannelState.ERRORED
		) {
			// An ERRORED channel is failed but possibly not yet on chain (a channel
			// errored before force-close-on-error existed, or our broadcast is
			// still pending). The peer reestablishing proves it has NOT closed
			// either, so both sides may be waiting on the other: close ours now,
			// and say so instead of claiming the channel is unknown, since this
			// text is often the only diagnostic the peer's operator sees.
			const failedNotClosed = deadState === ChannelState.ERRORED;
			// Only the channel's own peer may trigger the close: a reestablish
			// quoting another peer's channel id still gets the error reply, but
			// must not drive a broadcast.
			const senderOwnsIt =
				channel !== undefined &&
				this.getPeerForChannel(channel.getChannelId() || msg.channelId) ===
					peerPubkey;
			if (failedNotClosed && senderOwnsIt) {
				this.emit(
					'channel:errored',
					channel!.getChannelId() || msg.channelId,
					'peer sent channel_reestablish for a failed channel'
				);
			}
			const wire = wireErrorPayloadFor(
				msg.channelId,
				failedNotClosed
					? 'channel failed; closing on chain'
					: 'unknown or closed channel'
			);
			if (wire) {
				this.sendMessage(peerPubkey, MessageType.ERROR, wire);
			}
			return;
		}

		// A reestablish AFTER this connection already reestablished the channel:
		// CLN restarts its channeld on the same connection after a tx_abort
		// exchange (splice recovery), and the fresh channeld sends — and expects —
		// a new channel_reestablish. Retransmit ours (once per connection), then
		// process theirs.
		if (channel.shouldRetransmitReestablish()) {
			this.sendReestablish(peerPubkey, channel);
			// ...unless building ours failed the channel, because the shachain
			// store could not produce the secret it owes (issue #919). The peer
			// has our error and is asked to close; driving the now-ERRORED row
			// through the reestablish handler would resume the very channel the
			// hold just parked. The guard above answers every LATER reestablish
			// for it the same way.
			if (channel.getState() === ChannelState.ERRORED) return;
		}

		// FFOR concurrent receive (docs/specs/CONCURRENT-RECEIVE.md section 8):
		// before a concurrent epoch resumes new ordinary adds or new delegated
		// admissions, the CURRENT init exchange must advertise the base and
		// concurrent capabilities on both sides. Judged here, on every
		// reestablish, and handed to the channel before it runs.
		channel.setFforCapabilities(this.peerNegotiatedFforConcurrent(peerPubkey));
		const actions = channel.handleReestablish(msg);
		this.processActions(peerPubkey, channel, actions);
		// The full hold (issue #2248): our channel_reestablish went out as
		// stored; the peer is told why nothing new will be signed, once per
		// connection.
		const conflictWarning = channel.takeFundingConflictWarning();
		if (conflictWarning.length > 0) {
			this.processActions(peerPubkey, channel, conflictWarning);
		}

		// BOLT 2: after reestablish, retransmit shutdown + closing_signed if closing
		const state = channel.getState();
		if (
			state === ChannelState.NEGOTIATING_CLOSING ||
			state === ChannelState.SHUTTING_DOWN
		) {
			// A channel restored MID-close from a Recovery Capsule without the
			// operator's acknowledgement must not resume the negotiation:
			// every remaining stage signs the split the capsule carries, and
			// even our retransmitted shutdown advertises a close we would then
			// refuse (issue #469). Refuse terminally here instead, so the 5.6
			// disposition asks the peer to close rather than the row sitting
			// in a state nothing else drives.
			if (channel.isMutualCloseHeld()) {
				this.processActions(
					peerPubkey,
					channel,
					channel.refuseHeldMutualClose()
				);
				return;
			}
			// Re-evaluate the negotiation path — features are per-connection —
			// and abandon any in-flight closing_complete (its closing_sig can
			// never arrive on the new connection; negotiation restarts per spec).
			channel.setSimpleClose(this.peerNegotiatedSimpleClose(peerPubkey));
			channel.resetSimpleCloseNegotiation();

			const fullState = channel.getFullState();
			if (
				fullState.localShutdownScript &&
				fullState.localShutdownScript.length > 0
			) {
				// buildShutdownRetransmit refreshes the MuSig2 closing nonce for
				// taproot channels (the pre-disconnect closing session is dead);
				// non-taproot channels get the plain shutdown unchanged.
				this.sendMessage(
					peerPubkey,
					MessageType.SHUTDOWN,
					encodeShutdownMessage(channel.buildShutdownRetransmit())
				);
			}
			if (state === ChannelState.NEGOTIATING_CLOSING) {
				// Both roles restart the simple-close signing flow; on the legacy
				// path the opener re-proposes closing_signed to resume fee
				// negotiation (proposeClosingFee re-derives the fee range, so a
				// range persisted from a stale/too-low feerate is replaced here).
				this.startClosingNegotiation(peerPubkey, channel);
			}
		}

		// A commitment_signed the durable state says we owe is released below
		// once the channel is back to NORMAL (issue 301). needsCommitment is
		// only ever persisted for legitimately owed signatures: our own
		// updates, and peer updates whose covering commitment_signed we
		// processed and revoked for (handleCommitmentSigned's two-phase
		// flags) — a peer update still awaiting the peer's own signature
		// never sets it. The dangerous interleavings stay covered by
		// autoSignAndSendCommitment's own gates: a commitment_signed of ours
		// the peer has not revoked defers on isAwaitingRemoteRevocation
		// (derived from persisted counters; the peer's retransmitted
		// revoke_and_ack releases it via handleRevokeAndAck), and with
		// nothing owed the call is a no-op. Without this release, a crash
		// after our revoke_and_ack reached the peer but before the counter
		// commitment_signed was built leaves BOTH sides with nothing to
		// retransmit per BOLT 2 — the peer simply waits for our signature,
		// forever, and the in-flight HTLC stalls to its CLTV expiry.

		// A channel RESTORED FROM PERSISTENCE that is back in NORMAL has
		// completed reestablish and can carry updates again, which is the
		// first moment its node-level repair pass can act
		// (redispatchUnresolvedReceivedHtlcs). Emitted at the tail so no later
		// step of this handler sits inside the listeners' callback window.
		//
		// Deliberately NOT 'channel:ready', and deliberately NOT for every
		// reestablishment. An ordinary TCP disconnect also puts a live channel
		// into AWAITING_REESTABLISH, so firing on every reconnect would re-run
		// the repair against node state that never went away, and that state
		// is not all idempotent: an accumulated inbound MPP part would be
		// counted a second time, letting a payer cycle the connection to reach
		// the declared total with less money than it sent. The repair exists
		// for exactly one situation, a process that lost its in-memory view,
		// so it is armed at restore and fires once.
		// Every state that can still SETTLE existing HTLCs, not NORMAL alone. A
		// restored SHUTTING_DOWN channel returns to SHUTTING_DOWN after
		// reestablish, so it never got the repair, and an unresolved committed
		// HTLC then kept the shutdown from ever reaching zero - while on a held
		// channel the automatic close that would otherwise end it is refused
		// (issue #469). The one-shot guard is unchanged: the repair is still
		// armed at restore and fires once.
		this._settleAfterReestablish(channel);
	}

	/**
	 * The settle tail of a completed reestablish (see handleReestablishMsg),
	 * for a channel that can settle: the restore repair, the
	 * channel:reestablished passes, the deferred settles and a durably owed
	 * commitment_signed.
	 */
	private _settleAfterReestablish(channel: Channel): void {
		if (channel.canSettleHtlcs()) {
			this.emitRestoreRepairOnce(
				channel.getChannelId() ?? channel.getTemporaryChannelId()
			);
			// Unlike the restore repair above, this fires for EVERY completed
			// reestablishment, live reconnects included. Its listeners must
			// therefore be gated on durable facts alone (the node's
			// owed-upstream settle pass is: a forward linkage still on disk, a
			// known preimage, a committed inbound HTLC), never on the
			// assumption that in-memory state was lost.
			this.emit(
				'channel:reestablished',
				channel.getChannelId() ?? channel.getTemporaryChannelId()
			);
			// Settles deferred during a pre-disconnect quiescence session can
			// flow again (issue 430). Deferred out of this dispatch turn.
			const deferredSettleHex = channel.getChannelId()?.toString('hex');
			if (deferredSettleHex) {
				setImmediate(() => {
					this._drainDeferredSettles(deferredSettleHex);
				});
			}
			// Release a durably owed commitment_signed (see the note above the
			// settle check). Runs after the repair emissions so a fulfill/fail
			// they staged rides the same release. Re-check: a listener may have
			// force-closed the channel, and a shutting-down one still owes the
			// signature that lets its last HTLC resolve.
			const reestablishedId = channel.getChannelId();
			if (
				reestablishedId &&
				channel.canSettleHtlcs() &&
				!channel.isCollectingBatch()
			) {
				this.autoSignAndSendCommitment(reestablishedId);
			}
		}
	}

	/**
	 * A channel held on an adopted splice that can never confirm (issue
	 * #2248) answers canSettleHtlcs false, so a reestablish under the hold
	 * skipped its settle tail, and the hold kept a close negotiation from
	 * starting. When the hold lifts on a connection whose reestablish has
	 * completed, nothing else runs them before the next reconnect: run them
	 * now. A channel still awaiting reestablish is left to that reestablish.
	 */
	resumeAfterFundingConflictLift(channelId: Buffer): void {
		const idHex = channelId.toString('hex');
		const channel = this.channels.get(idHex);
		if (!channel || channel.isFundingConflictHeld()) return;
		this._settleAfterReestablish(channel);
		const peerPubkey = this.channelPeers.get(idHex);
		if (!peerPubkey) return;
		if (channel.getState() === ChannelState.NEGOTIATING_CLOSING) {
			this.startClosingNegotiation(peerPubkey, channel);
		} else if (channel.getState() === ChannelState.SHUTTING_DOWN) {
			this.maybeStartClosingNegotiation(peerPubkey, channel);
		}
	}

	/**
	 * Fire the restore repair for a channel that was loaded from persistence,
	 * at most once per process.
	 *
	 * The marker is cleared only after the listeners returned, so a repair
	 * that threw part way is retried on the next reestablishment rather than
	 * being silently dropped: EventEmitter is synchronous, which is what makes
	 * "the repair completed" observable here at all.
	 */
	private emitRestoreRepairOnce(channelId: Buffer): void {
		const idHex = channelId.toString('hex');
		if (!this.channelsAwaitingRestoreRepair.has(idHex)) return;
		try {
			this.emit('channel:restore-ready', channelId);
		} catch (err) {
			this.emit(
				'error',
				channelId,
				`restore repair failed, will retry on the next reestablish: ${
					(err as Error).message
				}`
			);
			return;
		}
		this.channelsAwaitingRestoreRepair.delete(idHex);
	}

	private handleStfu(peerPubkey: string, payload: Buffer): void {
		let msg: ReturnType<typeof decodeStfuMessage>;
		try {
			msg = decodeStfuMessage(payload);
		} catch (err) {
			this.failChannelForUndecodablePayload(peerPubkey, payload, 'stfu', err);
			return;
		}
		const channel = this.findChannelByChannelId(msg.channelId);
		if (!channel) return;

		const actions = channel.handleStfuMessage(msg);
		this.processActions(peerPubkey, channel, actions);
	}

	/**
	 * Initiate quiescence on a channel.
	 */
	initiateQuiescence(channelId: Buffer): ChannelResult {
		const idHex = channelId.toString('hex');
		const channel = this.channels.get(idHex);
		if (!channel) {
			const error = `Channel not found: ${idHex}`;
			this.emit('error', channelId, error);
			return { ok: false, actions: [], error };
		}
		const peerPubkey = this.channelPeers.get(idHex);
		if (!peerPubkey) {
			const error = `Peer not found for channel: ${idHex}`;
			this.emit('error', channelId, error);
			return { ok: false, actions: [], error };
		}

		const actions = channel.initiateQuiescence();
		this.processActions(peerPubkey, channel, actions);
		return {
			ok: !actions.some((a) => a.type === ChannelActionType.ERROR),
			actions
		};
	}

	// ─────────── FFOR Variant D (docs/specs/ffor-offline-receive.md) ───────────

	/** Last FFOR state reported per channel, for the ffor:state event. */
	private _fforLastState = new Map<string, FforState | null>();
	/** FFOR state per channel as of its latest committed persist. */
	private _fforDurableState = new Map<string, FforState | null>();
	/**
	 * Section 7.5.5 setup timeout: a setup that has not reached ACTIVE within
	 * the window is aborted (reason 1). Armed while a record is pre-ACTIVE,
	 * cleared when it leaves that range.
	 */
	private _fforSetupTimers = new Map<string, NodeJS.Timeout>();

	/**
	 * Whether the peer's init features negotiated FFOR: option_ff_receive
	 * (440/441) and option_quiesce (activation runs under quiescence). True
	 * when the peer's init is unknown, as for splicing.
	 */
	private peerSupportsFfor(peerPubkey: string): boolean {
		const init = this.peerManager?.getPeer(peerPubkey)?.getRemoteInit();
		if (!init) return true;
		return (
			init.features.hasFeature(Feature.QUIESCE) &&
			init.features.hasFeature(Feature.OPTION_FF_RECEIVE)
		);
	}

	/**
	 * Where a peer's init features are read from when no peer manager holds
	 * them. A test seam: the loopback harnesses drive two managers with no
	 * transport, so nothing ever records an init exchange. Null (the
	 * default) reads the peer manager; a source answering null is a peer
	 * whose init is unknown.
	 */
	private fforPeerFeatureSource:
		| ((peerPubkey: string) => FeatureFlags | null)
		| null = null;

	setFforPeerFeatureSource(
		source: ((peerPubkey: string) => FeatureFlags | null) | null
	): void {
		this.fforPeerFeatureSource = source;
	}

	/**
	 * Whether the current init exchange negotiated concurrent receive
	 * (docs/specs/CONCURRENT-RECEIVE.md section 1.1): each side advertised either
	 * bit of option_ff_receive (440/441) and either bit of option_ff_concurrent
	 * (442/443). Unlike peerSupportsFfor this is FALSE when the peer's init
	 * is unknown: an advertisement that was not seen selects nothing, and
	 * the reconnect check of section 8 must not pass on a guess.
	 */
	peerNegotiatedFforConcurrent(peerPubkey: string): boolean {
		const local = this.config.localFeatures;
		if (
			!local ||
			!local.hasFeature(Feature.OPTION_FF_RECEIVE) ||
			!local.hasFeature(Feature.OPTION_FF_CONCURRENT)
		) {
			return false;
		}
		const remote = this.fforPeerFeatureSource
			? this.fforPeerFeatureSource(peerPubkey)
			: this.peerManager?.getPeer(peerPubkey)?.getRemoteInit()?.features ??
			  null;
		if (!remote) return false;
		return (
			remote.hasFeature(Feature.OPTION_FF_RECEIVE) &&
			remote.hasFeature(Feature.OPTION_FF_CONCURRENT)
		);
	}

	/** Hand the channel its peer's node id and our node-key signer. */
	/** S's terms for answering ff_init (issue #729); null answers on any. */
	private fforSettlePolicy: IFforSettlePolicy | null = null;

	setFforSettlePolicy(policy: IFforSettlePolicy | null): void {
		this.fforSettlePolicy = policy;
	}

	private _fforEnsureContext(peerPubkey: string, channel: Channel): void {
		if (!/^[0-9a-f]{66}$/i.test(peerPubkey)) return;
		const nodeKey = this.config.nodePrivateKey ?? null;
		channel.setFforContext({
			...(this.fforSettlePolicy ? { settlePolicy: this.fforSettlePolicy } : {}),
			remoteNodeId: Buffer.from(peerPubkey, 'hex'),
			signFn: nodeKey
				? (digest: Buffer): Buffer => signWithNodeKey(digest, nodeKey)
				: null,
			nodePrivateKey: nodeKey,
			concurrentNegotiated: this.peerNegotiatedFforConcurrent(peerPubkey)
		});
	}

	/** Emit 'ffor:state' (channelId, state, record) when the state moved. */
	private _fforEmitStateChange(channel: Channel): void {
		const channelId = channel.getChannelId();
		if (!channelId) return;
		const hex = channelId.toString('hex');
		const record = channel.getFforEpoch();
		this._fforSyncSetupTimer(hex, channelId, record);
		this._fforEmitEnforce(hex, channelId, record);
		// Announce the DURABLE state, never the in-memory one: a re-entrant
		// dispatch can have moved the record past what this batch persisted.
		if (!this._fforDurableState.has(hex)) return;
		const state = this._fforDurableState.get(hex) ?? null;
		if (
			record &&
			isFforConcurrentVersion(record.concurrentVersion) &&
			record.voucherOutcomes?.some((o) => o !== null)
		) {
			this.emit('ffor:voucher-outcomes', channelId, record);
		}
		const last = this._fforLastState.get(hex);
		if (last === state) return;
		this._fforLastState.set(hex, state);
		if (record && state !== null) {
			this.emit('ffor:state', channelId, state, record);
		}
	}

	private _fforSyncSetupTimer(
		hex: string,
		channelId: Buffer,
		record: IFforEpochRecord | null
	): void {
		// Section 7.5.5: the timeout is S's. R never aborts on a timer (an
		// ACTIVATING R must wait for the reestablish; S may hold ACTIVE).
		const state = record ? record.state : null;
		const preActive =
			record !== null &&
			record.role === 'S' &&
			(state === FforState.NEGOTIATING ||
				state === FforState.VOUCHERS_COMMITTED);
		const timer = this._fforSetupTimers.get(hex);
		if (preActive && !timer) {
			const t = setTimeout(() => {
				this._fforSetupTimers.delete(hex);
				this.fforSetupTimeout(channelId);
			}, FF_ACTIVATION_TIMEOUT_MS);
			if (typeof t.unref === 'function') t.unref();
			this._fforSetupTimers.set(hex, t);
		} else if (!preActive && timer) {
			clearTimeout(timer);
			this._fforSetupTimers.delete(hex);
		}
	}

	/**
	 * The epoch whose dispute was last announced, per channel. Keyed by the
	 * epoch and not by the channel alone: a disputed book can drain to
	 * CLOSED and the channel then takes a new epoch, whose own dispute the
	 * host must hear of as well.
	 */
	private _fforEnforceAnnounced = new Map<string, string>();

	/**
	 * 'ffor:enforce' (channelId, record): the peer's reestablish contradicted
	 * our ACTIVE epoch (section 7.5.5). R exposes no further invoices and S
	 * settles nothing; the host decides whether to enforce on-chain.
	 */
	private _fforEmitEnforce(
		hex: string,
		channelId: Buffer,
		record: IFforEpochRecord | null
	): void {
		if (!record || !record.activationMismatch) return;
		const epoch = record.epochId.toString('hex');
		if (this._fforEnforceAnnounced.get(hex) === epoch) return;
		this._fforEnforceAnnounced.set(hex, epoch);
		this.emit('ffor:enforce', channelId, record);
	}

	/**
	 * Section 7.5.5: abort a setup that did not reach ACTIVE in time (reason
	 * 1). Fired by the setup timer; callable directly by an operator or a
	 * test. A no-op once the epoch is ACTIVE, ABORTED or gone.
	 */
	fforSetupTimeout(channelId: Buffer): ChannelResult {
		return this._fforDrive(channelId, (c) => c.fforSetupTimedOut());
	}

	private handleFforMessage(
		peerPubkey: string,
		type: number,
		payload: Buffer
	): void {
		let channelId: Buffer;
		try {
			channelId = decodeFforHeader(payload).channelId;
		} catch (err) {
			this.emit(
				'error',
				null,
				`FFOR message ${type} too short: ${(err as Error).message}`
			);
			return;
		}
		const channel = this.findChannelByChannelId(channelId);
		if (!channel) return;
		this._fforEnsureContext(peerPubkey, channel);
		let actions: ChannelAction[];
		switch (type) {
			case MessageType.FF_INIT:
				if (!this.peerSupportsFfor(peerPubkey)) {
					this.emit(
						'error',
						channelId,
						'ff_init from a peer without option_ff_receive'
					);
					return;
				}
				actions = channel.handleFforInit(payload);
				break;
			case MessageType.FF_ACCEPT:
				actions = channel.handleFforAccept(payload);
				break;
			case MessageType.FF_ACTIVATE:
				actions = channel.handleFforActivate(payload);
				break;
			case MessageType.FF_ACTIVATE_ACK:
				actions = channel.handleFforActivateAck(payload);
				break;
			case MessageType.FF_ABORT:
				actions = channel.handleFforAbort(payload);
				break;
			case MessageType.FF_CLOSE:
				actions = channel.handleFforClose(payload);
				break;
			case MessageType.FF_CLOSE_ACK:
				actions = channel.handleFforCloseAck(payload);
				break;
			case MessageType.FF_SYNC:
				actions = channel.handleFforSync(payload);
				break;
			case MessageType.FF_SYNC_REPLY:
				actions = channel.handleFforSyncReply(payload);
				break;
			case MessageType.FF_ERROR:
				actions = channel.handleFforError(payload);
				break;
			default:
				// ff_invoices (section 7.3) is optional and S needs nothing from
				// it: delegated payments are recognised from the hash set.
				return;
		}
		const progress = newDispatchProgress();
		this.processActions(peerPubkey, channel, actions, progress);
		// A concurrent epoch whose close just fell into dispute while its
		// retransmission chain is held can make no progress on this
		// connection: the chain is not released and the channel refuses its
		// own settles until it reestablishes. Ask for that reestablish the
		// way a blocked transition does, so an HTLC the node holds the
		// preimage for is settled after one reconnect instead of riding to
		// its on-chain deadline. A failed write has already asked.
		if (channel.fforTakeReconnectRequest() && !progress.sendsWithheld) {
			this.emit('transition:blocked', peerPubkey, channelId);
		}
		if (progress.sendsWithheld) {
			// The durable write behind this transition did not land: nothing
			// that transition authorizes may follow it. The reestablish path
			// retries after a reconnect.
			this.emit(
				'error',
				channelId,
				`FFOR ${type}: durable write failed; transition not acted on`
			);
			return;
		}
		// A batch the quorum barrier parked (progress.sendsHeld) is the
		// opposite case: its state committed and its sends leave, in order,
		// once the guardian receipt arrives, so the transition proceeds as if
		// sent. The round it needs has to queue behind it, or an FFOR epoch on
		// a quorum-mode node never advances (the S2 forwarder lesson).
		// The voucher adds (after ff_init), the abort unwind and the drain all
		// need a commitment round; a no-op when nothing is pending.
		this.autoSignAndSendCommitment(channelId);
	}

	/** Run a channel's FFOR action producer and drive the round it needs. */
	private _fforDrive(
		channelId: Buffer,
		produce: (channel: Channel) => ChannelAction[]
	): ChannelResult {
		const idHex = channelId.toString('hex');
		const channel = this.channels.get(idHex);
		const peerPubkey = this.channelPeers.get(idHex);
		if (!channel || !peerPubkey) {
			const error = `Channel not found: ${idHex}`;
			this.emit('error', channelId, error);
			return { ok: false, actions: [], error };
		}
		this._fforEnsureContext(peerPubkey, channel);
		const actions = produce(channel);
		const progress = newDispatchProgress();
		this.processActions(peerPubkey, channel, actions, progress);
		const err = actions.find((a) => a.type === ChannelActionType.ERROR);
		if (progress.sendsWithheld) {
			// A failed persist: the state this transition wrote is not on
			// disk, so nothing may act on it. No auto-sign, no state event;
			// the caller must not reveal or send anything either.
			return {
				ok: false,
				actions,
				sendsWithheld: true,
				error:
					err && err.type === ChannelActionType.ERROR
						? err.message
						: 'durable write failed; transition not acted on'
			};
		}
		// A parked batch (progress.sendsHeld) committed its state; the quorum
		// barrier releases its sends in order, so the transition proceeds as
		// if sent and the hold is reported for information only.
		this.autoSignAndSendCommitment(channelId);
		return {
			ok: err === undefined,
			actions,
			...(progress.sendsHeld ? { sendsHeld: true } : {}),
			...(err && err.type === ChannelActionType.ERROR
				? { error: err.message }
				: {})
		};
	}

	/**
	 * R: start a Variant D epoch on a channel (section 9.5.1 step 2). The
	 * book is `voucherAmountsMsat` in slot order; the rest are ff_init's
	 * terms. Refused unless the peer advertised option_ff_receive.
	 */
	initiateFforEpoch(
		channelId: Buffer,
		request: {
			voucherAmountsMsat: bigint[];
			minPaymentMsat: bigint;
			settlementDeadline: number;
			voucherExpiry: number;
			feeBaseMsat: number;
			feeProportionalMillionths: number;
			epochId?: Buffer;
			/** TLV 13: the peers delegated HTLCs may reach S from. */
			witnessPeers?: Buffer[];
			/** TLV 15: hash-chained vouchers; uniform amounts only. */
			hashChain?: boolean;
			/**
			 * TLV 17: ask for concurrent receive version 1. The channel
			 * refuses unless both feature pairs are negotiated with the peer.
			 */
			concurrent?: boolean;
			/** Exact signed profile request. Version 2 retains unresolved reserves. */
			concurrentVersion?: 1 | 2;
		}
	): ChannelResult {
		const peerPubkey = this.channelPeers.get(channelId.toString('hex'));
		if (peerPubkey && !this.peerSupportsFfor(peerPubkey)) {
			const error = 'peer does not advertise option_ff_receive';
			this.emit('error', channelId, error);
			return { ok: false, actions: [], error };
		}
		return this._fforDrive(channelId, (c) => c.initiateFforEpoch(request));
	}

	/** R: ff_close (section 7.5.4). */
	closeFforEpoch(channelId: Buffer): ChannelResult {
		return this._fforDrive(channelId, (c) => c.closeFforEpoch());
	}

	/** R: request a nonterminal receipt snapshot. */
	fforSync(channelId: Buffer): ChannelResult {
		return this._fforDrive(channelId, (c) => c.fforSync());
	}

	/** Either side: abort a setup before ACTIVE. */
	abortFforEpoch(
		channelId: Buffer,
		reason: FforAbortReason = FforAbortReason.OPERATOR,
		text = 'operator abort'
	): ChannelResult {
		return this._fforDrive(channelId, (c) => c.abortFforEpoch(reason, text));
	}

	/** R: credit a preimage learned from a payer or witness (section 7.5.6). */
	fforAddPreimage(channelId: Buffer, preimage: Buffer): ChannelResult {
		return this._fforDrive(channelId, (c) => c.fforAddPreimage(preimage));
	}

	/** R: durable "voucher k's invoice is exposed" (section 9.5.4 ordering). */
	fforMarkExposed(channelId: Buffer, k: number): ChannelResult {
		return this._fforDrive(channelId, (c) => c.fforMarkExposed(k));
	}

	/** R: durable "an issuer sells this book" (section 9.7.2). */
	fforMarkIssuerProvisioned(channelId: Buffer): ChannelResult {
		return this._fforDrive(channelId, (c) => c.fforMarkIssuerProvisioned());
	}

	/** R: persist a witness provision before its manifest leaves (section 9.6.4). */
	fforRecordWitness(
		channelId: Buffer,
		p: IFforWitnessProvision
	): ChannelResult {
		return this._fforDrive(channelId, (c) => c.fforRecordWitness(p));
	}

	fforWitnessAcked(
		channelId: Buffer,
		mailboxId: Buffer,
		retentionUntil: number
	): ChannelResult {
		return this._fforDrive(channelId, (c) =>
			c.fforWitnessAcked(mailboxId, retentionUntil)
		);
	}

	fforDropWitness(channelId: Buffer, mailboxId: Buffer): ChannelResult {
		return this._fforDrive(channelId, (c) => c.fforDropWitness(mailboxId));
	}

	/** S: durable per-slot settlement state (section 9.5.1). */
	fforSetSlot(
		channelId: Buffer,
		k: number,
		state: FforSlotState,
		upstream: string | null
	): ChannelResult {
		return this._fforDrive(channelId, (c) => c.fforSetSlot(k, state, upstream));
	}

	/** The epoch record of a channel, if any. */
	getFforEpoch(channelId: Buffer): IFforEpochRecord | null {
		return this.channels.get(channelId.toString('hex'))?.getFforEpoch() ?? null;
	}

	/**
	 * S: the voucher slot a payment hash names, across every channel with a
	 * live epoch of ours (section 9.5.1 "Settlement"). Null when the hash is
	 * in no book, so the HTLC takes the ordinary path.
	 */
	fforFindDelegatedSlot(paymentHash: Buffer): {
		channelId: Buffer;
		channel: Channel;
		record: IFforEpochRecord;
		entry: IFforBookEntry;
	} | null {
		const archived = this.config.fforVoucherLookup?.(
			paymentHash.toString('hex')
		);
		const archivedChannel =
			archived?.role === 'S'
				? this.channels.get(archived.channelId)
				: undefined;
		const candidates = this.config.fforVoucherLookup
			? archivedChannel
				? [archivedChannel]
				: []
			: this.channels.values();
		for (const channel of candidates) {
			// Every state, ABORTED and CLOSED included: a hash from a book of
			// ours is single-use (section 7.3) and a payment on it outside
			// ACTIVE is failed upstream (section 7.5.6), never forwarded to R.
			const record = channel.getFforEpoch();
			if (!record || record.role !== 'S') continue;
			if (archived && record.epochId.toString('hex') !== archived.epochId)
				continue;
			const idx = record.paymentHashes.findIndex((h) => h.equals(paymentHash));
			if (idx < 0) continue;
			const channelId = channel.getChannelId();
			if (!channelId) continue;
			return {
				channelId,
				channel,
				record,
				entry: {
					k: idx + 1,
					paymentHash: record.paymentHashes[idx],
					amountMsat: record.params.voucherAmountsMsat[idx],
					voucherExpiry: record.params.voucherExpiry,
					settlementDeadline: record.params.settlementDeadline,
					sHtlcId: (record.sHtlcIdBase ?? 0n) + BigInt(idx)
				}
			};
		}
		return null;
	}

	// ─────────────── Splice ───────────────

	/**
	 * Whether the peer's init features negotiated splicing. Splicing requires
	 * BOTH option_quiesce (34/35) and option_splice (62/63) — sending stfu to a
	 * peer without option_quiesce makes it error and disconnect-loop (observed
	 * with CLN). Returns true when the peer's init is unknown (no peer manager
	 * attached, e.g. unit tests drive channels directly).
	 */
	private peerSupportsSplicing(peerPubkey: string): boolean {
		const init = this.peerManager?.getPeer(peerPubkey)?.getRemoteInit();
		if (!init) return true;
		return (
			init.features.hasFeature(Feature.QUIESCE) &&
			init.features.hasFeature(Feature.SPLICE)
		);
	}

	/**
	 * Whether option_simple_close (closing_complete/closing_sig) was negotiated
	 * with this peer: BOTH our advertised features and the peer's init must set
	 * it. Unlike peerSupportsSplicing, an unknown peer init defaults to FALSE —
	 * legacy closing_signed is the safe fallback every peer understands.
	 */
	/**
	 * Funding cap to enforce for operations with this peer. Lifted above the
	 * BOLT 2 2^24 sat cap only when option_wumbo is BOTH enabled locally
	 * (largeChannels) and advertised in the peer's init features; an unknown
	 * peer init defaults to the non-wumbo cap.
	 */
	private maxFundingForPeer(peerPubkey: string): bigint {
		if (!this.config.largeChannels) return MAX_FUNDING_SATOSHIS;
		const init = this.peerManager?.getPeer(peerPubkey)?.getRemoteInit();
		if (!init) return MAX_FUNDING_SATOSHIS;
		return init.features.hasFeature(Feature.LARGE_CHANNELS)
			? MAX_WUMBO_FUNDING_SATOSHIS
			: MAX_FUNDING_SATOSHIS;
	}

	private configureZeroReserve(channel: Channel, peerPubkey: string): void {
		const remote = this.peerManager?.getPeer(peerPubkey)?.getRemoteInit()
			?.features;
		const negotiated =
			this.config.localFeatures?.hasFeature(Feature.OPTION_ZERO_RESERVE) ===
				true && remote?.hasFeature(Feature.OPTION_ZERO_RESERVE) === true;
		const primary = this.config.zeroReserve?.role === 'primary';
		channel.setZeroReservePolicy({
			acceptWaiver: negotiated && !primary,
			waivePeer:
				negotiated &&
				primary &&
				this.config.zeroReserve?.waiveClientReserve === true,
			waiveOnOpen: this.isJitClient(peerPubkey)
		});
	}

	private peerNegotiatedSimpleClose(peerPubkey: string): boolean {
		if (!this.config.localFeatures?.hasFeature(Feature.SIMPLE_CLOSE)) {
			return false;
		}
		const init = this.peerManager?.getPeer(peerPubkey)?.getRemoteInit();
		if (!init) return false;
		return init.features.hasFeature(Feature.SIMPLE_CLOSE);
	}

	private handleSpliceMsg(peerPubkey: string, payload: Buffer): void {
		let msg: ReturnType<typeof decodeSpliceMessage>;
		try {
			msg = decodeSpliceMessage(payload);
		} catch (err) {
			this.failChannelForUndecodablePayload(peerPubkey, payload, 'splice', err);
			return;
		}
		const channel = this.findChannelByChannelId(msg.channelId);
		if (!channel) return;

		// Reject splice_init from a peer that never negotiated option_splice.
		// Routed through the channel-owned refusal (issue #371): a direct
		// tx_abort send would leave the quiescence a completed stfu handshake
		// established (feature views can disagree), freezing this side's HTLCs
		// until a disconnect, and would skip the tx_abort latch, drawing an
		// extra echo round. processActions surfaces the ERROR action as the
		// same 'error' event this branch used to emit.
		if (!this.peerSupportsSplicing(peerPubkey)) {
			const actions = channel.refuseSpliceInit(
				'option_splice not negotiated',
				'splice_init from peer without option_splice/option_quiesce'
			);
			this.processActions(peerPubkey, channel, actions);
			return;
		}

		// Splices can grow capacity, so refresh the (possibly wumbo-lifted) cap
		// from the peer's live init features before validating.
		channel.setMaxFundingSatoshis(this.maxFundingForPeer(peerPubkey));
		this.configureZeroReserve(channel, peerPubkey);
		const actions = channel.handleSplice(msg);
		this.processActions(peerPubkey, channel, actions);
	}

	private handleSpliceAckMsg(peerPubkey: string, payload: Buffer): void {
		let msg: ReturnType<typeof decodeSpliceAckMessage>;
		try {
			msg = decodeSpliceAckMessage(payload);
		} catch (err) {
			this.failChannelForUndecodablePayload(
				peerPubkey,
				payload,
				'splice_ack',
				err
			);
			return;
		}
		const channel = this.findChannelByChannelId(msg.channelId);
		if (!channel) return;

		channel.setMaxFundingSatoshis(this.maxFundingForPeer(peerPubkey));
		this.configureZeroReserve(channel, peerPubkey);
		const actions = channel.handleSpliceAck(msg);
		this.processActions(peerPubkey, channel, actions);
	}

	private handleSpliceLockedMsg(peerPubkey: string, payload: Buffer): void {
		let msg: ReturnType<typeof decodeSpliceLockedMessage>;
		try {
			msg = decodeSpliceLockedMessage(payload);
		} catch (err) {
			this.failChannelForUndecodablePayload(
				peerPubkey,
				payload,
				'splice_locked',
				err
			);
			return;
		}
		const channel = this.findChannelByChannelId(msg.channelId);
		if (!channel) return;

		const actions = channel.handleSpliceLocked(msg);
		this.processActions(peerPubkey, channel, actions);
		this.commitAfterSpliceIfComplete(channel);
	}

	private handleStartBatchMsg(peerPubkey: string, payload: Buffer): void {
		let msg: ReturnType<typeof decodeStartBatchMessage>;
		try {
			msg = decodeStartBatchMessage(payload);
		} catch (err) {
			this.failChannelForUndecodablePayload(
				peerPubkey,
				payload,
				'start_batch',
				err
			);
			return;
		}
		const channel = this.findChannelByChannelId(msg.channelId);
		if (!channel) return;

		const actions = channel.handleStartBatch(msg);
		this.processActions(peerPubkey, channel, actions);
	}

	/**
	 * When a splice has just completed (channel back to NORMAL on the new funding
	 * outpoint), drive a commitment_signed round so both sides hold a valid
	 * commitment spending the new funding output (force-close safety). completeSplice
	 * sets needsCommitment; during quiescence there are no other pending updates, so
	 * this only fires for the post-splice commitment.
	 */
	private commitAfterSpliceIfComplete(channel: Channel): void {
		if (
			channel.getState() !== ChannelState.NORMAL ||
			!channel.needsCommitment()
		) {
			return;
		}
		const channelId = channel.getChannelId();
		if (channelId) {
			this.autoSignAndSendCommitment(channelId);
		}
	}

	/**
	 * Initiate a splice on a channel (must already be quiescent).
	 */
	initiateSplice(
		channelId: Buffer,
		relativeSatoshis: bigint,
		fundingFeeratePerkw: number,
		locktime?: number
	): ChannelResult {
		const idHex = channelId.toString('hex');
		const channel = this.channels.get(idHex);
		if (!channel) {
			const error = `Channel not found: ${idHex}`;
			this.emit('error', channelId, error);
			return { ok: false, actions: [], error };
		}
		const peerPubkey = this.channelPeers.get(idHex);
		if (!peerPubkey) {
			const error = `Peer not found for channel: ${idHex}`;
			this.emit('error', channelId, error);
			return { ok: false, actions: [], error };
		}

		// Fail fast BEFORE any stfu goes out: splicing a peer that never
		// advertised option_splice/option_quiesce makes it disconnect-loop.
		if (!this.peerSupportsSplicing(peerPubkey)) {
			const error =
				'peer does not support splicing (option_splice/option_quiesce not negotiated)';
			this.emit('error', channelId, error);
			return { ok: false, actions: [], error };
		}

		// Refresh the (possibly wumbo-lifted) funding cap before the splice-in
		// growth check inside initiateSplice.
		channel.setMaxFundingSatoshis(this.maxFundingForPeer(peerPubkey));
		this.configureZeroReserve(channel, peerPubkey);
		const actions = channel.initiateSplice(
			relativeSatoshis,
			fundingFeeratePerkw,
			locktime
		);
		this.processActions(peerPubkey, channel, actions);
		// Carry the channel's own reason out with the refusal: the callers
		// report it as the whole explanation, and without this a refusal from
		// initiateSplice itself (wrong state, splice in flight, reserve) left
		// them with an undefined message (issue #618).
		const errorAction = actions.find(
			(a): a is IErrorAction => a.type === ChannelActionType.ERROR
		);
		if (errorAction) {
			// The arm's own retry classification travels with its message: an
			// abort awaiting its echo, a peer-owned quiescence session and
			// settling HTLCs all clear on their own, and a caller told the
			// splice was refused permanently gives up on one that would
			// succeed on the next attempt (issue #633).
			return {
				ok: false,
				actions,
				...refusalFields(errorAction),
				transient: errorAction.transient
			};
		}
		return { ok: true, actions };
	}

	/**
	 * Release the splice commitment_signed a composite session held at
	 * tx_complete (issue #1922), once the node has checked every session of
	 * the composite negotiated the same transaction.
	 */
	releaseCompositeSpliceCommitment(channelId: Buffer): ChannelResult {
		const idHex = channelId.toString('hex');
		const channel = this.channels.get(idHex);
		if (!channel) {
			const error = `Channel not found: ${idHex}`;
			this.emit('error', channelId, error);
			return { ok: false, actions: [], error };
		}
		const peerPubkey = this.channelPeers.get(idHex);
		if (!peerPubkey) {
			const error = `Peer not found for channel: ${idHex}`;
			this.emit('error', channelId, error);
			return { ok: false, actions: [], error };
		}
		const actions = channel.releaseCompositeSpliceCommitment();
		this.processActions(peerPubkey, channel, actions);
		return {
			ok: !actions.some((a) => a.type === ChannelActionType.ERROR),
			actions
		};
	}

	/**
	 * Forget a channel's in-flight splice whose tx_signatures never left this
	 * side, owing the peer a tx_abort (issue #1922): the restore path of a
	 * composite that ended before RELEASED. The channel refuses once its
	 * signatures are out.
	 */
	forgetUnsentSplice(channelId: Buffer, reason: string): ChannelResult {
		const idHex = channelId.toString('hex');
		const channel = this.channels.get(idHex);
		if (!channel) {
			const error = `Channel not found: ${idHex}`;
			this.emit('error', channelId, error);
			return { ok: false, actions: [], error };
		}
		const peerPubkey = this.channelPeers.get(idHex);
		if (!peerPubkey) {
			const error = `Peer not found for channel: ${idHex}`;
			this.emit('error', channelId, error);
			return { ok: false, actions: [], error };
		}
		const actions = channel.forgetUnsentSplice(reason);
		this.processActions(peerPubkey, channel, actions);
		return {
			ok: !actions.some((a) => a.type === ChannelActionType.ERROR),
			actions
		};
	}

	/**
	 * Send splice_locked after splice tx confirmation.
	 */
	sendSpliceLocked(channelId: Buffer): ChannelResult {
		const idHex = channelId.toString('hex');
		const channel = this.channels.get(idHex);
		if (!channel) {
			const error = `Channel not found: ${idHex}`;
			this.emit('error', channelId, error);
			return { ok: false, actions: [], error };
		}
		const peerPubkey = this.channelPeers.get(idHex);
		if (!peerPubkey) {
			const error = `Peer not found for channel: ${idHex}`;
			this.emit('error', channelId, error);
			return { ok: false, actions: [], error };
		}

		const actions = channel.sendSpliceLocked();
		this.processActions(peerPubkey, channel, actions);
		this.commitAfterSpliceIfComplete(channel);
		return {
			ok: !actions.some((a) => a.type === ChannelActionType.ERROR),
			actions
		};
	}

	/**
	 * Initiate an RBF of a v2 (dual-funded) open's funding transaction
	 * (BOLT 2 tx_init_rbf; issue #360). Opener-only; permitted from the
	 * initial commitment exchange until channel_ready crosses or an attempt
	 * confirms. The channel's own guards produce the refusal reasons.
	 */
	initiateFundingRbf(
		channelId: Buffer,
		feeratePerKw: number,
		locktime?: number,
		newContribution?: {
			fundingSatoshis: bigint;
			topUpInputs?: ISpliceWalletInput[];
		}
	): ChannelResult {
		const idHex = channelId.toString('hex');
		if (this.config.finalOpening?.storage.loadFinalOpeningSession(idHex)) {
			this.releaseStaleSelectionPledges(newContribution?.topUpInputs ?? []);
			return {
				ok: false,
				actions: [],
				error: 'Fee replacement is unavailable for this final funding'
			};
		}
		const channel =
			this.channels.get(idHex) || this.findChannelByChannelIdInTemp(channelId);
		if (!channel) {
			const error = `Channel not found: ${idHex}`;
			// The wallet selection for a raise runs asynchronously, so the
			// channel can be gone by the time the request lands. Its coins were
			// frozen for a request that will never be made.
			this.releaseStaleSelectionPledges(newContribution?.topUpInputs ?? []);
			this.emit('error', channelId, error);
			return { ok: false, actions: [], error };
		}
		const peerPubkey = this.channelPeers.get(idHex);
		if (!peerPubkey) {
			const error = `Peer not found for channel: ${idHex}`;
			this.releaseStaleSelectionPledges(
				channel.unregisteredV2TopUpInputs(newContribution?.topUpInputs ?? [])
			);
			this.emit('error', channelId, error);
			return { ok: false, actions: [], error };
		}

		const actions = channel.initiateTxRbf(
			feeratePerKw,
			locktime,
			newContribution
		);
		// A refusal is a bare local ERROR with no wire message: report it to
		// the caller directly instead of dispatching it (processActions
		// treats ERROR as a channel failure, which a refused request is not).
		if (!actions.some((a) => a.type === ChannelActionType.SEND_MESSAGE)) {
			const firstError = actions.find(
				(a) => a.type === ChannelActionType.ERROR
			);
			// A refused request never reached the wire, so the coins selected
			// for it are free again — but ONLY the ones this open does not
			// already spend. The wallet can hand back a coin whose pledge
			// lapsed and re-offer it as a top-up, and releasing that would
			// unfreeze an input of the live funding tx. The channel filters;
			// anything it unregistered itself rides the dangling stash.
			if (newContribution?.topUpInputs?.length) {
				this.releaseStaleSelectionPledges(
					channel.unregisteredV2TopUpInputs(newContribution.topUpInputs)
				);
			}
			this.releaseDanglingV2Pledges(channel);
			return {
				ok: false,
				actions,
				error:
					firstError && 'message' in firstError
						? firstError.message
						: 'RBF request refused'
			};
		}
		this.processActions(peerPubkey, channel, actions);
		return { ok: true, actions };
	}

	/**
	 * Abort a splice operation.
	 */
	/**
	 * Unwind a splice whose input was spent elsewhere (issue #760), after the
	 * node has verified the conflict on chain and agreed it with the peer.
	 * The channel arm refuses unless the record is marked conflicted and the
	 * splice is neither confirmed, locked nor adopted.
	 */
	/**
	 * Open (or ride) our own quiescence handshake for a conflicted-splice
	 * revert request (issue #760). The stfu leaves here; the node sends
	 * SPLICE_CONFLICT on 'splice:conflict-request-ready'.
	 */
	requestSpliceConflictRevert(channelId: Buffer): ChannelResult {
		return this._dispatchChannelCall(channelId, (channel) =>
			channel.requestSpliceConflictRevert()
		);
	}

	/**
	 * End the quiescence session a conflict revert exchange opened, without
	 * a revert (issue #760): after agreed=0 on either side, or when the peer
	 * never answered and is being disconnected.
	 */
	abandonSpliceConflictRequest(channelId: Buffer): ChannelResult {
		return this._dispatchChannelCall(channelId, (channel) =>
			channel.abandonSpliceConflictRequest()
		);
	}

	private _dispatchChannelCall(
		channelId: Buffer,
		call: (channel: Channel) => ChannelAction[]
	): ChannelResult {
		const idHex = channelId.toString('hex');
		const channel = this.channels.get(idHex);
		if (!channel) {
			const error = `Channel not found: ${idHex}`;
			this.emit('error', channelId, error);
			return { ok: false, actions: [], error };
		}
		const peerPubkey = this.channelPeers.get(idHex);
		if (!peerPubkey) {
			const error = `Peer not found for channel: ${idHex}`;
			this.emit('error', channelId, error);
			return { ok: false, actions: [], error };
		}
		const actions = call(channel);
		this.processActions(peerPubkey, channel, actions);
		const errorAction = actions.find(
			(a): a is Extract<ChannelAction, { type: ChannelActionType.ERROR }> =>
				a.type === ChannelActionType.ERROR
		);
		return {
			ok: !errorAction,
			actions,
			...(errorAction
				? { ...refusalFields(errorAction), transient: errorAction.transient }
				: {})
		};
	}

	revertConflictedSplice(channelId: Buffer): ChannelResult {
		const idHex = channelId.toString('hex');
		const channel = this.channels.get(idHex);
		if (!channel) {
			const error = `Channel not found: ${idHex}`;
			this.emit('error', channelId, error);
			return { ok: false, actions: [], error };
		}
		const peerPubkey = this.channelPeers.get(idHex);
		if (!peerPubkey) {
			const error = `Peer not found for channel: ${idHex}`;
			this.emit('error', channelId, error);
			return { ok: false, actions: [], error };
		}
		const actions = channel.revertConflictedSplice();
		this.processActions(peerPubkey, channel, actions);
		const errorAction = actions.find(
			(a): a is Extract<ChannelAction, { type: ChannelActionType.ERROR }> =>
				a.type === ChannelActionType.ERROR
		);
		return {
			ok: !errorAction,
			actions,
			...(errorAction ? refusalFields(errorAction) : {})
		};
	}

	abortSplice(channelId: Buffer, reason?: string): ChannelResult {
		const idHex = channelId.toString('hex');
		const channel = this.channels.get(idHex);
		if (!channel) {
			const error = `Channel not found: ${idHex}`;
			this.emit('error', channelId, error);
			return { ok: false, actions: [], error };
		}
		const peerPubkey = this.channelPeers.get(idHex);
		if (!peerPubkey) {
			const error = `Peer not found for channel: ${idHex}`;
			this.emit('error', channelId, error);
			return { ok: false, actions: [], error };
		}

		// The splice:aborted event rides the channel's SPLICE_ABORTED action
		// through the dispatch below (issue #581): the channel arm that makes
		// the cancel decision is the one source of truth, so local aborts
		// that settle before the echo, disconnected aborts that never pass
		// through NORMAL, and repeated no-op cancels all behave correctly.
		const actions = channel.initiateSpliceAbort(reason);
		this.processActions(peerPubkey, channel, actions);
		return {
			ok: !actions.some((a) => a.type === ChannelActionType.ERROR),
			actions
		};
	}

	// ─────────────── Dual Funding (v2) ───────────────

	/**
	 * Abort an in-flight dual-funded open: the v2 twin of abortSplice, for a
	 * host that started an open on a third party's behalf and needs to release
	 * the peer's half of it when its own exchange fails (issue #612). Without
	 * it a failed direct-funding session leaves a live negotiation the peer
	 * keeps holding open.
	 *
	 * The channel is resolved by permanent id, by the permanent id of a
	 * temp-resident channel, and by temporary id, because a v2 open answers to
	 * all three at different points of its life. Channel.abortDualFunding owns
	 * every refusal (post-tx_signatures, fully signed, RBF in flight); this
	 * only routes and dispatches.
	 *
	 * `pending` says the tx_abort went out and the attempt is still fully live:
	 * a RECORDED attempt tears down only on the peer's echo, and a disconnect
	 * before it resumes the negotiation. A caller holding an obligation to a
	 * third party must not read that as a release.
	 */
	abortDualFundedOpen(
		channelId: Buffer,
		reason?: string
	): { ok: boolean; error?: string; pending?: boolean } {
		const idHex = channelId.toString('hex');
		const channel =
			this.channels.get(idHex) ??
			this.findChannelByChannelIdInTemp(channelId) ??
			this.tempChannels.get(idHex);
		if (!channel) return { ok: false, error: `Channel not found: ${idHex}` };
		const peerPubkey = this.findPeerForChannel(channel);
		if (!peerPubkey) {
			return { ok: false, error: `Peer not found for channel: ${idHex}` };
		}
		const actions = channel.abortDualFunding(reason);
		// A refusal comes back as a bare local ERROR with no wire message, and
		// dispatching it would tear down a channel the refusal exists to
		// protect (the same read abortDualFunding's own callers apply).
		const refusal = actions.find((a) => a.type === ChannelActionType.ERROR) as
			| { message?: string }
			| undefined;
		if (
			refusal &&
			!actions.some((a) => a.type === ChannelActionType.SEND_MESSAGE)
		) {
			return {
				ok: false,
				error: refusal.message ?? 'dual-funding abort refused'
			};
		}
		try {
			this.processActions(peerPubkey, channel, actions);
		} finally {
			// A pre-record abort kills the negotiation on the spot, so nothing
			// will ever answer for this channel again and leaving it registered
			// strands an ERRORED lifecycle in the maps and in listChannels. The
			// echo normally reaches handleTxAbortMsg, which removes it there, but
			// a peer that never echoes (or a dispatch that throws) would leave it
			// until the disconnect sweep. A RECORDED attempt is not abandoned and
			// is deliberately untouched: it tears down on the echo.
			if (channel.isAbandonedV2Open()) {
				const id = channel.getChannelId() ?? channel.getTemporaryChannelId();
				if (this.removeCurrentChannelLifecycle(peerPubkey, channel)) {
					this.emitContained('channel:abandoned', id, 'v2 open aborted');
					this.releaseAbandonedV2Pledges(channel);
				}
			}
		}
		return { ok: true, pending: channel.isV2AbortAwaitingEcho() };
	}

	/**
	 * Open a dual-funded channel (v2) with a peer.
	 *
	 * opts.trusted opens it zero-conf (see openChannel): the zero_conf channel
	 * type is added to the negotiated type and both sides fast-track
	 * channel_ready after tx_signatures. Requires the peer in the trusted set.
	 *
	 * opts.contribution registers the opener's funding inputs (possibly
	 * carrying EXTERNAL ones, issue #572) BEFORE the open_channel2 is
	 * dispatched, so it wins over auto-funding in every message ordering,
	 * including a fully synchronous transport whose accept_channel2 is
	 * processed inside this call. Registering on the returned Channel after
	 * this call returns also works, but only when the accept cannot arrive
	 * first (any asynchronous transport). Not combinable with fundMax,
	 * fundingUtxos or a lease request; the node-level openChannelV2 refuses
	 * those combinations up front.
	 */
	createDualFundedChannel(
		peerPubkey: string,
		params: IDualFundingParams,
		opts?: {
			trusted?: boolean;
			contribution?: { inputs: ISpliceWalletInput[]; changeScript: Buffer };
		}
	): Channel {
		if (opts?.trusted && !this.zeroConfManager.canOpenZeroConfTo(peerPubkey)) {
			throw new Error(
				`Peer ${peerPubkey} is not in the trusted set; add it with addTrustedPeer (or let it register a JIT receive intent) before a trusted open`
			);
		}
		// V2 establishment is conditioned on NEGOTIATED option_dual_fund on
		// the explicit API too: the generic openChannel routes by these
		// bits, but openChannelV2 arrives here directly, and without the
		// same enforcement a masked vector (preferTaproot masks dual_fund
		// because taproot v2 signing does not exist) or an unsupporting
		// peer would still get an OPEN_CHANNEL2, a burned key index and a
		// retained temp channel for a negotiation that cannot complete.
		// With a real peer manager the peer must be connected, init-complete
		// and advertising the bit; a manager driven without one (unit
		// harnesses) negotiates for itself and is left alone.
		if (
			this.config.localFeatures !== undefined &&
			!this.config.localFeatures.hasFeature(Feature.DUAL_FUND)
		) {
			throw new Error(
				'Cannot open a dual-funded (v2) channel: this node does not advertise option_dual_fund'
			);
		}
		if (this.peerManager) {
			const peer = this.peerManager.getPeer(peerPubkey);
			if (!peer) {
				throw new PeerError(
					PeerErrorCode.NOT_CONNECTED,
					`Not connected to peer ${peerPubkey}`
				);
			}
			const remoteInit = peer.getRemoteInit();
			if (!remoteInit) {
				throw new Error(
					`Peer ${peerPubkey} has not completed init; cannot verify option_dual_fund`
				);
			}
			if (!remoteInit.features.hasFeature(Feature.DUAL_FUND)) {
				throw new Error(
					`Peer ${peerPubkey} did not advertise option_dual_fund`
				);
			}
		}
		// Resolve and validate the channel_type BEFORE any state exists for
		// it: a refused type must burn no key index and retain no channel.
		// CLN requires the channel_type TLV on open_channel2 (tx_abort:
		// "open_channel2 missing channel_type"). Default it to
		// static_remotekey plus anchors when preferred; the legacy open's
		// taproot default is deliberately NOT mirrored here, because taproot
		// v2 signing does not exist and validateV2ChannelType refuses the
		// bit outright (a preferTaproot node cannot reach this path through
		// the node API anyway: the global dual_fund mask throws above).
		let channelType = params.channelType;
		if (!channelType) {
			const typeFlags = FeatureFlags.empty();
			typeFlags.setCompulsory(Feature.STATIC_REMOTE_KEY);
			if (this.config.preferAnchors) {
				typeFlags.setCompulsory(Feature.ANCHOR_ZERO_FEE_HTLC);
			}
			channelType = typeFlags.toBuffer();
		}
		// Trusted zero-conf: the intent must ride in channel_type (BOLT 2
		// feature 50) or the acceptor treats this as an ordinary open and
		// answers with a real confirmation depth. BOLT 9 makes option_zeroconf
		// depend on option_scid_alias (a vector MUST include its transitive
		// dependencies), and BOLT 2 forbids announcing a channel whose type
		// carries option_scid_alias, so the open goes out private.
		let channelFlags = params.channelFlags;
		if (opts?.trusted) {
			const typeFlags = FeatureFlags.fromBuffer(channelType);
			typeFlags.setCompulsory(Feature.SCID_ALIAS);
			typeFlags.setCompulsory(Feature.ZERO_CONF);
			channelType = typeFlags.toBuffer();
		}
		// BOLT 2: a channel whose type carries option_scid_alias MUST NOT
		// be announced. Enforced on the RESOLVED type, so an explicit alias
		// type from a caller is forced private exactly like a trusted open,
		// instead of going out with the default announce flag.
		if (hasScidAliasChannelType(channelType)) {
			channelFlags = (channelFlags ?? 0x01) & ~0x01;
		}
		const asset = isAssetOpeningType(channelType.toString('hex'));
		const final = asset || isFinalTaprootTypeHex(channelType.toString('hex'));
		const typeRefusal = final
			? this.finalOpeningRefusal(
					peerPubkey,
					channelType,
					channelFlags,
					!!(
						params.requestFunds ||
						params.willFund ||
						opts?.trusted ||
						opts?.contribution
					)
			  )
			: validateV2ChannelType(
					channelType,
					this.config.localFeatures,
					this.peerManager?.getPeer(peerPubkey)?.getRemoteInit()?.features
			  );
		if (typeRefusal) {
			throw new Error(`Cannot open a dual-funded (v2) channel: ${typeRefusal}`);
		}
		const over = final && this.finalCapacityLimit(params.fundingSatoshis);
		if (over)
			throw new Error(`Cannot open a dual-funded (v2) channel: ${over}`);
		if (asset)
			this.assetOpening!.contribution(peerPubkey, true, params.fundingSatoshis);
		const convertible =
			final && !asset && this.convertibleOpening(peerPubkey, channelType);
		// openChannelV2 arrives here rather than through openChannel, so the
		// guard has to be on both, or half the opens escape it.
		this._assertNamespaceCanRecordANewChannel();
		const chKeys = this.deriveKeysForNewChannel();
		const localConfig = this.config.localConfig || DEFAULT_CHANNEL_CONFIG;
		const state = createOpenerState({
			temporaryChannelId: randomBytes(32),
			fundingSatoshis: params.fundingSatoshis,
			pushMsat: 0n,
			localConfig: convertible
				? assetTypeChannelConfig(localConfig)
				: localConfig,
			localBasepoints: chKeys.basepoints,
			localPerCommitmentSeed: chKeys.perCommitmentSeed
		});

		if (opts?.trusted) {
			state.zeroConfEnabled = true;
			state.trustedPeer = true;
			state.minimumDepth = 0;
		}

		const signer = this.makeSigner(
			chKeys.channelIndex,
			chKeys.fundingPrivkey,
			chKeys.htlcBasepointSecret
		);
		const channel = new Channel(state, signer);
		channel.setBlockHeight(this._currentBlockHeight);
		if (this.config.chainHash) {
			channel.announcementChainHash = this.config.chainHash;
		}
		channel.channelKeyIndex = chKeys.channelIndex;

		// The channel signs with chKeys, so it MUST advertise chKeys on the wire —
		// otherwise the funding pubkey (2-of-2) and the revocation basepoint (which
		// the v2 channel_id is derived from) would not match what the peer sees.
		// Override the caller's key material with the channel's own (mirrors the
		// acceptor path in handleOpenChannel2). In the common case (no per-channel
		// key deriver) these are already equal.
		if (hasScidAliasChannelType(channelType)) {
			state.announceChannel = false;
		}
		// The opener's own record follows the flag it puts on the wire, so a
		// private open never has this side signing announcement_signatures
		// for a channel it told the peer not to announce.
		if (((channelFlags ?? 0x01) & 0x01) === 0) {
			state.announceChannel = false;
		}

		const alignedParams: IDualFundingParams = {
			...(convertible ? assetTypeChannelConfig(params) : params),
			...(asset &&
				this.config.finalOpening?.storage.canSpliceDualFundedAssets && {
					maxAcceptedHtlcs: Math.min(
						params.maxAcceptedHtlcs,
						this.maxAssetHtlcs()
					)
				}),
			chainHash: params.chainHash ?? this.config.chainHash,
			channelType,
			channelFlags,
			localBasepoints: chKeys.basepoints,
			localPerCommitmentSeed: chKeys.perCommitmentSeed,
			secondPerCommitmentPoint: perCommitmentPointFromSecret(
				generateFromSeed(chKeys.perCommitmentSeed, 0xffffffffffffn - 1n)
			)
		};

		channel.setMaxFundingSatoshis(this.maxFundingForPeer(peerPubkey));
		if (final) enrollFinalNegotiation(channel, asset);
		else this.configureZeroReserve(channel, peerPubkey);
		// initiateOpenV2 derives the BOLT-2 temporary_channel_id from our
		// revocation basepoint (replacing the random stub), so key tempChannels
		// AFTER it runs — otherwise accept_channel2 (which echoes the derived id)
		// would not route back to this channel.
		const actions = channel.initiateOpenV2(alignedParams);
		const tempId = channel.getTemporaryChannelId().toString('hex');
		if (this.channelIdInUse(tempId)) {
			throw new Error(
				'Cannot open a dual-funded (v2) channel: temporary channel_id is already in use'
			);
		}
		this.tempChannels.set(tempId, channel);
		this.channelPeers.set(tempId, peerPubkey);
		// Registered BEFORE the open_channel2 dispatch below: a synchronous
		// transport can deliver accept_channel2 inside processActions, and
		// autoFundDualFundedOpen must already see this contribution then.
		if (opts?.contribution) {
			channel.setDualFundingContribution(
				opts.contribution.inputs,
				opts.contribution.changeScript,
				alignedParams.fundingSatoshis,
				alignedParams.fundingFeeratePerkw
			);
		}
		try {
			this.processActions(peerPubkey, channel, actions);
		} catch (err) {
			// The registration above happens BEFORE the dispatch, so a throw here
			// leaves a temp channel and a peer binding for a negotiation whose
			// caller got an exception instead of the handle it would need to
			// unwind them. Nothing else can reach this channel again, so it goes
			// with the throw rather than answering an accept_channel2 nobody is
			// waiting for.
			this.removeCurrentTempChannel(peerPubkey, channel);
			this.releaseErroredTempV2Pledges(channel);
			throw err;
		}

		this.emit('channel:opened', channel.getTemporaryChannelId());
		return channel;
	}

	/**
	 * A refusal of a channel that already has a state machine: the wire half
	 * (when the id can carry one) followed by the local ERROR the dispatcher
	 * unwinds with. The manager-layer twin of Channel.refuseWithWireError, and
	 * the wire action LEADS for the same reason it does there.
	 *
	 * @param channelId - The scope the peer keys this negotiation by
	 * @param reason - Human-readable text for both halves
	 * @returns The actions to dispatch, never empty
	 */
	private refusalActions(channelId: Buffer, reason: string): ChannelAction[] {
		const payload = wireErrorPayloadFor(channelId, reason);
		const local: ChannelAction = {
			type: ChannelActionType.ERROR,
			message: reason
		};
		if (!payload) return [local];
		return [
			{
				type: ChannelActionType.SEND_MESSAGE,
				messageType: MessageType.ERROR,
				payload
			},
			local
		];
	}

	/**
	 * Refuse an inbound open before any channel state is retained.
	 *
	 * `reason` is the local diagnostic: it goes on the 'error' event, where
	 * the operator reads it. `wireReason` is what the peer is told, the same
	 * text unless the caller has something to keep to itself (issue #906).
	 */
	private refuseInboundOpen(
		peerPubkey: string,
		channelId: Buffer,
		reason: string,
		wireReason: string = reason
	): void {
		// The open is still refused when the id cannot carry the wire half
		// (wireErrorPayloadFor says which ids those are), just silently: there
		// is no id we could answer under that means what we mean. Encoding sits
		// inside the guard with the send, so no failure on the way to the wire
		// can cost the local refusal diagnostic the finally owes.
		try {
			const payload = wireErrorPayloadFor(channelId, wireReason);
			if (payload) {
				this.sendMessage(peerPubkey, MessageType.ERROR, payload);
			}
		} catch {
			// The wire attempt already happened. Keep the local refusal diagnostic
			// singular even when a synchronous outbound observer throws.
		} finally {
			this.emitContained('error', channelId, reason);
		}
	}

	finalSpliceDust(id: string): bigint {
		const terms =
			this.config.finalOpening?.storage.loadFinalOpeningSession(id)?.terms;
		if (!terms) throw new Error('Missing final splice terms');
		return BigInt(
			Math.max(546, terms.localDustLimitSatoshis, terms.remoteDustLimitSatoshis)
		);
	}
	/**
	 * #2187 Step 7, 7c (1.3): a channel of the profile restored at this
	 * start, reestablished, connected and with its live funding verified
	 * emits its one `channel:restore-ready`; with `pump`, what waited in the
	 * transport for that funding goes first (1.5). The entry goes only after
	 * the reads that can throw. Never throws.
	 */
	private assetPaymentsFundingVerified(id: string, pump: boolean): void {
		if (!this.assetPaymentsAwaitingFunding.has(id)) return;
		try {
			if (
				!this.finalTransport?.connected(id) ||
				this.assetUpdateHeight(id) === undefined
			)
				return;
		} catch (err) {
			this.emitContained(
				'error',
				Buffer.from(id, 'hex'),
				err instanceof Error ? err.message : String(err)
			);
			return;
		}
		this.assetPaymentsAwaitingFunding.delete(id);
		if (pump) this.assetUpdates?.fundingVerified(id);
		this.emitContained('channel:restore-ready', Buffer.from(id, 'hex'));
	}
	/**
	 * An event that can verify a channel's live funding (#2310): a stored
	 * close takes the step it waited for, whether or not the channel was
	 * restored at this start, then a restored channel's payments go, as at
	 * a block. Never throws.
	 */
	private assetFundingVerified(id: string): void {
		this.assetClose?.wake(id);
		this.assetPaymentsFundingVerified(id, true);
	}
	/**
	 * A channel's asset splice gate went from closed to open, by any writer
	 * (#2324): what waited in the update transport while it was closed, as
	 * a chain check that could not prove the splice leaves it, goes now and
	 * not at the next block. The close took its step at the same opening, in
	 * the depth's own wake (#2310). Only on an established connection, whose
	 * reestablish queued the transport's resume first. The transport queues
	 * the pump behind what its queue holds, so nothing runs here. Never
	 * throws.
	 */
	private assetSpliceGateOpened(id: string): void {
		if (!this.finalTransport?.connected(id)) return;
		this.assetUpdates?.fundingVerified(id);
	}
	/**
	 * A check of an asset splice ended with the splice proved and available
	 * (#2324): the watcher's, or a re-proof at the peer's splice_locked or a
	 * reconnect. The gate stays open through the check (#2304), but the
	 * update height is gone for it, so updates wait. With the gate open now,
	 * no reopening follows to move them, so the check's end does; with it
	 * closed, the reopening the gate's next evaluation makes does
	 * (`assetSpliceGateOpened`). A check that a newer one superseded moves
	 * nothing: the newer one's end does. Never throws: a read that throws is
	 * reported, not taken as the check's failure.
	 */
	private assetSpliceChecked(id: string, txid: string): void {
		try {
			if (
				!this.finalTransport?.hasDepth(id) ||
				!this.assetSpliceConfirmation?.hasCurrentProof(id, txid) ||
				!this.isAssetSpliceFundingAvailable(id, txid)
			)
				return;
		} catch (error) {
			this.emitContained(
				'error',
				Buffer.from(id, 'hex'),
				error instanceof Error ? error.message : String(error)
			);
			return;
		}
		this.assetSpliceGateOpened(id);
	}
	/**
	 * An asset channel of the private splice profile is ready on this
	 * connection (#2238). Never throws: it runs inside the transport's queue,
	 * where a throw would read as the peer's fault.
	 */
	private assetPaymentsUsable(id: string): void {
		try {
			if (!this.assetPaymentsChannel(id)) return;
		} catch {
			// Unreadable now: the next reconnect tells it.
			return;
		}
		this.emitContained('channel:asset-usable', Buffer.from(id, 'hex'));
	}
	private assetUpdateHeight(id: string): number | undefined {
		const height = this._currentBlockHeight;
		if (height < 1 || this.finalObservedClose.has(id)) return;
		const openingAtDepth = this.finalTransport?.hasDepth(id);
		const store = this.config.finalOpening?.storage;
		// A recorded channel (#2151 Step 5a, 5.1 and v2.4 item 2): an asset
		// record's height once its conversion is confirmed, with no released
		// entry; a plain record has none, and nor has a held one (#2151 Step
		// 5b, v1.1 item 7).
		const record = store && channelTypeRecordsOf(store, id).at(-1);
		if (record) {
			if (!this.assetRecordLive(id, record)) return;
		} else if (
			!store?.canSpliceDualFundedAssets ||
			!this.assetSpliceConfirmation?.hasChannel(id)
		)
			return openingAtDepth ? height : undefined;
		// The era's live funding by era 0's rule, a record's era too (#2151
		// Step 5c2b1, section 6, v1.1 item 6 and v1.2 item 1): only the depth
		// source follows the era. An adopted splice gives the height by its
		// own depth, the coordinator's current proof and its
		// availability; with none, the era's root does: the opening at depth,
		// or the record's funding at its lock depth (the record's member
		// stands in as the active receipt until an in-era import). Only when
		// that gives none, the pending block below.
		const funding = store!.loadAssetSpliceFundingInfo(id);
		if (funding.reconciliation || funding.awaitingImport) return;
		const adopted =
			record &&
			funding.active?.candidate.fundingTxid ===
				bitcoin.Transaction.fromHex(record.funding.fundingTxHex).getId()
				? undefined
				: funding.active;
		if (adopted) {
			const txid = adopted.candidate.fundingTxid;
			const mined = this.finalObservedFunding.get(id)?.get(txid)?.height;
			if (
				mined !== undefined &&
				height - mined + 1 >= adopted.minimumDepth &&
				this.assetSpliceConfirmation?.hasCurrentProof(id, txid, mined) &&
				this.isAssetSpliceFundingAvailable(id, txid)
			)
				return height;
		} else if (record ? this.recordAtDepth(id, record) : openingAtDepth)
			return height;
		// A mined replacement spends its parent before the bilateral lock matures.
		// Updates still sign every live branch and cannot advance the funding lock.
		const eligible = funding.pending.filter(({ candidate }) => {
			const txid = candidate.fundingTxid;
			const mined = this.finalObservedFunding.get(id)?.get(txid)?.height;
			return (
				mined !== undefined &&
				mined > 0 &&
				mined <= height &&
				this.assetSpliceConfirmation?.hasCurrentInclusion(id, txid, mined)
			);
		});
		if (eligible.length !== 1) return;
		const [e] = eligible;
		return releasedAssetUpdateFunding(store!, id, e.candidate, e.finalDigest)
			? height
			: undefined;
	}
	/**
	 * Whether the adopted splice a channel lives on is still available while
	 * a check proves it again (#2398): the update height's rule for it, less
	 * the running check's own proof. A change admitted now waits in the
	 * outbox for that check's end (`assetSpliceChecked`); no round starts
	 * before it.
	 */
	private assetSpliceReproving(id: string): boolean {
		const height = this._currentBlockHeight;
		const store = this.config.finalOpening?.storage;
		if (
			height < 1 ||
			this.finalObservedClose.has(id) ||
			!store?.canSpliceDualFundedAssets ||
			!this.assetSpliceConfirmation?.hasChannel(id)
		)
			return false;
		const record = channelTypeRecordsOf(store, id).at(-1);
		if (record && !this.assetRecordLive(id, record)) return false;
		const { active, reconciliation, awaitingImport } =
			store.loadAssetSpliceFundingInfo(id);
		if (!active || reconciliation || awaitingImport) return false;
		const txid = active.candidate.fundingTxid;
		const mined = this.finalObservedFunding.get(id)?.get(txid)?.height;
		return (
			mined !== undefined &&
			mined > 0 &&
			height - mined + 1 >= active.minimumDepth &&
			this.assetSpliceConfirmation.status(id, txid)?.available === true
		);
	}
	async startAssetSpliceUpdate(
		channelId: Buffer,
		changes: readonly AssetUpdateChange[]
	): Promise<void> {
		if (!this.assetUpdates || channelId.length !== 32)
			throw Error(
				'Asset commitment updates require the original enrolled wallet and update signer'
			);
		await this.assetUpdates.start(channelId.toString('hex'), changes);
	}

	async startAssetSplice(
		id: Buffer,
		options: IStartAssetSplice
	): Promise<void> {
		if (!Buffer.isBuffer(id) || id.length !== 32 || !this.assetSplice)
			throw Error(
				'Asset splicing requires an enrolled wallet and its splice provider'
			);
		await this.assetSplice.start(id.toString('hex'), options);
	}
	startFinalSplice(id: Buffer, plan: FinalSplicePlan): void {
		const hex = id.toString('hex');
		const refused = this.conversionRefusal(hex, true);
		if (refused) throw new Error(refused);
		const r = this.config.finalOpening;
		const peer = r?.storage.loadFinalOpeningSession(hex)?.peer;
		const features =
			peer && this.peerManager?.getPeer(peer)?.getRemoteInit()?.features;
		if (
			!this.finalSplice ||
			!this.finalTransport?.updatesReady(hex) ||
			!features ||
			![Feature.SPLICE, Feature.QUIESCE].every(
				(f) =>
					features.hasFeature(f) && this.config.localFeatures?.hasFeature(f)
			)
		)
			throw new Error(
				'Final splice requires live funding and negotiated quiescence and splicing'
			);
		this.finalSplice.start(hex, plan);
	}
	async retryAssetSpliceLocks(channelId: string): Promise<void> {
		await this.assetSpliceConfirmation?.retry(channelId);
		this.settleAssetSpliceDepth(channelId);
		// An adopted splice's availability (#2187 Step 7, 7c, 1.4 (d); #2310).
		this.assetFundingVerified(channelId);
	}
	/**
	 * A lock that completes off the chain scan, on the peer's splice_locked
	 * or a deferred lock's retry, can adopt or prove a splice after that
	 * block's scan left the depth gate false, and no scan asks again until
	 * the next check. So the gate is settled here, once the coordinator has
	 * sent our own lock, as the plain splice's adoption settles it (#2300).
	 * The coordinator settles it too when an import lands, whichever
	 * observation asked it (#2333): after a restart the journal's import is
	 * asked again, and its answer can come after the gate's last evaluation,
	 * as at the reconnect's proof, which no report follows. An opening wakes
	 * what the depth's own opening wakes (#2310, #2324). Never throws.
	 */
	private settleAssetSpliceDepth(id: string): void {
		try {
			this.updateFinalDepth(id);
		} catch (error) {
			this.emitContained(
				'error',
				Buffer.from(id, 'hex'),
				error instanceof Error ? error.message : String(error)
			);
		}
	}
	restoreAssetSpliceWatches(channelId?: string): void {
		this.assetSpliceConfirmation?.restore(channelId);
	}
	/** Expose a refresh only for a previously confirmed unspent parent while its exact scan ticket is active. */
	beginFinalFundingObservation(
		id: string,
		txid: string,
		index: number,
		minimumDepth: number,
		current: () => boolean
	): (() => void) | undefined {
		const height = this.finalObservedFunding.get(id)?.get(txid)?.height;
		if (
			!this.config.finalOpening?.storage.canSpliceDualFundedAssets ||
			!height ||
			height < 1 ||
			this._currentBlockHeight - height + 1 < minimumDepth
		)
			return;
		const key = id + '/' + txid + ':' + index;
		this.finalFundingChecks.set(key, current);
		return () => {
			if (this.finalFundingChecks.get(key) === current)
				this.finalFundingChecks.delete(key);
		};
	}
	suspendAssetSpliceFunding(id: string, txid: string): void {
		this.assetSpliceConfirmation?.suspend(id, txid);
	}
	isAssetSpliceFundingAvailable(id: string, txid: string): boolean {
		const height = this.finalObservedFunding.get(id)?.get(txid)?.height;
		if (
			height !== undefined &&
			height > 0 &&
			this.assetSpliceConfirmation?.status(id, txid)?.available === true
		)
			return true;
		// An asset record's own funding has no splice entry: it is available
		// once the record is confirmed and at depth (#2151 Step 5c2b1, section
		// 3), the rule of the update height's record arm.
		const storage = this.config.finalOpening?.storage;
		const record = storage && channelTypeRecordsOf(storage, id).at(-1);
		return (
			!!record &&
			bitcoin.Transaction.fromHex(record.funding.fundingTxHex).getId() ===
				txid &&
			this.assetRecordAtDepth(id, record)
		);
	}
	hasAssetSpliceWatch(id: string, txid: string): boolean {
		return !!this.assetSpliceConfirmation?.has(id, txid);
	}
	isAssetSpliceSuccessor(
		id: string,
		txid: string,
		parentOutpoint: string
	): boolean {
		return (
			this.assetSpliceConfirmation?.fundingSpend(id, txid, [parentOutpoint]) ===
			'splice'
		);
	}
	/**
	 * The chain watcher's call once a transaction spends a final funding
	 * outpoint 6 deep (#2187 Step 6d, 3.1 with v1.1 MUST-4): the anchor
	 * groups of that outpoint's commitments end with that spend. Behind the
	 * switch and the host's version, for a store that recovers asset
	 * splices and holds the channel's opening; the current type is not
	 * read, since a conversion makes the channel plain at its adoption. Under
	 * mainnet's rules they are of every final channel, and the channel's close
	 * ends those of its other fundings too. An agreed close ends after them:
	 * the groups' coins do not wait for the wallet host's answer (#2283).
	 */
	async endAssetAnchorGroups(
		id: string,
		outpoint: string,
		spender: () => Promise<Buffer>
	): Promise<void> {
		const storage = this.config.finalOpening?.storage;
		try {
			if (
				storage &&
				(this.finalRules()
					? recordsClaims(storage)
					: assetSplicePayments.enabled &&
					  this.config.auxiliaryChannels?.dualFunding
							?.assetSplicePaymentsVersion === 1 &&
					  storage.canRecoverAssetSplice) &&
				storage.loadFinalOpeningSession(id)
			)
				await endAnchorGroups(
					storage,
					id,
					outpoint,
					spender,
					this.finalRules() ? this.finalObservedClose.get(id)?.txid : undefined
				);
		} finally {
			await this.endAssetClose(id, outpoint, spender);
		}
	}
	/**
	 * The funding output an agreed close of an asset channel spends is spent 6
	 * deep (#2226). By the close, the host imports this side's outputs, and a
	 * record says that it took them (#2403), so a start with no host asks for
	 * none. A host that is there is asked again at each start, since it may
	 * have lost its own records. By any other transaction, such as a
	 * commitment, the host hears once that the close can no longer confirm
	 * (#2283), and a record says so; with no host, nobody is told. A throw is
	 * tried again at the next block, as the caller's other work is.
	 */
	async endAssetClose(
		id: string,
		outpoint: string,
		spender: () => Promise<Buffer>
	): Promise<void> {
		const storage = this.config.finalOpening?.storage;
		const host = this.config.auxiliaryChannels?.dualFunding;
		const agreed = storage?.loadFinalSimpleClose(id)?.asset?.agreed;
		if (!storage || !agreed) return;
		const spends = (tx: bitcoin.Transaction): boolean =>
			tx.ins.some(
				(input) =>
					Buffer.from(input.hash).reverse().toString('hex') +
						':' +
						input.index ===
					outpoint
			);
		const closing = bitcoin.Transaction.fromHex(agreed.transaction);
		if (!spends(closing)) return;
		const raw = await spender();
		const tx = bitcoin.Transaction.fromBuffer(raw);
		const mutual = storage.matchFinalSimpleCloseSpend(
			id,
			raw,
			this.config.finalOpening!.root
		);
		// The close itself with no signature of this side on record, as after a
		// restored backup, releases nothing: its outputs need the proofs.
		if (!mutual && (tx.getId() === closing.getId() || !spends(tx))) return;
		const imported = assetCloseImportedKey(id);
		if (!completeAssetCloseHost(host)) {
			if (!mutual || storage.finalSponsoredClaim(id, imported)) return;
			throw new Error('Asset close confirmation requires its wallet host');
		}
		const receipt = {
			channelId: id,
			peer: storage.loadFinalOpeningSession(id)!.peer,
			attempt: Buffer.from(agreed.attempt, 'hex')
		};
		if (!mutual) {
			const told = assetCloseAbandonedKey(id, agreed.attempt);
			if (storage.finalSponsoredClaim(id, told)) return;
			await host.abandonClose(
				receipt,
				'Asset close can no longer confirm: ' +
					tx.getId() +
					' spent the funding output'
			);
			storage.finalSponsoredClaim(id, told, agreed.transaction);
			return;
		}
		await host.confirmClose({
			...receipt,
			finalDigest: agreed.finalDigest,
			txid: tx.getId(),
			transaction: raw
		});
		storage.finalSponsoredClaim(id, imported, raw.toString('hex'));
		this.finalCloses.imported(id, tx.getId());
	}
	async observeAssetSpliceFunding(
		id: string,
		txid: string,
		height: number | undefined,
		prove: AssetSpliceInclusionLookup,
		current: () => boolean,
		proveMempoolParent?: AssetSpliceParentLookup,
		unspent?: boolean,
		/** The chain watcher's tip (#2417), else the manager's. */
		tip?: number,
		/** Told once the chain's part is read, before a wait for the wallet host. */
		proved?: () => void
	): Promise<void> {
		await this.assetSpliceConfirmation?.observe(
			id,
			txid,
			height,
			prove,
			current,
			proveMempoolParent,
			unspent,
			tip ?? (this._currentBlockHeight || undefined),
			proved
		);
		this.assetSpliceChecked(id, txid);
	}
	/** Whether a released conversion candidate has a lock entry (#2151 Step 5a, 2.3): the chain watcher's conversion case. */
	hasConversionLock(id: string, txid: string): boolean {
		return !!this.conversionLock?.has(id, txid);
	}
	/** Whether a view newer than `tip` left an adopted conversion out (#2417). */
	conversionLeftOutAfter(id: string, txid: string, tip: number): boolean {
		return !!this.conversionLock?.leftOutAfter(id, txid, tip);
	}
	/**
	 * The chain watcher's observation of a released conversion candidate
	 * (#2151 Step 5a, 2.3): `prove` is the backend's inclusion lookup with
	 * no recovery, absent when the backend has none. Since #2151 Step 5b also
	 * the adopted candidate after its confirmation (6.1), with the watcher's
	 * tip (v1.1 item 1), else the manager's. `unspent`: the watcher's scan
	 * found the candidate's output unspent (#2383).
	 */
	async observeConversionFunding(
		id: string,
		txid: string,
		height: number | undefined,
		prove: ConversionInclusionLookup | undefined,
		fresh: () => boolean,
		tip?: number,
		unspent?: boolean
	): Promise<void> {
		// A clean absence (no height) sends our signed candidate again,
		// before the lock's await (#2151 Step 6c2, section 1). It never
		// throws.
		if (height === undefined)
			this.assetConversion?.candidateAbsent(
				id,
				txid,
				tip ?? this._currentBlockHeight,
				fresh
			);
		await this.conversionLock?.observe(
			id,
			txid,
			height,
			prove,
			fresh,
			tip ?? this._currentBlockHeight,
			unspent
		);
	}
	async receiveAssetSpliceLocked(
		peer: string,
		payload: Buffer
	): Promise<boolean> {
		let received: boolean;
		try {
			received =
				(await this.assetSpliceConfirmation?.receive(peer, payload)) ?? false;
		} catch (error) {
			// The gate stayed open for the re-proof, and no report follows its
			// failure to close it (#2304).
			this.settleAssetSpliceDepth(payload.subarray(0, 32).toString('hex'));
			throw error;
		}
		if (received) {
			const lock = decodeSpliceLockedMessage(payload);
			const channel = lock.channelId.toString('hex');
			this.assetSpliceChecked(
				channel,
				Buffer.from(lock.fundingTxid!).reverse().toString('hex')
			);
			this.settleAssetSpliceDepth(channel);
			// The lock can make the funding live: a stored close goes (#2310).
			this.assetClose?.wake(channel);
		}
		// An adopted splice's availability (#2187 Step 7, 7c, 1.4 (d)).
		for (const id of [...this.assetPaymentsAwaitingFunding])
			this.assetPaymentsFundingVerified(id, true);
		return received;
	}
	/**
	 * An older copy of the data meets a splice that came after it as an unknown
	 * transaction, which has not the form of a commitment and spends a funding.
	 * The close that pays this side is on an output of it then, so those that
	 * can be the channel's are watched. True where `tx` spends such an output
	 * itself: that can be its owner's own payment, and closes no channel. Where
	 * the data does not read, `tx` counts as a close, and the next report of it
	 * looks again.
	 */
	private followLaterFunding(
		id: string,
		tx: bitcoin.Transaction,
		spends: readonly string[]
	): boolean {
		const readers = finalBranchReaders(this.config.finalOpening!.storage);
		if (!readers || hasCommitmentForm(tx)) return false;
		try {
			const spent = readers
				.finalFundingReferences(id)
				.find((f) => spends.includes(f.txid + ':' + f.outputIndex));
			for (const ref of readers.noteLaterFundings(id, tx))
				this.watchFinalSplice(id, ref);
			return spent?.source === 'later';
		} catch (error) {
			this.emitContained(
				'error',
				Buffer.from(id, 'hex'),
				'Later funding not read: ' + describeThrown(error)
			);
			return false;
		}
	}

	private watchFinalSplice(
		id: string,
		ref: Pick<IFinalFundingReference, 'fundingTxHex' | 'fundingOutputIndex'>,
		depth?: number
	): void {
		const opening = this.config.finalOpening!.storage.loadFinalOpening(id)!;
		const tx = bitcoin.Transaction.fromHex(ref.fundingTxHex),
			output = tx.outs[ref.fundingOutputIndex];
		this.emit(
			'watch:final-opening',
			Buffer.from(id, 'hex'),
			tx.getId(),
			ref.fundingOutputIndex,
			depth ?? opening.minimumDepth,
			output.script,
			output.value,
			true
		);
	}
	finalSpliceQuiescent(id: string): boolean {
		const attempts =
			this.config.finalOpening?.storage.loadFinalSpliceAttempts(id);
		const latest = attempts?.[attempts.length - 1];
		return (
			!!latest &&
			!latest.adopted &&
			(!!latest.awaitingAbortEcho ||
				(latest.aborted !== undefined
					? !latest.inputsReleased
					: !latest.funded ||
					  latest.rbf === 'quiescent' ||
					  latest.rbf === 'refused' ||
					  (!!latest.localLock && !!latest.peerLock)))
		);
	}

	private watchFinalOpening(candidate: IFinalOpeningCandidate): void {
		const tx = bitcoin.Transaction.fromHex(candidate.fundingTxHex);
		// A recorded type change arms no asset marker in #2151 step 2a: the
		// record's funding is watched by `restoreFinalOpeningBroadcasts` and,
		// before the adoption, by the released entry (#2151 Step 5a, 6.1).
		if (
			isAssetOpeningType(candidate.channelType) &&
			!this.assetCollateral.has(candidate.channelId) &&
			!channelTypeRecordsOf(
				this.config.finalOpening?.storage ?? {},
				candidate.channelId
			).length
		) {
			this.assetFundingChannels.set(tx.getId(), candidate.channelId);
			this.assetCollateral.set(candidate.channelId, {
				accepted: false,
				confirmed: false,
				present: false
			});
		}
		this.emit(
			'watch:final-opening',
			Buffer.from(candidate.channelId, 'hex'),
			tx.getId(),
			candidate.fundingOutputIndex,
			candidate.minimumDepth,
			tx.outs[candidate.fundingOutputIndex].script,
			tx.outs[candidate.fundingOutputIndex].value
		);
	}

	/** The current type is asset (#2151): the latest record's, else the opening's evidence. */
	private currentAssetType(id: string, openingAsset: boolean): boolean {
		const storage = this.config.finalOpening?.storage;
		if (!storage) return openingAsset;
		return (
			currentKindOf(storage, id, openingAsset ? 'asset' : 'plain') === 'asset'
		);
	}

	/**
	 * A channel converted to an asset holds one collateral marker, for its
	 * era's live funding (#2151 Step 5b, section 4 and v1.1 item 3): the
	 * latest record's funding, or since #2151 Step 5c2b1 (v1.2 item 4) the
	 * era's latest adopted asset splice. It is made at the confirmation, at
	 * an in-era adoption and at every start from that funding's current
	 * observation, and maps its txid. Its reports at a height then set it
	 * and clear a close, as the opening's marker does in era 0;
	 * `forgetFinalFundingConfirmation` clears it. Nothing else of the asset
	 * era is added: `assetOpeningAnchor` still answers none.
	 */
	private recordMarker(id: string): void {
		const storage = this.config.finalOpening?.storage;
		const markers = this.assetCollateral as
			| typeof this.assetCollateral
			| undefined;
		if (!storage || !markers) return;
		const record = channelTypeRecordsOf(storage, id).at(-1);
		if (record?.type !== 'asset') return;
		const txid = storage.loadFinalChannelType(id)!.funding.txid;
		if (markers.get(id)?.record === txid) return;
		for (const [funding, owner] of this.assetFundingChannels)
			if (owner === id) this.assetFundingChannels.delete(funding);
		const seen = this.finalObservedFunding.get(id)?.get(txid);
		this.assetFundingChannels.set(txid, id);
		markers.set(id, {
			accepted: false,
			present: seen !== undefined,
			confirmed: !!seen && seen.height > 0,
			record: txid
		});
	}

	/** The channel's latest type record is plain, so an asset marker it still holds is an earlier era's. */
	private recordedPlain(id: string): boolean {
		const storage = this.config.finalOpening?.storage;
		return (
			!!storage && channelTypeRecordsOf(storage, id).at(-1)?.type === 'plain'
		);
	}

	/** Asset markers follow the current type: a channel whose latest record is plain loses them at the next block (#2151 Step 5b, section 4). */
	private rereadAssetMarkers(): void {
		const storage = this.config.finalOpening?.storage;
		// A manager assembled without its fields (a test double) has no markers.
		const markers = this.assetCollateral as
			| typeof this.assetCollateral
			| undefined;
		if (!storage || !markers?.size) return;
		for (const id of [...markers.keys()]) {
			// One unreadable channel must not stop the block's work for the others.
			let plain: boolean;
			try {
				plain = this.recordedPlain(id);
			} catch (err) {
				this.emitContained(
					'error',
					Buffer.from(id, 'hex'),
					err instanceof Error ? err.message : String(err)
				);
				continue;
			}
			if (!plain) continue;
			this.assetCollateral.delete(id);
			for (const [txid, owner] of this.assetFundingChannels)
				if (owner === id) this.assetFundingChannels.delete(txid);
		}
	}

	/**
	 * Each step and each final opening runs in its own containment and is
	 * reported through 'error', so a channel that throws (a start refused
	 * by its own checks) holds only itself: the channels after it still get
	 * their watches, settlements and rebroadcasts.
	 */
	restoreFinalOpeningBroadcasts(): void {
		const contained = (id: string | null, run: () => void): boolean => {
			try {
				run();
				return true;
			} catch (error) {
				this.emitContained(
					'error',
					id === null ? null : Buffer.from(id, 'hex'),
					error instanceof Error ? error.message : String(error)
				);
				return false;
			}
		};
		const openings =
			this.config.finalOpening?.storage.loadFinalOpenings() ?? [];
		// Mainnet's rules: an opening's funding and a splice wait for the first
		// reads (`finalResends`), which say whether they still may go.
		const rules = this.finalRules();
		// A channel whose splice watches did not restore is left out below: with
		// its funding watched alone, its own splice would be read as a close.
		const ids = openings
			.map((o) => o.channelId)
			.filter((id) =>
				contained(id, (): void => this.restoreAssetSpliceWatches(id))
			);
		// Released conversion candidates (#2151 Step 4c1, 8.3): the watch, and
		// the rebroadcast of a funded one.
		contained(null, (): void => this.assetConversion?.restoreReleased());
		for (const id of ids)
			contained(id, (): void => {
				const store = this.config.finalOpening!.storage;
				// Not loadFinalDaemonOpening: it selects the requested exit, and a
				// failed selection must not cost the channel its watches (#2349).
				const candidate = store.loadFinalOpening(id);
				const session = store.loadFinalOpeningSession(id);
				if (!candidate || !session) return;
				// Remember the request before later startup steps can fail (#2362).
				const exitRequestRead = contained(id, (): void => {
					if (store.finalOpeningExitRequested(id))
						this.missedStartExits.add(id);
				});
				// It may be requested. A scan reads that again before it sends.
				if (!exitRequestRead) this.missedStartExits.add(id);
				const funding = store.loadFinalFundingTransaction(id);
				this.watchFinalOpening(candidate);
				// The latest record's funding (#2151 Step 5a, 6.1), once: a released
				// entry that watches the same output keeps its own watch.
				const record = channelTypeRecordsOf(store, candidate.channelId).at(-1);
				if (record) {
					const txid = bitcoin.Transaction.fromHex(
						record.funding.fundingTxHex
					).getId();
					// The adopting conversion's lock entry, from disk, before the
					// record funding's watch, so its first check observes it (#2151
					// Step 5b, 6.1 and v1.1 item 6).
					const lock = this.conversionLock;
					if (lock)
						try {
							lock.restoreAdopted(
								candidate.channelId,
								session.peer,
								txid,
								this._currentBlockHeight
							);
						} catch (error) {
							this.emitContained(
								'error',
								Buffer.from(candidate.channelId, 'hex'),
								error instanceof Error ? error.message : String(error)
							);
						}
					// The reconciled conversion's inputs, watched until its candidate
					// is reported at a height (#2151 Step 6c2, section 3.1 and v1.1
					// item 15).
					this.assetConversion?.armReconciled(candidate.channelId);
					if (this.releasedConversion(candidate.channelId)?.candidate !== txid)
						this.watchFinalSplice(candidate.channelId, record.funding);
					this.watchEarlierFundings(candidate.channelId, record);
					// A record to an asset's marker, unobserved until its funding's
					// report (#2151 Step 5b, section 4).
					this.recordMarker(candidate.channelId);
				} else {
					// An unrecorded channel's reverted candidates (#2151 Step 6a,
					// v1.1 item 9); a recorded channel's are among its earlier
					// fundings.
					this.watchRevertedCandidates(candidate.channelId);
				}
				if (
					store.canUpdateFinalCommitments &&
					currentKindOf(
						store,
						candidate.channelId,
						session.assetEvidence ? 'asset' : 'plain'
					) === 'plain'
				) {
					this.finalTransport?.restoreFinalSettlements(id);
					for (const a of store.loadFinalSpliceAttempts(id)) {
						if (a.aborted !== undefined) continue;
						if (a.candidate) this.watchFinalSplice(id, a.candidate.funding);
						if (a.funded && !a.adopted && !rules)
							this.emit('broadcast:tx', Buffer.from(a.funded, 'hex'));
					}
				}
				// A signed close of either type goes out again (#2226).
				if (store.canUpdateFinalCommitments || store.canRecoverAssetSplice)
					for (const raw of store.finalSimpleCloseTransactions(id, rules))
						this.emit('broadcast:tx', raw);
				// A later funding spent the opening's once a record exists: it is not
				// handed to the backend again (#2151 Step 5b, section 8).
				if (funding && !record && !rules) this.emit('broadcast:tx', funding);
				if (!exitRequestRead) return;
				contained(id, (): void => {
					const exit = store.loadFinalDaemonOpening(id)?.exitToBroadcast;
					if (exit) this.broadcastFinalExit(id, exit);
				});
			});
	}

	/**
	 * The reverted candidates of a channel with no record are watched at a
	 * start (#2151 Step 6a, section 5 and v1.1 item 9), at the opening's
	 * depth, so a late confirmation is seen and a commitment on one is
	 * claimed. Never handed to the backend: the conflict may yet be the one
	 * that stays. A read that throws is reported once and the start goes on.
	 */
	private watchRevertedCandidates(id: string): void {
		const reverted = this.revertedConversions(id);
		if (!reverted.length) return;
		const readers = finalBranchReaders(this.config.finalOpening!.storage);
		for (const r of reverted)
			try {
				const ref = readers?.finalConversion(id, r.digest)?.candidate.funding;
				if (ref) this.watchFinalSplice(id, ref);
			} catch (error) {
				if (!this.earlierWatchReports.has(id)) {
					this.earlierWatchReports.add(id);
					this.emitContained(
						'error',
						Buffer.from(id, 'hex'),
						error instanceof Error ? error.message : String(error)
					);
				}
			}
	}

	/**
	 * Every earlier funding of a recorded channel is watched at a start
	 * (#2151 Step 5b, section 2 and v1.1 item 5), at the opening's depth,
	 * for good: plain splice candidates but an aborted one, asset splice
	 * candidates, earlier records' fundings and undropped conversion
	 * candidates, so a commitment published on any of them is claimed by
	 * its branch. The current asset era's splice candidates keep their
	 * receipts' own depth, at which the coordinator's restore registered
	 * them, since the chain watcher keeps a key's last registration (#2151
	 * Step 5c2b1, v1.2 item 6). The opening and the latest record's funding
	 * have their own watches, as does a released candidate. A read that
	 * throws is reported once and the start goes on.
	 */
	private watchEarlierFundings(
		id: string,
		record: IFinalChannelTypeRecord
	): void {
		const storage = this.config.finalOpening!.storage;
		const recordOutpoint =
			bitcoin.Transaction.fromHex(record.funding.fundingTxHex).getId() +
			':' +
			record.funding.fundingOutputIndex;
		let sources: IFinalFundingSource[];
		let depths: Map<string, number>;
		try {
			sources = finalBranchReaders(storage)?.finalFundingReferences(id) ?? [];
			depths = new Map(
				publishableAssetSpliceEvidence(
					storage.loadAssetEraRows(id, record.funding),
					id
				).map((e): [string, number] => [
					e.candidate.fundingTxid + ':' + e.candidate.outputIndex,
					e.minimumDepth
				])
			);
		} catch (error) {
			if (!this.earlierWatchReports.has(id)) {
				this.earlierWatchReports.add(id);
				this.emitContained(
					'error',
					Buffer.from(id, 'hex'),
					error instanceof Error ? error.message : String(error)
				);
			}
			return;
		}
		const released = this.releasedConversion(id)?.candidate;
		for (const f of sources) {
			if (
				f.source === 'opening' ||
				f.aborted ||
				f.txid + ':' + f.outputIndex === recordOutpoint ||
				(!!released && f.txid === released)
			)
				continue;
			this.watchFinalSplice(
				id,
				f.ref,
				depths.get(f.txid + ':' + f.outputIndex)
			);
		}
	}

	forgetFinalFundingConfirmation(id: Buffer, txid?: string): void {
		const hex = id.toString('hex');
		if (txid) this.finalDepthByChannel.get(hex)?.delete(txid);
		else {
			this.finalDepthByChannel.delete(hex);
			this.finalObservedFunding.delete(hex);
			const collateral = this.assetCollateral.get(hex);
			if (collateral) {
				collateral.confirmed = false;
				delete collateral.spentPayoutParent;
			}
			this.finalTransport?.invalidateAssetFundingAnchor(hex);
		}
		this.updateFinalDepth(hex);
	}
	finalSpliceParent(
		id: string,
		txid: string
	): IFinalFundingReference | undefined {
		const storage = this.config.finalOpening?.storage;
		if (!storage?.canUpdateFinalCommitments) return;
		const a = storage.loadFinalSpliceAttempts(id).slice(-1)[0];
		const ref = releasedFinalSpliceFunding(a);
		if (
			ref &&
			a &&
			!a.adopted &&
			bitcoin.Transaction.fromHex(ref.fundingTxHex).getId() === txid
		)
			return a.intent.parent;
		return this.releasedSpliceParent(id, txid);
	}

	/**
	 * A readable released conversion candidate's parent (#2151 Step 4c2,
	 * 4.1): the channel's live funding, when it is the output the release's
	 * terms name and the candidate's shared input spends. Never throws.
	 */
	private releasedSpliceParent(
		id: string,
		txid: string
	): IFinalFundingReference | undefined {
		const e = this.releasedConversion(id);
		if (
			!e?.candidate ||
			e.candidate !== txid ||
			!e.parentOutpoint ||
			e.parentOutpoint !== e.sharedOutpoint
		)
			return undefined;
		try {
			const storage = this.config.finalOpening!.storage;
			// The coordinator's active funding is era 0's: with no record only
			// (#2151 Step 5c1, diff review M1). Once a record exists the live
			// funding is its era's, plain or asset (#2151 Step 5c2b1, section
			// 6): `loadFinalActiveFunding` follows the era's adopted splice,
			// and is none while one is pending, so a release's parent is the
			// child after an in-era adoption.
			const active =
				storage.canSpliceDualFundedAssets &&
				!channelTypeRecordsOf(storage, id).length &&
				this.assetSpliceConfirmation?.hasChannel(id)
					? storage.loadAssetSpliceFundingInfo(id).active?.candidate.funding
					: undefined;
			const live = active ?? storage.loadFinalActiveFunding(id);
			if (
				!live ||
				bitcoin.Transaction.fromHex(live.fundingTxHex).getId() +
					':' +
					live.fundingOutputIndex !==
					e.parentOutpoint
			)
				return undefined;
			return { ...live };
		} catch {
			return undefined;
		}
	}

	/** The channel's released conversion, from its released entry only (#2151 Step 4c2). */
	private releasedConversion(id: string): IReleasedConversionExit | undefined {
		return this.assetConversion?.releasedExit(id);
	}

	/**
	 * Whether a released candidate is observed (#2151 Step 4c2): at a height
	 * or at depth (`confirmed`), or in the mempool with its parent at depth.
	 */
	private candidateObserved(
		id: string,
		txid: string
	): { confirmed: boolean } | undefined {
		const seen = this.finalObservedFunding.get(id)?.get(txid);
		if (
			(seen && seen.height > 0) ||
			this.finalDepthByChannel.get(id)?.has(txid)
		)
			return { confirmed: true };
		if (seen?.parentAtDepth && (seen.height === 0 || seen.height === -1))
			return { confirmed: false };
		return undefined;
	}

	/** A close whose spend was reported at a height above 0 (#2151 Step 4c2). */
	private static confirmedClose(close: { height?: number }): boolean {
		return close.height === undefined || close.height > 0;
	}

	/** The fundings a close reported at `height` outranks: all with a report now, if it is in a block. */
	private fundingsOutranked(id: string, height: number): Set<string> {
		if (height <= 0) return new Set();
		return new Set([
			...(this.finalDepthByChannel.get(id) ?? []),
			...(this.finalObservedFunding.get(id)?.keys() ?? [])
		]);
	}

	/**
	 * The funding's last report is older than the channel's confirmed close
	 * (#2364). A reorganisation can have put the close in its place with its
	 * watch still reading, so its depth neither clears the close, opens the
	 * gate nor takes the exit until that watch reports it in a block again.
	 */
	private outrankedByClose(id: string, txid: string): boolean {
		return !!this.finalObservedClose.get(id)?.outranked?.has(txid);
	}

	/** The funding's watch has it at depth, and no confirmed close outranks that. */
	private watchedAtDepth(id: string, txid: string): boolean {
		return (
			!!this.finalDepthByChannel.get(id)?.has(txid) &&
			!this.outrankedByClose(id, txid)
		);
	}

	/** A close spends the released candidate's parent output (#2151 Step 4c2). */
	private static closeSpendsParent(
		close: { spends?: readonly string[] },
		e: IReleasedConversionExit
	): boolean {
		return !!e.parentOutpoint && !!close.spends?.includes(e.parentOutpoint);
	}

	/**
	 * #2151 Step 4c2, 4.2: from a conversion's broadcast to its adoption the
	 * channel keeps its parent's depth while the candidate is observed and
	 * no close is set, or while the only close is a mempool-only close of
	 * the parent and the candidate is at a height or at depth (the two
	 * cannot both confirm). Any other close ends it. It never clears a
	 * close.
	 */
	private releasedDepthHeld(id: string): boolean {
		const e = this.releasedConversion(id);
		if (!e?.candidate || !this.candidateObserved(id, e.candidate)) return false;
		return (
			!this.finalObservedClose.has(id) || this.parentCloseSuperseded(id, e)
		);
	}

	/**
	 * The channel's close is a mempool-only close of the parent while the
	 * released candidate is at a height or at depth: the two spend one
	 * output, and the confirmed candidate wins (#2151 Step 4c2, the
	 * Invariant).
	 */
	private parentCloseSuperseded(
		id: string,
		e: IReleasedConversionExit
	): boolean {
		const close = this.finalObservedClose.get(id);
		return (
			!!close &&
			!!e.candidate &&
			!!this.candidateObserved(id, e.candidate)?.confirmed &&
			!ChannelManager.confirmedClose(close) &&
			ChannelManager.closeSpendsParent(close, e)
		);
	}

	/**
	 * A local force close of a channel with a released conversion (#2151
	 * Step 4c2, 2.1): the exit on the funding an observed close spends, else
	 * on the observed branch (1.3), else the exit already recorded, or the
	 * text that refuses it (2.3). Undefined when the channel has no released
	 * conversion, so the caller keeps its own path. A released entry read
	 * that throws refuses the close with its own text, requesting nothing.
	 * Never throws.
	 */
	private conversionForceExit(
		id: string
	): { exit: Buffer } | { error: string } | undefined {
		const storage = this.config.finalOpening?.storage;
		const conversion = this.assetConversion;
		if (!storage || !conversion) return undefined;
		const F = ASSET_CONVERSION_FUNDING_TEXTS;
		try {
			const e = conversion.releasedExit(id, true);
			if (!e) return undefined;
			if (!e.candidate) return { error: F.unreadableClose };
			// A superseded close names no branch: the candidate's is observed.
			const spent =
				(!this.parentCloseSuperseded(id, e) &&
					this.finalObservedClose.get(id)?.spends) ||
				[];
			const branch = [e.parentOutpoint, e.candidateOutpoint].find(
				(o): o is string => o !== undefined && spent.includes(o)
			);
			const hash = branch
				? Buffer.from(branch.split(':')[0], 'hex').reverse()
				: this.exitFunding(id);
			if (hash) return { exit: storage.requestFinalOpeningExit(id, hash) };
			const recorded = storage.loadFinalDaemonOpening(id)?.exitToBroadcast;
			return recorded ? { exit: recorded } : { error: F.unobservedClose };
		} catch (error) {
			return { error: error instanceof Error ? error.message : String(error) };
		}
	}

	observeFinalFunding(
		id: string,
		txid: string,
		height: number | undefined,
		parentAtDepth: boolean
	): void {
		const released = this.releasedConversion(id);
		const candidateReport =
			!!released?.candidate && released.candidate === txid;
		const collateral = this.assetCollateral.get(id);
		// A record's marker follows its own funding's report only (#2151 Step
		// 5b, v1.1 item 3 and v1.2 item 9): a report at a height sets it and
		// clears a close; one of another funding changes nothing.
		const recordReport = !!collateral?.record && collateral.record === txid;
		// A reverted candidate's report clears no close either (#2151 Step 6a,
		// N4): its watch stays armed, and it can be a commitment's funding.
		// A marker outlives a conversion to plain until the next block, and
		// clears nothing then (#2294): `updateFinalDepth` clears a plain era's
		// close. A sighting in the mempool can be older than a close seen in a
		// block and clears none, as in a plain era (#2364), until a scan of the
		// output that the close spent did not find it any more.
		const recorded = this.finalObservedClose.get(id);
		if (
			collateral &&
			height !== undefined &&
			(height > 0 ||
				!recorded ||
				recorded.absent ||
				!ChannelManager.confirmedClose(recorded)) &&
			!candidateReport &&
			(!collateral.record || recordReport) &&
			!this.revertedCandidate(id, txid) &&
			!this.recordedPlain(id)
		) {
			this.finalObservedClose.delete(id);
			delete collateral.spentPayoutParent;
		}
		if (collateral && recordReport && height !== undefined) {
			collateral.present = true;
			collateral.confirmed = height > 0;
		}
		// A released candidate's report at a height clears a close of the
		// parent: the two spend one output (#2151 Step 4c2, the Invariant,
		// 1.4 and section 5). Since #2151 Step 6c2 (v1.1 item 2) a confirmed
		// one too: a reorganisation put the candidate where the close was,
		// and the parent's spend scan, which finds the candidate, never
		// reports again to replace it. A real close is set again at that
		// scan's next report.
		const close = this.finalObservedClose.get(id);
		let clearedConfirmed = false;
		if (
			candidateReport &&
			height !== undefined &&
			height > 0 &&
			close &&
			ChannelManager.closeSpendsParent(close, released!)
		) {
			clearedConfirmed = ChannelManager.confirmedClose(close);
			this.finalObservedClose.delete(id);
			if (collateral) delete collateral.spentPayoutParent;
		}
		// The watcher drops a lost depth before it reports, so a depth still
		// held here is one this report's check found.
		if (height !== undefined && height > 0)
			this.finalObservedClose.get(id)?.outranked?.delete(txid);
		this.followReconciled(id, txid, height);
		const seen = this.finalObservedFunding.get(id) ?? new Map();
		if (height === undefined) seen.delete(txid);
		else seen.set(txid, { height, parentAtDepth });
		if (seen.size) this.finalObservedFunding.set(id, seen);
		else this.finalObservedFunding.delete(id);
		// A reverted candidate leaves the chain, or is back at a height
		// (#2151 Step 6a, v1.4 item 3).
		if (
			(height === undefined || height > 0) &&
			this.revertedCandidate(id, txid)
		) {
			if (height === undefined) this.revertedLeft.add(id + ':' + txid);
			else this.revertedLeft.delete(id + ':' + txid);
		}
		this.updateFinalDepth(id);
		if (height !== undefined && height > 0) {
			const current = (): boolean =>
				this.assetSpliceConfirmation?.has(id, txid)
					? this.assetSpliceConfirmation.hasCurrentInclusion(id, txid, height)
					: this.finalTransport?.hasDepth(id) === true;
			this.assetUpdates?.fundingObserved(id, current);
			this.assetSplice?.fundingObserved(id, txid, current);
			// The chain's report (#2187 Step 7, 7c, 1.4 (b); #2310).
			this.assetFundingVerified(id);
			// A replacement mined after the reconnect sets no depth yet (#2238).
			this.finalTransport?.tellAssetUsable(id);
		}
		const storage = this.config.finalOpening?.storage;
		// A wallet that keeps one funding a channel never switches an exit, but
		// its start can have missed one (#2362).
		if (
			height !== undefined &&
			storage &&
			(storage.canUpdateFinalCommitments ||
				storage.canSpliceDualFundedAssets ||
				this.missedStartExits.has(id))
		) {
			const closed = this.finalObservedClose.get(id);
			if (!released) {
				// v1.1 item 11's state follows the released rule below (#2151
				// Step 6a, v1.2 item 1 and v1.3 item 2): no switch while a
				// confirmed close is set. So does the stuck state with our
				// parent exit offered (#2151 Step 6c2, section 3.3).
				if (
					!this.offeredRevertedCandidate(id) &&
					!this.offeredStuckParent(id)
				) {
					this.switchFinalExitContained(
						id,
						storage,
						txid,
						'Exit switch failed: '
					);
					return;
				}
				if (closed && ChannelManager.confirmedClose(closed)) return;
				this.switchFinalExitContained(id, storage, txid);
				return;
			}
			// #2151 Step 4c2, 1.4: no switch while a confirmed close is set, nor
			// on a candidate report in the mempool while any close is set; a
			// throw is contained, so the chain watcher's later steps run. The
			// report that cleared a confirmed close of the parent switches
			// nothing either (#2151 Step 6c2, v1.2 item 3): it may be a read
			// answered from the old chain, and nothing would move a recorded
			// parent exit back. A later report that still sees the candidate
			// at a height, with no close set, switches.
			if (clearedConfirmed) return;
			if (
				closed &&
				(ChannelManager.confirmedClose(closed) ||
					(candidateReport && height <= 0))
			)
				return;
			this.switchFinalExitContained(id, storage, txid);
		}
	}

	/**
	 * `switchFinalExit` with a throw contained and reported once per text,
	 * until a switch succeeds (#2151 Step 4c2, 1.4). The chain watcher records
	 * the funding depth only after this returns (#2169).
	 */
	private switchFinalExitContained(
		id: string,
		storage: SqliteStorage,
		unspent: string | undefined,
		prefix = 'Asset conversion exit switch failed: ',
		scan?: IFundingSpendScan
	): void {
		try {
			if (this.switchFinalExit(id, storage, unspent, scan))
				this.exitSwitchReports.delete(id);
		} catch (error) {
			const text = prefix + describeThrown(error);
			const reported = this.exitSwitchReports.get(id) ?? new Set<string>();
			if (reported.has(text)) return;
			reported.add(text);
			this.exitSwitchReports.set(id, reported);
			this.emitContained('error', Buffer.from(id, 'hex'), text);
		}
	}

	/**
	 * The reverted candidate whose exit the store offers (#2151 Step 6a,
	 * v1.1 item 11 and v1.2 item 1): one with its residual on disk, offered
	 * only while our parent local height is still its N. The exits are read
	 * only when a residual exists. Never throws.
	 */
	private offeredRevertedCandidate(id: string): string | undefined {
		const confirmed = this.revertedConversions(id).filter(
			(r): boolean => !!r.residual
		);
		if (!confirmed.length) return undefined;
		try {
			const offered = this.config
				.finalOpening!.storage.loadFinalFundingExits(id)
				.map((e): string =>
					Buffer.from(e.fundingTxid).reverse().toString('hex')
				);
			return confirmed.find((r): boolean => offered.includes(r.candidate))
				?.candidate;
		} catch {
			return undefined;
		}
	}

	/**
	 * The reconciled candidate's input watches follow its presence (#2151
	 * Step 6c2, v1.1 item 15): dropped at its report at a height, armed
	 * again at a report with no height, while no stuck row is on disk. A
	 * channel that is not held reads nothing, and a live released entry of
	 * the candidate keeps its own watches. Never throws.
	 */
	private followReconciled(
		id: string,
		txid: string,
		height: number | undefined
	): void {
		if (height !== undefined && height <= 0) return;
		try {
			if (!this.conversionHeld(id)) return;
			const storage = this.config.finalOpening?.storage;
			const r =
				storage && finalBranchReaders(storage)?.reconciledConversion(id);
			if (!r || r.stuck || r.candidate !== txid) return;
			if (this.releasedConversion(id)?.candidate === txid) return;
			if (height === undefined) this.assetConversion?.armReconciled(id);
			else conversionChainOf(this)?.unwatch(id, txid);
		} catch {
			// The watches stay as they are until the next report.
		}
	}

	/**
	 * Our parent commitment at N, when the store offers it in the stuck
	 * state (#2151 Step 6c2, section 3.3): the parent's txid, display
	 * order. The scope is read only while the hold holds, and the exits as
	 * `offeredRevertedCandidate` reads them. Never throws.
	 */
	private offeredStuckParent(id: string): string | undefined {
		try {
			const storage = this.config.finalOpening?.storage;
			if (!storage || !this.conversionHeld(id)) return undefined;
			const r = finalBranchReaders(storage)?.reconciledConversion(id);
			if (!r?.stuck) return undefined;
			const parent = bitcoin.Transaction.fromHex(
				r.funding.terms.parent
			).getId();
			return storage
				.loadFinalFundingExits(id)
				.some(
					(e): boolean =>
						Buffer.from(e.fundingTxid).reverse().toString('hex') === parent
				)
				? parent
				: undefined;
		} catch {
			return undefined;
		}
	}

	/**
	 * With an exit requested, request and broadcast the one of a newly observed
	 * branch; true when it did. A request the wallet did not save threw before
	 * its broadcast, so the observed branch's exit goes out then too, and so
	 * does a channel's only exit once the scan reports its funding `unspent`.
	 * The saved exit a start missed goes out as it is, on that same report.
	 * Where no report or close names a branch, the splice that `scan` found on
	 * the saved exit's own funding does: that exit cannot confirm (#2350).
	 */
	private switchFinalExit(
		id: string,
		storage: SqliteStorage,
		unspent: string | undefined,
		scan?: IFundingSpendScan
	): boolean {
		const opening = storage.loadFinalDaemonOpening(id);
		const close = opening?.exitToBroadcast;
		if (!close) return false;
		const funding = bitcoin.Transaction.fromBuffer(close).ins[0].hash;
		const splice =
			scan?.expectedSpendTxid &&
			Buffer.from(funding).reverse().toString('hex') === scan.txid
				? Buffer.from(scan.expectedSpendTxid, 'hex').reverse()
				: undefined;
		const hash = this.observedFinalExit(id) ?? splice;
		const request = hash
			? funding.equals(hash)
				? opening.exitUnsaved
				: storage
						.loadFinalFundingExits(id)
						.some((v) => v.fundingTxid.equals(hash))
			: opening.exitUnsaved && this.onlyFinalExit(id, storage, close, unspent);
		if (
			request ||
			(this.missedStartExits.has(id) &&
				Buffer.from(funding).reverse().toString('hex') === unspent)
		) {
			const exit = request ? storage.requestFinalOpeningExit(id, hash) : close;
			this.missedStartExits.delete(id);
			// Stored now, so no later report offers it again. emit() stops at the
			// first throw, which could leave out the chain watcher (#2169).
			const report = (error: unknown): void =>
				this.emitContained(
					'error',
					Buffer.from(id, 'hex'),
					'Exit broadcast listener failed: ' + describeThrown(error)
				);
			for (const listener of this.rawListeners('broadcast:tx')) {
				try {
					// captureRejections covers only emit(), so an async listener's
					// rejection is caught here.
					Promise.resolve(Reflect.apply(listener, this, [exit])).catch(report);
				} catch (error) {
					report(error);
				}
			}
			// The request that threw left these open.
			if (opening.exitUnsaved) {
				this.finalTransport?.closed(opening.session.peer, id);
				this.assetConversion?.closed(id);
			}
			return true;
		}
		return false;
	}

	/** Hand a final channel's exit to the broadcaster, which retries it from here. */
	private broadcastFinalExit(id: string, exit: Buffer): void {
		this.emit('broadcast:tx', exit);
		this.missedStartExits.delete(id);
	}

	/** `close` is the channel's one exit, and spends the funding `txid`. */
	private onlyFinalExit(
		id: string,
		storage: SqliteStorage,
		close: Buffer,
		txid: string | undefined
	): boolean {
		const exits = storage.loadFinalFundingExits(id);
		return (
			exits.length === 1 &&
			exits[0].exit.equals(close) &&
			Buffer.from(exits[0].fundingTxid).reverse().toString('hex') === txid
		);
	}

	private observedFinalExit(id: string): Buffer | undefined {
		// In the stuck state with our parent exit offered, the parent's,
		// before every other rule, a live released entry's included (#2151
		// Step 6c2, section 3.3 and v1.1 item 3 change 5): the record's
		// funding can never confirm, and nothing moves the exit back.
		const stuck = this.offeredStuckParent(id);
		if (stuck) return Buffer.from(stuck, 'hex').reverse();
		const storage = this.config.finalOpening?.storage;
		// From a conversion's release on, an observed candidate wins on either
		// kind; else the parent, by the kind's rule (#2151 Step 4c2, 1.3). In
		// v1.1 item 11's state a reverted candidate is taken the same way
		// (#2151 Step 6a, v1.2 item 1), and with its residual on disk it
		// counts as observed until a report shows it left the chain (v1.4
		// item 3), so a restart's first report of the parent keeps it.
		const released = this.releasedConversion(id);
		const reverted = released ? undefined : this.offeredRevertedCandidate(id);
		const candidate = released?.candidate || reverted;
		if (
			candidate &&
			(this.candidateObserved(id, candidate) ||
				(!!reverted && !this.revertedLeft.has(id + ':' + reverted)))
		)
			return Buffer.from(candidate, 'hex').reverse();
		// A plain channel of a wallet that also runs asset channels takes the plain branch.
		if (
			storage?.canSpliceDualFundedAssets &&
			storage.loadFinalChannelKind(id) === 'asset'
		) {
			const seen = this.finalObservedFunding.get(id);
			let exits = storage.loadFinalFundingExits(id);
			// The parent's exits only, and one of them observed, or none.
			if (candidate)
				exits = exits.filter(
					(exit) =>
						Buffer.from(exit.fundingTxid).reverse().toString('hex') !==
						candidate
				);
			else if (exits.length < 2) return;
			const mempoolParents =
				this.assetSpliceConfirmation?.mempoolCloseParents(id);
			const eligible = exits.filter((exit) => {
				const txid = Buffer.from(exit.fundingTxid).reverse().toString('hex');
				if (
					mempoolParents?.size &&
					mempoolParents.has(
						txid + ':' + bitcoin.Transaction.fromBuffer(exit.exit).ins[0].index
					)
				)
					return true;
				const height = seen?.get(txid)?.height;
				if (height === undefined || height <= 0) return false;
				if (this.assetSpliceConfirmation?.has(id, txid)) {
					return this.assetSpliceConfirmation.hasCurrentInclusion(id, txid);
				}
				return this.assetCollateral.get(id)?.confirmed === true;
			});
			if (eligible.length !== 1) {
				if (candidate) return undefined;
				throw new Error(
					'Asset splice close needs one confirmed unspent funding outpoint'
				);
			}
			return eligible[0].fundingTxid;
		}
		if (!storage?.canUpdateFinalCommitments) return;
		const seen = this.finalObservedFunding.get(id);
		const opening = storage.loadFinalOpening(id);
		if (!opening) return;
		// After a recorded type change the channel lives on the record's funding only.
		const recorded = channelTypeRecordsOf(storage, id).at(-1);
		const txids = [
			bitcoin.Transaction.fromHex(
				(recorded?.funding ?? opening).fundingTxHex
			).getId()
		];
		for (const attempt of storage.loadFinalSpliceAttempts(id)) {
			const funding = releasedFinalSpliceFunding(attempt);
			if (funding)
				txids.push(bitcoin.Transaction.fromHex(funding.fundingTxHex).getId());
		}
		// A mempool sighting can be older than a close seen in a block, so it
		// cannot outrank it, as in `spliceFundingConfirmed`. Nor can the last
		// height of an ancestor of the funding that close spent (#2350).
		const close = this.finalObservedClose.get(id);
		const confirmed =
			close && !close.absent && ChannelManager.confirmedClose(close)
				? close
				: undefined;
		// The newest observed descendant spends its ancestors, irrespective of journal order.
		for (const txid of txids.reverse()) {
			// A report older than that close chooses nothing (#2364).
			const outranked = confirmed?.outranked?.has(txid);
			const observed = outranked ? undefined : seen?.get(txid);
			const reported =
				(observed &&
					(observed.height > 0 || (observed.parentAtDepth && !confirmed))) ||
				(!outranked && this.finalDepthByChannel.get(id)?.has(txid));
			if (
				!reported &&
				!confirmed?.spends?.some((o): boolean => o.startsWith(txid + ':'))
			)
				continue;
			// A released conversion's exit is the parent's or none.
			if (
				candidate &&
				released?.parentOutpoint &&
				!released.parentOutpoint.startsWith(txid + ':')
			)
				return undefined;
			// The close names its funding only while our exit there is on offer.
			// Once the channel was used on a locked splice, only the splice's is,
			// and a force close takes that one.
			const hash = Buffer.from(txid, 'hex').reverse();
			return reported ||
				storage
					.loadFinalFundingExits(id)
					.some((v): boolean => v.fundingTxid.equals(hash))
				? hash
				: undefined;
		}
		return undefined;
	}
	observeAssetFundingBroadcast(txid: string, raw: Buffer): void {
		const id = this.assetFundingChannels.get(txid);
		if (id && bitcoin.Transaction.fromBuffer(raw).getId() === txid)
			this.assetCollateral.get(id)!.accepted = true;
	}

	observeAssetOpeningPayout(
		id: Buffer,
		parent: string,
		confirmed: boolean
	): void {
		const hex = id.toString('hex');
		const collateral = this.assetCollateral.get(hex);
		if (collateral && this.finalObservedClose.get(hex)?.txid === parent)
			collateral.spentPayoutParent = confirmed ? parent : undefined;
	}

	/**
	 * #2360: the watcher's pass found every claim of this node's on `close`
	 * done (IChainWatcherChannelManager). Kept for a channel of the private
	 * splice profile whose observed close is `close`, a force close, as one
	 * `output-claim` record (`assetCloseRecoveredKey`, raw the close),
	 * written once: an earlier record holds, and none is removed. True once
	 * the record is held, so the watcher reads that close no more in this
	 * process (review NOTE-1). Throws what the store throws; the watcher
	 * reports it and asks again. The chain watcher's alone: a host never
	 * calls it, as its guards check only the close's txid and kind and the
	 * channel's profile.
	 * @internal
	 */
	observeAssetCloseRecovered(id: Buffer, close: bitcoin.Transaction): boolean {
		const hex = id.toString('hex');
		if (this.assetCloseRecovered(hex)) return true;
		const observed = this.finalObservedClose.get(hex);
		if (
			observed?.txid !== close.getId() ||
			observed.state !== ChannelState.FORCE_CLOSED ||
			!this.assetPaymentsChannel(hex)
		)
			return false;
		this.config.finalOpening!.storage.finalSponsoredClaim(
			hex,
			assetCloseRecoveredKey(hex),
			close.toHex()
		);
		(this.closeRecoveredRead ??= new Map()).set(hex, true);
		return true;
	}

	/**
	 * #2360 review: each channel's recovered-close record, read once a
	 * process: its one writer is observeAssetCloseRecovered, which keeps
	 * the answer here once written. Made on first use, so a manager built
	 * from its prototype reads it too.
	 */
	private closeRecoveredRead?: Map<string, boolean>;

	/**
	 * #2360: whether a channel holds its recovered close's record, read by
	 * key from its `output-claim` records with no write, so it reads the
	 * same from the first answer after a start.
	 */
	private assetCloseRecovered(idHex: string): boolean {
		const read = (this.closeRecoveredRead ??= new Map());
		const known = read.get(idHex);
		if (known !== undefined) return known;
		const storage = this.config.finalOpening?.storage;
		const key = assetCloseRecoveredKey(idHex);
		const held =
			!!storage &&
			!!finalBranchReaders(storage)
				?.finalOutputClaimRecords(idHex)
				.some((r): boolean => r.template === key);
		read.set(idHex, held);
		return held;
	}

	assetOpeningCollateral(
		id: Buffer
	): { funded: boolean; payoutSpent: boolean } | undefined {
		const hex = id.toString('hex');
		const collateral = this.assetCollateral.get(hex);
		if (!collateral) return;
		return {
			funded: collateral.accepted || collateral.confirmed,
			payoutSpent:
				!!collateral.spentPayoutParent &&
				collateral.spentPayoutParent === this.finalObservedClose.get(hex)?.txid
		};
	}

	assetOpeningAnchor(
		id: string,
		// The watched funding txid (#2151 Step 4c2, section 5). APPENDED,
		// never inserted, as handleFundingSpent's spentOutpoint is: a
		// released conversion candidate's watch is not the opening's anchor.
		txid?: string
	): { missingWitnesses: boolean } | undefined {
		const storage = this.config.finalOpening?.storage;
		if (!storage?.canOpenDualFundedAssets) return;
		if (txid && txid === this.releasedConversion(id)?.candidate) return;
		// Not loadFinalDaemonOpening: a requested exit that cannot be selected
		// would throw here and stop the funding scan (#2293).
		if (
			!storage.loadAssetOpeningEvidence(id) ||
			channelTypeRecordsOf(storage, id).length ||
			!storage.loadFinalLocalTxSignatures(id)
		)
			return;
		return { missingWitnesses: !storage.loadFinalFundingTransaction(id) };
	}

	observeAssetOpeningAnchor(
		id: string,
		atDepth: boolean,
		observed?: bitcoin.Transaction,
		height?: number
	): void {
		if (observed)
			this.config.finalOpening!.storage.rememberObservedAssetFunding(
				id,
				observed
			);
		const collateral = this.assetCollateral.get(id);
		if (collateral) {
			if (collateral.present && height === undefined)
				collateral.accepted = false;
			collateral.present = height !== undefined;
			collateral.confirmed = height !== undefined && height > 0;
		}
		// The opening's anchor belongs to the current asset era only.
		if (channelTypeRecordsOf(this.config.finalOpening!.storage, id).length)
			return;
		if (this.assetSpliceConfirmation?.hasChannel(id)) {
			const summary =
				this.config.finalOpening!.storage.loadAssetSpliceFundingInfo(id);
			if (summary.active || summary.reconciliation) return;
		}
		this.finalTransport?.assetFundingAnchor(id, atDepth, height);
	}

	private updateFinalDepth(id: string): void {
		const storage = this.config.finalOpening?.storage;
		const c = storage?.loadFinalOpening(id);
		if (!c) return;
		const records = channelTypeRecordsOf(storage!, id);
		const released = this.releasedConversion(id);
		if (released && this.releasedParentDepth(id, c, released, records)) return;
		// A recorded channel lives on the record's funding, by the record's
		// type, once its conversion's released entry is gone: until then the
		// parent's hold applies (#2151 Step 5a, 5.5). A plain record's era
		// with a splice follows the era's live funding instead (#2151 Step
		// 5c2a, section 6), as does an asset record's era with an adopted
		// asset splice (#2151 Step 5c2b1, section 6).
		const recorded = records.at(-1);
		if (recorded && !released) {
			if (
				!this.eraSpliceDepth(id, recorded) &&
				!this.assetEraDepth(id, recorded)
			)
				this.recordDepth(id, recorded, false, true);
			return;
		}
		if (
			storage!.canSpliceDualFundedAssets &&
			this.assetSpliceConfirmation?.hasChannel(id)
		) {
			const summary = storage!.loadAssetSpliceFundingInfo(id);
			if (summary.reconciliation || summary.active || summary.awaitingImport) {
				const funding = summary.active?.candidate.fundingTxid;
				const ready =
					!!funding &&
					!summary.reconciliation &&
					this.isAssetSpliceFundingAvailable(id, funding) &&
					this.watchedAtDepth(id, funding);
				// An asset-spliced parent keeps its depth as well (#2151 Step 4c2, 4.2).
				this.finalTransport?.assetSpliceSpendable(
					id,
					ready || this.releasedDepthHeld(id)
				);
				return;
			}
		}
		const attempts = storage!.canUpdateFinalCommitments
			? storage!.loadFinalSpliceAttempts(id)
			: [];
		const confirmed = this.spliceFundingConfirmed(
			id,
			bitcoin.Transaction.fromHex(c.fundingTxHex).getId(),
			attempts
		);
		if (confirmed || this.closeGoneUnderLock(id, attempts))
			this.finalObservedClose.delete(id);
		// The parent's depth held for a released conversion, outside the
		// localLock ternary, clearing no close (#2151 Step 4c2, 4.2).
		const depth = confirmed || this.releasedDepthHeld(id);
		if (
			storage!.canOpenDualFundedAssets &&
			storage!.loadAssetOpeningEvidence(id)
		) {
			this.finalTransport?.assetFundingSpendable(id, depth);
			return;
		}
		if (this.finalTransport?.hasDepth(id) !== depth)
			this.finalTransport?.fundingDepth(id, depth);
	}

	/**
	 * Whether a plain funding with splice attempts is at depth, by era 0's
	 * rule, which a plain record's era reads as well (#2151 Step 5c2a,
	 * section 6 and v1.1 item 2). While the latest attempt's candidate is
	 * released and not adopted: our lock's watch once we locked, else the
	 * live funding's or the candidate's watch, or the candidate's parent at
	 * depth. Otherwise the live funding's own watch, which is the latest
	 * adopted splice's once there is one. `root` is the era's root txid: the
	 * opening's, or the record's. Both callers clear an observed close when
	 * it is true.
	 */
	private spliceFundingConfirmed(
		id: string,
		root: string,
		attempts: ReturnType<SqliteStorage['loadFinalSpliceAttempts']>
	): boolean {
		const adopted = [...attempts].reverse().find((a): boolean => !!a.adopted);
		const active = adopted?.adopted ?? root;
		const candidate = releasedFinalSpliceFunding(attempts[attempts.length - 1]);
		const pending = attempts[attempts.length - 1];
		const next =
			candidate && bitcoin.Transaction.fromHex(candidate.fundingTxHex).getId();
		if (pending?.localLock) return this.watchedAtDepth(id, pending.localLock);
		if (
			this.watchedAtDepth(id, active) ||
			(!!next && this.watchedAtDepth(id, next))
		)
			return true;
		const parentSecured =
			!!next &&
			!pending.adopted &&
			!!this.finalObservedFunding.get(id)?.get(next)?.parentAtDepth;
		if (!parentSecured) return false;
		// The sighting outlives the parent's spend until the candidate's next
		// check, so it cannot outrank a close seen in a block (#2176).
		const close = this.finalObservedClose.get(id);
		return !close || !ChannelManager.confirmedClose(close);
	}

	/**
	 * Whether a close that left the chain is still on record though this side
	 * has locked the splice it had replaced. `spliceFundingConfirmed` then
	 * waits for that splice's own depth, and the channel would count as closed
	 * until it is there (#2446).
	 */
	private closeGoneUnderLock(
		id: string,
		attempts: ReturnType<SqliteStorage['loadFinalSpliceAttempts']>
	): boolean {
		return (
			!!attempts[attempts.length - 1]?.localLock &&
			!!this.finalObservedClose.get(id)?.absent
		);
	}

	/**
	 * The depth of a plain record's era with a plain splice (#2151 Step 5c2a,
	 * section 6 with v1.1 items 1, 2 and 7, v1.2 item 1 and v1.4 item 2): the
	 * era's live funding, read as era 0 reads its own. While a released
	 * candidate is pending, our lock, the candidate's parent at depth or
	 * either watch confirms it and clears an observed close, as in era 0:
	 * the parent at depth clears only a close seen in the mempool (#2176).
	 * Once a splice is adopted, only that splice's own watch does: the
	 * record's funding, which the watcher forgets once the child spends it,
	 * and the lock-depth rule (`recordAtDepth`) no longer count. The gate is
	 * the plain one whatever the opening's kind. False, for the record's own
	 * path, when the era has no adopted splice and no released candidate,
	 * as when its only attempts were aborted. An asset record's era reads no
	 * plain attempt, so it always takes its record's path.
	 */
	private eraSpliceDepth(id: string, record: IFinalChannelTypeRecord): boolean {
		const storage = this.config.finalOpening!.storage;
		const attempts = storage.canUpdateFinalCommitments
			? storage.loadFinalSpliceAttempts(id)
			: [];
		if (
			!attempts.some((a): boolean => !!a.adopted) &&
			!releasedFinalSpliceFunding(attempts[attempts.length - 1])
		)
			return false;
		const confirmed = this.spliceFundingConfirmed(
			id,
			bitcoin.Transaction.fromHex(record.funding.fundingTxHex).getId(),
			attempts
		);
		if (confirmed || this.closeGoneUnderLock(id, attempts))
			this.finalObservedClose.delete(id);
		this.finalTransport?.plainFundingDepth(id, confirmed);
		return true;
	}

	/**
	 * The depth of an asset record's era by era 0's rule (#2151 Step 5c2b1,
	 * section 6, and the diff review's NOTE-1), as `updateFinalDepth` reads
	 * era 0's asset splices. It applies once the era has an imported asset
	 * splice, while an adopted one awaits its import, or under the era's own
	 * `reconcile`: the asset splice gate is the imported child's
	 * availability, its watch at depth with the coordinator's verified
	 * import and no reconciliation (a conversion's hold reads as one too),
	 * and off with no imported child. Only that child's own watch clears an
	 * observed close (5c2a v1.1 item 2 and v1.2 item 1): the record's
	 * funding, which the watcher forgets once the child spends it, and the
	 * lock-depth rule no longer count. False, for the record's own path,
	 * while the era has no adopted splice, none of its own `reconcile` and
	 * no import awaited: a pending candidate leaves the record's own depth
	 * in force, and so does a hold alone.
	 */
	private assetEraDepth(id: string, record: IFinalChannelTypeRecord): boolean {
		const storage = this.config.finalOpening!.storage;
		if (record.type !== 'asset' || !storage.canSpliceDualFundedAssets)
			return false;
		const funding = storage.loadAssetSpliceFundingInfo(id);
		const imported = funding.active?.candidate.fundingTxid;
		const child =
			imported !==
			bitcoin.Transaction.fromHex(record.funding.fundingTxHex).getId()
				? imported
				: undefined;
		if (
			!child &&
			!funding.awaitingImport &&
			!(funding.reconciliation && this.eraReconciled(id, record))
		)
			return false;
		const watched = !!child && this.watchedAtDepth(id, child);
		if (watched) this.finalObservedClose.delete(id);
		this.finalTransport?.assetSpliceSpendable(
			id,
			watched &&
				!funding.reconciliation &&
				this.isAssetSpliceFundingAvailable(id, child!)
		);
		return true;
	}

	/**
	 * The record era's own `reconcile` (#2151 Step 5c2b1, v1.1 item 4): a lock
	 * row the era rule places, apart from a conversion's hold, which an
	 * asset record's funding info reads as a reconciliation too.
	 */
	private eraReconciled(id: string, record: IFinalChannelTypeRecord): boolean {
		return this.config
			.finalOpening!.storage.loadAssetEraRows(id, record.funding)
			.some(
				(r): boolean =>
					r.kind === 'asset-splice-lock' && r.event.kind === 'reconcile'
			);
	}

	/**
	 * The depth of a channel with a release follows the release's parent, by
	 * the parent's kind, before the asset splice block (#2151 Step 5c1,
	 * v1.2 item 1 and v1.3 item 1). False leaves the caller's path.
	 * - A record's funding: that record's path, a close cleared only by that
	 *   funding's watch at depth.
	 * - An era 0 splice (the opening's type) or a record's in-era splice:
	 *   that outpoint's watch, by the gate of its own type (#2151 Step 5c2a,
	 *   section 6, and Step 5c2b1, v1.1 item 5): the asset splice gate for
	 *   an asset splice on either opening, else the plain gate, which alone
	 *   clears a close, by that watch.
	 * - The opening: the caller's path, its txid and gate.
	 * - A parent that does not read: the caller's path with no record, else
	 *   the latest record's, which then clears no close.
	 * The release's own hold applies in each, as before. The invariant: an
	 * asset record whose import is unconfirmed is never a release's parent,
	 * since a later conversion cannot start until the earlier one's
	 * confirmation removes its released entry. So a record parent of the
	 * asset type is a confirmed conversion's, and its path never reaches
	 * `assetFundingSpendable`.
	 */
	private releasedParentDepth(
		id: string,
		opening: IFinalOpeningCandidate,
		e: IReleasedConversionExit,
		records: readonly IFinalChannelTypeRecord[]
	): boolean {
		const outpointOf = (f: {
			fundingTxHex: string;
			fundingOutputIndex: number;
		}): string =>
			bitcoin.Transaction.fromHex(f.fundingTxHex).getId() +
			':' +
			f.fundingOutputIndex;
		const parent = e.parentOutpoint;
		const record = parent
			? records.find((r): boolean => outpointOf(r.funding) === parent)
			: records.at(-1);
		if (record) {
			this.recordDepth(id, record, this.releasedDepthHeld(id), !!parent);
			return true;
		}
		if (!parent || parent === outpointOf(opening)) return false;
		const [txid] = parent.split(':');
		const watched = this.watchedAtDepth(id, txid);
		const depth = watched || this.releasedDepthHeld(id);
		const storage = this.config.finalOpening!.storage;
		// The parent's own type picks the gate (#2151 Step 5c2a, section 6),
		// on either opening (#2151 Step 5c2b1, v1.1 item 5): an asset
		// opening's era 0 splice and an asset record's in-era splice take the
		// asset gate, a plain record's in-era splice the plain one.
		if (
			storage.canOpenDualFundedAssets &&
			this.fundingTypeOf(id, parent) === 'asset'
		) {
			this.finalTransport?.assetSpliceSpendable(id, depth);
			return true;
		}
		if (watched) this.finalObservedClose.delete(id);
		this.finalTransport?.plainFundingDepth(id, depth);
		return true;
	}

	/**
	 * A funding's own type, from the channel's fundings (#2151 Step 5c2a,
	 * section 6); undefined for an outpoint they do not list.
	 */
	private fundingTypeOf(
		id: string,
		outpoint: string
	): IFinalChannelFunding['type'] | undefined {
		return finalBranchReaders(this.config.finalOpening!.storage)
			?.finalChannelFundings(id)
			.find((f): boolean => f.txid + ':' + f.outputIndex === outpoint)?.type;
	}

	/**
	 * A record's funding sets the depth by the record's type (#2151 Step 5a,
	 * 5.5): its watch or the lock-depth rule, or `held`, the release's own
	 * hold when the record is a release's parent (#2151 Step 5c1). Only the
	 * watch's depth clears a close, and only when `clear`. The funding is
	 * the given record's own (#2151 Step 5c2a, v1.2 item 1): the live
	 * funding of the current record's era when that era has no splice
	 * (`eraSpliceDepth` takes a plain era's otherwise, and `assetEraDepth`
	 * an asset era's imported one), and a release's parent funding itself,
	 * never the current era's.
	 */
	private recordDepth(
		id: string,
		record: IFinalChannelTypeRecord,
		held: boolean,
		clear: boolean
	): void {
		const storage = this.config.finalOpening!.storage;
		const txid = bitcoin.Transaction.fromHex(
			record.funding.fundingTxHex
		).getId();
		const watched = this.watchedAtDepth(id, txid);
		const confirmed = watched || this.recordAtDepth(id, record) || held;
		// Only the watch's depth clears a close; the lock-depth rule never does.
		if (watched && clear) this.finalObservedClose.delete(id);
		// A conversion's host confirmation imported an asset record's proofs
		// (#2151 Step 5a, 4.3), as a splice's import does.
		if (
			record.type === 'asset' &&
			finalBranchReaders(storage)?.conversionOfFunding(id, txid)?.confirmed
		)
			// A held record is never spendable (#2151 Step 5b, v1.1 item 7).
			this.finalTransport?.assetSpliceSpendable(
				id,
				confirmed && !this.conversionHeld(id)
			);
		else if (record.type === 'asset')
			this.finalTransport?.assetFundingSpendable(id, confirmed);
		// A plain record takes the plain gate whatever the current kind, so a
		// plain parent record of an asset record reads its depth, and the
		// splice transport hears every evaluation (#2151 Step 5c2a, v1.1 item
		// 1).
		else this.finalTransport?.plainFundingDepth(id, confirmed);
	}

	/**
	 * An asset record's era is live for asset updates (#2151 Step 5a, 5.1
	 * and v2.4 item 2): the latest record is asset, its conversion is
	 * confirmed, with no released entry and no hold (#2151 Step 5b, v1.1
	 * item 7).
	 */
	private assetRecordLive(
		id: string,
		record: IFinalChannelTypeRecord
	): boolean {
		const storage = this.config.finalOpening?.storage;
		return (
			record.type === 'asset' &&
			!this.conversionHeld(id) &&
			!this.releasedConversion(id) &&
			!!storage &&
			!!finalBranchReaders(storage)?.conversionOfFunding(
				id,
				bitcoin.Transaction.fromHex(record.funding.fundingTxHex).getId()
			)?.confirmed
		);
	}

	/**
	 * An asset record's own funding is available as a splice parent (#2151
	 * Step 5c2b1, section 3): its era is live and its funding at the lock
	 * depth, the update height's rule for the era's root.
	 */
	private assetRecordAtDepth(
		id: string,
		record: IFinalChannelTypeRecord
	): boolean {
		return this.assetRecordLive(id, record) && this.recordAtDepth(id, record);
	}

	/**
	 * The record's funding is at depth (#2151 Step 5a, 5.5 and amendment
	 * v2.1 item 3): its watch reported it at depth, or its conversion is
	 * confirmed and its observed height has the conversion's lock depth
	 * against the tip. Neither counts while a confirmed close outranks it.
	 */
	private recordAtDepth(
		id: string,
		record: { funding: IFinalFundingReference }
	): boolean {
		const live = bitcoin.Transaction.fromHex(
			record.funding.fundingTxHex
		).getId();
		if (this.outrankedByClose(id, live)) return false;
		if (this.finalDepthByChannel.get(id)?.has(live)) return true;
		const storage = this.config.finalOpening?.storage;
		const conversion =
			storage && finalBranchReaders(storage)?.conversionOfFunding(id, live);
		const height = this.finalObservedFunding.get(id)?.get(live)?.height;
		return (
			!!conversion?.confirmed &&
			height !== undefined &&
			height > 0 &&
			this._currentBlockHeight - height + 1 >= conversion.minimumDepth
		);
	}

	/**
	 * A final channel's exit, as `forceClose` requests it: a released
	 * conversion takes the observed branch's exit (#2151 Step 4c2, 2.1) or
	 * throws why it cannot, else the observed funding's; the sessions close.
	 */
	private requestFinalExit(
		idHex: string,
		peer: string,
		reason: ChannelCloseReason
	): Buffer {
		const storage = this.config.finalOpening!.storage;
		const lifted = this.conversionForceExit(idHex);
		if (lifted && 'error' in lifted) throw new Error(lifted.error);
		const exit =
			lifted?.exit ??
			storage.requestFinalOpeningExit(idHex, this.exitFunding(idHex));
		this.finalCloses.because(idHex, reason, true);
		this.finalTransport?.closed(peer, idHex);
		this.assetConversion?.closed(idHex);
		return exit;
	}

	/** Act on the latest signed exit for an outpoint with live funding depth, even while disconnected. */
	checkFinalHtlcDeadlines(
		height: number,
		claimMargin: number,
		offeredGrace: number,
		/** A forward's preimage owed on a received HTLC (#2187 Step 1, section 5). */
		owedPreimage?: (
			id: string,
			htlcId: bigint,
			hash: Buffer
		) => Buffer | undefined,
		/** Whether the node settles a received asset HTLC of the private splice profile (#2187 Step 6a, section 2). */
		profileExitDue?: (id: string, htlcId: bigint, hash: Buffer) => boolean,
		/**
		 * This channel alone, after a read of its funding, unless this tip's
		 * check passed it already. An `early` one is not that check: it comes
		 * before the peer had its time to settle, with margins of its own.
		 */
		only?: { id: string; early: boolean }
	): void {
		const storage = this.config.finalOpening?.storage;
		if (storage)
			this.deadlineWaits.check(
				(id) =>
					this.finalCloseStands(id) ||
					!!this.containedFinalRead(id)(() =>
						storage.loadFinalDaemonOpening(id)
					)?.exitToBroadcast
			);
		const ids = this.deadlineChannels(only);
		if (!only) this.deadlinesChecked.clear();
		if (!only?.early)
			for (const id of ids)
				if (!this.finalCloseStands(id)) this.deadlinesChecked.add(id);
		if (!only) this.assetSplice?.checkHtlcDeadlines(height, claimMargin);
		const ahead = only?.early ? 0 : WAITS_AHEAD;
		this.checkProfileHtlcDeadlines(
			ids,
			height,
			claimMargin,
			offeredGrace,
			ahead,
			profileExitDue
		);
		if (!storage?.canUpdateFinalCommitments) return;
		for (const id of ids) {
			if (this.finalCloseStands(id)) continue;
			try {
				const status = storage.loadFinalUpdateStatus(id);
				if (!status || (!status.pending && !status.htlcs.length)) continue;
				const opening = storage.loadFinalDaemonOpening(id);
				if (!opening || opening.exitToBroadcast) continue;
				const resolution = storage.loadFinalResolutionStates(id);
				if (!resolution) continue;
				const observed = this.exitFunding(id);
				if (!observed) {
					// A read at this tip may show it yet.
					this.deadlinesChecked.delete(id);
					continue;
				}
				const known = new Set(
					resolution.preimages.map((p) => sha256(p).toString('hex'))
				);
				for (const local of resolution.locals) {
					const funding = bitcoin.Transaction.fromBuffer(local.tx).ins[0].hash;
					if (!funding.equals(observed)) continue;
					const due = local.htlcs.find((htlc) => {
						const offered = htlc.offeredBy === 'local';
						const at =
							htlc.cltvExpiry + (offered ? offeredGrace : -claimMargin);
						return (
							height >= at - ahead &&
							(offered ||
								known.has(htlc.paymentHash.toString('hex')) ||
								!!owedPreimage?.(id, htlc.id, htlc.paymentHash)) &&
							this.deadlineGoes(id, htlc, at, height)
						);
					});
					if (!due) continue;
					const exit = storage.requestFinalOpeningExit(id, funding);
					this.finalCloses.because(
						id,
						due.offeredBy === 'local'
							? 'HTLC_EXPIRY_FORCE_CLOSE'
							: 'HTLC_CLAIM_FORCE_CLOSE',
						true
					);
					this.finalTransport?.closed(opening.session.peer, id);
					this.emit('broadcast:tx', exit);
					break;
				}
			} catch (err) {
				this.deadlineCheckFailed(id, height, err);
			}
		}
	}

	/** Whether the exit that `payment` wants from block `due` on goes out, or waits for the peer's word (#2434). */
	private deadlineGoes(
		id: string,
		payment: IFinalDeadlinePayment,
		due: number,
		height: number
	): boolean {
		const goes = this.deadlineWaits.goes(id, payment, due, height);
		// The peer can speak before the next block, and a run can end before it.
		if (!goes && height >= due) this.deadlinesChecked.delete(id);
		return goes;
	}

	/** The same for the exit that an asset splice takes for the payments of time limit `expiry`. */
	private spliceExitGoes(id: string, expiry: number, due: number): boolean {
		const height = this._currentBlockHeight;
		const { committed } =
			this.config.finalOpening!.storage.assetSpliceUpdateHead(id);
		const htlcs = committed?.htlcs.filter((h) => h.cltvExpiry <= expiry) ?? [];
		return htlcs.length
			? htlcs.some((h) => this.deadlineGoes(id, readUpdateHtlc(h), due, height))
			: height >= due;
	}

	/**
	 * A deadline check that threw is done again after the tip's next read,
	 * which may show the funding to close on. Its error is told once a tip.
	 */
	private deadlineCheckFailed(id: string, tip: number, error: unknown): void {
		// It has no exit for good, and its row says so.
		if (error instanceof FinalUpdateDataLossError) return;
		this.deadlinesChecked.delete(id);
		const text = error instanceof Error ? error.message : String(error);
		if (this.deadlineErrors.get(id + text) === tip) return;
		this.deadlineErrors.set(id + text, tip);
		this.emit('error', Buffer.from(id, 'hex'), text);
	}

	/**
	 * #2187 Step 6a (section 2 with v1.1 SHOULD-1): the asset arm, before the
	 * plain gate, since a generation 5 store has no plain update wallet. A
	 * channel of the private splice profile whose deadline has come exits
	 * once, as forceClose's final branch does; each channel is contained.
	 */
	private checkProfileHtlcDeadlines(
		ids: ReadonlySet<string>,
		height: number,
		claimMargin: number,
		offeredGrace: number,
		ahead: number,
		profileExitDue?: (id: string, htlcId: bigint, hash: Buffer) => boolean
	): void {
		const storage = this.config.finalOpening?.storage;
		if (!storage) return;
		for (const id of ids) {
			try {
				// The switch and the host's version first: no read with it off.
				if (!this.assetPaymentsChannel(id) || this.finalCloseStands(id))
					continue;
				const opening = storage.loadFinalDaemonOpening(id);
				if (!opening || opening.exitToBroadcast) continue;
				const outbox = assetUpdateOutbox(storage, id);
				if (!outbox.head.committed?.htlcs.length && !outbox.head.inProgress)
					continue;
				const due = assetUpdateExitDue(
					storage,
					id,
					outbox,
					height,
					claimMargin,
					offeredGrace,
					(htlcId, hash): boolean => !!profileExitDue?.(id, htlcId, hash),
					(payment, at): boolean => this.deadlineGoes(id, payment, at, height),
					ahead
				);
				if (!due) continue;
				this.emit(
					'broadcast:tx',
					this.requestFinalExit(id, opening.session.peer, due)
				);
			} catch (err) {
				this.deadlineCheckFailed(id, height, err);
			}
		}
	}

	/** The final channels with a funding to exit on, or `only` if it is one. */
	private deadlineChannels(only?: {
		id: string;
		early: boolean;
	}): ReadonlySet<string> {
		if (only && this.deadlinesChecked.has(only.id)) return new Set();
		const ids = new Set([
			...this.finalDepthByChannel.keys(),
			...this.finalObservedFunding.keys()
		]);
		if (!only?.early)
			for (const [id, reads] of this.finalReads)
				if ([...reads.values()].some((r) => r.unread)) ids.add(id);
		return only ? new Set(ids.has(only.id) ? [only.id] : []) : ids;
	}

	/** Whether a close of this final channel is on record and still found (#2446). */
	private finalCloseStands(id: string): boolean {
		const close = this.finalObservedClose.get(id);
		return !!close && !close.absent;
	}

	/**
	 * Record a read of a final channel's funding: whether the server has it
	 * unspent, or undefined when it did not answer.
	 */
	noteFinalFundingRead(id: string, txid: string, unspent?: boolean): void {
		if (unspent) this.finalCloses.forget(id, txid);
		if (!this.finalRules()) return;
		const reads = this.finalReads.get(id) ?? new Map();
		this.finalReads.set(id, reads);
		reads.set(txid, {
			unread: unspent === undefined,
			unspent: unspent ?? !!reads.get(txid)?.unspent
		});
	}

	/**
	 * A check of a final channel's funding ended. `known` says whether the
	 * history had an answer, `noteFinalFundingRead` before it whether the
	 * unspent list had one.
	 */
	finalFundingChecked(id: string, txid: string, known: boolean): void {
		const read = this.finalReads.get(id)?.get(txid);
		if (!read || this.finalCloseHeight(id) !== undefined) return;
		this.finalExitWaits.read(
			id,
			txid,
			known || !read.unread,
			!read.unread && read.unspent
		);
	}

	/** See `FinalExitWaits.sent`. */
	finalExitSent(id: string, txid: string, lost: boolean): boolean {
		const exit = this.finalExitWaits.sent(id, txid, lost);
		if (exit) this.noteFinalClose(id, true);
		return exit;
	}

	/**
	 * The server shows a close of this final channel, or none by a read of each
	 * of its fundings at this tip. True, under mainnet's rules, where there is
	 * none and this side has asked for none.
	 */
	noteFinalClose(id: string, shown: boolean): boolean {
		if (!this.finalRules()) return false;
		return !!this.containedFinalRead(id)(() =>
			shown
				? this.finalQuiet.shown(id)
				: this.finalQuiet.none(id, this._currentBlockHeight)
		);
	}

	/**
	 * Whether the coins of this final channel's children and claims are free,
	 * since the server has shown no close of it for 6 blocks.
	 */
	finalCoinsFree(id: string): boolean {
		return this.finalQuiet.over(id);
	}

	/**
	 * Under mainnet's rules, what this final funding spends besides the
	 * channel's own output, while coins of this wallet wait for it: its own or
	 * those of a child or a claim. Undefined where none do. A splice of a
	 * funding that can never confirm cannot either.
	 */
	finalFundingInputs(id: string, txid: string): IFundingInput[] | undefined {
		if (!this.finalRules()) return undefined;
		const { storage } = this.config.finalOpening!;
		return this.containedFinalRead(id)(() => {
			const readers = finalBranchReaders(storage)!;
			const found = readers.fundingInputs(id, txid);
			if (!found || !(found.own.length || claimsHoldCoins(storage, id)))
				return undefined;
			const parent = found.parent?.split(':')[0];
			if (!parent || !readers.lostFundings(id).has(parent)) return found.inputs;
			this.noteFundingLost(id, txid, true);
			return undefined;
		});
	}

	/**
	 * Something else has spent an input of this final funding for good, or that
	 * does not hold (any more). Meanwhile the wallet's coins that wait for it are
	 * free. The channel's record, keys, signatures and watches stay as they are.
	 */
	noteFundingLost(id: string, txid: string, lost: boolean): void {
		if (!this.finalRules()) return;
		const readers = finalBranchReaders(this.config.finalOpening!.storage)!;
		const own = this.containedFinalRead(id)(() =>
			readers.noteFundingLost(id, txid, lost)
				? readers.fundingInputs(id, txid)?.own ?? []
				: undefined
		);
		if (!own) return;
		if (lost)
			releaseInputPledgesBestEffort(
				this.fundingProvider,
				own.map((outpoint): { txid: string; vout: number } => {
					const [of, vout] = outpoint.split(':');
					return { txid: of, vout: Number(vout) };
				}),
				true
			);
		this.emitContained('final:coins-changed', Buffer.from(id, 'hex'));
	}

	/** See `FinalExitWaits.note`. */
	noteFinalExit(
		id: string,
		waitsFor: FinalExitWait | null,
		why?: string,
		idle?: boolean
	): void {
		this.finalExitWaits.note(id, waitsFor, why, idle);
	}

	/**
	 * The funding whose exit this side takes: an observed one, else, while no
	 * read of a funding has an answer, the one that the last answer had
	 * unspent, or the only one.
	 */
	private exitFunding(id: string): Buffer | undefined {
		const unread = (): Buffer | undefined => {
			const reads = this.finalReads.get(id);
			if (!reads || this.finalCloseStands(id)) return undefined;
			const exits = this.config
				.finalOpening!.storage.loadFinalFundingExits(id)
				.map(({ fundingTxid }) => ({
					fundingTxid,
					read: reads.get(txidToDisplayHex(fundingTxid))
				}))
				.filter((e) => e.read?.unread);
			const unspent = exits.filter((e) => e.read!.unspent);
			return (unspent.length ? unspent : exits).length === 1
				? (unspent[0] ?? exits[0]).fundingTxid
				: undefined;
		};
		let observed: Buffer | undefined;
		try {
			observed = this.observedFinalExit(id);
		} catch (error) {
			const last = unread();
			if (last) return last;
			throw error;
		}
		return observed ?? unread();
	}

	/** Whether this manager's final wallet runs under mainnet's rules. */
	finalRules(): boolean {
		const storage = this.config.finalOpening?.storage;
		return !!storage && underMainnetRules(storage);
	}

	/**
	 * The most payments that an asset channel has open each way: the host's
	 * `maxHtlcs`, and under mainnet's rules no more than the wallet's coins
	 * can claim.
	 */
	maxAssetHtlcs(): number {
		const storage = this.config.finalOpening?.storage;
		return Math.min(
			auxiliaryMaxHtlcs(this.config.auxiliaryChannels?.maxHtlcs),
			storage ? mostAssetPayments(storage) : Infinity
		);
	}

	/**
	 * Under mainnet's rules, what this final channel hands to the server after
	 * the checks `reads` of its fundings at one tip. Nothing more once its
	 * close is 100 deep.
	 */
	finalResends(id: string, reads: readonly IFinalFundingRead[]): Buffer[] {
		const height = this.finalCloseHeight(id);
		if (
			!this.finalRules() ||
			(height !== undefined &&
				this._currentBlockHeight - height >= IRREVOCABLE_DEPTH)
		)
			return [];
		return finalResends(
			this.config.finalOpening!.storage,
			id,
			reads,
			this.containedFinalRead(id)
		);
	}

	/** Under mainnet's rules, this side's exit and closes that spend `outpoint`. */
	finalEndings(id: string, outpoint: string): bitcoin.Transaction[] {
		if (!this.finalRules()) return [];
		return finalEndings(
			this.config.finalOpening!.storage,
			id,
			outpoint,
			this.containedFinalRead(id)
		);
	}

	/** What can spend these outputs of a final channel, each as `txid:index`. */
	finalFundingSpends(
		id: string,
		outpoints: readonly string[]
	): IFundingSpends | undefined {
		const store = this.config.finalOpening?.storage;
		return (
			store &&
			finalFundingSpends(
				store,
				id,
				outpoints,
				this.finalClose(id),
				() => {
					const [row] = this.finalOpeningInfo(Buffer.from(id, 'hex'));
					const locked = row?.lockedFundingTxids ?? [];
					return outpoints.some((at) => locked.includes(at.split(':')[0]));
				},
				this.containedFinalRead(id)
			)
		);
	}

	/** The height of the block in which this final channel was closed, while that is on record. */
	finalCloseHeight(id: string): number | undefined {
		const close = this.finalObservedClose.get(id);
		return close && !close.absent && (close.height ?? 0) > 0
			? close.height
			: undefined;
	}

	/** See IChainWatcherChannelManager. */
	beginFinalClose(
		id: string,
		parent: bitcoin.Transaction,
		height: number,
		claims: readonly IFinalOutputClaim[]
	): IFinalClosePass | undefined {
		const seen = this.finalObservedClose.get(id);
		if (!seen || seen.absent || seen.txid !== parent.getId()) return undefined;
		return this.containedFinalRead(id)(() => {
			const { storage } = this.config.finalOpening!;
			const agreed =
				seen.state === ChannelState.CLOSED && storage.loadFinalSimpleClose(id);
			const found = finalCloseParts(claims);
			// Both sides signed it, and the data here does not have it.
			if (found?.later) finalBranchReaders(storage)?.markFinalDataLoss(id);
			return this.finalCloses.begin(id, parent, {
				height: Math.max(0, height),
				closer: agreed
					? 'cooperative'
					: found?.parts
					? found.local
						? 'local'
						: 'remote'
					: 'unknown',
				...(found?.later && { later: found.later }),
				spends: [...(seen.spends ?? [])],
				asset: agreed ? !!agreed.asset : !!found?.asset,
				...(agreed
					? {
							paid: () => this.agreedPayouts(id, parent, agreed),
							imported: () => {
								const raw = storage.finalSponsoredClaim(
									id,
									assetCloseImportedKey(id)
								);
								return (
									!!raw &&
									bitcoin.Transaction.fromBuffer(raw).getId() === seen.txid
								);
							}
					  }
					: found?.parts && { parts: found.parts })
			});
		});
	}

	/** What the agreed close `tx` pays this side: to its own script, and under its units. */
	private agreedPayouts(
		id: string,
		tx: bitcoin.Transaction,
		close: IFinalSimpleCloseState
	): IFinalClosePayout[] {
		const { storage } = this.config.finalOpening!;
		const [ours, peers] = [close.localShutdown!, close.peerShutdown!].map(
			(raw) => decodeShutdownMessage(Buffer.from(raw, 'hex')).scriptPubkey
		);
		const vout = tx.outs.findIndex(({ script }) => script.equals(ours));
		const units = close.asset
			? assetCloseUnitSats(storage, id, tx, ours, peers)
			: 0;
		const address = addressOf(ours, storage);
		return [
			...(vout < 0
				? []
				: [{ vout, value: tx.outs[vout].value, ...(address && { address }) }]),
			...(units ? [{ value: units }] : [])
		];
	}

	/**
	 * Which transaction closed a final channel, of which type it is, and what
	 * became of each output of it that is this side's: the one answer that the
	 * channel's row and the balances give (#2439). Undefined while no close is
	 * seen. Before the first scan of a run it is the last run's.
	 */
	private finalClose(id: string): IFinalClose | undefined {
		const seen = this.finalObservedClose.get(id);
		if (seen?.absent) return undefined;
		const close =
			this.finalCloses.get(id, seen?.txid) ??
			(seen && {
				txid: seen.txid,
				height: Math.max(0, seen.height ?? 0),
				closer: seen.state === ChannelState.CLOSED ? 'cooperative' : 'unknown',
				spends: []
			});
		// Where the data here is older than the peer's, a transaction that is not
		// in it can be a splice too. Only a commitment is known to have closed it.
		return close?.closer === 'unknown' &&
			!close.later &&
			this.finalDataIsOlder(id)
			? undefined
			: close;
	}

	/** Whether the peer has still to say that the data here of a final channel is the newest. */
	private finalUnproven(id: string): boolean {
		return finalUnproven(this.config.finalOpening!.storage, id);
	}

	/** Whether the data here of a final channel is known to be older than its peer's (#2434). */
	private finalDataIsOlder(id: string): boolean {
		try {
			this.finalUpdateStatus(id);
			return !!finalDataLoss(this.config.finalOpening!.storage, id);
		} catch (error) {
			return error instanceof FinalUpdateDataLossError;
		}
	}

	/**
	 * `closeStatus` of a final channel whose close is seen, also while its row
	 * has `exit` in place of it: a balance counts by it from then on.
	 */
	seenFinalClose(id: Buffer): ICloseStatus | undefined {
		const close = this.finalClose(id.toString('hex'));
		return (
			close &&
			this.finalCloseStatus(
				id.toString('hex'),
				ChannelState.FORCE_CLOSED,
				close,
				undefined
			)
		);
	}

	/** `closeStatus` of a final channel in `state`; `exit` is this side's requested one. */
	private finalCloseStatus(
		id: string,
		state: ChannelState,
		close: IFinalClose | undefined,
		exit: string | undefined
	): ICloseStatus | undefined {
		if (!FINAL_ENDING.has(state)) return undefined;
		const closer =
			close && close.closer !== 'unknown'
				? close.closer
				: state === ChannelState.ERRORED
				? 'unknown'
				: state !== ChannelState.FORCE_CLOSED
				? 'cooperative'
				: exit && exit === (close?.txid ?? exit)
				? 'local'
				: 'unknown';
		const closingTxid = close?.txid ?? (closer === 'local' ? exit : undefined);
		const reason =
			closer === 'local' || closer === 'cooperative'
				? this.finalCloses.reason(id)
				: undefined;
		return {
			closer,
			...(reason && { reason }),
			...(closingTxid && { closingTxid }),
			broadcast: !!close,
			confirmationHeight: close?.height ?? 0,
			...(close?.asset && { auxiliary: true as const }),
			...(close
				? this.finalCloses.progress(close)
				: { resolution: 'pending' as const, over: false })
		};
	}

	/** Undefined where the store cannot say, which is reported once for each text. */
	private containedFinalRead(id: string): ContainedRead {
		return (read) => {
			try {
				return read();
			} catch (error) {
				const text = describeThrown(error);
				if (!this.finalReadReports.has(id + text)) {
					this.finalReadReports.add(id + text);
					this.emitContained('error', Buffer.from(id, 'hex'), text);
				}
				return undefined;
			}
		};
	}

	/**
	 * The commitment feerate of each open final channel, or of `only`, and the
	 * highest one this side can set where it may set one now.
	 */
	finalFeerates(only?: string): IFinalFeerate[] {
		const storage = this.config.finalOpening?.storage;
		if (!storage) return [];
		const rates: IFinalFeerate[] = [];
		for (const id of only
			? [only]
			: new Set([
					...this.finalDepthByChannel.keys(),
					...this.finalObservedFunding.keys()
			  ])) {
			if (this.finalObservedClose.has(id)) continue;
			const channelId = Buffer.from(id, 'hex');
			try {
				const [row] = this.finalOpeningInfo(channelId);
				if (row?.feeratePerKw === undefined || FINAL_ENDING.has(row.state))
					continue;
				const status = this.finalUpdateStatus(id);
				const settable =
					status &&
					!status.pending &&
					!status.multipleFunding &&
					this.finalTransport?.updatesReady(id) &&
					this.conversionRefusal(id, true) === undefined;
				rates.push({
					channelId: id,
					feeratePerKw: row.feeratePerKw,
					...(settable &&
						status.highestFeeratePerKw !== null && {
							highestFeeratePerKw: status.highestFeeratePerKw
						})
				});
			} catch (err) {
				this.emitContained(
					'error',
					channelId,
					err instanceof Error ? err.message : String(err)
				);
			}
		}
		return rates;
	}

	/**
	 * What `finalFundingsUpTo` read. Made on first use, so a manager built from
	 * its prototype reads it too.
	 */
	private finalFundingsRead?: Map<string, string[]>;

	/**
	 * The txids of a final channel's fundings up to `ref`, oldest first: the
	 * opening's, and each splice's and switch's of every era, by the funding
	 * that each one spent. They never change behind a funding, so they are read
	 * once for each: the forwards list the channel for every payment. Read
	 * tolerantly: a history that cannot be read takes no channel off the list.
	 */
	private finalFundingsUpTo(
		id: string,
		ref: Pick<IFinalFundingReference, 'fundingTxHex' | 'fundingOutputIndex'>
	): readonly string[] {
		const tip = fundingOutpoint(ref);
		const read = (this.finalFundingsRead ??= new Map());
		const known = read.get(tip.txid);
		if (known) return known;
		let fundings: IFinalChannelFunding[];
		try {
			fundings =
				finalBranchReaders(
					this.config.finalOpening!.storage
				)?.finalChannelFundings(id) ?? [];
		} catch {
			return [tip.txid];
		}
		const txids: string[] = [];
		let at: IFinalChannelFunding['parent'] = tip;
		while (at && !txids.includes(at.txid)) {
			const { txid, outputIndex } = at;
			txids.unshift(txid);
			at = fundings.find(
				(f): boolean => f.txid === txid && f.outputIndex === outputIndex
			)?.parent;
		}
		read.set(tip.txid, txids);
		return txids;
	}

	finalOpeningInfo(id?: Buffer): IChannelInfo[] {
		const storage = this.config.finalOpening?.storage;
		if (!storage) return [];
		const opening = id && storage.loadFinalDaemonOpening(id.toString('hex'));
		const openings = id
			? opening &&
			  (opening.funding ||
					!storage.finalOpeningAbandoned(opening.candidate.channelId))
				? [opening]
				: []
			: storage.loadFinalDaemonOpenings();
		return openings.map(
			({ candidate, session, funding, exitToBroadcast, readyExchanged }) => {
				let status: ReturnType<ChannelManager['finalUpdateStatus']> = null;
				// The data here is known to be older than the peer's (#2434).
				let older = !!finalDataLoss(storage, candidate.channelId);
				try {
					if (!older) status = this.finalUpdateStatus(candidate.channelId);
				} catch (error) {
					if (!(error instanceof FinalUpdateDataLossError)) throw error;
					older = true;
				}
				let dataLoss = older;
				const close = storage.loadFinalSimpleClose(candidate.channelId);
				const adopted = storage.canUpdateFinalCommitments
					? storage
							.loadFinalSpliceAttempts(candidate.channelId)
							.filter((a) => a.adopted)
							.slice(-1)[0]?.candidate?.funding
					: undefined;
				const ending = this.finalClose(candidate.channelId);
				const seenClose =
					older && !ending
						? undefined
						: this.finalObservedClose.get(candidate.channelId) ??
						  (ending && {
								txid: ending.txid,
								state:
									ending.closer === 'cooperative'
										? ChannelState.CLOSED
										: ChannelState.FORCE_CLOSED
						  });
				const exitTxid =
					exitToBroadcast &&
					bitcoin.Transaction.fromBuffer(exitToBroadcast).getId();
				const closingTxid = seenClose?.txid ?? exitTxid;
				const kind = currentKindOf(
					storage,
					candidate.channelId,
					session.assetEvidence ? 'asset' : 'plain'
				);
				const typeRecord = channelTypeRecordsOf(
					storage,
					candidate.channelId
				).at(-1);
				// The current asset era's funding info: era 0's with no record,
				// an asset record's own era (#2151 Step 5c2b1, section 8), with
				// its live funding, pending splice and closing commitment.
				const asset =
					(typeRecord
						? typeRecord.type === 'asset'
						: !!session.assetEvidence) &&
					funding &&
					storage.canSpliceDualFundedAssets
						? storage.loadAssetSpliceFundingInfo(
								candidate.channelId,
								closingTxid
						  )
						: undefined;
				// A conversion's hold (#2151 Step 5b, v1.2 item 1): its own flag,
				// never dataLoss, so the balances stay listed.
				const held = this.conversionHeld(candidate.channelId);
				// Only an era's own `reconcile` is data loss: the record arm reads
				// a hold as reconciliation too, and the hold alone keeps its own
				// flag (#2151 Step 5c2b1, v1.1 item 4); a hold over the era's own
				// `reconcile` is data loss as well.
				if (
					asset?.reconciliation &&
					!asset.closing &&
					(!typeRecord || this.eraReconciled(candidate.channelId, typeRecord))
				)
					dataLoss = true;
				const closing = asset?.closing;
				// The era's adopted splice goes ahead of the record's funding it
				// spent (#2151 Step 5c2a, section 7 and v1.1 item 14): the attempts
				// are the current era's, so an earlier era's splice, which a
				// record replaced, is never listed (#2151 Step 5a, 5.4).
				const adoptedRef =
					asset?.active?.candidate.funding ??
					adopted ??
					typeRecord?.funding ??
					candidate;
				const fundingRef = closing?.funding ?? adoptedRef;
				const activeTx = bitcoin.Transaction.fromHex(fundingRef.fundingTxHex);
				const previousFundingTxids = this.finalFundingsUpTo(
					candidate.channelId,
					fundingRef
				).slice(0, -1);
				// A splice or a switch locks on a funding that has locked. The
				// funding of a force close can be one that has not.
				const locked = this.finalFundingsUpTo(candidate.channelId, adoptedRef);
				const lockedFundingTxids =
					readyExchanged || locked.length > 1 ? [...locked] : [];
				// An asset record's balances are its current asset ledger's.
				const latest =
					asset || typeRecord?.type === 'asset'
						? storage.assetSpliceUpdateHead(candidate.channelId).committed
						: undefined;
				const current = (txid: string, index: number) =>
					latest?.members.find(
						(m) => m.fundingTxid === txid && m.outputIndex === index
					);
				// Both halves of a round have the same balances, and of one that
				// was given up the peer's is left.
				const live =
					(closing && isWhole(closing)
						? closing.localRecovery
						: closing?.remoteRecovery) ??
					current(activeTx.getId(), fundingRef.fundingOutputIndex)
						?.localRecovery ??
					asset?.active?.candidate.localRecovery;
				const splicing =
					!!asset?.pending.length &&
					!dataLoss &&
					!exitToBroadcast &&
					!seenClose;
				const pending =
					splicing && asset!.pending.length === 1
						? asset!.pending[0].candidate
						: undefined;
				const enabled =
					!!status &&
					!close &&
					!held &&
					this.finalTransport?.updatesReady(candidate.channelId);
				// A channel of the private splice profile lists its local alias
				// too, behind the switch (#2187 Step 4a, section 3).
				const localReady =
					(status || this.assetPaymentsChannel(candidate.channelId)) &&
					storage.loadFinalLocalChannelReady(candidate.channelId);
				const alias =
					localReady && decodeChannelReadyMessage(localReady).shortChannelId;
				// #2151 E1b (B1): a fold of stored rows, caught and memoized, so
				// the HTLC and forward paths that list a channel pay one count.
				const conversion = this.assetConversion?.status(candidate.channelId);
				const state =
					older && seenClose
						? seenClose.state
						: dataLoss
						? ChannelState.ERRORED
						: seenClose
						? seenClose.state
						: exitToBroadcast
						? ChannelState.FORCE_CLOSED
						: held
						? ChannelState.ERRORED
						: close?.localTransaction || close?.peerTransaction
						? ChannelState.CLOSED
						: close?.locked
						? ChannelState.NEGOTIATING_CLOSING
						: close
						? ChannelState.SHUTTING_DOWN
						: splicing
						? ChannelState.SPLICING
						: enabled
						? ChannelState.NORMAL
						: this.finalTransport?.state(
								candidate.channelId,
								!!funding,
								!!readyExchanged
						  ) ??
						  (funding
								? ChannelState.AWAITING_FUNDING_CONFIRMED
								: ChannelState.AWAITING_TX_SIGNATURES);
				const waits = ending?.height
					? {}
					: this.finalExitWaits.row(candidate.channelId, () =>
							older
								? [activeTx.getId()]
								: storage
										.loadFinalFundingExits(candidate.channelId)
										.map(({ fundingTxid }) => txidToDisplayHex(fundingTxid))
					  );
				// `exit` says it until a block has the close. An agreed one that is
				// seen pays the wallet from then on, and its state stays while the
				// server has not said what became of it.
				const closeStatus =
					waits.exit &&
					ending?.closer !== 'cooperative' &&
					state !== ChannelState.CLOSED
						? undefined
						: this.finalCloseStatus(
								candidate.channelId,
								state,
								ending,
								exitTxid
						  );
				// Nothing closes it, and what would waits for the peer's word.
				const exit =
					!dataLoss && !seenClose && !exitToBroadcast
						? this.deadlineWaits.row(candidate.channelId)
						: undefined;
				const spliceWait =
					closingTxid || dataLoss
						? undefined
						: this.finalSplice?.waitsFor(candidate.channelId) ??
						  this.assetSplice?.waitsFor(candidate.channelId);
				const assetIds =
					typeRecord?.type === 'asset' &&
					storage.finalChannelAssetIds?.(
						candidate.channelId,
						typeRecord.parent
					);
				return {
					kind: kind === 'asset' ? 'asset' : 'final',
					...(assetIds && { assetIds }),
					...(kind === 'asset' && { auxiliary: true as const }),
					channelId: Buffer.from(candidate.channelId, 'hex'),
					channelType: Buffer.from(
						typeRecord?.channelType ?? candidate.channelType,
						'hex'
					),
					peerPubkey: session.peer,
					isPrivate: true,
					isOpener: candidate.isInitiator,
					state,
					fundingTxid: activeTx.getId(),
					fundingOutputIndex: fundingRef.fundingOutputIndex,
					localBalanceMsat:
						status?.localBalanceMsat ??
						(dataLoss
							? 0n
							: live
							? BigInt(live.localBalanceMsat)
							: BigInt(candidate.localContributionSats) * 1000n),
					remoteBalanceMsat:
						status?.remoteBalanceMsat ??
						(dataLoss
							? 0n
							: live
							? BigInt(live.remoteBalanceMsat)
							: BigInt(candidate.remoteContributionSats) * 1000n),
					fundingSatoshis: BigInt(
						activeTx.outs[fundingRef.fundingOutputIndex].value
					),
					...(alias && { shortChannelId: alias.toString('hex') }),
					...(splicing && { payThroughSplice: false }),
					...(pending && {
						pendingSpliceTxid: pending.fundingTxid,
						pendingSpliceLocalBalanceMsat: BigInt(
							(current(pending.fundingTxid, pending.outputIndex) ?? pending)
								.localRecovery.localBalanceMsat
						)
					}),
					...(previousFundingTxids.length && { previousFundingTxids }),
					...(lockedFundingTxids.length && { lockedFundingTxids }),
					...(status
						? { htlcCount: status.htlcs.length }
						: (asset || typeRecord?.type === 'asset') && !dataLoss
						? { htlcCount: live?.htlcs.length ?? 0 }
						: {}),
					...(!dataLoss && {
						feeratePerKw:
							status?.feeratePerKw ??
							latest?.feerate ??
							session.terms.commitmentFeeratePerKw
					}),
					spendableOutboundMsat:
						enabled && status && !status.pending
							? status.spendableOutboundMsat
							: 0n,
					htlcUsable: !!enabled && !status?.pending,
					...(older && { localDataLoss: true as const }),
					...(!dataLoss &&
						!seenClose &&
						!exitToBroadcast &&
						this.finalUnproven(candidate.channelId) && {
							restoreRecencyUnproven: true
						}),
					...(spliceWait && { spliceWait }),
					...(conversion && { conversion }),
					...(closeStatus && { closeStatus }),
					...(exit && { exit }),
					...waits
				};
			}
		);
	}

	/**
	 * Why this wallet opens no final channel of `type` with `peer`, whoever
	 * asks and whatever both inits allow, or null.
	 */
	finalOpeningLimit(peer: string, type: Buffer): string | null {
		const storage = this.config.finalOpening?.storage;
		const network = storage && finalNetworkOf(storage);
		if (
			network &&
			!network.directAssetOpenings &&
			isAssetOpeningType(type.toString('hex'))
		)
			return `On ${network.name} no channel opens with an asset in it: open one with bitcoin and switch it`;
		const named = this.config.finalChannelPeers;
		return named && !named.has(peer)
			? 'Without an extension for asset channels, this wallet opens a final channel only with a peer that its finalChannelPeers names'
			: null;
	}

	/** Why a final channel may not come to hold `capacity` sats, from the `now` that it holds, or null. */
	finalCapacityLimit(capacity: bigint, now = 0n): string | null {
		const storage = this.config.finalOpening?.storage;
		return storage ? finalCapacityRefusal(storage, capacity, now) : null;
	}

	/** The sats that still fit in a final channel, or undefined without a cap. */
	finalSpliceRoom(channelId: Buffer): bigint | undefined {
		const storage = this.config.finalOpening?.storage;
		const [row] = this.finalOpeningInfo(channelId);
		return storage && row && finalChannelRoom(storage, row.fundingSatoshis);
	}

	private finalOpeningRefusal(
		peer: string,
		type: Buffer,
		flags: number | undefined,
		unsupported: boolean
	): string | null {
		const limit = this.finalOpeningLimit(peer, type);
		if (limit) return limit;
		if (
			isAssetOpeningType(type.toString('hex')) &&
			(!this.assetOpening ||
				(type.toString('hex') === ASSET_SPLICE_RECOVERY_TYPE_HEX) !==
					!!this.config.finalOpening?.storage.canRecoverAssetSplice)
		)
			return 'Asset opening requires an enrolled wallet and provider';
		if (
			!this.finalTransport ||
			!this.config.finalOpening?.storage.canSignFinalOpening ||
			!this.config.allocateChannelKeyIndex ||
			!this.fundingProvider?.resolveFinalOpeningInputs ||
			!this.config.finalOpeningNegotiated?.(peer, type)
		)
			return 'Final Taproot opening requires an enrolled wallet, verified inputs and negotiated peer features';
		if (flags !== 0 || unsupported)
			return 'Unsupported options for a private final Taproot opening';
		return null;
	}

	/**
	 * Whether a plain final opening of `type` with `peer` opens with the
	 * asset type's channel parameters (#2359): when both inits negotiate
	 * asset conversion, as the conversion's own gate reads them, so the
	 * channel can later convert. Each side reads its own config and the
	 * peer's init, so an acceptor's limits stay its own. Without a host, a
	 * conversion wallet under mainnet's rules opens every plain final channel
	 * so, for the host that may come.
	 */
	private convertibleOpening(peer: string, type: Buffer): boolean {
		if (this.config.finalChannelPeers) return true;
		const local = this.config.localFeatures;
		const remote = this.config.auxiliaryPeerFeatures
			? this.config.auxiliaryPeerFeatures(peer)
			: this.peerManager?.getPeer(peer)?.getRemoteInit()?.features;
		return !!local && assetConversionNegotiated(local, remote, type);
	}

	private handleOpenChannel2(peerPubkey: string, payload: Buffer): void {
		let msg: ReturnType<typeof decodeOpenChannel2Message>;
		try {
			msg = decodeOpenChannel2Message(payload);
		} catch (err) {
			const detail = err instanceof Error ? err.message : String(err);
			const reason = `Undecodable open_channel2: ${detail}`;
			// Same shape as the open_channel guard: the negotiation id sits
			// at 32..64, after the chain_hash.
			if (payload.length >= 64) {
				this.refuseInboundOpen(
					peerPubkey,
					Buffer.from(payload.subarray(32, 64)),
					reason
				);
			} else {
				this.emitContained('error', null, reason);
			}
			return;
		}

		// V2 establishment is conditioned on NEGOTIATED option_dual_fund:
		// BOTH our advertised vector and the peer's init must carry it, so
		// an open_channel2 outside that contract is refused ahead of
		// everything with an effect: no keys derived, no temp channel, no
		// row. This is what makes a masked feature vector (quorum +
		// preferTaproot masks the bit because taproot v2 signing does not
		// exist) hold on the INBOUND side too. The refusal is PEER-VISIBLE:
		// a local event alone would leave the opener parked in
		// DUAL_FUNDING_V2 forever, so a wire error scoped to the temporary
		// channel id cancels the open on its side. A manager built without
		// a feature vector, or driven without a peer manager (unit
		// harnesses), negotiates for itself and is left alone.
		const localFeatures = this.config.localFeatures;
		const localLacks =
			localFeatures !== undefined &&
			!localFeatures.hasFeature(Feature.DUAL_FUND);
		const remoteInit = this.peerManager?.getPeer(peerPubkey)?.getRemoteInit();
		const remoteLacks =
			!!remoteInit && !remoteInit.features.hasFeature(Feature.DUAL_FUND);
		if (localLacks || remoteLacks) {
			const reason = localLacks
				? 'open_channel2 refused: this node does not advertise option_dual_fund'
				: 'open_channel2 refused: the peer did not advertise option_dual_fund';
			this.refuseInboundOpen(peerPubkey, msg.channelId, reason);
			return;
		}

		const expectedTempId = deriveV2TemporaryChannelId(msg.revocationBasepoint);
		if (!msg.channelId.equals(expectedTempId)) {
			this.refuseInboundOpen(
				peerPubkey,
				msg.channelId,
				'open_channel2 refused: channel_id does not match the opener revocation basepoint'
			);
			return;
		}
		const proposedTempId = msg.channelId.toString('hex');
		if (
			this.tempChannels.has(proposedTempId) ||
			this.channels.has(proposedTempId) ||
			this.channelPeers.has(proposedTempId)
		) {
			this.refuseInboundOpen(
				peerPubkey,
				msg.channelId,
				'open_channel2 refused: channel_id is already in use'
			);
			return;
		}

		// The PROPOSED channel_type is validated with the same timing and
		// visibility as the feature guard above: before keys are derived or
		// a temp channel is retained, with a wire error so the opener is
		// not parked in DUAL_FUNDING_V2 forever. Advertising dual_fund says
		// nothing about the commitment format the type asks for; a taproot
		// or otherwise unsupported type accepted here would echo through
		// ACCEPT_CHANNEL2 and then die at the commitment stage with a burnt
		// key index and a stuck retained channel.
		const asset = isAssetOpeningType(msg.channelType?.toString('hex'));
		const final =
			asset || isFinalTaprootTypeHex(msg.channelType?.toString('hex'));
		const typeRefusal = final
			? this.finalOpeningRefusal(
					peerPubkey,
					msg.channelType!,
					msg.channelFlags,
					!!(msg.requestFunds || msg.disableChannelReserve)
			  )
			: validateV2ChannelType(
					msg.channelType ?? null,
					localFeatures,
					remoteInit?.features
			  );
		const refusal =
			typeRefusal ??
			(final && !asset && this.finalRules()
				? offeredFeerateRefusal(
						msg.fundingFeeratePerkw,
						msg.commitmentFeeratePerkw
				  )
				: null);
		if (refusal) {
			const reason = `open_channel2 refused: ${refusal}`;
			this.refuseInboundOpen(peerPubkey, msg.channelId, reason);
			return;
		}
		// BOLT 2: scid_alias types are never announceable; an opener
		// pairing the alias type with the announce flag is refused with the
		// same wire visibility.
		const aliasAnnounce = scidAliasAnnounceRefusal(
			msg.channelType ?? null,
			(msg.channelFlags & 0x01) !== 0
		);
		if (aliasAnnounce) {
			const reason = `open_channel2 refused: ${aliasAnnounce}`;
			this.refuseInboundOpen(peerPubkey, msg.channelId, reason);
			return;
		}

		// Reject opens for a chain we do not operate on (the v1 open path
		// applies the same guard).
		if (
			this.config.chainHash &&
			msg.chainHash &&
			!msg.chainHash.equals(this.config.chainHash)
		) {
			this.refuseInboundOpen(
				peerPubkey,
				msg.channelId,
				`open_channel2 for unknown chain ${msg.chainHash.toString('hex')}`
			);
			return;
		}
		if (this._namespaceCannotRecordANewChannel()) {
			this.refuseInboundOpen(peerPubkey, msg.channelId, NAMESPACE_LOST_REFUSAL);
			return;
		}
		// Issue #906: the new-channel fence, on the wire before any derivation
		// or temporary-channel retention, and generic on the wire (the v1
		// acceptor does the same).
		const fence = this._newChannelRefusal();
		if (fence) {
			this.refuseInboundOpen(
				peerPubkey,
				msg.channelId,
				fence,
				NEW_CHANNEL_FENCE_WIRE_REASON
			);
			return;
		}

		// Liquidity ads: when this open would make us SIGN a will_fund (the
		// buyer requested funds and we sell), the buyer-supplied blockheight
		// must be bounded BEFORE any key derivation or temp-channel retention.
		// The signed witness data writes lease_expiry = blockheight +
		// LEASE_DURATION_BLOCKS as a u32, so a wire-valid 0xffffffff would
		// throw out of signWillFund AFTER the temporary channel was stored:
		// repeated opens then accumulate retained channels with no
		// wire-visible answer (issue #536 review). The finer tip-window check
		// stays in the channel (it needs the channel's current height); this
		// bound only guarantees the arithmetic the signature commits to
		// cannot overflow.
		if (
			msg.requestFunds &&
			msg.requestFunds.requestedSats > 0n &&
			this.config.leaseRates &&
			this.config.nodePrivateKey &&
			!hasSimpleTaprootBit(msg.channelType)
		) {
			const bh = msg.requestFunds.blockheight;
			if (
				!Number.isInteger(bh) ||
				bh < 1 ||
				bh > 0xffffffff - LEASE_DURATION_BLOCKS
			) {
				this.refuseInboundOpen(
					peerPubkey,
					msg.channelId,
					`Buyer lease blockheight ${bh} is out of the acceptable range`
				);
				return;
			}
		}
		// Issue #1394: the per-peer quota, on the wire before derivation as in
		// the v1 acceptor. v1 and v2 opens share it.
		if (this._pendingInboundOpensFull(peerPubkey)) {
			this.refuseInboundOpen(
				peerPubkey,
				msg.channelId,
				`open_channel2 refused: ${MAX_PENDING_INBOUND_OPENS_PER_PEER} opens from this peer are already pending`
			);
			return;
		}

		let assetContribution = 0n;
		if (asset) {
			if (!encodeOpenChannel2Message(msg).equals(payload)) {
				this.refuseInboundOpen(
					peerPubkey,
					msg.channelId,
					'Unsupported asset opening terms'
				);
				return;
			}
			try {
				assetContribution = this.assetOpening!.contribution(
					peerPubkey,
					false,
					msg.fundingSatoshis
				);
			} catch (err) {
				this.refuseInboundOpen(
					peerPubkey,
					msg.channelId,
					String(err),
					'Asset opening refused'
				);
				return;
			}
		}
		const over =
			final && this.finalCapacityLimit(msg.fundingSatoshis + assetContribution);
		if (over) {
			this.refuseInboundOpen(
				peerPubkey,
				msg.channelId,
				`open_channel2 refused: ${over}`
			);
			return;
		}
		const chKeys = this.deriveKeysForNewChannel();
		// Issue #906: the index is consumed HERE, ahead of the parameter
		// validation the channel does below, so every exit from here on that
		// is not an accept_channel2 gives it back: the refusals through
		// dispatchInboundOpenActions, the stale-selection returns in the lease
		// continuation, and a throw on the way through this catch.
		/** Set once the open is in tempChannels, so a throw can undo it. */
		let registered: Channel | null = null;
		/**
		 * Set once the answer is being dispatched: past that point a throw is
		 * an observer's, not this open's, and the index is the dispatcher's
		 * business (the lease continuations dispatch after this frame ends,
		 * and carry the release themselves).
		 */
		let answered = false;
		try {
			const configured = this.config.localConfig || DEFAULT_CHANNEL_CONFIG;
			const own =
				final && !asset && this.convertibleOpening(peerPubkey, msg.channelType!)
					? assetTypeChannelConfig(configured)
					: configured;
			const state = createAcceptorState({
				temporaryChannelId: msg.channelId,
				fundingSatoshis: 0n,
				pushMsat: 0n,
				localConfig: own,
				localBasepoints: chKeys.basepoints,
				localPerCommitmentSeed: chKeys.perCommitmentSeed,
				remoteBasepoints: {
					fundingPubkey: msg.fundingPubkey,
					revocationBasepoint: msg.revocationBasepoint,
					paymentBasepoint: msg.paymentBasepoint,
					delayedPaymentBasepoint: msg.delayedPaymentBasepoint,
					htlcBasepoint: msg.htlcBasepoint,
					firstPerCommitmentPoint: msg.firstPerCommitmentPoint
				},
				remoteConfig: {
					dustLimitSatoshis: msg.dustLimitSatoshis,
					maxHtlcValueInFlightMsat: msg.maxHtlcValueInFlightMsat,
					channelReserveSatoshis: 10_000n,
					htlcMinimumMsat: msg.htlcMinimumMsat,
					toSelfDelay: msg.toSelfDelay,
					maxAcceptedHtlcs: msg.maxAcceptedHtlcs,
					feeratePerKw: msg.commitmentFeeratePerkw
				}
			});

			const signer = this.makeSigner(
				chKeys.channelIndex,
				chKeys.fundingPrivkey,
				chKeys.htlcBasepointSecret
			);
			const channel = new Channel(state, signer);
			channel.setBlockHeight(this._currentBlockHeight);
			if (this.config.chainHash) {
				channel.announcementChainHash = this.config.chainHash;
			}
			channel.channelKeyIndex = chKeys.channelIndex;
			channel.setMaxFundingSatoshis(this.maxFundingForPeer(peerPubkey));
			if (final) enrollFinalNegotiation(channel, asset);
			else this.configureZeroReserve(channel, peerPubkey);
			const tempId = msg.channelId.toString('hex');
			this.tempChannels.set(tempId, channel);
			this.channelPeers.set(tempId, peerPubkey);
			registered = channel;

			// Trust-set membership only; handleOpenChannel2 flips zero-conf
			// semantics when (and only when) the opener proposed the zero_conf
			// channel type. Mirrors the v1 acceptor path.
			if (this.zeroConfManager.isTrustedPeer(peerPubkey)) {
				channel.setTrustedPeer();
			}

			// Generate per-commitment points for local params
			const localParams: IDualFundingParams = {
				fundingSatoshis: assetContribution,
				fundingFeeratePerkw: msg.fundingFeeratePerkw,
				commitmentFeeratePerkw: msg.commitmentFeeratePerkw,
				dustLimitSatoshis: own.dustLimitSatoshis,
				maxHtlcValueInFlightMsat: own.maxHtlcValueInFlightMsat,
				htlcMinimumMsat: own.htlcMinimumMsat,
				toSelfDelay: own.toSelfDelay,
				maxAcceptedHtlcs:
					asset && this.config.finalOpening?.storage.canSpliceDualFundedAssets
						? Math.min(own.maxAcceptedHtlcs, this.maxAssetHtlcs())
						: own.maxAcceptedHtlcs,
				locktime: msg.locktime,
				localBasepoints: chKeys.basepoints,
				localPerCommitmentSeed: chKeys.perCommitmentSeed,
				secondPerCommitmentPoint: perCommitmentPointFromSecret(
					generateFromSeed(chKeys.perCommitmentSeed, 0xffffffffffffn - 1n)
				)
			};

			// Liquidity ads (bLIP-0051): if the buyer requested funds and we sell
			// liquidity, contribute the requested amount and sign a will_fund over our
			// funding pubkey + the buyer's blockheight + channel_type + our rates.
			//
			// Script-enforced lease and simple taproot channels are MUTUALLY-EXCLUSIVE
			// commitment types (LND's taproot script builders have no lease/CLTV lock —
			// there is no interoperable "leased taproot" commitment). Never offer a lease
			// on a taproot channel; open it as a normal (unleased) taproot channel instead.
			if (
				msg.requestFunds &&
				// A 0-sat request is a degenerate lease: nothing to contribute and
				// nothing to charge for. Accept as a plain (unleased) open instead
				// of signing a will_fund and then failing to fund zero.
				msg.requestFunds.requestedSats > 0n &&
				this.config.leaseRates &&
				this.config.nodePrivateKey &&
				!hasSimpleTaprootBit(msg.channelType)
			) {
				const signature = signWillFund(
					chKeys.basepoints.fundingPubkey,
					msg.requestFunds.blockheight,
					this.config.leaseRates,
					this.config.nodePrivateKey
				);
				localParams.willFund = {
					signature,
					leaseRates: this.config.leaseRates
				};
				localParams.fundingSatoshis = msg.requestFunds.requestedSats;
			}

			if (localParams.willFund && msg.requestFunds) {
				// The lease contribution must actually be FUNDED: source wallet
				// inputs + change for it, register them on the channel (the
				// interactive-tx drive contributes and later signs them), and only
				// then answer with will_fund. No wallet coverage: withdraw the
				// offer and accept as a plain zero-contribution acceptor rather
				// than negotiating a funding tx we cannot fund.
				const requested = msg.requestFunds.requestedSats;
				const fp = this.fundingProvider;
				if (canSelectDualFundingInputs(fp)) {
					const isCurrentOpen = (): boolean =>
						this.tempChannels.get(tempId) === channel &&
						this.channelPeers.get(tempId) === peerPubkey;
					let selection: Promise<IDualFundingSelection>;
					try {
						// We are the ACCEPTOR here (answering open_channel2), so our fee
						// share excludes the common fields and the shared funding output.
						// The session does not exist until handleOpenChannel2 runs below,
						// hence the literal rather than session.isInitiator().
						selection = selectDualFundingContribution(
							fp,
							requested,
							msg.fundingFeeratePerkw,
							false
						);
					} catch (err) {
						selection = Promise.reject(err);
					}
					void selection
						.then(
							({ inputs, changeScript }) => {
								// Wallet selection can outlive a disconnect and same-id retry.
								// A stale completion must not mutate or dispatch for its old
								// channel; its just-pledged inputs were never registered
								// anywhere, so their pledges release at once (issue #311).
								if (!isCurrentOpen()) {
									this.releaseStaleSelectionPledges(inputs);
									// Issue #906: this open is over without an answer, so its
									// key index is unused too (the release is a no-op unless
									// it is still the last one handed out).
									this._releaseUnusedChannelIndex(chKeys.channelIndex);
									return;
								}
								channel.setDualFundingContribution(
									inputs,
									changeScript,
									requested,
									msg.fundingFeeratePerkw
								);
								this.dispatchInboundOpenActions(
									peerPubkey,
									channel,
									channel.handleOpenChannel2(msg, localParams),
									chKeys.channelIndex,
									MessageType.ACCEPT_CHANNEL2
								);
							},
							(err) => {
								if (!isCurrentOpen()) {
									this._releaseUnusedChannelIndex(chKeys.channelIndex);
									return;
								}
								this.emitContained(
									'error',
									msg.channelId,
									`Lease contribution not funded (${
										(err as Error)?.message ?? err
									}); accepting without will_fund`
								);
								// The diagnostic observer can synchronously disconnect and replace
								// this open, so ownership must be checked again after it returns.
								if (!isCurrentOpen()) {
									this._releaseUnusedChannelIndex(chKeys.channelIndex);
									return;
								}
								delete localParams.willFund;
								localParams.fundingSatoshis = 0n;
								// Withdrawn lease → plain zero-contribution accept; register
								// the empty contribution so the drive still answers the
								// opener's turns (see below).
								channel.setDualFundingContribution(
									[],
									Buffer.alloc(0),
									0n,
									msg.fundingFeeratePerkw
								);
								this.dispatchInboundOpenActions(
									peerPubkey,
									channel,
									channel.handleOpenChannel2(msg, localParams),
									chKeys.channelIndex,
									MessageType.ACCEPT_CHANNEL2
								);
							}
						)
						.catch((err) => {
							// Dispatch failures are not wallet-selection failures and must not
							// run the fallback a second time.
							this.emitContained(
								'error',
								msg.channelId,
								`Lease open dispatch failed: ${(err as Error)?.message ?? err}`
							);
						});
					return;
				}
				// No funding provider: keep the legacy behavior (the embedder — or a
				// test harness — drives the contribution itself via addTxInput).
			} else if (!asset) {
				// Plain zero-contribution accept. Register the EMPTY contribution so
				// the interactive-tx drive takes our turns: with nothing to add it
				// answers each opener message with tx_complete. Without a registered
				// contribution the drive is a no-op (reserved for the legacy
				// embedder-driven flow), the acceptor never completes, and the
				// negotiation deadlocks with both sides parked in DUAL_FUNDING_V2 —
				// which is exactly how every beignet-to-beignet v2 open hung (CLN
				// acceptors reply on their own, so interop tests never caught it).
				channel.setDualFundingContribution(
					[],
					Buffer.alloc(0),
					0n,
					msg.fundingFeeratePerkw
				);
			}

			const answer = channel.handleOpenChannel2(msg, localParams);
			if (
				asset &&
				answer.some(
					(a) =>
						a.type === ChannelActionType.SEND_MESSAGE &&
						a.messageType === MessageType.ACCEPT_CHANNEL2
				)
			)
				this.assetOpening!.register(channel, peerPubkey);
			answered = true;
			this.dispatchInboundOpenActions(
				peerPubkey,
				channel,
				answer,
				chKeys.channelIndex,
				MessageType.ACCEPT_CHANNEL2
			);
		} catch (err) {
			// Nothing was answered, so nothing carrying these keys is on the
			// wire. Drop the half-built open's registration before releasing the
			// index: a temporary channel still holding it would let the next
			// open derive the same keys a second time.
			if (!answered) {
				if (registered) this.removeCurrentTempChannel(peerPubkey, registered);
				this._releaseUnusedChannelIndex(chKeys.channelIndex);
			}
			throw err;
		}
	}

	private handleAcceptChannel2Msg(peerPubkey: string, payload: Buffer): void {
		let msg: ReturnType<typeof decodeAcceptChannel2Message>;
		try {
			msg = decodeAcceptChannel2Message(payload);
		} catch (err) {
			this.failChannelForUndecodablePayload(
				peerPubkey,
				payload,
				'accept_channel2',
				err
			);
			return;
		}
		const tempId = msg.channelId.toString('hex');
		const channel = this.tempChannels.get(tempId);
		if (!channel) {
			this.emit('error', null, 'Unknown channel_id in accept_channel2');
			return;
		}
		if (this.channelPeers.get(tempId) !== peerPubkey) {
			this.emit(
				'error',
				msg.channelId,
				'Ignoring accept_channel2 from a peer that does not own the open'
			);
			return;
		}

		// Liquidity ads (bLIP-0051): if we requested funds and the seller answered
		// with a will_fund, verify the seller signed these exact lease terms before
		// trusting the lease. A bad signature fails the open.
		const session = channel.getDualFundingSession();
		const requestFunds = session?.getRequestFunds();
		let leaseEvent:
			| {
					channelId: Buffer;
					requestedSats: bigint;
					leaseRates: ILeaseRates;
					sellerFundingSatoshis: bigint;
			  }
			| undefined;
		if (
			isFinalNegotiation(channel) &&
			(msg.willFund ||
				(isAssetNegotiation(channel) &&
					!encodeAcceptChannel2Message(msg).equals(payload)) ||
				msg.disableChannelReserve ||
				msg.minimumDepth < 1 ||
				!msg.channelType?.equals(
					session?.getOpenMsg()?.channelType ?? Buffer.alloc(0)
				))
		) {
			this.processActions(
				peerPubkey,
				channel,
				this.refusalActions(
					msg.channelId,
					'Invalid accept_channel2 for the final opening'
				)
			);
			return;
		}
		const over =
			isFinalNegotiation(channel) &&
			this.finalCapacityLimit(
				(session?.getOpenMsg()?.fundingSatoshis ?? 0n) + msg.fundingSatoshis
			);
		if (over) {
			this.processActions(
				peerPubkey,
				channel,
				this.refusalActions(msg.channelId, over)
			);
			return;
		}
		if (msg.willFund && requestFunds) {
			const ok = verifyWillFund(
				msg.willFund.signature,
				msg.willFund.leaseRates,
				Buffer.from(peerPubkey, 'hex'),
				msg.fundingPubkey,
				requestFunds.blockheight
			);
			if (!ok) {
				const reason = 'Invalid will_fund signature';
				this.processActions(
					peerPubkey,
					channel,
					this.refusalActions(msg.channelId, reason)
				);
				return;
			}
			leaseEvent = {
				channelId: msg.channelId,
				requestedSats: requestFunds.requestedSats,
				leaseRates: msg.willFund.leaseRates,
				sellerFundingSatoshis: msg.fundingSatoshis
			};
		}

		const actions = channel.handleAcceptChannel2(msg);
		const hasError = actions.some((a) => a.type === ChannelActionType.ERROR);
		if (actions.length > 0) {
			this.processActions(peerPubkey, channel, actions);
		}

		// Start the driver before the informational event. A throwing observer
		// must not prevent the wallet selection the peer is waiting on.
		if (!hasError) {
			const isCurrentOpen = (): boolean =>
				this.tempChannels.get(tempId) === channel &&
				this.channelPeers.get(tempId) === peerPubkey;
			if (isAssetNegotiation(channel))
				this.assetOpening!.register(channel, peerPubkey);
			else this.autoFundDualFundedOpen(channel, peerPubkey);
			if (!isCurrentOpen()) return;
			if (leaseEvent) {
				this.emitContained('channel:lease', leaseEvent);
				if (!isCurrentOpen()) return;
			}
			if (isCurrentOpen()) {
				this.emitContained('channel:accepted', channel, peerPubkey);
			}
		}
	}

	/**
	 * Fund the INITIATOR's side of a v2 open from the wallet, mirroring the
	 * lease-seller path in handleOpenChannel2: source wallet inputs + change
	 * via the funding provider, register them as the channel's contribution,
	 * and kick off the interactive tx (BOLT 2: the initiator sends the first
	 * tx_add_input, so without this the open stalls right after
	 * accept_channel2). Without a funding provider the legacy behavior holds:
	 * the embedder drives the contribution itself via addTxInput.
	 *
	 * The on-chain contribution is our funding share plus the lease fee when
	 * we are leasing inbound liquidity, which is paid through the funding
	 * transaction (see handleAcceptChannel2), not from channel balance.
	 */
	private autoFundDualFundedOpen(channel: Channel, peerPubkey: string): void {
		const fp = this.fundingProvider;
		const session = channel.getDualFundingSession();
		const local = session?.getLocalParams();
		if (!session || !session.isInitiator() || !local) return;
		// A contribution the embedder already registered (possibly carrying an
		// EXTERNAL input, issue #572) wins outright: selecting on top of it
		// would overwrite it. It still must DRIVE on accept_channel2 (the
		// initiator sends the first tx_add_input), and this arm sits before
		// the provider checks so a provider-less manager drives it too.
		if (channel.hasDualFundingContribution()) {
			const driveActions = channel.beginDualFundingContribution();
			this.processActions(peerPubkey, channel, driveActions);
			return;
		}
		const tempId = channel.getTemporaryChannelId().toString('hex');
		const isCurrentOpen = (): boolean =>
			this.tempChannels.get(tempId) === channel &&
			this.channelPeers.get(tempId) === peerPubkey;
		// A max open contributes EVERY spendable UTXO (change nets out to zero
		// against the committed amount); a fixed open covers amount + fee.
		// Without the matching provider method the legacy behavior holds: the
		// embedder drives the contribution itself via addTxInput.
		const fundMax = local.fundMax === true;
		if (
			fundMax
				? !fp?.selectMaxDualFundingInputs
				: !canSelectDualFundingInputs(fp)
		) {
			// Directed funding (fundingUtxos) cannot fall back to the legacy
			// caller-driven flow: the caller named specific coins, so a
			// provider that cannot select is a funding failure the peer must
			// hear about, never a silent stall (issue #572 review).
			if (local.fundingUtxos) {
				this.emitContained(
					'error',
					channel.getChannelId() ?? channel.getTemporaryChannelId(),
					'v2 open not funded: fundingUtxos requires a funding provider that can select wallet inputs',
					ChannelErrorCode.OPEN_NOT_FUNDED
				);
				if (!isCurrentOpen()) return;
				const abortActions = channel.abortDualFunding(
					'opener funding unavailable: fundingUtxos requires a wallet-selection funding provider'
				);
				this.processActions(peerPubkey, channel, abortActions);
			}
			return;
		}

		const state = channel.getFullState();
		const contributionSats = local.fundingSatoshis + (state.leaseFeeSats ?? 0n);
		const feeratePerKw = local.fundingFeeratePerkw;
		let selection: Promise<IDualFundingSelection>;
		try {
			selection = fundMax
				? fp!.selectMaxDualFundingInputs!()
				: selectDualFundingContribution(
						fp!,
						contributionSats,
						feeratePerKw,
						true,
						false,
						local.fundingUtxos
				  );
		} catch (err) {
			selection = Promise.reject(err);
		}

		void selection
			.then(
				({ inputs, changeScript }) => {
					// A stale completion's just-pledged inputs were never registered
					// anywhere, so their pledges release at once (issue #311).
					if (!isCurrentOpen()) {
						this.releaseStaleSelectionPledges(inputs);
						return;
					}
					// The embedder registered a contribution while the wallet
					// selection was in flight (a synchronous transport runs
					// accept_channel2 inside createDualFundedChannel, so this
					// race is real). The registered one wins; of the selected
					// coins, only those the winning contribution does NOT
					// spend release their pledges. The overlap set can be
					// non-empty (the wallet legitimately re-offers a coin whose
					// pledge TTL lapsed), and releasing a coin the live funding
					// tx depends on lets the next wallet spend orphan the
					// channel (issue #572 review).
					if (channel.hasDualFundingContribution()) {
						// Best-effort cleanup, never a gate on driving: the
						// overlap helper isolates prevTx parsing PER INPUT
						// (issue #581), so a malformed coin in a third-party
						// provider's result neither throws past the drive nor
						// discards the cleanup of the parseable coins beside
						// it. What the parse cannot name, the TTL releases.
						this.releaseStaleSelectionPledges(
							channel.unregisteredV2TopUpInputs(inputs)
						);
						const driveActions = channel.beginDualFundingContribution();
						this.processActions(peerPubkey, channel, driveActions);
						return;
					}
					// Directed selection (fundingUtxos) is a promise to the
					// caller, not a hint: a provider that ignored the trailing
					// opts (a third-party implementation predating them) must
					// not fund the open with arbitrary coins. Verify before
					// registering; a violation is a funding failure and the
					// unusable selection's pledges release (issue #572 review).
					if (local.fundingUtxos) {
						const directedError = verifyDirectedSelection(
							inputs,
							local.fundingUtxos
						);
						if (directedError) {
							this.releaseStaleSelectionPledges(inputs);
							this.emitContained(
								'error',
								channel.getChannelId() ?? channel.getTemporaryChannelId(),
								`v2 open not funded: ${directedError}`,
								ChannelErrorCode.OPEN_NOT_FUNDED
							);
							if (!isCurrentOpen()) return;
							const abortActions = channel.abortDualFunding(
								`opener funding unavailable: ${directedError}`
							);
							this.processActions(peerPubkey, channel, abortActions);
							return;
						}
					}
					channel.setDualFundingContribution(
						inputs,
						changeScript,
						contributionSats,
						feeratePerKw
					);
					const driveActions = channel.beginDualFundingContribution();
					this.processActions(peerPubkey, channel, driveActions);
				},
				(err) => {
					if (!isCurrentOpen()) return;
					// The embedder registered a contribution while the wallet
					// selection was in flight: the selection's failure is moot,
					// the registered contribution funds the open. Drive it
					// instead of aborting a perfectly viable open (issue #572
					// review).
					if (channel.hasDualFundingContribution()) {
						const driveActions = channel.beginDualFundingContribution();
						this.processActions(peerPubkey, channel, driveActions);
						return;
					}
					const reason = (err as Error)?.message ?? err;
					// The opener cannot downgrade to a zero contribution. Report the
					// wallet failure, then abort so the peer does not wait indefinitely.
					this.emitContained(
						'error',
						channel.getChannelId() ?? channel.getTemporaryChannelId(),
						`v2 open not funded: ${reason}`,
						ChannelErrorCode.OPEN_NOT_FUNDED
					);
					// The diagnostic observer can synchronously remove or replace the
					// open, so check ownership again before changing channel state.
					if (!isCurrentOpen()) return;
					const abortActions = channel.abortDualFunding(
						`opener funding unavailable: ${reason}`
					);
					this.processActions(peerPubkey, channel, abortActions);
				}
			)
			.catch((err) => {
				// Dispatch failures are not wallet-selection failures and must not
				// abort a contribution whose wire actions may already be delivered.
				this.emitContained(
					'error',
					channel.getChannelId() ?? channel.getTemporaryChannelId(),
					`v2 open dispatch failed: ${(err as Error)?.message ?? err}`
				);
			});
	}

	private handleTxAddInput(peerPubkey: string, payload: Buffer): void {
		let msg: ReturnType<typeof decodeTxAddInputMessage>;
		try {
			msg = decodeTxAddInputMessage(payload);
		} catch (err) {
			this.failChannelForUndecodablePayload(
				peerPubkey,
				payload,
				'tx_add_input',
				err
			);
			return;
		}
		const channel =
			this.findChannelByChannelId(msg.channelId) ||
			this.findChannelByChannelIdInTemp(msg.channelId) ||
			this.findTempChannel(msg.channelId);
		if (!channel) return;

		const actions = channel.handleTxAddInput(msg, this._peerPrevTxBytesFree());
		// Kick off the chain check before dispatching replies: a synchronous
		// transport can drive the whole negotiation inside processActions, and
		// the session gate below must see the state right after the add.
		this.verifyPeerFundingInput(peerPubkey, channel, msg);
		this.processActions(peerPubkey, channel, actions);
	}

	/**
	 * What the node-wide peer prev_tx budget has left (issue #1457). Summed
	 * from the live builders on every call rather than tracked, so an aborted
	 * negotiation, a replaced RBF builder or a removed channel gives its bytes
	 * back without release bookkeeping on each of those teardown paths.
	 */
	private _peerPrevTxBytesFree(): number {
		let retained = 0;
		for (const channel of this.channels.values()) {
			retained += channel.getRetainedPeerPrevTxBytes();
		}
		for (const channel of this.tempChannels.values()) {
			retained += channel.getRetainedPeerPrevTxBytes();
		}
		return (
			(this.config.maxRetainedPeerPrevTxBytes ??
				DEFAULT_MAX_RETAINED_PEER_PREVTX_BYTES) - retained
		);
	}

	/**
	 * Kick off the optional chain verification of a v2 peer's tx_add_input
	 * prevout (issue #311). Fire and forget: the negotiation proceeds while
	 * the backend answers, and only a conclusive 'spent-or-missing' verdict
	 * acts (applyPeerInputVerdict). Scoped to v2 open negotiations; splice
	 * inputs (shared or wallet) never satisfy the session gate.
	 */
	private verifyPeerFundingInput(
		peerPubkey: string,
		channel: Channel,
		msg: ITxAddInputMessage
	): void {
		const verify = this.config.verifyRemoteFundingInput;
		if (!verify) return;
		// Splice shared input: its outpoint is the channel's own funding
		// output, validated against the channel state instead of the chain.
		if (msg.sharedInputTxid) return;
		const session = channel.getDualFundingSession();
		if (!session || session.getState() !== DualFundingState.TX_NEGOTIATION) {
			return;
		}
		// Only an input the builder kept is worth a query: a rejected one (bad
		// prev_tx, over budget, duplicate serial) is already failing the
		// negotiation (issue #1500).
		const kept = session
			.getTxBuilder()
			?.getSession()
			.inputs.get(msg.serialId.toString());
		if (!kept || kept.prevTx !== msg.prevTx) return;
		let prevTx: bitcoin.Transaction;
		try {
			prevTx = bitcoin.Transaction.fromBuffer(msg.prevTx);
		} catch {
			return;
		}
		const vout = msg.prevTxVout;
		if (!prevTx.outs[vout]) return;
		const txid = Buffer.alloc(32);
		prevTx.getHash().copy(txid);
		const key = `${txid.toString('hex')}:${vout}`;
		let seen = this._verifiedPeerInputs.get(channel);
		if (!seen) {
			seen = new Set();
			this._verifiedPeerInputs.set(channel, seen);
		}
		if (seen.has(key)) return;
		seen.add(key);
		// The query can outlive the negotiation. Unpooled copies avoid retaining
		// prev_tx views or shared slabs. No closure here may capture msg, channel
		// or session: V8 shares one context among a function's closures (issue #1500).
		const channelId = Buffer.alloc(msg.channelId.length);
		msg.channelId.copy(channelId);
		const channelCheckId = this._peerInputCheckId(channel);
		const sessionCheckId = this._peerInputCheckId(session);
		const scriptPubKey = Buffer.alloc(prevTx.outs[vout].script.length);
		prevTx.outs[vout].script.copy(scriptPubKey);
		void verify({ txid, vout, scriptPubKey })
			.then((verdict) =>
				this.applyPeerInputVerdict(
					verdict,
					peerPubkey,
					channelId,
					channelCheckId,
					sessionCheckId,
					txid,
					vout
				)
			)
			.catch(() => {
				// Verification failure is 'unknown': fail open.
			});
	}

	private _peerInputCheckId(target: Channel | DualFundingSession): number {
		let id = this._peerInputCheckIds.get(target);
		if (id === undefined) {
			id = ++this._nextPeerInputCheckId;
			this._peerInputCheckIds.set(target, id);
		}
		return id;
	}

	/**
	 * Act on a chain verdict for a peer funding input (issue #311). Only a
	 * conclusive 'spent-or-missing' aborts, and only when the channel, the
	 * session and the contributed outpoint all still stand exactly as they
	 * did when the query left. Anything already past the point where an
	 * abort is allowed (tx_signatures released, funding tx staged) is left
	 * to the funding-missing watchdog and the pledge TTL.
	 */
	private applyPeerInputVerdict(
		verdict: 'unspent' | 'spent-or-missing' | 'unknown',
		peerPubkey: string,
		channelId: Buffer,
		channelCheckId: number,
		sessionCheckId: number,
		txid: Buffer,
		vout: number
	): void {
		if (verdict !== 'spent-or-missing') return;
		// Instance identity: the id must still resolve to this very object,
		// registered to this very peer. A disconnect plus a same-id retry
		// replaces the instance; a late verdict must not touch its successor.
		const channel =
			this.findChannelByChannelId(channelId) ||
			this.findChannelByChannelIdInTemp(channelId) ||
			this.findTempChannel(channelId);
		if (!channel || this._peerInputCheckIds.get(channel) !== channelCheckId) {
			return;
		}
		const idHex = channelId.toString('hex');
		const registeredPeer = this.channelPeers.get(idHex);
		if (registeredPeer !== undefined && registeredPeer !== peerPubkey) return;
		// A verdict landing after a disconnect must not act: markForReestablish
		// keeps the session of a recorded open (it resumes over reestablish),
		// so the guards below would pass, and the abort would re-arm the
		// _v2AbortPending latch the disconnect just cleared while its tx_abort
		// is lost with the connection, wedging the resumed exchange.
		if (channel.getState() === ChannelState.AWAITING_REESTABLISH) return;
		// Session identity: a peer abort or completed open nulls or replaces
		// the session.
		const session = channel.getDualFundingSession();
		if (!session || this._peerInputCheckIds.get(session) !== sessionCheckId) {
			return;
		}
		// The outpoint must still be contributed. RBF resets the builder
		// inside the SAME session object, so builder membership, not session
		// identity, is the staleness guard for a renegotiated attempt.
		const stillContributed = session
			.getTxBuilder()
			?.getInputs()
			.some(
				(i) =>
					!i.isShared && i.prevTxid.equals(txid) && i.prevOutputIndex === vout
			);
		if (!stillContributed) return;
		const displayOutpoint = `${Buffer.from(txid)
			.reverse()
			.toString('hex')}:${vout}`;
		const reason = `peer tx_add_input ${displayOutpoint} not found unspent on chain (issue #311)`;
		// Too late to abort (BOLT 2: no tx_abort after tx_signatures; a staged
		// fully signed tx owes the network a broadcast). Report and leave the
		// outcome to the watchdog; dispatching the refusal ERROR instead would
		// wrongly tear down the temp channel. A post-signatures RBF
		// renegotiation is the exception: the verdict concerns the
		// REPLACEMENT negotiation (nothing signed yet), which abortDualFunding
		// unwinds attempt-scoped back to the retained attempt.
		const st = channel.getFullState();
		const renegotiating =
			!!st.v2InFlight &&
			!!st.dualFundingSession &&
			typeof st.v2InFlight.rbfAttempt === 'number' &&
			st.v2InFlight.rbfAttempt !== st.dualFundingSession.getRbfCount();
		if (
			!renegotiating &&
			(st.v2InFlight?.sentTxSignatures || st.pendingFundingTxHex)
		) {
			this.emitContained(
				'error',
				channel.getChannelId() ?? channel.getTemporaryChannelId(),
				`${reason}, detected after signature release`
			);
			return;
		}
		const actions = channel.abortDualFunding(reason);
		// A refusal (e.g. an RBF request awaiting its answer) comes back as a
		// bare local ERROR with no wire message: swallow it, fail open.
		if (!actions.some((a) => a.type === ChannelActionType.SEND_MESSAGE)) {
			return;
		}
		this.emitContained(
			'error',
			channel.getChannelId() ?? channel.getTemporaryChannelId(),
			reason
		);
		this.processActions(peerPubkey, channel, actions);
	}

	private handleTxAddOutput(peerPubkey: string, payload: Buffer): void {
		let msg: ReturnType<typeof decodeTxAddOutputMessage>;
		try {
			msg = decodeTxAddOutputMessage(payload);
		} catch (err) {
			this.failChannelForUndecodablePayload(
				peerPubkey,
				payload,
				'tx_add_output',
				err
			);
			return;
		}
		const channel =
			this.findChannelByChannelId(msg.channelId) ||
			this.findChannelByChannelIdInTemp(msg.channelId) ||
			this.findTempChannel(msg.channelId);
		if (!channel) return;

		const actions = channel.handleTxAddOutput(msg);
		this.processActions(peerPubkey, channel, actions);
	}

	private handleTxRemoveInput(peerPubkey: string, payload: Buffer): void {
		let msg: ReturnType<typeof decodeTxRemoveInputMessage>;
		try {
			msg = decodeTxRemoveInputMessage(payload);
		} catch (err) {
			this.failChannelForUndecodablePayload(
				peerPubkey,
				payload,
				'tx_remove_input',
				err
			);
			return;
		}
		const channel =
			this.findChannelByChannelId(msg.channelId) ||
			this.findChannelByChannelIdInTemp(msg.channelId) ||
			this.findTempChannel(msg.channelId);
		if (!channel) return;

		const actions = channel.handleTxRemoveInput(msg);
		this.processActions(peerPubkey, channel, actions);
	}

	private handleTxRemoveOutput(peerPubkey: string, payload: Buffer): void {
		let msg: ReturnType<typeof decodeTxRemoveOutputMessage>;
		try {
			msg = decodeTxRemoveOutputMessage(payload);
		} catch (err) {
			this.failChannelForUndecodablePayload(
				peerPubkey,
				payload,
				'tx_remove_output',
				err
			);
			return;
		}
		const channel =
			this.findChannelByChannelId(msg.channelId) ||
			this.findChannelByChannelIdInTemp(msg.channelId) ||
			this.findTempChannel(msg.channelId);
		if (!channel) return;

		const actions = channel.handleTxRemoveOutput(msg);
		this.processActions(peerPubkey, channel, actions);
	}

	private handleTxCompleteMsg(peerPubkey: string, payload: Buffer): void {
		let msg: ReturnType<typeof decodeTxCompleteMessage>;
		try {
			msg = decodeTxCompleteMessage(payload);
		} catch (err) {
			this.failChannelForUndecodablePayload(
				peerPubkey,
				payload,
				'tx_complete',
				err
			);
			return;
		}
		const channel =
			this.findChannelByChannelId(msg.channelId) ||
			this.findChannelByChannelIdInTemp(msg.channelId) ||
			this.findTempChannel(msg.channelId);
		if (!channel) return;

		if (isFinalNegotiation(channel)) {
			const id = channel.getChannelId();
			if (!id?.equals(msg.channelId))
				throw new Error('Unexpected final opening channel id');
			recordPeerTxComplete({}, id.toString('hex'), payload);
			const snapshot = snapshotFinalOpening(channel, true);
			if (snapshot)
				this.finalPeerComplete.set(channel, {
					tx: snapshot.candidate.fundingTxHex,
					localSent:
						channel.getDualFundingSession()?.getTxBuilder()?.getState() ===
						InteractiveTxState.SENT_COMPLETE,
					payload: Buffer.from(payload)
				});
			else this.finalPeerComplete.delete(channel);
		}
		const actions = channel.handleTxComplete();
		// tx_complete may trigger our v2 commitment_signed, which sets the
		// derived channelId — promote before processActions so PERSIST_STATE
		// resolves the channel by its permanent id.
		this._promoteV2ChannelIfReady(peerPubkey, channel);
		this.processActions(peerPubkey, channel, actions);
	}

	private finalComplete(peer: string, channel: Channel, id: Buffer): void {
		const runtime = this.config.finalOpening;
		if (
			!this.finalTransport ||
			!runtime ||
			!isFinalNegotiation(channel) ||
			!channel.getChannelId()?.equals(id)
		)
			throw new Error('Missing final opening authority');
		const session = channel.getDualFundingSession()!;
		const agreed =
			session.getTxBuilder()?.getState() === InteractiveTxState.COMPLETE;
		const snapshot = snapshotFinalOpening(channel, !agreed);
		if (!snapshot) {
			if (agreed) throw new Error('Missing agreed final funding output');
			this.sendMessage(
				peer,
				MessageType.TX_COMPLETE,
				disposableFinalTxComplete(channel)
			);
			return;
		}
		const { candidate, terms } = snapshot;
		const index = channel.channelKeyIndex;
		if (index === undefined || index === null)
			throw new Error('Missing opening key index');
		if (!agreed) {
			const key = finalChannelKeys(
				finalNetworkOf(runtime.storage),
				runtime.root,
				index
			).fundingPrivkey;
			this.sendMessage(
				peer,
				MessageType.TX_COMPLETE,
				runtime.storage.previewFinalOpeningTxComplete(candidate, key, index)
			);
			return;
		}
		const remote = candidate.isInitiator
			? session.getAcceptMsg()!
			: session.getOpenMsg()!;
		const state = channel.getFullState();
		const capacity = BigInt(
			candidate.localContributionSats + candidate.remoteContributionSats
		);
		const dust = [
			BigInt(terms.localDustLimitSatoshis),
			BigInt(terms.remoteDustLimitSatoshis)
		] as const;
		const localReserve = state.remoteReserveWaived
			? 0n
			: v2ReserveWeEnforce(capacity, ...dust);
		const remoteReserve = state.localReserveWaived
			? 0n
			: v2ReserveWeKeep(capacity, ...dust);
		runtime.storage.rememberFinalOpeningSession(
			candidate,
			peer,
			terms,
			index,
			remote.secondPerCommitmentPoint.toString('hex'),
			runtime.storage.canUpdateFinalCommitments
				? {
						local: finalHtlcLimits(
							channel.getFullState().localConfig,
							localReserve
						),
						remote: finalHtlcLimits(
							channel.getFullState().remoteConfig,
							remoteReserve
						)
				  }
				: undefined
		);
		this.finalTransport.opened(peer, candidate.channelId);
		this.removeCurrentTempChannel(peer, channel);
		this.watchFinalOpening(candidate);
		const complete = this.finalPeerComplete.get(channel);
		if (complete?.tx === candidate.fundingTxHex && complete.localSent) {
			// This peer already received our final turn. Persist its exact nonce
			// pair without sending another tx_complete after construction.
			const key = finalChannelKeys(
				finalNetworkOf(runtime.storage),
				runtime.root,
				index
			).fundingPrivkey;
			runtime.storage.finalOpeningTxComplete(candidate.channelId, key);
		}
		this.finalPeerComplete.delete(channel);
		this.finalTransport.queue(
			peer,
			candidate.channelId,
			complete?.tx === candidate.fundingTxHex
				? { type: MessageType.TX_COMPLETE, payload: complete.payload }
				: undefined
		);
	}

	private handleTxSignaturesMsg(peerPubkey: string, payload: Buffer): void {
		let msg: ReturnType<typeof decodeTxSignaturesMessage>;
		try {
			msg = decodeTxSignaturesMessage(payload);
		} catch (err) {
			this.failChannelForUndecodablePayload(
				peerPubkey,
				payload,
				'tx_signatures',
				err
			);
			return;
		}
		const channel =
			this.findChannelByChannelId(msg.channelId) ||
			this.findChannelByChannelIdInTemp(msg.channelId) ||
			this.findTempChannel(msg.channelId);
		if (!channel) return;

		const actions = channel.handleTxSignatures(msg);
		this._promoteV2ChannelIfReady(peerPubkey, channel);
		this.processActions(peerPubkey, channel, actions);
	}

	/**
	 * Promote a v2 (dual-funded) channel from tempChannels to the permanent map.
	 * The boundary is the point of no return: the batch that creates the
	 * durable v2InFlight record (our initial commitment_signed) also first
	 * persists the row under the permanent id, and from then on the channel
	 * must be resolvable by findChannelByChannelId / getChannelsByPeer so a
	 * disconnect reestablishes instead of aborting (BOLT 2: the signature
	 * exchange resumes over next_funding). Before the record exists the
	 * channel stays in tempChannels, where handlePeerDisconnected's sweep
	 * correctly aborts it. Routing works either way: commitment_signed is
	 * found via findChannelByChannelIdInTemp (derived id) and tx_signatures
	 * via findTempChannel (temporary id). Idempotent.
	 */
	private _promoteV2ChannelIfReady(peerPubkey: string, channel: Channel): void {
		const cid = channel.getChannelId();
		if (!cid) return;
		// A zero-conf v2 open fast-tracks channel_ready inside the same action
		// batch that completes the funding, so by promotion time the channel may
		// already be past AWAITING_FUNDING_CONFIRMED.
		const st = channel.getState();
		if (
			st !== ChannelState.AWAITING_FUNDING_CONFIRMED &&
			st !== ChannelState.AWAITING_CHANNEL_READY &&
			st !== ChannelState.NORMAL &&
			!(
				st === ChannelState.AWAITING_TX_SIGNATURES &&
				channel.getFullState().v2InFlight != null
			)
		) {
			return;
		}
		this.promoteChannelLifecycle(peerPubkey, channel);
	}

	private handleTxInitRbfMsg(peerPubkey: string, payload: Buffer): void {
		let msg: ReturnType<typeof decodeTxInitRbfMessage>;
		try {
			msg = decodeTxInitRbfMessage(payload);
		} catch (err) {
			this.failChannelForUndecodablePayload(
				peerPubkey,
				payload,
				'tx_init_rbf',
				err
			);
			return;
		}
		const channel =
			this.findChannelByChannelId(msg.channelId) ||
			this.findChannelByChannelIdInTemp(msg.channelId) ||
			this.findTempChannel(msg.channelId);
		if (!channel) return;

		const actions = channel.handleTxInitRbf(msg);
		this.processActions(peerPubkey, channel, actions);
	}

	private handleTxAckRbfMsg(peerPubkey: string, payload: Buffer): void {
		let msg: ReturnType<typeof decodeTxAckRbfMessage>;
		try {
			msg = decodeTxAckRbfMessage(payload);
		} catch (err) {
			this.failChannelForUndecodablePayload(
				peerPubkey,
				payload,
				'tx_ack_rbf',
				err
			);
			return;
		}
		const channel =
			this.findChannelByChannelId(msg.channelId) ||
			this.findChannelByChannelIdInTemp(msg.channelId) ||
			this.findTempChannel(msg.channelId);
		if (!channel) return;

		const actions = channel.handleTxAckRbf(msg);
		this.processActions(peerPubkey, channel, actions);
	}

	private handleTxAbortMsg(peerPubkey: string, payload: Buffer): void {
		let msg: ReturnType<typeof decodeTxAbortMessage>;
		try {
			msg = decodeTxAbortMessage(payload);
		} catch (err) {
			this.failChannelForUndecodablePayload(
				peerPubkey,
				payload,
				'tx_abort',
				err
			);
			return;
		}
		const channel =
			this.findChannelByChannelId(msg.channelId) ||
			this.findChannelByChannelIdInTemp(msg.channelId) ||
			this.findTempChannel(msg.channelId);
		if (!channel) return;
		// The peer's reason is often the only account of why an open or
		// splice ended, so it is surfaced the way a warning is. Contained: an
		// observer that throws must not stop the abort being handled.
		if (msg.data.length > 0) {
			this.emitContained(
				'error',
				msg.channelId,
				`Remote tx_abort: ${getErrorText(msg)}`
			);
		}

		const actions = channel.handleTxAbort();
		const progress = newDispatchProgress();
		let dispatchCompleted = false;
		try {
			this.processActions(peerPubkey, channel, actions, progress);
			dispatchCompleted = true;
		} finally {
			// Forget a dead open only after its full teardown batch completed, or
			// after the tx_abort transport call was attempted. A persist or
			// transition failure before that point must retain the recoverable row.
			const allActionsCompleted =
				actions.length > 0 && progress.completedIndex >= actions.length - 1;
			const cancellationAttempted = progress.attemptedMessageTypes.has(
				MessageType.TX_ABORT
			);
			if (
				channel.isAbandonedV2Open() &&
				((!progress.sendsWithheld &&
					(dispatchCompleted || allActionsCompleted)) ||
					cancellationAttempted) &&
				this.removeCurrentChannelLifecycle(peerPubkey, channel)
			) {
				this.emitContained(
					'channel:abandoned',
					channel.getChannelId() ?? channel.getTemporaryChannelId(),
					'v2 open aborted'
				);
				this.releaseAbandonedV2Pledges(channel);
			}
		}
		// splice:aborted now rides the channel's SPLICE_ABORTED action through
		// processActions (issue #581): the peer-initiated unwind appends it
		// inside abortSplice, and the echo of OUR local abort appends nothing
		// (the local initiateSpliceAbort already signaled), so the event
		// fires exactly once per attempt in every ordering.
	}

	private handleAnnouncementSignaturesMsg(
		peerPubkey: string,
		payload: Buffer
	): void {
		let msg: ReturnType<typeof decodeAnnouncementSignaturesMessage>;
		try {
			msg = decodeAnnouncementSignaturesMessage(payload);
		} catch (err) {
			this.failChannelForUndecodablePayload(
				peerPubkey,
				payload,
				'announcement_signatures',
				err
			);
			return;
		}
		const channel = this.findChannelByChannelId(msg.channelId);
		const channelIdHex = msg.channelId.toString('hex');
		// Only the channel's own peer may sign for it: we answer with our
		// signatures, and a stranger's would mark the exchange as received.
		if (!channel || this.channelPeers.get(channelIdHex) !== peerPubkey) {
			this.emit('error', null, 'Unknown channel_id in announcement_signatures');
			return;
		}
		const st = channel.getState();
		if (
			st === ChannelState.AWAITING_FUNDING_CONFIRMED ||
			st === ChannelState.AWAITING_CHANNEL_READY
		) {
			// The peer counted its confirmations first. The latest one wins.
			this._earlyAnnouncementSigs.set(channelIdHex, { peerPubkey, payload });
			return;
		}

		const state = channel.getFullState();
		const localNodeId = this.config.nodePrivateKey
			? getPublicKey(this.config.nodePrivateKey)
			: this.config.localBasepoints.fundingPubkey;
		const remoteNodeId = Buffer.from(peerPubkey, 'hex');

		const actions = channel.handleAnnouncementSignatures(
			msg,
			localNodeId,
			remoteNodeId,
			state.localAnnouncementNodeSig ?? undefined,
			state.localAnnouncementBitcoinSig ?? undefined
		);
		this.processActions(peerPubkey, channel, actions);

		// If we received remote sigs but haven't sent ours yet (ChainWatcher
		// didn't fire announcement:depth), signal that signing is needed so
		// LightningNode can trigger it with the funding private key.
		const updated = channel.getFullState();
		if (updated.shortChannelId) {
			this.emit('channel:scid-assigned', msg.channelId, updated.shortChannelId);
		}
		if (
			updated.announcementSigsReceived &&
			!updated.announcementSigsSent &&
			updated.shortChannelId
		) {
			this.emit(
				'announcement:needs-signing',
				msg.channelId,
				updated.shortChannelId
			);
		}
	}

	/**
	 * Trigger announcement depth reached on a channel (called by LightningNode
	 * when the funding transaction reaches 6 confirmations).
	 */
	triggerAnnouncementDepth(
		channelId: Buffer,
		blockHeight: number,
		txIndex: number,
		localNodeId: Buffer,
		signAnnouncement: (data: Buffer) => { nodeSig: Buffer; bitcoinSig: Buffer }
	): void {
		const channel = this.findChannelByChannelId(channelId);
		if (!channel) return;

		const peerPubkey = this.channelPeers.get(channelId.toString('hex'));
		if (!peerPubkey) return;
		const remoteNodeId = Buffer.from(peerPubkey, 'hex');

		const actions = channel.handleAnnouncementDepthReached(
			blockHeight,
			txIndex,
			localNodeId,
			remoteNodeId,
			signAnnouncement
		);

		// Store local sigs on the state for later use when remote sigs arrive
		const state = channel.getFullState();
		if (state.announcementSigsSent) {
			// Sigs are now stored on the state by handleAnnouncementDepthReached
		}

		this.processActions(peerPubkey, channel, actions);

		// handleAnnouncementDepthReached is where the real SCID is first computed,
		// for private channels too (it assigns before returning early on those).
		// LightningNode needs it to accept forwards addressed by the SCID we publish.
		const scid = channel.getFullState().shortChannelId;
		if (scid) {
			this.emit('channel:scid-assigned', channelId, scid);
		}
	}

	/**
	 * Emit announcement:ready again for a channel both sides already signed,
	 * rebuilt from the stored signatures, so the peer need not be online.
	 */
	reannounceChannel(channelId: Buffer): void {
		const channel = this.findChannelByChannelId(channelId);
		const peerPubkey = this.channelPeers.get(channelId.toString('hex'));
		if (!channel || !peerPubkey) return;
		const localNodeId = this.config.nodePrivateKey
			? getPublicKey(this.config.nodePrivateKey)
			: this.config.localBasepoints.fundingPubkey;
		const ready = channel.rebuildAnnouncement(
			localNodeId,
			Buffer.from(peerPubkey, 'hex')
		);
		if (ready?.type !== ChannelActionType.ANNOUNCEMENT_READY) return;
		this._emitAnnouncementReady(channel, ready);
	}

	/**
	 * Send our stored announcement_signatures again (BOLT 7: on reconnection,
	 * to a peer we have not received them from). Returns whether a message
	 * was produced.
	 */
	resendAnnouncementSignatures(channelId: Buffer): boolean {
		const channel = this.findChannelByChannelId(channelId);
		const peerPubkey = this.channelPeers.get(channelId.toString('hex'));
		if (!channel || !peerPubkey) return false;
		const localNodeId = this.config.nodePrivateKey
			? getPublicKey(this.config.nodePrivateKey)
			: this.config.localBasepoints.fundingPubkey;
		const actions = channel.retransmitAnnouncementSignatures(
			localNodeId,
			Buffer.from(peerPubkey, 'hex')
		);
		if (actions.length === 0) return false;
		this.processActions(peerPubkey, channel, actions);
		return true;
	}

	/**
	 * BOLT 7: no channel_announcement before the funding has 6 confirmations.
	 * Since bolts#1215 a peer may sign earlier than that, so an announcement
	 * both sides signed early is held here until its SCID is deep enough.
	 */
	private _emitAnnouncementReady(
		channel: Channel,
		ready: {
			channelId: Buffer;
			channelAnnouncement: Buffer;
			channelUpdate: Buffer;
		}
	): void {
		const idHex = ready.channelId.toString('hex');
		const scid = channel.getShortChannelId();
		if (!scid || !this._scidAtAnnouncementDepth(scid)) {
			this._announcementsHeldForDepth.add(idHex);
			return;
		}
		this._announcementsHeldForDepth.delete(idHex);
		this.emit(
			'announcement:ready',
			ready.channelId,
			ready.channelAnnouncement,
			ready.channelUpdate
		);
	}

	/** Whether the channel's signed announcement is waiting for depth. */
	isAnnouncementHeld(channelId: Buffer): boolean {
		const idHex = channelId.toString('hex');
		if (this._announcementsHeldForDepth.has(idHex)) return true;
		// A restored channel joins the set only when it is next rebuilt, so
		// its depth is judged here too.
		const scid = this.channels.get(idHex)?.getShortChannelId();
		return !!scid && !this._scidAtAnnouncementDepth(scid);
	}

	private _scidAtAnnouncementDepth(scid: Buffer): boolean {
		const block = (scid[0] << 16) | (scid[1] << 8) | scid[2];
		return (
			this._currentBlockHeight - block + 1 >= ANNOUNCEMENT_MIN_CONFIRMATIONS
		);
	}

	/**
	 * Rebuild each held announcement whose SCID has reached depth. Rebuilt
	 * rather than replayed: a splice since may have replaced the SCID or reset
	 * the signatures, and the channel_update gets a current timestamp.
	 */
	private _releaseAnnouncementsAtDepth(): void {
		for (const idHex of [...this._announcementsHeldForDepth]) {
			const channel = this.channels.get(idHex);
			const scid = channel?.getShortChannelId();
			if (!channel || !scid) {
				this._announcementsHeldForDepth.delete(idHex);
				continue;
			}
			// Kept while unusable: a splice that is later aborted would
			// otherwise lose the only release this announcement gets.
			if (!channel.isHtlcUsable(true) || !this._scidAtAnnouncementDepth(scid))
				continue;
			this._announcementsHeldForDepth.delete(idHex);
			this.reannounceChannel(Buffer.from(idHex, 'hex'));
		}
	}

	/**
	 * Handle an announcement_signatures stashed before channel_ready, now that
	 * the channel is NORMAL. Deferred out of the dispatch that made it ready.
	 */
	private _replayEarlyAnnouncementSignatures(channelId: Buffer): void {
		const idHex = channelId.toString('hex');
		const early = this._earlyAnnouncementSigs.get(idHex);
		if (!early) return;
		this._earlyAnnouncementSigs.delete(idHex);
		setImmediate(() => {
			if (!this.channels.has(idHex)) return;
			this.handleAnnouncementSignaturesMsg(early.peerPubkey, early.payload);
		});
	}

	/**
	 * Void a channel whose funding tx vanished from mempool AND chain before
	 * confirming (evicted or an input double-spent): the channel never existed
	 * on the network, so there is nothing to close and it is simply dropped.
	 * The coins contributed to the funding remain (or return) onchain.
	 * Returns false if the channel is unknown.
	 */
	voidChannel(channelId: Buffer): boolean {
		const idHex = channelId.toString('hex');
		const channel = this.channels.get(idHex);
		if (!channel) return false;
		// A channel that never existed on the network has no peer left to tell
		// anything, so anything held for it goes with it.
		this.purgeBarrierQueue(idHex);
		this.channels.delete(idHex);
		this.channelPeers.delete(idHex);
		this.txSignaturesDropped.delete(idHex);
		this.channelsAwaitingRestoreRepair.delete(idHex);
		// A force close before the funding vanished leaves a monitor behind.
		// The void retires the funding watch that fed it, and startup restores
		// no monitor without its channel, so it goes with the channel.
		this.monitors.delete(idHex);
		this.auxiliarySpendsHeld.delete(idHex);
		return true;
	}

	private handleErrorMsg(peerPubkey: string, payload: Buffer): void {
		const msg = decodeErrorMessage(payload);
		const channelIdHex = msg.channelId.toString('hex');
		const errorText = getErrorText(msg);

		// BOLT 1: an all-zero (or absent) channel_id refers to ALL channels with
		// the sending node, and every one of them must be failed. Only the
		// sender's own channels: an error from one peer must never touch a
		// channel belonging to another.
		const isConnectionWide =
			msg.channelId.length === 0 || msg.channelId.every((b) => b === 0);
		if (isConnectionWide) {
			for (const channel of this.getChannelsByPeer(peerPubkey)) {
				this.failChannelByError(channel, `Remote error: ${errorText}`);
			}
			// Unfunded negotiations with this peer die too; nothing is on chain,
			// so they are simply forgotten. A dead v2 open's funding pledges
			// release with it (issue #311, releaseErroredTempV2Pledges).
			for (const tempId of [...this.tempChannels.keys()]) {
				if (this.channelPeers.get(tempId) !== peerPubkey) continue;
				const tempChannel = this.tempChannels.get(tempId);
				this.tempChannels.delete(tempId);
				this.channelPeers.delete(tempId);
				if (tempChannel) this.releaseErroredTempV2Pledges(tempChannel);
			}
			this.emit('error', msg.channelId, `Remote error: ${errorText}`);
			return;
		}

		// A v2 open begins under its temporary id, then learns a derived channel
		// id while it is still retained in tempChannels. Either id can scope the
		// peer's cancellation, but only the owning peer may remove the lifecycle.
		const exactTemp = this.tempChannels.get(channelIdHex);
		if (exactTemp) {
			if (this.removeCurrentTempChannel(peerPubkey, exactTemp)) {
				this.releaseErroredTempV2Pledges(exactTemp);
			}
		} else {
			const derivedTemp = this.findChannelByChannelIdInTemp(msg.channelId);
			if (derivedTemp) {
				if (this.removeCurrentTempChannel(peerPubkey, derivedTemp)) {
					this.releaseErroredTempV2Pledges(derivedTemp);
				}
			}
		}

		// BOLT 1: an error referencing a specific channel means fail that
		// channel, provided it belongs to the sender: a peer must not be able to
		// fail another peer's channel by quoting its id. While a tx_abort
		// exchange for a forgotten splice is pending, the peer's error is part
		// of that dance (CLN's channeld errors/restarts around it) — failing the
		// channel here would kill it right before it recovers.
		let channel = this.channels.get(channelIdHex);
		let ownerKeyHex = channelIdHex;
		if (!channel) {
			// A refusal of funding_created quotes the TEMPORARY id (the only id
			// that message carries), but with real queued transport it lands
			// after createFunding promoted the opener to its permanent id, so
			// the direct lookup misses and the error was silently dropped: the
			// channel sat in SENT_FUNDING_CREATED forever, renewing its funding
			// pledges every block (issue #412). Resolve the temporary id
			// against the promoted registrations too; ownership is still
			// checked under the key the channel is actually registered by.
			for (const [idHex, candidate] of this.channels) {
				if (candidate.getTemporaryChannelId().equals(msg.channelId)) {
					channel = candidate;
					ownerKeyHex = idHex;
					break;
				}
			}
		}
		const senderOwnsIt = this.channelPeers.get(ownerKeyHex) === peerPubkey;
		const inAbortDance = channel?.isSpliceAbortPending() ?? false;
		if (channel && senderOwnsIt && !inAbortDance) {
			this.failChannelByError(channel, `Remote error: ${errorText}`);
		}

		this.emit('error', msg.channelId, `Remote error: ${errorText}`);
	}

	/**
	 * Fail a channel per BOLT 1 error handling: mark it ERRORED, persist, and
	 * hand the on-chain close to the node via channel:errored. ERRORED alone
	 * would leave resolution to the peer's broadcast, which may never come
	 * (LND's ErrRecoveryError explicitly waits for us to close). The node
	 * drives the actual force-close: it owns the sweep script and fee
	 * estimate, and it skips dataLossDetected channels.
	 */
	private failChannelByError(channel: Channel, reason: string): void {
		if (!channel.markErrored()) return;
		const channelId = channel.getChannelId() ?? channel.getTemporaryChannelId();
		// A channel with no resolvable peer has nothing to write: the peer is
		// half of the channel_state mutation.
		const peerPubkey = this.findPeerForChannel(channel);
		if (peerPubkey) {
			let committed = false;
			try {
				committed = this.persistence.persist({
					channel,
					peerPubkey,
					channelId
				}).committed;
			} catch (err) {
				// Escaping here would skip the close request for good: markErrored
				// has latched, so every later error returns above. Contained, so
				// an error listener cannot skip it either.
				const thrown = err instanceof Error ? err.message : String(err);
				this.emitContained(
					'error',
					channelId,
					`Channel state write threw: ${thrown}`
				);
			}
			// As at a batch end, only once the failure is durable: a splice-in
			// the error killed before our tx_signatures left hands its coins
			// back now rather than at the pledge TTL (issue #2227).
			if (committed) this.releaseDanglingV2Pledges(channel);
		}
		this.emit('channel:errored', channelId, reason);
	}

	private handleWarningMsg(peerPubkey: string, payload: Buffer): void {
		// BOLT 1 warning shares the error wire format (channel_id ++ data). A
		// warning is informational (the peer keeps the connection and channel
		// alive), but the text is often the only clue to a protocol disagreement
		// (CLN reports e.g. "Splice feerate_perkw is too low" this way), so
		// surface it with its sender, and not as an error.
		const msg = decodeErrorMessage(payload);
		const connectionWide = msg.channelId.every((b) => b === 0);
		this.emit(
			'peer:warning',
			peerPubkey,
			connectionWide ? null : msg.channelId,
			getErrorText(msg)
		);
	}

	private findTempChannel(channelId: Buffer): Channel | undefined {
		return this.tempChannels.get(channelId.toString('hex'));
	}

	// ─────────────── Helpers ───────────────

	private findPeerForChannel(channel: Channel): string | undefined {
		// Check permanent map first
		const channelId = channel.getChannelId();
		if (channelId) {
			const idHex = channelId.toString('hex');
			if (this.channels.get(idHex) === channel) {
				const peer = this.channelPeers.get(idHex);
				if (peer) return peer;
			}
		}
		// Check temp map
		const tempId = channel.getTemporaryChannelId().toString('hex');
		if (this.tempChannels.get(tempId) !== channel) return undefined;
		return this.channelPeers.get(tempId);
	}

	private findChannelByChannelId(channelId: Buffer): Channel | undefined {
		return this.channels.get(channelId.toString('hex'));
	}

	private findChannelByChannelIdInTemp(channelId: Buffer): Channel | undefined {
		for (const channel of this.tempChannels.values()) {
			const cid = channel.getChannelId();
			if (cid && cid.equals(channelId)) {
				return channel;
			}
		}
		return undefined;
	}

	/** Whether any channel lifecycle or owner binding already uses this id. */
	private channelIdInUse(idHex: string): boolean {
		return (
			this.channels.has(idHex) ||
			this.tempChannels.has(idHex) ||
			this.findChannelByChannelIdInTemp(Buffer.from(idHex, 'hex')) !==
				undefined ||
			this.channelPeers.has(idHex) ||
			this.channelIdReservations.has(idHex) ||
			!!this.config.finalOpening?.storage.loadFinalOpeningSession(idHex)
		);
	}

	/**
	 * Whether this peer already holds MAX_PENDING_INBOUND_OPENS_PER_PEER
	 * opens it proposed whose funding this node has not seen on chain.
	 * Promoted channels count as well as temporary ones: funding_created
	 * promotes before the txid it names has to exist, and a promoted channel
	 * survives disconnect and restart (issue #1456). A trusted zero-conf open
	 * is exempt, since accepting it already trusted the peer's unconfirmed
	 * funding. So is a CLOSED channel: every way into CLOSED either spent the
	 * funding on chain or ran through NORMAL, even when no confirmation was
	 * recorded (a v2 open that force-closed first, a resolved restore that no
	 * longer watches its funding).
	 */
	private _pendingInboundOpensFull(peerPubkey: string): boolean {
		let pending =
			this.config.finalOpening?.storage
				.loadFinalDaemonOpenings()
				.filter(
					({ candidate, session }) =>
						!candidate.isInitiator &&
						session.peer === peerPubkey &&
						!this.finalFundingSeen(candidate.channelId)
				).length ?? 0;
		for (const [tempId, channel] of this.tempChannels) {
			if (
				this.channelPeers.get(tempId) === peerPubkey &&
				channel.getRole() === ChannelRole.ACCEPTOR
			) {
				pending++;
			}
		}
		for (const [channelId, channel] of this.channels) {
			if (
				this.channelPeers.get(channelId) !== peerPubkey ||
				channel.getRole() !== ChannelRole.ACCEPTOR ||
				channel.getState() === ChannelState.CLOSED ||
				channel.isFundingKnownOnChain()
			) {
				continue;
			}
			const state = channel.getFullState();
			if (state.zeroConfEnabled && state.trustedPeer) continue;
			pending++;
		}
		return pending >= MAX_PENDING_INBOUND_OPENS_PER_PEER;
	}

	/**
	 * Whether the funding of a final channel was in a block. Its depth is of
	 * this run alone, and gone once the funding is spent. This side's
	 * channel_ready and the block of a close are on record.
	 */
	private finalFundingSeen(id: string): boolean {
		return (
			!!this.finalTransport?.hasDepth(id) ||
			!!this.config.finalOpening?.storage.loadFinalLocalChannelReady(id) ||
			!!this.finalClose(id)?.height
		);
	}

	/** Whether this exact lifecycle may claim an id without replacing another. */
	private channelIdAvailableForLifecycle(
		idHex: string,
		peerPubkey: string,
		channel: Channel
	): boolean {
		if (this.config.finalOpening?.storage.loadFinalOpeningSession(idHex))
			return false;
		const permanent = this.channels.get(idHex);
		const temporary = this.tempChannels.get(idHex);
		const derivedTemporary = this.findChannelByChannelIdInTemp(
			Buffer.from(idHex, 'hex')
		);
		const reservation = this.channelIdReservations.get(idHex);
		if (permanent && permanent !== channel) return false;
		if (temporary && temporary !== channel) return false;
		if (derivedTemporary && derivedTemporary !== channel) return false;
		if (reservation && reservation !== channel) return false;
		const owner = this.channelPeers.get(idHex);
		if (owner === undefined) return true;
		if (owner !== peerPubkey) return false;
		return permanent === channel || temporary === channel;
	}

	/** Promote a channel while preserving any reentrant replacement lifecycle. */
	private promoteChannelLifecycle(
		peerPubkey: string,
		channel: Channel
	): boolean {
		const channelId = channel.getChannelId();
		if (!channelId) return false;
		const permanentId = channelId.toString('hex');
		const tempId = channel.getTemporaryChannelId().toString('hex');
		const ownsPermanent =
			this.channels.get(permanentId) === channel &&
			this.channelPeers.get(permanentId) === peerPubkey;
		const ownsTemporary =
			this.tempChannels.get(tempId) === channel &&
			this.channelPeers.get(tempId) === peerPubkey;
		if (!ownsPermanent && !ownsTemporary) return false;
		if (
			!this.channelIdAvailableForLifecycle(permanentId, peerPubkey, channel)
		) {
			return false;
		}

		this.channels.set(permanentId, channel);
		this.channelPeers.set(permanentId, peerPubkey);
		if (
			this.tempChannels.get(tempId) === channel &&
			this.channelPeers.get(tempId) === peerPubkey
		) {
			this.tempChannels.delete(tempId);
			if (tempId !== permanentId) this.channelPeers.delete(tempId);
		}
		return true;
	}

	/**
	 * Apply an ERROR action's cleanup disposition. See IErrorAction.cleanup.
	 *
	 * Returns whether anything was removed, which is what gates the v2 pledge
	 * release and the contained re-emit at the end of processActions.
	 */
	private cleanupForError(
		peerPubkey: string,
		channel: Channel,
		cleanup: IErrorAction['cleanup']
	): boolean {
		if (cleanup === 'none') return false;
		if (cleanup === 'lifecycle') {
			return this.removeCurrentChannelLifecycle(peerPubkey, channel);
		}
		return this.removeCurrentTempChannel(peerPubkey, channel);
	}

	/** Remove a temporary channel only when this exact lifecycle still owns it. */
	private removeCurrentTempChannel(
		peerPubkey: string,
		channel: Channel
	): boolean {
		const tempId = channel.getTemporaryChannelId().toString('hex');
		if (
			this.tempChannels.get(tempId) !== channel ||
			this.channelPeers.get(tempId) !== peerPubkey
		) {
			return false;
		}
		this.tempChannels.delete(tempId);
		this.channelPeers.delete(tempId);
		return true;
	}

	/** Remove this exact peer and channel lifecycle from every active map. */
	private removeCurrentChannelLifecycle(
		peerPubkey: string,
		channel: Channel
	): boolean {
		let removed = false;
		const channelId = channel.getChannelId()?.toString('hex');
		if (
			channelId &&
			this.channels.get(channelId) === channel &&
			this.channelPeers.get(channelId) === peerPubkey
		) {
			this.channels.delete(channelId);
			this.channelPeers.delete(channelId);
			this.txSignaturesDropped.delete(channelId);
			removed = true;
		}
		const tempId = channel.getTemporaryChannelId().toString('hex');
		if (
			this.tempChannels.get(tempId) === channel &&
			this.channelPeers.get(tempId) === peerPubkey
		) {
			this.tempChannels.delete(tempId);
			this.channelPeers.delete(tempId);
			removed = true;
		} else if (
			removed &&
			!this.tempChannels.has(tempId) &&
			this.channelPeers.get(tempId) === peerPubkey
		) {
			// Promotion can leave the temporary owner binding behind after the
			// channel itself moved to the permanent map.
			this.channelPeers.delete(tempId);
		}
		return removed;
	}

	/**
	 * Release the wallet pledges of a conclusively dead v2 open (issue #311).
	 * The channel getter reports outpoints only for an abandoned open with
	 * nothing anyone could broadcast (getReleasableV2PledgeOutpoints), so
	 * every call site fails safe; a channel the node's channel:abandoned
	 * listener re-restored (resumable RBF row) is skipped. Best effort by
	 * design: the pledge TTL remains the backstop.
	 */
	private releaseAbandonedV2Pledges(channel: Channel): void {
		if (!this.fundingProvider?.releaseInputPledges) return;
		if (this._fundingPledgesReleased.has(channel)) return;
		const outpoints = channel.getReleasableV2PledgeOutpoints();
		if (outpoints.length === 0) return;
		const id = channel.getChannelId() ?? channel.getTemporaryChannelId();
		const idHex = id?.toString('hex');
		if (idHex && (this.channels.has(idHex) || this.tempChannels.has(idHex))) {
			return;
		}
		// A durable row a restart could restore keeps its pledges: releasing
		// here would let the wallet double-spend the input of an open that
		// resumes after a restart. The TTL remains the backstop.
		if (id && this.config.hasResumableChannelRow?.(id) === true) return;
		this._fundingPledgesReleased.add(channel);
		releaseInputPledgesBestEffort(this.fundingProvider, outpoints);
	}

	/**
	 * A v2 temp open just deleted because of a fatal BOLT 1 error: mark it
	 * ERRORED (consistent with failChannelByError; also what lets the
	 * abandoned-v2 getter answer) and release its funding pledges
	 * (issue #311). v1 opens are handled by the sibling below.
	 */
	private releaseErroredTempV2Pledges(channel: Channel): void {
		if (channel.getFullState().fundingVersion !== 2) return;
		channel.markErrored();
		this.releaseAbandonedV2Pledges(channel);
	}

	/**
	 * Release the wallet pledges behind a v1 funding tx that was signed but
	 * whose broadcast was provably never authorized (issue #412).
	 * SENT_FUNDING_CREATED is the proof: handleFundingSigned moves to
	 * AWAITING_FUNDING_CONFIRMED before it can emit
	 * AUTHORIZE_FUNDING_BROADCAST, and the node never reauthorizes a
	 * SENT_FUNDING_CREATED channel. Any later state may have been broadcast
	 * and keeps its pledges; the node's entry-retirement sweep backstops
	 * those. Deliberately does NOT markErrored: nothing is on chain, and a
	 * v1 open dropped this way keeps its historical state.
	 */
	private releaseRefusedV1FundingPledges(channel: Channel): void {
		if (!this.fundingProvider?.releaseInputPledges) return;
		if (this._fundingPledgesReleased.has(channel)) return;
		const state = channel.getFullState();
		if (state.fundingVersion === 2) return;
		if (state.state !== ChannelState.SENT_FUNDING_CREATED) return;
		if (!state.pendingFundingTxHex) return;
		const id = channel.getChannelId() ?? channel.getTemporaryChannelId();
		const idHex = id?.toString('hex');
		if (idHex && (this.channels.has(idHex) || this.tempChannels.has(idHex))) {
			return;
		}
		if (id && this.config.hasResumableChannelRow?.(id) === true) return;
		const outpoints = txInputOutpoints(state.pendingFundingTxHex);
		if (outpoints.length === 0) return;
		this._fundingPledgesReleased.add(channel);
		releaseInputPledgesBestEffort(this.fundingProvider, outpoints);
	}

	/**
	 * Release the pledges of a wallet selection that resolved after its open
	 * died (issue #311). The inputs were selected and frozen but never
	 * registered on any channel, never contributed and never signed, so the
	 * release is unconditionally safe.
	 */
	private releaseStaleSelectionPledges(inputs: ISpliceWalletInput[]): void {
		if (!this.fundingProvider?.releaseInputPledges || inputs.length === 0) {
			return;
		}
		const outpoints: Array<{ txid: string; vout: number }> = [];
		for (const input of inputs) {
			try {
				outpoints.push({
					txid: bitcoin.Transaction.fromBuffer(input.prevTx).getId(),
					vout: input.prevOutputIndex
				});
			} catch {
				// Unreadable prevTx cannot name a pledge; the TTL covers it.
			}
		}
		if (outpoints.length === 0) return;
		releaseInputPledgesBestEffort(this.fundingProvider, outpoints);
	}

	/**
	 * Release the pledges of wallet inputs a channel selected to raise its v2
	 * funding contribution, where the RBF that would have spent them never
	 * took effect (refused, disconnected, or rolled back), and those of a
	 * splice-in that died before our tx_signatures left (issue #2227). The
	 * channel only reports inputs no attempt of its own spends, so unlike the
	 * abandoned-open release this is safe while the channel is very much
	 * alive. Best effort: the wallet's pledge TTL is the backstop for windows
	 * no drain reaches.
	 */
	private releaseDanglingV2Pledges(channel: Channel): void {
		if (!this.fundingProvider?.releaseInputPledges) return;
		const outpoints = channel.takeDanglingV2TopUpPledgeOutpoints();
		if (outpoints.length === 0) return;
		releaseInputPledgesBestEffort(this.fundingProvider, outpoints);
	}

	/**
	 * Keep the per-channel quiescence watchdog in step with the channel's
	 * quiescence state (BOLT 2 60-second disconnect). Runs on every action
	 * batch, INCLUDING empty ones: quiescence-exiting channel methods
	 * (abortSplice, exitQuiescence) can return no actions. Terminal exits that
	 * bypass processActions entirely (markErrored, force close) are covered by
	 * the fire-time re-check, which emits 'quiescence:ended' instead of
	 * timing out when the session is already over.
	 */
	private _syncQuiescenceWatchdog(channel: Channel): void {
		const channelIdHex = channel.getChannelId()?.toString('hex');
		if (!channelIdHex) return;
		const timer = this.quiescenceTimers.get(channelIdHex);
		if (channel.isQuiescing()) {
			if (timer) return;
			const t = setTimeout(() => {
				this.quiescenceTimers.delete(channelIdHex);
				this._onQuiescenceTimeout(channelIdHex);
			}, this.config.quiescenceTimeoutMs ?? DEFAULT_QUIESCENCE_TIMEOUT_MS);
			if (typeof t.unref === 'function') t.unref();
			this.quiescenceTimers.set(channelIdHex, t);
			return;
		}
		if (timer) {
			clearTimeout(timer);
			this.quiescenceTimers.delete(channelIdHex);
			this.emit('quiescence:ended', channelIdHex);
			// Deferred (issue 430): this sync point runs inside processActions,
			// and the drained settles start dispatches of their own.
			setImmediate(() => {
				this._drainDeferredSettles(channelIdHex);
			});
		}
	}

	/** Queue an HTLC settle for after quiescence; true when it was deferred. */
	private _deferSettleIfQuiescing(
		channelIdHex: string,
		channel: Channel,
		op:
			| { kind: 'fulfill'; htlcId: bigint; preimage: Buffer }
			| {
					kind: 'fail';
					htlcId: bigint;
					reason: Buffer;
					direction: HtlcDirection;
			  }
			| {
					kind: 'failMalformed';
					htlcId: bigint;
					sha256OfOnion: Buffer;
					failureCode: number;
			  }
	): boolean {
		if (!channel.isQuiescing()) return false;
		const list = this.pendingQuiescentSettles.get(channelIdHex) ?? [];
		list.push(op);
		this.pendingQuiescentSettles.set(channelIdHex, list);
		return true;
	}

	/**
	 * Apply HTLC settles deferred while their channel was quiescing. Entries
	 * are removed from the map BEFORE replay: the replayed call re-defers if
	 * quiescence somehow resumed, and the per-block retry must never race the
	 * quiescence-ended drain into a double apply. Held (not consumed) while
	 * the channel cannot carry updates (AWAITING_REESTABLISH); purged on
	 * terminal states, where the HTLCs resolve on-chain instead.
	 */
	private _drainDeferredSettles(channelIdHex: string): void {
		const list = this.pendingQuiescentSettles.get(channelIdHex);
		if (!list?.length) return;
		const channel = this.channels.get(channelIdHex);
		if (!channel) {
			this.pendingQuiescentSettles.delete(channelIdHex);
			return;
		}
		const state = channel.getState();
		if (
			state === ChannelState.ERRORED ||
			state === ChannelState.CLOSED ||
			state === ChannelState.FORCE_CLOSED
		) {
			this.pendingQuiescentSettles.delete(channelIdHex);
			return;
		}
		if (channel.isQuiescing() || !channel.canSettleHtlcs()) return;
		this.pendingQuiescentSettles.delete(channelIdHex);
		const channelId = Buffer.from(channelIdHex, 'hex');
		for (const op of list) {
			if (op.kind === 'fulfill') {
				this.fulfillHtlc(channelId, op.htlcId, op.preimage);
			} else if (op.kind === 'fail') {
				this.failHtlc(channelId, op.htlcId, op.reason, op.direction);
			} else {
				this.failMalformedHtlc(
					channelId,
					op.htlcId,
					op.sha256OfOnion,
					op.failureCode
				);
			}
		}
	}

	private _onQuiescenceTimeout(channelIdHex: string): void {
		const channel = this.channels.get(channelIdHex);
		if (!channel) return;
		if (!channel.isQuiescing()) {
			// The session ended through a path with no watchdog sync point;
			// release anything parked on it.
			this.emit('quiescence:ended', channelIdHex);
			return;
		}
		// BOLT 2 disconnects "if the HTLCs are pending": an idle operator
		// quiescence with no HTLC entries at all may stand. Re-arm, since a
		// crossing add could still land while the session continues. Not where
		// our stfu still waits for the peer's signature (issue #2489): a
		// reconnect has the peer sign again.
		if (channel.getFullState().htlcs.size === 0 && !channel.isStfuOwed()) {
			this._syncQuiescenceWatchdog(channel);
			return;
		}
		const peerPubkey = this.channelPeers.get(channelIdHex);
		if (peerPubkey === undefined) return;
		this.emit('quiescence:timeout', channelIdHex, peerPubkey);
	}

	private processActions(
		peerPubkey: string,
		channel: Channel,
		produced: ChannelAction[],
		progress?: IActionDispatchProgress
	): void {
		// A proposal signature can let the peer publish without replying.
		// Retain its candidate identity before any external-close signature
		// leaves, including proposals and alternative simple-close variants.
		if (
			(channel.getFullState().externalClose ||
				channel.getFullState().auxiliaryState) &&
			produced.some(
				(action) =>
					action.type === ChannelActionType.SEND_MESSAGE &&
					[
						MessageType.CLOSING_SIGNED,
						MessageType.CLOSING_COMPLETE,
						MessageType.CLOSING_SIG
					].includes(action.messageType)
			)
		) {
			produced = [{ type: ChannelActionType.PERSIST_STATE }, ...produced];
		}
		this._syncQuiescenceWatchdog(channel);
		this._fforEnsureContext(peerPubkey, channel);
		// An empty batch announces nothing: only a dispatch whose durable
		// write landed may report the epoch's state (see the tail below).
		if (produced.length === 0) return;
		const dispatchProgress = progress ?? newDispatchProgress();
		// FFOR: a channel holding its retransmission chain puts nothing of
		// the BOLT 2 stream on the wire ahead of it. Decided here, once, for
		// every producer: the channel takes those sends out of the batch and
		// releases them in order behind the chain. The rest of the batch (its
		// persist, its events) runs now. The state did commit and the wire
		// is owed in order, which is what sendsHeld reports.
		const actions = channel.fforHoldStream(produced);
		if (actions !== produced) dispatchProgress.sendsHeld = true;
		const errorIndex = actions.findIndex(
			(action) => action.type === ChannelActionType.ERROR
		);
		const errorAction = errorIndex >= 0 ? actions[errorIndex] : undefined;
		try {
			this.processActionsUnchecked(
				peerPubkey,
				channel,
				actions,
				dispatchProgress
			);
		} finally {
			// Cleanup is allowed once the local error ran, or once its cancellation
			// reached the transport boundary.
			if (
				errorAction?.type === ChannelActionType.ERROR &&
				(dispatchProgress.completedIndex >= errorIndex ||
					dispatchProgress.attemptedMessageTypes.has(MessageType.ERROR) ||
					dispatchProgress.attemptedMessageTypes.has(MessageType.TX_ABORT)) &&
				// Honours the same disposition as the dispatch arm: a guard that
				// refuses in order to PRESERVE a live negotiation must not have it
				// deleted here instead when a listener throws mid-batch.
				this.cleanupForError(peerPubkey, channel, errorAction.cleanup)
			) {
				// Same pledge-release hooks as the dispatch arm. A listener that
				// throws mid-batch (a failed wire send, say) lands here instead,
				// and this cleanup deregisters the channel, so no disconnect sweep
				// will ever find it again: skipping the release here would strand
				// the wallet inputs until their TTL (issues #311/#412).
				this.releaseErroredTempV2Pledges(channel);
				this.releaseRefusedV1FundingPledges(channel);
				this.emitContained(
					'error',
					channel.getChannelId() ?? channel.getTemporaryChannelId(),
					errorAction.message,
					errorAction.code
				);
			}
			// FFOR state is announced only from a batch whose own durable write
			// landed: a host acting on ACTIVE must find ACTIVE on disk. A batch
			// without a persist announces nothing, whatever memory says. A batch
			// the quorum barrier parked ran up to and including its persist
			// (only the sends wait), and the announced state is the one that
			// persist captured, so a hold does not silence it.
			if (
				!dispatchProgress.sendsWithheld &&
				actions.some((a) => a.type === ChannelActionType.PERSIST_STATE)
			) {
				this._fforEmitStateChange(channel);
			}
		}
	}

	private processActionsUnchecked(
		peerPubkey: string,
		channel: Channel,
		actions: ChannelAction[],
		progress: IActionDispatchProgress
	): void {
		// Keep the channel's node-id ordering current (BOLT 2 interactive-tx
		// tx_signatures tie-break): the channel itself never learns node ids.
		if (this.config.nodePrivateKey) {
			if (!this.localNodeIdCache) {
				this.localNodeIdCache = getPublicKey(this.config.nodePrivateKey);
			}
			channel.setLocalNodeIdLower(
				Buffer.compare(this.localNodeIdCache, Buffer.from(peerPubkey, 'hex')) <
					0
			);
		}

		// ── Structural persist-before-send (Recovery Protocol 5.1/5.2) ──
		// Every retransmittable SEND_MESSAGE that FOLLOWS the batch's
		// PERSIST_STATE is authorized by the state that persist writes, so its
		// exact wire bytes are handed to the persistence and committed in the
		// SAME transaction. Ordering safety no longer rests on each handler
		// happening to place PERSIST_STATE before its sends: a send whose
		// justifying state failed to commit is withheld outright.
		const batchChannelId = channel.getChannelId();
		const persistIndex = actions.findIndex(
			(a) => a.type === ChannelActionType.PERSIST_STATE
		);
		const outbox: IChannelPersistOutbox | null =
			persistIndex >= 0 && batchChannelId
				? {
						outbound: actions
							.slice(persistIndex + 1)
							.filter(
								(a): a is ISendMessageAction =>
									a.type === ChannelActionType.SEND_MESSAGE &&
									// A replay is already in the outbox from its original
									// send; storing it again on every reconnect would churn
									// the table without making anything more recoverable.
									a.replay !== true &&
									RETRANSMITTABLE_MESSAGE_TYPES.has(a.messageType)
							)
							.map((a) => ({
								peerId: peerPubkey,
								channelId: batchChannelId.toString('hex'),
								messageType: a.messageType,
								wireMessage: a.payload,
								disposition: 'pending_send' as const
							}))
				  }
				: null;
		// Fold a staged revoke supersede into this batch's persist so the row
		// deletions ride the same transaction as the channel state. Cleared
		// unconditionally: it was staged for exactly this batch, and a batch it
		// cannot ride with must not delete anything (rows are only ever retired
		// by a transition that actually committed).
		const pendingSupersede = this._pendingOutboxSupersede;
		this._pendingOutboxSupersede = null;
		if (
			pendingSupersede &&
			outbox &&
			batchChannelId &&
			pendingSupersede.channelIdHex === batchChannelId.toString('hex')
		) {
			outbox.supersede = {
				messageTypes: pendingSupersede.messageTypes
			};
		}

		// ── Quorum durability barrier (Recovery Protocol 5.8, Phase 6) ──
		// Outside quorum mode `_shouldHoldBatch` is a constant false and the
		// whole batch dispatches synchronously exactly as before. Inside it, a
		// batch carrying a barrier-class message whose frame is not yet quorum
		// durable stops after its persist and the REMAINDER of the action list
		// is held, so the peer sees nothing the guardians do not already hold.
		const channelIdHex = batchChannelId?.toString('hex') ?? null;
		let heldFrom = -1;

		// ── The barrier's structural invariant (Recovery 5.8) ──
		// A barrier-class message is only ever released against the frame that
		// authorized it, and the ONLY thing that names that frame is this
		// batch's own PERSIST_STATE. A batch that puts such a message on the
		// wire with no persist ahead of it is therefore unreleasable by
		// construction: no receipt exists that could cover it, so the honest
		// answer is to send nothing. Enforced HERE, before a single action
		// runs, because the release path is asked about frames rather than
		// about batches and would have to answer "no frame, nothing to wait
		// for", which reads as permission. Every producer in this codebase
		// leads with its persist, so a violation is a producer bug, and the
		// safe response to a producer bug on a fund-critical path is silence.
		if (channelIdHex && this._lacksFrameAttribution(actions, persistIndex)) {
			this._noteSendsHeld(progress, actions, 0);
			this._refuseUnattributed(channelIdHex, peerPubkey, channel, actions);
			return;
		}

		// A channel that is ALREADY holding messages holds this batch too, and
		// the check has to happen here rather than at the PERSIST_STATE action,
		// because a batch with no persist never reaches that case. Those exist
		// and are not exotic: initiateShutdown, the closing_signed rounds, stfu
		// and createReestablish all dispatch persist-less arrays. Without this
		// they would overtake a parked revoke_and_ack and reorder the channel's
		// wire stream. A batch WITH a persist still runs up to and including it
		// (that state must reach disk) and is held from the action after.
		if (
			channelIdHex &&
			persistIndex < 0 &&
			this.barrierQueues.has(channelIdHex)
		) {
			this._noteSendsHeld(progress, actions, 0);
			this._holdBatch(channelIdHex, peerPubkey, channel, {
				actions,
				from: 0,
				frameSequence: null,
				requiresDurability: this._carriesBarrierMessage(actions, 0),
				outboxIds: []
			});
			return;
		}

		const ctx: IDispatchContext = {
			peerPubkey,
			channel,
			actions,
			outbox,
			persisted: null,
			channelIdHex,
			startIndex: 0,
			persistAlreadySeen: false,
			sendsBlocked: false,
			holdable: true,
			progress
		};
		this.emitContained('transition:begin', channelIdHex);
		try {
			heldFrom = this._dispatchActions(ctx);
			const sentIds = ctx.persisted?.outboxIds ?? [];
			if (heldFrom < 0 && !ctx.sendsBlocked && sentIds.length) {
				this.emit('outbox:sent', sentIds);
			}
		} finally {
			this.emitContained('transition:end', channelIdHex);
		}
		if (heldFrom >= 0 && channelIdHex) {
			this._noteSendsHeld(progress, actions, heldFrom);
			this._holdBatch(channelIdHex, peerPubkey, channel, {
				actions,
				from: heldFrom,
				frameSequence: ctx.persisted?.frameSequence ?? null,
				requiresDurability: this._carriesBarrierMessage(actions, heldFrom),
				outboxIds: [...(ctx.persisted?.outboxIds ?? [])]
			});
		}
		// A failed persist withheld this batch's sends. The messages are gone
		// from this connection (nothing re-queues them), so the ONLY way they
		// reach the peer is the reestablish path after a reconnect, which also
		// retries the persist. Surface that so the node can force the
		// disconnect instead of deadlocking a live connection on a peer
		// timeout we do not control.
		if (ctx.sendsBlocked) {
			progress.sendsWithheld = true;
			this.emit('transition:blocked', peerPubkey, batchChannelId);
		}
		// Hand back the coins a rollback in this batch unregistered — but only
		// once the batch committed. A rollback whose persist failed is undone
		// by the live resync, which restores the durable replacement from
		// disk; releasing its inputs first would unfreeze coins that restored
		// record still spends, and nothing re-pledges an unsigned attempt. The
		// stash is left intact so the batch that does commit releases them.
		// Cheap when nothing is staged, and this is the one path every
		// dispatch-driven rollback funnels through.
		if (!ctx.sendsBlocked && heldFrom < 0) {
			this.releaseDanglingV2Pledges(channel);
		}
	}

	/**
	 * Run a batch's actions.
	 *
	 * Returns the index the run STOPPED at when a quorum barrier held the rest
	 * of the batch, or -1 when it ran to completion. Holding a suffix rather
	 * than only the sends is deliberate: the loop interleaves sends with
	 * broadcasts, force closes and the re-entrant HTLC emits in one order, and
	 * releasing any of those while their message waits would invert the batch.
	 * A splice's tx_signatures and the BROADCAST_TX of the transaction it
	 * signs sit in the same array, so deferring the send alone would put the
	 * transaction on the network before the peer saw the message authorizing
	 * it.
	 *
	 * `ctx.startIndex` and `ctx.persistAlreadySeen` exist so a held suffix
	 * resumes through this same code, keeping one implementation of every
	 * action's meaning and preserving the one-persist-per-batch rule across
	 * the wait.
	 */
	private _dispatchActions(ctx: IDispatchContext): number {
		const { peerPubkey, channel, actions, progress } = ctx;
		let persistSeen = ctx.persistAlreadySeen;
		for (let index = ctx.startIndex; index < actions.length; index++) {
			// How far the run got. A re-entrant handler can throw out of this
			// loop, and the actions AFTER the thrower are then untouched: their
			// committed edge-triggered effects are still owed, so the caller
			// needs to know where to resume them from.
			if (progress) progress.index = index;
			const action = actions[index];
			switch (action.type) {
				case ChannelActionType.FINAL_OPENING_TX_COMPLETE:
					this.finalComplete(peerPubkey, channel, action.channelId);
					break;
				case ChannelActionType.SEND_MESSAGE:
					// A message the failed persist authorized must not reach the
					// peer: the state that justifies it is not on disk.
					if (persistSeen && ctx.sendsBlocked) {
						if (progress) progress.sendsWithheld = true;
						break;
					}
					progress?.attemptedMessageTypes.add(action.messageType);
					// FFOR concurrent receive: S's ff_activate_ack is leaving, so
					// R can take what a concurrent S originates from here on.
					// Told to the channel before the transport call, so an
					// answer the peer returns on this stack already finds it.
					if (action.messageType === MessageType.FF_ACTIVATE_ACK) {
						channel.fforNoteActivateAckSent();
					}
					this.sendMessage(peerPubkey, action.messageType, action.payload);
					// The peer has our tx_signatures now, whatever an earlier drop
					// of one left behind (issue #645).
					if (
						action.messageType === MessageType.TX_SIGNATURES &&
						this.txSignaturesDropped.size > 0
					) {
						const sentIdHex = channel.getChannelId()?.toString('hex');
						if (sentIdHex) this.txSignaturesDropped.delete(sentIdHex);
					}
					// BOLT 1: the SENDER of an error must fail the channel too. A
					// channel that just emitted a wire error and sits ERRORED (peer
					// protocol violation, DLP fell-behind) gets its close driven by
					// the node, which skips the broadcast when dataLossDetected
					// forbids it.
					if (
						action.messageType === MessageType.ERROR &&
						channel.getState() === ChannelState.ERRORED
					) {
						this.emit(
							'channel:errored',
							channel.getChannelId() ?? channel.getTemporaryChannelId(),
							'local wire error failed the channel'
						);
					}
					break;
				case ChannelActionType.CHANNEL_READY:
					this.emit('channel:ready', action.channelId);
					this._replayEarlyAnnouncementSignatures(action.channelId);
					break;
				case ChannelActionType.CHANNEL_CLOSED:
					this.emit('channel:closed', action.channelId);
					break;
				case ChannelActionType.ERROR: {
					// A channel that failed before funding has no permanent id yet, so
					// fall back to the temporary one: without it the error carries a
					// null channelId and cannot be tied back to the open it belongs to.
					if (this.cleanupForError(peerPubkey, channel, action.cleanup)) {
						// A validation error just ended a tracked v2 open (an
						// invalid peer contribution, a failed audit): its
						// funding pledges release with it (issue #311). Same
						// for a v1 open refused before its broadcast was ever
						// authorized (issue #412).
						this.releaseErroredTempV2Pledges(channel);
						this.releaseRefusedV1FundingPledges(channel);
					}
					this.emit(
						'error',
						channel.getChannelId() ?? channel.getTemporaryChannelId(),
						action.message,
						action.code
					);
					break;
				}
				case ChannelActionType.HTLC_FORWARDED:
					// Contained per HTLC: the event is edge-triggered and not
					// re-emitted until a restart, so a throw here would strand
					// every later HTLC in the batch until its CLTV backstop.
					try {
						this.emit(
							'htlc:forwarded',
							channel.getChannelId()!,
							action.htlcId,
							action.amountMsat,
							action.paymentHash
						);
					} catch (err) {
						this.emitContained(
							'error',
							channel.getChannelId(),
							`htlc:forwarded handler threw for HTLC ${action.htlcId}: ${
								err instanceof Error ? err.message : String(err)
							}`
						);
					}
					break;
				case ChannelActionType.HTLC_FULFILLED:
					this.emit(
						'htlc:fulfilled',
						channel.getChannelId()!,
						action.htlcId,
						action.paymentPreimage,
						action.replay === true
					);
					break;
				case ChannelActionType.HTLC_FAILED:
					this.emit(
						'htlc:failed',
						channel.getChannelId()!,
						action.htlcId,
						action.reason,
						action.malformedCode
					);
					break;
				case ChannelActionType.WATCH_FUNDING:
					this.emit(
						'watch:funding',
						action.fundingTxid,
						action.fundingOutputIndex,
						action.minimumDepth
					);
					// A splice re-watches a NEW funding outpoint on an existing
					// channel; only a first-time funding watch means "opening".
					// ERRORED is excluded too: a splice tx_signatures wire
					// failure retains the splice-outpoint watch in the same
					// batch that moved the channel to ERRORED, and no first-time
					// funding watch is ever emitted by an ERRORED channel.
					if (
						!action.rearm &&
						channel.getState() !== ChannelState.SPLICING &&
						channel.getState() !== ChannelState.ERRORED
					) {
						this.emit(
							'channel:opening',
							channel.getChannelId() || channel.getTemporaryChannelId(),
							action.fundingTxid
						);
					}
					break;
				case ChannelActionType.WATCH_PRESPLICE_SPEND:
					// Ungated, for the same reasons WATCH_FUNDING is: it puts no
					// bytes on the wire, changes nothing on chain, and is
					// idempotent per outpoint. On a refused persist the right
					// disposition is still the outpoint watched and the
					// transaction not created. No 'channel:opening' companion
					// either - this action moves nothing and describes no new
					// funding.
					this.emit('watch:presplice-spend', action.channelId);
					break;
				case ChannelActionType.AUTHORIZE_FUNDING_BROADCAST:
					// Same guard and the same reason as BROADCAST_TX below: a
					// funding transaction whose channel state never reached
					// disk is a 2-of-2 no restored node can enumerate.
					if (persistSeen && ctx.sendsBlocked) {
						break;
					}
					this._notifyAuxiliaryFundingSigned(peerPubkey, channel);
					this.emit('funding:authorized', action.fundingTxid);
					break;
				case ChannelActionType.BROADCAST_TX:
					// A transaction the failed persist authorized must not reach
					// the network either: a splice or funding tx broadcast whose
					// justifying state never hit disk is exactly the "network saw
					// a tx we have no record of" crash the persist-first comments
					// at the producers promise to prevent.
					if (persistSeen && ctx.sendsBlocked) {
						break;
					}
					this.emit('broadcast:tx', action.tx);
					// Reaching here, a held suffix included, means the persist and
					// the barrier both cleared. Announced after the broadcast so a
					// throwing listener cannot withhold it.
					if (action.fundingCritical) {
						this.emit(
							'funding:broadcast-authorized',
							channel.getChannelId(),
							action.tx
						);
					}
					break;
				case ChannelActionType.FORCE_CLOSE:
					if (persistSeen && ctx.sendsBlocked) {
						break;
					}
					this.emit('force:close', action.channelId, action.commitmentTx);
					break;
				case ChannelActionType.WATCH_OUTPUT:
					this.emit('watch:output', action.txid, action.outputIndex);
					break;
				case ChannelActionType.PREIMAGE_LEARNED:
					// A preimage the channel learned off-chain (an FFOR ff_close_ack,
					// a payer's receipt) is a claim key for every monitor tracking
					// the HTLC: record it here, then let the node persist it.
					this.recordPreimage(action.paymentHash, action.preimage);
					this.emit('preimage:learned', action.paymentHash, action.preimage);
					break;
				case ChannelActionType.CHANNEL_FULLY_RESOLVED:
					this.emit('channel:resolved', action.channelId);
					break;
				case ChannelActionType.TX_SIGNATURES_NEEDED:
					// A failed persist withholds this batch's earlier sends (our
					// own commitment_signed can be among them). A listener
					// answering this notification dispatches tx_signatures in a
					// FRESH batch no failed-persist marker withholds, putting
					// witnesses on the wire before a commitment the peer never
					// received, which the peer rejects. Suppress instead; the
					// reconnect that follows re-arms the reminder
					// (markForReestablish).
					if (persistSeen && ctx.sendsBlocked) {
						break;
					}
					this.emit(
						'channel:txsigs-needed',
						action.channelId,
						action.fundingTxid,
						action.fundingOutputIndex,
						action.inputIndices,
						action.externalInputIndices
					);
					break;
				case ChannelActionType.SPLICE_TX_NEGOTIATED:
					// A composite session holds its commitment; the node decides
					// (issue #1922). Nothing left the node, so no persist gate.
					this.emit(
						'splice:negotiated',
						action.channelId,
						action.compositeId,
						action.spliceTxid,
						action.newFundingOutputIndex
					);
					break;
				case ChannelActionType.SPLICE_TX_SIGNATURES_NEEDED:
					// Suppressed on a failed persist for the same reason as the
					// v2 signal above: answering it (provideSpliceExternalWitness)
					// releases tx_signatures in a FRESH batch no failed-persist
					// marker withholds, ahead of a splice commitment_signed the
					// peer never received. The reconnect re-arms the reminder
					// (markForReestablish).
					if (persistSeen && ctx.sendsBlocked) {
						break;
					}
					this.emit(
						'channel:splice-txsigs-needed',
						action.channelId,
						action.spliceTxid,
						action.newFundingOutputIndex,
						action.externalInputIndices
					);
					break;
				case ChannelActionType.ANNOUNCEMENT_READY:
					this._emitAnnouncementReady(channel, action);
					break;
				case ChannelActionType.PERSIST_STATE:
					// One commit per batch. Channel methods mutate state fully
					// while BUILDING the action array, so every PERSIST_STATE in
					// a batch would write the identical state; batches composed
					// from helpers that each lead with their own persist (the v2
					// open and splice signing flows) used to re-commit the same
					// outbound list once per marker, duplicating its outbox rows.
					if (persistSeen) {
						break;
					}
					persistSeen = true;
					if (!this._persistBatch(ctx)) {
						break;
					}
					// The frame this transition landed in is only known now, so
					// the barrier question is asked here and nowhere else. A
					// failed persist takes precedence: there is nothing durable
					// to wait for.
					if (ctx.holdable && this._shouldHoldBatch(ctx, index)) {
						if (progress) progress.completedIndex = index;
						return index + 1;
					}
					break;
				case ChannelActionType.SPLICE_COMPLETE:
					this.emit('splice:complete', channel.getChannelId()!);
					break;
				case ChannelActionType.SPLICE_ABORTED:
					// The channel's newly-aborted signal (issue #581): the ONE
					// source of truth for splice:aborted, covering local
					// aborts (which settle before the echo), peer aborts,
					// disconnected aborts that never pass through NORMAL, and
					// reestablish unwinds, exactly once per attempt.
					this.emitContained('splice:aborted', action.channelId, action.reason);
					break;
				case ChannelActionType.SPLICE_CONFLICT_REQUEST_READY:
					// The handshake behind a conflict revert request completed
					// with us as initiator (issue #760): the node sends now.
					this.emitContained('splice:conflict-request-ready', action.channelId);
					break;
				case ChannelActionType.SPLICE_REVERTED:
					// Same shape as SPLICE_ABORTED (issue #760): the channel arm
					// that unwound the conflicted splice is the one source of the
					// splice:reverted event.
					this.emitContained(
						'splice:reverted',
						action.channelId,
						action.spliceTxid,
						action.conflictTxid
					);
					break;
				case ChannelActionType.DISCONNECT_PEER:
					this.disconnectPeerForViolation(
						peerPubkey,
						action.reason,
						action.recycle === true
					);
					break;
			}
			if (progress) progress.completedIndex = index;
		}
		return -1;
	}

	/**
	 * Commit the batch's state through the injected persistence, which
	 * answers in its return value rather than by editing what it was handed.
	 *
	 * Returns false when a write with an outbox did not commit: the caller
	 * then withholds every send, broadcast and force close after it. Only an
	 * explicit `committed: true` releases them, so an implementation that
	 * answers nothing, or throws, has written nothing.
	 */
	private readonly _auxiliaryResolutionsInFlight = new Set<string>();

	/**
	 * Asset channels: what the node decided for an HTLC it received on a
	 * channel, or undefined while it has decided nothing.
	 */
	auxiliaryHtlcDecision(
		channelId: Buffer,
		htlcId: bigint
	): IAuxiliaryHtlcDecision | undefined {
		return this.channels
			.get(channelId.toString('hex'))
			?.auxiliaryHtlcDecision(htlcId);
	}

	/**
	 * Asset channels: write down, with the channel's row, what the node
	 * decided for an HTLC it received, when no message of the channel
	 * carries the decision: a hold settled or cancelled while the channel
	 * is on chain, or settled while the fulfil cannot leave. A fulfil or a
	 * fail the channel makes writes its own, with the update itself. A
	 * claim by preimage on the chain is made by this record and by nothing
	 * else. False, with nothing kept, when the channel does not hold the
	 * HTLC, when the other decision stands, and when the row could not be
	 * written: the persistence threw or answered that it did not commit.
	 *
	 * The row is written here and now, with whatever the node has staged
	 * for its next write, so this is not for a caller that stages records
	 * it may still take back.
	 */
	recordAuxiliaryHtlcDecision(
		channelId: Buffer,
		htlcId: bigint,
		outcome: 'settle' | 'fail',
		preimage?: Buffer
	): boolean {
		const hex = channelId.toString('hex');
		const channel = this.channels.get(hex);
		const peerPubkey = this.channelPeers.get(hex);
		if (!channel || !peerPubkey) return false;
		const standing = channel.auxiliaryHtlcDecision(htlcId);
		if (!channel.recordAuxiliaryHtlcDecision(htlcId, outcome, preimage)) {
			return false;
		}
		if (standing) return true;
		if (!this._persistCommitted(channel, peerPubkey, channelId)) {
			channel.dropAuxiliaryHtlcDecision(htlcId);
			return false;
		}
		return true;
	}

	/**
	 * Issue #2098: write down, with the channel's row and before the host is
	 * asked, that the node asks its host about forwarding an HTLC it received
	 * on this channel (prepareForward). True once the row says so; false, with
	 * nothing kept, when the channel does not hold the HTLC or the row could
	 * not be written, and then the host must not be asked.
	 */
	recordForwardAsk(
		channelId: Buffer,
		htlcId: bigint,
		/**
		 * Issue #2098, step 7: the next hop the onion names and the amount it
		 * asks the node to forward, kept with the mark (IHtlcEntry.forwardTerms).
		 */
		terms?: Pick<IHtlcForwardTerms, 'shortChannelId' | 'amountToForwardMsat'>
	): boolean {
		const hex = channelId.toString('hex');
		const channel = this.channels.get(hex);
		const peerPubkey = this.channelPeers.get(hex);
		if (!channel || !peerPubkey) return false;
		if (channel.forwardAsked(htlcId)) return true;
		const before = channel.forwardTermsOf(htlcId);
		if (!channel.markForwardAsked(htlcId)) return false;
		if (terms) {
			channel.setForwardTerms(htlcId, {
				shortChannelId: terms.shortChannelId,
				amountToForwardMsat: terms.amountToForwardMsat
			});
		}
		if (!this._persistCommitted(channel, peerPubkey, channelId)) {
			channel.unmarkForwardAsked(htlcId);
			if (terms) channel.setForwardTerms(htlcId, before);
			return false;
		}
		return true;
	}

	/**
	 * Issue #2098, step 5: write down, with the row of the channel the HTLC
	 * came in on, that its host took the forward on (prepareForward answered
	 * with terms), so that the end of this leg is told to it
	 * (onForwardLegResolved) even after a restart. Only for a host that
	 * supplies that hook: true and nothing written otherwise. False, with
	 * nothing kept, when the channel does not hold the HTLC or the row could
	 * not be written.
	 */
	recordForwardTaken(
		channelId: Buffer,
		htlcId: bigint,
		/**
		 * Issue #2098, step 7: the forward's terms as the node read the
		 * host's answer, kept with the mark (IHtlcEntry.forwardTerms) and
		 * told with the leg's end. A second ask after a stop that answers
		 * otherwise writes them again; the mark itself stays.
		 */
		terms?: IHtlcForwardTerms
	): boolean {
		if (!this.config.auxiliaryChannels?.onForwardLegResolved) return true;
		const hex = channelId.toString('hex');
		const channel = this.channels.get(hex);
		const peerPubkey = this.channelPeers.get(hex);
		if (!channel || !peerPubkey) return false;
		const taken = channel.forwardTaken(htlcId);
		const before = channel.forwardTermsOf(htlcId);
		if (taken && (terms === undefined || sameForwardTerms(before, terms))) {
			return true;
		}
		if (!taken && !channel.markForwardTaken(htlcId)) return false;
		if (terms) channel.setForwardTerms(htlcId, terms);
		if (!this._persistCommitted(channel, peerPubkey, channelId)) {
			if (!taken) channel.unmarkForwardTaken(htlcId);
			if (terms) channel.setForwardTerms(htlcId, before);
			return false;
		}
		return true;
	}

	/**
	 * Issue #2098, step 5: keep, with the row of the channel the HTLC came in
	 * on, that the outgoing leg of its forward was never offered, and tell
	 * the host (onForwardLegResolved), again after a restart until a call
	 * returns. The received HTLC is marked so that its own end is told too.
	 * Only for a host that supplies that hook. A row that could not be
	 * written keeps the end in memory, to ride the channel's next write.
	 */
	recordForwardNeverOffered(
		inChannelId: Buffer,
		inHtlcId: bigint,
		paymentHash: Buffer,
		channelId?: Buffer,
		/** Issue #2098, step 7: see Channel.recordForwardNeverOffered. */
		terms?: Pick<IHtlcForwardTerms, 'shortChannelId' | 'amountToForwardMsat'>
	): void {
		if (!this.config.auxiliaryChannels?.onForwardLegResolved) return;
		const hex = inChannelId.toString('hex');
		const channel = this.channels.get(hex);
		const peerPubkey = this.channelPeers.get(hex);
		if (!channel || !peerPubkey) return;
		if (
			!channel.recordForwardNeverOffered(
				inHtlcId,
				paymentHash,
				channelId,
				terms
			)
		) {
			return;
		}
		if (this._persistCommitted(channel, peerPubkey, inChannelId)) {
			this._notifyForwardLegEnds(channel);
		}
	}

	/**
	 * Issue #2240: the history row a forward still owes, kept with its
	 * outgoing HTLC, or that it is written (IHtlcEntry.forwardRowOwed).
	 * Undefined when none was kept.
	 */
	forwardRowOwed(
		channelId: Buffer,
		htlcId: bigint
	): ForwardingRow | 'written' | undefined {
		return this.channels.get(channelId.toString('hex'))?.forwardRowOwed(htlcId);
	}

	/**
	 * Issue #2240: write down, with the row of the channel the outgoing HTLC
	 * of a forward left on, the history row the forward owes until the peer
	 * fulfils that HTLC, or that the row is written. True once the channel's
	 * row says so; false, with nothing changed, when it does not hold the HTLC
	 * or could not be written.
	 *
	 * Written here and now, with whatever the node has staged for its next
	 * write, as recordForwardDecision is.
	 */
	recordForwardRowOwed(
		channelId: Buffer,
		htlcId: bigint,
		row: ForwardingRow | 'written'
	): boolean {
		const hex = channelId.toString('hex');
		const channel = this.channels.get(hex);
		const before = channel?.forwardRowOwed(htlcId);
		const peerPubkey = this.channelPeers.get(hex);
		if (!channel || !peerPubkey || !channel.setForwardRowOwed(htlcId, row)) {
			return false;
		}
		if (!this._persistCommitted(channel, peerPubkey, channelId)) {
			channel.setForwardRowOwed(htlcId, before);
			return false;
		}
		return true;
	}

	/**
	 * Issue #2098, step 5: how many ends of forward legs a channel holds that
	 * its host has not taken. A forward over or from a channel that holds
	 * AUXILIARY_MAX_UNDELIVERED_OUTCOMES of them is refused.
	 */
	undeliveredForwardLegEnds(channelId: Buffer): number {
		return (
			this.channels.get(channelId.toString('hex'))?.getFullState()
				.forwardLegEnds?.size ?? 0
		);
	}

	/**
	 * Issue #2098: write down, with the row of the channel an asset HTLC came
	 * in on, what the node decided for it as the incoming leg of a forward:
	 * to settle it, with the preimage the outgoing leg gave up, or to fail
	 * it. Written as soon as the node knows, and before the forward's link
	 * goes, so that a claim on the chain is made by it (a monitor of an asset
	 * channel takes a preimage only for an HTLC whose settle is decided) and
	 * a restart drives the HTLC to it and never forwards it again. True once
	 * the row says so, or when the same decision stands already; false, with
	 * nothing kept, when the channel has no asset state or does not hold the
	 * HTLC, when the preimage is not the HTLC's, when the other decision
	 * stands, and when the row was not committed.
	 *
	 * The row is written here and now, with whatever the node has staged
	 * for its next write, so this is not for a caller that stages records
	 * it may still take back.
	 */
	recordForwardDecision(
		channelId: Buffer,
		htlcId: bigint,
		outcome: 'settle' | 'fail',
		preimage?: Buffer
	): boolean {
		return this.recordAuxiliaryHtlcDecision(
			channelId,
			htlcId,
			outcome,
			preimage
		);
	}

	/**
	 * Asset channels: take back, with the channel's row, a decision to settle
	 * an HTLC the node received, for a settle given up before its preimage
	 * left the node (a hold whose settle the provider refused until the
	 * cancel margin). The decision becomes one to fail, so no claim on the
	 * chain is made by it and the HTLC can be failed back. True when no
	 * settle stands for the HTLC afterwards, also when none stood. False,
	 * with the settle standing, for a channel with a monitor (it is on chain
	 * or closing, and a claim may carry the preimage), for an HTLC the node
	 * fulfilled, and when the row could not be written.
	 */
	retractAuxiliarySettleDecision(channelId: Buffer, htlcId: bigint): boolean {
		const hex = channelId.toString('hex');
		const channel = this.channels.get(hex);
		if (channel?.auxiliaryHtlcDecision(htlcId)?.outcome !== 'settle') {
			return true;
		}
		const peerPubkey = this.channelPeers.get(hex);
		if (!peerPubkey || this.monitors.has(hex)) return false;
		const replaced = channel.retractAuxiliarySettle(htlcId);
		if (!replaced) return false;
		if (!this._persistCommitted(channel, peerPubkey, channelId)) {
			channel.restoreAuxiliaryHtlcDecision(htlcId, replaced);
			return false;
		}
		// A fulfil the provider refused is kept owed with its preimage: it is
		// no longer owed, and nothing may make it with that preimage.
		const owedKey = `${hex}:${htlcId}`;
		if (this._auxiliaryRemovalsOwed.get(owedKey)?.kind === 'fulfill') {
			this._auxiliaryRemovalsOwed.delete(owedKey);
		}
		return true;
	}

	/**
	 * Write a channel's row and answer whether the write is durable: a
	 * persistence that throws, and one that answers not committed, have kept
	 * nothing.
	 */
	private _persistCommitted(
		channel: Channel,
		peerPubkey: string,
		channelId: Buffer
	): boolean {
		try {
			return (
				this.persistence.persist({ channel, peerPubkey, channelId })
					?.committed === true
			);
		} catch {
			return false;
		}
	}

	/** Whether the node wrote that it asks its host about forwarding this received HTLC. */
	forwardAsked(channelId: Buffer, htlcId: bigint): boolean {
		return (
			this.channels.get(channelId.toString('hex'))?.forwardAsked(htlcId) ===
			true
		);
	}

	/**
	 * Whether a channel without asset units has a commitment on the chain,
	 * or is closing there: its monitor is there, and neither the channel nor,
	 * once the channel is gone, the monitor's copy of its state is of an
	 * asset channel. Such a channel takes no fail or fulfil any more.
	 */
	plainChannelOnChain(channelId: Buffer): boolean {
		const hex = channelId.toString('hex');
		const monitor = this.monitors.get(hex);
		if (!monitor) return false;
		const state =
			this.channels.get(hex)?.getFullState() ??
			(typeof monitor.getChannelState === 'function'
				? monitor.getChannelState()
				: undefined);
		return state?.auxiliaryState === undefined;
	}

	/**
	 * Whether this node can still claim on the chain an HTLC it received: the
	 * commitment its monitor recorded is this node's or the peer's current
	 * one, and holds an output for the HTLC whose spend is not settled for
	 * good. An HTLC under the dust limit, or on a revoked commitment of the
	 * peer, has no such output: nothing on the chain pays it.
	 */
	receivedHtlcClaimable(channelId: Buffer, htlcId: bigint): boolean {
		const monitor = this.monitors.get(channelId.toString('hex'));
		if (
			!monitor ||
			typeof monitor.getFullState !== 'function' ||
			typeof monitor.getTrackedOutputs !== 'function'
		) {
			return false;
		}
		const broadcast = monitor.getFullState().commitmentBroadcast;
		if (
			broadcast?.commitmentType !== CommitmentType.OUR_COMMITMENT &&
			broadcast?.commitmentType !== CommitmentType.THEIR_CURRENT_COMMITMENT
		) {
			return false;
		}
		return monitor
			.getTrackedOutputs()
			.some(
				(output): boolean =>
					output.txid === broadcast.txid &&
					output.outputType === OutputType.RECEIVED_HTLC &&
					!output.isSecondLevelHtlc &&
					output.htlcId === htlcId &&
					output.status !== OutputStatus.IRREVOCABLY_RESOLVED
			);
	}

	/** Whether an asset channel has a commitment on the chain, or is closing there. */
	auxiliaryChannelOnChain(channelId: Buffer): boolean {
		const hex = channelId.toString('hex');
		return (
			this.monitors.has(hex) &&
			this.channels.get(hex)?.getFullState().auxiliaryState !== undefined
		);
	}

	/**
	 * Per channel, the last outcome a pass tried when the host's refusals
	 * stopped it: the next pass starts behind it.
	 */
	private readonly _auxiliaryResolutionsTriedLast = new WeakMap<
		Channel,
		string
	>();

	/**
	 * Per channel, the passes the redelivery on a block has made in the
	 * current interval.
	 */
	private readonly _auxiliaryDeliveryWindows = new Map<
		string,
		{ since: number; attempts: number }
	>();

	/**
	 * Asset channels: offer the host again, on a new block, every outcome
	 * its callback has not taken (onHtlcResolved). A delivery pass is
	 * otherwise started by a write of the channel, and a channel that is on
	 * the chain has none: an outcome the callback threw for once would stay
	 * held until a restart. At most AUXILIARY_RETRY_ATTEMPTS_PER_INTERVAL
	 * passes are started here for one channel per
	 * AUXILIARY_RETRY_INTERVAL_MS, the limit of the other retries of an
	 * asset channel; a pass stops at eight refusals, and what a channel
	 * holds undelivered is bounded where it is recorded.
	 */
	private _redeliverAuxiliaryResolutions(now: number = Date.now()): void {
		if (!this.config.auxiliaryChannels?.onHtlcResolved) return;
		for (const [hex, channel] of [...this.channels]) {
			const held = channel.getFullState().auxiliaryState?.resolvedHtlcs;
			if (!held || held.size === 0) {
				this._auxiliaryDeliveryWindows.delete(hex);
				continue;
			}
			const window = this._auxiliaryDeliveryWindows.get(hex);
			if (
				!window ||
				now - window.since >= ChannelManager.AUXILIARY_RETRY_INTERVAL_MS
			) {
				this._auxiliaryDeliveryWindows.set(hex, { since: now, attempts: 1 });
			} else if (
				window.attempts >= ChannelManager.AUXILIARY_RETRY_ATTEMPTS_PER_INTERVAL
			) {
				continue;
			} else {
				window.attempts++;
			}
			this._notifyAuxiliaryResolutions(channel);
		}
	}

	/**
	 * Asset channels: put the ending of every HTLC that ended on the chain
	 * in its channel's row and tell the host (onHtlcResolved), as for an
	 * HTLC that left the channel off chain: the same list, the same count,
	 * the same delivery. The channel's row is written before the output is
	 * marked, so a crash between the two records the ending again and the
	 * host, whose callback is idempotent by contract, is told twice and
	 * never not at all. Called when an output is resolved for good and on
	 * every block, which covers a restart.
	 */
	private recordAuxiliaryChainEndings(channelIdHex: string): void {
		const monitor = this.monitors.get(channelIdHex);
		const channel = this.channels.get(channelIdHex);
		if (
			!monitor ||
			!channel ||
			typeof monitor.auxiliaryHtlcEndings !== 'function' ||
			!channel.getFullState().auxiliaryState
		) {
			return;
		}
		const channelId = Buffer.from(channelIdHex, 'hex');
		const peerPubkey = this.getPeerForChannel(channelId);
		let recorded = 0;
		for (const ending of monitor.auxiliaryHtlcEndings()) {
			if (ending.recorded) continue;
			const kept = channel.recordAuxiliaryChainResolution(
				ending.offered ? HtlcDirection.OFFERED : HtlcDirection.RECEIVED,
				ending.htlcId,
				ending.outcome,
				ending.claimSigned === true
			);
			if (kept) {
				if (!peerPubkey) continue;
				// Left unmarked when the row was not written: the next block
				// records it again.
				if (!this._persistCommitted(channel, peerPubkey, channelId)) continue;
			}
			if (ending.absent) {
				monitor.noteAuxiliaryAbsentHtlcRecorded(ending.offered, ending.htlcId);
			} else {
				monitor.noteAuxiliaryHtlcEndingRecorded(
					ending.txid,
					ending.outputIndex
				);
			}
			recorded++;
		}
		if (recorded === 0) return;
		this.emit('monitor:updated', channelIdHex, monitor);
		this._notifyAuxiliaryResolutions(channel);
		// Issue #2098, step 5: an ending of a forward's leg rode the same write.
		this._notifyForwardLegEnds(channel);
	}

	/**
	 * Asset channels: the HTLCs this node received and decided to settle
	 * whose expiry has passed with no claim of the node in a block, each
	 * given once (ChainMonitor.takeAuxiliaryClaimsPastExpiry). The monitor
	 * that marked one is stored.
	 */
	takeAuxiliaryClaimsPastExpiry(): Array<{
		channelId: Buffer;
		htlcId: bigint;
		cltvExpiry: number;
	}> {
		const late: ReturnType<ChannelManager['takeAuxiliaryClaimsPastExpiry']> =
			[];
		for (const [hex, monitor] of this.monitors) {
			if (typeof monitor.takeAuxiliaryClaimsPastExpiry !== 'function') continue;
			const taken = monitor.takeAuxiliaryClaimsPastExpiry();
			if (taken.length === 0) continue;
			this.emit('monitor:updated', hex, monitor);
			const channelId = Buffer.from(hex, 'hex');
			for (const one of taken) late.push({ channelId, ...one });
		}
		return late;
	}

	/**
	 * Asset channels: the HTLCs this node received and decided to settle
	 * that the payer took back on the chain for good, with the payment
	 * hash of each, for a caller that keeps a record of the payment.
	 */
	auxiliaryClaimsLost(): Array<{
		channelId: Buffer;
		htlcId: bigint;
		paymentHash: Buffer;
	}> {
		const lost: ReturnType<ChannelManager['auxiliaryClaimsLost']> = [];
		for (const [hex, monitor] of this.monitors) {
			const channel = this.channels.get(hex);
			if (!channel || typeof monitor.auxiliaryHtlcEndings !== 'function') {
				continue;
			}
			for (const ending of monitor.auxiliaryHtlcEndings()) {
				if (!ending.lost) continue;
				const decision = channel.auxiliaryHtlcDecision(ending.htlcId);
				if (decision?.outcome !== 'settle') continue;
				lost.push({
					channelId: Buffer.from(hex, 'hex'),
					htlcId: ending.htlcId,
					paymentHash: sha256(decision.preimage)
				});
			}
		}
		return lost;
	}

	/**
	 * Asset channels: how an HTLC ended on the chain, or undefined while it
	 * has not, for a caller that keeps a record of its own for the HTLC.
	 */
	auxiliaryHtlcChainEnding(
		channelId: Buffer,
		direction: HtlcDirection,
		htlcId: bigint
	): 'fulfilled' | 'failed' | undefined {
		const monitor = this.monitors.get(channelId.toString('hex'));
		if (!monitor || typeof monitor.auxiliaryHtlcEndings !== 'function') {
			return undefined;
		}
		return monitor
			.auxiliaryHtlcEndings()
			.find(
				(ending) =>
					ending.htlcId === htlcId &&
					ending.offered === (direction === HtlcDirection.OFFERED)
			)?.outcome;
	}

	/**
	 * How an HTLC without units this node received ended on the chain, or
	 * undefined while that is not there for good, for a caller that keeps a
	 * record of its own for the HTLC (a hold parked for it). Read apart from
	 * auxiliaryHtlcChainEnding: such an HTLC is never told to the host, and
	 * is never a claim lost. On a channel without units, one the monitor
	 * holds the preimage for is claimed by it, and one it does not is left
	 * to the payer's timeout (ChainMonitor.receivedPlainHtlcEndings, read at
	 * this manager's tip).
	 */
	receivedPlainHtlcChainEnding(
		channelId: Buffer,
		htlcId: bigint
	): 'fulfilled' | 'failed' | undefined {
		const monitor = this.monitors.get(channelId.toString('hex'));
		if (!monitor || typeof monitor.receivedPlainHtlcEndings !== 'function') {
			return undefined;
		}
		return monitor
			.receivedPlainHtlcEndings(this._currentBlockHeight)
			.find((ending) => ending.htlcId === htlcId)?.outcome;
	}

	/**
	 * Tell the host of every asset HTLC that has left a channel
	 * (onHtlcResolved). An outcome stays in the channel's row until the
	 * callback returns for it, so one that throws, or a crash before it ran,
	 * is delivered again; the callback is idempotent by contract. Called
	 * once the write that holds the outcome has committed, so never inside
	 * a storage transaction, and again when the channel is restored.
	 *
	 * What the host has taken leaves the row with a write of its own, made
	 * at once (after the restore, when called from it), so a restart does
	 * not deliver it again. A host that throws is told again at the next
	 * pass: one line says so for a pass, with the number of outcomes held,
	 * and a pass stops at eight refusals. The next pass starts behind the
	 * last outcome that one tried and goes round, so outcomes the host
	 * cannot take never keep a pass from the ones behind them.
	 */
	private _notifyAuxiliaryResolutions(
		channel: Channel,
		options: { deferWrite?: boolean } = {}
	): void {
		const callback = this.config.auxiliaryChannels?.onHtlcResolved;
		const state = channel.getFullState();
		const channelId = channel.getChannelId();
		const peerPubkey = channelId && this.getPeerForChannel(channelId);
		const records = state.auxiliaryState?.resolvedHtlcs;
		if (!channelId || !peerPubkey || !records) return;
		if (!callback) {
			// A host that asks for no outcomes is owed none: nothing is kept
			// for it, so the row does not grow by an entry per HTLC.
			records.clear();
			return;
		}
		let delivered = 0;
		let refused = 0;
		let firstRefusal = '';
		const hex = channelId.toString('hex');
		const pending = [...records];
		const triedLast = this._auxiliaryResolutionsTriedLast.get(channel);
		const start =
			triedLast === undefined
				? 0
				: pending.findIndex(([key]) => key === triedLast) + 1;
		this._auxiliaryResolutionsTriedLast.delete(channel);
		for (let tried = 0; tried < pending.length; tried++) {
			const [key, resolution] = pending[(start + tried) % pending.length];
			const identity = `${hex}:${key}`;
			if (this._auxiliaryResolutionsInFlight.has(identity)) continue;
			this._auxiliaryResolutionsInFlight.add(identity);
			try {
				callback({ ...resolution, state, channelId, peerPubkey });
				if (records.get(key) === resolution) {
					records.delete(key);
					delivered++;
				}
			} catch (error) {
				if (refused++ === 0) {
					firstRefusal = error instanceof Error ? error.message : String(error);
				}
			} finally {
				this._auxiliaryResolutionsInFlight.delete(identity);
			}
			// A host that keeps throwing is not asked for every outcome it
			// holds at every write of the channel, and the next pass goes on
			// from here.
			if (refused >= 8) {
				if (tried + 1 < pending.length) {
					this._auxiliaryResolutionsTriedLast.set(channel, key);
				}
				break;
			}
		}
		if (refused > 0) {
			this.emitContained(
				'error',
				channelId,
				`Asset resolution callback failed (channel ${channelId.toString(
					'hex'
				)}): ${firstRefusal}; ${
					records.size
				} outcome(s) of the channel are held undelivered`
			);
		}
		if (delivered > 0) {
			const write = (): void => {
				try {
					if (this.channels.get(hex) !== channel) return;
					this.persistence.persist({ channel, peerPubkey, channelId });
				} catch {
					// The removal rides the next write of the channel; a restart
					// before one delivers the outcome again, as the contract allows.
				}
			};
			if (options.deferWrite === true) setImmediate(write);
			else write();
		}
	}

	/** Issue #2098, step 5: the identity of a leg end being told, so it is told once at a time. */
	private readonly _forwardLegEndsInFlight = new Set<string>();
	/** Where the next pass over a channel's leg ends starts, as for outcomes. */
	private readonly _forwardLegEndsTriedLast = new WeakMap<Channel, string>();
	/** Passes the per-block redelivery started for a channel, in the current interval. */
	private readonly _forwardLegDeliveryWindows = new Map<
		string,
		{ since: number; attempts: number }
	>();

	/**
	 * Issue #2098, step 5: tell the host the ends of forward legs a channel
	 * holds (onForwardLegResolved), each once a call returns without
	 * throwing, and take it out of the row then. Outside any storage
	 * transaction, as `_notifyAuxiliaryResolutions` tells outcomes, with the
	 * same bound on a host that keeps throwing: a pass stops at eight
	 * refusals and the next starts behind the last end it tried. A host
	 * without the hook is kept nothing.
	 */
	private _notifyForwardLegEnds(
		channel: Channel,
		options: { deferWrite?: boolean } = {}
	): void {
		const state = channel.getFullState();
		const records = state.forwardLegEnds;
		if (!records || records.size === 0) return;
		const channelId = channel.getChannelId();
		const peerPubkey = channelId && this.getPeerForChannel(channelId);
		if (!channelId || !peerPubkey) return;
		const callback = this.config.auxiliaryChannels?.onForwardLegResolved;
		if (!callback) {
			records.clear();
			return;
		}
		let delivered = 0;
		let refused = 0;
		let firstRefusal = '';
		const hex = channelId.toString('hex');
		const pending = [...records];
		const triedLast = this._forwardLegEndsTriedLast.get(channel);
		const start =
			triedLast === undefined
				? 0
				: pending.findIndex(([key]) => key === triedLast) + 1;
		this._forwardLegEndsTriedLast.delete(channel);
		for (let tried = 0; tried < pending.length; tried++) {
			const [key, end] = pending[(start + tried) % pending.length];
			const identity = `${hex}:${key}`;
			if (this._forwardLegEndsInFlight.has(identity)) continue;
			this._forwardLegEndsInFlight.add(identity);
			try {
				callback({
					...end,
					paymentHash: Buffer.from(end.paymentHash),
					incomingChannelId: Buffer.from(end.incomingChannelId),
					...(end.channelId ? { channelId: Buffer.from(end.channelId) } : {}),
					customRecords: new Map(end.customRecords),
					...(end.shortChannelId
						? { shortChannelId: Buffer.from(end.shortChannelId) }
						: {})
				});
				if (records.get(key) === end) {
					records.delete(key);
					delivered++;
				}
			} catch (error) {
				if (refused++ === 0) {
					firstRefusal = error instanceof Error ? error.message : String(error);
				}
			} finally {
				this._forwardLegEndsInFlight.delete(identity);
			}
			if (refused >= 8) {
				if (tried + 1 < pending.length) {
					this._forwardLegEndsTriedLast.set(channel, key);
				}
				break;
			}
		}
		if (refused > 0) {
			this.emitContained(
				'error',
				channelId,
				`Forward leg resolution callback failed (channel ${hex}): ${firstRefusal}; ${records.size} end(s) of forward legs of the channel are held undelivered`
			);
		}
		if (delivered > 0) {
			const write = (): void => {
				try {
					if (this.channels.get(hex) !== channel) return;
					this.persistence.persist({ channel, peerPubkey, channelId });
				} catch {
					// The removal rides the next write of the channel; a restart
					// before one tells the end again, as the contract allows.
				}
			};
			if (options.deferWrite === true) setImmediate(write);
			else write();
		}
	}

	/**
	 * Issue #2098, step 5: offer the host again, on a new block, every end
	 * of a forward leg its callback has not taken, as
	 * `_redeliverAuxiliaryResolutions` offers outcomes, within the same
	 * limit of passes per channel and interval.
	 */
	private _redeliverForwardLegEnds(now: number = Date.now()): void {
		if (!this.config.auxiliaryChannels?.onForwardLegResolved) return;
		for (const [hex, channel] of [...this.channels]) {
			const held = channel.getFullState().forwardLegEnds;
			if (!held || held.size === 0) {
				this._forwardLegDeliveryWindows.delete(hex);
				continue;
			}
			const window = this._forwardLegDeliveryWindows.get(hex);
			if (
				!window ||
				now - window.since >= ChannelManager.AUXILIARY_RETRY_INTERVAL_MS
			) {
				this._forwardLegDeliveryWindows.set(hex, { since: now, attempts: 1 });
			} else if (
				window.attempts >= ChannelManager.AUXILIARY_RETRY_ATTEMPTS_PER_INTERVAL
			) {
				continue;
			} else {
				window.attempts++;
			}
			this._notifyForwardLegEnds(channel);
		}
	}

	/**
	 * Issue #2098, step 5: keep, in an ordinary channel's row, the end on the
	 * chain of every HTLC of it that is a leg of a forward with an asset leg,
	 * once that end is for good (ChainMonitor.forwardLegChainEndings), and
	 * tell the host. The mark of the HTLC goes with the end, in one write; a
	 * write that fails leaves the mark, and the next block says it again.
	 * An asset channel keeps these with its chain endings
	 * (recordAuxiliaryChainEndings).
	 */
	private recordForwardLegChainEnds(channelIdHex: string): void {
		const channel = this.channels.get(channelIdHex);
		const monitor = this.monitors.get(channelIdHex);
		const peerPubkey = this.channelPeers.get(channelIdHex);
		if (!channel || !monitor || !peerPubkey) return;
		if (channel.getFullState().auxiliaryState !== undefined) return;
		const endings = monitor.forwardLegChainEndings();
		if (endings.length === 0) return;
		let recorded = false;
		for (const ending of endings) {
			recorded =
				channel.recordForwardLegChainEnd(
					ending.direction,
					ending.htlcId,
					ending.outcome
				) || recorded;
		}
		if (!recorded) return;
		if (
			this._persistCommitted(
				channel,
				peerPubkey,
				Buffer.from(channelIdHex, 'hex')
			)
		) {
			this._notifyForwardLegEnds(channel);
		}
	}

	private _persistBatch(ctx: IDispatchContext): boolean {
		const { channel, outbox } = ctx;
		let result: IChannelPersistResult | undefined;
		let thrown: string | undefined;
		const dispatchWrite = this._auxiliaryDispatchWrite;
		this._auxiliaryDispatchWrite = channel;
		try {
			result = this.persistence.persist({
				channel,
				peerPubkey: ctx.peerPubkey,
				channelId: channel.getChannelId() ?? channel.getTemporaryChannelId(),
				...(outbox ? { outbox } : {})
			});
		} catch (err) {
			// Escaping here would skip the fence below and the batch's
			// transition:blocked, leaving the next auto-sign free to cover the
			// update this batch withholds. A write without an outbox gates
			// nothing, so its throw still goes up.
			if (!outbox) throw err;
			thrown = err instanceof Error ? err.message : String(err);
		} finally {
			this._auxiliaryDispatchWrite = dispatchWrite;
		}
		if (outbox) {
			ctx.persisted = {
				committed: result?.committed === true,
				outboxIds: result?.outboxIds ?? [],
				frameSequence: result?.frameSequence
			};
			if (!ctx.persisted.committed) {
				channel.fforNoteStateWritten(false);
				this.persistFailed.add(channel.getChannelId()!.toString('hex'));
				ctx.sendsBlocked = true;
				if (ctx.progress) ctx.progress.sendsWithheld = true;
				// Recorded now rather than at the tail: a re-entrant listener
				// later in this batch can already auto-sign.
				if (ctx.channelIdHex) {
					this.sendsWithheldOnConnection.add(ctx.channelIdHex);
				}
				// Only after the fence: an error listener can re-enter and sign.
				if (thrown !== undefined) {
					this.emitContained(
						'error',
						channel.getChannelId(),
						`Channel state write threw: ${thrown}`
					);
				}
				return false;
			}
			this.persistFailed.delete(channel.getChannelId()!.toString('hex'));
		}
		// The channel learns that its state is on disk: what it still owed to
		// storage (an observed capability hold of a concurrent FFOR epoch) is
		// no longer owed.
		channel.fforNoteStateWritten(true);
		// The FFOR state this write made durable, captured HERE: a nested
		// dispatch may move the in-memory record before this batch's tail
		// announces anything.
		const durableId = channel.getChannelId();
		if (durableId) {
			this._fforDurableState.set(
				durableId.toString('hex'),
				channel.getFforEpoch()?.state ?? null
			);
		}
		// Only now is an outcome recorded by this batch on disk, and only
		// then is the host told of it.
		if (result?.committed === true) {
			this._notifyAuxiliaryResolutions(channel);
			this._notifyForwardLegEnds(channel);
			this._auxiliaryOpenRowCommitted(ctx);
		}
		return true;
	}

	// ─────────── Quorum durability barrier (Recovery 5.8, Phase 6) ───────────

	/**
	 * Should this batch's remainder be held behind the barrier?
	 *
	 * Two reasons, and the second is what preserves wire order. A batch is
	 * held when it carries a barrier-class message whose frame is not yet
	 * quorum durable; and a channel that is ALREADY holding messages holds
	 * everything after them too, barrier-class or not, because letting a later
	 * message overtake a held one would reorder the channel's wire stream.
	 */
	private _shouldHoldBatch(
		ctx: IDispatchContext,
		persistIndex: number
	): boolean {
		const barrier = this.config.durabilityBarrier;
		const { channelIdHex } = ctx;
		if (!barrier || !barrier.enforcing || !channelIdHex) return false;
		if (this.barrierQueues.has(channelIdHex)) return true;
		if (!this._carriesBarrierMessage(ctx.actions, persistIndex + 1)) {
			return false;
		}
		return !barrier.isReleased(ctx.persisted?.frameSequence ?? null);
	}

	/**
	 * A namespace that can never advance again must not take on a new
	 * commitment it can never record.
	 *
	 * Only opening is refused. Every other irreversible step is barrier-class
	 * and now refuses immediately with its own reason; funding_created,
	 * funding_signed and channel_ready are not, so an open would otherwise run
	 * to completion into a namespace with no future. Closing keeps working in
	 * both forms, cooperative and forced, because it is the only exit an
	 * operator has left.
	 */
	private _namespaceCannotRecordANewChannel(): boolean {
		const barrier = this.config.durabilityBarrier;
		return barrier?.enforcing === true && barrier.namespaceLost === true;
	}

	private _assertNamespaceCanRecordANewChannel(): void {
		if (this._namespaceCannotRecordANewChannel()) {
			throw new Error(NAMESPACE_LOST_REFUSAL);
		}
	}

	/**
	 * Is this action a send the quorum barrier gates?
	 *
	 * Two sources, because the gated set is two things. Most of spec 5.8's rows
	 * are whole message TYPES that are irreversible wherever they appear. The
	 * data-loss declaration is not: `error` is also BOLT 1's ordinary
	 * protocol-violation message, so that row is carried by a mark the producer
	 * sets on the action it means.
	 */
	private _isBarrierClass(action: ChannelAction): boolean {
		// Gated without being a send. Putting a funding output on chain is
		// irreversible in exactly the sense the barrier is about: the network
		// cannot be asked to forget a transaction, and a restore below the
		// frame that FIRST records the channel comes back not knowing it
		// exists. The v1 funder has no transaction inside the channel to mark,
		// so its authorization is its own action; the splice and v2 paths
		// already build a BROADCAST_TX and carry a mark on it instead. The mark
		// is opt-in because a force close is a BROADCAST_TX too and must never
		// be refusable.
		if (action.type === ChannelActionType.AUTHORIZE_FUNDING_BROADCAST) {
			return true;
		}
		if (action.type === ChannelActionType.BROADCAST_TX) {
			return action.fundingCritical === true;
		}
		if (action.type !== ChannelActionType.SEND_MESSAGE) return false;
		return (
			action.durabilityCritical === true ||
			QUORUM_BARRIER_MESSAGE_TYPES.has(action.messageType)
		);
	}

	/**
	 * Note that a suffix the barrier parked (or dropped) still owes the wire.
	 *
	 * Only sends count. A held suffix carries broadcasts and internal emits too,
	 * but no peer is waiting on those, and a caller asking whether its message
	 * left is asking about the socket.
	 */
	private _noteSendsHeld(
		progress: IActionDispatchProgress,
		actions: ChannelAction[],
		from: number
	): void {
		for (let index = Math.max(from, 0); index < actions.length; index++) {
			if (actions[index].type === ChannelActionType.SEND_MESSAGE) {
				progress.sendsHeld = true;
				return;
			}
		}
	}

	/**
	 * Is a tx_signatures for this channel one the peer has yet to be sent?
	 *
	 * The witness entry points ask after their own dispatch, because a repeat
	 * delivery is a no-op at the channel: the record already says our
	 * tx_signatures were released, so the second call produces no actions and no
	 * progress of its own. Reading that as a clean dispatch would tell a caller
	 * holding an obligation to the input's owner that it was discharged by bytes
	 * still sitting in the queue, which a refused release then drops.
	 *
	 * Public because a reader with no dispatch of its own asks it too: the
	 * channel records the release when it BUILDS the batch, so anything reading
	 * that record to decide whether the owner has been paid (issue #645) is
	 * asking this same question.
	 *
	 * A drop answers the same as a park, and has to: the queue is deleted on
	 * the way out, so a predicate reading only what is still parked calls a
	 * tx_signatures that was thrown away sent.
	 */
	txSignaturesStillHeld(channel: Channel): boolean {
		const channelIdHex = channel.getChannelId()?.toString('hex');
		if (!channelIdHex) return false;
		if (this.txSignaturesDropped.has(channelIdHex)) return true;
		const queue = this.barrierQueues.get(channelIdHex);
		if (!queue) return false;
		return queue.batches.some((batch) =>
			this._carriesTxSignatures(batch.actions, batch.from)
		);
	}

	/** Does the suffix from `from` put a tx_signatures on the wire? */
	private _carriesTxSignatures(
		actions: ChannelAction[],
		from: number
	): boolean {
		for (let index = Math.max(from, 0); index < actions.length; index++) {
			const action = actions[index];
			if (
				action.type === ChannelActionType.SEND_MESSAGE &&
				action.messageType === MessageType.TX_SIGNATURES
			) {
				return true;
			}
		}
		return false;
	}

	/** Does the suffix from `from` put a message the barrier gates on the wire? */
	private _carriesBarrierMessage(
		actions: ChannelAction[],
		from: number
	): boolean {
		for (let index = Math.max(from, 0); index < actions.length; index++) {
			if (this._isBarrierClass(actions[index])) return true;
		}
		return false;
	}

	/**
	 * Does this batch send a barrier-class message that no persist authorizes?
	 *
	 * Only ever true in quorum mode, and only for a batch whose first
	 * barrier-class send has no PERSIST_STATE before it. `persistIndex > first`
	 * counts as well: a persist AFTER the send did not authorize that send.
	 */
	private _lacksFrameAttribution(
		actions: ChannelAction[],
		persistIndex: number
	): boolean {
		const barrier = this.config.durabilityBarrier;
		if (!barrier || !barrier.enforcing) return false;
		const first = actions.findIndex((action) => this._isBarrierClass(action));
		if (first < 0) return false;
		return persistIndex < 0 || persistIndex > first;
	}

	/**
	 * Refuse a batch whose barrier-class message no frame authorizes.
	 *
	 * Same disposition a timed-out barrier already has, for the same reason:
	 * the WIRE half is dropped, and the rest of the batch still runs, because a
	 * suffix also carries the edge-triggered internal effects of state that is
	 * already on disk (handleRevokeAndAck sets forwardEmitted while BUILDING
	 * its actions, so an HTLC_FORWARDED dropped outright would leave that HTLC
	 * unforwarded until its CLTV). `transition:frozen` then has the node
	 * disconnect, so the channel reconciles through channel_reestablish rather
	 * than leaving the peer waiting on a message that will never come.
	 */
	private _refuseUnattributed(
		channelIdHex: string,
		peerPubkey: string,
		channel: Channel,
		actions: ChannelAction[]
	): void {
		this.runHeldSuffixWithoutSending(peerPubkey, channel, {
			actions,
			from: 0,
			frameSequence: null,
			requiresDurability: true,
			outboxIds: []
		});
		this.emit(
			'transition:frozen',
			peerPubkey,
			channelIdHex,
			'missing-frame',
			1
		);
		this.emit(
			'error',
			channel.getChannelId(),
			'durability barrier: a batch carrying a quorum-gated message has no ' +
				'PERSIST_STATE naming the frame that authorized it, so nothing was sent'
		);
	}

	/** Park a held suffix and arm its release. */
	private _holdBatch(
		channelIdHex: string,
		peerPubkey: string,
		channel: Channel,
		held: IHeldBatch
	): void {
		const existing = this.barrierQueues.get(channelIdHex);
		if (existing) {
			existing.batches.push(held);
			return;
		}
		const queue: IBarrierQueue = {
			peerPubkey,
			channel,
			batches: [held]
		};
		this.barrierQueues.set(channelIdHex, queue);
		this.emit('transition:held', peerPubkey, channelIdHex, held.frameSequence);
		void this._awaitRelease(channelIdHex, queue).catch((error) => {
			// The loop is deliberately not awaited by anything. An escaping
			// rejection would be an unhandled promise AND a channel wedged with
			// its queue still installed, so it is caught and the queue cleared.
			if (this.barrierQueues.get(channelIdHex) === queue) {
				this.barrierQueues.delete(channelIdHex);
			}
			this.emit(
				'error',
				channel.getChannelId(),
				`durability barrier release failed: ${
					error instanceof Error ? error.message : String(error)
				}`
			);
		});
	}

	/**
	 * Wait out the barrier for a channel's held batches, then drain them in
	 * order. Batches queued while this is waiting are picked up by the same
	 * drain, so a channel never runs two releases at once.
	 */
	private async _awaitRelease(
		channelIdHex: string,
		queue: IBarrierQueue
	): Promise<void> {
		const barrier = this.config.durabilityBarrier;
		if (!barrier) return;
		while (this.barrierQueues.get(channelIdHex) === queue) {
			const next = queue.batches[0];
			if (!next) {
				this.barrierQueues.delete(channelIdHex);
				return;
			}
			if (next.requiresDurability) {
				const outcome = await barrier.whenReleased(next.frameSequence);
				// The queue may have been discarded while we waited: a disconnect
				// rolls channel state backward under it, so what is parked here no
				// longer describes the channel.
				if (this.barrierQueues.get(channelIdHex) !== queue) return;
				if (!outcome.released) {
					this._discardHeld(channelIdHex, queue, outcome.reason);
					return;
				}
			}
			queue.batches.shift();
			try {
				this._dispatchHeld(queue, next);
			} catch (error) {
				// The batch was PARTIALLY dispatched. Draining on would let a
				// later batch reach the peer with its predecessor missing, so
				// the whole queue stops here.
				this._abandonAfterPartialDispatch(channelIdHex, queue, error);
				return;
			}
		}
	}

	/**
	 * A released batch threw partway through dispatch.
	 *
	 * `_dispatchActions` runs sends, broadcasts and the re-entrant emits in one
	 * sequential pass, and any of the listeners on those emits can throw back
	 * into it. When one does, an unknown prefix of the batch is already on the
	 * socket and the rest never will be, so this channel's wire stream is
	 * truncated at a point nobody can name. Everything still queued behind it
	 * MUST NOT go out: a later batch describes a transition whose predecessor
	 * the peer never saw, which is exactly the inversion the whole-suffix queue
	 * exists to prevent. So the queue is torn down and the stranded batches run
	 * for their internal effects only. Reestablish is the only reliable
	 * boundary after an uncertain partial send, and it is also why the partial
	 * batch is NOT retried on the live connection: some of its bytes may
	 * already have arrived.
	 *
	 * Its OWN event, not `transition:frozen`. A freeze means durability was
	 * refused and the node exempts a fenced writer from the disconnect, because
	 * a fence is already tearing the transport down. Here nothing else tears
	 * anything down and the remedy is unconditional, so conflating the two
	 * would leave a truncated stream on a live connection.
	 */
	private _abandonAfterPartialDispatch(
		channelIdHex: string,
		queue: IBarrierQueue,
		error: unknown
	): void {
		if (this.barrierQueues.get(channelIdHex) === queue) {
			this.barrierQueues.delete(channelIdHex);
		}
		const stranded = queue.batches;
		queue.batches = [];
		for (const batch of stranded) {
			this.runHeldSuffixWithoutSending(queue.peerPubkey, queue.channel, batch);
		}
		this.emit(
			'transition:dispatch-failed',
			queue.peerPubkey,
			channelIdHex,
			error instanceof Error ? error.message : String(error),
			stranded.length + 1
		);
	}

	/**
	 * A refused barrier. The messages are NOT sent, now or later: a timeout is
	 * not permission, and a fenced writer must never speak again.
	 *
	 * The held bytes are dropped rather than kept, which matches what a failed
	 * persist already does. Anything retransmittable is in the outbox and
	 * comes back through the reestablish path; anything that is not is
	 * reproduced by the reestablish rules or is a negotiation that will simply
	 * restart. `transition:frozen` is deliberately its OWN event rather than a
	 * reuse of `transition:blocked`: the state here DID commit, so none of the
	 * blocked path's rollback bookkeeping applies, and conflating the two
	 * would make an operator read a durability stall as a storage failure.
	 */
	private _discardHeld(
		channelIdHex: string,
		queue: IBarrierQueue,
		reason: string
	): void {
		this.barrierQueues.delete(channelIdHex);
		const dropped = queue.batches;
		queue.batches = [];
		// The WIRE half is dropped. The rest of the batch is not, and that
		// distinction is fund-critical: a held suffix also carries the
		// EDGE-TRIGGERED internal effects of the state its persist already
		// committed. handleRevokeAndAck sets htlc.forwardEmitted = true while
		// BUILDING its actions, and that flag is on disk by the time the
		// barrier is asked, so an HTLC_FORWARDED dropped here is never emitted
		// again by any later commitment round: the inbound HTLC would sit
		// unforwarded and unsettled until its CLTV. Running the suffix with
		// sends suppressed is exactly the disposition a failed persist already
		// has, and it costs nothing, since nothing reaches the peer either way.
		for (const batch of dropped) {
			this.runHeldSuffixWithoutSending(queue.peerPubkey, queue.channel, batch);
		}
		this.emit(
			'transition:frozen',
			queue.peerPubkey,
			channelIdHex,
			reason,
			dropped.length
		);
	}

	/**
	 * Run a held suffix for its internal effects only, with every SEND_MESSAGE,
	 * BROADCAST_TX and FORCE_CLOSE suppressed.
	 *
	 * This reuses the failed-persist suppression already built into
	 * _dispatchActions rather than inventing a second notion of "do everything
	 * except talk to the peer".
	 */
	private runHeldSuffixWithoutSending(
		peerPubkey: string,
		channel: Channel,
		held: IHeldBatch
	): void {
		const channelIdHex = channel.getChannelId()?.toString('hex') ?? null;
		// A tx_signatures suppressed here is not late, it is gone: nothing
		// re-sends it on this connection. The channel recorded the release while
		// it BUILT the batch, so a caller reading that record to decide whether
		// the input's owner has been paid must keep reading it as unsent until a
		// retransmission puts one on the wire (issue #645).
		if (channelIdHex && this._carriesTxSignatures(held.actions, held.from)) {
			this.txSignaturesDropped.add(channelIdHex);
		}
		// Contained on both edges so the pair is always balanced: a listener
		// that throws out of `begin` would otherwise leave every listener that
		// already ran holding an open transition that never closes.
		this.emitContained('transition:begin', channelIdHex);
		try {
			this._dispatchActions({
				peerPubkey,
				channel,
				actions: held.actions,
				outbox: null,
				persisted: null,
				channelIdHex,
				startIndex: held.from,
				persistAlreadySeen: true,
				sendsBlocked: true,
				holdable: false
			});
		} catch {
			// One batch's internal effects failing must not strand the rest.
		} finally {
			this.emitContained('transition:end', channelIdHex);
		}
	}

	/** Run a released suffix through the ordinary dispatch path. */
	private _dispatchHeld(queue: IBarrierQueue, held: IHeldBatch): void {
		const channelIdHex = queue.channel.getChannelId()?.toString('hex') ?? null;
		const progress: IActionDispatchProgress = {
			...newDispatchProgress(),
			index: held.from,
			completedIndex: held.from - 1
		};
		// Same bracket a live batch runs in, so a monitor change caused by the
		// released actions still rides its channel's transition instead of
		// committing as a frame of its own.
		this.emitContained('transition:begin', channelIdHex);
		try {
			this._dispatchActions({
				peerPubkey: queue.peerPubkey,
				channel: queue.channel,
				actions: held.actions,
				outbox: null,
				persisted: null,
				channelIdHex,
				startIndex: held.from,
				persistAlreadySeen: true,
				sendsBlocked: false,
				holdable: false,
				progress
			});
		} catch (error) {
			// The action at progress.index threw and everything after it is
			// untouched. Those actions still owe their committed edge-triggered
			// effects, the same reason a refusal runs what it drops: an
			// HTLC_FORWARDED skipped here is never emitted again, because
			// forwardEmitted was set while the batch was BUILT and is already on
			// disk. So the tail runs with sends suppressed before the error goes
			// up to abandon the queue.
			this.runHeldSuffixWithoutSending(queue.peerPubkey, queue.channel, {
				...held,
				from: progress.index + 1
			});
			throw error;
		} finally {
			this.emitContained('transition:end', channelIdHex);
		}
		// Marked sent only now that the bytes are actually on the socket. A
		// row reading sent_unacked while its message is still parked would make
		// restart reestablish accounting believe the peer had seen it.
		if (held.outboxIds.length) this.emit('outbox:sent', held.outboxIds);
	}

	/** Channel ids currently holding messages behind the barrier. */
	channelsAwaitingDurability(): Set<string> {
		return new Set(this.barrierQueues.keys());
	}

	/**
	 * Ask again for an authorization a restart lost, for one channel.
	 *
	 * Returns whether a request was dispatched. Callers use that to keep one
	 * outstanding request per transaction rather than minting a fresh frame on
	 * every block while the first one is still waiting on the quorum.
	 */
	reauthorizeFundingBroadcast(channelId: Buffer): boolean {
		return this._dispatchReauthorization(channelId, (channel) =>
			channel.buildFundingReauthorizationActions()
		);
	}

	/** The splice equivalent, for a fully signed splice resumed at startup. */
	reauthorizeSpliceBroadcast(channelId: Buffer): boolean {
		return this._dispatchReauthorization(channelId, (channel) =>
			channel.buildSpliceRebroadcastActions()
		);
	}

	private _dispatchReauthorization(
		channelId: Buffer,
		build: (channel: Channel) => ChannelAction[]
	): boolean {
		const idHex = channelId.toString('hex');
		const channel = this.channels.get(idHex);
		if (!channel) return false;
		const peerPubkey = this.channelPeers.get(idHex);
		if (!peerPubkey) return false;
		const actions = build(channel);
		if (actions.length === 0) return false;
		this.processActions(peerPubkey, channel, actions);
		return true;
	}

	/**
	 * Unhook a channel's barrier queue because it is force closing, and hand
	 * the caller what was parked. PURE, in the only sense that matters here:
	 * it dispatches nothing and emits nothing.
	 *
	 * That is the whole point of the split. This runs between a force-close
	 * plan being made and being applied, and a plan is a decision about the
	 * state that existed when it was planned. Anything with a callback in it
	 * (a dispatched action, an emitted event) opens a window in that gap:
	 * a listener that throws leaves the queue deleted and the close never
	 * applied, and one that synchronously re-enters this manager moves the
	 * channel out from under a commitment already built against it. Node
	 * emits synchronously, so both are ordinary control flow, not races.
	 *
	 * Removing the queue also retires the release loop, whose own guard stops
	 * it from dispatching into a queue this has replaced.
	 */
	private _detachQueueForTerminalClose(channelIdHex: string): {
		peerPubkey: string;
		channel: Channel;
		batches: IHeldBatch[];
	} | null {
		const queue = this.barrierQueues.get(channelIdHex);
		if (!queue) return null;
		this.barrierQueues.delete(channelIdHex);
		const batches = queue.batches;
		queue.batches = [];
		return { peerPubkey: queue.peerPubkey, channel: queue.channel, batches };
	}

	/**
	 * Settle what the detached queue still owed, AFTER the close is on its way.
	 *
	 * Everything parked runs for its committed edge-triggered effects only and
	 * its wire half is abandoned permanently: once the commitment is on chain
	 * the off-chain stream is over, and releasing an older message after it
	 * would describe a channel that no longer exists.
	 *
	 * Every observer failure is contained. By the time this runs the
	 * commitment has been authorized and dispatched, so an exception escaping
	 * a diagnostic listener could only undo bookkeeping for a close that has
	 * already happened. Re-entrancy is answered the same way, by ordering: a
	 * listener that comes back into this channel now meets a FORCE_CLOSED one
	 * and is declined on its own merits, rather than editing the state a plan
	 * was built from.
	 *
	 * Its OWN event, because this is neither a durability refusal nor a
	 * dispatch failure: nothing went wrong, an operator asked for the exit.
	 */
	private _settleDetachedQueueAfterTerminalClose(
		channelIdHex: string,
		detached: {
			peerPubkey: string;
			channel: Channel;
			batches: IHeldBatch[];
		} | null
	): void {
		if (!detached) return;
		for (const batch of detached.batches) {
			try {
				this.runHeldSuffixWithoutSending(
					detached.peerPubkey,
					detached.channel,
					batch
				);
			} catch {
				// One batch's observers must not strand the rest, and none of
				// them may reach back out past a close that is already done.
			}
		}
		this.emitContained(
			'transition:terminal-override',
			detached.peerPubkey,
			channelIdHex,
			detached.batches.length
		);
	}

	/**
	 * Emit watchtower:backup for each revoked commitment. A listener throws
	 * when the backup did not reach durable storage, and the channel then
	 * keeps that tx as owed, so the next revoke_and_ack or restore retries it.
	 */
	private _handOffRevokedCommitments(
		channelId: Buffer,
		peerPubkey: string,
		channel: Channel,
		revoked: Array<{ perCommitmentSecret: Buffer; tx: Buffer }>
	): void {
		for (const { perCommitmentSecret, tx } of revoked) {
			try {
				this.emit(
					'watchtower:backup',
					channelId,
					peerPubkey,
					perCommitmentSecret,
					tx
				);
			} catch {
				channel.oweWatchtowerBackup(perCommitmentSecret, tx);
			}
		}
	}

	/**
	 * emit, for the terminal teardown paths, where a throwing listener must
	 * not propagate. Everything these announce has already happened.
	 */
	private emitContained<K extends keyof ChannelManagerEvents & string>(
		event: K,
		...args: Parameters<ChannelManagerEvents[K]>
	): void {
		try {
			this.emit(event, ...args);
		} catch {
			// Contained deliberately: see the callers.
		}
	}

	/**
	 * Dispatch the terminal force-close batch.
	 *
	 * Deliberately not processActions. Everything that path adds is for cases
	 * this batch does not have: it carries no persist, nothing in it is
	 * barrier-class, and its queue has just been detached, so there is nothing
	 * to attribute, hold or park. The direct path also keeps the terminal send
	 * independent from ordinary batch bookkeeping. The transition pair is
	 * emitted for the same listeners, contained on both edges so it stays
	 * balanced whatever an observer does.
	 */
	private _dispatchTerminalForceClose(
		peerPubkey: string,
		channel: Channel,
		actions: ChannelAction[]
	): void {
		if (this.config.nodePrivateKey) {
			if (!this.localNodeIdCache) {
				this.localNodeIdCache = getPublicKey(this.config.nodePrivateKey);
			}
			channel.setLocalNodeIdLower(
				Buffer.compare(this.localNodeIdCache, Buffer.from(peerPubkey, 'hex')) <
					0
			);
		}
		// Staged for a batch that is not happening now: a supersede belongs to
		// the transition that staged it, and this one deletes nothing.
		this._pendingOutboxSupersede = null;
		const channelIdHex = channel.getChannelId()?.toString('hex') ?? null;
		this.emitContained('transition:begin', channelIdHex);
		try {
			this._dispatchActions({
				peerPubkey,
				channel,
				actions,
				outbox: null,
				persisted: null,
				channelIdHex,
				startIndex: 0,
				persistAlreadySeen: false,
				sendsBlocked: false,
				holdable: false
			});
		} finally {
			this.emitContained('transition:end', channelIdHex);
		}
	}

	/**
	 * Drop everything held for a channel. Called on disconnect, where
	 * markForReestablish rolls uncommitted updates back, deletes uncommitted
	 * received HTLCs and resets the splice driver: held messages describe the
	 * view BEFORE that rollback, so flushing them would put a description of
	 * state the channel no longer has onto the wire.
	 */
	private purgeBarrierQueue(channelIdHex: string): void {
		const queue = this.barrierQueues.get(channelIdHex);
		if (!queue) return;
		this.barrierQueues.delete(channelIdHex);
		const dropped = queue.batches;
		queue.batches = [];
		// Same rule as a refusal: the wire half goes, the internal effects do
		// not. Called BEFORE markForReestablish, so a committed received HTLC
		// still forwards; the rollback only discards UNcommitted updates, which
		// were never going to forward anyway.
		for (const batch of dropped) {
			this.runHeldSuffixWithoutSending(queue.peerPubkey, queue.channel, batch);
		}
	}

	/**
	 * Hold the asset side of a revoked commitment that is on the chain, read
	 * back from the store of revoked views when it had left memory. Without
	 * it the outputs of that commitment that carry units are not found, and
	 * only the others are punished: said as an error naming the channel and
	 * the commitment.
	 */
	private holdRevokedAuxiliaryView(
		channelIdHex: string,
		state: IChannelState,
		commitmentNumber: bigint
	): void {
		let cause = '';
		let held = false;
		try {
			held = holdAuxiliaryRevokedView(
				state,
				commitmentNumber,
				() =>
					this.config.loadAuxiliaryRevokedCommitment?.(
						channelIdHex,
						commitmentNumber
					)
			);
		} catch (error) {
			cause = `: ${(error as Error).message}`;
		}
		if (held) return;
		this.emitContained(
			'error',
			Buffer.from(channelIdHex, 'hex'),
			`The asset side of revoked commitment ${commitmentNumber} is not held, so its outputs that carry units cannot be punished (channel ${channelIdHex})${cause}`
		);
	}

	/**
	 * Whether a transaction a monitor is about to have broadcast is a sweep
	 * of units it signed, or a funded spend of an HTLC output without units,
	 * by whichever path it was built. The monitor marks it as offered, so it
	 * stays in the row, which is stored ahead of the broadcast. Always false
	 * for a channel without asset state.
	 */
	private offersAuxiliarySweep(channelId: Buffer, tx: Buffer): boolean {
		const monitor = this.monitors.get(channelId.toString('hex'));
		return (
			!!monitor &&
			typeof monitor.offerAuxiliarySweep === 'function' &&
			monitor.offerAuxiliarySweep(tx)
		);
	}

	/**
	 * Broadcast a spend of an output of an asset channel (a sweep of its
	 * units, or a spend funded from the fee coins, of an HTLC output with
	 * units or without), once the monitor row that holds it is stored.
	 * Until then it is held, said as an error naming the channel, and
	 * released on a later block.
	 */
	private broadcastAuxiliarySpend(channelId: Buffer, tx: Buffer): void {
		const channelIdHex = channelId.toString('hex');
		// The monitor as it is now is announced first, so that the answer is
		// about the row that holds this spend's asset side.
		const monitor = this.monitors.get(channelIdHex);
		if (monitor) this.emit('monitor:updated', channelIdHex, monitor);
		if (this.config.isMonitorPersisted?.(channelIdHex) === true) {
			this.emit('broadcast:tx', tx);
			return;
		}
		// One spend for each output: a later spend of the same output is a
		// raise of the earlier one, which it replaces. A channel full of HTLCs
		// on the chain holds a spend of every one of them, so no count bounds
		// the list but the outputs of the channel.
		const held =
			this.auxiliarySpendsHeld.get(channelIdHex) ?? new Map<string, Buffer>();
		const output = heldSpendOutput(tx);
		held.delete(output);
		held.set(output, Buffer.from(tx));
		this.auxiliarySpendsHeld.set(channelIdHex, held);
		this.emitContained(
			'error',
			channelId,
			`A spend of an output of an asset channel waits for its monitor to be stored (channel ${channelIdHex})`
		);
	}

	/** Release the held spends of a channel whose monitor row is now stored. */
	private releaseHeldAuxiliarySpends(channelIdHex: string): void {
		const held = this.auxiliarySpendsHeld.get(channelIdHex);
		if (!held || this.config.isMonitorPersisted?.(channelIdHex) !== true) {
			return;
		}
		this.auxiliarySpendsHeld.delete(channelIdHex);
		for (const tx of held.values()) this.emit('broadcast:tx', tx);
	}

	/** Fee actions of the fee pool being worked on, one at a time each. */
	private fixedOutputFeesBusy = new Set<string>();
	/**
	 * Issue #2098, step 6: the node forwards asset HTLCs and keeps fee coins
	 * for its spends with a deadline (setFixedOutputFeeReserve).
	 */
	private fixedOutputFeeReserve = false;
	/** The deadlines of forwards' outgoing timeouts, by channel (setOfferedHtlcDeadlines). */
	private offeredHtlcDeadlines = new Map<string, ReadonlyMap<bigint, number>>();

	/**
	 * Issue #2098, step 6: the node forwards asset HTLCs and keeps fee coins
	 * for the spends of its asset channels' outputs that have a deadline. A
	 * spend without a deadline then asks for its fee input only shortly
	 * before it can confirm, and is funded only from coins beyond those the
	 * spends with a deadline need. Off, a node funds its spends as before.
	 */
	setFixedOutputFeeReserve(on: boolean): void {
		this.fixedOutputFeeReserve = on;
		for (const [idHex, monitor] of this.monitors) {
			this.applyFixedOutputFeeRules(idHex, monitor);
		}
	}

	/**
	 * Issue #2098, step 6: the heights by which the timeouts of the outgoing
	 * HTLCs of forwards have to confirm, by outgoing channel and HTLC id, in
	 * place of those given before. The node gives them on each block before
	 * the monitors look at the chain, and after a start; a monitor made
	 * later takes those of its channel.
	 */
	setOfferedHtlcDeadlines(
		byChannel: ReadonlyMap<string, ReadonlyMap<bigint, number>>
	): void {
		this.offeredHtlcDeadlines = new Map(byChannel);
		for (const [idHex, monitor] of this.monitors) {
			this.applyFixedOutputFeeRules(idHex, monitor);
		}
	}

	/**
	 * A monitor made since the last block has been told of none, and would
	 * date a claim it sends at a mempool sighting of the close from height
	 * 0, which makes the claim due a raise at the next block. Give a monitor
	 * that has classified nothing yet the tip: one still WATCHING takes
	 * nothing from a block but its height.
	 */
	private startMonitorAtTip(monitor: ChainMonitor): void {
		if (
			this._currentBlockHeight > 0 &&
			typeof monitor.getState === 'function' &&
			monitor.getState() === MonitorState.WATCHING
		) {
			monitor.handleNewBlock(this._currentBlockHeight);
		}
	}

	/** Give a monitor this node's rules for the fee coins of its spends. */
	private applyFixedOutputFeeRules(idHex: string, monitor: ChainMonitor): void {
		monitor.keepDeadlineFeeCoins?.(this.fixedOutputFeeReserve);
		monitor.deferRaises?.(this._spendCheck !== undefined);
		monitor.setOfferedHtlcDeadlines?.(
			this.offeredHtlcDeadlines.get(idHex) ?? new Map()
		);
	}

	/**
	 * What the node's fee coins have to cover now (issue #2098, step 6): the
	 * spends with a deadline it may have to fund. Each asset HTLC of a
	 * channel of the fixed mode whose commitment has not confirmed on the
	 * chain counts one, open or being removed; for a channel whose
	 * commitment has, each output whose spend has a deadline and no fee
	 * input yet counts one (ChainMonitor.fixedOutputFeeNeeds). `revoked` is
	 * how many of those are penalties of a revoked commitment.
	 */
	fixedOutputFeeNeed(): { spends: number; revoked: number } {
		const need = { spends: 0, revoked: 0 };
		const counted = new Set<string>();
		for (const [idHex, monitor] of this.monitors) {
			if (typeof monitor.isCommitmentConfirmed !== 'function') continue;
			if (!monitor.isCommitmentConfirmed()) continue;
			const needs = monitor.fixedOutputFeeNeeds?.();
			if (!needs) continue;
			counted.add(idHex);
			need.spends += needs.spends;
			need.revoked += needs.revoked;
		}
		for (const channel of this.channels.values()) {
			const state = channel.getFullState();
			if (
				state.auxiliaryState === undefined ||
				!isFixedAssetHtlcChannel(state.channelType) ||
				state.state === ChannelState.CLOSED
			) {
				continue;
			}
			if (state.channelId && counted.has(state.channelId.toString('hex'))) {
				continue;
			}
			need.spends += state.htlcs.size;
		}
		return need;
	}

	/**
	 * Issue #2098, step 6: whether a spend of an asset channel's output is
	 * being given fee coins now, or asked for them and waits for the pool
	 * (a wait whose remedy is `wait`, such as a split on its way). A spend
	 * that leaves the coins kept for the spends with a deadline alone
	 * (FEE_KEPT_FOR_DEADLINES), and one whose wait is for the operator or
	 * past its deadline, does not make the node's preparation wait.
	 */
	fixedOutputFeesWaiting(): boolean {
		if (this.fixedOutputFeesBusy.size > 0) return true;
		// An asset channel's raise waiting for its spend check: made in the
		// block, it would be busy already.
		for (const idHex of this._raisesPending.keys()) {
			const monitor = this.monitors.get(idHex);
			if (
				typeof monitor?.getChannelState === 'function' &&
				monitor.getChannelState().auxiliaryState !== undefined
			) {
				return true;
			}
		}
		for (const monitor of this.monitors.values()) {
			for (const output of monitor.getTrackedOutputs?.() ?? []) {
				const wait = output.auxiliaryFeeWait;
				if (
					wait &&
					wait.remedy === 'wait' &&
					wait.code !== 'FEE_KEPT_FOR_DEADLINES' &&
					output.status !== OutputStatus.SPEND_CONFIRMED &&
					output.status !== OutputStatus.IRREVOCABLY_RESOLVED
				) {
					return true;
				}
			}
		}
		return false;
	}

	/**
	 * Whether a spend without a deadline may ask for fee coins now, on a
	 * node that keeps them for its spends with a deadline: the coins ready
	 * still pay for every such spend once this one took its own. A pool
	 * whose status says too little to tell is asked, as before.
	 */
	private fixedOutputFeeReserveAllows(feeRatePerVbyte: number): boolean {
		let status: ReturnType<
			NonNullable<IFundingProvider['getFixedOutputFeeStatus']>
		>;
		try {
			status = this.fundingProvider?.getFixedOutputFeeStatus?.();
		} catch {
			return true;
		}
		if (
			!status ||
			status.available !== true ||
			!status.policy ||
			!status.feeCoins.readyCoinSatoshis
		) {
			return true;
		}
		return noDeadlineSpendMayAsk({
			readyCoins: status.feeCoins.readyCoinSatoshis,
			ratePerVbyte: feeRatePerVbyte,
			capSatoshis: status.policy.maxFeeSatoshis,
			need: this.fixedOutputFeeNeed().spends
		});
	}
	/** The fee actions whose retirement the wallet is being asked for now. */
	private fixedOutputFeesRetiring = new Set<string>();
	/** What was last said about a fee action, so that it is said once. */
	private fixedOutputFeesSaid = new Map<string, string>();
	/** Channels whose open fee actions were looked through since the start. */
	private fixedOutputFeesReconciled = new Set<string>();
	/** The wallet is being asked to take the fee pool's free coins back. */
	private fixedOutputFeeCoinsReleasing = false;

	/**
	 * Bring the fee of a spend of an asset channel whose outputs are fixed:
	 * a second-level HTLC transaction, or a claim that cannot pay for
	 * itself. The fee pool is asked for inputs under the identity of the
	 * output spent; they are attached with no output added; the monitor has
	 * the provider make the asset side of that very transaction and keeps
	 * it; and only once the monitor is stored does the transaction leave.
	 * A pool that cannot give inputs yet is asked again on every block: the
	 * wait is kept on the output for a host to show, and said once per
	 * reason. A raise that cannot be had leaves the spend as it was.
	 */
	private async handleFixedOutputFee(
		channelId: Buffer,
		action: IFeeBumpAndBroadcastChainAction
	): Promise<void> {
		const channelIdHex = channelId.toString('hex');
		const monitor = this.monitors.get(channelIdHex);
		const spent = action.fixedOutput;
		if (
			!monitor ||
			!spent ||
			typeof monitor.fundFixedOutputSpend !== 'function'
		) {
			return;
		}
		const feeActionId = fixedOutputHtlcFeeActionId(
			channelId,
			spent.txid,
			spent.outputIndex
		);
		if (this.fixedOutputFeesBusy.has(feeActionId)) return;
		const present = bitcoin.Transaction.fromBuffer(action.tx);
		const replaced = present.ins.slice(1).map((input) => ({
			txid: Buffer.from(input.hash).reverse().toString('hex'),
			vout: input.index,
			sequence: input.sequence
		}));
		const say = (key: string, message: string): void => {
			if (this.fixedOutputFeesSaid.get(feeActionId) === key) return;
			this.fixedOutputFeesSaid.set(feeActionId, key);
			this.emitContained('error', channelId, message);
		};
		const waits = (
			code: string,
			remedy: string | undefined,
			message: string
		): void => {
			if (replaced.length > 0) {
				// A raise that cannot be had: the spend as it is goes out again.
				say(
					`raise:${code}`,
					`The fee of the spend of output ${spent.txid}:${spent.outputIndex} of an asset channel could not be raised (${code}): ${message} (channel ${channelIdHex})`
				);
				this.broadcastAuxiliarySpend(channelId, action.tx);
				return;
			}

			// Waiting is no remedy once it cannot make the deadline, and the
			// node says so once.
			const late =
				remedy === 'wait' &&
				spent.deadlineHeight !== undefined &&
				!fixedOutputFeeWaitMakesDeadline(
					this._currentBlockHeight,
					spent.deadlineHeight
				);
			monitor.noteFixedOutputFeeWait(
				spent.txid,
				spent.outputIndex,
				{
					code,
					remedy: late ? 'none' : remedy,
					message: late
						? `${message} (the deadline at height ${spent.deadlineHeight} was reached while it waited)`
						: message
				},
				this._currentBlockHeight
			);

			this.emit('monitor:updated', channelIdHex, monitor);
			if (late) {
				// A timeout of an HTLC this node offered has a deadline only as
				// a forward's outgoing leg (step 6 of #2098): the peer can take
				// that output only with the preimage, and what is at stake is
				// the incoming leg, which goes to the chain at its own deadline
				// when the timeout is not deep enough by then.
				const timeout =
					monitor
						.getTrackedOutputs?.()
						.find(
							(output) =>
								output.txid === spent.txid &&
								output.outputIndex === spent.outputIndex
						)?.outputType === OutputType.OFFERED_HTLC;
				say(
					`late:${code}`,
					timeout
						? `The timeout of output ${spent.txid}:${spent.outputIndex} of an asset channel, the outgoing leg of a forward, still has no fee input (${code}) and its deadline at height ${spent.deadlineHeight} was reached: the forward's incoming channel goes to the chain if the timeout is not 6 blocks deep by the incoming HTLC's own deadline. The spend goes out as soon as a fee input is there.`
						: `The spend of output ${spent.txid}:${spent.outputIndex} of an asset channel still has no fee input (${code}) and its deadline at height ${spent.deadlineHeight} was reached: the peer can now take the output back. The spend goes out as soon as a fee input is there.`
				);
				return;
			}
			say(
				code,
				`The spend of output ${spent.txid}:${spent.outputIndex} of an asset channel waits for a fee input (${code}): ${message} (channel ${channelIdHex})`
			);
		};
		const fp = this.fundingProvider;
		if (!fp?.selectFeeBumpInputs) {
			waits(
				'FEE_WALLET_UNAVAILABLE',
				'operator',
				'the node has no wallet that prepares fee inputs'
			);
			return;
		}
		// Issue #2098, step 6: on a node that keeps fee coins for its spends
		// with a deadline, a spend without one is first funded only while the
		// coins ready would still pay for each of those once it took its own.
		if (
			replaced.length === 0 &&
			this.fixedOutputFeeReserve &&
			monitor.fixedOutputSpendYieldsToDeadlines?.(
				spent.txid,
				spent.outputIndex
			) === true &&
			!this.fixedOutputFeeReserveAllows(action.feeratePerVbyte)
		) {
			waits(
				'FEE_KEPT_FOR_DEADLINES',
				'wait',
				'the fee coins ready are kept for the spends that have a deadline until more are prepared'
			);
			return;
		}
		this.fixedOutputFeesBusy.add(feeActionId);
		try {
			// The fee the spend has to pay for itself: the pool adds what its
			// own inputs cost. A spend this node has yet to sign is counted
			// with the witness it will get.
			const own = new bitcoin.Transaction();
			own.version = present.version;
			own.locktime = present.locktime;
			own.addInput(
				Buffer.from(present.ins[0].hash),
				present.ins[0].index,
				present.ins[0].sequence
			);
			for (const out of present.outs) own.addOutput(out.script, out.value);
			const signed = present.ins[0].witness.length > 0;
			if (signed) own.setWitness(0, present.ins[0].witness);
			// A spend that is signed only with its inputs is counted at the
			// size its monitor says it will have: its witness, and the output
			// script the provider puts in place of the destination. A flat
			// allowance for the witness fell short of the penalty of a
			// balance output by 15 vbytes.
			const measured = signed
				? undefined
				: monitor.fixedOutputSpendVbytes?.(
						spent.txid,
						spent.outputIndex,
						action.feeratePerVbyte
				  );
			const ownVbytes = measured ?? own.virtualSize() + (signed ? 0 : 56);
			const select = fp.selectFeeBumpInputs.bind(fp);
			const ask = (named: boolean): ReturnType<typeof select> =>
				select(
					BigInt(Math.ceil(ownVbytes * action.feeratePerVbyte)),
					satPerVbyteToSatPerKw(action.feeratePerVbyte),
					{
						fixedOutputs: true,
						feeActionId,
						// Near its deadline a spend may take a coin of the pool's
						// own split before the split has confirmed.
						confirmedOnly: !(
							spent.deadlineHeight !== undefined &&
							spent.deadlineHeight - this._currentBlockHeight <=
								FIXED_OUTPUT_FEE_TIMING.unconfirmedCoinBlocks
						),
						...(this._currentBlockHeight > 0
							? { blockHeight: this._currentBlockHeight }
							: {}),
						...(spent.deadlineHeight !== undefined
							? { deadlineHeight: spent.deadlineHeight }
							: {}),
						...(replaced.length > 0
							? {
									...(named ? { replacementInputs: replaced } : {}),
									replacedTxid: present.getId()
							  }
							: {})
					}
				);
			// A raise refused for good, of an action that is not over: the fee
			// coins the spend held names are no longer the action's to name.
			// The pool is asked once more without them. It serves the raise with
			// the coins the action holds, or with others, and the spend made of
			// them still replaces the one held, through the output both spend.
			// The request still names the spend held, so that the new one pays
			// what it paid with the relay rate on its own size over that.
			const selected = await ask(true).catch((error: unknown) => {
				const refused = error as { code?: unknown; remedy?: unknown };
				if (
					replaced.length === 0 ||
					refused.remedy !== 'none' ||
					refused.code === 'FEE_ACTION_RETIRED'
				)
					throw error;
				return ask(false);
			});
			const feeInputs = selected.inputs.map((input) => {
				const previous = bitcoin.Transaction.fromBuffer(input.prevTx);
				return {
					hash: previous.getHash(),
					index: input.prevOutputIndex,
					sequence: input.sequence,
					script: previous.outs[input.prevOutputIndex].script,
					value: input.value,
					input
				};
			});
			const made = monitor.fundFixedOutputSpend(
				spent.txid,
				spent.outputIndex,
				action.feeratePerVbyte,
				feeInputs,
				(transaction, prevouts) => {
					feeInputs.forEach((fee, at) => {
						transaction.setWitness(
							1 + at,
							fee.input.signWitness(transaction, 1 + at, fee.value, prevouts)
						);
					});
				}
			);
			if (!made.ok) {
				// A spend that does not go out always says why. Only an output
				// that was spent while its input was fetched has nothing to
				// say: no spend of it waits any more.
				if (!made.gone) {
					say(`refused:${made.refusal}`, made.refusal);
					this.emit('monitor:updated', channelIdHex, monitor);
				}
				if (replaced.length > 0) {
					this.broadcastAuxiliarySpend(channelId, action.tx);
				}
				return;
			}
			this.fixedOutputFeesSaid.delete(feeActionId);
			if (made.broadcast) {
				this.broadcastAuxiliarySpend(channelId, made.transaction);
			} else {
				this.emit('monitor:updated', channelIdHex, monitor);
			}
		} catch (error) {
			const told = error as { code?: unknown; remedy?: unknown };
			waits(
				typeof told.code === 'string' ? told.code : 'FEE_INPUT_FAILED',
				typeof told.remedy === 'string' ? told.remedy : undefined,
				(error as Error).message
			);
		} finally {
			this.fixedOutputFeesBusy.delete(feeActionId);
		}
	}

	/**
	 * An output of an asset channel is settled for good: the action the fee
	 * pool keeps for it is retired, naming the transaction that spent the
	 * output, so that the pool charges only what that transaction took.
	 */
	private retireFixedOutputFee(
		channelId: Buffer,
		txid: string,
		outputIndex: number,
		evenIfNotOpen = false
	): void {
		const channelIdHex = channelId.toString('hex');
		const monitor = this.monitors.get(channelIdHex);
		const fp = this.fundingProvider;
		if (
			!monitor ||
			typeof monitor.fixedOutputFeeResolved !== 'function' ||
			!fp?.retireFixedOutputFeeAction
		) {
			return;
		}
		const resolved = monitor.fixedOutputFeeResolved(
			txid,
			outputIndex,
			evenIfNotOpen
		);
		if (!resolved) return;
		const feeActionId = fixedOutputHtlcFeeActionId(
			channelId,
			txid,
			outputIndex
		);
		if (this.fixedOutputFeesRetiring.has(feeActionId)) return;
		this.fixedOutputFeesRetiring.add(feeActionId);
		void fp
			.retireFixedOutputFeeAction(
				feeActionId,
				resolved.spendingTransaction
					? { spendingTransaction: resolved.spendingTransaction }
					: resolved.impossible
					? { impossible: true }
					: undefined
			)
			.then(() => {
				monitor.noteFixedOutputFeeRetired(txid, outputIndex);
				this.fixedOutputFeesSaid.delete(feeActionId);
				this.emit('monitor:updated', channelIdHex, monitor);
			})
			.catch((error: unknown) => {
				// The action stays open in the pool, its cap charged and its
				// coins frozen: the channel is gone over again on the next
				// block, and after a start. The refusal is said once.
				this.fixedOutputFeesReconciled.delete(channelIdHex);
				const said = `retire:${(error as Error).message}`;
				if (this.fixedOutputFeesSaid.get(feeActionId) === said) return;
				this.fixedOutputFeesSaid.set(feeActionId, said);
				this.emitContained(
					'error',
					channelId,
					`The fee action of output ${txid}:${outputIndex} of an asset channel could not be retired and will be tried again on the next block: ${
						(error as Error).message
					} (channel ${channelIdHex})`
				);
			})
			.finally(() => {
				this.fixedOutputFeesRetiring.delete(feeActionId);
			});
	}

	/**
	 * Once after a start, per asset channel, and again after a retirement
	 * that failed: retire the fee actions the pool still keeps for outputs
	 * that are settled for good. Also for a channel whose monitor has
	 * nothing else left to do.
	 */
	private reconcileFixedOutputFees(channelIdHex: string): void {
		if (this.fixedOutputFeesReconciled.has(channelIdHex)) return;
		const monitor = this.monitors.get(channelIdHex);
		const fp = this.fundingProvider;
		if (
			!monitor ||
			typeof monitor.getChannelState !== 'function' ||
			!monitor.getChannelState().auxiliaryState ||
			!fp?.getFixedOutputFeeActionIds
		) {
			return;
		}
		this.fixedOutputFeesReconciled.add(channelIdHex);
		const channelId = Buffer.from(channelIdHex, 'hex');
		for (const feeActionId of fp.getFixedOutputFeeActionIds(channelId)) {
			const parsed = parseFixedOutputHtlcFeeActionId(feeActionId);
			if (!parsed) continue;
			this.retireFixedOutputFee(
				channelId,
				parsed.txid,
				parsed.outputIndex,
				true
			);
		}
	}

	/**
	 * On a block after which no asset channel can need a fee coin, the
	 * wallet is asked to take the fee pool's free coins back: no asset
	 * channel is open, opening or errored, each is closed with a monitor
	 * that has nothing left to resolve (as the block skips it), no monitor
	 * of an asset channel has anything left to resolve, no fee action is
	 * being worked on or retired, and no spend of an asset channel is held.
	 * Anything else keeps the coins until a later block. The pool keeps
	 * every coin while any of its fee actions is open, and makes fee coins
	 * again for a later asset channel when asked.
	 */
	private releaseFreeFixedOutputFeeCoins(): void {
		const fp = this.fundingProvider;
		if (
			!fp?.releaseFixedOutputFeeCoins ||
			this.fixedOutputFeeCoinsReleasing ||
			this.fixedOutputFeesBusy.size > 0 ||
			this.fixedOutputFeesRetiring.size > 0 ||
			this.auxiliarySpendsHeld.size > 0
		) {
			return;
		}
		for (const channel of [
			...this.channels.values(),
			...this.tempChannels.values()
		]) {
			if (!channel.getFullState().auxiliaryState) continue;
			const state = channel.getState();
			const idHex = channel.getChannelId()?.toString('hex');
			const monitor = idHex ? this.monitors.get(idHex) : undefined;
			if (
				(state !== ChannelState.CLOSED &&
					state !== ChannelState.FORCE_CLOSED) ||
				!monitor?.isFullyResolved()
			) {
				return;
			}
		}
		for (const monitor of this.monitors.values()) {
			if (monitor.isFullyResolved()) continue;
			// A monitor that cannot say whose it is counts as an asset
			// channel's.
			if (
				typeof monitor.getChannelState !== 'function' ||
				monitor.getChannelState().auxiliaryState
			) {
				return;
			}
		}
		const release = fp.releaseFixedOutputFeeCoins.bind(fp);
		this.fixedOutputFeeCoinsReleasing = true;
		// A provider that throws at once is taken as one that refused: the
		// block is handled whole either way.
		void new Promise<boolean>((resolve) => resolve(release()))
			// Refused or not answered: the coins stay, and the next block asks
			// again.
			.catch(() => false)
			.finally(() => {
				this.fixedOutputFeeCoinsReleasing = false;
			});
	}

	private processChainActions(channelId: Buffer, actions: ChainAction[]): void {
		for (const action of actions) {
			switch (action.type) {
				case ChainActionType.BROADCAST_TX:
					if (
						action.requiresMonitorPersistence ||
						this.offersAuxiliarySweep(channelId, action.tx)
					) {
						this.broadcastAuxiliarySpend(channelId, action.tx);
						break;
					}
					this.emit('broadcast:tx', action.tx);
					break;
				case ChainActionType.FEE_BUMP_AND_BROADCAST:
					// Async: attach a wallet fee input then broadcast. Fire-and-forget;
					// failures fall back to broadcasting the unbumped tx internally.
					void this._handleFeeBumpAndBroadcast(channelId, action);
					break;
				case ChainActionType.WATCH_OUTPUT:
					this.emit('watch:output', action.txid, action.outputIndex);
					break;
				case ChainActionType.WATCH_TX:
					this.emit('watch:tx', action.txid);
					break;

				case ChainActionType.OUTPUT_RESOLVED:
					this.retireFixedOutputFee(channelId, action.txid, action.outputIndex);
					// An output settled for good: the pool's actions for the
					// channel are gone over on the next block, for one opened
					// for a commitment that did not confirm.
					this.fixedOutputFeesReconciled.delete(channelId.toString('hex'));

					this.recordAuxiliaryChainEndings(channelId.toString('hex'));
					this.recordForwardLegChainEnds(channelId.toString('hex'));

					this.emit(
						'output:resolved',

						action.txid,
						action.outputIndex,
						action.channelId,
						action.outputType,
						action.paymentHash,
						action.htlcId
					);
					break;
				case ChainActionType.CHANNEL_FULLY_RESOLVED:
					this.emit('channel:resolved', action.channelId);
					break;
				case ChainActionType.PREIMAGE_LEARNED:
					this.emit('preimage:learned', action.paymentHash, action.preimage);
					break;
				case ChainActionType.REBUILD_SWEEP: {
					// A previously-broadcast sweep has not confirmed; re-resolve it at
					// the bumped feerate and rebroadcast (RBF). Critical for penalty
					// txs that must confirm before the cheater's to_self_delay matures.

					const mon = this.monitors.get(channelId.toString('hex'));
					// A spend of an asset channel that wallet inputs pay for is
					// not rebuilt: the fee pool is asked again at the higher rate.
					const raised =
						mon && typeof mon.fixedOutputFeeRaise === 'function'
							? mon.fixedOutputFeeRaise(action.output, action.feeRatePerVbyte)
							: undefined;
					if (raised) {
						void this._handleFeeBumpAndBroadcast(channelId, raised);
						break;
					}
					const rebuilt =
						mon && typeof mon.rebuildSweeps === 'function'
							? mon.rebuildSweeps(action.output, action.feeRatePerVbyte)
							: [
									mon?.rebuildSweep(action.output, action.feeRatePerVbyte)
							  ].filter(
									(tx): tx is import('bitcoinjs-lib').Transaction => !!tx
							  );
					for (const tx of rebuilt) {
						// Sweep rebuilds return bitcoin.Transaction objects; every
						// broadcast listener expects a raw Buffer.
						const raw = tx.toBuffer();
						if (this.offersAuxiliarySweep(channelId, raw)) {
							// A rebuilt sweep of units: the row with its new asset
							// side is stored before it leaves.
							this.broadcastAuxiliarySpend(channelId, raw);
							continue;
						}
						this.emit('broadcast:tx', raw);
					}
					break;
				}
				case ChainActionType.SWEEP_UNECONOMIC:
					// A claim we declined because it cannot pay its own fee. Surfaced
					// so an operator can see the decline (and, at 'abandoned', that it
					// will not be retried again) instead of it passing silently.
					this.emit('sweep:uneconomic', channelId, action);
					break;
				case ChainActionType.ERROR:
					this.emit('error', channelId, action.message);
					break;
			}
		}
	}

	/**
	 * Attach a wallet-funded fee bump to an anchor transaction, then broadcast it.
	 *
	 * For `htlc-fee-attach` the pre-signed zero-fee second-level HTLC tx has wallet
	 * inputs + change appended so it pays its own fee. For `anchor-cpfp` a child
	 * spending our local anchor is built and broadcast alongside the commitment.
	 *
	 * Resolution is detected by watching the spent commitment output, so the bumped
	 * transaction's different txid needs no re-tracking. Any failure (no funding
	 * provider, insufficient UTXOs, build error) falls back to broadcasting the
	 * unbumped transaction so a force-close is never stranded.
	 */
	private async _handleFeeBumpAndBroadcast(
		channelId: Buffer,
		action: IFeeBumpAndBroadcastChainAction
	): Promise<void> {
		if (action.kind === 'fixed-output-fee') {
			await this.handleFixedOutputFee(channelId, action);
			return;
		}

		const fp = this.fundingProvider;
		const feeratePerVbyte = action.feeratePerVbyte;
		const feeratePerKw = satPerVbyteToSatPerKw(feeratePerVbyte);

		if (!fp?.selectFeeBumpInputs) {
			this.emit(
				'error',
				channelId,
				`anchor fee bump (${action.kind}) skipped: no funding provider; broadcasting unbumped`
			);
			this.emit('broadcast:tx', action.tx);
			return;
		}

		try {
			if (action.kind === 'htlc-fee-attach') {
				const htlcTx = bitcoin.Transaction.fromBuffer(action.tx);
				const htlcWitness = htlcTx.ins[0]?.witness;
				if (!htlcWitness || htlcWitness.length === 0) {
					// No pre-signed witness — bumping cannot make it valid.
					this.emit('broadcast:tx', action.tx);
					return;
				}
				// The wallet must cover the whole fee (the HTLC tx pays zero). Pass the
				// HTLC tx's own fee; the provider adds the wallet input/change weight.
				const targetFeeSats = BigInt(
					Math.ceil(htlcTx.virtualSize() * feeratePerVbyte)
				);
				const { inputs, changeScript } = await fp.selectFeeBumpInputs(
					targetFeeSats,
					feeratePerKw
				);
				const { tx } = attachFeeInputsToZeroFeeHtlcTx({
					htlcTx,
					htlcWitness,
					walletInputs: inputs,
					changeScript,
					feeratePerVbyte
				});
				this.emit('broadcast:tx', tx.toBuffer());
				return;
			}

			// anchor-cpfp: build a child spending our local anchor to bump the package.
			if (
				action.anchorOutputIndex == null ||
				!action.anchorWitnessScript ||
				action.parentVbytes == null ||
				action.parentFeeSats == null ||
				!action.commitmentTxid
			) {
				throw new Error('anchor-cpfp action missing anchor metadata');
			}
			// Size the wallet-selection target to the CHILD-PACKAGE deficit, not the
			// parent-only fee. buildAnchorCpfpTx pays
			//   ceil(feerate * (parentVbytes + childVbytes)) - parentFeeSats,
			// and selectFeeBumpInputs already adds the fee for the wallet inputs and
			// change output it appends. So the target must cover the parent deficit
			// PLUS the child's own non-wallet weight (base overhead + the anchor
			// input), less the parent's already-paid fee, credited by the 330-sat
			// anchor value the child spends. The previous target (parent-only fee,
			// no child weight, no parentFeeSats credit) under-funded selection, so
			// with small P2WPKH UTXOs buildAnchorCpfpTx could throw "insufficient
			// funds" and no CPFP child was emitted while the commitment sat unbumped.
			// The actual child fee is still computed exactly from the real child
			// weight, so a generous overhead estimate only affects selection.
			const estChildOverheadVbytes = action.taprootAnchorMerkleRoot ? 70 : 85;
			const packageFeeSats = BigInt(
				Math.ceil(
					feeratePerVbyte * (action.parentVbytes + estChildOverheadVbytes)
				)
			);
			const rawTarget =
				packageFeeSats - action.parentFeeSats - ANCHOR_OUTPUT_VALUE;
			const targetFeeSats = rawTarget > 0n ? rawTarget : 0n;
			const { inputs, changeScript } = await fp.selectFeeBumpInputs(
				targetFeeSats,
				feeratePerKw
			);
			// An asset channel: the coins this child takes are remembered with
			// the commitment it bumps. Where that commitment was given up
			// while the wallet chose them, they are free again and no child
			// is built.
			const children = this.commitmentCpfpChildren(channelId, action);
			if (children) {
				const taken = inputs.map((input) => ({
					txid: bitcoin.Transaction.fromBuffer(input.prevTx).getId(),
					vout: input.prevOutputIndex
				}));
				if (children === 'void') {
					releaseInputPledgesBestEffort(fp, taken);
					return;
				}
				children.inputs.push(...taken);
			}
			const { tx } = buildAnchorCpfpTx({
				commitmentTxid: action.commitmentTxid,
				anchorOutputIndex: action.anchorOutputIndex,
				anchorAmount: ANCHOR_OUTPUT_VALUE,
				anchorWitnessScript: action.anchorWitnessScript,
				// Taproot anchors are key-path spent by the local delayed privkey
				// on our own commitment, or by our static payment basepoint secret
				// on the peer's (issue #559); legacy anchors by the funding privkey.
				localFundingPrivkey: action.taprootAnchorMerkleRoot
					? action.taprootAnchorKeyRole === 'payment'
						? this._channelPaymentBasepointSecret(channelId)
						: this._channelTaprootAnchorPrivkey(channelId)
					: this._channelFundingPrivkey(channelId),
				parentVbytes: action.parentVbytes,
				parentFeeSats: action.parentFeeSats,
				walletInputs: inputs,
				changeScript,
				feeratePerVbyte,
				taprootAnchorScript: action.taprootAnchorScript,
				taprootAnchorMerkleRoot: action.taprootAnchorMerkleRoot
			});
			// The commitment (parent) is broadcast by the force-close path; emit only
			// the fee-bearing child so the 1-parent-1-child package clears the target.
			if (children) children.txids.push(tx.getId());
			this.emit('broadcast:tx', tx.toBuffer());
			// The child was actually emitted: record the paid feerate + height and
			// clear any prior failure flag, so the retry gate reflects real progress.
			const pending = this._pendingCommitmentCpfp.get(
				channelId.toString('hex')
			);
			if (pending) {
				pending.lastFeeRate = feeratePerVbyte;
				pending.broadcastHeight = this._currentBlockHeight;
				pending.lastAttemptFailed = false;
			}
		} catch (err) {
			this.emit(
				'error',
				channelId,
				`anchor fee bump (${action.kind}) failed, broadcasting unbumped: ${
					(err as Error).message
				}`
			);
			// The zero-fee HTLC tx still gets a (futile but harmless) broadcast as a
			// fallback; the commitment is already broadcast for the CPFP case.
			if (action.kind === 'htlc-fee-attach')
				this.emit('broadcast:tx', action.tx);
			// anchor-cpfp failed to emit a child (e.g. no confirmed UTXOs). Flag it so
			// reCpfpStuckCommitments retries next cycle rather than treating the paid
			// feerate as advanced and blocking every future attempt. Advance
			// broadcastHeight (but NOT lastFeeRate) so retries are paced by the re-bump
			// interval instead of every block.
			if (action.kind === 'anchor-cpfp') {
				const pending = this._pendingCommitmentCpfp.get(
					channelId.toString('hex')
				);
				if (pending) {
					pending.lastAttemptFailed = true;
					pending.broadcastHeight = this._currentBlockHeight;
				}
			}
		}
	}

	/**
	 * An asset channel: where the children of the commitment an anchor child
	 * is for are remembered, `void` when that commitment is no longer the
	 * one this node bumps, and nothing for any other channel.
	 */
	private commitmentCpfpChildren(
		channelId: Buffer,
		action: IFeeBumpAndBroadcastChainAction
	):
		| { txids: string[]; inputs: Array<{ txid: string; vout: number }> }
		| 'void'
		| undefined {
		const idHex = channelId.toString('hex');
		if (!this.channels.get(idHex)?.getFullState().auxiliaryState) {
			return undefined;
		}
		const entry = this._pendingCommitmentCpfp.get(idHex);
		if (!entry || entry.action.commitmentTxid !== action.commitmentTxid) {
			return 'void';
		}
		return (entry.children ??= { txids: [], inputs: [] });
	}

	/**
	 * An asset channel whose funding output `confirmedTxid` spent in a block.
	 * The wallet coins the children of the bumped commitment took are free
	 * again: a child of the commitment in the block has spent its coin or
	 * needs it no longer, and a child of any other commitment can never
	 * confirm. That other commitment and its children are no longer offered
	 * to the network either.
	 */
	private settleCommitmentCpfp(
		channelIdHex: string,
		confirmedTxid: string
	): void {
		const entry = this._pendingCommitmentCpfp.get(channelIdHex);
		if (!entry) return;
		const children = entry.children;
		if (children && children.inputs.length > 0) {
			releaseInputPledgesBestEffort(
				this.fundingProvider,
				children.inputs.splice(0)
			);
		}
		if (entry.action.commitmentTxid === confirmedTxid) return;
		this._pendingCommitmentCpfp.delete(channelIdHex);
		this.emit('broadcast:void', [
			...(entry.action.commitmentTxid ? [entry.action.commitmentTxid] : []),
			...(children?.txids ?? [])
		]);
	}

	/**
	 * The rate a force-close package of our own commitment bids. An HTLC on
	 * the commitment has to be claimed before its expiry, so such a package
	 * bids `feeRatePerVbyte`, the caller's deadline rate. A commitment with no
	 * HTLC on it has nothing that must confirm by a deadline, and its package
	 * bids `noDeadlineFeeRatePerVbyte` when the caller gives one.
	 */
	private forceClosePackageRate(
		state: Readonly<IChannelState>,
		feeRatePerVbyte: number,
		noDeadlineFeeRatePerVbyte?: number
	): number {
		return noDeadlineFeeRatePerVbyte !== undefined &&
			commitmentHasNoDeadline(state)
			? noDeadlineFeeRatePerVbyte
			: feeRatePerVbyte;
	}

	/**
	 * On an anchor force-close, build and broadcast a CPFP child that spends our
	 * local anchor output to raise the commitment package's effective fee rate.
	 * Best-effort: skipped silently when the channel is non-anchor, no funding
	 * provider is set, or our local anchor was trimmed from the commitment.
	 * The child bids the rate forceClosePackageRate picks for this commitment.
	 */
	private _maybeCpfpAnchorCommitment(
		channelId: Buffer,
		state: IChannelState,
		actions: ChannelAction[],
		feeRatePerVbyte: number,
		noDeadlineFeeRatePerVbyte?: number
	): void {
		if (!isAnchorChannel(state.channelType)) return;
		if (!this.fundingProvider?.selectFeeBumpInputs) return;
		// channel.forceClose() emits the commitment as a BROADCAST_TX action.
		const fc = actions.find(
			(a): a is { type: ChannelActionType.BROADCAST_TX; tx: Buffer } =>
				a.type === ChannelActionType.BROADCAST_TX
		);
		if (!fc) return;
		try {
			const commitmentTx = bitcoin.Transaction.fromBuffer(fc.tx);
			// Simple-taproot commitments carry a P2TR anchor keyed to the local
			// to_local delayed pubkey; legacy anchor channels carry a witness-v0
			// P2WSH anchor keyed to the funding pubkey. Matching the wrong script
			// leaves findIndex at -1 and silently skips the CPFP, so a taproot
			// force-close could never be fee-bumped and would ride at its stale
			// open-time feerate through a spike.
			const taprootAnchor = isTaprootChannel(state.channelType)
				? this._localTaprootAnchor(state)
				: null;
			const anchorScript = taprootAnchor
				? taprootAnchor.script
				: buildAnchorOutput(state.localBasepoints.fundingPubkey).script;
			const anchorOutputIndex = commitmentTx.outs.findIndex((o) =>
				o.script.equals(anchorScript)
			);
			if (anchorOutputIndex < 0) return; // our anchor trimmed — nothing to CPFP with
			const outsSum = commitmentTx.outs.reduce(
				(s, o) => s + BigInt(o.value),
				0n
			);
			const parentFeeSats =
				state.fundingSatoshis > outsSum ? state.fundingSatoshis - outsSum : 0n;
			const noDeadline = commitmentHasNoDeadline(state);
			const packageRate = this.forceClosePackageRate(
				state,
				feeRatePerVbyte,
				noDeadlineFeeRatePerVbyte
			);
			const cpfpAction: IFeeBumpAndBroadcastChainAction = {
				type: ChainActionType.FEE_BUMP_AND_BROADCAST,
				kind: 'anchor-cpfp',
				tx: fc.tx,
				description: 'anchor commitment CPFP',
				feeratePerVbyte: packageRate,
				anchorOutputIndex,
				anchorWitnessScript: taprootAnchor
					? Buffer.alloc(0)
					: buildAnchorScript(state.localBasepoints.fundingPubkey),
				parentVbytes: commitmentTx.virtualSize(),
				parentFeeSats,
				commitmentTxid: commitmentTx.getId(),
				...(taprootAnchor
					? {
							taprootAnchorScript: taprootAnchor.script,
							taprootAnchorMerkleRoot: taprootAnchor.merkleRoot
					  }
					: {})
			};
			void this._handleFeeBumpAndBroadcast(channelId, cpfpAction);
			// Retain it so a stuck commitment package can be re-CPFP'd at a higher
			// feerate each block until it confirms (reCpfpStuckCommitments).
			this._pendingCommitmentCpfp.set(channelId.toString('hex'), {
				action: cpfpAction,
				broadcastHeight: this._currentBlockHeight,
				lastFeeRate: packageRate,
				...(noDeadline ? { noDeadline: true } : {})
			});
		} catch (err) {
			this.emit(
				'error',
				channelId,
				`anchor commitment CPFP setup failed: ${(err as Error).message}`
			);
		}
	}

	/**
	 * The peer's commitment was seen in the MEMPOOL on an anchor channel and we
	 * hold the preimage of an inbound HTLC riding on it (issue #559). Our claim
	 * of that HTLC spends their commitment with a 1-CSV, so it cannot even be
	 * broadcast until their commitment confirms — timing the PEER controls: an
	 * adversarial one parks a below-floor commitment, waits out cltv_expiry,
	 * then bumps it and races our claim with their pre-signed HTLC-timeout.
	 * Their commitment carries an anchor keyed to US for exactly this: attach a
	 * wallet-funded CPFP child so the package confirms while the deadline is
	 * still comfortably ahead. Tracked in _pendingCommitmentCpfp so
	 * reCpfpStuckCommitments re-bids (and re-inserts an evicted parent) until
	 * it confirms. Best-effort, like _maybeCpfpAnchorCommitment.
	 */
	private _maybeCpfpTheirCommitment(
		channelId: Buffer,
		state: IChannelState,
		commitmentTx: bitcoin.Transaction,
		feeRatePerVbyte: number
	): void {
		if (!isAnchorChannel(state.channelType)) return;
		if (!this.fundingProvider?.selectFeeBumpInputs) return;
		const idHex = channelId.toString('hex');
		// A tracked package (ours from a force-close, or theirs from an earlier
		// report of this same sighting) is already being re-bid.
		if (this._pendingCommitmentCpfp.has(idHex)) return;
		// Spend wallet fees only when confirmation is deadline-bound: an inbound
		// HTLC whose preimage we hold must be claimed before its cltv_expiry.
		// Everything else on their commitment can wait for their fee bump.
		let deadlineBound = false;
		for (const [key, htlc] of state.htlcs) {
			if (!key.startsWith('received-')) continue;
			const hashHex = htlc.paymentHash?.toString('hex');
			if (
				htlc.state === HtlcState.FULFILLED ||
				(hashHex !== undefined && this._knownPreimages.has(hashHex))
			) {
				deadlineBound = true;
				break;
			}
		}
		if (!deadlineBound) return;
		try {
			// On THEIR commitment our anchor is the remote-side one. Legacy anchor
			// channels key each anchor to that side's funding pubkey, so ours is
			// the same script as on our own commitment; taproot channels key the
			// remote anchor to our STATIC to_remote payment basepoint
			// (deriveCommitmentKeys uses the basepoint raw), not the delayed key.
			const taprootAnchor = isTaprootChannel(state.channelType)
				? buildTaprootAnchorOutput(state.localBasepoints.paymentBasepoint)
				: null;
			const anchorScript = taprootAnchor
				? taprootAnchor.output
				: buildAnchorOutput(state.localBasepoints.fundingPubkey).script;
			const anchorOutputIndex = commitmentTx.outs.findIndex((o) =>
				o.script.equals(anchorScript)
			);
			if (anchorOutputIndex < 0) return; // our anchor trimmed — nothing to bump with
			const outsSum = commitmentTx.outs.reduce(
				(s, o) => s + BigInt(o.value),
				0n
			);
			const parentFeeSats =
				state.fundingSatoshis > outsSum ? state.fundingSatoshis - outsSum : 0n;
			const cpfpAction: IFeeBumpAndBroadcastChainAction = {
				type: ChainActionType.FEE_BUMP_AND_BROADCAST,
				kind: 'anchor-cpfp',
				tx: commitmentTx.toBuffer(),
				description: 'peer commitment anchor CPFP',
				feeratePerVbyte: feeRatePerVbyte,
				anchorOutputIndex,
				anchorWitnessScript: taprootAnchor
					? Buffer.alloc(0)
					: buildAnchorScript(state.localBasepoints.fundingPubkey),
				parentVbytes: commitmentTx.virtualSize(),
				parentFeeSats,
				commitmentTxid: commitmentTx.getId(),
				...(taprootAnchor
					? {
							taprootAnchorScript: taprootAnchor.output,
							taprootAnchorMerkleRoot: taprootAnchor.merkleRoot,
							taprootAnchorKeyRole: 'payment' as const
					  }
					: {})
			};
			void this._handleFeeBumpAndBroadcast(channelId, cpfpAction);
			this._pendingCommitmentCpfp.set(idHex, {
				action: cpfpAction,
				broadcastHeight: this._currentBlockHeight,
				lastFeeRate: feeRatePerVbyte
			});
		} catch (err) {
			this.emit(
				'error',
				channelId,
				`peer commitment anchor CPFP setup failed: ${(err as Error).message}`
			);
		}
	}

	/**
	 * Re-CPFP any anchor force-close commitment package that is still unconfirmed,
	 * bidding a higher (live) feerate so a fee spike AFTER the original broadcast
	 * cannot pin the commitment. The initial CPFP is one-shot; without this a stuck
	 * commitment blocks every second-level HTLC claim (which spends a commitment
	 * output) and an HTLC we hold the preimage for is lost to the peer's timeout.
	 *
	 * Driven by the node each block with a live feerate (the ChannelManager has no fee
	 * estimator). An entry is dropped once its monitor is gone or fully resolved, once
	 * a DIFFERENT transaction confirms as the funding spend, or once the tracked
	 * commitment is buried IRREVOCABLE_DEPTH deep. The entry may also carry the
	 * PEER's mempool commitment (_maybeCpfpTheirCommitment, issue #559); the same
	 * re-bid applies, and the parent re-broadcast re-inserts it if evicted.
	 *
	 * @param blockHeight - current chain tip
	 * @param feeRatePerVbyte - live force-close feerate from the node's estimator,
	 *   for a package that carries an HTLC
	 * @param noDeadlineFeeRatePerVbyte - live feerate for a package of our own
	 *   commitment with no HTLC on it; such a package bids `feeRatePerVbyte`
	 *   when this is not given
	 */
	reCpfpStuckCommitments(
		blockHeight: number,
		feeRatePerVbyte: number,
		noDeadlineFeeRatePerVbyte?: number
	): void {
		this._currentBlockHeight = blockHeight;
		for (const [channelIdHex, entry] of this._pendingCommitmentCpfp) {
			const rate =
				entry.noDeadline === true && noDeadlineFeeRatePerVbyte !== undefined
					? noDeadlineFeeRatePerVbyte
					: feeRatePerVbyte;
			const monitor = this.monitors.get(channelIdHex);
			// Stop CPFP only once the monitor is gone or fully resolved. Do NOT stop
			// merely because the funding spend was DETECTED: the monitor leaves WATCHING
			// the instant our own commitment is seen in the mempool (chain-watcher feeds
			// unconfirmed spends), which is exactly when a fee spike can pin the package
			// and re-CPFP is needed. Gating on WATCHING alone made this re-bump inert.
			if (!monitor || monitor.isFullyResolved()) {
				this._pendingCommitmentCpfp.delete(channelIdHex);
				continue;
			}
			if (monitor.isCommitmentConfirmed()) {
				// A first confirmation is NOT the end of this. A reorg can evict the
				// block and drop a floor-feerate commitment (and its now-underpriced
				// child) back into a spiked mempool that accepts neither, and nothing
				// else re-arms OUR package: the re-report path only re-CPFPs peer
				// commitments, and rearmCommitmentCpfp runs on restore. Deleting at
				// 1-conf left the demoted commitment unbumped past cltv_expiry, so the
				// peer's HTLC-timeout took an HTLC we held the preimage for (issue
				// #578). Park the entry instead; the demotion branch below resumes it.
				//
				// Two things do end it: a DIFFERENT transaction confirming as the
				// funding spend (ours lost the race, or a splice adoption replaced it
				// per issue #357), which this package can never outrace, and the
				// recorded confirmation reaching IRREVOCABLE_DEPTH.
				const broadcast = monitor.getFullState().commitmentBroadcast;
				const confirmedAt = broadcast ? broadcast.blockHeight : 0;
				if (
					broadcast?.txid !== entry.action.commitmentTxid ||
					blockHeight - confirmedAt >= IRREVOCABLE_DEPTH
				) {
					this._pendingCommitmentCpfp.delete(channelIdHex);
					continue;
				}
				entry.sawConfirmation = true;
				continue;
			}
			// The tracked commitment confirmed earlier and now reads unconfirmed: a
			// reorg demoted it, or a valid competing spend appeared in the mempool.
			// Both gates below describe a package that is merely slow; a demoted one
			// may not be in any mempool at all, so re-broadcast and re-bid at once.
			const demoted = entry.sawConfirmation === true;
			entry.sawConfirmation = false;
			if (demoted) {
				// The flag only says the tracked commitment was the recorded spend
				// when it was set. A DIFFERENT transaction can confirm as the spend
				// and then itself be demoted before the next pass runs, and the
				// confirmed branch above never sees it because the monitor already
				// reads unconfirmed. Re-broadcasting here would bid wallet funds on a
				// child of a parent the chain has superseded, so end the entry exactly
				// as that branch does. Same check _maybeRearmDemotedOurCommitment
				// makes before it sets the flag.
				const recorded = monitor.getFullState().commitmentBroadcast;
				if (recorded && recorded.txid !== entry.action.commitmentTxid) {
					this._pendingCommitmentCpfp.delete(channelIdHex);
					continue;
				}
			} else {
				// Only re-bump after a stall.
				if (
					blockHeight - entry.broadcastHeight <
					COMMITMENT_CPFP_REBUMP_INTERVAL
				) {
					continue;
				}
				// Re-bump if the live feerate beats what we last paid, OR the previous
				// attempt failed to emit a child at all (e.g. no confirmed UTXOs then).
				// Without the failure escape a failed attempt still advanced lastFeeRate,
				// so the `<=` gate blocked every retry even after wallet change confirmed.
				if (rate <= entry.lastFeeRate && !entry.lastAttemptFailed) {
					continue;
				}
			}

			const channelId = Buffer.from(channelIdHex, 'hex');
			const rebid = (): void => {
				// Re-broadcast the PARENT commitment alongside the child. A fee spike can
				// evict both parent and child; the CPFP child alone is an orphan
				// (missing-inputs) and never re-enters the mempool, so bumping only the
				// child left the commitment stuck forever while lastFeeRate advanced.
				// Re-broadcasting an already-confirmed parent is rejected harmlessly.
				this.emit('broadcast:tx', entry.action.tx);
				// lastFeeRate / broadcastHeight / lastAttemptFailed are updated by
				// _handleFeeBumpAndBroadcast ONLY once a child is actually emitted, so a
				// failed attempt does not masquerade as a paid one.
				void this._handleFeeBumpAndBroadcast(channelId, {
					...entry.action,
					feeratePerVbyte: rate,
					description: 'anchor commitment CPFP (re-bump)'
				});
			};
			// A re-bid after a stall waits for the funding's spend to be read
			// (setSpendCheck): the block that confirms the commitment is the
			// block its child would be paid for nothing at. A demoted package
			// may be in no mempool at all, and goes out at once.
			if (!demoted && this._spendCheck) {
				if (entry.spendCheckPending) continue;
				entry.spendCheckPending = true;
				this.afterSpendCheck(
					channelId,
					{ outputs: [], channels: [channelId] },
					(): void => {
						const current = this.monitors.get(channelIdHex);
						if (
							this._pendingCommitmentCpfp.get(channelIdHex) !== entry ||
							!current ||
							current.isFullyResolved() ||
							current.isCommitmentConfirmed()
						) {
							return;
						}
						rebid();
					},
					(): void => {
						delete entry.spendCheckPending;
					}
				);
				continue;
			}
			rebid();
		}
	}

	/**
	 * After a restore: re-broadcast OUR still-unconfirmed anchor force-close
	 * commitment and re-arm its CPFP tracking. _pendingCommitmentCpfp is
	 * in-memory only, so without this a restart while the commitment sits
	 * unconfirmed leaves the package unbumped (and possibly mempool-evicted)
	 * forever — CSV/HTLC sweeps are all blocked behind the unconfirmed parent.
	 * Safe to re-run: forceClose() rebuilds the byte-identical commitment
	 * (deterministic signatures) and duplicate broadcasts are rejected
	 * harmlessly by the network. The child is priced as forceClose prices it:
	 * `noDeadlineFeeRatePerVbyte`, when given, for a commitment with no HTLC.
	 * With a spend check set (setSpendCheck), this happens only once the
	 * funding's spend has been read: a commitment that confirmed while the
	 * node was away reads unconfirmed until then, and a child built before
	 * it is paid for nothing.
	 */
	rearmCommitmentCpfp(
		channelId: Buffer,
		feeRatePerVbyte: number,
		noDeadlineFeeRatePerVbyte?: number
	): void {
		if (!this._commitmentCpfpRearmable(channelId)) return;
		const rearm = (): void =>
			this._rearmCommitmentCpfpNow(
				channelId,
				feeRatePerVbyte,
				noDeadlineFeeRatePerVbyte
			);
		if (!this._spendCheck) {
			rearm();
			return;
		}
		this.afterSpendCheck(
			channelId,
			{ outputs: [], channels: [channelId] },
			rearm
		);
	}

	/** rearmCommitmentCpfp's guards: whether there is a package to re-arm. */
	private _commitmentCpfpRearmable(channelId: Buffer): boolean {
		const idHex = channelId.toString('hex');
		const channel = this.channels.get(idHex);
		const monitor = this.monitors.get(idHex);
		if (!channel || !monitor) return false;
		// Only OUR force-close broadcasts a commitment we can CPFP.
		// markClosedOnChain(true) also sets FORCE_CLOSED for a REMOTE force-close,
		// so gate on the monitor having classified OUR commitment as the spend —
		// otherwise, for a peer's still-unconfirmed (mempool-only) force-close we
		// would re-broadcast our competing commitment over theirs, and if theirs
		// was a revoked breach we would forgo the justice claim. isCommitmentConfirmed
		// alone does not distinguish ours from theirs.
		if (channel.getState() !== ChannelState.FORCE_CLOSED) return false;
		const broadcast = monitor.getFullState().commitmentBroadcast;
		if (
			broadcast &&
			broadcast.commitmentType !== CommitmentType.OUR_COMMITMENT
		) {
			return false;
		}
		if (monitor.isFullyResolved() || monitor.isCommitmentConfirmed()) {
			return false;
		}
		return !this._pendingCommitmentCpfp.has(idHex);
	}

	/**
	 * rearmCommitmentCpfp without the wait for the spend check: for a caller
	 * that has just read the funding's spend itself (a demotion).
	 */
	private _rearmCommitmentCpfpNow(
		channelId: Buffer,
		feeRatePerVbyte: number,
		noDeadlineFeeRatePerVbyte?: number
	): void {
		if (!this._commitmentCpfpRearmable(channelId)) return;
		const idHex = channelId.toString('hex');
		const channel = this.channels.get(idHex)!;
		const monitor = this.monitors.get(idHex)!;

		const signer = this.signerFor(channel, true);
		const actions = channel.forceClose(signer);
		if (actions.some((a) => a.type === ChannelActionType.ERROR)) return;
		// Re-broadcast the commitment itself (it may have been evicted while we
		// were offline), then attach the CPFP child and re-arm per-block re-bumps.
		for (const action of actions) {
			if (action.type === ChannelActionType.BROADCAST_TX) {
				this.emit('broadcast:tx', action.tx);
			}
		}
		// The view the rebuild was built from, which after a restart inside the
		// lock window is the splice's again (issue #764). The CPFP child prices
		// the parent fee off the capacity and the monitor resolves this
		// commitment's outputs, so both have to read the funding the
		// transaction we just re-broadcast spends.
		const rebuiltView =
			channel.getForceCloseBroadcastView() ?? channel.getFullState();
		monitor.setChannelState(rebuiltView);
		this._maybeCpfpAnchorCommitment(
			channelId,
			rebuiltView,
			actions,
			feeRatePerVbyte,
			noDeadlineFeeRatePerVbyte
		);
	}

	/**
	 * Rebuild the latest commitment of a FORCE_CLOSED channel for a manual
	 * rebroadcast (the on-demand counterpart of rearmCommitmentCpfp, same
	 * guards). The rebuild is byte-identical (deterministic signatures) and
	 * derives only from current persisted state, so no older/revoked
	 * commitment can ever be produced. Deliberately does NOT touch
	 * this.monitors (forceClose() would replace the live monitor and discard
	 * its tracked outputs) and does NOT emit broadcast:tx: the caller
	 * broadcasts exactly once, awaitably, so a duplicate does not land in the
	 * watcher's failed-broadcast retry queue as a false BROADCAST_FAILED.
	 * A CPFP child it attaches is priced as forceClose prices it:
	 * `noDeadlineFeeRatePerVbyte`, when given, for a commitment with no HTLC.
	 */
	rebuildForceCloseCommitment(
		channelId: Buffer,
		feeRatePerVbyte: number,
		noDeadlineFeeRatePerVbyte?: number
	): { ok: boolean; tx?: Buffer; error?: string; retryable?: boolean } {
		const idHex = channelId.toString('hex');
		const channel = this.channels.get(idHex);
		if (!channel) {
			return { ok: false, error: `Channel not found: ${idHex}` };
		}
		if (channel.getState() !== ChannelState.FORCE_CLOSED) {
			return { ok: false, error: 'Channel is not force-closed' };
		}
		// A restored FORCE_CLOSED channel may have NO monitor: the crash
		// window between the terminal persist and the first spend
		// observation, which restoreChainWatches deliberately leaves for lazy
		// creation on spend detection. With no recorded spend evidence there
		// is nothing to refuse on; the rebuild derives from current persisted
		// state exactly as the original close did.
		const monitor = this.monitors.get(idHex);
		if (monitor) {
			// Same reasoning as rearmCommitmentCpfp: once the monitor classified
			// a spend that is NOT our commitment (the peer's close, possibly a
			// revoked breach), rebroadcasting ours would compete with it.
			const broadcast = monitor.getFullState().commitmentBroadcast;
			if (
				broadcast &&
				broadcast.commitmentType !== CommitmentType.OUR_COMMITMENT
			) {
				return { ok: false, error: 'Close was not our commitment' };
			}
			if (monitor.isFullyResolved() || monitor.isCommitmentConfirmed()) {
				// A bare confirmation can be STALE: a reorg can replace the
				// confirmed commitment (e.g. with a splice spending the same
				// funding outpoint), and the funding-spend reconcile demotes the
				// recorded height only afterwards. Resolution is depth-gated
				// (issue #338), so fully-resolved is conclusive; a bare
				// confirmation is worth the caller retrying.
				return {
					ok: false,
					error: 'Close already confirmed',
					retryable: !monitor.isFullyResolved()
				};
			}
		}
		const signer = this.signerFor(channel, true);
		const actions = channel.forceClose(signer);
		const errAction = actions.find(
			(a): a is IErrorAction => a.type === ChannelActionType.ERROR
		);
		if (errAction) {
			return { ok: false, error: errAction.message };
		}
		const txAction = actions.find(
			(a): a is IBroadcastTxAction => a.type === ChannelActionType.BROADCAST_TX
		);
		if (!txAction) {
			return { ok: false, error: 'Force close rebuilt no transaction' };
		}
		// The rebuild can move the close onto a DIFFERENT commitment (splice
		// adoption, issue #357): a CPFP entry retained for the old parent
		// would keep re-broadcasting and fee-bumping the voided commitment
		// while the adopted one rides with no CPFP child at all. Replace it.
		const rebuiltTxid = bitcoin.Transaction.fromBuffer(txAction.tx).getId();
		const existingCpfp = this._pendingCommitmentCpfp.get(idHex);
		if (existingCpfp && existingCpfp.action.commitmentTxid !== rebuiltTxid) {
			this._pendingCommitmentCpfp.delete(idHex);
		}
		// The view the rebuild actually used: live state, or the plan's when
		// the close spends a splice the channel has not moved onto (issue
		// #764). Both the anchor child (priced from the capacity, keyed to the
		// funding pubkey) and the monitor (which resolves this commitment's
		// outputs) have to read the one that describes the transaction.
		const rebuiltView =
			channel.getForceCloseBroadcastView() ?? channel.getFullState();
		monitor?.setChannelState(rebuiltView);
		if (!this._pendingCommitmentCpfp.has(idHex)) {
			this._maybeCpfpAnchorCommitment(
				channelId,
				rebuiltView,
				actions,
				feeRatePerVbyte,
				noDeadlineFeeRatePerVbyte
			);
		}
		return { ok: true, tx: txAction.tx };
	}

	/** Resolve the funding private key for a channel (per-channel keys or node key). */
	private _channelFundingPrivkey(channelId: Buffer): Buffer {
		const channel = this.channels.get(channelId.toString('hex'));
		const keyIndex = channel?.channelKeyIndex;
		if (this.config.channelKeyDeriver && keyIndex != null) {
			return this.config.channelKeyDeriver(keyIndex).fundingPrivkey;
		}
		return this.config.localFundingPrivkey;
	}

	/**
	 * Per-commitment point of OUR current local commitment. The commitment
	 * broadcast on force-close is at height localCommitmentNumber, so its
	 * per-commitment secret index is MAX_INDEX - localCommitmentNumber.
	 */
	private _localCommitmentPoint(state: IChannelState): Buffer {
		return perCommitmentPointFromSecret(
			generateFromSeed(
				state.localPerCommitmentSeed,
				0xffffffffffffn - state.localCommitmentNumber
			)
		);
	}

	/**
	 * Simple-taproot anchor script + tree merkle root for OUR local anchor on the
	 * broadcast commitment. The taproot local anchor's internal key is the
	 * to_local delayed pubkey (LND CommitScriptAnchors keySelector), NOT the
	 * funding key legacy anchors use.
	 */
	private _localTaprootAnchor(state: IChannelState): {
		script: Buffer;
		merkleRoot: Buffer;
	} {
		const point = this._localCommitmentPoint(state);
		const localDelayedPubkey = derivePublicKey(
			state.localBasepoints.delayedPaymentBasepoint,
			point
		);
		const anchor = buildTaprootAnchorOutput(localDelayedPubkey);
		return { script: anchor.output, merkleRoot: anchor.merkleRoot };
	}

	/**
	 * The private key that spends OUR taproot anchor: the to_local delayed payment
	 * privkey for the broadcast commitment. Uses the same delayed-secret
	 * resolution the chain monitor uses for the to_local sweep, so the derived key
	 * matches the anchor's internal (delayed) pubkey.
	 */
	private _channelTaprootAnchorPrivkey(channelId: Buffer): Buffer {
		const channel = this.channels.get(channelId.toString('hex'));
		if (!channel) {
			throw new Error('taproot anchor CPFP: channel not found');
		}
		const state = channel.getFullState();
		const perCh = this.perChannelMonitorKeys(channel);
		const delayedSecret =
			perCh?.delayedPaymentBasepointSecret ||
			this.config.delayedPaymentBasepointSecret ||
			this.config.localFundingPrivkey;
		const point = this._localCommitmentPoint(state);
		return derivePrivateKey(
			delayedSecret,
			point,
			state.localBasepoints.delayedPaymentBasepoint
		);
	}

	/**
	 * The private key that spends OUR anchor on the PEER's taproot commitment
	 * (issue #559): the remote anchor there is keyed to our static to_remote
	 * payment basepoint, so the basepoint secret itself signs (no
	 * per-commitment derivation — deriveCommitmentKeys uses the basepoint raw).
	 * Same secret resolution the chain monitor uses for the to_remote sweep.
	 */
	private _channelPaymentBasepointSecret(channelId: Buffer): Buffer {
		const channel = this.channels.get(channelId.toString('hex'));
		const perCh = this.perChannelMonitorKeys(channel);
		return (
			perCh?.paymentBasepointSecret ||
			this.config.paymentBasepointSecret ||
			this.config.localFundingPrivkey
		);
	}

	private sendMessage(
		peerPubkey: string,
		type: MessageType,
		payload: Buffer
	): void {
		if (this.peerManager) {
			try {
				this.peerManager.sendToPeer(peerPubkey, type, payload);
			} catch (err) {
				// A gate's refusal is deliberate, so the message must not leave by
				// the host's transport either. An unconnected peer, or a socket
				// that threw, falls back to it.
				const refused =
					err instanceof PeerError && err.code !== PeerErrorCode.NOT_CONNECTED;
				if (!refused) this.emit('message:outbound', peerPubkey, type, payload);
			}
		} else {
			this.emit('message:outbound', peerPubkey, type, payload);
		}
	}
}
