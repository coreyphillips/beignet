/**
 * #2151 Step 6c2, contract section 8 CV0 to CV3 (v1.2 item 1 as replaced by
 * v1.3 items 1 and 2): 6b's input-conflict verdict read across a header.
 * The watcher emits `current` as a sixth argument and latches a conflict
 * only on a current emit; the conversion handle takes nothing from a stale
 * emit; the receiver's check across a header answers `chainFailed`. The
 * worlds are 6b's conflict-8 world (probe V): a real `ChainWatcher` per
 * side over `TwoExitBackend`, each side's chain port forwarded to its own
 * watcher, whose verdicts reach the side's handle with `current`, as LN
 * routes them (CV0 pins LN's routing on a node). A check's read of a coin's
 * history is held while a header lands. CV1b runs in P8's stuck state; CV2
 * over a fake port, and CV2b, the code worker's survivor pin, too. Each
 * case runs on both pairs: the plain parent (a conversion to an asset) and
 * the asset parent (to bitcoin).
 */
import { expect } from 'chai';
import sinon from 'sinon';
import * as bitcoin from 'bitcoinjs-lib';
import {
	ChainWatcher,
	computeScriptHash
} from '../../src/lightning/chain/chain-watcher';
import { finalTestNode } from './helpers/asset-conversion-node';
import { scratch } from './helpers/channel-type-pairs';
import { stubGiverCoin, stubTakerCoin } from './helpers/conversion-managers';
import { DIRECTION, PAIRS } from './helpers/conversion-lock';
import {
	candidateTx,
	parentTx,
	TwoExitBackend
} from './helpers/conversion-two-exits';
import {
	acksFrom,
	blockBoth,
	conflictPair,
	conflictRows,
	conflictTx,
	factsOf,
	portOf,
	requestsFrom,
	revertedRows,
	twoCoins,
	verdictOn,
	type ConflictVerdict,
	type IArmedWatch,
	type IConflictPair
} from './helpers/conversion-conflict';
import { cancelPair } from './helpers/conversion-cancel';
import {
	PAIR_HEIGHT,
	settleLong,
	stuckRows,
	stuckRun,
	STUCK_BASE_TEXTS,
	STUCK_TEXTS,
	verdictWith
} from './helpers/conversion-stuck';

const TIP = PAIR_HEIGHT + 30;
const P = PAIR_HEIGHT - 10;

const tick = async (n = 40): Promise<void> => {
	for (let k = 0; k < n; k++)
		await new Promise((done): void => {
			setImmediate(done);
		});
};

interface ICoin {
	coin: bitcoin.Transaction;
	sh: string;
	row: { txid: string; height: number };
	index: number;
}

interface ICVWorld {
	x: IConflictPair;
	backends: [TwoExitBackend, TwoExitBackend];
	watchers: [ChainWatcher, ChainWatcher];
	/** Each side's emits: [conflict txid, input index, height, current]. */
	verdicts: [unknown[][], unknown[][]];
	/** Each side's rows (conflict or stuck) right after each emit was handled. */
	taken: [number[], number[]];
	coins: ICoin[];
	block(height: number, sides?: readonly (0 | 1)[]): Promise<void>;
	/** Each check's read of these coins' histories waits until the returned release. */
	hold(coins: readonly ICoin[]): () => void;
	stop(): void;
}

/** A coin of the candidate's input `index`. */
function coinOf(coin: bitcoin.Transaction, index: number): ICoin {
	return {
		coin,
		sh: computeScriptHash(Buffer.from(coin.outs[0].script)),
		row: { txid: coin.getId(), height: P },
		index
	};
}

/**
 * Two watchers over `x`: each port forwarded, each verdict passed to the
 * side's handle with `current`. `released` arms the candidate's chain (in
 * the mempool) and the parent's watch, as 6b's conflict-8 world does.
 */
