/**
 * #2151 Step 5a, contract sections 2 and 8 (with amendment v2.1): the lock
 * of a released conversion candidate. Each case runs on the plain parent
 * (a conversion to an asset) and on the asset parent (a conversion to
 * bitcoin). L8 to L11, L13 and L14 (L1 to L7 and L12 are in
 * asset-conversion-lock-1.test.ts).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { Transaction } from 'bitcoinjs-lib';
import {
	ChainWatcher,
	computeScriptHash
} from '../../src/lightning/chain/chain-watcher';
import { never } from './helpers/conversion-managers';
import type { IAssetSpliceAnchor } from '../../src/lightning/channel/asset-splice-lock';
import {
	candidateTx,
	closeOf,
	exitOn,
	TwoExitBackend,
	watchCandidateOutput
} from './helpers/conversion-two-exits';
import { typed } from './helpers/channel-type-record';
import {
	callsOf,
	deferred,
	storeMethod,
	DIRECTION,
	hasConversionLock,
	LOCK_TEXTS,
	lockKinds,
	lockRows,
	lockRun,
	lockSide,
	observeOf,
	PAIR_HEIGHT,
	PAIRS,
	reportsOf,
	settleLong
} from './helpers/conversion-lock';

/** Settle the event loop `n` times. */
const tick = async (n = 40): Promise<void> => {
	for (let k = 0; k < n; k++) await new Promise((done) => setImmediate(done));
};
/** Whether `p` settles within `ms`. */
const within = (p: Promise<unknown>, ms: number): Promise<boolean> =>
	Promise.race([
		p.then(
			(): boolean => true,
			(): boolean => true
		),
		new Promise<boolean>((done) => setTimeout(() => done(false), ms))
	]);

