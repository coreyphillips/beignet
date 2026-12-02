/**
 * #2151 Step 6b, contract section 13 O5 to O7, L1 and L2 as amended by
 * v1.1 items 2, 9 and 20: the unprompted ack's bound and what takes it
 * (section 7), the requester's row across a restart, and the late answer
 * (section 8). Each case runs on both pairs: the plain parent (a
 * conversion to an asset) and the asset parent (to bitcoin).
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { scratch } from './helpers/channel-type-pairs';
import { settleLong } from './helpers/conversion-two-exits';
import {
	DIRECTION,
	expectPayment,
	PAIRS,
	quietOf,
	warnings
} from './helpers/conversion-lock';
import {
	revertCallsOf,
	revertSide,
	scopeKinds
} from './helpers/conversion-revert';
import {
	acksFrom,
	CONFLICT_HEIGHT,
	CONFLICT_TEXTS,
	conflictPair,
	conflictTx,
	deep,
	injectAck,
	injectRequest,
	inputsOf,
	marksNow,
	portOf,
	revertedRows,
	verdictOn,
	type IConflictPair
} from './helpers/conversion-conflict';

/** The taker asks, the giver verifies and reverts; its ack is dropped once when `lose`. */
async function giverReverts(
	x: IConflictPair,
	lose: boolean
): Promise<{ conflict: string; index: number }> {
	const tx = conflictTx(x);
	const index = inputsOf(x, x.K)[0];
	portOf(x, x.G).answer = deep(index, CONFLICT_HEIGHT);
	if (lose) x.p.link.drop({ from: x.G, name: 'custom:65' }, true);
	verdictOn(x, x.K, tx.getId(), index);
	await settleLong(x.p);
	expect(revertedRows(x, x.G), 'the giver reverted').to.have.length(1);
	return { conflict: tx.getId(), index };
}

/** Disconnect and reconnect; the mark taken in between. */
async function cycle(x: IConflictPair): Promise<ReturnType<typeof marksNow>> {
	x.p.disconnect();
	await settleLong(x.p);
	const mark = marksNow(x);
	await x.p.reconnect();
	await settleLong(x.p);
	return mark;
}

const unprompted = (x: IConflictPair, i: 0 | 1, mark: number): unknown[] =>
	acksFrom(x, i, mark)
		.filter((a): boolean => a.candidate === x.cand)
		.map((a): unknown => ({ agreed: a.agreed, reason: a.reason }));

