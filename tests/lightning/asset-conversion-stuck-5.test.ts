/**
 * #2151 Step 6c2, contract section 8 PC3 to PC12 (sections 2.3 to 2.5 as
 * amended by v1.1 items 2 and 5): P9's world, a released conversion whose
 * parent the taker's commitment at N closes, reported to both managers
 * through `handleFundingSpent` at each block as the watcher's spend scan of
 * the parent does (first in the mempool, then confirmed). These reports
 * carry no report mark, so they count at the manager's tip (v1.2 item 1).
 * PC3 is a guard, green at base, with PC4 its positive control in the same
 * run. PC4b is the code worker's survivor pin of section 2.3's step 7,
 * which the code leaves out. Each case runs on both pairs: the plain parent
 * (a conversion to an asset) and the asset parent (to bitcoin).
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { ChannelState } from '../../src/lightning/channel/types';
import { scratch } from './helpers/channel-type-pairs';
import { refusesClose } from './helpers/conversion-funding';
import {
	DIRECTION,
	hasConversionLock,
	PAIRS,
	quietOf
} from './helpers/conversion-lock';
import {
	branchOf,
	closeOf,
	hasDepth,
	listedState
} from './helpers/conversion-two-exits';
import {
	digestOf,
	lastAttemptRow,
	releasedAttemptOf
} from './helpers/conversion-revert';
import { factsOf, portOf } from './helpers/conversion-conflict';
import { cancelPortOf, castsOf } from './helpers/conversion-cancel';
import {
	entryOf,
	holds,
	p9Depth,
	p9Mempool,
	p9World,
	parentClosedRows,
	reservedHeld,
	revertContexts,
	rowsOf,
	settleLong,
	STUCK_BASE_TEXTS,
	STUCK_TEXTS,
	type IP9World
} from './helpers/conversion-stuck';

/** Each side's counts: candidate and cancel sends, lookups, and input watch calls. */
function counts(w: IP9World): number[][] {
	const { x } = w;
	return [0, 1].map((n): number[] => {
		const i = n as 0 | 1;
		return [
			castsOf(x, i, x.cand),
			w.cancelTxid ? castsOf(x, i, w.cancelTxid) : 0,
			cancelPortOf(x, i).finds.length,
			portOf(x, i).watches.length
		];
	});
}
const since = (now: number[][], then: number[][]): number[][] =>
	now.map((row, i): number[] => row.map((v, k): number => v - then[i][k]));

/** What stays as it was from the mempool close through 5 deep (P9). */
function expectLive(w: IP9World, what: string): void {
	const { x } = w;
	for (const i of [0, 1] as const) {
		expect(
			parentClosedRows(x, i),
			what + ': side ' + i + ', no row'
		).to.deep.equal([]);
		expect(reservedHeld(x, i), what + ': side ' + i + "'s coin held").to.equal(
			1
		);
		expect(
			portOf(x, i).armedFor(x.p.id).length,
			what + ': side ' + i + "'s inputs watched"
		).to.equal(
			factsOf(x, i).localInputs.length + factsOf(x, i).peerInputs.length
		);
		expect(entryOf(x, i), what + ': side ' + i + "'s entry").to.not.equal(
			undefined
		);
	}
	if (w.mode === 'timer')
		expect(entryOf(x, x.G)?.timer, what + ": the giver's timer").to.equal(true);
}

/** The ladder through 6 deep; the row is then on both sides. */
async function toTheRow(w: IP9World): Promise<void> {
	await p9Mempool(w);
	for (const d of [1, 5, 6]) await p9Depth(w, d);
}

