/**
 * #2187, the cached journal reader (contract section 15 with v1.1): helpers
 * for its cases.
 *
 * `uncachedRead` is the oracle: a verbatim copy of `readPrefix` as it was at
 * e712497a, before the cache, without the checkpoint, over the store's
 * private handle, wallet key, identity and authority as they are at the call
 * (`over` may replace the wallet key and the authority). It reads every row
 * and asks the device for every slot, as the reader did before the cache.
 * Texts are literals.
 *
 * `counted` counts decrypts under one journal's key and device lookups of its
 * slots by one store's authority, so two stores on one channel id stay apart
 * (v1.1 NIT-1). It shares one pair of sinon spies between counters; the
 * caller's `sinon.restore()` removes them.
 */
import type Database from 'better-sqlite3';
import { mnemonicToSeedSync } from 'bip39';
import sinon from 'sinon';
import { ASSET_SPLICE_RECOVERY_TYPE_HEX } from '../../../src/lightning/features/asset-opening';
import { bip32RootFromSeed } from '../../../src/lightning/keys/wallet-keys';
import { createTaprootFundingScript } from '../../../src/lightning/script/funding-taproot';
import { sha256 } from '../../../src/lightning/crypto/provider';
import * as encryption from '../../../src/lightning/storage/encryption';
import {
	decryptValue,
	hkdfKey
} from '../../../src/lightning/storage/encryption';
import type {
	FinalDeviceJournal,
	IFinalJournalRead
} from '../../../src/lightning/storage/final-device-journal';
import { FinalOpeningAuthority } from '../../../src/lightning/storage/final-opening-authority';
import type { IFinalWalletBinding } from '../../../src/lightning/storage/final-wallet-format';
import { generateFinalDaemonWallet } from '../../../src/lightning/storage/final-wallet-generation';
import { SqliteStorage } from '../../../src/lightning/storage/sqlite-storage';
import { bob, boundParticipant, signingFixture } from './final-opening-signing';

/** The store's private members these helpers and cases reach. */
export interface IStoreInside {
	db: Database.Database;
	encryptionKey: Buffer;
	walletIdentity: string;
	openingAuthority: FinalOpeningAuthority | null;
	finalJournal(): FinalDeviceJournal;
}
export const inside = (store: SqliteStorage): IStoreInside =>
	store as unknown as IStoreInside;

export interface IOpenedAssetStore {
	store: SqliteStorage;
	id: string;
	binding: IFinalWalletBinding;
	file: string;
}

const limits = {
	local: {
		channelReserveSats: '1000',
		htlcMinimumMsat: '1',
		maxHtlcValueInFlightMsat: '1000000',
		maxAcceptedHtlcs: 8
	},
	remote: {
		channelReserveSats: '1100',
		htlcMinimumMsat: '2',
		maxHtlcValueInFlightMsat: '1000100',
		maxAcceptedHtlcs: 6
	}
};

/**
 * One enrolled asset opening on a fresh original wallet at `file`: the
 * `opened()` fixture of asset-splice-storage.test.ts, copied, for
 * generation 5 (recovery) or 6 (conversion), with the recovery channel type.
 */
export function openedAssetStore(
	file: string,
	generation: 5 | 6
): IOpenedAssetStore {
	const { binding, mnemonic } = generateFinalDaemonWallet(
		false,
		false,
		false,
		generation === 5,
		generation === 6
	);
	const store = SqliteStorage.createFinalWallet(file, binding);
	const alice = boundParticipant(
		bip32RootFromSeed(mnemonicToSeedSync(mnemonic)),
		1,
		binding
	);
	const { candidate, terms, id, funding } = signingFixture(false, alice, bob);
	const root = Buffer.alloc(32, 42);
	candidate.channelType = ASSET_SPLICE_RECOVERY_TYPE_HEX;
	funding.outs[candidate.fundingOutputIndex].script =
		createTaprootFundingScript(
			alice.keys.channelBasepoints.fundingPubkey,
			bob.keys.channelBasepoints.fundingPubkey,
			undefined,
			root
		).p2trOutput;
	candidate.fundingTxHex = funding.toHex();
	store.allocateFinalChannelKeyIndex(1);
	const side = (
		proofs: string
	): {
		toLocal: { script: string };
		toRemote: { script: string };
		proofs: string;
	} => ({
		toLocal: { script: '6a01aa' },
		toRemote: { script: '6a01bb' },
		proofs
	});
	store.rememberAssetOpeningSession(
		candidate,
		bob.binding.nodeId,
		terms,
		1,
		bob.keys.channelBasepoints.paymentBasepoint.toString('hex'),
		{
			fundingRoot: root.toString('hex'),
			layoutDigest: 'ab'.repeat(32),
			finalDigest: 'cd'.repeat(32),
			fundingProofs: '01',
			local: side('02'),
			remote: side('03')
		},
		limits
	);
	return { store, id, binding, file };
}

interface JournalRow {
	sequence: number;
	record: string;
}

/** What `uncachedRead` may read over instead of the store's own. */
export interface IOver {
	walletKey?: Buffer;
	authority?: FinalOpeningAuthority | null;
}

/**
 * The oracle (section 15, v1.1 MUST-3): `readPrefix` as at e712497a,
 * verbatim but for `this.` and the checkpoint, in a deferred transaction.
 */
