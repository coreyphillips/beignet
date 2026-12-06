/**
 * Forwards with an asset leg (issue #2098): which HTLCs a node asks its host
 * about when it is to forward one and either leg is an asset leg, what the
 * host may answer, and what the host is told when each leg ends.
 *
 * Run from the build whose `AUXILIARY_CHANNELS_API.surfaces` names the
 * part as `prepareForward`. A node asks its host only when the host
 * supplies `prepareForward`; one that does not refuses every forward with
 * an asset leg before anything is offered, as builds before did. The
 * contract in full, with what the engine checks whatever the host answers
 * and how each leg ends on the chain, is in docs/EXTENSIONS.md, under
 * "Forwards with an asset leg".
 *
 * A leg is an asset leg when its HTLC belongs to an asset channel: the
 * incoming HTLC when it carries units or came in on an asset channel, and
 * the outgoing HTLC when it leaves over an asset channel, which offers no
 * HTLC without units. A leg that is not an asset leg is a bitcoin leg.
 */

import type { CustomRecords } from '../message/custom-records';
import type { IAssetUpdateAmount } from './asset-splice-update-provider';

/** The HTLC a forward came in on, irrevocably committed on its channel. */
export interface IAuxiliaryForwardIncoming {
	channelId: Buffer;
	peerPubkey: string;
	htlcId: bigint;
	/** The bitcoin the HTLC carries on the wire: for an asset leg, its carrier. */
	wireAmountMsat: bigint;
	cltvExpiry: number;
	/** The asset units the HTLC carries. Absent for a plain bitcoin HTLC. */
	auxiliaryAmount?: bigint;
	/**
	 * The custom records it was added with. Empty for a plain bitcoin HTLC,
	 * and for an HTLC of a channel of the private splice profile.
	 */
	customRecords: CustomRecords;
	/** It came in on an asset channel. */
	auxiliaryChannel: boolean;
	/**
	 * #2187 Step 5a: 'profile' when it came in on an asset channel of the
	 * private splice profile; absent otherwise, the overlay's included.
	 */
	kind?: 'profile';
	/**
	 * #2187 Step 5a: the units it carries by issuance, present only for an
	 * HTLC of a channel of the private splice profile.
	 */
	allocations?: readonly IAssetUpdateAmount[];
	/**
	 * #2187 Step 5a: the record its add carried for the host, present only
	 * for an HTLC of a channel of the private splice profile whose add
	 * carried a non-empty one.
	 */
	hostRecord?: Buffer;
}

/** A channel of the node that a forward's next hop names. */
export interface IAuxiliaryForwardChannel {
	channelId: Buffer;
	peerPubkey: string;
	/** It is an asset channel. */
	auxiliaryChannel: boolean;
	/**
	 * #2187 Step 5a: 'profile' for an asset channel of the private splice
	 * profile; absent otherwise, the overlay's included.
	 */
	kind?: 'profile';
}

/**
 * A forward the host is asked about (`IAuxiliaryChannelConfig.prepareForward`):
 * bitcoin in and asset out, asset in and bitcoin out, asset in and asset
 * out, or a forward whose next hop is a short channel id the node has no
 * channel for, which only the host can say is one of its own (the id a
 * quote of the host's gave to the hint of an asset invoice).
 */
export interface IAuxiliaryForwardRequest {
	paymentHash: Buffer;
	incoming: IAuxiliaryForwardIncoming;
	/** The next hop the onion names. */
	shortChannelId: Buffer;
	/**
	 * What the onion asks the node to forward. The outgoing leg is worth this
	 * much, whatever it carries on the wire.
	 */
	amountToForwardMsat: bigint;
	/** The expiry the onion asks of the outgoing HTLC, a block height. */
	outgoingCltvExpiry: number;
	/**
	 * The channel of the node that `shortChannelId` names, by an alias or, when
	 * its type lacks `option_scid_alias`, by its real id. Absent when the node
	 * has none: the forward then goes on only over an asset channel the host
	 * names for the id.
	 */
	outgoing?: IAuxiliaryForwardChannel;
}

/**
 * What the host answers for a forward it takes on: exactly the fields the
 * forward's legs call for, and no other. None of them lifts a check of the
 * engine's own.
 */
