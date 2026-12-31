/**
 * How a claim from a commitment rises while it waits. One that the fee
 * wallet's coins pay is raised by a child of its change. Under mainnet's
 * rules a claim that the server does not have is signed again at the higher
 * rate, and one that pays from its own output replaces itself.
 */
import { Transaction } from 'bitcoinjs-lib';
import type { ISpliceWalletInput } from '../channel/channel';
import type { IFinalOpeningRuntime } from '../channel/final-opening-runtime';
import { sha256 } from '../crypto/provider';
import type { IFundingProvider } from '../node/types';
import { ASSET_HTLC_CHANGE_OUTPUT } from './asset-htlc-bitcoin';
import { isDustOutput } from './closing';
import {
	boundedClaimFee,
	mostForClaim,
	PLAIN_RATE,
	restFee
} from './final-claim-fees';
import type { IFinalOutputClaim } from './final-output-claims';
import { FIXED_OUTPUT_FEE_TIMING, satPerVbyteToSatPerKw } from './types';

type ClaimRecords = Pick<
	IFinalOpeningRuntime['storage'],
	'finalSponsoredClaim'
>;

/** A fee in sats for a claim of `vsize`, or undefined where none is paid now. */
export type ClaimFee = (vsize: number) => number | undefined;

/** Why a claim that takes wallet coins waits, or its raise. */
export const CLAIM_RAISE_TEXTS = {
	change: 'the wallet coin leaves change below the dust limit',
	noWallet: 'the node has no fee wallet',
	changeAbsent: "the claim's change is not in the wallet yet",
	unpriced: "the claim's coins are not on record",
	coinTaken: 'another claim has taken the coin meanwhile',
	endUnrecorded: 'The end of a claim could not be recorded: ',
	/** #2187 Step 6c4 (section 6, T1): an anchor child that waits. */
	anchorWaits: 'The child of a commitment waits: '
} as const;

const faultText = (e: unknown): string =>
	e instanceof Error ? e.message : String(e);

/** The `output-claim` key of a sponsored claim's child n (#2187 Step 6b2, 2.6). */
export function assetHtlcChildKey(txid: string, n: number): string {
	return sha256(Buffer.from('asset-htlc-fee-child/' + txid + '/' + n)).toString(
		'hex'
	);
}

/**
 * #2187 Step 6b2 (2.2 with v1.1 SHOULD-1): whether a sponsored claim in the
 * mempool is due a raise at `tip`, counted `since` its top child's
 * locktime, else the height this process sent it, else its due height.
 * Within 18 blocks of its deadline every 2 blocks, else every 6, as the
 * overlay raises a spend that waits. The deadline is the HTLC's expiry for
 * a success claim, first-level or second-level (where the peer's timeout
 * path opens, #2187 Step 6c2, 4.4), the peer's delayed path for a penalty
 * of its second-level output, and the due height for a forward's outgoing
 * timeout, first-level or second-level, whose inbound can expire behind
 * it; the others lose nothing to time: the node's own payment's timeout
 * pays it if the peer's preimage spend wins, and a penalty that loses
 * leaves the second-level one.
 */
export function assetHtlcRaiseDue(o: {
	kind: string;
	since: number;
	tip: number;
	due: number;
	sourceHeight: number;
	cltvExpiry: number;
	toSelfDelay: number;
	forwarded?: boolean;
}): boolean {
	const deadline =
		o.kind === 'htlc_success' || o.kind === 'htlc_second_level_success'
			? o.cltvExpiry
			: o.kind === 'second_level_revocation'
			? o.sourceHeight + o.toSelfDelay
			: (o.kind === 'htlc_timeout' || o.kind === 'htlc_second_level_timeout') &&
			  o.forwarded
			? o.due
			: undefined;
	const interval =
		deadline !== undefined &&
		deadline - o.tip <= FIXED_OUTPUT_FEE_TIMING.nearDeadlineBlocks
			? FIXED_OUTPUT_FEE_TIMING.splitRaiseBlocksNearDeadline
			: FIXED_OUTPUT_FEE_TIMING.splitRaiseBlocks;
	return o.tip - o.since >= interval;
}

