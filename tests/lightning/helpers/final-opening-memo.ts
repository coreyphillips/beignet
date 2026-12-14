/**
 * #2187 Before Step 6, the memo PR (contract section 7 with v1.1): helpers
 * for the opening memo's cases. Every helper is opt-in; no existing caller
 * changes.
 *
 * `assetOpenings` puts n asset openings of the private splice profile on one
 * store, the left device's: the first is `setupAssetSpliceProofs`, and each
 * further one is the left device at channel key index 3, 4, ..., as
 * `acrossWorld` takes its second opening, each funded with its channel_ready
 * exchanged. `plainOpenings` adds plain final openings to two stores from a
 * channel key index on (11 beside asset openings); `fundReadyPair` allocates
 * each side's index (v1.1 NIT-2).
 *
 * `uncachedRead` is the oracle (v1.1 NIT-1): the store's own read with the
 * memo emptied. The PR changes no line of the decode or the full check, so
 * the oracle cannot drift from the code under test, as a copy could. It
 * saves the memo (the base's two slots, or the head's maps with their
 * order), empties it, reads, and puts it back exactly. A read it returns
 * with a signing record must have run the full check, so a memo it failed to
 * empty fails the case.
 *
 * `fullChecks` counts one store object's reads, and the reads that call
 * `verifyOpeningSigning` (full checks), through a wrapper on that object's
 * `readFinalOpening`, so other stores' reads are not counted. It counts
 * nothing while the oracle runs (v1.1 SHOULD-1). Counters share one sinon
 * spy, taken at each read; the caller's `sinon.restore()` removes it.
 *
 * The head's maps are reached through a narrow cast that fails at run time
 * with "not implemented: <name>" when they are not maps.
 */
import type Database from 'better-sqlite3';
import type { BIP32Interface } from 'bip32';
import sinon from 'sinon';
import { Transaction } from 'bitcoinjs-lib';
import {
	decryptValue,
	encryptValue
} from '../../../src/lightning/storage/encryption';
import type { IFinalOpeningNonces } from '../../../src/lightning/storage/final-opening-nonces';
import * as signing from '../../../src/lightning/storage/final-opening-signing';
import type { IFinalWalletBinding } from '../../../src/lightning/storage/final-wallet-format';
import { SqliteStorage } from '../../../src/lightning/storage/sqlite-storage';
import type { Scratch } from './channel-type-pairs';
import {
	setupAssetSpliceProofs,
	type AssetSpliceDevice,
	type AssetSpliceGeneration
} from './asset-splice-proof-release';
import { boundParticipant } from './final-opening-signing';
import { fundReadyPair } from './final-update-pair';

/** Fail cleanly where the build lacks a member of the PR. */
function missing(name: string): never {
	throw new Error('not implemented: ' + name);
}

/** A stored opening's row, as the store selects it. */
interface IOpeningRow {
	channel_id: string;
	funding_outpoint: string;
	record_json: string;
	nonces_json: string;
}

/** A read's record, as `finalOpeningRecord` returns it. */
interface IOpeningRecord {
	nonceKey: Buffer;
	nonces: IFinalOpeningNonces;
}

/** The store's private members these helpers and cases reach. */
export interface IOpeningStoreInside {
	db: Database.Database;
	finalOpeningRecord(id: string): IOpeningRecord | null;
	finalOpeningKey(channelId: string, outpoint: string): Buffer;
	openingNonceKey(key: Buffer, encoded: string): Buffer;
	readFinalOpening(...args: unknown[]): unknown;
	_enc(value: string): string;
}
export const inside = (store: SqliteStorage): IOpeningStoreInside =>
	store as unknown as IOpeningStoreInside;

/** n asset openings on the left device's store (`left.store`). */
export interface IAssetOpenings {
	/** The left device; `restart` replaces its store. */
	left: AssetSpliceDevice;
	/** The first opening's right device. */
	right: AssetSpliceDevice;
	/** The left device's root, for nonce writes of any of its openings. */
	root: BIP32Interface;
	/** The openings' channel ids, in build order. */
	ids: string[];
	/** Close the left store and open it again from its file. */
	restart(): SqliteStorage;
}

/** Exchange both sides' channel_ready of a funded asset opening. */
function exchangeReady(f: ReturnType<typeof setupAssetSpliceProofs>): void {
	const ready = f.devices.map(
		(d): Buffer => d.store.finalOpeningChannelReady(f.id, d.party.root)
	);
	f.devices.forEach((d, i): void =>
		d.store.rememberFinalPeerChannelReady(f.id, ready[1 - i])
	);
}

