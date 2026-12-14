/**
 * #2151 Step 4c2, 11.1: the choice of an exit and its observation (1.1 to
 * 1.3, 2.1 and 2.3). E1 and E2, on the three pairs at both roles unless a
 * case says otherwise.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { scratch } from './helpers/channel-type-pairs';
import { never, PAIR_HEIGHT } from './helpers/conversion-managers';
import {
	fundingPair,
	giverSide,
	internalHash,
	kindsOf,
	startFunding,
	THREE_PAIRS
} from './helpers/conversion-funding';
import {
	attempt,
	authorityOf,
	candidateConfirmed,
	candidateInMempool,
	candidateOutpoint,
	choiceOf,
	dropCandidate,
	dropParent,
	EXIT_TEXTS as X,
	exitBroadcasts,
	exitOn,
	exportedExitTexts,
	forceExit,
	nothingObserved,
	parentOutpoint,
	recordedBranch,
	releasedPair,
	report,
	sha256Hex,
	spent,
	type IExitPair
} from './helpers/conversion-two-exits';
import * as bitcoin from 'bitcoinjs-lib';

describe('Asset conversion two exits 1: choice and observation (#2151 Step 4c2, 11.1)', function () {
	this.timeout(180000);
	const s = scratch('conversion-two-exits-1-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	it('the texts of section 9 are exported where section 9 names them', () => {
		expect(exportedExitTexts()).to.deep.equal({ ...X });
	});

	/** Both sides force close; each result and the exits broadcast since `marks`. */
	const closeBoth = (
		x: IExitPair
	): Record<string, { ok: boolean; error?: string; branch?: string }> => {
		const out: Record<
			string,
			{ ok: boolean; error?: string; branch?: string }
		> = {};
		for (const i of [x.G, x.K])
			out[i === x.G ? 'giver' : 'taker'] = forceExit(x, i);
		return out;
	};
	const both = (value: {
		ok: boolean;
		error?: string;
		branch?: string;
	}): Record<string, typeof value> => ({ giver: value, taker: value });

	describe('E1. selectedFinalExit through requestFinalOpeningExit (1.1, 1.2)', () => {
		for (const pair of THREE_PAIRS)
			it(`E1 (${pair.label}). no txid and no choice throws X.exitChoice and records nothing; the parent's txid gives its exit, the candidate's gives its exit; the choice is recorded and read back after a restart`, async () => {
				const x = await releasedPair(s, pair.kind, pair.options);
				for (const i of [x.G, x.K]) {
					const store = x.p.stores[i];
					expect(
						attempt(() => store.requestFinalOpeningExit(x.p.id)),
						'no txid, side ' + i
					).to.equal('throws: ' + X.exitChoice);
					expect(authorityOf(store).exitRequest(x.p.id), 'nothing requested').to
						.not.be.ok;
					const parent = store.requestFinalOpeningExit(
						x.p.id,
						internalHash(x.parent)
					);
					expect(
						parent.equals(exitOn(x, i, x.parent)),
						'the parent exit'
					).to.equal(true);
					expect(choiceOf(x, i)).to.equal(sha256Hex(parent));
					const cand = store.requestFinalOpeningExit(
						x.p.id,
						internalHash(x.cand)
					);
					expect(
						cand.equals(exitOn(x, i, x.cand)),
						'the candidate exit'
					).to.equal(true);
					expect(choiceOf(x, i), 'the choice').to.equal(sha256Hex(cand));
					expect(recordedBranch(x, i)).to.equal('candidate');
				}
				for (const i of [x.G, x.K]) {
					x.p.crash(i, { reopen: true });
					expect(recordedBranch(x, i), 'after a restart ' + i).to.equal(
						'candidate'
					);
					expect(choiceOf(x, i)).to.equal(sha256Hex(exitOn(x, i, x.cand)));
				}
			});

		for (const kind of ['plain', 'asset'] as const)
			it(`E1 (${kind} parent, pin). before release, a retained unreleased candidate: forceClose with nothing observed broadcasts the parent's exit, as on the base (S7)`, async () => {
				const p = await fundingPair(s, kind, {
					fundingSigner: (): unknown => never()
				});
				const G = giverSide(p);
				await startFunding(p, 0);
				expect(kindsOf(p, G), 'retained').to.include('conversion-exits');
				expect(kindsOf(p, G), 'not released').to.not.include(
					'conversion-released'
				);
				const exits = p.stores[G].loadFinalFundingExits(p.id);
				expect(exits, 'the parent exit only').to.have.length(1);
				const m = p.managers[G];
				m.forgetFinalFundingConfirmation(p.channelId);
				m.observeFinalFunding(p.id, p.fundingTxid, undefined, false);
				const mark = p.broadcasts[G].length;
				const r = m.forceClose(p.channelId, Buffer.alloc(22));
				expect(r.ok, String(r.error)).to.equal(true);
				const sent = p.broadcasts[G].slice(mark);
				expect(sent.map((b) => b.toString('hex'))).to.deep.equal([
					exits[0].exit.toString('hex')
				]);
			});
	});

	describe('E2. observedFinalExit through the force close (1.3, 2.1, 2.3)', () => {
		const cases: [
			string,
			(x: IExitPair, i: 0 | 1) => void,
			(x: IExitPair) => Record<string, unknown>
		][] = [
			[
				'the parent only observed gives the parent exit',
				(x: IExitPair, i: 0 | 1): void => {
					report(x, i, x.parent, PAIR_HEIGHT - 10);
				},
				(): Record<string, unknown> => both({ ok: true, branch: 'parent' })
			],
			[
				'the parent stale and the candidate in the mempool with parentAtDepth give the candidate exit (M1)',
				(x: IExitPair, i: 0 | 1): void => {
					report(x, i, x.cand, 0, true);
				},
				(): Record<string, unknown> => both({ ok: true, branch: 'candidate' })
			],
			[
				"the candidate in the mempool with parentAtDepth and the parent's observation dropped give the candidate exit",
				(x: IExitPair, i: 0 | 1): void => candidateInMempool(x, i),
				(): Record<string, unknown> => both({ ok: true, branch: 'candidate' })
			],
			[
				'the candidate confirmed gives the candidate exit',
				(x: IExitPair, i: 0 | 1): void => candidateConfirmed(x, i),
				(): Record<string, unknown> => both({ ok: true, branch: 'candidate' })
			],
			[
				'neither observed gives F.unobservedClose (M1)',
				(x: IExitPair, i: 0 | 1): void => nothingObserved(x, i),
				(): Record<string, unknown> =>
					both({ ok: false, error: X.unobservedClose })
			]
		];
		for (const [what, arrange, expected] of cases)
			for (const pair of THREE_PAIRS)
				it(`E2 (${pair.label}). ${what}`, async () => {
					const x = await releasedPair(s, pair.kind, pair.options);
					const marks = x.p.broadcasts.map((b) => b.length);
					for (const i of [x.G, x.K]) arrange(x, i);
					const out = closeBoth(x);
					expect(out).to.deep.equal(expected(x));
					for (const i of [x.G, x.K]) {
						const want = out[i === x.G ? 'giver' : 'taker'];
						expect(
							exitBroadcasts(x, i, marks[i]),
							'broadcast ' + i
						).to.deep.equal(want.ok ? [want.branch] : []);
						expect(recordedBranch(x, i), 'recorded ' + i).to.equal(
							want.ok ? want.branch : 'none'
						);
					}
				});

		for (const pair of THREE_PAIRS)
			it(`E2 (${pair.label}). the candidate at height 0 without parentAtDepth and the parent dropped gives F.unobservedClose; at height -1 with parentAtDepth it gives the candidate exit (V2-S3)`, async () => {
				const x = await releasedPair(s, pair.kind, pair.options);
				for (const i of [x.G, x.K]) {
					dropParent(x, i);
					report(x, i, x.cand, 0, false);
				}
				expect(closeBoth(x)).to.deep.equal(
					both({ ok: false, error: X.unobservedClose })
				);
				for (const i of [x.G, x.K]) report(x, i, x.cand, -1, true);
				expect(closeBoth(x)).to.deep.equal(
					both({ ok: true, branch: 'candidate' })
				);
			});

		for (const pair of [THREE_PAIRS[0], THREE_PAIRS[2]])
			for (const closed of ['parent', 'candidate'] as const)
				it(`E2 (${pair.label}). a channel the peer closed on the ${closed} gives ok with the exit on the funding the close spends (N5, V2-S1)`, async () => {
					const x = await releasedPair(s, pair.kind, pair.options);
					// Each side's commitment on that funding, reported to the other.
					const peers = [x.G, x.K].map((i) =>
						bitcoin.Transaction.fromBuffer(
							exitOn(x, i, closed === 'parent' ? x.parent : x.cand)
						)
					);
					for (const i of [x.G, x.K]) {
						const theirs = peers[i === x.G ? 1 : 0];
						if (closed === 'parent') {
							dropParent(x, i);
							spent(x, i, theirs, PAIR_HEIGHT + 1, parentOutpoint(x));
						} else {
							candidateConfirmed(x, i);
							dropCandidate(x, i);
							spent(x, i, theirs, PAIR_HEIGHT + 2, candidateOutpoint(x));
						}
					}
					expect(closeBoth(x)).to.deep.equal(
						both({ ok: true, branch: closed })
					);
				});

		it("DR22 (plain at rounds 0). an observed funding that is not the release's parent (an ancestor, modelled by a view whose parent is a later funding): the force close is refused as unobserved and requests nothing (1.3, diff review N1)", async () => {
			const x = await releasedPair(s, 'plain');
			const i = x.G;
			const conversion = (
				x.p.managers[i] as unknown as {
					assetConversion: {
						releasedExit(id: string): Record<string, unknown>;
					};
				}
			).assetConversion;
			const real = conversion.releasedExit(x.p.id);
			expect(real.parentOutpoint).to.equal(x.parent + ':' + x.parentIndex);
			nothingObserved(x, i);
			report(x, i, x.parent, PAIR_HEIGHT - 20);
			const later = 'ee'.repeat(32) + ':0';
			sinon
				.stub(conversion, 'releasedExit')
				.returns({ ...real, parentOutpoint: later, sharedOutpoint: later });
			expect(forceExit(x, i)).to.deep.equal({
				ok: false,
				error: X.unobservedClose
			});
			expect(recordedBranch(x, i)).to.equal('none');
		});

		for (const pair of THREE_PAIRS)
			it(`E2 (${pair.label}). with an exit already recorded and nothing observed after a restart, forceClose returns the recorded exit (V2-N6)`, async () => {
				const x = await releasedPair(s, pair.kind, pair.options);
				for (const i of [x.G, x.K]) report(x, i, x.parent, PAIR_HEIGHT - 10);
				expect(closeBoth(x)).to.deep.equal(
					both({ ok: true, branch: 'parent' })
				);
				for (const i of [x.G, x.K]) x.p.crash(i);
				const marks = x.p.broadcasts.map((b) => b.length);
				expect(closeBoth(x)).to.deep.equal(
					both({ ok: true, branch: 'parent' })
				);
				for (const i of [x.G, x.K])
					expect(exitBroadcasts(x, i, marks[i])).to.deep.equal(['parent']);
			});
	});
});
