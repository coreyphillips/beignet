/**
 * #2151 Step 5a, contract sections 2 and 8 (with amendment v2.1): the lock
 * of a released conversion candidate. Each case runs on the plain parent
 * (a conversion to an asset) and on the asset parent (a conversion to
 * bitcoin). L8 to L11, L13 and L14 (L1 to L7 and L12 are in
 * asset-conversion-lock-1.test.ts).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { watchCandidateOutput } from './helpers/conversion-two-exits';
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
	PAIR_HEIGHT,
	PAIRS,
	reportsOf,
	settleLong
} from './helpers/conversion-lock';

describe('Asset conversion lock 2 (#2151 Step 5a, sections 2 and 8)', function () {
	this.timeout(180000);
	const s = scratch('conversion-lock-2-');
	after(() => s.release());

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
