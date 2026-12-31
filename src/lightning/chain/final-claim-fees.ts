/**
 * What this side pays, under mainnet's rules, to claim from the commitment of
 * a final channel, in sats. A claim of a payment or of a revoked output pays
 * half of what it brings at most, with the child of its change. What has no
 * deadline waits while its fee takes more than a tenth of it (#2442).
 */
import { MAX_ESTIMATED_FUNDING_FEERATE } from '../channel/final-feerates';
import { underMainnetRules } from '../storage/final-wallet-network';
import { closingOutputDustLimit, isDustOutput } from './closing';

/** In sat/vB, whatever an estimate says. */
const MAX_CLAIM_RATE = MAX_ESTIMATED_FUNDING_FEERATE / 250;
/** In sat/vB: what an output without a deadline pays whatever it is worth, and without the rules always. */
export const PLAIN_RATE = 10;

/** What a claim of `value` sats pays to `script` after `fee`, or undefined where that is dust. */
export function afterFee(
	value: number,
	fee: number,
	script: Buffer
): number | undefined {
	const amount = value - fee;
	return Number.isSafeInteger(amount) &&
		amount > 0 &&
		!isDustOutput(script, BigInt(amount))
		? amount
		: undefined;
}

/** The most that a claim worth `value` pays with its child, at `vsize` in all. */
export function mostForClaim(value: number, vsize: number): number {
	return Math.floor(Math.min(value / 2, MAX_CLAIM_RATE * vsize));
}

/**
 * The fee of a claim worth `value` at `rate`, over what the claim that it
 * replaces pays, or undefined where it costs too much.
 */
export function boundedClaimFee(o: {
	value: number;
	rate: number;
	vsize: number;
	/** The replaced claim's fee, with its child's: a relay wants 1 sat/vB more. */
	over?: number;
}): number | undefined {
	const least = (o.over ?? 0) + o.vsize;
	const most = mostForClaim(o.value, o.vsize);
	return least > most
		? undefined
		: Math.min(most, Math.max(least, Math.ceil(o.rate * o.vsize)));
}

/**
 * What a claim without a deadline pays, in sat/vB, that can never be signed
 * again: 1 above the `live` rate, or `unpriced` without one. The wallet cuts
 * an estimate's decimals, and a full server gives its own floor as the
 * estimate.
 */
export const keptClaimRate = (
	live: number | undefined,
	unpriced = PLAIN_RATE
): number => (live === undefined ? unpriced : live + 1);

/** The fee of an output's claim without a deadline at the `live` rate, or undefined while it waits. */
export function restFee(
	value: number,
	live: number,
	vsize: number
): number | undefined {
	const fee = Math.ceil(Math.min(live, MAX_CLAIM_RATE) * vsize);
	return fee > Math.max(value / 10, PLAIN_RATE * vsize) ? undefined : fee;
}

/** A fee in sats for a claim worth `value` at `vsize`, or undefined where it never goes. */
type FeeFor = (value: number, vsize: number) => number | undefined;

/** The least that the claims from a commitment ever pay, however little blocks cost. */
export interface ILeastFees {
	/** Of an output without a deadline: a balance, or what a second-level transaction of this side's holds. */
	rest: FeeFor;
	/** Of the balance in a state that the peer has revoked. */
	penalty: FeeFor;
	/** Of a payment that its own output pays for. */
	payment: FeeFor;
	/** Of a payment in this side's commitment, which a coin of the wallet pays for. */
	funded: FeeFor;
}

/** The least fees of a commitment's claims, which an asset channel's payments bound another way. */
export function leastFees(
	rules: boolean,
	feeRate: number,
	asset = false
): ILeastFees {
	const rate = Math.min(feeRate, PLAIN_RATE);
	const plain: FeeFor = (_value, vsize) => Math.ceil(rate * vsize);
	const free: FeeFor = () => 0;
	if (!rules)
		return { rest: plain, penalty: plain, payment: plain, funded: free };
	const bounded: FeeFor = (value, vsize) =>
		boundedClaimFee({ value, rate, vsize });
	return {
		rest: (value, vsize) => restFee(value, 1, vsize),
		penalty: bounded,
		payment: asset ? plain : bounded,
		funded: asset ? free : bounded
	};
}

/**
 * The rate of an asset payment's claim that may pay `most` sats at `vsize`. At
 * its cap it still goes, at the least that a relay takes.
 */
export function cappedClaimRate(
	rate: number,
	most: number,
	vsize: number
): number {
	// One sat below, so that rounding the fee up stays within `most`.
	return Math.max(1, Math.min(rate, MAX_CLAIM_RATE, (most - 1) / vsize));
}

/** As `mostForClaim`, for an asset payment's claim that may pay `most`. */
export const mostAtRate = (most: number, vsize: number): number =>
	Math.min(most, MAX_CLAIM_RATE * vsize);

/**
 * The least that this side's own output of a commitment must hold to come
 * back to `script`, in sats, on its own commitment (`own`) or on the peer's.
 * A wallet under mainnet's rules claims it at the live rate, others at 10
 * sat/vB, whatever `satPerVbyte` says.
 */
export function leastClaimedOutput(
	store: object,
	script: Buffer,
	own: boolean,
	satPerVbyte = 1
): number {
	const rate = underMainnetRules(store)
		? Math.min(satPerVbyte, MAX_CLAIM_RATE)
		: PLAIN_RATE;
	const fee = Math.ceil(rate * ((own ? 104 : 95) + script.length));
	return Math.max(
		fee + Number(closingOutputDustLimit(script, 0n)),
		rate > PLAIN_RATE ? 10 * fee : 0
	);
}
