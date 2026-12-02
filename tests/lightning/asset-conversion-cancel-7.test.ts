/**
 * #2151 Step 6c1, contract section 13 T1 to T7, T10 and T11, with H12,
 * H15 and H16: the giver's timeout (section 7, v1.1 items 2, 7 and 16,
 * v1.2 items 2, 4 and 9). The giver's reply timer is 100 ms (ACT's test
 * dep), and the chain port's `find` answers as each case says. Each case
 * runs on both pairs: the plain parent (a conversion to an asset) and the
 * asset parent (to bitcoin). T8 and T9, the node's own `find`, are in
 * asset-conversion-cancel-9.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import * as bitcoin from 'bitcoinjs-lib';
import { scratch } from './helpers/channel-type-pairs';
import {
	PAIR_HEIGHT,
	stubSignCancel,
	txAbort,
	type IConversionCancelSigned
} from './helpers/conversion-managers';
import { kindsOf, MessageType } from './helpers/conversion-funding';
import {
	DIRECTION,
	expectPayment,
	PAIRS,
	quietOf
} from './helpers/conversion-lock';
import { revertCallsOf, revertCtxOf } from './helpers/conversion-revert';
import { candidateTx, settleLong } from './helpers/conversion-two-exits';
import {
	CONFLICT_HEIGHT,
	blockOn,
	countOf,
	factsOf,
	revertedRows,
	verdictOn
} from './helpers/conversion-conflict';
import {
	CANCEL_BASE_TEXTS,
	CANCEL_REPORTS,
	cancelCallsOf,
	cancelFor,
	cancelOn,
	cancelPair,
	cancelPortOf,
	cancelRows,
	castsOf,
	coinInput,
	contextInputs,
	floorOf,
	held,
	hostAnswers,
	hostCoin,
	recordedCancel,
	sleep,
	until,
	type ICancelPair
} from './helpers/conversion-cancel';

const REPLY_MS = 100;

/** The giver released and unfunded: the taker's packet held on the link, the timer short. */
/** The giver's lookups answer from here on. */
const open = (x: ICancelPair): void => cancelPortOf(x, x.G).open();

const unfunded = (
	s: ReturnType<typeof scratch>,
	kind: 'plain' | 'asset',
	ports: ['cancel' | 'plain', 'cancel' | 'plain'] = ['cancel', 'cancel']
): Promise<ICancelPair> =>
	cancelPair(
		s,
		kind,
		{},
		{
			shape: 'taker-held',
			giverReplyMs: REPLY_MS,
			ports,
			holdFinds: true
		}
	);

/** The taker's held packet reaches the giver. */
async function deliverPacket(x: ICancelPair): Promise<void> {
	x.p.link.clearRules();
	x.p.link.release();
	await settleLong(x.p);
}

/** The cause of side i's recorded cancel. */
const causeOf = (x: ICancelPair, i: 0 | 1): unknown =>
	cancelRows(x, i)[0]?.cause;