describe('Asset conversion conflict 7 (#2151 Step 6b, O5 to O7, L1 and L2: the unprompted ack and the late answer)', function () {
	this.timeout(150000);
	const s = scratch('conversion-conflict-7-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it('O5. each reverted side sends one unprompted agreed = 1 per connection until a parent round passes N, and none after it (section 7 item 3)', async () => {
				const x = await conflictPair(s, kind);
				await giverReverts(x, false);
				expect(revertedRows(x, x.K), 'the taker reverted').to.have.length(1);
				for (const n of [1, 2]) {
					const mark = await cycle(x);
					for (const i of [x.G, x.K])
						expect(
							unprompted(x, i, mark.sent),
							'reconnect ' + n + ': side ' + i + ' (positive control)'
						).to.deep.equal([{ agreed: true, reason: '' }]);
				}
				await expectPayment(x, x.G, kind + '-o5');
				const mark = await cycle(x);
				for (const i of [x.G, x.K])
					expect(
						unprompted(x, i, mark.sent),
						'after a parent round: side ' + i
					).to.deep.equal([]);
			});

			it("O6. a released side with no verdict ignores the reverted side's unprompted ack: it writes, reports and reverts nothing (section 7 item 5, v1.1 item 20: reached through the 6a hook)", async () => {
				const x = await conflictPair(s, kind);
				expect(
					await revertSide(x, x.G),
					'the giver reverts by the hook'
				).to.equal('ok');
				await settleLong(x.p);
				const kinds = scopeKinds(x, x.K);
				const mark = await cycle(x);
				expect(
					unprompted(x, x.G, mark.sent),
					"the giver's unprompted ack (positive control)"
				).to.deep.equal([{ agreed: true, reason: '' }]);
				expect(scopeKinds(x, x.K), 'the taker writes nothing').to.deep.equal(
					kinds
				);
				expect(
					x.p.errors[x.K].slice(mark.errors[x.K]),
					'the taker reports nothing'
				).to.deep.equal([]);
				expect(quietOf(x, x.K), 'the taker is still released').to.equal(true);
			});

			it("O7. a requester that restarts between its request and the lost ack reverts on its row's verdict at the first reconnect, with no warning (section 2, section 7 item 4)", async () => {
				const x = await conflictPair(s, kind);
				const { conflict, index } = await giverReverts(x, true);
				expect(
					revertedRows(x, x.K),
					'the taker is still released'
				).to.deep.equal([]);
				let mark = marksNow(x);
				await x.p.restart(x.K, (): void => {
					mark = marksNow(x);
				});
				await settleLong(x.p);
				expect(
					revertedRows(x, x.K),
					'the taker reverts on its own verdict'
				).to.deep.equal([
					{ conflictTxid: conflict, inputIndex: index, height: CONFLICT_HEIGHT }
				]);
				expect(warnings(x, x.K, mark.sent), 'no warning').to.deep.equal([]);
				expect(revertCallsOf(x, x.K), 'the host hears it once').to.have.length(
					1
				);
				await expectPayment(x, x.K, kind + '-o7');
			});

			it('L1. a receiver that restarts after reverting answers a request naming the reverted candidate agreed = 1 from its rows, with no fetch (section 8)', async () => {
				const x = await conflictPair(s, kind);
				const { conflict, index } = await giverReverts(x, true);
				await x.p.restart(x.G, (): void => {
					// Its unprompted ack at the reconnect is lost too: only the
					// late answer reaches the taker.
					x.p.link.drop({ from: x.G, name: 'custom:65' }, true);
				});
				await settleLong(x.p);
				expect(
					revertedRows(x, x.K),
					'the taker reverts on the late answer'
				).to.deep.equal([
					{ conflictTxid: conflict, inputIndex: index, height: CONFLICT_HEIGHT }
				]);
				expect(
					portOf(x, x.G).verifies,
					'the giver fetched once, before its restart'
				).to.have.length(1);
			});

			it('L2. an ack naming a reverted candidate writes, sends and reports nothing on either side (section 8, v1.1 item 9)', async () => {
				const x = await conflictPair(s, kind);
				await giverReverts(x, false);
				for (const i of [x.G, x.K])
					expect(
						revertedRows(x, i),
						'side ' + i + ' reverted (positive control)'
					).to.have.length(1);
				const kinds = [scopeKinds(x, 0), scopeKinds(x, 1)];
				const mark = marksNow(x);
				injectAck(x, x.G, x.cand, true);
				injectAck(x, x.K, x.cand, false, 'late refusal');
				await settleLong(x.p);
				for (const i of [0, 1] as const) {
					expect(
						scopeKinds(x, i),
						'side ' + i + ' writes nothing'
					).to.deep.equal(kinds[i]);
					expect(
						x.p.link.sent
							.slice(mark.sent + 2)
							.filter((m): boolean => m.from === i),
						'side ' + i + ' sends nothing'
					).to.deep.equal([]);
					expect(
						x.p.errors[i].slice(mark.errors[i]),
						'side ' + i + ' reports nothing'
					).to.deep.equal([]);
				}
			});

			it('L3. on a channel with a reverted conversion, a request naming a candidate neither released nor reverted answers unknown; one naming the reverted candidate, agreed = 1 (section 3 check 2, section 8)', async () => {
				const x = await conflictPair(s, kind);
				expect(
					await revertSide(x, x.G),
					'the giver reverts by the hook'
				).to.equal('ok');
				await settleLong(x.p);
				const tx = conflictTx(x);
				const index = inputsOf(x, x.G)[0];
				const other = conflictTx(x, undefined, 1).getId();
				const mark = marksNow(x);
				injectRequest(x, x.K, other, tx.getId(), index);
				await settleLong(x.p);
				injectRequest(x, x.K, x.cand, tx.getId(), index);
				await settleLong(x.p);
				expect(
					acksFrom(x, x.G, mark.sent).map((a): unknown[] => [
						a.candidate,
						a.agreed,
						a.reason
					])
				).to.deep.equal([
					[other, false, CONFLICT_TEXTS.unknown],
					[x.cand, true, '']
				]);
			});
		});
});
