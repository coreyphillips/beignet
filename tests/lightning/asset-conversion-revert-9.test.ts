/**
 * #2151 Step 6a, contract section 9 V6 as amended by v1.1 item 11, v1.2
 * item 1 and v1.3 item 2: our candidate exit in the one state that allows
 * it, `conversion-reverted-confirmed` on disk with our parent local height
 * still N. Each case runs on both pairs: the plain parent (a conversion to
 * an asset candidate) and the asset parent (to a plain candidate). Both
 * sides revert at N; the candidate's spend of the parent is then seen at a
 * height by the parent's watch (`observeConversionSpend`), and the
 * candidate is reported at that height.
 *
 * - X1: the exit offered, and the default force close takes it (the
 *   offer, `observedFinalExit`).
 * - X2 and X3: outside that state it stays withheld: a mempool sighting
 *   writes no residual (X2), and one parent round revokes N (X3).
 * - X4: a chosen candidate exit survives the parent's next report and a
 *   restart, and its bytes are stored; the asset switch does not throw.
 * - X5: once the candidate leaves the chain the exit moves back to the
 *   parent's, and the hold stays (N5).
 * - X6: a parent exit requested after the revert moves to the candidate
 *   once it confirms (`switchFinalExit`).
 * - X7 (v1.3 item 2, N12): it does not move while the peer's candidate
 *   commitment is a confirmed close.
 * - X8 (v1.3 item 1, v1.4 item 6), on the asset pair: an asset round at
 *   N + 1 refuses its revocation while our candidate exit is offered, so
 *   our secret at N never leaves.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import * as bitcoin from 'bitcoinjs-lib';
import {
	assetSpliceUpdateHead,
	assetUpdateHistory
} from '../../src/lightning/storage/asset-update-history';
import { assetUpdateTestHost } from './helpers/asset-splice-update';
import { scratch } from './helpers/channel-type-pairs';
import { internalHash } from './helpers/conversion-funding';
import { PAIR_HEIGHT } from './helpers/conversion-managers';
import {
	branchOf,
	candidateOutpoint,
	candidateTx,
	closeOf,
	dropCandidate,
	dropParent,
	exitBroadcasts,
	exitOn,
	forceExit,
	recordedBranch,
	releasedPair,
	report,
	settleLong,
	spent,
	storedExitBytes,
	type IExitPair
} from './helpers/conversion-two-exits';
import {
	DIRECTION,
	expectPayment,
	PAIRS,
	reportsOf
} from './helpers/conversion-lock';
import {
	conversionSpend,
	holdRefusal,
	REVERT_TEXTS,
	revertBoth,
	revertRows
} from './helpers/conversion-revert';

/** The candidate's block height in these cases. */
const H = PAIR_HEIGHT + 20;
const SWITCH_FAILED = 'Asset conversion exit switch failed: ';

/** The branches of side i's offered exits. */
const offered = (x: IExitPair, i: 0 | 1): string[] =>
	x.p.stores[i]
		.loadFinalFundingExits(x.p.id)
		.map((e): string => branchOf(x, e.exit));

/** The reverted candidate's spend of the parent seen at `height` on side i, and the candidate reported there. */
async function confirmsLate(x: IExitPair, i: 0 | 1, height = H): Promise<void> {
	expect(
		conversionSpend(x, i, candidateTx(x), height),
		'side ' + i + ': a reverted successor'
	).to.equal('true');
	if (height > 0) report(x, i, x.cand, height, false);
	await settleLong(x.p);
}

/** A released pair both sides reverted, with each side's own candidate exit taken while released. */
async function reverted(
	s: ReturnType<typeof scratch>,
	kind: (typeof PAIRS)[number]
): Promise<{ x: IExitPair; own: [string, string] }> {
	const x = await releasedPair(s, kind);
	const own = [0, 1].map((i): string =>
		exitOn(x, i as 0 | 1, x.cand).toString('hex')
	) as [string, string];
	await revertBoth(x);
	return { x, own };
}

