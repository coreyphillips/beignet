/**
 * BOLT 2: Channel data types, enums, and configuration.
 */

import { FeatureFlags, Feature } from '../features/flags';
import type { CustomRecords } from '../message/custom-records';
import type { ForwardingRow } from '../storage/types';

/**
 * Check whether a negotiated channel_type includes option_anchors_zero_fee_htlc_tx.
 * Returns true if bit 22 (ANCHOR_ZERO_FEE_HTLC) is set.
 */
export function isAnchorChannel(channelType: Buffer | null): boolean {
	if (!channelType || channelType.length === 0) return false;
	const flags = FeatureFlags.fromBuffer(channelType);
	// Simple taproot channels are always anchor-style commitments. LND's taproot
	// channel_type contains ONLY the taproot bit (not the anchor bit), so treat
	// taproot as implying anchors here — every internal anchor branch (to_remote
	// 1-CSV, anchor outputs, zero-fee HTLC, CSV sweep sequence) must still fire.
	// The asset overlay is a taproot commitment as well, and its type carries
	// neither bit (see isOverlayChannel).
	return (
		flags.hasFeature(Feature.ANCHOR_ZERO_FEE_HTLC) ||
		flags.hasFeature(Feature.OPTION_TAPROOT) ||
		isOverlayChannel(channelType)
	);
}

/**
 * Check whether a negotiated channel_type has taproot commitments: simple
 * taproot channels (staging 180/181, OPTION_TAPROOT) and the asset overlay, which
 * is the same commitment format with auxiliary leaves.
 */
export function isTaprootChannel(channelType: Buffer | null): boolean {
	if (!channelType || channelType.length === 0) return false;
	return hasSimpleTaprootBit(channelType) || isOverlayChannel(channelType);
}

/**
 * Admission check for a new open. Stored types retain the commitment format
 * that was selected when the channel was created.
 */
export function finalTaprootOpenRefusal(
	channelType?: Buffer | null
): string | null {
	if (
		channelType &&
		FeatureFlags.fromBuffer(channelType).hasFeature(
			Feature.OPTION_SIMPLE_TAPROOT
		)
	) {
		return 'Final Taproot channel opening is not enabled';
	}
	return null;
}

/**
 * Whether a channel_type carries the simple taproot bit itself. For code
 * that reads a type a peer has only proposed, where the overlay must not be
 * taken for an ordinary taproot channel.
 */
export function hasSimpleTaprootBit(
	channelType: Buffer | null | undefined
): boolean {
	if (!channelType || channelType.length === 0) return false;
	return FeatureFlags.fromBuffer(channelType).hasFeature(
		Feature.OPTION_TAPROOT
	);
}

/**
 * Whether a channel_type is the taproot asset overlay, which marks an
 * auxiliary (asset) channel: the overlay bit (2026) with neither
 * static_remotekey nor option_taproot beside it, which is how LND and tapd
 * write the type.
 *
 * The exclusion is what keeps this false for every channel a node could hold
 * from before asset channels existed. An open was only ever accepted with
 * static_remotekey or option_taproot in its type, so a stored type that
 * carries one of them is that kind of channel whatever else a peer added,
 * and stays that kind of channel.
 */
export function isOverlayChannel(
	channelType: Buffer | null | undefined
): boolean {
	if (!channelType || channelType.length === 0) return false;
	const flags = FeatureFlags.fromBuffer(channelType);
	return (
		flags.hasFeature(Feature.OPTION_TAPROOT_OVERLAY) &&
		!flags.hasFeature(Feature.STATIC_REMOTE_KEY) &&
		!flags.hasFeature(Feature.OPTION_TAPROOT)
	);
}

/** Whether a stored channel state is that of such an asset channel. */
export function carriesAssetState(state: {
	auxiliaryState?: unknown;
	fundingTaprootMerkleRoot?: unknown;
	channelType: Buffer | null;
}): boolean {
	return (
		state.auxiliaryState !== undefined ||
		state.fundingTaprootMerkleRoot !== undefined ||
		isOverlayChannel(state.channelType)
	);
}

/**
 * Whether an asset channel fixed its HTLC outputs when it opened (bit 450
 * in its type). The mode never changes for the life of the channel.
 */
export function isFixedAssetHtlcChannel(
	channelType: Buffer | null | undefined
): boolean {
	return (
		isOverlayChannel(channelType) &&
		FeatureFlags.fromBuffer(channelType!).hasBit(
			Feature.OPTION_ASSET_FIXED_HTLC_OUTPUTS
		)
	);
}

