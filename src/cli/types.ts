/**
 * CLI types — JSON-serializable response types.
 * All IDs are hex strings, all amounts are numbers in satoshis.
 */

import type { IrohDaemonConfig } from './iroh-config';
import type { ElectrumTlsConfig } from './electrum-tls-config';
import type {
	IIrohDiagnostics,
	IrohRelayOnlyMode
} from '../lightning/transport/iroh';
import type { TLogLevel } from '../logger';
import type { IGuardianConfigEntry } from '../lightning/recovery/assembly';
import type { IGraphRestoreStats } from '../lightning/node/types';
import type { ChannelErrorCode } from '../lightning/channel/channel-actions';
import type { IFinalCloseOutput } from '../lightning/channel/final-closes';
import type { IConversionStatus } from '../lightning/channel/asset-opening-provider';
import type {
	CompositeSpliceStage,
	ICompositeSpliceRecord
} from '../lightning/channel/composite-splice-record';
import type {
	ChannelKind,
	HoldCancelReason,
	SpliceRefusalCode
} from '../lightning/node/types';
import type {
	ChannelIdHex,
	PaymentHashHex,
	TxidHex
} from '../utils/identifiers';
import type { PorchDaemonConfig } from './porch-config';
import type { PorchHostState } from '../lightning/transport/porch-host';

export type { ChannelIdHex, ChannelKind, PaymentHashHex, TxidHex };

export interface NodeInfo {
	/** True when this engine includes the opt-in Iroh integration. */
	irohAvailable?: boolean;
	/** Present only while accepting Iroh peers. */
	irohUri?: string;
	irohListenError?: ListenerProblem;
	/** True when Iroh is configured relay-only (irohRelayOnly). */
	irohRelayOnly?: boolean;
	/**
	 * How the bound endpoint keeps to the relay, present while one is bound:
	 * `native` has no IP transport at all, `loopback-pin` binds its sockets to
	 * loopback and shuts down if the router ever maps a port for it.
	 */
	irohRelayOnlyMode?: IrohRelayOnlyMode;
	nodeId: string;
	alias?: string;
	network: string;
	blockHeight: number;
	onchainBalanceSats: number;
	lightningBalanceSats: number;
	/**
	 * Funds from force-closed / closing channels being recovered on-chain
	 * (claimable, but not yet spendable in the wallet — some outputs are still
	 * CSV/CLTV timelocked). May briefly overlap with onchainBalanceSats while a
	 * sweep confirms. Of a final channel whose close is seen it is what the
	 * outputs of that close still have to bring (`closeStatus.outputs`), and
	 * never overlaps.
	 */
	pendingCloseBalanceSats: number;
	/**
	 * Local balance stuck in ERRORED channels (peer sent an error / channel
	 * failed without a close in progress). Not spendable over Lightning and not
	 * being recovered on-chain — typically needs a force-close to resolve.
	 */
	erroredBalanceSats: number;
	/**
	 * Splice-in-transit funds. For a channel paying through its splice
	 * (pay-during-splice, ECDSA pending-lock), the canonical lightning balance
	 * already counts it at the conservative side of its two fundings, and this
	 * bucket holds only what is still arriving (a splice-in's added sats until
	 * the lock). For a parked mid-splice channel (taproot, or before the point
	 * of no return), the whole settle-to balance sits here. Rejoins
	 * lightningBalanceSats at splice_locked.
	 */
	splicingBalanceSats: number;
	/**
	 * Every known channel row, including CLOSED/FORCE_CLOSED ones (kept for
	 * history). Use openChannelCount for the number of operating channels.
	 */
	channelCount: number;
	/** Channels not in a terminal state (CLOSED, FORCE_CLOSED, ERRORED). */
	openChannelCount: number;
	peerCount: number;
	/**
	 * True while an inbound listener is up: TCP, WebSocket or Iroh bound, or
	 * the node waiting at its Porch relays.
	 */
	listening: boolean;
	/**
	 * The TCP listen port this node was asked for, present whenever one was
	 * configured, bound or not. `listening` and `listenError` say which.
	 */
	listenPort?: number;
	/** Why the configured TCP listener is not bound; absent while it is. */
	listenError?: ListenerProblem;
	/** WebSocket listener port when accepting inbound WS peers (opt-in). */
	websocketPort?: number;
	/** Why the configured WebSocket listener is not bound; absent while it is. */
	websocketListenError?: ListenerProblem;
	/** True when this engine can wait at Porch relays (porchRelays). */
	porchAvailable?: boolean;
	/** Present when Porch relays are configured. */
	porch?: PorchInfo;
	/**
	 * Why the node is not waiting at its Porch relays; absent while it is. A
	 * relay that is away is not one of these: see `porch.relays`.
	 */
	porchListenError?: ListenerProblem;
}

/** One Porch relay, as the node stands with it. */
export interface PorchRelayInfo {
	/** `ws(s)://name`, as configured. */
	relay: string;
	/**
	 * `ready`: registered, so links through this relay work. `connecting`:
	 * on its way. `unreachable`: the last attempts failed and it is retrying.
	 * `refused`: the relay turned the node down (a wrong token, too many
	 * links). `no-links`: every link is revoked, so the node stays away.
	 * `stopped`: not waiting (held, fenced or shut down).
	 */
	state: PorchHostState;
	/** Connections waiting for a visitor. */
	idle: number;
	/** Visitors connected through this relay now. */
	circuits: number;
	/** Why the last attempt failed, while the relay is not `ready`. */
	lastError?: string;
	/**
	 * True when the node reaches this relay through the SOCKS5 proxy, so the
	 * relay does not see the node's address. False: the relay's operator does.
	 */
	proxied: boolean;
}

/** The `porch` block of GET /info. */
export interface PorchInfo {
	/**
	 * The peer URIs of the seed's link, one per relay, while the node waits
	 * at its relays. Empty once that link is revoked. GET /porch/links has
	 * every link.
	 */
	uris: string[];
	/** Links served: the seed's, unless revoked, and those made since. */
	links: number;
	relays: PorchRelayInfo[];
}

/** One link a node can be reached by through its Porch relays. */
export interface PorchLinkInfo {
	/** The link's id, to revoke it by. */
	id: string;
	/** True for the link every node has from its seed. */
	default?: true;
	label?: string;
	/** Unix ms. The seed's link has none. */
	createdAt?: number;
	/** `pubkey@wss://relay/v1/p/<route>`, one per relay. Any of them reaches the node. */
	uris: string[];
}

/** GET /porch/links. */
export interface PorchLinksInfo {
	/** False when no Porch relay is configured; the lists are then empty. */
	enabled: boolean;
	/** True while the node waits at its relays. */
	listening: boolean;
	links: PorchLinkInfo[];
	relays: PorchRelayInfo[];
	/**
	 * Present when the stored links could not be read. None is served until
	 * one is made, and the seed's link stays revoked.
	 */
	problem?: string;
}

/**
 * Why a configured inbound listener is not bound (issues #861 and #933).
 * `failed`: the OS refused the bind (the port is taken, or not permitted);
 * nothing retries it, restart once the port is free. `held`: a guardian
 * mode's startup quarantine refuses the bind until writer ownership is
 * confirmed and any startup repair is receipted, and it binds then.
 * `fenced`: another device owns this node's recovery namespace, so the
 * listener stays down (the fence also closes one that was bound).
 */
export interface ListenerProblem {
	/** The port that was asked for. */
	port: number;
	state: 'failed' | 'held' | 'fenced';
	/** The OS error, or why the bind is held. */
	message: string;
	/**
	 * The OS error code (EADDRINUSE, EACCES, ...) when the OS refused, or
	 * IROH_RELAY_ONLY_VIOLATED when a relay-only Iroh endpoint could not keep
	 * the node's address private.
	 */
	errno?: string;
}

export type PeerState = 'ready' | 'connected' | 'connecting' | 'disconnected';

export interface PeerInfo {
	transport?: 'tcp' | 'ws' | 'iroh';
	iroh?: IIrohDiagnostics;
	/** Set for a peer that came in through a Porch link: the relay's name and the link's id. */
	porch?: { relay: string; link: string };
	pubkey: string;
	host: string;
	port: number;
	state: PeerState;
}

export type ChannelStateString =
	| 'NONE'
	| 'AWAITING_FUNDING_CONFIRMED'
	| 'AWAITING_CHANNEL_READY'
	| 'CHANNEL_READY'
	| 'NORMAL'
	| 'SHUTTING_DOWN'
	| 'NEGOTIATING_CLOSING'
	| 'FORCE_CLOSED'
	| 'AWAITING_REESTABLISH'
	| 'CLOSED'
	| 'ERRORED'
	| 'ANNOUNCEMENT_READY';

/**
 * How a channel's close is progressing. Present on closing/closed channels
 * (SHUTTING_DOWN, NEGOTIATING_CLOSING, CLOSED, FORCE_CLOSED, and ERRORED
 * with an on-chain funding output).
 */
export interface CloseStatus {
	/** Who published (or is negotiating) the close. */
	closer: 'local' | 'remote' | 'cooperative' | 'unknown';
	/**
	 * Why WE closed: 'user' for an API-initiated close, otherwise the
	 * automatic close code (e.g. REESTABLISH_TIMEOUT_FORCE_CLOSED). Absent
	 * for a close the peer initiated.
	 */
	reason?: string;
	/** Txid of the commitment or mutual close transaction, when known. */
	closingTxid?: TxidHex;
	/**
	 * Whether the daemon believes the close tx reached the network: the last
	 * broadcast attempt succeeded or the spend was observed on chain.
	 */
	broadcast: boolean;
	/** Block height the close confirmed at; 0 while unconfirmed. */
	confirmationHeight: number;
	/** Sweep progress across the close's tracked outputs. */
	resolution: 'pending' | 'sweeping' | 'resolved';
	/**
	 * Height at which the to_local CSV matures and our main balance becomes
	 * spendable. Only present for our own force close once computable.
	 */
	fundsAvailableHeight?: number;
	/**
	 * Of a final channel only, as the three below: the transaction that closed it
	 * is an asset channel's. The row's own `auxiliary` is the channel's current
	 * type, and a close in the middle of a switch can be of the other one.
	 */
	auxiliary?: true;
	/**
	 * The outputs of the close that are this wallet's, or may become it, each at
	 * the place where it is now. One that the peer took in a block is not in the
	 * list any more. Absent before the close is seen, and where this wallet
	 * cannot tell what is on it.
	 */
	outputs?: IFinalCloseOutput[];
	/**
	 * How many payments were open on the close, at least, that this wallet's
	 * older data cannot tell (`localDataLoss`). Nothing looks after them. Absent
	 * where there is none.
	 */
	unknownPayments?: number;
	/**
	 * Always there on a final channel, and absent on every other: nothing more
	 * is to come of the close. True once every output is settled and 6 blocks
	 * deep, and the wallet's history has what came home. A reorganisation takes
	 * it back, and so does the preimage of a payment that this wallet did not
	 * have at its expiry.
	 */
	over?: boolean;
}

