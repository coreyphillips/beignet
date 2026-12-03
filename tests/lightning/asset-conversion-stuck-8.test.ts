/**
 * #2151 Step 6c2, contract section 8 S1, S2, S3, S5, S6 and S7 (sections
 * 3.1 to 3.3): P8's stuck state, both sides adopted with
 * `conversion-confirmed`, then the candidate's block re-mined and both
 * reconciled, with a fake chain port per side; the stuck conflict is a
 * real double-spend of the giver's coin, 6 deep, fed through each side's
 * handle as the watcher's verdict. Each case runs on both pairs: the plain
 * parent (a conversion to an asset, an asset record) and the asset parent
 * (to bitcoin, a plain record).
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { scratch } from './helpers/channel-type-pairs';
import { internalHash } from './helpers/conversion-funding';
import {
	adoptBoth,
	DIRECTION,
	lockSide,
	PAIRS,
	remine
} from './helpers/conversion-lock';
import { digestOf } from './helpers/conversion-revert';
import {
	branchOf,
	recordedBranch,
	storedExitBytes,
	type IExitPair
} from './helpers/conversion-two-exits';
import {
	conflictLockRun,
	factsOf,
	inputsOf,
	isRequest,
	portOf
} from './helpers/conversion-conflict';
import {
	failHook,
	parentCommitmentOf,
	settleLong,
	stuckConflict,
	stuckRows,
	stuckRun,
	stuckVerdict,
	STUCK_TEXTS,
	type IStuckRun
} from './helpers/conversion-stuck';

/** The branches of side i's offered exits. */
const offered = (x: IExitPair, i: 0 | 1): string[] =>
	x.p.stores[i]
		.loadFinalFundingExits(x.p.id)
		.map((e): string => branchOf(x, e.exit))
		.sort();

/** Side i's release inputs, as the watches name them. */
const releaseIndices = (x: IExitPair, i: 0 | 1): number[] =>
	[...factsOf(x, i).localInputs, ...factsOf(x, i).peerInputs].sort(
		(a, b): number => a - b
	);

/** Side i's live watches of the candidate, by input index. */
const armedOf = (r: IStuckRun, i: 0 | 1): number[] =>
	portOf(r, i)
		.armedFor(r.p.id)
		.filter((w): boolean => w.candidate === r.cand)
		.map((w): number => w.inputIndex);

/** Both sides write their stuck row. */
async function stuckBoth(r: IStuckRun): Promise<void> {
	for (const i of [0, 1] as const) stuckVerdict(r, i);
	await settleLong(r.p);
	for (const i of [0, 1] as const)
		expect(
			stuckRows(r, i),
			'fixture: side ' + i + "'s stuck row"
		).to.have.length(1);
}

