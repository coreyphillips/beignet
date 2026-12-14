/**
 * #2151 Step 6c1, contract section 13 D1 to D9 and D11: our candidate
 * stays down after our cancel, and the cancel's own rebroadcast and its
 * stops (section 5, v1.1 items 3, 4 and 10). Each case runs on both pairs:
 * the plain parent (a conversion to an asset) and the asset parent (to
 * bitcoin). D10, over a real watcher, is in asset-conversion-cancel-8.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { scratch } from './helpers/channel-type-pairs';
import { PAIR_HEIGHT } from './helpers/conversion-managers';
import { kindsOf } from './helpers/conversion-funding';
import { DIRECTION, PAIRS } from './helpers/conversion-lock';
import { revertSide } from './helpers/conversion-revert';
import {
	candidateTx,
	report,
	settleLong
} from './helpers/conversion-two-exits';
import {
	CONFLICT_HEIGHT,
	blockOn,
	countOf,
	factsOf,
	twoCoins,
	verdictOn,
	writeLocalLockRow
} from './helpers/conversion-conflict';
import {
	CANCEL_REPORTS,
	cancelCallsOf,
	cancelPair,
	cancelPortOf,
	cancelRows,
	cancelled,
	castsOf,
	held,
	sleep,
	until
} from './helpers/conversion-cancel';

describe('Asset conversion cancel 5 (#2151 Step 6c1, D: the candidate stays down)', function () {
	this.timeout(150000);
	const s = scratch('conversion-cancel-5-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it('D1. a restart after our cancel: restoreActions broadcasts the recorded cancel, never our candidate (section 5)', async () => {
				const x = await cancelPair(s, kind);
				const r = await cancelled(x, x.G);
				await x.p.restart(x.G);
				const before = [castsOf(x, x.G, r.cancelTxid), castsOf(x, x.G, x.cand)];
				x.p.managers[x.G].restoreFinalOpeningBroadcasts();
				await settleLong(x.p);
				expect([
					castsOf(x, x.G, r.cancelTxid) - before[0],
					castsOf(x, x.G, x.cand) - before[1]
				]).to.deep.equal([1, 0]);
			});

			it('D2. a taker that cancelled in the two-coin layout replays neither its tx_signatures nor its candidate at a reconnect the unfunded giver names, as it did before its cancel (section 5, v1.1 item 10, NIT-7)', async () => {
				const x = await cancelPair(
					s,
					kind,
					{},
					{ prepare: twoCoins, shape: 'taker-held' }
				);
				// The taker's packet never reaches the giver: it stays unfunded.
				x.p.link.clearRules();
				x.p.link.drop({ from: x.K, name: 'TX_SIGNATURES' });
				x.p.link.held.splice(0);
				const packets = (mark: number): number =>
					x.p.link.sent
						.slice(mark)
						.filter(
							(m): boolean => m.from === x.K && m.name === 'TX_SIGNATURES'
						).length;
				x.p.disconnect();
				let mark = x.p.link.sent.length;
				let casts = castsOf(x, x.K, x.cand);
				await x.p.reconnect();
				await settleLong(x.p);
				expect(
					[packets(mark), castsOf(x, x.K, x.cand) - casts],
					'fixture: before its cancel the taker replays and rebroadcasts'
				).to.deep.equal([1, 1]);
				expect(
					kindsOf(x.p, x.G),
					'fixture: the giver is unfunded'
				).to.not.include('conversion-funded');
				await cancelled(x, x.K);
				x.p.disconnect();
				mark = x.p.link.sent.length;
				casts = castsOf(x, x.K, x.cand);
				await x.p.reconnect();
				await settleLong(x.p);
				expect(packets(mark), 'no tx_signatures').to.equal(0);
				expect(castsOf(x, x.K, x.cand) - casts, 'no candidate').to.equal(0);
			});

			it("D3. the taker's late packet after our cancel records funded and broadcasts nothing (section 5, recordFunded)", async () => {
				const x = await cancelPair(s, kind, {}, { shape: 'taker-held' });
				const r = await cancelled(x, x.G);
				const casts = castsOf(x, x.G, x.cand);
				x.p.link.clearRules();
				x.p.link.release();
				await settleLong(x.p);
				expect(kindsOf(x.p, x.G), 'the packet is recorded').to.include(
					'conversion-funded'
				);
				expect(castsOf(x, x.G, x.cand), 'no candidate').to.equal(casts);
				expect(r.repeated).to.equal(false);
			});

			it('D4. each block rebroadcasts the cancel, until our own verdict is held (section 5, v1.1 item 3)', async () => {
				const x = await cancelPair(s, kind);
				const r = await cancelled(x, x.G);
				x.p.link.drop((m): boolean => m.name === 'custom:64');
				const casts = castsOf(x, x.G, r.cancelTxid);
				await blockOn(x, x.G, PAIR_HEIGHT + 1);
				await blockOn(x, x.G, PAIR_HEIGHT + 2);
				expect(castsOf(x, x.G, r.cancelTxid) - casts, 'one per block').to.equal(
					2
				);
				verdictOn(x, x.G, r.cancelTxid, factsOf(x, x.G).localInputs[0]);
				await settleLong(x.p);
				const after = castsOf(x, x.G, r.cancelTxid);
				await blockOn(x, x.G, PAIR_HEIGHT + 3);
				await blockOn(x, x.G, PAIR_HEIGHT + 4);
				expect(
					castsOf(x, x.G, r.cancelTxid),
					'none after the verdict'
				).to.equal(after);
			});

			it('D5. the rebroadcast stops at the revert (section 5)', async () => {
				const x = await cancelPair(s, kind);
				const r = await cancelled(x, x.G);
				const casts = castsOf(x, x.G, r.cancelTxid);
				await blockOn(x, x.G, PAIR_HEIGHT + 1);
				expect(
					castsOf(x, x.G, r.cancelTxid) - casts,
					'positive control'
				).to.equal(1);
				expect(
					await revertSide(x, x.G, {
						txid: r.cancelTxid,
						inputIndex: factsOf(x, x.G).localInputs[0],
						height: CONFLICT_HEIGHT
					}),
					'the giver reverts'
				).to.equal('ok');
				await settleLong(x.p);
				const after = castsOf(x, x.G, r.cancelTxid);
				await blockOn(x, x.G, PAIR_HEIGHT + 2);
				await blockOn(x, x.G, PAIR_HEIGHT + 3);
				expect(castsOf(x, x.G, r.cancelTxid), 'none after the revert').to.equal(
					after
				);
			});

			it('D6. the candidate seen at a height holds the rebroadcast back and reports cancelLost once (section 5, v1.1 item 3)', async () => {
				const x = await cancelPair(s, kind);
				const r = await cancelled(x, x.G);
				report(x, x.G, x.cand, PAIR_HEIGHT + 1, false);
				await settleLong(x.p);
				const casts = castsOf(x, x.G, r.cancelTxid);
				await blockOn(x, x.G, PAIR_HEIGHT + 2);
				await blockOn(x, x.G, PAIR_HEIGHT + 3);
				expect(castsOf(x, x.G, r.cancelTxid), 'held back').to.equal(casts);
				expect(countOf(x, x.G, CANCEL_REPORTS.cancelLost), 'once').to.equal(1);
			});

			it("D1b. a row read that throws at a restart counts as no cancel: the restore goes on and broadcasts our funded candidate (section 5, the diff review's NOTE-1)", async () => {
				const x = await cancelPair(s, kind);
				expect(kindsOf(x.p, x.G), 'fixture: funded').to.include(
					'conversion-funded'
				);
				await x.p.restart(x.G);
				sinon
					.stub(
						x.p.stores[x.G] as unknown as Record<string, () => unknown>,
						'conversionCancelled'
					)
					.throws(new Error('disk I/O error'));
				const casts = castsOf(x, x.G, x.cand);
				x.p.managers[x.G].restoreFinalOpeningBroadcasts();
				await settleLong(x.p);
				expect(castsOf(x, x.G, x.cand) - casts, 'our candidate').to.equal(1);
			});

			it('D7. the taker, which did not cancel, still broadcasts its candidate at its restart (section 5, positive control)', async () => {
				const x = await cancelPair(s, kind);
				const r = await cancelled(x, x.G);
				await x.p.restart(x.K);
				const casts = castsOf(x, x.K, x.cand);
				x.p.managers[x.K].restoreFinalOpeningBroadcasts();
				await settleLong(x.p);
				expect(castsOf(x, x.K, x.cand) - casts, 'its candidate').to.equal(1);
				expect(castsOf(x, x.K, r.cancelTxid), 'never our cancel').to.equal(0);
			});

			it("D7b. a released taker never looks up or cancels on its own: in the two-coin layout, released and funded on both sides, blocks make no lookup and no cancel at either side (section 7, the 6c1 code worker's pin of mutant t-block-unanswered)", async () => {
				const x = await cancelPair(s, kind, {}, { prepare: twoCoins });
				expect(
					factsOf(x, x.K).localInputs,
					'fixture: the taker holds a coin'
				).to.have.length(1);
				expect(kindsOf(x.p, x.G), 'fixture: the giver is funded').to.include(
					'conversion-funded'
				);
				for (const h of [PAIR_HEIGHT + 1, PAIR_HEIGHT + 2])
					for (const i of [x.K, x.G]) await blockOn(x, i, h);
				for (const i of [x.G, x.K]) {
					expect(
						cancelPortOf(x, i).finds,
						'side ' + i + ': no lookup'
					).to.deep.equal([]);
					expect(cancelRows(x, i), 'side ' + i + ': no cancel').to.deep.equal(
						[]
					);
					expect(
						cancelCallsOf(x, i),
						'side ' + i + ': no host call'
					).to.deep.equal([]);
					expect(
						countOf(x, i, CANCEL_REPORTS.timeoutCancel),
						'side ' + i + ': no timeout report'
					).to.equal(0);
				}
			});

			it('D8. a restart with our cancel and our local on disk broadcasts nothing, at the start or at a block (v1.1 item 3)', async () => {
				const x = await cancelPair(s, kind);
				const r = await cancelled(x, x.G);
				writeLocalLockRow(x, x.G);
				await x.p.restart(x.G);
				const before = [castsOf(x, x.G, r.cancelTxid), castsOf(x, x.G, x.cand)];
				x.p.managers[x.G].restoreFinalOpeningBroadcasts();
				await settleLong(x.p);
				await blockOn(x, x.G, PAIR_HEIGHT + 2);
				expect([
					castsOf(x, x.G, r.cancelTxid) - before[0],
					castsOf(x, x.G, x.cand) - before[1]
				]).to.deep.equal([0, 0]);
			});

			it('D9. a candidate seen at a height and then gone before our local: the cancel goes again at the next block (v1.1 item 3)', async () => {
				const x = await cancelPair(s, kind);
				const r = await cancelled(x, x.G);
				report(x, x.G, x.cand, PAIR_HEIGHT + 1, false);
				await settleLong(x.p);
				const casts = castsOf(x, x.G, r.cancelTxid);
				await blockOn(x, x.G, PAIR_HEIGHT + 2);
				expect(castsOf(x, x.G, r.cancelTxid), 'held back').to.equal(casts);
				report(x, x.G, x.cand, undefined);
				x.p.managers[x.G].forgetFinalFundingConfirmation(x.p.channelId, x.cand);
				await blockOn(x, x.G, PAIR_HEIGHT + 3);
				expect(castsOf(x, x.G, r.cancelTxid) - casts, 'again').to.equal(1);
				expect(
					countOf(x, x.G, CANCEL_REPORTS.cancelLost),
					'reported once'
				).to.equal(1);
			});

			it("D11. the timeout's lookup finds the candidate after our cancel was recorded during it: funded is recorded and nothing is broadcast (v1.1 item 4)", async () => {
				const x = await cancelPair(
					s,
					kind,
					{},
					{ shape: 'taker-held', giverReplyMs: 100, holdFinds: true }
				);
				const port = cancelPortOf(x, x.G);
				const found = held<Buffer | null>();
				port.findAnswer = (): Promise<Buffer | null> => found.promise;
				port.open();
				expect(
					await until(x, (): boolean => port.finds.length === 1),
					'the lookup is out'
				).to.equal(true);
				const r = await cancelled(x, x.G);
				const casts = castsOf(x, x.G, x.cand);
				found.resolve(candidateTx(x).toBuffer());
				await sleep(20);
				await settleLong(x.p);
				expect(kindsOf(x.p, x.G), 'found: funded').to.include(
					'conversion-funded'
				);
				expect(castsOf(x, x.G, x.cand), 'no candidate').to.equal(casts);
				expect(castsOf(x, x.G, r.cancelTxid), 'the cancel went').to.be.at.least(
					1
				);
			});
		});
});
