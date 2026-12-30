/**
 * #2151 Step 5c2b1, contract sections 3 and 6 with amendments v1.1 item 6
 * and v1.2 item 1: depth and the transport's deadlines for an in-era asset
 * splice.
 *
 * - K5 (P3 and P4): after an in-era splice is adopted, a restart, and the
 *   record's funding reported with no height and its depth forgotten, as
 *   the watcher does once the child spends it: `assetUpdateHeight` follows
 *   the child, the depth is driven by the child's availability through
 *   the asset gate, and a payment goes.
 * - K7 (P3): an in-era begin with an HTLC pending counts toward the
 *   transport's capacity cap, and expires at its HTLC deadline. At its
 *   end a hold alone keeps the record's own path (the diff review's
 *   NOTE-1): the gate off, and the record's watch clears a close.
 * - M3, M9, M11 and M12 (the 5c2b1 mutation checks, P3): after the
 *   adoption and a restart, with the record's funding and the child's
 *   watch at depth, the child is unavailable and the asset gate off until
 *   the coordinator observes it (section 3, and section 6's availability
 *   term); once observed, losing the child's depth alone turns the gate
 *   off (its watch term), and the child's watch at depth alone clears a
 *   close (its close clearing).
 * - The diff review's SHOULD-2 and SHOULD-1, at K5's end: a conversion's
 *   hold planted with the child's coordinator state untouched turns the
 *   asset gate off, and the listing keeps the hold's own flag (ERRORED,
 *   balances listed); the era's own `reconcile` of the child with it
 *   is data loss (balances zero).
 * - NOTE-1 (P3, two cases): era 0's rule for the asset gate. While side
 *   0's adopted child awaits its import the gate is off, though the
 *   record's funding is at depth, and on once the retried import lands;
 *   under the era's own `reconcile` of a pending child, with no child
 *   imported, the gate is off too.
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { plant } from './helpers/conversion-funding';
import { STUB_COIN, type IWireMessage } from './helpers/conversion-managers';
import { spent, strangerOn } from './helpers/conversion-two-exits';
import { ChannelState } from '../../src/lightning/channel/types';
import {
	addAssetHtlc,
	adoptBoth,
	assetEraSplice,
	closeKept,
	convertAgain,
	depthGates,
	expectPayment,
	forgetFunding,
	fundAssetEraSplice,
	importedOf,
	listingOf,
	lockRun,
	observeAssetChild,
	observeAssetChildRefusingImport,
	plantClose,
	restartOver,
	setFundingDepth,
	settleLong,
	startAssetEraSplice,
	updateHeightOf,
	type ILockRun
} from './helpers/conversion-lock';

/**
 * A conversion's hold on side i: its `reconcile` after the adoption,
 * planted as reorg-3's J cases plant it; the manager's memo of the hold is
 * read again, as the conversion lock's `reconciled` step makes it.
 */
function plantHold(r: ILockRun, i: 0 | 1): void {
	plant(r.p.stores[i], r.p.id, {
		kind: 'conversion-lock',
		digest: r.digest,
		event: {
			kind: 'reconcile',
			terms: {
				channelId: r.p.id,
				txid: r.cand,
				outputIndex: r.candIndex,
				finalDigest: r.digest,
				minimumDepth: r.depth
			}
		}
	});
	(
		r.p.managers[i] as unknown as { conversionHolds: Map<string, boolean> }
	).conversionHolds.delete(r.p.id);
}

/** A private member of side i's asset splice transport, called. */
function transportCall<R>(
	r: ILockRun,
	i: 0 | 1,
	name: string,
	...args: unknown[]
): R {
	const t = (
		r.p.managers[i] as unknown as { assetSplice?: Record<string, unknown> }
	).assetSplice;
	expect(t, 'side ' + i + ' has an asset splice transport').to.not.equal(
		undefined
	);
	return (t![name] as (...a: unknown[]) => R).apply(t, args);
}

/** The P3 asset record (a plain opening converted to asset), adopted. */
async function p3(s: ReturnType<typeof scratch>): Promise<ILockRun> {
	const r = await lockRun(s, 'plain');
	await adoptBoth(r);
	return r;
}

