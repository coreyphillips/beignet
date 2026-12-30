/**
 * #2151 Step 5b, contract amendment v1.4 item 2 with item 1: an absence
 * counts only after the last sighting. The entry keeps the tip of the last
 * observation that found the funding on our lock block at the lock depth;
 * an absence at or below that tip does not count, and `reconcile` needs
 * two counted absences at rising tips. The regtest showed why: one
 * reorganisation gives a first absence that still carries the tip at
 * which the funding was just seen. After a restart the tip our own lock
 * saw (v1.4 item 1) is the sighting, and also the highest tip: an anchor
 * on another block below it is a lower tip (V11). Each case runs for a
 * confirmed entry
 * and an adopted, unconfirmed one, on both pairs; the other guard rules
 * are in asset-conversion-reorg-guard.test.ts.
 *
 * V12 (#2417) runs the engine's chain watcher as well: the depth the watcher
 * gives the candidate follows the noted absence.
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import {
	adoptBoth,
	adopted,
	confirmedRows,
	depthOf,
	DIRECTION,
	hasConversionLock,
	lockBoth,
	lockKinds,
	lockRun,
	lockSide,
	PAIRS,
	remine,
	settleLong,
	updateHeightOf,
	updatesReadyOf,
	type ILockRun
} from './helpers/conversion-lock';
import { watchCandidateOutput } from './helpers/conversion-two-exits';

type State = 'confirmed' | 'unconfirmed';

describe('Asset conversion reorganisation guard 2 (#2151 Step 5b, v1.4 item 2)', function () {
	this.timeout(180000);
	const s = scratch('conversion-reorg-guard-2-');
	after(() => s.release());

	/** A run whose giver is adopted: confirmed, or unconfirmed with a confirm that always throws (as asset-conversion-reorg-guard.test.ts). */
	async function adoptedRun(
		kind: (typeof PAIRS)[number],
		state: State
	): Promise<{ r: ILockRun; i: 0 | 1; tip: number }> {
		const r = await lockRun(s, kind);
		const i = r.G;
		if (state === 'confirmed') await adoptBoth(r);
		else {
			r.p.hosts[i].lockConfirm = (): never => {
				throw new Error('host busy');
			};
			await lockBoth(r, r.K);
			expect(adopted(r, i), 'adopted').to.equal(true);
			expect(confirmedRows(r, i), 'unconfirmed').to.deep.equal([]);
		}
		return { r, i, tip: r.chain.tipHeight };
	}

	for (const kind of PAIRS)
		for (const state of ['confirmed', 'unconfirmed'] as const)
			describe(`${kind} parent (${DIRECTION[kind]}), ${state} entry`, () => {
				it('V9. after a good anchor at tip T, absences at T and T + 1 write nothing, and a further absence at T + 2 writes reconcile', async () => {
					const { r, i, tip } = await adoptedRun(kind, state);
					expect(await lockSide(r, i, { tip }), 'the sighting').to.equal('ok');
					const rows = lockKinds(r, i);
					await lockSide(r, i, { tip, height: undefined });
					expect(lockKinds(r, i), 'at the sighting tip').to.deep.equal(rows);
					await lockSide(r, i, { tip: tip + 1, height: undefined });
					expect(lockKinds(r, i), 'the first counted').to.deep.equal(rows);
					await lockSide(r, i, { tip: tip + 2, height: undefined });
					expect(lockKinds(r, i)).to.deep.equal([...rows, 'reconcile']);
				});

				it("V10. after a restart our own lock's tip is the sighting: absences at it and one above write nothing, a further one writes reconcile", async () => {
					const { r, i } = await adoptedRun(kind, state);
					await r.p.restart(i);
					r.p.managers[i].restoreFinalOpeningBroadcasts();
					await settleLong(r.p);
					expect(
						hasConversionLock(r.p.managers[i], r.p.id, r.cand),
						'registered at the start'
					).to.equal(true);
					const floor = r.height + r.depth - 1;
					const rows = lockKinds(r, i);
					await lockSide(r, i, { tip: floor, height: undefined });
					await lockSide(r, i, { tip: floor + 1, height: undefined });
					expect(lockKinds(r, i), 'nothing written').to.deep.equal(rows);
					await lockSide(r, i, { tip: floor + 2, height: undefined });
					expect(lockKinds(r, i)).to.deep.equal([...rows, 'reconcile']);
				});

				it("V11 (v1.4 item 1, the diff review's D1). after a restart an anchor on another block at a tip below our own lock's tip writes nothing, and at that tip it reconciles", async () => {
					const { r, i } = await adoptedRun(kind, state);
					await r.p.restart(i);
					r.p.managers[i].restoreFinalOpeningBroadcasts();
					await settleLong(r.p);
					const floor = r.height + r.depth - 1;
					const rows = lockKinds(r, i);
					remine(r);
					expect(await lockSide(r, i, { tip: floor - 1 })).to.equal('ok');
					expect(lockKinds(r, i), 'a lower tip').to.deep.equal(rows);
					expect(await lockSide(r, i, { tip: floor })).to.equal('ok');
					expect(lockKinds(r, i)).to.deep.equal([...rows, 'reconcile']);
				});
			});

	for (const kind of PAIRS)
		it(`V12 (#2417). a view older than one without the candidate gives it no depth back, one at that tip does (${kind} parent, ${DIRECTION[kind]})`, async () => {
			const { r, i, tip: T } = await adoptedRun(kind, 'confirmed');
			const manager = r.p.managers[i];
			const { watcher, backend } = await watchCandidateOutput(r, i, r.height, {
				chain: r.chain,
				depth: r.depth
			});
			let tip = T,
				listed = true;
			const coins = backend.listUnspent.bind(backend);
			const history = backend.getScriptHashHistory.bind(backend);
			backend.listUnspent = async (sh): ReturnType<typeof coins> =>
				listed ? coins(sh) : [];
			backend.getScriptHashHistory = async (sh): ReturnType<typeof history> =>
				listed ? history(sh) : [];
			backend.getAssetSpliceInclusion = async (
				txid,
				height
			): Promise<{
				txid: string;
				blockHash: string;
				confirmations: number;
			}> => ({
				txid,
				blockHash: r.chain.hashAt(r.height),
				confirmations: tip - height + 1
			});
			// As the node does.
			watcher.on('funding:depth-lost', (id: Buffer, lost?: string): void =>
				manager.forgetFinalFundingConfirmation(id, lost)
			);
			/** The server's next words; whether the channel has depth and takes updates then. */
			const says = async (at: number, lists: boolean): Promise<boolean[]> => {
				tip = at;
				listed = lists;
				backend.newBlock(tip);
				for (let n = 0; n < 3; n++) await settleLong(r.p);
				return [
					depthOf(r, i),
					kind === 'plain'
						? updateHeightOf(r, i) !== undefined
						: updatesReadyOf(r, i)
				];
			};
			const open = [true, true],
				shut = [false, false];
			const rows = lockKinds(r, i);
			expect(await says(T + 1, true), 'listed').to.deep.equal(open);
			expect(await says(T + 2, false), 'left out').to.deep.equal(shut);
			expect(await says(T + 1, true), 'the older view').to.deep.equal(shut);
			expect(await says(T + 2, true), 'back at its tip').to.deep.equal(open);
			expect(await says(T + 3, false), 'left out again').to.deep.equal(shut);
			expect(await says(T + 2, true), 'older again').to.deep.equal(shut);
			expect(lockKinds(r, i)).to.deep.equal(rows);
			expect(await says(T + 4, false), 'held').to.deep.equal(shut);
			expect(lockKinds(r, i)).to.deep.equal([...rows, 'reconcile']);
			watcher.stop();
		});
});
