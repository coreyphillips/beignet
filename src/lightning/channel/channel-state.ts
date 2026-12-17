/**
 * BOLT 2: Channel state snapshot.
 *
 * Full internal state for a Lightning channel, including identity,
 * funding info, local/remote configuration, basepoints, commitment
 * numbers, balances, per-commitment tracking, and HTLC tracking.
 */

import { ShaChainStore } from '../keys/shachain';
import type { IChannelBasepoints } from '../keys/derivation';
import type { IFforEpochRecord } from '../ffor/types';
import type { IChannelConfig, IHtlcEntry, IHtlcSnapshotEntry } from './types';
import type { IAuxiliaryForwardLegResolution } from './auxiliary-forward';
import type {
	IAuxiliaryCommitmentData,
	IChannelAuxiliaryProvider,
	IChannelAuxiliaryState
} from './auxiliary';
import {
	ChannelState,
	ChannelRole,
	DEFAULT_CHANNEL_CONFIG,
	DEFAULT_MINIMUM_DEPTH
} from './types';

/**
 * An in-flight splice that has passed the point of no return: we have sent our
 * tx_signatures (the peer can complete and broadcast the splice tx without us)
 * or fully signed it ourselves. Everything needed to resume after a disconnect
 * or restart: retransmit tx_signatures, (re)broadcast, watch the new funding
 * output, and exchange splice_locked.
 */
export interface ISpliceInFlight {
	/** Splice txid in tx.getHash() internal byte order. */
	spliceTxid: Buffer;
	newFundingOutputIndex: number;
	newFundingSatoshis: bigint;
	/** Splice tx hex with our witnesses applied; fully signed when fullySigned. */
	spliceTxHex: string;
	/** Both tx_signatures applied → safe to (re)broadcast. */
	fullySigned: boolean;
	isInitiator: boolean;
	localRelativeSatoshis: bigint;
	remoteRelativeSatoshis: bigint;
	remoteFundingPubkey: Buffer;
	/** Our signature on the shared 2-of-2 funding input (retransmit without re-signing). */
	ourSharedInputSig: Buffer;
	/**
	 * The peer's signature on the shared 2-of-2 funding input, as its
	 * tx_signatures carried it (64-byte compact form), kept once it verified
	 * so a composite splice (issue #1922) can assemble this input's witness in
	 * its other sessions, after a restart too. Absent before the peer signed.
	 */
	remoteSharedInputSig?: Buffer;
	/** Splice-in wallet witnesses, in tx-input order (parallel to ourWalletInputIndices). */
	ourWalletWitnesses: Buffer[][];
	ourWalletInputIndices: number[];
	/**
	 * Direct funding (issue #592): the tx-input indices among
	 * ourWalletInputIndices whose inputs belong to a THIRD PARTY. Their
	 * parallel ourWalletWitnesses slots hold empty placeholders until the
	 * owner's witness arrives via provideSpliceExternalWitness; the release
	 * predicate treats an unfilled slot as a hole, and our tx_signatures never
	 * leaves with one. Durable so the wait survives disconnect and restart.
	 * Absent on records without external inputs.
	 */
	externalInputIndices?: number[];
	/**
	 * The complete prevout set of the negotiated splice tx (scriptPubkey and
	 * value per input, in tx-input order, the shared funding input included).
	 * The interactive-tx prev_txs die with the process, and peer witness
	 * validation needs the set after a restart: BIP 143 sighashes commit to
	 * the spent input's value, BIP 341 sighashes to every input's script and
	 * value. Empty on records persisted before this field existed, in which
	 * case the cryptographic witness checks are skipped after a restart.
	 */
	inputPrevouts: Array<{ script: Buffer; valueSats: bigint }>;
	/** Peer's signature on OUR spliced commitment (adopted at completeSplice). */
	remoteCommitmentSig: Buffer | null;
	/**
	 * Peer's second-level HTLC signatures on OUR spliced commitment, parallel
	 * to remoteCommitmentSig. Present when committed HTLCs ride through the
	 * splice (S-2.M8); absent/empty for an HTLC-free splice.
	 */
	remoteHtlcSignatures?: Buffer[];
	/**
	 * The committed commitment feerate that remoteCommitmentSig was produced
	 * at. force-close rebuilds the spliced commitment at THIS rate, not a
	 * feerate that may have been staged (update_fee) but not yet covered by the
	 * adopted signature.
	 */
	remoteCommitmentSigFeeratePerKw?: number;
	/**
	 * Lease blockheight covered by remoteCommitmentSig, captured with it for
	 * the same reason as the feerate: force-close reconstruction must never
	 * derive a signed commitment's parameters from mutable current state.
	 */
	remoteCommitmentSigLeaseBlockheight?: number;
	sentTxSignatures: boolean;
	receivedTxSignatures: boolean;
	localSpliceLocked: boolean;
	remoteSpliceLocked: boolean;
	/** Splice tx reached depth while we could not send splice_locked (disconnected). */
	confirmed: boolean;
	/**
	 * Issue #764: the block height the splice transaction was first seen in,
	 * whatever its depth. A separate fact from `confirmed`, which means the
	 * lock depth: from the moment the splice is mined the pre-splice funding
	 * output is spent, so a force close must be planned against the new one,
	 * while `splice_locked` still waits for the depth. Cleared if a reorg
	 * takes the confirmation back.
	 */
	confirmedHeight?: number;
	/**
	 * Issue #760: confirmations this splice must reach before we send
	 * splice_locked, whatever the channel type. Set when the splice carries an
	 * input this node does not vouch for (a stranger's direct funding into a
	 * zero-conf channel); absent means the channel type decides, as before.
	 */
	lockAtDepth?: number;
	/**
	 * Issue #760: an input of this splice was spent by another transaction,
	 * confirmed SPLICE_CONFLICT_DEPTH deep while the splice is not on chain,
	 * so the splice can never confirm. `txid` is the competing spend (display
	 * byte order), `inputIndex` the splice input it took, `height` where it
	 * confirmed. `revertRequestedAt` is when SPLICE_CONFLICT last left for
	 * the peer; the request is re-sent until the peer agrees and both sides
	 * revert to the pre-splice funding. Durable: the verdict must survive a
	 * restart, since the chain will not un-say it.
	 */
	conflict?: {
		txid: string;
		height: number;
		inputIndex: number;
		revertRequestedAt?: number;
	};
}

/**
 * A v2 (dual-funded) open past its point of no return: our initial
 * commitment_signed has left (or is owed against the peer's persisted one), so
 * BOLT 2 obliges us to remember the funding transaction and resume the
 * signature exchange on reconnect via channel_reestablish.next_funding.
 * Everything needed to resume after a disconnect or a restart without the
 * live interactive-tx builder or the wallet's signWitness closures. Taproot
 * never appears here: taproot v2 opens fail closed before any signature.
 */
export interface IV2InFlight {
	/** Funding txid in tx.getHash() internal byte order. */
	fundingTxid: Buffer;
	fundingOutputIndex: number;
	/**
	 * The negotiated funding tx: our wallet witnesses applied from creation
	 * (signed at record time, while the closures are live), the peer's added
	 * when its tx_signatures verify; broadcastable when fullySigned.
	 */
	fundingTxHex: string;
	/** Both tx_signatures applied → safe to (re)broadcast. */
	fullySigned: boolean;
	isInitiator: boolean;
	/** Contribution split; the RBF 25/24 feerate floor derives from the rate. */
	localContributionSats: bigint;
	remoteContributionSats: bigint;
	fundingFeeratePerkw: number;
	/**
	 * BOLT 2 tx_signatures ordering (lower total input value first, node-id
	 * tie-break), captured from the LIVE builder at record creation — the
	 * restored session has no builder to recompute it from.
	 */
	weSignFirst: boolean;
	/** Our wallet-input witnesses, parallel to ourWalletInputIndices (empty for a zero-contribution side). */
	ourWitnesses: Buffer[][];
	ourWalletInputIndices: number[];
	/**
	 * Direct funding (issue #554): the tx-input indices among
	 * ourWalletInputIndices whose inputs belong to a THIRD PARTY. Their
	 * parallel ourWitnesses slots hold empty placeholders until the owner's
	 * witness arrives via provideV2ExternalWitness; the release predicate
	 * treats an unfilled slot as a hole, and our tx_signatures never leaves
	 * with one. Durable so the wait survives disconnect and restart, and
	 * per-attempt by construction (each RBF attempt records itself fresh, so
	 * a witness signed over a superseded attempt can never release). Absent
	 * on records without external inputs.
	 */
	externalInputIndices?: number[];
	/**
	 * The complete prevout set of the negotiated funding tx (scriptPubkey and
	 * value per input, in tx-input order). The interactive-tx prev_txs die
	 * with the process, and witness validation needs the set after a restart:
	 * BIP 143 sighashes commit to the spent input's value, BIP 341 sighashes
	 * to every input's script and value.
	 */
	inputPrevouts: Array<{ script: Buffer; valueSats: bigint }>;
	/** Peer's verified signature over OUR commitment #0; doubles as the received-commitment marker. */
	remoteCommitmentSig: Buffer | null;
	sentTxSignatures: boolean;
	receivedTxSignatures: boolean;
	/**
	 * The funding tx reached depth while the channel could not consume the
	 * confirmation (disconnected or mid-exchange). The chain watcher's depth
	 * callback is one-shot, so this survives for the exchange completion or
	 * the next reestablish to flush channel_ready (mirrors the splice
	 * record's `confirmed`).
	 */
	confirmed: boolean;
	/** RBF attempt ordinal this record belongs to (0 = original negotiation). */
	rbfAttempt: number;
	/**
	 * The channel-state values THIS attempt's commitment #0 was built at,
	 * restored whenever the record becomes the active attempt again (rollback,
	 * adoption, restart). BOLT 2 lets a peer change its
	 * funding_output_contribution per RBF attempt, so capacity, both balances
	 * and the capacity-derived remote reserve are per-attempt: reactivating an
	 * attempt without them would rebuild its commitment at another attempt's
	 * amounts, and the stored peer signature would not cover it.
	 *
	 * The first four are written together or not at all
	 * (`fundingSatoshis !== undefined` marks that set as present). Optional
	 * because rows persisted before contribution changes existed have none, and
	 * those attempts all shared one set of values by construction, so live state
	 * is already theirs.
	 *
	 * localChannelReserveSatoshis (the reserve we ENFORCE on the peer) is
	 * optional INDEPENDENTLY of that marker: rows written by the version that
	 * introduced the group carry the first four and not this one, since the v2
	 * open path did not derive it yet. It must therefore be read through
	 * Channel._v2RecordReserves, which re-derives it from the attempt's own
	 * capacity, never off the presence marker.
	 */
	fundingSatoshis?: bigint;
	localBalanceMsat?: bigint;
	remoteBalanceMsat?: bigint;
	remoteChannelReserveSatoshis?: bigint;
	localChannelReserveSatoshis?: bigint;
}

