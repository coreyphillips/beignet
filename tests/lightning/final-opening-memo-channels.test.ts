/**
 * #2187 Before Step 6, the memo PR (contract section 7 with v1.1): the
 * opening memo keeps each channel's last fully verified opening per kind, so
 * reads that alternate between openings of one kind stop checking in full,
 * and every read still equals the store's read with the memo emptied
 * (helpers/final-opening-memo.ts).
 *
 * - O1 (red at the base): two gen 5 asset openings, after one read of each:
 *   a, b, a, b, a, b make 0 full checks, and `loadFinalDaemonOpenings()`
 *   twice makes 0 the second time.
 * - O2 (red): O1 for two gen 6 plain openings.
 * - O6 (guard, green at the base; controls M1, M2, M7, M8): each way of
 *   section 3, once, on a warm opening of each kind: the real nonce write,
 *   the nonce cell under a new IV, a bad signature and a changed index (each
 *   on two reads), the record cell swapped, a write rolled back after a read,
 *   two backups to one file, and a raw delete with the row put back. Every
 *   read equals the oracle. Values and texts only.
 * - O7 (red): a restart. The open's scan checks each opening in full, so the
 *   first caller read of each makes 0 full checks and equals the read before
 *   close.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import path from 'path';
import sinon from 'sinon';
import { plainTypePair, scratch } from './helpers/channel-type-pairs';
import {
	assetOpenings,
	badSigning,
	cellsOf,
	checksOf,
	deleteRow,
	fullCheckCalls,
	fullChecks,
	insertRow,
	inside,
	memoWorld,
	movedIndex,
	newIv,
	plainOpenings,
	readOutcome,
	rowOf,
	uncachedRead,
	writeCells,
	type Outcome
} from './helpers/final-opening-memo';
import type { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';

/** O1 and O2: after one read of each, alternate, then scan twice. */
function alternate(store: SqliteStorage, a: string, b: string): void {
	for (const id of [a, b])
		expect(store.loadFinalOpening(id), 'the first read').to.not.equal(null);
	expect(
		checksOf(store, (): void => {
			for (const id of [a, b, a, b, a, b])
				expect(store.loadFinalOpening(id)).to.not.equal(null);
		}),
		'a, b, a, b, a, b'
	).to.deep.equal({ reads: 6, checks: 0 });
	const first = store.loadFinalDaemonOpenings().length;
	const daemon = fullChecks(store);
	expect(store.loadFinalDaemonOpenings().length, 'openings listed').to.equal(
		first
	);
	expect(
		daemon.take().checks,
		'full checks of the second loadFinalDaemonOpenings()'
	).to.equal(0);
	for (const id of [a, b])
		expect(readOutcome(store, id), 'equal to the oracle').to.deep.equal(
			uncachedRead(store, id)
		);
}

