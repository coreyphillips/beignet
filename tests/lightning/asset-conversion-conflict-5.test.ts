/**
 * #2151 Step 6b, contract section 13 G3 to G5 and R1 to R4 and R6 as
 * amended by v1.1 items 2, 10 and 11, v1.2 items 1, 2 and 4 and v1.3 item
 * 2: an agreed = 1 the requester cannot take, a second conversion after a
 * revert, crossed requests, and the bounds of the ask (section 6). Each
 * case runs on both pairs: the plain parent (a conversion to an asset)
 * and the asset parent (to bitcoin).
 */
import { expect } from 'chai';
import sinon from 'sinon';
import * as bitcoin from 'bitcoinjs-lib';
import { finalBranchReaders } from '../../src/lightning/storage/final-branch-readers';
import { scratch } from './helpers/channel-type-pairs';
import { internalHash } from './helpers/conversion-funding';
import { PAIR_HEIGHT, STUB_COIN } from './helpers/conversion-managers';
import {
	exitOn,
	parentOutpoint,
	report,
	settleLong,
	spent
} from './helpers/conversion-two-exits';
import {
	DIRECTION,
	lockSide,
	PAIRS,
	quietOf,
	startAgain
} from './helpers/conversion-lock';
import {
	digestOf,
	revertCallsOf,
	revertSide,
	scopeKinds,
	writeRevert
} from './helpers/conversion-revert';
import {
	acksFrom,
	blockOn,
	CONFLICT_BASE_TEXTS,
	CONFLICT_HEIGHT,
	CONFLICT_TEXTS,
	CONFLICT_TIP,
	conflictLockRun,
	conflictModule,
	conflictPair,
	conflictRows,
	conflictTx,
	countOf,
	deep,
	dryWriter,
	injectAck,
	inputsOf,
	isAck,
	isRequest,
	liveTimers,
	marksNow,
	plantSimpleClose,
	portOf,
	requestsFrom,
	revertedRows,
	revertRefusalOf,
	shortenTimers,
	verdictOn,
	writeLocalLockRow,
	type IConflictPair
} from './helpers/conversion-conflict';

const REVERT = {
	notReleased: CONFLICT_BASE_TEXTS.notReleased,
	reverted: 'Conversion exits were reverted',
	locked: 'Asset conversion cannot revert once its lock is on disk',
	exitRequested: 'Asset conversion cannot revert once an exit is requested',
	closing: 'Asset conversion cannot revert once a close started',
	inBlock: 'Asset conversion cannot revert a candidate seen in a block',
	closed: 'Asset conversion cannot revert a closed channel'
} as const;

const sleep = (ms: number): Promise<void> =>
	new Promise((done): void => {
		setTimeout(done, ms);
	});

/** The taker asks about a conflict on its input; the giver's port answers `deep` or null. */
async function takerAsks(
	x: IConflictPair,
	answerDeep: boolean
): Promise<{ tx: bitcoin.Transaction; index: number }> {
	const tx = conflictTx(x);
	const index = inputsOf(x, x.K)[0];
	if (answerDeep) portOf(x, x.G).answer = deep(index, CONFLICT_HEIGHT);
	verdictOn(x, x.K, tx.getId(), index);
	await settleLong(x.p);
	return { tx, index };
}

