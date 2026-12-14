import type Database from 'better-sqlite3';
import type { FinalOpeningAuthority } from './final-opening-authority';
import { decryptValue, encryptValue, hkdfKey } from './encryption';
import { sha256 } from '../crypto/provider';

const scopes = [
	'splice',
	'asset-splice',
	'simple-close',
	'output-claim',
	'htlc-timeout',
	'channel-type',
	'conversion',
	'conversion-attempt'
] as const;
type Scope = (typeof scopes)[number] | 'asset-recovery-frame';
/** The scopes a generation 6 wallet adds (#2151): reconciled only there. */
const conversionScopes: readonly Scope[] = [
	'channel-type',
	'conversion',
	'conversion-attempt'
];

/** The stream a checkpoint's two texts name (#2151 Step 7, section 8): the asset splice journal keeps `splice`. */
const checkpointNames: Partial<Record<Scope, string>> = {
	splice: 'plain splice',
	'channel-type': 'channel type',
	conversion: 'conversion'
};

/** The scopes a wallet of this kind reconciles: the conversion scopes only in generation 6. */
export function finalJournalScopes(conversion: boolean): readonly Scope[] {
	return conversion
		? scopes
		: scopes.filter((s) => !conversionScopes.includes(s));
}
interface JournalRow {
	sequence: number;
	record: string;
}

export interface IFinalJournalHead {
	sequence: number;
	hash: string;
}
export interface IFinalJournalRead<T> extends IFinalJournalHead {
	records: T[];
}

/**
 * One journal's verified prefix on one handle (#2187, the cached journal
 * reader, section 2): for each sequence 1..n the row's bytes, the decrypted
 * plaintext and the chain hash after it, with the derived key and the
 * authority object it was verified under.
 */
interface IVerifiedPrefix {
	key: Buffer;
	authority: FinalOpeningAuthority | null;
	encoded: string[];
	plain: string[];
	hashes: string[];
}

/**
 * The journals each handle keeps, least recently used first out (#2187, the
 * cached journal reader, v1.1 item 6).
 */
const HELD_JOURNALS = 8;

/**
 * Verified prefixes by handle, then by journal prefix (#2187, the cached
 * journal reader, section 3). SqliteStorage builds a journal object per
 * call, so the handle is the key; its entries go with it, and a closed
 * handle's transaction throws before a read reaches them.
 */
const verifiedPrefixes = new WeakMap<
	Database.Database,
	Map<string, IVerifiedPrefix>
>();

/**
 * The prefix held for this journal, only under the same derived key and the
 * same authority object (section 2 step 2); a hit becomes the most recently
 * used (v1.1 item 6).
 */
function heldPrefix(
	db: Database.Database,
	prefix: string,
	key: Buffer,
	authority: FinalOpeningAuthority | null
): IVerifiedPrefix | undefined {
	const journals = verifiedPrefixes.get(db);
	const held = journals?.get(prefix);
	if (
		!journals ||
		!held ||
		!held.key.equals(key) ||
		held.authority !== authority
	)
		return undefined;
	journals.delete(prefix);
	journals.set(prefix, held);
	return held;
}

/**
 * Replace the held prefix with a read's (section 2 step 6), as the most
 * recently used; a ninth journal evicts the least recently used, which then
 * reads cold, as every read did before the cache (v1.1 item 6).
 */
function keepPrefix(
	db: Database.Database,
	prefix: string,
	verified: IVerifiedPrefix
): void {
	let journals = verifiedPrefixes.get(db);
	if (!journals) verifiedPrefixes.set(db, (journals = new Map()));
	journals.delete(prefix);
	journals.set(prefix, verified);
	if (journals.size > HELD_JOURNALS)
		journals.delete(journals.keys().next().value as string);
}

/**
 * Only the original device can extend these logs. A copied wallet can inspect its authenticated prefix.
 * Each handle keeps an `asset-splice` journal's verified prefix (#2187, the cached journal reader): a
 * read compares its rows with it byte for byte and asks the device only past its end, since a lifecycle
 * slot is written once and a prefix is used only under the authority that verified it, which holds the
 * signer's exclusive lock (G1).
 */