export interface ChannelInfo {
	/** Per-channel waiver directions fixed at open, false for legacy channels. */
	localReserveWaived?: boolean;
	remoteReserveWaived?: boolean;
	isOpener?: boolean;
	localReserveSats?: number;
	remoteReserveSats?: number;
	channelId: ChannelIdHex;
	/**
	 * `ordinary`: a channel for bitcoin. `final`: one of a wallet that can hold
	 * assets, with no asset in it: it waits for its asset, or has given it back.
	 * `asset`: one that carries an asset.
	 */
	kind: ChannelKind;
	/**
	 * On an asset channel that a switch made one: its assets' IDs, as hex.
	 * Absent where the switch was made with an earlier release.
	 */
	assetIds?: string[];
	peerPubkey: string;
	state: ChannelStateString;
	/**
	 * The state the channel was in when a disconnect, or a restart, put it in
	 * AWAITING_REESTABLISH; present exactly while it is there. It tells a
	 * channel still opening from one already open while the peer is away
	 * (issue #1899).
	 */
	preReestablishState?: ChannelStateString;
	localBalanceSats: number;
	/** Balance-based debit ceiling for one new outbound HTLC, floored to
	 * sats, before routing fees and route HTLC limits. Zero when unavailable.
	 * Present on channel list/query snapshots. */
	maxSendableSats?: number;
	remoteBalanceSats: number;
	capacitySats: number;
	isAnchor: boolean;
	isPrivate?: boolean;
	fundingTxid?: TxidHex;
	/** Funding output index in fundingTxid; present exactly when it is. */
	fundingOutputIndex?: number;
	shortChannelId?: string;
	feeratePerKw?: number;
	htlcCount?: number;
	/**
	 * Local balance this channel settles to when its in-flight splice locks.
	 * Present only while a splice is past its point of no return; the live
	 * localBalanceSats stays pre-splice until splice_locked.
	 */
	pendingSpliceLocalBalanceSats?: number;
	/**
	 * The in-flight splice's txid (display byte order, like fundingTxid).
	 * Present exactly when pendingSpliceLocalBalanceSats is, so a wallet can
	 * tell the transaction moving its coins is this channel's splice and not
	 * a send (issue #1060).
	 */
	pendingSpliceTxid?: TxidHex;
	/**
	 * Funding txids this channel ran on before fundingTxid, oldest first
	 * (display byte order), one per adopted splice or asset conversion.
	 * Absent on a channel that has had neither (issue #1060).
	 */
	previousFundingTxids?: TxidHex[];
	/**
	 * Funding txids this channel has locked, oldest first (display byte
	 * order): the open's funding once both channel_ready messages crossed,
	 * and the funding of each splice or asset conversion once both
	 * splice_locked messages did (issue #1899). Kept through close. Complete
	 * for the locks this version recorded; a channel written by an earlier
	 * version is seeded on load with what its stored state proves, so treat a
	 * txid that is not listed, and an absent field, as "not known", not as
	 * "never locked". On a zero-conf channel a lock comes before the funding
	 * confirms, so a listed txid is not proof of confirmation.
	 */
	lockedFundingTxids?: TxidHex[];
	/** Whether the channel will accept a NEW HTLC (0.6.0+). */
	htlcUsable?: boolean;
	ffor?: {
		state: string;
		concurrent: boolean;
		concurrentVersion?: 1 | 2;
		reservedInboundSats: number;
		unresolvedSlots: number;
	};
	/**
	 * The channel was restored from a Recovery Capsule and its state has not
	 * been proven current, so it takes no new HTLCs and is offered to no
	 * router. Existing HTLCs still settle; a cooperative close is refused in
	 * both directions without the acceptStaleStateRisk acknowledgement.
	 * On a final or an asset channel: its wallet was moved or restored from a
	 * copy. Nothing closes the channel by itself, and a force close needs
	 * acceptStaleStateRisk, until its peer has said that the state here is the
	 * newest. Then the channel goes on as before, and this is gone.
	 */
	restoreRecencyUnproven?: boolean;
	/**
	 * The peer claimed at channel_reestablish that this channel's state is
	 * behind and showed no proof, so the channel is ERRORED under the same
	 * hold: no automatic close, no new HTLCs, no router edge, and the peer is
	 * asked to close. The operator's force close needs acceptStaleStateRisk.
	 */
	reestablishRecencyUnproven?: boolean;
	/**
	 * This node could not produce the per-commitment secret its own
	 * channel_reestablish owes the peer (issue #919), so local storage is
	 * damaged or incomplete: the channel is ERRORED under the same hold, no
	 * automatic close, no new HTLCs, no router edge, and the peer is asked to
	 * close. The operator's force close needs acceptStaleStateRisk, and the
	 * hold is permanent, since the store cannot recover the secret.
	 */
	reestablishSecretMissing?: boolean;
	/**
	 * The peer has proven at channel_reestablish that it already holds the
	 * revocation for this channel's stored commitment, so no force close of
	 * it is permitted, the operator's acknowledged one included
	 * (FORCE_CLOSE_REVOKED), and neither is a cooperative close. No new
	 * HTLCs, no router edge, no routing hint. Clears when the peer's
	 * retransmission levels the channel.
	 */
	restoreRevokedRisk?: boolean;
	/**
	 * Present, and true, only on an asset channel: one whose commitments
	 * carry asset outputs for an auxiliary channel provider. Its sats are not
	 * spendable or receivable as bitcoin over Lightning, and no total counts
	 * them. Absent on every other channel.
	 */
	auxiliary?: true;
	/** A final channel's asset conversion status (#2151 E1b), absent while it has no conversion attempt. */
	conversion?: IConversionStatus;
	/**
	 * Under mainnet's rules, what the way out of a final channel waits for:
	 * from the request for this side's exit, or from the peer's commitment in
	 * the mempool, until a block has the close. `since` is in ms since the
	 * epoch, of this run. docs/CLOSING-ON-CHAIN.md says what each word means
	 * for a person. `peer`, under any rules and before anything is sent: the
	 * time limit of a payment wants the channel closed, now or within 6 blocks,
	 * which waits until the peer has spoken in this run, and happens at the
	 * block `untilHeight` without its word.
	 */
	exit?: {
		waitsFor: 'block' | 'coin' | 'package' | 'fee' | 'server' | 'peer';
		since: number;
		untilHeight?: number;
	};
	/**
	 * Since when (ms since the epoch, of this run) no read of the channel's
	 * funding has an answer: on a final channel under mainnet's rules, and on
	 * an ordinary one from the third read on. Absent while one has, and once a
	 * block has the close.
	 */
	fundingUnreadSince?: number;
	/**
	 * This node's data of a final channel is older than its peer's, as after a
	 * disk was put back to an earlier day (#2434). It signs nothing more on the
	 * channel, and only the peer can close it. The two balances are not known:
	 * they read 0. It stays after the close, whose `closeStatus.outputs` say
	 * what comes home.
	 */
	localDataLoss?: true;
	/**
	 * What a splice of a final channel waits for once a side has signed it for
	 * release or, on an asset channel, once both wallets have signed the asset's
	 * part, and since when (ms since the epoch, of this run). Until both sides
	 * have signed it for release, the channel takes no payment. The README says
	 * what each word means for a person.
	 */
	spliceWait?: {
		waitsFor: 'server' | 'wallet' | 'peer';
		since: number;
	};
	/**
	 * Neither mempool nor chain can account for the funding, so the channel is
	 * quarantined: no new HTLCs, no router edge, no routing hint. Reversible
	 * and not a close; it clears by itself when the funding is seen again.
	 */
	fundingUnaccounted?: boolean;
	/**
	 * Present exactly when mid-splice by effective state: true = paying
	 * through the splice (counted in the canonical balance), false = parked.
	 */
	payThroughSplice?: boolean;
	/**
	 * Splices this channel reverted because an input was spent elsewhere and
	 * the spend confirmed (issue #760), newest last, at most the last 8.
	 * Txids in display order; revertedAt in ms since the epoch.
	 */
	revertedSplices?: Array<{
		spliceTxid: TxidHex;
		conflictTxid: TxidHex;
		revertedAt: number;
	}>;
	/**
	 * Present while the channel is held because a zero-conf splice it adopted
	 * at zero confirmations can never confirm: a competing spend of one of
	 * its inputs is six deep (issue #2248). `htlcUsable` is then false and
	 * `maxSendableSats` 0; `state` is unchanged. Txids in display order.
	 * `closeOnSplice` names a channel already force closed by a commitment
	 * on a dead splice's output, which can never confirm. `exit` is
	 * `'earlier-funding-close'` while our commitment on the earlier funding is
	 * provably safe to publish, and every force close then publishes it
	 * there; otherwise `'none'`, with what blocks it in `exitBlockedBy`.
	 */
	fundingConflict?: {
		spliceTxid: TxidHex;
		conflictTxid: TxidHex;
		inputIndex: number;
		height: number;
		previousFundingTxid?: TxidHex;
		previousFundingOutputIndex?: number;
		closeOnSplice?: true;
		exit: 'none' | 'earlier-funding-close';
		exitBlockedBy?: string;
	};
	/**
	 * Whether the connected peer negotiated option_splice + option_quiesce.
	 * Absent when the peer is disconnected or its init has not arrived, so
	 * absence means "unknown", never "unsupported".
	 */
	peerSupportsSplicing?: boolean;
	/** Effective routing policy (per-channel override or node defaults) */
	feeBaseMsat?: number;
	feeProportionalMillionths?: number;
	cltvExpiryDelta?: number;
	/** Msat values as decimal strings (bigint in the library) */
	htlcMinimumMsat?: string;
	htlcMaximumMsat?: string;
	/** Close progress; present for closing/closed channels. */
	closeStatus?: CloseStatus;
}

export interface ChannelPolicyInfo {
	channelId: ChannelIdHex;
	feeBaseMsat: number;
	feeProportionalMillionths: number;
	cltvExpiryDelta: number;
	/** Msat values as decimal strings (bigint in the library) */
	htlcMinimumMsat: string;
	htlcMaximumMsat: string;
	/** 'override' when a per-channel override is set, 'default' otherwise */
	source: 'override' | 'default';
}

/** Routing policy fields to change; an omitted field keeps its value. */
export interface ChannelPolicyUpdateParams {
	feeBaseMsat?: number;
	feeProportionalMillionths?: number;
	cltvExpiryDelta?: number;
	/** Number or decimal string (bigint in the library) */
	htlcMinimumMsat?: number | string;
	htlcMaximumMsat?: number | string;
}

export interface PaymentRouteHop {
	pubkey: string;
	shortChannelId: string;
	/**
	 * The fee this hop kept, in msat: what it received less what it
	 * forwarded. 0 at the final hop. The hops' fees sum to totalFeeMsat.
	 */
	feeMsat: number;
}

export interface PaymentRoute {
	hops: PaymentRouteHop[];
	totalFeeMsat: number;
	hopCount: number;
}

export interface PayAllQuote {
	debitMsat: string;
	minRecipientMsat: string;
	maxFeeMsat: string;
	routeFound: boolean;
	remainderMsat: string;
	searchExhausted: boolean;
}

export interface PayAllPayment {
	debitMsat: string;
	maxFeeMsat: string;
	deliveredMsat: string;
	feeMsat: string;
	remainderMsat: string;
}

/**
 * Why a PENDING payment can no longer be followed by this wallet (issue
 * #2093): an HTLC of it was on a channel a capsule restore left out.
 */
export interface PaymentUnresolved {
	code: 'CHANNEL_OMITTED_AT_RESTORE';
	/** The channels left out that carried an HTLC of it. */
	channelIds: ChannelIdHex[];
}

export interface PaymentInfo {
	payAll?: PayAllPayment;
	paymentHash: PaymentHashHex;
	preimage?: string;
	amountSats: number;
	feeSats?: number;
	/**
	 * True on a payment that asset HTLCs carried (issue #2093), and absent
	 * on every other. On an outgoing one `amountSats` and `feeSats` are the
	 * bitcoin that carried the asset and not what was paid, which is
	 * `auxiliaryValueSats`. No bitcoin total counts a marked payment.
	 */
	auxiliary?: true;
	/** An outgoing asset payment: what it was worth to the payee, in sats. */
	auxiliaryValueSats?: number;
	/**
	 * Present on a PENDING payment whose outcome this wallet cannot learn:
	 * an HTLC of it was on an asset channel a capsule restore left out
	 * (`omitAssetChannels`), and the peer may have settled or failed it
	 * since. Such a payment stays PENDING. It is never reported as paid or
	 * as failed, cannot be cancelled and is not sent again.
	 */
	unresolved?: PaymentUnresolved;
	status: 'PENDING' | 'COMPLETED' | 'FAILED';
	/**
	 * `ITSELF`: the node paid itself, out over one channel and in over
	 * another. It is neither sent nor received, and in no total: what it cost
	 * is `feeSats`, and `amountSats` is the bitcoin that went out.
	 */
	direction: 'OUTGOING' | 'INCOMING' | 'ITSELF';
	/** Present on a payment of the node to itself, and only there. */
	itself?: PaymentItself;
	failureCode?: number;
	failureDescription?: string;
	createdAt: number;
	completedAt?: number;
	metadata?: Record<string, string>;
	route?: PaymentRoute;
}

/** One way of a payment of the node to itself: out of it, or back in. */
export interface PaymentLeg {
	channelId: ChannelIdHex;
	/** The bitcoin that its HTLC carries, in msat, as a decimal string. */
	msat: string;
	/** The units that its HTLC carries, as decimal strings. */
	units?: { assetId: string; units: string }[];
	/** The way in: the peer took it back on the chain after it was taken. */
	lost?: true;
}

/** Both ways of a payment of the node to itself. */
export interface PaymentItself {
	out: PaymentLeg;
	/** Present once it has come in. */
	in?: PaymentLeg;
	/** What the nodes between keep, as a decimal string. */
	feeMsat: string;
	/**
	 * Present on a FAILED one that nothing came in for: `out`, it never left,
	 * or the chain gave it back; `in`, it left, and the nodes between or this
	 * one did not take it further.
	 */
	failed?: 'out' | 'in';
}

export interface PaymentProof {
	payAll?: PayAllPayment;
	paymentHash: PaymentHashHex;
	preimage: string;
	amountSats: number;
	completedAt: number;
	invoice?: string;
	hopCount?: number;
	feeSats?: number;
	/**
	 * True on the proof of a payment that asset HTLCs carried (issue
	 * #2093), and absent on every other: `amountSats` and `feeSats` are then
	 * the bitcoin that carried the asset, and `auxiliaryValueSats` is what
	 * the payment was worth to the payee.
	 */
	auxiliary?: true;
	auxiliaryValueSats?: number;
}

export interface PaymentProofVerification {
	valid: boolean;
	proof?: PaymentProof;
	error?: string;
}

export interface InvoiceInfo {
	bolt11: string;
	paymentHash: PaymentHashHex;
	paymentSecret?: string;
	amountSats?: number;
	description?: string;
	expiry?: number;
	createdAt?: number;
	status?: 'PENDING' | 'PAID' | 'EXPIRED';
	/**
	 * True on an invoice that asset HTLCs paid (issue #2093), and absent on
	 * every other.
	 */
	auxiliary?: true;
	/**
	 * Present on an invoice that is not PAID and had an HTLC on an asset
	 * channel a capsule restore left out: whether that HTLC paid it is not
	 * known to this wallet. The mark of its payment record.
	 */
	unresolved?: PaymentUnresolved;
}

