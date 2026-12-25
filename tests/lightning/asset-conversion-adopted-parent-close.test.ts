/**
 * #2278: an adopted conversion a reorganisation undid (`reconcile` on
 * disk), whose parent output a commitment spends 6 deep with no input
 * conflict. It ends as a released one does at its parent's close: the row,
 * the reservations' release and member 14 with cause 'parent-close'. The
 * world is P8's in the two-coin layout, both sides adopted and confirmed by
 * their hosts, so no released entry is left; the unconfirmed one is PC21's
 * (asset-conversion-stuck-6). Each case runs on both pairs: the plain
 * parent (a conversion to an asset) and the asset parent (to bitcoin).
 */
import { expect } from 'chai';
import type { Transaction } from 'bitcoinjs-lib';
import { finalBranchReaders } from '../../src/lightning/storage/final-branch-readers';
import { scratch } from './helpers/channel-type-pairs';
import { STUB_COIN } from './helpers/conversion-managers';
import {
	adoptBoth,
	convertAgain,
	DIRECTION,
	hasConversionLock,
	lockKinds,
	lockRunOf,
	lockSide,
	PAIRS,
	remine,
	type ILockRun
} from './helpers/conversion-lock';
import { digestOf, releasedAttemptOf } from './helpers/conversion-revert';
import {
	candidateConfirmed,
	dropCandidate
} from './helpers/conversion-two-exits';
import { factsOf, portOf, twoCoins } from './helpers/conversion-conflict';
import {
	cancelPair,
	castsOf,
	reservedOutpoints
} from './helpers/conversion-cancel';
import {
	claimsOnParent,
	closeAt,
	closeLadder,
	entryOf,
	holds,
	parentClosedRows,
	parentCommitmentOf,
	reservedHeld,
	revertContexts,
	rowsOf,
	settleLong,
	stuckConflict,
	stuckRows,
	stuckVerdict,
	STUCK_TEXTS,
	writeStuck,
	type IStuckRun
} from './helpers/conversion-stuck';

const SIDES = [0, 1] as const;

/** Both sides adopted and confirmed, each with one reserved coin. */
async function adoptedWorld(
	s: ReturnType<typeof scratch>,
	kind: 'plain' | 'asset'
): Promise<IStuckRun> {
	const x = await cancelPair(s, kind, {}, { prepare: twoCoins });
	const r = (await lockRunOf(x.p)) as IStuckRun;
	Object.assign(r, { ports: x.ports, handles: x.handles });
	Object.defineProperty(r, 'attachError', {
		get: (): string | undefined => x.attachError
	});
	await adoptBoth(r);
	return r;
}

/** The candidate leaves every view, as the watcher reports it: the lock's absence, then the funding's. */
async function leaves(r: IStuckRun): Promise<void> {
	for (const i of SIDES) {
		expect(
			await lockSide(r, i, { height: undefined, tip: r.chain.tipHeight + 1 }),
			'fixture: side ' + i + ' absent'
		).to.equal('ok');
		dropCandidate(r, i);
	}
	await settleLong(r.p);
}

/** Then its block is mined again, which reconciles both sides, and the candidate leaves the chain. */
async function reconciledWorld(
	s: ReturnType<typeof scratch>,
	kind: 'plain' | 'asset'
): Promise<IStuckRun> {
	const r = await adoptedWorld(s, kind);
	remine(r);
	for (const i of SIDES)
		expect(
			await lockSide(r, i, { report: false }),
			'fixture: side ' + i + ' reconciles'
		).to.equal('ok');
	await leaves(r);
	for (const i of SIDES) {
		expect(
			rowsOf(r, i, 'conversion-confirmed'),
			'fixture: side ' + i + ' confirmed'
		).to.have.length(1);
		expect(entryOf(r, i), 'fixture: side ' + i + ', no entry').to.equal(
			undefined
		);
		expect(reservedHeld(r, i), 'fixture: side ' + i + "'s coin").to.equal(1);
	}
	return r;
}

/** The taker's commitment at the parent's state N, with the block it confirms in. */
const closeIn = (r: IStuckRun): { close: Transaction; H: number } => ({
	close: parentCommitmentOf(r, r.K),
	H: r.chain.tipHeight + 10
});

const parentCloseReports = (r: IStuckRun, i: 0 | 1): number =>
	r.p.errors[i].filter((e): boolean => e === STUCK_TEXTS.parentClosed).length;

