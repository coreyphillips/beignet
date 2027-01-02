/**
 * The keys that were derived of a secret, each derived once. They hang on the
 * secret's buffer and go with it; one that was changed in place is another secret.
 */
import { hkdfSha256 } from '../crypto/provider';

/** How many stay for one secret: a final wallet has one for each slot of its signer. */
const DERIVED_KEYS = 4096;
const derived = new WeakMap<
	Uint8Array,
	{ secret: Buffer; keys: Map<string, Buffer> }
>();

/** HKDF-SHA256 of `secret` with an empty salt, as a buffer of the caller's own. */
export function derivedKey(
	secret: Uint8Array,
	info: string,
	length: number
): Buffer {
	let held = derived.get(secret);
	if (!held?.secret.equals(secret)) {
		held = { secret: Buffer.from(secret), keys: new Map() };
		derived.set(secret, held);
	}
	const { keys } = held;
	const name = length + ' ' + info;
	let key = keys.get(name);
	if (!key) {
		key = hkdfSha256(
			secret,
			Buffer.alloc(0),
			Buffer.from(info, 'utf8'),
			length
		);
		if (keys.size >= DERIVED_KEYS) keys.delete(keys.keys().next().value!);
		keys.set(name, key);
	}
	return Buffer.from(key);
}

/** Wipe a secret in place, with the keys that are kept of it. */
export function wipeSecret(secret: Buffer): void {
	const held = derived.get(secret);
	for (const kept of held ? [held.secret, ...held.keys.values()] : [])
		kept.fill(0);
	derived.delete(secret);
	secret.fill(0);
}
