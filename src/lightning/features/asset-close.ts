import { Feature, type FeatureFlags } from './flags';

/**
 * Whether two live inits close an asset channel of the private splice
 * profile cooperatively (#2226): both set bit 466 or 467, over the recovery
 * profile. Internal: not exported from the features barrel.
 */
export function assetCloseNegotiated(
	local: FeatureFlags | undefined,
	remote: FeatureFlags | undefined
): boolean {
	return (
		!!local &&
		!!remote &&
		[Feature.OPTION_ASSET_SPLICE_RECOVERY, Feature.OPTION_ASSET_CLOSE].every(
			(f) => local.hasFeature(f) && remote.hasFeature(f)
		)
	);
}
