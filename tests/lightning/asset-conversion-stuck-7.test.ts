/**
 * #2151 Step 6c2, contract section 8 PC20 and PC20b (v1.1 item 2, v1.2
 * items 1, 3 and 5): the stale close of MUST-2, over a real `ChainWatcher`
 * per side (probe B's worlds, B2 and B3). Each side's watcher watches the
 * candidate (in the mempool, depth 3) and the parent; the taker's parent
 * commitment at N confirms at H on chain A. PC20's worlds: the close stays
 * (the control, which writes the row at its first report 6 deep); chain B
 * puts the candidate at H instead, then grows one block at a time; chain B
 * arrives as one header at H + 5; and a spend scan of the parent read from
 * chain A at H + 1 answers after the header H + 5 of chain B (the report
 * mark). PC20b: the stale close is cleared at the candidate's report at a
 * height, and a recorded exit switches only at the next report. PC20f and
 * PC20g are the code worker's survivor pins: the listing at the row, and a
 * stale report's mark that ends with its call. Each case runs on both
 * pairs: the plain parent (a conversion to an asset) and the asset parent
 * (to bitcoin).
 */
import { expect } from 'chai';
import sinon from 'sinon';
import * as bitcoin from 'bitcoinjs-lib';
import { computeScriptHash } from '../../src/lightning/chain/chain-watcher';
import { ChannelState } from '../../src/lightning/channel/types';
import { scratch } from './helpers/channel-type-pairs';
import { DIRECTION, PAIRS } from './helpers/conversion-lock';
import { revertCallsOf } from './helpers/conversion-revert';
import {
	candidateTx,
	closeOf,
	exitOn,
	hasDepth,
	listedState,
	parentOutpoint,
	parentTx,
	recordedBranch,
	spent,
	watchCandidateOutput,
	type IWatchedCandidate
} from './helpers/conversion-two-exits';
import { revertRefusalOf } from './helpers/conversion-conflict';
import {
	cancelPair,
	reservedOutpoints,
	type ICancelPair
} from './helpers/conversion-cancel';
import {
	entryOf,
	PAIR_HEIGHT,
	parentClosedRows,
	reservedHeld,
	settleLong,
	STUCK_TEXTS
} from './helpers/conversion-stuck';

const P = PAIR_HEIGHT - 10;
const H = PAIR_HEIGHT + 8;
const CLOSED = 'Asset conversion cannot revert a closed channel';

interface IBWorld {
	x: ICancelPair;
	close: bitcoin.Transaction;
	ws: IWatchedCandidate[];
	/** Chain A: the close at H. Chain B: the candidate at H. */
	chainA(): void;
	chainB(): void;
	block(t: number): Promise<void>;
	/** The next spend scan of the parent holds its read until `release`. */
	hold(): () => void;
	/** From now on each spend scan of the parent holds its read, per side, until released in order. */
	queue(): void;
	/** Side i's held scans. */
	queued(i: 0 | 1): number;
	/** Release side i's oldest held scan. */
	releaseFirst(i: 0 | 1): void;
	/** Stop holding, and release every held scan. */
	releaseAll(): void;
	stop(): void;
}

