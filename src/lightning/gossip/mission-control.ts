/**
 * Mission Control: Tracks payment success/failure history per channel
 * and provides penalty scores for pathfinding to avoid unreliable channels.
 *
 * Two things are scored. A failure penalty per channel, whatever the cause of
 * the failure, and the chance that a channel direction holds the liquidity an
 * amount needs, estimated from its size and from what payments through it
 * showed (see liquidity.ts).
 */

import type { ILiquidityBounds } from './liquidity';
import {
	carryProbability,
	decayBounds,
	withForwarded,
	withMoved,
	withRefused
} from './liquidity';

export interface IMissionControlConfig {
	/** Base penalty in msat for a failed channel (default 100_000 = 100 sat) */
	failurePenaltyBaseMsat?: number;
	/** Half-life of penalty decay in ms (default 3_600_000 = 1 hour) */
	penaltyHalfLifeMs?: number;
	/** Maximum penalty in msat (default 10_000_000 = 10k sat) */
	maxPenaltyMsat?: number;
	/**
	 * Penalty in msat for a channel direction with a 10% chance of carrying
	 * the amount (default 10_000 = 10 sat). Scales with -log10 of the chance,
	 * so the penalties of a route add up as its chances multiply.
	 */
	liquidityPenaltyMsat?: number;
	/** As liquidityPenaltyMsat, per 2^20 msat of the amount (default 1_250) */
	liquidityPenaltyAmountMsat?: number;
}

/**
 * Lowest chance the liquidity penalty is computed from. The estimate is never
 * certain, so a direction believed too short is a last resort, not excluded.
 */
const MIN_CARRY_PROBABILITY = 0.01;

interface IChannelHistory {
	lastFailureTs: number;
	failureCount: number;
	successCount: number;
	/** Amount of the last failed payment in msat (for amount-aware penalties) */
	lastFailureAmountMsat?: number;
	/**
	 * BOLT 7 direction every failure so far was in; absent when unknown or
	 * when both directions failed.
	 */
	failureDirection?: number;
	/** What payments showed of each direction's liquidity, by direction bit. */
	liquidity?: [ILiquidityBounds | null, ILiquidityBounds | null];
}

function isLiquidityBounds(value: unknown): value is ILiquidityBounds {
	if (!value || typeof value !== 'object') return false;
	const v = value as Record<string, unknown>;
	return (
		Number.isFinite(v.minMsat) &&
		Number.isFinite(v.movedMsat) &&
		Number.isFinite(v.updatedTs) &&
		(v.maxMsat === undefined || Number.isFinite(v.maxMsat))
	);
}

export class MissionControl {
	private penalties: Map<string, IChannelHistory> = new Map();
	private failurePenaltyBaseMsat: number;
	private penaltyHalfLifeMs: number;
	private maxPenaltyMsat: number;
	private liquidityPenaltyMsat: number;
	private liquidityPenaltyAmountMsat: number;

	constructor(config?: IMissionControlConfig) {
		this.failurePenaltyBaseMsat = config?.failurePenaltyBaseMsat ?? 100_000;
		this.penaltyHalfLifeMs = config?.penaltyHalfLifeMs ?? 3_600_000;
		this.maxPenaltyMsat = config?.maxPenaltyMsat ?? 10_000_000;
		this.liquidityPenaltyMsat = config?.liquidityPenaltyMsat ?? 10_000;
		this.liquidityPenaltyAmountMsat =
			config?.liquidityPenaltyAmountMsat ?? 1_250;
	}

	/**
	 * Record a failed channel. Pass the amount only when a smaller one could
	 * have passed: the penalty then shrinks with the amount. Pass the BOLT 7
	 * direction when the failure says nothing about the other one.
	 */
	recordFailure(
		scidHex: string,
		amountMsat?: bigint,
		direction?: number
	): void {
		const existing = this.penalties.get(scidHex);
		if (existing) {
			existing.failureDirection =
				existing.failureCount === 0 || existing.failureDirection === direction
					? direction
					: undefined;
			existing.failureCount++;
			existing.lastFailureTs = Date.now();
			existing.lastFailureAmountMsat =
				amountMsat !== undefined ? Number(amountMsat) : undefined;
		} else {
			this.penalties.set(scidHex, {
				lastFailureTs: Date.now(),
				failureCount: 1,
				successCount: 0,
				lastFailureAmountMsat:
					amountMsat !== undefined ? Number(amountMsat) : undefined,
				failureDirection: direction
			});
		}
	}

