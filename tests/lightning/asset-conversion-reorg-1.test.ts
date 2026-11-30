/**
 * #2151 Step 5b, contract sections 6.1 and 6.2 with amendment v1.1 items
 * 6 and 13 and v1.2 item 8: the lock entry after the confirmation, its
 * registration at restart from disk, a confirmed entry's quiet
 * observation and its peer paths, the inclusion window's retirement, and
 * `reconcile` after the confirmation at the writer and the parser. Each
 * case runs on both pairs: the plain parent (a conversion to an asset)
 * and the asset parent (to bitcoin). The guard of v1.1 item 1 is in
 * asset-conversion-reorg-guard.test.ts; sections 6.3, 6.4 and 7 are in
 * asset-conversion-reorg-2.test.ts and asset-conversion-reorg-3.test.ts.
 */
import { expect } from 'chai';
import { finalBranchReaders } from '../../src/lightning/storage/final-branch-readers';
import { scratch } from './helpers/channel-type-pairs';
import { MessageType, plant } from './helpers/conversion-funding';
import { never } from './helpers/conversion-managers';
import {
	adoptBoth,
	adopted,
	anyLockedSent,
	confirmedRows,
	conversionOfFundingOn,
	deliverNow,
	DIRECTION,
	hasConversionLock,
	LOCK_5B_BASE_TEXTS,
	LOCK_BASE_TEXTS,
	LOCK_TEXTS,
	lockBoth,
	lockKinds,
	lockRun,
	lockSide,
	openAttempt,
	outcome,
	PAIRS,
	paymentOf,
	payIn,
	remine,
	reportsOf,
	settleLong,
	spliceLockedFor,
	storeMethod,
	warnings,
	type ILockRun
} from './helpers/conversion-lock';

const other = (i: 0 | 1): 0 | 1 => (1 - i) as 0 | 1;

/** The release's lock terms, as the writer takes them. */
const termsOf = (r: ILockRun): Record<string, unknown> => ({
	channelId: r.p.id,
	txid: r.cand,
	outputIndex: r.candIndex,
	finalDigest: r.digest,
	minimumDepth: r.depth
});

/** Side i's conversion scope read strictly, as the lock reads it: 'ok' or the refusal. */
const strictRead = (r: ILockRun, i: 0 | 1): string =>
	outcome(() =>
		finalBranchReaders(r.p.stores[i])!.conversionLockState(r.p.id, r.digest)
	);

/** Side i's host calls of any member, counted. */
const hostCalls = (r: ILockRun, i: 0 | 1): number =>
	r.p.hostLog.filter((c) => c.side === i).length;

/** The listing's HTLC count on side i. */
const htlcCount = (r: ILockRun, i: 0 | 1): number =>
	Number(r.p.managers[i].finalOpeningInfo(r.p.channelId)[0]?.htlcCount ?? -1);