/**
 * The direct-funding policy as the LFBW app reads it (issue #613). The field
 * names are the app's, not the library's: the dashboard hides its whole policy
 * card when `GET /direct-funding/config` fails and requires `lspPubkey` to be
 * present in a readback after posting `{minAmountSat}` alone, so this shape is
 * a contract until that app is updated under its own tracking issue.
 */
/**
 * GET /jit/status (issue #668): the JIT receive role as it stands. `lsp` is
 * null when the role is off (BEIGNET_JIT_RECEIVE unset); the client ceilings
 * apply either way.
 */
/** GET /swaps/status: the reverse swap provider's terms and live exposure. */
export interface SwapsStatusInfo {
	enabled: boolean;
	fee?: { flatFeeSat: number; feePpm: number };
	limits?: {
		minSwapSat: number;
		maxSwapSat: number;
		maxTotalExposureSat: number;
		maxConcurrentSwaps: number;
	};
	timeouts?: {
		refundDeltaBlocks: number;
		fundingConfirmations: number;
		resolutionConfirmations: number;
	};
	counts?: Record<string, number>;
	exposedSat?: number;
	exposedCount?: number;
	/** The submarine direction (issue #743), present whenever the role is on. */
	submarine?: {
		enabled: boolean;
		fee?: { flatFeeSat: number; feePpm: number };
		limits?: {
			minSwapSat: number;
			maxSwapSat: number;
			maxTotalExposureSat: number;
			maxConcurrentSwaps: number;
		};
		timeouts?: {
			refundDeltaBlocks: number;
			fundingConfirmations: number;
			resolutionConfirmations: number;
			claimSafetyBlocks: number;
			paymentMaxFeePpm: number;
		};
		counts?: Record<string, number>;
		exposedSat?: number;
		exposedCount?: number;
	};
}

export interface JitStatusInfo {
	/** Whether this node runs the LSP role (fronts channel funding for peers). */
	enabled: boolean;
	/** The most this node accepts from an LSP's quote for its own receives. */
	client: { maxFlatFeeSat: number; maxFeePpm: number };
	lsp: {
		/** Opening fee deducted from a delivery. */
		flatFeeSat: number;
		feePpm: number;
		/** Most fronted for one client, open or splice. */
		maxClientFundingSats: number;
		/** Fundings (opens plus splices) allowed in flight at once. */
		maxConcurrentFundings: number;
		/** Lifetime budget across restarts; null means none. */
		maxTotalFundingSats: number | null;
		maxLiveIntentsPerPeer: number;
		maxLiveIntents: number;
		/** Sats a live funding has claimed against the budget right now. */
		reservedSats: number;
		/** Cumulative sats fronted, across restarts. */
		frontedSats: number;
		liveIntents: number;
		/** HTLCs held while a funding runs. */
		heldParts: number;
		fundingsInFlight: number;
	} | null;
}

/**
 * Why a steered receive passed one ranked primary over (issue #1922). `budget`
 * means it was not tried: the walk's budget ran out before it.
 */
export interface ReceiveSteerSkip {
	pubkey: string;
	/** 1-based configured rank. */
	rank: number;
	stage: 'connect' | 'attempt' | 'budget';
	code: string;
	message: string;
}

/** A JIT invoice: the invoice, the agreed opening fee, and the LSP behind it. */
export interface JitInvoiceInfo extends InvoiceInfo {
	/** The LSP the intent was registered with: the one named, or the primary that took it. */
	lspPubkey: string;
	flatFeeSat: number;
	feePpm: number;
	feeMode: 'skim' | 'hop';
	/** Steered receives only: the primaries passed over before this one. */
	skipped?: ReceiveSteerSkip[];
}

/**
 * GET /jit/quote (issue #687): what a just-in-time receive of this size
 * would cost at the named LSP and whether it would be served right now,
 * asked without registering an intent. A decline is an answer, not an
 * error: `accepted` false with `reason` in plain language.
 */
export interface JitQuoteInfo {
	/** The LSP priced: the one named, or the first primary that would serve the receive. */
	lspPubkey: string;
	/** The receive priced; null for an amount-less invoice (the cap is priced). */
	amountSats: number | null;
	/** Whether the LSP would register this receive as things stand. */
	accepted: boolean;
	/** Plain-language refusal, shown as is; null when accepted. */
	reason: string | null;
	/** Opening fee the LSP would deduct from the delivery. */
	flatFeeSat: number;
	feePpm: number;
	/** That fee on this receive (sat, rounded up). */
	feeSats: number;
	/** Most the LSP fronts for one client, open or splice. */
	maxClientFundingSats: number;
	/** What the LSP would front for this receive; 0 when refused. */
	fundingSats: number;
	/** Whether this node's own ceilings would accept the quoted fee. */
	withinCeilings: boolean;
	/** Those ceilings, so a refusal on them can be explained. */
	client: { maxFlatFeeSat: number; maxFeePpm: number };
	/** Steered quotes only: the primaries passed over before this one. */
	skipped?: ReceiveSteerSkip[];
}

/** A minted direct-funding request, and the peer it is bound to. */
export interface DirectFundingRequestInfo {
	/** The receipt hash; its preimage is revealed to the payer after broadcast. */
	paymentHash: PaymentHashHex;
	expiresAt: number;
	/** The base64url envelope a payer pays (BIP 21 parameter `bgnq`). */
	request: string;
	/**
	 * The peer the funding is negotiated with (issue #1922): the one named or
	 * steered to, else the policy's liquidity peer, else null, when no relay
	 * descriptor was emitted and no offer is served until a policy names one.
	 */
	lspPubkey: string | null;
	/** The primaries passed over on the way to `lspPubkey`, when any were. */
	skipped?: ReceiveSteerSkip[];
}

export interface DirectFundingConfigInfo {
	/**
	 * The liquidity peer a direct-funded channel is negotiated with when the
	 * request bound no peer of its own (issue #1922).
	 */
	lspPubkey: string | null;
	lspHost: string | null;
	lspPort: number | null;
	/**
	 * Inbound the operator would like bought alongside. Recorded and reported
	 * so the app can round-trip it; nothing consumes it yet, because buying a
	 * lease alongside a direct-funded open is not part of the ported protocol.
	 */
	targetInboundSat: number;
	/** Whether a direct-funded open may go zero-conf. */
	trusted: boolean;
	/**
	 * Whether an offer may be served by splicing the existing channel with the
	 * liquidity peer instead of opening a second one. On its own this covers
	 * paired (trusted) payers; `allowUnpairedSplice` extends it.
	 */
	allowSplice: boolean;
	/**
	 * Whether an unpaired (anonymous) payer's offer may be served as a splice
	 * too, when its coin is confirmed (issue #760). Such a splice locks at
	 * `unpairedSpliceDepth` confirmations rather than at broadcast; a stranger
	 * whose coin is unconfirmed still gets a new confirmed channel.
	 */
	allowUnpairedSplice: boolean;
	/**
	 * Confirmations an unpaired payer's splice waits for before it locks,
	 * 1..2016. Defaults to 3, the ordinary channel's confirmation depth.
	 */
	unpairedSpliceDepth: number;
	/** Smallest offer served, never below the 5000 sat protocol floor. */
	minAmountSat: number;
}

/** One ranked receive primary as `listPrimaries` reports it (issue #1922). */
export interface PrimaryInfo {
	pubkey: string;
	/** 1 is the highest rank. */
	rank: number;
	host: string | null;
	port: number | null;
	/** A `pubkey@address` peer URI, for ws://, wss:// and iroh: primaries. */
	uri: string | null;
	/** The fill threshold that applies to this primary; null means no cap. */
	thresholdSat: number | null;
	/** Our local balance summed over our usable channels with it. */
	balanceSat: number;
	/** How many of those channels there are; 0 means none yet. */
	channelCount: number;
	belowThreshold: boolean;
	/** Whether a receive with no peer named would pick this primary. */
	isReceiveTarget: boolean;
	/** 1-based position in the order a receive tries the primaries. */
	selectionOrder: number;
}

export interface PrimariesInfo {
	fillThresholdSat: number | null;
	/** Rank order. */
	primaries: PrimaryInfo[];
	/** The current receive target's pubkey, or null with no primaries. */
	receiveTarget: string | null;
}

export interface HoldInvoiceInfo {
	paymentHash: PaymentHashHex;
	bolt11: string;
	/** OPEN: unpaid. ACCEPTED: HTLC(s) parked. SETTLED / CANCELLED: resolved. */
	state: 'OPEN' | 'ACCEPTED' | 'SETTLED' | 'CANCELLED';
	/** Total msat currently parked (string for JSON safety). */
	heldAmountMsat: string;
	htlcCount: number;
	amountSats?: number;
	description?: string;
	expiry: number;
	createdAt: number;
	/** The final-CLTV delta the invoice advertised and the final hop enforces. */
	minFinalCltvExpiry: number;
	/**
	 * The realised expiry of the parked set (issue #770): the earliest
	 * cltv_expiry over the committed parts, the node's early-cancel margin in
	 * blocks and the first height its sweeper cancels at. Null before any part
	 * is committed. A swap provider verifies these before funding on-chain
	 * instead of trusting the delta it advertised.
	 */
	earliestExpiry: number | null;
	cancelMarginBlocks: number;
	cancelHeight: number | null;
	/**
	 * True while a parked part of the set is an asset HTLC and after such a
	 * set settled (issue #2093), and absent on every other row.
	 * `heldAmountMsat` is then what the node holds for those HTLCs: what the
	 * asset provider said they are worth, not bitcoin to be received.
	 */
	auxiliary?: true;
}

/**
 * The refusal of a capsule restore for the asset channels the capsule holds
 * (issue #2093), where nobody called to be answered: the automatic apply.
 * `code` is the code `POST /recovery/restore-capsule` answers the same
 * capsule with, and `assetChannels` is its `error.details.assetChannels`:
 * what the restore would leave out were it run with `omitAssetChannels`.
 */
export interface AssetRestoreRefusal {
	code: 'ASSET_RESTORE_REFUSED' | 'ASSET_PROVIDER_REQUIRED';
	assetChannels: Array<{
		channelId: ChannelIdHex;
		/** The peer's node id, hex. */
		peerPubkey: string;
		/** The capacity of the channel's funding output. */
		capacitySats: number;
	}>;
}

/**
 * A hold invoice's transition, relayed over SSE and webhooks (issue #746).
 * Uses the field names of a `GET /invoices/held` row. `heldAmountMsat`,
 * `htlcCount` and the expiry fields describe the parked set the transition
 * acted on, including for terminal events whose subsequent GET row has zero
 * parked parts.
 */
export interface HoldInvoiceEvent {
	paymentHash: PaymentHashHex;
	state: HoldInvoiceInfo['state'];
	heldAmountMsat: string;
	htlcCount: number;
	minFinalCltvExpiry: number;
	earliestExpiry: number | null;
	cancelMarginBlocks: number;
	cancelHeight: number | null;
	/**
	 * True when a part of the set the transition acted on is an asset HTLC
	 * (issue #2093), and absent on every other event.
	 */
	auxiliary?: true;
}

export interface DecodedInvoice {
	network: string;
	amountSats?: number;
	timestamp: number;
	paymentHash: PaymentHashHex;
	paymentSecret?: string;
	description?: string;
	payeeNodeKey?: string;
	expiry?: number;
	minFinalCltvExpiry?: number;
	routingHints?: Array<
		Array<{
			pubkey: string;
			shortChannelId: string;
			feeBaseMsat: number;
			feeProportionalMillionths: number;
			cltvExpiryDelta: number;
		}>
	>;
	warnings?: string[];
}

export interface TxInfo {
	txid: TxidHex;
	hex: string;
}

/** A send of everything. */
export interface SendMaxInfo extends TxInfo {
	/** What stayed in the wallet for claims on the chain. Absent where nothing did. */
	keptSats?: number;
}

/**
 * What an on-chain transaction costs, from the same coin selection a send runs,
 * rather than from a caller's guess at it.
 *
 * The figures are exact for the UTXO set as it stands, which is the most a quote
 * can promise: coin selection is deterministic, so nothing here drifts on its
 * own, but a confirmation, a freeze, or another spend changes which inputs are
 * available and therefore what the transaction costs. Quote close to sending,
 * and treat a quote as current rather than as a reservation. Nothing here binds
 * the inputs a later send will pick.
 */
export type TOnchainQuote = {
	/** The rate the quote was made at. */
	satsPerVbyte: number;
	/** The fee this transaction pays, at the current UTXO set. */
	feeSats: number;
	/** Its size in virtual bytes, from the selected inputs and outputs. */
	vsize: number;
	/** Set when quoting a sweep: the amount sendable once its own fee is out. */
	maxSendSats?: number;
	/** Set when quoting a sweep that leaves coins for claims on the chain: their sats. */
	keptSats?: number;
	/** The highest rate this transaction can pay without the fee taking half the balance. */
	maxSatsPerVbyte: number;
};

/**
 * A peer-aware max channel-funding quote: the daemon decides v1 vs v2 the
 * same way openChannel does, so the previewed amount is the amount the
 * channel actually commits.
 */
