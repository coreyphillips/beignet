/**
 * #2151 Step 6c1, contract section 13 M2, K1, K2 and K4 to K8: the cancel
 * itself (sections 3 and 4), K9, the operator's feerate, and K10, a
 * repeat's recorded fee (v1.3 item 4). Each case runs on both pairs: the plain
 * parent (a conversion to an asset) and the asset parent (to bitcoin).
 * The giver cancels its own coin; K4 is the taker's cancel in the two-coin
 * layout. K8 is the node's `broadcastOk`, on a node built with
 * `Object.create` over the giver's real manager and store.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import * as bitcoin from 'bitcoinjs-lib';
import { LightningNode } from '../../src/lightning/node/lightning-node';
import { scratch } from './helpers/channel-type-pairs';
import { STUB_FEE_SATS } from './helpers/conversion-managers';
import {
	DIRECTION,
	expectPayment,
	PAIRS,
	quietOf
} from './helpers/conversion-lock';
import {
	digestOf,
	releasedAttemptOf,
	revertCallsOf,
	revertCtxOf
} from './helpers/conversion-revert';
import { settleLong } from './helpers/conversion-two-exits';
import {
	CONFLICT_HEIGHT,
	countOf,
	deep,
	factsOf,
	portOf,
	revertedRows,
	twoCoins,
	verdictOn
} from './helpers/conversion-conflict';
import {
	CANCEL_REPORTS,
	CANCEL_TEXTS,
	REVERTS_AT_DEPTH,
	cancelCallsOf,
	cancelOn,
	cancelPair,
	cancelFor,
	cancelPortOf,
	cancelRows,
	cancelled,
	candidateFee,
	coinInput,
	contextInputs,
	hostAnswers,
	hostCoin,
	nodeCancelOf,
	castsOf,
	readCancel,
	recordedCancel,
	reservedOutpoints,
	spendsOf,
	type ICancelPair
} from './helpers/conversion-cancel';
import type { IConversionCancelSigned } from './helpers/conversion-managers';

/** The fee the recorded cancel pays, from the release's prevouts. */
function feeOf(x: ICancelPair, i: 0 | 1, tx: bitcoin.Transaction): number {
	const f = factsOf(x, i);
	const values = new Map<string, number>();
	f.unsigned.ins.forEach((input, n): void => {
		values.set(
			Buffer.from(input.hash).reverse().toString('hex') + ':' + input.index,
			Number(f.values[n])
		);
	});
	const total = spendsOf(tx).reduce(
		(a, o): number => a + (values.get(o) ?? NaN),
		0
	);
	return total - tx.outs.reduce((a, o): number => a + o.value, 0);
}

