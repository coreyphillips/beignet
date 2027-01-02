import type { IFinalReestablishNonce } from './final-opening-nonces';
import type Database from 'better-sqlite3';
import path from 'path';
import { nodeFs } from '../../utils/node-builtins';
import { hmacSha256, randomBytes, sha256 } from '../crypto/provider';
import { hkdfKey, encryptValue, decryptValue } from './encryption';
import { wipeSecret } from './kept-keys';
import { KeptTexts, textHash } from './kept-texts';
import { bindFinalNetwork } from './final-wallet-network';
import { nodeWalletFiles, type IFinalWalletFiles } from './final-wallet-files';
import { loadBetterSqlite3 } from './sqlite-binding';

export const SIGNER_SUFFIX = '.opening-signer';
export const SIGNER_TABLE = 'final_opening_signer';
const AUTHORITY_INFO = 'beignet-opening-authority-v1';
const REPLAY_ONLY = 'replay-only';
/**
 * A `wallet-input/` slot whose binding an ended conversion released
 * (#2308): any transcript may bind it again. Never a transcript, which is
 * 32 bytes of hex.
 */
const RELEASED_INPUT = 'released';
/**
 * The claim on the wallet's two files (#2399). Its transcript is their
 * filesHash(). An earlier version reads it as any other claim.
 */
const FILES_SLOT = 'original-files';
/**
 * A later claim on them, `binding/<n>`, when the wallet was moved or put back
 * from a copy. The last one decides, and its result is the root of the nonces
 * of cooperative closes from then on: another copy can have promised or
 * answered one under the root before it.
 */
const BINDING = 'binding/';
/** One claim for each channel whose opening the signer has signed. */
const SIGNED_OPENINGS =
	"SELECT slot FROM claims WHERE slot GLOB 'enforceable-exit/*'";
const KEY_ALLOCATION = 'key-allocation/';
/**
 * A binding and an upgrade skip up to so many channel key indexes, by chance
 * and not by count: an older copy does not know how many were given out, and
 * two copies of one state must not skip the same number. An index is used for
 * one channel, or for one attempt at a splice, whose nonces follow from it.
 */
const KEY_SKIP = 2 ** 22;
const TRANSCRIPT = /^[0-9a-f]{64}$/;
const OUTPOINT = /^[0-9a-f]{64}:(0|[1-9][0-9]*)$/;
const RELEASE_KEY = /^[0-9a-z][0-9a-z/_-]{0,199}$/;

/**
 * The family a final splice's or a conversion's local wallet inputs are
 * bound to: the channel and the parent output its shared input spends. The
 * signer checks that the shared input spends the parent, so both hashes are
 * the parent's.
 */
export function finalSpliceWalletFamily(
	channelId: Buffer,
	parentHash: Buffer,
	sharedHash: Buffer,
	parentIndex: number
): string {
	return sha256(
		Buffer.concat([
			Buffer.from('final-splice-wallet/'),
			channelId,
			parentHash,
			sharedHash,
			Buffer.from(String(parentIndex))
		])
	).toString('hex');
}

/** The release key of a plain splice attempt that ended before its witness left. */
export function spliceAttemptReleaseKey(
	channelId: string,
	localFundingKeyIndex: number
): string {
	return 'splice/' + channelId + '/' + localFundingKeyIndex;
}

/** The release key of every splice of one parent output, which a close spent for good. */
export function spliceParentReleaseKey(
	channelId: string,
	parentTxid: string,
	parentIndex: number
): string {
	return 'splice-parent/' + channelId + '/' + parentTxid + '/' + parentIndex;
}

/** The release key of an abandoned opening. */
export function openingReleaseKey(channelId: string): string {
	return 'opening/' + channelId;
}

type FileFields = [
	location: string,
	device: string,
	inode: string,
	birthTime: string
];

function fileFields(file: string, canonicalFile = file): FileFields {
	const fs = nodeFs();
	const info = fs.lstatSync(file, { bigint: true });
	if (!info.isFile() || info.ino === 0n)
		throw new Error('Invalid original wallet file');
	const location = path.join(
		fs.realpathSync(path.dirname(canonicalFile)),
		path.basename(canonicalFile)
	);
	return [
		location,
		String(info.dev),
		String(info.ino),
		String(info.birthtimeNs)
	];
}

function fieldsHash(fields: unknown[]): string {
	return sha256(Buffer.from(JSON.stringify(fields))).toString('hex');
}

/** One file as the wallet's origin names it, device number included. */
function descriptor(file: string, canonicalFile = file): string {
	return fieldsHash(fileFields(file, canonicalFile));
}

/** Both files as they are named on this device. */
function filesHash(files: IFinalWalletFiles, wallet: string): string {
	const names = [wallet, wallet + SIGNER_SUFFIX].map((f) => files.identity(f));
	return sha256(Buffer.from('[' + names.join(',') + ']')).toString('hex');
}

function bindingKey(key: Buffer, identity: string): Buffer {
	return hkdfKey(key, AUTHORITY_INFO + '/' + identity);
}

function claimCountTag(secret: Buffer, count: number): string {
	return hmacSha256(
		secret,
		Buffer.from('beignet-opening-claim-count-v1/' + count)
	).toString('hex');
}

/** The authenticated count detects missing claims even when the device row survives. */
function readClaimCount(
	db: Database.Database,
	secret: Buffer,
	added = 0
): void {
	const { count, tag } = db
		.prepare(
			`SELECT (SELECT COUNT(*) FROM claims) AS count, claim_count_tag AS tag FROM ${SIGNER_TABLE} WHERE id=1`
		)
		.get() as { count: number; tag: string };
	if (tag !== claimCountTag(secret, count - added))
		throw new Error('Incomplete opening signer journal');
	if (added) {
		const next = claimCountTag(secret, count);
		if (
			db
				.prepare(
					`UPDATE ${SIGNER_TABLE} SET claim_count_tag=? WHERE id=1 AND claim_count_tag=?`
				)
				.run(next, tag).changes !== 1
		)
			throw new Error('Could not authenticate opening signer claim count');
		readClaimCount(db, secret);
	}
}

export function installOpeningAuthority(
	stageWallet: string,
	canonical: string,
	db: Database.Database,
	key: Buffer,
	identity: string,
	daemonGenerated: boolean
): void {
	const fs = nodeFs();
	const stagedSigner = stageWallet + SIGNER_SUFFIX;
	fs.closeSync(fs.openSync(stagedSigner, 'wx', 0o600));
	const Sqlite = loadBetterSqlite3();
	const signer = new Sqlite(stagedSigner, { fileMustExist: true });
	try {
		signer.pragma('synchronous = EXTRA');
		const generation = JSON.parse(identity)[0];
		if ([3, 4, 5, 6].includes(generation)) signer.pragma('auto_vacuum = FULL');
		const secret = randomBytes(32);
		const origin = JSON.stringify([
			descriptor(stageWallet, canonical),
			descriptor(stagedSigner, canonical + SIGNER_SUFFIX),
			sha256(secret).toString('hex')
		]);
		const seal = bindingKey(key, identity);
		signer.transaction(() =>
			createSigner(signer, seal, origin, secret, daemonGenerated)
		)();
		linkSigner(db, seal, origin);
	} finally {
		signer.close();
	}
}