export class FinalDeviceJournal {
	constructor(
		private readonly db: Database.Database,
		private readonly walletKey: Buffer,
		private readonly identity: string,
		private readonly authority: FinalOpeningAuthority | null
	) {}

	private prefix(scope: Scope, channelId: string): string {
		if (
			(scope !== 'asset-recovery-frame' && !scopes.includes(scope)) ||
			!/^[a-f0-9]{64}$/.test(channelId)
		)
			throw new Error('Invalid final journal identity');
		return scope + '/' + channelId;
	}

	private readPrefix<T>(
		scope: Scope,
		id: string,
		checkpoint?: IFinalJournalHead
	): IFinalJournalRead<T> {
		if (
			checkpoint &&
			(!Number.isSafeInteger(checkpoint.sequence) ||
				checkpoint.sequence < 0 ||
				!/^[a-f0-9]{64}$/.test(checkpoint.hash))
		)
			throw new Error('Invalid final journal checkpoint');
		const prefix = this.prefix(scope, id);
		const key = hkdfKey(
			this.walletKey,
			'beignet-final-journal-v1/' + this.identity + '/' + prefix
		);
		const rows = this.db
			.prepare(
				'SELECT sequence,record FROM final_lifecycle_log WHERE scope=? AND channel_id=? ORDER BY sequence'
			)
			.all(scope, id) as JournalRow[];
		// #2187, the cached journal reader (section 7): the asset-splice scope
		// only, never with a checkpoint; any other read runs from slot 1 and
		// neither reads nor keeps a prefix.
		const cached = scope === 'asset-splice' && !checkpoint;
		const held = cached
			? heldPrefix(this.db, prefix, key, this.authority)
			: undefined;
		// Section 2 step 3: the held slots that this transaction's rows still
		// hold byte for byte. The first row out of sequence or rewritten ends
		// the prefix, and the loop below meets it as before.
		let m = 0;
		while (
			held &&
			m < held.encoded.length &&
			rows[m]?.sequence === m + 1 &&
			rows[m].record === held.encoded[m]
		)
			m++;
		const verified: IVerifiedPrefix = {
			key,
			authority: this.authority,
			encoded: held ? held.encoded.slice(0, m) : [],
			plain: held ? held.plain.slice(0, m) : [],
			hashes: held ? held.hashes.slice(0, m) : []
		};
		// Section 6: the kept plaintext parsed again, so each read returns
		// fresh objects, the same as a decrypt would give.
		const records: T[] = verified.plain.map(
			(p): T => (JSON.parse(p) as { event: T }).event
		);
		let hash = m
			? verified.hashes[m - 1]
			: sha256(Buffer.from(prefix)).toString('hex');
		// Slots inside the prefix are not asked again (section 2, G1): a
		// lifecycle slot is written once, and a held prefix is used only under
		// the authority that verified it, which holds the signer's exclusive
		// lock. Every read still asks past the end.
		for (let seq = m + 1; ; seq++) {
			const row = rows[seq - 1],
				slot = prefix + '/' + seq;
			if (checkpoint?.sequence === seq - 1 && checkpoint.hash !== hash)
				throw new Error(
					`Recovery frame ${
						checkpointNames[scope] ?? 'splice'
					} history differs from the original device`
				);
			const device = this.authority?.lifecycleEntry(slot);
			if (row?.sequence !== undefined && row.sequence !== seq)
				throw new Error('Final journal has missing records');
			if (!row && !device) {
				if (checkpoint && checkpoint.sequence >= seq)
					throw new Error(
						`Recovery frame ${
							checkpointNames[scope] ?? 'splice'
						} history exceeds the original device`
					);
				// Kept at the loop's return, not after commit (section 4): a held
				// prefix is a memo of verified bytes, compared with the rows of
				// each later read before any of it is used. A throw keeps the
				// held prefix as it was.
				if (cached) keepPrefix(this.db, prefix, verified);
				return { records, sequence: seq - 1, hash };
			}
			const encoded = row?.record ?? device!;
			if (this.authority && encoded !== device)
				throw new Error('Final journal differs from the original device');
			const plain = decryptValue(key, encoded);
			const entry = JSON.parse(plain) as {
				sequence: number;
				previous: string;
				event: T;
			};
			if (
				entry.sequence !== seq ||
				entry.previous !== hash ||
				entry.event === undefined
			)
				throw new Error('Invalid final journal chain');
			if (!row)
				this.db
					.prepare(
						'INSERT INTO final_lifecycle_log (scope,channel_id,sequence,record) VALUES(?,?,?,?)'
					)
					.run(scope, id, seq, encoded);
			hash = sha256(Buffer.from(encoded)).toString('hex');
			records.push(entry.event);
			verified.encoded.push(encoded);
			verified.plain.push(plain);
			verified.hashes.push(hash);
		}
	}

