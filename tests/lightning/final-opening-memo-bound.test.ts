/**
 * #2187 Before Step 6, the memo PR (contract section 7 with v1.1): the
 * opening memo's bound, at most 8 verified openings per kind and store, least
 * recently used out, and its kinds kept apart (helpers/final-opening-memo.ts).
 *
 * - O3, nine gen 5 asset openings on one store, a1..a9 by id, built once:
 *   (a) (red at the base) after a1..a8, a1..a8 again make 0 full checks;
 *   (b) (red) after a1..a8: a1 (a hit), a9 (a full check that evicts a2),
 *   a1 (a hit), then a2 (a full check, equal to the oracle);
 *   (c) (guard, green at the base; control M6) `loadFinalOpenings()` twice:
 *   9 full checks the second time, the bound's cliff;
 *   (d) (pin, after the code; control B3) after a1..a8, a1's nonce cell
 *   rewritten under a new IV: a1's read checks in full and keeps a1 as the
 *   most recently used, so a9 evicts a2: a1 (1), a9 (1), a1 (0), a2 (1);
 *   (e) (pin; control B7, an eviction before the keep) after a1..a8, a5's
 *   nonce cell rewritten under a new IV: a5's full check replaces its own
 *   entry and evicts none, so a5 (1), a1 (0), a9 (1, evicts a2), a2 (1).
 * - O4 (guard; control M5): a gen 6 store with one asset and eight plain
 *   openings: read the asset one, then each plain one once, then the asset
 *   one again; that last read makes 0 full checks.
 *
 * The bound is 64 since #2187 Step 6d (2.1); the file sets it to 8 and
 * restores it after.
 *
 * The worlds take 15 to 21 s on a loaded machine, so the file sets 120 s
 * (v1.1 MUST-1). Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { scratch } from './helpers/channel-type-pairs';
import {
	assetOpenings,
	cellsOf,
	checksOf,
	memoWorld,
	newIv,
	readOutcome,
	rowOf,
	uncachedRead,
	writeCells,
	type Outcome
} from './helpers/final-opening-memo';
import {
	openingMemo,
	type SqliteStorage
} from '../../src/lightning/storage/sqlite-storage';

describe('The opening memo holds at most 8 openings per kind, least recently used out (#2187 Before Step 6, the memo PR, section 7 with v1.1: O3, O4)', function () {
	this.timeout(120000);
	const s = scratch('final-opening-memo-bound-');
	afterEach(() => sinon.restore());
	after(() => s.release());
	// #2187 Step 6d (2.1) raised the bound to 64; these cases pin the rule
	// at 8, so they set it and restore it.
	let held = 0;
	before(() => {
		held = openingMemo.held;
		openingMemo.held = 8;
	});
	after(() => {
		openingMemo.held = held;
	});

	describe('O3: nine gen 5 asset openings on one store, a1..a9 by id', function () {
		let store: SqliteStorage;
		let a: string[];
		before(() => {
			const w = assetOpenings(s, 9, 5);
			store = w.left.store;
			a = [...w.ids].sort();
		});
		const read = (id: string): void => {
			expect(store.loadFinalOpening(id), id.slice(0, 8)).to.not.equal(null);
		};

		it('O3 (a) (red at base). a1..a8 read twice: 0 full checks the second time', () => {
			a.slice(0, 8).forEach(read);
			expect(
				checksOf(store, (): void => a.slice(0, 8).forEach(read)),
				'the second pass'
			).to.deep.equal({ reads: 8, checks: 0 });
		});

		it('O3 (b) (red at base). after a1..a8: a1 (a hit), a9 (1, evicts a2), a1 (0), then a2 (1, equal to the oracle)', () => {
			a.slice(0, 8).forEach(read);
			let last: Outcome = { error: 'no read' };
			const counts = [a[0], a[8], a[0], a[1]].map(
				(id): number =>
					checksOf(store, (): void => {
						last = readOutcome(store, id);
					}).checks
			);
			expect(counts, 'a1, a9, a1, a2').to.deep.equal([0, 1, 0, 1]);
			expect(last, 'a2').to.have.property('value');
			expect(last, 'a2 equal to the oracle').to.deep.equal(
				uncachedRead(store, a[1])
			);
		});

		it('O3 (c) (guard; control M6). loadFinalOpenings() twice: 9 full checks the second time (the cliff)', () => {
			expect(store.loadFinalOpenings().length).to.equal(9);
			expect(
				checksOf(store, (): void => {
					expect(store.loadFinalOpenings().length).to.equal(9);
				}),
				'the second scan'
			).to.deep.equal({ reads: 9, checks: 9 });
		});

		it("O3 (d) (pin; control B3). after a1..a8, a1's nonce cell under a new IV: a1's full check keeps it as the most recently used, so a9 evicts a2: a1 (1), a9 (1), a1 (0), a2 (1)", () => {
			a.slice(0, 8).forEach(read);
			const cells = cellsOf(store, a[0])!;
			const outpoint = rowOf(store, a[0]).funding_outpoint;
			writeCells(store, a[0], {
				nonces: newIv(store, a[0], outpoint, cells)
			});
			try {
				expect(
					[a[0], a[8], a[0], a[1]].map(
						(id): number => checksOf(store, (): void => read(id)).checks
					),
					'a1, a9, a1, a2'
				).to.deep.equal([1, 1, 0, 1]);
			} finally {
				writeCells(store, a[0], cells);
			}
		});

		it("O3 (e) (pin; control B7). after a1..a8, a5's nonce cell under a new IV: a5's full check replaces its own entry and evicts none: a5 (1), a1 (0), a9 (1), a2 (1)", () => {
			a.slice(0, 8).forEach(read);
			const cells = cellsOf(store, a[4])!;
			const outpoint = rowOf(store, a[4]).funding_outpoint;
			writeCells(store, a[4], {
				nonces: newIv(store, a[4], outpoint, cells)
			});
			try {
				expect(
					[a[4], a[0], a[8], a[1]].map(
						(id): number => checksOf(store, (): void => read(id)).checks
					),
					'a5, a1, a9, a2'
				).to.deep.equal([1, 0, 1, 1]);
			} finally {
				writeCells(store, a[4], cells);
			}
		});
	});

	it('O4 (guard; control M5). kinds apart: a gen 6 store with one asset and eight plain openings: read the asset one, then each plain one once, then the asset one again; that last read makes 0 full checks', () => {
		const w = memoWorld(s, 6, 1, 8);
		const store = w.left.store;
		const asset = w.assetIds[0];
		expect(store.loadFinalOpening(asset), 'the asset opening').to.not.equal(
			null
		);
		for (const id of w.plainIds)
			expect(store.loadFinalOpening(id), id.slice(0, 8)).to.not.equal(null);
		expect(
			checksOf(store, (): void => {
				expect(store.loadFinalOpening(asset)).to.not.equal(null);
			}),
			'the asset opening after eight plain ones'
		).to.deep.equal({ reads: 1, checks: 0 });
	});
});
