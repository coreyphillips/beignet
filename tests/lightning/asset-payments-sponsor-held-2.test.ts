/**
 * #2187 Step 6c1, contract section 10 with v1.1 (sections 2.1, 2.2 and
 * 3.3): the held coins across an eviction and a restart, the ended
 * record's write and its form, on the test chain
 * (helpers/asset-payments-held.ts). Carriers are 1,000 sat; the watcher's
 * rate is its default 10 sat/vB. Claims and children a case confirms are
 * mined through `mineSpend`.
 *
 * - H5: 6b2's K1 world (6,000, 6,000 and 4,100 with a pass at h + 7
 *   since #2187 Step 6c3, section 8's recipe) to child 1, the claim and
 *   child 1 dropped and a stand-in of the HTLC output mined at t: the 6,000 coin and the change
 *   frozen to t + 5 and refused to a selection (6b2's eviction window
 *   closed); released at t + 6.
 * - H6 (generations 5 and 6): H2 with `crash(R)` at h + 10: held after
 *   the restart, released at h + 13.
 * - R2a (diff review R2-a): as at a restart, before the start's first
 *   block renewal, the claim's ended hook writes its record and queues no
 *   renewal; the next block renewal releases the coins.
 * - H7: the ended write throws once at h + 13: T2 reported; at h + 14
 *   written and the release lands.
 * - H8: H2: one ended record, raw the claim, through h + 15; the earlier
 *   records unchanged.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { outpointOf } from './helpers/asset-payments-sponsor';
import {
	children,
	pointOf,
	selectDirect,
	stall,
	stalledClaim
} from './helpers/asset-payments-raise';
import {
	endedKey,
	endedOf,
	held,
	heldWorld,
	linesOf,
	minedAtSeven,
	point,
	T2,
	turns,
	type IHeldWorld
} from './helpers/asset-payments-held';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

describe('Routed asset payments: the held coins across an eviction and a restart, and the ended record (#2187 Step 6c1, section 10 with v1.1, H5 to H8)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-sponsor-held-2-');
	let c: IHeldWorld | undefined;
	afterEach(() => {
		c?.close();
		c = undefined;
		s.release();
	});

	it("H5. K1's world to child 1, the claim and child 1 dropped, a stand-in mined at t: the 6,000 coin and the change frozen to t + 5, released at t + 6", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 5,
				coins: { R: [6_000, 6_000, 4_100] }
			});
			const R = c.R;
			const { claim, h, parent, at, change } = await stalledClaim(c);
			await stall(c, h + 6, { skip: true });
			// #2187 Step 6c3 (1.5): the count falls a pass after child 0.
			await stall(c, h + 7);
			await stall(c, h + 12, { skip: true });
			const [, k1] = children(c, R, claim);
			expect(k1, 'child 1').to.not.equal(undefined);
			const six = point(pointOf(k1.ins[1]));
			// A prune while child 1 spends the coin.
			await selectDirect(c, R, 100_000n, 2_500, { confirmedOnly: true });
			c.drop(R, k1.getId());
			c.drop(R, claim.getId());
			const t = await c.standIn(parent, at.index);
			await c.advanceTo(t + 1);
			expect(c.frozen(R, six), 'the 6,000 coin at t + 1').to.equal(true);
			expect(c.frozen(R, change), 'the change at t + 1').to.equal(true);
			expect(
				await selectDirect(c, R, 5_000n, 2_500, { confirmedOnly: true })
			).to.not.include(pointOf(k1.ins[1]));
			await c.advanceTo(t + 5);
			expect(c.frozen(R, six), 'at t + 5').to.equal(true);
			await c.advanceTo(t + 6);
			await turns();
			expect(endedOf(c, R, at)).to.not.equal(undefined);
			expect(c.frozen(R, six), 'at t + 6').to.equal(false);
			expect(c.frozen(R, change), 'the change at t + 6').to.equal(false);
		});
	});

	async function h6(generation: 5 | 6): Promise<void> {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation,
				coins: { R: [50_000, 20_000] }
			});
			const R = c.R;
			const { h, at, k0, group } = await minedAtSeven(c);
			await c.advanceTo(h + 10);
			await c.crash(R);
			for (const x of [h + 11, h + 12]) {
				await c.advanceTo(x);
				expect([...held(c, R)], 'held at h + ' + (x - h)).to.include.members(
					group
				);
				expect(c.frozen(R, outpointOf(k0, 0))).to.equal(true);
			}
			await c.advanceTo(h + 13);
			await turns();
			expect(endedOf(c, R, at)).to.not.equal(undefined);
			for (const g of group) expect([...held(c, R)]).to.not.include(g);
			expect(c.frozen(R, outpointOf(k0, 0))).to.equal(false);
		});
	}

	it('H6 (generation 5). H2 with crash(R) at h + 10: held after the restart, released at h + 13', async () => {
		await h6(5);
	});

	it('H6 (generation 6). as at 5', async () => {
		await h6(6);
	});

	it("R2a (diff review R2-a). an ended claim before the start's first block renewal queues no renewal; the next block renewal releases its coins", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 5,
				coins: { R: [50_000, 20_000] }
			});
			const R = c.R;
			const { claim, h, at, k0, group } = await minedAtSeven(c);
			await c.advanceTo(h + 12);
			const node = c.node(R) as Any;
			const p = node.fundingProvider;
			let renewals = 0;
			const renew = p.renewFinalOpeningPledges.bind(p);
			p.renewFinalOpeningPledges = (): Promise<void> => {
				renewals++;
				return renew();
			};
			// As at a restart, before the start's first block renewal.
			node.blockRenewalRan = false;
			const parent = c.exit(c.S);
			const [own] = c
				.claimsOf(R, parent, 10)
				.filter((x: Any) => x.outputIndex === at.index);
			(own as Any).ended(claim);
			await turns();
			expect(endedOf(c, R, at), 'the ended record').to.equal(claim.toHex());
			expect(renewals, 'no renewal from the ended hook').to.equal(0);
			expect([...held(c, R)]).to.include.members(group);
			node.retryPendingFundingBroadcasts();
			await turns();
			expect(renewals).to.equal(1);
			for (const g of group) expect([...held(c, R)]).to.not.include(g);
			expect(c.frozen(R, outpointOf(k0, 0))).to.equal(false);
		});
	});

	it('H7. the ended write throws once at h + 13: T2 reported; at h + 14 written and the release lands', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 5,
				coins: { R: [50_000, 20_000] }
			});
			const R = c.R;
			const { h, at, k0, group } = await minedAtSeven(c);
			await c.advanceTo(h + 12);
			const st = c.store(R) as unknown as Record<
				string,
				(...a: unknown[]) => unknown
			>;
			const write = st.finalSponsoredClaim.bind(st);
			let thrown = 0;
			st.finalSponsoredClaim = (...a: unknown[]): unknown => {
				if (!thrown && a[1] === endedKey(at.txid, at.index) && a[2]) {
					thrown++;
					throw new Error('test: the end write fails');
				}
				return write(...a);
			};
			try {
				await c.advanceTo(h + 13);
				await turns();
			} finally {
				delete st.finalSponsoredClaim;
			}
			expect(thrown).to.equal(1);
			expect(linesOf(c, R, T2)).to.deep.equal([
				T2 +
					'test: the end write fails (channel ' +
					c.w.p.id +
					', output ' +
					at.txid +
					':' +
					at.index +
					')'
			]);
			expect(endedOf(c, R, at)).to.equal(undefined);
			expect([...held(c, R)]).to.include.members(group);
			expect(c.frozen(R, outpointOf(k0, 0))).to.equal(true);
			await c.advanceTo(h + 14);
			await turns();
			expect(endedOf(c, R, at)).to.not.equal(undefined);
			for (const g of group) expect([...held(c, R)]).to.not.include(g);
			expect(c.frozen(R, outpointOf(k0, 0))).to.equal(false);
		});
	});

	it('H8. H2: one ended record, raw the claim, through h + 15; the earlier records unchanged', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 5,
				coins: { R: [50_000, 20_000] }
			});
			const R = c.R;
			const { claim, h, at } = await minedAtSeven(c);
			await c.advanceTo(h + 12);
			const show = (r: { template: string; raw: string }): string =>
				r.template + ' ' + r.raw;
			const before = c.records(R).map(show);
			for (const x of [h + 13, h + 14, h + 15]) {
				await c.advanceTo(x);
				await turns();
			}
			const key = endedKey(at.txid, at.index);
			const after = c.records(R);
			expect(after.filter((r) => r.template === key).map(show)).to.deep.equal([
				key + ' ' + claim.toHex()
			]);
			expect(after.filter((r) => r.template !== key).map(show)).to.deep.equal(
				before
			);
		});
	});
});
