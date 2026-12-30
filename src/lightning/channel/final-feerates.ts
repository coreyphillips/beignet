/**
 * The feerates of a plain final channel under mainnet's rules
 * (`underMainnetRules`), in sat/kw: what it opens with, what it takes from a
 * peer, and how its opener follows the fee estimate while it lives.
 *
 * The opener pays the commitment's fee for the channel's whole life, and a
 * commitment that a peer cannot be asked to sign again keeps the rate it has.
 * So the rate is held in a narrow band: enough to be relayed, and not so much
 * that an estimate which lies takes a small channel.
 */
import {
	MIN_FEERATE_PER_KW,
	satPerVbyteToSatPerKw,
	type IFeeEstimate
} from '../chain/types';
import { ANCHOR_TOTAL_COST } from '../script/anchor';
import { calculateCommitmentFee } from './commitment-builder';

/** 10 sat/vB: a child pays for a commitment that needs more. */
export const MAX_COMMITMENT_FEERATE = 2_500;
/** 500 sat/vB, the most an opening's funding takes from an estimate by itself, and a claim at all. */
export const MAX_ESTIMATED_FUNDING_FEERATE = 125_000;
/** 1,000 sat/vB, the most a caller may name for it. */
const MAX_NAMED_FUNDING_FEERATE = 250_000;
/** The most an acceptor takes for the commitment, the ceiling update_fee has. */
const MAX_OFFERED_COMMITMENT_FEERATE = 100_000;
/** The wallet asks at each block, and two hours without one are rare. */
export const MAX_ESTIMATE_AGE_MS = 2 * 60 * 60 * 1000;
/** An opener sends one update in this many blocks at most. */
export const FEE_UPDATE_BLOCKS = 6;
/** How long a channel has to be far below the estimate before that is told. */
export const FAR_BELOW_BLOCKS = 144;

/** What the ledger of one final channel says about its commitment feerate. */
export interface IFinalFeerate {
	channelId: string;
	/** The feerate of the commitment this side holds. */
	feeratePerKw: number;
	/**
	 * The highest feerate this side can set now. Only where it may set one: the
	 * opener of a plain channel with nothing else under way on it.
	 */
	highestFeeratePerKw?: number;
}

const held = (perKw: number): number =>
	Math.min(Math.max(perKw, MIN_FEERATE_PER_KW), MAX_COMMITMENT_FEERATE);

/** An estimate in sat/kw, or why it cannot be gone by. */
export function usableEstimate(
	estimate: IFeeEstimate | null,
	now: number
): { perKw: number } | { fault: string } {
	if (!estimate || !(estimate.satPerVbyte > 0) || !(estimate.timestamp >= 0))
		return { fault: 'There is no fee estimate yet' };
	const age = now - estimate.timestamp;
	if (age < 0) return { fault: 'The fee estimate is dated in the future' };
	if (age > MAX_ESTIMATE_AGE_MS)
		return { fault: 'The fee estimate is older than 2 hours' };
	return { perKw: satPerVbyteToSatPerKw(estimate.satPerVbyte) };
}

export interface IOpeningFeerates {
	fundingFeeratePerkw: number;
	commitmentFeeratePerkw: number;
}

/**
 * The two feerates of an opening: the ones its caller names, and otherwise the
 * estimate's. An estimate that is too high is refused and not held down, so
 * that a person decides.
 */
export function finalOpeningFeerates(
	named: Partial<IOpeningFeerates>,
	estimate: IFeeEstimate | null,
	now: number
): IOpeningFeerates | { invalid: string } | { notReady: string } {
	for (const [name, most] of [
		['fundingFeeratePerkw', MAX_NAMED_FUNDING_FEERATE],
		['commitmentFeeratePerkw', MAX_COMMITMENT_FEERATE]
	] as const) {
		const rate = named[name];
		if (rate !== undefined && !(rate >= MIN_FEERATE_PER_KW && rate <= most))
			return {
				invalid: `${name} must be from ${MIN_FEERATE_PER_KW} to ${most} sat/kw, got ${rate}`
			};
	}
	const usable = usableEstimate(estimate, now);
	const estimated = 'perKw' in usable ? usable.perKw : undefined;
	let funding = named.fundingFeeratePerkw;
	if (funding === undefined) {
		const fault =
			'fault' in usable
				? usable.fault
				: usable.perKw > MAX_ESTIMATED_FUNDING_FEERATE
				? `The fee estimate of ${
						estimate!.satPerVbyte
				  } sat/vB is above 500, the most that a channel opens at by itself`
				: undefined;
		if (fault)
			return {
				notReady: `${fault}. Try again shortly, or name fundingFeeratePerkw.`
			};
		funding = Math.max(estimated!, MIN_FEERATE_PER_KW);
	}
	return {
		fundingFeeratePerkw: funding,
		commitmentFeeratePerkw:
			named.commitmentFeeratePerkw ?? held(estimated ?? funding)
	};
}