describe('The opening memo keeps a verified opening per channel and kind (#2187 Before Step 6, the memo PR, section 7 with v1.1: O1, O2, O6, O7)', function () {
	this.timeout(60000);
	const s = scratch('final-opening-memo-channels-');
	afterEach(() => {
		sinon.restore();
		s.release();
	});

	it('O1 (red at base). two gen 5 asset openings, after one read of each: a, b, a, b, a, b make 0 full checks; loadFinalDaemonOpenings() twice makes 0 the second time', () => {
		const w = assetOpenings(s, 2, 5);
		alternate(w.left.store, w.ids[0], w.ids[1]);
	});

	it('O2 (red at base). O1 for two gen 6 plain openings', () => {
		const p = plainTypePair(s, 0, 6);
		const [b] = plainOpenings(p.stores, p.sides, 2, 1);
		alternate(p.stores[0], p.id, b);
	});

	it('O6 (guard; controls M1, M2, M7, M8). each way of section 3, once, on a warm opening of each kind (gen 6, one asset and one plain opening): every read equals the oracle', async () => {
		const w = memoWorld(s, 6, 1, 1);
		const store = w.left.store;
		const ids = [w.assetIds[0], w.plainIds[0]];
		const backup = path.join(s.dir(), 'backup');
		for (const [n, id] of ids.entries()) {
			const kind = n ? 'plain' : 'asset';
			const other = ids[1 - n];
			const outpoint = rowOf(store, id).funding_outpoint;
			// Each read of `id`, `times` in a row, equals the oracle; the last outcome.
			const same = (label: string, times = 1): Outcome => {
				let got: Outcome = { error: 'no read' };
				for (let k = 1; k <= times; k++) {
					got = readOutcome(store, id);
					expect(got, `${kind}: ${label}, read ${k}`).to.deep.equal(
						uncachedRead(store, id)
					);
				}
				return got;
			};
			expect(same('warm', 2), kind).to.have.property('value');
			const original = cellsOf(store, id)!;

			// The real nonce write.
			store.renewFinalReestablishNonce(id, w.root);
			const cells = cellsOf(store, id)!;
			expect(cells.nonces, `${kind}: the nonce cell written`).to.not.equal(
				original.nonces
			);
			const renewed = same('after the real nonce write', 2);

			// The nonce cell rewritten with the same plaintext under a new IV.
			writeCells(store, id, { nonces: newIv(store, id, outpoint, cells) });
			expect(
				same('the nonce cell under a new IV', 2),
				`${kind}: the same record`
			).to.deep.equal(renewed);

			// A bad signature, on two reads.
			writeCells(store, id, {
				nonces: badSigning(store, id, outpoint, cells)
			});
			expect(same('a bad signature', 2), kind).to.deep.equal({
				error: 'Invalid opening commitment funding signature'
			});
			writeCells(store, id, cells);
			expect(same('restored'), kind).to.deep.equal(renewed);

			// The key index changed, on two reads.
			const index = store.loadChannelKeyIndex(id)!;
			writeCells(store, id, {
				index: movedIndex(store, cells.index, index, 1)
			});
			expect(store.loadChannelKeyIndex(id), `${kind}: the live index`).to.equal(
				index + 1
			);
			expect(same('the index changed', 2), kind).to.deep.equal({
				error: 'Invalid stored opening session'
			});
			writeCells(store, id, cells);
			expect(same('restored'), kind).to.deep.equal(renewed);

			// The record cell swapped with the other opening's: the decrypt error, on two reads.
			writeCells(store, id, { record: cellsOf(store, other)!.record });
			expect(same('the record cell swapped', 2), kind).to.deep.equal({
				error: 'Unsupported state or unable to authenticate data'
			});
			writeCells(store, id, cells);
			expect(same('restored'), kind).to.deep.equal(renewed);

			// A write rolled back after a read of it.
			const db = inside(store).db;
			expect((): void =>
				db.transaction((): void => {
					writeCells(store, id, {
						nonces: newIv(store, id, outpoint, cells)
					});
					expect(readOutcome(store, id), kind).to.deep.equal(renewed);
					throw new Error('roll back');
				})()
			).to.throw('roll back');
			expect(cellsOf(store, id), `${kind}: rolled back`).to.deep.equal(cells);
			expect(same('after a rolled-back write', 2), kind).to.deep.equal(renewed);

			// Two backups to one file.
			await store.backup(backup);
			await store.backup(backup);
			expect(same('after two backups', 2), kind).to.deep.equal(renewed);

			// A raw delete, then the row put back byte for byte.
			const row = rowOf(store, id);
			deleteRow(store, id);
			expect(same('deleted', 2), kind).to.deep.equal({ value: null });
			insertRow(store, row);
			expect(same('put back', 2), kind).to.deep.equal(renewed);
		}
	});

	it('O7 (red at base). a restart: the open checks each opening in full, so the first caller read of each makes 0 full checks and equals the read before close', () => {
		const w = assetOpenings(s, 2, 5);
		const ids = [...w.ids].sort();
		const before = ids.map((id): unknown => w.left.store.loadFinalOpening(id));
		const calls = fullCheckCalls();
		const store = w.restart();
		const opened = fullCheckCalls() - calls;
		const firsts = ids.map((id, i): unknown =>
			checksOf(store, (): void => {
				expect(
					store.loadFinalOpening(id),
					'equal to before close'
				).to.deep.equal(before[i]);
			})
		);
		expect(firsts, 'the first caller read of each').to.deep.equal([
			{ reads: 1, checks: 0 },
			{ reads: 1, checks: 0 }
		]);
		expect(opened, "the open's full checks, one an opening").to.equal(2);
	});
});