/**
 * The peer's forwarding policy for the peer-to-us direction of a channel,
 * from a signature-verified channel_update the peer sent us directly.
 * Primarily for PRIVATE channels, whose updates never enter the public graph.
 */
export interface IRemoteForwardingPolicy {
	feeBaseMsat: number;
	feeProportionalMillionths: number;
	cltvExpiryDelta: number;
	htlcMinimumMsat: bigint;
	htlcMaximumMsat: bigint | null;
	/** channel_update timestamp: only newer updates replace the stored policy. */
	timestamp: number;
}

/**
 * A local update_add_htlc abandoned by the reestablish rollback on a channel
 * whose restore could not prove its recency (issue #469).
 *
 * Never covered by a signature of ours, so it is in neither commitment and can
 * be forgotten locally without desyncing anything. But whatever put it there -
 * a forward's incoming leg, an outgoing payment attempt - still believes it is
 * in flight, and has to be told.
 */
export interface IAbandonedLocalAdd {
	htlcId: bigint;
	paymentHash: Buffer;
	amountMsat: bigint;
}

/** Why a channel is durably waiting for the PEER's force close (5.6). */
export type RecoveryCloseReason =
	| 'local-data-loss'
	| 'state-uncertain'
	| 'restore-unproven'
	| 'reestablish-unproven'
	| 'reestablish-secret-missing';

/**
 * Why WE closed (or are closing) the channel. 'user' means an API-initiated
 * close or force-close; the code values are the automatic close triggers,
 * matching the node:error codes they emit. Never set for a close initiated by
 * the peer or observed only on chain.
 */
export type ChannelCloseReason =
	| 'user'
	| 'REESTABLISH_TIMEOUT_FORCE_CLOSED'
	| 'ERRORED_TIMEOUT_FORCE_CLOSED'
	| 'STUCK_CHANNEL_FORCE_CLOSED'
	| 'CHANNEL_FAILED_FORCE_CLOSED'
	| 'HTLC_CLAIM_FORCE_CLOSE'
	| 'FORWARD_TIMEOUT_FORCE_CLOSE'
	| 'HTLC_EXPIRY_FORCE_CLOSE';

/**
 * Our commitment on the funding an adopted zero-conf splice spent (issue
 * #2248), kept on the splice's `unconfirmedSpliceTxs` entry from the
 * adoption until the chain takes the splice.
 *
 * A zero-conf channel adopts a splice at tx_signatures, and the adoption
 * replaces the peer's signature over our commitment on the earlier funding
 * with its signature over the commitment on the splice's own output. Should
 * a competing spend of one of the splice's inputs confirm, the splice can
 * never be mined, and our commitment on the earlier funding, at the
 * adoption's number and while no secret past it has left, is the one
 * unilateral exit the channel has. This keeps what that commitment needs
 * and the adopted state no longer holds; the HTLC set, the commitment
 * number and every other key are the live channel's (previousFundingView).
 */
export interface ISplicePreviousFunding {
	/** The earlier funding outpoint (txid internal byte order). */
	fundingTxid: Buffer;
	fundingOutputIndex: number;
	fundingSatoshis: bigint;
	/**
	 * The peer's funding key on the earlier funding. A peer may send a fresh
	 * one in each splice (CLN and LDK do); ours never changes.
	 */
	remoteFundingPubkey: Buffer;
	/**
	 * The earlier funding's balance minus the adopted one's, signed, never an
	 * absolute balance: an add sent after the adoption leaves
	 * `localBalanceMsat` on both fundings alike, so live plus offset stays
	 * right where an absolute figure would count the add twice.
	 */
	localOffsetMsat: bigint;
	remoteOffsetMsat: bigint;
	/**
	 * The peer's signatures over our commitment on the earlier funding at
	 * `localCommitmentNumber`. The commitment_signed that moves the channel
	 * past that number deletes both, in the write its revoke_and_ack waits on:
	 * the secret then sent revokes that commitment on every funding.
	 */
	remoteCommitmentSignature?: Buffer;
	remoteHtlcSignatures?: Buffer[];
	/**
	 * The feerate and lease height those signatures cover, as recorded where
	 * the commitment_signed carrying them was verified. The adopted values
	 * come from the splice-side record and fall back to the live fee state
	 * when it carries none, so they are kept here rather than assumed equal.
	 * Absent on a row that never recorded them; the view then reads live.
	 */
	lastSignedCommitFeeratePerKw?: number;
	lastSignedCommitLeaseBlockheight?: number;
	/** Our commitment number at the adoption. Kept after the signatures go. */
	localCommitmentNumber: bigint;
}

/**
 * A confirmed competing spend of one of an adopted zero-conf splice's inputs
 * (issue #2248), recorded on the splice's `unconfirmedSpliceTxs` entry once
 * it is SPLICE_CONFLICT_DEPTH deep. The splice can then never be mined, nor
 * can any commitment on its output, so the channel is held: the entry and
 * every later one are no longer rebroadcast, and the record stays until the
 * chain shows the splice, in the mempool or in a block, or the funding watch
 * reports it confirmed. Only the node's own chain reads write or clear it.
 */
export interface IAdoptedSpliceConflict {
	/** The competing spend, display byte order. */
	txid: string;
	/** The splice input it spends. */
	inputIndex: number;
	/** The height of the block holding it. */
	height: number;
	/** When this node recorded it (ms since the epoch). */
	at: number;
}

export interface IChannelState {
	/** Identity */
	channelId: Buffer | null;
	temporaryChannelId: Buffer;
	role: ChannelRole;
	state: ChannelState;

	/** Funding */
	/**
	 * Asset channels only: the asset commitment root the 2-of-2 taproot
	 * funding key commits to. Absent on every other channel, where the
	 * funding key has no script path.
	 */
	fundingTaprootMerkleRoot?: Buffer;
	/**
	 * Asset channels only: the asset state, journaled with the Bitcoin
	 * commitment and revocation state in the same row. Its presence is what
	 * makes a channel an asset channel.
	 */
	auxiliaryState?: IChannelAuxiliaryState;
	/** Runtime only, never stored: the provider, reattached on every restore. */
	auxiliaryProvider?: IChannelAuxiliaryProvider;
	/**
	 * Runtime only, never stored: the provider's last answer for a commitment
	 * of each side, with a digest of everything it was asked. The same
	 * commitment asked about again gets the same answer without a second
	 * call, so the view a signature was made or verified against is the view
	 * that is stored. See applyAuxiliaryCommitment.
	 */
	auxiliaryAnswers?: Map<
		'local' | 'remote',
		{ asked: string; answer: IAuxiliaryCommitmentData }
	>;
	/**
	 * Asset channels only: the custom records of the last commitment_signed
	 * sent, so a retransmission carries the same asset signatures.
	 */
	lastSentAuxiliaryRecords?: ReadonlyMap<bigint, Buffer>;
	fundingSatoshis: bigint;
	pushMsat: bigint;
	fundingTxid: Buffer | null;
	/**
	 * The exact signed funding transaction, retained while it is unconfirmed:
	 * for a v1 open while this node is the funder, and for a completed v2
	 * (dual-funded) open on every role, staged when both tx_signatures have
	 * been applied (`_recordV2FullySigned`).
	 *
	 * It lives HERE, in journaled channel state, rather than only in the node's
	 * generic metadata, because a guardian restore has to be able to discharge
	 * the obligation it restores. The frame that records funding_signed proves
	 * the broadcast is owed; without the bytes beside it there is nothing to
	 * broadcast, and the transaction cannot be rebuilt from the txid: the
	 * inputs, ordering, change, locktime and signatures are all part of the
	 * transaction that created the outpoint both commitment signatures refer
	 * to, so any reconstruction would be a different channel.
	 *
	 * It proves the payload EXISTS. It does not authorize a broadcast: a
	 * restored process still mints a fresh quorum authorization (5.8).
	 */
	pendingFundingTxHex?: string;
	/**
	 * The transaction that created the CURRENT funding outpoint, complete with
	 * witnesses, kept for the channel's life (issue #1922, step 5a). Unlike
	 * `pendingFundingTxHex` it carries no obligation: nothing broadcasts it
	 * and nothing retires it at confirmation. Set when the funding is built
	 * (v1 funder) or fully signed (v2, both roles), replaced when a splice is
	 * adopted; absent on a v1 fundee, on channels from before the field
	 * existed and on a force-close adoption whose splice record lacked the
	 * peer's witnesses. `LightningNode.getFundingTxHex` fills those from the
	 * chain. A composite splice spends another channel's funding as an
	 * ordinary input, and `tx_add_input` needs the whole previous
	 * transaction, which a txid cannot reproduce.
	 */
	fundingTxHex?: string;
	/**
	 * Block height at which the funding transaction was FIRST observed absent
	 * from mempool and chain, or unset while it is present.
	 *
	 * BOLT 2 lets a non-funding node forget a channel only after 2016 blocks,
	 * because forgetting sooner forces the funder to close and reopen one that
	 * was perfectly good. Journaled so the clock survives a restart and a
	 * guardian restore rather than starting again from zero each time.
	 */
	fundingMissingSinceHeight?: number;
	/**
	 * The chain cannot account for this channel's funding: neither mempool nor
	 * chain has it, and this node has no answer left to give (it is the fundee,
	 * or a funder whose retained payload is gone, or a funder whose rebroadcast
	 * was rejected). While set the channel is QUARANTINED and takes no NEW
	 * HTLCs; every existing one still settles and fails off chain.
	 *
	 * Layered over the 2016-block clock above, never a substitute for it. The
	 * clock answers "may this channel be forgotten"; this answers the different
	 * question of whether we may keep writing new obligations against a funding
	 * output nothing has seen. Reversible in both directions: the funding
	 * reappearing lifts it, from the watcher's funding:recovered event and from
	 * the per-block presence poll alike.
	 *
	 * MUST persist. Held only in memory a restart silently lifts the
	 * quarantine and the channel takes new HTLCs again until the next absence
	 * re-raises it. Failing closed across a restart is safe here precisely
	 * because the poll is a lift path: a funding that is actually there clears
	 * the flag on the first block after the watch re-arms.
	 */
	fundingUnaccounted?: boolean;
	fundingOutputIndex: number;
	minimumDepth: number;