async function cvWorld(
	x: IConflictPair,
	coins: ICoin[],
	released: boolean
): Promise<ICVWorld> {
	const backends: [TwoExitBackend, TwoExitBackend] = [
		new TwoExitBackend(),
		new TwoExitBackend()
	];
	const cand = candidateTx(x);
	const parent = parentTx(x, x.G);
	const pOut = parent.outs[x.parentIndex];
	const psh = computeScriptHash(Buffer.from(pOut.script));
	const cOut = cand.outs[x.candIndex];
	const csh = computeScriptHash(Buffer.from(cOut.script));
	for (const b of backends) {
		for (const tx of [
			cand,
			parent,
			...coins.map((c): bitcoin.Transaction => c.coin)
		])
			b.setTransaction(tx);
		// The stub coins share one script: its history lists every coin.
		for (const sh of new Set(coins.map((c): string => c.sh)))
			b.setHistory(sh, [
				...coins
					.filter((c): boolean => c.sh === sh)
					.map((c): { txid: string; height: number } => c.row),
				...(released ? [{ txid: x.cand, height: 0 }] : [])
			]);
		if (released) {
			b.setHistory(psh, [
				{ txid: x.parent, height: P },
				{ txid: x.cand, height: 0 }
			]);
			b.setHistory(csh, [{ txid: x.cand, height: 0 }]);
			b.coins.set(csh, [
				{
					txid: x.cand,
					outputIndex: x.candIndex,
					valueSat: cOut.value,
					height: 0
				}
			]);
		}
	}
	let held: Set<string> = new Set();
	let gate: Promise<void> = Promise.resolve();
	for (const b of backends) {
		const read = b.getScriptHashHistory.bind(b);
		sinon
			.stub(b, 'getScriptHashHistory')
			.callsFake(
				async (sh: string): Promise<{ txid: string; height: number }[]> => {
					if (
						held.has(sh) &&
						(new Error().stack ?? '').includes('checkSpliceInputConflict')
					) {
						const snap = await read(sh);
						await gate;
						return snap;
					}
					return read(sh);
				}
			);
	}
	const verdicts: [unknown[][], unknown[][]] = [[], []];
	const taken: [number[], number[]] = [[], []];
	const watchers = [0, 1].map(
		(i): ChainWatcher =>
			new ChainWatcher({
				backend: backends[i],
				channelManager: x.p.managers[i],
				missingDebounceMs: 0
			} as never)
	) as [ChainWatcher, ChainWatcher];
	for (const i of [0, 1] as const) {
		const w = watchers[i];
		w.on('error', (): undefined => undefined);
		w.on(
			'splice:input-conflict',
			(
				cid: Buffer,
				spliceTxid: string,
				conflictTxid: string,
				inputIndex: number,
				height: number,
				current?: boolean
			): void => {
				verdicts[i].push([conflictTxid, inputIndex, height, current]);
				verdictWith(x, i)(
					cid.toString('hex'),
					spliceTxid,
					conflictTxid,
					inputIndex,
					height,
					current
				);
				taken[i].push(conflictRows(x, i).length + stuckRows(x, i).length);
			}
		);
		await w.start();
		if (released)
			await w.watchFinalFundingOutput(
				x.p.channelId,
				x.parent,
				x.parentIndex,
				x.p.stores[i].loadFinalOpening(x.p.id)!.minimumDepth,
				Buffer.from(pOut.script),
				pOut.value
			);
		portOf(x, i).forward({
			watch: (id: string, candidate: string, input: IArmedWatch): void =>
				w.watchSpliceInput(Buffer.from(id, 'hex'), candidate, {
					txid: input.txid,
					vout: input.vout,
					script: Buffer.from(input.script, 'hex'),
					inputIndex: input.inputIndex
				}),
			unwatch: (id: string, candidate: string): void =>
				w.unwatchSpliceInputs(Buffer.from(id, 'hex'), candidate),
			verify: (
				unsigned: string,
				conflictTxid: string,
				sharedIndex: number
			): Promise<ConflictVerdict> =>
				w.verifySpliceInputConflict(unsigned, conflictTxid, sharedIndex)
		});
	}
	return {
		x,
		backends,
		watchers,
		verdicts,
		taken,
		coins,
		block: async (
			height: number,
			sides: readonly (0 | 1)[] = [0, 1]
		): Promise<void> => {
			for (const i of sides) backends[i].newBlock(height);
			await tick();
			await settleLong(x.p);
			await tick();
			await settleLong(x.p);
		},
		hold: (list: readonly ICoin[]): (() => void) => {
			let open: () => void = (): void => undefined;
			gate = new Promise<void>((done): void => {
				open = done;
			});
			held = new Set(list.map((c): string => c.sh));
			return (): void => {
				held = new Set();
				open();
			};
		},
		stop: (): void => {
			for (const w of watchers) w.stop();
		}
	};
}

/** The coins' shared history: their rows, then the conflicts on chain. */
function coinHistory(
	w: ICVWorld,
	mined: readonly bitcoin.Transaction[],
	height: number
): { txid: string; height: number }[] {
	return [
		...w.coins.map((c): { txid: string; height: number } => c.row),
		...mined.map((t): { txid: string; height: number } => ({
			txid: t.getId(),
			height
		}))
	];
}

