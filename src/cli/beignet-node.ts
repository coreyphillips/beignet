/**
 * BeignetNode: Simplified wrapper class for AI-friendly Bitcoin + Lightning.
 *
 * Wires together Wallet, LightningNode, its storage (SqliteStorage unless one
 * is injected), WalletFundingProvider and ElectrumBackend behind a single
 * class with plain JSON return types.
 */

import { isAssetOpeningType } from '../lightning/features/asset-opening';
import type { IrohDaemonConfig } from './iroh-config';
import { fundingPeer, validateIrohConfig } from './iroh-config';
import type { PorchDaemonConfig } from './porch-config';
import {
	parsePorchProxy,
	porchRelayEntries,
	validatePorchConfig
} from './porch-config';
import { PorchLinkStore, porchLinkLabel } from './porch-links';
import {
	PORCH_MAX_TAGS,
	derivePorchDefaultTag,
	parsePorchRelayUrl
} from '../lightning/transport/porch';
import type {
	IPorchConfig,
	IPorchHostStatus,
	IPorchRelayConfig,
	PorchHostState
} from '../lightning/transport/porch-host';
import type { ElectrumTlsConfig } from './electrum-tls-config';
import {
	checkElectrumTls,
	claimElectrumTls,
	electrumTlsModule,
	releaseElectrumTls,
	validateElectrumTlsConfig
} from './electrum-tls-config';
import { createNodeIrohEndpoint } from '../lightning/transport/iroh-node';
import { OfflineReceive } from './offline-receive';
import type { FforReceiveFunding } from './ffor-receive';
import { FforReceiveService } from './ffor-receive';
import * as path from 'path';
import { nodeFs, nodeNet } from '../utils/node-builtins';
import {
	acquireInstanceLock,
	releaseInstanceLock,
	InstanceLockError
} from './instance-lock';
import * as crypto from 'crypto';
import { EventEmitter } from 'events';
import { TypedEmitter } from '../utils/typed-emitter';
import { Wallet } from '../wallet';
import { liveWalletData, refreshLiveWallet } from '../wallet/live-data';
import { getDefaultSendTransaction } from '../shapes/wallet';
import type { EAddressType, ISendTransaction, IUtxo } from '../types/wallet';
import type { ILogger, TLogLevel } from '../logger';
import { LOG_LEVEL_PRIORITY } from '../logger';
import { generateMnemonic } from '../utils/helpers';
import { Network, toBitcoinJsNetwork } from '../network';
import { btcToSats } from '../utils/conversion';
import { BoostError } from '../utils/boost';
import type {
	ChannelIdHex,
	PaymentHashHex,
	TxidHex
} from '../utils/identifiers';
import { txidToDisplayHex } from '../utils/identifiers';
import type {
	ChannelSendQuote,
	ChannelSendQuoteChannel,
	ChannelSendStatus
} from './types';
import type {
	IFormattedTransaction,
	IOnchainFees,
	TMessageDataMap
} from '../types/wallet';
import { EBoostType, EPaymentType } from '../types/wallet';
import { createWalletStorage } from './wallet-storage';
import type { OnchainSweepInfo, OnchainSweepRequest } from './onchain-sweep';
import { OnchainSweeps } from './onchain-sweep';
import { ensurePrivateDir, writeFileAtomic } from './fs-utils';
import { dbRestoreMarkerPath, holdDbRestoredChannels } from './restore';
import {
	capsuleRestoreMarkerPath,
	pendingFinalCapsule,
	optionsForWallet,
	upgradeWalletFile,
	walletRefusal
} from './wallet-upgrade';
import { writeAssetChannelFrame } from './asset-channel-frame';
import {
	backupMacPath,
	deriveBackupMacKey,
	writeBackupMac
} from './backup-mac';
import { deviceBoundRefusal } from './device-bound';
import { readFinalChannelPeers } from './final-channel-peers';
import {
	finalWalletGeneration,
	generateFinalDaemonWallet
} from '../lightning/storage/final-wallet-generation';
import {
	admitsFinalNetwork,
	finalNetworkNamed,
	turnOnMainnetRules,
	underMainnetRules
} from '../lightning/storage/final-wallet-network';
import { bindFinalDaemonView } from '../lightning/storage/final-daemon-admission';
import { requireFinalAssetProvider } from '../lightning/node/final-asset-provider';
import {
	assertLegacyWalletFile,
	hasFinalWalletFormat,
	type IFinalWalletBinding
} from '../lightning/storage/final-wallet-format';
import { nodeWalletFiles } from '../lightning/storage/final-wallet-files';
import { SIGNER_SUFFIX } from '../lightning/storage/final-opening-authority';
import { requireLegacyWallet } from '../lightning/storage/wallet-format-guard';
import {
	finalUnproven,
	finalUnprovenKey
} from '../lightning/storage/final-data-loss';
import { nodeStorageView } from './node-storage-view';
import {
	ENGINE_VERSION,
	ExtensionHost,
	carryExtensionRows,
	validateExtensions
} from './extension';
import type {
	ExtensionFixedOutputFees,
	IBeignetExtension,
	IExtensionAuxiliarySupply,
	IExtensionInfo
} from './extension';
import { EProtocol } from '../types/electrum';
import { LightningNode } from '../lightning/node/lightning-node';
import {
	CommitmentType,
	OutputStatus,
	OutputType
} from '../lightning/chain/types';
import type { ITrackedOutput } from '../lightning/chain/types';
import { DF_DEFAULT_UNPAIRED_SPLICE_DEPTH } from '../lightning/direct-funding/receiver/types';
import { SPLICE_LOCK_DEPTH_ACCEPT_MAX as DF_UNPAIRED_SPLICE_DEPTH_MAX } from '../lightning/message/splice';
import { assertBolt1String } from '../lightning/message/field-rules';
import type { IFforEpochRecord } from '../lightning/ffor/types';
import {
	FforAbortReason,
	FforSlotState,
	FforState,
	isFforConcurrentVersion
} from '../lightning/ffor/types';
import {
	bitmapGet,
	decodeFforSyncReplyMessage
} from '../lightning/ffor/messages';
import type { IFforIssuerStatusResp } from '../lightning/ffor/issuer-messages';
import type { IOffer } from '../lightning/offer/types';
import {
	estimateSpliceTxWeight,
	MAX_SPLICE_FEERATE_PERKW,
	spliceFeeSats
} from '../lightning/channel/splice-weight';
import {
	ASSET_CONVERSION_BUMP_TEXTS,
	ASSET_CONVERSION_CANCEL_TEXTS,
	ASSET_CONVERSION_START_TEXTS
} from '../lightning/channel/asset-conversion-transport';
import { FINAL_CONVERSION_TEXTS } from '../lightning/storage/final-conversion-exits';
import type {
	IEarlierSignatureExport,
	IEarlierSignatureOperatorValues
} from '../lightning/channel/earlier-signature';
import type {
	IConversionBumpResult,
	IConversionCancelResult,
	IConversionStartResult,
	IConversionStatus
} from '../lightning/channel/asset-opening-provider';
import {
	COMPOSITE_SPLICE_RETENTION_MS,
	CompositeSpliceRefusalCode
} from '../lightning/node/composite-splice-engine';
import type {
	ICompositeSpliceRefusal,
	ICompositeSpliceStageEvent
} from '../lightning/node/composite-splice-engine';
import type { ICompositeSpliceRecord } from '../lightning/channel/composite-splice-record';
import {
	conflictedLocalBalanceMsat,
	heldSpliceEntry
} from '../lightning/channel/channel-helpers';
import {
	compositeSpliceStageAtLeast,
	compositeSpliceStageIsTerminal
} from '../lightning/channel/composite-splice-record';
import type { IL402Credential, IL402RequestInit } from '../lightning/l402';
import {
	isPrivateNetworkUrl,
	l402Fetch,
	MemoryL402CredentialStore,
	readCappedBody
} from '../lightning/l402';
import type { IFinalCloseOutput } from '../lightning/channel/final-closes';
import type {
	ChannelKind,
	ICloseStatus,
	ILightningError,
	IPaymentInfo
} from '../lightning/node/types';
import type { IInvoiceInfo } from '../lightning/storage/types';
import type { IPeerTransportOptions } from '../lightning/transport/duplex-transport';
import { normalizeHexPubkey } from '../lightning/validation';
import { FixedOutputFeeError } from '../lightning/wallet/fixed-output-fees';
import { WalletFundingProvider } from '../lightning/wallet/wallet-funding-provider';
import { finalBranchReaders } from '../lightning/storage/final-branch-readers';
import { finalOpeningWalletOutpoints } from '../lightning/storage/final-opening-candidate';
import type {
	IStoredPaymentRef,
	SqliteStorage
} from '../lightning/storage/sqlite-storage';
import type {
	IStorageBackend,
	IWalletDataStorage
} from '../lightning/storage/types';
import {
	hasStorageCapability,
	STORAGE_CORE_MEMBERS
} from '../lightning/storage/capabilities';
import { deriveStorageKey } from '../lightning/storage/encryption';
import { serializePaymentItself } from '../lightning/storage/serialization';
import type { IStaticChannelBackup } from '../lightning/backup/scb';
import { encodeScb, decodeScb } from '../lightning/backup/scb';
import * as bip39 from 'bip39';
import {
	fetchRapidGossipSnapshot,
	DEFAULT_RGS_URL,
	RapidGossipCancelledError
} from '../lightning/gossip/rapid-sync';
import { parseAnnouncedAddress } from '../lightning/gossip/messages';
import type {
	INodeAddress,
	IGraphChannel,
	IChannelUpdateMessage,
	IRoute
} from '../lightning/gossip/types';
import {
	ADDRESS_TYPE_TORV2,
	ADDRESS_TYPE_TORV3,
	CHANNEL_FLAG_DISABLED,
	encodeShortChannelId,
	decodeShortChannelId
} from '../lightning/gossip/types';
import { ElectrumBackend } from '../lightning/chain/electrum-backend';
import {
	Network as LnNetwork,
	DEFAULT_MIN_FINAL_CLTV_EXPIRY
} from '../lightning/invoice/types';
import {
	LnCoinType,
	bip32RootFromSeed,
	deriveLightningKeysFromSeed
} from '../lightning/keys/wallet-keys';
import type {
	GuardianBootDecision,
	GuardianState,
	IGuardianConfigEntry,
	IParsedGuardian,
	IRestoreEvent,
	IRestoreResult,
	GuardianDescriptor,
	GuardianTransportType,
	IBolt8GuardianTransport,
	IGuardianHostEvent,
	IGuardianHostStatus,
	IRotationEvent,
	IGuardianReplicationEvent,
	IAuxiliaryRestoreChannel
} from '../lightning/recovery';
import {
	AuxiliaryGuardianRestoreError,
	AuxiliaryRestoreRefusedError,
	refusedAuxiliaryChannels,
	RestoreRefusedError,
	storedAuxiliaryChannelIds,
	RestoreRotatedError,
	buildGuardianRecovery,
	parseGuardianEntry,
	decodeRecoveryCapsuleBlob,
	restoreBestRecoveryCapsule,
	assertEmptyTarget,
	CapsuleCandidateError,
	chainPromisedQuorum,
	deriveRecoveryMasterKey,
	PEER_STORAGE_SNAPSHOT_INTERVAL_BYTES,
	GuardianClient,
	bolt8GuardianTransport,
	deriveGuardianRoot,
	GuardianRotation,
	RotationRefusedError,
	bindGuardianSet,
	describeRotation,
	loadWriterLease,
	readGuardianSet,
	readRetirePending,
	readRotationIntent,
	retireOutgoingSet,
	deriveRecoveryRoot,
	CRASH_V1_PROFILE,
	JOURNAL_META_KEYS,
	REPLICATION_META_KEYS,
	isOnionV3Hostname,
	parseBolt8GuardianUrl
} from '../lightning/recovery';
import type {
	IPeerDisconnectInfo,
	Socks5ProxyScope
} from '../lightning/transport/peer-manager';
import {
	PeerError,
	PeerErrorCode,
	selectPorchProxy,
	socks5SocketFactory
} from '../lightning/transport/peer-manager';
import {
	JitReceiveError,
	JitReceiveErrorCode
} from '../lightning/liquidity/jit-receive';
import { parsePeerUri } from '../lightning/transport/peer-uri';
import { getPublicKey } from '../lightning/crypto/ecdh';
import type {
	IDfPaymentRecord,
	IDfPrepareResult,
	IDfReceivedRecord,
	IDfSendResult
} from '../lightning/direct-funding';
import {
	DF_HARD_MIN_OFFER_AMOUNT_SAT,
	DF_MAX_REQUEST_TTL_MS,
	DF_POST_WITNESS_STATES,
	DirectFundingError,
	DirectFundingPaymentStore,
	DirectFundingSender,
	chainHashForNetwork
} from '../lightning/direct-funding';
import {
	PrimariesError,
	PrimariesErrorCode,
	PrimariesStore,
	selectReceiveTargets
} from '../lightning/liquidity/primaries';
import {
	JIT_STEER_CODES,
	STEER_BUDGET_MS,
	dialTargetOf,
	noPrimaryAvailable,
	relayAddressOf,
	steerReceive
} from './receive-steering';
import type { ISteerCandidate, ISteerSkip } from './receive-steering';
import { directFundingWallet } from './direct-funding';
import {
	AUTH_KEY_OVERRIDES_STORAGE_KEY,
	PORCH_LINKS_STORAGE_KEY,
	WEBHOOK_SECRETS_STORAGE_KEY
} from './daemon-state-keys';
import type {
	INodeConfig,
	IHoldCancelledEvent,
	IHoldInvoiceStateEvent,
	IStructuredLog,
	IGraphRestoreStats,
	IRebalanceExecutionSummary,
	IRebalanceResult
} from '../lightning/node/types';
import type {
	AuxiliaryForwardGate,
	AuxiliaryPaymentGate
} from '../lightning/node/types';
import {
	AuxiliaryProviderRequiredError,
	InvalidRequestError,
	ChannelFundingUnavailableError,
	ChannelFundingUnavailableCode,
	SpliceRefusalCode,
	PaymentDirection,
	PaymentStatus,
	PaymentWaitTimeoutError
} from '../lightning/node/types';
import {
	isAnchorChannel,
	isOverlayChannel,
	ChannelState
} from '../lightning/channel/types';
import type { ChannelErrorCode } from '../lightning/channel/channel-actions';
import { isRecencyUnproven } from '../lightning/channel/channel-state';
import type { Channel } from '../lightning/channel/channel';
import { decode as decodeInvoice } from '../lightning/invoice/decode';
import { decodeOffer } from '../lightning/offer/decode';
import type { BeignetErrorCodeValue } from './errors';
import {
	BeignetError,
	BeignetErrorCode,
	describeFailureCode,
	isBeignetErrorCode,
	isRetryableError
} from './errors';
import type {
	IPaymentQueueStorage,
	InterruptedPaymentOutcome
} from './payment-queue';
import { PaymentQueue } from './payment-queue';
import type {
	ListenerProblem,
	NodeInfo,
	PeerInfo,
	PorchInfo,
	PorchLinkInfo,
	PorchLinksInfo,
	PorchRelayInfo,
	ChannelInfo,
	PaymentInfo,
	PaymentUnresolved,
	PayAllQuote,
	InvoiceInfo,
	DecodedInvoice,
	SendMaxInfo,
	TxInfo,
	OnchainTxInfo,
	UtxoInfo,
	DescriptorsInfo,
	PsbtBuildInfo,
	PsbtImportInfo,
	BoostResult,
	BoostableTransactions,
	ConsolidateResult,
	BalanceInfo,
	OfferInfo,
	TrustedPeerInfo,
	SpliceResult,
	BootstrapPeerInfo,
	HealthInfo,
	PaymentFilter,
	ForwardsFilter,
	ForwardingEventInfo,
	ForwardingSummaryInfo,
	RouteEstimate,
	NodeStats,
	PaymentProof,
	PaymentProofVerification,
	LiquiditySnapshot,
	FeeSnapshot,
	PaymentEstimate,
	BeignetNodeEvents,
	QueuedPayment,
	ChannelSuggestion,
	ActionLogEntry,
	ReadinessReport,
	ReadinessCheck,
	RetryPaymentOptions,
	RetryPaymentResult,
	IPayInvoiceOptions,
	IOpenChannelOptions,
	PaymentValidation,
	PaymentValidationCheck,
	PaymentValidationStatus,
	ChannelPolicyInfo,
	ChannelPolicyUpdateParams,
	HoldInvoiceInfo,
	HoldInvoiceEvent,
	AssetRestoreRefusal,
	GraphInfo,
	GraphChannelInfo,
	GraphChannelPolicy,
	GraphNodeInfo,
	GraphDescribeResult,
	RouteHop,
	RouteQueryResult,
	RebalancePlanInfo,
	AdvisorRecommendations,
	RebalanceResult,
	RebalanceExecutionSummary,
	TOnchainQuote,
	TChannelFundingQuote,
	DirectFundingConfigInfo,
	DirectFundingRequestInfo,
	PrimariesInfo,
	JitInvoiceInfo,
	JitStatusInfo,
	SwapsStatusInfo,
	JitQuoteInfo
} from './types';

export type LogLevel = TLogLevel;

export interface LogEntry {
	level: LogLevel;
	message: string;
	data?: Record<string, unknown>;
	timestamp: number;
}

/**
 * Options for BeignetNode.create. The Factory table in src/cli/README.md is
 * generated from this interface (`npm run docs:tables`), so the description
 * of each option lives here.
 */
export interface BeignetNodeOptions
	extends IrohDaemonConfig,
		PorchDaemonConfig,
		ElectrumTlsConfig {
	/** Primary-only switch for new private client channels. Default false. */
	waiveClientReserve?: boolean;
	/** BIP39 mnemonic for the wallet and node keys. A new one is generated when omitted. */
	mnemonic?: string;
	/** Required by create(), which throws INVALID_PARAMS without it. */
	network?: 'mainnet' | 'testnet' | 'regtest' | 'signet';
	/** Node alias advertised in node_announcement. */
	alias?: string;
	/**
	 * Directory for the SQLite database and the instance lock, used as given.
	 * Default: `~/.beignet/data/<tag>`, where the tag is the first 16 hex
	 * characters of the mnemonic's SHA-256, so each seed gets its own
	 * database. With `storage` there is no default, and without a dataDir
	 * the node writes no files.
	 */
	dataDir?: string;
	/**
	 * Storage to run on instead of SQLite, such as a MemoryStorage or a
	 * backend over a React Native database. It must implement the walletData
	 * capability, where the node keeps its wallet state, spend ledger and
	 * sweep journal. create() opens it and destroy() closes it. SQLite is
	 * then never loaded, storageEncryption does not apply, the payment queue
	 * is kept in memory, and backupPath, backup() and capsule restore, which
	 * copy or install a SQLite file, are refused.
	 */
	storage?: IStorageBackend & IWalletDataStorage;
	/**
	 * Skip the single-instance lock on the data dir (default false). Leave this
	 * off unless you have a specific reason — two instances sharing one data dir
	 * share a node identity and SQLite DB, which causes connection churn and
	 * risks database corruption.
	 */
	allowMultipleInstances?: boolean;
	/** Electrum server host (default: the network's built-in server). */
	electrumHost?: string;
	/** Electrum server port (default: the built-in server's). */
	electrumPort?: number;
	/** Connect to Electrum over TLS (default: the built-in server's setting). The certificate is checked only with electrumTlsVerify. */
	electrumTls?: boolean;
	/**
	 * Where the wallet sources on-chain fee estimates (default 'auto'):
	 * 'electrum' queries only the connected Electrum server (no clearnet HTTP
	 * leak), 'http' uses mempool.space/blocktank, 'auto' prefers Electrum and
	 * falls back to HTTP when Electrum is unavailable.
	 */
	feeEstimationSource?: 'electrum' | 'http' | 'auto';
	/**
	 * On-chain address type for the wallet (default 'p2wpkh'). 'p2tr' gives
	 * taproot deposit addresses; channel funding and splices can spend both
	 * kinds (issue #548, LFBW port #532 workstream 1F).
	 */
	addressType?: 'p2wpkh' | 'p2tr';
	/** Accept inbound Lightning peers over TCP on this port. Off when unset. */
	listenPort?: number;
	/**
	 * Accept inbound Lightning peers over WebSocket (RFC 6455) on this port.
	 * Opt-in and additive: coexists with the TCP listener on listenPort.
	 */
	websocketPort?: number;
	/** Inbound peer connections (default 125); once this many are up, only
	 *  peers holding a channel with this node are admitted. */
	maxInboundPeers?: number;
	/** Open anchor channels (default true); false opens legacy static_remotekey channels. */
	preferAnchors?: boolean;
	/**
	 * Opt in to an original, freshly generated type-80 wallet: on regtest, or with assetConversion also on mainnet.
	 * An existing wallet is of the kind that its database says, whatever this and assetConversion say.
	 */
	finalTaprootWallet?: boolean;
	/**
	 * Make this wallet one that can hold assets before it starts, in its place: the same words, node, coins, history and open channels.
	 * Nothing happens to one that is. Without a database here it makes the wallet of `mnemonic`.
	 * It refuses with GUARDIANS_ON, RESTORE_PENDING, OLD_ASSET_CHANNEL, WALLET_ROW_UNREADABLE or WALLET_IN_USE, and has changed nothing then.
	 */
	upgradeWallet?: boolean;
	/**
	 * The person's word, for one start, that no other copy of this wallet runs. A wallet that can hold assets, was moved or put back from a copy, and has such a channel open asks for it with WALLET_MOVED.
	 */
	onlyCopy?: boolean;
	/**
	 * The person's word, for one start, to replace a missing, damaged, older, or
	 * outdated opening signer on a generation 6 wallet with open final channels.
	 * Pre-existing open final channels are marked data-loss and wait for each
	 * peer's on-chain close while ordinary channels and on-chain coins continue.
	 */
	acceptLostSigner?: boolean;
	/** Enroll a new regtest wallet for type-80 payments, splicing and closes. */
	finalCommitmentUpdates?: boolean;
	/** Enroll a fresh regtest wallet for dual-funded asset channel opening. */
	dualFundedAssets?: boolean;
	/** Enroll a fresh regtest wallet for asset channel splices. */
	assetSplice?: boolean;
	/** Enroll a fresh regtest wallet for revocable asset payouts across splices. */
	assetSpliceRecovery?: boolean;
	/** Enroll a fresh wallet, on regtest or mainnet, that runs plain final channels and recoverable asset channels side by side. */
	assetConversion?: boolean;
	/**
	 * Accept that the channels of the final wallet that create() is about to
	 * make are lost with its data directory. Needed on mainnet. A later start
	 * does not ask.
	 */
	acceptDeviceBoundChannels?: boolean;
	/**
	 * For a wallet made with assetConversion that runs under mainnet's rules
	 * without an extension for asset channels: the node IDs of the peers it
	 * opens plain final channels with, by either side. With none it opens no
	 * such channel and does not tell its peers that it could. Channels that are
	 * open already do not need it. What is no node ID is left out with a
	 * warning, and the node starts.
	 */
	finalChannelPeers?: string[];
	/**
	 * For tests on regtest: run the final wallet under the rules real blocks
	 * and fees need, with regtest's difficulty as the floor and the Electrum
	 * server's fee estimates. Refused on every other network. The wallet does
	 * not keep it, so each start needs it.
	 */
	mainnetRulesOnRegtest?: boolean;
	/**
	 * option_wumbo (large_channels, default false): advertise the bit and lift
	 * the 2^24 sat funding cap (up to 10 BTC) for peers that also advertise it.
	 */
	largeChannels?: boolean;
	/** Connect to DNS seed peers (BOLT 10) at startup (default false). */
	autoBootstrap?: boolean;
	/** Enable auto-reconnection to peers (default true) */
	autoReconnect?: boolean;
	/**
	 * Periodically bump channel commitment feerates via update_fee (default false).
	 * Off by default — an unsynced fee bump desyncs commitments and breaks HTLCs.
	 */
	autoUpdateChannelFees?: boolean;
	/**
	 * Relay third-party HTLCs, i.e. act as a routing hop (default true). Set false
	 * for a wallet that should not route: every forward is declined up front with
	 * temporary_node_failure and our channel_updates advertise the BOLT 7 disable
	 * bit. Does not affect the node's own sends/receives.
	 */
	forwardingEnabled?: boolean;
	/**
	 * Node-wide default routing fee policy advertised in channel_update, mapped
	 * onto the library's forwarding.feeBaseMsat / forwarding.feePropMillionths /
	 * forwarding.cltvDelta (defaults 1000 / 1 / 40). BOLT 7 encodes them as
	 * u32 / u32 / u16; out-of-range values are refused in init because the wire
	 * write would otherwise wrap or throw only after gossip is being built.
	 * Per-channel overrides via updateChannelPolicy win over these defaults.
	 * Issue #532 workstream 1B.
	 */
	routingFeeBaseMsat?: number;
	/** Proportional routing fee in ppm (default 1); see routingFeeBaseMsat. */
	routingFeePpm?: number;
	/** CLTV delta this node requires on forwards (default 40); see routingFeeBaseMsat. */
	routingCltvDelta?: number;
	/**
	 * Liquidity ads (bLIP-0051, option_will_fund) SELLER policy: answer a
	 * buyer's request_funds by leasing inbound liquidity at these rates, funded
	 * from this wallet. Setting it advertises the option_will_fund feature bit.
	 * Refused in init unless every field is an integer within its wire width
	 * (u16 or u32): the rates are encoded into the SIGNED will_fund record,
	 * where channel_fee_max_base_msat is a tu32 whose encoder silently wraps an
	 * out-of-range value, i.e. the node would sign rates it never configured.
	 */
	leaseRates?: import('../lightning/gossip/types').ILeaseRates;
	/**
	 * JIT channel receive (issue #595). `enabled` turns on the LSP role, which
	 * fronts channel funding with this node's own coins for wallet peers and
	 * charges flatFeeSat + feePpm for it. maxFlatFeeSat / maxFeePpm are the
	 * other role, and apply whether or not the LSP role is on: they cap what
	 * this node accepts when it asks an LSP for a JIT receive of its own.
	 * maxClientFundingSats / maxConcurrentFundings / maxTotalFundingSats bound
	 * what the LSP role fronts (issue #665); unset keeps the library defaults.
	 */
	jitReceive?: {
		/** Run the LSP role. */
		enabled?: boolean;
		/** LSP role: flat part of the opening fee, in sats. */
		flatFeeSat?: number;
		/** LSP role: proportional part of the opening fee, in ppm of the held total. */
		feePpm?: number;
		/** Client role: the largest flat fee this node accepts from an LSP. */
		maxFlatFeeSat?: number;
		/** Client role: the largest proportional fee this node accepts from an LSP. */
		maxFeePpm?: number;
		/** LSP role: the most fronted for one client, open or splice (library default 1,000,000 sats). */
		maxClientFundingSats?: number;
		/** LSP role: opens plus splices in flight at once (library default 3). */
		maxConcurrentFundings?: number;
		/** LSP role: lifetime sats this node may front, counted across restarts. Unbounded when unset. */
		maxTotalFundingSats?: number;
	};
	/**
	 * Reverse swap provider (issue #737): on only with enabled === true. The
	 * numbers are whole sats/blocks; unset ones keep the library defaults.
	 */
	swaps?: {
		/** Serve reverse swaps. */
		enabled?: boolean;
		/** Flat part of the swap fee, in sats (both directions). */
		flatFeeSat?: number;
		/** Proportional part of the swap fee, in ppm (both directions). */
		feePpm?: number;
		/** Smallest swap accepted, in sats. */
		minSat?: number;
		/** Largest swap accepted, in sats. */
		maxSat?: number;
		/** Principal at risk across every unresolved swap, in sats. */
		maxExposureSat?: number;
		/** Swaps whose principal may be at risk at once. */
		maxConcurrent?: number;
		/** Reverse swap: blocks from create to the contract's refund height. */
		refundDeltaBlocks?: number;
		/** Depth a funding output needs before the provider relies on it. */
		fundingConfs?: number;
		/** Depth a spend needs before the provider treats it as the outcome. */
		resolutionConfs?: number;
		/**
		 * The submarine direction (issue #743): a peer locks coins in a
		 * contract, this node pays the peer's invoice and claims them. On
		 * only with submarine === true (and the role enabled); the fee terms
		 * and caps above apply to both directions.
		 */
		submarine?: boolean;
		/** Submarine: blocks between the last possible outgoing HTLC expiry and the refund height (library default 24). */
		claimSafetyBlocks?: number;
		/** Submarine: routing fee this node will spend, per million of the invoice (library default 5000). */
		paymentMaxFeePpm?: number;
		/** Submarine: blocks an unconfirmed claim waits before a rebuild at a higher fee (library default 2). */
		claimBumpIntervalBlocks?: number;
		/** Submarine: blocks from create to the contract's refund height (library default 288). */
		submarineRefundDeltaBlocks?: number;
	};
	/**
	 * Relay direct-funding frames for OTHER nodes (BEIGNET_DF_RELAY, issue
	 * #613). Off by default: forwarding opaque frames between strangers is work
	 * done for other people, metered but not free. The three lanes this node
	 * uses for its own payments and receives are always available.
	 */
	dfRelay?: boolean;
	/**
	 * Smallest direct-funding offer this node will serve (BEIGNET_DF_MIN_AMOUNT).
	 * Values under the 5000 sat protocol floor, zero included, clamp up to it.
	 */
	dfMinAmountSat?: number;
	/**
	 * Request a gossip graph sync from each peer on connect (default true).
	 * Without this the node only knows its own channels and cannot route
	 * multi-hop payments to destinations beyond its direct peers.
	 */
	autoGossipSync?: boolean;
	/**
	 * Download the full network graph via Rapid Gossip Sync on startup (default
	 * true on mainnet). This is the reliable, lightweight way to obtain the graph
	 * needed for multi-hop routing — a few MB over HTTPS instead of crawling p2p
	 * gossip. Set false to rely solely on p2p gossip from peers.
	 */
	rapidGossipSync?: boolean;
	/** Rapid Gossip Sync snapshot URL (defaults to the public LDK endpoint). */
	rapidGossipSyncUrl?: string;
	/**
	 * Signature-verify foreign broadcast gossip at intake (default false).
	 * By default verification is deferred until a gossip query asks for an
	 * entry, which skips nearly the whole first-dump verification cost;
	 * nothing unverified is ever served either way. Set true on relay-class
	 * nodes that serve the graph: intake and restore verify eagerly and
	 * signatureless RGS-primed entries are re-fetched signed from peers.
	 */
	eagerGossipVerify?: boolean;
	/**
	 * Bring back the stored network map in time slices after create()
	 * returns, rather than inside it (default false). For a node that runs
	 * on an app's only JavaScript thread, as a phone wallet's does: a large
	 * map otherwise holds that thread for seconds as the wallet opens. Until
	 * it is back, payments, rebalances and channel suggestions wait for it,
	 * a synchronous route query (estimateRouteFee, probeRoute, queryRoute,
	 * quotePayAll) finishes it first, gossip that would write the graph and
	 * the boot RGS import wait for it, and getGraphInfo() says `restoring`.
	 * The waits are skipped while no restore runs, so a node that restores
	 * inline sees no change. getGraphRestoreStats() is null until then, and
	 * `graph:restored` reports it.
	 */
	deferGraphRestore?: boolean;
	/** Optional error callback — receives all node:error events instead of silently absorbing them */
	onError?: (error: {
		code: string;
		message: string;
		timestamp: number;
		channelId?: ChannelIdHex;
		/** The transaction a broadcast error is about, display order (issue #1062). */
		txid?: TxidHex;
		/** The node still holds that transaction and rebroadcasts it every block. */
		retained?: boolean;
		/** Why the channel refused, when the refusing arm said so (a ChannelErrorCode). */
		channelErrorCode?: ChannelErrorCode;
	}) => void;
	/** Log level (default 'info'). Set to 'silent' to suppress. */
	logLevel?: LogLevel;
	/** Forwarded to LightningNode's wireTrace: log non-gossip wire messages
	 *  (type and length) at info, for every peer (true) or the listed pubkeys. */
	wireTrace?: boolean | string[];
	/**
	 * Leveled diagnostic logger. When set, every log entry that passes
	 * logLevel is forwarded to it (in addition to the 'log' event) and it is
	 * injected into the underlying Wallet and LightningNode. When unset,
	 * behavior is unchanged: BeignetNode only emits 'log' events and the
	 * wallet keeps its default console output.
	 */
	logger?: ILogger;
	/**
	 * Host extensions to run inside this node (docs/EXTENSIONS.md). Each is
	 * attached once the on-chain wallet exists and again after every
	 * in-process rebuild; the daemon serves its routes under `/x/<id>`. A
	 * malformed entry refuses create() with INVALID_PARAMS, and one that
	 * throws while running is reported by `GET /extensions` and left out.
	 */
	extensions?: readonly IBeignetExtension[];
	/** Multiple Electrum servers for failover redundancy */
	electrumServers?: Array<{ host: string; port: number; tls?: boolean }>;
	/** Path for automated periodic backups (enables backup scheduling) */
	backupPath?: string;
	/** Backup interval in milliseconds (default: 6 hours, requires backupPath) */
	backupIntervalMs?: number;
	/**
	 * COMBINED daily spending limit in satoshis, shared by Lightning payments
	 * (payInvoice, sendPaymentAsync, sendKeysend, payOffer, sendToRoute and
	 * the queue) AND external on-chain sends (sendOnchain and sendMaxOnchain,
	 * address-targeted spliceOut and sendDirectFunding, counted as amount +
	 * fee). A Lightning payment reserves its amount plus its routing-fee cap
	 * at admission and is charged its amount plus the fee actually paid when
	 * it settles (issue #1008); sendToRoute reserves and charges what its
	 * first hop carries. A circular rebalance (rebalanceChannel,
	 * executeRebalances) counts its routing fee only. Excluded by design:
	 * consolidateUtxos (self-pay), our own channel opens/splices/funding,
	 * bumpFeeOnchain/boostOnchain (fee-only), and the submarine swap
	 * provider's payment of the counterparty's invoice, which is bounded by
	 * the provider's own per-swap fee cap and by the swap-in it is funded
	 * from rather than by this limit. Resets at midnight UTC.
	 * NOTE: before v0.3.0 this limit covered Lightning only.
	 */
	dailySpendLimitSats?: number;
	/**
	 * Maximum amount in satoshis for a single payment. Rejects any
	 * payInvoice/sendPaymentAsync/sendKeysend/payOffer/sendToRoute call whose
	 * amount plus routing-fee cap exceeds this (issue #1008): the cap is the
	 * caller's maxFeeSats/maxFeeMsat, or the default of 1% of the amount with
	 * a 50 sat floor when none is given. Prevents accidental large payments.
	 * External on-chain sends are capped too: sendOnchain, address-targeted
	 * spliceOut and sendDirectFunding on amount + fee, sendMaxOnchain on the
	 * whole sweep. Circular rebalances are not capped, since the amount
	 * comes back. The submarine swap provider's payment of the counterparty's
	 * invoice is excluded by design: the provider's own per-swap fee cap and
	 * the swap-in it is funded from bound it.
	 */
	maxPaymentSats?: number;
	/** Timeout for connectPeer() in milliseconds (default: 15000) */
	connectTimeoutMs?: number;
	/**
	 * SOCKS5 proxy for reaching Tor `.onion` peers, as "host:port"
	 * (e.g. "127.0.0.1:9050"). Required to connect to peers that only advertise
	 * an onion address. Needs a running Tor daemon/Tor Browser on that port.
	 */
	torProxy?: string;
	/**
	 * Use torProxy for `.onion` peers only and dial public clearnet peers
	 * directly (LND's `tor.skip-proxy-for-clearnet-targets`, "hybrid mode").
	 * Without it every public peer rides the proxy. Private and loopback hosts
	 * are dialed directly either way. Needs torProxy: startup is refused when
	 * this is set without one, since it only chooses which hosts use the
	 * configured proxy. Applies to peer dials and watchtower connections.
	 */
	torProxyOnionOnly?: boolean;
	/**
	 * Addresses to advertise in our node_announcement so remote peers can
	 * discover and dial us, as "host[:port]" strings (port defaults to 9735).
	 * Supports IPv4, "[ipv6]:port", Tor v3 ".onion" and DNS hostnames.
	 * Only announced once the node has at least one public channel.
	 */
	announceAddresses?: string[];
	/**
	 * Watchtowers to ship encrypted justice data to at every revocation, as
	 * "pubkey@host:port" URIs (LND altruist wtwire protocol). Off when empty.
	 */
	watchtowers?: string[];
	/**
	 * Recovery Protocol mode (docs/RECOVERY-PROTOCOL.md section 8). Exact
	 * values 'off' | 'peer-storage' | 'async-remote' | 'quorum'; anything
	 * else is treated as off, the safe fallback (an existing quorum-marked
	 * database still refuses to start unbarriered at the library level).
	 */
	recoveryMode?: string;
	/**
	 * Guardian set for the guardian-backed modes, as
	 * "<64-hex-x-only-pubkey>@<http(s) url>" URIs or structured
	 * { guardianId, url, auth? } entries (crash-v1: exactly three). The
	 * structured form carries the transport credential a retrieved capsule
	 * hands back through revealCapsuleGuardians. A malformed entry throws
	 * rather than silently changing the quorum arithmetic; the daemon
	 * validates these before create so a typo never boots a node.
	 */
	recoveryGuardians?: Array<string | IGuardianConfigEntry>;
	/** Fault-model profile; 'crash-v1' is the only value and the default. */
	recoveryProfile?: string;
	/**
	 * Guardian modes: how often an idle confirmed writer re-asks the guardian
	 * set whether its lease is still current (issue #455). Default 5 minutes;
	 * 0 disables. A proven newer epoch fences exactly as a refused append
	 * would; an outage never changes the gate.
	 */
	recoveryLeaseCheckIntervalMs?: number;
	/**
	 * peer-storage mode: how long a peer's channel_reestablish for a channel
	 * this node has no record of is held before the BOLT 1 error goes out
	 * (issue #462). Default 10 minutes; 0 answers immediately, which is the
	 * pre-#462 conduct. A node restoring over peer_storage boots empty on
	 * purpose and gets the peer's reestablish in the same instant as the
	 * Recovery Capsule that answers it, so failing the channel there
	 * force-closes exactly what the restore is about to resume. Ignored in
	 * every other mode.
	 */
	recoveryReestablishHoldMs?: number;
	/**
	 * peer-storage mode: apply the best Recovery Capsule storage peers
	 * return on a boot whose database is empty, with no operator call, and
	 * rebuild the node in-process on it (issue #690). Local durability has
	 * no fencing, so this automates an unfenced adoption: an old device
	 * still running keeps acting on the same channels. Off by default;
	 * refused outside peer-storage mode.
	 */
	recoveryAutoApply?: boolean;
	/** Settle floor in ms from the first capsule's arrival (default 15000). */
	recoveryAutoApplySettleMs?: number;
	/** Ceiling in ms from the first arrival (default 120000); must be at
	 *  least the settle floor and fit inside recoveryReestablishHoldMs. */
	recoveryAutoApplyMaxWaitMs?: number;
	/**
	 * Serve the reference guardian to other nodes over bolt8 sessions at
	 * this node's Lightning address (docs/RECOVERY-GUARDIAN-WIRE.md 2.7,
	 * issue #699). Needs an inbound listener (listenPort). Independent of
	 * this node's own recovery mode, and kept serving while this node's own
	 * writer lease is quarantined (the guardian-only lane).
	 */
	guardianServe?: boolean;
	/**
	 * FFOR settlement peer role (issue #729): answer ff_init for receivers.
	 * Off by default, since an epoch locks its whole budget of this node's
	 * liquidity.
	 */
	fforSettle?: {
		/** Answer ff_init; only an exact true turns it on. */
		enabled: boolean;
		/** Largest epoch budget accepted, in msat. */
		maxBudgetMsat?: string | number;
		/** Longest epoch accepted, in blocks. */
		maxEpochBlocks?: number;
		/** Smallest base fee accepted, in msat. */
		feeBaseMsat?: number;
		/** Smallest proportional fee accepted, in ppm. */
		feePpm?: number;
	};
	/** Advertise FFOR concurrent receive, feature bits 442/443 (default true). */
	fforConcurrent?: boolean;
	/** Accept new concurrent-profile settlements when fforSettle is on (default true). */
	fforSettleConcurrent?: boolean;
	/**
	 * FFOR receipt witness role: store a receiver-encrypted record of every
	 * delegated preimage this node relays before propagating the fulfil.
	 */
	fforWitness?: {
		/** Run the witness role. */
		enabled: boolean;
		/** Mailboxes this node hosts at once. */
		maxMailboxes?: number;
		/** Bytes all mailboxes may occupy. */
		maxBytes?: number;
	};
	/** FFOR issuer role: answer BOLT 12 invoice requests for offers a receiver delegated to this node. Needs fforWitness. */
	fforIssuer?: boolean;
	/** FFOR settlement peer: policy for funding new receive channels for receivers (BEIGNET_FFOR_RECEIVE_FUNDING). Off unless enabled. */
	fforReceiveFunding?: FforReceiveFunding;
	/** Bearer token every guardian session must present; absent runs open. */
	guardianToken?: string;
	/** Disk one served set may occupy before writes are refused (256 MiB). */
	guardianMaxBytesPerSet?: number;
	/** Sets this node will register (default 16). */
	guardianMaxSets?: number;
	/**
	 * Advertised per-record ciphertext limit (default 4 MiB, which is also
	 * the least a node accepts from a guardian).
	 */
	guardianMaxCiphertextBytes?: number;
	/**
	 * Encrypt the SQLite database at rest with a key derived from the wallet
	 * seed (default true). An existing plaintext database is migrated in place
	 * on first open; restoring a backup requires the same mnemonic. Set false
	 * to keep storage in plaintext.
	 */
	storageEncryption?: boolean;
	/**
	 * BOLT 1 peer storage (default true): push our seed-encrypted static
	 * channel backup to connected peers that advertise option_provide_storage,
	 * store one small blob per channel/trusted peer in return, and keep the
	 * newest valid SCB peers hand back on reconnect (see
	 * getPeerRetrievedBackup). Recovery stays explicit via restoreFromScb.
	 */
	peerStorageEnabled?: boolean;
	/**
	 * Automatic circular rebalancing (default DISABLED). When enabled the node
	 * periodically executes the advisor's rebalance plan, spending at most
	 * budgetSatsPerDay in routing fees per UTC day. Off unless enabled: true.
	 * Each run is an executeRebalances call, so drain mode and
	 * dailySpendLimitSats hold it as they hold a manual one.
	 */
	autoRebalance?: {
		/** Master switch; only an explicit true turns it on. */
		enabled?: boolean;
		/** Most routing fees spent on rebalances per UTC day, in sats (default 1000). */
		budgetSatsPerDay?: number;
		/** Local-balance percent below or above which a channel is imbalanced (default 20). */
		minImbalancePct?: number;
		/** Run interval in ms (default 3,600,000, one hour). */
		intervalMs?: number;
	};
	/**
	 * Automatic routing-fee (ppm) tuning (default DISABLED). When enabled the
	 * node periodically nudges each channel's proportional fee up 25% when its
	 * outbound side is depleted but still forwarding, and down 25% when it saw
	 * no forwards in the window, clamped to [floorPpm, ceilPpm].
	 */
	autoTuneFees?: {
		/** Master switch; only an explicit true turns it on. */
		enabled?: boolean;
		/** Tune interval and forwarding observation window in ms (default six hours). */
		intervalMs?: number;
		/** Lowest ppm the tuner sets (default 1). */
		floorPpm?: number;
		/** Highest ppm the tuner sets (default 10,000). */
		ceilPpm?: number;
	};
}

/**
 * Resolved on every call for the same reason as the config paths (issue #604):
 * a module-level const froze HOME at import time, so a caller that redirected
 * HOME still got the developer's real ~/.beignet/data. Every daemon boot that
 * omits an explicit dataDir lands here, so the freeze put real wallet
 * databases outside the caller's chosen directory.
 */
function defaultDataDir(): string {
	return path.join(
		process.env.HOME || process.env.USERPROFILE || '.',
		'.beignet',
		'data'
	);
}

/**
 * Required when a node first opens a SQLite database, so a node on injected
 * storage loads neither it nor better-sqlite3.
 */
function sqliteStorageClass(): typeof SqliteStorage {
	return (
		require('../lightning/storage/sqlite-storage') as typeof import('../lightning/storage/sqlite-storage')
	).SqliteStorage;
}

/** Why options.storage cannot carry a node, or null when it can. */
function injectedStorageRefusal(storage: unknown): string | null {
	if (typeof storage !== 'object' || storage === null) {
		return 'storage must be a storage backend';
	}
	const methods = storage as Record<string, unknown>;
	const missing = Object.keys(STORAGE_CORE_MEMBERS).filter(
		(member) => typeof methods[member] !== 'function'
	);
	if (missing.length > 0) {
		return `storage does not implement ${missing.join(', ')}`;
	}
	if (!hasStorageCapability(storage as IStorageBackend, 'walletData')) {
		return (
			'storage must implement the walletData capability (saveWalletData, ' +
			'loadWalletData): the node keeps its wallet state, spend ledger and ' +
			'sweep journal there'
		);
	}
	return null;
}

export type RecoveryMode = 'off' | 'peer-storage' | 'async-remote' | 'quorum';

/**
 * Exact values only; anything else is off. The typo-tolerant fallback is
 * safe here because guardians configured alongside an unrecognized mode
 * still refuse daemon startup (guardians require a guardian mode), and an
 * existing quorum-marked database refuses to start unbarriered at the
 * library level, so a typo can never silently downgrade a protected node.
 */
export function parseRecoveryMode(value: string | undefined): RecoveryMode {
	return value === 'peer-storage' ||
		value === 'async-remote' ||
		value === 'quorum'
		? value
		: 'off';
}

/** RestoreRefusedError reasons as daemon error codes (HTTP mapping lives in daemon.ts). */
/** Durable record of a Tier 2 capsule restore's pending database swap. */
interface ICapsuleRestoreMarker {
	version: 1;
	stagedAt: number;
	/** Basename of the fully installed restored database. */
	staged: string;
	/** Basename the previous database is moved aside under. */
	keep: string;
	head: { writerEpoch: string; latestSequence: string };
	tier: 2;
	/** Present when a Tier 2 capsule restore targeted an empty generation 6 wallet. */
	finalGeneration?: 6;
}

/**
 * A capsule guardian descriptor as the daemon reports it: identity and
 * transports only. The capsule may carry a transport credential (wire 2.4);
 * it is encrypted under the node secret for exactly that reason and never
 * leaves the capsule through a readonly route or a log line.
 */
export interface IReportedGuardian {
	guardianId: string;
	transports: Array<{
		type: GuardianTransportType;
		url: string;
	}>;
}

/**
 * Strip userinfo from a URL before it is reported or logged. The parser
 * refuses credentials in guardian URLs, but a descriptor is data from a
 * capsule, and a readonly route must not be the place that leaks one.
 */
/**
 * Issue #2098, step 7: the fields that mark a forward with an asset leg, as
 * the daemon shows them, amounts as decimal strings. Nothing for an
 * ordinary forward, whose row and event keep exactly their old keys.
 */
function forwardMarks(f: {
	auxiliary?: true;
	inAuxiliaryAmount?: bigint;
	inWireAmountMsat?: bigint;
	outAuxiliaryAmount?: bigint;
	outWireAmountMsat?: bigint;
	nextHopScid?: string;
}): Pick<
	ForwardingEventInfo,
	| 'auxiliary'
	| 'inAuxiliaryAmount'
	| 'inWireAmountMsat'
	| 'outAuxiliaryAmount'
	| 'outWireAmountMsat'
	| 'nextHopScid'
> {
	if (f.auxiliary !== true) return {};
	return {
		auxiliary: true,
		...(f.inAuxiliaryAmount !== undefined
			? { inAuxiliaryAmount: f.inAuxiliaryAmount.toString() }
			: {}),
		...(f.inWireAmountMsat !== undefined
			? { inWireAmountMsat: f.inWireAmountMsat.toString() }
			: {}),
		...(f.outAuxiliaryAmount !== undefined
			? { outAuxiliaryAmount: f.outAuxiliaryAmount.toString() }
			: {}),
		...(f.outWireAmountMsat !== undefined
			? { outWireAmountMsat: f.outWireAmountMsat.toString() }
			: {}),
		...(f.nextHopScid !== undefined ? { nextHopScid: f.nextHopScid } : {})
	};
}

function redactUrl(url: string): string {
	try {
		const parsed = new URL(url);
		if (parsed.username === '' && parsed.password === '') return url;
		parsed.username = '';
		parsed.password = '';
		return parsed.toString();
	} catch {
		return '<invalid url>';
	}
}

function redactGuardians(
	descriptors: GuardianDescriptor[]
): IReportedGuardian[] {
	// The decoder shape-checks descriptors (assertGuardianDescriptors), so
	// every entry has an id and at least one transport; the credential stays
	// behind here, both the structured `auth` and anything inside a URL.
	return descriptors.map((g) => ({
		guardianId: g.guardianId,
		transports: g.transports.map((t) => ({
			type: t.type,
			url: redactUrl(t.url)
		}))
	}));
}

/** Same guardian identities, in any order. */
function sameGuardianIds(a: string[], b: string[]): boolean {
	if (a.length !== b.length) return false;
	const sortedA = a.map((id) => id.toLowerCase()).sort();
	const sortedB = b.map((id) => id.toLowerCase()).sort();
	return sortedA.every((id, i) => id === sortedB[i]);
}

const RESTORE_ERROR_CODES: Record<
	RestoreRefusedError['reason'],
	BeignetErrorCodeValue
> = {
	'no-quorum': 'RESTORE_NO_QUORUM',
	'unknown-namespace': 'RESTORE_UNKNOWN_NAMESPACE',
	conflict: 'RESTORE_CONFLICT',
	'cas-exhausted': 'RESTORE_CAS_EXHAUSTED',
	'head-unverifiable': 'RESTORE_HEAD_UNVERIFIABLE',
	'target-unsupported': 'RESTORE_TARGET_UNSUPPORTED',
	rotated: 'RESTORE_ROTATED'
};

/** Rotations followed in one boot or one restore before refusing to follow further. */
const MAX_ROTATION_HOPS = 8;

/**
 * Compute the default per-wallet data directory for a mnemonic.
 *
 * The storage filename is keyed only by network (`<network>.db`), so without
 * per-wallet namespacing every run with the same `dataDir` would open the SAME
 * database and load another seed's channels/balance/identity. Namespacing the
 * default directory by a hash of the mnemonic ensures each seed gets its own
 * database. The hash is one-way — the seed cannot be recovered from the path.
 */
export function defaultDataDirForMnemonic(
	mnemonic: string,
	baseDir: string = defaultDataDir()
): string {
	const walletTag = crypto
		.createHash('sha256')
		.update(mnemonic.normalize('NFKD').trim())
		.digest('hex')
		.slice(0, 16);
	return path.join(baseDir, walletTag);
}

/**
 * Resolve when the given promise settles (either way) or after timeoutMs,
 * whichever comes first; never rejects. Gossip sync deferral waits on this
 * rather than on the RGS promise directly: a failed or hung snapshot download
 * must release deferred syncs, never block them (issue #441). The timer is
 * unref()d so a pending latch cannot hold the process open.
 */
export function gossipPrimeLatch(
	rgs: Promise<unknown>,
	timeoutMs: number
): Promise<void> {
	return new Promise<void>((resolve) => {
		const timer = setTimeout(resolve, timeoutMs);
		timer.unref?.();
		const settle = (): void => {
			clearTimeout(timer);
			resolve();
		};
		rgs.then(settle, settle);
	});
}

/** Format an 8-byte SCID buffer as "<block>x<txIndex>x<outputIndex>". */
export function formatScid(scid: Buffer): string {
	const { block, txIndex, outputIndex } = decodeShortChannelId(scid);
	return `${block}x${txIndex}x${outputIndex}`;
}

/**
 * Parse an SCID from "<block>x<txIndex>x<outputIndex>" or 16-char hex into the
 * 8-byte wire buffer. Throws BeignetError INVALID_PARAMS on malformed input.
 */
export function parseScid(scid: string): Buffer {
	const human = scid.match(/^(\d+)x(\d+)x(\d+)$/);
	if (human) {
		return encodeShortChannelId({
			block: parseInt(human[1], 10),
			txIndex: parseInt(human[2], 10),
			outputIndex: parseInt(human[3], 10)
		});
	}
	if (/^[0-9a-fA-F]{16}$/.test(scid)) {
		return Buffer.from(scid, 'hex');
	}
	throw new BeignetError(
		BeignetErrorCode.INVALID_PARAMS,
		`Invalid short channel id: ${scid} (expected <block>x<txIndex>x<output> or 16-char hex)`
	);
}

/**
 * The BeignetError code for each LightningErrorCode the engine throws out of a
 * send, as payInvoice has always mapped them. Every public payment method
 * routes an engine refusal through this table (issue #991), so a refusal
 * carries the same code, and over HTTP the same status, whichever method or
 * route it came in by.
 */
export const ENGINE_PAYMENT_ERROR_CODES: Readonly<
	Record<string, BeignetErrorCodeValue>
> = {
	PAY_ALL_REVIEW_EXPIRED: 'PAY_ALL_REVIEW_EXPIRED',
	PAY_ALL_REMAINDER: 'PAY_ALL_REMAINDER',
	PAY_ALL_BUDGET_MISMATCH: 'PAY_ALL_BUDGET_MISMATCH',
	NO_ROUTE: 'NO_ROUTE',
	DUPLICATE_PAYMENT: 'DUPLICATE_PAYMENT',
	NO_CHANNEL_TO_HOP: 'PEER_NOT_CONNECTED',
	// The caller's own bounds (#751, #1001): their codes, not a generic
	// failure, so a swap provider can tell "no route under the refund height"
	// from "no route at all", and a fee refusal answers 409 as the rebalance
	// path's always has, rather than the 502 PAYMENT_FAILED that told
	// payInvoiceWithRetry and every daemon client to retry a cap that the
	// same request meets again.
	FEE_EXCEEDS_MAX: 'FEE_EXCEEDS_MAX',
	CLTV_EXCEEDS_MAX: 'CLTV_EXCEEDS_MAX',
	MISSING_AMOUNT: 'INVALID_PARAMS',
	INVALID_INVOICE: 'INVALID_PARAMS',
	// A keysend refused for its own arguments (a destination that is not a
	// 33-byte key, a zero amount): the caller's problem, as MISSING_AMOUNT is.
	INVALID_KEYSEND: 'INVALID_PARAMS',
	INVOICE_EXPIRED: 'INVOICE_EXPIRED'
};

/**
 * Decode a user-supplied BOLT 11 string. The parser throws plain Error, which
 * the daemon scrubs to a generic 500 and logs as an unhandled server fault;
 * a typed INVALID_INVOICE keeps the parser's message and answers 400.
 */
export function decodeInvoiceInput(
	bolt11: string
): ReturnType<typeof decodeInvoice> {
	try {
		return decodeInvoice(bolt11);
	} catch (err: unknown) {
		throw new BeignetError(
			BeignetErrorCode.INVALID_INVOICE,
			`Invalid invoice: ${
				err instanceof Error ? err.message : 'failed to decode'
			}`
		);
	}
}

/**
 * What an msat amount can cost the sat-denominated spending limits, rounded UP.
 * Truncating instead made every sub-satoshi invoice invisible to admission and
 * to the daily total alike: a 999 msat invoice was checked and recorded as 0
 * sats, which skips both limits outright, and any fractional amount above that
 * was understated. Rounding up is the direction a limit has to err in.
 */
export function spendLimitSats(amountMsat: bigint): number {
	return Number((amountMsat + 999n) / 1000n);
}

/**
 * The fee hop `i` of a route kept, in msat: what it received (its own
 * amountToForwardMsat, the amount the previous node forwards TO it) less what
 * it forwarded to the next hop. The final hop keeps nothing, and a record
 * whose hop amounts are missing reports 0 rather than a NaN (issue #1056).
 */
export function hopFeeMsat(
	hops: ReadonlyArray<{ amountToForwardMsat?: bigint }>,
	i: number
): number {
	const received = hops[i]?.amountToForwardMsat;
	const forwarded = hops[i + 1]?.amountToForwardMsat;
	if (typeof received !== 'bigint' || typeof forwarded !== 'bigint') return 0;
	return received > forwarded ? Number(received - forwarded) : 0;
}

/**
 * The amount an invoice payment has to be admitted and accounted for, in sats.
 *
 * The ENCODED amount wins wherever the invoice carries one, because that is
 * what the engine pays: sendPayment applies the caller's override only to an
 * amountless invoice. Preferring the override let `amountSats: 1` — or 0, which
 * skips the checks, the reservation and the accounting entirely — walk a fixed
 * invoice of any size past both limits (issues #526, #528).
 *
 * Zero means there is nothing to admit or record: an amountless invoice with no
 * usable override, which the engine refuses on its own.
 */
export function paymentSpendSats(
	amountMsat: bigint | undefined,
	amountSats?: number
): number {
	return amountMsat !== undefined
		? spendLimitSats(amountMsat)
		: amountSats ?? 0;
}

/**
 * What a Lightning payment has to be admitted for, in sats: the amount that
 * will be paid plus the routing-fee cap the send carries, rounded up together
 * (issue #1008). The fee is money that leaves the node exactly as the amount
 * is, and a cap that both limits never saw let a hostile route hint charge a
 * 4.29M sat fee on a 1 sat invoice. Zero means there is nothing to admit: an
 * amountless invoice with no usable override, which the engine refuses.
 */
export function paymentAdmissionSats(
	payAmountMsat: bigint | undefined,
	maxFeeMsat: bigint
): number {
	if (payAmountMsat === undefined || payAmountMsat <= 0n) return 0;
	return spendLimitSats(payAmountMsat + maxFeeMsat);
}

/**
 * What a settled payment actually cost, in sats, for the ledger to charge in
 * place of the reservation (issue #1008); undefined when the record cannot
 * say, in which case the reservation (amount plus fee cap) stands.
 *
 * A single-path, keysend or BOLT 12 record carries the first-hop amount, fees
 * included, in amountMsat. An MPP record carries the invoice amount there and
 * the sum of its parts' first-hop amounts in sentMsat. An MPP record written
 * before sentMsat existed shows as a route (its first part) whose total
 * differs from the amount, and nothing in it says what the other parts cost.
 */
function sentSats(info: IPaymentInfo): number | undefined {
	// What the node pays itself comes back in, less the fee.
	if (info.itself) return spendLimitSats(info.itself.feeMsat);
	if (info.sentMsat !== undefined) return spendLimitSats(info.sentMsat);
	if (
		info.route?.totalAmountMsat !== undefined &&
		info.route.totalAmountMsat !== info.amountMsat
	) {
		return undefined;
	}
	return spendLimitSats(info.amountMsat);
}

/**
 * A payment's amount as every public surface reports it (history, proof,
 * stats): an outgoing amount is what left the node, fees included, rounded
 * UP; an incoming amount is what the node was credited, rounded down, as the
 * balance does (issue #1185). Truncating the outgoing figure let a send
 * paying 20,001.5 sats from a 50,000 sat balance read 20,001 while the
 * balance fell to 29,998. Rounding up makes one send agree with the balance
 * when the balance held whole sats before it; sub-sat remainders across
 * several sends can still differ from the balance by a sat, which only msat
 * figures reconcile exactly.
 */
function paymentAmountSats(info: IPaymentInfo): number {
	if (info.itself) return spendLimitSats(info.itself.out.msat);
	return info.direction === PaymentDirection.OUTGOING
		? sentSats(info) ?? spendLimitSats(info.amountMsat)
		: Number((info.receivedMsat ?? info.amountMsat) / 1000n);
}

/**
 * Issue #2098, step 9: the fee of an asset payment sent in parts, from its
 * record: what its parts that did not fail asked their first hops to carry
 * over what they were worth (`_auxiliaryPartsSent` beside
 * `_auxiliaryPartAmounts`). Undefined for any other record, and for one
 * whose keys cannot be read, which is then answered as before.
 */
function assetPartsFeeMsat(info: IPaymentInfo): bigint | undefined {
	if (info.direction !== PaymentDirection.OUTGOING || !info.auxiliary) {
		return undefined;
	}
	const rawSent = info.metadata?._auxiliaryPartsSent;
	const rawValues = info.metadata?._auxiliaryPartAmounts;
	if (!rawSent || !rawValues) return undefined;
	try {
		const sent = JSON.parse(rawSent) as Record<
			string,
			{ route?: unknown; failed?: unknown }
		>;
		const values = JSON.parse(rawValues) as Record<string, unknown>;
		let fee = 0n;
		let counted = 0;
		for (const [key, part] of Object.entries(sent)) {
			if (!part || part.failed === true) continue;
			const route = part.route;
			const value = values[key];
			if (typeof route !== 'string' || typeof value !== 'string') {
				return undefined;
			}
			const over = BigInt(route) - BigInt(value);
			fee += over > 0n ? over : 0n;
			counted++;
		}
		return counted > 0 ? fee : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The key a part of an asset payment is recorded under, `<channel
 * hex>:offered-<id>`, from an entry of getAuxiliaryPaymentHtlcs.
 */
function assetPartKey(entry: { channelId: Buffer; htlcId: bigint }): string {
	return `${entry.channelId.toString('hex')}:offered-${entry.htlcId}`;
}

/**
 * The fee a payment paid, in msat, or undefined when the record does not
 * say. An MPP record's route is its first part only, so its fee is what left
 * the node over what the invoice asked (#1008). An incoming payment's fee is
 * a JIT LSP's skim: what the invoice asked over what the node was credited.
 */
function paymentFeeMsat(info: IPaymentInfo): bigint | undefined {
	if (info.itself) return info.itself.feeMsat;
	const parts = assetPartsFeeMsat(info);
	if (parts !== undefined) return parts;
	if (info.sentMsat !== undefined && info.sentMsat >= info.amountMsat) {
		return info.sentMsat - info.amountMsat;
	}
	if (info.receivedMsat !== undefined && info.receivedMsat < info.amountMsat) {
		return info.amountMsat - info.receivedMsat;
	}
	return info.route?.totalFeeMsat;
}

/**
 * Why a payment failed, in words, or undefined when the record does not say.
 * An onion failure code wins; a payment that failed locally has none, and
 * only the engine's failureReason explains it.
 */
function paymentFailureDescription(info: IPaymentInfo): string | undefined {
	if (info.failureCode !== undefined) {
		return describeFailureCode(info.failureCode);
	}
	return info.failureReason || undefined;
}

/** What a payment is to this node: one to itself is neither sent nor received. */
function directionOf(p: IPaymentInfo): PaymentInfo['direction'] {
	return p.itself ? 'ITSELF' : p.direction;
}

/** The directions of a completed payment that pays an invoice of this node. */
const SETTLING = ['INCOMING', 'ITSELF'];

/**
 * Whether a payment record marks its invoice paid: a completed receive for
 * the hash, or a payment of this node to itself. Null and undefined (no
 * record) read as unpaid.
 */
function settlesInvoice(p: IPaymentInfo | null | undefined): boolean {
	return p?.status === 'COMPLETED' && SETTLING.includes(directionOf(p));
}

/**
 * Decode a user-supplied BOLT 12 offer string. Same contract as
 * decodeInvoiceInput: parse failures become a typed INVALID_OFFER (400).
 */
export function decodeOfferInput(
	offerStr: string
): ReturnType<typeof decodeOffer> {
	try {
		return decodeOffer(offerStr);
	} catch (err: unknown) {
		throw new BeignetError(
			BeignetErrorCode.INVALID_OFFER,
			`Invalid offer: ${
				err instanceof Error ? err.message : 'failed to decode'
			}`
		);
	}
}

/**
 * The code a refusal the node cannot currently serve reaches the caller as.
 * INVALID_PARAMS would be a lie for every one of these: the request is well
 * formed, this node cannot serve it as things stand (issue #471).
 */
const FUNDING_UNAVAILABLE_CODES: Record<
	ChannelFundingUnavailableCode,
	BeignetErrorCode
> = {
	[ChannelFundingUnavailableCode.FUNDING_PROVIDER_REQUIRED]:
		BeignetErrorCode.FUNDING_PROVIDER_REQUIRED,
	[ChannelFundingUnavailableCode.INSUFFICIENT_BALANCE]:
		BeignetErrorCode.INSUFFICIENT_BALANCE,
	[ChannelFundingUnavailableCode.FEE_ESTIMATE_NOT_READY]:
		BeignetErrorCode.FEE_ESTIMATE_NOT_READY,
	[ChannelFundingUnavailableCode.CHANNEL_NOT_FOUND]:
		BeignetErrorCode.CHANNEL_NOT_FOUND
};

/**
 * The code a splice refusal reaches the caller as. A splice refusal is
 * returned, not thrown, so nothing above converts it: the two splice routes
 * used to wrap it in a success envelope, which is the one daemon answer where
 * a failure reads as a success (issue #618).
 */
const SPLICE_REFUSAL_CODES: Record<SpliceRefusalCode, BeignetErrorCode> = {
	[SpliceRefusalCode.CHANNEL_NOT_FOUND]: BeignetErrorCode.CHANNEL_NOT_FOUND,
	[SpliceRefusalCode.SPLICING_NOT_NEGOTIATED]:
		BeignetErrorCode.SPLICING_NOT_NEGOTIATED,
	[SpliceRefusalCode.INVALID_PARAMS]: BeignetErrorCode.INVALID_PARAMS,
	[SpliceRefusalCode.INSUFFICIENT_BALANCE]:
		BeignetErrorCode.INSUFFICIENT_BALANCE,
	[SpliceRefusalCode.FUNDING_PROVIDER_REQUIRED]:
		BeignetErrorCode.FUNDING_PROVIDER_REQUIRED,
	[SpliceRefusalCode.SPLICE_BUSY]: BeignetErrorCode.SPLICE_BUSY,
	[SpliceRefusalCode.SPLICE_REFUSED]: BeignetErrorCode.SPLICE_REFUSED
};

/** How long a channel send quote (issue #1922) can be executed. */
export const CHANNEL_SEND_QUOTE_TTL_MS = 2 * 60_000;
/** The most an operator's abort reason may carry; it travels in tx_abort. */
const CHANNEL_SEND_ABORT_REASON_MAX_BYTES = 1024;

const COMPOSITE_REFUSAL_CODES: Record<
	CompositeSpliceRefusalCode,
	BeignetErrorCode
> = {
	[CompositeSpliceRefusalCode.INVALID_PARAMS]: BeignetErrorCode.INVALID_PARAMS,
	[CompositeSpliceRefusalCode.BUSY]: BeignetErrorCode.SPLICE_BUSY,
	[CompositeSpliceRefusalCode.STORAGE_REQUIRED]: BeignetErrorCode.NOT_PERSISTED,
	[CompositeSpliceRefusalCode.CHANNEL_NOT_FOUND]:
		BeignetErrorCode.CHANNEL_NOT_FOUND,
	[CompositeSpliceRefusalCode.NO_ELIGIBLE_CHANNELS]:
		BeignetErrorCode.SPLICE_REFUSED,
	[CompositeSpliceRefusalCode.INSUFFICIENT_BALANCE]:
		BeignetErrorCode.INSUFFICIENT_BALANCE,
	[CompositeSpliceRefusalCode.SINGLE_CHANNEL_SUFFICES]:
		BeignetErrorCode.SPLICE_REFUSED,
	[CompositeSpliceRefusalCode.NOT_FOUND]: BeignetErrorCode.NOT_FOUND,
	[CompositeSpliceRefusalCode.TOO_LATE]: BeignetErrorCode.SPLICE_REFUSED
};

/**
 * A composite splice refusal as the BeignetError the daemon answers with: the
 * engine's code mapped to the error code's status, and the per-channel
 * reasons, when any, appended to the message so a client knows what to fix.
 */
export function compositeSpliceRefusalError(
	refusal: ICompositeSpliceRefusal
): BeignetError {
	const skipped = refusal.skipped?.length
		? `; skipped: ${refusal.skipped
				.map((c) => `${c.channelId.toString('hex').slice(0, 12)}: ${c.reason}`)
				.join(', ')}`
		: '';
	return new BeignetError(
		COMPOSITE_REFUSAL_CODES[refusal.code] ?? BeignetErrorCode.SPLICE_REFUSED,
		`${refusal.error}${skipped}`
	);
}

/** A composite's reservation against the daily spend limit (issue #1922). */
interface ICompositeSpendReservation {
	totalSats: number;
	/** Converted to a recorded spend at RELEASED. */
	charged: boolean;
	/** No longer counted in _pendingSpendSats (charged or released). */
	released: boolean;
}

interface IStoredChannelSendQuote {
	quote: ChannelSendQuote;
	destinationScript: Buffer;
	channelIds: Buffer[];
}

interface IChannelSendRun {
	status: ChannelSendStatus;
	reservation?: ICompositeSpendReservation;
	/** When the run reached a terminal stage, for the retention sweep. */
	endedAt?: number;
}

/**
 * A refusing SpliceResult as the error the daemon answers with, or null for a
 * splice that started. An untyped refusal (an older engine, a code this build
 * does not know) is not silently promoted to a success: it answers the generic
 * SPLICE_REFUSED, which is a 409 and permanent, so a caller neither retries it
 * nor mistakes it for a splice in flight.
 */
export function spliceRefusalError(result: SpliceResult): BeignetError | null {
	if (result.ok) return null;
	const code =
		(result.code && SPLICE_REFUSAL_CODES[result.code]) ||
		BeignetErrorCode.SPLICE_REFUSED;
	return new BeignetError(code, result.error ?? 'Splice refused');
}

/**
 * Run a channel-funding request (open, quote or splice), converting the engine's
 * typed refusals into BeignetErrors that keep their message. The daemon only
 * passes a BeignetError through; anything else is logged as an unhandled fault
 * and scrubbed to a generic 500, which hid honest, actionable refusals such as a
 * push toward a dual-fund peer (issue #464) or a max open on an empty wallet
 * (issue #471). Refusals about the caller's arguments answer INVALID_PARAMS
 * (400); refusals about this node's state or configuration answer a code of
 * their own. Node faults are deliberately not converted: they still scrub.
 */
function fundingOrRefuse<T>(run: () => T): T {
	try {
		return run();
	} catch (err: unknown) {
		if (err instanceof InvalidRequestError) {
			throw new BeignetError(BeignetErrorCode.INVALID_PARAMS, err.message);
		}
		if (err instanceof ChannelFundingUnavailableError) {
			throw new BeignetError(FUNDING_UNAVAILABLE_CODES[err.code], err.message);
		}
		throw err;
	}
}

/** Convert pathfinding route hops to the JSON shape used by the daemon/CLI. */
export function routeHopsToJson(route: IRoute): RouteHop[] {
	return route.hops.map((hop, idx) => {
		// A hop's fee = what it receives minus what it forwards; the final hop
		// forwards nothing so its fee is 0.
		const feeMsat =
			idx < route.hops.length - 1
				? hop.amountToForwardMsat - route.hops[idx + 1].amountToForwardMsat
				: 0n;
		return {
			pubkey: hop.pubkey.toString('hex'),
			shortChannelId: formatScid(hop.shortChannelId),
			amountToForwardMsat: hop.amountToForwardMsat.toString(),
			outgoingCltvValue: hop.outgoingCltvValue,
			feeMsat: feeMsat.toString(),
			cltvExpiryDelta: hop.cltvExpiryDelta
		};
	});
}

/** Convert JSON route hops back to the shape sendPaymentToRoute expects. */
export function jsonToRouteHops(hops: RouteHop[]): Array<{
	pubkey: Buffer;
	shortChannelId: Buffer;
	amountToForwardMsat: bigint;
	outgoingCltvValue: number;
}> {
	return hops.map((hop, idx) => {
		if (!hop.pubkey || !/^[0-9a-fA-F]{66}$/.test(hop.pubkey)) {
			throw new BeignetError(
				BeignetErrorCode.INVALID_PARAMS,
				`Route hop ${idx}: pubkey must be a 33-byte hex string`
			);
		}
		let amountToForwardMsat: bigint;
		try {
			amountToForwardMsat = BigInt(hop.amountToForwardMsat);
		} catch {
			throw new BeignetError(
				BeignetErrorCode.INVALID_PARAMS,
				`Route hop ${idx}: amountToForwardMsat must be a decimal string`
			);
		}
		// BigInt('-1') parses. A negative first hop would have reached the
		// spend accounting as a credit (issue #1017).
		if (amountToForwardMsat < 0n) {
			throw new BeignetError(
				BeignetErrorCode.INVALID_PARAMS,
				`Route hop ${idx}: amountToForwardMsat must not be negative`
			);
		}
		if (
			typeof hop.outgoingCltvValue !== 'number' ||
			!Number.isInteger(hop.outgoingCltvValue) ||
			hop.outgoingCltvValue < 0
		) {
			throw new BeignetError(
				BeignetErrorCode.INVALID_PARAMS,
				`Route hop ${idx}: outgoingCltvValue must be a non-negative integer`
			);
		}
		return {
			pubkey: Buffer.from(hop.pubkey, 'hex'),
			shortChannelId: parseScid(hop.shortChannelId),
			amountToForwardMsat,
			outgoingCltvValue: hop.outgoingCltvValue
		};
	});
}

/** Hard page-size cap for GET /graph/describe (the graph can be huge). */
const GRAPH_DESCRIBE_MAX_LIMIT = 500;

/**
 * One dispatched Lightning payment attempt's claim on the daily budget,
 * whichever path sent it: payInvoice, sendKeysend, payOffer,
 * sendPaymentAsync and sendToRoute all open one at admission, and the
 * payment:sent handler in create() charges it when the payment settles
 * (issue #977).
 *
 * A claim has two lifetimes. Its RESERVATION holds `sats` in
 * _pendingSpendSats so nothing else is admitted against capacity this attempt
 * may still spend, and ends at `expiresAt` or when the engine tells us the
 * attempt dispatched nothing. The RECORD outlives that: a settlement arriving
 * after the reservation lapsed still moved real money, and still has to be
 * charged to the day it lands on.
 */
export interface AsyncSpendClaim {
	/**
	 * The amount plus the routing-fee cap the attempt was admitted for
	 * (issue #1008); for sendToRoute, what its first hop carries. The
	 * settlement charges what was actually sent when the record says, and
	 * this otherwise.
	 */
	sats: number;
	/** Epoch ms at which the reservation lapses (see the TTL below). */
	expiresAt: number;
	/** Whether `sats` is still counted in _pendingSpendSats. */
	reserved: boolean;
	/**
	 * Set on the claims a hash still holds once a settlement of that hash has
	 * been charged to another of them. A boot reconciliation can only tell
	 * that the hash settled, not how many times, so it charges nothing for a
	 * hash whose claims all carry this; an in-process settlement report still
	 * charges one claim per report (issue #977).
	 */
	settled?: boolean;
	/**
	 * Issue #2098, step 9: the part of an asset payment sent in parts this
	 * claim was opened for, as `<channel hex>:offered-<id>`. Such a claim is
	 * released when its part fails, and the settle of the payment charges
	 * the parts that did not.
	 */
	part?: string;
}

/**
 * How long a dispatched async payment keeps HOLDING daily budget. The hold has
 * to outlive the payment's own FAILED report: BOLT 2 has no way to retract an
 * update_add_htlc, so cancelPayment() marks a payment failed while its HTLC is
 * still live (the payment timeouts and the expired-invoice sweep leave such a
 * payment PENDING since #976), and the engine deliberately completes such a
 * payment when the preimage turns up. One full daily window is where the hold
 * ends, because by then the budget
 * the payment was admitted against has itself rolled over.
 *
 * This is emphatically not a claim that the HTLC is dead by then — routing
 * tolerates CLTV lockups of up to a fortnight. It is only the point where
 * pinning a DAILY budget stops making sense, so the claim's record stays behind
 * and a later settlement is charged to the day it actually arrives on.
 */
export const ASYNC_SPEND_CLAIM_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Memory guard on the claim ledger, counted in CLAIMS rather than in payment
 * hashes: resubmitting one invoice claims once per attempt, so a per-hash bound
 * never ran on the case that grows fastest.
 *
 * Records whose reservation has already lapsed are dropped first, since all
 * they can still do is charge a late settlement. Reaching the cap on RESERVED
 * claims refuses the submission instead: releasing a live claim to make room
 * hands back budget an outstanding HTLC can still spend, and failing open is
 * the one direction a spending limit must never fail in.
 */
export const MAX_ASYNC_SPEND_CLAIMS = 4096;

/**
 * Metadata key of the persisted daily spend ledger (issue #977): the day's
 * counters and every open claim, written after each mutation and read back
 * at boot, so a restart within the UTC day neither forgets what the day
 * already spent nor loses the claim a settlement still has to charge.
 */
export const DAILY_SPEND_STATE_KEY = 'daemon:daily-spend:v1';

/** The row under DAILY_SPEND_STATE_KEY. */
export interface PersistedDailySpendState {
	/** Epoch ms of the next midnight UTC, when the counters go back to zero. */
	resetTime: number;
	totalSats: number;
	lightningSats: number;
	onchainSats: number;
	/** paymentHash hex -> that hash's claims, oldest first. */
	claims: Record<string, AsyncSpendClaim[]>;
}

/** Epoch ms of the next midnight UTC, when the daily counters reset. */
const nextUtcMidnight = (): number => {
	const next = new Date();
	next.setUTCHours(24, 0, 0, 0);
	return next.getTime();
};

/**
 * Direct-funding offers remembered as charged to the daily budget. Only a
 * retry of a payment this process already made ever reads one, so the oldest
 * entries are the safe ones to drop.
 */
const MAX_DIRECT_FUNDING_CHARGES = 1024;

/**
 * Default ceiling on an L402 response body. The body is buffered and then
 * re-serialized into the daemon's JSON envelope, so a remote server's response
 * size is a memory cost here, not just a transfer one.
 */
const DEFAULT_L402_MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

const NETWORK_NAMES = ['mainnet', 'testnet', 'signet', 'regtest'] as const;
type NetworkName = (typeof NETWORK_NAMES)[number];

/** Typed `never` so a network missing from a converter's switch fails to compile. */
function unknownNetwork(network: never): never {
	throw new BeignetError(
		'INVALID_PARAMS',
		`unknown network '${String(network)}'`
	);
}

/**
 * Mainnet and regtest are the servers the Bitkit app uses (bitkit-android,
 * `Env.kt`), each with a certificate a public authority signed for its name,
 * so `electrumTlsVerify` passes on them with no pin. They replace
 * `fulcrum.bitkit.blocktank.to:8900`, whose certificate expired on May 10,
 * 2026, and the plaintext `34.65.252.32:18483`, which serves the same regtest
 * chain.
 */
const DEFAULT_ELECTRUM: Record<
	string,
	{ host: string; port: number; useTls: boolean }
> = {
	mainnet: { host: 'bitkit.to', port: 9999, useTls: true },
	testnet: { host: 'electrum.blockstream.info', port: 60002, useTls: true },
	signet: { host: 'mempool.space', port: 60602, useTls: true },
	regtest: {
		host: 'electrs.bitkit.stag0.blocktank.to',
		port: 9999,
		useTls: true
	}
};

/**
 * Resolve a host to a routable IPv4 address. Returns the host unchanged if it is
 * already an IP literal, has no IPv4 record, or resolution fails. Avoids the
 * IPv6 link-local (fe80::…) that mDNS `.local` names often return first, which
 * the Electrum client's bare socket.connect cannot reach (no %zone id).
 */
async function resolveHostToIPv4(host: string): Promise<string> {
	try {
		if (nodeNet().isIP(host)) return host; // already an IP literal
		// Required here: React Native has no dns, and dials the host as given.
		const dns = require('dns') as typeof import('dns');
		const { address } = await dns.promises.lookup(host, { family: 4 });
		return address || host;
	} catch {
		return host;
	}
}

/**
 * Numbers arriving over HTTP are whatever JSON.parse made of them, so `> 0` is
 * not a check: it lets through 0.5 satoshis, Infinity, and 2^60. Reject them at
 * the edge rather than leaving deeper transaction code to trip over them.
 */
/**
 * A direct-funding request's lifetime from the route's `expirySecs`, in
 * milliseconds, or undefined to leave the store's default. Refused rather
 * than clamped above the envelope's ceiling: a caller publishing a request
 * for a week has to know it got a week, not a silently shorter life.
 */
function requestTtlMsOf(expirySecs: unknown): number | undefined {
	if (expirySecs === undefined) return undefined;
	const maxSecs = DF_MAX_REQUEST_TTL_MS / 1000;
	if (
		typeof expirySecs !== 'number' ||
		!Number.isSafeInteger(expirySecs) ||
		expirySecs <= 0 ||
		expirySecs > maxSecs
	) {
		throw new BeignetError(
			BeignetErrorCode.INVALID_PARAMS,
			`expirySecs must be a whole number of seconds from 1 to ${maxSecs}`
		);
	}
	return expirySecs * 1000;
}

function requirePositiveSafeInteger(value: unknown, field: string): number {
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
		throw new BeignetError(
			BeignetErrorCode.INVALID_PARAMS,
			`${field} must be a positive whole number of satoshis`
		);
	}
	return value;
}

/**
 * Refuse an `lspPubkey` option that is not a compressed public key. The type
 * is checked before the pattern: a regex alone reads an array holding one
 * key as its string form and passes it, and the first `.toLowerCase()` on it
 * then surfaces as a server error instead of INVALID_PARAMS.
 */
function checkLspPubkey(value: unknown): void {
	if (value === undefined) return;
	if (typeof value !== 'string' || !/^0[23][0-9a-fA-F]{64}$/.test(value)) {
		throw new BeignetError(
			BeignetErrorCode.INVALID_PARAMS,
			'lspPubkey must be a 33-byte compressed public key (66 hex chars)'
		);
	}
}

/**
 * A satoshi amount that may legitimately be nothing: a fee ceiling of zero
 * ("route for free or fail"), an invoice with no amount, a push of nothing.
 * Everything else requirePositiveSafeInteger refuses is refused here too.
 */
function requireNonNegativeSafeInteger(value: unknown, field: string): number {
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
		throw new BeignetError(
			BeignetErrorCode.INVALID_PARAMS,
			`${field} must be a whole number of satoshis, zero or greater`
		);
	}
	return value;
}

/**
 * Raise a direct-funding minimum to the protocol floor.
 *
 * Below 5000 sat the payer's own share of the transaction fee starts to
 * dominate the payment and a channel is the wrong instrument for it, so the
 * receiver engine enforces the floor whatever it is configured with. Applied at
 * the CLI boundary as well, because the dashboard compares the value it reads
 * back against the one it asked for and would otherwise show a minimum this
 * node does not have.
 */
export function clampDirectFundingMinimum(value: number): number {
	const floor = Number(DF_HARD_MIN_OFFER_AMOUNT_SAT);
	return value > floor ? value : floor;
}

/**
 * Blocks of final-CLTV headroom an invoice may ask payers for. The value goes
 * straight into the BOLT 11 `c` tag, so an absurd one produces a syntactically
 * valid invoice that no sender will pay: 2016 is a fortnight of blocks, well
 * past any real settlement window and under the max_cltv_expiry senders cap
 * whole routes at. Floor 1, since zero leaves no window to claim at all.
 */
const MAX_MIN_FINAL_CLTV_EXPIRY = 2016;

function requireFinalCltvExpiry(value: unknown): number {
	if (
		typeof value !== 'number' ||
		!Number.isInteger(value) ||
		value < 1 ||
		value > MAX_MIN_FINAL_CLTV_EXPIRY
	) {
		throw new BeignetError(
			BeignetErrorCode.INVALID_PARAMS,
			`minFinalCltvExpiry must be an integer between 1 and ` +
				`${MAX_MIN_FINAL_CLTV_EXPIRY} blocks`
		);
	}
	return value;
}

/**
 * Seconds an invoice may stay payable. The BOLT 11 encoder packs whatever
 * number it is given, so -1 and NaN go out as 0 and 1.5 as 1: the payer sees
 * an invoice already expired, or expiring sooner than the one this node
 * records. A year is LND's ceiling for the same field.
 */
const MAX_INVOICE_EXPIRY_SECS = 365 * 24 * 60 * 60;

function requireInvoiceExpiry(value: unknown, field: string): number {
	if (
		typeof value !== 'number' ||
		!Number.isSafeInteger(value) ||
		value < 1 ||
		value > MAX_INVOICE_EXPIRY_SECS
	) {
		throw new BeignetError(
			BeignetErrorCode.INVALID_PARAMS,
			`${field} must be a whole number of seconds between 1 and ` +
				`${MAX_INVOICE_EXPIRY_SECS}`
		);
	}
	return value;
}

/**
 * The BOLT 11 `d` tag's length field counts at most 1023 five-bit words,
 * which is 639 whole bytes. A longer description needs descriptionHash.
 */
const MAX_INVOICE_DESCRIPTION_BYTES = 639;

/**
 * A string bound for an invoice or offer. Invoice and offer encoding refuse
 * one that breaks the BOLT 1 string rule; caught here it is the caller's
 * error rather than an internal one.
 */
function requireBolt1String(value: string | undefined, field: string): void {
	if (typeof value !== 'string') return;
	try {
		assertBolt1String(value, field);
	} catch (err) {
		throw new BeignetError(
			BeignetErrorCode.INVALID_PARAMS,
			(err as Error).message
		);
	}
}

function requireInvoiceDescription(value: string | undefined): void {
	requireBolt1String(value, 'description');
	if (
		typeof value === 'string' &&
		Buffer.byteLength(value, 'utf8') > MAX_INVOICE_DESCRIPTION_BYTES
	) {
		throw new BeignetError(
			BeignetErrorCode.INVALID_PARAMS,
			`description must be at most ${MAX_INVOICE_DESCRIPTION_BYTES} bytes ` +
				'of UTF-8; use descriptionHash for a longer one'
		);
	}
}

/**
 * A millisatoshi field that reaches the library as a bigint but is accepted
 * from callers as a number or a decimal string. BigInt() is the only thing
 * that ever validated it, by throwing, so both spellings are checked here
 * instead: a whole non-negative number, or digits only.
 */
function requireMsatValue(value: number | string, field: string): bigint {
	if (typeof value === 'number') {
		return BigInt(requireNonNegativeSafeInteger(value, field));
	}
	if (typeof value === 'string' && /^[0-9]+$/.test(value)) {
		return BigInt(value);
	}
	throw new BeignetError(
		BeignetErrorCode.INVALID_PARAMS,
		`${field} must be a whole number of millisatoshis, or a string of digits`
	);
}

/**
 * The routing-fee cap a payment carries when its caller passes none (issue
 * #1008): 1% of the amount, rounded up to the msat, and never below 50 sats
 * so that small payments still route. Before this the pay paths handed the
 * engine no cap at all, and a route hint carrying a u32 fee_base_msat of
 * 0xffffffff routed a 4.29M sat fee that neither spending limit ever saw.
 *
 * The default lives here and not in the engine: LightningNode keeps
 * `undefined` as uncapped for library callers.
 */
export const DEFAULT_MAX_FEE_PPM = 10_000;
export const DEFAULT_MAX_FEE_FLOOR_SATS = 50;

export function defaultMaxFeeMsat(amountMsat: bigint): bigint {
	const proportional =
		(amountMsat * BigInt(DEFAULT_MAX_FEE_PPM) + 999_999n) / 1_000_000n;
	const floor = BigInt(DEFAULT_MAX_FEE_FLOOR_SATS) * 1000n;
	return proportional > floor ? proportional : floor;
}

/**
 * The caller's fee cap in msat, from whole sats or from an exact msat figure,
 * or undefined when the caller gave none. Both at once is refused rather than
 * reconciled: a caller that sent two caps has a bug, and silently picking one
 * would hide it (issue #998).
 */
function explicitMaxFeeMsat(
	maxFeeSats: number | undefined,
	maxFeeMsat: number | string | undefined
): bigint | undefined {
	if (maxFeeSats !== undefined && maxFeeMsat !== undefined) {
		throw new BeignetError(
			BeignetErrorCode.INVALID_PARAMS,
			'maxFeeSats and maxFeeMsat are mutually exclusive'
		);
	}
	if (maxFeeMsat !== undefined)
		return requireMsatValue(maxFeeMsat, 'maxFeeMsat');
	if (maxFeeSats !== undefined) {
		return (
			BigInt(requireNonNegativeSafeInteger(maxFeeSats, 'maxFeeSats')) * 1000n
		);
	}
	return undefined;
}

/**
 * The fee cap a payment of `amountMsat` is sent under: the caller's when one
 * was given, else the default for that amount (issue #1008). Never undefined,
 * so no pay path can reach the engine uncapped by omission. With no amount to
 * size it (an amountless invoice with no override, which the engine refuses)
 * the default is its floor.
 */
function resolveMaxFeeMsat(
	maxFeeSats: number | undefined,
	maxFeeMsat: number | string | undefined,
	amountMsat: bigint | undefined
): bigint {
	return (
		explicitMaxFeeMsat(maxFeeSats, maxFeeMsat) ??
		defaultMaxFeeMsat(amountMsat ?? 0n)
	);
}

const satsOf = (coins: readonly IUtxo[]): number =>
	coins.reduce((sum, { value }) => sum + value, 0);

/** A fee rate may be fractional, but it must be a real, positive, finite number. */
function requirePositiveFiniteNumber(value: unknown, field: string): number {
	if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
		throw new BeignetError(
			BeignetErrorCode.INVALID_PARAMS,
			`${field} must be a positive finite number`
		);
	}
	return value;
}

/**
 * The funding amounts every channel-open entry point takes. Guard before
 * BigInt(): a fractional amount throws an uncaught RangeError, and a string
 * amount reaches the spend-limit math where + concatenates instead of adding.
 * Shared so no open path can be added without them (issue #472); zero is left
 * to the engine, which refuses it as a caller-argument refusal.
 */
function requireOpenAmounts(amountSats: unknown, pushSats?: unknown): void {
	if (typeof amountSats !== 'number' || !Number.isSafeInteger(amountSats)) {
		throw new BeignetError(
			BeignetErrorCode.INVALID_PARAMS,
			'amountSats must be an integer number of satoshis'
		);
	}
	if (amountSats < 0) {
		throw new BeignetError(
			BeignetErrorCode.INVALID_PARAMS,
			'amountSats must be >= 0'
		);
	}
	if (
		pushSats !== undefined &&
		(typeof pushSats !== 'number' ||
			!Number.isSafeInteger(pushSats) ||
			pushSats < 0)
	) {
		throw new BeignetError(
			BeignetErrorCode.INVALID_PARAMS,
			'pushSats must be a non-negative integer number of satoshis'
		);
	}
}

/**
 * payInvoice's options from either call form. An options object followed by
 * positional values is refused: one of the two would be dropped, and a dropped
 * fee cap pays under the default one.
 */
function payInvoiceOptions(
	first: IPayInvoiceOptions | number | undefined,
	positional: Omit<IPayInvoiceOptions, 'timeoutMs'>
): IPayInvoiceOptions {
	if (first === null || typeof first !== 'object') {
		return { timeoutMs: first ?? undefined, ...positional };
	}
	if (Object.values(positional).some((value) => value !== undefined)) {
		throw new BeignetError(
			BeignetErrorCode.INVALID_PARAMS,
			'Pass payment options either as an object or positionally, not both'
		);
	}
	return first;
}

/** openChannel's options from either call form, on payInvoiceOptions' terms. */
function openChannelOptions(
	first: IOpenChannelOptions | number | undefined,
	positional: Omit<IOpenChannelOptions, 'pushSats'>
): IOpenChannelOptions {
	if (first === null || typeof first !== 'object') {
		return { pushSats: first ?? undefined, ...positional };
	}
	if (Object.values(positional).some((value) => value !== undefined)) {
		throw new BeignetError(
			BeignetErrorCode.INVALID_PARAMS,
			'Pass channel options either as an object or positionally, not both'
		);
	}
	return first;
}

/**
 * A value the wire carries as a u32 (feerate_perkw, locktime). Buffer's
 * writeUInt32BE truncates 1.5 to 1 and throws on 2^32, and both happen after
 * the channel's state machine has moved, so the bound is enforced here.
 */
function requireU32(
	value: unknown,
	field: string,
	min = 1,
	max = 0xffffffff
): number {
	if (
		typeof value !== 'number' ||
		!Number.isInteger(value) ||
		value < min ||
		value > max
	) {
		throw new BeignetError(
			BeignetErrorCode.INVALID_PARAMS,
			`${field} must be an integer between ${min} and ${max}`
		);
	}
	return value;
}

/**
 * Wire widths of the five option_will_fund lease_rates fields (see
 * encodeLeaseRates in lightning/gossip/types.ts). leaseFeeBaseSat is written
 * as a u32 and channelFeeMaxBaseMsat as a tu32 whose encoder silently WRAPS
 * an out-of-range value, so an unchecked field would land inside a record
 * this node signs (seller) or a fee ceiling it enforces (buyer) holding a
 * different number than the operator wrote.
 */
const LEASE_RATE_FIELD_MAX: ReadonlyArray<
	[keyof import('../lightning/gossip/types').ILeaseRates, number]
> = [
	['fundingWeightWitness', 0xffff],
	['leaseFeeBasis', 0xffff],
	['channelFeeMaxProportionalThousandths', 0xffff],
	['leaseFeeBaseSat', 0xffffffff],
	['channelFeeMaxBaseMsat', 0xffffffff]
];

/**
 * Why a lease-rates value is unacceptable, or null when it is valid. Shared
 * by daemon startup (naming BEIGNET_LEASE_RATES), BeignetNode.init (naming
 * the leaseRates option), and openChannelV2 (naming maxLeaseRates), so every
 * entry path enforces the same field-and-width table (issue #532).
 */
export function leaseRatesRefusal(value: unknown): string | null {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		return (
			'must be a JSON object with fundingWeightWitness, leaseFeeBasis, ' +
			'leaseFeeBaseSat, channelFeeMaxBaseMsat and ' +
			'channelFeeMaxProportionalThousandths'
		);
	}
	const record = value as Record<string, unknown>;
	for (const [field, max] of LEASE_RATE_FIELD_MAX) {
		const v = record[field];
		if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > max) {
			return (
				`${field} must be an integer between 0 and ${max} ` +
				`(got ${String(v)})`
			);
		}
	}
	return null;
}

/**
 * Wire and arithmetic bounds of the JIT receive fee fields. The ack writes
 * flatFeeSat as a u64 and feePpm as a u32, but a ppm above a million is a fee
 * larger than the payment it is taken from, which is not a policy anybody can
 * mean, and it would have the LSP refuse every one of its own fundings.
 */
const JIT_FEE_FIELD_MAX: ReadonlyArray<[string, number]> = [
	['flatFeeSat', 0xffffffff],
	['feePpm', 1_000_000],
	['maxFlatFeeSat', 0xffffffff],
	['maxFeePpm', 1_000_000],
	// Exposure caps (issue #665): satoshi amounts within the safe-integer
	// range, and a small count of fundings in flight at once.
	['maxClientFundingSats', Number.MAX_SAFE_INTEGER],
	['maxConcurrentFundings', 1_000],
	['maxTotalFundingSats', Number.MAX_SAFE_INTEGER]
];

/**
 * Why a JIT receive config is unacceptable, or null when it is valid. Shared
 * by daemon startup (naming the BEIGNET_JIT_* variables) and BeignetNode.init
 * (naming the option), so both entry paths refuse the same values. `enabled`
 * is the only boolean and is checked separately: integerEnv surfaces a partly
 * numeric env value as NaN, which every numeric field below rejects.
 */
export function jitReceiveRefusal(value: unknown): string | null {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		return 'must be an object';
	}
	const record = value as Record<string, unknown>;
	if (record.enabled !== undefined && typeof record.enabled !== 'boolean') {
		return `enabled must be a boolean (got ${String(record.enabled)})`;
	}
	for (const [field, max] of JIT_FEE_FIELD_MAX) {
		const v = record[field];
		if (v === undefined) continue;
		if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > max) {
			return `${field} must be an integer between 0 and ${max} (got ${String(
				v
			)})`;
		}
	}
	return null;
}

/**
 * An engine event payload made safe for JSON.stringify: bigints become
 * decimal strings, Buffers hex, nested objects and arrays walked. Everything
 * else passes through. Used for the JIT and direct-funding progress events
 * (issue #669), whose engines carry satoshi and millisatoshi bigints.
 */
export function jsonSafeEvent(value: unknown): unknown {
	if (typeof value === 'bigint') return value.toString();
	if (Buffer.isBuffer(value)) return value.toString('hex');
	if (Array.isArray(value)) return value.map(jsonSafeEvent);
	if (value && typeof value === 'object') {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
			if (v !== undefined) out[k] = jsonSafeEvent(v);
		}
		return out;
	}
	return value;
}

/** A hold-invoice transition in the wire shape of a GET /invoices/held row. */
export function holdInvoiceEvent(e: IHoldInvoiceStateEvent): HoldInvoiceEvent {
	return {
		paymentHash: e.paymentHash.toString('hex'),
		state: e.state,
		heldAmountMsat: e.heldAmountMsat.toString(),
		htlcCount: e.htlcCount,
		minFinalCltvExpiry: e.minFinalCltvExpiry,
		earliestExpiry: e.earliestExpiry,
		cancelMarginBlocks: e.cancelMarginBlocks,
		cancelHeight: e.cancelHeight,
		...(e.auxiliary === true ? { auxiliary: true as const } : {})
	};
}

/**
 * The BeignetError code for each JitReceiveErrorCode the daemon answers with
 * a reason. FEE_MODE_MISMATCH is left out: an LSP answering against its own
 * protocol is a fault, and is scrubbed like one.
 */
const JIT_RECEIVE_ERROR_CODES: Partial<
	Record<JitReceiveErrorCode, BeignetErrorCodeValue>
> = {
	[JitReceiveErrorCode.DECLINED]: BeignetErrorCode.JIT_REFUSED,
	[JitReceiveErrorCode.QUOTE_ABOVE_MAXIMUM]: BeignetErrorCode.JIT_REFUSED,
	[JitReceiveErrorCode.NO_INTERCEPT_SCID]: BeignetErrorCode.JIT_REFUSED,
	[JitReceiveErrorCode.NEW_CHANNELS_REFUSED]:
		BeignetErrorCode.NEW_CHANNELS_REFUSED,
	[JitReceiveErrorCode.TIMEOUT]: BeignetErrorCode.JIT_TIMEOUT
};

/**
 * The typed refusal a JIT receive request resolves to (issue #671). Over the
 * daemon an untyped error is scrubbed to INTERNAL_ERROR, which is wrong for
 * an ordinary policy refusal such as the LSP's decline. Anything not
 * recognised here stays untyped and is still scrubbed, as a fault should be.
 */
export function jitInvoiceError(err: unknown): unknown {
	if (err instanceof BeignetError) return err;
	if (err instanceof JitReceiveError) {
		const code = JIT_RECEIVE_ERROR_CODES[err.code];
		return code ? new BeignetError(code, err.message) : err;
	}
	if (err instanceof PeerError && err.code === PeerErrorCode.NOT_CONNECTED) {
		return new BeignetError(BeignetErrorCode.PEER_NOT_CONNECTED, err.message);
	}
	return err;
}

/**
 * The operator's cancel rate cap, the owner's 6c decision: 1,000 sat/vB
 * (#2151 Step 6c1). It caps the bump's rate too (#2151 Step 6d, section 9).
 */
const MAX_CONVERSION_CANCEL_SATS_PER_VBYTE = 1000;

/** A conversion command's engine refusals: its exact texts, and those that take a suffix. */
interface IConversionRefusals {
	exact: readonly string[];
	prefixed: readonly string[];
}

/** The cancel's refusals (#2151 Step 6c1, section 9). */
const CANCEL_REFUSALS: IConversionRefusals = {
	exact: [
		ASSET_CONVERSION_CANCEL_TEXTS.notOffered,
		ASSET_CONVERSION_CANCEL_TEXTS.noReleased,
		ASSET_CONVERSION_CANCEL_TEXTS.reverted,
		ASSET_CONVERSION_CANCEL_TEXTS.noInput,
		ASSET_CONVERSION_CANCEL_TEXTS.lockOnDisk,
		ASSET_CONVERSION_CANCEL_TEXTS.exitRequested,
		ASSET_CONVERSION_CANCEL_TEXTS.closeStarted,
		ASSET_CONVERSION_CANCEL_TEXTS.inBlock,
		ASSET_CONVERSION_CANCEL_TEXTS.closedChannel,
		ASSET_CONVERSION_CANCEL_TEXTS.conflicted,
		ASSET_CONVERSION_CANCEL_TEXTS.noChain,
		ASSET_CONVERSION_CANCEL_TEXTS.noFeerate
	],
	prefixed: [
		ASSET_CONVERSION_CANCEL_TEXTS.unreadable,
		ASSET_CONVERSION_CANCEL_TEXTS.hostFailed,
		ASSET_CONVERSION_CANCEL_TEXTS.invalid
	]
};

/** The bump's refusals (#2151 Step 6d, sections 9 and 12.1). */
const BUMP_REFUSALS: IConversionRefusals = {
	exact: [
		ASSET_CONVERSION_BUMP_TEXTS.notOffered,
		ASSET_CONVERSION_BUMP_TEXTS.noMember,
		ASSET_CONVERSION_BUMP_TEXTS.noReleased,
		ASSET_CONVERSION_BUMP_TEXTS.reverted,
		ASSET_CONVERSION_BUMP_TEXTS.notPayer,
		ASSET_CONVERSION_BUMP_TEXTS.noOutput,
		ASSET_CONVERSION_BUMP_TEXTS.notSigned,
		ASSET_CONVERSION_BUMP_TEXTS.lockOnDisk,
		ASSET_CONVERSION_BUMP_TEXTS.exitRequested,
		ASSET_CONVERSION_BUMP_TEXTS.closeStarted,
		ASSET_CONVERSION_BUMP_TEXTS.inBlock,
		ASSET_CONVERSION_BUMP_TEXTS.closedChannel,
		ASSET_CONVERSION_BUMP_TEXTS.cancelled,
		ASSET_CONVERSION_BUMP_TEXTS.conflicted,
		ASSET_CONVERSION_BUMP_TEXTS.noFeerate,
		ASSET_CONVERSION_BUMP_TEXTS.notAbove
	],
	prefixed: [
		ASSET_CONVERSION_BUMP_TEXTS.unreadable,
		ASSET_CONVERSION_BUMP_TEXTS.hostFailed,
		ASSET_CONVERSION_BUMP_TEXTS.invalid
	]
};

/**
 * The start's refusals (#2151 E1, A2.2): every fixed text the transport
 * names, and every text that begins "Asset conversion requires ", which in
 * the engine is always a refusal.
 */
const START_REFUSALS: IConversionRefusals = {
	exact: Object.values(ASSET_CONVERSION_START_TEXTS),
	prefixed: ['Asset conversion requires ']
};

/** A start's agreement reference: 1 to 64 bytes in hex, either case (#2151 E1, A1.4). */
const CONVERSION_REFERENCE = /^(?:[0-9a-fA-F]{2}){1,64}$/;

/**
 * Whether an engine error is one of a conversion command's refusals
 * (#2151 Step 6c1, section 9, and Step 6d, section 9): one of its exact
 * texts, or one of those that take a suffix. The reservation read's own
 * unreadable text (walletHeld) is the unreadable refusal too (v1.2 item 4,
 * and N2 for the bump).
 */
function isConversionRefusal(
	message: string,
	refusals: IConversionRefusals
): boolean {
	return (
		message === FINAL_CONVERSION_TEXTS.walletHeld ||
		refusals.exact.includes(message) ||
		refusals.prefixed.some((p): boolean => message.startsWith(p))
	);
}

/**
 * The operator's rate for a conversion command, as the engine's option
 * (#2151 Steps 6c1 and 6d): none without a rate, so only a missing rate
 * falls back to the estimate; else ceil(satsPerVbyte * 250) sat/kw, so a
 * small positive rate never rounds to 0 (v1.1 item 24). A rate that is not
 * a positive finite number, or is above the cap, is INVALID_PARAMS.
 */
function conversionRateOption(satsPerVbyte?: number): {
	feeratePerKw?: number;
} {
	if (satsPerVbyte === undefined) return {};
	if (
		typeof satsPerVbyte !== 'number' ||
		!Number.isFinite(satsPerVbyte) ||
		satsPerVbyte <= 0
	)
		throw new BeignetError(
			BeignetErrorCode.INVALID_PARAMS,
			'satsPerVbyte must be a positive number'
		);
	if (satsPerVbyte > MAX_CONVERSION_CANCEL_SATS_PER_VBYTE)
		throw new BeignetError(
			BeignetErrorCode.INVALID_PARAMS,
			'satsPerVbyte must be at most ' + MAX_CONVERSION_CANCEL_SATS_PER_VBYTE
		);
	return { feeratePerKw: Math.ceil(satsPerVbyte * 250) };
}

/**
 * A 32-byte channel id as hex. Buffer.from(x, 'hex') silently truncates at the
 * first non-hex character, so an unchecked id reaches the engine as a short
 * buffer and reads as a malformed-argument fault rather than a bad request.
 */
function requireChannelIdHex(value: unknown, field = 'channelId'): Buffer {
	if (typeof value !== 'string' || !/^[0-9a-fA-F]{64}$/.test(value)) {
		throw new BeignetError(
			BeignetErrorCode.INVALID_PARAMS,
			`${field} must be a 64-character hex channel id`
		);
	}
	return Buffer.from(value, 'hex');
}

/**
 * A 32-byte payment hash as hex, checked for the reason requireChannelIdHex
 * checks a channel id: unchecked, a malformed hash decodes to a short buffer
 * that matches nothing, and a cancel or a metadata write answers success.
 */
function requirePaymentHashHex(value: unknown, field = 'paymentHash'): Buffer {
	if (typeof value !== 'string' || !/^[0-9a-fA-F]{64}$/.test(value)) {
		throw new BeignetError(
			BeignetErrorCode.INVALID_PARAMS,
			`${field} must be a 64-character hex payment hash`
		);
	}
	return Buffer.from(value, 'hex');
}

/**
 * A closing or errored channel's local balance as the daemon's errored and
 * pending-close figures count it. A channel held on an adopted splice that
 * can never confirm (issue #2248) counts on the funding the dead splice
 * spent, as getBalance's conflictedBalanceMsat does: its live balance still
 * holds what a splice-in added, whose other coins come back on chain as
 * their pledges lapse, so the live figure would count them twice.
 */
function closingOrErroredLocalMsat(
	node: LightningNode,
	ch: { channelId: Buffer; localBalanceMsat: bigint; fundingConflict?: unknown }
): bigint {
	if (!ch.fundingConflict) return ch.localBalanceMsat;
	const state = node
		.getChannelManager()
		.getChannel(ch.channelId)
		?.getFullState();
	const held = state ? conflictedLocalBalanceMsat(state) : null;
	return held ? held.msat : ch.localBalanceMsat;
}

/**
 * A channel no readiness or capacity surface may count: restored from a
 * Recovery Capsule with no channel_reestablish proving its state current
 * (issue #469), failed because its peer claimed at channel_reestablish that
 * it is behind without proof (issue #907), failed because this node could not
 * produce the per-commitment secret its own channel_reestablish owes (issue
 * #919), or shown by its peer to be one revocation behind, which the peer
 * proved with the secret (issues #905 and #915). The first and the last stay
 * NORMAL and keep their balance and settle the HTLCs they already have; all
 * four take no new ones and are offered to no router, so counting any of them
 * advertises a channel whose acceptsNewHtlcs refuses every add. Read off the wire fields rather than
 * recomputed: these surfaces hold serialized channel info, not Channel
 * objects.
 */
function isHeldRestore(ch: {
	restoreRecencyUnproven?: boolean;
	reestablishRecencyUnproven?: boolean;
	reestablishSecretMissing?: boolean;
	restoreRevokedRisk?: boolean;
}): boolean {
	return (
		ch.restoreRecencyUnproven === true ||
		ch.reestablishRecencyUnproven === true ||
		ch.reestablishSecretMissing === true ||
		ch.restoreRevokedRisk === true
	);
}

/** States a channel never takes a new HTLC from again. */
const CLOSING_CHANNEL_STATES: ReadonlySet<ChannelState> = new Set([
	ChannelState.SHUTTING_DOWN,
	ChannelState.NEGOTIATING_CLOSING,
	ChannelState.CLOSED,
	ChannelState.FORCE_CLOSED,
	ChannelState.ERRORED
]);

/**
 * Whether a channel can still come to take a new HTLC (issue #967): one that
 * is closing, closed or failed cannot, looked through a pending reestablish,
 * and neither can one under a recency hold, which ends only in a close. Nor
 * one held on an adopted splice that can never confirm (issue #2248): only
 * the chain lifts that hold, so a payment fails at once rather than wait.
 */
function canBecomeUsable(channel: Channel): boolean {
	const st = channel.getFullState();
	const effective =
		st.state === ChannelState.AWAITING_REESTABLISH && st.preReestablishState
			? st.preReestablishState
			: st.state;
	return (
		!CLOSING_CHANNEL_STATES.has(effective) &&
		!isRecencyUnproven(st) &&
		heldSpliceEntry(st) === null
	);
}

/**
 * Private trigger for the pay-readiness wait: a channel closed, failed or
 * went away, so "no live channel left" may now hold (issue #967). A symbol,
 * so it is no public event, and shutdown's removeAllListeners() takes its
 * listeners with the rest. Being outside BeignetNodeEvents, it goes through
 * EventEmitter's own methods.
 */
const CHANNELS_CHANGED = Symbol('channels-changed');
const untypedEmitter = EventEmitter.prototype;

/**
 * The refusal an operator force close of a capsule-restored channel gets
 * without the labelled acknowledgement RECOVERY-PROTOCOL 5.6 asks for
 * (issue #469). /channel/forceclose, /ffor/enforce and /ffor/recover with
 * forceCloseIfUnreachable all publish the same commitment, so they all
 * refuse with the same words and name the same flag (issue #908).
 */
const STALE_STATE_FORCE_CLOSE_REFUSAL =
	'This channel was restored from a Recovery Capsule and its state ' +
	'cannot be proven current, so the node will not broadcast its ' +
	'commitment on its own initiative. If the peer holds a newer ' +
	'state, force closing publishes a revoked commitment and the ' +
	'whole channel balance is lost to the justice path. Waiting for ' +
	'the peer to close is the safe outcome. Set ' +
	'acceptStaleStateRisk: true to force close anyway.';

/** Also why such a wallet closes no final channel by itself: see `finalUnproven`. */
const MOVED_FORCE_CLOSE_REFUSAL =
	'This wallet was moved or restored from a copy, and the peer of this ' +
	'channel has not said yet that the state here is the newest. If the copy ' +
	'is an old one, force closing publishes a revoked commitment and the whole ' +
	'channel balance is lost. Connect to the peer and close then. Set ' +
	'acceptStaleStateRisk: true to force close anyway.';

const REESTABLISH_FORCE_CLOSE_REFUSAL =
	'The peer claimed at channel_reestablish that this channel state is ' +
	'behind and showed no proof. Its recency cannot be proven, so the node ' +
	'will not broadcast its commitment on its own initiative. If the claim ' +
	'is true, force closing publishes a revoked commitment and the whole ' +
	'channel balance is lost to the justice path; if the peer is lying, ' +
	'the close is safe. Waiting for the peer to close is the safe outcome. ' +
	'Set acceptStaleStateRisk: true to force close anyway.';

const SECRET_MISSING_FORCE_CLOSE_REFUSAL =
	'This node could not produce the per-commitment secret its own ' +
	'channel_reestablish owes this peer, so local storage is damaged or ' +
	'incomplete and the recency of this channel cannot be proven. The node ' +
	'will not broadcast its commitment on its own initiative. If the stored ' +
	'state is the stale one, force closing publishes a revoked commitment ' +
	'and the whole channel balance is lost to the justice path. Waiting for ' +
	'the peer to close is the safe outcome. Set acceptStaleStateRisk: true ' +
	'to force close anyway.';

/**
 * The same acknowledgement for a whole device rather than one channel
 * (issue #1013). A fenced device was taken over by another holding the
 * same seed, and every update that device made revoked a commitment this
 * one still stores, so its force close is normally a revoked broadcast.
 */
const SUPERSEDED_FORCE_CLOSE_REFUSAL =
	'This device was superseded: another device restored this node from ' +
	'the same seed and took over its channels, so this one is fenced. ' +
	'Every channel update the other device has made revoked a commitment ' +
	'this device still stores. If it has used this channel, force closing ' +
	'here publishes a revoked commitment and the whole channel balance is ' +
	'lost to the justice path. Close the channel from the device that took ' +
	'over, or wait for the peer to close. Set acceptStaleStateRisk: true to ' +
	'force close anyway.';

const UNCONFIRMED_OWNER_FORCE_CLOSE_REFUSAL =
	'This device has not confirmed with its guardians that it still owns ' +
	"this node's channels (the recovery gate is quarantined), so another " +
	'device restored from the same seed may have taken them over. If one ' +
	'has and has used this channel, force closing publishes a revoked ' +
	'commitment and the whole channel balance is lost to the justice path. ' +
	'Waiting for the guardians to confirm this device, or for the peer to ' +
	'close, is the safe outcome. Set acceptStaleStateRisk: true to force ' +
	'close anyway.';

interface IRecencyHold {
	restoreRecencyUnproven?: true;
	reestablishRecencyUnproven?: true;
	reestablishSecretMissing?: true;
}

type FundingAddress =
	| { host: string; port: number }
	| { iroh: { endpointId: string; relayUrl: string } | null };

/** The inbound listeners a node can be asked to bind. */
type ListenerKind = 'tcp' | 'websocket' | 'iroh' | 'porch';

const LISTENER_KINDS: readonly ListenerKind[] = [
	'tcp',
	'websocket',
	'iroh',
	'porch'
];

const LISTENER_HELD_MESSAGE =
	'held by the startup quarantine until writer ownership is confirmed ' +
	'and any startup repair is receipted; it binds then';

const PORCH_LINKS_UNREADABLE =
	'The stored Porch links could not be read, so none is served: which were ' +
	'revoked is not known. Make a link (POST /porch/links/create) to start ' +
	"again; the seed's link stays revoked";

const LISTENER_FENCED_MESSAGE =
	'this node is fenced: another device owns its recovery namespace, so ' +
	'the listener stays down';

function listenerLabel(kind: ListenerKind): string {
	return kind === 'tcp'
		? 'Lightning listener'
		: kind === 'iroh'
		? 'Iroh listener'
		: kind === 'porch'
		? 'Porch listener'
		: 'WebSocket listener';
}

/** How long `connectPeer` waits for a dial unless `connectTimeoutMs` says otherwise. */
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;

/** An asset channel a capsule restore holds, as the daemon answers it. */
export interface IRestoreAssetChannel {
	channelId: ChannelIdHex;
	/** The peer's node id, hex. */
	peerPubkey: string;
	/** The capacity of the channel's funding output. */
	capacitySats: number;
}

/**
 * The mark of a PENDING payment record that a capsule restore left without
 * the channel of its HTLC, as a row carries it. Undefined for every other
 * record, and for a marked one that has since got an outcome.
 */
function paymentUnresolved(
	record: IPaymentInfo
): PaymentUnresolved | undefined {
	if (record.status !== PaymentStatus.PENDING || !record.unresolved) {
		return undefined;
	}
	return {
		code: record.unresolved.code,
		channelIds: record.unresolved.channelIds.map((id) => id as ChannelIdHex)
	};
}

function restoreAssetChannel(
	channel: IAuxiliaryRestoreChannel
): IRestoreAssetChannel {
	return {
		channelId: channel.channelId as ChannelIdHex,
		peerPubkey: channel.peerPubkey,
		capacitySats: Number(channel.capacitySatoshis)
	};
}

/**
 * What a refused capsule restore says of the asset channels it was refused
 * for: the code and the list of `error.details.assetChannels`. Undefined
 * for any other error.
 */
export function assetRestoreRefusalOf(
	err: unknown
): AssetRestoreRefusal | undefined {
	if (
		!(err instanceof BeignetError) ||
		(err.code !== 'ASSET_RESTORE_REFUSED' &&
			err.code !== 'ASSET_PROVIDER_REQUIRED')
	) {
		return undefined;
	}
	const listed = (
		err.details as { assetChannels?: IRestoreAssetChannel[] } | undefined
	)?.assetChannels;
	if (!Array.isArray(listed)) return undefined;
	return {
		code: err.code,
		assetChannels: listed.map((channel) => ({ ...channel }))
	};
}

/**
 * The asset channels a capsule restore run with omitAssetChannels left out:
 * at Tier 2 the ones the engine skipped, and at Tier 1, where the backup is
 * all there is, its entries with an asset channel type.
 */
export function restoreOmittedAssetChannels(result: {
	tier: 1 | 2;
	scb: IStaticChannelBackup;
	omittedAuxiliaryChannels?: IAuxiliaryRestoreChannel[];
}): IRestoreAssetChannel[] {
	if (result.tier === 2) {
		return (result.omittedAuxiliaryChannels ?? []).map(restoreAssetChannel);
	}
	return result.scb.channels
		.filter(
			(entry) =>
				/^([0-9a-f]{2})+$/i.test(entry.channelType) &&
				isOverlayChannel(Buffer.from(entry.channelType, 'hex'))
		)
		.map((entry) => ({
			channelId: entry.channelId as ChannelIdHex,
			peerPubkey: entry.peerNodeId,
			capacitySats: Number(entry.fundingSatoshis)
		}));
}

export class BeignetNode extends TypedEmitter<BeignetNodeEvents> {
	private fforReceiveService?: FforReceiveService;
	private offlineReceive?: OfflineReceive;
	private _primaries?: { store: PrimariesStore; storage: unknown };
	private offlineReceiveTimer?: ReturnType<typeof setInterval>;
	getOfflineReceive(): OfflineReceive {
		if (!this.offlineReceive)
			throw new BeignetError(
				'RECEIVE_UNAVAILABLE',
				'Automatic receiving is unavailable.'
			);
		return this.offlineReceive;
	}
	private stopOfflineReceive(): void {
		this.offlineReceive?.stop();
		if (this.offlineReceiveTimer) clearInterval(this.offlineReceiveTimer);
		this.offlineReceiveTimer = undefined;
	}
	getFforReceiveService(): FforReceiveService {
		if (!this.fforReceiveService)
			throw new BeignetError(
				'RECEIVE_UNAVAILABLE',
				'Automatic receiving is unavailable.'
			);
		return this.fforReceiveService;
	}
	private wallet!: Wallet;
	private node!: LightningNode;
	private storage!: IStorageBackend & IWalletDataStorage;
	/**
	 * Set when create() was given options.storage. Otherwise the storage is
	 * the SqliteStorage this node opened in its dataDir.
	 */
	private storageInjected = false;
	/**
	 * The fenced view of the database the current node was built on (issue
	 * #958). Kept so shutdown can fence it even when the node's own teardown
	 * throws before its close.
	 */
	private _nodeStorageView?: IStorageBackend & IWalletDataStorage;
	/** The host of options.extensions; absent when none were given. */
	private _extensionHost?: ExtensionHost;
	/** Wallet-owned output script that force-close sweeps pay into. */
	private sweepDestinationScript?: Buffer;
	/** Background timer retrying wallet sweep-address resolution (see scheduleSweepAddressRefresh). */
	private _sweepRefreshTimer?: ReturnType<typeof setInterval>;
	/** Background timer waiting for Electrum before fallback-fund recovery (see runFallbackRecoveryWhenConnected). */
	private _fallbackRecoveryTimer?: ReturnType<typeof setInterval>;
	/** The autoRebalance timer, run here rather than in the engine (see initNode). */
	private _autoRebalanceTimer?: ReturnType<typeof setInterval>;
	/**
	 * Bound on the cooperative close's wallet-address lookup (issue #542
	 * review): fetchNextAvailableAddress can enter an Electrum reconnect whose
	 * server_version handshake carries no timeout of its own (the same hazard
	 * HEADER_SUBSCRIBE_GATE_MS bounds in electrum/index.ts), and an unbounded
	 * wait here means the close never reaches the engine and the cached or
	 * funding-key fallbacks never run. Well above the client's own 10s
	 * request timeouts, so a lookup that is merely slow still wins.
	 */
	private _closeAddressLookupTimeoutMs = 15_000;
	/** The startup wallet refresh; waitForInitialSync awaits it (issue #548). */
	private _initialSync?: Promise<void>;
	// ─── Recovery Protocol surface (docs/RECOVERY-PROTOCOL.md section 8) ───
	/** Parsed mode; 'off' unless a recognized mode was configured. */
	private recoveryMode: RecoveryMode = 'off';
	/** Parsed guardian set, kept for the status surface. */
	private recoveryGuardianSet: IParsedGuardian[] = [];
	/** The node-level recovery config fragment initNode passes at construction. */
	private recoveryNodeConfig?: INodeConfig['recovery'];
	/** The asset channel support of the node last built, for a restore to ask. */
	private _restoreAuxiliaryChannels?: INodeConfig['auxiliaryChannels'];
	/** Whether the node being built runs asset channels, and so gets the gate. */
	private _gatesAssetPayments = false;
	/** The extension that supplies the node's asset channels, when one does. */
	private _assetProviderId?: string;
	/** The assembled run decision (guardian modes only). */
	private _recoveryRun?: Extract<GuardianBootDecision, { kind: 'run' }>;
	/** The env named a guardian set the journal has since rotated away from. */
	private _configuredSetStale = false;
	private _rotationInFlight = false;
	private _lastRotationEvent: { type: string; detail: string } | null = null;
	/** A rotation the boot followed from a retired set to the live one (issue #701). */
	private _followedRotation: {
		generation: string;
		from: string[];
		to: string[];
	} | null = null;
	private _retireTimer?: ReturnType<typeof setInterval>;
	private _lastRotationState: ReturnType<typeof describeRotation> = {
		generation: '1',
		pending: null,
		retirePending: false,
		guardianSet: null
	};

	/**
	 * The rotation view for the status route. Once a restore has torn the
	 * node down for a restart the database is closed, so the last reading
	 * stands in until the next boot rereads it.
	 */
	private rotationStateForStatus(): ReturnType<typeof describeRotation> {
		if (this._restartRequired) return this._lastRotationState;
		try {
			this._lastRotationState = describeRotation(this.storage);
		} catch {
			/* closed database: keep the last reading */
		}
		return this._lastRotationState;
	}
	/** Present while this device must restore before it can run. */
	private _restoreDecision?: Extract<
		GuardianBootDecision,
		{ kind: 'restore-required' }
	>;
	/** True from the restore-required decision until initNode completes. */
	private _restorePending = false;
	private _restoreInFlight = false;
	private _lastRestoreEvent?: { type: string; detail: string };
	/** init opts, kept so a restore can run the deferred node construction. */
	private _deferredOpts?: BeignetNodeOptions;
	/** The direct-funding payer, built over the node's own lane registry. */
	private directFundingSender?: DirectFundingSender;
	/** Offers already charged to the daily budget, so a replay is not. */
	private readonly _directFundingCharged = new Set<string>();
	/** Backoff timer for the startup gate confirmation loop. */
	private _confirmTimer?: ReturnType<typeof setTimeout>;
	private _leaseCheckTimer?: ReturnType<typeof setInterval>;
	private _leaseCheckInFlight = false;
	private _leaseCheckIntervalMs = BeignetNode.DEFAULT_LEASE_CHECK_INTERVAL_MS;
	/** peer-storage unknown-reestablish hold window (issue #462). */
	private _reestablishHoldMs = BeignetNode.DEFAULT_REESTABLISH_HOLD_MS;
	// ─── Automatic capsule application, peer-storage mode (issue #690) ───
	/** Configured opt-in: apply the best retrieved capsule on an empty boot. */
	private _recoveryAutoApply = false;
	private _autoApplySettleMs = BeignetNode.DEFAULT_AUTO_APPLY_SETTLE_MS;
	private _autoApplyMaxWaitMs = BeignetNode.DEFAULT_AUTO_APPLY_MAX_WAIT_MS;
	/** True when this boot opened a database with no channel or payment
	 *  state: the only boot that is a restore target. Cleared once a node
	 *  was rebuilt on restored state. */
	private _bootTargetEmpty = false;
	/**
	 * When the emptiness above was latched (issue #906). The new-channel
	 * fence holds an empty boot only while an armed auto-apply lane has yet
	 * to decide, and that hold expires _autoApplyMaxWaitMs after THIS
	 * moment: the lane's own ceiling timer starts at the first capsule
	 * arrival, so a wallet no storage peer ever answers for needs a bound
	 * that does not wait on one.
	 */
	private _bootTargetEmptyAt = 0;
	/** The boot options, kept so the automatic path can rebuild the node
	 *  in-process on the installed database (the guardian restore keeps the
	 *  same options under _deferredOpts for its deferred construction). */
	private _bootOpts?: BeignetNodeOptions;
	private _autoApply: {
		phase: 'idle' | 'settling' | 'applying' | 'applied' | 'refused';
		firstArrivalAt?: number;
		settleUntil?: number;
		lastReason?: string;
		/** Asset channels: set when the apply was refused for the ones the
		 *  capsule holds, with the list the route would answer. */
		refusal?: AssetRestoreRefusal;
		/** Asset channels: the asset entries a Tier 1 apply skipped. */
		skippedAssetChannels?: IRestoreAssetChannel[];
		settleTimer?: ReturnType<typeof setTimeout>;
		ceilingTimer?: ReturnType<typeof setTimeout>;
	} = { phase: 'idle' };
	/** True while a capsule restore rebuilds the node in-process: the
	 *  daemon holds every non-recovery route for that window. */
	private _resuming = false;
	private mnemonic: string;
	private networkName: 'mainnet' | 'testnet' | 'regtest' | 'signet';
	/** Unset only for a node on injected storage that was given none. */
	private dataDir: string | undefined;
	/** Path to the single-instance lock file (null if locking was skipped). */
	private _lockPath: string | null = null;
	/** Bound process-exit handler that releases the lock; removed on destroy. */
	private _lockExitHandler: (() => void) | null = null;
	private destroyed = false;
	private startedAt = Date.now();
	private logLevel: LogLevel = 'info';
	private logger?: ILogger;
	private autoGossipSync = true;
	private rapidGossipSync = true;
	private rapidGossipSyncUrl?: string;
	/**
	 * Cap on how long connect-time gossip sync waits for the boot RGS attempt.
	 * The snapshot fetch's own 60s timeout is idle-socket only, so a trickling
	 * download could otherwise defer sync indefinitely. Static and mutable so
	 * tests can shrink it (the GOSSIP_INTAKE_MAX pattern).
	 */
	static INITIAL_GOSSIP_PRIME_TIMEOUT_MS = 90_000;
	/** Idle writer lease re-check cadence (issue #455). */
	private static readonly DEFAULT_LEASE_CHECK_INTERVAL_MS = 5 * 60_000;
	/**
	 * peer-storage mode: how long an unknown channel's reestablish is held
	 * before the peer is told the channel is unknown (issue #462). Long
	 * enough for an operator to read `capsules` off GET /recovery/status and
	 * run POST /recovery/restore-capsule, short enough that a peer waiting on
	 * a channel this node genuinely never had resolves within one reconnect
	 * cycle.
	 */
	private static readonly DEFAULT_REESTABLISH_HOLD_MS = 10 * 60_000;
	/**
	 * Automatic capsule application (issue #690): the settle floor after the
	 * first capsule arrives, so a replica answering a moment later still
	 * competes, and the ceiling past which peers that never connected are
	 * not waited for. Both sit well inside the reestablish hold above; the
	 * daemon refuses a ceiling that does not.
	 */
	private static readonly DEFAULT_AUTO_APPLY_SETTLE_MS = 15_000;
	private static readonly DEFAULT_AUTO_APPLY_MAX_WAIT_MS = 120_000;
	/** Largest delay Node's timers honor; beyond it they fire after 1 ms. */
	private static readonly MAX_TIMER_MS = 2_147_483_647;
	/**
	 * Non-null only while the boot-time RGS attempt is in flight (mainnet with
	 * rapidGossipSync on). Connect-time gossip sync waits on it so a fresh
	 * node does not request the entire graph from its first peer while RGS is
	 * about to provide the same data; once the graph is primed,
	 * getMissingSCIDs shrinks the p2p request to what RGS lacks (issue #441).
	 * Cleared to null on settle so later reconnects sync immediately.
	 */
	private _initialGossipPrime: Promise<void> | null = null;
	/**
	 * Resolves the boot RGS settlement the latch above waits on. The latch is
	 * installed BEFORE the LightningNode exists (its constructor already
	 * schedules persisted-peer reconnects, so any later install leaves a
	 * window where an early connect sees no latch); the RGS attempt itself
	 * starts further down the boot sequence and releases through this.
	 */
	private _releaseBootRgs: (() => void) | null = null;
	/**
	 * The Rapid Gossip Sync in flight, download and import together, so a
	 * second syncRapidGossip call (POST /gossip/sync-rapid during boot) joins
	 * it instead of applying the same graph twice. Null when none runs.
	 */
	private _rapidGossipSync: Promise<{
		channelsAdded: number;
		updatesApplied: number;
	} | null> | null = null;
	/**
	 * Pubkeys with a deferred gossip sync already queued on the latch. A
	 * connect/disconnect/reconnect churn during the RGS window must produce
	 * one sync per peer, not one per connect: a duplicate initiateGossipSync
	 * resets the same sync state machine mid-handshake and re-sends the
	 * range queries.
	 */
	private readonly _deferredGossipSyncs = new Set<string>();
	private paymentQueue?: PaymentQueue;
	private backupTimer?: ReturnType<typeof setInterval>;
	private backupPath?: string;
	private electrumServerCount = 1;
	private _failoverInProgress = false;
	private _backupPromise?: Promise<void>;
	/** The TCP listener's port, set only once the bind succeeded. */
	private _listenPort?: number;
	private _websocketPort?: number;
	private _irohBound = false;
	private _irohListenError?: ListenerProblem;
	/** True while the node waits at its Porch relays, reachable or not. */
	private _porchBound = false;
	private _porchListenError?: ListenerProblem;
	/** The links served through Porch; set while porchRelays is configured. */
	private _porchLinks?: PorchLinkStore;
	/** Per relay (`ws(s)://name`): whether it is dialed through the proxy. */
	private _porchProxied?: Map<string, boolean>;
	/** The state last logged for each relay, so a count changing is not news. */
	private _porchLogged?: Map<string, PorchHostState>;
	/** The TCP port asked for, bound or not. */
	private _requestedListenPort?: number;
	/** Why a configured listener is not bound (issues #861 and #933). */
	private _listenError?: ListenerProblem;
	private _websocketListenError?: ListenerProblem;
	/** One bind attempt in flight per listener kind. */
	private _listenBinds: Partial<Record<ListenerKind, Promise<void>>> = {};
	/**
	 * Bumped whenever the node's listener state is reset (a rebuild tears
	 * the node down), so an attempt that outlived its node records nothing.
	 */
	private _listenEpoch = 0;
	private _connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS;
	private _dailySpendLimitSats?: number;
	// The daily ledger (issue #977). _dailySpentSats is the combined LN +
	// onchain total; the two source counters below only feed the
	// GET /spend-limit breakdown. Every field down to _asyncSpendClaims is
	// persisted under DAILY_SPEND_STATE_KEY after each mutation and restored
	// at boot, so a restart within the UTC day resumes the day where it was.
	private _dailySpentSats = 0;
	private _dailySpentLightningSats = 0;
	private _dailySpentOnchainSats = 0;
	private _dailySpendResetTime = 0;
	private _pendingSpendSats = 0;
	/**
	 * Channel send (issue #1922): quotes by id until executed or expired,
	 * executions by quote id, and the spend reservation of each composite by
	 * its record id. Declared optional and created on first use: a BeignetNode
	 * built with Object.create (several test fakes) runs no field
	 * initializers.
	 */
	private _channelSendQuotes?: Map<string, IStoredChannelSendQuote>;
	private _channelSends?: Map<string, IChannelSendRun>;
	private _compositeReservations?: Map<string, ICompositeSpendReservation>;
	/** Executions whose start has not returned yet, by quote id: a retry awaits the same one. */
	private _channelSendInflight?: Map<string, Promise<ChannelSendStatus>>;
	/**
	 * Composite starts run one at a time through this node: the engine emits
	 * PLANNED, NEGOTIATING and, when a session refuses to start, ABORTED
	 * synchronously inside start(), before the id comes back, and
	 * _onCompositeSpliceStage binds them to the one run that is starting.
	 */
	private _compositeStartChain?: Promise<void>;
	private _startingChannelSend?: IChannelSendRun | null;
	/**
	 * paymentHash hex -> the budget claim of every Lightning payment attempt
	 * dispatched for that hash, oldest first, whichever path sent it. A
	 * blocking call's own listener may be gone by the time the settlement
	 * lands (a timeout with the HTLC still out, or a restart), so no path
	 * charges its own settlement: the forwarding payment:sent handler
	 * installed in create() charges one claim per settlement, from this
	 * ledger, which is persisted (issue #977). That also keeps the listener
	 * count constant no matter how many payments are in flight.
	 *
	 * A claim's sats stay counted in _pendingSpendSats until its reservation is
	 * released, and a payment reporting FAILED does NOT release it while an
	 * HTLC is still out: the HTLC cannot be retracted and the engine completes
	 * the payment if the preimage turns up, so freeing the budget there let a
	 * caller cancel a live payment to win its daily allowance back and spend
	 * it twice. A reservation ends when a settlement charges it (the hash's
	 * other claims release with it, since the engine reports one settlement
	 * per hash and refuses a re-send of a paid hash), when a failure report
	 * arrives with nothing in flight for the hash any more (the payment:failed
	 * handler in create(), so the release does not depend on a listener that
	 * a timeout or a restart may have removed), or when it expires
	 * (ASYNC_SPEND_CLAIM_TTL_MS). The record itself outlives the reservation
	 * so that a settlement arriving afterwards is still charged, to the day
	 * it arrives on.
	 *
	 * One claim per ATTEMPT, not per hash: a resubmission dispatched while an
	 * earlier attempt's HTLC may still be out there is a second live claim, and
	 * either of them can be the one that settles.
	 */
	private readonly _asyncSpendClaims = new Map<string, AsyncSpendClaim[]>();
	/**
	 * The up-front charges of the rebalances still running, which a new UTC
	 * day starts with. In memory only: after a restart the charge stays with
	 * the day it was persisted to.
	 */
	private _liveRebalanceChargeSats = 0;
	private _maxPaymentSats?: number;
	/** Tail of the queue _runOnchainSend runs whole on-chain sends through. */
	private _onchainSendLock: Promise<unknown> = Promise.resolve();
	/** The provider that the node was made with, which has its rule for the coins. */
	private _fundingProvider?: WalletFundingProvider;
	/**
	 * Paid L402 credentials, so a gated API is paid for once rather than per
	 * request. In memory by design: a credential is a bearer token for paid
	 * access, and where a durable copy lands is a deployment decision.
	 */
	private readonly _l402Credentials = new MemoryL402CredentialStore();
	private _draining = false;
	private peerStorageEnabled = true;
	/** Epoch ms of the last gossip/RGS sync completed this session. */
	private _lastGraphSyncAt?: number;
	/** How long building the last LightningNode took (getGraphRestoreStats). */
	private _nodeConstructMs?: number;
	/** Newest VALID SCB a peer returned via peer storage (never auto-restored). */
	private _peerRetrievedScb: {
		encoded: string;
		createdAt: number;
		fromPeer: string;
		channelCount: number;
		source: 'scb' | 'capsule';
	} | null = null;
	/**
	 * Best Recovery Capsule each peer has returned (spec 5.4): the raw blob
	 * for restoreBestRecoveryCapsule plus its decoded head for the status
	 * route. Never auto-restored.
	 */
	private readonly _peerRetrievedCapsules = new Map<
		string,
		{
			generation: bigint;
			blob: Buffer;
			writerEpoch: bigint;
			latestSequence: bigint;
			inline: boolean;
			channelCount: number;
			/** The guardian locators the capsule names (spec 5.4, issue #457). */
			guardians: GuardianDescriptor[];
			receivedAt: number;
		}
	>();
	/** A non-empty SCB went out to storage peers this run. */
	private _pushedChannelBackup = false;
	private _nodeSecret?: Buffer;
	/** The mnemonic's BIP39 seed once derived; read through walletSeed(). */
	private _walletSeed?: Buffer;
	private generatedFinalBinding?: IFinalWalletBinding;
	private _storageEncryptionKey?: Buffer;
	/**
	 * A Tier 2 capsule restore replaced the database underneath this daemon;
	 * only a restart builds a node on it (see restoreFromCapsules).
	 */
	private _restartRequired = false;
	/** recovery:fenced is relayed once per process, whichever path noticed. */
	private _recoveryFenceRelayed = false;

	private constructor(
		mnemonic: string,
		networkName: 'mainnet' | 'testnet' | 'regtest' | 'signet',
		dataDir: string | undefined
	) {
		super();
		this.mnemonic = mnemonic;
		this.networkName = networkName;
		this.dataDir = dataDir;
	}

	private log(
		level: LogLevel,
		message: string,
		data?: Record<string, unknown>
	): void {
		if (LOG_LEVEL_PRIORITY[level] < LOG_LEVEL_PRIORITY[this.logLevel]) return;
		const entry: LogEntry = { level, message, data, timestamp: Date.now() };
		this.emit('log', entry);
		if (this.logger && level !== 'silent') {
			this.logger[level](message, data);
		}
	}

	static async create(given: BeignetNodeOptions = {}): Promise<BeignetNode> {
		let opts = given;
		try {
			validateIrohConfig(opts);
			validateElectrumTlsConfig(opts);
			validatePorchConfig(opts);
			// The two combinations no proxy setting can rescue: a proxy does
			// not reach a private address, and an onion name resolves nowhere
			// else.
			const porchProxy =
				opts.porchProxy !== undefined
					? parsePorchProxy(opts.porchProxy)
					: undefined;
			for (const entry of porchRelayEntries(opts)) {
				selectPorchProxy(
					parsePorchRelayUrl(entry.url).host,
					opts.porchVia,
					undefined,
					'all',
					porchProxy
				);
			}
		} catch (err) {
			throw new BeignetError('INVALID_PARAMS', (err as Error).message);
		}
		// No default. Mainnet would put real coins under a seed the caller may
		// never have seen. Regtest would open an empty regtest.db for a caller
		// whose node lives in mainnet.db, leaving its channels unwatched.
		if (!opts.network) {
			throw new BeignetError(
				'INVALID_PARAMS',
				"network is required: 'mainnet', 'testnet', 'signet' or 'regtest'"
			);
		}
		// JSON config, BEIGNET_NETWORK and CLI flags are not type checked, and
		// the lock and database below are named after this value.
		if (!NETWORK_NAMES.includes(opts.network)) {
			throw new BeignetError(
				'INVALID_PARAMS',
				`unknown network '${opts.network}': expected 'mainnet', 'testnet', 'signet' or 'regtest'`
			);
		}
		const networkName = opts.network;
		// Before the lock and the database: a description the node cannot
		// serve is refused with nothing held.
		if (opts.extensions !== undefined) validateExtensions(opts.extensions);
		if (opts.storage !== undefined) {
			requireLegacyWallet(opts.storage);
			const refusal = injectedStorageRefusal(opts.storage);
			if (refusal !== null) throw new BeignetError('INVALID_PARAMS', refusal);
			if (opts.backupPath !== undefined) {
				throw new BeignetError(
					'INVALID_PARAMS',
					'backupPath copies the SQLite database, so it does not apply with storage'
				);
			}
			if (opts.recoveryAutoApply === true) {
				throw new BeignetError(
					'INVALID_PARAMS',
					'recoveryAutoApply installs a SQLite database, so it does not apply with storage'
				);
			}
			if (opts.guardianServe && !opts.dataDir) {
				throw new BeignetError(
					'INVALID_PARAMS',
					'guardianServe keeps the sets it serves under dataDir, so with storage it needs one'
				);
			}
		}
		for (const name of [
			'upgradeWallet',
			'onlyCopy',
			'acceptLostSigner'
		] as const)
			if (opts[name] !== undefined && typeof opts[name] !== 'boolean')
				throw new BeignetError('INVALID_PARAMS', `${name} must be a boolean`);
		const { mnemonic: words } = opts;
		if (words && !opts.storage && opts.storageEncryption !== false) {
			opts = optionsForWallet(
				{ ...opts, mnemonic: words },
				path.join(
					opts.dataDir || defaultDataDirForMnemonic(words),
					`${networkName}.db`
				)
			);
		} else if (opts.upgradeWallet)
			throw new BeignetError(
				'INVALID_PARAMS',
				'upgradeWallet needs the mnemonic of the wallet, and its encrypted SQLite database'
			);
		if (
			opts.finalCommitmentUpdates !== undefined &&
			(typeof opts.finalCommitmentUpdates !== 'boolean' ||
				(opts.finalCommitmentUpdates && opts.finalTaprootWallet !== true))
		)
			throw new BeignetError(
				'INVALID_PARAMS',
				'Final commitment updates require an enrolled final wallet'
			);
		if (
			opts.dualFundedAssets !== undefined &&
			(typeof opts.dualFundedAssets !== 'boolean' ||
				(opts.dualFundedAssets &&
					(opts.finalTaprootWallet !== true || opts.finalCommitmentUpdates)))
		)
			throw new BeignetError(
				'INVALID_PARAMS',
				'Dual-funded assets require a separately enrolled final wallet'
			);
		const spliceModes = [opts.assetSplice, opts.assetSpliceRecovery];
		if (
			spliceModes.some(
				(mode) => mode !== undefined && typeof mode !== 'boolean'
			) ||
			(spliceModes.includes(true) &&
				(opts.finalTaprootWallet !== true ||
					opts.finalCommitmentUpdates ||
					opts.dualFundedAssets ||
					(opts.assetSplice && opts.assetSpliceRecovery)))
		)
			throw new BeignetError(
				'INVALID_PARAMS',
				'Asset splicing requires a separately enrolled final wallet'
			);
		if (
			opts.assetConversion !== undefined &&
			(typeof opts.assetConversion !== 'boolean' ||
				(opts.assetConversion &&
					(opts.finalTaprootWallet !== true ||
						opts.finalCommitmentUpdates ||
						opts.dualFundedAssets ||
						opts.assetSplice ||
						opts.assetSpliceRecovery)))
		)
			throw new BeignetError(
				'INVALID_PARAMS',
				'Asset conversion requires a separately enrolled final wallet'
			);
		if (
			opts.mainnetRulesOnRegtest !== undefined &&
			(typeof opts.mainnetRulesOnRegtest !== 'boolean' ||
				(opts.mainnetRulesOnRegtest &&
					(opts.finalTaprootWallet !== true || opts.network !== 'regtest')))
		)
			throw new BeignetError(
				'INVALID_PARAMS',
				'mainnetRulesOnRegtest requires a final wallet on regtest'
			);
		if (
			opts.finalTaprootWallet !== undefined &&
			typeof opts.finalTaprootWallet !== 'boolean'
		)
			throw new BeignetError(
				'INVALID_PARAMS',
				'finalTaprootWallet must be a boolean'
			);
		if (
			opts.finalTaprootWallet &&
			(!admitsFinalNetwork(
				finalWalletGeneration(
					opts.finalCommitmentUpdates,
					opts.dualFundedAssets,
					opts.assetSplice,
					opts.assetSpliceRecovery,
					opts.assetConversion
				),
				networkName
			) ||
				opts.storage ||
				opts.storageEncryption === false ||
				(opts.recoveryMode !== undefined &&
					opts.recoveryMode !== 'off' &&
					!(
						opts.assetConversion === true &&
						opts.recoveryMode === 'peer-storage'
					)) ||
				(opts.recoveryAutoApply && opts.assetConversion !== true) ||
				opts.recoveryGuardians?.length)
		)
			throw new BeignetError(
				'INVALID_PARAMS',
				'Final wallet requires regtest, or mainnet with assetConversion, encrypted local SQLite and full database backup'
			);
		if (
			opts.finalTaprootWallet &&
			opts.mnemonic !== undefined &&
			!bip39.validateMnemonic(opts.mnemonic)
		)
			throw new BeignetError('INVALID_PARAMS', 'Invalid final wallet mnemonic');
		if (opts.finalTaprootWallet && opts.mnemonic === undefined) {
			const refusal = deviceBoundRefusal(
				finalNetworkNamed(networkName)!,
				opts.acceptDeviceBoundChannels === true,
				'acceptDeviceBoundChannels: true'
			);
			if (refusal) throw new BeignetError('INVALID_PARAMS', refusal);
		}
		const fresh =
			opts.finalTaprootWallet && opts.mnemonic === undefined
				? generateFinalDaemonWallet(
						opts.finalCommitmentUpdates,
						opts.dualFundedAssets,
						opts.assetSplice,
						opts.assetSpliceRecovery,
						opts.assetConversion,
						finalNetworkNamed(networkName)
				  )
				: undefined;
		const mnemonic = fresh?.mnemonic ?? (opts.mnemonic || generateMnemonic());
		// Before the lock and the database, so a node refused for another
		// node's Electrum TLS setting leaves nothing held. initNode claims it.
		try {
			checkElectrumTls(networkName, opts);
		} catch (err) {
			throw new BeignetError('INVALID_PARAMS', (err as Error).message);
		}
		// Namespace the default storage per-wallet so different mnemonics never
		// share a database (which would load another seed's channels/identity).
		// An explicit dataDir is respected as-is (one wallet per dataDir).
		const dataDir =
			opts.dataDir ||
			(opts.storage ? undefined : defaultDataDirForMnemonic(mnemonic));

		// Owner-only data directory (issue #1004): the database's lookup
		// columns are plaintext, and mkdir leaves an existing directory's bits
		// alone, so one created by an older release under umask 022 is
		// tightened here. A refused chmod is logged once the logger is wired.
		const dirMode =
			dataDir === undefined ? undefined : ensurePrivateDir(dataDir);

		const instance = new BeignetNode(mnemonic, networkName, dataDir);
		instance.generatedFinalBinding = fresh?.binding;
		try {
			await instance.init(opts);
		} catch (err) {
			// A final wallet's database opens once at a time, in this process
			// too, so a refused start gives it back for the next one (#2403).
			if (opts.finalTaprootWallet)
				await instance.destroy().catch((): void => undefined);
			throw err;
		}
		if (dirMode?.error) {
			instance.log('warn', 'Could not restrict data directory permissions', {
				dataDir,
				error: dirMode.error.message
			});
		}
		return instance;
	}

	/**
	 * Open the SQLite database in dataDir, finishing a staged capsule swap
	 * first and holding the channels of a database restored from a backup.
	 */
	private openSqliteStorage(opts: BeignetNodeOptions): void {
		const networkName = this.networkName;
		const dbPath = path.join(this.requireDataDir(), `${networkName}.db`);

		// Backward-compat notice: earlier versions stored every wallet in a single
		// shared `<network>.db` under the default data dir. That meant any mnemonic
		// loaded another seed's channels. Storage is now namespaced per-wallet, so
		// pre-existing data at the legacy path is no longer auto-loaded — surface it
		// rather than silently appearing to have lost the channels.
		if (!opts.dataDir) {
			const fs = nodeFs();
			const legacyDir = defaultDataDir();
			const legacyDb = path.join(legacyDir, `${networkName}.db`);
			if (fs.existsSync(legacyDb) && !fs.existsSync(dbPath)) {
				const legacyMsg =
					`[beignet] Found a legacy shared database at ${legacyDb}. ` +
					`Storage is now per-wallet (${dbPath}), so it is no longer auto-loaded. ` +
					`If it held this wallet's channels, re-run with dataDir set to "${legacyDir}" to use it.`;
				this.log('warn', legacyMsg);
				if (!this.logger) {
					// Preserve the historical console notice when no logger is injected.
					// eslint-disable-next-line no-console
					console.warn(legacyMsg);
				}
			}
		}

		// Encryption at rest (default on): derive the storage key from the BIP39
		// seed of the wallet mnemonic - the same seed material the Lightning and
		// on-chain keys derive from - so DB files and backups are unreadable
		// without the mnemonic. Pre-existing plaintext rows migrate on open().
		let encryptionKey: Buffer | undefined;
		if (opts.storageEncryption ?? true) {
			encryptionKey = deriveStorageKey(this.walletSeed());
		}

		if (nodeFs().existsSync(dbPath + '.restoring-pair'))
			throw new BeignetError(
				'RESTORE_PENDING',
				'Pair installation was interrupted. Run restore db again before starting.'
			);
		this._storageEncryptionKey = encryptionKey;
		if (opts.finalTaprootWallet) {
			const Sqlite = sqliteStorageClass();
			const nodeId = getPublicKey(this.nodeSecret()).toString('hex');
			const binding: IFinalWalletBinding = {
				encryptionKey: encryptionKey!,
				finalCommitmentUpdates: opts.finalCommitmentUpdates,
				dualFundedAssets: opts.dualFundedAssets,
				assetSplice: opts.assetSplice,
				assetSpliceRecovery: opts.assetSpliceRecovery,
				assetConversion: opts.assetConversion,
				network: networkName,
				nodeId
			};
			if (opts.assetConversion && pendingFinalCapsule(dbPath)) {
				this.finishStagedCapsuleRestore(dbPath);
			} else if (opts.upgradeWallet) {
				if (!nodeFs().existsSync(dbPath)) {
					const fresh = new Sqlite(dbPath, undefined, { encryptionKey });
					fresh.open();
					fresh.close();
				}
				if (upgradeWalletFile(dbPath, binding, this.nodeSecret(), opts))
					this.log('info', 'This wallet can hold assets from now on');
			}
			if (
				nodeFs().lstatSync(capsuleRestoreMarkerPath(dbPath), {
					throwIfNoEntry: false
				}) ||
				(!opts.assetConversion &&
					nodeFs().lstatSync(dbRestoreMarkerPath(dbPath), {
						throwIfNoEntry: false
					}))
			)
				throw new Error('Final wallet has a pending legacy restore');
			const log = (message: string): void => this.log('warn', message);
			let store: SqliteStorage;
			try {
				store = this.generatedFinalBinding
					? Sqlite.createFinalWallet(dbPath, this.generatedFinalBinding)
					: Sqlite.openFinalWallet(
							dbPath,
							binding,
							// One of an earlier generation runs only where it was made.
							opts.assetConversion
								? {
										onlyCopy: opts.onlyCopy,
										acceptLostSigner: opts.acceptLostSigner,
										log
								  }
								: undefined
					  );
			} catch (error) {
				throw walletRefusal(error);
			}
			this.generatedFinalBinding = undefined;
			this.storage = store;
			store.walletLog = log;
			if (store.signerAtStart === 'bound')
				this.log(
					'warn',
					'This wallet was moved or restored from a copy, and is bound to its new place'
				);
			else if (store.signerAtStart === 'made')
				this.log(
					'warn',
					'The signer file of this wallet was missing or not its own. No channel needed it, and it was made anew'
				);
			else if (store.signerAtStart === 'replaced')
				this.log(
					'warn',
					'The signer file of this wallet was replaced with acceptLostSigner. Pre-existing open final channels are marked data-loss and await peer close on chain'
				);
			store.assertFinalDaemonIdentity(nodeId);
			if (opts.mainnetRulesOnRegtest) turnOnMainnetRules(store);
			this._bootOpts = opts;
			if (opts.assetConversion) {
				const dbRestore = holdDbRestoredChannels(dbPath, this.storage);
				if (dbRestore) {
					this.log(
						'warn',
						'Database was restored from a backup that cannot be proven ' +
							'current, so its ordinary channels are held: no automatic force close and ' +
							'no new HTLCs. Closing one from this node needs acceptStaleStateRisk',
						{ ...dbRestore }
					);
				}
			}
			return;
		}
		// A Tier 2 capsule restore that crashed mid-swap left its durable
		// marker; finish the install before anything opens the database.
		this.finishStagedCapsuleRestore(dbPath);
		const Sqlite = sqliteStorageClass();
		this.storage = new Sqlite(
			dbPath,
			(err) => {
				this.log('warn', 'Skipped corrupted storage row during load', {
					error: err instanceof Error ? err.message : String(err)
				});
			},
			encryptionKey ? { encryptionKey } : undefined
		);
		this.storage.open();
		this._bootOpts = opts;
		// Before anything loads a channel: nothing may resume a `restore db`
		// row unheld (issue #1363).
		const dbRestore = holdDbRestoredChannels(dbPath, this.storage);
		if (dbRestore) {
			this.log(
				'warn',
				'Database was restored from a backup that cannot be proven ' +
					'current, so its channels are held: no automatic force close and ' +
					'no new HTLCs. Closing one from this node needs acceptStaleStateRisk',
				{ ...dbRestore }
			);
		}
	}

	private async init(opts: BeignetNodeOptions): Promise<void> {
		if (opts.logLevel) this.logLevel = opts.logLevel;
		if (opts.logger) this.logger = opts.logger;
		if (opts.extensions && opts.extensions.length > 0) {
			this._extensionHost = new ExtensionHost(opts.extensions, {
				engineVersion: ENGINE_VERSION,
				log: (level, message, data): void => this.log(level, message, data)
			});
		}
		this.autoGossipSync = opts.autoGossipSync ?? true;
		this.peerStorageEnabled =
			(!opts.finalTaprootWallet || opts.assetConversion === true) &&
			(opts.peerStorageEnabled ?? true);
		this.rapidGossipSync = opts.rapidGossipSync ?? true;
		this.rapidGossipSyncUrl = opts.rapidGossipSyncUrl;
		if (opts.recoveryLeaseCheckIntervalMs !== undefined) {
			// setInterval silently turns NaN and anything past 2^31-1 ms into a
			// 1 ms timer, which would poll the guardian set continuously.
			const ms = opts.recoveryLeaseCheckIntervalMs;
			if (!Number.isInteger(ms) || ms < 0 || ms > BeignetNode.MAX_TIMER_MS) {
				throw new BeignetError(
					'INVALID_PARAMS',
					`recoveryLeaseCheckIntervalMs must be an integer between 0 and ` +
						`${BeignetNode.MAX_TIMER_MS} (got ${String(ms)})`
				);
			}
			this._leaseCheckIntervalMs = ms;
		}
		if (opts.recoveryReestablishHoldMs !== undefined) {
			// setTimeout turns anything past 2^31-1 ms into a 1 ms delay, which
			// would look like a configured hold that never actually holds.
			const ms = opts.recoveryReestablishHoldMs;
			if (!Number.isInteger(ms) || ms < 0 || ms > BeignetNode.MAX_TIMER_MS) {
				throw new BeignetError(
					'INVALID_PARAMS',
					`recoveryReestablishHoldMs must be an integer between 0 and ` +
						`${BeignetNode.MAX_TIMER_MS} (got ${String(ms)})`
				);
			}
			this._reestablishHoldMs = ms;
		}
		if (opts.recoveryAutoApply !== undefined) {
			if (typeof opts.recoveryAutoApply !== 'boolean') {
				throw new BeignetError(
					'INVALID_PARAMS',
					'recoveryAutoApply must be a boolean'
				);
			}
			this._recoveryAutoApply = opts.recoveryAutoApply;
		}
		for (const [name, value] of [
			['recoveryAutoApplySettleMs', opts.recoveryAutoApplySettleMs],
			['recoveryAutoApplyMaxWaitMs', opts.recoveryAutoApplyMaxWaitMs]
		] as const) {
			if (value === undefined) continue;
			if (
				!Number.isInteger(value) ||
				value < 0 ||
				value > BeignetNode.MAX_TIMER_MS
			) {
				throw new BeignetError(
					'INVALID_PARAMS',
					`${name} must be an integer between 0 and ` +
						`${BeignetNode.MAX_TIMER_MS} (got ${String(value)})`
				);
			}
			if (name === 'recoveryAutoApplySettleMs') this._autoApplySettleMs = value;
			else this._autoApplyMaxWaitMs = value;
		}
		if (this._autoApplyMaxWaitMs < this._autoApplySettleMs) {
			throw new BeignetError(
				'INVALID_PARAMS',
				`recoveryAutoApplyMaxWaitMs (${this._autoApplyMaxWaitMs}) must be ` +
					`at least recoveryAutoApplySettleMs (${this._autoApplySettleMs})`
			);
		}
		if (
			this._recoveryAutoApply &&
			this._reestablishHoldMs > 0 &&
			this._autoApplyMaxWaitMs >= this._reestablishHoldMs
		) {
			throw new BeignetError(
				'INVALID_PARAMS',
				`recoveryAutoApplyMaxWaitMs (${this._autoApplyMaxWaitMs}) must fit ` +
					`inside recoveryReestablishHoldMs (${this._reestablishHoldMs})`
			);
		}
		// Routing fee defaults ride in channel_update as u32/u32/u16 (BOLT 7);
		// an out-of-range value would wrap on the wire or throw only once
		// gossip is being rebuilt, so it is refused here instead, matching the
		// per-channel updateChannelPolicy bounds (issue #532 workstream 1B).
		if (opts.routingFeeBaseMsat !== undefined) {
			const v = opts.routingFeeBaseMsat;
			if (!Number.isInteger(v) || v < 0 || v > 0xffffffff) {
				throw new BeignetError(
					'INVALID_PARAMS',
					`routingFeeBaseMsat must be an integer between 0 and ` +
						`4294967295 (got ${String(v)})`
				);
			}
		}
		if (opts.routingFeePpm !== undefined) {
			const v = opts.routingFeePpm;
			if (!Number.isInteger(v) || v < 0 || v > 0xffffffff) {
				throw new BeignetError(
					'INVALID_PARAMS',
					`routingFeePpm must be an integer between 0 and ` +
						`4294967295 (got ${String(v)})`
				);
			}
		}
		if (opts.routingCltvDelta !== undefined) {
			// Zero would leave no window to claim a forwarded HTLC on-chain
			// after learning the preimage, so the floor is 1 as on the
			// per-channel surface; BOLT 2/7 guidance recommends >= 18.
			const v = opts.routingCltvDelta;
			if (!Number.isInteger(v) || v < 1 || v > 0xffff) {
				throw new BeignetError(
					'INVALID_PARAMS',
					`routingCltvDelta must be an integer between 1 and 65535 ` +
						`(>= 18 recommended, got ${String(v)})`
				);
			}
		}
		if (opts.leaseRates !== undefined) {
			const refusal = leaseRatesRefusal(opts.leaseRates);
			if (refusal !== null) {
				throw new BeignetError('INVALID_PARAMS', `leaseRates: ${refusal}`);
			}
		}
		if (
			opts.waiveClientReserve !== undefined &&
			typeof opts.waiveClientReserve !== 'boolean'
		) {
			throw new BeignetError(
				'INVALID_PARAMS',
				'waiveClientReserve must be a boolean'
			);
		}
		if (opts.jitReceive !== undefined) {
			const refusal = jitReceiveRefusal(opts.jitReceive);
			if (refusal !== null) {
				throw new BeignetError('INVALID_PARAMS', `jitReceive: ${refusal}`);
			}
		}
		// Refused before the lock, storage or Electrum are touched (issue
		// #963): the switch only narrows which hosts use the proxy, so with no
		// proxy configured it is a misconfiguration and not a no-op.
		if (opts.torProxyOnionOnly && !opts.torProxy) {
			throw new BeignetError(
				'INVALID_PARAMS',
				'torProxyOnionOnly needs torProxy: it only chooses which hosts use the configured proxy'
			);
		}
		const networkName = this.networkName;

		// 2. Acquire the single-instance lock before touching storage. Two
		// instances on one data dir share a node identity (peer churns the
		// duplicate connection → connect/disconnect storm) and one SQLite DB
		// (corruption risk). Opt out with allowMultipleInstances if you really
		// know the two instances won't collide.
		if (!opts.allowMultipleInstances && this.dataDir !== undefined) {
			const lockPath = path.join(this.dataDir, `${networkName}.lock`);
			try {
				// reclaimForeignHost: after a container recreate the recorded
				// pid is meaningless here, and this daemon is the wallet's only
				// legitimate starter — take the leftover lock over.
				acquireInstanceLock(lockPath, {
					reclaimForeignHost: true,
					onReclaim: (holder, reason) => {
						this.log(
							'warn',
							`[beignet] Reclaimed stale instance lock (pid ${holder.pid} on ` +
								`${holder.hostname}, ${reason}) at ${lockPath}`
						);
					}
				});
			} catch (e) {
				if (e instanceof InstanceLockError) {
					throw new BeignetError(
						BeignetErrorCode.INSTANCE_ALREADY_RUNNING,
						e.message
					);
				}
				throw e;
			}
			this._lockPath = lockPath;
			// Safety net: release the lock if the process exits without destroy()
			// (Ctrl-C, uncaught error). A hard kill leaves it, but the next start
			// reclaims a stale lock via PID liveness (same host) or a hostname
			// change (recreated container), so no manual cleanup is needed.
			this._lockExitHandler = (): void => releaseInstanceLock(lockPath);
			process.once('exit', this._lockExitHandler);
		}

		// 3. Open storage: the caller's backend as given, else SQLite.
		try {
			if (opts.storage) {
				this.storageInjected = true;
				this.storage = opts.storage;
				this.storage.open();
				this._bootOpts = opts;
			} else {
				this.openSqliteStorage(opts);
			}
		} catch (err) {
			try {
				if (!opts.storage) this.storage?.close();
			} finally {
				this.releaseLock();
			}
			throw err;
		}

		// Recovery Protocol boot decision (docs/RECOVERY-PROTOCOL.md section
		// 8). Guardian modes ask the guardian set who owns this namespace
		// BEFORE any node exists: a fresh database whose namespace the
		// guardians hold must restore, never run, and the daemon holds it in
		// the restore-pending state until restoreFromGuardians completes.
		await this.prepareRecovery(opts);
		if (this._recoveryAutoApply && this.recoveryMode !== 'peer-storage') {
			throw new BeignetError(
				'INVALID_PARAMS',
				'recoveryAutoApply applies to peer-storage mode only'
			);
		}
		// Whether this boot opened a database with no channel or payment
		// state: decided once, here, on EVERY boot. Automatic capsule
		// application only ever targets such a boot (issue #690), so state
		// this node creates later never turns a running node into a target;
		// and the new-channel fence (issue #906) needs the same fact on the
		// boots auto-apply is not armed for, since a bare-seed boot without
		// it is exactly the boot that fence exists for. One read pass that
		// stops at the first populated table, latched as a boolean.
		try {
			assertEmptyTarget(this.storage);
			this._bootTargetEmpty = true;
			this._bootTargetEmptyAt = Date.now();
		} catch {
			this._bootTargetEmpty = false;
			if (this._recoveryAutoApply) {
				this.log(
					'info',
					'Recovery auto-apply is armed but this database already holds ' +
						'state; capsules storage peers return are reported, not applied'
				);
			}
		}
		if (this._restorePending) {
			this._deferredOpts = opts;
			this.log(
				'warn',
				'Recovery restore required: this database is fresh and the ' +
					'guardian set holds its namespace. The daemon serves only the ' +
					'recovery surface until POST /recovery/restore runs.'
			);
			return;
		}

		await this.buildNode(opts);
	}

	/**
	 * initNode, releasing the extensions when the build fails part-way: one
	 * attached to a wallet whose node never came up is fenced and stopped,
	 * and a later build attaches it again.
	 */
	private async buildNode(opts: BeignetNodeOptions): Promise<void> {
		try {
			await this.initNode(opts);
		} catch (err) {
			// Read before the fence below settles every extension as stopped.
			const refusal = this.assetProviderRequired(err);
			this._extensionHost?.fenceForRebuild();
			throw refusal ?? err;
		}
	}

	/**
	 * The engine's refusal of a restore that holds asset channels (issue
	 * #2093), as the daemon's own: ASSET_RESTORE_REFUSED when the extension
	 * that supplies the node's asset channels did not say it can restore
	 * them, and ASSET_PROVIDER_REQUIRED when no extension supplies any.
	 * Nothing of the restore was installed either way. Undefined for any
	 * other failure. The refusal of a capsule restore carries the channels
	 * under `details.assetChannels`: what the same restore would leave out
	 * were it run with omitAssetChannels.
	 */
	private assetRestoreRefusal(err: unknown): BeignetError | undefined {
		const held = refusedAuxiliaryChannels(err);
		const withChannels = (refusal: BeignetError): BeignetError => {
			if (held) {
				refusal.details = { assetChannels: held.map(restoreAssetChannel) };
			}
			return refusal;
		};
		if (
			err instanceof AuxiliaryRestoreRefusedError ||
			err instanceof AuxiliaryGuardianRestoreError
		) {
			return withChannels(
				new BeignetError('ASSET_RESTORE_REFUSED', err.message)
			);
		}
		if (err instanceof AuxiliaryProviderRequiredError) {
			const count = err.channelIds.length;
			return withChannels(
				new BeignetError(
					'ASSET_PROVIDER_REQUIRED',
					`This restore holds ${count} asset channel${
						count === 1 ? '' : 's'
					} ` +
						'and no extension attached to this wallet can run them, so ' +
						'nothing was restored. Restore it with the extension that ' +
						'opened them.'
				)
			);
		}
		return undefined;
	}

	/**
	 * The engine's refusal to run stored asset channels without their
	 * provider (issue #2093), as the daemon's own: a stable code and a
	 * sentence an operator can act on. Anything else comes back undefined.
	 * The engine threw before it rewrote a row, so the same database starts
	 * once the extension that supplies the provider is attached. A final
	 * wallet's channel that does not read has a sentence of its own (#2403).
	 */
	private assetProviderRequired(err: unknown): BeignetError | undefined {
		if (!(err instanceof AuxiliaryProviderRequiredError)) return undefined;
		const channelIds = [...err.channelIds];
		const count = channelIds.length;
		const unreadable = [...err.unreadable].map(
			([channelId, reason]): { channelId: string; reason: string } => ({
				channelId,
				reason
			})
		);
		const failed = (this._extensionHost?.describe() ?? []).filter(
			(extension) => extension.state === 'failed'
		);
		const details = {
			channelIds,
			...(unreadable.length > 0 && { unreadable })
		};
		this.log(
			'error',
			err.paymentsUndeclared
				? 'Asset channels have a payment in flight and nothing can end it'
				: 'Asset channels are stored and nothing can run them',
			details
		);
		const held =
			`This wallet has ${count} asset channel` + (count === 1 ? '' : 's');
		let why: string;
		if (err.paymentsUndeclared) {
			why =
				`${held} with a payment in flight, and the extension attached to ` +
				'it does not declare payments (assetSplicePaymentsVersion), so ' +
				'nothing would bring such a payment to its end. It was not started ' +
				'and nothing was changed. Start it with an extension that declares ' +
				'payments again.';
		} else if (count > 0) {
			why =
				`${held} and no extension attached to it can run them, so it was ` +
				'not started and nothing was changed. Start it with the extension ' +
				'that opened them.';
		} else {
			why =
				'It was not started and nothing was changed. Start it with the ' +
				'release that last ran it, and with the extension that opened its ' +
				'asset channels.';
		}
		const refusal = new BeignetError(
			'ASSET_PROVIDER_REQUIRED',
			[
				...unreadable.map(
					({ channelId, reason }): string =>
						`The records of channel ${channelId} do not read (${reason}), ` +
						'so whether this wallet holds an asset there is not known.'
				),
				why,
				...failed.map(
					(extension): string =>
						`Extension "${extension.id}" failed: ` +
						`${extension.error ?? 'unknown error'}.`
				)
			].join(' ')
		);
		refusal.details = details;
		return refusal;
	}

	/**
	 * The wallet's funding provider for one build. With a fee policy from the
	 * extension that supplies asset channels, it also prepares the fee coins
	 * of their fixed-output transactions, journalled in the node's own
	 * database under the wallet's identity. A policy the wallet refuses
	 * leaves the extension and its provider in place, so a wallet that holds
	 * asset channels starts: the provider is an ordinary one that reports
	 * its fee coin pool unavailable, by the typed error everything that
	 * needs a fee coin then fails with, and the node opens and accepts no
	 * asset channel while it is.
	 */
	private walletFundingProvider(
		supply: IExtensionAuxiliarySupply | undefined
	): WalletFundingProvider {
		const finalOpeningCandidates = this._bootOpts?.finalTaprootWallet
			? (): ReturnType<SqliteStorage['loadFinalOpenings']> =>
					finalBranchReaders(this.sqlite()!)!.fundableOpenings()
			: undefined;
		const finalSpliceOutpoints =
			this._bootOpts?.finalCommitmentUpdates ||
			this._bootOpts?.assetSplice ||
			this._bootOpts?.assetSpliceRecovery ||
			this._bootOpts?.assetConversion
				? (options?: { tolerant?: boolean }): Set<string> =>
						this.sqlite()!.loadFinalSpliceWalletOutpoints(
							options?.tolerant
								? {
										tolerant: true,
										report: (text): void => this.log('warn', text)
								  }
								: undefined
						)
				: undefined;
		const fees: ExtensionFixedOutputFees | undefined = supply?.fixedOutputFees;
		if (supply === undefined || fees === undefined) {
			return new WalletFundingProvider(this.wallet, {
				finalOpeningCandidates,
				finalSpliceOutpoints
			});
		}
		try {
			return new WalletFundingProvider(this.wallet, {
				finalOpeningCandidates,
				finalSpliceOutpoints,
				fixedOutputFees: {
					storage: this.storage,
					maxFeeSatoshis: fees.maxFeeSatoshis,
					maxTotalFeeSatoshis: fees.maxTotalFeeSatoshis,
					maxPreparationFeeSatoshis: fees.maxPreparationFeeSatoshis,
					...(fees.feeCoinCount !== undefined
						? { feeCoinCount: fees.feeCoinCount }
						: {}),
					...(fees.preparationFeeRatePerVbyte !== undefined
						? { preparationFeeRatePerVbyte: fees.preparationFeeRatePerVbyte }
						: {}),
					...(fees.walletCallTimeoutMs !== undefined
						? { walletCallTimeoutMs: fees.walletCallTimeoutMs }
						: {})
				}
			});
		} catch (err) {
			const refusal = new FixedOutputFeeError(
				'FEE_POLICY_REFUSED',
				'operator',
				'The wallet refused the fixed-output fee policy of extension ' +
					`"${supply.id}": ${(err as Error).message}`
			);
			this._extensionHost?.feePolicyRefused(supply.id, refusal);
			this.log('warn', refusal.message, {
				extension: supply.id,
				code: refusal.code
			});
			return new WalletFundingProvider(this.wallet, {
				finalOpeningCandidates,
				finalSpliceOutpoints,
				fixedOutputFeeRefusal: refusal
			});
		}
	}

	/** Attach the extensions to the wallet of this build, and tell them what it is. */
	private async _attachExtensions(): Promise<void> {
		await this._extensionHost?.attach({
			network: this.networkName,
			mainnetRules: this._underMainnetRules(),
			dataDir: this.dataDir,
			wallet: this.wallet,
			storage: () => this.storage
		});
	}

	/**
	 * Everything past the boot decision: on-chain wallet, Electrum, the
	 * LightningNode itself and its listeners. Runs from init for a runnable
	 * node, and from restoreFromGuardians for a node that booted
	 * restore-pending.
	 */
	private async initNode(opts: BeignetNodeOptions): Promise<void> {
		// With no extension nothing answers later either, so this comes before
		// the on-chain wallet writes a row (#2403).
		if (opts.finalTaprootWallet && !this._extensionHost)
			requireFinalAssetProvider(this.sqlite()!, undefined);
		const networkName = this.networkName;
		const defaults = DEFAULT_ELECTRUM[networkName];
		const rawElectrumHost = opts.electrumHost || defaults.host;
		const electrumPort = opts.electrumPort || defaults.port;
		const electrumTls = opts.electrumTls ?? defaults.useTls;

		// Resolve the Electrum host to IPv4 up front. A `.local` (mDNS) or
		// dual-stack name often resolves to an IPv6 link-local address (fe80::…)
		// first, which the Electrum client's bare socket.connect(port, host)
		// stalls on (link-local needs a %zone id), producing intermittent
		// "Unable to connect" / blockHeight 0. Pin to the routable IPv4 address.
		const electrumHost = await resolveHostToIPv4(rawElectrumHost);
		if (electrumHost !== rawElectrumHost) {
			this.log('info', 'Resolved Electrum host to IPv4', {
				host: rawElectrumHost,
				ipv4: electrumHost
			});
		}
		// Certificate verification (issue #1776) checks every TLS connection the
		// wallet opens, the public fallback peers included, and keeps the
		// configured name for the check when the pin above replaced it.
		const walletTls = electrumTlsModule(opts, electrumHost, rawElectrumHost);
		// Every node in this process shares the network's Electrum connection,
		// so one with another setting would make this one's moot. create()
		// already checked; the claim also refuses a node that raced it there.
		// Released once the wallet has stopped, or now if it never existed.
		try {
			claimElectrumTls(this, networkName, opts);
		} catch (err) {
			throw new BeignetError('INVALID_PARAMS', (err as Error).message);
		}
		if (opts.electrumTlsVerify === true) {
			const pinnedFingerprints = opts.electrumTlsFingerprints?.length ?? 0;
			this.log('info', 'Verifying Electrum TLS certificates', {
				pinnedFingerprints
			});
			// Not refused: verification still covers the TLS fallback peers.
			if (!electrumTls) {
				this.log(
					'warn',
					'The configured Electrum server is plain TCP, so its certificate is ' +
						'never checked and pinned fingerprints are not used for it; only ' +
						'the TLS fallback servers are verified',
					{ host: rawElectrumHost, port: electrumPort, pinnedFingerprints }
				);
			}
		}

		// 1. Map network name to beignet types
		const beignetNetwork = this.toBeignetNetwork(networkName);
		const lnNetwork = this.toLnNetwork(networkName);
		const coinType = this.toCoinType(networkName);
		const chainHash = chainHashForNetwork(lnNetwork);

		// 3. Create on-chain wallet
		const electrumServer = {
			host: electrumHost,
			ssl: electrumTls ? electrumPort : 0,
			tcp: electrumTls ? 0 : electrumPort,
			protocol: electrumTls ? EProtocol.ssl : EProtocol.tcp
		};
		const walletResult = await Wallet.create({
			mnemonic: this.mnemonic,
			seed: this.walletSeed(),
			network: beignetNetwork,
			// BeignetNode owns the ONE startup refresh (init step 15) so
			// waitForInitialSync can hold its promise; without this flag
			// Wallet.create fires its own and the wallet could scan twice at
			// boot (issue #548 review).
			disableRefreshOnCreate: true,
			// The option strings match EAddressType's values, so the cast is a
			// vocabulary bridge, not a coercion (issue #548).
			...(opts.addressType
				? { addressType: opts.addressType as EAddressType }
				: {}),
			...(opts.feeEstimationSource
				? { feeEstimationSource: opts.feeEstimationSource }
				: {}),
			...(opts.mainnetRulesOnRegtest ? { estimateFeesOnRegtest: true } : {}),
			electrumOptions: {
				net: nodeNet(),
				tls: walletTls,
				servers: electrumServer
			},
			disableMessagesOnCreate: true,
			// The wallet's own news (a transaction arriving, a transaction
			// confirming), relayed as daemon events. Messages stay disabled
			// through the initial sync above, so history never replays as
			// arrivals; what reaches the handler happened while the daemon was
			// watching, or was found new at a catch-up sync, which is still
			// news to whoever runs the node. A refused storage write is the one
			// message that passes even then: startup is when the stored copy
			// is most likely to be left stale, and nothing else reports it.
			onMessage: (key, data) => this.onWalletMessage(key, data),
			// Route wallet diagnostics through the injected logger when provided;
			// otherwise keep the wallet's default console logger (status quo).
			...(this.logger ? { logger: this.logger } : {}),
			// Enable RBF wallet-wide: canBoost() only ever reports rbf when this
			// flag is set, so without it /tx/bump-fee could never apply. Send
			// paths pass it per-transaction so outputs actually signal BIP 125.
			rbf: true,
			// Persist wallet state (addresses, UTXOs, transactions) through the
			// node's SQLite DB so a restart syncs incrementally from Electrum
			// instead of rebuilding from scratch. Rows are encrypted at rest iff
			// the storage encryption key above is set; the DB file is per-network
			// and keys embed the network, so testnet/mainnet data cannot mix.
			storage: createWalletStorage(this.storage)
		});
		if (walletResult.isErr()) {
			releaseElectrumTls(this);
			throw new BeignetError(
				'WALLET_CREATE_FAILED',
				walletResult.error.message
			);
		}
		this.wallet = walletResult.value;

		// 3b. Host extensions (docs/EXTENSIONS.md): attached to the wallet
		// before anything can spend from it, and before the node is built so
		// an extension can stand between the two. attach() contains every
		// failure: an extension that throws is reported and left out.
		await this._attachExtensions();

		// 3c. Asset channels (issue #2093): what the attached extensions supply
		// for the node about to be built. Two providers are refused here,
		// before anything is built on either. Without one, everything below
		// is as it was before the members existed.
		const supplied = this._extensionHost?.auxiliarySupply();
		// The node asks this too; here it comes before the coins of the final
		// wallet's openings are pledged again (#2403).
		if (opts.finalTaprootWallet)
			requireFinalAssetProvider(this.sqlite()!, supplied?.auxiliaryChannels);

		// 4. Create funding provider from wallet
		const fundingProvider = this.walletFundingProvider(supplied);
		this._fundingProvider = fundingProvider;
		if (opts.finalTaprootWallet)
			await fundingProvider.renewFinalOpeningPledges();
		const auxiliary = supplied;
		// Kept for a restore this process runs later: it is refused when it
		// holds asset channels this provider does not say it can restore.
		this._restoreAuxiliaryChannels = auxiliary?.auxiliaryChannels;
		this._gatesAssetPayments = auxiliary !== undefined;
		this._assetProviderId = auxiliary?.id;
		this._extensionHost?.keepUntilDrained(auxiliary?.id);

		// 5. Create electrum backend for chain monitoring
		const electrumBackend = new ElectrumBackend(this.wallet.electrum);

		// 5b. Wire Electrum failover if multiple servers configured
		if (opts.electrumServers && opts.electrumServers.length > 1) {
			const listed = opts.electrumServers;
			// The one that the wallet begins with is among them, also where the
			// list leaves it out.
			const at = listed.findIndex(
				({ host, port }) => host === rawElectrumHost && port === electrumPort
			);
			const servers =
				at < 0
					? [
							{ host: electrumHost, port: electrumPort, tls: electrumTls },
							...listed
					  ]
					: listed;
			let currentServerIndex = Math.max(at, 0);
			electrumBackend.onFailoverNeeded = async (): Promise<void> => {
				if (this._failoverInProgress) return;
				this._failoverInProgress = true;
				const startIndex = currentServerIndex;
				try {
					// Last comes the server that it began with: where no other
					// answers, that one may do so again by then.
					for (let i = 0; i < servers.length; i++) {
						if (this.destroyed) return;
						const oldIndex = currentServerIndex;
						currentServerIndex = (currentServerIndex + 1) % servers.length;
						const oldServer = servers[oldIndex];
						const newServer = servers[currentServerIndex];
						this.log('warn', 'Electrum failover triggered', {
							from: `${oldServer.host}:${oldServer.port}`,
							to: `${newServer.host}:${newServer.port}`
						});
						try {
							const serverConfig = {
								host: newServer.host,
								ssl: newServer.tls ? newServer.port : 0,
								tcp: newServer.tls ? 0 : newServer.port,
								protocol: newServer.tls ? EProtocol.ssl : EProtocol.tcp
							};
							const result = await this.wallet.connectToElectrum(serverConfig);
							if (result.isErr()) continue;
							electrumBackend.setElectrum(this.wallet.electrum);
							await electrumBackend.resubscribeAll();
							if (currentServerIndex === startIndex) {
								this.log('info', 'The Electrum server answers again', {
									server: `${newServer.host}:${newServer.port}`
								});
								return;
							}
							this.emit('electrum:failover', {
								from: { host: oldServer.host, port: oldServer.port },
								to: { host: newServer.host, port: newServer.port },
								timestamp: Date.now()
							});
							return;
						} catch {
							// Try next server
						}
					}
					// All servers failed
					this.emit('node:error', {
						code: 'ELECTRUM_FAILOVER_FAILED',
						message: 'All Electrum servers failed during failover',
						timestamp: Date.now()
					});
				} finally {
					this._failoverInProgress = false;
				}
			};
		}

		// 5c. Derive a wallet-owned address for on-chain force-close sweeps, so
		// recovered funds land in the tracked wallet balance and are spendable
		// (rather than at the LN funding key, which the wallet does not scan).
		// This can fail if Electrum isn't connected yet at startup; if so we keep
		// retrying in the background (see scheduleSweepAddressRefresh) and redirect
		// sweeps to the wallet once an address resolves, instead of being stuck on
		// the funding-key fallback for the whole session.
		// Bounded: the fresh-address leg can enter the untimed Electrum
		// handshake, and unbounded it hangs create() itself (issue #548
		// review). scheduleSweepAddressRefresh below keeps retrying.
		const sweepDestinationScript = await this.raceWithTimeout(
			this.resolveWalletSweepScript().catch(() => undefined),
			BeignetNode.STARTUP_ADDRESS_LOOKUP_TIMEOUT_MS
		);
		if (sweepDestinationScript) {
			this.sweepDestinationScript = sweepDestinationScript;
		}

		// 6. Create Lightning node from mnemonic
		// Parse the optional Tor SOCKS5 proxy ("host:port") for reaching .onion peers.
		let socks5Proxy: { host: string; port: number } | undefined;
		if (opts.torProxy) {
			const [proxyHost, proxyPort] = opts.torProxy.split(':');
			const port = parseInt(proxyPort, 10);
			if (!proxyHost || !Number.isFinite(port)) {
				throw new BeignetError(
					'INVALID_PARAMS',
					`Invalid torProxy "${opts.torProxy}": expected "host:port"`
				);
			}
			socks5Proxy = { host: proxyHost, port };
		}
		// Hybrid mode (issue #963): the proxy serves .onion peers only and
		// public clearnet peers are dialed directly. Private and loopback
		// hosts are direct under either scope.
		const socks5ProxyScope: Socks5ProxyScope = opts.torProxyOnionOnly
			? 'onion'
			: 'all';

		// Parse addresses to advertise in our node_announcement (BOLT 7).
		let announcedAddresses: INodeAddress[] | undefined;
		if (opts.announceAddresses && opts.announceAddresses.length > 0) {
			announcedAddresses = opts.announceAddresses.map((addr) => {
				try {
					return parseAnnouncedAddress(addr);
				} catch (e) {
					throw new BeignetError(
						'INVALID_PARAMS',
						e instanceof Error ? e.message : `Invalid address "${addr}"`
					);
				}
			});
			// Not refused: the address may be a tunnel or a VPS in front of
			// the node. One that is the node's own undoes relay-only.
			const clearnet = announcedAddresses.filter(
				(addr) =>
					addr.type !== ADDRESS_TYPE_TORV2 && addr.type !== ADDRESS_TYPE_TORV3
			).length;
			if (opts.iroh && opts.irohRelayOnly && clearnet > 0) {
				this.log(
					'warn',
					`irohRelayOnly hides this node's IP address from Iroh peers, and ` +
						`announceAddresses publishes ${clearnet} clearnet address(es) ` +
						'to the whole network; make sure none of them is where this ' +
						'node runs'
				);
			}
		}

		// Install the gossip-prime latch before the LightningNode exists: its
		// constructor schedules persisted-peer reconnects, and the awaits
		// between construction and the RGS kick-off below (fee estimation,
		// listen) would otherwise let an early peer connect observe no latch
		// and start the full p2p sync this latch exists to defer (issue #441).
		// The RGS attempt itself starts later in boot and releases the latch
		// through _releaseBootRgs; the timeout therefore caps total deferral
		// from here, which also bounds it if boot fails before RGS starts.
		if (this.rapidGossipSync && this.networkName === 'mainnet') {
			const settled = new Promise<void>((resolve) => {
				this._releaseBootRgs = resolve;
			});
			this._initialGossipPrime = gossipPrimeLatch(
				settled,
				BeignetNode.INITIAL_GOSSIP_PRIME_TIMEOUT_MS
			).then(() => {
				this._initialGossipPrime = null;
			});
		}

		// A fenced view, not the database itself: the node's destroy() closes
		// it, and the database stays open for the wallet, which stops after
		// the node and still writes (issue #958). Every path that builds a
		// node comes through here, so each gets a fresh view of the database
		// it runs on.
		this._nodeStorageView = nodeStorageView(this.storage);
		if (opts.finalTaprootWallet)
			bindFinalDaemonView(
				this._nodeStorageView as SqliteStorage,
				bip32RootFromSeed(this.walletSeed()),
				fundingProvider,
				electrumBackend
			);
		const finalPeers = readFinalChannelPeers(opts);
		if (finalPeers.warning) this.log('warn', finalPeers.warning);
		const dfPeer = opts.dfIrohPeer ? fundingPeer(opts.dfIrohPeer) : undefined;
		const constructStarted = Date.now();
		this.node = LightningNode.fromMnemonic(this.mnemonic, {
			coinType,
			seed: this.walletSeed(),
			network: lnNetwork,
			storage: this._nodeStorageView,
			// Issue #906: fence fresh indices during active auto-apply or a
			// rebuild, and while the node's block height is zero.
			newChannelsRefused: (): string | null => this.newChannelRefusal(),
			enableNetworking: true,
			porch: this.porchNodeConfig(
				opts,
				socks5Proxy,
				socks5ProxyScope,
				announcedAddresses
			),
			iroh: opts.iroh
				? {
						factory: createNodeIrohEndpoint,
						relays: opts.irohRelays,
						discovery: opts.irohDiscovery,
						...(opts.irohRelayOnly ? { relayOnly: true } : {})
				  }
				: dfPeer
				? {
						// Outbound only. Do not start a listener or publish an endpoint.
						factory: createNodeIrohEndpoint,
						relays: [dfPeer.relayUrl],
						discovery: false,
						relayOnly: true
				  }
				: undefined,
			autoReconnect: opts.autoReconnect ?? true,
			autoUpdateChannelFees: opts.autoUpdateChannelFees ?? false,
			// The routing* -> forwarding* rename seam: the CLI layer speaks the
			// operator vocabulary (and the BEIGNET_FEE_* envs), the library
			// speaks BOLT 7 forwarding terms. Undefined keeps the library
			// defaults (1000 / 1 / 40).
			forwarding: {
				enabled: opts.forwardingEnabled ?? true,
				feeBaseMsat: opts.routingFeeBaseMsat,
				feePropMillionths: opts.routingFeePpm,
				cltvDelta: opts.routingCltvDelta
			},
			leaseRates: opts.leaseRates,
			// FFOR roles (issue #729). Settlement is an explicit opt-in: a
			// daemon that was not told to answers no ff_init, whatever the
			// feature bit says. The witness and the issuer are services this
			// node runs for others and are off unless switched on.
			ffor: {
				concurrent: { enabled: opts.fforConcurrent !== false },
				settle: {
					enabled: opts.fforSettle?.enabled === true,
					allowConcurrent: opts.fforSettleConcurrent !== false,
					...(opts.fforSettle?.maxBudgetMsat !== undefined
						? { maxBudgetMsat: BigInt(opts.fforSettle.maxBudgetMsat) }
						: {}),
					...(opts.fforSettle?.maxEpochBlocks !== undefined
						? { maxEpochBlocks: opts.fforSettle.maxEpochBlocks }
						: {}),
					...(opts.fforSettle?.feeBaseMsat !== undefined
						? { minFeeBaseMsat: opts.fforSettle.feeBaseMsat }
						: {}),
					...(opts.fforSettle?.feePpm !== undefined
						? { minFeeProportionalMillionths: opts.fforSettle.feePpm }
						: {})
				},
				...(opts.fforWitness?.enabled === true
					? {
							witness: {
								enabled: true,
								...(opts.fforWitness.maxMailboxes !== undefined
									? { maxMailboxes: opts.fforWitness.maxMailboxes }
									: {}),
								...(opts.fforWitness.maxBytes !== undefined
									? { maxBytes: opts.fforWitness.maxBytes }
									: {})
							}
					  }
					: {}),
				...(opts.fforIssuer === true ? { issuer: { enabled: true } } : {})
			},
			// The LSP engine only exists when explicitly switched on; the client
			// ceilings apply either way, because asking an LSP for a JIT receive
			// is not the same role as being one.
			zeroReserve: {
				role: 'primary',
				advertise: opts.waiveClientReserve === true,
				waiveClientReserve: opts.waiveClientReserve === true
			},
			jitReceive:
				opts.jitReceive?.enabled === true
					? {
							enabled: true,
							...(opts.jitReceive.flatFeeSat !== undefined
								? { flatFeeSat: BigInt(opts.jitReceive.flatFeeSat) }
								: {}),
							...(opts.jitReceive.feePpm !== undefined
								? { feePpm: opts.jitReceive.feePpm }
								: {}),
							// Exposure caps (issue #665). Left out when unset so the
							// library defaults keep answering, exactly as before.
							...(opts.jitReceive.maxClientFundingSats !== undefined
								? {
										maxClientFundingSats: BigInt(
											opts.jitReceive.maxClientFundingSats
										)
								  }
								: {}),
							...(opts.jitReceive.maxConcurrentFundings !== undefined
								? {
										maxConcurrentFundings: opts.jitReceive.maxConcurrentFundings
								  }
								: {}),
							...(opts.jitReceive.maxTotalFundingSats !== undefined
								? {
										maxTotalFundingSats: BigInt(
											opts.jitReceive.maxTotalFundingSats
										)
								  }
								: {})
					  }
					: undefined,
			// Reverse swap provider (issue #737): the role runs only when the
			// operator says enabled; every other field is optional and the
			// library's defaults answer for what is left unset.
			swaps:
				opts.swaps?.enabled === true
					? {
							enabled: true,
							...(opts.swaps.flatFeeSat !== undefined ||
							opts.swaps.feePpm !== undefined
								? {
										fee: {
											...(opts.swaps.flatFeeSat !== undefined
												? { flatFeeSat: BigInt(opts.swaps.flatFeeSat) }
												: {}),
											...(opts.swaps.feePpm !== undefined
												? { feePpm: opts.swaps.feePpm }
												: {})
										}
								  }
								: {}),
							exposure: {
								...(opts.swaps.minSat !== undefined
									? { minSwapSat: BigInt(opts.swaps.minSat) }
									: {}),
								...(opts.swaps.maxSat !== undefined
									? { maxSwapSat: BigInt(opts.swaps.maxSat) }
									: {}),
								...(opts.swaps.maxExposureSat !== undefined
									? { maxTotalExposureSat: BigInt(opts.swaps.maxExposureSat) }
									: {}),
								...(opts.swaps.maxConcurrent !== undefined
									? { maxConcurrentSwaps: opts.swaps.maxConcurrent }
									: {})
							},
							confirmations: {
								...(opts.swaps.fundingConfs !== undefined
									? { fundingConfirmations: opts.swaps.fundingConfs }
									: {}),
								...(opts.swaps.resolutionConfs !== undefined
									? { resolutionConfirmations: opts.swaps.resolutionConfs }
									: {})
							},
							...(opts.swaps.refundDeltaBlocks !== undefined
								? {
										timeouts: {
											refundDeltaBlocks: opts.swaps.refundDeltaBlocks
										}
								  }
								: {}),
							...(opts.swaps.submarine === true
								? {
										submarine: {
											enabled: true,
											...(opts.swaps.claimSafetyBlocks !== undefined
												? { claimSafetyBlocks: opts.swaps.claimSafetyBlocks }
												: {}),
											...(opts.swaps.paymentMaxFeePpm !== undefined
												? { paymentMaxFeePpm: opts.swaps.paymentMaxFeePpm }
												: {}),
											...(opts.swaps.claimBumpIntervalBlocks !== undefined
												? {
														claimBumpIntervalBlocks:
															opts.swaps.claimBumpIntervalBlocks
												  }
												: {}),
											...(opts.swaps.submarineRefundDeltaBlocks !== undefined
												? {
														refundDeltaBlocks:
															opts.swaps.submarineRefundDeltaBlocks
												  }
												: {})
										}
								  }
								: {})
					  }
					: undefined,
			jitReceiveClient:
				opts.jitReceive?.maxFlatFeeSat !== undefined ||
				opts.jitReceive?.maxFeePpm !== undefined
					? {
							...(opts.jitReceive.maxFlatFeeSat !== undefined
								? { maxFlatFeeSat: BigInt(opts.jitReceive.maxFlatFeeSat) }
								: {}),
							...(opts.jitReceive.maxFeePpm !== undefined
								? { maxFeePpm: opts.jitReceive.maxFeePpm }
								: {})
					  }
					: undefined,
			// Third-party direct funding (#613). Always constructed on the daemon:
			// the lanes have to be listening before an offer for a request minted
			// in a previous run arrives, and nothing is served until an operator
			// names a liquidity peer through POST /direct-funding/configure.
			directFunding: {
				irohPeer: dfPeer,
				relayServer: opts.dfRelay === true,
				policy:
					opts.dfMinAmountSat !== undefined
						? { minAmountSat: clampDirectFundingMinimum(opts.dfMinAmountSat) }
						: {}
			},
			eagerGossipVerify: opts.eagerGossipVerify ?? false,
			cooperativeGraphRestore: opts.deferGraphRestore === true,
			localFeatures: LightningNode.defaultFeatures(),
			chainHashes: [chainHash],
			alias: opts.alias,
			announcedAddresses,
			fundingProvider,
			...(auxiliary ? { auxiliaryChannels: auxiliary.auxiliaryChannels } : {}),
			finalChannelPeers: finalPeers.peers,
			// Extensions that asked for the node are given it by the node
			// itself, as soon as it is constructed and before it restores a
			// stored channel: no hook of a provider runs unbound. The one
			// whose provider this node is built with has to take it, or the
			// construction ends there (ASSET_PROVIDER_FAILED) with nothing
			// restored and the half-built node taken down.
			...(this._extensionHost?.binds()
				? {
						beforeRestore: (node: LightningNode): void => {
							try {
								this._extensionHost?.bindNode(node, auxiliary?.id);
							} catch (err) {
								node.destroy();
								throw err;
							}
						}
				  }
				: {}),
			preferAnchors: opts.preferAnchors,
			largeChannels: opts.largeChannels,
			chainBackend: electrumBackend,
			feeEstimator: electrumBackend,
			logger: this.logger,
			wireTrace: opts.wireTrace,
			sweepDestinationScript,
			socks5Proxy,
			socks5ProxyScope,
			maxInboundPeers: opts.maxInboundPeers,
			...(opts.guardianServe
				? {
						guardianHost: {
							path: path.join(this.requireDataDir(), 'guardian'),
							guardianSecret: deriveGuardianRoot(this.nodeSecret())
								.guardianSecret,
							token: opts.guardianToken,
							maxBytesPerSet: opts.guardianMaxBytesPerSet,
							maxSets: opts.guardianMaxSets,
							maxCiphertextBytes: opts.guardianMaxCiphertextBytes,
							onEvent: (event: IGuardianHostEvent): void => {
								this.log(
									event.type === 'guardian:set-registered' ? 'info' : 'warn',
									`Guardian host: ${event.type}`,
									{ detail: event.detail, setId: event.setId, peer: event.peer }
								);
								this.emit(event.type, {
									detail: event.detail,
									...(event.setId ? { setId: event.setId } : {}),
									...(event.peer ? { peer: event.peer } : {})
								});
							}
						}
				  }
				: {}),
			peerStorageEnabled: this.peerStorageEnabled,
			// The engine's own timer would skip the drain and the daily limit,
			// so the node runs it instead (step 11b).
			autoRebalance: opts.autoRebalance && {
				...opts.autoRebalance,
				enabled: false
			},
			autoTuneFees: opts.autoTuneFees,
			watchtowers: opts.watchtowers,
			recovery: this.recoveryNodeConfig
		});
		this._nodeConstructMs = Date.now() - constructStarted;
		// An asset payment leaves through the extension that holds the node,
		// not through a route of this daemon, so the node itself asks the
		// wallet's limits about it (issue #2093). Only a node that runs asset
		// channels can send one.
		if (this._gatesAssetPayments) {
			this.node.setAuxiliaryPaymentGate((payment) =>
				this.admitAssetPayment(payment)
			);
			// Issue #2098, step 7: and a forward with an asset leg, which
			// drain mode refuses before anything of it is offered.
			this.node.setAuxiliaryForwardGate(() => this.admitAssetForward());
		}
		// A deferred restore of the stored network map reports when it ends.
		this.node.on('graph:restored', () => {
			const stats = this.getGraphRestoreStats();
			if (stats) this.emit('graph:restored', stats);
		});

		this.fforReceiveService = new FforReceiveService(
			this,
			opts.fforSettle,
			opts.fforReceiveFunding,
			opts.fforSettleConcurrent !== false
		);
		const receiveKey = 'automatic_receive_jobs_v1';
		const receiveJobs = this.storage.loadWalletData(receiveKey);
		this.offlineReceive = new OfflineReceive(
			this,
			(jobs) => {
				this.storage.saveWalletData(receiveKey, JSON.stringify(jobs));
			},
			receiveJobs ? JSON.parse(receiveJobs) : []
		);
		this.offlineReceiveTimer = setInterval(() => {
			void this.offlineReceive?.sync().catch((error) => {
				this.log('warn', 'Automatic receive reconciliation failed', {
					error: String(error)
				});
			});
		}, 2000);
		this.offlineReceiveTimer.unref?.();

		// If the wallet sweep address couldn't be resolved yet (e.g. Electrum was
		// down at startup), keep retrying and redirect sweeps to the wallet as
		// soon as one is available — so force-close recovery doesn't get stuck on
		// the invisible funding-key fallback.
		if (!sweepDestinationScript) {
			this.scheduleSweepAddressRefresh();
		}

		// Forward errors to callback or absorb to prevent process crash
		this.wireNodeErrorRelay(opts.onError);
		this.wirePorchStatusLog();

		// Forward payment events with JSON-safe types + structured logging
		this.node.on('payment:received', (info: IPaymentInfo) => {
			const pi = this.toPaymentInfo(info);
			this.log('info', 'Payment received', {
				paymentHash: pi.paymentHash,
				amountSats: pi.amountSats
			});
			this.emit('payment:received', pi);
		});
		this.node.on('payment:sent', (info: IPaymentInfo) => {
			const pi = this.toPaymentInfo(info);
			// The one place a Lightning settlement is charged to the daily
			// budget (issue #977): every pay path opened a claim at admission,
			// and this handler is registered before any of their listeners, so
			// the spend is counted before a blocking caller resolves, and
			// before the forward, so a subscriber reading the daily spend from
			// this event sees the settled payment already counted. Charged at
			// what actually left the node, fees included, where the record
			// says; the reservation (amount plus fee cap) otherwise (#1008).
			// Issue #2098, step 9: a payment sent in parts is charged what
			// every part that did not fail asked its first hop to carry.
			const parts = this._assetPartsSpendSats(info.paymentHash);
			this._chargeAsyncSpendClaim(pi.paymentHash, {
				actualSats: parts ?? sentSats(info),
				...(parts !== undefined ? { whole: true } : {})
			});
			this.log('info', 'Payment sent', {
				paymentHash: pi.paymentHash,
				amountSats: pi.amountSats,
				feeSats: pi.feeSats
			});
			this.emit('payment:sent', pi);
		});
		this.node.on('payment:itself', (info: IPaymentInfo) => {
			const pi = this.toPaymentInfo(info);
			this._chargeAsyncSpendClaim(pi.paymentHash, {
				actualSats: sentSats(info)
			});
			this.log('info', 'Payment to this node itself done', {
				paymentHash: pi.paymentHash,
				feeSats: pi.feeSats
			});
			this.emit('payment:itself', pi);
		});
		// Issue #2098, step 9: a part of an asset payment sent in parts that
		// ends without paying gives its claim back, while the payment's other
		// parts still hold theirs.
		this.node.on(
			'payment:htlc-resolved',
			(event: {
				paymentHash: Buffer;
				channelId: Buffer;
				htlcId: bigint;
				state: string;
			}) => {
				if (event.state !== 'failed' && event.state !== 'onchain-resolved') {
					return;
				}
				this._releaseAssetPartClaim(
					event.paymentHash,
					`${event.channelId.toString('hex')}:offered-${event.htlcId}`,
					event.state === 'failed'
				);
			}
		);
		this.node.on('payment:failed', (info: IPaymentInfo) => {
			const pi = this.toPaymentInfo(info);
			// The one place a failure report touches the daily budget (issue
			// #977). A failure is not the end of a claim while an HTLC is
			// still out: it cannot be withdrawn and can still be fulfilled, so
			// the claim runs on. Once nothing is in flight for the hash (the
			// engine gave up after its last HTLC failed back, or refused before
			// dispatching) nothing can settle under it any more, and every
			// reservation under the hash goes; the records stay. Here rather
			// than in the pay paths' own listeners: those are gone after a
			// timeout with the HTLC out, and sendPaymentAsync never had one.
			this._releaseAsyncSpendClaimsUnlessInFlight(info.paymentHash);
			// A bare failure code cannot be acted on: the same code means very
			// different things depending on WHICH hop returned it. Log the erring hop
			// and the channel it was asked to forward over, so a route failure can be
			// told apart from a destination failure without reproducing it.
			//
			// failureCode is absent entirely when the payment failed LOCALLY and the
			// HTLC never reached the network. That used to log as a lone
			// "failureCode: undefined", which reads like a decoding bug rather than
			// "your peer is unreachable", so carry the reason instead.
			this.log('warn', 'Payment failed', {
				paymentHash: pi.paymentHash,
				failureCode: pi.failureCode,
				...(info.failureReason ? { reason: info.failureReason } : {}),
				...this.describeFailureSource(info)
			});
			this.emit('payment:failed', pi);
		});

		// Forward channel events
		this.node.on('channel:ready', (data: { channelId: Buffer }) => {
			const channelId = data.channelId.toString('hex');
			this.log('info', 'Channel ready', { channelId });
			this.refreshStaticChannelBackup();
			this.emit('channel:ready', {
				channelId,
				...this.assetChannelMark(data.channelId)
			});
		});
		// A channel that can take a new HTLC again (issue #967): it reached
		// NORMAL on channel_ready, or finished reestablishing on a reconnect.
		// node:ready fires once the peers' init handshakes are done, before
		// any reestablish, so the payment queues wait for this instead.
		const usableNode = this.node;
		// Out of the channel manager's dispatch turn: a payment the event
		// releases must not be sent from inside the message handler that is
		// still finishing the reestablish or the splice lock.
		const deferEmit = (emit: () => void): void => {
			setImmediate(() => {
				if (this.destroyed || this._resuming || this.node !== usableNode) {
					return;
				}
				try {
					emit();
				} catch (err: unknown) {
					try {
						this.log('warn', 'A payment-readiness listener failed', {
							error: err instanceof Error ? err.message : String(err)
						});
					} catch {
						// A throwing log listener must not crash the process
						// from a timer callback either.
					}
				}
			});
		};
		const announceUsable = (channelId: Buffer): void =>
			deferEmit(() => {
				const channel = usableNode.getChannelManager().getChannel(channelId);
				if (!channel?.acceptsNewHtlcs()) return;
				this.emit('channel:usable', {
					channelId: channelId.toString('hex'),
					...this.assetChannelMark(channelId)
				});
			});
		this.node.on('channel:ready', (data: { channelId: Buffer }) =>
			announceUsable(data.channelId)
		);
		this.node
			.getChannelManager()
			.on('channel:reestablished', (channelId: Buffer) =>
				announceUsable(channelId)
			);
		// A splice that locks, or one that unwinds, can leave the channel
		// usable where the reestablish could not (still SPLICING then, or a
		// taproot channel parked until splice_locked). One channel grown by
		// splice is the whole of a typical wallet.
		// A held splice that the chain shows after all lifts its channel's hold
		// (issue #2248).
		for (const event of [
			'splice:complete',
			'splice:aborted',
			'splice:reverted',
			'splice:funding-conflict-cleared'
		] as const) {
			this.node.on(event, (data: { channelId: Buffer }) =>
				announceUsable(data.channelId)
			);
		}
		// The funding quarantine lifting says so only in its structured log, as
		// does the soft hold of an adopted splice lifting (issue #2248).
		this.node.on('log', (entry: IStructuredLog) => {
			if (
				entry?.action !== 'funding_missing_quarantine_lifted' &&
				entry?.action !== 'adopted_conflict_soft_cleared'
			) {
				return;
			}
			const idHex = entry.data?.channelId;
			if (typeof idHex === 'string') announceUsable(Buffer.from(idHex, 'hex'));
		});
		// A channel that closed, failed or went away may have been the last
		// live one; the pay-readiness wait then stops waiting.
		const channelsChanged = (): void =>
			deferEmit(() => untypedEmitter.emit.call(this, CHANNELS_CHANGED));
		for (const event of [
			'channel:pending-close',
			'channel:force-closing',
			'channel:closed',
			'channel:voided',
			'channel:aborted'
		] as const) {
			this.node.on(event, channelsChanged);
		}
		this.node.getChannelManager().on('channel:errored', channelsChanged);
		this.node.on('channel:closed', (data: { channelId: Buffer }) => {
			const channelId = data.channelId.toString('hex');
			this.log('info', 'Channel closed', { channelId });
			this.refreshStaticChannelBackup();
			this.emit('channel:closed', {
				channelId,
				...this.assetChannelMark(data.channelId)
			});
		});
		this.node.on('channel:voided', (data: { channelId: Buffer }) => {
			const channelId = data.channelId.toString('hex');
			this.log(
				'warn',
				'Channel voided: removed with nothing to close on chain (funding tx vanished, or the open was aborted or abandoned before funding)',
				{
					channelId
				}
			);
			this.refreshStaticChannelBackup();
			this.emit('channel:voided', {
				channelId,
				...this.assetChannelMark(data.channelId)
			});
		});
		// A resolved channel leaves the SCB channel set (state becomes CLOSED),
		// so refresh here. Also relay the event: it is the true terminal event
		// of a close (every on-chain output irrevocably swept).
		this.node.on('channel:resolved', (data: { channelId: Buffer }) => {
			this.refreshStaticChannelBackup();
			const channelId = data.channelId.toString('hex');
			// The engine gates resolution on IRREVOCABLE_DEPTH (issue #338), so
			// a live monitor only reaches here confirmed. Kept as a belt for
			// pre-fix persisted state: an unconfirmed close is not a terminal
			// guarantee (a reorg can void it), so never relay it as one.
			const monitor = this.node.getChannelManager().getMonitor(data.channelId);
			if (monitor && !monitor.isCommitmentConfirmed()) {
				this.log(
					'warn',
					'Suppressing channel:resolved relay for unconfirmed close',
					{ channelId }
				);
				return;
			}
			this.log('info', 'Channel resolved', { channelId });
			this.emit('channel:resolved', {
				channelId,
				...this.assetChannelMark(data.channelId)
			});
		});
		// Refresh the SCB when a splice LOCKS, not when it is initiated: only now
		// does fundingTxid hold the new post-splice outpoint, so the backup encodes
		// the outpoint a restore must actually watch (FS-7).
		this.node.on(
			'splice:complete',
			(data: { channelId: Buffer; fundingTxid?: Buffer | null }) => {
				this.refreshStaticChannelBackup();
				const channelId = data.channelId.toString('hex');
				const fundingTxid = data.fundingTxid
					? txidToDisplayHex(data.fundingTxid)
					: undefined;
				this.log('info', 'Splice complete', { channelId, fundingTxid });
				this.emit('splice:complete', { channelId, fundingTxid });
				this._onSingleChannelSendSpliceEvent(channelId, 'LOCKED', {
					txid: fundingTxid
				});
			}
		);
		// The rest of the splice lifecycle (issue #760): an abort, a conflict
		// verdict on an input the splice carried, and the revert that settles
		// it. Without these a daemon client watching a splice it started sees
		// the pending state simply disappear, with nothing to say why.
		this.node.on(
			'splice:aborted',
			(data: { channelId: Buffer; reason: string }) => {
				const channelId = data.channelId.toString('hex');
				this.log('info', 'Splice aborted', { channelId, reason: data.reason });
				this.emit('splice:aborted', { channelId, reason: data.reason });
				this._onSingleChannelSendSpliceEvent(channelId, 'ABORTED', {
					reason: data.reason
				});
			}
		);
		// A composite channel send (issue #1922): its stages drive the spend
		// reservation (charged at RELEASED, released at ABORTED) and are
		// relayed as channel-send:stage under the quote id.
		this.node.on(
			'composite-splice:stage',
			(event: ICompositeSpliceStageEvent) => this._onCompositeSpliceStage(event)
		);
		this.node.on(
			'splice:conflicted',
			(data: {
				channelId: Buffer;
				spliceTxid: string;
				conflictTxid: string;
				inputIndex: number;
				height: number;
			}) => {
				const channelId = data.channelId.toString('hex');
				this.log(
					'warn',
					'Splice cannot confirm: an input was spent elsewhere; asking the peer to revert',
					{
						channelId,
						spliceTxid: data.spliceTxid,
						conflictTxid: data.conflictTxid,
						inputIndex: data.inputIndex,
						height: data.height
					}
				);
				this.emit('splice:conflicted', {
					channelId,
					spliceTxid: data.spliceTxid,
					conflictTxid: data.conflictTxid,
					inputIndex: data.inputIndex,
					height: data.height
				});
			}
		);
		// An adopted zero-conf splice that can never confirm (issue #2248).
		this.node.on(
			'splice:funding-conflicted',
			(data: {
				channelId: Buffer;
				spliceTxid: string;
				conflictTxid: string;
				inputIndex: number;
				height: number;
				previousFundingTxid?: string;
			}) => {
				const channelId = data.channelId.toString('hex');
				this.log(
					'warn',
					'Adopted splice can never confirm: an input was spent elsewhere; the channel is held',
					{
						channelId,
						spliceTxid: data.spliceTxid,
						conflictTxid: data.conflictTxid,
						inputIndex: data.inputIndex,
						height: data.height
					}
				);
				this.emit('splice:funding-conflicted', {
					channelId,
					spliceTxid: data.spliceTxid,
					conflictTxid: data.conflictTxid,
					inputIndex: data.inputIndex,
					height: data.height,
					...(data.previousFundingTxid !== undefined
						? { previousFundingTxid: data.previousFundingTxid }
						: {})
				});
			}
		);
		this.node.on(
			'splice:funding-conflict-cleared',
			(data: {
				channelId: Buffer;
				spliceTxid: string;
				conflictTxid: string;
			}) => {
				const channelId = data.channelId.toString('hex');
				this.log(
					'info',
					'The chain shows the held splice; the hold is lifted',
					{
						channelId,
						spliceTxid: data.spliceTxid,
						conflictTxid: data.conflictTxid
					}
				);
				this.emit('splice:funding-conflict-cleared', {
					channelId,
					spliceTxid: data.spliceTxid,
					conflictTxid: data.conflictTxid
				});
			}
		);
		this.node.on(
			'splice:reverted',
			(data: {
				channelId: Buffer;
				spliceTxid: string;
				conflictTxid: string;
			}) => {
				const channelId = data.channelId.toString('hex');
				this.log('info', 'Splice reverted to the pre-splice funding', {
					channelId,
					spliceTxid: data.spliceTxid,
					conflictTxid: data.conflictTxid
				});
				this.refreshStaticChannelBackup();
				this.emit('splice:reverted', {
					channelId,
					spliceTxid: data.spliceTxid,
					conflictTxid: data.conflictTxid
				});
			}
		);
		this.node.on(
			'channel:opening',
			(data: { channelId: Buffer; fundingTxid: Buffer }) => {
				const channelId = data.channelId.toString('hex');
				// The engine hands the funding hash in internal byte order; every
				// other surface (GET /channels, the wallet's transaction log,
				// bitcoind) names a transaction in display order. Printed the
				// other way round, an operator grepping the log for the id they
				// see on screen found nothing (issue #681).
				const fundingTxid = txidToDisplayHex(data.fundingTxid);
				this.log('info', 'Channel opening', { channelId, fundingTxid });
				this.emit('channel:opening', {
					channelId,
					fundingTxid,
					...this.assetChannelMark(data.channelId)
				});
			}
		);
		this.node.on(
			'channel:pending-close',
			(data: { channelId: Buffer; initiator: 'local' | 'remote' }) => {
				const channelId = data.channelId.toString('hex');
				this.log('info', 'Channel pending close', {
					channelId,
					initiator: data.initiator
				});
				this.emit('channel:pending-close', {
					channelId,
					initiator: data.initiator,
					...this.assetChannelMark(data.channelId)
				});
			}
		);
		this.node.on(
			'channel:force-closing',
			(data: { channelId: Buffer; initiator: 'local' | 'remote' }) => {
				const channelId = data.channelId.toString('hex');
				this.log('warn', 'Channel force-closing', {
					channelId,
					initiator: data.initiator
				});
				this.emit('channel:force-closing', {
					channelId,
					initiator: data.initiator,
					...this.assetChannelMark(data.channelId)
				});
			}
		);

		// Invoice settled: an invoice WE issued was paid (keysend receives fire
		// only payment:received).
		this.node.on(
			'invoice:settled',
			(data: {
				paymentHash: Buffer;
				bolt11: string;
				amountMsat: bigint;
				auxiliary?: true;
			}) => {
				const info = this.invoiceSettledInfo(data);
				this.log('info', 'Invoice settled', {
					paymentHash: info.paymentHash,
					amountSats: info.amountSats
				});
				this.emit('invoice:settled', info);
			}
		);

		// Hold invoice lifecycle (issue #746). Per-part acceptance totals let
		// consumers wait for the full expected amount without polling.
		this.node.on('hold:accepted', (e: IHoldInvoiceStateEvent) => {
			const info = holdInvoiceEvent(e);
			// Relayed before the log line, not after: 'log' is a public event, and
			// a listener there that settles or cancels the hold would otherwise
			// reach SSE with the terminal event first and ACCEPTED behind it.
			this.emit('hold:accepted', info);
			this.log('info', 'Hold invoice accepted', {
				paymentHash: info.paymentHash,
				heldAmountMsat: info.heldAmountMsat,
				htlcCount: info.htlcCount
			});
		});
		this.node.on('hold:settled', (e: IHoldInvoiceStateEvent) => {
			this.emit('hold:settled', holdInvoiceEvent(e));
		});
		this.node.on('hold:cancelled', (e: IHoldCancelledEvent) => {
			this.emit('hold:cancelled', {
				...holdInvoiceEvent({
					paymentHash: e.paymentHash,
					state: 'CANCELLED',
					heldAmountMsat: e.heldAmountMsat,
					htlcCount: e.htlcsFailed,
					minFinalCltvExpiry: e.minFinalCltvExpiry,
					earliestExpiry: e.earliestExpiry,
					cancelMarginBlocks: e.cancelMarginBlocks,
					cancelHeight: e.cancelHeight,
					...(e.auxiliary === true ? { auxiliary: true as const } : {})
				}),
				reason: e.reason
			});
		});

		// HTLC-level events (high volume; the daemon only exposes these over
		// SSE/webhooks when htlcEvents is enabled). Forwards ALSO get a daemon
		// log line: relaying other people's money through our channels should be
		// as visible in the log as a payment is. Without this a node can forward
		// continuously and the log shows nothing, which made the #173 incident
		// expensive to diagnose.
		this.node.on(
			'htlc:forward',
			(
				inChannelId: Buffer,
				outChannelId: Buffer,
				amountMsat: bigint,
				paymentHash: Buffer
			) => {
				this.log('info', 'HTLC forward', {
					paymentHash: paymentHash.toString('hex'),
					inChannelId: inChannelId.toString('hex'),
					outChannelId: outChannelId.toString('hex'),
					amountSats: (amountMsat / 1000n).toString()
				});
			}
		);
		this.node.on(
			'htlc:forwarded',
			(data: {
				inChannelId: Buffer;
				outChannelId: Buffer;
				amountInMsat: bigint;
				amountOutMsat: bigint;
				feeMsat: bigint;
				auxiliary?: true;
				inAuxiliaryAmount?: bigint;
				inWireAmountMsat?: bigint;
				outAuxiliaryAmount?: bigint;
				outWireAmountMsat?: bigint;
				nextHopScid?: Buffer;
			}) => {
				// Issue #2098, step 7: a forward with an asset leg carries its
				// marks, as strings, in the log and the event alike.
				const marks = forwardMarks({
					...data,
					...(data.nextHopScid
						? { nextHopScid: data.nextHopScid.toString('hex') }
						: { nextHopScid: undefined })
				});
				this.log('info', 'HTLC forwarded', {
					inChannelId: data.inChannelId.toString('hex'),
					outChannelId: data.outChannelId.toString('hex'),
					amountInSats: (data.amountInMsat / 1000n).toString(),
					amountOutSats: (data.amountOutMsat / 1000n).toString(),
					feeMsat: data.feeMsat.toString(),
					...marks
				});
				this.emit('htlc:forwarded', {
					inChannelId: data.inChannelId.toString('hex'),
					outChannelId: data.outChannelId.toString('hex'),
					amountInMsat: data.amountInMsat.toString(),
					amountOutMsat: data.amountOutMsat.toString(),
					feeMsat: data.feeMsat.toString(),
					...marks
				});
			}
		);
		this.node.on(
			'htlc:forward-failed',
			(data: { inChannelId: Buffer; outChannelId: Buffer }) => {
				this.log('info', 'HTLC forward failed', {
					inChannelId: data.inChannelId.toString('hex'),
					outChannelId: data.outChannelId.toString('hex')
				});
			}
		);
		this.node.on('htlc:forward-refused', (data) => {
			const info = {
				inChannelId: data.inChannelId.toString('hex'),
				outChannelId: data.outChannelId.toString('hex'),
				amountMsat: data.amountMsat.toString(),
				paymentHash: data.paymentHash.toString('hex'),
				reason: data.reason,
				...(data.channelErrorCode !== undefined
					? { channelErrorCode: data.channelErrorCode }
					: {}),
				// Issue #2098, step 7: a forward with an asset leg, marked.
				...(data.auxiliary === true ? { auxiliary: true as const } : {})
			};
			this.log('info', 'HTLC forward refused', info);
			this.emit('htlc:forward-refused', info);
		});
		this.node.on(
			'htlc:fulfilled',
			(data: { channelId: Buffer; htlcId: bigint }) => {
				this.emit('htlc:fulfilled', {
					channelId: data.channelId.toString('hex'),
					htlcId: data.htlcId.toString()
				});
			}
		);
		this.node.on(
			'htlc:failed',
			(data: { channelId: Buffer; htlcId: bigint }) => {
				this.emit('htlc:failed', {
					channelId: data.channelId.toString('hex'),
					htlcId: data.htlcId.toString()
				});
			}
		);

		// Forward peer events
		// Connects and disconnects are logged at info: a peer that evicts us
		// (eclair's max-no-channels) and the auto reconnect after it are
		// otherwise invisible at the level a daemon runs at.
		this.node.on('peer:connect', (pubkey: string) => {
			let direction: string | undefined;
			try {
				direction = this.node.getPeerManager()?.getConnectionInfo(pubkey)
					?.direction;
			} catch {
				// The log line must not cost the gossip sync below.
			}
			this.log('info', 'Peer connected', {
				pubkey,
				...(direction ? { direction } : {})
			});
			// Pull the gossip graph from the peer so we can route multi-hop payments
			// to destinations beyond our direct channels. Without this the graph
			// stays empty and only direct-peer payments work.
			if (this.autoGossipSync) {
				const prime = this._initialGossipPrime;
				if (prime) {
					// Boot RGS is still in flight: a sync now would request the
					// entire graph this node is about to receive from the
					// snapshot and verify all of it (issue #441). One deferred
					// sync per pubkey: a reconnect during the window must not
					// queue a second continuation, or both would fire on
					// release and reset the same sync state machine.
					if (!this._deferredGossipSyncs.has(pubkey)) {
						this._deferredGossipSyncs.add(pubkey);
						void prime.then(() => {
							this._deferredGossipSyncs.delete(pubkey);
							if (this.destroyed) return;
							const stillConnected = this.node
								.listPeers()
								.some((p) => p.pubkey === pubkey);
							if (!stillConnected) return;
							this.startGossipSync(pubkey);
						});
					}
				} else {
					this.startGossipSync(pubkey);
				}
			}
			this.emit('peer:connect', { pubkey });
		});
		this.node.on(
			'peer:disconnect',
			(pubkey: string, info?: IPeerDisconnectInfo) => {
				// Subscribers (SSE, webhooks, an embedding app's diagnostics)
				// get the same cause the log line names.
				const cause = info
					? {
							closedBy:
								info.initiator === 'remote'
									? ('peer' as const)
									: ('us' as const),
							...(info.reason ? { reason: info.reason } : {}),
							direction: info.direction,
							...(info.uptimeMs !== undefined
								? { uptimeMs: info.uptimeMs }
								: {})
					  }
					: {};
				this.log('info', 'Peer disconnected', { pubkey, ...cause });
				this.emit('peer:disconnect', { pubkey, ...cause });
			}
		);
		// The transport error that caused a disconnect (pong timeout, decrypt
		// failure, socket reset, ...) is the only place the reason is known —
		// surface it or disconnects are silent.
		this.node.on('peer:error', (pubkey: string, err: Error) => {
			this.log('warn', 'Peer error', { pubkey, error: err.message });
			this.emit('peer:error', { pubkey, message: err.message });
		});
		// The engine logs it already, through the same logger.
		this.node.on('peer:warning', ({ pubkey, channelId, text }) => {
			this.emit('peer:warning', {
				pubkey,
				channelId: channelId ? channelId.toString('hex') : null,
				text
			});
		});

		// Forward node:ready event
		this.node.on('node:ready', () => {
			this.log('info', 'Node ready');
			// node:ready waits for a startup repair's receipt, which can land
			// after the gate confirmed: a listener held by it binds now.
			this.bindHeldListeners();
			this.emit('node:ready');
		});

		// JIT receive (LSP side) and direct funding (receiver side) progress
		// (issue #669), relayed JSON-safe: the engines carry bigints, and a
		// frame is JSON.stringify'd on its way to SSE and webhooks.
		for (const evt of [
			'jit:intent',
			'jit:intent-superseded',
			'jit:intercepted',
			'jit:funding',
			'jit:forwarded',
			'jit:failed',
			'direct-funding:offer:accepted',
			'direct-funding:offer:declined',
			'direct-funding:offer:failed',
			'direct-funding:offer:completed',
			'ffor:settled',
			'ffor:slot-resolved',
			'ffor:delegated-failed',
			'ffor:witness-provisioned',
			'ffor:witness-recorded',
			'ffor:witness-released',
			'ffor:witness-refused',
			'ffor:witness-closed',
			'ffor:witness-expired',
			'ffor:witness-audit',
			'ffor:issuer-provisioned',
			'ffor:issuer-issued',
			'ffor:issuer-retired',
			// Swap provider engines (issues #737 and #743). LightningNode
			// re-emits both engines' events; without this relay the daemon's
			// SSE and webhook lists promise them and never deliver one.
			'swap:created',
			'swap:held',
			'swap:funding',
			'swap:funded',
			'swap:claimed',
			'swap:settled',
			'swap:refund-broadcast',
			'swap:refunded',
			'swap:hold-cancelled',
			'swap:exposed',
			'swap:failed',
			'swap:funding-seen',
			'swap:funding-lost',
			'swap:paying',
			'swap:payment-unresolved',
			'swap:preimage',
			'swap:claim-broadcast',
			'swap:claim-confirmed',
			'swap:payment-failed',
			'swap:cancelled'
		] as const) {
			this.node.on(evt, (data: unknown) => {
				this.emit(evt, jsonSafeEvent(data) as never);
			});
		}
		// The two FFOR events with several arguments (issue #729): the epoch's
		// committed state and a peer contradicting an ACTIVE epoch.
		// LightningNode re-emits both of these as ONE object, while the
		// channel manager emits them positionally. Taking them positionally
		// here made channelId the whole object and record undefined, so
		// fforEpochView threw on every state change, which aborted the drive
		// that emitted it: an epoch never left NEGOTIATING, on either side.
		this.node.on(
			'ffor:state',
			({
				channelId,
				state,
				record
			}: {
				channelId: Buffer;
				state: number;
				record: IFforEpochRecord;
			}) => {
				const hex = channelId.toString('hex');
				this.emit('ffor:state', {
					channelId: hex,
					state: FforState[state] ?? String(state),
					epoch: this.fforEpochView(hex, record)
				});
			}
		);
		this.node.on(
			'ffor:enforce',
			({
				channelId,
				record
			}: {
				channelId: Buffer;
				record: IFforEpochRecord;
			}) => {
				const hex = channelId.toString('hex');
				// A capsule-restored channel is the likeliest to land here,
				// and POST /ffor/enforce refuses it without the
				// acceptStaleStateRisk acknowledgement, so the event names
				// the hold up front rather than leaving the embedder to
				// discover it from the refusal (issue #908).
				this.emit('ffor:enforce', {
					channelId: hex,
					epoch: this.fforEpochView(hex, record),
					...this.recencyHold(channelId)
				});
			}
		);

		// Recovery Protocol events (docs/RECOVERY-PROTOCOL.md section 8),
		// relayed with JSON-safe payloads. recovery:guardian_unreachable and
		// the restore events originate HERE rather than in LightningNode: the
		// daemon owns the barrier and the restore driver, so it bridges their
		// callbacks (see prepareRecovery and restoreFromGuardians).
		this.node.on('recovery:durable', (through: bigint) => {
			this.emit('recovery:durable', { through: through.toString() });
		});
		this.node.on('recovery:fenced', (superseding) => {
			this.log(
				'error',
				'Recovery fenced: a newer writer epoch owns this namespace; ' +
					'this device must not send another channel message'
			);
			this.relayRecoveryFenced(superseding);
		});
		this.node.on('recovery:backfill-lost', (detail: string) => {
			this.log('error', 'Recovery backfill lost', { detail });
			this.emit('recovery:backfill-lost', { detail });
		});
		this.node.on(
			'recovery:reestablish-held',
			(peerPubkey: string, channelId: string, expiresAt: number) => {
				this.log(
					'warn',
					'Holding a peer channel_reestablish for an unknown channel: ' +
						'apply a Recovery Capsule (/recovery/restore-capsule) before ' +
						'the hold expires, or the peer will force-close',
					{ peerPubkey, channelId, expiresAt }
				);
				this.emit('recovery:reestablish-held', {
					peerPubkey,
					channelId,
					expiresAt
				});
			}
		);

		// Peer storage: peers that hold our SCB return it on every reconnect.
		// Keep only blobs that decrypt as OUR backup (a peer may return stale
		// data or garbage) and only the newest of those. Never auto-restored.
		this.node.on('peer_storage:retrieved', (peerPubkey: string, blob: Buffer) =>
			this.handleRetrievedPeerStorage(peerPubkey, blob)
		);
		// Prime the distributed blob so on-connect pushes carry the current SCB
		// (channels are already restored from storage at this point).
		if (this.peerStorageEnabled) {
			this.refreshStaticChannelBackup();
		}

		// 7. Warm fee cache so getFeeSnapshot() works immediately
		try {
			await electrumBackend.estimateFee(6);
		} catch {
			// Non-fatal: fallback to default fee rate
		}

		// 8. Track electrum server count for readiness check
		if (opts.electrumServers && opts.electrumServers.length > 0) {
			this.electrumServerCount = opts.electrumServers.length;
		}

		// 9. Start automated backup scheduling
		if (opts.backupPath) {
			this.backupPath = opts.backupPath;
			const intervalMs = opts.backupIntervalMs ?? 6 * 60 * 60 * 1000; // default 6 hours
			this.backupTimer = setInterval(() => {
				this.performScheduledBackup();
			}, intervalMs);
			if (this.backupTimer.unref) {
				this.backupTimer.unref();
			}
		}

		// 10. Start listening if port specified. Non-fatal: a refused bind is
		// recorded, and a guardian mode's startup quarantine holds the bind
		// until writer ownership is confirmed (bindHeldListeners). The reset
		// comes first because an in-process rebuild runs this again on a
		// fresh node.
		this.resetListenerState();
		if (opts.listenPort) {
			this._requestedListenPort = opts.listenPort;
			await this.bindListener('tcp', opts.listenPort);
		}
		if (opts.websocketPort) {
			await this.bindListener('websocket', opts.websocketPort);
		}
		if (opts.iroh) {
			await this.bindListener('iroh', 0);
		}
		if (this._porchLinks) {
			await this.bindListener('porch', 0);
		}

		// 11. Connect timeout + Daily spending limit
		if (opts.connectTimeoutMs !== undefined && opts.connectTimeoutMs > 0) {
			this._connectTimeoutMs = opts.connectTimeoutMs;
		}
		if (
			opts.dailySpendLimitSats !== undefined &&
			opts.dailySpendLimitSats > 0
		) {
			this._dailySpendLimitSats = opts.dailySpendLimitSats;
			// After the node is built (step 6): the ledger's claims are
			// reconciled against what it knows of their payments.
			this._loadSpendState();
		}
		if (opts.maxPaymentSats !== undefined && opts.maxPaymentSats > 0) {
			this._maxPaymentSats = opts.maxPaymentSats;
		}

		// 11b. Automatic rebalancing, through executeRebalances so every run
		// is held to the drain and charged to the daily ledger loaded above.
		if (opts.autoRebalance?.enabled === true) {
			this._autoRebalanceTimer = setInterval(() => {
				this.executeRebalances().catch((err) => {
					this.log('warn', 'Automatic rebalance failed', {
						error: err instanceof Error ? err.message : String(err)
					});
				});
			}, opts.autoRebalance.intervalMs ?? 3_600_000);
			this._autoRebalanceTimer.unref?.();
		}

		// 12. Auto-bootstrap peer discovery
		if (opts.autoBootstrap) {
			this.node.connectToSeeds().catch(() => {
				/* best-effort: bootstrap failures are non-fatal */
			});
		}

		// Default graph source: download the full network graph via Rapid Gossip
		// Sync (mainnet). Runs in the background so it never blocks startup; the
		// graph fills in within a few seconds, enabling multi-hop routing, and
		// is applied in slices that leave the event loop free in between.
		// Connect-time p2p gossip sync defers behind the latch (installed
		// earlier, before the node existed) until this first attempt settles,
		// download and import both, success or not (issue #441).
		if (this.rapidGossipSync && this.networkName === 'mainnet') {
			const rgs = this.syncRapidGossip().catch((err) => {
				// A shutdown during boot cancels the sync; that is no failure.
				if (err instanceof RapidGossipCancelledError && this.destroyed) {
					this.log('debug', 'Rapid gossip sync cancelled by shutdown', {});
					return;
				}
				this.log('warn', 'Rapid gossip sync failed', {
					error: err instanceof Error ? err.message : String(err)
				});
			});
			const release = this._releaseBootRgs;
			if (release) {
				void rgs.then(release);
			}
		}

		// 12b. Direct funding: attach the lanes to the receiver and build the
		// payer over the same registry. Both halves need the node up, and the
		// receiver has to be listening before an offer arrives for a request
		// minted before the last restart.
		await this.startDirectFunding();

		// 12c. Reverse swap provider (issue #737): redo the owed actions from
		// the rehydrated ledger; needs the chain source and the node up.
		await this.node.startSwapProvider();

		// 12d. Host extensions: start() runs in the background, so a slow or
		// hung extension never holds the node's boot.
		this._extensionHost?.startInBackground();

		// 13. Recover any funds stranded at the funding-key fallback address from
		// past force-close sweeps (sessions where no wallet address was available).
		// No-op when the fallback address is empty. Runs in the background, but
		// only once Electrum is actually connected — probing a still-connecting
		// socket otherwise surfaces a noisy "Connection to server lost" trace.
		if (this.sweepDestinationScript) {
			this.runFallbackRecoveryWhenConnected();
		}

		// 14. Guardian modes: confirm the writer lease with the quorum. The
		// gate holds ALL peer traffic until this succeeds, so it retries on a
		// backoff for as long as the guardians are unreachable (spec 5.6:
		// silence is not evidence of ownership, and a quarantined node safely
		// does nothing).
		if (this._recoveryRun) {
			this.startRecoveryConfirmLoop();
		}

		// 15. Initial wallet sync, in the background so create() keeps its
		// historical timing (issue #548). Without this the wallet never calls
		// subscribeToAddresses, so incoming on-chain deposits are invisible
		// until someone manually refreshes. Await waitForInitialSync() when
		// the balance and live deposit events must be reliable. The promise
		// settles on failure too (Electrum down at boot is normal); the
		// wallet's own reconnect-and-refresh machinery catches up later. The
		// wait is BOUNDED: an Electrum server that accepts the socket but
		// never answers server_version has no timeout of its own, and an
		// unbounded refresh would leave the documented settling guarantee a
		// lie (issue #548 review). On the bound the promise settles while the
		// refresh keeps running in the background.
		this._initialSync = (async (): Promise<void> => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			const deadline = new Promise<'timeout'>((resolve) => {
				timer = setTimeout(
					() => resolve('timeout'),
					BeignetNode.INITIAL_SYNC_TIMEOUT_MS
				);
				timer.unref?.();
			});
			const attempt = refreshLiveWallet(this.wallet)
				.then((res) => {
					if (res.isErr()) {
						this.log('warn', 'Initial wallet refresh failed', {
							error: res.error.message
						});
					}
				})
				.catch((err) => {
					this.log('warn', 'Initial wallet refresh failed', {
						error: err instanceof Error ? err.message : String(err)
					});
				});
			const winner = await Promise.race([attempt, deadline]);
			if (timer) clearTimeout(timer);
			if (winner === 'timeout') {
				this.log(
					'warn',
					'Initial wallet refresh still running at the startup bound; ' +
						'continuing in the background',
					{ boundMs: BeignetNode.INITIAL_SYNC_TIMEOUT_MS }
				);
			}
		})();
	}

	/**
	 * Bound on the startup wallet refresh wait: the Electrum server_version
	 * handshake carries no timeout of its own, so a server that accepts the
	 * socket and says nothing would otherwise leave waitForInitialSync
	 * pending for the life of the process (issue #548 review). Generous,
	 * because a large wallet's first scan is legitimately slow.
	 */
	private static INITIAL_SYNC_TIMEOUT_MS = 120_000;

	/**
	 * Bound on init's wallet sweep-address resolution: the same untimed
	 * handshake would otherwise hang BeignetNode.create() itself, before any
	 * later bound can apply (issue #548 review, found by the silent-server
	 * test). On expiry init proceeds with the funding-key fallback and the
	 * background refresh keeps retrying.
	 */
	private static STARTUP_ADDRESS_LOOKUP_TIMEOUT_MS = 15_000;

	/**
	 * Race a promise against a timeout, resolving undefined on expiry. The
	 * loser keeps running in the background; callers own any fallback.
	 */
	private async raceWithTimeout<T>(
		promise: Promise<T>,
		timeoutMs: number
	): Promise<T | undefined> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const deadline = new Promise<undefined>((resolve) => {
			timer = setTimeout(() => resolve(undefined), timeoutMs);
			timer.unref?.();
		});
		try {
			return await Promise.race([promise, deadline]);
		} finally {
			if (timer) clearTimeout(timer);
		}
	}

	/**
	 * Resolves once the startup wallet refresh (balance scan plus Electrum
	 * address subscriptions) has settled or the startup bound elapsed. After
	 * this, getBalance() reflects the chain and the transaction:* events fire
	 * for live activity. Settles even when the refresh failed (offline boot):
	 * it signals "the attempt finished", not "the wallet is synced". Throws
	 * NODE_RESTORE_PENDING during guardian restore-pending startup, where no
	 * sync was attempted at all.
	 */
	async waitForInitialSync(): Promise<void> {
		if (!this._initialSync) {
			throw new BeignetError(
				'NODE_RESTORE_PENDING',
				'No wallet sync was attempted: this node is holding for a ' +
					'Recovery Protocol restore. Complete POST /recovery/restore first.'
			);
		}
		await this._initialSync;
	}

	/**
	 * Parse the recovery configuration and, in a guardian mode, make the boot
	 * decision against the guardian set. Sets recoveryNodeConfig for initNode
	 * (run), or _restorePending (restore-required), or throws (unavailable:
	 * no quorum to decide ownership with, which a fresh boot cannot proceed
	 * past; a restarting daemon self-heals when the guardians return).
	 */
	/**
	 * Refuse to start in a guardian recovery mode over stored asset
	 * channels. A guardian restore puts the journal's rows on another
	 * device, where nothing can answer for an asset channel, and there it
	 * can only be refused after the takeover has fenced this one: the
	 * channel would be lost between the two. So no journal that holds one
	 * is ever replicated. Only reads the database.
	 */
	private refuseGuardianModeOverAssetChannels(mode: RecoveryMode): void {
		const held = storedAuxiliaryChannelIds(this.storage);
		if (held.length === 0) return;
		const one = held.length === 1;
		throw new BeignetError(
			'ASSET_GUARDIAN_START_REFUSED',
			`This wallet holds ${held.length} asset channel${one ? '' : 's'} ` +
				`(${held.join(', ')}) and its recovery mode is ${mode}, which ` +
				`backs it up to guardians. A guardian backup cannot restore an ` +
				`asset channel, so the wallet was not started and nothing was ` +
				`sent to a guardian. Close the asset channel${one ? '' : 's'}, ` +
				`or start without the guardian backup (recovery mode ` +
				`peer-storage or off).`
		);
	}

	private async prepareRecovery(opts: BeignetNodeOptions): Promise<void> {
		const mode = parseRecoveryMode(opts.recoveryMode);
		this.recoveryMode = mode;
		if (mode === 'off') return;
		if (mode === 'peer-storage') {
			// Journal + Recovery Capsule over peer_storage, no guardians.
			// 'local' is the honest durability label for a node with no
			// replicator; capsule distribution rides peerStorageEnabled.
			//
			// This is the only mode that can be an INCOMPLETE restore target:
			// it boots empty on purpose and waits for the operator to apply a
			// capsule. Hold an unknown channel's reestablish for that window
			// rather than failing the channel the restore is about to resume
			// (spec 5.7, issue #462).
			//
			// The capsule is this mode's only replica, so the journal has to
			// keep fitting it: snapshot to the capsule budget rather than the
			// 4 MiB guardian default, or one channel outgrows inline restore
			// after a handful of frames (issue #695).
			this.recoveryNodeConfig = {
				enabled: true,
				durability: 'local',
				unknownChannelReestablishHoldMs: this._reestablishHoldMs,
				snapshotIntervalBytes: PEER_STORAGE_SNAPSHOT_INTERVAL_BYTES
			};
			return;
		}
		// A guardian-backed mode does not start over asset channels (issue
		// #2093): refused here, before a guardian is asked anything, before
		// the node is built and before a frame of the journal can leave.
		this.refuseGuardianModeOverAssetChannels(mode);
		// Guardian-backed modes. The daemon validates the guardian set before
		// create; parsing again here gives library callers the same refusals.
		let guardians = (opts.recoveryGuardians ?? []).map(parseGuardianEntry);
		// A rotation moves the configured set inside the journal (wire 5.9
		// step 4); the env then names the outgoing set until the operator
		// updates it. The journal wins, and the status route says so.
		this._configuredSetStale = false;
		const persisted = readGuardianSet(this.storage);
		// The journal names a set only once a rotation put it there (this
		// device's own, or one it followed), and a rotation's incoming set
		// already holds the namespace; so a set the journal names is one on
		// which a fresh genesis is never the right answer (issue #722).
		let following =
			persisted !== null && persisted.length === CRASH_V1_PROFILE.total;
		if (persisted && persisted.length === CRASH_V1_PROFILE.total) {
			const persistedParsed = persisted.map(parseGuardianEntry);
			if (
				!sameGuardianIds(
					persistedParsed.map((g) => g.guardianId.toString('hex')),
					guardians.map((g) => g.guardianId.toString('hex'))
				)
			) {
				this._configuredSetStale = true;
				this.log(
					'warn',
					"Configured guardians predate a rotation; using the journal's set",
					{
						configured: guardians.map((g) => g.guardianId.toString('hex')),
						journal: persisted.map((g) => g.guardianId)
					}
				);
				guardians = persistedParsed;
			}
		}
		let decision = await this.decideGuardianBoot(
			guardians,
			mode,
			opts,
			following
		);
		// A set that retired this namespace hands over the rotation (wire
		// 5.11); follow it to the live set, and adopt its generation so this
		// device's own capsule and registration order correctly.
		for (
			let hop = 0;
			hop < MAX_ROTATION_HOPS && decision.kind === 'rotated';
			hop++
		) {
			guardians = this.followRotation(
				guardians,
				decision.generation,
				decision.entries
			);
			following = true;
			decision = await this.decideGuardianBoot(
				guardians,
				mode,
				opts,
				following
			);
		}
		if (decision.kind === 'rotated') {
			throw new BeignetError(
				'RECOVERY_UNAVAILABLE',
				`this namespace was rotated more than ${MAX_ROTATION_HOPS} times in a row; refusing to follow further`
			);
		}
		if (decision.kind === 'run') {
			this._recoveryRun = decision;
			this.recoveryNodeConfig = decision.recovery;
			return;
		}
		if (decision.kind === 'restore-required') {
			this._restoreDecision = decision;
			this._restorePending = true;
			return;
		}
		if (decision.outcome === 'rotation-target-empty') {
			throw new BeignetError(
				'RECOVERY_UNAVAILABLE',
				`Recovery ${decision.outcome}: ${decision.detail}. Nothing was ` +
					'registered; the incoming set of the rotation should already ' +
					'hold this namespace, so check that the rotation reached it ' +
					'before retrying.'
			);
		}
		throw new BeignetError(
			'RECOVERY_UNAVAILABLE',
			`Recovery ${decision.outcome}: ${decision.detail}. Ownership of ` +
				'this namespace cannot be decided without a guardian quorum; ' +
				'retry when the guardian set is reachable.'
		);
	}

	/**
	 * The set this device is currently pointed at: the journal's configured
	 * set once a rotation has moved it, the env's until then (the same
	 * precedence prepareRecovery applies).
	 */
	private currentGuardianSet(opts: BeignetNodeOptions): IParsedGuardian[] {
		const persisted = readGuardianSet(this.storage);
		const entries: Array<string | IGuardianConfigEntry> =
			persisted && persisted.length === CRASH_V1_PROFILE.total
				? persisted
				: opts.recoveryGuardians ?? [];
		return entries.map(parseGuardianEntry);
	}

	/**
	 * Follow a root-signed rotation (wire 5.11) from the set this device was
	 * pointed at to the incoming set it names: adopt the generation so this
	 * device's own capsule and registration order correctly, persist the
	 * incoming set as the journal's configured set, and return it parsed.
	 * Shared by the boot decision loop and the restore route, which meet
	 * the same rotation at different moments (issues #701, #714).
	 */
	private followRotation(
		from: IParsedGuardian[],
		generation: bigint,
		entries: IGuardianConfigEntry[]
	): IParsedGuardian[] {
		let next: IParsedGuardian[];
		try {
			next = entries.map(parseGuardianEntry);
		} catch (error) {
			throw new BeignetError(
				'RECOVERY_UNAVAILABLE',
				`this namespace was rotated to generation ${generation} but the rotation names a guardian this daemon cannot address: ${
					error instanceof Error ? error.message : String(error)
				}`
			);
		}
		this._followedRotation = {
			generation: generation.toString(),
			from: from.map((g) => g.guardianId.toString('hex')),
			to: next.map((g) => g.guardianId.toString('hex'))
		};
		this.log(
			'info',
			'Following a guardian-set rotation',
			this._followedRotation
		);
		this.emit('recovery:rotation-followed', this._followedRotation);
		this.storage.setRecoveryMeta?.(
			JOURNAL_META_KEYS.generation,
			generation.toString()
		);
		this.storage.setRecoveryMeta?.(
			REPLICATION_META_KEYS.guardianSet,
			JSON.stringify(entries)
		);
		return next;
	}

	/**
	 * One boot decision against one guardian set (assembly.ts). `following`
	 * marks a set reached through a rotation, on which no genesis is ever
	 * registered (issue #722).
	 */
	private async decideGuardianBoot(
		guardians: IParsedGuardian[],
		mode: 'async-remote' | 'quorum',
		opts: BeignetNodeOptions,
		following: boolean
	): Promise<GuardianBootDecision> {
		this.recoveryGuardianSet = guardians;
		return buildGuardianRecovery({
			storage: this.storage,
			nodeSecret: this.nodeSecret(),
			durability: mode,
			guardians,
			following,
			transportFor: (guardian): IBolt8GuardianTransport | undefined =>
				this.guardianTransportFor(guardian, opts),
			onBarrierEvent: (event) => {
				if (event.type === 'barrier:unreachable') {
					this.log('warn', 'Recovery guardian unreachable', {
						detail: event.detail
					});
					this.emit('recovery:guardian_unreachable', {
						detail: event.detail,
						...(event.sequence !== undefined
							? { sequence: event.sequence.toString() }
							: {})
					});
				}
			},
			onGateEvent: (event) => {
				this.log(
					event.type === 'gate:fenced' ? 'error' : 'info',
					`Recovery gate: ${event.type}`,
					{ detail: event.detail }
				);
			},
			onReplicationEvent: (event) => {
				this.log('debug', `Recovery replication: ${event.type}`, {
					detail: event.detail
				});
				this.relayRecordTooLarge(event);
			}
		});
	}

	/**
	 * A guardian that refuses a record as too large, or because its quota
	 * is full, can take nothing after it, so in quorum mode the node stops
	 * releasing channel updates and in async mode its backup stops
	 * advancing. One that advertises a record limit below the floor is sent
	 * nothing at all (issue #1954). None of these shows up anywhere else.
	 */
	private relayRecordTooLarge(event: IGuardianReplicationEvent): void {
		const relayed: Partial<
			Record<IGuardianReplicationEvent['type'], [string, string]>
		> = {
			'record:too-large': [
				'Recovery guardian refused an oversized record',
				'RECOVERY_RECORD_TOO_LARGE'
			],
			'record:quota-refused': [
				'Recovery guardian refused a record: its quota is full',
				'RECOVERY_GUARDIAN_QUOTA_EXCEEDED'
			],
			'record:limit-too-small': [
				'Recovery guardian refused: its record limit is too small for this node',
				'RECOVERY_GUARDIAN_LIMIT_TOO_SMALL'
			]
		};
		const entry = relayed[event.type];
		if (!entry) return;
		const [message, code] = entry;
		this.log('error', message, { detail: event.detail });
		const data = {
			code,
			message: event.detail,
			timestamp: Date.now()
		};
		// Reported once per record, so a boot-time refusal must also reach
		// the callback, which exists before any listener can attach.
		this._bootOpts?.onError?.(data);
		this.emit('node:error', data);
	}

	/**
	 * Confirm the writer lease with the guardian quorum, retrying on a
	 * 5s-doubling-to-60s backoff until confirmed or fenced. The gate opening
	 * releases the node's held dials; a fence is relayed so operators see it.
	 */
	private startRecoveryConfirmLoop(): void {
		const run = this._recoveryRun;
		if (!run) return;
		let delayMs = 5_000;
		const attempt = async (): Promise<void> => {
			if (this.destroyed) return;
			try {
				const outcome = await run.confirm();
				if (outcome.state === 'confirmed') {
					this.log('info', 'Recovery gate confirmed; peer traffic released', {
						confirming: outcome.confirming
					});
					this.startRecoveryLeaseCheck();
					this.resumeRotationWork();
					// The quarantine refused the step-10 bind; nothing else
					// binds it once the gate opens (issue #933).
					this.bindHeldListeners();
					return;
				}
				if (outcome.state === 'fenced') {
					// The gate found a newer epoch at startup: same event the
					// barrier relays for a running node, same payload shape.
					this.relayRecoveryFenced(outcome.supersededBy);
					return;
				}
				this.log('warn', 'Recovery gate still quarantined; retrying', {
					confirming: outcome.confirming,
					nextRetryMs: delayMs
				});
			} catch (err) {
				this.log('warn', 'Recovery gate confirmation attempt failed', {
					error: err instanceof Error ? err.message : String(err),
					nextRetryMs: delayMs
				});
			}
			this._confirmTimer = setTimeout(() => {
				void attempt();
			}, delayMs);
			this._confirmTimer.unref?.();
			delayMs = Math.min(delayMs * 2, 60_000);
		};
		void attempt();
	}

	/**
	 * Relay a fence ONCE, whichever side noticed the takeover first (the
	 * barrier on a refused append, the startup gate, or the idle lease
	 * check), with one payload shape. The lease check has nothing left to
	 * learn once the device is fenced, so it stops here too.
	 */
	private relayRecoveryFenced(
		supersededBy: GuardianState | null | undefined
	): void {
		this.stopRecoveryLeaseCheck();
		// The fence closed every listener and a held one never binds: say so
		// rather than report one bound or held forever.
		this.fenceListeners();
		if (this._recoveryFenceRelayed) return;
		this._recoveryFenceRelayed = true;
		this.emit('recovery:fenced', {
			supersededBy: supersededBy
				? {
						epoch: supersededBy.lease.epoch.toString(),
						writerPublicKey: supersededBy.lease.writerPublicKey.toString('hex'),
						sequence: supersededBy.logHead.sequence.toString(),
						frameHash: supersededBy.logHead.frameHash.toString('hex')
				  }
				: null
		});
	}

	/**
	 * Periodic lease re-check for an idle confirmed writer (issue #455).
	 *
	 * Fencing is enforced on commits and the startup gate covers restarts,
	 * so a superseded device that stays idle keeps reporting itself as the
	 * owner until one of those happens. This asks the guardian set on a
	 * cadence and, on a proven newer epoch, fences through the same gate
	 * path the startup check uses (the node hard-freezes its transports and
	 * the status route flips to fenced). It needs no quorum: one verified
	 * higher-epoch state is the same evidence a refused append yields. An
	 * outage or a partial answer changes nothing, by the gate's contract.
	 */
	private startRecoveryLeaseCheck(): void {
		const run = this._recoveryRun;
		if (!run || this._leaseCheckTimer || this._leaseCheckIntervalMs <= 0) {
			return;
		}
		this._leaseCheckTimer = setInterval(() => {
			if (this.destroyed || this._leaseCheckInFlight) return;
			this._leaseCheckInFlight = true;
			run
				.recheck()
				.then((outcome) => {
					if (outcome.state !== 'fenced') return;
					this.log(
						'error',
						'Recovery lease check: a newer writer epoch owns this ' +
							'namespace; this device is fenced'
					);
					this.relayRecoveryFenced(outcome.supersededBy);
				})
				.catch((err) => {
					this.log('debug', 'Recovery lease check failed', {
						error: err instanceof Error ? err.message : String(err)
					});
				})
				.finally(() => {
					this._leaseCheckInFlight = false;
				});
		}, this._leaseCheckIntervalMs);
		this._leaseCheckTimer.unref?.();
	}

	private stopRecoveryLeaseCheck(): void {
		if (this._leaseCheckTimer) {
			clearInterval(this._leaseCheckTimer);
			this._leaseCheckTimer = undefined;
		}
	}

	/** True while the daemon must hold every route except the recovery surface. */
	get restorePending(): boolean {
		return this._restorePending;
	}

	/**
	 * The recovery picture for GET /recovery/status. Always answers (a 404
	 * from an older daemon is the "predates the feature" probe; a 200 with
	 * state 'disabled' means supported but off).
	 */
	getRecoverySurfaceStatus(): {
		mode: RecoveryMode;
		profile: 'crash-v1' | null;
		/** The guardian-set generation the journal is at (wire 5.9). */
		generation: string;
		/** The env names a set the journal has rotated away from; the journal's set is in force. */
		configuredSetStale: boolean;
		rotation: {
			inProgress: boolean;
			/** An intent persisted before its switch; resumes once the gate confirms. */
			pending: boolean;
			/** A retirement still owed to an outgoing set; retried in the background. */
			retirePending: boolean;
			lastEvent: { type: string; detail: string } | null;
			/** The rotation this boot followed from a retired set to the live one. */
			followed: { generation: string; from: string[]; to: string[] } | null;
		};
		guardians: Array<{ guardianId: string; url: string }>;
		state:
			| 'disabled'
			| 'running'
			| 'restore-required'
			| 'restoring'
			| 'restart-required'
			| 'fenced';
		node: ReturnType<LightningNode['getRecoveryStatus']> | null;
		/** Recovery Capsules storage peers returned this session (spec 5.4). */
		capsules: {
			candidates: number;
			best: {
				writerEpoch: string;
				latestSequence: string;
				inline: boolean;
				channelCount: number;
				/**
				 * Guardian locators the capsule names, credentials redacted:
				 * what a seed restore with no configuration needs to rebuild
				 * BEIGNET_RECOVERY_GUARDIANS (issue #457). Reported, never
				 * adopted over the configured set.
				 */
				guardians: IReportedGuardian[];
				fromPeer: string;
				receivedAt: number;
			} | null;
		};
		restore?: {
			inProgress: boolean;
			lastEvent?: { type: string; detail: string };
		};
		/** Automatic capsule application, peer-storage mode (issue #690). */
		autoApply: {
			enabled: boolean;
			phase: 'idle' | 'settling' | 'applying' | 'applied' | 'refused';
			/** While settling: when the next decision falls (the settle floor,
			 *  then the ceiling while storage peers are still owed). */
			settleUntil: number | null;
			lastReason: string | null;
			/** Asset channels: the refusal of the apply for the ones the
			 *  capsule holds, while that capsule still waits. */
			refusal?: AssetRestoreRefusal;
			/** Asset channels: the asset entries a Tier 1 apply skipped. */
			skippedAssetChannels?: IRestoreAssetChannel[];
		};
	} {
		const autoApply = this.describeAutoApply();
		const guardians = this.recoveryGuardianSet.map((g) => ({
			guardianId: g.guardianId.toString('hex'),
			url: g.url
		}));
		const rotationState = this.rotationStateForStatus();
		const rotationView = {
			generation: rotationState.generation,
			configuredSetStale: this._configuredSetStale,
			rotation: {
				inProgress: this._rotationInFlight,
				pending: rotationState.pending !== null,
				retirePending: rotationState.retirePending,
				lastEvent: this._lastRotationEvent,
				followed: this._followedRotation
			}
		};
		const profile =
			this.recoveryMode === 'async-remote' || this.recoveryMode === 'quorum'
				? ('crash-v1' as const)
				: null;
		const capsules = this.describeRetrievedCapsules();
		const restore = {
			inProgress: this._restoreInFlight,
			...(this._lastRestoreEvent ? { lastEvent: this._lastRestoreEvent } : {})
		};
		if (this._restartRequired) {
			return {
				mode: this.recoveryMode,
				profile,
				...rotationView,
				guardians,
				state: 'restart-required',
				node: null,
				capsules,
				restore,
				autoApply
			};
		}
		if (this.recoveryMode === 'off') {
			return {
				mode: 'off',
				profile: null,
				...rotationView,
				guardians: [],
				state: 'disabled',
				node: null,
				capsules,
				autoApply
			};
		}
		if (this._restorePending || this._resuming) {
			// A capsule restore rebuilding the node in-process has no node to
			// ask for the window; it reads as restoring, like the guardian
			// takeover does while its deferred node is built.
			return {
				mode: this.recoveryMode,
				profile,
				...rotationView,
				guardians,
				state: this._restoreInFlight ? 'restoring' : 'restore-required',
				node: null,
				capsules,
				restore,
				autoApply
			};
		}
		const node = this.node.getRecoveryStatus();
		return {
			mode: this.recoveryMode,
			profile,
			...rotationView,
			guardians,
			state: node.fenced || node.gate === 'fenced' ? 'fenced' : 'running',
			node,
			capsules,
			...(this._lastRestoreEvent ? { restore } : {}),
			autoApply
		};
	}

	/** True after a Tier 2 capsule restore: only a restart serves a node again. */
	get restartRequired(): boolean {
		return this._restartRequired;
	}

	/** Best retrieved capsule by (writerEpoch, latestSequence), for status. */
	private describeRetrievedCapsules(): ReturnType<
		BeignetNode['getRecoverySurfaceStatus']
	>['capsules'] {
		let best:
			| (ReturnType<
					BeignetNode['getRecoverySurfaceStatus']
			  >['capsules']['best'] & {
					epoch: bigint;
					sequence: bigint;
			  })
			| null = null;
		for (const [fromPeer, c] of this._peerRetrievedCapsules) {
			// Highest head wins; at an equal head an inline replica beats an
			// SCB-only twin, which is also the order the restore tries them.
			if (
				!best ||
				c.writerEpoch > best.epoch ||
				(c.writerEpoch === best.epoch && c.latestSequence > best.sequence) ||
				(c.writerEpoch === best.epoch &&
					c.latestSequence === best.sequence &&
					c.inline &&
					!best.inline)
			) {
				best = {
					epoch: c.writerEpoch,
					sequence: c.latestSequence,
					writerEpoch: c.writerEpoch.toString(),
					latestSequence: c.latestSequence.toString(),
					inline: c.inline,
					channelCount: c.channelCount,
					guardians: redactGuardians(c.guardians),
					fromPeer,
					receivedAt: c.receivedAt
				};
			}
		}
		if (!best) return { candidates: 0, best: null };
		const { epoch: _e, sequence: _s, ...rest } = best;
		return { candidates: this._peerRetrievedCapsules.size, best: rest };
	}

	/**
	 * The admin handoff of the best retrieved capsule's guardian set WITH
	 * its transport credentials (POST /recovery/capsule-guardians). The
	 * status route redacts credentials because it is readonly; an operator
	 * restarting in a guardian mode whose guardians require authentication
	 * needs them back, and the config file accepts exactly the entries
	 * returned here. Nothing is adopted or persisted by this call.
	 */
	revealCapsuleGuardians(): {
		fromPeer: string;
		head: { writerEpoch: string; latestSequence: string };
		guardians: GuardianDescriptor[];
		/** Config-file ready entries for recoveryGuardians. */
		entries: IGuardianConfigEntry[];
	} {
		const best = this.describeRetrievedCapsules().best;
		if (!best) {
			throw new BeignetError(
				'CAPSULE_RESTORE_NO_CANDIDATES',
				'No storage peer has returned a Recovery Capsule this session. ' +
					'Connect to the peers this node had channels with and retry.'
			);
		}
		const held = this._peerRetrievedCapsules.get(best.fromPeer)!;
		return {
			fromPeer: best.fromPeer,
			head: {
				writerEpoch: best.writerEpoch,
				latestSequence: best.latestSequence
			},
			guardians: held.guardians,
			entries: held.guardians.map((g) => ({
				guardianId: g.guardianId,
				url: g.transports[0].url,
				...(g.auth ? { auth: g.auth } : {})
			}))
		};
	}

	/**
	 * Restore this node from the Recovery Capsules storage peers returned
	 * (POST /recovery/restore-capsule, spec 5.4): peer-storage mode's
	 * counterpart to restoreFromGuardians.
	 *
	 * The capsules only arrive once a node is running and connected, but a
	 * Tier 2 install needs an EMPTY database, and even a fresh peer-storage
	 * node has journaled its genesis snapshot by then. So the install goes
	 * into a new database file, the running node (which must itself hold no
	 * channel state) is torn down, the files are swapped, and the daemon
	 * holds in the restart-required state: a restart boots on the restored
	 * state and the channels resume through reestablish. The previous
	 * database is kept beside it, never deleted. A Tier 1 outcome (no inline
	 * journal validated) needs none of that: the embedded SCB goes through
	 * recoverFromStaticChannelBackup on the live node, exactly like
	 * POST /restore/scb.
	 *
	 * Local durability has no fencing (spec 5.6): if the old device is still
	 * running, nothing stops it from acting on the same channels, which is
	 * why the daemon route demands an explicit confirm.
	 *
	 * A capsule that names guardians belongs to a guardian-backed namespace
	 * and is refused: that state restores through the guardian set with
	 * fencing. `unfenced` is the explicitly labelled escape hatch spec 5.7
	 * reserves for an operator whose guardian set is gone (issue #459): it
	 * proceeds anyway, cannot fence the old writer and says so, and is
	 * limited to a chain that never promised quorum, because a quorum-marked
	 * journal refuses to boot unbarriered and so could only ever be restored
	 * through its guardians or the SCB route.
	 */
	async restoreFromCapsules(
		options: {
			unfenced?: boolean;
			resume?: boolean;
			/**
			 * Leave the asset channels the capsule holds out of the restore,
			 * in place of refusing it (issue #2093): nothing of them is
			 * written, and the answer lists them in `omittedAssetChannels`.
			 */
			omitAssetChannels?: boolean;
		} = {}
	): Promise<{
		tier: 1 | 2;
		channelCount: number;
		framesApplied: number;
		head: { writerEpoch: string; latestSequence: string };
		newestSeenHead: { writerEpoch: string; latestSequence: string };
		rejectedCandidates: number;
		restartRequired: boolean;
		/**
		 * Tier 2 with resume: the node was rebuilt in-process on the
		 * installed database, so no restart follows (issue #690).
		 */
		resumed?: boolean;
		/** Channels the capsule's SCB names that its journal did not carry:
		 *  recovered through the peer (they close safely), never resumed. */
		uncovered?: string[];
		/**
		 * Set when the escape hatch restored a guardian-backed capsule: the
		 * old writer is NOT fenced, and these are the guardians it named.
		 */
		unfenced?: { guardians: IReportedGuardian[] };
		recovering?: string[];
		skipped?: Array<{ channelId: ChannelIdHex; reason: string }>;
		/**
		 * With omitAssetChannels: the asset channels the capsule held, which
		 * were left out. Present only when there was one.
		 */
		omittedAssetChannels?: IRestoreAssetChannel[];
		/**
		 * Tier 1 without omitAssetChannels: the asset entries of the backup
		 * that the recovery skipped, each of them also in `skipped` with its
		 * reason. Present only when there was one.
		 */
		skippedAssetChannels?: IRestoreAssetChannel[];
		/**
		 * With omitAssetChannels: the payments that were in flight on a
		 * channel left out, by payment hash. Each stays PENDING and carries
		 * `unresolved` on its row. Present only when there was one.
		 */
		unresolvedPayments?: PaymentHashHex[];
	}> {
		if (this._restoreInFlight) {
			throw new BeignetError(
				'RESTORE_IN_PROGRESS',
				'A restore is already running; poll the status route.'
			);
		}
		// The escape hatch is authorization, so only the exact boolean counts:
		// a truthy string from a library caller must not open it.
		if (
			options.unfenced !== undefined &&
			typeof options.unfenced !== 'boolean'
		) {
			throw new BeignetError('INVALID_PARAMS', 'unfenced must be a boolean');
		}
		const unfencedRequested = options.unfenced === true;
		// Leaving channels out is the caller's own word, so only the exact
		// boolean counts here too.
		if (
			options.omitAssetChannels !== undefined &&
			typeof options.omitAssetChannels !== 'boolean'
		) {
			throw new BeignetError(
				'INVALID_PARAMS',
				'omitAssetChannels must be a boolean'
			);
		}
		const omitAssetChannels = options.omitAssetChannels === true;
		if (options.resume !== undefined && typeof options.resume !== 'boolean') {
			throw new BeignetError('INVALID_PARAMS', 'resume must be a boolean');
		}
		// Rebuilding in-process needs the boot options; a caller that never
		// booted through init holds for a restart like the manual route.
		const resume = options.resume === true && this._bootOpts !== undefined;
		if (this.storageInjected) {
			throw new BeignetError(
				'CAPSULE_RESTORE_UNSUPPORTED',
				'Capsule restore installs a SQLite database; this node runs on ' +
					'the storage passed to create()'
			);
		}
		if (this.recoveryMode !== 'peer-storage' || this._restorePending) {
			throw new BeignetError(
				'CAPSULE_RESTORE_UNSUPPORTED',
				'Capsule restore applies to peer-storage mode only. Guardian ' +
					'modes restore through the guardian set (the /recovery/restore ' +
					'route); with recovery off there is no journal to restore, so ' +
					'use the SCB a peer returned (/backup/peer-retrieved) with the ' +
					'SCB restore route instead.'
			);
		}
		if (this._peerRetrievedCapsules.size === 0) {
			throw new BeignetError(
				'CAPSULE_RESTORE_NO_CANDIDATES',
				'No storage peer has returned a Recovery Capsule this session. ' +
					'Connect to the peers this node had channels with and retry.'
			);
		}
		try {
			assertEmptyTarget(this.storage);
		} catch (err) {
			throw new BeignetError(
				'CAPSULE_RESTORE_TARGET_DIRTY',
				'This database already holds channel, payment or invoice state ' +
					'that a restore would discard; run the restore from a fresh ' +
					'data directory (' +
					(err instanceof Error ? err.message : String(err)) +
					')'
			);
		}
		this._restoreInFlight = true;
		const progress = (type: string, detail: string): void => {
			this._lastRestoreEvent = { type, detail };
			this.log('info', `Capsule restore: ${type}`, { detail });
			this.emit('recovery:restore-progress', { type, detail });
		};
		const Sqlite = sqliteStorageClass();
		const stagedPath = path.join(
			this.requireDataDir(),
			`${this.networkName}.db.capsule-restore`
		);
		const dropStaged = (): void => {
			for (const suffix of ['', '-wal', '-shm']) {
				try {
					nodeFs().unlinkSync(`${stagedPath}${suffix}`);
				} catch {
					// Not there.
				}
			}
		};
		// Set once the extensions' rows are copied (Tier 2, below).
		let releaseExtensionWrites: (() => void) | undefined;
		try {
			const blobs = [...this._peerRetrievedCapsules.values()].map(
				(c) => c.blob
			);
			progress(
				'capsule:selecting',
				`${blobs.length} candidate capsule(s) from storage peers`
			);
			assertLegacyWalletFile(stagedPath);
			dropStaged();
			// Everything up to the marker write is a TARGET failure unless the
			// library says otherwise: the candidates are only to blame for a
			// CapsuleCandidateError (nothing decrypted, conflicting heads, no
			// candidate validated); a staged file that cannot be opened or
			// written is an operational fault and is reported as one.
			const installFailure = (err: unknown): BeignetError =>
				this.assetRestoreRefusal(err) ??
				(err instanceof CapsuleCandidateError
					? new BeignetError(
							'CAPSULE_RESTORE_FAILED',
							`No retrieved capsule could be restored: ${err.message}`
					  )
					: new BeignetError(
							'CAPSULE_RESTORE_INSTALL_FAILED',
							`Could not write the restored database: ${
								err instanceof Error ? err.message : String(err)
							}`
					  ));
			let staged: SqliteStorage;
			try {
				staged = new Sqlite(
					stagedPath,
					() => {
						/* a fresh file has no rows to skip */
					},
					this._storageEncryptionKey
						? { encryptionKey: this._storageEncryptionKey }
						: undefined
				);
				staged.open();
			} catch (err) {
				dropStaged();
				throw installFailure(err);
			}
			let result: ReturnType<typeof restoreBestRecoveryCapsule>;
			try {
				result = restoreBestRecoveryCapsule(blobs, staged, this.nodeSecret(), {
					expectedNetwork: this.toLnNetwork(this.networkName),
					scratchStorage: (): SqliteStorage => {
						const scratch = new Sqlite(':memory:');
						scratch.open();
						return scratch;
					},
					...(this._restoreAuxiliaryChannels
						? { auxiliaryChannels: this._restoreAuxiliaryChannels }
						: {}),
					...(omitAssetChannels ? { omitAuxiliaryChannels: true } : {})
				});
			} catch (err) {
				staged.close();
				dropStaged();
				throw installFailure(err);
			}
			const head = {
				writerEpoch: result.capsule.writerEpoch.toString(),
				latestSequence: result.capsule.latestSequence.toString()
			};
			const newestSeenHead = {
				writerEpoch: result.newestSeenHead.writerEpoch.toString(),
				latestSequence: result.newestSeenHead.latestSequence.toString()
			};
			// A capsule that names guardians describes a guardian-backed
			// namespace, and neither tier below is the right restore for one.
			// Tier 2 here would install the state without the 5.7 takeover
			// that fences a still-running old writer (and a quorum-marked
			// journal then refuses to boot unbarriered anyway); Tier 1 would
			// persist DLP recovery and ask the peers to force-close channels
			// the guardians could have resumed exactly. Stop before either
			// acts: the locators are on the status route and the admin
			// handoff, and the restore is the guardian path after a restart.
			// The SCB emergency path stays what it always was, the peer
			// retrieved backup through the SCB restore route.
			// A quorum-marked chain never installs from peer storage, locators
			// or not (a capsule from before #458 carries none): the node
			// refuses to run it unbarriered at construction, so the install
			// could never boot in this mode, and every exactness that chain
			// certified rests on the guardian quorum this route bypasses.
			if (
				result.tier === 2 &&
				chainPromisedQuorum(
					staged,
					deriveRecoveryMasterKey(this.nodeSecret()),
					getPublicKey(this.nodeSecret())
				)
			) {
				staged.close();
				dropStaged();
				throw new BeignetError(
					'CAPSULE_RESTORE_QUORUM_NAMESPACE',
					'The best capsule carries a quorum-durability journal, which ' +
						'cannot boot without its guardian quorum even unfenced; ' +
						'restore through the guardian set, or recover the channels ' +
						'from the peer-retrieved backup with the SCB restore route.'
				);
			}
			let unfenced: { guardians: IReportedGuardian[] } | undefined;
			if (result.capsule.guardians.length > 0) {
				const locators = redactGuardians(result.capsule.guardians);
				if (!unfencedRequested) {
					staged.close();
					dropStaged();
					this.log(
						'warn',
						'Capsule restore refused: capsule names a guardian set',
						{
							guardians: locators
						}
					);
					throw new BeignetError(
						'CAPSULE_RESTORE_GUARDIAN_BACKED',
						`The best capsule names ${locators.length} guardian(s): its state ` +
							'belongs to a guardian-backed namespace, which restores through ' +
							'the guardian set with fencing, not from peer storage. Restart ' +
							'in that recovery mode with the guardians the capsule names ' +
							'(capsules.best.guardians on the status route, or the ' +
							'capsule-guardians handoff when they need credentials); for an ' +
							'emergency SCB-only recovery use the peer-retrieved backup with ' +
							'the SCB restore route. An operator whose guardian set is gone ' +
							'can pass unfenced: true, which cannot fence the old writer.'
					);
				}
				// The escape hatch: the quorum guard above already ran.
				unfenced = { guardians: locators };
				this.log(
					'warn',
					'UNFENCED capsule restore: the capsule names a guardian set and ' +
						'the previous writer is not fenced; if it still runs, it keeps ' +
						'acting on these channels',
					{ guardians: locators }
				);
				progress(
					'capsule:unfenced',
					`restoring a guardian-backed capsule without fencing: the previous writer is NOT fenced (${locators.length} guardian(s) named)`
				);
			}
			const omittedAssetChannels = omitAssetChannels
				? restoreOmittedAssetChannels(result)
				: [];
			const omittedIds = new Set(
				omittedAssetChannels.map((channel) => channel.channelId.toLowerCase())
			);
			// What the backup names and the restore did not leave out.
			const backedUp = result.scb.channels.filter(
				(entry) => !omittedIds.has(entry.channelId.toLowerCase())
			);
			const common = {
				channelCount: result.scb.channels.length,
				framesApplied: result.framesApplied,
				head,
				newestSeenHead,
				rejectedCandidates: result.rejectedCandidates,
				...(unfenced ? { unfenced } : {}),
				...(omittedAssetChannels.length > 0 ? { omittedAssetChannels } : {}),
				...(result.tier === 2 && result.unresolvedPayments
					? {
							unresolvedPayments: result.unresolvedPayments.map(
								(hash) => hash as PaymentHashHex
							)
					  }
					: {})
			};

			if (result.tier === 1) {
				// Nothing was written to the staged file; the SCB is the whole
				// answer and the live node takes it like any SCB restore.
				staged.close();
				dropStaged();
				progress(
					'capsule:tier1',
					`no inline journal validated; recovering ${backedUp.length} channel(s) from the embedded SCB`
				);
				const { recovering, skipped } =
					await this.node.recoverFromStaticChannelBackup(backedUp);
				this._bootTargetEmpty = false;
				// Asset channels: a backup holds nothing of an asset channel's
				// asset state, so its entry is skipped unless the provider said
				// it can restore it. The ones skipped are listed as a refusal
				// lists them, beside the reasons in `skipped`.
				const skippedIds = new Set(
					skipped.map((entry) => entry.channelId.toLowerCase())
				);
				const skippedAssetChannels = restoreOmittedAssetChannels({
					tier: 1,
					scb: { ...result.scb, channels: backedUp }
				}).filter((channel) => skippedIds.has(channel.channelId.toLowerCase()));
				const info = {
					tier: 1 as const,
					...common,
					restartRequired: false,
					recovering,
					skipped,
					...(skippedAssetChannels.length > 0 ? { skippedAssetChannels } : {})
				};
				progress(
					'restore:complete',
					`Tier 1: ${recovering.length} channel(s) recovering, ${skipped.length} skipped`
				);
				this.emit('recovery:restored', {
					exact: false,
					framesApplied: 0,
					guardiansRepaired: 0,
					epoch: head.writerEpoch,
					tier: 1,
					restartRequired: false
				});
				return info;
			}

			// Tier 2: the staged database is the node's exact state. The daemon
			// state that lives beside the channel state in this database (the
			// persisted API-key rotations and revocations above all, then the
			// webhooks and the peer addresses the operator just used) is
			// carried across, or a restart would resurrect a revoked key.
			try {
				this.carryDaemonState(this.sqlite()!, staged);
			} catch (err) {
				staged.close();
				dropStaged();
				throw installFailure(err);
			}
			// The extensions' rows are in the staged database now, and the
			// teardown that fences their views comes after the event below. A
			// write to the running database in between (from a listener of
			// that event) would be acknowledged and then lost in the swap, so
			// their writes are refused from the copy on. Released in the
			// finally, which matters only when the install gives up before
			// the teardown and the node carries on with this database.
			releaseExtensionWrites = this._extensionHost?.holdWrites();
			staged.close();
			progress(
				'capsule:installed',
				`Tier 2: ${result.framesApplied} frame(s) replayed at epoch ${head.writerEpoch} sequence ${head.latestSequence}`
			);

			// The swap is two renames with a crash window between them. The
			// marker written first makes it durable: init() finishes whatever
			// a crash left behind before the next boot opens a database, so
			// no restart can land on an empty one. From the marker on, only a
			// restart serves a node again, whatever happens below.
			const dbPath = path.join(this.requireDataDir(), `${this.networkName}.db`);
			const keptPath = `${dbPath}.pre-capsule-restore-${new Date()
				.toISOString()
				.replace(/[:.]/g, '-')}`;
			const marker: ICapsuleRestoreMarker = {
				version: 1,
				stagedAt: Date.now(),
				staged: path.basename(stagedPath),
				keep: path.basename(keptPath),
				head,
				tier: 2,
				...(this._bootOpts?.assetConversion
					? { finalGeneration: 6 as const }
					: {})
			};
			try {
				writeFileAtomic(
					this.capsuleRestoreMarkerPath(),
					JSON.stringify(marker)
				);
			} catch (err) {
				dropStaged();
				throw installFailure(err);
			}
			if (resume) this._resuming = true;
			else this._restartRequired = true;
			// Tear the running node down and close the database, then swap the
			// files through the same path a crashed swap resumes on.
			this.teardownNodeForRestart();
			try {
				this.finishStagedCapsuleRestore(dbPath);
			} catch (err) {
				// The marker is still there: the next boot completes the swap.
				this._resuming = false;
				this._restartRequired = true;
				this.log('error', 'Capsule restore swap did not complete', {
					error: err instanceof Error ? err.message : String(err)
				});
				throw new BeignetError(
					'CAPSULE_RESTORE_INSTALL_FAILED',
					'The restored database was written but the file swap did not ' +
						'complete; restart the daemon, which finishes the install (' +
						(err instanceof Error ? err.message : String(err)) +
						')'
				);
			}
			if (!resume) {
				const info = {
					tier: 2 as const,
					...common,
					restartRequired: true
				};
				progress(
					'restore:complete',
					`restored database installed (previous kept at ${path.basename(
						keptPath
					)}); restart the daemon to resume ${backedUp.length} channel(s)`
				);
				this.emit('recovery:restored', {
					exact: true,
					framesApplied: result.framesApplied,
					guardiansRepaired: 0,
					epoch: head.writerEpoch,
					tier: 2,
					restartRequired: true
				});
				return info;
			}

			// The automatic path (issue #690): rebuild the node in-process on
			// the installed database, the way the guardian restore builds its
			// deferred node, so no restart stands between the install and the
			// channels resuming. The daemon holds every non-recovery route for
			// the window (resuming). A rebuild that fails falls back to the
			// restart-required hold: the database is installed either way, and
			// a restart runs on it.
			progress(
				'capsule:resuming',
				`rebuilding the node in-process on the restored database (previous kept at ${path.basename(
					keptPath
				)})`
			);
			const opts = this._bootOpts!;
			let uncoveredEntries: IStaticChannelBackup['channels'] = [];
			try {
				if (opts.finalTaprootWallet && opts.assetConversion) {
					const nodeId = getPublicKey(this.nodeSecret()).toString('hex');
					const binding: IFinalWalletBinding = {
						encryptionKey: this._storageEncryptionKey!,
						assetConversion: true,
						network: this.networkName,
						nodeId
					};
					const log = (message: string): void => this.log('warn', message);
					const store = Sqlite.openFinalWallet(dbPath, binding, { log });
					store.walletLog = log;
					store.assertFinalDaemonIdentity(nodeId);
					if (opts.mainnetRulesOnRegtest) turnOnMainnetRules(store);
					this.storage = store;
				} else {
					this.storage = new Sqlite(
						dbPath,
						(err) => {
							this.log('warn', 'Skipped corrupted storage row during load', {
								error: err instanceof Error ? err.message : String(err)
							});
						},
						this._storageEncryptionKey
							? { encryptionKey: this._storageEncryptionKey }
							: undefined
					);
					this.storage.open();
				}
				await this.prepareRecovery(opts);
				await this.buildNode(opts);
				// Every row the journal carried is now a live channel; what the
				// SCB names beyond them the journal could not carry (the inline
				// ceiling, or a checkpoint older than the channel).
				const restoredIds = new Set(
					this.storage.loadAllChannels().map((c) => c.channelId.toLowerCase())
				);
				// A channel left out is not recovered through its peer either.
				uncoveredEntries = backedUp.filter(
					(entry) => !restoredIds.has(entry.channelId.toLowerCase())
				);
			} catch (err) {
				this._resuming = false;
				this._restartRequired = true;
				this.log(
					'error',
					'Capsule restore installed but the in-process rebuild failed; ' +
						'holding for a restart',
					{ error: err instanceof Error ? err.message : String(err) }
				);
				throw new BeignetError(
					'CAPSULE_RESTORE_INSTALL_FAILED',
					'The restored database is installed but the node could not be ' +
						'rebuilt on it in-process; restart the daemon, which runs on ' +
						'the restored state (' +
						(err instanceof Error ? err.message : String(err)) +
						')'
				);
			}
			this._resuming = false;
			this._bootTargetEmpty = false;
			// The queue's wait to start was bound to the node just torn down;
			// the rebuilt node gets its own. start() runs once, so a queue
			// already started only looks at its held entries again (issue
			// #978).
			if (this.paymentQueue) {
				this.whenReadyToPay(() => {
					this.paymentQueue?.start();
					// An entry whose outcome the torn-down node could not
					// answer is asked about again on the rebuilt one (issue
					// #976).
					this.paymentQueue?.resettle();
					this.paymentQueue?.poke();
				});
			}
			// The candidates served their purpose; a fresh boot would hold
			// none, and the peers re-send on their next connect anyway.
			this._peerRetrievedCapsules.clear();
			const uncovered = uncoveredEntries.map((e) => e.channelId);
			if (uncovered.length > 0) {
				// A channel the capsule's journal does not carry gets the BOLT 1
				// unknown-channel answer on the rebuilt node's reestablish and
				// the peer force-closes it: the documented SCB degradation,
				// named here so nothing presents the restore as complete over
				// a channel that is still going to close.
				progress(
					'capsule:uncovered',
					`${
						uncovered.length
					} channel(s) the capsule's journal does not carry will close safely through the peer (SCB recovery): ${uncovered.join(
						', '
					)}`
				);
				try {
					await this.node.recoverFromStaticChannelBackup(uncoveredEntries);
				} catch (err) {
					this.log('warn', 'SCB recovery of uncovered channels failed', {
						error: err instanceof Error ? err.message : String(err)
					});
				}
			}
			const info = {
				tier: 2 as const,
				...common,
				restartRequired: false,
				resumed: true,
				uncovered
			};
			progress(
				'restore:complete',
				`restored database installed (previous kept at ${path.basename(
					keptPath
				)}); node rebuilt in-process, ${
					backedUp.length - uncovered.length
				} channel(s) resuming` +
					(uncovered.length > 0
						? `, ${uncovered.length} closing safely through the peer`
						: '')
			);
			this.emit('recovery:restored', {
				exact: true,
				framesApplied: result.framesApplied,
				guardiansRepaired: 0,
				epoch: head.writerEpoch,
				tier: 2,
				restartRequired: false,
				resumed: true
			});
			return info;
		} finally {
			this._restoreInFlight = false;
			releaseExtensionWrites?.();
		}
	}

	// ─── Automatic capsule application (issue #690) ───

	/** Connected peers advertising option_provide_storage right now. */
	private connectedStoragePeers(): string[] {
		try {
			return (this.node as LightningNode | undefined)?.listStoragePeers() ?? [];
		} catch {
			return [];
		}
	}

	/**
	 * A newer capsule just arrived. Arms the settle window on the first
	 * arrival and re-evaluates it on every later one. Only the boot that
	 * opened an empty database is a target, decided once at init; a restore
	 * already running, held or staged (the marker) is never raced.
	 */
	private noteCapsuleForAutoApply(): void {
		if (!this._recoveryAutoApply || this.recoveryMode !== 'peer-storage') {
			return;
		}
		if (!this._bootTargetEmpty) return;
		const a = this._autoApply;
		if (a.phase !== 'idle' && a.phase !== 'settling') return;
		if (this._restoreInFlight || this._restartRequired || this._resuming) {
			return;
		}
		if (nodeFs().existsSync(this.capsuleRestoreMarkerPath())) return;
		if (a.phase === 'idle') {
			const now = Date.now();
			this._autoApply = { phase: 'settling', firstArrivalAt: now };
			// The ceiling: storage peers that never connect are not waited
			// for past it. It sits inside the reestablish hold by validation.
			const ceiling = setTimeout(() => {
				this._autoApply.ceilingTimer = undefined;
				void this.runAutoApply('ceiling');
			}, this._autoApplyMaxWaitMs);
			ceiling.unref?.();
			this._autoApply.ceilingTimer = ceiling;
			this.log('info', 'Recovery auto-apply: first capsule arrived, settling', {
				settleMs: this._autoApplySettleMs,
				maxWaitMs: this._autoApplyMaxWaitMs
			});
		}
		this.evaluateAutoApplySettle();
	}

	/**
	 * The settle rule: apply once every connected storage peer has answered
	 * AND the settle floor has passed since the first arrival, so a replica
	 * answering a moment later still competes for the selection; otherwise
	 * the ceiling timer applies whatever arrived. Peers that connect after
	 * the floor are picked up by the next arrival or the ceiling.
	 */
	private evaluateAutoApplySettle(): void {
		const a = this._autoApply;
		if (a.phase !== 'settling' || a.firstArrivalAt === undefined) return;
		const settleAt = a.firstArrivalAt + this._autoApplySettleMs;
		const now = Date.now();
		if (now < settleAt) {
			a.settleUntil = settleAt;
			if (!a.settleTimer) {
				const t = setTimeout(() => {
					this._autoApply.settleTimer = undefined;
					this.evaluateAutoApplySettle();
				}, settleAt - now);
				t.unref?.();
				a.settleTimer = t;
			}
			return;
		}
		const waiting = this.connectedStoragePeers().filter(
			(p) => !this._peerRetrievedCapsules.has(p)
		);
		if (waiting.length === 0) {
			void this.runAutoApply('settled');
			return;
		}
		a.settleUntil = a.firstArrivalAt + this._autoApplyMaxWaitMs;
		this.log('debug', 'Recovery auto-apply: waiting on storage peers', {
			waiting: waiting.length,
			until: a.settleUntil
		});
	}

	private clearAutoApplyTimers(): void {
		const a = this._autoApply;
		if (a.settleTimer) {
			clearTimeout(a.settleTimer);
			a.settleTimer = undefined;
		}
		if (a.ceilingTimer) {
			clearTimeout(a.ceilingTimer);
			a.ceilingTimer = undefined;
		}
	}

	/**
	 * Apply the best capsule with no operator call and rebuild the node
	 * in-process. Exactly the manual route's restore, so every refusal it
	 * makes (a database that gained state, a capsule naming guardians, a
	 * quorum namespace, nothing validating) is made here too, once, and
	 * reported under autoApply.lastReason and restore.lastEvent; the manual
	 * route stays available after a refusal.
	 */
	private async runAutoApply(trigger: 'settled' | 'ceiling'): Promise<void> {
		const a = this._autoApply;
		if (a.phase !== 'settling') return;
		this.clearAutoApplyTimers();
		a.phase = 'applying';
		a.settleUntil = undefined;
		this.log('info', 'Recovery auto-apply: applying the best capsule', {
			trigger,
			candidates: this._peerRetrievedCapsules.size
		});
		try {
			const info = await this.restoreFromCapsules({ resume: true });
			a.phase = 'applied';
			// Asset channels: nobody reads this answer, so what it says of the
			// asset entries a Tier 1 apply skipped is kept for the status.
			if (info.skippedAssetChannels) {
				a.skippedAssetChannels = info.skippedAssetChannels;
			}
			this.log('info', 'Recovery auto-apply: complete', {
				tier: info.tier,
				channelCount: info.channelCount,
				resumed: info.resumed === true
			});
		} catch (err) {
			a.phase = 'refused';
			const code = err instanceof BeignetError ? err.code : 'ERROR';
			const message = err instanceof Error ? err.message : String(err);
			a.lastReason = `${code}: ${message}`;
			// Asset channels: the refusal is the route's, and so is its list.
			// Nobody called, so it is kept for GET /recovery/status and sent
			// with the event, where a client reads which channels the same
			// restore would leave out if it were asked to.
			const refusal = assetRestoreRefusalOf(err);
			if (refusal) a.refusal = refusal;
			this._lastRestoreEvent = {
				type: 'capsule:auto-refused',
				detail: a.lastReason
			};
			this.log(
				'warn',
				'Recovery auto-apply refused; the manual route stays available',
				{
					code,
					message
				}
			);
			this.emit('recovery:restore-progress', {
				type: 'capsule:auto-refused',
				detail: a.lastReason,
				...(refusal ? { refusal } : {})
			});
		}
	}

	/** The autoApply block of GET /recovery/status. */
	private describeAutoApply(): {
		enabled: boolean;
		phase: 'idle' | 'settling' | 'applying' | 'applied' | 'refused';
		settleUntil: number | null;
		lastReason: string | null;
		refusal?: AssetRestoreRefusal;
		skippedAssetChannels?: IRestoreAssetChannel[];
	} {
		const a = this._autoApply;
		return {
			enabled: this._recoveryAutoApply,
			phase: a.phase,
			settleUntil: a.settleUntil ?? null,
			lastReason: a.lastReason ?? null,
			// Asset channels: while the capsule still waits on the empty
			// database it was refused for. A restore that was installed since
			// (the confirmed call) ends it.
			...(a.phase === 'refused' &&
			a.refusal &&
			this._bootTargetEmpty &&
			!this._restartRequired
				? { refusal: a.refusal }
				: {}),
			...(a.phase === 'applied' && a.skippedAssetChannels
				? { skippedAssetChannels: a.skippedAssetChannels }
				: {})
		};
	}

	/**
	 * Whether this boot's EMPTINESS still fences new channels (issue #906,
	 * F1(a)). An empty database is the state a capsule is meant to fill, and
	 * the capsule carries the key-index table that says where allocation has
	 * to continue from, so handing out an index before that arrives can burn
	 * one a previous device already used.
	 *
	 * The rule is deliberately narrow: emptiness fences ONLY while the
	 * automatic capsule lane is armed and its outcome is still open. An
	 * emptiness that nothing is waiting on is just a new wallet, and a new
	 * wallet has to be able to open its first channel, so a daemon without
	 * the lane is never fenced on emptiness alone. The window is bounded
	 * three ways, none of which needs a capsule to exist:
	 *  - the lane reaches a terminal phase (applied or refused);
	 *  - the restore clears _bootTargetEmpty (the database is no longer the
	 *    thing a capsule would fill);
	 *  - the lane's own ceiling, recoveryAutoApplyMaxWaitMs, elapses since
	 *    the boot latched the emptiness. The lane's ceiling timer only
	 *    starts at the FIRST capsule arrival, so a wallet no peer ever
	 *    answers for would otherwise sit fenced forever.
	 * #909 D9's operator marker ("this wallet really is new") is not
	 * implemented yet; when it lands it belongs here as a fourth lift.
	 */
	private emptyBootRestoreUndecided(): boolean {
		if (!this._bootTargetEmpty) return false;
		if (!this._recoveryAutoApply || this.recoveryMode !== 'peer-storage') {
			return false;
		}
		const phase = this._autoApply.phase;
		if (phase === 'applied' || phase === 'refused') return false;
		return Date.now() - this._bootTargetEmptyAt < this._autoApplyMaxWaitMs;
	}

	/**
	 * The fence on brand-new channels (issue #906), consulted by the channel
	 * manager ahead of every fresh key derivation, inbound accepts included.
	 * Each condition names itself; the reason is local (the peer is told
	 * only that new channels are refused for now):
	 *  - the capsule auto-apply lane is unresolved (settling, applying, or
	 *    the in-process rebuild is running): the capsule may still install
	 *    the key-index table this node has to continue from, so no index is
	 *    handed out until that is decided;
	 *  - this boot opened an EMPTY database and an armed auto-apply lane has
	 *    not decided yet (see emptyBootRestoreUndecided, which bounds it);
	 *  - the chain tip is unknown AND this is a birth boot, the one whose
	 *    next index is floored at the tip times CHANNEL_INDEX_FLOOR_STRIDE:
	 *    until a height is known that floor cannot be set, so the next
	 *    channel would take index 1. A boot that already knows where
	 *    allocation stands (a key-index table, a persisted floor) is NOT
	 *    fenced for a missing tip, or a daemon with no chain backend could
	 *    never open or accept a channel at all. The channel manager refuses
	 *    that same window on its own, for embedders that supply no
	 *    predicate; this clause states it on the daemon's side too.
	 * An idle lane on a populated database does NOT refuse. The floor
	 * provides bounded spacing: for unclamped heights H > H0, sequential
	 * allocation from H0 * 128 leaves every consumed index below H * 128
	 * while at most 128 * (H - H0) indices have been consumed. Rejected
	 * opens hand their index back, so only accepted ones count against that
	 * budget. Same-block restores and allocations beyond the budget can
	 * still reuse keys. This fence does not stop another running device or
	 * establish that recovery found all previous state.
	 */
	private newChannelRefusal(): string | null {
		// Mid-construction (the node config carries this predicate, so it can
		// be consulted before the field is assigned): nothing is known yet.
		const node = this.node as LightningNode | undefined;
		if (!node) {
			return 'New channels are refused until this node has finished booting';
		}
		const phase = this._autoApply.phase;
		if (phase === 'settling' || phase === 'applying' || this._resuming) {
			const stage = this._resuming ? 'rebuilding' : phase;
			return (
				'New channels are refused while a Recovery Capsule restore is ' +
				`unresolved (auto-apply ${stage}): the restored key-index table ` +
				'decides the next channel key index'
			);
		}
		if (this.emptyBootRestoreUndecided()) {
			return (
				'New channels are refused while this empty boot waits for a ' +
				'Recovery Capsule (auto-apply is armed and has not decided): the ' +
				'capsule carries the key-index table the next channel key index ' +
				'continues from'
			);
		}
		if (
			node.getCurrentBlockHeight() === 0 &&
			node.getChannelManager().channelIndexTipFloorArmed
		) {
			return (
				'New channels are refused until the chain tip is known so ' +
				'recovery can initialize channel keys'
			);
		}
		return null;
	}

	/** True while a capsule restore rebuilds the node in-process. */
	get resuming(): boolean {
		return this._resuming;
	}

	/**
	 * Stop everything that touches the node or its database ahead of the
	 * restore swap. Deliberately NOT destroy(): the daemon, its emitter (SSE
	 * subscribers watching the restore) and the instance lock stay up so the
	 * operator can read the status route and stop the daemon cleanly.
	 */
	private teardownNodeForRestart(): void {
		// Before the database closes: nothing an extension writes from here on
		// would reach the installed database, so its view is fenced first.
		this._extensionHost?.fenceForRebuild();
		if (this.backupTimer) {
			clearInterval(this.backupTimer);
			this.backupTimer = undefined;
		}
		if (this._sweepRefreshTimer) {
			clearInterval(this._sweepRefreshTimer);
			this._sweepRefreshTimer = undefined;
		}
		if (this._fallbackRecoveryTimer) {
			clearInterval(this._fallbackRecoveryTimer);
			this._fallbackRecoveryTimer = undefined;
		}
		if (this._autoRebalanceTimer) {
			clearInterval(this._autoRebalanceTimer);
			this._autoRebalanceTimer = undefined;
		}
		// The queue itself stays, and is not stopped: stop() is for good, and
		// after the resume it serves the rebuilt node over the installed
		// database through its live storage view (issue #978).
		this.paymentQueue?.removeAllListeners();
		// The node's listeners close with it; a bind still in flight on it
		// records nothing.
		this.resetListenerState();
		this.node.destroy();
		// The node's destroy() closes only its view of the database (issue
		// #958); the swap needs the file itself closed, as it was when the
		// node closed the database directly.
		try {
			this.storage.close();
		} catch {
			// best-effort, as the node's own close was
		}
		void (this.wallet as Wallet | undefined)?.stop().catch(() => {
			/* best effort */
		});
	}

	private capsuleRestoreMarkerPath(): string {
		return capsuleRestoreMarkerPath(
			path.join(this.requireDataDir(), `${this.networkName}.db`)
		);
	}

	/**
	 * Daemon-local state that lives in the database beside the channel
	 * state, and must follow the operator into the restored one: persisted
	 * API-key rotations and revocations (a dropped override resurrects a
	 * revoked secret), registered webhooks and their HMAC secrets, the
	 * payment queue's rows (the queue outlives an in-process resume and
	 * updates them later, issue #978), and the peer addresses just used to
	 * retrieve the capsules (so
	 * the restored node dials its channel peers on its own), and the daily
	 * spend ledger (a resume must not hand the day's allowance back, issue
	 * #977), and the Porch links made and revoked (a dropped record serves
	 * a revoked link again). The auth override and the Porch links are
	 * mandatory; the rest is best effort and logged.
	 */
	private carryDaemonState(from: SqliteStorage, to: SqliteStorage): void {
		this.onchainSweeps().carryTo(to);
		// Mandatory, like the auth override: an extension's rows can be the
		// only record of funds it holds (docs/EXTENSIONS.md), and the restore
		// rebuilds channel state alone.
		carryExtensionRows(from, to);
		const overrides = from.loadWalletData(AUTH_KEY_OVERRIDES_STORAGE_KEY);
		if (overrides !== null) {
			to.saveWalletData(AUTH_KEY_OVERRIDES_STORAGE_KEY, overrides);
		}
		const porchLinks = from.loadWalletData(PORCH_LINKS_STORAGE_KEY);
		if (porchLinks !== null) {
			to.saveWalletData(PORCH_LINKS_STORAGE_KEY, porchLinks);
		}
		try {
			for (const hook of from.loadAllWebhooks()) {
				to.saveWebhook(
					hook.id,
					hook.url,
					hook.events,
					hook.secretHash,
					hook.createdAt
				);
			}
			const secrets = from.loadWalletData(WEBHOOK_SECRETS_STORAGE_KEY);
			if (secrets !== null) {
				to.saveWalletData(WEBHOOK_SECRETS_STORAGE_KEY, secrets);
			}
		} catch (err) {
			this.log('warn', 'Could not carry webhooks into the restore', {
				error: err instanceof Error ? err.message : String(err)
			});
		}
		try {
			for (const row of from.loadAllQueueEntries()) {
				// saveQueueEntry writes the columns an enqueue sets; the
				// outcome columns follow as the queue records them.
				to.saveQueueEntry(row);
				if (row.error !== undefined || row.completedAt !== undefined) {
					to.updateQueueEntryStatus(
						row.id,
						row.status,
						row.error,
						row.completedAt
					);
				}
			}
		} catch (err) {
			this.log('warn', 'Could not carry the payment queue into the restore', {
				error: err instanceof Error ? err.message : String(err)
			});
		}
		try {
			for (const peer of from.loadAllPeerAddresses()) {
				to.savePeerAddress(peer.pubkey, peer.host, peer.port, peer.transport);
			}
		} catch (err) {
			this.log('warn', 'Could not carry peer addresses into the restore', {
				error: err instanceof Error ? err.message : String(err)
			});
		}
		try {
			const spend = from.loadMetadata(DAILY_SPEND_STATE_KEY);
			if (spend !== null) to.saveMetadata(DAILY_SPEND_STATE_KEY, spend);
		} catch (err) {
			this.log(
				'warn',
				'Could not carry the daily spend ledger into the restore',
				{ error: err instanceof Error ? err.message : String(err) }
			);
		}
	}

	/**
	 * Complete a marker-backed database swap, at restore time and on the
	 * boot after a crash. Idempotent over every state the two renames can
	 * be interrupted in: both files present (nothing moved yet), only the
	 * staged file present (the canonical database was moved aside), or
	 * only the canonical one (the swap finished, the marker did not clear).
	 * The previous database is only ever renamed, never deleted, and only
	 * after it is verified to hold no channel state.
	 */
	private finishStagedCapsuleRestore(dbPath: string): void {
		const fs = nodeFs();
		const markerPath = this.capsuleRestoreMarkerPath();
		if (!fs.existsSync(markerPath)) return;
		let marker: ICapsuleRestoreMarker;
		try {
			marker = JSON.parse(
				fs.readFileSync(markerPath, 'utf8')
			) as ICapsuleRestoreMarker;
			if (
				marker.version !== 1 ||
				typeof marker.staged !== 'string' ||
				typeof marker.keep !== 'string'
			) {
				throw new Error('unrecognized marker shape');
			}
		} catch (err) {
			throw new BeignetError(
				'CAPSULE_RESTORE_INSTALL_FAILED',
				`Unreadable capsule restore marker at ${markerPath} (${
					err instanceof Error ? err.message : String(err)
				}); inspect the data directory before starting`
			);
		}
		const stagedPath = path.join(this.requireDataDir(), marker.staged);
		const keptPath = path.join(this.requireDataDir(), marker.keep);
		const isGen6 = marker.finalGeneration === 6;
		const gen6Binding = (): IFinalWalletBinding => {
			if (!this._storageEncryptionKey)
				throw new Error('Generation 6 capsule restore requires encryption key');
			return {
				encryptionKey: this._storageEncryptionKey,
				assetConversion: true,
				network: this.networkName,
				nodeId: getPublicKey(this.nodeSecret()).toString('hex')
			};
		};
		if (isGen6) {
			assertLegacyWalletFile(stagedPath);
		} else {
			for (const file of [dbPath, stagedPath, keptPath])
				assertLegacyWalletFile(file);
		}
		const sidecars = ['-wal', '-shm'];
		const moveAside = (): void => {
			// The restore verified emptiness before writing the marker; verify
			// again here so a database that somehow gained channel state in
			// between is never moved out from under its channels.
			const Sqlite = sqliteStorageClass();
			if (isGen6 && hasFinalWalletFormat(dbPath)) {
				const binding = gen6Binding();
				if (Sqlite.walletGeneration(dbPath, binding.encryptionKey) !== 6)
					throw new Error('Final wallet requires its bound opener');
				const current = Sqlite.openFinalWallet(dbPath, binding, {});
				try {
					assertEmptyTarget(current);
				} finally {
					current.close();
				}
				nodeWalletFiles.rename(dbPath, keptPath);
				nodeWalletFiles.rename(
					dbPath + SIGNER_SUFFIX,
					keptPath + SIGNER_SUFFIX
				);
				return;
			}
			const current = new Sqlite(
				dbPath,
				() => {
					/* residue check only */
				},
				this._storageEncryptionKey
					? { encryptionKey: this._storageEncryptionKey }
					: undefined
			);
			try {
				current.open();
				assertEmptyTarget(current);
			} finally {
				current.close();
			}
			fs.renameSync(dbPath, keptPath);
			for (const suffix of sidecars) {
				try {
					fs.renameSync(`${dbPath}${suffix}`, `${keptPath}${suffix}`);
				} catch {
					// A clean close leaves none behind.
				}
			}
		};
		const stagedExists = fs.existsSync(stagedPath);
		const dbExists = fs.existsSync(dbPath);
		if (stagedExists) {
			if (dbExists) moveAside();
			for (const suffix of sidecars) {
				try {
					fs.unlinkSync(`${stagedPath}${suffix}`);
				} catch {
					// None expected: the staged database was closed cleanly.
				}
			}
			fs.renameSync(stagedPath, dbPath);

			this.log('info', 'Capsule restore installed', {
				head: marker.head,
				previous: marker.keep
			});
		} else if (!dbExists) {
			// Neither file: nothing this marker refers to exists any more.
			fs.unlinkSync(markerPath);
			throw new BeignetError(
				'CAPSULE_RESTORE_INSTALL_FAILED',
				`Capsule restore marker found but neither ${marker.staged} nor ` +
					`the database exists; the previous database may be at ` +
					`${marker.keep}. Inspect the data directory before starting`
			);
		}
		if (isGen6 && !hasFinalWalletFormat(dbPath)) {
			// The new database can be in place even if the process died before enrollment.
			const Sqlite = sqliteStorageClass();
			Sqlite.upgradeToFinalWallet(dbPath, gen6Binding());
		}
		fs.unlinkSync(markerPath);
	}

	/** Node identity secret; the capsule key and its embedded SCB derive from it. */
	/**
	 * One bolt8 transport per daemon (issue #699 D3): sessions persist across
	 * requests, which is what keeps the quorum barrier's per-commitment round
	 * trips to an established circuit. Onion hosts dial through the daemon's
	 * Tor proxy; LAN and clearnet hosts dial directly. HTTP guardians keep the
	 * client's default transport (returning undefined here).
	 */
	private _bolt8Transport: IBolt8GuardianTransport | null = null;

	private guardianTransportFor(
		guardian: IParsedGuardian,
		opts: BeignetNodeOptions
	): IBolt8GuardianTransport | undefined {
		if (!guardian.url.toLowerCase().startsWith('bolt8:')) return undefined;
		if (!this._bolt8Transport) {
			const proxy = this.torProxyOf(opts);
			const viaTor = proxy ? socks5SocketFactory(proxy) : undefined;
			this._bolt8Transport = bolt8GuardianTransport({
				createSocket: async (host, port) => {
					// Only onion hosts ride the proxy: a LAN guardian must not
					// depend on Tor being up, and a clearnet one need not.
					if (isOnionV3Hostname(host)) {
						if (!viaTor) {
							throw new Error(
								`guardian ${host} is an onion service but no torProxy is configured`
							);
						}
						return viaTor(host, port);
					}
					return nodeNet().connect(port, host);
				}
			});
		}
		return this._bolt8Transport;
	}

	/** The daemon's Tor SOCKS5 proxy, parsed once from "host:port". */
	private torProxyOf(
		opts: BeignetNodeOptions
	): { host: string; port: number } | undefined {
		if (!opts.torProxy) return undefined;
		const [proxyHost, proxyPort] = opts.torProxy.split(':');
		const port = parseInt(proxyPort, 10);
		if (!proxyHost || !Number.isFinite(port)) {
			throw new BeignetError(
				'INVALID_PARAMS',
				`Invalid torProxy "${opts.torProxy}": expected "host:port"`
			);
		}
		return { host: proxyHost, port };
	}

	// ─────────────── Guardian-set rotation (wire 5.9, issue #701) ───────────────

	/**
	 * Rotate this wallet's guardian set (wire 5.9): register the namespace
	 * with the incoming set under the current lease, backfill it, switch,
	 * retire the outgoing set. Runs on a confirmed writer only. The
	 * configured env still names the outgoing set afterwards; the journal
	 * carries the new one and the status route reports configuredSetStale.
	 */
	async rotateGuardians(
		entries: Array<string | IGuardianConfigEntry>
	): Promise<{
		generation: string;
		guardians: Array<{ guardianId: string; url: string }>;
		retired: number;
	}> {
		const run = this._recoveryRun;
		if (
			!run ||
			!this.node ||
			this.recoveryMode === 'off' ||
			this.recoveryMode === 'peer-storage'
		) {
			throw new BeignetError(
				'ROTATION_UNAVAILABLE',
				'Rotating guardians needs a running wallet in a guardian recovery mode (async-remote or quorum).'
			);
		}
		if (this._rotationInFlight) {
			throw new BeignetError(
				'ROTATION_IN_PROGRESS',
				'A guardian-set rotation is already running.'
			);
		}
		const gate = this.node.getRecoveryGateState();
		if (gate !== 'confirmed') {
			throw new BeignetError(
				'ROTATION_UNAVAILABLE',
				`Rotating guardians needs a confirmed writer; the startup gate is ${gate}.`
			);
		}
		if (this.node.getRecoveryStatus().fenced) {
			throw new BeignetError(
				'ROTATION_UNAVAILABLE',
				'This device is fenced; it no longer owns the namespace.'
			);
		}
		let incoming: IParsedGuardian[];
		try {
			incoming = entries.map(parseGuardianEntry);
		} catch (error) {
			throw new BeignetError(
				'INVALID_PARAMS',
				error instanceof Error ? error.message : String(error)
			);
		}
		if (incoming.length !== CRASH_V1_PROFILE.total) {
			throw new BeignetError(
				'INVALID_PARAMS',
				`A guardian set is exactly ${CRASH_V1_PROFILE.total} entries (crash-v1 is 2-of-3); got ${incoming.length}`
			);
		}
		const opts = this._bootOpts;
		if (!opts) throw new BeignetError('INTERNAL_ERROR', 'node is not started');
		const transportFor = (
			guardian: IParsedGuardian
		): IBolt8GuardianTransport | undefined =>
			this.guardianTransportFor(guardian, opts);
		const held = loadWriterLease(this.storage);
		if (held.state !== 'present') {
			throw new BeignetError(
				'ROTATION_UNAVAILABLE',
				'This device holds no writer lease to carry over.'
			);
		}
		let rotation: GuardianRotation;
		try {
			rotation = new GuardianRotation({
				storage: this.storage,
				recoveryRoot: deriveRecoveryRoot(this.nodeSecret()),
				lease: held.lease,
				outgoing: {
					guardians: this.recoveryGuardianSet,
					...bindGuardianSet(this.recoveryGuardianSet, { transportFor })
				},
				incoming: {
					guardians: incoming,
					...bindGuardianSet(incoming, { transportFor })
				},
				required: CRASH_V1_PROFILE.required,
				journalKeys: {
					masterKey: deriveRecoveryMasterKey(this.nodeSecret()),
					nodeId: getPublicKey(this.nodeSecret())
				},
				onEvent: (event) => this.noteRotationEvent(event),
				onReplicationEvent: (event) => {
					this.log('debug', `Rotation replication: ${event.type}`, {
						detail: event.detail
					});
					this.relayRecordTooLarge(event);
				}
			});
		} catch (error) {
			throw this.rotationError(error);
		}
		this._rotationInFlight = true;
		try {
			const result = await rotation.rotate();
			run.barrier.swapReplicator(result.replicator);
			run.gate.swapReplicator(result.replicator);
			run.replicator = result.replicator;
			this.node.setRecoveryGuardians(result.descriptors);
			this.recoveryGuardianSet = incoming;
			this._configuredSetStale = true;
			const guardians = incoming.map((g) => ({
				guardianId: g.guardianId.toString('hex'),
				url: g.url
			}));
			this.emit('recovery:rotated', {
				generation: result.generation.toString(),
				guardians
			});
			this.log('info', 'Guardian set rotated', {
				generation: result.generation.toString(),
				guardians
			});
			const retired = await rotation.retireOutgoing();
			if (retired === 0) this.startRetireRetries();
			return { generation: result.generation.toString(), guardians, retired };
		} catch (error) {
			throw this.rotationError(error);
		} finally {
			this._rotationInFlight = false;
		}
	}

	private rotationError(error: unknown): Error {
		if (error instanceof BeignetError) return error;
		if (error instanceof RotationRefusedError) {
			const code: Record<
				RotationRefusedError['reason'],
				BeignetErrorCodeValue
			> = {
				'in-progress': 'ROTATION_IN_PROGRESS',
				'no-quorum': 'ROTATION_NO_QUORUM',
				'not-catching-up': 'ROTATION_NOT_CATCHING_UP',
				'same-set': 'INVALID_PARAMS',
				malformed: 'INVALID_PARAMS',
				// A lost journal: a retry never heals it, a restore does.
				'journal-behind': 'ROTATION_UNAVAILABLE'
			};
			return new BeignetError(code[error.reason], error.message);
		}
		return error instanceof Error ? error : new Error(String(error));
	}

	private noteRotationEvent(event: IRotationEvent): void {
		this._lastRotationEvent = { type: event.type, detail: event.detail };
		this.log('info', `Guardian rotation: ${event.type}`, {
			detail: event.detail,
			...(event.generation ? { generation: event.generation } : {})
		});
		this.emit('recovery:rotation-progress', {
			type: event.type,
			detail: event.detail,
			...(event.generation ? { generation: event.generation } : {})
		});
	}

	/**
	 * After the gate confirms: a rotation interrupted before its switch
	 * resumes (its intent is persisted), and a retirement still owed to an
	 * outgoing set is retried.
	 */
	private resumeRotationWork(): void {
		const intent = readRotationIntent(this.storage);
		if (intent && !this._rotationInFlight) {
			this.log('info', 'Resuming an interrupted guardian-set rotation', {
				generation: intent.generation
			});
			this.rotateGuardians(intent.entries).catch((error) => {
				this.log(
					'warn',
					'Resumed rotation did not complete; it stays pending',
					{
						error: error instanceof Error ? error.message : String(error)
					}
				);
			});
		}
		if (readRetirePending(this.storage)) this.startRetireRetries();
	}

	private startRetireRetries(): void {
		if (this._retireTimer) return;
		const attempt = async (): Promise<void> => {
			const pending = readRetirePending(this.storage);
			if (!pending || this.destroyed) {
				if (this._retireTimer) clearInterval(this._retireTimer);
				this._retireTimer = undefined;
				return;
			}
			const opts = this._bootOpts;
			if (!opts) return;
			try {
				const outgoing = pending.entries.map(parseGuardianEntry);
				const { bound } = bindGuardianSet(outgoing, {
					transportFor: (guardian): IBolt8GuardianTransport | undefined =>
						this.guardianTransportFor(guardian, opts)
				});
				await retireOutgoingSet(this.storage, bound, (event) =>
					this.noteRotationEvent(event)
				);
			} catch (error) {
				this.log(
					'warn',
					'Retiring the outgoing guardian set failed; will retry',
					{
						error: error instanceof Error ? error.message : String(error)
					}
				);
			}
		};
		this._retireTimer = setInterval(() => {
			void attempt();
		}, 60_000);
		if (this._retireTimer.unref) this._retireTimer.unref();
		void attempt();
	}

	/**
	 * The guardian this node serves to others (issue #699), for the status
	 * route: `serving` false when hosting is off. A guardian is dialled at
	 * this node's Lightning address, so hosting without a bound TCP listener
	 * serves nobody: `serving` is false then too, the host fields still say
	 * what is held, and `listenError` says why (issue #861).
	 */
	getGuardianHostSurfaceStatus(): {
		serving: boolean;
		listenError?: ListenerProblem;
	} & Partial<IGuardianHostStatus> {
		const status = this.node?.getGuardianHostStatus() ?? null;
		if (!status) return { serving: false };
		const serving = this._listenPort !== undefined && this.node.isListening();
		return {
			serving,
			...status,
			...(this._listenError ? { listenError: { ...this._listenError } } : {})
		};
	}

	/**
	 * Resolve a beignet node's ordinary Lightning URI (`<node id>@host:port`)
	 * to a guardian entry (issue #699 D7): open a bolt8 session, ask INFO,
	 * and hand back `<guardianId>@bolt8://<node id>@host:port` plus what the
	 * host advertises. Nothing is adopted or persisted; pinning a set stays
	 * the operator's explicit action.
	 */
	async resolveGuardianUri(uri: string): Promise<{
		guardianId: string;
		url: string;
		entry: string;
		guardianSetIds: string[];
		maxCiphertextBytes: number;
	}> {
		let parsed: ReturnType<typeof parsePeerUri>;
		try {
			parsed = parsePeerUri(uri);
		} catch (error) {
			throw new BeignetError(
				'INVALID_PARAMS',
				`guardian URI "${uri}" is not a <node id>@host:port peer URI: ${
					error instanceof Error ? error.message : String(error)
				}`
			);
		}
		if (parsed.transport) {
			throw new BeignetError(
				'INVALID_PARAMS',
				'guardian sessions ride plain TCP; a ws:// peer URI cannot host one'
			);
		}
		const url = parseBolt8GuardianUrl(
			`bolt8://${parsed.pubkey}@${parsed.host}:${parsed.port}`
		).url;
		const opts = this._bootOpts;
		if (!opts) throw new BeignetError('INTERNAL_ERROR', 'node is not started');
		const transport = this.guardianTransportFor(
			{ guardianId: Buffer.alloc(32), url },
			opts
		);
		const client = new GuardianClient({
			url,
			guardianSetId: Buffer.alloc(32),
			transport,
			timeoutMs: 15_000
		});
		let info: Awaited<ReturnType<GuardianClient['info']>>;
		try {
			info = await client.info();
		} catch (error) {
			throw new BeignetError(
				'GUARDIAN_UNREACHABLE',
				`no guardian answered at ${url}: ${
					error instanceof Error ? error.message : String(error)
				}`
			);
		} finally {
			// A probe is not a relationship: drop its session so an unused
			// candidate does not hold a connection open.
			this._bolt8Transport?.sessions().get(url)?.close();
			this._bolt8Transport?.sessions().delete(url);
		}
		const guardianId = info.guardianId.toString('hex');
		return {
			guardianId,
			url,
			entry: `${guardianId}@${url}`,
			guardianSetIds: info.guardianSetIds.map((id) => id.toString('hex')),
			maxCiphertextBytes: info.maxCiphertextBytes
		};
	}

	private nodeSecret(): Buffer {
		if (!this._nodeSecret) {
			// Keeps the refusal deriveLightningKeysFromMnemonic made here: a
			// guardian boot asks for this secret before the wallet or the node
			// has checked the mnemonic.
			if (!bip39.validateMnemonic(this.mnemonic)) {
				throw new Error('Invalid BIP39 mnemonic');
			}
			this._nodeSecret = deriveLightningKeysFromSeed(
				this.walletSeed(),
				this.toCoinType(this.networkName)
			).nodePrivateKey;
		}
		return this._nodeSecret;
	}

	/**
	 * The mnemonic's BIP39 seed (no passphrase), derived once: its PBKDF2
	 * pass is the slow step behind every key this node derives, and a phone
	 * runs it on the JS thread. No new secret and no longer lifetime: this
	 * instance holds the mnemonic for its whole life and already memoizes
	 * nodeSecret(), and the wallet keeps the same seed. Callers get a copy,
	 * so none can alter the cache. Not zeroed on destroy(), which does not
	 * wait for a backup in flight: that backup still derives its MAC key
	 * from the seed.
	 */
	private walletSeed(): Buffer {
		if (!this._walletSeed) {
			this._walletSeed = bip39.mnemonicToSeedSync(this.mnemonic);
		}
		return Buffer.from(this._walletSeed);
	}

	/**
	 * Take this namespace over from the guardian replicas and start the node
	 * on the restored state (POST /recovery/restore). Only meaningful in the
	 * restore-pending boot state. The epoch takeover permanently fences any
	 * still-running old writer, which is why the daemon route demands an
	 * explicit confirm. Crash-safe and re-runnable: the driver persists its
	 * pending acquisition before any request and installs everything in one
	 * transaction, so a crash lands the next boot back in restore-pending and
	 * a second call resumes idempotently.
	 */
	async restoreFromGuardians(): Promise<{
		exact: boolean;
		framesApplied: number;
		guardiansRepaired: number;
		epoch: string;
	}> {
		// In-flight first: mid-restore the pending markers are already being
		// consumed (the decision clears before the deferred node build), and
		// the truthful answer for a second caller is "one is running".
		if (this._restoreInFlight) {
			throw new BeignetError(
				'RESTORE_IN_PROGRESS',
				'A guardian restore is already running; watch ' +
					'recovery:restore-progress over SSE or poll the status route.'
			);
		}
		if (!this._restorePending || !this._restoreDecision) {
			throw new BeignetError(
				'RESTORE_NOT_PENDING',
				'Guardian restore only applies while the daemon is in the ' +
					'restore-required state (a fresh database whose namespace the ' +
					'guardian set holds). This node is ' +
					(this.recoveryMode === 'off' || this.recoveryMode === 'peer-storage'
						? 'not running a guardian recovery mode.'
						: 'already running on its own state.')
			);
		}
		this._restoreInFlight = true;
		try {
			const opts = this._deferredOpts!;
			const onEvent = (event: IRestoreEvent): void => {
				this._lastRestoreEvent = { type: event.type, detail: event.detail };
				this.log('info', `Recovery restore: ${event.type}`, {
					detail: event.detail
				});
				this.emit('recovery:restore-progress', {
					type: event.type,
					detail: event.detail
				});
			};
			let result: IRestoreResult | undefined;
			// The set the boot decision found may retire the namespace between
			// that decision and this restore (wire 5.9 step 5): the driver
			// then refuses with the verified rotation, having written nothing
			// to the outgoing set, and the restore follows it exactly as the
			// boot would have, then decides and restores against the incoming
			// set. Bounded like the boot loop.
			for (let hop = 0; result === undefined; hop++) {
				const driver = this._restoreDecision.buildRestoreDriver(onEvent);
				try {
					result = await driver.restore();
				} catch (err) {
					if (err instanceof RestoreRotatedError && hop < MAX_ROTATION_HOPS) {
						const from = this.currentGuardianSet(opts);
						this.followRotation(from, err.generation, err.entries);
						this._restoreDecision = undefined;
						await this.prepareRecovery(opts);
						if (!this._restoreDecision) {
							throw new BeignetError(
								'RESTORE_ROTATED',
								`this namespace was rotated to generation ${err.generation}; ` +
									'the incoming set was followed but did not answer restore-required; ' +
									'restart the daemon to decide against it'
							);
						}
						continue;
					}
					if (err instanceof RestoreRefusedError) {
						throw new BeignetError(
							RESTORE_ERROR_CODES[err.reason],
							err.message
						);
					}
					throw this.assetRestoreRefusal(err) ?? err;
				}
			}
			// The lease is durably installed, so re-running the boot decision
			// short-circuits on it (already-held, no network) and yields the
			// runnable assembly for the deferred node construction.
			this._restoreDecision = undefined;
			await this.prepareRecovery(opts);
			if (!this._recoveryRun) {
				throw new BeignetError(
					'INTERNAL_ERROR',
					'Restore installed a lease but the reassembly did not yield a ' +
						'runnable recovery state'
				);
			}
			await this.buildNode(opts);
			this._restorePending = false;
			const info = {
				exact: result.wireSafetyProof !== undefined,
				framesApplied: result.framesApplied,
				guardiansRepaired: result.guardiansRepaired,
				epoch: result.lease.epoch.toString()
			};
			this.emit('recovery:restored', info);
			this.log('info', 'Recovery restore complete', info);
			return info;
		} finally {
			this._restoreInFlight = false;
		}
	}

	/**
	 * Run fallback-fund recovery once Electrum is connected. At startup the
	 * Electrum socket is often still opening, so an immediate listUnspent probe
	 * fails noisily. This waits (bounded) for connectivity, then attempts
	 * recovery exactly once. Best-effort: gives up quietly after ~60s.
	 */
	private runFallbackRecoveryWhenConnected(): void {
		const attempt = (): void => {
			this.recoverFallbackFunds().catch((err) => {
				this.log('warn', 'Fallback fund recovery failed', {
					error: err instanceof Error ? err.message : String(err)
				});
			});
		};
		if (this.wallet?.electrum?.connectedToElectrum) {
			attempt();
			return;
		}
		let waitedMs = 0;
		this._fallbackRecoveryTimer = setInterval(() => {
			waitedMs += 2000;
			const done =
				this.wallet?.electrum?.connectedToElectrum || waitedMs >= 60_000;
			if (!done) return;
			if (this._fallbackRecoveryTimer) {
				clearInterval(this._fallbackRecoveryTimer);
				this._fallbackRecoveryTimer = undefined;
			}
			if (this.wallet?.electrum?.connectedToElectrum) attempt();
		}, 2000);
		if (this._fallbackRecoveryTimer.unref) this._fallbackRecoveryTimer.unref();
	}

	/**
	 * Sweep UTXOs sitting at the funding-key fallback address —
	 * P2WPKH(fundingPubkey), which the wallet does not scan — into a
	 * wallet-owned address. Returns the broadcast txid and recovered amount,
	 * or null when there is nothing to recover (or no wallet address yet).
	 */
	async recoverFallbackFunds(opts?: {
		feeRatePerVbyte?: number;
	}): Promise<{ txid: TxidHex; amountSat: number; inputCount: number } | null> {
		const result = await this.node.recoverFallbackFunds(opts);
		if (result) {
			this.log('info', 'Recovered fallback funds to wallet', {
				txid: result.txid,
				amountSat: result.amountSat,
				inputCount: result.inputCount
			});
		}
		return result;
	}

	// ─────────────── Escape hatches ───────────────

	/**
	 * Direct access to the underlying LightningNode for features BeignetNode
	 * does not proxy (held forwards, routing-hint injection, custom
	 * messages). Issue #548, LFBW port #532 workstream 1F. Throws
	 * NODE_RESTORE_PENDING during guardian restore-pending startup, where the
	 * node deliberately does not exist yet: returning undefined behind a
	 * non-optional type would move the crash to the caller (issue #548
	 * review).
	 */
	get lightningNode(): LightningNode {
		if (!this.node) {
			throw new BeignetError(
				'NODE_RESTORE_PENDING',
				'The Lightning node does not exist yet: this daemon is holding ' +
					'for a Recovery Protocol restore. Complete POST /recovery/restore ' +
					'first.'
			);
		}
		return this.node;
	}

	/** Direct access to the underlying on-chain Wallet. Same restore-pending
	 *  contract as lightningNode. */
	get onchainWallet(): Wallet {
		if (!this.wallet) {
			throw new BeignetError(
				'NODE_RESTORE_PENDING',
				'The wallet does not exist yet: this daemon is holding for a ' +
					'Recovery Protocol restore. Complete POST /recovery/restore first.'
			);
		}
		return this.wallet;
	}

	// ─────────────── Info ───────────────

	getInfo(): NodeInfo {
		const info = this.node.getNodeInfo();
		const lightningBalance = this.getLightningBalanceSats();
		const channels = this.node.listChannels();
		const result: NodeInfo = {
			irohAvailable: true,
			porchAvailable: true,
			nodeId: info.nodeId,
			alias: info.alias,
			network: this.networkName,
			blockHeight: this.node.getCurrentBlockHeight(),
			onchainBalanceSats: this.wallet.getBalance(),
			lightningBalanceSats: lightningBalance,
			pendingCloseBalanceSats: this.getPendingCloseBalanceSats(channels),
			erroredBalanceSats: this.getErroredBalanceSats(channels),
			splicingBalanceSats: this.getSplicingBalanceSats(channels),
			channelCount: info.channelCount,
			openChannelCount: info.openChannelCount,
			peerCount: info.peerCount,
			listening: this.node.isListening()
		};
		const irohUri = this.node.getIrohConnectionString();
		if (irohUri) result.irohUri = irohUri;
		if (this._irohListenError)
			result.irohListenError = { ...this._irohListenError };
		const relayOnly = this.node.getIrohRelayOnlyStatus();
		if (relayOnly) {
			result.irohRelayOnly = true;
			if (relayOnly.mode) result.irohRelayOnlyMode = relayOnly.mode;
		}
		if (this._requestedListenPort !== undefined) {
			result.listenPort = this._requestedListenPort;
		}
		if (this._listenError) result.listenError = { ...this._listenError };
		if (this._websocketPort !== undefined) {
			result.websocketPort = this._websocketPort;
		}
		if (this._websocketListenError) {
			result.websocketListenError = { ...this._websocketListenError };
		}
		const porch = this.porchInfo();
		if (porch) result.porch = porch;
		if (this._porchListenError) {
			result.porchListenError = { ...this._porchListenError };
		}
		return result;
	}

	getMnemonic(): string {
		return this.mnemonic;
	}

	/**
	 * Sign a message with the node identity key (LND-compatible format,
	 * verifiable with `lncli verifymessage`).
	 */
	signMessage(message: string): { signature: string; pubkey: string } {
		if (typeof message !== 'string' || message.length === 0) {
			throw new BeignetError(
				BeignetErrorCode.INVALID_PARAMS,
				'message required'
			);
		}
		return {
			signature: this.node.signMessage(message),
			pubkey: this.node.getNodeId()
		};
	}

	/**
	 * Verify an LND-style message signature: recovers the signer pubkey and
	 * reports whether it belongs to a node in our network graph. Callers must
	 * check the recovered pubkey against the expected signer.
	 */
	verifyMessage(
		message: string,
		signature: string
	): { valid: boolean; pubkey: string | null; knownNode: boolean } {
		if (typeof message !== 'string' || typeof signature !== 'string') {
			throw new BeignetError(
				BeignetErrorCode.INVALID_PARAMS,
				'message and signature required'
			);
		}
		return this.node.verifyMessage(message, signature);
	}

	getBalance(): BalanceInfo {
		const onchain = this.wallet.getBalance();
		const lnBalance = this.node.getBalance();
		const lightning = Number(lnBalance.localBalanceMsat / 1000n);
		const unsettledSats = Number(lnBalance.unsettledBalanceMsat / 1000n);
		const channels = this.node.listChannels();
		const splicingSats = this.getSplicingBalanceSats(channels);
		const assetChannelSats = this.sumAssetChannelFigure(
			'assetChannelSats',
			channels
		);
		const assetChannelClosingSats = this.sumAssetChannelFigure(
			'assetChannelClosingSats',
			channels
		);
		const unknownBalanceChannels = channels.filter((ch) =>
			this.isBalanceUnknown(ch)
		).length;
		const keptForClaimsSats = satsOf(this._claimCoins());
		return {
			onchain,
			...(keptForClaimsSats ? { keptForClaimsSats } : {}),
			lightning,
			total: onchain + lightning,
			unsettledSats,
			splicingSats,
			...(assetChannelSats !== undefined ? { assetChannelSats } : {}),
			...(assetChannelClosingSats !== undefined
				? { assetChannelClosingSats }
				: {}),
			// Channels held on an adopted splice that can never confirm (issue
			// #2248), out of lightning and total.
			...(lnBalance.conflictedBalanceMsat !== undefined
				? {
						conflictedSats: Number(lnBalance.conflictedBalanceMsat / 1000n)
				  }
				: {}),
			...(lnBalance.conflictedBalanceIncludesSplice
				? { conflictedIncludesSplice: true as const }
				: {}),
			...(unknownBalanceChannels ? { unknownBalanceChannels } : {})
		};
	}

	/**
	 * Whether this wallet's balance in a channel is not known, so that no figure
	 * counts it, and no close is seen whose outputs tell it. The data here is
	 * older than the peer's, or a reorganisation took back the splice that an
	 * asset channel is on: that one is ERRORED with nothing on either side.
	 */
	private isBalanceUnknown(
		ch: ReturnType<LightningNode['listChannels']>[number]
	): boolean {
		const { localDataLoss, auxiliary, state } = ch;
		return (
			(localDataLoss ||
				(!!auxiliary &&
					state === ChannelState.ERRORED &&
					!ch.localBalanceMsat &&
					!ch.remoteBalanceMsat)) &&
			!this.finalCloseOwed(ch)
		);
	}

	/**
	 * Which of the two asset figures of the balance holds the bitcoin on this
	 * wallet's side of a channel. Every asset channel that is not over is in
	 * exactly one of them, and no other channel is in either.
	 *
	 * assetChannelClosingSats: SHUTTING_DOWN, NEGOTIATING_CLOSING, or
	 * FORCE_CLOSED with this wallet's balance output not yet spent in a
	 * block. assetChannelSats: every other one that is not over, whatever
	 * its state: still opening, open, waiting for its peer, or failed and
	 * not yet closed. Over, and in neither: CLOSED, and FORCE_CLOSED with the
	 * balance output spent. A channel whose peer is away is read by the
	 * state it was in.
	 *
	 * A channel is counted once its funding transaction is out, and until
	 * then is in neither, whatever its state and whatever became of it. One
	 * this node funds: once the node has broadcast the transaction and the
	 * network took it, or its watcher has seen it confirmed. One the peer
	 * funds: once the watcher has seen it confirmed. A funding transaction
	 * that only exists spends coins that are still in the wallet's on-chain
	 * balance, so an opening given up between funding_created and the
	 * broadcast is never counted.
	 *
	 * The closing figure is the counterpart of getPendingCloseBalanceSats,
	 * which leaves asset channels out: their bitcoin does not come back to
	 * the wallet, it stays under the asset outputs the provider closes or
	 * sweeps to. A cooperative close ends the count when the channel is
	 * CLOSED; a force close when the chain monitor has seen the balance
	 * output spent in a block, by the sweep the provider made the asset side
	 * of or by anything else. Before that (no monitor, no classified
	 * commitment, a sweep that is only broadcast) the channel is counted.
	 *
	 * A final channel whose close is seen is counted by finalCloseOwed instead.
	 */
	private assetChannelFigureOf(
		ch: ReturnType<LightningNode['listChannels']>[number]
	): 'assetChannelSats' | 'assetChannelClosingSats' | undefined {
		// `auxiliary` and `channelType` are the channel's current type (#2151),
		// as finalOpeningInfo reports them.
		if (
			!ch.auxiliary ||
			ch.fundingTxid === undefined ||
			this.isBalanceUnknown(ch)
		)
			return undefined;
		if (!this.node.isFundingBroadcastOrConfirmed(ch.channelId)) {
			return undefined;
		}
		const effectiveState =
			ch.state === ChannelState.AWAITING_REESTABLISH
				? this.node.getChannelManager().getChannel(ch.channelId)?.getFullState()
						.preReestablishState ?? ch.state
				: ch.state;
		switch (effectiveState) {
			case ChannelState.CLOSED:
				return undefined;
			case ChannelState.SHUTTING_DOWN:
			case ChannelState.NEGOTIATING_CLOSING:
				return 'assetChannelClosingSats';
			case ChannelState.FORCE_CLOSED: {
				if (isAssetOpeningType(ch.channelType?.toString('hex')))
					return this.node
						.getChannelManager()
						.assetOpeningCollateral(ch.channelId)?.payoutSpent
						? undefined
						: 'assetChannelClosingSats';
				const status = this.forceCloseBalanceOutput(ch.channelId)?.status;
				return status === OutputStatus.SPEND_CONFIRMED ||
					status === OutputStatus.IRREVOCABLY_RESOLVED
					? undefined
					: 'assetChannelClosingSats';
			}
			default:
				return 'assetChannelSats';
		}
	}

	/**
	 * Sum of the local balances of the channels one asset figure holds.
	 * Undefined when it holds none, so that the balance of a wallet without
	 * such a channel has the keys it always had.
	 */
	private sumAssetChannelFigure(
		figure: 'assetChannelSats' | 'assetChannelClosingSats',
		channels = this.node.listChannels()
	): number | undefined {
		let totalMsat: bigint | undefined;
		for (const ch of channels) {
			const close = this.finalCloseOwed(ch);
			if (close) {
				if (close.asset && close.sats && figure === 'assetChannelClosingSats')
					totalMsat = (totalMsat ?? 0n) + BigInt(close.sats) * 1000n;
				continue;
			}
			if (this.assetChannelFigureOf(ch) !== figure) continue;
			totalMsat = (totalMsat ?? 0n) + ch.localBalanceMsat;
		}
		return totalMsat === undefined ? undefined : Number(totalMsat / 1000n);
	}

	/**
	 * Sum of local balances in force-closed / closing channels: funds being
	 * recovered on-chain (claimable, possibly still timelocked), which are not
	 * counted as live lightning balance and not yet in the wallet. Surfaces
	 * funds that would otherwise be invisible after a force-close.
	 *
	 * "Not yet in the wallet" is checked, not assumed (issue #1065): the
	 * wallet balance counts the sweep of our balance output from its mempool
	 * sighting on, while the channel stays FORCE_CLOSED until every tracked
	 * output is IRREVOCABLE_DEPTH deep, so the same sats used to be reported
	 * here and in onchainBalanceSats for 100+ blocks. A FORCE_CLOSED channel
	 * leaves this figure in the same read in which the wallet history first
	 * holds that sweep, never earlier. The test is re-derived on every read,
	 * so a sweep the wallet drops again (evicted, replaced by a version it has
	 * not seen, a restart before its first sync) puts the channel back here
	 * in that read. SHUTTING_DOWN and NEGOTIATING_CLOSING are counted whole,
	 * as before. A sweep that paid the funding-key fallback, which the wallet
	 * never holds, ends the count once the wallet history holds the recovery
	 * that spends it instead (issue #2247,
	 * isForceCloseBalanceRecoveredFromFallback). A final channel whose close is
	 * seen is counted by finalCloseOwed instead.
	 */
	private getPendingCloseBalanceSats(
		channels = this.node.listChannels()
	): number {
		const recovering = new Set<ChannelState>([
			ChannelState.FORCE_CLOSED,
			ChannelState.SHUTTING_DOWN,
			ChannelState.NEGOTIATING_CLOSING
		]);
		let totalMsat = 0n;
		for (const ch of channels) {
			const close = this.finalCloseOwed(ch);
			if (close) {
				if (!close.asset) totalMsat += BigInt(close.sats) * 1000n;
				continue;
			}
			// An asset channel's bitcoin only carries asset outputs: it is
			// not a Lightning balance on its way back to the wallet.
			if (ch.auxiliary) continue;
			const effectiveState =
				ch.state === ChannelState.AWAITING_REESTABLISH
					? this.node
							.getChannelManager()
							.getChannel(ch.channelId)
							?.getFullState().preReestablishState ?? ch.state
					: ch.state;
			if (!recovering.has(effectiveState)) continue;
			if (
				effectiveState === ChannelState.FORCE_CLOSED &&
				(this.isForceCloseBalanceInWallet(ch.channelId) ||
					this.isForceCloseBalanceRecoveredFromFallback(ch.channelId))
			) {
				continue;
			}
			totalMsat += closingOrErroredLocalMsat(this.node, ch);
		}
		return Number(totalMsat / 1000n);
	}

	/**
	 * True once the wallet history holds the sweep of our balance output on
	 * the force-close commitment the monitor classified: our to_remote on any
	 * of the peer's commitments, our commitment to_local on ours (a
	 * second-level HTLC to_local is an HTLC resolution, not the balance).
	 * HTLC outputs resolve separately and are no part of localBalanceMsat, so
	 * they play no part here. The sweep is the spend the monitor saw
	 * (resolutionTxid), else the sweep it built (sweepTxHex). The history
	 * entry is the test rather than a UTXO because a later wallet spend
	 * removes the UTXO but not the entry; a ghosted entry (exists false) is
	 * one the wallet no longer observes. No monitor, no classified
	 * commitment, no balance output or no sweep yet means the funds are
	 * still pending close.
	 */
	private isForceCloseBalanceInWallet(channelId: Buffer): boolean {
		const sweepTxid = this.forceCloseBalanceSweepTxid(channelId);
		return !!sweepTxid && this.inWalletHistory(sweepTxid);
	}

	/** Whether the wallet's history holds `txid`. A ghosted entry does not count. */
	private inWalletHistory(txid: string): boolean {
		const entry = this.wallet.transactions[txid];
		return entry !== undefined && entry.exists !== false;
	}

	/** The wallet's transaction that spends an output of `txid`: output `vout`, or any. */
	private walletSpendOf(
		txid: string,
		vout?: number
	): IFormattedTransaction | undefined {
		return Object.values(this.wallet.transactions).find(
			(entry): boolean =>
				entry.exists !== false &&
				Array.isArray(entry.vin) &&
				entry.vin.some(
					(input): boolean =>
						'txid' in input &&
						input.txid === txid &&
						(vout === undefined || input.vout === vout)
				)
		);
	}

	/**
	 * What a closed final channel still has to pay this wallet, and whether it
	 * is an asset channel's close that pays it. The engine says where each
	 * output of the close is (`closeStatus.outputs`), whichever side closed. An
	 * output stops counting in the read in which the wallet's history has what
	 * it became, as the on-chain balance starts to count it then; the sats
	 * under units once the wallet host has them. A payment that is not decided
	 * counts as unsettled, and what can never pay for its own claim nowhere.
	 * Undefined where the ledger counts: for every other channel, and until the
	 * close is seen. An agreed close that no scan has seen can be in the
	 * wallet's history before.
	 */
	private finalCloseOwed(ch: {
		channelId: Buffer;
		state: string;
		localBalanceMsat: bigint;
		fundingTxid?: string;
		fundingOutputIndex?: number;
		auxiliary?: true;
		exit?: unknown;
		closeStatus?: ICloseStatus;
	}): { sats: number; asset: boolean } | undefined {
		const status =
			ch.closeStatus ??
			(ch.exit
				? this.node.getChannelManager().seenFinalClose(ch.channelId)
				: undefined);
		if (status?.over === undefined) return undefined;
		const { closer, closingTxid, outputs } = status;
		const agreed = (): IFormattedTransaction | undefined =>
			this.walletSpendOf(ch.fundingTxid!, ch.fundingOutputIndex);
		if (!outputs) {
			if (ch.state !== ChannelState.CLOSED) return undefined;
			const [paid, asset] = [agreed(), !!ch.auxiliary];
			const owed = Number(ch.localBalanceMsat / 1000n);
			return {
				asset,
				sats: !paid
					? owed
					: asset
					? Math.max(0, owed - (paid.matchedOutputSats ?? 0))
					: 0
			};
		}
		const home = (o: IFinalCloseOutput): boolean => {
			const { txid, vout, spendingTxid } = o;
			if (o.asset)
				return vout === undefined
					? !o.waitsFor
					: !!o.spendingHeight && o.waitsFor !== 'host';
			if (closer === 'cooperative')
				return (
					this.inWalletHistory(txid) ||
					!!agreed() ||
					!!this.walletSpendOf(txid, vout) ||
					!this.isWalletAddress(o.address)
				);
			// The wallet pays the fee of a payment's second stage, which pays the
			// channel's keys: the payment goes on to the output of that one.
			if (closer === 'local' && txid === closingTxid && o.kind !== 'balance')
				return false;
			return (
				(!!spendingTxid &&
					(this.inWalletHistory(spendingTxid) ||
						!!this.walletSpendOf(spendingTxid))) ||
				!!this.walletSpendOf(txid, vout)
			);
		};
		return {
			asset: !!status.auxiliary,
			sats: outputs.reduce(
				(sum, o) =>
					o.left || o.unsettled || home(o) ? sum : sum + o.valueSats,
				0
			)
		};
	}

	/** Whether an address is this wallet's, or that of the node's funding key, which it sweeps. */
	private isWalletAddress(address: string | undefined): boolean {
		const { addresses, changeAddresses } = liveWalletData(this.wallet);
		return (
			address === this.node.getFundingAddress() ||
			[addresses, changeAddresses].some((byType) =>
				Object.values(byType).some((group) =>
					Object.values(group).some((own) => own.address === address)
				)
			)
		);
	}

	/**
	 * True once the wallet history holds a transaction that spends the sweep
	 * of our balance output (issue #2247): the fallback recovery of a sweep
	 * that paid the funding key, P2WPKH(fundingPubkey). The automatic timeout
	 * closes of earlier versions swept there even with a wallet destination
	 * configured, and a node with no destination still does. The wallet does
	 * not scan that script, so isForceCloseBalanceInWallet never holds for
	 * such a sweep, and the sats stayed here until the close resolved for
	 * good while recoverFallbackFunds (at start, after a late wallet address,
	 * or on demand) had already paid them into the wallet: counted twice.
	 * The wallet counts that recovery from its mempool sighting on, so the
	 * same sighting ends the count here: while the channel is FORCE_CLOSED
	 * the sats are in one figure, never in both and never in neither. Not the
	 * sweep's confirmation: from there until the recovery runs (never, on a
	 * node with no destination) the sats would be in no figure while they
	 * sit at the fallback. And a spend of the sweep the monitor saw, else of
	 * the one it built: a recovery can spend a sweep still in the mempool, or
	 * an earlier version that confirmed after a fee bump rebuilt sweepTxHex.
	 * A recovery the wallet drops again (exists false) puts the channel back
	 * in that read. Only a transaction the wallet holds counts, and one that
	 * spends this sweep pays the wallet: the sweep paid the wallet itself
	 * (isForceCloseBalanceInWallet) or the funding key.
	 */
	private isForceCloseBalanceRecoveredFromFallback(channelId: Buffer): boolean {
		const sweepTxid = this.forceCloseBalanceSweepTxid(channelId);
		return !!sweepTxid && !!this.walletSpendOf(sweepTxid);
	}

	/**
	 * The txid of the sweep of our balance output: the spend the monitor saw
	 * (resolutionTxid), else the sweep it built (sweepTxHex). Undefined with
	 * no balance output, no sweep yet, or a sweep that does not decode.
	 */
	private forceCloseBalanceSweepTxid(channelId: Buffer): string | undefined {
		const balanceOutput = this.forceCloseBalanceOutput(channelId);
		if (!balanceOutput) return undefined;
		if (balanceOutput.resolutionTxid) return balanceOutput.resolutionTxid;
		if (!balanceOutput.sweepTxHex) return undefined;
		const bitcoin = require('bitcoinjs-lib');
		try {
			return bitcoin.Transaction.fromHex(balanceOutput.sweepTxHex).getId();
		} catch {
			return undefined;
		}
	}

	/**
	 * Our balance output on the force-close commitment the monitor
	 * classified, as the monitor tracks it: our to_remote on any of the
	 * peer's commitments, our commitment to_local on ours. Undefined with no
	 * monitor, no classified commitment or no balance output.
	 */
	private forceCloseBalanceOutput(
		channelId: Buffer
	): ITrackedOutput | undefined {
		const monitor = this.node.getChannelManager().getMonitor(channelId);
		const broadcast = monitor?.getFullState().commitmentBroadcast;
		if (!monitor || !broadcast) return undefined;
		let balanceOutputType: OutputType;
		switch (broadcast.commitmentType) {
			case CommitmentType.OUR_COMMITMENT:
				balanceOutputType = OutputType.TO_LOCAL;
				break;
			case CommitmentType.THEIR_CURRENT_COMMITMENT:
			case CommitmentType.THEIR_REVOKED_COMMITMENT:
			case CommitmentType.THEIR_FUTURE_COMMITMENT:
				balanceOutputType = OutputType.TO_REMOTE;
				break;
			default:
				return undefined;
		}
		return monitor
			.getTrackedOutputs()
			.find(
				(o) =>
					o.txid === broadcast.txid &&
					o.outputType === balanceOutputType &&
					!o.isSecondLevelHtlc
			);
	}

	/**
	 * Sum of local balances in ERRORED channels — funds stuck after a channel
	 * failure with no close in progress. Counted in neither the live lightning
	 * balance nor the pending-close balance; surfaced so they aren't invisible.
	 * Recovering them typically requires force-closing the channel.
	 */
	private getErroredBalanceSats(channels = this.node.listChannels()): number {
		let totalMsat = 0n;
		for (const ch of channels) {
			// An asset channel's bitcoin only carries asset outputs: it is
			// not a Lightning balance, errored or not.
			if (ch.auxiliary || this.finalCloseOwed(ch)) continue;
			if (ch.state === ChannelState.ERRORED) {
				totalMsat += closingOrErroredLocalMsat(this.node, ch);
			}
		}
		return Number(totalMsat / 1000n);
	}

	/**
	 * Local balance in channels with a splice in flight: the balance each
	 * channel SETTLES TO when its splice locks, not the live pre-splice figure.
	 * The distinction is the whole point: the live localBalanceMsat stays
	 * pre-splice until splice_locked, so after a max splice-in the newly added
	 * sats would appear in no bucket at all (on-chain swept, lightning
	 * excludes SPLICING, and the old local balance never contained them), and
	 * after a splice-out the bucket would overstate what rejoins Lightning.
	 * Falls back to the live balance for a channel still negotiating (before
	 * the point of no return), when the wallet inputs are still visible in the
	 * on-chain balance.
	 */
	private getSplicingBalanceSats(channels = this.node.listChannels()): number {
		let totalMsat = 0n;
		for (const ch of channels) {
			// payThroughSplice is present exactly when the channel is mid-splice
			// by EFFECTIVE state — including one disconnected mid-splice, whose
			// in-transit funds must not vanish from the bucket while the peer is
			// away.
			if (ch.auxiliary || ch.payThroughSplice === undefined) continue;
			const pending = ch.pendingSpliceLocalBalanceMsat ?? ch.localBalanceMsat;
			if (ch.payThroughSplice) {
				// Pay-during-splice: the canonical balance already counts this
				// channel at min(live, settle-to); the bucket holds only what is
				// still in transit — a splice-in's arriving sats. A splice-out's
				// departing sats surface on the on-chain side once the splice tx
				// is seen, not here.
				const counted =
					pending < ch.localBalanceMsat ? pending : ch.localBalanceMsat;
				totalMsat += pending - counted;
			} else {
				// Parked channel (taproot, or pre point-of-no-return): the whole
				// settle-to balance is out of the canonical figure until the lock.
				totalMsat += pending;
			}
		}
		return Number(totalMsat / 1000n);
	}

	/**
	 * Best-effort derivation of a wallet-owned output script for force-close
	 * sweeps. Returns undefined if the wallet can't produce an address yet
	 * (e.g. Electrum not connected). Never throws.
	 *
	 * Both legs pay the wallet's internal (change) chain, never the receive
	 * chain (issue #1064). A receive address is what getNewAddress and
	 * POST /address/new hand out to payers and what a saved receive request
	 * holds, and the next unused receive address is exactly the one handed
	 * out most recently and not yet paid, so a close payout sent there read
	 * as the payer paying that request: wallet-core marked the request partly
	 * paid (or paid) and dropped the payout's own row. No request, route or
	 * API ever hands out a change address, so a payout on the change chain
	 * can never be mistaken for a request's payment. It is still an address
	 * the wallet scans, so the payout sits in the balance and in the
	 * transaction list as its own received row.
	 */
	private async resolveWalletSweepScript(): Promise<Buffer | undefined> {
		// Preferred: the next unused change address. This requires Electrum
		// to gap-scan for the next unused change index.
		const fresh = await this.resolveCurrentWalletAddressScript();
		if (fresh) return fresh;
		// Fallback: the wallet's stored change address, read locally with NO
		// network dependency. It guarantees force-close sweeps always target a
		// wallet-scanned address rather than the invisible funding-key P2WPKH,
		// even when Electrum is down at startup, which is exactly when an
		// offline force-close is detected on restart and a sweep gets built.
		// The stored change index is the one normal sends take their change
		// from, so it always sits inside the change scan window
		// (updateAddressIndexes clamps it there). Not a fixed change index 0:
		// on a used wallet it can sit outside that window, the same reason
		// receive index 0 was kept out of the cooperative close chain (issue
		// #542 review). The one side effect is address reuse: a send that is
		// still unconfirmed at the next refresh took its change from this same
		// index, so the sweep can share the address with it. That is a
		// privacy tradeoff only; both outputs are the wallet's. recoverFallbackFunds
		// remains a safety net for funds stranded by older sessions.
		const bitcoin = require('bitcoinjs-lib');
		try {
			const change = await this.wallet.getChangeAddress();
			if (change.isOk() && change.value?.address) {
				return bitcoin.address.toOutputScript(
					change.value.address,
					this.getBitcoinNetwork()
				);
			}
		} catch {
			// give up: caller keeps the funding-key fallback + background refresh
		}
		return undefined;
	}

	/**
	 * The next unused change address as an output script, or undefined when
	 * the wallet cannot produce one (Electrum needed for the gap scan).
	 * The change chain, never the receive chain: see resolveWalletSweepScript
	 * (issue #1064). The lookup is the same fetchNextAvailableAddress call that
	 * gap-scans both chains, so the Electrum dependency and the timeouts the
	 * callers wrap around it are unchanged; only the chain read out differs.
	 */
	private async resolveCurrentWalletAddressScript(): Promise<
		Buffer | undefined
	> {
		const bitcoin = require('bitcoinjs-lib');
		try {
			const res = await this.wallet.fetchNextAvailableAddress();
			if (res.isOk()) {
				return bitcoin.address.toOutputScript(
					res.value.changeAddressIndex.address,
					this.getBitcoinNetwork()
				) as Buffer;
			}
		} catch {
			// fall through to the caller's next leg
		}
		return undefined;
	}

	/**
	 * Retry resolving a wallet sweep address in the background until it succeeds,
	 * then redirect all future/pending force-close sweeps to it. Stops on success
	 * or after a bounded number of attempts. Closes the gap where Electrum being
	 * down at startup would otherwise pin sweeps to the funding-key fallback.
	 */
	private scheduleSweepAddressRefresh(): void {
		if (this._sweepRefreshTimer) return;
		let attempts = 0;
		const tick = async (): Promise<void> => {
			attempts++;
			const script = await this.resolveWalletSweepScript();
			if (script) {
				this.sweepDestinationScript = script;
				this.node.setSweepDestinationScript(script);
				this.log(
					'info',
					'Force-close sweep destination set to wallet address',
					{}
				);
				if (this._sweepRefreshTimer) {
					clearInterval(this._sweepRefreshTimer);
					this._sweepRefreshTimer = undefined;
				}
				// A wallet address just became available — pull any funds stranded
				// at the funding-key fallback into the wallet too.
				this.recoverFallbackFunds().catch((err) => {
					this.log('warn', 'Fallback fund recovery failed', {
						error: err instanceof Error ? err.message : String(err)
					});
				});
			} else if (attempts >= 120) {
				// ~10 min at 5s; give up quietly
				if (this._sweepRefreshTimer) {
					clearInterval(this._sweepRefreshTimer);
					this._sweepRefreshTimer = undefined;
				}
			}
		};
		this._sweepRefreshTimer = setInterval(() => {
			void tick();
		}, 5000);
		if (this._sweepRefreshTimer.unref) this._sweepRefreshTimer.unref();
	}

	private getLightningBalanceSats(): number {
		// Use the canonical balance, which counts only channels whose funds are
		// still live on Lightning (open, the peer there or away). Force-closed
		// and closing channels are excluded: their funds are no longer spendable
		// over Lightning — they are being swept back to the on-chain wallet from
		// the (CSV-locked) force-close outputs, and would otherwise be
		// double-counted once they confirm on-chain. Keeps getInfo() consistent
		// with getBalance().
		return Number(this.node.getBalance().localBalanceMsat / 1000n);
	}

	// ─────────────── On-chain ───────────────

	async getNewAddress(): Promise<string> {
		const result = await this.wallet.fetchNextAvailableAddress();
		if (result.isErr()) {
			throw new BeignetError('ADDRESS_FAILED', result.error.message);
		}
		return result.value.addressIndex.address;
	}

	/**
	 * Run one on-chain send after every send queued before it has finished,
	 * through broadcast or the PSBT return. The wallet stages every send in
	 * its one shared transaction and each send resets it on the way in and
	 * out, so two sends that overlap read and reset each other's outputs and
	 * fee (issue #1054).
	 */
	private _runOnchainSend<T>(fn: () => Promise<T>): Promise<T> {
		const run = this._onchainSendLock.then(fn, fn);
		this._onchainSendLock = run.catch(() => undefined);
		return run;
	}

	/**
	 * Run an on-chain send under the wallet's send lock as well, through the
	 * read of what it staged, the broadcast and the reset. A send made on the
	 * wallet directly would otherwise stage in that gap and lose its inputs to
	 * this send's reset (#1617).
	 */
	private _runWalletSend<T>(
		fn: (locked: Pick<Wallet, 'send' | 'sendMax' | 'buildPsbt'>) => Promise<T>
	): Promise<T> {
		return this._runOnchainSend(async () => {
			await this._fundingProvider?.renewClaimCoins();
			if (
				this._bootOpts?.assetSplice ||
				this._bootOpts?.assetSpliceRecovery ||
				this._bootOpts?.assetConversion
			)
				await this.walletFundingProvider(undefined).renewFinalOpeningPledges();
			return this.wallet.withSendLock(async (locked) => {
				await this._closesProvider()?.freezeHeldSponsorCoins();
				return fn(locked);
			});
		});
	}

	/** The wallet's coins that are kept for claims on the chain, as its asset host wants. */
	private _claimCoins(): IUtxo[] {
		const kept = this._fundingProvider?.claimCoins();
		return kept?.size
			? this.wallet
					.listUtxos()
					.filter(({ tx_hash, tx_pos }) => kept.has(`${tx_hash}:${tx_pos}`))
			: [];
	}

	/**
	 * Why a payment from the wallet does not go (`amountSats`, or everything): the
	 * coins that are kept for claims on the chain, where the free ones do not pay
	 * for it and all of them together would, else what the wallet says.
	 */
	private _sendRefusal(
		cause: string,
		satsPerVbyte?: number,
		amountSats?: number
	): BeignetError {
		const kept = this._claimCoins();
		if (kept.length) {
			let most = 0;
			try {
				most = this._priceOnchain({ satsPerVbyte, max: true }).maxSendSats!;
			} catch {
				// None of what is free can go at this rate.
			}
			const keptSats = satsOf(kept);
			if (
				amountSats === undefined
					? most === 0
					: amountSats > most && amountSats <= most + keptSats
			)
				return new BeignetError(
					BeignetErrorCode.SPONSOR_COINS_RESERVED,
					`SPONSOR_COINS_RESERVED: the wallet keeps ${keptSats} sat in ${
						kept.length
					} coin(s) for claims on the chain, and ${
						this.wallet.getBalanceBreakdown().spendable
					} sat are free: ${cause}`
				);
		}
		return new BeignetError(BeignetErrorCode.SEND_FAILED, cause);
	}

	/**
	 * Whether this is a final wallet under mainnet's rules. The question is not
	 * for an ordinary wallet's store, which names no network.
	 */
	private _underMainnetRules(): boolean {
		return (
			this._bootOpts?.finalTaprootWallet === true &&
			underMainnetRules(this.storage)
		);
	}

	/**
	 * Under mainnet's rules, the provider that knows which coins the closes on
	 * the chain hold. A block renews the freezes, and a transaction that goes
	 * out in between gives back a coin that no block has frozen yet: so each
	 * spend of the wallet asks first.
	 */
	private _closesProvider(): WalletFundingProvider | undefined {
		return this._underMainnetRules() ? this._fundingProvider : undefined;
	}

	async sendOnchain(
		address: string,
		amountSats: number,
		satsPerVbyte?: number
	): Promise<TxInfo> {
		// External onchain sends share the per-payment and daily limits with
		// Lightning payments. Fail fast on the amount alone before building.
		this._checkMaxPayment(amountSats);
		this._checkSpendLimit(amountSats);
		return this._runWalletSend(async (locked) => {
			// The staged send is read below (the built fee) and reset on every
			// way out, as Wallet.boost does: what one send staged must not outlive
			// it (#1002).
			try {
				// wallet.send with broadcast:true resolves to the txid, not the raw
				// hex, so build first (broadcast:false returns the hex) and broadcast
				// separately to report both txid and hex. rbf must be passed per-send:
				// the wallet-level flag does not propagate into setupTransaction.
				const result = await locked.send({
					address,
					amount: amountSats,
					broadcast: false,
					rbf: this.wallet.rbf,
					...(satsPerVbyte !== undefined ? { satsPerByte: satsPerVbyte } : {})
				});
				if (result.isErr()) {
					throw this._sendRefusal(
						result.error.message,
						satsPerVbyte,
						amountSats
					);
				}
				// No limit configured: broadcast without touching the budget.
				if (
					this._dailySpendLimitSats === undefined &&
					this._maxPaymentSats === undefined
				) {
					return await this._broadcastRawTx(result.value);
				}
				// Re-check with the real fee included, then reserve the total so
				// concurrent sends cannot both pass before either records.
				const totalSats = this._builtOnchainTotalSats(amountSats);
				this._checkMaxPayment(totalSats, amountSats, {
					name: 'on-chain fees',
					param: 'satsPerVbyte'
				});
				this._checkSpendLimit(totalSats);
				const reserving = this._dailySpendLimitSats !== undefined;
				if (reserving) this._pendingSpendSats += totalSats;
				try {
					const info = await this._broadcastRawTx(result.value);
					this._recordSpend(totalSats, 'onchain');
					return info;
				} finally {
					if (reserving) this._pendingSpendSats -= totalSats;
				}
			} finally {
				await this.wallet.resetSendTransaction();
			}
		});
	}

	/**
	 * Builds an UNSIGNED PSBT for an external signer (hardware wallet).
	 * Nothing is signed or broadcast.
	 */
	async buildPsbt(
		outputs: Array<{ address: string; amountSats: number }>,
		satsPerVbyte?: number
	): Promise<PsbtBuildInfo> {
		if (!Array.isArray(outputs) || outputs.length === 0) {
			throw new BeignetError(
				BeignetErrorCode.INVALID_PARAMS,
				'outputs array required'
			);
		}
		for (const output of outputs) {
			if (!output?.address || typeof output.amountSats !== 'number') {
				throw new BeignetError(
					BeignetErrorCode.INVALID_PARAMS,
					'each output requires address and amountSats'
				);
			}
		}
		this._validateFeeRate(satsPerVbyte);
		return this._runWalletSend(async (locked) => {
			// Everything the later steps need (import-signed, combine) is in the
			// PSBT itself; none of them reads the staged send, so it is reset here.
			try {
				const result = await locked.buildPsbt({
					txs: outputs.map((o) => ({
						address: o.address,
						amount: o.amountSats
					})),
					rbf: this.wallet.rbf,
					...(satsPerVbyte !== undefined ? { satsPerByte: satsPerVbyte } : {})
				});
				if (result.isErr()) {
					throw new BeignetError('PSBT_BUILD_FAILED', result.error.message);
				}
				const built = result.value;
				return {
					psbtBase64: built.psbtBase64,
					feeSats: built.fee,
					vsizeEstimate: built.vsizeEstimate,
					satsPerVbyte: built.satsPerByte,
					inputs: built.inputs.map((input) => ({
						txid: input.tx_hash,
						vout: input.tx_pos,
						address: input.address,
						valueSats: input.value,
						path: input.path
					})),
					outputs: built.outputs.map((output) => ({
						address: output.address,
						valueSats: output.value
					}))
				};
			} finally {
				await this.wallet.resetSendTransaction();
			}
		});
	}

	/**
	 * Validates and finalizes an externally signed PSBT. Returns the raw
	 * transaction WITHOUT broadcasting; use sendRawTransaction-style flows or
	 * the wallet broadcast explicitly. The wallet remembers only its recent
	 * builds, in memory, so a PSBT built before a restart is imported against
	 * unsignedPsbtBase64, the PSBT buildPsbt returned.
	 */
	importSignedPsbt(
		psbtBase64: string,
		unsignedPsbtBase64?: string
	): PsbtImportInfo {
		if (!psbtBase64 || typeof psbtBase64 !== 'string') {
			throw new BeignetError(
				BeignetErrorCode.INVALID_PARAMS,
				'psbtBase64 required'
			);
		}
		if (
			unsignedPsbtBase64 !== undefined &&
			typeof unsignedPsbtBase64 !== 'string'
		) {
			throw new BeignetError(
				BeignetErrorCode.INVALID_PARAMS,
				'unsignedPsbtBase64 must be a string'
			);
		}
		const result = this.wallet.importSignedPsbt(psbtBase64, unsignedPsbtBase64);
		if (result.isErr()) {
			throw new BeignetError('PSBT_IMPORT_FAILED', result.error.message);
		}
		return { txid: result.value.txid, txHex: result.value.txHex };
	}

	/** Combines partially signed copies of the same PSBT (multi-party flows). */
	combinePsbts(psbts: string[]): { psbtBase64: string } {
		if (!Array.isArray(psbts) || psbts.length < 2) {
			throw new BeignetError(
				BeignetErrorCode.INVALID_PARAMS,
				'psbts array with at least two entries required'
			);
		}
		const result = this.wallet.combinePsbts(psbts);
		if (result.isErr()) {
			throw new BeignetError('PSBT_COMBINE_FAILED', result.error.message);
		}
		return { psbtBase64: result.value };
	}

	/** Broadcast a built raw transaction and report both txid and hex. */
	private async _broadcastRawTx(hex: string): Promise<TxInfo> {
		const bitcoin = await import('bitcoinjs-lib');
		const tx = bitcoin.Transaction.fromHex(hex);
		if (
			this._bootOpts?.assetSplice ||
			this._bootOpts?.assetSpliceRecovery ||
			this._bootOpts?.assetConversion
		) {
			// A generation 6 wallet also reserves the inputs of its plain splices.
			const reserved = this.sqlite()!.loadFinalSpliceWalletOutpoints();
			if (
				tx.ins.some((input) =>
					reserved.has(txidToDisplayHex(input.hash) + ':' + input.index)
				)
			)
				throw new BeignetError(
					'INVALID_PARAMS',
					this._bootOpts?.assetConversion
						? 'Input is reserved by a final channel splice'
						: 'Input is reserved by an asset splice'
				);
		}
		const broadcastRes = await this.wallet.electrum.broadcastTransaction({
			rawTx: hex
		});
		if (broadcastRes.isErr()) {
			throw new BeignetError('SEND_FAILED', broadcastRes.error.message);
		}
		return { txid: tx.getId(), hex };
	}

	/** Reject a fee rate that is not a positive finite number. */
	private _validateFeeRate(
		satsPerVbyte: number | undefined,
		required = false
	): void {
		if (satsPerVbyte === undefined) {
			if (required) {
				throw new BeignetError(
					BeignetErrorCode.INVALID_PARAMS,
					'satsPerVbyte required'
				);
			}
			return;
		}
		if (
			typeof satsPerVbyte !== 'number' ||
			!Number.isFinite(satsPerVbyte) ||
			satsPerVbyte <= 0
		) {
			throw new BeignetError(
				BeignetErrorCode.INVALID_PARAMS,
				'satsPerVbyte must be a positive number'
			);
		}
	}

	private _validateTxid(txid: string): void {
		if (typeof txid !== 'string' || !/^[0-9a-fA-F]{64}$/.test(txid)) {
			throw new BeignetError(
				BeignetErrorCode.INVALID_PARAMS,
				'txid must be a 64-character hex string'
			);
		}
	}

	/**
	 * Quote an on-chain transaction: what it will cost, without building one.
	 *
	 * A client cannot work this out for itself. The fee depends on which UTXOs coin
	 * selection picks, on their script types, and on whether change is needed, none
	 * of which a client knows. Guessing it means quoting one number and spending
	 * another, and sizing a "max" against a guess either strands sats or builds a
	 * transaction that cannot be funded.
	 *
	 * This is a pure calculation. It assembles a transaction in memory and prices
	 * it, and touches neither the wallet's staged send transaction nor its stored
	 * data. It must stay that way: that staging area is what a real send builds in,
	 * so a quote that reset or repopulated it could erase a send being prepared
	 * alongside it, and a route classified `readonly` has no business writing to
	 * the wallet at all.
	 *
	 * The figures hold for the UTXO set as it stands. A confirmation, a freeze, or
	 * another spend changes the inputs available and so changes the fee; coin
	 * selection itself is deterministic, so nothing else will.
	 *
	 * `max` prices a sweep, and reports the exact amount that leaves once its own
	 * fee is taken out.
	 */
	async quoteOnchain(
		asked: {
			address?: string;
			amountSats?: number;
			satsPerVbyte?: number;
			max?: boolean;
			channelFunding?: boolean;
		} = {}
	): Promise<TOnchainQuote> {
		await this._fundingProvider?.renewClaimCoins();
		const { max, amountSats, satsPerVbyte } = asked;
		try {
			const quote = this._priceOnchain(asked);
			const keptSats = max ? satsOf(this._claimCoins()) : 0;
			return keptSats ? { ...quote, keptSats } : quote;
		} catch (error) {
			const { code, message } = error as BeignetError;
			throw code === BeignetErrorCode.SEND_FAILED
				? this._sendRefusal(message, satsPerVbyte, max ? undefined : amountSats)
				: error;
		}
	}

	/** What `quoteOnchain` answers over the coins that are free now. */
	private _priceOnchain({
		address,
		amountSats,
		satsPerVbyte,
		max = false,
		channelFunding = false
	}: {
		address?: string;
		amountSats?: number;
		satsPerVbyte?: number;
		max?: boolean;
		channelFunding?: boolean;
	}): TOnchainQuote {
		const satsPerByte =
			satsPerVbyte === undefined
				? this.wallet.feeEstimates.normal
				: requirePositiveFiniteNumber(satsPerVbyte, 'satsPerVbyte');
		if (!max) {
			requirePositiveSafeInteger(amountSats, 'amountSats');
		}

		const txn = this.wallet.transaction;
		// The same UTXOs a send would gather: everything spendable, frozen ones out.
		const inputs = txn.removeBlackListedUtxos(
			liveWalletData(this.wallet).utxos
		);
		if (!inputs.length) {
			throw new BeignetError(
				BeignetErrorCode.SEND_FAILED,
				'No UTXOs available.'
			);
		}
		const changeAddress = liveWalletData(this.wallet).changeAddressIndex[
			this.wallet.addressType
		]?.address;
		if (!changeAddress) {
			throw new BeignetError(
				BeignetErrorCode.SEND_FAILED,
				'No change address available.'
			);
		}

		// Priced in memory, against a transaction the wallet never sees.
		const transaction: ISendTransaction = {
			...getDefaultSendTransaction(),
			rbf: this.wallet.rbf,
			satsPerByte,
			max,
			changeAddress,
			inputs,
			outputs: [
				{
					address: address || this.fundingSampleAddress(channelFunding),
					value: amountSats ?? 0,
					index: 0
				}
			]
		};

		if (max) {
			const maxSend = txn.getMaxSendAmount({ satsPerByte, transaction });
			if (maxSend.isErr()) {
				throw new BeignetError(
					BeignetErrorCode.SEND_FAILED,
					maxSend.error.message
				);
			}
			const info = this.wallet.getFeeInfo({ satsPerByte, transaction });
			if (info.isErr()) {
				throw new BeignetError(
					BeignetErrorCode.SEND_FAILED,
					info.error.message
				);
			}
			return {
				satsPerVbyte: satsPerByte,
				feeSats: maxSend.value.fee,
				vsize: info.value.transactionByteCount,
				maxSendSats: maxSend.value.amount,
				maxSatsPerVbyte: info.value.maxSatPerByte
			};
		}

		const info = this.wallet.getFeeInfo({ satsPerByte, transaction });
		if (info.isErr()) {
			throw new BeignetError(BeignetErrorCode.SEND_FAILED, info.error.message);
		}
		return {
			satsPerVbyte: satsPerByte,
			feeSats: info.value.totalFee,
			vsize: info.value.transactionByteCount,
			maxSatsPerVbyte: info.value.maxSatPerByte
		};
	}

	/**
	 * An address of the type an output will actually use, for quoting a transaction
	 * whose destination is not known yet. Only the script type matters: that is what
	 * decides the output's size.
	 *
	 * A channel funding output is the 2-of-2 the commitment signs against. That is a
	 * P2WSH here, because this node does not open taproot channels: preferTaproot is
	 * a LightningNode option and BeignetNode never passes it. If it ever does, this
	 * has to learn about the P2TR key-spend funding output at the same time, or a
	 * taproot open will be quoted against the wrong script.
	 */
	private fundingSampleAddress(channelFunding: boolean): string {
		if (!channelFunding) {
			// The wallet's own current receive address, of the type it actually uses.
			// Reading it does not consume it.
			return liveWalletData(this.wallet).addressIndex[this.wallet.addressType]
				.address;
		}
		const bitcoin = require('bitcoinjs-lib');
		// A witness-v0 32-byte program: the shape of a 2-of-2 funding output. The
		// bytes are irrelevant, only the script type is.
		return bitcoin.address.fromOutputScript(
			Buffer.concat([Buffer.from([0x00, 0x20]), Buffer.alloc(32)]),
			this.getBitcoinNetwork()
		);
	}

	/**
	 * Peer-aware max channel-funding quote. Decides v1 vs v2 exactly the way
	 * openChannel does (both inits advertising option_dual_fund), then prices
	 * the max open with the SAME arithmetic that funding path will commit:
	 *
	 * - v2 peer: the engine's quoteDualFundingMaxOpen (clamped rate converted
	 *   to sat/kw, the cushioned interactive-tx weight formula, zero change).
	 * - v1 peer, or a peer we hold no init for (peerKnown false): the
	 *   existing sweep-based quote from the actual transaction vbytes.
	 *
	 * The two formulas disagree by a few sats by design, which is the whole
	 * reason a UI cannot reconstruct this number: it must ask the daemon.
	 * Read-only, like quoteOnchain.
	 */
	async quoteChannelFunding({
		peerPubkey,
		satsPerVbyte
	}: {
		peerPubkey: string;
		satsPerVbyte?: number;
	}): Promise<TChannelFundingQuote> {
		if (!/^[0-9a-fA-F]{66}$/.test(peerPubkey ?? '')) {
			throw new BeignetError(
				BeignetErrorCode.INVALID_PARAMS,
				'peerPubkey must be a 66-character hex pubkey'
			);
		}
		const satsPerByte =
			satsPerVbyte === undefined
				? this.wallet.feeEstimates.normal
				: requirePositiveFiniteNumber(satsPerVbyte, 'satsPerVbyte');

		await this._fundingProvider?.renewClaimCoins();
		const { peerKnown, dualFund } = this.node.peerFundingInfo(peerPubkey);
		if (dualFund) {
			const quote = fundingOrRefuse(() =>
				this.node.quoteDualFundingMaxOpen(satsPerByte)
			);
			return {
				method: 'v2',
				peerKnown,
				satsPerVbyte: satsPerByte,
				feeratePerKw: quote.feeratePerKw,
				fundingSatoshis: Number(quote.fundingSatoshis),
				feeSats: Number(quote.feeSats),
				spendableSats: Number(quote.spendableSats),
				inputCount: quote.inputCount
			};
		}
		const sweep = await this.quoteOnchain({
			satsPerVbyte: satsPerByte,
			max: true,
			channelFunding: true
		});
		return {
			method: 'v1',
			peerKnown,
			satsPerVbyte: sweep.satsPerVbyte,
			fundingSatoshis: sweep.maxSendSats ?? 0,
			feeSats: sweep.feeSats,
			vsize: sweep.vsize,
			maxSatsPerVbyte: sweep.maxSatsPerVbyte
		};
	}

	/**
	 * Sweep the entire spendable on-chain balance to one address. The output
	 * value is balance minus fee; the wallet rejects rates where the fee would
	 * consume the whole balance.
	 */
	async sendMaxOnchain(
		address: string,
		satsPerVbyte?: number
	): Promise<SendMaxInfo> {
		if (
			!address ||
			typeof address !== 'string' ||
			!this.wallet.validateAddress(address)
		) {
			throw new BeignetError(
				BeignetErrorCode.INVALID_PARAMS,
				`Invalid ${this.networkName} address: ${address}`
			);
		}
		this._validateFeeRate(satsPerVbyte);
		return this._runWalletSend(async (locked) => {
			// The staged send is read below (the swept inputs) and reset on every
			// way out, as Wallet.boost does (#1002).
			try {
				const result = await locked.sendMax({
					address,
					satsPerByte: satsPerVbyte ?? this.wallet.feeEstimates.normal,
					rbf: this.wallet.rbf,
					broadcast: false
				});
				if (result.isErr()) {
					throw this._sendRefusal(result.error.message, satsPerVbyte);
				}
				const keptSats = satsOf(this._claimCoins());
				const kept = keptSats ? { keptSats } : {};
				// No limit configured: broadcast without touching the budget.
				if (
					this._dailySpendLimitSats === undefined &&
					this._maxPaymentSats === undefined
				) {
					return { ...(await this._broadcastRawTx(result.value)), ...kept };
				}
				// A sweep drains the entire input value (send amount + fee). Check it
				// against the per-payment and daily limits BEFORE broadcast; the
				// amount is only known once the transaction has been built.
				const totalSats = this.wallet.transaction.getTransactionInputValue({
					inputs: this.wallet.transaction.data.inputs
				});
				if (totalSats <= 0) {
					// Fail closed: never broadcast a sweep the limit cannot account for.
					throw new BeignetError(
						'SPENDING_LIMIT_EXCEEDED',
						'Unable to determine the swept amount for the spend limit checks; refusing to send'
					);
				}
				// Judged whole: a lower fee rate only moves sats from the fee to the
				// output, so there is no fee to tell the caller to lower.
				this._checkMaxPayment(totalSats);
				this._checkSpendLimit(totalSats);
				const reserving = this._dailySpendLimitSats !== undefined;
				if (reserving) this._pendingSpendSats += totalSats;
				try {
					const info = await this._broadcastRawTx(result.value);
					this._recordSpend(totalSats, 'onchain');
					return { ...info, ...kept };
				} finally {
					if (reserving) this._pendingSpendSats -= totalSats;
				}
			} finally {
				await this.wallet.resetSendTransaction();
			}
		});
	}

	private onchainSweeps(): OnchainSweeps {
		return new OnchainSweeps({
			storage: this.storage,
			wallet: this.wallet,
			network: this.getBitcoinNetwork() as import('bitcoinjs-lib').Network,
			broadcast: (hex) => this._broadcastRawTx(hex),
			admitAndSave: (debitSats, save) => {
				this._checkMaxPayment(debitSats);
				this._checkSpendLimit(debitSats);
				const before = {
					total: this._dailySpentSats,
					onchain: this._dailySpentOnchainSats,
					lightning: this._dailySpentLightningSats,
					reset: this._dailySpendResetTime
				};
				try {
					this.storage.transaction(() => {
						this._recordSpend(debitSats, 'onchain');
						this._persistSpendState(true);
						save();
					});
				} catch (error) {
					this._dailySpentSats = before.total;
					this._dailySpentOnchainSats = before.onchain;
					this._dailySpentLightningSats = before.lightning;
					this._dailySpendResetTime = before.reset;
					throw error;
				}
			}
		});
	}

	/** Bind a drain's reviewed inputs to one durable signed transaction. */
	prepareOnchainSweep(request: OnchainSweepRequest): Promise<OnchainSweepInfo> {
		return this._runWalletSend(() => this.onchainSweeps().prepare(request));
	}

	/** Submit or rebroadcast the same saved transaction, without coin selection. */
	submitOnchainSweep(requestId: string): Promise<OnchainSweepInfo> {
		return this._runOnchainSend(() => this.onchainSweeps().submit(requestId));
	}

	getOnchainSweep(requestId: string): OnchainSweepInfo | null {
		return this.onchainSweeps().get(requestId);
	}

	cancelOnchainSweep(requestId: string): Promise<OnchainSweepInfo> {
		return this._runOnchainSend(() => this.onchainSweeps().cancel(requestId));
	}

	/**
	 * Replace an unconfirmed, RBF-signalling wallet transaction with a
	 * higher-fee version (BIP 125). Throws NOT_BOOSTABLE when RBF is not
	 * possible; use boostOnchain for the automatic RBF-else-CPFP path.
	 * Fee-only operation: EXCLUDED from the daily spend limit by design.
	 */
	async bumpFeeOnchain(
		txid: TxidHex,
		satsPerVbyte: number
	): Promise<BoostResult> {
		this._validateTxid(txid);
		this._validateFeeRate(satsPerVbyte, true);
		const can = this.wallet.canBoost(txid);
		if (!can.rbf) {
			throw new BeignetError(
				BeignetErrorCode.NOT_BOOSTABLE,
				can.cpfp
					? `Transaction ${txid} cannot be replaced via RBF; use POST /tx/boost (CPFP) instead`
					: `Transaction ${txid} is not boostable (unknown, already confirmed, or balance too low)`
			);
		}
		return this._boost(txid, EBoostType.rbf, satsPerVbyte);
	}

	/**
	 * Fee-bump an unconfirmed wallet transaction, choosing RBF when canBoost
	 * allows it and CPFP otherwise. Falls back to CPFP when RBF setup fails
	 * (e.g. the change output cannot be identified) and CPFP is possible.
	 * Fee-only operation: EXCLUDED from the daily spend limit by design.
	 */
	async boostOnchain(
		txid: TxidHex,
		satsPerVbyte?: number
	): Promise<BoostResult> {
		this._validateTxid(txid);
		this._validateFeeRate(satsPerVbyte);
		const can = this.wallet.canBoost(txid);
		if (!can.canBoost) {
			throw new BeignetError(
				BeignetErrorCode.NOT_BOOSTABLE,
				`Transaction ${txid} is not boostable (unknown, already confirmed, or balance too low)`
			);
		}
		if (can.rbf) {
			try {
				return await this._boost(txid, EBoostType.rbf, satsPerVbyte);
			} catch (e) {
				const rbfImpossible =
					e instanceof BeignetError &&
					e.code === BeignetErrorCode.NOT_BOOSTABLE;
				if (!(rbfImpossible && can.cpfp)) throw e;
			}
		}
		return this._boost(txid, EBoostType.cpfp, satsPerVbyte);
	}

	/**
	 * The wallet stages the boost under its own send lock, which an on-chain
	 * sweep's prepare also holds. This lock keeps the boost in order with the
	 * node's other on-chain operations.
	 */
	private _boost(
		txid: string,
		type: EBoostType,
		satsPerVbyte?: number
	): Promise<BoostResult> {
		return this._runOnchainSend(async () => {
			await this._fundingProvider?.renewClaimCoins();
			await this._closesProvider()?.freezeHeldSponsorCoins();
			const res = await this.wallet.boost({
				txid,
				type,
				...(satsPerVbyte !== undefined ? { satsPerByte: satsPerVbyte } : {})
			});
			if (res.isErr()) {
				const code =
					res.error instanceof BoostError
						? {
								NOT_BOOSTABLE: BeignetErrorCode.NOT_BOOSTABLE,
								INVALID_FEE: BeignetErrorCode.INVALID_PARAMS,
								SEND_FAILED: BeignetErrorCode.SEND_FAILED
						  }[res.error.code]
						: BeignetErrorCode.SEND_FAILED;
				throw new BeignetError(code, res.error.message);
			}
			return {
				txid: res.value.id,
				hex: res.value.hex,
				boostType: type === EBoostType.rbf ? 'rbf' : 'cpfp',
				feeSats: res.value.fee,
				originalTxid: txid
			};
		});
	}

	/** Unconfirmed wallet transactions that can be fee-bumped, by method. */
	listBoostableTransactions(): BoostableTransactions {
		const { rbf, cpfp } = this.wallet.getBoostableTransactions();
		return {
			rbf: rbf.map((tx) => this.toOnchainTxInfo(tx)),
			cpfp: cpfp.map((tx) => this.toOnchainTxInfo(tx))
		};
	}

	/**
	 * Consolidate every spendable UTXO into a single output at a fresh wallet
	 * address. Implemented as send-max-to-self: wallet.sendMax spends ALL
	 * wallet UTXOs by construction, which is exactly a consolidation, and it
	 * reuses the wallet's existing fee ceiling guards.
	 */
	async consolidateUtxos(satsPerVbyte?: number): Promise<ConsolidateResult> {
		// Self-pay: funds return to the wallet, so consolidation is EXCLUDED
		// from the daily spend limit by design (only external sends count).
		this._validateFeeRate(satsPerVbyte);
		await this._fundingProvider?.renewClaimCoins();
		// Frozen UTXOs are excluded from coin selection, so count only
		// spendable ones here.
		const utxoCount = this.wallet
			.listUtxos()
			.filter(
				(u) => !this.wallet.isUtxoFrozen({ txid: u.tx_hash, vout: u.tx_pos })
			).length;
		if (utxoCount < 2) {
			throw new BeignetError(
				BeignetErrorCode.NOTHING_TO_CONSOLIDATE,
				`Nothing to consolidate: wallet has ${utxoCount} spendable UTXO(s), need at least 2`
			);
		}
		const address = await this.getNewAddress();
		return this._runWalletSend(async (locked) => {
			// The staged send is read below (the fee) and reset on every way out,
			// as Wallet.boost does (#1002).
			try {
				const result = await locked.sendMax({
					address,
					satsPerByte: satsPerVbyte ?? this.wallet.feeEstimates.normal,
					rbf: this.wallet.rbf,
					broadcast: false
				});
				if (result.isErr()) {
					throw new BeignetError('SEND_FAILED', result.error.message);
				}
				const feeSats = this.wallet.transaction.data.fee;
				const info = await this._broadcastRawTx(result.value);
				return { ...info, utxosConsolidated: utxoCount, address, feeSats };
			} finally {
				await this.wallet.resetSendTransaction();
			}
		});
	}

	async refreshWallet(): Promise<void> {
		const result = await refreshLiveWallet(this.wallet);
		if (result.isErr()) {
			throw new BeignetError('REFRESH_FAILED', result.error.message);
		}
	}

	/**
	 * On-chain events were the one kind of money movement the daemon never
	 * spoke about: a Lightning payment landing emits payment:received, but an
	 * on-chain receive changed /transactions and said nothing, leaving
	 * clients to poll for the difference. The wallet has reported these all
	 * along; nothing was listening.
	 */
	private onWalletMessage<K extends keyof TMessageDataMap>(
		key: K,
		data: TMessageDataMap[K]
	): void {
		// A replacement is its own kind of news: the txids a client was
		// watching are now dead, and nothing else says so (issue #548). The
		// payload is the wallet's replaced-txid list, not a transaction.
		if (key === 'rbf') {
			this.log('info', 'Onchain transaction replaced (RBF)', {
				txids: data as string[]
			});
			this.emit('onchain:rbf', { txids: data as string[] });
			return;
		}
		// Some writes (the header, the fee cache) return nothing a caller could
		// check, so this message is the only sign that storage is now stale.
		if (key === 'storageWriteFailed') {
			const failure = data as TMessageDataMap['storageWriteFailed'];
			this.log('error', 'Wallet storage write failed', {
				key: failure.key,
				storageKey: failure.storageKey,
				error: failure.error
			});
			return;
		}
		const relayed = {
			transactionReceived: {
				event: 'transaction:received',
				label: 'Transaction received'
			},
			transactionSent: {
				event: 'transaction:sent',
				label: 'Transaction sent'
			},
			transactionConfirmed: {
				event: 'transaction:confirmed',
				label: 'Transaction confirmed'
			}
		} as const;
		if (!(key in relayed)) return;
		const { event, label } = relayed[key as keyof typeof relayed];
		const { transaction } = data as TMessageDataMap['transactionReceived'];
		const info = this.toOnchainTxInfo(transaction);
		this.log('info', label, {
			txid: info.txid,
			type: info.type,
			valueSats: info.valueSats
		});
		this.emit(event, info);
	}

	// IFormattedTransaction stores value/fee in BTC (see wallet formatting),
	// so both need conversion to satisfy the *Sats field names.
	private toOnchainTxInfo(tx: IFormattedTransaction): OnchainTxInfo {
		return {
			txid: tx.txid,
			type:
				tx.type === EPaymentType.sent
					? ('sent' as const)
					: ('received' as const),
			valueSats: btcToSats(tx.value),
			feeSats: btcToSats(tx.fee),
			satsPerVbyte: tx.satsPerByte,
			address: tx.address,
			...(tx.height ? { height: tx.height } : {}),
			confirmed: Boolean(tx.height),
			timestamp: tx.timestamp,
			...(tx.confirmTimestamp !== undefined
				? { confirmTimestamp: tx.confirmTimestamp }
				: {}),
			// The wallet clears exists when its server no longer has the
			// transaction anywhere (updateGhostTransactions), and sets it again
			// when a lookup finds it (issue #945). Without this, a transaction
			// that can no longer confirm read as one waiting for a block.
			...(tx.exists === false && !tx.height ? { dropped: true as const } : {})
		};
	}

	listOnchainTransactions(): OnchainTxInfo[] {
		// wallet.transactions already includes unconfirmed txs;
		// unconfirmedTransactions is a subset copy, so no merge here.
		const transactions = new Map(
			Object.values(this.wallet.transactions).map((tx) => {
				const info = this.toOnchainTxInfo(tx);
				return [info.txid, info] as const;
			})
		);
		for (const close of this.node.listExternalClosePayments()) {
			const bitcoin = require('bitcoinjs-lib');
			transactions.set(close.txid, {
				txid: close.txid,
				type: 'sent',
				valueSats: close.amountSats,
				feeSats: close.feeSats,
				satsPerVbyte: close.satsPerVbyte,
				address: bitcoin.address.fromOutputScript(
					Buffer.from(close.scriptHex, 'hex'),
					this.getBitcoinNetwork()
				),
				confirmed: close.confirmationHeight > 0,
				...(close.confirmationHeight > 0
					? { height: close.confirmationHeight }
					: {}),
				timestamp: close.timestamp,
				source: 'cooperative-close',
				channelId: close.channelId
			});
		}
		if (typeof this.storage?.loadWalletData === 'function') {
			for (const sweep of this.onchainSweeps().list()) {
				if (
					!sweep.txid ||
					!['submitted', 'confirmed'].includes(sweep.status) ||
					transactions.has(sweep.txid)
				)
					continue;
				transactions.set(sweep.txid, {
					txid: sweep.txid,
					type: 'sent',
					valueSats: sweep.amountSats!,
					feeSats: sweep.feeSats!,
					satsPerVbyte: sweep.satsPerVbyte!,
					address: sweep.address,
					confirmed: sweep.status === 'confirmed',
					timestamp: sweep.createdAt,
					source: 'onchain-sweep'
				});
			}
		}
		return [...transactions.values()].sort((a, b) => b.timestamp - a.timestamp);
	}

	listUtxos(): UtxoInfo[] {
		const kept = this._fundingProvider?.claimCoins();
		// Trimmed shape: drops keyPair/publicKey so key material never
		// lands in REPL output or logs.
		return this.wallet.listUtxos().map((utxo) => ({
			txid: utxo.tx_hash,
			vout: utxo.tx_pos,
			address: utxo.address,
			valueSats: utxo.value,
			height: utxo.height,
			frozen: this.wallet.isUtxoFrozen({
				txid: utxo.tx_hash,
				vout: utxo.tx_pos
			}),
			...(kept?.has(`${utxo.tx_hash}:${utxo.tx_pos}`)
				? { keptFor: 'claims' as const }
				: {})
		}));
	}

	private assertWalletInputMutable(txid: string, index: number): void {
		this.onchainSweeps().assertInputMutable(txid, index);
		if (
			(this._bootOpts?.finalCommitmentUpdates ||
				this._bootOpts?.assetSplice ||
				this._bootOpts?.assetSpliceRecovery ||
				this._bootOpts?.assetConversion) &&
			this.sqlite()!
				.loadFinalSpliceWalletOutpoints()
				.has(txid.toLowerCase() + ':' + index)
		)
			throw new BeignetError(
				'INVALID_PARAMS',
				'Input is reserved by a final channel splice'
			);
		if (
			this._bootOpts?.finalTaprootWallet &&
			finalOpeningWalletOutpoints(
				finalBranchReaders(this.sqlite()!)!.fundableOpenings()
			).has(txid.toLowerCase() + ':' + index)
		)
			throw new BeignetError(
				'INVALID_PARAMS',
				'Input is reserved by a final channel opening'
			);
		if (
			this._closesProvider()
				?.heldSponsorCoins()
				.has(txid.toLowerCase() + ':' + index)
		)
			throw new BeignetError(
				'INVALID_PARAMS',
				"Input is set aside for a channel's close until that is 6 blocks deep"
			);
	}

	/** Freeze a UTXO: excluded from all coin selection until unfrozen. */
	async freezeUtxo(txid: TxidHex, index: number): Promise<{ frozen: string }> {
		this._validateTxid(txid);
		return this._runOnchainSend(async () => {
			this.assertWalletInputMutable(txid, index);
			const res = await this.wallet.freezeUtxo({ txid, vout: index });
			if (res.isErr())
				throw new BeignetError(
					BeignetErrorCode.INVALID_PARAMS,
					res.error.message
				);
			return { frozen: `${txid}:${index}` };
		});
	}

	/** Unfreeze a previously frozen UTXO. */
	async unfreezeUtxo(
		txid: TxidHex,
		index: number
	): Promise<{ unfrozen: string }> {
		this._validateTxid(txid);
		return this._runOnchainSend(async () => {
			this.assertWalletInputMutable(txid, index);
			const coin = txid.toLowerCase();
			if (this._fundingProvider?.claimCoins().has(`${coin}:${index}`))
				throw new BeignetError(
					BeignetErrorCode.INVALID_PARAMS,
					'Input is kept for claims on the chain until its asset host needs it no more'
				);
			const res = await this.wallet.unfreezeUtxo({ txid, vout: index });
			if (res.isErr())
				throw new BeignetError(
					BeignetErrorCode.INVALID_PARAMS,
					res.error.message
				);
			// What a funding, a splice or a swap still needs is for no other one.
			if (!this.node?.['coinsOwed'](true).has(`${coin}:${index}`))
				this._fundingProvider?.forgetPledge(coin, index);
			return { unfrozen: `${txid}:${index}` };
		});
	}

	/** Set (or clear with an empty label) a user label for an address. */
	async setAddressLabel(
		address: string,
		label: string
	): Promise<{ address: string; label: string }> {
		const res = await this.wallet.setAddressLabel(address, label);
		if (res.isErr()) {
			throw new BeignetError(
				BeignetErrorCode.INVALID_PARAMS,
				res.error.message
			);
		}
		return { address, label };
	}

	/** All user address labels keyed by address. */
	listAddressLabels(): Record<string, string> {
		return this.wallet.listAddressLabels();
	}

	/** BIP 380 output descriptors for the wallet (no private keys, ever). */
	exportDescriptors(): DescriptorsInfo {
		const res = this.wallet.exportDescriptors();
		if (res.isErr()) {
			throw new BeignetError('DESCRIPTOR_EXPORT_FAILED', res.error.message);
		}
		return res.value;
	}

	async getFeeEstimates(): Promise<IOnchainFees> {
		try {
			return await this.wallet.fetchFeeEstimates();
		} catch (e) {
			throw new BeignetError(
				'FEE_ESTIMATE_FAILED',
				e instanceof Error ? e.message : String(e)
			);
		}
	}

	validateAddress(address: string): boolean {
		return this.wallet.validateAddress(address);
	}

	getWallet(): Wallet {
		return this.wallet;
	}

	// ─────────────── Peers ───────────────

	async connectPeer(
		pubkey: string,
		host?: string,
		port?: number,
		transport?: IPeerTransportOptions
	): Promise<PeerInfo> {
		return this.connectPeerWithin(
			pubkey,
			host,
			port,
			transport,
			this._connectTimeoutMs
		);
	}

	/**
	 * `connectPeer` under a caller's own deadline. A steered receive passes
	 * what its budget allows for this one dial; the public method passes the
	 * node's connect timeout. `learned` marks an address the operator did not
	 * choose (see the node's learnedAddressDials).
	 */
	private async connectPeerWithin(
		pubkey: string,
		host: string | undefined,
		port: number | undefined,
		transport: IPeerTransportOptions | undefined,
		timeoutMs: number,
		learned = false
	): Promise<PeerInfo> {
		// listPeers reports the lowercase key the node registers the peer under.
		pubkey = normalizeHexPubkey(pubkey);
		// Where we are dialing, for error messages: explicit host:port, or the
		// gossip/DNS resolution the library performs when both are omitted.
		const target =
			transport?.type === 'ws' && transport.url !== undefined
				? transport.url
				: host !== undefined && port !== undefined
				? `${host}:${port}`
				: 'resolved address (gossip graph / DNS bootstrap)';
		let timer: ReturnType<typeof setTimeout> | undefined;
		const connectPromise = this.node.connectPeer(
			pubkey,
			host,
			port,
			transport,
			learned ? { learned: true } : undefined
		);
		const timeoutPromise = new Promise<never>((_, reject) => {
			timer = setTimeout(
				() =>
					reject(
						new BeignetError(
							'CONNECT_TIMEOUT',
							`connectPeer timed out after ${timeoutMs}ms (is ${target} the peer's P2P address?)`
						)
					),
				timeoutMs
			);
		});
		try {
			await Promise.race([connectPromise, timeoutPromise]);
		} catch (err) {
			if (err instanceof BeignetError) throw err;
			// A malformed pubkey or an unpaired host/port is the caller's own
			// request, not a dial that failed: CONNECT_FAILED answers 502 and
			// tells an agent to retry something that can never succeed.
			if (err instanceof InvalidRequestError) {
				throw new BeignetError(BeignetErrorCode.INVALID_PARAMS, err.message);
			}
			// Wrap raw transport/handshake failures so callers get a clean error
			// instead of an uncaught socket exception. A mid-handshake close almost
			// always means a wrong node pubkey or a non-LN address/port.
			throw new BeignetError(
				'CONNECT_FAILED',
				`Failed to connect to ${pubkey.slice(0, 16)}…@${target}: ${
					(err as Error).message
				}`
			);
		} finally {
			if (timer) clearTimeout(timer);
		}
		// When the library resolved the address, report the one it connected to.
		const connected = this.node.listPeers().find((p) => p.pubkey === pubkey);
		return {
			pubkey,
			host: host ?? connected?.host ?? '',
			port: port ?? connected?.port ?? 0,
			state: 'connected',
			...(connected?.transport ? { transport: connected.transport } : {}),
			...(connected?.iroh ? { iroh: connected.iroh } : {})
		};
	}

	disconnectPeer(pubkey: string): void {
		this.node.disconnectPeer(pubkey);
	}

	listPeers(): PeerInfo[] {
		return this.node.listPeers().map((p) => ({
			pubkey: p.pubkey,
			host: p.host,
			port: p.port,
			state: p.state as import('./types').PeerState,
			...(p.transport ? { transport: p.transport } : {}),
			...(p.iroh ? { iroh: p.iroh } : {}),
			...(p.porch ? { porch: { relay: p.porch.relay, link: p.porch.tag } } : {})
		}));
	}

	/**
	 * The address this node last dialed a peer at, if it ever did, in this run
	 * or an earlier one (the last successful dial is persisted), and the
	 * transport it used. A peer that only ever connected inbound has none:
	 * `listPeers` then shows the far end of its socket, whose port is
	 * ephemeral, so this is what to consult for an address others can dial.
	 */
	getPeerAddress(
		pubkey: string
	): Pick<PeerInfo, 'host' | 'port' | 'transport'> | undefined {
		const addr = this.node.getPeerAddress(pubkey);
		if (!addr) return undefined;
		return {
			host: addr.host,
			port: addr.port,
			...(addr.transport ? { transport: addr.transport.type } : {})
		};
	}

	/**
	 * Start a p2p gossip sync with one peer, logging rather than throwing on
	 * failure. The automatic connect-time path routes through here, deferred
	 * behind _initialGossipPrime while the boot RGS attempt is in flight.
	 */
	private startGossipSync(pubkey: string): void {
		try {
			this.node.initiateGossipSync(pubkey);
		} catch (err) {
			this.log('warn', 'Gossip sync failed to start', {
				pubkey,
				error: err instanceof Error ? err.message : String(err)
			});
		}
	}

	/**
	 * Request a gossip graph sync. Pass a peer pubkey to sync from that peer, or
	 * omit to sync from all connected peers. Populates the network graph so the
	 * node can route multi-hop payments to destinations beyond its direct peers.
	 * Returns the pubkeys synced from. Explicit calls bypass the boot-time RGS
	 * deferral that gates the automatic connect-time sync.
	 */
	syncGossip(pubkey?: string): string[] {
		const peers = pubkey
			? [pubkey]
			: this.node.listPeers().map((p) => p.pubkey);
		const synced: string[] = [];
		for (const pk of peers) {
			try {
				this.node.initiateGossipSync(pk);
				synced.push(pk);
			} catch (err) {
				this.log('warn', 'Gossip sync failed', {
					pubkey: pk,
					error: err instanceof Error ? err.message : String(err)
				});
			}
		}
		if (synced.length > 0) this._lastGraphSyncAt = Date.now();
		return synced;
	}

	/**
	 * Download and apply a Rapid Gossip Sync snapshot, populating the network
	 * graph for multi-hop routing (a few MB over HTTPS). RGS snapshots are
	 * mainnet-only; on other networks this is a no-op. Returns ingestion counts.
	 * Single-flight: a call while a sync is in flight (the boot sync, say)
	 * joins it instead of downloading and applying the graph again. The
	 * snapshot is applied cooperatively, so the event loop keeps turning
	 * while it lands.
	 */
	syncRapidGossip(): Promise<{
		channelsAdded: number;
		updatesApplied: number;
	} | null> {
		if (this._rapidGossipSync) return this._rapidGossipSync;
		const run = this.runRapidGossipSync();
		this._rapidGossipSync = run;
		const clear = (): void => {
			if (this._rapidGossipSync === run) this._rapidGossipSync = null;
		};
		void run.then(clear, clear);
		return run;
	}

	private async runRapidGossipSync(): Promise<{
		channelsAdded: number;
		updatesApplied: number;
	} | null> {
		if (this.networkName !== 'mainnet') {
			this.log('warn', 'Rapid gossip sync is only available on mainnet', {});
			return null;
		}
		const url = this.rapidGossipSyncUrl ?? DEFAULT_RGS_URL;
		this.log('info', 'Rapid gossip sync: downloading snapshot', { url });
		const downloadStart = Date.now();
		const data = await fetchRapidGossipSnapshot(url);
		const downloadMs = Date.now() - downloadStart;
		// Shut down mid-download: applying the graph would only hold up teardown.
		if (this.destroyed) throw new RapidGossipCancelledError();
		// A deferred restore of the stored map lands first, as an inline one
		// did inside create(); the import would wait for it anyway, and its
		// time is not the import's.
		if (this.isGraphRestoring()) await this.whenGraphRestored();
		if (this.destroyed) throw new RapidGossipCancelledError();
		let slices = 0;
		let busyMs = 0;
		const applyStart = Date.now();
		const result = await this.node.loadRapidGossipSnapshotAsync(data, {
			cancelled: () => this.destroyed,
			onSlice: (ms) => {
				slices++;
				busyMs += ms;
			}
		});
		const applyMs = Date.now() - applyStart;
		this._lastGraphSyncAt = Date.now();
		this.log('info', 'Rapid gossip sync complete', {
			channelsAdded: result.channelsAdded,
			updatesApplied: result.updatesApplied,
			nodes: result.nodeCount,
			downloadMs,
			applyMs,
			busyMs,
			slices
		});
		// applyMs is wall time from start to finish; busyMs is the part spent
		// applying, in `slices` turns of the event loop.
		this.emit('gossip:synced', {
			channelsAdded: result.channelsAdded,
			updatesApplied: result.updatesApplied,
			downloadMs,
			applyMs,
			busyMs,
			slices
		});
		return {
			channelsAdded: result.channelsAdded,
			updatesApplied: result.updatesApplied
		};
	}

	// ─────────────── Channels ───────────────

	/**
	 * Open a channel to a connected peer, funded from the on-chain wallet.
	 * Returns once the open is under way, before the peer accepts it.
	 */
	openChannel(
		pubkey: string,
		amountSats: number,
		opts?: IOpenChannelOptions
	): ChannelInfo;
	/**
	 * @deprecated Pass an {@link IOpenChannelOptions} object after
	 * amountSats. Removed in the next major release.
	 */
	openChannel(
		pubkey: string,
		amountSats: number,
		pushSats?: number,
		satsPerVbyte?: number,
		max?: boolean,
		trusted?: boolean
	): ChannelInfo;
	openChannel(
		pubkey: string,
		amountSats: number,
		opts?: IOpenChannelOptions | number,
		satsPerVbyte?: number,
		max?: boolean,
		trusted?: boolean
	): ChannelInfo {
		const options = openChannelOptions(opts, { satsPerVbyte, max, trusted });
		return this._openChannel(pubkey, amountSats, options);
	}

	private _openChannel(
		pubkey: string,
		amountSats: number,
		{
			pushSats,
			satsPerVbyte,
			max = false,
			trusted = false,
			announce
		}: IOpenChannelOptions
	): ChannelInfo {
		requireOpenAmounts(amountSats, pushSats);
		const fundingSatoshis = BigInt(amountSats);
		const pushMsat =
			pushSats !== undefined ? BigInt(pushSats) * 1000n : undefined;
		const channel = fundingOrRefuse(() =>
			this.node.openChannel(
				pubkey,
				fundingSatoshis,
				pushMsat,
				satsPerVbyte,
				max,
				trusted,
				announce
			)
		);
		const state = channel.getFullState();
		const balances = channel.getBalances();
		const channelId = state.channelId || state.temporaryChannelId;
		this.refreshStaticChannelBackup();
		return {
			channelId: channelId.toString('hex'),
			kind: state.commitmentProfile ? 'final' : 'ordinary',
			peerPubkey: pubkey,
			state: state.state as import('./types').ChannelStateString,
			localBalanceSats: Number(balances.localMsat / 1000n),
			remoteBalanceSats: Number(balances.remoteMsat / 1000n),
			// From the channel state, not the caller's amountSats: a max open
			// toward a dual-fund peer commits the engine's own quote, which is
			// what the channel is actually funded at.
			capacitySats: Number(state.fundingSatoshis),
			isAnchor: isAnchorChannel(state.channelType)
		};
	}

	async openChannelAndWait(
		pubkey: string,
		amountSats: number,
		opts?: { pushSats?: number; timeoutMs?: number; announce?: boolean }
	): Promise<ChannelInfo> {
		const info = this.openChannel(pubkey, amountSats, {
			pushSats: opts?.pushSats,
			announce: opts?.announce
		});
		await this.waitForChannelReady(info.channelId, opts?.timeoutMs ?? 120_000);
		// Refresh channel info after it's ready
		const updated = this.getChannel(info.channelId);
		return updated || info;
	}

	async connectAndOpenChannel(
		pubkey: string,
		host: string,
		port: number,
		amountSats: number,
		opts?: {
			pushSats?: number;
			satsPerVbyte?: number;
			max?: boolean;
			trusted?: boolean;
			announce?: boolean;
		}
	): Promise<ChannelInfo> {
		await this.connectPeer(pubkey, host, port);
		// A trusted open requires the peer in the trusted set; the caller asking
		// for a trusted open IS the trust declaration, so register it here.
		if (opts?.trusted) {
			this.node.addTrustedPeer(pubkey);
		}
		return this.openChannel(pubkey, amountSats, {
			pushSats: opts?.pushSats,
			satsPerVbyte: opts?.satsPerVbyte,
			max: opts?.max,
			trusted: opts?.trusted,
			announce: opts?.announce
		});
	}

	async ensureMinimumChannels(
		count: number,
		satsPerChannel: number,
		_opts?: { timeoutMs?: number }
	): Promise<ChannelInfo[]> {
		// The peers suggested come from the graph, so all of it first.
		if (this.isGraphRestoring()) await this.whenGraphRestored();
		// Check existing ready channels. The minimum is of channels to pay
		// and be paid over: an asset channel carries no ordinary payment, so
		// it is not one of them.
		const existing = this.getReadyChannels().filter((ch) => !ch.auxiliary);
		if (existing.length >= count) return existing;

		const needed = count - existing.length;
		// Request extra suggestions to account for connection failures
		const suggestions = this.getChannelSuggestions(needed * 2);

		if (suggestions.length === 0) {
			return existing;
		}

		const graph = this.node.getGraph();

		// Open channels to suggested peers (in parallel)
		const opened: ChannelInfo[] = [...existing];
		const openPromises: Promise<void>[] = [];
		let openedCount = 0;

		for (let i = 0; i < suggestions.length && openedCount < needed; i++) {
			const suggestion = suggestions[i];
			openedCount++;
			const promise = (async (): Promise<void> => {
				try {
					// Look up address from gossip graph. Dialing requires a
					// signature-verified announcement; a deferred one is
					// resolved by this read (issue #443).
					const addrs = graph.getVerifiedNodeAnnouncement(
						Buffer.from(suggestion.nodeId, 'hex')
					)?.addresses;
					if (addrs && addrs.length > 0) {
						const addr =
							addrs.find((a) => a.type === 1 || a.type === 2) || addrs[0];
						try {
							// A graph address: the suggested node chose it.
							await this.connectPeerWithin(
								suggestion.nodeId,
								addr.host,
								addr.port,
								undefined,
								this._connectTimeoutMs,
								true
							);
						} catch {
							// May already be connected — continue
						}
					} else {
						// No address available — skip this suggestion
						return;
					}
					const ch = this.openChannel(suggestion.nodeId, satsPerChannel);
					opened.push(ch);
				} catch {
					// Skip failed opens
				}
			})();
			openPromises.push(promise);
		}

		await Promise.all(openPromises);
		return opened;
	}

	async closeQuote(
		channelId: ChannelIdHex,
		address?: string,
		acceptStaleStateRisk = false
	): Promise<ReturnType<LightningNode['closeQuote']>> {
		const idBuf = requireChannelIdHex(channelId);
		const script = this._decodeSpliceDestination(address);
		if (!this.node.getChannel(idBuf))
			throw new BeignetError(
				BeignetErrorCode.CHANNEL_NOT_FOUND,
				`Channel not found: ${channelId}`
			);
		const destination = script ?? (await this.cooperativeCloseDestination());
		try {
			return this.node.closeQuote(idBuf, destination, acceptStaleStateRisk);
		} catch (error) {
			throw new BeignetError('CLOSE_UNAVAILABLE', (error as Error).message);
		}
	}

	async closeChannel(
		channelId: ChannelIdHex,
		// Required for a capsule-restored channel, whose balances nothing can
		// prove current: a mutual close signs the allocation this row carries,
		// and a stale one is peer-favourable by construction (issue #469).
		acceptStaleStateRisk = false,
		address?: string
	): Promise<{ ok: boolean; error?: string; code?: ChannelErrorCode }> {
		// Validated the way forceCloseChannel already validates: Buffer.from
		// truncates at the first non-hex pair, so a caller's spelling is not an
		// identity and a malformed id would silently address some other channel
		// (issue #463/#469).
		const idBuf = requireChannelIdHex(channelId);
		const destination = this._decodeSpliceDestination(address);
		// An unknown channel is the caller's mistake, not a node fault. It used
		// to fall through to the engine and come back as CLOSE_FAILED, which
		// has no status entry and therefore shipped as a retryable 500 with
		// "Channel not found" in the body (issue #474).
		if (!this.node.getChannel(idBuf)) {
			throw new BeignetError(
				BeignetErrorCode.CHANNEL_NOT_FOUND,
				`Channel not found: ${idBuf.toString('hex')}`
			);
		}
		const scriptPubkey =
			destination ?? (await this.cooperativeCloseDestination());
		let externalSpendSats: number | undefined;
		if (destination) {
			let quote: ReturnType<LightningNode['closeQuote']>;
			try {
				quote = this.node.closeQuote(idBuf, destination, acceptStaleStateRisk);
			} catch (error) {
				throw new BeignetError('CLOSE_UNAVAILABLE', (error as Error).message);
			}
			externalSpendSats = quote.amountSats + quote.feeSats;
			this._checkMaxPayment(externalSpendSats);
			this._checkSpendLimit(externalSpendSats);
		}
		const result = this.node.closeChannel(
			idBuf,
			scriptPubkey,
			acceptStaleStateRisk,
			destination !== undefined
		);
		if (result.ok && externalSpendSats !== undefined)
			this._recordSpend(externalSpendSats, 'onchain');
		return result;
	}

	private async cooperativeCloseDestination(): Promise<Buffer> {
		// Pay the cooperative-close output to an address the on-chain wallet
		// actually scans (issue #542, LFBW port #532 workstream 1C). The old
		// funding-key script was invisible to the wallet: the payout sat
		// confirmed on-chain while the balance read zero until
		// recoverFallbackFunds swept it, a second transaction and fee. The
		// chain: the next unused CHANGE address (BOUNDED, because the lookup
		// can enter an Electrum handshake with no timeout of its own and the
		// close must reach the engine regardless), then the sweep script
		// resolved at startup (also on the change chain), then the
		// funding-key P2WPKH that recoverFallbackFunds can still rescue. The
		// change chain, never the receive chain (issue #1064): the next
		// unused receive address is the one most recently handed out to a
		// payer by getNewAddress / POST /address/new and not yet paid, so a
		// payout there read as that receive request being paid, while no
		// request or route ever hands out a change address. The offline leg
		// the force-close startup resolution uses (the stored change address;
		// receive index 0 before issue #1064) is deliberately NOT in this
		// chain: index 0 could sit outside the 20-address scan window behind
		// the current index with nothing to rescue it, which would recreate
		// the invisible payout this change removes (issue #542 review), and
		// the startup script already covers an Electrum outage at close
		// time. Every leg is derived locally from our own keys, so the chain
		// always terminates in a script we control.
		let scriptPubkey = await this.boundedCurrentWalletAddressScript();
		if (!scriptPubkey) scriptPubkey = this.sweepDestinationScript;
		if (!scriptPubkey) {
			const bitcoin = require('bitcoinjs-lib');
			scriptPubkey = bitcoin.address.toOutputScript(
				this.node.getFundingAddress(),
				this.getBitcoinNetwork()
			) as Buffer;
		}
		return scriptPubkey!;
	}

	/**
	 * The close path's wallet-address lookup, raced against
	 * _closeAddressLookupTimeoutMs so a non-settling Electrum handshake can
	 * never park the close before it reaches the engine.
	 */
	private async boundedCurrentWalletAddressScript(): Promise<
		Buffer | undefined
	> {
		return this.raceWithTimeout(
			this.resolveCurrentWalletAddressScript().catch(() => undefined),
			this._closeAddressLookupTimeoutMs
		);
	}

	// ─────────────── FFOR: offline receive (issue #729) ───────────────

	private fforChannelId(channelId: unknown): Buffer {
		const idBuf = requireChannelIdHex(channelId);
		if (!this.node.getChannel(idBuf)) {
			throw new BeignetError(
				BeignetErrorCode.CHANNEL_NOT_FOUND,
				`Channel not found: ${idBuf.toString('hex')}`
			);
		}
		return idBuf;
	}

	/** The JSON view of one epoch record, every bigint a string, every buffer hex. */
	private fforEpochView(
		channelIdHex: string,
		f: IFforEpochRecord
	): Record<string, unknown> {
		const K = f.params.maxPayments;
		const settledBit = (k: number): boolean =>
			f.settledBitmap !== null && bitmapGet(f.settledBitmap, k);
		// R: the invoice minted for each exposed slot, read back from the
		// invoice store so a host that lost the string can share it again
		// (issue #875). S never holds one.
		const invoices =
			f.role === 'R' ? this.node.fforSlotInvoices(channelIdHex) : [];
		let snapshotSeq: string | null = '0';
		if (f.syncSnapshotWire) {
			try {
				snapshotSeq = decodeFforSyncReplyMessage(
					f.syncSnapshotWire.subarray(2)
				).snapshotSeq.toString();
			} catch {
				snapshotSeq = null;
			}
		}
		const slots = Array.from({ length: K }, (_, i) => {
			const k = i + 1;
			let state: string;
			if (
				isFforConcurrentVersion(f.concurrentVersion) &&
				f.voucherOutcomes?.[i]?.outcome === 'fulfilled'
			) {
				state = 'redeemed';
			} else if (
				isFforConcurrentVersion(f.concurrentVersion) &&
				f.voucherOutcomes?.[i]?.outcome === 'cancelled'
			) {
				state = 'cancelled';
			} else if (f.role === 'S') {
				state =
					f.slotStates[i] === FforSlotState.SETTLED
						? 'settled'
						: f.slotStates[i] === FforSlotState.SETTLING
						? 'settling'
						: 'unused';
			} else if (f.knownPreimages[i] || settledBit(k)) {
				state = 'settled';
			} else if (f.settledBitmap !== null) {
				state = 'unsettled';
			} else if (f.exposedSlots[i]) {
				state = 'exposed';
			} else {
				state = 'unissued';
			}
			const bolt11 = invoices[i] ?? null;
			return {
				k,
				amountMsat: f.params.voucherAmountsMsat[i].toString(),
				paymentHash: f.paymentHashes[i]?.toString('hex') ?? null,
				state,
				...(bolt11 ? { bolt11 } : {})
			};
		});
		return {
			channelId: channelIdHex,
			role: f.role,
			state: FforState[f.state],
			epochId: f.epochId.toString('hex'),
			peerNodeId: f.remoteNodeId.toString('hex'),
			variant: f.params.variant,
			concurrent: isFforConcurrentVersion(f.concurrentVersion),
			...(f.concurrentVersion
				? { concurrentVersion: f.concurrentVersion }
				: {}),
			snapshotSeq,
			capabilityHold: f.capabilityHold === true,
			budgetMsat: f.params.budgetMsat.toString(),
			numSlots: K,
			hashChain: f.params.hashChain === true,
			witnessPeers: (f.params.witnessPeers ?? []).map((p) => p.toString('hex')),
			settlementDeadline: f.params.settlementDeadline,
			voucherExpiry: f.params.voucherExpiry,
			feeBaseMsat: f.params.feeBaseMsat,
			feeProportionalMillionths: f.params.feeProportionalMillionths,
			epochStartHeight: f.epochStartHeight,
			activationHash: f.hAct?.toString('hex') ?? null,
			slots,
			witnesses: f.witnesses.map((w) => ({
				witnessNodeId: w.witnessNodeId.toString('hex'),
				mailboxId: w.mailboxId.toString('hex'),
				retentionUntil: w.retentionUntil,
				acknowledged: w.ackedAt !== null
			})),
			settledBitmap: f.settledBitmap?.toString('hex') ?? null,
			abortReason: f.abortReason,
			activationMismatch: f.activationMismatch,
			closeSent: f.closeSent
		};
	}

	fforEpochs(role?: 'R' | 'S'): Record<string, unknown>[] {
		const out: Record<string, unknown>[] = [];
		for (const ch of this.node.getChannelManager().listChannels()) {
			const id = ch.getChannelId();
			if (!id) continue;
			const f = this.node.getFforEpoch(id.toString('hex'));
			if (!f || (role && f.role !== role)) continue;
			out.push(this.fforEpochView(id.toString('hex'), f));
		}
		return out;
	}

	fforConcurrentNegotiated(peer: string): boolean {
		return this.node.getChannelManager().peerNegotiatedFforConcurrent(peer);
	}

	fforSync(channelId: ChannelIdHex): Record<string, unknown> {
		const id = this.fforChannelId(channelId).toString('hex');
		const result = this.node.fforSync(id);
		if (!result.ok)
			throw new BeignetError('FFOR_REFUSED', result.error ?? 'sync refused');
		return this.fforEpoch(id);
	}

	fforEpoch(channelId: ChannelIdHex): Record<string, unknown> {
		const idBuf = this.fforChannelId(channelId);
		const f = this.node.getFforEpoch(idBuf.toString('hex'));
		if (!f) {
			throw new BeignetError(
				BeignetErrorCode.NOT_FOUND,
				'no FFOR epoch on this channel'
			);
		}
		return this.fforEpochView(idBuf.toString('hex'), f);
	}

	fforStartEpoch(body: {
		channelId?: ChannelIdHex;
		voucherAmountsMsat?: Array<string | number>;
		settlementDeadline?: number;
		voucherExpiry?: number;
		feeBaseMsat?: number;
		feeProportionalMillionths?: number;
		hashChain?: boolean;
		witnessPeers?: string[];
		concurrent?: boolean;
		concurrentVersion?: 1 | 2;
	}): Record<string, unknown> {
		const idBuf = this.fforChannelId(body.channelId);
		if (
			(body.concurrent !== undefined && typeof body.concurrent !== 'boolean') ||
			(body.concurrentVersion !== undefined &&
				(body.concurrent !== true ||
					(body.concurrentVersion !== 1 && body.concurrentVersion !== 2)))
		)
			throw new BeignetError(
				'INVALID_PARAMS',
				'concurrentVersion requires concurrent: true and version 1 or 2'
			);
		if (
			!Array.isArray(body.voucherAmountsMsat) ||
			body.voucherAmountsMsat.length === 0
		) {
			throw new BeignetError(
				'INVALID_PARAMS',
				'voucherAmountsMsat required: one amount per slot'
			);
		}
		const amounts = body.voucherAmountsMsat.map((a) => {
			try {
				const v = BigInt(a);
				if (v <= 0n) throw new Error('non-positive');
				return v;
			} catch {
				throw new BeignetError(
					'INVALID_PARAMS',
					`voucherAmountsMsat: ${String(a)} is not a positive integer`
				);
			}
		});
		for (const [name, v] of [
			['settlementDeadline', body.settlementDeadline],
			['voucherExpiry', body.voucherExpiry],
			['feeBaseMsat', body.feeBaseMsat],
			['feeProportionalMillionths', body.feeProportionalMillionths]
		] as const) {
			if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) {
				throw new BeignetError(
					'INVALID_PARAMS',
					`${name} must be a non-negative integer`
				);
			}
		}
		const witnessPeers = (body.witnessPeers ?? []).map((p) => {
			if (typeof p !== 'string' || !/^0[23][0-9a-fA-F]{64}$/.test(p)) {
				throw new BeignetError(
					'INVALID_PARAMS',
					'witnessPeers must be compressed node ids'
				);
			}
			return Buffer.from(p, 'hex');
		});
		const res = this.node.startFforEpoch(idBuf.toString('hex'), {
			voucherAmountsMsat: amounts,
			minPaymentMsat: amounts.reduce((m, a) => (a < m ? a : m), amounts[0]),
			settlementDeadline: body.settlementDeadline!,
			voucherExpiry: body.voucherExpiry!,
			feeBaseMsat: body.feeBaseMsat!,
			feeProportionalMillionths: body.feeProportionalMillionths!,
			...(body.hashChain === true ? { hashChain: true } : {}),
			...(body.concurrent === true
				? { concurrent: true, concurrentVersion: body.concurrentVersion ?? 2 }
				: {}),
			...(witnessPeers.length > 0 ? { witnessPeers } : {})
		});
		if (!res.ok) {
			throw new BeignetError('FFOR_REFUSED', res.error ?? 'epoch refused');
		}
		return this.fforEpoch(idBuf.toString('hex'));
	}

	fforCreateInvoice(body: {
		expirySecs?: number;
		channelId?: ChannelIdHex;
		k?: number;
		description?: string;
	}): Record<string, unknown> {
		requireBolt1String(body.description, 'description');
		const idBuf = this.fforChannelId(body.channelId);
		if (typeof body.k !== 'number' || !Number.isInteger(body.k) || body.k < 1) {
			throw new BeignetError('INVALID_PARAMS', 'k must be a positive integer');
		}
		try {
			const inv = this.node.createFforVoucherInvoice(
				idBuf.toString('hex'),
				body.k,
				body.description ?? 'FFOR voucher',
				body.expirySecs
			);
			const f = this.node.getFforEpoch(idBuf.toString('hex'));
			return {
				bolt11: inv.bolt11,
				paymentHash: inv.paymentHash.toString('hex'),
				k: body.k,
				amountMsat: f?.params.voucherAmountsMsat[body.k - 1]?.toString() ?? null
			};
		} catch (err) {
			throw new BeignetError('FFOR_REFUSED', (err as Error).message);
		}
	}

	fforCloseEpoch(channelId: ChannelIdHex): Record<string, unknown> {
		const idBuf = this.fforChannelId(channelId);
		const res = this.node.closeFforEpoch(idBuf.toString('hex'));
		if (!res.ok)
			throw new BeignetError('FFOR_REFUSED', res.error ?? 'close refused');
		return this.fforEpoch(idBuf.toString('hex'));
	}

	fforAbortEpoch(body: {
		channelId?: ChannelIdHex;
		reason?: number;
		text?: string;
	}): Record<string, unknown> {
		const idBuf = this.fforChannelId(body.channelId);
		const res = this.node.abortFforEpoch(
			idBuf.toString('hex'),
			typeof body.reason === 'number'
				? (body.reason as FforAbortReason)
				: FforAbortReason.OPERATOR,
			body.text ?? 'operator abort'
		);
		if (!res.ok)
			throw new BeignetError('FFOR_REFUSED', res.error ?? 'abort refused');
		return this.fforEpoch(idBuf.toString('hex'));
	}

	fforAddPreimage(body: {
		channelId?: ChannelIdHex;
		preimage?: string;
	}): Record<string, unknown> {
		const idBuf = this.fforChannelId(body.channelId);
		if (
			typeof body.preimage !== 'string' ||
			!/^[0-9a-fA-F]{64}$/.test(body.preimage)
		) {
			throw new BeignetError(
				'INVALID_PARAMS',
				'preimage must be 64 hex characters'
			);
		}
		const res = this.node.fforAddPreimage(
			idBuf.toString('hex'),
			Buffer.from(body.preimage, 'hex')
		);
		if (!res.ok)
			throw new BeignetError('FFOR_REFUSED', res.error ?? 'preimage refused');
		return this.fforEpoch(idBuf.toString('hex'));
	}

	async fforProvisionWitness(body: {
		channelId?: ChannelIdHex;
		witnessNodeId?: string;
		retentionUntil?: number;
		minReceipts?: number;
	}): Promise<Record<string, unknown>> {
		const idBuf = this.fforChannelId(body.channelId);
		if (
			typeof body.witnessNodeId !== 'string' ||
			!/^0[23][0-9a-fA-F]{64}$/.test(body.witnessNodeId)
		) {
			throw new BeignetError(
				'INVALID_PARAMS',
				'witnessNodeId must be a compressed node id'
			);
		}
		try {
			const r = await this.node.provisionFforWitness(
				idBuf.toString('hex'),
				body.witnessNodeId,
				{
					...(body.retentionUntil !== undefined
						? { retentionUntil: body.retentionUntil }
						: {}),
					...(body.minReceipts !== undefined
						? { minReceipts: body.minReceipts }
						: {})
				}
			);
			return {
				mailboxId: r.mailboxId.toString('hex'),
				retentionUntil: r.retentionUntil
			};
		} catch (err) {
			throw new BeignetError('FFOR_REFUSED', (err as Error).message);
		}
	}

	fforIssuerOffer(body: {
		issuerNodeId?: string;
		description?: string;
		amountMsat?: string | number;
		quantityMax?: number;
	}): Record<string, unknown> {
		if (
			typeof body.issuerNodeId !== 'string' ||
			!/^0[23][0-9a-fA-F]{64}$/.test(body.issuerNodeId)
		) {
			throw new BeignetError(
				'INVALID_PARAMS',
				'issuerNodeId must be a compressed node id'
			);
		}
		if (typeof body.description !== 'string' || body.description.length === 0) {
			throw new BeignetError('INVALID_PARAMS', 'description required');
		}
		const { offer, encoded } = this.node.createFforIssuerOffer(
			body.issuerNodeId,
			{
				description: body.description,
				...(body.amountMsat !== undefined
					? { amountMsat: BigInt(body.amountMsat) }
					: {}),
				...(body.quantityMax !== undefined
					? { quantityMax: BigInt(body.quantityMax) }
					: {})
			}
		);
		return { offerId: offer.offerId.toString('hex'), encoded };
	}

	async fforProvisionIssuer(body: {
		channelId?: ChannelIdHex;
		issuerNodeId?: string;
		offer?: string;
		witnessHops?: Array<{
			nodeId: string;
			shortChannelId: string;
			feeBaseMsat: number;
			feeProportionalMillionths: number;
			cltvExpiryDelta: number;
			htlcMinimumMsat?: string | number;
			htlcMaximumMsat?: string | number;
		}>;
		issueUntil?: number;
	}): Promise<Record<string, unknown>> {
		const idBuf = this.fforChannelId(body.channelId);
		if (
			typeof body.issuerNodeId !== 'string' ||
			!/^0[23][0-9a-fA-F]{64}$/.test(body.issuerNodeId)
		) {
			throw new BeignetError(
				'INVALID_PARAMS',
				'issuerNodeId must be a compressed node id'
			);
		}
		if (typeof body.offer !== 'string') {
			throw new BeignetError(
				'INVALID_PARAMS',
				'offer required: the encoded offer /ffor/issuer/offer returned'
			);
		}
		let offer: IOffer;
		try {
			offer = decodeOffer(body.offer);
		} catch (err) {
			throw new BeignetError(
				'INVALID_PARAMS',
				`offer: ${(err as Error).message}`
			);
		}
		const witnessHops = (body.witnessHops ?? []).map((h) => ({
			nodeId: Buffer.from(h.nodeId, 'hex'),
			shortChannelId: Buffer.from(h.shortChannelId, 'hex'),
			feeBaseMsat: h.feeBaseMsat,
			feeProportionalMillionths: h.feeProportionalMillionths,
			cltvExpiryDelta: h.cltvExpiryDelta,
			htlcMinimumMsat: BigInt(h.htlcMinimumMsat ?? 1),
			htlcMaximumMsat: BigInt(h.htlcMaximumMsat ?? 0)
		}));
		try {
			const r = await this.node.provisionFforIssuer(
				idBuf.toString('hex'),
				body.issuerNodeId,
				{
					offer,
					witnessHops,
					...(body.issueUntil !== undefined
						? { issueUntil: body.issueUntil }
						: {})
				}
			);
			return {
				mailboxId: r.mailboxId.toString('hex'),
				blindedNodeIds: r.blindedNodeIds.map((b) => b.toString('hex'))
			};
		} catch (err) {
			throw new BeignetError('FFOR_REFUSED', (err as Error).message);
		}
	}

	async fforRecover(body: {
		channelId?: ChannelIdHex;
		forceCloseIfUnreachable?: boolean;
		acceptStaleStateRisk?: boolean;
	}): Promise<Record<string, unknown>> {
		const idBuf = this.fforChannelId(body.channelId);
		// forceCloseIfUnreachable reaches the engine's force close directly,
		// so a channel held for either recency reason needs the acknowledgement
		// /channel/forceclose and /ffor/enforce demand (issue #908). Strict
		// boolean, the same rule those routes use. Refused before the witness
		// fetch: the operator asked for a close this node will not make
		// unacknowledged, and the fetch is repeatable. Only once an epoch of
		// ours exists, so a channel without one keeps its own refusal.
		if (
			body.forceCloseIfUnreachable === true &&
			this.node.getFforEpoch(idBuf.toString('hex'))?.role === 'R'
		) {
			this.requireForceCloseAcknowledgement(
				idBuf,
				body.acceptStaleStateRisk === true
			);
		}
		const r = await this.node
			.rescueFforEpoch(idBuf.toString('hex'), {
				forceCloseIfUnreachable: body.forceCloseIfUnreachable === true,
				acceptStaleStateRisk: body.acceptStaleStateRisk === true,
				destinationScript: this.fforDestinationScript()
			})
			.catch((err: unknown) => {
				if (err instanceof InvalidRequestError) {
					// The hold may have arrived during witness retrieval. Preserve
					// the same origin-specific refusal as the preflight check.
					this.requireForceCloseAcknowledgement(
						idBuf,
						body.acceptStaleStateRisk === true
					);
					throw new BeignetError('INVALID_PARAMS', err.message);
				}
				throw err;
			});
		// Same code as /channel/forceclose and /ffor/enforce: nothing was
		// broadcast, and the operator asked for a close.
		if (r.action === 'force-close-refused') {
			throw new BeignetError(
				BeignetErrorCode.FORCE_CLOSE_FAILED,
				r.error ?? 'Force close failed'
			);
		}
		return {
			action: r.action,
			preimagesKnown: r.preimagesKnown,
			witnesses: r.witnesses.map((w) => ({
				witnessNodeId: w.witnessNodeId.toString('hex'),
				ok: w.ok,
				error: w.error ?? null,
				credited: w.credited,
				records: w.records
			})),
			epoch: this.fforEpoch(idBuf.toString('hex'))
		};
	}

	async fforCloseWitnesses(
		channelId: ChannelIdHex
	): Promise<Record<string, unknown>[]> {
		const idBuf = this.fforChannelId(channelId);
		const f = this.node.getFforEpoch(idBuf.toString('hex'));
		if (!f || f.role !== 'R') {
			throw new BeignetError(
				BeignetErrorCode.NOT_FOUND,
				'no FFOR epoch of ours on this channel'
			);
		}
		// Section 9.6.6 sends this at ff_close_ack. A witness closed earlier
		// stops recording the book's later payments and its issuer stops
		// issuing, so an ACTIVE epoch would lose its receipts. A channel
		// closed on-chain takes no more payments and will never get the ack.
		const channelState = this.node.getChannel(idBuf)?.state;
		const closedOnChain =
			channelState === ChannelState.FORCE_CLOSED ||
			channelState === ChannelState.CLOSED;
		if (f.settledBitmap === null && !closedOnChain) {
			throw new BeignetError(
				'FFOR_REFUSED',
				'no ff_close_ack yet: close the epoch first'
			);
		}
		const closed = await this.node.closeFforWitnesses(idBuf.toString('hex'));
		return closed.map((w) => ({
			witnessNodeId: w.witnessNodeId.toString('hex'),
			ok: w.ok,
			held: w.held
		}));
	}

	async fforIssuedSlots(
		channelId: ChannelIdHex | undefined,
		issuerNodeId: string | undefined
	): Promise<Record<string, unknown>> {
		const idBuf = this.fforChannelId(channelId);
		if (
			typeof issuerNodeId !== 'string' ||
			!/^0[23][0-9a-fA-F]{64}$/.test(issuerNodeId)
		) {
			throw new BeignetError(
				'INVALID_PARAMS',
				'issuerNodeId must be a compressed node id'
			);
		}
		let status: IFforIssuerStatusResp;
		try {
			status = await this.node.fetchFforIssuerStatus(
				idBuf.toString('hex'),
				issuerNodeId.toLowerCase()
			);
		} catch (err) {
			throw new BeignetError('FFOR_REFUSED', (err as Error).message);
		}
		return {
			ok: status.ok,
			numSlots: status.numSlots,
			issued: status.issued.toString('hex'),
			slots: status.slots.map((s) => ({
				k: s.k,
				payerId: s.payerId.toString('hex'),
				metadataHash: s.metadataHash.toString('hex'),
				issuedUnixTime: Number(s.issuedUnixTime)
			})),
			error: status.error ?? null
		};
	}

	fforEnforce(
		channelId: ChannelIdHex,
		// The RECOVERY-PROTOCOL 5.6 acknowledgement forceCloseChannel asks
		// for on a capsule-restored channel (issue #469). This route publishes
		// the same commitment, so it takes the same flag and refuses without
		// it the same way; before issue #908 the refusal named a field the
		// route could not accept.
		acceptStaleStateRisk = false
	): Record<string, unknown> {
		const idBuf = this.fforChannelId(channelId);
		const f = this.node.getFforEpoch(idBuf.toString('hex'));
		if (!f || f.role !== 'R') {
			throw new BeignetError(
				BeignetErrorCode.NOT_FOUND,
				'no FFOR epoch of ours on this channel'
			);
		}
		return {
			...this.forceCloseChannel(idBuf.toString('hex'), acceptStaleStateRisk),
			preimagesKnown: f.knownPreimages.filter((p) => p !== null).length
		};
	}

	private fforDestinationScript(): Buffer {
		let destinationScript = this.sweepDestinationScript;
		if (!destinationScript) {
			const bitcoin = require('bitcoinjs-lib');
			destinationScript = bitcoin.address.toOutputScript(
				this.node.getFundingAddress(),
				this.getBitcoinNetwork()
			);
		}
		return destinationScript!;
	}

	fforWitnessStatus(): Record<string, unknown> {
		const service = this.node.getFforWitnessService();
		if (!service) return { enabled: false, mailboxes: [] };
		return {
			enabled: true,
			mailboxes: service.listMailboxes().map((m) => ({
				mailboxId: m.id,
				state: m.state,
				slots: m.entries.length,
				records: service.ledger.listRecords(m.id).length,
				retentionUntil: m.retentionUntil,
				provisionedAt: m.provisionedAt
			}))
		};
	}

	fforIssuerStatus(): Record<string, unknown> {
		const service = this.node.getFforIssuerService();
		if (!service) return { enabled: false, manifests: [] };
		return {
			enabled: true,
			manifests: service.ledger.listManifests().map((m) => ({
				mailboxId: m.id,
				offerId: m.offerIdHex,
				state: m.state,
				slots: m.numSlots,
				issued: service.issuedSlots(m.id),
				issueUntil: m.issueUntil
			}))
		};
	}

	forceCloseChannel(
		channelId: ChannelIdHex,
		// The labelled risk acknowledgement RECOVERY-PROTOCOL 5.6 asks for
		// (issues #469 and #907). Required for either recency hold, and on a
		// fenced or quarantined device (issue #1013): this node refuses to
		// broadcast such a commitment on its own initiative because the peer
		// may already hold a revocation for it, and an operator command is the
		// documented exit. It should be a decision, not a default, so the
		// route refuses without it and says why.
		acceptStaleStateRisk = false
	): {
		ok: boolean;
		error?: string;
		commitmentTxid?: TxidHex;
	} {
		// Validate before deciding anything from it. Buffer.from(x, 'hex')
		// truncates at the first non-hex pair and is case insensitive, so a
		// caller's spelling is not an identity: 'AB...' and 'ab...xyz' both
		// decode to the same channel while matching no canonical id, which
		// walked straight past the acknowledgement below.
		const idBuf = requireChannelIdHex(channelId);
		// Same reason closeChannel refuses one: an unknown channel is a caller
		// mistake, and FORCE_CLOSE_FAILED carries no status, so it shipped as a
		// 500 (issue #474). Checked before the acknowledgement so a typo is
		// answered as a typo rather than as a restore refusal.
		if (!this.node.getChannel(idBuf)) {
			throw new BeignetError(
				BeignetErrorCode.CHANNEL_NOT_FOUND,
				`Channel not found: ${idBuf.toString('hex')}`
			);
		}
		// Compare on the DECODED bytes, which is what the engine resolves.
		const canonicalId = idBuf.toString('hex');
		const finals = this._bootOpts?.finalTaprootWallet && this.sqlite();
		const unproven = finals && finalUnproven(finals, canonicalId);
		if (unproven && acceptStaleStateRisk !== true)
			throw new BeignetError('INVALID_PARAMS', MOVED_FORCE_CLOSE_REFUSAL);
		const row = this.node
			.getRecoveryStatus()
			.channels.find((c) => c.channelId === canonicalId);
		// Before the acknowledgement, and regardless of it (issues #905 and
		// #915): the holds below describe a risk the operator may accept, but
		// this row's peer has PROVEN it holds the revocation for the stored
		// commitment, so the risk is a certainty and there is nothing left to
		// accept. The engine refuses too; this names the reason under its own
		// code so a client does not read it as a missing flag.
		if (row?.restoreRevokedRisk === true) {
			throw new BeignetError(
				BeignetErrorCode.FORCE_CLOSE_REVOKED,
				"This channel's peer has shown, in channel_reestablish, that it " +
					'already holds the revocation for the stored commitment. Force ' +
					'closing would publish a revoked commitment and the whole channel ' +
					'balance would be lost to the justice path. There is no risk to ' +
					'accept, so acceptStaleStateRisk does not apply: wait for the ' +
					'peer to force close, or for its retransmission to bring this ' +
					'channel level again.'
			);
		}
		this.requireForceCloseAcknowledgement(idBuf, acceptStaleStateRisk);
		// Sweep recovered funds into the wallet-owned address (tracked + spendable)
		// when available; fall back to the LN funding address otherwise.
		let destinationScript = this.sweepDestinationScript;
		if (!destinationScript) {
			const bitcoin = require('bitcoinjs-lib');
			destinationScript = bitcoin.address.toOutputScript(
				this.node.getFundingAddress(),
				this.getBitcoinNetwork()
			);
		}
		if (!unproven)
			return this.node.forceCloseChannel(idBuf, destinationScript!);
		// The word is for this one close: where it is refused, the channel waits
		// for its peer as before.
		finals.proveFinalChannel(canonicalId);
		let asked = false;
		try {
			const result = this.node.forceCloseChannel(idBuf, destinationScript!);
			asked = result.ok;
			return result;
		} finally {
			if (!asked) finals.saveMetadata(finalUnprovenKey(canonicalId), '1');
		}
	}

	/**
	 * Read both recency holds from the channel that the engine will close.
	 * The force-close routes and enforcement event share this snapshot so
	 * a reestablish hold gets the same acknowledgement as a capsule hold.
	 */
	private recencyHold(channelId: Buffer): IRecencyHold {
		const state:
			| {
					restoreRecencyUnproven?: boolean;
					reestablishRecencyUnproven?: boolean;
					reestablishSecretMissing?: boolean;
			  }
			| undefined = this.node
			.getChannelManager()
			.getChannel(channelId)
			?.getFullState();
		return {
			...(state?.restoreRecencyUnproven === true
				? { restoreRecencyUnproven: true as const }
				: {}),
			...(state?.reestablishRecencyUnproven === true
				? { reestablishRecencyUnproven: true as const }
				: {}),
			...(state?.reestablishSecretMissing === true
				? { reestablishSecretMissing: true as const }
				: {})
		};
	}

	private requireForceCloseAcknowledgement(
		channelId: Buffer,
		acceptStaleStateRisk: boolean
	): void {
		if (acceptStaleStateRisk === true) return;
		// Ahead of the per-channel holds: a takeover puts every channel at
		// risk at once, and no channel row records it.
		const ownership = this.node.getRecoveryOwnershipHold();
		if (ownership !== null) {
			throw new BeignetError(
				'INVALID_PARAMS',
				ownership === 'superseded'
					? SUPERSEDED_FORCE_CLOSE_REFUSAL
					: UNCONFIRMED_OWNER_FORCE_CLOSE_REFUSAL
			);
		}
		const hold = this.recencyHold(channelId);
		// One refusal per origin, in the engine's own precedence
		// (recencyHoldOrigin): the local fault first, because it is the only
		// one of the three that says this node's storage is damaged and a row
		// can carry it beside the capsule hold.
		if (hold.reestablishSecretMissing) {
			throw new BeignetError(
				'INVALID_PARAMS',
				SECRET_MISSING_FORCE_CLOSE_REFUSAL
			);
		}
		if (hold.restoreRecencyUnproven || hold.reestablishRecencyUnproven) {
			throw new BeignetError(
				'INVALID_PARAMS',
				hold.restoreRecencyUnproven
					? STALE_STATE_FORCE_CLOSE_REFUSAL
					: REESTABLISH_FORCE_CLOSE_REFUSAL
			);
		}
	}

	/**
	 * Rebroadcast the recorded close tx of a force-closed channel (or the
	 * stored mutual close of a CLOSED one). Only a channelId: the engine
	 * always rebuilds from the latest state, so no older commitment can be
	 * selected.
	 */
	async rebroadcastClose(channelId: ChannelIdHex): Promise<{
		ok: boolean;
		error?: string;
		txid?: TxidHex;
		broadcastOk?: boolean;
	}> {
		return this.node.rebroadcastClose(requireChannelIdHex(channelId));
	}

	/**
	 * This node's cached signature over the peer's commitment, as the file a
	 * held peer imports (issue #2248, d): the export of
	 * `channel export-earlier-signature`. Read only. The cache is replaced by
	 * every commitment_signed this node sends on the channel, so take it
	 * before this node signs again there, best with the daemon stopped
	 * (`--offline`). An unknown channel is CHANNEL_NOT_FOUND; the engine's
	 * refusals throw EARLIER_SIGNATURE_EXPORT_REFUSED with its text.
	 */
	exportEarlierSignature(channelId: ChannelIdHex): IEarlierSignatureExport {
		const result = this.node.exportEarlierSignature(
			requireChannelIdHex(channelId)
		);
		if (result.ok) return result.file;
		throw new BeignetError(
			result.code === 'CHANNEL_NOT_FOUND'
				? BeignetErrorCode.CHANNEL_NOT_FOUND
				: BeignetErrorCode.EARLIER_SIGNATURE_EXPORT_REFUSED,
			result.error
		);
	}

	/**
	 * Import the peer's export onto a channel held on a splice adopted
	 * before the earlier funding's record was kept (issue #2248, d), so its
	 * exit on the earlier funding opens: `channel import-earlier-signature`.
	 * `operator` carries the operator's own values (the earlier funding's
	 * satoshis, our offset in msat as a signed decimal string), never read
	 * from the file. An unknown channel is CHANNEL_NOT_FOUND; a node whose
	 * chain watcher did not start in this run, or whose restored funding
	 * watches were not read within the wait, is CHAIN_NOT_SYNCED; every
	 * other refusal is EARLIER_SIGNATURE_IMPORT_REFUSED with the engine's
	 * text. `redriven` is true when a close of this channel already on the
	 * dead splice is being moved onto the earlier funding.
	 */
	async importEarlierSignature(
		channelId: ChannelIdHex,
		file: unknown,
		operator?: IEarlierSignatureOperatorValues
	): Promise<{
		imported: true;
		exit: 'earlier-funding-close';
		localCommitmentNumber: string;
		redriven: boolean;
	}> {
		const result = await this.node.importEarlierSignature(
			requireChannelIdHex(channelId),
			file,
			operator
		);
		if (result.ok) {
			return {
				imported: true,
				exit: result.exit,
				localCommitmentNumber: result.localCommitmentNumber.toString(),
				redriven: result.redriven
			};
		}
		throw new BeignetError(
			result.code === 'CHANNEL_NOT_FOUND'
				? BeignetErrorCode.CHANNEL_NOT_FOUND
				: result.code === 'FUNDINGS_UNREAD'
				? BeignetErrorCode.CHAIN_NOT_SYNCED
				: BeignetErrorCode.EARLIER_SIGNATURE_IMPORT_REFUSED,
			result.error
		);
	}

	/**
	 * Start converting a generation 6 channel to its other type under the
	 * host's agreement `reference`, 1 to 64 bytes in hex (#2151 E1, A1.4).
	 * It resolves once the terms are sent. The checks run in the cancel's
	 * order: the id, the reference (INVALID_PARAMS), the channel
	 * (CHANNEL_NOT_FOUND), then the engine, whose refusals throw
	 * CONVERSION_START_REFUSED with its text. Any other engine error is
	 * rethrown as it is.
	 */
	async startConversion(
		channelId: ChannelIdHex,
		reference: string
	): Promise<IConversionStartResult> {
		const id = requireChannelIdHex(channelId);
		if (typeof reference !== 'string' || !CONVERSION_REFERENCE.test(reference))
			throw new BeignetError(
				BeignetErrorCode.INVALID_PARAMS,
				'reference must be 1 to 64 bytes in hex'
			);
		if (!this.node.getChannel(id))
			throw new BeignetError(
				BeignetErrorCode.CHANNEL_NOT_FOUND,
				`Channel not found: ${id.toString('hex')}`
			);
		try {
			return await this.node.startConversion(id, {
				reference: Buffer.from(reference, 'hex')
			});
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			if (isConversionRefusal(message, START_REFUSALS))
				throw new BeignetError(
					BeignetErrorCode.CONVERSION_START_REFUSED,
					message
				);
			throw err;
		}
	}

	/**
	 * Cancel the channel's released asset conversion (#2151 Step 6c1,
	 * section 10): the host signs this side's own double-spend of its
	 * reserved input, and both sides go back to the channel's old type once
	 * it is 6 blocks deep. A repeat answers the recorded cancel, repeated,
	 * and broadcasts it again; it never signs another. Without
	 * `satsPerVbyte` the node's conversion feerate estimate is the target,
	 * which the engine caps at 1,000 sat/vB; a `satsPerVbyte` above 1000 is
	 * INVALID_PARAMS. The engine's refusals throw CONVERSION_CANCEL_REFUSED
	 * with its text.
	 */
	async cancelConversion(
		channelId: ChannelIdHex,
		satsPerVbyte?: number
	): Promise<IConversionCancelResult> {
		const id = requireChannelIdHex(channelId);
		const option = conversionRateOption(satsPerVbyte);
		if (!this.node.getChannel(id))
			throw new BeignetError(
				BeignetErrorCode.CHANNEL_NOT_FOUND,
				`Channel not found: ${id.toString('hex')}`
			);
		try {
			return await this.node.cancelConversion(id, option);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			if (isConversionRefusal(message, CANCEL_REFUSALS))
				throw new BeignetError(
					BeignetErrorCode.CONVERSION_CANCEL_REFUSED,
					message
				);
			throw err;
		}
	}

	/**
	 * Raise the fee of the channel's released asset conversion with a child
	 * of this side's own candidate output (#2151 Step 6d, section 9): the
	 * fee payer's host signs it, so the candidate and the child together
	 * pay the target (CPFP). A repeat answers the recorded child, repeated,
	 * and broadcasts it again; it never signs another. Without
	 * `satsPerVbyte` the node's conversion feerate estimate is the target,
	 * which the engine caps at 1,000 sat/vB; a `satsPerVbyte` above 1000 is
	 * INVALID_PARAMS. The engine's refusals throw CONVERSION_BUMP_REFUSED
	 * with its text.
	 */
	async bumpConversion(
		channelId: ChannelIdHex,
		satsPerVbyte?: number
	): Promise<IConversionBumpResult> {
		const id = requireChannelIdHex(channelId);
		const option = conversionRateOption(satsPerVbyte);
		if (!this.node.getChannel(id))
			throw new BeignetError(
				BeignetErrorCode.CHANNEL_NOT_FOUND,
				`Channel not found: ${id.toString('hex')}`
			);
		try {
			return await this.node.bumpConversion(id, option);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			if (isConversionRefusal(message, BUMP_REFUSALS))
				throw new BeignetError(
					BeignetErrorCode.CONVERSION_BUMP_REFUSED,
					message
				);
			throw err;
		}
	}

	listChannels(): ChannelInfo[] {
		return this.node.listChannels().map((ch) => this.toChannelInfo(ch));
	}

	getChannel(channelId: ChannelIdHex): ChannelInfo | null {
		const ch = this.node.getChannel(requireChannelIdHex(channelId));
		if (!ch) return null;
		return this.toChannelInfo(ch);
	}

	getChannelHealth(
		channelId: ChannelIdHex
	): import('../lightning/node/types').IChannelHealth | null {
		return this.node.getChannelHealth(requireChannelIdHex(channelId));
	}

	getChannelDiagnostics(
		channelId: ChannelIdHex
	): Record<string, unknown> | null {
		const channelIdBuf = requireChannelIdHex(channelId);
		const channel = this.node.getChannelManager().getChannel(channelIdBuf);
		if (!channel) return null;

		const state = channel.getFullState();
		// Nothing clears preReestablishState when a marked channel closes, so
		// it names the earlier state only while the channel is still wrapped.
		const wrappedState =
			state.state === ChannelState.AWAITING_REESTABLISH
				? state.preReestablishState
				: null;
		// Mid-negotiation v2 channels are keyed by temporary id in the peer map
		// (see buildChannelInfo); fall back so diagnostics name the peer too.
		const peerPubkey =
			this.node.getChannelManager().getPeerForChannel(channelIdBuf) ||
			this.node
				.getChannelManager()
				.getPeerForChannel(channel.getTemporaryChannelId()) ||
			'';
		const isPeerConnected = this.listPeers().some(
			(p) => p.pubkey === peerPubkey
		);

		const scidAlias = channel.getScidAlias();
		const remoteScidAlias = channel.getRemoteScidAlias();
		const shortChannelId = channel.getShortChannelId();
		// Only SCIDs the remote will recognize (not our own alias)
		const effectiveScid = remoteScidAlias || shortChannelId;

		const issues: string[] = [];
		if (!isPeerConnected)
			issues.push(
				'PEER_DISCONNECTED: Channel partner not connected. They will mark the channel inactive.'
			);
		if (!effectiveScid)
			issues.push(
				'NO_USABLE_SCID: No SCID the remote peer recognizes. Need 6 confirmations for real SCID, or remote must send alias in channel_ready. Routing hints will be skipped — invoice will have no route.'
			);
		// Pay-during-splice (0.6.0): a channel paying through its splice is
		// fully usable — hints generate, payments flow — so it is not an issue.
		const acceptsNewThrough = channel.acceptsNewHtlcs(true);
		if (state.restoreRecencyUnproven === true)
			issues.push(
				'HELD_RESTORE: Channel was restored from a Recovery Capsule and its state has not been proven current, so it takes no new HTLCs. Routing hints will be skipped.'
			);
		if (state.reestablishRecencyUnproven === true)
			issues.push(
				'HELD_REESTABLISH: The peer claimed at channel_reestablish that this channel state is behind and showed no proof, so the channel is held and takes no new HTLCs. Routing hints will be skipped.'
			);
		if (state.reestablishSecretMissing === true)
			issues.push(
				'HELD_SECRET_MISSING: This node could not produce the per-commitment secret its own channel_reestablish owes this peer, so local storage is damaged or incomplete and the channel is held and takes no new HTLCs. Routing hints will be skipped. The store cannot recover the secret, so the exits are the peer closing or an acknowledged force close.'
			);
		if (state.restoreRevokedRisk === true)
			issues.push(
				'HELD_REVOKED: The peer proved at channel_reestablish that it already holds the revocation for this commitment, so the channel takes no new HTLCs and no force close of it is permitted, the acknowledged one included. Routing hints will be skipped. It clears when the peer retransmits and this channel levels.'
			);
		if (state.fundingUnaccounted === true)
			issues.push(
				'FUNDING_UNACCOUNTED: Neither mempool nor chain can account for the funding transaction, so the channel takes no new HTLCs. Routing hints will be skipped. Existing HTLCs still settle, and the quarantine lifts by itself if the funding reappears.'
			);
		if (
			state.state !== 'NORMAL' &&
			wrappedState !== 'NORMAL' &&
			!acceptsNewThrough
		) {
			issues.push(
				`NOT_NORMAL: Channel state is ${state.state} (pre-reestablish: ${
					wrappedState || 'none'
				}). Routing hints require a usable channel.`
			);
		}
		if (!state.announceChannel)
			issues.push(
				'PRIVATE_CHANNEL: Channel is private (not announced). Routing hints are required for payments.'
			);
		if (state.announceChannel && !state.announcementSigsSent)
			issues.push(
				'ANNOUNCEMENT_INCOMPLETE: Channel is public but announcement_signatures not yet sent.'
			);
		if (state.announceChannel && !state.announcementSigsReceived)
			issues.push(
				'ANNOUNCEMENT_INCOMPLETE: Channel is public but announcement_signatures not yet received from peer.'
			);
		if (state.remoteBalanceMsat === 0n)
			issues.push(
				'NO_INBOUND: Remote balance is 0. You cannot receive payments on this channel.'
			);

		return {
			channelId,
			peerPubkey,
			state: state.state,
			preReestablishState: wrappedState || null,
			isPeerConnected,
			announceChannel: state.announceChannel,
			announcementSigsSent: state.announcementSigsSent || false,
			announcementSigsReceived: state.announcementSigsReceived || false,
			scidAlias: scidAlias?.toString('hex') || null,
			remoteScidAlias: remoteScidAlias?.toString('hex') || null,
			shortChannelId: shortChannelId?.toString('hex') || null,
			effectiveScid: effectiveScid?.toString('hex') || null,
			// A held restore is NORMAL, so state alone said yes while the same
			// response reported HELD_RESTORE and said hints are skipped. The
			// hint is generated iff the channel will take a new HTLC, which is
			// the one predicate the hint builder itself consults (issue #469).
			willGenerateRoutingHint: !!effectiveScid && acceptsNewThrough,
			localBalanceSats: Number(state.localBalanceMsat / 1000n),
			remoteBalanceSats: Number(state.remoteBalanceMsat / 1000n),
			issues
		};
	}

	/**
	 * Relay the engine's node:error to the onError callback and to this
	 * emitter (SSE, webhooks), JSON-safe. The channel id rides as hex, as
	 * onError always did: without it a subscriber cannot tell which channel
	 * an error belongs to, so an error raised while a channel is being
	 * opened is indistinguishable from an unrelated one. txid and retained
	 * (issue #1062) ride whenever the engine set them, so a broadcast
	 * failure names its transaction and says whether the node is still
	 * re-sending it.
	 */
	private wireNodeErrorRelay(onError: BeignetNodeOptions['onError']): void {
		this.node.on('node:error', (err: ILightningError) => {
			if (err.code === 'IROH_RELAY_ONLY_VIOLATED') {
				// The endpoint closed itself and nothing rebinds it.
				this._irohBound = false;
				this._irohListenError = {
					port: 0,
					state: 'failed',
					message: err.message,
					errno: err.code
				};
			}
			const data: {
				code: string;
				message: string;
				timestamp: number;
				channelId?: string;
				txid?: string;
				retained?: boolean;
				channelErrorCode?: ChannelErrorCode;
			} = {
				code: err.code,
				message: err.message,
				timestamp: err.timestamp,
				channelId: err.channelId ? err.channelId.toString('hex') : undefined
			};
			if (err.txid !== undefined) data.txid = err.txid;
			if (err.retained !== undefined) data.retained = err.retained;
			if (err.channelErrorCode !== undefined) {
				data.channelErrorCode = err.channelErrorCode;
			}
			if (onError) onError(data);
			this.emit('node:error', data);
		});
	}

	private toChannelInfo(ch: {
		channelId: Buffer;
		peerPubkey: string;
		state: string;
		preReestablishState?: string;
		localBalanceMsat: bigint;
		spendableOutboundMsat?: bigint;
		remoteBalanceMsat: bigint;
		fundingSatoshis: bigint;
		channelType?: Buffer | null;
		fundingTxid?: string;
		fundingOutputIndex?: number;
		shortChannelId?: string;
		feeratePerKw?: number;
		htlcCount?: number;
		pendingSpliceLocalBalanceMsat?: bigint;
		pendingSpliceTxid?: string;
		previousFundingTxids?: string[];
		lockedFundingTxids?: string[];
		htlcUsable?: boolean;
		restoreRecencyUnproven?: boolean;
		reestablishRecencyUnproven?: boolean;
		reestablishSecretMissing?: boolean;
		restoreRevokedRisk?: boolean;
		kind?: ChannelKind;
		assetIds?: string[];
		auxiliary?: true;
		conversion?: IConversionStatus;
		exit?: import('../lightning/channel/final-exit-waits').IFinalExitWait;
		fundingUnreadSince?: number;
		localDataLoss?: true;
		spliceWait?: import('../lightning/channel/splice-look').ISpliceWait;
		fundingUnaccounted?: boolean;
		payThroughSplice?: boolean;
		revertedSplices?: Array<{
			spliceTxid: string;
			conflictTxid: string;
			revertedAt: number;
		}>;
		fundingConflict?: import('../lightning/node/types').IFundingConflictInfo;
		localReserveMsat?: bigint;
		localReserveWaived?: boolean;
		remoteReserveWaived?: boolean;
		isOpener?: boolean;
		remoteReserveMsat?: bigint;
		isPrivate?: boolean;
		feeBaseMsat?: number;
		feeProportionalMillionths?: number;
		cltvExpiryDelta?: number;
		htlcMinimumMsat?: bigint;
		htlcMaximumMsat?: bigint;
		closeStatus?: ICloseStatus;
	}): ChannelInfo {
		// Import ChannelStateString to satisfy the narrowed type
		type CS = import('./types').ChannelStateString;
		const peerPubkey =
			ch.peerPubkey ||
			this.node.getChannelManager().getPeerForChannel(ch.channelId) ||
			'';
		const info: ChannelInfo = {
			channelId: ch.channelId.toString('hex'),
			kind: ch.kind ?? (ch.auxiliary ? 'asset' : 'ordinary'),
			...(ch.assetIds && { assetIds: [...ch.assetIds] }),
			peerPubkey,
			state: ch.state as CS,
			localBalanceSats: Number(ch.localBalanceMsat / 1000n),
			maxSendableSats: Number((ch.spendableOutboundMsat ?? 0n) / 1000n),
			localReserveWaived: ch.localReserveWaived === true,
			remoteReserveWaived: ch.remoteReserveWaived === true,
			isOpener: ch.isOpener,
			localReserveSats: Number((ch.localReserveMsat ?? 0n) / 1000n),
			remoteReserveSats: Number((ch.remoteReserveMsat ?? 0n) / 1000n),
			remoteBalanceSats: Number(ch.remoteBalanceMsat / 1000n),
			capacitySats: Number(ch.fundingSatoshis),
			isAnchor: isAnchorChannel(ch.channelType ?? null)
		};
		if (ch.preReestablishState)
			info.preReestablishState = ch.preReestablishState as CS;
		// What the connected peer's init negotiated, read rather than guessed:
		// a client deciding whether to offer splice controls has no other way
		// to know, and reconstructing feature bits client-side is exactly the
		// kind of daemon arithmetic the UI is not supposed to redo. Omitted
		// when there is no init to read (peer disconnected), which a client
		// should treat as "offer it and let the daemon answer".
		if (peerPubkey) {
			const splice = this.node.peerSupportsSplicing(peerPubkey);
			if (splice !== null) info.peerSupportsSplicing = splice;
		}
		if (ch.fundingTxid) {
			info.fundingTxid = ch.fundingTxid;
			if (ch.fundingOutputIndex !== undefined) {
				info.fundingOutputIndex = ch.fundingOutputIndex;
			}
		}
		if (ch.shortChannelId) info.shortChannelId = ch.shortChannelId;
		if (ch.feeratePerKw !== undefined) info.feeratePerKw = ch.feeratePerKw;
		if (ch.htlcCount !== undefined) info.htlcCount = ch.htlcCount;
		if (ch.pendingSpliceLocalBalanceMsat !== undefined)
			info.pendingSpliceLocalBalanceSats = Number(
				ch.pendingSpliceLocalBalanceMsat / 1000n
			);
		// The splice txid and the retired fundings (issue #1060): a wallet
		// matches its own deposits against them, so a channel's splice is
		// not shown as a send. Already display order from the node layer.
		if (ch.pendingSpliceTxid !== undefined)
			info.pendingSpliceTxid = ch.pendingSpliceTxid;
		if (ch.previousFundingTxids && ch.previousFundingTxids.length > 0)
			info.previousFundingTxids = [...ch.previousFundingTxids];
		// What a wallet counts a funding as locked from once the channel has
		// closed or its peer is away (issue #1899). Display order already.
		if (ch.lockedFundingTxids && ch.lockedFundingTxids.length > 0)
			info.lockedFundingTxids = [...ch.lockedFundingTxids];
		// The dashboard's Send gating reads these off the wire; dropping them
		// here re-parked every mid-splice channel in the UI while the daemon
		// happily paid through the window.
		if (ch.htlcUsable !== undefined) info.htlcUsable = ch.htlcUsable;
		const ffor = this.node.getFforEpoch(info.channelId);
		if (ffor) {
			const unresolved =
				ffor.state === FforState.CLOSED ||
				(ffor.state === FforState.ABORTED && !ffor.paymentHashes.length)
					? []
					: ffor.params.voucherAmountsMsat.filter(
							(_amount, index) => !ffor.voucherOutcomes?.[index]
					  );
			const reserved =
				ffor.role === 'R'
					? unresolved.reduce((total, amount) => total + amount, 0n)
					: 0n;
			info.ffor = {
				state: FforState[ffor.state],
				concurrent: isFforConcurrentVersion(ffor.concurrentVersion),
				...(ffor.concurrentVersion
					? { concurrentVersion: ffor.concurrentVersion }
					: {}),
				reservedInboundSats: Number(reserved / 1000n),
				unresolvedSlots: unresolved.length
			};
		}
		if (ch.restoreRecencyUnproven)
			info.restoreRecencyUnproven = ch.restoreRecencyUnproven;
		if (ch.reestablishRecencyUnproven)
			info.reestablishRecencyUnproven = ch.reestablishRecencyUnproven;
		if (ch.reestablishSecretMissing)
			info.reestablishSecretMissing = ch.reestablishSecretMissing;
		if (ch.restoreRevokedRisk) info.restoreRevokedRisk = ch.restoreRevokedRisk;
		// An asset channel says so, and no other row has the key.
		if (ch.auxiliary) info.auxiliary = true;
		// #2151 E1b (B1): the engine's status, every field a JSON primitive.
		if (ch.conversion) info.conversion = { ...ch.conversion };
		if (ch.exit) info.exit = { ...ch.exit };
		if (ch.fundingUnreadSince !== undefined)
			info.fundingUnreadSince = ch.fundingUnreadSince;
		if (ch.localDataLoss) info.localDataLoss = ch.localDataLoss;
		if (ch.spliceWait) info.spliceWait = { ...ch.spliceWait };
		if (ch.fundingUnaccounted) info.fundingUnaccounted = ch.fundingUnaccounted;
		if (ch.payThroughSplice !== undefined)
			info.payThroughSplice = ch.payThroughSplice;
		// Splices reverted on a confirmed input conflict (issue #760).
		if (ch.revertedSplices?.length) {
			info.revertedSplices = ch.revertedSplices.map((r) => ({ ...r }));
		}
		// Held on an adopted splice that can never confirm (issue #2248).
		if (ch.fundingConflict) info.fundingConflict = { ...ch.fundingConflict };
		if (ch.isPrivate !== undefined) info.isPrivate = ch.isPrivate;
		if (ch.feeBaseMsat !== undefined) info.feeBaseMsat = ch.feeBaseMsat;
		if (ch.feeProportionalMillionths !== undefined)
			info.feeProportionalMillionths = ch.feeProportionalMillionths;
		if (ch.cltvExpiryDelta !== undefined)
			info.cltvExpiryDelta = ch.cltvExpiryDelta;
		if (ch.htlcMinimumMsat !== undefined)
			info.htlcMinimumMsat = ch.htlcMinimumMsat.toString();
		if (ch.htlcMaximumMsat !== undefined)
			info.htlcMaximumMsat = ch.htlcMaximumMsat.toString();
		// All fields are JSON-safe; pass through untouched. A final channel's
		// close is over once the wallet has what it was paid, too.
		if (ch.closeStatus) info.closeStatus = ch.closeStatus;
		if (ch.closeStatus?.over && this.finalCloseOwed(ch)?.sats)
			info.closeStatus = { ...ch.closeStatus, over: false };
		return info;
	}

	// ─────────────── Invoices ───────────────

	createInvoice(
		amountSats?: number,
		description?: string,
		expirySecs?: number,
		descriptionHash?: Buffer,
		minFinalCltvExpiry?: number
	): InvoiceInfo {
		// Zero and undefined both mean "amountless invoice"; anything else has
		// to survive BigInt(), which a fractional amountSats does not (#474).
		const amountMsat =
			amountSats !== undefined && amountSats !== 0
				? BigInt(requireNonNegativeSafeInteger(amountSats, 'amountSats')) *
				  1000n
				: undefined;
		if (expirySecs !== undefined)
			requireInvoiceExpiry(expirySecs, 'expirySecs');
		if (!descriptionHash) requireInvoiceDescription(description);
		const result = this.node.createInvoice({
			amountMsat,
			description: descriptionHash ? undefined : description || '',
			descriptionHash,
			expiry: expirySecs,
			// Extra final-CLTV headroom for a receive whose settlement may fund a
			// channel on the fly (a JIT open, or an LSP splice).
			...(minFinalCltvExpiry !== undefined
				? { minFinalCltvExpiry: requireFinalCltvExpiry(minFinalCltvExpiry) }
				: {})
		});
		const info: InvoiceInfo = {
			bolt11: result.bolt11,
			paymentHash: result.paymentHash.toString('hex'),
			paymentSecret: result.paymentSecret.toString('hex'),
			amountSats: amountSats || undefined
		};
		if (expirySecs !== undefined) info.expiry = expirySecs;
		return info;
	}

	/**
	 * Wallet side of JIT receive as one call: register the intent with the LSP
	 * over the beignet custom-message protocol and return an invoice payable
	 * through a channel that does not exist yet. The LSP intercepts the HTLC on
	 * the intercept SCID in the returned hint, funds the channel, forwards, and
	 * deducts the quoted opening fee from the delivery.
	 *
	 * Needs the LSP peer connected and running the JIT receive engine. A
	 * declined, timed-out or over-priced intent throws, and no invoice is
	 * created: nothing then carries an allowance for a fee nobody agreed.
	 *
	 * With no `lspPubkey` the receive is steered through the ranked primaries
	 * (issue #1922): each is tried in `listPrimaries` selection order, dialed
	 * by its stored address when it is not connected, and passed over when
	 * it is unreachable, times out, declines, quotes above the ceilings, or
	 * is fenced by NEW_CHANNELS_REFUSED. One budget bounds the whole walk.
	 * NO_PRIMARY_AVAILABLE names every primary's reason when none takes it;
	 * INVALID_PARAMS when none is configured. Passing over a primary is safe
	 * because the invoice is minted only after an LSP's ack: an intent that
	 * timed out there expires on its own and is never advertised.
	 */
	async createJitInvoice(opts: {
		/**
		 * The LSP to register the intent with. Omitted: the ranked primaries
		 * choose, as described above.
		 */
		lspPubkey?: string;
		amountSats?: number;
		description?: string;
		expirySecs?: number;
		/** Inbound to leave over after the receive (sat). */
		targetRemainingInboundSat?: number;
		/** Ceilings on the LSP's quote; default to the node's configured ones. */
		maxFlatFeeSat?: number;
		maxFeePpm?: number;
		/**
		 * Who pays the opening fee: `skim` (default) deducts it from what this
		 * node receives; `hop` puts it in the invoice hint so the sender pays.
		 */
		feeMode?: 'skim' | 'hop';
		/**
		 * Steered only: the budget for the whole walk over the primaries, in
		 * ms (default 18 s). Ignored when `lspPubkey` is given.
		 */
		timeoutMs?: number;
	}): Promise<JitInvoiceInfo> {
		checkLspPubkey(opts.lspPubkey);
		if (
			opts.feeMode !== undefined &&
			opts.feeMode !== 'skim' &&
			opts.feeMode !== 'hop'
		) {
			throw new BeignetError(
				BeignetErrorCode.INVALID_PARAMS,
				"feeMode must be 'skim' or 'hop'"
			);
		}
		const amountMsat =
			opts.amountSats !== undefined && opts.amountSats !== 0
				? BigInt(requireNonNegativeSafeInteger(opts.amountSats, 'amountSats')) *
				  1000n
				: undefined;
		// Before the LSP is asked: a refusal after its grant leaves the intent
		// registered there with no invoice behind it.
		if (opts.expirySecs !== undefined)
			requireInvoiceExpiry(opts.expirySecs, 'expirySecs');
		requireInvoiceDescription(opts.description);
		if (opts.lspPubkey !== undefined) {
			return this.jitInvoiceAt(opts.lspPubkey, opts, amountMsat);
		}
		const budgetMs = this.steerBudget(opts.timeoutMs);
		const { value, skipped } = await steerReceive({
			candidates: this.receiveCandidates(),
			isConnected: (pubkey) => this.isPeerConnected(pubkey),
			connect: (candidate, timeoutMs) => this.dialPrimary(candidate, timeoutMs),
			attempt: (candidate, timeoutMs) =>
				this.jitInvoiceAt(candidate.pubkey, opts, amountMsat, timeoutMs),
			candidateCodes: JIT_STEER_CODES,
			budgetMs,
			lastConnectCapMs: this._connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
			onSkip: (skip) => this.logSteerSkip('JIT invoice', skip)
		});
		return skipped.length ? { ...value, skipped } : value;
	}

	/**
	 * The budget a steered receive walks under: the caller's, else the
	 * default that fits inside a 20 s client timeout.
	 */
	private steerBudget(timeoutMs: number | undefined): number {
		if (timeoutMs === undefined) return STEER_BUDGET_MS;
		if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
			throw new BeignetError(
				BeignetErrorCode.INVALID_PARAMS,
				'timeoutMs must be a positive whole number of milliseconds'
			);
		}
		return timeoutMs;
	}

	private logSteerSkip(what: string, skip: ISteerSkip): void {
		this.log(
			'info',
			`${what}: passed over primary ${skip.pubkey.slice(0, 16)}`,
			{
				rank: skip.rank,
				stage: skip.stage,
				code: skip.code,
				message: skip.message
			}
		);
	}

	/** Whether the node has this peer up, init exchanged or at least transport up. */
	private isPeerConnected(pubkey: string): boolean {
		return this.listPeers().some(
			(p) =>
				p.pubkey === pubkey && (p.state === 'ready' || p.state === 'connected')
		);
	}

	/**
	 * The ranked primaries in the order a receive tries them, each with the
	 * address it was configured with, for the dial. INVALID_PARAMS when none
	 * is configured: a wallet without a policy names its peer, as before.
	 */
	private receiveCandidates(): ISteerCandidate[] {
		const policy = this.primariesStore().get();
		if (policy.primaries.length === 0) {
			throw new BeignetError(
				BeignetErrorCode.INVALID_PARAMS,
				'lspPubkey is required when no primaries are configured (see listPrimaries)'
			);
		}
		const byKey = new Map(policy.primaries.map((p) => [p.pubkey, p]));
		const balances = this.primaryBalances();
		return selectReceiveTargets(
			policy,
			new Map([...balances].map(([peer, b]) => [peer, b.sats]))
		).map((c) => {
			const stored = byKey.get(c.pubkey);
			return {
				pubkey: c.pubkey,
				rank: c.rank,
				balanceSat: c.balanceSat,
				...(stored?.host !== undefined ? { host: stored.host } : {}),
				...(stored?.port !== undefined ? { port: stored.port } : {}),
				...(stored?.uri !== undefined ? { uri: stored.uri } : {})
			};
		});
	}

	/** Dial a primary by its stored address, under the walk's deadline. */
	private async dialPrimary(
		candidate: ISteerCandidate,
		timeoutMs: number
	): Promise<void> {
		const { host, port, transport } = dialTargetOf(candidate);
		await this.connectPeerWithin(
			candidate.pubkey,
			host,
			port,
			transport,
			timeoutMs
		);
	}

	/**
	 * The JIT invoice at one LSP: the library call and its typed failures.
	 * `timeoutMs` bounds the wait for the LSP's ack when a steered walk has
	 * less than the ack window left.
	 */
	private async jitInvoiceAt(
		lspPubkey: string,
		opts: {
			amountSats?: number;
			description?: string;
			expirySecs?: number;
			targetRemainingInboundSat?: number;
			maxFlatFeeSat?: number;
			maxFeePpm?: number;
			feeMode?: 'skim' | 'hop';
		},
		amountMsat: bigint | undefined,
		timeoutMs?: number
	): Promise<JitInvoiceInfo> {
		let result: Awaited<ReturnType<typeof this.node.createJitInvoice>>;
		try {
			result = await this.node.createJitInvoice({
				lspPubkeyHex: lspPubkey,
				amountMsat,
				description: opts.description || '',
				...(opts.expirySecs !== undefined ? { expiry: opts.expirySecs } : {}),
				targetRemainingInboundSat: BigInt(
					requireNonNegativeSafeInteger(
						opts.targetRemainingInboundSat ?? 0,
						'targetRemainingInboundSat'
					)
				),
				...(opts.maxFlatFeeSat !== undefined
					? {
							maxFlatFeeSat: BigInt(
								requireNonNegativeSafeInteger(
									opts.maxFlatFeeSat,
									'maxFlatFeeSat'
								)
							)
					  }
					: {}),
				...(opts.maxFeePpm !== undefined
					? {
							maxFeePpm: requireNonNegativeSafeInteger(
								opts.maxFeePpm,
								'maxFeePpm'
							)
					  }
					: {}),
				...(opts.feeMode !== undefined ? { feeMode: opts.feeMode } : {}),
				...(timeoutMs !== undefined ? { timeoutMs } : {})
			});
		} catch (err) {
			throw jitInvoiceError(err);
		}
		const info: JitInvoiceInfo = {
			bolt11: result.bolt11,
			paymentHash: result.paymentHash.toString('hex'),
			paymentSecret: result.paymentSecret.toString('hex'),
			amountSats: opts.amountSats || undefined,
			lspPubkey,
			flatFeeSat: Number(result.flatFeeSat),
			feePpm: result.feePpm,
			feeMode: result.feeMode
		};
		if (opts.expirySecs !== undefined) info.expiry = opts.expirySecs;
		return info;
	}

	// ───────── Third-party direct funding (issue #613) ─────────

	/**
	 * Build the payer over the node's own lane registry and start serving as a
	 * receiver. Both halves share one registry, which is what lets a node pay
	 * and be paid over the same connection.
	 */
	private async startDirectFunding(): Promise<void> {
		const registry = this.node.getDirectFundingRegistry();
		if (!registry) return;
		const payments = new DirectFundingPaymentStore({
			storage: {
				saveWalletData: (key, value): void =>
					this.getStorageBackend().saveWalletData(key, value),
				loadWalletData: (key): string | null =>
					this.getStorageBackend().loadWalletData(key)
			}
		});
		payments.restore();
		this.directFundingSender = new DirectFundingSender({
			wallet: directFundingWallet(
				this.wallet,
				this.getBitcoinNetwork() as import('bitcoinjs-lib').Network
			),
			registry,
			payments,
			chainHash: (): Buffer =>
				chainHashForNetwork(this.toLnNetwork(this.networkName)),
			log: (action, data): void => this.log('info', action, data)
		});
		this.directFundingSender.start();
		await this.node.startDirectFunding();
	}

	/**
	 * Merge an operator policy update in and return the whole effective config.
	 *
	 * A MERGE, never a replace: the LFBW dashboard posts `{minAmountSat}` alone
	 * and then requires `lspPubkey` to still be present in the readback, and the
	 * app's manager posts the other fields without `minAmountSat`.
	 */
	configureDirectFunding(update: {
		lspPubkey?: string;
		lspHost?: string;
		lspPort?: number;
		targetInboundSat?: number;
		trusted?: boolean;
		allowSplice?: boolean;
		allowUnpairedSplice?: boolean;
		unpairedSpliceDepth?: number;
		minAmountSat?: number;
	}): DirectFundingConfigInfo {
		// The switches must be booleans. JSON `"false"` or `1` used to be stored
		// as given and read back through `=== true`, so a caller could set a flag
		// it could never read back as set (issue #760).
		for (const flag of [
			'trusted',
			'allowSplice',
			'allowUnpairedSplice'
		] as const) {
			if (update[flag] !== undefined && typeof update[flag] !== 'boolean') {
				throw new BeignetError(
					BeignetErrorCode.INVALID_PARAMS,
					`${flag} must be a boolean`
				);
			}
		}
		if (
			update.unpairedSpliceDepth !== undefined &&
			(!Number.isInteger(update.unpairedSpliceDepth) ||
				update.unpairedSpliceDepth < 1 ||
				update.unpairedSpliceDepth > DF_UNPAIRED_SPLICE_DEPTH_MAX)
		) {
			throw new BeignetError(
				BeignetErrorCode.INVALID_PARAMS,
				`unpairedSpliceDepth must be an integer between 1 and ${DF_UNPAIRED_SPLICE_DEPTH_MAX}`
			);
		}
		checkLspPubkey(update.lspPubkey);
		if (update.lspPort !== undefined) {
			if (
				!Number.isInteger(update.lspPort) ||
				update.lspPort < 1 ||
				update.lspPort > 65535
			) {
				throw new BeignetError(
					BeignetErrorCode.INVALID_PARAMS,
					'lspPort must be a TCP port between 1 and 65535'
				);
			}
		}
		if (update.lspHost !== undefined && update.lspHost.length === 0) {
			throw new BeignetError(
				BeignetErrorCode.INVALID_PARAMS,
				'lspHost must not be empty'
			);
		}
		this.node.setDirectFundingPolicy({
			...(update.lspPubkey !== undefined
				? { liquidityPeer: update.lspPubkey }
				: {}),
			...(update.lspHost !== undefined
				? { liquidityHost: update.lspHost }
				: {}),
			...(update.lspPort !== undefined
				? { liquidityPort: update.lspPort }
				: {}),
			...(update.trusted !== undefined
				? { allowZeroConf: update.trusted }
				: {}),
			// The home-channel design of the LFBW app: a payer's payment grows
			// the one channel with the liquidity peer rather than opening a
			// second. allowSplice alone serves paired payers that way;
			// allowUnpairedSplice extends it to a stranger whose coin is
			// confirmed, and that splice locks at unpairedSpliceDepth
			// confirmations rather than at broadcast (issue #760). A stranger
			// with an unconfirmed coin still gets a confirmed open.
			...(update.allowSplice !== undefined
				? { allowSplice: update.allowSplice }
				: {}),
			...(update.allowUnpairedSplice !== undefined
				? { allowUnpairedSplice: update.allowUnpairedSplice }
				: {}),
			...(update.unpairedSpliceDepth !== undefined
				? { unpairedSpliceDepth: update.unpairedSpliceDepth }
				: {}),
			...(update.targetInboundSat !== undefined
				? {
						targetInboundSat: requireNonNegativeSafeInteger(
							update.targetInboundSat,
							'targetInboundSat'
						)
				  }
				: {}),
			...(update.minAmountSat !== undefined
				? {
						// Clamped here rather than at the engine, because the dashboard
						// compares the value it reads back against the one it asked for.
						minAmountSat: clampDirectFundingMinimum(
							requireNonNegativeSafeInteger(update.minAmountSat, 'minAmountSat')
						)
				  }
				: {})
		});
		return this.getDirectFundingConfig();
	}

	/**
	 * The JIT receive role as it stands (issue #668): fee, caps, and what is
	 * committed right now. Satoshi figures are numbers; every cap is bounded
	 * by the config validation to the safe-integer range.
	 */
	// ─────────────── Reverse swap provider (issue #737) ───────────────

	getSwapsStatus(): SwapsStatusInfo {
		const status = this.node.getSwapStatus();
		if (!status.enabled) return { enabled: false };
		return {
			enabled: true,
			fee: {
				flatFeeSat: Number(status.fee.flatFeeSat),
				feePpm: status.fee.feePpm
			},
			limits: {
				minSwapSat: Number(status.limits.minSwapSat),
				maxSwapSat: Number(status.limits.maxSwapSat),
				maxTotalExposureSat: Number(status.limits.maxTotalExposureSat),
				maxConcurrentSwaps: status.limits.maxConcurrentSwaps
			},
			timeouts: status.timeouts,
			counts: status.counts,
			exposedSat: Number(status.exposedSat),
			exposedCount: status.exposedCount,
			submarine: status.submarine.enabled
				? {
						enabled: true,
						fee: {
							flatFeeSat: Number(status.submarine.fee.flatFeeSat),
							feePpm: status.submarine.fee.feePpm
						},
						limits: {
							minSwapSat: Number(status.submarine.limits.minSwapSat),
							maxSwapSat: Number(status.submarine.limits.maxSwapSat),
							maxTotalExposureSat: Number(
								status.submarine.limits.maxTotalExposureSat
							),
							maxConcurrentSwaps: status.submarine.limits.maxConcurrentSwaps
						},
						timeouts: status.submarine.timeouts,
						counts: status.submarine.counts,
						exposedSat: Number(status.submarine.exposedSat),
						exposedCount: status.submarine.exposedCount
				  }
				: { enabled: false }
		};
	}

	/** The swap ledger, JSON-safe as stored (no private key is ever in it). */
	listSwaps(id?: string): Record<string, unknown>[] {
		const rows = this.node.listSwaps();
		return (id ? rows.filter((r) => r.id === id) : rows).map((r) => ({ ...r }));
	}

	cancelSwap(id: string): { ok: boolean; reason?: string } {
		if (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id)) {
			throw new BeignetError(
				'INVALID_PARAMS',
				'id must be a 16-byte hex swap id'
			);
		}
		return this.node.cancelSwap(id);
	}

	getJitStatus(): JitStatusInfo {
		const ceilings = this.node.getJitClientCeilings();
		const manager = this.node.getJitReceiveManager();
		const status = manager?.getStatus();
		return {
			enabled: status !== undefined,
			client: {
				maxFlatFeeSat: Number(ceilings.maxFlatFeeSat),
				maxFeePpm: ceilings.maxFeePpm
			},
			lsp: status
				? {
						flatFeeSat: Number(status.flatFeeSat),
						feePpm: status.feePpm,
						maxClientFundingSats: Number(status.maxClientFundingSats),
						maxConcurrentFundings: status.maxConcurrentFundings,
						maxTotalFundingSats:
							status.maxTotalFundingSats === null
								? null
								: Number(status.maxTotalFundingSats),
						maxLiveIntentsPerPeer: status.maxLiveIntentsPerPeer,
						maxLiveIntents: status.maxLiveIntents,
						reservedSats: Number(status.reservedSats),
						frontedSats: Number(status.frontedSats),
						liveIntents: status.liveIntents,
						heldParts: status.heldParts,
						fundingsInFlight: status.fundingsInFlight
				  }
				: null
		};
	}

	/**
	 * Price a JIT receive at an LSP without registering an intent (issue
	 * #687). Transport failures (peer not connected, no reply in time) are
	 * typed the way POST /jit/invoice types them; the LSP's own decline is
	 * carried in the answer.
	 *
	 * With no `lspPubkey` the quote is steered the way `createJitInvoice`
	 * steers the invoice (issue #1922): the answer prices the first ranked
	 * primary that would serve the receive within the ceilings, so a create
	 * that names that `lspPubkey` lands where the quote did. A decline moves
	 * on to the next primary; NO_PRIMARY_AVAILABLE carries every reason when
	 * none would serve it.
	 */
	async getJitQuote(opts: {
		/** The LSP to price. Omitted: the ranked primaries choose. */
		lspPubkey?: string;
		amountSats?: number;
		targetRemainingInboundSat?: number;
		/** Steered only: the budget for the whole walk, in ms (default 18 s). */
		timeoutMs?: number;
	}): Promise<JitQuoteInfo> {
		checkLspPubkey(opts.lspPubkey);
		const amountSats =
			opts.amountSats !== undefined && opts.amountSats !== 0
				? requireNonNegativeSafeInteger(opts.amountSats, 'amountSats')
				: null;
		const targetRemainingInboundSat = BigInt(
			requireNonNegativeSafeInteger(
				opts.targetRemainingInboundSat ?? 0,
				'targetRemainingInboundSat'
			)
		);
		if (opts.lspPubkey !== undefined) {
			return this.jitQuoteAt(
				opts.lspPubkey,
				amountSats,
				targetRemainingInboundSat
			);
		}
		const budgetMs = this.steerBudget(opts.timeoutMs);
		const { value, skipped } = await steerReceive({
			candidates: this.receiveCandidates(),
			isConnected: (pubkey) => this.isPeerConnected(pubkey),
			connect: (candidate, timeoutMs) => this.dialPrimary(candidate, timeoutMs),
			attempt: async (candidate, timeoutMs) => {
				const quote = await this.jitQuoteAt(
					candidate.pubkey,
					amountSats,
					targetRemainingInboundSat,
					timeoutMs
				);
				// A decline or an over-ceiling price is this primary's answer,
				// and a create here would be refused the same way: on to the
				// next one, so quote and create agree on the peer.
				if (!quote.accepted) {
					throw new BeignetError(
						BeignetErrorCode.JIT_REFUSED,
						`LSP declined the JIT receive: ${quote.reason ?? 'no reason given'}`
					);
				}
				if (!quote.withinCeilings) {
					throw new BeignetError(
						BeignetErrorCode.JIT_REFUSED,
						`LSP quote (${quote.flatFeeSat} sat + ${quote.feePpm} ppm) is above the accepted ceiling (${quote.client.maxFlatFeeSat} sat + ${quote.client.maxFeePpm} ppm)`
					);
				}
				return quote;
			},
			candidateCodes: JIT_STEER_CODES,
			budgetMs,
			lastConnectCapMs: this._connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
			onSkip: (skip) => this.logSteerSkip('JIT quote', skip)
		});
		return skipped.length ? { ...value, skipped } : value;
	}

	/** The quote at one LSP: the library call and its typed failures. */
	private async jitQuoteAt(
		lspPubkey: string,
		amountSats: number | null,
		targetRemainingInboundSat: bigint,
		timeoutMs?: number
	): Promise<JitQuoteInfo> {
		let quote: Awaited<ReturnType<typeof this.node.requestJitQuote>>;
		try {
			quote = await this.node.requestJitQuote(lspPubkey, {
				...(amountSats !== null
					? { maxAmountMsat: BigInt(amountSats) * 1000n }
					: {}),
				targetRemainingInboundSat,
				...(timeoutMs !== undefined ? { timeoutMs } : {})
			});
		} catch (err) {
			throw jitInvoiceError(err);
		}
		const ceilings = this.node.getJitClientCeilings();
		return {
			lspPubkey,
			amountSats,
			accepted: quote.accepted,
			reason: quote.reason ?? null,
			flatFeeSat: Number(quote.flatFeeSat),
			feePpm: quote.feePpm,
			feeSats: Number(quote.feeSats),
			maxClientFundingSats: Number(quote.maxClientFundingSats),
			fundingSats: Number(quote.fundingSats),
			withinCeilings: quote.withinCeilings,
			client: {
				maxFlatFeeSat: Number(ceilings.maxFlatFeeSat),
				maxFeePpm: ceilings.maxFeePpm
			}
		};
	}

	/** The effective direct-funding policy, in the shape the app reads. */
	getDirectFundingConfig(): DirectFundingConfigInfo {
		const policy = this.node.getDirectFundingPolicy() ?? {};
		return {
			lspPubkey: policy.liquidityPeer ?? null,
			lspHost: policy.liquidityHost ?? null,
			lspPort: policy.liquidityPort ?? null,
			targetInboundSat: policy.targetInboundSat ?? 0,
			trusted: policy.allowZeroConf === true,
			allowSplice: policy.allowSplice === true,
			allowUnpairedSplice: policy.allowUnpairedSplice === true,
			unpairedSpliceDepth:
				policy.unpairedSpliceDepth ?? DF_DEFAULT_UNPAIRED_SPLICE_DEPTH,
			minAmountSat: clampDirectFundingMinimum(policy.minAmountSat ?? 0)
		};
	}

	// ───────── Ranked receive primaries (issue #1922) ─────────

	/**
	 * The store over the current storage, rebuilt when the storage is replaced
	 * (a capsule restore swaps the database in-process).
	 */
	private primariesStore(): PrimariesStore {
		const storage = this.storage;
		if (!this._primaries || this._primaries.storage !== storage) {
			const store = new PrimariesStore({ storage });
			store.restore();
			this._primaries = { store, storage };
		}
		return this._primaries.store;
	}

	/** Run a store write, mapping its refusals onto the node's error codes. */
	private primariesWrite(
		write: (store: PrimariesStore) => void
	): PrimariesInfo {
		try {
			write(this.primariesStore());
		} catch (err) {
			if (err instanceof PrimariesError) {
				throw new BeignetError(
					err.code === PrimariesErrorCode.PERSIST_FAILED
						? BeignetErrorCode.INTERNAL_ERROR
						: BeignetErrorCode.INVALID_PARAMS,
					err.message
				);
			}
			throw err;
		}
		return this.listPrimaries();
	}

	/**
	 * Local balance and channel count per peer, over the channels a routing
	 * hint would be built for (looking through a reconnect), so a primary that
	 * is briefly away keeps the balance it holds.
	 */
	private primaryBalances(): Map<string, { sats: number; channels: number }> {
		const out = new Map<string, { sats: number; channels: number }>();
		const manager = this.node.getChannelManager();
		for (const channel of manager.listChannels()) {
			if (!channel.acceptsNewHtlcs(true)) continue;
			// An asset channel's bitcoin only carries asset outputs: it is no
			// balance held with a primary, and no channel a bitcoin receive
			// could fill.
			if (channel.getFullState().auxiliaryState) continue;
			const channelId = channel.getChannelId();
			const peer = channelId ? manager.getPeerForChannel(channelId) : null;
			if (!peer) continue;
			const entry = out.get(peer) ?? { sats: 0, channels: 0 };
			entry.sats += Number(channel.getFullState().localBalanceMsat / 1000n);
			entry.channels += 1;
			out.set(peer, entry);
		}
		return out;
	}

	/**
	 * The ranked primaries with their balances, and which one a receive with no
	 * peer named goes to. `createJitInvoice`, `getJitQuote` and the automatic
	 * offline receive routes walk this order when the caller names no peer.
	 */
	listPrimaries(): PrimariesInfo {
		const policy = this.primariesStore().get();
		const balances = this.primaryBalances();
		const order = selectReceiveTargets(
			policy,
			new Map([...balances].map(([peer, b]) => [peer, b.sats]))
		);
		const position = new Map(order.map((c, i) => [c.pubkey, i]));
		return {
			fillThresholdSat: policy.fillThresholdSat,
			primaries: policy.primaries.map((p, i) => {
				const at = position.get(p.pubkey)!;
				return {
					pubkey: p.pubkey,
					rank: i + 1,
					host: p.host ?? null,
					port: p.port ?? null,
					uri: p.uri ?? null,
					thresholdSat: policy.fillThresholdSat,
					balanceSat: order[at].balanceSat,
					channelCount: balances.get(p.pubkey)?.channels ?? 0,
					belowThreshold: order[at].belowThreshold,
					isReceiveTarget: at === 0,
					selectionOrder: at + 1
				};
			}),
			receiveTarget: order[0]?.pubkey ?? null
		};
	}

	/**
	 * Add a primary at `rank` (1-based, default last). Reach it by `host` and
	 * `port`, or by `uri` for ws://, wss:// and iroh: peers.
	 */
	addPrimary(opts: {
		pubkey: string;
		host?: string;
		port?: number;
		uri?: string;
		rank?: number;
	}): PrimariesInfo {
		const { rank, ...entry } = opts;
		return this.primariesWrite((store) => store.add(entry, rank));
	}

	removePrimary(pubkey: string): PrimariesInfo {
		return this.primariesWrite((store) => store.remove(pubkey));
	}

	/** Re-rank: `pubkeys` names every primary once, highest rank first. */
	reorderPrimaries(pubkeys: string[]): PrimariesInfo {
		return this.primariesWrite((store) => store.reorder(pubkeys));
	}

	/** Set the fill threshold in sats, or null for no cap. */
	setPrimariesFillThreshold(fillThresholdSat: number | null): PrimariesInfo {
		return this.primariesWrite((store) =>
			store.setFillThreshold(fillThresholdSat)
		);
	}

	/**
	 * Mint a payment request: a receipt hash whose preimage stays here, and the
	 * base64url envelope a payer pays.
	 *
	 * `host` and `port` are the caller's and are passed through untouched. The
	 * dashboard sends the browser's own hostname and the app's manager sends
	 * PUBLIC_HOST, both with this wallet's listen port, and this node has no way
	 * to know which is right.
	 *
	 * `lspPubkey` names the peer the funding is negotiated with (issue #1922).
	 * It must be a configured primary or the policy's liquidity peer, else
	 * INVALID_PARAMS: the route that names it runs at invoice scope, and the
	 * peer a direct-funded channel opens with holds every payment it receives.
	 * The envelope's relay descriptors name it, at the address the primaries
	 * list stores for it, else the policy's address for it, else the one this
	 * node dialed it at, and the receiver opens the channel with it when the
	 * offer arrives, whatever the direct-funding policy says by then. Omitted,
	 * the ranked primaries choose when any are configured: the first with a TCP address or
	 * an Iroh introduction in selection order is bound, the
	 * others are listed in `skipped`, and NO_PRIMARY_AVAILABLE answers when
	 * none has one. Nothing is dialed, since the request is paid later and
	 * the payer reaches this node through that primary's relay. With no
	 * primaries the policy's liquidity peer serves, as before.
	 *
	 * `expirySecs` is how long the request stays payable, a whole number of
	 * seconds no longer than the envelope's seven-day ceiling
	 * (DF_MAX_REQUEST_TTL_MS); omitted, the store's default (an hour) applies.
	 */
	createDirectFundingRequest(opts: {
		/** Share only an exact, already known public primary link. */
		publicIrohUri?: string;
		host?: string;
		port?: number;
		amountSats?: number;
		lspPubkey?: string;
		expirySecs?: number;
	}): DirectFundingRequestInfo {
		if (opts.port !== undefined) {
			if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535) {
				throw new BeignetError(
					BeignetErrorCode.INVALID_PARAMS,
					'port must be a TCP port between 1 and 65535'
				);
			}
		}
		checkLspPubkey(opts.lspPubkey);
		const amountSats =
			opts.amountSats !== undefined && opts.amountSats !== 0
				? requireNonNegativeSafeInteger(opts.amountSats, 'amountSats')
				: undefined;
		const ttlMs = requestTtlMsOf(opts.expirySecs);
		const base = {
			...(opts.host !== undefined ? { host: opts.host } : {}),
			...(opts.port !== undefined ? { port: opts.port } : {}),
			...(amountSats !== undefined ? { amountSat: BigInt(amountSats) } : {}),
			...(ttlMs !== undefined ? { ttlMs } : {})
		};
		if (opts.lspPubkey !== undefined) {
			const pubkey = opts.lspPubkey.toLowerCase();
			this.requireLiquidityPeerConfigured(pubkey);
			return this.mintDirectFundingRequestAt(base, {
				pubkey,
				address: this.liquidityAddressOf(pubkey, opts.publicIrohUri)
			});
		}
		if (this.primariesStore().get().primaries.length > 0) {
			return this.steeredDirectFundingRequest(base, opts.publicIrohUri);
		}
		return this.mintDirectFundingRequestAt(base);
	}

	/** The mint at one peer, or at the policy's: the library call and its typed failures. */
	private mintDirectFundingRequestAt(
		base: { host?: string; port?: number; amountSat?: bigint; ttlMs?: number },
		bound?: { pubkey: string; address?: FundingAddress }
	): DirectFundingRequestInfo {
		try {
			const minted = this.node.mintDirectFundingRequest({
				...base,
				...(bound
					? {
							liquidityPeer: bound.pubkey,
							...(bound.address && 'iroh' in bound.address
								? { liquidityIroh: bound.address.iroh }
								: bound.address
								? {
										liquidityHost: bound.address.host,
										liquidityPort: bound.address.port
								  }
								: {})
					  }
					: {})
			});
			return {
				paymentHash: minted.record.receiptHash,
				expiresAt: minted.expiresAt,
				request: minted.request,
				lspPubkey:
					minted.record.liquidityPeer ??
					this.node.getDirectFundingPolicy()?.liquidityPeer ??
					null
			};
		} catch (err) {
			// A mint that fails degrades to a plain BIP 21 URI in the app, silently,
			// so the log line is the only place the operator can see it happened.
			this.log('warn', 'direct funding request mint failed', {
				error: err instanceof Error ? err.message : String(err)
			});
			throw this.directFundingFailure(err);
		}
	}

	/**
	 * Refuse a named liquidity peer the operator never configured. The route
	 * that names one runs at invoice scope, and the peer a direct-funded
	 * channel opens with holds every payment it receives, so which peers can
	 * be named stays with the admin routes: the primaries, and the policy.
	 */
	private requireLiquidityPeerConfigured(pubkey: string): void {
		if (
			this.node.getDirectFundingPolicy()?.liquidityPeer?.toLowerCase() ===
			pubkey
		)
			return;
		if (
			this.primariesStore()
				.get()
				.primaries.some((p) => p.pubkey === pubkey)
		)
			return;
		throw new BeignetError(
			BeignetErrorCode.INVALID_PARAMS,
			'lspPubkey is neither a configured primary nor the direct-funding liquidity peer'
		);
	}

	/**
	 * Where a payer reaches this peer's relay: the address the primaries list
	 * stores for it (host and port, or a TCP peer URI), else the address the
	 * direct-funding policy names for it, else the one this node dialed it at.
	 * Never the one it is merely up on: a peer that dialed us is listed at its
	 * socket's source port, which is ephemeral.
	 */
	private liquidityAddressOf(
		pubkey: string,
		publicIrohUri?: string
	): FundingAddress | undefined {
		const stored = this.primariesStore()
			.get()
			.primaries.find((p) => p.pubkey === pubkey);
		const fromStored = relayAddressOf(stored, undefined);
		if (fromStored) return fromStored;
		const policy = this.node.getDirectFundingPolicy();
		if (
			policy?.liquidityPeer?.toLowerCase() === pubkey &&
			policy.liquidityHost &&
			policy.liquidityPort
		) {
			return { host: policy.liquidityHost, port: policy.liquidityPort };
		}
		// Keep a configured onion fallback compatible with existing payers.
		// Do not publish a private pairing URL, or a stale TCP dial for a node
		// which has since moved to Iroh.
		if (stored?.uri && /^[^@]+@iroh:/i.test(stored.uri)) {
			if (stored.uri === publicIrohUri) {
				const { pubkey: key, endpointId, relayUrl } = fundingPeer(stored.uri);
				if (key === pubkey) return { iroh: { endpointId, relayUrl } };
			}
			return { iroh: null };
		}
		return relayAddressOf(undefined, this.getPeerAddress(pubkey));
	}

	/**
	 * The request bound to the first primary in selection order whose relay a
	 * payer could be told how to reach. A primary with no known address is
	 * passed over and listed in `skipped`; with none left, NO_PRIMARY_AVAILABLE.
	 */
	private steeredDirectFundingRequest(
		base: {
			host?: string;
			port?: number;
			amountSat?: bigint;
			ttlMs?: number;
		},
		publicIrohUri?: string
	): DirectFundingRequestInfo {
		const skipped: ISteerSkip[] = [];
		for (const candidate of this.receiveCandidates()) {
			const address = this.liquidityAddressOf(candidate.pubkey, publicIrohUri);
			if (!address) {
				const skip: ISteerSkip = {
					pubkey: candidate.pubkey,
					rank: candidate.rank,
					stage: 'attempt',
					code: BeignetErrorCode.RECEIVE_UNAVAILABLE,
					message:
						'no address is known for this primary: store its host and port with it, or dial it over TCP'
				};
				skipped.push(skip);
				this.logSteerSkip('direct-funding request', skip);
				continue;
			}
			const minted = this.mintDirectFundingRequestAt(base, {
				pubkey: candidate.pubkey,
				address
			});
			return skipped.length ? { ...minted, skipped } : minted;
		}
		throw noPrimaryAvailable(skipped);
	}

	/**
	 * Read a direct-funding request and start connecting to the node a send of it
	 * would talk to first, so the dial is under way before the user presses
	 * Send. Spends nothing and records nothing, so neither the drain nor the
	 * spend limit applies.
	 */
	prepareDirectFunding(opts: { request?: string }): IDfPrepareResult {
		const sender = this.directFundingSender;
		if (!sender) {
			throw new BeignetError(
				BeignetErrorCode.INVALID_PARAMS,
				'direct funding is not available on this node'
			);
		}
		if (!opts.request || typeof opts.request !== 'string') {
			throw new BeignetError(
				BeignetErrorCode.INVALID_PARAMS,
				'request (the payment request from the BIP 21 URI) is required'
			);
		}
		try {
			return sender.prepare(opts.request);
		} catch (err) {
			throw this.directFundingFailure(err);
		}
	}

	/**
	 * Pay a direct-funding request out of one of our coins.
	 *
	 * Rejects only BEFORE our witness leaves the device. After that it resolves
	 * with whatever is known, because the caller's fallback on a throw is a
	 * second on-chain payment of the same amount, and a late rejection would
	 * make that a double spend of the user's money rather than a recovery. Both
	 * refusals below are pre-witness by construction: they run before the engine
	 * is entered at all, and only for a request that has no attempt yet, since a
	 * duplicate's witness may already be out.
	 */
	async sendDirectFunding(opts: {
		request?: string;
		amountSats?: number;
		maxTotalFeeSat?: number;
		/** Documented alias for maxTotalFeeSat: what the LFBW app posts today. */
		feeHeadroomSats?: number;
		/**
		 * Ask the receiver to replay a receipt that never arrived (issue #767).
		 * Only acts on a post-witness payment with no receipt yet, re-sending
		 * the recorded offer without a second coin, signature or freeze; a plain
		 * retry (the default) still replays the record with no frame.
		 */
		recoverReceipt?: boolean;
	}): Promise<IDfSendResult> {
		const sender = this.directFundingSender;
		if (!sender) {
			throw new BeignetError(
				BeignetErrorCode.INVALID_PARAMS,
				'direct funding is not available on this node'
			);
		}
		if (!opts.request || typeof opts.request !== 'string') {
			throw new BeignetError(
				BeignetErrorCode.INVALID_PARAMS,
				'request (the payment request from the BIP 21 URI) is required'
			);
		}
		const ceiling = opts.maxTotalFeeSat ?? opts.feeHeadroomSats;
		const sendOpts = {
			...(opts.amountSats !== undefined && opts.amountSats !== 0
				? {
						amountSat: BigInt(
							requireNonNegativeSafeInteger(opts.amountSats, 'amountSats')
						)
				  }
				: {}),
			...(ceiling !== undefined
				? {
						maxTotalFeeSat: BigInt(
							requireNonNegativeSafeInteger(ceiling, 'maxTotalFeeSat')
						)
				  }
				: {}),
			...(opts.recoverReceipt === true ? { recoverReceipt: true } : {})
		};
		// A request this device has already attempted spends nothing new: the send
		// joins the run that is already going or replays what that run recorded.
		// The gates below must not see it. Both of them can refuse, a refusal is a
		// throw, and rev 2's caller answers a throw by paying the same money again
		// over a plain address, so applying them to a duplicate would turn the
		// idempotency the engine provides back into a double payment. The
		// concrete case is a concurrent duplicate: the first call's reservation
		// alone can put the second over the daily limit.
		const replay = sender.isReplay(opts.request);
		let costSats = 0;
		let reserving = false;
		if (!replay) {
			// A draining node takes no new payment, and this one holds a socket open
			// for a whole offer-to-receipt exchange: admitting it would let /stop
			// tear down storage and networking around a witness that had already
			// left.
			this._checkDraining();
			// This pays a STRANGER's channel out of our own coin, so it is an
			// external spend like an address-targeted splice-out, not the internal
			// funding the limit excludes. Quoted rather than read off the request
			// body: the envelope may fix the amount and the app then posts none. The
			// ceiling is what is charged, since the exact fee is only known once the
			// receiver has built the transaction, and over-charging a fee allowance
			// errs the safe way.
			try {
				const quote = sender.quote(opts.request, sendOpts);
				costSats = Number(quote.amountSat + quote.maxTotalFeeSat);
				this._checkMaxPayment(costSats, Number(quote.amountSat), {
					name: 'fees',
					param: 'maxTotalFeeSat'
				});
				this._checkSpendLimit(costSats);
			} catch (err) {
				throw this.directFundingFailure(err);
			}
			reserving = this._dailySpendLimitSats !== undefined;
			// Reserved for the length of the exchange, so two sends cannot both pass
			// the check before either has recorded anything.
			if (reserving) this._pendingSpendSats += costSats;
		}
		try {
			if (!replay) {
				await this._fundingProvider?.renewClaimCoins();
				await this._closesProvider()?.freezeHeldSponsorCoins();
			}
			const result = await sender.send(opts.request, sendOpts);
			// Only a witness that actually left is money spent, and only once: a
			// retried send replays its recorded attempt rather than paying again,
			// and the call that opened the attempt is the one that charges for it.
			if (
				!replay &&
				DF_POST_WITNESS_STATES.has(result.status) &&
				!this._directFundingCharged.has(result.offerId)
			) {
				this._chargeDirectFunding(result.offerId, costSats);
			}
			return result;
		} catch (err) {
			throw this.directFundingFailure(err);
		} finally {
			if (reserving) this._pendingSpendSats -= costSats;
		}
	}

	/**
	 * Charge one direct-funding payment to the daily budget, once. The offer id
	 * is stable for a request, so a replay of the same payment is recognised;
	 * the set is bounded because it is only ever read for a live send.
	 */
	private _chargeDirectFunding(offerId: string, costSats: number): void {
		if (this._directFundingCharged.size >= MAX_DIRECT_FUNDING_CHARGES) {
			const oldest = this._directFundingCharged.values().next().value;
			if (oldest !== undefined) this._directFundingCharged.delete(oldest);
		}
		this._directFundingCharged.add(offerId);
		this._recordSpend(costSats, 'onchain');
	}

	/** Every direct-funding payment this device has a record of. */
	listDirectFundingPayments(): IDfPaymentRecord[] {
		return this.directFundingSender?.payments() ?? [];
	}

	/**
	 * Every payment received against a request this node minted, newest first
	 * (issue #1893). `receiptHash` is the `paymentHash` the request was minted
	 * with. Kept after the request itself expires, so a client can still tell
	 * its request was paid: a direct-funding payment settles no invoice and pays
	 * no address, and REVERTED means the splice it went into was undone.
	 */
	listDirectFundingReceived(): IDfReceivedRecord[] {
		return this.node.getDirectFundingRequests()?.received() ?? [];
	}

	/**
	 * Map a coded protocol refusal onto the daemon's error vocabulary. The codes
	 * are carried through verbatim: they are what tells the app a refusal to
	 * fund apart from a transport failure, and only one of those is worth
	 * falling back on.
	 */
	private directFundingFailure(err: unknown): Error {
		if (err instanceof DirectFundingError) {
			return new BeignetError(err.code, err.message);
		}
		return err instanceof Error ? err : new Error(String(err));
	}

	/**
	 * Create a hold invoice for a caller-supplied payment hash. The preimage
	 * stays with the caller: an incoming HTLC parks (payer sees the payment as
	 * in-flight) until settleHoldInvoice(preimage) or cancelHoldInvoice(hash).
	 * Parked HTLCs are auto-cancelled by the CLTV sweeper before their expiry
	 * safety margin, so they can never ride into an on-chain timeout.
	 */
	createHoldInvoice(opts: {
		/** 32-byte payment hash, hex. sha256(preimage) held by the caller. */
		paymentHash: PaymentHashHex;
		amountMsat?: bigint;
		amountSats?: number;
		description?: string;
		/** Invoice expiry in seconds. */
		expiry?: number;
		/**
		 * Final-CLTV delta the payer must leave on the last hop. A hold invoice
		 * is usually one leg of a swap, and the swap is only atomic while this
		 * leg outlives the other one: on the node default, an on-chain refund
		 * timing out later than the incoming HTLC lets the payer reclaim its
		 * sats and still take the contract.
		 */
		minFinalCltvExpiry?: number;
	}): InvoiceInfo {
		const paymentHash = requirePaymentHashHex(opts.paymentHash);
		const amountMsat =
			opts.amountMsat ??
			(opts.amountSats !== undefined && opts.amountSats !== 0
				? BigInt(requireNonNegativeSafeInteger(opts.amountSats, 'amountSats')) *
				  1000n
				: undefined);
		if (opts.expiry !== undefined) requireInvoiceExpiry(opts.expiry, 'expiry');
		requireInvoiceDescription(opts.description);
		const result = this.node.createInvoice({
			amountMsat,
			description: opts.description || '',
			expiry: opts.expiry,
			hold: true,
			paymentHash,
			...(opts.minFinalCltvExpiry !== undefined
				? {
						minFinalCltvExpiry: requireFinalCltvExpiry(opts.minFinalCltvExpiry)
				  }
				: {})
		});
		const info: InvoiceInfo = {
			bolt11: result.bolt11,
			paymentHash: result.paymentHash.toString('hex'),
			paymentSecret: result.paymentSecret.toString('hex')
		};
		if (amountMsat !== undefined) info.amountSats = Number(amountMsat / 1000n);
		if (opts.expiry !== undefined) info.expiry = opts.expiry;
		return info;
	}

	/**
	 * The error for a settle or cancel the engine did not complete. The engine
	 * answers the same way for a hash with nothing parked and for a set whose
	 * parts a channel refused, so only what is still parked tells them apart.
	 * NOT_FOUND on a live set would invite the caller to try the other action
	 * or give up on a payment that may already be settling.
	 */
	private holdResolutionRefusal(
		paymentHash: Buffer,
		action: 'settle' | 'cancel',
		notFound: string
	): BeignetError {
		const parked = this.node
			.listHeldHtlcs()
			.find((h) => h.paymentHash.equals(paymentHash));
		if (!parked) return new BeignetError(BeignetErrorCode.NOT_FOUND, notFound);
		return new BeignetError(
			BeignetErrorCode.HOLD_RESOLUTION_PENDING,
			`${parked.htlcCount} parked HTLC(s) remain for this payment hash: a channel refused the ${action} for them, or a settle or cancel is already under way`
		);
	}

	/**
	 * Settle a hold invoice with its preimage. Validates sha256(preimage)
	 * against the parked HTLCs' payment hash and fulfills all of them (every
	 * MPP part). Throws NOT_FOUND when nothing is parked for the hash, and
	 * HOLD_RESOLUTION_PENDING when parts stay parked after the call.
	 */
	settleHoldInvoice(preimage: string): { paymentHash: PaymentHashHex } {
		if (!/^[0-9a-fA-F]{64}$/.test(preimage)) {
			throw new BeignetError(
				BeignetErrorCode.INVALID_PARAMS,
				'preimage must be 32 bytes hex (64 hex chars)'
			);
		}
		const preimageBuf = Buffer.from(preimage, 'hex');
		const paymentHash = crypto
			.createHash('sha256')
			.update(preimageBuf)
			.digest();
		const settled = this.node.settleHeldHtlc(paymentHash, preimageBuf);
		if (!settled) {
			throw this.holdResolutionRefusal(
				paymentHash,
				'settle',
				'No parked HTLCs for this preimage (invoice unknown, not yet paid, or already resolved)'
			);
		}
		return { paymentHash: paymentHash.toString('hex') };
	}

	/**
	 * Cancel a hold invoice: fails any parked HTLC back to the payer with
	 * incorrect_or_unknown_payment_details and closes the invoice to future
	 * HTLCs. Throws NOT_FOUND when the hash is not a known open hold invoice,
	 * and HOLD_RESOLUTION_PENDING when parts stay parked after the call.
	 */
	cancelHoldInvoice(paymentHash: PaymentHashHex): {
		paymentHash: PaymentHashHex;
		htlcsFailed: number;
	} {
		const hash = requirePaymentHashHex(paymentHash);
		const result = this.node.cancelHoldInvoice(hash);
		if (!result) {
			throw this.holdResolutionRefusal(
				hash,
				'cancel',
				'No open hold invoice for this payment hash'
			);
		}
		return { paymentHash, htlcsFailed: result.htlcsFailed };
	}

	/** List hold invoices with lifecycle state and parked HTLC totals. */
	listHoldInvoices(): HoldInvoiceInfo[] {
		return this.node.listHoldInvoices().map((inv) => {
			const info: HoldInvoiceInfo = {
				paymentHash: inv.paymentHash,
				bolt11: inv.bolt11,
				state: inv.state,
				heldAmountMsat: inv.heldAmountMsat.toString(),
				htlcCount: inv.htlcCount,
				expiry: inv.expiry,
				createdAt: inv.createdAt,
				minFinalCltvExpiry: inv.minFinalCltvExpiry,
				earliestExpiry: inv.earliestExpiry,
				cancelMarginBlocks: inv.cancelMarginBlocks,
				cancelHeight: inv.cancelHeight
			};
			if (inv.amountMsat !== undefined) {
				info.amountSats = Number(inv.amountMsat / 1000n);
			}
			if (inv.description) info.description = inv.description;
			if (inv.auxiliary === true) info.auxiliary = true;
			return info;
		});
	}

	decodeInvoice(bolt11: string): DecodedInvoice {
		const inv = decodeInvoiceInput(bolt11);
		// Refused here as well as by the engine's send, so a caller that
		// decodes or validates first learns it before trying to pay.
		const ours = this.toLnNetwork(this.networkName);
		if (inv.network !== ours) {
			throw new BeignetError(
				BeignetErrorCode.INVALID_INVOICE,
				`Invoice is for network "${inv.network}", this node is on "${ours}"`
			);
		}
		const result: DecodedInvoice = {
			network: inv.network,
			timestamp: inv.timestamp,
			paymentHash: inv.paymentHash.toString('hex'),
			description: inv.description,
			expiry: inv.expiry,
			minFinalCltvExpiry: inv.minFinalCltvExpiry
		};
		if (inv.amountMsat !== undefined) {
			result.amountSats = Number(inv.amountMsat / 1000n);
		}
		if (inv.paymentSecret) {
			result.paymentSecret = inv.paymentSecret.toString('hex');
		}
		if (inv.payeeNodeKey) {
			result.payeeNodeKey = inv.payeeNodeKey.toString('hex');
		} else if (inv.recoveredPubkey) {
			result.payeeNodeKey = inv.recoveredPubkey.toString('hex');
		}
		if (inv.routingHints) {
			result.routingHints = inv.routingHints.map((hops) =>
				hops.map((h) => ({
					pubkey: h.pubkey.toString('hex'),
					shortChannelId: h.shortChannelId.toString('hex'),
					feeBaseMsat: h.feeBaseMsat,
					feeProportionalMillionths: h.feeProportionalMillionths,
					cltvExpiryDelta: h.cltvExpiryDelta
				}))
			);
		}
		// Add warnings for common routing issues
		const warnings: string[] = [];
		const isOurInvoice = result.payeeNodeKey === this.getInfo().nodeId;
		if (isOurInvoice && !result.routingHints?.length) {
			warnings.push(
				'NO_ROUTING_HINTS: Invoice has no routing hints. Payers without a direct channel in their gossip graph will not find a route.'
			);
		}
		if (isOurInvoice && this.listPeers().length === 0) {
			warnings.push(
				'NO_PEERS: No peers connected. Channel partner may mark channel as inactive and refuse to route.'
			);
		}
		if (warnings.length > 0) {
			result.warnings = warnings;
		}
		return result;
	}

	// ─────────────── Spending Limits ───────────────

	/**
	 * Zeroes the counters once the day has ended. The reset is written on its
	 * own unless the caller writes the ledger right after it (persist false,
	 * from _recordSpend and _loadSpendState), so a rollover inside a mutation
	 * is one write with the mutation rather than a zeroed row followed by the
	 * real one.
	 */
	private _resetDailySpendIfNeeded(persist = true): void {
		if (Date.now() >= this._dailySpendResetTime) {
			this._dailySpendResetTime = nextUtcMidnight();
			this._dailySpentSats = 0;
			this._dailySpentLightningSats = 0;
			this._dailySpentOnchainSats = 0;
			// A rebalance still out can spend in the new day, so its up-front
			// charge carries over until _refundSpend settles it.
			if (
				this._dailySpendLimitSats !== undefined &&
				this._liveRebalanceChargeSats > 0
			) {
				this._dailySpentSats = this._liveRebalanceChargeSats;
				this._dailySpentLightningSats = this._liveRebalanceChargeSats;
			}
			if (persist) this._persistSpendState();
		}
	}

	/**
	 * The daily limit, judged on `spendSats`: what the request can cost in
	 * full, which for a Lightning payment is its amount plus its fee cap
	 * (issue #1008). `amountSats` is the amount alone, so the refusal can say
	 * how much of the request is the fee allowance.
	 */
	private _checkSpendLimit(spendSats: number, amountSats = spendSats): void {
		if (this._dailySpendLimitSats === undefined) return;
		this._resetDailySpendIfNeeded();
		// An async payment holds its claim past its own failure report, so the
		// sweep is what stops one that can no longer settle from pinning the
		// budget for good.
		this._expireAsyncSpendClaims();
		const effectiveSpent = this._dailySpentSats + this._pendingSpendSats;
		if (effectiveSpent + spendSats > this._dailySpendLimitSats) {
			const remaining = Math.max(0, this._dailySpendLimitSats - effectiveSpent);
			const requested =
				spendSats > amountSats
					? `${spendSats} sats (${amountSats} sats plus up to ${
							spendSats - amountSats
					  } sats in routing fees; lower maxFeeSats or the amount)`
					: `${spendSats} sats`;
			throw new BeignetError(
				'SPENDING_LIMIT_EXCEEDED',
				`Daily spend limit exceeded. Limit: ${this._dailySpendLimitSats} sats, spent: ${this._dailySpentSats} sats, remaining: ${remaining} sats, requested: ${requested}`
			);
		}
	}

	/**
	 * The per-payment limit, judged on `spendSats` (amount plus fee cap, issue
	 * #1008). An amount that is over the limit on its own is refused in the
	 * words it always was; one that only crosses it with its fee cap is told
	 * which of the two to lower. `fees` names that fee and the parameter that
	 * sets it: a Lightning routing-fee cap unless an on-chain path says so.
	 */
	private _checkMaxPayment(
		spendSats: number,
		amountSats = spendSats,
		fees = { name: 'routing fees', param: 'maxFeeSats' }
	): void {
		if (this._maxPaymentSats === undefined) return;
		if (amountSats > this._maxPaymentSats) {
			throw new BeignetError(
				'SPENDING_LIMIT_EXCEEDED',
				`Payment amount ${amountSats} sats exceeds per-payment limit of ${this._maxPaymentSats} sats`
			);
		}
		if (spendSats > this._maxPaymentSats) {
			throw new BeignetError(
				'SPENDING_LIMIT_EXCEEDED',
				`Payment amount ${amountSats} sats plus up to ${
					spendSats - amountSats
				} sats in ${fees.name} exceeds per-payment limit of ${
					this._maxPaymentSats
				} sats; lower ${fees.param} or the amount`
			);
		}
	}

	/**
	 * The admission every Lightning pay path runs once its arguments are
	 * converted (issue #1008): the per-payment and daily limits judged on the
	 * amount plus the fee cap, and a claim reserving that sum for the
	 * in-flight window. Returns the claim, or undefined when there is nothing
	 * to admit (no amount) or no daily limit is configured. Callers convert
	 * and validate BEFORE this, since a refusal thrown after the claim would
	 * strand the reservation (issue #474).
	 */
	private _admitLightningSpend(
		claimKey: string,
		payAmountMsat: bigint | undefined,
		maxFeeMsat: bigint
	): AsyncSpendClaim | undefined {
		const spendSats = paymentAdmissionSats(payAmountMsat, maxFeeMsat);
		if (spendSats === 0) return undefined;
		const amountSats = spendLimitSats(payAmountMsat ?? 0n);
		this._checkMaxPayment(spendSats, amountSats);
		this._checkSpendLimit(spendSats, amountSats);
		return this._openAsyncSpendClaim(claimKey, spendSats);
	}

	private _recordSpend(
		amountSats: number,
		source: 'lightning' | 'onchain' = 'lightning'
	): void {
		if (this._dailySpendLimitSats === undefined) return;
		// Before the counters are touched, not only on the check/read paths: a
		// payment submitted yesterday can settle after midnight UTC, and adding
		// it to the expired day's total means the next _resetDailySpendIfNeeded
		// (whichever of a check or a read happens to run first) erases it. That
		// made a read-only getDailySpendInfo decide whether the spend counted.
		this._resetDailySpendIfNeeded(false);
		this._dailySpentSats += amountSats;
		if (source === 'onchain') {
			this._dailySpentOnchainSats += amountSats;
		} else {
			this._dailySpentLightningSats += amountSats;
		}
		this._persistSpendState();
	}

	/**
	 * Gives back what a live rebalance charge did not spend, to whichever day
	 * carries it now. Called before the charge leaves _liveRebalanceChargeSats,
	 * so a rollover here still carries it. A negative `sats`, a spend above the
	 * charge, is charged in full.
	 */
	private _refundSpend(sats: number): void {
		if (this._dailySpendLimitSats === undefined) return;
		this._resetDailySpendIfNeeded(false);
		this._dailySpentSats -= sats;
		this._dailySpentLightningSats -= sats;
		this._persistSpendState();
	}

	/**
	 * Reserves the budget one attempt can still spend, and returns the claim
	 * so its caller can drop that exact attempt again. Appended rather than
	 * replacing what the hash already holds: see _asyncSpendClaims. Every
	 * Lightning pay path opens one at admission (issue #977).
	 *
	 * Nothing is claimed when no daily limit is configured. _pendingSpendSats
	 * is then read by nobody and _recordSpend does nothing, so a claim could
	 * only grow the ledger, and eventually refuse submissions, on behalf of
	 * accounting that does not exist.
	 */
	private _openAsyncSpendClaim(
		paymentHashHex: string,
		amountSats: number,
		part?: string
	): AsyncSpendClaim | undefined {
		if (this._dailySpendLimitSats === undefined) return undefined;
		this._expireAsyncSpendClaims();
		if (
			this._pruneAsyncSpendClaims(MAX_ASYNC_SPEND_CLAIMS - 1) >=
			MAX_ASYNC_SPEND_CLAIMS
		) {
			this.log('warn', 'Async spend claim ledger full; refusing the payment', {
				paymentHash: paymentHashHex,
				reservedClaims: MAX_ASYNC_SPEND_CLAIMS
			});
			throw new BeignetError(
				'SPENDING_LIMIT_EXCEEDED',
				`Too many unsettled async payments: ${MAX_ASYNC_SPEND_CLAIMS} still hold daily budget. Wait for them to settle or to time out.`
			);
		}
		const claim: AsyncSpendClaim = {
			sats: amountSats,
			expiresAt: Date.now() + ASYNC_SPEND_CLAIM_TTL_MS,
			reserved: true,
			...(part !== undefined ? { part } : {})
		};
		const claims = this._asyncSpendClaims.get(paymentHashHex);
		if (claims) claims.push(claim);
		else this._asyncSpendClaims.set(paymentHashHex, [claim]);
		this._pendingSpendSats += amountSats;
		this._persistSpendState();
		return claim;
	}

	/**
	 * Moves one claim from the provisional key sendKeysend opened it under to
	 * the hash the engine chose for it. The engine picks a keysend's preimage,
	 * so its hash is unknown until the send returns, while the reservation has
	 * to hold from admission onwards; a provisional key is never a payment
	 * hash, so no settlement can charge the claim before the move, and a boot
	 * drops any such key it finds persisted.
	 */
	private _rekeyAsyncSpendClaim(
		fromKey: string,
		toKey: string,
		claim: AsyncSpendClaim
	): void {
		const from = this._asyncSpendClaims.get(fromKey);
		if (from) {
			const index = from.indexOf(claim);
			if (index !== -1) from.splice(index, 1);
			if (from.length === 0) this._asyncSpendClaims.delete(fromKey);
		}
		const to = this._asyncSpendClaims.get(toKey);
		if (to) to.push(claim);
		else this._asyncSpendClaims.set(toKey, [claim]);
		this._persistSpendState();
	}

	/**
	 * Forgets one attempt's claim entirely, for a submission the engine threw
	 * on: no payment record was created and no HTLC left the node, so there is
	 * nothing left that could ever settle under this claim. Matched by
	 * identity, so it never takes another attempt's claim, and a no-op once a
	 * synchronous settlement has already charged this one.
	 */
	private _closeAsyncSpendClaim(
		paymentHashHex: string,
		claim: AsyncSpendClaim
	): void {
		const claims = this._asyncSpendClaims.get(paymentHashHex);
		if (!claims) return;
		const index = claims.indexOf(claim);
		if (index === -1) return;
		claims.splice(index, 1);
		if (claims.length === 0) this._asyncSpendClaims.delete(paymentHashHex);
		this._releaseClaimReservation(claim);
		this._persistSpendState();
	}

	/**
	 * Gives one claim's reservation back while keeping its record. For a claim
	 * whose window has passed, and for one the engine reported dispatching
	 * nothing for, or gave up on with nothing out: none should go on pinning
	 * daily budget, and none is proof that no HTLC behind it will ever
	 * settle.
	 */
	private _releaseAsyncSpendClaim(claim: AsyncSpendClaim): void {
		if (this._releaseClaimReservation(claim)) this._persistSpendState();
	}

	/** _releaseAsyncSpendClaim without the write; true when it released. */
	private _releaseClaimReservation(claim: AsyncSpendClaim): boolean {
		if (!claim.reserved) return false;
		claim.reserved = false;
		this._pendingSpendSats -= claim.sats;
		return true;
	}

	/**
	 * What a payment:failed report does to the hash's claims. Every
	 * reservation under the hash goes when nothing is in flight for it any
	 * more (the engine gave up after its last HTLC failed back, or refused
	 * before dispatching): a failed HTLC counts as in flight only until its
	 * removal is irrevocable, and the engine gives up only after that (issue
	 * #989), so the give-up report itself sees none. The records stay, for a
	 * settlement that still arrives and for the boot reconciliation. With an
	 * HTLC still in flight (a cancelPayment on a live HTLC) every claim stays
	 * whole: the HTLC cannot be retracted, and its settle charges a claim.
	 * Nothing is asked of the engine for a hash that holds no reservation.
	 */
	private _releaseAsyncSpendClaimsUnlessInFlight(paymentHash: Buffer): void {
		const claims = this._asyncSpendClaims.get(paymentHash.toString('hex'));
		if (!claims || !claims.some((claim) => claim.reserved)) return;
		if (this.node.hasHtlcInFlight(paymentHash)) return;
		let released = false;
		for (const claim of claims) {
			released = this._releaseClaimReservation(claim) || released;
		}
		if (released) this._persistSpendState();
	}

	/**
	 * Charges one attempt against the daily budget when a payment settles.
	 * Exactly one claim per settlement report, and a repeat terminal event
	 * for a hash with nothing left to charge is a no-op. The engine reports
	 * one settlement per hash and refuses a re-send of a paid hash (#975), so
	 * nothing can ever charge the hash's other claims: their reservations go
	 * in the same write, and they stay as records marked settled so that the
	 * boot reconciliation (see _loadSpendState) does not charge the hash
	 * again.
	 *
	 * With `claim`, that claim and no other: a keysend settled inside the
	 * send charges the claim it opened, and this is a no-op when the handler
	 * in create() already charged it. Otherwise the oldest claim still
	 * holding budget, so a settlement frees a reservation wherever there is
	 * one to free, failing that the oldest record: a settlement whose
	 * reservation lapsed first still spent the money, and the day it lands on
	 * is the day that has to carry it. A claim not yet marked settled is
	 * preferred at each step, so a boot charge lands on the attempt it
	 * belongs to.
	 *
	 * With `actualSats`, the day is charged that, what actually left the
	 * node, rather than the claim's reservation of amount plus fee cap
	 * (issue #1008). An actual above the reservation is charged in full and
	 * logged: it is what a claim persisted by a version that reserved the
	 * amount alone looks like once its payment settles with a fee.
	 */
	private _chargeAsyncSpendClaim(
		paymentHashHex: string,
		opts: { claim?: AsyncSpendClaim; actualSats?: number; whole?: boolean } = {}
	): void {
		const { claim, actualSats, whole } = opts;
		this._expireAsyncSpendClaims();
		const claims = this._asyncSpendClaims.get(paymentHashHex);
		if (!claims || claims.length === 0) return;
		let index: number;
		if (claim) {
			index = claims.indexOf(claim);
			if (index === -1) return;
		} else {
			const rank = (entry: AsyncSpendClaim): number =>
				(entry.reserved ? 0 : 2) + (entry.settled ? 1 : 0);
			index = 0;
			for (let i = 1; i < claims.length; i++) {
				if (rank(claims[i]) < rank(claims[index])) index = i;
			}
		}
		const [charged] = claims.splice(index, 1);
		for (const rest of claims) {
			rest.settled = true;
			this._releaseClaimReservation(rest);
		}
		if (claims.length === 0) this._asyncSpendClaims.delete(paymentHashHex);
		// Released before the spend is recorded, so a concurrent
		// _checkSpendLimit never sees the same sats counted twice. The record
		// is the one write for all of it.
		this._releaseClaimReservation(charged);
		// A payment sent in parts (issue #2098, step 9) is charged its parts
		// together, above any one claim by design.
		if (actualSats !== undefined && actualSats > charged.sats && !whole) {
			this.log(
				'warn',
				'Payment settled above its reservation; charged in full',
				{
					paymentHash: paymentHashHex,
					reservedSats: charged.sats,
					sentSats: actualSats
				}
			);
		}
		this._recordSpend(actualSats ?? charged.sats);
	}

	/**
	 * Gives back the reservation of every claim whose window has passed. Called
	 * wherever the ledger is read or written, so the accounting needs no timer
	 * of its own. The records stay: see _releaseAsyncSpendClaim.
	 */
	private _expireAsyncSpendClaims(persist = true): void {
		const now = Date.now();
		let released = false;
		for (const claims of this._asyncSpendClaims.values()) {
			for (const claim of claims) {
				if (claim.reserved && claim.expiresAt <= now) {
					released = this._releaseClaimReservation(claim) || released;
				}
			}
		}
		if (released && persist) this._persistSpendState();
	}

	private _countAsyncSpendClaims(): number {
		let total = 0;
		for (const claims of this._asyncSpendClaims.values())
			total += claims.length;
		return total;
	}

	/**
	 * Trims the ledger to `target` claims by forgetting the oldest records that
	 * no longer reserve anything, and returns what it could get the count down
	 * to. All such a record can still do is charge a late settlement, and the
	 * newer ones are the likelier to see one.
	 *
	 * Reserved claims are never dropped: that would release budget an
	 * outstanding HTLC can still spend. When only those are left the count
	 * stays above the target and the caller refuses the submission instead.
	 */
	private _pruneAsyncSpendClaims(target: number): number {
		let count = this._countAsyncSpendClaims();
		if (count <= target) return count;
		const before = count;
		// Map iteration is insertion-ordered, so this walks the hashes oldest
		// first, and each hash's own claims oldest first within it.
		for (const [paymentHashHex, claims] of this._asyncSpendClaims) {
			for (let i = 0; i < claims.length && count > target; ) {
				if (claims[i].reserved) {
					i++;
					continue;
				}
				claims.splice(i, 1);
				count--;
			}
			if (claims.length === 0) this._asyncSpendClaims.delete(paymentHashHex);
			if (count <= target) break;
		}
		if (count < before) this._persistSpendState();
		return count;
	}

	/**
	 * Writes the ledger (the day's counters and every open claim) under
	 * DAILY_SPEND_STATE_KEY, after every mutation, so a restart within the
	 * UTC day resumes the day's total and the claims still waiting on a
	 * settlement (issue #977). Nothing is written when no limit is
	 * configured: the ledger is then read by nobody. A write that fails is
	 * logged and does not fail the payment that caused it; the next mutation
	 * writes the whole ledger again.
	 */
	private _persistSpendState(strict = false): void {
		if (this._dailySpendLimitSats === undefined) return;
		// A daemon that has not opened its database has nowhere to write.
		const storage = this.storage as
			| (IStorageBackend & IWalletDataStorage)
			| undefined;
		if (!storage) return;
		const claims: PersistedDailySpendState['claims'] = {};
		for (const [paymentHashHex, list] of this._asyncSpendClaims) {
			if (list.length > 0) claims[paymentHashHex] = list;
		}
		const state: PersistedDailySpendState = {
			resetTime: this._dailySpendResetTime,
			totalSats: this._dailySpentSats,
			lightningSats: this._dailySpentLightningSats,
			onchainSats: this._dailySpentOnchainSats,
			claims
		};
		try {
			storage.saveMetadata(DAILY_SPEND_STATE_KEY, JSON.stringify(state));
		} catch (err) {
			if (strict) throw err;
			this.log('warn', 'Could not persist the daily spend ledger', {
				error: err instanceof Error ? err.message : String(err)
			});
		}
	}

	/**
	 * Restores the ledger persisted under DAILY_SPEND_STATE_KEY, at boot and
	 * again when initNode runs for a resumed or restored database (issue
	 * #977). What the process held in memory is dropped first: the row is
	 * the ledger from here on.
	 *
	 * The day's counters are adopted when the stored day has not ended (now
	 * is before its resetTime) and that resetTime is no later than the next
	 * midnight UTC from now (a row written under a clock set into the future
	 * would otherwise keep the counters from ever resetting once the clock
	 * is corrected); any other row starts the day at zero, as the midnight
	 * reset would have. Each stored claim is then reconciled with what the
	 * node knows of its hash, since the settlement it waits on may have
	 * landed, or become impossible, while the process was down:
	 * - the payment settled (its OUTGOING record is COMPLETED, in memory or
	 *   in the durable row, or a preimage is known): the hash's claims come
	 *   back without their reservations, since nothing can settle under them
	 *   any more, and one claim not yet marked settled is charged now, as the
	 *   payment:sent handler would have and at the same figure (the amount
	 *   plus the fee the record says was paid, the reservation when it cannot
	 *   say; issue #1008), the rest being marked settled so that no later
	 *   boot charges the same settlement again;
	 * - the record is FAILED or gone and no HTLC is in flight for the hash:
	 *   nothing can settle under the claim any more, so it is dropped and
	 *   its reservation is not restored;
	 * - otherwise (the record is PENDING, or an HTLC is still out) the claim
	 *   is restored as stored, reservation and expiry included, so the settle
	 *   charges it and the expiry sweep or the give-up report releases it.
	 * Every claim is back in the ledger before anything is charged, so no
	 * write during the restore is a partial ledger. A row that cannot be read
	 * or parsed is logged and starts the day at zero with no claims; a claim
	 * that fails the shape check is dropped.
	 */
	private _loadSpendState(): void {
		for (const claims of this._asyncSpendClaims.values()) {
			for (const claim of claims) this._releaseClaimReservation(claim);
		}
		this._asyncSpendClaims.clear();
		this._dailySpendResetTime = 0;
		this._dailySpentSats = 0;
		this._dailySpentLightningSats = 0;
		this._dailySpentOnchainSats = 0;

		let stored: Partial<PersistedDailySpendState> | undefined;
		try {
			const raw = this.storage.loadMetadata(DAILY_SPEND_STATE_KEY);
			if (raw) stored = JSON.parse(raw) as Partial<PersistedDailySpendState>;
		} catch (err) {
			this.log(
				'warn',
				'Could not read the persisted daily spend ledger; the day starts at zero',
				{ error: err instanceof Error ? err.message : String(err) }
			);
		}
		const nonNegative = (value: unknown): value is number =>
			typeof value === 'number' && Number.isFinite(value) && value >= 0;
		if (
			stored &&
			nonNegative(stored.resetTime) &&
			Date.now() < stored.resetTime &&
			stored.resetTime <= nextUtcMidnight() &&
			nonNegative(stored.totalSats) &&
			nonNegative(stored.lightningSats) &&
			nonNegative(stored.onchainSats)
		) {
			this._dailySpendResetTime = stored.resetTime;
			this._dailySpentSats = stored.totalSats;
			this._dailySpentLightningSats = stored.lightningSats;
			this._dailySpentOnchainSats = stored.onchainSats;
		} else {
			// Written with the rest of the restore below.
			this._resetDailySpendIfNeeded(false);
		}

		const isClaim = (value: unknown): value is AsyncSpendClaim => {
			const entry = value as Partial<AsyncSpendClaim> | null;
			return (
				typeof entry === 'object' &&
				entry !== null &&
				nonNegative(entry.sats) &&
				typeof entry.expiresAt === 'number' &&
				Number.isFinite(entry.expiresAt) &&
				typeof entry.reserved === 'boolean' &&
				(entry.settled === undefined || typeof entry.settled === 'boolean') &&
				(entry.part === undefined ||
					(typeof entry.part === 'string' &&
						/^[0-9a-f]{64}:offered-(0|[1-9][0-9]*)$/.test(entry.part)))
			);
		};
		let restored = 0;
		let charged = 0;
		let dropped = 0;
		const toCharge: string[] = [];
		const rows =
			stored?.claims && typeof stored.claims === 'object'
				? Object.entries(stored.claims)
				: [];
		for (const [paymentHashHex, list] of rows) {
			const total = Array.isArray(list) ? list.length : 0;
			const claims = Array.isArray(list) ? list.filter(isClaim) : [];
			dropped += total - claims.length;
			if (claims.length === 0) continue;
			if (!/^[0-9a-f]{64}$/.test(paymentHashHex)) {
				dropped += claims.length;
				continue;
			}
			const paymentHash = Buffer.from(paymentHashHex, 'hex');
			const outcome = this._spendClaimOutcomeAtBoot(
				paymentHash,
				paymentHashHex
			);
			if (outcome === 'gone') {
				dropped += claims.length;
				continue;
			}
			// Copied field by field: only the claim's own fields come back
			// from disk. A settled hash's claims come back unreserved.
			// Issue #2098, step 9: the claim of a part that is no longer listed
			// (never sent, at the node's restore) or listed failed holds
			// nothing, while the payment's other parts still hold theirs.
			const partEnded = (part: string | undefined): boolean => {
				if (part === undefined || outcome === 'settled') return false;
				try {
					const listed = this.node
						.getAuxiliaryPaymentHtlcs(paymentHash)
						.find((entry) => assetPartKey(entry) === part);
					return !listed || listed.failed === true;
				} catch {
					return false;
				}
			};
			const kept = claims.map(
				(entry): AsyncSpendClaim => ({
					sats: entry.sats,
					expiresAt: entry.expiresAt,
					reserved:
						entry.reserved && outcome !== 'settled' && !partEnded(entry.part),
					...(entry.settled ? { settled: true } : {}),
					...(entry.part !== undefined ? { part: entry.part } : {})
				})
			);
			this._asyncSpendClaims.set(paymentHashHex, kept);
			for (const entry of kept) {
				if (entry.reserved) this._pendingSpendSats += entry.sats;
			}
			restored += kept.length;
			if (outcome === 'settled' && kept.some((entry) => !entry.settled)) {
				toCharge.push(paymentHashHex);
			}
		}
		// Only once every claim is back, so each charge writes the whole
		// ledger. Charged at what the record says left the node, as a live
		// settle is; the reservation (amount plus fee cap) only when no record
		// can say (issue #1008).
		for (const paymentHashHex of toCharge) {
			const record = this._settledRecordAtBoot(paymentHashHex);
			const parts = this._assetPartsSpendSats(
				Buffer.from(paymentHashHex, 'hex')
			);
			this._chargeAsyncSpendClaim(paymentHashHex, {
				actualSats: parts ?? (record ? sentSats(record) : undefined),
				...(parts !== undefined ? { whole: true } : {})
			});
			charged++;
		}
		this._expireAsyncSpendClaims(false);
		this._persistSpendState();
		if (stored) {
			this.log('info', 'Daily spend ledger restored', {
				spentSats: this._dailySpentSats,
				resetsAt: this._dailySpendResetTime,
				claimsRestored: restored,
				settledWhileDown: charged,
				claimsDropped: dropped
			});
		}
	}

	/**
	 * The record of a hash the boot reconciliation is about to charge, for
	 * the figure to charge it at: the in-memory record when the engine still
	 * holds one, else the durable row. Undefined when neither can be read,
	 * which charges the reservation (issue #1008).
	 */
	private _settledRecordAtBoot(
		paymentHashHex: string
	): IPaymentInfo | undefined {
		const inMemory = this.node.getPayment(Buffer.from(paymentHashHex, 'hex'));
		if (inMemory) return inMemory;
		try {
			return this.storage.loadPayment(paymentHashHex) ?? undefined;
		} catch {
			return undefined;
		}
	}

	/**
	 * What the node knows of a stored claim's payment at boot: 'settled' when
	 * the HTLC view or the durable row reports the hash paid, judged the way
	 * the engine judges a duplicate (#975) except that a keysend row's own
	 * preimage is not proof (#1161); 'live' while the record is
	 * PENDING or an HTLC is still out for it; 'gone' otherwise. A durable row
	 * that cannot be read is logged and reads as live: a reservation kept too
	 * long is the safe side of that error.
	 */
	private _spendClaimOutcomeAtBoot(
		paymentHash: Buffer,
		paymentHashHex: string
	): 'settled' | 'live' | 'gone' {
		const view = this.node.getOutgoingHtlcs(paymentHash);
		if (view.preimage || view.status === PaymentStatus.COMPLETED) {
			return 'settled';
		}
		try {
			const durable = this.storage.loadPayment(paymentHashHex);
			if (
				durable?.direction === PaymentDirection.OUTGOING &&
				(durable.status === PaymentStatus.COMPLETED ||
					// One to this node itself: the preimage was its own all along.
					(!durable.itself &&
						// A keysend row holds the preimage its sender picked before the
						// HTLC went out. A learned one is saved as its own row first.
						((durable.preimage !== undefined &&
							durable.metadata?._keysend !== 'true') ||
							this.storage.loadPreimage(paymentHashHex) !== null)))
			) {
				return 'settled';
			}
		} catch (err) {
			this.log(
				'warn',
				'Could not read a payment record for the daily spend ledger; keeping its claim',
				{
					paymentHash: paymentHashHex,
					error: err instanceof Error ? err.message : String(err)
				}
			);
			return 'live';
		}
		if (
			view.status === PaymentStatus.PENDING ||
			this.node.hasHtlcInFlight(paymentHash)
		) {
			return 'live';
		}
		return 'gone';
	}

	/**
	 * Returns the on-chain amount+fee an external send is judged on by the
	 * per-payment and daily limits, computed from the transaction the wallet
	 * just built. FAIL CLOSED: when a limit is configured and the built fee
	 * cannot be read as a finite non-negative number, the send is rejected
	 * rather than checked against an understated total.
	 */
	private _builtOnchainTotalSats(amountSats: number): number {
		const feeSats = this.wallet.transaction?.data?.fee;
		if (!Number.isFinite(feeSats) || feeSats < 0) {
			if (
				this._dailySpendLimitSats !== undefined ||
				this._maxPaymentSats !== undefined
			) {
				throw new BeignetError(
					'SPENDING_LIMIT_EXCEEDED',
					'Unable to determine the transaction fee for the spend limit checks; refusing to send'
				);
			}
			return amountSats;
		}
		return amountSats + feeSats;
	}

	getDailySpendInfo(): {
		limitSats: number | null;
		spentSats: number;
		remainingSats: number;
		pendingSats: number;
		resetsAt: number;
		totalSats: number;
		lightningSats: number;
		onchainSats: number;
	} {
		this._resetDailySpendIfNeeded();
		// The same sweep _checkSpendLimit runs, so the reservation reported is
		// the one the next admission is judged against.
		this._expireAsyncSpendClaims();
		const limit = this._dailySpendLimitSats ?? null;
		const pendingSats = this._pendingSpendSats;
		return {
			// Back-compat fields (spentSats == totalSats):
			limitSats: limit,
			spentSats: this._dailySpentSats,
			// What the next admission can still pass: the day's total and the
			// budget in-flight payments still hold both count against it.
			remainingSats:
				limit !== null
					? Math.max(0, limit - this._dailySpentSats - pendingSats)
					: Infinity,
			// Held by payments still in flight (issue #977): a claim opened at
			// admission that no settlement, failure or expiry has released.
			pendingSats,
			resetsAt: this._dailySpendResetTime,
			// Breakdown: the limit is a single combined LN + onchain budget.
			totalSats: this._dailySpentSats,
			lightningSats: this._dailySpentLightningSats,
			onchainSats: this._dailySpentOnchainSats
		};
	}

	// ─────────────── Drain Mode ───────────────

	setDraining(enabled: boolean): void {
		this._draining = enabled;
	}

	isDraining(): boolean {
		return this._draining;
	}

	hasPendingPayments(): boolean {
		// A restore-pending daemon has no node and therefore no payments; the
		// stop route's drain poll must not crash on it.
		if (this._restorePending) return false;
		// A direct-funding exchange holds an HTTP request open across a witness
		// that may already be broadcast. Shutting down under one loses the only
		// response the caller has, and it falls back to a second payment.
		if ((this.directFundingSender?.inFlight() ?? 0) > 0) return true;
		// A swap whose funding or refund is owed to the network must see it out.
		if ((this.node.getSwapProvider()?.inFlightFundings() ?? 0) > 0) return true;
		// Issue #2098, step 7: so must a forward with an asset leg, and the
		// ends of its legs its host has not taken yet: a build without such
		// forwards keeps none of them. Drain mode refuses new ones
		// (admitAssetForward), so those in flight end.
		if (this._gatesAssetPayments && this.assetForwardsInFlight()) return true;
		// #2187 Step 6d (1.3 with v1.1 MUST-2): so does any channel of the
		// private splice profile that an earlier build could not finish; a
		// read that throws holds. Only the drain moves anything (`move`).
		if (this._gatesAssetPayments) {
			try {
				if (this.node.assetPaymentsDrain(!!this._draining).length > 0)
					return true;
			} catch {
				return true;
			}
		}
		const payments = this.node.listPayments();
		return payments.some((p) => p.status === 'PENDING');
	}

	/**
	 * The channels of the private splice profile that still hold a drained
	 * stop, each with its holds (#2187 Step 6d, 1.3 with v1.1 MUST-2): the
	 * engine's `assetPaymentsDrain`, read without moving anything, with hex
	 * ids. `[]` on a node without asset channels or without a node (a
	 * pending restore); a read that throws answers the zero id with
	 * `unreadable`.
	 */
	drainHolds(): { channelId: string; holds: string[] }[] {
		if (!this._gatesAssetPayments || this._restorePending) return [];
		try {
			return this.node
				.assetPaymentsDrain(false)
				.map((e): { channelId: string; holds: string[] } => ({
					channelId: e.channelId.toString('hex'),
					holds: [...e.holds]
				}));
		} catch {
			return [{ channelId: '00'.repeat(32), holds: ['unreadable'] }];
		}
	}

	/**
	 * Issue #2098, step 7: whether an asset channel of the node has a forward
	 * with an asset leg in flight, or an end of one its host has not taken
	 * (getAuxiliaryChannelInfo's forwardsInFlight and
	 * undeliveredForwardLegEnds). A node that cannot answer has none.
	 */
	private assetForwardsInFlight(): boolean {
		try {
			return this.node.listChannels().some((channel) => {
				if (channel.auxiliary !== true) return false;
				const info = this.node.getAuxiliaryChannelInfo(channel.channelId);
				return (
					(info?.forwardsInFlight ?? 0) > 0 ||
					(info?.undeliveredForwardLegEnds ?? 0) > 0
				);
			});
		} catch {
			return false;
		}
	}

	private _checkDraining(): void {
		if (this._draining) {
			throw new BeignetError(
				'SERVICE_DRAINING',
				'Node is draining — no new payments accepted'
			);
		}
	}

	// ─────────────── Payment Validation ───────────────

	/**
	 * Pre-flight validation: checks whether a BOLT 11 payment is likely to
	 * succeed. Combines invoice decoding, amount limits, spending limits,
	 * channel capacity, invoice expiry, and route availability into a single
	 * structured response. Never throws: it always returns a
	 * PaymentValidation result.
	 *
	 * The limit checks are judged as payInvoice judges them (issue #1008): on
	 * the amount plus the routing-fee cap, `maxFeeSats` when given and the
	 * default for the amount otherwise. Previews BOLT 11 payments only; it
	 * says nothing about keysend, offers or sendToRoute.
	 */
	validatePayment(
		bolt11: string,
		amountSats?: number,
		maxFeeSats?: number
	): PaymentValidation {
		const checks: PaymentValidationCheck[] = [];
		let decoded: ReturnType<typeof decodeInvoice> | null = null;
		let decodedInfo: DecodedInvoice | undefined;

		// 1. Decode invoice
		try {
			decoded = decodeInvoice(bolt11);
			decodedInfo = this.decodeInvoice(bolt11);
			checks.push({
				name: 'INVOICE_DECODE',
				status: 'OK',
				message: 'Invoice decoded successfully'
			});
		} catch (err: unknown) {
			const msg = err instanceof Error ? err.message : 'Unknown decode error';
			checks.push({
				name: 'INVOICE_DECODE',
				status: 'FAIL',
				message: `Invalid invoice: ${msg}`
			});
			return this._buildValidationResult(checks, decodedInfo);
		}

		// The amount payInvoice would admit and the engine would pay, so the
		// preview cannot report limits for an amount nobody will spend (#528).
		const effectiveAmountSats =
			decoded.amountMsat !== undefined
				? spendLimitSats(decoded.amountMsat)
				: amountSats;

		// 2. Amount specified
		if (effectiveAmountSats === undefined || effectiveAmountSats <= 0) {
			checks.push({
				name: 'AMOUNT',
				status: 'FAIL',
				message:
					'No amount specified and invoice has no amount — provide amountSats'
			});
		} else {
			checks.push({
				name: 'AMOUNT',
				status: 'OK',
				message: `Amount: ${effectiveAmountSats} sats`
			});
		}

		// 3. Invoice expiry
		if (decoded.timestamp !== undefined && decoded.expiry !== undefined) {
			const expiresAt = Number(decoded.timestamp) + Number(decoded.expiry);
			const nowSecs = Math.floor(Date.now() / 1000);
			if (nowSecs >= expiresAt) {
				checks.push({
					name: 'EXPIRY',
					status: 'FAIL',
					message: 'Invoice has expired'
				});
			} else {
				const remainingSecs = expiresAt - nowSecs;
				if (remainingSecs < 120) {
					checks.push({
						name: 'EXPIRY',
						status: 'WARN',
						message: `Invoice expires in ${remainingSecs}s — may timeout during payment`
					});
				} else {
					checks.push({
						name: 'EXPIRY',
						status: 'OK',
						message: `Invoice valid for ${remainingSecs}s`
					});
				}
			}
		} else {
			checks.push({ name: 'EXPIRY', status: 'OK', message: 'No expiry set' });
		}

		if (effectiveAmountSats !== undefined && effectiveAmountSats > 0) {
			// The fee cap payInvoice would send under, and the amount plus that
			// cap, which is what both limits are judged on (issue #1008). A cap
			// that payInvoice would refuse is previewed as the default rather
			// than thrown on: this method never throws.
			const payAmountMsat =
				decoded.amountMsat ??
				(Number.isSafeInteger(amountSats) && amountSats! > 0
					? BigInt(amountSats!) * 1000n
					: undefined);
			const capMsat =
				maxFeeSats !== undefined &&
				Number.isSafeInteger(maxFeeSats) &&
				maxFeeSats >= 0
					? BigInt(maxFeeSats) * 1000n
					: defaultMaxFeeMsat(payAmountMsat ?? 0n);
			const admissionSats =
				payAmountMsat !== undefined
					? spendLimitSats(payAmountMsat + capMsat)
					: effectiveAmountSats;
			const feeCapSats = admissionSats - effectiveAmountSats;
			const withFees = `Amount ${effectiveAmountSats} sats plus up to ${feeCapSats} sats in routing fees`;

			// 4. Per-payment limit
			if (
				this._maxPaymentSats !== undefined &&
				effectiveAmountSats > this._maxPaymentSats
			) {
				checks.push({
					name: 'MAX_PAYMENT',
					status: 'FAIL',
					message: `Amount ${effectiveAmountSats} sats exceeds per-payment limit of ${this._maxPaymentSats} sats`
				});
			} else if (
				this._maxPaymentSats !== undefined &&
				admissionSats > this._maxPaymentSats
			) {
				checks.push({
					name: 'MAX_PAYMENT',
					status: 'FAIL',
					message: `${withFees} exceeds per-payment limit of ${this._maxPaymentSats} sats; lower maxFeeSats or the amount`
				});
			} else if (this._maxPaymentSats !== undefined) {
				checks.push({
					name: 'MAX_PAYMENT',
					status: 'OK',
					message: `Within per-payment limit (${this._maxPaymentSats} sats) with up to ${feeCapSats} sats in routing fees`
				});
			}

			// 5. Daily spending limit
			if (this._dailySpendLimitSats !== undefined) {
				this._resetDailySpendIfNeeded();
				// Same sweep _checkSpendLimit runs, so the preview reports the
				// budget the real check would apply.
				this._expireAsyncSpendClaims();
				const effectiveSpent = this._dailySpentSats + this._pendingSpendSats;
				const remaining = Math.max(
					0,
					this._dailySpendLimitSats - effectiveSpent
				);
				if (effectiveAmountSats > remaining) {
					checks.push({
						name: 'DAILY_LIMIT',
						status: 'FAIL',
						message: `Amount ${effectiveAmountSats} sats exceeds daily remaining of ${remaining} sats`
					});
				} else if (admissionSats > remaining) {
					checks.push({
						name: 'DAILY_LIMIT',
						status: 'FAIL',
						message: `${withFees} exceeds daily remaining of ${remaining} sats; lower maxFeeSats or the amount`
					});
				} else {
					checks.push({
						name: 'DAILY_LIMIT',
						status: 'OK',
						message: `Within daily limit (${remaining} sats remaining) with up to ${feeCapSats} sats in routing fees`
					});
				}
			}

			// 6. Channel capacity
			const capacity = this.canSend(effectiveAmountSats);
			if (!capacity.canSend) {
				checks.push({
					name: 'CAPACITY',
					status: 'FAIL',
					message: `Insufficient outbound capacity. Available: ${capacity.availableSats} sats, needed: ${effectiveAmountSats} sats`
				});
			} else {
				checks.push({
					name: 'CAPACITY',
					status: 'OK',
					message: `Sufficient capacity (${capacity.availableSats} sats available)`
				});
			}

			// 7. Route availability
			const estimate = this.estimatePayment(bolt11, amountSats);
			if (estimate === null) {
				checks.push({
					name: 'ROUTE',
					status: 'WARN',
					message: 'No route found — payment may fail or require MPP'
				});
			} else if (estimate.successProbabilityPct < 50) {
				checks.push({
					name: 'ROUTE',
					status: 'WARN',
					message: `Low success probability: ${estimate.successProbabilityPct}% (estimated fee: ${estimate.estimatedFeeSats} sats, ${estimate.hopCount} hops)`
				});
			} else {
				checks.push({
					name: 'ROUTE',
					status: 'OK',
					message: `Route found: ${estimate.successProbabilityPct}% probability, ~${estimate.estimatedFeeSats} sats fee, ${estimate.hopCount} hops`
				});
			}
		}

		// 8. Draining check
		if (this._draining) {
			checks.push({
				name: 'SERVICE_STATE',
				status: 'FAIL',
				message: 'Node is draining — no new payments accepted'
			});
		}

		// 9. Active channels check. An asset channel is no channel for the
		// payment of an invoice.
		const readyChannels = this.getReadyChannels().filter((ch) => !ch.auxiliary);
		if (readyChannels.length === 0) {
			checks.push({
				name: 'CHANNELS',
				status: 'FAIL',
				message: 'No active channels — cannot send payments'
			});
		}

		return this._buildValidationResult(checks, decodedInfo);
	}

	private _buildValidationResult(
		checks: PaymentValidationCheck[],
		invoice?: DecodedInvoice
	): PaymentValidation {
		const hasFail = checks.some((c) => c.status === 'FAIL');
		const hasWarn = checks.some((c) => c.status === 'WARN');
		const status: PaymentValidationStatus = hasFail
			? 'FAIL'
			: hasWarn
			? 'WARN'
			: 'OK';

		const failMessages = checks
			.filter((c) => c.status === 'FAIL')
			.map((c) => c.message);
		const warnMessages = checks
			.filter((c) => c.status === 'WARN')
			.map((c) => c.message);

		let summary: string;
		if (hasFail) {
			summary = `Payment blocked: ${failMessages.join('; ')}`;
		} else if (hasWarn) {
			summary = `Payment may succeed with warnings: ${warnMessages.join('; ')}`;
		} else {
			summary = 'All checks passed — payment is likely to succeed';
		}

		return { status, summary, checks, invoice };
	}

	// ─────────────── Payments ───────────────

	/**
	 * The absolute HTLC expiry ceiling a caller's `cltvLimit` means right now
	 * (#751): the current tip plus the limit. A swap provider paying the
	 * counterparty's invoice needs every HTLC of the payment to expire before
	 * the on-chain refund opens, and only the engine knows the route's total
	 * delta, so the bound has to reach it rather than be judged on the
	 * decoded invoice. Undefined when no limit was asked for.
	 */
	private _cltvCeiling(cltvLimit: number | undefined): number | undefined {
		if (cltvLimit === undefined) return undefined;
		if (!Number.isSafeInteger(cltvLimit) || cltvLimit < 1) {
			throw new BeignetError(
				'INVALID_PARAMS',
				'cltvLimit must be a positive integer number of blocks'
			);
		}
		const height = this.node.getCurrentBlockHeight();
		if (!(height > 0)) {
			throw new BeignetError(
				'CHAIN_NOT_SYNCED',
				'cltvLimit needs the current block height, which is not known yet'
			);
		}
		return height + cltvLimit;
	}

	/**
	 * The PAYMENT_TIMEOUT a blocking payment rejects with once its wait is
	 * over, after failing the record only when nothing is out for it (issue
	 * #976). BOLT 2 has no way to retract an update_add_htlc: an HTLC still
	 * offered can settle after the clock, so such a record stays PENDING
	 * until it resolves rather than reading FAILED in between, and the
	 * message says so, because a caller that reads a timeout as a failure
	 * and pays again is refused (#975) but must not be told it failed. No
	 * further route is tried for it: the engine freezes its retries, so a
	 * later update_fail_htlc ends it (FAILED, payment:failed) rather than
	 * dispatching a retry outside this call's admission and accounting; an
	 * HTLC whose on-chain timeout resolves ends it the same way. A ghost
	 * record, with no HTLC out, is failed as before, and the caller's claim
	 * on the daily budget follows the record (issue #977): a failed ghost
	 * dispatched nothing that could settle under it, so its reservation
	 * goes (the record stays, as for a failure the engine reports by
	 * return); with an HTLC still out the claim stays whole, for the
	 * payment:sent handler in create() to charge when the HTLC settles, or
	 * the expiry sweep to release.
	 */
	private _paymentTimeout(
		paymentHash: Buffer,
		what: 'Payment' | 'Keysend',
		timeoutMs: number,
		claim?: AsyncSpendClaim
	): BeignetError {
		const failed = this.node.failPaymentUnlessInFlight(paymentHash);
		if (failed && claim) this._releaseAsyncSpendClaim(claim);
		const err = new BeignetError(
			'PAYMENT_TIMEOUT',
			failed
				? `${what} timed out after ${timeoutMs}ms`
				: `${what} timed out after ${timeoutMs}ms; an HTLC is still in flight and the payment stays PENDING until it resolves; no further route is tried after the timeout`
		);
		err.paymentHash = paymentHash.toString('hex');
		return err;
	}

	/**
	 * The BeignetError for a refusal the engine threw out of a send: its
	 * LightningErrorCode through ENGINE_PAYMENT_ERROR_CODES, or PAYMENT_FAILED
	 * for a throw with no code. The message is never read. One mapping for every
	 * payment method (issue #991): sendPaymentAsync used to let the engine's
	 * LightningPaymentError through untouched, and the daemon, seeing no
	 * BeignetError, answered PAYMENT_FAILED with a 502 that told an agent to
	 * retry a payment that was already made. A BeignetError passes through.
	 */
	private _toBeignetPaymentError(err: unknown): BeignetError {
		if (err instanceof BeignetError) return err;
		const msg = err instanceof Error ? err.message : String(err);
		// The caller's own arguments, such as metadata the recovery guardians
		// could not hold.
		if (err instanceof InvalidRequestError) {
			return new BeignetError(BeignetErrorCode.INVALID_PARAMS, msg);
		}
		let code: BeignetErrorCodeValue = 'PAYMENT_FAILED';
		if (err instanceof Error && 'code' in err) {
			const lpErr = err as { code: string };
			code = ENGINE_PAYMENT_ERROR_CODES[lpErr.code] || 'PAYMENT_FAILED';
		}
		return new BeignetError(code, msg);
	}

	/**
	 * Pay a BOLT 11 invoice and wait for its outcome, at most timeoutMs. At
	 * the timeout the payment is failed only when no HTLC is out for it; with
	 * one still in flight the record stays PENDING until that HTLC resolves,
	 * and the PAYMENT_TIMEOUT says so (issue #976). A hash that was paid or
	 * still has an HTLC out is refused as DUPLICATE_PAYMENT (#975).
	 *
	 * The fee cap is maxFeeSats OR maxFeeMsat, never both: maxFeeMsat lets a
	 * caller cap at an exact quote such as estimatePayment's estimatedFeeMsat
	 * (issue #998).
	 */
	quotePayAll(bolt11: string, maxFeeMsat: number | string): PayAllQuote {
		try {
			const quote = this.node.quotePayAll(
				bolt11,
				requireMsatValue(maxFeeMsat, 'maxFeeMsat')
			);
			return {
				...quote,
				debitMsat: quote.debitMsat.toString(),
				maxFeeMsat: quote.maxFeeMsat.toString(),
				minRecipientMsat: quote.minRecipientMsat.toString(),
				remainderMsat: quote.remainderMsat.toString()
			};
		} catch (err) {
			throw this._toBeignetPaymentError(err);
		}
	}

	async payInvoiceAll(
		bolt11: string,
		debitMsat: number | string,
		maxFeeMsat: number | string,
		timeoutMs = 60_000
	): Promise<PaymentInfo> {
		this._checkDraining();
		if (this.isGraphRestoring()) await this.whenGraphRestored();
		const decoded = decodeInvoiceInput(bolt11);
		const debit = requireMsatValue(debitMsat, 'debitMsat');
		const feeCap = requireMsatValue(maxFeeMsat, 'maxFeeMsat');
		if (debit <= 0n || debit > 0xffffffffffffffffn || feeCap >= debit) {
			throw new BeignetError(
				'INVALID_PARAMS',
				'Pay-all requires a positive u64 debitMsat and maxFeeMsat below it'
			);
		}
		if (
			!Number.isSafeInteger(timeoutMs) ||
			timeoutMs < 1 ||
			timeoutMs > 2_147_483_647
		) {
			throw new BeignetError(
				'INVALID_PARAMS',
				'timeoutMs must be a positive timer duration'
			);
		}
		// The debit already includes the fee. Reserve it exactly once.
		const claim = this._admitLightningSpend(
			decoded.paymentHash.toString('hex'),
			debit,
			0n
		);
		return this.waitForInvoicePayment(
			decoded.paymentHash,
			timeoutMs,
			claim,
			() => {
				this.node.sendPayAll(bolt11, debit, feeCap);
			}
		);
	}

	/**
	 * Pay a BOLT 11 invoice and wait until it settles, fails or times out.
	 * src/cli/README.md describes the timeout and fee-cap rules.
	 */
	payInvoice(bolt11: string, opts?: IPayInvoiceOptions): Promise<PaymentInfo>;
	/**
	 * @deprecated Pass an {@link IPayInvoiceOptions} object after the
	 * invoice. Removed in the next major release.
	 */
	payInvoice(
		bolt11: string,
		timeoutMs?: number,
		maxFeeSats?: number,
		amountSats?: number,
		metadata?: Record<string, string>,
		cltvLimit?: number,
		maxFeeMsat?: number | string
	): Promise<PaymentInfo>;
	async payInvoice(
		bolt11: string,
		opts?: IPayInvoiceOptions | number,
		maxFeeSats?: number,
		amountSats?: number,
		metadata?: Record<string, string>,
		cltvLimit?: number,
		maxFeeMsat?: number | string
	): Promise<PaymentInfo> {
		const options = payInvoiceOptions(opts, {
			maxFeeSats,
			amountSats,
			metadata,
			cltvLimit,
			maxFeeMsat
		});
		return this._payInvoice(bolt11, options);
	}

	private async _payInvoice(
		bolt11: string,
		{
			timeoutMs = 60_000,
			maxFeeSats,
			amountSats,
			metadata,
			cltvLimit,
			maxFeeMsat: maxFeeMsatCap
		}: IPayInvoiceOptions
	): Promise<PaymentInfo> {
		this._checkDraining();
		if (this.isGraphRestoring()) await this.whenGraphRestored();
		// Decode to get paymentHash for event matching
		const decoded = decodeInvoiceInput(bolt11);
		const paymentHashHex = decoded.paymentHash.toString('hex');

		// Converted BEFORE the spend accounting below, not after it. Every
		// decrement of _pendingSpendSats lives inside the Promise executor
		// further down, which a RangeError out of BigInt() never reaches: the
		// counter would stay raised for the life of the process, and once it
		// passed dailySpendLimit _checkSpendLimit would refuse every real
		// payment until the daemon restarted (issue #474).
		const amountMsat =
			amountSats !== undefined
				? BigInt(requireNonNegativeSafeInteger(amountSats, 'amountSats')) *
				  1000n
				: undefined;
		// What the engine will actually pay rather than what the caller asked
		// for (#528), and the fee cap on top of it: the caller's, or the
		// default for that amount (#1008).
		const payAmountMsat = decoded.amountMsat ?? amountMsat;
		const maxFeeMsat = resolveMaxFeeMsat(
			maxFeeSats,
			maxFeeMsatCap,
			payAmountMsat
		);
		// Judged here, before any reservation, for the same reason as the
		// conversions above: a refused bound must leave nothing raised.
		const maxCltvExpiryHeight = this._cltvCeiling(cltvLimit);

		// This attempt's claim on the daily budget, opened before the send and
		// charged by the payment:sent handler in create() rather than by the
		// listener below, which may be gone by the time the settlement lands
		// (a timeout with the HTLC still out, or a restart): one persisted
		// ledger, one charger (issue #977). Its reservation is held for the
		// whole in-flight window, which is what stops two concurrent payments
		// both passing the daily limit before either is charged.
		//
		// The claims an earlier attempt on this hash already holds stay where
		// they are, reservations and all. The engine refuses this attempt
		// while any HTLC of that one is still out or once it paid (#975);
		// when it does dispatch, its HTLC is a new one beside the resolved
		// ones rather than a replacement, and the engine reports at most one
		// settlement for the hash (it emits nothing further for a hash it has
		// marked completed), so the rest have to go on holding budget on
		// their own account.
		const claim = this._admitLightningSpend(
			paymentHashHex,
			payAmountMsat,
			maxFeeMsat
		);

		return this.waitForInvoicePayment(
			decoded.paymentHash,
			timeoutMs,
			claim,
			() => {
				this.node.sendPayment(
					bolt11,
					undefined,
					maxFeeMsat,
					amountMsat,
					maxCltvExpiryHeight,
					undefined,
					metadata
				);
			}
		);
	}

	private waitForInvoicePayment(
		paymentHash: Buffer,
		timeoutMs: number,
		claim: ReturnType<BeignetNode['_admitLightningSpend']>,
		dispatch: () => void
	): Promise<PaymentInfo> {
		const paymentHashHex = paymentHash.toString('hex');
		return new Promise<PaymentInfo>((resolve, reject) => {
			const timer = setTimeout(() => {
				cleanup();
				// A ghost payment is failed to free its capacity, and its
				// claim's reservation with it; one with an HTLC still out stays
				// PENDING (issue #976) and keeps its claim for the settle.
				reject(this._paymentTimeout(paymentHash, 'Payment', timeoutMs, claim));
			}, timeoutMs);

			const cleanup = (): void => {
				clearTimeout(timer);
				this.node.removeListener('payment:sent', onSent);
				this.node.removeListener('payment:failed', onFailed);
			};

			const onSent = (info: IPaymentInfo): void => {
				if (info.paymentHash.toString('hex') === paymentHashHex) {
					cleanup();
					// Already charged: the handler in create() is registered
					// first, so it charged the claim before this listener ran.
					resolve(this.toPaymentInfo(info));
				}
			};
			const onFailed = (info: IPaymentInfo): void => {
				if (info.paymentHash.toString('hex') === paymentHashHex) {
					cleanup();
					// The handler in create() ran first and released the claim
					// if nothing is out for the hash any more.
					const failDesc = paymentFailureDescription(info) ?? 'unknown';
					reject(
						new BeignetError(
							'PAYMENT_FAILED',
							`Payment failed: ${failDesc}`,
							info.failureCode
						)
					);
				}
			};

			this.node.on('payment:sent', onSent);
			this.node.on('payment:failed', onFailed);

			const beforeDispatch = this.node.getPayment(paymentHash);
			try {
				dispatch();
			} catch (err: unknown) {
				cleanup();
				// A payment that never started holds no capacity. Without this
				// the reservation outlived every refused send (no route, a
				// duplicate, a peer that is gone) and ratcheted the counter up
				// until the daily limit refused real payments (issue #474).
				const dispatched = this.node.getPayment(paymentHash) !== beforeDispatch;
				if (dispatched && this.node.hasHtlcInFlight(paymentHash)) {
					this.node.failPaymentUnlessInFlight(paymentHash);
				} else if (claim) {
					this._closeAsyncSpendClaim(paymentHashHex, claim);
				}
				reject(this._toBeignetPaymentError(err));
			}
		});
	}

	/**
	 * payInvoice that never throws. A refused or failed payment comes back
	 * as the hash's existing record when there is one: after a timeout with
	 * an HTLC still out, the PENDING record, which stays PENDING until the
	 * HTLC resolves (issue #976); for a duplicate refusal, the record the
	 * engine refused from, the durable row included (#975). Otherwise a
	 * synthetic FAILED record whose failureDescription carries the code.
	 */
	payInvoiceSafe(
		bolt11: string,
		opts?: IPayInvoiceOptions
	): Promise<PaymentInfo>;
	/**
	 * @deprecated Pass an {@link IPayInvoiceOptions} object after the
	 * invoice. Removed in the next major release.
	 */
	payInvoiceSafe(
		bolt11: string,
		timeoutMs?: number,
		maxFeeSats?: number,
		amountSats?: number,
		metadata?: Record<string, string>,
		cltvLimit?: number,
		maxFeeMsat?: number | string
	): Promise<PaymentInfo>;
	async payInvoiceSafe(
		bolt11: string,
		opts?: IPayInvoiceOptions | number,
		maxFeeSats?: number,
		amountSats?: number,
		metadata?: Record<string, string>,
		cltvLimit?: number,
		maxFeeMsat?: number | string
	): Promise<PaymentInfo> {
		try {
			return await this.payInvoice(
				bolt11,
				payInvoiceOptions(opts, {
					maxFeeSats,
					amountSats,
					metadata,
					cltvLimit,
					maxFeeMsat
				})
			);
		} catch (err: unknown) {
			// Extract payment hash if possible (bolt11 itself may be invalid)
			let hashHex = 'unknown';
			let amount = 0;
			try {
				const decoded = decodeInvoice(bolt11);
				hashHex = decoded.paymentHash.toString('hex');
				amount =
					decoded.amountMsat !== undefined
						? Number(decoded.amountMsat / 1000n)
						: 0;
			} catch {
				/* bolt11 is malformed — use defaults */
			}

			// Return persisted record if available: the in-memory one, or for
			// a duplicate refusal the durable row the engine refused from.
			if (hashHex !== 'unknown') {
				const existing =
					this.livePayment(hashHex) ?? this.durablePaymentFor(err, hashHex);
				if (existing) return existing;
			}

			const message = err instanceof Error ? err.message : String(err);
			const code = err instanceof BeignetError ? err.code : 'PAYMENT_FAILED';
			return {
				paymentHash: hashHex,
				amountSats: amount,
				status: 'FAILED',
				direction: 'OUTGOING',
				failureDescription: `[${code}] ${message}`,
				createdAt: Date.now()
			};
		}
	}

	async payInvoiceWithRetry(
		bolt11: string,
		opts: RetryPaymentOptions = {}
	): Promise<RetryPaymentResult> {
		const maxRetries = opts.maxRetries ?? 3;
		const backoffMs = opts.backoffMs ?? 2000;
		const decoded = decodeInvoiceInput(bolt11);
		const paymentHashHex = decoded.paymentHash.toString('hex');
		let lastError: BeignetError | undefined;

		for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
			try {
				const result = await this.payInvoice(bolt11, {
					maxFeeSats: opts.maxFeeSats,
					amountSats: opts.amountSats,
					metadata: opts.metadata,
					cltvLimit: opts.cltvLimit
				});
				return { ...result, attempts: attempt };
			} catch (err: unknown) {
				if (!(err instanceof BeignetError)) throw err;
				lastError = err;

				// Don't retry permanent failures
				if (!isRetryableError(err)) {
					const pi =
						this.livePayment(paymentHashHex) ??
						this.durablePaymentFor(err, paymentHashHex);
					if (pi) return { ...pi, attempts: attempt };
					return {
						paymentHash: paymentHashHex,
						amountSats:
							decoded.amountMsat !== undefined
								? Number(decoded.amountMsat / 1000n)
								: 0,
						status: 'FAILED',
						direction: 'OUTGOING',
						failureDescription: err.message,
						createdAt: Date.now(),
						attempts: attempt
					};
				}

				// If we've exhausted retries, break
				if (attempt > maxRetries) break;

				// Calculate backoff delay
				const delayMs = backoffMs * Math.pow(2, attempt - 1);
				this.log('info', `Payment retry ${attempt}/${maxRetries}`, {
					paymentHash: paymentHashHex,
					nextRetryMs: delayMs,
					error: err.message
				});
				this.emit('payment:retry', {
					paymentHash: paymentHashHex,
					attempt,
					maxRetries,
					nextRetryMs: delayMs,
					error: err.message
				});

				// Wait for backoff
				await new Promise((resolve) => setTimeout(resolve, delayMs));

				// Check drain mode before retrying
				if (this._draining) {
					const pi = this.livePayment(paymentHashHex);
					if (pi) return { ...pi, attempts: attempt };
					return {
						paymentHash: paymentHashHex,
						amountSats:
							decoded.amountMsat !== undefined
								? Number(decoded.amountMsat / 1000n)
								: 0,
						status: 'FAILED',
						direction: 'OUTGOING',
						failureDescription: 'Node is draining — retry aborted',
						createdAt: Date.now(),
						attempts: attempt
					};
				}

				// Pre-flight check: can we still send?
				if (decoded.amountMsat !== undefined) {
					const amountSats = Number(decoded.amountMsat / 1000n);
					const check = this.canSend(amountSats);
					if (!check.canSend) {
						const pi = this.livePayment(paymentHashHex);
						if (pi) return { ...pi, attempts: attempt };
						return {
							paymentHash: paymentHashHex,
							amountSats,
							status: 'FAILED',
							direction: 'OUTGOING',
							failureDescription: 'Insufficient outbound liquidity for retry',
							createdAt: Date.now(),
							attempts: attempt
						};
					}
				}
			}
		}

		// All retries exhausted
		const pi = this.livePayment(paymentHashHex);
		if (pi) return { ...pi, attempts: maxRetries + 1 };
		return {
			paymentHash: paymentHashHex,
			amountSats:
				decoded.amountMsat !== undefined
					? Number(decoded.amountMsat / 1000n)
					: 0,
			status: 'FAILED',
			direction: 'OUTGOING',
			failureDescription: lastError?.message ?? 'All retries exhausted',
			createdAt: Date.now(),
			attempts: maxRetries + 1
		};
	}

	sendPaymentAsync(
		bolt11: string,
		maxFeeSats?: number,
		amountSats?: number,
		metadata?: Record<string, string>,
		cltvLimit?: number
	): { paymentHash: PaymentHashHex; status: 'PENDING' | 'FAILED' } {
		// Returning before the payment settles is the point of this method, not
		// a licence to skip admission: drain mode, the per-payment limit and the
		// daily limit all apply, and the claim they raise is charged by the
		// forwarding payment:sent handler in create() rather than by a listener
		// of our own (issue #526).
		this._checkDraining();
		const decoded = decodeInvoiceInput(bolt11);
		const paymentHashHex = decoded.paymentHash.toString('hex');
		// Converted BEFORE the spend accounting below, for the reason
		// payInvoice's copy documents: a RangeError out of BigInt() must not
		// leave the reservation raised for the life of the process (issue #474).
		const amountMsat =
			amountSats !== undefined
				? BigInt(requireNonNegativeSafeInteger(amountSats, 'amountSats')) *
				  1000n
				: undefined;
		// Admitted on what the engine will pay, not on the caller's override
		// (#528), plus the fee cap: the caller's, or the default (#1008).
		const payAmountMsat = decoded.amountMsat ?? amountMsat;
		const maxFeeMsat = resolveMaxFeeMsat(maxFeeSats, undefined, payAmountMsat);
		const maxCltvExpiryHeight = this._cltvCeiling(cltvLimit);

		// This attempt's own claim, opened BEFORE the send both because a later
		// submission must not pass the daily limit on capacity this one already
		// holds and because sendPayment can emit a terminal event synchronously
		// (an expired invoice fails inside the call) that the handler in
		// create() has to find a claim for. A resubmission of a hash whose
		// earlier attempt may still be live gets a claim of its own rather than
		// replacing that one: either attempt can be the one that settles.
		const claim = this._admitLightningSpend(
			paymentHashHex,
			payAmountMsat,
			maxFeeMsat
		);

		let result: IPaymentInfo;
		try {
			result = this.node.sendPayment(
				bolt11,
				undefined,
				maxFeeMsat,
				amountMsat,
				maxCltvExpiryHeight,
				undefined,
				metadata
			);
		} catch (err: unknown) {
			// A payment that never started holds no capacity. Matched by
			// identity, so a refused duplicate frees only this submission's
			// claim and leaves the in-flight attempt's alone.
			if (claim) this._closeAsyncSpendClaim(paymentHashHex, claim);
			// With its own code (issue #991): a duplicate answers 409 over
			// HTTP, not the retryable 502 an unmapped throw was flattened to.
			throw this._toBeignetPaymentError(err);
		}
		// Not every refusal throws. An expired invoice, a locally refused
		// addHtlc and an undispatchable MPP part all RETURN a failed payment,
		// having emitted payment:failed inside the call above — and a failure
		// report deliberately releases nothing (see _asyncSpendClaims), so
		// without this a caller burns a day's allowance for 24 hours on
		// payments that were never sent. The reservation goes; the record
		// stays, because the MPP case leaves earlier parts out there and one of
		// them landing still has to be charged.
		if (claim && result.status === 'FAILED') {
			this._releaseAsyncSpendClaim(claim);
		}
		return {
			paymentHash: paymentHashHex,
			// What the engine actually reported. Answering PENDING for a
			// payment it has already failed sends a caller off to poll a record
			// that will never change.
			status: result.status === 'FAILED' ? 'FAILED' : 'PENDING'
		};
	}

	/**
	 * Send a keysend (spontaneous) payment — blocks until settled or timeout.
	 * `onPaymentHash` is called with the payment hash before the HTLC goes
	 * out; a throw from it refuses the payment.
	 */
	async sendKeysend(
		pubkey: string,
		amountSats: number,
		timeoutMs = 60_000,
		maxFeeSats?: number,
		metadata?: Record<string, string>,
		onPaymentHash?: (paymentHash: PaymentHashHex) => void
	): Promise<PaymentInfo> {
		this._checkDraining();
		if (this.isGraphRestoring()) await this.whenGraphRestored();
		// Guarded before the accounting for the same reason payInvoice is: the
		// decrements all live in the callbacks below, so a RangeError here used
		// to leave _pendingSpendSats permanently raised (issue #474).
		const amountMsat =
			BigInt(requireNonNegativeSafeInteger(amountSats, 'amountSats')) * 1000n;
		// The caller's cap, or the default for the amount (#1008).
		const maxFeeMsat = resolveMaxFeeMsat(maxFeeSats, undefined, amountMsat);
		const preimage = crypto.randomBytes(32);
		onPaymentHash?.(crypto.createHash('sha256').update(preimage).digest('hex'));
		// This attempt's claim on the daily budget, charged by the
		// payment:sent handler in create() as payInvoice's is (issue #977).
		// The claim is opened under a provisional key so that its reservation
		// holds across the call, and moved under the hash after it. A keysend
		// that never started holds no capacity.
		const provisionalKey = `keysend:${crypto.randomBytes(8).toString('hex')}`;
		const claim = this._admitLightningSpend(
			provisionalKey,
			amountMsat,
			maxFeeMsat
		);
		const destination = Buffer.from(pubkey, 'hex');

		let result: IPaymentInfo;
		try {
			result = this.node.sendKeysend({
				destination,
				amountMsat,
				maxFeeMsat,
				metadata,
				preimage
			});
		} catch (err: unknown) {
			if (claim) this._closeAsyncSpendClaim(provisionalKey, claim);
			throw this._toBeignetPaymentError(err);
		}
		const paymentHashHex = result.paymentHash.toString('hex');
		if (claim) {
			this._rekeyAsyncSpendClaim(provisionalKey, paymentHashHex, claim);
		}

		// Settled or failed inside the call: the handler in create() saw that
		// event before the claim carried this hash, so the claim is charged,
		// or its reservation released, here. By identity, so a repeat of the
		// event later finds nothing left under this claim.
		if (result.status !== 'PENDING') {
			if (claim) {
				if (result.status === 'COMPLETED') {
					this._chargeAsyncSpendClaim(paymentHashHex, {
						claim,
						actualSats: sentSats(result)
					});
				} else {
					this._releaseAsyncSpendClaim(claim);
				}
			}
			return this.toPaymentInfo(result);
		}

		return new Promise<PaymentInfo>((resolve, reject) => {
			const timer = setTimeout(() => {
				cleanup();
				reject(
					this._paymentTimeout(result.paymentHash, 'Keysend', timeoutMs, claim)
				);
			}, timeoutMs);

			const cleanup = (): void => {
				clearTimeout(timer);
				this.node.removeListener('payment:sent', onSent);
				this.node.removeListener('payment:failed', onFailed);
			};

			const onSent = (info: IPaymentInfo): void => {
				if (info.paymentHash.toString('hex') === paymentHashHex) {
					cleanup();
					// Already charged by the handler in create(), which is
					// registered first.
					resolve(this.toPaymentInfo(info));
				}
			};
			const onFailed = (info: IPaymentInfo): void => {
				if (info.paymentHash.toString('hex') === paymentHashHex) {
					cleanup();
					// The handler in create() ran first and released the claim
					// if nothing is out for the hash any more.
					const failDesc = paymentFailureDescription(info) ?? 'unknown';
					reject(
						new BeignetError(
							'PAYMENT_FAILED',
							`Keysend failed: ${failDesc}`,
							info.failureCode
						)
					);
				}
			};

			this.node.on('payment:sent', onSent);
			this.node.on('payment:failed', onFailed);
		});
	}

	/**
	 * Send a keysend payment — never throws, always returns a PaymentInfo.
	 */
	async sendKeysendSafe(
		pubkey: string,
		amountSats: number,
		timeoutMs = 60_000,
		maxFeeSats?: number,
		metadata?: Record<string, string>
	): Promise<PaymentInfo> {
		try {
			return await this.sendKeysend(
				pubkey,
				amountSats,
				timeoutMs,
				maxFeeSats,
				metadata
			);
		} catch (err: unknown) {
			const message = err instanceof Error ? err.message : String(err);
			const code = err instanceof BeignetError ? err.code : 'PAYMENT_FAILED';
			return {
				paymentHash: 'unknown',
				amountSats,
				status: 'FAILED',
				direction: 'OUTGOING',
				failureDescription: `[${code}] ${message}`,
				createdAt: Date.now()
			};
		}
	}

	/**
	 * Every payment the node has a record of, newest first (issue #1063).
	 * The engine keeps a completed or failed record in memory for 24 hours
	 * (oldest first past 10,000) while its durable row stays, so the rows
	 * are read under the map on every call: the live record wins where both
	 * exist, the row stands in where the map has forgotten. A wallet must
	 * never show less than it already knew, so a row set that cannot be
	 * read fails the call rather than answering with the map alone.
	 *
	 * The rows come newest first from the database's created_at index, the
	 * status, direction and metadata filters are tested on the index walk's
	 * plaintext lookup columns, and the read stops once the page is full. So
	 * only the rows on the page are decrypted, however many the filter or
	 * offset passes over (issues #1403, #1459).
	 */
	listPayments(filter?: PaymentFilter): PaymentInfo[] {
		const since = filter?.since;
		const status: string | undefined = filter?.status || undefined;
		const direction: string | undefined = filter?.direction || undefined;
		const metadata =
			filter?.metadataKey !== undefined
				? { key: filter.metadataKey, value: filter.metadataValue }
				: undefined;
		// The live records are tested here by the rules the rows are tested
		// by in SQL. A metadata key must be the record's own, as only those
		// are tagged.
		const matches = (p: IPaymentInfo): boolean => {
			if (since !== undefined && p.createdAt < since) return false;
			if (status && p.status !== status) return false;
			if (direction && directionOf(p) !== direction) return false;
			if (!metadata) return true;
			if (
				!p.metadata ||
				!Object.prototype.hasOwnProperty.call(p.metadata, metadata.key)
			) {
				return false;
			}
			return (
				metadata.value === undefined ||
				p.metadata[metadata.key] === metadata.value
			);
		};
		const live = new Map<string, IPaymentInfo>();
		for (const p of this.node.listPayments()) {
			live.set(p.paymentHash.toString('hex'), p);
		}
		// Ties on createdAt go to the larger hash, the index's order.
		const newer = (a: IStoredPaymentRef, b: IStoredPaymentRef): boolean =>
			a.createdAt > b.createdAt ||
			(a.createdAt === b.createdAt && a.paymentHash > b.paymentHash);
		const liveNewestFirst: IStoredPaymentRef[] = [...live]
			.filter(([, p]) => matches(p))
			.map(([paymentHash, p]) => ({
				paymentHash,
				createdAt: p.createdAt,
				load: () => p
			}))
			.sort((a, b) => (newer(a, b) ? -1 : newer(b, a) ? 1 : 0));
		// Another backend has no lookup columns, so its rows are all read
		// and tested by the same rules as the live records.
		const sqlite = this.sqlite();
		const rows: Iterator<IStoredPaymentRef> = sqlite
			? sqlite.paymentsNewestFirst(since, { status, direction, metadata })
			: this.storage
					.loadAllPayments()
					.filter(({ payment }) => matches(payment))
					.map(({ paymentHash, payment }) => ({
						paymentHash,
						createdAt: payment.createdAt,
						load: () => payment
					}))
					.sort((a, b) => (newer(a, b) ? -1 : newer(b, a) ? 1 : 0))
					[Symbol.iterator]();
		const nextRow = (): IStoredPaymentRef | undefined => {
			for (let r = rows.next(); !r.done; r = rows.next()) {
				if (!live.has(r.value.paymentHash)) return r.value;
			}
			return undefined;
		};

		const offset =
			filter?.offset !== undefined && filter.offset > 0 ? filter.offset : 0;
		const limit =
			filter?.limit !== undefined && filter.limit > 0 ? filter.limit : Infinity;

		const page: PaymentInfo[] = [];
		let skipped = 0;
		let i = 0;
		let row = nextRow();
		while (page.length < limit) {
			let next: IStoredPaymentRef;
			if (
				i < liveNewestFirst.length &&
				(!row || newer(liveNewestFirst[i], row))
			) {
				next = liveNewestFirst[i++];
			} else if (row) {
				next = row;
				row = nextRow();
			} else {
				break;
			}
			if (skipped < offset) {
				skipped++;
				continue;
			}
			const record = next.load();
			if (record) page.push(this.toPaymentInfo(record));
		}
		return page;
	}

	/**
	 * The record for a hash: the in-memory one, else its durable row, in the
	 * order _settledRecordAtBoot reads them (issue #1063). Null when neither
	 * exists. A row that cannot be read throws rather than reading as absent:
	 * a NOT_FOUND for a payment the caller already knew is the answer this
	 * exists to prevent.
	 */
	getPayment(paymentHash: PaymentHashHex): PaymentInfo | null {
		const hashHex = requirePaymentHashHex(paymentHash).toString('hex');
		const live = this.livePayment(hashHex);
		if (live) return live;
		const durable = this.storage.loadPayment(hashHex);
		return durable ? this.toPaymentInfo(durable) : null;
	}

	/**
	 * Where an outgoing payment stands, judged as the engine judges a
	 * duplicate (#975): 'settled' once paid, 'live' while its record is
	 * PENDING or an HTLC is still out for it, 'gone' when nothing sent for it
	 * can settle any more. A durable row that cannot be read reads as live.
	 */
	paymentOutcome(paymentHash: PaymentHashHex): 'settled' | 'live' | 'gone' {
		const hash = requirePaymentHashHex(paymentHash);
		return this._spendClaimOutcomeAtBoot(hash, hash.toString('hex'));
	}

	/**
	 * The in-memory record only. The pay paths read this, not getPayment: a
	 * fresh NO_ROUTE or FEE_EXCEEDS_MAX on a hash with a days-old FAILED row
	 * is this attempt's outcome, and the row is an earlier attempt's, so
	 * falling through to the row would report the old failure as the new
	 * one. They take the row only for a DUPLICATE_PAYMENT refusal, through
	 * durablePaymentFor, where the row is what the engine refused from.
	 */
	private livePayment(paymentHash: string): PaymentInfo | null {
		const p = this.node.getPayment(Buffer.from(paymentHash, 'hex'));
		return p ? this.toPaymentInfo(p) : null;
	}

	/**
	 * The durable record behind a DUPLICATE_PAYMENT refusal whose in-memory
	 * record is gone (issue #975). The in-memory record is pruned 24 hours
	 * after completion (oldest first past the size cap) while the row stays,
	 * and the engine refuses to pay a hash whose row says it was paid, so a
	 * refused re-send of a pruned paid invoice answers with its COMPLETED
	 * record rather than a synthetic failure. Null for any other error: a
	 * fresh NO_ROUTE or FEE_EXCEEDS_MAX on a hash with a days-old FAILED row
	 * is this attempt's outcome, and the row is an earlier attempt's. A row
	 * that cannot be read (the database is closed) is no record, so the safe
	 * callers still never throw.
	 */
	private durablePaymentFor(err: unknown, hashHex: string): PaymentInfo | null {
		if (
			!(err instanceof BeignetError) ||
			err.code !== BeignetErrorCode.DUPLICATE_PAYMENT
		) {
			return null;
		}
		try {
			const durable = this.storage.loadPayment(hashHex);
			return durable ? this.toPaymentInfo(durable) : null;
		} catch {
			return null;
		}
	}

	/** Settled forwards, newest first. Msat values as strings (JSON-safe). */
	listForwards(filter?: ForwardsFilter): ForwardingEventInfo[] {
		return this.node.listForwards(filter).map((f) => ({
			id: f.id,
			settledAt: f.settledAt,
			inChannelId: f.inChannelId,
			outChannelId: f.outChannelId,
			inScid: f.inScid,
			outScid: f.outScid,
			amountInMsat: f.amountInMsat.toString(),
			amountOutMsat: f.amountOutMsat.toString(),
			feeMsat: f.feeMsat.toString(),
			...forwardMarks(f)
		}));
	}

	/** Forwarding totals: count, volume forwarded out, fees earned. */
	getForwardingSummary(since?: number): ForwardingSummaryInfo {
		const summary = this.node.getForwardingSummary(
			since !== undefined ? { since } : undefined
		);
		return {
			count: summary.count,
			volumeOutMsat: summary.volumeOutMsat.toString(),
			feesEarnedMsat: summary.feesEarnedMsat.toString(),
			// Issue #2098, step 7: the forwards with an asset leg, apart.
			...(summary.auxiliary
				? {
						auxiliary: {
							count: summary.auxiliary.count,
							volumeOutMsat: summary.auxiliary.volumeOutMsat.toString(),
							feesEarnedMsat: summary.auxiliary.feesEarnedMsat.toString()
						}
				  }
				: {})
		};
	}

	/** Per-tower watchtower health (LND altruist client). */
	listWatchtowers(): ReturnType<LightningNode['getWatchtowers']> {
		return this.node.getWatchtowers();
	}

	/** Add a watchtower by `pubkey@host:port` URI. */
	addWatchtower(uri: string): void {
		this.node.addWatchtower(uri);
	}

	/** Remove a watchtower and drop its persisted sessions + backlog. */
	removeWatchtower(uri: string): void {
		this.node.removeWatchtower(uri);
	}

	// ─────────────── L402 (Lightning HTTP 402) ───────────────

	/**
	 * Fetch an L402-gated URL, paying the challenge if the server issues one.
	 *
	 * Payment goes through `payInvoice`, so the node's existing per-payment
	 * maximum and daily spend limit apply on top of the per-call
	 * `maxPriceSats` cap. That layering is deliberate: `maxPriceSats` bounds
	 * what THIS request may cost, and the wallet policy bounds what the node
	 * may spend at all. An unattended agent needs both.
	 *
	 * Credentials are reused across calls for the lifetime of the process, so
	 * a paid API is paid for once rather than per request.
	 */
	async l402Fetch(
		url: string,
		init: IL402RequestInit = {},
		options: {
			maxPriceSats: number;
			maxFeeSats?: number;
			timeoutMs?: number;
			fetchTimeoutMs?: number;
			scopePerPath?: boolean;
			allowUnverifiedMacaroon?: boolean;
			allowCrossOriginChallenge?: boolean;
			allowPrivateNetwork?: boolean;
			maxResponseBytes?: number;
		}
	): Promise<{
		status: number;
		body: string;
		truncated: boolean;
		paid: boolean;
		amountPaidSats: number;
		paymentHash?: PaymentHashHex;
	}> {
		this._checkDraining();
		// This method is reachable over the daemon API, which makes it a
		// fetch-this-URL-for-me proxy running on the node's machine. Refuse
		// targets only that machine can see (localhost, RFC 1918, the cloud
		// metadata endpoint) unless the caller opts in, and refuse schemes
		// fetch would happily serve from outside HTTP (file:, data:).
		this._assertL402TargetAllowed(url, options.allowPrivateNetwork);
		const result = await l402Fetch(url, init, {
			...options,
			credentials: this._l402Credentials,
			// Vetting only the final URL would be too late: by then fetch has
			// already sent the caller's request, body included, to whatever the
			// redirect named.
			checkRedirect: (target) =>
				this._assertL402TargetAllowed(target, options.allowPrivateNetwork),
			payer: {
				payInvoice: async (
					bolt11: string,
					payOptions
				): Promise<{ preimage: Buffer }> => {
					const info = await this.payInvoice(bolt11, {
						timeoutMs: payOptions.timeoutMs,
						maxFeeSats: payOptions.maxFeeSats
					});
					if (!info.preimage) {
						throw new BeignetError(
							'PAYMENT_FAILED',
							'L402 payment completed without a preimage, so no credential can be built'
						);
					}
					return { preimage: Buffer.from(info.preimage, 'hex') };
				}
			}
		});
		// The body is relayed to the daemon caller, so its size has to be
		// bounded here. Refuse a response that declares itself too large, and
		// stream-read the rest under the cap (a server can lie about
		// content-length, so the declared size alone is not a bound, and
		// buffering first then truncating would let the full body into memory
		// anyway).
		const cap = options.maxResponseBytes ?? DEFAULT_L402_MAX_RESPONSE_BYTES;
		const declared = Number(result.response.headers.get('content-length'));
		if (Number.isFinite(declared) && declared > cap) {
			throw new BeignetError(
				'RESPONSE_TOO_LARGE',
				`L402 response declares ${declared} bytes, above the ${cap} byte limit`
			);
		}
		const { body, truncated } = await readCappedBody(result.response, cap);
		return {
			status: result.response.status,
			body,
			truncated,
			paid: result.paid,
			amountPaidSats: result.amountPaidSats,
			paymentHash: result.credential?.paymentHash
		};
	}

	/**
	 * Refuse an L402 fetch target outside plain HTTP or inside the private
	 * address space, unless the caller opted in. Judged from the URL text
	 * only; a public name resolving privately (DNS rebinding) is not caught
	 * here.
	 */
	private _assertL402TargetAllowed(
		url: string,
		allowPrivateNetwork?: boolean
	): void {
		let protocol: string;
		try {
			protocol = new URL(url).protocol;
		} catch {
			throw new BeignetError('INVALID_PARAMS', `L402 fetch URL is invalid`);
		}
		if (protocol !== 'http:' && protocol !== 'https:') {
			throw new BeignetError(
				'INVALID_PARAMS',
				`L402 fetch only supports http and https URLs, got ${protocol}`
			);
		}
		if (!allowPrivateNetwork && isPrivateNetworkUrl(url)) {
			throw new BeignetError(
				'PRIVATE_NETWORK_REFUSED',
				'L402 fetch target names a private, loopback, or link-local host; pass allowPrivateNetwork to permit it'
			);
		}
	}

	/**
	 * Paid L402 credentials held by this process. The preimage is the bearer
	 * half of the credential, so it is masked here the way webhook HMAC
	 * secrets are: the list identifies what is held and what it cost, it does
	 * not export usable tokens to stdout or logs.
	 */
	listL402Credentials(): IL402Credential[] {
		return this._l402Credentials
			.list()
			.map((credential) => ({ ...credential, preimage: '***' }));
	}

	/** Forget a paid credential, so the next request pays again. */
	forgetL402Credential(scope: string): void {
		this._l402Credentials.delete(scope);
	}

	getPaymentProof(paymentHash: PaymentHashHex): PaymentProof | null {
		const hash = requirePaymentHashHex(paymentHash);
		const proof = this.node.getPaymentProof(hash);
		// The proof is built from this record, so both exist or neither does.
		// The sats come from the record, as getPayment's do: the proof carries
		// only amountMsat and a route, which for an MPP send are the invoice
		// amount and the first part.
		const record = this.node.getPayment(hash);
		if (!proof || !record) return null;
		const feeMsat = paymentFeeMsat(record);
		return {
			...(record.payAll ? { payAll: this.toPaymentInfo(record).payAll } : {}),
			paymentHash: proof.paymentHash.toString('hex'),
			preimage: proof.preimage.toString('hex'),
			amountSats: paymentAmountSats(record),
			completedAt: proof.completedAt,
			invoice: proof.invoice,
			hopCount: proof.route?.hops.length,
			feeSats: feeMsat !== undefined ? spendLimitSats(feeMsat) : undefined,
			// The amount and the fee of an asset payment are the bitcoin that
			// carried it: the proof says so, and what it was worth.
			...(record.auxiliary
				? {
						auxiliary: true as const,
						...(record.auxiliaryValueMsat !== undefined
							? {
									auxiliaryValueSats: spendLimitSats(record.auxiliaryValueMsat)
							  }
							: {})
				  }
				: {})
		};
	}

	verifyPaymentProof(paymentHash: PaymentHashHex): PaymentProofVerification {
		const proof = this.getPaymentProof(paymentHash);
		if (!proof) return { valid: false, error: 'No proof found' };
		const computed = crypto
			.createHash('sha256')
			.update(Buffer.from(proof.preimage, 'hex'))
			.digest('hex');
		if (computed !== proof.paymentHash) {
			return {
				valid: false,
				proof,
				error: 'Preimage does not match payment hash'
			};
		}
		return { valid: true, proof };
	}

	/**
	 * Update the channel's COMMITMENT transaction feerate (BOLT 2 update_fee,
	 * min 253 sat/kw). This is not the routing fee policy (base fee msat /
	 * proportional millionths); see updateChannelPolicy for that.
	 */
	updateChannelFee(
		channelId: ChannelIdHex,
		feeratePerKw: number
	): { ok: boolean; error?: string } {
		return this.node.updateChannelFee(
			requireChannelIdHex(channelId),
			feeratePerKw
		);
	}

	/**
	 * Set the ROUTING fee policy for one channel. Msat fields accept number or
	 * decimal string (they are bigint in the library). Regenerates and
	 * re-broadcasts the channel_update. Throws on invalid values or unknown
	 * channelId.
	 */
	updateChannelPolicy(
		channelId: ChannelIdHex,
		policy: ChannelPolicyUpdateParams
	): { updated: number; policies: ChannelPolicyInfo[] } {
		return this.applyChannelPolicy(
			requireChannelIdHex(channelId),
			[channelId],
			policy
		);
	}

	/**
	 * updateChannelPolicy for every channel. A separate method rather than a
	 * channelId of 'all', so no string a caller passes as an id can address
	 * every channel.
	 */
	updateAllChannelPolicies(policy: ChannelPolicyUpdateParams): {
		updated: number;
		policies: ChannelPolicyInfo[];
	} {
		return this.applyChannelPolicy(
			'all',
			this.node.listChannels().map((ch) => ch.channelId.toString('hex')),
			policy
		);
	}

	private applyChannelPolicy(
		target: Buffer | 'all',
		channelIds: string[],
		policy: ChannelPolicyUpdateParams
	): { updated: number; policies: ChannelPolicyInfo[] } {
		const update: import('../lightning/node/types').IChannelPolicyUpdate = {};
		if (policy.feeBaseMsat !== undefined)
			update.feeBaseMsat = policy.feeBaseMsat;
		if (policy.feeProportionalMillionths !== undefined)
			update.feeProportionalMillionths = policy.feeProportionalMillionths;
		if (policy.cltvExpiryDelta !== undefined)
			update.cltvExpiryDelta = policy.cltvExpiryDelta;
		// The msat fields take a number or a decimal string, and BigInt()
		// throws on anything else: a RangeError on a fractional number, a
		// SyntaxError on a non-numeric string. Over HTTP the route's own catch
		// scrubbed both into a 500; an SDK caller got the raw throw. Refuse
		// them as what they are (issue #474).
		if (policy.htlcMinimumMsat !== undefined)
			update.htlcMinimumMsat = requireMsatValue(
				policy.htlcMinimumMsat,
				'htlcMinimumMsat'
			);
		if (policy.htlcMaximumMsat !== undefined)
			update.htlcMaximumMsat = requireMsatValue(
				policy.htlcMaximumMsat,
				'htlcMaximumMsat'
			);

		this.node.setChannelPolicy(target, update);
		const policies = channelIds
			.map((id) => this.getChannelPolicy(id))
			.filter((p): p is ChannelPolicyInfo => p !== null);
		return { updated: policies.length, policies };
	}

	/** Effective routing policy for a channel, or null if unknown. */
	getChannelPolicy(channelId: ChannelIdHex): ChannelPolicyInfo | null {
		const policy = this.node.getChannelPolicy(requireChannelIdHex(channelId));
		if (!policy) return null;
		return {
			channelId,
			feeBaseMsat: policy.feeBaseMsat,
			feeProportionalMillionths: policy.feeProportionalMillionths,
			cltvExpiryDelta: policy.cltvExpiryDelta,
			htlcMinimumMsat: policy.htlcMinimumMsat.toString(),
			htlcMaximumMsat: policy.htlcMaximumMsat.toString(),
			source: policy.source
		};
	}

	/**
	 * `{ ok: true }` rather than `{ ok: boolean }`: this is served through
	 * POST /payment/cancel, and a `result` carrying its own `ok: false` is a
	 * third envelope shape most clients do not look for (issue #614). A
	 * refusal here has to be a thrown BeignetError, so the daemon answers with
	 * the failure envelope and a status to match.
	 */
	cancelPayment(paymentHash: PaymentHashHex): { ok: true } {
		const hash = requirePaymentHashHex(paymentHash);
		// The engine does not fail a payment it cannot follow, and an
		// `ok` here would say it had.
		const record = this.node.getPayment(hash);
		if (record?.status === PaymentStatus.PENDING && record.unresolved) {
			const err = new BeignetError(
				'PAYMENT_UNRESOLVED',
				'The payment has an HTLC on a channel a restore left out ' +
					`(${record.unresolved.channelIds.join(', ')}); it may have ` +
					'been paid, so it is not cancelled'
			);
			err.paymentHash = hash.toString('hex');
			throw err;
		}
		this.node.failPayment(hash);
		return { ok: true };
	}

	/**
	 * Structured log fields naming the hop that returned an onion failure and the
	 * channel it was asked to forward over. failureSourceIndex is the index of the
	 * ERRING hop; a route hop's shortChannelId is the channel used to REACH it, so
	 * the channel the hop could not use is the NEXT hop's. Empty when the route or
	 * source index is unknown (an undecryptable failure, or a local send error).
	 */
	private describeFailureSource(p: IPaymentInfo): {
		failureSourceIndex?: number;
		failureSourceNode?: string;
		failureOutgoingScid?: string;
	} {
		const index = p.failureSourceIndex;
		if (index === undefined || !p.route) return {};

		const fields: {
			failureSourceIndex?: number;
			failureSourceNode?: string;
			failureOutgoingScid?: string;
		} = { failureSourceIndex: index };

		const erringHop = p.route.hops[index];
		if (erringHop) {
			fields.failureSourceNode = erringHop.pubkey.toString('hex');
		}
		const outgoingHop = p.route.hops[index + 1];
		if (outgoingHop) {
			try {
				fields.failureOutgoingScid = formatScid(outgoingHop.shortChannelId);
			} catch {
				// Non-decodable SCID (e.g. a random alias), so hex is still useful.
				fields.failureOutgoingScid = outgoingHop.shortChannelId.toString('hex');
			}
		}
		return fields;
	}

	/**
	 * The amount and fee come from paymentAmountSats and paymentFeeMsat, which
	 * the proof and the stats share, so every surface reports one figure.
	 */
	/**
	 * `{ auxiliary: true }` for an asset channel the node holds, and nothing
	 * for any other channel: what a channel event carries beside its id
	 * (issue #2093). A node without a provider holds none, so its events are
	 * the bytes they were.
	 */
	private assetChannelMark(channelId: Buffer): { auxiliary?: true } {
		try {
			return this.node.getAuxiliaryChannelInfo(channelId) !== undefined ||
				this.node.getChannel(channelId)?.auxiliary
				? { auxiliary: true }
				: {};
		} catch {
			return {};
		}
	}

	/** The daemon's invoice:settled data, from the node's. */
	private invoiceSettledInfo(data: {
		paymentHash: Buffer;
		bolt11: string;
		amountMsat: bigint;
		auxiliary?: true;
	}): {
		paymentHash: string;
		bolt11: string;
		amountSats: number;
		auxiliary?: true;
	} {
		return {
			paymentHash: data.paymentHash.toString('hex'),
			bolt11: data.bolt11,
			amountSats: Number(data.amountMsat / 1000n),
			...(data.auxiliary ? { auxiliary: true as const } : {})
		};
	}

	private toPaymentInfo(p: IPaymentInfo): PaymentInfo {
		const info: PaymentInfo = {
			...(p.payAll
				? {
						payAll: {
							debitMsat: p.payAll.debitMsat.toString(),
							maxFeeMsat: p.payAll.maxFeeMsat.toString(),
							deliveredMsat: p.payAll.deliveredMsat.toString(),
							feeMsat: p.payAll.feeMsat.toString(),
							remainderMsat: p.payAll.remainderMsat.toString()
						}
				  }
				: {}),
			paymentHash: p.paymentHash.toString('hex'),
			amountSats: paymentAmountSats(p),
			status: p.status,
			direction: directionOf(p),
			createdAt: p.createdAt,
			...(p.itself && { itself: serializePaymentItself(p.itself) })
		};
		// An asset payment says so, and what it was worth: its amount and
		// fee here are the bitcoin that carried it (issue #2093).
		if (p.auxiliary) {
			info.auxiliary = true;
			if (p.auxiliaryValueMsat !== undefined) {
				info.auxiliaryValueSats = spendLimitSats(p.auxiliaryValueMsat);
			}
		}
		const unresolved = paymentUnresolved(p);
		if (unresolved) info.unresolved = unresolved;
		if (p.preimage) info.preimage = p.preimage.toString('hex');
		if (p.completedAt !== undefined) info.completedAt = p.completedAt;
		if (p.failureCode !== undefined) {
			info.failureCode = p.failureCode;
		}
		const failureDescription = paymentFailureDescription(p);
		if (failureDescription !== undefined) {
			info.failureDescription = failureDescription;
		}
		const feeMsat = paymentFeeMsat(p);
		if (feeMsat !== undefined) info.feeSats = spendLimitSats(feeMsat);
		if (p.route) {
			const hops = p.route.hops;
			info.route = {
				hops: hops.map((h, i) => ({
					pubkey: h.pubkey.toString('hex'),
					shortChannelId: h.shortChannelId.toString('hex'),
					// The fee this hop kept: what it received less what it
					// forwarded to the next hop. The final hop keeps nothing.
					// This reported the hop's fee_base_msat before, so a route
					// paying 753 msat over 0-base hops read 0 at every hop
					// (issue #1056).
					feeMsat: hopFeeMsat(hops, i)
				})),
				totalFeeMsat: Number(p.route.totalFeeMsat),
				hopCount: hops.length
			};
		}
		if (p.metadata) info.metadata = p.metadata;
		return info;
	}

	// ─────────────── Wait APIs ───────────────

	async waitForChannelReady(
		channelId: ChannelIdHex,
		timeoutMs = 60_000
	): Promise<void> {
		return this.node.waitForChannelReady(
			requireChannelIdHex(channelId),
			timeoutMs
		);
	}

	/**
	 * Wait for the node to be fully operational (peers reconnected, channels restored).
	 * Resolves immediately if already ready or no channels exist.
	 */
	async waitForReady(timeoutMs = 30_000): Promise<void> {
		return this.node.waitForReady(timeoutMs);
	}

	async waitForPayment(
		paymentHash: PaymentHashHex,
		timeoutMs = 60_000
	): Promise<PaymentInfo> {
		const info = await this.node.waitForPayment(
			requirePaymentHashHex(paymentHash),
			timeoutMs
		);
		return this.toPaymentInfo(info);
	}

	// ─────────────── DNS Bootstrap (BOLT 10) ───────────────

	async bootstrapPeers(): Promise<BootstrapPeerInfo[]> {
		const peers = await this.node.bootstrapPeers();
		return peers.map((p) => ({
			pubkey: p.pubkey.toString('hex'),
			host: p.host,
			port: p.port
		}));
	}

	async connectToSeeds(maxPeers?: number): Promise<string[]> {
		return this.node.connectToSeeds(maxPeers);
	}

	// ─────────────── Zero-Conf Channels ───────────────

	addTrustedPeer(pubkey: string): TrustedPeerInfo {
		this.node.addTrustedPeer(pubkey);
		return { pubkey, trusted: true };
	}

	removeTrustedPeer(pubkey: string): TrustedPeerInfo {
		this.node.removeTrustedPeer(pubkey);
		return { pubkey, trusted: false };
	}

	listTrustedPeers(): TrustedPeerInfo[] {
		return this.node.listTrustedPeers().map((pubkey) => ({
			pubkey,
			trusted: true
		}));
	}

	openZeroConfChannel(
		peerPubkey: string,
		amountSats: number,
		pushSats?: number
	): ChannelInfo {
		requireOpenAmounts(amountSats, pushSats);
		const fundingSatoshis = BigInt(amountSats);
		const pushMsat =
			pushSats !== undefined ? BigInt(pushSats) * 1000n : undefined;
		const channel = fundingOrRefuse(() =>
			this.node.openZeroConfChannel(peerPubkey, fundingSatoshis, pushMsat)
		);
		if (!channel) {
			throw new BeignetError(
				'ZERO_CONF_FAILED',
				'Failed to open zero-conf channel'
			);
		}
		const state = channel.getFullState();
		const balances = channel.getBalances();
		const channelId = state.channelId || state.temporaryChannelId;
		this.refreshStaticChannelBackup();
		return {
			channelId: channelId.toString('hex'),
			kind: state.commitmentProfile ? 'final' : 'ordinary',
			peerPubkey,
			state: state.state as import('./types').ChannelStateString,
			localBalanceSats: Number(balances.localMsat / 1000n),
			remoteBalanceSats: Number(balances.remoteMsat / 1000n),
			capacitySats: amountSats,
			isAnchor: isAnchorChannel(state.channelType)
		};
	}

	// ─────────────── Dual-Funding (v2 Channels) ───────────────

	/** An opening refused for want of a usable fee estimate asks for one, so that trying again shortly finds it. */
	private openOrRefuse<T>(run: () => T): T {
		try {
			return fundingOrRefuse(run);
		} catch (err) {
			// Forced: by itself the wallet asks once a minute at most.
			if (
				err instanceof BeignetError &&
				err.code === BeignetErrorCode.FEE_ESTIMATE_NOT_READY
			)
				void this.wallet.updateFeeEstimates(true).catch(() => undefined);
			throw err;
		}
	}

	openChannelV2(
		peerPubkey: string,
		params: {
			amountSats: number;
			finalTaproot?: boolean;
			dualFundedAssets?: boolean;
			fundingFeeratePerkw?: number;
			commitmentFeeratePerkw?: number;
			locktime?: number;
			/** `false`: the channel is not announced, as a final one never is. */
			announce?: boolean;
			/** Liquidity ads buyer (issue #532 1B): ask the peer to lease us
			 *  this much inbound into the channel being opened. */
			requestFunds?: { requestedSats: number; blockheight: number };
			/** The buyer's own price ceiling for the lease. The library
			 *  refuses requestFunds without it; the seller's advertised rates
			 *  must never be echoed back here, or any price is "acceptable". */
			maxLeaseRates?: import('../lightning/gossip/types').ILeaseRates;
		}
	): ChannelInfo {
		requireOpenAmounts(params.amountSats);
		if (
			params.finalTaproot !== undefined &&
			typeof params.finalTaproot !== 'boolean'
		)
			throw new BeignetError(
				'INVALID_PARAMS',
				'finalTaproot must be a boolean'
			);
		if (
			params.dualFundedAssets !== undefined &&
			typeof params.dualFundedAssets !== 'boolean'
		)
			throw new BeignetError(
				'INVALID_PARAMS',
				'dualFundedAssets must be a boolean'
			);
		if (params.finalTaproot && params.dualFundedAssets)
			throw new BeignetError('INVALID_PARAMS', 'Choose one v2 opening profile');
		if (params.finalTaproot || params.dualFundedAssets) {
			const supported = [
				'amountSats',
				'fundingFeeratePerkw',
				'commitmentFeeratePerkw',
				'locktime',
				'announce',
				'dualFundedAssets',
				'finalTaproot'
			];
			for (const [field, value] of Object.entries(params)) {
				if (value !== undefined && !supported.includes(field))
					throw new BeignetError(
						'INVALID_PARAMS',
						'Unsupported final Taproot opening option: ' + field
					);
			}
		}
		if (params.fundingFeeratePerkw !== undefined)
			requireU32(params.fundingFeeratePerkw, 'fundingFeeratePerkw');
		if (params.commitmentFeeratePerkw !== undefined)
			requireU32(params.commitmentFeeratePerkw, 'commitmentFeeratePerkw');
		if (params.locktime !== undefined)
			requireU32(params.locktime, 'locktime', 0);
		if (params.requestFunds !== undefined) {
			// Shape-check before touching fields: a null or scalar body value
			// would otherwise TypeError into a scrubbed 500 instead of a 400.
			if (
				typeof params.requestFunds !== 'object' ||
				params.requestFunds === null
			) {
				throw new BeignetError(
					BeignetErrorCode.INVALID_PARAMS,
					'requestFunds must be an object with requestedSats and blockheight'
				);
			}
			// Guard before BigInt(): a fractional requestedSats throws an
			// uncaught RangeError there. The u64 wire field is wider than
			// Number, so the safe-integer bound is the honest JSON limit.
			requirePositiveSafeInteger(
				params.requestFunds.requestedSats,
				'requestFunds.requestedSats'
			);
			// The seller re-windows blockheight against its own tip
			// (LEASE_BLOCKHEIGHT_*_TOLERANCE); here only the u32 wire width is
			// enforced, since encode throws after the channel already exists.
			requireU32(params.requestFunds.blockheight, 'requestFunds.blockheight');
		}
		if (params.maxLeaseRates !== undefined) {
			// A fractional or oversized field would only surface inside the
			// lease fee math AFTER open_channel2 has gone out; refuse at the
			// JSON edge instead. The requestFunds/maxLeaseRates pairing rule
			// stays with the library, which throws an InvalidRequestError that
			// fundingOrRefuse maps to INVALID_PARAMS.
			const refusal = leaseRatesRefusal(params.maxLeaseRates);
			if (refusal !== null) {
				throw new BeignetError(
					BeignetErrorCode.INVALID_PARAMS,
					`maxLeaseRates: ${refusal}`
				);
			}
		}
		const channel = this.openOrRefuse(() =>
			this.node.openChannelV2(peerPubkey, {
				fundingSatoshis: BigInt(params.amountSats),
				...(params.dualFundedAssets === undefined
					? {}
					: { dualFundedAssets: params.dualFundedAssets }),
				...(params.finalTaproot === undefined
					? {}
					: { finalTaproot: params.finalTaproot }),
				fundingFeeratePerkw: params.fundingFeeratePerkw,
				commitmentFeeratePerkw: params.commitmentFeeratePerkw,
				locktime: params.locktime,
				announce: params.announce,
				requestFunds: params.requestFunds
					? {
							requestedSats: BigInt(params.requestFunds.requestedSats),
							blockheight: params.requestFunds.blockheight
					  }
					: undefined,
				maxLeaseRates: params.maxLeaseRates
			})
		);
		const state = channel.getFullState();
		const balances = channel.getBalances();
		const channelId = state.channelId || state.temporaryChannelId;
		this.refreshStaticChannelBackup();
		return {
			channelId: channelId.toString('hex'),
			kind: state.commitmentProfile ? 'final' : 'ordinary',
			peerPubkey,
			state: state.state as import('./types').ChannelStateString,
			localBalanceSats: Number(balances.localMsat / 1000n),
			remoteBalanceSats: Number(balances.remoteMsat / 1000n),
			capacitySats: params.amountSats,
			isAnchor:
				state.commitmentProfile === 'simple-taproot-final' ||
				isAnchorChannel(state.channelType)
		};
	}

	// ─────────────── Splicing ───────────────

	spliceQuote(
		channelId: ChannelIdHex,
		direction: 'in' | 'out',
		feeratePerkw: number,
		destinationAddress?: string
	): ReturnType<LightningNode['spliceQuote']> {
		const idBuf = requireChannelIdHex(channelId);
		requireU32(feeratePerkw, 'feeratePerkw', 1, MAX_SPLICE_FEERATE_PERKW);
		return fundingOrRefuse(() =>
			this.node.spliceQuote(
				idBuf,
				direction,
				feeratePerkw,
				this._decodeSpliceDestination(destinationAddress)
			)
		);
	}

	async startAssetSplice(
		channelId: ChannelIdHex,
		fundingFeeratePerkw: number,
		minimumDepth: number
	): Promise<{ started: true }> {
		const id = requireChannelIdHex(channelId);
		requireU32(
			fundingFeeratePerkw,
			'fundingFeeratePerkw',
			1,
			MAX_SPLICE_FEERATE_PERKW
		);
		requireU32(minimumDepth, 'minimumDepth', 1, 6);
		try {
			await this.node.startAssetSplice(id, {
				fundingFeeratePerkw,
				minimumDepth
			});
			return { started: true };
		} catch (error) {
			throw new BeignetError(
				BeignetErrorCode.SPLICE_REFUSED,
				error instanceof Error ? error.message : String(error)
			);
		}
	}

	spliceIn(
		channelId: ChannelIdHex,
		amountSats: number,
		feeratePerkw: number,
		fundingUtxos?: {
			utxos: Array<{ txid: TxidHex; vout: number }>;
			allowTopUp?: boolean;
		}
	): SpliceResult {
		const idBuf = requireChannelIdHex(channelId);
		requirePositiveSafeInteger(amountSats, 'amountSats');
		requireU32(feeratePerkw, 'feeratePerkw', 1, MAX_SPLICE_FEERATE_PERKW);
		// fundingUtxos is shape-checked by the node, one copy of the rules; its
		// InvalidSpliceError converts to INVALID_PARAMS through fundingOrRefuse
		// like every other splice refusal.
		const result = fundingOrRefuse(() =>
			this.node.spliceIn(idBuf, BigInt(amountSats), feeratePerkw, fundingUtxos)
		);
		// The SCB is refreshed on the splice:complete event (when fundingTxid holds
		// the new outpoint), NOT here at initiation where it still holds the old one.
		return result;
	}

	private _decodeSpliceDestination(
		destinationAddress?: string
	): Buffer | undefined {
		let destinationScript: Buffer | undefined;
		if (destinationAddress !== undefined) {
			// A provided-but-empty (or non-string) destination is a caller bug,
			// not a request for the wallet default: a truthy check here let an
			// empty address fall through and silently pay the wallet instead
			// (issue #534 review).
			if (
				typeof destinationAddress !== 'string' ||
				destinationAddress.length === 0
			) {
				throw new BeignetError(
					BeignetErrorCode.INVALID_PARAMS,
					'destinationAddress must be a non-empty string when provided'
				);
			}
			const bitcoin = require('bitcoinjs-lib');
			try {
				destinationScript = bitcoin.address.toOutputScript(
					destinationAddress,
					this.getBitcoinNetwork()
				);
			} catch (err: unknown) {
				// An address this network cannot decode is the caller's typo,
				// not a node fault: refuse it rather than scrubbing to a 500.
				throw new BeignetError(
					BeignetErrorCode.INVALID_PARAMS,
					`destinationAddress is not a valid address for this network: ${
						err instanceof Error ? err.message : 'failed to decode'
					}`
				);
			}
		}
		return destinationScript;
	}

	spliceOut(
		channelId: ChannelIdHex,
		amountSats: number,
		feeratePerkw: number,
		destinationAddress?: string
	): SpliceResult {
		const idBuf = requireChannelIdHex(channelId);
		requirePositiveSafeInteger(amountSats, 'amountSats');
		requireU32(feeratePerkw, 'feeratePerkw', 1, MAX_SPLICE_FEERATE_PERKW);
		const destinationScript = this._decodeSpliceDestination(destinationAddress);
		// An address-targeted splice-out is an external send: the destination
		// receives the full amount and the channel additionally pays the
		// on-chain fee (the engine declares relative = -(amount + fee), same
		// fee formula as below), so both count against the per-payment and
		// daily limits, like sendOnchain (issue #534 review). Wallet-credited
		// splice-outs stay outside them: those funds return to our own
		// wallet. Checked before the engine call (fail fast, like sendOnchain)
		// and recorded only when the engine accepts the initiation; a splice
		// that later fails in negotiation holds the budget until the UTC
		// midnight reset, which errs on the safe side.
		let externalSpendSats: number | undefined;
		if (destinationScript !== undefined) {
			// Only a plain final channel has an update status, also in generation 6.
			const taprootSharedInput =
				(this._bootOpts?.finalCommitmentUpdates === true ||
					this._bootOpts?.assetConversion === true) &&
				!!this.node
					.getChannelManager()
					.finalUpdateStatus(idBuf.toString('hex'));
			const feeSats = Number(
				spliceFeeSats(
					estimateSpliceTxWeight({
						taprootSharedInput,
						walletInputCount: 0,
						destinationScriptLen: destinationScript.length
					}),
					feeratePerkw
				)
			);
			externalSpendSats = amountSats + feeSats;
			this._checkMaxPayment(externalSpendSats, amountSats, {
				name: 'on-chain fees',
				param: 'feeratePerkw'
			});
			this._checkSpendLimit(externalSpendSats);
		}
		const result = fundingOrRefuse(() =>
			this.node.spliceOut(
				idBuf,
				BigInt(amountSats),
				feeratePerkw,
				destinationScript
			)
		);
		if (externalSpendSats !== undefined && result.ok) {
			this._recordSpend(externalSpendSats, 'onchain');
		}
		// The SCB is refreshed on the splice:complete event (when fundingTxid holds
		// the new outpoint), NOT here at initiation where it still holds the old one.
		return result;
	}

	// ─────────────── BOLT 12 Offers ───────────────

	// ─── Channel send (issue #1922) ───

	private channelSendQuotes(): Map<string, IStoredChannelSendQuote> {
		return (this._channelSendQuotes ??= new Map());
	}

	private channelSendRuns(): Map<string, IChannelSendRun> {
		return (this._channelSends ??= new Map());
	}

	private compositeReservations(): Map<string, ICompositeSpendReservation> {
		return (this._compositeReservations ??= new Map());
	}

	private channelSendInflight(): Map<string, Promise<ChannelSendStatus>> {
		return (this._channelSendInflight ??= new Map());
	}

	/**
	 * Quote paying `address` out of this node's channels (issue #1922,
	 * docs/MULTI-CHANNEL-SPLICE-OUT.md section 7). One channel whose
	 * splice-out bound covers amount plus fee takes the single-channel path,
	 * from the channel with the largest spendable balance; otherwise the
	 * composite engine plans one transaction out of several channels, debited
	 * largest spendable balance first, with the fee split in proportion. The
	 * amount plus the whole fee is checked against the per-payment and daily
	 * limits here, so a refusal comes before anything is reserved. Nothing
	 * moves: the quote is executed with executeChannelSend within
	 * CHANNEL_SEND_QUOTE_TTL_MS.
	 */
	async quoteChannelSend(
		address: string,
		amountSats: number,
		feeratePerkw: number
	): Promise<ChannelSendQuote> {
		if (typeof address !== 'string' || address.length === 0) {
			throw new BeignetError(
				BeignetErrorCode.INVALID_PARAMS,
				'address required'
			);
		}
		requirePositiveSafeInteger(amountSats, 'amountSats');
		requireU32(feeratePerkw, 'feeratePerkw', 253, MAX_SPLICE_FEERATE_PERKW);
		const destinationScript = this._decodeSpliceDestination(address);
		if (!destinationScript) {
			throw new BeignetError(
				BeignetErrorCode.INVALID_PARAMS,
				'address required'
			);
		}
		const quoteId = crypto.randomBytes(32).toString('hex');
		const expiresAt = Date.now() + CHANNEL_SEND_QUOTE_TTL_MS;
		let quote: ChannelSendQuote;
		let channelIds: Buffer[];
		const single = this._singleChannelSend(
			amountSats,
			feeratePerkw,
			destinationScript
		);
		if (single) {
			channelIds = [single.channelId];
			quote = {
				quoteId,
				kind: 'single',
				address,
				amountSats,
				feeSats: single.feeSats,
				totalSats: amountSats + single.feeSats,
				feeratePerkw,
				channels: [
					{
						channelId: single.channelId.toString('hex'),
						debitSats: amountSats,
						feeSats: single.feeSats,
						oldCapacitySats: single.oldCapacitySats,
						newCapacitySats:
							single.oldCapacitySats - amountSats - single.feeSats
					}
				],
				skipped: [],
				expiresAt
			};
		} else {
			const planned = await this.node.planCompositeSpliceOut({
				destinationScript,
				amountSats: BigInt(amountSats),
				fundingFeeratePerkw: feeratePerkw
			});
			if (!planned.ok) throw compositeSpliceRefusalError(planned);
			const plan = planned.plan;
			channelIds = plan.channels.map((c) => c.channelId);
			const channels: ChannelSendQuoteChannel[] = plan.channels.map((c) => ({
				channelId: c.channelId.toString('hex'),
				debitSats: Number(c.debitSats),
				feeSats: Number(c.feeSats),
				oldCapacitySats: Number(c.oldCapacitySats),
				newCapacitySats: Number(c.newCapacitySats)
			}));
			quote = {
				quoteId,
				kind: 'composite',
				address,
				amountSats,
				feeSats: Number(plan.feeSats),
				totalSats: amountSats + Number(plan.feeSats),
				feeratePerkw,
				channels,
				skipped: plan.skipped.map((c) => ({
					channelId: c.channelId.toString('hex'),
					reason: c.reason
				})),
				expiresAt
			};
		}
		this._checkMaxPayment(quote.totalSats, amountSats, {
			name: 'on-chain fees',
			param: 'feeratePerkw'
		});
		this._checkSpendLimit(quote.totalSats);
		this.pruneChannelSendQuotes();
		this.channelSendQuotes().set(quoteId, {
			quote,
			destinationScript,
			channelIds
		});
		return quote;
	}

	/**
	 * The channel with the largest spendable balance whose single splice-out
	 * bound covers the amount plus its fee, or null when none does. The same
	 * predicate spliceOut applies (spliceQuote), on channels that are NORMAL,
	 * not busy, not pending a lock, and whose peer splices.
	 */
	private _singleChannelSend(
		amountSats: number,
		feeratePerkw: number,
		destinationScript: Buffer
	): {
		channelId: Buffer;
		feeSats: number;
		oldCapacitySats: number;
		spendableSats: number;
	} | null {
		let best: {
			channelId: Buffer;
			feeSats: number;
			oldCapacitySats: number;
			spendableSats: number;
		} | null = null;
		const manager = this.node.getChannelManager();
		for (const channel of manager.listChannels()) {
			const channelId = channel.getChannelId();
			if (!channelId) continue;
			if (channel.getState() !== ChannelState.NORMAL) continue;
			// An asset channel is never spliced, and its bitcoin only carries
			// asset outputs: it is no channel a send could be taken from.
			if (channel.getFullState().auxiliaryState) continue;
			if (channel.spliceBusyReason()) continue;
			if (channel.getFullState().spliceInFlight) continue;
			const peer = manager.getPeerForChannel(channelId);
			if (peer && this.node.peerSupportsSplicing(peer) === false) continue;
			let quote: ReturnType<LightningNode['spliceQuote']>;
			try {
				quote = this.node.spliceQuote(
					channelId,
					'out',
					feeratePerkw,
					destinationScript
				);
			} catch {
				continue;
			}
			if (quote.maxAmountSats < amountSats) continue;
			// The amount-specific preflight spliceOut runs: the destination is an
			// interactive-tx output that must clear this channel's negotiated
			// dust floor, and a fee at or above the amount is refused as a
			// footgun. A channel that would refuse at execute is not ranked.
			if (BigInt(amountSats) < channel.spliceInteractiveTxDustFloor()) {
				continue;
			}
			if (quote.feeSats >= amountSats) continue;
			if (!best || quote.spendableSats > best.spendableSats) {
				best = {
					channelId,
					feeSats: quote.feeSats,
					oldCapacitySats: Number(channel.getFundingSatoshis()),
					spendableSats: quote.spendableSats
				};
			}
		}
		return best;
	}

	private pruneChannelSendQuotes(): void {
		const now = Date.now();
		for (const [id, stored] of this.channelSendQuotes()) {
			if (stored.quote.expiresAt < now) this.channelSendQuotes().delete(id);
		}
	}

	/**
	 * Run a quoted channel send (issue #1922). The limits are checked again
	 * against the current ledger. A single-channel quote runs spliceOut and
	 * records amount plus fee at once, as an address-targeted splice-out does.
	 * A composite reserves amount plus fee in _pendingSpendSats at PLANNED,
	 * records it at RELEASED (the point past which the money leaves) and
	 * releases it at ABORTED or CONFLICTED, so a composite that never
	 * releases costs nothing of the day's budget. Executing the same quote id
	 * again returns the first execution and runs nothing (the daemon route is
	 * idempotent on top of this). A stale or unknown quote is refused before
	 * any side effect.
	 */
	async executeChannelSend(quoteId: string): Promise<ChannelSendStatus> {
		requireChannelIdHex(quoteId, 'quoteId');
		const existing = this.channelSendRuns().get(quoteId);
		if (existing) return this.channelSendStatus(existing);
		// A retry that arrives while the first execution is still starting
		// awaits that execution instead of entering the engine again.
		const inflight = this.channelSendInflight().get(quoteId);
		if (inflight) return inflight;
		const execution = this._executeChannelSendOnce(quoteId).finally(() =>
			this.channelSendInflight().delete(quoteId)
		);
		this.channelSendInflight().set(quoteId, execution);
		return execution;
	}

	private async _executeChannelSendOnce(
		quoteId: string
	): Promise<ChannelSendStatus> {
		const stored = this.channelSendQuotes().get(quoteId);
		if (!stored) {
			throw new BeignetError(
				BeignetErrorCode.NOT_FOUND,
				'channel send quote not found (unknown, expired or already executed)'
			);
		}
		if (Date.now() > stored.quote.expiresAt) {
			this.channelSendQuotes().delete(quoteId);
			throw new BeignetError(
				BeignetErrorCode.INVALID_PARAMS,
				'channel send quote expired; quote again'
			);
		}
		const { quote, destinationScript, channelIds } = stored;
		this._checkMaxPayment(quote.totalSats, quote.amountSats, {
			name: 'on-chain fees',
			param: 'feeratePerkw'
		});
		this._checkSpendLimit(quote.totalSats);

		if (quote.kind === 'single') {
			const result = fundingOrRefuse(() =>
				this.node.spliceOut(
					channelIds[0],
					BigInt(quote.amountSats),
					quote.feeratePerkw,
					destinationScript
				)
			);
			if (!result.ok) throw spliceRefusalError(result)!;
			this._recordSpend(quote.totalSats, 'onchain');
			this.channelSendQuotes().delete(quoteId);
			const run: IChannelSendRun = {
				status: {
					id: quoteId,
					kind: 'single',
					stage: 'STARTED',
					address: quote.address,
					amountSats: quote.amountSats,
					feeSats: quote.feeSats,
					channelId: quote.channels[0].channelId,
					startedAt: Date.now()
				}
			};
			this.channelSendRuns().set(quoteId, run);
			this.emit('channel-send:stage', { id: quoteId, stage: 'STARTED' });
			return this.channelSendStatus(run);
		}

		// Composite. The quote may be two minutes old: plan again on the current
		// balances over the quoted channel set, so the fee the engine prices now
		// is what the limits see and the ledger counts (a channel that no longer
		// qualifies refuses the plan).
		const replanned = await this.node.planCompositeSpliceOut({
			destinationScript,
			amountSats: BigInt(quote.amountSats),
			fundingFeeratePerkw: quote.feeratePerkw,
			channelIds
		});
		if (!replanned.ok) throw compositeSpliceRefusalError(replanned);
		const feeSats = Number(replanned.plan.feeSats);
		const totalSats = quote.amountSats + feeSats;
		if (totalSats !== quote.totalSats) {
			this._checkMaxPayment(totalSats, quote.amountSats, {
				name: 'on-chain fees',
				param: 'feeratePerkw'
			});
			this._checkSpendLimit(totalSats);
		}
		const reservation: ICompositeSpendReservation = {
			totalSats,
			charged: false,
			released: false
		};
		const run: IChannelSendRun = {
			status: {
				id: quoteId,
				kind: 'composite',
				stage: 'PLANNED',
				address: quote.address,
				amountSats: quote.amountSats,
				feeSats,
				startedAt: Date.now()
			},
			reservation
		};
		await this._withCompositeStartLock(async () => {
			// Reserve before the engine runs, so a concurrent spend cannot
			// double-count the day's budget while the sessions negotiate, and
			// register the run before the await, so a stage the engine emits
			// inside start() is relayed under the quote id.
			this._pendingSpendSats += totalSats;
			this._startingChannelSend = run;
			this.channelSendRuns().set(quoteId, run);
			let started: Awaited<
				ReturnType<LightningNode['startCompositeSpliceOut']>
			>;
			try {
				started = await this.node.startCompositeSpliceOut({
					destinationScript,
					amountSats: BigInt(quote.amountSats),
					fundingFeeratePerkw: quote.feeratePerkw,
					channelIds
				});
			} catch (err) {
				this._releaseCompositeReservation(reservation);
				this.channelSendRuns().delete(quoteId);
				throw err;
			} finally {
				this._startingChannelSend = null;
			}
			if (!started.ok) {
				this._releaseCompositeReservation(reservation);
				this.channelSendRuns().delete(quoteId);
				throw compositeSpliceRefusalError(started);
			}
			const compositeId = started.id.toString('hex');
			run.status.compositeId = compositeId;
			this.compositeReservations().set(compositeId, reservation);
			this.channelSendQuotes().delete(quoteId);
			// The fee the engine priced at start is what leaves. A balance that
			// moved between the plan above and the start changes it: the
			// reservation follows, and a total the limits no longer admit
			// unwinds the composite before any commitment.
			const startedTotal = quote.amountSats + Number(started.plan.feeSats);
			if (startedTotal !== reservation.totalSats && !reservation.charged) {
				if (startedTotal > reservation.totalSats) {
					try {
						this._checkMaxPayment(startedTotal, quote.amountSats, {
							name: 'on-chain fees',
							param: 'feeratePerkw'
						});
						this._checkSpendLimit(startedTotal - reservation.totalSats);
					} catch (err) {
						this.node.abortCompositeSplice(
							started.id,
							'fee priced at start exceeds the spend limits'
						);
						this._releaseCompositeReservation(reservation);
						this.channelSendRuns().delete(quoteId);
						throw err;
					}
				}
				if (!reservation.released) {
					this._pendingSpendSats += startedTotal - reservation.totalSats;
				}
				reservation.totalSats = startedTotal;
				run.status.feeSats = Number(started.plan.feeSats);
			}
			// Stages the engine emitted inside start() were bound to this run by
			// _onCompositeSpliceStage; the record settles anything that was not.
			this._reconcileCompositeReservation(run, started.id);
		});
		return this.channelSendStatus(run);
	}

	private _withCompositeStartLock<T>(fn: () => Promise<T>): Promise<T> {
		const previous = this._compositeStartChain ?? Promise.resolve();
		const next = previous.then(fn, fn);
		this._compositeStartChain = next.then(
			() => undefined,
			() => undefined
		);
		return next;
	}

	/**
	 * Settle a composite's reservation from its record: RELEASED or later
	 * charges it, ABORTED or CONFLICTED before any charge releases it. Covers
	 * a stage the engine emitted before the run was bound to its id, and
	 * brings the run's status up to the record.
	 */
	private _reconcileCompositeReservation(
		run: IChannelSendRun,
		compositeId: Buffer
	): void {
		const record = this.node.getCompositeSplice(compositeId);
		if (!record) return;
		const reservation = run.reservation;
		if (reservation && !reservation.charged) {
			if (compositeSpliceStageAtLeast(record.stage, 'RELEASED')) {
				this._chargeCompositeReservation(reservation);
			} else if (record.stage === 'ABORTED' || record.stage === 'CONFLICTED') {
				this._releaseCompositeReservation(reservation);
			}
		}
		run.status.stage = record.stage;
		if (record.txid) {
			run.status.txid = txidToDisplayHex(Buffer.from(record.txid, 'hex'));
		}
		if (record.reason) run.status.reason = record.reason;
		if (compositeSpliceStageIsTerminal(record.stage)) {
			run.endedAt ??= Date.now();
		}
	}

	/** The reservation becomes a recorded on-chain spend, once. */
	private _chargeCompositeReservation(
		reservation: ICompositeSpendReservation
	): void {
		if (reservation.charged) return;
		reservation.charged = true;
		this._releaseCompositeReservation(reservation);
		this._recordSpend(reservation.totalSats, 'onchain');
	}

	/**
	 * A single-channel send is a splice-out on one channel, so its outcome is
	 * the channel's: splice:complete moves the run to LOCKED with the new
	 * funding txid, splice:aborted to ABORTED with the reason, each relayed on
	 * channel-send:stage. A run already past STARTED is left alone (a later
	 * splice on the same channel is not this send).
	 */
	private _onSingleChannelSendSpliceEvent(
		channelId: string,
		stage: 'LOCKED' | 'ABORTED',
		detail: { txid?: string; reason?: string }
	): void {
		for (const run of this.channelSendRuns().values()) {
			if (run.status.kind !== 'single') continue;
			if (run.status.channelId !== channelId) continue;
			if (run.status.stage !== 'STARTED') continue;
			run.status.stage = stage;
			if (detail.txid) run.status.txid = detail.txid;
			if (detail.reason) run.status.reason = detail.reason;
			run.endedAt = Date.now();
			const data = {
				id: run.status.id,
				stage,
				...(detail.txid ? { txid: detail.txid } : {}),
				...(detail.reason ? { reason: detail.reason } : {})
			};
			this.log('info', 'Channel send stage', data);
			this.emit('channel-send:stage', data);
		}
	}

	/**
	 * Drop runs that ended longer ago than the engine keeps its records
	 * (COMPOSITE_SPLICE_RETENTION_MS), so a long-lived daemon's list does not
	 * grow without end. A run still under way is never dropped.
	 */
	private pruneChannelSendRuns(): void {
		const cutoff = Date.now() - COMPOSITE_SPLICE_RETENTION_MS;
		for (const [id, run] of this.channelSendRuns()) {
			if (run.endedAt === undefined || run.endedAt >= cutoff) continue;
			this.channelSendRuns().delete(id);
			if (run.status.compositeId) {
				this.compositeReservations().delete(run.status.compositeId);
			}
		}
	}

	private _releaseCompositeReservation(
		reservation: ICompositeSpendReservation
	): void {
		if (reservation.released) return;
		reservation.released = true;
		this._pendingSpendSats = Math.max(
			0,
			this._pendingSpendSats - reservation.totalSats
		);
	}

	/**
	 * A composite's stage (issue #1922). RELEASED converts the reservation into
	 * a recorded on-chain spend; ABORTED or CONFLICTED before the charge
	 * releases it (a charge that already happened stays: CONFLICTED follows
	 * RELEASED, and the budget treats an uncertain outcome as spent, as the
	 * Lightning claims do). The stage is relayed under the quote id, or the
	 * composite id for a composite this node did not quote (a restart).
	 */
	private _onCompositeSpliceStage(event: ICompositeSpliceStageEvent): void {
		const compositeId = event.id.toString('hex');
		let run: IChannelSendRun | undefined;
		for (const candidate of this.channelSendRuns().values()) {
			if (candidate.status.compositeId === compositeId) {
				run = candidate;
				break;
			}
		}
		// PLANNED is the first stage of a new composite and the engine emits it
		// inside start(), before the id comes back: it belongs to the one run
		// that is starting (starts are serialized), which learns its id here.
		const starting = this._startingChannelSend;
		if (
			!run &&
			event.stage === 'PLANNED' &&
			starting &&
			!starting.status.compositeId
		) {
			run = starting;
			run.status.compositeId = compositeId;
			if (run.reservation) {
				this.compositeReservations().set(compositeId, run.reservation);
			}
		}
		const reservation = this.compositeReservations().get(compositeId);
		if (reservation) {
			if (event.stage === 'RELEASED') {
				this._chargeCompositeReservation(reservation);
			} else if (
				(event.stage === 'ABORTED' || event.stage === 'CONFLICTED') &&
				!reservation.charged
			) {
				this._releaseCompositeReservation(reservation);
			}
		}
		const txid = event.txid ? txidToDisplayHex(event.txid) : undefined;
		if (run) {
			run.status.stage = event.stage;
			if (txid) run.status.txid = txid;
			if (event.reason) run.status.reason = event.reason;
			if (compositeSpliceStageIsTerminal(event.stage)) {
				run.endedAt ??= Date.now();
			}
		}
		const data = {
			id: run?.status.id ?? compositeId,
			compositeId,
			stage: event.stage,
			...(txid ? { txid } : {}),
			...(event.reason ? { reason: event.reason } : {})
		};
		this.log('info', 'Channel send stage', data);
		this.emit('channel-send:stage', data);
	}

	private channelSendStatus(run: IChannelSendRun): ChannelSendStatus {
		const status: ChannelSendStatus = { ...run.status };
		if (status.compositeId) {
			const record = this.node.getCompositeSplice(
				Buffer.from(status.compositeId, 'hex')
			);
			if (record) {
				status.record = record;
				status.stage = record.stage;
				if (record.txid) {
					status.txid = txidToDisplayHex(Buffer.from(record.txid, 'hex'));
				}
				if (record.reason) status.reason = record.reason;
			}
		}
		return status;
	}

	private channelSendStatusFromRecord(
		record: ICompositeSpliceRecord
	): ChannelSendStatus {
		return {
			id: record.id,
			kind: 'composite',
			stage: record.stage,
			amountSats: Number(record.amountSats),
			feeSats: Number(record.feeSats),
			compositeId: record.id,
			...(record.txid
				? { txid: txidToDisplayHex(Buffer.from(record.txid, 'hex')) }
				: {}),
			...(record.reason ? { reason: record.reason } : {}),
			startedAt: record.createdAt,
			record
		};
	}

	/**
	 * A channel send by its quote id, or a composite by its record id (one
	 * this node restored without having quoted it). Null when unknown.
	 */
	getChannelSend(id: string): ChannelSendStatus | null {
		requireChannelIdHex(id, 'id');
		this.pruneChannelSendRuns();
		const run = this.channelSendRuns().get(id);
		if (run) return this.channelSendStatus(run);
		const record = this.node.getCompositeSplice(Buffer.from(id, 'hex'));
		return record ? this.channelSendStatusFromRecord(record) : null;
	}

	/** Every channel send this node executed, plus composites it holds without a quote, oldest first. */
	listChannelSends(): ChannelSendStatus[] {
		this.pruneChannelSendRuns();
		const out: ChannelSendStatus[] = [];
		const seen = new Set<string>();
		for (const run of this.channelSendRuns().values()) {
			out.push(this.channelSendStatus(run));
			if (run.status.compositeId) seen.add(run.status.compositeId);
		}
		for (const record of this.node.listCompositeSplices()) {
			if (seen.has(record.id)) continue;
			out.push(this.channelSendStatusFromRecord(record));
		}
		return out.sort((a, b) => a.startedAt - b.startedAt);
	}

	/**
	 * Abort a composite channel send before RELEASED (issue #1922) and return
	 * its status. A single-channel send is a splice-out already under way and
	 * is not aborted from here; past RELEASED the transaction may confirm and
	 * the engine refuses.
	 */
	abortChannelSend(id: string, reason?: string): ChannelSendStatus {
		requireChannelIdHex(id, 'id');
		// The reason rides every session's tx_abort; a value that cannot be
		// encoded would stop the unwind between channels.
		if (reason !== undefined) {
			if (typeof reason !== 'string') {
				throw new BeignetError(
					BeignetErrorCode.INVALID_PARAMS,
					'reason must be a string'
				);
			}
			if (
				Buffer.byteLength(reason, 'utf8') > CHANNEL_SEND_ABORT_REASON_MAX_BYTES
			) {
				throw new BeignetError(
					BeignetErrorCode.INVALID_PARAMS,
					`reason must be at most ${CHANNEL_SEND_ABORT_REASON_MAX_BYTES} bytes of UTF-8`
				);
			}
		}
		const run = this.channelSendRuns().get(id);
		if (run && run.status.kind === 'single') {
			throw new BeignetError(
				BeignetErrorCode.SPLICE_REFUSED,
				'a single-channel send is a splice-out already under way; it cannot be aborted here'
			);
		}
		const compositeId = run?.status.compositeId ?? id;
		const result = this.node.abortCompositeSplice(
			Buffer.from(compositeId, 'hex'),
			reason
		);
		if (!result.ok) {
			throw new BeignetError(
				result.code === CompositeSpliceRefusalCode.NOT_FOUND
					? BeignetErrorCode.NOT_FOUND
					: BeignetErrorCode.SPLICE_REFUSED,
				result.error ?? 'composite splice cannot be aborted'
			);
		}
		const status = this.getChannelSend(id);
		if (!status) {
			throw new BeignetError(
				BeignetErrorCode.NOT_FOUND,
				'channel send not found after the abort'
			);
		}
		return status;
	}

	decodeOfferString(offerStr: string): OfferInfo {
		const offer = decodeOfferInput(offerStr);
		return this.toOfferInfo(offer, offerStr);
	}

	createOffer(options: {
		description: string;
		amountSats?: number;
		issuer?: string;
		expirySecs?: number;
	}): OfferInfo {
		// BOLT 12 has no zero offer_amount. 0 is refused rather than read as
		// "any amount": a price that miscomputed to 0 should not publish an
		// offer that takes whatever the payer sends.
		if (
			options.amountSats !== undefined &&
			(typeof options.amountSats !== 'number' ||
				!Number.isSafeInteger(options.amountSats) ||
				options.amountSats <= 0)
		) {
			throw new BeignetError(
				'INVALID_PARAMS',
				'amountSats must be a positive integer number of satoshis; omit it for an offer that takes any amount'
			);
		}
		if (
			options.expirySecs !== undefined &&
			(typeof options.expirySecs !== 'number' ||
				!Number.isSafeInteger(options.expirySecs) ||
				options.expirySecs <= 0)
		) {
			throw new BeignetError(
				'INVALID_PARAMS',
				'expirySecs must be a positive integer number of seconds'
			);
		}
		requireBolt1String(options.description, 'description');
		requireBolt1String(options.issuer, 'issuer');
		const amountMsat =
			options.amountSats !== undefined
				? BigInt(options.amountSats) * 1000n
				: undefined;
		// Sum in bigint: expirySecs alone is a safe integer, but the sum with
		// now can exceed 2^53 and round before a number-based conversion.
		const absoluteExpiry =
			options.expirySecs !== undefined
				? BigInt(Math.floor(Date.now() / 1000)) + BigInt(options.expirySecs)
				: undefined;
		const { offer, encoded } = this.node.createOffer({
			description: options.description,
			amount: amountMsat,
			issuer: options.issuer,
			absoluteExpiry
		});
		return this.toOfferInfo(offer, encoded);
	}

	/**
	 * Remove a stored offer by its hex id, from memory and storage. Returns
	 * false when no such offer exists.
	 */
	removeOffer(offerId: string): boolean {
		if (!/^[0-9a-f]{64}$/i.test(offerId)) {
			throw new BeignetError(
				'INVALID_PARAMS',
				'offerId must be 64 hex characters'
			);
		}
		return this.node.getOfferManager().removeOffer(Buffer.from(offerId, 'hex'));
	}

	listOffers(): OfferInfo[] {
		const mgr = this.node.getOfferManager();
		// The encoding rides along: it is the string a payer needs, and
		// without it a listing can only show the offer id.
		return mgr
			.listOfferEntries()
			.map(({ offer, encoded }) => this.toOfferInfo(offer, encoded));
	}

	/**
	 * Pay a BOLT 12 offer: request its invoice, then pay that. The fee cap is
	 * maxFeeSats OR maxFeeMsat, never both, exactly as payInvoice takes it
	 * (issue #998); it bounds the public hops plus the invoice's own
	 * blinded-path fee, which the payee writes (issue #1001). Without a cap
	 * the fee is unbounded. `onPaymentHash` is called with the invoice's
	 * payment hash before the HTLC goes out; a throw from it refuses the
	 * payment.
	 */
	async payOffer(
		offerStr: string,
		amountSats?: number,
		timeoutMs = 60_000,
		maxFeeSats?: number,
		maxFeeMsatCap?: number | string,
		onPaymentHash?: (paymentHash: PaymentHashHex) => void
	): Promise<PaymentInfo> {
		if (this.isGraphRestoring()) await this.whenGraphRestored();
		// Paying an offer spends outbound liquidity exactly as payInvoice does,
		// so it runs the same admission: drain mode, both spending limits, a
		// reservation for the in-flight window and the daily accounting on
		// settlement (issue #529). Checked here so a draining node does not even
		// go asking a payee for an invoice.
		this._checkDraining();
		const offer = decodeOfferInput(offerStr);

		// Converted BEFORE the invoice request and before any reservation, as
		// payInvoice does: a refused cap must leave nothing raised and must
		// not have asked the payee for an invoice it will never pay (issue
		// #474). The default cap is sized on the invoice's amount, which the
		// payee has not priced yet, so it is resolved after the request.
		const callerMaxFeeMsat = explicitMaxFeeMsat(maxFeeSats, maxFeeMsatCap);

		// Request invoice from the offer. Guarded before BigInt(): a fractional
		// amount threw an uncaught RangeError that shipped as a scrubbed 500
		// (issue #474).
		const requestOptions =
			amountSats !== undefined
				? {
						amount:
							BigInt(requireNonNegativeSafeInteger(amountSats, 'amountSats')) *
							1000n
				  }
				: undefined;

		const bolt12Invoice = await this.node
			.requestInvoice(offer, requestOptions)
			.catch((err: unknown) => {
				// An offer for another chain.
				if (err instanceof InvalidRequestError) {
					throw new BeignetError(BeignetErrorCode.INVALID_OFFER, err.message);
				}
				// No link to the node the invoice_request is handed to.
				if (
					err instanceof PeerError &&
					err.code === PeerErrorCode.NOT_CONNECTED
				) {
					throw new BeignetError(
						BeignetErrorCode.PEER_NOT_CONNECTED,
						err.message
					);
				}
				throw err;
			});
		// Re-checked after the await: the request is a round trip to the payee,
		// and it is the dispatch below, not the request above, that a drain
		// started meanwhile has to stop.
		this._checkDraining();
		const paymentHashHex = bolt12Invoice.paymentHash.toString('hex');
		onPaymentHash?.(paymentHashHex);

		// What payBolt12Invoice will actually pay is the invoice's own amount:
		// the payee prices the offer, and there is nothing else to pay (an
		// amountless BOLT 12 invoice is refused outright). Admitting on the
		// caller's amountSats instead is the precedence #528 removed from the
		// BOLT 11 paths, so the same rule decides it here too. The fee cap on
		// top of it is the caller's, or the default for that amount (#1008).
		const payAmountMsat = bolt12Invoice.amount ?? requestOptions?.amount;
		const maxFeeMsat =
			callerMaxFeeMsat ?? defaultMaxFeeMsat(payAmountMsat ?? 0n);

		// This attempt's claim on the daily budget, charged by the payment:sent
		// handler in create() rather than by the listener below, for the
		// reason payInvoice's copy documents (issue #977). Held for the whole
		// in-flight window: it is what stops two concurrent offer payments
		// both passing the daily limit before either is charged.
		const claim = this._admitLightningSpend(
			paymentHashHex,
			payAmountMsat,
			maxFeeMsat
		);

		return new Promise<PaymentInfo>((resolve, reject) => {
			const timer = setTimeout(() => {
				cleanup();
				reject(
					this._paymentTimeout(
						bolt12Invoice.paymentHash,
						'Payment',
						timeoutMs,
						claim
					)
				);
			}, timeoutMs);

			const cleanup = (): void => {
				clearTimeout(timer);
				this.node.removeListener('payment:sent', onSent);
				this.node.removeListener('payment:failed', onFailed);
			};

			const onSent = (info: IPaymentInfo): void => {
				if (info.paymentHash.toString('hex') === paymentHashHex) {
					cleanup();
					// Already charged by the handler in create(), which is
					// registered first.
					resolve(this.toPaymentInfo(info));
				}
			};
			const onFailed = (info: IPaymentInfo): void => {
				if (info.paymentHash.toString('hex') === paymentHashHex) {
					cleanup();
					// The handler in create() ran first and released the claim
					// if nothing is out for the hash any more.
					const failDesc = paymentFailureDescription(info) ?? 'unknown';
					reject(
						new BeignetError(
							'PAYMENT_FAILED',
							`Payment failed: ${failDesc}`,
							info.failureCode
						)
					);
				}
			};

			this.node.on('payment:sent', onSent);
			this.node.on('payment:failed', onFailed);

			try {
				this.node.payBolt12Invoice(bolt12Invoice, undefined, maxFeeMsat);
			} catch (err: unknown) {
				cleanup();
				// A payment that never started holds no capacity. Without this a
				// refused dispatch (no route, a duplicate, a missing amount)
				// ratcheted the counter up until the daily limit refused real
				// payments, as it did on the BOLT 11 path (issue #474).
				if (claim) this._closeAsyncSpendClaim(paymentHashHex, claim);
				reject(this._toBeignetPaymentError(err));
			}
		});
	}

	private toOfferInfo(
		offer: import('../lightning/offer/types').IOffer,
		encoded?: string
	): OfferInfo {
		const info: OfferInfo = {
			offerId: offer.offerId.toString('hex'),
			description: offer.description
		};
		if (offer.amount !== undefined) {
			info.amountSats = Math.floor(Number(offer.amount) / 1000);
		}
		if (offer.issuer) info.issuer = offer.issuer;
		if (offer.issuerId) info.issuerId = offer.issuerId.toString('hex');
		if (offer.quantityMax !== undefined)
			info.quantityMax = Number(offer.quantityMax);
		if (offer.absoluteExpiry !== undefined)
			info.absoluteExpiry = Number(offer.absoluteExpiry);
		if (encoded) info.encoded = encoded;
		return info;
	}

	// ─────────────── Invoices (List) ───────────────

	/**
	 * An invoice with its status: PAID on a completed receive for its hash,
	 * from the in-memory record or, once that is pruned, the durable row
	 * (issue #1063); EXPIRED past its expiry otherwise; PENDING until then.
	 */
	getInvoice(paymentHash: PaymentHashHex): InvoiceInfo | null {
		const inv = this.node.getInvoice(
			requirePaymentHashHex(paymentHash).toString('hex')
		);
		if (!inv) return null;
		const live = this.node.getPayment(Buffer.from(inv.paymentHash, 'hex'));
		const paid = live
			? settlesInvoice(live)
			: settlesInvoice(this.storage.loadPayment(inv.paymentHash));
		return this.toInvoiceInfo(inv, paid, live);
	}

	/**
	 * Every invoice with its status, judged as getInvoice judges one. The
	 * durable rows are read at most once per call, for the invoices the map
	 * has no record of, and only their plaintext status and direction: a
	 * wallet polls this every few seconds, and decrypting a row per invoice,
	 * or every row, would not scale with its history (issue #1675).
	 */
	listInvoices(): InvoiceInfo[] {
		let durablePaid: Set<string> | undefined;
		return this.node.listInvoices().map((inv) => {
			const live = this.node.getPayment(Buffer.from(inv.paymentHash, 'hex'));
			let paid: boolean;
			if (live) {
				paid = settlesInvoice(live);
			} else {
				// The fields settlesInvoice reads, so the answer is the same.
				if (!durablePaid) {
					durablePaid =
						this.sqlite()?.paymentHashesWith({
							status: 'COMPLETED',
							direction: SETTLING
						}) ??
						new Set(
							this.storage
								.loadAllPayments()
								.filter(({ payment }) => settlesInvoice(payment))
								.map(({ paymentHash }) => paymentHash)
						);
				}
				paid = durablePaid.has(inv.paymentHash);
			}
			return this.toInvoiceInfo(inv, paid, live);
		});
	}

	private toInvoiceInfo(
		inv: IInvoiceInfo,
		paid: boolean,
		record?: IPaymentInfo
	): InvoiceInfo {
		const info: InvoiceInfo = {
			bolt11: inv.bolt11,
			paymentHash: inv.paymentHash
		};
		if (inv.amountMsat !== undefined) {
			info.amountSats = Number(inv.amountMsat / 1000n);
		}
		if (inv.description) info.description = inv.description;
		if (inv.expiry !== undefined) info.expiry = inv.expiry;
		if (inv.createdAt !== undefined) info.createdAt = inv.createdAt;
		if (inv.auxiliary) info.auxiliary = true;
		// An HTLC of it was on a channel a restore left out: the invoice
		// says what its payment record says. A pruned record is a settled
		// one, and carries no mark.
		const unresolved = !paid && record ? paymentUnresolved(record) : undefined;
		if (unresolved) info.unresolved = unresolved;
		if (paid) {
			info.status = 'PAID';
		} else if (
			inv.createdAt !== undefined &&
			inv.expiry !== undefined &&
			Date.now() / 1000 > inv.createdAt + inv.expiry
		) {
			info.status = 'EXPIRED';
		} else {
			info.status = 'PENDING';
		}
		return info;
	}

	// ─────────────── Health ───────────────

	getHealth(): HealthInfo {
		const blockHeight = this.node.getCurrentBlockHeight();
		const electrumConnected =
			this.wallet?.electrum?.connectedToElectrum ?? false;
		const channels = this.node.listChannels();
		const readyChannels = channels.filter(
			(ch) => ch.state === ChannelState.NORMAL && !isHeldRestore(ch)
		);
		const peerCount = this.node.listPeers().length;
		const graph = this.node.getGraph();

		// Only channels that were fully established and should be operational
		// right now get a vote on "degraded". A channel mid-open, mid-splice or
		// in a cooperative shutdown is a deliberate operation in progress, not a
		// fault: a wallet whose only channel is waiting on funding confirmations
		// is doing exactly what it was asked to. AWAITING_REESTABLISH and
		// ERRORED are the states that mean an established channel is broken.
		const operating = channels.filter(
			(ch) =>
				(ch.state === ChannelState.NORMAL ||
					ch.state === ChannelState.SPLICING) &&
				!isHeldRestore(ch)
		);
		const broken = channels.filter(
			(ch) =>
				ch.state === ChannelState.AWAITING_REESTABLISH ||
				ch.state === ChannelState.ERRORED
		);

		let status: HealthInfo['status'] = 'ready';
		if (!electrumConnected) {
			status = 'degraded';
		} else if (blockHeight === 0) {
			status = 'syncing';
		} else if (broken.length > 0 && operating.length === 0) {
			// Every established channel is broken
			status = 'degraded';
		} else if (peerCount === 0 && operating.length > 0) {
			// Has operational channels but no peers connected to use them with
			status = 'degraded';
		}

		return {
			status,
			uptime: Date.now() - this.startedAt,
			blockHeight,
			electrumConnected,
			peerCount,
			channelCount: channels.length,
			readyChannelCount: readyChannels.length,
			graphNodes: graph.getNodeCount(),
			graphChannels: graph.getChannelCount()
		};
	}

	isReady(): boolean {
		const health = this.getHealth();
		return health.status === 'ready' && health.readyChannelCount > 0;
	}

	// ─────────────── Mainnet Readiness ───────────────

	getMainnetReadiness(): ReadinessReport {
		const checks: ReadinessCheck[] = [];

		// 1. STORAGE_CONFIGURED (CRITICAL) — check if SQLite storage is being used
		checks.push({
			name: 'STORAGE_CONFIGURED',
			status: this.storage ? 'PASS' : 'FAIL',
			severity: 'CRITICAL',
			message: this.storage
				? 'SQLite storage is configured'
				: 'No persistent storage — channel state will be lost on restart'
		});

		// 2. CHAIN_BACKEND_CONNECTED (CRITICAL) — check if electrum/chain backend is connected
		const health = this.getHealth();
		checks.push({
			name: 'CHAIN_BACKEND_CONNECTED',
			status: health.electrumConnected ? 'PASS' : 'FAIL',
			severity: 'CRITICAL',
			message: health.electrumConnected
				? 'Chain backend connected'
				: 'Chain backend not connected — cannot monitor transactions'
		});

		// 3. AUTO_RECONNECT_ENABLED (WARNING)
		const nodeInfo = this.node.getNodeInfo();
		// The channel checks below are about sending and receiving bitcoin.
		// An asset channel is no second channel for that, and its bitcoin
		// only carries asset outputs, so it says nothing about depletion:
		// none of them reads it.
		const listed = this.node.listChannels();
		const channels = listed.filter((ch) => !ch.auxiliary);
		const readyChannels = channels.filter(
			(ch) => ch.state === 'NORMAL' && !isHeldRestore(ch)
		);
		// A wallet whose only channels are asset channels has channels, and
		// none that these checks count. The four checks that tell a wallet
		// with no channel that it has none, or none that is active, say what
		// they left out then, in words that no wallet without an asset
		// channel is ever told. Status and score are untouched.
		const assetOnly =
			channels.length === 0 && listed.some((ch) => ch.auxiliary);
		const noChannels = assetOnly
			? {
					anchor:
						'No ordinary Lightning channel yet (anchor will be used by default); asset channels are not counted here',
					sufficient:
						'No ordinary Lightning channel yet; asset channels are not counted here'
			  }
			: {
					anchor: 'No channels yet (anchor will be used by default)',
					sufficient: 'No channels yet'
			  };

		checks.push({
			name: 'AUTO_RECONNECT_ENABLED',
			status: nodeInfo.networkingEnabled ? 'PASS' : 'WARN',
			severity: 'WARNING',
			message: nodeInfo.networkingEnabled
				? 'Networking and auto-reconnect enabled'
				: 'Networking disabled — node cannot reconnect to peers'
		});

		// 4. ANCHOR_CHANNELS_PREFERRED (WARNING)
		const hasAnchor = channels.some(
			(ch) => ch.channelType != null && isAnchorChannel(ch.channelType)
		);
		checks.push({
			name: 'ANCHOR_CHANNELS_PREFERRED',
			status: hasAnchor || channels.length === 0 ? 'PASS' : 'WARN',
			severity: 'WARNING',
			message: hasAnchor
				? 'Anchor channels in use (recommended for fee bumping)'
				: channels.length === 0
				? noChannels.anchor
				: 'No anchor channels — consider opening anchor channels for improved fee management'
		});

		// 5. HAS_ACTIVE_CHANNEL (INFO)
		checks.push({
			name: 'HAS_ACTIVE_CHANNEL',
			status: readyChannels.length > 0 ? 'PASS' : 'WARN',
			severity: 'INFO',
			message:
				readyChannels.length > 0
					? `${readyChannels.length} active channel(s)`
					: assetOnly
					? 'No active ordinary Lightning channel: open one to send and receive bitcoin over Lightning; asset channels are not counted here'
					: 'No active channels — open a channel to send/receive payments'
		});

		// 6. GOSSIP_GRAPH_POPULATED (INFO)
		const graph = this.node.getGraph();
		checks.push({
			name: 'GOSSIP_GRAPH_POPULATED',
			status: graph.getChannelCount() > 0 ? 'PASS' : 'WARN',
			severity: 'INFO',
			message:
				graph.getChannelCount() > 0
					? `Gossip graph has ${graph.getNodeCount()} nodes and ${graph.getChannelCount()} channels`
					: 'Gossip graph is empty — pathfinding will not work until gossip is synced'
		});

		// 7. FEE_ESTIMATOR_AVAILABLE (WARNING)
		const feeSnapshot = this.getFeeSnapshot();
		checks.push({
			name: 'FEE_ESTIMATOR_AVAILABLE',
			status: feeSnapshot !== null ? 'PASS' : 'WARN',
			severity: 'WARNING',
			message:
				feeSnapshot !== null
					? `Fee estimator active (${feeSnapshot.sampleCount} samples)`
					: 'Fee estimator has no data — fee-sensitive operations may use defaults'
		});

		// 8. ELECTRUM_REDUNDANCY (WARNING) — single electrum server is a SPOF
		checks.push({
			name: 'ELECTRUM_REDUNDANCY',
			status: this.electrumServerCount > 1 ? 'PASS' : 'WARN',
			severity: 'WARNING',
			message:
				this.electrumServerCount > 1
					? `${this.electrumServerCount} Electrum servers configured for failover`
					: 'Only 1 Electrum server configured — no failover if it goes down'
		});

		// 9. BACKUP_CONFIGURED (WARNING) — no backup means channel state could be lost
		checks.push({
			name: 'BACKUP_CONFIGURED',
			status: this.backupPath ? 'PASS' : 'WARN',
			severity: 'WARNING',
			message: this.backupPath
				? `Automated backups configured to ${this.backupPath}`
				: 'No backup path configured — channel state is only in the primary database'
		});

		// 10. SUFFICIENT_CHANNELS (WARNING) — single channel is a SPOF
		checks.push({
			name: 'SUFFICIENT_CHANNELS',
			status:
				readyChannels.length >= 2 || channels.length === 0 ? 'PASS' : 'WARN',
			severity: 'WARNING',
			message:
				readyChannels.length >= 2
					? `${readyChannels.length} ready channels (redundancy OK)`
					: channels.length === 0
					? noChannels.sufficient
					: `Only ${readyChannels.length} ready channel — single channel is a point of failure`
		});

		// 11. CHANNEL_BALANCE_HEALTH (INFO) — all channels depleted in one direction
		const depletedChannels = readyChannels.filter((ch) => {
			const capacity = ch.fundingSatoshis;
			if (capacity === 0n) return false;
			const localPct = Number(
				(ch.localBalanceMsat * 100n) / (capacity * 1000n)
			);
			return localPct > 90 || localPct < 10;
		});
		checks.push({
			name: 'CHANNEL_BALANCE_HEALTH',
			status:
				readyChannels.length === 0 ||
				depletedChannels.length < readyChannels.length
					? 'PASS'
					: 'WARN',
			severity: 'INFO',
			message:
				readyChannels.length === 0
					? assetOnly
						? 'No active ordinary Lightning channel to assess; asset channels are not counted here'
						: 'No active channels to assess'
					: depletedChannels.length < readyChannels.length
					? 'Channel balances are healthy'
					: `All ${readyChannels.length} channel(s) are >90% depleted in one direction`
		});

		// 12. CHANNEL_BACKUP: the recovery tier, which decides what a lost
		// device costs (issue #454). The severity follows the outcome because
		// the scoring below is severity specific: a fenced or namespace-lost
		// node is a CRITICAL failure (it must not operate, or can never open
		// another channel), everything short of a confirmed guardian quorum
		// is a WARNING.
		checks.push(this.channelBackupReadiness());

		// Calculate weighted score
		// CRITICAL failures = -30, WARNINGs = -10, INFOs = -5
		let score = 100;
		let hasCriticalFailure = false;
		for (const check of checks) {
			if (check.status === 'FAIL' && check.severity === 'CRITICAL') {
				hasCriticalFailure = true;
				score -= 30;
			} else if (check.status === 'WARN' && check.severity === 'WARNING') {
				score -= 10;
			} else if (check.status === 'WARN' && check.severity === 'INFO') {
				score -= 5;
			}
		}
		score = Math.max(0, score);

		return {
			score,
			ready: !hasCriticalFailure,
			checks
		};
	}

	private channelBackupReadiness(): ReadinessCheck {
		const name = 'CHANNEL_BACKUP';
		const mode = this.recoveryMode;
		if (mode === 'off') {
			return {
				name,
				status: 'WARN',
				severity: 'WARNING',
				message:
					'No recovery mode: a lost device can only force-close its ' +
					'channels from the SCB (set BEIGNET_RECOVERY_MODE)'
			};
		}
		const status = this.node.getRecoveryStatus();
		if (status.fenced || status.gate === 'fenced') {
			return {
				name,
				status: 'FAIL',
				severity: 'CRITICAL',
				message:
					'Another device owns this recovery namespace; this node is ' +
					'fenced and must not operate'
			};
		}
		if (status.backfillLost) {
			return {
				name,
				status: 'FAIL',
				severity: 'CRITICAL',
				message:
					'This recovery namespace lost its guardian backfill; no ' +
					'further channel state can be proven durable'
			};
		}
		if (mode === 'peer-storage') {
			return {
				name,
				status: 'WARN',
				severity: 'WARNING',
				message:
					'Recovery capsules go to storage peers only (Tier 2 restore ' +
					'via /recovery/restore-capsule); no guardian quorum, so no ' +
					'fencing between devices'
			};
		}
		if (status.gate !== 'confirmed') {
			return {
				name,
				status: 'WARN',
				severity: 'WARNING',
				message:
					`Guardian mode ${mode}: the quorum has not confirmed this ` +
					'lease yet; channels stay quarantined'
			};
		}
		return {
			name,
			status: 'PASS',
			severity: 'WARNING',
			message:
				`Channel state replicated to a guardian quorum (${mode}, durable ` +
				`through ${status.lastDurableSequence}); a lost device resumes ` +
				'its channels'
		};
	}

	// ─────────────── Liquidity Advisor ───────────────

	getLiquiditySnapshot(): LiquiditySnapshot {
		const snapshot = this.node.getLiquiditySnapshot();
		// Preserve the legacy balance-minus-reserve estimate for existing
		// readers. The new ceiling uses the same commitment costs, splice
		// views and voucher buffer as the channel's outbound add gate.
		let reserveMsat = 0n;
		let sendableMsat = 0n;
		let maxSendableMsat = 0n;
		for (const ch of this.node.listChannels()) {
			// An asset channel is left out, as the engine's snapshot leaves
			// it out: its bitcoin cannot be sent as a Lightning payment.
			if (ch.auxiliary) continue;
			maxSendableMsat += ch.spendableOutboundMsat ?? 0n;
			// A held restore is NORMAL with htlcUsable false, so this two-clause
			// test admitted it on the first clause alone (issue #469). Its
			// balance is real, but it can carry nothing, so it contributes no
			// sendable sats and reserves nothing worth reporting.
			if (isHeldRestore(ch)) continue;
			// Held on an adopted splice that can never confirm (issue #2248):
			// its balance is on a funding the chain cannot take.
			if (ch.fundingConflict) continue;
			if (ch.state !== ChannelState.NORMAL && !ch.htlcUsable) continue;
			const chReserveMsat = ch.localReserveMsat ?? 0n;
			reserveMsat += chReserveMsat;
			const effLocalMsat =
				ch.pendingSpliceLocalBalanceMsat !== undefined &&
				ch.pendingSpliceLocalBalanceMsat < ch.localBalanceMsat
					? ch.pendingSpliceLocalBalanceMsat
					: ch.localBalanceMsat;
			sendableMsat +=
				effLocalMsat > chReserveMsat ? effLocalMsat - chReserveMsat : 0n;
		}
		return {
			totalLocalBalanceSats: snapshot.totalLocalBalanceSats,
			totalRemoteBalanceSats: snapshot.totalRemoteBalanceSats,
			totalCapacitySats: snapshot.totalCapacitySats,
			channelCount: snapshot.channelCount,
			activeChannelCount: snapshot.activeChannelCount,
			outboundLiquidityPct: snapshot.outboundLiquidityPct,
			inboundLiquidityPct: snapshot.inboundLiquidityPct,
			reserveSats: Number(reserveMsat / 1000n),
			sendableSats: Number(sendableMsat / 1000n),
			maxSendableSats: Number(maxSendableMsat / 1000n),
			recommendations: snapshot.recommendations
		};
	}

	/**
	 * Advisor recommendations: the liquidity analysis (same engine as
	 * getLiquiditySnapshot) plus the concrete circular-rebalance plan the
	 * executor would run. Read-only -- nothing is executed.
	 */
	getAdvisorRecommendations(): AdvisorRecommendations {
		const plan: RebalancePlanInfo[] = this.node
			.planRebalanceRecommendations()
			.map((p) => ({
				fromChannelId: p.fromChannelId,
				toChannelId: p.toChannelId,
				amountSats: Number(p.amountSats),
				reason: p.reason
			}));
		return { ...this.getLiquiditySnapshot(), rebalancePlan: plan };
	}

	/**
	 * Circular rebalance: self-payment out over fromChannelId and back in over
	 * toChannelId. Aborts (without paying anything) if the route fee exceeds
	 * maxFeeSats.
	 */
	async rebalanceChannel(
		fromChannelId: ChannelIdHex,
		toChannelId: ChannelIdHex,
		amountSats: number,
		maxFeeSats: number
	): Promise<RebalanceResult> {
		if (this.isGraphRestoring()) await this.whenGraphRestored();
		const fromIdBuf = requireChannelIdHex(fromChannelId, 'fromChannelId');
		const toIdBuf = requireChannelIdHex(toChannelId, 'toChannelId');
		if (!Number.isInteger(amountSats) || amountSats <= 0)
			throw new BeignetError(
				BeignetErrorCode.INVALID_PARAMS,
				'amountSats must be a positive integer'
			);
		if (!Number.isInteger(maxFeeSats) || maxFeeSats < 0)
			throw new BeignetError(
				BeignetErrorCode.INVALID_PARAMS,
				'maxFeeSats must be a non-negative integer'
			);
		// Refused before the fee cap is charged: a rebalance moves bitcoin,
		// and the bitcoin of an asset channel only carries its units.
		for (const [name, id] of [
			['fromChannelId', fromIdBuf],
			['toChannelId', toIdBuf]
		] as const) {
			if (this.assetChannelMark(id).auxiliary) {
				throw new BeignetError(
					BeignetErrorCode.INVALID_PARAMS,
					`${name} is an asset channel, and an asset channel is not rebalanced`
				);
			}
		}
		this._checkDraining();
		// A shutdown waits on any backup in flight before the engine learns of
		// it, so the engine would still send.
		if (this.destroyed) {
			throw new BeignetError(
				BeignetErrorCode.NODE_DESTROYED,
				'Node is shutting down; no new rebalances accepted'
			);
		}
		// The amount comes back round the loop, so the fee is all a rebalance
		// spends. The cap is charged before anything is sent, so a crash or a
		// teardown with the HTLC still out leaves it charged. Once the outcome
		// is known the day gets back what the route did not take, or all of
		// it when the rebalance failed. A timed-out wait keeps the cap, since
		// the HTLC can still settle.
		this._checkSpendLimit(maxFeeSats);
		this._recordSpend(maxFeeSats);
		this._liveRebalanceChargeSats += maxFeeSats;
		let spentSats = maxFeeSats;
		let result: IRebalanceResult;
		try {
			result = await this.node.rebalanceChannel({
				fromChannelId: fromIdBuf,
				toChannelId: toIdBuf,
				amountSats: BigInt(amountSats),
				maxFeeSats: BigInt(maxFeeSats)
			});
			spentSats = spendLimitSats(result.feeMsat);
		} catch (err) {
			if (!(err instanceof PaymentWaitTimeoutError)) spentSats = 0;
			throw err;
		} finally {
			if (!this.destroyed) this._refundSpend(maxFeeSats - spentSats);
			this._liveRebalanceChargeSats -= maxFeeSats;
		}
		this.log('info', 'Rebalance completed', {
			fromChannelId,
			toChannelId,
			amountSats,
			feeMsat: result.feeMsat.toString()
		});
		return {
			paymentHash: result.paymentHash.toString('hex'),
			amountSats,
			feeMsat: result.feeMsat.toString(),
			feeSats: spendLimitSats(result.feeMsat),
			hops: result.hops
		};
	}

	/**
	 * Execute the advisor's rebalance plan under the per-UTC-day fee budget
	 * (persisted, so restarts cannot overspend the same day). The fees it
	 * pays are charged to the daily spend limit too.
	 */
	async executeRebalances(
		budgetSatsPerDay?: number
	): Promise<RebalanceExecutionSummary> {
		if (
			budgetSatsPerDay !== undefined &&
			(!Number.isInteger(budgetSatsPerDay) || budgetSatsPerDay < 0)
		) {
			throw new BeignetError(
				BeignetErrorCode.INVALID_PARAMS,
				'budgetSatsPerDay must be a non-negative integer'
			);
		}
		this._checkDraining();
		// Refused here as in rebalanceChannel: a run during a shutdown's backup
		// wait sends nothing, but the refund is skipped once destroyed, so the
		// charge below would stand.
		if (this.destroyed) {
			throw new BeignetError(
				BeignetErrorCode.NODE_DESTROYED,
				'Node is shutting down; no new rebalances accepted'
			);
		}
		// Charged up front as rebalanceChannel is, at the whole day's fee
		// budget, which bounds what the run can spend whatever the advisor has
		// already spent today.
		const holdSats = this.node.rebalanceBudgetSatsPerDay(budgetSatsPerDay);
		// With no budget given this is the configured autoRebalance one, which
		// nothing has checked yet, and a NaN would poison the ledger.
		if (!Number.isInteger(holdSats) || holdSats < 0) {
			throw new BeignetError(
				BeignetErrorCode.INVALID_PARAMS,
				'autoRebalance.budgetSatsPerDay must be a non-negative integer'
			);
		}
		this._checkSpendLimit(holdSats);
		this._recordSpend(holdSats);
		this._liveRebalanceChargeSats += holdSats;
		let spentSats = holdSats;
		// The engine asks before each plan. A refusal before the first ask
		// sent nothing, but a throw after it (a log listener, say) can follow
		// a paid rebalance, so the whole charge stands then.
		let reachedPlans = false;
		let summary: IRebalanceExecutionSummary;
		try {
			summary = await this.node.executeRebalanceRecommendations({
				budgetSatsPerDay,
				stopRequested: () => {
					reachedPlans = true;
					// A shutdown sets destroyed without draining, and reaches the
					// engine only after any backup in flight has finished.
					return this._draining || this.destroyed;
				}
			});
			spentSats = spendLimitSats(summary.feeSpentMsat);
		} catch (err) {
			if (!reachedPlans) spentSats = 0;
			throw err;
		} finally {
			// A teardown can cut a wait short with its HTLC out, which the
			// summary does not count, so the whole charge stands then. A run
			// that crossed midnight, where the engine's budget started over,
			// leaves the new day charged all it spent.
			if (!this.destroyed) this._refundSpend(holdSats - spentSats);
			this._liveRebalanceChargeSats -= holdSats;
		}
		return {
			attempts: summary.attempts.map((a) => ({
				fromChannelId: a.fromChannelId,
				toChannelId: a.toChannelId,
				amountSats: Number(a.amountSats),
				status: a.status,
				feeMsat: a.feeMsat?.toString(),
				error: a.error
			})),
			succeeded: summary.succeeded,
			failed: summary.failed,
			skippedBudget: summary.skippedBudget,
			feeSpentMsat: summary.feeSpentMsat.toString(),
			budgetRemainingMsat: summary.budgetRemainingMsat.toString()
		};
	}

	// ─────────────── Fee Advisor ───────────────

	getFeeSnapshot(): FeeSnapshot | null {
		return this.node.getFeeSnapshot();
	}

	// ─────────────── Channel Suggestions ───────────────

	getChannelSuggestions(count?: number): ChannelSuggestion[] {
		return this.node.getChannelSuggestions(count);
	}

	// ─────────────── Route Estimation & Probing ───────────────

	estimateRouteFee(bolt11: string, amountSats?: number): RouteEstimate | null {
		const estimate = this.node.estimateRouteFee(bolt11, amountSats);
		if (!estimate) return null;
		return { ...estimate, feeMsat: estimate.feeMsat.toString() };
	}

	estimatePayment(bolt11: string, amountSats?: number): PaymentEstimate | null {
		const estimate = this.node.estimatePayment(bolt11, amountSats);
		if (!estimate) return null;
		return {
			...estimate,
			estimatedFeeMsat: estimate.estimatedFeeMsat.toString()
		};
	}

	probeRoute(
		destination: string,
		amountSats: number
	): {
		success: boolean;
		feeSats?: number;
		feeMsat?: string;
		hops?: number;
		path?: Array<{ pubkey: string; shortChannelId: string }>;
	} {
		const { feeMsat, ...result } = this.node.probeRoute(
			destination,
			amountSats
		);
		if (feeMsat === undefined || !result.path) return result;
		return {
			...result,
			feeMsat: feeMsat.toString(),
			path: result.path.map((hop) => ({
				pubkey: hop.pubkey,
				shortChannelId: formatScid(Buffer.from(hop.shortChannelId, 'hex'))
			}))
		};
	}

	// ─────────────── Graph Queries ───────────────

	/**
	 * Whether a deferred restore of the stored network map
	 * (deferGraphRestore) is still running.
	 */
	isGraphRestoring(): boolean {
		return this.node?.isGraphRestoring?.() ?? false;
	}

	/**
	 * Settles once the stored network map is back: at once when it came back
	 * inside create(), or when a deferred restore ends. False when a storage
	 * failure or the node's destruction cut it short. It never rejects.
	 */
	whenGraphRestored(): Promise<boolean> {
		return this.node?.whenGraphRestored?.() ?? Promise.resolve(true);
	}

	/**
	 * How the stored network map came back as the node was built, with how
	 * long building the node took in all (`constructMs`), or null before
	 * there is a node or for one without storage. A phone's boot report reads
	 * it as soon as create() returns.
	 */
	getGraphRestoreStats(): IGraphRestoreStats | null {
		const stats = this.node?.getGraphRestoreStats() ?? null;
		if (!stats) return null;
		return this._nodeConstructMs === undefined
			? stats
			: { ...stats, constructMs: this._nodeConstructMs };
	}

	getGraphInfo(): GraphInfo {
		const graph = this.node.getGraph();
		const info: GraphInfo = {
			nodeCount: graph.getNodeCount(),
			channelCount: graph.getChannelCount()
		};
		if (this._lastGraphSyncAt !== undefined) {
			info.lastSyncAt = this._lastGraphSyncAt;
		}
		if (this.isGraphRestoring()) info.restoring = true;
		return info;
	}

	getGraphNode(pubkey: string): GraphNodeInfo | null {
		if (!/^[0-9a-fA-F]{66}$/.test(pubkey)) {
			throw new BeignetError(
				BeignetErrorCode.INVALID_PARAMS,
				'pubkey must be a 33-byte hex string'
			);
		}
		const graph = this.node.getGraph();
		const node = graph.getNode(Buffer.from(pubkey, 'hex'));
		if (!node) return null;
		const info: GraphNodeInfo = {
			pubkey: node.nodeId.toString('hex'),
			channelCount: node.channels.size,
			channels: graph
				.getNodeChannels(node.nodeId)
				.map((ch) => formatScid(ch.shortChannelId))
		};
		const ann = node.announcement;
		if (ann) {
			// alias is a fixed 32-byte field, zero-padded on the wire
			const alias = ann.alias
				.subarray(0, ann.alias.indexOf(0) === -1 ? 32 : ann.alias.indexOf(0))
				.toString('utf8');
			if (alias.length > 0) info.alias = alias;
			info.color = ann.rgbColor.toString('hex');
			info.addresses = ann.addresses.map((a) => ({
				type: a.type,
				host: a.host,
				port: a.port
			}));
			info.featuresHex = ann.features.toString('hex');
			info.lastUpdate = ann.timestamp;
		}
		return info;
	}

	getGraphChannel(scid: string): GraphChannelInfo | null {
		const scidBuf = parseScid(scid);
		const channel = this.node.getGraph().getChannel(scidBuf);
		if (!channel) return null;
		return this.toGraphChannelInfo(channel);
	}

	/** Paged dump of known graph channels (limit is capped at 500). */
	describeGraph(limit?: number, offset?: number): GraphDescribeResult {
		const cappedLimit = Math.min(
			Math.max(1, Math.floor(limit ?? GRAPH_DESCRIBE_MAX_LIMIT)),
			GRAPH_DESCRIBE_MAX_LIMIT
		);
		const safeOffset = Math.max(0, Math.floor(offset ?? 0));
		const graph = this.node.getGraph();
		return {
			totalChannels: graph.getChannelCount(),
			limit: cappedLimit,
			offset: safeOffset,
			channels: graph
				.getChannelPage(safeOffset, cappedLimit)
				.map((ch) => this.toGraphChannelInfo(ch))
		};
	}

	private toGraphChannelInfo(channel: IGraphChannel): GraphChannelInfo {
		const info: GraphChannelInfo = {
			shortChannelId: formatScid(channel.shortChannelId),
			node1Pubkey: channel.nodeId1.toString('hex'),
			node2Pubkey: channel.nodeId2.toString('hex')
		};
		// Capacity is not gossiped; the larger advertised htlc_maximum_msat is
		// the best known lower bound.
		const max1 = channel.update1?.htlcMaximumMsat;
		const max2 = channel.update2?.htlcMaximumMsat;
		const best = (max1 ?? 0n) > (max2 ?? 0n) ? max1 : max2;
		if (best !== undefined) info.capacitySats = Number(best / 1000n);
		if (channel.update1) {
			info.node1Policy = this.toGraphChannelPolicy(channel.update1);
		}
		if (channel.update2) {
			info.node2Policy = this.toGraphChannelPolicy(channel.update2);
		}
		return info;
	}

	private toGraphChannelPolicy(
		update: IChannelUpdateMessage
	): GraphChannelPolicy {
		const policy: GraphChannelPolicy = {
			feeBaseMsat: update.feeBaseMsat,
			feeProportionalMillionths: update.feeProportionalMillionths,
			cltvExpiryDelta: update.cltvExpiryDelta,
			htlcMinimumMsat: update.htlcMinimumMsat.toString(),
			disabled: (update.channelFlags & CHANNEL_FLAG_DISABLED) !== 0,
			lastUpdate: update.timestamp
		};
		if (update.htlcMaximumMsat !== undefined) {
			policy.htlcMaximumMsat = update.htlcMaximumMsat.toString();
		}
		return policy;
	}

	/**
	 * Compute a route to a destination WITHOUT sending. The returned hops mirror
	 * the shape POST /payment/send-to-route accepts, so the two compose.
	 */
	queryRoute(
		destination: string,
		amountSats: number,
		maxFeeSats?: number
	): RouteQueryResult {
		if (!/^[0-9a-fA-F]{66}$/.test(destination)) {
			throw new BeignetError(
				BeignetErrorCode.INVALID_PARAMS,
				'destination must be a 33-byte hex string'
			);
		}
		if (!Number.isInteger(amountSats) || amountSats <= 0) {
			throw new BeignetError(
				BeignetErrorCode.INVALID_PARAMS,
				'amountSats must be a positive integer'
			);
		}
		// Checked here rather than at the comparison below, which only runs
		// when a route was found: a bad ceiling is the caller's mistake either
		// way, and it used to reach BigInt() unguarded (issue #474).
		if (maxFeeSats !== undefined) {
			requireNonNegativeSafeInteger(maxFeeSats, 'maxFeeSats');
		}
		const amountMsat = BigInt(amountSats) * 1000n;
		const route = this.node.queryRoute(
			Buffer.from(destination, 'hex'),
			amountMsat,
			DEFAULT_MIN_FINAL_CLTV_EXPIRY
		);
		if (!route) {
			throw new BeignetError(
				BeignetErrorCode.NO_ROUTE,
				'No route found to destination'
			);
		}
		if (
			maxFeeSats !== undefined &&
			route.totalFeeMsat > BigInt(maxFeeSats) * 1000n
		) {
			throw new BeignetError(
				'FEE_EXCEEDS_MAX',
				`Route fee ${route.totalFeeMsat} msat exceeds maximum ${maxFeeSats} sats`
			);
		}
		return {
			destination,
			amountSats,
			hops: routeHopsToJson(route),
			totalAmountMsat: route.totalAmountMsat.toString(),
			totalFeeMsat: route.totalFeeMsat.toString(),
			totalCltvDelta: route.totalCltvDelta,
			finalCltvExpiry: DEFAULT_MIN_FINAL_CLTV_EXPIRY
		};
	}

	/**
	 * Send a payment along an explicit route (from queryRoute / POST
	 * /route/query). paymentSecret is required by most modern invoices.
	 *
	 * Admitted like every other pay path (issue #1017): drain mode, the
	 * per-payment and daily limits, and a claim on the daily budget, all on
	 * what the first hop carries, which is exactly what leaves this node. No
	 * fee cap sits on top, since the route spells its fee out. Before this
	 * the route ran only the drain check, and its settlement, finding no
	 * claim, was never charged.
	 */
	sendToRoute(
		paymentHash: PaymentHashHex,
		route: { hops: RouteHop[] },
		paymentSecret?: string
	): PaymentInfo {
		const paymentHashBuf = requirePaymentHashHex(paymentHash);
		if (!route || !Array.isArray(route.hops) || route.hops.length === 0) {
			throw new BeignetError(
				BeignetErrorCode.INVALID_PARAMS,
				'route.hops must be a non-empty array'
			);
		}
		if (
			paymentSecret !== undefined &&
			!/^[0-9a-fA-F]{64}$/.test(paymentSecret)
		) {
			throw new BeignetError(
				BeignetErrorCode.INVALID_PARAMS,
				'paymentSecret must be a 32-byte hex string'
			);
		}
		this._checkDraining();
		const hops = jsonToRouteHops(route.hops);
		const finalHop = hops[hops.length - 1];
		// The claim is keyed the way the settlement will look it up: the
		// engine reports the hash as lowercase hex, and the caller may send
		// uppercase.
		const paymentHashHex = paymentHashBuf.toString('hex');
		// The wire amount is what the first hop is asked to carry.
		const sentMsat = hops[0].amountToForwardMsat;
		if (sentMsat < finalHop.amountToForwardMsat) {
			throw new BeignetError(
				BeignetErrorCode.INVALID_PARAMS,
				'route.hops[0].amountToForwardMsat must cover the final hop: the first hop carries the amount plus every fee'
			);
		}
		// The engine records the route it is handed, so the totals ride along
		// and the record reports a real fee rather than NaN.
		const wireRoute = {
			hops,
			totalAmountMsat: sentMsat,
			totalFeeMsat: sentMsat - finalHop.amountToForwardMsat,
			totalCltvDelta: hops[0].outgoingCltvValue
		};
		const claim = this._admitLightningSpend(paymentHashHex, sentMsat, 0n);
		let payment: IPaymentInfo;
		try {
			payment = this.node.sendPaymentToRoute(
				wireRoute,
				paymentHashBuf,
				finalHop.outgoingCltvValue,
				paymentSecret ? Buffer.from(paymentSecret, 'hex') : undefined,
				finalHop.amountToForwardMsat
			);
		} catch (err) {
			// A payment that never started holds no capacity (issue #474).
			if (claim) this._closeAsyncSpendClaim(paymentHashHex, claim);
			if (err instanceof BeignetError) throw err;
			// Surface library payment errors (NO_CHANNEL_TO_HOP, ...) by code
			const code =
				err !== null && typeof err === 'object' && 'code' in err
					? (err as { code: unknown }).code
					: undefined;
			throw new BeignetError(
				isBeignetErrorCode(code) ? code : 'PAYMENT_FAILED',
				err instanceof Error ? err.message : String(err)
			);
		}
		// A refusal the engine reports by return dispatched nothing, so the
		// reservation goes; the record stays, as sendPaymentAsync's does. A
		// settlement inside the call was charged by the handler in create(),
		// which found the claim under this hash.
		if (claim && payment.status === PaymentStatus.FAILED) {
			this._releaseAsyncSpendClaim(claim);
		}
		return this.toPaymentInfo(payment);
	}

	/**
	 * The gate on every asset payment this node originates (issue #2093,
	 * step 13): admitted exactly as sendToRoute admits a route. Drain mode,
	 * the per-payment and daily limits, and a claim on the daily budget
	 * under the payment hash, all on what the route asks the first hop to
	 * carry, in sats: the payment's worth and every routing fee, and never
	 * less than the bitcoin its HTLC carries. The settlement is charged by
	 * the payment:sent handler in create(), which finds the claim under the
	 * hash as it does for every other pay path.
	 *
	 * A refusal is returned with its own code (SPENDING_LIMIT_EXCEEDED,
	 * SERVICE_DRAINING) and its sentence, and reaches whoever sent the
	 * payment as AuxiliaryPaymentError ASSET_PAYMENT_REFUSED with that code
	 * in `reason`. Nothing was recorded or sent, and nothing is claimed.
	 */
	private admitAssetPayment(
		payment: Parameters<AuxiliaryPaymentGate>[0]
	): ReturnType<AuxiliaryPaymentGate> {
		// What this node pays itself comes back in, less the fee.
		const sentMsat = payment.toItself
			? payment.routeAmountMsat - payment.amountMsat
			: payment.routeAmountMsat > payment.wireAmountMsat
			? payment.routeAmountMsat
			: payment.wireAmountMsat;
		// Issue #2098, step 9: an HTLC of a host that sets sendInParts comes
		// with its total and its id, and is admitted as a part of its
		// payment, which is judged whole.
		const part =
			payment.totalMsat !== undefined && payment.htlcId !== undefined
				? `${payment.channelId.toString('hex')}:offered-${payment.htlcId}`
				: undefined;
		let claim: AsyncSpendClaim | undefined;
		try {
			this._checkDraining();
			claim =
				part !== undefined
					? this._admitAssetPart(payment.paymentHash, sentMsat, part)
					: this._admitLightningSpend(
							payment.paymentHash.toString('hex'),
							sentMsat,
							0n
					  );
		} catch (err) {
			if (err instanceof BeignetError) {
				return { reason: err.code, message: err.message };
			}
			throw err;
		}
		if (claim) {
			// The send that asked is synchronous and is not this daemon's to
			// wrap. Once it has returned or thrown, a claim whose payment
			// dispatched nothing holds no budget (issue #474): the engine
			// refused it after the gate, with no record or a failed one. A
			// part's claim goes when its own part was not sent or has failed.
			const held = claim;
			const paymentHash = Buffer.from(payment.paymentHash);
			queueMicrotask(() => {
				if (!held.reserved) return;
				try {
					if (part !== undefined) {
						const listed = this.node
							.getAuxiliaryPaymentHtlcs(paymentHash)
							.find((entry) => assetPartKey(entry) === part);
						if (listed && !listed.failed) return;
					} else {
						if (this.node.hasHtlcInFlight(paymentHash)) return;
						const record = this.node.getPayment(paymentHash);
						if (record?.status === PaymentStatus.PENDING) return;
					}
				} catch {
					// A node that cannot answer is one that sends nothing.
				}
				this._releaseAsyncSpendClaim(held);
			});
		}
		return undefined;
	}

	/**
	 * Issue #2098, step 9: the admission of a part of an asset payment sent
	 * in parts. The per-payment limit is judged on the payment whole: what
	 * its parts that have not failed and this one ask their first hops to
	 * carry, each never less than its carrier. The daily limit is judged on
	 * this part, beside every claim held, as for any payment. The claim is
	 * tied to the part.
	 */
	private _admitAssetPart(
		paymentHash: Buffer,
		sentMsat: bigint,
		part: string
	): AsyncSpendClaim | undefined {
		const spendSats = paymentAdmissionSats(sentMsat, 0n);
		if (spendSats === 0) return undefined;
		const amountSats = spendLimitSats(sentMsat);
		// An HTLC id is taken again only after the channel refused the part
		// that had it: that part's claim, if its release has not run yet, goes
		// now, so the part sent in its place does not count it.
		for (const claim of this._asyncSpendClaims.get(
			paymentHash.toString('hex')
		) ?? []) {
			if (claim.part === part && claim.reserved) {
				this._releaseAsyncSpendClaim(claim);
			}
		}
		const out = this._assetPartsOutSats(paymentHash);
		this._checkMaxPayment(out + spendSats, out + amountSats);
		this._checkSpendLimit(spendSats, amountSats);
		return this._openAsyncSpendClaim(
			paymentHash.toString('hex'),
			spendSats,
			part
		);
	}

	/**
	 * Issue #2098, step 9: what the parts of an asset payment sent in parts
	 * that have not failed ask their first hops to carry, in sats, each
	 * never less than its carrier and rounded up on its own, as each was
	 * admitted. Zero for a payment with none.
	 */
	private _assetPartsOutSats(paymentHash: Buffer): number {
		return this._assetPartsSpendSats(paymentHash) ?? 0;
	}

	/**
	 * Issue #2098, step 9: the figure a payment sent in parts is charged at
	 * its settle, live and at the boot reconciliation alike: what every part
	 * that did not fail asked its first hop to carry, each never less than
	 * its carrier, in sats. Undefined for a payment that was not sent in
	 * parts, which is charged as before.
	 */
	private _assetPartsSpendSats(paymentHash: Buffer): number | undefined {
		let parts: ReturnType<LightningNode['getAuxiliaryPaymentHtlcs']>;
		try {
			// Only the node's own record of an asset payment says it was sent
			// in parts; a key of that name on any other record is a label.
			if (this.node.getPayment(paymentHash)?.auxiliary !== true) {
				return undefined;
			}
			parts = this.node.getAuxiliaryPaymentHtlcs(paymentHash);
		} catch {
			return undefined;
		}
		const sent = parts.filter(
			(entry) =>
				entry.routeAmountMsat !== undefined &&
				entry.wireAmountMsat !== undefined
		);
		if (sent.length === 0) return undefined;
		return sent
			.filter((entry) => !entry.failed)
			.reduce(
				(sum, entry) =>
					sum +
					spendLimitSats(
						entry.routeAmountMsat! > entry.wireAmountMsat!
							? entry.routeAmountMsat!
							: entry.wireAmountMsat!
					),
				0
			);
	}

	/**
	 * Issue #2098, step 9: a part of an asset payment sent in parts ended
	 * without paying (`failed`), or ended on the chain, which the engine's
	 * listing says how: its claim gives its reservation back. The claims of
	 * the payment's other parts are kept.
	 */
	private _releaseAssetPartClaim(
		paymentHash: Buffer,
		part: string,
		failed: boolean
	): void {
		const claims = this._asyncSpendClaims.get(paymentHash.toString('hex'));
		const claim = claims?.find(
			(entry) => entry.part === part && entry.reserved
		);
		if (!claim) return;
		if (!failed) {
			try {
				const listed = this.node
					.getAuxiliaryPaymentHtlcs(paymentHash)
					.find((entry) => assetPartKey(entry) === part);
				if (!listed?.failed) return;
			} catch {
				return;
			}
		}
		this._releaseAsyncSpendClaim(claim);
	}

	/**
	 * The gate on every forward with an asset leg through this node (issue
	 * #2098, step 7). Drain mode, which stops this wallet's own payments,
	 * also refuses such a forward before anything of it is offered, so that
	 * a drain before a stop or a downgrade starts no new one and lets those
	 * in flight end. Every other forward goes through: no limit of this
	 * daemon's counts a forward, and an ordinary forward is not refused by
	 * drain mode either. The refusal carries SERVICE_DRAINING as its code.
	 */
	private admitAssetForward(): ReturnType<AuxiliaryForwardGate> {
		if (this._draining) {
			return {
				reason: 'SERVICE_DRAINING',
				message: 'Node is draining: no new forwards with an asset leg'
			};
		}
		return undefined;
	}

	// ─────────────── Channel Readiness Helpers ───────────────

	getReadyChannels(): ChannelInfo[] {
		return this.node
			.listChannels()
			.filter((ch) => ch.state === ChannelState.NORMAL && !isHeldRestore(ch))
			.map((ch) => this.toChannelInfo(ch));
	}

	canSend(amountSats: number): {
		canSend: boolean;
		bestChannelId?: string;
		availableSats: number;
	} {
		// The routes reach this through parseIntParam, but an SDK caller does
		// not, and a fractional amount threw out of BigInt() (issue #474).
		const amountMsat =
			BigInt(requireNonNegativeSafeInteger(amountSats, 'amountSats')) * 1000n;
		let bestChannel: ChannelInfo | null = null;
		let bestAvailableMsat = 0n;
		let totalAvailableMsat = 0n;

		for (const ch of this.node.listChannels()) {
			if (ch.state !== ChannelState.NORMAL || isHeldRestore(ch)) continue;
			// An asset channel sends no bitcoin payment.
			if (ch.auxiliary) continue;
			// Subtract channel reserve — we must maintain this minimum balance
			const reserveMsat = ch.localReserveMsat ?? 0n;
			const available =
				ch.localBalanceMsat > reserveMsat
					? ch.localBalanceMsat - reserveMsat
					: 0n;
			totalAvailableMsat += available;
			if (available > bestAvailableMsat) {
				bestAvailableMsat = available;
				bestChannel = this.toChannelInfo(ch);
			}
		}

		return {
			canSend: bestAvailableMsat >= amountMsat,
			bestChannelId: bestChannel?.channelId,
			availableSats: Number(totalAvailableMsat / 1000n)
		};
	}

	canReceive(amountSats: number): {
		canReceive: boolean;
		bestChannelId?: string;
		availableSats: number;
	} {
		// Same as canSend: guarded for the SDK callers the route parsing does
		// not cover (issue #474).
		const amountMsat =
			BigInt(requireNonNegativeSafeInteger(amountSats, 'amountSats')) * 1000n;
		let bestChannel: ChannelInfo | null = null;
		let bestAvailableMsat = 0n;
		let totalAvailableMsat = 0n;

		for (const ch of this.node.listChannels()) {
			if (ch.state !== ChannelState.NORMAL || isHeldRestore(ch)) continue;
			// An asset channel receives no bitcoin payment.
			if (ch.auxiliary) continue;
			// Subtract channel reserve — remote must maintain this minimum balance
			const reserveMsat = ch.remoteReserveMsat ?? 0n;
			const available =
				ch.remoteBalanceMsat > reserveMsat
					? ch.remoteBalanceMsat - reserveMsat
					: 0n;
			totalAvailableMsat += available;
			if (available > bestAvailableMsat) {
				bestAvailableMsat = available;
				bestChannel = this.toChannelInfo(ch);
			}
		}

		return {
			canReceive: bestAvailableMsat >= amountMsat,
			bestChannelId: bestChannel?.channelId,
			availableSats: Number(totalAvailableMsat / 1000n)
		};
	}

	// ─────────────── Payment Metadata ───────────────

	setPaymentMetadata(
		paymentHash: PaymentHashHex,
		metadata: Record<string, string>
	): void {
		const hash = requirePaymentHashHex(paymentHash);
		try {
			this.node.setPaymentMetadata(hash, metadata);
		} catch (err: unknown) {
			if (err instanceof InvalidRequestError) {
				throw new BeignetError(BeignetErrorCode.INVALID_PARAMS, err.message);
			}
			throw err;
		}
	}

	// ─────────────── Payment Queue ───────────────

	/**
	 * How a payment the payment queue was dispatching ended, from this
	 * node's own record for its invoice: one the process stopped during
	 * (issue #967), or one whose HTLC was still out when the queue's own
	 * payment timeout fired (issue #976). The queue's resolver for such an
	 * entry: it must know this before sending the invoice again or recording
	 * a verdict. The engine refuses to pay a hash that was paid or still has
	 * an HTLC out (#975), so a re-send can no longer pay twice, but it would
	 * come back from payInvoiceSafe as the old record, PENDING while its
	 * HTLC is out; this resolver waits for the outcome instead.
	 *
	 * Resolves once every HTLC the node offered for the hash is terminal,
	 * which for one stuck at a peer can take until its expiry. 'completed'
	 * when the preimage is known or the record says COMPLETED; 'unpaid'
	 * otherwise, since the PENDING record is committed before any HTLC is
	 * offered and the HTLC view covers offered HTLCs even without a record:
	 * resolved with no preimage means nothing was paid. The in-memory record
	 * and preimage are pruned 24 hours after completion (and oldest first past
	 * the size cap), and the cleanup tick can run before this does, so the
	 * durable record is read before answering 'unpaid': pruning leaves it on
	 * disk. Throws while there is no node to ask (restore pending, a capsule
	 * restore rebuilding it, a restart required, destroyed) or the durable
	 * record cannot be read; the queue then leaves the entry for the next
	 * start.
	 */
	async resolveInterruptedPayment(
		bolt11: string
	): Promise<InterruptedPaymentOutcome> {
		if (this.destroyed) {
			throw new BeignetError(
				BeignetErrorCode.NODE_DESTROYED,
				'Node is shut down; an interrupted payment is settled at the next start'
			);
		}
		if (this._restorePending || this._resuming) {
			throw new BeignetError(
				'NODE_RESTORE_PENDING',
				'No node is running yet to settle an interrupted payment against'
			);
		}
		if (this._restartRequired) {
			throw new BeignetError(
				'NODE_RESTART_REQUIRED',
				'A capsule restore replaced this database; an interrupted payment ' +
					'is settled after the restart'
			);
		}
		let paymentHash: Buffer;
		try {
			// The decoder sendPayment uses. A string it cannot decode never
			// reached an HTLC, and sending it again fails it as before.
			paymentHash = decodeInvoice(bolt11).paymentHash;
		} catch {
			return { status: 'unpaid' };
		}
		const hashHex = paymentHash.toString('hex');
		const view = await this.node.awaitPaymentResolution(paymentHash);
		if (view.preimage || view.status === PaymentStatus.COMPLETED) {
			return { status: 'completed', paymentHash: hashHex };
		}
		// Only an OUTGOING record counts: the preimage store alone also holds
		// this node's own invoices' preimages. A read that throws propagates,
		// so the entry waits rather than being sent on a guess.
		const durable = this.storage.loadPayment(hashHex);
		if (
			durable?.direction === PaymentDirection.OUTGOING &&
			(durable.status === PaymentStatus.COMPLETED ||
				durable.preimage !== undefined)
		) {
			return { status: 'completed', paymentHash: hashHex };
		}
		return { status: 'unpaid' };
	}

	/**
	 * True when a new HTLC can go out now: some channel accepts one, or no
	 * channel can ever come to (none at all, or only closing, closed or held
	 * ones), where waiting would never end and a payment fails on its own
	 * terms (issue #967).
	 */
	private canCarryHtlc(): boolean {
		// What waits on this is the payment of invoices, and none goes over
		// an asset channel: it is neither the channel that can carry one
		// nor a channel worth waiting for.
		const live = this.node
			.getChannelManager()
			.listChannels()
			.filter((ch) => canBecomeUsable(ch) && !ch.getFullState().auxiliaryState);
		return live.length === 0 || live.some((ch) => ch.acceptsNewHtlcs());
	}

	/**
	 * Run `run` once this node can pay: after a pending guardian restore has
	 * built the node, once the node is ready, and once some channel can carry
	 * an HTLC. node:ready alone comes after the peers' init handshakes and
	 * before any channel_reestablish, when every restored channel still
	 * refuses new HTLCs: a payment sent then fails for want of a route, and
	 * one held back by canSend waits for the next enqueue. Never while a
	 * capsule restore rebuilds the node or a restart is required, and never
	 * after shutdown. The payment queues start here (issue #967).
	 */
	whenReadyToPay(run: () => void): void {
		if (this.destroyed) return;
		if (this._restorePending) {
			// Shutdown removes every listener, so this cannot outlive the node.
			this.once('recovery:restored', () => this.whenReadyToPay(run));
			return;
		}
		if (this._resuming || this._restartRequired) return;
		const node = this.node;
		// Bound to the node it was asked about: a capsule restore that
		// rebuilds the node retires the wait.
		const live = (): boolean =>
			!this.destroyed &&
			!this._resuming &&
			!this._restartRequired &&
			this.node === node;
		let ready: Promise<void>;
		try {
			ready = node.waitForReady(BeignetNode.MAX_TIMER_MS);
		} catch {
			return;
		}
		ready
			.then(
				() => {
					if (!live()) return;
					if (this.canCarryHtlc()) {
						run();
						return;
					}
					// Looked at again when a channel becomes usable, and when one
					// closes or goes away, which can leave no live channel.
					// Shutdown removes every listener, so this cannot outlive
					// the node; a retired wait removes itself on the next event.
					const recheck = (): void => {
						if (live() && !this.canCarryHtlc()) return;
						this.removeListener('channel:usable', recheck);
						untypedEmitter.removeListener.call(this, CHANNELS_CHANGED, recheck);
						if (live()) run();
					};
					this.on('channel:usable', recheck);
					untypedEmitter.on.call(this, CHANNELS_CHANGED, recheck);
				},
				() => {
					// Destroyed (a shutdown, or a capsule restore rebuilding the
					// node) before it was ready: nothing to start.
				}
			)
			.catch((err: unknown) => {
				try {
					this.log('warn', 'Starting the payment queue failed', {
						error: err instanceof Error ? err.message : String(err)
					});
				} catch {
					// A throwing log listener must not become an unhandled
					// rejection either.
				}
			});
	}

	/**
	 * The one payment queue this process runs over the payment_queue table
	 * (issue #978), built on first use. The daemon's routes under /queue and
	 * enqueuePayment/listQueue/cancelQueuedPayment all serve this instance:
	 * a second queue over the same table would restore and dispatch the same
	 * rows. It persists through the node's CURRENT storage, so it survives an
	 * in-process capsule resume that replaces the database.
	 */
	getPaymentQueue(): PaymentQueue {
		if (!this.paymentQueue) {
			this.paymentQueue = new PaymentQueue(
				(bolt11, timeout, maxFee, amount, meta) =>
					this.payInvoiceSafe(bolt11, {
						timeoutMs: timeout,
						maxFeeSats: maxFee,
						amountSats: amount,
						metadata: meta
					}),
				// No node yet (a guardian restore pending): no capacity, for
				// now, rather than a throw (issue #967).
				(amount) =>
					(this.node as LightningNode | undefined)
						? this.canSend(amount)
						: { canSend: false, availableSats: 0 },
				{
					// A restored entry that was in flight is settled against
					// the node's record before anything sends it again (issue
					// #967).
					resolveInterrupted: (b) => this.resolveInterruptedPayment(b),
					// The capacity check for an entry whose amount is only in
					// its invoice uses that amount, rounded up to whole sats
					// as payInvoice admits it (issue #981). A string that does
					// not decode throws, which the queue takes as no amount.
					invoiceAmountSats: (b) =>
						paymentSpendSats(decodeInvoiceInput(b).amountMsat)
				},
				// The queue's rows are SQLite tables, so a node on injected
				// storage keeps its queue in memory.
				this.storageInjected ? undefined : this.liveQueueStorage()
			);
			// First built after shutdown began, while the database stays open
			// for the wallet: the rows it restored must not dispatch against
			// the stopped node and persist 'failed' (issue #958). Otherwise
			// they dispatch once the node can pay, not on the next enqueue(),
			// and one held back by canSend is looked at again whenever a
			// channel can carry HTLCs again (issue #967).
			if (this.destroyed) {
				this.paymentQueue.stop();
			} else {
				this.whenReadyToPay(() => this.paymentQueue?.start());
				this.on('channel:usable', () => this.paymentQueue?.poke());
			}
		}
		return this.paymentQueue;
	}

	/**
	 * The payment queue's view of storage: this.storage on every call, never
	 * the handle the queue was built over. A capsule resume closes that
	 * handle and installs a new one, and a write to the closed one throws
	 * (issue #978).
	 */
	private liveQueueStorage(): IPaymentQueueStorage {
		const sqlite = (): SqliteStorage => this.sqlite()!;
		return {
			saveQueueEntry: (entry) => sqlite().saveQueueEntry(entry),
			updateQueueEntryStatus: (id, status, error, completedAt) =>
				sqlite().updateQueueEntryStatus(id, status, error, completedAt),
			deleteQueueEntry: (id) => sqlite().deleteQueueEntry(id),
			loadAllQueueEntries: () => sqlite().loadAllQueueEntries(),
			loadActiveQueueEntries: () => sqlite().loadActiveQueueEntries(),
			loadQueueHistory: (limit, before) =>
				sqlite().loadQueueHistory(limit, before),
			loadQueueEntry: (id) => sqlite().loadQueueEntry(id)
		};
	}

	enqueuePayment(
		bolt11: string,
		priority?: number,
		opts?: {
			amountSats?: number;
			maxFeeSats?: number;
			metadata?: Record<string, string>;
		}
	): QueuedPayment {
		return this.getPaymentQueue().enqueue(bolt11, priority, opts);
	}

	listQueue(): QueuedPayment[] {
		return this.getPaymentQueue().list();
	}

	getQueuedPayment(id: string): QueuedPayment | undefined {
		return this.getPaymentQueue().get(id);
	}

	listQueueHistory(opts?: {
		limit?: number;
		before?: string;
	}): QueuedPayment[] {
		return this.getPaymentQueue().history(opts);
	}

	cancelQueuedPayment(id: string): boolean {
		return this.getPaymentQueue().cancel(id);
	}

	// ─────────────── Statistics ───────────────

	getStats(windowMs?: number): NodeStats {
		// A payment that asset HTLCs carried is in no bitcoin total: its
		// amount and its fee are not what was paid (issue #2093). The daily
		// spending limit still charges it. Nor is one of the node to itself:
		// nothing of it was sent or received.
		const payments = this.node
			.listPayments()
			.filter((payment) => !payment.auxiliary && !payment.itself);
		const now = Date.now();
		let sent = 0;
		let received = 0;
		let failed = 0;
		let satsSent = 0;
		let satsReceived = 0;
		let feesPaid = 0;
		let totalPaymentTimeMs = 0;
		let completedWithTimeCount = 0;
		let totalFeePct = 0;
		let feePctCount = 0;

		for (const p of payments) {
			// Apply time window filter
			if (windowMs !== undefined && now - p.createdAt > windowMs) continue;

			if (p.direction === 'OUTGOING' && p.status === 'COMPLETED') {
				sent++;
				// The same figures getPayment reports: what left the node, and
				// for MPP the fee over every part, not the first (#1185).
				satsSent += paymentAmountSats(p);
				const feeMsat = paymentFeeMsat(p);
				if (feeMsat !== undefined) {
					feesPaid += spendLimitSats(feeMsat);
					if (p.amountMsat > 0n) {
						totalFeePct += (Number(feeMsat) / Number(p.amountMsat)) * 100;
						feePctCount++;
					}
				}
				if (p.completedAt && p.createdAt) {
					totalPaymentTimeMs += p.completedAt - p.createdAt;
					completedWithTimeCount++;
				}
			} else if (p.direction === 'INCOMING' && p.status === 'COMPLETED') {
				received++;
				satsReceived += paymentAmountSats(p);
			} else if (p.status === 'FAILED') {
				failed++;
			}
		}

		const totalAttempts = sent + failed;
		const successRate = totalAttempts > 0 ? sent / totalAttempts : 0;

		const stats: NodeStats = {
			totalPaymentsSent: sent,
			totalPaymentsReceived: received,
			totalPaymentsFailed: failed,
			totalSatsSent: satsSent,
			totalSatsReceived: satsReceived,
			totalFeesPaid: feesPaid,
			successRate: Math.round(successRate * 10000) / 10000, // 4 decimal places
			uptimeMs: Date.now() - this.startedAt
		};

		if (windowMs !== undefined) {
			stats.windowMs = windowMs;
		}

		if (completedWithTimeCount > 0) {
			stats.avgPaymentTimeSec =
				Math.round((totalPaymentTimeMs / completedWithTimeCount / 1000) * 100) /
				100;
		}

		if (feePctCount > 0) {
			stats.avgFeePct = Math.round((totalFeePct / feePctCount) * 100) / 100;
		}

		return stats;
	}

	// ─────────────── Action Log ───────────────

	getActionLog(options?: {
		category?: string;
		since?: number;
		limit?: number;
	}): ActionLogEntry[] {
		return this.node.getActionLog(options);
	}

	// ─────────────── Prometheus Metrics ───────────────

	getMetrics(): string {
		const lines: string[] = [];
		const health = this.getHealth();
		const balance = this.getBalance();
		const stats = this.getStats();
		const channels = this.node.listChannels();

		// Channel counts by state
		const stateCounts: Record<string, number> = {};
		for (const ch of channels) {
			stateCounts[ch.state] = (stateCounts[ch.state] || 0) + 1;
		}
		lines.push('# HELP beignet_channels_total Number of channels by state');
		lines.push('# TYPE beignet_channels_total gauge');
		for (const [state, count] of Object.entries(stateCounts)) {
			lines.push(`beignet_channels_total{state="${state}"} ${count}`);
		}
		if (Object.keys(stateCounts).length === 0) {
			lines.push('beignet_channels_total{state="NONE"} 0');
		}

		// Payment counts
		lines.push(
			'# HELP beignet_payments_total Total payments by status and direction'
		);
		lines.push('# TYPE beignet_payments_total gauge');
		lines.push(
			`beignet_payments_total{status="COMPLETED",direction="OUTGOING"} ${stats.totalPaymentsSent}`
		);
		lines.push(
			`beignet_payments_total{status="COMPLETED",direction="INCOMING"} ${stats.totalPaymentsReceived}`
		);
		lines.push(
			`beignet_payments_total{status="FAILED",direction="OUTGOING"} ${stats.totalPaymentsFailed}`
		);

		// Balance
		lines.push('# HELP beignet_balance_sats Balance in satoshis by type');
		lines.push('# TYPE beignet_balance_sats gauge');
		lines.push(`beignet_balance_sats{type="onchain"} ${balance.onchain}`);
		lines.push(`beignet_balance_sats{type="lightning"} ${balance.lightning}`);
		lines.push(`beignet_balance_sats{type="total"} ${balance.total}`);

		// Electrum connected
		lines.push(
			'# HELP beignet_electrum_connected Whether Electrum backend is connected'
		);
		lines.push('# TYPE beignet_electrum_connected gauge');
		lines.push(
			`beignet_electrum_connected ${health.electrumConnected ? 1 : 0}`
		);

		// Peer count
		lines.push('# HELP beignet_peers_connected Number of connected peers');
		lines.push('# TYPE beignet_peers_connected gauge');
		lines.push(`beignet_peers_connected ${health.peerCount}`);

		// Uptime
		lines.push('# HELP beignet_uptime_seconds Node uptime in seconds');
		lines.push('# TYPE beignet_uptime_seconds gauge');
		lines.push(
			`beignet_uptime_seconds ${Math.floor(
				(Date.now() - this.startedAt) / 1000
			)}`
		);

		// Block height
		lines.push('# HELP beignet_block_height Current block height');
		lines.push('# TYPE beignet_block_height gauge');
		lines.push(`beignet_block_height ${health.blockHeight}`);

		// Success rate
		lines.push(
			'# HELP beignet_payment_success_rate Payment success rate (0-1)'
		);
		lines.push('# TYPE beignet_payment_success_rate gauge');
		lines.push(`beignet_payment_success_rate ${stats.successRate}`);

		// Fees paid
		lines.push(
			'# HELP beignet_fees_paid_sats Total routing fees paid in satoshis'
		);
		lines.push('# TYPE beignet_fees_paid_sats counter');
		lines.push(`beignet_fees_paid_sats ${stats.totalFeesPaid}`);

		// Graph size
		lines.push('# HELP beignet_graph_nodes Number of nodes in gossip graph');
		lines.push('# TYPE beignet_graph_nodes gauge');
		lines.push(`beignet_graph_nodes ${health.graphNodes}`);
		lines.push(
			'# HELP beignet_graph_channels Number of channels in gossip graph'
		);
		lines.push('# TYPE beignet_graph_channels gauge');
		lines.push(`beignet_graph_channels ${health.graphChannels}`);

		return lines.join('\n') + '\n';
	}

	// ─────────────── Database Backup ───────────────

	/** Export an authenticated channel checkpoint for offline repair on this wallet's original device. */
	async backupAssetChannelFrame(
		channelId: string,
		destPath: string
	): Promise<void> {
		const sqlite = this.sqlite();
		if (!sqlite?.canRecoverAssetSplice)
			throw new BeignetError(
				'INVALID_PARAMS',
				'Asset channel recovery frames require the enrolled original wallet'
			);
		writeAssetChannelFrame(
			destPath,
			deriveBackupMacKey(this.walletSeed()),
			() => sqlite.createAssetChannelRecoveryFrame(channelId)
		);
	}

	/** Back up the database to `destPath`, with its MAC in backupMacPath(destPath). */
	async backup(destPath: string): Promise<void> {
		const sqlite = this.sqlite();
		if (!sqlite) {
			throw new BeignetError(
				'INVALID_PARAMS',
				'backup() copies the SQLite database; this node runs on the storage passed to create()'
			);
		}
		await sqlite.backup(destPath);
		await writeBackupMac(deriveBackupMacKey(this.walletSeed()), destPath);
	}

	/**
	 * Back up the live database and (for generation 6 final wallets) its opening
	 * signer in safe order (database first, signer second), preserving origin
	 * binding and writing a MAC for each file.
	 */
	async backupPair(
		destPath: string,
		options?: { overwrite?: boolean }
	): Promise<{
		path: string;
		macPath: string;
		signerPath: string | null;
		signerMacPath: string | null;
	}> {
		const sqlite = this.sqlite();
		if (!sqlite) {
			throw new BeignetError(
				'INVALID_PARAMS',
				'backupPair() copies the SQLite database; this node runs on the storage passed to create()'
			);
		}
		const { dbPath, signerPath } = await sqlite.backupPair(destPath, options);
		const macKey = deriveBackupMacKey(this.walletSeed());
		await writeBackupMac(macKey, dbPath);
		let signerMacPath: string | null = null;
		if (signerPath) {
			await writeBackupMac(macKey, signerPath);
			signerMacPath = backupMacPath(signerPath);
		}
		return {
			path: dbPath,
			macPath: backupMacPath(dbPath),
			signerPath,
			signerMacPath
		};
	}

	/**
	 * The live database, its signer and sidecars, and the instance lock. A node on
	 * injected storage has no database file, so only its lock, if it holds one.
	 */
	storageFiles(): string[] {
		if (this.storageInjected) return this._lockPath ? [this._lockPath] : [];
		const dataDir = this.requireDataDir();
		const dbPath = nodeFs().realpathSync.native(
			path.join(dataDir, `${this.networkName}.db`)
		);
		const signerPath = `${dbPath}${SIGNER_SUFFIX}`;
		return [
			dbPath,
			`${dbPath}-wal`,
			`${dbPath}-shm`,
			`${dbPath}-journal`,
			signerPath,
			`${signerPath}-wal`,
			`${signerPath}-shm`,
			`${signerPath}-journal`,
			path.join(dataDir, `${this.networkName}.lock`)
		];
	}

	private performScheduledBackup(): void {
		if (!this.backupPath || this.destroyed) return;
		this._backupPromise = this.backup(this.backupPath)
			.then(() => {
				this.log('info', 'Scheduled backup completed', {
					path: this.backupPath
				});
				this.emit('backup:completed', {
					path: this.backupPath!,
					timestamp: Date.now()
				});
			})
			.catch((err: Error) => {
				this.log('error', 'Scheduled backup failed', {
					path: this.backupPath,
					error: err.message
				});
				this.emit('backup:failed', {
					path: this.backupPath!,
					error: err.message,
					timestamp: Date.now()
				});
			})
			.finally(() => {
				this._backupPromise = undefined;
			});
	}

	/** Trigger an on-demand backup (if backupPath is configured) */
	triggerBackup(): void {
		this.performScheduledBackup();
	}

	// ─────────────── Static Channel Backup ───────────────

	/**
	 * Build, encrypt, and persist the static channel backup. The blob is
	 * encrypted under the BIP39 seed of the wallet mnemonic (same seed material
	 * as storage encryption), written atomically to <dataDir>/channels.scb, and
	 * also returned for out-of-band storage. A node without a dataDir writes
	 * no file, and returns an empty path.
	 */
	exportStaticChannelBackup(): {
		encoded: string;
		channelCount: number;
		path: string;
	} {
		const data = this.node.buildStaticChannelBackupData();
		const backup: IStaticChannelBackup = {
			version: 1,
			network: data.network,
			createdAt: Date.now(),
			channels: data.channels
		};
		const seed = this.walletSeed();
		const encoded = encodeScb(backup, seed);
		if (this.dataDir === undefined) {
			return { encoded, channelCount: data.channels.length, path: '' };
		}
		const scbPath = path.join(this.dataDir, 'channels.scb');
		// Atomic write: a crash mid-write must never leave a truncated backup.
		// Owner-only: the blob is seed-encrypted, but it still names every
		// channel and peer of this wallet (issue #1004).
		writeFileAtomic(scbPath, encoded);
		return { encoded, channelCount: data.channels.length, path: scbPath };
	}

	/**
	 * Restore channels from an encoded static channel backup blob.
	 *
	 * Decrypts the blob with this wallet's seed (the SCB is only decodable with
	 * the mnemonic that created it), refuses a backup taken on a different
	 * network, and hands the entries to the library recovery flow: each unknown
	 * channel is reconstructed in a broadcast-banned ERRORED state, its funding
	 * outpoint is watched, and funds arrive on-chain when the peer force-closes.
	 */
	async restoreFromScb(encoded: string): Promise<{
		recovering: string[];
		skipped: Array<{ channelId: ChannelIdHex; reason: string }>;
		channelCount: number;
	}> {
		const seed = this.walletSeed();
		const backup = decodeScb(encoded.trim(), seed);
		const expectedNetwork = this.toLnNetwork(this.networkName);
		if (backup.network !== expectedNetwork) {
			throw new BeignetError(
				'INVALID_PARAMS',
				`SCB network "${backup.network}" does not match this node's network "${expectedNetwork}"`
			);
		}
		const { recovering, skipped } =
			await this.node.recoverFromStaticChannelBackup(backup.channels);
		this.log('info', 'SCB restore processed', {
			channelCount: backup.channels.length,
			recovering: recovering.length,
			skipped: skipped.length
		});
		return { recovering, skipped, channelCount: backup.channels.length };
	}

	/**
	 * Re-export the SCB after a channel-set change. A backup failure must never
	 * crash the node, so failures only log a warning. When peer storage is
	 * enabled, the fresh blob is also pushed to every connected peer that
	 * advertises option_provide_storage (and to capable peers on connect).
	 */
	private refreshStaticChannelBackup(): void {
		if (
			this.destroyed ||
			this._restartRequired ||
			// One of an earlier generation has final channels alone.
			(this._bootOpts?.finalTaprootWallet && !this._bootOpts.assetConversion)
		)
			return;
		try {
			const { encoded, channelCount } = this.exportStaticChannelBackup();
			if (!this.peerStorageEnabled) return;
			// With a recovery mode on, the library's Recovery Capsule (which
			// embeds this same SCB) is the blob storage peers hold, on its own
			// rate-limited schedule; pushing the plain SCB beside it would just
			// race it for the one slot a provider keeps (issue #453).
			if (this.recoveryNodeConfig?.enabled) return;
			// An empty backup can only destroy a provider's last good copy, and
			// a seed-restored node connects to its old peers precisely to get
			// that copy back. Push empties only after a real backup went out
			// this run (the last channel closed: a truthful update).
			if (channelCount === 0 && !this._pushedChannelBackup) return;
			const sent = this.node.distributePeerStorage(
				Buffer.from(encoded, 'utf8')
			);
			if (channelCount > 0) this._pushedChannelBackup = true;
			if (sent > 0) {
				this.log('debug', 'Pushed SCB to peer storage', { peers: sent });
			}
		} catch (err) {
			this.log('warn', 'Static channel backup refresh failed', {
				error: err instanceof Error ? err.message : String(err)
			});
		}
	}

	/**
	 * Validate a peer-returned storage blob as OUR seed-encrypted SCB and keep
	 * the newest valid one. Undecodable blobs are ignored: peers are untrusted
	 * and may return anything.
	 */
	private handleRetrievedPeerStorage(peerPubkey: string, blob: Buffer): void {
		// A Recovery Capsule (spec 5.4) is what a node in any recovery mode
		// pushes; it embeds an SCB, so Tier 1 never regresses when the blob
		// a peer returns happens to be the capsule (issue #453). Both the
		// capsule and its SCB are keyed by the node secret, not the wallet
		// seed the plain SCB uses.
		const capsule = decodeRecoveryCapsuleBlob(blob, this.nodeSecret());
		if (capsule) {
			let embedded: IStaticChannelBackup;
			try {
				embedded = decodeScb(capsule.encryptedScb, this.nodeSecret());
			} catch {
				this.log(
					'debug',
					'Ignoring capsule whose embedded SCB does not decode',
					{
						fromPeer: peerPubkey
					}
				);
				return;
			}
			// Testnet, regtest and signet share a coin type, so a capsule from
			// this seed's node on another of those networks authenticates
			// here. It is not a candidate: left in, its head could win the
			// selection and fail the whole restore on the network check.
			if (
				!this.retrievedBackupMatchesNetwork(embedded, peerPubkey, 'capsule')
			) {
				return;
			}
			const held = this._peerRetrievedCapsules.get(peerPubkey);
			const inline = capsule.inlineRecoveryState !== undefined;
			// A capsule from a HIGHER generation means another device holding
			// this seed rotated the namespace away from this one (wire 5.9):
			// this device is the stale writer and freezes, the same hard
			// freeze a proven newer epoch causes.
			if (
				(this.recoveryMode === 'async-remote' ||
					this.recoveryMode === 'quorum') &&
				this.node &&
				!this._restorePending &&
				capsule.generation > this.node.getRecoveryGeneration()
			) {
				this.log(
					'error',
					'A storage peer returned a capsule from a later guardian-set generation; this device was rotated away from',
					{
						fromPeer: peerPubkey,
						capsuleGeneration: capsule.generation.toString(),
						ownGeneration: this.node.getRecoveryGeneration().toString()
					}
				);
				this.node.fenceForRotation(
					`peer ${peerPubkey} returned a capsule at generation ${
						capsule.generation
					}, above this device's ${this.node.getRecoveryGeneration()}`
				);
			}
			// Higher head wins. At an equal head a replica carrying the inline
			// Tier 2 journal is never displaced by an SCB-only twin (the same
			// node composes both shapes of one head when a re-base fails).
			if (
				!held ||
				capsule.generation > held.generation ||
				(capsule.generation === held.generation &&
					capsule.writerEpoch > held.writerEpoch) ||
				(capsule.generation === held.generation &&
					capsule.writerEpoch === held.writerEpoch &&
					capsule.latestSequence > held.latestSequence) ||
				(capsule.generation === held.generation &&
					capsule.writerEpoch === held.writerEpoch &&
					capsule.latestSequence === held.latestSequence &&
					(inline || !held.inline))
			) {
				this._peerRetrievedCapsules.set(peerPubkey, {
					blob: Buffer.from(blob),
					generation: capsule.generation,
					writerEpoch: capsule.writerEpoch,
					latestSequence: capsule.latestSequence,
					inline,
					channelCount: embedded.channels.length,
					guardians: capsule.guardians,
					receivedAt: Date.now()
				});
				this.log('info', 'Recovered capsule from peer storage', {
					fromPeer: peerPubkey,
					writerEpoch: capsule.writerEpoch.toString(),
					latestSequence: capsule.latestSequence.toString(),
					inline,
					channelCount: embedded.channels.length,
					guardians: capsule.guardians.length
				});
				// The arrival signal (issue #690): a dashboard following a
				// restore no longer has to poll the status route for it, and the
				// automatic path settles on it.
				this.emit('recovery:capsule-retrieved', {
					fromPeer: peerPubkey,
					writerEpoch: capsule.writerEpoch.toString(),
					latestSequence: capsule.latestSequence.toString(),
					inline,
					channelCount: embedded.channels.length,
					candidates: this._peerRetrievedCapsules.size
				});
				this.noteCapsuleForAutoApply();
				// The capsule's locators are reported, never adopted: a set
				// that disagrees with the configured one is a stale
				// pre-enablement capsule or an operator error (set replacement
				// does not exist in v1, wire 5.9), and either way the operator
				// decides. Warn once per change of set from this peer, not on
				// every equal-head re-send after a reconnect.
				if (
					this.recoveryGuardianSet.length > 0 &&
					!sameGuardianIds(
						capsule.guardians.map((g) => g.guardianId),
						this.recoveryGuardianSet.map((g) => g.guardianId.toString('hex'))
					) &&
					(!held ||
						!sameGuardianIds(
							capsule.guardians.map((g) => g.guardianId),
							held.guardians.map((g) => g.guardianId)
						))
				) {
					this.log(
						'warn',
						'Retrieved capsule names a guardian set that differs from ' +
							'the configured one; the configured set stays in force',
						{
							fromPeer: peerPubkey,
							capsule: redactGuardians(capsule.guardians),
							configured: this.recoveryGuardianSet.map((g) => ({
								guardianId: g.guardianId.toString('hex'),
								url: g.url
							}))
						}
					);
				}
			}
			// Surface the Tier 1 material under the wallet seed, the key
			// restoreFromScb (POST /restore/scb) decodes with.
			const seed = this.walletSeed();
			this.offerRetrievedScb(
				encodeScb(embedded, seed),
				embedded,
				peerPubkey,
				'capsule'
			);
			return;
		}
		let backup: IStaticChannelBackup;
		const encoded = blob.toString('utf8');
		try {
			const seed = this.walletSeed();
			backup = decodeScb(encoded, seed);
		} catch {
			this.log('debug', 'Ignoring peer storage blob that is not our SCB', {
				fromPeer: peerPubkey
			});
			return;
		}
		if (!this.retrievedBackupMatchesNetwork(backup, peerPubkey, 'scb')) return;
		this.offerRetrievedScb(encoded, backup, peerPubkey, 'scb');
	}

	/** A retrieved backup from another network is ignored, not kept. */
	private retrievedBackupMatchesNetwork(
		backup: IStaticChannelBackup,
		fromPeer: string,
		source: 'scb' | 'capsule'
	): boolean {
		const expected = this.toLnNetwork(this.networkName);
		if (backup.network === expected) return true;
		this.log('debug', 'Ignoring peer storage backup from another network', {
			fromPeer,
			source,
			network: backup.network,
			expected
		});
		return false;
	}

	/**
	 * Keep the most useful retrieved SCB: newest by createdAt, except that an
	 * empty backup never displaces one with channels. A seed-restored node
	 * pushes nothing while empty (refreshStaticChannelBackup), but a peer
	 * may still hold an empty blob from a session that closed its last
	 * channel, and for a restore the copy that names channels is the one
	 * worth keeping (recovering an already-closed channel is harmless).
	 */
	private offerRetrievedScb(
		encoded: string,
		backup: IStaticChannelBackup,
		fromPeer: string,
		source: 'scb' | 'capsule'
	): void {
		const held = this._peerRetrievedScb;
		if (held) {
			if (backup.channels.length === 0 && held.channelCount > 0) return;
			if (
				held.createdAt >= backup.createdAt &&
				!(held.channelCount === 0 && backup.channels.length > 0)
			) {
				return;
			}
		}
		this._peerRetrievedScb = {
			encoded,
			createdAt: backup.createdAt,
			fromPeer,
			channelCount: backup.channels.length,
			source
		};
		this.log('info', 'Recovered SCB from peer storage', {
			fromPeer,
			source,
			createdAt: backup.createdAt,
			channelCount: backup.channels.length
		});
	}

	/**
	 * Newest valid SCB a peer has returned via BOLT 1 peer storage this
	 * session (directly, or embedded in a Recovery Capsule), or null.
	 * Recovery stays explicit: feed `encoded` to restoreFromScb (daemon:
	 * POST /restore/scb) when recovering.
	 */
	getPeerRetrievedBackup(): {
		encoded: string;
		createdAt: number;
		fromPeer: string;
		channelCount: number;
		source: 'scb' | 'capsule';
	} | null {
		return this._peerRetrievedScb;
	}

	// ─────────────── Porch ───────────────

	/**
	 * The node's Porch settings, or undefined when no relay is configured.
	 * It opens the link store on the database in use, so a node rebuilt in
	 * process serves the links of the database it was rebuilt on.
	 */
	private porchNodeConfig(
		opts: BeignetNodeOptions,
		proxy: { host: string; port: number } | undefined,
		scope: Socks5ProxyScope,
		announced: INodeAddress[] | undefined
	): Omit<IPorchConfig, 'hostSecret'> | undefined {
		this._porchLinks = undefined;
		this._porchProxied = undefined;
		this._porchLogged = undefined;
		let relays: IPorchRelayConfig[];
		let own: { host: string; port: number } | undefined;
		const proxied = new Map<string, boolean>();
		try {
			relays = porchRelayEntries(opts);
			if (opts.porchProxy !== undefined) own = parsePorchProxy(opts.porchProxy);
			for (const entry of relays) {
				const relay = parsePorchRelayUrl(entry.url);
				proxied.set(
					relay.origin,
					selectPorchProxy(relay.host, opts.porchVia, proxy, scope, own) !==
						undefined
				);
			}
		} catch (err) {
			throw new BeignetError('INVALID_PARAMS', (err as Error).message);
		}
		if (relays.length === 0) return undefined;
		const links = new PorchLinkStore(derivePorchDefaultTag(this.walletSeed()), {
			load: (): string | null =>
				this.storage.loadWalletData(PORCH_LINKS_STORAGE_KEY),
			save: (value): void =>
				this.storage.saveWalletData(PORCH_LINKS_STORAGE_KEY, value)
		});
		if (links.unreadable) {
			this.log('warn', PORCH_LINKS_UNREADABLE);
		}
		// Not refused: the address may be a tunnel or a server in front of
		// the node. One that is the node's own undoes what Porch is for.
		const clearnet = (announced ?? []).filter(
			(address) => !address.host.toLowerCase().endsWith('.onion')
		).length;
		if (clearnet > 0) {
			this.log(
				'warn',
				`Porch links do not say where this node runs, and announceAddresses ` +
					`publishes ${clearnet} clearnet address(es) to the whole network; ` +
					'make sure none of them is where this node runs'
			);
		}
		this._porchLinks = links;
		this._porchProxied = proxied;
		return {
			relays,
			tags: links.tags(),
			...(opts.porchVia !== undefined ? { via: opts.porchVia } : {}),
			...(own ? { proxy: own } : {}),
			...(opts.porchStandbys !== undefined
				? { standbys: opts.porchStandbys }
				: {})
		};
	}

	/**
	 * Log a relay's state when it changes. A relay that is away is status
	 * (GET /info, GET /porch/links), and the node keeps dialing it.
	 */
	private wirePorchStatusLog(): void {
		this.node.on('porch:status', (status: IPorchHostStatus) => {
			const logged = (this._porchLogged ??= new Map());
			if (logged.get(status.relay) === status.state) return;
			logged.set(status.relay, status.state);
			const failing =
				status.state === 'refused' || status.state === 'unreachable';
			this.log(
				failing ? 'warn' : 'info',
				`Porch relay ${status.relay}: ${status.state}`,
				status.lastError !== undefined ? { error: status.lastError } : undefined
			);
		});
	}

	private porchRelayInfos(): PorchRelayInfo[] {
		return this.node.getPorchStatus().map((status) => ({
			...status,
			proxied: this._porchProxied?.get(status.relay) === true
		}));
	}

	/** Every link served, each with its URIs in the relays' configured order. */
	private porchLinkInfos(): PorchLinkInfo[] {
		const store = this._porchLinks;
		if (!store) return [];
		const uris = new Map<string, string[]>();
		for (const link of this.node.getPorchLinks()) {
			const list = uris.get(link.tag) ?? [];
			list.push(link.uri);
			uris.set(link.tag, list);
		}
		return store
			.list()
			.map((link) => ({ ...link, uris: uris.get(link.id) ?? [] }));
	}

	private porchInfo(): PorchInfo | undefined {
		if (!this._porchLinks) return undefined;
		const links = this.porchLinkInfos();
		return {
			// No URI is handed out while the node is not waiting at a relay.
			uris: this._porchBound
				? links.find((link) => link.default)?.uris ?? []
				: [],
			links: links.length,
			relays: this.porchRelayInfos()
		};
	}

	private requirePorchLinks(): PorchLinkStore {
		if (!this._porchLinks) {
			throw new BeignetError(
				'INVALID_PARAMS',
				'Porch is not enabled: configure porchRelays (BEIGNET_PORCH_RELAYS)'
			);
		}
		return this._porchLinks;
	}

	/**
	 * The links this node can be reached by through its Porch relays, and
	 * how it stands with each relay.
	 */
	getPorchLinks(): PorchLinksInfo {
		const store = this._porchLinks;
		if (!store) {
			return { enabled: false, listening: false, links: [], relays: [] };
		}
		return {
			enabled: true,
			listening: this._porchBound === true,
			links: this.porchLinkInfos(),
			relays: this.porchRelayInfos(),
			...(store.unreadable ? { problem: PORCH_LINKS_UNREADABLE } : {})
		};
	}

	/**
	 * Make a link of its own to hand to one person or device, so it can be
	 * revoked later without touching the others. It works as soon as the
	 * relays have the node's next registration, which is sent at once.
	 */
	createPorchLink(label?: string): PorchLinkInfo {
		const store = this.requirePorchLinks();
		let clean: string | undefined;
		try {
			clean = porchLinkLabel(label);
		} catch (err) {
			throw new BeignetError('INVALID_PARAMS', (err as Error).message);
		}
		if (store.list().length >= PORCH_MAX_TAGS) {
			throw new BeignetError(
				'INVALID_PARAMS',
				`A node serves at most ${PORCH_MAX_TAGS} Porch links; revoke one first`
			);
		}
		const created = store.create(clean);
		this.node.setPorchTags(store.tags());
		const link = this.porchLinkInfos().find((info) => info.id === created.id);
		return link ?? { ...created, uris: [] };
	}

	/**
	 * Stop serving a link, for good. It stops resolving at the relays and
	 * every peer that came in through it is disconnected, channel peers
	 * included. The seed's link can be revoked too, and stays revoked on
	 * this database.
	 */
	revokePorchLink(id: string): { revoked: true; id: string } {
		const store = this.requirePorchLinks();
		const wanted = typeof id === 'string' ? id.toLowerCase() : '';
		if (!/^[0-9a-f]{32}$/.test(wanted)) {
			throw new BeignetError(
				'INVALID_PARAMS',
				'id must be a link id: 32 hex characters, as GET /porch/links lists it'
			);
		}
		// Written before it is applied: a revocation that did not reach the
		// database would be undone by the next restart.
		if (!store.revoke(wanted)) {
			throw new BeignetError('NOT_FOUND', 'No such Porch link');
		}
		this.node.setPorchTags(store.tags());
		return { revoked: true, id: wanted };
	}

	// ─────────────── Inbound listeners ───────────────

	/**
	 * Forget every listener fact about the previous node: an in-process
	 * rebuild (capsule restore resume, guardian restore) runs step 10 again
	 * on a fresh node, and a stale `_listenPort` would still hand out a URI
	 * nobody answers.
	 */
	private resetListenerState(): void {
		this._listenEpoch++;
		this._listenPort = undefined;
		this._websocketPort = undefined;
		this._irohBound = false;
		this._irohListenError = undefined;
		this._porchBound = false;
		this._porchListenError = undefined;
		this._requestedListenPort = undefined;
		this._listenError = undefined;
		this._websocketListenError = undefined;
		this._listenBinds = {};
	}

	/**
	 * Bind one configured listener, recording why when it does not bind.
	 * Concurrent callers share the attempt in flight: a second bind of the
	 * same port would fail on this node's own socket.
	 */
	private bindListener(kind: ListenerKind, port: number): Promise<void> {
		const inFlight = this._listenBinds[kind];
		if (inFlight) return inFlight;
		const attempt: Promise<void> = this.attemptListen(kind, port).finally(
			() => {
				if (this._listenBinds[kind] === attempt) {
					delete this._listenBinds[kind];
				}
			}
		);
		this._listenBinds[kind] = attempt;
		return attempt;
	}

	private async attemptListen(kind: ListenerKind, port: number): Promise<void> {
		const node = this.node;
		const epoch = this._listenEpoch;
		// The node can be torn down or replaced while the bind is in flight;
		// the outcome then belongs to nobody.
		const stale = (): boolean =>
			this.destroyed || this.node !== node || this._listenEpoch !== epoch;
		try {
			if (kind === 'tcp') await node.listen(port);
			else if (kind === 'iroh') await node.listenIroh();
			else if (kind === 'porch') node.listenPorch();
			else await node.listenWebSocket(port);
		} catch (err) {
			if (stale()) return;
			const problem = this.classifyListenFailure(node, port, err);
			const held = this.listenerProblem(kind)?.state === 'held';
			this.setListenerProblem(kind, problem);
			if (problem.state === 'failed') {
				this.reportListenFailed(node, kind, problem);
			} else if (problem.state === 'held' && !held) {
				this.log(
					'info',
					`${listenerLabel(kind)} on port ${port} is held until ` +
						'writer ownership is confirmed'
				);
			}
			return;
		}
		if (stale()) return;
		if (this.nodeFenced(node)) {
			// A fence that landed as the bind resolved has closed it again.
			this.setListenerProblem(kind, {
				port,
				state: 'fenced',
				message: LISTENER_FENCED_MESSAGE
			});
			return;
		}
		const wasHeld = this.listenerProblem(kind)?.state === 'held';
		if (kind === 'tcp') this._listenPort = port;
		else if (kind === 'iroh') this._irohBound = true;
		else if (kind === 'porch') this._porchBound = true;
		else this._websocketPort = port;
		this.setListenerProblem(kind, undefined);
		if (wasHeld) {
			this.log(
				'info',
				kind === 'porch'
					? 'Porch listener started: the node is dialing its relays'
					: `${listenerLabel(kind)} bound on port ${port}`
			);
		}
	}

	/**
	 * An OS error code is a failed bind. The startup quarantine's refusal
	 * (code STARTUP_QUARANTINE) is a hold that lifts once writer ownership
	 * is confirmed, unless the node is fenced, when it never lifts.
	 */
	private classifyListenFailure(
		node: LightningNode,
		port: number,
		err: unknown
	): ListenerProblem {
		const message = err instanceof Error ? err.message : String(err);
		const rawCode =
			err !== null && typeof err === 'object' && 'code' in err
				? (err as { code: unknown }).code
				: undefined;
		const code = typeof rawCode === 'string' ? rawCode : undefined;
		const errno = code !== 'STARTUP_QUARANTINE' ? code : undefined;
		if (errno === undefined && this.nodeFenced(node)) {
			return { port, state: 'fenced', message: LISTENER_FENCED_MESSAGE };
		}
		if (code === 'STARTUP_QUARANTINE') {
			return { port, state: 'held', message: LISTENER_HELD_MESSAGE };
		}
		return { port, state: 'failed', message, ...(errno ? { errno } : {}) };
	}

	/**
	 * Raise a failed bind as node:error LISTEN_FAILED through the node's own
	 * funnel, which logs it and keeps it in the action log (GET
	 * /logs?category=error) before onError and the relay see it. A throwing
	 * observer must not turn a non-fatal bind into a boot failure: the state
	 * is recorded either way.
	 */
	private reportListenFailed(
		node: LightningNode,
		kind: ListenerKind,
		problem: ListenerProblem
	): void {
		try {
			const hosting =
				kind === 'tcp' && node.getGuardianHostStatus() !== null
					? ' and the guardian this node hosts is unreachable'
					: '';
			node.emit('node:error', {
				code: 'LISTEN_FAILED',
				message:
					`${listenerLabel(kind)} could not bind port ${problem.port}: ` +
					`${problem.message}; inbound peers cannot connect${hosting}`,
				timestamp: Date.now()
			});
		} catch {
			// An observer threw; the failure is recorded on /info.
		}
	}

	private nodeFenced(node: LightningNode): boolean {
		try {
			return (
				node.getRecoveryGateState() === 'fenced' ||
				node.getRecoveryStatus().fenced
			);
		} catch {
			// A status read that throws must not turn a bind outcome into a
			// boot failure; the fence relay still records it.
			return false;
		}
	}

	private listenerProblem(kind: ListenerKind): ListenerProblem | undefined {
		return kind === 'tcp'
			? this._listenError
			: kind === 'iroh'
			? this._irohListenError
			: kind === 'porch'
			? this._porchListenError
			: this._websocketListenError;
	}

	private setListenerProblem(
		kind: ListenerKind,
		problem: ListenerProblem | undefined
	): void {
		if (kind === 'tcp') this._listenError = problem;
		else if (kind === 'iroh') this._irohListenError = problem;
		else if (kind === 'porch') this._porchListenError = problem;
		else this._websocketListenError = problem;
	}

	/**
	 * Retry every listener the startup quarantine held. Runs when the gate
	 * confirms and on node:ready (which waits for a startup repair's
	 * receipt); an attempt made while the quarantine still holds records
	 * the hold again, and a fenced node never binds. Never throws: it runs
	 * inside event relays.
	 */
	private bindHeldListeners(): void {
		if (this.destroyed || !this.node) return;
		const held: Array<[ListenerKind, number]> = [];
		for (const kind of LISTENER_KINDS) {
			const problem = this.listenerProblem(kind);
			if (problem?.state === 'held') held.push([kind, problem.port]);
		}
		if (held.length === 0) return;
		if (this.nodeFenced(this.node)) {
			this.fenceListeners();
			return;
		}
		for (const [kind, port] of held) {
			void this.bindListener(kind, port).catch(() => undefined);
		}
	}

	/**
	 * A fenced node's listeners stay down: the hard freeze closed any bound
	 * one before the fence was relayed, and a held one never binds. Record
	 * both as fenced, and forget the bound port so no URI is handed out for
	 * a socket nobody answers. A failed bind keeps its OS error.
	 */
	private fenceListeners(): void {
		for (const kind of LISTENER_KINDS) {
			const problem = this.listenerProblem(kind);
			const bound =
				kind === 'tcp'
					? this._listenPort
					: kind === 'iroh'
					? this._irohBound
						? 0
						: undefined
					: kind === 'porch'
					? this._porchBound
						? 0
						: undefined
					: this._websocketPort;
			const port =
				bound ?? (problem?.state === 'held' ? problem.port : undefined);
			if (port === undefined) continue;
			if (kind === 'tcp') this._listenPort = undefined;
			else if (kind === 'iroh') this._irohBound = false;
			else if (kind === 'porch') this._porchBound = false;
			else this._websocketPort = undefined;
			this.setListenerProblem(kind, {
				port,
				state: 'fenced',
				message: LISTENER_FENCED_MESSAGE
			});
		}
	}

	// ─────────────── Node URI ───────────────

	getNodeUri(externalHost?: string): string | null {
		if (!this._listenPort) return null;
		const info = this.node.getNodeInfo();
		const host = externalHost || '127.0.0.1';
		return `${info.nodeId}@${host}:${this._listenPort}`;
	}

	// ─────────────── Node Access ───────────────

	getNode(): LightningNode {
		return this.node;
	}

	/** The host of options.extensions, for the daemon; absent without any. */
	get extensionHost(): ExtensionHost | undefined {
		return this._extensionHost;
	}

	/** One entry per extension with its state, as GET /extensions answers. */
	describeExtensions(): IExtensionInfo[] {
		return this._extensionHost?.describe() ?? [];
	}

	/**
	 * The node's current SqliteStorage. An in-process capsule resume closes
	 * it and installs a new one, so anything that persists through it reads
	 * this on every call instead of keeping the handle (issue #978). Throws
	 * for a node created with options.storage; getStorageBackend() returns
	 * either.
	 */
	getStorage(): SqliteStorage {
		const sqlite = this.sqlite();
		if (!sqlite) {
			throw new BeignetError(
				'INVALID_PARAMS',
				'This node runs on the storage passed to create(), not SQLite; use getStorageBackend()'
			);
		}
		return sqlite;
	}

	/**
	 * The storage the node runs on: the backend passed as options.storage,
	 * or its SqliteStorage. Read it on every call, as getStorage() says.
	 */
	getStorageBackend(): IStorageBackend & IWalletDataStorage {
		return this.storage;
	}

	/** The storage as the SqliteStorage it is unless create() was given one. */
	private sqlite(): SqliteStorage | undefined {
		return this.storageInjected ? undefined : (this.storage as SqliteStorage);
	}

	/**
	 * The data directory, on paths only a node with one reaches: every
	 * SQLite node has one, and create() refuses the options that need one
	 * on injected storage without it.
	 */
	private requireDataDir(): string {
		if (this.dataDir === undefined) {
			throw new BeignetError('INVALID_PARAMS', 'This node has no dataDir');
		}
		return this.dataDir;
	}

	// ─────────────── Lifecycle ───────────────

	async gracefulShutdown(timeoutMs = 30_000): Promise<void> {
		this.stopOfflineReceive();
		this.fforReceiveService?.stop();
		if (this.destroyed) return;
		this.destroyed = true;
		if (this.backupTimer) {
			clearInterval(this.backupTimer);
			this.backupTimer = undefined;
		}
		if (this._sweepRefreshTimer) {
			clearInterval(this._sweepRefreshTimer);
			this._sweepRefreshTimer = undefined;
		}
		if (this._fallbackRecoveryTimer) {
			clearInterval(this._fallbackRecoveryTimer);
			this._fallbackRecoveryTimer = undefined;
		}
		if (this._autoRebalanceTimer) {
			clearInterval(this._autoRebalanceTimer);
			this._autoRebalanceTimer = undefined;
		}
		this.paymentQueue?.stop();
		this.paymentQueue?.removeAllListeners();
		this.directFundingSender?.stop();
		if (this._confirmTimer) {
			clearTimeout(this._confirmTimer);
			this._confirmTimer = undefined;
		}
		this.stopRecoveryLeaseCheck();
		this.clearAutoApplyTimers();
		// Await any in-flight backup before closing storage
		if (this._backupPromise) {
			await this._backupPromise.catch(() => {
				/* best-effort: backup errors already surface via backup:failed */
			});
		}
		// Extensions stop while the wallet and the database still work. Their
		// wait comes out of timeoutMs, and is at most half of it, so the bound
		// the caller gave holds for the two waits together: the CLI exits by
		// force a few seconds after it, and a stop hook that hangs must not
		// push the wallet's stop and the database's close past that exit
		// (issue #958). No await without an extension, so the shutdown keeps
		// its timing.
		//
		// The extension that supplies the node's asset channels is the
		// exception: the node calls its provider for every commitment while
		// it drains its in-flight HTLCs, so that extension is left running,
		// with its storage open, and is stopped and fenced after the drain.
		// The drain then gets three quarters of what is left, and the
		// extension's stop the rest.
		let drainMs = timeoutMs;
		const began = Date.now();
		const provider = this._assetProviderId;
		if (this._extensionHost) {
			await this._extensionHost.shutdown(timeoutMs / 2);
			drainMs = Math.max(0, timeoutMs - (Date.now() - began));
			if (provider !== undefined) drainMs = Math.floor((drainMs * 3) / 4);
		}
		// A restore-pending daemon never built the node or the wallet. The
		// node closes only its view of the database: the wallet writes
		// through the database too, and its stop() waits for a refresh in
		// flight and its queued writes. The node stops first, since its chain
		// backend and funding provider use the wallet (issue #958).
		try {
			await (this.node as LightningNode | undefined)?.gracefulShutdown(drainMs);
		} finally {
			try {
				// No await without a provider's extension to stop.
				if (provider !== undefined) {
					await this._extensionHost?.finishShutdown(
						Math.max(0, timeoutMs - (Date.now() - began))
					);
				}
			} finally {
				await this.stopWalletAndCloseStorage();
			}
		}
	}

	async destroy(): Promise<void> {
		this.stopOfflineReceive();
		this.fforReceiveService?.stop();
		this._bolt8Transport?.close();
		this._bolt8Transport = null;
		if (this._retireTimer) {
			clearInterval(this._retireTimer);
			this._retireTimer = undefined;
		}
		if (this.destroyed) return;
		this.destroyed = true;
		if (this.backupTimer) {
			clearInterval(this.backupTimer);
			this.backupTimer = undefined;
		}
		if (this._sweepRefreshTimer) {
			clearInterval(this._sweepRefreshTimer);
			this._sweepRefreshTimer = undefined;
		}
		if (this._fallbackRecoveryTimer) {
			clearInterval(this._fallbackRecoveryTimer);
			this._fallbackRecoveryTimer = undefined;
		}
		if (this._autoRebalanceTimer) {
			clearInterval(this._autoRebalanceTimer);
			this._autoRebalanceTimer = undefined;
		}
		if (this._confirmTimer) {
			clearTimeout(this._confirmTimer);
			this._confirmTimer = undefined;
		}
		this.stopRecoveryLeaseCheck();
		this.clearAutoApplyTimers();
		this.paymentQueue?.stop();
		this.paymentQueue?.removeAllListeners();
		this.directFundingSender?.stop();
		// A restore-pending daemon never built the node or the wallet; the
		// definite-assignment assertions on the fields do not change that.
		// The node closes only its view of the database, as in
		// gracefulShutdown (issue #958). Extensions are fenced without a wait:
		// destroy() reaches wallet.stop() before its first await.
		this._extensionHost?.abort();
		try {
			(this.node as LightningNode | undefined)?.destroy();
		} finally {
			await this.stopWalletAndCloseStorage();
		}
	}

	/**
	 * The shared tail of gracefulShutdown and destroy, run after the node
	 * has stopped and fenced its view of the database: the wallet, then the
	 * database, then the lock. The wallet stops before the close so the
	 * writes its stop() waits for land (issue #958). Listeners go first, so
	 * nothing the wallet reports while it stops reaches the daemon's SSE or
	 * webhook subscribers.
	 */
	private async stopWalletAndCloseStorage(): Promise<void> {
		// The node's destroy() fences its view in its own close. A teardown
		// step that throws before that close would leave every reference the
		// node's subsystems hold writable while the wallet stops, so fence it
		// here too. The close is idempotent (issue #958).
		this._nodeStorageView?.close();
		this.removeAllListeners();
		try {
			const stopped = await (this.wallet as Wallet | undefined)?.stop();
			// A wallet whose Electrum client did not stop may still hold the
			// shared connection, so its claim on the TLS setting stays.
			if (!stopped?.isErr()) releaseElectrumTls(this);
		} catch {
			// Ignore shutdown errors
		}
		try {
			this.storage.close();
		} catch {
			// best-effort: the lock must still be released
		}
		this.releaseLock();
	}

	/** Release the single-instance lock and detach its exit handler. */
	private releaseLock(): void {
		if (this._lockExitHandler) {
			process.removeListener('exit', this._lockExitHandler);
			this._lockExitHandler = null;
		}
		if (this._lockPath) {
			releaseInstanceLock(this._lockPath);
			this._lockPath = null;
		}
	}

	// ─────────────── Internal Helpers ───────────────

	private toBeignetNetwork(network: NetworkName): Network {
		switch (network) {
			case 'mainnet':
				return Network.bitcoin;
			case 'testnet':
				return Network.testnet;
			case 'regtest':
				return Network.regtest;
			case 'signet':
				return Network.signet;
			default:
				return unknownNetwork(network);
		}
	}

	private toLnNetwork(network: NetworkName): LnNetwork {
		switch (network) {
			case 'mainnet':
				return LnNetwork.MAINNET;
			case 'testnet':
				return LnNetwork.TESTNET;
			case 'regtest':
				return LnNetwork.REGTEST;
			case 'signet':
				return LnNetwork.SIGNET;
			default:
				return unknownNetwork(network);
		}
	}

	private toCoinType(network: NetworkName): number {
		switch (network) {
			case 'mainnet':
				return LnCoinType.BITCOIN;
			case 'testnet':
				return LnCoinType.TESTNET;
			case 'regtest':
				return LnCoinType.REGTEST;
			case 'signet':
				return LnCoinType.SIGNET;
			default:
				return unknownNetwork(network);
		}
	}

	private getBitcoinNetwork(): unknown {
		// toBitcoinJsNetwork covers signet, which bitcoinjs-lib's networks
		// object lacks.
		return toBitcoinJsNetwork(this.toBeignetNetwork(this.networkName));
	}
}
