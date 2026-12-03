/**
 * #2151 Step 6c2, contract section 8 S9, S10, S11, S13, S13b, S14 and S15
 * (sections 3.3 to 3.6 as amended by v1.1 items 4, 5, 8 and 12): the
 * parent exit at N >= 1, after a round in the new type passed N, with the
 * revocation read failing, the claims after it (P10, probe D2), an asset
 * round's revocation while the parent exit is offered (6a X8's model, the
 * plain parent only), and what the stuck row releases. S13b is a guard,
 * green at base, with S13 its control in the same run. S15b is the code
 * worker's survivor pin of the stuck row's told row. Each case runs on
 * both pairs unless noted: the plain parent (a conversion to an asset) and
 * the asset parent (to bitcoin).
 */
import { expect } from 'chai';
import sinon from 'sinon';
import {
	assetSpliceUpdateHead,
	assetUpdateHistory
} from '../../src/lightning/storage/asset-update-history';
import { scratch } from './helpers/channel-type-pairs';
import { eventOf, internalHash } from './helpers/conversion-funding';
import {
	adoptBoth,
	DIRECTION,
	expectPayment,
	lockRunOf,
	lockSide,
	PAIRS,
	remine
} from './helpers/conversion-lock';
import { digestOf, releasedAttemptOf } from './helpers/conversion-revert';
import {
	branchOf,
	forceExit,
	type IExitPair
} from './helpers/conversion-two-exits';
import { factsOf, twoCoins } from './helpers/conversion-conflict';
import { cancelPair } from './helpers/conversion-cancel';
import {
	claimsOnParent,
	parentCommitmentOf,
	reservedHeld,
	revertContexts,
	rowsOf,
	settleLong,
	stuckConflict,
	stuckRows,
	stuckRun,
	stuckVerdict,
	STUCK_TEXTS,
	type IStuckRun
} from './helpers/conversion-stuck';

/** The asset ledger's refusal of a round on a funding under reconciliation. */
const UNDER_RECONCILIATION = 'Asset funding membership is under reconciliation';

const offered = (x: IExitPair, i: 0 | 1): string[] =>
	x.p.stores[i]
		.loadFinalFundingExits(x.p.id)
		.map((e): string => branchOf(x, e.exit))
		.sort();

/** The conversion's state number N, from side i's retained exits. */
const stateNumberOf = (x: IExitPair, i: 0 | 1): bigint =>
	BigInt(
		String(
			(
				eventOf(x.p.stores[i], x.p.id, 'conversion-exits') as unknown as {
					stateNumber: string;
				}
			).stateNumber
		)
	);

/** Side i's stuck reports since `mark`. */
const stuckReports = (x: IExitPair, i: 0 | 1, mark: number): string[] =>
	x.p.errors[i]
		.slice(mark)
		.filter((e): boolean =>
			e.startsWith('Asset conversion funding was double-spent')
		);

async function stuckBoth(
	r: IStuckRun,
	conflict = stuckConflict(r)
): Promise<void> {
	for (const i of [0, 1] as const) stuckVerdict(r, i, conflict);
	await settleLong(r.p);
	for (const i of [0, 1] as const)
		expect(
			stuckRows(r, i),
			'fixture: side ' + i + "'s stuck row"
		).to.have.length(1);
}

/** The claim views' flags by the parent's kind: signed sweeps on a plain parent, the asset path on an asset one. */
const pathOf = (kind: 'plain' | 'asset'): { tx: boolean; asset: boolean } => ({
	tx: kind === 'plain',
	asset: kind === 'asset'
});

