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
	STUB_COIN,
	stubSignCancel,
	txAbort,
	type IConversionCancelSigned,
	type IConversionPair
} from './helpers/conversion-managers';
import { kindsOf, MessageType } from './helpers/conversion-funding';
import {
	DIRECTION,
	expectPayment,
	PAIRS,
	quietOf,
	startAgain
} from './helpers/conversion-lock';
import {
	revertBoth,
	revertCallsOf,
	revertCtxOf
} from './helpers/conversion-revert';
import { candidateTx, settleLong } from './helpers/conversion-two-exits';
import {
	CONFLICT_HEIGHT,
	blockOn,
	conflictTx,
	countOf,
	factsOf,
	inputsOf,
	revertedRows,
	verdictOn,
	writeLocalLockRow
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

/**
 * Both hosts describe the layout with the shared input's serial id moved
 * from 0 to 10, still the initiator's (even), so the candidate's shared
 * input comes after the giver's coin: the layout check requires one shared
 * input of the initiator and ascending serials, and fixes no position.
 */
function sharedLast(p: IConversionPair): void {
	for (const h of p.hosts) {
		const describe = h.describe;
		h.describe = (ctx, proposals, facts): unknown => {
			const d = describe(ctx, proposals, facts) as {
				inputs: { serialId: bigint; isShared: boolean }[];
			};
			return {
				...d,
				// The layout lists its inputs in ascending serial order.
				inputs: d.inputs
					.map((i): { serialId: bigint; isShared: boolean } =>
						i.isShared ? { ...i, serialId: 10n } : i
					)
					.sort((a, b): number => (a.serialId < b.serialId ? -1 : 1))
			};
		};
	}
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
				// The 6c1 code worker's pin of t6-find: no lookup is tried, so
				// nothing else is reported.
				expect(
					x.p.errors[x.G].filter((e): boolean =>
						e.startsWith(CANCEL_REPORTS.lookupFailed)
					),
					'no lookupFailed'
				).to.deep.equal([]);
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

			// The 6c1 code worker's pins of the mutation check's survivors.

			it('T1b. after the lookup found and funded the candidate, a block makes no lookup (v1.1 item 2, mutant t-live-funded)', async () => {
				const x = await unfunded(s, kind);
				const port = cancelPortOf(x, x.G);
				port.findAnswer = async (): Promise<Buffer> =>
					candidateTx(x).toBuffer();
				open(x);
				expect(
					await until(x, (): boolean =>
						kindsOf(x.p, x.G).includes('conversion-funded')
					),
					'funded'
				).to.equal(true);
				await sleep(20);
				await settleLong(x.p);
				const finds = port.finds.length;
				await blockOn(x, x.G, PAIR_HEIGHT + 1);
				await blockOn(x, x.G, PAIR_HEIGHT + 2);
				expect(port.finds.length, 'no lookup').to.equal(finds);
			});

			it("T1c. a layout whose shared input is not first: the lookup still reads the shared input's script, the parent's funding output (v1.1 item 1, mutant t-key-script)", async () => {
				const x = await cancelPair(
					s,
					kind,
					{},
					{
						shape: 'taker-held',
						giverReplyMs: REPLY_MS,
						holdFinds: true,
						prepare: sharedLast
					}
				);
				const f = factsOf(x, x.G);
				expect(
					f.sharedIndex,
					'fixture: the shared input is not first'
				).to.not.equal(0);
				const port = cancelPortOf(x, x.G);
				port.findAnswer = async (): Promise<Buffer> =>
					candidateTx(x).toBuffer();
				open(x);
				expect(
					await until(x, (): boolean =>
						kindsOf(x.p, x.G).includes('conversion-funded')
					),
					'funded'
				).to.equal(true);
				expect(port.finds, 'one lookup').to.deep.equal([
					{
						candidate: x.cand,
						parent: x.parent,
						script: f.scripts[f.sharedIndex]
					}
				]);
			});

			it("T2b. after the timeout's cancel, a block makes no lookup (mutant t-live-cancelled)", async () => {
				const x = await unfunded(s, kind);
				const port = cancelPortOf(x, x.G);
				open(x);
				expect(
					await until(x, (): boolean => cancelRows(x, x.G).length === 1),
					'cancelled'
				).to.equal(true);
				await sleep(20);
				await settleLong(x.p);
				const finds = port.finds.length;
				await blockOn(x, x.G, PAIR_HEIGHT + 1);
				expect(port.finds.length, 'no lookup').to.equal(finds);
			});

			it('T2c. with a verdict held, a block makes no lookup (v1.1 item 16, mutant t-live-verdict)', async () => {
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
				x.p.link.drop((m): boolean => m.name === 'custom:64');
				verdictOn(x, x.G, conflictTx(x).getId(), inputsOf(x, x.G)[0]);
				await settleLong(x.p);
				const finds = port.finds.length;
				await blockOn(x, x.G, PAIR_HEIGHT + 1);
				expect(port.finds.length, 'no lookup').to.equal(finds);
				expect(cancelCallsOf(x, x.G), 'no cancel asked').to.deep.equal([]);
			});

			it('T2d. with our local on disk, so our revert is refused, a block makes no lookup (v1.1 item 16, mutant t-live-refusal)', async () => {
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
				writeLocalLockRow(x, x.G);
				const finds = port.finds.length;
				await blockOn(x, x.G, PAIR_HEIGHT + 1);
				expect(port.finds.length, 'no lookup').to.equal(finds);
			});

			it('T3b. lookupFailed is reported again after a lookup that read an answer: a throw, an absence whose cancel fails at its fetch, a throw again (v1.1 item 16, mutant t3-reset)', async () => {
				const x = await unfunded(s, kind);
				const port = cancelPortOf(x, x.G);
				const coin = hostCoin('t3b ' + kind, 50_000n);
				port.fetchAnswer = async (): Promise<Buffer | null> => {
					throw new Error('connection reset');
				};
				hostAnswers(
					x,
					x.G,
					(ctx): IConversionCancelSigned =>
						cancelFor(ctx, [...contextInputs(ctx), coinInput(coin)])
				);
				let n = 0;
				port.findAnswer = async (): Promise<Buffer | null> => {
					n += 1;
					if (n === 2) return null;
					throw new Error('electrum down ' + n);
				};
				open(x);
				expect(
					await until(x, (): boolean => port.finds.length === 1),
					'the timer looks up'
				).to.equal(true);
				await sleep(20);
				await settleLong(x.p);
				await blockOn(x, x.G, PAIR_HEIGHT + 1);
				expect(
					await until(x, (): boolean => port.fetches.length === 1),
					'the absence asks the host, whose coin is fetched'
				).to.equal(true);
				await sleep(20);
				await settleLong(x.p);
				await blockOn(x, x.G, PAIR_HEIGHT + 2);
				expect(port.finds, 'three lookups').to.have.length(3);
				expect(
					x.p.errors[x.G].filter((e): boolean =>
						e.startsWith(CANCEL_REPORTS.lookupFailed)
					),
					'reported again after the lookup that read'
				).to.deep.equal([
					CANCEL_REPORTS.lookupFailed + 'electrum down 1',
					CANCEL_REPORTS.lookupFailed + 'electrum down 3'
				]);
				expect(cancelRows(x, x.G), 'no row').to.deep.equal([]);
			});

			it('T4b. two blocks at the same height make one lookup (section 7, mutant t-looked-at)', async () => {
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
				await blockOn(x, x.G, PAIR_HEIGHT + 1);
				expect(port.finds, 'the block looks up').to.have.length(2);
				await blockOn(x, x.G, PAIR_HEIGHT + 1);
				expect(port.finds, 'the same height again: no lookup').to.have.length(
					2
				);
			});

			it('T6b. with no feerate estimate the lookup makes no find, and the next block tries again (section 7, mutant t-estimate)', async () => {
				// The default 120 s timer, so the taker's tx_abort starts the
				// lookup after the estimate is gone.
				const x = await cancelPair(s, kind, {}, { shape: 'taker-held' });
				const port = cancelPortOf(x, x.G);
				x.p.feerateEstimates[x.G] = async (): Promise<undefined> => undefined;
				x.p.link.inject(
					x.K,
					MessageType.TX_ABORT,
					txAbort(x.p.channelId, 'taker gives up')
				);
				await settleLong(x.p);
				expect(kindsOf(x.p, x.G), 'unanswered').to.include(
					'conversion-unanswered'
				);
				await sleep(20);
				await settleLong(x.p);
				await blockOn(x, x.G, PAIR_HEIGHT + 1);
				expect(port.finds, 'no find with no estimate').to.deep.equal([]);
				x.p.feerateEstimates[x.G] = async (): Promise<number> => 1000;
				await blockOn(x, x.G, PAIR_HEIGHT + 2);
				expect(
					await until(x, (): boolean => cancelRows(x, x.G).length === 1),
					'the next block looks up and cancels'
				).to.equal(true);
				expect(port.finds).to.have.length(1);
			});

			it("T6d. a timeout estimate of 400,000 sat/kw asks the host at the cap, 250,000 (the owner's cap)", async () => {
				const x = await cancelPair(s, kind, {}, { shape: 'taker-held' });
				x.p.feerateEstimates[x.G] = async (): Promise<number> => 400_000;
				x.p.link.inject(
					x.K,
					MessageType.TX_ABORT,
					txAbort(x.p.channelId, 'taker gives up')
				);
				await settleLong(x.p);
				expect(
					await until(x, (): boolean => cancelCallsOf(x, x.G).length === 1),
					'the timeout asks the host'
				).to.equal(true);
				const ctx = cancelCallsOf(x, x.G)[0];
				expect(
					{ cause: ctx.cause, feeratePerKw: ctx.feeratePerKw },
					'at the cap'
				).to.deep.equal({ cause: 'timeout', feeratePerKw: 250_000 });
			});

			it('T7b. after a found candidate that does not check, a block whose lookup would answer an absence makes no lookup and no cancel (section 7, mutants t-live-stopped and t7-stop)', async () => {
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
				port.findAnswer = async (): Promise<null> => null;
				await blockOn(x, x.G, PAIR_HEIGHT + 1);
				expect(port.finds, 'no lookup').to.have.length(1);
				expect(cancelCallsOf(x, x.G), 'no cancel').to.deep.equal([]);
				expect(cancelRows(x, x.G)).to.deep.equal([]);
			});

			it('T10b. a block while the lookup is out makes no second lookup (section 7, mutant t-looking)', async () => {
				const x = await unfunded(s, kind);
				const port = cancelPortOf(x, x.G);
				const found = held<Buffer | null>();
				port.findAnswer = (): Promise<Buffer | null> => found.promise;
				open(x);
				expect(
					await until(x, (): boolean => port.finds.length === 1),
					'the lookup is out'
				).to.equal(true);
				await blockOn(x, x.G, PAIR_HEIGHT + 1);
				expect(port.finds, 'one lookup out').to.have.length(1);
				found.resolve(null);
				await sleep(20);
				await settleLong(x.p);
			});

			it("T10c. the taker's packet funds the giver while the lookup's estimate is out: no find (v1.1 item 2, mutant t-live-second)", async () => {
				const x = await cancelPair(s, kind, {}, { shape: 'taker-held' });
				const port = cancelPortOf(x, x.G);
				const estimate = held<number | undefined>();
				x.p.feerateEstimates[x.G] = (): Promise<number | undefined> =>
					estimate.promise;
				// The taker's tx_abort starts the lookup, which waits on the
				// estimate.
				x.p.link.inject(
					x.K,
					MessageType.TX_ABORT,
					txAbort(x.p.channelId, 'taker gives up')
				);
				await settleLong(x.p);
				expect(kindsOf(x.p, x.G), 'unanswered').to.include(
					'conversion-unanswered'
				);
				await deliverPacket(x);
				expect(kindsOf(x.p, x.G), 'funded').to.include('conversion-funded');
				estimate.resolve(1000);
				await sleep(20);
				await settleLong(x.p);
				expect(port.finds, 'no find').to.deep.equal([]);
				expect(cancelCallsOf(x, x.G), 'no cancel asked').to.deep.equal([]);
			});

			it("T10d. the conversion reverted and a later one released while the lookup's estimate is out: no find for the old candidate (v1.1 item 16, mutant t-live-released)", async () => {
				const x = await cancelPair(s, kind, {}, { shape: 'taker-held' });
				const port = cancelPortOf(x, x.G);
				const estimate = held<number | undefined>();
				x.p.feerateEstimates[x.G] = (): Promise<number | undefined> =>
					estimate.promise;
				x.p.link.inject(
					x.K,
					MessageType.TX_ABORT,
					txAbort(x.p.channelId, 'taker gives up')
				);
				await settleLong(x.p);
				expect(kindsOf(x.p, x.G), 'unanswered').to.include(
					'conversion-unanswered'
				);
				try {
					// The taker's packets stay held: the later giver is released
					// and unfunded, with its own 120 s timer.
					await revertBoth(x);
					// The later conversion asks the estimate for its floor.
					x.p.feerateEstimates[x.G] = async (): Promise<number> => 1000;
					const later = await startAgain(x.p, 'cancel-7-t10d-' + kind);
					for (const i of [x.G, x.K])
						expect(
							later.kinds[i],
							'side ' + i + ' releases the later conversion'
						).to.include('conversion-released');
					estimate.resolve(1000);
					await sleep(20);
					await settleLong(x.p);
					expect(
						port.finds.filter((f): boolean => f.candidate === x.cand),
						'no find for the old candidate'
					).to.deep.equal([]);
					expect(cancelCallsOf(x, x.G), 'no cancel asked').to.deep.equal([]);
				} finally {
					STUB_COIN.salt = '';
				}
			});

			it('T1d. a found candidate whose funded row fails to write is not cancelled: the lookup ends at the found path (section 7, mutant t1-found-return)', async () => {
				const x = await unfunded(s, kind);
				const port = cancelPortOf(x, x.G);
				port.findAnswer = async (): Promise<Buffer> =>
					candidateTx(x).toBuffer();
				sinon
					.stub(x.p.stores[x.G], 'recordFinalConversionFunded')
					.throws(new Error('disk I/O error'));
				open(x);
				expect(
					await until(x, (): boolean => port.finds.length === 1),
					'looked up'
				).to.equal(true);
				await sleep(50);
				await settleLong(x.p);
				expect(cancelCallsOf(x, x.G), 'no cancel asked').to.deep.equal([]);
				expect(cancelRows(x, x.G), 'no row').to.deep.equal([]);
				expect(
					countOf(x, x.G, 'disk I/O error'),
					"the write's failure, reported"
				).to.equal(1);
			});

			it("T10e. a lookup whose find is out while the conversion reverts and a later one is released cancels nothing: no host asked and no row for the later conversion (the diff review's MUST-1 and P1)", async () => {
				const x = await cancelPair(s, kind, {}, { shape: 'taker-held' });
				const port = cancelPortOf(x, x.G);
				const found = held<Buffer | null>();
				port.findAnswer = (): Promise<Buffer | null> => found.promise;
				x.p.link.inject(
					x.K,
					MessageType.TX_ABORT,
					txAbort(x.p.channelId, 'taker gives up')
				);
				await settleLong(x.p);
				expect(
					await until(x, (): boolean => port.finds.length === 1),
					'the lookup is out'
				).to.equal(true);
				try {
					await revertBoth(x);
					const later = await startAgain(x.p, 'cancel-7-t10e-' + kind);
					for (const i of [x.G, x.K])
						expect(
							later.kinds[i],
							'side ' + i + ' releases the later conversion'
						).to.include('conversion-released');
					expect(
						later.kinds[x.G],
						'fixture: the later giver is not unanswered'
					).to.not.include('conversion-unanswered');
					found.resolve(null);
					await sleep(50);
					await settleLong(x.p);
					expect(cancelCallsOf(x, x.G), 'no host asked').to.deep.equal([]);
					expect(cancelRows(x, x.G), 'no cancel row').to.deep.equal([]);
				} finally {
					STUB_COIN.salt = '';
				}
			});

			it("T10f. a lookup whose find is out while the conversion reverts answers the old candidate: nothing is recorded or reported for the reverted digest (the diff review's MUST-1, the found path)", async () => {
				const x = await cancelPair(s, kind, {}, { shape: 'taker-held' });
				const port = cancelPortOf(x, x.G);
				const old = candidateTx(x);
				const found = held<Buffer | null>();
				port.findAnswer = (): Promise<Buffer | null> => found.promise;
				x.p.link.inject(
					x.K,
					MessageType.TX_ABORT,
					txAbort(x.p.channelId, 'taker gives up')
				);
				await settleLong(x.p);
				expect(
					await until(x, (): boolean => port.finds.length === 1),
					'the lookup is out'
				).to.equal(true);
				await revertBoth(x);
				const reports = x.p.errors[x.G].length;
				found.resolve(old.toBuffer());
				await sleep(50);
				await settleLong(x.p);
				expect(
					x.p.errors[x.G].slice(reports),
					'nothing reported'
				).to.deep.equal([]);
				expect(kindsOf(x.p, x.G), 'not funded').to.not.include(
					'conversion-funded'
				);
			});

			it("T10g. our own cancel recorded while the lookup's find is out, then an absence: the lookup asks nothing and broadcasts nothing more (section 7, the diff review's MUST-1, D11's absent twin)", async () => {
				const x = await cancelPair(s, kind, {}, { shape: 'taker-held' });
				const port = cancelPortOf(x, x.G);
				const found = held<Buffer | null>();
				port.findAnswer = (): Promise<Buffer | null> => found.promise;
				x.p.link.inject(
					x.K,
					MessageType.TX_ABORT,
					txAbort(x.p.channelId, 'taker gives up')
				);
				await settleLong(x.p);
				expect(
					await until(x, (): boolean => port.finds.length === 1),
					'the lookup is out'
				).to.equal(true);
				const out = await cancelOn(x, x.G);
				expect(out.error, "the operator's cancel").to.equal(undefined);
				await settleLong(x.p);
				const casts = castsOf(x, x.G, out.result!.cancelTxid);
				found.resolve(null);
				await sleep(50);
				await settleLong(x.p);
				expect(
					castsOf(x, x.G, out.result!.cancelTxid) - casts,
					'no repeat'
				).to.equal(0);
				expect(cancelCallsOf(x, x.G), 'the host asked once').to.have.length(1);
				expect(causeOf(x, x.G), 'the row').to.equal('operator');
			});

			it("T6c. a read that throws in the timeout's checks stops the lookup quietly: no find and no unhandled rejection (section 7, the diff review's NOTE-1)", async () => {
				const x = await cancelPair(s, kind, {}, { shape: 'taker-held' });
				const port = cancelPortOf(x, x.G);
				const rejections: unknown[] = [];
				const onRejection = (reason: unknown): void => {
					rejections.push(reason);
				};
				process.on('unhandledRejection', onRejection);
				try {
					sinon
						.stub(
							x.p.stores[x.G] as unknown as Record<string, () => unknown>,
							'conversionConflict'
						)
						.throws(new Error('disk I/O error'));
					x.p.link.inject(
						x.K,
						MessageType.TX_ABORT,
						txAbort(x.p.channelId, 'taker gives up')
					);
					await settleLong(x.p);
					expect(kindsOf(x.p, x.G), 'unanswered').to.include(
						'conversion-unanswered'
					);
					await blockOn(x, x.G, PAIR_HEIGHT + 1);
					await sleep(50);
					expect(port.finds, 'no find').to.deep.equal([]);
					expect(
						rejections.map((r): string =>
							r instanceof Error ? r.message : String(r)
						),
						'no unhandled rejection'
					).to.deep.equal([]);
				} finally {
					process.off('unhandledRejection', onRejection);
				}
			});

			it('H12b. after a host throw the timeout asks nothing more in this process: no host call and no lookup at the next blocks (v1.1 item 7, mutant h8-refused-set)', async () => {
				const x = await unfunded(s, kind);
				const port = cancelPortOf(x, x.G);
				hostAnswers(x, x.G, (): never => {
					throw new Error('The stub host declines');
				});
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
			});

			it("H13b at the timeout. a host input that another reservation takes while the timeout's fetch is out: refused at step 5, and the timeout asks nothing more (v1.1 item 7, v1.2 item 4, mutant step5-held-set)", async () => {
				const x = await unfunded(s, kind);
				const port = cancelPortOf(x, x.G);
				const coin = hostCoin('h13b-t ' + kind, 50_000n);
				const fetched = held<Buffer | null>();
				port.fetchAnswer = (): Promise<Buffer | null> => fetched.promise;
				let taken = false;
				const store = x.p.stores[x.G];
				const original = store.loadFinalSpliceWalletOutpoints.bind(store);
				sinon
					.stub(store, 'loadFinalSpliceWalletOutpoints')
					.callsFake((o?: Parameters<typeof original>[0]): Set<string> => {
						const set = original(o);
						if (taken) set.add(coin.getId() + ':0');
						return set;
					});
				hostAnswers(
					x,
					x.G,
					(ctx): IConversionCancelSigned =>
						cancelFor(ctx, [...contextInputs(ctx), coinInput(coin)])
				);
				open(x);
				expect(
					await until(x, (): boolean => port.fetches.length === 1),
					"the timeout's fetch is out"
				).to.equal(true);
				taken = true;
				fetched.resolve(coin.toBuffer());
				await sleep(20);
				await settleLong(x.p);
				expect(cancelRows(x, x.G), 'refused at step 5').to.deep.equal([]);
				const finds = port.finds.length;
				await blockOn(x, x.G, PAIR_HEIGHT + 1);
				await blockOn(x, x.G, PAIR_HEIGHT + 2);
				expect(cancelCallsOf(x, x.G), 'asked once').to.have.length(1);
				expect(port.finds.length, 'no lookup').to.equal(finds);
				expect(cancelRows(x, x.G)).to.deep.equal([]);
			});
		});
});
