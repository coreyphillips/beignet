/**
 * #2151 Step 6d, contract section 15 K1 to K7 and F1 to F5 as amended by
 * v1.1: the bump itself (sections 4.5 and 4.6, M3's repeat at any rate),
 * its result and the node's broadcast (section 5, S5), the exclusion of
 * the cancel and the bump (4.5), and the cancel's floor with our child
 * (section 7, S4, N4). M3 drops K4 and S8 drops F3. The giver, the fee
 * payer, bumps. "Both" cases run on the plain parent (a conversion to an
 * asset) and the asset parent (to bitcoin).
 */
import { expect } from 'chai';
import sinon from 'sinon';
import * as bitcoin from 'bitcoinjs-lib';
import { LightningNode } from '../../src/lightning/node/lightning-node';
import { scratch } from './helpers/channel-type-pairs';
import {
	stubSignBump,
	stubSignCancel,
	type IConversionBumpSigned,
	type IConversionCancelContext,
	type IConversionCancelSigned
} from './helpers/conversion-managers';
import { DIRECTION, PAIRS } from './helpers/conversion-lock';
import { digestOf, releasedAttemptOf } from './helpers/conversion-revert';
import { settleLong } from './helpers/conversion-two-exits';
import {
	cancelCallsOf,
	cancelFor,
	cancelOn,
	cancelled,
	contextInputs,
	floorOf,
	held,
	hostAnswers,
	recordedCancel,
	until,
	type ICancelPair
} from './helpers/conversion-cancel';
import {
	BUMP_BASE_TEXTS,
	BUMP_FEERATE,
	BUMP_TEXTS,
	bumpCallsOf,
	bumpOn,
	bumpPair,
	bumpRows,
	bumped,
	cancelWithOutputs,
	candidateOwnFee,
	localOutputsOf,
	nodeBumpOf,
	readBump,
	recordedChild,
	sendsSince,
	signedCandidate,
	hostBumps
} from './helpers/conversion-bump';

/** The child's fee: the candidate outputs it spends less its outputs. */
function childFeeOf(x: ICancelPair, child: bitcoin.Transaction): bigint {
	const cand = signedCandidate(x, x.G);
	const spent = child.ins.reduce(
		(a, i): bigint => a + BigInt(cand.outs[i.index].value),
		0n
	);
	return spent - child.outs.reduce((a, o): bigint => a + BigInt(o.value), 0n);
}

/** A node built with Object.create over side i's manager and store, sending through `send`. */
function nodeOver(
	x: ICancelPair,
	i: 0 | 1,
	send: (raw: Buffer) => Promise<string>,
	through: 'watcher' | 'backend' = 'watcher'
): object {
	return Object.assign(Object.create(LightningNode.prototype), {
		channelManager: x.p.managers[i],
		storage: x.p.stores[i],
		...(through === 'watcher'
			? {
					_chainBackend: null,
					chainWatcher: { broadcastTransaction: send }
			  }
			: {
					chainWatcher: null,
					_chainBackend: {
						broadcastTransaction: (hex: string): Promise<string> =>
							send(Buffer.from(hex, 'hex'))
					}
			  })
	}) as object;
}

