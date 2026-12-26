import {
	confirmAssetPayout,
	detached,
	ownAssetPayout,
	retainAssetPayout
} from './asset-payout-receipt';
import { Transaction } from 'bitcoinjs-lib';
import type {
	IAssetOpeningHtlcPayout,
	IAuxiliaryDualFunding
} from '../channel/asset-opening-provider';
import type { IFinalOpeningRuntime } from '../channel/final-opening-runtime';
import { decodeAssetUpdateIntent } from '../channel/asset-splice-update-intent';
import type { AssetUpdateChange } from '../channel/asset-splice-update-provider';
import type { IAssetSpliceLeaves } from '../channel/final-opening-commitment';
import { sha256 } from '../crypto/provider';
import { derivePrivateKey, deriveRevocationPrivkey } from '../keys/derivation';
import { getPerCommitmentPoint } from '../channel/channel-helpers';
import { deriveChannelKeys } from '../keys/wallet-keys';
import { decodeCommitmentSignedMessage } from '../message/channel-commitment';
import { MessageType } from '../message/types';
import {
	buildTaprootSecondLevelOutput,
	tweakTaprootKeyPathPrivkey
} from '../script/commitment-taproot';
import { verifyTaprootHtlcLeaf } from '../script/htlc-taproot';
import {
	acknowledgedAndAbove,
	assetUpdateHistory,
	inFlightAssetUpdates
} from '../storage/asset-update-history';
import { assetUpdateOutbox } from '../storage/asset-update-outbox';
import {
	publishableAssetSpliceEvidence,
	type AssetSpliceExitEvent
} from '../storage/asset-splice-exit-proofs';
import { assetSpliceSignatureFrame } from '../storage/asset-splice-release-replay';
import {
	ASSET_HTLC_CHANGE_OUTPUT,
	assetHtlcSweepSigner,
	checkSponsoredHtlc,
	fundAssetHtlcClaim,
	type IAssetHtlcFee
} from './asset-htlc-bitcoin';
import { isDustOutput } from './closing';
import type { ISpliceWalletInput } from '../channel/channel';
import type { IFundingProvider } from '../node/types';
import { FIXED_OUTPUT_FEE_TIMING, satPerVbyteToSatPerKw } from './types';
import { assetHtlcVirtualSigner } from './asset-htlc-signing';
import {
	type matchedAssetPayoutViews,
	retainedAssetFundingLineage
} from './asset-splice-output-view';
import {
	ASSET_HTLC_FAIL_BACK_DEPTH,
	finalHtlcClaim,
	type IFinalOutputClaim,
	sponsorFinalClaim
} from './final-output-claims';

type Match = ReturnType<typeof matchedAssetPayoutViews>[number];

type Purpose = IAssetOpeningHtlcPayout['kind'];
type History = ReturnType<typeof assetUpdateHistory>;

/**
 * The texts of a claim that waits for a wallet coin (#2187 Step 6b, section
 * 8), and of a raise that waits (#2187 Step 6b2, section 4).
 */
export const ASSET_HTLC_CLAIM_TEXTS = {
	waits: 'Asset HTLC claim waits for a wallet coin: ',
	change: 'the wallet coin leaves change below the dust limit',
	noWallet: 'the node has no fee wallet',
	coinGone: "the wallet coin selected for the claim is no longer the wallet's",
	raiseWaits: 'Asset HTLC claim raise waits: ',
	atCap: 'the claim and its child pay their cap',
	changeAbsent: "the claim's change is not in the wallet yet",
	unpriced: "the claim's coins are not on record",
	endUnrecorded: 'Asset HTLC claim end could not be recorded: ',
	/** #2187 Step 6c4 (section 6, T1): an anchor child that waits. */
	anchorWaits: 'Asset HTLC anchor child waits: '
} as const;

/** The `output-claim` key of a sponsored claim's child n (#2187 Step 6b2, 2.6). */
export function assetHtlcChildKey(txid: string, n: number): string {
	return sha256(Buffer.from('asset-htlc-fee-child/' + txid + '/' + n)).toString(
		'hex'
	);
}

/**
 * #2187 Step 6c4 (4.1): the `output-claim` key of child n of this node's
 * anchor on the commitment `txid`.
 */
export function assetAnchorChildKey(txid: string, n: number): string {
	return sha256(Buffer.from('asset-anchor-child/' + txid + '/' + n)).toString(
		'hex'
	);
}

/**
 * #2187 Step 6c4 (4.1, 4.3): the `output-claim` key of the end of the
 * anchor children of every commitment of the funding outpoint
 * `txid:index`, raw the commitment that won, 6 deep.
 */