/**
 * Whether an asset channel gives the asset-bearing children of a revoked
 * commitment their own revocation key (bit 452 in its type, which requires
 * bit 450).
 */
export function isRevokedChildCustodyChannel(
	channelType: Buffer | null | undefined
): boolean {
	return (
		isFixedAssetHtlcChannel(channelType) &&
		FeatureFlags.fromBuffer(channelType!).hasBit(
			Feature.OPTION_ASSET_CHILD_CUSTODY
		)
	);
}

/**
 * The sighash type of the second-level HTLC signatures a channel exchanges:
 * SINGLE|ANYONECANPAY (0x83) for every channel, except an asset channel with
 * fixed HTLC outputs, which signs ALL|ANYONECANPAY (0x81).
 */
export function assetHtlcSighashType(
	channelType: Buffer | null | undefined
): 0x81 | 0x83 {
	return isFixedAssetHtlcChannel(channelType) ? 0x81 : 0x83;
}

/**
 * Check whether a negotiated channel_type includes option_scid_alias.
 *
 * BOLT 2 conditions the "MUST NOT allow incoming HTLCs using the real
 * short_channel_id" rule on the CHANNEL TYPE, not on announce_channel. A private
 * channel that did not negotiate option_scid_alias may still be addressed by its
 * real SCID, and peers routinely do so via invoice route hints.
 */
export function hasScidAliasChannelType(channelType: Buffer | null): boolean {
	if (!channelType || channelType.length === 0) return false;
	return FeatureFlags.fromBuffer(channelType).hasFeature(Feature.SCID_ALIAS);
}

/**
 * Refuse a proposed dual-funded (v2) channel_type before ANY state exists
 * for it, or return null when it is acceptable.
 *
 * BOLT 2 defines channel types as explicit even-bit combinations, so this
 * is an allow-list, not a bit filter: static_remotekey, optionally with
 * anchors_zero_fee_htlc_tx, optionally with scid_alias (+zero_conf, which
 * BOLT 9 makes dependent on scid_alias). Everything else is refused,
 * including option_taproot: taproot v2 signing is unimplemented (the
 * commitment stage fails closed), and a negotiation that is guaranteed to
 * die later must be refused at admission, before keys are derived, state
 * is retained or an ACCEPT_CHANNEL2 is sent.
 *
 * BOLT 2 makes channel_type REQUIRED on open_channel2 (unlike the legacy
 * open, where it is optional), so an absent or empty value is refused
 * outright, as is a non-minimal encoding (leading zero bytes): two
 * different byte strings for one type would let the echo check be
 * satisfied by a value the commitment dispatch reads differently.
 *
 * Every bit is additionally held to BOTH feature vectors when the caller
 * supplies them, per BOLT 2's rule that a channel_type must not carry
 * un-negotiated features (the default vector advertises scid_alias and
 * zero_conf, so this costs nothing between our own nodes; zero-conf
 * ACCEPTANCE stays separately gated on the trusted set where the type is
 * adopted). A vector the caller does not have (raw Channel harnesses,
 * manager-less drivers) skips only its own half of that check.
 */
