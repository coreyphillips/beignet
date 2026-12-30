/**
 * #2360: a force close of a channel of the private splice profile whose
 * claims of this node are all done. The asset builder marks the claims it
 * builds for a commitment it matched, given the profile's rules; the
 * watcher's pass reads the mark and reports such a close recovered; the
 * manager keeps the report as one record, which the profile info reads.
 */
import { sha256 } from '../crypto/provider';
import type { IFinalOutputClaim } from './final-output-claims';

/** What the asset builder read of a commitment it matched (#2360). */
export interface IAssetCloseBuild {
	/**
	 * The HTLC outputs of the matched view the build gives no claim for, by
	 * output index: bitcoin-only ones only, since with the profile's rules an
	 * HTLC with asset allocations always has a claim. Spent 6 deep, by
	 * either side, they need nothing more of this node's.
	 */
	readonly unclaimed: readonly number[];
	/**
	 * On this node's own commitment, each unclaimed output's payment hash:
	 * a spend of it that carries the preimage is this node's second-level
	 * success, whose output only a claim of it waits for (#2360 review).
	 */
	readonly ownHashes?: ReadonlyMap<number, Buffer>;
}

/**
 * Whether input `index` of `spend` carries a preimage of `hash`: a spend
 * of a received HTLC by this node's success, not the payer's timeout.
 */
export function carriesPreimage(
	spend: { ins: { witness: Buffer[] }[] },
	index: number,
	hash: Buffer | undefined
): boolean {
	return (
		!!hash &&
		!!spend.ins[index]?.witness.some(
			(w): boolean => w.length === 32 && sha256(w).equals(hash)
		)
	);
}

const builds = new WeakMap<readonly IFinalOutputClaim[], IAssetCloseBuild>();

/**
 * Marks `claims` as the build of a commitment the asset builder matched
 * with the profile's rules (#2360), kept beside the list so its claims are
 * as before. Returns `claims`.
 */
export function markAssetCloseBuild(
	claims: IFinalOutputClaim[],
	unclaimed: readonly number[],
	ownHashes?: ReadonlyMap<number, Buffer>
): IFinalOutputClaim[] {
	builds.set(claims, {
		unclaimed: [...unclaimed],
		...(ownHashes?.size && { ownHashes: new Map(ownHashes) })
	});
	return claims;
}

/** The mark of `claims` (#2360), or undefined for any other build. */
export function assetCloseBuild(
	claims: readonly IFinalOutputClaim[]
): IAssetCloseBuild | undefined {
	return builds.get(claims);
}

/**
 * The `output-claim` key of a channel's recovered close (#2360): the hash
 * of `asset-close-recovered/<channel id>`, raw the close's commitment. The
 * manager writes it once (the first record holds), when the watcher's pass
 * finds every claim of this node's on the confirmed force close done; it is
 * never removed. Every other reader of the records skips the key.
 */
export function assetCloseRecoveredKey(channelId: string): string {
	return sha256(Buffer.from('asset-close-recovered/' + channelId)).toString(
		'hex'
	);
}

/**
 * The `output-claim` key of a channel's cooperative close that this side's
 * host took (#2403): the hash of `asset-close-imported/<channel id>`, raw
 * the close. Written once, after `confirmClose` returned, never removed, and
 * skipped by every other reader of the records.
 */
export function assetCloseImportedKey(channelId: string): string {
	return sha256(Buffer.from('asset-close-imported/' + channelId)).toString(
		'hex'
	);
}

/**
 * The `output-claim` key of an agreed close whose end this side's host was
 * told of (#2283): the hash of `asset-close-abandoned/<channel id>/<attempt>`,
 * raw the close. Written once, after `abandonClose` returned, never removed,
 * and skipped by every other reader of the records.
 */
export function assetCloseAbandonedKey(
	channelId: string,
	attempt: string
): string {
	return sha256(
		Buffer.from('asset-close-abandoned/' + channelId + '/' + attempt)
	).toString('hex');
}
