/**
 * What this side pays, under mainnet's rules, to claim from the commitment of
 * a final channel, in sats. A claim of a payment or of a revoked output pays
 * half of what it brings at most, with the child of its change. What has no
 * deadline waits while its fee takes more than a tenth of it (#2442).
 */
import { MAX_ESTIMATED_FUNDING_FEERATE } from '../channel/final-feerates';
import { underMainnetRules } from '../storage/final-wallet-network';
import { closingOutputDustLimit } from './closing';

/** In sat/vB, whatever an estimate says. */
const MAX_CLAIM_RATE = MAX_ESTIMATED_FUNDING_FEERATE / 250;
/** In sat/vB: what an output without a deadline pays whatever it is worth, and without the rules always. */
export const PLAIN_RATE = 10;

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

/** The fee of an output's claim without a deadline at the `live` rate, or undefined while it waits. */
export function restFee(
	value: number,
	live: number,
	vsize: number
): number | undefined {
	const fee = Math.ceil(Math.min(live, MAX_CLAIM_RATE) * vsize);
	return fee > Math.max(value / 10, PLAIN_RATE * vsize) ? undefined : fee;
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
