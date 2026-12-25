import type { IGraphChannel } from './types';
import { MESSAGE_FLAG_HTLC_MAX } from './types';

/**
 * What past payments say about the liquidity of one channel direction, and
 * the chance that the direction can carry an amount given that.
 *
 * Gossip gives a channel's size, never its balance. Each payment attempt
 * reveals a little: a hop that forwarded an amount held at least that much, a
 * hop that refused it held less, and a settled payment moved its amount to the
 * other side. The bounds are kept in the frame of the balance they were first
 * observed on, with the net amount settled since held apart in `movedMsat`, so
 * having carried one payment stays evidence about the next one.
 */
export interface ILiquidityBounds {
	/** The observed balance was at least this. */
	minMsat: number;
	/** The observed balance was below this; absent when nothing was refused. */
	maxMsat?: number;
	/** Net amount settled out of this direction; negative when it came in. */
	movedMsat: number;
	/** When the three values above were last written, in ms. */
	updatedTs: number;
}

/**
 * Weight of the uniform part of the balance prior. The rest is the bimodal
 * density LDK uses, (x - 1/2)^2 over the channel: balances sit near one end
 * more often than in the middle. The uniform part keeps the middle possible.
 */
const UNIFORM_WEIGHT = 0.1;

/** Bounds older than this many half-lives say nothing worth keeping. */
const EXPIRED_HALF_LIVES = 16;

/**
 * The most either side of a channel offers to forward in one HTLC, which
 * stands in for its capacity: gossip carries no funding amount. Undefined when
 * neither side states a maximum, or for a routing-hint edge, whose maximum is
 * a placeholder.
 */
export function advertisedCapacityMsat(
	channel: IGraphChannel
): bigint | undefined {
	let capacity: bigint | undefined;
	for (const update of [channel.update1, channel.update2]) {
		if (!update || (update.messageFlags & MESSAGE_FLAG_HTLC_MAX) === 0) {
			continue;
		}
		const maximum = update.htlcMaximumMsat;
		if (maximum !== undefined && (capacity ?? 0n) < maximum) capacity = maximum;
	}
	return capacity === 0xffffffffffffffffn ? undefined : capacity;
}

/** Cumulative balance prior at `x`, a fraction of the channel's capacity. */
function cumulative(x: number): number {
	const centred = x - 0.5;
	return (
		(1 - UNIFORM_WEIGHT) * 4 * centred * centred * centred + UNIFORM_WEIGHT * x
	);
}

/**
 * The bounds as they stand at `now`: the lower one falls towards zero, the
 * upper one rises towards the capacity, and the settled amount fades, all by
 * the same half-life, because other payments move the balance too. Without a
 * capacity to rise towards, the upper bound doubles. Undefined once expired.
 */
export function decayBounds(
	bounds: ILiquidityBounds | undefined,
	now: number,
	halfLifeMs: number,
	capacityMsat: number | undefined
): ILiquidityBounds | undefined {
	if (!bounds) return undefined;
	const halfLives = Math.max(0, now - bounds.updatedTs) / halfLifeMs;
	if (halfLives >= EXPIRED_HALF_LIVES) return undefined;
	const keep = Math.pow(2, -halfLives);
	let maxMsat = bounds.maxMsat;
	if (maxMsat !== undefined) {
		maxMsat =
			capacityMsat === undefined
				? maxMsat / keep
				: capacityMsat - (capacityMsat - maxMsat) * keep;
	}
	return {
		minMsat: bounds.minMsat * keep,
		maxMsat,
		movedMsat: bounds.movedMsat * keep,
		updatedTs: now
	};
}

/** Bounds after the direction was seen to carry `amountMsat`. */
export function withForwarded(
	bounds: ILiquidityBounds | undefined,
	amountMsat: number,
	now: number
): ILiquidityBounds {
	const movedMsat = bounds?.movedMsat ?? 0;
	const seen = amountMsat + movedMsat;
	const maxMsat = bounds?.maxMsat;
	return {
		minMsat: Math.max(bounds?.minMsat ?? 0, seen),
		// The newer observation wins over an upper bound it contradicts.
		maxMsat: maxMsat !== undefined && maxMsat > seen ? maxMsat : undefined,
		movedMsat,
		updatedTs: now
	};
}

/** Bounds after the direction refused `amountMsat` for want of liquidity. */
export function withRefused(
	bounds: ILiquidityBounds | undefined,
	amountMsat: number,
	now: number
): ILiquidityBounds {
	const movedMsat = bounds?.movedMsat ?? 0;
	const seen = amountMsat + movedMsat;
	const minMsat = bounds?.minMsat ?? 0;
	// The newer observation wins over what it contradicts: a lower bound, or an
	// amount that came in and should have covered this one. Neither the bounds
	// nor the settled amount can then be trusted, so start again from here.
	if (minMsat >= seen) {
		return { minMsat: 0, maxMsat: amountMsat, movedMsat: 0, updatedTs: now };
	}
	return {
		minMsat,
		maxMsat: Math.min(bounds?.maxMsat ?? Infinity, seen),
		movedMsat,
		updatedTs: now
	};
}

/** Bounds after `amountMsat` settled out of (or, negative, into) the side. */
export function withMoved(
	bounds: ILiquidityBounds | undefined,
	amountMsat: number,
	now: number
): ILiquidityBounds {
	return {
		minMsat: bounds?.minMsat ?? 0,
		maxMsat: bounds?.maxMsat,
		movedMsat: (bounds?.movedMsat ?? 0) + amountMsat,
		updatedTs: now
	};
}

/**
 * The chance, 0 to 1, that a direction can carry `amountMsat` now, given
 * bounds already decayed to now. Without a capacity the balance is taken as
 * uniform between the bounds, and unknown (1) without an upper bound.
 */
export function carryProbability(
	bounds: ILiquidityBounds | undefined,
	amountMsat: number,
	capacityMsat: number | undefined
): number {
	const wanted = amountMsat + (bounds?.movedMsat ?? 0);
	const low = bounds?.minMsat ?? 0;
	if (wanted <= low) return 1;
	const high = Math.min(bounds?.maxMsat ?? Infinity, capacityMsat ?? Infinity);
	if (high === Infinity) return 1;
	if (wanted >= high) return 0;
	if (capacityMsat === undefined) return (high - wanted) / (high - low);
	const top = cumulative(high / capacityMsat);
	return (
		(top - cumulative(wanted / capacityMsat)) /
		(top - cumulative(low / capacityMsat))
	);
}