export type TChannelFundingQuote = {
	/** Which funding flow openChannel would use toward this peer. */
	method: 'v1' | 'v2';
	/** False when the peer sent no init (not connected): the v2 judgment
	 *  cannot be made and the quote falls back to the v1 sweep. */
	peerKnown: boolean;
	/** The rate the quote was made at. */
	satsPerVbyte: number;
	/** The exact amount a max open commits as funding_satoshis. */
	fundingSatoshis: number;
	/** The funding fee at this rate. */
	feeSats: number;
	/** v2 only: the pinned interactive-tx rate in sat/kw. */
	feeratePerKw?: number;
	/** v2 only: the wallet balance the quote drew on. */
	spendableSats?: number;
	/** Inputs the funding would spend. */
	inputCount?: number;
	/** v1 only: sweep tx virtual size. */
	vsize?: number;
	/** v1 only: the highest rate the sweep could pay. */
	maxSatsPerVbyte?: number;
};

export interface OnchainTxInfo {
	/** External cooperative payouts are retained with their channel record. */
	source?: 'cooperative-close' | 'onchain-sweep';
	channelId?: ChannelIdHex;
	txid: TxidHex;
	type: 'sent' | 'received';
	valueSats: number;
	feeSats: number;
	satsPerVbyte: number;
	address: string;
	height?: number;
	confirmed: boolean;
	timestamp: number;
	confirmTimestamp?: number;
	/**
	 * Set on an unconfirmed transaction the wallet's server no longer has,
	 * in the mempool or in a block. It was replaced, a conflicting spend of
	 * its inputs confirmed, or the mempool evicted it, so it will not confirm
	 * and is not in the balance. Absent once the server has it again.
	 */
	dropped?: true;
}

export interface UtxoInfo {
	txid: TxidHex;
	vout: number;
	address: string;
	valueSats: number;
	height: number;
	/** Frozen UTXOs are excluded from coin selection until unfrozen. */
	frozen: boolean;
	/**
	 * Set on a coin that the engine froze for the claims on the chain of payments
	 * in an asset. It is free again by itself once its asset host needs it no
	 * more, and nobody unfreezes it by hand before.
	 */
	keptFor?: 'claims';
}

/**
 * BIP 380 output descriptors for the on-chain wallet. Public material only;
 * private keys are never exported.
 */
export interface DescriptorsInfo {
	fingerprint: string;
	network: string;
	account: number;
	birthdayHeight?: number;
	watchOnly: boolean;
	descriptors: Array<{
		addressType: string;
		external: string;
		internal: string;
	}>;
}

/** Unsigned PSBT built for an external signer (hardware wallet). */
export interface PsbtBuildInfo {
	psbtBase64: string;
	feeSats: number;
	vsizeEstimate: number;
	satsPerVbyte: number;
	inputs: Array<{
		txid: TxidHex;
		vout: number;
		address: string;
		valueSats: number;
		path: string;
	}>;
	outputs: Array<{
		address?: string;
		valueSats: number;
	}>;
}

/** Finalized transaction extracted from a signed PSBT. NOT broadcast. */
export interface PsbtImportInfo {
	txid: TxidHex;
	txHex: string;
}

/** Result of an RBF/CPFP fee bump. */
export interface BoostResult {
	/** Txid of the replacement (RBF) or child (CPFP) transaction. */
	txid: TxidHex;
	hex: string;
	boostType: 'rbf' | 'cpfp';
	/** Total fee paid by the new transaction, in sats. */
	feeSats: number;
	/** The transaction that was boosted. */
	originalTxid: TxidHex;
}

/** Unconfirmed wallet transactions eligible for fee bumping, by method. */
export interface BoostableTransactions {
	rbf: OnchainTxInfo[];
	cpfp: OnchainTxInfo[];
}

/** Result of a UTXO consolidation (send-max-to-self). */
export interface ConsolidateResult {
	txid: TxidHex;
	hex: string;
	/** Number of UTXOs spent into the single output. */
	utxosConsolidated: number;
	/** Fresh wallet address the consolidated output pays to. */
	address: string;
	feeSats: number;
}

export interface BalanceInfo {
	onchain: number;
	/**
	 * How much of `onchain` stays in the wallet for the claims on the chain of
	 * payments in an asset: no payment of the wallet takes it. Present only while
	 * there is some.
	 */
	keptForClaimsSats?: number;
	lightning: number;
	/**
	 * Currently spendable funds: onchain + lightning. Deliberately excludes
	 * splicingSats (and pending-close funds): those are accounted for but not
	 * spendable until their transitions complete.
	 */
	total: number;
	/**
	 * Sats in payments under way, also in those of a final asset channel, and
	 * in those that were open in a final channel when it closed, until they are
	 * decided.
	 */
	unsettledSats?: number;
	/**
	 * Splice-in-transit funds (see NodeInfo.splicingBalanceSats). Rejoins
	 * lightning at splice_locked.
	 */
	splicingSats?: number;
	/**
	 * The sats on this wallet's side of its asset channels that are neither
	 * closing nor over, whatever their state: still opening (from the
	 * broadcast of its funding transaction for a channel this wallet funds,
	 * from the confirmation of it for one the peer funds), open, waiting for
	 * the peer, or failed and not yet closed. An opening whose funding
	 * transaction has not been broadcast is not counted: its coins are still
	 * in `onchain`. Present only while it has one. They carry asset
	 * outputs and cannot be sent or received as bitcoin over Lightning, so
	 * they are in neither `lightning` nor `total`. Every asset channel that
	 * is not over is in this figure or in `assetChannelClosingSats`, never
	 * in both.
	 */
	assetChannelSats?: number;
	/**
	 * The sats on this wallet's side of its asset channels that are closing:
	 * shutting down, negotiating a close, or force closed with its balance
	 * output not yet spent in a block. Present only while it has one. The
	 * balance of a closing asset channel is in no other figure: not
	 * `assetChannelSats`, which counts those that are not closing, and not
	 * `pendingCloseBalanceSats`, since
	 * this bitcoin does not come back to the wallet but stays under the asset
	 * outputs the close or the sweep pays. In neither `lightning` nor
	 * `total`. A final channel whose close is seen counts here when an asset
	 * channel's transaction closed it (`closeStatus.auxiliary`), with what its
	 * outputs still have to bring.
	 */
	assetChannelClosingSats?: number;
	/**
	 * The sats on this wallet's side of channels held on an adopted
	 * zero-conf splice that can never confirm (issue #2248), present only
	 * while one is held. Each is out of `lightning` and `total`: its balance
	 * sits on a funding the chain cannot take. Counted on the funding the
	 * splice spent, the lower side for a splice-in, whose other coins come
	 * back on chain as their pledges lapse.
	 */
	conflictedSats?: number;
	/**
	 * Set when a held channel's splice was adopted before the offsets were
	 * kept: its figure is then the live balance, which still counts what the
	 * splice moved.
	 */
	conflictedIncludesSplice?: true;
	/**
	 * How many channels have a balance of this wallet that is not known, and
	 * that no figure counts: `localDataLoss`, or an asset channel whose splice a
	 * reorganisation took back, until the close is seen and its outputs are
	 * told. Present only while there is one.
	 */
	unknownBalanceChannels?: number;
}

export interface OfferInfo {
	offerId: string;
	description: string;
	encoded?: string;
	amountSats?: number;
	issuer?: string;
	issuerId?: string;
	quantityMax?: number;
	absoluteExpiry?: number;
}

export interface TrustedPeerInfo {
	pubkey: string;
	trusted: boolean;
}

/**
 * A started splice, or the refusal that stopped it. The daemon routes answer a
 * refusal as a failure envelope with the mapped error code, so over HTTP this
 * is only ever `{ ok: true }` (issue #618); an embedder calling BeignetNode
 * directly still gets the refusal in hand.
 */
export interface SpliceResult {
	ok: boolean;
	error?: string;
	code?: SpliceRefusalCode;
}

/**
 * How a channel send (issue #1922) pays an address: one channel's splice-out,
 * or one transaction that splices out of several channels at once.
 */
export type ChannelSendKind = 'single' | 'composite';

/**
 * The stage of a channel send: a single-channel splice-out is STARTED, then
 * LOCKED (with the new funding txid) or ABORTED (with the reason) as its
 * channel's splice completes or aborts; a composite reports its record's
 * stage.
 */
export type ChannelSendStage = 'STARTED' | CompositeSpliceStage;

export interface ChannelSendQuoteChannel {
	channelId: ChannelIdHex;
	/** What this channel pays into the destination. */
	debitSats: number;
	/** This channel's share of the on-chain fee. */
	feeSats: number;
	oldCapacitySats: number;
	newCapacitySats: number;
}

/** The plan a channel send would run, valid until `expiresAt`. */
export interface ChannelSendQuote {
	/** 32-byte hex; the operation id once executed. */
	quoteId: string;
	kind: ChannelSendKind;
	address: string;
	amountSats: number;
	/** The whole on-chain fee (sum of the channels' shares). */
	feeSats: number;
	/** amountSats + feeSats: what the per-payment and daily limits count. */
	totalSats: number;
	feeratePerkw: number;
	channels: ChannelSendQuoteChannel[];
	/** Channels considered for a composite and left out, with the reason. */
	skipped: Array<{ channelId: ChannelIdHex; reason: string }>;
	/** Epoch ms; executeChannelSend refuses the quote afterwards. */
	expiresAt: number;
}

/** A channel send that was executed, or a composite found without a quote after a restart. */
export interface ChannelSendStatus {
	/** The quote id the execute call returned, or the composite id for a composite restored without one. */
	id: string;
	kind: ChannelSendKind;
	stage: ChannelSendStage;
	address?: string;
	amountSats: number;
	feeSats: number;
	/** Single: the channel that spliced out. */
	channelId?: ChannelIdHex;
	/** Composite: the composite record id (hex). */
	compositeId?: string;
	/** Composite: the agreed transaction, display order, from COMMITTED on. */
	txid?: TxidHex;
	/** Why the operation ended in ABORTED or CONFLICTED. */
	reason?: string;
	startedAt: number;
	/** Composite: the full record. */
	record?: ICompositeSpliceRecord;
}

export interface BootstrapPeerInfo {
	pubkey: string;
	host: string;
	port: number;
}

export interface Bolt12InvoiceInfo {
	paymentHash: PaymentHashHex;
	amountSats: number;
	description: string;
	nodeId: string;
	createdAt: number;
	relativeExpiry?: number;
}