describe('Asset conversion bump 4 (#2151 Step 6d, K and F: the bump, the node and the cancel)', function () {
	this.timeout(150000);
	const s = scratch('conversion-bump-4-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it('K1. a valid bump writes its row before any byte leaves, then sends the candidate and then the child, each read after the row; the taker writes nothing (section 4.6)', async () => {
				const x = await bumpPair(s, kind);
				const m = x.p.managers[x.G];
				const seen: string[] = [];
				m.on('broadcast:void', (txids: string[]): void => {
					seen.push('void ' + txids.join(','));
				});
				m.on('broadcast:tx', (raw: Buffer): void => {
					seen.push(
						'tx ' +
							bitcoin.Transaction.fromBuffer(raw).getId() +
							' rows ' +
							bumpRows(x, x.G).length
					);
				});
				const r = await bumped(x, x.G);
				expect(
					seen,
					'the candidate, then the child, after the row'
				).to.deep.equal([
					'tx ' + x.cand + ' rows 1',
					'tx ' + r.childTxid + ' rows 1'
				]);
				const child = recordedChild(x, x.G);
				expect(bumpRows(x, x.G), 'the row').to.deep.equal([
					{
						kind: 'conversion-bumped',
						digest: digestOf(x, x.G),
						transaction: child.toHex(),
						fee: String(r.feeSats),
						feeratePerKw: BUMP_FEERATE
					}
				]);
				expect(readBump(x, x.G), 'the reader').to.deep.equal({
					transaction: child.toHex(),
					fee: String(r.feeSats),
					feeratePerKw: BUMP_FEERATE
				});
				expect(bumpRows(x, x.K), 'the taker writes nothing').to.deep.equal([]);
			});

			it("K2. the result (both txids, the change spent, the child's fee, the package's fee and rate to one decimal) and member 16's context (the release's outputs, the signed candidate, its own fee, the target, and no replaces) (sections 4.3 and 5, N6)", async () => {
				const x = await bumpPair(s, kind);
				const r = await bumped(x, x.G);
				const child = recordedChild(x, x.G);
				const cand = signedCandidate(x, x.G);
				const candFee = candidateOwnFee(x, x.G);
				const childFee = childFeeOf(x, child);
				const own = (localOutputsOf(x, x.G) as number[])[0];
				expect(r).to.deep.equal({
					bumped: true,
					repeated: false,
					channelId: x.p.id,
					candidateTxid: x.cand,
					childTxid: child.getId(),
					spends: [x.cand + ':' + own],
					feeSats: Number(childFee),
					packageFeeSats: Number(candFee + childFee),
					packageSatsPerVbyte:
						Math.round(
							(Number(candFee + childFee) /
								(cand.virtualSize() + child.virtualSize())) *
								10
						) / 10
				});
				const calls = bumpCallsOf(x, x.G);
				expect(calls, 'one call').to.have.length(1);
				const ctx = calls[0];
				expect(
					Object.keys(ctx).sort(),
					'ten fields, no replaces'
				).to.deep.equal([
					'attempt',
					'candidate',
					'candidateFeeSats',
					'candidateTxid',
					'channelId',
					'direction',
					'feeratePerKw',
					'finalDigest',
					'outputs',
					'peer'
				]);
				expect({
					channelId: ctx.channelId,
					peer: ctx.peer,
					attempt: Buffer.from(ctx.attempt).toString('hex'),
					direction: ctx.direction,
					finalDigest: ctx.finalDigest,
					candidateTxid: ctx.candidateTxid,
					candidate: ctx.candidate.toHex(),
					outputs: ctx.outputs.map((o): unknown[] => [
						o.outputIndex,
						Buffer.from(o.script).toString('hex'),
						String(o.value)
					]),
					candidateFeeSats: String(ctx.candidateFeeSats),
					feeratePerKw: ctx.feeratePerKw
				}).to.deep.equal({
					channelId: x.p.id,
					peer: x.p.nodeIds[x.K],
					attempt: releasedAttemptOf(x, x.G),
					direction: DIRECTION[kind],
					finalDigest: digestOf(x, x.G),
					candidateTxid: x.cand,
					candidate: cand.toHex(),
					outputs: [
						[
							own,
							Buffer.from(cand.outs[own].script).toString('hex'),
							String(cand.outs[own].value)
						]
					],
					candidateFeeSats: '1800',
					feeratePerKw: BUMP_FEERATE
				});
				expect(ctx.candidate.ins[0].witness.length, 'signed').to.be.above(0);
				expect(bumpCallsOf(x, x.K), 'the taker is not asked').to.have.length(0);
			});

			it('K7. a bump while our cancel is at the host waits, then answers cancelled; a cancel while our bump is at the host waits, then its context counts the child (section 4.5, the exclusion)', async () => {
				const x = await bumpPair(s, kind);
				const gate = held<void>();
				hostAnswers(
					x,
					x.G,
					(ctx): Promise<IConversionCancelSigned> =>
						gate.promise.then(
							(): IConversionCancelSigned => stubSignCancel(ctx)
						)
				);
				const c = cancelOn(x, x.G, { feeratePerKw: 1000 });
				expect(
					await until(x, (): boolean => cancelCallsOf(x, x.G).length === 1),
					'the cancel is at the host'
				).to.equal(true);
				const b = bumpOn(x, x.G);
				await settleLong(x.p);
				gate.resolve();
				expect((await c).error, 'the cancel records').to.equal(undefined);
				expect(await b, 'the bump waited for it').to.deep.equal({
					error: BUMP_TEXTS.cancelled
				});
				expect(bumpCallsOf(x, x.G), 'member 16 is never asked').to.deep.equal(
					[]
				);
				const y = await bumpPair(s, kind);
				const bumpGate = held<void>();
				hostBumps(
					y,
					y.G,
					(ctx): Promise<IConversionBumpSigned> =>
						bumpGate.promise.then(
							(): IConversionBumpSigned => stubSignBump(ctx)
						)
				);
				const b2 = bumpOn(y, y.G);
				expect(
					await until(y, (): boolean => bumpCallsOf(y, y.G).length === 1),
					'the bump is at the host'
				).to.equal(true);
				const c2 = cancelOn(y, y.G, { feeratePerKw: 1000 });
				await settleLong(y.p);
				expect(cancelCallsOf(y, y.G), 'the cancel waits').to.deep.equal([]);
				bumpGate.resolve();
				const br = await b2;
				expect(br.error, 'the bump records').to.equal(undefined);
				expect((await c2).error, 'the cancel records after it').to.equal(
					undefined
				);
				const ctx = cancelCallsOf(y, y.G)[0] as IConversionCancelContext & {
					child?: bitcoin.Transaction;
				};
				expect(String(ctx.candidateFeeSats), 'the child counted').to.equal(
					String(1800 + br.result!.feeSats)
				);
				expect(ctx.child?.getId(), 'the child named').to.equal(
					br.result!.childTxid
				);
			});

			it("F1. after a child, member 15's candidateFeeSats is the candidate's fee plus the child's and its child is the recorded child; a cancel at the old floor is refused below the new one, and one at the new floor records (section 7, S4)", async () => {
				const x = await bumpPair(s, kind);
				const r = await bumped(x, x.G);
				const child = recordedChild(x, x.G);
				let answered: bitcoin.Transaction | undefined;
				hostAnswers(x, x.G, (ctx): IConversionCancelSigned => {
					const c = cancelFor(ctx, contextInputs(ctx), {
						candidateFeeSats: 1800n
					});
					answered = c.transaction;
					return c;
				});
				const out = await cancelOn(x, x.G, { feeratePerKw: 1000 });
				const ctx = cancelCallsOf(x, x.G)[0] as IConversionCancelContext & {
					child?: bitcoin.Transaction;
				};
				expect(String(ctx.candidateFeeSats), 'the package fee').to.equal(
					String(1800 + r.feeSats)
				);
				expect(ctx.child?.toHex(), 'the recorded child, signed').to.equal(
					child.toHex()
				);
				expect(out, 'the old floor').to.deep.equal({
					error: BUMP_BASE_TEXTS.cancelBelow(
						BigInt(1800 + r.feeSats) + BigInt(answered!.virtualSize())
					)
				});
				hostAnswers(x, x.G, (c): IConversionCancelSigned => stubSignCancel(c));
				const done = await cancelled(x, x.G, { feeratePerKw: 1000 });
				const tx = recordedCancel(x, x.G);
				expect(done.feeSats, 'the new floor').to.equal(
					1800 + r.feeSats + tx.virtualSize()
				);
			});
		});

	describe('plain parent (to-asset)', () => {
		it('K3. a repeat at the same, a lower and a higher rate, and with no rate and no estimate, answers the recorded child, repeated, with no host call, and sends the candidate and then the child again (section 4.5 as M3 amends it, check 12 before check 11)', async () => {
			const x = await bumpPair(s, 'plain');
			const first = await bumped(x, x.G);
			const cases: [string, { feeratePerKw?: number }][] = [
				['the same rate', { feeratePerKw: BUMP_FEERATE }],
				['a lower rate', { feeratePerKw: 1000 }],
				['a higher rate', { feeratePerKw: 4 * BUMP_FEERATE }],
				['no rate and no estimate', {}]
			];
			x.p.feerateEstimates[x.G] = async (): Promise<undefined> => undefined;
			for (const [what, options] of cases) {
				const mark = x.p.broadcasts[x.G].length;
				const again = await bumpOn(x, x.G, options);
				expect(again, what).to.deep.equal({
					result: { ...first, repeated: true }
				});
				await settleLong(x.p);
				expect(
					sendsSince(x, x.G, mark, first.childTxid),
					what + ': sent again'
				).to.deep.equal(['candidate', 'child']);
			}
			expect(bumpCallsOf(x, x.G), 'the host asked once').to.have.length(1);
			expect(bumpRows(x, x.G), 'one row').to.have.length(1);
		});

		it('K5. a second bump while the first is at the host joins it: one host call, one row, the second answers the same child, repeated (section 4.5, bumping)', async () => {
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
			const second = bumpOn(x, x.G, { feeratePerKw: 2 * BUMP_FEERATE });
			await settleLong(x.p);
			expect(bumpCallsOf(x, x.G), 'one host call so far').to.have.length(1);
			gate.resolve();
			const [a, b] = await Promise.all([first, second]);
			expect(a.result?.repeated, 'the first records').to.equal(false);
			expect(b, 'the second answers it, repeated').to.deep.equal({
				result: { ...a.result!, repeated: true }
			});
			expect(bumpCallsOf(x, x.G), 'one host call').to.have.length(1);
			expect(bumpRows(x, x.G), 'one row').to.have.length(1);
		});

		it("K6. the node's bump sends the candidate read back from disk, then the child from its row: broadcastOk on a send and on a duplicate; the child's reason when it fails; 'candidate: ' and the candidate's reason when that fails, the child still sent; through the backend with no watcher (section 5, S5)", async () => {
			const x = await bumpPair(s, 'plain');
			const sends: string[] = [];
			let fail: (id: string) => string | undefined = (): undefined => undefined;
			const send = async (raw: Buffer): Promise<string> => {
				const id = bitcoin.Transaction.fromBuffer(raw).getId();
				sends.push(id === x.cand ? 'candidate' : 'child');
				const reason = fail(id);
				if (reason) throw new Error(reason);
				return id;
			};
			const bump = nodeBumpOf(nodeOver(x, x.G, send));
			const first = await bump(x.p.channelId, { feeratePerKw: BUMP_FEERATE });
			const child = first.childTxid;
			expect(first, 'a send').to.deep.include({
				repeated: false,
				broadcastOk: true
			});
			expect(first, 'no error on a send').to.not.have.property(
				'broadcastError'
			);
			expect(sends, 'the candidate, then the child').to.deep.equal([
				'candidate',
				'child'
			]);
			const runs: [string, (id: string) => string | undefined, unknown][] = [
				[
					'a duplicate of each',
					(): string => 'txn-already-in-mempool',
					{ broadcastOk: true }
				],
				[
					'the child refused',
					(id): string | undefined =>
						id === child ? 'min relay fee not met' : undefined,
					{ broadcastOk: false, broadcastError: 'min relay fee not met' }
				],
				[
					'the candidate refused',
					(id): string | undefined =>
						id === x.cand ? 'txn-mempool-conflict' : undefined,
					{
						broadcastOk: false,
						broadcastError: 'candidate: txn-mempool-conflict'
					}
				],
				[
					'both refused',
					(id): string =>
						id === x.cand ? 'txn-mempool-conflict' : 'missing inputs',
					{
						broadcastOk: false,
						broadcastError: 'candidate: txn-mempool-conflict'
					}
				]
			];
			for (const [what, mode, expected] of runs) {
				fail = mode;
				sends.length = 0;
				const out = await bump(x.p.channelId);
				expect(out, what).to.deep.include({
					repeated: true,
					childTxid: child,
					...(expected as object)
				});
				if (!(expected as { broadcastError?: string }).broadcastError)
					expect(out, what + ': no error').to.not.have.property(
						'broadcastError'
					);
				expect(sends, what + ': both sent').to.deep.equal([
					'candidate',
					'child'
				]);
			}
			fail = (): undefined => undefined;
			sends.length = 0;
			const backend = await nodeBumpOf(nodeOver(x, x.G, send, 'backend'))(
				x.p.channelId
			);
			expect(backend, 'through the backend').to.deep.include({
				repeated: true,
				broadcastOk: true
			});
			expect(sends).to.deep.equal(['candidate', 'child']);
		});

		it("F2. after a child, a cancel larger than the candidate and the child together, at the floor that counts the child, above the candidate's own rate but not the package's, is refused for its feerate (section 7, N4)", async () => {
			const x = await bumpPair(s, 'plain');
			const r = await bumped(x, x.G);
			const cand = signedCandidate(x, x.G);
			const child = recordedChild(x, x.G);
			const pkgFee = 1800 + r.feeSats;
			const pkgVsize = cand.virtualSize() + child.virtualSize();
			let answered: bitcoin.Transaction | undefined;
			hostAnswers(x, x.G, (ctx): IConversionCancelSigned => {
				const c = cancelWithOutputs(ctx, 8, (t): bigint =>
					BigInt(pkgFee + t.virtualSize())
				);
				answered = c.transaction;
				return c;
			});
			const out = await cancelOn(x, x.G, { feeratePerKw: 1000 });
			const tx = answered!;
			const fee = pkgFee + tx.virtualSize();
			expect(tx.virtualSize(), 'fixture: larger than both').to.be.above(
				pkgVsize
			);
			expect(
				fee * cand.virtualSize() > 1800 * tx.virtualSize(),
				"fixture: above the candidate's own rate"
			).to.equal(true);
			expect(
				fee * pkgVsize > pkgFee * tx.virtualSize(),
				"fixture: not above the package's"
			).to.equal(false);
			expect(out).to.deep.equal({ error: BUMP_BASE_TEXTS.cancelFeerate });
		});

		it('F4. the cancel commit voids our child with our candidate (section 6, section 7)', async () => {
			const x = await bumpPair(s, 'plain');
			const r = await bumped(x, x.G);
			const voids: string[][] = [];
			x.p.managers[x.G].on('broadcast:void', (txids: string[]): void => {
				voids.push([...txids]);
			});
			await cancelled(x, x.G, { feeratePerKw: 1000 });
			expect(voids).to.deep.equal([[x.cand, r.childTxid]]);
		});

		it("F5. with no child, the cancel's context, floor and void are 6c1's: candidateFeeSats is the candidate's fee, no child, the fee its floor, the candidate alone voided (a guard, green at the base; its controls F1 and F4)", async () => {
			const x = await bumpPair(s, 'plain');
			const voids: string[][] = [];
			x.p.managers[x.G].on('broadcast:void', (txids: string[]): void => {
				voids.push([...txids]);
			});
			const r = await cancelled(x, x.G, { feeratePerKw: 1000 });
			const ctx = cancelCallsOf(x, x.G)[0];
			expect(String(ctx.candidateFeeSats)).to.equal('1800');
			expect(Object.keys(ctx), 'no child').to.not.include('child');
			const tx = recordedCancel(x, x.G);
			expect(r.feeSats, '6c1 floor').to.equal(Number(floorOf(ctx, tx)));
			expect(r.feeSats).to.equal(1800 + tx.virtualSize());
			expect(voids).to.deep.equal([[x.cand]]);
		});
	});
});
