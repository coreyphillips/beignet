/**
 * Issue #2383: a confirmed conversion candidate is not looked up at every
 * block once something buries it 6 deep: a close of its channel, or another
 * unspent funding of the channel above it (a later conversion's, which
 * spends it). Its output must be spent, so the live funding is always
 * proved, and its last lookup must have found it in its block on tips each
 * known to build on the last, so a replacement chain or a start has it
 * looked up once more. A confirm import still owed keeps the lookups. A
 * header or merkle read the server answers with an error is no answer: the
 * next observation asks again and nothing is reported. A wrong branch still
 * is reported.
 *
 * The world: a pair that converted (both sides confirmed), one side's
 * manager under a real chain watcher over `TwoExitBackend`, whose inclusion
 * lookup is the engine's own `ElectrumBackend.getAssetSpliceInclusion` over
 * the run's headers. The watcher reads the candidate's output unspent, or
 * spent by a close or by the later conversion, as each case sets it.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import {
	ChainWatcher,
	computeScriptHash,
	SPLICE_CONFLICT_DEPTH
} from '../../src/lightning/chain/chain-watcher';
import type { IAssetSpliceAnchor } from '../../src/lightning/channel/asset-splice-lock';
import { scratch } from './helpers/channel-type-pairs';
import {
	adoptBoth,
	adopted,
	callsOf,
	confirmedRows,
	convertAgain,
	DIRECTION,
	LOCK_TEXTS,
	lockBoth,
	lockedSent,
	lockKinds,
	lockRun,
	lockSide,
	PAIRS,
	reportsOf,
	retractsOf,
	settleLong,
	type ILockRun
} from './helpers/conversion-lock';
import {
	candidateTx,
	electrumOver,
	TwoExitBackend,
	type IElectrumFaults
} from './helpers/conversion-two-exits';

const HEADER = 'Asset splice header unavailable';
const PROOF = 'Asset splice transaction proof unavailable';
const WRONG_BRANCH =
	'Asset splice transaction proof differs from the funding block';

/** A funding output the watcher reads: its transaction and output index. */
interface IFunding {
	txid: string;
	index: number;
	tx: Transaction;
}

const fundingOf = (r: ILockRun): IFunding => ({
	txid: r.cand,
	index: r.candIndex,
	tx: candidateTx(r)
});
const outOf = (f: IFunding): Transaction['outs'][number] => f.tx.outs[f.index];
const scriptHashOf = (f: IFunding): string =>
	computeScriptHash(Buffer.from(outOf(f).script));

/** A force close: a commitment-like spend of `f`'s output. */
function closeOf(f: IFunding): Transaction {
	const close = new Transaction();
	close.version = 2;
	close.addInput(Buffer.from(f.txid, 'hex').reverse(), f.index);
	close.addOutput(Buffer.from(outOf(f).script), outOf(f).value - 1000);
	return close;
}

interface IWorld {
	r: ILockRun;
	i: 0 | 1;
	watcher: ChainWatcher;
	backend: TwoExitBackend;
	faults: IElectrumFaults;
	/** Each lookup's txid, in order, and what it came to. */
	lookups: string[];
	outcomes: string[];
	/** The watcher's 'error' messages. */
	errors: string[];
	tip(): number;
	/**
	 * One block at `height` (default the next), told as built on the last
	 * one when it is taller unless `linked` says; the txids looked up during
	 * it, sorted.
	 */
	block(options?: { height?: number; linked?: boolean }): Promise<string[]>;
	/** The watcher reads `f` unspent at `height`. */
	unspent(f: IFunding, height: number): void;
	/** The watcher reads `f` at `height`, spent by `by` at its height. */
	spentBy(f: IFunding, height: number, by: Transaction, at: number): void;
	/** The watcher reads `f` in no history and no coin. */
	absent(f: IFunding): void;
	watch(f: IFunding): Promise<void>;
	settle(): Promise<void>;
	stop(): void;
}

