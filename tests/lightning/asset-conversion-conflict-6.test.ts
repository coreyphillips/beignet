/**
 * #2151 Step 6b, contract section 13 O1 to O4 as amended by v1.1 items 8
 * and 20 and v1.2 item 9: the one-sided reconnect (section 7). Each state
 * is reached through the exchange with the receiver's ack dropped once on
 * the link, then a disconnect. Each case runs on both pairs: the plain
 * parent (a conversion to an asset) and the asset parent (to bitcoin).
 *
 * O1 and O2 deliver the reverted side's messages after its
 * channel_reestablish (its unprompted ack, its channel_ready and its
 * retransmitted update) in one synchronous link turn (`link.burst`), as a
 * peer connection delivers back-to-back frames.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { MessageType } from '../../src/lightning/message/types';
import { scratch } from './helpers/channel-type-pairs';
import { conversionDeps } from './helpers/conversion-managers';
import { settleLong } from './helpers/conversion-two-exits';
import {
	DIRECTION,
	expectPayment,
	lockSide,
	PAIRS,
	payAndSettle,
	quietOf,
	warnings
} from './helpers/conversion-lock';
import { kindsOf } from './helpers/conversion-funding';
import {
	acksFrom,
	CONFLICT_BASE_TEXTS,
	CONFLICT_HEIGHT,
	CONFLICT_TEXTS,
	conflictLockRun,
	conflictPair,
	conflictTx,
	countOf,
	deep,
	inputsOf,
	marksNow,
	portOf,
	revertedRows,
	verdictOn,
	type IConflictPair
} from './helpers/conversion-conflict';

/**
 * `O` (the requester, released) asks about a conflict on its input; `R`
 * verifies it, reverts and answers agreed = 1, which the link drops once.
 */
async function lostAck(
	x: Pick<IConflictPair, 'p' | 'cand' | 'ports' | 'handles' | 'attachError'>,
	R: 0 | 1,
	O: 0 | 1
): Promise<{ conflict: string; index: number }> {
	const tx = conflictTx(x);
	const index = inputsOf(x, O)[0];
	portOf(x, R).answer = deep(index, CONFLICT_HEIGHT);
	x.p.link.drop({ from: R, name: 'custom:65' }, true);
	verdictOn(x, O, tx.getId(), index);
	await settleLong(x.p);
	expect(revertedRows(x, R), 'side ' + R + ' reverted').to.have.length(1);
	expect(revertedRows(x, O), 'side ' + O + ' is still released').to.deep.equal(
		[]
	);
	expect(quietOf(x, O), 'side ' + O + ' is quiet').to.equal(true);
	return { conflict: tx.getId(), index };
}

/** The names side i sent since `mark`, as `<name>`. */
const sentNames = (
	x: Pick<IConflictPair, 'p'>,
	i: 0 | 1,
	mark: number
): string[] =>
	x.p.link.sent
		.slice(mark)
		.filter((m): boolean => m.from === i)
		.map((m): string => m.name);

/** O1 and O2: the reverted side `R` pays and is refused; the reconnect delivers its burst. */
async function reconnectAfterRefusedPayment(
	x: IConflictPair,
	R: 0 | 1,
	O: 0 | 1,
	tag: string
): Promise<void> {
	const { conflict, index } = await lostAck(x, R, O);
	const before = marksNow(x);
	await payAndSettle(x, R, tag + '-refused');
	expect(
		x.p.recycled[O].slice(before.recycled[O]).length,
		'the released side recycles the reverted payer (fixture, as P4)'
	).to.be.greaterThan(0);
	x.p.disconnect();
	await settleLong(x.p);
	const mark = marksNow(x);
	x.p.link.burst(
		(m): boolean => m.from === R && m.type !== MessageType.CHANNEL_REESTABLISH
	);
	await x.p.reconnect();
	await settleLong(x.p);
	x.p.link.clearRules();
	const first = sentNames(x, R, mark.sent).filter(
		(n): boolean => n !== 'CHANNEL_REESTABLISH'
	)[0];
	expect(
		first,
		"the reverted side's first message after its reestablish"
	).to.equal('custom:65');
	expect(acksFrom(x, R, mark.sent)[0], 'its unprompted ack').to.include({
		candidate: x.cand,
		agreed: true,
		reason: ''
	});
	expect(
		revertedRows(x, O),
		'the released side reverts on its own verdict'
	).to.deep.equal([
		{ conflictTxid: conflict, inputIndex: index, height: CONFLICT_HEIGHT }
	]);
	expect(
		warnings(x, O, mark.sent),
		'no warning from the reconnect on'
	).to.deep.equal([]);
	expect(x.p.recycled[O].slice(mark.recycled[O]), 'no recycle').to.deep.equal(
		[]
	);
	expect(
		countOf(x, O, CONFLICT_TEXTS.reverted, mark.errors[O]),
		'reported once'
	).to.equal(1);
	for (const i of [0, 1] as const)
		expect(quietOf(x, i), 'side ' + i + ' not quiet').to.equal(false);
	// The refused payment's add was taken at the reconnect and stays: each
	// side's next payment goes (its add and the peer's fulfil).
	for (const [from, t] of [
		[R, '-r'],
		[O, '-o']
	] as const)
		expect(
			await payAndSettle(x, from, tag + t),
			'side ' + from + ' pays'
		).to.deep.equal({ fulfil: undefined });
}