	/** Local config and basepoints */
	localConfig: IChannelConfig;
	localBasepoints: IChannelBasepoints;
	localPerCommitmentSeed: Buffer;

	/** Remote config and basepoints */
	remoteConfig: IChannelConfig;
	remoteBasepoints: IChannelBasepoints | null;

	/** Commitment tracking */
	localCommitmentNumber: bigint;
	remoteCommitmentNumber: bigint;

	/**
	 * How many revoke_and_ack messages we have RECEIVED from the peer — i.e.
	 * the index of the next remote commitment we expect the peer to revoke.
	 * remoteCommitmentNumber counts commitments we have SIGNED; while a
	 * commitment_signed of ours is in flight (unrevoked) the two differ by one.
	 * The shachain insertion index and channel_reestablish's
	 * next_revocation_number MUST come from this counter, not the sign counter:
	 * deriving them from remoteCommitmentNumber desynced the channel whenever a
	 * signature was outstanding ("Invalid per-commitment secret" locally, "bad
	 * future last_local_per_commit_secret" at CLN). Optional for backward
	 * compatibility with states persisted before it existed (see the accessors
	 * in Channel for the legacy defaults).
	 */
	remoteRevocationNumber?: bigint;

	/**
	 * BOLT 2: true when we have pending updates (HTLC add/fulfill/fail or fee
	 * change) that have not yet been committed to the remote via a
	 * commitment_signed we sent. Set when an update is added/received, cleared
	 * when we sign a commitment. Gates whether we send commitment_signed, so we
	 * never re-commit an unchanged state (which would loop and use stale
	 * per-commitment points). Optional for backward compatibility with channel
	 * states created before this field existed (treated as false).
	 */
	needsCommitment?: boolean;

	/**
	 * A proposed-but-not-yet-committed commitment feerate (the opener's fee, set
	 * via update_fee). Held separately from localConfig/remoteConfig.feeratePerKw
	 * (the last *committed* feerate) so an interrupted fee-update round can be
	 * rolled back on channel_reestablish instead of permanently desyncing the
	 * commitment transactions. Applied to the committed config once the round
	 * finalizes; cleared (rolled back) on reestablish if still uncommitted.
	 */
	pendingFeeratePerKw?: number;

	/**
	 * Two-phase update_fee tracking (BOLT 2: an update takes effect on a
	 * commitment only once that commitment round covers it — mirroring CLN's
	 * per-side fee state machine):
	 *
	 * pendingFeerateSignable (acceptor only): the staged REMOTE update_fee has
	 * been committed to OUR local commitment (we verified the opener's covering
	 * commitment_signed and revoked). Only from this point may the new rate be
	 * baked into commitments WE sign — the opener builds its own commitment at
	 * the old rate until it has received our revoke_and_ack, so signing at the
	 * new rate any earlier produces a bad signature at the opener.
	 *
	 * pendingFeerateCommitted (both roles): we have SIGNED a commitment at the
	 * staged rate; the peer's next revoke_and_ack finalizes the round and
	 * promotes the staged rate to the committed config. Promoting on just any
	 * revoke_and_ack (the previous behavior) committed the rate prematurely
	 * when the update_fee interleaved with an unrelated round.
	 */
	pendingFeerateSignable?: boolean;
	pendingFeerateCommitted?: boolean;
	/**
	 * Our fee update was revoked by the peer, whose answering commitment_signed
	 * is still owed. Kept separately from the fee value so an unchanged rate
	 * still completes its round before cooperative close. Absent on older rows.
	 */
	awaitingLocalFeeCommitment?: boolean;

	/**
	 * The feerate baked into OUR current local commitment — the exact rate the
	 * stored remoteCommitmentSignature was verified against. forceClose MUST
	 * rebuild the local commitment at this rate: during a fee-update round the
	 * committed configs (and pendingFeeratePerKw) can describe a different rate
	 * than the one our latest signed commitment actually uses, and rebuilding
	 * at any other rate changes the sighash and invalidates the stored
	 * signature, leaving the channel with no unilateral exit. Set atomically
	 * wherever remoteCommitmentSignature is adopted; persisted alongside it.
	 */
	lastSignedCommitFeeratePerKw?: number;

	/** Balance tracking (in millisatoshis) */
	localBalanceMsat: bigint;
	remoteBalanceMsat: bigint;

	/** Per-commitment secrets */
	shaChainStore: ShaChainStore;

	/** Remote's current per-commitment point (for building their commitment) */
	remoteCurrentPerCommitmentPoint: Buffer | null;
	/** Remote's next per-commitment point */
	remoteNextPerCommitmentPoint: Buffer | null;

	/** HTLC tracking */
	localHtlcCounter: bigint;
	htlcs: Map<string, IHtlcEntry>;

	/**
	 * RECEIVED HTLCs we fulfilled or failed that have left `htlcs`, while the
	 * local commitment the stored remote signature covers still carries their
	 * outputs.
	 *
	 * The peer's revoke_and_ack for our removal settles it everywhere but
	 * there: the entry is deleted and the balance moves, and the commitment we
	 * hold, the only one we can broadcast, stays the one the peer signed
	 * before the removal until its next commitment_signed replaces it. Until
	 * then the force-close rebuild (buildLocalCommitment signedLocal=true) and
	 * the classification of our own commitment read the entries kept here, so
	 * that what we broadcast is what the signature covers and the output is
	 * claimed with the preimage and the stored HTLC signature.
	 *
	 * Written by handleRevokeAndAck, cleared by the next commitment_signed we
	 * accept, and narrowed by a force close to the entries the stored
	 * signature turned out to cover. Besides those two readers only the
	 * node's claim backstop looks here, to close ahead of a fulfilled entry's
	 * expiry: balances, the commitments being signed or verified and the
	 * peer's commitment are all past the removal already. Optional: absent
	 * means none.
	 */
	signedLocalRemovals?: IHtlcEntry[];

	/**
	 * Issue #2098, step 5: the ends of the legs of forwards with an asset leg
	 * that left this channel, or were never offered for an HTLC that came in
	 * on it, kept until the host's onForwardLegResolved has taken them, after
	 * a restart too. Keyed by `incoming:<HTLC id>`, `outgoing:<HTLC id>` or
	 * `never-offered:<incoming HTLC id>`. Optional: absent means none, so a
	 * row outside such a forward is byte for byte what it was. A build that
	 * does not know the field drops it.
	 */
	forwardLegEnds?: Map<string, IAuxiliaryForwardLegResolution>;

	/**
	 * Per-remote-commitment HTLC snapshots, keyed by remote commitment number.
	 * Records which HTLCs were present in each remote commitment we signed, so
	 * that if the counterparty broadcasts a REVOKED commitment whose HTLCs have
	 * since settled and been removed from `htlcs`, the justice/penalty transaction
	 * can still reconstruct and sweep those HTLC outputs. Without it, a cheater
	 * reclaims formerly-in-flight HTLC value the penalty was meant to confiscate.
	 * Commitments without HTLCs have no entry. Storage keeps these outside the
	 * channel row and a save writes only new ones (see htlc-snapshots.ts).
	 */
	revokedHtlcSnapshots?: Map<string, IHtlcSnapshotEntry[]>;
	/** Sticky once a concurrent book is adopted, including after retirement. */
	compactHtlcHistory?: true;

