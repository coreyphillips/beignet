/**
 * #2151 Step 6c1, contract section 13 H1 to H11, H13, H14, H16a, H17 and
 * H18: the host's answers to member 15 (section 3 steps 3 to 5, v1.1
 * items 7, 8 and 20, v1.2 item 4). Each invalid answer is refused by its
 * reason, with nothing written or broadcast, and each case runs on both
 * pairs: the plain parent (a conversion to an asset) and the asset parent
 * (to bitcoin). The giver cancels. H17 and H18 are v1.1 item 20's two
 * reasons; H16a is v1.2 item 4's fetch throw at the operator. H10b and
 * H13b are the code worker's pins of v1.3 item 2's unwritten step 5
 * checks: the digest binding and the reservations' re-check.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import * as bitcoin from 'bitcoinjs-lib';
import { scratch } from './helpers/channel-type-pairs';
import {
	never,
	PAIR_HEIGHT,
	STUB_COIN,
	stubSignCancel,
	type IConversionCancelContext,
	type IConversionCancelSigned,
	type IStubCancelInput
} from './helpers/conversion-managers';
import { internalHash, kindsOf } from './helpers/conversion-funding';
import { DIRECTION, PAIRS, startAgain } from './helpers/conversion-lock';
import { digestOf, revertBoth } from './helpers/conversion-revert';
import {
	candidateTx,
	report,
	settleLong
} from './helpers/conversion-two-exits';
import { countOf, factsOf, twoCoins } from './helpers/conversion-conflict';
import {
	CANCEL_REASONS,
	CANCEL_REPORTS,
	CANCEL_TEXTS,
	cancelCallsOf,
	cancelFor,
	cancelOn,
	cancelPair,
	cancelPortOf,
	cancelRows,
	cancelled,
	candidateFee,
	castsOf,
	coinInput,
	contextInputs,
	floorOf,
	held,
	hostAnswers,
	hostCoin,
	until,
	type CancelPort,
	type ICancelPair
} from './helpers/conversion-cancel';

const R = CANCEL_REASONS;
const INVALID = CANCEL_TEXTS.invalid;
/** A P2TR script no stub coin pays, for a claimed prevout that differs. */
const OTHER_SCRIPT = Buffer.from('5120' + '11'.repeat(32), 'hex');
/** The strict reservation read's own text (FCE's walletHeld). */
const WALLET_HELD =
	'Asset conversion records cannot be read; wallet funding is held';

/** A host answer built from the engine's context, the pair and side i's port. */
type Variant = (
	ctx: IConversionCancelContext,
	x: ICancelPair,
	port: CancelPort
) => IConversionCancelSigned;

/** Side i's host answers `variant`; the cancel is refused with `text`, writing and broadcasting nothing. */
async function refusedWith(
	x: ICancelPair,
	i: 0 | 1,
	variant: Variant,
	text: string | ((answer: IConversionCancelSigned) => string),
	what: string
): Promise<void> {
	let answer: IConversionCancelSigned | undefined;
	hostAnswers(x, i, (ctx): IConversionCancelSigned => {
		answer = variant(ctx, x, cancelPortOf(x, i));
		return answer;
	});
	const casts = x.p.broadcasts[i].length;
	const out = await cancelOn(x, i);
	await settleLong(x.p);
	expect(answer, what + ': the host was asked').to.not.equal(undefined);
	const expected = typeof text === 'function' ? text(answer!) : text;
	expect(out, what).to.deep.equal({ error: expected });
	expect(cancelRows(x, i), what + ': no row').to.deep.equal([]);
	expect(x.p.broadcasts[i].length, what + ': no broadcast').to.equal(casts);
	expect(
		countOf(x, i, CANCEL_REPORTS.cancelled),
		what + ': no report'
	).to.equal(0);
}

/** The reserved inputs at the floor: the valid cancel. */
const valid: Variant = (ctx): IConversionCancelSigned =>
	cancelFor(ctx, contextInputs(ctx));