describe('Asset conversion conflict 5 (#2151 Step 6b, G3 to G5, R1 to R4 and R6: the bounds)', function () {
	this.timeout(150000);
	const s = scratch('conversion-conflict-5-');
	after(() => s.release());
	afterEach(() => {
		sinon.restore();
		STUB_COIN.salt = '';
	});

	it("R8. a disconnect of one peer ends only that peer's pending request: the next block asks its channel again, and not the other's (section 6)", () => {
		interface IUnitExchange {
			verdict(
				id: string,
				candidate: string,
				conflictTxid: string,
				inputIndex: number,
				height: number
			): void;
			disconnected(peer: string): void;
			block(height: number): void;
			destroy(): void;
		}
		const mod = conflictModule() as unknown as {
			AssetConversionConflict: new (
				deps: Record<string, unknown>
			) => IUnitExchange;
		};
		const ids = ['a1'.repeat(32), 'b2'.repeat(32)];
		const peers = ['02' + '11'.repeat(32), '02' + '22'.repeat(32)];
		const candidates = ['c3'.repeat(32), 'd4'.repeat(32)];
		const funding = { sharedIndex: 0, localInputs: [1], peerInputs: [] };
		const sent: string[] = [];
		const exchange = new mod.AssetConversionConflict({
			send: (peer: string): void => {
				sent.push(peer);
			},
			connected: (): boolean => true,
			report: (): void => undefined,
			height: (): number => PAIR_HEIGHT,
			revert: (): void => undefined,
			refusal: (): undefined => undefined,
			released: (id: string): Record<string, unknown> | undefined => {
				const n = ids.indexOf(id);
				return n < 0
					? undefined
					: {
							peer: peers[n],
							digest: 'e5'.repeat(32),
							candidate: candidates[n],
							funding
					  };
			},
			reverted: (): [] => [],
			peerOf: (id: string): string | undefined => peers[ids.indexOf(id)],
			readers: (): undefined => undefined,
			chain: (): undefined => undefined
		});
		try {
			for (const n of [0, 1])
				exchange.verdict(
					ids[n],
					candidates[n],
					'f6'.repeat(32),
					1,
					PAIR_HEIGHT
				);
			expect(sent, 'one request on each channel').to.deep.equal(peers);
			exchange.disconnected(peers[1]);
			exchange.block(PAIR_HEIGHT + 1);
			expect(
				sent,
				"only the disconnected peer's channel asks again"
			).to.deep.equal([...peers, peers[1]]);
		} finally {
			exchange.destroy();
		}
	});

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it('G3a. our local row written by lockSide after the request, then agreed = 1: cannotRevert with "Asset conversion cannot revert a candidate seen in a block", once, and nothing written (v1.2 item 1)', async () => {
				const r = await conflictLockRun(s, kind);
				r.p.link.hold({ from: r.G, name: 'custom:65' });
				await takerAsks(r, true);
				expect(revertedRows(r, r.G), 'the giver reverted').to.have.length(1);
				expect(await lockSide(r, r.K), 'the taker locks').to.equal('ok');
				const kinds = scopeKinds(r, r.K);
				const mark = marksNow(r);
				r.p.link.clearRules();
				r.p.link.release();
				await settleLong(r.p);
				await blockOn(r, r.K, r.chain.tipHeight + 1);
				expect(
					countOf(
						r,
						r.K,
						CONFLICT_TEXTS.cannotRevert + REVERT.inBlock,
						mark.errors[r.K]
					),
					'reported once'
				).to.equal(1);
				expect(scopeKinds(r, r.K), 'nothing written').to.deep.equal(kinds);
				expect(
					requestsFrom(r, r.K, mark.sent),
					'no further request'
				).to.deep.equal([]);
			});

			it('G3b. our local row alone, written with no lock sample after the request, then agreed = 1: cannotRevert with "Asset conversion cannot revert once its lock is on disk", once, and nothing written (v1.2 item 1)', async () => {
				const x = await conflictPair(s, kind);
				x.p.link.hold({ from: x.G, name: 'custom:65' });
				await takerAsks(x, true);
				expect(revertedRows(x, x.G), 'the giver reverted').to.have.length(1);
				writeLocalLockRow(x, x.K);
				const kinds = scopeKinds(x, x.K);
				const mark = marksNow(x);
				x.p.link.clearRules();
				x.p.link.release();
				await settleLong(x.p);
				await blockOn(x, x.K, CONFLICT_TIP + 1);
				expect(
					countOf(
						x,
						x.K,
						CONFLICT_TEXTS.cannotRevert + REVERT.locked,
						mark.errors[x.K]
					),
					'reported once'
				).to.equal(1);
				expect(scopeKinds(x, x.K), 'nothing written').to.deep.equal(kinds);
				expect(conflictRows(x, x.K), 'one conflict row').to.have.length(1);
			});

			it('G4. after a revert through the receiver path on its own verdict and a second conversion released at the same N, an unprompted agreed = 1 naming the new candidate writes and reports nothing (v1.1 item 2, v1.2 item 4: a guard with two sites)', async () => {
				const x = await conflictPair(s, kind);
				const tx = conflictTx(x);
				const index = inputsOf(x, x.K)[0];
				// The taker holds its own verdict and does not ask; the giver asks.
				x.p.link.drop({ from: x.K, name: 'custom:64' });
				verdictOn(x, x.K, tx.getId(), index);
				await settleLong(x.p);
				x.p.link.clearRules();
				verdictOn(x, x.G, tx.getId(), index);
				await settleLong(x.p);
				for (const i of [x.G, x.K])
					expect(
						revertedRows(x, i),
						'side ' + i + ' reverted (positive control)'
					).to.have.length(1);
				const later = await startAgain(x.p, 'conflict-5-g4');
				for (const i of [0, 1] as const)
					expect(later.kinds[i], 'side ' + i + ' releases again').to.include(
						'conversion-released'
					);
				const second = String(
					(
						x.p.stores[x.K].releasedFinalConversions(x.p.id)[0] as {
							candidate: string;
						}
					).candidate
				);
				expect(second, 'a new candidate').to.not.equal(x.cand);
				const mark = marksNow(x);
				const kinds = scopeKinds(x, x.K);
				injectAck(x, x.G, second, true);
				await settleLong(x.p);
				expect(scopeKinds(x, x.K), 'nothing written').to.deep.equal(kinds);
				expect(
					x.p.errors[x.K].slice(mark.errors[x.K]),
					'nothing reported'
				).to.deep.equal([]);
				expect(
					quietOf(x, x.K),
					'the second conversion is still released'
				).to.equal(true);
			});

			it('G5. crossed requests from verdicts at the same block: both sides revert as receivers, each host hears one call, and no timer or backoff is left, before and after the crossed acks land (v1.1 item 2)', async () => {
				const x = await conflictPair(s, kind);
				const tx = conflictTx(x);
				const index = inputsOf(x, x.K)[0];
				for (const i of [x.G, x.K])
					portOf(x, i).answer = deep(index, CONFLICT_HEIGHT);
				x.p.link.hold(isAck);
				verdictOn(x, x.G, tx.getId(), index);
				verdictOn(x, x.K, tx.getId(), index);
				await settleLong(x.p);
				for (const i of [x.G, x.K]) {
					expect(revertedRows(x, i), 'side ' + i + ' reverted').to.have.length(
						1
					);
					expect(
						revertCallsOf(x, i),
						'side ' + i + ': the host once'
					).to.have.length(1);
					expect(
						liveTimers(x.p.managers[i], x.p.id),
						'side ' + i + ': no timer or backoff'
					).to.deep.equal([]);
				}
				x.p.link.clearRules();
				x.p.link.release();
				await settleLong(x.p);
				for (const i of [x.G, x.K]) {
					expect(
						revertedRows(x, i),
						'side ' + i + ': one row after the acks'
					).to.have.length(1);
					expect(
						revertCallsOf(x, i),
						'side ' + i + ': still one host call'
					).to.have.length(1);
					expect(
						liveTimers(x.p.managers[i], x.p.id),
						'side ' + i + ': still none'
					).to.deep.equal([]);
				}
			});

			it('R1. no request leaves while disconnected, nor at a block; it leaves at the reestablish (section 6)', async () => {
				const x = await conflictPair(s, kind);
				x.p.link.drop(isRequest);
				x.p.disconnect();
				await settleLong(x.p);
				const mark = marksNow(x);
				const tx = conflictTx(x);
				verdictOn(x, x.K, tx.getId(), inputsOf(x, x.K)[0]);
				await blockOn(x, x.K, CONFLICT_TIP);
				expect(
					requestsFrom(x, x.K, mark.sent),
					'none while disconnected'
				).to.deep.equal([]);
				await x.p.reconnect();
				await settleLong(x.p);
				expect(
					requestsFrom(x, x.K, mark.sent).map((r): string => r.conflict),
					'one at the reestablish'
				).to.deep.equal([tx.getId()]);
			});

			it('R2. one request is pending at a time: blocks send no second one (section 6)', async () => {
				const x = await conflictPair(s, kind);
				x.p.link.drop(isRequest);
				const mark = marksNow(x);
				await takerAsks(x, false);
				for (let h = CONFLICT_TIP; h < CONFLICT_TIP + 3; h++)
					await blockOn(x, x.K, h);
				expect(requestsFrom(x, x.K, mark.sent), 'one request').to.have.length(
					1
				);
			});

			it('R3. a timed out request sets the backoff with no disconnect; no block asks inside it, and the next block after it asks (section 6, v1.1 item 10)', async () => {
				const x = await conflictPair(s, kind);
				shortenTimers(x.p.managers[x.K], 200, 1000);
				x.p.link.drop(isRequest);
				const mark = marksNow(x);
				const start = Date.now();
				await takerAsks(x, false);
				await sleep(400);
				expect(x.p.link.connected, 'still connected').to.equal(true);
				expect(
					x.p.recycled[x.K].slice(mark.recycled[x.K]),
					'no recycle'
				).to.deep.equal([]);
				await blockOn(x, x.K, CONFLICT_TIP);
				expect(
					requestsFrom(x, x.K, mark.sent),
					'none inside the backoff'
				).to.have.length(1);
				await sleep(Math.max(0, start + 1500 - Date.now()));
				await blockOn(x, x.K, CONFLICT_TIP + 1);
				expect(
					requestsFrom(x, x.K, mark.sent),
					'asked after the backoff'
				).to.have.length(2);
				expect(
					x.p.recycled[x.K].slice(mark.recycled[x.K]),
					'never a recycle'
				).to.deep.equal([]);
			});

			for (const [tag, what, text] of [
				['R4a', 'an exit requested', REVERT.exitRequested],
				['R4b', 'our local row', REVERT.locked],
				['R4c', 'a candidate sighting at a height', REVERT.inBlock]
			] as const)
				it(`${tag}. after a notDeep answer, ${what} holds the next block's request back (section 6, v1.2 item 2, v1.3 item 2)`, async () => {
					const x = await conflictPair(s, kind);
					const mark = marksNow(x);
					await takerAsks(x, false);
					expect(
						requestsFrom(x, x.K, mark.sent),
						'the first request (positive control)'
					).to.have.length(1);
					expect(
						acksFrom(x, x.G, mark.sent).map((a): string => a.reason),
						'answered notDeep'
					).to.deep.equal([CONFLICT_TEXTS.notDeep]);
					if (tag === 'R4a')
						x.p.stores[x.K].requestFinalOpeningExit(
							x.p.id,
							internalHash(x.parent)
						);
					else if (tag === 'R4b') writeLocalLockRow(x, x.K);
					else report(x, x.K, x.cand, PAIR_HEIGHT + 1, false);
					await settleLong(x.p);
					expect(
						revertRefusalOf(x.p.managers[x.K], x.p.id),
						'the dry refusal'
					).to.equal(text);
					await blockOn(x, x.K, CONFLICT_TIP);
					expect(
						requestsFrom(x, x.K, mark.sent),
						'no second request'
					).to.have.length(1);
				});

			it('R7. a verdict met by the dry refusal is kept and written, but neither reported nor asked; once the refusal clears, the next block asks and reports it (v1.1 item 14, v1.2 item 5)', async () => {
				const x = await conflictPair(s, kind);
				x.p.link.drop(isRequest);
				report(x, x.K, x.cand, PAIR_HEIGHT + 1, false);
				await settleLong(x.p);
				const tx = conflictTx(x);
				const index = inputsOf(x, x.K)[0];
				const mark = marksNow(x);
				verdictOn(x, x.K, tx.getId(), index);
				await blockOn(x, x.K, CONFLICT_TIP);
				expect(conflictRows(x, x.K), 'kept and written').to.have.length(1);
				expect(requestsFrom(x, x.K, mark.sent), 'not asked').to.deep.equal([]);
				expect(
					countOf(x, x.K, CONFLICT_TEXTS.conflicted, mark.errors[x.K]),
					'not reported'
				).to.equal(0);
				// The sighting is retracted: the candidate is back in the mempool.
				report(x, x.K, x.cand, 0, true);
				x.p.managers[x.K].forgetFinalFundingConfirmation(x.p.channelId, x.cand);
				await settleLong(x.p);
				expect(
					revertRefusalOf(x.p.managers[x.K], x.p.id),
					'the refusal cleared'
				).to.equal(undefined);
				await blockOn(x, x.K, CONFLICT_TIP + 1);
				expect(
					requestsFrom(x, x.K, mark.sent).map((r): string => r.conflict),
					'asked at the next block'
				).to.deep.equal([tx.getId()]);
				expect(
					countOf(x, x.K, CONFLICT_TEXTS.conflicted, mark.errors[x.K]),
					'reported at the first ask'
				).to.equal(1);
			});

			it("R6. the dry refusal and the hook agree on each 6a refusal, and the store's dry writer and its writer on each disk refusal (section 6)", async () => {
				const x = await conflictPair(s, kind);
				const m = x.p.managers[x.G];
				const dry = (): string | undefined => revertRefusalOf(m, x.p.id);
				const writer = dryWriter(x.p.stores[x.G]);
				const agree = async (
					text: string,
					disk: boolean,
					what: string
				): Promise<void> => {
					await settleLong(x.p);
					expect(dry(), what + ': the dry refusal').to.equal(text);
					expect(await revertSide(x, x.G), what + ': the hook').to.equal(
						'throws: ' + text
					);
					if (disk) {
						expect(
							writer(x.p.id, digestOf(x, x.G)),
							what + ': the dry writer'
						).to.equal(text);
						expect(writeRevert(x, x.G), what + ': the writer').to.equal(
							'throws: ' + text
						);
					}
				};
				expect(dry(), 'nothing refuses yet').to.equal(undefined);
				expect(writer(x.p.id, digestOf(x, x.G)), 'nor the dry writer').to.equal(
					undefined
				);
				// Raised from the last check to the first, each taking over.
				if (kind === 'plain') {
					plantSimpleClose(x, x.G);
					await agree(REVERT.closing, true, 'a close started');
				}
				x.p.stores[x.G].requestFinalOpeningExit(x.p.id, internalHash(x.parent));
				await agree(REVERT.exitRequested, true, 'an exit requested');
				writeLocalLockRow(x, x.G);
				await agree(REVERT.locked, true, 'our local row');
				const parentExit = bitcoin.Transaction.fromBuffer(
					exitOn(x, x.G, x.parent)
				);
				spent(x, x.G, parentExit, PAIR_HEIGHT + 2, parentOutpoint(x));
				await agree(REVERT.closed, false, 'a confirmed close');
				report(x, x.G, x.cand, PAIR_HEIGHT + 1, false);
				await agree(REVERT.inBlock, false, 'a sighting at a height');
				// The other side reverts: its released conversion is gone.
				expect(await revertSide(x, x.K), 'the taker reverts').to.equal('ok');
				await settleLong(x.p);
				expect(
					revertRefusalOf(x.p.managers[x.K], x.p.id),
					'reverted: the dry refusal'
				).to.equal(REVERT.notReleased);
				expect(await revertSide(x, x.K), 'reverted: the hook').to.equal(
					'throws: ' + REVERT.notReleased
				);
				expect(
					dryWriter(x.p.stores[x.K])(x.p.id, digestOf(x, x.K)),
					'reverted: the dry writer'
				).to.equal(REVERT.reverted);
				expect(writeRevert(x, x.K), 'reverted: the writer').to.equal(
					'throws: ' + REVERT.reverted
				);
			});

			it('G3c. a revert whose row the store fails to write after the dry check passed: cannotRevert once, then no request at the next block, and neither a later agreed = 0 nor a second agreed = 1 reports or reverts anything (section 4)', async () => {
				const x = await conflictPair(s, kind);
				x.p.link.drop(isRequest);
				const tx = conflictTx(x);
				const index = inputsOf(x, x.K)[0];
				verdictOn(x, x.K, tx.getId(), index);
				await settleLong(x.p);
				const mark = marksNow(x);
				const readers = finalBranchReaders(
					x.p.stores[x.K]
				) as unknown as Record<string, unknown>;
				const original = readers.revertFinalConversion;
				readers.revertFinalConversion = (): never => {
					throw new Error('the disk is full');
				};
				try {
					injectAck(x, x.G, x.cand, true);
					await settleLong(x.p);
				} finally {
					readers.revertFinalConversion = original;
				}
				expect(
					revertRefusalOf(x.p.managers[x.K], x.p.id),
					'fixture: the dry refusal passes'
				).to.equal(undefined);
				injectAck(x, x.G, x.cand, false, 'late refusal');
				await settleLong(x.p);
				await blockOn(x, x.K, CONFLICT_TIP);
				injectAck(x, x.G, x.cand, true);
				await settleLong(x.p);
				expect(
					x.p.errors[x.K].slice(mark.errors[x.K]),
					'cannotRevert once, nothing else'
				).to.deep.equal([CONFLICT_TEXTS.cannotRevert + 'the disk is full']);
				expect(
					requestsFrom(x, x.K, mark.sent),
					'no further request'
				).to.deep.equal([]);
				expect(revertedRows(x, x.K), 'no revert').to.deep.equal([]);
				expect(quietOf(x, x.K), 'still released').to.equal(true);
			});
		});
});
