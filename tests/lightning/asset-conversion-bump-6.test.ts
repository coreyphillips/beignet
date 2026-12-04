/**
 * #2151 Step 6d: the code worker's pins of the mutation check's survivors
 * (step6/6d/mutants-<head>.log names each mutant). Each case pins one
 * guard or branch of sections 2 to 5 that the cases of files 1 to 5 reach
 * without telling it from its mutant. "Both" cases run on the plain parent
 * (a conversion to an asset) and the asset parent (to bitcoin); the rest
 * on the plain parent.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import * as bitcoin from 'bitcoinjs-lib';
import * as ecc from '@bitcoinerlab/secp256k1';
import { createHash } from 'crypto';
import type { IAssetConversionTerms } from '../../src/lightning/channel/asset-conversion-terms';
import { LightningNode } from '../../src/lightning/node/lightning-node';
import { checkedFinalConversions } from '../../src/lightning/storage/final-conversion-exits';
import { scratch } from './helpers/channel-type-pairs';
import {
	PAIR_HEIGHT,
	STUB_COIN,
	stubCoinKey,
	stubCoinScript,
	stubSignBump,
	type IConversionBumpContext,
	type IConversionBumpSigned,
	type IConversionPair,
	type IConversionCancelContext,
	type IConversionCancelSigned,
	type IStubCancelInput
} from './helpers/conversion-managers';
import { kindsOf } from './helpers/conversion-funding';
import { conversionEvents } from './helpers/conversion-signing';
import { startAgain } from './helpers/conversion-lock';
import { digestOf, revertBoth } from './helpers/conversion-revert';
import { report, settleLong } from './helpers/conversion-two-exits';
import { cancelOn, held, until } from './helpers/conversion-cancel';
import { twoCoins } from './helpers/conversion-conflict';
import {
	BUMP_BASE_TEXTS,
	BUMP_FEERATE,
	BUMP_REASONS,
	BUMP_TEXTS,
	bumpCallsOf,
	bumpOn,
	bumpPair,
	bumpRows,
	bigChange,
	bumped,
	cancelWithOutputs,
	candidateOwnFee,
	childFor,
	contextOutputs,
	hostBumps,
	localOutputsOf,
	nodeBumpOf,
	recordedChild,
	sendsSince,
	signedCandidate,
	writeBump
} from './helpers/conversion-bump';
import type { IConversionDescription } from './helpers/conversion-modules';

type Row = Record<string, unknown>;
const INVALID = 'throws: ' + BUMP_BASE_TEXTS.invalidExits;

/** The strict reader over `events`: 'ok' or 'throws: <message>'. */
function reads(events: readonly unknown[]): string {
	try {
		checkedFinalConversions(events);
		return 'ok';
	} catch (e) {
		return 'throws: ' + (e instanceof Error ? e.message : String(e));
	}
}

/** The released entry's funding of side i's store, with `edit` applied, at each read. */
function editRelease(
	x: { p: { stores: { releasedFinalConversions(id: string): unknown }[] } },
	i: 0 | 1,
	edit: (f: Record<string, unknown>) => void
): void {
	const store = x.p.stores[i] as unknown as {
		releasedFinalConversions(
			id: string
		): { funding: Record<string, unknown> }[];
	};
	const read = store.releasedFinalConversions.bind(store);
	sinon.stub(store, 'releasedFinalConversions').callsFake(
		(id: string): ReturnType<typeof read> =>
			read(id).map((r): typeof r => {
				const funding = { ...r.funding };
				edit(funding);
				return { ...r, funding };
			})
	);
}

/**
 * A child of the context's first output to one stub-key output at the
 * floor of section 4.4 step 10, signed key-path with an explicit
 * SIGHASH_ALL byte (65 bytes), which the engine accepts: its weight is
 * then not a multiple of 4.
 */
