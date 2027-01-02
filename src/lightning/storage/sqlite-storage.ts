import { decodeFrame, encodeFrame, hashFrame } from '../recovery/frame-codec';
import type {
	IOriginalDeviceStreamHead,
	IOriginalDeviceStreamHeads,
	RecoveryFrame
} from '../recovery/types';
import { assetSpliceReestablish } from './asset-splice-reestablish';
import { encodeSpliceLockedMessage } from '../message/splice';
import { Transaction } from 'bitcoinjs-lib';
import { isDeepStrictEqual } from 'util';
import type { IConversionStatus } from '../channel/asset-opening-provider';
import { PeerCommitmentTxids } from './peer-commitment-txids';
import { assetSpliceFundingExits } from './asset-splice-funding-exits';
import {
	assetUpdateFundingMembers,
	publishableAssetSpliceEvidence,
	type AssetSpliceExitEvent,
	type IAssetSpliceExitProofs
} from './asset-splice-exit-proofs';
import {
	assetSpliceAttemptId,
	assetWalletInputState,
	checkedWalletInputs,
	assetWalletFundingInfo,
	requireAssetWalletParent,
	type AssetEraRow,
	type AssetWalletJournalEvent,
	type AssetWalletInputEvent
} from './asset-splice-wallet-inputs';
import { AssetSpliceUpdateBatch } from '../channel/asset-splice-update-batch';
import type { AssetUpdateChange } from '../channel/asset-splice-update-provider';
import {
	assetEraHistory,
	assetSpliceUpdateHead,
	assetUpdateHistory,
	inFlightAssetUpdates
} from './asset-update-history';
import {
	assetUpdateDeliveries,
	assetUpdateOutbox
} from './asset-update-outbox';
import {
	branchCommitmentType,
	canonicalFinalConversionExits,
	checkedFinalConversions,
	conversionAtStake,
	conversionRecoveryView,
	conversionViewContext,
	CONVERSION_PARENT_CLOSE_TEXTS,
	CONVERSION_REVERT_TEXTS,
	CONVERSION_STUCK_TEXTS,
	FINAL_CONVERSION_TEXTS,
	releasedFinalConversion,
	verifyPlainBranchWitness,
	type FinalConversionEvent,
	type IAssetExitBranch,
	type IConversionBumped,
	type IConversionCancelled,
	type IFinalConversionExits,
	type IFinalConversionFunding,
	type IFinalConversionState,
	type IPlainExitBranch,
	type IReleasedFinalConversion
} from './final-conversion-exits';
import type { IAssetSpliceLockEvent } from '../channel/asset-splice-lock';
import {
	verifyConversionCandidateTransaction,
	verifyConversionRelease
} from './final-conversion-funding';
import {
	CONVERSION_ADOPTED_REASON,
	CONVERSION_ATTEMPT_TEXTS,
	CONVERSION_PARENT_CLOSED_REASON,
	CONVERSION_REVERTED_REASON,
	canonicalConversionAttempt,
	checkedConversionAttempts,
	isCanonicalConversionReason,
	type FinalConversionAttemptEvent,
	type IConversionAttemptFields,
	type IOpenConversionAttempt,
	type ISweptConversionAttempt
} from './final-conversion-attempt';
import {
	noteFinalPeerSecretConflict,
	shachainSecret,
	shachainSecrets,
	type IFinalPeerSecret
} from './final-peer-secrets';
import {
	registerFinalBranchReaders,
	type IAssetConversionParent,
	type IConversionConflict,
	type IConversionOfFunding,
	type IEndedConversion,
	type IFinalAssetChannels,
	type IFinalBranchReaders,
	type IFinalChannelFunding,
	type IFinalFundingSource,
	type IFundingInput,
	type IFundingInputs,
	type IFinalPeerCommitment,
	type IReconciledConversion,
	type IRevertedConversion
} from './final-branch-readers';
import {
	buildAssetSpliceCommitment,
	type IFinalCommitmentType
} from '../channel/final-opening-commitment';
import { releasedAssetSplice } from './asset-splice-release-replay';
import { AssetSpliceSignatureRound } from '../channel/asset-splice-signature-round';
import type {
	IAssetSpliceLayout,
	verifyAssetSpliceCandidate
} from '../channel/asset-splice-manifest';
import { FinalSpliceSession } from '../channel/final-splice-session';
import {
	finalSpliceAttempts,
	releasedFinalSpliceFunding,
	selectFinalFunding,
	type FinalSpliceEvent,
	type IFinalSpliceAttempt
} from '../channel/final-splice-state';
import type { IFinalFundingReference } from '../channel/final-splice-candidate';
import {
	FinalDeviceJournal,
	finalJournalScopes,
	type IFinalJournalHead,
	type IFinalJournalTail,
	checkFinalLifecycleBackup,
	rowHash
} from './final-device-journal';
import {
	driveFinalSimpleClose,
	finalShutdownIsStored,
	matchFinalSimpleCloseSpend,
	type IFinalSimpleCloseState,
	type IFinalCloseRequest
} from './final-simple-close';
import {
	AssetCloseSteps,
	assetCloseFunding,
	assetCloseSigning
} from './asset-close';
/**
 * SQLite storage backend for Lightning node persistence.
 *
 * Uses better-sqlite3 for synchronous, transactional access.
 * All tables use WAL mode for concurrent reader support.
 */

import {
	normalizeIrohEndpointId,
	validateIrohRelayUrl
} from '../transport/iroh';
import { parseWebSocketUrl } from '../transport/websocket';
import type { IPeerTransportOptions } from '../transport/duplex-transport';
import type { IFforVoucherArchive } from '../ffor/voucher-archive';
import type { ICompositeSpliceRecord } from '../channel/composite-splice-record';
import { validateCompositeSpliceRecord } from '../channel/composite-splice-record';
import {
	fforVoucherArchiveId,
	mergeFforVoucherArchive,
	validateFforVoucherArchive
} from '../ffor/voucher-archive';
import type Database from 'better-sqlite3';
import type { BIP32Interface } from 'bip32';
import type { IFinalOpeningTerms } from '../channel/final-opening-commitment';
import {
	canonicalAssetOpeningEvidence,
	storedOpeningCommitment,
	type IAssetOpeningEvidence
} from './asset-opening-evidence';
import {
	boundOpeningInputs,
	prepareAssetWitnessRelease,
	recordOpeningFunding,
	type FinalFundingWitnessSigner
} from './final-opening-funding';
import {
	canonicalTerms,
	signOpening,
	verifyOpeningSigning
} from './final-opening-signing';
import type { IChannelReestablishMessage } from '../message/channel-reestablish';
import {
	decodeTxCompleteMessage,
	decodeTxSignaturesMessage,
	encodeTxSignaturesMessage
} from '../message/interactive-tx';
import {
	withFunding,
	finalFundingLedgers,
	fundingAdmission,
	spliceBlocksFinalUpdates,
	signFundingBatch,
	receiveFundingBatch,
	receiveFundingRevoke,
	fundingReestablish,
	receiveFundingReestablish,
	type IFundingLedger
} from './final-funding-updates';
import { MessageType } from '../message/types';
import {
	FinalUpdateProtocolError,
	FinalUpdateDataLossError,
	finalOfferedHtlc,
	stageFinalLedgerUpdate,
	initialFinalLedger,
	finalResolutionStates,
	finalLedgerDeliveries,
	validateUpdateLimits,
	finalLedgerSnapshot,
	finalSeedShachain,
	seedFinalLedger,
	type IFinalUpdateLimits,
	type IFinalLedgerState,
	type IFinalUpdateContext
} from './final-channel-updates';
import { keptCommitments } from './final-commitment-memo';
import {
	FinalChannelUnprovenError,
	finalDataLoss,
	finalDataLossKey,
	finalDataLossRow,
	finalSignerLost,
	finalSignerLostKey,
	finalUnproven,
	finalLaterFundingsKey,
	finalUnprovenKey
} from './final-data-loss';
import {
	recoveryOpening,
	openingFromFirstUpdate,
	finalJournalHistory,
	currentFinalJournal,
	appendFinalJournal,
	preserveFinalJournal,
	verifyFinalJournal
} from './final-update-journal';
import { decodeChannelReadyMessage } from '../message/channel-funding';
import { decodeRevokeAndAckMessage } from '../message/channel-commitment';
import { generateFromSeed, MAX_INDEX } from '../keys/shachain';
import {
	spliceCommitmentNonceContext,
	updateVerificationNonce
} from './final-update-signing';
import {
	canonicalFinalChannelTypeInput,
	canonicalFinalChannelTypeRecord,
	finalAssetSeedDigest,
	fundingOutpoint as outpointOf,
	isFinalCommitmentSigned,
	verifyFinalChannelTypeSeed,
	type IFinalChannelType,
	type IFinalChannelTypeInput,
	type IFinalAssetSeed,
	type IFinalChannelTypeRecord,
	type IFinalPlainSeed
} from './final-channel-type';
import {
	requireSameReadyPromise,
	makeReadyPayload,
	preservesReconnectNonce,
	readyKeys,
	readyVerificationNonce,
	requireReadySession,
	verifyReady,
	verifyReadyNonce,
	verifyStoredReadiness
} from './final-opening-ready';
import { Feature, FeatureFlags } from '../features/flags';
import {
	ASSET_OPENING_TYPE_HEX,
	ASSET_SPLICE_RECOVERY_TYPE_HEX
} from '../features/asset-opening';
import {
	finalOpeningWalletOutpoints,
	validateAssetOpening,
	validateFinalOpening
} from './final-opening-candidate';
import type { IFinalOpeningCandidate } from './final-opening-candidate';
import {
	decodeOpeningNonces,
	localOpeningTxComplete,
	recordPeerTxComplete,
	type IFinalOpeningNonces,
	type IFinalOpeningSession,
	type IFinalReestablishNonce
} from './final-opening-nonces';
import {
	FinalOpeningAuthority,
	SIGNER_SUFFIX,
	enrollOpeningAuthority,
	restoreOpeningBinding,
	setSignerAside,
	finalSpliceWalletFamily,
	installOpeningAuthority,
	isBusy,
	isOfTheDisk,
	openingReleaseKey,
	spliceAttemptReleaseKey,
	spliceParentReleaseKey
} from './final-opening-authority';
import { getPublicKey, isValidPublicKey } from '../crypto/ecdh';
import { loadBetterSqlite3 } from './sqlite-binding';
import { takeFinalDaemonGeneration } from './final-wallet-generation';
import {
	admitsFinalNetwork,
	bindFinalNetwork,
	finalChannelKeys,
	finalNetworkOf,
	underMainnetRules
} from './final-wallet-network';
import { finalWalletStorage } from './wallet-format-guard';
import {
	FinalWalletError,
	assertExistingWalletFile,
	backUpWalletFile,
	backUpWalletPair,
	checkWalletFormat,
	finalWalletIdentity,
	installFreshWallet,
	installWalletMarker,
	removeWalletMarker,
	storedWalletGeneration,
	type IFinalWalletBinding
} from './final-wallet-format';
import { nodeWalletFiles, type IFinalWalletFiles } from './final-wallet-files';

import { hmacSha256, sha256 } from '../crypto/provider';
import { txidToDisplayHex } from '../../utils/identifiers';
import { nodeFs } from '../../utils/node-builtins';
import type {
	IStorageBackend,
	IGossipRowPage,
	IInvoiceInfo,
	IPersistedChannelPolicy,
	IForwardingEvent,
	IForwardingEventFilter,
	IForwardingSummary,
	IRecoveryOutboxMessage,
	IRecoveryOutboxStoredMessage,
	IStoredRecoveryFrame,
	IStoredRecoveryFrameHeader,
	RecoveryOutboxDisposition
} from './types';
import { CorruptRecoveryRowError } from './types';
import type {
	IWatchtowerSession,
	IWatchtowerUpdate
} from '../watchtower/types';
import {
	AUXILIARY_CHANNEL_DUST_LIMIT,
	MAX_AUXILIARY_HTLCS_PER_PARTY,
	type IAuxiliaryCommitmentData
} from '../channel/auxiliary';
import { auxiliaryRevokedViewsToStore } from '../channel/auxiliary-revoked';
import type { IChannelState } from '../channel/channel-state';
import type { IHtlcSnapshotEntry } from '../channel/types';
import {
	deserializeAuxiliaryCommitmentView,
	serializeAuxiliaryCommitmentView
} from './auxiliary-serialization';
import {
	attachStoredRevokedHtlcSnapshots,
	unsavedRevokedHtlcSnapshots
} from '../channel/htlc-snapshots';
import type { IPaymentInfo } from '../node/payment-types';
import type { IChainMonitorState } from '../chain/chain-monitor';
import { MonitorState } from '../chain/types';
import { carriesAssetState } from '../channel/types';
import { finalCloseIsOver } from './final-close-row';
import type { IGraphChannel, IGraphNode } from '../gossip/types';
import type { ISerializedChannelState } from './serialization';
import { UnsupportedCommitmentProfileError } from '../channel/commitment-profile';
import {
	serializeChannelState,
	deserializeChannelState,
	channelRowFromStore,
	channelRowToStore,
	serializeHtlcSnapshotEntries,
	deserializeHtlcSnapshotEntries,
	serializePaymentInfo,
	deserializePaymentInfo,
	serializeChainMonitorState,
	deserializeChainMonitorState,
	serializeGraphChannel,
	deserializeGraphChannel,
	serializeGraphNode,
	deserializeGraphNode,
	serializeInvoiceInfo,
	deserializeInvoiceInfo,
	serializedChannelCarriesAssetState
} from './serialization';
import {
	ENC_PREFIX,
	encryptValue,
	decryptValue,
	hkdfKey,
	isEncryptedValue,
	StorageEncryptedError
} from './encryption';
import { openedRow, rowDigest } from './kept-texts';
import { settleAssetUpdates } from './asset-update-settled';
import {
	commitmentTxid,
	type AssetUpdateMember
} from './asset-update-given-up';

/** The `metadata` row of the assets that a conversion of the funding `parent` puts into a final channel. */
const finalAssetsKey = (
	id: string,
	parent: { txid: string; outputIndex: number }
): string => `final-assets/${id}/${parent.txid}:${parent.outputIndex}`;

const boundWallet = Symbol('final wallet binding');
const walletFiles = Symbol('final wallet files');

/** Owner read/write only: the mode for a file holding this wallet's data. */
const OWNER_ONLY_FILE_MODE = 0o600;

/** Payment keys read per query by paymentsNewestFirst. */
const PAYMENT_KEY_BATCH = 500;

/** Rows read per query by _rowsInBatches. */
const HISTORY_ROW_BATCH = 500;

/** Derives the key payments.metadata_tags are computed under. */
const METADATA_TAG_INFO = 'beignet-payment-metadata-tag-v1';

/** Hex characters kept of each metadata tag's HMAC. */
const METADATA_TAG_HEX = 32;

const QUEUE_COLUMNS =
	'id, bolt11, priority, status, amount_sats, max_fee_sats, metadata, error, created_at, completed_at';
/** A payment_queue row the queue no longer dispatches. */
const QUEUE_FINISHED = "status NOT IN ('queued', 'dispatching')";
/** When a row finished; idx_payment_queue_finished indexes this expression. */
const QUEUE_FINISHED_AT = 'COALESCE(completed_at, created_at)';

/** A payment_queue row, as the CLI payment queue stores it. */
export interface IQueueEntryRow {
	id: string;
	bolt11: string;
	priority: number;
	status: string;
	amountSats?: number;
	maxFeeSats?: number;
	metadata?: string;
	error?: string;
	createdAt: number;
	completedAt?: number;
}

/** A payment row's key from paymentsNewestFirst; load() decodes the row. */
export interface IStoredPaymentRef {
	paymentHash: string;
	createdAt: number;
	/** Null when the row is gone or cannot be decoded. */
	load(): IPaymentInfo | null;
}

interface IRevokedHtlcSnapshotRow {
	channel_id: string;
	commitment_number: string;
	htlcs_json: string;
}

interface IFinalDaemonOpening {
	candidate: IFinalOpeningCandidate;
	session: IFinalOpeningSession;
	funding?: Buffer;
	exitToBroadcast?: Buffer;
	/** The request's wallet write failed, so its caller broadcast nothing; set until a request succeeds. */
	exitUnsaved?: true;
	readyExchanged?: true;
}

interface IFinalOpeningRecord {
	candidate: IFinalOpeningCandidate;
	nonces: IFinalOpeningNonces;
	nonceKey: Buffer;
}

/**
 * The verified openings each store keeps per kind, least recently used first
 * out (#2187 Before Step 6, the memo PR, section 2), as the journals of
 * `final-device-journal.ts`. 64 since #2187 Step 6d (2.1): at 8 the
 * per-block scans of nine openings of a kind checked each in full at every
 * pass. A module object, so a test can set the bound; no barrel exports it.
 */
export const openingMemo = { held: 64 };

/** What a fully verified opening read depended on: both stored rows, the locator and the live key index. */
interface IVerifiedOpeningKey {
	record: string;
	nonces: string;
	channel: string;
	outpoint: string;
	index: number | null;
}

/** The current type without its funding, as the memo keeps it. */
type IChannelTypeView = Omit<IFinalChannelType, 'funding'>;
interface IChannelTypeState {
	openingAsset: boolean;
	records: IFinalChannelTypeRecord[];
	current: IChannelTypeView;
}
/** The plain final Taproot type without the SCID alias bit, the only plain type after an asset one. */
const PLAIN_TYPE_WITHOUT_ALIAS = '0100000000000000000000';
/** The dust limit both sides of a plain opening need to turn asset, as the asset type has it. */
const ASSET_DUST_LIMIT = Number(AUXILIARY_CHANNEL_DUST_LIMIT);
const copyJson = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

function parentOutpoint(funding: IFinalFundingReference): string {
	return (
		Transaction.fromHex(funding.fundingTxHex).getId() +
		':' +
		funding.fundingOutputIndex
	);
}

const candidateTxid = (c: { funding: IFinalFundingReference }): string =>
	Transaction.fromHex(c.funding.fundingTxHex).getId();

/** What `tx` spends, with the scripts that the transactions `known` have. */
function inputsOf(tx: Transaction, known: readonly string[]): IFundingInput[] {
	const scripts = new Map<string, Buffer>();
	for (const hex of known) {
		const from = Transaction.fromHex(hex);
		for (const [n, { script }] of from.outs.entries())
			scripts.set(from.getId() + ':' + n, script);
	}
	return tx.ins.map(({ hash, index }) => {
		const txid = txidToDisplayHex(hash);
		return { txid, vout: index, script: scripts.get(txid + ':' + index) };
	});
}

function spliceIntentOutpoints(a: IFinalSpliceAttempt): string[] {
	return a.intent.inputs.map(
		(input): string =>
			Transaction.fromHex(input.prevTxHex).getId() + ':' + input.vout
	);
}

/** The family a splice of `parent`, a `txid:vout`, binds its wallet inputs to. */
function spliceFamily(channelId: string, parent: string): string {
	const [txid, index] = parent.split(':');
	const hash = Buffer.from(txid, 'hex').reverse();
	return finalSpliceWalletFamily(
		Buffer.from(channelId, 'hex'),
		hash,
		hash,
		Number(index)
	);
}

/**
 * A conversion whose own wallet inputs go back to the device (#2308): it
 * was reverted by any of the three causes (a conflict, a close of its
 * parent, a conflict after an undone adoption), or dropped with no release
 * record. A drop is written only before the release, and the release is on
 * disk before any witness of this side leaves, so a dropped candidate can
 * never be completed.
 */
function conversionInputsEnded(c: IFinalConversionState): boolean {
	return (
		!!c.reverted || !!c.parentClosed || !!c.stuck || (c.dropped && !c.released)
	);
}

/**
 * A released conversion's end as the host hears it (#2151 Step 6c2,
 * section 2.4): a revert's conflict, a parent close (the close's txid and
 * height, and the candidate's shared input it spent) or a stuck row's
 * conflict; undefined while it has not ended.
 */
function endedConversion(
	c: IFinalConversionState
): IEndedConversion | undefined {
	const f = c.funding;
	if (!f) return undefined;
	const conflict = (
		cause: IEndedConversion['cause'],
		txid: string,
		inputIndex: number,
		height: number,
		localInput = f.localInputs.includes(inputIndex)
	): IEndedConversion => ({
		digest: c.digest,
		candidate: c.candidate.fundingTxid,
		candidateIndex: c.candidate.outputIndex,
		stateNumber: c.stateNumber,
		attempt: f.attempt,
		direction: c.candidate.type === 'asset' ? 'to-asset' : 'to-bitcoin',
		cause,
		conflict: { txid, inputIndex, height },
		localInput,
		told: !!c.revertTold
	});
	if (c.reverted)
		return conflict(
			'conflict',
			c.reverted.conflictTxid,
			c.reverted.inputIndex,
			c.reverted.height
		);
	// The close spent the shared input, which is no one's own.
	if (c.parentClosed)
		return conflict(
			'parent-close',
			c.parentClosed.closeTxid,
			f.sharedIndex,
			c.parentClosed.height,
			false
		);
	if (c.stuck)
		return conflict(
			'stuck',
			c.stuck.conflictTxid,
			c.stuck.inputIndex,
			c.stuck.height
		);
	return undefined;
}

interface IFinalOpeningRow {
	channel_id: string;
	funding_outpoint: string;
	record_json: string;
	nonces_json: string;
}

/** What paymentsNewestFirst tests a row on besides its age. */
export interface IPaymentRowMatch {
	status?: string;
	direction?: string;
	/** A metadata key the payment holds, holding this value when one is set. */
	metadata?: { key: string; value?: string };
}

/**
 * chmod `filePath` to 0600 when it exists and any group/other bit is set.
 * Never throws: a missing sidecar and a filesystem that refuses chmod both
 * leave the file as it is.
 */
function restrictFileMode(filePath: string): void {
	const fs = nodeFs();
	try {
		const current = fs.statSync(filePath).mode & 0o777;
		if ((current & ~OWNER_ONLY_FILE_MODE) !== 0) {
			fs.chmodSync(filePath, OWNER_ONLY_FILE_MODE);
		}
	} catch {
		// Missing sidecar, or a filesystem without permission bits.
	}
}

function columnNames(db: Database.Database, table: string): Set<string> {
	const rows = db.pragma(`table_info(${table})`) as Array<{ name: string }>;
	return new Set(rows.map((row) => row.name));
}

/** Issue #2098, step 7: the fields that mark a forward with an asset leg. */
type ForwardingAuxiliaryFields = Pick<
	IForwardingEvent,
	| 'auxiliary'
	| 'inAuxiliaryAmount'
	| 'inWireAmountMsat'
	| 'outAuxiliaryAmount'
	| 'outWireAmountMsat'
	| 'nextHopScid'
	| 'inAllocations'
	| 'outAllocations'
>;

/** #2187 Step 5a: a leg's allocations with their units as decimal strings. */
function allocationsToJson(
	allocations: IForwardingEvent['outAllocations']
): { assetId: string; units: string }[] | undefined {
	return allocations?.map((a): { assetId: string; units: string } => ({
		assetId: a.assetId,
		units: a.units.toString()
	}));
}

/**
 * #2187 Step 5a (section 9): a leg's allocations read back, only as an
 * array of a 64-hex asset id and a decimal units string each; anything
 * else is left out, so the row always reads.
 */
function allocationsFromJson(
	value: unknown
): { assetId: string; units: bigint }[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const read: { assetId: string; units: bigint }[] = [];
	for (const a of value as unknown[]) {
		const { assetId, units } = (a ?? {}) as Record<string, unknown>;
		if (
			typeof assetId !== 'string' ||
			!/^[0-9a-f]{64}$/.test(assetId) ||
			typeof units !== 'string' ||
			!/^(?:0|[1-9][0-9]*)$/.test(units)
		)
			return undefined;
		read.push({ assetId, units: BigInt(units) });
	}
	return read;
}

/**
 * Issue #2098, step 7: what marks a forward with an asset leg, as the
 * forwarding_events.auxiliary_json column holds it: bigints as decimal
 * strings. Undefined, and the column NULL, for an ordinary forward.
 */
function forwardingAuxiliaryToJson(
	event: Omit<IForwardingEvent, 'id'>
): string | undefined {
	if (event.auxiliary !== true) return undefined;
	return JSON.stringify({
		inAuxiliaryAmount: event.inAuxiliaryAmount?.toString(),
		inWireAmountMsat: event.inWireAmountMsat?.toString(),
		outAuxiliaryAmount: event.outAuxiliaryAmount?.toString(),
		outWireAmountMsat: event.outWireAmountMsat?.toString(),
		nextHopScid: event.nextHopScid,
		inAllocations: allocationsToJson(event.inAllocations),
		outAllocations: allocationsToJson(event.outAllocations)
	});
}

/** The fields forwardingAuxiliaryToJson stored, read back. */
function forwardingAuxiliaryFromJson(
	json: string | null
): ForwardingAuxiliaryFields {
	if (json === null) return {};
	const stored = JSON.parse(json) as Record<string, unknown>;
	const amount = (key: string): bigint | undefined =>
		typeof stored[key] === 'string' ? BigInt(stored[key] as string) : undefined;
	const fields: ForwardingAuxiliaryFields = { auxiliary: true };
	const inUnits = amount('inAuxiliaryAmount');
	if (inUnits !== undefined) fields.inAuxiliaryAmount = inUnits;
	const inWire = amount('inWireAmountMsat');
	if (inWire !== undefined) fields.inWireAmountMsat = inWire;
	const outUnits = amount('outAuxiliaryAmount');
	if (outUnits !== undefined) fields.outAuxiliaryAmount = outUnits;
	const outWire = amount('outWireAmountMsat');
	if (outWire !== undefined) fields.outWireAmountMsat = outWire;
	if (typeof stored.nextHopScid === 'string') {
		fields.nextHopScid = stored.nextHopScid;
	}
	const inAllocations = allocationsFromJson(stored.inAllocations);
	if (inAllocations) fields.inAllocations = inAllocations;
	const outAllocations = allocationsFromJson(stored.outAllocations);
	if (outAllocations) fields.outAllocations = outAllocations;
	return fields;
}

/**
 * Add a column an older release's table lacks. A fresh database already has
 * it (_createTables), so the ALTER runs only when it is missing, and any
 * error it throws rolls the migration back rather than recording it done.
 */
function addColumnIfMissing(
	db: Database.Database,
	table: string,
	column: string,
	definition: string
): void {
	if (columnNames(db, table).has(column)) return;
	db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

/** A recovery_frames row as read; a header query leaves out the last two. */
interface IRecoveryFrameRow {
	sequence: unknown;
	writer_epoch: unknown;
	frame_hash: unknown;
	previous_hash: unknown;
	ciphertext?: unknown;
	created_at?: unknown;
}

// Decode EXACTLY or throw: SQLite column affinity does not enforce types, so
// a physically corrupt row (TEXT in a BLOB column, a float or string
// sequence) would otherwise be coerced into plausible bytes that chain
// verification then runs over (issue #317). Frame corruption always
// propagates; it is never routed through reportCorruptRow's skip path.
function frameRowLabel(row: IRecoveryFrameRow): string {
	return `recovery frame row ${String(row.sequence)}`;
}

function frameRowInt(
	row: IRecoveryFrameRow,
	value: unknown,
	field: string,
	min: number
): number {
	if (
		typeof value !== 'number' ||
		!Number.isSafeInteger(value) ||
		value < min
	) {
		throw new CorruptRecoveryRowError(
			`${frameRowLabel(row)}: ${field} is not an integer >= ${min}`
		);
	}
	return value;
}

function frameRowHash(
	row: IRecoveryFrameRow,
	value: unknown,
	field: string
): Buffer {
	if (!Buffer.isBuffer(value) || value.length !== 32) {
		throw new CorruptRecoveryRowError(
			`${frameRowLabel(row)}: ${field} is not a 32-byte buffer`
		);
	}
	return Buffer.from(value);
}

function decodeRecoveryFrameHeader(
	row: IRecoveryFrameRow
): IStoredRecoveryFrameHeader {
	return {
		sequence: frameRowInt(row, row.sequence, 'sequence', 1),
		writerEpoch: frameRowInt(row, row.writer_epoch, 'writer_epoch', 1),
		frameHash: frameRowHash(row, row.frame_hash, 'frame_hash'),
		previousFrameHash: frameRowHash(row, row.previous_hash, 'previous_hash')
	};
}

function decodeRecoveryFrameRow(row: IRecoveryFrameRow): IStoredRecoveryFrame {
	if (!Buffer.isBuffer(row.ciphertext) || row.ciphertext.length === 0) {
		throw new CorruptRecoveryRowError(
			`${frameRowLabel(row)}: ciphertext is not a non-empty buffer`
		);
	}
	return {
		...decodeRecoveryFrameHeader(row),
		ciphertext: Buffer.from(row.ciphertext),
		createdAt: frameRowInt(row, row.created_at, 'created_at', 0)
	};
}

function validateSecondPoint(
	point: string | undefined,
	terms: IFinalOpeningTerms
): void {
	if (
		point !== undefined &&
		(typeof point !== 'string' ||
			!/^(02|03)[a-f0-9]{64}$/.test(point) ||
			!isValidPublicKey(Buffer.from(point, 'hex')) ||
			point === terms.remoteBasepoints.firstPerCommitmentPoint)
	)
		throw new Error('Invalid negotiated second per-commitment point');
}

function preservesOpeningFields<T extends object>(older: T, newer: T): boolean {
	return (Object.keys(older) as (keyof T)[]).every(
		(field) => JSON.stringify(older[field]) === JSON.stringify(newer[field])
	);
}

/**
 * The plain splice attempts of one era (#2151 Step 5c2a, section 2), the
 * one era rule every reader applies: an attempt is in the era whose root
 * funding is `root` when its `intent.parent` is that root or the funding
 * of an adopted attempt already in the era. Every `begin` writes
 * `intent.parent` (v1.1 item 13), so an aborted attempt with no candidate
 * is placed as well. `attempts` is the whole `splice` scope in journal
 * order; the root is the opening's candidate for era 0 and record k's
 * funding for era k.
 *
 * The cross-era abort invariant (v1.1 item 18): were the previous era's
 * last attempt aborted and still awaiting its echo or its input release,
 * the new era's `begin` would pass the session's check, which reads this
 * era's attempts only, and then throw "Overlapping final splice
 * negotiations" in its `append`, which reads the whole scope. That cannot
 * happen: a conversion's `busy` (`finalSpliceQuiescent`) refuses while
 * such an attempt is the era's latest, so no record starts a new era
 * after one.
 */
function eraSpliceAttempts(
	attempts: readonly IFinalSpliceAttempt[],
	root: { fundingTxHex: string; fundingOutputIndex: number }
): IFinalSpliceAttempt[] {
	const key = (f: {
		fundingTxHex: string;
		fundingOutputIndex: number;
	}): string =>
		Transaction.fromHex(f.fundingTxHex).getId() + ':' + f.fundingOutputIndex;
	const era = new Set([key(root)]);
	return attempts.filter((a): boolean => {
		if (!era.has(key(a.intent.parent))) return false;
		if (a.adopted) era.add(key(a.candidate!.funding));
		return true;
	});
}

/**
 * The rows of one asset era (#2151 Step 5c2b1, section 2), the one era
 * rule every reader of the `asset-splice` scope applies, as
 * eraSpliceAttempts is for plain attempts. `records` is the whole scope in
 * journal order and `root` the era's root funding: the opening's for era
 * 0, record k's for era k. A begin (`peer-splice`) is in the era when its
 * parent is the root or a candidate the era already holds; so is an
 * `exit-proofs` receipt, whose candidate then joins the era, so a splice
 * of the era's child is placed too. The rows keyed by a receipt's digest
 * (`funding-reserved`, `funding-released`, `asset-splice-lock`,
 * `asset-splice-imported`) follow that receipt. Nothing else is placed:
 * construction rows name no parent and their readers key by txid, digest
 * or attempt, or take the last (v1.1 item 14), and update rows are cut by
 * state number. An era's candidates never spend another era's fundings, so
 * the eras' rows are disjoint.
 */
function assetEraRows<T extends { kind: string }>(
	records: readonly T[],
	root: { fundingTxHex: string; fundingOutputIndex: number }
): T[] {
	const key = (f: {
		fundingTxHex: string;
		fundingOutputIndex: number;
	}): string =>
		Transaction.fromHex(f.fundingTxHex).getId() + ':' + f.fundingOutputIndex;
	const era = new Set([key(root)]);
	const digests = new Set<string>();
	return records.filter((r): boolean => {
		const row = r as unknown as AssetEraRow;
		switch (row.kind) {
			case 'peer-splice':
				return era.has(key(row.parent));
			case 'exit-proofs': {
				const { parent, candidate, finalDigest } = row.evidence;
				if (!era.has(parent.fundingTxid + ':' + parent.outputIndex))
					return false;
				era.add(candidate.fundingTxid + ':' + candidate.outputIndex);
				digests.add(finalDigest);
				return true;
			}
			case 'funding-reserved':
			case 'funding-released':
			case 'asset-splice-imported':
				return digests.has(row.finalDigest);
			case 'asset-splice-lock':
				return digests.has(row.event.terms.finalDigest);
			default:
				return false;
		}
	});
}

/** How much of a final wallet's database has to be free, of the file and in bytes, before a start gives it back. A module object, so a test can set it. */
export const spareRoom = { part: 0.25, bytes: 16_000_000 };

/** Whether `txid` is either side's commitment of a member. */
const hasCommitment = (member: AssetUpdateMember, txid: string): boolean =>
	commitmentTxid(member, 'local') === txid ||
	commitmentTxid(member, 'remote') === txid;

/** An asset era's publishable receipts, from its rows (#2151 Step 5c2b1, section 2). */
function assetEraReceipts(
	rows: readonly AssetWalletJournalEvent[],
	channelId: string
): IAssetSpliceExitProofs[] {
	return publishableAssetSpliceEvidence(
		rows.filter(
			(r): r is AssetSpliceExitEvent =>
				r.kind === 'exit-proofs' ||
				r.kind === 'funding-reserved' ||
				r.kind === 'funding-released'
		),
		channelId
	);
}

/**
 * An asset era's funding info from its rows (#2151 Step 5c2b1, section
 * 2): its receipts, locks and imports replayed from the era's root, as era
 * 0's are from the opening.
 */
function assetEraFundingInfo(
	rows: readonly AssetWalletJournalEvent[],
	channelId: string,
	root: { fundingTxHex: string; fundingOutputIndex: number }
): ReturnType<typeof assetWalletFundingInfo> {
	const base = outpointOf(root);
	return assetWalletFundingInfo(
		rows,
		assetEraReceipts(rows, channelId),
		channelId,
		base.txid + ':' + base.outputIndex
	);
}

/**
 * An era's live funding, from the `splice` scope, the `asset-splice` scope
 * and the era's root (#2151 Step 5c2a, v1.1 item 3): `live` is the funding
 * of the era's latest adopted splice, else the root, and `active` is the
 * same by era 0's selection, null while an era splice is pending. The one
 * function behind `liveFinalFunding`, `loadFinalActiveFunding` and
 * `readChannelTypeRecords`, so the record writer's rule 6 and the record
 * reader accept exactly one parent. A plain era holds plain attempts only
 * and an asset era asset splices only, since each current type gets its
 * own kind of session. The asset source (#2151 Step 5c2b1, section 2) is
 * the era's latest imported asset splice: a candidate the peers adopted
 * but the wallet has not imported is still pending, so `active` is null
 * and `live` the funding before it (v1.1 item 20).
 */
function eraLiveFunding(
	scope: readonly IFinalSpliceAttempt[],
	assetScope: readonly AssetWalletJournalEvent[],
	root: IFinalFundingReference,
	channelId: string
): { live: IFinalFundingReference; active: IFinalFundingReference | null } {
	const attempts = eraSpliceAttempts(scope, root);
	const adopted = attempts.filter((a): boolean => !!a.adopted).at(-1);
	const asset = assetEraFundingInfo(
		assetEraRows(assetScope, root),
		channelId,
		root
	);
	const imported = asset.active?.candidate.funding;
	return {
		live: imported ?? (adopted ? adopted.candidate!.funding : root),
		active: asset.pending.length
			? null
			: imported ?? selectFinalFunding(root, attempts)
	};
}

/**
 * A generation 6 repair's streams beside the asset splice journal (#2151
 * Step 7, 9.1): each result key, its device scope and its text name.
 */
type RestoredStream = 'update' | 'splice' | 'channelType' | 'conversion';
const RESTORED_STREAMS: readonly (readonly [RestoredStream, string, string])[] =
	[
		['update', 'update', 'commitment'],
		['splice', 'splice', 'plain splice'],
		['channelType', 'channel-type', 'channel type'],
		['conversion', 'conversion', 'conversion']
	];

/** One stream's rows: the plain update log, or a lifecycle scope's. */
const streamRows = (scope: string): string =>
	scope === 'update'
		? 'final_channel_update_log WHERE'
		: `final_lifecycle_log WHERE scope='${scope}' AND`;

export class SqliteStorage implements IStorageBackend {
	assetSpliceReconnect(id: string, root: BIP32Interface, reportLock: boolean) {
		const authority = this.requireOpeningAuthority();
		this.assertAssetSpliceAuthority(authority);
		return assetSpliceReestablish(this, authority, id, root, reportLock);
	}

	assetSpliceUpdateHead(id: string) {
		this.assertAssetSpliceAuthority(this.requireOpeningAuthority());
		return assetSpliceUpdateHead(this, id);
	}

	assetSpliceUpdateBatch(
		id: string,
		root: BIP32Interface,
		height: bigint,
		changes: readonly AssetUpdateChange[],
		currentHeight: () => number | undefined,
		version: 1 | 2 = 1
	) {
		this.requireCurrentData(id);
		return new AssetSpliceUpdateBatch(
			this,
			this.requireOpeningAuthority(),
			id,
			root,
			height,
			changes,
			currentHeight,
			version
		);
	}

	releasedAssetSplice(channelId: string, attempt: string) {
		this.assertAssetSpliceAuthority(this.requireOpeningAuthority());
		return releasedAssetSplice(this, channelId, attempt);
	}
	assetSpliceSignatureRound(
		root: BIP32Interface,
		layout: IAssetSpliceLayout,
		verified: ReturnType<typeof verifyAssetSpliceCandidate>,
		localFundingKeyIndex: number
	): AssetSpliceSignatureRound {
		this.requireCurrentData(layout.channelId.toString('hex'));
		return new AssetSpliceSignatureRound(
			this,
			this.requireOpeningAuthority(),
			root,
			layout,
			verified,
			localFundingKeyIndex
		);
	}
	finalSpliceSession(id: string, root: BIP32Interface): FinalSpliceSession {
		if (!this.canUpdateFinalCommitments || this.db.inTransaction)
			throw new Error(
				'Splice requires the original update wallet and a top-level commit'
			);
		// The current type decides (#2151 Step 5c2a, section 3): a plain record
		// splices in its own era, and an asset record or opening is refused.
		if (this.assetChannel(id))
			throw new Error('Final splice requires a plain final channel');
		return new FinalSpliceSession(
			id,
			this,
			root,
			this.finalJournal(),
			this.requireOpeningAuthority(),
			() => this.readFinalSpliceAttempts(id).slice(-1)[0],
			() => this.releaseAbortedSpliceInputs([id])
		);
	}
	private finalJournal(): FinalDeviceJournal {
		if (
			(!this.updateWallet && !this.assetSpliceWallet) ||
			!this.walletIdentity ||
			!this.encryptionKey
		)
			throw new Error('Final journal requires an enrolled wallet');
		return new FinalDeviceJournal(
			this.db,
			this.encryptionKey,
			this.walletIdentity,
			this.openingAuthority,
			(id) => finalSignerLost(this, id)
		);
	}

	private db: Database.Database;
	private readonly dbPath: string;
	private readonly walletIdentity?: string;
	private readonly updateWallet: boolean;
	private readonly finalGeneration?: number;
	private openingAuthority: FinalOpeningAuthority | null = null;
	/** Public negotiation history excludes the local exit template, which later revocations can supersede. */
	loadFinalSpliceAttempts(id: string) {
		return this.readFinalSpliceAttempts(id).map(({ candidate, ...attempt }) => {
			if (!candidate) return { ...attempt, candidate: undefined };
			const { localExit: _exit, ...status } = candidate;
			return { ...attempt, candidate: status };
		});
	}
	private readFinalSpliceAttempts(id: string): IFinalSpliceAttempt[] {
		if (!this.updateWallet) return [];
		this.requireCurrentFinalDevice();
		// An asset current type has no plain splice (#2151). With a record,
		// the live attempts are the latest record's era's (#2151 Step 5c2a,
		// section 2): an earlier era's splices are its history, and their
		// views would not conserve the record's capacity.
		if (this.assetChannel(id)) return [];
		const all = this.spliceScopeAttempts(id);
		const latest = this.channelTypeState(id)?.records.at(-1);
		return latest ? eraSpliceAttempts(all, latest.funding) : all;
	}

	/**
	 * Every era's plain splice attempts, from the `splice` scope behind
	 * `updateWallet` only (#2151 Step 5c2a, v1.1 item 4): with no device gate
	 * and no type read, so the type readers, a backup copy and a transaction
	 * place an era's attempts as the original device does outside one.
	 */
	private spliceScopeAttempts(id: string): IFinalSpliceAttempt[] {
		if (!this.updateWallet) return [];
		return finalSpliceAttempts(
			id,
			this.finalJournal().read<FinalSpliceEvent>('splice', id).records
		);
	}

	/**
	 * The whole `asset-splice` scope behind the asset splice wallet only
	 * (#2151 Step 5c2b1, section 2), read as `spliceScopeAttempts` reads the
	 * plain one (5c2a v1.1 item 4): with no device gate and no type read, so
	 * the type readers, a backup copy and a transaction read it as the
	 * original device does outside one.
	 */
	private assetSpliceScope<T>(id: string): T[] {
		if (!this.assetSpliceWallet) return [];
		return this.finalJournal().read<T>('asset-splice', id).records;
	}

	/**
	 * The `asset-splice` rows of the asset era rooted at `root`, record k's
	 * funding for era k (#2151 Step 5c2b1, section 2): the one era rule, over
	 * the scope read behind the asset splice wallet only. Empty on another
	 * wallet.
	 */
	loadAssetEraRows(
		channelId: string,
		root: { fundingTxHex: string; fundingOutputIndex: number }
	): AssetEraRow[] {
		return assetEraRows(this.assetSpliceScope<AssetEraRow>(channelId), root);
	}

	/**
	 * Record `record`'s era's live funding (#2151 Step 5c2a, v1.1 item 3, and
	 * Step 5c2b1, section 2). A plain record's era holds no asset splice, so
	 * its `asset-splice` scope is not read.
	 */
	private eraLive(
		id: string,
		record: IFinalChannelTypeRecord,
		scope: readonly IFinalSpliceAttempt[] = this.spliceScopeAttempts(id)
	): { live: IFinalFundingReference; active: IFinalFundingReference | null } {
		return eraLiveFunding(
			scope,
			record.type === 'asset'
				? this.assetSpliceScope<AssetWalletJournalEvent>(id)
				: [],
			record.funding,
			id
		);
	}

	private assetWalletInputHistory(channelId: string) {
		return this.readAssetSpliceJournal<AssetWalletJournalEvent>(channelId);
	}
	private assetWalletFundingInfo(
		channelId: string,
		opening: IFinalDaemonOpening,
		records: readonly AssetWalletJournalEvent[],
		closingTxid?: string
	) {
		const base =
			Transaction.fromBuffer(opening.funding!).getId() +
			':' +
			opening.candidate.fundingOutputIndex;
		const exits = publishableAssetSpliceEvidence(
			records.filter(
				(r): r is AssetSpliceExitEvent =>
					r.kind === 'exit-proofs' ||
					r.kind === 'funding-reserved' ||
					r.kind === 'funding-released'
			),
			channelId
		);
		const info = assetWalletFundingInfo(records, exits, channelId, base);
		const closing = closingTxid
			? [...assetUpdateHistory(this, channelId).states.values()]
					.reverse()
					.flatMap((s): readonly AssetUpdateMember[] => s.members)
					.concat(exits.flatMap((e) => [e.parent, e.candidate]))
					.find((b) => hasCommitment(b, closingTxid))
			: undefined;
		return { ...info, closing };
	}

	loadAssetSpliceFundingInfo(channelId: string, closingTxid?: string) {
		this.assertAssetSpliceAuthority(this.requireOpeningAuthority());
		const typeRecord = this.channelTypeState(channelId)?.current.record;
		if (typeRecord?.type === 'asset') {
			// The record's era, from its own rows (#2151 Step 5c2b1, section 2):
			// its receipts, locks and imports, replayed from the record's
			// funding. The record's member stands in as `active` until an in-era
			// splice is imported. That stand-in names the member as both parent
			// and candidate, which no real receipt does, so it adopts nothing.
			const member = copyJson((typeRecord.seed as IFinalAssetSeed).members[0]);
			const rows = assetEraRows(
				this.assetSpliceScope<AssetWalletJournalEvent>(channelId),
				typeRecord.funding
			);
			const info = assetEraFundingInfo(rows, channelId, typeRecord.funding);
			// A close by a commitment on an in-era splice is found in its
			// receipt, as era 0's are (v1.1 item 4).
			const closing =
				closingTxid &&
				[
					...[...assetUpdateHistory(this, channelId).states.values()]
						.reverse()
						.flatMap((s): readonly AssetUpdateMember[] => s.members),
					member,
					...assetEraReceipts(rows, channelId).flatMap(
						(e): AssetUpdateMember[] => [e.parent, e.candidate]
					)
				].find((b) => hasCommitment(b, closingTxid));
			// A conversion held after its adoption reads as an asset splice's
			// reconciliation, so its refusals apply (#2151 Step 5b, v1.1 item
			// 7); an unreadable scope holds it.
			let held: boolean;
			try {
				held = this.conversionHeld(channelId);
			} catch {
				held = true;
			}
			return {
				...info,
				...(held && { reconciliation: true }),
				active: info.active ?? {
					minimumDepth: member.minimumDepth,
					channelId,
					finalDigest: (typeRecord.seed as IFinalAssetSeed).digest,
					stateNumber: typeRecord.stateNumber,
					parent: member,
					candidate: member
				},
				closing: closing || undefined
			};
		}
		const opening = this.openingMetadata(this.finalOpeningRecord(channelId));
		if (!opening?.funding || !opening.session.assetEvidence)
			throw new Error('Asset splice requires a funded opening');
		return this.assetWalletFundingInfo(
			channelId,
			opening,
			this.assetWalletInputHistory(channelId).records,
			closingTxid
		);
	}

	/** Whether this device may already have signed the agreed asset close (#2226). */
	assetCloseSigning(id: string): boolean {
		return assetCloseSigning(this.requireOpeningAuthority(), id);
	}

	/** One durable step of an asset channel's cooperative close (#2226). */
	assetCloseStep<T>(
		id: string,
		root: BIP32Interface,
		step: (close: AssetCloseSteps) => T
	): T {
		const authority = this.requireOpeningAuthority();
		this.assertAssetSpliceAuthority(authority);
		this.requireCurrentData(id);
		// Read before the commit: the asset journal's readers check the device
		// outside a transaction, and nothing else runs in between.
		const parent = assetCloseFunding(this, id);
		return this.db
			.transaction(() => {
				const row = this.finalOpeningRecord(id);
				if (!parent || !row || this.finalExitRequested(id, row.nonces))
					throw new Error('Funding is unavailable for cooperative close');
				const journal = this.finalJournal();
				const head = journal.read<IFinalSimpleCloseState>('simple-close', id);
				const previous = JSON.stringify(
					head.records[head.records.length - 1] ?? {}
				);
				const state = JSON.parse(previous) as IFinalSimpleCloseState;
				const result = step(
					new AssetCloseSteps(
						id,
						parent,
						authority,
						authority.closeNonceContext(row.nonceKey),
						root,
						state
					)
				);
				if (JSON.stringify(state) !== previous)
					journal.append('simple-close', id, head, state);
				return result;
			})
			.immediate();
	}

	assertAssetSpliceCanStart(channelId: string): void {
		this.assertAssetSpliceAuthority(this.requireOpeningAuthority());
		if (this.assetSpliceUpdateHead(channelId).inProgress)
			throw new Error('An asset commitment update is still in progress');
	}
	loadAdoptedAssetSpliceReceipt(channelId: string) {
		return requireAssetWalletParent(this.loadAssetSpliceFundingInfo(channelId));
	}
	reserveAssetSpliceWalletInputs(
		channelId: string,
		attempt: string,
		parent: string,
		selected: readonly string[]
	): void {
		this.assertAssetSpliceAuthority(this.requireOpeningAuthority());
		assetSpliceAttemptId(attempt);
		const inputs = checkedWalletInputs(selected);
		const opening = this.loadFinalDaemonOpening(channelId);
		// The opening's evidence is the asset base with no record only; a
		// record's era reserves on its own active funding, through the
		// funding info (#2151 Step 5c2b1, section 3).
		const recorded = this.hasChannelTypeRecord(channelId);
		if (
			!opening?.funding ||
			(!recorded && !opening.session.assetEvidence) ||
			opening.exitToBroadcast
		)
			throw new Error('Asset splice requires a live funded opening');
		const head = this.assetWalletInputHistory(channelId);
		const active = requireAssetWalletParent(
			recorded
				? this.loadAssetSpliceFundingInfo(channelId)
				: this.assetWalletFundingInfo(channelId, opening, head.records)
		);
		const funding = active?.candidate.funding ?? opening.candidate;
		const outpoint =
			Transaction.fromHex(funding.fundingTxHex).getId() +
			':' +
			funding.fundingOutputIndex;
		if (outpoint !== parent || inputs.includes(parent))
			throw new Error(
				'Asset splice wallet reservation differs from active funding'
			);
		const existing = assetWalletInputState(head.records).attempts.get(attempt);
		if (existing) {
			if (
				existing.aborted ||
				existing.parent !== parent ||
				!isDeepStrictEqual(existing.inputs, inputs)
			)
				throw new Error('Asset splice wallet input reservation changed');
			return;
		}
		const reserved = this.loadFinalSpliceWalletOutpoints();
		if (inputs.some((input) => reserved.has(input)))
			throw new Error('Wallet input is reserved by another asset splice');
		this.appendAssetSpliceEvent(channelId, head, {
			kind: 'wallet-inputs',
			attempt,
			parent,
			inputs
		} satisfies AssetWalletInputEvent);
	}
	releaseAssetSpliceWalletInputs(channelId: string, attempt: string): void {
		this.assertAssetSpliceAuthority(this.requireOpeningAuthority());
		assetSpliceAttemptId(attempt);
		const head = this.assetWalletInputHistory(channelId);
		const { attempts, irreversible, signedParents } = assetWalletInputState(
			head.records
		);
		const prior = attempts.get(attempt);
		if (
			!prior ||
			(!prior.aborted &&
				(signedParents.has(prior.parent) ||
					prior.inputs.some((input) => irreversible.has(input))))
		)
			throw new Error(
				'Cannot release an unknown or signed asset splice wallet input'
			);
		if (!prior.aborted)
			this.appendAssetSpliceEvent(channelId, head, {
				kind: 'wallet-inputs-aborted',
				attempt
			} satisfies AssetWalletInputEvent);
	}

	/**
	 * Every wallet outpoint a final splice or conversion holds. Since #2151
	 * Step 4c1 it includes the `funding-reserved` outpoints of every undropped
	 * conversion (section 6.3), read behind the conversion row count in
	 * generation 6 only. The read is strict: a conversion scope that does not
	 * read throws "Asset conversion records cannot be read; wallet funding is
	 * held", so sends, opens and splices fail closed. Fee bumps and claim
	 * sweeps pass `tolerant` (section 6.3): such a scope's
	 * reservations are left out, and `report` hears the text once per channel.
	 */
	loadFinalSpliceWalletOutpoints(options?: {
		tolerant?: boolean;
		report?: (text: string) => void;
	}): Set<string> {
		const reserved = this.spliceWalletOutpoints();
		if (this.supportsAssetConversion)
			this.addConversionReservations(reserved, options);
		return reserved;
	}

	/** The conversion reservations, added to `reserved` (section 6.3). */
	private addConversionReservations(
		reserved: Set<string>,
		options?: { tolerant?: boolean; report?: (text: string) => void }
	): void {
		for (const id of this.conversionChannels()) {
			let conversions: IFinalConversionState[];
			try {
				conversions = checkedFinalConversions(
					this.finalJournal().read<unknown>('conversion', id).records
				);
			} catch {
				if (!options?.tolerant)
					throw new Error(FINAL_CONVERSION_TEXTS.walletHeld);
				if (options.report && !this.walletHeldReported.has(id)) {
					this.walletHeldReported.add(id);
					try {
						options.report(FINAL_CONVERSION_TEXTS.walletHeld);
					} catch {
						// A report never changes the selection.
					}
				}
				continue;
			}
			// A reverted conversion's reservations are released at its row
			// (#2151 Step 6a, Q9): the conflict spends one of its inputs.
			for (const c of conversions) {
				// So are a parent-closed one's, its recorded cancel's inputs
				// included (#2151 Step 6c2, Q9): with the parent's output spent
				// 6 deep the candidate can never confirm. And a stuck one's
				// (section 3.5): the conflict spends one of its inputs, as a
				// revert's does, and a confirmation releases only a cancel's
				// added inputs, so nothing else would free the others.
				if (c.parentClosed || c.stuck) continue;
				if (!c.dropped && !c.reverted)
					for (const o of c.reserved ?? []) reserved.add(o);
				// A recorded cancel may be broadcast at any block while its
				// digest is released, so the inputs the host added to it stay
				// held until the revert or the confirmation (#2151 Step 6c1,
				// v1.1 item 8). The parser takes a cancel only after the
				// release, and a released digest is never dropped.
				if (c.cancelled && !c.reverted && !c.confirmed)
					for (const input of Transaction.fromHex(c.cancelled.transaction).ins)
						reserved.add(
							Buffer.from(input.hash).reverse().toString('hex') +
								':' +
								input.index
						);
				// Our recorded child may be sent after our candidate at any start
				// or absent tip while the digest is released, so its inputs, this
				// side's candidate outputs, stay held; so do its outputs, since a
				// spend of them is a descendant our cancel must outbid (#2151 Step
				// 6d, section 3 and S3). The revert and the confirmation free them,
				// as they free a cancel's added inputs.
				if (c.bumped && !c.reverted && !c.confirmed) {
					const child = Transaction.fromHex(c.bumped.transaction);
					for (const input of child.ins)
						reserved.add(
							Buffer.from(input.hash).reverse().toString('hex') +
								':' +
								input.index
						);
					const txid = child.getId();
					child.outs.forEach((_o, n): void => {
						reserved.add(txid + ':' + n);
					});
				}
			}
		}
	}

	/** The channels with conversion rows: one query, generation 6 only. */
	private conversionChannels(): string[] {
		if (!this.supportsAssetConversion) return [];
		return (
			this._stmt(
				"SELECT DISTINCT channel_id AS id FROM final_lifecycle_log WHERE scope = 'conversion' ORDER BY channel_id"
			).all() as { id: string }[]
		).map((r) => r.id);
	}

	private spliceWalletOutpoints(): Set<string> {
		const reserved = new Set<string>();
		const closed =
			(id: string) =>
			(parent: string): boolean =>
				this.spliceParentClosed(id, parent);
		if (this.assetSpliceWallet) {
			for (const c of this.loadFinalOpenings()) {
				// Every asset opening's, and every channel's whose current type
				// is an asset record (#2151 Step 5c2b1, v1.1 item 2): the whole
				// scope, since an aborted attempt reserves nothing and a funded
				// one keeps its inputs. A channel converted on to plain holds
				// only spent or aborted asset inputs, as a conversion requires
				// no pending splice.
				if (
					!this.loadAssetOpeningEvidence(c.channelId) &&
					this.channelTypeState(c.channelId)?.current.record?.type !== 'asset'
				)
					continue;
				for (const input of assetWalletInputState(
					this.assetWalletInputHistory(c.channelId).records,
					closed(c.channelId),
					this.lostFundingsOf(c.channelId)
				).reserved)
					reserved.add(input);
			}
			// A wallet of both kinds also reserves its plain splice inputs.
			if (!this.updateWallet) return reserved;
		}
		if (!this.canUpdateFinalCommitments) return reserved;
		// The current era's attempts hold every input a plain splice still
		// reserves (#2151 Step 5c2a, section 2): a conversion requires no
		// pending splice, so an earlier era holds only adopted attempts, whose
		// inputs are spent, and aborted ones, which reserve nothing. A close of
		// the parent ends an adopted attempt too: a reorg can undo its splice.
		for (const c of this.loadFinalOpenings()) {
			const lost = this.lostFundingsOf(c.channelId);
			for (const a of this.readFinalSpliceAttempts(c.channelId)) {
				if (
					a.aborted !== undefined ||
					(a.intent.inputs.length &&
						closed(c.channelId)(parentOutpoint(a.intent.parent))) ||
					(lost.size && a.candidate && lost.has(candidateTxid(a.candidate)))
				)
					continue;
				for (const input of spliceIntentOutpoints(a)) reserved.add(input);
			}
		}
		return reserved;
	}

	loadFinalActiveFunding(id: string): IFinalFundingReference | null {
		const opening = this.loadFinalDaemonOpening(id);
		if (!opening?.funding) return null;
		const latest = this.channelTypeState(id)?.records.at(-1);
		// With a record, the era's adopted splice, else the record's funding,
		// and none while an era splice is pending (#2151 Step 5c2a, section
		// 4, and Step 5c2b1, section 2), read ungated as the type readers are
		// (v1.1 item 4).
		if (latest) {
			const { active } = this.eraLive(id, latest);
			return active && copyJson(active);
		}
		const c = opening.candidate;
		return selectFinalFunding(
			{
				fundingTxHex: c.fundingTxHex,
				fundingOutputIndex: c.fundingOutputIndex,
				localFundingPubkey: c.localFundingPubkey,
				remoteFundingPubkey: c.remoteFundingPubkey,
				localFundingKeyIndex: opening.session.channelKeyIndex
			},
			this.readFinalSpliceAttempts(id)
		);
	}

	get [finalWalletStorage](): boolean {
		return this.walletIdentity !== undefined;
	}
	private get channelStateColumn(): 'state_json' | 'channel_state_v2' {
		return this.walletIdentity ? 'channel_state_v2' : 'state_json';
	}
	private onCorruptRow?: (error: unknown) => void;
	private unreadableAssetChannels: string[] = [];
	private encryptionKey?: Buffer;
	/**
	 * Without a storage key the payment rows are plaintext anyway, so a fixed
	 * key stands in. A row written that way is tagged again under the
	 * storage key when one is first set (_fillPaymentLookupColumns).
	 */
	private readonly metadataTagKey: Buffer;
	private corruptRowsSeen = 0;
	/** Prepared statements by SQL text, filled by _stmt. */
	private readonly statements = new Map<string, Database.Statement>();

	/**
	 * @param dbPath Path to the SQLite database file (or ':memory:').
	 * @param onCorruptRow Optional callback invoked when a row fails to
	 *   deserialize during a `loadAll*` call. The corrupt row is skipped so the
	 *   node still starts, but the callback makes the (silent) data loss visible
	 *   to operators.
	 * @param opts.encryptionKey Optional 32-byte key (see deriveStorageKey).
	 *   When set, sensitive payload columns are encrypted at rest with
	 *   AES-256-GCM; legacy plaintext rows remain readable and are rewritten
	 *   encrypted on open().
	 */
	constructor(
		dbPath: string,
		onCorruptRow?: (error: unknown) => void,
		opts?: {
			encryptionKey?: Buffer;
			[boundWallet]?: string;
			[walletFiles]?: IFinalWalletFiles;
		}
	) {
		this.walletIdentity = opts?.[boundWallet];
		this.finalGeneration =
			this.walletIdentity && JSON.parse(this.walletIdentity)[0];
		this.updateWallet =
			this.finalGeneration === 2 || this.finalGeneration === 6;
		if (this.walletIdentity) bindFinalNetwork(this, this.walletIdentity);
		const files =
			opts?.[walletFiles] ?? (this.walletIdentity && nodeWalletFiles);
		this.db = files
			? files.open(dbPath, { fileMustExist: true, timeout: 0 })
			: new (loadBetterSqlite3())(dbPath);
		this.dbPath = dbPath;
		this.onCorruptRow = onCorruptRow;
		this.encryptionKey = opts?.encryptionKey;
		this.metadataTagKey = hkdfKey(
			opts?.encryptionKey ?? Buffer.alloc(32),
			METADATA_TAG_INFO
		);
		// Before open() switches on WAL: SQLite creates the -wal and -shm
		// sidecars with the database file's own bits, so tightening the main
		// file first covers them from the start.
		if (!this.walletIdentity) this._restrictFileModes();
		// The claim builders reach the private branch readers here (#2151).
		registerFinalBranchReaders(this, {
			finalOutputClaimRecords: (id): { template: string; raw: string }[] =>
				this.finalJournal()
					.read<{ template: string; raw: string }>('output-claim', id)
					.records.map((r): { template: string; raw: string } => ({
						template: r.template,
						raw: r.raw
					})),
			finalBranchRows: (id) => this.finalBranchRows(id),
			finalChannelFundings: (id) => this.finalChannelFundings(id),
			loadFinalEraResolutionStates: (id, era) =>
				this.loadFinalEraResolutionStates(id, era),
			finalCurrentPeerStates: (id): IFinalPeerCommitment[] | null =>
				this.finalCurrentPeerStates(id),
			loadFinalPeerSecret: (id, height, point) =>
				this.loadFinalPeerSecret(id, height, point),
			finalConversion: (id, digest) => this.finalConversion(id, digest),
			finalConversionExits: (id) => this.finalConversions(id, true),
			finalConversionOfParent: (id, outpoint, txid) =>
				this.finalConversionOfParent(id, outpoint, txid),
			finalEraRecords: (id) => this.finalEraRecords(id),
			finalPlainBranchType: (id, branch) =>
				this.finalPlainBranchType(id, branch),
			finalOwnCommitmentRevoked: (id, era, height) =>
				this.finalOwnCommitmentRevoked(id, era, height),
			finalOwnStates: (id): ReturnType<IFinalBranchReaders['finalOwnStates']> =>
				this.finalOwnStates(id),
			markFinalDataLoss: (id, point): void => this.markFinalDataLoss(id, point),
			loadFinalPeerSecrets: (id) => this.loadFinalPeerSecrets(id),
			finalPeerSecretScope: (run) => this.finalPeerSecretScope(run),
			conversionRows: (id) => this.finalBranchRows(id, 'conversion'),
			conversionChannels: (): string[] => this.conversionChannels(),
			conversionTypeInput: (id, digest): IFinalChannelTypeInput =>
				this.conversionTypeInput(id, digest),
			checkFinalChannelType: (id, input, root): void =>
				this.checkFinalChannelType(id, input, root),
			recordFinalConversionLock: (id, digest, event, blockHeight): void =>
				this.recordFinalConversionLock(id, digest, event, blockHeight),
			recordFinalConversionConfirmed: (id, digest, txid, blockHash): boolean =>
				this.recordFinalConversionConfirmed(id, digest, txid, blockHash),
			closeAdoptedConversionAttempt: (id, sequence): void =>
				this.closeAdoptedConversionAttempt(id, sequence),
			// #2151 Step 6a (v1.1 items 3 and 6): the revert's writers and reader.
			revertFinalConversion: (id, digest, conflict): void =>
				this.revertFinalConversion(id, digest, conflict),
			closeRevertedConversionAttempt: (id, sequence): void =>
				this.closeRevertedConversionAttempt(id, sequence),
			revertedConversions: (id): IRevertedConversion[] =>
				this.revertedConversions(id),
			recordConversionRevertTold: (id, digest): boolean =>
				this.recordConversionRevertTold(id, digest),
			// #2151 Step 6b (section 2, section 6): the verdict's row, its
			// reader, and the revert writer's checks, dry.
			recordConversionConflict: (id, digest, conflict): boolean =>
				this.recordConversionConflict(id, digest, conflict),
			conversionConflict: (id, digest): IConversionConflict | undefined =>
				this.conversionConflict(id, digest),
			revertFinalConversionRefusal: (id, digest): string | undefined =>
				this.revertFinalConversionRefusal(id, digest),
			// #2151 Step 6c1 (section 2): the cancel's row and its reader.
			recordConversionCancelled: (id, digest, cancel): boolean =>
				this.recordConversionCancelled(id, digest, cancel),
			conversionCancelled: (id, digest): IConversionCancelled | undefined =>
				this.conversionCancelled(id, digest),
			// #2151 Step 6d (section 3): the bump's row and its reader.
			recordConversionBumped: (id, digest, bump): boolean =>
				this.recordConversionBumped(id, digest, bump),
			conversionBumped: (id, digest): IConversionBumped | undefined =>
				this.conversionBumped(id, digest),
			latestConversionReverted: (id): boolean =>
				this.latestConversionReverted(id),
			recordConversionRevertedConfirmed: (id, digest, txid, height): boolean =>
				this.recordConversionRevertedConfirmed(id, digest, txid, height),
			// #2366: a refused adoption's hold, its end and its read.
			recordConversionAdoptionRefused: (
				id,
				digest,
				blockHash,
				height
			): boolean =>
				this.recordConversionAdoptionRefused(id, digest, blockHash, height),
			recordConversionRefusedLeft: (id, digest): boolean =>
				this.recordConversionRefusedLeft(id, digest),
			conversionAdoptionRefused: (id): boolean =>
				this.conversionAdoptionRefused(id),
			// The claims' read: a failure counts as unrevoked (v1.5 item 1).
			candidateOwnRevoked: (id, height): boolean =>
				this.candidateOwnRevoked(id, height, false),
			conversionLockState: (
				id,
				digest
			): ReturnType<IFinalBranchReaders['conversionLockState']> =>
				this.conversionLockState(id, digest),
			conversionSeedHtlcIds: (
				id,
				digest
			): ReturnType<IFinalBranchReaders['conversionSeedHtlcIds']> =>
				this.conversionSeedHtlcIds(id, digest),
			releasedConversionAttempts: (
				id
			): { attempt: string; adopted: boolean }[] =>
				this.releasedConversionAttempts(id),
			releaseClosedSpliceInputs: (id, closeTxid, spends): void =>
				this.releaseClosedSpliceInputs(id, closeTxid, spends),
			conversionOfFunding: (
				id,
				txid
			): ReturnType<IFinalBranchReaders['conversionOfFunding']> =>
				this.conversionOfFunding(id, txid),
			typeLedgerHeight: (id): number | undefined => this.typeLedgerHeight(id),
			conversionHeld: (id): boolean => this.conversionHeld(id),
			conversionStatusRecords: (id): IConversionStatus | undefined =>
				this.conversionStatusRecords(id),
			finalFundingReferences: (id): IFinalFundingSource[] =>
				this.finalFundingReferences(id),
			noteLaterFundings: (id, tx): IFinalFundingSource['ref'][] =>
				this.noteLaterFundings(id, tx),
			fundingInputs: (id, txid): IFundingInputs | undefined =>
				this.fundingInputs(id, txid),
			noteFundingLost: (id, txid, lost): boolean =>
				this.noteFundingLost(id, txid, lost),
			lostFundings: (id): ReadonlySet<string> => this.lostFundingsOf(id),
			fundableOpenings: (): IFinalOpeningCandidate[] => this.fundableOpenings(),
			assetConversionParent: (id, digest) =>
				this.assetConversionParent(id, digest),
			recordConversionAttempt: (id, fields, assetIds) =>
				this.recordConversionAttempt(id, fields, assetIds),
			withdrawConversionAttempt: (id, sequence, attempt, reason) =>
				this.withdrawConversionAttempt(id, sequence, attempt, reason),
			withdrawOpenConversionAttempts: (reason) =>
				this.withdrawOpenConversionAttempts(reason),
			releaseEndedConversionInputs: (): void =>
				this.releaseEndedConversionInputs(),
			conversionAttemptRows: (id) => this.conversionAttemptRows(id),
			conversionAttemptOpen: (id) => this.conversionAttemptOpen(id),
			conversionAttemptRecorded: (id, attempt) =>
				this.conversionAttemptRecorded(id, attempt),
			openConversionAttempt: (id) => this.openConversionAttempt(id),
			conversionSigningAuthority: () => this.conversionSigningAuthority(),
			currentLedgerCommitments: (id, height) => {
				const current = this.channelTypeState(id)?.current;
				return current
					? this.currentLedgerCommitments(id, current, height)
					: null;
			},
			conversionAssetParent: (id) => this.conversionAssetParent(id),
			finalConversionCandidates: (id) =>
				this.finalConversions(id, true).map((c) => c.candidate.fundingTxid),
			// #2151 Step 6c2: the two ends' rows, their readers, and the
			// rebroadcast's and the stuck case's reads. Each calls the store's
			// own method, so a stub of that method is what the reader runs.
			conversionExitOrClosing: (id): boolean =>
				this.conversionExitOrClosing(id),
			conversionRebroadcastState: (
				id,
				digest
			): ReturnType<IFinalBranchReaders['conversionRebroadcastState']> =>
				this.conversionRebroadcastState(id, digest),
			recordConversionParentClosed: (id, digest, close): boolean =>
				this.recordConversionParentClosed(id, digest, close),
			closeParentClosedConversionAttempt: (id, sequence): void =>
				this.closeParentClosedConversionAttempt(id, sequence),
			endedConversions: (id): IEndedConversion[] => this.endedConversions(id),
			reconciledConversion: (id): IReconciledConversion | undefined =>
				this.reconciledConversion(id),
			recordConversionStuck: (id, digest, conflict): boolean =>
				this.recordConversionStuck(id, digest, conflict),
			candidateOwnRevocation: (
				id,
				height
			): ReturnType<IFinalBranchReaders['candidateOwnRevocation']> =>
				this.candidateOwnRevocation(id, height),
			finalAssetChannels: (settled): IFinalAssetChannels =>
				this.finalAssetChannels(settled)
		});
	}

	/** Initialize a separate physical format for a newly generated wallet. */
	static createFinalWallet(
		dbPath: string,
		binding: IFinalWalletBinding
	): SqliteStorage {
		const identity = finalWalletIdentity(dbPath, binding);
		const daemonGenerated = takeFinalDaemonGeneration(binding);
		if (
			(binding.finalCommitmentUpdates ||
				binding.dualFundedAssets ||
				binding.assetSplice ||
				binding.assetSpliceRecovery ||
				binding.assetConversion) &&
			!daemonGenerated
		)
			throw new Error(
				'This enrollment requires a freshly generated original wallet'
			);
		installFreshWallet(dbPath, (stagedPath) => {
			const staged = new SqliteStorage(stagedPath, undefined, binding);
			try {
				staged.open();
				installWalletMarker(staged.db, binding.encryptionKey, identity);
				installOpeningAuthority(
					stagedPath,
					dbPath,
					staged.db,
					binding.encryptionKey,
					identity,
					daemonGenerated
				);
				staged.checkpoint();
			} finally {
				staged.close();
			}
		});
		return SqliteStorage.openFinalWallet(dbPath, binding);
	}

	/** A channel frame identifies one funded opening and one authenticated prefix on this device. */
	createAssetChannelRecoveryFrame(channelId: string): RecoveryFrame {
		if (
			!this.canRecoverAssetSplice ||
			this.db.inTransaction ||
			!/^[0-9a-f]{64}$/.test(channelId)
		)
			throw new Error(
				'Asset channel recovery frames require the original recovery wallet'
			);
		const authority = this.requireOpeningAuthority();
		return this.db
			.transaction(() => {
				const { row, index } = this.assetRepairSource(this.db, channelId);
				this.verifyRepairOpening(row, index, authority);
				const journal = this.finalJournal();
				const splice = journal.read('asset-splice', channelId);
				const prior = journal.read<string>('asset-recovery-frame', channelId);
				const previous = prior.records[prior.sequence - 1];
				const frame: RecoveryFrame = {
					version: 6,
					writerEpoch: 1n,
					sequence: BigInt(prior.sequence + 1),
					previousFrameHash: prior.sequence
						? Buffer.from(previous, 'hex')
						: Buffer.alloc(32),
					timestamp: Date.now(),
					mutations: [],
					outboundMessages: [],
					durability: 'local',
					originalDeviceChannel: {
						channelId,
						channelIndex: index,
						fundingOutpoint: row.funding_outpoint,
						openingRecord: row.record_json,
						openingNonces: row.nonces_json,
						spliceSequence: splice.sequence,
						spliceHash: splice.hash,
						// Generation 6 frames head every stream (#2151 Step 7, 2.3).
						...(this.supportsAssetConversion && {
							streams: this.frameStreams(channelId, authority)
						})
					}
				};
				journal.append(
					'asset-recovery-frame',
					channelId,
					prior,
					hashFrame(encodeFrame(frame)).toString('hex')
				);
				return frame;
			})
			.immediate();
	}

	static repairAssetChannelFrame(
		dbPath: string,
		binding: IFinalWalletBinding,
		frame: RecoveryFrame
	) {
		if (
			(!binding.assetSpliceRecovery && !binding.assetConversion) ||
			frame.version !== 6
		)
			throw new Error(
				'Original-device recovery frames require a recoverable asset wallet'
			);
		const plaintext = encodeFrame(frame);
		const checkpoint = decodeFrame(plaintext, { originalDevice: true });
		const source = checkpoint.originalDeviceChannel!;
		const fingerprint = hashFrame(plaintext).toString('hex');
		const frameSequence = Number(checkpoint.sequence);
		return SqliteStorage.withAssetChannelRepair(
			dbPath,
			binding,
			source.channelId,
			(target, authority) => {
				const journal = target.finalJournal();
				const { records } = journal.read<string>(
					'asset-recovery-frame',
					source.channelId
				);
				const previous =
					frameSequence === 1
						? Buffer.alloc(32).toString('hex')
						: records[frameSequence - 2];
				if (
					records[frameSequence - 1] !== fingerprint ||
					previous !== checkpoint.previousFrameHash.toString('hex')
				)
					throw new Error(
						'Recovery frame differs from the original device checkpoint'
					);
				const splice = journal.read('asset-splice', source.channelId, {
					sequence: source.spliceSequence,
					hash: source.spliceHash
				});
				if (source.streams)
					target.checkFrameStreams(source.channelId, source.streams, authority);
				const openingRestored = target.repairFundedAssetOpening(
					{
						channel_id: source.channelId,
						funding_outpoint: source.fundingOutpoint,
						record_json: source.openingRecord,
						nonces_json: source.openingNonces
					},
					source.channelIndex,
					authority
				);
				return {
					channelId: source.channelId,
					openingRestored,
					snapshotSequence: source.spliceSequence,
					currentSequence: splice.sequence,
					frameSequence,
					...target.restoredFields(source.channelId, source.streams)
				};
			}
		);
	}

	/** Recover one funded channel from a replay-only SQLite backup into its original wallet. */
	static repairAssetSpliceChannel(
		dbPath: string,
		binding: IFinalWalletBinding,
		snapshotPath: string,
		channelId: string
	) {
		assertExistingWalletFile(snapshotPath);
		return SqliteStorage.withAssetChannelRepair(
			dbPath,
			binding,
			channelId,
			(target, authority) => {
				const Sqlite = loadBetterSqlite3();
				const source = new Sqlite(snapshotPath, {
					readonly: true,
					fileMustExist: true,
					timeout: 0
				});
				try {
					return source
						.transaction(() => {
							try {
								checkWalletFormat(
									source,
									target.encryptionKey!,
									target.walletIdentity!
								);
							} catch {
								throw new Error('Backup wallet identity or format is invalid');
							}
							authority.verifyAssetBackupLineage(
								source,
								target.encryptionKey!,
								target.walletIdentity!
							);
							const { row, index } = target.assetRepairSource(
								source,
								channelId
							);
							const openingRestored = target.repairFundedAssetOpening(
								row,
								index,
								authority
							);
							const { snapshotSequence, currentSequence, snapshot } =
								target.verifyBackupStreams(source, channelId, authority);
							return {
								channelId,
								openingRestored,
								snapshotSequence,
								currentSequence,
								...target.restoredFields(channelId, snapshot)
							};
						})
						.deferred();
				} finally {
					source.close();
				}
			}
		);
	}

	private static withAssetChannelRepair<T>(
		dbPath: string,
		binding: IFinalWalletBinding,
		channelId: string,
		repair: (target: SqliteStorage, authority: FinalOpeningAuthority) => T
	): T {
		const identity = finalWalletIdentity(dbPath, binding);
		if (
			(!binding.assetSplice &&
				!binding.assetSpliceRecovery &&
				!binding.assetConversion) ||
			!/^[0-9a-f]{64}$/.test(channelId)
		)
			throw new Error(
				'Asset channel repair requires its wallet binding and channel ID'
			);
		assertExistingWalletFile(dbPath);
		const key = Buffer.from(binding.encryptionKey);
		const target = new SqliteStorage(dbPath, undefined, {
			encryptionKey: key,
			[boundWallet]: identity
		});
		try {
			target.openBoundDatabase();
			target._restrictFileModes();
			target.openingAuthority = FinalOpeningAuthority.open(
				target.db,
				dbPath,
				key,
				identity
			);
			const authority = target.requireOpeningAuthority();
			authority.assertDaemonEnrollment();
			return target.db.transaction(() => repair(target, authority)).immediate();
		} finally {
			target.close();
		}
	}

	private assetRepairSource(source: Database.Database, id: string) {
		const row = source
			.prepare(
				'SELECT channel_id, funding_outpoint, record_json, nonces_json FROM final_opening_candidates WHERE channel_id=?'
			)
			.get(id) as IFinalOpeningRow | undefined;
		const locator = source
			.prepare(
				'SELECT channel_index FROM channel_key_indices WHERE channel_id=?'
			)
			.get(id) as { channel_index: number | string } | undefined;
		if (!row || !locator)
			throw new Error('Snapshot lacks this asset channel opening');
		return { row, index: this._decodeChannelIndex(locator.channel_index) };
	}

	private verifyRepairOpening(
		row: IFinalOpeningRow,
		index: number,
		authority: FinalOpeningAuthority
	) {
		const id = row.channel_id;
		const snapshot = this.readFinalOpening(row, () => index);
		const { session, signing } = snapshot.nonces;
		// In generation 6 the session, which the device's claim authenticates
		// whole, decides the type, so a plain opening passes (#2151 Step 7, 1.1).
		if (
			!(this.supportsAssetConversion ? session : session?.assetEvidence) ||
			!signing?.exit ||
			!signing.fundingTransaction ||
			!snapshot.nonces.localReady ||
			!snapshot.nonces.peerReady
		)
			throw new Error(
				this.supportsAssetConversion
					? 'A ready and funded opening is required in the backup'
					: 'A ready and funded asset opening is required in the backup'
			);
		authority.verifyAssetOpeningClaims(
			id,
			row.funding_outpoint,
			JSON.stringify(snapshot.candidate),
			JSON.stringify(session),
			signing.exit
		);
		for (const field of ['fundingLocal', 'fundingPeer'] as const) {
			if (
				!signing[field] ||
				signing[field] !==
					authority.fundingWitnessResult(id, field)?.toString('hex')
			)
				throw new Error(
					'Backup funding witness differs from the original device'
				);
		}
		if (signing.exitRequested && !authority.exitRequest(id))
			throw new Error('Backup exit decision differs from the original device');
		return { candidate: snapshot.candidate, session, signing };
	}

	private repairFundedAssetOpening(
		row: IFinalOpeningRow,
		index: number,
		authority: FinalOpeningAuthority
	): boolean {
		const id = row.channel_id;
		const { candidate, session, signing } = this.verifyRepairOpening(
			row,
			index,
			authority
		);
		const indices = this.loadAllChannelKeyIndices();
		if (
			indices.some((r) => (r.channelId === id) !== (r.channelIndex === index))
		)
			throw new Error('Backup key locator conflicts with an existing channel');
		if (!indices.some((r) => r.channelId === id))
			this.saveChannelKeyIndex(id, index);
		const current = this.finalOpeningRecord(id);
		if (current) {
			if (
				!isDeepStrictEqual(current.candidate, candidate) ||
				!isDeepStrictEqual(current.nonces.session, session) ||
				current.nonces.signing?.exit !== signing.exit ||
				current.nonces.signing?.fundingTransaction !==
					signing.fundingTransaction
			)
				throw new Error('Existing opening differs from the backup');
		} else {
			this.db
				.prepare(
					'INSERT INTO final_opening_candidates (channel_id, funding_outpoint, record_json, nonces_json) VALUES (?, ?, ?, ?)'
				)
				.run(id, row.funding_outpoint, row.record_json, row.nonces_json);
		}
		if (!this.finalOpeningRecord(id))
			throw new Error('Asset opening repair was not persisted');
		this.loadAllChannels();

		this.finalJournal().reconcile(
			id,
			this.supportsAssetSpliceRecovery,
			finalJournalScopes(this.supportsAssetConversion)
		);
		return !current;
	}

	/**
	 * The snapshot's rows of each stream are a prefix of the device's slots
	 * (#2151 Step 7, section 3): the asset splice journal alone before
	 * generation 6, with its one text; in generation 6 the plain update log
	 * and the three lifecycle streams too, a row past the device's exceeding
	 * it and any other mismatch or gap differing.
	 */
	private verifyBackupStreams(
		source: Database.Database,
		id: string,
		authority: FinalOpeningAuthority
	): {
		snapshotSequence: number;
		currentSequence: number;
		snapshot?: Record<RestoredStream, number>;
	} {
		const prefix = (scope: string, name?: string): number => {
			let n = 0;
			for (const row of source
				.prepare(
					`SELECT sequence,record FROM ${streamRows(
						scope
					)} channel_id=? ORDER BY sequence`
				)
				.iterate(id) as Iterable<{ sequence: number; record: string }>) {
				const device =
					row.sequence === ++n
						? authority.lifecycleRecord(scope + '/' + id + '/' + n)
						: undefined;
				if (device === null && name)
					throw new Error(`Backup ${name} history exceeds the original device`);
				if (device?.hash !== rowHash(row.record))
					throw new Error(
						`Backup ${
							name ?? 'splice'
						} history differs from the original device`
					);
			}
			return n;
		};
		const snapshotSequence = prefix('asset-splice');
		const currentSequence = this.db
			.prepare(
				`SELECT COUNT(*) FROM ${streamRows('asset-splice')} channel_id=?`
			)
			.pluck()
			.get(id) as number;
		if (!this.supportsAssetConversion)
			return { snapshotSequence, currentSequence };
		const snapshot = {} as Record<RestoredStream, number>;
		for (const [key, scope, name] of RESTORED_STREAMS)
			snapshot[key] = prefix(scope, name);
		return { snapshotSequence, currentSequence, snapshot };
	}

	/** The heads a generation 6 frame carries (#2151 Step 7, 2.2 and 2.4), the device-ahead rows pulled first. */
	private frameStreams(
		id: string,
		authority: FinalOpeningAuthority
	): IOriginalDeviceStreamHeads {
		const journal = this.finalJournal();
		const head = (
			scope: 'splice' | 'channel-type' | 'conversion'
		): IOriginalDeviceStreamHead => {
			const { sequence, hash } = journal.read(scope, id);
			return { sequence, hash };
		};
		const last = currentFinalJournal(
			this.db,
			authority,
			id,
			this.finalOpeningRecord(id)!.nonceKey
		);
		return {
			// The last record's hash chains the whole plain log (2.2).
			update: {
				sequence: last?.sequence ?? 0,
				hash: sha256(Buffer.from(last?.record ?? 'update/' + id)).toString(
					'hex'
				)
			},
			splice: head('splice'),
			channelType: head('channel-type'),
			conversion: head('conversion')
		};
	}

	/** A new-form frame's heads against the device (#2151 Step 7, 2.5): each lifecycle prefix read, the plain log's head against its slot. */
	private checkFrameStreams(
		id: string,
		streams: IOriginalDeviceStreamHeads,
		authority: FinalOpeningAuthority
	): void {
		const journal = this.finalJournal();
		journal.read('splice', id, streams.splice);
		journal.read('channel-type', id, streams.channelType);
		journal.read('conversion', id, streams.conversion);
		const { sequence, hash } = streams.update;
		const record = sequence
			? authority.lifecycleEntry('update/' + id + '/' + sequence)
			: 'update/' + id;
		if (record === null)
			throw new Error(
				'Recovery frame commitment history exceeds the original device'
			);
		if (sha256(Buffer.from(record)).toString('hex') !== hash)
			throw new Error(
				'Recovery frame commitment history differs from the original device'
			);
	}

	/** A generation 6 repair's result fields (#2151 Step 7, 9.1): the current type, each stream's source and device sequences, and a conversion scope that does not read. */
	private restoredFields(
		id: string,
		source?: Record<RestoredStream, number | IOriginalDeviceStreamHead>
	): {
		currentType?: 'plain' | 'asset';
		// The union spelled out, so the public result names no private alias.
		streams?: Record<
			'update' | 'splice' | 'channelType' | 'conversion',
			{ snapshotSequence?: number; currentSequence: number }
		>;
		unreadable?: string;
	} {
		if (!this.supportsAssetConversion) return {};
		// Last in the repair and inside its transaction (section 5): its pull
		// of the plain log comes before the counts.
		const { currentType, unreadable } = this.readRestoredByType(id);
		const streams = {} as NonNullable<
			ReturnType<SqliteStorage['restoredFields']>['streams']
		>;
		for (const [key, scope] of RESTORED_STREAMS) {
			const head = source?.[key];
			streams[key] = {
				...(head !== undefined && {
					snapshotSequence: typeof head === 'number' ? head : head.sequence
				}),
				currentSequence: this.db
					.prepare(`SELECT COUNT(*) FROM ${streamRows(scope)} channel_id=?`)
					.pluck()
					.get(id) as number
			};
		}
		return {
			currentType,
			streams,
			...(unreadable !== undefined && { unreadable })
		};
	}

	/**
	 * The read by type (#2151 Step 7, 4.2). A restore is never more
	 * permissive than a restart of the same device, and never stricter
	 * (4.3): the start's type read and the open's pull of the plain log
	 * throw the texts a restart refuses the wallet with, and so does the
	 * open's exit selection; a conversion scope that does not read is
	 * reported, as a restart holds that channel alone.
	 */
	private readRestoredByType(id: string): {
		currentType: 'plain' | 'asset';
		unreadable?: string;
	} {
		const authority = this.requireOpeningAuthority();
		const state = this.channelTypeState(id)!;
		const record = this.finalOpeningRecord(id)!;
		if (!record.nonces.session?.assetEvidence || state.records.length)
			currentFinalJournal(this.db, authority, id, record.nonceKey);
		let unreadable: string | undefined;
		try {
			this.finalConversions(id);
		} catch (error) {
			unreadable =
				FINAL_CONVERSION_TEXTS.unreadable +
				(error instanceof Error ? error.message : String(error));
		}
		// On the record the next open holds at its selection, F1's promises
		// moved forward in memory, so nothing is written (MUST R1).
		this.requestedFinalExit(
			id,
			{
				...record,
				nonces: {
					...record.nonces,
					...this.forwardReconnectPromises(id, record, authority)
				}
			},
			authority
		);
		return {
			currentType: state.current.type,
			...(unreadable !== undefined && { unreadable })
		};
	}

	/**
	 * Of which generation the wallet at `dbPath` is: 0 for an ordinary one, and
	 * undefined where there is none, or where another program has it open.
	 */
	static walletGeneration(
		dbPath: string,
		encryptionKey: Buffer,
		files = nodeWalletFiles
	): number | undefined {
		if (!files.exists(dbPath)) return undefined;
		const db = files.open(dbPath, {
			readonly: true,
			fileMustExist: true,
			timeout: 0
		});
		try {
			return storedWalletGeneration(db, encryptionKey);
		} catch (error) {
			if (isBusy(error)) return undefined;
			throw error;
		} finally {
			db.close();
		}
	}

	/**
	 * Make an existing ordinary wallet one that can hold assets, in its place:
	 * the same words, node, coins, history and open channels. It is one
	 * transaction of its database, and the signer is on the disk before that
	 * commits, so whenever the program dies the wallet is of the one kind or of
	 * the other. False: it is one already. A refusal is a `FinalWalletError`.
	 * `check` looks at the wallet first, and ends the upgrade by throwing.
	 */
	static upgradeToFinalWallet(
		dbPath: string,
		binding: IFinalWalletBinding,
		options: {
			files?: IFinalWalletFiles;
			check?: (wallet: SqliteStorage) => void;
		} = {}
	): { upgraded: boolean } {
		const identity = finalWalletIdentity(dbPath, binding);
		if (!binding.assetConversion)
			throw new Error('An upgrade makes a wallet with assetConversion');
		const files = options.files ?? nodeWalletFiles;
		assertExistingWalletFile(dbPath, files);
		const key = Buffer.from(binding.encryptionKey);
		const wallet = new SqliteStorage(dbPath, undefined, {
			encryptionKey: key,
			[walletFiles]: files
		});
		try {
			if (wallet.hold()) {
				checkWalletFormat(wallet.db, key, identity);
				return { upgraded: false };
			}
			wallet.open();
			const over = wallet.assertUpgradable();
			options.check?.(wallet);
			wallet.db
				.transaction(() => {
					for (const id of over) wallet.deleteChannel(id);
					wallet.install(key, identity, files);
				})
				.exclusive();
			wallet.checkpoint();
			return { upgraded: true };
		} finally {
			wallet.close();
		}
	}

	/**
	 * The way back: an ordinary wallet again, while no final channel holds coins.
	 * Those that are over leave the list. False: it is an ordinary one already.
	 */
	static downgradeFinalWallet(
		dbPath: string,
		binding: IFinalWalletBinding,
		files = nodeWalletFiles
	): { downgraded: boolean } {
		const identity = finalWalletIdentity(dbPath, binding);
		assertExistingWalletFile(dbPath, files);
		const wallet = new SqliteStorage(dbPath, undefined, {
			encryptionKey: Buffer.from(binding.encryptionKey),
			[boundWallet]: identity,
			[walletFiles]: files
		});
		let downgraded = false;
		let own = false;
		try {
			if (wallet.hold()) {
				wallet.open();
				const open = wallet.openFinalChannelIds();
				const signer = wallet.findSigner(files, open);
				own = !!signer;
				signer?.close();
				if (open.length)
					throw new FinalWalletError(
						'FINAL_CHANNEL_OPEN',
						'A channel that only this kind of wallet can have is open, or its ' +
							`coins are not home yet: ${open.join(', ')}`,
						open
					);
				removeWalletMarker(wallet.db);
				wallet.checkpoint();
				downgraded = true;
			}
		} finally {
			wallet.close();
		}
		// Also one that an earlier way back or an upgrade left behind.
		if (own) files.remove(dbPath + SIGNER_SUFFIX);
		else setSignerAside(dbPath, files);
		return { downgraded };
	}

	/** Take the file for this program alone until `close`, and say of which generation it is. */
	private hold(): number {
		try {
			this.db.pragma('locking_mode = EXCLUSIVE');
			return this.db
				.transaction(() => storedWalletGeneration(this.db, this.encryptionKey!))
				.exclusive();
		} catch (cause) {
			if (!isBusy(cause)) throw cause;
			throw new FinalWalletError(
				'WALLET_IN_USE',
				'Another program has this wallet open',
				[],
				{ cause }
			);
		}
	}

	/** The final format with a new signer, in the caller's transaction. */
	private install(
		key: Buffer,
		identity: string,
		files: IFinalWalletFiles
	): void {
		installWalletMarker(this.db, key, identity);
		enrollOpeningAuthority(
			this.db,
			this.dbPath,
			key,
			identity,
			files,
			this.freeChannelKeyIndex()
		);
	}

	/**
	 * Whether this ordinary wallet can become a final one: every row that coins
	 * hang on reads, with these words, and no asset channel of the older kind is
	 * left. Returns those whose close is settled for good: nothing in a final
	 * wallet can read them, so they leave the list with the upgrade.
	 */
	private assertUpgradable(): string[] {
		const over: string[] = [];
		let old: string[];
		try {
			const seen = this.corruptRowsSeen;
			const channels = this.loadAllChannels();
			const monitors = new Map(
				this.loadAllChainMonitors().map(({ channelId, state }) => [
					channelId,
					state
				])
			);
			this.loadAllPreimages();
			this.freeChannelKeyIndex();
			for (const table of ['metadata', 'wallet_data'])
				for (const { value } of this.db
					.prepare(`SELECT value FROM ${table}`)
					.all() as { value: string }[])
					this._dec(value);
			old = this.unreadableAssetChannelIds();
			if (!old.length && this.corruptRowsSeen > seen)
				throw new Error(`${this.corruptRowsSeen - seen} rows do not read`);
			for (const { channelId, state } of channels) {
				if (!carriesAssetState(state)) continue;
				const monitor = monitors.get(channelId);
				const settled =
					monitor?.monitorState === MonitorState.FULLY_RESOLVED &&
					!!monitor.commitmentBroadcast?.blockHeight;
				(settled ? over : old).push(channelId);
			}
		} catch (cause) {
			throw new FinalWalletError(
				'WALLET_ROW_UNREADABLE',
				`This wallet has data that does not read: ${
					cause instanceof Error ? cause.message : String(cause)
				}`,
				[],
				{ cause }
			);
		}
		if (old.length)
			throw new FinalWalletError(
				'OLD_ASSET_CHANNEL',
				'Close the asset channels of the older kind first, and wait until ' +
					`their closes are settled: ${old.join(', ')}`,
				old
			);
		return over;
	}

	/**
	 * The final channels that hold coins, or may: this side has signed their
	 * funding, and no close is over that it knows of.
	 */
	openFinalChannelIds(): string[] {
		const ids: string[] = [];
		this.readFinalOpenings(({ channelId }, { nonces }) => {
			if (
				nonces.signing?.fundingLocal !== undefined &&
				!finalCloseIsOver(this, channelId)
			)
				ids.push(channelId);
		});
		return ids;
	}

	/**
	 * This wallet's own signer, or null. It is refused where it has signed for a
	 * channel that the data here does not know: this data is an old copy then,
	 * and the newest needs the signer.
	 */
	private findSigner(
		files: IFinalWalletFiles,
		open: string[] = []
	): FinalOpeningAuthority | null {
		let signer: FinalOpeningAuthority | null = null;
		try {
			signer = FinalOpeningAuthority.find(
				this.db,
				this.dbPath,
				this.encryptionKey!,
				this.walletIdentity!,
				files
			);
			if (!signer) return null;
			const current = signer;
			const missing = signer.missingOpeningExits((id) => {
				const record = this.finalOpeningRecord(id);
				if (!record) return null;
				const { signing, session } = record.nonces;
				let known = signing;
				if (this.supportsAssetConversion && !signing?.fundingLocal) {
					// A plain channel's first update can replay the opening itself.
					if (!session?.assetEvidence) {
						const first = current.openingUpdate(id);
						const recovery =
							first && openingFromFirstUpdate(first, record.nonceKey);
						if (recovery && recovery.signing?.fundingTransaction)
							known = { ...recovery.signing, ...signing };
					}
					// Even before the first payment, committed funding witnesses can
					// be replayed if both commitments are here. Count that channel
					// before deciding whether a move or downgrade is safe.
					const funded = !current.matchesWitness(id, 'fundingLocal', undefined);
					if (funded || !current.matchesWitness(id, 'fundingPeer', undefined)) {
						if (!known?.outgoing || !known.peer) return null;
					}
					if (funded || known?.fundingLocal) open.push(id);
				}
				return known?.exit ? Buffer.from(known.exit, 'hex') : null;
			}, this.supportsAssetConversion);
			if (missing.length)
				throw new FinalWalletError(
					'WALLET_OUTDATED',
					'The database of this wallet is from before a channel was opened that ' +
						`its signer file knows. Put a newer one back: ${missing.join(
							', '
						)}`,
					missing
				);
			return signer;
		} catch (cause) {
			signer?.close();
			if (!isBusy(cause)) throw cause;
			throw new FinalWalletError(
				'WALLET_IN_USE',
				"Another program has this wallet's signer open",
				[],
				{ cause }
			);
		}
	}

	/** How a start found the signer: bound to these files, bound to them anew, made anew, or replaced after signer loss. */
	signerAtStart: 'kept' | 'bound' | 'made' | 'replaced' = 'kept';

	/** Takes what the person should know of a final wallet's files. */
	walletLog?: (message: string) => void;

	/**
	 * Compare a moved pair before binding the signer. A signer ahead of its
	 * database can replay the difference, one behind it cannot.
	 */
	private assertSignerCoversDb(signer: FinalOpeningAuthority): void {
		const signed = new Set(signer.signedOpenings());
		const open = this.openFinalChannelIds();
		const older = (): never => {
			throw new FinalWalletError(
				'SIGNER_MISSING',
				'The database has newer channel data than its signer, put the newest one back.',
				open
			);
		};
		for (const id of open)
			if (
				!finalSignerLost(this, id) &&
				!finalDataLoss(this, id) &&
				!signed.has(id)
			)
				older();
		// Only the tip of each append-only log needs to be present. The full
		// chains are read and checked by the journal when the wallet opens.
		for (const table of ['final_lifecycle_log', 'final_channel_update_log']) {
			const asset = table === 'final_lifecycle_log';
			const prefix = asset ? 'scope, channel_id' : 'channel_id';
			const rows = this.db
				.prepare(
					`SELECT ${
						asset ? 'scope' : "'update' AS scope"
					},channel_id,MAX(sequence) AS sequence,record FROM ${table} GROUP BY ${prefix}`
				)
				.all() as {
				scope: string;
				channel_id: string;
				sequence: number;
				record: string;
			}[];
			for (const { scope, channel_id: id, sequence, record } of rows) {
				if (finalSignerLost(this, id)) continue;
				if (
					!signer.matchesRecord(
						scope + '/' + id + '/' + sequence,
						rowHash(record)
					)
				)
					older();
			}
		}
		this.readFinalOpenings(({ channelId: id }, { nonces }) => {
			if (finalSignerLost(this, id) || finalDataLoss(this, id)) return;
			for (const field of ['fundingLocal', 'fundingPeer'] as const) {
				const saved = nonces.signing?.[field];
				if (saved && !signer.matchesWitness(id, field, saved)) older();
			}
			if (
				!nonces.session?.assetEvidence &&
				nonces.localReady &&
				nonces.peerReady
			) {
				for (const [field, side] of [
					['localReconnect', 'local'],
					['peerReconnect', 'peer']
				] as const) {
					const row = nonces[field];
					if (
						row &&
						!signer.coversReconnect(
							'channel-reestablish/' + side + '/' + id,
							row
						)
					)
						older();
				}
			}
		});
	}

	/** Replace a missing, damaged, older, or outdated signer with a fresh one after acceptLostSigner. */
	private replaceLostSigner(files: IFinalWalletFiles): FinalOpeningAuthority {
		const all = this.loadFinalOpenings().map((c) => c.channelId);
		this.db
			.transaction(() => {
				for (const id of all) {
					this.saveMetadata(finalSignerLostKey(id), '1');
					this.deleteMetadata(finalUnprovenKey(id));
					if (!finalCloseIsOver(this, id) && !finalDataLoss(this, id))
						this.saveMetadata(finalDataLossKey(id), finalDataLossRow());
				}
				enrollOpeningAuthority(
					this.db,
					this.dbPath,
					this.encryptionKey!,
					this.walletIdentity!,
					files,
					this.freeChannelKeyIndex()
				);
			})
			.exclusive();
		this.checkpoint();
		this.signerAtStart = 'replaced';
		return this.findSigner(files)!;
	}

	/**
	 * The signer for a start on this device. A wallet that was moved, or put back
	 * from a copy, is bound to its files anew. With an open final channel that
	 * takes the person's word, since two copies that run lose its coins, and
	 * the channel has to hear from its peer first whether the data here is the
	 * newest (final-data-loss.ts). Without one a signer that is missing, or is not
	 * this wallet's, is made anew as well. With `acceptLostSigner`, a missing,
	 * damaged, older, or outdated signer is replaced with a fresh one and open
	 * final channels are marked as lost data so nothing is ever signed for them.
	 */
	private signerForStart(
		onlyCopy: boolean,
		acceptLostSigner: boolean,
		files: IFinalWalletFiles
	): FinalOpeningAuthority {
		const open = this.openFinalChannelIds();
		let signer: FinalOpeningAuthority | null;
		try {
			signer = this.findSigner(files, open);
		} catch (error) {
			if (
				acceptLostSigner &&
				error instanceof FinalWalletError &&
				error.code === 'WALLET_OUTDATED'
			)
				return this.replaceLostSigner(files);
			throw error;
		}
		if (!signer) {
			if (open.length) {
				if (acceptLostSigner) return this.replaceLostSigner(files);
				throw new FinalWalletError(
					'SIGNER_MISSING',
					`The file ${this.dbPath + SIGNER_SUFFIX} that belongs to this ` +
						`wallet is missing or damaged, and a channel needs it: ${open.join(
							', '
						)}`,
					open
				);
			}
			this.db
				.transaction(() => {
					removeWalletMarker(this.db);
					this.install(this.encryptionKey!, this.walletIdentity!, files);
				})
				.exclusive();
			this.signerAtStart = 'made';
			return this.findSigner(files)!;
		}
		if (!signer.moved && !acceptLostSigner) return signer;
		try {
			if (this.supportsAssetConversion) this.assertSignerCoversDb(signer);
		} catch (error) {
			signer.close();
			if (
				acceptLostSigner &&
				error instanceof FinalWalletError &&
				(error.code === 'SIGNER_MISSING' || error.code === 'WALLET_OUTDATED')
			)
				return this.replaceLostSigner(files);
			throw error;
		}
		if (!signer.moved) return signer;
		try {
			if (open.length && !onlyCopy)
				throw new FinalWalletError(
					'WALLET_MOVED',
					'This wallet was moved or restored from a copy. It starts once you ' +
						'say that no other copy of it runs: two that run can lose the ' +
						'coins in its channels',
					open
				);
			this.db.transaction(() => {
				for (const id of open)
					if (!finalDataLoss(this, id))
						this.saveMetadata(finalUnprovenKey(id), '1');
			})();
			signer.bind(this.freeChannelKeyIndex());
		} catch (error) {
			signer.close();
			throw error;
		}
		this.signerAtStart = 'bound';
		return signer;
	}

	/**
	 * Reopen a wallet with its authenticated node identity, chain and storage
	 * key. With `start` it is a node's start on this device (`signerForStart`);
	 * without it a wallet on other files than its own opens to be read.
	 */
	static openFinalWallet(
		dbPath: string,
		binding: IFinalWalletBinding,
		start?: {
			/** The person says that no other copy of this wallet runs. */
			onlyCopy?: boolean;
			/**
			 * The person accepts that a missing, damaged, older, or outdated
			 * signer is lost: create a fresh signer and mark pre-existing open
			 * final channels as lost data so nothing is ever signed for them.
			 */
			acceptLostSigner?: boolean;
			files?: IFinalWalletFiles;
			/** For what the person should know of, now and later. */
			log?: (message: string) => void;
		}
	): SqliteStorage {
		if (start?.acceptLostSigner && !binding.assetConversion)
			throw new Error('Replacing the signer requires a generation 6 wallet');
		const identity = finalWalletIdentity(dbPath, binding);
		const files = start?.files ?? nodeWalletFiles;
		assertExistingWalletFile(dbPath, files);
		const storage = new SqliteStorage(dbPath, undefined, {
			encryptionKey: Buffer.from(binding.encryptionKey),
			[boundWallet]: identity,
			[walletFiles]: files
		});
		storage.walletLog = start?.log;
		try {
			storage.open();
			storage.openingAuthority = start
				? storage.signerForStart(
						start.onlyCopy === true,
						start.acceptLostSigner === true,
						files
				  )
				: FinalOpeningAuthority.open(
						storage.db,
						dbPath,
						binding.encryptionKey,
						identity,
						files
				  );
			try {
				storage.takeFromSigner();
				// Every call that names the channels reads this: where it fails once,
				// each of them would, and the peer's return does not change it. None
				// reads it of a channel whose data is known to be older.
				if (start)
					for (const id of storage.openFinalChannelIds())
						if (!finalDataLoss(storage, id))
							storage.loadFinalUpdateStatus(id, true);
			} catch (cause) {
				const channels = start ? storage.openFinalChannelIds() : [];
				if (!channels.length || isOfTheDisk(cause)) throw cause;
				throw new FinalWalletError(
					'SIGNER_MISSING',
					`The file ${dbPath + SIGNER_SUFFIX} does not fit the database ` +
						'beside it, which has more of a channel than it: put the newest ' +
						`one back (${cause instanceof Error ? cause.message : cause})`,
					channels,
					{ cause }
				);
			}
			// Last: a signer that does not fit was refused before anything is closed.
			if (storage.assetSpliceWallet && storage.openingAuthority)
				storage.closeSettledRounds();
			return storage;
		} catch (error) {
			storage.close();
			throw error;
		}
	}

	/**
	 * Check a private staged pair before replacing anything at the destination.
	 * A replay-only backup regains its binding only here and only from the
	 * original signer. The actual start still has to bind the new files.
	 * @internal
	 */
	static prepareFinalPairRestore(
		file: string,
		binding: IFinalWalletBinding,
		acceptLostSigner = false
	): void {
		const identity = finalWalletIdentity(file, binding);
		if (!binding.assetConversion)
			throw new Error('Only generation 6 supports pair restore');
		const key = Buffer.from(binding.encryptionKey);
		const storage = new SqliteStorage(file, undefined, {
			encryptionKey: key,
			[boundWallet]: identity
		});
		try {
			storage.open();
			const open = storage.openFinalChannelIds();
			const exists = nodeWalletFiles.exists(file + SIGNER_SUFFIX);
			if (exists) {
				try {
					restoreOpeningBinding(storage.db, file, key, identity);
				} catch (cause) {
					if (isOfTheDisk(cause)) throw cause;
					throw new FinalWalletError(
						'SIGNER_MISSING',
						'The signer file does not match this backup',
						open,
						{ cause }
					);
				}
				const signer = storage.findSigner(nodeWalletFiles);
				if (!signer)
					throw new FinalWalletError(
						'SIGNER_MISSING',
						'Invalid signer for this backup',
						open
					);
				try {
					storage.assertSignerCoversDb(signer);
				} finally {
					signer.close();
				}
			} else if (open.length) {
				if (!acceptLostSigner)
					throw new FinalWalletError(
						'SIGNER_MISSING',
						'This wallet needs its signer file to resume open final channels. Put it beside the backup, or accept the loss of that signer.',
						open
					);
				storage.replaceLostSigner(nodeWalletFiles).close();
			}
			storage.db.pragma('journal_mode = DELETE');
		} finally {
			storage.close();
		}
	}

	/** What the signer has of each final channel goes into the database, which can be older, and never newer. */
	private takeFromSigner(): void {
		if (this.assetSpliceWallet) {
			const journal = this.finalJournal();
			for (const c of this.loadFinalOpenings())
				if (!finalSignerLost(this, c.channelId))
					journal.reconcile(
						c.channelId,
						this.supportsAssetSpliceRecovery,
						finalJournalScopes(this.supportsAssetConversion)
					);
		}
		this.channelTypesReady = this.openingAuthority !== null;
		this.reconcileFinalUpdateOpenings();
		this.reconcileFinalExitRequests();
		this.releaseEndedSpliceInputs();
		if (this.canOpenDualFundedAssets) {
			this.openingAuthority!.assertEnforceableExits((id) =>
				this.openingExitBytes(id)
			);
			this.reconcileOpeningWitnesses();
			this.openingAuthority!.compactRetiredAssetStages();
		}
	}

	/**
	 * Owner-only permissions on the database file and its WAL/shm sidecars
	 * (issue #1004). Values are encrypted at rest, but the lookup columns
	 * (payment hashes, channel ids, peer pubkeys, gossip, the action log) are
	 * plaintext, and better-sqlite3 creates the file under the process umask,
	 * 0644 on a typical host. Only a file looser than 0600 is touched, so a
	 * deliberately read-only database stays read-only. Best effort: a chmod
	 * refused by a read-only or foreign filesystem must not stop the node,
	 * and this class has no logger to warn through; the CLI's umask and the
	 * data-directory check in BeignetNode carry the operator-facing signal.
	 * POSIX bits mean nothing on Windows, so nothing is done there.
	 */
	private _restrictFileModes(): void {
		if (this.dbPath === ':memory:' || process.platform === 'win32') return;
		for (const suffix of ['', '-wal', '-shm']) {
			restrictFileMode(`${this.dbPath}${suffix}`);
		}
	}

	/**
	 * True when a secret written here cannot be read out of the stored
	 * artifact: either an encryption key is configured, or the database is
	 * purely in memory and has no file to steal. Consulted by the writer
	 * lease (recovery 5.6), which refuses to persist its signing key into a
	 * file-backed database with no key configured.
	 */
	secretsEncryptedAtRest(): boolean {
		return this.encryptionKey !== undefined || this.dbPath === ':memory:';
	}

	private reportCorruptRow(error: unknown): void {
		// A missing encryption key is a configuration problem, not row
		// corruption - propagate instead of silently skipping every row.
		if (error instanceof StorageEncryptedError) {
			throw error;
		}
		this.corruptRowsSeen++;
		if (this.onCorruptRow) {
			this.onCorruptRow(error);
		}
	}

	/** Rows skipped by the forgiving loaders since open (issue #317). */
	corruptRowCount(): number {
		return this.corruptRowsSeen;
	}

	/**
	 * The asset channel rows the last loadAllChannels skipped because they
	 * did not decode, as channel id hex. A skipped asset channel is neither
	 * run nor watched, so startup reads this and refuses instead of going on
	 * without it.
	 */
	unreadableAssetChannelIds(): string[] {
		return [...this.unreadableAssetChannels];
	}

	/**
	 * Decode a hex payload column EXACTLY or throw. Buffer.from(s, 'hex')
	 * silently truncates at the first malformed byte, so a corrupt column
	 * would otherwise be coerced into a short (or empty) buffer instead of
	 * being counted as corrupt (issue #317). Callers sit inside the per-row
	 * try/catch, so at runtime the row is still skipped and counted;
	 * recovery-critical readers refuse via corruptRowCount.
	 */
	private _hexColumn(value: string, label: string): Buffer {
		if (value.length === 0 || !/^([0-9a-f]{2})*$/i.test(value)) {
			throw new CorruptRecoveryRowError(`${label} is not valid hex`);
		}
		return Buffer.from(value, 'hex');
	}

	/** Encrypt a sensitive payload value when an encryption key is configured. */
	private _enc(value: string): string {
		return this.encryptionKey ? encryptValue(this.encryptionKey, value) : value;
	}

	/**
	 * Decrypt a sensitive payload value. Plaintext (pre-encryption) rows pass
	 * through unchanged so migration is lazy-safe. Encrypted rows without a
	 * configured key fail with a clear error rather than returning garbage.
	 */
	private _dec(
		value: string,
		open: (key: Buffer, row: string) => string = decryptValue
	): string {
		if (!isEncryptedValue(value)) return value;
		if (!this.encryptionKey) {
			throw new StorageEncryptedError();
		}
		return open(this.encryptionKey, value);
	}

	/**
	 * The statement for a fixed SQL string, prepared on first use. better-
	 * sqlite3 does not cache, so prepare() parses and plans the SQL on every
	 * call. SQL built from per-call filters or IN lists, and the passes
	 * open() runs once, go to db.prepare, so the map stays bounded. Nothing
	 * iterate()s a cached statement: an iterator left unfinished keeps it
	 * busy, and every later call on it throws.
	 */
	private _stmt(sql: string): Database.Statement {
		let statement = this.statements.get(sql);
		if (!statement) {
			statement = this.db.prepare(sql);
			this.statements.set(sql, statement);
		}
		return statement;
	}

	/**
	 * Every row of a table that only grows with history, in rowid order (the
	 * order a plain scan returns), read a batch at a time. A loader that
	 * decodes as it goes then never holds every raw row beside its decoded
	 * copy (issue #1861). Each batch is a whole all(), so no statement is
	 * left busy while the caller decodes or reports a corrupt row.
	 */
	private *_rowsInBatches<T>(table: string, columns: string): Generator<T> {
		const first = this._stmt(
			`SELECT rowid, ${columns} FROM ${table} ORDER BY rowid LIMIT ?`
		);
		const next = this._stmt(
			`SELECT rowid, ${columns} FROM ${table} WHERE rowid > ? ` +
				'ORDER BY rowid LIMIT ?'
		);
		let rows = first.all(HISTORY_ROW_BATCH) as Array<T & { rowid: number }>;
		for (;;) {
			for (const row of rows) yield row;
			if (rows.length < HISTORY_ROW_BATCH) return;
			const after = rows[rows.length - 1].rowid;
			rows = next.all(after, HISTORY_ROW_BATCH) as Array<T & { rowid: number }>;
		}
	}

	private openBoundDatabase(): void {
		this.db.pragma('locking_mode = EXCLUSIVE');
		this.db
			.transaction(() => {
				checkWalletFormat(this.db, this.encryptionKey, this.walletIdentity);
				if (!this.supportsAssetConversion) {
					if (this.getSchemaVersion() !== SqliteStorage.CURRENT_SCHEMA_VERSION)
						throw new Error('Unsupported final wallet schema version');
					this._checkRequiredColumns();
					return;
				}
				const version = this.getSchemaVersion();
				if (version < 1 || version > SqliteStorage.CURRENT_SCHEMA_VERSION)
					throw new Error('Unsupported final wallet schema version');
				this._createTables();
			})
			.exclusive();
		this.db.pragma('journal_mode = WAL');
		this.db.pragma('synchronous = FULL');
		this.db.pragma('foreign_keys = ON');
	}

	open(opts?: { synchronous?: 'FULL' | 'NORMAL' }): void {
		// Installing the final format happens only in a private staging file. A
		// bound open checks the complete format before any migration or rewrite.
		if (this.walletIdentity) {
			if (opts?.synchronous === 'NORMAL')
				throw new Error('Final wallet requires full synchronous writes');
			this.openBoundDatabase();
			this.loadAllChannels();
			// Every channel's plain log, whatever its type: a channel converted to
			// plain keeps its plain log under the opening's key.
			this.readFinalOpenings((candidate, record) => {
				if (this.updateWallet)
					verifyFinalJournal(this.db, candidate.channelId, record.nonceKey);
			});
			this._restrictFileModes();
			return;
		}
		checkWalletFormat(this.db);
		this.db.pragma('journal_mode = WAL');
		this.db.pragma(`synchronous = ${opts?.synchronous ?? 'FULL'}`);
		this.db.pragma('foreign_keys = ON');
		this.db.pragma('busy_timeout = 5000');
		this._createTables();
		this._fillPaymentLookupColumns();
		if (this.encryptionKey) {
			this._encryptExistingData();
			this._scrubMigratedPlaintext();
		}
		// The sidecars exist now; any left by an older release are tightened.
		this._restrictFileModes();
	}

	/**
	 * Checkpoint the WAL file, flushing all pending writes to the main database.
	 */
	checkpoint(): void {
		this.db.pragma('wal_checkpoint(TRUNCATE)');
	}

	close(): void {
		this.openingAuthority?.close();
		this.openingAuthority = null;
		this.db.close();
		this.statements.clear();
	}

	private reconcileForBackup(): void {
		this.reconcileFinalExitRequests(this.unsentExits);
		if (this.updateWallet || this.assetSpliceWallet) {
			const journal = this.finalJournal();
			for (const candidate of this.loadFinalOpenings())
				journal.reconcile(
					candidate.channelId,
					this.supportsAssetSpliceRecovery,
					finalJournalScopes(this.supportsAssetConversion)
				);
		}
	}
	/**
	 * Create a backup of the database to the specified destination path.
	 * Uses SQLite's online backup API for a crash-safe copy.
	 */
	async backup(destPath: string): Promise<void> {
		this.reconcileForBackup();
		await backUpWalletFile(
			this.db,
			destPath,
			this.encryptionKey,
			this.walletIdentity,
			(old, next) => this.checkOpeningBackupProgress(old, next)
		);
		// A backup is a copy of this database, plaintext lookup columns
		// included, created by SQLite under the process umask (issue #1004).
		if (process.platform !== 'win32') restrictFileMode(destPath);
	}

	/**
	 * Copy both the database and (for generation 6 wallets) its opening signer
	 * while running, in the safe order (database first, then signer), preserving
	 * origin binding without opening/closing live files via Node fs.
	 */
	async backupPair(
		destPath: string,
		options?: { overwrite?: boolean }
	): Promise<{ dbPath: string; signerPath: string | null }> {
		const dbPath = destPath.trim();
		if (!dbPath || dbPath === ':memory:')
			throw new Error('Invalid backup filename');
		if (this.dbPath !== ':memory:') {
			const fs = nodeFs();
			const live = new Set<string>();
			for (const file of [this.dbPath, this.dbPath + SIGNER_SUFFIX]) {
				for (const suffix of ['', '-wal', '-shm', '-journal']) {
					const info = fs.lstatSync(file + suffix, {
						bigint: true,
						throwIfNoEntry: false
					});
					if (info) live.add(String(info.dev) + '/' + String(info.ino));
				}
			}
			for (const file of [dbPath, dbPath + SIGNER_SUFFIX]) {
				const info = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
				if (info && live.has(String(info.dev) + '/' + String(info.ino)))
					throw new Error('Cannot overwrite live wallet files');
			}
		}
		if (
			!options?.overwrite &&
			nodeFs().lstatSync(dbPath, { throwIfNoEntry: false })
		)
			throw new Error('Backup destination already exists: ' + dbPath);
		if (!this.walletIdentity) {
			await this.backup(dbPath);
			return { dbPath, signerPath: null };
		}
		if (
			!this.supportsAssetConversion ||
			!this.openingAuthority ||
			!this.encryptionKey
		)
			throw new Error(
				'Pair backup requires the live generation 6 wallet signer'
			);
		this.reconcileForBackup();
		const signer = this.openingAuthority;
		await backUpWalletPair(
			this.db,
			signer,
			dbPath,
			this.encryptionKey,
			this.walletIdentity,
			options?.overwrite === true,
			(next) => {
				const find = next.prepare(
					'SELECT channel_id, funding_outpoint, record_json, nonces_json FROM final_opening_candidates WHERE channel_id=?'
				);
				return (
					signer.missingOpeningExits((id) => {
						const row = find.get(id) as IFinalOpeningRow | undefined;
						const signing =
							row && this.readBackupOpening(next, row).nonces.signing;
						if (
							!signing?.exit ||
							!signer.matchesWitness(
								id,
								'fundingLocal',
								signing.fundingLocal
							) ||
							!signer.matchesWitness(id, 'fundingPeer', signing.fundingPeer)
						)
							return null;
						return Buffer.from(signing.exit, 'hex');
					}, true).length === 0
				);
			},
			(old, next) => this.checkOpeningBackupProgress(old, next)
		);
		return { dbPath, signerPath: dbPath + SIGNER_SUFFIX };
	}

	private readBackupOpening(
		db: Database.Database,
		row: IFinalOpeningRow
	): IFinalOpeningRecord {
		return this.readFinalOpening(row, (id) => {
			const index = db
				.prepare(
					'SELECT channel_index FROM channel_key_indices WHERE channel_id=?'
				)
				.get(id) as { channel_index: number | string } | undefined;
			return index ? this._decodeChannelIndex(index.channel_index) : null;
		});
	}

	/** A backup may add either peer's artifacts in any order, but must preserve every released byte. */
	private checkOpeningBackupProgress(
		old: Database.Database,
		next: Database.Database
	): void {
		if (this.updateWallet || this.assetSpliceWallet)
			checkFinalLifecycleBackup(old, next);
		if (this.updateWallet) preserveFinalJournal(old, next);
		const select =
			'SELECT channel_id, funding_outpoint, record_json, nonces_json FROM final_opening_candidates';
		const find = next.prepare(select + ' WHERE channel_id=?');
		for (const row of old
			.prepare(select)
			.iterate() as Iterable<IFinalOpeningRow>) {
			const incoming = find.get(row.channel_id) as IFinalOpeningRow | undefined;
			if (!incoming)
				throw new Error('Cannot remove a final opening from its backup');
			const before = this.readBackupOpening(old, row);
			const after = this.readBackupOpening(next, incoming);
			const { signing, localReconnect, peerReconnect, ...promises } =
				before.nonces;
			if (
				JSON.stringify(before.candidate) !== JSON.stringify(after.candidate) ||
				!preservesOpeningFields(promises, after.nonces) ||
				!preservesReconnectNonce(localReconnect, after.nonces.localReconnect) ||
				!preservesReconnectNonce(peerReconnect, after.nonces.peerReconnect) ||
				(signing &&
					(!after.nonces.signing ||
						!preservesOpeningFields(signing, after.nonces.signing)))
			)
				throw new Error('Cannot roll back an opening recovery artifact');
		}
	}

	private finalOpeningKey(channelId: string, outpoint: string): Buffer {
		if (!this.walletIdentity || !this.encryptionKey)
			throw new Error('Final opening candidates require a bound final wallet');
		return hkdfKey(
			this.encryptionKey,
			JSON.stringify([
				'beignet-final-opening-candidate-v1',
				this.walletIdentity,
				channelId,
				outpoint
			])
		);
	}

	// Each read still takes both rows from the disk (kept-texts.ts has what they open to) and decodes them, reads the live key index, compares both cells' digests, the locator and the index with its channel's entry, and returns fresh objects.
	// The same funded opening is consulted many times during one splice proof exchange, and a plain parent during one conversion.
	// Each kind keeps one verified opening per channel, at most `openingMemo.held`, least recently used out, so plain reads never evict an asset one (#2187 Before Step 6, the memo PR, sections 2 and 6).
	private readonly verifiedOpenings = {
		asset: new Map<string, IVerifiedOpeningKey>(),
		plain: new Map<string, IVerifiedOpeningKey>()
	};
	/** The memo a read may reuse: an asset opening, or a generation 6 plain one with its session and signing record. */
	private openingMemo(
		nonces: IFinalOpeningNonces
	): 'asset' | 'plain' | undefined {
		if (!nonces.session || !nonces.signing) return undefined;
		if (nonces.session.assetEvidence)
			return this.assetSpliceWallet ? 'asset' : undefined;
		return this.finalGeneration === 6 ? 'plain' : undefined;
	}
	private readFinalOpening(
		row: IFinalOpeningRow,
		getIndex: (id: string) => number | null = (id) =>
			this.loadChannelKeyIndex(id)
	): IFinalOpeningRecord {
		const key = this.finalOpeningKey(row.channel_id, row.funding_outpoint);
		const plaintext = openedRow(this.db, key, row.record_json);
		const candidate: IFinalOpeningCandidate = JSON.parse(plaintext);
		const nonceKey = this.openingNonceKey(key, plaintext);
		const nonces = decodeOpeningNonces(
			candidate.channelId,
			openedRow(this.db, nonceKey, row.nonces_json)
		);
		const index =
			nonces.session || nonces.signing ? getIndex(candidate.channelId) : null;
		const memo = this.openingMemo(nonces);
		const proofKey: IVerifiedOpeningKey | undefined = memo
			? {
					record: rowDigest(this.db, row.record_json),
					nonces: rowDigest(this.db, row.nonces_json),
					channel: row.channel_id,
					outpoint: row.funding_outpoint,
					index
			  }
			: undefined;
		const held = memo && this.verifiedOpenings[memo];
		if (held && isDeepStrictEqual(proofKey, held.get(row.channel_id))) {
			// A hit compares the whole key with this channel's entry, and makes
			// the channel the most recently used of its kind (section 2).
			held.delete(row.channel_id);
			held.set(row.channel_id, proofKey!);
			return { candidate, nonces, nonceKey };
		}
		const evidence = nonces.session?.assetEvidence;
		if (evidence !== undefined) {
			if (
				(this.finalGeneration !== 3 && !this.assetSpliceWallet) ||
				(this.finalGeneration === 3 &&
					nonces.session?.updateLimits !== undefined) ||
				JSON.stringify(canonicalAssetOpeningEvidence(evidence)) !==
					JSON.stringify(evidence)
			)
				throw new Error('Invalid stored asset opening evidence');
		}
		const { encoded, fundingOutpoint } = evidence
			? this.validateBoundAssetOpening(
					candidate,
					Buffer.from(evidence.fundingRoot, 'hex')
			  )
			: validateFinalOpening(candidate);
		if (
			candidate.channelId !== row.channel_id ||
			fundingOutpoint !== row.funding_outpoint ||
			encoded !== plaintext
		)
			throw new Error('Invalid stored final opening candidate');
		if (nonces.session !== undefined) {
			const session = nonces.session;
			if (
				!session ||
				Object.keys(session).some(
					(k) =>
						![
							'channelKeyIndex',
							'peer',
							'terms',
							'assetEvidence',
							'updateLimits',
							'remoteSecondPerCommitmentPoint'
						].includes(k)
				) ||
				!session.terms ||
				!Number.isSafeInteger(session.channelKeyIndex) ||
				session.channelKeyIndex < 0 ||
				session.channelKeyIndex > 0x7fffffff ||
				session.peer === JSON.parse(this.walletIdentity!)[1] ||
				(nonces.signing &&
					canonicalTerms(nonces.signing.terms) !==
						canonicalTerms(session.terms)) ||
				!/^(02|03)[a-f0-9]{64}$/.test(session.peer) ||
				!isValidPublicKey(Buffer.from(session.peer, 'hex')) ||
				index !== session.channelKeyIndex
			)
				throw new Error('Invalid stored opening session');
			if (session.updateLimits !== undefined)
				validateUpdateLimits(session.updateLimits);
			validateSecondPoint(
				session.remoteSecondPerCommitmentPoint,
				session.terms
			);
			storedOpeningCommitment(candidate, session.terms, 'local', evidence);
			storedOpeningCommitment(candidate, session.terms, 'remote', evidence);
		}
		if (nonces.signing !== undefined)
			verifyOpeningSigning(candidate, nonces, index);
		verifyStoredReadiness(
			nonces,
			candidate.channelId,
			FeatureFlags.fromBuffer(
				Buffer.from(candidate.channelType, 'hex')
			).hasFeature(Feature.SCID_ALIAS)
		);
		if (held) {
			// Kept only once every check passed, as the most recently used; an
			// entry past the bound evicts the least recently used, whose next
			// read checks in full, as every read did before the memo (section 2).
			held.delete(row.channel_id);
			held.set(row.channel_id, proofKey!);
			if (held.size > openingMemo.held)
				held.delete(held.keys().next().value as string);
		}
		return { candidate, nonces, nonceKey };
	}

	private openingNonceKey(key: Buffer, encoded: string): Buffer {
		return hkdfKey(
			key,
			'beignet-final-opening-nonces-v1/' + rowDigest(this.db, encoded)
		);
	}

	/** Stream and authenticate every reservation, including on startup. */
	private readFinalOpenings(
		visit?: (
			candidate: IFinalOpeningCandidate,
			record: IFinalOpeningRecord
		) => void
	): void {
		if (!this.walletIdentity)
			throw new Error('Final opening candidates require a bound final wallet');
		const rows = this.db
			.prepare(
				'SELECT channel_id, funding_outpoint, record_json, nonces_json FROM final_opening_candidates ORDER BY channel_id'
			)
			.iterate() as Iterable<IFinalOpeningRow>;
		for (const row of rows) {
			const record = this.readFinalOpening(row);
			visit?.(record.candidate, record);
		}
	}

	private assertNoFinalOpeningConflict(id: string, state: IChannelState): void {
		const reservedId = this._stmt(
			'SELECT 1 FROM final_opening_candidates WHERE channel_id IN (?, ?, ?)'
		).get(
			id,
			state.channelId?.toString('hex') ?? null,
			state.temporaryChannelId.toString('hex')
		);
		if (reservedId)
			throw new Error('Channel id already reserved for a final opening');

		const outpoints = new Set<string>();
		const add = (hash: Buffer | null, index: number): void => {
			if (hash)
				outpoints.add(
					Buffer.from(hash).reverse().toString('hex') + ':' + index
				);
		};
		add(state.fundingTxid, state.fundingOutputIndex);
		add(state.spliceFundingTxid, state.spliceFundingOutputIndex);
		if (state.spliceInFlight)
			add(
				state.spliceInFlight.spliceTxid,
				state.spliceInFlight.newFundingOutputIndex
			);
		if (state.v2InFlight)
			add(state.v2InFlight.fundingTxid, state.v2InFlight.fundingOutputIndex);
		for (const attempt of state.v2PreviousAttempts ?? [])
			add(attempt.fundingTxid, attempt.fundingOutputIndex);
		for (const watch of state.preSpliceSpendWatches ?? [])
			outpoints.add(watch.txid + ':' + watch.outputIndex);
		for (const reverted of state.revertedSplices ?? [])
			outpoints.add(reverted.spliceTxid + ':' + reverted.newFundingOutputIndex);
		const reserved = this._stmt(
			'SELECT 1 FROM final_opening_candidates WHERE funding_outpoint = ?'
		);
		for (const outpoint of outpoints) {
			if (reserved.get(outpoint))
				throw new Error(
					'Channel funding outpoint already reserved for a final opening'
				);
		}
	}

	/** Remember the first unsigned candidate before beginning any signing session. */
	get canSignFinalOpening(): boolean {
		return this.openingAuthority !== null;
	}

	/** Original-device authority of the dedicated asset opening generation. */
	get canOpenDualFundedAssets(): boolean {
		return (
			(this.finalGeneration === 3 || this.assetSpliceWallet) &&
			this.canSignFinalOpening
		);
	}

	private get assetSpliceWallet(): boolean {
		return (
			this.finalGeneration === 4 ||
			this.finalGeneration === 5 ||
			this.finalGeneration === 6
		);
	}

	/** The enrolled format carries the recoverable asset channel type even when opened for reading. */
	get supportsAssetSpliceRecovery(): boolean {
		return this.finalGeneration === 5 || this.finalGeneration === 6;
	}

	/** The enrolled format runs plain final channels and recoverable asset channels side by side, also when opened for reading. */
	get supportsAssetConversion(): boolean {
		return this.finalGeneration === 6;
	}

	/** Only the live original of a generation 6 wallet can authorize records for either kind of channel. */
	get canConvertAssetChannels(): boolean {
		return this.supportsAssetConversion && this.canSignFinalOpening;
	}

	/** Only a wallet that holds asset splice channels stores their evidence, so another skips the read. */
	private assetChannel(id: string): boolean {
		return this.assetSpliceWallet && this.loadFinalChannelKind(id) === 'asset';
	}

	/**
	 * The kind of a final channel: its current type (#2151), from the latest
	 * `channel-type` record, else from the opening ('asset' when the opening
	 * session carries asset evidence), and null for an unknown channel or a
	 * wallet that is not final.
	 */
	loadFinalChannelKind(channelId: string): 'plain' | 'asset' | null {
		return this.channelTypeState(channelId)?.current.type ?? null;
	}

	/**
	 * A channel's current type: the latest `channel-type` record, else the
	 * opening, with the funding output it lives on. Null for an unknown
	 * channel or a wallet that is not final.
	 */
	loadFinalChannelType(channelId: string): IFinalChannelType | null {
		const state = this.channelTypeState(channelId);
		if (!state) return null;
		const { record, ...current } = state.current;
		// The live funding, which a host names as a conversion's parent: with
		// a record, its era's adopted splice, else the record's funding (#2151
		// Step 5c2a, section 4). Before the opening is funded, the channel
		// lives on the opening's output.
		const funding =
			this.liveFundingOutpoint(channelId) ??
			outpointOf(this.finalOpeningRecord(channelId)!.candidate);
		return {
			...current,
			funding,
			...(record && { record: copyJson(record) })
		};
	}

	/** The channel's authenticated `channel-type` records, oldest first. Empty outside generation 6. */
	loadFinalChannelTypeRecords(channelId: string): IFinalChannelTypeRecord[] {
		return copyJson(this.channelTypeState(channelId)?.records ?? []);
	}

	/**
	 * Record a channel's new type at state number N on a new funding output
	 * that spends its live funding. The writer computes the peer shachain at
	 * N and stores the completed record. Step 5a calls this at a conversion's
	 * adoption, once both peers locked its candidate; no other production
	 * path calls it. With the wallet root, the writer also checks that the
	 * seed's local nonces are this device's derivation, which needs the new
	 * funding's private key.
	 */
	appendFinalChannelType(
		channelId: string,
		input: IFinalChannelTypeInput,
		root: BIP32Interface
	): IFinalChannelTypeRecord {
		const record = this.checkedChannelTypeRecord(channelId, input, root);
		const journal = this.finalJournal();
		const head = journal.read('channel-type', channelId);
		// The device slot commits before the wallet row, so a failure between
		// them leaves a durable record that the next authenticated read pulls in.
		this.channelTypes.delete(channelId);
		try {
			journal.append('channel-type', channelId, head, record);
		} catch (e) {
			// Pull a committed device slot in now, since the claim fast path
			// counts the wallet's rows (#2151 step 2b).
			try {
				journal.read('channel-type', channelId);
			} catch {
				// The rethrown error below is the one the caller needs.
			}
			throw e;
		}
		return copyJson(record);
	}

	/**
	 * The record writer's checks, dry (#2151 Step 5a, amendment v2.1 item 4):
	 * every refusal of `appendFinalChannelType`, without the device slot or
	 * the append. @internal: reached through storage/final-branch-readers.ts.
	 */
	private checkFinalChannelType(
		channelId: string,
		input: IFinalChannelTypeInput,
		root: BIP32Interface
	): void {
		this.checkedChannelTypeRecord(channelId, input, root);
	}

	/** The completed record `appendFinalChannelType` would write, after every one of its rules. */
	private checkedChannelTypeRecord(
		channelId: string,
		input: IFinalChannelTypeInput,
		root: BIP32Interface
	): IFinalChannelTypeRecord {
		if (!this.canConvertAssetChannels)
			throw new Error(
				'Channel type records require an original conversion wallet'
			);
		if (this.db.inTransaction)
			throw new Error('Channel type records require a top-level commit');
		const opening =
			typeof channelId === 'string' && /^[0-9a-f]{64}$/.test(channelId)
				? this.finalOpeningRecord(channelId)
				: null;
		const session = opening?.nonces.session;
		const state = this.channelTypeState(channelId);
		if (
			!opening ||
			!session?.updateLimits ||
			!opening.nonces.signing?.fundingTransaction ||
			!opening.nonces.signing.exit ||
			!state
		)
			throw new Error('Channel type record requires a funded ready channel');
		let canonical: IFinalChannelTypeInput;
		try {
			canonical = canonicalFinalChannelTypeInput(input);
		} catch {
			throw new Error('Invalid channel type record');
		}
		// The last line (#2151 Step 6a, v1.1 item 6): no record's funding is
		// on a reverted candidate. The parser cannot see a record, and lock
		// rows are refused after a revert, so no production path reaches this.
		const adopting = outpointOf(canonical.funding).txid;
		if (
			this.finalConversions(channelId, true).some(
				(c): boolean => !!c.reverted && c.candidate.fundingTxid === adopting
			)
		)
			throw new Error(CONVERSION_REVERT_TEXTS.typeReverted);
		// Nor on a candidate a parent close ended (#2151 Step 6c2, v1.1 item
		// 7): the lock's unregister stops its adoption in the same process.
		if (
			this.finalConversions(channelId, true).some(
				(c): boolean => !!c.parentClosed && c.candidate.fundingTxid === adopting
			)
		)
			throw new Error(CONVERSION_PARENT_CLOSE_TEXTS.ended);
		const current = state.current;
		if (
			JSON.stringify(canonical) !== JSON.stringify(input) ||
			(canonical.type === 'plain' &&
				current.type === 'asset' &&
				canonical.channelType !== PLAIN_TYPE_WITHOUT_ALIAS)
		)
			throw new Error('Invalid channel type record');
		if (canonical.type === current.type)
			throw new Error('Channel type record does not change the type');
		const live = this.liveFinalFunding(channelId);
		if (
			!live ||
			JSON.stringify(outpointOf(live)) !== JSON.stringify(canonical.parent)
		)
			throw new Error('Channel type record parent is not the live funding');
		const fundingTx = Transaction.fromHex(canonical.funding.fundingTxHex);
		const outpoint = outpointOf(canonical.funding);
		const earlier = this.channelFundings(channelId, state);
		if (
			!fundingTx.ins.some(
				(i) =>
					Buffer.from(i.hash).reverse().toString('hex') ===
						canonical.parent.txid && i.index === canonical.parent.outputIndex
			) ||
			earlier.some(
				(f) =>
					f.txid === outpoint.txid && f.outputIndex === outpoint.outputIndex
			)
		)
			throw new Error(
				'Channel type record funding must spend its parent and be new'
			);
		const old = this.typeLedgerAt(opening, current);
		if (old.pending)
			throw new Error('Channel type record requires a quiescent channel');
		if (this.channelSpliceInProgress(channelId, current))
			throw new Error('Channel type record requires no pending splice attempt');
		if (
			this.finalExitRequested(channelId, opening.nonces) ||
			this.finalSimpleCloseStarted(channelId) ||
			old.dataLoss
		)
			throw new Error('Channel type record requires an open channel');
		if (BigInt(canonical.stateNumber) !== BigInt(old.height))
			throw new Error('Channel type record names a different state');
		const limits = session.updateLimits;
		// Rule 12 checks the asset terms only for a plain opening turning asset:
		// an asset opening's terms already passed the asset opening's checks.
		if (
			canonical.type === 'asset' &&
			!state.openingAsset &&
			(session.terms.localDustLimitSatoshis !== ASSET_DUST_LIMIT ||
				session.terms.remoteDustLimitSatoshis !== ASSET_DUST_LIMIT ||
				limits.local.maxAcceptedHtlcs > MAX_AUXILIARY_HTLCS_PER_PARTY ||
				limits.remote.maxAcceptedHtlcs > MAX_AUXILIARY_HTLCS_PER_PARTY)
		)
			throw new Error('Channel opening terms do not fit the new type');
		validateUpdateLimits(limits);
		const index = canonical.funding.localFundingKeyIndex;
		this.requireOpeningAuthority().requireAllocatedChannelKey(index);
		if (earlier.some((f) => f.keyIndex === index))
			throw new Error('Channel type record reuses a funding key');
		// A plain seed's `local.signed` is the peer's commitment_signed for
		// the record's funding (#2151 Step 5a, amendment v2.1 item 5), checked
		// with the seed, after the funding rules.
		if (
			canonical.type === 'plain' &&
			!isFinalCommitmentSigned(
				(canonical.seed as IFinalPlainSeed).local.signed,
				channelId,
				fundingTx.getHash()
			)
		)
			throw new Error('Invalid channel type record');
		const evidence = session.assetEvidence;
		verifyFinalChannelTypeSeed(channelId, canonical, {
			candidate: opening.candidate,
			terms: session.terms,
			...(evidence && {
				openingRoot: Buffer.from(evidence.fundingRoot, 'hex')
			}),
			localPoint: old.localPoint,
			peerPoints: old.peerPoints,
			nextLocalId: old.nextLocalId,
			nextPeerId: old.nextPeerId,
			revocations: old.revocations
		});
		// The local points and nonces are this device's derivation from its root.
		if (!root) throw new Error('Channel type record requires the wallet root');
		const seedOf = finalChannelKeys(
			finalNetworkOf(this),
			root,
			session.channelKeyIndex
		).perCommitmentSeed;
		const n = BigInt(canonical.stateNumber);
		const localPoints = [n, n + 1n].map((h) =>
			getPublicKey(generateFromSeed(seedOf, MAX_INDEX - h)).toString('hex')
		) as [string, string];
		if (localPoints[0] !== old.localPoint.toString('hex'))
			throw new Error('Channel type seed points do not verify');
		this.verifySeedLocalNonces(channelId, canonical, root);
		const prior = state.records.at(-1);
		const shachain = finalSeedShachain({
			...(prior && { prior: prior.seed.shachain }),
			secrets: old.secrets(prior ? Number(prior.stateNumber) : 0),
			stateNumber: Number(canonical.stateNumber)
		});
		return {
			...canonical,
			seed: { ...canonical.seed, localPoints, shachain }
		} as IFinalChannelTypeRecord;
	}

	/** The seed's local nonces for round N + 1 are this device's derivation on the new funding. */
	private verifySeedLocalNonces(
		channelId: string,
		r: IFinalChannelTypeInput,
		root: BIP32Interface
	): void {
		const key = finalChannelKeys(
			finalNetworkOf(this),
			root,
			r.funding.localFundingKeyIndex
		);
		if (
			key.channelBasepoints.fundingPubkey.toString('hex') !==
			r.funding.localFundingPubkey
		)
			throw new Error('Channel type record uses a different local funding key');
		const context = this.requireOpeningAuthority().nonceContext(
			spliceCommitmentNonceContext(
				channelId,
				Transaction.fromHex(r.funding.fundingTxHex).getHash(),
				r.funding.fundingOutputIndex
			)
		);
		const expected = Buffer.from(
			updateVerificationNonce(
				context,
				key.fundingPrivkey,
				Number(r.stateNumber) + 1,
				{ pub: '', source: 'splice' }
			)
		).toString('hex');
		const local =
			r.type === 'plain'
				? [(r.seed as IFinalPlainSeed).local.nextNonce.pub]
				: (r.seed as IFinalAssetSeed).localNonces;
		if (local.length !== 1 || local[0] !== expected)
			throw new Error('Channel type seed local nonce does not verify');
	}

	/** The memo of each channel's current type, keyed by its opening row and record count. */
	private readonly channelTypes = new Map<
		string,
		{ key: string; state: IChannelTypeState }
	>();
	/** Set once the authority is attached and the journals are reconciled on open. */
	private channelTypesReady = false;
	/** Channels whose unreadable conversion scope a tolerant wallet read reported (#2151 Step 4c1, section 6.3). */
	private readonly walletHeldReported = new Set<string>();

	private channelTypeKey(channelId: string): string | null {
		const row = this._stmt(
			'SELECT record_json, nonces_json FROM final_opening_candidates WHERE channel_id = ?'
		).get(channelId) as
			| { record_json: string; nonces_json: string }
			| undefined;
		if (!row) return null;
		const count = this.supportsAssetConversion
			? (
					this._stmt(
						"SELECT COUNT(*) AS n FROM final_lifecycle_log WHERE scope = 'channel-type' AND channel_id = ?"
					).get(channelId) as { n: number }
			  ).n
			: 0;
		return (
			sha256(
				Buffer.concat([
					Buffer.from(row.record_json),
					Buffer.from([0]),
					Buffer.from(row.nonces_json)
				])
			).toString('hex') +
			'/' +
			count
		);
	}

	/** The current type and the records, from the memo or an authenticated read. */
	private channelTypeState(channelId: string): IChannelTypeState | null {
		if (!this.walletIdentity) return null;
		const memo = this.channelTypes.get(channelId);
		if (memo) {
			if (memo.key === this.channelTypeKey(channelId)) return memo.state;
			this.channelTypes.delete(channelId);
		}
		const opening = this.finalOpeningRecord(channelId);
		if (!opening) return null;
		const records = this.readChannelTypeRecords(opening);
		const latest = records.at(-1);
		const openingAsset = !!opening.nonces.session?.assetEvidence;
		const state: IChannelTypeState = {
			openingAsset,
			records,
			current: latest
				? {
						type: latest.type,
						channelType: latest.channelType,
						source: 'record',
						stateNumber: BigInt(latest.stateNumber),
						record: latest
				  }
				: {
						type: openingAsset ? 'asset' : 'plain',
						channelType: opening.candidate.channelType,
						source: 'opening',
						stateNumber: 0n
				  }
		};
		// A missing session reads 'plain' while an asset session can still
		// arrive, so only a funded opening's type is kept.
		if (
			this.channelTypesReady &&
			this.canSignFinalOpening &&
			!this.db.inTransaction &&
			opening.nonces.session &&
			opening.nonces.signing?.fundingTransaction
		) {
			const key = this.channelTypeKey(channelId);
			if (key) this.channelTypes.set(channelId, { key, state });
		}
		return state;
	}

	/** An authenticated read of the channel's records, each checked for its form and its parent. */
	private readChannelTypeRecords(
		opening: IFinalOpeningRecord
	): IFinalChannelTypeRecord[] {
		if (!this.supportsAssetConversion) return [];
		const id = opening.candidate.channelId;
		const { records } = this.finalJournal().read<IFinalChannelTypeRecord>(
			'channel-type',
			id
		);
		let parents: Set<string> | undefined;
		let scope: IFinalSpliceAttempt[] | undefined;
		let previous: IFinalChannelTypeRecord | undefined;
		for (const r of records) {
			let canonical: IFinalChannelTypeRecord;
			try {
				canonical = canonicalFinalChannelTypeRecord(r);
			} catch {
				throw new Error('Invalid stored channel type record');
			}
			if (JSON.stringify(canonical) !== JSON.stringify(r))
				throw new Error('Invalid stored channel type record');
			const parent = r.parent.txid + ':' + r.parent.outputIndex;
			if (previous) {
				// Record k+1's parent is era k's live funding, the one parent rule
				// 6 accepts (#2151 Step 5c2a, section 5 and v1.1 item 3): record
				// k's funding, or its era's latest adopted splice, plain or, since
				// #2151 Step 5c2b1, asset. After an in-era adoption, record k's
				// funding and an earlier adopted splice are refused.
				scope ??= this.spliceScopeAttempts(id);
				const live = outpointOf(this.eraLive(id, previous, scope).live);
				if (parent !== live.txid + ':' + live.outputIndex)
					throw new Error('Channel type record parent is not the live funding');
			} else {
				parents ??= this.firstRecordParents(opening);
				if (!parents.has(parent))
					throw new Error('Channel type record parent is not the live funding');
			}
			previous = r;
		}
		return records;
	}

	/**
	 * The fundings a first record may replace: the opening's and its adopted
	 * splices', era 0's only (#2151 Step 5c2a, section 5 and v1.2 item 2).
	 */
	private firstRecordParents(opening: IFinalOpeningRecord): Set<string> {
		const id = opening.candidate.channelId;
		const c = opening.candidate;
		const out = new Set([
			Transaction.fromHex(c.fundingTxHex).getId() + ':' + c.fundingOutputIndex
		]);
		for (const a of eraSpliceAttempts(this.spliceScopeAttempts(id), c))
			if (a.adopted && a.candidate) {
				const f = outpointOf(a.candidate.funding);
				out.add(f.txid + ':' + f.outputIndex);
			}
		// Era 0's asset splices: the era rule's chain from the opening's
		// funding (#2151 Step 5c2b1, v1.1 item 19), so a later record era's
		// splices are never a first record's parent.
		if (opening.nonces.session?.assetEvidence)
			for (const e of assetEraRows(
				this.assetSpliceScope<AssetSpliceExitEvent>(id),
				c
			))
				if (e.kind === 'exit-proofs')
					out.add(
						e.evidence.candidate.fundingTxid +
							':' +
							e.evidence.candidate.outputIndex
					);
		return out;
	}

	/** Every funding the channel has had: the opening, each splice and each record. */
	private channelFundings(
		channelId: string,
		state: IChannelTypeState
	): { txid: string; outputIndex: number; keyIndex: number }[] {
		const opening = this.finalOpeningRecord(channelId)!;
		const c = opening.candidate;
		const out: { txid: string; outputIndex: number; keyIndex: number }[] = [
			{
				...outpointOf(c),
				keyIndex: opening.nonces.session!.channelKeyIndex
			}
		];
		const add = (f: IFinalFundingReference): number =>
			out.push({ ...outpointOf(f), keyIndex: f.localFundingKeyIndex });
		const journal = this.finalJournal();
		for (const a of finalSpliceAttempts(
			channelId,
			journal.read<FinalSpliceEvent>('splice', channelId).records
		))
			if (a.candidate) add(a.candidate.funding);
		if (state.openingAsset || state.records.some((r) => r.type === 'asset'))
			for (const e of journal.read<AssetSpliceExitEvent>(
				'asset-splice',
				channelId
			).records)
				if (e.kind === 'exit-proofs') {
					add(e.evidence.parent.funding);
					add(e.evidence.candidate.funding);
				}
		for (const r of state.records) add(r.funding);
		return out;
	}

	/**
	 * The output the channel lives on: with a record, its era's latest
	 * adopted splice, plain or (#2151 Step 5c2b1) asset, else the record's
	 * funding (#2151 Step 5c2a, section 4), whether or not a later era
	 * splice is pending (v1.2 item 3); else a plain channel's adopted splice
	 * or opening, else an asset channel's active funding or opening.
	 */
	private liveFinalFunding(channelId: string): IFinalFundingReference | null {
		const state = this.channelTypeState(channelId);
		const latest = state?.records.at(-1);
		if (latest) return copyJson(this.eraLive(channelId, latest).live);
		const opening = this.loadFinalDaemonOpening(channelId);
		if (!opening?.funding) return null;
		const c = opening.candidate;
		const original: IFinalFundingReference = {
			fundingTxHex: c.fundingTxHex,
			fundingOutputIndex: c.fundingOutputIndex,
			localFundingPubkey: c.localFundingPubkey,
			remoteFundingPubkey: c.remoteFundingPubkey,
			localFundingKeyIndex: opening.session.channelKeyIndex
		};
		// The journals are read directly, without the live-device gates of the
		// splice and asset readers, so a copy and a transaction see what the
		// original device sees outside one.
		if (state?.current.type === 'asset') {
			if (!this.assetSpliceWallet) return original;
			const info = this.assetWalletFundingInfo(
				channelId,
				opening,
				this.assetWalletInputHistory(channelId).records
			);
			return copyJson(info.active?.candidate.funding ?? original);
		}
		if (!this.updateWallet) return original;
		// Generations 1 and 3 have no lifecycle journal, so it is opened only here.
		const journal = this.finalJournal();
		let selected = original;
		for (const a of finalSpliceAttempts(
			channelId,
			journal.read<FinalSpliceEvent>('splice', channelId).records
		))
			if (a.aborted === undefined && a.adopted) selected = a.candidate!.funding;
		return copyJson(selected);
	}
	private liveFundingOutpoint(
		channelId: string
	): { txid: string; outputIndex: number } | null {
		const live = this.liveFinalFunding(channelId);
		return live ? outpointOf(live) : null;
	}

	/** A plain record that is the channel's current type. */
	private currentPlainRecord(id: string): IFinalChannelTypeRecord | undefined {
		const current = this.channelTypeState(id)?.current;
		return current?.type === 'plain' ? current.record : undefined;
	}
	private hasChannelTypeRecord(id: string): boolean {
		return !!this.channelTypeState(id)?.records.length;
	}
	/** The opening carries asset evidence, or any record is of type asset. */
	private hasAssetHistory(id: string): boolean {
		const state = this.channelTypeState(id);
		return (
			!!state &&
			(state.openingAsset || state.records.some((r) => r.type === 'asset'))
		);
	}

	/**
	 * The rows that take a channel off the claim fast path (#2151 step 2b): one
	 * count of its `channel-type` and `conversion` rows, or of the `conversion`
	 * rows alone, in generation 6 only. No other generation runs a query.
	 */
	private finalBranchRows(channelId: string, scope?: 'conversion'): number {
		if (!this.supportsAssetConversion || !/^[0-9a-f]{64}$/.test(channelId))
			return 0;
		return (
			(scope
				? this._stmt(
						"SELECT COUNT(*) AS n FROM final_lifecycle_log WHERE scope = 'conversion' AND channel_id = ?"
				  )
				: this._stmt(
						"SELECT COUNT(*) AS n FROM final_lifecycle_log WHERE scope IN ('channel-type', 'conversion') AND channel_id = ?"
				  )
			).get(channelId) as { n: number }
		).n;
	}

	/**
	 * The retained conversions, each with whether Step 4 released or dropped
	 * it; read only behind the row count. The strict read, for the
	 * conversion's own paths, throws on a malformed scope (#2151 Step 4b);
	 * the tolerant read, for the exit and claim paths, then gives nothing.
	 */
	private finalConversions(
		channelId: string,
		tolerant = false
	): IFinalConversionState[] {
		if (!this.finalBranchRows(channelId, 'conversion')) return [];
		try {
			return checkedFinalConversions(
				this.finalJournal().read<unknown>('conversion', channelId).records
			);
		} catch (error) {
			if (tolerant) return [];
			throw error;
		}
	}
	/** The exits of a digest, dropped or not, from the tolerant read. */
	private finalConversion(
		channelId: string,
		digest: string
	): IFinalConversionExits | null {
		const found = this.finalConversions(channelId, true).find(
			(c) => c.digest === digest
		);
		if (!found) return null;
		// Only the exits: no state field reaches the claim views.
		const { stateNumber, digest: d, parent, candidate } = found;
		return copyJson({ stateNumber, digest: d, parent, candidate });
	}
	/**
	 * The exits of the conversion, dropped or not, whose plain parent is
	 * `outpoint` and holds the commitment `txid` (display order), from the
	 * tolerant read (#2151 Step 5c1, section 2 and v1.2 item 2). Retained
	 * parents of one outpoint at one height carry the same bytes, so the
	 * first match is the one.
	 */
	private finalConversionOfParent(
		channelId: string,
		outpoint: { txid: string; outputIndex: number },
		txid: string
	): IFinalConversionExits | null {
		const found = this.finalConversions(channelId, true).find(
			({ parent: p }): boolean =>
				p.type === 'plain' &&
				p.fundingTxid === outpoint.txid &&
				p.outputIndex === outpoint.outputIndex &&
				[p.localCommitment, p.remoteCommitment].some(
					(hex): boolean => Transaction.fromHex(hex).getId() === txid
				)
		);
		if (!found) return null;
		const { stateNumber, digest, parent, candidate } = found;
		return copyJson({ stateNumber, digest, parent, candidate });
	}
	/** Conversions that are not settled and no end dropped. */
	private pendingFinalConversions(
		channelId: string,
		tolerant = false
	): IFinalConversionState[] {
		// The row count first, so no other generation runs a query here.
		return this.finalConversions(channelId, tolerant).filter(
			(c): boolean => !c.dropped && !this.conversionSettled(channelId, c)
		);
	}

	/**
	 * The live parent of an asset conversion (#2151 step 3a), or a throw
	 * naming the first precondition it fails. @internal: the conversion
	 * transport reaches it through storage/final-branch-readers.ts.
	 */
	private assetConversionParent(
		channelId: string,
		digest?: string
	): IAssetConversionParent {
		if (!this.canConvertAssetChannels)
			throw new Error(
				'Asset conversion requires an original conversion wallet'
			);
		const unready = 'Asset conversion requires a funded ready channel';
		const opening =
			typeof channelId === 'string' && /^[0-9a-f]{64}$/.test(channelId)
				? this.finalOpeningRecord(channelId)
				: null;
		const session = opening?.nonces.session;
		const state = opening && this.channelTypeState(channelId);
		const funding = opening && this.liveFinalFunding(channelId);
		if (
			!opening ||
			!session?.updateLimits ||
			!opening.nonces.signing?.fundingTransaction ||
			!opening.nonces.signing.exit ||
			!this.loadFinalDaemonOpening(channelId)?.readyExchanged ||
			!state ||
			!funding
		)
			throw new Error(unready);
		// A recorded channel converts again (#2151 Step 5c1, 3.1): it meets the
		// rules below in its current type. Its parent is the live funding, a
		// plain record's adopted in-era splice or else the record's funding
		// (#2151 Step 5c2a, section 4).
		const current = state.current;
		if (
			current.type === 'asset' &&
			current.channelType !== ASSET_SPLICE_RECOVERY_TYPE_HEX
		)
			throw new Error('Asset conversion requires the recovery asset type');
		let ledger: ReturnType<SqliteStorage['typeLedgerAt']>;
		try {
			ledger = this.typeLedgerAt(opening, current);
		} catch (error) {
			if (
				error instanceof Error &&
				error.message === 'Channel type record requires a funded ready channel'
			)
				throw new Error(unready);
			throw error;
		}
		if (
			this.finalExitRequested(channelId, opening.nonces) ||
			this.finalSimpleCloseStarted(channelId) ||
			ledger.dataLoss
		)
			throw new Error('Asset conversion requires an open channel');
		const { terms, updateLimits: limits } = session;
		let feerate: number | undefined;
		let htlcs: number;
		if (current.type === 'plain') {
			const s = this.finalUpdateView(channelId)!.views[0].s;
			htlcs = s.locked.htlcs.length;
			feerate = s.locked.feeratePerKw;
		} else {
			const committed = assetSpliceUpdateHead(this, channelId).committed;
			htlcs = committed?.htlcs.length ?? 0;
			feerate = committed?.feerate;
		}
		if (htlcs)
			throw new Error('Asset conversion requires a channel with no HTLC');
		// The pass reads the current era only, so nothing of the outbox may
		// be left behind: no never-offered delivery, round delivery or host
		// outcome unacked (#2187 Step 3b, section 10).
		if (current.type === 'asset') {
			const outbox = assetUpdateOutbox(this, channelId);
			if (outbox.outbox)
				throw new Error(
					'Asset conversion requires no pending asset payment change'
				);
			const owed = assetUpdateDeliveries(this, channelId, outbox);
			if (
				outbox.undelivered.length ||
				owed.payments.length ||
				owed.outcomes.length
			)
				throw new Error(
					'Asset conversion requires every asset update delivered'
				);
		}
		if (ledger.pending)
			throw new Error('Asset conversion requires a quiescent channel');
		if (this.channelSpliceInProgress(channelId, current))
			throw new Error('Asset conversion requires no pending splice');
		// After retain (#2151 Step 4c1, 5.1) the funding step's recheck skips
		// exactly its own undropped, unreleased candidate. It reads the scope
		// tolerantly: a scope that stops reading meanwhile fails closed at the
		// release's strict write and read, not here (section 8.1).
		if (
			this.pendingFinalConversions(channelId, digest !== undefined).some(
				(c) => digest === undefined || c.digest !== digest || c.released
			)
		)
			throw new Error('Another conversion of this channel is pending');
		// As the writer's rule 12 (#2151 Step 5c1, v1.1 item 5): the asset
		// terms are checked only for a plain opening turning asset, since an
		// asset opening's terms already passed the asset opening's checks.
		if (
			current.type === 'plain' &&
			!state.openingAsset &&
			(terms.localDustLimitSatoshis !== ASSET_DUST_LIMIT ||
				terms.remoteDustLimitSatoshis !== ASSET_DUST_LIMIT ||
				limits.local.maxAcceptedHtlcs > MAX_AUXILIARY_HTLCS_PER_PARTY ||
				limits.remote.maxAcceptedHtlcs > MAX_AUXILIARY_HTLCS_PER_PARTY)
		)
			throw new Error(
				'Asset conversion requires channel parameters that fit the asset type'
			);
		const outpoint = outpointOf(funding);
		// The parent snapshot (#2151 step 3b): a plain parent's locked view, or
		// an asset parent's branch as the asset splice selects it.
		let balances = {
			local: BigInt(opening.candidate.localContributionSats) * 1000n,
			remote: BigInt(opening.candidate.remoteContributionSats) * 1000n
		};
		let asset: { root?: string; priorDigest?: string } = {};
		if (current.type === 'plain') {
			const { locked } = this.finalUpdateView(channelId)!.views[0].s;
			balances = { local: BigInt(locked.local), remote: BigInt(locked.peer) };
		} else {
			const { committed, root, member } = this.assetParentMember(
				channelId,
				outpoint,
				session.assetEvidence?.fundingRoot
			);
			if (committed && !member) throw new Error(unready);
			if (member)
				balances = {
					local: BigInt(member.localRecovery.localBalanceMsat),
					remote: BigInt(member.localRecovery.remoteBalanceMsat)
				};
			asset = {
				...(root !== undefined && { root }),
				...(committed && { priorDigest: committed.digest })
			};
		}
		return {
			type: current.type,
			channelType: current.channelType,
			funding: copyJson(funding),
			txid: outpoint.txid,
			outputIndex: outpoint.outputIndex,
			height: BigInt(ledger.height),
			opener: opening.candidate.isInitiator,
			commitmentFeeratePerKw: feerate ?? terms.commitmentFeeratePerKw,
			localBalanceMsat: balances.local,
			remoteBalanceMsat: balances.remote,
			parentValueSats: BigInt(
				Transaction.fromHex(funding.fundingTxHex).outs[
					funding.fundingOutputIndex
				].value
			),
			...asset
		};
	}

	/**
	 * An asset parent's member (#2151 Step 4b, W3): with a committed state,
	 * only that state's member on the live funding under the parent's root;
	 * with none, the adopted asset splice receipt's candidate, else nothing
	 * (the opening's own evidence at 0). With an asset record current, the
	 * receipt reader gives the era's imported splice, else the record's own
	 * member, so the root and the member come from the record's era, never
	 * from the opening's evidence or an earlier era's asset splice receipt
	 * (#2151 Step 5c1, v1.1 item 4(2) and v1.2 item 4; Step 5c2b1, section
	 * 2).
	 */
	private assetParentMember(
		channelId: string,
		outpoint: { txid: string; outputIndex: number },
		openingRoot: string | undefined
	): {
		committed: ReturnType<typeof assetSpliceUpdateHead>['committed'];
		adopted: ReturnType<SqliteStorage['loadAdoptedAssetSpliceReceipt']>;
		root: string | undefined;
		member: Omit<IAssetExitBranch, 'type' | 'feeratePerKw'> | undefined;
	} {
		const committed = assetSpliceUpdateHead(this, channelId).committed;
		const adopted = this.loadAdoptedAssetSpliceReceipt(channelId);
		const root = adopted?.candidate.fundingRoot ?? openingRoot;
		const member = committed
			? assetUpdateFundingMembers(this, channelId, committed).find(
					(m) =>
						m.fundingTxid === outpoint.txid &&
						m.outputIndex === outpoint.outputIndex &&
						m.fundingRoot === root
			  )
			: adopted?.candidate;
		return { committed, adopted, root, member };
	}

	/**
	 * A conversion's asset parent branch at N on the live funding (#2151 Step
	 * 4b, V3 with W3 and W4): the parent member at its committed feerate, or
	 * at no committed state the adopted candidate or the opening's own
	 * evidence at 0, at the session's commitment feerate. Null when a
	 * committed state has no member on the live funding.
	 */
	private conversionAssetParent(channelId: string): IAssetExitBranch | null {
		const opening = this.finalOpeningRecord(channelId);
		const session = opening?.nonces.session;
		const funding = opening && this.liveFinalFunding(channelId);
		// An asset record's parent needs no opening evidence (#2151 Step 5c1,
		// v1.1 item 4(2)): on a plain opening there is none, and its root and
		// member are the record era's.
		const assetRecord =
			this.channelTypeState(channelId)?.current.record?.type === 'asset';
		if (
			!opening ||
			!session ||
			(!session.assetEvidence && !assetRecord) ||
			!funding
		)
			return null;
		const { committed, adopted, member } = this.assetParentMember(
			channelId,
			outpointOf(funding),
			session.assetEvidence?.fundingRoot
		);
		if (member)
			return copyJson({
				type: 'asset',
				feeratePerKw: committed
					? committed.feerate
					: session.terms.commitmentFeeratePerKw,
				...member
			}) as IAssetExitBranch;
		if (committed || adopted) return null;
		return this.openingAssetBranch(opening);
	}

	/** An asset opening's own branch at state 0, from its evidence (W4). */
	private openingAssetBranch(opening: IFinalOpeningRecord): IAssetExitBranch {
		const c = opening.candidate;
		const session = opening.nonces.session!;
		const ev = session.assetEvidence!;
		const terms = session.terms;
		const funding: IFinalFundingReference = {
			fundingTxHex: c.fundingTxHex,
			fundingOutputIndex: c.fundingOutputIndex,
			localFundingPubkey: c.localFundingPubkey,
			remoteFundingPubkey: c.remoteFundingPubkey,
			localFundingKeyIndex: session.channelKeyIndex
		};
		const balances = {
			localBalanceMsat: BigInt(c.localContributionSats) * 1000n,
			remoteBalanceMsat: BigInt(c.remoteContributionSats) * 1000n
		};
		const root = Buffer.from(ev.fundingRoot, 'hex');
		const aux = (
			l: { script: string; leafVersion?: number } | undefined
		): { script: Buffer; leafVersion?: number } | undefined =>
			l
				? { script: Buffer.from(l.script, 'hex'), leafVersion: l.leafVersion }
				: undefined;
		const pointOf = (holder: 'local' | 'remote'): string =>
			(holder === 'local' ? terms.localBasepoints : terms.remoteBasepoints)
				.firstPerCommitmentPoint;
		const recovery = (
			holder: 'local' | 'remote'
		): {
			v: ReturnType<typeof buildAssetSpliceCommitment>;
			recovery: IAssetExitBranch['localRecovery'];
		} => {
			const v = buildAssetSpliceCommitment(
				c,
				terms,
				holder,
				Buffer.from(pointOf(holder), 'hex'),
				0n,
				balances,
				[],
				funding,
				root,
				{
					fundingRoot: root,
					toLocal: aux(ev[holder].toLocal),
					toRemote: aux(ev[holder].toRemote)
				},
				branchCommitmentType(ASSET_SPLICE_RECOVERY_TYPE_HEX, root)
			);
			return {
				v,
				recovery: {
					point: pointOf(holder),
					localBalanceMsat: String(balances.localBalanceMsat),
					remoteBalanceMsat: String(balances.remoteBalanceMsat),
					ownedOutputIndex:
						(holder === 'local' ? v.outputMap.toLocal : v.outputMap.toRemote) ??
						null,
					toLocal: ev[holder].toLocal ? { ...ev[holder].toLocal! } : null,
					toRemote: ev[holder].toRemote ? { ...ev[holder].toRemote! } : null,
					htlcs: []
				}
			};
		};
		const local = recovery('local');
		const remote = recovery('remote');
		const exit = opening.nonces.signing?.exit as unknown;
		return copyJson({
			type: 'asset',
			feeratePerKw: terms.commitmentFeeratePerKw,
			minimumDepth: c.minimumDepth,
			funding,
			fundingTxid: Transaction.fromHex(c.fundingTxHex).getId(),
			outputIndex: c.fundingOutputIndex,
			fundingRoot: ev.fundingRoot,
			fundingProofs: ev.fundingProofs,
			localCommitment: Buffer.isBuffer(exit)
				? exit.toString('hex')
				: String(exit),
			localProofs: ev.local.proofs,
			remoteCommitment: remote.v.tx.toHex(),
			remoteProofs: ev.remote.proofs,
			localRecovery: local.recovery,
			remoteRecovery: remote.recovery
		}) as IAssetExitBranch;
	}

	/** The signing authority of a conversion round: the original generation 6 device, outside a transaction. */
	private conversionSigningAuthority(): FinalOpeningAuthority {
		if (!this.canConvertAssetChannels)
			throw new Error(
				'Asset conversion requires an original conversion wallet'
			);
		if (this.db.inTransaction)
			throw new Error('Conversion exits require a top-level commit');
		return this.requireOpeningAuthority();
	}

	/**
	 * Every funding output the channel ever had, each with the type and era
	 * whose rules claim a commitment on it (#2151 step 2b). @internal: the
	 * claim dispatcher reaches it through storage/final-branch-readers.ts. The
	 * splice journals are read directly, without the gates of the live
	 * readers, which refuse after a record or for a plain opening.
	 */
	private finalChannelFundings(channelId: string): IFinalChannelFunding[] {
		return this.finalFundingSources(channelId).fundings;
	}

	/**
	 * The outputs `finalChannelFundings` lists, each with its funding
	 * reference and whether it is an aborted plain splice attempt's: the
	 * watches a start arms for a recorded channel (#2151 Step 5b, v1.1 item
	 * 5 and v1.2 item 9). @internal, as `finalChannelFundings` is.
	 */
	private finalFundingReferences(channelId: string): IFinalFundingSource[] {
		const { fundings, refs } = this.finalFundingSources(channelId);
		const out: IFinalFundingSource[] = [];
		for (const f of fundings) {
			const r = refs.get(f.txid + ':' + f.outputIndex);
			if (r)
				out.push({
					txid: f.txid,
					outputIndex: f.outputIndex,
					source: f.source,
					ref: { ...r.ref },
					aborted: r.aborted
				});
		}
		for (const ref of this.laterFundings(channelId))
			out.push({
				txid: Transaction.fromHex(ref.fundingTxHex).getId(),
				outputIndex: ref.fundingOutputIndex,
				source: 'later',
				ref,
				aborted: false
			});
		return out;
	}

	private laterFundings(channelId: string): IFinalFundingSource['ref'][] {
		return JSON.parse(
			this.loadMetadata(finalLaterFundingsKey(channelId)) ?? '[]'
		);
	}

	/** See IFinalBranchReaders. */
	private noteLaterFundings(
		channelId: string,
		tx: Transaction
	): IFinalFundingSource['ref'][] {
		const fundings = this.finalFundingReferences(channelId);
		if (
			!tx.ins.some(({ hash, index }) => {
				const txid = Buffer.from(hash).reverse().toString('hex');
				return fundings.some((f) => f.txid === txid && f.outputIndex === index);
			})
		)
			return [];
		const kept = this.laterFundings(channelId);
		const had = kept.length;
		const fundingTxHex = tx.toHex();
		const of = (ref: IFinalFundingSource['ref']): boolean =>
			ref.fundingTxHex === fundingTxHex;
		if (!kept.some(of))
			tx.outs.forEach(({ script }, fundingOutputIndex) => {
				// A later owner of one of them can spend it too, without an end.
				if (script.length === 34 && script[0] === 0x51 && kept.length < 32)
					kept.push({ fundingTxHex, fundingOutputIndex });
			});
		if (kept.length > had)
			this.saveMetadata(finalLaterFundingsKey(channelId), JSON.stringify(kept));
		return kept.filter(of);
	}

	/** Both funding readers' one walk: the fundings, and each one's reference by `txid:index`. */
	private finalFundingSources(channelId: string): {
		fundings: IFinalChannelFunding[];
		refs: Map<string, { ref: IFinalFundingSource['ref']; aborted: boolean }>;
	} {
		const refs = new Map<
			string,
			{ ref: IFinalFundingSource['ref']; aborted: boolean }
		>();
		const opening = this.finalOpeningRecord(channelId);
		const state = opening && this.channelTypeState(channelId);
		if (!opening || !state) return { fundings: [], refs };
		const key = (o: { txid: string; outputIndex: number }): string =>
			o.txid + ':' + o.outputIndex;
		const out: IFinalChannelFunding[] = [];
		const known = new Map<string, IFinalChannelFunding>();
		const add = (
			f: IFinalChannelFunding,
			ref: IFinalFundingSource['ref'],
			aborted = false
		): void => {
			if (known.has(key(f))) return;
			known.set(key(f), f);
			out.push(f);
			refs.set(key(f), {
				ref: {
					fundingTxHex: ref.fundingTxHex,
					fundingOutputIndex: ref.fundingOutputIndex
				},
				aborted
			});
		};
		add(
			{
				...outpointOf(opening.candidate),
				type: state.openingAsset ? 'asset' : 'plain',
				era: 0,
				source: 'opening'
			},
			opening.candidate
		);
		const records = state.records.map(
			(r, i): IFinalChannelFunding => ({
				...outpointOf(r.funding),
				type: r.type,
				era: i + 1,
				source: 'record',
				parent: { txid: r.parent.txid, outputIndex: r.parent.outputIndex }
			})
		);
		const recordRefs = new Map(
			state.records.map((r): [string, IFinalFundingReference] => [
				key(outpointOf(r.funding)),
				r.funding
			])
		);
		const recorded = new Map(records.map((r) => [key(r), r]));
		const lookup = (o: {
			txid: string;
			outputIndex: number;
		}): IFinalChannelFunding | undefined =>
			known.get(key(o)) ?? recorded.get(key(o));
		const inherit = (
			o: { txid: string; outputIndex: number },
			parent: IFinalChannelFunding,
			source: 'plain-splice' | 'asset-splice',
			ref: IFinalFundingReference,
			aborted = false
		): void =>
			add(
				{
					...o,
					type: parent.type,
					era: parent.era,
					source,
					parent: { txid: parent.txid, outputIndex: parent.outputIndex }
				},
				ref,
				aborted
			);
		if (this.updateWallet)
			for (const a of finalSpliceAttempts(
				channelId,
				this.finalJournal().read<FinalSpliceEvent>('splice', channelId).records
			)) {
				if (!a.candidate) continue;
				// The parent is the known funding the candidate's funding
				// transaction spends, which is the attempt's `intent.parent`
				// (#2151 Step 5c2a, v1.1 item 13): an attempt of any era is
				// listed under the funding it spliced.
				const parent = Transaction.fromHex(a.candidate.funding.fundingTxHex)
					.ins.map((i) =>
						lookup({
							txid: Buffer.from(i.hash).reverse().toString('hex'),
							outputIndex: i.index
						})
					)
					.find((f) => f);
				if (parent)
					inherit(
						outpointOf(a.candidate.funding),
						parent,
						'plain-splice',
						a.candidate.funding,
						a.aborted !== undefined
					);
			}
		if (
			this.assetSpliceWallet &&
			(state.openingAsset || state.records.some((r) => r.type === 'asset'))
		)
			for (const e of this.finalJournal().read<AssetSpliceExitEvent>(
				'asset-splice',
				channelId
			).records) {
				if (e.kind !== 'exit-proofs') continue;
				const parent = lookup({
					txid: e.evidence.parent.fundingTxid,
					outputIndex: e.evidence.parent.outputIndex
				});
				if (parent)
					inherit(
						{
							txid: e.evidence.candidate.fundingTxid,
							outputIndex: e.evidence.candidate.outputIndex
						},
						parent,
						'asset-splice',
						e.evidence.candidate.funding
					);
			}
		// Where a record's funding is a conversion's candidate, the record wins.
		for (const c of this.finalConversions(channelId, true)) {
			// A dropped candidate can never confirm (#2151 Step 4b).
			if (c.dropped) continue;
			const o = {
				txid: c.candidate.fundingTxid,
				outputIndex: c.candidate.outputIndex
			};
			if (recorded.has(key(o))) continue;
			add(
				{
					txid: c.candidate.fundingTxid,
					outputIndex: c.candidate.outputIndex,
					type: c.candidate.type,
					source: 'conversion',
					parent: {
						txid: c.parent.fundingTxid,
						outputIndex: c.parent.outputIndex
					},
					digest: c.digest
				},
				c.candidate.funding
			);
		}
		for (const r of records) add(r, recordRefs.get(key(r))!);
		return { fundings: out, refs };
	}

	/** The records, oldest first, which bound each era. */
	private finalEraRecords(channelId: string): IFinalChannelTypeRecord[] {
		return copyJson(this.channelTypeState(channelId)?.records ?? []);
	}

	/**
	 * A plain era's views, in the shape loadFinalResolutionStates returns
	 * (#2151 step 2b). The current era is that reader. A past era walks its
	 * own segment of the plain log, with its own context: the opening's for
	 * era 0, the record's funding and type for a seeded era.
	 */
	private loadFinalEraResolutionStates(
		channelId: string,
		era: number
	): ReturnType<SqliteStorage['loadFinalResolutionStates']> {
		const record = this.finalOpeningRecord(channelId);
		const state = record && this.channelTypeState(channelId);
		if (
			!record ||
			!state ||
			!this.canUpdateFinalCommitments ||
			!Number.isSafeInteger(era) ||
			era < 0 ||
			era > state.records.length
		)
			return null;
		const typeRecord = era ? state.records[era - 1] : undefined;
		if (
			(typeRecord
				? typeRecord.type
				: state.openingAsset
				? 'asset'
				: 'plain') !== 'plain'
		)
			return null;
		if (era === state.records.length)
			return this.loadFinalResolutionStates(channelId, true);
		const base = this.finalUpdateContext(record);
		const evidence = record.nonces.session?.assetEvidence;
		const ctx = typeRecord
			? withFunding(
					{
						...base,
						channelType: typeRecord.channelType,
						...(evidence && {
							openingRoot: Buffer.from(evidence.fundingRoot, 'hex')
						}),
						recordStateNumber: Number(typeRecord.stateNumber)
					},
					typeRecord.funding
			  )
			: base;
		const recordFundings = new Set(
			state.records.map((r) => r.funding.fundingTxHex)
		);
		// Ledger events belong to the era of the funding they were signed on.
		const segment = [
			...finalJournalHistory(this.db, channelId, record.nonceKey)
		].filter((s) =>
			typeRecord
				? s.funding?.fundingTxHex === typeRecord.funding.fundingTxHex
				: !s.funding || !recordFundings.has(s.funding.fundingTxHex)
		);
		const last =
			segment.at(-1) ??
			(typeRecord &&
				seedFinalLedger({
					candidate: record.candidate,
					nonces: record.nonces,
					record: typeRecord,
					peerPoints: this.eraSeedPeerPoints(record, typeRecord, era)
				}));
		if (!last) return null;
		// The era's own attempts (#2151 Step 5c2a, section 2 and v1.1 item 9):
		// a seeded era's in-era splices are released, so our own commitment
		// on one stays in `locals`; era 0 takes era 0's only.
		const attempts = eraSpliceAttempts(
			this.spliceScopeAttempts(channelId),
			typeRecord?.funding ?? record.candidate
		);
		const all = [finalResolutionStates(ctx, last, segment)];
		for (const [txid, slot] of Object.entries(last.alternatives ?? {}))
			all.push(
				finalResolutionStates(
					withFunding(ctx, slot.funding!),
					slot,
					segment.flatMap((s) =>
						s.alternatives?.[txid] ? [s.alternatives[txid]] : []
					)
				)
			);
		const revoked = all.flatMap((v) => v.revoked);
		const secrets = new Map(revoked.map((v) => [v.height, v.secret!]));
		const remote = all
			.flatMap((v) => v.remote)
			.filter((tx) => {
				const secret = secrets.get(tx.height);
				if (!secret) return true;
				revoked.push({ ...tx, secret });
				return false;
			});
		const latest = all.reduce(
			(h, v) => (v.local.height > h ? v.local.height : h),
			0n
		);
		const released = new Set([
			...attempts.map((a) => releasedFinalSpliceFunding(a)?.fundingTxHex),
			typeRecord?.funding.fundingTxHex
		]);
		const current = all.find((v) => v.local.height === latest) ?? all[0];
		return {
			...current,
			locals: all
				.map((v) => v.local)
				.filter(
					(v) =>
						v.height === latest &&
						(!v.funding || released.has(v.funding.fundingTxHex))
				),
			remote,
			revoked,
			preimages: [
				...new Map(
					all
						.flatMap((v) => v.preimages)
						.map((preimage) => [preimage.toString('hex'), preimage])
				).values()
			]
		};
	}

	/** See IFinalBranchReaders. */
	private finalCurrentPeerStates(id: string): IFinalPeerCommitment[] | null {
		const state = this.finalUpdateView(id, true)?.state;
		if (!state) return null;
		return [state, ...Object.values(state.alternatives ?? {})].flatMap(
			({ remote, inFlight }) =>
				[remote, ...(inFlight ? [inFlight] : [])].map((c) => ({
					tx: Buffer.from(c.tx, 'hex'),
					height: BigInt(c.height),
					remoteBalanceMsat: BigInt(c.funds.peer)
				}))
		);
	}

	/** The peer's points at a past seeded plain era's N and N + 1, from the asset era before it. */
	private eraSeedPeerPoints(
		opening: IFinalOpeningRecord,
		r: IFinalChannelTypeRecord,
		era: number
	): [Buffer, Buffer] {
		const n = BigInt(r.stateNumber);
		const seed = r.seed as IFinalPlainSeed;
		const terms = opening.nonces.session!.terms;
		const history = assetEraHistory(this, opening.candidate.channelId, era - 1);
		const prior =
			era > 1
				? this.channelTypeState(opening.candidate.channelId)?.records[era - 2]
				: undefined;
		const member =
			history.states.get(n)?.members[0] ??
			(prior && BigInt(prior.stateNumber) === n
				? (prior.seed as IFinalAssetSeed).members[0]
				: undefined);
		const point =
			member?.remoteRecovery.point ??
			(n === 0n ? terms.remoteBasepoints.firstPerCommitmentPoint : undefined);
		const raw = seed.peerRevoke ?? history.stages.get(n + '/peer-revoke');
		const peerNext =
			(raw &&
				decodeRevokeAndAckMessage(Buffer.from(raw, 'hex'), {
					finalTaproot: true
				}).nextPerCommitmentPoint.toString('hex')) ||
			(n === 0n ? opening.nonces.session!.remoteSecondPerCommitmentPoint : '');
		if (!point || !peerNext)
			throw new Error('Missing peer points for the channel type record');
		return [Buffer.from(point, 'hex'), Buffer.from(peerNext, 'hex')];
	}

	/** The type a plain branch's builder passes, or none when it is the opening's own plain type. */
	private finalPlainBranchType(
		channelId: string,
		branch: IFinalChannelFunding
	): IFinalCommitmentType | undefined {
		const record = this.finalOpeningRecord(channelId);
		if (!record) return undefined;
		const evidence = record.nonces.session?.assetEvidence;
		const candidate =
			branch.source === 'conversion'
				? this.finalConversion(channelId, branch.digest ?? '')?.candidate
				: undefined;
		const channelType = candidate
			? (candidate as IPlainExitBranch).channelType
			: branch.era
			? this.channelTypeState(channelId)?.records[branch.era - 1]?.channelType
			: record.candidate.channelType;
		if (!channelType) return undefined;
		if (!evidence && channelType === record.candidate.channelType)
			return undefined;
		return branchCommitmentType(
			channelType,
			evidence && Buffer.from(evidence.fundingRoot, 'hex')
		);
	}

	/** Our own commitment at `height` of a past era, revoked since by the current ledger. */
	private finalOwnCommitmentRevoked(
		channelId: string,
		era: number,
		height: bigint
	): boolean {
		const state = this.channelTypeState(channelId);
		if (!state || era >= state.records.length) return false;
		const current = state.current.type;
		const local =
			current === 'plain'
				? BigInt(this.finalOwnStates(channelId).newest)
				: assetSpliceUpdateHead(this, channelId).nextNumber - 1n;
		return height < local;
	}

	/** What the data here has of a channel, also of one that is marked (storage/final-branch-readers.ts). */
	private finalOwnStates(
		channelId: string
	): ReturnType<IFinalBranchReaders['finalOwnStates']> {
		if (this.assetChannel(channelId)) {
			const history = assetUpdateHistory(this, channelId);
			const newest = Number(history.latest?.height ?? 0);
			const revoked = history.stages.has(newest + '/local-revoke')
				? newest
				: newest - 1;
			return {
				newest,
				revoked: Math.max(0, revoked),
				signed: Math.max(
					newest,
					...[...inFlightAssetUpdates(history).keys()].map(Number)
				)
			};
		}
		const opening = this.finalOpeningRecord(channelId);
		const ledger = opening && this.latestFinalUpdate(opening, true);
		const ledgers = ledger
			? [ledger, ...Object.values(ledger.alternatives ?? {})]
			: [];
		// The commitment that a plain round adds is stored with the revocation.
		const newest = Math.max(0, ...ledgers.map(({ local }) => local.height));
		return {
			newest,
			revoked: newest,
			signed: Math.max(
				newest,
				...ledgers.flatMap(({ remote, inFlight }) => [
					remote.height,
					inFlight?.height ?? 0
				])
			)
		};
	}

	/** Nothing is signed for a channel whose data here is older than its peer's. */
	private requireCurrentData(channelId: string): void {
		if (finalDataLoss(this, channelId)) throw new FinalUpdateDataLossError();
	}

	/**
	 * Mark a channel whose data here is older than its peer's, for good, with
	 * the peer's `point` where it is known (storage/final-data-loss.ts). Not one
	 * whose exit was asked for: that is with the server. And not in a copy of the
	 * wallet, which does not read how far its channels are.
	 */
	private markFinalDataLoss(channelId: string, point?: Buffer): void {
		const marked = finalDataLoss(this, channelId);
		if (
			(marked && (!point || marked.point?.equals(point))) ||
			!this.canSignFinalOpening ||
			this.finalOpeningExitRequested(channelId)
		)
			return;
		if (!this.assetChannel(channelId))
			try {
				// An earlier release reads the mark in the ledger alone.
				this.updateFinalLedger(
					channelId,
					([{ s }]): void => {
						s.dataLoss = true;
					},
					'reestablish'
				);
			} catch {
				// It has the mark already, or the channel has no ledger yet.
			}
		this.saveMetadata(finalDataLossKey(channelId), finalDataLossRow(point));
		this.proveFinalChannel(channelId);
	}

	/**
	 * The peer's secret for `height` whose public key is `point` (#2151 step
	 * 2b), looked up lazily in each source that holds it durably: the records'
	 * shachains below their N, the plain log's latest snapshot, and each asset
	 * era's `(height + 1)/peer-revoke` stage. It never throws on a
	 * disagreement: it returns the candidate that matches the point, with
	 * `conflict`, and notes the conflict for the chain watcher. Private.
	 */
	private loadFinalPeerSecret(
		channelId: string,
		height: bigint,
		point: Buffer
	): IFinalPeerSecret {
		const candidates = this.peerSecretCandidates(channelId, height);
		const distinct = new Set(candidates.map((s) => s.toString('hex')));
		const secret =
			candidates.find((s) => {
				try {
					return getPublicKey(s).equals(point);
				} catch {
					return false;
				}
			}) ?? null;
		const conflict = distinct.size > 1;
		if (conflict) noteFinalPeerSecretConflict(channelId, height);
		return { secret: secret && Buffer.from(secret), conflict };
	}

	/** Every peer secret of the channel by height, for tests and diagnostics; it throws on a disagreement. Private. */
	private loadFinalPeerSecrets(channelId: string): Map<bigint, Buffer> {
		const out = new Map<bigint, Buffer>();
		const sources = this.peerSecretSources(channelId);
		if (!sources) return out;
		const take = (height: bigint, secret: Buffer): void => {
			const prior = out.get(height);
			if (prior && !prior.equals(secret))
				throw new Error('Inconsistent peer revocation secrets');
			out.set(height, secret);
		};
		for (const r of sources.records)
			for (const [h, s] of shachainSecrets(
				r.seed.shachain,
				BigInt(r.stateNumber)
			))
				take(h, s);
		if (sources.plain)
			for (const [h, s] of shachainSecrets(
				sources.plain.shachain,
				BigInt(sources.plain.remote.height)
			))
				take(h, s);
		for (const history of sources.asset())
			for (const [stage, wire] of history.stages) {
				const [h, kind] = stage.split('/');
				const secret =
					kind === 'peer-revoke' && this.revealedSecret(channelId, wire);
				if (secret && BigInt(h) > 0n) take(BigInt(h) - 1n, secret);
			}
		return new Map([...out.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)));
	}

	/** The sources of peer secrets, or none in a wallet that keeps neither ledger (generations 1 and 3). */
	/** The peer secret sources of each channel, kept for one claim build. */
	private peerSecretScope?: Map<
		string,
		ReturnType<SqliteStorage['readPeerSecretSources']>
	>;
	/** Run one claim build with the sources of every height read once. */
	private finalPeerSecretScope<T>(run: () => T): T {
		if (this.peerSecretScope) return run();
		this.peerSecretScope = new Map();
		try {
			return run();
		} finally {
			this.peerSecretScope = undefined;
		}
	}
	private peerSecretSources(
		channelId: string
	): ReturnType<SqliteStorage['readPeerSecretSources']> {
		const scope = this.peerSecretScope;
		if (!scope) return this.readPeerSecretSources(channelId);
		if (!scope.has(channelId))
			scope.set(channelId, this.readPeerSecretSources(channelId));
		return scope.get(channelId)!;
	}
	private readPeerSecretSources(channelId: string): {
		records: IFinalChannelTypeRecord[];
		plain?: IFinalLedgerState;
		asset: () => ReturnType<typeof assetUpdateHistory>[];
	} | null {
		if (
			!this.walletIdentity ||
			(!this.updateWallet && !this.assetSpliceWallet) ||
			!/^[0-9a-f]{64}$/.test(channelId)
		)
			return null;
		const opening = this.finalOpeningRecord(channelId);
		const state = opening && this.channelTypeState(channelId);
		if (!opening || !state) return null;
		const records = state.records;
		const plainHistory =
			!state.openingAsset || records.some((r) => r.type === 'plain');
		const plain =
			this.canUpdateFinalCommitments && plainHistory
				? currentFinalJournal(
						this.db,
						finalSignerLost(this, channelId)
							? null
							: this.requireOpeningAuthority(),
						channelId,
						opening.nonceKey
				  )?.state
				: undefined;
		const eras = [state.openingAsset, ...records.map((r) => r.type === 'asset')]
			.map((asset, era) => (asset ? era : -1))
			.filter((era) => era >= 0);
		let asset: ReturnType<typeof assetUpdateHistory>[] | undefined;
		return {
			records,
			...(plain && { plain }),
			// Each asset era is read once, on first use.
			asset: () =>
				(asset ??= this.assetSpliceWallet
					? eras.map((era) => assetEraHistory(this, channelId, era))
					: [])
		};
	}

	/** Each source's candidate secret for one height. */
	private peerSecretCandidates(channelId: string, height: bigint): Buffer[] {
		const sources = this.peerSecretSources(channelId);
		if (!sources || height < 0n) return [];
		const out: Buffer[] = [];
		for (const r of sources.records) {
			if (height >= BigInt(r.stateNumber)) continue;
			const s = shachainSecret(r.seed.shachain, height);
			if (s) out.push(s);
		}
		if (sources.plain && height < BigInt(sources.plain.remote.height)) {
			const s = shachainSecret(sources.plain.shachain, height);
			if (s) out.push(s);
		}
		for (const history of sources.asset()) {
			const wire = history.stages.get(height + 1n + '/peer-revoke');
			const s = wire && this.revealedSecret(channelId, wire);
			if (s) out.push(s);
		}
		return out;
	}

	/** The secret a stored revoke_and_ack reveals, when it names this channel. */
	private revealedSecret(channelId: string, wire: string): Buffer | null {
		try {
			const msg = decodeRevokeAndAckMessage(Buffer.from(wire, 'hex'), {
				finalTaproot: true
			});
			return msg.channelId.toString('hex') === channelId
				? msg.perCommitmentSecret
				: null;
		} catch {
			return null;
		}
	}

	/**
	 * Retain a pending conversion's exits (#2151 step 2b): the parent branch of
	 * the current type on the live funding and the candidate branch of the
	 * other type, both at the current height. Step 4 calls this while signing a
	 * conversion; no production path calls it before then. A second retain of
	 * the same bytes is a no-op.
	 */
	retainFinalConversionExits(
		channelId: string,
		exits: IFinalConversionExits,
		root: BIP32Interface
	): IFinalConversionExits {
		if (!this.canConvertAssetChannels)
			throw new Error('Conversion exits require an original conversion wallet');
		if (this.db.inTransaction)
			throw new Error('Conversion exits require a top-level commit');
		const opening =
			typeof channelId === 'string' && /^[0-9a-f]{64}$/.test(channelId)
				? this.finalOpeningRecord(channelId)
				: null;
		const session = opening?.nonces.session;
		const state = opening && this.channelTypeState(channelId);
		if (
			!opening ||
			!session?.updateLimits ||
			!opening.nonces.signing?.fundingTransaction ||
			!opening.nonces.signing.exit ||
			!state
		)
			throw new Error('Conversion exits require a funded ready channel');
		let canonical: IFinalConversionExits;
		try {
			canonical = canonicalFinalConversionExits(exits);
		} catch {
			throw new Error('Invalid conversion exits');
		}
		// The canonical form keeps every field, whatever the input's key order.
		if (!isDeepStrictEqual(copyJson(canonical), copyJson(exits)))
			throw new Error('Invalid conversion exits');
		const retained = this.finalConversions(channelId);
		const same = retained.find((c) => c.digest === canonical.digest);
		// A reverted digest is retained no more (#2151 Step 6a, v1.1 item 6),
		// nor a parent-closed one (#2151 Step 6c2, section 2.2).
		if (same?.reverted) throw new Error(CONVERSION_REVERT_TEXTS.reverted);
		if (same?.parentClosed)
			throw new Error(CONVERSION_PARENT_CLOSE_TEXTS.ended);
		if (same?.dropped) throw new Error('Conversion exits were dropped');
		if (same) {
			// Only the exits are compared, never the state fields.
			const { stateNumber, digest, parent, candidate } = same;
			const prior = { stateNumber, digest, parent, candidate };
			if (isDeepStrictEqual(copyJson(prior), copyJson(canonical)))
				return copyJson(canonical);
			throw new Error('Conversion exits differ from the retained ones');
		}
		if (this.pendingFinalConversions(channelId).length)
			throw new Error('Another conversion of this channel is pending');
		const current = state.current;
		const { parent, candidate } = canonical;
		if (parent.type !== current.type)
			throw new Error('Conversion parent is not of the current type');
		if (candidate.type === parent.type)
			throw new Error('Conversion candidate does not change the type');
		const live = this.liveFundingOutpoint(channelId);
		if (
			!live ||
			live.txid !== parent.fundingTxid ||
			live.outputIndex !== parent.outputIndex
		)
			throw new Error('Conversion parent is not the live funding');
		const fundingTx = Transaction.fromHex(candidate.funding.fundingTxHex);
		if (
			fundingTx.getId() !== candidate.fundingTxid ||
			candidate.funding.fundingOutputIndex !== candidate.outputIndex ||
			!fundingTx.ins.some(
				(i) =>
					Buffer.from(i.hash).reverse().toString('hex') ===
						parent.fundingTxid && i.index === parent.outputIndex
			)
		)
			throw new Error('Conversion candidate must spend its parent');
		if (
			this.finalChannelFundings(channelId).some(
				(f) =>
					f.txid === candidate.fundingTxid &&
					f.outputIndex === candidate.outputIndex
			)
		)
			throw new Error('Conversion candidate funding must be new');
		const index = candidate.funding.localFundingKeyIndex;
		this.requireOpeningAuthority().requireAllocatedChannelKey(index);
		if (
			this.channelFundings(channelId, state).some((f) => f.keyIndex === index)
		)
			throw new Error('Conversion candidate reuses a funding key');
		if (
			finalChannelKeys(
				finalNetworkOf(this),
				root,
				index
			).channelBasepoints.fundingPubkey.toString('hex') !==
			candidate.funding.localFundingPubkey
		)
			throw new Error(
				'Conversion candidate uses a different local funding key'
			);
		const old = this.typeLedgerAt(opening, current);
		if (old.pending)
			throw new Error('Conversion exits require a quiescent channel');
		if (this.channelSpliceInProgress(channelId, current))
			throw new Error('Conversion exits require no pending splice attempt');
		if (
			this.finalExitRequested(channelId, opening.nonces) ||
			this.finalSimpleCloseStarted(channelId) ||
			old.dataLoss
		)
			throw new Error('Conversion exits require an open channel');
		if (BigInt(canonical.stateNumber) !== BigInt(old.height))
			throw new Error('Conversion exits name a different state');
		// The candidate's own commitment is at this device's point for N.
		const ownPoint = getPublicKey(
			generateFromSeed(
				finalChannelKeys(finalNetworkOf(this), root, session.channelKeyIndex)
					.perCommitmentSeed,
				MAX_INDEX - BigInt(old.height)
			)
		).toString('hex');
		if (candidate.localRecovery.point !== ownPoint)
			throw new Error(
				"Conversion candidate's local point is not this device's at its state"
			);
		const ledger = this.currentLedgerCommitments(
			channelId,
			current,
			old.height
		);
		if (
			!ledger ||
			ledger.local !== parent.localCommitment ||
			ledger.remote !== parent.remoteCommitment
		)
			throw new Error(
				"Conversion parent differs from the current ledger's commitments"
			);
		const ctx = conversionViewContext(
			opening.candidate,
			session.terms,
			session.assetEvidence?.fundingRoot
		);
		// Each branch is rebuilt by its own type, an asset one at its own feerate.
		for (const branch of [parent, candidate]) {
			if (branch.type === 'plain' && branch === candidate)
				verifyPlainBranchWitness(branch);
			for (const holder of ['local', 'remote'] as const)
				conversionRecoveryView(ctx, branch, holder, canonical.stateNumber);
		}
		this.appendFinalConversionEvent(channelId, {
			kind: 'conversion-exits',
			...canonical
		});
		return copyJson(canonical);
	}

	/**
	 * Reserve a retained conversion's local wallet inputs (#2151 Step 4c1,
	 * section 6.1): written before the host signs them, at most once per
	 * digest (an identical second one is a no-op). An outpoint another
	 * undropped conversion or a splice holds is refused.
	 */
	reserveFinalConversionFunding(
		channelId: string,
		digest: string,
		localOutpoints: string[]
	): void {
		const found = this.conversionForWrite(channelId, digest);
		// Every writer of a row the parser refuses after a revert refuses it
		// first (#2151 Step 6a, v1.1 item 2), so no write leaves the scope
		// unreadable. So does every writer after a parent close (#2151 Step
		// 6c2, section 2.2).
		if (found.reverted) throw new Error(CONVERSION_REVERT_TEXTS.reverted);
		if (found.parentClosed)
			throw new Error(CONVERSION_PARENT_CLOSE_TEXTS.ended);
		if (found.dropped) throw new Error('Conversion exits were dropped');
		if (
			!Array.isArray(localOutpoints) ||
			localOutpoints.some(
				(o) =>
					typeof o !== 'string' || !/^[0-9a-f]{64}:(0|[1-9][0-9]*)$/.test(o)
			) ||
			new Set(localOutpoints).size !== localOutpoints.length
		)
			throw new Error('Invalid conversion exits');
		if (found.reserved) {
			if (isDeepStrictEqual(found.reserved, localOutpoints) && !found.released)
				return;
			throw new Error('Invalid conversion exits');
		}
		if (found.released) throw new Error('Invalid conversion exits');
		const held = this.loadFinalSpliceWalletOutpoints();
		if (localOutpoints.some((o) => held.has(o)))
			throw new Error(FINAL_CONVERSION_TEXTS.reserved);
		this.appendFinalConversionEvent(channelId, {
			kind: 'funding-reserved',
			digest,
			localOutpoints: [...localOutpoints]
		});
	}

	/**
	 * Release a retained conversion (#2151 step 2b, Step 4c1 section 6.1): its
	 * funding witnesses are about to leave, so the candidate's local exit may
	 * be offered for broadcast. The release carries our exact
	 * `tx_signatures` and the replay facts; it needs the digest's
	 * reservation, and the facts must rebuild the retained candidate, with
	 * `wire` (and at the taker the giver's packet and the signed candidate)
	 * verifying against them. A dropped digest is refused before `funding` is
	 * read. A second release is a no-op.
	 */
	releaseFinalConversionExits(
		channelId: string,
		digest: string,
		funding: IFinalConversionFunding
	): void {
		const found = this.conversionForWrite(channelId, digest);
		// Before the repeat's no-op, so a reverted release is never taken
		// for a live one (#2151 Step 6a, v1.1 item 2), nor a parent-closed one
		// (#2151 Step 6c2, section 2.2).
		if (found.reverted) throw new Error(CONVERSION_REVERT_TEXTS.reverted);
		if (found.parentClosed)
			throw new Error(CONVERSION_PARENT_CLOSE_TEXTS.ended);
		if (found.dropped) throw new Error('Conversion exits were dropped');
		if (found.released) return;
		if (!found.reserved) throw new Error('Invalid conversion exits');
		const { released: _r, dropped: _d, reserved, ...rest } = found;
		verifyConversionRelease(channelId, rest, reserved, funding);
		// The released attempt's id is the open record's (#2151 Step 5a,
		// section 1), so it stays readable once that record is closed.
		if (funding.attempt !== this.openConversionAttempt(channelId)?.attempt)
			throw new Error('Invalid conversion exits');
		this.appendFinalConversionEvent(channelId, {
			kind: 'conversion-released',
			digest,
			funding: copyJson(funding)
		});
	}

	/**
	 * The giver's fully signed candidate (#2151 Step 4c1, sections 5.5 and
	 * 7.3): written once per released digest, after its witnesses verify
	 * against the release's facts. False when it was already recorded.
	 */
	recordFinalConversionFunded(
		channelId: string,
		digest: string,
		transaction: string
	): boolean {
		const found = this.conversionForWrite(channelId, digest);
		if (found.reverted) throw new Error(CONVERSION_REVERT_TEXTS.reverted);
		this.refuseEndedFundingStep(found);
		if (!found.released || found.funding?.role !== 'giver')
			throw new Error('Conversion exits were not released');
		if (found.funded !== undefined) return false;
		let tx: Transaction;
		try {
			tx = Transaction.fromHex(transaction);
		} catch {
			throw new Error('Invalid conversion exits');
		}
		verifyConversionCandidateTransaction(found.funding, tx);
		this.appendFinalConversionEvent(channelId, {
			kind: 'conversion-funded',
			digest,
			transaction: tx.toHex()
		});
		return true;
	}

	/** The giver's timer or a taker tx_abort after release (section 9): once per released digest; false when already. */
	recordFinalConversionUnanswered(channelId: string, digest: string): boolean {
		const found = this.conversionForWrite(channelId, digest);
		if (found.reverted) throw new Error(CONVERSION_REVERT_TEXTS.reverted);
		this.refuseEndedFundingStep(found);
		if (!found.released || found.funding?.role !== 'giver')
			throw new Error('Conversion exits were not released');
		if (found.unanswered) return false;
		this.appendFinalConversionEvent(channelId, {
			kind: 'conversion-unanswered',
			digest
		});
		return true;
	}

	/** The host heard of a dropped candidate's end (section 12): once per dropped digest; false when already. */
	recordFinalConversionTold(channelId: string, digest: string): boolean {
		const found = this.conversionForWrite(channelId, digest);
		if (!found.dropped) throw new Error('Conversion exits were not dropped');
		if (found.told) return false;
		this.appendFinalConversionEvent(channelId, {
			kind: 'conversion-told',
			digest
		});
		return true;
	}

	/**
	 * Every released, undropped candidate of the channel with its funding,
	 * the giver's funded transaction and its unanswered flag (#2151 Step
	 * 4c1, section 6.3). Strict, behind the conversion row count: a malformed
	 * scope throws, and its callers fail closed.
	 */
	releasedFinalConversions(channelId: string): IReleasedFinalConversion[] {
		if (typeof channelId !== 'string' || !/^[0-9a-f]{64}$/.test(channelId))
			return [];
		// A confirmed candidate is the channel's funding (#2151 Step 5a, 4.1),
		// and a reverted one is not released (#2151 Step 6a, section 2), nor
		// one a parent close ended (#2151 Step 6c2, section 2.2).
		return this.finalConversions(channelId)
			.filter(
				(c): boolean =>
					c.released &&
					!c.dropped &&
					!!c.funding &&
					!c.confirmed &&
					!c.reverted &&
					!c.parentClosed
			)
			.map(releasedFinalConversion);
	}

	// ---- The lock and the adoption (#2151 Step 5a) ----
	// @internal: the conversion's lock coordinator reaches these through
	// storage/final-branch-readers.ts.

	/** A released, undropped, unreverted conversion of the digest for the 5a writers, or a throw. */
	private releasedForWrite(
		channelId: string,
		digest: string
	): IFinalConversionState & { funding: IFinalConversionFunding } {
		const found = this.conversionForWrite(channelId, digest);
		// No lock row and no confirmation after a revert (#2151 Step 6a,
		// v1.1 item 2) or a parent close (#2151 Step 6c2, section 2.2).
		if (found.reverted) throw new Error(CONVERSION_REVERT_TEXTS.reverted);
		if (found.parentClosed)
			throw new Error(CONVERSION_PARENT_CLOSE_TEXTS.ended);
		if (found.dropped) throw new Error('Conversion exits were dropped');
		if (!found.released || !found.funding)
			throw new Error('Conversion exits were not released');
		return found as IFinalConversionState & {
			funding: IFinalConversionFunding;
		};
	}

	/** Whether a `channel-type` record of the channel adopts the conversion. */
	private conversionAdopted(
		channelId: string,
		c: IFinalConversionState
	): boolean {
		return !!this.adoptingRecord(channelId, c);
	}

	/** The `channel-type` record that adopts the conversion: its funding is the candidate's and its parent the release's. */
	private adoptingRecord(
		channelId: string,
		c: IFinalConversionState
	): IFinalChannelTypeRecord | undefined {
		if (!c.funding) return undefined;
		const parent = {
			txid: Transaction.fromHex(c.funding.terms.parent).getId(),
			outputIndex: c.funding.terms.parentIndex
		};
		return (this.channelTypeState(channelId)?.records ?? []).find(
			(r): boolean => {
				const o = outpointOf(r.funding);
				return (
					o.txid === c.candidate.fundingTxid &&
					o.outputIndex === c.candidate.outputIndex &&
					r.parent.txid === parent.txid &&
					r.parent.outputIndex === parent.outputIndex
				);
			}
		);
	}

	/**
	 * A settled conversion (#2151 Step 5c1, 3.3): released, not dropped, and
	 * adopted by a record or, since #2151 Step 6a (section 2), reverted, or
	 * since #2151 Step 6c2 (section 2.2) ended by a parent close. It never
	 * blocks, withdraws, drops or replays for a later attempt; the one
	 * predicate of the pending conversions, the drop and the startup sweep.
	 */
	private conversionSettled(
		channelId: string,
		c: IFinalConversionState
	): boolean {
		return (
			c.released &&
			!c.dropped &&
			(!!c.reverted || !!c.parentClosed || this.conversionAdopted(channelId, c))
		);
	}

	/**
	 * #2403: each channel of the wallet that holds an asset, or whose records
	 * do not say. One that does not read hides none of the others.
	 */
	private finalAssetChannels(
		settled: (channelId: string) => readonly string[]
	): IFinalAssetChannels {
		const found: IFinalAssetChannels = { channels: [], unreadable: new Map() };
		if (this.finalGeneration !== 3 && !this.assetSpliceWallet) return found;
		const rows = this._stmt(
			'SELECT channel_id AS id FROM final_opening_candidates ORDER BY channel_id'
		).all() as { id: string }[];
		for (const { id } of rows)
			try {
				if (this.holdsAsset(id, settled(id))) found.channels.push(id);
			} catch (error) {
				found.unreadable.set(
					id,
					error instanceof Error ? error.message : String(error)
				);
			}
		return found;
	}

	/**
	 * Whether units of this side are, or may come to be, in the channel's
	 * outputs (#2403). With an `output-claim` record under one of `settled`
	 * its close owes this side nothing more.
	 */
	private holdsAsset(id: string, settled: readonly string[]): boolean {
		const { nonces } = this.finalOpeningRecord(id)!;
		// Until the peer's tx_signatures are stored or its funding is seen: a
		// peer that gave the opening up leaves it signed by this side for good.
		if (!nonces.signing?.fundingTransaction) return false;
		if (!nonces.session?.assetEvidence && !this.finalBranchRows(id))
			return false;
		if (
			this.assetSpliceWallet &&
			this.finalJournal()
				.read<{ template: string }>('output-claim', id)
				.records.some((r): boolean => settled.includes(r.template))
		)
			return false;
		const atStake = this.finalConversions(id).some(conversionAtStake);
		return atStake || this.loadFinalChannelKind(id) === 'asset';
	}

	/**
	 * The funding step's writers append unchecked, so each refuses a digest
	 * the parser closes to them first (#2151 Step 6c2, sections 2.2 and
	 * 3.2): after a parent close with its text, after a stuck row as the
	 * parser would.
	 */
	private refuseEndedFundingStep(found: IFinalConversionState): void {
		if (found.parentClosed)
			throw new Error(CONVERSION_PARENT_CLOSE_TEXTS.ended);
		if (found.stuck) throw new Error('Invalid conversion exits');
	}

	/** Append one conversion event once the scope, with it, still reads strictly. */
	private appendCheckedConversionEvent(
		channelId: string,
		event: FinalConversionEvent
	): void {
		const { records } = this.finalJournal().read<unknown>(
			'conversion',
			channelId
		);
		checkedFinalConversions([...records, event]);
		this.appendFinalConversionEvent(channelId, event);
	}

	/**
	 * A lock event of the released candidate (section 2.2): `peer`, `local`
	 * with its block height, or `reconcile`. Refused for a digest that is not
	 * released or is dropped, for terms of another channel, for a `local` or
	 * `peer` once a record adopted the candidate, and for anything the lock's
	 * history would refuse. The head is read again at the append.
	 */
	private recordFinalConversionLock(
		channelId: string,
		digest: string,
		event: IAssetSpliceLockEvent,
		blockHeight?: number
	): void {
		const found = this.releasedForWrite(channelId, digest);
		if (!event || typeof event !== 'object' || !event.terms)
			throw new Error('Invalid conversion exits');
		if (event.terms.channelId !== channelId)
			throw new Error('Invalid conversion exits');
		if (
			(event.kind === 'local' || event.kind === 'peer') &&
			this.conversionAdopted(channelId, found)
		)
			throw new Error('Asset conversion is already adopted');
		// After the confirmation only a `reconcile` (#2151 Step 5b, 6.2); the
		// scope's read refuses a second one.
		if (found.confirmed && event.kind !== 'reconcile')
			throw new Error('Invalid conversion exits');
		this.appendCheckedConversionEvent(channelId, {
			kind: 'conversion-lock',
			digest,
			event: copyJson(event),
			...(blockHeight !== undefined && { blockHeight })
		});
	}

	/**
	 * The host confirmed the adopted candidate (section 4.3): once per digest,
	 * after its `local` and `peer`, while a record adopts it and the attempt
	 * record is closed (amendment v2.1 item 12). False when already written.
	 */
	private recordFinalConversionConfirmed(
		channelId: string,
		digest: string,
		txid: string,
		blockHash: string
	): boolean {
		const found = this.releasedForWrite(channelId, digest);
		if (found.confirmed) return false;
		if (!this.conversionAdopted(channelId, found))
			throw new Error('Asset conversion is not adopted');
		if (this.conversionAttemptOpen(channelId))
			throw new Error('Asset conversion attempt record is still open');
		this.appendCheckedConversionEvent(channelId, {
			kind: 'conversion-confirmed',
			digest,
			txid,
			blockHash
		});
		return true;
	}

	/**
	 * Close the open attempt record of an adopted conversion (section 4.2):
	 * its withdrawal at `sequence` with the reason "Asset conversion
	 * adopted", and no drop. Refused unless a record adopts a released
	 * candidate whose release names the open record's attempt.
	 */
	private closeAdoptedConversionAttempt(
		channelId: string,
		sequence: number
	): void {
		this.requireConversionAttemptWriter();
		const refused = 'Asset conversion attempt record is not the adopted one';
		if (typeof channelId !== 'string' || !/^[0-9a-f]{64}$/.test(channelId))
			throw new Error(refused);
		const journal = this.finalJournal();
		const { events, head } = this.readConversionAttempts(journal, channelId);
		const open = events.at(-1);
		if (
			!Number.isSafeInteger(sequence) ||
			sequence !== events.length ||
			open?.kind !== 'conversion-attempt'
		)
			throw new Error(refused);
		const adopted = this.finalConversions(channelId).some(
			(c): boolean =>
				c.released &&
				!c.dropped &&
				c.funding?.attempt === open.attempt &&
				this.conversionAdopted(channelId, c)
		);
		if (!adopted) throw new Error(refused);
		this.appendConversionAttemptEvent(journal, channelId, head, {
			kind: 'conversion-withdrawn',
			attempt: open.attempt,
			reason: CONVERSION_ADOPTED_REASON
		});
	}

	// ---- The revert (#2151 Step 6a) ----
	// @internal: the manager's revert hook, the transport and the claim
	// builders reach these through storage/final-branch-readers.ts.

	/**
	 * Revert a released candidate (#2151 Step 6a, section 1 and v1.1 item
	 * 4): `conversion-reverted` with its conflict, on disk facts only.
	 * Refused for a reverted digest, once our own `local`, a `reconcile`,
	 * the confirmation or an adoption is on disk (Q4), while an exit is
	 * requested and once a simple close started; the scope's strict read
	 * refuses an unreleased digest and a conflict that is not one. The chain
	 * view's refusals are the hook's, in the same synchronous turn, and the
	 * attempt record's close is a separate append (v1.1 item 1).
	 */
	private revertFinalConversion(
		channelId: string,
		digest: string,
		conflict: IConversionConflict
	): void {
		this.revertFinalConversionChecks(channelId, digest);
		this.appendCheckedConversionEvent(channelId, {
			kind: 'conversion-reverted',
			digest,
			conflictTxid: conflict.txid,
			inputIndex: conflict.inputIndex,
			height: conflict.height
		});
		this.releaseAfterConversionEnd(channelId, [digest]);
	}

	/**
	 * The revert writer's refusals, dry (#2151 Step 6b, section 6): its text,
	 * or undefined when it would append. One body with the writer's, so the
	 * exchange's guard and the revert cannot drift.
	 */
	private revertFinalConversionRefusal(
		channelId: string,
		digest: string
	): string | undefined {
		try {
			this.revertFinalConversionChecks(channelId, digest);
			return undefined;
		} catch (error) {
			return error instanceof Error ? error.message : String(error);
		}
	}

	/** Every refusal of `revertFinalConversion` on disk facts, in its order; it throws the first. */
	private revertFinalConversionChecks(channelId: string, digest: string): void {
		const T = CONVERSION_REVERT_TEXTS;
		const found = this.conversionForWrite(channelId, digest);
		if (found.reverted) throw new Error(T.reverted);
		if (found.parentClosed)
			throw new Error(CONVERSION_PARENT_CLOSE_TEXTS.ended);
		// A `peer` row alone does not refuse it: the peer adopts only after
		// our `local` (N7).
		if (
			found.confirmed ||
			found.locks.some(
				(l): boolean => l.kind === 'local' || l.kind === 'reconcile'
			) ||
			this.conversionAdopted(channelId, found)
		)
			throw new Error(T.locked);
		if (
			this.finalExitRequested(
				channelId,
				this.finalOpeningRecord(channelId)!.nonces
			)
		)
			throw new Error(T.exitRequested);
		if (this.finalSimpleCloseStarted(channelId)) throw new Error(T.closing);
	}

	/**
	 * Our own verdict on a released candidate (#2151 Step 6b, section 2 and
	 * v1.1 item 15): `conversion-conflict`, checked as the parser checks it,
	 * and refused for a reverted digest. False, with nothing appended, when
	 * the digest's last row already says the same.
	 */
	private recordConversionConflict(
		channelId: string,
		digest: string,
		conflict: IConversionConflict
	): boolean {
		const found = this.conversionForWrite(channelId, digest);
		if (found.reverted) throw new Error(CONVERSION_REVERT_TEXTS.reverted);
		if (found.parentClosed)
			throw new Error(CONVERSION_PARENT_CLOSE_TEXTS.ended);
		const last = found.conflict;
		if (
			last?.conflictTxid === conflict.txid &&
			last.inputIndex === conflict.inputIndex &&
			last.height === conflict.height
		)
			return false;
		this.appendCheckedConversionEvent(channelId, {
			kind: 'conversion-conflict',
			digest,
			conflictTxid: conflict.txid,
			inputIndex: conflict.inputIndex,
			height: conflict.height
		});
		return true;
	}

	/**
	 * This side's cancel (#2151 Step 6c1, section 2): `conversion-cancelled`,
	 * checked as the parser checks it, refused for a reverted digest. False,
	 * with nothing appended, for an identical repeat; a different second
	 * cancel is refused, since every broadcast reads the first.
	 */
	private recordConversionCancelled(
		channelId: string,
		digest: string,
		cancel: IConversionCancelled
	): boolean {
		const found = this.conversionForWrite(channelId, digest);
		if (found.reverted) throw new Error(CONVERSION_REVERT_TEXTS.reverted);
		if (found.parentClosed)
			throw new Error(CONVERSION_PARENT_CLOSE_TEXTS.ended);
		const known = found.cancelled;
		if (
			known &&
			known.transaction === cancel.transaction &&
			known.cause === cancel.cause &&
			known.fee === cancel.fee
		)
			return false;
		this.appendCheckedConversionEvent(channelId, {
			kind: 'conversion-cancelled',
			digest,
			transaction: cancel.transaction,
			cause: cancel.cause,
			fee: cancel.fee
		});
		return true;
	}

	/**
	 * This side's bump (#2151 Step 6d, section 3): `conversion-bumped`,
	 * checked as the parser checks it, refused for a reverted or
	 * parent-closed digest. False, with nothing appended, for an identical
	 * repeat; a different second row is refused, since every send of the
	 * child reads the one recorded (M3).
	 */
	private recordConversionBumped(
		channelId: string,
		digest: string,
		bump: IConversionBumped
	): boolean {
		const found = this.conversionForWrite(channelId, digest);
		if (found.reverted) throw new Error(CONVERSION_REVERT_TEXTS.reverted);
		if (found.parentClosed)
			throw new Error(CONVERSION_PARENT_CLOSE_TEXTS.ended);
		const known = found.bumped;
		if (
			known &&
			known.transaction === bump.transaction &&
			known.fee === bump.fee &&
			known.feeratePerKw === bump.feeratePerKw
		)
			return false;
		this.appendCheckedConversionEvent(channelId, {
			kind: 'conversion-bumped',
			digest,
			transaction: bump.transaction,
			fee: bump.fee,
			feeratePerKw: bump.feeratePerKw
		});
		return true;
	}

	/** The digest's recorded bump, read tolerantly (#2151 Step 6d, section 3). */
	private conversionBumped(
		channelId: string,
		digest: string
	): IConversionBumped | undefined {
		const b = this.finalConversions(channelId, true).find(
			(r): boolean => r.digest === digest
		)?.bumped;
		return b
			? { transaction: b.transaction, fee: b.fee, feeratePerKw: b.feeratePerKw }
			: undefined;
	}

	/**
	 * Whether the channel's latest released conversion, in the scope's
	 * order, was reverted, read tolerantly (#2151 Step 6c1, the cancel's
	 * check 3): a later conversion, adopted or released, answers false.
	 */
	private latestConversionReverted(channelId: string): boolean {
		const released = this.finalConversions(channelId, true).filter(
			(c): boolean => c.released
		);
		return !!released.at(-1)?.reverted;
	}

	/** The digest's recorded cancel, read tolerantly (#2151 Step 6c1, section 2). */
	private conversionCancelled(
		channelId: string,
		digest: string
	): IConversionCancelled | undefined {
		const c = this.finalConversions(channelId, true).find(
			(r): boolean => r.digest === digest
		)?.cancelled;
		return c
			? { transaction: c.transaction, cause: c.cause, fee: c.fee }
			: undefined;
	}

	/** The digest's last `conversion-conflict`, read tolerantly (#2151 Step 6b, section 2). */
	private conversionConflict(
		channelId: string,
		digest: string
	): IConversionConflict | undefined {
		const c = this.finalConversions(channelId, true).find(
			(r): boolean => r.digest === digest
		)?.conflict;
		return c
			? { txid: c.conflictTxid, inputIndex: c.inputIndex, height: c.height }
			: undefined;
	}

	/**
	 * Close a reverted conversion's open attempt record at `sequence` (#2151
	 * Step 6a, section 1 and v1.1 item 1), the twin of
	 * closeAdoptedConversionAttempt: its withdrawal with the reason "Asset
	 * conversion reverted", and no drop. Refused unless a reverted release
	 * names the open record's attempt.
	 */
	private closeRevertedConversionAttempt(
		channelId: string,
		sequence: number
	): void {
		this.closeEndedConversionAttempt(
			channelId,
			sequence,
			'Asset conversion attempt record is not the reverted one',
			(c): boolean => !!c.reverted,
			CONVERSION_REVERTED_REASON
		);
	}

	/**
	 * Close a parent-closed conversion's open attempt record at `sequence`
	 * (#2151 Step 6c2, section 2.2), the revert's twin: its withdrawal with
	 * the reason "Asset conversion ended by a parent close", and no drop.
	 * Refused unless a parent-closed release names the open record's
	 * attempt.
	 */
	private closeParentClosedConversionAttempt(
		channelId: string,
		sequence: number
	): void {
		this.closeEndedConversionAttempt(
			channelId,
			sequence,
			'Asset conversion attempt record is not the parent-closed one',
			(c): boolean => !!c.parentClosed,
			CONVERSION_PARENT_CLOSED_REASON
		);
	}

	/** The open attempt record at `sequence` withdrawn with `reason`, when an ended release `ended` names its attempt; else `refused`. */
	private closeEndedConversionAttempt(
		channelId: string,
		sequence: number,
		refused: string,
		ended: (c: IFinalConversionState) => boolean,
		reason: string
	): void {
		this.requireConversionAttemptWriter();
		const journal = this.finalJournal();
		const { events, head } = this.readConversionAttempts(journal, channelId);
		const open = events.at(-1);
		if (sequence !== events.length || open?.kind !== 'conversion-attempt')
			throw new Error(refused);
		if (
			!this.finalConversions(channelId).some(
				(c): boolean => ended(c) && c.funding?.attempt === open.attempt
			)
		)
			throw new Error(refused);
		this.appendConversionAttemptEvent(journal, channelId, head, {
			kind: 'conversion-withdrawn',
			attempt: open.attempt,
			reason
		});
	}

	/**
	 * The channel's reverted conversions (#2151 Step 6a, v1.1 item 6), read
	 * tolerantly behind the row count, so a channel with no `conversion`
	 * rows costs one count: what the splice_locked drop, the late
	 * confirmation and its hold, the start's watch and the host's replay
	 * read. None when the scope does not read.
	 */
	private revertedConversions(channelId: string): IRevertedConversion[] {
		return this.finalConversions(channelId, true).flatMap(
			(c): IRevertedConversion[] => {
				const ended = endedConversion(c);
				if (ended?.cause !== 'conflict') return [];
				const { cause: _cause, ...reverted } = ended;
				return [
					{
						...reverted,
						...(c.revertedConfirmed && {
							residual: { ...c.revertedConfirmed }
						})
					}
				];
			}
		);
	}

	/**
	 * The channel's ended conversions (#2151 Step 6c2, section 2.4), read
	 * tolerantly behind the row count: the reverted ones as
	 * `revertedConversions` reads them, the parent-closed ones and the
	 * stuck ones, each with its cause. What the host's told pass reads.
	 */
	private endedConversions(channelId: string): IEndedConversion[] {
		return this.finalConversions(channelId, true).flatMap(
			(c): IEndedConversion[] => {
				const ended = endedConversion(c);
				return ended ? [ended] : [];
			}
		);
	}

	/**
	 * Our own commitment at `height` on a conversion candidate is revoked
	 * (#2151 Step 6a, v1.1 item 10): the parent's current local commitment
	 * height is past it. On a plain ledger that is its update status's
	 * local height; on an asset one its committed round, or before the peer
	 * revoked, our own `(height + 1)/local-revoke`. Never
	 * `finalOwnCommitmentRevoked`, which answers false in the current era. A
	 * read that throws answers `unread`: revoked for the offer, so such an
	 * exit is never offered, and unrevoked for the claims (#2151 Step 6a,
	 * v1.5 item 1), so our own outputs are still swept.
	 */
	private candidateOwnRevoked(
		channelId: string,
		height: bigint,
		unread: boolean
	): boolean {
		try {
			if (!this.assetChannel(channelId))
				return (
					BigInt(this.loadFinalUpdateStatus(channelId)?.localHeight ?? 0) >
					height
				);
			return (
				assetUpdateHistory(this, channelId).stages.has(
					height + 1n + '/local-revoke'
				) || assetSpliceUpdateHead(this, channelId).nextNumber - 1n > height
			);
		} catch {
			return unread;
		}
	}

	/** The host heard of the revert (#2151 Step 6a, section 4): once per reverted digest; false when already. */
	private recordConversionRevertTold(
		channelId: string,
		digest: string
	): boolean {
		const found = this.conversionForWrite(channelId, digest);
		// Since #2151 Step 6c2 (section 2.4) any ended conversion.
		if (!found.reverted && !found.parentClosed && !found.stuck)
			throw new Error('Conversion exits were not reverted');
		if (found.revertTold) return false;
		this.appendCheckedConversionEvent(channelId, {
			kind: 'conversion-revert-told',
			digest
		});
		return true;
	}

	/**
	 * The reverted candidate seen at a block height (#2151 Step 6a, section
	 * 5 and v1.4 item 1): the residual, with the candidate's txid and that
	 * height, once per reverted digest; false when already.
	 */
	private recordConversionRevertedConfirmed(
		channelId: string,
		digest: string,
		txid: string,
		height: number
	): boolean {
		const found = this.conversionForWrite(channelId, digest);
		if (found.parentClosed)
			throw new Error(CONVERSION_PARENT_CLOSE_TEXTS.ended);
		if (!found.reverted) throw new Error('Conversion exits were not reverted');
		if (found.revertedConfirmed) return false;
		this.appendCheckedConversionEvent(channelId, {
			kind: 'conversion-reverted-confirmed',
			digest,
			txid,
			height
		});
		return true;
	}

	/**
	 * A rule of the record writer refused the released candidate's adoption
	 * with the candidate in a block at its lock depth (#2366): its
	 * `conversion-adoption-refused` at that block, which holds the channel
	 * while it stands. Refused for a digest a record adopts and for anything
	 * the parser refuses; false, with nothing appended, while one stands.
	 */
	private recordConversionAdoptionRefused(
		channelId: string,
		digest: string,
		blockHash: string,
		height: number
	): boolean {
		const found = this.releasedForWrite(channelId, digest);
		if (found.adoptionRefused) return false;
		if (this.conversionAdopted(channelId, found))
			throw new Error('Asset conversion is already adopted');
		this.appendCheckedConversionEvent(channelId, {
			kind: 'conversion-adoption-refused',
			digest,
			blockHash,
			height
		});
		return true;
	}

	/**
	 * The refused candidate left the chain (#2366): its
	 * `conversion-refused-left`, which ends the standing refusal and gives
	 * the channel back. False, with nothing appended, when none stands.
	 */
	private recordConversionRefusedLeft(
		channelId: string,
		digest: string
	): boolean {
		const found = this.releasedForWrite(channelId, digest);
		if (!found.adoptionRefused) return false;
		this.appendCheckedConversionEvent(channelId, {
			kind: 'conversion-refused-left',
			digest
		});
		return true;
	}

	/**
	 * Whether a released conversion's adoption refusal stands (#2366), read
	 * tolerantly behind the row count: no record adopts it, and no revert
	 * or parent close ended it.
	 */
	private conversionAdoptionRefused(channelId: string): boolean {
		return this.finalConversions(channelId, true).some(
			(c): boolean =>
				!!c.adoptionRefused &&
				c.released &&
				!c.dropped &&
				!c.reverted &&
				!c.parentClosed &&
				!this.conversionAdopted(channelId, c)
		);
	}

	/**
	 * A close of the released candidate's parent reached 6 blocks deep
	 * (#2151 Step 6c2, section 2.2): `conversion-parent-closed`, read
	 * strictly and refused for a reverted or adopted digest and for anything
	 * the parser refuses (another close once one is on disk among them).
	 * False, with nothing appended, for an identical repeat, which releases
	 * the inputs again: the write that put the row on the device may have
	 * thrown before it did.
	 */
	private recordConversionParentClosed(
		channelId: string,
		digest: string,
		close: { txid: string; height: number }
	): boolean {
		const found = this.conversionForWrite(channelId, digest);
		if (found.reverted) throw new Error(CONVERSION_REVERT_TEXTS.reverted);
		if (this.conversionAdopted(channelId, found))
			throw new Error(CONVERSION_PARENT_CLOSE_TEXTS.parentAdopted);
		const written = (c?: IFinalConversionState): boolean =>
			c?.parentClosed?.closeTxid === close.txid &&
			c.parentClosed.height === close.height;
		const known = written(found);
		if (!known)
			try {
				this.appendCheckedConversionEvent(channelId, {
					kind: 'conversion-parent-closed',
					digest,
					closeTxid: close.txid,
					height: close.height
				});
			} catch (error) {
				// The device commits the row before the wallet does, so an append
				// that throws may still have ended the conversion.
				const now = this.finalConversions(channelId, true).find(
					(c): boolean => c.digest === digest
				);
				if (!written(now)) throw error;
			}
		this.releaseAfterConversionEnd(channelId, [digest]);
		return !known;
	}

	/**
	 * After an adoption a reorganisation undid, a conflict 6 blocks deep on
	 * one of the candidate's own inputs (#2151 Step 6c2, section 3.2):
	 * `conversion-stuck`, refused for a digest no record adopts with
	 * `reconcile` on disk and for anything the parser refuses. False, with
	 * nothing appended, once a stuck row is on disk.
	 */
	private recordConversionStuck(
		channelId: string,
		digest: string,
		conflict: IConversionConflict
	): boolean {
		const found = this.conversionForWrite(channelId, digest);
		if (
			!found.locks.some((l): boolean => l.kind === 'reconcile') ||
			!this.conversionAdopted(channelId, found)
		)
			throw new Error(CONVERSION_STUCK_TEXTS.notStuck);
		if (found.stuck) return false;
		this.appendCheckedConversionEvent(channelId, {
			kind: 'conversion-stuck',
			digest,
			conflictTxid: conflict.txid,
			inputIndex: conflict.inputIndex,
			height: conflict.height
		});
		this.releaseAfterConversionEnd(channelId, [digest]);
		return true;
	}

	/**
	 * Our own commitment at `height` in the current type (#2151 Step 6c2,
	 * v1.1 item 12), through `candidateOwnRevoked`: it answers its third
	 * argument only when its read throws, so two answers that differ name
	 * the unread case.
	 */
	private candidateOwnRevocation(
		channelId: string,
		height: bigint
	): 'revoked' | 'unrevoked' | 'unread' {
		const failClosed = this.candidateOwnRevoked(channelId, height, true);
		const failOpen = this.candidateOwnRevoked(channelId, height, false);
		if (failClosed !== failOpen) return 'unread';
		return failClosed ? 'revoked' : 'unrevoked';
	}

	/**
	 * An exit requested or a simple close started (#2151 Step 6c2, section 1
	 * and v1.1 item 1): the revert writer's two checks, read directly, since
	 * its first refusal can hide them. A read that throws answers true.
	 */
	private conversionExitOrClosing(channelId: string): boolean {
		try {
			const opening = this.finalOpeningRecord(channelId);
			if (!opening) return true;
			return (
				this.finalExitRequested(channelId, opening.nonces) ||
				this.finalSimpleCloseStarted(channelId)
			);
		} catch {
			return true;
		}
	}

	/**
	 * The digest's cancel, verdict and adoption, read strictly once (#2151
	 * Step 6c2, v1.1 items 3 and 6): a scope or record that does not read
	 * throws, so the rebroadcast it gates sends nothing. Since #2151 Step 6d
	 * (section 3) also our recorded child, from the same read.
	 */
	private conversionRebroadcastState(
		channelId: string,
		digest: string
	): {
		cancelled: boolean;
		conflict: boolean;
		adopted: boolean;
		child?: string;
	} {
		const c = this.finalConversions(channelId).find(
			(x): boolean => x.digest === digest
		);
		if (!c) throw new Error('Conversion exits were not retained');
		return {
			cancelled: !!c.cancelled,
			conflict: !!c.conflict,
			adopted: this.conversionAdopted(channelId, c),
			...(c.bumped && { child: c.bumped.transaction })
		};
	}

	/**
	 * A released conversion's lock state, read strictly (section 2.2): its
	 * lock events with their block heights, its confirmation, its lock depth
	 * and whether a record adopts it. Null when the digest is not released.
	 * A reverted one reads as dropped (#2151 Step 6a, v1.1 item 6): no lock
	 * source, so the lock registers none.
	 */
	private conversionLockState(
		channelId: string,
		digest: string
	): {
		locks: { event: IAssetSpliceLockEvent; blockHeight?: number }[];
		confirmed?: { txid: string; blockHash: string };
		dropped: boolean;
		minimumDepth: number;
		adopted: boolean;
		refused?: { blockHash: string; height: number };
	} | null {
		const c = this.finalConversions(channelId).find(
			(x): boolean => x.digest === digest
		);
		if (!c?.released || !c.funding) return null;
		return {
			locks: c.locks.map(
				(event, i): { event: IAssetSpliceLockEvent; blockHeight?: number } => ({
					event: copyJson(event),
					...(c.lockHeights[i] !== undefined && {
						blockHeight: c.lockHeights[i]
					})
				})
			),
			...(c.confirmed && { confirmed: { ...c.confirmed } }),
			// A parent-closed one reads as dropped too (#2151 Step 6c2,
			// section 2.2).
			dropped: c.dropped || !!c.reverted || !!c.parentClosed,
			minimumDepth: c.candidate.minimumDepth,
			adopted: this.conversionAdopted(channelId, c),
			// The standing refusal of its adoption (#2366).
			...(c.adoptionRefused && { refused: { ...c.adoptionRefused } })
		};
	}

	/**
	 * The next HTLC ids in the seed of the record that adopts a conversion,
	 * by opening role, read strictly; undefined before the record.
	 */
	private conversionSeedHtlcIds(
		channelId: string,
		digest: string
	): { opener: string; acceptor: string } | undefined {
		const c = this.finalConversions(channelId).find(
			(x): boolean => x.digest === digest
		);
		const seed = c && this.adoptingRecord(channelId, c)?.seed;
		if (!seed) return undefined;
		const { nextLocalId, nextPeerId } = seed;
		return this.finalOpeningRecord(channelId)!.candidate.isInitiator
			? { opener: nextLocalId, acceptor: nextPeerId }
			: { opener: nextPeerId, acceptor: nextLocalId };
	}

	/**
	 * The released, undropped conversions' attempt ids with whether a record
	 * adopts each, confirmed or not (section 4.4), read strictly. A reverted
	 * one is settled and holds no untold drop (#2151 Step 6a, section 2), and
	 * so is a parent-closed one (#2151 Step 6c2, section 2.2).
	 */
	private releasedConversionAttempts(
		channelId: string
	): { attempt: string; adopted: boolean }[] {
		return this.finalConversions(channelId)
			.filter(
				(c): boolean =>
					c.released &&
					!c.dropped &&
					!!c.funding &&
					!c.reverted &&
					!c.parentClosed
			)
			.map((c): { attempt: string; adopted: boolean } => ({
				attempt: c.funding!.attempt,
				adopted: this.conversionAdopted(channelId, c)
			}));
	}

	/**
	 * The current type's commitment height on the live funding (#2151 Step
	 * 5a, v2.4 item 5), or undefined when the ledger does not read.
	 */
	private typeLedgerHeight(channelId: string): number | undefined {
		try {
			const opening = this.finalOpeningRecord(channelId);
			const state = this.channelTypeState(channelId);
			if (!opening || !state) return undefined;
			return this.typeLedgerAt(opening, state.current).height;
		} catch {
			return undefined;
		}
	}

	/**
	 * The released conversion whose candidate is `txid` (display order), read
	 * tolerantly: its lock depth and whether the host confirmed it (amendment
	 * v2.1 item 3), and since #2151 Step 5b the lock's source (6.1) and the
	 * signed candidate this side holds (6.3). Undefined for a channel with
	 * no conversion rows.
	 */
	private conversionOfFunding(
		channelId: string,
		txid: string
	): IConversionOfFunding | undefined {
		const c = this.finalConversions(channelId, true).find(
			(x): boolean =>
				x.released && !x.dropped && x.candidate.fundingTxid === txid
		);
		if (!c?.funding) return undefined;
		let peerNextNonce: string | undefined;
		try {
			peerNextNonce = decodeTxCompleteMessage(
				Buffer.from(c.funding.peerTxComplete, 'hex'),
				{ taproot: true }
			).commitNonces?.next.toString('hex');
		} catch {
			peerNextNonce = undefined;
		}
		const transaction =
			c.funding.role === 'taker' ? c.funding.transaction : c.funded;
		return {
			minimumDepth: c.candidate.minimumDepth,
			confirmed: !!c.confirmed,
			parent: Transaction.fromHex(c.funding.terms.parent).getId(),
			...(peerNextNonce && { peerNextNonce }),
			digest: c.digest,
			fundingIndex: c.funding.fundingIndex,
			attempt: c.funding.attempt,
			direction: c.candidate.type === 'asset' ? 'to-asset' : 'to-bitcoin',
			...(transaction && { transaction })
		};
	}

	/** Each channel's last hold read, keyed by its `channel-type` and `conversion` row count (#2151 Step 5b). */
	private readonly conversionHolds = new Map<
		string,
		{ rows: number; held: boolean } | { rows: number; error: unknown }
	>();

	/**
	 * Whether the latest record's conversion holds `reconcile` after its
	 * adoption (#2151 Step 5b, 6.4 and v1.1 item 7), or since #2151 Step 6a
	 * (v1.1 item 8) a reverted candidate's residual is on disk, or since
	 * #2366 a refused adoption stands. One row count, in
	 * generation 6 only; the scope is read again only when the count
	 * changed, so an update gate does not parse it on each call. A record
	 * with `conversion` rows whose scope does not read strictly throws, and
	 * the callers fail closed.
	 */
	private conversionHeld(channelId: string): boolean {
		const rows = this.finalBranchRows(channelId);
		if (!rows) return false;
		let memo = this.conversionHolds.get(channelId);
		if (memo?.rows !== rows) {
			try {
				memo = { rows, held: this.readConversionHeld(channelId) };
			} catch (error) {
				memo = { rows, error };
			}
			this.conversionHolds.set(channelId, memo);
		}
		if ('error' in memo) throw memo.error;
		return memo.held;
	}

	/** Each channel's last status fold, keyed by its three scopes' row counts (#2151 E1b, S6). */
	private readonly conversionStatuses = new Map<
		string,
		{ key: string; status: IConversionStatus } | { key: string; error: unknown }
	>();

	/**
	 * The store's conversion status of the channel (#2151 E1b, B3 step 3):
	 * none with no attempt row, at one count. The fold is read again only
	 * when a row count of `conversion-attempt`, `conversion` or
	 * `channel-type` changed, so the listing on the payment and forward
	 * paths does not parse the scopes each time (S6). A scope that does not
	 * read throws, from the memo too.
	 */
	private conversionStatusRecords(
		channelId: string
	): IConversionStatus | undefined {
		const attempts = this.conversionAttemptRows(channelId);
		if (!attempts) return undefined;
		const key = attempts + '/' + this.finalBranchRows(channelId);
		let memo = this.conversionStatuses.get(channelId);
		if (memo?.key !== key) {
			try {
				memo = { key, status: this.readConversionStatus(channelId) };
			} catch (error) {
				memo = { key, error };
			}
			this.conversionStatuses.set(channelId, memo);
		}
		if ('error' in memo) throw memo.error;
		return { ...memo.status };
	}

	/**
	 * B3 step 3's fold: R is the scope's last record with its withdrawal,
	 * and C the released, undropped conversion of R's attempt. C's state
	 * goes first, in the order its later rows close it; then R open is an
	 * orphan (S4), since step 1 answers for every live attempt; then R's
	 * withdrawal.
	 */
	private readConversionStatus(channelId: string): IConversionStatus {
		const { events } = this.readConversionAttempts(
			this.finalJournal(),
			channelId
		);
		// The scope alternates a record and its withdrawal.
		const last = events.at(-1);
		const end = last?.kind === 'conversion-withdrawn' ? last : undefined;
		const r = end ? events.at(-2) : last;
		if (r?.kind !== 'conversion-attempt')
			throw new Error(CONVERSION_ATTEMPT_TEXTS.invalid);
		const base = {
			attempt: r.attempt,
			direction: r.direction,
			giver: r.giver,
			isInitiator: r.isInitiator,
			agreementDigest: r.agreement,
			// N6: the hold lists the channel ERRORED whatever the newest
			// attempt's state: a reconcile after its adoption, also once stuck,
			// or a reverted candidate's residual, an earlier conversion's too.
			...(this.conversionHeld(channelId) && { held: true as const })
		};
		const c = this.finalConversions(channelId)
			.filter(
				(x): boolean =>
					x.released && !x.dropped && x.funding?.attempt === r.attempt
			)
			.at(-1);
		if (c?.funding) {
			const state: IConversionStatus['state'] = c.stuck
				? 'stuck'
				: c.parentClosed
				? 'parent-closed'
				: c.reverted
				? 'reverted'
				: this.conversionAdopted(channelId, c)
				? 'adopted'
				: c.cancelled
				? 'cancelled'
				: // This side holds the signed candidate: the taker from its
				// release, the giver from `conversion-funded`.
				c.funding.role === 'taker' || c.funded !== undefined
				? 'funded'
				: 'released';
			const txid = (hex: string): string => Transaction.fromHex(hex).getId();
			return {
				state,
				...base,
				candidateTxid: c.candidate.fundingTxid,
				...(state === 'released' && c.unanswered && { unanswered: true }),
				// R2: a verdict shows only where a cancel or a revert is ahead.
				...(c.conflict &&
					(state === 'released' ||
						state === 'funded' ||
						state === 'cancelled') && { conflicted: true }),
				...(c.bumped && { bumpTxid: txid(c.bumped.transaction) }),
				...(c.cancelled && { cancelTxid: txid(c.cancelled.transaction) }),
				...(state === 'reverted' &&
					c.revertedConfirmed && { revertedConfirmed: true })
			};
		}
		if (!end) return { state: 'pending', ...base, orphan: true };
		return { state: 'withdrawn', ...base, reason: end.reason };
	}

	private readConversionHeld(channelId: string): boolean {
		if (!this.finalBranchRows(channelId, 'conversion')) return false;
		// A reverted candidate seen at a block height after its revert holds
		// the channel, recorded or not (#2151 Step 6a, v1.1 item 8): its spend
		// of the parent took the parent's output. It stays held if the
		// candidate later leaves the chain again (N5). Read tolerantly, so an
		// unrecorded channel's unreadable scope keeps its answer; a recorded
		// one's throws below.
		if (
			this.finalConversions(channelId, true).some(
				(c): boolean => !!c.revertedConfirmed
			)
		)
			return true;
		// A refused adoption whose candidate is in a block holds it too
		// (#2366), until the candidate leaves the chain, a record adopts it or
		// a revert or parent close ends it; read as tolerantly.
		if (this.conversionAdoptionRefused(channelId)) return true;
		return !!this.reconciledState(channelId);
	}

	/**
	 * The conversion the latest record adopts with `reconcile` on disk, read
	 * strictly: the hold's (#2151 Step 5b, 6.4) and the stuck case's (#2151
	 * Step 6c2, section 3.1). None with no record.
	 */
	private reconciledState(
		channelId: string
	): IFinalConversionState | undefined {
		const record = this.channelTypeState(channelId)?.records.at(-1);
		if (!record) return undefined;
		const funding = outpointOf(record.funding);
		const c = this.finalConversions(channelId).find(
			(x): boolean =>
				x.released &&
				!x.dropped &&
				x.candidate.fundingTxid === funding.txid &&
				x.candidate.outputIndex === funding.outputIndex
		);
		return c &&
			c.locks.some((l): boolean => l.kind === 'reconcile') &&
			this.conversionAdopted(channelId, c)
			? c
			: undefined;
	}

	/**
	 * The reconciled conversion (#2151 Step 6c2, section 3.1), read
	 * tolerantly behind the row count: its candidate, its release's funding
	 * and its stuck row once on disk; none when the scope does not read.
	 */
	private reconciledConversion(
		channelId: string
	): IReconciledConversion | undefined {
		try {
			if (!this.finalBranchRows(channelId, 'conversion')) return undefined;
			const c = this.reconciledState(channelId);
			if (!c?.funding) return undefined;
			return {
				digest: c.digest,
				candidate: c.candidate.fundingTxid,
				candidateIndex: c.candidate.outputIndex,
				stateNumber: c.stateNumber,
				funding: copyJson(c.funding),
				...(c.stuck && { stuck: { ...c.stuck } })
			};
		} catch {
			return undefined;
		}
	}

	/**
	 * The `channel-type` record's input for an adopted conversion (section 3),
	 * built only from what is on disk: the candidate branch, the release's
	 * `peerCommit` and N + 1 nonces, and the old ledger at N. Refused with
	 * "Asset conversion adoption needs its released records" when any is
	 * missing, and since #2151 Step 6a (v1.1 item 6) with "Asset conversion
	 * was reverted" for a reverted candidate.
	 */
	private conversionTypeInput(
		channelId: string,
		digest: string
	): IFinalChannelTypeInput {
		const needs = 'Asset conversion adoption needs its released records';
		try {
			if (!this.canConvertAssetChannels || !/^[0-9a-f]{64}$/.test(channelId))
				throw new Error(needs);
			const c = this.finalConversions(channelId).find(
				(x): boolean => x.digest === digest
			);
			if (c?.reverted) throw new Error(CONVERSION_REVERT_TEXTS.typeReverted);
			// Nor one a parent close ended (#2151 Step 6c2, section 2.2).
			if (c?.parentClosed) throw new Error(CONVERSION_PARENT_CLOSE_TEXTS.ended);
			const f = c?.funding;
			const opening = this.finalOpeningRecord(channelId);
			const state = this.channelTypeState(channelId);
			if (
				!c ||
				!c.released ||
				c.dropped ||
				!f?.peerCommit ||
				!opening ||
				!state
			)
				throw new Error(needs);
			const old = this.typeLedgerAt(opening, state.current);
			if (BigInt(old.height) !== BigInt(c.stateNumber)) throw new Error(needs);
			const next = (raw: string): string => {
				const nonces = decodeTxCompleteMessage(Buffer.from(raw, 'hex'), {
					taproot: true
				}).commitNonces;
				if (!nonces) throw new Error(needs);
				return nonces.next.toString('hex');
			};
			const localNext = next(f.localTxComplete);
			const peerNext = next(f.peerTxComplete);
			const b = c.candidate;
			const revocations = {
				...(old.revocations.localRevoke !== undefined && {
					localRevoke: old.revocations.localRevoke
				}),
				...(old.revocations.peerRevoke !== undefined && {
					peerRevoke: old.revocations.peerRevoke
				})
			};
			const base = {
				kind: 'channel-type' as const,
				type: b.type,
				channelType:
					b.type === 'plain' ? b.channelType : ASSET_SPLICE_RECOVERY_TYPE_HEX,
				stateNumber: c.stateNumber,
				funding: copyJson(b.funding),
				parent: {
					txid: Transaction.fromHex(f.terms.parent).getId(),
					outputIndex: f.terms.parentIndex
				}
			};
			if (b.type === 'plain')
				return canonicalFinalChannelTypeInput({
					...base,
					seed: {
						local: {
							tx: b.localCommitment,
							signed: f.peerCommit,
							nextNonce: { pub: localNext, source: 'splice' }
						},
						remote: { tx: b.remoteCommitment, nextNonce: { pub: peerNext } },
						...revocations,
						funds: {
							feeratePerKw: b.localRecovery.feeratePerKw,
							local: b.localRecovery.localBalanceMsat,
							peer: b.localRecovery.remoteBalanceMsat,
							htlcs: []
						},
						nextLocalId: old.nextLocalId,
						nextPeerId: old.nextPeerId
					}
				});
			const { type: _type, feeratePerKw, ...member } = b;
			const input: IFinalChannelTypeInput = {
				...base,
				seed: {
					members: [copyJson(member)],
					feerate: feeratePerKw,
					nextLocalId: old.nextLocalId,
					nextPeerId: old.nextPeerId,
					htlcs: [],
					peerNextPoint: old.peerPoints[1].toString('hex'),
					peerNonces: [peerNext],
					localNonces: [localNext],
					...revocations,
					digest: ''
				}
			};
			(input.seed as { digest: string }).digest = finalAssetSeedDigest(
				channelId,
				opening.candidate.isInitiator,
				input
			);
			return canonicalFinalChannelTypeInput(input);
		} catch (error) {
			if (
				error instanceof Error &&
				(error.message === needs ||
					error.message === CONVERSION_REVERT_TEXTS.typeReverted ||
					error.message === CONVERSION_PARENT_CLOSE_TEXTS.ended)
			)
				throw error;
			throw new Error(needs);
		}
	}

	/**
	 * The told pass's work (#2151 Step 4c1, section 12): every dropped digest
	 * that names its attempt and has no `conversion-told`, over every channel
	 * with conversion rows, with that attempt's record when the attempt scope
	 * holds it. A channel whose scopes do not read is skipped.
	 */
	untoldFinalConversionDrops(): {
		channelId: string;
		digest: string;
		attempt: string;
		record?: IConversionAttemptFields;
	}[] {
		if (!this.canConvertAssetChannels) return [];
		const out: {
			channelId: string;
			digest: string;
			attempt: string;
			record?: IConversionAttemptFields;
		}[] = [];
		for (const channelId of this.conversionChannels()) {
			let untold: IFinalConversionState[];
			try {
				untold = checkedFinalConversions(
					this.finalJournal().read<unknown>('conversion', channelId).records
				).filter((c) => c.dropped && c.dropAttempt && !c.told);
			} catch {
				continue;
			}
			if (!untold.length) continue;
			let attempts: FinalConversionAttemptEvent[] = [];
			try {
				attempts = this.readConversionAttempts(
					this.finalJournal(),
					channelId
				).events;
			} catch {
				attempts = [];
			}
			for (const c of untold) {
				const found = attempts.find(
					(e) => e.kind === 'conversion-attempt' && e.attempt === c.dropAttempt
				);
				let record: IConversionAttemptFields | undefined;
				if (found?.kind === 'conversion-attempt') {
					const { kind: _kind, ...fields } = found;
					record = fields;
				}
				out.push({
					channelId,
					digest: c.digest,
					attempt: c.dropAttempt!,
					...(record && { record })
				});
			}
		}
		return out;
	}

	/** A retained conversion for one of the 4c1 writers: the gates, then the strict read. */
	private conversionForWrite(
		channelId: string,
		digest: string
	): IFinalConversionState {
		if (!this.canConvertAssetChannels)
			throw new Error('Conversion exits require an original conversion wallet');
		if (this.db.inTransaction)
			throw new Error('Conversion exits require a top-level commit');
		const found =
			typeof channelId === 'string' &&
			/^[0-9a-f]{64}$/.test(channelId) &&
			this.finalConversions(channelId).find((c) => c.digest === digest);
		if (!found) throw new Error('Conversion exits were not retained');
		return found;
	}

	/** Append one conversion event, reconciling the scope when a failure follows the device slot. */
	private appendFinalConversionEvent(
		channelId: string,
		event: FinalConversionEvent
	): void {
		const journal = this.finalJournal();
		const head = journal.read('conversion', channelId);
		this.channelTypes.delete(channelId);
		try {
			journal.append('conversion', channelId, head, event);
		} catch (e) {
			// The device slot commits before the wallet row: pull it in, so the
			// fast path's row count sees the row.
			try {
				journal.read('conversion', channelId);
			} catch {
				// The rethrown error below is the one the caller needs.
			}
			throw e;
		}
	}

	// ---- Conversion attempt records (#2151 Step 4a) ----
	// @internal: the conversion transport reaches these through
	// storage/final-branch-readers.ts. The scope `conversion-attempt`
	// alternates a record and its withdrawal (storage/final-conversion-attempt.ts).

	/** The writers' gates: the original generation 6 wallet, at a top-level commit. */
	private requireConversionAttemptWriter(): void {
		if (!this.canConvertAssetChannels)
			throw new Error(CONVERSION_ATTEMPT_TEXTS.wallet);
		if (this.db.inTransaction)
			throw new Error(CONVERSION_ATTEMPT_TEXTS.topLevel);
	}

	/** The channel's attempt events, checked, with the journal head they end at. */
	private readConversionAttempts(
		journal: FinalDeviceJournal,
		channelId: string
	): { events: FinalConversionAttemptEvent[]; head: IFinalJournalHead } {
		const { records, sequence, hash } = journal.read<unknown>(
			'conversion-attempt',
			channelId
		);
		return {
			events: checkedConversionAttempts(records),
			head: { sequence, hash }
		};
	}

	/** Append one attempt event, reconciling the scope when a failure follows the device slot. */
	private appendConversionAttemptEvent(
		journal: FinalDeviceJournal,
		channelId: string,
		head: IFinalJournalHead,
		event: FinalConversionAttemptEvent
	): IFinalJournalHead {
		try {
			return journal.append('conversion-attempt', channelId, head, event);
		} catch (e) {
			// The device slot commits before the wallet row: pull it in, so the
			// row count sees the row.
			try {
				journal.read('conversion-attempt', channelId);
			} catch {
				// The rethrown error below is the one the caller needs.
			}
			throw e;
		}
	}

	/**
	 * The assets that a channel has carried since the conversion of its funding
	 * `parent`: those of the last attempt to one from there. Undefined where no
	 * such attempt is on record, as of an earlier release.
	 */
	finalChannelAssetIds(
		channelId: string,
		parent: { txid: string; outputIndex: number }
	): string[] | undefined {
		const row = this.loadMetadata(finalAssetsKey(channelId, parent));
		return row === null ? undefined : (JSON.parse(row) as string[]);
	}

	/** Append an attempt record and return its scope sequence; refused while the last record is open. */
	private recordConversionAttempt(
		channelId: string,
		fields: IConversionAttemptFields,
		assetIds?: readonly string[]
	): number {
		this.requireConversionAttemptWriter();
		if (typeof channelId !== 'string' || !/^[0-9a-f]{64}$/.test(channelId))
			throw new Error(CONVERSION_ATTEMPT_TEXTS.invalid);
		this.requireCurrentData(channelId);
		const record = canonicalConversionAttempt(fields);
		const journal = this.finalJournal();
		const { events, head } = this.readConversionAttempts(journal, channelId);
		if (events.length % 2) throw new Error(CONVERSION_ATTEMPT_TEXTS.open);
		if (assetIds)
			this.saveMetadata(
				finalAssetsKey(channelId, record.parent),
				JSON.stringify(assetIds)
			);
		return this.appendConversionAttemptEvent(journal, channelId, head, {
			kind: 'conversion-attempt',
			...record
		}).sequence;
	}

	/**
	 * Withdraw the record at `sequence` (amendment A1): appended when that
	 * record of `attempt` is the scope's last row, a no-op when the next row
	 * withdraws it, and refused otherwise.
	 */
	private withdrawConversionAttempt(
		channelId: string,
		sequence: number,
		attempt: string,
		reason: string
	): void {
		this.requireConversionAttemptWriter();
		if (
			typeof channelId !== 'string' ||
			!/^[0-9a-f]{64}$/.test(channelId) ||
			typeof attempt !== 'string' ||
			!/^[0-9a-f]{64}$/.test(attempt) ||
			!Number.isSafeInteger(sequence) ||
			!isCanonicalConversionReason(reason)
		)
			throw new Error(CONVERSION_ATTEMPT_TEXTS.invalid);
		const journal = this.finalJournal();
		const { events, head } = this.readConversionAttempts(journal, channelId);
		const record = sequence >= 1 ? events[sequence - 1] : undefined;
		if (record?.kind !== 'conversion-attempt' || record.attempt !== attempt)
			throw new Error(CONVERSION_ATTEMPT_TEXTS.notRecorded);
		// Every end drops the channel's retained candidates first (#2151 Step
		// 4b): only for the scope's last record, or one whose withdrawal is
		// the last row, so a stale sequence never drops a newer attempt's.
		if (events.length === sequence || events.length === sequence + 1)
			this.dropFinalConversions(channelId, attempt);
		// The scope alternates, so a row after the record is its withdrawal.
		if (events.length > sequence) return;
		this.appendConversionAttemptEvent(journal, channelId, head, {
			kind: 'conversion-withdrawn',
			attempt,
			reason
		});
	}

	/**
	 * Drop every retained, unreleased, undropped candidate of the channel
	 * (#2151 Step 4b): read through the device-aware journal, refused whole
	 * when any is released, and never repeated once a drop landed. Each drop
	 * names the withdrawing attempt (#2151 Step 4c1, section 12). A settled
	 * conversion is skipped: a record adopted it, so it is neither dropped
	 * nor a refusal of a later attempt's withdrawal (#2151 Step 5c1, 3.3);
	 * so is a reverted one (#2151 Step 6a, section 2).
	 */
	private dropFinalConversions(channelId: string, attempt: string): void {
		const conversions = checkedFinalConversions(
			this.finalJournal().read<unknown>('conversion', channelId).records
		).filter(
			(c): boolean => !c.dropped && !this.conversionSettled(channelId, c)
		);
		if (conversions.some((c) => c.released))
			throw new Error('Released conversion exits cannot be dropped');
		for (const c of conversions)
			this.appendFinalConversionEvent(channelId, {
				kind: 'conversion-dropped',
				digest: c.digest,
				attempt
			});
		this.releaseAfterConversionEnd(
			channelId,
			conversions.map((c): string => c.digest)
		);
	}

	// ---- The ended splices' and openings' wallet inputs (#2311) ----

	/**
	 * Release the wallet inputs of every aborted plain splice attempt of
	 * `ids`, once per attempt. The parser takes no abort after this side's
	 * witness left, so its row is the proof that none did. An outpoint another
	 * holder of the same family has stays bound until that one's own end. A
	 * failure leaves the inputs bound, which is safe, and the next start
	 * completes it.
	 */
	private releaseAbortedSpliceInputs(ids: readonly string[]): void {
		const authority = this.openingAuthority;
		if (!authority) return;
		for (const id of ids)
			try {
				const attempts = this.spliceScopeAttempts(id);
				for (const a of attempts) {
					if (a.aborted === undefined || !a.intent.inputs.length) continue;
					const key = spliceAttemptReleaseKey(
						id,
						a.intent.localFundingKeyIndex
					);
					if (authority.fundingInputsReleased(key)) continue;
					const parent = parentOutpoint(a.intent.parent);
					const held = this.spliceFamilyHolds(id, parent, attempts);
					authority.releaseFundingInputs(
						key,
						spliceIntentOutpoints(a).filter((o): boolean => !held.has(o)),
						spliceFamily(id, parent)
					);
				}
			} catch {
				// This channel's inputs stay bound until a later start.
			}
	}

	/**
	 * The outpoints still held under the family of `parent`: by a splice of it,
	 * or by a conversion of it, which binds to the same family. Another
	 * channel's hold does not count. It needs a family of its own, and this
	 * binding is what stands in its way.
	 */
	private spliceFamilyHolds(
		channelId: string,
		parent: string,
		attempts: readonly IFinalSpliceAttempt[]
	): Set<string> {
		const held = new Set<string>();
		for (const a of attempts)
			if (
				a.aborted === undefined &&
				a.intent.inputs.length &&
				parentOutpoint(a.intent.parent) === parent
			)
				for (const o of spliceIntentOutpoints(a)) held.add(o);
		for (const c of this.finalConversions(channelId))
			if (
				!conversionInputsEnded(c) &&
				c.parent.fundingTxid + ':' + c.parent.outputIndex === parent
			)
				for (const o of c.reserved ?? []) held.add(o);
		return held;
	}

	/** The start pass, for a crash between an abort and its release. */
	private releaseEndedSpliceInputs(): void {
		if (!this.updateWallet || !this.openingAuthority) return;
		const rows = this._stmt(
			"SELECT DISTINCT channel_id AS id FROM final_lifecycle_log WHERE scope = 'splice' ORDER BY channel_id"
		).all() as { id: string }[];
		this.releaseAbortedSpliceInputs(
			rows.map((r): string => r.id).filter((id) => !finalSignerLost(this, id))
		);
	}

	/** Whether a close of `parent`, a funding output of the channel, is on record as final. */
	private spliceParentClosed(channelId: string, parent: string): boolean {
		const [txid, index] = parent.split(':');
		return !!this.openingAuthority?.fundingInputsReleased(
			spliceParentReleaseKey(channelId, txid, Number(index))
		);
	}

	/**
	 * A close of the channel is final: `closeTxid`, which spends `spends`.
	 * No splice of an output it spent can confirm, signed or not, nor can one
	 * built on such a splice or on a conversion of that output. The wallet
	 * inputs of every such splice go back, plain and asset. The
	 * device's release is the record of the end, and the engine's own
	 * reservation reads it, so the two cannot disagree after a crash.
	 */
	private releaseClosedSpliceInputs(
		channelId: string,
		closeTxid: string,
		spends: readonly string[]
	): void {
		const authority = this.openingAuthority;
		if (!authority) return;
		const inputs = new Map<string, Set<string>>();
		// The output each splice or conversion spends, and the one it creates.
		const fundings: { parent: string; child: string }[] = [];
		for (const a of this.spliceScopeAttempts(channelId)) {
			if (a.aborted !== undefined) continue;
			const parent = parentOutpoint(a.intent.parent);
			const held = inputs.get(parent) ?? new Set<string>();
			for (const o of spliceIntentOutpoints(a)) held.add(o);
			inputs.set(parent, held);
			if (a.candidate)
				fundings.push({ parent, child: parentOutpoint(a.candidate.funding) });
		}
		const rows = this.assetSpliceScope<AssetWalletJournalEvent>(channelId);
		for (const [parent, held] of assetWalletInputState(rows).byParent)
			inputs.set(parent, new Set([...(inputs.get(parent) ?? []), ...held]));
		for (const { parent: p, candidate: c } of [
			...rows.flatMap((r) => (r.kind === 'exit-proofs' ? [r.evidence] : [])),
			...this.finalConversions(channelId, true)
		])
			fundings.push({
				parent: p.fundingTxid + ':' + p.outputIndex,
				child: c.fundingTxid + ':' + c.outputIndex
			});
		const dead = new Set(spends);
		for (const { parent, child } of fundings)
			if (child.startsWith(closeTxid + ':')) dead.delete(parent);
		// A Set's loop visits what it adds, so this follows a chain of any length.
		for (const output of dead)
			for (const { parent, child } of fundings)
				if (parent === output) dead.add(child);
		for (const [parent, own] of inputs) {
			if (!dead.has(parent) || this.spliceParentClosed(channelId, parent))
				continue;
			const [txid, index] = parent.split(':');
			authority.releaseFundingInputs(
				spliceParentReleaseKey(channelId, txid, Number(index)),
				[...own],
				spliceFamily(channelId, parent)
			);
		}
	}

	// ---- Fundings that can never confirm ----

	/** By channel, their txids. The chain gives them anew in each run. */
	private readonly lostFundings = new Map<string, Set<string>>();

	private lostFundingsOf(channelId: string): ReadonlySet<string> {
		return this.lostFundings.get(channelId) ?? new Set();
	}

	private fundableOpenings(): IFinalOpeningCandidate[] {
		return this.loadFinalOpenings().filter(
			({ channelId, fundingTxHex }) =>
				!this.lostFundings.get(channelId)?.size ||
				!this.lostFundingsOf(channelId).has(
					Transaction.fromHex(fundingTxHex).getId()
				)
		);
	}

	private fundingInputs(
		channelId: string,
		txid: string
	): IFundingInputs | undefined {
		const record = this.finalOpeningRecord(channelId);
		if (!record || this.openingEnded(record)) return undefined;
		const { candidate, nonces } = record;
		const opening = Transaction.fromHex(candidate.fundingTxHex);
		if (opening.getId() === txid)
			return {
				inputs: inputsOf(
					opening,
					candidate.inputs.map(({ prevTxHex }) => prevTxHex)
				),
				own: [...finalOpeningWalletOutpoints([candidate])],
				signed: nonces.signing?.fundingLocal !== undefined
			};
		// Only of a splice that this side has signed. Until then it may still have
		// to, with all of its coins: the peer cannot take its own signature back.
		const splice = (
			funding: IFinalFundingReference,
			parent: string,
			own: string[],
			known: readonly string[]
		): IFundingInputs | undefined =>
			this.spliceParentClosed(channelId, parent)
				? undefined
				: {
						inputs: inputsOf(
							Transaction.fromHex(funding.fundingTxHex),
							known
						).filter((input) => input.txid + ':' + input.vout !== parent),
						own,
						parent,
						signed: true
				  };
		for (const a of this.spliceScopeAttempts(channelId))
			if (
				a.aborted === undefined &&
				a.candidate &&
				releasedFinalSpliceFunding(a) &&
				candidateTxid(a.candidate) === txid
			)
				return splice(
					a.candidate.funding,
					parentOutpoint(a.intent.parent),
					spliceIntentOutpoints(a),
					a.intent.inputs.map(({ prevTxHex }) => prevTxHex)
				);
		const rows = this.assetSpliceScope<AssetSpliceExitEvent>(channelId);
		const proofs = rows.find(
			(r): r is Extract<AssetSpliceExitEvent, { kind: 'exit-proofs' }> =>
				r.kind === 'exit-proofs' && r.evidence.candidate.fundingTxid === txid
		)?.evidence;
		const phases = rows.filter(
			(r) => r.kind !== 'exit-proofs' && r.finalDigest === proofs?.finalDigest
		);
		const reserved = phases.find((r) => r.kind === 'funding-reserved');
		return proofs &&
			reserved?.kind === 'funding-reserved' &&
			phases.some((r) => r.kind === 'funding-released')
			? splice(
					proofs.candidate.funding,
					proofs.parent.fundingTxid + ':' + proofs.parent.outputIndex,
					reserved.localInputs,
					[]
			  )
			: undefined;
	}

	/**
	 * The word stays in memory. What the device bound for a funding that this
	 * side has signed is released on disk, once a funding, so that the coins can
	 * be signed for another: a word that falls again leaves them to the wallet's
	 * own reservation. A failure leaves both as they were.
	 */
	private noteFundingLost(
		channelId: string,
		txid: string,
		lost: boolean
	): boolean {
		const known = this.lostFundings.get(channelId) ?? new Set<string>();
		const was = known.has(txid);
		if (!lost) return known.delete(txid);
		const funding = this.fundingInputs(channelId, txid);
		if (!funding) return false;
		this.lostFundings.set(channelId, known.add(txid));
		try {
			this.releaseLostFundingInputs(channelId, txid, funding);
		} catch (error) {
			if (!was) known.delete(txid);
			throw error;
		}
		return !was;
	}

	private releaseLostFundingInputs(
		channelId: string,
		txid: string,
		{ own, parent, signed }: IFundingInputs
	): void {
		const authority = this.openingAuthority;
		const key = parent
			? 'splice-spent/' + channelId + '/' + txid
			: 'opening-spent/' + channelId;
		if (
			!authority ||
			!signed ||
			!own.length ||
			authority.fundingInputsReleased(key)
		)
			return;
		const { candidate, nonces, nonceKey } = this.finalOpeningRecord(channelId)!;
		const family = parent
			? spliceFamily(channelId, parent)
			: boundOpeningInputs(candidate, nonces, nonceKey).transcript;
		if (family) authority.releaseFundingInputs(key, own, family);
	}

	/**
	 * End a remembered opening this side has not signed, and give its wallet
	 * inputs back. False when it cannot be abandoned: this side adds no input,
	 * so the peer could still confirm it alone, or its witness exists. The
	 * device writes the end and the release together, and an opening it holds
	 * as ended never binds or signs again, so nothing is left for a restart.
	 */
	abandonFinalOpening(channelId: string): boolean {
		if (this.db.inTransaction)
			throw new Error('Opening end requires a top-level commit');
		const authority = this.openingAuthority;
		const record = this.finalOpeningRecord(channelId);
		if (!authority || !record?.nonces.session) return false;
		if (record.nonces.signing?.fundingLocal !== undefined) return false;
		const { outpoints, transcript } = boundOpeningInputs(
			record.candidate,
			record.nonces,
			record.nonceKey
		);
		return (
			outpoints.length > 0 &&
			authority.abandonOpening(channelId, outpoints, transcript)
		);
	}

	/** Whether `abandonFinalOpening` ended this opening. */
	finalOpeningAbandoned(channelId: string): boolean {
		return !!this.openingAuthority?.fundingInputsReleased(
			openingReleaseKey(channelId)
		);
	}

	// ---- The ended conversions' wallet inputs (#2308) ----

	/**
	 * Give an ended conversion's own wallet inputs back to the device: its
	 * `funding-reserved` outpoints, which are on disk before the device binds
	 * them to the family of its channel and parent. The device records the
	 * release once per conversion and frees only a slot that still holds
	 * that family. An outpoint in `held`, the engine's own records' set,
	 * stays bound. A later conversion of the same channel and parent that
	 * holds it releases it at its own end; a binding any other holder keeps
	 * (a splice's, or an input only a cancel or a bump holds) stays for
	 * good, since this release is recorded once.
	 */
	private releaseConversionInputs(
		channelId: string,
		c: IFinalConversionState,
		held: ReadonlySet<string>
	): void {
		if (!conversionInputsEnded(c) || !c.reserved?.length) return;
		const parent = Buffer.from(c.parent.fundingTxid, 'hex').reverse();
		this.requireOpeningAuthority().releaseFundingInputs(
			'conversion/' + channelId + '/' + c.digest,
			c.reserved.filter((o): boolean => !held.has(o)),
			finalSpliceWalletFamily(
				Buffer.from(channelId, 'hex'),
				parent,
				parent,
				c.parent.outputIndex
			)
		);
	}

	/**
	 * The release once a conversion's end is on disk. A failure leaves its
	 * inputs bound, which is safe, and the next start's pass completes it.
	 */
	private releaseAfterConversionEnd(
		channelId: string,
		digests: readonly string[]
	): void {
		if (!digests.length) return;
		try {
			const held = this.loadFinalSpliceWalletOutpoints();
			for (const c of this.finalConversions(channelId))
				if (digests.includes(c.digest))
					this.releaseConversionInputs(channelId, c, held);
		} catch {
			// The end is on disk; the start pass releases the inputs.
		}
	}

	/**
	 * The start pass: every ended conversion whose release the device has
	 * not recorded, as after a crash between the end and its release, is
	 * released before any attempt can bind. A held set or a channel's scope
	 * that does not read leaves the inputs bound; nothing is thrown.
	 */
	private releaseEndedConversionInputs(): void {
		if (!this.canConvertAssetChannels || !this.openingAuthority) return;
		let held: Set<string>;
		let ids: string[];
		try {
			held = this.loadFinalSpliceWalletOutpoints();
			ids = this.conversionChannels();
		} catch {
			return;
		}
		for (const id of ids)
			try {
				for (const c of this.finalConversions(id))
					this.releaseConversionInputs(id, c, held);
			} catch {
				// This channel's inputs stay bound until a later start.
			}
	}

	/**
	 * The startup sweep (#2151 Step 4a, section 4.5): withdraw every open
	 * record of the wallet with `reason`. A channel whose record cannot be
	 * read or withdrawn is returned with its error, never thrown.
	 */
	private withdrawOpenConversionAttempts(
		reason: string
	): ISweptConversionAttempt[] {
		if (!this.canConvertAssetChannels) return [];
		const counts = this.db
			.prepare(
				"SELECT channel_id AS id, COUNT(*) AS n FROM final_lifecycle_log WHERE scope = 'conversion-attempt' GROUP BY channel_id ORDER BY channel_id"
			)
			.all() as { id: string; n: number }[];
		const swept: ISweptConversionAttempt[] = [];
		for (const { id, n } of counts) {
			if (n % 2 === 0) continue;
			const out: ISweptConversionAttempt = { channelId: id, sequence: n };
			// Since #2151 Step 4c1 (10.1): a released candidate keeps its record
			// open, and a conversion scope that does not read is left to the
			// transport's first use; neither is withdrawn.
			let releases: IFinalConversionState[];
			try {
				releases = this.finalConversions(id).filter(
					(c): boolean => c.released && !c.dropped
				);
			} catch {
				swept.push({ ...out, unreadable: true });
				continue;
			}
			let open: IOpenConversionAttempt | null;
			try {
				open = this.openConversionAttempt(id);
			} catch (e) {
				// A record that does not read has no attempt id to match: with a
				// release it stays open, as before.
				if (releases.length) out.released = true;
				else out.error = e instanceof Error ? e.message : String(e);
				swept.push(out);
				continue;
			}
			if (!open) continue;
			const { sequence, ...record } = open;
			out.sequence = sequence;
			out.record = record;
			// Only the open record's own release keeps it open (#2151 Step 5c1,
			// 3.3): an earlier attempt's settled conversion leaves a later
			// record to be withdrawn and its host told.
			const own = releases.find(
				(c): boolean => c.funding?.attempt === record.attempt
			);
			if (own) {
				out.released = true;
				// An adopted release's record is closed with the adopted
				// reason, never with RESTART, and no host is told (#2151
				// Step 5a, 4.2). A failure leaves it to the lock's next try.
				// A reverted release's is closed with the revert's reason,
				// and reported released all the same, so the transport tells
				// no host either; a failure leaves it to the orphan guard
				// (#2151 Step 6a, v1.1 item 1). A parent-closed release's is
				// closed with its own reason, never RESTART (#2151 Step 6c2,
				// section 2.2).
				try {
					if (own.reverted) this.closeRevertedConversionAttempt(id, sequence);
					else if (own.parentClosed)
						this.closeParentClosedConversionAttempt(id, sequence);
					else if (this.conversionSettled(id, own))
						this.closeAdoptedConversionAttempt(id, sequence);
				} catch {
					// The record stays open; the transport registers it all the same.
				}
			} else
				try {
					this.withdrawConversionAttempt(id, sequence, record.attempt, reason);
				} catch (e) {
					out.error = e instanceof Error ? e.message : String(e);
				}
			swept.push(out);
		}
		return swept;
	}

	/** The scope's row count: one COUNT, in generation 6 only; no other generation runs a query. */
	private conversionAttemptRows(channelId: string): number {
		if (
			!this.supportsAssetConversion ||
			typeof channelId !== 'string' ||
			!/^[0-9a-f]{64}$/.test(channelId)
		)
			return 0;
		return (
			this._stmt(
				"SELECT COUNT(*) AS n FROM final_lifecycle_log WHERE scope = 'conversion-attempt' AND channel_id = ?"
			).get(channelId) as { n: number }
		).n;
	}

	/** Whether the channel's last attempt record is open: its row count is odd (section 2.5). */
	private conversionAttemptOpen(channelId: string): boolean {
		return this.conversionAttemptRows(channelId) % 2 === 1;
	}

	/**
	 * Whether any row of the scope, a record or a withdrawal, names `attempt`
	 * (lowercase hex): the authenticated read the writers use, so a record
	 * that landed only in the device journal counts. In generation 6 only;
	 * no other generation runs a query (#2151, the attempt-id nonce).
	 */
	private conversionAttemptRecorded(
		channelId: string,
		attempt: string
	): boolean {
		if (
			!this.supportsAssetConversion ||
			typeof channelId !== 'string' ||
			!/^[0-9a-f]{64}$/.test(channelId)
		)
			return false;
		const { events } = this.readConversionAttempts(
			this.finalJournal(),
			channelId
		);
		return events.some((e) => e.attempt === attempt);
	}

	/** The open record and its sequence, or null: an authenticated read of the scope. */
	private openConversionAttempt(
		channelId: string
	): IOpenConversionAttempt | null {
		if (
			!this.supportsAssetConversion ||
			typeof channelId !== 'string' ||
			!/^[0-9a-f]{64}$/.test(channelId)
		)
			return null;
		const { events } = this.readConversionAttempts(
			this.finalJournal(),
			channelId
		);
		const last = events[events.length - 1];
		if (last?.kind !== 'conversion-attempt') return null;
		const { kind: _kind, ...record } = last;
		return { ...record, sequence: events.length };
	}

	/** The current ledger's local and remote commitments at its height, on the live funding. */
	private currentLedgerCommitments(
		channelId: string,
		current: IChannelTypeView,
		height: number
	): { local: string; remote: string } | null {
		if (current.type === 'plain') {
			const view = this.finalUpdateView(channelId);
			const s = view?.views[0].s;
			if (!s || s.local.height !== height) return null;
			return { local: s.local.tx, remote: s.remote.tx };
		}
		const committed = assetSpliceUpdateHead(this, channelId).committed;
		if ((committed?.height ?? '0') !== String(height)) return null;
		const branch = this.conversionAssetParent(channelId);
		return branch
			? { local: branch.localCommitment, remote: branch.remoteCommitment }
			: null;
	}

	/** The view context and base state of a channel whose current type is a plain record. */
	private seededPlain(
		record: IFinalOpeningRecord,
		ctx: IFinalUpdateContext,
		journal: IFinalLedgerState | null | undefined
	):
		| {
				record: IFinalChannelTypeRecord;
				ctx: IFinalUpdateContext;
				state: IFinalLedgerState;
		  }
		| undefined {
		const typeRecord = this.currentPlainRecord(record.candidate.channelId);
		if (!typeRecord) return undefined;
		const evidence = record.nonces.session?.assetEvidence;
		const view = withFunding(
			{
				...ctx,
				channelType: typeRecord.channelType,
				...(evidence && {
					openingRoot: Buffer.from(evidence.fundingRoot, 'hex')
				}),
				recordStateNumber: Number(typeRecord.stateNumber)
			},
			typeRecord.funding
		);
		const n = Number(typeRecord.stateNumber);
		const state =
			journal &&
			journal.funding?.fundingTxHex === typeRecord.funding.fundingTxHex &&
			journal.local.height >= n
				? journal
				: seedFinalLedger({
						candidate: record.candidate,
						nonces: record.nonces,
						record: typeRecord,
						peerPoints: this.seedPeerPoints(record, typeRecord)
				  });
		return { record: typeRecord, ctx: view, state };
	}

	/** The peer's points at a plain record's N and N + 1, from the seed and the asset era before it. */
	private seedPeerPoints(
		opening: IFinalOpeningRecord,
		r: IFinalChannelTypeRecord
	): [Buffer, Buffer] {
		const n = BigInt(r.stateNumber);
		const seed = r.seed as IFinalPlainSeed;
		const terms = opening.nonces.session!.terms;
		const id = opening.candidate.channelId;
		// The previous era is asset, since a record always changes the type.
		const history = assetUpdateHistory(this, id);
		const member =
			history.states.get(n)?.members[0] ??
			this.channelTypeState(id)
				?.records.filter(
					(e) => e.type === 'asset' && BigInt(e.stateNumber) === n
				)
				.map((e) => (e.seed as IFinalAssetSeed).members[0])
				.at(-1);
		const first = (b: typeof terms.localBasepoints): string | undefined =>
			n === 0n ? b.firstPerCommitmentPoint : undefined;
		const point = member?.remoteRecovery.point ?? first(terms.remoteBasepoints);
		const next = (raw: string | undefined): string | undefined =>
			raw &&
			decodeRevokeAndAckMessage(Buffer.from(raw, 'hex'), {
				finalTaproot: true
			}).nextPerCommitmentPoint.toString('hex');
		const peerNext =
			next(seed.peerRevoke ?? history.stages.get(n + '/peer-revoke')) ||
			(n === 0n ? opening.nonces.session!.remoteSecondPerCommitmentPoint : '');
		if (!point || !peerNext)
			throw new Error('Missing peer points for the channel type record');
		return [Buffer.from(point, 'hex'), Buffer.from(peerNext, 'hex')];
	}

	/** The current type's ledger at its height, for the writer's rules 8, 10, 11 and 13. */
	private typeLedgerAt(
		opening: IFinalOpeningRecord,
		current: IChannelTypeView
	): {
		pending: boolean;
		dataLoss: boolean;
		height: number;
		localPoint: Buffer;
		peerPoints: [Buffer, Buffer];
		nextLocalId: string;
		nextPeerId: string;
		revocations: { localRevoke?: string; peerRevoke?: string };
		secrets: (
			from: number
		) => { height: number; secret: Buffer; point: Buffer }[];
	} {
		const id = opening.candidate.channelId;
		const terms = opening.nonces.session!.terms;
		const hexPoint = (h: string): Buffer => Buffer.from(h, 'hex');
		if (current.type === 'plain') {
			const view = this.finalUpdateView(id);
			if (!view)
				throw new Error('Channel type record requires a funded ready channel');
			const s = view.views[0].s;
			const pending =
				s.local.height !== s.remote.height ||
				!!s.waiting.length ||
				!!s.inFlight ||
				!!s.locked.htlcs.length;
			return {
				pending,
				dataLoss: !!s.dataLoss,
				height: s.local.height,
				localPoint: hexPoint(s.local.point),
				peerPoints: [
					hexPoint(s.remote.point),
					hexPoint(s.remote.nextPoint)
				] as [Buffer, Buffer],
				nextLocalId: s.nextLocalId,
				nextPeerId: s.nextPeerId,
				revocations: {
					localRevoke: s.local.revoke,
					peerRevoke: s.remote.revoke
				},
				secrets: (from: number) => this.plainPeerSecrets(view, from)
			};
		}
		const head = assetSpliceUpdateHead(this, id);
		const history = assetUpdateHistory(this, id);
		const height = head.nextNumber - 1n;
		const latest = history.latest ? BigInt(history.latest.height) : 0n;
		const pending =
			!!head.inProgress ||
			latest !== height ||
			[...history.stages.keys()].some(
				(k) => BigInt(k.split('/')[0]) > height
			) ||
			!!head.committed?.htlcs.length;
		const member = head.committed?.members[0];
		const peerRevoke = history.stages.get(height + '/peer-revoke');
		const peerNext = peerRevoke
			? decodeRevokeAndAckMessage(hexPoint(peerRevoke), { finalTaproot: true })
					.nextPerCommitmentPoint
			: hexPoint(opening.nonces.session!.remoteSecondPerCommitmentPoint ?? '');
		return {
			pending,
			dataLoss: false,
			height: Number(height),
			localPoint: hexPoint(
				member?.localRecovery.point ??
					terms.localBasepoints.firstPerCommitmentPoint
			),
			peerPoints: [
				hexPoint(
					member?.remoteRecovery.point ??
						terms.remoteBasepoints.firstPerCommitmentPoint
				),
				peerNext
			] as [Buffer, Buffer],
			nextLocalId: String(head.nextLocalId),
			nextPeerId: String(head.nextPeerId),
			revocations: {
				localRevoke: history.stages.get(height + '/local-revoke'),
				peerRevoke: history.stages.get(height + '/peer-revoke')
			},
			secrets: (from: number) =>
				this.assetPeerSecrets(opening, history, from, Number(height))
		};
	}

	/** The peer secrets the plain log holds from height `from`, with the point it recorded for each. */
	private plainPeerSecrets(
		view: NonNullable<ReturnType<SqliteStorage['finalUpdateView']>>,
		from: number
	): { height: number; secret: Buffer; point: Buffer }[] {
		const points = new Map<number, string>();
		const secrets = new Map<number, Buffer>();
		const take = (s: IFinalLedgerState): void => {
			for (const c of [s.initialRemote, s.remote])
				if (c?.point) points.set(c.height, c.point);
			if (s.remote.revoke && s.remote.height > 0)
				secrets.set(
					s.remote.height - 1,
					decodeRevokeAndAckMessage(Buffer.from(s.remote.revoke, 'hex'), {
						finalTaproot: true
					}).perCommitmentSecret
				);
			for (const alt of Object.values(s.alternatives ?? {})) take(alt);
		};
		points.set(
			0,
			view.ctx.nonces.session!.terms.remoteBasepoints.firstPerCommitmentPoint
		);
		for (const s of finalJournalHistory(
			this.db,
			view.ctx.candidate.channelId,
			view.journalKey
		))
			take(s);
		take(view.state);
		const out: { height: number; secret: Buffer; point: Buffer }[] = [];
		// Up to the selected view's remote height (#2151 Step 5c1, v1.1 item
		// 3): after a splice the root state stays at the splice's height, and
		// the rounds since are its alternative's.
		for (let h = from; h < view.views[0].s.remote.height; h++) {
			const secret = secrets.get(h);
			if (!secret) break;
			out.push({
				height: h,
				secret,
				point: Buffer.from(points.get(h) ?? '', 'hex')
			});
		}
		return out;
	}

	/** The peer secrets of the asset era from height `from` to N - 1. */
	private assetPeerSecrets(
		opening: IFinalOpeningRecord,
		history: ReturnType<typeof assetUpdateHistory>,
		from: number,
		n: number
	): { height: number; secret: Buffer; point: Buffer }[] {
		const out: { height: number; secret: Buffer; point: Buffer }[] = [];
		const first =
			opening.nonces.session!.terms.remoteBasepoints.firstPerCommitmentPoint;
		for (let h = from; h < n; h++) {
			const revoke = history.stages.get(h + 1 + '/peer-revoke');
			if (!revoke) break;
			const point =
				history.states.get(BigInt(h))?.members[0]?.remoteRecovery.point ??
				(h === 0 ? first : '');
			out.push({
				height: h,
				secret: decodeRevokeAndAckMessage(Buffer.from(revoke, 'hex'), {
					finalTaproot: true
				}).perCommitmentSecret,
				point: Buffer.from(point, 'hex')
			});
		}
		return out;
	}

	/** A pending plain splice attempt or asset splice candidate. */
	private channelSpliceInProgress(
		id: string,
		current: IChannelTypeView
	): boolean {
		if (current.type === 'plain')
			return this.readFinalSpliceAttempts(id).some(
				(a) => a.aborted === undefined && !a.adopted
			);
		// The current asset era's pending splice, on either opening (#2151
		// Step 5c2b1, section 2): era 0's with no record, else the record's.
		return this.loadAssetSpliceFundingInfo(id).pending.length > 0;
	}

	/** Only the live original of a recoverable asset wallet can authorize new records. */
	get canRecoverAssetSplice(): boolean {
		return this.supportsAssetSpliceRecovery && this.canSignFinalOpening;
	}

	/** The original wallet can authorize new records for its asset funding views. */
	get canSpliceDualFundedAssets(): boolean {
		return this.assetSpliceWallet && this.canSignFinalOpening;
	}

	/** Bind a funding signature, including a replay, to the live signer for this journal. */
	assertAssetSpliceAuthority(authority: FinalOpeningAuthority): void {
		if (
			!this.canSpliceDualFundedAssets ||
			this.db.inTransaction ||
			authority !== this.requireOpeningAuthority()
		)
			throw new Error(
				'Asset splice signing requires this original wallet device outside a transaction'
			);
		authority.assertDaemonEnrollment();
	}

	/** Appends need the current asset type; reads need any asset era, so an earlier era stays readable. */
	private assetSpliceJournal(
		channelId: string,
		append = false
	): FinalDeviceJournal {
		if (
			!this.assetSpliceWallet ||
			!(append ? this.assetChannel(channelId) : this.hasAssetHistory(channelId))
		)
			throw new Error(
				'Asset splice history requires an enrolled asset channel'
			);
		return this.finalJournal();
	}

	readAssetSpliceJournal<T = unknown>(channelId: string) {
		return this.assetSpliceJournal(channelId).read<T>(
			'asset-splice',
			channelId
		);
	}

	/**
	 * `readAssetSpliceJournal` with the records after `after` only, when the
	 * journal's chain at `after.sequence` is `after.hash`; else, or with no
	 * head, every record with `after` 0 (#2338). Verified as that read is, so
	 * it throws whenever that read throws, with the same text.
	 */
	readAssetSpliceJournalAfter<T = unknown>(
		channelId: string,
		after?: IFinalJournalHead
	): IFinalJournalTail<T> {
		return this.assetSpliceJournal(channelId).readAfter<T>(
			'asset-splice',
			channelId,
			after
		);
	}

	appendAssetSpliceEvent<T>(
		channelId: string,
		head: IFinalJournalHead,
		event: T
	) {
		if (!this.canSpliceDualFundedAssets || this.db.inTransaction)
			throw new Error(
				'Asset splice history requires the original wallet device outside a transaction'
			);
		// Reject information that JSON would drop before recording an irreversible device claim.
		const encoded = JSON.stringify(event);
		if (encoded === undefined || event === null || typeof event !== 'object')
			throw new Error('Expected a JSON asset splice event');
		const snapshot = JSON.parse(encoded) as T;
		if (!isDeepStrictEqual(event, snapshot))
			throw new Error('Asset splice event must preserve its exact JSON fields');
		return this.assetSpliceJournal(channelId, true).append(
			'asset-splice',
			channelId,
			head,
			snapshot
		);
	}

	/**
	 * Close some of the rounds that both sides of an asset channel gave up
	 * (asset-update-settled.ts). True when there are more.
	 */
	settleAssetUpdates(channelId: string): boolean {
		if (!this.canSpliceDualFundedAssets || !this.assetChannel(channelId))
			return false;
		const journal = this.finalJournal();
		const switches = [
			'channel-type',
			'conversion',
			'conversion-attempt'
		] as const;
		return settleAssetUpdates(
			this,
			journal,
			channelId,
			(): unknown[] =>
				this.supportsAssetConversion
					? switches.flatMap((scope) => journal.read(scope, channelId).records)
					: [],
			this.walletLog
		);
	}

	/**
	 * What a start does of it: every channel's settled rounds. Nothing is lost
	 * when it fails: it is logged, and the next start goes on.
	 */
	private closeSettledRounds(): void {
		const run = (what: string, f: () => void): void => {
			try {
				f();
			} catch (error) {
				this.walletLog?.(`${what} could not be made smaller: ${String(error)}`);
			}
		};
		for (const { channelId } of this.loadFinalOpenings())
			if (!finalSignerLost(this, channelId))
				run(`The asset journal of channel ${channelId}`, (): void => {
					while (this.settleAssetUpdates(channelId));
				});
		run("The wallet's database", () => this.giveRoomBack());
	}

	/** Give the room of what was cut back to the disk, once it is enough (`spareRoom`). */
	private giveRoomBack(): void {
		const read = (name: string): number =>
			this.db.pragma(name, { simple: true }) as number;
		const free = read('freelist_count');
		if (
			free < read('page_count') * spareRoom.part ||
			free * read('page_size') < spareRoom.bytes
		)
			return;
		this.db.exec('VACUUM');
		// It went through the write-ahead log, which keeps its size until it is emptied.
		this.db.pragma('wal_checkpoint(TRUNCATE)');
	}

	private assetStageAuthority(): FinalOpeningAuthority {
		if (!this.canOpenDualFundedAssets || this.db.inTransaction)
			throw new Error(
				'Asset opening stages require their enrolled original device outside a transaction'
			);
		return this.requireOpeningAuthority();
	}

	saveAssetOpenStage(id: string, field: string, bytes: Buffer): void {
		this.assetStageAuthority().saveAssetOpenStage(id, field, bytes);
	}
	loadAssetOpenStage(id: string, field: string): Buffer | null {
		return this.assetStageAuthority().loadAssetOpenStage(id, field);
	}
	listAssetOpenStages(): string[] {
		return this.assetStageAuthority().listAssetOpenStages();
	}
	reserveAssetOpenSignature(
		id: string,
		field: string,
		digest: string | Buffer
	): void {
		this.assetStageAuthority().reserveAssetOpenSignature(id, field, digest);
	}

	/** A copied wallet cannot prove that a backup commitment remains unrevoked. */
	get canUpdateFinalCommitments(): boolean {
		return this.updateWallet && this.canSignFinalOpening;
	}

	private requireCurrentFinalDevice(): void {
		if (
			(this.updateWallet || this.assetSpliceWallet) &&
			!this.canSignFinalOpening
		)
			throw new Error('Current commitment requires the original wallet device');
	}

	loadFinalOpeningSession(channelId: string): IFinalOpeningSession | null {
		return this.finalOpeningRecord(channelId)?.nonces.session ?? null;
	}

	rememberFinalOpeningSession(
		candidate: IFinalOpeningCandidate,
		peer: string,
		terms: IFinalOpeningTerms,
		channelKeyIndex: number,
		remoteSecondPerCommitmentPoint?: string,
		updateLimits?: IFinalUpdateLimits
	): void {
		this.rememberOpeningSession(
			candidate,
			peer,
			terms,
			channelKeyIndex,
			remoteSecondPerCommitmentPoint,
			updateLimits
		);
	}

	rememberAssetOpeningSession(
		candidate: IFinalOpeningCandidate,
		peer: string,
		terms: IFinalOpeningTerms,
		channelKeyIndex: number,
		remoteSecondPerCommitmentPoint: string,
		evidence: IAssetOpeningEvidence,
		updateLimits?: IFinalUpdateLimits
	): void {
		if (!this.canOpenDualFundedAssets)
			throw new Error('Asset opening requires its enrolled original device');
		this.rememberOpeningSession(
			candidate,
			peer,
			terms,
			channelKeyIndex,
			remoteSecondPerCommitmentPoint,
			this.canSpliceDualFundedAssets ? updateLimits : undefined,
			canonicalAssetOpeningEvidence(evidence)
		);
	}

	loadAssetOpeningEvidence(channelId: string): IAssetOpeningEvidence | null {
		return this.loadFinalOpeningSession(channelId)?.assetEvidence ?? null;
	}

	private rememberOpeningSession(
		candidate: IFinalOpeningCandidate,
		peer: string,
		terms: IFinalOpeningTerms,
		channelKeyIndex: number,
		remoteSecondPerCommitmentPoint?: string,
		updateLimits?: IFinalUpdateLimits,
		assetEvidence?: IAssetOpeningEvidence
	): void {
		if (
			!/^(02|03)[0-9a-f]{64}$/.test(peer) ||
			!isValidPublicKey(Buffer.from(peer, 'hex')) ||
			peer === JSON.parse(this.walletIdentity ?? '[]')[1]
		)
			throw new Error('Invalid final opening peer identity');
		storedOpeningCommitment(candidate, terms, 'local', assetEvidence);
		storedOpeningCommitment(candidate, terms, 'remote', assetEvidence);
		validateSecondPoint(remoteSecondPerCommitmentPoint, terms);
		if (updateLimits !== undefined) validateUpdateLimits(updateLimits);
		const session = {
			...(assetEvidence && { assetEvidence }),
			...(updateLimits && { updateLimits }),
			peer,
			terms: JSON.parse(canonicalTerms(terms)) as IFinalOpeningTerms,
			channelKeyIndex,
			...(remoteSecondPerCommitmentPoint !== undefined && {
				remoteSecondPerCommitmentPoint
			})
		};
		this.reserveFinalCandidate(candidate, session);
	}

	rememberFinalOpening(candidate: IFinalOpeningCandidate): void {
		this.reserveFinalCandidate(candidate);
	}

	private reserveFinalCandidate(
		candidate: IFinalOpeningCandidate,
		session?: IFinalOpeningSession
	): void {
		if (this.db.inTransaction)
			throw new Error('Final opening reservation requires a top-level commit');
		// Storing or replacing the opening's session drops its current type.
		this.channelTypes.delete(candidate.channelId);
		const evidence = session?.assetEvidence;
		const { encoded, fundingOutpoint } = evidence
			? this.validateBoundAssetOpening(
					candidate,
					Buffer.from(evidence.fundingRoot, 'hex')
			  )
			: validateFinalOpening(candidate);
		const { channelId } = candidate;
		const key = this.finalOpeningKey(channelId, fundingOutpoint);
		this.db
			.transaction(() => {
				const existing = this.loadFinalOpening(channelId);
				if (existing) {
					if (JSON.stringify(existing) !== encoded)
						throw new Error(
							'A different final opening candidate is already reserved'
						);
					if (
						session &&
						JSON.stringify(this.loadFinalOpeningSession(channelId)) !==
							JSON.stringify(session)
					)
						throw new Error(
							'Opening session differs from its original reservation'
						);
					return;
				}
				const authority = this.requireOpeningAuthority();
				if (session) {
					authority.requireAllocatedChannelKey(session.channelKeyIndex);
					if (
						this.loadAllChannelKeyIndices().some((row) =>
							row.channelId === channelId
								? row.channelIndex !== session.channelKeyIndex
								: row.channelIndex === session.channelKeyIndex
						)
					)
						throw new Error('Opening key locator is already assigned');
					authority.claim(
						'opening/session/' + channelId,
						sha256(Buffer.from(JSON.stringify(session))).toString('hex')
					);
					authority.claim(
						'commitment/key/' + session.channelKeyIndex,
						channelId
					);
					this.saveChannelKeyIndex(channelId, session.channelKeyIndex);
				}
				const inserted = this._stmt(
					'INSERT INTO final_opening_candidates (channel_id, funding_outpoint, record_json, nonces_json) VALUES (?, ?, ?, ?)'
				).run(
					channelId,
					fundingOutpoint,
					encryptValue(key, encoded),
					encryptValue(
						this.openingNonceKey(key, encoded),
						JSON.stringify(session ? { session } : {})
					)
				);
				if (
					inserted.changes !== 1 ||
					JSON.stringify(this.loadFinalOpening(channelId)) !== encoded
				)
					throw new Error('Final opening candidate was not written');
				// Channel outpoints are in encrypted state, including pending v2
				// attempts and splices. Check every row before committing this slot.
				this.loadAllChannels();
				authority.bindCandidate(
					channelId,
					fundingOutpoint,
					sha256(Buffer.from(encoded)).toString('hex')
				);
			})
			.immediate();
	}

	/** Read and authenticate the complete unsigned candidate against its indexed outpoint. */
	loadFinalOpening(channelId: string): IFinalOpeningCandidate | null {
		return this.finalOpeningRecord(channelId)?.candidate ?? null;
	}

	/**
	 * Discover the remembered openings after a restart, before any live channel
	 * exists. An abandoned one is left out, so nothing tracks it and the wallet
	 * no longer holds its inputs.
	 */
	loadFinalOpenings(): IFinalOpeningCandidate[] {
		const candidates: IFinalOpeningCandidate[] = [];
		this.readFinalOpenings((candidate, record) => {
			if (!this.openingEnded(record)) candidates.push(candidate);
		});
		return candidates;
	}

	/** A signed opening is never abandoned, so only an unsigned one asks the device. */
	private openingEnded(record: IFinalOpeningRecord): boolean {
		return (
			record.nonces.signing?.fundingLocal === undefined &&
			this.finalOpeningAbandoned(record.candidate.channelId)
		);
	}

	private finalOpeningRecord(channelId: string): IFinalOpeningRecord | null {
		if (!this.walletIdentity)
			throw new Error('Final opening candidates require a bound final wallet');
		if (typeof channelId !== 'string' || !/^[0-9a-f]{64}$/.test(channelId))
			throw new Error('Invalid final opening channel id');
		const row = this._stmt(
			'SELECT channel_id, funding_outpoint, record_json, nonces_json FROM final_opening_candidates WHERE channel_id = ?'
		).get(channelId) as IFinalOpeningRow | undefined;
		return row ? this.readFinalOpening(row) : null;
	}

	/** An editable turn advertises only verification nonces. The device can reproduce
	 * the promise if this exact transaction closes the interactive exchange.
	 */
	previewFinalOpeningTxComplete(
		candidate: IFinalOpeningCandidate,
		fundingKey: Buffer,
		keyIndex: number
	): Buffer {
		return this.previewOpeningNonce(
			candidate,
			validateFinalOpening(candidate),
			fundingKey,
			keyIndex
		);
	}

	private validateBoundAssetOpening(
		candidate: IFinalOpeningCandidate,
		fundingRoot: Buffer
	) {
		const enrolled = this.supportsAssetSpliceRecovery
			? ASSET_SPLICE_RECOVERY_TYPE_HEX
			: ASSET_OPENING_TYPE_HEX;
		if (candidate.channelType !== enrolled)
			throw new Error('Asset channel type conflicts with wallet enrollment');
		return validateAssetOpening(candidate, fundingRoot);
	}

	previewAssetOpeningTxComplete(
		candidate: IFinalOpeningCandidate,
		fundingRoot: Buffer,
		fundingKey: Buffer,
		keyIndex: number
	): Buffer {
		if (!this.canOpenDualFundedAssets)
			throw new Error('Asset opening requires its enrolled original device');
		return this.previewOpeningNonce(
			candidate,
			this.validateBoundAssetOpening(candidate, fundingRoot),
			fundingKey,
			keyIndex
		);
	}

	private previewOpeningNonce(
		candidate: IFinalOpeningCandidate,
		checked: ReturnType<typeof validateFinalOpening>,
		fundingKey: Buffer,
		keyIndex: number
	): Buffer {
		const authority = this.requireOpeningAuthority();
		authority.requireAllocatedChannelKey(keyIndex);
		const { encoded, fundingOutpoint } = checked;
		const key = this.finalOpeningKey(candidate.channelId, fundingOutpoint);
		const context = authority.nonceContext(this.openingNonceKey(key, encoded));
		return localOpeningTxComplete(
			{},
			candidate.channelId,
			candidate.localFundingPubkey,
			fundingKey,
			context,
			hkdfKey(context, 'beignet-editable-opening-turn-v1')
		);
	}

	/** Return the exact tx_complete payload after its nonce reservation commits. */
	finalOpeningTxComplete(channelId: string, fundingPrivateKey: Buffer): Buffer {
		return this.updateOpeningNonces(
			channelId,
			(nonces, candidate, nonceKey) => {
				if (
					getPublicKey(fundingPrivateKey).toString('hex') !==
					candidate.localFundingPubkey
				)
					throw new Error('Opening funding key does not match');
				if (!this.openingAuthority && nonces.local)
					return Buffer.from(nonces.local.payload, 'hex');
				const authority = this.requireOpeningAuthority();
				const slot = 'tx_complete/local/' + channelId;
				const transcript = nonceKey.toString('hex');
				const context = authority.nonceContext(nonceKey);
				const cached = authority.claim(slot, transcript);
				if (cached) {
					const local = decodeOpeningNonces(
						channelId,
						cached.toString('utf8')
					).local;
					if (
						!local ||
						(nonces.local &&
							JSON.stringify(nonces.local) !== JSON.stringify(local))
					)
						throw new Error(
							'Original opening nonce reservation disagrees with wallet'
						);
					nonces.local = local;
				}
				const payload = localOpeningTxComplete(
					nonces,
					channelId,
					candidate.localFundingPubkey,
					fundingPrivateKey,
					context,
					hkdfKey(context, 'beignet-editable-opening-turn-v1')
				);
				authority.finish(
					slot,
					transcript,
					Buffer.from(JSON.stringify({ local: nonces.local }))
				);
				return payload;
			}
		);
	}

	/** The first channel key index that this database knows to be free. */
	private freeChannelKeyIndex(): number {
		const prior = this.loadMetadata('channel_key_index_allocated');
		if (
			prior !== null &&
			(!/^(0|[1-9][0-9]{0,9})$/.test(prior) || Number(prior) > 0x7fffffff)
		)
			throw new Error('Invalid wallet channel key allocation');
		const floor = this.loadMetadata('channel_key_index_floor');
		if (
			floor !== null &&
			(!/^(0|[1-9][0-9]{0,9})$/.test(floor) || Number(floor) > 0x7fffffff)
		)
			throw new Error('Invalid wallet channel key index floor');
		return Math.max(
			this.loadNextChannelIndex(),
			Number(prior) + 1,
			Number(floor)
		);
	}

	/** Reserve the actual BIP32 index in both original-device and wallet storage before key derivation. */
	allocateFinalChannelKeyIndex(minimum: number): number {
		if (
			this.db.inTransaction ||
			!Number.isSafeInteger(minimum) ||
			minimum < 1 ||
			minimum > 0x7fffffff
		)
			throw new Error(
				'Opening keys require a valid minimum and a top-level commit'
			);
		const authority = this.requireOpeningAuthority();
		return this.db
			.transaction(() => {
				const index = authority.allocateChannelKey(
					Math.max(minimum, this.freeChannelKeyIndex())
				);
				this.saveMetadata('channel_key_index_allocated', String(index));
				if (this.loadMetadata('channel_key_index_allocated') !== String(index))
					throw new Error('Opening channel key allocation was not written');
				return index;
			})
			.immediate();
	}

	assertFinalDaemonIdentity(nodeId: string): void {
		const { name } = finalNetworkOf(this);
		if (
			!admitsFinalNetwork(this.finalGeneration ?? 0, name) ||
			this.walletIdentity !==
				JSON.stringify([this.finalGeneration, nodeId, name])
		)
			throw new Error('Expected the enrolled final wallet identity');
		const authority = this.requireOpeningAuthority();
		authority.assertDaemonEnrollment();
		authority.assertEnforceableExits((id) => this.openingExitBytes(id));
	}

	private requireOpeningAuthority(): FinalOpeningAuthority {
		if (!this.openingAuthority)
			throw new Error(
				'New opening signatures require the original wallet device'
			);
		return this.openingAuthority;
	}

	loadFinalLocalTxComplete(channelId: string): Buffer | null {
		const local = this.finalOpeningRecord(channelId)?.nonces.local;
		return local ? Buffer.from(local.payload, 'hex') : null;
	}

	rememberFinalPeerTxComplete(channelId: string, payload: Buffer): void {
		this.updateOpeningNonces(channelId, (nonces, candidate, nonceKey) => {
			const before = nonces.peer;
			recordPeerTxComplete(nonces, channelId, payload);
			if (!this.openingAuthority && before === nonces.peer) return;
			const authority = this.requireOpeningAuthority();
			const slot = 'tx_complete/peer/' + candidate.channelId;
			const transcript = sha256(Buffer.concat([nonceKey, payload])).toString(
				'hex'
			);
			authority.claim(slot, transcript);
			authority.finish(slot, transcript, payload);
		});
	}

	loadFinalPeerTxComplete(channelId: string): Buffer | null {
		const peer = this.finalOpeningRecord(channelId)?.nonces.peer;
		return peer === undefined ? null : Buffer.from(peer, 'hex');
	}

	signFinalPeerCommitment(
		channelId: string,
		terms: IFinalOpeningTerms,
		keys: BIP32Interface,
		channelKeyIndex: number
	): Buffer {
		return this.openingCommitment(channelId, terms, keys, channelKeyIndex);
	}

	acceptFinalPeerCommitment(
		channelId: string,
		terms: IFinalOpeningTerms,
		keys: BIP32Interface,
		channelKeyIndex: number,
		payload: Buffer
	): Buffer {
		if (!Buffer.isBuffer(payload))
			throw new Error('Missing peer opening commitment');
		return this.openingCommitment(
			channelId,
			terms,
			keys,
			channelKeyIndex,
			payload
		);
	}

	private openingCommitment(
		channelId: string,
		terms: IFinalOpeningTerms,
		keys: BIP32Interface,
		index: number,
		payload?: Buffer
	): Buffer {
		this.requireCurrentFinalDevice();
		return this.updateOpeningNonces(
			channelId,
			(nonces, candidate, nonceKey) => {
				if (payload && this.openingSuperseded({ candidate, nonces, nonceKey }))
					throw new Error('Opening exit was superseded by a later commitment');
				const current = this.loadChannelKeyIndex(channelId);
				if (
					(current !== null && current !== index) ||
					this.loadAllChannelKeyIndices().some(
						(row) => row.channelId !== channelId && row.channelIndex === index
					)
				)
					throw new Error(
						'Opening channel key index belongs to another derivation'
					);
				const result = signOpening(
					candidate,
					nonces,
					nonceKey,
					terms,
					keys,
					index,
					this.walletIdentity!,
					this.openingAuthority,
					payload
				);
				if (current === null) {
					this.saveChannelKeyIndex(channelId, index);
					if (this.loadChannelKeyIndex(channelId) !== index)
						throw new Error('Opening channel key index was not written');
				}
				return result;
			}
		);
	}

	loadFinalPeerCommitment(channelId: string): Buffer | null {
		const hex = this.finalOpeningRecord(channelId)?.nonces.signing?.outgoing;
		return hex === undefined ? null : Buffer.from(hex, 'hex');
	}

	/** The share received for our original holder transaction. */
	loadReceivedOpeningCommitment(channelId: string): Buffer | null {
		const hex = this.finalOpeningRecord(channelId)?.nonces.signing?.peer;
		return hex === undefined ? null : Buffer.from(hex, 'hex');
	}

	/** Recognize an exact inbound splice wire if adoption or reestablishment crossed its retransmission. */
	receivedAssetSpliceWire(
		channelId: string,
		type: MessageType,
		payload: Buffer
	): boolean {
		const hex = payload.toString('hex');
		return this.readAssetSpliceJournal<{
			kind: string;
			local?: boolean;
			type?: MessageType;
			payload?: string;
		}>(channelId).records.some(
			(r) =>
				(r.kind === 'asset-splice-signature' ||
					r.kind === 'construction-frame') &&
				r.local === false &&
				r.type === type &&
				r.payload === hex
		);
	}

	loadFinalOpeningExit(channelId: string): Buffer | null {
		this.requireCurrentFinalDevice();
		const r = this.finalOpeningRecord(channelId);
		if (r && this.hasChannelTypeRecord(channelId)) {
			const exits = this.availableFundingExits(r);
			return exits.length === 1 ? exits[0].exit : null;
		}
		// Two exits from a conversion's release on, as with a record's two
		// (#2151 Step 4c2, 1.5).
		if (r && this.releasedConversionExits(channelId).length) return null;
		if (r && this.openingSuperseded(r))
			throw new Error('Opening exit was superseded by a later commitment');
		return this.openingExitBytes(channelId);
	}

	private retainedAssetFundingExits(record: IFinalOpeningRecord): string[] {
		const id = record.candidate.channelId;
		if (this.hasChannelTypeRecord(id)) {
			// No asset parent exit once the current type is plain.
			if (!this.assetChannel(id)) return [];
			// The era's latest secured state, a round's or, before any round,
			// the record's seed at its N, whose history always holds. Its
			// funding members include the in-era splices that bind it, pending
			// or adopted, at the seed as after a round (#2151 Step 5c2b2,
			// section 5): the exit choice takes the child once the record's
			// funding is forgotten.
			const latest = assetUpdateHistory(this, id).latest!;
			return assetUpdateFundingMembers(this, id, latest).map(
				(b): string => b.localCommitment
			);
		}
		if (!this.assetSpliceWallet || !record.nonces.session?.assetEvidence)
			return [];
		const latest = assetUpdateHistory(this, record.candidate.channelId).latest;
		if (latest)
			return assetUpdateFundingMembers(
				this,
				record.candidate.channelId,
				latest
			).map((b) => b.localCommitment);
		const { channelId, fundingTxHex, fundingOutputIndex } = record.candidate;
		const { records } = this.finalJournal().read<AssetSpliceExitEvent>(
			'asset-splice',
			channelId
		);
		return assetSpliceFundingExits(
			records,
			channelId,
			Transaction.fromHex(fundingTxHex).getId(),
			fundingOutputIndex,
			record.nonces.session.assetEvidence.fundingRoot,
			record.nonces.signing?.exit
		);
	}

	private openingSuperseded(record: IFinalOpeningRecord): boolean {
		return (
			this.hasChannelTypeRecord(record.candidate.channelId) ||
			this.retainedAssetFundingExits(record).length > 0 ||
			!!this.latestFinalUpdate(record)?.local.height ||
			(this.canUpdateFinalCommitments &&
				this.readFinalSpliceAttempts(record.candidate.channelId).some(
					(a) => !!a.adopted
				))
		);
	}

	private openingExitBytes(channelId: string): Buffer | null {
		const hex = this.finalOpeningRecord(channelId)?.nonces.signing?.exit;
		return hex === undefined ? null : Buffer.from(hex, 'hex');
	}

	private latestFinalUpdate(
		record: IFinalOpeningRecord,
		/** Also of a channel whose data is known to be older than its peer's. */
		marked = false
	): IFinalLedgerState | null {
		if (
			!this.canUpdateFinalCommitments ||
			this.assetChannel(record.candidate.channelId)
		)
			return null;
		let state =
			currentFinalJournal(
				this.db,
				finalSignerLost(this, record.candidate.channelId)
					? null
					: this.requireOpeningAuthority(),
				record.candidate.channelId,
				record.nonceKey
			)?.state ?? null;
		const seeded = this.seededPlain(
			record,
			this.finalUpdateContext(record),
			state
		);
		if (seeded) state = seeded.state;
		if (
			!marked &&
			(state?.dataLoss || finalDataLoss(this, record.candidate.channelId))
		)
			throw new FinalUpdateDataLossError();
		return state;
	}

	/**
	 * The exits of the channel's released, undropped, unadopted conversion
	 * candidates, hex, from the tolerant read behind the row count: none
	 * when the conversion scope does not read (#2151 Step 4c2). Since #2151
	 * Step 6a (v1.1 item 11, v1.2 item 1) also a reverted candidate's, in
	 * one state only: its residual is on disk, so the parent's output is
	 * spent, and our parent local height is still its N, so our commitment
	 * there is unrevoked. Every caller then treats it as a released
	 * candidate's: offered, chosen only by name, its bytes stored once
	 * chosen. The offer is never filtered for an asset round's revocation
	 * check (v1.3 item 1): while it is offered, `revocation()` refuses
	 * before N's secret leaves. Since #2151 Step 6c2 (section 3.3, Q8) our
	 * parent commitment at N too, in the stuck state only: a stuck row is
	 * on disk and no round in the new type passed N, so that commitment is
	 * still unrevoked. A revocation read that throws withholds both.
	 */
	private releasedConversionExits(channelId: string): string[] {
		const exits = this.pendingFinalConversions(channelId, true)
			.filter((c) => c.released)
			.map((c) => c.candidate.localCommitment);
		for (const c of this.finalConversions(channelId, true)) {
			if (
				c.revertedConfirmed &&
				!this.candidateOwnRevoked(channelId, BigInt(c.stateNumber), true)
			)
				exits.push(c.candidate.localCommitment);
			if (
				c.stuck &&
				!this.candidateOwnRevoked(channelId, BigInt(c.stateNumber), true)
			)
				exits.push(c.parent.localCommitment);
		}
		return exits;
	}

	private availableFundingExits(
		record: IFinalOpeningRecord,
		conversionExits?: readonly string[]
	) {
		const opening = record.nonces.signing?.exit;
		if (!opening) return [];
		this.requireCurrentData(record.candidate.channelId);
		const retained = this.retainedAssetFundingExits(record);
		let exits = retained.length ? retained : [opening];
		// An asset session stores updateLimits too, so only a plain one takes the ledger.
		const typeRecord = this.currentPlainRecord(record.candidate.channelId);
		if (
			this.canUpdateFinalCommitments &&
			record.nonces.session?.updateLimits &&
			!this.assetChannel(record.candidate.channelId)
		) {
			const existing = this.latestFinalUpdate(record);
			if (
				existing ||
				typeRecord ||
				(record.nonces.localReady && record.nonces.peerReady)
			) {
				const base = this.finalUpdateContext(record);
				const seeded = this.seededPlain(record, base, existing);
				const ctx = seeded?.ctx ?? base;
				const state = existing ?? this.initialUpdateState(ctx);
				const attempts = this.readFinalSpliceAttempts(
					record.candidate.channelId
				);
				// The latest record's funding counts as released.
				const released = new Set([
					...attempts.map((a) => releasedFinalSpliceFunding(a)?.fundingTxHex),
					typeRecord?.funding.fundingTxHex
				]);
				const views = finalFundingLedgers(ctx, state, attempts);
				const all = [
					...views.map((v) => v.s),
					state,
					...Object.values(state.alternatives ?? {})
				];
				const latest = Math.max(...all.map((s) => s.local.height));
				exits = [
					...new Set(
						all
							.filter(
								(s) =>
									s.local.height === latest &&
									(!s.funding || released.has(s.funding.fundingTxHex))
							)
							.map((s) => s.local.tx)
					)
				];
			}
		}
		// After its release, a pending conversion's candidate exit too, by its
		// own type; the conversion scope is read only behind its row count.
		for (const hex of conversionExits ??
			this.releasedConversionExits(record.candidate.channelId))
			exits = [...exits, hex];
		return exits.map((hex) => {
			const exit = Buffer.from(hex, 'hex');
			return { exit, fundingTxid: Transaction.fromBuffer(exit).ins[0].hash };
		});
	}

	loadFinalFundingExits(id: string) {
		this.requireCurrentFinalDevice();
		const record = this.finalOpeningRecord(id);
		return record ? this.availableFundingExits(record) : [];
	}

	private selectedFinalExit(
		record: IFinalOpeningRecord,
		requested?: string | null,
		fundingTxid?: Buffer,
		fundingOutputIndex?: number
	): string {
		const released = this.releasedConversionExits(record.candidate.channelId);
		const exits = this.availableFundingExits(record, released);
		if (fundingOutputIndex !== undefined && !fundingTxid)
			throw new Error('A funding output index requires its transaction ID');
		// From a conversion's release on, an exit names its branch (#2151 Step 4c2, 1.1).
		if (released.length && !fundingTxid && !requested)
			throw new Error(FINAL_CONVERSION_TEXTS.exitChoice);
		const matches = exits.filter((e) =>
			fundingTxid
				? e.fundingTxid.equals(fundingTxid) &&
				  (fundingOutputIndex === undefined ||
						Transaction.fromBuffer(e.exit).ins[0].index === fundingOutputIndex)
				: !requested || sha256(e.exit).toString('hex') === requested
		);
		// The asset rule keys on the current type (#2151 Step 5c2a, v1.1 item
		// 8): a plain record on an asset opening takes the plain rule, the
		// selected view's exit first.
		if (this.assetChannel(record.candidate.channelId) && matches.length > 1)
			throw new Error(
				'Select the matching asset funding outpoint for this exit'
			);
		const match = matches[0];
		// A chosen candidate exit stays readable when the conversion scope
		// stops reading: the device's choice digest authenticates the bytes
		// committed before it, and no commitment update follows an exit
		// request (#2151 Step 4c2, 1.2).
		const stored = record.nonces.signing?.conversionExit;
		if (
			!match &&
			!fundingTxid &&
			requested &&
			stored &&
			sha256(Buffer.from(stored, 'hex')).toString('hex') === requested
		)
			return stored;
		if (!match)
			throw new Error(
				'Requested exit does not match a current funding commitment'
			);
		return match.exit.toString('hex');
	}

	private readonly keptCommitments = keptCommitments();

	private finalUpdateContext(record: IFinalOpeningRecord): IFinalUpdateContext {
		return {
			...record,
			identity: this.walletIdentity!,
			authority: this.requireOpeningAuthority(),
			mainnetRules: underMainnetRules(this),
			derive: this.keptCommitments
		};
	}

	private initialUpdateState(ctx: IFinalUpdateContext): IFinalLedgerState {
		const id = ctx.candidate.channelId;
		for (const side of ['local', 'peer'] as const)
			ctx.authority.requireReconnectPromise(
				'channel-reestablish/' + side + '/' + id,
				ctx.nonces[side === 'local' ? 'localReconnect' : 'peerReconnect']
			);
		return initialFinalLedger(ctx.candidate, ctx.nonces, ctx.derive);
	}

	private updateFinalLedger<T>(
		id: string,
		change: (views: IFundingLedger[]) => T,
		/**
		 * `announce` is this side's channel_reestablish, `delivery` what the
		 * wallet is told of a payment that has ended: a marked channel does
		 * both, and signs nothing.
		 */
		access:
			| 'commitment'
			| 'reestablish'
			| 'announce'
			| 'delivery' = 'commitment'
	): T {
		if (!this.canUpdateFinalCommitments || this.db.inTransaction)
			throw new Error(
				'Final updates require an original update wallet and a top-level commit'
			);
		const reconnect = access === 'reestablish' || access === 'announce';
		return this.db
			.transaction(() => {
				const record = this.finalOpeningRecord(id);
				if (!record?.nonces.session?.updateLimits)
					throw new Error('Missing negotiated final HTLC limits');
				if (this.assetChannel(id))
					throw new Error('Final updates require a plain final channel');
				if (access !== 'delivery' && this.finalExitRequested(id, record.nonces))
					throw new Error('Final channel close already requested');
				const base = this.finalUpdateContext(record);
				const previous = currentFinalJournal(
					this.db,
					base.authority,
					id,
					base.nonceKey
				);
				// A current plain record seeds its ledger at N; the log stays one chain.
				const seeded = this.seededPlain(record, base, previous?.state);
				const ctx = seeded?.ctx ?? base;
				const state =
					seeded?.state ?? previous?.state ?? this.initialUpdateState(ctx);
				const before = JSON.stringify(state);
				const attempts = this.readFinalSpliceAttempts(id);
				if (access === 'commitment' && attempts.some(spliceBlocksFinalUpdates))
					throw new Error(
						'Final channel is quiescent during splice negotiation'
					);
				const views = finalFundingLedgers(ctx, state, attempts, reconnect);
				if (
					access === 'commitment' &&
					views.some((v) => v.s.awaitingFundingNonce)
				)
					throw new Error(
						'Waiting for the peer verification nonce for its funded splice'
					);
				if (
					access !== 'announce' &&
					access !== 'delivery' &&
					(views.some((v) => v.s.dataLoss) ||
						state.dataLoss ||
						finalDataLoss(this, id))
				)
					throw new FinalUpdateDataLossError();
				if (
					this.finalSimpleCloseLocked(id) &&
					(access === 'commitment' ||
						(reconnect &&
							views.some((v) => v.s.waiting.length || v.s.inFlight)))
				)
					throw new Error('Final simple close already locked');
				const result = change(views);
				if (views.some((v) => v.s.dataLoss)) state.dataLoss = true;
				if (JSON.stringify(state) !== before)
					appendFinalJournal(
						this.db,
						base.authority,
						id,
						base.nonceKey,
						previous,
						state,
						access === 'delivery'
					);
				return result;
			})
			.immediate();
	}

	private finalUpdateView(id: string, marked = false) {
		if (!this.canUpdateFinalCommitments) return null;
		const record = this.finalOpeningRecord(id);
		const typeRecord = this.currentPlainRecord(id);
		if (
			!record?.nonces.session?.updateLimits ||
			(!typeRecord &&
				(!record.nonces.peerReady ||
					!record.nonces.localReady ||
					record.nonces.session.assetEvidence)) ||
			this.assetChannel(id)
		)
			return null;
		const base = this.finalUpdateContext(record);
		const latest = this.latestFinalUpdate(record, marked);
		// A current plain record runs on its funding, under the opening's journal key.
		const ctx = typeRecord ? this.seededPlain(record, base, latest)!.ctx : base;
		const state = latest ?? this.initialUpdateState(ctx);
		const attempts = this.readFinalSpliceAttempts(id);
		return {
			ctx,
			journalKey: record.nonceKey,
			typeRecord,
			state,
			attempts,
			views: finalFundingLedgers(ctx, state, attempts)
		};
	}

	/** Also of a channel whose data is known to be older than its peer's: it is still open then, for all that this side knows. */
	loadFinalOfferedHtlc(id: string, htlcId: bigint) {
		const view = this.finalUpdateView(id, true);
		if (!view) return null;
		for (const { s } of view.views) {
			const match = finalOfferedHtlc(s, htlcId);
			if (match) return match;
		}
		return null;
	}

	/** With `marked` also of a channel whose data is known to be older than its peer's. */
	loadFinalUpdateStatus(id: string, marked = false) {
		const view = this.finalUpdateView(id, marked);
		return view ? fundingAdmission(view.views) : null;
	}

	/** With `marked` also of a channel whose data is known to be older than its peer's. */
	loadFinalResolutionStates(id: string, marked = false) {
		const view = this.finalUpdateView(id, marked);
		if (!view) return null;
		// A seeded ledger walks from its record's state number, on its funding.
		const typeFunding = view.typeRecord?.funding.fundingTxHex;
		const rawHistory = function* (
			this: SqliteStorage
		): Generator<IFinalLedgerState, void, unknown> {
			for (const s of finalJournalHistory(this.db, id, view.journalKey))
				if (!typeFunding || s.funding?.fundingTxHex === typeFunding) yield s;
		}.bind(this);
		const primary = finalResolutionStates(view.ctx, view.state, rawHistory());
		const all = [primary];
		for (const [txid, slot] of Object.entries(view.state.alternatives ?? {})) {
			const history = function* () {
				for (const root of rawHistory())
					if (root.alternatives?.[txid]) yield root.alternatives[txid];
			};
			all.push(
				finalResolutionStates(
					withFunding(view.ctx, slot.funding!),
					slot,
					history()
				)
			);
		}
		const selected = view.views[0].ctx.funding;
		const current = all.find(
			(a) => a.local.funding?.fundingTxHex === selected?.fundingTxHex
		)!;
		const revoked = all.flatMap((v) => v.revoked);
		const secrets = new Map(revoked.map((v) => [v.height, v.secret!]));
		const remote = all
			.flatMap((v) => v.remote)
			.filter((tx) => {
				const secret = secrets.get(tx.height);
				if (!secret) return true;
				revoked.push({ ...tx, secret });
				return false;
			});
		const latest = all.reduce(
			(h, v) => (v.local.height > h ? v.local.height : h),
			0n
		);
		if (current.local.height !== latest)
			throw new Error('Selected funding has no unrevoked local commitment');
		const released = new Set([
			...view.attempts.map((a) => releasedFinalSpliceFunding(a)?.fundingTxHex),
			typeFunding
		]);
		return {
			...current,
			locals: all
				.map((v) => v.local)
				.filter(
					(v) =>
						v.height === latest &&
						(!v.funding || released.has(v.funding.fundingTxHex))
				),
			remote,
			revoked,
			preimages: [
				...new Map(
					all
						.flatMap((v) => v.preimages)
						.map((preimage) => [preimage.toString('hex'), preimage])
				).values()
			]
		};
	}

	loadFinalCommitmentSnapshot(id: string) {
		const view = this.finalUpdateView(id);
		return view
			? finalLedgerSnapshot(view.views[0].ctx, view.views[0].s)
			: null;
	}

	stageFinalHtlcUpdate(
		id: string,
		direction: 'local' | 'peer',
		type: MessageType,
		payload: Buffer
	): void {
		this.updateFinalLedger(id, (views) => {
			if (
				type === MessageType.UPDATE_ADD_HTLC &&
				(direction === 'local'
					? this.finalSimpleCloseStarted(id)
					: this.finalPeerSimpleShutdownReceived(id))
			)
				throw new Error('Final channel shutdown forbids new HTLCs');
			// A fee round after our own shutdown leaves the close open for good.
			if (
				type === MessageType.UPDATE_FEE &&
				direction === 'local' &&
				this.finalSimpleCloseStarted(id)
			)
				throw new Error('Final channel shutdown forbids a fee update');
			for (const { ctx, s } of views)
				stageFinalLedgerUpdate(ctx, s, direction, type, payload);
		});
	}

	signFinalUpdateCommitment(id: string, root: BIP32Interface): Buffer {
		return this.updateFinalLedger(id, (views) => {
			if (views.length !== 1)
				throw new Error('Final commitment requires a funding batch');
			return signFundingBatch(views, root)[0];
		});
	}

	signFinalUpdateCommitmentBatch(id: string, root: BIP32Interface): Buffer[] {
		return this.updateFinalLedger(id, (views) => signFundingBatch(views, root));
	}

	acceptFinalUpdateCommitment(
		id: string,
		root: BIP32Interface,
		payload: Buffer
	): Buffer {
		return this.acceptFinalUpdateCommitmentBatch(id, root, [payload]);
	}

	acceptFinalUpdateCommitmentBatch(
		id: string,
		root: BIP32Interface,
		payloads: Buffer[]
	): Buffer {
		return this.updateFinalLedger(id, (views) =>
			receiveFundingBatch(views, root, payloads)
		);
	}

	acceptFinalUpdateRevocation(id: string, payload: Buffer): void {
		this.updateFinalLedger(id, (views) => receiveFundingRevoke(views, payload));
	}

	finalUpdateReestablish(id: string, root: BIP32Interface) {
		return this.updateFinalLedger(
			id,
			(views) => fundingReestablish(views, root),
			'announce'
		);
	}

	acceptFinalUpdateReestablish(
		id: string,
		root: BIP32Interface,
		msg: IChannelReestablishMessage
	) {
		// A plain record splices in its era (#2151 Step 5c2a, section 7), so
		// it opens the session that takes the peer's lock of a funded in-era
		// child. The peer may name the record's funding, as era 0's may name
		// the opening's, or any released attempt of the era (v1.1 item 5).
		const typeRecord = this.currentPlainRecord(id);
		const splice = msg.myCurrentFundingLocked
			? this.finalSpliceSession(id, root)
			: undefined;
		const result = this.updateFinalLedger(
			id,
			(views) => {
				const attempts = this.readFinalSpliceAttempts(id);
				const pending = attempts.find(
					(a) => a.aborted === undefined && !a.adopted && a.candidate
				);
				const locked = msg.myCurrentFundingLocked;
				const child =
					pending?.candidate &&
					Transaction.fromHex(pending.candidate.funding.fundingTxHex).getHash();
				if (locked) {
					const original = Transaction.fromHex(
						(typeRecord?.funding ?? views[0].ctx.candidate).fundingTxHex
					).getHash();
					if (
						locked.retransmitFlags !== 0 ||
						(!locked.txid.equals(original) &&
							!attempts.some((a) => {
								const ref = releasedFinalSpliceFunding(a);
								return (
									ref &&
									locked.txid.equals(
										Transaction.fromHex(ref.fundingTxHex).getHash()
									)
								);
							}))
					)
						throw new FinalUpdateProtocolError(
							'Peer named an unknown locked funding transaction'
						);
				}
				const lock = !!(
					locked &&
					pending?.funded &&
					locked.txid.equals(child!)
				);
				const covered =
					lock &&
					pending!.localLock === Buffer.from(child!).reverse().toString('hex')
						? views.filter(
								(v) =>
									v.ctx.funding?.fundingTxHex ===
									pending!.candidate!.funding.fundingTxHex
						  )
						: views;
				const needsWitnesses = !!(child && msg.nextFundingTxid?.equals(child));
				// A peer requesting its interactive funding signatures may still advertise only the parent.
				const expected = needsWitnesses
					? covered.filter(
							(v) =>
								!v.ctx.funding ||
								v.ctx.funding.fundingTxHex !==
									pending!.candidate!.funding.fundingTxHex ||
								msg.nextLocalNonces?.some((n) => n.fundingTxid.equals(child!))
					  )
					: covered;
				if (!expected.length)
					throw new Error('Missing active reconnect funding');
				const incomplete = attempts.some(spliceBlocksFinalUpdates);
				const missing = expected.length !== covered.length;
				const frames = receiveFundingReestablish(
					expected,
					root,
					msg,
					missing || incomplete
				);
				for (const v of covered) {
					if (expected.includes(v)) delete v.s.awaitingFundingNonce;
					else v.s.awaitingFundingNonce = true;
				}
				const dataLoss = expected.some((v) => v.s.dataLoss);
				if (lock && !dataLoss && !pending!.peerLock) {
					splice!.receive({
						type: MessageType.SPLICE_LOCKED,
						payload: encodeSpliceLockedMessage({
							channelId: msg.channelId,
							fundingTxid: child!
						})
					});
				}
				return { frames, dataLoss };
			},
			'reestablish'
		);
		if (result.dataLoss) throw new FinalUpdateDataLossError();
		return result.frames;
	}

	loadFinalUpdateDeliveries(id: string) {
		const view = this.finalUpdateView(id, true);
		return view ? finalLedgerDeliveries(view.views[0].s) : [];
	}

	ackFinalUpdateDelivery(id: string, deliveryId: bigint): void {
		this.updateFinalLedger(
			id,
			(views) => {
				for (const { s } of views)
					s.deliveries = s.deliveries.filter(
						(d) => BigInt(d.update.ordinal) !== deliveryId
					);
			},
			'delivery'
		);
	}

	/** Prepare the immutable height-one promise after the chain watcher confirms funding. */
	finalOpeningChannelReady(channelId: string, root: BIP32Interface): Buffer {
		return this.updateOpeningNonces(channelId, (state, _candidate, key) => {
			requireReadySession(state, true);
			if (this.finalExitRequested(channelId, state))
				throw new Error('Opening exit already requested');
			if (state.localReady) return Buffer.from(state.localReady, 'hex');
			const authority = this.requireOpeningAuthority();
			const keys = readyKeys(root, state, this.walletIdentity!);
			const payload = makeReadyPayload(
				channelId,
				keys,
				authority.nonceContext(key)
			);
			verifyReady(state, channelId, payload, true, true);
			const alias = decodeChannelReadyMessage(payload).shortChannelId!;
			if (
				this.loadAllChannels().some(
					({ state: channel }) =>
						channel.scidAlias?.equals(alias) ||
						channel.shortChannelId?.equals(alias)
				)
			)
				throw new Error('Local channel_ready alias is in use');
			authority.claim(
				'channel-ready/alias/' + alias.toString('hex'),
				channelId
			);
			state.localReady = payload.toString('hex');
			return payload;
		});
	}

	rememberFinalPeerChannelReady(
		channelId: string,
		payload: Buffer,
		requireAlias = false
	): void {
		this.updateOpeningNonces(channelId, (state, candidate, key) => {
			verifyReady(
				state,
				channelId,
				payload,
				false,
				requireAlias ||
					FeatureFlags.fromBuffer(
						Buffer.from(candidate.channelType, 'hex')
					).hasFeature(Feature.SCID_ALIAS)
			);
			if (state.peerReady) {
				requireSameReadyPromise(Buffer.from(state.peerReady, 'hex'), payload);
				return;
			}
			if (this.finalExitRequested(channelId, state))
				throw new Error('Opening exit already requested');
			const authority = this.requireOpeningAuthority();
			const slot = 'channel-ready/peer/' + channelId;
			const transcript = key.toString('hex');
			const first = authority.claim(slot, transcript) ?? payload;
			requireSameReadyPromise(first, payload);
			authority.finish(slot, transcript, first);
			state.peerReady = first.toString('hex');
		});
	}

	/** Record finality only after the watched, confirmed spend reaches the ordinary irrevocable depth. */
	finalHtlcTimedOut(
		id: string,
		paymentHash: Buffer,
		htlcId: bigint,
		record = false
	): boolean {
		if (!this.canUpdateFinalCommitments && !this.canRecoverAssetSplice)
			return false;
		const key = htlcId.toString() + '/' + paymentHash.toString('hex');
		const journal = this.finalJournal();
		const head = journal.read<string>('htlc-timeout', id);
		if (head.records.includes(key)) return true;
		if (!record) return false;
		journal.append('htlc-timeout', id, head, key);
		return true;
	}

	/** Keep the fee inputs and exact child witness selected on this original. */
	finalSponsoredClaim(
		channelId: string,
		template: string,
		signed?: string
	): Buffer | null {
		if (
			(!this.canUpdateFinalCommitments && !this.canRecoverAssetSplice) ||
			!/^[a-f0-9]{64}$/.test(template)
		)
			throw new Error(
				'Final claim sponsorship requires the original update wallet'
			);
		return this.db
			.transaction(() => {
				const journal = this.finalJournal();
				const head = journal.read<{ template: string; raw: string }>(
					'output-claim',
					channelId
				);
				const retained = head.records.find((r) => r.template === template);
				if (retained) return Buffer.from(retained.raw, 'hex');
				if (!signed) return null;
				journal.append('output-claim', channelId, head, {
					template,
					raw: signed
				});
				return Buffer.from(signed, 'hex');
			})
			.immediate();
	}

	loadFinalSimpleClose(id: string): IFinalSimpleCloseState | null {
		// An asset channel's close (#2226) keeps the same record, so every
		// reader of a started, signed or observed close covers both types.
		if (!this.updateWallet && !this.assetChannel(id)) return null;
		const { records } = this.finalJournal().read<IFinalSimpleCloseState>(
			'simple-close',
			id
		);
		return records[records.length - 1] ?? null;
	}

	finalSimpleCloseStarted(id: string): boolean {
		return !!this.loadFinalSimpleClose(id);
	}

	finalPeerSimpleShutdownReceived(id: string): boolean {
		return !!this.loadFinalSimpleClose(id)?.peerShutdown;
	}

	finalSimpleCloseLocked(id: string): boolean {
		return (
			this.updateWallet &&
			(!!this.openingAuthority?.lifecycleEntry('simple-close-lock/' + id) ||
				!!this.loadFinalSimpleClose(id)?.locked)
		);
	}

	matchFinalSimpleCloseSpend(
		id: string,
		rawTx: Buffer,
		_root: BIP32Interface
	): boolean {
		return matchFinalSimpleCloseSpend(this.loadFinalSimpleClose(id), rawTx);
	}

	/** The closes that both sides signed, with `newest` none that a newer one replaced. */
	finalSimpleCloseTransactions(id: string, newest = false): Buffer[] {
		const close = this.loadFinalSimpleClose(id);
		const all = [
			close?.localTransaction,
			close?.peerTransaction,
			...(newest ? [] : close?.priorTransactions ?? [])
		];
		return [...new Set(all)]
			.filter((hex): hex is string => !!hex)
			.map((hex) => Buffer.from(hex, 'hex'));
	}

	finalSimpleCloseStep(
		id: string,
		root: BIP32Interface,
		request: IFinalCloseRequest
	): ReturnType<typeof driveFinalSimpleClose> {
		if (!this.canUpdateFinalCommitments)
			throw new Error(
				'Final close requires the original update-capable wallet'
			);
		if (this.db.inTransaction)
			throw new Error('Final close requires a top-level wallet commit');
		return this.db
			.transaction(() => {
				const row = this.finalOpeningRecord(id);
				const authority = this.requireOpeningAuthority();
				if (
					!row?.nonces.session ||
					!row.nonces.localReady ||
					!row.nonces.peerReady ||
					!row.nonces.signing?.fundingTransaction ||
					this.finalExitRequested(id, row.nonces)
				)
					throw new Error('Funding is unavailable for cooperative close');
				if (this.assetChannel(id))
					throw new Error('Final close requires a plain final channel');
				const journal = this.finalJournal();
				const head = journal.read<IFinalSimpleCloseState>('simple-close', id);
				const previous = JSON.stringify(
					head.records[head.records.length - 1] ?? {}
				);
				const state = JSON.parse(previous) as IFinalSimpleCloseState;
				const view = this.loadFinalUpdateStatus(id);
				if (!view) throw new Error('Missing final channel commitment view');
				const active = this.loadFinalActiveFunding(id);
				if (!active)
					throw new Error('Ambiguous final funding during cooperative close');
				if (finalShutdownIsStored(state, view, request))
					return { messages: [] };
				const result = driveFinalSimpleClose(
					id,
					active,
					row.nonces,
					authority.closeNonceContext(row.nonceKey),
					authority,
					root,
					this.walletIdentity!,
					state,
					view,
					request
				);
				if (JSON.stringify(state) !== previous)
					journal.append('simple-close', id, head, state);
				return result;
			})
			.immediate();
	}

	loadFinalLocalChannelReady(channelId: string): Buffer | null {
		const hex = this.finalOpeningRecord(channelId)?.nonces.localReady;
		return hex ? Buffer.from(hex, 'hex') : null;
	}

	loadFinalPeerChannelReady(channelId: string): Buffer | null {
		const hex = this.finalOpeningRecord(channelId)?.nonces.peerReady;
		return hex ? Buffer.from(hex, 'hex') : null;
	}

	/** Inspect the height-one promises once both ready messages are known. A funded
	 * reconnect supersedes ready in its direction even when the first ready arrives
	 * late. Its retransmission must never roll a signer back to the older promise.
	 */
	loadFinalCommitmentOneNonces(
		channelId: string
	): { local: Buffer; peer: Buffer } | null {
		const state = this.finalOpeningRecord(channelId)?.nonces;
		if (
			!state?.localReady ||
			!state.peerReady ||
			this.finalExitRequested(channelId, state)
		)
			return null;
		const promised = (ready: string, reconnect?: { nonce: string }): Buffer =>
			reconnect
				? Buffer.from(reconnect.nonce, 'hex')
				: decodeChannelReadyMessage(Buffer.from(ready, 'hex')).nextLocalNonce!;
		return {
			local: promised(state.localReady, state.localReconnect),
			peer: promised(state.peerReady, state.peerReconnect)
		};
	}

	/** Each funded reconnect advances a separate device-backed generation for commitment one. */
	renewFinalReestablishNonce(channelId: string, root: BIP32Interface): Buffer {
		return this.updateOpeningNonces(channelId, (state, _candidate, key) => {
			requireReadySession(state, true);
			if (this.finalExitRequested(channelId, state))
				throw new Error('Opening exit already requested');
			const authority = this.requireOpeningAuthority();
			const context = authority.nonceContext(key);
			const keys = readyKeys(root, state, this.walletIdentity!);
			state.localReconnect = authority.advanceReestablishNonce(
				'channel-reestablish/local/' + channelId,
				key.toString('hex'),
				state.localReconnect,
				(generation) => {
					const nonce = Buffer.from(
						readyVerificationNonce(context, keys.fundingPrivkey, generation)
					);
					verifyReadyNonce(state, nonce, true);
					return nonce;
				}
			);
			return Buffer.from(state.localReconnect.nonce, 'hex');
		});
	}

	rememberFinalPeerReestablishNonce(channelId: string, nonce: Buffer): void {
		this.updateOpeningNonces(channelId, (state, _candidate, key) => {
			requireReadySession(state, false);
			if (this.finalExitRequested(channelId, state))
				throw new Error('Opening exit already requested');
			verifyReadyNonce(state, nonce, false);
			const authority = this.requireOpeningAuthority();
			state.peerReconnect = authority.advanceReestablishNonce(
				'channel-reestablish/peer/' + channelId,
				key.toString('hex'),
				state.peerReconnect,
				() => nonce
			);
		});
	}

	loadFinalLocalReestablishNonce(channelId: string): Buffer | null {
		const r = this.finalOpeningRecord(channelId)?.nonces.localReconnect;
		return r ? Buffer.from(r.nonce, 'hex') : null;
	}

	loadFinalPeerReestablishNonce(channelId: string): Buffer | null {
		const r = this.finalOpeningRecord(channelId)?.nonces.peerReconnect;
		return r ? Buffer.from(r.nonce, 'hex') : null;
	}

	private finalExitRequested(
		channelId: string,
		state: IFinalOpeningNonces
	): boolean {
		if (state.signing?.exitRequested) return true;
		return !!this.openingAuthority?.exitRequest(channelId);
	}

	/**
	 * F1 (#2151 Step 7, 1.2): the reconnect promises a plain ready opening's
	 * row takes from the device, forward only, as a pure read. A field moves
	 * when the row holds none or a lower generation; it is left to the
	 * per-channel checks when it is equal, ahead, beside or unparsed there.
	 */
	private forwardReconnectPromises(
		id: string,
		record: IFinalOpeningRecord,
		authority: FinalOpeningAuthority
	): Pick<IFinalOpeningNonces, 'localReconnect' | 'peerReconnect'> {
		const moved: Pick<IFinalOpeningNonces, 'localReconnect' | 'peerReconnect'> =
			{};
		const { nonces } = record;
		if (
			nonces.session?.assetEvidence ||
			!nonces.localReady ||
			!nonces.peerReady
		)
			return moved;
		for (const [field, side] of [
			['localReconnect', 'local'],
			['peerReconnect', 'peer']
		] as const) {
			let device: IFinalReestablishNonce | undefined;
			try {
				device = authority.reconnectPromise(
					'channel-reestablish/' + side + '/' + id
				);
			} catch {
				continue;
			}
			const row = nonces[field];
			if (device && (!row || row.generation < device.generation))
				moved[field] = device;
		}
		return moved;
	}

	/** F1's write at open: the moved promises in one write, none when nothing moves. */
	private reconcileReconnectPromises(
		id: string,
		record: IFinalOpeningRecord
	): void {
		const moved = this.forwardReconnectPromises(
			id,
			record,
			this.requireOpeningAuthority()
		);
		if (Object.keys(moved).length)
			this.updateOpeningNonces(id, (nonces): void => {
				Object.assign(nonces, moved);
			});
	}

	/** A retained immutable opening makes device-repaired update states usable even after a much earlier wallet-only rollback. */
	private reconcileFinalUpdateOpenings(): void {
		if (!this.canUpdateFinalCommitments) return;
		const ids = this.db
			.prepare('SELECT channel_id FROM final_opening_candidates')
			.all() as { channel_id: string }[];
		for (const { channel_id: id } of ids) {
			if (finalSignerLost(this, id)) continue;
			const record = this.finalOpeningRecord(id)!;
			this.reconcileReconnectPromises(id, record);
			if (this.hasChannelTypeRecord(id)) {
				// A seeded chain has no opening to recover; pull device-ahead entries only.
				currentFinalJournal(
					this.db,
					this.requireOpeningAuthority(),
					id,
					record.nonceKey
				);
				continue;
			}
			if (record.nonces.session?.assetEvidence) continue;
			const latest = currentFinalJournal(
				this.db,
				this.requireOpeningAuthority(),
				id,
				record.nonceKey
			);
			if (
				!latest ||
				(record.nonces.peerReady &&
					record.nonces.localReady &&
					record.nonces.signing?.fundingTransaction)
			)
				continue;
			const recovery = recoveryOpening(this.db, id, record.nonceKey);
			if (!recovery)
				throw new Error(
					'Device commitment log is missing the opening required for recovery'
				);
			this.updateOpeningNonces(id, (nonces) => {
				for (const [field, value] of Object.entries(recovery)) {
					if (field === 'signing')
						nonces.signing = { ...recovery.signing!, ...nonces.signing };
					else if (!(field in nonces))
						Object.assign(nonces, { [field]: value });
				}
			});
		}
	}

	/**
	 * The exits whose request a live backup saved after the caller's write
	 * failed. A start broadcasts every requested exit; a backup does not.
	 */
	private readonly unsentExits = new Set<string>();

	/** Complete a device-first close after a crash and enroll wallet-only requests
	 * made by the preceding final wallet version before it can emit readiness.
	 */
	private reconcileFinalExitRequests(unsent?: Set<string>): void {
		const authority = this.openingAuthority;
		if (!authority) return;
		const pending: string[] = [];
		const ids = this.db
			.prepare('SELECT channel_id FROM final_opening_candidates')
			.all() as { channel_id: string }[];
		for (const { channel_id: id } of ids) {
			if (finalSignerLost(this, id)) continue;
			const record = this.finalOpeningRecord(id)!;
			const signing = record.nonces.signing;
			if (!signing?.exit || !signing.fundingLocal) continue;
			if (!signing.exitRequested && !authority.exitRequest(id)) {
				if (
					this.canUpdateFinalCommitments &&
					(!record.nonces.session?.assetEvidence ||
						this.hasChannelTypeRecord(id))
				)
					currentFinalJournal(this.db, authority, id, record.nonceKey);
				continue;
			}
			// The selection and compare the repair runs too (#2151 Step 7, 4.2).
			const exit = this.requestedFinalExit(id, record, authority);
			if (!exit) continue;
			if (signing.exitRequested) {
				if (!authority.exitRequest(id)) authority.recordExitRequest(id, exit);
			} else if (authority.chosenFundingExit(id)) pending.push(id);
		}
		for (const id of pending) {
			this.requestFinalOpeningExit(id);
			unsent?.add(id);
		}
	}

	/**
	 * The open's selection of a requested exit and its compare with the
	 * device's choice (#2151 Step 7, 4.2 step 4): null where the open selects
	 * nothing. The open keeps its own two early checks before the call. An
	 * earlier release can have asked for the exit of a channel whose data is
	 * older than its peer's (#2434): that one is not selected.
	 */
	private requestedFinalExit(
		id: string,
		record: IFinalOpeningRecord,
		authority: FinalOpeningAuthority
	): string | null {
		const signing = record.nonces.signing;
		if (!signing?.exit || !signing.fundingLocal) return null;
		if (!signing.exitRequested && !authority.exitRequest(id)) return null;
		if (finalDataLoss(this, id)) return null;
		const requested = authority.chosenFundingExit(id);
		const exit = this.selectedFinalExit(record, requested);
		if (
			!signing.exitRequested &&
			requested &&
			requested !== sha256(Buffer.from(exit, 'hex')).toString('hex')
		)
			throw new Error('Original exit request disagrees with its signed exit');
		return exit;
	}

	/** The peer has spoken, or a person closes the channel all the same: see `finalUnproven`. */
	proveFinalChannel(channelId: string): void {
		if (finalUnproven(this, channelId))
			this.deleteMetadata(finalUnprovenKey(channelId));
	}

	/** Persist the operator's request before broadcasting the already signed exit. */
	requestFinalOpeningExit(
		channelId: string,
		fundingTxid?: Buffer,
		fundingOutputIndex?: number
	): Buffer {
		this.requireCurrentFinalDevice();
		if (
			finalUnproven(this, channelId) &&
			!this.finalOpeningExitRequested(channelId)
		)
			throw new FinalChannelUnprovenError();
		this.storeConversionExit(channelId, fundingTxid, fundingOutputIndex);
		return this.updateOpeningNonces(channelId, (state, candidate, nonceKey) => {
			const signing = state.signing;
			if (!state.session || !signing?.exit || !signing.fundingLocal)
				throw new Error('Opening has not released its funding witnesses');
			const exit = this.selectedFinalExit(
				{ candidate, nonces: state, nonceKey },
				this.openingAuthority?.chosenFundingExit(channelId),
				fundingTxid,
				fundingOutputIndex
			);
			if (!this.openingAuthority?.exitRequest(channelId))
				this.openingAuthority?.recordExitRequest(channelId, exit);
			if (
				(this.canUpdateFinalCommitments || this.canSpliceDualFundedAssets) &&
				fundingTxid
			)
				this.openingAuthority!.recordFundingExitChoice(
					channelId,
					sha256(Buffer.from(exit, 'hex')).toString('hex')
				);
			signing.exitRequested = true;
			this.unsentExits.delete(channelId);
			return Buffer.from(exit, 'hex');
		});
	}

	/**
	 * #2151 Step 4c2, 1.2: when the exit a request selects is a released
	 * conversion candidate's, its bytes are committed to the wallet in their
	 * own commit before the request's commit, in which the device records
	 * the request and the choice. They are inert until a device digest names
	 * them, and written once: a backup keeps every signing field it had.
	 * Anything that fails here is left to the request's own commit, which
	 * fails the same way.
	 */
	private storeConversionExit(
		channelId: string,
		fundingTxid?: Buffer,
		fundingOutputIndex?: number
	): void {
		if (!this.finalBranchRows(channelId, 'conversion')) return;
		const record = this.finalOpeningRecord(channelId);
		const signing = record?.nonces.signing;
		if (
			!record?.nonces.session ||
			!signing?.exit ||
			!signing.fundingLocal ||
			signing.conversionExit !== undefined
		)
			return;
		const released = this.releasedConversionExits(channelId);
		if (!released.length) return;
		let exit: string;
		try {
			exit = this.selectedFinalExit(
				record,
				this.openingAuthority?.chosenFundingExit(channelId),
				fundingTxid,
				fundingOutputIndex
			);
		} catch {
			return;
		}
		if (!released.includes(exit)) return;
		this.updateOpeningNonces(channelId, (state) => {
			if (state.signing && state.signing.conversionExit === undefined)
				state.signing.conversionExit = exit;
		});
	}

	/** An opening without its requested exit, so no failed exit selection throws here. */
	private openingMetadata(
		record: IFinalOpeningRecord | null
	): Omit<IFinalDaemonOpening, 'exitToBroadcast' | 'exitUnsaved'> | null {
		if (!record?.nonces.session) return null;
		const { signing, session } = record.nonces;
		return {
			candidate: record.candidate,
			session,
			...(record.nonces.localReady &&
				record.nonces.peerReady && { readyExchanged: true }),
			...(signing?.fundingTransaction && {
				funding: Buffer.from(signing.fundingTransaction, 'hex')
			})
		};
	}

	private daemonOpening(
		record: IFinalOpeningRecord | null
	): IFinalDaemonOpening | null {
		const opening = this.openingMetadata(record);
		if (!record || !opening || !this.hasExitToBroadcast(record)) return opening;
		const id = record.candidate.channelId;
		return {
			...opening,
			exitToBroadcast: Buffer.from(
				this.selectedFinalExit(
					record,
					this.openingAuthority?.chosenFundingExit(id)
				),
				'hex'
			),
			...((!record.nonces.signing?.exitRequested ||
				this.unsentExits.has(id)) && { exitUnsaved: true })
		};
	}

	private hasExitToBroadcast(record: IFinalOpeningRecord): boolean {
		const id = record.candidate.channelId;
		return (
			((!this.updateWallet && !this.assetSpliceWallet) ||
				this.canSignFinalOpening) &&
			!!record.nonces.signing?.exit &&
			this.finalExitRequested(id, record.nonces) &&
			!finalDataLoss(this, id)
		);
	}

	/**
	 * Whether `loadFinalDaemonOpening` has an `exitToBroadcast`, without
	 * selecting it, so the answer stands when the selection throws.
	 */
	finalOpeningExitRequested(channelId: string): boolean {
		const record = this.finalOpeningRecord(channelId);
		return !!record?.nonces.session && this.hasExitToBroadcast(record);
	}

	loadFinalDaemonOpening(channelId: string): IFinalDaemonOpening | null {
		return this.daemonOpening(this.finalOpeningRecord(channelId));
	}

	loadFinalDaemonOpenings(): IFinalDaemonOpening[] {
		const ids = this.loadFinalOpenings().map((c): string => c.channelId);
		const results: IFinalDaemonOpening[] = [];
		// Selecting the enforceable exit may reconcile entries from the device journal.
		// The candidate iterator is closed before its write transaction opens.
		for (const id of ids) {
			const opening = this.loadFinalDaemonOpening(id);
			if (opening) results.push(opening);
		}
		return results;
	}

	loadFinalOpeningTerms(channelId: string): IFinalOpeningTerms | null {
		return this.finalOpeningRecord(channelId)?.nonces.signing?.terms ?? null;
	}

	/** Return our exact opening tx_signatures only after the wallet release has committed. */
	finalOpeningTxSignatures(
		channelId: string,
		sign: FinalFundingWitnessSigner
	): Buffer {
		return this.updateOpeningNonces(channelId, (state, candidate, key) =>
			recordOpeningFunding(candidate, state, key, this.openingAuthority, {
				sign
			})
		);
	}

	private assetPayoutSlot(
		id: string,
		parent: string,
		outputIndex?: number,
		generation?: number
	): string {
		if (
			!this.canOpenDualFundedAssets ||
			!/^[0-9a-f]{64}$/.test(id) ||
			!/^[0-9a-f]{64}$/.test(parent)
		)
			throw new Error('Asset payout requires the original wallet');
		// #2187 Step 6c3 (2.6 with v1.1 NIT-2): a retired HTLC payout's next
		// generation has a slot of its own, after an indexed one only.
		if (
			generation !== undefined &&
			generation !== 0 &&
			(!Number.isSafeInteger(generation) ||
				generation < 1 ||
				generation > 65_535 ||
				outputIndex === undefined)
		)
			throw new Error('Asset payout requires a valid generation');
		if (this.supportsAssetSpliceRecovery) {
			if (
				outputIndex === undefined ||
				!Number.isSafeInteger(outputIndex) ||
				outputIndex < 0 ||
				outputIndex > 0xffffffff
			)
				throw new Error(
					'Asset payout requires a valid commitment output index'
				);
		} else if (outputIndex !== undefined) {
			throw new Error('Indexed asset payouts require a recovery wallet');
		}
		return (
			'asset-payout/' +
			id +
			'/' +
			parent +
			(outputIndex === undefined ? '' : '/' + outputIndex) +
			(generation ? '/' + generation : '')
		);
	}

	/**
	 * The payout retained for an output, with its receipt; `generation`
	 * (#2187 Step 6c3, 2.6) names an HTLC outpoint's payout after a
	 * retirement, from 1 to 65,535 (0 or none is the first). A host that
	 * proxies this method or assetOpeningPayoutReceipt passes every
	 * argument through: a fixed parameter list reads generation 0.
	 */
	assetOpeningPayout(
		id: string,
		parent: string,
		raw?: Buffer,
		outputIndex?: number,
		receipt?: Buffer,
		generation?: number
	): Buffer | null {
		const slot = this.assetPayoutSlot(id, parent, outputIndex, generation);
		const auth = this.requireOpeningAuthority();
		if (
			receipt !== undefined &&
			(!this.canRecoverAssetSplice ||
				!raw ||
				!Buffer.isBuffer(receipt) ||
				!receipt.length ||
				receipt.length > 32 * 1024 * 1024)
		)
			throw Error('Invalid or oversized asset payout recovery receipt');
		if (raw) {
			if (!Buffer.isBuffer(raw) || !raw.length || raw.length > 400_000)
				throw new Error('Asset payout exceeds standard weight');
			if (receipt) {
				const tx = Transaction.fromBuffer(raw);
				if (
					!tx.toBuffer().equals(raw) ||
					!tx.ins.length ||
					tx.ins.some((i) => !i.witness.length) ||
					tx.ins.filter(
						(i) =>
							i.index === outputIndex &&
							Buffer.from(i.hash).reverse().toString('hex') === parent
					).length !== 1
				)
					throw Error('Asset payout receipt differs from its signed outpoint');
			}
			auth.commitLifecycleEntry(
				slot,
				receipt
					? JSON.stringify([raw.toString('hex'), receipt.toString('base64')])
					: raw.toString('hex')
			);
			return Buffer.from(raw);
		}
		const record = auth.lifecycleEntry(slot);
		if (!record) return null;
		return Buffer.from(
			record[0] === '[' ? JSON.parse(record)[0] : record,
			'hex'
		);
	}

	/** The receipt row of a payout's slot, of `generation` (#2187 Step 6c3, 2.6). */
	assetOpeningPayoutReceipt(
		id: string,
		parent: string,
		outputIndex: number,
		generation?: number
	): { transaction: Buffer; receipt: Buffer } | null {
		if (!this.canRecoverAssetSplice)
			throw Error('Asset payout receipt requires its original recovery wallet');
		const slot = this.assetPayoutSlot(id, parent, outputIndex, generation);
		const record = this.requireOpeningAuthority().lifecycleEntry(slot);
		if (!record || record[0] !== '[') return null;
		const [transaction, receipt] = JSON.parse(record) as [string, string];
		return {
			transaction: Buffer.from(transaction, 'hex'),
			receipt: Buffer.from(receipt, 'base64')
		};
	}

	prepareAssetOpeningWitnesses(channelId: string) {
		if (!this.canOpenDualFundedAssets || this.db.inTransaction)
			throw new Error(
				'Asset funding witnesses require the enrolled original device outside a transaction'
			);
		const record = this.finalOpeningRecord(channelId);
		if (!record) throw new Error('Unknown asset opening candidate');
		return prepareAssetWitnessRelease(
			record.candidate,
			record.nonces,
			record.nonceKey,
			this.requireOpeningAuthority()
		);
	}

	storeAssetOpeningWitnesses(channelId: string, witnesses: Buffer[][]): Buffer {
		if (!this.canOpenDualFundedAssets)
			throw new Error('Asset opening requires its enrolled original device');
		return this.updateOpeningNonces(channelId, (state, candidate, key) => {
			if (!state.session?.assetEvidence)
				throw new Error('Missing asset opening proof material');
			return recordOpeningFunding(
				candidate,
				state,
				key,
				this.openingAuthority,
				{ witnesses }
			);
		});
	}

	/** A peer can broadcast the funding transaction and disconnect before returning its tx_signatures. */
	rememberObservedAssetFunding(id: string, tx: Transaction): void {
		const record = this.finalOpeningRecord(id);
		if (
			!this.canOpenDualFundedAssets ||
			!record?.nonces.session?.assetEvidence ||
			!record.nonces.signing?.fundingLocal
		)
			throw new Error('Missing original asset funding authorization');
		const { candidate } = record;
		const unsigned = tx.clone();
		for (let i = 0; i < unsigned.ins.length; i++) unsigned.setWitness(i, []);
		if (unsigned.toHex() !== candidate.fundingTxHex)
			throw new Error(
				'Observed funding transaction differs from the asset opening'
			);
		const packet = (local: boolean) =>
			encodeTxSignaturesMessage({
				channelId: Buffer.from(id, 'hex'),
				txid: tx.getHash(),
				witnesses: tx.ins
					.filter((_input, i) => candidate.inputs[i].isLocal === local)
					.map((input) => input.witness)
			});
		if (packet(true).toString('hex') !== record.nonces.signing.fundingLocal)
			throw new Error(
				'Observed funding transaction differs from the released wallet witnesses'
			);
		this.rememberFinalPeerTxSignatures(id, packet(false));
	}

	/** A process cut can leave the original device ahead of the wallet's last SQLite commit. */
	private reconcileOpeningWitnesses(): void {
		const authority = this.requireOpeningAuthority();
		const ids: string[] = [];
		this.readFinalOpenings((candidate, state) => {
			if (
				state.nonces.session?.assetEvidence ||
				(this.supportsAssetConversion &&
					!finalDataLoss(this, candidate.channelId))
			)
				ids.push(candidate.channelId);
		});
		for (const id of ids) {
			if (finalSignerLost(this, id)) continue;
			const saved = this.finalOpeningRecord(id)!.nonces.signing;
			for (const field of ['fundingLocal', 'fundingPeer'] as const) {
				const raw = authority.fundingWitnessResult(id, field);
				if (saved?.[field]) {
					if (raw?.toString('hex') !== saved[field])
						throw new Error('Funding witness differs from the original device');
				} else if (raw) {
					if (field === 'fundingPeer')
						this.rememberFinalPeerTxSignatures(id, raw);
					else
						this.updateOpeningNonces(id, (state, candidate, key) =>
							recordOpeningFunding(candidate, state, key, authority, {
								witnesses: decodeTxSignaturesMessage(raw, { taproot: true })
									.witnesses
							})
						);
				}
			}
		}
	}

	rememberFinalPeerTxSignatures(channelId: string, payload: Buffer): void {
		this.updateOpeningNonces(channelId, (state, candidate, key) =>
			recordOpeningFunding(candidate, state, key, this.openingAuthority, {
				peer: payload
			})
		);
	}

	loadFinalLocalTxSignatures(channelId: string): Buffer | null {
		const value =
			this.finalOpeningRecord(channelId)?.nonces.signing?.fundingLocal;
		return value === undefined ? null : Buffer.from(value, 'hex');
	}

	loadFinalPeerTxSignatures(channelId: string): Buffer | null {
		const value =
			this.finalOpeningRecord(channelId)?.nonces.signing?.fundingPeer;
		return value === undefined ? null : Buffer.from(value, 'hex');
	}

	loadFinalFundingTransaction(channelId: string): Buffer | null {
		const value =
			this.finalOpeningRecord(channelId)?.nonces.signing?.fundingTransaction;
		return value === undefined ? null : Buffer.from(value, 'hex');
	}

	private updateOpeningNonces<T>(
		channelId: string,
		update: (
			nonces: IFinalOpeningNonces,
			candidate: IFinalOpeningCandidate,
			nonceKey: Buffer
		) => T
	): T {
		if (finalSignerLost(this, channelId)) throw new FinalUpdateDataLossError();
		if (this.db.inTransaction)
			throw new Error('Opening nonces require a top-level commit');
		return this.db
			.transaction(() => {
				const record = this.finalOpeningRecord(channelId);
				if (!record) throw new Error('Unknown final opening candidate');
				const before = JSON.stringify(record.nonces);
				const result = update(record.nonces, record.candidate, record.nonceKey);
				const after = JSON.stringify(record.nonces);
				if (before !== after) {
					const written = this._stmt(
						'UPDATE final_opening_candidates SET nonces_json = ? WHERE channel_id = ?'
					).run(encryptValue(record.nonceKey, after), channelId);
					if (
						written.changes !== 1 ||
						JSON.stringify(this.finalOpeningRecord(channelId)?.nonces) !== after
					)
						throw new Error('Opening nonce reservation was not written');
				}
				return result;
			})
			.immediate();
	}

	// ─── Schema ───

	/**
	 * Current schema version. Increment when adding migrations, and commit a
	 * fixture of the schema before it (scripts/storage-fixture.ts).
	 */
	static readonly CURRENT_SCHEMA_VERSION = 21;

	/**
	 * The columns this class reads and writes, by table: a new database's,
	 * less channels.channel_index (migration 0->1), which nothing reads.
	 * open() refuses a database that lacks one after its migrations, so a
	 * migration that did not take fails there instead of in whichever
	 * statement first names the column. sqlite-schema-upgrade.test.ts keeps
	 * this list equal to what _createTables and the migrations build.
	 */
	private static readonly REQUIRED_COLUMNS: Readonly<
		Record<string, ReadonlyArray<string>>
	> = {
		action_log: ['id', 'category', 'action', 'timestamp', 'data'],
		announced_peer_addresses: [
			'pubkey',
			'announcement_timestamp',
			'addresses_json'
		],
		chain_monitors: ['channel_id', 'state_json'],
		channel_key_indices: ['channel_id', 'channel_index'],
		channel_policies: ['channel_id', 'policy_json'],
		channels: ['channel_id', 'state_json', 'peer_pubkey'],
		composite_splices: ['id', 'record_json'],
		encryption_scrub_pending: ['id'],
		ffor_vouchers: ['id', 'record_json'],
		forwarded_htlcs: ['out_key', 'in_channel_id', 'in_htlc_id'],
		forwarding_events: [
			'id',
			'settled_at',
			'in_channel_id',
			'out_channel_id',
			'in_scid',
			'out_scid',
			'amount_in_msat',
			'amount_out_msat',
			'fee_msat',
			'auxiliary_json'
		],
		gossip_channels: ['scid_hex', 'channel_json'],
		gossip_nodes: ['node_id_hex', 'node_json'],
		htlc_payment_map: ['htlc_key', 'payment_hash_hex'],
		htlc_shared_secrets: ['key', 'secret'],
		invoice_path_ids: ['payment_hash_hex', 'path_id'],
		invoices: ['payment_hash_hex', 'invoice_json'],
		metadata: ['key', 'value'],
		mission_control: ['id', 'data_json'],
		offers: ['offer_id', 'encoded', 'path_id', 'created_at', 'async_hold'],
		payment_queue: [
			'id',
			'bolt11',
			'priority',
			'status',
			'amount_sats',
			'max_fee_sats',
			'metadata',
			'error',
			'created_at',
			'completed_at'
		],
		payment_secrets: ['payment_hash_hex', 'secret'],
		payments: [
			'payment_hash',
			'payment_json',
			'created_at',
			'status',
			'direction',
			'metadata_tags'
		],
		peer_commitment_txids: ['channel_id', 'funding', 'chunk', 'txids'],
		peer_addresses: [
			'pubkey',
			'host',
			'port',
			'last_connected',
			'transport_json'
		],
		peer_storage_blobs: ['peer_pubkey', 'blob', 'received_at'],
		preimages: ['payment_hash', 'preimage'],
		recovery_frames: [
			'sequence',
			'writer_epoch',
			'frame_hash',
			'previous_hash',
			'ciphertext',
			'created_at'
		],
		recovery_meta: ['key', 'value'],
		recovery_outbox: [
			'id',
			'peer_pubkey',
			'channel_id',
			'message_type',
			'wire_message',
			'disposition',
			'frame_sequence',
			'created_at'
		],
		revoked_htlc_snapshots: ['channel_id', 'commitment_number', 'htlcs_json'],
		auxiliary_revoked_commitments: [
			'channel_id',
			'commitment_number',
			'view_json'
		],
		schema_version: ['version'],
		scid_mappings: ['scid_hex', 'channel_id'],
		wallet_data: ['key', 'value'],
		watchtower_sessions: [
			'session_id',
			'tower_uri',
			'tower_pubkey',
			'session_key',
			'blob_type',
			'max_updates',
			'sweep_fee_rate',
			'seq_num',
			'last_applied',
			'created_at',
			'dials_with_session_key'
		],
		watchtower_updates: [
			'id',
			'tower_uri',
			'channel_id',
			'hint',
			'encrypted_blob',
			'seq_num',
			'acked',
			'created_at',
			'blob_type'
		],
		webhooks: ['id', 'url', 'events', 'secret_hash', 'created_at']
	};

	/**
	 * Row cap for forwarding_events: bounds DB growth on busy routing nodes.
	 * Oldest rows are pruned on insert once the cap is exceeded. Instance
	 * property (not a constant) so tests can exercise pruning with a small cap.
	 */
	forwardingEventsMaxRows = 100_000;

	/**
	 * Sensitive payload columns encrypted at rest when an encryptionKey is set.
	 * Primary-key/lookup columns are never encrypted (they appear in WHERE
	 * clauses); public or non-secret tables (gossip, mission control, peer
	 * addresses, scid mappings, action log, ...) are excluded.
	 */
	private static readonly ENCRYPTED_COLUMNS: ReadonlyArray<{
		table: string;
		pk: string;
		columns: string[];
	}> = [
		{ table: 'channels', pk: 'channel_id', columns: ['state_json'] },
		{ table: 'revoked_htlc_snapshots', pk: 'rowid', columns: ['htlcs_json'] },
		{
			table: 'auxiliary_revoked_commitments',
			pk: 'rowid',
			columns: ['view_json']
		},
		{ table: 'payments', pk: 'payment_hash', columns: ['payment_json'] },
		{ table: 'ffor_vouchers', pk: 'id', columns: ['record_json'] },
		{ table: 'composite_splices', pk: 'id', columns: ['record_json'] },
		{ table: 'preimages', pk: 'payment_hash', columns: ['preimage'] },
		{
			table: 'htlc_payment_map',
			pk: 'htlc_key',
			columns: ['payment_hash_hex']
		},
		{
			table: 'forwarded_htlcs',
			pk: 'out_key',
			columns: ['in_channel_id', 'in_htlc_id']
		},
		{ table: 'chain_monitors', pk: 'channel_id', columns: ['state_json'] },
		{ table: 'payment_secrets', pk: 'payment_hash_hex', columns: ['secret'] },
		{ table: 'htlc_shared_secrets', pk: 'key', columns: ['secret'] },
		{ table: 'invoices', pk: 'payment_hash_hex', columns: ['invoice_json'] },
		{
			table: 'channel_key_indices',
			pk: 'channel_id',
			columns: ['channel_index']
		},
		// Opaque per-peer blobs (BOLT 1 peer storage). The sender encrypts them
		// itself, but they are still user data we should not leak from a stolen
		// database file.
		{ table: 'peer_storage_blobs', pk: 'peer_pubkey', columns: ['blob'] },
		// Watchtower session keys are per-session Noise identities; the justice
		// blobs are already ciphertext but still reveal breach hints, so both are
		// encrypted at rest.
		{
			table: 'watchtower_sessions',
			pk: 'session_id',
			columns: ['session_key']
		},
		{ table: 'watchtower_updates', pk: 'id', columns: ['encrypted_blob'] },
		// Retained outbound wire bytes (recovery outbox): signed commitment
		// material that reveals channel activity and balances to anyone reading
		// the database file.
		{ table: 'recovery_outbox', pk: 'id', columns: ['wire_message'] },
		// On-chain wallet state (addresses, UTXOs, transactions, balance) is
		// privacy-sensitive: a stolen DB file must not reveal the wallet's
		// holdings or address set.
		{ table: 'wallet_data', pk: 'key', columns: ['value'] },
		// A BOLT 12 offer is made to be shared, but the set of offers a node
		// issued is still its payment identity, and path_id is the secret that
		// authenticates invoice_requests arriving over the offer's blinded
		// paths (null for offers without one; null columns are skipped by the
		// encryption rollout).
		{ table: 'offers', pk: 'offer_id', columns: ['encoded', 'path_id'] },
		// The expected path_id of an issued BOLT 12 invoice is the secret that
		// authenticates the incoming payment (the BOLT 12 analogue of a
		// payment secret), so it gets the same at-rest protection.
		{
			table: 'invoice_path_ids',
			pk: 'payment_hash_hex',
			columns: ['path_id']
		},
		// Recovery journal metadata, which from Phase 5 on holds the WRITER
		// LEASE: the private half of the ephemeral writer key that signs
		// guardian records. That is signing material and must never sit in
		// plaintext in a stolen database file.
		{ table: 'recovery_meta', pk: 'key', columns: ['value'] },
		// Node metadata: the swap, held-forward, FFOR witness and issuer
		// ledgers, JIT receive intents and held HTLCs. No keys, but swap
		// amounts, payment hashes and peer identities.
		{ table: 'metadata', pk: 'key', columns: ['value'] }
	];

	/**
	 * Rewrite any plaintext rows in the sensitive tables as encrypted values,
	 * in a single transaction. Idempotent: rows already carrying the 'enc1:'
	 * prefix are skipped, so reopening an already-encrypted database is a no-op.
	 * Rewriting any row marks a scrub pending (see _scrubMigratedPlaintext).
	 *
	 * Every open with a key runs this, so SQL picks the candidates: a row comes
	 * back only when one of its columns is not NULL and does not start with
	 * the prefix. An encrypted database then selects nothing, rather than
	 * reading every sensitive value into JS to skip it. The filter keeps every
	 * row the per-column check below would rewrite: substr() reads an INTEGER
	 * or REAL as its text, which never starts with the prefix, and a BLOB as
	 * bytes, which never equal TEXT, so such rows still come back, and that
	 * check still decides.
	 */
	private _encryptExistingData(): void {
		const key = this.encryptionKey;
		if (!key) return;
		this.db.transaction(() => {
			let rewritten = false;
			for (const { table, pk, columns } of SqliteStorage.ENCRYPTED_COLUMNS) {
				const plaintext = columns.map(
					(col) => `(${col} IS NOT NULL AND substr(${col}, 1, ?) IS NOT ?)`
				);
				const rows = this.db
					.prepare(
						`SELECT ${pk}, ${columns.join(', ')} FROM ${table} ` +
							`WHERE ${plaintext.join(' OR ')}`
					)
					.all(
						...columns.flatMap(() => [ENC_PREFIX.length, ENC_PREFIX])
					) as Array<Record<string, unknown>>;
				for (const row of rows) {
					const updates: string[] = [];
					const params: unknown[] = [];
					for (const col of columns) {
						const raw = row[col];
						if (raw === null || raw === undefined) continue;
						// channel_key_indices stores integers; encrypt their string form
						const text = typeof raw === 'string' ? raw : String(raw);
						if (isEncryptedValue(text)) continue;
						updates.push(`${col} = ?`);
						params.push(encryptValue(key, text));
					}
					if (updates.length === 0) continue;
					params.push(row[pk]);
					this.db
						.prepare(
							`UPDATE ${table} SET ${updates.join(', ')} WHERE ${pk} = ?`
						)
						.run(...params);
					rewritten = true;
				}
			}
			// Committed with the rewrite, so a crash before the scrub still
			// leaves it pending for the next open.
			if (rewritten) {
				this.db.exec(
					'INSERT OR IGNORE INTO encryption_scrub_pending (id) VALUES (1)'
				);
			}
		})();
	}

	/**
	 * Remove the plaintext an encryption pass replaced, if a scrub is pending.
	 * UPDATE leaves the old plaintext in freed pages. secure_delete would
	 * clear only what the pass frees, not free pages left by earlier
	 * plaintext writes, so VACUUM rebuilds the file. The checkpoint then
	 * copies it from the WAL over the old pages and empties the WAL. A full
	 * disk can fail the VACUUM and a reader on another connection can hold
	 * the checkpoint back. Neither should stop the open, so the marker stays
	 * and the next open tries again.
	 */
	private _scrubMigratedPlaintext(): void {
		const pending = this.db
			.prepare('SELECT 1 FROM encryption_scrub_pending')
			.get();
		if (!pending) return;
		try {
			this.db.exec('VACUUM');
		} catch {
			return;
		}
		const [{ busy }] = this.db.pragma('wal_checkpoint(TRUNCATE)') as Array<{
			busy: number;
		}>;
		if (busy === 0) this.db.exec('DELETE FROM encryption_scrub_pending');
	}

	/**
	 * Set a payment row's lookup columns where they are missing: every row
	 * from before schema 16 or 17, and any an older release wrote since.
	 * With a key, a plaintext row is filled again as well: it was written
	 * without the key, so its metadata tags are under the fixed one, and the
	 * encryption pass after this rewrites it, so that happens once. A row
	 * that cannot be decoded keeps NULL, which leaves it out of
	 * paymentsNewestFirst as the loadAll* readers skip it, and is tried
	 * again on the next open.
	 */
	private _fillPaymentLookupColumns(): void {
		const stale = ['created_at IS NULL', 'status IS NULL'];
		const params: unknown[] = [];
		if (this.encryptionKey) {
			stale.push('substr(payment_json, 1, ?) IS NOT ?');
			params.push(ENC_PREFIX.length, ENC_PREFIX);
		}
		const rows = this.db
			.prepare(
				'SELECT payment_hash, payment_json FROM payments ' +
					`WHERE ${stale.join(' OR ')}`
			)
			.all(...params) as Array<{ payment_hash: string; payment_json: string }>;
		if (rows.length === 0) return;
		const update = this.db.prepare(
			'UPDATE payments SET created_at = ?, status = ?, direction = ?, ' +
				'metadata_tags = ? WHERE payment_hash = ?'
		);
		this.db.transaction(() => {
			for (const row of rows) {
				let payment: IPaymentInfo;
				try {
					payment = deserializePaymentInfo(
						JSON.parse(this._dec(row.payment_json))
					);
				} catch (err) {
					// Without the key no other row decodes either.
					if (err instanceof StorageEncryptedError) return;
					continue;
				}
				// A row whose timestamp is not a number is left as one that
				// cannot be decoded; binding it would throw out of open().
				const createdAt: unknown = payment.createdAt;
				if (typeof createdAt !== 'number' || !Number.isFinite(createdAt)) {
					continue;
				}
				update.run(...this._paymentLookupColumns(payment), row.payment_hash);
			}
		})();
	}

	/**
	 * The plaintext columns a payment row is found by: created_at, status,
	 * direction (ITSELF for a payment of the node to itself, which is neither
	 * sent nor received) and metadata_tags. A status or direction that is not text
	 * (only a damaged row holds one) is stored as NULL, as binding it would
	 * throw.
	 */
	private _paymentLookupColumns(
		payment: IPaymentInfo
	): [number, string | null, string | null, string | null] {
		const text = (value: unknown): string | null =>
			typeof value === 'string' ? value : null;
		return [
			payment.createdAt,
			text(payment.status),
			text(payment.itself ? 'ITSELF' : payment.direction),
			this._metadataTags(payment.metadata)
		];
	}

	/**
	 * A tag for each metadata key, and for each key with its value, space
	 * separated. Tags are keyed HMACs, so a stolen file shows which payments
	 * share a label but not what the label says.
	 */
	private _metadataTags(metadata: unknown): string | null {
		if (!metadata || typeof metadata !== 'object') return null;
		const tags: string[] = [];
		for (const [key, value] of Object.entries(metadata)) {
			tags.push(this._metadataTag(key));
			if (typeof value === 'string') tags.push(this._metadataTag(key, value));
		}
		return tags.length > 0 ? tags.join(' ') : null;
	}

	private _metadataTag(key: string, value?: string): string {
		return hmacSha256(
			this.metadataTagKey,
			Buffer.from(JSON.stringify(value === undefined ? [key] : [key, value]))
		)
			.toString('hex')
			.slice(0, METADATA_TAG_HEX);
	}

	private _createTables(): void {
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS channels (
				channel_id TEXT PRIMARY KEY,
				state_json TEXT NOT NULL,
				peer_pubkey TEXT NOT NULL
			);

			-- The HTLCs of each remote commitment a channel signed, which a
			-- penalty needs once they leave the live state. Kept out of the
			-- channel row, so a save writes only the commitments it adds.
			CREATE TABLE IF NOT EXISTS revoked_htlc_snapshots (
				channel_id TEXT NOT NULL,
				commitment_number TEXT NOT NULL,
				htlcs_json TEXT NOT NULL,
				PRIMARY KEY (channel_id, commitment_number)
			);

			-- The asset side of each revoked commitment of the peer on an asset
			-- channel (issue #2093), which a penalty needs. Empty on a node
			-- without asset channels.
			CREATE TABLE IF NOT EXISTS auxiliary_revoked_commitments (
				channel_id TEXT NOT NULL,
				commitment_number TEXT NOT NULL,
				view_json TEXT NOT NULL,
				PRIMARY KEY (channel_id, commitment_number)
			);

			-- The txids of the peer's commitments that this side signed, by the
			-- funding they spend (peer-commitment-txids.ts). One of them that
			-- was never sent tells nothing, so they are not encrypted.
			CREATE TABLE IF NOT EXISTS peer_commitment_txids (
				channel_id TEXT NOT NULL,
				funding TEXT NOT NULL,
				chunk INTEGER NOT NULL,
				txids BLOB NOT NULL,
				PRIMARY KEY (channel_id, funding, chunk)
			);

			CREATE TABLE IF NOT EXISTS ffor_vouchers (
				id TEXT PRIMARY KEY,
				record_json TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS composite_splices (
				id TEXT PRIMARY KEY,
				record_json TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS payments (
				payment_hash TEXT PRIMARY KEY,
				payment_json TEXT NOT NULL
			);

			CREATE TABLE IF NOT EXISTS preimages (
				payment_hash TEXT PRIMARY KEY,
				preimage TEXT NOT NULL
			);

			CREATE TABLE IF NOT EXISTS scid_mappings (
				scid_hex TEXT PRIMARY KEY,
				channel_id TEXT NOT NULL
			);

			CREATE TABLE IF NOT EXISTS htlc_payment_map (
				htlc_key TEXT PRIMARY KEY,
				payment_hash_hex TEXT NOT NULL
			);

			CREATE TABLE IF NOT EXISTS forwarded_htlcs (
				out_key TEXT PRIMARY KEY,
				in_channel_id TEXT NOT NULL,
				in_htlc_id TEXT NOT NULL
			);

			CREATE TABLE IF NOT EXISTS chain_monitors (
				channel_id TEXT PRIMARY KEY,
				state_json TEXT NOT NULL
			);

			CREATE TABLE IF NOT EXISTS gossip_channels (
				scid_hex TEXT PRIMARY KEY,
				channel_json TEXT NOT NULL
			);

			CREATE TABLE IF NOT EXISTS gossip_nodes (
				node_id_hex TEXT PRIMARY KEY,
				node_json TEXT NOT NULL
			);

			CREATE TABLE IF NOT EXISTS payment_secrets (
				payment_hash_hex TEXT PRIMARY KEY,
				secret TEXT NOT NULL
			);

			CREATE TABLE IF NOT EXISTS invoices (
				payment_hash_hex TEXT PRIMARY KEY,
				invoice_json TEXT NOT NULL
			);

			CREATE TABLE IF NOT EXISTS mission_control (
				id INTEGER PRIMARY KEY CHECK (id = 1),
				data_json TEXT NOT NULL
			);

			CREATE TABLE IF NOT EXISTS peer_addresses (
				pubkey TEXT PRIMARY KEY,
				host TEXT NOT NULL,
				port INTEGER NOT NULL,
				last_connected INTEGER NOT NULL DEFAULT 0
			);

			CREATE TABLE IF NOT EXISTS announced_peer_addresses (
				pubkey TEXT PRIMARY KEY,
				announcement_timestamp INTEGER NOT NULL,
				addresses_json TEXT NOT NULL
			);

			CREATE TABLE IF NOT EXISTS channel_key_indices (
				channel_id TEXT PRIMARY KEY,
				channel_index INTEGER NOT NULL
			);

			CREATE TABLE IF NOT EXISTS schema_version (
				version INTEGER PRIMARY KEY
			);

			CREATE TABLE IF NOT EXISTS offers (
				offer_id TEXT PRIMARY KEY,
				encoded TEXT NOT NULL,
				path_id TEXT,
				created_at INTEGER NOT NULL,
				async_hold INTEGER NOT NULL DEFAULT 0
			);

			CREATE TABLE IF NOT EXISTS invoice_path_ids (
				payment_hash_hex TEXT PRIMARY KEY,
				path_id TEXT NOT NULL
			);

			CREATE TABLE IF NOT EXISTS recovery_outbox (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				peer_pubkey TEXT NOT NULL,
				channel_id TEXT,
				message_type INTEGER NOT NULL,
				wire_message TEXT NOT NULL,
				disposition TEXT NOT NULL,
				frame_sequence INTEGER,
				created_at INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_recovery_outbox_channel
				ON recovery_outbox(channel_id, id);

			CREATE TABLE IF NOT EXISTS recovery_frames (
				sequence INTEGER PRIMARY KEY,
				writer_epoch INTEGER NOT NULL,
				frame_hash BLOB NOT NULL,
				previous_hash BLOB NOT NULL,
				ciphertext BLOB NOT NULL,
				created_at INTEGER NOT NULL
			);
			-- Frames are APPEND-ONLY at the storage layer: nothing in the
			-- protocol ever rewrites a stored frame (compaction deletes below
			-- the base, appends insert), so an UPDATE is always tampering or
			-- corruption and is refused where it happens instead of surfacing
			-- as an unverifiable chain later.
			CREATE TRIGGER IF NOT EXISTS recovery_frames_append_only
				BEFORE UPDATE ON recovery_frames
			BEGIN
				SELECT RAISE(ABORT, 'recovery_frames is append-only');
			END;

			CREATE TABLE IF NOT EXISTS recovery_meta (
				key TEXT PRIMARY KEY,
				value TEXT NOT NULL
			);

			CREATE TABLE IF NOT EXISTS metadata (
				key TEXT PRIMARY KEY,
				value TEXT NOT NULL
			);

			CREATE TABLE IF NOT EXISTS htlc_shared_secrets (
				key TEXT PRIMARY KEY,
				secret TEXT NOT NULL
			);

			CREATE TABLE IF NOT EXISTS action_log (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				category TEXT NOT NULL,
				action TEXT NOT NULL,
				timestamp INTEGER NOT NULL,
				data TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_action_log_timestamp ON action_log(timestamp);
			CREATE INDEX IF NOT EXISTS idx_action_log_category ON action_log(category);

			CREATE TABLE IF NOT EXISTS webhooks (
				id TEXT PRIMARY KEY,
				url TEXT NOT NULL,
				events TEXT NOT NULL,
				secret_hash TEXT,
				created_at INTEGER NOT NULL
			);

			CREATE TABLE IF NOT EXISTS payment_queue (
				id TEXT PRIMARY KEY,
				bolt11 TEXT NOT NULL,
				priority INTEGER NOT NULL,
				status TEXT NOT NULL,
				amount_sats INTEGER,
				max_fee_sats INTEGER,
				metadata TEXT,
				error TEXT,
				created_at INTEGER NOT NULL,
				completed_at INTEGER
			);
			-- A start reads the active rows and the newest finished ones,
			-- however long the history (issue #1866).
			CREATE INDEX IF NOT EXISTS idx_payment_queue_status ON payment_queue(status);
			CREATE INDEX IF NOT EXISTS idx_payment_queue_finished
				ON payment_queue(COALESCE(completed_at, created_at), id);

			CREATE TABLE IF NOT EXISTS channel_policies (
				channel_id TEXT PRIMARY KEY,
				policy_json TEXT NOT NULL
			);

			CREATE TABLE IF NOT EXISTS peer_storage_blobs (
				peer_pubkey TEXT PRIMARY KEY,
				blob TEXT NOT NULL,
				received_at INTEGER NOT NULL
			);

			CREATE TABLE IF NOT EXISTS forwarding_events (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				settled_at INTEGER NOT NULL,
				in_channel_id TEXT NOT NULL,
				out_channel_id TEXT NOT NULL,
				in_scid TEXT,
				out_scid TEXT,
				amount_in_msat TEXT NOT NULL,
				amount_out_msat TEXT NOT NULL,
				fee_msat TEXT NOT NULL,
				auxiliary_json TEXT
			);
			CREATE INDEX IF NOT EXISTS idx_forwarding_events_settled_at ON forwarding_events(settled_at);

			CREATE TABLE IF NOT EXISTS watchtower_sessions (
				session_id TEXT PRIMARY KEY,
				tower_uri TEXT NOT NULL,
				tower_pubkey TEXT NOT NULL,
				session_key TEXT NOT NULL,
				blob_type INTEGER NOT NULL,
				max_updates INTEGER NOT NULL,
				sweep_fee_rate TEXT NOT NULL,
				seq_num INTEGER NOT NULL,
				last_applied INTEGER NOT NULL,
				created_at INTEGER NOT NULL,
				dials_with_session_key INTEGER NOT NULL DEFAULT 0
			);
			CREATE INDEX IF NOT EXISTS idx_watchtower_sessions_tower ON watchtower_sessions(tower_uri);

			CREATE TABLE IF NOT EXISTS watchtower_updates (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				tower_uri TEXT NOT NULL,
				channel_id TEXT NOT NULL,
				hint TEXT NOT NULL,
				encrypted_blob TEXT NOT NULL,
				seq_num INTEGER NOT NULL,
				acked INTEGER NOT NULL,
				created_at INTEGER NOT NULL,
				blob_type INTEGER NOT NULL DEFAULT 2
			);
			CREATE INDEX IF NOT EXISTS idx_watchtower_updates_pending ON watchtower_updates(tower_uri, acked);

			CREATE TABLE IF NOT EXISTS wallet_data (
				key TEXT PRIMARY KEY,
				value TEXT NOT NULL
			);

			-- One row while freed pages or the WAL may still hold plaintext
			-- the encryption pass replaced (see _scrubMigratedPlaintext).
			CREATE TABLE IF NOT EXISTS encryption_scrub_pending (
				id INTEGER PRIMARY KEY
			);
		`);

		// Run migrations
		this._runMigrations();
		this._checkRequiredColumns();
	}

	/**
	 * CREATE TABLE IF NOT EXISTS never adds a column to a table an older
	 * release created, so a column only a migration adds is missing for good
	 * once that migration is recorded without it.
	 */
	private _checkRequiredColumns(): void {
		const missing: string[] = [];
		for (const [table, required] of Object.entries(
			SqliteStorage.REQUIRED_COLUMNS
		)) {
			const present = columnNames(this.db, table);
			for (const column of required) {
				const expected =
					table === 'channels' && column === 'state_json'
						? this.channelStateColumn
						: column;
				if (!present.has(expected)) missing.push(`${table}.${expected}`);
			}
		}
		if (missing.length > 0) {
			throw new Error(
				`SQLite database at schema version ${this.getSchemaVersion()} ` +
					`is missing ${missing.join(', ')}; refusing to open it`
			);
		}
	}

	// ─── Channels ───

	saveChannel(id: string, state: IChannelState, peerPubkey: string): void {
		const json = JSON.stringify(
			channelRowToStore(serializeChannelState(state, { htlcHistory: 'none' }))
		);
		const history = unsavedRevokedHtlcSnapshots(state, this);
		const revokedViews = auxiliaryRevokedViewsToStore(state);
		// The size of the store of revoked views, where a host has asked for
		// it, is kept current by what this write adds. A write inside a
		// transaction of the caller may yet be rolled back, so there the
		// size is let go and counted again when it is next asked for.
		let sized = revokedViews ? this._auxiliaryRevokedSizes.get(id) : undefined;
		if (sized && this.db.inTransaction) {
			this._auxiliaryRevokedSizes.delete(id);
			sized = undefined;
		}
		let addedRows = 0;
		let addedBytes = 0;
		this.db.transaction(() => {
			if (this.walletIdentity) this.assertNoFinalOpeningConflict(id, state);
			this._stmt(
				`INSERT OR REPLACE INTO channels (channel_id, ${this.channelStateColumn}, peer_pubkey) VALUES (?, ?, ?)`
			).run(id, this._enc(json), peerPubkey);
			this.peerCommitmentTxids.add(id, state);
			if (revokedViews) {
				const keep = this._stmt(
					'INSERT OR REPLACE INTO auxiliary_revoked_commitments ' +
						'(channel_id, commitment_number, view_json) VALUES (?, ?, ?)'
				);
				const present = this._stmt(
					'SELECT LENGTH(CAST(view_json AS BLOB)) AS bytes ' +
						'FROM auxiliary_revoked_commitments ' +
						'WHERE channel_id = ? AND commitment_number = ?'
				);
				for (const [commitmentNumber, view] of revokedViews) {
					const value = this._enc(serializeAuxiliaryCommitmentView(view));
					if (sized) {
						const replaced = present.get(id, commitmentNumber.toString()) as
							| { bytes: number }
							| undefined;
						addedRows += replaced ? 0 : 1;
						addedBytes += Buffer.byteLength(value) - (replaced?.bytes ?? 0);
					}
					keep.run(id, commitmentNumber.toString(), value);
				}
			}
			if (!history?.size) return;
			const insert = this._stmt(
				'INSERT OR REPLACE INTO revoked_htlc_snapshots ' +
					'(channel_id, commitment_number, htlcs_json) VALUES (?, ?, ?)'
			);
			for (const [commitmentNumber, entries] of history) {
				if (entries.length === 0) continue;
				insert.run(
					id,
					commitmentNumber,
					this._enc(JSON.stringify(serializeHtlcSnapshotEntries(entries)))
				);
			}
		})();
		if (sized) {
			sized.rows += addedRows;
			sized.bytes += addedBytes;
		}
	}

	/** The size of the store of revoked views of each channel a host asked about. */
	private _auxiliaryRevokedSizes = new Map<
		string,
		{ rows: number; bytes: number }
	>();

	/**
	 * The rows and the bytes of the store of revoked views of one channel.
	 * The table is counted the first time a channel is asked about; from
	 * then on each write of a view keeps the answer current, so asking
	 * costs nothing however large the store has grown.
	 */
	auxiliaryRevokedCommitmentsSize(channelId: string): {
		rows: number;
		bytes: number;
	} {
		let size = this._auxiliaryRevokedSizes.get(channelId);
		if (!size) {
			const counted = this._stmt(
				'SELECT COUNT(*) AS n, ' +
					'COALESCE(SUM(LENGTH(CAST(view_json AS BLOB))), 0) AS bytes ' +
					'FROM auxiliary_revoked_commitments WHERE channel_id = ?'
			).get(channelId) as { n: number; bytes: number };
			size = { rows: counted.n, bytes: counted.bytes };
			// What is counted inside a transaction may yet be rolled back.
			if (!this.db.inTransaction) {
				this._auxiliaryRevokedSizes.set(channelId, size);
			}
		}
		return { rows: size.rows, bytes: size.bytes };
	}

	loadAuxiliaryRevokedCommitment(
		channelId: string,
		commitmentNumber: bigint
	): IAuxiliaryCommitmentData | null {
		const row = this._stmt(
			'SELECT view_json FROM auxiliary_revoked_commitments ' +
				'WHERE channel_id = ? AND commitment_number = ?'
		).get(channelId, commitmentNumber.toString()) as
			| { view_json: string }
			| undefined;
		return row
			? deserializeAuxiliaryCommitmentView(this._dec(row.view_json))
			: null;
	}

	private readonly peerCommitmentTxids = new PeerCommitmentTxids((sql) =>
		this._stmt(sql)
	);

	loadPeerCommitmentTxids(channelId: string, funding: string): Buffer {
		return this.peerCommitmentTxids.load(channelId, funding);
	}

	deletePeerCommitmentTxids(channelId: string, funding: string): void {
		this.peerCommitmentTxids.delete(channelId, funding);
	}

	revokedHtlcSnapshotStore(): object {
		// Through a wrapper such as the CLI's node storage view this still
		// returns the instance, which is what saveChannel marks against.
		return this;
	}

	private _decodeChannelJson(value: string): unknown {
		const text = this.walletIdentity
			? decryptValue(this.encryptionKey!, value)
			: this._dec(value);
		return JSON.parse(text);
	}

	loadChannel(id: string): { state: IChannelState; peerPubkey: string } | null {
		const row = this._stmt(
			`SELECT ${this.channelStateColumn} AS state_json, peer_pubkey FROM channels WHERE channel_id = ?`
		).get(id) as { state_json: string; peer_pubkey: string } | undefined;
		if (!row) return null;
		const state = deserializeChannelState(
			channelRowFromStore(this._decodeChannelJson(row.state_json))
		);
		const history = this._readRevokedHtlcSnapshots(
			this._stmt(
				'SELECT channel_id, commitment_number, htlcs_json ' +
					'FROM revoked_htlc_snapshots WHERE channel_id = ? ' +
					'ORDER BY length(commitment_number), commitment_number'
			).all(id) as IRevokedHtlcSnapshotRow[]
		);
		this._attachRevokedHtlcSnapshots(state, history.get(id));
		return { state, peerPubkey: row.peer_pubkey };
	}

	loadAllChannels(): Array<{
		channelId: string;
		state: IChannelState;
		peerPubkey: string;
	}> {
		const rows = this._stmt(
			`SELECT channel_id, ${this.channelStateColumn} AS state_json, peer_pubkey FROM channels`
		).all() as Array<{
			channel_id: string;
			state_json: string;
			peer_pubkey: string;
		}>;
		const history = this._readRevokedHtlcSnapshots(
			this._stmt(
				'SELECT channel_id, commitment_number, htlcs_json ' +
					'FROM revoked_htlc_snapshots ' +
					'ORDER BY channel_id, length(commitment_number), commitment_number'
			).all() as IRevokedHtlcSnapshotRow[]
		);
		const results: Array<{
			channelId: string;
			state: IChannelState;
			peerPubkey: string;
		}> = [];
		const unreadableAssetChannels: string[] = [];
		for (const row of rows) {
			let parsed: unknown;
			try {
				parsed = this._decodeChannelJson(row.state_json);
				const state = deserializeChannelState(channelRowFromStore(parsed));
				if (this.walletIdentity)
					this.assertNoFinalOpeningConflict(row.channel_id, state);
				this._attachRevokedHtlcSnapshots(state, history.get(row.channel_id));
				results.push({
					channelId: row.channel_id,
					state,
					peerPubkey: row.peer_pubkey
				});
			} catch (err) {
				if (
					this.walletIdentity ||
					err instanceof UnsupportedCommitmentProfileError
				)
					throw err;
				// An asset channel row that parses but does not decode is
				// remembered by id before it is skipped: startup refuses to
				// run without it (see unreadableAssetChannelIds).
				if (serializedChannelCarriesAssetState(parsed)) {
					unreadableAssetChannels.push(row.channel_id);
				}
				// Skip corrupted row — node still starts with remaining data
				this.reportCorruptRow(err);
			}
		}
		this.unreadableAssetChannels = unreadableAssetChannels;
		return results;
	}

	/**
	 * Decode snapshot rows, grouped by channel. A row that does not decode is
	 * skipped and counted, as a channel row is, so recovery-critical readers
	 * refuse rather than carry a history with a hole in it.
	 */
	private _readRevokedHtlcSnapshots(
		rows: IRevokedHtlcSnapshotRow[]
	): Map<string, Map<string, IHtlcSnapshotEntry[]>> {
		const byChannel = new Map<string, Map<string, IHtlcSnapshotEntry[]>>();
		for (const row of rows) {
			let entries: IHtlcSnapshotEntry[];
			try {
				entries = deserializeHtlcSnapshotEntries(
					JSON.parse(this._dec(row.htlcs_json))
				);
			} catch (err) {
				this.reportCorruptRow(err);
				continue;
			}
			let history = byChannel.get(row.channel_id);
			if (!history) {
				history = new Map();
				byChannel.set(row.channel_id, history);
			}
			history.set(row.commitment_number, entries);
		}
		return byChannel;
	}

	/**
	 * Give a loaded channel its stored snapshots. A row the 18->19 migration
	 * could not read still carries its own, which attaching keeps.
	 */
	private _attachRevokedHtlcSnapshots(
		state: IChannelState,
		stored: Map<string, IHtlcSnapshotEntry[]> | undefined
	): void {
		attachStoredRevokedHtlcSnapshots(
			state,
			stored,
			this,
			!this.db.inTransaction
		);
	}

	deleteChannel(id: string): void {
		if (
			this.walletIdentity &&
			this._stmt(
				'SELECT 1 FROM final_opening_candidates WHERE channel_id = ?'
			).get(id)
		)
			throw new Error('Channel belongs to a reserved final opening');
		// Drop the channel's retained outbound bytes and HTLC snapshots with
		// it: retransmission and penalties both need the channel row too.
		this.db.transaction(() => {
			this._stmt('DELETE FROM channels WHERE channel_id = ?').run(id);
			this._stmt('DELETE FROM revoked_htlc_snapshots WHERE channel_id = ?').run(
				id
			);
			this._stmt(
				'DELETE FROM auxiliary_revoked_commitments WHERE channel_id = ?'
			).run(id);
			this.peerCommitmentTxids.delete(id);
			this._stmt('DELETE FROM recovery_outbox WHERE channel_id = ?').run(id);
		})();
		this._auxiliaryRevokedSizes.delete(id);
	}

	// ─── Composite splice records (issue #1922) ───

	saveCompositeSplice(record: ICompositeSpliceRecord): void {
		const valid = validateCompositeSpliceRecord(record);
		this._stmt(
			'INSERT OR REPLACE INTO composite_splices (id, record_json) VALUES (?, ?)'
		).run(valid.id, this._enc(JSON.stringify(valid)));
	}

	loadCompositeSplice(id: string): ICompositeSpliceRecord | null {
		const row = this._stmt(
			'SELECT record_json FROM composite_splices WHERE id = ?'
		).get(id) as { record_json: string } | undefined;
		if (!row) return null;
		const record = validateCompositeSpliceRecord(
			JSON.parse(this._dec(row.record_json))
		);
		if (record.id !== id) throw new Error('Composite splice row key mismatch');
		return record;
	}

	loadAllCompositeSplices(): ICompositeSpliceRecord[] {
		const rows = this._stmt(
			'SELECT id, record_json FROM composite_splices ORDER BY id'
		).all() as { id: string; record_json: string }[];
		return rows.map((row) => {
			const record = validateCompositeSpliceRecord(
				JSON.parse(this._dec(row.record_json))
			);
			if (record.id !== row.id)
				throw new Error('Composite splice row key mismatch');
			return record;
		});
	}

	deleteCompositeSplice(id: string): void {
		this._stmt('DELETE FROM composite_splices WHERE id = ?').run(id);
	}

	saveFforVoucher(record: IFforVoucherArchive): void {
		const id = fforVoucherArchiveId(record);
		const merged = mergeFforVoucherArchive(this.loadFforVoucher(id), record);
		this._stmt(
			'INSERT OR REPLACE INTO ffor_vouchers (id, record_json) VALUES (?, ?)'
		).run(id, this._enc(JSON.stringify(merged)));
	}

	loadFforVoucher(id: string): IFforVoucherArchive | null {
		const row = this._stmt(
			'SELECT record_json FROM ffor_vouchers WHERE id = ?'
		).get(id) as { record_json: string } | undefined;
		if (!row) return null;
		const record = validateFforVoucherArchive(
			JSON.parse(this._dec(row.record_json))
		);
		if (fforVoucherArchiveId(record) !== id)
			throw new Error('FFOR archive row key mismatch');
		return record;
	}

	loadAllFforVouchers(): IFforVoucherArchive[] {
		const rows = this._stmt(
			'SELECT id, record_json FROM ffor_vouchers ORDER BY id'
		).all() as { id: string; record_json: string }[];
		return rows.map((row) => {
			const record = validateFforVoucherArchive(
				JSON.parse(this._dec(row.record_json))
			);
			if (fforVoucherArchiveId(record) !== row.id)
				throw new Error('FFOR archive row key mismatch');
			return record;
		});
	}

	// ─── Payments ───

	savePayment(paymentHash: string, payment: IPaymentInfo): void {
		const serialized = serializePaymentInfo(payment);
		const json = JSON.stringify(serialized);
		this._stmt(
			'INSERT OR REPLACE INTO payments (payment_hash, payment_json, ' +
				'created_at, status, direction, metadata_tags) ' +
				'VALUES (?, ?, ?, ?, ?, ?)'
		).run(paymentHash, this._enc(json), ...this._paymentLookupColumns(payment));
	}

	loadPayment(paymentHash: string): IPaymentInfo | null {
		const row = this._stmt(
			'SELECT payment_json FROM payments WHERE payment_hash = ?'
		).get(paymentHash) as { payment_json: string } | undefined;
		if (!row) return null;
		return deserializePaymentInfo(JSON.parse(this._dec(row.payment_json)));
	}

	loadAllPayments(): Array<{ paymentHash: string; payment: IPaymentInfo }> {
		const results: Array<{ paymentHash: string; payment: IPaymentInfo }> = [];
		for (const row of this._rowsInBatches<{
			payment_hash: string;
			payment_json: string;
		}>('payments', 'payment_hash, payment_json')) {
			try {
				results.push({
					paymentHash: row.payment_hash,
					payment: deserializePaymentInfo(
						JSON.parse(this._dec(row.payment_json))
					)
				});
			} catch (err) {
				// Skip corrupted row
				this.reportCorruptRow(err);
			}
		}
		return results;
	}

	/**
	 * Every payment row, newest first by created_at then payment_hash, read
	 * from the index a batch of keys at a time. Nothing is decrypted until a
	 * ref's load() is called, so a reader that stops at a page, or skips
	 * rows to reach it, pays only for the rows it loads (issue #1403). A
	 * match is tested on the lookup columns during the same walk, so rows it
	 * leaves out are not decrypted either (issue #1459). A row that cannot be
	 * decoded loads as null and is reported as the loadAll* readers report
	 * one.
	 */
	*paymentsNewestFirst(
		since?: number,
		match: IPaymentRowMatch = {}
	): Generator<IStoredPaymentRef> {
		const load = (paymentHash: string): IPaymentInfo | null => {
			const row = this._stmt(
				'SELECT payment_json FROM payments WHERE payment_hash = ?'
			).get(paymentHash) as { payment_json: string } | undefined;
			if (!row) return null;
			try {
				return deserializePaymentInfo(JSON.parse(this._dec(row.payment_json)));
			} catch (err) {
				this.reportCorruptRow(err);
				return null;
			}
		};
		const matching = ['created_at IS NOT NULL'];
		const matchParams: unknown[] = [];
		if (since !== undefined) {
			matching.push('created_at >= ?');
			matchParams.push(since);
		}
		if (match.status !== undefined) {
			matching.push('status = ?');
			matchParams.push(match.status);
		}
		if (match.direction !== undefined) {
			matching.push('direction = ?');
			matchParams.push(match.direction);
		}
		if (match.metadata) {
			// Tags are fixed-length hex between spaces, so a substring the
			// length of one tag can only be a whole tag.
			matching.push('instr(metadata_tags, ?) > 0');
			matchParams.push(
				this._metadataTag(match.metadata.key, match.metadata.value)
			);
		}
		let after: [number, string] | undefined;
		for (;;) {
			const where = [...matching];
			const params = [...matchParams];
			if (after) {
				where.push('(created_at, payment_hash) < (?, ?)');
				params.push(...after);
			}
			const rows = this.db
				.prepare(
					'SELECT payment_hash, created_at FROM payments ' +
						`WHERE ${where.join(' AND ')} ` +
						'ORDER BY created_at DESC, payment_hash DESC LIMIT ?'
				)
				.all(...params, PAYMENT_KEY_BATCH) as Array<{
				payment_hash: string;
				created_at: number;
			}>;
			for (const row of rows) {
				yield {
					paymentHash: row.payment_hash,
					createdAt: row.created_at,
					load: (): IPaymentInfo | null => load(row.payment_hash)
				};
			}
			if (rows.length < PAYMENT_KEY_BATCH) return;
			const last = rows[rows.length - 1];
			after = [last.created_at, last.payment_hash];
		}
	}

	/**
	 * The hashes of the payment rows with this status and direction (or one of
	 * these), read from the lookup columns alone, so no row is decrypted
	 * (issue #1675).
	 * A row that cannot be decoded holds NULL there and is left out, as the
	 * loadAll* readers skip it.
	 */
	paymentHashesWith(match: {
		status: string;
		direction: string | readonly string[];
	}): Set<string> {
		const directions = [match.direction].flat();
		const hashes = this._stmt(
			'SELECT payment_hash FROM payments WHERE status = ? AND direction IN ' +
				`(${directions.map(() => '?').join(', ')})`
		)
			.pluck()
			.all(match.status, ...directions) as string[];
		return new Set(hashes);
	}

	deletePayment(paymentHash: string): void {
		this._stmt('DELETE FROM payments WHERE payment_hash = ?').run(paymentHash);
	}

	// ─── Preimages ───

	savePreimage(paymentHash: string, preimage: Buffer): void {
		this._stmt(
			'INSERT OR REPLACE INTO preimages (payment_hash, preimage) VALUES (?, ?)'
		).run(paymentHash, this._enc(preimage.toString('hex')));
	}

	loadPreimage(paymentHash: string): Buffer | null {
		const row = this._stmt(
			'SELECT preimage FROM preimages WHERE payment_hash = ?'
		).get(paymentHash) as { preimage: string } | undefined;
		if (!row) return null;
		return Buffer.from(this._dec(row.preimage), 'hex');
	}

	loadAllPreimages(): Array<{ paymentHash: string; preimage: Buffer }> {
		const results: Array<{ paymentHash: string; preimage: Buffer }> = [];
		for (const row of this._rowsInBatches<{
			payment_hash: string;
			preimage: string;
		}>('preimages', 'payment_hash, preimage')) {
			try {
				results.push({
					paymentHash: row.payment_hash,
					preimage: this._hexColumn(
						this._dec(row.preimage),
						`preimage row ${row.payment_hash}`
					)
				});
			} catch (err) {
				// Skip corrupted row
				this.reportCorruptRow(err);
			}
		}
		return results;
	}

	deletePreimage(paymentHash: string): void {
		this._stmt('DELETE FROM preimages WHERE payment_hash = ?').run(paymentHash);
	}

	// ─── SCID Mappings ───

	saveScidMapping(scidHex: string, channelId: Buffer): void {
		this._stmt(
			'INSERT OR REPLACE INTO scid_mappings (scid_hex, channel_id) VALUES (?, ?)'
		).run(scidHex, channelId.toString('hex'));
	}

	loadAllScidMappings(): Array<{ scidHex: string; channelId: Buffer }> {
		const rows = this._stmt(
			'SELECT scid_hex, channel_id FROM scid_mappings'
		).all() as Array<{ scid_hex: string; channel_id: string }>;
		const results: Array<{ scidHex: string; channelId: Buffer }> = [];
		for (const row of rows) {
			try {
				results.push({
					scidHex: row.scid_hex,
					channelId: this._hexColumn(
						row.channel_id,
						`scid mapping row ${row.scid_hex}`
					)
				});
			} catch (err) {
				// Skip corrupted row
				this.reportCorruptRow(err);
			}
		}
		return results;
	}

	// ─── HTLC Payment Map ───

	saveHtlcPaymentMapping(key: string, paymentHashHex: string): void {
		this._stmt(
			'INSERT OR REPLACE INTO htlc_payment_map (htlc_key, payment_hash_hex) VALUES (?, ?)'
		).run(key, this._enc(paymentHashHex));
	}

	loadAllHtlcPaymentMappings(): Array<{ key: string; paymentHashHex: string }> {
		const results: Array<{ key: string; paymentHashHex: string }> = [];
		for (const row of this._rowsInBatches<{
			htlc_key: string;
			payment_hash_hex: string;
		}>('htlc_payment_map', 'htlc_key, payment_hash_hex')) {
			try {
				results.push({
					key: row.htlc_key,
					paymentHashHex: this._dec(row.payment_hash_hex)
				});
			} catch (err) {
				// Skip corrupted row
				this.reportCorruptRow(err);
			}
		}
		return results;
	}

	deleteHtlcPaymentMapping(key: string): void {
		this._stmt('DELETE FROM htlc_payment_map WHERE htlc_key = ?').run(key);
	}

	// ─── Forwarded HTLCs ───

	saveForwardedHtlc(
		outKey: string,
		inChannelId: Buffer,
		inHtlcId: bigint
	): void {
		this._stmt(
			'INSERT OR REPLACE INTO forwarded_htlcs (out_key, in_channel_id, in_htlc_id) VALUES (?, ?, ?)'
		).run(
			outKey,
			this._enc(inChannelId.toString('hex')),
			this._enc(inHtlcId.toString())
		);
	}

	loadAllForwardedHtlcs(): Array<{
		outKey: string;
		inChannelId: Buffer;
		inHtlcId: bigint;
	}> {
		const rows = this._stmt(
			'SELECT out_key, in_channel_id, in_htlc_id FROM forwarded_htlcs'
		).all() as Array<{
			out_key: string;
			in_channel_id: string;
			in_htlc_id: string;
		}>;
		const results: Array<{
			outKey: string;
			inChannelId: Buffer;
			inHtlcId: bigint;
		}> = [];
		for (const row of rows) {
			try {
				results.push({
					outKey: row.out_key,
					inChannelId: this._hexColumn(
						this._dec(row.in_channel_id),
						`forwarded htlc row ${row.out_key}`
					),
					inHtlcId: BigInt(this._dec(row.in_htlc_id))
				});
			} catch (err) {
				// Skip corrupted row
				this.reportCorruptRow(err);
			}
		}
		return results;
	}

	deleteForwardedHtlc(outKey: string): void {
		this._stmt('DELETE FROM forwarded_htlcs WHERE out_key = ?').run(outKey);
	}

	// ─── Chain Monitors ───

	saveChainMonitor(channelId: string, state: IChainMonitorState): void {
		const json = serializeChainMonitorState(state);
		this._stmt(
			'INSERT OR REPLACE INTO chain_monitors (channel_id, state_json) VALUES (?, ?)'
		).run(channelId, this._enc(json));
	}

	loadChainMonitor(channelId: string): IChainMonitorState | null {
		const row = this._stmt(
			'SELECT state_json FROM chain_monitors WHERE channel_id = ?'
		).get(channelId) as { state_json: string } | undefined;
		if (!row) return null;
		return deserializeChainMonitorState(this._dec(row.state_json));
	}

	loadAllChainMonitors(): Array<{
		channelId: string;
		state: IChainMonitorState;
	}> {
		const rows = this._stmt(
			'SELECT channel_id, state_json FROM chain_monitors'
		).all() as Array<{ channel_id: string; state_json: string }>;
		const results: Array<{ channelId: string; state: IChainMonitorState }> = [];
		for (const row of rows) {
			try {
				results.push({
					channelId: row.channel_id,
					state: deserializeChainMonitorState(this._dec(row.state_json))
				});
			} catch (err) {
				// Skip corrupted row
				this.reportCorruptRow(err);
			}
		}
		return results;
	}

	// ─── Gossip ───

	saveGossipChannel(scidHex: string, channel: IGraphChannel): void {
		const json = serializeGraphChannel(channel);
		this._stmt(
			'INSERT OR REPLACE INTO gossip_channels (scid_hex, channel_json) VALUES (?, ?)'
		).run(scidHex, json);
	}

	deleteGossipChannel(scidHex: string): void {
		this._stmt('DELETE FROM gossip_channels WHERE scid_hex = ?').run(scidHex);
	}

	loadAllGossipChannels(): IGraphChannel[] {
		const rows = this._stmt(
			'SELECT channel_json FROM gossip_channels'
		).all() as Array<{ channel_json: string }>;
		const results: IGraphChannel[] = [];
		for (const row of rows) {
			try {
				results.push(deserializeGraphChannel(row.channel_json));
			} catch (err) {
				// Skip corrupted row
				this.reportCorruptRow(err);
			}
		}
		return results;
	}

	loadGossipChannelsAfter(
		afterRowid: number,
		limit: number
	): IGossipRowPage<IGraphChannel> {
		const rows = this._stmt(
			'SELECT rowid, channel_json FROM gossip_channels WHERE rowid > ? ORDER BY rowid LIMIT ?'
		).all(afterRowid, limit) as Array<{ rowid: number; channel_json: string }>;
		const results: IGraphChannel[] = [];
		for (const row of rows) {
			try {
				results.push(deserializeGraphChannel(row.channel_json));
			} catch (err) {
				// Skip corrupted row
				this.reportCorruptRow(err);
			}
		}
		return {
			rows: results,
			cursor:
				rows.length > 0 ? Number(rows[rows.length - 1].rowid) : afterRowid,
			done: rows.length < limit
		};
	}

	saveGossipNode(nodeIdHex: string, node: IGraphNode): void {
		const json = serializeGraphNode(node);
		this._stmt(
			'INSERT OR REPLACE INTO gossip_nodes (node_id_hex, node_json) VALUES (?, ?)'
		).run(nodeIdHex, json);
	}

	deleteGossipNode(nodeIdHex: string): void {
		this._stmt('DELETE FROM gossip_nodes WHERE node_id_hex = ?').run(nodeIdHex);
	}

	loadAllGossipNodes(): IGraphNode[] {
		const rows = this._stmt(
			'SELECT node_json FROM gossip_nodes'
		).all() as Array<{ node_json: string }>;
		const results: IGraphNode[] = [];
		for (const row of rows) {
			try {
				results.push(deserializeGraphNode(row.node_json));
			} catch (err) {
				// Skip corrupted row
				this.reportCorruptRow(err);
			}
		}
		return results;
	}

	loadGossipNodesAfter(
		afterRowid: number,
		limit: number
	): IGossipRowPage<IGraphNode> {
		const rows = this._stmt(
			'SELECT rowid, node_json FROM gossip_nodes WHERE rowid > ? ORDER BY rowid LIMIT ?'
		).all(afterRowid, limit) as Array<{ rowid: number; node_json: string }>;
		const results: IGraphNode[] = [];
		for (const row of rows) {
			try {
				results.push(deserializeGraphNode(row.node_json));
			} catch (err) {
				// Skip corrupted row
				this.reportCorruptRow(err);
			}
		}
		return {
			rows: results,
			cursor:
				rows.length > 0 ? Number(rows[rows.length - 1].rowid) : afterRowid,
			done: rows.length < limit
		};
	}

	// ─── Payment Secrets ───

	savePaymentSecret(paymentHashHex: string, secret: Buffer): void {
		this._stmt(
			'INSERT OR REPLACE INTO payment_secrets (payment_hash_hex, secret) VALUES (?, ?)'
		).run(paymentHashHex, this._enc(secret.toString('hex')));
	}

	loadAllPaymentSecrets(): Array<{ paymentHashHex: string; secret: Buffer }> {
		const results: Array<{ paymentHashHex: string; secret: Buffer }> = [];
		for (const row of this._rowsInBatches<{
			payment_hash_hex: string;
			secret: string;
		}>('payment_secrets', 'payment_hash_hex, secret')) {
			try {
				results.push({
					paymentHashHex: row.payment_hash_hex,
					secret: this._hexColumn(
						this._dec(row.secret),
						`payment secret row ${row.payment_hash_hex}`
					)
				});
			} catch (err) {
				// Skip corrupted row
				this.reportCorruptRow(err);
			}
		}
		return results;
	}

	deletePaymentSecret(paymentHashHex: string): void {
		this._stmt('DELETE FROM payment_secrets WHERE payment_hash_hex = ?').run(
			paymentHashHex
		);
	}

	// ─── BOLT 12 Invoice Path IDs ───
	// The expected blinded-path path_id of an issued BOLT 12 invoice: the
	// receive-side authentication secret (BOLT 12 analogue of a payment
	// secret). Persisted in the same transaction as the preimage so the
	// fail-closed receive check keeps working across restarts.

	saveInvoicePathId(paymentHashHex: string, pathId: Buffer): void {
		this._stmt(
			'INSERT OR REPLACE INTO invoice_path_ids (payment_hash_hex, path_id) VALUES (?, ?)'
		).run(paymentHashHex, this._enc(pathId.toString('hex')));
	}

	loadAllInvoicePathIds(): Array<{ paymentHashHex: string; pathId: Buffer }> {
		const rows = this._stmt(
			'SELECT payment_hash_hex, path_id FROM invoice_path_ids'
		).all() as Array<{ payment_hash_hex: string; path_id: string }>;
		const results: Array<{ paymentHashHex: string; pathId: Buffer }> = [];
		for (const row of rows) {
			try {
				results.push({
					paymentHashHex: row.payment_hash_hex,
					pathId: this._hexColumn(
						this._dec(row.path_id),
						`invoice path id row ${row.payment_hash_hex}`
					)
				});
			} catch (err) {
				// Skip corrupted row
				this.reportCorruptRow(err);
			}
		}
		return results;
	}

	deleteInvoicePathId(paymentHashHex: string): void {
		this._stmt('DELETE FROM invoice_path_ids WHERE payment_hash_hex = ?').run(
			paymentHashHex
		);
	}

	// ─── Invoices ───

	saveInvoice(paymentHashHex: string, invoice: IInvoiceInfo): void {
		const json = JSON.stringify(serializeInvoiceInfo(invoice));
		this._stmt(
			'INSERT OR REPLACE INTO invoices (payment_hash_hex, invoice_json) VALUES (?, ?)'
		).run(paymentHashHex, this._enc(json));
	}

	loadAllInvoices(): Array<{ paymentHashHex: string; invoice: IInvoiceInfo }> {
		const results: Array<{ paymentHashHex: string; invoice: IInvoiceInfo }> =
			[];
		for (const row of this._rowsInBatches<{
			payment_hash_hex: string;
			invoice_json: string;
		}>('invoices', 'payment_hash_hex, invoice_json')) {
			try {
				results.push({
					paymentHashHex: row.payment_hash_hex,
					invoice: deserializeInvoiceInfo(
						JSON.parse(this._dec(row.invoice_json))
					)
				});
			} catch (err) {
				// Skip corrupted row
				this.reportCorruptRow(err);
			}
		}
		return results;
	}

	deleteInvoice(paymentHashHex: string): void {
		this._stmt('DELETE FROM invoices WHERE payment_hash_hex = ?').run(
			paymentHashHex
		);
	}

	// ─── Mission Control ───

	saveMissionControl(json: string): void {
		this._stmt(
			'INSERT OR REPLACE INTO mission_control (id, data_json) VALUES (1, ?)'
		).run(json);
	}

	loadMissionControl(): string | null {
		const row = this._stmt(
			'SELECT data_json FROM mission_control WHERE id = 1'
		).get() as { data_json: string } | undefined;
		return row ? row.data_json : null;
	}

	// ─── Peer Addresses ───

	savePeerAddress(
		pubkey: string,
		host: string,
		port: number,
		transport?: IPeerTransportOptions
	): void {
		this._stmt(
			'INSERT OR REPLACE INTO peer_addresses (pubkey, host, port, last_connected, transport_json) VALUES (?, ?, ?, ?, ?)'
		).run(
			pubkey,
			host,
			port,
			Date.now(),
			transport ? JSON.stringify(transport) : null
		);
	}

	loadAllPeerAddresses(): Array<{
		pubkey: string;
		host: string;
		port: number;
		transport?: IPeerTransportOptions;
	}> {
		const rows = this._stmt(
			'SELECT pubkey, host, port, transport_json FROM peer_addresses'
		).all() as Array<{
			pubkey: string;
			host: string;
			port: number;
			transport_json: string | null;
		}>;
		return rows.flatMap(({ transport_json, ...row }) => {
			if (!transport_json) return [row];
			try {
				const transport = JSON.parse(transport_json) as IPeerTransportOptions;
				if (!transport || !['tcp', 'ws', 'iroh'].includes(transport.type))
					throw new Error('Invalid stored peer transport');
				if (transport.type === 'iroh') {
					normalizeIrohEndpointId(transport.endpointId ?? row.host);
					if (row.port !== 0) throw new Error('Invalid stored Iroh port');
					if (transport.relayUrl !== undefined)
						validateIrohRelayUrl(transport.relayUrl);
				}
				if (transport.type === 'ws' && transport.url !== undefined)
					parseWebSocketUrl(transport.url);
				return [{ ...row, transport }];
			} catch (error) {
				this.reportCorruptRow(error);
				return [];
			}
		});
	}

	deletePeerAddress(pubkey: string): void {
		this._stmt('DELETE FROM peer_addresses WHERE pubkey = ?').run(pubkey);
	}

	// ─── Announced Peer Addresses ───

	saveAnnouncedPeerAddresses(
		pubkey: string,
		timestamp: number,
		addresses: Array<{ host: string; port: number }>
	): void {
		this._stmt(
			'INSERT OR REPLACE INTO announced_peer_addresses (pubkey, announcement_timestamp, addresses_json) VALUES (?, ?, ?)'
		).run(pubkey, timestamp, JSON.stringify(addresses));
	}

	loadAllAnnouncedPeerAddresses(): Array<{
		pubkey: string;
		timestamp: number;
		addresses: Array<{ host: string; port: number }>;
	}> {
		const rows = this._stmt(
			'SELECT pubkey, announcement_timestamp, addresses_json FROM announced_peer_addresses'
		).all() as Array<{
			pubkey: string;
			announcement_timestamp: number;
			addresses_json: string;
		}>;
		return rows.map((row) => ({
			pubkey: row.pubkey,
			timestamp: row.announcement_timestamp,
			addresses: JSON.parse(row.addresses_json) as Array<{
				host: string;
				port: number;
			}>
		}));
	}

	// ─── Channel Key Indices ───

	/** Only a signed candidate makes a locator immutable in the ordinary index table. */
	private protectOpeningKeyIndex(channelId: string, index: number): void {
		const rows = this._stmt(
			'SELECT k.channel_id, k.channel_index FROM channel_key_indices k JOIN final_opening_candidates f ON f.channel_id = k.channel_id'
		).iterate() as Iterable<{
			channel_id: string;
			channel_index: number | string;
		}>;
		for (const row of rows) {
			const sameChannel = row.channel_id === channelId;
			const sameIndex = this._decodeChannelIndex(row.channel_index) === index;
			if (sameChannel === sameIndex) continue;
			const record = this.finalOpeningRecord(row.channel_id);
			if (record?.nonces.session || record?.nonces.signing)
				throw new Error(
					'Cannot reassign a reserved or signed opening channel key index'
				);
		}
	}

	saveChannelKeyIndex(channelId: string, channelIndex: number): void {
		if (this.walletIdentity)
			this.protectOpeningKeyIndex(channelId, channelIndex);
		this._stmt(
			'INSERT OR REPLACE INTO channel_key_indices (channel_id, channel_index) VALUES (?, ?)'
		).run(
			channelId,
			this.encryptionKey ? this._enc(String(channelIndex)) : channelIndex
		);
	}

	/** Decode a channel_index cell: plaintext INTEGER or encrypted TEXT. */
	private _decodeChannelIndex(value: number | string): number {
		// Every read of a final opening asks for it again.
		const open = (key: Buffer, row: string): string =>
			openedRow(this.db, key, row);
		const decoded =
			typeof value === 'number' ? value : Number(this._dec(value, open));
		// Strict: Number() turns a corrupt cell into NaN, which would ride a
		// snapshot as null and silently lose the derivation high-water mark
		// (issue #317). Key indices are safety-critical; fail loudly.
		if (!Number.isSafeInteger(decoded) || decoded < 0) {
			throw new CorruptRecoveryRowError(
				'channel key index is not a non-negative integer'
			);
		}
		return decoded;
	}

	loadChannelKeyIndex(channelId: string): number | null {
		const row = this._stmt(
			'SELECT channel_index FROM channel_key_indices WHERE channel_id = ?'
		).get(channelId) as { channel_index: number | string } | undefined;
		return row ? this._decodeChannelIndex(row.channel_index) : null;
	}

	loadAllChannelKeyIndices(): Array<{
		channelId: string;
		channelIndex: number;
	}> {
		const rows = this._stmt(
			'SELECT channel_id, channel_index FROM channel_key_indices'
		).all() as Array<{ channel_id: string; channel_index: number | string }>;
		return rows.map((row) => ({
			channelId: row.channel_id,
			channelIndex: this._decodeChannelIndex(row.channel_index)
		}));
	}

	loadNextChannelIndex(): number {
		// Encrypted cells are TEXT, so SQL MAX() would compare ciphertext;
		// decode in JS instead (one small row per channel)
		const rows = this._stmt(
			'SELECT channel_index FROM channel_key_indices'
		).all() as Array<{ channel_index: number | string }>;
		let maxIdx: number | null = null;
		for (const row of rows) {
			const idx = this._decodeChannelIndex(row.channel_index);
			if (maxIdx === null || idx > maxIdx) maxIdx = idx;
		}
		return maxIdx !== null ? maxIdx + 1 : 1;
	}

	hasChannelKeyIndices(): boolean {
		// Existence only: no cell is decoded, so an encrypted row counts the
		// same as a plain one and a row at index 0 is told apart from none.
		const row = this._stmt(
			'SELECT 1 AS present FROM channel_key_indices LIMIT 1'
		).get() as { present: number } | undefined;
		return row !== undefined;
	}

	// ─── HTLC Shared Secrets ───

	saveHtlcSharedSecret(key: string, secret: Buffer): void {
		this._stmt(
			'INSERT OR REPLACE INTO htlc_shared_secrets (key, secret) VALUES (?, ?)'
		).run(key, this._enc(secret.toString('hex')));
	}

	deleteHtlcSharedSecret(key: string): void {
		this._stmt('DELETE FROM htlc_shared_secrets WHERE key = ?').run(key);
	}

	loadAllHtlcSharedSecrets(): Array<{ key: string; secret: Buffer }> {
		const results: Array<{ key: string; secret: Buffer }> = [];
		for (const row of this._rowsInBatches<{
			key: string;
			secret: string;
		}>('htlc_shared_secrets', 'key, secret')) {
			try {
				results.push({
					key: row.key,
					secret: this._hexColumn(
						this._dec(row.secret),
						`htlc shared secret row ${row.key}`
					)
				});
			} catch (err) {
				// Skip corrupted row
				this.reportCorruptRow(err);
			}
		}
		return results;
	}

	// ─── Action Log ───

	saveActionLog(entry: {
		category: string;
		action: string;
		timestamp: number;
		data: string;
	}): void {
		this.db.transaction(() => {
			this._stmt(
				'INSERT INTO action_log (category, action, timestamp, data) VALUES (?, ?, ?, ?)'
			).run(entry.category, entry.action, entry.timestamp, entry.data);
			// Cap at 10k rows, pruning oldest first
			this._pruneOldestRows('action_log', 10_000);
		})();
	}

	/**
	 * Delete all but the newest `cap` rows (by id) of an append-only log table.
	 * Runs on every insert. COUNT(*) reads the smallest index rather than the
	 * rows, and the delete visits only the rows it removes, so at the cap an
	 * insert costs one index count and a single-row delete.
	 */
	private _pruneOldestRows(
		table: 'action_log' | 'forwarding_events',
		cap: number
	): void {
		const { n } = this._stmt(`SELECT COUNT(*) AS n FROM ${table}`).get() as {
			n: number;
		};
		if (n <= cap) return;
		this._stmt(
			`DELETE FROM ${table} WHERE id <= (SELECT id FROM ${table} ORDER BY id LIMIT 1 OFFSET ?)`
		).run(n - cap - 1);
	}

	loadActionLog(options?: {
		category?: string;
		since?: number;
		limit?: number;
	}): Array<{
		category: string;
		action: string;
		timestamp: number;
		data: string;
	}> {
		let sql =
			'SELECT category, action, timestamp, data FROM action_log WHERE 1=1';
		const params: unknown[] = [];

		if (options?.category) {
			sql += ' AND category = ?';
			params.push(options.category);
		}
		if (options?.since !== undefined) {
			sql += ' AND timestamp >= ?';
			params.push(options.since);
		}

		sql += ' ORDER BY timestamp DESC';

		if (options?.limit !== undefined && options.limit > 0) {
			sql += ' LIMIT ?';
			params.push(options.limit);
		} else {
			sql += ' LIMIT 1000'; // default limit
		}

		return this.db.prepare(sql).all(...params) as Array<{
			category: string;
			action: string;
			timestamp: number;
			data: string;
		}>;
	}

	// ─── Schema Migrations ───

	getSchemaVersion(): number {
		try {
			const row = this.db
				.prepare('SELECT MAX(version) as v FROM schema_version')
				.get() as { v: number | null } | undefined;
			return row?.v ?? 0;
		} catch {
			// Table doesn't exist yet
			return 0;
		}
	}

	private _runMigrations(): void {
		const currentVersion = this.getSchemaVersion();
		const targetVersion = SqliteStorage.CURRENT_SCHEMA_VERSION;

		if (currentVersion >= targetVersion) return;

		// Migrations indexed by target version
		const migrations: Array<(db: Database.Database) => void> = [
			// Migration 0→1: Add peer_addresses, channel_key_indices tables
			// (tables already created in _createTables via CREATE IF NOT EXISTS)
			(db): void => {
				addColumnIfMissing(
					db,
					'channels',
					'channel_index',
					'INTEGER DEFAULT 0'
				);
			},
			// Migration 1→2: Add webhooks and payment_queue tables
			// (tables already created in _createTables via CREATE IF NOT EXISTS)
			(): void => {
				// No-op — tables created by CREATE IF NOT EXISTS above
			},
			// Migration 2->3: encryption-at-rest rollout. Structurally a no-op;
			// the data rewrite happens in _encryptExistingData() during open()
			// whenever an encryptionKey is provided (lazy-safe for plaintext rows)
			(): void => {
				// No-op
			},
			// Migration 3->4: channel_policies table (routing-policy overrides).
			// Created via CREATE IF NOT EXISTS above. Kept plaintext: the policy
			// is broadcast publicly in channel_update gossip, nothing sensitive.
			(): void => {
				// No-op
			},
			// Migration 4->5: peer_storage_blobs table (BOLT 1 peer storage).
			// Created via CREATE IF NOT EXISTS above; the blob column is in
			// ENCRYPTED_COLUMNS so it is encrypted at rest when a key is set.
			(): void => {
				// No-op
			},
			// Migration 5->6: forwarding_events table (settled-forward ledger).
			// Created via CREATE IF NOT EXISTS above. Kept plaintext: rows are
			// operator analytics on already-settled relays (channel ids, amounts,
			// timestamps; no keys, preimages or secrets), and the since/until/
			// channel filters need SQL WHERE clauses on the raw columns, which
			// encrypted values would break.
			(): void => {
				// No-op
			},
			// Migration 6->7: watchtower_sessions + watchtower_updates tables
			// (created via CREATE IF NOT EXISTS above; session_key + encrypted_blob
			// are in ENCRYPTED_COLUMNS so they are encrypted at rest when a key is
			// set).
			(): void => {
				// No-op
			},
			// Migration 7->8: wallet_data table (on-chain IWalletData key/value
			// persistence). Created via CREATE IF NOT EXISTS above; the value
			// column is in ENCRYPTED_COLUMNS so it is encrypted at rest when a
			// key is set.
			(): void => {
				// No-op
			},
			// Migration 8->9: per-blob-type watchtower sessions.
			// watchtower_updates.blob_type routes each update to a session of the
			// matching type; pre-existing rows default to 2 (ALTRUIST_COMMIT), the
			// only type old clients ever negotiated. watchtower_sessions.
			// dials_with_session_key records which Noise key the tower keyed the
			// session to; pre-existing rows used the node identity key (0).
			(db): void => {
				addColumnIfMissing(
					db,
					'watchtower_updates',
					'blob_type',
					'INTEGER NOT NULL DEFAULT 2'
				);
				addColumnIfMissing(
					db,
					'watchtower_sessions',
					'dials_with_session_key',
					'INTEGER NOT NULL DEFAULT 0'
				);
			},
			// Migration 9->10: offers table (BOLT 12 offer persistence, so a
			// shared offer survives a restart instead of dying with the
			// process). Created via CREATE IF NOT EXISTS above; encoded and
			// path_id are in ENCRYPTED_COLUMNS so they are encrypted at rest
			// when a key is set.
			(): void => {
				// No-op
			},
			// Migration 10->11: invoice_path_ids table (expected path_id of an
			// issued BOLT 12 invoice, persisted so receive-side authentication
			// survives a restart; created via CREATE IF NOT EXISTS above, the
			// path_id column encrypted at rest via ENCRYPTED_COLUMNS) and
			// offers.async_hold (an async-hold offer must keep issuing LSP
			// hold payment paths after a restart).
			(db): void => {
				addColumnIfMissing(
					db,
					'offers',
					'async_hold',
					'INTEGER NOT NULL DEFAULT 0'
				);
			},
			// Migration 11->12: recovery_outbox table (Recovery Protocol phase 1,
			// docs/RECOVERY-PROTOCOL.md 5.2). Created via CREATE IF NOT EXISTS
			// above; wire_message is in ENCRYPTED_COLUMNS, since the retained bytes
			// are signed commitment material that reveals channel activity.
			(): void => {
				// No-op
			},
			// Migration 12->13: recovery_frames + recovery_meta tables (Recovery
			// Protocol phase 2, docs/RECOVERY-PROTOCOL.md 5.3). Created via CREATE
			// IF NOT EXISTS above. ciphertext is NOT in ENCRYPTED_COLUMNS: frames
			// arrive already AEAD-encrypted with the per-epoch frame key.
			(): void => {
				// No-op
			}, // Migration 13->14: ffor_vouchers is created above.
			(): void => {
				/* No data is inferred for legacy missing outcomes. */
			},
			// Migration 14->15: retain the selected peer transport across restarts.
			(db): void => {
				db.exec('ALTER TABLE peer_addresses ADD COLUMN transport_json TEXT');
			},
			// Migration 15->16: payments.created_at, indexed, so a page of
			// payments is read newest first without decrypting the whole table
			// to sort it (issue #1403). It is a plaintext lookup column: the
			// hash beside it is already one, and the action log holds recent
			// payments' hashes and times in plaintext. open() fills it for
			// older rows.
			(db): void => {
				db.exec('ALTER TABLE payments ADD COLUMN created_at INTEGER');
				db.exec(
					'CREATE INDEX idx_payments_created_at ON payments(created_at, payment_hash)'
				);
			},
			// Migration 16->17: lookup columns tested during that index walk, so
			// a filtered page does not decrypt the rows it leaves out (issue
			// #1459). Status and direction are plaintext: the action log holds
			// recent payments' outcomes in plaintext beside their hashes.
			// Metadata is not, only keyed tags of it. open() fills them for
			// older rows.
			(db): void => {
				db.exec('ALTER TABLE payments ADD COLUMN status TEXT');
				db.exec('ALTER TABLE payments ADD COLUMN direction TEXT');
				db.exec('ALTER TABLE payments ADD COLUMN metadata_tags TEXT');
			},
			// Migration 17->18: one scrub for every existing database (issue
			// #1490). Older releases encrypted rows without scrubbing the pages
			// the plaintext was freed from, and left no marker, so with nothing
			// left to rewrite no later pass would schedule it. Marked without a
			// key too: only a keyed open scrubs, so the marker waits for one. A
			// new database has no freed plaintext.
			(db): void => {
				if (currentVersion === 0) return;
				db.exec(
					'INSERT OR IGNORE INTO encryption_scrub_pending (id) VALUES (1)'
				);
			},
			// Migration 18->19: revoked-commitment HTLC snapshots leave the
			// channel row for revoked_htlc_snapshots (issue #1670), so a save no
			// longer rewrites the channel's whole history. A row that cannot be
			// moved here keeps them: loading still finds them, and the channel's
			// next save moves them. A plaintext row rewritten under a key leaves
			// its old bytes in freed pages, so that schedules the scrub.
			(db): void => {
				const rows = db
					.prepare(
						`SELECT channel_id, ${this.channelStateColumn} AS state_json, peer_pubkey FROM channels`
					)
					.all() as Array<{
					channel_id: string;
					state_json: string;
					peer_pubkey: string;
				}>;
				let scrub = false;
				for (const row of rows) {
					try {
						const serialized = JSON.parse(
							this._dec(row.state_json)
						) as ISerializedChannelState;
						if (
							serialized.revokedHtlcSnapshots === undefined &&
							!serialized.compactHtlcHistory?.snapshots?.length
						) {
							continue;
						}
						this.saveChannel(
							row.channel_id,
							deserializeChannelState(serialized),
							row.peer_pubkey
						);
					} catch {
						continue;
					}
					if (this.encryptionKey && !isEncryptedValue(row.state_json)) {
						scrub = true;
					}
				}
				if (scrub) {
					db.exec(
						'INSERT OR IGNORE INTO encryption_scrub_pending (id) VALUES (1)'
					);
				}
			},
			// Migration 19->20: composite_splices (issue #1922) is created above.
			(): void => {
				// No-op
			},
			// Migration 20->21: forwarding_events.auxiliary_json, what marks a
			// forward with an asset leg (issue #2098, step 7): NULL for every
			// ordinary forward, so the rows before it read as they were. Kept
			// plaintext, as the table is: units, carriers and a short channel
			// id are figures of a settled relay like its amounts. A build
			// before it opens the database (it runs no migration at or above
			// its own version, and its required columns are all here), lists
			// such a forward as an ordinary one at what its legs were worth,
			// and writes its own rows with the column NULL.
			(db): void => {
				addColumnIfMissing(db, 'forwarding_events', 'auxiliary_json', 'TEXT');
			}
		];

		for (let v = currentVersion; v < targetVersion; v++) {
			const migrate = migrations[v];
			if (migrate) {
				this.db.transaction(() => {
					migrate(this.db);
					this.db
						.prepare(
							'INSERT OR REPLACE INTO schema_version (version) VALUES (?)'
						)
						.run(v + 1);
				})();
			}
		}
		// 18->19 saves channels through _stmt; dropping what the migrations
		// cached leaves only statements prepared against the final schema.
		this.statements.clear();
	}

	// ─── Metadata ───
	// Values are encrypted at rest when a key is set (see ENCRYPTED_COLUMNS).

	saveMetadata(key: string, value: string): void {
		this._stmt(
			'INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)'
		).run(key, this._enc(value));
	}

	loadMetadata(key: string): string | null {
		const row = this._stmt('SELECT value FROM metadata WHERE key = ?').get(
			key
		) as { value: string } | undefined;
		return row ? this._dec(row.value) : null;
	}

	loadMetadataByPrefix(prefix: string): Array<{ key: string; value: string }> {
		if (!prefix) throw new Error('metadata prefix must not be empty');
		// A key range rather than LIKE, which would read _ and % in the prefix
		// as wildcards and fold case. Keys compare bytewise, so the range ends
		// at the prefix with its last character raised by one.
		const end =
			prefix.slice(0, -1) +
			String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
		const rows = this._stmt(
			'SELECT key, value FROM metadata WHERE key >= ? AND key < ? ORDER BY key'
		).all(prefix, end) as Array<{ key: string; value: string }>;
		return rows.map((row) => ({ key: row.key, value: this._dec(row.value) }));
	}

	deleteMetadata(key: string): void {
		this._stmt('DELETE FROM metadata WHERE key = ?').run(key);
	}

	// ─── On-chain Wallet Data ───
	// Key/value persistence for the on-chain wallet's IWalletData. Values are
	// JSON strings, encrypted at rest when a key is set (see ENCRYPTED_COLUMNS).

	saveWalletData(key: string, value: string): void {
		this._stmt(
			'INSERT OR REPLACE INTO wallet_data (key, value) VALUES (?, ?)'
		).run(key, this._enc(value));
	}

	loadWalletData(key: string): string | null {
		const row = this._stmt('SELECT value FROM wallet_data WHERE key = ?').get(
			key
		) as { value: string } | undefined;
		return row ? this._dec(row.value) : null;
	}

	// ─── Channel Routing Policies ───
	// Stored plaintext: the policy is public data (broadcast in channel_update).

	saveChannelPolicy(channelId: string, policy: IPersistedChannelPolicy): void {
		this._stmt(
			'INSERT OR REPLACE INTO channel_policies (channel_id, policy_json) VALUES (?, ?)'
		).run(channelId, JSON.stringify(policy));
	}

	loadAllChannelPolicies(): Array<{
		channelId: string;
		policy: IPersistedChannelPolicy;
	}> {
		const rows = this._stmt(
			'SELECT channel_id, policy_json FROM channel_policies'
		).all() as Array<{ channel_id: string; policy_json: string }>;
		const results: Array<{
			channelId: string;
			policy: IPersistedChannelPolicy;
		}> = [];
		for (const row of rows) {
			try {
				results.push({
					channelId: row.channel_id,
					policy: JSON.parse(row.policy_json) as IPersistedChannelPolicy
				});
			} catch (err) {
				this.reportCorruptRow(err);
			}
		}
		return results;
	}

	deleteChannelPolicy(channelId: string): void {
		this._stmt('DELETE FROM channel_policies WHERE channel_id = ?').run(
			channelId
		);
	}

	// ─── Peer Storage Blobs (BOLT 1 option_provide_storage) ───
	// One blob per peer, newest wins. Stored base64 and encrypted at rest
	// (see ENCRYPTED_COLUMNS): opaque user data, not ours to inspect.

	savePeerStorageBlob(
		peerPubkey: string,
		blob: Buffer,
		receivedAt: number
	): void {
		this._stmt(
			'INSERT OR REPLACE INTO peer_storage_blobs (peer_pubkey, blob, received_at) VALUES (?, ?, ?)'
		).run(peerPubkey, this._enc(blob.toString('base64')), receivedAt);
	}

	loadPeerStorageBlob(
		peerPubkey: string
	): { blob: Buffer; receivedAt: number } | null {
		const row = this._stmt(
			'SELECT blob, received_at FROM peer_storage_blobs WHERE peer_pubkey = ?'
		).get(peerPubkey) as { blob: string; received_at: number } | undefined;
		if (!row) return null;
		return {
			blob: Buffer.from(this._dec(row.blob), 'base64'),
			receivedAt: row.received_at
		};
	}

	deletePeerStorageBlob(peerPubkey: string): void {
		this._stmt('DELETE FROM peer_storage_blobs WHERE peer_pubkey = ?').run(
			peerPubkey
		);
	}

	// ─── BOLT 12 Offers ───

	saveOffer(
		offerIdHex: string,
		encoded: string,
		pathId: Buffer | null,
		createdAt: number,
		asyncHold?: boolean
	): void {
		// The offer id is a deterministic merkle over the TLVs, so re-creating
		// an identical offer hits the same primary key. INSERT OR REPLACE reset
		// created_at and could null out a stored path_id, silently downgrading
		// the offer's blinded-path authentication; the upsert preserves both.
		this._stmt(
			`INSERT INTO offers (offer_id, encoded, path_id, created_at, async_hold)
				 VALUES (?, ?, ?, ?, ?)
				 ON CONFLICT(offer_id) DO UPDATE SET
					encoded = excluded.encoded,
					path_id = COALESCE(excluded.path_id, offers.path_id),
					async_hold = excluded.async_hold`
		).run(
			offerIdHex,
			this._enc(encoded),
			pathId ? this._enc(pathId.toString('hex')) : null,
			createdAt,
			asyncHold ? 1 : 0
		);
	}

	loadAllOffers(): Array<{
		offerIdHex: string;
		encoded: string;
		pathId: Buffer | null;
		createdAt: number;
		asyncHold: boolean;
	}> {
		const rows = this._stmt(
			'SELECT offer_id, encoded, path_id, created_at, async_hold FROM offers'
		).all() as Array<{
			offer_id: string;
			encoded: string;
			path_id: string | null;
			created_at: number;
			async_hold: number;
		}>;
		const results: Array<{
			offerIdHex: string;
			encoded: string;
			pathId: Buffer | null;
			createdAt: number;
			asyncHold: boolean;
		}> = [];
		for (const row of rows) {
			try {
				results.push({
					offerIdHex: row.offer_id,
					encoded: this._dec(row.encoded),
					pathId: row.path_id
						? this._hexColumn(
								this._dec(row.path_id),
								`offer row ${row.offer_id}`
						  )
						: null,
					createdAt: row.created_at,
					asyncHold: !!row.async_hold
				});
			} catch (err) {
				// Skip corrupted row
				this.reportCorruptRow(err);
			}
		}
		return results;
	}

	deleteOffer(offerIdHex: string): void {
		this._stmt('DELETE FROM offers WHERE offer_id = ?').run(offerIdHex);
	}

	// ─── Recovery Outbox (docs/RECOVERY-PROTOCOL.md 5.2) ───
	// Rows are written INSIDE the same transaction as the state that makes the
	// message necessary; the socket write happens only after that transaction
	// commits. wire_message is encrypted at rest (see ENCRYPTED_COLUMNS).

	saveOutboxMessage(message: IRecoveryOutboxMessage): number {
		const result = this._stmt(
			`INSERT INTO recovery_outbox
					(peer_pubkey, channel_id, message_type, wire_message, disposition,
					 frame_sequence, created_at)
				 VALUES (?, ?, ?, ?, ?, NULL, ?)`
		).run(
			message.peerId,
			message.channelId ?? null,
			message.messageType,
			this._enc(message.wireMessage.toString('hex')),
			message.disposition,
			Date.now()
		);
		return Number(result.lastInsertRowid);
	}

	loadOutboxMessages(channelId?: string): IRecoveryOutboxStoredMessage[] {
		const rows = (
			channelId
				? this._stmt(
						'SELECT * FROM recovery_outbox WHERE channel_id = ? ORDER BY id ASC'
				  ).all(channelId)
				: this._stmt('SELECT * FROM recovery_outbox ORDER BY id ASC').all()
		) as Array<{
			id: number;
			peer_pubkey: string;
			channel_id: string | null;
			message_type: number;
			wire_message: string;
			disposition: string;
			frame_sequence: number | null;
			created_at: number;
		}>;

		const results: IRecoveryOutboxStoredMessage[] = [];
		for (const row of rows) {
			try {
				// Strict hex: Buffer.from(s, 'hex') silently truncates at the
				// first bad byte, so a corrupt wire_message would otherwise be
				// coerced into a short retransmission instead of being counted
				// as corrupt (issue #317).
				const wireHex = this._dec(row.wire_message);
				if (!/^([0-9a-f]{2})*$/i.test(wireHex)) {
					throw new CorruptRecoveryRowError(
						`outbox row ${row.id}: wire_message is not valid hex`
					);
				}
				results.push({
					id: row.id,
					peerId: row.peer_pubkey,
					channelId: row.channel_id ?? undefined,
					messageType: row.message_type,
					wireMessage: Buffer.from(wireHex, 'hex'),
					disposition: row.disposition as RecoveryOutboxDisposition,
					frameSequence: row.frame_sequence,
					createdAt: row.created_at
				});
			} catch (err) {
				// A row we cannot decrypt or decode can only ever be used to
				// retransmit garbage; skip it and fall back to reconstructing the
				// retransmission from channel state.
				this.reportCorruptRow(err);
			}
		}
		return results;
	}

	countOutboxMessages(channelId: string): number {
		const row = this._stmt(
			'SELECT COUNT(*) as n FROM recovery_outbox WHERE channel_id = ?'
		).get(channelId) as { n: number };
		return row.n;
	}

	setOutboxDisposition(
		id: number,
		disposition: RecoveryOutboxDisposition
	): void {
		this._stmt('UPDATE recovery_outbox SET disposition = ? WHERE id = ?').run(
			disposition,
			id
		);
	}

	deleteOutboxMessages(channelId: string, messageTypes?: number[]): void {
		if (messageTypes && messageTypes.length > 0) {
			const placeholders = messageTypes.map(() => '?').join(', ');
			this.db
				.prepare(
					`DELETE FROM recovery_outbox
					 WHERE channel_id = ? AND message_type IN (${placeholders})`
				)
				.run(channelId, ...messageTypes);
			return;
		}
		this._stmt('DELETE FROM recovery_outbox WHERE channel_id = ?').run(
			channelId
		);
	}

	pruneOutboxMessages(channelId: string, keepNewest: number): void {
		this._stmt(
			`DELETE FROM recovery_outbox
				 WHERE channel_id = ? AND id NOT IN (
					 SELECT id FROM recovery_outbox
					 WHERE channel_id = ? ORDER BY id DESC LIMIT ?
				 )`
		).run(channelId, channelId, keepNewest);
	}

	// ─── Recovery Journal (docs/RECOVERY-PROTOCOL.md 5.3) ───
	// Frames are appended INSIDE the transaction of the transition they record.
	// ciphertext is already AEAD-encrypted with the per-epoch frame key, so no
	// storage-key layer applies here (see the interface comment).

	saveRecoveryFrame(frame: IStoredRecoveryFrame): void {
		this._stmt(
			`INSERT INTO recovery_frames
					(sequence, writer_epoch, frame_hash, previous_hash, ciphertext,
					 created_at)
				 VALUES (?, ?, ?, ?, ?, ?)`
		).run(
			frame.sequence,
			frame.writerEpoch,
			frame.frameHash,
			frame.previousFrameHash,
			frame.ciphertext,
			frame.createdAt
		);
	}

	loadRecoveryFrames(afterSequence?: number): IStoredRecoveryFrame[] {
		const rows = (
			afterSequence != null
				? this._stmt(
						'SELECT * FROM recovery_frames WHERE sequence > ? ORDER BY sequence ASC'
				  ).all(afterSequence)
				: this._stmt(
						'SELECT * FROM recovery_frames ORDER BY sequence ASC'
				  ).all()
		) as IRecoveryFrameRow[];
		return rows.map(decodeRecoveryFrameRow);
	}

	loadRecoveryFrame(sequence: number): IStoredRecoveryFrame | null {
		const row = this._stmt(
			'SELECT * FROM recovery_frames WHERE sequence = ?'
		).get(sequence) as IRecoveryFrameRow | undefined;
		return row ? decodeRecoveryFrameRow(row) : null;
	}

	loadRecoveryFrameHeader(sequence: number): IStoredRecoveryFrameHeader | null {
		// created_at is stored after the ciphertext, so selecting it would
		// still walk the blob's overflow pages.
		const row = this._stmt(
			`SELECT sequence, writer_epoch, frame_hash, previous_hash
				 FROM recovery_frames WHERE sequence = ?`
		).get(sequence) as IRecoveryFrameRow | undefined;
		return row ? decodeRecoveryFrameHeader(row) : null;
	}

	setOutboxFrameSequence(ids: number[], frameSequence: number): void {
		if (ids.length === 0) return;
		const placeholders = ids.map(() => '?').join(', ');
		this.db
			.prepare(
				`UPDATE recovery_outbox SET frame_sequence = ?
				 WHERE id IN (${placeholders})`
			)
			.run(frameSequence, ...ids);
	}

	deleteRecoveryFramesBelow(sequence: number): void {
		this._stmt('DELETE FROM recovery_frames WHERE sequence < ?').run(sequence);
	}

	// value is encrypted at rest (see ENCRYPTED_COLUMNS): from Phase 5 the
	// writer lease keeps its signing secret here.
	getRecoveryMeta(key: string): string | null {
		const row = this._stmt('SELECT value FROM recovery_meta WHERE key = ?').get(
			key
		) as { value: string } | undefined;
		return row ? this._dec(row.value) : null;
	}

	setRecoveryMeta(key: string, value: string): void {
		this._stmt(
			'INSERT OR REPLACE INTO recovery_meta (key, value) VALUES (?, ?)'
		).run(key, this._enc(value));
	}

	recoveryFrameStats(): {
		count: number;
		minSequence: number;
		maxSequence: number;
	} | null {
		const row = this._stmt(
			'SELECT COUNT(*) AS count, MIN(sequence) AS min, MAX(sequence) AS max FROM recovery_frames'
		).get() as { count: number; min: number | null; max: number | null };
		if (!row.count) return null;
		return {
			count: row.count,
			minSequence: row.min!,
			maxSequence: row.max!
		};
	}

	listRecoveryMetaKeys(): string[] {
		return (
			this._stmt('SELECT key FROM recovery_meta').all() as Array<{
				key: string;
			}>
		).map((row) => row.key);
	}

	deleteRecoveryMeta(key: string): void {
		this._stmt('DELETE FROM recovery_meta WHERE key = ?').run(key);
	}

	// ─── Watchtower (LND altruist client) ───
	// session_key + encrypted_blob are encrypted at rest (see ENCRYPTED_COLUMNS).

	saveWatchtowerSession(session: IWatchtowerSession, sessionKey: Buffer): void {
		this._stmt(
			`INSERT OR REPLACE INTO watchtower_sessions
					(session_id, tower_uri, tower_pubkey, session_key, blob_type,
					 max_updates, sweep_fee_rate, seq_num, last_applied, created_at,
					 dials_with_session_key)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
		).run(
			session.sessionId,
			session.towerUri,
			session.towerPubkey,
			this._enc(sessionKey.toString('base64')),
			session.blobType,
			session.maxUpdates,
			session.sweepFeeRate,
			session.seqNum,
			session.lastApplied,
			session.createdAt,
			session.dialsWithSessionKey ? 1 : 0
		);
	}

	loadWatchtowerSessions(): Array<IWatchtowerSession & { sessionKey: Buffer }> {
		const rows = this._stmt('SELECT * FROM watchtower_sessions').all() as Array<
			Record<string, unknown>
		>;
		return rows.map((r) => ({
			sessionId: r.session_id as string,
			towerUri: r.tower_uri as string,
			towerPubkey: r.tower_pubkey as string,
			sessionKey: Buffer.from(this._dec(r.session_key as string), 'base64'),
			blobType: r.blob_type as number,
			maxUpdates: r.max_updates as number,
			sweepFeeRate: r.sweep_fee_rate as string,
			seqNum: r.seq_num as number,
			lastApplied: r.last_applied as number,
			createdAt: r.created_at as number,
			dialsWithSessionKey: (r.dials_with_session_key as number) === 1
		}));
	}

	setWatchtowerSessionProgress(
		sessionId: string,
		seqNum: number,
		lastApplied: number
	): void {
		this._stmt(
			'UPDATE watchtower_sessions SET seq_num = ?, last_applied = ? WHERE session_id = ?'
		).run(seqNum, lastApplied, sessionId);
	}

	deleteWatchtowerTower(towerUri: string): void {
		this.db.transaction(() => {
			this._stmt('DELETE FROM watchtower_sessions WHERE tower_uri = ?').run(
				towerUri
			);
			this._stmt('DELETE FROM watchtower_updates WHERE tower_uri = ?').run(
				towerUri
			);
		})();
	}

	addWatchtowerUpdate(update: IWatchtowerUpdate): number {
		const info = this._stmt(
			`INSERT INTO watchtower_updates
					(tower_uri, channel_id, hint, encrypted_blob, seq_num, acked,
					 created_at, blob_type)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
		).run(
			update.towerUri,
			update.channelId,
			update.hint,
			this._enc(update.encryptedBlob),
			update.seqNum,
			update.acked ? 1 : 0,
			update.createdAt,
			update.blobType
		);
		return Number(info.lastInsertRowid);
	}

	loadPendingWatchtowerUpdates(): Array<IWatchtowerUpdate & { id: number }> {
		const rows = this._stmt(
			'SELECT * FROM watchtower_updates WHERE acked = 0 ORDER BY id ASC'
		).all() as Array<Record<string, unknown>>;
		return rows.map((r) => ({
			id: r.id as number,
			towerUri: r.tower_uri as string,
			channelId: r.channel_id as string,
			blobType: r.blob_type as number,
			hint: r.hint as string,
			encryptedBlob: this._dec(r.encrypted_blob as string),
			seqNum: r.seq_num as number,
			acked: (r.acked as number) === 1,
			createdAt: r.created_at as number
		}));
	}

	markWatchtowerUpdateAcked(id: number, seqNum: number): void {
		this._stmt(
			'UPDATE watchtower_updates SET acked = 1, seq_num = ? WHERE id = ?'
		).run(seqNum, id);
	}

	// ─── Forwarding Events (settled-forward ledger) ───
	// Stored plaintext (see migration 5->6 note): operator analytics, and the
	// filters/index need SQL access to the raw columns.

	saveForwardingEvent(event: Omit<IForwardingEvent, 'id'>): void {
		this.db.transaction(() => {
			this._stmt(
				`INSERT INTO forwarding_events
						(settled_at, in_channel_id, out_channel_id, in_scid, out_scid,
						 amount_in_msat, amount_out_msat, fee_msat, auxiliary_json)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
			).run(
				event.settledAt,
				event.inChannelId,
				event.outChannelId,
				event.inScid ?? null,
				event.outScid ?? null,
				event.amountInMsat.toString(),
				event.amountOutMsat.toString(),
				event.feeMsat.toString(),
				forwardingAuxiliaryToJson(event) ?? null
			);
			// Cap the ledger (default 100k rows), pruning oldest first
			this._pruneOldestRows('forwarding_events', this.forwardingEventsMaxRows);
		})();
	}

	listForwardingEvents(filter?: IForwardingEventFilter): IForwardingEvent[] {
		let sql =
			'SELECT id, settled_at, in_channel_id, out_channel_id, in_scid, out_scid, amount_in_msat, amount_out_msat, fee_msat, auxiliary_json FROM forwarding_events WHERE 1=1';
		const params: unknown[] = [];
		if (filter?.since !== undefined) {
			sql += ' AND settled_at >= ?';
			params.push(filter.since);
		}
		if (filter?.until !== undefined) {
			sql += ' AND settled_at <= ?';
			params.push(filter.until);
		}
		if (filter?.channelId !== undefined) {
			sql += ' AND (in_channel_id = ? OR out_channel_id = ?)';
			params.push(filter.channelId, filter.channelId);
		}
		// Newest first; id breaks same-millisecond ties deterministically
		sql += ' ORDER BY settled_at DESC, id DESC';
		// Default limit bounds response size; the table itself is already capped
		sql += ' LIMIT ?';
		params.push(
			filter?.limit !== undefined && filter.limit > 0 ? filter.limit : 1000
		);
		if (filter?.offset !== undefined && filter.offset > 0) {
			sql += ' OFFSET ?';
			params.push(filter.offset);
		}
		const rows = this.db.prepare(sql).all(...params) as Array<{
			id: number;
			settled_at: number;
			in_channel_id: string;
			out_channel_id: string;
			in_scid: string | null;
			out_scid: string | null;
			amount_in_msat: string;
			amount_out_msat: string;
			fee_msat: string;
			auxiliary_json: string | null;
		}>;
		return rows.map((row) => ({
			id: row.id,
			settledAt: row.settled_at,
			inChannelId: row.in_channel_id,
			outChannelId: row.out_channel_id,
			inScid: row.in_scid ?? undefined,
			outScid: row.out_scid ?? undefined,
			amountInMsat: BigInt(row.amount_in_msat),
			amountOutMsat: BigInt(row.amount_out_msat),
			feeMsat: BigInt(row.fee_msat),
			...forwardingAuxiliaryFromJson(row.auxiliary_json)
		}));
	}

	getForwardingSummary(options?: { since?: number }): IForwardingSummary {
		// Accumulate in JS bigints: SQL SUM over the TEXT msat columns would
		// coerce to floats and lose precision above 2^53
		let sql =
			'SELECT amount_out_msat, fee_msat, auxiliary_json IS NOT NULL AS marked FROM forwarding_events WHERE 1=1';
		const params: unknown[] = [];
		if (options?.since !== undefined) {
			sql += ' AND settled_at >= ?';
			params.push(options.since);
		}
		// Issue #2098, step 7: a forward with an asset leg counts apart, at
		// what its legs were worth; no bitcoin total counts it.
		const totals = { count: 0, volumeOutMsat: 0n, feesEarnedMsat: 0n };
		const marked = { count: 0, volumeOutMsat: 0n, feesEarnedMsat: 0n };
		for (const row of this.db.prepare(sql).iterate(...params)) {
			const r = row as {
				amount_out_msat: string;
				fee_msat: string;
				marked: number;
			};
			const into = r.marked ? marked : totals;
			into.count++;
			into.volumeOutMsat += BigInt(r.amount_out_msat);
			into.feesEarnedMsat += BigInt(r.fee_msat);
		}
		return marked.count > 0 ? { ...totals, auxiliary: marked } : totals;
	}

	// ─── Transaction ───

	transaction<T>(fn: () => T): T {
		return this.db.transaction(fn)();
	}

	inTransaction(): boolean {
		return this.db.inTransaction;
	}

	// ─── Webhooks (CLI layer persistence) ───

	saveWebhook(
		id: string,
		url: string,
		events: string[],
		secretHash?: string,
		createdAt?: number
	): void {
		this._stmt(
			'INSERT OR REPLACE INTO webhooks (id, url, events, secret_hash, created_at) VALUES (?, ?, ?, ?, ?)'
		).run(
			id,
			url,
			JSON.stringify(events),
			secretHash ?? null,
			createdAt ?? Date.now()
		);
	}

	deleteWebhook(id: string): void {
		this._stmt('DELETE FROM webhooks WHERE id = ?').run(id);
	}

	deleteAllWebhooks(): void {
		this._stmt('DELETE FROM webhooks').run();
	}

	loadAllWebhooks(): Array<{
		id: string;
		url: string;
		events: string[];
		secretHash?: string;
		createdAt: number;
	}> {
		const rows = this._stmt(
			'SELECT id, url, events, secret_hash, created_at FROM webhooks'
		).all() as Array<{
			id: string;
			url: string;
			events: string;
			secret_hash: string | null;
			created_at: number;
		}>;
		const results: Array<{
			id: string;
			url: string;
			events: string[];
			secretHash?: string;
			createdAt: number;
		}> = [];
		for (const row of rows) {
			try {
				results.push({
					id: row.id,
					url: row.url,
					events: JSON.parse(row.events),
					secretHash: row.secret_hash ?? undefined,
					createdAt: row.created_at
				});
			} catch (err) {
				// Skip corrupted row
				this.reportCorruptRow(err);
			}
		}
		return results;
	}

	// ─── Payment Queue (CLI layer persistence) ───

	saveQueueEntry(entry: {
		id: string;
		bolt11: string;
		priority: number;
		status: string;
		amountSats?: number;
		maxFeeSats?: number;
		metadata?: string;
		createdAt: number;
	}): void {
		this._stmt(
			'INSERT OR REPLACE INTO payment_queue (id, bolt11, priority, status, amount_sats, max_fee_sats, metadata, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
		).run(
			entry.id,
			entry.bolt11,
			entry.priority,
			entry.status,
			entry.amountSats ?? null,
			entry.maxFeeSats ?? null,
			entry.metadata ?? null,
			entry.createdAt
		);
	}

	updateQueueEntryStatus(
		id: string,
		status: string,
		error?: string,
		completedAt?: number
	): void {
		this._stmt(
			'UPDATE payment_queue SET status = ?, error = ?, completed_at = ? WHERE id = ?'
		).run(status, error ?? null, completedAt ?? null, id);
	}

	deleteQueueEntry(id: string): void {
		this._stmt('DELETE FROM payment_queue WHERE id = ?').run(id);
	}

	loadAllQueueEntries(): IQueueEntryRow[] {
		return this._queueRows(
			`SELECT ${QUEUE_COLUMNS} FROM payment_queue ORDER BY priority ASC, created_at ASC`
		);
	}

	/** The rows still 'queued' or 'dispatching', in loadAllQueueEntries order. */
	loadActiveQueueEntries(): IQueueEntryRow[] {
		return this._queueRows(
			`SELECT ${QUEUE_COLUMNS} FROM payment_queue WHERE status IN ('queued', 'dispatching') ORDER BY priority ASC, created_at ASC`
		);
	}

	/**
	 * Up to limit finished rows (any status but 'queued' and 'dispatching'),
	 * the most recently finished first: by completed_at, or created_at for a
	 * row without one, then by id. With before, the rows after that finished
	 * row in this order, and none when no finished row has that id.
	 */
	loadQueueHistory(limit: number, before?: string): IQueueEntryRow[] {
		if (before === undefined) {
			return this._queueRows(
				`SELECT ${QUEUE_COLUMNS} FROM payment_queue WHERE ${QUEUE_FINISHED} ORDER BY ${QUEUE_FINISHED_AT} DESC, id DESC LIMIT ?`,
				limit
			);
		}
		// The <= term alone is what lets SQLite seek the index to the
		// cursor; the OR that settles a tie on the time does not.
		return this._queueRows(
			`SELECT ${QUEUE_COLUMNS} FROM payment_queue, (SELECT ${QUEUE_FINISHED_AT} AS cursor_at, id AS cursor_id FROM payment_queue WHERE id = ? AND ${QUEUE_FINISHED}) WHERE ${QUEUE_FINISHED} AND ${QUEUE_FINISHED_AT} <= cursor_at AND (${QUEUE_FINISHED_AT} < cursor_at OR id < cursor_id) ORDER BY ${QUEUE_FINISHED_AT} DESC, id DESC LIMIT ?`,
			before,
			limit
		);
	}

	loadQueueEntry(id: string): IQueueEntryRow | undefined {
		return this._queueRows(
			`SELECT ${QUEUE_COLUMNS} FROM payment_queue WHERE id = ?`,
			id
		)[0];
	}

	private _queueRows(sql: string, ...params: unknown[]): IQueueEntryRow[] {
		const rows = this._stmt(sql).all(...params) as Array<{
			id: string;
			bolt11: string;
			priority: number;
			status: string;
			amount_sats: number | null;
			max_fee_sats: number | null;
			metadata: string | null;
			error: string | null;
			created_at: number;
			completed_at: number | null;
		}>;
		return rows.map((row) => ({
			id: row.id,
			bolt11: row.bolt11,
			priority: row.priority,
			status: row.status,
			amountSats: row.amount_sats ?? undefined,
			maxFeeSats: row.max_fee_sats ?? undefined,
			metadata: row.metadata ?? undefined,
			error: row.error ?? undefined,
			createdAt: row.created_at,
			completedAt: row.completed_at ?? undefined
		}));
	}
}