function createSigner(
	signer: Database.Database,
	seal: Buffer,
	origin: string,
	secret: Buffer,
	daemonGenerated: boolean
): void {
	signer.exec(`
		CREATE TABLE ${SIGNER_TABLE} (id INTEGER PRIMARY KEY CHECK (id = 1), device TEXT NOT NULL, claim_count_tag TEXT NOT NULL);
		CREATE TABLE claims (slot TEXT NOT NULL PRIMARY KEY, claim TEXT NOT NULL);
	`);
	signer
		.prepare(
			`INSERT INTO ${SIGNER_TABLE} (id, device, claim_count_tag) VALUES (1, ?, ?)`
		)
		.run(
			encryptValue(
				seal,
				JSON.stringify([origin, secret.toString('hex'), daemonGenerated])
			),
			claimCountTag(secret, 0)
		);
}

/** Names the wallet's signer in its database. */
function linkSigner(db: Database.Database, seal: Buffer, origin: string): void {
	db.transaction(() => {
		const cols = db.pragma('table_info(final_wallet_format)') as {
			name: string;
		}[];
		if (!cols.some((col) => col.name === 'signer_binding'))
			db.exec('ALTER TABLE final_wallet_format ADD COLUMN signer_binding TEXT');
		db.prepare(
			'UPDATE final_wallet_format SET signer_binding = ? WHERE id = 1'
		).run(encryptValue(seal, origin));
	})();
}

/** What SQLite says of a file that is no database, and of one without the signer's tables. */
const NO_SIGNER = ['SQLITE_NOTADB', 'SQLITE_ERROR'];

function mayHaveSigned(signerFile: string, files: IFinalWalletFiles): boolean {
	let signer: Database.Database | undefined;
	try {
		signer = files.open(signerFile, { fileMustExist: true, timeout: 0 });
		return !!signer.prepare(`${SIGNED_OPENINGS} LIMIT 1`).get();
	} catch (error) {
		return !NO_SIGNER.includes((error as { code?: string }).code ?? '');
	} finally {
		signer?.close();
	}
}

/**
 * Take the signer away that is beside the database `file` and not its own. One
 * that has signed for a channel, or that does not read, gets another name: the
 * database of that channel can come back, and needs it then.
 */
export function setSignerAside(file: string, files: IFinalWalletFiles): void {
	const signerFile = file + SIGNER_SUFFIX;
	if (files.exists(signerFile) && mayHaveSigned(signerFile, files)) {
		let n = 1;
		while (files.exists(`${signerFile}.${n}`)) n++;
		files.rename(signerFile, `${signerFile}.${n}`);
	}
	files.remove(signerFile);
}

/**
 * Give a wallet that becomes a final one its signer, in the transaction of its
 * database `db` that makes it one: the signer is whole and on the disk before
 * that commits, and replaces one that an upgrade left which did not. It holds
 * the claim on its two files from the start. `minimum` is the first channel
 * key index that the wallet's database knows to be free.
 */
export function enrollOpeningAuthority(
	db: Database.Database,
	file: string,
	key: Buffer,
	identity: string,
	files: IFinalWalletFiles,
	minimum: number
): void {
	const signerFile = file + SIGNER_SUFFIX;
	setSignerAside(file, files);
	files.create(signerFile);
	files.settle(file);
	const secret = randomBytes(32);
	const origin = JSON.stringify([
		...[file, signerFile].map((f) => fieldsHash([files.identity(f)])),
		sha256(secret).toString('hex')
	]);
	const seal = bindingKey(key, identity);
	const signer = files.open(signerFile, { fileMustExist: true, timeout: 0 });
	try {
		signer.pragma('synchronous = EXTRA');
		signer.pragma('auto_vacuum = FULL');
		signer.transaction(() => {
			createSigner(signer, seal, origin, secret, true);
			FinalOpeningAuthority.enroll(signer, secret, file, files, minimum);
		})();
	} finally {
		wipeSecret(secret);
		signer.close();
	}
	files.sync(signerFile);
	linkSigner(db, seal, origin);
}

interface WalletOrigin {
	encoded: string;
	lineage: string | null;
	files?: [string, string];
}

function getOrigin(
	db: Database.Database,
	key: Buffer,
	identity: string
): WalletOrigin {
	const cols = db.pragma('table_info(final_wallet_format)') as {
		name: string;
	}[];
	const untracked = { encoded: REPLAY_ONLY, lineage: null };
	if (!cols.some((col) => col.name === 'signer_binding')) return untracked;
	const row = db
		.prepare('SELECT signer_binding FROM final_wallet_format WHERE id=1')
		.get() as { signer_binding: string };
	const encoded = decryptValue(bindingKey(key, identity), row.signer_binding);
	if (encoded === REPLAY_ONLY) return untracked;
	const fields: unknown = JSON.parse(encoded);
	const fingerprint = (v: unknown): v is string =>
		typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
	if (Array.isArray(fields)) {
		if (
			fields.length === 2 &&
			fields[0] === REPLAY_ONLY &&
			fingerprint(fields[1])
		)
			return { encoded, lineage: fields[1] };
		if (fields.length === 3 && fields.every(fingerprint))
			return { encoded, files: [fields[0], fields[1]], lineage: fields[2] };
	}
	throw new Error('Invalid final wallet original device binding');
}

function decodeDevice(
	encrypted: string,
	key: Buffer,
	identity: string,
	origin: WalletOrigin
): {
	secret: Buffer;
	daemonGenerated: boolean;
} {
	const [claimedOrigin, deviceHex, daemonGenerated] = JSON.parse(
		decryptValue(bindingKey(key, identity), encrypted)
	);
	if (
		claimedOrigin !== origin.encoded ||
		(daemonGenerated !== undefined && typeof daemonGenerated !== 'boolean') ||
		typeof deviceHex !== 'string' ||
		!/^[a-f0-9]{64}$/.test(deviceHex)
	)
		throw new Error('Wrong opening signer');
	const secret = Buffer.from(deviceHex, 'hex');
	if (sha256(secret).toString('hex') !== origin.lineage)
		throw new Error('Wrong opening signer');
	return { secret, daemonGenerated: daemonGenerated === true };
}

/** Validate an interrupted, unused installation before publishing its missing wallet link. */
export function verifyStagedDaemonDevice(
	wallet: Database.Database,
	signer: Database.Database,
	staged: string,
	canonical: string,
	key: Buffer,
	identity: string
): void {
	const origin = getOrigin(wallet, key, identity);
	if (
		!origin.files ||
		origin.files[0] !== descriptor(staged, canonical) ||
		origin.files[1] !==
			descriptor(staged + SIGNER_SUFFIX, canonical + SIGNER_SUFFIX) ||
		origin.files[1] !== descriptor(canonical + SIGNER_SUFFIX)
	)
		throw new Error(
			'Staged wallet does not match its installed opening signer'
		);
	const row = signer
		.prepare(`SELECT device FROM ${SIGNER_TABLE} WHERE id=1`)
		.get() as { device: string };
	const { secret, daemonGenerated } = decodeDevice(
		row.device,
		key,
		identity,
		origin
	);
	try {
		if (
			!daemonGenerated ||
			signer.prepare('SELECT 1 FROM claims LIMIT 1').get()
		)
			throw new Error('Expected an unused daemon-enrolled original signer');
		readClaimCount(signer, secret);
	} finally {
		wipeSecret(secret);
	}
}

