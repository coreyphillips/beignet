/**
 * #2151 Step 6b, contract section 13 V10 to V13, D1, D3 and D4 as amended
 * by v1.1 items 1, 6, 9 and 20: the receiver that reverts (section 3), its
 * memo and its one check in flight, and the requester on a refusal
 * (section 5). Each case runs on both pairs: the plain parent (a
 * conversion to an asset) and the asset parent (to bitcoin).
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { scratch } from './helpers/channel-type-pairs';
import { PAIR_HEIGHT } from './helpers/conversion-managers';
import { settleLong } from './helpers/conversion-two-exits';
import { deferred, DIRECTION, PAIRS, quietOf } from './helpers/conversion-lock';
import { revertCallsOf } from './helpers/conversion-revert';
import {
	acksFrom,
	blockBoth,
	blockOn,
	CONFLICT_HEIGHT,
	CONFLICT_TEXTS,
	CONFLICT_TIP,
	conflictPair,
	conflictRows,
	conflictTx,
	countOf,
	deep,
	factsOf,
	injectAck,
	injectRequest,
	inputsOf,
	isAck,
	isRequest,
	marksNow,
	portOf,
	revertedRows,
	twoCoins,
	verdictOn,
	type ConflictVerdict,
	type IAckView
} from './helpers/conversion-conflict';

const brief = (a: IAckView): [string, boolean, string] => [
	a.candidate,
	a.agreed,
	a.reason
];

describe('Asset conversion conflict 4 (#2151 Step 6b, V10 to V13, D1, D3 and D4: the receiver reverts, refusals)', function () {
	this.timeout(150000);
	const s = scratch('conversion-conflict-4-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it("V10. a verified request reverts the receiver: its row records the verification's conflict, the host hears it once, and agreed = 1 leaves only once the row is on disk (section 3 checks 10 to 12)", async () => {
				const x = await conflictPair(s, kind);
				const tx = conflictTx(x);
				const index = inputsOf(x, x.K)[0];
				portOf(x, x.K).answer = deep(index, CONFLICT_HEIGHT);
				let atAck: unknown;
				x.p.link.taps.push((m): void => {
					if (m.from === x.K && isAck(m) && atAck === undefined)
						atAck = revertedRows(x, x.K);
				});
				const mark = marksNow(x);
				injectRequest(x, x.G, x.cand, tx.getId(), index);
				await settleLong(x.p);
				expect(
					acksFrom(x, x.K, mark.sent).map(brief),
					'the answer'
				).to.deep.equal([[x.cand, true, '']]);
				const row = {
					conflictTxid: tx.getId(),
					inputIndex: index,
					height: CONFLICT_HEIGHT
				};
				expect(atAck, 'the row was on disk when the ack left').to.deep.equal([
					row
				]);
				expect(revertedRows(x, x.K), 'the row').to.deep.equal([row]);
				expect(revertCallsOf(x, x.K), 'the host hears it once').to.have.length(
					1
				);
				expect(
					x.p.errors[x.K].slice(mark.errors[x.K]),
					'the report'
				).to.deep.equal([CONFLICT_TEXTS.reverted]);
				expect(quietOf(x, x.K), 'quiet ends').to.equal(false);
			});

			it('V11. a refuted claim is answered from memory within the block with no fetch, and fetched again at the next block (section 3 check 7, v1.1 item 20: D2 folded in)', async () => {
				const x = await conflictPair(s, kind);
				const port = portOf(x, x.K);
				const tx = conflictTx(x);
				const index = inputsOf(x, x.K)[0];
				for (const n of [1, 2]) {
					const mark = marksNow(x);
					injectRequest(x, x.G, x.cand, tx.getId(), index);
					await settleLong(x.p);
					expect(
						acksFrom(x, x.K, mark.sent).map(brief),
						'request ' + n
					).to.deep.equal([[x.cand, false, CONFLICT_TEXTS.notDeep]]);
				}
				expect(port.verifies, 'one fetch in the block').to.have.length(1);
				await blockOn(x, x.K, PAIR_HEIGHT + 1);
				injectRequest(x, x.G, x.cand, tx.getId(), index);
				await settleLong(x.p);
				expect(port.verifies, 'fetched again at the next block').to.have.length(
					2
				);
			});

			it('V12. a second request while a check is in flight gets no answer; the first is answered once its check ends (section 3 check 8, v1.1 item 9)', async () => {
				const x = await conflictPair(s, kind);
				const port = portOf(x, x.K);
				const pending = deferred<ConflictVerdict>();
				port.answer = (): Promise<ConflictVerdict> => pending.promise;
				const tx = conflictTx(x);
				const index = inputsOf(x, x.K)[0];
				const mark = marksNow(x);
				injectRequest(x, x.G, x.cand, tx.getId(), index);
				await settleLong(x.p);
				injectRequest(x, x.G, x.cand, tx.getId(), index);
				await settleLong(x.p);
				expect(acksFrom(x, x.K, mark.sent), 'no answer yet').to.deep.equal([]);
				expect(port.verifies, 'one check').to.have.length(1);
				pending.resolve(null);
				await settleLong(x.p);
				expect(
					acksFrom(x, x.K, mark.sent).map(brief),
					'the first answered (positive control), the second never'
				).to.deep.equal([[x.cand, false, CONFLICT_TEXTS.notDeep]]);
			});

			it('V13. a receiver holding its own verdict on the named conflict reverts with no fetch and records its own verdict (section 3 check 9, v1.1 item 1)', async () => {
				const x = await conflictPair(s, kind);
				const tx = conflictTx(x);
				const index = inputsOf(x, x.K)[0];
				x.p.link.drop({ from: x.K, name: 'custom:64' });
				verdictOn(x, x.K, tx.getId(), index, CONFLICT_HEIGHT + 1);
				await settleLong(x.p);
				const mark = marksNow(x);
				injectRequest(x, x.G, x.cand, tx.getId(), index);
				await settleLong(x.p);
				expect(acksFrom(x, x.K, mark.sent).map(brief)).to.deep.equal([
					[x.cand, true, '']
				]);
				expect(portOf(x, x.K).verifies, 'no fetch').to.deep.equal([]);
				expect(
					revertedRows(x, x.K),
					"its own verdict's index and height"
				).to.deep.equal([
					{
						conflictTxid: tx.getId(),
						inputIndex: index,
						height: CONFLICT_HEIGHT + 1
					}
				]);
			});

			it('N11. a check that resolves after the exchange is destroyed sends and reverts nothing (v1.1 item 23)', async () => {
				const x = await conflictPair(s, kind);
				const port = portOf(x, x.K);
				const pending = deferred<ConflictVerdict>();
				port.answer = (): Promise<ConflictVerdict> => pending.promise;
				const tx = conflictTx(x);
				const index = inputsOf(x, x.K)[0];
				const mark = marksNow(x);
				injectRequest(x, x.G, x.cand, tx.getId(), index);
				await settleLong(x.p);
				expect(
					port.verifies,
					'the check is out (positive control)'
				).to.have.length(1);
				x.p.managers[x.K].stopAssetOpenings();
				pending.resolve({
					inputIndex: index,
					height: CONFLICT_HEIGHT,
					depth: 6
				});
				await settleLong(x.p);
				expect(acksFrom(x, x.K, mark.sent), 'no answer').to.deep.equal([]);
				expect(revertedRows(x, x.K), 'no revert').to.deep.equal([]);
			});

			it('D1. a receiver one block behind answers notDeep; the requester re-asks at the next block with no backoff, and both sides revert (section 5)', async () => {
				const x = await conflictPair(s, kind);
				const tx = conflictTx(x);
				const index = inputsOf(x, x.K)[0];
				const mark = marksNow(x);
				verdictOn(x, x.K, tx.getId(), index);
				await settleLong(x.p);
				expect(
					acksFrom(x, x.G, mark.sent).map(brief),
					"the giver's first answer"
				).to.deep.equal([[x.cand, false, CONFLICT_TEXTS.notDeep]]);
				expect(
					revertedRows(x, x.K),
					'the taker keeps its verdict, released'
				).to.deep.equal([]);
				expect(conflictRows(x, x.K), 'its row stays').to.have.length(1);
				portOf(x, x.G).answer = deep(index, CONFLICT_HEIGHT);
				await blockBoth(x, CONFLICT_TIP + 1);
				for (const i of [x.G, x.K]) {
					expect(revertedRows(x, i), 'side ' + i + ' reverted').to.deep.equal([
						{
							conflictTxid: tx.getId(),
							inputIndex: index,
							height: CONFLICT_HEIGHT
						}
					]);
					expect(
						revertCallsOf(x, i),
						'side ' + i + ': the host once'
					).to.have.length(1);
					expect(
						countOf(x, i, CONFLICT_TEXTS.reverted, mark.errors[i]),
						'side ' + i + ' reports the revert once'
					).to.equal(1);
				}
				expect(
					x.p.errors[x.K].slice(mark.errors[x.K]),
					"the taker's reports"
				).to.deep.equal([
					CONFLICT_TEXTS.conflicted,
					CONFLICT_TEXTS.refused + CONFLICT_TEXTS.notDeep,
					CONFLICT_TEXTS.reverted
				]);
			});

			it("D3. refused is reported once per reason, the peer's control characters stripped, at most 8 reasons; an agreed = 0 with no request pending reports nothing (section 5, v1.1 item 6)", async () => {
				const x = await conflictPair(s, kind);
				x.p.link.drop(isRequest);
				const tx = conflictTx(x);
				const index = inputsOf(x, x.K)[0];
				verdictOn(x, x.K, tx.getId(), index);
				await settleLong(x.p);
				const mark = marksNow(x);
				let height = CONFLICT_TIP;
				const refuse = async (reason: string): Promise<void> => {
					injectAck(x, x.G, x.cand, false, reason);
					await settleLong(x.p);
				};
				const reask = async (): Promise<void> => {
					await blockOn(x, x.K, ++height);
				};
				await refuse('reason A');
				await refuse('reason B (unprompted)');
				await reask();
				await refuse('reason A');
				await reask();
				const bell = String.fromCharCode(7);
				const newline = String.fromCharCode(10);
				await refuse('reason' + bell + ' C' + newline);
				for (let n = 0; n < 8; n++) {
					await reask();
					await refuse('more ' + n);
				}
				expect(
					x.p.errors[x.K].slice(mark.errors[x.K]),
					"the taker's reports"
				).to.deep.equal([
					CONFLICT_TEXTS.refused + 'reason A',
					CONFLICT_TEXTS.refused + 'reason C',
					...[0, 1, 2, 3, 4, 5].map(
						(n): string => CONFLICT_TEXTS.refused + 'more ' + n
					)
				]);
				expect(revertedRows(x, x.K), 'still released').to.deep.equal([]);
			});

			it("D4. a conflict spending both of the candidate's non-shared inputs: both verdicts fire, the request names the first, and both sides revert at the first ask; the requester keeps the lowest index (section 3 check 10, v1.1 item 1)", async () => {
				const x = await conflictPair(s, kind, {}, [true, true], twoCoins);
				const both = inputsOf(x, x.G);
				expect(both, 'fixture: two non-shared inputs').to.have.length(2);
				// The requester is the side that arms the higher index first.
				const armed = (i: 0 | 1): number[] => {
					const f = factsOf(x, i);
					return [...f.localInputs, ...f.peerInputs];
				};
				const R = armed(x.G)[0] > armed(x.G)[1] ? x.G : x.K;
				const V = (1 - R) as 0 | 1;
				const order = armed(R);
				expect(
					order[0],
					'fixture: the higher index armed first'
				).to.be.greaterThan(order[1]);
				const tx = conflictTx(x, both);
				const low = Math.min(...both);
				portOf(x, V).answer = deep(low, CONFLICT_HEIGHT);
				const mark = marksNow(x);
				for (const n of order) verdictOn(x, R, tx.getId(), n);
				await settleLong(x.p);
				expect(
					x.p.link.sent
						.slice(mark.sent)
						.filter((m): boolean => m.from === R && isRequest(m)).length,
					'one request'
				).to.equal(1);
				expect(
					acksFrom(x, V, mark.sent).map(brief),
					"the receiver's answer"
				).to.deep.equal([[x.cand, true, '']]);
				for (const i of [R, V])
					expect(
						revertedRows(x, i),
						'side ' + i + ' reverted at the lowest index'
					).to.deep.equal([
						{
							conflictTxid: tx.getId(),
							inputIndex: low,
							height: CONFLICT_HEIGHT
						}
					]);
			});
		});
});