export function assetAnchorEndedKey(txid: string, index: number): string {
	return sha256(
		Buffer.from('asset-anchor-ended/' + txid + ':' + index)
	).toString('hex');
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

/**
 * The `output-claim` key of an HTLC outpoint's coin selection (#2187 Step
 * 6b, 2.4). From generation `g` 1 (#2187 Step 6c3, 2.1) it keeps either
 * form's selection, a sponsored spend's too, under a key of its own.
 */
export function assetHtlcSelectionKey(
	txid: string,
	index: number,
	g?: number
): string {
	return sha256(
		Buffer.from(
			'asset-htlc-fee-input/' + txid + ':' + index + (g ? '/' + g : '')
		)
	).toString('hex');
}

/**
 * #2187 Step 6c3 (2.1): the `output-claim` key of an HTLC outpoint's
 * retirement of generation `k`, raw the retired payout (or its selection
 * or spend when none was retained). An outpoint's generation is the count
 * of these from 0; the first record wins.
 */
export function assetHtlcRetiredKey(
	txid: string,
	index: number,
	k: number
): string {
	return sha256(
		Buffer.from('asset-htlc-retired/' + txid + ':' + index + '/' + k)
	).toString('hex');
}

/** The generation of `txid:index` among `keys` (#2187 Step 6c3, 2.1). */
function generationIn(
	keys: ReadonlySet<string>,
	txid: string,
	index: number
): number {
	let g = 0;
	while (keys.has(assetHtlcRetiredKey(txid, index, g))) g++;
	return g;
}

/**
 * #2187 Step 6b (2.7 with v1.1 MUST-1): the coin selections among a
 * channel's `output-claim` records, each keyed by its own HTLC input's
 * outpoint, raw: the node renews them at start, before any claim pass.
 * #2187 Step 6c3 (2.4 with v1.1 MUST-1): the current generation's, and
 * the next one's whose retirement record is not yet written; a retired
 * one is never pledged again.
 */
export function assetHtlcSelections(
	records: readonly { template: string; raw: string }[]
): string[] {
	const keys = new Set(records.map((r): string => r.template));
	return records
		.filter((r): boolean => {
			const input = Transaction.fromHex(r.raw).ins[0];
			if (!input) return false;
			const txid = Buffer.from(input.hash).reverse().toString('hex'),
				g = generationIn(keys, txid, input.index);
			return (
				r.template === assetHtlcSelectionKey(txid, input.index, g) ||
				r.template === assetHtlcSelectionKey(txid, input.index, g + 1)
			);
		})
		.map((r): string => r.raw);
}

/**
 * #2187 Step 6c1 (1.2 with v1.1 MUST-5): the vbytes one sponsor coin pays
 * for, so that two coins of the size pay the largest sponsored spend and
 * its child's first raise. The larger of S, the largest sponsored spend
 * with one coin and its change (284, the second-level success, at both
 * generations), and ceil(0.75 (S + K + 99)) with K the child of the change
 * alone (110), rounded up to 10.
 */
export const ASSET_SPONSOR_COIN_VBYTES = 370;

/**
 * #2187 Step 6c1 (1.2): the size of one sponsor coin at `rate` sat/vB, its
 * change above the P2WPKH dust limit so no claim refuses it.
 */
export function assetSponsorCoinSatoshis(rate: number): number {
	return Math.ceil(ASSET_SPONSOR_COIN_VBYTES * rate) + 330;
}

/** #2187 Step 6c4 (5.1): a commitment's vbytes with no HTLC output (probe 6c4-1). */
export const ASSET_ANCHOR_COMMITMENT_VBYTES = 240;
/** #2187 Step 6c4 (5.1): the vbytes each taproot HTLC output adds. */
export const ASSET_ANCHOR_HTLC_VBYTES = 43;
/** #2187 Step 6c4 (5.1): an anchor child with the anchor alone, its output included. */
export const ASSET_ANCHOR_CHILD_VBYTES = 99;
/**
 * #2187 Step 6c4 (5.1 with v1.1 MUST-2): the change output the wallet's
 * selection adds on top of the child's own, so the count pays it twice.
 */
export const ASSET_ANCHOR_CHANGE_VBYTES = 31;

/**
 * #2187 Step 6c4 (5.1 with v1.1 MUST-2): the coins of the size an anchor
 * child needs to bring a commitment of `htlcs` HTLC outputs, as if it paid
 * no fee, to `rate`, its output above the P2WPKH dust limit; 0 with no
 * HTLC. The smallest n with n coins, the anchor's 330 less the child of
 * the anchor alone, less n coins' 68 vB and the change output the
 * selection adds, at least 294.
 */
export function assetAnchorCoins(htlcs: number, rate: number): number {
	if (htlcs <= 0) return 0;
	const coin = assetSponsorCoinSatoshis(rate);
	const alone = Math.ceil(
		rate *
			(ASSET_ANCHOR_COMMITMENT_VBYTES +
				ASSET_ANCHOR_HTLC_VBYTES * htlcs +
				ASSET_ANCHOR_CHILD_VBYTES)
	);
	let n = 1;
	while (
		n * coin +
			330 -
			alone -
			Math.ceil(rate * (68 * n + ASSET_ANCHOR_CHANGE_VBYTES)) <
		294
	)
		n++;
	return n;
}

/**
 * #2187 Step 6c1 (1.4 with v1.1 Q2 (b) and NIT-6): the coins a claim of
 * the profile may still take, the spend with a deadline and its child
 * coin, one less once its own coin is kept, and two less once its first
 * raise is recorded too (#2187 Step 6c3, 1.5: a later raise takes no kept
 * coin), never below 0. The node's own payment's timeout and the delayed
 * claim lose nothing to time, and a carrier that pays its own fee takes
 * none.
 */
/**
 * #2187 Step 6d (3.2): the claims of the private splice profile with a
 * deadline (a coin would be counted if their carrier did not pay), marked
 * at their build.
 */
const deadlineClaims = new WeakSet<IFinalOutputClaim>();

/**
 * Whether a claim of the private splice profile has a deadline, whatever
 * its carrier pays (#2187 Step 6d, 3.2): the anchor child reads it, so a
 * commitment whose deadline claims pay their own fee is still brought to
 * the deadline rate. Internal.
 */
export function assetHtlcHasDeadline(claim: IFinalOutputClaim): boolean {
	return deadlineClaims.has(claim);
}

export function assetSponsorNeed(o: {
	kind: string;
	kept: boolean;
	forwarded: boolean;
	carrierPays: boolean;
	/** Its first raise's child is recorded (#2187 Step 6c3, 1.5). */
	raised?: boolean;
}): number {
	if (o.carrierPays) return 0;
	const need =
		o.kind === 'htlc_revocation'
			? 4
			: o.kind === 'htlc_success' ||
			  o.kind === 'htlc_second_level_success' ||
			  o.kind === 'second_level_revocation' ||
			  ((o.kind === 'htlc_timeout' ||
					o.kind === 'htlc_second_level_timeout') &&
					o.forwarded)
			? 2
			: 0;
	return need > 0 && o.kept ? Math.max(0, need - (o.raised ? 2 : 1)) : need;
}

/** An HTLC of a channel's ledger, as the sponsor count reads it (#2187 Step 6c1, 1.3). */
export interface IAssetSponsorLedgerHtlc {
	offeredBy: 'local' | 'peer';
	id: bigint;
	paymentHash: Buffer;
	/** This side's own resolution of a peer HTLC, by its kind. */
	resolution?: string;
}

/**
 * #2187 Step 6c1 (1.3 with v1.1 MUST-1 and Q2 (b)): 2 coins for each
 * received HTLC this side fulfils or decided or forwards, and for each
 * offered one that is a forward's out; nothing for the node's own
 * payment, an undecided one or one this side fails.
 */
export function assetSponsorLedgerCount(
	htlcs: readonly IAssetSponsorLedgerHtlc[],
	decided: (h: IAssetSponsorLedgerHtlc) => boolean,
	forwardIn: (h: IAssetSponsorLedgerHtlc) => boolean,
	forwardOut: (h: IAssetSponsorLedgerHtlc) => boolean
): number {
	let count = 0;
	for (const h of htlcs)
		if (
			h.offeredBy === 'local'
				? forwardOut(h)
				: h.resolution === 'fulfill' ||
				  (h.resolution === undefined && (decided(h) || forwardIn(h)))
		)
			count += 2;
	return count;
}

/** The `output-claim` key of an HTLC output's end, spent 6 deep (#2187 Step 6c1, 2.1). */
export function assetHtlcEndedKey(txid: string, index: number): string {
	return sha256(Buffer.from('asset-htlc-ended/' + txid + ':' + index)).toString(
		'hex'
	);
}

/**
 * #2187 Step 6c1 (2.2 with v1.1 NIT-2): the outpoints a channel's claims
 * hold until the HTLC output they serve is spent 6 deep, from its
 * `output-claim` records read by key: each selection's coins, the
 * retained payout's coins and change, every recorded child's output 0 and
 * inputs, and a sponsored second-level spend's coins and change. A group
 * with an ended record, or whose payout pays its own fee, holds nothing.
 * #2187 Step 6c3 (2.4 with v1.1 MUST-1): only the current generation's
 * group and the next one's pending its retirement record; a retired
 * group's coins are freed. `payoutOf` reads generation `g`'s slot.
 */
export function assetHtlcHeldOutpoints(
	records: readonly { template: string; raw: string }[],
	payoutOf: (txid: string, index: number, g: number) => Buffer | undefined
): Set<string> {
	const held = new Set<string>();
	const byKey = new Map<string, Transaction>();
	for (const r of records) byKey.set(r.template, Transaction.fromHex(r.raw));
	const idOf = (input: { hash: Buffer }): string =>
		Buffer.from(input.hash).reverse().toString('hex');
	const inputs = (tx: Transaction, from: number): void => {
		for (const input of tx.ins.slice(from))
			held.add(idOf(input) + ':' + input.index);
	};
	const ended = (txid: string, index: number): boolean =>
		byKey.has(assetHtlcEndedKey(txid, index));
	const keys = new Set(byKey.keys());
	const children = (txid: string): void => {
		for (let n = 0; ; n++) {
			const child = byKey.get(assetHtlcChildKey(txid, n));
			if (!child) break;
			held.add(child.getId() + ':0');
			inputs(child, 0);
		}
	};
	for (const [key, tx] of byKey) {
		const input = tx.ins[0];
		// A coin's previous transaction is keyed by its own txid.
		if (!input || !tx.outs.length || key === tx.getId()) continue;
		const txid = idOf(input);
		if (ended(txid, input.index)) continue;
		const g = generationIn(keys, txid, input.index);
		const at = [g, g + 1].find(
			(k): boolean =>
				k > 0 && key === assetHtlcSelectionKey(txid, input.index, k)
		);
		if (at === undefined && g > 0) continue;
		if (at !== undefined || key === assetHtlcSelectionKey(txid, input.index)) {
			const raw = payoutOf(txid, input.index, at ?? 0);
			const payout = raw && Transaction.fromBuffer(raw);
			// The host's one-input payout pays its own fee (6b's MUST-2 end).
			if (payout && payout.ins.length === 1) continue;
			inputs(tx, 1);
			if (!payout) {
				// A generation's sponsored spend before its slot is written.
				if (at !== undefined && tx.outs.length > 1)
					held.add(tx.getId() + ':' + (tx.outs.length - 1));
				continue;
			}
			inputs(payout, 1);
			held.add(payout.getId() + ':' + ASSET_HTLC_CHANGE_OUTPUT);
			children(payout.getId());
			continue;
		}
		// A sponsored zero-fee second-level spend, keyed by its template.
		const template = new Transaction();
		template.version = tx.version;
		template.locktime = tx.locktime;
		template.addInput(Buffer.from(input.hash), input.index, input.sequence);
		template.addOutput(Buffer.from(tx.outs[0].script), tx.outs[0].value);
		if (key !== template.getId()) continue;
		inputs(tx, 1);
		if (tx.outs.length > 1) held.add(tx.getId() + ':' + (tx.outs.length - 1));
		// #2187 Step 6c2 (4.5): its raises' children, as a payout's.
		children(tx.getId());
	}
	// #2187 Step 6c4 (4.2): a stored transaction of one input may be a
	// commitment with anchor children: each child's output 0 and its coins
	// (never the anchor) until the end of the funding outpoint.
	for (const [key, tx] of byKey) {
		if (key !== tx.getId() || tx.ins.length !== 1) continue;
		const input = tx.ins[0];
		if (byKey.has(assetAnchorEndedKey(idOf(input), input.index))) continue;
		for (let n = 0; ; n++) {
			const child = byKey.get(assetAnchorChildKey(key, n));
			if (!child) break;
			held.add(child.getId() + ':0');
			inputs(child, 1);
		}
	}
	return held;
}

/**
 * The private splice profile's chain rules for asset HTLCs (#2187 Step 6a,
 * sections 3 and 4.2), given only with the switch on and a host that
 * declares the payments version.
 */
export interface IProfileClaims {
	/** The preimage this node decided to settle a received HTLC with. */
	decided(hash: Buffer, htlcId: bigint): Buffer | undefined;
	/**
	 * An HTLC with no output on the commitment, with a disclosed preimage:
	 * an offered one, or (#2187 Step 6b, 5.3) a received one, `received`.
	 */
	absent?(
		hash: Buffer,
		htlcId: bigint,
		preimage?: Buffer,
		received?: true
	): void;
	/**
	 * The fee wallet whose coins pay the claims the carrier cannot (#2187
	 * Step 6b, 2.5), and whose children of their change raise them in the
	 * mempool (#2187 Step 6b2).
	 */
	wallet?: Pick<
		IFundingProvider,
		| 'selectFeeBumpInputs'
		| 'pledgeTransactionInputs'
		| 'restoreFeeBumpInputs'
		| 'renewFinalOpeningPledges'
	>;
	/** The node's coin path calls under way, keyed `<channel>:<txid>:<index>` (v1.1 NIT-1). */
	running?: Set<string>;
	/**
	 * Whether a received HTLC is a forward's incoming leg (#2187 Step 6c1,
	 * 1.3): undecided, it still counts its claim's 2 coins on the chain.
	 */
	forwardIn?(htlcId: bigint): boolean;
	/** A fault the claim reports and goes on past (v1.1 SHOULD-3). */
	report?(error: Error): void;
	/**
	 * Whether this node's offered HTLC is a forward's outgoing leg (#2187
	 * Step 6b2, v1.1 SHOULD-1): its timeout claim is raised every 2 blocks.
	 */
	forwarded?(htlcId: bigint): boolean;
	/**
	 * The height at which this process sent each claim the wallet's coins
	 * paid, keyed `<channel>:<claim txid>` (#2187 Step 6b2, v1.1 NIT-1).
	 */
	sent?: Map<string, number>;
	/** The watcher's tip, for `sent` (#2187 Step 6b2, v1.1 NIT-1). */
	tip?(): number | undefined;
	/**
	 * The tip at which this process first read a claim's coin gone, keyed
	 * `<channel>:<txid>:<index>` (#2187 Step 6c3, 2.2 with v1.1 SHOULD-2):
	 * the claim is retired only at a later tip that reads it gone again.
	 */
	gone?: Map<string, number>;
	/**
	 * Whether the start's first block renewal has run (#2187 Step 6c1, diff
	 * review R2-a): before it, an ended claim leaves the release to it.
	 */
	blockRenewed?(): boolean;
}

type ClaimWalletCalls = Pick<
	IFundingProvider,
	'selectFeeBumpInputs' | 'pledgeTransactionInputs' | 'restoreFeeBumpInputs'
>;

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

/** The fulfils of every intent stage, either version (#2187 Step 3a, 3.5). */
function disclosedPreimages(
	history: History,
	id: string,
	initiator: boolean
): Buffer[] {
	return [...history.stages]
		.filter(
			([stage]): boolean =>
				stage.endsWith('/intent') || stage.endsWith('/intent-v2')
		)
		.flatMap(
			([, bytes]): ReturnType<typeof decodeAssetUpdateIntent> =>
				decodeAssetUpdateIntent(id, initiator, Buffer.from(bytes, 'hex'))
		)
		.flatMap((change): Buffer[] =>
			change.kind === 'fulfill' ? [change.preimage] : []
		);
}

/**
 * #2187 Step 6a (section 4.2 with v1.1 MUST-1): the offered HTLCs with
 * allocations of the acknowledged state and of the one state above it
 * (secured, or in flight once this side signed it) that have no output on
 * the commitment, each with a preimage a fulfil disclosed. A peer that
 * broadcasts the state above the acknowledged one may have taken an HTLC
 * there, so its preimage ends it fulfilled, not failed.
 *
 * #2187 Step 6b (section 5.3 with v1.1 MUST-3): the received ones too. One
 * of the acknowledged state with no output on a commitment that is not
 * revoked was removed by this side in the round above: with this side's
 * own fulfil of it, or a disclosed one, it ends fulfilled. One of the
 * state above with no output, and every one on a revoked commitment (the
 * overlay's rule), end failed.
 */
function absentOffered(
	storage: IFinalOpeningRuntime['storage'],
	id: string,
	match: Match
): { hash: Buffer; htlcId: bigint; preimage?: Buffer; received?: true }[] {
	const history = match.history ?? assetUpdateHistory(storage, id);
	const { current, next } = acknowledgedAndAbove(history);
	const outputs = new Set(
		match.view.htlcs.map((h): string => h.htlc.offeredBy + '/' + h.htlc.id)
	);
	const opening = storage.loadFinalDaemonOpening(id)!;
	const disclosed = disclosedPreimages(
		history,
		id,
		opening.candidate.isInitiator
	);
	const found = new Map<
		string,
		{ hash: Buffer; htlcId: bigint; preimage?: Buffer; received?: true }
	>();
	const acknowledgedIds = new Set(
		(current?.htlcs ?? []).map((h): string => h.offeredBy + '/' + h.id)
	);
	let own: Map<string, AssetUpdateChange> | undefined;
	for (const h of [...(current?.htlcs ?? []), ...(next?.htlcs ?? [])]) {
		const key = h.offeredBy + '/' + h.id;
		if (
			!h.allocations.length ||
			found.has(key) ||
			(outputs.has(key) && !(h.offeredBy === 'peer' && match.revoked))
		)
			continue;
		const hash = Buffer.from(h.paymentHash, 'hex');
		const matches = (p: Buffer | null | undefined): p is Buffer =>
			!!p && p.length === 32 && sha256(p).equals(hash);
		if (h.offeredBy === 'local') {
			found.set(key, {
				hash,
				htlcId: BigInt(h.id),
				preimage: [...disclosed, storage.loadPreimage(h.paymentHash)].find(
					matches
				)
			});
			continue;
		}
		// Never the node's decision or a stored preimage alone: only a
		// fulfil of this side's that removed it from the acknowledged state.
		let preimage: Buffer | undefined;
		if (!match.revoked && acknowledgedIds.has(key)) {
			try {
				own ??= assetUpdateOutbox(storage, id).ownResolutions;
			} catch {
				own = new Map();
			}
			const fulfil = own.get('peer/' + h.id);
			preimage = [
				fulfil?.kind === 'fulfill' ? fulfil.preimage : undefined,
				...disclosed
			].find(matches);
		}
		found.set(key, { hash, htlcId: BigInt(h.id), preimage, received: true });
	}
	return [...found.values()];
}

export function assetHtlcClaims(
	runtime: IFinalOpeningRuntime,
	id: string,
	parent: Transaction,
	destination: Buffer,
	rate: number,
	match: Match,
	provider?: IAuxiliaryDualFunding,
	trimmed?: (hash: Buffer, htlcId: bigint, preimage?: Buffer) => void,
	payments?: IProfileClaims
): IFinalOutputClaim[] {
	const { storage } = runtime,
		{ view, point, state, holder } = match;
	// A pending conversion's candidate has an empty HTLC ledger (#2151 step 2b).
	if (match.conversion) return [];
	// #2187 Step 6a (section 4.2): before the early returns, since a
	// commitment with no HTLC output can still end one. A throw reports
	// nothing and builds every claim.
	if (payments?.absent && storage.canRecoverAssetSplice) {
		let absent: ReturnType<typeof absentOffered> = [];
		try {
			absent = absentOffered(storage, id, match);
		} catch {
			absent = [];
		}
		for (const a of absent)
			try {
				if (a.received) payments.absent(a.hash, a.htlcId, a.preimage, true);
				else payments.absent(a.hash, a.htlcId, a.preimage);
			} catch {
				// The watcher's report is contained; no claim is lost to it.
			}
	}
	if (
		!storage.canRecoverAssetSplice ||
		(!view.htlcs.length && (!trimmed || state === 0n))
	)
		return [];
	const opening = storage.loadFinalDaemonOpening(id)!;
	const history = match.history ?? assetUpdateHistory(storage, id),
		secured = history.states.get(state),
		// A peer commitment we signed in an unsecured round names the same obligations.
		ledger =
			secured ??
			(holder === 'remote'
				? inFlightAssetUpdates(history).get(state)
				: undefined);
	if (!ledger) throw Error('Missing signed asset HTLC state');
	// A version 2 round's intent is staged as `intent-v2` (#2187 Step 3a, 3.5).
	const disclosures = disclosedPreimages(
		history,
		id,
		opening.candidate.isInitiator
	);
	const preimageFor = (hash: Buffer): Buffer | undefined =>
		[...disclosures, storage.loadPreimage(hash.toString('hex'))].find(
			(p): p is Buffer => !!p && p.length === 32 && sha256(p).equals(hash)
		);
	if (trimmed) {
		const offeredOutputs = new Set(
			view.htlcs
				.filter((h) => h.htlc.offeredBy === 'local')
				.map((h) => String(h.htlc.id))
		);
		for (const h of ledger.htlcs) {
			if (h.offeredBy !== 'local' || offeredOutputs.has(h.id)) continue;
			if (h.allocations.length)
				throw Error('Signed asset HTLC missing its commitment output');
			const hash = Buffer.from(h.paymentHash, 'hex');
			trimmed(hash, BigInt(h.id), preimageFor(hash));
		}
	}
	if (!view.htlcs.length) return [];
	const keys = deriveChannelKeys(
		runtime.root,
		1,
		opening.session.channelKeyIndex
	);
	const local = holder === 'local';
	if (
		local &&
		!getPerCommitmentPoint(keys.perCommitmentSeed, state).equals(point)
	)
		throw Error('Local HTLC commitment point differs from this device');
	const htlcKey = derivePrivateKey(
			keys.htlcBasepointSecret,
			point,
			keys.channelBasepoints.htlcBasepoint
		),
		delayedKey = derivePrivateKey(
			keys.delayedPaymentBasepointSecret,
			point,
			keys.channelBasepoints.delayedPaymentBasepoint
		);
	const revoked =
		match.revoked &&
		deriveRevocationPrivkey(
			keys.revocationBasepointSecret,
			match.revoked,
			keys.channelBasepoints.revocationBasepoint,
			point
		);
	let signed: ReturnType<typeof decodeCommitmentSignedMessage> | undefined;
	if (local) {
		if (!secured) throw Error('Missing signed asset HTLC state');
		const memberIndex = secured.members.findIndex(
			(b) => Transaction.fromHex(b.localCommitment).getId() === parent.getId()
		);
		let raw =
			memberIndex < 0
				? undefined
				: Buffer.from(secured.peerCommitments[memberIndex], 'hex');
		if (!raw) {
			const receipt = publishableAssetSpliceEvidence(
				storage.readAssetSpliceJournal<AssetSpliceExitEvent>(id).records,
				id
			).find(
				(r) =>
					r.stateNumber === String(state) &&
					Transaction.fromHex(r.candidate.localCommitment).getId() ===
						parent.getId()
			);
			if (receipt)
				raw = assetSpliceSignatureFrame(
					storage,
					id,
					receipt.finalDigest,
					false,
					MessageType.COMMITMENT_SIGNED
				);
		}
		if (!raw)
			throw Error('Missing peer signatures for this observed HTLC commitment');
		signed = decodeCommitmentSignedMessage(raw, { customRecords: true });
		if (
			signed.channelId.toString('hex') !== id ||
			!signed.fundingTxid?.equals(parent.ins[0].hash) ||
			signed.htlcSignatures.length !== view.htlcs.length ||
			view.htlcs.some(
				(h, i) =>
					!verifyTaprootHtlcLeaf(
						h.digest,
						view.keys.remoteHtlcPubkey,
						signed!.htlcSignatures[i]
					)
			)
		)
			throw Error('Peer HTLC signatures differ from the observed commitment');
	}
	// #2187 Step 6a (section 3): with the profile's rules a received HTLC is
	// claimed only by this side's fulfil or the node's decision, never by a
	// stored invoice preimage. Either read that throws reads as none.
	let own: ReturnType<typeof assetUpdateOutbox>['ownResolutions'] | undefined;
	const decidedPreimage = (
		rules: IProfileClaims,
		hash: Buffer,
		htlcId: bigint
	): Buffer | undefined => {
		const matches = (p: Buffer | undefined): p is Buffer =>
			!!p && p.length === 32 && sha256(p).equals(hash);
		try {
			own ??= assetUpdateOutbox(storage, id).ownResolutions;
		} catch {
			own = new Map();
		}
		const fulfil = own.get('peer/' + htlcId);
		if (fulfil?.kind === 'fulfill' && matches(fulfil.preimage))
			return fulfil.preimage;
		try {
			const decided = rules.decided(hash, htlcId);
			return matches(decided) ? decided : undefined;
		} catch {
			return undefined;
		}
	};
	return view.htlcs.flatMap((h, i) => {
		const { htlc } = h,
			offered = htlc.offeredBy === 'local';
		const obligation = ledger.htlcs.find(
			(v) => v.id === String(htlc.id) && v.offeredBy === htlc.offeredBy
		);
		if (
			!obligation ||
			obligation.paymentHash !== htlc.paymentHash.toString('hex') ||
			obligation.cltvExpiry !== htlc.cltvExpiry ||
			obligation.amountMsat !== String(htlc.amountMsat)
		)
			throw Error('HTLC differs from the signed obligation');
		const allocations = obligation.allocations.map((a) => ({
			assetId: a.assetId,
			units: BigInt(a.units)
		}));
		const leaves: IAssetSpliceLeaves = match.assets;
		const aux = leaves.htlcs?.find(
			(a) => a.offeredBy === htlc.offeredBy && a.id === htlc.id
		);
		if (!!aux !== !!allocations.length)
			throw Error(
				'HTLC asset recovery leaves differ from the signed allocations'
			);
		const second = buildTaprootSecondLevelOutput(
			view.keys.revocationPubkey,
			view.keys.localDelayedPubkey,
			view.toSelfDelay,
			undefined,
			aux ? { finalLeaf: aux.secondLevel } : 'final'
		);
		const preimage =
			payments && !offered
				? decidedPreimage(payments, htlc.paymentHash, htlc.id)
				: preimageFor(htlc.paymentHash);
		const claim = finalHtlcClaim({
			h,
			parent,
			local,
			revoked,
			delayedKey,
			htlcKey,
			destination: aux
				? Buffer.concat([Buffer.of(0x51, 32), Buffer.alloc(32)])
				: destination,
			feeRate: rate,
			preimage,
			peerSignature: signed?.htlcSignatures[i],
			second,
			toSelfDelay: view.toSelfDelay,
			// #2187 Step 6b (2.2): the claim a wallet coin pays keeps the carrier whole.
			whole: !!payments && !!aux,
			// #2360: with the profile's rules a recovered close waits for it.
			keepSecondLevel: !!payments
		});
		// #2187 Step 6b (5.1): a received HTLC with no decision is watched,
		// so the payer's timeout of it is seen.
		if (!claim && payments && aux && !offered && !revoked) {
			const watched: IFinalOutputClaim = {
				outputIndex: h.outputIndex,
				relativeDelay: 0,
				absoluteHeight: 0,
				tx: null,
				paymentHash: htlc.paymentHash,
				htlcId: htlc.id,
				failBackDepth: ASSET_HTLC_FAIL_BACK_DEPTH,
				received: true as const
			};
			// #2187 Step 6c1 (1.3, 1.4): a forward's in counts its claim's 2
			// coins until it is decided, as the ledger counted it; a read
			// that throws counts it.
			Object.defineProperty(watched, 'need', {
				enumerable: true,
				configurable: true,
				get: (): number => {
					try {
						return payments.forwardIn?.(htlc.id) ? 2 : 0;
					} catch {
						return 2;
					}
				}
			});
			return [watched];
		}
		if (!claim) return [];
		if (!aux) return [claim];
		const kind: Purpose = revoked
			? 'htlc_revocation'
			: local
			? offered
				? 'htlc_second_level_timeout'
				: 'htlc_second_level_success'
			: offered
			? 'htlc_timeout'
			: 'htlc_success';
		const bind = (
			plain: IFinalOutputClaim,
			source: Transaction,
			purpose: Purpose
		): IFinalOutputClaim => {
			const template = plain.tx && detached(plain.tx);
			// #2187 Step 6c3 (2.1, 2.4 with v1.1 NIT-3): the outpoint's
			// generation, read only with the switch on; a read that throws
			// reads the last one found, or with `strict` throws (the count).
			const generation = (strict = false): number => {
				let g = 0;
				if (payments)
					try {
						while (
							storage.finalSponsoredClaim(
								id,
								assetHtlcRetiredKey(source.getId(), plain.outputIndex, g)
							)
						)
							g++;
					} catch (e) {
						// The last generation found.
						if (strict) throw e;
					}
				return g;
			};
			const payoutAt = (g: number): Buffer | null =>
				g
					? storage.assetOpeningPayout(
							id,
							source.getId(),
							undefined,
							plain.outputIndex,
							undefined,
							g
					  )
					: storage.assetOpeningPayout(
							id,
							source.getId(),
							undefined,
							plain.outputIndex
					  );
			/** Generation g's kept selection, or sponsored spend's, key. */
			const keptKey = (g: number): string =>
				g || !plain.sponsor
					? assetHtlcSelectionKey(source.getId(), plain.outputIndex, g)
					: template!.getId();
			const wrapped: IFinalOutputClaim = {
				...plain,
				confirmedOnly: true,
				tx: null,
				sponsor: false,
				child: undefined
			};
			if (!plain.sponsor) {
				wrapped.confirmAssetPayout = confirmAssetPayout(
					storage,
					provider,
					id,
					source.getId(),
					plain.outputIndex,
					payments ? generation : undefined
				);
				// #2360 review SHOULD-1: its generations counted strictly.
				wrapped.ownAssetPayout = ownAssetPayout(
					storage,
					provider,
					id,
					source.getId(),
					plain.outputIndex,
					payments ? (): number => generation(true) : undefined
				);
			}
			// #2187 Step 6c1 (1.4, 2.1): every claim of the profile counts the
			// coins it may still take and marks the end of its output.
			if (payments) {
				const at = source.getId() + ':' + plain.outputIndex;
				Object.defineProperty(wrapped, 'need', {
					enumerable: true,
					configurable: true,
					get: (): number => {
						if (
							!template ||
							provider?.assetSpliceRecoveryVersion !== 1 ||
							!provider.recoverHtlc
						)
							return 0;
						// A read that throws counts the coin as not kept: too many
						// coins kept, never too few. The generation's reads too
						// (#2187 Step 6c3, 1.5 with the diff review's MUST-1): an
						// older generation's first raise would count too few.
						let g = 0;
						let kept = false;
						try {
							g = generation(true);
							kept = !!storage.finalSponsoredClaim(id, keptKey(g));
						} catch {
							kept = false;
						}
						// #2187 Step 6c3 (1.5): two less once its first raise's
						// child is recorded; a read that throws reads not raised.
						let raised = false;
						if (kept)
							try {
								const raw = payoutAt(g);
								raised =
									!!raw &&
									!!storage.finalSponsoredClaim(
										id,
										assetHtlcChildKey(Transaction.fromBuffer(raw).getId(), 0)
									);
							} catch {
								raised = false;
							}
						let forwarded = false;
						if (
							purpose === 'htlc_timeout' ||
							purpose === 'htlc_second_level_timeout'
						)
							try {
								forwarded = !!payments.forwarded?.(htlc.id);
							} catch {
								forwarded = true;
							}
						return assetSponsorNeed({
							kind: purpose,
							kept,
							raised,
							forwarded,
							carrierPays:
								!plain.sponsor &&
								template.outs[0].value !== source.outs[plain.outputIndex].value
						});
					}
				});
				// #2187 Step 6d (3.2 with v1.1 NIT-11): a claim with a deadline,
				// whatever its carrier pays, so its commitment's anchor child is
				// built; `forwarded` is read once more here for a timeout claim,
				// at each build, and a read that throws reads forwarded.
				if (
					template &&
					provider?.assetSpliceRecoveryVersion === 1 &&
					provider.recoverHtlc
				) {
					let forwarded = false;
					if (
						purpose === 'htlc_timeout' ||
						purpose === 'htlc_second_level_timeout'
					)
						try {
							forwarded = !!payments.forwarded?.(htlc.id);
						} catch {
							forwarded = true;
						}
					// #2187 Step 6d (diff review NOTE-2): not a revoked
					// commitment's penalties, whose deadline is the cheater's
					// delay and not this commitment's confirmation, and for which
					// the ledger counts no coin.
					if (
						purpose !== 'htlc_revocation' &&
						purpose !== 'second_level_revocation' &&
						assetSponsorNeed({
							kind: purpose,
							kept: false,
							forwarded,
							carrierPays: false
						}) > 0
					)
						deadlineClaims.add(wrapped);
				}
				// v1.1 NIT-3: the first record wins; the release lands at once.
				wrapped.ended = (spend): void => {
					try {
						storage.finalSponsoredClaim(
							id,
							assetHtlcEndedKey(source.getId(), plain.outputIndex),
							spend.toHex()
						);
					} catch (e) {
						const error = Error(
							ASSET_HTLC_CLAIM_TEXTS.endUnrecorded +
								(e instanceof Error ? e.message : String(e)) +
								' (channel ' +
								id +
								', output ' +
								at +
								')'
						);
						payments.report?.(error);
						throw error;
					}
					// #2187 Step 6c1 (diff review R2-a): only after the start's
					// first block renewal, which the owed renewals follow; before
					// it the release lands at that renewal.
					if (payments.blockRenewed?.() !== false)
						void payments.wallet
							?.renewFinalOpeningPledges?.()
							.catch(
								(e: unknown): void =>
									payments.report?.(e instanceof Error ? e : Error(String(e)))
							);
				};
			}
			if (
				!template ||
				provider?.assetSpliceRecoveryVersion !== 1 ||
				!provider.recoverHtlc
			)
				return wrapped;
			const sponsored = plain.sponsor;
			if (sponsored) {
				wrapped.tx = detached(template);
				// #2187 Step 6c3 (2.4 with v1.1 SHOULD-3): from generation 1 the
				// watcher selects nothing for it, so a retired spend's coins are
				// not pledged again; recover takes its generation's spend.
				wrapped.sponsor = !(payments && generation());
			}
			// #2187 Step 6b (2.2): with the profile's rules a claim the carrier
			// cannot pay takes the wallet coin path, and a kept selection keeps it.
			const fees = !!payments && !!aux && !sponsored;
			const outpoint = source.getId() + ':' + plain.outputIndex;
			const busy = id + ':' + outpoint;
			const wait = (reason: string): Error =>
				Error(
					ASSET_HTLC_CLAIM_TEXTS.waits +
						reason +
						' (channel ' +
						id +
						', output ' +
						outpoint +
						')'
				);
			const reason = (e: unknown): string =>
				e instanceof Error ? e.message : String(e);
			// #2187 Step 6c3 (2.2): T5 for a kept selection's coin read gone.
			const gone = (): Error =>
				Object.assign(wait(ASSET_HTLC_CLAIM_TEXTS.coinGone), {
					coinGone: true
				});
			const isGone = (e: unknown): boolean =>
				(e as { coinGone?: boolean } | null)?.coinGone === true;
			// v1.1 SHOULD-3: a renewal that throws is reported, never a stop.
			const renew = async (tx: Transaction): Promise<void> => {
				try {
					await payments?.wallet?.pledgeTransactionInputs?.(tx.toHex());
				} catch (e) {
					payments?.report?.(wait(reason(e)));
				}
			};
			/**
			 * #2187 Step 6b (2.3 with v1.1 MUST-2, SHOULD-1 and SHOULD-3): the
			 * coins are chosen and kept before this node signs, so the HTLC
			 * input is signed over every prevout once the coins and the change
			 * are in place, and the wallet signs its inputs before the whole is
			 * retained. The kept selection is the template, whatever the rate.
			 */
			const withCoins = async (
				kept: Transaction | undefined,
				secret: Buffer,
				leaf: Parameters<typeof assetHtlcSweepSigner>[3],
				gen: number
			): Promise<{
				bitcoin: ReturnType<typeof assetHtlcSweepSigner>;
				transaction: Transaction;
				feeInputs: NonNullable<IAssetOpeningHtlcPayout['feeInputs']>;
				finish: (payout: Transaction) => Transaction;
			}> => {
				const wallet = payments!.wallet;
				if (!paysAssetHtlcClaims(wallet))
					throw wait(ASSET_HTLC_CLAIM_TEXTS.noWallet);
				let selection = kept;
				let signers: ISpliceWalletInput[] | undefined;
				if (!selection) {
					let chosen: Awaited<
						ReturnType<NonNullable<IFundingProvider['selectFeeBumpInputs']>>
					>;
					try {
						chosen = await wallet.selectFeeBumpInputs(
							BigInt(Math.ceil(template!.virtualSize() * rate)),
							satPerVbyteToSatPerKw(rate),
							// #2187 Step 6c3 (1.3): the smallest kept coin that pays alone.
							{
								confirmedOnly: true,
								excludeTxids: [source.getId()],
								sponsorCoins: 'first'
							}
						);
					} catch (e) {
						throw wait(reason(e));
					}
					const funded = chosen.inputs.length
						? fundAssetHtlcClaim(
								template!,
								chosen.inputs,
								chosen.changeScript,
								rate
						  )
						: null;
					if (!funded) throw wait(ASSET_HTLC_CLAIM_TEXTS.change);
					// The coins' previous transactions first, so a restart can
					// restore their signers; the first record of a key holds.
					for (const input of chosen.inputs) {
						const prev = Transaction.fromBuffer(input.prevTx);
						storage.finalSponsoredClaim(id, prev.getId(), prev.toHex());
					}
					const raw = storage.finalSponsoredClaim(
						id,
						assetHtlcSelectionKey(source.getId(), plain.outputIndex, gen),
						funded.toHex()
					)!;
					selection = Transaction.fromBuffer(raw);
					if (raw.equals(funded.toBuffer())) signers = chosen.inputs;
				}
				// 2.3 step 4: renewed at every call while the claim is due.
				await renew(selection);
				if (!signers)
					try {
						signers = await wallet.restoreFeeBumpInputs(
							selection.ins.slice(1).map(
								(
									input
								): {
									prevTx: Buffer;
									prevOutputIndex: number;
									sequence: number;
								} => {
									const prevTx = storage.finalSponsoredClaim(
										id,
										Buffer.from(input.hash).reverse().toString('hex')
									);
									if (!prevTx) throw Error(ASSET_HTLC_CLAIM_TEXTS.coinGone);
									return {
										prevTx,
										prevOutputIndex: input.index,
										sequence: input.sequence
									};
								}
							),
							// #2187 Step 6c3 (2.2): by name, so a coin another spend
							// took reads gone and a held one restores (1.4).
							{ spentBy: [selection.getId()] }
						);
					} catch {
						// 6b's v1.1 SHOULD-2: the coin left the wallet. A new one is
						// chosen only by a retirement (#2187 Step 6c3, 2.3).
						throw gone();
					}
				const coins = signers;
				if (coins.length !== selection.ins.length - 1) throw gone();
				const carrier = source.outs[plain.outputIndex];
				const fee: IAssetHtlcFee = {
					inputs: selection.ins
						.slice(1)
						.map((input, n): IAssetHtlcFee['inputs'][number] => ({
							hash: Buffer.from(input.hash),
							index: input.index,
							sequence: input.sequence,
							script: Buffer.from(
								Transaction.fromBuffer(coins[n].prevTx).outs[
									coins[n].prevOutputIndex
								].script
							),
							value: Number(coins[n].value)
						})),
					change: {
						script: Buffer.from(selection.outs[1].script),
						value: selection.outs[1].value
					}
				};
				const bitcoin = assetHtlcSweepSigner(
					selection,
					carrier,
					secret,
					leaf,
					fee
				);
				// MUST-2: a host that kept a one-input payout of the outpoint.
				const single = assetHtlcSweepSigner(selection, carrier, secret, leaf);
				const transaction = detached(selection);
				transaction.setWitness(0, []);
				return {
					bitcoin,
					transaction,
					feeInputs: fee.inputs.map(
						(f): NonNullable<IAssetOpeningHtlcPayout['feeInputs']>[number] => ({
							hash: Buffer.from(f.hash),
							index: f.index,
							sequence: f.sequence,
							script: Buffer.from(f.script),
							value: BigInt(f.value)
						})
					),
					finish: (payout: Transaction): Transaction => {
						const both = bitcoin.accepts(payout);
						if (!both && !single.accepts(payout))
							throw Error(
								'Wallet returned an unauthorized asset HTLC transaction'
							);
						// 2.3 step 8: the wallet signs after the HTLC input, then the
						// whole is retained, as the receipt row needs every input.
						if (both)
							for (const [n, coin] of coins.entries())
								payout.setWitness(
									n + 1,
									coin.signWitness(payout, n + 1, coin.value)
								);
						return retainAssetPayout(
							storage,
							provider,
							id,
							source.getId(),
							plain.outputIndex,
							payout,
							gen
						);
					}
				};
			};
			// #2187 Step 6c3 (2.2 with v1.1 SHOULD-1): whether the coins of `tx`
			// whose previous transactions are on record are still the
			// wallet's, restored by name in one call. A coin with no record, a
			// wallet that cannot restore and a read that throws say nothing.
			const alive = async (tx: Transaction): Promise<boolean> => {
				const wallet = payments?.wallet;
				const specs: {
					prevTx: Buffer;
					prevOutputIndex: number;
					sequence: number;
				}[] = [];
				try {
					for (const input of tx.ins.slice(1)) {
						const prevTx = storage.finalSponsoredClaim(
							id,
							Buffer.from(input.hash).reverse().toString('hex')
						);
						if (prevTx)
							specs.push({
								prevTx,
								prevOutputIndex: input.index,
								sequence: input.sequence
							});
					}
				} catch {
					return true;
				}
				if (!specs.length || !wallet?.restoreFeeBumpInputs) return true;
				try {
					await wallet.restoreFeeBumpInputs(specs, { spentBy: [tx.getId()] });
					return true;
				} catch {
					return false;
				}
			};
			// v1.1 SHOULD-2: gone only when a later tip reads it gone again; the
			// first reading marks it, after the read.
			const goneAgain = (): boolean => {
				let tip: number | undefined;
				try {
					tip = payments?.tip?.();
				} catch {
					tip = undefined;
				}
				const marks = payments?.gone;
				if (!marks || tip === undefined) return false;
				const first = marks.get(busy);
				if (first === undefined) {
					marks.set(busy, tip);
					return false;
				}
				return tip > first;
			};
			// 2.3 step 2: the host's slot; a throw keeps the old payout.
			const retireHost = async (): Promise<void> => {
				try {
					await provider.retireHtlcPayout!(
						id,
						source.getId(),
						plain.outputIndex
					);
				} catch (e) {
					throw wait(reason(e));
				}
			};
			// 2.3 step 4: the engine's record, after the new coins; the first
			// record wins, and the next generation reads its coins anew.
			const retireRecord = (g: number, dead: Transaction): void => {
				try {
					storage.finalSponsoredClaim(
						id,
						assetHtlcRetiredKey(source.getId(), plain.outputIndex, g),
						dead.toHex()
					);
				} catch (e) {
					throw wait(reason(e));
				}
				payments?.gone?.delete(busy);
			};
			/**
			 * One claim of generation `gen`, the base's at 0. With `dead`
			 * (#2187 Step 6c3, 2.3 with v1.1 MUST-1), generation gen - 1 is
			 * retired first, `dead` its raw, in order: the host's slot, the new
			 * coins (an interrupted retirement's stored ones as they are), the
			 * engine's record, then the claim. A step that throws is redone at
			 * the next pass.
			 */
			const claimAt = async (
				gen: number,
				feeTx: Transaction | undefined,
				dead?: Transaction
			): Promise<Transaction | null> => {
				const draft = detached(template);
				if (!sponsored) draft.setWitness(0, []);
				else if (!gen) checkSponsoredHtlc(template, feeTx);
				const childSpend = purpose.startsWith('second_level_');
				const secret = revoked
					? tweakTaprootKeyPathPrivkey(
							revoked,
							childSpend ? second.merkleRoot : h.tree.merkleRoot
					  )
					: childSpend
					? delayedKey
					: htlcKey;
				const leaf = revoked
					? undefined
					: childSpend
					? second.delay
					: offered
					? h.tree.timeout
					: h.tree.success;
				const bitcoin = assetHtlcSweepSigner(
					template,
					source.outs[plain.outputIndex],
					secret,
					leaf
				);
				// Read before the coin path's mark, which only the host call's
				// finally clears: a read that throws must not leave it set.
				const fundingLineage =
					match.lineage?.map((e): typeof e => ({ ...e })) ??
					retainedAssetFundingLineage(
						storage,
						id,
						opening.candidate,
						Buffer.from(parent.ins[0].hash).reverse().toString('hex'),
						parent.ins[0].index
					);
				// #2187 Step 6b (2.2, 2.3 step 2): the coin path, one call at a time.
				let sponsoring: Awaited<ReturnType<typeof withCoins>> | undefined;
				let spendTx = feeTx,
					holding = false;
				if (fees) {
					const raw = storage.finalSponsoredClaim(id, keptKey(gen));
					const kept = raw ? Transaction.fromBuffer(raw) : undefined;
					if (
						kept ||
						dead ||
						template.outs[0].value === source.outs[plain.outputIndex].value
					) {
						if (payments!.running?.has(busy)) return null;
						payments!.running?.add(busy);
						try {
							if (dead) await retireHost();
							// v1.1 MUST-1: an interrupted retirement's coins as they are.
							if (dead && kept) retireRecord(gen - 1, dead);
							sponsoring = await withCoins(kept, secret, leaf, gen);
							if (dead && !kept) retireRecord(gen - 1, dead);
							if (kept) payments!.gone?.delete(busy);
						} catch (e) {
							payments!.running?.delete(busy);
							// #2187 Step 6c3 (2.2, 2.3 with v1.1 SHOULD-2): a kept
							// selection whose coin reads gone at two tips is retired.
							if (
								isGone(e) &&
								kept &&
								goneAgain() &&
								!dead &&
								provider.retireHtlcPayout
							)
								return claimAt(gen + 1, feeTx, kept);
							throw e;
						}
					}
				} else if (sponsored && gen) {
					// #2187 Step 6c3 (2.3, 2.4): a generation's spend, under its key.
					if (payments!.running?.has(busy)) return null;
					payments!.running?.add(busy);
					holding = true;
					try {
						if (dead) await retireHost();
						const had = storage.finalSponsoredClaim(id, keptKey(gen));
						if (dead && had) retireRecord(gen - 1, dead);
						if (had) spendTx = Transaction.fromBuffer(had);
						else
							try {
								spendTx = await sponsorFinalClaim(
									runtime,
									payments!.wallet ?? null,
									Buffer.from(id, 'hex'),
									template,
									rate,
									true,
									keptKey(gen)
								);
							} catch (e) {
								throw wait(reason(e));
							}
						if (dead && !had) retireRecord(gen - 1, dead);
						checkSponsoredHtlc(template, spendTx);
					} catch (e) {
						payments!.running?.delete(busy);
						throw e;
					}
				}
				const context = {
					walletGeneration: 5 as const,
					fundingLineage,
					candidate: JSON.parse(
						JSON.stringify(opening.candidate)
					) as typeof opening.candidate,
					holder,
					virtualPayout: {
						channelId: id,
						fundingTxid: Buffer.from(parent.ins[0].hash)
							.reverse()
							.toString('hex'),
						fundingOutputIndex: parent.ins[0].index,
						stateNumber: String(state),
						revocationPubkey: Buffer.from(view.keys.revocationPubkey)
					},
					fundingProofs: Buffer.from(match.fundingProofs, 'hex'),
					exitProofs: Buffer.from(match.exitProofs, 'hex'),
					commitment: detached(parent),
					parent: detached(source),
					outputIndex: plain.outputIndex,
					commitmentOutputIndex: h.outputIndex,
					kind: purpose,
					htlc: {
						...htlc,
						paymentHash: Buffer.from(htlc.paymentHash),
						allocations: allocations.map((a) => ({ ...a }))
					},
					keys: {
						localDelayedPubkey: Buffer.from(view.keys.localDelayedPubkey),
						remotePaymentPubkey: Buffer.from(view.keys.remotePaymentPubkey),
						revocationPubkey: Buffer.from(view.keys.revocationPubkey),
						localHtlcPubkey: Buffer.from(view.keys.localHtlcPubkey),
						remoteHtlcPubkey: Buffer.from(view.keys.remoteHtlcPubkey)
					},
					toSelfDelay: view.toSelfDelay,
					preimage: preimage
						? Buffer.from(preimage)
						: childSpend
						? source.ins[plain.outputIndex]?.witness.find(
								(w) => w.length === 32 && sha256(w).equals(htlc.paymentHash)
						  )
						: undefined,
					peerHtlcSignatures: signed?.customRecords?.get(65537n),
					childSignatureIndex: i,
					secondLevelTemplate: detached(h.secondLevelTx),
					transaction:
						sponsoring?.transaction ?? detached(sponsored ? spendTx! : draft),
					...(sponsoring && { feeInputs: sponsoring.feeInputs })
				};
				let active = true;
				const virtual = assetHtlcVirtualSigner(
					context,
					h,
					htlcKey,
					delayedKey,
					revoked
				);
				let payout: Transaction | null;
				try {
					payout = await provider.recoverHtlc!({
						...context,
						signVirtual(spend) {
							if (!active) throw Error('Expired HTLC signing callback');
							return virtual(spend);
						},
						signSweep(tx) {
							if (sponsored || !active)
								throw Error('Invalid HTLC signing stage');
							return (sponsoring?.bitcoin ?? bitcoin).sign(tx);
						}
					});
				} finally {
					active = false;
					if (sponsoring || holding) payments!.running?.delete(busy);
				}
				if (!payout) return null;
				if (sponsoring) {
					const done = sponsoring.finish(payout);
					// #2187 Step 6b2 (2.2, v1.1 NIT-1): its first raise counts from
					// here; a read that throws leaves the due height to count.
					try {
						const tip = payments!.tip?.();
						if (tip !== undefined)
							payments!.sent?.set(id + ':' + done.getId(), tip);
					} catch {
						// The due height counts.
					}
					return done;
				}
				if (
					sponsored
						? !spendTx!.toBuffer().equals(payout.toBuffer())
						: !bitcoin.accepts(payout)
				)
					throw Error('Wallet returned an unauthorized asset HTLC transaction');
				if (!sponsored)
					return retainAssetPayout(
						storage,
						provider,
						id,
						source.getId(),
						plain.outputIndex,
						payout
					);
				// v1.1 SHOULD-4: a generation's spend with no receipt, as at 0.
				const spendKept = Transaction.fromBuffer(
					(gen
						? storage.assetOpeningPayout(
								id,
								source.getId(),
								payout.toBuffer(),
								plain.outputIndex,
								undefined,
								gen
						  )
						: storage.assetOpeningPayout(
								id,
								source.getId(),
								payout.toBuffer(),
								plain.outputIndex
						  ))!
				);
				// #2187 Step 6c2 (4.3 with v1.1 NIT-4): its first raise counts
				// from here; a read that throws leaves the due height to count.
				if (payments)
					try {
						const tip = payments.tip?.();
						if (tip !== undefined)
							payments.sent?.set(id + ':' + spendKept.getId(), tip);
					} catch {
						// The due height counts.
					}
				return spendKept;
			};
			wrapped.recover = async (feeTx): Promise<Transaction | null> => {
				const g = generation();
				const retained = payoutAt(g);
				if (!retained) return claimAt(g, feeTx);
				const kept = Transaction.fromBuffer(retained);
				if (!(fees || (sponsored && !!payments)) || kept.ins.length < 2)
					return kept;
				// 2.3 step 1: a sponsored payout's coins are pledged again, and a
				// sponsored spend's (#2187 Step 6c3, 2.2).
				await renew(kept);
				// #2187 Step 6c3 (2.2, 2.3 with v1.1 SHOULD-2): a payout whose coin
				// reads gone at two tips is retired, and sent until then, and
				// whenever the retirement waits.
				if (await alive(kept)) {
					payments!.gone?.delete(busy);
					return kept;
				}
				if (!goneAgain() || !provider.retireHtlcPayout) {
					payments!.report?.(wait(ASSET_HTLC_CLAIM_TEXTS.coinGone));
					return kept;
				}
				try {
					return (await claimAt(g + 1, undefined, kept)) ?? kept;
				} catch (e) {
					payments!.report?.(e instanceof Error ? e : Error(String(e)));
					return kept;
				}
			};
			/**
			 * #2187 Step 6b2 (2.4 and 2.5 with v1.1 MUST-1 to MUST-3): one raise
			 * of the claim, under its key, after the checks of step 0. Every
			 * read after the key is inside its finally.
			 */
			const raiseOnce = async (
				payout: Transaction,
				at: { sourceHeight: number; tip: number }
			): Promise<Transaction | null> => {
				const txid = payout.getId();
				const raiseWait = (why: string): Error =>
					Error(
						ASSET_HTLC_CLAIM_TEXTS.raiseWaits +
							why +
							' (channel ' +
							id +
							', output ' +
							outpoint +
							')'
					);
				// 2. The children, the top last.
				const kids: Transaction[] = [];
				for (;;) {
					const raw = storage.finalSponsoredClaim(
						id,
						assetHtlcChildKey(txid, kids.length)
					);
					if (!raw) break;
					kids.push(Transaction.fromBuffer(raw));
				}
				const top = kids[kids.length - 1];
				// 3. The wallet.
				const wallet = payments!.wallet;
				if (
					!wallet?.selectFeeBumpInputs ||
					!wallet.pledgeTransactionInputs ||
					!wallet.restoreFeeBumpInputs
				)
					throw raiseWait(ASSET_HTLC_CLAIM_TEXTS.noWallet);
				// 4. MUST-1 and MUST-3: the change and the top's output stay
				// pledged while the wallet lists them, so no other spend takes
				// them; no other coin of a child, which another spend may hold.
				const script = Buffer.from(
					payout.outs[ASSET_HTLC_CHANGE_OUTPUT].script
				);
				const draft = new Transaction();
				draft.addInput(payout.getHash(), ASSET_HTLC_CHANGE_OUTPUT);
				// #2187 Step 6b2 (diff review NOTE-2): every recorded child's
				// output 0, so whichever child stands keeps its output pledged
				// when the top never reached the mempool; the wallet skips the
				// outputs it does not list.
				for (const k of kids) draft.addInput(k.getHash(), 0);
				draft.addOutput(script, 0);
				try {
					await wallet.pledgeTransactionInputs(draft.toHex());
				} catch (e) {
					payments!.report?.(raiseWait(reason(e)));
				}
				// 5. Not due: the top again, only when it spends the change
				// alone; a coin of a larger top may be another spend's now.
				const resend = top?.ins.length === 1 ? top : null;
				const due = Math.max(
					at.sourceHeight + plain.relativeDelay - 1,
					plain.absoluteHeight,
					at.sourceHeight
				);
				let forwarded = false;
				// #2187 Step 6c2 (4.4 with v1.1 MUST-2): both timeout kinds, as
				// the claim's need reads them.
				if (
					purpose === 'htlc_timeout' ||
					purpose === 'htlc_second_level_timeout'
				)
					try {
						forwarded = !!payments!.forwarded?.(htlc.id);
					} catch {
						// SHOULD-1: a read that throws counts as a forward.
						forwarded = true;
					}
				if (
					!assetHtlcRaiseDue({
						kind: purpose,
						since: top
							? top.locktime
							: payments!.sent?.get(id + ':' + txid) ?? due,
						tip: at.tip,
						due,
						sourceHeight: at.sourceHeight,
						cltvExpiry: htlc.cltvExpiry,
						toSelfDelay: view.toSelfDelay,
						forwarded
					})
				)
					return resend;
				// 6. The price, from the records of every coin.
				const prevOf = (input: { hash: Buffer }): Transaction => {
					const prev = Buffer.from(input.hash).reverse().toString('hex');
					if (prev === txid) return payout;
					const raw = storage.finalSponsoredClaim(id, prev);
					if (!raw) throw raiseWait(ASSET_HTLC_CLAIM_TEXTS.unpriced);
					return Transaction.fromBuffer(raw);
				};
				const paid = (tx: Transaction, from: number): number =>
					tx.ins
						.slice(from)
						.reduce((a, x): number => a + prevOf(x).outs[x.index].value, 0) -
					tx.outs.reduce((a, o): number => a + o.value, 0);
				const claimFee = source.outs[plain.outputIndex].value + paid(payout, 1);
				const claimVsize = payout.virtualSize();
				const recorded = kids.map((k): { fee: number; vsize: number } => ({
					fee: paid(k, 0),
					vsize: k.virtualSize()
				}));
				const last = recorded[recorded.length - 1];
				const first = claimFee / claimVsize;
				const target = assetHtlcRaiseTarget({
					first,
					current: last
						? (claimFee + last.fee) / (claimVsize + last.vsize)
						: first,
					rate
				});
				if (target === null) {
					payments!.report?.(raiseWait(ASSET_HTLC_CLAIM_TEXTS.atCap));
					return resend;
				}
				// 7. MUST-1: the change through its pledge, else, spent by a
				// recorded child, by name; of the top's other inputs only those a
				// recorded child still spends, so a coin another spend took since
				// stays that spend's.
				const spentBy = kids.map((k): string => k.getId());
				const restore = async (
					input: { hash: Buffer; index: number },
					named: boolean
				): Promise<ISpliceWalletInput | undefined> => {
					try {
						const spec = {
							prevTx: prevOf(input).toBuffer(),
							prevOutputIndex: input.index,
							sequence: 0xfffffffd
						};
						return (
							await (named
								? wallet.restoreFeeBumpInputs!([spec], { spentBy })
								: wallet.restoreFeeBumpInputs!([spec]))
						)[0];
					} catch {
						return undefined;
					}
				};
				const change = {
					hash: payout.getHash(),
					index: ASSET_HTLC_CHANGE_OUTPUT
				};
				const held =
					(await restore(change, false)) ??
					(kids.length ? await restore(change, true) : undefined);
				if (!held) throw raiseWait(ASSET_HTLC_CLAIM_TEXTS.changeAbsent);
				const coins = [held];
				for (const input of top?.ins.slice(1) ?? []) {
					const kept = await restore(input, true);
					if (kept) coins.push(kept);
				}
				// 8. The fee, measured with a 72-byte signature and a 33-byte
				// key on each input; more coins when the output would be dust.
				const make = (
					signers: readonly ISpliceWalletInput[]
				): { tx: Transaction; value: number } => {
					const tx = new Transaction();
					tx.version = 2;
					tx.locktime = at.tip;
					for (const signer of signers)
						tx.addInput(
							Transaction.fromBuffer(signer.prevTx).getHash(),
							signer.prevOutputIndex,
							0xfffffffd
						);
					tx.addOutput(script, 0);
					signers.forEach((_, n): void =>
						tx.setWitness(n, [Buffer.alloc(72), Buffer.alloc(33)])
					);
					const fee = assetHtlcChildFee({
						target,
						claimFee,
						claimVsize,
						vsize: tx.virtualSize(),
						children: recorded
					});
					signers.forEach((_, n): void => tx.setWitness(n, []));
					return {
						tx,
						value:
							signers.reduce((a, c): number => a + Number(c.value), 0) - fee
					};
				};
				const dust = (value: number): boolean =>
					value <= 0 || isDustOutput(script, BigInt(value));
				let built = make(coins);
				// #2187 Step 6c3 (1.4): before a new coin, the older children's
				// coins, each restored by name as the top's are; a coin another
				// spend took does not restore.
				if (dust(built.value)) {
					const taken = new Set(
						coins.map(
							(c): string =>
								Transaction.fromBuffer(c.prevTx).getId() +
								':' +
								c.prevOutputIndex
						)
					);
					for (const k of kids.slice(0, -1))
						for (const input of k.ins.slice(1)) {
							const coinAt =
								Buffer.from(input.hash).reverse().toString('hex') +
								':' +
								input.index;
							if (taken.has(coinAt)) continue;
							const again = await restore(input, true);
							if (!again) continue;
							coins.push(again);
							taken.add(coinAt);
						}
					built = make(coins);
				}
				if (dust(built.value)) {
					try {
						const chosen = await wallet.selectFeeBumpInputs(
							BigInt(Math.max(1, -built.value)),
							satPerVbyteToSatPerKw(target),
							// 1.4: the first raise takes kept coins first, a later
							// one free coins only, never another HTLC's.
							{
								confirmedOnly: true,
								excludeTxids: [txid],
								sponsorCoins: kids.length ? 'never' : 'first'
							}
						);
						coins.push(...chosen.inputs);
					} catch (e) {
						throw raiseWait(reason(e));
					}
					built = make(coins);
					if (dust(built.value)) throw raiseWait(ASSET_HTLC_CLAIM_TEXTS.change);
				}
				// 9. Every input signed by its signer.
				const child = built.tx;
				child.outs[0].value = built.value;
				coins.forEach((coin, n): void =>
					child.setWitness(n, coin.signWitness(child, n, coin.value))
				);
				// 10. The records before the broadcast: each new coin's previous
				// transaction, then the child; the stored raw wins.
				for (const coin of coins.slice(1)) {
					const prev = Transaction.fromBuffer(coin.prevTx);
					storage.finalSponsoredClaim(id, prev.getId(), prev.toHex());
				}
				return Transaction.fromBuffer(
					storage.finalSponsoredClaim(
						id,
						assetHtlcChildKey(txid, kids.length),
						child.toHex()
					)!
				);
			};
			// #2187 Step 6b2 (2.1, 2.5 step 0 and 1 with v1.1 NIT-3 and
			// NIT-4): only the outpoint's retained payout of two inputs or
			// more, as the watcher reads it in the mempool, one call at a time.
			// #2187 Step 6c2 (4.1): a sponsored zero-fee second-level spend
			// too, its retained payout the spend itself; one whose change was
			// folded into its fee has nothing to raise.
			if (fees || (sponsored && !!payments))
				wrapped.raise = async (spend, at): Promise<Transaction | null> => {
					// #2187 Step 6c3 (2.4): the current generation's payout.
					const retained = payoutAt(generation());
					if (!retained) return null;
					const payout = Transaction.fromBuffer(retained);
					if (
						payout.ins.length < 2 ||
						payout.outs.length < 2 ||
						spend.getId() !== payout.getId()
					)
						return null;
					const key = id + ':' + payout.getId() + ':raise';
					if (payments!.running?.has(key)) return null;
					payments!.running?.add(key);
					try {
						return await raiseOnce(payout, at);
					} finally {
						payments!.running?.delete(key);
					}
				};
			return wrapped;
		};
		const resolved = bind(claim, parent, kind);
		// #2187 Step 6a (section 4.1): the profile's offered HTLC ends on the
		// chain at 6 blocks, whatever its claim's tx, and a penalty's spend
		// ends it too.
		if (payments && offered) {
			resolved.failBackDepth = ASSET_HTLC_FAIL_BACK_DEPTH;
			resolved.htlcId = htlc.id;
		} else if (payments && !revoked) {
			// #2187 Step 6b (5.1): a received HTLC ends at 6 deep, either way.
			resolved.paymentHash = htlc.paymentHash;
			resolved.htlcId = htlc.id;
			resolved.failBackDepth = ASSET_HTLC_FAIL_BACK_DEPTH;
			resolved.received = true;
		}
		if (claim.child)
			resolved.child = (spend, index) => {
				const input = spend.ins[index];
				if (
					!input ||
					spend.version !== h.secondLevelTx.version ||
					spend.locktime !== h.secondLevelTx.locktime ||
					!input.hash.equals(parent.getHash()) ||
					input.index !== h.outputIndex ||
					input.sequence !== h.secondLevelTx.ins[0].sequence
				)
					return null;
				const child = claim.child!(spend, index);
				return (
					child &&
					bind(
						child,
						spend,
						revoked ? 'second_level_revocation' : 'second_level_delayed'
					)
				);
			};
		return [resolved];
	});
}