export interface BeignetConfig
	extends IrohDaemonConfig,
		PorchDaemonConfig,
		ElectrumTlsConfig {
	/** Primary-only switch for new private client channels. Default false. */
	waiveClientReserve?: boolean;
	mnemonic?: string;
	network?: 'mainnet' | 'testnet' | 'regtest' | 'signet';
	alias?: string;
	dataDir?: string;
	electrumHost?: string;
	electrumPort?: number;
	electrumTls?: boolean;
	electrumServers?: Array<{ host: string; port: number; tls?: boolean }>;
	/** Fee estimate source: 'electrum' | 'http' | 'auto' (default 'auto'). */
	feeEstimationSource?: 'electrum' | 'http' | 'auto';
	listenPort?: number;
	/** Accept inbound Lightning peers over WebSocket on this port (opt-in;
	 *  coexists with the TCP listener on listenPort). */
	websocketPort?: number;
	/** Inbound peer connections (default 125); once this many are up, only
	 *  peers holding a channel with this node are admitted. Env:
	 *  BEIGNET_MAX_INBOUND_PEERS. */
	maxInboundPeers?: number;
	daemonPort?: number;
	daemonHost?: string;
	preferAnchors?: boolean;
	finalTaprootWallet?: boolean;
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
	/** Node IDs of the peers a final wallet made with assetConversion opens
	 *  plain final channels with, under mainnet's rules and without an
	 *  extension for asset channels. Config file only. */
	finalChannelPeers?: string[];
	/** For tests on regtest: run the final wallet under the rules real blocks and fees need. Config file only. */
	mainnetRulesOnRegtest?: boolean;
	/** option_wumbo: advertise large_channels and lift the 2^24 sat funding cap. */
	largeChannels?: boolean;
	/** Legacy single API bearer token. Still honored with implicit admin scope. */
	apiToken?: string;
	/** Named API keys with permission scopes (readonly/invoice/admin).
	 *  expiresAt (optional, ISO 8601): key stops authenticating at that time. */
	apiKeys?: Array<{
		name: string;
		key: string;
		scopes: Array<'readonly' | 'invoice' | 'admin'>;
		expiresAt?: string;
	}>;
	autoBootstrap?: boolean;
	backupPath?: string;
	backupIntervalMs?: number;
	dailySpendLimitSats?: number;
	connectTimeoutMs?: number;
	tlsCert?: string;
	tlsKey?: string;
	/** SOCKS5 proxy as "host:port" for outbound Lightning peer connections (e.g. Tor). */
	torProxy?: string;
	/** Use torProxy for `.onion` peers only and dial public clearnet peers
	 *  directly (LND's `tor.skip-proxy-for-clearnet-targets`, "hybrid mode").
	 *  Private and loopback hosts are always dialed directly. Needs torProxy.
	 *  Env: BEIGNET_TOR_PROXY_ONION_ONLY (exactly `true`/`false`). */
	torProxyOnionOnly?: boolean;
	/** Addresses to advertise in node_announcement, as "host[:port]" strings
	 *  (IPv4, "[ipv6]:port", Tor v3 ".onion", or DNS hostname). */
	announceAddresses?: string[];
	/** Watchtowers to ship justice data to, as "pubkey@host:port" URIs. */
	watchtowers?: string[];
	/** Relay per-HTLC events (htlc:forwarded/fulfilled/failed) over SSE and
	 *  webhooks. Off by default: routing nodes generate one event per HTLC. */
	htlcEvents?: boolean;
	/** Serve GET /metrics without authentication (default false). */
	metricsPublic?: boolean;
	/** Allow non-loopback bind / wildcard CORS without auth (default false). */
	insecure?: boolean;
	/** Per-client token bucket on every HTTP request, counted before auth.
	 *  Off unless set; `{}` turns it on with the defaults (100 requests per
	 *  60000 ms). Behind a reverse proxy, list the proxy in trustedProxies or
	 *  its clients share one bucket. */
	rateLimit?: import('./http-rate-limiter').RateLimitOptions;
	/** Relay third-party HTLCs, i.e. act as a routing hop (default true). Set
	 *  false so a wallet declines all forwards. Env: BEIGNET_FORWARDING_ENABLED. */
	forwardingEnabled?: boolean;
	/** Signature-verify foreign broadcast gossip at intake (default false:
	 *  verification is deferred until a gossip query asks for the entry;
	 *  nothing unverified is ever served either way). Set true on relay-class
	 *  nodes that serve the graph. Env: BEIGNET_EAGER_GOSSIP_VERIFY, exact
	 *  'true' or 'false'; anything else is ignored. */
	eagerGossipVerify?: boolean;
	/** Dial known peers (channel partners included) on start and on disconnect
	 *  (default true). Set false and, with neither listenPort nor
	 *  websocketPort configured, the node is genuinely quiet: channels stay
	 *  watched on-chain but unreachable over the wire, which is what an
	 *  operator deliberately parking a Lightning node wants. Env:
	 *  BEIGNET_AUTO_RECONNECT, exact 'true' or 'false'; anything else is
	 *  ignored and the default (reconnect on) rules. */
	autoReconnect?: boolean;
	/** Daemon diagnostic log level ('debug' | 'info' | 'warn' | 'error' |
	 *  'silent'). When set, the daemon prints leveled diagnostics to stderr;
	 *  unset keeps the daemon silent (status quo). */
	logLevel?: TLogLevel;
	/** Log every non-gossip wire message (type and length, no payloads) at
	 *  info: true for every peer, or a list of peer pubkeys. Env
	 *  BEIGNET_WIRE_TRACE: '1'/'true', or comma-separated pubkeys. */
	wireTrace?: boolean | string[];
	/** Recovery Protocol mode (docs/RECOVERY-PROTOCOL.md section 8):
	 *  'off' | 'peer-storage' | 'async-remote' | 'quorum'. Exact values only;
	 *  anything else is ignored and the default (off) rules. Env:
	 *  BEIGNET_RECOVERY_MODE. */
	recoveryMode?: string;
	/** Guardian set for async-remote/quorum modes, as
	 *  "<64-hex-x-only-pubkey>@<http(s) url>" URIs (crash-v1: exactly three).
	 *  The config file may instead hold objects { guardianId, url, auth? },
	 *  the shape POST /recovery/capsule-guardians hands back, so a transport
	 *  credential recovered from peer storage can re-enter a guardian mode.
	 *  Malformed entries refuse daemon startup rather than silently changing
	 *  the quorum arithmetic. Env: BEIGNET_RECOVERY_GUARDIANS (comma list). */
	recoveryGuardians?: Array<string | IGuardianConfigEntry>;
	/** Recovery fault-model profile. 'crash-v1' is the only accepted value
	 *  and the default when a guardian mode is configured. Env:
	 *  BEIGNET_RECOVERY_PROFILE. */
	recoveryProfile?: string;
	/** Guardian modes: idle writer lease re-check cadence in ms (default
	 *  300000, 0 disables). Env: BEIGNET_RECOVERY_LEASE_CHECK_MS. */
	recoveryLeaseCheckIntervalMs?: number;
	/** peer-storage mode: how long a peer's channel_reestablish for a channel
	 *  this node has no record of is held before the BOLT 1 error goes out
	 *  (default 600000, 0 answers immediately). Env:
	 *  BEIGNET_RECOVERY_REESTABLISH_HOLD_MS. */
	recoveryReestablishHoldMs?: number;
	/** peer-storage mode: apply the best Recovery Capsule storage peers
	 *  return, on a boot whose database is empty, with no operator call
	 *  (issue #690). Local durability has no fencing, so this automates an
	 *  unfenced adoption: an old device still running keeps acting on the
	 *  same channels. Off by default; an embedder asks the operator once
	 *  (at seed import) and passes it at spawn. Refused outside
	 *  peer-storage mode. Env: BEIGNET_RECOVERY_AUTO_APPLY, exact 'true' or
	 *  'false'; anything else is ignored and the default (off) rules. */
	recoveryAutoApply?: boolean;
	/** Auto-apply settle floor in ms from the first capsule's arrival
	 *  (default 15000): the capsule is applied once every connected storage
	 *  peer has answered and at least this long has passed, so a stale
	 *  replica that answers a moment later still takes part. Env:
	 *  BEIGNET_RECOVERY_AUTO_APPLY_SETTLE_MS. */
	recoveryAutoApplySettleMs?: number;
	/** Auto-apply ceiling in ms from the first capsule's arrival (default
	 *  120000): storage peers that never connect are not waited for past
	 *  this. Must exceed the settle floor and fit inside the reestablish
	 *  hold, which is the window this automation exists to beat. Env:
	 *  BEIGNET_RECOVERY_AUTO_APPLY_MAX_WAIT_MS. */
	recoveryAutoApplyMaxWaitMs?: number;
	/** FFOR settlement peer (issue #729): answer ff_init as S. Off by
	 *  default: being a settlement peer locks liquidity for the whole epoch.
	 *  Env: BEIGNET_FFOR_SETTLE (exact true/false), with
	 *  BEIGNET_FFOR_MAX_BUDGET_MSAT, BEIGNET_FFOR_MAX_EPOCH_BLOCKS,
	 *  BEIGNET_FFOR_FEE_BASE_MSAT and BEIGNET_FFOR_FEE_PPM as the terms floor.
	 *  An epoch reaching more than 5040 blocks past the tip is refused
	 *  whatever maxEpochBlocks says. */
	fforSettle?: {
		enabled: boolean;
		maxBudgetMsat?: string | number;
		maxEpochBlocks?: number;
		feeBaseMsat?: number;
		feePpm?: number;
	};
	/** Advertise concurrent receive. Defaults to true. */
	fforConcurrent?: boolean;
	/** Accept new concurrent books when settlement is enabled. Defaults to true. */
	fforSettleConcurrent?: boolean;
	/** FFOR receipt witness (spec section 9.6). Env: BEIGNET_FFOR_WITNESS
	 *  (exact true/false), BEIGNET_FFOR_WITNESS_MAX_MAILBOXES,
	 *  BEIGNET_FFOR_WITNESS_MAX_BYTES. */
	fforWitness?: { enabled: boolean; maxMailboxes?: number; maxBytes?: number };
	/** FFOR BOLT 12 issuer (spec section 9.7); needs the witness. Env:
	 *  BEIGNET_FFOR_ISSUER (exact true/false). */
	fforIssuer?: boolean;
	fforReceiveFunding?: import('./ffor-receive').FforReceiveFunding;
	/** Serve the reference guardian to other nodes over bolt8 sessions at
	 *  this node's Lightning address (docs/RECOVERY-GUARDIAN-WIRE.md 2.7,
	 *  issue #699). Needs listenPort. Independent of this node's own
	 *  recovery mode. Env: BEIGNET_GUARDIAN_SERVE (exact true/false). */
	guardianServe?: boolean;
	/** Bearer token every guardian session must present; absent runs open
	 *  (BOLT 8 already encrypts and authenticates the host, so the token is
	 *  an allow-list, not confidentiality). Env: BEIGNET_GUARDIAN_TOKEN. */
	guardianToken?: string;
	/** Hard bound on the content one guardian set may store (its encoded
	 *  rows; SQLite's overhead comes on top): every write, epoch rows and
	 *  rotations included, that would cross it is refused with
	 *  ERR_QUOTA_EXCEEDED (default 268435456, 256 MiB). A set registers at
	 *  most 8 namespaces, and each may store an eighth of this. Refuses,
	 *  never deletes. Env: BEIGNET_GUARDIAN_MAX_BYTES. */
	guardianMaxBytesPerSet?: number;
	/** Guardian sets this node will register (default 16). Env:
	 *  BEIGNET_GUARDIAN_MAX_SETS. */
	guardianMaxSets?: number;
	/** Advertised per-record ciphertext limit (default 4194304, 4 MiB, which
	 *  is also the floor a node accepts from a guardian, so it can only be
	 *  raised; the protocol cap is 16 MiB). Env:
	 *  BEIGNET_GUARDIAN_MAX_CIPHERTEXT_BYTES. */
	guardianMaxCiphertextBytes?: number;
	/** Node-wide default routing fee policy advertised in channel_update
	 *  (BOLT 7; base u32 msat, proportional u32 millionths, cltv delta u16).
	 *  Per-channel overrides set through the channel policy update surface win
	 *  over these defaults. Envs: BEIGNET_FEE_BASE_MSAT, BEIGNET_FEE_PPM,
	 *  BEIGNET_CLTV_DELTA (whole integers; anything else refuses startup).
	 *  Issue #532 workstream 1B. */
	routingFeeBaseMsat?: number;
	routingFeePpm?: number;
	routingCltvDelta?: number;
	/** Liquidity ads (bLIP-0051, option_will_fund) SELLER policy: answer a
	 *  buyer's request_funds by leasing inbound at these rates. Env:
	 *  BEIGNET_LEASE_RATES, a JSON object with the five lease_rates fields
	 *  (fundingWeightWitness, leaseFeeBasis, leaseFeeBaseSat,
	 *  channelFeeMaxBaseMsat, channelFeeMaxProportionalThousandths). A
	 *  malformed or out-of-range value refuses startup: the rates are encoded
	 *  into the signed will_fund record, where an out-of-range field would
	 *  silently wrap on the wire. Unset means never sell. */
	leaseRates?: import('../lightning/gossip/types').ILeaseRates;
	/** JIT channel receive (issue #532 workstream 3B). `enabled`
	 *  (BEIGNET_JIT_RECEIVE, exact 'true'/'false') runs the LSP role: HTLCs
	 *  addressed to intercept SCIDs registered by wallet peers are held while a
	 *  zero-conf channel is funded with THIS node's coins, charged at
	 *  BEIGNET_JIT_FLAT_FEE_SAT + BEIGNET_JIT_FEE_PPM. BEIGNET_JIT_MAX_FLAT_FEE_SAT
	 *  and BEIGNET_JIT_MAX_FEE_PPM are the other role and apply regardless: they
	 *  cap what an LSP may quote us when POST /jit/invoice asks for one.
	 *  BEIGNET_JIT_MAX_CLIENT_FUNDING_SAT, BEIGNET_JIT_MAX_CONCURRENT_FUNDINGS
	 *  and BEIGNET_JIT_MAX_TOTAL_FUNDING_SAT bound what the LSP role fronts
	 *  (per client, in flight at once, and cumulatively across restarts; the
	 *  last unset means no lifetime budget), issue #665. Whole integers;
	 *  anything else refuses startup. */
	jitReceive?: {
		enabled?: boolean;
		flatFeeSat?: number;
		feePpm?: number;
		maxFlatFeeSat?: number;
		maxFeePpm?: number;
		maxClientFundingSats?: number;
		maxConcurrentFundings?: number;
		maxTotalFundingSats?: number;
	};
	/** Reverse swap provider (issue #737): BEIGNET_SWAPS exact 'true'/'false'
	 *  switches the role on; the rest name its fee, its exposure caps and its
	 *  timing. Whole integers; anything else refuses startup. Off by default:
	 *  the role locks this node's own coins in on-chain contracts for peers. */
	swaps?: {
		enabled?: boolean;
		flatFeeSat?: number;
		feePpm?: number;
		minSat?: number;
		maxSat?: number;
		maxExposureSat?: number;
		maxConcurrent?: number;
		refundDeltaBlocks?: number;
		fundingConfs?: number;
		resolutionConfs?: number;
		/** The submarine direction (issue #743); see BeignetConfig in beignet-node. */
		submarine?: boolean;
		claimSafetyBlocks?: number;
		paymentMaxFeePpm?: number;
		claimBumpIntervalBlocks?: number;
		submarineRefundDeltaBlocks?: number;
	};
	/** Relay direct-funding frames for OTHER nodes (BEIGNET_DF_RELAY, exact
	 *  'true'/'false'). Off by default: forwarding opaque frames between
	 *  strangers is work done for other people. Paying and being paid over the
	 *  three lanes needs nothing switched on. */
	dfRelay?: boolean;
	/** Smallest direct-funding offer this node serves (BEIGNET_DF_MIN_AMOUNT).
	 *  Clamps up to the 5000 sat protocol floor; below that the payer's own fee
	 *  share dominates the payment. A partly numeric value refuses startup. */
	dfMinAmountSat?: number;
}

