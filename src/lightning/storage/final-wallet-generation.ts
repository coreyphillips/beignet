import { generateMnemonic, mnemonicToSeedSync } from 'bip39';
import { deriveStorageKey } from './encryption';
import type { IFinalWalletBinding } from './final-wallet-format';
import {
	finalNetworkOf,
	finalNodeKeysFromSeed,
	type IFinalWalletNetwork
} from './final-wallet-network';

const generated = new WeakSet<IFinalWalletBinding>();

/** The modes of generations 2 to 6, in that order. A wallet has one at most. */
export type FinalWalletModes = [
	finalCommitmentUpdates?: boolean,
	dualFundedAssets?: boolean,
	assetSplice?: boolean,
	assetSpliceRecovery?: boolean,
	assetConversion?: boolean
];
interface IGeneratedFinalWallet {
	mnemonic: string;
	binding: IFinalWalletBinding;
}

/** The authenticated wallet marker and pending init must name the same capability. */
export function finalWalletGeneration(
	finalCommitmentUpdates = false,
	dualFundedAssets = false,
	assetSplice = false,
	assetSpliceRecovery = false,
	assetConversion = false
): 1 | 2 | 3 | 4 | 5 | 6 {
	if (
		typeof finalCommitmentUpdates !== 'boolean' ||
		typeof dualFundedAssets !== 'boolean' ||
		typeof assetSplice !== 'boolean' ||
		typeof assetSpliceRecovery !== 'boolean' ||
		typeof assetConversion !== 'boolean' ||
		[
			finalCommitmentUpdates,
			dualFundedAssets,
			assetSplice,
			assetSpliceRecovery,
			assetConversion
		].filter(Boolean).length > 1
	)
		throw new Error('Invalid or conflicting final wallet capabilities');
	if (assetConversion) return 6;
	if (assetSpliceRecovery) return 5;
	if (assetSplice) return 4;
	if (dualFundedAssets) return 3;
	return finalCommitmentUpdates ? 2 : 1;
}

/** Only the generation path can enroll a wallet in the daemon. */
export function generateFinalDaemonWallet(
	...modes: FinalWalletModes
): IGeneratedFinalWallet;
export function generateFinalDaemonWallet(
	...args: [...modes: FinalWalletModes, network?: IFinalWalletNetwork]
): IGeneratedFinalWallet;
export function generateFinalDaemonWallet(
	finalCommitmentUpdates = false,
	dualFundedAssets = false,
	assetSplice = false,
	assetSpliceRecovery = false,
	assetConversion = false,
	network = finalNetworkOf()
): IGeneratedFinalWallet {
	finalWalletGeneration(
		finalCommitmentUpdates,
		dualFundedAssets,
		assetSplice,
		assetSpliceRecovery,
		assetConversion
	);
	const mnemonic = generateMnemonic();
	const seed = mnemonicToSeedSync(mnemonic);
	const encryptionKey = deriveStorageKey(seed);
	const binding: IFinalWalletBinding = Object.freeze({
		network: network.name,
		...(finalCommitmentUpdates && { finalCommitmentUpdates: true }),
		...(dualFundedAssets && { dualFundedAssets: true }),
		...(assetSplice && { assetSplice: true }),
		...(assetSpliceRecovery && { assetSpliceRecovery: true }),
		...(assetConversion && { assetConversion: true }),
		nodeId: finalNodeKeysFromSeed(network, seed).nodePublicKey.toString('hex'),
		get encryptionKey(): Buffer {
			return Buffer.from(encryptionKey);
		}
	});
	generated.add(binding);
	return { mnemonic, binding };
}

export function takeFinalDaemonGeneration(
	binding: IFinalWalletBinding
): boolean {
	return generated.delete(binding);
}