export function validateV2ChannelType(
	channelType: Buffer | null | undefined,
	localFeatures?: FeatureFlags | null,
	remoteFeatures?: FeatureFlags | null
): string | null {
	if (!channelType || channelType.length === 0) {
		return 'open_channel2 requires a channel_type';
	}
	if (channelType[0] === 0) {
		return 'channel_type must use a minimal encoding';
	}
	const flags = FeatureFlags.fromBuffer(channelType);
	if (flags.hasFeature(Feature.OPTION_TAPROOT)) {
		return 'channel_type option_taproot is not supported for dual-funded (v2) channels';
	}
	// Only the even (compulsory) bits of the known combinations may appear;
	// any other bit, odd bits included, is an unknown type.
	const allowed = FeatureFlags.empty();
	allowed.setCompulsory(Feature.STATIC_REMOTE_KEY);
	allowed.setCompulsory(Feature.ANCHOR_ZERO_FEE_HTLC);
	allowed.setCompulsory(Feature.SCID_ALIAS);
	allowed.setCompulsory(Feature.ZERO_CONF);
	const mask = allowed.toBuffer();
	for (let i = 0; i < channelType.length; i++) {
		const bits = channelType[channelType.length - 1 - i];
		const permitted = i < mask.length ? mask[mask.length - 1 - i] : 0;
		if ((bits & ~permitted) !== 0) {
			return 'channel_type is not a recognized dual-funded (v2) combination';
		}
	}
	if (!flags.hasFeature(Feature.STATIC_REMOTE_KEY)) {
		return 'channel_type must include static_remotekey';
	}
	if (
		flags.hasFeature(Feature.ZERO_CONF) &&
		!flags.hasFeature(Feature.SCID_ALIAS)
	) {
		return 'channel_type zero_conf requires option_scid_alias';
	}
	if (flags.hasFeature(Feature.ANCHOR_ZERO_FEE_HTLC)) {
		if (
			localFeatures != null &&
			!localFeatures.hasFeature(Feature.ANCHOR_ZERO_FEE_HTLC)
		) {
			return 'channel_type anchors_zero_fee_htlc_tx was not negotiated: this node does not advertise it';
		}
		if (
			remoteFeatures != null &&
			!remoteFeatures.hasFeature(Feature.ANCHOR_ZERO_FEE_HTLC)
		) {
			return 'channel_type anchors_zero_fee_htlc_tx was not negotiated: the peer does not advertise it';
		}
	}
	if (
		localFeatures != null &&
		!localFeatures.hasFeature(Feature.STATIC_REMOTE_KEY)
	) {
		return 'channel_type static_remotekey was not negotiated: this node does not advertise it';
	}
	if (
		remoteFeatures != null &&
		!remoteFeatures.hasFeature(Feature.STATIC_REMOTE_KEY)
	) {
		return 'channel_type static_remotekey was not negotiated: the peer does not advertise it';
	}
	if (flags.hasFeature(Feature.SCID_ALIAS)) {
		if (
			localFeatures != null &&
			!localFeatures.hasFeature(Feature.SCID_ALIAS)
		) {
			return 'channel_type scid_alias was not negotiated: this node does not advertise it';
		}
		if (
			remoteFeatures != null &&
			!remoteFeatures.hasFeature(Feature.SCID_ALIAS)
		) {
			return 'channel_type scid_alias was not negotiated: the peer does not advertise it';
		}
	}
	if (flags.hasFeature(Feature.ZERO_CONF)) {
		if (localFeatures != null && !localFeatures.hasFeature(Feature.ZERO_CONF)) {
			return 'channel_type zero_conf was not negotiated: this node does not advertise it';
		}
		if (
			remoteFeatures != null &&
			!remoteFeatures.hasFeature(Feature.ZERO_CONF)
		) {
			return 'channel_type zero_conf was not negotiated: the peer does not advertise it';
		}
	}
	return null;
}

/**
 * BOLT 2: a channel whose type carries option_scid_alias MUST NOT be
 * announced. Returns the refusal, or null when the pairing is legal.
 * Callers with a channel_flags byte pass its announce bit (0x01).
 */
export function scidAliasAnnounceRefusal(
	channelType: Buffer | null | undefined,
	announceChannel: boolean
): string | null {
	if (!announceChannel) return null;
	if (!channelType || channelType.length === 0) return null;
	if (!FeatureFlags.fromBuffer(channelType).hasFeature(Feature.SCID_ALIAS)) {
		return null;
	}
	return 'a channel_type carrying option_scid_alias cannot be announced';
}

export enum ChannelState {
	NONE = 'NONE',
	SENT_OPEN = 'SENT_OPEN',
	SENT_ACCEPT = 'SENT_ACCEPT',
	SENT_FUNDING_CREATED = 'SENT_FUNDING_CREATED',
	SENT_FUNDING_SIGNED = 'SENT_FUNDING_SIGNED',
	AWAITING_FUNDING_CONFIRMED = 'AWAITING_FUNDING_CONFIRMED',
	AWAITING_CHANNEL_READY = 'AWAITING_CHANNEL_READY',
	/** Final peers exchanged channel_ready; payments remain gated. */
	CHANNEL_READY = 'CHANNEL_READY',
	NORMAL = 'NORMAL',
	SHUTTING_DOWN = 'SHUTTING_DOWN',
	NEGOTIATING_CLOSING = 'NEGOTIATING_CLOSING',
	AWAITING_REESTABLISH = 'AWAITING_REESTABLISH',
	DUAL_FUNDING_V2 = 'DUAL_FUNDING_V2',
	AWAITING_TX_SIGNATURES = 'AWAITING_TX_SIGNATURES',
	SPLICING = 'SPLICING',
	CLOSED = 'CLOSED',
	FORCE_CLOSED = 'FORCE_CLOSED',
	ERRORED = 'ERRORED'
}

export enum ChannelRole {
	OPENER = 'OPENER',
	ACCEPTOR = 'ACCEPTOR'
}

export enum HtlcDirection {
	OFFERED = 'OFFERED',
	RECEIVED = 'RECEIVED'
}

export enum HtlcState {
	PENDING = 'PENDING',
	COMMITTED = 'COMMITTED',
	FULFILLED = 'FULFILLED',
	FAILED = 'FAILED'
}