export interface HealthInfo {
	status: 'ready' | 'syncing' | 'degraded';
	uptime: number;
	blockHeight: number;
	electrumConnected: boolean;
	peerCount: number;
	channelCount: number;
	readyChannelCount: number;
	graphNodes: number;
	graphChannels: number;
}

export interface EventMessage {
	type: string;
	data: Record<string, unknown>;
}

export interface ApiResponse<T> {
	ok: boolean;
	result?: T;
	error?: { code: string; message: string; paymentHash?: PaymentHashHex };
}

export interface PaymentFilter {
	status?: 'PENDING' | 'COMPLETED' | 'FAILED';
	direction?: 'OUTGOING' | 'INCOMING' | 'ITSELF';
	since?: number;
	limit?: number;
	offset?: number;
	/** Filter by metadata key existence (or key+value when used with metadataValue) */
	metadataKey?: string;
	/** Filter by metadata key=value match (requires metadataKey) */
	metadataValue?: string;
}

export interface ForwardsFilter {
	since?: number;
	until?: number;
	limit?: number;
	offset?: number;
	/** Match events where this channel was the inbound OR outbound leg. */
	channelId?: ChannelIdHex;
}

/** One settled forward. Msat values are decimal strings (JSON-safe bigint). */
export interface ForwardingEventInfo {
	id: number;
	settledAt: number;
	inChannelId: ChannelIdHex;
	outChannelId: ChannelIdHex;
	inScid?: string;
	outScid?: string;
	/**
	 * What the incoming leg was worth. For a forward with an asset leg the
	 * host's value of an incoming asset leg, never its carrier.
	 */
	amountInMsat: string;
	/**
	 * What the outgoing leg was worth. For a forward with an asset leg the
	 * amount the onion asked the node to forward, never a carrier.
	 */
	amountOutMsat: string;
	feeMsat: string;
	/**
	 * True on a forward with an asset leg (issue #2098, step 7), and absent
	 * on every other. Its amounts are then what its legs were worth, the
	 * reverse of a payment's (whose amountSats is the carrier and
	 * auxiliaryValueSats the worth), and no bitcoin total counts it.
	 */
	auxiliary?: true;
	/** The units the incoming HTLC carried: an incoming asset leg only. */
	inAuxiliaryAmount?: string;
	/** The bitcoin the incoming HTLC carried on the wire, its carrier: an incoming asset leg only. */
	inWireAmountMsat?: string;
	/** The units the outgoing HTLC carried: an outgoing asset leg only. */
	outAuxiliaryAmount?: string;
	/** The bitcoin the outgoing HTLC carried on the wire, its carrier: an outgoing asset leg only. */
	outWireAmountMsat?: string;
	/** The next hop the onion named, hex: for a forward by a quote, the short channel id the host claimed. */
	nextHopScid?: string;
}

export interface ForwardingSummaryInfo {
	/** Ordinary forwards: a forward with an asset leg counts in `auxiliary`. */
	count: number;
	volumeOutMsat: string;
	feesEarnedMsat: string;
	/**
	 * The same totals over the forwards with an asset leg (issue #2098,
	 * step 7), at what their legs were worth. Present only when there is one.
	 */
	auxiliary?: {
		count: number;
		volumeOutMsat: string;
		feesEarnedMsat: string;
	};
}

export interface RouteEstimate {
	/** Route fee rounded UP to whole sats, so it is safe to pass as maxFeeSats. */
	feeSats: number;
	/** The exact route fee, as a decimal string (bigint in the library). */
	feeMsat: string;
	hops: number;
	cltvDelta: number;
}

export interface GraphInfo {
	nodeCount: number;
	channelCount: number;
	/** Epoch ms of the last gossip/RGS sync completed this session, if any */
	lastSyncAt?: number;
	/**
	 * Set while a deferred restore of the stored network map runs
	 * (deferGraphRestore): the counts are of the part restored so far.
	 */
	restoring?: boolean;
}

/** One direction's routing policy from a channel_update. */
export interface GraphChannelPolicy {
	feeBaseMsat: number;
	feeProportionalMillionths: number;
	cltvExpiryDelta: number;
	/** Msat values as decimal strings (bigint in the library) */
	htlcMinimumMsat: string;
	htlcMaximumMsat?: string;
	disabled: boolean;
	/** channel_update timestamp (seconds since epoch) */
	lastUpdate: number;
}

export interface GraphChannelInfo {
	/** Human-readable SCID: "<block>x<txIndex>x<outputIndex>" */
	shortChannelId: string;
	node1Pubkey: string;
	node2Pubkey: string;
	/**
	 * Capacity is not gossiped in channel_announcement; when either direction
	 * advertises htlc_maximum_msat this is the larger of the two as sats.
	 */
	capacitySats?: number;
	/** Policy for the node1 -> node2 direction (channel_update direction 0) */
	node1Policy?: GraphChannelPolicy;
	/** Policy for the node2 -> node1 direction (channel_update direction 1) */
	node2Policy?: GraphChannelPolicy;
}

export interface GraphNodeInfo {
	pubkey: string;
	alias?: string;
	/** RGB color from node_announcement as hex (e.g. "ff9900") */
	color?: string;
	addresses?: Array<{ type: number; host: string; port: number }>;
	featuresHex?: string;
	/** node_announcement timestamp (seconds since epoch) */
	lastUpdate?: number;
	channelCount: number;
	/** SCIDs of the node's known channels, "<block>x<txIndex>x<outputIndex>" */
	channels: string[];
}

export interface GraphDescribeResult {
	totalChannels: number;
	limit: number;
	offset: number;
	channels: GraphChannelInfo[];
}

export interface RouteHop {
	pubkey: string;
	/** "<block>x<txIndex>x<outputIndex>" (16-char hex also accepted on input) */
	shortChannelId: string;
	/** Msat as decimal string (bigint in the library) */
	amountToForwardMsat: string;
	/** RELATIVE CLTV delta from pathfinding (absolute height added at send) */
	outgoingCltvValue: number;
	/** Fee this hop charges for forwarding, msat as decimal string (0 on final) */
	feeMsat: string;
	cltvExpiryDelta: number;
}

export interface RouteQueryResult {
	destination: string;
	amountSats: number;
	hops: RouteHop[];
	/** Msat as decimal strings (bigint in the library) */
	totalAmountMsat: string;
	totalFeeMsat: string;
	totalCltvDelta: number;
	finalCltvExpiry: number;
}

export interface NodeStats {
	totalPaymentsSent: number;
	totalPaymentsReceived: number;
	totalPaymentsFailed: number;
	totalSatsSent: number;
	totalSatsReceived: number;
	totalFeesPaid: number;
	successRate: number;
	uptimeMs: number;
	windowMs?: number;
	avgPaymentTimeSec?: number;
	avgFeePct?: number;
}

export interface LiquidityRecommendation {
	type: 'OPEN_CHANNEL' | 'CLOSE_CHANNEL' | 'REBALANCE_NEEDED' | 'BUY_LEASE';
	priority: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW' | 'INFO';
	reason: string;
	channelId?: ChannelIdHex;
}

export interface LiquiditySnapshot {
	totalLocalBalanceSats: number;
	totalRemoteBalanceSats: number;
	totalCapacitySats: number;
	channelCount: number;
	activeChannelCount: number;
	outboundLiquidityPct: number;
	inboundLiquidityPct: number;
	/** Total local balance held back as channel reserve, unspendable (sats). */
	reserveSats: number;
	/** Legacy local balance above the reserve (sats), excluding commitment
	 * costs and other send buffers. Zero while below the reserve. */
	sendableSats: number;
	/** Sum of the available channels' outbound debit ceilings, floored to
	 * sats after summing msat. Before routing fees and route HTLC limits.
	 * May require multiple parts when more than one channel contributes. */
	maxSendableSats: number;
	recommendations: LiquidityRecommendation[];
}

/** One planned circular rebalance (not yet executed). */
export interface RebalancePlanInfo {
	fromChannelId: ChannelIdHex;
	toChannelId: ChannelIdHex;
	amountSats: number;
	reason: string;
}

/** GET /advisor/recommendations: analyze() output plus the concrete plan. */
export interface AdvisorRecommendations extends LiquiditySnapshot {
	rebalancePlan: RebalancePlanInfo[];
}

/** Outcome of one circular rebalance. Msat values are decimal strings. */
export interface RebalanceResult {
	paymentHash: PaymentHashHex;
	amountSats: number;
	feeMsat: string;
	feeSats: number;
	hops: number;
}

export interface RebalanceAttemptInfo {
	fromChannelId: ChannelIdHex;
	toChannelId: ChannelIdHex;
	amountSats: number;
	status: 'SUCCEEDED' | 'FAILED' | 'SKIPPED_BUDGET';
	feeMsat?: string;
	error?: string;
}

/** POST /advisor/execute-rebalances result. Msat values are decimal strings. */
export interface RebalanceExecutionSummary {
	attempts: RebalanceAttemptInfo[];
	succeeded: number;
	failed: number;
	skippedBudget: number;
	feeSpentMsat: string;
	budgetRemainingMsat: string;
}

export interface WebhookRegistration {
	id: string;
	url: string;
	events: string[];
	secret?: string;
	createdAt: number;
}

export interface QueuedPayment {
	id: string;
	bolt11: string;
	priority: number;
	status: 'queued' | 'dispatching' | 'completed' | 'failed' | 'cancelled';
	amountSats?: number;
	maxFeeSats?: number;
	metadata?: Record<string, string>;
	error?: string;
	createdAt: number;
	completedAt?: number;
}

export interface ChannelSuggestion {
	nodeId: string;
	alias?: string;
	score: number;
	channelCount: number;
	totalCapacitySats: number;
	reason: string;
}

export interface FeeSnapshot {
	currentSatPerVbyte: number;
	trend: 'RISING' | 'FALLING' | 'STABLE';
	percentile: number;
	recommendation: 'OPEN_NOW' | 'WAIT' | 'NEUTRAL';
	estimatedOpenChannelCostSats: number;
	sampleCount: number;
	minSatPerVbyte: number;
	maxSatPerVbyte: number;
	avgSatPerVbyte: number;
}

export interface PaymentEstimate {
	successProbabilityPct: number;
	estimatedTimeMs: number;
	routeQuality: 'HIGH' | 'MEDIUM' | 'LOW';
	warning?: string;
	alternativeAvailable: boolean;
	/** Route fee rounded UP to whole sats, so it is safe to pass as maxFeeSats. */
	estimatedFeeSats: number;
	/** The exact route fee, as a decimal string (bigint in the library). */
	estimatedFeeMsat: string;
	hopCount: number;
}

export interface ActionLogEntry {
	category: string;
	action: string;
	timestamp: number;
	data: Record<string, unknown>;
}

export interface ReadinessCheck {
	name: string;
	status: 'PASS' | 'WARN' | 'FAIL';
	severity: 'CRITICAL' | 'WARNING' | 'INFO';
	message: string;
}

export interface ReadinessReport {
	score: number; // 0-100 weighted pass rate
	ready: boolean; // true if no CRITICAL failures
	checks: ReadinessCheck[];
}

export interface RetryPaymentOptions {
	maxRetries?: number;
	backoffMs?: number;
	maxFeeSats?: number;
	amountSats?: number;
	metadata?: Record<string, string>;
	/**
	 * Blocks above the current tip that no HTLC of the payment may expire
	 * after (#751). Absent: no bound beyond the engine's own.
	 */
	cltvLimit?: number;
}

export interface RetryPaymentResult extends PaymentInfo {
	attempts: number;
}

/** What payInvoice and payInvoiceSafe take beside the invoice. */
export interface IPayInvoiceOptions {
	/** How long to wait for the payment to settle (default 60,000 ms). */
	timeoutMs?: number;
	/** Routing fee cap in whole sats. Refused alongside maxFeeMsat. */
	maxFeeSats?: number;
	/**
	 * Routing fee cap in msat, a number or a decimal string. Refused
	 * alongside maxFeeSats. With neither, the cap is 1% of the amount, never
	 * below 50 sats.
	 */
	maxFeeMsat?: number | string;
	/** The amount to pay, in sats. Required for an amountless invoice. */
	amountSats?: number;
	/** Key-value labels stored with the payment. */
	metadata?: Record<string, string>;
	/**
	 * Blocks above the current tip that no HTLC of the payment may expire
	 * after (#751). Absent: no bound beyond the engine's own.
	 */
	cltvLimit?: number;
}

/** What openChannel takes beside the peer and the funding amount. */
export interface IOpenChannelOptions {
	/** Sats pushed to the peer at open. */
	pushSats?: number;
	/** Funding feerate in sat/vB. A max open needs one. */
	satsPerVbyte?: number;
	/** Fund the channel with the whole spendable on-chain balance. */
	max?: boolean;
	/**
	 * Open a zero-conf channel toward a peer in the trusted set
	 * (addTrustedPeer), usable before the funding confirms.
	 */
	trusted?: boolean;
	/** `false`: neither side announces the channel, so it is in no graph. */
	announce?: boolean;
}