describe('Asset conversion conflict 6 (#2151 Step 6b, O1 to O4: the one-sided reconnect)', function () {
	this.timeout(150000);
	const s = scratch('conversion-conflict-6-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it("O1. the P4a shape (the giver reverted, the taker released): the giver's unprompted ack precedes its channel_ready and its retransmitted update in one turn, and the taker reverts and takes them with no warning and no recycle (section 7 items 3 and 4, v1.1 items 8 and 20)", async () => {
				const x = await conflictPair(s, kind);
				await reconnectAfterRefusedPayment(x, x.G, x.K, kind + '-o1');
			});

			it('O2. the P4b shape (the taker reverted, the giver released): the same, roles swapped (section 7 items 3 and 4, v1.1 items 8 and 20)', async () => {
				const x = await conflictPair(s, kind);
				await reconnectAfterRefusedPayment(x, x.K, x.G, kind + '-o2');
			});

			it('O3. the P4c shape (the taker reverted, the giver released and unfunded): the taker sends its unprompted ack and no tx_abort, and the giver reverts with no conversion-unanswered and no unanswered report (section 7 items 2 and 3, v1.1 item 20)', async () => {
				const x = await conflictPair(s, kind, {}, [true, true], (p): void => {
					const G = p.opener;
					conversionDeps(p.managers[G]).giverReplyMs = 60 * 60_000;
					p.link.drop({ from: (1 - G) as 0 | 1, name: 'TX_SIGNATURES' });
				});
				x.p.link.clearRules();
				expect(
					kindsOf(x.p, x.G),
					'fixture: the giver is unfunded'
				).to.not.include('conversion-funded');
				const { conflict, index } = await lostAck(x, x.K, x.G);
				x.p.disconnect();
				await settleLong(x.p);
				const mark = marksNow(x);
				await x.p.reconnect();
				await settleLong(x.p);
				expect(
					sentNames(x, x.K, mark.sent),
					'the taker sends no tx_abort'
				).to.not.include('TX_ABORT');
				expect(acksFrom(x, x.K, mark.sent)[0], 'its unprompted ack').to.include(
					{ candidate: x.cand, agreed: true, reason: '' }
				);
				expect(revertedRows(x, x.G), 'the giver reverts').to.deep.equal([
					{ conflictTxid: conflict, inputIndex: index, height: CONFLICT_HEIGHT }
				]);
				expect(kindsOf(x.p, x.G), 'no conversion-unanswered').to.not.include(
					'conversion-unanswered'
				);
				expect(
					countOf(x, x.G, CONFLICT_BASE_TEXTS.unanswered, mark.errors[x.G]),
					'no unanswered report'
				).to.equal(0);
				await expectPayment(x, x.K, kind + '-o3');
			});

			it("O4. the P4d shape (the giver reverted, then the taker's own lock row written): the giver strips the taker's TLV 5 naming the reverted candidate, establishes, and reports lockedReverted once (section 7 item 1)", async () => {
				const r = await conflictLockRun(s, kind);
				await lostAck(r, r.G, r.K);
				expect(
					await lockSide(r, r.K),
					'the taker locks (as only a deep reorganisation allows)'
				).to.equal('ok');
				for (const n of [1, 2]) {
					r.p.disconnect();
					await settleLong(r.p);
					const mark = marksNow(r);
					await r.p.reconnect();
					await settleLong(r.p);
					const errors = r.p.errors[r.G].slice(mark.errors[r.G]);
					for (const text of [
						CONFLICT_BASE_TEXTS.notReestablished,
						CONFLICT_BASE_TEXTS.unknownFunding
					])
						expect(
							errors,
							'reconnect ' + n + ': the giver establishes'
						).to.not.include(text);
					expect(
						sentNames(r, r.G, mark.sent),
						'reconnect ' + n + ': the giver sends channel_ready'
					).to.include('CHANNEL_READY');
				}
				expect(
					countOf(r, r.G, CONFLICT_TEXTS.lockedReverted),
					'lockedReverted reported once'
				).to.equal(1);
			});
		});
});