	/**
	 * Watchtower: the remote commitment transactions we signed that the peer
	 * has not revoked yet, keyed by the per-commitment point (hex) each uses.
	 * The revoke_and_ack that reveals a point's secret is when the tower
	 * needs that exact tx, which may be after a restart, so this persists.
	 * While a splice is pending a point is signed over both funding outputs,
	 * so it holds one tx for each.
	 */
	watchtowerRemoteCommitmentTxs?: Map<string, Buffer[]>;

	/**
	 * Watchtower: revoked peer commitments whose tower hand-off failed, each
	 * with the secret that revoked it. Retried on the next revoke_and_ack and
	 * on restore; until one succeeds this is the only copy.
	 */
	watchtowerBackupsOwed?: Array<{ perCommitmentSecret: Buffer; tx: Buffer }>;

	/** Cached remote signature on our latest commitment */
	remoteCommitmentSignature: Buffer | null;
	remoteHtlcSignatures: Buffer[];

	/** Commitment format recorded for a final Bitcoin channel. Absent on legacy channels. */
	readonly commitmentProfile?: 'simple-taproot-final';

	/** Negotiated channel type (feature bitmap) */
	channelType: Buffer | null;

	/** Flags */
	localChannelReady: boolean;
	remoteChannelReady: boolean;
	/**
	 * The row is CONDEMNED: its durable deletion was decided but failed, so
	 * the intent rides the row itself (no separate store whose read can
	 * fail). Startup deletes a condemned row instead of restoring it.
	 */
	condemned?: boolean;
	localShutdownScript: Buffer | null;
	remoteShutdownScript: Buffer | null;

	/** Reestablish: cached last sent commitment_signed for retransmission */
	lastSentCommitmentSigned: Buffer | null;
	/**
	 * Reestablish (option_taproot): cached 98-byte partial_signature_with_nonce
	 * (32-byte MuSig2 partial || 66-byte public nonce) from the last sent
	 * commitment_signed. Replayed verbatim on retransmit — the bytes are
	 * identical to the original message, so the already-used nonce is not reused
	 * to sign anything new.
	 */
	lastSentPartialSignatureWithNonce: Buffer | null;
	/** Reestablish: cached HTLC sigs for retransmission */
	lastSentHtlcSignatures: Buffer[];
	/** Reestablish: cached revoke_and_ack secret for retransmission */
	lastSentRevokeSecret: Buffer | null;
	/** Reestablish: cached revoke_and_ack next point for retransmission */
	lastSentRevokeNextPoint: Buffer | null;
	/**
	 * Reestablish (BOLT 2): true when the most recently sent of
	 * {revoke_and_ack, commitment_signed} was the revoke_and_ack. When the
	 * peer missed BOTH, they MUST be retransmitted in their original relative
	 * order (a crossed commitment round otherwise desyncs and force-closes);
	 * this records which came last. Null until either has been sent.
	 */
	lastSentWasRevoke: boolean | null;
	/**
	 * Reestablish (BOLT 2): raw outgoing update messages (update_add_htlc /
	 * update_fulfill_htlc / update_fail_htlc) the peer has NOT yet
	 * acknowledged with a revoke_and_ack. On reconnection the peer may have
	 * lost any of these (a receiver forgets uncommitted updates; a crashed
	 * receiver restores a state that predates them), so they MUST be
	 * retransmitted. Entries up to pendingLocalUpdatesSignedCount were
	 * covered by our last sent commitment_signed and are dropped when the
	 * peer's revoke_and_ack arrives; later entries belong to the next round
	 * and remain queued. A retransmitted commitment_signed goes out behind
	 * the entries it covers and ahead of the later ones (issue #1300). A peer
	 * that already holds that signature holds the entries it covers, so those
	 * are not retransmitted to it.
	 */
	pendingLocalUpdates: Array<{ type: number; payload: Buffer }>;
	/** How many pendingLocalUpdates our last sent commitment_signed covers. */
	pendingLocalUpdatesSignedCount: number;
	/** Reestablish: saved state before AWAITING_REESTABLISH */
	preReestablishState: ChannelState | null;

	/** Closing: our last proposed closing fee */
	lastProposedClosingFeeSat: bigint | null;
	/** Closing: minimum acceptable fee */
	closingFeeMin: bigint | null;
	/** Closing: maximum acceptable fee */
	closingFeeMax: bigint | null;
	/** Closing: their last closing fee proposal */
	theirLastClosingFeeSat: bigint | null;

	/**
	 * Closing (option_simple_close): negotiation path chosen for this closing
	 * session. Stamped by the manager from the init-feature intersection when
	 * shutdown starts; re-evaluated on reestablish. Null/absent = legacy
	 * closing_signed. Optional for backward compatibility with pre-simple-close
	 * state literals (same pattern as needsCommitment).
	 */
	simpleClose?: boolean | null;
	/**
	 * Closing (option_simple_close): the closing_complete we last sent, kept to
	 * validate the closing_sig echo, rebuild the exact tx for broadcast, and
	 * enforce RBF fee monotonicity. Cleared when negotiation restarts.
	 */
	lastLocalClosingComplete?: {
		feeSatoshis: bigint;
		locktime: number;
		closerScript: Buffer;
		closeeScript: Buffer;
		/** ClosingSigVariant values we signed and sent (1 or 2 entries). */
		sentVariants: number[];
	} | null;
	/**
	 * Closing (option_simple_close): spec forbids re-sending closing_complete
	 * until the previous one was answered with closing_sig. Reset on reconnect
	 * (negotiation restarts per spec) — intentionally NOT persisted.
	 */
	awaitingClosingSig?: boolean;

	/**
	 * Channel announcement: SCID (set at 6 confirmations). This and the two
	 * aliases are written only through Channel._setScid, which is what keeps
	 * ChannelManager.getChannelsByScid current.
	 */
	shortChannelId: Buffer | null;
	/** Channel announcement: funding confirmation block height */
	fundingConfirmationHeight: number;
	/** Block height when funding tx was broadcast (for stuck detection) */
	fundingBroadcastHeight: number;
	/** Channel announcement: funding tx index in block */
	fundingTxIndex: number;
	/** Channel announcement: whether we sent our announcement sigs */
	announcementSigsSent: boolean;
	/** Channel announcement: whether we received peer's announcement sigs */
	announcementSigsReceived: boolean;
	/** Channel announcement: peer's node signature */
	remoteAnnouncementNodeSig: Buffer | null;
	/** Channel announcement: peer's bitcoin signature */
	remoteAnnouncementBitcoinSig: Buffer | null;
	/** Channel announcement: our node signature (stored for when remote sigs arrive later) */
	localAnnouncementNodeSig: Buffer | null;
	/** Channel announcement: our bitcoin signature */
	localAnnouncementBitcoinSig: Buffer | null;
	/** Channel announcement: whether to announce (from open_channel channelFlags bit 0) */
	announceChannel: boolean;

	/** SCID alias for private channels */
	scidAlias: Buffer | null;
	/** Remote's SCID alias (from their channel_ready TLV) */
	remoteScidAlias: Buffer | null;
	/**
	 * The peer's forwarding policy for the peer-to-us direction of THIS
	 * channel, learned from a signature-verified channel_update the peer sent
	 * us directly. For PRIVATE channels this is the only source of the peer's
	 * real fees/CLTV: the graph drops updates without a prior announcement, so
	 * BOLT 11 route hints and blinded-path payment_relay would otherwise
	 * advertise OUR defaults as the peer's policy and payments would fail with
	 * fee_insufficient / incorrect_cltv_expiry whenever they differ.
	 */
	remoteForwardingPolicy?: IRemoteForwardingPolicy | null;

	/** Zero-conf: channel is enabled before funding confirms */
	zeroConfEnabled: boolean;
	/** Zero-conf: peer is trusted for zero-conf */
	trustedPeer: boolean;

	/** Quiescence state */
	quiescenceState: string;
	/** Whether we initiated quiescence */
	quiescenceInitiator: boolean;

