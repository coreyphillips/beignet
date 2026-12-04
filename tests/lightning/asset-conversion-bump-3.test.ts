/**
 * #2151 Step 6d, contract section 15 H1 to H16 as amended by v1.1: the
 * host's answers to member 16 (section 4.4, with S7's held-set check of
 * every input and S8's refusal of any input other than this side's
 * candidate outputs; M3 drops H6, S8 drops H7, H8 and H14), the host call
 * (H13) and the digest binding after its await (H15, H16). Each invalid
 * answer is refused by its reason, with nothing written or broadcast. The
 * giver, the fee payer, bumps. H4, H10 and H15 run on both pairs; the
 * rest on the plain parent. The labels H6, H7 and H8 are reused here for
 * S7's another, S8's other and the witness, in the order of section 4.4.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import * as bitcoin from 'bitcoinjs-lib';
import { scratch } from './helpers/channel-type-pairs';
import {
	never,
	PAIR_HEIGHT,
	STUB_COIN,
	stubCancelTransaction,
	stubSignBump,
	type IConversionBumpContext,
	type IConversionBumpSigned,
	type IStubCancelInput
} from './helpers/conversion-managers';
import { internalHash, kindsOf } from './helpers/conversion-funding';
import { DIRECTION, PAIRS, startAgain } from './helpers/conversion-lock';
import { digestOf, revertBoth } from './helpers/conversion-revert';
import { report, settleLong } from './helpers/conversion-two-exits';
import { factsOf, twoCoins } from './helpers/conversion-conflict';
import {
	castsOf,
	coinInput,
	held,
	hostCoin,
	until,
	writeCancel,
	type ICancelPair
} from './helpers/conversion-cancel';
import {
	BUMP_FEERATE,
	BUMP_REASONS,
	BUMP_TEXTS,
	bigChange,
	bumpCallsOf,
	bumpFloorOf,
	bumpOn,
	bumpPair,
	bumpRows,
	bumped,
	candidateOutput,
	childFor,
	contextOutputs,
	hostBumps,
	signedCandidate,
	candidateOwnFee
} from './helpers/conversion-bump';

const R = BUMP_REASONS;
const INVALID = BUMP_TEXTS.invalid;
/** A P2TR script no stub coin pays, for a claimed prevout that differs. */
const OTHER_SCRIPT = Buffer.from('5120' + '11'.repeat(32), 'hex');

/** A host answer built from the engine's context and the pair. */
type Variant = (ctx: IConversionBumpContext, x: ICancelPair) => unknown;

/** Side i's host answers `variant`; the bump is refused with `text`, writing and broadcasting nothing. */
async function refusedWith(
	x: ICancelPair,
	i: 0 | 1,
	variant: Variant,
	text: string | ((answer: IConversionBumpSigned) => string),
	what: string,
	options: { feeratePerKw?: number } = { feeratePerKw: BUMP_FEERATE }
): Promise<void> {
	let answer: unknown;
	hostBumps(x, i, (ctx): unknown => {
		answer = variant(ctx, x);
		return answer;
	});
	const casts = x.p.broadcasts[i].length;
	const out = await bumpOn(x, i, options);
	await settleLong(x.p);
	expect(answer, what + ': the host was asked').to.not.equal(undefined);
	const expected =
		typeof text === 'function' ? text(answer as IConversionBumpSigned) : text;
	expect(out, what).to.deep.equal({ error: expected });
	expect(bumpRows(x, i), what + ': no row').to.deep.equal([]);
	expect(x.p.broadcasts[i].length, what + ': no broadcast').to.equal(casts);
}

/** Side i's candidate input `n` (unsigned), as a child input. */
function candidateIn(x: ICancelPair, i: 0 | 1, n: number): IStubCancelInput {
	const f = factsOf(x, i);
	return {
		txid: Buffer.from(f.unsigned.ins[n].hash).reverse().toString('hex'),
		vout: f.unsigned.ins[n].index,
		script: Buffer.from(f.scripts[n], 'hex'),
		value: BigInt(f.values[n]),
		sign: false
	};
}