describe('Asset conversion reorganisation 1 (#2151 Step 5b, sections 6.1 and 6.2)', function () {
	this.timeout(180000);
	const s = scratch('conversion-reorg-1-');
	after(() => s.release());

	for (const kind of PAIRS) {
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it('G1. the lock entry lives past the confirmation, conversionOfFunding carries its source, and a restart registers it from disk before the record funding is watched (6.1, v1.1 item 6)', async () => {
				const r = await lockRun(s, kind);
				const attempts = [openAttempt(r, 0), openAttempt(r, 1)];
				await adoptBoth(r);
				for (const i of [0, 1] as const) {
					expect(
						hasConversionLock(r.p.managers[i], r.p.id, r.cand),
						'kept after writeConfirmed at ' + i
					).to.equal(true);
					const f = conversionOfFundingOn(r.p.stores[i], r.p.id, r.cand);
					expect(
						{
							digest: f?.digest,
							fundingIndex: f?.fundingIndex,
							attempt: f?.attempt,
							direction: f?.direction,
							confirmed: f?.confirmed
						},
						'the source on disk at ' + i
					).to.deep.equal({
						digest: r.digest,
						fundingIndex: r.candIndex,
						attempt: attempts[i],
						direction: DIRECTION[kind],
						confirmed: true
					});
				}
				const i = r.K;
				await r.p.restart(i);
				const m = r.p.managers[i];
				const atWatch: boolean[] = [];
				m.on('watch:final-opening', (_id: Buffer, txid: string) => {
					if (txid === r.cand)
						atWatch.push(hasConversionLock(m, r.p.id, r.cand));
				});
				m.restoreFinalOpeningBroadcasts();
				expect(
					atWatch,
					"registered at the record funding's watch"
				).to.deep.equal([true]);
				expect(
					hasConversionLock(m, r.p.id, r.cand),
					'registered at restart'
				).to.equal(true);
			});

			it("G2. a confirmed entry's observation runs and then does nothing without reconcile: no host call, no splice_locked, no new lock row and no parking (6.1)", async () => {
				const r = await lockRun(s, kind);
				await adoptBoth(r);
				const i = r.K;
				const rows = lockKinds(r, i);
				const calls = hostCalls(r, i);
				const mark = r.p.link.sent.length;
				let proved = 0;
				expect(
					await lockSide(r, i, {
						prove: (h) => {
							proved++;
							return r.chain.prove(r.cand, h);
						}
					})
				).to.equal('ok');
				expect(proved, 'the confirmed entry observed the funding').to.equal(1);
				expect(lockKinds(r, i), 'no lock row').to.deep.equal(rows);
				expect(hostCalls(r, i), 'no host call').to.equal(calls);
				expect(anyLockedSent(r, i, mark), 'no splice_locked').to.equal(0);
				expect(confirmedRows(r, i), 'one confirmation').to.have.length(1);
				// No parking: the peer's payment reaches the channel.
				const before = htlcCount(r, i);
				expect(await payIn(r, other(i), paymentOf('G2 ' + kind).hash)).to.equal(
					undefined
				);
				await settleLong(r.p);
				expect(htlcCount(r, i), 'delivered, not parked').to.equal(before + 1);
				expect(warnings(r, i, mark)).to.deep.equal([]);
			});

			it("G3. a burst of the peer's splice_locked naming the record funding while a re-mine is being observed is dropped silently and still lets reconcile be written (v1.1 item 6)", async () => {
				const r = await lockRun(s, kind);
				await adoptBoth(r);
				const i = r.G;
				remine(r);
				const mark = r.p.link.sent.length;
				const raw = spliceLockedFor(r, r.cand);
				const burst = Array.from({ length: 5 }, () => ({
					type: MessageType.SPLICE_LOCKED,
					payload: raw
				}));
				let delivered = 0;
				expect(
					await lockSide(r, i, {
						// The burst lands after the observation took its ticket and
						// before its anchor returns.
						prove: (h) => {
							if (!delivered++) deliverNow(r, i, burst);
							return r.chain.prove(r.cand, h);
						}
					})
				).to.equal('ok');
				expect(delivered, 'observed once').to.equal(1);
				expect(lockKinds(r, i).at(-1), 'reconcile').to.equal('reconcile');
				expect(
					warnings(r, i, mark).filter((w) => w.includes('splice')),
					'the burst dropped silently'
				).to.deep.equal([]);
			});

			it('G4. a confirmed entry retires once its funding is deeper than the inclusion window: has goes false with no inclusion report and nothing written (v1.1 item 6)', async () => {
				const r = await lockRun(s, kind);
				await adoptBoth(r);
				const i = r.G;
				expect(
					hasConversionLock(r.p.managers[i], r.p.id, r.cand),
					'the confirmed entry'
				).to.equal(true);
				const rows = lockKinds(r, i);
				const calls = hostCalls(r, i);
				r.chain.extend(r.height + 2020);
				expect(await lockSide(r, i, { tip: r.chain.tipHeight })).to.equal('ok');
				expect(
					hasConversionLock(r.p.managers[i], r.p.id, r.cand),
					'retired'
				).to.equal(false);
				expect(
					reportsOf(r, i, LOCK_5B_BASE_TEXTS.inclusionHeight),
					'no inclusion report'
				).to.deep.equal([]);
				expect(lockKinds(r, i)).to.deep.equal(rows);
				expect(hostCalls(r, i)).to.equal(calls);
			});

			it('G5. at restart an entry whose last local is more than 2,016 below the tip is not registered, and one within the window is (v1.2 item 8)', async () => {
				const r = await lockRun(s, kind);
				await adoptBoth(r);
				const near = r.K;
				const far = r.G;
				await r.p.restart(near);
				r.p.managers[near].restoreFinalOpeningBroadcasts();
				expect(
					hasConversionLock(r.p.managers[near], r.p.id, r.cand),
					'within the window'
				).to.equal(true);
				await r.p.restart(far);
				r.p.managers[far].handleNewBlock(r.height + 2020);
				r.p.managers[far].restoreFinalOpeningBroadcasts();
				expect(
					hasConversionLock(r.p.managers[far], r.p.id, r.cand),
					'beyond the window'
				).to.equal(false);
			});

			it('G6. the writer takes exactly one reconcile after conversion-confirmed and refuses any event after it (6.2)', async () => {
				const r = await lockRun(s, kind);
				await adoptBoth(r);
				const i = r.G;
				const write = storeMethod<[string, string, unknown, number?], void>(
					r.p.stores[i],
					'recordFinalConversionLock'
				);
				const terms = termsOf(r);
				expect(
					outcome(() => write(r.p.id, r.digest, { kind: 'reconcile', terms })),
					'reconcile after the confirmation'
				).to.equal('ok');
				expect(lockKinds(r, i).at(-1)).to.equal('reconcile');
				expect(strictRead(r, i), 'the scope reads').to.equal('ok');
				expect(
					outcome(() => write(r.p.id, r.digest, { kind: 'reconcile', terms })),
					'a second reconcile'
				).to.equal('throws: ' + LOCK_BASE_TEXTS.invalidExits);
				expect(
					outcome(() =>
						write(
							r.p.id,
							r.digest,
							{ kind: 'local', blockHash: 'ab'.repeat(32), terms },
							r.height
						)
					),
					'a local after it'
				).to.equal('throws: ' + LOCK_TEXTS.alreadyAdopted);
				expect(lockKinds(r, i).filter((k) => k === 'reconcile')).to.have.length(
					1
				);
			});

			it('G7. the parser reads one reconcile after conversion-confirmed, and refuses a second one and a conversion-confirmed after a reconcile (6.2, v1.1 item 13)', async () => {
				const r = await lockRun(s, kind);
				// The giver locks first and never hears its confirm; the taker
				// adopts, confirms and sends its lock, so the giver adopts too.
				const j = r.G;
				const c = r.K;
				r.p.hosts[j].lockConfirm = (): Promise<void> => never();
				await lockBoth(r, j);
				expect(adopted(r, j), 'adopted at ' + j).to.equal(true);
				expect(confirmedRows(r, j), 'unconfirmed at ' + j).to.deep.equal([]);
				expect(confirmedRows(r, c), 'confirmed at ' + c).to.have.length(1);
				const reconcile = {
					kind: 'conversion-lock',
					digest: r.digest,
					event: { kind: 'reconcile', terms: termsOf(r) }
				};
				// Confirmed, then one reconcile: reads; then a second: refused.
				plant(r.p.stores[c], r.p.id, reconcile);
				expect(strictRead(r, c), 'one reconcile after').to.equal('ok');
				plant(r.p.stores[c], r.p.id, reconcile);
				expect(strictRead(r, c), 'a second reconcile').to.equal(
					'throws: ' + LOCK_BASE_TEXTS.invalidExits
				);
				// Unconfirmed: a reconcile, then a conversion-confirmed: refused.
				plant(r.p.stores[j], r.p.id, reconcile);
				expect(strictRead(r, j), 'reconcile before').to.equal('ok');
				plant(r.p.stores[j], r.p.id, {
					kind: 'conversion-confirmed',
					digest: r.digest,
					txid: r.cand,
					blockHash: r.chain.hashAt(r.height)
				});
				expect(strictRead(r, j), 'confirmed after reconcile').to.equal(
					'throws: ' + LOCK_BASE_TEXTS.invalidExits
				);
			});
		});
	}
});