export function protectOriginalBackupDestination(
	db: Database.Database,
	file: string,
	key: Buffer,
	identity: string,
	sourceLineage: string | null
): void {
	const origin = getOrigin(db, key, identity);
	if (
		origin.files ||
		nodeFs().lstatSync(file + SIGNER_SUFFIX, { throwIfNoEntry: false })
	)
		throw new Error('Cannot replace an original final wallet with a backup');
	if (!sourceLineage || sourceLineage !== origin.lineage)
		throw new Error(
			'Cannot replace a backup from another or unknown wallet lineage'
		);
}

/** Preserve public lineage and remove signing authority before publishing the backup. */
export function markOpeningBackup(
	db: Database.Database,
	key: Buffer,
	identity: string
): string | null {
	const origin = getOrigin(db, key, identity);
	if (!origin.files) return origin.lineage;
	const encoded = JSON.stringify([REPLAY_ONLY, origin.lineage]);
	db.prepare(
		'UPDATE final_wallet_format SET signer_binding = ? WHERE id=1'
	).run(encryptValue(bindingKey(key, identity), encoded));
	if (getOrigin(db, key, identity).encoded !== encoded)
		throw new Error('Could not mark final wallet backup');
	return origin.lineage;
}

/**
 * Restore the binding on a private, replay-only backup. A signer from a
 * different enrollment, even under the same seed, cannot name this lineage.
 * Opening the staged pair then verifies the entire signer as at every start.
 */
export function restoreOpeningBinding(
	db: Database.Database,
	file: string,
	key: Buffer,
	identity: string
): void {
	const origin = getOrigin(db, key, identity);
	if (origin.files) return;
	if (!origin.lineage) throw new Error('Backup has no opening signer lineage');
	const signer = nodeWalletFiles.open(file + SIGNER_SUFFIX, {
		fileMustExist: true,
		timeout: 0
	});
	try {
		// A stopped live signer's last transaction may still be in its WAL.
		signer.pragma('journal_mode = DELETE');
		const row = signer
			.prepare(`SELECT device FROM ${SIGNER_TABLE} WHERE id=1`)
			.get() as { device: string };
		const seal = bindingKey(key, identity);
		const [claimed] = JSON.parse(decryptValue(seal, row.device));
		if (typeof claimed !== 'string')
			throw new Error('Invalid opening signer binding');
		db.transaction(() => {
			linkSigner(db, seal, claimed);
			const restored = getOrigin(db, key, identity);
			if (!restored.files || restored.lineage !== origin.lineage)
				throw new Error('Opening signer belongs to another wallet lineage');
			const { secret } = decodeDevice(row.device, key, identity, restored);
			wipeSecret(secret);
		})();
	} finally {
		signer.close();
	}
}

interface Claim {
	transcript: string;
	result: string | null;
	/** Behind its receipt, as it is (`RECORDS`). */
	text?: string;
}
/** A lifecycle record as the signer has it: its SHA-256, and its text unless that was cut off. */
export interface ILifecycleRecord {
	hash: string;
	text?: string;
}
/** A row of the wallet's database, as its file has it at that moment. */
export interface IStoredRow {
	hash: string;
	/** Whether it has the SHA-256 alone. */
	cut: boolean;
}
/** A claim that was decoded from its row, and the lifecycle record in it once that was read. */
interface IKeptClaim {
	slot: string;
	claim: Readonly<Claim>;
	record?: Readonly<ILifecycleRecord>;
}
/** The result of a claim that is a receipt: of what its transcript names, the bytes are not in it. */
const RECEIPT = '00';
/**
 * The slots of the asset journals' records. A claim here is a receipt with the
 * record's own text behind it, which is encrypted already. The text is cut off
 * when the wallet's database cuts its row, and only then (`cutRecords`): what the
 * database has whole this signer has whole too, and can put back there. An
 * earlier version turned the text into hex and encrypted it again, and cannot
 * read a signer with a receipt.
 */
const RECORDS = 'lifecycle/asset-splice/';

const isCut = ({ result, text }: Readonly<Claim>): boolean =>
	result === RECEIPT && text === undefined;

/** Another program holds the database that gave this error. */
export function isBusy(error: unknown): boolean {
	return String((error as { code?: unknown })?.code).startsWith('SQLITE_BUSY');
}

/** The disk or another program gave this error: it says nothing of what the files hold. */
export function isOfTheDisk(error: unknown): boolean {
	return /^SQLITE_(?:BUSY|FULL|IOERR|LOCKED|READONLY)/.test(
		String((error as { code?: unknown })?.code)
	);
}

/** An original wallet's separate device journal. Its key and claims never enter a wallet backup. */
export class FinalOpeningAuthority {
	/** Both files as they are named on this device, and '' where they have no name on it. */
	private files = '';
	/** Of the nonces of cooperative closes: that of the last binding, else the secret. */
	private root: Buffer;
	/** The signer was bound to other files: it signs nothing before `bind`. */
	moved = false;
	/** By their rows, which are read from the signer at every use. */
	private readonly keptClaims = new KeptTexts<IKeptClaim>();
	/** Of each asset journal the sequences whose text is here. */
	private readonly whole = new Map<string, Set<number>>();

	private constructor(
		private readonly db: Database.Database,
		private readonly secret: Buffer,
		private readonly wallet: string,
		private readonly on: IFinalWalletFiles,
		private readonly daemonGenerated: boolean
	) {
		this.root = secret;
		try {
			this.files = filesHash(on, wallet);
		} catch {
			// Another device, which has no name for them: so no claim names them.
		}
	}

	/** The signer that is bound to this wallet's files, or null. */
	static open(
		walletDb: Database.Database,
		file: string,
		key: Buffer,
		identity: string,
		files = nodeWalletFiles
	): FinalOpeningAuthority | null {
		let authority: FinalOpeningAuthority | null = null;
		try {
			authority = this.find(walletDb, file, key, identity, files);
		} catch (error) {
			if (!isBusy(error)) throw error;
		}
		if (!authority?.moved) return authority;
		authority.close();
		return null;
	}

	/**
	 * The signer of this wallet, also one that is bound to other files, which
	 * `moved` tells. Null without one that can be used. It throws where another
	 * program holds it.
	 */
	static find(
		walletDb: Database.Database,
		file: string,
		key: Buffer,
		identity: string,
		files: IFinalWalletFiles
	): FinalOpeningAuthority | null {
		const origin = getOrigin(walletDb, key, identity);
		if (!origin.files) return null;
		const signerPath = file + SIGNER_SUFFIX;
		let db: Database.Database | undefined;
		try {
			if (!files.exists(signerPath)) return null;
			const opened = files.open(signerPath, {
				fileMustExist: true,
				timeout: 0
			});
			db = opened;
			db.pragma('locking_mode = EXCLUSIVE');
			db.pragma('synchronous = EXTRA');
			const encrypted = db
				.transaction(() => {
					const row = opened
						.prepare(`SELECT device FROM ${SIGNER_TABLE} WHERE id = 1`)
						.get() as { device: string };
					// An empty or replaced device journal never creates the missing schema here.
					opened.prepare('SELECT claim FROM claims WHERE slot=?');
					return row.device;
				})
				.exclusive();
			const { secret, daemonGenerated } = decodeDevice(
				encrypted,
				key,
				identity,
				origin
			);
			readClaimCount(db, secret);
			const authority = new FinalOpeningAuthority(
				db,
				secret,
				file,
				files,
				daemonGenerated === true
			);
			for (const row of db
				.prepare('SELECT slot, claim FROM claims')
				.iterate() as Iterable<{ slot: string; claim: string }>) {
				const claim = authority.decodeClaim(row.slot, row.claim);
				if (row.slot.startsWith(RECORDS) && !isCut(claim)) {
					const at = row.slot.lastIndexOf('/');
					authority
						.wholeOf(row.slot.slice('lifecycle/'.length, at))
						.add(Number(row.slot.slice(at + 1)));
				}
			}
			authority.admitFiles(origin.files);
			bindFinalNetwork(authority, identity);
			return authority;
		} catch (error) {
			// Public replay and an already signed exit survive a lost or damaged signer.
			db?.close();
			if (isOfTheDisk(error)) throw error;
			return null;
		}
	}