/**
 * Section 7's `assetOpenings`: n asset openings on one store, the first
 * `setupAssetSpliceProofs` and each further one the left device at channel
 * key index 3, 4, ..., each with its own directory.
 */
export function assetOpenings(
	s: Scratch,
	n: number,
	generation: AssetSpliceGeneration
): IAssetOpenings {
	const first = setupAssetSpliceProofs(s.dir(), undefined, generation);
	s.closing((): void =>
		first.devices.forEach((d): void => {
			try {
				d.store.close();
			} catch {
				// Already closed by the case.
			}
		})
	);
	first.fundOpening();
	exchangeReady(first);
	const left = first.devices[0];
	const root = left.party.root;
	const ids = [first.id];
	for (let k = 3; k < 3 + n - 1; k++) {
		const f = setupAssetSpliceProofs(s.dir(), undefined, generation, {
			device: {
				...left,
				party: boundParticipant(root, k, left.party.binding)
			},
			keyIndex: k
		});
		s.closing((): void => f.devices[1].store.close());
		f.fundOpening();
		exchangeReady(f);
		ids.push(f.id);
	}
	return {
		left,
		right: first.devices[1],
		root,
		ids,
		restart(): SqliteStorage {
			left.store.close();
			left.store = SqliteStorage.openFinalWallet(left.file, left.party.binding);
			return left.store;
		}
	};
}

/** One side of a plain opening: its wallet root and binding. */
export interface IOpeningSide {
	root: BIP32Interface;
	binding: IFinalWalletBinding;
}

/**
 * Section 7's `plainOpenings`: n plain final openings between two stores, at
 * channel key indices `from` on, each funded and ready on both sides.
 */
export function plainOpenings(
	stores: readonly SqliteStorage[],
	sides: readonly IOpeningSide[],
	from: number,
	n: number
): string[] {
	const ids: string[] = [];
	for (let k = from; k < from + n; k++)
		ids.push(
			fundReadyPair(
				stores[0],
				stores[1],
				boundParticipant(sides[0].root, k, sides[0].binding),
				boundParticipant(sides[1].root, k, sides[1].binding)
			)
		);
	return ids;
}

/** A store with asset openings, then plain ones at 11 on, on the left store. */
export interface IMemoWorld extends IAssetOpenings {
	assetIds: string[];
	plainIds: string[];
}
export function memoWorld(
	s: Scratch,
	generation: AssetSpliceGeneration,
	assets: number,
	plains: number
): IMemoWorld {
	const w = assetOpenings(s, assets, generation);
	const plainIds = plainOpenings(
		[w.left.store, w.right.store],
		[w.left.party, w.right.party],
		11,
		plains
	);
	return Object.assign(w, { assetIds: [...w.ids], plainIds });
}

/** A call's outcome: its value with Buffers as hex, or its error's text. */
export type Outcome = { value: unknown } | { error: string };
const plain = (v: unknown): unknown =>
	v === undefined
		? undefined
		: JSON.parse(
				JSON.stringify(v, (_k: string, x: unknown): unknown =>
					x &&
					typeof x === 'object' &&
					(x as { type?: unknown }).type === 'Buffer' &&
					Array.isArray((x as { data?: unknown }).data)
						? Buffer.from((x as { data: number[] }).data).toString('hex')
						: typeof x === 'bigint'
						? x.toString()
						: x
				)
		  );
export function outcomeOf(f: () => unknown): Outcome {
	try {
		return { value: plain(f()) };
	} catch (e) {
		return { error: e instanceof Error ? e.message : String(e) };
	}
}

/** The part of a sinon spy the counters read. */
interface ISpy {
	callCount: number;
}
/** The spy already on `verifyOpeningSigning`, or a new one. */
function verifySpy(): ISpy {
	const current = signing.verifyOpeningSigning as unknown as {
		getCalls?: unknown;
	};
	if (typeof current.getCalls === 'function') return current as ISpy;
	return sinon.spy(signing, 'verifyOpeningSigning') as unknown as ISpy;
}

/** `verifyOpeningSigning`'s calls so far, by any store. */
export function fullCheckCalls(): number {
	return verifySpy().callCount;
}

interface ICounterState {
	paused: boolean;
	reads: number;
	checks: number;
}
const counters = new WeakMap<object, ICounterState>();

/**
 * The wrapper on one store object's `readFinalOpening`, installed once. It
 * takes the spy at each read, so a case's `sinon.restore()` never leaves it
 * reading a removed spy.
 */
