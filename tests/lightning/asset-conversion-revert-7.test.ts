/**
 * #2151 Step 6a, contract section 9 V6 as amended by v1.1 items 8 and 9
 * and v1.2 item 2: a reverted candidate that confirms later (Q7), its
 * watch and its spend of the parent. Each case runs on both pairs: the
 * plain parent (a conversion to an asset) and the asset parent (to
 * bitcoin). Both sides revert at N with no parent round first.
 *
 * - Q1 (v1.1 item 9): the reverted candidate's funding watch is armed at
 *   every start, in both roles, by CM `restoreFinalOpeningBroadcasts`
 *   alone, and nothing hands the candidate to `broadcast:tx`.
 * - Q2 (v1.1 item 8): its spend of the parent, through the parent's watch
 *   (`observeConversionSpend`, CM 1969), is a reverted successor: no close,
 *   the channel held in the same process (updates refused with the new
 *   text, listed ERRORED with the parent's balances), reported once, and
 *   `conversion-reverted-confirmed` written with the candidate and its
 *   height.
 * - Q3: the same through `handleFundingSpent` (CM 5576), and the hold read
 *   from disk after a restart.
 * - Q4 (v1.2 item 2): a mempool sighting holds in memory and reports once,
 *   writes no row, and the hold ends with the process (a named limit).
 */
import { expect } from 'chai';
import sinon from 'sinon';
import * as bitcoin from 'bitcoinjs-lib';
import { ChannelState } from '../../src/lightning/channel/types';
import { scratch } from './helpers/channel-type-pairs';
import { PAIR_HEIGHT, STUB_COIN } from './helpers/conversion-managers';
import {
	candidateTx,
	closeOf,
	listedState,
	parentOutpoint,
	parentTx,
	report,
	SCRIPT,
	settleLong,
	spendWatch,
	spent,
	watchOf,
	type IExitPair
} from './helpers/conversion-two-exits';
import {
	candidateBroadcasts,
	DIRECTION,
	listingOf,
	PAIRS,
	payAndSettle,
	reportsOf,
	startAgain,
	warnings
} from './helpers/conversion-lock';
import {
	conversionSpend,
	digestOf,
	REVERT_TEXTS,
	revertedPair,
	revertRows
} from './helpers/conversion-revert';

/** The candidate's block height in these cases. */
const H = PAIR_HEIGHT + 20;

/** Side i's `conversion-reverted-confirmed` rows, as written (no block hash, v1.4 item 1). */
function residualRows(x: IExitPair, i: 0 | 1): Record<string, unknown>[] {
	return revertRows(x, i, 'conversion-reverted-confirmed');
}
const expectedResidual = (
	x: IExitPair,
	i: 0 | 1,
	height = H
): Record<string, unknown> => ({
	kind: 'conversion-reverted-confirmed',
	digest: digestOf(x, i),
	txid: x.cand,
	height
});

/** Side i is held by the late confirmation: listed ERRORED with its balances, a payment refused with the new text. */
async function expectHeld(
	x: IExitPair,
	i: 0 | 1,
	balances: unknown[],
	when: string
): Promise<void> {
	const listing = listingOf(x, i);
	expect(listing.state, when + ': side ' + i + ' lists ERRORED').to.equal(
		ChannelState.ERRORED
	);
	expect(
		[listing.localBalanceMsat, listing.remoteBalanceMsat],
		when + ': side ' + i + " keeps the parent's balances"
	).to.deep.equal(balances);
	expect(
		(await payAndSettle(x, i, 'held-' + when)).add,
		when + ': side ' + i + "'s payment is refused"
	).to.equal(REVERT_TEXTS.confirmedLate);
}

const balancesOf = (x: IExitPair, i: 0 | 1): unknown[] => {
	const l = listingOf(x, i);
	return [l.localBalanceMsat, l.remoteBalanceMsat];
};