export function uncachedRead<T = unknown>(
	store: SqliteStorage,
	id: string,
	over: IOver = {}
): IFinalJournalRead<T> {
	const s = inside(store);
	const db = s.db;
	const walletKey = over.walletKey ?? s.encryptionKey;
	const identity = s.walletIdentity;
	const authority = 'authority' in over ? over.authority : s.openingAuthority;
	const scope = 'asset-splice';
	return db
		.transaction((): IFinalJournalRead<T> => {
			if (!/^[a-f0-9]{64}$/.test(id))
				throw new Error('Invalid final journal identity');
			const prefix = scope + '/' + id;
			const key = hkdfKey(
				walletKey,
				'beignet-final-journal-v1/' + identity + '/' + prefix
			);
			const rows = db
				.prepare(
					'SELECT sequence,record FROM final_lifecycle_log WHERE scope=? AND channel_id=? ORDER BY sequence'
				)
				.all(scope, id) as JournalRow[];
			const records: T[] = [];
			let hash = sha256(Buffer.from(prefix)).toString('hex');
			for (let seq = 1; ; seq++) {
				const row = rows[seq - 1],
					slot = prefix + '/' + seq;
				const device = authority?.lifecycleEntry(slot);
				if (row?.sequence !== undefined && row.sequence !== seq)
					throw new Error('Final journal has missing records');
				if (!row && !device) {
					return { records, sequence: seq - 1, hash };
				}
				const encoded = row?.record ?? device!;
				if (authority && encoded !== device)
					throw new Error('Final journal differs from the original device');
				const entry = JSON.parse(decryptValue(key, encoded)) as {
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
					db.prepare(
						'INSERT INTO final_lifecycle_log (scope,channel_id,sequence,record) VALUES(?,?,?,?)'
					).run(scope, id, seq, encoded);
				hash = sha256(Buffer.from(encoded)).toString('hex');
				records.push(entry.event);
			}
		})
		.deferred();
}

/** A call's outcome: its value, or its error's text. */
export type Outcome<T> = { value: T } | { error: string };
export function outcomeOf<T>(f: () => T): Outcome<T> {
	try {
		return { value: f() };
	} catch (e) {
		return { error: e instanceof Error ? e.message : String(e) };
	}
}

/** One journal's rows, by sequence. */
export function rowsOf(
	store: SqliteStorage,
	id: string,
	scope = 'asset-splice'
): JournalRow[] {
	return inside(store)
		.db.prepare(
			'SELECT sequence, record FROM final_lifecycle_log WHERE scope=? AND channel_id=? ORDER BY sequence'
		)
		.all(scope, id) as JournalRow[];
}

/** Put back one journal's rows exactly as `rowsOf` gave them. */
export function restoreRows(
	store: SqliteStorage,
	id: string,
	rows: readonly JournalRow[],
	scope = 'asset-splice'
): void {
	const db = inside(store).db;
	db.transaction((): void => {
		db.prepare(
			'DELETE FROM final_lifecycle_log WHERE scope=? AND channel_id=?'
		).run(scope, id);
		const put = db.prepare(
			'INSERT INTO final_lifecycle_log (scope,channel_id,sequence,record) VALUES(?,?,?,?)'
		);
		for (const r of rows) put.run(scope, id, r.sequence, r.record);
	})();
}

/** The key one journal is encrypted under (the reader's derivation). */
export function journalKey(
	store: SqliteStorage,
	id: string,
	scope = 'asset-splice'
): Buffer {
	const s = inside(store);
	return hkdfKey(
		s.encryptionKey,
		'beignet-final-journal-v1/' + s.walletIdentity + '/' + scope + '/' + id
	);
}

export interface ICounts {
	decrypts: number;
	lookups: number;
}
export interface ICounter {
	/** The decrypts and lookups since the counter started or last took. */
	take(): ICounts;
}

/** The part of a sinon spy these counters read. */
interface ISpy {
	callCount: number;
	getCalls(): { args: unknown[]; thisValue: unknown }[];
}
/** The spy already on `name`, or a new one. */
function spyOn(target: object, name: 'decryptValue' | 'lifecycleEntry'): ISpy {
	const current = (target as Record<string, unknown>)[name] as {
		getCalls?: unknown;
	};
	if (typeof current.getCalls === 'function') return current as ISpy;
	return sinon.spy(target, name) as ISpy;
}

/**
 * Count one journal's decrypts (the encryption module's `decryptValue` with
 * the journal's key) and device lookups (`lifecycleEntry` of its slots by
 * the store's authority). `store` may be a getter, for a store reopened
 * while counting; the key and the authority are those at `take()`.
 */
export function counted(
	store: SqliteStorage | (() => SqliteStorage),
	id: string,
	scope = 'asset-splice'
): ICounter {
	const decrypts = spyOn(encryption, 'decryptValue');
	const lookups = spyOn(FinalOpeningAuthority.prototype, 'lifecycleEntry');
	let d = decrypts.callCount,
		l = lookups.callCount;
	return {
		take(): ICounts {
			const s = typeof store === 'function' ? store() : store;
			const key = journalKey(s, id, scope);
			const authority = inside(s).openingAuthority;
			const slots = scope + '/' + id + '/';
			const counts = {
				decrypts: decrypts
					.getCalls()
					.slice(d)
					.filter(
						(c): boolean =>
							Buffer.isBuffer(c.args[0]) && key.equals(c.args[0] as Buffer)
					).length,
				lookups: lookups
					.getCalls()
					.slice(l)
					.filter(
						(c): boolean =>
							c.thisValue === authority && String(c.args[0]).startsWith(slots)
					).length
			};
			d = decrypts.callCount;
			l = lookups.callCount;
			return counts;
		}
	};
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
