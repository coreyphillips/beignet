/**
 * #2338: a splice lock read costs what is new in the channel's journal since
 * the last read, not the whole journal.
 *
 * The coordinator's reads of its own lock and import records (each lock's
 * `state()` and history, `currentLock()`'s two reads, an observation's
 * reads and the import check of a confirm) hold the records they read at the
 * journal's head and ask the journal only for the records after it. Every
 * read still verifies the journal as a full read does.
 *
 * Red on the base: L1 and L2 (every lock read there selects and parses the
 * whole journal). Guard, green there: L3 (each warm lock state equals the
 * lock built from a full read of the same rows, through appends, another
 * writer, a second coordinator, a truncated journal, a rewritten or deleted
 * lock row, a rolled back read and forged chains with no authority; a
 * tampered row is refused with the full read's text). Texts are literals.
 */
import { expect } from 'chai';
import fs from 'fs';
import os from 'os';
import path from 'path';
import sinon from 'sinon';
import { isDeepStrictEqual } from 'util';
import {
	AssetSpliceConfirmationCoordinator,
	type IAssetSpliceConfirmation,
	type IWalletSpliceLock
} from '../../src/lightning/channel/asset-splice-confirmation';
import {
	AssetSpliceLock,
	type IAssetSpliceAnchor,
	type IAssetSpliceLockEvent,
	type IAssetSpliceLockTerms
} from '../../src/lightning/channel/asset-splice-lock';
import { sha256 } from '../../src/lightning/crypto/provider';
import { encodeSpliceLockedMessage } from '../../src/lightning/message/splice';
import {
	loadAssetSpliceExitProofs,
	recordAssetSpliceFundingPhase
} from '../../src/lightning/storage/asset-splice-exit-proofs';
import { encryptValue } from '../../src/lightning/storage/encryption';
import type { IFinalJournalHead } from '../../src/lightning/storage/final-device-journal';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { setupAssetSpliceProofs } from './helpers/asset-splice-proof-release';
import {
	inside,
	journalKey,
	outcomeOf,
	restoreRows,
	rowsOf,
	uncachedRead,
	type Outcome
} from './helpers/final-journal-cache';
import { readCounter, type IReadCounts } from './helpers/journal-read-counts';

const counts = (selected: number, parsed: number): IReadCounts => ({
	selected,
	parsed
});