/** The P4 asset record (an asset opening, to plain, back to asset), adopted. */
async function p4(
	s: ReturnType<typeof scratch>,
	label: string
): Promise<ILockRun> {
	const r = await lockRun(s, 'asset');
	await adoptBoth(r);
	const { r2 } = await convertAgain(r, ' ' + label);
	await adoptBoth(r2);
	return r2;
}

/**
 * K5 on `r`: a round, an in-era splice adopted, a restart (every depth pin
 * restarts first), the child observed again, then the record's funding
 * forgotten as the watcher does: the update height follows the child, the
 * asset gate is driven by the child, and a payment goes.
 */
async function expectChildDepth(r: ILockRun, label: string): Promise<void> {
	await expectPayment(r, r.G, label + ' a round in the era');
	const child = await assetEraSplice(r, label);
	await restartOver(r, [
		[r.cand, r.height],
		[child.txid, child.height!]
	]);
	await observeAssetChild(r, child);
	for (const i of [0, 1] as const) forgetFunding(r, i, r.cand);
	await settleLong(r.p);
	for (const i of [0, 1] as const) {
		expect(
			updateHeightOf(r, i),
			label +
				': side ' +
				i +
				"'s asset update height follows the child, the record forgotten"
		).to.equal(r.chain.tipHeight);
		expect(
			depthGates(r, i),
			label +
				': side ' +
				i +
				"'s depth by the child's availability, through the asset gate"
		).to.deep.equal([['assetSpliceSpendable', true]]);
	}
	await expectPayment(r, r.K, label + ' with the record forgotten');
	// The hold (diff review SHOULD-2), with the child's coordinator state
	// untouched.
	for (const i of [0, 1] as const) {
		plantHold(r, i);
		expect(
			depthGates(r, i),
			label + ': side ' + i + "'s asset gate is off under the hold"
		).to.deep.equal([['assetSpliceSpendable', false]]);
		const held = listingOf(r, i);
		expect(
			{
				state: held.state,
				balance: BigInt(String(held.localBalanceMsat)) > 0n
			},
			label +
				': side ' +
				i +
				"'s listing keeps the hold's own flag, its balances listed (SHOULD-1)"
		).to.deep.equal({ state: ChannelState.ERRORED, balance: true });
		// The era's own `reconcile` of the child, beside the hold.
		const store = r.p.stores[i];
		store.appendAssetSpliceEvent(r.p.id, store.readAssetSpliceJournal(r.p.id), {
			kind: 'asset-splice-lock',
			event: {
				kind: 'reconcile',
				terms: {
					channelId: r.p.id,
					txid: child.txid,
					outputIndex: child.index,
					finalDigest: child.digest,
					minimumDepth: child.depth
				}
			}
		});
		const lost = listingOf(r, i);
		expect(
			{ state: lost.state, balance: String(lost.localBalanceMsat) },
			label +
				': side ' +
				i +
				"'s listing is data loss under the era's own reconcile and the hold (SHOULD-1)"
		).to.deep.equal({ state: ChannelState.ERRORED, balance: '0' });
	}
}