describe('Asset conversion stuck 5 (#2151 Step 6c2, PC3 to PC12: the parent close, P9)', function () {
	this.timeout(150000);
	const s = scratch('conversion-stuck-5-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it("PC3. the mempool close, 1 and 5 deep write nothing and keep the reservations, the input watches, the giver's timer and the taker's cancel each block; the giver's lookup runs at the mempool close and stops from 1 deep (section 2.3's table, P9; guard, green at base, PC4 the control)", async () => {
				const w = await p9World(s, kind, 'timer');
				let mark = counts(w);
				await p9Mempool(w);
				expectLive(w, 'mempool');
				for (const d of [1, 5]) {
					mark = counts(w);
					await p9Depth(w, d);
					expectLive(w, d + ' deep');
					expect(
						since(counts(w), mark)[w.x.K][1],
						d + " deep: the taker's cancel once"
					).to.equal(1);
				}
				const l = await p9World(s, kind, 'lookup');
				mark = counts(l);
				await p9Mempool(l);
				expect(
					since(counts(l), mark)[l.x.G][2],
					'the mempool close: one lookup'
				).to.equal(1);
				expectLive(l, 'lookup mode, mempool');
				mark = counts(l);
				for (const d of [1, 2, 5]) await p9Depth(l, d);
				expect(
					since(counts(l), mark)[l.x.G][2],
					'from 1 deep: no lookup'
				).to.equal(0);
				expectLive(l, 'lookup mode, 5 deep');
			});

			it("PC4. at 6 deep, on both sides: conversion-parent-closed with the close's txid and its block height (section 2.3, the check in handleFundingSpent)", async () => {
				const w = await p9World(s, kind, 'timer');
				await toTheRow(w);
				for (const i of [0, 1] as const)
					expect(parentClosedRows(w.x, i), 'side ' + i).to.deep.equal([
						{
							kind: 'conversion-parent-closed',
							digest: digestOf(w.x, i),
							closeTxid: w.close.getId(),
							height: w.H
						}
					]);
			});

			it('PC4b. at the row each side still lists the channel FORCE_CLOSED, holds the close and has no depth: nothing reads the depth again there (section 2.3 step 7, left out; the survivor pin of pc-depth-update)', async () => {
				const w = await p9World(s, kind, 'timer');
				await toTheRow(w);
				for (const i of [0, 1] as const) {
					expect(parentClosedRows(w.x, i), 'fixture: side ' + i).to.have.length(
						1
					);
					expect(listedState(w.x, i), 'side ' + i + ': listed').to.equal(
						ChannelState.FORCE_CLOSED
					);
					expect(
						closeOf(w.x.p.managers[i], w.x.p.id)?.txid,
						'side ' + i + ': the close'
					).to.equal(w.close.getId());
					expect(hasDepth(w.x, i), 'side ' + i + ': no depth').to.equal(false);
				}
			});

			it('PC5. at the row each side closes its attempt record with "Asset conversion ended by a parent close" (section 2.3 step 3)', async () => {
				const w = await p9World(s, kind, 'timer');
				for (const i of [0, 1] as const)
					expect(
						lastAttemptRow(w.x, i).kind,
						'fixture: side ' + i + ' open'
					).to.equal('conversion-attempt');
				await toTheRow(w);
				for (const i of [0, 1] as const)
					expect(lastAttemptRow(w.x, i), 'side ' + i).to.deep.include({
						kind: 'conversion-withdrawn',
						reason: STUCK_TEXTS.reason,
						attempt: releasedAttemptOf(w.x, i)
					});
			});

			it("PC6. at the row the released entry goes: quiet ends, the close refusal goes, the giver's timer is cleared, the lock entry goes and the candidate's exit is no longer offered (section 2.3 steps 4 and 6, section 2.2's table)", async () => {
				const w = await p9World(s, kind, 'timer');
				const { x } = w;
				await p9Mempool(w);
				await p9Depth(w, 5);
				for (const i of [0, 1] as const) {
					expect(quietOf(x, i), 'fixture: side ' + i + ' quiet').to.equal(true);
					expect(
						refusesClose(x.p.managers[i], x.p.id),
						'fixture: side ' + i + ' refuses a close'
					).to.be.a('string');
				}
				const giver = (
					x.p.managers[x.G] as unknown as {
						assetConversion: { released: Map<string, { timer?: unknown }> };
					}
				).assetConversion.released.get(x.p.id);
				expect(giver?.timer, "fixture: the giver's timer").to.not.equal(
					undefined
				);
				await p9Depth(w, 6);
				expect(giver?.timer, "the giver's timer cleared").to.equal(undefined);
				for (const i of [0, 1] as const) {
					expect(entryOf(x, i), 'side ' + i + ': no entry').to.equal(undefined);
					expect(
						hasConversionLock(x.p.managers[i], x.p.id, x.cand),
						'side ' + i + ': no lock entry'
					).to.equal(false);
					expect(
						x.p.stores[i]
							.loadFinalFundingExits(x.p.id)
							.map((e): string => branchOf(x, e.exit)),
						'side ' + i + ": the candidate's exit no longer offered"
					).to.not.include('candidate');
					expect(quietOf(x, i), 'side ' + i + ': quiet ends').to.equal(false);
					expect(
						refusesClose(x.p.managers[i], x.p.id),
						'side ' + i + ': no close refusal'
					).to.equal(undefined);
				}
			});

			it("PC7. at the row each side unwatches its candidate's inputs through the port (section 2.3 step 4, dropConflict)", async () => {
				const w = await p9World(s, kind, 'timer');
				const { x } = w;
				await p9Mempool(w);
				await p9Depth(w, 5);
				const unwatches = [0, 1].map(
					(i): number => portOf(x, i as 0 | 1).unwatches.length
				);
				await p9Depth(w, 6);
				for (const i of [0, 1] as const) {
					expect(
						portOf(x, i).armedFor(x.p.id),
						'side ' + i + ': none armed'
					).to.deep.equal([]);
					expect(
						portOf(x, i).unwatches.slice(unwatches[i]),
						'side ' + i + ': the unwatch'
					).to.deep.equal([{ id: x.p.id, candidate: x.cand }]);
				}
			});

			it("PC8. at the row each side's reserved coin leaves the held set, and so does the input the taker's recorded cancel added (section 2.2's table, Q9)", async () => {
				const w = await p9World(s, kind, 'timer', true);
				const { x } = w;
				const added = w.coin!.getId() + ':0';
				await p9Mempool(w);
				await p9Depth(w, 5);
				expect(
					holds(x, x.K, added),
					"fixture: the cancel's input held"
				).to.equal(true);
				await p9Depth(w, 6);
				for (const i of [0, 1] as const)
					expect(reservedHeld(x, i), 'side ' + i + "'s coin").to.equal(0);
				expect(holds(x, x.K, added), "the cancel's added input").to.equal(
					false
				);
			});

			it("PC9. the taker's cancel goes once more at the 6-deep tip, before the row; the row voids each side's candidate and the taker's cancel; from the next block no cancel and no lookup (section 2.3 step 5, v1.1 item 2)", async () => {
				const w = await p9World(s, kind, 'timer');
				const { x } = w;
				await p9Mempool(w);
				await p9Depth(w, 5);
				const voids: string[][][] = [[], []];
				for (const i of [0, 1] as const)
					x.p.managers[i].on('broadcast:void', (txids: string[]): void => {
						voids[i].push([...txids]);
					});
				let mark = counts(w);
				await p9Depth(w, 6);
				expect(since(counts(w), mark)[x.K][1], 'at 6 deep, once').to.equal(1);
				expect(voids[x.G], "the giver's void: its candidate").to.deep.equal([
					[x.cand]
				]);
				expect(
					voids[x.K],
					"the taker's void: its candidate and its cancel"
				).to.deep.equal([[x.cand, w.cancelTxid]]);
				mark = counts(w);
				await p9Depth(w, 7);
				await p9Depth(w, 8);
				expect(
					since(counts(w), mark).map((c): number[] => [c[1], c[2]]),
					'from 7 deep: no cancel, no lookup'
				).to.deep.equal([
					[0, 0],
					[0, 0]
				]);
			});

			it('PC10. "Asset conversion ended by a close of its parent" is reported once per side at the row; a restart does not repeat it (section 2.5)', async () => {
				const w = await p9World(s, kind, 'timer');
				const { x } = w;
				await toTheRow(w);
				await p9Depth(w, 7);
				for (const i of [0, 1] as const)
					expect(
						x.p.errors[i].filter(
							(e): boolean => e === STUCK_TEXTS.parentClosed
						),
						'side ' + i + ': once'
					).to.have.length(1);
				for (const i of [0, 1] as const) {
					await x.p.restart(i);
					x.p.managers[i].restoreFinalOpeningBroadcasts();
				}
				await settleLong(x.p);
				await p9Depth(w, 8);
				for (const i of [0, 1] as const)
					expect(
						x.p.errors[i].filter(
							(e): boolean => e === STUCK_TEXTS.parentClosed
						),
						'side ' + i + ': still once'
					).to.have.length(1);
			});

			it("PC11. member 14 once per side with cause parent-close: the close's txid and height, the candidate's shared input, localInput false, and the revert's other fields (section 2.4, v1.1 item 5)", async () => {
				const w = await p9World(s, kind, 'timer');
				const { x } = w;
				await toTheRow(w);
				await settleLong(x.p);
				for (const i of [0, 1] as const)
					expect(revertContexts(x, i), 'side ' + i).to.deep.equal([
						{
							cause: 'parent-close',
							channelId: x.p.id,
							peer: x.p.nodeIds[(1 - i) as 0 | 1],
							attempt: releasedAttemptOf(x, i),
							direction: DIRECTION[kind],
							finalDigest: digestOf(x, i),
							fundingTxid: x.cand,
							fundingOutputIndex: x.candIndex,
							conflictTxid: w.close.getId(),
							conflictHeight: w.H,
							inputIndex: factsOf(x, i).sharedIndex,
							localInput: false
						}
					]);
				for (const i of [0, 1] as const)
					expect(
						rowsOf(x, i, 'conversion-revert-told'),
						'side ' + i + ': told'
					).to.have.length(1);
			});

			it('PC12. the host throws once: "Asset conversion host revert failed: <message>" is reported, nothing is marked told, the next start tells it, and the start after that does not (section 2.4)', async () => {
				const w = await p9World(s, kind, 'timer');
				const { x } = w;
				let thrown = 0;
				x.p.hosts[x.G].lockRevert = (): void => {
					if (thrown++ === 0) throw new Error('host down');
				};
				await toTheRow(w);
				await settleLong(x.p);
				expect(
					x.p.errors[x.G].filter(
						(e): boolean => e === STUCK_BASE_TEXTS.hostFailed + 'host down'
					),
					'reported once'
				).to.have.length(1);
				expect(
					rowsOf(x, x.G, 'conversion-revert-told'),
					'not told'
				).to.deep.equal([]);
				const calls = (): number =>
					revertContexts(x, x.G).filter(
						(c): boolean => c.cause === 'parent-close'
					).length;
				expect(calls(), 'one call').to.equal(1);
				await x.p.restart(x.G);
				await settleLong(x.p);
				expect(calls(), 'told at the next start').to.equal(2);
				expect(rowsOf(x, x.G, 'conversion-revert-told'), 'told').to.have.length(
					1
				);
				await x.p.restart(x.G);
				await settleLong(x.p);
				expect(calls(), 'never again').to.equal(2);
			});
		});
});
