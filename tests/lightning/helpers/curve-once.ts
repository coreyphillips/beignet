/**
 * The curve's point operations, each computed once for the same input while
 * `fn` runs: both sides of a channel build the same commitments, and each
 * does so at every step of a round.
 */
// The module itself: src/utils/ecc reads each operation from it at each call.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const curve = require('@bitcoinerlab/secp256k1');

const OPERATIONS = [
	'isPoint',
	'isXOnlyPoint',
	'pointAdd',
	'pointAddScalar',
	'pointCompress',
	'pointFromScalar',
	'pointMultiply',
	'xOnlyPointAddTweak',
	'xOnlyPointFromScalar',
	'verifySchnorr',
	'verify'
] as const;

export async function curveOnce<T>(fn: () => Promise<T>): Promise<T> {
	const own = OPERATIONS.map((name) => curve[name]);
	const seen = new Map<string, unknown>();
	const copy = (v: unknown): unknown =>
		v instanceof Uint8Array
			? Uint8Array.from(v)
			: v && typeof v === 'object'
			? {
					...v,
					xOnlyPubkey: Uint8Array.from(
						(v as { xOnlyPubkey: Uint8Array }).xOnlyPubkey
					)
			  }
			: v;
	OPERATIONS.forEach((name, n) => {
		if (!own[n]) return;
		curve[name] = (...args: unknown[]): unknown => {
			const key =
				name +
				args
					.map((a) =>
						a instanceof Uint8Array
							? Buffer.from(a).toString('latin1')
							: String(a)
					)
					.join('/');
			if (!seen.has(key)) seen.set(key, own[n].apply(curve, args));
			return copy(seen.get(key));
		};
	});
	try {
		return await fn();
	} finally {
		OPERATIONS.forEach((name, n) => {
			if (own[n]) curve[name] = own[n];
		});
	}
}
