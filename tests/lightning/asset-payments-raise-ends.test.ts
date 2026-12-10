/**
 * #2187 Step 6b2, contract section 9 with v1.1 MUST-2: the raises end when
 * the claim or another spend of its output is in a block, and nothing is
 * released: the coins keep their pledges until they expire (section 2.7),
 * on the test chain (helpers/asset-payments-raise.ts). Claims and children
 * a case confirms are mined through `mineSpend` (v1.1 NIT-8).
 *
 * - E1: C1 to child 0, both mined at h + 7: from h + 7 to h + 9 nothing
 *   sent spending the claim's outputs, and no release.
 * - E2: child 0 dropped, the claim mined alone at h + 7: no child after;
 *   the change frozen at h + 7, refused to a direct selection 61 minutes
 *   on and taken after h + 13 (#2187 Step 6c1: held until 6 deep).
 * - E3: K1's world to child 1 (coins 6,000, 6,000 and 4,100 and a pass
 *   at h + 7 since #2187 Step 6c3, section 8's recipe); the claim and
 *   child 1 dropped, a stand-in
 *   spend of the HTLC output mined at t: no child after, no release; the
 *   6,000 coin held (the top's other input, #2187 Step 6c1), frozen and
 *   refused to a direct selection at t + 2; R's claim coin's freeze as it
 *   was before t.
 * - E4: E1, then a crash at h + 8: nothing sent after the restart.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import type { IOutpoint } from './helpers/asset-payments-sponsor';
import {
	children,
	pointOf,
	raiseWorld,
	selectDirect,
	stall,
	stalledClaim,
	type IRaiseWorld
} from './helpers/asset-payments-raise';

/** Side i's published spends of an output of `tx`. */
const spendsOf = (c: IRaiseWorld, i: 0 | 1, tx: Transaction): Transaction[] =>
	c
		.published(i)
		.filter((t) => t.ins.some((x) => pointOf(x).startsWith(tx.getId() + ':')));

const point = (text: string): IOutpoint => {
	const [txid, index] = text.split(':');
	return { txid, index: Number(index) };
};

