/**
 * Auxiliary channels: what a host configures to run them
 * (`INodeConfig.auxiliaryChannels`) and the values that pass between the
 * node and the host while an asset channel is funded and used, with the
 * one function that turns a new channel into an asset channel.
 */

import { Feature, FeatureFlags } from '../features/flags';
import { funderCommitmentCostSats } from './commitment-builder';
import type { CustomRecords } from '../message/custom-records';
import type { IHopPayload } from '../onion/types';
import type { IInvoiceInfo } from '../storage/types';
import type { Channel } from './channel';
import type { IChannelState } from './channel-state';
import type {
	IAuxiliaryHtlcResolution,
	IAuxiliaryOpeningCsvPolicy,
	IChannelAuxiliaryProvider
} from './auxiliary';
import type {
	IAuxiliaryForwardLegResolution,
	IAuxiliaryForwardRequest,
	IAuxiliaryForwardTerms
} from './auxiliary-forward';
import type { ChannelState } from './types';
import type { IAssetUpdateAmount } from './asset-splice-update-provider';
import {
	AUXILIARY_CHANNEL_DUST_LIMIT,
	DEFAULT_AUXILIARY_MAX_HTLCS,
	MAX_AUXILIARY_HTLCS_PER_PARTY
} from './auxiliary';

/** Validated by the asset protocol before standard channel negotiation starts. */
export interface IAuxiliaryFundingDescriptor {
	temporaryChannelId: Buffer;
	fundingTaprootMerkleRoot: Buffer;
	channelData: Buffer;
	/** This node's opening units summed across the channel's asset IDs. */
	localBalance: bigint;
	/** The peer's opening units summed across the channel's asset IDs. */
	remoteBalance: bigint;
}