describe("Asset conversion cancel 7 (#2151 Step 6c1, T: the giver's timeout)", function () {
	this.timeout(150000);
	const s = scratch('conversion-cancel-7-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it("T1. the candidate in the mempool at the timeout: the lookup, keyed on the parent's funding script and txid, finds it; funded is recorded and broadcast, nothing is cancelled (section 7, v1.1 item 1)", async () => {
				const x = await unfunded(s, kind);
				const port = cancelPortOf(x, x.G);
				port.findAnswer = async (): Promise<Buffer> =>
					candidateTx(x).toBuffer();
				const casts = castsOf(x, x.G, x.cand);
				open(x);
				expect(
					await until(x, (): boolean =>
						kindsOf(x.p, x.G).includes('conversion-funded')
					),
					'funded'
				).to.equal(true);
				const f = factsOf(x, x.G);
				expect(port.finds, 'one lookup').to.deep.equal([
					{
						candidate: x.cand,
						parent: x.parent,
						script: f.scripts[f.sharedIndex]
					}
				]);
				const kinds = kindsOf(x.p, x.G);
				expect(
					kinds.indexOf('conversion-funded'),
					'after its unanswered row'
				).to.be.above(kinds.indexOf('conversion-unanswered'));
				expect(castsOf(x, x.G, x.cand) - casts, 'broadcast').to.equal(1);
				expect(cancelCallsOf(x, x.G), 'no cancel asked').to.deep.equal([]);
				expect(cancelRows(x, x.G), 'no row').to.deep.equal([]);
				expect(
					countOf(x, x.G, CANCEL_BASE_TEXTS.unanswered),
					'the timer report'
				).to.equal(1);
				expect(countOf(x, x.G, CANCEL_REPORTS.timeoutCancel)).to.equal(0);
			});

			it("T2. the candidate absent at the timeout of an unreleased taker: the giver cancels (cause timeout, the timeout report), reverts by section 6's rule on its own verdict, tells its host once with localInput, the taker writes no release, conflict or revert and is not quiet, and a payment goes each way (section 7, v1.1 item 5, v1.2 item 8)", async () => {
				const x = await cancelPair(
					s,
					kind,
					{},
					{ shape: 'unreleased', giverReplyMs: REPLY_MS }
				);
				expect(
					await until(x, (): boolean => cancelRows(x, x.G).length === 1),
					'the giver cancels'
				).to.equal(true);
				expect(causeOf(x, x.G), 'cause').to.equal('timeout');
				expect(
					x.p.errors[x.G].filter((e): boolean =>
						e.startsWith('Asset conversion funding')
					),
					'the reports'
				).to.deep.equal([
					CANCEL_BASE_TEXTS.unanswered,
					CANCEL_REPORTS.timeoutCancel
				]);
				const cancel = recordedCancel(x, x.G);
				const index = factsOf(x, x.G).localInputs[0];
				verdictOn(x, x.G, cancel.getId(), index);
				await settleLong(x.p);
				expect(revertedRows(x, x.G), 'the giver reverts').to.deep.equal([
					{
						conflictTxid: cancel.getId(),
						inputIndex: index,
						height: CONFLICT_HEIGHT
					}
				]);
				expect(
					revertCallsOf(x, x.G).map((c): unknown => revertCtxOf(c).localInput),
					'member 14 once'
				).to.deep.equal([true]);
				for (const k of [
					'conversion-released',
					'conversion-conflict',
					'conversion-reverted'
				])
					expect(kindsOf(x.p, x.K), 'the taker: no ' + k).to.not.include(k);
				x.p.disconnect();
				await x.p.reconnect();
				await settleLong(x.p);
				for (const i of [x.G, x.K])
					expect(quietOf(x, i), 'side ' + i + ' not quiet').to.equal(false);
				await expectPayment(x, x.G, kind + '-t2-g');
				await expectPayment(x, x.K, kind + '-t2-k');
			});

			it('T3. a lookup that throws, then one whose history does not list the parent, cancel nothing and report lookupFailed once over the two blocks; the next block that reads an absence cancels (section 7, v1.1 items 1 and 16)', async () => {
				const x = await unfunded(s, kind);
				const port = cancelPortOf(x, x.G);
				port.findAnswer = async (): Promise<never> => {
					throw new Error('electrum down');
				};
				open(x);
				expect(
					await until(x, (): boolean => port.finds.length === 1),
					'the timer looks up'
				).to.equal(true);
				await sleep(20);
				// A history of another transaction only: the parent is not listed.
				port.history = [{ txid: 'ee'.repeat(32), height: PAIR_HEIGHT - 5 }];
				await blockOn(x, x.G, PAIR_HEIGHT + 1);
				expect(port.finds, 'looked up again').to.have.length(2);
				expect(
					x.p.errors[x.G].filter((e): boolean =>
						e.startsWith(CANCEL_REPORTS.lookupFailed)
					),
					'reported once, the first'
				).to.deep.equal([CANCEL_REPORTS.lookupFailed + 'electrum down']);
				expect(cancelCallsOf(x, x.G), 'no cancel').to.deep.equal([]);
				// The parent listed, the candidate not: an absence.
				port.history = [{ txid: x.parent, height: PAIR_HEIGHT - 10 }];
				await blockOn(x, x.G, PAIR_HEIGHT + 2);
				expect(
					await until(x, (): boolean => cancelRows(x, x.G).length === 1),
					'cancelled'
				).to.equal(true);
				expect(causeOf(x, x.G)).to.equal('timeout');
			});

			it('T4. after a restart, an unanswered giver with no funded and no cancel looks up at its first block, and cancels (section 7)', async () => {
				const x = await unfunded(s, kind);
				const port = cancelPortOf(x, x.G);
				port.findAnswer = async (): Promise<never> => {
					throw new Error('electrum down');
				};
				open(x);
				expect(
					await until(x, (): boolean => port.finds.length === 1),
					'the timer looks up'
				).to.equal(true);
				await sleep(20);
				await settleLong(x.p);
				expect(
					cancelRows(x, x.G),
					'no cancel before the restart'
				).to.deep.equal([]);
				port.findAnswer = async (): Promise<null> => null;
				const before = port.finds.length;
				// The restart's first block (the pair's build runs one).
				await x.p.restart(x.G);
				await settleLong(x.p);
				expect(port.finds.length - before, 'the first block looks up').to.equal(
					1
				);
				expect(
					await until(x, (): boolean => cancelRows(x, x.G).length === 1),
					'cancelled'
				).to.equal(true);
				expect(causeOf(x, x.G)).to.equal('timeout');
			});

			it("T5. the taker's tx_abort after the release leads to the lookup, before any timer (section 7)", async () => {
				const x = await cancelPair(s, kind, {}, { shape: 'taker-held' });
				const port = cancelPortOf(x, x.G);
				x.p.link.inject(
					x.K,
					MessageType.TX_ABORT,
					txAbort(x.p.channelId, 'taker gives up')
				);
				await settleLong(x.p);
				expect(kindsOf(x.p, x.G), 'unanswered').to.include(
					'conversion-unanswered'
				);
				expect(
					await until(x, (): boolean => cancelRows(x, x.G).length === 1),
					'cancelled'
				).to.equal(true);
				expect(port.finds, 'one lookup').to.have.length(1);
				expect(causeOf(x, x.G)).to.equal('timeout');
			});

			it("T6. with no find on the port the timer does today's: its row and report, no lookup and no cancel; with find it cancels (guard with its positive control, section 7)", async () => {
				const x = await unfunded(s, kind, ['plain', 'plain']);
				expect(
					await until(x, (): boolean =>
						kindsOf(x.p, x.G).includes('conversion-unanswered')
					),
					'unanswered'
				).to.equal(true);
				await sleep(50);
				await blockOn(x, x.G, PAIR_HEIGHT + 1);
				expect(
					countOf(x, x.G, CANCEL_BASE_TEXTS.unanswered),
					'the report'
				).to.equal(1);
				expect(cancelCallsOf(x, x.G), 'no cancel asked').to.deep.equal([]);
				expect(cancelRows(x, x.G)).to.deep.equal([]);
				const y = await unfunded(s, kind);
				open(y);
				expect(
					await until(y, (): boolean => cancelRows(y, y.G).length === 1),
					'positive control: with find it cancels'
				).to.equal(true);
			});

			it("T7. a found candidate whose witnesses do not check is reported as today's invalid packet and never cancelled (section 7)", async () => {
				const x = await unfunded(s, kind);
				const port = cancelPortOf(x, x.G);
				const bad = candidateTx(x);
				const shared = factsOf(x, x.G).sharedIndex;
				const w = Buffer.from(bad.ins[shared].witness[0]);
				w[3] ^= 1;
				bad.setWitness(shared, [w]);
				port.findAnswer = async (): Promise<Buffer> => bad.toBuffer();
				open(x);
				expect(
					await until(x, (): boolean => port.finds.length === 1),
					'looked up'
				).to.equal(true);
				await sleep(20);
				await settleLong(x.p);
				await blockOn(x, x.G, PAIR_HEIGHT + 1);
				expect(
					countOf(
						x,
						x.G,
						CANCEL_BASE_TEXTS.takerFunding + 'Invalid shared funding signature'
					),
					'the invalid packet report'
				).to.equal(1);
				expect(cancelCallsOf(x, x.G), 'no cancel').to.deep.equal([]);
				expect(kindsOf(x.p, x.G), 'not funded').to.not.include(
					'conversion-funded'
				);
			});

			it("T10. the taker's packet arrives while the lookup is out: no cancel and no host call (v1.1 item 2)", async () => {
				const x = await unfunded(s, kind);
				const port = cancelPortOf(x, x.G);
				const found = held<Buffer | null>();
				port.findAnswer = (): Promise<Buffer | null> => found.promise;
				open(x);
				expect(
					await until(x, (): boolean => port.finds.length === 1),
					'the lookup is out'
				).to.equal(true);
				await deliverPacket(x);
				expect(kindsOf(x.p, x.G), 'funded').to.include('conversion-funded');
				found.resolve(null);
				await sleep(20);
				await settleLong(x.p);
				expect(cancelCallsOf(x, x.G), 'no host call').to.deep.equal([]);
				expect(cancelRows(x, x.G), 'no row').to.deep.equal([]);
			});

			it("T11. the taker's packet arrives while the host's answer is out: no row and no broadcast of the cancel (v1.1 item 2, section 3 step 5)", async () => {
				const x = await unfunded(s, kind);
				const gate = held<void>();
				let signed: IConversionCancelSigned | undefined;
				hostAnswers(
					x,
					x.G,
					(ctx): Promise<IConversionCancelSigned> =>
						gate.promise.then(
							(): IConversionCancelSigned => (signed = stubSignCancel(ctx))
						)
				);
				open(x);
				expect(
					await until(x, (): boolean => cancelCallsOf(x, x.G).length === 1),
					'the host is asked'
				).to.equal(true);
				await deliverPacket(x);
				expect(kindsOf(x.p, x.G), 'funded').to.include('conversion-funded');
				gate.resolve();
				await sleep(20);
				await settleLong(x.p);
				expect(signed, 'fixture: the host answered').to.not.equal(undefined);
				expect(cancelRows(x, x.G), 'no row').to.deep.equal([]);
				expect(
					castsOf(x, x.G, signed!.transaction.getId()),
					'no broadcast'
				).to.equal(0);
			});

			it('H12. after a refused answer the timeout asks nothing more in this process: no host call and no lookup at the next block, and nothing reported (v1.1 item 7, v1.2 item 9)', async () => {
				const x = await unfunded(s, kind);
				const port = cancelPortOf(x, x.G);
				hostAnswers(
					x,
					x.G,
					(ctx): IConversionCancelSigned =>
						cancelFor(ctx, contextInputs(ctx), {
							fee: (t: bitcoin.Transaction): bigint => floorOf(ctx, t) - 1n
						})
				);
				open(x);
				expect(
					await until(x, (): boolean => cancelCallsOf(x, x.G).length === 1),
					'the host is asked'
				).to.equal(true);
				await sleep(20);
				await settleLong(x.p);
				const finds = port.finds.length;
				await blockOn(x, x.G, PAIR_HEIGHT + 1);
				await blockOn(x, x.G, PAIR_HEIGHT + 2);
				expect(cancelCallsOf(x, x.G), 'asked once').to.have.length(1);
				expect(port.finds.length, 'no lookup').to.equal(finds);
				expect(cancelRows(x, x.G)).to.deep.equal([]);
				expect(
					x.p.errors[x.G].filter((e): boolean =>
						e.startsWith('Asset conversion host')
					),
					'logged, not reported'
				).to.deep.equal([]);
			});

			it("H15. an operator cancel joins the timeout's, which step 5 stops at funded: the operator runs its own and records cause operator (v1.2 item 2)", async () => {
				const x = await unfunded(s, kind);
				const gate = held<void>();
				let first = true;
				hostAnswers(
					x,
					x.G,
					(ctx): IConversionCancelSigned | Promise<IConversionCancelSigned> => {
						if (!first) return stubSignCancel(ctx);
						first = false;
						return gate.promise.then(
							(): IConversionCancelSigned => stubSignCancel(ctx)
						);
					}
				);
				open(x);
				expect(
					await until(x, (): boolean => cancelCallsOf(x, x.G).length === 1),
					"the timeout's host call"
				).to.equal(true);
				const operator = cancelOn(x, x.G);
				await settleLong(x.p);
				await deliverPacket(x);
				gate.resolve();
				const out = await operator;
				expect(out.error, 'the operator is not refused').to.equal(undefined);
				expect(out.result?.repeated, 'its own').to.equal(false);
				expect(
					cancelCallsOf(x, x.G).map((c): string => c.cause),
					'the causes asked'
				).to.deep.equal(['timeout', 'operator']);
				expect(causeOf(x, x.G), 'the row').to.equal('operator');
			});

			it('H16. a fetch that throws at the timeout is not a host refusal: the next block asks again and records the cancel (v1.2 item 4)', async () => {
				const x = await unfunded(s, kind);
				const port = cancelPortOf(x, x.G);
				const coin = hostCoin('h16 ' + kind, 50_000n);
				let fails = 1;
				port.fetchAnswer = async (txid: string): Promise<Buffer | null> => {
					if (fails-- > 0) throw new Error('connection reset');
					return txid === coin.getId() ? coin.toBuffer() : null;
				};
				hostAnswers(
					x,
					x.G,
					(ctx): IConversionCancelSigned =>
						cancelFor(ctx, [...contextInputs(ctx), coinInput(coin)])
				);
				open(x);
				expect(
					await until(x, (): boolean => port.fetches.length === 1),
					'the first fetch'
				).to.equal(true);
				await sleep(20);
				await settleLong(x.p);
				expect(cancelRows(x, x.G), 'nothing yet').to.deep.equal([]);
				await blockOn(x, x.G, PAIR_HEIGHT + 1);
				expect(
					await until(x, (): boolean => cancelRows(x, x.G).length === 1),
					'recorded'
				).to.equal(true);
				expect(cancelCallsOf(x, x.G), 'asked twice').to.have.length(2);
				expect(causeOf(x, x.G)).to.equal('timeout');
			});
		});
});