export interface IAuxiliaryForwardTerms {
	/**
	 * The asset channel a short channel id of the host's stands for, and the
	 * peer of that channel. Given when the request has no `outgoing`, and only
	 * then. It has to be an asset channel of this node with that peer.
	 */
	outgoingChannel?: { channelId: Buffer; peerPubkey: string };
	/**
	 * What the incoming HTLC is worth, in millisatoshis, above zero and within
	 * a u64. Given when the incoming leg is an asset leg, and only then. It
	 * stands where the incoming amount stands in the node's fee check.
	 */
	incomingValueMsat?: bigint;
	/**
	 * The outgoing HTLC, given when the outgoing leg is an asset leg and only
	 * then: the custom records that carry its units (at least one, each of a
	 * type at or above 65536), made by the host to hold units worth
	 * `amountToForwardMsat` at its own rate, and the bitcoin it carries on the
	 * wire, its carrier.
	 *
	 * #2187 Step 5a: over an asset channel of the private splice profile
	 * (`outgoing.kind: 'profile'`, or an `outgoingChannel` of the profile),
	 * the units go in `allocations` instead: 1 to 483 distinct issuances,
	 * each with 1 to 2^64 - 1 units, with an optional `hostRecord` of at
	 * most 1,024 bytes for the peer's host, and `customRecords` an empty map
	 * (absent is taken too). Never both forms.
	 */
	outgoingHtlc?: {
		customRecords: CustomRecords;
		wireAmountMsat: bigint;
		allocations?: readonly IAssetUpdateAmount[];
		hostRecord?: Buffer;
	};
}

/**
 * The end of one leg of a forward the host took on
 * (`IAuxiliaryChannelConfig.onForwardLegResolved`).
 */
export interface IAuxiliaryForwardLegResolution {
	paymentHash: Buffer;
	/** The forward, by the HTLC it came in on. */
	incomingChannelId: Buffer;
	incomingHtlcId: bigint;
	/** Which leg ended. */
	leg: 'incoming' | 'outgoing';
	/**
	 * The channel of the leg that ended. For an outgoing leg never offered,
	 * the channel the node found or the host named for it, and absent when
	 * there was neither.
	 */
	channelId?: Buffer;
	/** The id of its HTLC on that channel. Absent for a leg never offered. */
	htlcId?: bigint;
	/**
	 * `fulfilled` or `failed`. `never-offered` is for an outgoing leg whose
	 * HTLC never entered its channel. Either the host answered with terms and
	 * the node refused them as malformed or a check of its own refused the
	 * forward. Or the node stopped before it kept the host's answer and did
	 * not ask again, because the forward no longer passed the checks made
	 * before the ask or the incoming channel could no longer settle the HTLC.
	 */
	outcome: 'fulfilled' | 'failed' | 'never-offered';
	/** It ended on the chain, and not by a message in its channel. */
	onChain: boolean;
	/** The asset units its HTLC carried. Absent for a bitcoin leg. */
	auxiliaryAmount?: bigint;
	/**
	 * #2187 Step 5a: the units of a leg of the private splice profile that
	 * was offered, by issuance (`auxiliaryAmount` is their sum). Absent for a
	 * leg never offered and for a bitcoin leg.
	 */
	allocations?: readonly IAssetUpdateAmount[];
	/**
	 * The custom records its HTLC carried. Empty for a bitcoin leg and for a
	 * leg of the private splice profile.
	 */
	customRecords: CustomRecords;
	/**
	 * The next hop the onion named, as the request gave it
	 * (`IAuxiliaryForwardRequest.shortChannelId`): for a forward by a quote,
	 * the short channel id the host claimed for it. The same on both legs
	 * of a forward. Absent only on the end of a forward a build before this
	 * field asked about.
	 */
	shortChannelId?: Buffer;
	/**
	 * What the leg was worth as the node counted it, in millisatoshis: for
	 * an incoming asset leg the host's value of it (`incomingValueMsat`),
	 * for an incoming bitcoin leg the amount its HTLC carried, and for an
	 * outgoing leg, never offered included, the amount the onion asked the
	 * node to forward. Absent on an incoming asset leg whose terms were
	 * refused as malformed, or whose answer a stop lost before it was kept,
	 * and on the end of a forward a build before this field asked about.
	 */
	valueMsat?: bigint;
	/**
	 * Only on a failed incoming leg: the node had claimed it with the
	 * preimage, in a fulfil made in the channel or in a claim it signed for
	 * the chain, and the payer took the output back all the same. Such a leg
	 * may have been told `fulfilled` before.
	 */
	preimageRevealed?: true;
}