	/** Copy every device-ahead byte before SQLite takes a portable wallet snapshot. */
	reconcile(
		channelId: string,
		includeAssetFrames = false,
		reconciled: readonly Scope[] = scopes
	): void {
		this.db
			.transaction(() => {
				for (const scope of reconciled) this.readPrefix(scope, channelId);
				if (includeAssetFrames)
					this.readPrefix('asset-recovery-frame', channelId);
			})
			.deferred();
	}

	read<T>(
		scope: Scope,
		id: string,
		checkpoint?: IFinalJournalHead
	): IFinalJournalRead<T> {
		// The transaction and its SELECT come before any held prefix (#2187,
		// the cached journal reader, section 4): a closed handle throws first.
		return this.db
			.transaction(() => this.readPrefix<T>(scope, id, checkpoint))
			.deferred();
	}

	append<T>(
		scope: Scope,
		id: string,
		head: IFinalJournalHead,
		event: T
	): IFinalJournalHead {
		const authority = this.authority;
		if (!authority)
			throw new Error('Final journal requires the original wallet device');
		return this.db
			.transaction(() => {
				// The cached reader inside this transaction (#2187, the cached
				// journal reader, section 4, T3). The append keeps nothing: the
				// next read decrypts the new record once (decision 6).
				const prior = this.readPrefix(scope, id);
				if (prior.sequence !== head.sequence || prior.hash !== head.hash)
					throw new Error('Final journal head changed');
				const prefix = this.prefix(scope, id),
					sequence = head.sequence + 1;
				const key = hkdfKey(
					this.walletKey,
					'beignet-final-journal-v1/' + this.identity + '/' + prefix
				);
				const encoded = encryptValue(
					key,
					JSON.stringify({ sequence, previous: head.hash, event })
				);
				authority.commitLifecycleEntry(prefix + '/' + sequence, encoded);
				this.db
					.prepare(
						'INSERT INTO final_lifecycle_log (scope,channel_id,sequence,record) VALUES(?,?,?,?)'
					)
					.run(scope, id, sequence, encoded);
				return { sequence, hash: sha256(Buffer.from(encoded)).toString('hex') };
			})
			.immediate();
	}
}

/** All existing recovery bytes must be included in a backup refresh. */
export function checkFinalLifecycleBackup(
	old: Database.Database,
	next: Database.Database
): void {
	const find = next.prepare(
		'SELECT record FROM final_lifecycle_log WHERE scope=? AND channel_id=? AND sequence=?'
	);
	for (const row of old
		.prepare('SELECT * FROM final_lifecycle_log')
		.iterate() as Iterable<
		JournalRow & { scope: string; channel_id: string }
	>) {
		if (
			(
				find.get(row.scope, row.channel_id, row.sequence) as
					| { record: string }
					| undefined
			)?.record !== row.record
		)
			throw new Error('Cannot roll back a final lifecycle journal');
	}
}