/** The held-set read of side i's store, with `extra` added or a throw of `error`. */
function holdAlso(
	x: ICancelPair,
	i: 0 | 1,
	extra: string[],
	error?: string
): void {
	const store = x.p.stores[i];
	const original = store.loadFinalSpliceWalletOutpoints.bind(store);
	sinon
		.stub(store, 'loadFinalSpliceWalletOutpoints')
		.callsFake((o?: Parameters<typeof original>[0]): Set<string> => {
			if (error !== undefined) throw new Error(error);
			const set = original(o);
			for (const e of extra) set.add(e);
			return set;
		});
}

describe('Asset conversion bump 3 (#2151 Step 6d, H: the host answers)', function () {
	this.timeout(150000);
	const s = scratch('conversion-bump-3-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	describe('plain parent (to-asset)', () => {
		// One pair for the invalid answers: a refusal writes nothing.
		let shared: Promise<ICancelPair> | undefined;
		const pair = (): Promise<ICancelPair> => (shared ??= bumpPair(s, 'plain'));
		const variants: [
			string,
			Variant,
			string | ((a: IConversionBumpSigned) => string)
		][] = [
			[
				'H1. a prevout missing',
				(ctx): IConversionBumpSigned => {
					const c = childFor(ctx, contextOutputs(ctx));
					c.prevouts.scripts.pop();
					return c;
				},
				INVALID + R.prevouts
			],
			[
				'H1b. one value more than the inputs',
				(ctx): IConversionBumpSigned => {
					const c = childFor(ctx, contextOutputs(ctx));
					c.prevouts.values.push(c.prevouts.values[0]);
					return c;
				},
				INVALID + R.prevouts
			],
			[
				'H1c. a transaction that is not a Transaction',
				(ctx): unknown => ({
					transaction: 'not a transaction',
					prevouts: childFor(ctx, contextOutputs(ctx)).prevouts
				}),
				INVALID + R.prevouts
			],
			[
				'H1d. no prevouts',
				(ctx): unknown => ({
					transaction: childFor(ctx, contextOutputs(ctx)).transaction
				}),
				INVALID + R.prevouts
			],
			[
				'H1e. a value that is not an integer',
				(ctx): IConversionBumpSigned => {
					const c = childFor(ctx, contextOutputs(ctx));
					(c.prevouts.values as unknown[])[0] = 1.5;
					return c;
				},
				INVALID + R.prevouts
			],
			[
				"H1f. the change's claimed value differs from the candidate's (step 4)",
				(ctx): IConversionBumpSigned => {
					const ins = contextOutputs(ctx);
					ins[0] = { ...ins[0], value: ins[0].value + 1000n };
					return childFor(ctx, ins);
				},
				INVALID + R.prevouts
			],
			[
				"H1g. the change's claimed script differs from the candidate's (step 4)",
				(ctx): IConversionBumpSigned => {
					const ins = contextOutputs(ctx);
					ins[0] = { ...ins[0], script: OTHER_SCRIPT, sign: false };
					return childFor(ctx, ins);
				},
				INVALID + R.prevouts
			],
			[
				'H2. the change spent twice',
				(ctx): IConversionBumpSigned => {
					const ins = contextOutputs(ctx);
					return childFor(ctx, [ins[0], ...ins]);
				},
				INVALID + R.twice
			],
			[
				'H3. the shared input of the candidate beside the change',
				(ctx, x): IConversionBumpSigned =>
					childFor(ctx, [
						...contextOutputs(ctx),
						candidateIn(x, x.G, factsOf(x, x.G).sharedIndex)
					]),
				INVALID + R.input
			],
			[
				"H3b. this side's reserved coin beside the change",
				(ctx, x): IConversionBumpSigned =>
					childFor(ctx, [
						...contextOutputs(ctx),
						candidateIn(x, x.G, factsOf(x, x.G).localInputs[0])
					]),
				INVALID + R.input
			],
			[
				'H5. only an input of the host',
				(ctx): IConversionBumpSigned =>
					childFor(ctx, [coinInput(hostCoin('6d h5', 20_000n))]),
				INVALID + R.none
			],
			[
				'H6. the change held by another reservation (S7)',
				(ctx, x): IConversionBumpSigned => {
					holdAlso(x, x.G, [
						ctx.candidateTxid + ':' + ctx.outputs[0].outputIndex
					]);
					return childFor(ctx, contextOutputs(ctx));
				},
				INVALID + R.another
			],
			[
				'H6b. the held-set read throwing its walletHeld text: that text alone (N2)',
				(ctx, x): IConversionBumpSigned => {
					holdAlso(x, x.G, [], BUMP_TEXTS.walletHeld);
					return childFor(ctx, contextOutputs(ctx));
				},
				BUMP_TEXTS.walletHeld
			],
			[
				'H6c. the held-set read throwing another error: unreadable with it',
				(ctx, x): IConversionBumpSigned => {
					holdAlso(x, x.G, [], 'disk I/O error');
					return childFor(ctx, contextOutputs(ctx));
				},
				BUMP_TEXTS.unreadable + 'disk I/O error'
			],
			[
				'H7. the change and a host coin (S8)',
				(ctx): IConversionBumpSigned =>
					childFor(ctx, [
						...contextOutputs(ctx),
						coinInput(hostCoin('6d h7', 20_000n))
					]),
				INVALID + R.other
			],
			[
				'H8. a witness that does not verify',
				(ctx): IConversionBumpSigned => {
					const c = childFor(ctx, contextOutputs(ctx));
					const w = Buffer.from(c.transaction.ins[0].witness[0]);
					w[5] ^= 1;
					c.transaction.setWitness(0, [w]);
					return c;
				},
				INVALID + R.witness
			],
			[
				'H8b. a script-path witness',
				(ctx): IConversionBumpSigned => {
					const c = childFor(ctx, contextOutputs(ctx));
					c.transaction.setWitness(0, [
						c.transaction.ins[0].witness[0],
						Buffer.from([0x51]),
						Buffer.concat([Buffer.from([0xc0]), Buffer.alloc(32, 1)])
					]);
					return c;
				},
				INVALID + R.witness
			],
			[
				'H11. version 3',
				(ctx): IConversionBumpSigned =>
					childFor(ctx, contextOutputs(ctx), { version: 3 }),
				INVALID + R.final
			],
			[
				'H11b. version 0',
				(ctx): IConversionBumpSigned =>
					childFor(ctx, contextOutputs(ctx), { version: 0 }),
				INVALID + R.final
			],
			[
				'H11c. a locktime past the tip',
				(ctx): IConversionBumpSigned =>
					childFor(ctx, contextOutputs(ctx), { locktime: PAIR_HEIGHT + 100 }),
				INVALID + R.final
			],
			[
				'H11d. a BIP 68 lock of one block on version 2',
				(ctx): IConversionBumpSigned =>
					childFor(
						ctx,
						contextOutputs(ctx).map(
							(i): IStubCancelInput => ({ ...i, sequence: 1 })
						)
					),
				INVALID + R.final
			]
		];
		for (const [name, variant, text] of variants)
			it(
				name +
					': refused by its reason, nothing written or broadcast (section 4.4 as amended by v1.1)',
				async () => {
					const x = await pair();
					await refusedWith(x, x.G, variant, text, name);
				}
			);

		it("H0. positive control on the same pair: the stub's own answer goes, after every refusal above (section 4.4)", async () => {
			const x = await pair();
			hostBumps(x, x.G, (ctx): IConversionBumpSigned => stubSignBump(ctx));
			const r = await bumped(x, x.G);
			expect(r.repeated).to.equal(false);
		});

		it('H12. a weight over the standard limit, its fee paid by a large change, is refused (section 4.4 step 11)', async () => {
			const x = await bumpPair(
				s,
				'plain',
				{},
				{ prepare: (p): void => bigChange(p, 2_000_000n) }
			);
			const weight = signedCandidate(x, x.G).weight();
			const target =
				Number((candidateOwnFee(x, x.G) * 1000n) / BigInt(weight)) + 1;
			await refusedWith(
				x,
				x.G,
				(ctx): IConversionBumpSigned => {
					const c = childFor(ctx, contextOutputs(ctx), {
						outputScript: Buffer.alloc(100_010, 0x51)
					});
					expect(c.transaction.weight(), 'fixture').to.be.above(400_000);
					return c;
				},
				INVALID + R.weight,
				'too heavy',
				{ feeratePerKw: target }
			);
			hostBumps(x, x.G, (ctx): IConversionBumpSigned => stubSignBump(ctx));
			const r = await bumped(x, x.G, { feeratePerKw: target });
			expect(
				r.repeated,
				'control: a standard child of the same change goes'
			).to.equal(false);
		});

		it('H13. a host throw refuses with hostFailed and its message; a host that never answers at the 15 s bound, on a fake clock (section 4.3)', async () => {
			const x = await bumpPair(s, 'plain');
			hostBumps(x, x.G, (): never => {
				throw new Error('The stub host declines the bump');
			});
			expect(await bumpOn(x, x.G)).to.deep.equal({
				error: BUMP_TEXTS.hostFailed + 'The stub host declines the bump'
			});
			hostBumps(x, x.G, (): Promise<never> => never());
			const clock = sinon.useFakeTimers({
				toFake: ['setTimeout', 'clearTimeout']
			});
			try {
				const out = bumpOn(x, x.G);
				for (let n = 0; n < 20; n++) await clock.tickAsync(1000);
				expect(await out).to.deep.equal({
					error: BUMP_TEXTS.hostFailed + R.timedOut
				});
			} finally {
				clock.restore();
			}
			expect(bumpRows(x, x.G)).to.deep.equal([]);
		});

		it('H16. the conversion reverted and a later one released while the host signs: refused noReleased, nothing written or broadcast for either (section 4.6, the digest binding)', async () => {
			const x = await bumpPair(s, 'plain');
			const gate = held<void>();
			let signed: IConversionBumpSigned | undefined;
			hostBumps(
				x,
				x.G,
				(ctx): Promise<IConversionBumpSigned> =>
					gate.promise.then(
						(): IConversionBumpSigned => (signed = stubSignBump(ctx))
					)
			);
			const before = digestOf(x, x.G);
			const out = bumpOn(x, x.G);
			try {
				expect(
					await until(x, (): boolean => bumpCallsOf(x, x.G).length === 1),
					'the host is asked'
				).to.equal(true);
				await revertBoth(x);
				const later = await startAgain(x.p, 'bump-3-h16');
				for (const i of [x.G, x.K])
					expect(
						later.kinds[i],
						'side ' + i + ' releases the later conversion'
					).to.include('conversion-released');
				expect(digestOf(x, x.G), 'a new digest').to.not.equal(before);
				gate.resolve();
				expect(await out, 'bound to the digest it started on').to.deep.equal({
					error: BUMP_TEXTS.noReleased
				});
				await settleLong(x.p);
				for (const i of [x.G, x.K])
					expect(kindsOf(x.p, i), 'side ' + i + ': no bump row').to.not.include(
						'conversion-bumped'
					);
				expect(
					castsOf(x, x.G, signed!.transaction.getId()),
					'the child is never broadcast'
				).to.equal(0);
			} finally {
				STUB_COIN.salt = '';
			}
		});
	});

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it("H4. a child of the funding output, and in the two-coin layout of the peer's change, beside this side's change, is refused foreign (section 4.4 step 4)", async () => {
				const x = await bumpPair(s, kind, {}, { prepare: twoCoins });
				const f = factsOf(x, x.G);
				// The taker's change is output 2 in both two-coin layouts.
				const peerOut = 2;
				expect(
					f.unsigned.outs.length,
					'fixture: the peer has a change'
				).to.be.above(peerOut);
				await refusedWith(
					x,
					x.G,
					(ctx): IConversionBumpSigned =>
						childFor(ctx, [
							...contextOutputs(ctx),
							{ ...candidateOutput(x, x.G, x.candIndex), sign: false }
						]),
					INVALID + R.foreign,
					'the funding output'
				);
				await refusedWith(
					x,
					x.G,
					(ctx): IConversionBumpSigned =>
						childFor(ctx, [
							...contextOutputs(ctx),
							{ ...candidateOutput(x, x.G, peerOut), sign: false }
						]),
					INVALID + R.foreign,
					"the peer's change"
				);
				if (kind === 'asset')
					await refusedWith(
						x,
						x.G,
						(ctx): IConversionBumpSigned =>
							childFor(ctx, [
								...contextOutputs(ctx),
								{ ...candidateOutput(x, x.G, 1), sign: false }
							]),
						INVALID + R.foreign,
						"the withdrawal, this side's by parity, with the units (M1)"
					);
				hostBumps(x, x.G, (ctx): IConversionBumpSigned => stubSignBump(ctx));
				const r = await bumped(x, x.G);
				expect(r.repeated, 'control: its own change alone goes').to.equal(
					false
				);
			});

			it('H10. a fee one sat below the floor is refused with the floor; at the floor it goes (section 4.4 step 10)', async () => {
				const x = await bumpPair(s, kind);
				await refusedWith(
					x,
					x.G,
					(ctx): IConversionBumpSigned =>
						childFor(ctx, contextOutputs(ctx), {
							fee: (t): bigint => bumpFloorOf(ctx, t) - 1n
						}),
					(a): string =>
						INVALID +
						R.feeBelow(bumpFloorOf(bumpCallsOf(x, x.G).at(-1)!, a.transaction)),
					'one sat below'
				);
				hostBumps(
					x,
					x.G,
					(ctx): IConversionBumpSigned =>
						childFor(ctx, contextOutputs(ctx), {
							fee: (t): bigint => bumpFloorOf(ctx, t)
						})
				);
				const r = await bumped(x, x.G);
				const ctx = bumpCallsOf(x, x.G).at(-1)!;
				const tx = bitcoin.Transaction.fromHex(
					String(bumpRows(x, x.G)[0].transaction)
				);
				expect(r.feeSats, 'at the floor').to.equal(
					Number(bumpFloorOf(ctx, tx))
				);
			});

			it('H15. a sighting at a height, our cancel row written, or an exit requested during the host call: nothing is written or broadcast, and the new refusal answers (section 4.6, N5)', async () => {
				const run = async (
					x: ICancelPair,
					what: string,
					change: () => void,
					text: string
				): Promise<void> => {
					const gate = held<void>();
					const before = bumpCallsOf(x, x.G).length;
					hostBumps(
						x,
						x.G,
						(ctx): Promise<IConversionBumpSigned> =>
							gate.promise.then((): IConversionBumpSigned => stubSignBump(ctx))
					);
					const casts = x.p.broadcasts[x.G].length;
					const out = bumpOn(x, x.G);
					expect(
						await until(x, (): boolean => bumpCallsOf(x, x.G).length > before),
						what + ': the host is asked'
					).to.equal(true);
					change();
					gate.resolve();
					expect(await out, what).to.deep.equal({ error: text });
					await settleLong(x.p);
					expect(bumpRows(x, x.G), what + ': no row').to.deep.equal([]);
					expect(x.p.broadcasts[x.G].length, what + ': no broadcast').to.equal(
						casts
					);
				};
				const x = await bumpPair(s, kind);
				await run(
					x,
					'a sighting at a height',
					(): void => report(x, x.G, x.cand, PAIR_HEIGHT + 1, false),
					BUMP_TEXTS.inBlock
				);
				report(x, x.G, x.cand, undefined);
				x.p.managers[x.G].forgetFinalFundingConfirmation(x.p.channelId, x.cand);
				await run(
					x,
					'an exit requested',
					(): void => {
						x.p.stores[x.G].requestFinalOpeningExit(
							x.p.id,
							internalHash(x.parent)
						);
					},
					BUMP_TEXTS.exitRequested
				);
				const y = await bumpPair(s, kind);
				const f = factsOf(y, y.G);
				const cancel = stubCancelTransaction(
					f.localInputs.map(
						(n): IStubCancelInput => ({
							txid: Buffer.from(f.unsigned.ins[n].hash)
								.reverse()
								.toString('hex'),
							vout: f.unsigned.ins[n].index,
							script: Buffer.from(f.scripts[n], 'hex'),
							value: BigInt(f.values[n])
						})
					),
					{ candidateFeeSats: 1800n, feeratePerKw: 1000 }
				).transaction;
				await run(
					y,
					'our cancel row written',
					(): void => {
						expect(
							writeCancel(y, y.G, {
								transaction: cancel.toHex(),
								cause: 'operator',
								fee: '1911'
							}),
							'fixture: the cancel row'
						).to.equal('ok: true');
					},
					BUMP_TEXTS.cancelled
				);
			});
		});
});