	/** The first claims of a signer that is being made: its files, and the key indexes that it leaves out. */
	static enroll(
		db: Database.Database,
		secret: Buffer,
		wallet: string,
		files: IFinalWalletFiles,
		minimum: number
	): void {
		const signer = new FinalOpeningAuthority(db, secret, wallet, files, true);
		signer.claim(FILES_SLOT, signer.files);
		signer.skipChannelKeys(minimum);
	}

	close(): void {
		wipeSecret(this.secret);
		wipeSecret(this.root);
		this.db.close();
	}

	/** Copy the live signer using SQLite's online backup API (never opens/closes the live file with Node fs). */
	async backup(destPath: string): Promise<void> {
		this.verifyFiles();
		await this.db.backup(destPath);
	}

	/** An overwrite can only replace a previous copy of this signer. */
	mayReplace(other: FinalOpeningAuthority): boolean {
		const count = (db: Database.Database): number =>
			db.prepare('SELECT COUNT(*) FROM claims').pluck().get() as number;
		return (
			other.moved &&
			this.secret.equals(other.secret) &&
			count(this.db) >= count(other.db)
		);
	}

	/** Read-only comparisons before a moved wallet has been admitted. */
	matchesRecord(slot: string, hash: string): boolean {
		const claim = this.read('lifecycle/' + slot);
		return !!claim?.result && claim.transcript === hash;
	}

	matchesWitness(
		id: string,
		field: 'fundingLocal' | 'fundingPeer',
		value: string | undefined
	): boolean {
		// A reservation without a result has not released a signature.
		const result = this.read('funding-witness/' + field + '/' + id)?.result;
		return (result ?? undefined) === value;
	}

	coversReconnect(slot: string, row: IFinalReestablishNonce): boolean {
		const device = this.readReconnect(slot);
		return (
			!!device &&
			(device.generation > row.generation ||
				(device.generation === row.generation && row.nonce === device.nonce))
		);
	}

	/**
	 * The signer's claim on its files decides. A new wallet or one of an
	 * earlier version has none yet: there the `origin` decides, and the claim is
	 * made. If that fails the wallet still opens, held to these files like any
	 * other, and the next open tries again.
	 */
	private admitFiles(origin: [string, string]): void {
		const bound = this.lastBinding() ?? this.read(FILES_SLOT);
		if (bound) {
			this.moved = bound.transcript !== this.files;
			if (bound.result) this.root = Buffer.from(bound.result, 'hex');
			return;
		}
		this.moved = [this.wallet, this.wallet + SIGNER_SUFFIX].some(
			(file, i) => descriptor(file) !== origin[i]
		);
		if (this.moved) return;
		try {
			this.settleFiles();
			this.claim(FILES_SLOT, this.files);
		} catch {
			// The origin admits this wallet without it.
		}
	}

	private settleFiles(): void {
		this.on.settle(this.wallet);
		this.on.settle(this.wallet + SIGNER_SUFFIX);
		this.files = filesHash(this.on, this.wallet);
	}

	/** The last slot with `prefix`, whose names all have one length. */
	private lastSlot(prefix: string): string | undefined {
		const row = this.db
			.prepare(
				"SELECT slot FROM claims WHERE slot GLOB ? || '*' ORDER BY slot DESC LIMIT 1"
			)
			.get(prefix) as { slot: string } | undefined;
		return row?.slot;
	}

	private lastBinding(): Claim | null {
		const slot = this.lastSlot(BINDING);
		const claim = slot === undefined ? null : this.read(slot);
		if (claim && !TRANSCRIPT.test(claim.result ?? ''))
			throw new Error('Invalid opening signer binding');
		return claim;
	}

	/**
	 * Bind the signer to the files that it is on now. What another copy can have
	 * used is new from here on: the root of the nonces of cooperative closes, and
	 * the channel key indexes, of which the wallet's database knows `minimum` to
	 * be free. The nonces of this side's own commitments stay: a share under one
	 * is in no message, and leaves only in an exit.
	 */
	bind(minimum: number): void {
		this.settleFiles();
		this.moved = false;
		const last = this.lastSlot(BINDING)?.slice(BINDING.length) ?? '0';
		const slot = BINDING + String(Number(last) + 1).padStart(10, '0');
		const root = randomBytes(32);
		this.db
			.transaction(() => {
				this.lock(slot, this.files);
				this.finish(slot, this.files, root);
				this.skipChannelKeys(minimum);
			})
			.immediate();
		this.root = root;
	}

	private verifyFiles(): void {
		if (this.moved || filesHash(this.on, this.wallet) !== this.files)
			throw new Error('Original opening signer files have changed');
	}

	assertDaemonEnrollment(): void {
		this.verifyFiles();
		if (!this.daemonGenerated)
			throw new Error('Final wallet lacks fresh daemon enrollment');
	}

	/** Match a replay-only SQLite backup to its original wallet. */
	verifyAssetBackupLineage(
		source: Database.Database,
		key: Buffer,
		identity: string
	): void {
		this.assertDaemonEnrollment();
		const origin = getOrigin(source, key, identity);
		if (origin.files || origin.lineage !== sha256(this.secret).toString('hex'))
			throw new Error('Expected a replay-only backup from this wallet lineage');
	}

	/** Verify the enrolled opening against existing device claims without reserving a signing operation. */
	verifyAssetOpeningClaims(
		id: string,
		outpoint: string,
		candidate: string,
		session: string,
		exit: string
	): void {
		this.assertDaemonEnrollment();
		const candidateHash = sha256(Buffer.from(candidate)).toString('hex');
		const claims = [
			['channel/' + id, candidateHash],
			['funding/' + outpoint, candidateHash],
			['opening/session/' + id, sha256(Buffer.from(session)).toString('hex')],
			[
				'enforceable-exit/' + id,
				sha256(Buffer.from(exit, 'hex')).toString('hex')
			]
		];
		for (const [slot, transcript] of claims) {
			if (this.read(slot)?.transcript !== transcript)
				throw new Error('Backup opening differs from the original device');
		}
	}

	nonceContext(candidateKey: Buffer): Buffer {
		this.verifyFiles();
		return hmacSha256(this.secret, candidateKey);
	}

	/** The same for a cooperative close alone, whose shares go to the peer: new at each binding. */
	closeNonceContext(candidateKey: Buffer): Buffer {
		this.verifyFiles();
		return hmacSha256(this.root, candidateKey);
	}

	private claimKey(slot: string): Buffer {
		return hkdfKey(this.secret, 'beignet-opening-transcript-v1/' + slot);
	}

	private read(slot: string): Readonly<Claim> | null {
		return this.readKept(slot)?.kept.claim ?? null;
	}