function explicitAllChild(ctx: IConversionBumpContext): IConversionBumpSigned {
	const { secret, script } = stubCoinKey();
	const o = ctx.outputs[0];
	const tx = new bitcoin.Transaction();
	tx.version = 2;
	tx.addInput(
		Buffer.from(ctx.candidateTxid, 'hex').reverse(),
		o.outputIndex,
		0xfffffffd
	);
	tx.addOutput(Buffer.from(script), 0);
	const scripts = [Buffer.from(o.script)];
	const values = [BigInt(o.value)];
	const sign = (): void => {
		const hash = tx.hashForWitnessV1(
			0,
			scripts,
			[Number(values[0])],
			bitcoin.Transaction.SIGHASH_ALL
		);
		tx.setWitness(0, [
			Buffer.concat([
				Buffer.from(ecc.signSchnorr(hash, secret)),
				Buffer.from([bitcoin.Transaction.SIGHASH_ALL])
			])
		]);
	};
	sign();
	const fee =
		BigInt(
			Math.ceil(
				(ctx.feeratePerKw * (ctx.candidate.weight() + tx.weight())) / 1000
			)
		) - BigInt(ctx.candidateFeeSats);
	tx.outs[0].value = Number(values[0] - fee);
	sign();
	return { transaction: tx, prevouts: { scripts, values } };
}

/**
 * S1's world (section 4.1 as v1.1 amends it): both fee budgets positive,
 * and with `twoCoins` the taker's change pays the stub coins' key, so the
 * taker is a fee payer with an output of its own. startFunding's
 * agreeOnTerms sets the hook later, so whatever it sets is wrapped.
 */
function takerAlsoPays(p: IConversionPair): void {
	const takerChange = createHash('sha256')
		.update('stub conversion taker change')
		.digest();
	for (const h of p.hosts) {
		let inner = h.terms;
		const wrapped = async (
			ctx: Parameters<typeof inner>[0],
			request: Parameters<typeof inner>[1]
		): Promise<IAssetConversionTerms> => {
			const t = await inner(ctx, request);
			return {
				...t,
				fees: { ...t.fees, budgets: { opener: '2000', acceptor: '2000' } }
			};
		};
		Object.defineProperty(h, 'terms', {
			configurable: true,
			get: (): typeof inner => wrapped,
			set: (f: typeof inner): void => {
				inner = f;
			}
		});
		const describe = h.describe;
		h.describe = (ctx, proposals, facts): unknown =>
			Promise.resolve(describe(ctx, proposals, facts)).then(
				(d): IConversionDescription => {
					const out = d as IConversionDescription;
					return {
						...out,
						outputs: out.outputs.map((o) =>
							Buffer.from(o.descriptorHash).equals(takerChange)
								? { ...o, descriptorHash: stubCoinScript().subarray(2) }
								: o
						)
					};
				}
			);
	}
}

