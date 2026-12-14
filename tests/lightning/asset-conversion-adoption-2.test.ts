/**
 * #2151 Step 5a, contract sections 2.6, 4.3 to 4.5 and 6.2 (with amendment
 * v2.1 items 6, 8, 11 and 12): the host's confirmation and
 * `conversion-confirmed`, a confirm that throws and its retry, the crash
 * cases between the record, the close, the confirmation and the told pass,
 * the narrowed told pass, `splice:complete`, and a reorganisation before
 * and after the confirmation. Each case runs on both pairs.
 */
import { expect } from 'chai';
import { CompositeSpliceEngine } from '../../src/lightning/node/composite-splice-engine';
import { scratch } from './helpers/channel-type-pairs';
import { attemptEvents } from './helpers/conversion-attempts';
import {
	broadcastsOf,
	eventOf,
	FUNDING_REUSED,
	fundingPair,
	giverSide,
	kindsOf,
	refusesClose,
	releasedEntry,
	startFunding
} from './helpers/conversion-funding';
import {
	never,
	nonceSeam,
	sentTerms,
	wrapAttemptRecorded
} from './helpers/conversion-managers';
import { dropCandidate, hasDepth } from './helpers/conversion-two-exits';
import {
	adoptBoth,
	adopted,
	attemptState,
	callsOf,
	confirmedRows,
	ctxOf,
	deferred,
	DIRECTION,
	LOCK_TEXTS,
	lockBoth,
	lockKinds,
	lockRun,
	lockRunOf,
	lockSide,
	openAttempt,
	outcome,
	PAIRS,
	quietOf,
	reportsOf,
	settleLong,
	storeMethod,
	type ILockRun
} from './helpers/conversion-lock';

const other = (i: 0 | 1): 0 | 1 => (1 - i) as 0 | 1;

/** Make side i's closeAdoptedConversionAttempt throw until the undo runs. */
function failClose(r: ILockRun, i: 0 | 1): () => void {
	const store = r.p.stores[i] as unknown as Record<string, unknown>;
	const original = store.closeAdoptedConversionAttempt;
	store.closeAdoptedConversionAttempt = (): never => {
		throw new Error('the close did not land');
	};
	return (): void => {
		store.closeAdoptedConversionAttempt = original;
	};
}

const confirmWrite = (
	r: ILockRun,
	i: 0 | 1
): ((id: string, digest: string, txid: string, blockHash: string) => void) =>
	storeMethod<[string, string, string, string], void>(
		r.p.stores[i],
		'recordFinalConversionConfirmed'
	);

