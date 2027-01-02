/**
 * Payment records, kept apart from node/types so storage and recovery can
 * name them without importing the node layer. Re-exported from node/types.
 */

import type { IRoute } from '../gossip/types';

export enum PaymentStatus {
	PENDING = 'PENDING',
	COMPLETED = 'COMPLETED',
	FAILED = 'FAILED'
}

export enum PaymentDirection {
	OUTGOING = 'OUTGOING',
	INCOMING = 'INCOMING'
}

export interface IPayAllBudget {
	debitMsat: bigint;
	maxFeeMsat: bigint;
}

export interface IPayAllQuote extends IPayAllBudget {
	minRecipientMsat: bigint;
	routeFound: boolean;
	remainderMsat: bigint;
	searchExhausted: boolean;
}

/** Planned figures while pending; exact settled figures when completed. */
export interface IPayAllPayment extends IPayAllBudget {
	deliveredMsat: bigint;
	feeMsat: bigint;
	/** Unspent part of the approved debit, excluding reserves and later receipts. */
	remainderMsat: bigint;
}

/**
 * Why a payment that is still PENDING has an outcome this wallet cannot
 * learn. Written by a capsule restore that left out the channel of one of
 * its HTLCs (`omitAuxiliaryChannels`): the peer still has that channel, so
 * the HTLC may have been settled or failed since, and nothing this wallet
 * holds will say which.
 */
export interface IPaymentUnresolved {
	code: 'CHANNEL_OMITTED_AT_RESTORE';
	/** The channels left out that carried an HTLC of it, as channel id hex. */
	channelIds: string[];
}

/** One way of a payment of the node to itself: out of it, or back in. */
export interface IPaymentLeg {
	/** The channel, as hex. */
	channelId: string;
	/** The bitcoin that its HTLC carries. */
	msat: bigint;
	/** The units that its HTLC carries, where it goes over an asset channel. */
	units?: { assetId: string; units: bigint }[];
	/** The way in: the peer took it back on the chain after it was taken. */
	lost?: true;
}

/**
 * Both ways of a payment of the node to itself
 * (`ISendToRouteOptions.toItself`). Neither received nor sent: what it cost
 * is the fee.
 */
export interface IPaymentItself {
	out: IPaymentLeg;
	/** Present once it has come in. */
	in?: IPaymentLeg;
	/**
	 * What is still to come in, until it was taken or the payment failed. The
	 * preimage is kept here, apart from those that the node knows, so nothing
	 * that fulfils, claims or proves with them has it before.
	 */
	due?: {
		preimage: Buffer;
		/** Whether the way names units, or bitcoin. */
		units: boolean;
	};
	/** What the nodes between keep, by the worth that the route carries. */
	feeMsat: bigint;
	/**
	 * Present on a FAILED record that nothing came in for: `out`, it never
	 * left, or the chain gave it back; `in`, it left, and the nodes between
	 * or this one did not take it further.
	 */
	failed?: 'out' | 'in';
}

export interface IPaymentInfo {
	payAll?: IPayAllPayment;
	/**
	 * Present on a payment of the node to itself, and only there. The record
	 * is an OUTGOING one: COMPLETED says that both ways happened, FAILED that
	 * neither did, or with `in.lost` that the way in was lost on the chain. One
	 * with neither `failed` nor `in` says that only the way out happened.
	 */
	itself?: IPaymentItself;
	paymentHash: Buffer;
	preimage?: Buffer;
	amountMsat: bigint;
	/**
	 * The msat that left this node, fees included, when amountMsat is not
	 * that figure. A single-path send records its first-hop amount in
	 * amountMsat, so it needs nothing here; an MPP send records the invoice
	 * amount there and the sum of its parts' first-hop amounts here, written
	 * with the record's first persist. A part refused at dispatch is not
	 * subtracted, so this can overstate by that part.
	 */
	sentMsat?: bigint;
	/**
	 * The msat this node was credited for an incoming payment, the sum of the
	 * HTLCs it settled, when amountMsat is not that figure. amountMsat stays
	 * the invoice (or onion-declared) amount the payment was validated
	 * against. A JIT skim settles HTLCs short of it by the LSP's opening fee,
	 * and an overpaying sender's HTLCs exceed it.
	 */
	receivedMsat?: bigint;
	/**
	 * Asset channels: this payment was carried by HTLCs that hold asset
	 * units, so its amounts are not bitcoin that moved and it does not
	 * belong in a bitcoin total. Present, and true, only then.
	 */
	auxiliary?: true;
	/**
	 * Asset channels, OUTGOING: what the payment is worth to the payee, the
	 * final amount of its route, which is what the payee's own record has
	 * in amountMsat. amountMsat here stays the bitcoin the HTLCs carried.
	 */
	auxiliaryValueMsat?: bigint;
	/**
	 * Present only on a PENDING record that this wallet can no longer
	 * follow. Such a record is never failed by a clock or by a call, is
	 * never reported as paid, and is not sent for again; it leaves the
	 * mark only by an HTLC on a channel the wallet holds settling it.
	 */
	unresolved?: IPaymentUnresolved;
	status: PaymentStatus;
	direction: PaymentDirection;
	route?: IRoute;
	sharedSecrets?: Buffer[];
	failureCode?: number;
	failureSourceIndex?: number;
	/**
	 * Why a payment failed when no onion failure code is available: it failed
	 * LOCALLY, before the HTLC ever reached the network, or a peer's failure came
	 * back undecryptable. Without this a local failure is indistinguishable from a
	 * remote one, since both surface only as an absent failureCode.
	 */
	failureReason?: string;
	retryCount?: number;
	/**
	 * Block height this attempt converted its relative route CLTV deltas against.
	 * A payee reporting a height at or below this cannot be telling us anything
	 * new, so it is what a height-skew failure must be judged against, not our
	 * live height.
	 */
	cltvBaseHeight?: number;
	/**
	 * OUTGOING: the ceiling that this payment was sent with
	 * (`ISendPaymentOptions.maxCltvExpiryHeight`): no HTLC of it expires above
	 * this height, by which the sender needs its outcome. Stored before the
	 * first HTLC leaves. Absent where the payment was sent without one, and on
	 * a record of 0.47.14 or earlier.
	 */
	maxCltvExpiryHeight?: number;
	createdAt: number;
	completedAt?: number;
	/**
	 * The received HTLCs (`channelIdHex:htlcId`) that completed an incoming
	 * payment. A restart redispatch fulfills only these for a completed hash;
	 * any other HTLC for it is a replay.
	 */
	settledHtlcs?: string[];
	metadata?: Record<string, string>;
}