describe('Routed asset payments: the end of the raises of a sponsored asset HTLC claim (#2187 Step 6b2, section 9 with v1.1, E1 to E4)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-raise-ends-');
	let c: IRaiseWorld | undefined;
	afterEach(() => {
		c?.close();
		c = undefined;
		s.release();
	});

	/** C1 to child 0, then the claim and child 0 mined at h + 7 through the book. */
	async function minedAtSeven(w: IRaiseWorld): Promise<{
		claim: Transaction;
		h: number;
		at: IOutpoint;
	}> {
		const R = w.R;
		const { claim, h, at, change } = await stalledClaim(w);
		await stall(w, h + 6, { skip: true });
		expect(children(w, R, claim), 'child 0').to.have.length(1);
		expect(await w.mineSpend(R, at)).to.equal(h + 7);
		expect(await w.mineSpend(R, change)).to.equal(h + 7);
		return { claim, h, at };
	}

	it("E1. C1 to child 0, both mined at h + 7: to h + 9 nothing sent spending the claim's outputs, no release", async () => {
		await withPaymentsSwitch(async () => {
			c = await raiseWorld(s, { generation: 5, coins: { R: [50_000] } });
			const R = c.R;
			const { claim, h } = await minedAtSeven(c);
			const sent = spendsOf(c, R, claim).length;
			await c.advanceTo(h + 8);
			await c.advanceTo(h + 9);
			expect(spendsOf(c, R, claim)).to.have.length(sent);
			expect(children(c, R, claim)).to.have.length(1);
			expect(c.releases[R]).to.deep.equal([]);
		});
	});

	it('E2. child 0 dropped, the claim mined alone at h + 7: no child after; the change frozen, refused to a direct selection 61 minutes on, taken after h + 13', async () => {
		const realNow = Date.now;
		try {
			await withPaymentsSwitch(async () => {
				c = await raiseWorld(s, { generation: 5, coins: { R: [50_000] } });
				const R = c.R;
				const { claim, h, at, change } = await stalledClaim(c);
				await stall(c, h + 6, { skip: true });
				const [k] = children(c, R, claim);
				expect(k, 'child 0').to.not.equal(undefined);
				c.drop(R, k.getId());
				expect(await c.mineSpend(R, at)).to.equal(h + 7);
				expect(c.frozen(R, change)).to.equal(true);
				await c.advanceTo(h + 8);
				await c.advanceTo(h + 9);
				expect(children(c, R, claim)).to.have.length(1);
				expect(c.releases[R]).to.deep.equal([]);
				expect(c.frozen(R, change)).to.equal(true);
				Date.now = (): number => realNow() + 61 * 60_000;
				// #2187 Step 6c1 (2.2, 3.3): the change is held until the HTLC
				// output is 6 deep, its pledge's expiry notwithstanding.
				const [held] = await selectDirect(c, R, 1_000n, 2_500, {
					confirmedOnly: true
				});
				expect(held).to.match(
					/^refused: insufficient wallet funds for fee-bump: /
				);
				await c.advanceTo(h + 13);
				expect(
					await selectDirect(c, R, 1_000n, 2_500, { confirmedOnly: true })
				).to.deep.equal([`${claim.getId()}:1`]);
			});
		} finally {
			Date.now = realNow;
		}
	});

	it("E3. K1's world to child 1, the claim and child 1 dropped, a stand-in mined at t: no child after, no release; the 6,000 coin held and refused; R's claim coin's freeze as before t", async () => {
		await withPaymentsSwitch(async () => {
			c = await raiseWorld(s, {
				generation: 5,
				coins: { R: [6_000, 6_000, 4_100] }
			});
			const R = c.R;
			const { claim, h, parent, at } = await stalledClaim(c);
			const claimCoin = point(pointOf(claim.ins[1]));
			await stall(c, h + 6, { skip: true });
			// #2187 Step 6c3 (1.5): the count falls a pass after child 0.
			await stall(c, h + 7);
			await stall(c, h + 12, { skip: true });
			const [, k1] = children(c, R, claim);
			expect(k1, 'child 1').to.not.equal(undefined);
			const six = pointOf(k1.ins[1]);
			// The prune after child 1 spent the coin.
			await selectDirect(c, R, 100_000n, 2_500, { confirmedOnly: true });
			c.drop(R, k1.getId());
			c.drop(R, claim.getId());
			const was = c.frozen(R, claimCoin);
			const t = await c.standIn(parent, at.index);
			await c.advanceTo(t + 1);
			await c.advanceTo(t + 2);
			expect(children(c, R, claim)).to.have.length(2);
			expect(c.releases[R]).to.deep.equal([]);
			expect(c.frozen(R, claimCoin)).to.equal(was);
			// #2187 Step 6c1 (2.2, 3.3): the top's other input is held until
			// the HTLC output is 6 deep, so it is frozen and refused at t + 2.
			expect(c.frozen(R, point(six))).to.equal(true);
			expect(
				await selectDirect(c, R, 9_000n, 2_500, { confirmedOnly: true })
			).to.not.include(six);
		});
	});

	it('E4. E1, then a crash at h + 8: nothing sent after the restart', async () => {
		await withPaymentsSwitch(async () => {
			c = await raiseWorld(s, { generation: 5, coins: { R: [50_000] } });
			const R = c.R;
			const { claim, h, at } = await minedAtSeven(c);
			await c.advanceTo(h + 8);
			const n = c.published(R).length;
			await c.crash(R);
			await c.advanceTo(h + 9);
			await c.advanceTo(h + 10);
			const after = c.published(R).slice(n);
			expect(
				after.filter(
					(t) =>
						t.ins.some((x) => pointOf(x) === `${at.txid}:${at.index}`) ||
						t.ins.some((x) => pointOf(x).startsWith(claim.getId() + ':'))
				)
			).to.deep.equal([]);
			expect(children(c, R, claim)).to.have.length(1);
		});
	});
});
