/**
 * #2187 Before Step 6, the memo PR (contract section 7 with v1.1): O5, the
 * opening memo's equivalence with the store's read with the memo emptied
 * (helpers/final-opening-memo.ts), over a gen 6 store with two asset and two
 * plain openings.
 *
 * Each seed takes 60 steps from a shuffled cycle of all ten kinds, so every
 * kind runs six times a seed (v1.1 NIT-4): a read; a scan
 * (`loadFinalOpenings`, compared with the scan with the memo emptied); a
 * nonce cell rewritten with the same plaintext under a new IV; a record or
 * nonce cell swapped with another opening's; a cell set to `damaged`; one
 * signature byte flipped and encrypted again; the key index moved raw or put
 * back; a raw transaction that writes a nonce cell, reads it and throws; a
 * real nonce write (`renewFinalReestablishNonce`); and an opening's cells
 * restored from any valid pair it had. A step that throws is caught. After
 * each step, the touched opening and one other read the same value or text
 * as the oracle.
 *
 * Guard, green at the base; controls M1, M7 and M8. A seed with its world
 * takes about 10 s, more on a loaded machine, so the file sets 120 s (v1.1
 * MUST-1). Mutants
 * are listed in the worker's mutants log (the worker's mutants-<head>.log
 * names each).
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { isDeepStrictEqual } from 'util';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import {
	badSigning,
	cellsOf,
	fullChecks,
	inside,
	memoWorld,
	movedIndex,
	newIv,
	outcomeOf,
	readOutcome,
	rng,
	rowOf,
	uncached,
	uncachedRead,
	writeCells,
	type ICells,
	type Outcome
} from './helpers/final-opening-memo';

const KINDS = [
	'read',
	'scan',
	'reiv',
	'swap',
	'damage',
	'badsig',
	'index',
	'rollback',
	'renew',
	'restore'
] as const;
type Kind = (typeof KINDS)[number];
const STEPS = 60;

function shuffled<T>(xs: readonly T[], r: () => number): T[] {
	const out = [...xs];
	for (let i = out.length - 1; i > 0; i--) {
		const j = Math.floor(r() * (i + 1));
		[out[i], out[j]] = [out[j], out[i]];
	}
	return out;
}

function equivalence(s: Scratch, seed: number): void {
	const w = memoWorld(s, 6, 2, 2);
	const store = w.left.store;
	const ids = [...w.assetIds, ...w.plainIds];
	const r = rng(seed);
	const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)];
	const outpoint = new Map(
		ids.map((id): [string, string] => [id, rowOf(store, id).funding_outpoint])
	);
	const original = new Map(
		ids.map((id): [string, ICells] => [id, cellsOf(store, id)!])
	);
	const index = new Map(
		ids.map((id): [string, number] => [id, store.loadChannelKeyIndex(id)!])
	);
	// Every valid pair of cells each opening had, its latest last.
	const valid = new Map(
		ids.map((id): [string, ICells[]] => [id, [original.get(id)!]])
	);
	const latest = (id: string): ICells =>
		valid.get(id)![valid.get(id)!.length - 1];
	const counter = fullChecks(store);
	const ran = new Map<Kind, number>();
	const diffs: string[] = [];
	let comparisons = 0,
		warm = 0;
	const compare = (label: string, got: Outcome, want: Outcome): void => {
		comparisons++;
		if (!isDeepStrictEqual(got, want))
			diffs.push(
				`${label}: ${JSON.stringify(got).slice(
					0,
					120
				)} against ${JSON.stringify(want).slice(0, 120)}`
			);
	};
	const compareRead = (id: string, label: string): void => {
		counter.take();
		const got = readOutcome(store, id);
		if (counter.take().checks === 0 && 'value' in got && got.value !== null)
			warm++;
		compare(label, got, uncachedRead(store, id));
	};
	let cycle: Kind[] = [];
	for (let n = 0; n < STEPS; n++) {
		if (!cycle.length) cycle = shuffled(KINDS, r);
		const kind = cycle.pop()!;
		ran.set(kind, (ran.get(kind) ?? 0) + 1);
		const id = pick(ids);
		const other = pick(ids.filter((x): boolean => x !== id));
		const at = outpoint.get(id)!;
		const label = `seed ${seed} step ${n} ${kind} ${id.slice(0, 8)}`;
		try {
			switch (kind) {
				case 'read':
					inside(store).finalOpeningRecord(id);
					break;
				case 'scan':
					compare(
						label + ' scan',
						outcomeOf((): unknown => store.loadFinalOpenings()),
						uncached(store, (): unknown => store.loadFinalOpenings())
					);
					break;
				case 'reiv': {
					const cells = {
						...latest(id),
						nonces: newIv(store, id, at, latest(id))
					};
					writeCells(store, id, { nonces: cells.nonces });
					valid.get(id)!.push(cells);
					break;
				}
				case 'swap': {
					const cell = r() < 0.5 ? 'record' : 'nonces';
					writeCells(store, id, { [cell]: cellsOf(store, other)![cell] });
					break;
				}
				case 'damage':
					writeCells(store, id, {
						[r() < 0.5 ? 'record' : 'nonces']: 'damaged'
					});
					break;
				case 'badsig':
					writeCells(store, id, {
						nonces: badSigning(store, id, at, latest(id))
					});
					break;
				case 'index':
					writeCells(store, id, {
						index:
							r() < 0.5
								? original.get(id)!.index
								: movedIndex(
										store,
										original.get(id)!.index,
										index.get(id)!,
										1 + Math.floor(r() * 3)
								  )
					});
					break;
				case 'rollback': {
					const db = inside(store).db;
					const both = r() < 0.5;
					db.transaction((): void => {
						writeCells(store, id, {
							record: latest(id).record,
							nonces: newIv(store, id, at, latest(id))
						});
						try {
							inside(store).finalOpeningRecord(id);
						} catch {
							// Compared after the rollback.
						}
						if (both)
							try {
								inside(store).finalOpeningRecord(other);
							} catch {
								// Compared after the rollback.
							}
						throw new Error('roll back');
					})();
					break;
				}
				case 'renew':
					store.renewFinalReestablishNonce(id, w.root);
					valid
						.get(id)!
						.push({ ...cellsOf(store, id)!, index: original.get(id)!.index });
					break;
				case 'restore': {
					const pair = r() < 0.5 ? latest(id) : pick(valid.get(id)!);
					writeCells(store, id, {
						record: pair.record,
						nonces: pair.nonces,
						index: original.get(id)!.index
					});
					break;
				}
			}
		} catch {
			// A step that throws is caught; the reads below compare its effect.
		}
		compareRead(id, label);
		compareRead(other, `${label}, other ${other.slice(0, 8)}`);
	}
	expect(diffs, 'differences from the oracle').to.deep.equal([]);
	for (const kind of KINDS)
		expect(ran.get(kind), `${kind} steps`).to.be.at.least(6);
	expect(comparisons, 'comparisons').to.be.at.least(2 * STEPS);
	expect(warm, 'warm reads (no full check, a value)').to.be.greaterThan(0);
}

describe('Every opening read equals the read with the memo emptied (#2187 Before Step 6, the memo PR, section 7 with v1.1: O5)', function () {
	this.timeout(120000);
	const s = scratch('final-opening-memo-equivalence-');
	afterEach(() => {
		sinon.restore();
		s.release();
	});

	for (const seed of [1, 2, 3])
		it(`O5, seed ${seed} (guard; controls M1, M7, M8). 60 steps from a shuffled cycle of all ten kinds over two asset and two plain gen 6 openings: the touched opening and one other read as the oracle after each`, () => {
			equivalence(s, seed);
		});
});