	private readKept(slot: string): { sealed: string; kept: IKeptClaim } | null {
		const row = this.db
			.prepare('SELECT claim FROM claims WHERE slot=?')
			.get(slot) as { claim: string } | undefined;
		if (!row) return null;
		const sealed = row.claim;
		let kept = this.keptClaims.get(sealed);
		if (kept?.slot !== slot) {
			kept = { slot, claim: Object.freeze(this.decodeClaim(slot, sealed)) };
			this.keepClaim(sealed, kept);
		}
		return { sealed, kept };
	}

	private keepClaim(sealed: string, kept: IKeptClaim): void {
		const { slot, claim, record } = kept;
		this.keptClaims.set(
			sealed,
			kept,
			slot.length +
				claim.transcript.length +
				(claim.result?.length ?? 0) +
				(claim.text?.length ?? record?.text?.length ?? 0)
		);
	}

	private decodeClaim(slot: string, sealed: string): Claim {
		const end = sealed.indexOf('\n');
		const value: Claim = JSON.parse(
			decryptValue(this.claimKey(slot), end < 0 ? sealed : sealed.slice(0, end))
		);
		if (
			!value ||
			typeof value.transcript !== 'string' ||
			(value.result !== null &&
				(typeof value.result !== 'string' ||
					value.result.length % 2 !== 0 ||
					!/^[0-9a-f]+$/.test(value.result)))
		)
			throw new Error('Invalid opening signer transcript');
		if (end < 0) return value;
		const text = sealed.slice(end + 1);
		if (
			!slot.startsWith(RECORDS) ||
			value.result !== RECEIPT ||
			textHash(text) !== value.transcript
		)
			throw new Error('Invalid opening signer transcript');
		return { ...value, text };
	}

	private lock(slot: string, transcript: string): Buffer | null {
		const record = this.read(slot);
		if (record) {
			if (record.transcript !== transcript)
				throw new Error('Opening signer transcript changed');
			return record.result === null ? null : Buffer.from(record.result, 'hex');
		}
		this.db
			.prepare('INSERT INTO claims (slot, claim) VALUES (?,?)')
			.run(
				slot,
				encryptValue(
					this.claimKey(slot),
					JSON.stringify({ transcript, result: null })
				)
			);
		readClaimCount(this.db, this.secret, 1);
		if (this.read(slot)?.transcript !== transcript)
			throw new Error('Could not claim opening signer transcript');
		return null;
	}

	/** Commit the one allowed challenge before generating any signature for this nonce. */
	claim(slot: string, transcript: string): Buffer | null {
		this.verifyFiles();
		return this.db.transaction(() => this.lock(slot, transcript)).immediate();
	}

	fundingWitnessResult(
		id: string,
		field: 'fundingLocal' | 'fundingPeer'
	): Buffer | null {
		this.verifyFiles();
		const result = this.read('funding-witness/' + field + '/' + id)?.result;
		return result ? Buffer.from(result, 'hex') : null;
	}

	/** Advance the device high-water mark before the wallet releases a reconnect nonce.
	 * Replacing one authenticated slot bounds storage across repeated disconnects.
	 */
	advanceReestablishNonce(
		slot: string,
		transcript: string,
		wallet: IFinalReestablishNonce | undefined,
		generate: (generation: number) => Buffer
	): IFinalReestablishNonce {
		this.verifyFiles();
		return this.db
			.transaction(() => {
				const current = this.lock(slot, transcript);
				const previous: IFinalReestablishNonce | null =
					current && JSON.parse(current.toString());
				if (
					previous &&
					(!Number.isSafeInteger(previous.generation) ||
						previous.generation < 1 ||
						typeof previous.nonce !== 'string' ||
						!/^[0-9a-f]{132}$/.test(previous.nonce))
				)
					throw new Error('Invalid device reconnect nonce');
				if (
					wallet &&
					(!previous ||
						wallet.generation > previous.generation ||
						(wallet.generation === previous.generation &&
							wallet.nonce !== previous.nonce))
				)
					throw new Error('Reconnect nonce disagrees with original device');
				const generation = (previous?.generation ?? 0) + 1;
				if (!Number.isSafeInteger(generation))
					throw new Error('Reconnect nonce counter exhausted');
				const nonce = generate(generation).toString('hex');
				// A deterministic peer can repeat its unused nonce for the same commitment height.
				if (previous?.nonce === nonce) return previous;
				const next = { generation, nonce };
				const result = Buffer.from(JSON.stringify(next)).toString('hex');
				this.db
					.prepare('UPDATE claims SET claim=? WHERE slot=?')
					.run(
						encryptValue(
							this.claimKey(slot),
							JSON.stringify({ transcript, result })
						),
						slot
					);
				if (this.read(slot)?.result !== result)
					throw new Error('Could not save reconnect nonce on device');
				return next;
			})
			.immediate();
	}

	/**
	 * The device's reconnect promise at `slot`, the high-water mark a plain
	 * opening's row catches up to at open (#2151 Step 7, 1.2), or undefined
	 * where the device holds none. A result of another shape throws.
	 */
	reconnectPromise(slot: string): IFinalReestablishNonce | undefined {
		this.verifyFiles();
		return this.readReconnect(slot);
	}
	private readReconnect(slot: string): IFinalReestablishNonce | undefined {
		const result = this.read(slot)?.result;
		if (!result) return undefined;
		const value: IFinalReestablishNonce | null = JSON.parse(
			Buffer.from(result, 'hex').toString()
		);
		if (
			!value ||
			!Number.isSafeInteger(value.generation) ||
			value.generation < 1 ||
			typeof value.nonce !== 'string' ||
			!/^[0-9a-f]{132}$/.test(value.nonce)
		)
			throw new Error('Invalid device reconnect nonce');
		return { generation: value.generation, nonce: value.nonce };
	}

	requireReconnectPromise(
		slot: string,
		promise: IFinalReestablishNonce | undefined
	): void {
		this.verifyFiles();
		const result = this.read(slot)?.result;
		if (
			(result ? Buffer.from(result, 'hex').toString() : undefined) !==
			(promise ? JSON.stringify(promise) : undefined)
		)
			throw new Error(
				'Wallet requires a fresh authenticated reconnect before its first update'
			);
	}

	/** Whether `slot` holds a claim, read only (#2151 Step 4c1, section 7.3). */
	claimed(slot: string): boolean {
		this.verifyFiles();
		return !!this.read(slot);
	}

	/** The record at `slot`, or null where this signer knows of none. */
	lifecycleRecord(slot: string): Readonly<ILifecycleRecord> | null {
		this.verifyFiles();
		return this.readLifecycleRecord(slot);
	}

	/** The first update may retain the opening needed to check a moved wallet. */
	openingUpdate(id: string): string | null {
		return this.readLifecycleRecord('update/' + id + '/1')?.text ?? null;
	}

	private readLifecycleRecord(slot: string): Readonly<ILifecycleRecord> | null {
		const name = 'lifecycle/' + slot;
		const existing = this.readKept(name);
		if (!existing) return null;
		const { sealed, kept } = existing;
		if (kept.record) return kept.record;
		const { transcript, result, text } = kept.claim;
		if (!result) throw new Error('Incomplete final lifecycle entry');
		let record: ILifecycleRecord;
		if (result === RECEIPT && name.startsWith(RECORDS))
			record = { hash: transcript, ...(text !== undefined && { text }) };
		else {
			const data = Buffer.from(result, 'hex');
			if (sha256(data).toString('hex') !== transcript)
				throw new Error('Invalid final lifecycle entry');
			record = { hash: transcript, text: data.toString('utf8') };
		}
		this.keepClaim(sealed, { ...kept, record });
		return record;
	}

