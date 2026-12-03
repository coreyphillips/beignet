/**
 * #2151 Step 6c2, contract section 8 S8, S12, S16, S17 and S18 (sections
 * 3.1 and 3.3, v1.1 items 9 and 15) in P8's stuck state as in
 * asset-conversion-stuck-8, and H1 (section 2.4 as amended by v1.1 item
 * 5): every revert's member 14 call carries `cause: 'conflict'`, through
 * 6a's hook by cast, 6b's exchange and 6c1's unreleased-peer rule. S12 has
 * the stuck row's offer as its positive control in the same run; S16 is a
 * guard, green at base. S18b is the code worker's survivor pin of the
 * watches' follow rule. Each case runs on both pairs: the plain parent (a
 * conversion to an asset) and the asset parent (to bitcoin).
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { scratch } from './helpers/channel-type-pairs';
import { internalHash } from './helpers/conversion-funding';
import { DIRECTION, PAIRS } from './helpers/conversion-lock';
import { revertSide } from './helpers/conversion-revert';
import {
	branchOf,
	observedBranch,
	recordedBranch,
	report,
	type IExitPair
} from './helpers/conversion-two-exits';
import {
	CONFLICT_HEIGHT,
	deep,
	factsOf,
	portOf,
	revertedRows,
	verdictOn
} from './helpers/conversion-conflict';
import { cancelOn, cancelPair, castsOf } from './helpers/conversion-cancel';
import {
	PAIR_HEIGHT,
	revertContexts,
	settleLong,
	stuckRows,
	stuckRun,
	stuckVerdict,
	STUCK_BASE_TEXTS,
	type IStuckRun
} from './helpers/conversion-stuck';

const offered = (x: IExitPair, i: 0 | 1): string[] =>
	x.p.stores[i]
		.loadFinalFundingExits(x.p.id)
		.map((e): string => branchOf(x, e.exit))
		.sort();

const armedOf = (r: IStuckRun, i: 0 | 1): number[] =>
	portOf(r, i)
		.armedFor(r.p.id)
		.filter((w): boolean => w.candidate === r.cand)
		.map((w): number => w.inputIndex);

async function stuckBoth(r: IStuckRun): Promise<void> {
	for (const i of [0, 1] as const) stuckVerdict(r, i);
	await settleLong(r.p);
	for (const i of [0, 1] as const)
		expect(
			stuckRows(r, i),
			'fixture: side ' + i + "'s stuck row"
		).to.have.length(1);
}

const causesOf = (x: IExitPair, i: 0 | 1): unknown[] =>
	revertContexts(x, i).map((c): unknown => c.cause);

describe('Asset conversion stuck 9 (#2151 Step 6c2, S8, S12, S16 to S18 and H1)', function () {
	this.timeout(150000);
	const s = scratch('conversion-stuck-9-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it("S8. an exit requested on the record's funding before the stuck row moves to the parent at the next report, and never back; a switch that throws is contained and reported (section 3.3, the switch)", async () => {
				const r = await stuckRun(s, kind);
				for (const i of [0, 1] as const) {
					r.p.stores[i].requestFinalOpeningExit(r.p.id);
					expect(
						recordedBranch(r, i),
						'fixture: side ' + i + ' on the record'
					).to.equal('candidate');
				}
				await stuckBoth(r);
				const store = r.p.stores[r.G];
				const request = store.requestFinalOpeningExit.bind(store);
				const stub = sinon
					.stub(store, 'requestFinalOpeningExit')
					.throws(new Error('disk I/O error'));
				const errors = r.p.errors[r.G].length;
				expect(
					(): void => report(r, r.G, r.parent, PAIR_HEIGHT - 10),
					'contained'
				).to.not.throw();
				expect(r.p.errors[r.G].slice(errors), 'reported').to.include(
					STUCK_BASE_TEXTS.switchFailed + 'disk I/O error'
				);
				stub.restore();
				expect(request, 'fixture').to.be.a('function');
				for (const i of [0, 1] as const) {
					const sends = r.p.broadcasts[i].length;
					report(r, i, r.parent, PAIR_HEIGHT - 10);
					expect(recordedBranch(r, i), 'side ' + i + ': moved').to.equal(
						'parent'
					);
					expect(
						r.p.broadcasts[i]
							.slice(sends)
							.map((raw): string => branchOf(r, raw)),
						'side ' + i + ': its parent exit broadcast'
					).to.deep.equal(['parent']);
					report(r, i, r.cand, PAIR_HEIGHT + 1);
					report(r, i, r.parent, PAIR_HEIGHT - 10);
					expect(recordedBranch(r, i), 'side ' + i + ': never back').to.equal(
						'parent'
					);
				}
			});

			it("S12. a reconcile with no stuck row offers no parent exit: the exits are the record funding's, a request of the parent is refused and the default is not the parent; the stuck row then offers it (section 3.3, P8)", async () => {
				const r = await stuckRun(s, kind);
				for (const i of [0, 1] as const) {
					expect(offered(r, i), 'side ' + i + ': offered').to.deep.equal([
						'candidate'
					]);
					let refusal = 'ok';
					try {
						r.p.stores[i].requestFinalOpeningExit(
							r.p.id,
							internalHash(r.parent)
						);
					} catch (e) {
						refusal = (e as Error).message;
					}
					expect(refusal, 'side ' + i + ': refused').to.equal(
						STUCK_BASE_TEXTS.exitMismatch
					);
					expect(
						observedBranch(r, i),
						'side ' + i + ': not the parent'
					).to.not.equal('parent');
				}
				await stuckBoth(r);
				for (const i of [0, 1] as const)
					expect(offered(r, i), 'control: side ' + i).to.deep.equal([
						'candidate',
						'parent'
					]);
			});

			it('S16. in the stuck state a cancel still answers "This channel has no released asset conversion to cancel" (P8; guard, green at base)', async () => {
				const r = await stuckRun(s, kind);
				for (const i of [0, 1] as const) stuckVerdict(r, i);
				await settleLong(r.p);
				for (const i of [0, 1] as const)
					expect((await cancelOn(r, i)).error, 'side ' + i).to.equal(
						STUCK_BASE_TEXTS.noReleased
					);
			});

			it("S17. a start before the stuck row sends the reconciled candidate once per side (5b); a start after it sends none (v1.1 item 9, the lock's rebroadcast)", async () => {
				const r = await stuckRun(s, kind);
				const restart = async (): Promise<number[]> => {
					const mark = [castsOf(r, 0, r.cand), castsOf(r, 1, r.cand)];
					for (const i of [0, 1] as const) {
						await r.p.restart(i);
						r.p.managers[i].restoreFinalOpeningBroadcasts();
					}
					await settleLong(r.p);
					return [
						castsOf(r, 0, r.cand) - mark[0],
						castsOf(r, 1, r.cand) - mark[1]
					];
				};
				expect(await restart(), 'control: once per side').to.deep.equal([1, 1]);
				await stuckBoth(r);
				expect(await restart(), 'after the stuck row: none').to.deep.equal([
					0, 0
				]);
			});

			it('S18. the reconciled candidate back at a height drops its input watches, and gone again arms them (v1.1 item 15)', async () => {
				const r = await stuckRun(s, kind);
				for (const i of [0, 1] as const)
					expect(
						armedOf(r, i),
						'fixture: side ' + i + ' armed'
					).to.have.length.greaterThan(0);
				const unwatches = [0, 1].map(
					(i): number => portOf(r, i as 0 | 1).unwatches.length
				);
				for (const i of [0, 1] as const) report(r, i, r.cand, PAIR_HEIGHT + 1);
				for (const i of [0, 1] as const) {
					expect(armedOf(r, i), 'side ' + i + ': dropped').to.deep.equal([]);
					expect(
						portOf(r, i).unwatches.length - unwatches[i],
						'side ' + i + ': one unwatch'
					).to.equal(1);
				}
				for (const i of [0, 1] as const) report(r, i, r.cand, undefined);
				for (const i of [0, 1] as const)
					expect(armedOf(r, i), 'side ' + i + ': armed again').to.deep.equal(
						[...factsOf(r, i).localInputs, ...factsOf(r, i).peerInputs].sort(
							(a, b): number => a - b
						)
					);
			});

			it("S18b. the reconciled candidate's input watches stay at its report in the mempool and at another funding's report at a height; its own report at a height then drops them (v1.1 item 15; the survivor pins of s-follow-mempool and s-follow-candidate)", async () => {
				const r = await stuckRun(s, kind);
				const armed = [0, 1].map((i): number[] => armedOf(r, i as 0 | 1));
				for (const i of [0, 1] as const)
					expect(
						armed[i],
						'fixture: side ' + i + ' armed'
					).to.have.length.greaterThan(0);
				const unwatches = [0, 1].map(
					(i): number => portOf(r, i as 0 | 1).unwatches.length
				);
				for (const i of [0, 1] as const) report(r, i, r.cand, 0, true);
				for (const i of [0, 1] as const) {
					expect(
						armedOf(r, i),
						'side ' + i + ': kept in the mempool'
					).to.deep.equal(armed[i]);
					expect(
						portOf(r, i).unwatches.length - unwatches[i],
						'side ' + i + ': no unwatch in the mempool'
					).to.equal(0);
				}
				for (const i of [0, 1] as const)
					report(r, i, r.parent, PAIR_HEIGHT - 10);
				for (const i of [0, 1] as const) {
					expect(
						armedOf(r, i),
						'side ' + i + ": kept at the parent's report"
					).to.deep.equal(armed[i]);
					expect(
						portOf(r, i).unwatches.length - unwatches[i],
						'side ' + i + ": no unwatch at the parent's report"
					).to.equal(0);
				}
				for (const i of [0, 1] as const) report(r, i, r.cand, PAIR_HEIGHT + 1);
				for (const i of [0, 1] as const)
					expect(
						armedOf(r, i),
						'side ' + i + ': control, dropped'
					).to.deep.equal([]);
			});

			it("H1. every revert's member 14 call carries cause conflict: 6a's hook by cast, 6b's exchange, and 6c1's unreleased-peer rule (section 2.4, v1.1 item 5)", async () => {
				const a = await cancelPair(s, kind);
				expect(await revertSide(a, a.G), "fixture: 6a's hook").to.equal('ok');
				await settleLong(a.p);
				expect(causesOf(a, a.G), "6a's hook").to.deep.equal(['conflict']);
				const b = await cancelPair(s, kind);
				const index = factsOf(b, b.G).localInputs[0];
				for (const i of [b.G, b.K])
					portOf(b, i).answer = deep(index, CONFLICT_HEIGHT);
				verdictOn(b, b.G, 'cd'.repeat(32), index);
				await settleLong(b.p);
				for (const i of [0, 1] as const) {
					expect(
						revertedRows(b, i),
						"fixture: 6b's exchange, side " + i
					).to.have.length(1);
					expect(causesOf(b, i), "6b's exchange, side " + i).to.deep.equal([
						'conflict'
					]);
				}
				const c = await cancelPair(s, kind, {}, { shape: 'unreleased' });
				verdictOn(c, c.G, 'cd'.repeat(32), factsOf(c, c.G).localInputs[0]);
				await settleLong(c.p);
				expect(revertedRows(c, c.G), "fixture: 6c1's rule").to.have.length(1);
				expect(causesOf(c, c.G), "6c1's unreleased peer").to.deep.equal([
					'conflict'
				]);
			});
		});
});