/**
 * #2187 Step 6b2 (2.3): the package rate a raise brings a claim and its
 * child to: 1.5 times the package's current rate (the overlay's bump
 * factor) or the node's deadline rate, whichever is larger, capped at 10
 * times the claim's first rate or the deadline rate, whichever is larger.
 * Null at the cap.
 */
export function assetHtlcRaiseTarget(o: {
	first: number;
	current: number;
	rate: number;
}): number | null {
	const cap = Math.max(10 * o.first, o.rate);
	const target = Math.min(cap, Math.max(o.rate, 1.5 * o.current));
	return target <= o.current ? null : target;
}

/**
 * #2187 Step 6b2 (2.4): a child's fee: the package of the claim and the
 * child at `target`, at least the child's vsize (the relay floor), and
 * over every recorded child, whichever is in the mempool, the largest fee
 * plus the vsize and a higher rate than each (BIP 125, as the chain judges
 * a replacement).
 */
export function assetHtlcChildFee(o: {
	target: number;
	claimFee: number;
	claimVsize: number;
	vsize: number;
	children: readonly { fee: number; vsize: number }[];
}): number {
	let fee = Math.max(
		Math.ceil(o.target * (o.claimVsize + o.vsize)) - o.claimFee,
		o.vsize
	);
	for (const k of o.children)
		fee = Math.max(
			fee,
			k.fee + o.vsize,
			Math.floor((k.fee * o.vsize) / k.vsize) + 1
		);
	return fee;
}

export type ClaimWalletCalls = Pick<
	IFundingProvider,
	'selectFeeBumpInputs' | 'pledgeTransactionInputs' | 'restoreFeeBumpInputs'
> & {
	/**
	 * Under mainnet's rules on an asset channel. Throws where another claim than
	 * that of `output` has recorded one of the coins since they were chosen.
	 */
	recheck?(
		inputs: readonly ISpliceWalletInput[],
		output: { hash: Buffer; index: number }
	): void;
};

/**
 * Whether a fee wallet can pay the claims their carrier cannot: it has the
 * calls the coin path makes, none of which needs the fixed output fee pool.
 */
export function paysAssetHtlcClaims<T extends ClaimWalletCalls>(
	wallet: T | null | undefined
): wallet is T & Required<ClaimWalletCalls> {
	return (
		!!wallet?.selectFeeBumpInputs &&
		!!wallet.pledgeTransactionInputs &&
		!!wallet.restoreFeeBumpInputs
	);
}

/** The wallet that has a claim's coins again, and whether a block since the start has renewed its own. */
export interface IGivenBack {
	wallet?: Pick<
		IFundingProvider,
		'releaseInputPledges' | 'renewFinalOpeningPledges'
	> | null;
	blockRenewed?(): boolean;
}

/**
 * What `make` makes with the coins that were `chosen` for it. Where nothing
 * comes of it the wallet has them again at once, so that another claim can take
 * them, and those that it keeps for open payments are set aside as before.
 * Without mainnet's rules there is no `back`, and they are free when their
 * pledge runs out.
 */
export function orGiveBack<T>(
	back: IGivenBack | undefined,
	chosen: readonly ISpliceWalletInput[],
	make: () => T
): T {
	const giveBack = async (): Promise<void> => {
		await back?.wallet?.releaseInputPledges?.(
			chosen.map(({ prevTx, prevOutputIndex: vout }) => ({
				txid: Transaction.fromBuffer(prevTx).getId(),
				vout
			}))
		);
		// Before that block its own renewal does it.
		if (back?.blockRenewed?.() !== false)
			await back?.wallet?.renewFinalOpeningPledges?.();
	};
	let made: T | undefined;
	try {
		return (made = make());
	} finally {
		if (!made) void giveBack().catch(() => undefined);
	}
}

const childrenOf = (
	storage: ClaimRecords,
	id: string,
	txid: string
): Transaction[] => {
	const kids: Transaction[] = [];
	for (;;) {
		const raw = storage.finalSponsoredClaim(
			id,
			assetHtlcChildKey(txid, kids.length)
		);
		if (!raw) return kids;
		kids.push(Transaction.fromBuffer(raw));
	}
};

/** The transaction that `input` spends: `claim` itself, or a coin's on record. */
const recordedCoin = (
	storage: ClaimRecords,
	id: string,
	input: { hash: Buffer },
	claim: Transaction
): Transaction | undefined => {
	const prev = Buffer.from(input.hash).reverse().toString('hex');
	if (prev === claim.getId()) return claim;
	const raw = storage.finalSponsoredClaim(id, prev);
	return raw ? Transaction.fromBuffer(raw) : undefined;
};