export type PaymentValidationStatus = 'OK' | 'WARN' | 'FAIL';

export interface PaymentValidation {
	/** Whether the payment should proceed: OK = go, WARN = proceed with caution, FAIL = do not send */
	status: PaymentValidationStatus;
	/** Human-readable summary */
	summary: string;
	/** Individual check results */
	checks: PaymentValidationCheck[];
	/** Decoded invoice details (if decode succeeded) */
	invoice?: DecodedInvoice;
}

export interface PaymentValidationCheck {
	name: string;
	status: PaymentValidationStatus;
	message: string;
}

/**
 * Every event BeignetNode emits, with its listener's signature. The Events
 * table in src/cli/README.md is generated from this map (`npm run
 * docs:tables`), so the description of each event lives here.
 */
export interface BeignetNodeEvents {
	/** Incoming payment settled. */
	'payment:received': (info: PaymentInfo) => void;
	/** Outgoing payment completed. */
	'payment:sent': (info: PaymentInfo) => void;
	/** A payment of the node to itself is done, out over one channel and in over another (`itself`). In place of `payment:received`, `payment:sent` and `invoice:settled`. */
	'payment:itself': (info: PaymentInfo) => void;
	/** Outgoing payment failed. */
	'payment:failed': (info: PaymentInfo) => void;
	/** payInvoiceWithRetry is about to wait nextRetryMs and try again after a retryable failure. */
	'payment:retry': (data: {
		paymentHash: PaymentHashHex;
		attempt: number;
		maxRetries: number;
		nextRetryMs: number;
		error: string;
	}) => void;
	/** An invoice this node issued was paid. A keysend fires only `payment:received`. */
	'invoice:settled': (data: {
		paymentHash: PaymentHashHex;
		bolt11: string;
		amountSats: number;
		/** True when asset HTLCs paid it (issue #2093); absent otherwise. */
		auxiliary?: true;
	}) => void;
	/**
	 * A part joined a hold invoice's parked set (issue #746), fired for each
	 * new part, including partial MPP payments. Before funding a swap, compare
	 * BigInt(heldAmountMsat) with the full expected amount in msat: ACCEPTED
	 * alone does not mean the invoice is fully funded.
	 */
	'hold:accepted': (data: HoldInvoiceEvent) => void;
	/** A hold invoice's preimage was revealed and every parked part fulfilled. */
	'hold:settled': (data: HoldInvoiceEvent) => void;
	/** A hold invoice was cancelled and every parked part failed back. */
	'hold:cancelled': (
		data: HoldInvoiceEvent & {
			/** The CLTV sweeper (`expiry-scan`) or an explicit cancel (`api`). */
			reason: HoldCancelReason;
		}
	) => void;
	/**
	 * An incoming on-chain transaction first appeared. It may already carry a
	 * height when it was found at a catch-up sync after downtime, and no
	 * separate `transaction:confirmed` fires then. Initial-sync history does
	 * not replay as events.
	 */
	'transaction:received': (info: OnchainTxInfo) => void;
	/** An outgoing on-chain transaction first appeared; the same rules as `transaction:received`. */
	'transaction:sent': (info: OnchainTxInfo) => void;
	/**
	 * A transaction the wallet already held moved from the mempool into a
	 * block, in either direction (`info.type` says which). At most one per
	 * transaction.
	 */
	'transaction:confirmed': (info: OnchainTxInfo) => void;
	/** A replacement was observed: the listed txids were replaced (RBF) and
	 *  are dead; whatever was watching them should stop (issue #548). */
	'onchain:rbf': (data: { txids: TxidHex[] }) => void;
	/** Funding was negotiated and the funding transaction broadcast or watched. */
	'channel:opening': (data: {
		channelId: ChannelIdHex;
		fundingTxid: TxidHex;
		auxiliary?: true;
	}) => void;
	/**
	 * Every channel event carries `auxiliary: true` when its channel is an
	 * asset channel the node still holds (issue #2093), and no such key
	 * otherwise.
	 */
	/** The channel reached NORMAL state. */
	'channel:ready': (data: {
		channelId: ChannelIdHex;
		auxiliary?: true;
	}) => void;
	/**
	 * The channel can take a new HTLC again: it reached NORMAL on
	 * channel_ready, finished reestablishing on a reconnect, a splice locked
	 * or unwound, its funding quarantine lifted, or the hold of an adopted
	 * zero-conf splice lifted (issue #2248). Fires on every reconnect.
	 * The payment queues start and retry on it (issue #967).
	 */
	'channel:usable': (data: {
		channelId: ChannelIdHex;
		auxiliary?: true;
	}) => void;
	/** A cooperative close started, by this node (`local`) or the peer (`remote`). */
	'channel:pending-close': (data: {
		channelId: ChannelIdHex;
		initiator: 'local' | 'remote';
		auxiliary?: true;
	}) => void;
	/** A force close started: this node broadcast its commitment (`local`) or the peer's appeared on chain (`remote`). */
	'channel:force-closing': (data: {
		channelId: ChannelIdHex;
		initiator: 'local' | 'remote';
		auxiliary?: true;
	}) => void;
	/** The funding output was spent and the spend classified. Outputs may still be unswept: `channel:resolved` is the terminal event. */
	'channel:closed': (data: {
		channelId: ChannelIdHex;
		auxiliary?: true;
	}) => void;
	/** The true terminal event of a close: every on-chain output of the channel is irrevocably swept or claimed and the channel state becomes CLOSED. */
	'channel:resolved': (data: {
		channelId: ChannelIdHex;
		auxiliary?: true;
	}) => void;
	/** The channel was removed with nothing to close on chain, and its persisted state was durably deleted: its unconfirmed funding tx vanished from mempool and chain, or the open was aborted or abandoned before any funding existed. */
	'channel:voided': (data: {
		channelId: ChannelIdHex;
		auxiliary?: true;
	}) => void;
	/** splice_locked exchanged both ways: the channel runs on the new funding (fundingTxid, display order). */
	'splice:complete': (data: {
		channelId: ChannelIdHex;
		fundingTxid?: TxidHex;
	}) => void;
	/** A splice negotiation was unwound by tx_abort before its point of no return. */
	'splice:aborted': (data: { channelId: ChannelIdHex; reason: string }) => void;
	/** A channel send (issue #1922) reached a stage: a single-channel splice-out is STARTED, then LOCKED or ABORTED as its channel's splice completes or aborts; a composite reports its record's stage (PLANNED, NEGOTIATING, COMMITTED, PEERS_SIGNED, RELEASED, BROADCAST, LOCKED, ABORTED or CONFLICTED, with the reason), every stage from PLANNED on. `id` is the quote id the execute call returned, or the composite id for a composite restored without one; `txid` (display order) is the new funding transaction, for a composite from COMMITTED on. */
	'channel-send:stage': (data: {
		id: string;
		compositeId?: string;
		stage: ChannelSendStage;
		txid?: TxidHex;
		reason?: string;
	}) => void;
	/** An input of an in-flight splice that this node does not vouch for was spent by conflictTxid, confirmed six deep while the splice is not on chain: the splice can never confirm, and the peer is being asked to revert (issue #760). */
	'splice:conflicted': (data: {
		channelId: ChannelIdHex;
		spliceTxid: TxidHex;
		conflictTxid: TxidHex;
		inputIndex: number;
		height: number;
	}) => void;
	/** A zero-conf splice the channel adopted at zero confirmations can never confirm: an input of it was spent by conflictTxid, now six deep (issue #2248). The channel is held: the splice is no longer rebroadcast, the channel lists fundingConflict with htlcUsable false, and its balance moves to conflictedSats. Raised once per splice and conflict, with node:error code SPLICE_FUNDING_CONFLICT. */
	'splice:funding-conflicted': (data: {
		channelId: ChannelIdHex;
		spliceTxid: TxidHex;
		conflictTxid: TxidHex;
		inputIndex: number;
		height: number;
		previousFundingTxid?: TxidHex;
	}) => void;
	/** The chain shows a held splice after all, in the mempool or in a block (issue #2248): the hold is lifted and the splice rebroadcast again. */
	'splice:funding-conflict-cleared': (data: {
		channelId: ChannelIdHex;
		spliceTxid: TxidHex;
		conflictTxid: TxidHex;
	}) => void;
	/** Both sides verified the conflict on their own chain view and returned to the pre-splice funding; the channel is NORMAL on the old outpoint (issue #760). */
	'splice:reverted': (data: {
		channelId: ChannelIdHex;
		spliceTxid: TxidHex;
		conflictTxid: TxidHex;
	}) => void;
	/** A forward through this node settled and earned feeMsat. Msat values are decimal strings. A forward with an asset leg (issue #2098, step 7) carries `auxiliary: true` and the fields of ForwardingEventInfo beside it, as strings. */
	'htlc:forwarded': (data: {
		inChannelId: ChannelIdHex;
		outChannelId: ChannelIdHex;
		amountInMsat: string;
		amountOutMsat: string;
		feeMsat: string;
		auxiliary?: true;
		inAuxiliaryAmount?: string;
		inWireAmountMsat?: string;
		outAuxiliaryAmount?: string;
		outWireAmountMsat?: string;
		nextHopScid?: string;
	}) => void;
	/** The outgoing channel refused to add a forward, so it was failed back to the sender with temporary_channel_failure. Someone else's payment was turned away, so it is not a `node:error`. `reason` is the channel's refusal text, `channelErrorCode` its code when it gave one (INSUFFICIENT_BALANCE, LIMIT_EXCEEDED, ...), `amountMsat` the amount it would have carried as a decimal string. */
	'htlc:forward-refused': (data: {
		inChannelId: ChannelIdHex;
		outChannelId: ChannelIdHex;
		amountMsat: string;
		paymentHash: PaymentHashHex;
		reason: string;
		channelErrorCode?: ChannelErrorCode;
		/** A forward with an asset leg (issue #2098, step 7). */
		auxiliary?: true;
	}) => void;
	/** The peer fulfilled an HTLC this node offered: a part of its own payment or the outgoing leg of a forward. Raised once per HTLC: a reconnect or restart raises it again only when this node had not yet stored what the fulfil settled (the preimage, the forward or the payment record). */
	'htlc:fulfilled': (data: { channelId: ChannelIdHex; htlcId: string }) => void;
	/** The peer failed an HTLC this node offered: a part of its own payment or the outgoing leg of a forward. */
	'htlc:failed': (data: { channelId: ChannelIdHex; htlcId: string }) => void;
	/** A peer connected. */
	'peer:connect': (data: { pubkey: string }) => void;
	/**
	 * A peer disconnected. When the transport knows the cause, `closedBy`
	 * says which side closed the connection, `reason` gives the transport or
	 * protocol error behind it (for example 'read ECONNRESET' or 'Pong
	 * timeout'), `direction` says who dialed, and `uptimeMs` how long it was
	 * up. A disconnect with no known cause carries only `pubkey`.
	 */
	'peer:disconnect': (data: {
		pubkey: string;
		closedBy?: 'peer' | 'us';
		reason?: string;
		direction?: 'inbound' | 'outbound';
		uptimeMs?: number;
	}) => void;
	/** A peer connection reported an error. */
	'peer:error': (data: { pubkey: string; message: string }) => void;
	/** A peer sent a BOLT 1 warning: the connection and its channels stay as they were, so it is not a `node:error`. channelId is null when the warning is about the connection rather than one channel; text is the peer's text as printable ASCII. */
	'peer:warning': (data: {
		pubkey: string;
		channelId: ChannelIdHex | null;
		text: string;
	}) => void;
	/** An operational error (non-fatal), also passed to the onError option. `code` is a NodeErrorCode or one BeignetNode raises itself, such as ELECTRUM_FAILOVER_FAILED. */
	'node:error': (data: {
		code: string;
		message: string;
		timestamp: number;
		/**
		 * The channel the error belongs to, when there is one. Relayed over SSE
		 * and webhooks since #464 and carried by the onError callback, but it was
		 * missing from this signature, so a typed subscriber could not read the
		 * one field that says which open just failed.
		 */
		channelId?: ChannelIdHex;
		/**
		 * The transaction a broadcast error is about (display byte order):
		 * BROADCAST_FAILED, BROADCAST_PERMANENT_FAILURE and
		 * SPLICE_BROADCAST_REFUSED carry it when the watcher could name it
		 * (issue #1062).
		 */
		txid?: TxidHex;
		/**
		 * True when the node still holds that transaction and rebroadcasts it
		 * on every block (a pending funding or an unconfirmed splice), so the
		 * watcher's retry queue giving up is not the end of the attempt.
		 */
		retained?: boolean;
		/** Why the channel refused, when the refusing arm said so (a ChannelErrorCode). */
		channelErrorCode?: ChannelErrorCode;
	}) => void;
	/** The node is fully operational: peers reconnected and channels restored. */
	'node:ready': () => void;
	/**
	 * A deferred restore of the stored network map (deferGraphRestore)
	 * ended: how it went, as getGraphRestoreStats() returns it. An inline
	 * restore ends inside create(), before anyone can listen, so it is read
	 * from the getter instead.
	 */
	'graph:restored': (stats: IGraphRestoreStats) => void;
	/**
	 * A Rapid Gossip Sync snapshot was downloaded and applied. downloadMs
	 * is the fetch; applyMs is the import from start to finish, of which
	 * busyMs was spent applying, in `slices` turns of the event loop (the
	 * rest went to other work between slices).
	 */
	'gossip:synced': (data: {
		channelsAdded: number;
		updatesApplied: number;
		downloadMs: number;
		applyMs: number;
		busyMs: number;
		slices: number;
	}) => void;
	/** A structured log entry at or above the logLevel option. */
	log: (entry: {
		level: string;
		message: string;
		data?: Record<string, unknown>;
		timestamp: number;
	}) => void;
	/** A scheduled database backup (backupPath) was written. */
	'backup:completed': (data: { path: string; timestamp: number }) => void;
	/** A scheduled database backup (backupPath) failed. */
	'backup:failed': (data: {
		path: string;
		error: string;
		timestamp: number;
	}) => void;
	/** The wallet moved to the next of its servers, electrumHost or one of electrumServers, after the current one failed. */
	'electrum:failover': (data: {
		from: { host: string; port: number };
		to: { host: string; port: number };
		timestamp: number;
	}) => void;
	/** Recovery Protocol (docs/RECOVERY-PROTOCOL.md section 8): the journal is durable through this frame sequence. */
	'recovery:durable': (data: { through: string }) => void;
	/** A newer writer epoch owns this recovery namespace: this device must not send another channel message. supersededBy is the superseding writer's guardian state when the barrier saw one. */
	'recovery:fenced': (data: {
		supersededBy: {
			epoch: string;
			writerPublicKey: string;
			sequence: string;
			frameHash: string;
		} | null;
	}) => void;
	/** The journal was compacted past frames a guardian had not yet received, so that guardian cannot be backfilled. */
	'recovery:backfill-lost': (data: { detail: string }) => void;
	/** peer-storage mode: a peer's channel_reestablish for a channel this node
	 *  has no record of was held instead of failed (issue #462). Apply a
	 *  Recovery Capsule before expiresAt or the peer force-closes. */
	'recovery:reestablish-held': (data: {
		peerPubkey: string;
		channelId: ChannelIdHex;
		expiresAt: number;
	}) => void;
	/** A durability barrier could not reach a guardian. */
	'recovery:guardian_unreachable': (data: {
		detail: string;
		sequence?: string;
	}) => void;
	/** A storage peer returned a Recovery Capsule that became (or replaced)
	 *  this node's best candidate from that peer (issue #690). Only newer
	 *  heads are announced, so an equal-head re-send after a reconnect is
	 *  silent. candidates counts the peers holding a valid capsule. */
	'recovery:capsule-retrieved': (data: {
		fromPeer: string;
		writerEpoch: string;
		latestSequence: string;
		inline: boolean;
		channelCount: number;
		candidates: number;
	}) => void;
	/**
	 * A step of a guardian or capsule restore. The `capsule:auto-refused`
	 * step of an automatic apply refused for the asset channels the capsule
	 * holds also carries `refusal`, with the code and the channels.
	 */
	'recovery:restore-progress': (data: {
		type: string;
		detail: string;
		refusal?: AssetRestoreRefusal;
	}) => void;
	/** A guardian or capsule restore finished. */
	'recovery:restored': (data: {
		exact: boolean;
		framesApplied: number;
		guardiansRepaired: number;
		epoch: string;
		/** Capsule restores only: 2 = exact state installed, 1 = SCB only. */
		tier?: 1 | 2;
		/** Capsule restores only: true after a Tier 2 install replaced the database. */
		restartRequired?: boolean;
		/** Capsule restores only: the node was rebuilt in-process on the
		 *  installed state (the automatic path), so no restart follows. */
		resumed?: boolean;
	}) => void;
	/** Guardian hosting (issue #699): this node started serving a guardian set. */
	'guardian:set-registered': (data: { detail: string; setId?: string }) => void;
	/** Guardian hosting: a quota refused a registration or a write. */
	'guardian:quota-refused': (data: { detail: string; setId?: string }) => void;
	/** Guardian hosting: a session violated framing and was dropped. */
	'guardian:session-violation': (data: {
		detail: string;
		peer?: string;
	}) => void;
	/** Guardian-set rotation (wire 5.9, issue #701): a step of a rotation this node runs. */
	'recovery:rotation-progress': (data: {
		type: string;
		detail: string;
		generation?: string;
	}) => void;
	/** Guardian-set rotation: the switch, with the set that carries the journal from then on. */
	'recovery:rotated': (data: {
		generation: string;
		guardians: Array<{ guardianId: string; url: string }>;
	}) => void;
	/** Guardian-set rotation: this boot followed a retired set to the live one. */
	'recovery:rotation-followed': (data: {
		generation: string;
		from: string[];
		to: string[];
	}) => void;
	// FFOR offline receive (issue #729). Relayed JSON-safe: buffers as hex,
	// amounts as decimal strings.
	/** An FFOR epoch's committed state changed, with the same record view GET /ffor/epoch serves. */
	'ffor:state': (data: {
		channelId: ChannelIdHex;
		state: string;
		epoch: Record<string, unknown>;
	}) => void;
	/** Settlement peer side: a delegated slot settled upstream. */
	'ffor:settled': (data: Record<string, unknown>) => void;
	/** A concurrent-profile slot reached its terminal outcome. */
	'ffor:slot-resolved': (data: Record<string, unknown>) => void;
	/** Settlement peer side: a delegated slot's payment was failed back upstream. */
	'ffor:delegated-failed': (data: Record<string, unknown>) => void;
	/** A peer contradicted an ACTIVE FFOR epoch: enforce it on chain (POST /ffor/enforce). */
	'ffor:enforce': (data: {
		channelId: ChannelIdHex;
		epoch: Record<string, unknown>;
		/**
		 * The channel is a capsule restore whose recency nothing has proven,
		 * so POST /ffor/enforce needs acceptStaleStateRisk: true (issue
		 * #908). Absent otherwise.
		 */
		restoreRecencyUnproven?: true;
		/** The peer claimed newer state without proof; the same acknowledgement is required. */
		reestablishRecencyUnproven?: true;
		/**
		 * This node could not produce the per-commitment secret its own
		 * channel_reestablish owes (issue #919); the same acknowledgement is
		 * required.
		 */
		reestablishSecretMissing?: true;
	}) => void;
	/** Witness role: a receiver provisioned a mailbox on this node. */
	'ffor:witness-provisioned': (data: Record<string, unknown>) => void;
	/** Witness role: a delegated preimage's record was stored. */
	'ffor:witness-recorded': (data: Record<string, unknown>) => void;
	/** Witness role: a held fulfil was propagated, once recorded or at its CLTV deadline. */
	'ffor:witness-released': (data: Record<string, unknown>) => void;
	/** Witness role: a provision was refused with the reason. */
	'ffor:witness-refused': (data: Record<string, unknown>) => void;
	/** Witness role: the receiver closed its mailbox; held records remain. */
	'ffor:witness-closed': (data: Record<string, unknown>) => void;
	/** Witness role: a mailbox passed its retention and expired. */
	'ffor:witness-expired': (data: Record<string, unknown>) => void;
	/** A witness record fetched for a slot failed verification. */
	'ffor:witness-audit': (data: Record<string, unknown>) => void;
	/** Issuer role: a receiver delegated an offer and provisioned its slots. */
	'ffor:issuer-provisioned': (data: Record<string, unknown>) => void;
	/** Issuer role: an invoice was issued against a slot to a payer. */
	'ffor:issuer-issued': (data: Record<string, unknown>) => void;
	/** Issuer role: a delegated offer stopped issuing, with the reason. */
	'ffor:issuer-retired': (data: Record<string, unknown>) => void;
	// Swap provider (issues #737 and #743). Every payload is an ISwapEvent:
	// swapId, paymentHash (hex), peer, state, onchainSat and invoiceMsat
	// (decimal strings) and refundHeight, direction 'submarine' on submarine
	// swaps, plus the transition's own facts (funding, claim or refund txid,
	// reason).
	/** A swap row was created: for a reverse swap with its hold invoice minted, for a submarine swap once its terms verified. */
	'swap:created': (data: Record<string, unknown>) => void;
	/** Reverse swap: the complete committed payment set is held by the hold invoice; a partial MPP set never funds. */
	'swap:held': (data: Record<string, unknown>) => void;
	/** Reverse swap: the funding transaction was built, verified and recorded, and is being broadcast. */
	'swap:funding': (data: Record<string, unknown>) => void;
	/** The swap's funding confirmed to the configured depth. */
	'swap:funded': (data: Record<string, unknown>) => void;
	/** Reverse swap: a claim spend with a verified preimage was seen at any depth; the preimage is recorded before the hold settles. */
	'swap:claimed': (data: Record<string, unknown>) => void;
	/** Reverse swap: the hold was released with the claimed preimage. */
	'swap:settled': (data: Record<string, unknown>) => void;
	/** Reverse swap: no claim by the refund height, so a refund to the node's sweep destination was broadcast. */
	'swap:refund-broadcast': (data: Record<string, unknown>) => void;
	/** Reverse swap: the refund confirmed, and only then the hold is cancelled. */
	'swap:refunded': (data: Record<string, unknown>) => void;
	/** Reverse swap: the hold invoice was cancelled. */
	'swap:hold-cancelled': (data: Record<string, unknown>) => void;
	/** Funds are at risk: on a reverse swap the hold was cancelled while coins were or may be on chain; on a submarine swap a payment is out while the contract is not claimable. */
	'swap:exposed': (data: Record<string, unknown>) => void;
	/** The swap failed, with the reason. */
	'swap:failed': (data: Record<string, unknown>) => void;
	/** Submarine swap: an output paying the contract, of at least the amount, was seen at any depth. */
	'swap:funding-seen': (data: Record<string, unknown>) => void;
	/** Submarine swap: the unconfirmed funding was replaced or vanished and none is left. */
	'swap:funding-lost': (data: Record<string, unknown>) => void;
	/** Submarine swap: this node started paying the client's invoice under the swap's expiry ceiling. */
	'swap:paying': (data: Record<string, unknown>) => void;
	/** Submarine swap: HTLCs are still out past the unresolved threshold (informational). */
	'swap:payment-unresolved': (data: Record<string, unknown>) => void;
	/** Submarine swap: the payment's preimage is known, from a fulfil or a claim seen on chain downstream. */
	'swap:preimage': (data: Record<string, unknown>) => void;
	/** Submarine swap: the claim to the sweep destination was built, persisted and broadcast. */
	'swap:claim-broadcast': (data: Record<string, unknown>) => void;
	/** Submarine swap: the claim confirmed to the resolution depth. */
	'swap:claim-confirmed': (data: Record<string, unknown>) => void;
	/** Submarine swap: every HTLC ended without a preimage; a preimage learned later still promotes the row. */
	'swap:payment-failed': (data: Record<string, unknown>) => void;
	/** Submarine swap: cancelled before anything was paid (invoice expired, ceiling no longer fits, client spent the funding, or the operator cancelled). */
	'swap:cancelled': (data: Record<string, unknown>) => void;
	// JIT receive, LSP side (issue #669). Relayed JSON-safe: every satoshi and
	// millisatoshi figure is a decimal string.
	/** A wallet's request was accepted, keyed by the intercept scid this LSP minted for it. */
	'jit:intent': (data: {
		scidHex: string;
		walletPubkeyHex: string;
		paymentHashHex?: string;
		maxAmountMsat: string;
		expectedTotalMsat?: string;
		targetRemainingInboundSat: string;
		expiresAt: number;
	}) => void;
	/** An idle intent was replaced by a newer one from the same wallet. */
	'jit:intent-superseded': (data: {
		scidHex: string;
		walletPubkeyHex: string;
	}) => void;
	/** A payment part was held for an intent, or on the splice path for an existing channel. */
	'jit:intercepted': (data: {
		scidHex?: string;
		channelIdHex?: string;
		amountMsat: string;
	}) => void;
	/** The zero-conf open or the splice that funds the held parts started. */
	'jit:funding': (data: {
		scidHex?: string;
		channelIdHex?: string;
		fundingSats: string;
	}) => void;
	/** The held parts were delivered over the new liquidity. */
	'jit:forwarded': (data: {
		scidHex?: string;
		channelIdHex?: string;
		parts: number;
	}) => void;
	/** The held parts were failed back upstream with the reason. */
	'jit:failed': (data: {
		scidHex?: string;
		channelIdHex?: string;
		parts: number;
		reason: string;
	}) => void;
	/**
	 * Direct funding, receiver side (issue #669): a payer's offer was
	 * accepted. `paired` says whether it came from a peer in the trusted set,
	 * which decides zero-conf and the splice path; `resumed` marks one picked
	 * up again after a restart.
	 */
	'direct-funding:offer:accepted': (data: {
		offerId: string;
		paired: boolean;
		resumed?: boolean;
	}) => void;
	/** A payer's offer was declined with the reason. */
	'direct-funding:offer:declined': (data: {
		offerId: string;
		reason: string;
	}) => void;
	/** An accepted offer failed with the reason. */
	'direct-funding:offer:failed': (data: {
		offerId: string;
		reason: string;
	}) => void;
	/** An offer completed with the funding out. */
	'direct-funding:offer:completed': (data: { offerId: string }) => void;
}