/** Public asset balances and routing identity of one channel, without key material. */
export interface IAuxiliaryChannelInfo {
	/**
	 * #2187 Step 4a: 'profile' for an asset channel of the private splice
	 * profile, whose payments ride its update rounds. Absent for the
	 * overlay's asset channels.
	 */
	kind?: 'profile';
	channelId: Buffer;
	temporaryChannelId: Buffer;
	peerPubkey: string;
	/**
	 * For a channel of the private splice profile (#2187 Step 4a), NORMAL
	 * while it takes an asset HTLC now, else the state its listing row reads.
	 */
	state: ChannelState;
	channelData: Buffer;
	/**
	 * This node's units outside HTLCs, summed across the channel's asset IDs. An
	 * HTLC this node offers leaves this balance when added. Its units stay
	 * in `htlcs` while in flight and return to this balance if it fails.
	 * Absent for a channel of the private splice profile (#2187 Step 4a),
	 * whose units the host keeps from the views it signed.
	 */
	localAssetBalance?: bigint;
	/**
	 * The peer's units outside HTLCs, summed across the channel's asset IDs. An
	 * HTLC the peer offered left this balance when it arrived. Absent for a
	 * channel of the private splice profile (#2187 Step 4a).
	 */
	remoteAssetBalance?: bigint;
	nextLocalHtlcId: bigint;
	localBalanceMsat: bigint;
	remoteBalanceMsat: bigint;
	dustLimitSatoshis: bigint;
	shortChannelId?: Buffer;
	/**
	 * How many outcomes of the channel's asset HTLCs the host has not taken
	 * yet (onHtlcResolved has not returned for them). Present only when
	 * there are some. Above ChannelManager.AUXILIARY_MAX_UNDELIVERED_OUTCOMES
	 * the channel takes no further asset HTLC.
	 */
	undeliveredOutcomes?: number;
	/**
	 * Issue #2098: how many forwards with an asset leg that hold this channel
	 * at either end are not over yet (the node keeps a link for each).
	 * Present only when there are some. A host that is to take the node back
	 * to a build without asset forwards stops answering prepareForward and
	 * waits until no asset channel reports any.
	 */
	forwardsInFlight?: number;
	/**
	 * Issue #2098: how many ends of forward legs the channel holds that the
	 * host has not taken (onForwardLegResolved has not returned for them).
	 * Present only when there are some. At
	 * ChannelManager.AUXILIARY_MAX_UNDELIVERED_OUTCOMES the channel takes no
	 * forward with an asset leg.
	 */
	undeliveredForwardLegEnds?: number;
	/**
	 * How large the store of revoked views of the channel is: `rows`, one
	 * for each commitment of the peer whose asset side the node keeps so
	 * that it can punish that commitment, and `bytes`, what their values
	 * take in the database. It grows by a row with every commitment the
	 * peer revokes (two for a payment that settles) and is not trimmed
	 * while the channel lives; it is dropped with the channel. Present when
	 * the node's storage keeps that store, which the SQLite backend does.
	 */
	revokedViews?: { rows: number; bytes: number };
	/**
	 * #2187 Step 4a: how many of this node's changes (adds, fulfils and
	 * fails) a channel of the private splice profile holds in its outbox,
	 * not yet carried by a round both sides revoked for. Present only when
	 * there are some.
	 */
	outbox?: number;
	/**
	 * #2187 Step 4a: how many deliveries to the payment layer a channel of
	 * the private splice profile holds that have not been acked: what its
	 * rounds committed for the peer, and this node's adds never offered.
	 * Present only when there are some.
	 */
	undelivered?: number;
	/**
	 * #2187 Step 4a: on a channel of the private splice profile, a round at
	 * the next height, or a record of one there. Also true after a refused or
	 * dropped attempt at the next height, until the next round there (the
	 * going-back rule), so an idle channel can read it. Present only when
	 * true.
	 */
	roundInProgress?: true;
	/**
	 * #2187 Step 4a: on a channel of the private splice profile, a round
	 * past this node's offer failed and has made no progress since. The
	 * round is replayed at each reestablish. Present only when true.
	 */
	roundStuck?: true;
	/**
	 * #2360: on a channel of the private splice profile, its confirmed force
	 * close is recovered: every output of the commitment this node claims or
	 * may take, and every second-level output of its own, is spent 6 blocks
	 * deep, by this node or the peer, and each spend that is this node's
	 * asset payout is imported (the host's `restoreOutputReceipt` returned).
	 * Bitcoin-only outputs count the same, with nothing to import; this
	 * node's anchor does not, as it is never claimed once the commitment
	 * confirms, nor does an output too small to pay for its own claim, which
	 * stays behind. Nothing more of this node's moves on that close. Stored once
	 * set, so it reads the same after a restart, before any chain pass, and
	 * never goes back. Present only when true. Absent means not known
	 * recovered, not pending: it is never set for a cooperative close, this
	 * node's own revoked commitment, a commitment the engine cannot match to
	 * one it holds, a close with an output nobody ever spends (a received
	 * HTLC the payer never times out, another output neither side claims), or,
	 * once the peer has taken an asset output, a host with no output import
	 * (`restoreOutputReceipt`). It is not set while the switch is off or the
	 * host declares no payments version, and is set at the next chain pass
	 * once both hold again. The row's `closeStatus.over` answers for every
	 * close of a final channel, also a cooperative one: a received HTLC
	 * without its preimage holds it up until its expiry only, and it goes
	 * back where a reorganisation does.
	 */
	closeRecovered?: true;
	/** The HTLCs in flight on the channel, each side's, with what they carry. */
	htlcs: IAuxiliaryChannelHtlc[];
}

/** One HTLC in flight on an asset channel. */
export interface IAuxiliaryChannelHtlc {
	htlcId: bigint;
	/** Offered by this node, or received from the peer. */
	direction: 'offered' | 'received';
	paymentHash: Buffer;
	/** The bitcoin the HTLC carries on the wire. */
	wireAmountMsat: bigint;
	cltvExpiry: number;
	/** The asset units the HTLC carries. Absent for a plain bitcoin HTLC. */
	auxiliaryAmount?: bigint;
	/**
	 * The custom records the HTLC was added with. Empty for a plain HTLC,
	 * and for an HTLC of a channel of the private splice profile.
	 */
	customRecords: CustomRecords;
	/**
	 * #2187 Step 4a: the HTLC's units by asset ID. Present only for an HTLC
	 * of a channel of the private splice profile; `auxiliaryAmount` is
	 * their sum.
	 */
	allocations?: readonly IAssetUpdateAmount[];
	/**
	 * #2187 Step 4a: the host's record its add carried, on a channel of the
	 * private splice profile. Present only when the add carried a non-empty
	 * one.
	 */
	hostRecord?: Buffer;
}

