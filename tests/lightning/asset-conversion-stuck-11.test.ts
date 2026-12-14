/**
 * #2151 Step 6c2, contract section 8, the probe-E forms (v1.1 item 3, v1.2
 * items 2, 5, 6 and 7): S1-E, S2-E, S3-E, S6-E, S7-E, S8-E, S12-E, S15-E,
 * S16-E, S17-E (a start and a reconnect after the stuck row) and S17b,
 * with the code worker's survivor pin S18-E.
 * Probe E's world with v1.2 item 2's two-coin recipe: both hosts'
 * confirmation throws, both lock, absences at three rising tips, then
 * `dropCandidate` on each side. Only the taker adopts, with no
 * `conversion-confirmed`, so its released entry stays live; the giver
 * keeps its `local`. The stuck conflict spends the giver's coin. S16-E and
 * S17b are guards, green at base. Each case runs on both pairs: the plain
 * parent (a conversion to an asset) and the asset parent (to bitcoin).
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { scratch } from './helpers/channel-type-pairs';
import { internalHash, isTxSignatures } from './helpers/conversion-funding';
import {
	adopted,
	DIRECTION,
	lockKinds,
	lockSide,
	PAIRS,
	remine
} from './helpers/conversion-lock';
import { digestOf } from './helpers/conversion-revert';
import {
	branchOf,
	forceExit,
	observedBranch,
	recordedBranch,
	report,
	type IExitPair
} from './helpers/conversion-two-exits';
import {
	conflictLockRun,
	conflictRows,
	factsOf,
	isRequest,
	portOf
} from './helpers/conversion-conflict';
import {
	cancelFor,
	cancelled,
	cancelOn,
	cancelPortOf,
	castsOf,
	coinInput,
	contextInputs,
	hostAnswers,
	hostCoin
} from './helpers/conversion-cancel';
import type { IConversionCancelSigned } from './helpers/conversion-managers';
import {
	confirmDown,
	entryOf,
	eWorld,
	holds,
	PAIR_HEIGHT,
	reservedHeld,
	revertContexts,
	settleLong,
	stuckConflict,
	stuckRows,
	STUCK_BASE_TEXTS,
	STUCK_TEXTS,
	type IEWorld
} from './helpers/conversion-stuck';
import { handleOf } from './helpers/conversion-conflict';

const offered = (x: IExitPair, i: 0 | 1): string[] =>
	x.p.stores[i]
		.loadFinalFundingExits(x.p.id)
		.map((e): string => branchOf(x, e.exit))
		.sort();

const releaseIndices = (x: IExitPair, i: 0 | 1): number[] =>
	[...factsOf(x, i).localInputs, ...factsOf(x, i).peerInputs].sort(
		(a, b): number => a - b
	);

/** Side i's input watch calls for the candidate since `mark`. */
const watchCalls = (x: IEWorld, i: 0 | 1, mark = 0): number =>
	portOf(x, i)
		.watches.slice(mark)
		.filter((w): boolean => w.candidate === x.cand).length;

/** The stuck conflict on the giver's coin. */
const giverConflict = (x: IEWorld): ReturnType<typeof stuckConflict> =>
	stuckConflict(x, factsOf(x, x.G).localInputs[0]);

/** Side i's watcher reports the conflict 6 deep through its handle. */
function verdict(x: IEWorld, i: 0 | 1, c = giverConflict(x)): void {
	handleOf(x, i).verdict(x.p.id, x.cand, c.tx.getId(), c.index, c.height);
}

/** The taker writes its stuck row. */
async function takerStuck(x: IEWorld): Promise<void> {
	verdict(x, x.K);
	await settleLong(x.p);
	expect(stuckRows(x, x.K), "fixture: the taker's stuck row").to.have.length(1);
}

/** Side i restarts and runs its start's broadcasts and watches. */
async function restart(x: IEWorld, i: 0 | 1): Promise<void> {
	await x.p.restart(i);
	x.p.managers[i].restoreFinalOpeningBroadcasts();
	await settleLong(x.p);
}

