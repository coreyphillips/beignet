import { Transaction } from 'bitcoinjs-lib';
import type { IAuxiliaryDualFunding } from '../channel/asset-opening-provider';
import type { SqliteStorage } from '../storage/sqlite-storage';

export function detached(tx: Transaction): Transaction {
	const copy = Transaction.fromBuffer(tx.toBuffer());
	// bitcoinjs reuses a mutable empty witness array when decoding unsigned inputs.
	for (const input of copy.ins) if (!input.witness.length) input.witness = [];
	return copy;
}

/**
 * Commit the independently checked Bitcoin witness and wallet proof receipt
 * together, in `generation`'s slot (#2187 Step 6c3, 2.4).
 */
export function retainAssetPayout(
	store: SqliteStorage,
	provider: IAuxiliaryDualFunding,
	id: string,
	parent: string,
	index: number,
	tx: Transaction,
	generation?: number
): Transaction {
	const raw = tx.toBuffer();
	const receipt = provider.outputRecoveryReceipt?.(
		id,
		parent,
		index,
		detached(tx)
	);
	if (!Buffer.isBuffer(receipt) || !provider.restoreOutputReceipt)
		throw Error(
			'Cannot publish an asset payout without its wallet recovery receipt'
		);
	return Transaction.fromBuffer(
		(generation
			? store.assetOpeningPayout(
					id,
					parent,
					raw,
					index,
					Buffer.from(receipt),
					generation
			  )
			: store.assetOpeningPayout(id, parent, raw, index, Buffer.from(receipt)))!
	);
}

/**
 * A confirmed spend's import by its payout's receipt. With `generations`
 * (#2187 Step 6c3, 2.4: an HTLC outpoint's retirements counted), by the
 * receipt of whichever generation's payout it is: a retired payout that
 * confirms after all is still the claim's.
 */
export function confirmAssetPayout(
	store: SqliteStorage,
	provider: IAuxiliaryDualFunding | undefined,
	id: string,
	parent: string,
	index: number,
	generations?: () => number
) {
	return async (spend: Transaction): Promise<boolean> => {
		if (!provider?.restoreOutputReceipt) return false;
		const last = generations?.() ?? 0;
		for (let g = 0; g <= last; g++) {
			const row = g
				? store.assetOpeningPayoutReceipt(id, parent, index, g)
				: store.assetOpeningPayoutReceipt(id, parent, index);
			if (!row || !row.transaction.equals(spend.toBuffer())) continue;
			await provider.restoreOutputReceipt(
				id,
				parent,
				index,
				detached(Transaction.fromBuffer(row.transaction)),
				Buffer.from(row.receipt)
			);
			return true;
		}
		return false;
	};
}