	recordSuccess(scidHex: string): void {
		const existing = this.penalties.get(scidHex);
		if (existing) {
			existing.successCount++;
		} else {
			this.penalties.set(scidHex, {
				lastFailureTs: 0,
				failureCount: 0,
				successCount: 1
			});
		}
	}

	/**
	 * A payment got past this channel direction, whether or not it settled.
	 * The capacity here and below is what older bounds fade towards.
	 */
	recordForwarded(
		scidHex: string,
		direction: number,
		amountMsat: bigint,
		capacityMsat?: bigint
	): void {
		this.updateBounds(scidHex, direction, capacityMsat, (bounds, now) =>
			withForwarded(bounds, Number(amountMsat), now)
		);
	}

	/** This channel direction refused an amount for want of liquidity. */
	recordRefused(
		scidHex: string,
		direction: number,
		amountMsat: bigint,
		capacityMsat?: bigint
	): void {
		this.updateBounds(scidHex, direction, capacityMsat, (bounds, now) =>
			withRefused(bounds, Number(amountMsat), now)
		);
	}

	/**
	 * A payment settled over this channel direction: the direction held the
	 * amount, and the amount now sits on the other side.
	 */
	recordSettled(
		scidHex: string,
		direction: number,
		amountMsat: bigint,
		capacityMsat?: bigint
	): void {
		const amount = Number(amountMsat);
		this.updateBounds(scidHex, direction, capacityMsat, (bounds, now) =>
			withMoved(withForwarded(bounds, amount, now), amount, now)
		);
		this.updateBounds(scidHex, direction ^ 1, capacityMsat, (bounds, now) =>
			withMoved(bounds, -amount, now)
		);
	}

	private updateBounds(
		scidHex: string,
		direction: number,
		capacityMsat: bigint | undefined,
		update: (
			bounds: ILiquidityBounds | undefined,
			now: number
		) => ILiquidityBounds
	): void {
		let history = this.penalties.get(scidHex);
		if (!history) {
			history = { lastFailureTs: 0, failureCount: 0, successCount: 0 };
			this.penalties.set(scidHex, history);
		}
		const now = Date.now();
		const liquidity = history.liquidity ?? [null, null];
		const side = direction & 1;
		liquidity[side] = update(
			decayBounds(
				liquidity[side] ?? undefined,
				now,
				this.penaltyHalfLifeMs,
				capacityMsat === undefined ? undefined : Number(capacityMsat)
			),
			now
		);
		history.liquidity = liquidity;
	}

	/**
	 * The chance, 0 to 1, that a channel direction can carry an amount.
	 * Without a capacity only what payments showed counts.
	 */
	getCarryProbability(
		scidHex: string,
		direction: number,
		amountMsat: bigint,
		capacityMsat?: bigint
	): number {
		const known = this.penalties.get(scidHex)?.liquidity?.[direction & 1];
		const capacity =
			capacityMsat === undefined ? undefined : Number(capacityMsat);
		return carryProbability(
			known
				? decayBounds(known, Date.now(), this.penaltyHalfLifeMs, capacity)
				: undefined,
			Number(amountMsat),
			capacity
		);
	}

	/**
	 * Penalty in msat for the chance that a channel direction cannot carry an
	 * amount: -log10(chance) times a rate that grows with the amount.
	 */
	getLiquidityPenalty(
		scidHex: string,
		direction: number,
		amountMsat: bigint,
		capacityMsat?: bigint
	): bigint {
		const chance = this.getCarryProbability(
			scidHex,
			direction,
			amountMsat,
			capacityMsat
		);
		if (chance >= 1) return 0n;
		const rate =
			this.liquidityPenaltyMsat +
			(this.liquidityPenaltyAmountMsat * Number(amountMsat)) / 2 ** 20;
		return BigInt(
			Math.floor(-Math.log10(Math.max(chance, MIN_CARRY_PROBABILITY)) * rate)
		);
	}

