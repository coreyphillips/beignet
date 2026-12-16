/**
 * The JSON-safe form of a forwarding history row, its amounts and units as
 * decimal strings. Shared by the recovery frames, which carry whole rows, and
 * the HTLC entry codec, which carries a row its forward still owes
 * (IHtlcEntry.forwardRowOwed).
 */

import type { ForwardingRow } from './types';

/**
 * Issue #2098, step 7: the bigint fields of a forward with an asset leg,
 * written as decimal strings like the amounts. A decoder that does not know
 * them spreads them as strings, and its storage names its own columns.
 */
const AUXILIARY_AMOUNTS = [
	'inAuxiliaryAmount',
	'inWireAmountMsat',
	'outAuxiliaryAmount',
	'outWireAmountMsat'
] as const;

/**
 * #2187 Step 5a (section 9): a leg's allocations of the private splice
 * profile, their units as decimal strings, since JSON cannot carry a bigint
 * inside an array. A decoder that does not know them spreads them as they
 * are, and its storage ignores them.
 */
const ALLOCATIONS = ['inAllocations', 'outAllocations'] as const;

export type EncodedForwardingRow<T extends ForwardingRow = ForwardingRow> =
	Omit<
		T,
		| 'amountInMsat'
		| 'amountOutMsat'
		| 'feeMsat'
		| (typeof AUXILIARY_AMOUNTS)[number]
	> & {
		amountInMsat: string;
		amountOutMsat: string;
		feeMsat: string;
		inAuxiliaryAmount?: string;
		inWireAmountMsat?: string;
		outAuxiliaryAmount?: string;
		outWireAmountMsat?: string;
	};

export function encodeForwardingRow<T extends ForwardingRow>(
	row: T
): EncodedForwardingRow<T> {
	const encoded: Record<string, unknown> = {
		...row,
		amountInMsat: row.amountInMsat.toString(),
		amountOutMsat: row.amountOutMsat.toString(),
		feeMsat: row.feeMsat.toString()
	};
	for (const key of AUXILIARY_AMOUNTS) {
		const value = row[key];
		if (value !== undefined) encoded[key] = value.toString();
	}
	for (const key of ALLOCATIONS) {
		const value = row[key];
		if (value !== undefined)
			encoded[key] = value.map((a): { assetId: string; units: string } => ({
				assetId: a.assetId,
				units: a.units.toString()
			}));
	}
	return encoded as unknown as EncodedForwardingRow<T>;
}

export function decodeForwardingRow<T extends ForwardingRow>(
	encoded: EncodedForwardingRow<T>
): T {
	const decoded: Record<string, unknown> = {
		...encoded,
		amountInMsat: BigInt(encoded.amountInMsat),
		amountOutMsat: BigInt(encoded.amountOutMsat),
		feeMsat: BigInt(encoded.feeMsat)
	};
	for (const key of AUXILIARY_AMOUNTS) {
		const value = (encoded as unknown as Record<string, unknown>)[key];
		if (typeof value === 'string') decoded[key] = BigInt(value);
	}
	for (const key of ALLOCATIONS) {
		const value = (encoded as unknown as Record<string, unknown>)[key];
		if (Array.isArray(value))
			decoded[key] = value.map(
				(a: {
					assetId: string;
					units: string;
				}): {
					assetId: string;
					units: bigint;
				} => ({ assetId: a.assetId, units: BigInt(a.units) })
			);
	}
	return decoded as unknown as T;
}