/** `conflicts` in a block at `height`; a released candidate leaves every history. */
function mine(
	w: ICVWorld,
	conflicts: readonly bitcoin.Transaction[],
	height: number
): void {
	const { x } = w;
	const parent = parentTx(x, x.G);
	const out = parent.outs[x.parentIndex];
	const psh = computeScriptHash(Buffer.from(out.script));
	const csh = computeScriptHash(
		Buffer.from(candidateTx(x).outs[x.candIndex].script)
	);
	for (const b of w.backends) {
		for (const t of conflicts) b.setTransaction(t);
		b.setHistory(w.coins[0].sh, coinHistory(w, conflicts, height));
		b.setHistory(psh, [{ txid: x.parent, height: P }]);
		b.coins.set(psh, [
			{
				txid: x.parent,
				outputIndex: x.parentIndex,
				valueSat: out.value,
				height: P
			}
		]);
		b.setHistory(csh, []);
		b.coins.set(csh, []);
	}
}

/** Only `kept` of the conflicts at `height` stay on chain: the rest were reorganised away. */
function keep(
	w: ICVWorld,
	kept: readonly bitcoin.Transaction[],
	height: number
): void {
	for (const b of w.backends)
		b.setHistory(w.coins[0].sh, coinHistory(w, kept, height));
}

/**
 * The conflict at H, blocks to H + 3, then the check the header H + 4
 * starts reads `held` and is answered only after the header H + 5, with
 * `between` run between the two headers: that check's emit is stale. The
 * check the header H + 5 starts reads after `between` and is the next
 * check, current unless a later header lands.
 */
async function acrossAHeader(
	w: ICVWorld,
	held: readonly ICoin[],
	between: () => void = (): void => undefined
): Promise<void> {
	const H = TIP;
	for (let t = H; t < H + 4; t++) await w.block(t);
	const release = w.hold(held);
	for (const b of w.backends) b.newBlock(H + 4);
	await tick(10);
	between();
	for (const b of w.backends) b.newBlock(H + 5);
	await tick(10);
	release();
	await tick();
	await settleLong(w.x.p);
	await tick();
	await settleLong(w.x.p);
}