	/** Splice: funding txid for the pending splice */
	spliceFundingTxid: Buffer | null;
	/** Splice: funding output index for the pending splice */
	spliceFundingOutputIndex: number;
	/** Splice: state before splicing (to restore on abort) */
	preSpliceState: ChannelState | null;
	/**
	 * Funding outpoints a splice has superseded but whose spend must still be
	 * watched, with the splice transaction that is expected to spend each one
	 * (issue #479).
	 *
	 * The channel's own funding watch moves to the new outpoint as soon as the
	 * splice transaction is broadcast, so from then until that transaction is
	 * irrevocably confirmed the old outpoint has no watch of its own, and a
	 * peer that evicts a low-feerate splice from the mempool can spend it with
	 * a revoked pre-splice commitment. `spliceInFlight` used to be the only
	 * record a restart could rebuild that watch from, and it is not enough:
	 * completeSplice clears it when splice_locked is sent, which on a
	 * zero-conf channel happens in the same action batch as the broadcast, so
	 * a restart before the splice confirmed came back blind to exactly the
	 * attack the watch exists for.
	 *
	 * Each entry carries the outpoint's OWN scriptPubkey, which is the whole
	 * point of recording it rather than recomputing one: a splice may rotate
	 * the peer's funding pubkey (`ISpliceInFlight.remoteFundingPubkey`, and
	 * CLN does this), so the channel's current funding script can hash to
	 * something the superseded output never paid, and a watch armed from it
	 * subscribes to the wrong script and never sees the breach.
	 *
	 * Written by the channel in the SAME batch that authorizes the splice
	 * broadcast, before completeSplice adopts the new funding, so the values
	 * are the pre-splice ones and the record is on disk before the transaction
	 * that supersedes the outpoint can reach the network.
	 *
	 * Display-order hex, because these are consumed verbatim by ChainWatcher,
	 * which speaks the byte order Electrum reports. Entries are removed when
	 * the watcher reports the outpoint's expected spend irrevocably confirmed,
	 * so the list is empty on a channel with no splice history in flight.
	 */
	preSpliceSpendWatches?: Array<{
		txid: string;
		outputIndex: number;
		script: string;
		spliceTxid: string;
	}>;
	/**
	 * Splice: in-flight splice past the point of no return (we sent
	 * tx_signatures, or the mid-splice commitment round completed). Must survive
	 * disconnect AND restart — the splice tx may confirm at any time. Optional
	 * for backward compatibility with states created before this field existed
	 * (treated as null).
	 */
	spliceInFlight?: ISpliceInFlight | null;
	/**
	 * Set once a splice has been adopted (completeSplice), never cleared: the
	 * channel's funding has moved at least once. The funder-fee guard (issue
	 * #1020) reads it for eclair's climb-out branch: on a channel that has
	 * been spliced, with fewer than 5 HTLCs in the map, eclair offers an add
	 * while the funder's balance exceeds the fee, reserve or not, so that a
	 * funder a splice-out left short of its reserve can climb back out.
	 * Persisted.
	 */
	hasBeenSpliced?: boolean;
	/**
	 * Every funding txid this channel ran on before fundingTxid, oldest first
	 * (internal byte order), one entry per adopted splice (issue #1060). A
	 * wallet whose own deposit is the on-chain side of a splice matches that
	 * transaction against the channel's fundings; once the channel has moved
	 * on, the spent funding is only known here. Persisted; absent on rows
	 * written before the field existed and on a never-spliced channel.
	 */
	previousFundingTxids?: Buffer[];
	/**
	 * Every funding txid this channel has locked, oldest first (internal byte
	 * order), no duplicates (issue #1899): the open's funding once both
	 * channel_ready messages have crossed, and each splice's funding once both
	 * splice_locked messages have. A force close that adopts a confirmed
	 * splice locks nothing and adds nothing. Kept through close, so a client
	 * can still tell that a funding locked after the channel is gone or while
	 * its peer is away. Persisted; absent on a channel that has locked
	 * nothing yet, and on rows written before the field existed until the
	 * restore backfill (Channel.backfillLockedFundingTxids) seeds what the row
	 * proves.
	 */
	lockedFundingTxids?: Buffer[];
	/**
	 * Issue #764: the splice (txid in internal byte order) that the commitment
	 * this FORCE_CLOSED channel broadcast spends, when the chain had that
	 * splice but it had not reached its lock depth. The channel itself was NOT
	 * moved onto that funding - a one-confirmation splice can still be reorged
	 * out - so this is the only record of which of the two fundings the close
	 * on the network belongs to, and it is what tells a retraction that a
	 * re-drive on the pre-splice funding is owed.
	 *
	 * Written by every force-close plan the channel applies, so a re-drive that
	 * goes back to the old funding or forward to a real adoption clears it.
	 */
	closeSpendsSpliceTxid?: Buffer | null;
	/**
	 * The funding txid (internal byte order) that the commitment this channel
	 * last broadcast spends, written by every force-close plan it applies
	 * (issue #1523). On a v2 open the confirmed in-flight record cannot say
	 * this: it is stamped for the current attempt confirming as well as for a
	 * superseded attempt the channel adopted, and only the second leaves the
	 * close on the network spending a funding that will never exist. Absent on
	 * rows written before the field and on channels that never broadcast a
	 * close of their own. Persisted.
	 */
	closeSpendsFundingTxid?: Buffer;
	/**
	 * Splice txs this node fully signed that the chain has not been seen to
	 * take (issue #756). A zero-conf channel locks, and so adopts, a splice
	 * right after tx_signatures, and `spliceInFlight` dies with the adoption;
	 * the BOLT 2 obligation to (re)broadcast the transaction does not. The
	 * adoption appends here and the funding watch's confirmation removes.
	 * `txid` is internal byte order. Optional for rows written before the
	 * field existed (treated as empty). `previous` is what the adoption
	 * retired (issue #2248), absent on entries adopted before it was kept.
	 * `conflict` is the confirmed competing spend that made the splice
	 * unminable (issue #2248): the entry, and every later one, is then held
	 * and no longer rebroadcast, until the chain shows the splice.
	 */
	unconfirmedSpliceTxs?: Array<{
		txid: Buffer;
		txHex: string;
		previous?: ISplicePreviousFunding;
		conflict?: IAdoptedSpliceConflict;
	}>;
	/**
	 * Splices this channel reverted because an input was spent elsewhere and
	 * the spend confirmed SPLICE_CONFLICT_DEPTH deep (issue #760), newest
	 * last, bounded to the last 8. Txids in display byte order.
	 *
	 * Two reasons it is durable. Liveness: a peer whose SPLICE_CONFLICT or
	 * our SPLICE_CONFLICT_ACK was lost asks again after our restart, and a
	 * node that had forgotten the revert would answer "no such splice" once a
	 * block forever, leaving the peer mid-splice for good; a splice named
	 * here is answered agreed=1, since the peer verified the conflict on its
	 * own chain view before asking and we have nothing left to revert.
	 *
	 * Residual: the signature material of the dropped in-flight record is
	 * kept, because a reorg deeper than SPLICE_CONFLICT_DEPTH that let the
	 * splice confirm after both sides reverted would put the channel's funds
	 * under the NEW 2-of-2. That funding is then closeable cooperatively, or
	 * with the retained signatures ONLY if no update followed the revert: the
	 * peer's signature covers our spliced commitment at `commitmentNumber`,
	 * and the channel keeps advancing (and revoking) on the old funding with
	 * the shared commitment number, so after the first post-revert update the
	 * retained commitment is a revoked state on the new funding and
	 * broadcasting it would hand the peer a penalty. Such a reorg is the risk
	 * an operator accepts by running a depth-6 verdict; the record states it,
	 * it does not recover from it. Optional for rows written before the field
	 * existed (treated as empty).
	 */
	revertedSplices?: Array<{
		spliceTxid: string;
		conflictTxid: string;
		revertedAt: number;
		/** Our commitment number the retained remoteCommitmentSig covers. */
		commitmentNumber: string;
		spliceTxHex: string;
		newFundingOutputIndex: number;
		remoteFundingPubkey: string;
		remoteCommitmentSig: string | null;
		remoteHtlcSignatures?: string[];
		remoteCommitmentSigFeeratePerKw?: number;
	}>;
	/**
	 * Splice: we durably forgot a splice the peer may still hold, and owe it a
	 * tx_abort (sent BEFORE our channel_reestablish, the ordering CLN needs)
	 * until the peer's echo acknowledges the forget. Must survive disconnect
	 * AND restart. Optional for backward compatibility (treated as false).
	 */
	spliceAbortOwed?: boolean;

	/**
	 * FFOR Variant D (docs/specs/ffor-offline-receive.md section 7.5.5): the
	 * durable epoch record. Everything a restart with the peer offline needs
	 * to serve every later transition from disk. Optional for backward
	 * compatibility with states persisted before this field existed
	 * (treated as null: no epoch).
	 */
	ffor?: IFforEpochRecord | null;
	/**
	 * FFOR section 7: epoch ids consumed on this channel, aborted setups
	 * included, hex. Both sides enforce per-channel uniqueness.
	 */
	fforUsedEpochIds?: string[];

	/** Dual-funding: v1 or v2 funding protocol */
	fundingVersion: 1 | 2;
	/**
	 * Provenance of localConfig.channelReserveSatoshis, the reserve we enforce on
	 * the peer: which generation of the code wrote it, or absent when it was
	 * never written at all and the field still holds the node's static
	 * configuration (issue #381).
	 *
	 * Absent is the only value that authorizes
	 * Channel.repairEnforcedChannelReserve to touch the row, and it has to be a
	 * VERSION rather than a boolean because that is the exact distinction whose
	 * absence forced the repair to be conservative in the first place: the v1
	 * acceptor site gained a peer-dust floor in PR #115 and an own-dust floor in
	 * #381, and rows from either side of those changes are indistinguishable on
	 * disk, so all of them have to be re-derived to the weakest value any of them
	 * could have advertised. Marked rows never need that, because the generation
	 * that wrote them is on the row.
	 *
	 * Bumping this is therefore a deliberate act: it means the derivation
	 * changed, and whoever bumps it owes an explicit decision about what to do
	 * with rows carrying the older number. Today every marked row is left alone.
	 */
	channelReserveVersion?: number;
	/** The peer waived the reserve we keep, fixed at open. Old rows are false. */
	localReserveWaived?: boolean;
	/** We waived the peer's reserve, fixed at open. Old rows are false. */
	remoteReserveWaived?: boolean;
	/** Dual-funding: session state (only set for v2 channels) */
	dualFundingSession: import('./dual-funding').DualFundingSession | null;
	/**
	 * Dual-funding: v2 open past the point of no return (our initial
	 * commitment_signed left). Must survive disconnect AND restart — the peer
	 * holds our signature and BOLT 2 requires the exchange to resume over
	 * channel_reestablish.next_funding. Optional for backward compatibility
	 * with states created before this field existed (treated as null).
	 */
	v2InFlight?: IV2InFlight | null;
	/**
	 * Dual-funding: broadcastable attempts superseded by an accepted RBF in
	 * the BOLT 2 window (after tx_signatures, before confirmation), newest
	 * last. Every entry has sentTxSignatures or fullySigned; any of them can
	 * still confirm (the replacement double-spends them, but a miner may pick
	 * an earlier attempt), so all are chain-watched until one attempt
	 * confirms, at which point the confirmed attempt is adopted and this list
	 * clears. Must survive disconnect AND restart. Optional for backward
	 * compatibility (treated as empty).
	 */
	v2PreviousAttempts?: IV2InFlight[];
	/** Dual-funding: commitment feerate in sat/kw (v2 only) */
	commitmentFeeratePerkw: number;
	/** Dual-funding: funding tx locktime (v2 only) */
	fundingLocktime: number;

