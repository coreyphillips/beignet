/**
 * #2151 Step 6c2, contract section 8 R1, R3 and R11 (section 1): P7's
 * world, a real `ChainWatcher` per side over `TwoExitBackend`, watching the
 * candidate's funding output (in the mempool, its parent at depth) and the
 * parent's. Once the candidate leaves every history and the parent's coin
 * is unspent again, each block's watcher pass reaches the manager's
 * conversion case with no height. R3 and R11 are guards, green at the base,
 * with R1 their positive control in the same run. Each case runs on both
 * pairs: the plain parent (a conversion to an asset) and the asset parent
 * (to bitcoin).
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { computeScriptHash } from '../../src/lightning/chain/chain-watcher';
import { scratch } from './helpers/channel-type-pairs';
import { PAIR_HEIGHT } from './helpers/conversion-managers';
import { DIRECTION, PAIRS, quietOf } from './helpers/conversion-lock';
import {
	candidateTx,
	hasDepth,
	listedState,
	parentTx,
	settleLong,
	watchCandidateOutput,
	type IWatchedCandidate
} from './helpers/conversion-two-exits';
import {
	cancelPair,
	castsOf,
	type ICancelPair
} from './helpers/conversion-cancel';

interface IP7World {
	x: ICancelPair;
	ws: IWatchedCandidate[];
	/** The candidate's and the parent's script hashes. */
	csh: string;
	psh: string;
	/** Each side's conversion-case observations with no height. */
	absences: [number, number];
	block(height: number): Promise<void>;
	stop(): void;
}