async function bWorld(
	s: ReturnType<typeof scratch>,
	kind: 'plain' | 'asset'
): Promise<IBWorld> {
	const x = await cancelPair(s, kind);
	const cand = candidateTx(x);
	const parent = parentTx(x, x.G);
	const pOut = parent.outs[x.parentIndex];
	const psh = computeScriptHash(Buffer.from(pOut.script));
	const csh = computeScriptHash(Buffer.from(cand.outs[x.candIndex].script));
	const close = bitcoin.Transaction.fromBuffer(exitOn(x, x.K, x.parent));
	const ws: IWatchedCandidate[] = [];
	let armed = false;
	let gate: Promise<void> = Promise.resolve();
	let queueing = false;
	const queues: (() => void)[][] = [[], []];
	for (const i of [0, 1] as const) {
		const w = await watchCandidateOutput(x, i, 0, {
			parentHeight: P,
			depth: 3
		});
		w.backend.setTransaction(parent);
		w.backend.setTransaction(close);
		w.backend.coins.set(psh, []);
		const read = w.backend.getScriptHashHistory.bind(w.backend);
		sinon
			.stub(w.backend, 'getScriptHashHistory')
			.callsFake(
				async (sh: string): Promise<{ txid: string; height: number }[]> => {
					if (
						queueing &&
						sh === psh &&
						(new Error().stack ?? '').includes('checkFundingSpent')
					) {
						const snap = await read(sh);
						await new Promise<void>((done): void => {
							queues[i].push(done);
						});
						return snap;
					}
					if (
						armed &&
						sh === psh &&
						(new Error().stack ?? '').includes('checkFundingSpent')
					) {
						const snap = await read(sh);
						await gate;
						return snap;
					}
					return read(sh);
				}
			);
		await w.watcher.watchFinalFundingOutput(
			x.p.channelId,
			x.parent,
			x.parentIndex,
			1,
			Buffer.from(pOut.script),
			pOut.value
		);
		ws.push(w);
	}
	const settle = async (): Promise<void> => {
		await settleLong(x.p);
		for (const w of ws) await w.settle();
		await settleLong(x.p);
	};
	return {
		x,
		close,
		ws,
		chainA: (): void => {
			for (const w of ws) {
				w.backend.setHistory(psh, [
					{ txid: x.parent, height: P },
					{ txid: close.getId(), height: H }
				]);
				w.backend.coins.set(psh, []);
				w.backend.setHistory(csh, []);
				w.backend.coins.set(csh, []);
			}
		},
		chainB: (): void => {
			for (const w of ws) {
				w.backend.setHistory(psh, [
					{ txid: x.parent, height: P },
					{ txid: x.cand, height: H }
				]);
				w.backend.coins.set(psh, []);
				w.backend.setHistory(csh, [{ txid: x.cand, height: H }]);
				w.backend.coins.set(csh, [
					{
						txid: x.cand,
						outputIndex: x.candIndex,
						valueSat: cand.outs[x.candIndex].value,
						height: H
					}
				]);
			}
		},
		block: async (t: number): Promise<void> => {
			for (const w of ws) w.backend.newBlock(t);
			await settle();
		},
		hold: (): (() => void) => {
			let open: () => void = (): void => undefined;
			gate = new Promise<void>((done): void => {
				open = done;
			});
			armed = true;
			return (): void => {
				armed = false;
				open();
			};
		},
		queue: (): void => {
			queueing = true;
		},
		queued: (i): number => queues[i].length,
		releaseFirst: (i): void => queues[i].shift()?.(),
		releaseAll: (): void => {
			queueing = false;
			for (const q of queues) for (const done of q.splice(0)) done();
		},
		stop: (): void => {
			for (const w of ws) w.stop();
		}
	};
}

/** Nothing ended: no row, no report, no member 14 call; the reservations and the entry stay. */
function expectNothingEnded(w: IBWorld, what: string): void {
	const { x } = w;
	for (const i of [0, 1] as const) {
		expect(
			parentClosedRows(x, i),
			what + ': side ' + i + ', no row'
		).to.deep.equal([]);
		expect(
			x.p.errors[i].filter((e): boolean => e === STUCK_TEXTS.parentClosed),
			what + ': side ' + i + ', no report'
		).to.deep.equal([]);
		expect(
			revertCallsOf(x, i),
			what + ': side ' + i + ', no member 14'
		).to.deep.equal([]);
		expect(
			reservedHeld(x, i),
			what + ': side ' + i + ', reservations held'
		).to.equal(reservedOutpoints(x, i).length);
		expect(
			entryOf(x, i),
			what + ': side ' + i + ', the entry kept'
		).to.not.equal(undefined);
	}
}