	/**
	 * Liquidity ads (bLIP-0051): absolute block height the lease expires. Set on
	 * both sides of a leased channel; the lessor's to_local stays CSV-locked until
	 * this height. Undefined for non-leased channels.
	 */
	leaseExpiry?: number;
	/**
	 * Liquidity ads: true on the lessor (seller) — the side whose to_local is
	 * CSV-locked until leaseExpiry. The lessee (buyer) leaves this false/undefined.
	 */
	isLessor?: boolean;
	/**
	 * Liquidity ads (buyer side): the lease fee in satoshis, paid THROUGH the
	 * funding transaction — the funding output must total opener_funds +
	 * seller_funds + this fee (CLN model, validated live). The tx-building
	 * caller adds it to the funding output amount. Transient during opening.
	 */
	leaseFeeSats?: bigint;
	/**
	 * Liquidity ads: the blockheight both sides agreed on at open
	 * (request_funds.blockheight). Commitment lease CSV =
	 * leaseExpiry - this (CLN model); advanced only by update_blockheight.
	 */
	leaseCommitBlockheight?: number;
	/**
	 * Two-phase update_blockheight (bLIP-0051, mirrors the pendingFeerate
	 * machine): the OPENER's staged blockheight. From receipt it applies to
	 * verifying the opener's signatures over OUR commitment; it applies to
	 * commitments WE sign only once signable, and is promoted to
	 * leaseCommitBlockheight when the round finalizes.
	 */
	pendingLeaseBlockheight?: number;
	pendingLeaseBlockheightSignable?: boolean;
	pendingLeaseBlockheightCommitted?: boolean;
	/**
	 * The lease blockheight the CURRENT SIGNED local commitment was verified
	 * at (mirrors lastSignedCommitFeeratePerKw): mid-blockheight-round the
	 * in-flight value can differ from the committed one, and rebuilding the
	 * signed commitment (force-close) with the wrong height changes the
	 * lease-locked scripts and invalidates the stored signature.
	 */
	lastSignedCommitLeaseBlockheight?: number;
	/**
	 * Every DISTINCT leaseCommitBlockheight this channel has ever committed
	 * (in promotion order, incl. the value at open). On-chain classification
	 * of an OLD (revoked) commitment must rebuild its lease-locked scripts
	 * with the blockheight in effect when THAT commitment was signed, so
	 * matchers try these as candidates. Grows only when the opener's
	 * update_blockheight rounds actually land (lessor side).
	 */
	leaseHeightHistory?: number[];
	/**
	 * Liquidity ads (bLIP-0051): the routing-fee caps the lessor signed into its
	 * will_fund. While the lease is active the lessor MUST NOT advertise a
	 * channel_update whose fees exceed these — the buyer paid for capped fees.
	 * Set on the lessor only. Base is msat; proportional is thousandths (×1000
	 * to compare against channel_update's fee_proportional_millionths).
	 */
	leaseChannelFeeMaxBaseMsat?: number;
	leaseChannelFeeMaxProportionalThousandths?: number;
	/**
	 * Cooperative close: the fully-signed mutual-close transaction (hex) we
	 * broadcast at fee/sig agreement. Persisted so that on restart, while the
	 * close is still unconfirmed, restoreChainWatches can rebroadcast it and
	 * keep the funding watch armed. Until the close is irrevocably buried a peer
	 * could still broadcast a revoked commitment on the funding output, which we
	 * must be able to detect and punish. Undefined for channels never coop-closed.
	 */
	lastCooperativeCloseTxHex?: string;
	/** External payout intent, persisted before sending shutdown. */
	externalClose?: {
		scriptHex: string;
		timestamp: number;
		transactions?: Array<{ txHex: string; localFeeSats: number }>;
	};
	/**
	 * option_taproot: OUR current MuSig2 verification nonce for our local
	 * commitment (the peer co-signs our commitment against it; we consume it only
	 * at force-close). This object is ALSO the secret-nonce handle (the MuSig2
	 * library keys the secret nonce by this object's identity), so it MUST be the
	 * exact value returned by generateNonce — never copied. NOT serialized, but it
	 * is DETERMINISTIC per commitment height (see Channel._deriveVerificationNonce):
	 * re-derived (identical) on reconnect/restart, which keeps the pre-reconnect
	 * commitment force-closeable. Safe because each height's nonce signs exactly
	 * one commitment, once.
	 */
	localNonce?: Uint8Array;
	/**
	 * option_taproot: OUR verification nonce (secret-handle object) for our NEXT
	 * local commitment — the one the peer will co-sign in the upcoming round. Its
	 * public part is advertised one step ahead (in channel_ready for commitment #1,
	 * then rotated via each revoke_and_ack), mirroring how next_per_commitment_point
	 * is pipelined. On adopting a new commitment this is promoted to `localNonce`
	 * (becomes the current commitment's nonce) and the next one is derived. Same
	 * deterministic-per-height + secret-handle-object-identity rules as `localNonce`.
	 */
	localNextNonce?: Uint8Array;
	/**
	 * Data loss protection (BOLT 2): set when the peer's channel_reestablish
	 * proved OUR restored state is stale (it supplied a per-commitment secret
	 * only derivable from our seed at an index we have not reached). Once set,
	 * we MUST NOT broadcast our own (revoked-by-now) commitment: doing so hands
	 * our whole balance to the peer's justice path. Recovery is passive - the
	 * honest peer force-closes with ITS newer commitment and we sweep only our
	 * to_remote from it.
	 */
	dataLossDetected?: boolean;
	/**
	 * The funding tx reached minimumDepth in a state whose ready flow could
	 * not consume it: the zero-conf fast-track had already run it, or the
	 * channel had already failed. The chain watcher's depth callback is
	 * one-shot, so the observation is recorded durably here. Read by the
	 * node's failure-resolution paths (issue #413): once set, a commitment
	 * broadcast spends an outpoint OUR OWN watcher has proven exists.
	 */
	fundingConfirmedLate?: boolean;
	/**
	 * Recovery 5.6 StateUncertain: this state was restored from replicas that
	 * cannot be proven current (guardian replication is best effort until the
	 * Phase 6 barriers), so the stored local commitment may be revoked in the
	 * peer's view and must never be broadcast. A compatible
	 * channel_reestablish does NOT clear it - the peer can under-report its
	 * counters while holding a newer state, so compatibility proves nothing
	 * about exactness; only recovery-storage provenance (a wire-safe
	 * boundary from the Phase 6 barrier) lets the restore driver leave the
	 * flag off. While set, reestablish routes the channel to the DLP path
	 * (error out, the peer closes with its commitment); a peer positively
	 * proving us stale upgrades to dataLossDetected.
	 */
	stateUncertain?: boolean;
	/**
	 * This row came from a Recovery Capsule and no `channel_reestablish` has
	 * confirmed it against the peer yet (issue #469).
	 *
	 * A capsule is best-effort recency by construction: BOLT 1 peer storage is
	 * rate limited and providers need not return the latest blob
	 * (docs/RECOVERY-PROTOCOL.md 5.4), so a Tier 2 restore is byte-identical
	 * to a checkpoint that may be behind what this node actually did. 5.4 names
	 * `channel_reestablish` as the safety net for exactly that, and it is: an
	 * honest peer's counters expose the gap and route the channel to DLP. But
	 * the safety net only covers the paths that reach it, and the AUTOMATIC
	 * force-close paths do not - a peer's BOLT 1 error, the reestablish and
	 * errored timeout backstops, the HTLC deadline backstops. Each of those
	 * would broadcast a commitment the peer may already hold a revocation for,
	 * which forfeits the whole balance to the justice path.
	 *
	 * So while this is set the node refuses to broadcast our commitment ON ITS
	 * OWN INITIATIVE, and it stays set. A COMPATIBLE reestablish does not lift
	 * it: BOLT 2's stale-state proof runs one way only, and the peer holding
	 * our capsule is the same peer we would be trusting, so one that holds a
	 * newer state can under-report compatible counters, replay the old secret
	 * it already has, and wait for an automatic close to publish a commitment
	 * it can penalize. The hold IS the defence against that, because the
	 * attack needs us to broadcast.
	 *
	 * It is still deliberately NOT `stateUncertain`, which routes reestablish
	 * itself to DLP and would force-close every capsule restore: this channel
	 * RESUMES and keeps its funds. What it does not do is take NEW HTLCs. Its
	 * on-chain HTLC deadline backstops can never fire while the hold stands,
	 * and accepting an obligation whose only enforcement this node has disarmed
	 * is how a bounded risk becomes an unbounded one; existing HTLCs still
	 * settle and fail off chain.
	 *
	 * Nor does it close COOPERATIVELY. That was once argued here as safe
	 * because a mutual close involves no revocation, and that is true and
	 * beside the point: a mutual close pays out the balances THIS row carries,
	 * and a stale capsule's allocation can only ever be the peer-favourable
	 * one, since any payment received after the checkpoint is missing from it.
	 * A peer holding the newer state can under-report compatible reestablish
	 * counters, ask to close, and validly sign the older split; signing it is a
	 * loss with no penalty attached and no way back. Both directions are
	 * refused, and a locally initiated close takes the same labelled
	 * acknowledgement the operator force close does.
	 *
	 * What remains are the two exits that are actually safe: the operator's
	 * explicit force close, never gated by this, and the PEER's own unilateral
	 * close, which the 5.6 disposition asks for on every reconnect and which
	 * pays our to_remote at the peer's state, never at less than we are owed.
	 * MUST persist: a restart must not forget the restriction.
	 */
	restoreRecencyUnproven?: boolean;
	/**
	 * The peer's `channel_reestablish` claimed this row is behind and showed
	 * no proof (issue #907): its next_revocation_number counted a
	 * revoke_and_ack this row never sent (above localCommitmentNumber) while
	 * its your_last_per_commitment_secret was not the secret at that index,
	 * all zeroes included. A real secret there proves the gap and sets
	 * dataLossDetected; a wrong one proves nothing in either direction. A peer
	 * that holds our newer state but withholds the secret looks exactly like
	 * one inventing the gap, and in the first case our latest commitment is
	 * revoked in its view, so the channel fails (ERRORED, the validator's wire
	 * error) and is then HELD exactly as a capsule restore is: no automatic
	 * broadcast of our commitment (the errored close, the reestablish and
	 * errored timeout backstops, the HTLC deadline backstops), no new HTLCs,
	 * and a derived `reestablish-unproven` disposition that asks the peer to
	 * close with ITS commitment on every reconnect.
	 *
	 * Deliberately not `stateUncertain`, which closes the operator's force
	 * close as well. The claim is unverified, not proven, and a hostile peer
	 * can make it at zero cost against a healthy channel, so the labelled
	 * operator exit (acceptStaleStateRisk on the daemon's force close) stays
	 * open here as it does for the restore hold: mustNotBroadcastCommitment
	 * does not read this flag. Always set beside the ERRORED transition, so
	 * the row never resumes; the peer's close or the operator's acknowledged
	 * force close are the exits. MUST persist: a restart must not forget it.
	 */
	reestablishRecencyUnproven?: boolean;
	/**
	 * This node could not produce the `your_last_per_commitment_secret` its
	 * OWN `channel_reestablish` owes the peer (issue #919): the shachain
	 * store held no secret at `remoteRevocationNumber - 1` while that counter
	 * stood above zero. BOLT 2 permits all zeroes only at
	 * `next_revocation_number` 0, so the old fallback put a value on the wire
	 * that a conforming peer treats as a protocol violation (CLN fails the
	 * connection; this implementation since issue #907 fails the channel).
	 * The message is not built at all now, and the fault is recorded here.
	 *
	 * A LOCAL fault, unlike the two holds above, and a proven one: the store
	 * cannot reproduce a secret this row has already received and
	 * acknowledged, so either a write was lost, the row was restored in
	 * pieces, or the counter and the store disagree. Whatever the cause, the
	 * row cannot prove it is current either, and it may be the rolled-back
	 * copy, so it takes exactly the hold the two flags above carry
	 * (isRecencyUnproven): no automatic close of ours, no new HTLCs, no
	 * cooperative close without the acknowledgement, a derived
	 * `reestablish-secret-missing` disposition asking the peer to close, and
	 * the operator's labelled force close still open as the exit. Not
	 * `stateUncertain`, which would close that exit too and leave a channel
	 * with a damaged store no way out at all.
	 *
	 * PERMANENT. A shachain store cannot regrow a secret it never wrote: the
	 * entries are derived forwards from what was received, so nothing this
	 * node does later can produce the missing index, and a store that
	 * disagreed with its counter once has not earned the assumption that it
	 * was wrong only there. The channel has also already been failed to the
	 * peer with a wire error, so clearing the flag would resume a channel the
	 * peer has been asked to close. The two exits are the peer's close and
	 * the operator's acknowledged force close. MUST persist: a restart must
	 * not forget it.
	 */
	reestablishSecretMissing?: boolean;
	/**
	 * The peer has PROVEN it holds the revocation for this row's CURRENT
	 * local commitment (issues #905 and #915). Despite the historical field
	 * name, no capsule restore is required. Set by handleReestablish when
	 * next_revocation_number is exactly localCommitmentNumber + 1 and the
	 * validator above it has already pinned your_last_per_commitment_secret
	 * to our real secret at index localCommitmentNumber: the peer counts a
	 * revoke_and_ack this row never recorded sending, and only a peer we
	 * revoked THAT commitment to can hold that secret. A wrong or all-zero
	 * secret never reaches the setter, because issue #907's validator fails
	 * the channel on it first. The holds above describe a RISK the operator
	 * may accept; this is a certainty, so it joins
	 * mustNotBroadcastCommitment, which no acknowledgement overrides, and it
	 * holds the cooperative close too: the row's balances are one round
	 * stale, and an ahead peer can propose a split that favours it.
	 *
	 * Not permanent, and it must not be: the row still RESUMES, because the
	 * peer's retransmitted commitment_signed is what levels it. When we then
	 * send the revoke_and_ack for the flagged commitment, the secret we
	 * reveal is the one the peer already holds, localCommitmentNumber moves
	 * to an index whose secret is unreleased, and the flag is cleared in the
	 * same persisted batch. Leaving it set would disarm a healthy channel's
	 * HTLC deadline backstops for the rest of its life. MUST persist: a
	 * restart must not forget it.
	 */
	restoreRevokedRisk?: boolean;
	/**
	 * The operator's labelled acknowledgement (RECOVERY-PROTOCOL 5.6) that a
	 * mutual close of this capsule-restored channel may sign away balances the
	 * row cannot prove current (issue #469). Stamped only by initiateShutdown
	 * when acceptStaleStateRisk (exact true) accompanies the local close, and
	 * it covers the WHOLE negotiation: the peer's mandatory shutdown reply and
	 * every closing signature stage consult it, because each of them advances
	 * or signs the same stale split the initiation was warned about. Persisted
	 * so a disconnect or restart inside the negotiation does not turn an
	 * authorized close into a refusal.
	 */
	staleCloseRiskAccepted?: boolean;
	/**
	 * Recovery 5.6 liveness: the channel was routed to the DLP path and the
	 * peer must force-close it. The wire error asking for that close can be
	 * lost to a crash between the ERRORED persist and the socket, so the
	 * DISPOSITION persists here and the request is regenerated
	 * deterministically on every reconnect (buildRecoveryCloseActions) until
	 * the peer's close resolves the channel on chain. Never cleared by the
	 * wire, and never a broadcast authorization.
	 */
	recoveryCloseReason?: RecoveryCloseReason;
	/**
	 * Why WE closed this channel, persisted so a restart can still explain a
	 * terminal FORCE_CLOSED/CLOSED row. Stamped by the automatic close paths
	 * and by the close APIs; absent for remote closes and for cooperative
	 * closes the peer initiated.
	 */
	closeReason?: ChannelCloseReason;
	/**
	 * Data loss protection: the peer's my_current_per_commitment_point from the
	 * reestablish that proved data loss. Stored for completeness/legacy
	 * commitments; static_remotekey/anchor/taproot to_remote sweeps derive from
	 * our static payment basepoint and do not need it.
	 */
	dlpRemotePerCommitmentPoint?: Buffer;

