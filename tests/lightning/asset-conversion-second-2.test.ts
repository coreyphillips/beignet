/**
 * #2151 Step 5c1, contract sections 3.3 to 3.5 with amendment v1.1 items 1,
 * 6 and 10 and v1.2 item 1(a) and (d): settled conversions, the lock and
 * the watches across conversions, reestablish across two conversions, and
 * claims across eras.
 *
 * - E1: after an adopted conversion, a second attempt that the giver's
 *   host does not sign (after the retain) or that times out (before it) is
 *   withdrawn, its own retained exits dropped, each host told once, with
 *   no contained error; the settled conversion's rows are untouched. A
 *   peer that declines the terms opens no attempt record, and a taker
 *   host that declines leaves the giver released, so neither is a case.
 * - E2: a crash with the second attempt's record open and unreleased: the
 *   start withdraws it with RESTART and tells the host once, before any
 *   reconnect, quiet read or start (v1.1 item 6).
 * - E3: 5b's two guards that only a conversion of a converted channel
 *   reaches; the depth in the second window and between record 2's
 *   adoption and its confirmation follows record 1 (v1.1 item 1, v1.2 item
 *   1(a)); both records' fundings are watched after a start; record 2's
 *   spend of record 1 is lineage. And an era 0 asset splice parent between
 *   the adoption and the confirmation, after a restart (v1.2 item 1(d)).
 * - E4: reestablish in and after the second conversion's mixed window, on
 *   the record validators of both pairs (3.5).
 * - E5: after two adoptions, a revoked commitment of era 1 is punished by
 *   era 1's builder, and the last era 1 commitment is claimed by its
 *   branch: era 1 asset on a plain opening, and era 1 plain on an asset
 *   opening (v1.1 item 10).
 * - Added after the code (the 5c1 mutation checks): E3 (e), the second
 *   candidate's own depth hold on record 1 (v1.2 item 1); E6, a release
 *   whose parent outpoint does not read, with a record and with none (v1.3
 *   item 1); E7, a record's close cleared by its watch at depth and kept
 *   by the lock-depth rule alone (5a's record path, which 5c1 moved).
 */
import { expect } from 'chai';
import sinon from 'sinon';
import * as bitcoin from 'bitcoinjs-lib';
import { scratch } from './helpers/channel-type-pairs';
import { assetReporting, valueOutputs } from './helpers/channel-type-record';
import { ATTEMPT_TEXTS } from './helpers/conversion-attempts';
import {
	FUNDING_REUSED,
	FUNDING_TEXTS,
	MessageType
} from './helpers/conversion-funding';
import {
	abandoned,
	never,
	STUB_COIN,
	tick,
	type IConversionPair
} from './helpers/conversion-managers';
import { conversionEvents } from './helpers/conversion-signing';
import {
	candidateInMempool,
	candidateTx,
	captureWatches,
	closeOf,
	dispatcher,
	exitOn,
	SCRIPT,
	spendWatch
} from './helpers/conversion-two-exits';
import {
	adoptBoth,
	adopted,
	attemptState,
	closeKept,
	confirmedRows,
	convertAgain,
	deferred,
	depthGates,
	DIRECTION,
	expectPayment,
	lineageSpend,
	lockBoth,
	LOCK_5C1_TEXTS,
	lockFrom,
	lockRun,
	lockSide,
	marksOf,
	PAIRS,
	plantClose,
	quietReestablish,
	recordsOf,
	setFundingDepth,
	settleLong,
	spliceLockedFor,
	splicedAssetRun,
	startAgain,
	tlv5Names,
	type DepthGate,
	type ILockRun,
	type PairKind
} from './helpers/conversion-lock';

const other = (i: 0 | 1): 0 | 1 => (1 - i) as 0 | 1;
/** Record 1's gate: an asset record's is the asset splice gate, a plain record's the plain one. */
const RECORD1_GATE: Record<PairKind, DepthGate> = {
	plain: 'assetSpliceSpendable',
	asset: 'fundingDepth'
};

/** The events of side i's conversion scope that name `digest`, as JSON. */
const rowsOf = (p: IConversionPair, i: 0 | 1, digest: string): string =>
	JSON.stringify(
		conversionEvents(p.stores[i], p.id).filter((e) => e.digest === digest)
	);