describe('Asset conversion adoption 2 (#2151 Step 5a, sections 2.6, 4.3 to 4.5 and 6.2)', function () {
	this.timeout(180000);
	const s = scratch('conversion-adoption-2-');
	after(() => s.release());

	for (const kind of PAIRS) {
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it('B1. after the record and the close, the host confirms once and conversion-confirmed is written; quiet ends and the entry goes (4.3, 4.1)', async () => {
				const r = await lockRun(s, kind);
				expect(
					outcome(() =>
						confirmWrite(r, r.G)(
							r.p.id,
							r.digest,
							r.cand,
							r.chain.hashAt(r.height)
						)
					),
					'before adoption'
				).to.equal('throws: ' + LOCK_TEXTS.notAdopted);
				const atCall: { side: number; closed: boolean; adopted: boolean }[] =
					[];
				const attempts = [openAttempt(r, 0), openAttempt(r, 1)];
				for (const i of [0, 1] as const)
					r.p.hosts[i].lockConfirm = (): undefined => {
						atCall.push({
							side: i,
							closed: attemptState(r, i).count % 2 === 0,
							adopted: adopted(r, i)
						});
						return undefined;
					};
				await lockSide(r, r.G);
				expect(
					callsOf(r, r.G, 'confirmConversionFunding'),
					'not before the record'
				).to.deep.equal([]);
				await lockSide(r, r.K);
				await settleLong(r.p);
				for (const i of [0, 1] as const) {
					const calls = callsOf(r, i, 'confirmConversionFunding');
					expect(calls, 'one confirm at ' + i).to.have.length(1);
					const ctx = ctxOf(calls[0]);
					expect({
						channelId: ctx.channelId,
						finalDigest: ctx.finalDigest,
						fundingTxid: ctx.fundingTxid,
						blockHash: ctx.blockHash,
						blockHeight: ctx.blockHeight,
						direction: ctx.direction,
						attempt: Buffer.isBuffer(ctx.attempt)
							? ctx.attempt.toString('hex')
							: ctx.attempt
					}).to.deep.equal({
						channelId: r.p.id,
						finalDigest: r.digest,
						fundingTxid: r.cand,
						blockHash: r.chain.hashAt(r.height),
						blockHeight: r.height,
						direction: DIRECTION[kind],
						attempt: attempts[i]
					});
					expect(confirmedRows(r, i)).to.deep.equal([
						{
							digest: r.digest,
							txid: r.cand,
							blockHash: r.chain.hashAt(r.height)
						}
					]);
					expect(releasedEntry(r.p.managers[i], r.p.id), 'entry gone').to.equal(
						undefined
					);
					expect(quietOf(r, i), 'quiet ends').to.equal(false);
					expect(refusesClose(r.p.managers[i], r.p.id)).to.equal(undefined);
				}
				expect(
					atCall,
					'the close and the record precede each confirm'
				).to.deep.equal(
					atCall.map((c) => ({ ...c, closed: true, adopted: true }))
				);
			});

			it('B2. the confirmation needs the closed record (v2.1 item 12): with the close refused, no confirm is asked and the writer refuses "Asset conversion attempt record is still open"', async () => {
				const r = await lockRun(s, kind);
				const i = r.K;
				failClose(r, i);
				await lockBoth(r, r.G);
				expect(adopted(r, i)).to.equal(true);
				expect(attemptState(r, i).count % 2, 'still open').to.equal(1);
				expect(callsOf(r, i, 'confirmConversionFunding')).to.deep.equal([]);
				expect(confirmedRows(r, i)).to.deep.equal([]);
				expect(
					outcome(() =>
						confirmWrite(r, i)(
							r.p.id,
							r.digest,
							r.cand,
							r.chain.hashAt(r.height)
						)
					)
				).to.equal('throws: ' + LOCK_TEXTS.attemptOpen);
				expect(quietOf(r, i)).to.equal(true);
			});

			it('B3. a confirm that throws writes nothing, is reported once per channel and text, keeps the channel quiet, and is retried at the next observation (4.3)', async () => {
				const r = await lockRun(s, kind);
				const i = r.G;
				r.p.hosts[i].lockConfirm = (): never => {
					throw new Error('host busy');
				};
				await lockBoth(r, r.K);
				await lockSide(r, i);
				expect(callsOf(r, i, 'confirmConversionFunding').length).to.be.at.least(
					2
				);
				expect(confirmedRows(r, i)).to.deep.equal([]);
				expect(reportsOf(r, i, LOCK_TEXTS.confirmFailed)).to.deep.equal([
					LOCK_TEXTS.confirmFailed + 'host busy'
				]);
				expect(quietOf(r, i)).to.equal(true);
				r.p.hosts[i].lockConfirm = (): undefined => undefined;
				await lockSide(r, i);
				expect(confirmedRows(r, i)).to.have.length(1);
				expect(quietOf(r, i)).to.equal(false);
			});

			it('B3. a confirm that throws is retried after a restart (4.3, 6.2)', async () => {
				const r = await lockRun(s, kind);
				const i = r.K;
				r.p.hosts[i].lockConfirm = (): never => {
					throw new Error('host down');
				};
				await lockBoth(r, r.G);
				expect(confirmedRows(r, i)).to.deep.equal([]);
				r.p.hosts[i].lockConfirm = (): undefined => undefined;
				await r.p.restart(i);
				await settleLong(r.p);
				expect(quietOf(r, i), 'quiet after the restart').to.equal(
					confirmedRows(r, i).length === 0
				);
				await lockSide(r, i);
				expect(confirmedRows(r, i)).to.have.length(1);
				expect(quietOf(r, i)).to.equal(false);
			});

			it('B3b (gap pin). after a restart with the record on disk, a verify that refuses is not asked and the confirmation lands (v2.1 item 7)', async () => {
				const r = await lockRun(s, kind);
				const i = r.K;
				r.p.hosts[i].lockConfirm = (): never => {
					throw new Error('host down');
				};
				await lockBoth(r, r.G);
				expect(adopted(r, i)).to.equal(true);
				expect(confirmedRows(r, i)).to.deep.equal([]);
				await r.p.restart(i);
				await settleLong(r.p);
				r.p.hosts[i].lockVerify = (): never => {
					throw new Error('the funding output is spent');
				};
				r.p.hosts[i].lockConfirm = (): undefined => undefined;
				const verifies = callsOf(r, i, 'verifyConversionFunding').length;
				await lockSide(r, i);
				expect(confirmedRows(r, i), 'confirmed').to.have.length(1);
				expect(
					callsOf(r, i, 'verifyConversionFunding').length,
					'no verify after the record'
				).to.equal(verifies);
			});

			for (const point of [
				'the record',
				'the close',
				'the confirmation'
			] as const)
				it(`B4. a crash after ${point} comes back with its entry as needed and finishes the remaining steps (6.2, M1, v2.1 item 11)`, async () => {
					const r = await lockRun(s, kind);
					const i = r.G;
					if (point === 'the record') failClose(r, i);
					if (point === 'the close')
						r.p.hosts[i].lockConfirm = (): Promise<void> => never();
					await lockBoth(r, r.K);
					expect(adopted(r, i), 'adopted before the crash').to.equal(true);
					const told = callsOf(r, i, 'abandonConversion').length;
					r.p.crash(i, { reopen: true });
					await r.p.reconnect();
					await settleLong(r.p);
					if (point === 'the confirmation') {
						expect(releasedEntry(r.p.managers[i], r.p.id)).to.equal(undefined);
						expect(quietOf(r, i)).to.equal(false);
						expect(callsOf(r, i, 'confirmConversionFunding')).to.have.length(1);
						expect(confirmedRows(r, i)).to.have.length(1);
						return;
					}
					expect(
						releasedEntry(r.p.managers[i], r.p.id),
						'registered from the conversion rows'
					).to.not.equal(undefined);
					if (point === 'the record') {
						// 6.1 (N7): the startup actions watch the candidate once; the
						// released entry's watch is the record's (v2.4 item 4, D7).
						const mark = r.p.watches[i].length;
						r.p.managers[i].restoreFinalOpeningBroadcasts();
						expect(
							r.p.watches[i].slice(mark).filter((w) => w.txid === r.cand),
							'one watch of the candidate'
						).to.have.length(1);
					}
					if (point === 'the record') {
						// The sweep closes the open record as adopted, never with RESTART.
						const a = attemptState(r, i);
						expect(a.count % 2, 'closed by the sweep').to.equal(0);
						expect(a.last?.reason).to.equal(LOCK_TEXTS.adoptedReason);
					}
					expect(
						callsOf(r, i, 'abandonConversion').length,
						'no host told'
					).to.equal(told);
					r.p.hosts[i].lockConfirm = (): undefined => undefined;
					if (confirmedRows(r, i).length === 0) {
						expect(quietOf(r, i), 'quiet until confirmed').to.equal(true);
						await lockSide(r, i);
					}
					expect(attemptState(r, i).count % 2).to.equal(0);
					expect(confirmedRows(r, i)).to.have.length(1);
					expect(quietOf(r, i)).to.equal(false);
					expect(releasedEntry(r.p.managers[i], r.p.id)).to.equal(undefined);
				});

			for (const id of ['the same id', 'a fresh id'] as const)
				it(`B5. the told pass narrows at the record (${id}): an untold drop under another id is told with RESTART after the confirmation, the released id stays held (4.4)`, async () => {
					const p = await fundingPair(s, kind, { fundingSigner: 'decline' });
					const G = giverSide(p);
					p.hosts[G].abandon = (): unknown =>
						Promise.reject(new Error('host unavailable'));
					const mark = p.link.sent.length;
					await startFunding(p, 0);
					const dropAttempt = (
						eventOf(p.stores[G], p.id, 'conversion-dropped') as {
							attempt?: string;
						}
					).attempt;
					if (id === 'the same id') {
						nonceSeam(p.managers[0]).next(sentTerms(p, 0, mark).nonce);
						for (const i of [0, 1] as const)
							wrapAttemptRecorded(p.stores[i], (): boolean => false);
					}
					p.hosts[G].abandon = (): unknown => undefined;
					p.hosts[0].fundingSigner = 'sign';
					p.hosts[1].fundingSigner = 'sign';
					await startFunding(p, 0);
					for (const i of [0, 1] as const)
						expect(kindsOf(p, i), 'side ' + i + ' released').to.include(
							'conversion-released'
						);
					const records = attemptEvents(p.stores[G], p.id).filter(
						(e) => e.kind === 'conversion-attempt'
					) as unknown as { attempt: string }[];
					if (id === 'the same id')
						expect(
							records.at(-1)!.attempt,
							'the retry carries the first id'
						).to.equal(dropAttempt);
					else expect(records.at(-1)!.attempt).to.not.equal(dropAttempt);
					const r = await lockRunOf(p);
					const before = callsOf(r, G, 'abandonConversion').length;
					await lockBoth(r, r.K);
					await settleLong(p);
					expect(confirmedRows(r, G)).to.have.length(1);
					const told = callsOf(r, G, 'abandonConversion').slice(before);
					if (id === 'the same id') {
						expect(told, 'the released id stays held').to.deep.equal([]);
						expect(kindsOf(p, G)).to.not.include('conversion-told');
					} else {
						expect(told.map((c) => c.args[1])).to.deep.equal([
							FUNDING_REUSED.restart
						]);
						expect(kindsOf(p, G)).to.include('conversion-told');
					}
				});

			it("B1b (review pin). the confirmation clears the released entry's giver reply timer (4.1, N1)", async () => {
				const r = await lockRun(s, kind);
				const i = r.G;
				const confirm = deferred();
				r.p.hosts[i].lockConfirm = (): Promise<void> => confirm.promise;
				await lockBoth(r, r.K);
				expect(adopted(r, i)).to.equal(true);
				const e = releasedEntry(r.p.managers[i], r.p.id) as unknown as {
					timer?: ReturnType<typeof setTimeout>;
				};
				let fired = false;
				// A reply timer still armed, as at a giver whose taker never answered.
				e.timer = setTimeout((): void => {
					fired = true;
				}, 200);
				confirm.resolve();
				await settleLong(r.p);
				expect(confirmedRows(r, i)).to.have.length(1);
				await new Promise((done) => setTimeout(done, 300));
				expect(fired, 'the timer was cleared').to.equal(false);
			});

			it('B2b (review pin). an odd attempt count whose open record reads nothing is reported with the close refusal, and no confirm is asked (v2.4 item 7)', async () => {
				const r = await lockRun(s, kind);
				const i = r.G;
				expect(await lockSide(r, r.K)).to.equal('ok');
				const store = r.p.stores[i] as unknown as Record<string, unknown>;
				const original = store.openConversionAttempt;
				store.openConversionAttempt = (): null => null;
				try {
					await lockSide(r, i);
					expect(adopted(r, i), 'adopted').to.equal(true);
					expect(attemptState(r, i).count % 2, 'still open').to.equal(1);
					expect(callsOf(r, i, 'confirmConversionFunding')).to.deep.equal([]);
					expect(reportsOf(r, i, LOCK_TEXTS.notAdoptedAttempt)).to.deep.equal([
						LOCK_TEXTS.notAdoptedAttempt
					]);
				} finally {
					store.openConversionAttempt = original;
				}
			});

			it('B5b (review pin). when the released attempts cannot be read the told pass holds every drop (4.4)', async () => {
				const p = await fundingPair(s, kind, { fundingSigner: 'decline' });
				const G = giverSide(p);
				p.hosts[G].abandon = (): unknown =>
					Promise.reject(new Error('host unavailable'));
				await startFunding(p, 0);
				p.hosts[G].abandon = (): unknown => undefined;
				p.hosts[0].fundingSigner = 'sign';
				p.hosts[1].fundingSigner = 'sign';
				await startFunding(p, 0);
				const r = await lockRunOf(p);
				const store = p.stores[G] as unknown as Record<string, unknown>;
				store.releasedConversionAttempts = (): never => {
					throw new Error('planted unreadable scope');
				};
				const before = callsOf(r, G, 'abandonConversion').length;
				await lockBoth(r, r.K);
				await settleLong(p);
				expect(confirmedRows(r, G)).to.have.length(1);
				expect(
					callsOf(r, G, 'abandonConversion').slice(before),
					'every drop held'
				).to.deep.equal([]);
				expect(kindsOf(p, G)).to.not.include('conversion-told');
			});

			it("B6. splice:complete is emitted once per side at the confirmation, after the entry is deleted and the depth is set, and composite-splice-engine's handler ignores it (4.5, v2.1 item 8)", async () => {
				const r = await lockRun(s, kind);
				const seen: {
					side: number;
					txid?: string;
					entry: boolean;
					depth: boolean;
				}[] = [];
				for (const i of [0, 1] as const)
					r.p.managers[i].on('splice:complete', (id: Buffer, txid?: Buffer) => {
						if (id.toString('hex') !== r.p.id) return;
						seen.push({
							side: i,
							...(txid && {
								txid: Buffer.from(txid).reverse().toString('hex')
							}),
							entry: releasedEntry(r.p.managers[i], r.p.id) !== undefined,
							depth: hasDepth(r, i)
						});
					});
				const engineCalls: string[] = [];
				const record = (name: string) => (): void => {
					engineCalls.push(name);
				};
				const engine = new CompositeSpliceEngine({
					channelManager: r.p.managers[0],
					recordsSupported: () => true,
					loadAllRecords: () => [],
					withMutations: record('withMutations'),
					fundingTxHex: async () => null,
					peerSupportsSplicing: () => true,
					peerSupportsCompositeSpliceInputs: () => true,
					resolveDestination: (b?: Buffer) => b ?? Buffer.alloc(0),
					currentHeight: () => r.chain.tipHeight,
					deleteRecord: record('deleteRecord'),
					emitStage: record('emitStage'),
					emitError: record('emitError'),
					log: record('log'),
					now: () => Date.now()
				} as never);
				engine.attach();
				await lockBoth(r, r.G);
				engine.detach();
				expect(seen.sort((a, b) => a.side - b.side)).to.deep.equal([
					{ side: 0, txid: r.cand, entry: false, depth: true },
					{ side: 1, txid: r.cand, entry: false, depth: true }
				]);
				expect(engineCalls, 'the engine did nothing').to.deep.equal([]);
			});

			it('B7. a reorganisation after the record and before the confirmation writes reconcile, sends and adopts nothing more, reports once, and again after a restart; the channel stays quiet (2.6, M3)', async () => {
				const r = await lockRun(s, kind);
				const i = r.G;
				r.p.hosts[i].lockConfirm = (): Promise<void> => never();
				await lockBoth(r, r.K);
				expect(adopted(r, i)).to.equal(true);
				r.chain.remine(r.height);
				const mark = r.p.link.sent.length;
				await lockSide(r, i);
				await lockSide(r, i);
				expect(lockKinds(r, i).at(-1)).to.equal('reconcile');
				expect(reportsOf(r, i, LOCK_TEXTS.leftChain)).to.deep.equal([
					LOCK_TEXTS.leftChain
				]);
				expect(
					r.p.link.sent
						.slice(mark)
						.filter((m) => m.from === i && m.name === 'SPLICE_LOCKED')
				).to.deep.equal([]);
				expect(quietOf(r, i)).to.equal(true);
				await r.p.restart(i);
				await settleLong(r.p);
				await lockSide(r, i);
				expect(
					reportsOf(r, i, LOCK_TEXTS.leftChain),
					'again after a restart'
				).to.have.length(2);
				expect(quietOf(r, i)).to.equal(true);
				expect(confirmedRows(r, i)).to.deep.equal([]);
				expect(lockKinds(r, other(i))).to.not.include('reconcile');
			});

			it('B8. a reorganisation after the confirmation is seen only as lost depth: updates stop, with no reconcile and no report, before and after a restart (v2.1 item 6)', async () => {
				const r = await lockRun(s, kind);
				const i = r.K;
				await adoptBoth(r);
				const rows = lockKinds(r, i);
				dropCandidate(r, i);
				await settleLong(r.p);
				expect(hasDepth(r, i), 'depth lost').to.equal(false);
				expect(r.p.ready(i), 'updates stop').to.equal(false);
				expect(lockKinds(r, i)).to.deep.equal(rows);
				expect(reportsOf(r, i, LOCK_TEXTS.leftChain)).to.deep.equal([]);
				await r.p.restart(i);
				await settleLong(r.p);
				expect(reportsOf(r, i, LOCK_TEXTS.leftChain)).to.deep.equal([]);
				expect(lockKinds(r, i)).to.deep.equal(rows);
			});

			it('B9. a funded candidate is rebroadcast at each start until its confirmation, and nothing after it (6.3)', async () => {
				const r = await lockRun(s, kind);
				const count = (): number[] =>
					[0, 1].map((j) => broadcastsOf(r.p, j as 0 | 1, r.cand).length);
				// A start: the manager is built again and the node's startup
				// actions run (restoreFinalOpeningBroadcasts), as R4 does.
				const start = async (): Promise<void> => {
					for (const j of [0, 1] as const) {
						await r.p.restart(j);
						r.p.managers[j].restoreFinalOpeningBroadcasts();
					}
					await settleLong(r.p);
				};
				let before = count();
				await start();
				expect(
					count().some((n, j) => n > before[j]),
					'rebroadcast before the confirmation (as at 1b3bde84)'
				).to.equal(true);
				await adoptBoth(r);
				before = count();
				await start();
				expect(count(), 'nothing after the confirmation').to.deep.equal(before);
			});
		});
	}
});