const PARENT_STATE: Record<'plain' | 'asset', ChannelState> = {
	plain: ChannelState.NORMAL,
	asset: ChannelState.CHANNEL_READY
};

describe('Asset conversion stuck 7 (#2151 Step 6c2, PC20 and PC20b: the stale close over real watchers)', function () {
	this.timeout(150000);
	const s = scratch('conversion-stuck-7-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it('PC20 control. the close stays: both sides write the row at its first report 6 deep, tip H + 5, and not before (v1.2 item 5)', async () => {
				const w = await bWorld(s, kind);
				try {
					w.chainA();
					for (let t = H; t <= H + 4; t++) await w.block(t);
					for (const i of [0, 1] as const)
						expect(
							parentClosedRows(w.x, i),
							'side ' + i + ': none at 5 deep'
						).to.deep.equal([]);
					await w.block(H + 5);
					for (const i of [0, 1] as const)
						expect(
							parentClosedRows(w.x, i).map((r): unknown => [
								r.closeTxid,
								r.height
							]),
							'side ' + i + ': the row at 6 deep'
						).to.deep.equal([[w.close.getId(), H]]);
				} finally {
					w.stop();
				}
			});

			it('PC20 replace. chain B puts the candidate at H, then grows one block at a time to H + 6: nothing ends (v1.1 item 2, probe B)', async () => {
				const w = await bWorld(s, kind);
				try {
					w.chainA();
					await w.block(H);
					w.chainB();
					for (let t = H; t <= H + 6; t++) await w.block(t);
					expectNothingEnded(w, 'replace');
				} finally {
					w.stop();
				}
			});

			it('PC20 jump. chain B arrives as one header at H + 5: nothing ends (v1.1 item 2, probe B)', async () => {
				const w = await bWorld(s, kind);
				try {
					w.chainA();
					await w.block(H);
					w.chainB();
					await w.block(H + 5);
					await w.block(H + 6);
					expectNothingEnded(w, 'jump');
				} finally {
					w.stop();
				}
			});

			it('PC20 in flight. a spend scan of the parent read from chain A at H + 1 answers after the header H + 5 of chain B: nothing ends (v1.2 item 1, the report mark, probe B3)', async () => {
				const w = await bWorld(s, kind);
				try {
					w.chainA();
					await w.block(H);
					const release = w.hold();
					for (const v of w.ws) v.backend.newBlock(H + 1);
					for (let n = 0; n < 5; n++)
						await new Promise((done): void => {
							setImmediate(done);
						});
					w.chainB();
					for (const v of w.ws) v.backend.newBlock(H + 5);
					release();
					await w.block(H + 5);
					await w.block(H + 6);
					expectNothingEnded(w, 'in flight');
				} finally {
					w.stop();
				}
			});

			it('PC20f. at its row each side still lists the channel FORCE_CLOSED, holds the close and has no depth, and so at the next report (section 2.3 step 7, left out; the survivor pin of pc-depth-update)', async () => {
				const w = await bWorld(s, kind);
				try {
					w.chainA();
					for (let t = H; t <= H + 5; t++) await w.block(t);
					const at = (what: string): void => {
						for (const i of [0, 1] as const) {
							expect(
								parentClosedRows(w.x, i),
								what + ': side ' + i + "'s row"
							).to.have.length(1);
							expect(
								listedState(w.x, i),
								what + ': side ' + i + ', listed'
							).to.equal(ChannelState.FORCE_CLOSED);
							expect(
								closeOf(w.x.p.managers[i], w.x.p.id)?.txid,
								what + ': side ' + i + ', the close'
							).to.equal(w.close.getId());
							expect(
								hasDepth(w.x, i),
								what + ': side ' + i + ', no depth'
							).to.equal(false);
						}
					};
					at('the row');
					await w.block(H + 6);
					at('the next report');
				} finally {
					w.stop();
				}
			});

			it('PC20g. a spend scan of the parent read at H + 4 answers after the header H + 5, while the H + 5 scan is still out: its stale report writes nothing, and a direct report of the same close, with no mark, then writes the row (v1.2 item 1, the mark lives for one call; the survivor pin of pc-mark-clear)', async () => {
				const w = await bWorld(s, kind);
				try {
					w.chainA();
					for (let t = H; t <= H + 3; t++) await w.block(t);
					w.queue();
					for (const v of w.ws) v.backend.newBlock(H + 4);
					await settleLong(w.x.p);
					for (const v of w.ws) v.backend.newBlock(H + 5);
					await settleLong(w.x.p);
					for (const i of [0, 1] as const)
						expect(
							w.queued(i),
							'fixture: side ' + i + "'s two scans held"
						).to.equal(2);
					for (const i of [0, 1] as const) w.releaseFirst(i);
					await settleLong(w.x.p);
					expectNothingEnded(w, 'the stale report');
					for (const i of [0, 1] as const)
						expect(
							closeOf(w.x.p.managers[i], w.x.p.id)?.txid,
							'fixture: side ' + i + ' saw the close'
						).to.equal(w.close.getId());
					for (const i of [0, 1] as const)
						spent(w.x, i, w.close, H, parentOutpoint(w.x));
					await settleLong(w.x.p);
					for (const i of [0, 1] as const)
						expect(
							parentClosedRows(w.x, i).map((r): unknown => [
								r.closeTxid,
								r.height
							]),
							'side ' + i + ': the direct report writes the row'
						).to.deep.equal([[w.close.getId(), H]]);
				} finally {
					w.releaseAll();
					w.stop();
				}
			});

			it("PC20b. in the replace world the candidate's report at a height clears the stale close: the listing is the parent's again, the revert refusal is no longer closed and the lock is open; a recorded parent exit stays at that report and switches to the candidate at the next (v1.1 item 2, v1.2 items 3 and 5)", async () => {
				const w = await bWorld(s, kind);
				const { x } = w;
				try {
					w.chainA();
					await w.block(H);
					// The taker's own parent exit, the close itself, requested once
					// the close is confirmed, so no report switches it before.
					const exit = x.p.stores[x.K].requestFinalOpeningExit(
						x.p.id,
						Buffer.from(x.parent, 'hex').reverse(),
						x.parentIndex
					);
					expect(
						bitcoin.Transaction.fromBuffer(exit).getId(),
						'fixture: the close'
					).to.equal(w.close.getId());
					for (const i of [0, 1] as const) {
						expect(
							closeOf(x.p.managers[i], x.p.id)?.txid,
							'fixture: side ' + i + "'s close"
						).to.equal(w.close.getId());
						expect(
							revertRefusalOf(x.p.managers[i], x.p.id),
							'fixture: closed'
						).to.equal(CLOSED);
					}
					expect(recordedBranch(x, x.K), 'fixture: the parent exit').to.equal(
						'parent'
					);
					// The same-height replacement: the block at H holds the candidate.
					w.chainB();
					await w.block(H);
					for (const i of [0, 1] as const) {
						expect(
							closeOf(x.p.managers[i], x.p.id),
							'side ' + i + ': cleared'
						).to.equal(undefined);
						expect(
							revertRefusalOf(x.p.managers[i], x.p.id),
							'side ' + i + ': not closed'
						).to.not.equal(CLOSED);
					}
					expect(
						listedState(x, x.G),
						"the giver's listing (the taker's exit request lists its own closed)"
					).to.equal(PARENT_STATE[kind]);
					expect(
						(
							x.p.managers[x.G] as unknown as {
								conversionLockClosed(id: string): boolean;
							}
						).conversionLockClosed(x.p.id),
						"the giver's lock is open"
					).to.equal(false);
					expect(
						recordedBranch(x, x.K),
						'the clearing report switches nothing'
					).to.equal('parent');
					await w.block(H + 1);
					expect(recordedBranch(x, x.K), 'the next report switches').to.equal(
						'candidate'
					);
				} finally {
					w.stop();
				}
			});
		});
});