/**
 * Issue #2098, step 7: the terms of a forward with an asset leg as the node
 * kept them on the HTLC entries of its legs (IHtlcEntry.forwardTerms).
 */
export interface IHtlcForwardTerms {
	/**
	 * The next hop the onion named: for a forward by a quote, the short
	 * channel id the host claimed for it.
	 */
	shortChannelId: Buffer;
	/** What the onion asked the node to forward: what the outgoing leg is worth. */
	amountToForwardMsat: bigint;
	/**
	 * What the incoming leg is worth: the host's value of an incoming asset
	 * leg (incomingValueMsat), else the amount of the incoming HTLC. Absent
	 * until the host's terms are read, and when they were refused as
	 * malformed.
	 */
	incomingValueMsat?: bigint;
}

/** Whether two kept terms of a forward say the same. */
export function sameForwardTerms(
	a: IHtlcForwardTerms | undefined,
	b: IHtlcForwardTerms | undefined
): boolean {
	if (a === undefined || b === undefined) return a === b;
	return (
		a.shortChannelId.equals(b.shortChannelId) &&
		a.amountToForwardMsat === b.amountToForwardMsat &&
		a.incomingValueMsat === b.incomingValueMsat
	);
}

/** A copy of kept terms, so that no caller shares the entry's Buffer. */
export function copyForwardTerms(terms: IHtlcForwardTerms): IHtlcForwardTerms {
	return {
		shortChannelId: Buffer.from(terms.shortChannelId),
		amountToForwardMsat: terms.amountToForwardMsat,
		...(terms.incomingValueMsat !== undefined
			? { incomingValueMsat: terms.incomingValueMsat }
			: {})
	};
}

export interface IHtlcEntry {
	id: bigint;
	amountMsat: bigint;
	paymentHash: Buffer;
	cltvExpiry: number;
	onionRoutingPacket: Buffer;
	direction: HtlcDirection;
	state: HtlcState;
	/**
	 * Route blinding (BOLT 2/4): blinding_point received in (or sent with) the
	 * update_add_htlc. Present when this HTLC enters a blinded path; a downstream
	 * blinded hop uses it to derive its blinded node key for onion processing.
	 */
	blindingPoint?: Buffer;
	/**
	 * OFFERED entries the peer fulfilled: the preimage its update_fulfill_htlc
	 * revealed, checked against paymentHash. It is stored on the entry so it
	 * reaches disk in the same channel row as the FULFILLED state (issue 295).
	 * The node-level preimage and forward bookkeeping can land in a later
	 * commit, and a node killed between the two would otherwise restart
	 * knowing the HTLC was fulfilled but holding no preimage to settle the
	 * upstream leg with. handleReestablish re-emits HTLC_FULFILLED from it.
	 */
	paymentPreimage?: Buffer;