	/**
	 * option_taproot: the PEER's current 66-byte MuSig2 verification nonce (from
	 * open_channel/accept_channel, then rotated via revoke_and_ack). Used as the
	 * peer's nonce contribution when WE sign the peer's commitment.
	 */
	remoteNonce?: Buffer;
	/**
	 * option_taproot: the peer's 66-byte single-use SIGNING nonce that accompanied
	 * `remoteCommitmentSignature` (their partial signature over OUR local
	 * commitment, received inline in funding_signed/funding_created/
	 * commitment_signed). Needed to aggregate our own partial with theirs into the
	 * final key-spend witness when we broadcast our local commitment. PERSISTED
	 * (it is a public nonce, safe to store) so the current commitment stays
	 * force-closeable across a restart; paired with the deterministic, re-derivable
	 * `localNonce` for the same height. It is the SINGLE peer signing nonce bound to
	 * the current commitment height — never re-bound to a second nonce for that
	 * height, which is what keeps the deterministic verification nonce reuse-safe.
	 */
	remoteSigningNonce?: Buffer;
}

/**
 * Create initial state for the channel opener.
 */
export function createOpenerState(params: {
	temporaryChannelId: Buffer;
	fundingSatoshis: bigint;
	pushMsat: bigint;
	localConfig: IChannelConfig;
	localBasepoints: IChannelBasepoints;
	localPerCommitmentSeed: Buffer;
}): IChannelState {
	return {
		channelId: null,
		temporaryChannelId: params.temporaryChannelId,
		role: ChannelRole.OPENER,
		state: ChannelState.NONE,

		fundingSatoshis: params.fundingSatoshis,
		pushMsat: params.pushMsat,
		fundingTxid: null,
		fundingOutputIndex: 0,
		minimumDepth: 0,

		localConfig: { ...params.localConfig },
		localBasepoints: params.localBasepoints,
		localPerCommitmentSeed: params.localPerCommitmentSeed,

		remoteConfig: { ...DEFAULT_CHANNEL_CONFIG },
		remoteBasepoints: null,

		localCommitmentNumber: 0n,
		remoteCommitmentNumber: 0n,
		remoteRevocationNumber: 0n,
		needsCommitment: false,

		localBalanceMsat: params.fundingSatoshis * 1000n - params.pushMsat,
		remoteBalanceMsat: params.pushMsat,

		shaChainStore: new ShaChainStore(),

		remoteCurrentPerCommitmentPoint: null,
		remoteNextPerCommitmentPoint: null,

		localHtlcCounter: 0n,
		htlcs: new Map(),

		remoteCommitmentSignature: null,
		remoteHtlcSignatures: [],

		channelType: null,

		localChannelReady: false,
		remoteChannelReady: false,
		localShutdownScript: null,
		remoteShutdownScript: null,

		lastSentCommitmentSigned: null,
		lastSentPartialSignatureWithNonce: null,
		lastSentHtlcSignatures: [],
		lastSentRevokeSecret: null,
		pendingLocalUpdates: [],
		pendingLocalUpdatesSignedCount: 0,
		lastSentRevokeNextPoint: null,
		lastSentWasRevoke: null,
		preReestablishState: null,

		lastProposedClosingFeeSat: null,
		closingFeeMin: null,
		closingFeeMax: null,
		theirLastClosingFeeSat: null,
		simpleClose: null,
		lastLocalClosingComplete: null,
		awaitingClosingSig: false,

		shortChannelId: null,
		fundingConfirmationHeight: 0,
		fundingBroadcastHeight: 0,
		fundingTxIndex: 0,
		announcementSigsSent: false,
		announcementSigsReceived: false,
		remoteAnnouncementNodeSig: null,
		remoteAnnouncementBitcoinSig: null,
		localAnnouncementNodeSig: null,
		localAnnouncementBitcoinSig: null,
		announceChannel: true,

		scidAlias: null,
		remoteScidAlias: null,

		zeroConfEnabled: false,
		trustedPeer: false,

		quiescenceState: 'NORMAL',
		quiescenceInitiator: false,

		spliceFundingTxid: null,
		spliceFundingOutputIndex: 0,
		preSpliceState: null,
		spliceInFlight: null,
		closeSpendsSpliceTxid: null,
		unconfirmedSpliceTxs: [],

		fundingVersion: 1,
		dualFundingSession: null,
		v2InFlight: null,
		commitmentFeeratePerkw: 0,
		fundingLocktime: 0
	};
}