	/** Its text. That of an asset journal's record can be cut off: `lifecycleRecord` tells. */
	lifecycleEntry(slot: string): string | null {
		const record = this.lifecycleRecord(slot);
		if (record && record.text === undefined)
			throw new Error('The text of this lifecycle entry was cut off');
		return record?.text ?? null;
	}

	/** Burn a key before its basepoints leave this device, even if the wallet rolls back. */
	commitLifecycleEntry(slot: string, value: string): void {
		this.verifyFiles();
		const name = 'lifecycle/' + slot;
		if (name.startsWith(RECORDS)) {
			this.db.transaction(() => this.claimRecord(name, value)).immediate();
			const at = slot.lastIndexOf('/');
			this.wholeOf(slot.slice(0, at)).add(Number(slot.slice(at + 1)));
			return;
		}
		const data = Buffer.from(value),
			digest = sha256(data).toString('hex');
		this.db
			.transaction(() => {
				if (!this.lock(name, digest)) this.finish(name, digest, data);
			})
			.immediate();
	}

	/** Whether the text of any of these records of an asset journal is here. */
	holdsText(journal: string, sequences: readonly number[]): boolean {
		const whole = this.whole.get(journal);
		return !!whole && sequences.some((n) => whole.has(n));
	}

	/**
	 * Cut the texts of the records `sequences` of an asset journal down to their
	 * SHA-256, in one commit: those that its record `by` stands for. The database
	 * has cut their rows before. Both files are read again at this moment (`row`
	 * reads the database's): `by` is whole in both and the same, and each row has
	 * the SHA-256 of the text that goes. Otherwise nothing is cut, and false.
	 */
	cutRecords(
		journal: string,
		by: number,
		sequences: readonly number[],
		row: (sequence: number) => IStoredRow | undefined
	): boolean {
		this.verifyFiles();
		const whole = this.wholeOf(journal),
			due = sequences.filter((n) => whole.has(n)),
			slot = (n: number): string => 'lifecycle/' + journal + '/' + n;
		if (!due.length) return true;
		// What SQLite has of the file in memory goes first.
		this.db.pragma('shrink_memory');
		const done = this.db
			.transaction((): boolean => {
				const record = this.read(slot(by)),
					saved = row(by);
				if (
					!record ||
					isCut(record) ||
					saved?.cut !== false ||
					saved.hash !== record.transcript
				)
					return false;
				const same = (n: number): boolean => {
					const there = row(n);
					return !!there?.cut && there.hash === this.read(slot(n))?.transcript;
				};
				if (!due.every(same)) return false;
				for (const n of due) this.cutRecord(slot(n));
				return true;
			})
			.immediate();
		if (done) for (const n of due) whole.delete(n);
		return done;
	}

	private wholeOf(journal: string): Set<number> {
		let sequences = this.whole.get(journal);
		if (!sequences) this.whole.set(journal, (sequences = new Set()));
		return sequences;
	}

	private claimRecord(name: string, text: string): void {
		const transcript = textHash(text);
		if (!this.read(name)) {
			this.db
				.prepare('INSERT INTO claims (slot, claim) VALUES (?,?)')
				.run(name, this.receipt(name, transcript) + '\n' + text);
			readClaimCount(this.db, this.secret, 1);
		}
		if (this.read(name)?.transcript !== transcript)
			throw new Error('Opening signer transcript changed');
	}

	private cutRecord(name: string): void {
		const claim = this.read(name)!;
		// Taken out and put back in the same place and commit: an UPDATE would
		// leave each small row alone on the page that the large one had.
		const { rowid } = this.db
			.prepare('SELECT rowid FROM claims WHERE slot=?')
			.get(name) as { rowid: number };
		this.db.prepare('DELETE FROM claims WHERE slot=?').run(name);
		this.db
			.prepare('INSERT INTO claims (rowid, slot, claim) VALUES (?,?,?)')
			.run(rowid, name, this.receipt(name, claim.transcript));
		const saved = this.read(name);
		if (!saved || !isCut(saved) || saved.transcript !== claim.transcript)
			throw new Error('Could not cut a settled lifecycle entry');
	}

	private receipt(name: string, transcript: string): string {
		return encryptValue(
			this.claimKey(name),
			JSON.stringify({ transcript, result: RECEIPT })
		);
	}

	listAssetOpenStages(): string[] {
		this.verifyFiles();
		const rows = this.db
			.prepare(
				`
			SELECT substr(slot, 15) AS id FROM claims AS started
			WHERE slot GLOB 'asset-attempt/*'
			AND NOT EXISTS (SELECT 1 FROM claims WHERE slot =
				'asset-packet/' || substr(started.slot, 15) || '/finished')
			ORDER BY slot LIMIT 9
		`
			)
			.all() as { id: string }[];
		if (rows.length > 8) throw new Error('Too many pending asset openings');
		return rows.map((row) => row.id);
	}

	private assetStageName(id: string, field: string): string {
		if (
			typeof id !== 'string' ||
			!/^[0-9a-f]{64}$/.test(id) ||
			typeof field !== 'string' ||
			!/^[a-zA-Z0-9][a-zA-Z0-9_./:-]{0,79}$/.test(field)
		)
			throw new Error('Invalid asset opening stage');
		return id + '/' + field;
	}

	loadAssetOpenStage(id: string, field: string): Buffer | null {
		this.verifyFiles();
		const name = this.assetStageName(id, field);
		const record = this.read('asset-packet/' + name);
		if (!record) return null;
		if (
			record.result === '00' &&
			field !== 'finished' &&
			this.read('asset-packet/' + id + '/finished')
		)
			return null;
		if (!record.result?.startsWith('01'))
			throw new Error('Incomplete asset opening stage');
		const bytes = Buffer.from(record.result.slice(2), 'hex');
		if (record.transcript !== sha256(bytes).toString('hex'))
			throw new Error('Invalid stored asset opening stage');
		return bytes;
	}

	/** An unfinished attempt has at most 128 named packets/reservations and 40 MiB of packet data. */
	private admitAssetStage(
		id: string,
		field: string,
		additionalBytes: number
	): void {
		if (this.read('asset-packet/' + id + '/finished'))
			throw new Error('Asset opening stage is finished');
		if (!this.read('asset-attempt/' + id)) {
			if (field === 'finished' || this.listAssetOpenStages().length >= 8)
				throw new Error('Cannot start an asset opening stage');
			this.lock('asset-attempt/' + id, id);
		}
		const prefix = 'asset-size/' + id + '/';
		const rows = this.db
			.prepare('SELECT slot,claim FROM claims WHERE slot GLOB ? LIMIT 129')
			.all(prefix + '*') as { slot: string; claim: string }[];
		if (rows.length >= (field === 'finished' ? 128 : 127))
			throw new Error('Too many asset opening fields');
		let total = additionalBytes;
		for (const row of rows) {
			const size = Number(this.decodeClaim(row.slot, row.claim).transcript);
			if (!Number.isSafeInteger(size) || size < 0 || size > 4 * 1024 * 1024)
				throw new Error('Invalid asset opening record size');
			total += size;
		}
		if (total > 40 * 1024 * 1024 - (field === 'finished' ? 0 : 1))
			throw new Error('Asset opening byte limit exceeded');
	}