describe('Asset conversion stuck 8 (#2151 Step 6c2, S1 to S7: the stuck case after an adoption)', function () {
	this.timeout(150000);
	const s = scratch('conversion-stuck-8-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it("S1. after the reconcile each side watches its release's inputs with the candidate's txid; after the adoption and before the reconcile none (section 3.1, armReconciled at the reconcile)", async () => {
				const r = await conflictLockRun(s, kind);
				await adoptBoth(r);
				for (const i of [0, 1] as const)
					expect(
						armedOf(r, i),
						'control: side ' + i + ', adopted'
					).to.deep.equal([]);
				remine(r);
				for (const i of [0, 1] as const)
					expect(
						await lockSide(r, i, { report: false }),
						'fixture: side ' + i + ' reconciles'
					).to.equal('ok');
				for (const i of [0, 1] as const) {
					expect(armedOf(r, i), 'side ' + i + ', reconciled').to.deep.equal(
						releaseIndices(r, i)
					);
					const f = factsOf(r, i);
					for (const w of portOf(r, i).armedFor(r.p.id)) {
						const input = f.unsigned.ins[w.inputIndex];
						expect(
							[w.txid, w.vout, w.script],
							'side ' + i + ': input ' + w.inputIndex + "'s outpoint and script"
						).to.deep.equal([
							Buffer.from(input.hash).reverse().toString('hex'),
							input.index,
							f.scripts[w.inputIndex]
						]);
					}
				}
			});

			it("S2. a restart in that state arms the inputs again; after the stuck row a restart arms none (section 3.1, the start's call)", async () => {
				const r = await stuckRun(s, kind);
				const watches = (i: 0 | 1): number => portOf(r, i).watches.length;
				let mark = [watches(0), watches(1)];
				for (const i of [0, 1] as const) {
					await r.p.restart(i);
					r.p.managers[i].restoreFinalOpeningBroadcasts();
				}
				await settleLong(r.p);
				for (const i of [0, 1] as const)
					expect(
						watches(i) - mark[i],
						'side ' + i + ': armed at the start'
					).to.equal(releaseIndices(r, i).length);
				await stuckBoth(r);
				mark = [watches(0), watches(1)];
				for (const i of [0, 1] as const) {
					await r.p.restart(i);
					r.p.managers[i].restoreFinalOpeningBroadcasts();
				}
				await settleLong(r.p);
				for (const i of [0, 1] as const)
					expect(
						watches(i) - mark[i],
						'side ' + i + ': none after the row'
					).to.equal(0);
			});

			it('S3. a 6-deep verdict through the handle writes conversion-stuck on each side, reports the stuck text once, unwatches the inputs and sends no splice_conflict; a repeat writes and reports nothing (section 3.2)', async () => {
				const r = await stuckRun(s, kind);
				const conflict = stuckConflict(r);
				const mark = r.p.link.sent.length;
				const errors = [r.p.errors[0].length, r.p.errors[1].length];
				for (const i of [0, 1] as const) stuckVerdict(r, i, conflict);
				await settleLong(r.p);
				for (const i of [0, 1] as const) stuckVerdict(r, i, conflict);
				await settleLong(r.p);
				for (const i of [0, 1] as const) {
					expect(stuckRows(r, i), 'side ' + i + "'s row").to.deep.equal([
						{
							kind: 'conversion-stuck',
							digest: digestOf(r, i),
							conflictTxid: conflict.tx.getId(),
							inputIndex: conflict.index,
							height: conflict.height
						}
					]);
					expect(
						r.p.errors[i]
							.slice(errors[i])
							.filter((e): boolean => e.startsWith('Asset conversion')),
						'side ' + i + ': reported once'
					).to.deep.equal([STUCK_TEXTS.stuck]);
					expect(armedOf(r, i), 'side ' + i + ': unwatched').to.deep.equal([]);
					expect(
						portOf(r, i).unwatches.filter(
							(u): boolean => u.candidate === r.cand
						),
						'side ' + i + ': the unwatch'
					).to.have.length.at.least(1);
				}
				expect(
					r.p.link.sent.slice(mark).filter(isRequest),
					'no splice_conflict'
				).to.deep.equal([]);
			});

			it("S5. a verdict on the shared input, on an index the release lacks, or naming another candidate writes nothing; the verdict on the giver's coin then writes the row (section 3.2, the filter)", async () => {
				const r = await stuckRun(s, kind);
				const conflict = stuckConflict(r);
				for (const i of [0, 1] as const) {
					const shared = factsOf(r, i).sharedIndex;
					stuckVerdict(r, i, { ...conflict, index: shared });
					stuckVerdict(r, i, { ...conflict, index: 99 });
					stuckVerdict(r, i, conflict, 'ab'.repeat(32));
				}
				await settleLong(r.p);
				for (const i of [0, 1] as const)
					expect(stuckRows(r, i), 'side ' + i + ': nothing').to.deep.equal([]);
				expect(
					inputsOf(r, 0),
					"fixture: the giver's coin is an input"
				).to.include(conflict.index);
				for (const i of [0, 1] as const) stuckVerdict(r, i, conflict);
				await settleLong(r.p);
				for (const i of [0, 1] as const)
					expect(stuckRows(r, i), 'control: side ' + i).to.have.length(1);
			});

			it("S6. after the stuck row each side's exits list the parent and the record funding; the parent exit is requested by name and by outpoint, and its bytes are stored as the chosen exit (section 3.3, the offer)", async () => {
				const r = await stuckRun(s, kind);
				await stuckBoth(r);
				for (const i of [0, 1] as const) {
					expect(offered(r, i), 'side ' + i + ': offered').to.deep.equal([
						'candidate',
						'parent'
					]);
					const own = parentCommitmentOf(r, i).toHex();
					const byName = r.p.stores[i].requestFinalOpeningExit(
						r.p.id,
						internalHash(r.parent)
					);
					expect(byName.toString('hex'), 'side ' + i + ': by name').to.equal(
						own
					);
					expect(
						r.p.stores[i]
							.requestFinalOpeningExit(
								r.p.id,
								internalHash(r.parent),
								r.parentIndex
							)
							.toString('hex'),
						'side ' + i + ': by outpoint'
					).to.equal(own);
					expect(
						storedExitBytes(r.p.stores[i], r.p.id),
						'side ' + i + ': stored'
					).to.equal(own);
					expect(recordedBranch(r, i), 'side ' + i + ': recorded').to.equal(
						'parent'
					);
				}
			});

			it("S7. after the stuck row the default force close takes the parent: through forceClose on one side, through the final transport's failure hook on the other (section 3.3, observedFinalExit)", async () => {
				const r = await stuckRun(s, kind);
				await stuckBoth(r);
				const fc = r.p.managers[r.K].forceClose(
					r.p.channelId,
					Buffer.alloc(22, 1)
				);
				expect(fc.ok, 'the taker: forceClose goes').to.equal(true);
				const tx = (
					fc.actions.find((a): boolean => 'tx' in a) as { tx: Buffer }
				).tx;
				expect(branchOf(r, tx), 'the taker: on the parent').to.equal('parent');
				const sends = r.p.broadcasts[r.G].length;
				failHook(r, r.G, 'final protocol failure');
				await settleLong(r.p);
				expect(
					r.p.broadcasts[r.G]
						.slice(sends)
						.map((raw): string => branchOf(r, raw)),
					'the giver: the failure hook broadcasts its parent exit'
				).to.deep.equal(['parent']);
				expect(recordedBranch(r, r.G), 'the giver: recorded').to.equal(
					'parent'
				);
			});
		});
});