/** One HTLC an asset payment went out as. */
export interface IAuxiliaryPaymentHtlc {
	channelId: Buffer;
	htlcId: bigint;
	/** What the HTLC is worth to the payment, as the route carries it. */
	amountMsat: bigint;
	/**
	 * Issue #2098, step 9: for an HTLC sent by a host that sets
	 * `sendInParts`, what its route asked its first hop to carry (its worth
	 * and every routing fee) and the bitcoin it carried on the wire, as
	 * recorded before it was sent. Absent for an HTLC sent otherwise.
	 */
	routeAmountMsat?: bigint;
	wireAmountMsat?: bigint;
	/**
	 * Issue #2098, step 9: present, and true, once an HTLC sent by a host
	 * that sets `sendInParts` has ended without paying: failed back, refused
	 * on the chain, or taken back there by this node.
	 */
	failed?: true;
	/** The HTLC as its channel holds it, while it is in flight there. */
	htlc?: IAuxiliaryChannelHtlc;
}

/** How fundAuxiliaryChannel is given the funding transaction. */
export interface IAuxiliaryFundingOptions {
	/**
	 * The script each input of the transaction spends, in input order. Given,
	 * the transaction is unsigned: the node keeps and broadcasts nothing of
	 * it, and the host signs and publishes it after `onFundingSigned`.
	 */
	prevoutScripts?: Buffer[];
}

/** An asset opening at its point of no return. */
export interface IAuxiliaryFundingSigned {
	channelId: Buffer;
	temporaryChannelId: Buffer;
	peerPubkey: string;
	/** The funding transaction's id, in the byte order of the wire. */
	fundingTxid: Buffer;
	fundingOutputIndex: number;
}

/** The asset side of one outgoing HTLC. */
export interface IAuxiliaryPayment {
	/** Exact circuit whose quote was reserved before native admission. */
	expectedHtlcId?: bigint;
	channelId: Buffer;
	wireAmountMsat: bigint;
	/** Empty over a channel of the private splice profile (#2187 Step 4a). */
	customRecords: CustomRecords;
	/**
	 * #2187 Step 4a: the HTLC's units by asset ID, 1 to 483 distinct
	 * issuances, over a channel of the private splice profile only, where
	 * they are required.
	 */
	allocations?: readonly IAssetUpdateAmount[];
	/**
	 * #2187 Step 4a: the host's record of the HTLC, at most 1,024 bytes, over
	 * a channel of the private splice profile only.
	 */
	hostRecord?: Buffer;
}

/**
 * An incoming HTLC, for the host to claim and value or to leave alone. It
 * need not be an asset HTLC, nor have arrived on an asset channel.
 */
export interface IAuxiliaryIncomingHtlc {
	/** Absent for an HTLC of a channel of the private splice profile (#2187 Step 4a). */
	state?: IChannelState;
	peerPubkey: string;
	channelId: Buffer;
	htlcId: bigint;
	paymentHash: Buffer;
	wireAmountMsat: bigint;
	/** The asset units the HTLC carries. Absent for a plain bitcoin HTLC. */
	auxiliaryAmount?: bigint;
	/**
	 * Empty for a plain bitcoin HTLC, and for an HTLC of a channel of the
	 * private splice profile.
	 */
	customRecords: CustomRecords;
	/**
	 * #2187 Step 4a: the HTLC's units by asset ID. Present only for an HTLC
	 * of a channel of the private splice profile.
	 */
	allocations?: readonly IAssetUpdateAmount[];
	/**
	 * #2187 Step 4a: the host's record its add carried, on a channel of the
	 * private splice profile. Present only when the add carried a non-empty
	 * one.
	 */
	hostRecord?: Buffer;
	hopPayload: IHopPayload;
	isFinalHop: boolean;
	/**
	 * Previously accepted live circuits and their credited quoted value:
	 * for a part of an asset set being collected (`receiveInParts`, issue
	 * #2098 step 8), the set's other parts still committed, each at the
	 * value this hook gave it. After a restart a set that was not yet
	 * committed is collected again as its channels come back, and each part
	 * is asked about afresh, with those collected before it in this list.
	 */
	acceptedHtlcs: readonly {
		channelId: Buffer;
		htlcId: bigint;
		amountMsat: bigint;
	}[];
	invoice?: IInvoiceInfo;
}

