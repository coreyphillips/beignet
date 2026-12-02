/**
 * #2151 Step 6b, contract section 13 B1 to B4 and G2 as amended by v1.1
 * items 2, 9 and 15 and v1.2 item 4: the verdict, its row, its report and
 * its request (section 2), and an ack the requester cannot take (section
 * 4). Each case runs on both pairs: the plain parent (a conversion to an
 * asset) and the asset parent (to bitcoin).
 *
 * The verdict reaches each side through its handle, as the chain watcher's
 * would. The conflict is a real transaction spending the giver's coin, so
 * its txid reads differently in the two byte orders.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import {
	BeignetCustomSubtype,
	decodeCustomMessage
} from '../../src/lightning/message/custom';
import { finalBranchReaders } from '../../src/lightning/storage/final-branch-readers';
import { scratch } from './helpers/channel-type-pairs';
import { settleLong } from './helpers/conversion-two-exits';
import { candidateTx } from './helpers/conversion-two-exits';
import {
	adoptBoth,
	DIRECTION,
	PAIRS,
	quietOf
} from './helpers/conversion-lock';
import { revertCallsOf, revertSide } from './helpers/conversion-revert';
import {
	ackPayload,
	blockOn,
	CONFLICT_HEIGHT,
	CONFLICT_TEXTS,
	CONFLICT_TIP,
	conflictLockRun,
	conflictPair,
	conflictRows,
	conflictTx,
	countOf,
	expectedConflictRow,
	factsOf,
	injectAck,
	inputsOf,
	isRequest,
	marksNow,
	requestsFrom,
	revertedRows,
	twoCoins,
	verdictOn,
	type IConflictPair
} from './helpers/conversion-conflict';

const STRANGER = '02' + '5e'.repeat(32);

/** Side i wrote no row, reported nothing and sent no request since `mark`. */
function nothingFrom(
	x: IConflictPair,
	i: 0 | 1,
	mark: ReturnType<typeof marksNow>,
	what: string
): void {
	expect(conflictRows(x, i), what + ': no row').to.deep.equal([]);
	expect(
		x.p.errors[i].slice(mark.errors[i]),
		what + ': no report'
	).to.deep.equal([]);
	expect(requestsFrom(x, i, mark.sent), what + ': no request').to.deep.equal(
		[]
	);
}

