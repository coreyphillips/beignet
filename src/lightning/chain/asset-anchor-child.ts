import { Transaction } from 'bitcoinjs-lib';
import type { ISpliceWalletInput } from '../channel/channel';
import type { IFinalOpeningRuntime } from '../channel/final-opening-runtime';
import { getPublicKey } from '../crypto/ecdh';
import { derivePrivateKey } from '../keys/derivation';
import type { IChannelKeys } from '../keys/wallet-keys';
import {
	buildTaprootAnchorOutput,
	tweakTaprootKeyPathPrivkey
} from '../script/commitment-taproot';
import { signTaprootHtlcLeaf } from '../script/htlc-taproot';
import { finalBranchReaders } from '../storage/final-branch-readers';
import { isDustOutput } from './closing';
import { satPerVbyteToSatPerKw } from './types';
import type { matchedAssetPayoutViews } from './asset-splice-output-view';
import {
	assetAnchorChildKey,
	assetAnchorCoins,
	assetAnchorEndedKey,
	assetHtlcHasDeadline
} from './anchor-children';
import {
	assetHtlcEndedKey,
	claimWallet,
	otherClaims
} from './asset-claim-holds';
import {
	assetHtlcChildFee,
	assetHtlcRaiseDue,
	assetHtlcRaiseTarget,
	CLAIM_RAISE_TEXTS,
	FIRST_RATE,
	orGiveBack,
	waitsForEstimate,
	type IFinalClaimRules
} from './claim-raise';
import {
	EXIT_CHILD_VBYTES,
	exitChildPrice,
	type IExitChildPrice,
	type IExitWorth
} from './exit-child-price';
import type { IFinalOutputClaim } from './final-output-claims';
import { isUnansweredRead } from './unanswered-read';

type Match = ReturnType<typeof matchedAssetPayoutViews>[number];
/** What is read of a commitment. */
type Commitment = Pick<Match, 'holder' | 'point'> & {
	view: Pick<Match['view'], 'outputMap' | 'htlcs'>;
};
/** What is read of the rules for the claims. */
type ClaimHost = Partial<
	Pick<IFinalClaimRules, 'wallet' | 'running' | 'report' | 'blockRenewed'>
>;
type Spec = { prevTx: Buffer; prevOutputIndex: number; sequence: number };
type AnchorAt = Parameters<NonNullable<IFinalOutputClaim['anchor']>>[0];

/** Every input of a child (BIP 125). */
const RBF = 0xfffffffd;
/** The wallet's change script, P2WPKH, for the size before it is known. */
const P2WPKH_PLACEHOLDER = Buffer.concat([Buffer.of(0, 20), Buffer.alloc(20)]);

const idOf = (input: { hash: Buffer }): string =>
	Buffer.from(input.hash).reverse().toString('hex');
const pointOf = (c: ISpliceWalletInput): string =>
	Transaction.fromBuffer(c.prevTx).getId() + ':' + c.prevOutputIndex;
const reason = (e: unknown): string =>
	e instanceof Error ? e.message : String(e);

/**
 * #2187 Step 6c4 (sections 1 to 4 with v1.1 MUST-1 and SHOULD-1): this
 * node's anchor on a commitment of the private splice profile, the
 * peer's (revoked or not) or this node's own, as a claim. While the
 * commitment waits at height 0 and one of `claims` counts a coin, its
 * hook builds a wallet child of the anchor (CPFP) that brings the package
 * to `rate`, re-bids it at 6b2's cadence and sends the top again while
 * its coins restore by name; its `need` counts the coins child 0 takes
 * until it is recorded; at 6 deep its `ended` writes the end of the
 * funding outpoint, which frees every commitment's children. None when
 * the commitment has no anchor of this node's key.
 *
 * Under mainnet's rules a commitment of any final channel has it, whether or
 * not a payment is open, and `exitChildPrice` says what the child pays.
 */