/** P7's world: the candidate in the mempool, its parent at depth, a watcher per side. */
async function p7World(
	s: ReturnType<typeof scratch>,
	kind: 'plain' | 'asset'
): Promise<IP7World> {
	const x = await cancelPair(s, kind);
	const cand = candidateTx(x);
	const parent = parentTx(x, x.G);
	const pOut = parent.outs[x.parentIndex];
	const psh = computeScriptHash(Buffer.from(pOut.script));
	const csh = computeScriptHash(Buffer.from(cand.outs[x.candIndex].script));
	const absences: [number, number] = [0, 0];
	for (const i of [0, 1] as const) {
		const m = x.p.managers[i];
		const observe = m.observeConversionFunding.bind(m);
		sinon
			.stub(m, 'observeConversionFunding')
			.callsFake((...a: Parameters<typeof observe>): Promise<void> => {
				if (a[1] === x.cand && a[2] === undefined) absences[i]++;
				return observe(...a);
			});
	}
	const ws: IWatchedCandidate[] = [];
	for (const i of [0, 1] as const) {
		const w = await watchCandidateOutput(x, i, 0, {
			parentHeight: PAIR_HEIGHT - 10
		});
		w.backend.setTransaction(parent);
		w.backend.coins.set(psh, []);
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
	return {
		x,
		ws,
		csh,
		psh,
		absences,
		block: async (height: number): Promise<void> => {
			for (const w of ws) w.backend.newBlock(height);
			await settleLong(x.p);
			for (const w of ws) await w.settle();
			await settleLong(x.p);
		},
		stop: (): void => {
			for (const w of ws) w.stop();
		}
	};
}

/** The candidate leaves every history and the parent's coin is unspent again (P7). */
function dropped(w: IP7World): void {
	const { x } = w;
	const parent = parentTx(x, x.G);
	const pOut = parent.outs[x.parentIndex];
	for (const v of w.ws) {
		v.backend.setHistory(w.csh, []);
		v.backend.coins.set(w.csh, []);
		v.backend.setHistory(w.psh, [{ txid: x.parent, height: PAIR_HEIGHT - 10 }]);
		v.backend.coins.set(w.psh, [
			{
				txid: x.parent,
				outputIndex: x.parentIndex,
				valueSat: pOut.value,
				height: PAIR_HEIGHT - 10
			}
		]);
	}
}

const sendsOf = (x: ICancelPair): number[] =>
	[0, 1].map((i): number => castsOf(x, i as 0 | 1, x.cand));

const viewOf = (x: ICancelPair): unknown =>
	[0, 1].map((n): unknown => {
		const i = n as 0 | 1;
		return {
			state: listedState(x, i),
			depth: hasDepth(x, i),
			quiet: quietOf(x, i)
		};
	});

describe('Asset conversion stuck 3 (#2151 Step 6c2, R1, R3 and R11: real watchers)', function () {
	this.timeout(150000);
	const s = scratch('conversion-stuck-3-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it('R1. dropped from every history: at each of three blocks each side sends its own signed candidate once (the taker its transaction, the giver its funded one); the listing, the depth and quiet stay (section 1, P7)', async () => {
				const w = await p7World(s, kind);
				const { x } = w;
				try {
					let h = PAIR_HEIGHT + 7;
					await w.block(h);
					const view = viewOf(x);
					dropped(w);
					for (let n = 0; n < 3; n++) {
						const before = sendsOf(x);
						h++;
						await w.block(h);
						const after = sendsOf(x);
						expect(
							[after[0] - before[0], after[1] - before[1]],
							'block ' + h + ': once per side'
						).to.deep.equal([1, 1]);
						expect(viewOf(x), 'block ' + h + ': the view stays').to.deep.equal(
							view
						);
					}
					expect(
						w.absences,
						'fixture: one absence per side per block'
					).to.deep.equal([3, 3]);
				} finally {
					w.stop();
				}
			});

			it('R3. the candidate in the mempool, then at a height: nothing is sent (section 1: no absent observation; guard, green at base, R1 the control)', async () => {
				const w = await p7World(s, kind);
				const { x } = w;
				try {
					const before = sendsOf(x);
					let h = PAIR_HEIGHT + 7;
					for (let n = 0; n < 2; n++) await w.block(++h);
					const cand = candidateTx(x);
					const out = cand.outs[x.candIndex];
					for (const v of w.ws) {
						v.backend.setHistory(w.csh, [{ txid: x.cand, height: h + 1 }]);
						v.backend.coins.set(w.csh, [
							{
								txid: x.cand,
								outputIndex: x.candIndex,
								valueSat: out.value,
								height: h + 1
							}
						]);
					}
					for (let n = 0; n < 2; n++) await w.block(++h);
					const after = sendsOf(x);
					expect(
						[after[0] - before[0], after[1] - before[1]],
						'nothing sent'
					).to.deep.equal([0, 0]);
					expect(w.absences, 'no absent observation').to.deep.equal([0, 0]);
				} finally {
					w.stop();
				}
			});

			it("R11. a failed listUnspent, then a failed history read, reaches no absent observation and sends nothing (section 1's trigger, 6a NOTE-2; guard, green at base, R1 the control)", async () => {
				const w = await p7World(s, kind);
				const { x } = w;
				try {
					let h = PAIR_HEIGHT + 7;
					await w.block(h);
					dropped(w);
					const before = sendsOf(x);
					for (const v of w.ws) {
						const list = v.backend.listUnspent.bind(v.backend);
						sinon
							.stub(v.backend, 'listUnspent')
							.callsFake(
								(sh: string): ReturnType<typeof list> =>
									sh === w.csh
										? Promise.reject(new Error('listunspent down'))
										: list(sh)
							);
					}
					await w.block(++h);
					for (const v of w.ws) {
						(v.backend.listUnspent as sinon.SinonStub).restore();
						const history = v.backend.getScriptHashHistory.bind(v.backend);
						sinon
							.stub(v.backend, 'getScriptHashHistory')
							.callsFake(
								(sh: string): ReturnType<typeof history> =>
									sh === w.csh
										? Promise.reject(new Error('history down'))
										: history(sh)
							);
					}
					await w.block(++h);
					const after = sendsOf(x);
					expect(
						[after[0] - before[0], after[1] - before[1]],
						'nothing sent'
					).to.deep.equal([0, 0]);
					expect(w.absences, 'no absent observation').to.deep.equal([0, 0]);
				} finally {
					w.stop();
				}
			});
		});
});