describe('Asset conversion revert 9 (#2151 Step 6a, V6: our candidate exit after a late confirmation)', function () {
	this.timeout(150000);
	const s = scratch('conversion-revert-9-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it('X1. with the residual on disk and our parent local height still N, our candidate exit is offered, and the default force close takes it (v1.1 item 11, v1.2 item 1)', async () => {
				const { x } = await reverted(s, kind);
				expect(offered(x, x.G), 'before the confirmation').to.deep.equal([
					'parent'
				]);
				await confirmsLate(x, x.G);
				expect(
					revertRows(x, x.G, 'conversion-reverted-confirmed'),
					'the residual'
				).to.have.length(1);
				expect(offered(x, x.G), 'offered in that state').to.have.members([
					'parent',
					'candidate'
				]);
				expect(forceExit(x, x.G), 'the default force close').to.deep.include({
					ok: true,
					branch: 'candidate'
				});
				expect(recordedBranch(x, x.G), 'the recorded exit').to.equal(
					'candidate'
				);
			});

			it('X2. our candidate exit stays withheld after a mempool sighting, which writes no residual (v1.1 item 11, v1.2 item 2)', async () => {
				const { x } = await reverted(s, kind);
				await confirmsLate(x, x.G, 0);
				expect(
					revertRows(x, x.G, 'conversion-reverted-confirmed'),
					'no residual in the mempool'
				).to.deep.equal([]);
				expect(offered(x, x.G), 'in the mempool').to.deep.equal(['parent']);
			});

			it('X3. our candidate exit stays withheld once one parent round revoked N, with the residual on disk (v1.1 items 10 and 11)', async () => {
				const { x } = await reverted(s, kind);
				await expectPayment(x, x.G, 'x3');
				await confirmsLate(x, x.G);
				expect(
					revertRows(x, x.G, 'conversion-reverted-confirmed'),
					'the residual'
				).to.have.length(1);
				expect(offered(x, x.G), 'after a parent round').to.deep.equal([
					'parent'
				]);
				expect(
					forceExit(x, x.G).branch,
					'the force close never takes the candidate'
				).to.not.equal('candidate');
			});

			it("X4. a chosen candidate exit is stored, survives the parent's next report and a restart, and the switch does not throw (v1.2 item 1)", async () => {
				const { x, own } = await reverted(s, kind);
				const G = x.G;
				await confirmsLate(x, G);
				x.p.stores[G].requestFinalOpeningExit(x.p.id, internalHash(x.cand));
				expect(recordedBranch(x, G), 'the chosen exit').to.equal('candidate');
				expect(
					storedExitBytes(x.p.stores[G], x.p.id),
					'its bytes stored'
				).to.equal(own[G]);
				const errors = x.p.errors[G].length;
				report(x, G, x.parent, PAIR_HEIGHT, false);
				await settleLong(x.p);
				expect(recordedBranch(x, G), "after the parent's report").to.equal(
					'candidate'
				);
				expect(
					x.p.errors[G].slice(errors).filter((e): boolean =>
						e.startsWith(SWITCH_FAILED)
					),
					'no switch failure'
				).to.deep.equal([]);
				const mark = x.p.broadcasts[G].length;
				await x.p.restart(G);
				x.p.managers[G].handleNewBlock(H + 5);
				x.p.managers[G].restoreFinalOpeningBroadcasts();
				await settleLong(x.p);
				expect(recordedBranch(x, G), 'after a restart').to.equal('candidate');
				expect(
					exitBroadcasts(x, G, mark),
					'the start rebroadcasts the candidate exit'
				).to.deep.equal(['candidate']);
				// The start's watches report the candidate, then the parent.
				report(x, G, x.cand, H, false);
				report(x, G, x.parent, PAIR_HEIGHT, false);
				await settleLong(x.p);
				expect(recordedBranch(x, G), "after the start's reports").to.equal(
					'candidate'
				);
				expect(
					exitBroadcasts(x, G, mark),
					'never the parent exit'
				).to.not.include('parent');
			});

			it("X5. once the candidate leaves the chain the chosen exit moves back to the parent's, unrevoked at N, and the hold stays (v1.2 item 1, N5)", async () => {
				const { x } = await reverted(s, kind);
				const G = x.G;
				await confirmsLate(x, G);
				x.p.stores[G].requestFinalOpeningExit(x.p.id, internalHash(x.cand));
				expect(recordedBranch(x, G), 'the chosen exit').to.equal('candidate');
				const mark = x.p.broadcasts[G].length;
				dropCandidate(x, G);
				report(x, G, x.parent, PAIR_HEIGHT, false);
				await settleLong(x.p);
				expect(recordedBranch(x, G), 'back to the parent').to.equal('parent');
				expect(
					exitBroadcasts(x, G, mark),
					'the parent exit broadcast'
				).to.include('parent');
				expect(holdRefusal(x, G), 'the hold stays').to.equal(
					REVERT_TEXTS.confirmedLate
				);
			});

			it('X6. a parent exit requested after the revert moves to our candidate exit once the candidate confirms (v1.2 item 1)', async () => {
				const { x } = await reverted(s, kind);
				const G = x.G;
				x.p.stores[G].requestFinalOpeningExit(x.p.id, internalHash(x.parent));
				expect(recordedBranch(x, G), 'the parent exit').to.equal('parent');
				const mark = x.p.broadcasts[G].length;
				await confirmsLate(x, G);
				expect(recordedBranch(x, G), 'moved to the candidate').to.equal(
					'candidate'
				);
				expect(
					exitBroadcasts(x, G, mark),
					'the candidate exit broadcast'
				).to.include('candidate');
				expect(
					reportsOf(x, G, SWITCH_FAILED),
					'no switch failure'
				).to.deep.equal([]);
			});

			it("X7. a parent exit request does not move to our candidate exit while the peer's candidate commitment is a confirmed close (v1.3 item 2)", async () => {
				const x = await releasedPair(s, kind);
				const peer = bitcoin.Transaction.fromBuffer(exitOn(x, x.K, x.cand));
				await revertBoth(x);
				const G = x.G;
				x.p.stores[G].requestFinalOpeningExit(x.p.id, internalHash(x.parent));
				expect(
					conversionSpend(x, G, candidateTx(x), H),
					'a reverted successor'
				).to.equal('true');
				// The parent's watch saw its output spent: its observation and depth go.
				dropParent(x, G);
				spent(x, G, peer, H + 1, candidateOutpoint(x));
				await settleLong(x.p);
				expect(
					closeOf(x.p.managers[G], x.p.id)?.txid,
					"the peer's candidate commitment is the close"
				).to.equal(peer.getId());
				const mark = x.p.broadcasts[G].length;
				report(x, G, x.cand, H, false);
				await settleLong(x.p);
				expect(recordedBranch(x, G), 'no switch').to.equal('parent');
				expect(
					exitBroadcasts(x, G, mark),
					'no candidate exit broadcast'
				).to.not.include('candidate');
			});

			it('X9. in that state a switch that throws is contained and reported once, and the next report switches (v1.2 item 1; pins switch-contain)', async () => {
				const { x } = await reverted(s, kind);
				const G = x.G;
				const store = x.p.stores[G];
				store.requestFinalOpeningExit(x.p.id, internalHash(x.parent));
				expect(recordedBranch(x, G), 'the parent exit').to.equal('parent');
				expect(
					conversionSpend(x, G, candidateTx(x), H),
					'a reverted successor'
				).to.equal('true');
				await settleLong(x.p);
				const request = store.requestFinalOpeningExit.bind(store);
				let calls = 0;
				sinon
					.stub(store, 'requestFinalOpeningExit')
					.callsFake((...args: Parameters<typeof request>): Buffer => {
						if (!calls++) throw new Error('exit store failed');
						return request(...args);
					});
				let thrown = 'none';
				try {
					report(x, G, x.cand, H, false);
				} catch (e) {
					thrown = (e as Error).message;
				}
				await settleLong(x.p);
				expect(thrown, "the candidate's report returns").to.equal('none');
				expect(
					reportsOf(x, G, SWITCH_FAILED),
					'the failed switch, reported once'
				).to.deep.equal([SWITCH_FAILED + 'exit store failed']);
				report(x, G, x.cand, H, false);
				await settleLong(x.p);
				expect(recordedBranch(x, G), 'the next report switches').to.equal(
					'candidate'
				);
			});

			it("X10. once one parent round revoked N, the default force close takes the parent's exit, with the residual on disk (v1.1 item 11; pins offered-catch)", async () => {
				const { x } = await reverted(s, kind);
				await expectPayment(x, x.G, 'x10');
				await confirmsLate(x, x.G);
				expect(forceExit(x, x.G), 'the default force close').to.deep.include({
					ok: true,
					branch: 'parent'
				});
			});

			if (kind === 'plain')
				it('X11. in that state a read of our parent local height that throws withholds our candidate exit (v1.1 item 10; pins own-revoked-catch)', async () => {
					const { x } = await reverted(s, kind);
					await confirmsLate(x, x.G);
					expect(offered(x, x.G), 'offered in that state').to.have.members([
						'parent',
						'candidate'
					]);
					sinon
						.stub(x.p.stores[x.G], 'loadFinalUpdateStatus')
						.throws(new Error('update status unread'));
					expect(offered(x, x.G), 'withheld').to.deep.equal(['parent']);
				});

			it('X12. a chosen candidate exit stays once the candidate, back at a height after leaving, is reported in the mempool (v1.4 item 3; pins left-delete)', async () => {
				const { x } = await reverted(s, kind);
				const G = x.G;
				await confirmsLate(x, G);
				x.p.stores[G].requestFinalOpeningExit(x.p.id, internalHash(x.cand));
				expect(recordedBranch(x, G), 'the chosen exit').to.equal('candidate');
				dropCandidate(x, G);
				report(x, G, x.cand, H, false);
				await settleLong(x.p);
				expect(recordedBranch(x, G), 'back at its height').to.equal(
					'candidate'
				);
				report(x, G, x.cand, 0, false);
				report(x, G, x.parent, PAIR_HEIGHT, false);
				await settleLong(x.p);
				expect(recordedBranch(x, G), 'then in the mempool').to.equal(
					'candidate'
				);
			});

			if (kind === 'asset')
				it('X8. in that state an asset round at N + 1 refuses its revocation, with no local-revoke at N + 1, while our candidate exit is offered (v1.3 item 1, v1.4 item 6)', async () => {
					const { x } = await reverted(s, kind);
					const G = x.G;
					await confirmsLate(x, G);
					// One fee round at N + 1 on both stores, driven directly up to
					// its revocation: the managers hold the channel and run none.
					const head = assetSpliceUpdateHead(x.p.stores[G], x.p.id);
					const next = head.nextNumber;
					const feerate = (head.committed?.feerate ?? 1000) + 10;
					const rounds = [0, 1].map((i) =>
						x.p.stores[i].assetSpliceUpdateBatch(
							x.p.id,
							x.p.roots[i],
							next,
							[{ kind: 'fee', feeratePerKw: feerate }],
							() => H + 5
						)
					);
					const hosts = [0, 1].map((i) => assetUpdateTestHost(i, [], 1));
					const offers = rounds.map((r) => r.offer());
					rounds.forEach((r, i) => r.acceptOffer(offers[1 - i]));
					const joint = (await Promise.all(
						rounds.map((r, i) => r.signAssetShares(hosts[i]))
					)) as [Buffer, Buffer];
					const children = (await Promise.all(
						rounds.map((r, i) => r.signAssetHtlcs(hosts[i], joint))
					)) as [Buffer, Buffer];
					await Promise.all(
						rounds.map((r, i) => r.verifyAssetShares(hosts[i], joint, children))
					);
					const commitments = rounds.map((r) => r.commitments());
					await Promise.all(
						rounds.map((r, i) =>
							r.acceptCommitments(hosts[i], commitments[1 - i])
						)
					);
					expect(
						assetUpdateHistory(x.p.stores[G], x.p.id).states.has(next),
						'the round at N + 1 is secured'
					).to.equal(true);
					let revocation = 'ok';
					try {
						rounds[G].revocation();
					} catch (e) {
						revocation = 'throws: ' + (e as Error).message;
					}
					expect(
						{
							revocation,
							localRevoke: assetUpdateHistory(x.p.stores[G], x.p.id).stages.has(
								next + '/local-revoke'
							)
						},
						'our revocation of N, and no local-revoke at N + 1'
					).to.deep.equal({
						revocation:
							'throws: Current force-close path does not yet select every secured asset exit',
						localRevoke: false
					});
					expect(offered(x, G), 'our candidate exit stays offered').to.include(
						'candidate'
					);
				});
		});
});