describe('Splice lock reads cost what is new in the journal (#2338)', function () {
	this.timeout(60000);
	let dir: string, f: ReturnType<typeof setupAssetSpliceProofs>;
	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asset-splice-lock-reads-'));
		f = setupAssetSpliceProofs(dir);
		f.fundOpening();
	});
	afterEach(() => {
		sinon.restore();
		for (const d of f.devices) if (inside(d.store).db.open) d.store.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	/** `count` records the coordinator never reads, of about `bytes` each. */
	function pad(store: SqliteStorage, count: number, bytes = 2048): void {
		let head: IFinalJournalHead = store.readAssetSpliceJournal(f.id);
		for (let i = 0; i < count; i++)
			head = store.appendAssetSpliceEvent(f.id, head, {
				kind: 'test-padding',
				n: i,
				blob: 'ab'.repeat(bytes / 2)
			});
	}

	interface IWorld {
		d: (typeof f.devices)[number];
		e: ReturnType<typeof f.evidence>;
		txid: string;
		peer: string;
	}
	/** The left device's store with one publishable candidate. */
	function world(): IWorld {
		const d = f.devices[0],
			e = f.evidence(0);
		f.retain(0);
		recordAssetSpliceFundingPhase(
			d.store,
			loadAssetSpliceExitProofs(d.store, f.id, e.finalDigest)!
		);
		return {
			d,
			e,
			txid: e.candidate.fundingTxid,
			peer: f.devices[1].party.binding.nodeId
		};
	}

	interface IHost {
		calls: string[];
		/** Runs inside each verify, with the call's context. */
		onVerify?: (ctx: IAssetSpliceConfirmation) => void;
		onConfirm?: (ctx: IAssetSpliceConfirmation) => void;
		locks: (IWalletSpliceLock | undefined)[];
	}
	function coordinator(
		store: SqliteStorage,
		host: IHost
	): AssetSpliceConfirmationCoordinator {
		const c = new AssetSpliceConfirmationCoordinator(
			store,
			{
				verifySpliceFunding: async (ctx): Promise<void> => {
					host.calls.push('verify');
					host.locks.push(ctx.currentLock());
					host.onVerify?.(ctx);
				},
				confirmSpliceFunding: async (ctx): Promise<void> => {
					host.calls.push('confirm');
					host.locks.push(ctx.currentLock());
					host.onConfirm?.(ctx);
				},
				retractSpliceFunding: async (ctx): Promise<void> => {
					host.calls.push('retract');
					host.locks.push(ctx.currentLock());
				}
			},
			() => {},
			() => {}
		);
		c.restore(f.id);
		return c;
	}
	const anchor =
		(txid: string, block = 'ba'.repeat(32), confirmations = 3) =>
		async (): Promise<IAssetSpliceAnchor> => ({
			txid,
			blockHash: block,
			confirmations
		});
	const lockWire = (txid: string): Buffer =>
		encodeSpliceLockedMessage({
			channelId: Buffer.from(f.id, 'hex'),
			fundingTxid: Buffer.from(txid, 'hex').reverse()
		});

	it('L1. a warm lock read selects and parses nothing, and after four appends only the last (red)', async () => {
		const { d, txid } = world();
		pad(d.store, 64);
		const host: IHost = { calls: [], locks: [] };
		const c = coordinator(d.store, host);
		c.status(f.id, txid);
		const n = readCounter(d.store);
		const each: IReadCounts[] = [];
		for (let i = 0; i < 3; i++) {
			c.status(f.id, txid);
			each.push(n.take());
		}
		expect(each, 'three warm reads').to.deep.equal([
			counts(0, 0),
			counts(0, 0),
			counts(0, 0)
		]);
		pad(d.store, 4);
		n.take();
		c.status(f.id, txid);
		// Only the last record is selected and parsed: each append's prior
		// read took in the one before it, and the read copies those.
		expect(n.take(), 'the read after four appends').to.deep.equal(counts(1, 1));
		c.status(f.id, txid);
		expect(n.take(), 'and the read after it').to.deep.equal(counts(0, 0));
		// currentLock() inside a verify: its two reads, warm.
		let inVerify: IReadCounts[] = [];
		host.onVerify = (ctx): void => {
			n.take();
			inVerify = [0, 1, 2].map((): IReadCounts => {
				ctx.currentLock();
				return n.take();
			});
		};
		await c.observe(f.id, txid, 4, anchor(txid), () => true);
		expect(host.calls).to.deep.equal(['verify']);
		expect(inVerify, 'currentLock() three times in a verify').to.deep.equal([
			counts(0, 0),
			counts(0, 0),
			counts(0, 0)
		]);
	});

	it('L2. an observation, a peer lock and a confirm parse only the records they append, whatever the journal holds (red)', async () => {
		const { d, txid, peer } = world();
		pad(d.store, 64);
		const host: IHost = { calls: [], locks: [] };
		const c = coordinator(d.store, host);
		c.status(f.id, txid);
		// The update ledger's own head (`assetSpliceUpdateHead`) is not a lock
		// read: it is kept out of the count by a stub that answers as it does
		// here, with no round in progress.
		const head = sinon
			.stub(d.store, 'assetSpliceUpdateHead')
			.callsFake(
				(): ReturnType<SqliteStorage['assetSpliceUpdateHead']> =>
					({}) as ReturnType<SqliteStorage['assetSpliceUpdateHead']>
			);
		const appends = sinon.spy(d.store, 'appendAssetSpliceEvent');
		const n = readCounter(d.store);
		/**
		 * What a step reads, with one status read after it that takes in every
		 * record the step appended: each appended record is selected and
		 * parsed once, and nothing else is.
		 */
		const spent = async (step: () => Promise<unknown>): Promise<string> => {
			const before = appends.callCount;
			n.take();
			await step();
			c.status(f.id, txid);
			const took = n.take();
			return `${appends.callCount - before} appended, ${
				took.selected
			} selected, ${took.parsed} parsed`;
		};
		// (a) An observation with no peer lock: verify, then our local lock.
		expect(
			await spent(() => c.observe(f.id, txid, 4, anchor(txid), () => true)),
			'(a) an observation'
		).to.equal('1 appended, 1 selected, 1 parsed');
		// (b) The peer's lock: adopt, confirm and the import.
		expect(
			await spent(() => c.receive(peer, lockWire(txid))),
			'(b) the peer lock, the adoption and the confirm'
		).to.equal('3 appended, 3 selected, 3 parsed');
		expect(host.calls).to.deep.equal(['verify', 'verify', 'confirm']);
		expect(c.status(f.id, txid)!.available).to.equal(true);
		// (c) A later observation of the same block: verify only.
		expect(
			await spent(() => c.observe(f.id, txid, 4, anchor(txid), () => true)),
			'(c) the next observation'
		).to.equal('0 appended, 0 selected, 0 parsed');
		expect(head.called).to.equal(true);
	});
	it('L3. through appends, other writers, a truncated, rewritten or forged journal and a rollback, each warm lock read equals the lock a full read builds', async () => {
		const { d, e, txid } = world();
		pad(d.store, 8);
		const host: IHost = { calls: [], locks: [] };
		const c = coordinator(d.store, host);
		const db = inside(d.store).db;
		const authority = inside(d.store).openingAuthority;
		const terms: IAssetSpliceLockTerms = {
			channelId: f.id,
			txid,
			outputIndex: e.candidate.outputIndex,
			finalDigest: e.finalDigest,
			minimumDepth: e.minimumDepth
		};
		const lockRecord = (event: Record<string, unknown>): object => ({
			kind: 'asset-splice-lock',
			event: { ...event, terms }
		});
		const stateText = (s: ReturnType<AssetSpliceLock['state']>): string =>
			`local ${+s.localLocked}, peer ${+s.peerLocked}, adopted ${+s.adopted}, reconcile ${+s.needsReconciliation}`;
		/** The lock built from a full read before the cache (the oracle). */
		const oracle = (): Outcome<string> =>
			outcomeOf((): string => {
				const locks = uncachedRead<{
					kind: string;
					event: IAssetSpliceLockEvent;
				}>(d.store, f.id)
					.records.filter(
						(v) => v.kind === 'asset-splice-lock' && v.event.terms.txid === txid
					)
					.map((v) => v.event);
				return stateText(
					new AssetSpliceLock(
						terms,
						{
							read: () => locks,
							append: (): void => {
								throw new Error('read only');
							}
						},
						async (): Promise<void> => {}
					).state()
				);
			});
		const warm = (): Outcome<string> =>
			outcomeOf((): string => {
				const { available: _available, ...state } = c.status(f.id, txid)!;
				return stateText(state);
			});
		const texts: string[] = [];
		/** The warm read and the oracle from the same rows, leaving the same rows. */
		const step = (label: string): void => {
			const start = rowsOf(d.store, f.id);
			const got = warm();
			const left = rowsOf(d.store, f.id);
			if (!isDeepStrictEqual(left, start)) restoreRows(d.store, f.id, start);
			const want = oracle();
			expect(got, label).to.deep.equal(want);
			expect(left, label + ': the rows left').to.deep.equal(
				rowsOf(d.store, f.id)
			);
			texts.push(label + ': ' + ('error' in got ? got.error : got.value));
		};
		const head = (): IFinalJournalHead => uncachedRead(d.store, f.id);
		/** The sequences that hold lock records. */
		const lockRows = (): number[] =>
			uncachedRead<{ kind: string }>(d.store, f.id)
				.records.map((r, i): number =>
					r.kind === 'asset-splice-lock' ? i + 1 : 0
				)
				.filter((s) => s > 0);
		/** Encrypted rows for `events` from `from`, chained to the row before. */
		const forge = (events: unknown[], from: number): string[] => {
			const key = journalKey(d.store, f.id);
			const rows = rowsOf(d.store, f.id);
			let previous =
				from === 1
					? sha256(Buffer.from('asset-splice/' + f.id)).toString('hex')
					: sha256(Buffer.from(rows[from - 2].record)).toString('hex');
			return events.map((event, i): string => {
				const encoded = encryptValue(
					key,
					JSON.stringify({ sequence: from + i, previous, event })
				);
				previous = sha256(Buffer.from(encoded)).toString('hex');
				return encoded;
			});
		};
		const put = (from: number, encoded: string[]): void => {
			const insert = db.prepare(
				"INSERT OR REPLACE INTO final_lifecycle_log (scope,channel_id,sequence,record) VALUES('asset-splice',?,?,?)"
			);
			encoded.forEach((r, i): void => {
				insert.run(f.id, from + i, r);
			});
		};
		const drop = (above: number): void => {
			db.prepare(
				"DELETE FROM final_lifecycle_log WHERE scope='asset-splice' AND channel_id=? AND sequence>?"
			).run(f.id, above);
		};

		step('the start');
		pad(d.store, 8);
		step('eight more records');
		await c.observe(f.id, txid, 4, anchor(txid), () => true);
		step('our local lock');
		// Another writer of the journal: a peer lock appended through the store.
		d.store.appendAssetSpliceEvent(f.id, head(), lockRecord({ kind: 'peer' }));
		step('a peer lock from another writer');
		// A second coordinator on the store observes another block: it writes
		// its own local lock, adopts, and confirms.
		const other = coordinator(d.store, { calls: [], locks: [] });
		await other.observe(
			f.id,
			txid,
			5,
			anchor(txid, 'bb'.repeat(32)),
			() => true
		);
		step('a second coordinator after another block');
		pad(d.store, 3);
		step('three more records');
		// The tail deleted: the device puts it back.
		drop(head().sequence - 3);
		step('the last three rows deleted');
		// A lock row rewritten with another lock row's bytes, then back.
		const locks = lockRows();
		const saved = rowsOf(d.store, f.id);
		const bytes = (s: number): string =>
			saved.find((r) => r.sequence === s)!.record;
		put(locks[1], [bytes(locks[0])]);
		step('a lock row rewritten');
		put(locks[1], [bytes(locks[1])]);
		step('the lock row back');
		db.prepare(
			"DELETE FROM final_lifecycle_log WHERE scope='asset-splice' AND channel_id=? AND sequence=?"
		).run(f.id, locks[0]);
		step('a lock row deleted');
		put(locks[0], [bytes(locks[0])]);
		step('the deleted lock row back');
		// A read rolled back after it put the tail back.
		drop(head().sequence - 2);
		outcomeOf(() =>
			db.transaction((): void => {
				warm();
				throw new Error('roll back');
			})()
		);
		step('a read rolled back');
		// With no authority: a forged continuation, a forged duplicate, and
		// the journal from the first lock row replaced by a forged chain that
		// leaves out the peer lock.
		inside(d.store).openingAuthority = null;
		step('no authority');
		const n = head().sequence;
		put(n + 1, forge([lockRecord({ kind: 'reconcile' })], n + 1));
		step('no authority, a forged reconcile');
		inside(d.store).openingAuthority = authority;
		step('the authority back, the forged row ahead');
		inside(d.store).openingAuthority = null;
		drop(n);
		step('no authority, the forged row gone');
		put(n + 1, forge([lockRecord({ kind: 'peer' })], n + 1));
		step('no authority, a forged second peer lock');
		drop(n);
		const all = uncachedRead<{ kind: string; event?: { kind: string } }>(
			d.store,
			f.id
		).records;
		const first = locks[0];
		const kept = all
			.slice(first - 1)
			.filter(
				(r) => !(r.kind === 'asset-splice-lock' && r.event?.kind === 'peer')
			);
		drop(first - 1);
		put(first, forge(kept, first));
		step('no authority, a forged chain without the peer lock');
		restoreRows(d.store, f.id, saved);
		step('no authority, the rows back');
		inside(d.store).openingAuthority = authority;
		step('the authority back');
		// A forged chain as long as the view's head, its peer lock a padding
		// record: the head's sequence is still there, its hash is not.
		inside(d.store).openingAuthority = null;
		const rows = rowsOf(d.store, f.id);
		const padded = uncachedRead<{ kind: string; event?: { kind: string } }>(
			d.store,
			f.id
		)
			.records.slice(first - 1)
			.map((r): unknown =>
				r.kind === 'asset-splice-lock' && r.event?.kind === 'peer'
					? { kind: 'test-padding', n: -1, blob: 'ab' }
					: r
			);
		put(first, forge(padded, first));
		step(
			'no authority, a forged chain as long, its peer lock a padding record'
		);
		restoreRows(d.store, f.id, rows);
		inside(d.store).openingAuthority = authority;
		step('the authority back again');
		expect(texts).to.deep.equal([
			'the start: local 0, peer 0, adopted 0, reconcile 0',
			'eight more records: local 0, peer 0, adopted 0, reconcile 0',
			'our local lock: local 1, peer 0, adopted 0, reconcile 0',
			'a peer lock from another writer: local 1, peer 1, adopted 0, reconcile 0',
			'a second coordinator after another block: local 1, peer 1, adopted 1, reconcile 0',
			'three more records: local 1, peer 1, adopted 1, reconcile 0',
			'the last three rows deleted: local 1, peer 1, adopted 1, reconcile 0',
			'a lock row rewritten: Final journal differs from the original device',
			'the lock row back: local 1, peer 1, adopted 1, reconcile 0',
			'a lock row deleted: Final journal has missing records',
			'the deleted lock row back: local 1, peer 1, adopted 1, reconcile 0',
			'a read rolled back: local 1, peer 1, adopted 1, reconcile 0',
			'no authority: local 1, peer 1, adopted 1, reconcile 0',
			'no authority, a forged reconcile: local 1, peer 1, adopted 1, reconcile 1',
			'the authority back, the forged row ahead: Final journal differs from the original device',
			'no authority, the forged row gone: local 1, peer 1, adopted 1, reconcile 0',
			'no authority, a forged second peer lock: Duplicate peer splice lock',
			'no authority, a forged chain without the peer lock: Invalid splice adoption',
			'no authority, the rows back: local 1, peer 1, adopted 1, reconcile 0',
			'the authority back: local 1, peer 1, adopted 1, reconcile 0',
			'no authority, a forged chain as long, its peer lock a padding record: Invalid splice adoption',
			'the authority back again: local 1, peer 1, adopted 1, reconcile 0'
		]);
	});
});