/** Side i's manager under a chain watcher at the run's tip. */
async function world(r: ILockRun, i: 0 | 1): Promise<IWorld> {
	const backend = new TwoExitBackend();
	const faults: IElectrumFaults = { headers: 0, proofs: 0 };
	const electrum = electrumOver(r.chain, faults);
	const lookups: string[] = [];
	const outcomes: string[] = [];
	backend.getAssetSpliceInclusion = async (
		txid,
		height,
		recovery
	): Promise<IAssetSpliceAnchor> => {
		lookups.push(txid);
		try {
			const anchor = await electrum.getAssetSpliceInclusion(
				txid,
				height,
				recovery
			);
			outcomes.push('ok');
			return anchor;
		} catch (e) {
			outcomes.push('throws: ' + (e as Error).message);
			throw e;
		}
	};
	const watcher = new ChainWatcher({
		backend,
		channelManager: r.p.managers[i],
		missingDebounceMs: 0
	} as never);
	const errors: string[] = [];
	watcher.on('error', (e: Error): void => {
		errors.push(e.message);
	});
	await watcher.start();
	let tip = r.chain.tipHeight;
	backend.newBlock(tip);
	const settle = async (): Promise<void> => {
		for (let n = 0; n < 3; n++) {
			for (let k = 0; k < 20; k++)
				await new Promise<void>((done): void => {
					setImmediate(done);
				});
			await settleLong(r.p);
		}
	};
	await settle();
	return {
		r,
		i,
		watcher,
		backend,
		faults,
		lookups,
		outcomes,
		errors,
		tip: (): number => tip,
		block: async (options = {}): Promise<string[]> => {
			const before = lookups.length;
			const next = options.height ?? tip + 1;
			r.chain.extend(next);
			const linked = options.linked ?? next > tip;
			tip = next;
			backend.newBlock(tip, linked);
			await settle();
			return lookups.slice(before).sort();
		},
		unspent: (f, height): void => {
			const sh = scriptHashOf(f);
			backend.setTransaction(f.tx);
			backend.setHistory(sh, [{ txid: f.txid, height }]);
			backend.coins.set(sh, [
				{ txid: f.txid, outputIndex: f.index, valueSat: outOf(f).value, height }
			]);
		},
		spentBy: (f, height, by, at): void => {
			const sh = scriptHashOf(f);
			backend.setTransaction(f.tx);
			backend.setTransaction(by);
			backend.setHistory(sh, [
				{ txid: f.txid, height },
				{ txid: by.getId(), height: at }
			]);
			backend.coins.set(sh, []);
		},
		absent: (f): void => {
			const sh = scriptHashOf(f);
			backend.setHistory(sh, []);
			backend.coins.set(sh, []);
		},
		watch: async (f): Promise<void> => {
			await watcher.watchFinalFundingOutput(
				r.p.channelId,
				f.txid,
				f.index,
				1,
				Buffer.from(outOf(f).script),
				outOf(f).value,
				true
			);
			await settle();
		},
		settle,
		stop: (): void => watcher.stop()
	};
}

/** The reports of side i whose text names a failed inclusion read. */
const readReports = (r: ILockRun, i: 0 | 1): string[] =>
	r.p.errors[i].filter((e) => e.includes(HEADER) || e.includes(PROOF));

/** A converted pair with side G watching its candidate, unspent. */
async function convertedWorld(
	s: ReturnType<typeof scratch>,
	kind: (typeof PAIRS)[number]
): Promise<{ r: ILockRun; w: IWorld; c: IFunding }> {
	const r = await lockRun(s, kind);
	await adoptBoth(r);
	const w = await world(r, r.G);
	const c = fundingOf(r);
	w.unspent(c, r.height);
	await w.watch(c);
	return { r, w, c };
}

/**
 * Force close `c` in the next block, then mine until the close is one
 * block short of 6 deep, each block looking `c` up: returns the close's
 * height.
 */