describe('Asset splices on a converted channel 3 (#2151 Step 5c2b1, sections 3 and 6)', function () {
	this.timeout(180000);
	const s = scratch('conversion-asset-era-3-');
	after(() => s.release());
	afterEach(() => {
		STUB_COIN.salt = '';
	});

	it("K5 (P3). after the adoption, a restart and the record's depth forgotten as the watcher does: the update height follows the child, the asset gate is driven by the child, and a payment goes (section 6, v1.1 item 6, v1.2 item 1)", async () => {
		await expectChildDepth(await p3(s), 'K5 P3');
	});

	it('K5 (P4). the same on an asset opening, to plain, back to asset', async () => {
		await expectChildDepth(await p4(s, 'K5 P4'), 'K5 P4');
	});

	it("M3, M9, M11 and M12 (P3), the 5c2b1 mutation checks. after the adoption and a restart, with the record's funding and the child's watch at depth: the child is unavailable and the asset gate off until the coordinator observes it; then the child's depth lost alone turns the gate off, and the child's watch at depth alone clears a close (sections 3 and 6)", async () => {
		const r = await p3(s);
		await expectPayment(r, r.G, 'M3 a round in the era');
		const child = await assetEraSplice(r, 'M3');
		await restartOver(r, [
			[r.cand, r.height],
			[child.txid, child.height!]
		]);
		const gate = (i: 0 | 1, label: string, on: boolean): void => {
			expect(depthGates(r, i), label + ': side ' + i).to.deep.equal([
				['assetSpliceSpendable', on]
			]);
		};
		for (const i of [0, 1] as const) {
			const m = r.p.managers[i];
			expect(
				[
					m.isAssetSpliceFundingAvailable(r.p.id, r.cand),
					m.isAssetSpliceFundingAvailable(r.p.id, child.txid)
				],
				'M3: side ' +
					i +
					"'s record funding is at depth and available, the child not before the coordinator observes it"
			).to.deep.equal([true, false]);
			gate(
				i,
				"M12: the child's watch at depth before the coordinator observes it gives no depth",
				false
			);
		}
		await observeAssetChild(r, child);
		for (const i of [0, 1] as const) {
			expect(
				r.p.managers[i].isAssetSpliceFundingAvailable(r.p.id, child.txid),
				'M3: side ' + i + "'s child is available once observed"
			).to.equal(true);
			gate(i, 'the child observed and at depth gives depth', true);
		}
		for (const i of [0, 1] as const) {
			const m = r.p.managers[i];
			m.forgetFinalFundingConfirmation(r.p.channelId, child.txid);
			expect(
				m.isAssetSpliceFundingAvailable(r.p.id, child.txid),
				'M11: side ' + i + "'s child stays available with its depth lost"
			).to.equal(true);
			gate(i, "M11: the child's depth lost alone gives no depth", false);
			plantClose(r, i, child.outpoint);
			expect(closeKept(r, i), 'M9: side ' + i + ' holds a close').to.equal(
				true
			);
			m.handleFundingConfirmed(r.p.channelId, child.txid as never);
			expect(
				closeKept(r, i),
				'M9: side ' + i + "'s close is cleared by the child's watch at depth"
			).to.equal(false);
			gate(i, "the child's watch at depth again gives depth", true);
			// A block takes the child's place with a close of the record's
			// funding, and the child's watch has not read it yet (#2364).
			const parent = { txid: r.cand, outputIndex: r.candIndex };
			spent(r, i, strangerOn(parent), child.height!, parent);
			gate(i, "the child's depth from before a confirmed close", false);
			expect(
				closeKept(r, i),
				'side ' +
					i +
					"'s confirmed close is kept over the child's earlier depth"
			).to.equal(true);
			m.observeFinalFunding(r.p.id, child.txid, child.height!, false);
			expect(
				closeKept(r, i),
				'side ' + i + "'s close is cleared by the child's next report"
			).to.equal(false);
			gate(i, "the child's next report gives depth", true);
		}
	});

	it("NOTE-1 (P3), diff review. side 0's adopted child awaits its import: the asset gate is off, though the record's funding is at depth, and on once the retried import lands (era 0's rule, section 6)", async () => {
		const r = await p3(s);
		await expectPayment(r, r.G, 'NOTE-1 a round in the era');
		const child = await fundAssetEraSplice(r, 'NOTE-1');
		await observeAssetChildRefusingImport(r, child, 'NOTE-1');
		expect(
			[depthGates(r, 0), depthGates(r, 1)],
			"NOTE-1: side 0's gate is off while its import is awaited; side 1's follows its imported child"
		).to.deep.equal([
			[['assetSpliceSpendable', false]],
			[['assetSpliceSpendable', true]]
		]);
		await r.p.managers[0].retryAssetSpliceLocks(r.p.id);
		await settleLong(r.p);
		expect(
			importedOf(r, 0),
			"NOTE-1: side 0's retried import lands"
		).to.include(child.txid);
		expect(
			depthGates(r, 0),
			"NOTE-1: side 0's gate follows the imported child"
		).to.deep.equal([['assetSpliceSpendable', true]]);
	});

	it("NOTE-1 (P3), diff review. the era's own reconcile of a pending child, with no child imported: the asset gate is off, as in era 0 (section 6)", async () => {
		const r = await p3(s);
		await expectPayment(r, r.G, 'NOTE-1 b a round in the era');
		const child = await fundAssetEraSplice(r, 'NOTE-1 b');
		expect(
			depthGates(r, 0),
			"NOTE-1 b: side 0's record funding gives the depth while the child is pending"
		).to.deep.equal([['assetSpliceSpendable', true]]);
		const store = r.p.stores[0];
		store.appendAssetSpliceEvent(r.p.id, store.readAssetSpliceJournal(r.p.id), {
			kind: 'asset-splice-lock',
			event: {
				kind: 'reconcile',
				terms: {
					channelId: r.p.id,
					txid: child.txid,
					outputIndex: child.index,
					finalDigest: child.digest,
					minimumDepth: child.depth
				}
			}
		});
		expect(
			depthGates(r, 0),
			"NOTE-1 b: side 0's gate is off under the era's own reconcile"
		).to.deep.equal([['assetSpliceSpendable', false]]);
	});

	it('K7 (P3). an in-era begin with an HTLC pending counts toward the capacity cap and expires at its HTLC deadline (section 3)', async () => {
		const r = await p3(s);
		await expectPayment(r, r.G, 'K7 a round in the era');
		await addAssetHtlc(r, 0, 'K7');
		// Side 1 never hears the splice: the begin stays open.
		r.p.link.hold((m: IWireMessage): boolean => m.from === 0);
		const { out } = await startAssetEraSplice(r, 'K7');
		expect(out, 'side 0 starts the asset splice').to.equal('ok');
		const begin = r.p.stores[0]
			.readAssetSpliceJournal<{
				kind: string;
				htlcDeadline?: { expiry: number; claimHeight: number } | null;
			}>(r.p.id)
			.records.filter((x) => x.kind === 'peer-splice')
			.at(-1);
		expect(
			begin?.htlcDeadline?.expiry,
			"side 0's begin carries the HTLC's deadline"
		).to.be.a('number');
		const t = (
			r.p.managers[0] as unknown as {
				assetSplice: { inbound: Map<string, unknown> };
			}
		).assetSplice;
		const inbound = t.inbound;
		// Seven other channels' requests: the begin is the eighth attempt.
		t.inbound = new Map(
			[1, 2, 3, 4, 5, 6, 7].map((n) => [
				'ff'.repeat(31) + String(n).padStart(2, '0'),
				{ peer: 'x', htlcDeadline: null, deadline: Date.now() + 60000 }
			])
		);
		let capacity = 'ok';
		try {
			transportCall(r, 0, 'checkCapacity');
		} catch (e) {
			capacity = 'throws: ' + (e as Error).message;
		} finally {
			t.inbound = inbound;
		}
		expect(
			capacity,
			"side 0's in-era begin counts toward the transport's cap"
		).to.equal('throws: Too many unfinished asset splice attempts');
		const errors = r.p.errors[0].length;
		transportCall(
			r,
			0,
			'checkHtlcDeadlines',
			begin!.htlcDeadline!.claimHeight,
			0
		);
		await settleLong(r.p);
		const stages = r.p.stores[0]
			.readAssetSpliceJournal<{ kind: string; field?: string }>(r.p.id)
			.records.filter((x) => x.kind === 'peer-splice-stage')
			.map((x) => x.field);
		expect(stages, "side 0's begin expires at its HTLC deadline").to.include(
			'expired'
		);
		expect(
			r.p.errors[0].slice(errors),
			'side 0 reports the deadline'
		).to.include('Asset splice reached its HTLC quiescence deadline');
		r.p.link.clearRules();
		r.p.link.held.splice(0);
		// A hold alone, with no in-era child imported and none of the era's
		// own `reconcile`, keeps the record's own path (the diff review's
		// NOTE-1): the gate is off, and the record's watch at depth clears a
		// close on its funding.
		plantHold(r, 0);
		setFundingDepth(r, 0, r.cand, true);
		plantClose(r, 0, r.cand + ':' + r.candIndex);
		expect(
			[depthGates(r, 0), closeKept(r, 0)],
			"side 0's record path under a hold alone: the gate off, the close cleared by the record's watch"
		).to.deep.equal([[['assetSpliceSpendable', false]], false]);
	});
});
