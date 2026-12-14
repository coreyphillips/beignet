/**
 * #2151 Step 7 (contract section 11, file Y): restores in a recorded era,
 * against a plain restart of the same side.
 * - an in-era plain splice (5c2a), then a further plain splice;
 * - an in-era asset splice (5c2b, the record splice test host), then a
 *   further asset splice;
 * - a plain HTLC in flight on a plain era;
 * - an asset HTLC in flight on an asset era (ASP:519's unit form, the
 *   engine's test hosts).
 */
import { expect } from 'chai';
import type { IAssetSpliceAnchor } from '../../src/lightning/channel/asset-splice-lock';
import { assetSpliceUpdateHead } from '../../src/lightning/storage/asset-update-history';
import type { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { PAIR_HEIGHT, STUB_COIN } from './helpers/conversion-managers';
import {
	activeOf,
	addAssetHtlc,
	adoptBoth,
	assetEraSplice,
	currentTypeOf,
	eraSplice,
	importedOf,
	listingOf,
	lockRun,
	payAndSettle,
	paymentOf,
	type IAssetEraChild,
	type IEraChild
} from './helpers/conversion-lock';
import { settleLong } from './helpers/conversion-two-exits';
import {
	expectAsRestart,
	feedOf,
	frameAtBuild,
	restoreState,
	takeSource,
	type IStateRun
} from './helpers/conversion-restore';

function plainNextLocalId(store: SqliteStorage, id: string): string {
	const view = (
		store as unknown as {
			finalUpdateView(id: string): { views: { s: { nextLocalId: string } }[] };
		}
	).finalUpdateView(id);
	return String(view.views[0].s.nextLocalId);
}
const fulfilled = (out: unknown): string | undefined => {
	const o = out as { ok?: boolean; error?: string } | undefined;
	return o && o.ok === false ? o.error : undefined;
};

describe('Restore by type: in a recorded era (#2151 Step 7, file Y)', function () {
	this.timeout(240000);
	afterEach(() => {
		STUB_COIN.salt = '';
	});

	it('an asset opening converted to plain, an in-era plain splice, then a further plain splice', async () => {
		const r = await restoreState('era-plain', async (s, ev) => {
			const fh = frameAtBuild(() => s.dir(), ev.built);
			const run = await lockRun(s, 'asset', { built: fh.built });
			await adoptBoth(run);
			await payAndSettle(run, run.G, 'era pay');
			const child: IEraChild = await eraSplice(run, 'era');
			await payAndSettle(run, run.K, 'on the child');
			const snap = await takeSource(run.p, run.K, 'snapshot', s.dir());
			return {
				p: run.p,
				roles: {
					[run.p.fundingTxid]: 'opening',
					[run.parent]: 'parent',
					[run.cand]: 'cand',
					[child.txid]: 'child'
				},
				steps: [
					{ side: run.G, source: fh.frames[run.G]! },
					{ side: run.K, source: snap }
				],
				feed: feedOf(
					run.p,
					() => run.chain.tipHeight,
					() => [
						[run.cand, run.height],
						[child.txid, child.height!]
					]
				),
				after: async (): Promise<Record<string, unknown>> => {
					const out: Record<string, unknown> = {
						active: [
							activeOf(run, 0) === child.outpoint,
							activeOf(run, 1) === child.outpoint
						],
						types: [currentTypeOf(run, 0), currentTypeOf(run, 1)],
						pay: await payAndSettle(run, run.G, 'after restore')
					};
					const next = await eraSplice(run, 'era after restore');
					out.further = [
						activeOf(run, 0) === next.outpoint,
						activeOf(run, 1) === next.outpoint
					];
					out.payOnFurther = await payAndSettle(
						run,
						run.K,
						'on the next child'
					);
					return out;
				}
			} satisfies IStateRun;
		});
		expectAsRestart(r, { types: ['plain', 'plain'] });
		expect(r.restore.after?.further).to.deep.equal([true, true]);
		expect(r.restore.after?.payOnFurther).to.deep.equal({ fulfil: undefined });
	});

	it('a plain opening converted to asset, an in-era asset splice, then a further asset splice', async () => {
		const r = await restoreState('era-asset', async (s, ev) => {
			const fh = frameAtBuild(() => s.dir(), ev.built);
			const run = await lockRun(s, 'plain', { built: fh.built });
			await adoptBoth(run);
			await payAndSettle(run, run.G, 'era round');
			const child: IAssetEraChild = await assetEraSplice(run, 'asset era');
			await payAndSettle(run, run.K, 'on the child');
			const snap = await takeSource(run.p, run.K, 'snapshot', s.dir());
			const base = feedOf(
				run.p,
				() => run.chain.tipHeight,
				() => [
					[run.cand, run.height],
					[child.txid, child.height!]
				]
			);
			return {
				p: run.p,
				roles: {
					[run.p.fundingTxid]: 'opening',
					[run.parent]: 'parent',
					[run.cand]: 'cand',
					[child.txid]: 'child'
				},
				steps: [
					{ side: run.G, source: fh.frames[run.G]! },
					{ side: run.K, source: snap }
				],
				feed: async (i: 0 | 1): Promise<void> => {
					base(i);
					await run.p.managers[i].observeAssetSpliceFunding(
						run.p.id,
						child.txid,
						child.height!,
						(h: number): Promise<IAssetSpliceAnchor> =>
							run.chain.prove(child.txid, h),
						(): boolean => true
					);
				},
				after: async (): Promise<Record<string, unknown>> => {
					const out: Record<string, unknown> = {
						imported: [
							importedOf(run, 0).includes(child.txid),
							importedOf(run, 1).includes(child.txid)
						],
						active: [
							activeOf(run, 0) === child.outpoint,
							activeOf(run, 1) === child.outpoint
						],
						types: [currentTypeOf(run, 0), currentTypeOf(run, 1)],
						pay: await payAndSettle(run, run.G, 'after restore')
					};
					const next = await assetEraSplice(run, 'asset era after restore');
					out.further = [
						activeOf(run, 0) === next.outpoint,
						activeOf(run, 1) === next.outpoint
					];
					out.payOnFurther = await payAndSettle(
						run,
						run.K,
						'on the next child'
					);
					return out;
				}
			} satisfies IStateRun;
		});
		expectAsRestart(r, { types: ['asset', 'asset'] });
		expect(r.restore.after?.further).to.deep.equal([true, true]);
		expect(r.restore.after?.payOnFurther).to.deep.equal({ fulfil: undefined });
	});

	it('a plain HTLC in flight on a plain era: fulfilled once, ids not reused', async () => {
		const r = await restoreState('htlc-plain-era', async (s, ev) => {
			const fh = frameAtBuild(() => s.dir(), ev.built);
			const run = await lockRun(s, 'asset', { built: fh.built });
			await adoptBoth(run);
			await payAndSettle(run, run.G, 'era pay');
			const pm = paymentOf('in flight on the plain era');
			const id0 = plainNextLocalId(run.p.stores[run.G], run.p.id);
			const add = run.p.managers[run.G].addHtlc(
				run.p.channelId,
				1_000_000n,
				pm.hash,
				PAIR_HEIGHT + 200,
				Buffer.alloc(1366)
			);
			expect(add.ok, 'fixture: the add goes').to.equal(true);
			await settleLong(run.p);
			const snap = await takeSource(run.p, run.K, 'snapshot', s.dir());
			return {
				p: run.p,
				roles: {
					[run.p.fundingTxid]: 'opening',
					[run.parent]: 'parent',
					[run.cand]: 'cand'
				},
				steps: [
					{ side: run.G, source: fh.frames[run.G]! },
					{ side: run.K, source: snap }
				],
				feed: feedOf(
					run.p,
					() => run.chain.tipHeight,
					() => [[run.cand, run.height]]
				),
				after: async (): Promise<Record<string, unknown>> => {
					const inFlight = [0, 1].map(
						(i) => listingOf(run, i as 0 | 1).htlcCount
					);
					const out = run.p.managers[run.K].fulfillHtlc(
						run.p.channelId,
						BigInt(id0),
						pm.preimage
					);
					await settleLong(run.p);
					return {
						inFlight,
						fulfil: fulfilled(out),
						htlcCountAfter: [0, 1].map(
							(i) => listingOf(run, i as 0 | 1).htlcCount
						),
						ids: [
							id0,
							plainNextLocalId(run.p.stores[run.G], run.p.id),
							await payAndSettle(run, run.G, 'next'),
							plainNextLocalId(run.p.stores[run.G], run.p.id)
						]
					};
				}
			} satisfies IStateRun;
		});
		expectAsRestart(r, { types: ['plain', 'plain'] });
		const after = r.restore.after!;
		expect(after.inFlight).to.deep.equal([1, 1]);
		expect(after.fulfil).to.equal(undefined);
		expect(after.htlcCountAfter).to.deep.equal([0, 0]);
		const ids = after.ids as [string, string, unknown, string];
		expect(Number(ids[1])).to.equal(Number(ids[0]) + 1);
		expect(ids[2]).to.deep.equal({ fulfil: undefined });
		expect(Number(ids[3])).to.equal(Number(ids[1]) + 1);
	});

	it('an asset HTLC in flight on an asset era: fulfilled once, ids not reused', async () => {
		const r = await restoreState('htlc-asset-era', async (s, ev) => {
			const fh = frameAtBuild(() => s.dir(), ev.built);
			const run = await lockRun(s, 'plain', { built: fh.built });
			await adoptBoth(run);
			await payAndSettle(run, run.G, 'era round');
			const h = await addAssetHtlc(run, run.G, 'in flight on the asset era');
			const snap = await takeSource(run.p, run.K, 'snapshot', s.dir());
			return {
				p: run.p,
				roles: {
					[run.p.fundingTxid]: 'opening',
					[run.parent]: 'parent',
					[run.cand]: 'cand'
				},
				steps: [
					{ side: run.G, source: fh.frames[run.G]! },
					{ side: run.K, source: snap }
				],
				feed: feedOf(
					run.p,
					() => run.chain.tipHeight,
					() => [[run.cand, run.height]]
				),
				after: async (): Promise<Record<string, unknown>> => {
					const inFlight = [0, 1].map(
						(i) => listingOf(run, i as 0 | 1).htlcCount
					);
					const nextBefore = String(
						assetSpliceUpdateHead(run.p.stores[run.G], run.p.id).nextLocalId
					);
					const out = await run.p.managers[run.K].startAssetSpliceUpdate(
						run.p.channelId,
						[
							{
								kind: 'fulfill',
								offeredBy: 'peer',
								id: h.id,
								preimage: h.preimage
							}
						] as never
					);
					await settleLong(run.p);
					return {
						inFlight,
						fulfil: fulfilled(out),
						htlcCountAfter: [0, 1].map(
							(i) => listingOf(run, i as 0 | 1).htlcCount
						),
						ids: [String(h.id), nextBefore],
						next: await payAndSettle(run, run.G, 'next'),
						nextAfterNext: String(
							assetSpliceUpdateHead(run.p.stores[run.G], run.p.id).nextLocalId
						)
					};
				}
			} satisfies IStateRun;
		});
		expectAsRestart(r, { types: ['asset', 'asset'] });
		const after = r.restore.after!;
		expect(after.fulfil).to.equal(undefined);
		expect(after.htlcCountAfter).to.deep.equal([0, 0]);
		expect(after.next).to.deep.equal({ fulfil: undefined });
		const ids = after.ids as string[];
		expect(Number(ids[1])).to.equal(Number(ids[0]) + 1);
		expect(Number(after.nextAfterNext)).to.equal(Number(ids[1]) + 1);
	});
});