describe('Asset conversion revert 7 (#2151 Step 6a, V6: the late confirmation, its watch and its spend)', function () {
	this.timeout(150000);
	const s = scratch('conversion-revert-7-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it("Q1. after a restart each side watches the reverted candidate's funding output, and neither hands the candidate to broadcast:tx (section 5, v1.1 item 9)", async () => {
				const x = await revertedPair(s, kind);
				const since = [x.p.broadcasts[0].length, x.p.broadcasts[1].length];
				for (const i of [x.G, x.K]) {
					const mark = x.p.watches[i].length;
					await x.p.restart(i);
					x.p.managers[i].handleNewBlock(PAIR_HEIGHT + 10);
					x.p.managers[i].restoreFinalOpeningBroadcasts();
					await settleLong(x.p);
					expect(
						x.p.watches[i]
							.slice(mark)
							.filter((w): boolean => w.txid === x.cand)
							.map((w): string => w.channelId + ':' + w.outputIndex),
						'side ' + i + ": the candidate's watch at the start"
					).to.deep.equal([x.p.id + ':' + x.candIndex]);
				}
				for (const i of [x.G, x.K])
					expect(
						candidateBroadcasts(x, i, since[i]),
						'side ' + i + ': the candidate is never broadcast'
					).to.equal(0);
			});

			it("Q2. the reverted candidate's spend of the parent, through the parent's watch, is a reverted successor: no close, held at once, reported once, and the residual written with the candidate and its height (section 5, v1.1 item 8)", async () => {
				const x = await revertedPair(s, kind);
				const G = x.G;
				const balances = balancesOf(x, G);
				const parent = parentTx(x, G);
				const cand = candidateTx(x);
				const depth = x.p.stores[G].loadFinalOpening(x.p.id)!.minimumDepth;
				const w = await spendWatch(
					x.p.managers[G],
					x.p.channelId,
					watchOf(parent, x.parentIndex, depth),
					[parent, cand],
					[
						{ txid: parent.getId(), height: PAIR_HEIGHT },
						{ txid: cand.getId(), height: H }
					],
					H + 3
				);
				try {
					expect(w.handled, 'no handleFundingSpent').to.deep.equal([]);
					expect(w.spent, 'no funding:spent').to.deep.equal([]);
					expect(closeOf(x.p.managers[G], x.p.id), 'no close').to.equal(
						undefined
					);
					expect(
						reportsOf(x, G, REVERT_TEXTS.confirmedLate),
						'reported once'
					).to.deep.equal([REVERT_TEXTS.confirmedLate]);
					expect(residualRows(x, G), 'the residual').to.deep.equal([
						expectedResidual(x, G)
					]);
					await expectHeld(x, G, balances, 'at the detection');
					await w.block(H + 4);
					expect(
						conversionSpend(x, G, cand, H),
						'the successor test again'
					).to.equal('true');
					await settleLong(x.p);
					expect(
						reportsOf(x, G, REVERT_TEXTS.confirmedLate),
						'still reported once'
					).to.have.length(1);
					expect(residualRows(x, G), 'still one residual').to.have.length(1);
				} finally {
					w.stop();
				}
			});

			it('Q3. the same through handleFundingSpent at the taker: no close, held, reported once, the residual written; after a restart the hold is read from disk (section 5, v1.1 item 8)', async () => {
				const x = await revertedPair(s, kind);
				const K = x.K;
				const balances = balancesOf(x, K);
				const cand = candidateTx(x);
				expect(
					spent(x, K, cand, H, parentOutpoint(x)),
					'no close action'
				).to.deep.equal([]);
				expect(closeOf(x.p.managers[K], x.p.id), 'no close').to.equal(
					undefined
				);
				expect(
					reportsOf(x, K, REVERT_TEXTS.confirmedLate),
					'reported once'
				).to.deep.equal([REVERT_TEXTS.confirmedLate]);
				expect(residualRows(x, K), 'the residual').to.deep.equal([
					expectedResidual(x, K)
				]);
				await expectHeld(x, K, balances, 'at the detection');
				spent(x, K, cand, H, parentOutpoint(x));
				await settleLong(x.p);
				expect(
					reportsOf(x, K, REVERT_TEXTS.confirmedLate),
					'still reported once'
				).to.have.length(1);
				expect(residualRows(x, K), 'still one residual').to.have.length(1);
				await x.p.restart(K);
				x.p.managers[K].handleNewBlock(H + 5);
				x.p.managers[K].restoreFinalOpeningBroadcasts();
				await settleLong(x.p);
				await expectHeld(x, K, balances, 'after a restart');
			});

			it('Q4. a mempool sighting of the spend holds in memory at once and reports once, writes no residual, and the hold ends with the process (v1.2 item 2, a named limit)', async () => {
				const x = await revertedPair(s, kind);
				const G = x.G;
				const balances = balancesOf(x, G);
				const cand: bitcoin.Transaction = candidateTx(x);
				expect(
					conversionSpend(x, G, cand, 0),
					'a reverted successor in the mempool'
				).to.equal('true');
				await settleLong(x.p);
				expect(
					reportsOf(x, G, REVERT_TEXTS.confirmedLate),
					'reported once'
				).to.deep.equal([REVERT_TEXTS.confirmedLate]);
				expect(residualRows(x, G), 'no residual').to.deep.equal([]);
				await expectHeld(x, G, balances, 'in the mempool');
				await x.p.restart(G);
				x.p.managers[G].handleNewBlock(PAIR_HEIGHT + 10);
				x.p.managers[G].restoreFinalOpeningBroadcasts();
				report(x, G, x.parent, PAIR_HEIGHT, false);
				await settleLong(x.p);
				await x.p.reconnect();
				await settleLong(x.p);
				expect(listedState(x, G), 'not held after the restart').to.not.equal(
					ChannelState.ERRORED
				);
				expect(
					await payAndSettle(x, G, 'q4-after'),
					'a payment goes after the restart'
				).to.deep.equal({ fulfil: undefined });
			});

			it('Q5. a sighting of the spend reports nothing but the late confirmation: in the mempool, then at a height twice, with one residual (v1.2 item 2; pins residual-height and residual-writer-once)', async () => {
				const x = await revertedPair(s, kind);
				const G = x.G;
				const cand = candidateTx(x);
				const mark = x.p.errors[G].length;
				expect(conversionSpend(x, G, cand, 0), 'in the mempool').to.equal(
					'true'
				);
				await settleLong(x.p);
				expect(
					x.p.errors[G].slice(mark),
					'the mempool sighting reports'
				).to.deep.equal([REVERT_TEXTS.confirmedLate]);
				expect(conversionSpend(x, G, cand, H), 'at a height').to.equal('true');
				expect(conversionSpend(x, G, cand, H), 'at a height again').to.equal(
					'true'
				);
				await settleLong(x.p);
				expect(
					x.p.errors[G].slice(mark),
					'nothing else is reported'
				).to.deep.equal([REVERT_TEXTS.confirmedLate]);
				expect(residualRows(x, G), 'one residual').to.deep.equal([
					expectedResidual(x, G)
				]);
			});

			it("Q6. while the late confirmation holds the channel, the peer's update draws a warning with its text, and the cooperative close is refused with it (section 5; pins hold-text-peer and hold-text-close)", async () => {
				const x = await revertedPair(s, kind);
				const G = x.G;
				expect(
					conversionSpend(x, G, candidateTx(x), H),
					'a reverted successor'
				).to.equal('true');
				await settleLong(x.p);
				const mark = x.p.link.sent.length;
				await payAndSettle(x, x.K, 'q6');
				expect(
					warnings(x, G, mark),
					"the held side's warning to the peer's update"
				).to.include(REVERT_TEXTS.confirmedLate);
				const m = x.p.managers[G];
				m.setMonitorDestinationScript(SCRIPT);
				expect(
					m.initiateShutdown(x.p.channelId, SCRIPT),
					'the cooperative close'
				).to.deep.include({ ok: false, error: REVERT_TEXTS.confirmedLate });
			});

			it("Q7. with a later conversion released after the revert, the reverted candidate's spend of the parent still reads as a reverted successor (v1.1 item 6; pins reader-filter)", async () => {
				const x = await revertedPair(s, kind);
				try {
					const later = await startAgain(x.p, 'revert-7-later');
					for (const i of [x.G, x.K])
						expect(
							later.kinds[i],
							'side ' + i + ' releases the later conversion'
						).to.include('conversion-released');
					expect(
						conversionSpend(x, x.G, candidateTx(x), H),
						'the reverted candidate, a reverted successor'
					).to.equal('true');
					await settleLong(x.p);
					expect(
						reportsOf(x, x.G, REVERT_TEXTS.confirmedLate),
						'reported once'
					).to.have.length(1);
				} finally {
					STUB_COIN.salt = '';
				}
			});
		});
});