describe('Asset conversion stuck 11 (#2151 Step 6c2, the probe-E forms: an adoption with no conversion-confirmed)', function () {
	this.timeout(150000);
	const s = scratch('conversion-stuck-11-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it("S1-E. the taker's inputs are watched by its live entry before and after the reconcile, and armReconciled adds no second watch, also after a restart (v1.1 item 3, change 3)", async () => {
				let locked = 0;
				const x = await eWorld(s, kind, {}, undefined, (y): void => {
					locked = portOf(y, y.K).watches.length;
				});
				expect(adopted(x, x.K), 'fixture: the taker adopted').to.equal(true);
				expect(lockKinds(x, x.K).at(-1), 'fixture: reconciled').to.equal(
					'reconcile'
				);
				expect(adopted(x, x.G), 'fixture: the giver did not').to.equal(false);
				expect(entryOf(x, x.K), "fixture: the taker's entry").to.not.equal(
					undefined
				);
				const indices = releaseIndices(x, x.K);
				expect(
					portOf(x, x.K)
						.armedFor(x.p.id)
						.map((w): number => w.inputIndex),
					'armed'
				).to.deep.equal(indices);
				expect(
					watchCalls(x, x.K, locked),
					'the reconcile adds no second watch'
				).to.equal(0);
				const mark = portOf(x, x.K).watches.length;
				await restart(x, x.K);
				expect(
					watchCalls(x, x.K, mark),
					'after a restart, one per input'
				).to.equal(indices.length);
			});

			it("S18-E. after the reconcile the taker's candidate reported at a height leaves its live entry's input watches: the reconciled watches' follow rule drops none it did not arm (v1.1 items 3 and 15; the survivor pin of s-follow-live)", async () => {
				const x = await eWorld(s, kind);
				expect(entryOf(x, x.K), "fixture: the taker's entry").to.not.equal(
					undefined
				);
				const indices = releaseIndices(x, x.K);
				const armed = (): number[] =>
					portOf(x, x.K)
						.armedFor(x.p.id)
						.filter((w): boolean => w.candidate === x.cand)
						.map((w): number => w.inputIndex);
				expect(armed(), 'fixture: armed').to.deep.equal(indices);
				const unwatches = portOf(x, x.K).unwatches.length;
				report(x, x.K, x.cand, PAIR_HEIGHT + 2);
				await settleLong(x.p);
				expect(armed(), 'kept').to.deep.equal(indices);
				expect(
					portOf(x, x.K).unwatches.length - unwatches,
					'no unwatch'
				).to.equal(0);
			});

			it('S2-E. after the stuck row a start of the taker arms no input watch (v1.1 item 3, change 7)', async () => {
				const x = await eWorld(s, kind);
				await takerStuck(x);
				const mark = portOf(x, x.K).watches.length;
				await restart(x, x.K);
				expect(watchCalls(x, x.K, mark), 'none').to.equal(0);
			});

			it('S3-E. the 6-deep verdict: the taker writes conversion-stuck, not conversion-conflict, reports the stuck text once and sends no splice_conflict; the giver writes conversion-conflict and sends no request (v1.1 item 3)', async () => {
				const x = await eWorld(s, kind);
				const c = giverConflict(x);
				const mark = x.p.link.sent.length;
				const errors = x.p.errors[x.K].length;
				for (const i of [0, 1] as const) verdict(x, i, c);
				await settleLong(x.p);
				expect(stuckRows(x, x.K), 'the taker: the stuck row').to.deep.equal([
					{
						kind: 'conversion-stuck',
						digest: digestOf(x, x.K),
						conflictTxid: c.tx.getId(),
						inputIndex: c.index,
						height: c.height
					}
				]);
				expect(
					conflictRows(x, x.K),
					'the taker: no conflict row'
				).to.deep.equal([]);
				expect(
					x.p.errors[x.K]
						.slice(errors)
						.filter((e): boolean => e.startsWith('Asset conversion')),
					'the taker: reported once'
				).to.deep.equal([STUCK_TEXTS.stuck]);
				expect(
					conflictRows(x, x.G),
					'the giver: its conflict row'
				).to.have.length(1);
				expect(stuckRows(x, x.G), 'the giver: no stuck row').to.deep.equal([]);
				expect(
					x.p.link.sent.slice(mark).filter(isRequest),
					'no request'
				).to.deep.equal([]);
			});

			it('S6-E and S7-E. after the stuck row the taker offers its parent exit, and its default force close takes it through the released entry (v1.1 item 3, change 5)', async () => {
				const x = await eWorld(s, kind);
				expect(offered(x, x.K), 'fixture: not offered before').to.not.include(
					'parent'
				);
				await takerStuck(x);
				expect(offered(x, x.K), 'offered').to.include('parent');
				expect(forceExit(x, x.K), 'the default').to.deep.equal({
					ok: true,
					branch: 'parent'
				});
			});

			it("S8-E. an exit the taker requested on the record's funding before the stuck row moves to the parent at the next report, in the released branch (v1.1 item 3, change 6)", async () => {
				const x = await eWorld(s, kind);
				x.p.stores[x.K].requestFinalOpeningExit(x.p.id, internalHash(x.cand));
				expect(recordedBranch(x, x.K), 'fixture: on the record').to.equal(
					'candidate'
				);
				await takerStuck(x);
				report(x, x.K, x.parent, PAIR_HEIGHT - 10);
				expect(recordedBranch(x, x.K), 'moved').to.equal('parent');
			});

			it('S12-E. a reconcile with no verdict offers no parent exit, and the default is not the parent (v1.1 item 3)', async () => {
				const x = await eWorld(s, kind);
				expect(offered(x, x.K), 'not offered').to.not.include('parent');
				expect(observedBranch(x, x.K), 'not the default').to.not.equal(
					'parent'
				);
			});

			it("S15-E. the taker cancelled with a host-added input before its lock, then adopted: its stuck row frees its own coin and the cancel's added input, and member 14 hears cause stuck with localInput false (v1.1 item 3, change 4; v1.2 item 5)", async () => {
				let added = '';
				const x = await eWorld(s, kind, {}, async (y): Promise<void> => {
					const coin = hostCoin('6c2 s15e ' + kind, 50_000n);
					added = coin.getId() + ':0';
					cancelPortOf(y, y.K).offer(coin);
					hostAnswers(
						y,
						y.K,
						(ctx): IConversionCancelSigned =>
							cancelFor(ctx, [...contextInputs(ctx), coinInput(coin)])
					);
					await cancelled(y, y.K);
				});
				expect(adopted(x, x.K), 'fixture: the taker adopted').to.equal(true);
				expect(reservedHeld(x, x.K), 'fixture: its coin held').to.equal(1);
				expect(
					holds(x, x.K, added),
					"fixture: the cancel's input held"
				).to.equal(true);
				await takerStuck(x);
				await settleLong(x.p);
				expect(reservedHeld(x, x.K), 'its coin freed').to.equal(0);
				expect(holds(x, x.K, added), "the cancel's input freed").to.equal(
					false
				);
				expect(
					revertContexts(x, x.K).map((c): unknown => [c.cause, c.localInput]),
					'member 14'
				).to.deep.equal([['stuck', false]]);
			});

			it('S16-E. a cancel answers by its first refusal: both sides "Asset conversion cannot be cancelled once its lock is on disk" in the two-coin world, and the taker this side\'s no-input text in the one-coin world; never noReleased (v1.2 item 2; guard, green at base)', async () => {
				const x = await eWorld(s, kind);
				for (const i of [0, 1] as const)
					expect((await cancelOn(x, i)).error, 'two coins, side ' + i).to.equal(
						STUCK_BASE_TEXTS.lockOnDisk
					);
				const r = await conflictLockRun(s, kind);
				confirmDown(r.p);
				for (const i of [r.G, r.K])
					expect(
						await lockSide(r, i),
						'fixture: side ' + i + ' locks'
					).to.equal('ok');
				remine(r);
				for (const i of [0, 1] as const)
					expect(await lockSide(r, i), 'fixture: side ' + i).to.equal('ok');
				expect((await cancelOn(r, r.K)).error, 'one coin, the taker').to.equal(
					STUCK_BASE_TEXTS.noInput
				);
			});

			it("S17-E. a start before the stuck row sends the taker's candidate, and one after it sends none; a reconnect after it replays no tx_signatures and sends no candidate (v1.1 item 9, v1.2 item 7)", async () => {
				const x = await eWorld(s, kind);
				let mark = castsOf(x, x.K, x.cand);
				await restart(x, x.K);
				expect(
					castsOf(x, x.K, x.cand) - mark,
					'control: sent at a start'
				).to.be.greaterThan(0);
				await takerStuck(x);
				mark = castsOf(x, x.K, x.cand);
				await restart(x, x.K);
				expect(castsOf(x, x.K, x.cand) - mark, 'none at a start').to.equal(0);
				const sent = x.p.link.sent.length;
				mark = castsOf(x, x.K, x.cand);
				x.p.disconnect();
				await x.p.reconnect();
				await settleLong(x.p);
				expect(
					x.p.link.sent
						.slice(sent)
						.filter((m): boolean => m.from === x.K && isTxSignatures(m)),
					'no tx_signatures'
				).to.deep.equal([]);
				expect(
					castsOf(x, x.K, x.cand) - mark,
					'no candidate at the reconnect'
				).to.equal(0);
			});

			it('S17b. a stuck-row read that throws at a start counts as no stuck row: the start arms and sends as today (v1.2 item 6; guard, green at base)', async () => {
				const x = await eWorld(s, kind);
				verdict(x, x.K);
				await settleLong(x.p);
				await x.p.restart(x.K);
				const store = x.p.stores[x.K] as unknown as Record<string, unknown>;
				if (typeof store.reconciledConversion === 'function')
					sinon
						.stub(
							store as Record<string, () => unknown>,
							'reconciledConversion'
						)
						.throws(new Error('disk I/O error'));
				const watches = portOf(x, x.K).watches.length;
				const sends = castsOf(x, x.K, x.cand);
				x.p.managers[x.K].restoreFinalOpeningBroadcasts();
				await settleLong(x.p);
				expect(watchCalls(x, x.K, watches), 'armed').to.equal(
					releaseIndices(x, x.K).length
				);
				expect(castsOf(x, x.K, x.cand) - sends, 'sent').to.be.greaterThan(0);
			});
		});
});
