/**
 * #2151 Step 6c2, contract section 8 PC13 to PC19, PC20c, PC20d and PC21
 * (sections 2.2, 2.3 and 2.6 as amended by v1.1 items 2 and 3, v1.2 items
 * 2 and 3): what a parent close leaves after a start, the sweep, the
 * closes that end nothing, and the clear's switch. P9's world as in
 * asset-conversion-stuck-5, the close reported by hand; PC21 in probe E's
 * world with v1.2 item 2's two-coin recipe. Each case runs on both pairs:
 * the plain parent (a conversion to an asset) and the asset parent (to
 * bitcoin).
 */
import { expect } from 'chai';
import sinon from 'sinon';
import * as bitcoin from 'bitcoinjs-lib';
import { scratch } from './helpers/channel-type-pairs';
import { plant } from './helpers/conversion-funding';
import { DIRECTION, PAIRS } from './helpers/conversion-lock';
import {
	digestOf,
	lastAttemptRow,
	releasedAttemptOf
} from './helpers/conversion-revert';
import {
	candidateOutpoint,
	closeOf,
	dropCandidate,
	exitOn,
	forceExit,
	parentOutpoint,
	recordedBranch,
	report,
	spent
} from './helpers/conversion-two-exits';
import { portOf } from './helpers/conversion-conflict';
import {
	cancelOn,
	cancelPair,
	cancelPortOf,
	castsOf
} from './helpers/conversion-cancel';
import {
	closeAt,
	entryOf,
	eWorld,
	p9Depth,
	p9Mempool,
	p9World,
	parentClosedRows,
	parentCommitmentOf,
	revertContexts,
	settleLong,
	STUCK_BASE_TEXTS,
	STUCK_TEXTS,
	writeParentClosed,
	type IP9World
} from './helpers/conversion-stuck';

const WALLET_HELD =
	'Asset conversion records cannot be read; wallet funding is held';

async function toTheRow(w: IP9World): Promise<void> {
	await p9Mempool(w);
	for (const d of [1, 5, 6]) await p9Depth(w, d);
}

/** Restart both sides and run their start's broadcasts and watches. */
async function restartBoth(w: IP9World): Promise<void> {
	for (const i of [0, 1] as const) {
		await w.x.p.restart(i);
		w.x.p.managers[i].restoreFinalOpeningBroadcasts();
	}
	await settleLong(w.x.p);
}