describe('Asset conversion bump 6 (#2151 Step 6d: the mutation pins)', function () {
	this.timeout(150000);
	const s = scratch('conversion-bump-6-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	describe('plain parent (to-asset)', () => {
		it("S1b. with both budgets positive the taker is a payer: it bumps from its own change with its assembled candidate, and the node sends that candidate and the child read back from the taker's release and row (section 4.1, S1; mutant a-signed-taker, and LN's taker read)", async () => {
			const x = await bumpPair(
				s,
				'plain',
				{},
				{
					prepare: (p): void => {
						twoCoins(p);
						takerAlsoPays(p);
					}
				}
			);
			expect(
				localOutputsOf(x, x.K),
				"fixture: the taker's change"
			).to.deep.equal([2]);
			const r = await bumped(x, x.K);
			expect(r.spends, "the taker's change").to.deep.equal([x.cand + ':2']);
			expect(bumpRows(x, x.K).length, 'one row at the taker').to.equal(1);
			expect(bumpCallsOf(x, x.K).length, 'one member 16 call').to.equal(1);
			const sends: string[] = [];
			const node = Object.assign(Object.create(LightningNode.prototype), {
				channelManager: x.p.managers[x.K],
				storage: x.p.stores[x.K],
				_chainBackend: null,
				chainWatcher: {
					broadcastTransaction: async (raw: Buffer): Promise<string> => {
						const id = bitcoin.Transaction.fromBuffer(raw).getId();
						sends.push(
							id === x.cand ? 'candidate' : id === r.childTxid ? 'child' : id
						);
						return id;
					}
				}
			}) as object;
			const again = await nodeBumpOf(node)(x.p.channelId, {
				feeratePerKw: BUMP_FEERATE
			});
			expect(again, 'the repeat, sent').to.deep.include({
				repeated: true,
				childTxid: r.childTxid,
				broadcastOk: true
			});
			expect(sends, 'the candidate, then the child').to.deep.equal([
				'candidate',
				'child'
			]);
		});

		it("O1b. to an asset, a change of the giver that a movement credits with units is not listed: the giver's localOutputs is empty and its bump refuses noOutput (section 2, M1; mutant r-credited)", async () => {
			const x = await bumpPair(
				s,
				'plain',
				{},
				{
					prepare: (p): void => {
						// The unit holder (the giver) also moves 1 unit to its own
						// change, which layout checks 10 and 11 allow.
						for (const h of p.hosts) {
							const describe = h.describe;
							h.describe = (ctx, proposals, facts): unknown =>
								Promise.resolve(describe(ctx, proposals, facts)).then(
									(d): IConversionDescription => {
										const out = d as IConversionDescription;
										const m = out.movements[0];
										const own = m.from === 'initiator' ? 0n : 1n;
										const change = out.outputs.find(
											(o): boolean =>
												o.kind === 'change' && (o.serialId & 1n) === own
										)!;
										return {
											...out,
											movements: [
												...out.movements,
												{ ...m, outputSerial: change.serialId, units: 1n }
											]
										};
									}
								);
						}
					}
				}
			);
			expect(
				localOutputsOf(x, x.G),
				'the credited change is not listed'
			).to.deep.equal([]);
			expect(await bumpOn(x, x.G)).to.deep.equal({
				error: BUMP_TEXTS.noOutput
			});
			expect(bumpCallsOf(x, x.G)).to.deep.equal([]);
		});

		it('O2b. a release whose localOutputs is null, an object or a number reads invalid, never a type error (mutants lo-undefined and lo-array)', async () => {
			const x = await bumpPair(s, 'plain');
			const rows = conversionEvents(x.p.stores[x.G], x.p.id).map(
				(e): Row => JSON.parse(JSON.stringify(e)) as Row
			);
			for (const value of [null, {}, 5]) {
				const edited = rows.map((e): Row => {
					if (e.kind !== 'conversion-released') return e;
					const copy = JSON.parse(JSON.stringify(e)) as Row;
					(copy.funding as Row).localOutputs = value;
					return copy;
				});
				expect(reads(edited), JSON.stringify(value)).to.equal(INVALID);
			}
		});

		it('W3b. the writer refuses a second row that differs only in its fee (mutant ss-same-fee)', async () => {
			const x = await bumpPair(s, 'plain');
			const f = (await bumped(x, x.G)).feeSats;
			const row = bumpRows(x, x.G)[0];
			expect(
				writeBump(x, x.G, {
					transaction: String(row.transaction),
					fee: String(f + 1),
					feeratePerKw: BUMP_FEERATE
				}),
				'another fee'
			).to.equal(INVALID);
			expect(bumpRows(x, x.G), 'one row').to.have.length(1);
		});

		it('C3b. a released entry read that throws refuses unreadable with its error, asking nothing (mutant a-checks-try)', async () => {
			const x = await bumpPair(s, 'plain');
			const t = (
				x.p.managers[x.G] as unknown as {
					assetConversion: { releasedFor(id: string): unknown };
				}
			).assetConversion;
			sinon.stub(t, 'releasedFor').throws(new Error('disk I/O error'));
			expect(await bumpOn(x, x.G)).to.deep.equal({
				error: BUMP_TEXTS.unreadable + 'disk I/O error'
			});
			expect(bumpCallsOf(x, x.G)).to.deep.equal([]);
		});

		it("C3c. a read of the conversion's exits that finds none, or throws, refuses unreadable before the host is asked, never a guessed direction (mutant a-context-try)", async () => {
			const x = await bumpPair(s, 'plain');
			const exits = sinon
				.stub(
					x.p.stores[x.G] as unknown as Record<string, () => unknown>,
					'finalConversion'
				)
				.returns(null);
			expect(await bumpOn(x, x.G), 'none found').to.deep.equal({
				error: BUMP_TEXTS.unreadable + 'Invalid conversion exits'
			});
			exits.throws(new Error('disk I/O error'));
			expect(await bumpOn(x, x.G), 'a read that throws').to.deep.equal({
				error: BUMP_TEXTS.unreadable + 'disk I/O error'
			});
			expect(bumpCallsOf(x, x.G), 'no host call').to.deep.equal([]);
		});

		it('C5b. a payer whose localOutputs is empty (its only outputs carry units) refuses noOutput (mutant a-output-len)', async () => {
			const x = await bumpPair(s, 'plain');
			editRelease(x, x.G, (f): void => {
				f.localOutputs = [];
			});
			x.p.crash(x.G);
			await x.p.reconnect();
			await settleLong(x.p);
			expect(await bumpOn(x, x.G)).to.deep.equal({
				error: BUMP_TEXTS.noOutput
			});
			expect(bumpCallsOf(x, x.G)).to.deep.equal([]);
		});

		it('C17b. the candidate seen at a height while the estimate is out: the checks run again after it and refuse inBlock, and no host is asked (mutant a-est-recheck)', async () => {
			const x = await bumpPair(s, 'plain');
			const estimate = held<number | undefined>();
			x.p.feerateEstimates[x.G] = (): Promise<number | undefined> =>
				estimate.promise;
			const out = bumpOn(x, x.G, {});
			await settleLong(x.p);
			report(x, x.G, x.cand, PAIR_HEIGHT + 1, false);
			await settleLong(x.p);
			estimate.resolve(BUMP_FEERATE);
			expect(await out).to.deep.equal({ error: BUMP_TEXTS.inBlock });
			expect(bumpCallsOf(x, x.G)).to.deep.equal([]);
			expect(bumpRows(x, x.G)).to.deep.equal([]);
		});

		it('K1b. a row writer that throws refuses unreadable with its error, and nothing is sent (mutant a-row-try)', async () => {
			const x = await bumpPair(s, 'plain');
			sinon
				.stub(
					x.p.stores[x.G] as unknown as Record<string, () => boolean>,
					'recordConversionBumped'
				)
				.throws(new Error('disk I/O error'));
			const mark = x.p.broadcasts[x.G].length;
			expect(await bumpOn(x, x.G)).to.deep.equal({
				error: BUMP_TEXTS.unreadable + 'disk I/O error'
			});
			await settleLong(x.p);
			expect(x.p.broadcasts[x.G].length, 'nothing sent').to.equal(mark);
		});

		it('K5b. a bump that joined a flight which recorded its child answers that child, repeated, and sends nothing more itself (mutant a-join)', async () => {
			const x = await bumpPair(s, 'plain');
			const gate = held<void>();
			hostBumps(
				x,
				x.G,
				(ctx): Promise<IConversionBumpSigned> =>
					gate.promise.then((): IConversionBumpSigned => stubSignBump(ctx))
			);
			const first = bumpOn(x, x.G);
			expect(
				await until(x, (): boolean => bumpCallsOf(x, x.G).length === 1),
				'the first is at the host'
			).to.equal(true);
			const mark = x.p.broadcasts[x.G].length;
			const second = bumpOn(x, x.G);
			await settleLong(x.p);
			gate.resolve();
			const [a, b] = await Promise.all([first, second]);
			await settleLong(x.p);
			expect(b, 'repeated').to.deep.equal({
				result: { ...a.result!, repeated: true }
			});
			expect(
				sendsSince(x, x.G, mark, a.result!.childTxid),
				"the first's sends only"
			).to.deep.equal(['candidate', 'child']);
		});

		it('H11e. a version 1 child whose sequence would be a BIP 68 lock on version 2 is final and records (mutant cb-bip68-version)', async () => {
			const x = await bumpPair(s, 'plain');
			hostBumps(
				x,
				x.G,
				(ctx): IConversionBumpSigned =>
					childFor(
						ctx,
						contextOutputs(ctx).map(
							(i): IStubCancelInput => ({ ...i, sequence: 1 })
						),
						{ version: 1 }
					)
			);
			const r = await bumped(x, x.G);
			expect(r.repeated).to.equal(false);
		});

		it('H11f. a version 2 child whose sequence has the disable flag set over a nonzero value is final and records (mutant cb-bip68-disable)', async () => {
			const x = await bumpPair(s, 'plain');
			hostBumps(
				x,
				x.G,
				(ctx): IConversionBumpSigned =>
					childFor(
						ctx,
						contextOutputs(ctx).map(
							(i): IStubCancelInput => ({ ...i, sequence: 0x80000001 })
						)
					)
			);
			const r = await bumped(x, x.G);
			expect(r.repeated).to.equal(false);
		});

		it('H11g. a version 2 child with sequence 0 (a relative lock of 0 blocks) is final and records (mutant cb-bip68-value)', async () => {
			const x = await bumpPair(s, 'plain');
			hostBumps(
				x,
				x.G,
				(ctx): IConversionBumpSigned =>
					childFor(
						ctx,
						contextOutputs(ctx).map(
							(i): IStubCancelInput => ({ ...i, sequence: 0 })
						)
					)
			);
			const r = await bumped(x, x.G);
			expect(r.repeated).to.equal(false);
		});

		it("C13b. a target whose rate over the candidate's weight equals the candidate's own fee exactly is refused notAbove (check 13's 'at or below'; mutant a-notabove)", async () => {
			const x = await bumpPair(s, 'plain');
			const weight = signedCandidate(x, x.G).weight();
			// A fee of 5 sat/wu exactly: BUMP_FEERATE (5,000 sat/kw) over the
			// weight is then the fee, which no fixture candidate pays by itself.
			const fee = BigInt(weight * 5);
			editRelease(x, x.G, (f): void => {
				const values = [...(f.values as string[])];
				const shared = f.sharedIndex as number;
				values[shared] = String(
					BigInt(values[shared]) + fee - candidateOwnFee(x, x.G)
				);
				f.values = values;
			});
			x.p.crash(x.G);
			await x.p.reconnect();
			await settleLong(x.p);
			expect(
				await bumpOn(x, x.G, { feeratePerKw: BUMP_FEERATE })
			).to.deep.equal({ error: BUMP_TEXTS.notAbove });
			expect(bumpCallsOf(x, x.G)).to.deep.equal([]);
		});

		it('K2b. a target above the cap is recorded at the cap: the row, the context and the result name 250,000 sat/kw (mutant a-row-rate)', async () => {
			const x = await bumpPair(
				s,
				'plain',
				{},
				{ prepare: (p): void => bigChange(p, 2_000_000n) }
			);
			await bumped(x, x.G, { feeratePerKw: 300_000 });
			expect(bumpCallsOf(x, x.G)[0].feeratePerKw, 'the context').to.equal(
				250_000
			);
			expect(bumpRows(x, x.G)[0].feeratePerKw, 'the row').to.equal(250_000);
		});

		it("H1h. a candidate output's claimed value that is not an integer, however near the real one, is refused for its prevouts (mutant cb-convert)", async () => {
			const x = await bumpPair(s, 'plain');
			hostBumps(x, x.G, (ctx): IConversionBumpSigned => {
				const c = childFor(ctx, contextOutputs(ctx));
				(c.prevouts.values as unknown[])[0] =
					Number(c.prevouts.values[0]) + 0.4;
				return c;
			});
			expect(await bumpOn(x, x.G)).to.deep.equal({
				error: BUMP_TEXTS.invalid + BUMP_REASONS.prevouts
			});
			expect(bumpRows(x, x.G)).to.deep.equal([]);
		});

		it("F2b. after a child, a cancel whose own rate is above the package's but below the candidate's alone, at the floor that counts the child, records: the package's vsize counts the child's (mutant cancel-pkg-vsize)", async () => {
			const x = await bumpPair(s, 'plain');
			const r = await bumped(x, x.G);
			const pkgFee = 1800 + r.feeSats;
			let answered: bitcoin.Transaction | undefined;
			x.p.hosts[x.G].signCancel = (ctx): IConversionCancelSigned => {
				const c = cancelWithOutputs(
					ctx as IConversionCancelContext,
					4,
					(t): bigint => BigInt(pkgFee + t.virtualSize())
				);
				answered = c.transaction;
				return c;
			};
			const out = await cancelOn(x, x.G, { feeratePerKw: 1000 });
			const v = answered!.virtualSize();
			const rate = (pkgFee + v) / v;
			const cand = signedCandidate(x, x.G);
			const child = bitcoin.Transaction.fromHex(
				String(bumpRows(x, x.G)[0].transaction)
			);
			expect(
				rate > pkgFee / (cand.virtualSize() + child.virtualSize()) &&
					rate <= pkgFee / cand.virtualSize(),
				'fixture: between the package rate and the candidate-alone rate'
			).to.equal(true);
			expect(out.error, 'it records').to.equal(undefined);
		});

		it("F2c. after a child whose weight is not a multiple of 4, bumped just above the candidate's own rate, a cancel above the package's rate but not above the candidate's own over its vsize is refused for its feerate: Core's rule 6 compares the cancel with the candidate alone, its direct conflict (section 7)", async () => {
			const x = await bumpPair(s, 'plain');
			const cand = signedCandidate(x, x.G);
			const target = Math.floor((1800 * 1000) / cand.weight()) + 1;
			hostBumps(
				x,
				x.G,
				(ctx): IConversionBumpSigned =>
					explicitAllChild(ctx as IConversionBumpContext)
			);
			const r = await bumped(x, x.G, { feeratePerKw: target });
			const child = recordedChild(x, x.G);
			const pkgFee = 1800 + r.feeSats;
			const pkgVsize = cand.virtualSize() + child.virtualSize();
			let vsize = 0n;
			let fee = 0n;
			x.p.hosts[x.G].signCancel = (ctx): IConversionCancelSigned =>
				// The least fee above the package's rate, at least the floor.
				cancelWithOutputs(ctx as IConversionCancelContext, 7, (t): bigint => {
					vsize = BigInt(t.virtualSize());
					const least = (BigInt(pkgFee) * vsize) / BigInt(pkgVsize) + 1n;
					const floor = BigInt(pkgFee) + vsize;
					fee = least > floor ? least : floor;
					return fee;
				});
			const out = await cancelOn(x, x.G, { feeratePerKw: 1000 });
			expect(
				fee * BigInt(pkgVsize) > BigInt(pkgFee) * vsize,
				"fixture: above the package's rate"
			).to.equal(true);
			expect(
				fee * BigInt(cand.virtualSize()) > 1800n * vsize,
				"fixture: not above the candidate's own rate"
			).to.equal(false);
			expect(out).to.deep.equal({ error: BUMP_BASE_TEXTS.cancelFeerate });
		});

		it("H17. a host that changes the context's candidate cannot change the floor the engine checks: a child at the floor of the stripped candidate is refused (mutant a-ctx-copy)", async () => {
			const x = await bumpPair(s, 'plain');
			let floor = 0n;
			hostBumps(x, x.G, (ctx): IConversionBumpSigned => {
				const signed = ctx.candidate.weight();
				for (const input of ctx.candidate.ins) input.witness = [];
				expect(ctx.candidate.weight(), 'fixture: stripped').to.be.below(signed);
				const child = childFor(ctx, contextOutputs(ctx));
				floor =
					BigInt(
						Math.ceil(
							(ctx.feeratePerKw * (signed + child.transaction.weight())) / 1000
						)
					) - BigInt(ctx.candidateFeeSats);
				return child;
			});
			expect(await bumpOn(x, x.G)).to.deep.equal({
				error: BUMP_TEXTS.invalid + BUMP_REASONS.feeBelow(floor)
			});
			expect(bumpRows(x, x.G)).to.deep.equal([]);
		});

		it("H16b. a bump that waited for our cancel's flight, when the conversion reverted and a later one was released meanwhile: refused noReleased at its first check, and no host asked (mutant a-digest-first)", async () => {
			const x = await bumpPair(s, 'plain');
			const gate = held<void>();
			x.p.hosts[x.G].signCancel = (ctx): Promise<unknown> =>
				gate.promise.then((): never => {
					throw new Error('The stub host declines the cancel ' + ctx.cause);
				});
			const cancel = (
				x.p.managers[x.G] as unknown as {
					cancelConversion(
						id: Buffer,
						o: { feeratePerKw: number }
					): Promise<unknown>;
				}
			)
				.cancelConversion(x.p.channelId, { feeratePerKw: 1000 })
				.catch((): undefined => undefined);
			expect(
				await until(
					x,
					(): boolean =>
						x.p.hosts[x.G].calls('signConversionCancel').length === 1
				),
				'the cancel is at the host'
			).to.equal(true);
			const out = bumpOn(x, x.G);
			try {
				await revertBoth(x);
				const later = await startAgain(x.p, 'bump-6-h16b');
				for (const i of [x.G, x.K])
					expect(later.kinds[i], 'side ' + i + ' releases again').to.include(
						'conversion-released'
					);
				gate.resolve();
				await cancel;
				expect(await out).to.deep.equal({ error: BUMP_TEXTS.noReleased });
				expect(bumpCallsOf(x, x.G), 'no host asked').to.deep.equal([]);
				expect(kindsOf(x.p, x.G)).to.not.include('conversion-bumped');
			} finally {
				STUB_COIN.salt = '';
			}
		});

		it("H16c. the operator's bump while its estimate is out, the conversion reverted and a later one released: refused noReleased, no host asked, no row (mutant a-est-digest)", async () => {
			const x = await bumpPair(s, 'plain');
			const normal = x.p.feerateEstimates[x.G];
			const estimate = held<number | undefined>();
			x.p.feerateEstimates[x.G] = (): Promise<number | undefined> =>
				estimate.promise;
			const out = bumpOn(x, x.G, {});
			x.p.feerateEstimates[x.G] = normal;
			const before = digestOf(x, x.G);
			try {
				await revertBoth(x);
				const later = await startAgain(x.p, 'bump-6-h16c');
				for (const i of [x.G, x.K])
					expect(later.kinds[i], 'side ' + i + ' releases again').to.include(
						'conversion-released'
					);
				expect(digestOf(x, x.G), 'a new digest').to.not.equal(before);
				estimate.resolve(BUMP_FEERATE);
				expect(await out).to.deep.equal({ error: BUMP_TEXTS.noReleased });
				expect(bumpCallsOf(x, x.G), 'no host asked').to.deep.equal([]);
				expect(kindsOf(x.p, x.G)).to.not.include('conversion-bumped');
			} finally {
				STUB_COIN.salt = '';
			}
		});
	});
});