/** Side i's contained reports that a withdrawal could not be recorded, since `mark`. */
const withdrawalFailures = (
	p: IConversionPair,
	i: 0 | 1,
	mark: number
): string[] =>
	p.errors[i]
		.slice(mark)
		.filter((e) => e.startsWith(ATTEMPT_TEXTS.withdrawalFailed));

/** Side i's `conversion-dropped` events since `mark` (an index into its scope), by digest. */
const droppedSince = (p: IConversionPair, i: 0 | 1, mark: number): string[] =>
	conversionEvents(p.stores[i], p.id)
		.slice(mark)
		.filter((e) => e.kind === 'conversion-dropped')
		.map((e) => e.digest);

/**
 * Side i's released entry as one whose scope did not read: the candidate
 * and no parent outpoint (v1.3 item 1), for the next depth update.
 */
function unreadableParent(r: ILockRun, i: 0 | 1): void {
	const conversion = (
		r.p.managers[i] as unknown as {
			assetConversion: { releasedExit(id: string, strict?: boolean): unknown };
		}
	).assetConversion;
	sinon.stub(conversion, 'releasedExit').returns({ candidate: r.cand });
}

/** A plain or asset pair, converted once and confirmed. */
async function adoptedOnce(kind: PairKind): Promise<ILockRun> {
	const r = await lockRun(s, kind);
	await adoptBoth(r);
	return r;
}

const s = scratch('conversion-second-2-');