describe('Asset conversion conflict 2 (#2151 Step 6b, B1 to B4 and G2: the verdict)', function () {
	this.timeout(150000);
	const s = scratch('conversion-conflict-2-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it('B1. a verdict for the released candidate writes one row and one report, and sends splice_conflict with both txids in internal order, in both roles (section 2, section 3 byte order)', async () => {
				for (const role of ['giver', 'taker'] as const) {
					const x = await conflictPair(s, kind);
					const i = role === 'giver' ? x.G : x.K;
					// The receiver never answers: only the requester's side is read.
					x.p.link.drop(isRequest);
					const tx = conflictTx(x);
					const index = inputsOf(x, i)[0];
					const mark = marksNow(x);
					verdictOn(x, i, tx.getId(), index);
					await settleLong(x.p);
					expect(conflictRows(x, i), role + ': one row').to.deep.equal([
						expectedConflictRow(x, i, tx.getId(), index)
					]);
					expect(
						x.p.errors[i].slice(mark.errors[i]),
						role + ': one report'
					).to.deep.equal([CONFLICT_TEXTS.conflicted]);
					expect(
						requestsFrom(x, i, mark.sent),
						role + ': one request'
					).to.deep.equal([
						{
							channelId: x.p.id,
							candidate: x.cand,
							conflict: tx.getId(),
							inputIndex: index,
							rawCandidate: candidateTx(x).getHash().toString('hex'),
							rawConflict: tx.getHash().toString('hex')
						}
					]);
					verdictOn(x, i, tx.getId(), index);
					await settleLong(x.p);
					expect(
						conflictRows(x, i),
						role + ': the same verdict again writes nothing'
					).to.have.length(1);
					expect(
						countOf(x, i, CONFLICT_TEXTS.conflicted, mark.errors[i]),
						role + ': reported once'
					).to.equal(1);
				}
			});

			it('B2. a verdict naming the shared input or an input the candidate lacks is ignored; the same verdict on its input writes the row (section 2, v1.1 item 9)', async () => {
				const x = await conflictPair(s, kind);
				x.p.link.drop(isRequest);
				const tx = conflictTx(x);
				const f = factsOf(x, x.K);
				const mark = marksNow(x);
				verdictOn(x, x.K, tx.getId(), f.sharedIndex);
				await settleLong(x.p);
				nothingFrom(x, x.K, mark, 'the shared input');
				verdictOn(x, x.K, tx.getId(), 7);
				await settleLong(x.p);
				nothingFrom(x, x.K, mark, 'an input the candidate lacks');
				const index = inputsOf(x, x.K)[0];
				verdictOn(x, x.K, tx.getId(), index);
				await settleLong(x.p);
				expect(
					conflictRows(x, x.K),
					'its input (positive control)'
				).to.deep.equal([expectedConflictRow(x, x.K, tx.getId(), index)]);
			});

			it('B3. a verdict for an unknown, a reverted or an adopted candidate is ignored; one for the released candidate writes the row (section 2, v1.1 item 9)', async () => {
				const x = await conflictPair(s, kind);
				x.p.link.drop(isRequest);
				const tx = conflictTx(x);
				const index = inputsOf(x, x.K)[0];
				const mark = marksNow(x);
				for (const [what, candidate] of [
					['the parent', x.parent],
					['another transaction', conflictTx(x, undefined, 1).getId()]
				] as const) {
					verdictOn(x, x.K, tx.getId(), index, CONFLICT_HEIGHT, candidate);
					await settleLong(x.p);
					nothingFrom(x, x.K, mark, what);
				}
				verdictOn(x, x.K, tx.getId(), index);
				await settleLong(x.p);
				expect(
					conflictRows(x, x.K),
					'the released candidate (positive control)'
				).to.deep.equal([expectedConflictRow(x, x.K, tx.getId(), index)]);

				expect(await revertSide(x, x.G), 'the giver reverts').to.equal('ok');
				await settleLong(x.p);
				const after = marksNow(x);
				verdictOn(x, x.G, tx.getId(), index);
				await settleLong(x.p);
				nothingFrom(x, x.G, after, 'a reverted candidate');

				const r = await conflictLockRun(s, kind);
				await adoptBoth(r);
				const adopted = marksNow(r);
				for (const i of [r.G, r.K]) {
					verdictOn(r, i, conflictTx(r).getId(), inputsOf(r, i)[0]);
					await settleLong(r.p);
					expect(
						conflictRows(r, i),
						'side ' + i + ', adopted: no row'
					).to.deep.equal([]);
					expect(
						requestsFrom(r, i, adopted.sent),
						'side ' + i + ', adopted: no request'
					).to.deep.equal([]);
				}
			});

			it('B4. after a restart the row is read back: the request leaves at the first reestablish with no verdict and no block, and is not reported again (section 2)', async () => {
				const x = await conflictPair(s, kind);
				x.p.link.drop(isRequest);
				const tx = conflictTx(x);
				const index = inputsOf(x, x.K)[0];
				verdictOn(x, x.K, tx.getId(), index);
				await settleLong(x.p);
				expect(conflictRows(x, x.K), 'the row').to.have.length(1);
				let mark = marksNow(x);
				await x.p.restart(x.K, (): void => {
					mark = marksNow(x);
				});
				await settleLong(x.p);
				expect(
					requestsFrom(x, x.K, mark.sent).map((r): unknown[] => [
						r.conflict,
						r.inputIndex
					]),
					'the request at the reestablish'
				).to.deep.equal([[tx.getId(), index]]);
				expect(
					countOf(x, x.K, CONFLICT_TEXTS.conflicted, mark.errors[x.K]),
					'not reported again'
				).to.equal(0);
				expect(x.ports[x.K]!.verifies, 'nothing verified').to.deep.equal([]);
			});

			it('B8. a failed row write keeps the verdict in memory, which still asks; the write is retried at the next block (section 2)', async () => {
				const x = await conflictPair(s, kind);
				x.p.link.drop(isRequest);
				const readers = finalBranchReaders(
					x.p.stores[x.K]
				) as unknown as Record<string, unknown>;
				const original = readers.recordConversionConflict;
				expect(
					original,
					'not implemented: IFinalBranchReaders.recordConversionConflict'
				).to.be.a('function');
				readers.recordConversionConflict = (): never => {
					throw new Error('the disk is full');
				};
				const tx = conflictTx(x);
				const index = inputsOf(x, x.K)[0];
				const mark = marksNow(x);
				try {
					verdictOn(x, x.K, tx.getId(), index);
					await settleLong(x.p);
				} finally {
					readers.recordConversionConflict = original;
				}
				expect(conflictRows(x, x.K), 'no row').to.deep.equal([]);
				expect(
					requestsFrom(x, x.K, mark.sent).map((r): string => r.conflict),
					'the memory verdict asks'
				).to.deep.equal([tx.getId()]);
				await blockOn(x, x.K, CONFLICT_TIP);
				expect(conflictRows(x, x.K), 'written at the next block').to.deep.equal(
					[expectedConflictRow(x, x.K, tx.getId(), index)]
				);
			});

			it("B9. a verdict naming another conflict replaces the kept one only when the kept conflict's own input reports a different spender (v1.2 item 6)", async () => {
				const x = await conflictPair(s, kind, {}, [true, true], twoCoins);
				x.p.link.drop(isRequest);
				const [a, b] = inputsOf(x, x.K);
				const first = conflictTx(x, [a], 1).getId();
				const second = conflictTx(x, [b], 2).getId();
				const third = conflictTx(x, [a], 3).getId();
				verdictOn(x, x.K, first, a);
				verdictOn(x, x.K, second, b);
				await settleLong(x.p);
				expect(
					conflictRows(x, x.K).map((r): unknown => r.conflictTxid),
					'another input: the first stays'
				).to.deep.equal([first]);
				verdictOn(x, x.K, third, a);
				await settleLong(x.p);
				expect(
					conflictRows(x, x.K).map((r): unknown => r.conflictTxid),
					'its own input, another spender: replaced'
				).to.deep.equal([first, third]);
			});

			it('G2. a requester with no verdict ignores agreed = 1; with its verdict it ignores one naming another candidate and reverts on one naming its own (section 4, v1.2 item 4)', async () => {
				const x = await conflictPair(s, kind);
				x.p.link.drop(isRequest);
				const mark = marksNow(x);
				injectAck(x, x.G, x.cand, true);
				await settleLong(x.p);
				expect(quietOf(x, x.K), 'no verdict: still released').to.equal(true);
				expect(revertedRows(x, x.K), 'no verdict: no row').to.deep.equal([]);
				expect(
					x.p.errors[x.K].slice(mark.errors[x.K]),
					'no verdict: no report'
				).to.deep.equal([]);

				const tx = conflictTx(x);
				const index = inputsOf(x, x.K)[0];
				verdictOn(x, x.K, tx.getId(), index);
				await settleLong(x.p);
				for (const [what, candidate] of [
					['the parent', x.parent],
					['another transaction', conflictTx(x, undefined, 1).getId()]
				] as const) {
					injectAck(x, x.G, candidate, true);
					await settleLong(x.p);
					expect(quietOf(x, x.K), what + ': still released').to.equal(true);
					expect(revertedRows(x, x.K), what + ': no row').to.deep.equal([]);
				}
				const before = marksNow(x);
				injectAck(x, x.G, x.cand, true);
				await settleLong(x.p);
				expect(
					revertedRows(x, x.K),
					'its own candidate (positive control)'
				).to.deep.equal([
					{
						conflictTxid: tx.getId(),
						inputIndex: index,
						height: CONFLICT_HEIGHT
					}
				]);
				expect(quietOf(x, x.K), 'quiet ends').to.equal(false);
				expect(
					x.p.errors[x.K].slice(before.errors[x.K]),
					'reported once'
				).to.deep.equal([CONFLICT_TEXTS.reverted]);
				expect(revertCallsOf(x, x.K), 'the host hears it once').to.have.length(
					1
				);
			});

			it("G6. with its verdict held, an agreed = 1 from a node other than the channel's peer changes nothing; the same ack from the peer reverts (section 3 check 1, section 4)", async () => {
				const x = await conflictPair(s, kind);
				x.p.link.drop(isRequest);
				const tx = conflictTx(x);
				const index = inputsOf(x, x.K)[0];
				verdictOn(x, x.K, tx.getId(), index);
				await settleLong(x.p);
				const mark = marksNow(x);
				x.p.managers[x.K].handleAssetOpenFrame(
					STRANGER,
					BeignetCustomSubtype.SPLICE_CONFLICT_ACK,
					decodeCustomMessage(ackPayload(x, x.cand, true)).payload
				);
				await settleLong(x.p);
				expect(quietOf(x, x.K), 'a stranger: still released').to.equal(true);
				expect(revertedRows(x, x.K), 'a stranger: no row').to.deep.equal([]);
				expect(
					x.p.errors[x.K].slice(mark.errors[x.K]),
					'a stranger: no report'
				).to.deep.equal([]);
				injectAck(x, x.G, x.cand, true);
				await settleLong(x.p);
				expect(
					revertedRows(x, x.K),
					'the peer (positive control)'
				).to.have.length(1);
			});

			it('B10. a verdict written while disconnected is reported at its write: after a restart before the first ask, the request leaves at the reestablish, and conflicted is reported exactly once, before the refusal (section 2, v1.5 item 1)', async () => {
				const x = await conflictPair(s, kind);
				const tx = conflictTx(x);
				const index = inputsOf(x, x.K)[0];
				x.p.disconnect();
				await settleLong(x.p);
				const mark = marksNow(x);
				verdictOn(x, x.K, tx.getId(), index);
				await settleLong(x.p);
				expect(conflictRows(x, x.K), 'the row').to.have.length(1);
				expect(
					requestsFrom(x, x.K, mark.sent),
					'no request while disconnected'
				).to.deep.equal([]);
				await x.p.restart(x.K);
				await settleLong(x.p);
				expect(
					requestsFrom(x, x.K, mark.sent).map((r): string => r.conflict),
					'the request at the reestablish'
				).to.deep.equal([tx.getId()]);
				expect(
					x.p.errors[x.K].slice(mark.errors[x.K]),
					"the taker's reports"
				).to.deep.equal([
					CONFLICT_TEXTS.conflicted,
					CONFLICT_TEXTS.refused + CONFLICT_TEXTS.notDeep
				]);
			});
		});
});