/** An asset channel a restore is about to bring back. */
export interface IAuxiliaryRestoredChannel {
	channelId: Buffer;
	peerPubkey: string;
	/**
	 * Where the channel comes from: the recovery journal, which carries the
	 * node's rows for it as they were at its head, or a static channel
	 * backup, which carries no asset state at all and can only ask the peer
	 * to close.
	 */
	source: 'journal' | 'static-backup';
	/** The asset funding data the journal holds for it. */
	channelData?: Buffer;
}

/** What a host wants kept of the wallet for claims on the chain (`claimCoins`). */
export interface IClaimCoins {
	/** How many coins. */
	count: number;
	/** None larger than this is kept for payments to come. */
	mostSatoshis: bigint;
}

/**
 * Asset channel support, set as `INodeConfig.auxiliaryChannels`. The
 * provider extends the channel state machine; the callbacks tie funding
 * and payment to the host's asset protocol. A node forwards an HTLC with an
 * asset leg only for a host that supplies `prepareForward` (issue #2098),
 * and tells it how each leg ends through `onForwardLegResolved`; without
 * that hook the node is only ever an endpoint of an asset payment.
 */
export interface IAuxiliaryChannelConfig {
	/** Private, positive-depth dual-funded opening in a fresh enrolled wallet. */
	dualFunding?: import('./asset-opening-provider').IAuxiliaryDualFunding;
	/** Standard-wire CSV compatibility for new channels only. Does not authorize legacy signatures. */
	openingCsvPolicy?(peerPubkey: string): IAuxiliaryOpeningCsvPolicy | undefined;
	/** Explicitly permit delegated Bitcoin and asset custody for independently scoped revoked HTLC children. */
	allowRevokedChildCustody?: boolean;
	/** Explicit new-channel compatibility for peers lacking native fixed-output HTLCs. */
	allowLegacyHtlcSignatures?(peerPubkey: string): boolean;
	/**
	 * The most HTLCs this node holds open at once on an asset channel, each
	 * way: a whole number from 1 to 83, 8 when not set. The node announces
	 * it as its max_accepted_htlcs on every asset channel it opens or
	 * accepts from then on, and offers no more than this many asset HTLCs
	 * at once on any asset channel, whatever the peer would accept and
	 * whatever the channel announced when it was opened: the next asset
	 * payment is refused with `ASSET_HTLC_LIMIT_REACHED` before anything is
	 * sent. Each open HTLC is an output the node must spend in time, with a
	 * fee input of its own, if the channel goes to the chain, so keep it
	 * within what the fee pool can pay for. Ordinary channels are not
	 * touched. Under mainnet's rules a number above 8 counts as 8, and a
	 * channel of the private splice profile fails back what the peer adds
	 * beyond a lower one.
	 */
	maxHtlcs?: number;
	/**
	 * Issue #2098, step 6: on a node that forwards asset HTLCs, take an asset
	 * HTLC that ends at this node only while the fee coins it keeps ready
	 * would pay to claim it on the chain with every other spend with a
	 * deadline it has. A payment of one HTLC is then failed back on arrival
	 * with temporary_node_failure, and settleHeldHtlc refuses a hold invoice
	 * with FEE_COINS_SHORT and keeps its parts held. Off when left out: such
	 * an HTLC is taken as before, and a shortfall shows in
	 * getFixedOutputFeeStatus().reserve.
	 *
	 * On a channel of the private splice profile, on any node, an asset HTLC
	 * that ends at this node is taken only while the sponsor coins ready
	 * (getFinalSponsorStatus) pay for every spend with a deadline, 2 more
	 * for each undecided part: a payment of one HTLC or a keysend is failed
	 * back on arrival with temporary_node_failure, settleHeldHtlc throws
	 * FEE_COINS_SHORT and keeps the parts held, and a set is failed back.
	 * A decided HTLC is never refused (#2187 Step 6c2).
	 */
	requireFeeCoinsToSettle?: boolean;
	/**
	 * The coins of the wallet to keep for the claims on the chain of payments
	 * still to come, or undefined for none. Asked at each block and before the
	 * engine or the daemon picks coins, and only while the node takes payments
	 * over channels of the private splice profile. The node keeps the smallest
	 * confirmed P2WPKH coins that pay for a claim at the rate of the day, those
	 * that the payments under way need among them, and no opening, splice or
	 * payment of the wallet takes them. They are free again at the next asking
	 * after the answer is less. A throw, or an answer that does not read, leaves
	 * the last one standing and is reported once.
	 */
	claimCoins?(): IClaimCoins | undefined;
	/**
	 * Issue #2098, step 8: an asset invoice of this node may be paid in
	 * parts. HTLCs that carry units under one payment hash, all from one
	 * peer, are collected into one set, each at the value
	 * `valueIncomingHtlc` gives it, and settled together once the values
	 * reach the total the payer declared. Before anything is written, every
	 * part must be able to take its fulfil at once; the set's records are
	 * then written alone, and from that write on every part is settled, or
	 * claimed on the chain. Only `true` turns it on, and only on a node whose
	 * own features (`localFeatures`) include basic_mpp. Left out, such a part
	 * is failed back as before. A hold invoice stays paid by one asset HTLC.
	 * See "An asset invoice paid in parts" in docs/EXTENSIONS.md.
	 *
	 * It is read at each part, and it also decides whether an asset invoice
	 * (`ICreateInvoiceOptions.assetInvoice`) offers basic_mpp, step 10: a
	 * host that turns it off does so once the asset invoices that offered
	 * parts have expired, since their parts are failed back from then on.
	 */
	receiveInParts?: boolean;
	/**
	 * Issue #2098, step 9: this node may send an asset payment in parts.
	 * The host splits it and sends each part by its own
	 * `sendPaymentToRoute` with `assetPayment`, every part over an asset
	 * channel of one peer and declaring the payment's total. Each part is
	 * recorded before it is sent, with its value, its first hop and its
	 * carrier, and counts toward its channel's bound on HTLCs; the payment's
	 * record is kept across its parts and ends when they do. Only `true`
	 * turns it on. Left out, a part is refused as before, and every attempt
	 * names the one channel of the first. See "An asset payment sent in
	 * parts" in docs/EXTENSIONS.md.
	 */
	sendInParts?: boolean;
	provider: IChannelAuxiliaryProvider;
	/**
	 * Asked, before the node settles it and outside any storage
	 * transaction, about every incoming HTLC that ends at this node, whatever
	 * channel it arrived on. Only the host knows that a payment hash belongs
	 * to an asset invoice, so it sees each of them and can refuse. An HTLC
	 * that arrived on an asset channel or carries asset units and does not
	 * end at this node is never put to this hook: it is failed back, or,
	 * with the switch for asset forwards on, put to `prepareForward`. One of
	 * three answers:
	 *
	 * - A value in millisatoshis, above zero and within a u64: the HTLC is
	 *   the host's and is worth that much. The node goes on with that value
	 *   in place of the bitcoin amount on the wire: an invoice is judged paid
	 *   against it.
	 * - `undefined`: the HTLC is not the host's. It carries no asset units
	 *   and its payment hash is not one the host issued an asset invoice or
	 *   holds a quote for. The node goes on exactly as a node without asset
	 *   channels would, on the bitcoin amount the HTLC carries. Given for an
	 *   HTLC that carries asset units or arrived on an asset channel it is a
	 *   refusal, because such an HTLC is always the host's to value.
	 * - A throw: the HTLC is failed back. It is never settled, and the
	 *   node's own invoice logic never sees it. This is the answer for a
	 *   plain HTLC whose payment hash belongs to an invoice issued for asset
	 *   units: between two wallets such an invoice's face in satoshis is
	 *   nominal, and settling it for that many satoshis would give a receipt
	 *   for the units away.
	 *
	 * Anything else returned (null, zero, a negative, not a bigint) refuses
	 * as a throw does. Without this hook an HTLC that carries asset units or
	 * arrives on an asset channel is failed back, and no other is asked
	 * about.
	 */
	valueIncomingHtlc?(context: IAuxiliaryIncomingHtlc): bigint | undefined;
	/**
	 * Issue #2098. The node asks it about a bitcoin HTLC whose next hop is a
	 * short channel id the node has no channel for, or an asset channel the
	 * onion names; about an HTLC that came in on an asset channel with units
	 * and is to go on over an ordinary channel the onion names, or over
	 * another asset channel, the one the onion names or the one a quote's
	 * short channel id stands for. The contract it is called under is in
	 * docs/EXTENSIONS.md ("Forwards with an asset leg"), and
	 * `AUXILIARY_CHANNELS_API.surfaces` names it from the build that calls it.
	 *
	 * Asked about an HTLC the node is to forward when either leg is an asset
	 * leg, or when its next hop is a short channel id the node has no channel
	 * for, once the incoming HTLC is irrevocably committed. Asked once for
	 * each incoming HTLC, synchronously, outside any storage transaction and
	 * before anything is offered; the answer is kept with the forward and is
	 * not asked again on a reestablish or after a restart, except when the
	 * node stopped before it was kept, so the host answers a second ask about
	 * an HTLC as it answered the first. When the forward no longer passes the
	 * checks made before the ask, or the incoming channel can no longer settle
	 * the HTLC, the node does not ask again and tells `onForwardLegResolved`
	 * the outgoing leg was never offered. One of three answers:
	 *
	 * - The host's terms: the forward goes on if every check of the node's
	 *   own passes, and is failed back otherwise.
	 * - `undefined`: not the host's. Only for a forward without an asset leg,
	 *   which goes on as on a node without asset channels; for one with an
	 *   asset leg it refuses.
	 * - A throw: the incoming HTLC is failed back and nothing is offered.
	 *
	 * Anything else refuses as a throw does. Without this hook every forward
	 * with an asset leg is refused, and no other forward is asked about.
	 * `valueIncomingHtlc` is never asked about a forward.
	 */
	prepareForward?(
		request: IAuxiliaryForwardRequest
	): IAuxiliaryForwardTerms | undefined;
	/**
	 * Issue #2098. The end of each leg of a forward the host took on, in its
	 * channel or on the chain, told once the leg's HTLC has left its channel
	 * for good or the chain has resolved it, and an outgoing leg never
	 * offered. Kept with the leg's channel row until a call returns. Idempotent durable callback, delivered again after a crash until it
	 * returns without throwing, outside any storage transaction. A promise
	 * it returns is not awaited: the leg counts as delivered when the call
	 * returns, and a later rejection does not deliver it again.
	 * `onHtlcResolved` keeps its own rules for asset HTLCs, a leg of a
	 * forward or not.
	 */
	onForwardLegResolved?(resolution: IAuxiliaryForwardLegResolution): void;
	/**
	 * Idempotent durable callback, delivered again after a crash until
	 * acknowledged.
	 *
	 * The outcome 'never-sent' is for a part of an outgoing asset payment
	 * that was recorded and whose HTLC never entered its channel, because
	 * the node stopped between the two. It is delivered when the node is
	 * restored, with the HTLC id the part was prepared for, no units
	 * (auxiliaryAmount is 0) and no custom records: nothing left the
	 * channel, which gives that id to its next HTLC.
	 *
	 * #2187 Step 4a: on a channel of the private splice profile the context
	 * has no `state`, and a fulfilled or failed outcome carries
	 * `allocations`. 'never-sent' is told when the close is delivered, and
	 * an HTLC id is reused after it, so a host matches an outcome by
	 * channel, HTLC id and payment hash.
	 */
	onHtlcResolved?(
		context: Omit<IAuxiliaryHtlcResolution, 'outcome'> & {
			outcome: IAuxiliaryHtlcResolution['outcome'] | 'never-sent';
			/** Absent on a channel of the private splice profile (#2187 Step 4a). */
			state?: IChannelState;
			peerPubkey: string;
			channelId: Buffer;
		}
	): void;
	/**
	 * The point of no return of an asset opening this node began: the peer's
	 * funding_signed is verified and the channel's row is written. Called
	 * outside any storage transaction, before the node broadcasts a funding
	 * transaction it was given signed, and never before that moment. Until
	 * it is called the host can abandon the opening
	 * (`abandonAuxiliaryOpen`); from it on the opening is irrevocable and the
	 * funding transaction may be signed and published. Idempotent by
	 * contract: it is called for the same channel again, when the channel
	 * is restored and after the next write of it that commits, until one
	 * call has returned without throwing and the channel's row says so. A
	 * throw is reported and changes nothing else: the opening is irrevocable
	 * all the same. "Irrevocable" follows the written row: a funding_signed
	 * that was verified while the row could not be written has told the
	 * host nothing, and that opening can still be abandoned.
	 */
	onFundingSigned?(context: IAuxiliaryFundingSigned): void;
	/** Complete local asset negotiation durably before accept_channel is sent. */
	beforeAccept?(channel: Channel, peerPubkey: string): Promise<void>;
	/** Wait for validation of custom funding proofs before the initial signature. */
	beforeFundingCreated?(channel: Channel, peerPubkey: string): Promise<void>;
	/** Custom records (types at or above 65536) sent in this node's init. */
	initCustomRecords?: CustomRecords;
	/** Look up a durable, peer-bound incoming asset funding negotiation. */
	resolveIncoming(
		peerPubkey: string,
		temporaryChannelId: Buffer
	): IAuxiliaryFundingDescriptor | undefined;
	/** Takes over anchor assembly after the peer accepts the Bitcoin parameters. */
	onAccepted?(channel: Channel, peerPubkey: string): void;
	/**
	 * Whether the host can run these asset channels once a restore has
	 * brought the node's rows for them back. A restore brings nothing of
	 * what the host keeps beside those rows, so one that holds asset
	 * channels is refused, with nothing installed, unless this returns
	 * `true`: absent, `false`, a throw and anything else all refuse
	 * (`AuxiliaryRestoreRefusedError`). Synchronous.
	 */
	canRestore?(channels: readonly IAuxiliaryRestoredChannel[]): boolean;
}