describe('Asset conversion stuck 6 (#2151 Step 6c2, PC13 to PC21: after the row, and the closes that end nothing)', function () {
	this.timeout(150000);
	const s = scratch('conversion-stuck-6-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it("PC13. a restart after the row rebuilds nothing: no entry, no input watch, no timer, no candidate or cancel sent, and no lookup at its first block, in both of P9's modes (section 2.6)", async () => {
				for (const mode of ['timer', 'lookup'] as const) {
					const w = await p9World(s, kind, mode);
					const { x } = w;
					await toTheRow(w);
					const watches = [0, 1].map(
						(i): number => portOf(x, i as 0 | 1).watches.length
					);
					const finds = cancelPortOf(x, x.G).finds.length;
					const sends = [0, 1].map((i): number[] => [
						castsOf(x, i as 0 | 1, x.cand),
						w.cancelTxid ? castsOf(x, i as 0 | 1, w.cancelTxid) : 0
					]);
					await restartBoth(w);
					await p9Depth(w, 8);
					for (const i of [0, 1] as const) {
						expect(entryOf(x, i), mode + ': side ' + i + ', no entry').to.equal(
							undefined
						);
						expect(
							portOf(x, i).watches.length - watches[i],
							mode + ': side ' + i + ', no input watch'
						).to.equal(0);
						expect(
							[
								castsOf(x, i, x.cand) - sends[i][0],
								(w.cancelTxid ? castsOf(x, i, w.cancelTxid) : 0) - sends[i][1]
							],
							mode + ': side ' + i + ', no candidate or cancel sent'
						).to.deep.equal([0, 0]);
					}
					expect(
						cancelPortOf(x, x.G).finds.length - finds,
						mode + ': no lookup'
					).to.equal(0);
				}
			});

			it("PC14. a crash between the row and the attempt record's close: the start's sweep closes the record with \"Asset conversion ended by a parent close\", never with the restart's reason, no host hears an abandon, and the channel reads (a cancel answers noReleased) (section 2.2, the sweep, ACT restoreSwept)", async () => {
				const x = await cancelPair(s, kind);
				const close = bitcoin.Transaction.fromBuffer(exitOn(x, x.K, x.parent));
				for (const i of [0, 1] as const)
					expect(
						writeParentClosed(x, i, { txid: close.getId(), height: 600_100 }),
						'fixture: side ' + i + "'s row alone"
					).to.equal('ok: true');
				const abandons = [0, 1].map(
					(i): number => x.p.hosts[i].calls('abandonConversion').length
				);
				for (const i of [0, 1] as const) {
					expect(
						lastAttemptRow(x, i).kind,
						'fixture: side ' + i + ' open'
					).to.equal('conversion-attempt');
					await x.p.restart(i);
				}
				await settleLong(x.p);
				for (const i of [0, 1] as const) {
					expect(lastAttemptRow(x, i), 'side ' + i).to.deep.include({
						kind: 'conversion-withdrawn',
						reason: STUCK_TEXTS.reason,
						attempt: releasedAttemptOf(x, i)
					});
					expect(
						x.p.hosts[i].calls('abandonConversion').length,
						'side ' + i + ': no abandon'
					).to.equal(abandons[i]);
					expect(entryOf(x, i), 'side ' + i + ': no entry').to.equal(undefined);
					expect(
						(await cancelOn(x, i)).error,
						'side ' + i + ': the channel reads'
					).to.equal(STUCK_BASE_TEXTS.noReleased);
				}
			});

			it("PC15. a close that spends the candidate's output writes no row at 6 deep; the parent's close then does (section 2.3, closeSpendsParent)", async () => {
				const w = await p9World(s, kind, 'timer');
				const { x } = w;
				const onCandidate = bitcoin.Transaction.fromBuffer(
					exitOn(x, x.K, x.cand)
				);
				for (const i of [0, 1] as const) {
					x.p.managers[i].handleNewBlock(w.H + 5);
					spent(x, i, onCandidate, w.H, candidateOutpoint(x));
				}
				await settleLong(x.p);
				for (const i of [0, 1] as const)
					expect(
						parentClosedRows(x, i),
						'side ' + i + ': no row'
					).to.deep.equal([]);
				await p9Depth(w, 6);
				for (const i of [0, 1] as const)
					expect(
						parentClosedRows(x, i).map((r): unknown => r.closeTxid),
						'control: side ' + i + "'s row for the parent's close"
					).to.deep.equal([w.close.getId()]);
			});

			it('PC16. our own parent exit, requested by the default force close and recorded, writes the row on both sides once 6 deep (section 2.3)', async () => {
				const w = await p9World(s, kind, 'timer');
				const { x } = w;
				expect(
					forceExit(x, x.K),
					"fixture: the taker's force close"
				).to.deep.include({
					ok: true,
					branch: 'parent'
				});
				expect(recordedBranch(x, x.K), 'fixture: recorded').to.equal('parent');
				const exit = bitcoin.Transaction.fromBuffer(
					x.p.stores[x.K].loadFinalDaemonOpening(x.p.id)!.exitToBroadcast!
				);
				for (const d of [1, 6])
					await closeAt(x, [x.G, x.K], exit, w.H, w.H + d - 1);
				for (const i of [0, 1] as const)
					expect(
						parentClosedRows(x, i).map((r): unknown => r.closeTxid),
						'side ' + i
					).to.deep.equal([exit.getId()]);
			});

			it("PC17. a scope that does not read strictly writes no row at 6 deep, and the wallet's funding stays held (6a NOTE-9; guard, green at base)", async () => {
				const w = await p9World(s, kind, 'timer');
				const { x } = w;
				plant(x.p.stores[x.G], x.p.id, {
					kind: 'conversion-other',
					digest: digestOf(x, x.G)
				});
				await toTheRow(w);
				expect(parentClosedRows(x, x.G), 'no row').to.deep.equal([]);
				let load = 'ok';
				try {
					x.p.stores[x.G].loadFinalSpliceWalletOutpoints();
				} catch (e) {
					load = (e as Error).message;
				}
				expect(load, 'held').to.equal(WALLET_HELD);
			});

			it('PC18. a restart between 1 and 5 deep: no row at 4 or 5 deep, and the row at the first report of the close 6 deep (section 2.6, v1.1 item 2)', async () => {
				const w = await p9World(s, kind, 'timer');
				const { x } = w;
				await p9Mempool(w);
				for (const d of [1, 2, 3]) await p9Depth(w, d);
				await restartBoth(w);
				for (const d of [4, 5]) await p9Depth(w, d);
				for (const i of [0, 1] as const)
					expect(
						parentClosedRows(x, i),
						'side ' + i + ': none at 5 deep'
					).to.deep.equal([]);
				await p9Depth(w, 6);
				for (const i of [0, 1] as const)
					expect(
						parentClosedRows(x, i).map((r): unknown => [r.closeTxid, r.height]),
						'side ' + i + ': the row at 6 deep'
					).to.deep.equal([[w.close.getId(), w.H]]);
			});

			it('PC19. after the row a cancel answers "This channel has no released asset conversion to cancel" on both sides (section 2.2, latestConversionReverted false)', async () => {
				const w = await p9World(s, kind, 'timer');
				await toTheRow(w);
				for (const i of [0, 1] as const)
					expect((await cancelOn(w.x, i)).error, 'side ' + i).to.equal(
						STUCK_BASE_TEXTS.noReleased
					);
			});

			it('PC20c. a lock sample with no sighting keeps a parent close 6 deep from writing the row; with the sample gone the next report writes it (v1.1 item 2, the sampled condition)', async () => {
				const w = await p9World(s, kind, 'timer');
				const { x } = w;
				const entries = (i: 0 | 1): Map<string, { sample?: unknown }> =>
					(
						x.p.managers[i] as unknown as {
							conversionLock: { entries: Map<string, { sample?: unknown }> };
						}
					).conversionLock.entries;
				for (const i of [0, 1] as const) {
					const e = entries(i).get(x.p.id + '/' + x.cand);
					expect(e, 'fixture: side ' + i + "'s lock entry").to.not.equal(
						undefined
					);
					e!.sample = {
						height: w.H,
						prove: (): Promise<never> => Promise.reject(new Error('unused')),
						current: (): boolean => true,
						tip: w.H
					};
				}
				await p9Mempool(w);
				for (const d of [1, 6]) await p9Depth(w, d);
				for (const i of [0, 1] as const)
					expect(
						parentClosedRows(x, i),
						'side ' + i + ': no row'
					).to.deep.equal([]);
				for (const i of [0, 1] as const)
					entries(i).get(x.p.id + '/' + x.cand)!.sample = undefined;
				await p9Depth(w, 7);
				for (const i of [0, 1] as const)
					expect(parentClosedRows(x, i), 'control: side ' + i).to.have.length(
						1
					);
			});

			it('PC20e. the candidate seen at a height keeps a parent close 6 deep from writing the row; once the candidate leaves the view the next report writes it (v1.1 item 2, the observed condition; beyond section 8)', async () => {
				const w = await p9World(s, kind, 'timer');
				const { x } = w;
				for (const i of [0, 1] as const) report(x, i, x.cand, w.H - 1);
				for (const d of [1, 6]) await p9Depth(w, d);
				for (const i of [0, 1] as const)
					expect(
						parentClosedRows(x, i),
						'side ' + i + ': no row'
					).to.deep.equal([]);
				for (const i of [0, 1] as const) dropCandidate(x, i);
				await p9Depth(w, 7);
				for (const i of [0, 1] as const)
					expect(parentClosedRows(x, i), 'control: side ' + i).to.have.length(
						1
					);
			});

			it("PC20d. the taker's own parent exit, its close at H, the parent's depth mark forgotten, then one report of the candidate at a height: the recorded exit stays on the parent and nothing is broadcast, also after the next block's report of the close (v1.2 item 3; guard, green at base)", async () => {
				const x = await cancelPair(s, kind);
				const K = x.K;
				const H = 600_008;
				const exit = x.p.stores[K].requestFinalOpeningExit(
					x.p.id,
					Buffer.from(x.parent, 'hex').reverse(),
					x.parentIndex
				);
				const close = bitcoin.Transaction.fromBuffer(exit);
				x.p.managers[K].handleNewBlock(H + 2);
				spent(x, K, close, H, parentOutpoint(x));
				x.p.managers[K].forgetFinalFundingConfirmation(x.p.channelId, x.parent);
				expect(recordedBranch(x, K), 'fixture: the parent exit').to.equal(
					'parent'
				);
				expect(
					closeOf(x.p.managers[K], x.p.id)?.txid,
					'fixture: the close'
				).to.equal(close.getId());
				const sends = x.p.broadcasts[K].length;
				report(x, K, x.cand, H, true);
				expect(recordedBranch(x, K), 'the exit stays').to.equal('parent');
				expect(x.p.broadcasts[K].length - sends, 'nothing broadcast').to.equal(
					0
				);
				x.p.managers[K].handleNewBlock(H + 3);
				spent(x, K, close, H, parentOutpoint(x));
				expect(recordedBranch(x, K), 'after the next block').to.equal('parent');
				expect(x.p.broadcasts[K].length - sends, 'still nothing').to.equal(0);
			});

			it("PC21. probe E's taker, adopted, unconfirmed and reconciled: its parent commitment at N writes nothing at 1 and 5 deep, and at 6 deep the row, once, with its released entry gone and its host told; the parent-close writer's adopted refusal is never logged (v1.1 item 3, v1.2 item 2, #2278)", async () => {
				const x = await eWorld(s, kind);
				const K = x.K;
				const commit = parentCommitmentOf(x, K);
				const H = x.chain.tipHeight + 10;
				const logs = cancelPortOf(x, K).logs.length;
				const errors = x.p.errors[K].length;
				for (const d of [1, 5]) await closeAt(x, [K], commit, H, H + d - 1);
				expect(parentClosedRows(x, K), 'no row at 5 deep').to.deep.equal([]);
				expect(entryOf(x, K), 'fixture: the entry').to.not.equal(undefined);
				for (const d of [6, 7]) await closeAt(x, [K], commit, H, H + d - 1);
				expect(
					closeOf(x.p.managers[K], x.p.id)?.txid,
					'fixture: the close'
				).to.equal(commit.getId());
				expect(parentClosedRows(x, K), 'the row').to.deep.equal([
					{
						kind: 'conversion-parent-closed',
						digest: digestOf(x, K),
						closeTxid: commit.getId(),
						height: H
					}
				]);
				expect(entryOf(x, K), 'the entry goes').to.equal(undefined);
				expect(
					revertContexts(x, K).map((c): unknown => c.cause),
					'member 14 once'
				).to.deep.equal(['parent-close']);
				const mentions = (v: unknown): boolean =>
					JSON.stringify(v).includes(STUCK_TEXTS.parentAdopted);
				expect(
					cancelPortOf(x, K).logs.slice(logs).filter(mentions),
					'nothing logged'
				).to.deep.equal([]);
				expect(
					x.p.errors[K].slice(errors).filter(mentions),
					'nothing reported'
				).to.deep.equal([]);
			});
		});
});
