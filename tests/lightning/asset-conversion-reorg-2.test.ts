/**
 * #2151 Step 5b, contract sections 6.3, 6.5 and 7 with amendment v1.1
 * items 2 and 9 and v1.2 item 4: what a reconciled, adopted entry does,
 * before and after the confirmation (the report once, the host's
 * retraction once per lock block with its context, twice across a
 * restart, a throw reported with the new text and retried, the candidate
 * rebroadcast once by the side that holds it, nothing sent and nothing
 * confirmed again), the retraction's wait for a confirm in flight, the
 * rebroadcast that never waits on it, member 13 and bit 463, and the
 * confirmation step that goes on after a throwing updateFinalDepth (D19
 * part 2), the lock a retraction's context answers past the tip of the last
 * sample (issue #2277), and what ends the lock of a confirm's. Each pair case
 * runs on both pairs. The hold of 6.4 is in asset-conversion-reorg-3.test.ts.
 */
import { expect } from 'chai';
import { CONVERSION_LOCK_TEXTS } from '../../src/lightning/channel/asset-conversion-lock';
import type { IAssetSpliceAnchor } from '../../src/lightning/channel/asset-splice-lock';
import { Feature } from '../../src/lightning/features/flags';
import {
	completeRecoveryHost,
	finalTestNode,
	type IFinalTestNode
} from './helpers/asset-conversion-node';
import { scratch } from './helpers/channel-type-pairs';
import { kindsOf } from './helpers/conversion-funding';
import { never, type IWireMessage } from './helpers/conversion-managers';
import { completeAssetConversionHost } from './helpers/conversion-modules';
import {
	adoptBoth,
	adopted,
	anyLockedSent,
	callsOf,
	candidateBroadcasts,
	confirmedRows,
	ctxFields,
	ctxOf,
	deferred,
	deliverNow,
	DIRECTION,
	expectedCtx,
	exported5bTexts,
	type ILockRun,
	LOCK_5B_TEXTS,
	lockBoth,
	lockKinds,
	lockRun,
	lockSide,
	NEW_TYPE,
	observeOf,
	openAttempt,
	PAIRS,
	paymentOf,
	payIn,
	remine,
	reportsOf,
	retractsOf,
	settleLong
} from './helpers/conversion-lock';

const LEFT = CONVERSION_LOCK_TEXTS.leftChain;

/** Chain tips: each call is a new block, and returns a freshness that ends at the next one. */
const tips = (): (() => () => boolean) => {
	let tip = 0;
	return () => {
		const at = ++tip;
		return (): boolean => at === tip;
	};
};

/**
 * Side i's host refuses a retraction whose context answers no lock, and
 * fails its first `failures` for another reason. Returns the locks answered.
 */
function answeredLocks(r: ILockRun, i: 0 | 1, failures = 0): unknown[] {
	const locks: unknown[] = [];
	r.p.hosts[i].lockRetract = (ctx): undefined => {
		const lock = ctx.currentLock!();
		locks.push(lock);
		if (!lock) throw new Error('lock not current');
		if (locks.length <= failures) throw new Error('proofs held');
		return undefined;
	};
	return locks;
}

/** The lock a reconciled entry's context answers. */
const reconciledLock = (r: ILockRun, blockHash: string): unknown => ({
	channelId: r.p.id,
	finalDigest: r.digest,
	fundingTxid: r.cand,
	fundingOutputIndex: r.candIndex,
	localBlockHash: blockHash,
	peerFundingTxid: r.cand,
	adopted: true,
	needsReconciliation: true
});

