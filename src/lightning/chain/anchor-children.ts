/**
 * What the children of this side's anchor have in common with the claims from
 * the same commitment: the keys of their records, the coins that they hold,
 * and how many they need.
 */
import type { Transaction } from 'bitcoinjs-lib';
import { sha256 } from '../crypto/provider';
import type { SqliteStorage } from '../storage/sqlite-storage';
import type { IFinalOutputClaim } from './final-output-claims';

/** Whether this wallet can put a claim on record, as a child is before it is sent. */
export function recordsClaims(
	storage: Pick<
		SqliteStorage,
		'canUpdateFinalCommitments' | 'canRecoverAssetSplice'
	>
): boolean {
	return storage.canUpdateFinalCommitments || storage.canRecoverAssetSplice;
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

/** Coins of the fee wallet that this side's transactions for one commitment hold. */
export interface ICoinHold {
	/** What they build on, by txid: the commitment, and a second-level transaction between. */
	from: readonly string[];
	/** The output that a claim is for. None for the children of the anchor. */
	at?: { txid: string; index: number };
	/** Its transactions, by their txid. */
	by: string[];
	/** The outpoints: coins, and what its own transactions give back. */
	held: Set<string>;
	/** The script to which they give it back. */
	change?: Buffer;
}

const outpointOf = (input: { hash: Buffer; index: number }): string =>
	Buffer.from(input.hash).reverse().toString('hex') + ':' + input.index;

/**
 * What the children of a channel's commitments hold, from its `output-claim`
 * records by their key: each child's output and its coins, never the anchor,
 * until the end of the funding outpoint, and nothing for a funding in `lost`,
 * which can never confirm. A stored transaction of one input may be such a
 * commitment.
 */
export function anchorChildHolds(
	records: ReadonlyMap<string, Transaction>,
	lost: ReadonlySet<string> = new Set()
): ICoinHold[] {
	const holds: ICoinHold[] = [];
	for (const [key, tx] of records) {
		if (key !== tx.getId() || tx.ins.length !== 1) continue;
		const [txid, index] = outpointOf(tx.ins[0]).split(':');
		if (records.has(assetAnchorEndedKey(txid, Number(index)))) continue;
		if (lost.has(txid)) continue;
		const hold: ICoinHold = { from: [key], by: [], held: new Set() };
		for (let n = 0; ; n++) {
			const child = records.get(assetAnchorChildKey(key, n));
			if (!child) break;
			hold.by.push(child.getId());
			hold.held.add(child.getId() + ':0');
			hold.change = child.outs[0].script;
			for (const input of child.ins.slice(1)) hold.held.add(outpointOf(input));
		}
		if (hold.by.length) holds.push(hold);
	}
	return holds;
}

/** The outputs that the children of a channel's commitments hold. */
export const anchorChildOutpoints = (
	records: ReadonlyMap<string, Transaction>,
	lost?: ReadonlySet<string>
): Set<string> =>
	new Set(anchorChildHolds(records, lost).flatMap(({ held }) => [...held]));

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
 * #2187 Step 6d (3.2): the claims of the private splice profile with a
 * deadline (a coin would be counted if their carrier did not pay), marked
 * at their build.
 */
const deadlineClaims = new WeakSet<IFinalOutputClaim>();

/** Mark `claim` as one with a deadline. */
export function markDeadlineClaim(claim: IFinalOutputClaim): void {
	deadlineClaims.add(claim);
}

/**
 * Whether a claim of the private splice profile has a deadline, whatever
 * its carrier pays (#2187 Step 6d, 3.2): the anchor child reads it, so a
 * commitment whose deadline claims pay their own fee is still brought to
 * the deadline rate. Internal.
 */
export function assetHtlcHasDeadline(claim: IFinalOutputClaim): boolean {
	return deadlineClaims.has(claim);
}
