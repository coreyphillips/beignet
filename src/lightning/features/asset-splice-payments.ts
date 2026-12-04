import { assetSplicePayments } from '../channel/auxiliary-switch';
import { Feature, type FeatureFlags } from './flags';

/**
 * Whether two live inits run version 2 update rounds (#2187 Step 3a,
 * section 1): the build switch is on and both set bit 464 or 465. The
 * channel's own recovery splice negotiation is the transport's. Internal:
 * not exported from the features barrel.
 */
export function assetSplicePaymentsNegotiated(
	local: FeatureFlags,
	remote: FeatureFlags | undefined
): boolean {
	return (
		assetSplicePayments.enabled &&
		!!remote &&
		local.hasFeature(Feature.OPTION_ASSET_SPLICE_PAYMENTS) &&
		remote.hasFeature(Feature.OPTION_ASSET_SPLICE_PAYMENTS)
	);
}