	/**
	 * BOLT 2 two-phase updates — OUR side of an update the PEER has not yet
	 * irrevocably committed. The peer only bakes an update of ours into its
	 * signatures over OUR commitment after it has revoked a commitment of its
	 * own covering the update; until then, commitments the peer signs (and
	 * that we verify with buildLocalCommitment) legitimately EXCLUDE it.
	 *
	 * addRemoteCommitted (OFFERED entries we added): false from addHtlc until
	 * the peer's revoke_and_ack for our commitment_signed covering the add.
	 * While false, buildLocalCommitment omits the HTLC output and returns the
	 * provisionally-deducted amount to our balance.
	 *
	 * removalRemoteCommitted (FULFILLED/FAILED entries): false from OUR
	 * update_fulfill/fail (RECEIVED direction) or from receiving the peer's
	 * (OFFERED direction) until the peer's revoke_and_ack for our
	 * commitment_signed covering the removal. While false on a RECEIVED entry,
	 * buildLocalCommitment still includes the HTLC (the peer's signatures do).
	 * The removal's balance movement is finalized (and the entry deleted) only
	 * once it is no longer false.
	 *
	 * commitCoverPending: stamp set by signCommitment on every entry whose
	 * phase the in-flight commitment advances; the answering revoke_and_ack
	 * promotes the flags above and clears it.
	 *
	 * MIRROR SIDE — the PEER's updates that WE have not revoked for yet. We may
	 * only bake a peer update into commitments WE sign (buildRemoteCommitment)
	 * after we have revoked our own prior commitment in response to the peer's
	 * commitment_signed covering that update; the peer builds its own local
	 * commitment WITHOUT the update until it holds our revoke_and_ack, so
	 * signing it in early produces "Bad commit_sig" at the peer (observed live
	 * vs CLN when its update_fail interleaved with its revoke_and_ack).
	 *
	 * addLocallyRevoked (RECEIVED entries the peer added): false from
	 * handleUpdateAddHtlc until we revoke for the peer's covering
	 * commitment_signed. While false, buildRemoteCommitment omits the HTLC and
	 * returns the peer's provisionally-deducted amount. So does the force-close
	 * rebuild of OUR commitment (buildLocalCommitment signedLocal=true): the
	 * signature we hold was made before the add, and the same handler that
	 * stores the covering signature clears the flag (issue #1295).
	 *
	 * removalLocallyRevoked (OFFERED entries the peer fulfilled/failed): false
	 * from handleUpdateFulfill/FailHtlc until we revoke for the covering
	 * commitment_signed. While false, buildRemoteCommitment still includes the
	 * HTLC.
	 *
	 * addRemotelyRevoked (RECEIVED entries the peer added): false from
	 * handleUpdateAddHtlc until the peer's revoke_and_ack for a
	 * commitment_signed of ours that carries the add. Only then is the add in
	 * a commitment of the peer's that it cannot go back on, so only then may
	 * we forward or settle it (see receivedAddIrrevocablyCommitted).
	 *
	 * addCoverPending: the same stamp as commitCoverPending, for that one
	 * phase. It is kept apart because we may remove a received add before the
	 * peer's answering revoke_and_ack, and a shared stamp would then promote
	 * our unsigned removal instead.
	 *
	 * All are optional: absent (legacy persisted states and hand-built
	 * fixtures) means "already committed/revoked" — the pre-two-phase behavior.
	 */
	addRemoteCommitted?: boolean;
	removalRemoteCommitted?: boolean;
	commitCoverPending?: boolean;
	addLocallyRevoked?: boolean;
	removalLocallyRevoked?: boolean;
	addRemotelyRevoked?: boolean;
	addCoverPending?: boolean;

	/**
	 * OFFERED entries: false from addHtlc until a commitment_signed we accepted
	 * covered a local commitment carrying this add. That is one message LATER
	 * than addRemoteCommitted, which the peer's revoke_and_ack sets: in between,
	 * the peer holds the add on its own commitment while the signature we store
	 * still covers a commitment without it.
	 *
	 * Only the force-close rebuild (buildLocalCommitment signedLocal=true) needs
	 * the distinction — it must reproduce the commitment the STORED signature
	 * covers, and an add from inside that window is not in it (issue #643).
	 * Optional for the same reason as the flags above: absent means "already
	 * signed", so legacy persisted entries keep the old reading.
	 *
	 * The same stamp bounds the retention at the other end: the rebuild keeps
	 * an offered output whose removal the peer has not signed away yet (issue
	 * #634), and an add the peer removed before it had ever been signed in has
	 * no such output to keep.
	 */
	addRemoteSigned?: boolean;