	/** Retain the authenticated packet digest and signing reservations, releasing completed proof bodies. */
	private compactAssetStage(id: string): void {
		const prefix = 'asset-packet/' + id + '/';
		const slots = this.db
			.prepare('SELECT slot FROM claims WHERE slot GLOB ?')
			.all(prefix + '*') as { slot: string }[];
		const update = this.db.prepare('UPDATE claims SET claim=? WHERE slot=?');
		for (const { slot } of slots) {
			const field = slot.slice(prefix.length);
			if (field === 'finished') continue;
			const record = this.read(slot)!;
			if (record.result === '00') continue;
			if (
				!record.result?.startsWith('01') ||
				!/^[0-9a-f]{64}$/.test(record.transcript)
			)
				throw new Error('Invalid asset opening packet at retirement');
			// The public session can be interrupted between admission and nonce persistence.
			if (field === 'peerNonce' && record.result.length <= 514) continue;
			const receipt = encryptValue(
				this.claimKey(slot),
				JSON.stringify({ transcript: record.transcript, result: '00' })
			);
			update.run(receipt, slot);
			const saved = this.read(slot);
			if (saved?.result !== '00' || saved.transcript !== record.transcript)
				throw new Error('Could not compact the retired asset opening');
		}
		this.lock('asset-compacted/' + id, id);
	}

	compactRetiredAssetStages(): void {
		this.verifyFiles();
		const rows = this.db
			.prepare(
				`SELECT substr(slot,14,64) AS id FROM claims AS done
			WHERE slot GLOB 'asset-packet/*/finished' AND length(slot)=86
			AND NOT EXISTS(SELECT 1 FROM claims WHERE slot='asset-compacted/'||substr(done.slot,14,64))`
			)
			.all() as { id: string }[];
		for (const { id } of rows)
			this.db.transaction(() => this.compactAssetStage(id)).immediate();
	}

	saveAssetOpenStage(id: string, field: string, bytes: Buffer): void {
		this.verifyFiles();
		const name = this.assetStageName(id, field);
		if (
			!Buffer.isBuffer(bytes) ||
			bytes.length > 4 * 1024 * 1024 ||
			(field === 'finished' && bytes.length > 1)
		)
			throw new Error('Invalid asset opening stage size');
		const digest = sha256(bytes).toString('hex');
		this.db
			.transaction(() => {
				const old = this.loadAssetOpenStage(id, field);
				if (old) {
					if (!old.equals(bytes))
						throw new Error('Asset opening stage changed');
					return;
				}
				this.admitAssetStage(id, field, bytes.length);
				this.lock(
					'asset-size/' + id + '/packet/' + field,
					String(bytes.length)
				);
				const slot = 'asset-packet/' + name;
				this.lock(slot, digest);
				this.finish(slot, digest, Buffer.concat([Buffer.of(1), bytes]));
				if (field === 'finished') this.compactAssetStage(id);
			})
			.immediate();
	}

	reserveAssetOpenSignature(
		id: string,
		field: string,
		digest: string | Buffer
	): void {
		this.verifyFiles();
		const name = this.assetStageName(id, field);
		const hex = Buffer.isBuffer(digest) ? digest.toString('hex') : digest;
		if (
			field === 'finished' ||
			typeof hex !== 'string' ||
			!/^[0-9a-f]{64}$/.test(hex)
		)
			throw new Error('Invalid asset opening signature reservation');
		const slot = 'asset-reservation/' + name;
		this.db
			.transaction(() => {
				if (!this.read(slot)) {
					this.admitAssetStage(id, field, 0);
					this.lock('asset-size/' + id + '/signature/' + field, '0');
				} else if (this.read('asset-packet/' + id + '/finished')) {
					throw new Error('Asset opening stage is finished');
				}
				this.lock(slot, hex);
			})
			.immediate();
	}

	requireAllocatedChannelKey(index: number): void {
		this.verifyFiles();
		if (
			this.read(KEY_ALLOCATION + String(index).padStart(10, '0'))
				?.transcript !== String(index)
		)
			throw new Error('Opening must use a previously allocated device key');
	}

	allocateChannelKey(minimum: number): number {
		this.verifyFiles();
		return this.db
			.transaction(() => {
				const index = Math.max(this.highestChannelKey() + 1, minimum);
				if (!Number.isSafeInteger(index) || index < 1 || index > 0x7fffffff)
					throw new Error('Channel key index exhausted');
				this.lockChannelKey(index);
				return index;
			})
			.immediate();
	}

	private highestChannelKey(): number {
		const slot = this.lastSlot(KEY_ALLOCATION);
		if (slot === undefined) return 0;
		const value = slot.slice(KEY_ALLOCATION.length);
		const highest = Number(value);
		if (
			!/^[0-9]{10}$/.test(value) ||
			this.read(slot)?.transcript !== String(highest)
		)
			throw new Error('Invalid original wallet channel key allocation');
		return highest;
	}

	private lockChannelKey(index: number): void {
		this.lock(KEY_ALLOCATION + String(index).padStart(10, '0'), String(index));
	}

	/** Go on with the channel key indexes far ahead: see KEY_SKIP. */
	private skipChannelKeys(minimum: number): void {
		this.lockChannelKey(
			Math.max(this.highestChannelKey() + 1, minimum) +
				(randomBytes(4).readUInt32BE(0) % KEY_SKIP)
		);
	}

	/** Retain this exact enforceable exit before a peer can acquire spend authority. */
	requireEnforceableExit(channelId: string, exit: string): void {
		this.claim(
			'enforceable-exit/' + channelId,
			sha256(Buffer.from(exit, 'hex')).toString('hex')
		);
	}

	/** An operator or protocol failure has irrevocably selected the existing signed exit. */
	recordExitRequest(channelId: string, exit: string): void {
		this.claim(
			'exit-request/' + channelId,
			sha256(Buffer.from(exit, 'hex')).toString('hex')
		);
	}

	/** A chain observer may select another retained unrevoked funding generation after a reorg. */
	recordFundingExitChoice(channelId: string, digest: string): void {
		const anchor = this.exitRequest(channelId);
		if (!anchor || !/^[a-f0-9]{64}$/.test(digest))
			throw new Error('Original close decision is missing');
		const slot = 'funding-exit-choice/' + channelId;
		this.db
			.transaction(() => {
				const result = Buffer.from(digest).toString('hex');
				const previous = this.lock(slot, anchor);
				if (previous?.toString() === digest) return;
				this.db
					.prepare('UPDATE claims SET claim=? WHERE slot=?')
					.run(
						encryptValue(
							this.claimKey(slot),
							JSON.stringify({ transcript: anchor, result })
						),
						slot
					);
				if (this.chosenFundingExit(channelId) !== digest)
					throw new Error('Could not persist current funding exit');
			})
			.immediate();
	}

	chosenFundingExit(channelId: string): string | null {
		const anchor = this.exitRequest(channelId);
		if (!anchor) return null;
		const claim = this.read('funding-exit-choice/' + channelId);
		if (!claim) return anchor;
		const result = claim.result && Buffer.from(claim.result, 'hex').toString();
		if (
			claim.transcript !== anchor ||
			!result ||
			!/^[a-f0-9]{64}$/.test(result)
		)
			throw new Error('Invalid current funding exit selection');
		return result;
	}