describe('Asset conversion reorganisation 2 (#2151 Step 5b, sections 6.3, 6.5 and 7)', function () {
	this.timeout(180000);
	const s = scratch('conversion-reorg-2-');
	after(() => s.release());

	it('R0. the source exports the new text exactly (section 9)', () => {
		expect(exported5bTexts()).to.deep.equal(LOCK_5B_TEXTS);
	});

	for (const kind of PAIRS) {
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it('R1. after the confirmation, reconcile reports once, retracts once at our lock block with its context, and rebroadcasts the candidate once at each side (the taker its release transaction, the giver its conversion-funded); nothing is sent or confirmed again (6.3, v1.1 item 9)', async () => {
				const r = await lockRun(s, kind);
				const attempts = [openAttempt(r, 0), openAttempt(r, 1)];
				await adoptBoth(r);
				expect(kindsOf(r.p, r.G), 'the giver is funded').to.include(
					'conversion-funded'
				);
				const { before: lockBlock } = remine(r);
				for (const i of [r.K, r.G]) {
					const mark = {
						sent: r.p.link.sent.length,
						broadcasts: r.p.broadcasts[i].length,
						confirms: callsOf(r, i, 'confirmConversionFunding').length
					};
					await lockSide(r, i);
					await lockSide(r, i);
					const who = i === r.K ? 'the taker' : 'the giver';
					expect(lockKinds(r, i).at(-1), who + ' reconciled').to.equal(
						'reconcile'
					);
					expect(reportsOf(r, i, LEFT), who + ' reports once').to.deep.equal([
						LEFT
					]);
					expect(
						retractsOf(r, i).map(ctxFields),
						who + ' retracts once at our lock block'
					).to.deep.equal([expectedCtx(r, i, lockBlock, attempts[i])]);
					expect(
						candidateBroadcasts(r, i, mark.broadcasts),
						who + ' rebroadcasts once'
					).to.equal(1);
					expect(
						anyLockedSent(r, i, mark.sent),
						who + ' sends no lock'
					).to.equal(0);
					expect(confirmedRows(r, i), who + ' confirmed once').to.have.length(
						1
					);
					expect(
						callsOf(r, i, 'confirmConversionFunding').length,
						who + ' asks no confirm'
					).to.equal(mark.confirms);
				}
			});

			it('R2. after a restart a reconciled entry rebroadcasts the candidate at the start, and retracts and reports again: twice across the restart (6.3)', async () => {
				const r = await lockRun(s, kind);
				await adoptBoth(r);
				const i = r.K;
				const { before: lockBlock } = remine(r);
				await lockSide(r, i);
				expect(retractsOf(r, i), 'the first process').to.have.length(1);
				await r.p.restart(i);
				const mark = r.p.broadcasts[i].length;
				r.p.managers[i].restoreFinalOpeningBroadcasts();
				await settleLong(r.p);
				expect(
					candidateBroadcasts(r, i, mark),
					'rebroadcast at the start'
				).to.be.at.least(1);
				await lockSide(r, i);
				await lockSide(r, i);
				expect(
					retractsOf(r, i).map((c) => ctxFields(c).blockHash),
					'twice across the restart, at our lock block'
				).to.deep.equal([lockBlock, lockBlock]);
				expect(reportsOf(r, i, LEFT)).to.deep.equal([LEFT, LEFT]);
				expect(confirmedRows(r, i)).to.have.length(1);
			});

			it('R3. before the confirmation, with a confirm that failed, reconcile reports once, retracts once at our lock block and rebroadcasts once; nothing is confirmed (6.3)', async () => {
				const r = await lockRun(s, kind);
				const i = r.K;
				const attempt = openAttempt(r, i);
				r.p.hosts[i].lockConfirm = (): never => {
					throw new Error('host busy');
				};
				await lockBoth(r, r.G);
				expect(adopted(r, i), 'adopted').to.equal(true);
				const { before: lockBlock } = remine(r);
				const mark = {
					sent: r.p.link.sent.length,
					broadcasts: r.p.broadcasts[i].length
				};
				await lockSide(r, i);
				await lockSide(r, i);
				expect(lockKinds(r, i).at(-1)).to.equal('reconcile');
				expect(reportsOf(r, i, LEFT)).to.deep.equal([LEFT]);
				expect(retractsOf(r, i).map(ctxFields)).to.deep.equal([
					expectedCtx(r, i, lockBlock, attempt)
				]);
				expect(candidateBroadcasts(r, i, mark.broadcasts)).to.equal(1);
				expect(anyLockedSent(r, i, mark.sent)).to.equal(0);
				expect(confirmedRows(r, i)).to.deep.equal([]);
			});

			it('R4. with a confirm that never answers, reconcile still reports once and rebroadcasts the candidate once, and the retraction waits (v1.2 item 4, v1.1 item 2)', async () => {
				const r = await lockRun(s, kind);
				const i = r.K;
				r.p.hosts[i].lockConfirm = (): Promise<void> => never();
				await lockBoth(r, r.G);
				expect(adopted(r, i), 'adopted').to.equal(true);
				expect(
					callsOf(r, i, 'confirmConversionFunding'),
					'the confirm is out'
				).to.have.length(1);
				remine(r);
				const mark = r.p.broadcasts[i].length;
				await lockSide(r, i);
				await lockSide(r, i);
				expect(lockKinds(r, i).at(-1)).to.equal('reconcile');
				expect(reportsOf(r, i, LEFT), 'reported once').to.deep.equal([LEFT]);
				expect(
					candidateBroadcasts(r, i, mark),
					'rebroadcast once, not waiting on the confirm'
				).to.equal(1);
				expect(retractsOf(r, i), 'the retraction waits').to.deep.equal([]);
				expect(confirmedRows(r, i)).to.deep.equal([]);
			});

			it("R5. a confirm in flight at reconcile: the retraction waits for it, and the host's last call for that block is retractConversionFunding (v1.1 item 2)", async () => {
				const r = await lockRun(s, kind);
				const i = r.K;
				const confirm = deferred();
				r.p.hosts[i].lockConfirm = (): Promise<void> => confirm.promise;
				await lockBoth(r, r.G);
				expect(adopted(r, i), 'adopted').to.equal(true);
				const { before: lockBlock } = remine(r);
				await lockSide(r, i);
				expect(lockKinds(r, i).at(-1)).to.equal('reconcile');
				expect(retractsOf(r, i), 'waits for the confirm').to.deep.equal([]);
				confirm.resolve();
				await settleLong(r.p);
				await lockSide(r, i);
				const calls = r.p.hostLog
					.filter(
						(c) =>
							c.side === i &&
							(c.name === 'confirmConversionFunding' ||
								c.name === 'retractConversionFunding') &&
							ctxFields(c).blockHash === lockBlock
					)
					.map((c) => c.name);
				expect(calls.at(-1), 'the last call for the block').to.equal(
					'retractConversionFunding'
				);
				expect(calls, 'the confirm, then the retraction').to.include(
					'confirmConversionFunding'
				);
				expect(confirmedRows(r, i), 'never confirmed').to.deep.equal([]);
			});

			it('R6. a retraction that throws is reported once with "Asset conversion host retract failed: " and the message, and retried at the next observation until it lands (6.3)', async () => {
				const r = await lockRun(s, kind);
				await adoptBoth(r);
				const i = r.G;
				let retracts = 0;
				r.p.hosts[i].lockRetract = (): undefined => {
					if (++retracts <= 2) throw new Error('proofs held');
					return undefined;
				};
				remine(r);
				await lockSide(r, i);
				expect(retractsOf(r, i), 'the first').to.have.length(1);
				await lockSide(r, i);
				expect(retractsOf(r, i), 'retried').to.have.length(2);
				expect(
					reportsOf(r, i, LOCK_5B_TEXTS.retractFailed),
					'reported once'
				).to.deep.equal([LOCK_5B_TEXTS.retractFailed + 'proofs held']);
				await lockSide(r, i);
				expect(retractsOf(r, i), 'the third lands').to.have.length(3);
				await lockSide(r, i);
				expect(retractsOf(r, i), 'not asked again').to.have.length(3);
				expect(reportsOf(r, i, LEFT)).to.deep.equal([LEFT]);
			});

			it('R7. a throwing updateFinalDepth at the confirmation is reported, and the step goes on: what was parked is replayed, splice:complete is emitted and the told pass queued; to an asset the record marker is made (7)', async () => {
				const r = await lockRun(s, kind);
				const A = r.G;
				const B = r.K;
				const confirm = deferred();
				r.p.hosts[A].lockConfirm = (): Promise<void> => confirm.promise;
				expect(await lockSide(r, A)).to.equal('ok');
				r.p.link.hold((m: IWireMessage): boolean => m.from === B);
				expect(await lockSide(r, B)).to.equal('ok');
				expect(
					await payIn(r, B, paymentOf('R7 ' + kind).hash),
					"B's payment"
				).to.equal(undefined);
				await settleLong(r.p);
				const parked = r.p.link.held.splice(0);
				deliverNow(r, A, parked);
				await settleLong(r.p);
				expect(adopted(r, A), 'A adopted').to.equal(true);
				expect(confirmedRows(r, A), 'unconfirmed').to.deep.equal([]);
				const m = r.p.managers[A] as unknown as Record<
					string,
					(...a: unknown[]) => unknown
				> & {
					assetConversion: { queueToldFor(id: string): void };
					updateFinalDepth(id: string): void;
				};
				const replayed: number[] = [];
				for (const name of ['handleMessage', 'handleAssetOpenFrame']) {
					const original = m[name];
					m[name] = function (this: unknown, ...a: unknown[]): unknown {
						replayed.push(a[1] as number);
						return original.apply(this, a);
					};
				}
				const told: string[] = [];
				const queue = m.assetConversion.queueToldFor.bind(m.assetConversion);
				m.assetConversion.queueToldFor = (id: string): void => {
					told.push(id);
					queue(id);
				};
				const depth = m.updateFinalDepth;
				let armed = true;
				m.updateFinalDepth = function (this: unknown, id: string): void {
					if (armed && id === r.p.id) {
						armed = false;
						throw new Error('planted depth failure');
					}
					depth.call(this, id);
				};
				const complete: string[] = [];
				r.p.managers[A].on('splice:complete', (id: Buffer, txid?: Buffer) => {
					if (id.toString('hex') === r.p.id && txid)
						complete.push(Buffer.from(txid).reverse().toString('hex'));
				});
				confirm.resolve();
				await settleLong(r.p);
				m.updateFinalDepth = depth;
				expect(confirmedRows(r, A), 'confirmed').to.have.length(1);
				expect(armed, 'the planted throw ran').to.equal(false);
				expect(reportsOf(r, A, 'planted depth failure')).to.deep.equal([
					'planted depth failure'
				]);
				expect(
					replayed.length,
					'the parked messages replayed'
				).to.be.greaterThan(0);
				expect(complete, 'splice:complete').to.deep.equal([r.cand]);
				expect(told, 'the told pass queued').to.deep.equal([r.p.id]);
				if (NEW_TYPE[kind] === 'asset')
					expect(
						r.p.managers[A].assetOpeningCollateral(r.p.channelId),
						'the record marker'
					).to.not.equal(undefined);
			});

			it('R9. a retraction that throws is asked again past the tip of the sample that wrote reconcile, and its context still answers the lock (issue #2277)', async () => {
				const r = await lockRun(s, kind);
				await adoptBoth(r);
				const i = r.G;
				const locks = answeredLocks(r, i, 1);
				const { before: lockBlock } = remine(r);
				const block = tips();
				await lockSide(r, i, { fresh: block() });
				expect(lockKinds(r, i).at(-1)).to.equal('reconcile');
				await lockSide(r, i, { fresh: block() });
				const lock = reconciledLock(r, lockBlock);
				expect(locks, 'at both asks').to.deep.equal([lock, lock]);
				await lockSide(r, i, { fresh: block() });
				expect(retractsOf(r, i), 'the second landed').to.have.length(2);
			});

			it('R10. a retraction held behind a confirm that overran into the next block gets a context that answers the lock (issue #2277)', async () => {
				const r = await lockRun(s, kind);
				const i = r.K;
				const confirm = deferred();
				r.p.hosts[i].lockConfirm = (): Promise<void> => confirm.promise;
				await lockBoth(r, r.G);
				const locks = answeredLocks(r, i);
				const { before: lockBlock } = remine(r);
				const block = tips();
				await lockSide(r, i, { fresh: block() });
				expect(lockKinds(r, i).at(-1)).to.equal('reconcile');
				await lockSide(r, i, { fresh: block() });
				expect(retractsOf(r, i), 'waits for the confirm').to.deep.equal([]);
				confirm.resolve();
				await settleLong(r.p);
				expect(locks).to.deep.equal([reconciledLock(r, lockBlock)]);
				expect(reportsOf(r, i, LOCK_5B_TEXTS.retractFailed)).to.deep.equal([]);
			});

			it("R11. without a reconcile a confirm's lock outlives its sample's tip, and ends with a tip that may not build on it", async () => {
				const r = await lockRun(s, kind);
				const i = r.K;
				const block = tips();
				await lockSide(r, r.G);
				await lockSide(r, i, { fresh: block() });
				const [confirm] = callsOf(r, i, 'confirmConversionFunding').map(ctxOf);
				const lock = { adopted: true, needsReconciliation: false };
				expect(confirm.currentLock!(), 'at its tip').to.include(lock);
				block();
				expect(confirm.currentLock!(), 'past it').to.include(lock);
				r.p.managers[i].handleNewBlock(r.chain.tipHeight + 1);
				expect(confirm.currentLock!(), 'past the link').to.equal(undefined);
			});

			it("R12. a reconcile ends a confirm's lock for good, though the candidate is in its block again", async () => {
				const r = await lockRun(s, kind);
				const i = r.K;
				await lockBoth(r, r.G);
				const [confirm] = callsOf(r, i, 'confirmConversionFunding').map(ctxOf);
				// No tip is told with it, which could end the lock by itself.
				const look = (): Promise<void> =>
					observeOf(r.p.managers[i])(
						r.p.id,
						r.cand,
						r.height,
						(h: number): Promise<IAssetSpliceAnchor> =>
							r.chain.prove(r.cand, h),
						(): boolean => true,
						r.chain.tipHeight
					);
				const back = r.chain.keep();
				await look();
				expect(confirm.currentLock!(), 'in its block').to.include({
					adopted: true
				});
				remine(r);
				await look();
				expect(lockKinds(r, i).at(-1)).to.equal('reconcile');
				expect(confirm.currentLock!(), 'elsewhere').to.equal(undefined);
				back();
				await look();
				expect(confirm.currentLock!(), 'there again').to.equal(undefined);
			});
		});
	}

	describe('R8. member 13 and bit 463 (6.5)', function () {
		this.timeout(120000);
		const nodes: IFinalTestNode[] = [];
		afterEach(() => {
			for (const n of nodes.splice(0)) n.close();
		});
		const complete = (host: unknown): boolean =>
			completeAssetConversionHost()(host);
		const bits = (
			host?: ReturnType<typeof completeRecoveryHost>
		): boolean[] => {
			const n = finalTestNode(6, host ? { host } : {});
			nodes.push(n);
			const local = n.node.getLocalFeatures();
			return [
				local.hasBit(Feature.OPTION_ASSET_CONVERSION),
				local.hasBit(Feature.OPTION_ASSET_CONVERSION + 1)
			];
		};

		it('the gate refuses a host without retractConversionFunding, or with one that is not a function', () => {
			const host = completeRecoveryHost() as unknown as Record<string, unknown>;
			expect(complete(host), 'complete with member 13').to.equal(true);
			expect(
				complete({ ...host, retractConversionFunding: {} }),
				'not a function'
			).to.equal(false);
			delete host.retractConversionFunding;
			expect(complete(host), 'without member 13').to.equal(false);
		});

		it('sets neither bit 463 nor 462 on a generation 6 node whose host lacks retractConversionFunding, and 463 with it', () => {
			expect(bits(), 'with member 13').to.deep.equal([false, true]);
			expect(
				bits(completeRecoveryHost([], 'retractConversionFunding')),
				'without member 13'
			).to.deep.equal([false, false]);
		});
	});
});