export function assetAnchorClaim(o: {
	storage: IFinalOpeningRuntime['storage'];
	id: string;
	parent: Transaction;
	match: Commitment;
	keys: IChannelKeys;
	rate: number;
	payments: ClaimHost;
	claims: readonly IFinalOutputClaim[];
	mainnet?: {
		rules: IFinalClaimRules;
		/** What the commitment brings, given the first deadline of the claims that count. */
		worth: (deadline: number | undefined) => IExitWorth;
	};
}): IFinalOutputClaim | undefined {
	const { storage, id, parent, match, keys, payments, mainnet } = o;
	const { view } = match;
	const remote = match.holder === 'remote';
	const index = remote
		? view.outputMap.anchorRemote
		: view.outputMap.anchorLocal;
	if (index === undefined) return undefined;
	// 1.2: a script of another key, a local commitment of another device
	// among them, builds nothing.
	const secret = remote
		? keys.paymentBasepointSecret
		: derivePrivateKey(
				keys.delayedPaymentBasepointSecret,
				match.point,
				keys.channelBasepoints.delayedPaymentBasepoint
		  );
	const anchor = buildTaprootAnchorOutput(getPublicKey(secret));
	const out = parent.outs[index];
	if (!out || !anchor.output.equals(out.script)) return undefined;
	const txid = parent.getId();
	const funding = parent.ins[0];
	const fundingAt = idOf(funding) + ':' + funding.index;
	const counted = o.claims.filter((c): boolean => 'need' in c);
	// 1.2: the claims that count a coin; a read that throws counts. #2187
	// Step 6d (3.2): so does a claim with a deadline whose carrier pays its
	// own fee, since its commitment must still confirm before the expiry.
	const needing = (): IFinalOutputClaim[] =>
		counted.filter((c): boolean => {
			try {
				return (c.need ?? 0) > 0 || assetHtlcHasDeadline(c);
			} catch {
				return true;
			}
		});
	const kidsOf = (commitment: string): Transaction[] => {
		const kids: Transaction[] = [];
		for (;;) {
			const raw = storage.finalSponsoredClaim(
				id,
				assetAnchorChildKey(commitment, kids.length)
			);
			if (!raw) return kids;
			kids.push(Transaction.fromBuffer(raw));
		}
	};
	const waits = (why: string): Error =>
		Error(
			CLAIM_RAISE_TEXTS.anchorWaits +
				why +
				' (channel ' +
				id +
				', commitment ' +
				txid +
				')'
		);
	const prevOf = (input: { hash: Buffer }): Transaction | undefined => {
		const prev = idOf(input);
		if (prev === txid) return parent;
		const raw = storage.finalSponsoredClaim(id, prev);
		return raw ? Transaction.fromBuffer(raw) : undefined;
	};
	const specOf = (input: { hash: Buffer; index: number }): Spec | undefined => {
		const prev = prevOf(input);
		return prev
			? { prevTx: prev.toBuffer(), prevOutputIndex: input.index, sequence: RBF }
			: undefined;
	};

	/**
	 * SHOULD-1: the recorded children of every other commitment of the
	 * funding outpoint (stored under its own txid, one input) while its
	 * end is not written.
	 */
	const otherGroups = (): Transaction[][] => {
		if (
			storage.finalSponsoredClaim(
				id,
				assetAnchorEndedKey(idOf(funding), funding.index)
			)
		)
			return [];
		const groups: Transaction[][] = [];
		for (const r of finalBranchReaders(storage)?.finalOutputClaimRecords(id) ??
			[]) {
			const tx = Transaction.fromHex(r.raw);
			if (
				r.template !== tx.getId() ||
				r.template === txid ||
				tx.ins.length !== 1 ||
				idOf(tx.ins[0]) + ':' + tx.ins[0].index !== fundingAt
			)
				continue;
			const kids = kidsOf(r.template);
			if (kids.length) groups.push(kids);
		}
		return groups;
	};

	/**
	 * One pass of the hook (3.1 with v1.1 MUST-1), under its key; `pass`
	 * names the top once its coins restore by name.
	 */
	const childOnce = async (
		at: AnchorAt,
		pass: { resend: Transaction | null }
	): Promise<Transaction | null> => {
		const { tip, fundingValue } = at;
		// 1. A claim that counts a coin, else nothing.
		const needs = needing();
		if (!needs.length && !mainnet) return null;
		// 2. The recorded children, the top last.
		const kids = kidsOf(txid);
		const top = kids[kids.length - 1];
		const spentBy = kids.map((k): string => k.getId());
		// Only one commitment of the channel can be in a block, so the coins that
		// the claims and the children on the others hold can pay for this one too.
		const wallet = mainnet
			? claimWallet(payments.wallet, storage, id, txid)
			: payments.wallet;
		// 3. MUST-1: the top can be sent when its coins restore by name in
		// one call: listed and held (6c3's exception), or spent by a
		// recorded child that stands (6b2's MUST-1).
		let sendable: ISpliceWalletInput[] | undefined;
		if (top && wallet?.restoreFeeBumpInputs) {
			const specs = top.ins.slice(1).map(specOf);
			if (specs.every((x): boolean => x !== undefined))
				try {
					sendable = await wallet.restoreFeeBumpInputs(specs as Spec[], {
						spentBy
					});
				} catch {
					sendable = undefined;
				}
		}
		const resend = sendable ? top : null;
		pass.resend = resend;
		if (resend && at.offered === false) return resend;
		// 4. The cadence (3.2): child 0 at once, then 6b2's from the top's
		// locktime, by the earliest expiry of the claims that count.
		const expiry = Math.min(
			...needs.map(
				(c): number =>
					view.htlcs.find((h): boolean => h.outputIndex === c.outputIndex)?.htlc
						.cltvExpiry ?? Number.POSITIVE_INFINITY
			)
		);
		if (
			top &&
			!mainnet &&
			!assetHtlcRaiseDue({
				kind: 'htlc_success',
				since: top.locktime,
				tip,
				due: 0,
				sourceHeight: 0,
				cltvExpiry: expiry,
				toSelfDelay: 0
			})
		)
			return resend;
		// 5. The price (3.3): the commitment's fee, and every recorded
		// child's from its records; `current` with the top only when it can
		// be sent.
		const paid = (tx: Transaction): number =>
			tx.ins.reduce((a, x): number => {
				const prev = prevOf(x);
				if (!prev) throw waits(CLAIM_RAISE_TEXTS.unpriced);
				return a + prev.outs[x.index].value;
			}, 0) - tx.outs.reduce((a, y): number => a + y.value, 0);
		const claimFee = Math.max(
			0,
			fundingValue - parent.outs.reduce((a, y): number => a + y.value, 0)
		);
		const claimVsize = parent.virtualSize();
		const recorded = kids.map((k): { fee: number; vsize: number } => ({
			fee: paid(k),
			vsize: k.virtualSize()
		}));
		const last = sendable ? recorded[recorded.length - 1] : undefined;
		const current = last
			? (claimFee + last.fee) / (claimVsize + last.vsize)
			: claimFee / claimVsize;
		const priceUnder = ({
			rules,
			worth
		}: NonNullable<typeof mainnet>): IExitChildPrice => {
			const brings = worth(needs.length ? expiry : undefined);
			// What comes home without a deadline goes at the live rate.
			const unpriced =
				brings.rest > 0 && waitsForEstimate(rules, txid + ':' + index);
			return exitChildPrice({
				worth: brings,
				commitment: { fee: claimFee, vsize: claimVsize },
				children: recorded,
				current,
				tip,
				since: top?.locktime,
				vsize: top?.virtualSize() ?? EXIT_CHILD_VBYTES,
				rate: o.rate,
				live: unpriced ? undefined : rules.live ?? FIRST_RATE,
				refused: at.refused,
				// With no child yet both are undefined: the commitment was refused
				// at what it pays itself.
				again: at.went === top?.getId()
			});
		};
		const price = mainnet && priceUnder(mainnet);
		if (price?.held) at.waits?.('fee', 'the child is at its limit');
		const target = price
			? price.target
			: assetHtlcRaiseTarget({ first: 0, current, rate: o.rate }) ?? undefined;
		if (target === undefined) return resend;
		/** No child of a higher rate for now. */
		const without = (why: string, error?: unknown): Transaction | null => {
			if (!mainnet) throw waits(why);
			at.waits?.(isUnansweredRead(error) ? 'server' : 'coin', why);
			return resend;
		};
		// 6. The wallet, then the coins (3.4 with v1.1 SHOULD-1).
		if (!wallet?.selectFeeBumpInputs || !wallet.restoreFeeBumpInputs)
			return without(CLAIM_RAISE_TEXTS.noWallet);
		const restore = wallet.restoreFeeBumpInputs.bind(wallet);
		const named = async (
			input: { hash: Buffer; index: number },
			by: readonly string[]
		): Promise<ISpliceWalletInput | undefined> => {
			const spec = specOf(input);
			if (!spec || !by.length) return undefined;
			try {
				return (await restore([spec], { spentBy: by }))[0];
			} catch {
				return undefined;
			}
		};
		const coins: ISpliceWalletInput[] = [];
		const taken = new Set<string>();
		const add = (coin: ISpliceWalletInput | undefined): void => {
			if (!coin || taken.has(pointOf(coin))) return;
			taken.add(pointOf(coin));
			coins.push(coin);
		};
		// A re-bid: the top's coins, by name; one that does not restore is
		// left out.
		if (sendable) sendable.forEach(add);
		else
			for (const input of top?.ins.slice(1) ?? [])
				add(await named(input, spentBy));
		let script = top ? Buffer.from(top.outs[0].script) : P2WPKH_PLACEHOLDER;
		/** With the weight of `more` coins that are not chosen yet. */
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
			tx.locktime = tip;
			tx.addInput(parent.getHash(), index, RBF);
			for (const coin of coins)
				tx.addInput(
					Transaction.fromBuffer(coin.prevTx).getHash(),
					coin.prevOutputIndex,
					RBF
				);
			for (let n = 0; n < more; n++) tx.addInput(Buffer.alloc(32), n);
			tx.addOutput(script, 0);
			tx.setWitness(0, [Buffer.alloc(64)]);
			for (let n = 1; n < tx.ins.length; n++)
				tx.setWitness(n, [Buffer.alloc(72), Buffer.alloc(33)]);
			const vsize = tx.virtualSize();
			const feeAt = (rate: number): number =>
				assetHtlcChildFee({
					target: rate,
					claimFee,
					claimVsize,
					vsize,
					children: recorded
				});
			const most = price?.most(vsize) ?? Infinity;
			const fee = Math.min(feeAt(target), most);
			tx.ins.forEach((_, n): void => tx.setWitness(n, []));
			return {
				tx,
				value:
					out.value +
					coins.reduce((a, c): number => a + Number(c.value), 0) -
					fee,
				rate: fee / vsize,
				atCap: most < feeAt(0)
			};
		};
		const dust = (value: number): boolean =>
			value <= 0 || isDustOutput(script, BigInt(value));
		let built = make();
		if (dust(built.value)) {
			if (top) {
				// 6c3's 1.4: the older children's coins, by name, before a new one.
				for (const k of kids.slice(0, -1))
					for (const input of k.ins.slice(1))
						if (!taken.has(idOf(input) + ':' + input.index))
							add(await named(input, spentBy));
			} else if (!mainnet) {
				// SHOULD-1: child 0 first reuses the held coins of the children
				// of every other commitment of the funding outpoint, each by name;
				// at most one of the two commitments confirms.
				let others: Transaction[][] = [];
				try {
					others = otherGroups();
				} catch {
					others = [];
				}
				for (const group of others) {
					const by = group.map((k): string => k.getId());
					for (const k of group)
						for (const input of k.ins.slice(1))
							if (!taken.has(idOf(input) + ':' + input.index))
								add(await named(input, by));
					if (coins.length && script === P2WPKH_PLACEHOLDER)
						script = Buffer.from(group[group.length - 1].outs[0].script);
				}
			}
			built = make();
		}
		const capped = (): Transaction | null => {
			at.waits?.('fee', 'the child is at its limit');
			return resend;
		};
		const keep = (): Transaction => {
			// 3.5: each coin signed by its signer, then the anchor by the key
			// path over every prevout.
			const child = built.tx;
			child.outs[0].value = built.value;
			coins.forEach((coin, n): void =>
				child.setWitness(n + 1, coin.signWitness(child, n + 1, coin.value))
			);
			const digest = child.hashForWitnessV1(
				0,
				[
					out.script,
					...coins.map(
						(c): Buffer =>
							Transaction.fromBuffer(c.prevTx).outs[c.prevOutputIndex].script
					)
				],
				[out.value, ...coins.map((c): number => Number(c.value))],
				Transaction.SIGHASH_DEFAULT
			);
			child.setWitness(0, [
				signTaprootHtlcLeaf(
					digest,
					tweakTaprootKeyPathPrivkey(secret, anchor.merkleRoot)
				)
			]);
			// 3.6: the records before the broadcast: the commitment (child 0),
			// each coin's previous transaction, then the child; the stored raw.
			if (!kids.length) storage.finalSponsoredClaim(id, txid, parent.toHex());
			for (const coin of coins) {
				const prev = Transaction.fromBuffer(coin.prevTx);
				storage.finalSponsoredClaim(id, prev.getId(), prev.toHex());
			}
			return Transaction.fromBuffer(
				storage.finalSponsoredClaim(
					id,
					assetAnchorChildKey(txid, kids.length),
					child.toHex()
				)!
			);
		};
		if (built.atCap) return capped();
		if (!dust(built.value)) return keep();
		// No coin is asked for whose weight alone takes the child over its limit.
		if (make(1).atCap) return capped();
		let chosen: Awaited<ReturnType<typeof wallet.selectFeeBumpInputs>>;
		try {
			chosen = await wallet.selectFeeBumpInputs(
				BigInt(Math.max(1, -built.value)),
				satPerVbyteToSatPerKw(Math.min(target, built.rate)),
				// 3.4: child 0 takes kept coins first (the owner's order), a
				// re-bid free coins only.
				{
					confirmedOnly: true,
					sponsorCoins: kids.length || !counted.length ? 'never' : 'first'
				}
			);
		} catch (e) {
			return without(reason(e), e);
		}
		const child = orGiveBack(mainnet && payments, chosen.inputs, () => {
			chosen.inputs.forEach(add);
			if (!kids.length) script = Buffer.from(chosen.changeScript);
			built = make();
			return built.atCap || dust(built.value) ? undefined : keep();
		});
		if (child) return child;
		return built.atCap ? capped() : without(CLAIM_RAISE_TEXTS.change);
	};

	const claim: IFinalOutputClaim = {
		outputIndex: index,
		relativeDelay: 0,
		absoluteHeight: 0,
		tx: null,
		anchor: async (at): Promise<Transaction | null> => {
			const busy = id + ':' + txid + ':anchor';
			if (payments.running?.has(busy)) return null;
			payments.running?.add(busy);
			const pass: { resend: Transaction | null } = { resend: null };
			try {
				return await childOnce(at, pass);
			} catch (e) {
				// 3.2 with the diff review's MUST-1: a pass that builds no child
				// sends the top again once its coins restore; its reason is
				// reported once (here, so the watcher does not report it too).
				if (!pass.resend) throw e;
				payments.report?.(e instanceof Error ? e : Error(reason(e)));
				return pass.resend;
			} finally {
				payments.running?.delete(busy);
			}
		},
		// 4.3: the end of the funding outpoint, raw the commitment, the
		// first record wins; the release as 6c1's ends land it. Under
		// mainnet's rules the children on the other fundings end with it, and
		// the claims on every other commitment.
		ended: (): void => {
			try {
				endGroups(
					storage,
					id,
					parent,
					[fundingAt, ...(mainnet ? openGroups(storage, id) : [])],
					mainnet && otherClaims(storage, id, txid)
				);
			} catch (e) {
				const error = Error(
					CLAIM_RAISE_TEXTS.endUnrecorded +
						reason(e) +
						' (channel ' +
						id +
						', output ' +
						fundingAt +
						')'
				);
				payments.report?.(error);
				throw error;
			}
			if (payments.blockRenewed?.() !== false)
				void payments.wallet
					?.renewFinalOpeningPledges?.()
					.catch(
						(e: unknown): void =>
							payments.report?.(e instanceof Error ? e : Error(String(e)))
					);
		}
	};
	// 1.3: the coins child 0 takes, until it is recorded; only beside a
	// claim that counts, so no tally opens at height 0 for none. A read
	// that throws counts them: too many, never too few.
	if (counted.length)
		Object.defineProperty(claim, 'need', {
			enumerable: true,
			configurable: true,
			get: (): number => {
				try {
					if (
						!needing().length ||
						storage.finalSponsoredClaim(id, assetAnchorChildKey(txid, 0))
					)
						return 0;
				} catch {
					// Counted below.
				}
				return assetAnchorCoins(view.htlcs.length, o.rate);
			}
		});
	return claim;
}

