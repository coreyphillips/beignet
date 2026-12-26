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
}

const builds = new WeakMap<readonly IFinalOutputClaim[], IAssetCloseBuild>();

/**
 * Marks `claims` as the build of a commitment the asset builder matched
 * with the profile's rules (#2360), kept beside the list so its claims are
 * as before. Returns `claims`.
 */
export function markAssetCloseBuild(
	claims: IFinalOutputClaim[],
	unclaimed: readonly number[]
): IFinalOutputClaim[] {
	builds.set(claims, { unclaimed: [...unclaimed] });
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