describe('Asset conversion of a converted channel 2 (#2151 Step 5c1, sections 3.3 to 3.5)', function () {
	this.timeout(180000);
	after(() => s.release());
	afterEach(() => {
		STUB_COIN.salt = '';
		sinon.restore();
	});

	describe("E1. a second attempt that ends before its release (the giver's host declines to sign the funding, after the retain; or it times out, before the retain) is withdrawn, its own exits dropped, each host told once, with no contained error, and the settled conversion is untouched (3.3)", () => {
		for (const how of ['giver host declines', 'times out'] as const)
			it(`E1 (${how})`, async () => {
				const r = await adoptedOnce('plain');
				const p = r.p;
				const first = r.digest;
				const settled = [rowsOf(p, 0, first), rowsOf(p, 1, first)];
				const marks = [0, 1].map((i) => ({
					told: abandoned(p, i as 0 | 1).length,
					errors: p.errors[i].length,
					events: conversionEvents(p.stores[i], p.id).length,
					attempts: attemptState(r, i as 0 | 1).count
				}));
				if (how === 'giver host declines')
					p.hosts[r.G].fundingSigner = 'decline';
				let clock: sinon.SinonFakeTimers | undefined;
				if (how === 'times out') {
					clock = sinon.useFakeTimers({
						now: Date.now(),
						toFake: ['Date', 'setTimeout', 'clearTimeout']
					});
					// The giver's funding packet never reaches the taker.
					p.link.hold('asset_splice:4');
				}
				const started = await startAgain(p, ' E1 ' + how);
				if (clock) {
					for (let t = 0; t < 200_000; t += 1000) await tick(p, clock, 1000);
					clock.restore();
					p.link.clearRules();
					p.link.held.splice(0);
					await settleLong(p);
				}
				expect(
					started.run.start.error,
					'side 0 starts the second attempt past the old rule 3 (' +
						LOCK_5C1_TEXTS.recorded +
						')'
				).to.not.equal(LOCK_5C1_TEXTS.recorded);
				const reason =
					how === 'times out'
						? FUNDING_REUSED.timedOut
						: FUNDING_TEXTS.signFunding;
				for (const i of [0, 1] as const) {
					expect(
						abandoned(p, i).slice(marks[i].told).length,
						'side ' + i + "'s host is told once"
					).to.equal(1);
					expect(
						withdrawalFailures(p, i, marks[i].errors),
						'side ' +
							i +
							' reports no failed withdrawal (no ' +
							LOCK_5C1_TEXTS.cannotDrop +
							')'
					).to.deep.equal([]);
					const a = attemptState(r, i);
					expect(
						a.count > marks[i].attempts && a.count % 2,
						'side ' + i + "'s second attempt record is withdrawn"
					).to.equal(0);
					expect(
						rowsOf(p, i, first),
						'side ' + i + "'s settled conversion rows are untouched"
					).to.equal(settled[i]);
					expect(
						recordsOf(r, i).length,
						'side ' + i + ' keeps its one record'
					).to.equal(1);
				}
				expect(
					abandoned(p, 0).slice(marks[0].told),
					"the initiator's host is told the attempt's reason"
				).to.deep.equal([reason]);
				if (how === 'giver host declines') {
					// Past the retain: the second attempt's exits are dropped,
					// and only those.
					const second = conversionEvents(p.stores[r.G], p.id)
						.slice(marks[r.G].events)
						.find((e) => e.kind === 'conversion-exits')?.digest;
					expect(
						second,
						"the giver retained the second attempt's exits"
					).to.be.a('string');
					for (const i of [0, 1] as const)
						expect(
							droppedSince(p, i, marks[i].events),
							'side ' + i + " drops the second attempt's exits only"
						).to.deep.equal([second]);
				} else
					for (const i of [0, 1] as const)
						expect(
							droppedSince(p, i, marks[i].events),
							'side ' + i + ' ended before the retain: nothing to drop'
						).to.deep.equal([]);
				// The channel converts again after the withdrawal.
				for (const i of [0, 1] as const) p.hosts[i].fundingSigner = 'sign';
				const { r2 } = await convertAgain(r, ' E1 after ' + how);
				await adoptBoth(r2);
			});
	});

	it("E2. a crash with the second attempt's record open and unreleased: right after the crash and one settle, before any reconnect, quiet read or start, the start has withdrawn it with RESTART and told the host once (3.3, v1.1 item 6)", async () => {
		const r = await adoptedOnce('plain');
		const p = r.p;
		const side = p.opener;
		const base = attemptState(r, side).count;
		// The second attempt stops before its release: the giver's
		// signature packet is held.
		p.link.hold('asset_splice:4');
		const started = await startAgain(p, ' E2');
		expect(
			started.run.start.error,
			'side 0 starts the second attempt past the old rule 3 (' +
				LOCK_5C1_TEXTS.recorded +
				')'
		).to.not.equal(LOCK_5C1_TEXTS.recorded);
		expect(
			attemptState(r, side).count - base,
			'side ' + side + "'s second attempt record is open"
		).to.equal(1);
		expect(
			started.kinds[side],
			'side ' + side + ' has not released the second attempt'
		).to.not.include('conversion-released');
		const told = abandoned(p, side).length;
		p.link.clearRules();
		p.link.held.splice(0);
		p.crash(side);
		await new Promise((done) => setImmediate(done));
		await p.settle();
		const a = attemptState(r, side);
		expect(
			a.count - base,
			'side ' + side + "'s second attempt record is withdrawn at the start"
		).to.equal(2);
		expect(a.last, 'with RESTART').to.deep.include({
			kind: 'conversion-withdrawn',
			reason: ATTEMPT_TEXTS.restart
		});
		expect(
			abandoned(p, side).slice(told),
			'side ' + side + "'s host is told once, with RESTART"
		).to.deep.equal([LOCK_5C1_TEXTS.restart]);
	});

	describe('E3. the lock and the watches across conversions (3.4, v1.1 item 1, v1.2 item 1)', () => {
		for (const kind of PAIRS)
			it(`E3 (${kind} opening, ${DIRECTION[kind]} first). our TLV 5 names the second candidate after our lock (ACL entryOf skips the confirmed entry); a start in the second window watches the released candidate once; the depth follows record 1 in the window and between record 2's adoption and its confirmation; after the confirmation a start watches both records' fundings and record 2's spend of record 1 is lineage`, async () => {
				const r = await adoptedOnce(kind);
				const record1 = r.cand;
				const record1Outpoint = record1 + ':' + r.candIndex;
				const { r2 } = await convertAgain(r, ' E3 ' + kind);
				const G = r2.G;
				const K = r2.K;
				const gate = RECORD1_GATE[kind];
				// The restart watch of 5b skips the released candidate: a start
				// in the window watches it once, through the released entry.
				await r2.p.restart(K);
				const watches = captureWatches(r2.p.managers[K], r2.p.id);
				r2.p.managers[K].restoreFinalOpeningBroadcasts();
				await settleLong(r2.p);
				const count = (txid: string): number =>
					watches.filter((w) => w.txid === txid).length;
				expect(
					count(r2.cand),
					"side K's start watches the second candidate once"
				).to.equal(1);
				expect(
					count(record1),
					"side K's start watches record 1's funding once"
				).to.equal(1);
				r2.p.managers[K].observeFinalFunding(r2.p.id, record1, r.height, false);
				r2.p.managers[K].handleFundingConfirmed(
					r2.p.channelId,
					record1 as never
				);
				// In the window, depth follows record 1 (v1.1 item 1).
				setFundingDepth(r2, G, r2.p.fundingTxid, false);
				setFundingDepth(r2, G, record1, false);
				plantClose(r2, G, record1Outpoint);
				setFundingDepth(r2, G, r2.p.fundingTxid, true);
				expect(
					depthGates(r2, G),
					"window: G's depth with record 1 off and the opening at depth"
				).to.deep.equal([[gate, false]]);
				expect(
					closeKept(r2, G),
					"window: G's close of record 1 survives while record 1 is not at depth"
				).to.equal(true);
				(
					r2.p.managers[G] as unknown as {
						finalObservedClose: Map<string, unknown>;
					}
				).finalObservedClose.delete(r2.p.id);
				setFundingDepth(r2, G, record1, true);
				r2.p.managers[G].observeFinalFunding(r2.p.id, record1, r.height, false);
				// ACL entryOf skips the confirmed entry: G's lock, which K
				// never gets, is what G's TLV 5 names.
				r2.p.link.drop(lockFrom(G), true);
				expect(await lockSide(r2, G), 'G locks').to.equal('ok');
				const names = await tlv5Names(r2);
				expect(
					names[G],
					"G's TLV 5 names the second candidate after its lock"
				).to.equal(r2.cand);
				// Record 2 adopted, its confirmation held at G (v1.2 item 1(a)).
				const confirm = deferred();
				r2.p.hosts[G].lockConfirm = (): Promise<void> => confirm.promise;
				expect(await lockSide(r2, K), 'K locks').to.equal('ok');
				expect(await lockSide(r2, G), 'G locks again').to.equal('ok');
				expect(adopted(r2, G), 'G adopts record 2').to.equal(true);
				expect(
					confirmedRows(r2, G).filter((c) => c.digest === r2.digest),
					"G's confirmation of record 2 is held"
				).to.deep.equal([]);
				setFundingDepth(r2, G, r2.p.fundingTxid, false);
				setFundingDepth(r2, G, r2.cand, false);
				setFundingDepth(r2, G, record1, true);
				expect(
					depthGates(r2, G),
					"adopted, unconfirmed: G's depth with record 1 at depth and record 2 off"
				).to.deep.equal([[gate, true]]);
				setFundingDepth(r2, G, record1, false);
				setFundingDepth(r2, G, r2.cand, true);
				setFundingDepth(r2, G, r2.p.fundingTxid, true);
				plantClose(r2, G, record1Outpoint);
				expect(
					depthGates(r2, G),
					"adopted, unconfirmed: G's depth with record 1 off and record 2 at depth"
				).to.deep.equal([[gate, false]]);
				expect(
					closeKept(r2, G),
					"adopted, unconfirmed: G's close of record 1 survives record 2's depth"
				).to.equal(true);
				(
					r2.p.managers[G] as unknown as {
						finalObservedClose: Map<string, unknown>;
					}
				).finalObservedClose.delete(r2.p.id);
				setFundingDepth(r2, G, record1, true);
				r2.p.managers[G].observeFinalFunding(r2.p.id, record1, r.height, false);
				r2.p.managers[G].observeFinalFunding(
					r2.p.id,
					r2.cand,
					r2.height,
					false
				);
				confirm.resolve();
				await settleLong(r2.p);
				for (const i of [0, 1] as const)
					expect(
						confirmedRows(r2, i).filter((c) => c.digest === r2.digest),
						'side ' + i + ' confirms record 2'
					).to.have.length(1);
				// After the confirmation: a start watches both records' fundings,
				// and record 2's spend of record 1 is lineage, live and after it.
				const record2 = candidateTx(r2);
				const spend = (when: string): void => {
					const m = r2.p.managers[K];
					m.handleFundingSpent(
						r2.p.channelId,
						record2,
						r2.height,
						SCRIPT,
						10,
						undefined,
						undefined,
						undefined,
						{ txid: record1, outputIndex: r.candIndex }
					);
					expect(closeOf(m, r2.p.id), when + ': K records no close').to.equal(
						undefined
					);
					expect(
						lineageSpend(
							m,
							r2.p.id,
							{ txid: record1, outputIndex: r.candIndex },
							r2.cand
						),
						when + ": record 2's spend of record 1 is lineage"
					).to.equal(true);
				};
				spend('live');
				await r2.p.restart(K);
				const after = captureWatches(r2.p.managers[K], r2.p.id);
				r2.p.managers[K].restoreFinalOpeningBroadcasts();
				await settleLong(r2.p);
				const depth = r2.p.stores[K].loadFinalOpening(r2.p.id)!.minimumDepth;
				expect(
					after
						.filter((w) => w.txid === record1)
						.map((w) => [w.index, w.depth]),
					"K's start watches record 1's funding once, at the opening's depth"
				).to.deep.equal([[r.candIndex, depth]]);
				expect(
					after.filter((w) => w.txid === r2.cand).length,
					"K's start watches record 2's funding once"
				).to.equal(1);
				spend('after a restart');
			});

		it('E3 (d). an era 0 asset splice parent between the adoption and the confirmation, after a restart: the depth follows the splice by the asset splice gate (v1.2 item 1(d))', async () => {
			const { r } = await splicedAssetRun(s);
			const G = r.G;
			r.p.hosts[G].lockConfirm = (): Promise<void> => never();
			await lockBoth(r);
			expect(adopted(r, G), 'G adopts').to.equal(true);
			expect(confirmedRows(r, G), "G's confirmation is held").to.deep.equal([]);
			await r.p.restart(G);
			r.p.managers[G].handleNewBlock(r.chain.tipHeight);
			r.p.managers[G].restoreFinalOpeningBroadcasts();
			await settleLong(r.p);
			setFundingDepth(r, G, r.p.fundingTxid, false);
			setFundingDepth(r, G, r.cand, false);
			setFundingDepth(r, G, r.parent, true);
			expect(
				depthGates(r, G),
				'G after a restart: the asset splice at depth gives depth, by the asset splice gate'
			).to.deep.equal([['assetSpliceSpendable', true]]);
			setFundingDepth(r, G, r.parent, false);
			setFundingDepth(r, G, r.p.fundingTxid, true);
			expect(
				depthGates(r, G),
				'G after a restart: the opening at depth and the asset splice not gives none'
			).to.deep.equal([['assetSpliceSpendable', false]]);
		});

		for (const kind of PAIRS)
			it(`E3 (e) (${kind} opening). in the second window, the second candidate in the mempool on record 1 at depth, then record 1's and the opening's depth forgotten: each side's depth is held by the release, by record 1's gate (v1.2 item 1)`, async () => {
				const r = await adoptedOnce(kind);
				const { r2 } = await convertAgain(r, ' E3e ' + kind);
				expect(
					r2.parent,
					"the second conversion's parent is record 1"
				).to.equal(r.cand);
				const gate = RECORD1_GATE[kind];
				for (const i of [r2.G, r2.K]) {
					setFundingDepth(r2, i, r2.p.fundingTxid, false);
					candidateInMempool(r2, i);
					expect(
						depthGates(r2, i),
						'side ' +
							i +
							": the depth is held by the release, by record 1's gate"
					).to.deep.equal([[gate, true]]);
				}
			});
	});

	describe('E6. a release whose parent outpoint does not read (v1.3 item 1)', () => {
		it("E6 (a) with a record (plain opening, the second window): the latest record's gate is driven, and a planted close survives its watch at depth", async () => {
			const r = await adoptedOnce('plain');
			const record1 = r.cand;
			const { r2 } = await convertAgain(r, ' E6a');
			const G = r2.G;
			setFundingDepth(r2, G, r2.cand, false);
			setFundingDepth(r2, G, r2.p.fundingTxid, false);
			setFundingDepth(r2, G, record1, true);
			plantClose(r2, G, record1 + ':' + r.candIndex);
			unreadableParent(r2, G);
			expect(
				depthGates(r2, G),
				"G: the latest record's gate, the asset splice gate, at its watch's depth"
			).to.deep.equal([['assetSpliceSpendable', true]]);
			expect(
				closeKept(r2, G),
				"G: the close survives the latest record's watch at depth"
			).to.equal(true);
		});

		for (const kind of PAIRS)
			it(`E6 (b) with no record (${kind} pair, the first window): the base's gate at the opening's depth, which clears a planted close`, async () => {
				const r = await lockRun(s, kind);
				const G = r.G;
				setFundingDepth(r, G, r.cand, false);
				setFundingDepth(r, G, r.p.fundingTxid, true);
				plantClose(r, G, r.p.fundingTxid + ':' + r.parentIndex);
				unreadableParent(r, G);
				expect(
					depthGates(r, G),
					"G: the base's gate for the opening, at depth"
				).to.deep.equal([
					[kind === 'plain' ? 'fundingDepth' : 'assetFundingSpendable', true]
				]);
				expect(
					closeKept(r, G),
					"G: the base clears the close at the opening's depth"
				).to.equal(false);
			});
	});

	describe("E7. a record's close and its depth, with no release (5a's record path)", () => {
		for (const kind of PAIRS)
			it(`E7 (${kind} opening). a planted close is cleared by the record's watch at depth, and kept when only the lock-depth rule gives the depth`, async () => {
				const r = await adoptedOnce(kind);
				const G = r.G;
				const gate = RECORD1_GATE[kind];
				const outpoint = r.cand + ':' + r.candIndex;
				setFundingDepth(r, G, r.p.fundingTxid, false);
				setFundingDepth(r, G, r.cand, true);
				plantClose(r, G, outpoint);
				expect(
					depthGates(r, G),
					"G: the record's watch at depth gives depth, by its gate"
				).to.deep.equal([[gate, true]]);
				expect(
					closeKept(r, G),
					"G: the record's watch at depth clears the close"
				).to.equal(false);
				setFundingDepth(r, G, r.cand, false);
				r.p.managers[G].observeFinalFunding(r.p.id, r.cand, r.height, false);
				plantClose(r, G, outpoint);
				expect(
					depthGates(r, G),
					'G: the lock-depth rule alone gives depth, by the same gate'
				).to.deep.equal([[gate, true]]);
				expect(
					closeKept(r, G),
					'G: the lock-depth rule keeps the close'
				).to.equal(true);
			});
	});

	describe('E4. reestablish across two conversions, on the record validators (3.5)', () => {
		for (const kind of PAIRS) {
			it(`E4 (${kind} opening). the peer's TLV 5 naming record 1, the second conversion's parent, after our record 2 is accepted with no failure and no exit`, async () => {
				const r = await adoptedOnce(kind);
				const { r2 } = await convertAgain(r, ' E4a ' + kind);
				const G = r2.G;
				const K = r2.K;
				r2.p.hosts[G].lockConfirm = (): Promise<void> => never();
				// The peer's lock reaches G while K itself has not locked.
				r2.p.link.inject(
					K,
					MessageType.SPLICE_LOCKED,
					spliceLockedFor(r2, r2.cand)
				);
				await settleLong(r2.p);
				expect(await lockSide(r2, G), 'G locks').to.equal('ok');
				expect(adopted(r2, G), 'G has record 2').to.equal(true);
				expect(adopted(r2, K), 'K has not adopted').to.equal(false);
				const marks = [marksOf(r2, 0), marksOf(r2, 1)];
				const names = await tlv5Names(r2);
				expect(names[K], "K's TLV 5 names record 1, the parent").to.equal(
					r2.parent
				);
				quietReestablish(r2, G, marks[G]);
				quietReestablish(r2, K, marks[K]);
				expect(r2.p.link.connected, 'still connected').to.equal(true);
			});

			for (const confirmed of [true, false])
				it(`E4 (${kind} opening, ${
					confirmed ? 'confirmed' : 'unconfirmed'
				}). the second conversion's mixed window (record 2 on one side, a lock without adoption on the other): the reestablish fails nothing and broadcasts no exit, then both adopt and confirm, and a reestablish after it fails nothing`, async () => {
					const r = await adoptedOnce(kind);
					const { r2 } = await convertAgain(r, ' E4b ' + kind + confirmed);
					const G = r2.G;
					const K = r2.K;
					const confirm = deferred();
					if (!confirmed)
						r2.p.hosts[G].lockConfirm = (): Promise<void> => confirm.promise;
					expect(await lockSide(r2, K), 'K locks').to.equal('ok');
					r2.p.link.cutAt(lockFrom(G));
					expect(await lockSide(r2, G), 'G locks').to.equal('ok');
					expect(adopted(r2, G), 'G has record 2').to.equal(true);
					expect(adopted(r2, K), 'K has not adopted').to.equal(false);
					r2.p.link.clearRules();
					let marks = [marksOf(r2, 0), marksOf(r2, 1)];
					await tlv5Names(r2);
					quietReestablish(r2, G, marks[G]);
					quietReestablish(r2, K, marks[K]);
					if (!confirmed) {
						confirm.resolve();
						await settleLong(r2.p);
					}
					expect(await lockSide(r2, K), 'K locks again').to.equal('ok');
					expect(await lockSide(r2, G), 'G locks again').to.equal('ok');
					for (const i of [G, K]) {
						expect(adopted(r2, i), 'side ' + i + ' adopts').to.equal(true);
						expect(
							confirmedRows(r2, i).filter((c) => c.digest === r2.digest),
							'side ' + i + ' confirms'
						).to.have.length(1);
					}
					marks = [marksOf(r2, 0), marksOf(r2, 1)];
					const names = await tlv5Names(r2);
					expect(
						names,
						"after it both TLV 5 name record 2's funding"
					).to.deep.equal([r2.cand, r2.cand]);
					quietReestablish(r2, G, marks[G]);
					quietReestablish(r2, K, marks[K]);
				});
		}
	});

	describe('E5. claims across eras after two adoptions (v1.1 item 10)', () => {
		for (const kind of PAIRS)
			it(`E5 (era 1 ${
				kind === 'plain'
					? 'asset on a plain opening'
					: 'plain on an asset opening'
			}). a revoked era 1 commitment is punished on every value output by era 1's builder, and the last era 1 commitment (the second conversion's parent at N), published after the second adoption, is claimed by its branch, each through the start's watch of record 1's funding`, async () => {
				const r = await adoptedOnce(kind);
				const i = r.K;
				const peer = other(i);
				const era1 = kind === 'plain' ? 'asset' : 'plain';
				const revoked = bitcoin.Transaction.fromBuffer(exitOn(r, peer, r.cand));
				await expectPayment(r, r.G, 'E5 era 1 payment');
				const { r2 } = await convertAgain(r, ' E5 ' + kind);
				const last = bitcoin.Transaction.fromBuffer(
					exitOn(r2, peer, r2.parent)
				);
				expect(
					last.getId(),
					'the last era 1 commitment is not the revoked one'
				).to.not.equal(revoked.getId());
				await adoptBoth(r2);
				await r2.p.restart(i);
				const m = r2.p.managers[i];
				const watches = captureWatches(m, r2.p.id);
				m.handleNewBlock(r2.chain.tipHeight);
				m.restoreFinalOpeningBroadcasts();
				await settleLong(r2.p);
				const watch = watches.find((w) => w.txid === r.cand);
				expect(watch, "side K's start watches record 1's funding").to.not.equal(
					undefined
				);
				const record1 = candidateTx(r);
				for (const [label, commitment] of [
					['revoked', revoked],
					['last', last]
				] as const) {
					const w = await spendWatch(
						m,
						r2.p.channelId,
						watch!,
						[record1, commitment],
						[
							{ txid: record1.getId(), height: r.height },
							{ txid: commitment.getId(), height: r2.chain.tipHeight }
						],
						r2.chain.tipHeight + 1,
						dispatcher(r2.p.stores[i], r2.p.roots[i])
					);
					try {
						const built = w.built.find((b) => b.parent === commitment.getId());
						expect(built, label + ': a claim build').to.not.equal(undefined);
						const outputs = built!.claims
							.map((c) => c.outputIndex)
							.sort((a, b) => a - b);
						if (label === 'revoked')
							expect(
								outputs,
								'side K punishes every value output of the revoked era 1 commitment'
							).to.deep.equal(valueOutputs(commitment));
						else
							expect(
								outputs.length,
								'side K claims its output of the last era 1 commitment'
							).to.be.greaterThan(0);
						expect(
							built!.claims.filter(assetReporting).length,
							label + ": by era 1's builder (" + era1 + ')'
						).to.equal(era1 === 'asset' ? built!.claims.length : 0);
					} finally {
						w.stop();
					}
				}
			});
	});
});
