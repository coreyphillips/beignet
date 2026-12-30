import { calculateCommitmentFee } from './commitment-builder';
import { v2ReserveWeEnforce, v2ReserveWeKeep } from './htlc-policy';
import { ANCHOR_TOTAL_COST } from '../script/anchor';
import type {
	IFinalBalances,
	IFinalOpeningTerms
} from './final-opening-commitment';

type Policy = Pick<
	IFinalOpeningTerms,
	| 'localDustLimitSatoshis'
	| 'remoteDustLimitSatoshis'
	| 'commitmentFeeratePerKw'
>;
type Amounts = ReadonlyArray<{ amountMsat: bigint }>;

export function finalFundingReserveSats(
	capacity: bigint,
	terms: Policy,
	local: boolean
): bigint {
	const reserve = local ? v2ReserveWeKeep : v2ReserveWeEnforce;
	return reserve(
		capacity,
		BigInt(terms.localDustLimitSatoshis),
		BigInt(terms.remoteDustLimitSatoshis)
	);
}

/** The least payment that weighs on the more expensive commitment: its holder trims at the lower dust limit. */
export function finalLeastUntrimmedMsat(terms: Policy): bigint {
	return (
		BigInt(
			Math.min(terms.localDustLimitSatoshis, terms.remoteDustLimitSatoshis)
		) * 1000n
	);
}

export function finalUntrimmedCount(terms: Policy, htlcs: Amounts): number {
	const least = finalLeastUntrimmedMsat(terms);
	return htlcs.filter((h) => h.amountMsat >= least).length;
}

/** The price of the more expensive commitment. */
export function finalFunderCostMsat(
	terms: Policy,
	htlcs: Amounts,
	additionalUntrimmed = 0
): bigint {
	const count = finalUntrimmedCount(terms, htlcs) + additionalUntrimmed;
	return (
		(calculateCommitmentFee(terms.commitmentFeeratePerKw, count, true, true) +
			ANCHOR_TOTAL_COST) *
		1000n
	);
}

export function validateFinalSpliceReserves(
	capacity: bigint,
	terms: Policy,
	balances: IFinalBalances,
	htlcs: Amounts,
	localIsOpener: boolean,
	outputOwners: readonly [boolean, boolean]
): void {
	const cost = finalFunderCostMsat(terms, htlcs);
	for (const local of [true, false]) {
		const balance = local
			? balances.localBalanceMsat
			: balances.remoteBalanceMsat;
		const afterFees = balance - (local === localIsOpener ? cost : 0n);
		const floor = outputOwners[local ? 0 : 1]
			? finalFundingReserveSats(capacity, terms, local) * 1000n
			: 0n;
		if (afterFees < floor)
			throw new Error(
				'Splice breaches the channel reserve or commitment fee budget'
			);
	}
}

/**
 * Both sides at their channel reserve at `capacity`, the opener after its
 * commitment fee and anchors. Every asset update round is held to it, so a
 * conversion's parent at its start, its first state at the layout and its
 * record at the adoption are held to it too (#2365): a channel the asset
 * era would refuse every round on is never funded. Throws the splice
 * reserve text.
 */
export function validateBothFinalReserves(
	capacity: bigint,
	terms: Policy,
	balances: IFinalBalances,
	htlcs: Amounts,
	localIsOpener: boolean
): void {
	validateFinalSpliceReserves(capacity, terms, balances, htlcs, localIsOpener, [
		true,
		true
	]);
}

/** Largest total splice withdrawal, including its funding fee, while keeping the reserve at the resulting capacity. */
export function finalSpliceWithdrawalSats(
	capacity: bigint,
	terms: Policy,
	localMsat: bigint,
	htlcs: Amounts,
	localIsOpener: boolean,
	additionalUntrimmed = 0
): bigint {
	const free =
		(localMsat -
			(localIsOpener
				? finalFunderCostMsat(terms, htlcs, additionalUntrimmed)
				: 0n)) /
		1000n;
	let lower = 0n;
	let upper = free;
	while (lower < upper) {
		const withdrawal = (lower + upper + 1n) / 2n;
		if (
			free - withdrawal >=
			finalFundingReserveSats(capacity - withdrawal, terms, true)
		)
			lower = withdrawal;
		else upper = withdrawal - 1n;
	}
	return lower;
}

export function finalHtlcLimits(
	config: {
		htlcMinimumMsat: bigint;
		maxHtlcValueInFlightMsat: bigint;
		maxAcceptedHtlcs: number;
	},
	reserve: bigint
): {
	htlcMinimumMsat: string;
	maxHtlcValueInFlightMsat: string;
	maxAcceptedHtlcs: number;
	channelReserveSats: string;
} {
	return {
		htlcMinimumMsat: config.htlcMinimumMsat.toString(),
		maxHtlcValueInFlightMsat: config.maxHtlcValueInFlightMsat.toString(),
		maxAcceptedHtlcs: config.maxAcceptedHtlcs,
		channelReserveSats: reserve.toString()
	};
}