describe('Asset conversion cancel 3 (#2151 Step 6c1, H: the host answers)', function () {
	this.timeout(150000);
	const s = scratch('conversion-cancel-3-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			// One pair per kind for the invalid answers: a refusal writes nothing.
			let shared: Promise<ICancelPair> | undefined;
			const pair = (): Promise<ICancelPair> => (shared ??= cancelPair(s, kind));
			const variants = (
				x: ICancelPair
			): [
				string,
				Variant,
				string | ((a: IConversionCancelSigned) => string)
			][] => {
				const G = x.G;
				const cand = candidateFee(x);
				return [
					[
						'H1. a prevout missing',
						(ctx): IConversionCancelSigned => {
							const c = valid(ctx, x, cancelPortOf(x, G));
							c.prevouts.scripts.pop();
							return c;
						},
						INVALID + R.prevouts
					],
					[
						"H1b. a reserved input's claimed value differs from the release's",
						(ctx): IConversionCancelSigned => {
							const ins = contextInputs(ctx);
							ins[0] = { ...ins[0], value: ins[0].value + 1000n };
							return cancelFor(ctx, ins);
						},
						INVALID + R.prevouts
					],
					[
						'H2. only an input of the host',
						(ctx, _x, port): IConversionCancelSigned => {
							const coin = hostCoin('h2 ' + kind, 50_000n);
							port.offer(coin);
							return cancelFor(ctx, [coinInput(coin)]);
						},
						INVALID + R.none
					],
					[
						'H4. a witness that does not verify',
						(ctx): IConversionCancelSigned => {
							const c = valid(ctx, x, cancelPortOf(x, G));
							const w = Buffer.from(c.transaction.ins[0].witness[0]);
							w[5] ^= 1;
							c.transaction.setWitness(0, [w]);
							return c;
						},
						INVALID + R.witness
					],
					[
						'H5. a fee one sat below the floor',
						(ctx): IConversionCancelSigned =>
							cancelFor(ctx, contextInputs(ctx), {
								fee: (t): bigint => floorOf(ctx, t) - 1n
							}),
						(a): string =>
							INVALID +
							R.feeBelow(floorOf(cancelCallsOf(x, G).at(-1)!, a.transaction))
					],
					[
						"H6. host inputs that bring the cancel's feerate under the candidate's, at the floor",
						(ctx, _x, port): IConversionCancelSigned => {
							const rate = Number(cand.fee) / cand.vsize;
							for (let k = 1; k < 40; k++) {
								const added = Array.from(
									{ length: k },
									(_v, n): IStubCancelInput => {
										const coin = hostCoin('h6 ' + kind + ' ' + n, 20_000n);
										port.offer(coin);
										return coinInput(coin);
									}
								);
								const c = cancelFor(ctx, [...contextInputs(ctx), ...added]);
								const fee = floorOf(ctx, c.transaction);
								if (Number(fee) / c.transaction.virtualSize() < rate * 0.9)
									return c;
							}
							throw new Error('fixture: no cancel under the candidate feerate');
						},
						INVALID + R.feerate
					],
					[
						'H7. a weight over the standard limit, its large fee paid by a host input',
						(ctx, _x, port): IConversionCancelSigned => {
							const coin = hostCoin('h7 ' + kind, 5_000_000n);
							port.offer(coin);
							const c = cancelFor(
								ctx,
								[...contextInputs(ctx), coinInput(coin)],
								{
									outputScript: Buffer.alloc(100_010, 0x51),
									fee: (t): bigint => BigInt(t.virtualSize() * 20)
								}
							);
							expect(c.transaction.weight(), 'fixture').to.be.above(400_000);
							return c;
						},
						INVALID + R.weight
					],
					[
						'H13. a host input another conversion or a splice holds',
						(ctx, _x, port): IConversionCancelSigned => {
							const coin = hostCoin('h13 ' + kind, 50_000n);
							port.offer(coin);
							const store = x.p.stores[G];
							const original = store.loadFinalSpliceWalletOutpoints.bind(store);
							sinon
								.stub(store, 'loadFinalSpliceWalletOutpoints')
								.callsFake(
									(o?: Parameters<typeof original>[0]): Set<string> => {
										const set = original(o);
										set.add(coin.getId() + ':0');
										return set;
									}
								);
							return cancelFor(ctx, [...contextInputs(ctx), coinInput(coin)]);
						},
						INVALID + R.another
					],
					[
						"H14. a host input's claimed value differs from its fetched prevout",
						(ctx, _x, port): IConversionCancelSigned => {
							const coin = hostCoin('h14 ' + kind, 50_000n);
							port.offer(coin);
							return cancelFor(ctx, [
								...contextInputs(ctx),
								coinInput(coin, 60_000n)
							]);
						},
						INVALID + R.prevouts
					],
					[
						'H14b. a host input whose fetch answers null',
						(ctx): IConversionCancelSigned => {
							const coin = hostCoin('h14b ' + kind, 50_000n);
							return cancelFor(ctx, [...contextInputs(ctx), coinInput(coin)]);
						},
						INVALID + R.prevouts
					],
					// The 6c1 code worker's pins of the mutation check's survivors.
					[
						'H1d. one value more than the inputs (mutant h1-values)',
						(ctx): IConversionCancelSigned => {
							const c = valid(ctx, x, cancelPortOf(x, G));
							c.prevouts.values.push(c.prevouts.values[0]);
							return c;
						},
						INVALID + R.prevouts
					],
					[
						'H1e. a value that is not an integer (mutant h1-convert)',
						(ctx): IConversionCancelSigned => {
							const c = valid(ctx, x, cancelPortOf(x, G));
							(c.prevouts.values as unknown[])[0] = 1.5;
							return c;
						},
						INVALID + R.prevouts
					],
					[
						"H1b2. a reserved input's claimed script differs from the release's (H1b's script variant, mutant h1b-script)",
						(ctx): IConversionCancelSigned => {
							const ins = contextInputs(ctx);
							ins[0] = { ...ins[0], script: OTHER_SCRIPT };
							return cancelFor(ctx, ins);
						},
						INVALID + R.prevouts
					],
					[
						"H14d. a host input's claimed script differs from its fetched prevout (H14's script variant, mutant h14-script)",
						(ctx, _x, port): IConversionCancelSigned => {
							const coin = hostCoin('h14d ' + kind, 50_000n);
							port.offer(coin);
							return cancelFor(ctx, [
								...contextInputs(ctx),
								{ ...coinInput(coin), script: OTHER_SCRIPT }
							]);
						},
						INVALID + R.prevouts
					],
					[
						'H17. a reserved input spent twice',
						(ctx): IConversionCancelSigned => {
							const ins = contextInputs(ctx);
							return cancelFor(ctx, [ins[0], ...ins]);
						},
						INVALID + R.twice
					],
					[
						'H17b. an output of the candidate spent',
						(ctx, _x, port): IConversionCancelSigned => {
							const tx = candidateTx(x);
							port.offer(tx);
							const out: IStubCancelInput = {
								txid: tx.getId(),
								vout: 0,
								script: Buffer.from(tx.outs[0].script),
								value: BigInt(tx.outs[0].value),
								sign: false
							};
							return cancelFor(ctx, [...contextInputs(ctx), out]);
						},
						INVALID + R.twice
					],
					[
						'H18. a locktime past the tip',
						(ctx): IConversionCancelSigned =>
							cancelFor(ctx, contextInputs(ctx), {
								locktime: PAIR_HEIGHT + 100
							}),
						INVALID + R.final
					],
					[
						'H18b. a BIP 68 lock of one block on version 2',
						(ctx): IConversionCancelSigned =>
							cancelFor(
								ctx,
								contextInputs(ctx).map(
									(i): IStubCancelInput => ({
										...i,
										sequence: 1
									})
								)
							),
						INVALID + R.final
					]
				];
			};
			const NAMES = [
				'H1. a prevout missing',
				"H1b. a reserved input's claimed value differs from the release's",
				'H2. only an input of the host',
				'H4. a witness that does not verify',
				'H5. a fee one sat below the floor',
				"H6. host inputs that bring the cancel's feerate under the candidate's, at the floor",
				'H7. a weight over the standard limit, its large fee paid by a host input',
				'H13. a host input another conversion or a splice holds',
				"H14. a host input's claimed value differs from its fetched prevout",
				'H14b. a host input whose fetch answers null',
				'H17. a reserved input spent twice',
				'H17b. an output of the candidate spent',
				'H18. a locktime past the tip',
				'H18b. a BIP 68 lock of one block on version 2',
				'H1d. one value more than the inputs (mutant h1-values)',
				'H1e. a value that is not an integer (mutant h1-convert)',
				"H1b2. a reserved input's claimed script differs from the release's (H1b's script variant, mutant h1b-script)",
				"H14d. a host input's claimed script differs from its fetched prevout (H14's script variant, mutant h14-script)"
			];
			for (const name of NAMES)
				it(
					name +
						': refused by its reason, nothing written or broadcast (section 3 step 4, v1.1 items 8 and 20)',
					async () => {
						const x = await pair();
						const found = variants(x).find((v): boolean => v[0] === name);
						expect(found, 'fixture: the variant').to.not.equal(undefined);
						const [what, variant, text] = found!;
						await refusedWith(x, x.G, variant, text, what);
						// The 6c1 code worker's pin of h13-step4: step 4's check
						// refuses before any fetch (step 5's would refuse too).
						if (name.startsWith('H13.'))
							expect(
								cancelPortOf(x, x.G).fetches,
								'H13: the held coin is never fetched'
							).to.not.include(hostCoin('h13 ' + kind, 50_000n).getId());
					}
				);

			it("H0. positive control on the same pair: the stub's own answer goes (section 3)", async () => {
				const x = await pair();
				hostAnswers(
					x,
					x.G,
					(ctx): IConversionCancelSigned => stubSignCancel(ctx)
				);
				const r = await cancelled(x, x.G);
				expect(r.repeated).to.equal(false);
			});

			it("H3. a cancel that also spends the shared input, or the peer's coin in the two-coin layout, is refused (section 3 step 4)", async () => {
				const x = await cancelPair(s, kind, {}, { prepare: twoCoins });
				const f = factsOf(x, x.G);
				const candidateInput = (n: number): IStubCancelInput => ({
					txid: Buffer.from(f.unsigned.ins[n].hash).reverse().toString('hex'),
					vout: f.unsigned.ins[n].index,
					script: Buffer.from(f.scripts[n], 'hex'),
					value: BigInt(f.values[n]),
					sign: false
				});
				expect(f.peerInputs, 'fixture: the taker added a coin').to.have.length(
					1
				);
				await refusedWith(
					x,
					x.G,
					(ctx): IConversionCancelSigned =>
						cancelFor(ctx, [
							...contextInputs(ctx),
							candidateInput(f.sharedIndex)
						]),
					INVALID + R.shared,
					'the shared input'
				);
				await refusedWith(
					x,
					x.G,
					(ctx): IConversionCancelSigned =>
						cancelFor(ctx, [
							...contextInputs(ctx),
							candidateInput(f.peerInputs[0])
						]),
					INVALID + R.shared,
					"the peer's coin"
				);
			});

			it('H14c. a host input with no fetch on the port is refused for its prevouts (v1.1 item 8)', async () => {
				const x = await cancelPair(s, kind, {}, { ports: ['plain', 'plain'] });
				const coin = hostCoin('h14c ' + kind, 50_000n);
				hostAnswers(
					x,
					x.G,
					(ctx): IConversionCancelSigned =>
						cancelFor(ctx, [...contextInputs(ctx), coinInput(coin)])
				);
				expect(await cancelOn(x, x.G)).to.deep.equal({
					error: INVALID + R.prevouts
				});
				expect(cancelRows(x, x.G)).to.deep.equal([]);
			});

			it('H8. a host throw refuses with hostFailed and its message (section 3 step 3)', async () => {
				const x = await cancelPair(s, kind);
				hostAnswers(x, x.G, (): never => {
					throw new Error('The stub host declines the cancel');
				});
				expect(await cancelOn(x, x.G)).to.deep.equal({
					error: CANCEL_TEXTS.hostFailed + 'The stub host declines the cancel'
				});
				expect(cancelRows(x, x.G)).to.deep.equal([]);
			});

			it('H9. a host that never answers is refused at the 15 s bound, on a fake clock (section 3 step 3)', async () => {
				const x = await cancelPair(s, kind);
				hostAnswers(x, x.G, (): Promise<never> => never());
				const clock = sinon.useFakeTimers({
					toFake: ['setTimeout', 'clearTimeout']
				});
				try {
					const out = cancelOn(x, x.G);
					for (let n = 0; n < 20; n++) await clock.tickAsync(1000);
					expect(await out).to.deep.equal({
						error: CANCEL_TEXTS.hostFailed + R.timedOut
					});
				} finally {
					clock.restore();
				}
				expect(cancelRows(x, x.G)).to.deep.equal([]);
			});

			it('H10. a sighting at a height, then an exit requested, during the host call: nothing is written or broadcast, and the new refusal answers (section 3 step 5)', async () => {
				const x = await cancelPair(s, kind);
				const changes: [string, () => void, string][] = [
					[
						'a sighting at a height',
						(): void => report(x, x.G, x.cand, PAIR_HEIGHT + 1, false),
						CANCEL_TEXTS.inBlock
					],
					[
						'an exit requested',
						(): void => {
							x.p.stores[x.G].requestFinalOpeningExit(
								x.p.id,
								internalHash(x.parent)
							);
						},
						CANCEL_TEXTS.exitRequested
					]
				];
				for (const [what, change, text] of changes) {
					const gate = held<void>();
					const before = cancelCallsOf(x, x.G).length;
					hostAnswers(
						x,
						x.G,
						(ctx): Promise<IConversionCancelSigned> =>
							gate.promise.then(
								(): IConversionCancelSigned => stubSignCancel(ctx)
							)
					);
					const casts = x.p.broadcasts[x.G].length;
					const out = cancelOn(x, x.G);
					expect(
						await until(
							x,
							(): boolean => cancelCallsOf(x, x.G).length > before
						),
						what + ': the host is asked'
					).to.equal(true);
					change();
					gate.resolve();
					expect(await out, what).to.deep.equal({ error: text });
					await settleLong(x.p);
					expect(cancelRows(x, x.G), what + ': no row').to.deep.equal([]);
					expect(x.p.broadcasts[x.G].length, what + ': no broadcast').to.equal(
						casts
					);
					// The sighting goes again before the next change.
					report(x, x.G, x.cand, undefined);
				}
			});

			it('H11. a second operator cancel while the first is at the host joins it: one host call, one row, the same cancel, the second repeated (v1.1 item 7)', async () => {
				const x = await cancelPair(s, kind);
				const gate = held<void>();
				hostAnswers(
					x,
					x.G,
					(ctx): Promise<IConversionCancelSigned> =>
						gate.promise.then(
							(): IConversionCancelSigned => stubSignCancel(ctx)
						)
				);
				const first = cancelOn(x, x.G);
				expect(
					await until(x, (): boolean => cancelCallsOf(x, x.G).length === 1),
					'the first is at the host'
				).to.equal(true);
				const second = cancelOn(x, x.G);
				await settleLong(x.p);
				expect(cancelCallsOf(x, x.G), 'one host call so far').to.have.length(1);
				gate.resolve();
				const [a, b] = await Promise.all([first, second]);
				expect(a.result?.repeated, 'the first records').to.equal(false);
				expect(b, 'the second answers it, repeated').to.deep.equal({
					result: { ...a.result!, repeated: true }
				});
				expect(cancelCallsOf(x, x.G), 'one host call').to.have.length(1);
				expect(cancelRows(x, x.G), 'one row').to.have.length(1);
			});

			it("H16a. a fetch that throws refuses with hostFailed and the fetch's error (v1.2 item 4)", async () => {
				const x = await cancelPair(s, kind);
				const port = cancelPortOf(x, x.G);
				port.fetchAnswer = async (): Promise<Buffer | null> => {
					throw new Error('connection reset');
				};
				const coin = hostCoin('h16a ' + kind, 50_000n);
				hostAnswers(
					x,
					x.G,
					(ctx): IConversionCancelSigned =>
						cancelFor(ctx, [...contextInputs(ctx), coinInput(coin)])
				);
				expect(await cancelOn(x, x.G)).to.deep.equal({
					error: CANCEL_TEXTS.hostFailed + R.fetchFailed + 'connection reset'
				});
				expect(port.fetches, 'the coin was fetched').to.deep.equal([
					coin.getId()
				]);
				expect(cancelRows(x, x.G)).to.deep.equal([]);
				void bitcoin;
			});

			it("H13b. a host input that another reservation takes while its prevout is fetched is refused at step 5, with nothing written or broadcast (v1.2 item 4, v1.3 item 2's mutation pin)", async () => {
				const x = await cancelPair(s, kind);
				const port = cancelPortOf(x, x.G);
				const coin = hostCoin('h13b ' + kind, 50_000n);
				const fetched = held<Buffer | null>();
				port.fetchAnswer = (): Promise<Buffer | null> => fetched.promise;
				// The reservation that appears while the fetch is out (another
				// conversion or a splice): step 4's check ran before it.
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
				const casts = x.p.broadcasts[x.G].length;
				const out = cancelOn(x, x.G);
				expect(
					await until(x, (): boolean => port.fetches.length === 1),
					'the fetch is out'
				).to.equal(true);
				taken = true;
				fetched.resolve(coin.toBuffer());
				expect(await out, 'refused at step 5').to.deep.equal({
					error: INVALID + R.another
				});
				await settleLong(x.p);
				expect(cancelRows(x, x.G), 'no row').to.deep.equal([]);
				expect(x.p.broadcasts[x.G].length, 'no broadcast').to.equal(casts);
				expect(cancelCallsOf(x, x.G), 'the host asked once').to.have.length(1);
			});

			it("H10b. the conversion reverted and a later one released while a host input's prevout is fetched: step 5 refuses for the changed digest, with nothing written or broadcast (v1.1 item 18, v1.3 item 2's mutation pin)", async () => {
				const x = await cancelPair(s, kind);
				const port = cancelPortOf(x, x.G);
				const coin = hostCoin('h10b ' + kind, 50_000n);
				const fetched = held<Buffer | null>();
				port.fetchAnswer = (): Promise<Buffer | null> => fetched.promise;
				let signed: IConversionCancelSigned | undefined;
				hostAnswers(
					x,
					x.G,
					(ctx): IConversionCancelSigned =>
						(signed = cancelFor(ctx, [...contextInputs(ctx), coinInput(coin)]))
				);
				const before = digestOf(x, x.G);
				const out = cancelOn(x, x.G);
				try {
					expect(
						await until(x, (): boolean => port.fetches.length === 1),
						'the fetch is out'
					).to.equal(true);
					// The fetch has no bound: the revert and a later release run
					// while it is out.
					await revertBoth(x);
					const later = await startAgain(x.p, 'cancel-3-h10b-' + kind);
					for (const i of [x.G, x.K])
						expect(
							later.kinds[i],
							'side ' + i + ' releases the later conversion'
						).to.include('conversion-released');
					expect(digestOf(x, x.G), 'a new digest').to.not.equal(before);
					fetched.resolve(coin.toBuffer());
					expect(await out, 'refused at step 5').to.deep.equal({
						error: CANCEL_TEXTS.noReleased
					});
					await settleLong(x.p);
					for (const i of [x.G, x.K])
						expect(
							kindsOf(x.p, i),
							'side ' + i + ': no cancel row'
						).to.not.include('conversion-cancelled');
					expect(
						castsOf(x, x.G, signed!.transaction.getId()),
						'the cancel is never broadcast'
					).to.equal(0);
				} finally {
					STUB_COIN.salt = '';
				}
			});

			it("H10c. the operator's cancel while its estimate is out, the conversion reverted and a later one released: refused noReleased, no host asked, no row for either (the diff review's MUST-1, the operator's twin)", async () => {
				const x = await cancelPair(s, kind);
				const normal = x.p.feerateEstimates[x.G];
				const estimate = held<number | undefined>();
				x.p.feerateEstimates[x.G] = (): Promise<number | undefined> =>
					estimate.promise;
				const out = cancelOn(x, x.G);
				// The cancel asked for its estimate; the later conversion asks
				// its own.
				x.p.feerateEstimates[x.G] = normal;
				const before = digestOf(x, x.G);
				try {
					await revertBoth(x);
					const later = await startAgain(x.p, 'cancel-3-h10c-' + kind);
					for (const i of [x.G, x.K])
						expect(
							later.kinds[i],
							'side ' + i + ' releases the later conversion'
						).to.include('conversion-released');
					expect(digestOf(x, x.G), 'a new digest').to.not.equal(before);
					estimate.resolve(1000);
					expect(await out, 'bound to the digest it asked for').to.deep.equal({
						error: CANCEL_TEXTS.noReleased
					});
					await settleLong(x.p);
					expect(cancelCallsOf(x, x.G), 'no host asked').to.deep.equal([]);
					for (const i of [x.G, x.K])
						expect(
							kindsOf(x.p, i),
							'side ' + i + ': no cancel row'
						).to.not.include('conversion-cancelled');
				} finally {
					STUB_COIN.salt = '';
				}
			});

			it("H10d. a cancel that joined one in flight, when the conversion reverted and a later one was released meanwhile: refused noReleased at its first check, and no host asked for the later one (the diff review's MUST-1, mutant m1-first-bind)", async () => {
				const x = await cancelPair(s, kind);
				const gate = held<void>();
				hostAnswers(
					x,
					x.G,
					(ctx): Promise<IConversionCancelSigned> =>
						gate.promise.then(
							(): IConversionCancelSigned => stubSignCancel(ctx)
						)
				);
				const first = cancelOn(x, x.G);
				expect(
					await until(x, (): boolean => cancelCallsOf(x, x.G).length === 1),
					'the first is at the host'
				).to.equal(true);
				// With a rate, so no estimate's re-check: only the first check reads
				// the digest before the host.
				const second = cancelOn(x, x.G, { feeratePerKw: 1000 });
				try {
					await revertBoth(x);
					const later = await startAgain(x.p, 'cancel-3-h10d-' + kind);
					for (const i of [x.G, x.K])
						expect(
							later.kinds[i],
							'side ' + i + ' releases the later conversion'
						).to.include('conversion-released');
					gate.resolve();
					expect(await first, 'the first, at step 5').to.deep.equal({
						error: CANCEL_TEXTS.noReleased
					});
					expect(await second, 'the second, at its first check').to.deep.equal({
						error: CANCEL_TEXTS.noReleased
					});
					expect(cancelCallsOf(x, x.G), 'one host call').to.have.length(1);
				} finally {
					STUB_COIN.salt = '';
				}
			});

			// The 6c1 code worker's pins of the mutation check's survivors.

			it('H1c. an answer whose transaction is not a Transaction, or with no prevouts, is refused for its prevouts (mutants h-decode and h1-shape)', async () => {
				// A fresh pair: H0 records a cancel on the shared one.
				const x = await cancelPair(s, kind);
				await refusedWith(
					x,
					x.G,
					(ctx): IConversionCancelSigned =>
						({
							transaction: {},
							prevouts: valid(ctx, x, cancelPortOf(x, x.G)).prevouts
						}) as unknown as IConversionCancelSigned,
					INVALID + R.prevouts,
					'not a Transaction'
				);
				await refusedWith(
					x,
					x.G,
					(ctx): IConversionCancelSigned =>
						({
							transaction: valid(ctx, x, cancelPortOf(x, x.G)).transaction
						}) as unknown as IConversionCancelSigned,
					INVALID + R.prevouts,
					'no prevouts'
				);
			});

			it('H14c2. a fetch that answers bytes that are not a transaction is refused for its prevouts (mutant h14-decode)', async () => {
				// A fresh pair: H0 records a cancel on the shared one.
				const x = await cancelPair(s, kind);
				const port = cancelPortOf(x, x.G);
				port.fetchAnswer = async (): Promise<Buffer | null> =>
					Buffer.from('0102', 'hex');
				try {
					await refusedWith(
						x,
						x.G,
						(ctx): IConversionCancelSigned =>
							cancelFor(ctx, [
								...contextInputs(ctx),
								coinInput(hostCoin('h14c2 ' + kind, 50_000n))
							]),
						INVALID + R.prevouts,
						'not a transaction'
					);
				} finally {
					port.fetchAnswer = undefined;
				}
			});

			it('H13c. a reservation read that throws: its own walletHeld text alone, any other error after the unreadable prefix (v1.2 item 4, mutants h-invalid-other, h13-unreadable and h13-stem)', async () => {
				// A fresh pair: H0 records a cancel on the shared one.
				const x = await cancelPair(s, kind);
				const port = cancelPortOf(x, x.G);
				const coin = hostCoin('h13c ' + kind, 50_000n);
				port.offer(coin);
				const store = x.p.stores[x.G];
				const read = sinon
					.stub(store, 'loadFinalSpliceWalletOutpoints')
					.throws(new Error(WALLET_HELD));
				const added: Variant = (ctx): IConversionCancelSigned =>
					cancelFor(ctx, [...contextInputs(ctx), coinInput(coin)]);
				await refusedWith(x, x.G, added, WALLET_HELD, 'walletHeld');
				read.throws(new Error('disk I/O error'));
				await refusedWith(
					x,
					x.G,
					added,
					CANCEL_TEXTS.unreadable + 'disk I/O error',
					'another error'
				);
			});

			it('H5b. with a target of 5000 sat/kw, a fee at the relay floor but under the target is refused at the target (mutant h5-target)', async () => {
				// A fresh pair: H0 records a cancel on the shared one.
				const x = await cancelPair(s, kind);
				let answer: IConversionCancelSigned | undefined;
				hostAnswers(x, x.G, (ctx): IConversionCancelSigned => {
					answer = cancelFor(ctx, contextInputs(ctx), {
						fee: (t): bigint =>
							BigInt(ctx.candidateFeeSats) + BigInt(t.virtualSize())
					});
					return answer;
				});
				const out = await cancelOn(x, x.G, { feeratePerKw: 5000 });
				const ctx = cancelCallsOf(x, x.G).at(-1)!;
				const t = answer!.transaction;
				expect(
					Math.ceil((5000 * t.weight()) / 1000),
					'fixture: the target is above the relay floor'
				).to.be.above(Number(ctx.candidateFeeSats) + t.virtualSize());
				expect(out).to.deep.equal({
					error: INVALID + R.feeBelow(floorOf(ctx, t))
				});
				expect(cancelRows(x, x.G), 'no row').to.deep.equal([]);
			});

			it('H11b. two operator cancels in one turn after the row: both answer it repeated and each broadcasts it (v1.2 item 2, mutant join-recorded)', async () => {
				const x = await cancelPair(s, kind);
				const first = await cancelled(x, x.G);
				const casts = castsOf(x, x.G, first.cancelTxid);
				const [a, b] = await Promise.all([cancelOn(x, x.G), cancelOn(x, x.G)]);
				for (const out of [a, b])
					expect(out, 'repeated').to.deep.equal({
						result: { ...first, repeated: true }
					});
				expect(
					castsOf(x, x.G, first.cancelTxid) - casts,
					'each repeat broadcasts it'
				).to.equal(2);
				expect(cancelCallsOf(x, x.G), 'the host asked once').to.have.length(1);
			});

			it("H4b. a host input's own witness is not the engine's to check: one that does not verify still records (mutant h4-mine)", async () => {
				const x = await cancelPair(s, kind);
				const port = cancelPortOf(x, x.G);
				const coin = hostCoin('h4b ' + kind, 50_000n);
				port.offer(coin);
				hostAnswers(
					x,
					x.G,
					(ctx): IConversionCancelSigned =>
						cancelFor(ctx, [
							...contextInputs(ctx),
							{ ...coinInput(coin), sign: false }
						])
				);
				const r = await cancelled(x, x.G);
				expect(r.repeated, 'it records').to.equal(false);
			});

			it('H18c. a version 1 cancel whose sequence would be a BIP 68 lock on version 2 is final and records (mutant h18b-version)', async () => {
				const x = await cancelPair(s, kind);
				hostAnswers(
					x,
					x.G,
					(ctx): IConversionCancelSigned =>
						cancelFor(
							ctx,
							contextInputs(ctx).map(
								(i): IStubCancelInput => ({ ...i, sequence: 1 })
							),
							{ version: 1 }
						)
				);
				const r = await cancelled(x, x.G);
				expect(r.repeated, 'it records').to.equal(false);
			});

			it('H18d. a version 2 cancel with sequence 0 (a relative lock of 0 blocks) is final and records (mutant h18b-value)', async () => {
				const x = await cancelPair(s, kind);
				hostAnswers(
					x,
					x.G,
					(ctx): IConversionCancelSigned =>
						cancelFor(
							ctx,
							contextInputs(ctx).map(
								(i): IStubCancelInput => ({ ...i, sequence: 0 })
							)
						)
				);
				const r = await cancelled(x, x.G);
				expect(r.repeated, 'it records').to.equal(false);
			});

			it("H6b. at a funded giver, a cancel whose feerate is above the signed candidate's and not above the unsigned one's records: the candidate's rate is read on its signed bytes (mutant h6-signed)", async () => {
				const x = await cancelPair(s, kind);
				const port = cancelPortOf(x, x.G);
				const cand = candidateFee(x);
				expect(cand.vsize, 'fixture: signed bytes are larger').to.be.above(
					cand.unsignedVsize
				);
				hostAnswers(x, x.G, (ctx): IConversionCancelSigned => {
					for (let k = 1; k < 40; k++) {
						const added = Array.from(
							{ length: k },
							(_v, n): IStubCancelInput => {
								const coin = hostCoin('h6b ' + kind + ' ' + n, 20_000n);
								port.offer(coin);
								return coinInput(coin);
							}
						);
						let fits = false;
						const c = cancelFor(ctx, [...contextInputs(ctx), ...added], {
							fee: (t): bigint => {
								const v = BigInt(t.virtualSize());
								// The largest fee whose rate is not above the unsigned
								// candidate's.
								const fee = (cand.fee * v) / BigInt(cand.unsignedVsize);
								fits =
									fee >= floorOf(ctx, t) &&
									fee * BigInt(cand.vsize) > cand.fee * v;
								return fee;
							}
						});
						if (fits) return c;
					}
					throw new Error('fixture: no cancel between the two rates');
				});
				const r = await cancelled(x, x.G);
				expect(r.repeated, 'it records').to.equal(false);
			});
		});
});