/** Nothing ended side i's conversion. */
function expectHeld(r: IStuckRun, i: 0 | 1, what: string): void {
	const at = what + ': side ' + i;
	expect(parentClosedRows(r, i), at + ', no row').to.deep.equal([]);
	expect(parentCloseReports(r, i), at + ', no report').to.equal(0);
	expect(revertContexts(r, i), at + ', the host untold').to.deep.equal([]);
	expect(reservedHeld(r, i), at + ', the coin held').to.equal(1);
}

describe('Asset conversion adopted parent close (#2278)', function () {
	this.timeout(150000);
	const s = scratch('conversion-adopted-parent-close-');
	after(() => s.release());
	afterEach(() => {
		STUB_COIN.salt = '';
	});

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it("ends a reconciled conversion once a commitment spends its parent 6 deep: the row, the coins released, the host told with cause 'parent-close', and nothing of it back at a restart", async () => {
				const r = await reconciledWorld(s, kind);
				const { close, H } = closeIn(r);
				await closeLadder(r, close, H, [1, 5]);
				for (const i of SIDES) expectHeld(r, i, '5 deep');
				await closeLadder(r, close, H, [6, 7]);
				for (const i of SIDES) {
					const at = 'side ' + i;
					expect(parentClosedRows(r, i), at + ': one row').to.deep.equal([
						{
							kind: 'conversion-parent-closed',
							digest: digestOf(r, i),
							closeTxid: close.getId(),
							height: H
						}
					]);
					expect(parentCloseReports(r, i), at + ': one report').to.equal(1);
					expect(reservedHeld(r, i), at + ': the coin released').to.equal(0);
					expect(
						portOf(r, i)
							.armedFor(r.p.id)
							.filter((w): boolean => w.candidate === r.cand),
						at + ': no input watch'
					).to.deep.equal([]);
					expect(revertContexts(r, i), at + ': member 14 once').to.deep.equal([
						{
							cause: 'parent-close',
							channelId: r.p.id,
							peer: r.p.nodeIds[(1 - i) as 0 | 1],
							attempt: releasedAttemptOf(r, i),
							direction: DIRECTION[kind],
							finalDigest: digestOf(r, i),
							fundingTxid: r.cand,
							fundingOutputIndex: r.candIndex,
							conflictTxid: close.getId(),
							conflictHeight: H,
							inputIndex: factsOf(r, i).sharedIndex,
							localInput: false
						}
					]);
					expect(
						rowsOf(r, i, 'conversion-revert-told'),
						at + ': told'
					).to.have.length(1);
					const status = finalBranchReaders(
						r.p.stores[i]
					)!.conversionStatusRecords(r.p.id)!;
					expect(
						{ state: status.state, held: status.held },
						at + ': its status'
					).to.deep.equal({ state: 'parent-closed', held: true });
				}
				const sends = SIDES.map((i): number => castsOf(r, i, r.cand));
				const watches = SIDES.map((i): number => portOf(r, i).watches.length);
				for (const i of SIDES) {
					await r.p.restart(i);
					r.p.managers[i].restoreFinalOpeningBroadcasts();
				}
				await settleLong(r.p);
				await closeAt(r, SIDES, close, H, H + 7);
				for (const i of SIDES) {
					const at = 'side ' + i + ' after a restart';
					expect(parentClosedRows(r, i), at + ': one row').to.have.length(1);
					expect(revertContexts(r, i), at + ': not told again').to.have.length(
						1
					);
					expect(
						castsOf(r, i, r.cand) - sends[i],
						at + ': no candidate sent'
					).to.equal(0);
					expect(
						portOf(r, i).watches.length - watches[i],
						at + ': no input watch'
					).to.equal(0);
				}
			});

			it('leaves the claims of that commitment as they were: each side claims its own output after the row', async () => {
				const r = await reconciledWorld(s, kind);
				const { close, H } = closeIn(r);
				await closeLadder(r, close, H, [6]);
				for (const i of SIDES)
					expect(
						parentClosedRows(r, i),
						'fixture: side ' + i + "'s row"
					).to.have.length(1);
				const own = await claimsOnParent(r, r.K, close, H);
				const peer = await claimsOnParent(r, r.G, close, H);
				expect(
					own.claims.map((c): number => c.delay),
					"the taker's, after its to_self_delay"
				).to.deep.equal([17]);
				expect(
					peer.claims.map((c): number => c.delay),
					"the giver's"
				).to.deep.equal([1]);
				expect(peer.claims[0].out, 'another output').to.not.equal(
					own.claims[0].out
				);
			});

			it('writes nothing while the adoption is not reconciled, nor while the candidate is seen at a height', async () => {
				const a = await adoptedWorld(s, kind);
				for (const i of SIDES) dropCandidate(a, i);
				const at = closeIn(a);
				await closeLadder(a, at.close, at.H, [6]);
				for (const i of SIDES) expectHeld(a, i, 'not reconciled');

				const r = await reconciledWorld(s, kind);
				const { close, H } = closeIn(r);
				for (const i of SIDES) candidateConfirmed(r, i, H - 1);
				await closeLadder(r, close, H, [6]);
				for (const i of SIDES) expectHeld(r, i, 'seen at a height');
				for (const i of SIDES) dropCandidate(r, i);
				await closeLadder(r, close, H, [7]);
				for (const i of SIDES)
					expect(
						parentClosedRows(r, i),
						'side ' + i + ': the row once it left'
					).to.have.length(1);
			});

			it('writes nothing while the candidate is back in a block with its output spent, which its lock entry alone observes, also after a restart', async () => {
				const r = await reconciledWorld(s, kind);
				const { close, H } = closeIn(r);
				// The watcher's check of a spent candidate: its height comes from
				// the script history, and the funding report carries none.
				const back = async (): Promise<void> => {
					for (const i of SIDES) {
						expect(await lockSide(r, i, { report: false })).to.equal('ok');
						dropCandidate(r, i);
					}
				};
				await back();
				await closeLadder(r, close, H, [6]);
				for (const i of SIDES) expectHeld(r, i, 'back in a block');
				for (const i of SIDES) {
					await r.p.restart(i);
					r.p.managers[i].restoreFinalOpeningBroadcasts();
				}
				await back();
				await closeLadder(r, close, H, [7]);
				for (const i of SIDES) expectHeld(r, i, 'after a restart');
				await leaves(r);
				await closeLadder(r, close, H, [8]);
				for (const i of SIDES)
					expect(
						parentClosedRows(r, i),
						'side ' + i + ': the row once it left'
					).to.have.length(1);
			});

			it('writes nothing after an absence at a tip no higher than the one that last saw the candidate in a block', async () => {
				const r = await reconciledWorld(s, kind);
				const { close, H } = closeIn(r);
				const seen = H + 6;
				for (const i of SIDES)
					expect(await lockSide(r, i, { tip: seen })).to.equal('ok');
				for (const tip of [seen - 1, seen, seen + 1]) {
					for (const i of SIDES) {
						await lockSide(r, i, { height: undefined, tip });
						dropCandidate(r, i);
					}
					await closeAt(r, SIDES, close, H, tip);
					for (const i of SIDES)
						if (tip <= seen) expectHeld(r, i, 'tip ' + (tip - seen));
						else
							expect(
								parentClosedRows(r, i),
								'side ' + i + ': the row above that tip'
							).to.have.length(1);
				}
			});

			it('ends an earlier reconciled conversion whose later one never reconciles, its lock past the inclusion window at a restart', async () => {
				const r = await adoptedWorld(s, kind);
				const digests = SIDES.map((i): string => digestOf(r, i));
				const coins = SIDES.map((i): string => reservedOutpoints(r, i)[0]);
				const close = parentCommitmentOf(r, r.K);
				const { r2 } = await convertAgain(r, ' adopted parent close window');
				await adoptBoth(r2);
				remine(r);
				const far = r2.height + 2016;
				for (const i of SIDES) {
					expect(await lockSide(r, i, { report: false })).to.equal('ok');
					await r.p.restart(i);
					r.p.managers[i].handleNewBlock(far);
					r.p.managers[i].restoreFinalOpeningBroadcasts();
					expect(
						lockKinds(r, i).filter((k): boolean => k === 'reconcile'),
						'fixture: side ' + i + ' reconciles the first only'
					).to.have.length(1);
					expect(
						hasConversionLock(r.p.managers[i], r.p.id, r2.cand),
						'fixture: side ' + i + ', no later lock entry'
					).to.equal(false);
					expect(holds(r, i, coins[i]), 'fixture: the coin').to.equal(true);
				}
				await closeLadder(r, close, far + 1, [6, 7]);
				for (const i of SIDES) {
					const at = 'side ' + i;
					expect(
						parentClosedRows(r, i).map((e): unknown => e.digest),
						at + ': its row'
					).to.deep.equal([digests[i]]);
					expect(holds(r, i, coins[i]), at + ': its coin').to.equal(false);
					expect(
						revertContexts(r, i).map((c): unknown[] => [
							c.cause,
							c.finalDigest
						]),
						at + ': its host told once'
					).to.deep.equal([['parent-close', digests[i]]]);
				}
			});

			for (const restarted of [false, true])
				it(`ends an earlier conversion undone beneath a later one at the close of its own parent${
					restarted ? ', reconciled only after a restart' : ''
				}`, async () => {
					const r = await adoptedWorld(s, kind);
					const digests = SIDES.map((i): string => digestOf(r, i));
					const coins = SIDES.map((i): string => reservedOutpoints(r, i)[0]);
					const close = parentCommitmentOf(r, r.K);
					const { r2 } = await convertAgain(r, ' adopted parent close');
					await adoptBoth(r2);
					if (restarted)
						for (const i of SIDES) {
							await r.p.restart(i);
							r.p.managers[i].restoreFinalOpeningBroadcasts();
						}
					remine(r);
					const runs: ILockRun[] = [r, r2];
					for (const i of SIDES) {
						for (const x of runs)
							expect(await lockSide(x, i, { report: false })).to.equal('ok');
						expect(
							lockKinds(r, i).filter((k): boolean => k === 'reconcile'),
							'fixture: side ' + i + ' reconciles both'
						).to.have.length(2);
						expect(holds(r, i, coins[i]), 'fixture: the coin').to.equal(true);
					}
					const H = r.chain.tipHeight + 10;
					// The first candidate is still sampled in its block.
					await closeLadder(r, close, H, [6]);
					for (const i of SIDES)
						expect(parentClosedRows(r, i), 'sampled').to.deep.equal([]);
					for (const x of runs) await leaves(x as IStuckRun);
					await closeLadder(r, close, H, [7, 8]);
					for (const i of SIDES) {
						const at = 'side ' + i;
						expect(parentClosedRows(r, i), at + ': its row').to.deep.equal([
							{
								kind: 'conversion-parent-closed',
								digest: digests[i],
								closeTxid: close.getId(),
								height: H
							}
						]);
						expect(holds(r, i, coins[i]), at + ': its coin').to.equal(false);
						expect(
							revertContexts(r, i).map((c): unknown[] => [
								c.cause,
								c.finalDigest,
								c.conflictTxid
							]),
							at + ': its host told once'
						).to.deep.equal([['parent-close', digests[i], close.getId()]]);
					}
					const sends = SIDES.map((i): number => castsOf(r, i, r.cand));
					for (const i of SIDES) {
						await r.p.restart(i);
						r.p.managers[i].restoreFinalOpeningBroadcasts();
					}
					await settleLong(r.p);
					for (const i of SIDES)
						expect(
							castsOf(r, i, r.cand) - sends[i],
							'side ' + i + ': no candidate sent after the row'
						).to.equal(0);
				});

			it('ends once: a parent close after the stuck row, and a conflict verdict after the parent-close row, write nothing and tell the host nothing more', async () => {
				const r = await reconciledWorld(s, kind);
				const { close, H } = closeIn(r);
				// The giver's end is the conflict's, the taker's the close's.
				stuckVerdict(r, r.G);
				await settleLong(r.p);
				expect(stuckRows(r, r.G), "fixture: the giver's row").to.have.length(1);
				await closeLadder(r, close, H, [6, 7]);
				expect(parentClosedRows(r, r.G), 'the giver').to.deep.equal([]);
				expect(parentClosedRows(r, r.K), 'the taker').to.have.length(1);
				stuckVerdict(r, r.K);
				await settleLong(r.p);
				const conflict = stuckConflict(r);
				expect(
					writeStuck(r, r.K, {
						txid: conflict.tx.getId(),
						inputIndex: conflict.index,
						height: conflict.height
					}),
					'the stuck writer'
				).to.equal('throws: ' + STUCK_TEXTS.ended);
				expect(stuckRows(r, r.K), 'the taker, no stuck row').to.deep.equal([]);
				const causes = (i: 0 | 1): unknown[] =>
					revertContexts(r, i).map((c): unknown => c.cause);
				expect(causes(r.G), "the giver's host").to.deep.equal(['stuck']);
				expect(causes(r.K), "the taker's host").to.deep.equal(['parent-close']);
			});
		});
});