/** The most asset funding data a channel carries: 64 MiB. */
export const MAX_AUXILIARY_FUNDING_DATA_BYTES = 64 * 1024 * 1024;

/**
 * Throw unless a funding descriptor can open an asset channel: a temporary
 * channel id a peer can answer to, a 32-byte funding root, balances that
 * are not negative, not both zero and together within a u64, and funding
 * data within its limit. Pure, so an opening can be refused before a key
 * index is spent on it.
 */
export function validateAuxiliaryFunding(
	descriptor: IAuxiliaryFundingDescriptor
): void {
	if (
		!descriptor ||
		!Buffer.isBuffer(descriptor.temporaryChannelId) ||
		descriptor.temporaryChannelId.length !== 32 ||
		descriptor.temporaryChannelId.every((byte) => byte === 0) ||
		!Buffer.isBuffer(descriptor.fundingTaprootMerkleRoot) ||
		descriptor.fundingTaprootMerkleRoot.length !== 32
	) {
		throw new Error('Invalid asset funding identity');
	}
	if (
		typeof descriptor.localBalance !== 'bigint' ||
		typeof descriptor.remoteBalance !== 'bigint' ||
		descriptor.localBalance < 0n ||
		descriptor.remoteBalance < 0n ||
		descriptor.localBalance + descriptor.remoteBalance <= 0n ||
		descriptor.localBalance + descriptor.remoteBalance > 0xffffffffffffffffn
	) {
		throw new Error('Invalid asset funding balances');
	}
	if (
		!Buffer.isBuffer(descriptor.channelData) ||
		descriptor.channelData.length > MAX_AUXILIARY_FUNDING_DATA_BYTES
	) {
		throw new Error('Asset funding data exceeds limit');
	}
}