/** What the inputs of `tx` after the first `from` bring, less its outputs; no number where one is unknown. */
const paidFrom = (
	tx: Transaction,
	from: number,
	prevOf: (input: { hash: Buffer }) => Transaction | undefined
): number =>
	tx.ins
		.slice(from)
		.reduce((a, x): number => a + (prevOf(x)?.outs[x.index].value ?? NaN), 0) -
	tx.outs.reduce((a, o): number => a + o.value, 0);

/** Record each coin's previous transaction, then `tx` under `key`: the first record of a key holds. */
const record = (
	storage: ClaimRecords,
	id: string,
	key: string,
	tx: Transaction,
	coins: readonly ISpliceWalletInput[]
): Transaction => {
	for (const coin of coins) {
		const prev = Transaction.fromBuffer(coin.prevTx);
		storage.finalSponsoredClaim(id, prev.getId(), prev.toHex());
	}
	return Transaction.fromBuffer(
		storage.finalSponsoredClaim(id, key, tx.toHex())!
	);
};

export interface IClaimRaise {
	storage: ClaimRecords;
	/** The channel, in hex. */
	id: string;
	/** The claim as the server has it, its change in output 1. */
	claim: Transaction;
	/** What the claim's first input brings, in sats. */
	value: number;
	wallet: ClaimWalletCalls | null | undefined;
	/** The deadline rate, in sat/vB. */
	rate: number;
	tip: number;
	/** Whether a raise is due, given the last child. */
	due: (top: Transaction | undefined) => boolean;
	/** The rate that the cap of ten times counts from, the claim's own where left out. */
	first?: number;
	/** It has no deadline: a raise brings it to `rate` once that is half as high again, and no higher. */
	follow?: boolean;
	/** The most the claim and its child pay at `vsize` in all, in sats. */
	most?: (vsize: number) => number;
	/** Under mainnet's rules: who has the coins again that were chosen for a child that is not made. */
	back?: IGivenBack;
	atCap?: () => void;
	/** The first raise takes the wallet's kept coins first, a later one none of them. */
	keptCoins?: boolean;
	/** The server refused the claim alone, so its child goes with it, the last one again while its coins are the wallet's. */
	refused?: boolean;
	/** A fault that the raise goes on past. */
	report?: (error: Error) => void;
	fault: (why: string) => Error;
}

/**
 * One raise of a claim that the fee wallet's coins pay, while it waits in the
 * mempool or for a place there: a new child of its change, or the last one
 * again, to broadcast, or null. The caller lets one call at a time run for a
 * claim.
 */
