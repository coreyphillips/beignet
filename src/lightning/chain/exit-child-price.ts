/**
 * Under mainnet's rules, what the child of a final channel's commitment pays.
 * Two things ask for it. Payments with a deadline bring the two to the
 * deadline rate at once and rise from there. The child costs half of them at
 * most, less what their claims cost at the same rate, and at that limit it
 * goes at the rate that the limit reaches. What comes home without a deadline
 * follows the live rate, and waits while the child takes more than a tenth of
 * it. It goes just above that rate once the server refused, and rises from
 * there while the server refuses the two.
 */
import type { Transaction } from 'bitcoinjs-lib';
import type { IFinalCommitmentHtlc } from '../channel/final-opening-commitment';
import {
	assetHtlcChildFee,
	assetHtlcRaiseDue,
	assetHtlcRaiseTarget,
	FIRST_RATE
} from './claim-raise';
import { mostAtRate } from './final-claim-fees';
import type { IFinalOutputClaim } from './final-output-claims';
import { FIXED_OUTPUT_FEE_TIMING } from './types';

/** The anchor, one coin of the wallet and one output, in vB. */
export const EXIT_CHILD_VBYTES = 167;
/** What a coin of the wallet and its change add to a claim that has no fee, in vB. */
export const CLAIM_COIN_VBYTES = 99;

/** What a commitment brings this side. */
export interface IExitWorth {
	/** The payments that this side can claim until a deadline. */
	payments?: {
		/** In sats, together. */
		value: number;
		/** The size of their claims, in vB. */
		vsize: number;
		/** The height of the first deadline. */
		expiry: number;
	};
	/** What comes home without a deadline, in sats. */
	rest: number;
	/**
	 * What an asset channel's sum has left for the child, in sats, in place of
	 * both limits: what an asset is worth is not known here.
	 */
	left?: number;
}

/** Whether the claim of an open payment has no deadline: this side sent it, and not on for another. */
export const claimCanWait = (
	{ offeredBy, id }: Pick<IFinalCommitmentHtlc, 'offeredBy' | 'id'>,
	forwarded: (htlcId: bigint) => boolean
): boolean => offeredBy === 'local' && !forwarded(id);

/**
 * What the commitment `parent` of a plain channel brings this side: its own
 * output, the payments that it offered, and those that it can claim. One that
 * it sent on for another has a deadline too, since what it took for it ends.
 */
export function plainExitWorth(
	parent: Transaction,
	/** The index of this side's own output, or -1. */
	own: number,
	/** Its open payments, each with the claim that this side has of it. */
	open: readonly {
		htlc: Pick<IFinalCommitmentHtlc, 'offeredBy' | 'id' | 'cltvExpiry'>;
		outputIndex: number;
		claim: IFinalOutputClaim | null;
	}[],
	forwarded: (htlcId: bigint) => boolean
): IExitWorth {
	let rest = parent.outs[own]?.value ?? 0;
	const payments = { value: 0, vsize: 0, expiry: Infinity };
	for (const { htlc, outputIndex, claim } of open) {
		const { value } = parent.outs[outputIndex];
		if (claimCanWait(htlc, forwarded)) rest += value;
		else if (claim?.tx) {
			const { tx } = claim;
			payments.value += value;
			payments.vsize +=
				tx.virtualSize() + (tx.outs[0].value === value ? CLAIM_COIN_VBYTES : 0);
			payments.expiry = Math.min(payments.expiry, htlc.cltvExpiry);
		}
	}
	return { rest, ...(payments.value && { payments }) };
}

export interface IExitChildPrice {
	/** The rate to bring the two to, in sat/vB. None while no new child is due. */
	target?: number;
	/** The most that the child pays at its size, in sats. */
	most: (vsize: number) => number;
	/** A limit holds the two below the rate that they should have. */
	held: boolean;
}

export function exitChildPrice(o: {
	worth: IExitWorth;
	/** The commitment's own fee, in sats, and its size. */
	commitment: { fee: number; vsize: number };
	/** Its children on record. */
	children: readonly { fee: number; vsize: number }[];
	/** The rate it has now, with its last child where that can go again. */
	current: number;
	tip: number;
	/** The tip at which the last child was made, if there is one. */
	since?: number;
	/** The size of the next one. */
	vsize: number;
	/** The deadline rate, in sat/vB. */
	rate: number;
	/** The live rate. None while an estimate can still come. */
	live?: number;
	/** The server has just refused the commitment. */
	refused?: boolean;
	/** It refused the rate `current` as well. */
	again?: boolean;
}): IExitChildPrice {
	const { worth, commitment, current, tip, since, vsize, rate, live } = o;
	const { payments, rest, left } = worth;
	const feeAt = (target: number): number =>
		assetHtlcChildFee({
			target,
			claimFee: commitment.fee,
			claimVsize: commitment.vsize,
			vsize,
			children: o.children
		});
	/** A limit of the child alone, whose rate with the commitment has one too. */
	const within =
		(limit: (vsize: number) => number) =>
		(size: number): number =>
			Math.floor(
				Math.min(
					left ?? limit(size),
					mostAtRate(Infinity, commitment.vsize + size) - commitment.fee
				)
			);
	let best: Required<Pick<IExitChildPrice, 'target' | 'most'>> | undefined;
	let held = false;
	const due =
		since === undefined ||
		assetHtlcRaiseDue({
			kind: 'htlc_success',
			since,
			tip,
			due: 0,
			sourceHeight: 0,
			cltvExpiry: payments?.expiry ?? Infinity,
			toSelfDelay: 0
		});
	if (payments) {
		// All of it at one rate: the commitment, the child and the claims.
		const most = within((size) => {
			const both = commitment.vsize + size;
			const all = payments.value / 2 + commitment.fee;
			return (all * both) / (both + payments.vsize) - commitment.fee;
		});
		const near =
			payments.expiry - tip <= FIXED_OUTPUT_FEE_TIMING.nearDeadlineBlocks;
		const asked =
			since === undefined ? !!o.refused || near || current < rate : due;
		const target = assetHtlcRaiseTarget({ first: FIRST_RATE, current, rate });
		if (asked && target !== null && feeAt(0) <= most(vsize))
			best = { target, most };
		// One that the server has already needs no more than the deadline rate.
		const wanted = o.refused ? target : current < rate ? rate : null;
		held = wanted !== null && most(vsize) < feeAt(wanted);
	}
	if (rest > 0 && live !== undefined) {
		// The wallet cuts an estimate's decimals, and a full server gives its own
		// floor as the estimate: 1 more is over it.
		const above = live + (o.refused ? 1 : 0);
		const rises = !!o.refused && !!o.again && above <= current;
		const target = rises
			? assetHtlcRaiseTarget({ first: FIRST_RATE, current, rate: above }) ?? 0
			: above;
		if (target > current && (o.refused || target >= 1.5 * current)) {
			const most = within(() => rest / 10);
			const fee = Math.min(feeAt(target), rises ? most(vsize) : Infinity);
			if (Math.max(fee, feeAt(0)) > most(vsize)) held ||= !payments;
			else if (
				due &&
				!(best && Math.min(feeAt(best.target), best.most(vsize)) >= fee)
			)
				best = { target, most };
		}
	}
	return { most: (): number => 0, ...best, held };
}