describe('Asset conversion cancel 4 (#2151 Step 6c1, M2 and K: the cancel)', function () {
	this.timeout(150000);
	const s = scratch('conversion-cancel-4-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it("M2. the stub host's member 15 is reached through the engine once, with the context of section 1 (section 1)", async () => {
				const x = await cancelPair(s, kind);
				const f = factsOf(x, x.G);
				await cancelled(x, x.G);
				const calls = cancelCallsOf(x, x.G);
				expect(calls, 'one call').to.have.length(1);
				const ctx = calls[0];
				const fee = candidateFee(x);
				expect({
					channelId: ctx.channelId,
					peer: ctx.peer,
					attempt: Buffer.from(ctx.attempt).toString('hex'),
					direction: ctx.direction,
					finalDigest: ctx.finalDigest,
					candidateTxid: ctx.candidateTxid,
					unsigned: ctx.unsigned.getId(),
					unsignedWitnesses: ctx.unsigned.ins.map(
						(i): number => i.witness.length
					),
					inputs: ctx.inputs.map((i): unknown[] => [
						i.inputIndex,
						i.txid,
						i.vout,
						Buffer.from(i.script).toString('hex'),
						String(i.value)
					]),
					candidateFeeSats: String(ctx.candidateFeeSats),
					feeratePerKw: ctx.feeratePerKw,
					cause: ctx.cause
				}).to.deep.equal({
					channelId: x.p.id,
					peer: x.p.nodeIds[x.K],
					attempt: releasedAttemptOf(x, x.G),
					direction: DIRECTION[kind],
					finalDigest: digestOf(x, x.G),
					candidateTxid: x.cand,
					unsigned: x.cand,
					unsignedWitnesses: f.unsigned.ins.map((): number => 0),
					inputs: f.localInputs.map((n): unknown[] => [
						n,
						Buffer.from(f.unsigned.ins[n].hash).reverse().toString('hex'),
						f.unsigned.ins[n].index,
						f.scripts[n],
						f.values[n]
					]),
					candidateFeeSats: String(fee.fee),
					feeratePerKw: 1000,
					cause: 'operator'
				});
				expect(fee.fee, 'the stub candidate pays its fee').to.equal(
					STUB_FEE_SATS
				);
				expect(cancelCallsOf(x, x.K), 'the taker is not asked').to.have.length(
					0
				);
			});

			it('K1. a valid cancel writes its row before any byte leaves: the void of the candidate, then the broadcast, read the row (section 3 steps 6 and 7, v1.1 item 4)', async () => {
				const x = await cancelPair(s, kind);
				const m = x.p.managers[x.G];
				const seen: string[] = [];
				m.on('broadcast:void', (txids: string[]): void => {
					seen.push(
						'void ' + txids.join(',') + ' rows ' + cancelRows(x, x.G).length
					);
				});
				m.on('broadcast:tx', (raw: Buffer): void => {
					seen.push(
						'tx ' +
							bitcoin.Transaction.fromBuffer(raw).getId() +
							' rows ' +
							cancelRows(x, x.G).length
					);
				});
				const r = await cancelled(x, x.G);
				expect(
					seen,
					'the void, then the cancel, each after the row'
				).to.deep.equal([
					'void ' + x.cand + ' rows 1',
					'tx ' + r.cancelTxid + ' rows 1'
				]);
				const row = cancelRows(x, x.G)[0];
				expect(row, 'the row').to.deep.equal({
					kind: 'conversion-cancelled',
					digest: digestOf(x, x.G),
					transaction: recordedCancel(x, x.G).toHex(),
					cause: 'operator',
					fee: String(r.feeSats)
				});
				expect(readCancel(x, x.G), 'the reader').to.deep.equal({
					transaction: recordedCancel(x, x.G).toHex(),
					cause: 'operator',
					fee: String(r.feeSats)
				});
				expect(cancelRows(x, x.K), 'the taker writes nothing').to.deep.equal(
					[]
				);
			});

			it('K2. the result: the reserved input spent, the fee and its rate to one decimal, both txids and the depth (section 4)', async () => {
				const x = await cancelPair(s, kind);
				const r = await cancelled(x, x.G);
				const tx = recordedCancel(x, x.G);
				const fee = feeOf(x, x.G, tx);
				expect(r).to.deep.equal({
					cancelled: true,
					repeated: false,
					channelId: x.p.id,
					candidateTxid: x.cand,
					cancelTxid: tx.getId(),
					spends: reservedOutpoints(x, x.G),
					feeSats: fee,
					satsPerVbyte: Math.round((fee / tx.virtualSize()) * 10) / 10,
					revertsAtDepth: REVERTS_AT_DEPTH
				});
				expect(
					fee,
					"the stub pays the candidate's fee and 1 sat per vbyte"
				).to.equal(Number(candidateFee(x).fee) + tx.virtualSize());
				expect(spendsOf(tx), 'it spends only the reserved input').to.deep.equal(
					reservedOutpoints(x, x.G)
				);
			});

			it('K4. the taker cancels its own coin in the two-coin layout; both sides revert at 6 deep through 6b, localInput true only at the taker, and a payment goes each way (section 3, P6)', async () => {
				const x = await cancelPair(s, kind, {}, { prepare: twoCoins });
				const f = factsOf(x, x.K);
				expect(f.localInputs, 'fixture: the taker holds a coin').to.have.length(
					1
				);
				const r = await cancelled(x, x.K);
				expect(r.spends, "the taker's coin").to.deep.equal(
					reservedOutpoints(x, x.K)
				);
				const index = f.localInputs[0];
				portOf(x, x.G).answer = deep(index, CONFLICT_HEIGHT);
				verdictOn(x, x.K, r.cancelTxid, index);
				await settleLong(x.p);
				for (const i of [0, 1] as const) {
					expect(revertedRows(x, i), 'side ' + i + ' reverted').to.deep.equal([
						{
							conflictTxid: r.cancelTxid,
							inputIndex: index,
							height: CONFLICT_HEIGHT
						}
					]);
					expect(
						revertCallsOf(x, i).map((c): unknown => revertCtxOf(c).localInput),
						'side ' + i + ': one member 14 call'
					).to.deep.equal([i === x.K]);
					expect(quietOf(x, i), 'side ' + i + ': quiet ends').to.equal(false);
				}
				expect(countOf(x, x.K, CANCEL_REPORTS.cancelled)).to.equal(1);
				await expectPayment(x, x.G, kind + '-k4-g');
				await expectPayment(x, x.K, kind + '-k4-k');
			});

			it('K5 and K7. a repeat answers the recorded cancel, repeated, and broadcasts it again with no host call; the cancelled report is made once (section 3 check 7, section 9)', async () => {
				const x = await cancelPair(s, kind);
				const first = await cancelled(x, x.G);
				const casts = castsOf(x, x.G, first.cancelTxid);
				expect(casts, 'the first broadcast').to.equal(1);
				const again = await cancelled(x, x.G);
				expect(again, 'the same cancel, repeated').to.deep.equal({
					...first,
					repeated: true
				});
				expect(castsOf(x, x.G, first.cancelTxid), 'broadcast again').to.equal(
					casts + 1
				);
				expect(cancelCallsOf(x, x.G), 'the host asked once').to.have.length(1);
				expect(cancelRows(x, x.G), 'one row').to.have.length(1);
				expect(
					countOf(x, x.G, CANCEL_REPORTS.cancelled),
					'K7: reported once'
				).to.equal(1);
				expect(
					x.p.errors[x.G].filter((e): boolean =>
						e.startsWith('Asset conversion cancel')
					),
					'no other cancel report'
				).to.deep.equal([CANCEL_REPORTS.cancelled]);
			});

			it("K10. a repeat of a cancel with a host-added input answers the fee recorded with it, and fetches nothing: with the port's fetch throwing, the result is the first one, repeated (v1.3 item 4)", async () => {
				const x = await cancelPair(s, kind);
				const port = cancelPortOf(x, x.G);
				const coin = hostCoin('k10 ' + kind, 50_000n);
				port.offer(coin);
				hostAnswers(
					x,
					x.G,
					(ctx): IConversionCancelSigned =>
						cancelFor(ctx, [...contextInputs(ctx), coinInput(coin)])
				);
				const first = await cancelled(x, x.G);
				const tx = recordedCancel(x, x.G);
				expect(spendsOf(tx), 'fixture: it spends the host coin').to.include(
					coin.getId() + ':0'
				);
				const reserved = factsOf(x, x.G).localInputs.reduce(
					(a, n): number => a + Number(factsOf(x, x.G).values[n]),
					0
				);
				const fee =
					reserved + 50_000 - tx.outs.reduce((a, o): number => a + o.value, 0);
				expect(first.feeSats, 'the first counts the host coin').to.equal(fee);
				// The 6c1 code worker's pin of k2-spends: the host coin is not
				// listed.
				expect(
					first.spends,
					"spends: this side's reserved inputs only"
				).to.deep.equal(reservedOutpoints(x, x.G));
				expect(cancelRows(x, x.G)[0].fee, 'the row keeps it').to.equal(
					String(fee)
				);
				const fetches = port.fetches.length;
				port.fetchAnswer = (): Promise<Buffer | null> =>
					Promise.reject(new Error('the backend is down'));
				const again = await cancelled(x, x.G);
				expect(again, 'the recorded fee, repeated').to.deep.equal({
					...first,
					repeated: true
				});
				expect(port.fetches.length, 'a repeat fetches nothing').to.equal(
					fetches
				);
				expect(cancelCallsOf(x, x.G), 'the host asked once').to.have.length(1);
			});

			// The 6c1 code worker's pins of the mutation check's survivors.

			it('K1b. a row writer that throws refuses after the unreadable prefix, with no void, no broadcast and no report (mutant row-throw)', async () => {
				const x = await cancelPair(s, kind);
				const m = x.p.managers[x.G];
				const voids: string[][] = [];
				m.on('broadcast:void', (txids: string[]): void => {
					voids.push(txids);
				});
				const casts = x.p.broadcasts[x.G].length;
				sinon
					.stub(
						x.p.stores[x.G] as unknown as Record<string, () => boolean>,
						'recordConversionCancelled'
					)
					.throws(new Error('disk I/O error'));
				expect(await cancelOn(x, x.G)).to.deep.equal({
					error: CANCEL_TEXTS.unreadable + 'disk I/O error'
				});
				await settleLong(x.p);
				expect(voids, 'no void').to.deep.equal([]);
				expect(x.p.broadcasts[x.G].length, 'no broadcast').to.equal(casts);
				expect(countOf(x, x.G, CANCEL_REPORTS.cancelled), 'no report').to.equal(
					0
				);
			});

			it('K2b. a cancel that adds no input makes no reservation read: with that read throwing walletHeld, it still records (mutant h13-none-added)', async () => {
				const x = await cancelPair(s, kind);
				sinon
					.stub(x.p.stores[x.G], 'loadFinalSpliceWalletOutpoints')
					.throws(
						new Error(
							'Asset conversion records cannot be read; wallet funding is held'
						)
					);
				const r = await cancelled(x, x.G);
				expect(r.repeated, 'it records').to.equal(false);
				expect(r.spends).to.deep.equal(reservedOutpoints(x, x.G));
			});

			it('K9b. a fractional feeratePerKw reaches the host rounded up: 1000.5 is 1001 (mutant ceil)', async () => {
				const x = await cancelPair(s, kind);
				const r = await cancelOn(x, x.G, { feeratePerKw: 1000.5 });
				expect(r.error, 'the cancel goes').to.equal(undefined);
				expect(cancelCallsOf(x, x.G)[0].feeratePerKw).to.equal(1001);
			});

			it('K8b. a node with no chain watcher sends through its chain backend for broadcastOk (section 4, mutant k8-backend)', async () => {
				const x = await cancelPair(s, kind);
				const sends: string[] = [];
				const node = Object.assign(Object.create(LightningNode.prototype), {
					channelManager: x.p.managers[x.G],
					storage: x.p.stores[x.G],
					chainWatcher: null,
					_chainBackend: {
						broadcastTransaction: async (hex: string): Promise<string> => {
							const txid = bitcoin.Transaction.fromHex(hex).getId();
							sends.push(txid);
							return txid;
						}
					}
				});
				const r = await nodeCancelOf(node)(x.p.channelId);
				expect(r, 'sent').to.deep.include({
					repeated: false,
					broadcastOk: true
				});
				expect(r).to.not.have.property('broadcastError');
				expect(sends, 'through the backend').to.deep.equal([r.cancelTxid]);
			});

			it("K9c. a feeratePerKw of 300,000 asks the host at the cap, 250,000, and the cancel reports 1000 sat/vB (the owner's cap)", async () => {
				const x = await cancelPair(s, kind);
				const port = cancelPortOf(x, x.G);
				// Two host coins pay a fee at the cap, and make three P2TR inputs,
				// whose weight is a whole number of vbytes.
				const coins = [0, 1].map((n): ReturnType<typeof hostCoin> => {
					const coin = hostCoin('k9c ' + kind + ' ' + n, 500_000n);
					port.offer(coin);
					return coin;
				});
				hostAnswers(
					x,
					x.G,
					(ctx): IConversionCancelSigned =>
						cancelFor(ctx, [
							...contextInputs(ctx),
							...coins.map((c): ReturnType<typeof coinInput> => coinInput(c))
						])
				);
				const r = await cancelOn(x, x.G, { feeratePerKw: 300_000 });
				expect(r.error, 'the cancel goes').to.equal(undefined);
				expect(
					cancelCallsOf(x, x.G)[0].feeratePerKw,
					'the host is asked at the cap'
				).to.equal(250_000);
				const tx = recordedCancel(x, x.G);
				expect(tx.weight() % 4, 'fixture: whole vbytes').to.equal(0);
				expect(r.result!.feeSats, 'the fee at the cap').to.equal(
					250 * tx.weight()
				);
				expect(r.result!.satsPerVbyte, '1000 sat/vB').to.equal(1000);
			});

			it('K6. after the row both sides restart: the canceller broadcasts its cancel and never its candidate, the taker its candidate (section 5, v1.1 item 3, NIT-7)', async () => {
				const x = await cancelPair(s, kind);
				const r = await cancelled(x, x.G);
				for (const i of [x.G, x.K]) await x.p.restart(i);
				const before = [0, 1].map((i): number[] => [
					castsOf(x, i as 0 | 1, r.cancelTxid),
					castsOf(x, i as 0 | 1, x.cand)
				]);
				for (const i of [x.G, x.K])
					x.p.managers[i].restoreFinalOpeningBroadcasts();
				await x.p.settle();
				const after = [0, 1].map((i): number[] => [
					castsOf(x, i as 0 | 1, r.cancelTxid),
					castsOf(x, i as 0 | 1, x.cand)
				]);
				expect(
					[after[x.G][0] - before[x.G][0], after[x.G][1] - before[x.G][1]],
					'the giver: its cancel, not its candidate'
				).to.deep.equal([1, 0]);
				expect(
					[after[x.K][0] - before[x.K][0], after[x.K][1] - before[x.K][1]],
					'the taker: its candidate'
				).to.deep.equal([0, 1]);
			});

			it("K8. the node's cancel adds broadcastOk from its own awaited send: true on a send, true on a duplicate rejection, false with the backend's reason otherwise (section 4, v1.1 items 14 and 19)", async () => {
				const x = await cancelPair(s, kind);
				const sends: string[] = [];
				let mode: 'ok' | 'duplicate' | 'fee' = 'ok';
				const node = Object.assign(Object.create(LightningNode.prototype), {
					channelManager: x.p.managers[x.G],
					storage: x.p.stores[x.G],
					_chainBackend: null,
					chainWatcher: {
						broadcastTransaction: async (raw: Buffer): Promise<string> => {
							sends.push(bitcoin.Transaction.fromBuffer(raw).getId());
							if (mode === 'duplicate')
								throw new Error('txn-already-in-mempool');
							if (mode === 'fee')
								throw new Error('insufficient fee, rejecting replacement');
							return bitcoin.Transaction.fromBuffer(raw).getId();
						}
					}
				});
				const cancel = nodeCancelOf(node);
				const first = await cancel(x.p.channelId);
				const txid = String(first.cancelTxid);
				expect(first, 'a send').to.deep.include({
					repeated: false,
					broadcastOk: true
				});
				expect(first, 'no error on a send').to.not.have.property(
					'broadcastError'
				);
				mode = 'duplicate';
				const dup = await cancel(x.p.channelId);
				expect(dup, 'a duplicate counts as sent').to.deep.include({
					repeated: true,
					broadcastOk: true
				});
				expect(dup).to.not.have.property('broadcastError');
				mode = 'fee';
				const refused = await cancel(x.p.channelId);
				expect(refused, "the backend's reason").to.deep.include({
					repeated: true,
					broadcastOk: false,
					broadcastError: 'insufficient fee, rejecting replacement'
				});
				expect(sends, 'each run sends the recorded cancel').to.deep.equal([
					txid,
					txid,
					txid
				]);
			});

			it("K9. the operator's feerate reaches the host as the target, and the cancel pays it over its weight (section 3 step 1 check 9, v1.1 item 24)", async () => {
				const x = await cancelPair(s, kind);
				const r = await cancelOn(x, x.G, { feeratePerKw: 5000 });
				expect(r.error, 'the cancel goes').to.equal(undefined);
				expect(cancelCallsOf(x, x.G)[0].feeratePerKw).to.equal(5000);
				const tx = recordedCancel(x, x.G);
				expect(
					feeOf(x, x.G, tx),
					'the stub pays the target over its weight'
				).to.be.at.least(Math.ceil((5000 * tx.weight()) / 1000));
			});
		});
});