export async function raiseClaim(o: IClaimRaise): Promise<Transaction | null> {
	const { storage, id, claim } = o;
	const txid = claim.getId();
	const kids = childrenOf(storage, id, txid);
	const top = kids[kids.length - 1];
	const { wallet } = o;
	if (!paysAssetHtlcClaims(wallet)) throw o.fault(CLAIM_RAISE_TEXTS.noWallet);
	// The change and the top's output stay pledged while the wallet lists
	// them, so no other spend takes them; no other coin of a child, which
	// another spend may hold.
	const script = Buffer.from(claim.outs[ASSET_HTLC_CHANGE_OUTPUT].script);
	const draft = new Transaction();
	draft.addInput(claim.getHash(), ASSET_HTLC_CHANGE_OUTPUT);
	// Every recorded child's output 0, so whichever child stands keeps its
	// output pledged when the top never reached the mempool; the wallet skips
	// the outputs it does not list.
	for (const k of kids) draft.addInput(k.getHash(), 0);
	draft.addOutput(script, 0);
	try {
		await wallet.pledgeTransactionInputs(draft.toHex());
	} catch (e) {
		o.report?.(o.fault(faultText(e)));
	}
	const prevOf = (input: { hash: Buffer }): Transaction => {
		const prev = recordedCoin(storage, id, input, claim);
		if (!prev) throw o.fault(CLAIM_RAISE_TEXTS.unpriced);
		return prev;
	};
	// The change through its pledge, else, spent by a recorded child, by name;
	// of the top's other inputs only those a recorded child still spends, so a
	// coin another spend took since stays that spend's.
	const spentBy = kids.map((k): string => k.getId());
	const restore = async (
		input: { hash: Buffer; index: number },
		how?: { spentBy: string[] } | { unsent: true }
	): Promise<ISpliceWalletInput | undefined> => {
		try {
			const spec = {
				prevTx: prevOf(input).toBuffer(),
				prevOutputIndex: input.index,
				sequence: 0xfffffffd
			};
			return (await wallet.restoreFeeBumpInputs([spec], how))[0];
		} catch {
			return undefined;
		}
	};
	// Not due: the top again, only when it spends the change alone; a coin of
	// a larger top may be another spend's now.
	let resend = top?.ins.length === 1 ? top : null;
	if (o.refused && top && !resend) {
		const others = await Promise.all(
			top.ins.slice(1).map((input) => restore(input, { spentBy }))
		);
		if (others.every(Boolean)) resend = top;
	}
	if (!o.due(top)) return resend;
	const paid = (tx: Transaction, from: number): number =>
		paidFrom(tx, from, prevOf);
	const claimFee = o.value + paid(claim, 1);
	const claimVsize = claim.virtualSize();
	const recorded = kids.map((k): { fee: number; vsize: number } => ({
		fee: paid(k, 0),
		vsize: k.virtualSize()
	}));
	const last = recorded[recorded.length - 1];
	const first = claimFee / claimVsize;
	const current = last
		? (claimFee + last.fee) / (claimVsize + last.vsize)
		: first;
	if (o.follow && o.rate < 1.5 * current) return resend;
	const target = o.follow
		? o.rate
		: assetHtlcRaiseTarget({ first: o.first ?? first, current, rate: o.rate });
	const capped = (): Transaction | null => {
		o.atCap?.();
		return resend;
	};
	if (target === null) return capped();
	const change = {
		hash: claim.getHash(),
		index: ASSET_HTLC_CHANGE_OUTPUT
	};
	const held =
		(await restore(change)) ??
		(kids.length ? await restore(change, { spentBy }) : undefined) ??
		(o.refused ? await restore(change, { unsent: true }) : undefined);
	if (!held) throw o.fault(CLAIM_RAISE_TEXTS.changeAbsent);
	const coins = [held];
	for (const input of top?.ins.slice(1) ?? []) {
		const kept = await restore(input, { spentBy });
		if (kept) coins.push(kept);
	}
	// The fee, measured with a 72-byte signature and a 33-byte key on each
	// input, those of `more` coins that are not chosen yet among them; more
	// coins when the output would be dust.
	const make = (
		more = 0
	): {
		tx: Transaction;
		value: number;
		/** What the child itself pays, in sat/vB. */
		rate: number;
		atCap: boolean;
	} => {
		const tx = new Transaction();
		tx.version = 2;
		tx.locktime = o.tip;
		for (const coin of coins)
			tx.addInput(
				Transaction.fromBuffer(coin.prevTx).getHash(),
				coin.prevOutputIndex,
				0xfffffffd
			);
		for (let n = 0; n < more; n++) tx.addInput(Buffer.alloc(32), n);
		tx.addOutput(script, 0);
		tx.ins.forEach((_, n): void =>
			tx.setWitness(n, [Buffer.alloc(72), Buffer.alloc(33)])
		);
		const vsize = tx.virtualSize();
		const at = (rate: number): number =>
			assetHtlcChildFee({
				target: rate,
				claimFee,
				claimVsize,
				vsize,
				children: recorded
			});
		const most = (o.most?.(claimVsize + vsize) ?? Infinity) - claimFee;
		const fee = Math.min(at(target), most);
		tx.ins.forEach((_, n): void => tx.setWitness(n, []));
		return {
			tx,
			value: coins.reduce((a, c): number => a + Number(c.value), 0) - fee,
			rate: fee / vsize,
			atCap: most < at(0)
		};
	};
	const dust = (value: number): boolean =>
		value <= 0 || isDustOutput(script, BigInt(value));
	let built = make();
	// Before a new coin, the older children's coins, each restored by name as
	// the top's are; a coin another spend took does not restore.
	if (dust(built.value)) {
		const taken = new Set(
			coins.map(
				(c): string =>
					Transaction.fromBuffer(c.prevTx).getId() + ':' + c.prevOutputIndex
			)
		);
		for (const k of kids.slice(0, -1))
			for (const input of k.ins.slice(1)) {
				const coinAt =
					Buffer.from(input.hash).reverse().toString('hex') + ':' + input.index;
				if (taken.has(coinAt)) continue;
				const again = await restore(input, { spentBy });
				if (!again) continue;
				coins.push(again);
				taken.add(coinAt);
			}
		built = make();
	}
	const keep = (chosen: readonly ISpliceWalletInput[]): Transaction => {
		const { tx: child, value } = built;
		child.outs[0].value = value;
		coins.forEach((coin, n): void =>
			child.setWitness(n, coin.signWitness(child, n, coin.value))
		);
		try {
			wallet.recheck?.(chosen, claim.ins[0]);
		} catch (e) {
			throw o.fault(faultText(e));
		}
		return record(
			storage,
			id,
			assetHtlcChildKey(txid, kids.length),
			child,
			coins.slice(1)
		);
	};
	if (built.atCap) return capped();
	if (!dust(built.value)) return keep([]);
	// No coin is asked for whose weight alone takes the two over their limit.
	if (make(1).atCap) return capped();
	let chosen: ISpliceWalletInput[];
	try {
		({ inputs: chosen } = await wallet.selectFeeBumpInputs(
			BigInt(Math.max(1, -built.value)),
			satPerVbyteToSatPerKw(Math.min(target, built.rate)),
			{
				confirmedOnly: true,
				excludeTxids: [txid],
				...(o.keptCoins && {
					sponsorCoins: kids.length ? 'never' : 'first'
				})
			}
		));
	} catch (e) {
		throw o.fault(faultText(e));
	}
	const child = orGiveBack(o.back, chosen, () => {
		coins.push(...chosen);
		built = make();
		if (built.atCap) return undefined;
		if (dust(built.value)) throw o.fault(CLAIM_RAISE_TEXTS.change);
		return keep(chosen);
	});
	return child ?? capped();
}