/** The dust limit an asset channel runs with, given the configured one. */
export function auxiliaryDustLimit(configured: bigint): bigint {
	return configured > AUXILIARY_CHANNEL_DUST_LIMIT
		? AUXILIARY_CHANNEL_DUST_LIMIT
		: configured;
}

/**
 * The channel parameters of the asset type, given the configured ones: the
 * dust limit of an asset channel, and no more accepted HTLCs than either
 * side of an asset channel may hold. The overlay asset opening
 * (applyAuxiliaryFunding) takes them before the host's maxHtlcs, and so
 * does a plain final opening between two peers that negotiate asset
 * conversion (#2359), so that its channel can later convert. The
 * dual-funded asset opening does not use them: it keeps its configured
 * dust limit, and applies the host's maxHtlcs where the wallet can splice
 * asset channels.
 */
export function assetTypeChannelConfig<
	T extends { dustLimitSatoshis: bigint; maxAcceptedHtlcs: number }
>(config: T): T {
	return {
		...config,
		dustLimitSatoshis: auxiliaryDustLimit(config.dustLimitSatoshis),
		maxAcceptedHtlcs: Math.min(
			config.maxAcceptedHtlcs,
			MAX_AUXILIARY_HTLCS_PER_PARTY
		)
	};
}

/** The type every asset channel has at least: the overlay bit alone. */
const OVERLAY_CHANNEL_TYPE = ((): Buffer => {
	const flags = FeatureFlags.empty();
	flags.setCompulsory(Feature.OPTION_TAPROOT_OVERLAY);
	return flags.toBuffer();
})();