describe('Asset conversion stuck 12 (#2151 Step 6c2, CV0 to CV3: a verdict read across a header)', function () {
	this.timeout(150000);
	const s = scratch('conversion-stuck-12-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	it("CV0. the node passes the watcher's current to the conversion handle (v1.3 item 1, LN's routing)", () => {
		const n = finalTestNode(6);
		try {
			const node = n.node as unknown as {
				chainWatcher: ChainWatcher;
				conversionChain: { verdict: (...a: unknown[]) => void };
			};
			const calls: unknown[][] = [];
			node.conversionChain.verdict = (...a: unknown[]): void => {
				calls.push(a);
			};
			const id = Buffer.alloc(32, 7);
			for (const current of [false, true])
				node.chainWatcher.emit(
					'splice:input-conflict',
					id,
					'ab'.repeat(32),
					'cd'.repeat(32),
					1,
					PAIR_HEIGHT,
					current
				);
			expect(
				calls.map((a): unknown => a[5]),
				'the sixth argument'
			).to.deep.equal([false, true]);
		} finally {
			n.close();
		}
	});

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it('CV1 stale. the conflict reorganised away while a check read it: its stale emit takes nothing on either side, with the requests delivered no side reverts, and the next blocks emit nothing (v1.3 items 1 and 2)', async () => {
				const x = await conflictPair(s, kind);
				const c = coinOf(stubGiverCoin(), factsOf(x, x.G).localInputs[0]);
				const w = await cvWorld(x, [c], true);
				try {
					const conflict = conflictTx(x, [c.index]);
					await w.block(TIP - 1);
					mine(w, [conflict], TIP);
					await acrossAHeader(w, [c], (): void => keep(w, [], TIP));
					for (const i of [0, 1] as const)
						expect(
							w.verdicts[i],
							'fixture: side ' + i + "'s stale emit"
						).to.deep.equal([[conflict.getId(), c.index, TIP, false]]);
					await w.block(TIP + 6);
					await w.block(TIP + 7);
					for (const i of [0, 1] as const) {
						expect(
							w.verdicts[i],
							'side ' + i + ': no other emit'
						).to.have.length(1);
						expect(conflictRows(x, i), 'side ' + i + ': no row').to.deep.equal(
							[]
						);
						expect(
							requestsFrom(x, i),
							'side ' + i + ': no request'
						).to.deep.equal([]);
						expect(
							revertedRows(x, i),
							'side ' + i + ': no revert'
						).to.deep.equal([]);
					}
				} finally {
					w.stop();
				}
			});

			it('CV1 control. a plain next header lands during a check: its stale emit takes nothing, and the next check emits the conflict current and takes it, with the row and the request (v1.3 items 1 and 2)', async () => {
				const x = await conflictPair(s, kind);
				x.p.link.drop((m): boolean => m.name === 'custom:64');
				const c = coinOf(stubGiverCoin(), factsOf(x, x.G).localInputs[0]);
				const w = await cvWorld(x, [c], true);
				try {
					const conflict = conflictTx(x, [c.index]);
					await w.block(TIP - 1);
					mine(w, [conflict], TIP);
					await acrossAHeader(w, [c]);
					await w.block(TIP + 6);
					for (const i of [0, 1] as const) {
						expect(
							w.verdicts[i],
							'side ' + i + ': stale, then current, then no more'
						).to.deep.equal([
							[conflict.getId(), c.index, TIP, false],
							[conflict.getId(), c.index, TIP, true]
						]);
						expect(
							w.taken[i],
							'side ' + i + ': the stale emit takes nothing'
						).to.deep.equal([0, 1]);
						expect(
							conflictRows(x, i).map((r): unknown => [
								r.conflictTxid,
								r.inputIndex,
								r.height
							]),
							'side ' + i + ': taken'
						).to.deep.equal([[conflict.getId(), c.index, TIP]]);
						expect(
							requestsFrom(x, i),
							'side ' + i + ': asked'
						).to.have.length.greaterThan(0);
					}
				} finally {
					w.stop();
				}
			});

			it("CV1b. in P8's stuck state the same two worlds through the stuck branch: the stale emit of a conflict reorganised away writes no conversion-stuck; across a plain header the stale emit writes nothing and the next check's current emit writes it (v1.3 items 1 and 2)", async () => {
				for (const world of ['stale', 'control'] as const) {
					const r = await stuckRun(s, kind);
					const c = coinOf(stubGiverCoin(), factsOf(r, r.G).localInputs[0]);
					const w = await cvWorld(r, [c], false);
					try {
						const conflict = conflictTx(r, [c.index]);
						await w.block(TIP - 1);
						mine(w, [conflict], TIP);
						await acrossAHeader(
							w,
							[c],
							world === 'stale' ? (): void => keep(w, [], TIP) : undefined
						);
						await w.block(TIP + 6);
						for (const i of [0, 1] as const) {
							expect(
								w.verdicts[i].map((v): unknown => v[3]),
								world + ': side ' + i + "'s emits"
							).to.deep.equal(world === 'stale' ? [false] : [false, true]);
							expect(
								w.taken[i],
								world + ': side ' + i + ', taken after each'
							).to.deep.equal(world === 'stale' ? [0] : [0, 1]);
							expect(
								stuckRows(r, i).map((row): unknown => [
									row.conflictTxid,
									row.inputIndex
								]),
								world + ': side ' + i + "'s stuck row"
							).to.deep.equal(
								world === 'stale' ? [] : [[conflict.getId(), c.index]]
							);
						}
					} finally {
						w.stop();
					}
				}
			});

			it('CV2. a receiver\'s check held across a header answers chainFailed with "the chain tip moved during the check" and keeps no memo; the requester\'s next request, at a block both sides take before the check, reverts both sides (v1.2 item 1, v1.3 item 1)', async () => {
				const x = await conflictPair(s, kind);
				const index = factsOf(x, x.G).localInputs[0];
				const conflict = conflictTx(x, [index]);
				const port = portOf(x, x.K);
				let open: () => void = (): void => undefined;
				const gate = new Promise<void>((done): void => {
					open = done;
				});
				let first = true;
				port.answer = async (): Promise<ConflictVerdict> => {
					if (first) {
						first = false;
						await gate;
					}
					return { inputIndex: index, height: PAIR_HEIGHT + 2, depth: 6 };
				};
				const mark = x.p.link.sent.length;
				verdictOn(x, x.G, conflict.getId(), index);
				await settleLong(x.p);
				expect(port.verifies, 'fixture: the check is out').to.have.length(1);
				x.p.managers[x.K].handleNewBlock(PAIR_HEIGHT + 8);
				open();
				await settleLong(x.p);
				expect(
					acksFrom(x, x.K, mark).map((a): unknown[] => [a.agreed, a.reason]),
					"the receiver's answer"
				).to.deep.equal([
					[false, STUCK_BASE_TEXTS.chainFailed + STUCK_TEXTS.tipMoved]
				]);
				for (const i of [0, 1] as const)
					expect(
						revertedRows(x, i),
						'side ' + i + ': no revert yet'
					).to.deep.equal([]);
				await blockBoth(x, PAIR_HEIGHT + 9);
				expect(port.verifies, 'checked again: no memo').to.have.length(2);
				for (const i of [0, 1] as const)
					expect(revertedRows(x, i), 'side ' + i + ' reverts').to.have.length(
						1
					);
			});

			it('CV2b. a receiver\'s check that answers not deep across a header answers chainFailed with "the chain tip moved during the check", not the refutation; the requester\'s next request is checked again and reverts both sides (v1.2 item 1, v1.4 item 6; the survivor pin of cv-seq-null)', async () => {
				const x = await conflictPair(s, kind);
				const index = factsOf(x, x.G).localInputs[0];
				const conflict = conflictTx(x, [index]);
				const port = portOf(x, x.K);
				let open: () => void = (): void => undefined;
				const gate = new Promise<void>((done): void => {
					open = done;
				});
				let first = true;
				port.answer = async (): Promise<ConflictVerdict> => {
					if (first) {
						first = false;
						await gate;
						return null;
					}
					return { inputIndex: index, height: PAIR_HEIGHT + 2, depth: 6 };
				};
				const mark = x.p.link.sent.length;
				verdictOn(x, x.G, conflict.getId(), index);
				await settleLong(x.p);
				expect(port.verifies, 'fixture: the check is out').to.have.length(1);
				x.p.managers[x.K].handleNewBlock(PAIR_HEIGHT + 8);
				open();
				await settleLong(x.p);
				expect(
					acksFrom(x, x.K, mark).map((a): unknown[] => [a.agreed, a.reason]),
					"the receiver's answer"
				).to.deep.equal([
					[false, STUCK_BASE_TEXTS.chainFailed + STUCK_TEXTS.tipMoved]
				]);
				await blockBoth(x, PAIR_HEIGHT + 9);
				expect(port.verifies, 'checked again').to.have.length(2);
				for (const i of [0, 1] as const)
					expect(revertedRows(x, i), 'side ' + i + ' reverts').to.have.length(
						1
					);
			});

			it('CV3. two coins, two stale emits in one block: one conflict reorganised away, the other real. No stale emit takes anything; the next check emits the real one current and takes it, and the other never again (v1.3 item 1)', async () => {
				const x = (await cancelPair(
					s,
					kind,
					{},
					{ prepare: twoCoins }
				)) as IConflictPair;
				x.p.link.drop((m): boolean => m.name === 'custom:64');
				const g = coinOf(stubGiverCoin(), factsOf(x, x.G).localInputs[0]);
				const k = coinOf(stubTakerCoin(), factsOf(x, x.K).localInputs[0]);
				const w = await cvWorld(x, [g, k], true);
				try {
					const real = conflictTx(x, [g.index]);
					const gone = conflictTx(x, [k.index], 1);
					await w.block(TIP - 1);
					mine(w, [real, gone], TIP);
					await acrossAHeader(w, [g, k], (): void => keep(w, [real], TIP));
					await w.block(TIP + 6);
					await w.block(TIP + 7);
					for (const i of [0, 1] as const) {
						const stale = w.verdicts[i].filter((v): boolean => v[3] === false);
						const current = w.verdicts[i].filter((v): boolean => v[3] === true);
						expect(
							[...stale].sort((a, b): number => Number(a[1]) - Number(b[1])),
							'side ' + i + ': two stale emits'
						).to.deep.equal(
							[
								[real.getId(), g.index, TIP, false],
								[gone.getId(), k.index, TIP, false]
							].sort((a, b): number => Number(a[1]) - Number(b[1]))
						);
						expect(
							current,
							'side ' + i + ': only the real one again, current'
						).to.deep.equal([[real.getId(), g.index, TIP, true]]);
						expect(
							w.verdicts[i].map((v, n): unknown => [v[3], w.taken[i][n]]),
							'side ' + i + ': no stale emit takes anything'
						).to.deep.equal(
							w.verdicts[i].map((v): unknown => [v[3], v[3] === true ? 1 : 0])
						);
						expect(
							conflictRows(x, i).map((r): unknown => [
								r.conflictTxid,
								r.inputIndex
							]),
							'side ' + i + ': the real one taken'
						).to.deep.equal([[real.getId(), g.index]]);
					}
				} finally {
					w.stop();
				}
			});
		});
});
