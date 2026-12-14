/**
 * #2151 Step 4c2, 11.2: the switch between the two exits and the other
 * exit readers (1.4 to 1.7). E3 to E6, on the three pairs at both roles
 * unless a case says otherwise.
 */
import path from 'path';
import { expect } from 'chai';
import sinon from 'sinon';
import * as bitcoin from 'bitcoinjs-lib';
import { scratch } from './helpers/channel-type-pairs';
import {
	fundingPair,
	giverSide,
	startFunding,
	THREE_PAIRS,
	FUNDING_REUSED as R
} from './helpers/conversion-funding';
import { PAIR_HEIGHT } from './helpers/conversion-managers';
import {
	attempt,
	candidateConfirmed,
	candidateTx,
	choiceOf,
	closeOf,
	dropCandidate,
	dropParent,
	exitBroadcasts,
	exitOn,
	forceExit,
	hasDepth,
	parentOutpoint,
	plantR5,
	recordedBranch,
	releasedPair,
	report,
	sha256Hex,
	spent,
	storedExitBytes,
	watchCandidateOutput,
	type IExitPair
} from './helpers/conversion-two-exits';

describe('Asset conversion two exits 2: the switch and the readers (#2151 Step 4c2, 11.2)', function () {
	this.timeout(180000);
	const s = scratch('conversion-two-exits-2-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	/** Each side force closes with the parent observed and the candidate not: the parent exit. */
	const parentExitAsked = (x: IExitPair): void => {
		for (const i of [x.G, x.K]) {
			report(x, i, x.parent, PAIR_HEIGHT - 10);
			expect(forceExit(x, i), 'side ' + i).to.deep.equal({
				ok: true,
				branch: 'parent'
			});
		}
	};

	for (const pair of THREE_PAIRS)
		it(`E3 (${pair.label}). a force close with the candidate unobserved broadcasts the parent exit; the report that observes the candidate re-requests and broadcasts the candidate exit once and records the choice`, async () => {
			const x = await releasedPair(s, pair.kind, pair.options);
			const marks = x.p.broadcasts.map((b) => b.length);
			parentExitAsked(x);
			for (const i of [x.G, x.K]) {
				dropParent(x, i);
				report(x, i, x.cand, PAIR_HEIGHT + 1);
				report(x, i, x.cand, PAIR_HEIGHT + 1);
				expect(exitBroadcasts(x, i, marks[i]), 'side ' + i).to.deep.equal([
					'parent',
					'candidate'
				]);
				expect(recordedBranch(x, i)).to.equal('candidate');
				expect(choiceOf(x, i)).to.equal(sha256Hex(exitOn(x, i, x.cand)));
			}
		});

	for (const pair of THREE_PAIRS)
		it(`E3b (${pair.label}). back: with the candidate exit requested, the candidate leaving the view requests nothing; the parent's next report at a height re-requests the parent exit once and records the choice (S3)`, async () => {
			const x = await releasedPair(s, pair.kind, pair.options);
			for (const i of [x.G, x.K]) {
				candidateConfirmed(x, i);
				expect(forceExit(x, i), 'side ' + i).to.deep.equal({
					ok: true,
					branch: 'candidate'
				});
			}
			const marks = x.p.broadcasts.map((b) => b.length);
			for (const i of [x.G, x.K]) {
				dropCandidate(x, i);
				expect(
					exitBroadcasts(x, i, marks[i]),
					'nothing yet ' + i
				).to.deep.equal([]);
				expect(recordedBranch(x, i)).to.equal('candidate');
				report(x, i, x.parent, PAIR_HEIGHT - 10);
				report(x, i, x.parent, PAIR_HEIGHT - 10);
				expect(exitBroadcasts(x, i, marks[i]), 'back ' + i).to.deep.equal([
					'parent'
				]);
				expect(recordedBranch(x, i)).to.equal('parent');
				expect(choiceOf(x, i)).to.equal(sha256Hex(exitOn(x, i, x.parent)));
			}
		});

	// Since #2151 Step 6c2 (v1.1 item 2, v1.2 item 3, v1.4 item 10) the
	// report at a height clears the confirmed close of the parent, and that
	// clearing report switches nothing.
	for (const pair of THREE_PAIRS)
		it(`E3c (${pair.label}). after a confirmed close of the parent, candidate reports in the mempool and at a height leave the parent exit recorded, broadcast no candidate exit and clear the close (S1, V2-S6)`, async () => {
			const x = await releasedPair(s, pair.kind, pair.options);
			parentExitAsked(x);
			const marks = x.p.broadcasts.map((b) => b.length);
			for (const i of [x.G, x.K]) {
				const peer = bitcoin.Transaction.fromBuffer(
					exitOn(x, (1 - i) as 0 | 1, x.parent)
				);
				dropParent(x, i);
				spent(x, i, peer, PAIR_HEIGHT + 1, parentOutpoint(x));
				report(x, i, x.cand, 0, true);
				report(x, i, x.cand, PAIR_HEIGHT + 1);
				expect(recordedBranch(x, i), 'recorded ' + i).to.equal('parent');
				expect(exitBroadcasts(x, i, marks[i]), 'broadcast ' + i).to.deep.equal(
					[]
				);
				expect(closeOf(x.p.managers[i], x.p.id), 'close ' + i).to.equal(
					undefined
				);
			}
		});

	for (const pair of THREE_PAIRS)
		it(`E3d (${pair.label}). a mempool-only close of our parent exit, the successor, then the candidate confirmed: one re-request and broadcast of the candidate exit, the choice recorded, no close left; a backup over a backup after a switch back succeeds (V2-M2, V2-S2)`, async () => {
			const x = await releasedPair(s, pair.kind, pair.options);
			parentExitAsked(x);
			const marks = x.p.broadcasts.map((b) => b.length);
			const successor = candidateTx(x);
			for (const i of [x.G, x.K]) {
				const ours = bitcoin.Transaction.fromBuffer(exitOn(x, i, x.parent));
				dropParent(x, i);
				spent(x, i, ours, 0, parentOutpoint(x));
				expect(
					closeOf(x.p.managers[i], x.p.id),
					'a mempool close'
				).to.not.equal(undefined);
				spent(x, i, successor, PAIR_HEIGHT + 1, parentOutpoint(x));
				report(x, i, x.cand, PAIR_HEIGHT + 1, false);
				expect(exitBroadcasts(x, i, marks[i]), 'side ' + i).to.deep.equal([
					'candidate'
				]);
				expect(recordedBranch(x, i)).to.equal('candidate');
				expect(choiceOf(x, i)).to.equal(sha256Hex(exitOn(x, i, x.cand)));
				expect(closeOf(x.p.managers[i], x.p.id), 'no close left').to.equal(
					undefined
				);
				const dest = path.join(s.dir(), 'backup-' + i + '.db');
				await x.p.stores[i].backup(dest);
				dropCandidate(x, i);
				report(x, i, x.parent, PAIR_HEIGHT - 10);
				expect(recordedBranch(x, i), 'switched back ' + i).to.equal('parent');
				await x.p.stores[i].backup(dest);
			}
		});

	for (const pair of THREE_PAIRS)
		it(`DR8 (${pair.label}). a parent exit, then the forward switch, then 4c1 R5's scope and a reopen: the candidate's bytes are stored and the wallet opens with the candidate exit (1.2, diff review S2)`, async () => {
			const x = await releasedPair(s, pair.kind, pair.options);
			const i = x.G;
			report(x, i, x.parent, PAIR_HEIGHT - 10);
			expect(forceExit(x, i)).to.deep.equal({ ok: true, branch: 'parent' });
			dropParent(x, i);
			report(x, i, x.cand, PAIR_HEIGHT + 1);
			expect(recordedBranch(x, i), 'switched').to.equal('candidate');
			const chosen = exitOn(x, i, x.cand);
			expect(
				storedExitBytes(x.p.stores[i], x.p.id),
				'the candidate bytes stored'
			).to.equal(chosen.toString('hex'));
			plantR5(x, i);
			expect(
				attempt(() => x.p.crash(i, { reopen: true })),
				'reopen'
			).to.equal('ok');
			expect(
				x.p.stores[i]
					.loadFinalDaemonOpening(x.p.id)
					?.exitToBroadcast?.equals(chosen),
				'exitToBroadcast'
			).to.equal(true);
		});

	for (const pair of THREE_PAIRS)
		it(`DR26 (${pair.label}). our parent exit's close in the mempool, then candidate reports in the mempool: no switch, the parent exit stays recorded, the close stays, the depth is off and a force close takes the parent exit (the Invariant, 1.4, diff review S4, recheck R4)`, async () => {
			const x = await releasedPair(s, pair.kind, pair.options);
			const i = x.G;
			report(x, i, x.parent, PAIR_HEIGHT - 10);
			expect(forceExit(x, i)).to.deep.equal({ ok: true, branch: 'parent' });
			const mark = x.p.broadcasts[i].length;
			const ours = bitcoin.Transaction.fromBuffer(exitOn(x, i, x.parent));
			dropParent(x, i);
			spent(x, i, ours, 0, parentOutpoint(x));
			report(x, i, x.cand, 0, true);
			report(x, i, x.cand, -1, true);
			expect(exitBroadcasts(x, i, mark), 'nothing switched').to.deep.equal([]);
			expect(recordedBranch(x, i)).to.equal('parent');
			expect(closeOf(x.p.managers[i], x.p.id)?.txid, 'the close').to.equal(
				ours.getId()
			);
			// A mempool candidate supersedes no close: no hold, the parent exit (recheck R4).
			expect(hasDepth(x, i), 'the depth').to.equal(false);
			expect(forceExit(x, i), 'the force close').to.deep.equal({
				ok: true,
				branch: 'parent'
			});
		});

	describe('E4. the switch is contained (1.4, S2, V2-S4)', () => {
		for (const pair of THREE_PAIRS)
			it(`E4 (${pair.label}). a switch that throws: observeFinalFunding returns, the exit is unchanged, and one report is made`, async () => {
				const x = await releasedPair(s, pair.kind, pair.options);
				parentExitAsked(x);
				for (const i of [x.G, x.K]) {
					const errors = x.p.errors[i].length;
					sinon
						.stub(x.p.stores[i], 'requestFinalOpeningExit')
						.throws(new Error('switch failed ' + i));
					dropParent(x, i);
					expect(
						attempt(() => report(x, i, x.cand, PAIR_HEIGHT + 1)),
						'returns ' + i
					).to.equal('ok');
					expect(
						attempt(() => report(x, i, x.cand, PAIR_HEIGHT + 1)),
						'returns again ' + i
					).to.equal('ok');
					expect(recordedBranch(x, i), 'unchanged ' + i).to.equal('parent');
					await x.p.settle();
					expect(
						x.p.errors[i]
							.slice(errors)
							.filter((e) => e.includes('switch failed ' + i)),
						'one report ' + i
					).to.have.length(1);
				}
			});

		it('E4 (CW half, plain at rounds 0). a chain watcher over the real manager still confirms the candidate when the switch throws', async () => {
			const x = await releasedPair(s, 'plain');
			const i = x.G;
			report(x, i, x.parent, PAIR_HEIGHT - 10);
			expect(forceExit(x, i)).to.deep.equal({ ok: true, branch: 'parent' });
			sinon
				.stub(x.p.stores[i], 'requestFinalOpeningExit')
				.throws(new Error('switch failed'));
			dropParent(x, i);
			const w = await watchCandidateOutput(x, i, PAIR_HEIGHT + 1);
			try {
				expect(w.confirmed, 'funding:confirmed for the candidate').to.include(
					x.cand
				);
				expect(recordedBranch(x, i)).to.equal('parent');
			} finally {
				w.stop();
			}
		});
	});

	for (const pair of THREE_PAIRS)
		it(`E5 (${pair.label}). loadFinalOpeningExit: as on the base before release, null with a released candidate (1.5)`, async () => {
			const p = await fundingPair(s, pair.kind, {
				...pair.options,
				fundingSigner: 'sign'
			});
			const before = p.stores.map((st) =>
				attempt(() => st.loadFinalOpeningExit(p.id))
			);
			for (const b of before)
				expect(b, 'before release').to.match(
					/^(ok: \d+ bytes|throws: Opening exit was superseded by a later commitment)$/
				);
			await startFunding(p, 0);
			const G = giverSide(p);
			for (const i of [G, (1 - G) as 0 | 1])
				expect(
					attempt(() => p.stores[i].loadFinalOpeningExit(p.id)),
					'released ' + i
				).to.equal('ok: null');
		});

	it('E6 (asset, pin). an asset update on a released channel is refused by the quiet gate before any batch (1.6)', async () => {
		const x = await releasedPair(s, 'asset');
		const m = x.p.managers[x.p.opener];
		const r = await Promise.resolve(
			m.startAssetSpliceUpdate(x.p.channelId, [
				{ kind: 'fee', feeratePerKw: 1555 }
			] as never)
		).catch((e: Error) => ({ ok: false, error: e.message }));
		expect((r as { error?: string }).error).to.equal(R.held);
	});

	for (const kind of ['plain', 'asset'] as const)
		it(`E6 (${kind} parent, pin). the HTLC deadline closers do nothing for a released channel (1.7)`, async () => {
			const x = await releasedPair(s, kind);
			const marks = x.p.broadcasts.map((b) => b.length);
			for (const i of [x.G, x.K]) {
				x.p.managers[i].checkFinalHtlcDeadlines(PAIR_HEIGHT + 100_000, 6, 6);
				await x.p.settle();
				expect(x.p.broadcasts[i].length, 'nothing broadcast ' + i).to.equal(
					marks[i]
				);
				expect(recordedBranch(x, i), 'nothing requested ' + i).to.equal('none');
			}
		});
});