/** The bitcoin side of an opening, as far as it decides who gets an output. */
export interface IAuxiliaryCarrier {
	fundingSatoshis: bigint;
	pushMsat: bigint;
	/** The feerate of the opening's first commitments. */
	feeratePerKw: number;
	openerAssetBalance: bigint;
	acceptorAssetBalance: bigint;
	/**
	 * The larger of the two sides' dust limits, as far as they are known:
	 * each commitment is trimmed with its holder's, and a side that holds
	 * asset units needs its output on both.
	 */
	dustLimitSatoshis: bigint;
}

/**
 * Why the bitcoin of an opening cannot carry its asset balances, or
 * undefined. A side that holds asset units needs an output of its own on
 * both first commitments. This is the commitment builder's own arithmetic
 * for a commitment without HTLCs: the acceptor has what it is pushed,
 * rounded down to a satoshi, and the opener has the rest, rounded down,
 * less the commitment fee and the two anchors, which it pays. Either is an
 * output when it reaches the dust limit.
 */
export function auxiliaryCarrierError(
	opening: IAuxiliaryCarrier
): string | undefined {
	const cost = funderCommitmentCostSats(
		opening.feeratePerKw,
		0,
		OVERLAY_CHANNEL_TYPE
	);
	const acceptor = opening.pushMsat / 1000n;
	const opener =
		(opening.fundingSatoshis * 1000n - opening.pushMsat) / 1000n - cost;
	const dust = opening.dustLimitSatoshis;
	if (opening.acceptorAssetBalance > 0n && acceptor < dust) {
		return `The acceptor of an asset channel holds asset units and has to be pushed at least ${dust} satoshis to carry them`;
	}
	if (opening.openerAssetBalance > 0n && opener < dust) {
		return `The opener of an asset channel holds asset units and has to keep at least ${dust} satoshis, after the ${cost} of the commitment fee and anchors, to carry them`;
	}
	return undefined;
}