	/**
	 * RECEIVED entries: set once handleRevokeAndAck has handed this HTLC to the
	 * node layer with an HTLC_FORWARDED action. The dispatch is edge-triggered
	 * (once per HTLC), not level-triggered: an entry stays COMMITTED for as long
	 * as the forward is in flight downstream, so without this marker every later
	 * revoke_and_ack on the channel re-dispatches it and the node layer offers a
	 * duplicate outgoing HTLC for one inbound payment.
	 *
	 * Persisted, because the node layer has no dedup of its own: an unpersisted
	 * marker would re-dispatch every in-flight HTLC on each restart and offer a
	 * duplicate outgoing one. The cost is that the marker reaches disk before the
	 * node layer has acted, so a restart in that window would strand the HTLC.
	 * LightningNode.redispatchUnresolvedReceivedHtlcs closes that window on
	 * startup by re-dispatching committed received HTLCs that have no durable
	 * resolution in flight.
	 *
	 * Optional: absent (legacy persisted states and hand-built fixtures) means
	 * "not yet dispatched", so an entry written before this field existed is
	 * dispatched by the next revoke_and_ack rather than being skipped forever.
	 */
	forwardEmitted?: boolean;
	/**
	 * Issue #2098: the node wrote that it is asking its host about forwarding
	 * this received HTLC over an asset channel (prepareForward), before it
	 * asked. Persisted with the channel's row, so a node that stopped before
	 * it kept the host's answer knows it asked: it asks again only while the
	 * forward still passes the checks made before the ask, and otherwise tells
	 * the host that the outgoing leg was never offered. Only on a received
	 * HTLC, and only while the switch for asset forwards is on. A build that
	 * does not know the field drops it.
	 */
	forwardAsked?: boolean;
	/**
	 * Issue #2098, step 5: on a received HTLC, its host took on forwarding it
	 * (prepareForward answered with terms), or was told that the outgoing
	 * leg was never offered, and is to be told how this leg ends
	 * (onForwardLegResolved). Written only for a host that supplies that
	 * hook, and taken away once the leg's end is kept in the channel's row
	 * (IChannelState.forwardLegEnds). A build that does not know the field
	 * drops it.
	 */
	forwardTaken?: boolean;
	/**
	 * Issue #2098, step 5: on an offered HTLC, the incoming HTLC of the
	 * forward with an asset leg it is the outgoing leg of, for a host that is
	 * to be told how this leg ends (onForwardLegResolved). Kept until that end
	 * is kept in the channel's row. A build that does not know the field
	 * drops it.
	 */
	forwardOf?: { channelId: Buffer; htlcId: bigint };
	/**
	 * Issue #2098, step 7: what the node kept of the terms of the forward
	 * with an asset leg this HTLC is a leg of, to tell its host with the
	 * leg's end and to write the forward into the forwarding history. On a
	 * received HTLC, the next hop and the amount to forward are written with
	 * the mark that the node asks (forwardAsked), and what the incoming leg
	 * is worth with the mark that its host took the forward on
	 * (forwardTaken). On an offered HTLC all three are written with the add,
	 * whatever hooks the host supplies. A build that does not know the field
	 * drops it.
	 */
	forwardTerms?: IHtlcForwardTerms;
	/**
	 * Issue #2240: on an offered HTLC, the forwarding history row of the
	 * forward with an asset leg it is the outgoing leg of, kept when the
	 * incoming leg settled before the peer's fulfil of this one stood here: a
	 * restart settles from the stored preimage, and the peer sends its fulfil
	 * again only at the reestablish. The row is written with that fulfil, in
	 * the write that turns this into 'written', which stays until the HTLC
	 * leaves: the incoming leg may still have to settle, and writes no second
	 * row. A build that does not know the field drops it.
	 */
	forwardRowOwed?: ForwardingRow | 'written';
	/**
	 * FFOR Variant D (section 9.5.1 step 3): this HTLC is a voucher of the
	 * channel's epoch, recognised from the book by (id, amount, hash, cltv).
	 * On R it is parked: never dispatched to the node's onion path, never
	 * fulfilled or failed except by the epoch's own drain or unwind. On S it
	 * marks the offered voucher for the same bookkeeping. Persisted.
	 */
	fforVoucher?: boolean;
	/**
	 * FFOR Variant D (section 9.5.1 step 3): a peer add inside the voucher
	 * round window that did not match the book. Parked like a voucher (never
	 * dispatched to the onion path) and failed by the round's unwind once the
	 * channel is synchronized. Persisted.
	 */
	fforMismatch?: boolean;
	/**
	 * Admission-time classification (issue 410): this received HTLC was dust
	 * and pushed total dust exposure past MAX_DUST_HTLC_EXPOSURE_MSAT when it
	 * was admitted, so the node fails it back once committed (BOLT 2: SHOULD
	 * fail such an HTLC once it's committed, SHOULD NOT reveal a preimage).
	 * Stamped at admission because the exposure total is order-dependent:
	 * within a synchronously dispatched batch, earlier entries settle before
	 * later ones are checked, so a dispatch-time recomputation would let the
	 * HTLC that crossed the ceiling slip under it. Persisted so a restart
	 * replay answers identically.
	 */
	dustExposureFailback?: boolean;
	/**
	 * Admission-time classification (issue #1009): this received HTLC's
	 * cltv_expiry was at or below our chain tip when it was admitted, so the
	 * node fails it back once committed (expiry_too_soon as a forwarder,
	 * incorrect_or_unknown_payment_details as the final hop) and never settles
	 * it. Stamped at admission because the tip is ours alone and the peer
	 * cannot be blamed for it; persisted so a restart replay answers
	 * identically.
	 */
	expiredOnArrival?: boolean;
	/**
	 * Admission-time classification (issue #1020): this received HTLC was
	 * admitted inside the funder-fee band. We fund the channel, and by the
	 * sender's own view of our commitment (the one eclair, LND and CLN price
	 * before offering an add) our commitment fee could no longer be met above
	 * our reserve once this HTLC was in, but under the dearest reading of the
	 * live state our output still survived, so the add was taken rather than
	 * failing the channel, and the node fails it back once committed (BOLT 4:
	 * temporary_channel_failure forwarding, incorrect_or_unknown_payment_
	 * details at the final hop). The band's bound holds per add on the live
	 * state; across a fee-rate promotion or an add of our own the sign-time
	 * backstop (funderOutputTrimmedRefusal, htlc-policy.ts) holds it instead.
	 * Stamped at admission for the same reason as dustExposureFailback: the
	 * classification is order-dependent within a batch, and a restart replay
	 * must answer identically. Persisted.
	 */
	funderFeeFailback?: boolean;
	/**
	 * Asset channels: the host's provider refused this HTLC of the peer
	 * (validateHtlc threw). Stamped at admission and stored, like the stamps
	 * above, so that a restart gives the same answer: the node fails the
	 * HTLC back once it is committed and never settles it.
	 */
	auxiliaryRefused?: boolean;
	/**
	 * Admission-time provenance (issue #469): this received HTLC entered the
	 * channel while a restriction that disarms its on-chain enforcement was
	 * already standing: the recency hold (restoreRecencyUnproven, or the
	 * reestablish hold of issue #907, isRecencyUnproven), or the peer's
	 * proven revocation of our current commitment (restoreRevokedRisk,
	 * issues #905 and #915). The node fails it back once committed rather than
	 * settling it. Stamped at admission because that is the fact the policy
	 * turns on: an HTLC already committed in the capsule predates the hold,
	 * still settles off chain, and must not be mistaken for a new one when
	 * redispatchUnresolvedReceivedHtlcs replays it after a restart. Persisted
	 * so the refusal survives a crash between the commit and the fail-back.
	 */
	addedWhileRestoreUnproven?: boolean;
	/**
	 * Admission-time provenance (issue #593): this received HTLC entered the
	 * channel while its funding-missing quarantine (fundingUnaccounted) was
	 * already standing, so the node fails it back once committed rather than
	 * settling it. Same shape and same reason as the field above: an HTLC
	 * committed before the quarantine still settles off chain, and the
	 * redispatch after a restart must be able to tell the two apart. Persisted
	 * so the refusal survives a crash between the commit and the fail-back.
	 */
	addedWhileFundingUnaccounted?: boolean;
	/**
	 * Admission-time provenance (issue #2248): this received HTLC entered the
	 * channel while an adopted zero-conf splice it stands on was held on a
	 * confirmed competing spend, soft or full. The node fails it back once
	 * committed and never forwards or settles it, even if the hold has lifted
	 * by then: the hold is decided on the chain alone and may come back, and a
	 * fail-back costs us nothing. Persisted for the same reason as the two
	 * fields above.
	 */
	addedWhileFundingConflicted?: boolean;
	/**
	 * Custom records (TLV types at or above 65536) that came with the add,
	 * kept until the HTLC resolves. Only ever present on a channel with
	 * auxiliary state, where they carry the asset side of the HTLC.
	 */
	customRecords?: CustomRecords;
	/** The asset amount of this HTLC, as the auxiliary provider read it from the records. */
	auxiliaryAmount?: bigint;
}

