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
import { assetPaymentInFlight } from '../storage/asset-update-history';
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
 * Whether a payment is in flight in the asset channel `id`. No when that does
 * not read: a host that declares payments could not end such a one either.
 */
function paymentInFlight(storage: SqliteStorage, id: string): boolean {
	try {
		return assetPaymentInFlight(storage, id);
	} catch {
		return false;
	}
}

/**
 * Throws AuxiliaryProviderRequiredError when `storage`, a final wallet's,
 * holds an asset, or does not read whether it does, and `auxiliaryChannels`
 * does not run its asset channels; and when it runs them, does not declare
 * payments, and one is in flight. It only reads, and nothing at all beside a
 * provider that does all of it.
 */
export function requireFinalAssetProvider(
	storage: SqliteStorage,
	auxiliaryChannels: IAuxiliaryChannelConfig | undefined
): void {
	const host = auxiliaryChannels?.dualFunding;
	const runs = runsAssetChannels(storage, host);
	// A wallet without the recovery profile has no asset payments. In one with
	// it, a host that does not declare them settles none, does not close
	// before a deadline, and keeps no record that a close is over.
	const paymentsUndeclared =
		runs &&
		storage.supportsAssetSpliceRecovery &&
		host?.assetSplicePaymentsVersion !== 1;
	if (runs && !paymentsUndeclared) return;
	const found = finalBranchReaders(storage)!.finalAssetChannels(
		(id): string[] => [assetCloseRecoveredKey(id), assetCloseImportedKey(id)]
	);
	const channels = runs
		? found.channels.filter((id): boolean => paymentInFlight(storage, id))
		: found.channels;
	const unreadable = runs ? undefined : found.unreadable;
	if (channels.length === 0 && !unreadable?.size) return;
	throw new AuxiliaryProviderRequiredError(channels, {
		unreadable,
		configured: !!auxiliaryChannels,
		paymentsUndeclared
	});
}