/** Mainnet's rules for what the claims of one final channel pay. */
export interface IFinalClaimRules {
	/** The height at which the claims are built. */
	tip?: number;
	/** The live rate, in sat/vB: what an output without a deadline pays. None without a fresh estimate. */
	live: number | undefined;
	/** The blocks that this run has seen since it last had one. */
	unpriced: number;
	wallet:
		| (ClaimWalletCalls & NonNullable<IGivenBack['wallet']>)
		| null
		| undefined;
	/** The claims this process sent that pay from their own output, by outpoint. */
	sent: Map<string, IClaimVersion>;
	/** The claims that wait for the wallet now. */
	running: Set<string>;
	/** Told, each time it is asked for, of a claim that the wallet's coins pay. */
	holds?(claim: Transaction): void;
	/** Whether an offered payment is a forward's outgoing leg. */
	forwarded(htlcId: bigint): boolean;
	/** Told whenever the claim of `outpoint` waits for an estimate. */
	waits(outpoint: string): void;
	/** Whether the wallet's coins were renewed since the start. */
	blockRenewed?(): boolean;
	report(error: Error): void;
}

interface IClaimVersion {
	tx: Transaction;
	/** The tip at which it was made. */
	since: number;
}

/** What a claim with a deadline is, under mainnet's rules. */
export interface IRisingClaim {
	rules: IFinalClaimRules;
	/** The deadline rate, in sat/vB. */
	rate: number;
	/** The transaction whose output is claimed. */
	source: Transaction;
	index: number;
	kind: Parameters<typeof assetHtlcRaiseDue>[0]['kind'];
	cltvExpiry?: number;
	toSelfDelay: number;
	htlcId?: bigint;
}

/** By itself, while the estimate stays low, a claim or a child rises to ten times this, in sat/vB. */
export const FIRST_RATE = 10;

export type ClaimAt = {
	sourceHeight: number;
	tip: number;
	/** Told why there is no claim, where that is not the wallet host. */
	waits?: (what: 'fee') => void;
};

/** The height from which `claim` can be in a block. */
const dueHeight = (
	claim: Pick<IFinalOutputClaim, 'relativeDelay' | 'absoluteHeight'>,
	at: ClaimAt
): number =>
	Math.max(
		at.sourceHeight + claim.relativeDelay - 1,
		claim.absoluteHeight,
		at.sourceHeight
	);