/**
 * Whether a received add is irrevocably committed (BOLT 2): we revoked for
 * the peer's commitment_signed that covers it, and the peer revoked for ours.
 * Nothing may forward or settle it before then. COMMITTED alone does not say
 * this, because signCommitment flips every PENDING entry, including a peer add
 * the commitment it signs leaves out.
 */
export function receivedAddIrrevocablyCommitted(entry: IHtlcEntry): boolean {
	return (
		entry.state === HtlcState.COMMITTED &&
		entry.addLocallyRevoked !== false &&
		entry.addRemotelyRevoked !== false
	);
}

/**
 * Minimal record of one HTLC as it appeared in a specific (now potentially
 * revoked) remote commitment — enough to reconstruct its output witness script
 * for a penalty sweep after the live HTLC has been settled and forgotten.
 */
export interface IHtlcSnapshotEntry {
	paymentHash: Buffer;
	amountMsat: bigint;
	cltvExpiry: number;
	direction: HtlcDirection;
}

export interface IChannelConfig {
	dustLimitSatoshis: bigint;
	maxHtlcValueInFlightMsat: bigint;
	channelReserveSatoshis: bigint;
	htlcMinimumMsat: bigint;
	toSelfDelay: number;
	maxAcceptedHtlcs: number;
	feeratePerKw: number;
}

/** BOLT 2: Maximum allowed number of pending HTLCs per direction */
export const MAX_ACCEPTED_HTLCS = 483;

/** BOLT 2: maximum channel funding without wumbo. The spec bound is
 *  funding_satoshis < 2^24, so the largest VALID value is 2^24 - 1. */
export const MAX_FUNDING_SATOSHIS = 16777215n;

