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
 *   transport's capacity cap, and expires at its HTLC deadline.
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { STUB_COIN, type IWireMessage } from './helpers/conversion-managers';
import {
	addAssetHtlc,
	adoptBoth,
	assetEraSplice,
	convertAgain,
	depthGates,
	expectPayment,
	forgetFunding,
	lockRun,
	observeAssetChild,
	restartOver,
	settleLong,
	startAssetEraSplice,
	updateHeightOf,
	type ILockRun
} from './helpers/conversion-lock';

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
	});
});