async function closeBelowDepth(w: IWorld, c: IFunding): Promise<number> {
	const at = w.tip() + 1;
	w.spentBy(c, w.r.height, closeOf(c), at);
	expect(await w.block(), 'the close mined').to.deep.equal([c.txid]);
	for (let depth = 2; depth < SPLICE_CONFLICT_DEPTH; depth++)
		expect(await w.block(), 'the close ' + depth + ' deep').to.deep.equal([
			c.txid
		]);
	return at;
}

describe('Asset conversion re-proof stop (#2383)', function () {
	this.timeout(180000);
	const s = scratch('conversion-reproof-stop-');
	after(() => s.release());

	for (const kind of PAIRS) {
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it('T1. a converted channel force closed is looked up at each block while its close is below 6 deep, not from 6 deep on, and nothing is reported', async () => {
				const { r, w, c } = await convertedWorld(s, kind);
				try {
					expect(await w.block(), 'the live funding').to.deep.equal([c.txid]);
					await closeBelowDepth(w, c);
					for (let n = 0; n < 4; n++)
						expect(await w.block(), 'at ' + w.tip()).to.deep.equal([]);
					expect(w.errors).to.deep.equal([]);
					expect(readReports(r, r.G)).to.deep.equal([]);
					expect(retractsOf(r, r.G)).to.deep.equal([]);
				} finally {
					w.stop();
				}
			});

			it('T6. a header read and a merkle read answered with an error in a re-proof are asked again at the next block, reported nowhere, and the next lookup proves the candidate', async () => {
				const { r, w, c } = await convertedWorld(s, kind);
				try {
					expect(await w.block()).to.deep.equal([c.txid]);
					const mark = w.outcomes.length;
					w.faults.headers = 1;
					expect(await w.block(), 'the failed header read').to.deep.equal([
						c.txid
					]);
					w.faults.proofs = 1;
					expect(await w.block(), 'the failed merkle read').to.deep.equal([
						c.txid
					]);
					expect(await w.block(), 'the next block').to.deep.equal([c.txid]);
					expect(w.outcomes.slice(mark)).to.deep.equal([
						'throws: ' + HEADER,
						'throws: ' + PROOF,
						'ok'
					]);
					expect(readReports(r, r.G), 'at the manager').to.deep.equal([]);
					expect(w.errors, 'at the watcher').to.deep.equal([]);
					expect(reportsOf(r, r.G, LOCK_TEXTS.leftChain)).to.deep.equal([]);
					expect(retractsOf(r, r.G)).to.deep.equal([]);
				} finally {
					w.stop();
				}
			});
		});
	}

	describe('plain parent (to-asset)', () => {
		it('T2. a confirm import still owed past the depth keeps the lookups, each asking it again, and once the host answers they stop', async () => {
			const r = await lockRun(s, 'plain');
			const i = r.G;
			let refuse = true;
			r.p.hosts[i].lockConfirm = (): void => {
				if (refuse) throw new Error('Asset proofs are not ready to import');
			};
			await lockBoth(r);
			expect(adopted(r, i), 'fixture: adopted').to.equal(true);
			expect(
				confirmedRows(r, i).filter((x) => x.digest === r.digest),
				'fixture: the confirm is owed'
			).to.deep.equal([]);
			const w = await world(r, i);
			const c = fundingOf(r);
			w.unspent(c, r.height);
			await w.watch(c);
			try {
				await closeBelowDepth(w, c);
				for (let n = 0; n < 2; n++) {
					const asked = callsOf(r, i, 'confirmConversionFunding').length;
					expect(await w.block(), 'at depth, the import owed').to.deep.equal([
						c.txid
					]);
					expect(
						callsOf(r, i, 'confirmConversionFunding').length - asked,
						'asked again'
					).to.equal(1);
				}
				refuse = false;
				expect(await w.block(), 'the answered ask').to.deep.equal([c.txid]);
				expect(
					confirmedRows(r, i).filter((x) => x.digest === r.digest)
				).to.have.length(1);
				for (let n = 0; n < 2; n++)
					expect(await w.block(), 'confirmed, at depth').to.deep.equal([]);
			} finally {
				w.stop();
			}
		});

		it('T3. converted and converted back: the first candidate is not looked up once the later conversion that spends it is 6 deep, and the later one, the live funding, still is', async () => {
			const r = await lockRun(s, 'plain');
			await adoptBoth(r);
			const { r2 } = await convertAgain(r, ' 2383');
			await adoptBoth(r2);
			const w = await world(r, r.G);
			const c1 = fundingOf(r);
			const c2 = fundingOf(r2);
			w.spentBy(c1, r.height, c2.tx, r2.height);
			w.unspent(c2, r2.height);
			await w.watch(c1);
			await w.watch(c2);
			try {
				const both = [c1.txid, c2.txid].sort();
				let below = 0;
				for (
					let depth = w.tip() + 1 - r2.height + 1;
					depth < SPLICE_CONFLICT_DEPTH;
					depth++, below++
				)
					expect(
						await w.block(),
						'the later conversion ' + depth + ' deep'
					).to.deep.equal(both);
				expect(below, 'fixture: blocks below the depth').to.be.greaterThan(0);
				for (let n = 0; n < 3; n++)
					expect(await w.block(), 'at ' + w.tip()).to.deep.equal([c2.txid]);
				expect(w.errors).to.deep.equal([]);
				expect(readReports(r, r.G)).to.deep.equal([]);
			} finally {
				w.stop();
			}
		});

		it('T4. after a restart, a candidate whose close is 6 deep is looked up once, at its first observation, and not again', async () => {
			const { r, w, c } = await convertedWorld(s, 'plain');
			const i = r.G;
			let at = 0;
			try {
				at = await closeBelowDepth(w, c);
				expect(await w.block(), 'settled').to.deep.equal([]);
			} finally {
				w.stop();
			}
			await r.p.restart(i);
			r.p.managers[i].handleNewBlock(r.chain.tipHeight);
			r.p.managers[i].restoreFinalOpeningBroadcasts();
			await settleLong(r.p);
			const again = await world(r, i);
			try {
				again.spentBy(c, r.height, closeOf(c), at);
				await again.watch(c);
				expect(again.lookups, 'the first observation').to.deep.equal([c.txid]);
				for (let n = 0; n < 3; n++)
					expect(await again.block(), 'at ' + again.tip()).to.deep.equal([]);
				expect(again.errors).to.deep.equal([]);
			} finally {
				again.stop();
			}
		});

		it('T5a. a replacement chain that mines the candidate again at its height, its close still 6 deep, has it looked up once and retracted, then not again', async () => {
			const { r, w, c } = await convertedWorld(s, 'plain');
			try {
				await closeBelowDepth(w, c);
				expect(await w.block(), 'settled').to.deep.equal([]);
				const before = r.chain.hashAt(r.height);
				r.chain.remine(r.height);
				expect(await w.block({ height: w.tip(), linked: false })).to.deep.equal(
					[c.txid]
				);
				expect(
					retractsOf(r, r.G).map(
						(x) => (x.args[0] as { blockHash: string }).blockHash
					)
				).to.deep.equal([before]);
				for (let n = 0; n < 2; n++)
					expect(await w.block(), 'reconciled').to.deep.equal([]);
			} finally {
				w.stop();
			}
		});

		it('T5b. a replacement chain that keeps the candidate in its block has it looked up once, retracting nothing, then not again', async () => {
			const { r, w, c } = await convertedWorld(s, 'plain');
			try {
				await closeBelowDepth(w, c);
				expect(await w.block(), 'settled').to.deep.equal([]);
				r.chain.remine(w.tip());
				expect(
					await w.block({ height: w.tip(), linked: false }),
					'the replaced tip'
				).to.deep.equal([c.txid]);
				expect(await w.block(), 'built on it').to.deep.equal([]);
				expect(retractsOf(r, r.G)).to.deep.equal([]);
			} finally {
				w.stop();
			}
		});

		it('T5c. a close a replacement chain takes back resumes the lookups at every block', async () => {
			const { r, w, c } = await convertedWorld(s, 'plain');
			try {
				await closeBelowDepth(w, c);
				expect(await w.block(), 'settled').to.deep.equal([]);
				w.unspent(c, r.height);
				expect(
					await w.block({ height: w.tip() + 1, linked: false }),
					'the replacement'
				).to.deep.equal([c.txid]);
				for (let n = 0; n < 2; n++)
					expect(await w.block(), 'the live funding again').to.deep.equal([
						c.txid
					]);
			} finally {
				w.stop();
			}
		});

		it('R1. a header read that fails three current lookups in a row is reported once, and an answer between failures starts the count again', async () => {
			const { r, w, c } = await convertedWorld(s, 'plain');
			const fail = async (): Promise<void> => {
				w.faults.headers = 1;
				expect(await w.block()).to.deep.equal([c.txid]);
			};
			try {
				expect(await w.block()).to.deep.equal([c.txid]);
				await fail();
				await fail();
				expect(await w.block(), 'an answer').to.deep.equal([c.txid]);
				await fail();
				await fail();
				expect(readReports(r, r.G), 'two in a row').to.deep.equal([]);
				await fail();
				expect(readReports(r, r.G), 'three in a row').to.deep.equal([HEADER]);
				await fail();
				expect(readReports(r, r.G), 'once').to.deep.equal([HEADER]);
				expect(w.errors, 'at the watcher').to.deep.equal([]);
			} finally {
				w.stop();
			}
		});

		it('R2. a failed read whose lookup the tip moved under is not counted', async () => {
			const { r, w, c } = await convertedWorld(s, 'plain');
			try {
				const mark = w.outcomes.length;
				for (let n = 0; n < 2; n++) {
					w.faults.headers = 1;
					expect(await w.block(), 'a current failure').to.deep.equal([c.txid]);
				}
				let release = (): void => undefined;
				w.faults.hold = new Promise<void>((done): void => {
					release = done;
				});
				w.faults.headers = 1;
				expect(await w.block(), 'the held lookup').to.deep.equal([c.txid]);
				expect(await w.block(), 'a block during it').to.deep.equal([]);
				release();
				await w.settle();
				expect(w.outcomes.slice(mark)).to.deep.equal([
					'throws: ' + HEADER,
					'throws: ' + HEADER,
					'throws: ' + HEADER,
					'ok'
				]);
				expect(readReports(r, r.G)).to.deep.equal([]);
			} finally {
				w.stop();
			}
		});

		it("F1. an unconfirmed candidate's first proof that fails its header read is not reported below three failures in a row, is reported once at the third, and locks and adopts at the next answer", async () => {
			const r = await lockRun(s, 'plain');
			const i = r.G;
			const w = await world(r, i);
			const c = fundingOf(r);
			w.unspent(c, r.height);
			try {
				w.faults.headers = 3;
				await w.watch(c);
				expect(w.outcomes, 'the first proof').to.deep.equal([
					'throws: ' + HEADER
				]);
				expect(await w.block()).to.deep.equal([c.txid]);
				expect(readReports(r, i), 'two in a row').to.deep.equal([]);
				expect(lockKinds(r, i), 'nothing written').to.deep.equal([]);
				expect(await w.block()).to.deep.equal([c.txid]);
				expect(readReports(r, i), 'three in a row').to.deep.equal([HEADER]);
				expect(lockKinds(r, i), 'still nothing written').to.deep.equal([]);
				expect(await w.block(), 'the answer').to.deep.equal([c.txid]);
				expect(lockKinds(r, i), 'our lock').to.deep.equal(['local']);
				expect(lockedSent(r, i), 'our splice_locked').to.deep.equal([c.txid]);
				await lockSide(r, (1 - i) as 0 | 1);
				await w.settle();
				expect(adopted(r, i), 'adopted').to.equal(true);
				expect(readReports(r, i), 'once').to.deep.equal([HEADER]);
			} finally {
				w.stop();
			}
		});

		it('T4b. a candidate mined again in another block at its height while the node is down is reconciled by the one lookup after the start, retracted at its old block, then not looked up', async () => {
			const { r, w, c } = await convertedWorld(s, 'plain');
			const i = r.G;
			let at = 0;
			try {
				at = await closeBelowDepth(w, c);
				expect(await w.block(), 'settled').to.deep.equal([]);
			} finally {
				w.stop();
			}
			const before = r.chain.hashAt(r.height);
			r.chain.remine(r.height);
			const retracted = retractsOf(r, i).length;
			await r.p.restart(i);
			r.p.managers[i].handleNewBlock(r.chain.tipHeight);
			r.p.managers[i].restoreFinalOpeningBroadcasts();
			await settleLong(r.p);
			const again = await world(r, i);
			try {
				again.spentBy(c, r.height, closeOf(c), at);
				await again.watch(c);
				expect(again.lookups, 'the first observation').to.deep.equal([c.txid]);
				expect(
					retractsOf(r, i)
						.slice(retracted)
						.map((x) => (x.args[0] as { blockHash: string }).blockHash),
					'retracted at the old block'
				).to.deep.equal([before]);
				expect(reportsOf(r, i, LOCK_TEXTS.leftChain)).to.have.length(1);
				for (let n = 0; n < 2; n++)
					expect(await again.block(), 'reconciled').to.deep.equal([]);
			} finally {
				again.stop();
			}
		});

		it('T7. a wrong merkle branch in a re-proof is still reported, once', async () => {
			const { r, w, c } = await convertedWorld(s, 'plain');
			try {
				w.faults.wrongBranch = true;
				for (let n = 0; n < 2; n++)
					expect(await w.block()).to.deep.equal([c.txid]);
				expect(reportsOf(r, r.G, WRONG_BRANCH)).to.deep.equal([WRONG_BRANCH]);
			} finally {
				w.stop();
			}
		});

		it('G1. the live funding is looked up at each block although another funding above it reads 6 deep', async () => {
			const { r, w, c } = await convertedWorld(s, 'plain');
			try {
				const seen = (
					r.p.managers[r.G] as unknown as {
						finalObservedFunding: Map<
							string,
							Map<string, { height: number; parentAtDepth: boolean }>
						>;
					}
				).finalObservedFunding.get(r.p.id)!;
				seen.set('ee'.repeat(32), {
					height: r.height + 1,
					parentAtDepth: false
				});
				for (let n = 0; n < SPLICE_CONFLICT_DEPTH + 1; n++)
					expect(await w.block(), 'at ' + w.tip()).to.deep.equal([c.txid]);
				expect(seen.has('ee'.repeat(32)), 'fixture: still read').to.equal(true);
			} finally {
				w.stop();
			}
		});

		it('G2. an absence at the tip a settled candidate was last seen at does not count, so a second absence reconciles nothing', async () => {
			const { r, w, c } = await convertedWorld(s, 'plain');
			try {
				await closeBelowDepth(w, c);
				for (let n = 0; n < 2; n++)
					expect(await w.block(), 'settled').to.deep.equal([]);
				w.absent(c);
				w.watcher.recheckAllWatches();
				await w.settle();
				await w.block();
				expect(reportsOf(r, r.G, LOCK_TEXTS.leftChain)).to.deep.equal([]);
				expect(retractsOf(r, r.G)).to.deep.equal([]);
			} finally {
				w.stop();
			}
		});
	});
});