function counted(store: SqliteStorage): ICounterState {
	const held = counters.get(store);
	if (held) return held;
	const s = inside(store);
	const read = s.readFinalOpening;
	const state: ICounterState = { paused: false, reads: 0, checks: 0 };
	counters.set(store, state);
	s.readFinalOpening = function (this: unknown, ...args: unknown[]): unknown {
		if (state.paused) return read.apply(this, args);
		const spy = verifySpy();
		const before = spy.callCount;
		try {
			return read.apply(this, args);
		} finally {
			state.reads++;
			if (spy.callCount > before) state.checks++;
		}
	};
	return state;
}

/** Reads and full checks since the counter started or last took. */
export interface ICheckCounts {
	reads: number;
	checks: number;
}
export interface IFullChecks {
	take(): ICheckCounts;
}

/** Section 7's `fullChecks`, with v1.1 SHOULD-1's pause. */
export function fullChecks(store: SqliteStorage): IFullChecks {
	const state = counted(store);
	let reads = state.reads,
		checks = state.checks;
	return {
		take(): ICheckCounts {
			const counts = {
				reads: state.reads - reads,
				checks: state.checks - checks
			};
			reads = state.reads;
			checks = state.checks;
			return counts;
		}
	};
}

/** Count the reads and full checks of `f` on `store`. */
export function checksOf(store: SqliteStorage, f: () => void): ICheckCounts {
	const counter = fullChecks(store);
	f();
	return counter.take();
}

type Slot = 'verifiedAssetOpening' | 'verifiedPlainOpening';
const SLOTS: Slot[] = ['verifiedAssetOpening', 'verifiedPlainOpening'];
interface IHeadMemo {
	asset: Map<string, unknown>;
	plain: Map<string, unknown>;
}

/**
 * Empty the store's memo, and return what puts it back exactly: the head's
 * maps with their order, or the base's two slots as they were (absent or
 * set).
 */
function emptyMemo(store: SqliteStorage): () => void {
	const s = store as unknown as Record<string, unknown>;
	if ('verifiedOpenings' in s) {
		const maps = s.verifiedOpenings as IHeadMemo;
		if (!(maps?.asset instanceof Map) || !(maps?.plain instanceof Map))
			missing('verifiedOpenings');
		const saved = { asset: [...maps.asset], plain: [...maps.plain] };
		maps.asset.clear();
		maps.plain.clear();
		return (): void => {
			maps.asset.clear();
			maps.plain.clear();
			for (const [k, v] of saved.asset) maps.asset.set(k, v);
			for (const [k, v] of saved.plain) maps.plain.set(k, v);
		};
	}
	const saved = SLOTS.map((slot): [Slot, boolean, unknown] => [
		slot,
		Object.prototype.hasOwnProperty.call(s, slot),
		s[slot]
	]);
	for (const slot of SLOTS) s[slot] = undefined;
	return (): void => {
		for (const [slot, own, value] of saved)
			if (own) s[slot] = value;
			else delete s[slot];
	};
}

/**
 * Run `f` with the store's memo emptied and its counter paused, then put the
 * memo back exactly: the oracle for a call that reads each opening at most
 * once (a read, or `loadFinalOpenings()`). A call that reads one twice, as
 * `loadFinalDaemonOpenings()` does, may hit what its own first read kept.
 */
export function uncached(store: SqliteStorage, f: () => unknown): Outcome {
	const state = counters.get(store);
	const paused = state?.paused ?? false;
	if (state) state.paused = true;
	const restore = emptyMemo(store);
	try {
		return outcomeOf(f);
	} finally {
		restore();
		if (state) state.paused = paused;
	}
}

/** Section 7's oracle: `finalOpeningRecord(id)` with the memo emptied. */
export function uncachedRead(store: SqliteStorage, id: string): Outcome {
	const spy = verifySpy();
	const before = spy.callCount;
	const outcome = uncached(store, (): unknown =>
		inside(store).finalOpeningRecord(id)
	);
	const value =
		'value' in outcome
			? (outcome.value as { nonces?: { signing?: unknown } } | null)
			: null;
	if (value?.nonces?.signing !== undefined && spy.callCount === before)
		throw new Error('uncachedRead: the read did not check in full');
	return outcome;
}

/** The store's read of `id` (counted), as an outcome. */
export function readOutcome(store: SqliteStorage, id: string): Outcome {
	return outcomeOf((): unknown => inside(store).finalOpeningRecord(id));
}

