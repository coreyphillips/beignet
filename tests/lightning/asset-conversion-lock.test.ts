/**
 * #2151 Step 5a, contract sections 2 and 8 (with amendment v2.1): the lock
 * of a released conversion candidate. Each case runs on the plain parent
 * (a conversion to an asset) and on the asset parent (a conversion to
 * bitcoin). L1 to L12; the cases named "(pin)" are green on the base.
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { completeRecoveryHost } from './helpers/asset-conversion-node';
import { completeAssetConversionHost } from './helpers/conversion-modules';
import { MessageType } from './helpers/conversion-funding';
import {
	candidateConfirmed,
	exitOn,
	forceExit,
	hasDepth,
	HeaderChain,
	parentOutpoint,
	plantR5,
	spent,
	watchCandidateOutput
} from './helpers/conversion-two-exits';
import { Transaction } from 'bitcoinjs-lib';
import { typed } from './helpers/channel-type-record';
import {
	callsOf,
	ctxOf,
	deferred,
	storeMethod,
	DIRECTION,
	hasConversionLock,
	LOCK_TEXTS,
	lockKinds,
	lockRows,
	lockRun,
	lockSide,
	lockedSent,
	openAttempt,
	PAIR_HEIGHT,
	PAIRS,
	reportsOf,
	settleLong,
	spliceLockedFor,
	warnings,
	type ILockRun
} from './helpers/conversion-lock';

describe('Asset conversion lock (#2151 Step 5a, sections 2 and 8)', function () {
	this.timeout(180000);
	const s = scratch('conversion-lock-');
	after(() => s.release());

	const other = (i: 0 | 1): 0 | 1 => (1 - i) as 0 | 1;
	const lockErrors = (r: ILockRun, i: 0 | 1): string[] =>
		r.p.errors[i].filter((e) =>
			Object.values(LOCK_TEXTS).some((t) => e.startsWith(t))
		);

	for (const kind of PAIRS) {
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it(`L1 (pin). a mempool candidate on a parent below lockDepth keeps the parent's depth through the watcher at the opening's depth (2.3)`, async () => {
				const r = await lockRun(s, kind);
				const tip = r.chain.tipHeight;
				const w = await watchCandidateOutput(r, r.K, 0, {
					parentHeight: tip - 1
				});
				r.p.managers[r.K].forgetFinalFundingConfirmation(
					r.p.channelId,
					r.parent
				);
				expect(hasDepth(r, r.K), 'held for the mempool candidate').to.equal(
					true
				);
				w.stop();
			});

			it('L1. the watcher locks nothing below lockDepth, locks at lockDepth, and the depth never flaps through adoption (2.3, 5.5)', async () => {
				const r = await lockRun(s, kind);
				const i = r.K;
				const depth: boolean[] = [];
				const t = (
					r.p.managers[i] as unknown as {
						finalTransport: Record<string, unknown>;
					}
				).finalTransport;
				for (const name of ['fundingDepth', 'assetFundingSpendable']) {
					const original = t[name] as
						| ((id: string, d: boolean) => unknown)
						| undefined;
					if (typeof original !== 'function') continue;
					t[name] = (id: string, d: boolean): unknown => {
						if (id === r.p.id) depth.push(d);
						return original.call(t, id, d);
					};
				}
				// One confirmation: the lock waits.
				const one = new HeaderChain();
				one.include(r.cand, r.height, r.height);
				const early = await watchCandidateOutput(r, i, r.height, {
					chain: one
				});
				expect(
					hasConversionLock(r.p.managers[i], r.p.id, r.cand),
					'the candidate has a lock entry'
				).to.equal(true);
				expect(lockKinds(r, i), 'below lockDepth').to.deep.equal([]);
				early.stop();
				// At lockDepth through the watcher: our lock.
				const mark = r.p.link.sent.length;
				const w = await watchCandidateOutput(r, i, r.height, {
					chain: r.chain
				});
				await settleLong(r.p);
				expect(lockKinds(r, i), 'at lockDepth').to.deep.equal(['local']);
				expect(lockedSent(r, i, mark), 'our splice_locked').to.deep.equal([
					r.cand
				]);
				expect(hasDepth(r, i), 'depth before adoption').to.equal(true);
				// The peer locks; both adopt and confirm.
				expect(await lockSide(r, other(i))).to.equal('ok');
				await settleLong(r.p);
				expect(lockKinds(r, i)).to.deep.equal(['local', 'peer']);
				expect(hasDepth(r, i), 'depth after the confirmation').to.equal(true);
				expect(
					depth.filter((d) => !d),
					'no depth flap'
				).to.deep.equal([]);
				w.stop();
			});

			for (const first of ['giver', 'taker'] as const)
				it(`L2. verify, then lock: the ${first} verifies once at lockDepth, writes local with the block and height, then sends one splice_locked (2.4)`, async () => {
					const r = await lockRun(s, kind);
					const i = first === 'giver' ? r.G : r.K;
					const attempt = openAttempt(r, i);
					const atSend: string[][] = [];
					r.p.link.taps.push((m) => {
						if (m.from === i && m.type === MessageType.SPLICE_LOCKED)
							atSend.push(lockKinds(r, i));
					});
					const mark = r.p.link.sent.length;
					expect(await lockSide(r, i)).to.equal('ok');
					const verify = callsOf(r, i, 'verifyConversionFunding');
					expect(verify, 'one verify').to.have.length(1);
					const ctx = ctxOf(verify[0]);
					expect({
						channelId: ctx.channelId,
						finalDigest: ctx.finalDigest,
						fundingTxid: ctx.fundingTxid,
						fundingOutputIndex: ctx.fundingOutputIndex,
						blockHash: ctx.blockHash,
						blockHeight: ctx.blockHeight,
						peer: ctx.peer,
						direction: ctx.direction,
						attempt: Buffer.isBuffer(ctx.attempt)
							? ctx.attempt.toString('hex')
							: ctx.attempt
					}).to.deep.equal({
						channelId: r.p.id,
						finalDigest: r.digest,
						fundingTxid: r.cand,
						fundingOutputIndex: r.candIndex,
						blockHash: r.chain.hashAt(r.height),
						blockHeight: r.height,
						peer: r.p.nodeIds[other(i)],
						direction: DIRECTION[kind],
						attempt
					});
					expect(lockRows(r, i)).to.deep.equal([
						{
							kind: 'local',
							blockHash: r.chain.hashAt(r.height),
							blockHeight: r.height,
							txid: r.cand
						}
					]);
					const terms = (
						r.p.stores[i] as unknown as {
							finalJournal(): {
								read(
									s: string,
									id: string
								): { records: { kind: string; event?: { terms?: unknown } }[] };
							};
						}
					)
						.finalJournal()
						.read('conversion', r.p.id)
						.records.find((e) => e.kind === 'conversion-lock')?.event?.terms;
					expect(terms, 'the lock terms').to.deep.equal({
						channelId: r.p.id,
						txid: r.cand,
						outputIndex: r.candIndex,
						finalDigest: r.digest,
						minimumDepth: r.depth
					});
					expect(lockedSent(r, i, mark), 'one splice_locked').to.deep.equal([
						r.cand
					]);
					expect(atSend, 'local on disk at the send').to.deep.equal([
						['local']
					]);
					// The peer wrote its peer event, and nothing else.
					expect(lockKinds(r, other(i))).to.deep.equal(['peer']);
					// A second observation of the same block sends nothing more.
					expect(await lockSide(r, i)).to.equal('ok');
					expect(lockedSent(r, i, mark)).to.deep.equal([r.cand]);
					expect(lockKinds(r, i)).to.deep.equal(['local']);
				});

			it('L3. a verify throw writes nothing, sends nothing and is reported once per channel and text; the next observation locks (2.4)', async () => {
				const r = await lockRun(s, kind);
				const i = r.K;
				r.p.hosts[i].lockVerify = (): never => {
					throw new Error('proofs missing');
				};
				const mark = r.p.link.sent.length;
				expect(await lockSide(r, i)).to.equal('ok');
				expect(await lockSide(r, i)).to.equal('ok');
				expect(callsOf(r, i, 'verifyConversionFunding')).to.have.length(2);
				expect(lockKinds(r, i)).to.deep.equal([]);
				expect(lockedSent(r, i, mark)).to.deep.equal([]);
				expect(reportsOf(r, i, LOCK_TEXTS.verifyFailed)).to.deep.equal([
					LOCK_TEXTS.verifyFailed + 'proofs missing'
				]);
				r.p.hosts[i].lockVerify = (): undefined => undefined;
				expect(await lockSide(r, i)).to.equal('ok');
				expect(lockKinds(r, i)).to.deep.equal(['local']);
				expect(lockedSent(r, i, mark)).to.deep.equal([r.cand]);
			});

			it('L4. no lock while exited or closed before the record: a requested exit and a confirmed parent close stop before the lock with nothing written or reported (2.4, S8)', async () => {
				const r = await lockRun(s, kind);
				// A requested exit at the taker.
				candidateConfirmed(r, r.K, r.height);
				expect(forceExit(r, r.K).ok, 'the exit is requested').to.equal(true);
				expect(await lockSide(r, r.K)).to.equal('ok');
				expect(lockKinds(r, r.K), 'exited').to.deep.equal([]);
				expect(
					callsOf(r, r.K, 'verifyConversionFunding'),
					'exited'
				).to.deep.equal([]);
				expect(lockErrors(r, r.K)).to.deep.equal([]);
				// A confirmed close of the parent at the giver.
				const close = Transaction.fromBuffer(exitOn(r, r.K, r.parent));
				spent(r, r.G, close, r.height, parentOutpoint(r));
				expect(await lockSide(r, r.G)).to.equal('ok');
				expect(lockKinds(r, r.G), 'closed').to.deep.equal([]);
				expect(
					callsOf(r, r.G, 'verifyConversionFunding'),
					'closed'
				).to.deep.equal([]);
				expect(lockErrors(r, r.G)).to.deep.equal([]);
			});

			it('L4. a mempool-only close of the parent that the confirmed candidate supersedes does not stop the lock (2.4, parentCloseSuperseded)', async () => {
				const r = await lockRun(s, kind);
				const close = Transaction.fromBuffer(exitOn(r, r.K, r.parent));
				spent(r, r.G, close, 0, parentOutpoint(r));
				candidateConfirmed(r, r.G, r.height);
				expect(await lockSide(r, r.G)).to.equal('ok');
				expect(lockKinds(r, r.G)).to.deep.equal(['local']);
			});

			for (const first of ['giver', 'taker'] as const)
				it(`L5. the peer's lock before ours and after it: the ${first} locks first, each side writes peer once, and the second lock adopts (2.5)`, async () => {
					const r = await lockRun(s, kind);
					const a = first === 'giver' ? r.G : r.K;
					const b = other(a);
					expect(await lockSide(r, a)).to.equal('ok');
					expect(lockKinds(r, a), 'first: ours').to.deep.equal(['local']);
					expect(lockKinds(r, b), 'second: the peer before ours').to.deep.equal(
						['peer']
					);
					expect(await lockSide(r, b)).to.equal('ok');
					expect(lockKinds(r, b)).to.deep.equal(['peer', 'local']);
					expect(lockKinds(r, a), 'first: the peer after ours').to.deep.equal([
						'local',
						'peer'
					]);
					for (const i of [a, b])
						expect(
							callsOf(r, i, 'verifyConversionFunding'),
							'one verify at ' + i
						).to.have.length(1);
					expect(warnings(r, a)).to.deep.equal([]);
					expect(warnings(r, b)).to.deep.equal([]);
				});

			it('L6. silent drops: a splice_locked naming the parent or another txid writes nothing, warns nothing and keeps the connection; one naming the candidate is taken (2.5)', async () => {
				const r = await lockRun(s, kind);
				const mark = r.p.link.sent.length;
				const recycled = r.p.recycled[r.G].length;
				for (const txid of [r.parent, '5a'.repeat(32)]) {
					r.p.link.inject(
						r.K,
						MessageType.SPLICE_LOCKED,
						spliceLockedFor(r, txid)
					);
					await r.p.settle();
					expect(lockKinds(r, r.G), txid).to.deep.equal([]);
				}
				expect(warnings(r, r.G, mark)).to.deep.equal([]);
				expect(r.p.recycled[r.G].length).to.equal(recycled);
				expect(r.p.link.connected).to.equal(true);
				r.p.link.inject(
					r.K,
					MessageType.SPLICE_LOCKED,
					spliceLockedFor(r, r.cand)
				);
				await settleLong(r.p);
				expect(lockKinds(r, r.G), 'the candidate is taken').to.deep.equal([
					'peer'
				]);
				expect(warnings(r, r.G, mark)).to.deep.equal([]);
				expect(lockErrors(r, r.G)).to.deep.equal([]);
			});

			it('L6. an unreadable entry drops a splice_locked naming the candidate silently and writes nothing (2.5)', async () => {
				const r = await lockRun(s, kind);
				plantR5(r, r.G);
				const mark = r.p.link.sent.length;
				r.p.link.inject(
					r.K,
					MessageType.SPLICE_LOCKED,
					spliceLockedFor(r, r.cand)
				);
				await settleLong(r.p);
				expect(warnings(r, r.G, mark)).to.deep.equal([]);
				expect(r.p.link.connected).to.equal(true);
				expect(lockRows(r, r.G), 'nothing written').to.deep.equal([]);
				expect(
					hasConversionLock(r.p.managers[r.G], r.p.id, r.cand),
					'no lock over an unreadable scope'
				).to.equal(false);
			});

			it('L7. a duplicate lock in one turn writes peer once, with no warning (2.5)', async () => {
				const r = await lockRun(s, kind);
				const raw = spliceLockedFor(r, r.cand);
				const mark = r.p.link.sent.length;
				r.p.managers[r.G].handleMessage(
					r.p.nodeIds[r.K],
					MessageType.SPLICE_LOCKED,
					raw
				);
				r.p.managers[r.G].handleMessage(
					r.p.nodeIds[r.K],
					MessageType.SPLICE_LOCKED,
					raw
				);
				await settleLong(r.p);
				expect(lockKinds(r, r.G)).to.deep.equal(['peer']);
				expect(warnings(r, r.G, mark)).to.deep.equal([]);
				expect(r.p.link.connected).to.equal(true);
			});

			it('L8. a vanished anchor writes nothing; a re-mined block writes a second local with the new block (N9)', async () => {
				const r = await lockRun(s, kind);
				const i = r.K;
				const gone = await lockRun(s, kind);
				gone.chain.vanish(gone.cand);
				await lockSide(gone, gone.K);
				expect(lockKinds(gone, gone.K), 'vanished').to.deep.equal([]);
				expect(await lockSide(r, i)).to.equal('ok');
				const first = r.chain.hashAt(r.height);
				r.chain.remine(r.height);
				const second = r.chain.hashAt(r.height);
				expect(second).to.not.equal(first);
				expect(await lockSide(r, i)).to.equal('ok');
				expect(lockRows(r, i).map((e) => [e.kind, e.blockHash])).to.deep.equal([
					['local', first],
					['local', second]
				]);
			});

			it('L9. a backend with no inclusion lookup locks nothing and reports once per channel (2.3, N12)', async () => {
				const r = await lockRun(s, kind);
				const i = r.K;
				const w = await watchCandidateOutput(r, i, r.height);
				w.backend.newBlock(PAIR_HEIGHT + 7);
				await w.settle();
				w.backend.newBlock(PAIR_HEIGHT + 8);
				await w.settle();
				await settleLong(r.p);
				expect(lockKinds(r, i)).to.deep.equal([]);
				expect(
					hasConversionLock(r.p.managers[i], r.p.id, r.cand),
					'the entry exists'
				).to.equal(true);
				expect(reportsOf(r, i, LOCK_TEXTS.noInclusion)).to.deep.equal([
					LOCK_TEXTS.noInclusion
				]);
				w.stop();
			});

			it('L10. a candidate deeper than 2,016 headers at its first observation waits: the inclusion error is reported once and nothing is written (2.3, v2.1 item 13)', async () => {
				const r = await lockRun(s, kind, {}, 2020);
				const i = r.G;
				const text = 'Invalid or unsupported asset splice funding height';
				expect(await lockSide(r, i)).to.equal('ok');
				expect(await lockSide(r, i)).to.equal('ok');
				expect(
					hasConversionLock(r.p.managers[i], r.p.id, r.cand),
					'the entry exists'
				).to.equal(true);
				expect(lockKinds(r, i)).to.deep.equal([]);
				expect(callsOf(r, i, 'verifyConversionFunding')).to.deep.equal([]);
				expect(reportsOf(r, i, text)).to.deep.equal([text]);
			});

			it('L11. an anchor for another txid throws "Verified chain transaction differs from asset conversion funding" and writes nothing (2.4)', async () => {
				const r = await lockRun(s, kind);
				const i = r.G;
				const out = await lockSide(r, i, {
					prove: async () => ({
						txid: r.parent,
						blockHash: r.chain.hashAt(r.height),
						confirmations: r.depth
					})
				});
				expect(out).to.equal('throws: ' + LOCK_TEXTS.differs);
				expect(lockKinds(r, i)).to.deep.equal([]);
			});
		});
	}

	for (const kind of PAIRS) {
		it(`L13 (${kind}). an append after the history changed under it is refused with "Asset conversion lock history changed" and writes nothing (2.2)`, async () => {
			const r = await lockRun(s, kind);
			const i = r.G;
			const verify = deferred();
			r.p.hosts[i].lockVerify = (): Promise<void> => verify.promise;
			const observed = lockSide(r, i);
			await settleLong(r.p);
			expect(callsOf(r, i, 'verifyConversionFunding')).to.have.length(1);
			// The peer's event lands while our verify is out.
			const terms = {
				channelId: r.p.id,
				txid: r.cand,
				outputIndex: r.candIndex,
				finalDigest: r.digest,
				minimumDepth: r.depth
			};
			storeMethod<[string, string, unknown], void>(
				r.p.stores[i],
				'recordFinalConversionLock'
			)(r.p.id, r.digest, { kind: 'peer', terms });
			verify.resolve();
			const out = await observed;
			const seen = [out, ...r.p.errors[i]].filter((t) =>
				t.includes(LOCK_TEXTS.historyChanged)
			);
			expect(seen.length, 'refused with the text').to.be.greaterThan(0);
			expect(
				lockKinds(r, i),
				'no local over the changed history'
			).to.deep.equal(['peer']);
		});

		it(`L14 (${kind}). a record naming the candidate with no earlier local and peer makes the lock journal unreadable: "Invalid asset conversion lock journal" (2.2)`, async () => {
			const r = await lockRun(s, kind);
			const i = r.K;
			const input = storeMethod<[string, string], unknown>(
				r.p.stores[i],
				'conversionTypeInput'
			)(r.p.id, r.digest);
			typed(r.p.stores[i]).appendFinalChannelType(
				r.p.id,
				input as never,
				r.p.roots[i]
			);
			const out = await lockSide(r, i);
			const seen = [out, ...r.p.errors[i]].filter((t) =>
				t.includes(LOCK_TEXTS.invalidJournal)
			);
			expect(seen.length, 'read() throws the text').to.be.greaterThan(0);
			expect(lockKinds(r, i)).to.deep.equal([]);
		});
	}

	describe('L12. the gate (section 8)', () => {
		const complete = (host: unknown): boolean =>
			completeAssetConversionHost()(host);
		for (const name of [
			'verifyConversionFunding',
			'confirmConversionFunding'
		] as const) {
			it(`refuses a host without ${name}`, () => {
				const host = completeRecoveryHost() as unknown as Record<
					string,
					unknown
				>;
				expect(complete(host), 'complete with both').to.equal(true);
				delete host[name];
				expect(complete(host)).to.equal(false);
			});
			it(`refuses a host whose ${name} is not a function`, () => {
				const host = completeRecoveryHost() as unknown as Record<
					string,
					unknown
				>;
				expect(complete({ ...host, [name]: {} })).to.equal(false);
			});
		}
	});
});