	exitRequest(channelId: string): string | null {
		this.verifyFiles();
		return this.read('exit-request/' + channelId)?.transcript ?? null;
	}

	/** The channels whose opening this signer has signed. */
	signedOpenings(): string[] {
		return (this.db.prepare(SIGNED_OPENINGS).pluck().all() as string[]).map(
			(slot) => slot.slice('enforceable-exit/'.length)
		);
	}

	/** Check a snapshot before binding a moved pair. A remembered candidate
	 * can still lack the signed exit needed to open it safely. */
	missingOpeningExits(
		load: (channelId: string) => Buffer | null,
		checkPeerFunding = false
	): string[] {
		const missing: string[] = [];
		const checked = new Set<string>();
		for (const row of this.db
			.prepare(
				"SELECT slot, claim FROM claims WHERE slot GLOB 'enforceable-exit/*'"
			)
			.iterate() as Iterable<{ slot: string; claim: string }>) {
			const id = row.slot.slice('enforceable-exit/'.length);
			checked.add(id);
			const exit = /^[a-f0-9]{64}$/.test(id) && load(id);
			const { transcript } = this.decodeClaim(row.slot, row.claim);
			if (!exit || sha256(exit).toString('hex') !== transcript)
				missing.push(id);
		}
		// The peer can send first. A stop after its signatures were saved
		// but before local signing leaves no enforceable-exit claim yet.
		// Replaying those witnesses still needs both commitments and the exit.
		if (checkPeerFunding) {
			const prefix = 'funding-witness/fundingPeer/';
			for (const slot of this.db
				.prepare('SELECT slot FROM claims WHERE slot GLOB ?')
				.pluck()
				.iterate(prefix + '*') as Iterable<string>) {
				const id = slot.slice(prefix.length);
				if (!checked.has(id) && this.read(slot)?.result && !load(id))
					missing.push(id);
			}
		}
		return missing;
	}

	assertEnforceableExits(load: (channelId: string) => Buffer | null): void {
		this.verifyFiles();
		if (this.missingOpeningExits(load).length)
			throw new Error('Original wallet is missing its authorized opening exit');
	}

	/**
	 * Reserve all wallet inputs together before the signer can release any
	 * funding witness. A slot an ended attempt released (#2308, #2311) takes
	 * the transcript in place, so the claim count stays the same. A bind that
	 * names the release key `endedBy` is refused once that key is claimed: a
	 * release is recorded once, so a later bind would stay for good.
	 */
	bindFundingInputs(
		outpoints: readonly string[],
		transcript: string,
		endedBy?: string
	): void {
		if (typeof transcript !== 'string' || !TRANSCRIPT.test(transcript))
			throw new Error('Invalid wallet input binding');
		if (!outpoints.length) return;
		this.verifyFiles();
		this.db
			.transaction(() => {
				if (endedBy !== undefined && this.fundingInputsReleased(endedBy))
					throw new Error('Funding attempt has ended');
				for (const outpoint of outpoints) {
					const slot = 'wallet-input/' + outpoint;
					if (this.read(slot)?.transcript === RELEASED_INPUT)
						this.rewriteInput(slot, transcript);
					else this.lock(slot, transcript);
				}
			})
			.immediate();
	}

	/** Whether the release `key` is on record. */
	fundingInputsReleased(key: string): boolean {
		return this.claimed('wallet-release/' + key);
	}

	/**
	 * Release the wallet inputs an ended attempt bound to `family`: a
	 * conversion's (#2308), a splice's or an opening's (#2311), once per
	 * `key`, in one transaction: the `wallet-release/<key>` claim, then each
	 * listed slot that holds exactly `family` becomes a released marker, in
	 * place. A slot of another family, or one bound again, is left alone; an
	 * outpoint with no slot gets none. False, with nothing written, when
	 * `key` was claimed before.
	 */
	releaseFundingInputs(
		key: string,
		outpoints: readonly string[],
		family: string
	): boolean {
		if (
			typeof key !== 'string' ||
			!RELEASE_KEY.test(key) ||
			typeof family !== 'string' ||
			!TRANSCRIPT.test(family) ||
			!Array.isArray(outpoints) ||
			outpoints.some((o) => typeof o !== 'string' || !OUTPOINT.test(o))
		)
			throw new Error('Invalid wallet input release');
		this.verifyFiles();
		return this.db
			.transaction((): boolean => {
				const slot = 'wallet-release/' + key;
				if (this.read(slot)) return false;
				this.lock(slot, family);
				for (const outpoint of new Set(outpoints)) {
					const input = 'wallet-input/' + outpoint;
					if (this.read(input)?.transcript === family)
						this.rewriteInput(input, RELEASED_INPUT);
				}
				return true;
			})
			.immediate();
	}

	/**
	 * End an opening whose local funding witness this device never produced,
	 * and release the inputs it bound to `transcript`, in one transaction.
	 * The release is the end's record: from it on the opening cannot bind,
	 * so it cannot sign. False, with nothing written, once a witness exists.
	 * A wallet that cannot name the `transcript` has bound nothing, or was
	 * rolled back: the witness claim then still names it.
	 */
	abandonOpening(
		id: string,
		outpoints: readonly string[],
		transcript?: string
	): boolean {
		if (typeof id !== 'string' || !TRANSCRIPT.test(id))
			throw new Error('Invalid wallet input release');
		return this.db
			.transaction((): boolean => {
				if (this.fundingWitnessResult(id, 'fundingLocal')) return false;
				const bound =
					transcript ??
					this.read('funding-witness/fundingLocal/' + id)?.transcript;
				this.releaseFundingInputs(
					openingReleaseKey(id),
					bound === undefined ? [] : outpoints,
					bound ?? id
				);
				return true;
			})
			.immediate();
	}

	/** Replace a `wallet-input/` claim in place: an update, never a delete, so the authenticated count holds. */
	private rewriteInput(slot: string, transcript: string): void {
		this.db
			.prepare('UPDATE claims SET claim=? WHERE slot=?')
			.run(
				encryptValue(
					this.claimKey(slot),
					JSON.stringify({ transcript, result: null })
				),
				slot
			);
		const saved = this.read(slot);
		if (saved?.transcript !== transcript || saved.result !== null)
			throw new Error('Could not rewrite wallet input binding');
	}

	bindCandidate(channelId: string, outpoint: string, transcript: string): void {
		this.verifyFiles();
		this.db
			.transaction(() => {
				this.lock('channel/' + channelId, transcript);
				this.lock('funding/' + outpoint, transcript);
			})
			.immediate();
	}

	finish(slot: string, transcript: string, result: Buffer): Buffer {
		this.verifyFiles();
		return this.db
			.transaction(() => {
				const held = this.read(slot);
				const encoded = result.toString('hex');
				if (
					!held ||
					held.transcript !== transcript ||
					(held.result !== null && held.result !== encoded)
				)
					throw new Error('Opening signer result does not match its claim');
				if (!held.result) {
					this.db
						.prepare('UPDATE claims SET claim=? WHERE slot=?')
						.run(
							encryptValue(
								this.claimKey(slot),
								JSON.stringify({ transcript, result: encoded })
							),
							slot
						);
					if (this.read(slot)?.result !== encoded)
						throw new Error('Could not store opening signer result');
				}
				return Buffer.from(result);
			})
			.immediate();
	}
}