/** One opening's stored cells: both rows and the key index cell. */
export interface ICells {
	record: string;
	nonces: string;
	index: number | string;
}
export function cellsOf(store: SqliteStorage, id: string): ICells | undefined {
	const db = inside(store).db;
	const row = db
		.prepare(
			'SELECT record_json, nonces_json FROM final_opening_candidates WHERE channel_id=?'
		)
		.get(id) as { record_json: string; nonces_json: string } | undefined;
	const index = db
		.prepare('SELECT channel_index FROM channel_key_indices WHERE channel_id=?')
		.get(id) as { channel_index: number | string } | undefined;
	if (!row || !index) return undefined;
	return {
		record: row.record_json,
		nonces: row.nonces_json,
		index: index.channel_index
	};
}
/** Write any of an opening's cells raw. */
export function writeCells(
	store: SqliteStorage,
	id: string,
	cells: Partial<ICells>
): void {
	const db = inside(store).db;
	if (cells.record !== undefined)
		db.prepare(
			'UPDATE final_opening_candidates SET record_json=? WHERE channel_id=?'
		).run(cells.record, id);
	if (cells.nonces !== undefined)
		db.prepare(
			'UPDATE final_opening_candidates SET nonces_json=? WHERE channel_id=?'
		).run(cells.nonces, id);
	if (cells.index !== undefined)
		db.prepare(
			'UPDATE channel_key_indices SET channel_index=? WHERE channel_id=?'
		).run(cells.index, id);
}
/** An opening's row, raw. */
export function rowOf(store: SqliteStorage, id: string): IOpeningRow {
	return inside(store)
		.db.prepare(
			'SELECT channel_id, funding_outpoint, record_json, nonces_json FROM final_opening_candidates WHERE channel_id=?'
		)
		.get(id) as IOpeningRow;
}
/** Delete an opening's row raw. */
export function deleteRow(store: SqliteStorage, id: string): void {
	inside(store)
		.db.prepare('DELETE FROM final_opening_candidates WHERE channel_id=?')
		.run(id);
}
/** Put an opening's row back raw, byte for byte. */
export function insertRow(store: SqliteStorage, row: IOpeningRow): void {
	inside(store)
		.db.prepare(
			'INSERT INTO final_opening_candidates (channel_id, funding_outpoint, record_json, nonces_json) VALUES (?, ?, ?, ?)'
		)
		.run(
			row.channel_id,
			row.funding_outpoint,
			row.record_json,
			row.nonces_json
		);
}

/**
 * Decrypt valid cells with the store's own derivation (not through its
 * read): the nonce key and the nonces' plaintext.
 */
function openCells(
	store: SqliteStorage,
	id: string,
	outpoint: string,
	cells: ICells
): { nonceKey: Buffer; nonces: string } {
	const s = inside(store);
	const key = s.finalOpeningKey(id, outpoint);
	const nonceKey = s.openingNonceKey(key, decryptValue(key, cells.record));
	return { nonceKey, nonces: decryptValue(nonceKey, cells.nonces) };
}
/** Valid cells' nonces with the same plaintext under a new IV. */
export function newIv(
	store: SqliteStorage,
	id: string,
	outpoint: string,
	cells: ICells
): string {
	const { nonceKey, nonces } = openCells(store, id, outpoint, cells);
	return encryptValue(nonceKey, nonces);
}
/**
 * Valid cells' nonces with one byte of the exit's signature flipped and
 * encrypted as the store does (final-opening-memo.test.ts's
 * `invalidSigning`).
 */
export function badSigning(
	store: SqliteStorage,
	id: string,
	outpoint: string,
	cells: ICells
): string {
	const { nonceKey, nonces } = openCells(store, id, outpoint, cells);
	const parsed = JSON.parse(nonces) as IFinalOpeningNonces;
	const exit = Transaction.fromHex(parsed.signing!.exit!);
	const signature = Buffer.from(exit.ins[0].witness[0]);
	signature[signature.length - 1] ^= 1;
	exit.setWitness(0, [signature]);
	parsed.signing!.exit = exit.toHex();
	return encryptValue(nonceKey, JSON.stringify(parsed));
}
/** A key index cell `by` past `index`, encoded as the store encodes it. */
export function movedIndex(
	store: SqliteStorage,
	original: number | string,
	index: number,
	by: number
): number | string {
	return typeof original === 'number'
		? index + by
		: inside(store)._enc(String(index + by));
}

/** A small seeded generator (mulberry32): numbers in [0, 1). */
export function rng(seed: number): () => number {
	let a = seed >>> 0;
	return (): number => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}