describe('Asset conversion stuck 10 (#2151 Step 6c2, S9 to S15: the parent exit, the claims and the release)', function () {
	this.timeout(150000);
	const s = scratch('conversion-stuck-10-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it("S9. at N >= 1 (rounds: 1) the stuck row offers the parent exit, requested by outpoint, and the default force close takes it (section 3.3, the offer's N)", async () => {
				const r = await stuckRun(s, kind, { rounds: 1 });
				expect(stateNumberOf(r, r.G) >= 1n, 'fixture: N >= 1').to.equal(true);
				await stuckBoth(r);
				for (const i of [0, 1] as const)
					expect(offered(r, i), 'side ' + i).to.deep.equal([
						'candidate',
						'parent'
					]);
				expect(
					r.p.stores[r.G]
						.requestFinalOpeningExit(
							r.p.id,
							internalHash(r.parent),
							r.parentIndex
						)
						.toString('hex'),
					'the giver: by outpoint'
				).to.equal(parentCommitmentOf(r, r.G).toHex());
				expect(forceExit(r, r.K), 'the taker: the default').to.deep.equal({
					ok: true,
					branch: 'parent'
				});
			});

			it("S10. after one payment in the new type passed N the parent exit is never offered, the revoked text is reported once, and the default takes the record's exit (section 3.3, v1.1 item 8)", async () => {
				const r = await stuckRun(s, kind, {}, async (run): Promise<void> => {
					await expectPayment(run, run.K, kind + '-s10');
				});
				const mark = [r.p.errors[0].length, r.p.errors[1].length];
				await stuckBoth(r);
				for (const i of [0, 1] as const) {
					expect(offered(r, i), 'side ' + i + ': not offered').to.deep.equal([
						'candidate'
					]);
					expect(
						stuckReports(r, i, mark[i]),
						'side ' + i + ': reported'
					).to.deep.equal([STUCK_TEXTS.stuckRevoked]);
				}
				expect(forceExit(r, r.K), "the record's exit").to.deep.equal({
					ok: true,
					branch: 'candidate'
				});
			});

			it('S11. a revocation read that fails withholds the parent exit and reports the unread text once (section 3.3, v1.1 item 12)', async () => {
				const r = await stuckRun(s, kind);
				for (const i of [0, 1] as const)
					sinon
						.stub(
							r.p.stores[i] as unknown as {
								candidateOwnRevoked(
									id: string,
									height: bigint,
									unread: boolean
								): boolean;
							},
							'candidateOwnRevoked'
						)
						.callsFake(
							(_id: string, _height: bigint, unread: boolean): boolean => unread
						);
				const mark = [r.p.errors[0].length, r.p.errors[1].length];
				await stuckBoth(r);
				for (const i of [0, 1] as const) {
					expect(offered(r, i), 'side ' + i + ': withheld').to.deep.equal([
						'candidate'
					]);
					expect(
						stuckReports(r, i, mark[i]),
						'side ' + i + ': reported'
					).to.deep.equal([STUCK_TEXTS.stuckUnread]);
				}
			});

			it("S13. the taker's parent exit taken by the default force close and confirmed: the taker claims its own value output after its to_self_delay; the giver claims its own output of that commitment at delay 1 (section 3.4, P10)", async () => {
				const r = await stuckRun(s, kind);
				await stuckBoth(r);
				expect(forceExit(r, r.K), "the taker's default").to.deep.equal({
					ok: true,
					branch: 'parent'
				});
				const commit = parentCommitmentOf(r, r.K);
				const own = await claimsOnParent(r, r.K, commit);
				expect(own.handled, 'the taker sees the commitment').to.deep.equal([
					'commit'
				]);
				expect(
					own.claims,
					"the taker's own output after its delay"
				).to.deep.equal([
					{ out: own.claims[0]?.out, delay: 17, ...pathOf(kind) }
				]);
				expect(own.values, 'a value output').to.include(own.claims[0].out);
				const peer = await claimsOnParent(r, r.G, commit);
				expect(peer.claims, "the giver's own output at delay 1").to.deep.equal([
					{ out: peer.claims[0]?.out, delay: 1, ...pathOf(kind) }
				]);
				expect(peer.claims[0].out, 'the other value output').to.not.equal(
					own.claims[0].out
				);
			});

			it("S13b. in S10's world the taker's parent commitment at N, which the payment revoked, confirms: the giver claims the taker's value output at delay 0 by the revocation path, and its own at delay 1 (v1.1 item 8, probe D2; guard, green at base, S13 the control)", async () => {
				const r = await stuckRun(s, kind, {}, async (run): Promise<void> => {
					await expectPayment(run, run.K, kind + '-s13b');
				});
				const commit = parentCommitmentOf(r, r.K);
				const out = await claimsOnParent(r, r.G, commit);
				expect(
					[...out.claims]
						.sort((a, b): number => a.delay - b.delay)
						.map((c): number => c.delay),
					'two claims'
				).to.deep.equal([0, 1]);
				for (const c of out.claims)
					expect({ tx: c.tx, asset: c.asset }, 'the path').to.deep.equal(
						pathOf(kind)
					);
				expect(
					out.claims.map((c): number => c.out).sort(),
					'both value outputs'
				).to.deep.equal([...out.values].sort());
			});

			it("S15. in the two-coin layout the stuck row frees each side's reserved coin, the spent one and the other, and the host hears member 14 once with cause stuck and the conflict's input, localInput at the giver only (section 3.5, v1.1 items 4 and 5)", async () => {
				const x = await cancelPair(s, kind, {}, { prepare: twoCoins });
				const r = (await lockRunOf(x.p)) as IStuckRun;
				Object.assign(r, { ports: x.ports, handles: x.handles });
				Object.defineProperty(r, 'attachError', {
					get: (): string | undefined => x.attachError
				});
				await adoptBoth(r);
				remine(r);
				for (const i of [0, 1] as const)
					expect(
						await lockSide(r, i, { report: false }),
						'fixture: side ' + i
					).to.equal('ok');
				for (const i of [0, 1] as const)
					expect(
						reservedHeld(r, i),
						'fixture: side ' + i + "'s coin held"
					).to.equal(1);
				const index = factsOf(r, r.G).localInputs[0];
				const conflict = stuckConflict(r, index);
				await stuckBoth(r, conflict);
				for (const i of [0, 1] as const) {
					expect(reservedHeld(r, i), 'side ' + i + "'s coin freed").to.equal(0);
					expect(
						revertContexts(r, i),
						'side ' + i + ': member 14'
					).to.deep.equal([
						{
							cause: 'stuck',
							channelId: r.p.id,
							peer: r.p.nodeIds[(1 - i) as 0 | 1],
							attempt: releasedAttemptOf(r, i),
							direction: DIRECTION[kind],
							finalDigest: digestOf(r, i),
							fundingTxid: r.cand,
							fundingOutputIndex: r.candIndex,
							conflictTxid: conflict.tx.getId(),
							conflictHeight: conflict.height,
							inputIndex: index,
							localInput: i === r.G
						}
					]);
				}
			});

			it("S15b. once the host answered the stuck row's member 14 call, conversion-revert-told is on disk on each side, no refusal of it is reported, and a restart calls member 14 no more (section 2.4's told row for the stuck case; the survivor pin of w-told-stuck)", async () => {
				const r = await stuckRun(s, kind);
				const marks = [0, 1].map((i): number => r.p.errors[i].length);
				await stuckBoth(r);
				await settleLong(r.p);
				const calls = (i: 0 | 1): number =>
					revertContexts(r, i).filter((c): boolean => c.cause === 'stuck')
						.length;
				for (const i of [0, 1] as const) {
					expect(calls(i), 'side ' + i + ': member 14 once').to.equal(1);
					expect(
						rowsOf(r, i, 'conversion-revert-told'),
						'side ' + i + ': told'
					).to.have.length(1);
					expect(
						r.p.errors[i]
							.slice(marks[i])
							.filter(
								(e): boolean => e === 'Conversion exits were not reverted'
							),
						'side ' + i + ': no refusal of the told row'
					).to.deep.equal([]);
				}
				await r.p.restart(r.G);
				await settleLong(r.p);
				expect(calls(r.G), 'no call after a restart').to.equal(1);
			});
		});

	describe('plain parent (to-asset), the asset record only', () => {
		it("S14. with the parent exit offered, an asset round at N + 1 cannot even be built: the batch refuses while the funding is under reconciliation, so no revocation of N leaves and no local-revoke at N + 1 is written (section 3.3, 6a X8's model; guard, green at base)", async () => {
			const r = await stuckRun(s, 'plain');
			await stuckBoth(r);
			const G = r.G;
			expect(offered(r, G), 'fixture: offered').to.deep.equal([
				'candidate',
				'parent'
			]);
			const head = assetSpliceUpdateHead(r.p.stores[G], r.p.id);
			const next = head.nextNumber;
			const feerate = (head.committed?.feerate ?? 1000) + 10;
			let built = 'ok';
			try {
				r.p.stores[G].assetSpliceUpdateBatch(
					r.p.id,
					r.p.roots[G],
					next,
					[{ kind: 'fee', feeratePerKw: feerate }],
					(): number => r.chain.tipHeight + 5
				);
			} catch (e) {
				built = 'throws: ' + (e as Error).message;
			}
			expect({
				built,
				localRevoke: assetUpdateHistory(r.p.stores[G], r.p.id).stages.has(
					next + '/local-revoke'
				)
			}).to.deep.equal({
				built: 'throws: ' + UNDER_RECONCILIATION,
				localRevoke: false
			});
			expect(offered(r, G), 'still offered').to.deep.equal([
				'candidate',
				'parent'
			]);
		});
	});
});