/** A start asks for an estimate at once, so this many blocks without one mean that none comes. */
const UNPRICED_BLOCKS = 3;
/** What has waited this long since it could be claimed goes without an estimate, at 10 sat/vB. */
const LONG_WAIT_BLOCKS = 144;

/**
 * Whether the claim of `outpoint` waits for an estimate, which this run may
 * still get. One without a deadline waits longer than that.
 */
export function waitsForEstimate(
	rules: IFinalClaimRules,
	outpoint: string,
	claim?: Pick<IFinalOutputClaim, 'relativeDelay' | 'absoluteHeight'>,
	at?: ClaimAt
): boolean {
	const waits =
		rules.live === undefined &&
		(rules.unpriced < UNPRICED_BLOCKS ||
			(!!claim && (!at || at.tip - dueHeight(claim, at) < LONG_WAIT_BLOCKS)));
	if (waits) rules.waits(outpoint);
	return waits;
}

/**
 * The claim that `make` builds of output `index` of `source`, which has no
 * deadline. At an estimate it has one for a server that refuses it, too.
 */
export function restingClaim(
	rules: IFinalClaimRules,
	source: Transaction,
	index: number,
	make: (fee: ClaimFee) => IFinalOutputClaim | null
): IFinalOutputClaim | null {
	const value = source.outs[index]?.value ?? 0;
	const { live } = rules;
	const paying = (rate: number): IFinalOutputClaim | null =>
		make((vsize) => restFee(value, rate, vsize));
	const claim = paying(live ?? PLAIN_RATE);
	if (!claim) return claim;
	if (live !== undefined)
		return { ...claim, above: () => paying(live + 1)?.tx ?? null };
	const outpoint = source.getId() + ':' + index;
	return {
		...claim,
		bid: async (at): Promise<Transaction | null> =>
			waitsForEstimate(rules, outpoint, claim, at) ? null : claim.tx
	};
}

const raiseDue = (
	o: IRisingClaim,
	claim: IFinalOutputClaim,
	at: ClaimAt,
	since: number
): boolean =>
	assetHtlcRaiseDue({
		kind: o.kind,
		since,
		tip: at.tip,
		due: dueHeight(claim, at),
		sourceHeight: at.sourceHeight,
		cltvExpiry: o.cltvExpiry ?? 0,
		toSelfDelay: o.toSelfDelay,
		forwarded: o.htlcId !== undefined && o.rules.forwarded(o.htlcId)
	});

/**
 * A claim with a deadline that pays from its own output. It starts at the
 * deadline rate, and `make` builds each later one, which replaces it. A later
 * one names the tip it was made at as its lock time, so that a start goes on
 * from what the server shows.
 */
export function risingClaim(
	o: IRisingClaim,
	make: (fee: ClaimFee, height: number) => IFinalOutputClaim | null
): IFinalOutputClaim | null {
	const { rules, source, index } = o;
	const value = source.outs[index]?.value ?? 0;
	const at = (
		rate: number,
		height: number,
		over?: number
	): Transaction | null =>
		make((vsize) => boundedClaimFee({ value, rate, vsize, over }), height)
			?.tx ?? null;
	const claim = make(
		(vsize) => boundedClaimFee({ value, rate: o.rate, vsize }),
		0
	);
	if (!claim?.tx) return claim;
	const [first, ...path] = claim.tx.ins[0].witness;
	const key = source.getId() + ':' + index;
	const feeOf = ({ tx }: IClaimVersion): number =>
		value - tx.outs.reduce((a, out): number => a + out.value, 0);
	const next = (
		seen: IClaimVersion | undefined,
		now: ClaimAt
	): Transaction | null => {
		const kept = rules.sent.get(key);
		const last = seen && !(kept && feeOf(kept) > feeOf(seen)) ? seen : kept;
		let version = last;
		if (!last || raiseDue(o, claim, now, last.since)) {
			const rate = last
				? assetHtlcRaiseTarget({
						first: FIRST_RATE,
						current: feeOf(last) / last.tx.virtualSize(),
						rate: o.rate
				  })
				: o.rate;
			const tx =
				rate === null
					? null
					: at(rate, now.tip, last ? feeOf(last) : undefined);
			if (tx) rules.sent.set(key, (version = { tx, since: now.tip }));
		}
		return version && version !== seen ? version.tx : null;
	};
	return {
		...claim,
		bid: async (now): Promise<Transaction | null> => next(undefined, now),
		raise: async (spend, now): Promise<Transaction | null> => {
			const { witness } = spend.ins[0];
			const ours =
				spend.ins.length === 1 &&
				witness.length === 1 + path.length &&
				witness[0].length === first.length &&
				path.every((item, n): boolean => item.equals(witness[n + 1]));
			return ours
				? next(
						{
							tx: spend,
							since: Math.max(spend.locktime, dueHeight(claim, now))
						},
						now
				  )
				: null;
		}
	};
}

