/** Identifies a storage handle whose candidate state requires the final wallet format. */
export const finalWalletStorage = Symbol.for('beignet.storage.final-wallet-v1');

/**
 * For what has to do with the ordinary channels alone: those of a wallet that
 * was upgraded in its place (generation 6) are the same as before.
 */
export function requireOrdinaryChannels(storage: unknown): void {
	if (
		!(storage as { supportsAssetConversion?: boolean } | undefined)
			?.supportsAssetConversion
	)
		requireLegacyWallet(storage);
}

export function requireLegacyWallet(storage: unknown): void {
	if (
		storage &&
		(storage as { [finalWalletStorage]?: boolean })[finalWalletStorage] === true
	)
		throw new Error('Final wallet format requires a final-aware runtime');
}
