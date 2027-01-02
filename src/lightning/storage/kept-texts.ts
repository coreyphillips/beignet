/**
 * What the stored texts of a final wallet gave when they were last worked on.
 * One asset payment asks for the same few rows hundreds of times. Each is still
 * read from the disk at every use, and the text itself is the key here: one that
 * was changed or damaged finds nothing, and is worked on and refused as before.
 */
import type Database from 'better-sqlite3';
import { sha256 } from '../crypto/provider';
import { decryptValue } from './encryption';

/**
 * How many characters each handle keeps at most, the texts and what they gave. A
 * module object, so a test can set it.
 */
export const keptTexts = { characters: 16_000_000 };

/** Results by stored text, least recently used first out. */
export class KeptTexts<T> {
	private readonly kept = new Map<string, { value: T; characters: number }>();
	private characters = 0;

	get(text: string): T | undefined {
		const held = this.kept.get(text);
		if (!held) return undefined;
		this.kept.delete(text);
		this.kept.set(text, held);
		return held.value;
	}

	/** Keep `value` for `text`, in place of any other. It holds `own` characters itself. */
	set(text: string, value: T, own: number): void {
		this.drop(text);
		const characters = text.length + own;
		this.kept.set(text, { value, characters });
		this.characters += characters;
		for (const oldest of this.kept.keys()) {
			if (this.characters <= keptTexts.characters) break;
			this.drop(oldest);
		}
	}

	private drop(text: string): void {
		this.characters -= this.kept.get(text)?.characters ?? 0;
		this.kept.delete(text);
	}
}

/** What is known of one row of the wallet's database. */
interface IKeptRow {
	digest?: string;
	opened?: { key: Buffer; text: string };
}
/** By handle, so that it goes with the handle. */
const keptRows = new WeakMap<Database.Database, KeptTexts<IKeptRow>>();

function keep(
	db: Database.Database,
	row: string,
	work: (held: IKeptRow) => IKeptRow | undefined
): IKeptRow {
	let rows = keptRows.get(db);
	if (!rows) keptRows.set(db, (rows = new KeptTexts()));
	const held = rows.get(row) ?? {};
	const more = work(held);
	if (!more) return held;
	const value = { ...held, ...more };
	rows.set(row, value, 64 + (value.opened?.text.length ?? 0));
	return value;
}

/** The SHA-256 of a text, hex. */
export const textHash = (text: string): string =>
	sha256(Buffer.from(text)).toString('hex');

/** The same of a row, kept with what it opens to. */
export function rowDigest(db: Database.Database, row: string): string {
	return keep(db, row, ({ digest }) =>
		digest === undefined ? { digest: textHash(row) } : undefined
	).digest!;
}

/** `decryptValue` of a row. It throws as that does, each time. */
export function openedRow(
	db: Database.Database,
	key: Buffer,
	row: string
): string {
	return keep(db, row, ({ opened }) =>
		opened?.key.equals(key)
			? undefined
			: { opened: { key: Buffer.from(key), text: decryptValue(key, row) } }
	).opened!.text;
}

/** `value` and everything in it, frozen: one that many readers share. */
export function frozen<T>(value: T): T {
	if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
		for (const v of Object.values(value)) frozen(v);
		Object.freeze(value);
	}
	return value;
}