/**
 * #2187 Step 6d (3.1 with v1.1 MUST-4 and NIT-12): the end of the anchor
 * groups of a funding outpoint that a transaction other than their
 * commitment spent 6 deep (a splice, a conversion, a commitment with no
 * output of this node's, or one whose builder throws). Nothing is fetched
 * unless a stored commitment of the outpoint (a record keyed by its own
 * txid, one input at the outpoint) has child 0 and no end is written; the
 * spender must spend the outpoint; its raw is the end, the first record
 * winning. Its release lands at the next block's renewal.
 */
export async function endAnchorGroups(
	storage: IFinalOpeningRuntime['storage'],
	id: string,
	outpoint: string,
	spender: () => Promise<Buffer>,
	/**
	 * The channel's close, with which the groups of its other fundings end as
	 * well, and the claims on its other commitments.
	 */
	close?: string
): Promise<void> {
	const open = openGroups(storage, id);
	const claims = close ? otherClaims(storage, id, close) : [];
	if (!open.has(outpoint) && !(close && open.size) && !claims.length) return;
	const raw = await spender();
	const spend = Transaction.fromBuffer(raw);
	if (
		!spend.ins.some(
			(input): boolean => idOf(input) + ':' + input.index === outpoint
		)
	)
		return;
	if (spend.getId() === close) endGroups(storage, id, spend, open, claims);
	else if (open.has(outpoint)) endGroups(storage, id, spend, [outpoint]);
}

