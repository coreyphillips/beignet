import { Transaction } from 'bitcoinjs-lib';
import { buildFinalCommitmentView } from '../channel/final-opening-commitment';
import { sha256 } from '../crypto/provider';

export type CommitmentInputs = Parameters<typeof buildFinalCommitmentView>;
/** The unsigned commitment transaction that follows from these inputs. */
export type DeriveCommitment = (...inputs: CommitmentInputs) => Transaction;

export const deriveCommitment: DeriveCommitment = (...inputs) =>
	buildFinalCommitmentView(...inputs).tx;

/**
 * How many commitments a store keeps, at 1 to 2 KB each. A pass over all
 * channels reads one for each opening and two for each splice, in the same
 * order every time, so a bound below that would keep nothing of use. A module
 * object, so a test can set it.
 */
export const commitmentMemo = { held: 4096 };

/**
 * `deriveCommitment` that keeps what it derived under a hash of all its inputs,
 * least recently used first out (issue #2488). Those of an opening and of a
 * splice's start come from rows that no longer change, and every read of the
 * channel asks for them. Only the derivation is saved: the caller still checks
 * what it compares the transaction with.
 */
export function keptCommitments(): DeriveCommitment {
	const kept = new Map<string, string>();
	return (...inputs) => {
		const key = sha256(
			Buffer.from(
				JSON.stringify(inputs, (_name, value) =>
					typeof value === 'bigint' ? { bigint: value.toString() } : value
				)
			)
		).toString('hex');
		const hex = kept.get(key) ?? deriveCommitment(...inputs).toHex();
		kept.delete(key);
		kept.set(key, hex);
		if (kept.size > commitmentMemo.held)
			kept.delete(kept.keys().next().value as string);
		return Transaction.fromHex(hex);
	};
}