/** Funding ceiling when option_wumbo (large_channels, bit 18) is negotiated:
 *  10 BTC. Wumbo lifts the 2^24 cap, but an unbounded channel is a fat-finger
 *  and fund-concentration hazard, so a sane absolute ceiling remains. */
export const MAX_WUMBO_FUNDING_SATOSHIS = 1_000_000_000n;

/** Dust limit matching LND's DustLimitForSize(UnknownWitnessSize) = 354 sat.
 *  LND requires: 354 <= dustLimit <= 1062, and
 *  min(ourReserve, theirReserve) >= max(ourDust, theirDust).
 *  Using 354 ensures compatibility with LND's own 354 dust limit. */
export const MIN_DUST_LIMIT_SATOSHIS = 354n;

/** Upper bound on a peer-proposed dust limit, matching LND's own cap
 *  (354 <= dustLimit <= 1062). A dust limit above this is not a genuine
 *  "too-small-to-create" threshold: an unbounded value lets an acceptor trim
 *  our to_remote output out of every commitment we sign (see FS-1). */
export const MAX_DUST_LIMIT_SATOSHIS = 1062n;

/** The minimum_depth we advertise as acceptor, and the least a v2 opener
 *  waits on a funding transaction that can carry the accepter's inputs. */
export const DEFAULT_MINIMUM_DEPTH = 3;

/** Upper bound on a peer's minimum_depth, matching LDK's max_minimum_depth.
 *  The funder's coins are locked in the 2-of-2 until that depth, so an
 *  unbounded value holds them until a force close. */
export const MAX_MINIMUM_DEPTH = 144;

/** Largest value encodable in a wire u64 field. */
export const U64_MAX = 0xffffffffffffffffn;

/** Default channel configuration */
export const DEFAULT_CHANNEL_CONFIG: IChannelConfig = {
	dustLimitSatoshis: 354n,
	// "No artificial limit" (CLN advertises the same U64 max). The value is
	// advertised as configured on every open/accept path, v1 and v2, and is
	// never clamped to capacity: the advertisement is immutable for the life
	// of the channel while capacity is not (splice), so clamping at open
	// would bake the initial capacity in as a permanent ceiling. Peers take
	// min(capacity, value) as the effective limit, balance/reserve rules
	// bound what can actually be in flight, and the gossip htlc_maximum_msat
	// is clamped to current capacity at channel_update build time. A fixed
	// default here (formerly 500k sat) capped the usable in-flight amount of
	// every larger channel: CLN and LDK compute effective capacity as
	// min(capacity, this value), so a wumbo channel was treated as a 500k-sat
	// one and peers with a min-capacity policy above it rejected our opens at
	// any funding size.
	maxHtlcValueInFlightMsat: U64_MAX,
	channelReserveSatoshis: 10_000n,
	htlcMinimumMsat: 1_000n,
	toSelfDelay: 144,
	maxAcceptedHtlcs: 483,
	feeratePerKw: 253
};

/** Result type for ChannelManager operations that may fail. */
export interface ChannelResult {
	ok: boolean;
	actions: import('./channel-actions').ChannelAction[];
	error?: string;
	/**
	 * Set on a refused addHtlc that admitted nothing: no HTLC id was spent
	 * and the channel is as it was. A caller that reserved something for the
	 * exact HTLC id it expected releases it on this.
	 */
	admissionRejected?: boolean;
	/**
	 * The batch's messages did not reach the wire. Either a failed persist
	 * withheld them, which only a reconnect retries, or the quorum durability
	 * barrier parked them, which a refused release then drops. Set by the entry
	 * points whose caller has an obligation riding on the send actually leaving.
	 */
	sendsWithheld?: boolean;
	/**
	 * Information only: the batch committed its state and the quorum
	 * durability barrier parked its sends, which leave in order once the
	 * guardian receipt arrives. Not a refusal, and not sendsWithheld: the
	 * entry points that keep the two apart (the FFOR drives, fulfillHtlc)
	 * set this one for a hold and that one for a failed persist.
	 */
	sendsHeld?: boolean;
	/**
	 * The refusal's condition ends on its own, so the same request can succeed
	 * later. Carried from the refusing channel arm's ERROR action (issue #633);
	 * absent means permanent.
	 */
	transient?: boolean;
	/** Why the refusing channel arm refused, when it says (ChannelErrorCode). */
	code?: import('./channel-actions').ChannelErrorCode;
}

export {
	BITCOIN_CHAIN_HASH,
	REGTEST_CHAIN_HASH,
	SIGNET_CHAIN_HASH,
	TESTNET_CHAIN_HASH
} from '../chain/hashes';