/**
 * Why an acceptor refuses a peer's two feerates, or null. Fixed numbers, none
 * from this wallet's own estimate, so no honest opener is refused in a spike.
 * The funding has no upper bound: the opener pays for it.
 */
export function offeredFeerateRefusal(
	fundingFeeratePerkw: number,
	commitmentFeeratePerkw: number
): string | null {
	if (
		commitmentFeeratePerkw < MIN_FEERATE_PER_KW ||
		commitmentFeeratePerkw > MAX_OFFERED_COMMITMENT_FEERATE
	)
		return `commitment feerate ${commitmentFeeratePerkw} sat/kw is outside ${MIN_FEERATE_PER_KW} to ${MAX_OFFERED_COMMITMENT_FEERATE}`;
	if (fundingFeeratePerkw < MIN_FEERATE_PER_KW)
		return `funding feerate ${fundingFeeratePerkw} sat/kw is below ${MIN_FEERATE_PER_KW}`;
	return null;
}

const movedByAQuarter = (from: number, to: number): boolean =>
	Math.abs(to - from) * 4 >= from;

/**
 * Where an opener's update takes a channel at `rate`: to the estimate held in
 * the band, or as far up as its room goes. Null when that is less than a
 * quarter away, `withheld` with the rate it would want when only the room is
 * missing. A fall always has room: the peer's payments are held to what the
 * opener can pay at the old rate.
 */
export function followingFeerate(
	rate: number,
	estimatePerKw: number,
	highest: number
): { to: number } | { withheld: number } | null {
	const wanted = held(estimatePerKw);
	if (!movedByAQuarter(rate, wanted)) return null;
	if (wanted < rate) return { to: wanted };
	const to = Math.min(wanted, highest);
	return to > rate && movedByAQuarter(rate, to) ? { to } : { withheld: wanted };
}

/**
 * How far an update may raise the rate. The peer's payments that the opener has
 * not seen yet cost the opener their fee too, and a peer of 0.47.11 or earlier
 * closes by force when they leave the opener without its reserve. So every
 * payment that the peer could still add is counted.
 */
export function highestFeerate(room: {
	balanceMsat: bigint;
	reserveSats: bigint;
	/** Payments above dust that are open. */
	openHtlcs: number;
	/** Payments above dust that the peer could still add. */
	peerCanAdd: number;
}): number {
	const free = room.balanceMsat / 1000n - room.reserveSats - ANCHOR_TOTAL_COST;
	if (free < 0n) return 0;
	const payments = room.openHtlcs + room.peerCanAdd;
	// At 1,000 sat/kw the fee is the weight.
	const weight = Number(calculateCommitmentFee(1000, payments, true, true));
	// The fee is rounded down, so it may come to a fraction less than one more.
	return Math.floor((1000 * (Number(free) + 1) - 1) / weight);
}

/**
 * The rate whose cost an opener keeps back from its own payments, with
 * RESERVED_PAYMENTS more on the commitment. Not `highestFeerate`'s count of
 * every payment the peer could add, which would hold back most of a small
 * balance all the time: a payment that finds too little room here is refused,
 * and an update that finds too little there is only not sent.
 */
export function reservedFeerate(rate: number): number {
	return Math.max(rate, Math.min(rate * 2, MAX_COMMITMENT_FEERATE));
}
/** As ordinary channels keep: the payment that is sent, and one of the peer. */
export const RESERVED_PAYMENTS = 2;

/** Compared with the estimate as it is, not as it is held for an update. */
export function farBelow(rate: number, estimatePerKw: number): boolean {
	return rate * 2 < estimatePerKw;
}
