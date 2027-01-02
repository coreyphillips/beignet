import type Database from 'better-sqlite3';
import type { FinalOpeningAuthority } from './final-opening-authority';
import { decryptValue, encryptValue, hkdfKey } from './encryption';
import { frozen, openedRow, rowDigest, textHash } from './kept-texts';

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
 * A read after a head (#2338): the records after `after`, when the journal's
 * chain at that sequence is that head's hash, else every record.
 */
export interface IFinalJournalTail<T> extends IFinalJournalRead<T> {
	/** The sequence the records follow: the head asked after, or 0 with every record. */
	after: number;
}

/**
 * One journal's verified prefix on one handle (#2187, the cached journal
 * reader, section 2): for each sequence 1..n its event as parsed when it was
 * verified, frozen, since every read hands out the same one, and the chain
 * hash after it, which is the SHA-256 of the row's bytes, with the derived key
 * and the authority object it was verified under.
 */
interface IVerifiedPrefix {
	key: Buffer;
	authority: FinalOpeningAuthority | null;
	events: unknown[];
	hashes: string[];
	/**
	 * #2338: how many leading slots are known to equal the rows while `stamp`
	 * holds. Set to every slot when a top-level read, append or reconcile
	 * that kept this prefix commits (`trust`), and carried, never raised,
	 * by a read inside a transaction.
	 */
	trusted: number;
	stamp?: string;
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
 * A row whose record went: the SHA-256 that the chain and the signer have of it.
 * A later record of the journal stands for it and names it in `cuts`. The row
 * keeps its place, so every sequence and every head stays true.
 */
const CUT = 'sha256:';
const isCut = (row: string): boolean => /^sha256:[0-9a-f]{64}$/.test(row);
/** The SHA-256 of a row's record, also where that is all there is. */
export const rowHash = (row: string): string =>
	isCut(row) ? row.slice(CUT.length) : textHash(row);
/** What a read gives in the place of such a record. */
export const CUT_RECORD = Object.freeze({ kind: 'asset-update-cut' });
/** A record that stands for the rows `cuts` of its journal (asset-update-settled.ts). */
export interface ICuttingRecord {
	kind: 'asset-update-settled';
	cuts: number[];
}
/**
 * The rows that the record at `sequence` stands for. None, if it does not name
 * rows before it alone: then a row that is cut has no record, and is refused.
 */
export function cutsOf(event: unknown, sequence: number): readonly number[] {
	const { kind, cuts } = event as Partial<ICuttingRecord>;
	return kind === 'asset-update-settled' &&
		Array.isArray(cuts) &&
		cuts.every((n) => Number.isSafeInteger(n) && n >= 1 && n < sequence)
		? cuts
		: [];
}

/**
 * The prefix held for this journal, only under the same derived key and the
 * same authority object (section 2 step 2).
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
	return held;
}

/** A hit becomes the most recently used (v1.1 item 6), after the read's SELECT. */
function touchPrefix(
	db: Database.Database,
	prefix: string,
	held: IVerifiedPrefix
): void {
	const journals = verifiedPrefixes.get(db)!;
	journals.delete(prefix);
	journals.set(prefix, held);
}

/** The held prefix's rows are all compared again at its next read (#2338). */
function distrust(db: Database.Database, prefix: string): void {
	const held = verifiedPrefixes.get(db)?.get(prefix);
	if (held) held.trusted = 0;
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
 * The change watch (#2338): TEMP objects on one handle, never in the wallet
 * file. Any UPDATE or DELETE of a journal's row, or an INSERT at or below one
 * of its rows (a REPLACE among them), bumps that journal's version in the
 * TEMP table, inside the same transaction, so a rollback takes both back. An
 * append past a journal's last row bumps nothing.
 */
const MARKS = 'beignet_journal_marks';
const MARK_TRIGGERS = [
	'beignet_journal_insert',
	'beignet_journal_update',
	'beignet_journal_delete'
];
const mark = (row: 'NEW' | 'OLD'): string =>
	`INSERT INTO ${MARKS} VALUES (${row}.scope, ${row}.channel_id, 1) ON CONFLICT DO UPDATE SET version = version + 1;`;
const WATCH = `
	CREATE TEMP TABLE IF NOT EXISTS ${MARKS} (
		scope TEXT NOT NULL,
		channel_id TEXT NOT NULL,
		version INTEGER NOT NULL,
		PRIMARY KEY (scope, channel_id)
	);
	CREATE TEMP TRIGGER IF NOT EXISTS ${MARK_TRIGGERS[0]}
	BEFORE INSERT ON main.final_lifecycle_log
	WHEN EXISTS (
		SELECT 1 FROM main.final_lifecycle_log
		WHERE scope = NEW.scope AND channel_id = NEW.channel_id AND sequence >= NEW.sequence
	)
	BEGIN ${mark('NEW')} END;
	CREATE TEMP TRIGGER IF NOT EXISTS ${MARK_TRIGGERS[1]}
	AFTER UPDATE ON main.final_lifecycle_log
	BEGIN ${mark('OLD')} ${mark('NEW')} END;
	CREATE TEMP TRIGGER IF NOT EXISTS ${MARK_TRIGGERS[2]}
	AFTER DELETE ON main.final_lifecycle_log
	BEGIN ${mark('OLD')} END;
`;
/**
 * A journal's stamp, but for the TEMP schema version: its version in the
 * watch, the handle's `data_version` (another connection's commit changes
 * it) and the wallet schema's version.
 */
const STAMP = `SELECT ifnull((SELECT version FROM temp.${MARKS} WHERE scope=? AND channel_id=?), 0) || '/' || (SELECT data_version FROM pragma_data_version) || '/' || (SELECT schema_version FROM pragma_schema_version)`;

/**
 * Each handle's TEMP and wallet schema versions when its watch was last
 * found whole, or false when it cannot keep one (its reads then run as
 * before #2338). Both: an ALTER TABLE RENAME of the journal's table moves
 * its TEMP triggers to the renamed table and leaves the TEMP schema version
 * as it was.
 */
const watched = new WeakMap<Database.Database, string | false>();

const schemaVersions = (db: Database.Database): string =>
	String(db.pragma('temp.schema_version', { simple: true })) +
	'/' +
	String(db.pragma('main.schema_version', { simple: true }));

/**
 * Install or find the watch, outside any transaction, so that no rollback
 * can take it back: its schema versions, or undefined.
 */
function watch(db: Database.Database): string | undefined {
	const known = watched.get(db);
	if (known === false) return undefined;
	try {
		if (known === schemaVersions(db)) return known;
		db.transaction((): void => {
			db.exec(WATCH);
		})();
		const objects = db
			.prepare(
				`SELECT name, tbl_name AS target FROM sqlite_temp_master WHERE name IN (?,?,?,?)`
			)
			.all(MARKS, ...MARK_TRIGGERS) as { name: string; target: string }[];
		if (
			objects.length !== 4 ||
			objects.some(
				(o): boolean => o.name !== MARKS && o.target !== 'final_lifecycle_log'
			)
		)
			throw new Error('Final journal watch is incomplete');
		const version = schemaVersions(db);
		watched.set(db, version);
		return version;
	} catch {
		watched.set(db, false);
		return undefined;
	}
}

/**
 * One journal's stamp while the handle's watch is whole, else undefined: a
 * stamp equal to the one kept with a prefix means no row of that journal
 * changed through this handle or another since it was kept.
 */
function stampOf(
	db: Database.Database,
	scope: Scope,
	id: string
): string | undefined {
	const version = watched.get(db);
	if (version === undefined || version === false) return undefined;
	try {
		if (schemaVersions(db) !== version) return undefined;
		return (
			String(db.prepare(STAMP).pluck().get(scope, id)) + '/' + String(version)
		);
	} catch {
		return undefined;
	}
}

/**
 * A prefix a transaction kept, with the journal's stamp when it was kept, or
 * '' when no stamp could be taken then. The transaction found or installed
 * the watch before it began, so the stamp is taken on the transaction's own
 * snapshot, before any commit of another connection that the snapshot
 * missed.
 */
type Kept = [scope: Scope, id: string, verified: IVerifiedPrefix, at: string];

function keptStamp(db: Database.Database, scope: Scope, id: string): string {
	return stampOf(db, scope, id) ?? '';
}

/**
 * After the top-level transaction that kept `verified` commits (#2338): its
 * slots are the committed rows, so they are trusted under the stamp taken
 * now, if it is still the journal's held prefix, the watch is whole, and no
 * change the watch sees came between the keep and the commit.
 */
function trust(db: Database.Database, [scope, id, verified, at]: Kept): void {
	if (verifiedPrefixes.get(db)?.get(scope + '/' + id) !== verified) return;
	if (watch(db) === undefined) return;
	const stamp = stampOf(db, scope, id);
	if (stamp === undefined || at !== stamp) return;
	verified.trusted = verified.hashes.length;
	verified.stamp = stamp;
}

/**
 * Only the original device can extend these logs. A copied wallet can inspect its authenticated prefix.
 * Each handle keeps an `asset-splice` journal's verified prefix (#2187, the cached journal reader): a
 * read compares its rows with it by their SHA-256 and asks the device only past its end, since a lifecycle
 * slot is written once and a prefix is used only under the authority that verified it, which holds the
 * signer's exclusive lock (G1). While the handle's change watch shows none of a prefix's rows changed
 * since a top-level transaction committed it, a read selects only the rows past it (#2338, G2). The
 * watch sees every SQL change through the handle and, by `data_version`, every other connection's
 * commit. It does not see a raw edit of the wallet file behind SQLite: a read of trusted rows does not
 * meet one (it returns the device-verified events) until the store is reopened, and a reconcile, which
 * comes before every backup, compares every held row with the file again.
 */
export class FinalDeviceJournal {
	/** The prefixes the open top-level transaction kept, trusted once it commits (#2338). */
	private kept?: Kept[];

	constructor(
		private readonly db: Database.Database,
		private readonly walletKey: Buffer,
		private readonly identity: string,
		private readonly authority: FinalOpeningAuthority | null,
		private readonly signerLost?: (channelId: string) => boolean
	) {}

	private authorityFor(channelId: string): FinalOpeningAuthority | null {
		return this.signerLost?.(channelId) ? null : this.authority;
	}

	private prefix(scope: Scope, channelId: string): string {
		if (
			(scope !== 'asset-recovery-frame' && !scopes.includes(scope)) ||
			!/^[a-f0-9]{64}$/.test(channelId)
		)
			throw new Error('Invalid final journal identity');
		return scope + '/' + channelId;
	}

	/**
	 * `run` in its own transaction, or a savepoint of the caller's. A
	 * top-level one that commits trusts the prefixes it kept (#2338): their
	 * slots are then the committed rows.
	 */
	private transaction<R>(run: () => R, begin: 'deferred' | 'immediate'): R {
		if (this.db.inTransaction) return this.db.transaction(run)[begin]();
		// The watch first, outside the transaction, so that every prefix the
		// transaction keeps has a stamp from its snapshot to compare at the
		// commit (`trust`).
		watch(this.db);
		const kept: Kept[] = [];
		this.kept = kept;
		let result: R;
		try {
			result = this.db.transaction(run)[begin]();
		} finally {
			this.kept = undefined;
		}
		for (const k of kept) trust(this.db, k);
		return result;
	}

	/**
	 * `after` (#2338): undefined for every record in the read's own form, or
	 * a head (null for none) for the records after it in the tail's form.
	 */
	private readPrefix<T>(
		scope: Scope,
		id: string,
		checkpoint?: IFinalJournalHead,
		after?: IFinalJournalHead | null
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
		// #2187, the cached journal reader (section 7): the asset-splice scope
		// only, never with a checkpoint; any other read runs from slot 1 and
		// neither reads nor keeps a prefix.
		const authority = this.authorityFor(id);
		const long = scope === 'asset-splice';
		const cached = long && !checkpoint;
		const held = cached
			? heldPrefix(this.db, prefix, key, authority)
			: undefined;
		// #2338: the held slots that no change since their commit can have
		// reached (G2) are not selected again. Any other read selects every
		// row, as before.
		const t =
			held?.trusted &&
			held.stamp !== undefined &&
			held.stamp === stampOf(this.db, scope, id)
				? held.trusted
				: 0;
		const rows = (
			t
				? this.db
						.prepare(
							'SELECT sequence,record FROM final_lifecycle_log WHERE scope=? AND channel_id=? AND sequence>? ORDER BY sequence'
						)
						.all(scope, id, t)
				: this.db
						.prepare(
							'SELECT sequence,record FROM final_lifecycle_log WHERE scope=? AND channel_id=? ORDER BY sequence'
						)
						.all(scope, id)
		) as JournalRow[];
		if (held) touchPrefix(this.db, prefix, held);
		// Section 2 step 3: the held slots that this transaction's rows still
		// hold byte for byte, by their SHA-256. The first row out of sequence or
		// rewritten ends the prefix, and the loop below meets it as before. Row i
		// of `rows` is slot t + i + 1.
		let m = t;
		while (
			held &&
			m < held.hashes.length &&
			rows[m - t]?.sequence === m + 1 &&
			rowHash(rows[m - t].record) === held.hashes[m] &&
			isCut(rows[m - t].record) === (held.events[m] === CUT_RECORD)
		)
			m++;
		// With nothing new the held prefix is kept as it is. A record past it goes
		// into a copy, so that a throw or a rollback leaves the held one.
		const past = (): IVerifiedPrefix => ({
			key,
			authority,
			events: held ? held.events.slice(0, m) : [],
			hashes: held ? held.hashes.slice(0, m) : [],
			trusted: t,
			...(t && { stamp: held!.stamp })
		});
		let verified = held && t === held.hashes.length ? held : past();
		// The cut rows that no record has stood for yet.
		const open = new Set<number>();
		let hash = m ? verified.hashes[m - 1] : textHash(prefix);
		// Slots inside the prefix are not asked again (section 2, G1): a
		// lifecycle slot is written once, and a held prefix is used only under
		// the authority that verified it, which holds the signer's exclusive
		// lock. Every read still asks past the end.
		for (let seq = m + 1; ; seq++) {
			const row = rows[seq - 1 - t],
				slot = prefix + '/' + seq;
			if (checkpoint?.sequence === seq - 1 && checkpoint.hash !== hash)
				throw new Error(
					`Recovery frame ${
						checkpointNames[scope] ?? 'splice'
					} history differs from the original device`
				);
			const device = authority?.lifecycleRecord(slot);
			if (row?.sequence !== undefined && row.sequence !== seq)
				throw new Error('Final journal has missing records');
			if (!row && !device) {
				if (checkpoint && checkpoint.sequence >= seq)
					throw new Error(
						`Recovery frame ${
							checkpointNames[scope] ?? 'splice'
						} history exceeds the original device`
					);
				if (open.size) throw new Error('Final journal has missing records');
				// Kept at the loop's return, not after commit (section 4): a held
				// prefix is a memo of verified bytes, compared with the rows of
				// each later read before any of it is used. A throw keeps the
				// held prefix as it was. It is trusted only once a top-level
				// transaction commits it (#2338).
				if (cached) {
					keepPrefix(this.db, prefix, verified);
					this.kept?.push([scope, id, verified, keptStamp(this.db, scope, id)]);
				}
				return readOf(verified, seq - 1, hash, after);
			}
			// What this database lacks it gets from the signer: the text, or the
			// SHA-256 of a record that a later one stands for.
			const encoded = row?.record ?? device!.text ?? CUT + device!.hash;
			const fill = (): void => {
				if (!row)
					this.db
						.prepare(
							'INSERT INTO final_lifecycle_log (scope,channel_id,sequence,record) VALUES(?,?,?,?)'
						)
						.run(scope, id, seq, encoded);
			};
			const cut = long && isCut(encoded);
			const digest = long ? rowHash(encoded) : rowDigest(this.db, encoded);
			if (authority && digest !== device?.hash)
				throw new Error('Final journal differs from the original device');
			if (cut) {
				open.add(seq);
				fill();
				hash = digest;
				if (verified === held) verified = past();
				verified.events.push(CUT_RECORD);
				verified.hashes.push(hash);
				continue;
			}
			// The asset journal is long, and its held prefix keeps each record
			// as it was parsed. The others are short and read whole each time.
			const plain = long
				? decryptValue(key, encoded)
				: openedRow(this.db, key, encoded);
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
			if (long) for (const n of cutsOf(entry.event, seq)) open.delete(n);
			fill();
			hash = digest;
			if (verified === held) verified = past();
			verified.events.push(cached ? frozen(entry.event) : entry.event);
			verified.hashes.push(hash);
		}
	}

	/** Copy every device-ahead byte before SQLite takes a portable wallet snapshot. */
	reconcile(
		channelId: string,
		includeAssetFrames = false,
		reconciled: readonly Scope[] = scopes
	): void {
		this.transaction((): void => {
			for (const scope of reconciled) {
				// A snapshot may follow (a backup): every held row is compared
				// with the file again, as before #2338, and trusted again at the
				// commit.
				distrust(this.db, this.prefix(scope, channelId));
				this.readPrefix(scope, channelId);
			}
			if (includeAssetFrames)
				this.readPrefix('asset-recovery-frame', channelId);
		}, 'deferred');
	}

	/** Whether the signer has the text of any of these records of the channel's asset journal. */
	holdsText(channelId: string, sequences: readonly number[]): boolean {
		return !!this.authorityFor(channelId)?.holdsText(
			this.prefix('asset-splice', channelId),
			sequences
		);
	}

	/**
	 * Cut the rows that the record at `by` stands for down to their SHA-256, all
	 * of them or none: here, and once that is committed in the signer. That record
	 * was committed before, in both. It and the rows are read from the files again
	 * at this moment, and `stands` says of what was read whether the one has all
	 * that is still needed of the others. Of a row that is cut here already it
	 * gets what the signer has, or `CUT_RECORD` where that is cut too, which the
	 * signer does only after this. False when it does not, and then nothing is cut.
	 */
	cutRows<T extends ICuttingRecord>(
		id: string,
		by: number,
		stands: (record: T, rows: readonly unknown[]) => boolean
	): boolean {
		const authority = this.authorityFor(id);
		if (this.db.inTransaction || !authority)
			throw new Error('The rows of a journal are cut by themselves');
		const scope = 'asset-splice',
			prefix = this.prefix(scope, id);
		const select = this.db
			.prepare(
				'SELECT record FROM final_lifecycle_log WHERE scope=? AND channel_id=? AND sequence=?'
			)
			.pluck();
		const now = (n: number): string | undefined =>
			select.get(scope, id, n) as string | undefined;
		let cuts: readonly number[] = [];
		const stood = this.transaction((): boolean => {
			this.readPrefix(scope, id);
			const held = verifiedPrefixes.get(this.db)!.get(prefix)!;
			const open = (row: string | undefined, n: number): unknown => {
				if (row === undefined || rowHash(row) !== held.hashes[n - 1])
					throw new Error('Final journal differs from the original device');
				return isCut(row)
					? CUT_RECORD
					: (JSON.parse(decryptValue(held.key, row)) as { event: unknown })
							.event;
			};
			// What SQLite has of the files in memory goes first.
			this.db.pragma('shrink_memory');
			const record = open(now(by), by) as T;
			cuts = cutsOf(record, by);
			const rows = cuts.map(now);
			const records = rows.map((row, i) =>
				open(
					row !== undefined && isCut(row)
						? authority.lifecycleRecord(prefix + '/' + cuts[i])?.text ?? row
						: row,
					cuts[i]
				)
			);
			if (!cuts.length || !stands(record, records)) return false;
			const whole = cuts.flatMap((n, i) => (isCut(rows[i]!) ? [] : [[n, i]]));
			if (!whole.length) return true;
			const cut = this.db.prepare(
				'UPDATE final_lifecycle_log SET record=? WHERE scope=? AND channel_id=? AND sequence=? AND record=?'
			);
			const events = held.events.slice();
			for (const [n, i] of whole) {
				if (
					cut.run(CUT + held.hashes[n - 1], scope, id, n, rows[i]).changes !== 1
				)
					throw new Error('Could not cut a settled row');
				events[n - 1] = CUT_RECORD;
			}
			const verified = { ...held, events, trusted: 0 };
			keepPrefix(this.db, prefix, verified);
			this.kept?.push([scope, id, verified, keptStamp(this.db, scope, id)]);
			return true;
		}, 'immediate');
		if (!stood) return false;
		this.db.pragma('shrink_memory');
		return authority.cutRecords(prefix, by, cuts, (n) => {
			const row = now(n);
			return row === undefined
				? undefined
				: { hash: rowHash(row), cut: isCut(row) };
		});
	}

	read<T>(
		scope: Scope,
		id: string,
		checkpoint?: IFinalJournalHead
	): IFinalJournalRead<T> {
		// The transaction and its SELECT come before any held prefix is used
		// (#2187, the cached journal reader, section 4): a closed handle
		// throws first.
		return this.transaction(
			(): IFinalJournalRead<T> => this.readPrefix<T>(scope, id, checkpoint),
			'deferred'
		);
	}

	/**
	 * The read above, verified the same way, returning only the records after
	 * `after` when the journal's chain at `after.sequence` is `after.hash`
	 * (#2338): then the records through it are the ones that head was read
	 * with, byte for byte. Otherwise, or with no head, every record, with
	 * `after` 0.
	 */
	readAfter<T>(
		scope: Scope,
		id: string,
		after?: IFinalJournalHead
	): IFinalJournalTail<T> {
		return this.transaction(
			(): IFinalJournalTail<T> =>
				this.readPrefix<T>(
					scope,
					id,
					undefined,
					after ?? null
				) as IFinalJournalTail<T>,
			'deferred'
		);
	}

	append<T>(
		scope: Scope,
		id: string,
		head: IFinalJournalHead,
		event: T
	): IFinalJournalHead {
		const authority = this.authorityFor(id);
		if (!authority)
			throw new Error('Final journal requires the original wallet device');
		return this.transaction((): IFinalJournalHead => {
			// The cached reader inside this transaction (#2187, the cached
			// journal reader, section 4, T3). The append keeps nothing: the
			// next read decrypts the new record once (decision 6).
			const prior = this.readPrefix(scope, id, undefined, head);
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
			return { sequence, hash: textHash(encoded) };
		}, 'immediate');
	}
}

/**
 * What a read returns (#2338): with `after` undefined every record, as
 * before; else the tail form, with only the records after `after` when the
 * verified chain at its sequence is its hash. The list is the reader's own. A
 * held prefix's records are the same ones at each read, frozen.
 */
function readOf<T>(
	verified: IVerifiedPrefix,
	sequence: number,
	hash: string,
	after: IFinalJournalHead | null | undefined
): IFinalJournalRead<T> | IFinalJournalTail<T> {
	const from =
		after &&
		after.sequence > 0 &&
		after.sequence <= sequence &&
		verified.hashes[after.sequence - 1] === after.hash
			? after.sequence
			: 0;
	const records = verified.events.slice(from) as T[];
	return after === undefined
		? { records, sequence, hash }
		: { records, sequence, hash, after: from };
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
		const saved = find.get(row.scope, row.channel_id, row.sequence) as
			| { record: string }
			| undefined;
		// A row that was cut since is there: another record stands for it.
		if (!saved || rowHash(saved.record) !== rowHash(row.record))
			throw new Error('Cannot roll back a final lifecycle journal');
	}
}
