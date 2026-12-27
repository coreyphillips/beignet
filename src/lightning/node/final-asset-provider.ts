/**
 * The start of a final wallet that holds an asset (#2403). Its channels are
 * in no ordinary channel row, so `LightningNode.restore()` does not see
 * them: this is their half of its check for a missing provider.
 */
import {
	assetCloseImportedKey,
	assetCloseRecoveredKey
} from '../chain/asset-close-recovery';
import type { IAuxiliaryChannelConfig } from '../channel/auxiliary-funding';
import { completeAssetOpeningHost } from '../channel/asset-opening-coordinator';
import { completeAssetSpliceHost } from '../channel/asset-splice-transport';
import { completeAssetSpliceRecoveryHost } from '../channel/asset-splice-update-transport';
import { finalBranchReaders } from '../storage/final-branch-readers';
import type { SqliteStorage } from '../storage/sqlite-storage';
import { AuxiliaryProviderRequiredError } from './types';

/** Whether `host` runs the asset channels of this wallet's format, as ChannelManager asks before it builds their parts. */
function runsAssetChannels(
	storage: SqliteStorage,
	host: IAuxiliaryChannelConfig['dualFunding']
): boolean {
	if (storage.supportsAssetSpliceRecovery)
		return completeAssetSpliceRecoveryHost(host);
	return (
		completeAssetOpeningHost(host) &&
		(!storage.canSpliceDualFundedAssets || completeAssetSpliceHost(host))
	);
}

/**
 * Throws AuxiliaryProviderRequiredError when `storage`, a final wallet's,
 * holds an asset, or does not read whether it does, and `auxiliaryChannels`
 * does not run its asset channels. It only reads, and nothing at all when
 * they run.
 */
export function requireFinalAssetProvider(
	storage: SqliteStorage,
	auxiliaryChannels: IAuxiliaryChannelConfig | undefined
): void {
	if (runsAssetChannels(storage, auxiliaryChannels?.dualFunding)) return;
	const readers = finalBranchReaders(storage)!;
	const { channels, unreadable } = readers.finalAssetChannels(
		(id): string[] => [assetCloseRecoveredKey(id), assetCloseImportedKey(id)]
	);
	if (channels.length === 0 && unreadable.size === 0) return;
	throw new AuxiliaryProviderRequiredError(channels, {
		unreadable,
		configured: !!auxiliaryChannels
	});
}