/**
 * Create initial state for the channel acceptor.
 */
export function createAcceptorState(params: {
	temporaryChannelId: Buffer;
	fundingSatoshis: bigint;
	pushMsat: bigint;
	localConfig: IChannelConfig;
	localBasepoints: IChannelBasepoints;
	localPerCommitmentSeed: Buffer;
	remoteBasepoints: IChannelBasepoints;
	remoteConfig: IChannelConfig;
}): IChannelState {
	return {
		channelId: null,
		temporaryChannelId: params.temporaryChannelId,
		role: ChannelRole.ACCEPTOR,
		state: ChannelState.NONE,

		fundingSatoshis: params.fundingSatoshis,
		pushMsat: params.pushMsat,
		fundingTxid: null,
		fundingOutputIndex: 0,
		minimumDepth: DEFAULT_MINIMUM_DEPTH,

		localConfig: { ...params.localConfig },
		localBasepoints: params.localBasepoints,
		localPerCommitmentSeed: params.localPerCommitmentSeed,

		remoteConfig: { ...params.remoteConfig },
		remoteBasepoints: params.remoteBasepoints,

		localCommitmentNumber: 0n,
		remoteCommitmentNumber: 0n,
		remoteRevocationNumber: 0n,
		needsCommitment: false,

		// For acceptor: remote (opener) has funding - push, local gets push
		localBalanceMsat: params.pushMsat,
		remoteBalanceMsat: params.fundingSatoshis * 1000n - params.pushMsat,

		shaChainStore: new ShaChainStore(),

		remoteCurrentPerCommitmentPoint: null,
		remoteNextPerCommitmentPoint: null,

		localHtlcCounter: 0n,
		htlcs: new Map(),

		remoteCommitmentSignature: null,
		remoteHtlcSignatures: [],

		channelType: null,

		localChannelReady: false,
		remoteChannelReady: false,
		localShutdownScript: null,
		remoteShutdownScript: null,

		lastSentCommitmentSigned: null,
		lastSentPartialSignatureWithNonce: null,
		lastSentHtlcSignatures: [],
		lastSentRevokeSecret: null,
		pendingLocalUpdates: [],
		pendingLocalUpdatesSignedCount: 0,
		lastSentRevokeNextPoint: null,
		lastSentWasRevoke: null,
		preReestablishState: null,

		lastProposedClosingFeeSat: null,
		closingFeeMin: null,
		closingFeeMax: null,
		theirLastClosingFeeSat: null,
		simpleClose: null,
		lastLocalClosingComplete: null,
		awaitingClosingSig: false,

		shortChannelId: null,
		fundingConfirmationHeight: 0,
		fundingBroadcastHeight: 0,
		fundingTxIndex: 0,
		announcementSigsSent: false,
		announcementSigsReceived: false,
		remoteAnnouncementNodeSig: null,
		remoteAnnouncementBitcoinSig: null,
		localAnnouncementNodeSig: null,
		localAnnouncementBitcoinSig: null,
		announceChannel: false,

		scidAlias: null,
		remoteScidAlias: null,

		zeroConfEnabled: false,
		trustedPeer: false,

		quiescenceState: 'NORMAL',
		quiescenceInitiator: false,

		spliceFundingTxid: null,
		spliceFundingOutputIndex: 0,
		preSpliceState: null,
		spliceInFlight: null,
		closeSpendsSpliceTxid: null,
		unconfirmedSpliceTxs: [],

		fundingVersion: 1,
		dualFundingSession: null,
		v2InFlight: null,
		commitmentFeeratePerkw: 0,
		fundingLocktime: 0
	};
}

/**
 * The recovery never-broadcast invariant (docs/RECOVERY-PROTOCOL.md 5.6):
 * a channel whose state is proven stale (dataLossDetected), cannot be
 * proven current (stateUncertain), or whose current commitment the peer
 * has shown it holds the revocation for (restoreRevokedRisk, issue #905)
 * must never broadcast its stored local commitment, even if the peer stays
 * unreachable indefinitely. Every force-close, rebroadcast and fee-bump
 * decision consults this ONE predicate so the flags can never drift apart.
 */
export function mustNotBroadcastCommitment(state: {
	dataLossDetected?: boolean;
	stateUncertain?: boolean;
	restoreRevokedRisk?: boolean;
}): boolean {
	return (
		state.dataLossDetected === true ||
		state.stateUncertain === true ||
		state.restoreRevokedRisk === true
	);
}

/**
 * The recency HOLD (issues #469, #907 and #919): the row's recency cannot be
 * proven, because it came from a Recovery Capsule (restoreRecencyUnproven),
 * because the peer claimed at channel_reestablish that it is behind without
 * showing the secret that would prove it (reestablishRecencyUnproven), or
 * because this node's own shachain store could not produce the secret its
 * channel_reestablish owes the peer (reestablishSecretMissing). Narrower than
 * mustNotBroadcastCommitment: the node will not broadcast its commitment ON
 * ITS OWN INITIATIVE (every automatic close is refused and the peer is asked
 * to close instead), takes no new HTLCs and refuses a mutual close, but the
 * operator's labelled force close stays open. Every hold site consults this
 * ONE predicate so the flags carry exactly the same semantics.
 */
export function isRecencyUnproven(state: {
	restoreRecencyUnproven?: boolean;
	reestablishRecencyUnproven?: boolean;
	reestablishSecretMissing?: boolean;
}): boolean {
	return (
		state.restoreRecencyUnproven === true ||
		state.reestablishRecencyUnproven === true ||
		state.reestablishSecretMissing === true
	);
}

/** Which origin put a row under the recency hold, or null for no hold. */
export type RecencyHoldOrigin = 'secret-missing' | 'restore' | 'reestablish';

/**
 * The hold's origin, for the surfaces that have to NAME it: the structured
 * skip log, the held-deadline notice, the refusal texts and the daemon.
 *
 * Precedence, when more than one stands. `secret-missing` (issue #919) comes
 * first because it is the only one of the three that is a proven LOCAL fault
 * rather than an unproven risk: a capsule restore that lost shachain entries
 * carries both flags, and telling the operator only that the row was restored
 * would hide the fact that this node's storage is actually damaged and needs
 * attention. The capsule origin (issue #469) comes next, ahead of the peer's
 * claim (issue #907), which is the order those two have always reported in.
 */
export function recencyHoldOrigin(state: {
	restoreRecencyUnproven?: boolean;
	reestablishRecencyUnproven?: boolean;
	reestablishSecretMissing?: boolean;
}): RecencyHoldOrigin | null {
	if (state.reestablishSecretMissing === true) return 'secret-missing';
	if (state.restoreRecencyUnproven === true) return 'restore';
	if (state.reestablishRecencyUnproven === true) return 'reestablish';
	return null;
}