describe('Asset conversion lock 2 (#2151 Step 5a, sections 2 and 8)', function () {
	this.timeout(180000);
	const s = scratch('conversion-lock-2-');
	after(() => s.release());

	/**
	 * Side i's real chain watcher over the run's headers, the candidate
	 * confirmed at the run's height, and the peer's exit on the candidate
	 * as a later block can show it (v2.4 item 1).
	 */
	async function candidateWatch(
		r: Awaited<ReturnType<typeof lockRun>>,
		i: 0 | 1
	): Promise<{
		watcher: ChainWatcher;
		register: () => Promise<void>;
		closeOnCandidate: () => Promise<string>;
	}> {
		const backend = new TwoExitBackend().withHeaders(r.chain);
		const watcher = new ChainWatcher({
			backend,
			channelManager: r.p.managers[i],
			missingDebounceMs: 0
		} as never);
		watcher.on('error', (): undefined => undefined);
		await watcher.start();
		const tx = candidateTx(r);
		const out = tx.outs[r.candIndex];
		const sh = computeScriptHash(Buffer.from(out.script));
		backend.setTransaction(tx);
		backend.setHistory(sh, [{ txid: r.cand, height: r.height }]);
		backend.coins.set(sh, [
			{
				txid: r.cand,
				outputIndex: r.candIndex,
				valueSat: out.value,
				height: r.height
			}
		]);
		backend.newBlock(r.chain.tipHeight);
		return {
			watcher,
			register: (): Promise<void> =>
				watcher.watchFinalFundingOutput(
					r.p.channelId,
					r.cand,
					r.candIndex,
					1,
					Buffer.from(out.script),
					out.value,
					true
				),
			closeOnCandidate: async (): Promise<string> => {
				const exit = Transaction.fromBuffer(
					exitOn(r, (1 - i) as 0 | 1, r.cand)
				);
				backend.setTransaction(exit);
				backend.coins.set(sh, []);
				backend.setHistory(sh, [
					{ txid: r.cand, height: r.height },
					{ txid: exit.getId(), height: r.chain.tipHeight + 1 }
				]);
				backend.newBlock(r.chain.tipHeight + 1);
				await tick(200);
				return exit.getId();
			}
		};
	}

	for (const kind of PAIRS) {
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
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
		it(`Z3 (${kind}, review pin). a close of the candidate before the record is seen by its watch while our host verify is out (v2.4 item 1)`, async () => {
			const r = await lockRun(s, kind);
			const i = r.K;
			const gate = deferred();
			r.p.hosts[i].lockVerify = (): Promise<void> => gate.promise;
			const w = await candidateWatch(r, i);
			void w.register();
			for (let k = 0; k < 50; k++) {
				if (callsOf(r, i, 'verifyConversionFunding').length) break;
				await tick(10);
			}
			expect(
				callsOf(r, i, 'verifyConversionFunding').length,
				'verify asked'
			).to.equal(1);
			const exit = await w.closeOnCandidate();
			const seen = closeOf(r.p.managers[i], r.p.id)?.txid;
			gate.resolve();
			await tick(200);
			const later = closeOf(r.p.managers[i], r.p.id)?.txid;
			w.watcher.stop();
			expect(
				[seen, later],
				'the close while the verify is out, then after it'
			).to.deep.equal([exit, exit]);
		});

		it(`Z3b (${kind}, review pin). a verify that never answers stalls no watch: the registration returns, another channel's watch registers, and a close on the candidate is seen (v2.4 item 1)`, async () => {
			const r = await lockRun(s, kind);
			const i = r.K;
			r.p.hosts[i].lockVerify = (): Promise<void> => never();
			const w = await candidateWatch(r, i);
			expect(
				await within(w.register(), 10000),
				"the candidate's registration returns"
			).to.equal(true);
			await tick(40);
			expect(
				callsOf(r, i, 'verifyConversionFunding').length,
				'verify asked'
			).to.equal(1);
			const tx = candidateTx(r);
			const out = tx.outs[r.candIndex];
			expect(
				await within(
					w.watcher.watchFinalFundingOutput(
						Buffer.alloc(32, 0x11),
						r.cand,
						r.candIndex,
						1,
						Buffer.from(out.script),
						out.value,
						true
					),
					10000
				),
				"another channel's watch registers"
			).to.equal(true);
			const exit = await w.closeOnCandidate();
			expect(
				closeOf(r.p.managers[i], r.p.id)?.txid,
				'the close is seen'
			).to.equal(exit);
			w.watcher.stop();
		});

		it(`L15 (${kind}, recheck pin). checks while our verify is out leave one pending observation, which runs with the newest arguments (v2.5 item 2)`, async () => {
			const r = await lockRun(s, kind);
			const i = r.G;
			const gate = deferred();
			r.p.hosts[i].lockVerify = (): Promise<void> => gate.promise;
			const observe = observeOf(r.p.managers[i]);
			r.p.managers[i].handleNewBlock(r.chain.tipHeight);
			const proved = [0, 0, 0, 0];
			const prover =
				(k: number) =>
				(h: number): Promise<IAssetSpliceAnchor> => {
					proved[k]++;
					return r.chain.prove(r.cand, h);
				};
			const fresh = (): boolean => true;
			const first = observe(r.p.id, r.cand, r.height, prover(0), fresh);
			for (let k = 0; k < 50; k++) {
				if (callsOf(r, i, 'verifyConversionFunding').length) break;
				await tick(10);
			}
			expect(
				callsOf(r, i, 'verifyConversionFunding').length,
				'verify out'
			).to.equal(1);
			const later = [1, 2, 3].map(
				(k): Promise<void> =>
					observe(r.p.id, r.cand, r.height, prover(k), fresh)
			);
			gate.resolve();
			await Promise.all([first, ...later]);
			await settleLong(r.p);
			expect(proved, 'the first, then only the newest').to.deep.equal([
				1, 0, 0, 1
			]);
			expect(lockKinds(r, i)).to.deep.equal(['local']);
		});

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
});