/** The `output-claim` key of version `n` of a claim; the first has its template's id. */
const versionKey = (template: string, n: number): string =>
	n === 0
		? template
		: sha256(Buffer.from('final-claim-version/' + template + '/' + n)).toString(
				'hex'
		  );

/** Past this bit an input's sequence locks nothing: it says at which tip a version was made. */
const MADE_AT = 0x80000000;

/**
 * A claim with a deadline that the fee wallet's coins pay: `template` is a
 * second-level transaction without a fee. While the server does not have it,
 * it is signed again at the raised rate, with the same coins where the wallet
 * still has them. Each version spends the same output, so one confirms.
 */
export function fundedClaim(
	claim: IFinalOutputClaim & { tx: Transaction },
	o: IRisingClaim & { storage: ClaimRecords; id: string }
): IFinalOutputClaim {
	const { storage, id, rules, source } = o;
	const { tx: template } = claim;
	const { value } = source.outs[o.index];
	const templateId = template.getId();
	const versions = (): Transaction[] => {
		const all: Transaction[] = [];
		for (;;) {
			const raw = storage.finalSponsoredClaim(
				id,
				versionKey(templateId, all.length)
			);
			if (!raw) return all;
			all.push(Transaction.fromBuffer(raw));
		}
	};
	const madeAt = (version: Transaction, at: ClaimAt): number => {
		const tip = version.ins[1].sequence - MADE_AT;
		// One from before the rules says nothing.
		return tip > 0 && tip < 500_000_000 ? tip : dueHeight(claim, at);
	};
	const fault = (why: string): Error =>
		Error(
			'The claim of a payment waits: ' +
				why +
				' (channel ' +
				id +
				', output ' +
				source.getId() +
				':' +
				o.index +
				')'
		);
	const alone = async (
		call: () => Promise<Transaction | null>
	): Promise<Transaction | null> => {
		const key = id + ':' + templateId;
		if (rules.running.has(key)) return null;
		rules.running.add(key);
		try {
			return await call();
		} finally {
			rules.running.delete(key);
		}
	};
	/** What a version pays with its last child, or undefined where a coin is not on record. */
	const priceOf = (
		version: Transaction
	): { fee: number; vsize: number } | undefined => {
		const prevOf = (input: { hash: Buffer }): Transaction | undefined =>
			recordedCoin(storage, id, input, version);
		const top = childrenOf(storage, id, version.getId()).at(-1);
		const fee =
			value +
			paidFrom(version, 1, prevOf) +
			(top ? paidFrom(top, 0, prevOf) : 0);
		return Number.isNaN(fee)
			? undefined
			: { fee, vsize: version.virtualSize() + (top?.virtualSize() ?? 0) };
	};
	const coinsOf = async (
		wallet: Required<ClaimWalletCalls>,
		version: Transaction
	): Promise<ISpliceWalletInput[]> => {
		const coins: ISpliceWalletInput[] = [];
		for (const input of version.ins.slice(1)) {
			const prevTx = recordedCoin(storage, id, input, version)?.toBuffer();
			if (!prevTx) continue;
			const { index: prevOutputIndex, sequence } = input;
			try {
				coins.push(
					...(await wallet.restoreFeeBumpInputs([
						{ prevTx, prevOutputIndex, sequence }
					]))
				);
			} catch {
				// No longer the wallet's to spend: another coin takes its place.
			}
		}
		return coins;
	};
	/** The version after `all`, at `rate` and on record, or undefined where that costs too much. */
	const fund = async (
		rate: number,
		tip: number,
		all: readonly Transaction[],
		over?: number
	): Promise<Transaction | undefined> => {
		const { wallet } = rules;
		if (!paysAssetHtlcClaims(wallet)) throw fault(CLAIM_RAISE_TEXTS.noWallet);
		const last = all.at(-1);
		const coins = last ? await coinsOf(wallet, last) : [];
		let script = last?.outs[1]?.script;
		/** With the weight of `more` coins that are not chosen yet. */
		const make = (
			more = 0
		): {
			tx: Transaction;
			change: number;
			rate: number;
		} | null => {
			const tx = template.clone();
			for (const { prevTx, prevOutputIndex } of coins)
				tx.addInput(
					Transaction.fromBuffer(prevTx).getHash(),
					prevOutputIndex,
					MADE_AT + tip
				);
			for (let n = 0; n < more; n++) tx.addInput(Buffer.alloc(32), n);
			tx.addOutput(script ?? Buffer.alloc(22), 0);
			for (let n = 1; n < tx.ins.length; n++)
				tx.setWitness(n, [Buffer.alloc(72), Buffer.alloc(33)]);
			const vsize = tx.virtualSize();
			const fee = boundedClaimFee({ value, rate, vsize, over });
			if (fee === undefined) return null;
			const change = coins.reduce((a, c): number => a + Number(c.value), -fee);
			return { tx, change, rate: fee / vsize };
		};
		const dust = (change: number): boolean =>
			change <= 0 || isDustOutput(script ?? Buffer.alloc(22), BigInt(change));
		const keep = ({
			tx,
			change
		}: NonNullable<ReturnType<typeof make>>): Transaction => {
			tx.outs[1].value = change;
			coins.forEach((coin, n): void =>
				tx.setWitness(n + 1, coin.signWitness(tx, n + 1, coin.value))
			);
			return record(storage, id, versionKey(templateId, all.length), tx, coins);
		};
		const built = make();
		if (!built) return undefined;
		if (!dust(built.change)) return keep(built);
		// No coin is asked for whose weight alone makes the claim cost too much.
		if (!make(1)) return undefined;
		const chosen = await wallet.selectFeeBumpInputs(
			BigInt(Math.max(1, -built.change)),
			satPerVbyteToSatPerKw(built.rate),
			{ confirmedOnly: true, excludeTxids: [source.getId()] }
		);
		return orGiveBack(rules, chosen.inputs, () => {
			coins.push(...chosen.inputs);
			script ??= chosen.changeScript;
			const funded = make();
			if (!funded) return undefined;
			if (dust(funded.change)) throw fault(CLAIM_RAISE_TEXTS.change);
			return keep(funded);
		});
	};
	return {
		...claim,
		sponsor: false,
		bid: (now): Promise<Transaction | null> =>
			alone(async () => {
				const all = versions();
				const last = all.at(-1);
				if (last) {
					rules.holds?.(last);
					try {
						await rules.wallet?.pledgeTransactionInputs?.(last.toHex());
					} catch (e) {
						rules.report(fault(faultText(e)));
					}
				}
				if (last && !raiseDue(o, claim, now, madeAt(last, now))) return last;
				const paid = last && priceOf(last);
				const rate = paid
					? assetHtlcRaiseTarget({
							first: FIRST_RATE,
							current: paid.fee / paid.vsize,
							rate: o.rate
					  })
					: o.rate;
				if (rate === null) return last ?? null;
				try {
					const made = await fund(rate, now.tip, all, paid?.fee);
					if (made) rules.holds?.(made);
					return made ?? last ?? null;
				} catch (e) {
					if (!last) throw e;
					rules.report(e instanceof Error ? e : fault(faultText(e)));
					return last;
				}
			}),
		raise: (spend, now): Promise<Transaction | null> =>
			alone(async () => {
				const version = versions().find((v) => v.getId() === spend.getId());
				if (!version || version.outs.length < 2) return null;
				return raiseClaim({
					storage,
					id,
					claim: version,
					value,
					wallet: rules.wallet,
					rate: o.rate,
					tip: now.tip,
					due: (top): boolean =>
						raiseDue(o, claim, now, top ? top.locktime : madeAt(version, now)),
					first: FIRST_RATE,
					most: (vsize): number => mostForClaim(value, vsize),
					back: rules,
					report: rules.report,
					fault
				});
			})
	};
}