/**
 * Make a channel that has not said anything to its peer yet an asset
 * channel: the root its funding key commits to, the asset balances, and the
 * dust limit and HTLC count of an asset channel where the configured ones
 * are looser. The descriptor has to be for this channel's temporary id.
 * `maxHtlcs` is the most HTLCs this node accepts at once on the channel,
 * which it announces to its peer: the host's number, or the default.
 */
export function applyAuxiliaryFunding(
	state: IChannelState,
	descriptor: IAuxiliaryFundingDescriptor,
	maxHtlcs: number = DEFAULT_AUXILIARY_MAX_HTLCS
): void {
	validateAuxiliaryFunding(descriptor);
	if (!descriptor.temporaryChannelId.equals(state.temporaryChannelId)) {
		throw new Error('Invalid asset funding identity');
	}
	const asset = assetTypeChannelConfig(state.localConfig);
	state.localConfig = {
		...asset,
		maxAcceptedHtlcs: Math.min(asset.maxAcceptedHtlcs, maxHtlcs)
	};
	state.fundingTaprootMerkleRoot = Buffer.from(
		descriptor.fundingTaprootMerkleRoot
	);
	state.auxiliaryState = {
		channelData: Buffer.from(descriptor.channelData),
		localBalance: descriptor.localBalance,
		remoteBalance: descriptor.remoteBalance,
		localCommitments: new Map(),
		remoteCommitments: new Map()
	};
}