	/**
	 * Get the penalty for a channel in msat.
	 * Penalty = base * failureCount * 2^(-age/halfLife)
	 * Reduced by success count (each success halves effective failure count).
	 *
	 * If currentAmountMsat is provided and is significantly smaller than the
	 * last failure amount, the penalty is scaled down (amount-aware routing).
	 * With a direction, failures known to be in the other one do not count.
	 */
	getPenalty(
		scidHex: string,
		currentAmountMsat?: bigint,
		direction?: number
	): bigint {
		const history = this.penalties.get(scidHex);
		if (!history || history.failureCount === 0) return 0n;
		if (
			direction !== undefined &&
			history.failureDirection !== undefined &&
			history.failureDirection !== direction
		) {
			return 0n;
		}

		const age = Date.now() - history.lastFailureTs;
		const decayFactor = Math.pow(2, -age / this.penaltyHalfLifeMs);

		// Effective failures reduced by successes
		const effectiveFailures = Math.max(
			0,
			history.failureCount - history.successCount / 2
		);
		if (effectiveFailures <= 0) return 0n;

		let penalty = this.failurePenaltyBaseMsat * effectiveFailures * decayFactor;

		// Amount-aware scaling: if current amount is much smaller than failure amount,
		// reduce the penalty (a channel that failed 1M sats may still work for 1K sats)
		if (
			currentAmountMsat !== undefined &&
			history.lastFailureAmountMsat !== undefined &&
			history.lastFailureAmountMsat > 0
		) {
			const ratio = Number(currentAmountMsat) / history.lastFailureAmountMsat;
			if (ratio < 1) {
				// Scale penalty by ratio (e.g., trying 1/10 the amount → 1/10 the penalty)
				penalty *= ratio;
			}
		}

		const capped = Math.min(penalty, this.maxPenaltyMsat);

		return BigInt(Math.floor(capped));
	}

	/**
	 * Prune stale entries: remove entries whose penalty has decayed below
	 * a threshold and channels with no recent activity.
	 * Returns number of entries pruned.
	 */
	prune(thresholdMsat = 1): number {
		let pruned = 0;
		const now = Date.now();
		for (const [scid, history] of this.penalties) {
			// Payments still say something about its liquidity
			if (
				history.liquidity?.some((bounds) =>
					decayBounds(
						bounds ?? undefined,
						now,
						this.penaltyHalfLifeMs,
						undefined
					)
				)
			) {
				continue;
			}
			// Purely successful entries with no failures
			if (history.failureCount === 0) {
				this.penalties.delete(scid);
				pruned++;
				continue;
			}
			// Decayed penalty below threshold
			const penalty = this.getPenalty(scid);
			if (penalty <= BigInt(thresholdMsat)) {
				this.penalties.delete(scid);
				pruned++;
			}
		}
		return pruned;
	}

	/**
	 * Reset all penalty history.
	 */
	clear(): void {
		this.penalties.clear();
	}

	/**
	 * Get the number of tracked channels.
	 */
	get size(): number {
		return this.penalties.size;
	}

	/**
	 * Export penalty data as a JSON string for persistence.
	 */
	export(): string {
		const data: Array<{ scid: string } & IChannelHistory> = [];
		for (const [scid, history] of this.penalties) {
			data.push({ scid, ...history });
		}
		return JSON.stringify(data);
	}

	/**
	 * Import penalty data from a JSON string (previously exported).
	 */
	import(json: string): void {
		let data: unknown;
		try {
			data = JSON.parse(json);
		} catch {
			return; // Invalid JSON — skip silently
		}
		if (!Array.isArray(data)) return;
		for (const entry of data) {
			if (
				entry &&
				typeof entry === 'object' &&
				typeof (entry as Record<string, unknown>).scid === 'string' &&
				typeof (entry as Record<string, unknown>).lastFailureTs === 'number' &&
				typeof (entry as Record<string, unknown>).failureCount === 'number' &&
				typeof (entry as Record<string, unknown>).successCount === 'number'
			) {
				const e = entry as { scid: string } & IChannelHistory;
				const sides: unknown[] = Array.isArray(e.liquidity) ? e.liquidity : [];
				const [side0, side1] = [sides[0], sides[1]].map((side) =>
					isLiquidityBounds(side) ? side : null
				);
				this.penalties.set(e.scid, {
					lastFailureTs: e.lastFailureTs,
					failureCount: e.failureCount,
					successCount: e.successCount,
					lastFailureAmountMsat:
						typeof e.lastFailureAmountMsat === 'number'
							? e.lastFailureAmountMsat
							: undefined,
					failureDirection:
						e.failureDirection === 0 || e.failureDirection === 1
							? e.failureDirection
							: undefined,
					liquidity: side0 || side1 ? [side0, side1] : undefined
				});
			}
			// Skip invalid entries
		}
	}
}