/** The funding outpoints of the commitments that have a child and no end. */
function openGroups(
	storage: IFinalOpeningRuntime['storage'],
	id: string
): Set<string> {
	const open = new Set<string>();
	for (const r of finalBranchReaders(storage)?.finalOutputClaimRecords(id) ??
		[]) {
		const tx = Transaction.fromHex(r.raw);
		if (
			r.template !== tx.getId() ||
			tx.ins.length !== 1 ||
			!storage.finalSponsoredClaim(id, assetAnchorChildKey(r.template, 0))
		)
			continue;
		const [at] = tx.ins;
		if (
			!storage.finalSponsoredClaim(id, assetAnchorEndedKey(idOf(at), at.index))
		)
			open.add(idOf(at) + ':' + at.index);
	}
	return open;
}

/** Write that the groups of these funding outpoints, and these claims, end with `spend`. */
function endGroups(
	storage: IFinalOpeningRuntime['storage'],
	id: string,
	spend: Transaction,
	outpoints: Iterable<string>,
	claims: ReturnType<typeof otherClaims> = []
): void {
	const end = (key: string): void => {
		storage.finalSponsoredClaim(id, key, spend.toHex());
	};
	for (const outpoint of outpoints) {
		const [txid, index] = outpoint.split(':');
		end(assetAnchorEndedKey(txid, Number(index)));
	}
	for (const { txid, index } of claims) end(assetHtlcEndedKey(txid, index));
}
