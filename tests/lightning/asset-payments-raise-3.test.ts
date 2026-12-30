/**
 * #2187 Step 6b2, contract section 9 with v1.1: the coins a child keeps and
 * takes, and the wallet's waits (sections 2.4, 2.5 and 3), on the test
 * chain (helpers/asset-payments-raise.ts).
 *
 * - K1: R's coins 6,000, 6,000 and 4,100 (3,500 until #2187 Step 6c3,
 *   whose claim takes a kept 6,000 coin there and pays its first raise
 *   from the change alone). The HTLC counts 2 and the 4,100 and a 6,000
 *   coin, the smallest of the 4,030 sat size, are kept, so the claim
 *   takes the 4,100 coin, the smallest kept that pays alone (change
 *   1,510; #2187 Step 6c3, 1.2). Child 0 at h + 6 is of the change and the
 *   kept 6,000 coin (3,545 out): the change alone cannot pay the first
 *   raise, so no child of the change alone is made. One pass later the
 *   count falls (1.5) and the other 6,000 coin is free. Child 1 at h + 12
 *   `[change, 6,000, 6,000]` adds the other 6,000 coin (about 4,711 out,
 *   child 0's signatures moving it by a few vbytes); at h + 18 T6 with
 *   the wallet's refusal (have 0: no coin free or kept) and no child 2; R funded 20,000: at h + 19 child 2
 *   `[change, 6,000, 6,000, 20,000]`, the 6,000 coins restored through
 *   `spentBy` and the held change as an owned pledge, taken.
 * - K2 (v1.1 MUST-1): K1 to child 1, a prune, then the claim and child 1
 *   dropped and the claim sent again. 6b2's window, a dropped child's coin
 *   taken by another spend, is closed by the held list (#2187 Step 6c1,
 *   section 2): a direct selection is refused the held 6,000 coins; at the
 *   next two passes child 1 is not sent again; at h + 18 child 2 spends the
 *   change, child 1's two 6,000 coins and a fresh coin: since #2187 Step
 *   6c3 (1.4) a later raise reuses its own dropped children's held coins,
 *   restored by name, before a new one (was the change and a fresh coin
 *   only); the 6,000 coins stay frozen. 6b2's MUST-1 property (never restoring a
 *   coin another spend took) stays pinned at the provider by P12
 *   (wallet/wallet-fee-restore-spent.test.ts) and D1
 *   (asset-payments-raise-pins-2.test.ts).
 * - K3 (v1.1 MUST-3): C1 to child 0; at h + 7 its output is frozen and a
 *   direct selection with no options is refused it.
 * - W1: R's wallet lists no unconfirmed coin from h + 1 to h + 6: one
 *   T6 + T8 line at h + 6 and no record; listed again: child 0 at h + 7,
 *   locktime h + 7.
 * - W2: R's fee wallet taken after h + 5: at h + 6 T6 + T4, no record,
 *   nothing sent but the claim.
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
	T3,
	T4,
	T7,
	T8,
	T9,
	children,
	pointOf,
	pooled,
	raiseLines,
	raiseWorld,
	selectDirect,
	stall,
	stalledClaim,
	type IRaiseWorld
} from './helpers/asset-payments-raise';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

describe('Routed asset payments: the coins of a raise and its waits (#2187 Step 6b2, section 9 with v1.1, K1, K2, K3, W1, W2)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-raise-3-');
	let c: IRaiseWorld | undefined;
	afterEach(() => {
		c?.close();
		c = undefined;
		s.release();
	});

	it("K1. coins 6,000, 6,000, 4,100, 4,100 and a 6,000 coin kept: the claim takes 4,100 (change 1,510); child 0 [change, 6,000], child 1 [change, 6,000, 6,000], at h + 18 the wallet's refusal; funded 20,000: at h + 19 child 2 [change, 6,000, 6,000, 20,000], the 6,000 coins restored through spentBy", async () => {
		await withPaymentsSwitch(async () => {
			c = await raiseWorld(s, {
				generation: 5,
				coins: { R: [6_000, 6_000, 4_100] }
			});
			const R = c.R;
			const small = c.wallet[R].coins().find((u) => u.value === 4_100)!;
			const sixes = c.wallet[R].coins()
				.filter((u) => u.value === 6_000)
				.map((u) => `${u.tx_hash}:${u.tx_pos}`);
			const { claim, h, at } = await stalledClaim(c);
			// #2187 Step 6c3 (1.2): the smallest kept coin that pays alone.
			expect(pointOf(claim.ins[1])).to.equal(
				`${small.tx_hash}:${small.tx_pos}`
			);
			expect(claim.outs[1].value).to.equal(1_510);
			await stall(c, h + 6, { skip: true });
			let kids = children(c, R, claim);
			expect(kids).to.have.length(1);
			const sixA = pointOf(kids[0].ins[1]);
			expect(kids[0].ins.map(pointOf)).to.deep.equal([
				`${claim.getId()}:1`,
				sixA
			]);
			expect(kids[0].outs[0].value).to.equal(3_545);
			// #2187 Step 6c3 (1.5): the count falls a pass after child 0.
			await stall(c, h + 7);
			await stall(c, h + 12, { skip: true });
			kids = children(c, R, claim);
			expect(kids).to.have.length(2);
			const sixB = pointOf(kids[1].ins[2]);
			expect(kids[1].ins.map(pointOf)).to.deep.equal([
				`${claim.getId()}:1`,
				sixA,
				sixB
			]);
			expect([sixA, sixB].sort()).to.deep.equal(sixes.sort());
			// About 4,711: child 0's signatures move child 1's fee by a few vbytes.
			expect(kids[1].outs[0].value).to.be.within(4_680, 4_750);
			expect(pooled(c, R, kids[1])).to.equal(true);
			const before = raiseLines(c, R).length;
			await stall(c, h + 18, { skip: true });
			expect(children(c, R, claim)).to.have.length(2);
			const lines = raiseLines(c, R).slice(before);
			// No coin is free or kept: the wallet's own refusal, have 0.
			expect(lines).to.have.length(1);
			expect(lines[0]).to.match(
				new RegExp(
					'^Asset HTLC claim raise waits: insufficient wallet funds for fee-bump: need \\d+ sats \\(amount \\+ fee\\), have 0 sats in spendable P2WPKH UTXOs \\(channel ' +
						c.w.p.id +
						', output ' +
						at.txid +
						':' +
						at.index +
						'\\)$'
				)
			);
			for (const t of [T3, T4, T7, T8, T9])
				expect(
					lines[0].startsWith('Asset HTLC claim raise waits: ' + t)
				).to.equal(false);
			const coin = c.fund(R, 20_000);
			await stall(c, h + 19);
			kids = children(c, R, claim);
			expect(kids).to.have.length(3);
			expect(kids[2].ins.map(pointOf)).to.deep.equal([
				`${claim.getId()}:1`,
				sixA,
				sixB,
				`${coin.getId()}:0`
			]);
			const spent = c.restores[R].filter((x) => x.ok && x.spentBy?.length).map(
				(x) => x.inputs[0]
			);
			expect(spent).to.include(sixA);
			expect(spent).to.include(sixB);
			// The held change keeps its pledge: restored as an owned one.
			expect(
				c.restores[R].some(
					(x) => x.ok && !x.spentBy && x.inputs[0] === `${claim.getId()}:1`
				)
			).to.equal(true);
			expect(pooled(c, R, kids[2])).to.equal(true);
			expect(pooled(c, R, kids[1])).to.equal(false);
		});
	});

	it("K2 (v1.1 MUST-1). K1 to child 1, dropped with the claim, the claim back alone: a direct selection is refused the held 6,000 coins; child 1 not sent again; child 2 of the change, child 1's 6,000 coins restored by name and a fresh coin; the 6,000 coins still frozen", async () => {
		await withPaymentsSwitch(async () => {
			c = await raiseWorld(s, {
				generation: 5,
				coins: { R: [6_000, 6_000, 4_100] }
			});
			const R = c.R;
			const { claim, h, change } = await stalledClaim(c);
			await stall(c, h + 6, { skip: true });
			// #2187 Step 6c3 (1.5): the count falls a pass after child 0.
			await stall(c, h + 7);
			await stall(c, h + 12, { skip: true });
			const [, k1] = children(c, R, claim);
			expect(k1.ins).to.have.length(3);
			const six = pointOf(k1.ins[1]);
			const other = pointOf(k1.ins[2]);
			// A prune while child 1 holds the coin.
			await selectDirect(c, R, 100_000n, 2_500, { confirmedOnly: true });
			const restored = c.restores[R].length;
			c.drop(R, k1.getId());
			c.drop(R, claim.getId());
			await (c.node(R) as Any)._chainBackend.broadcastTransaction(
				claim.toHex()
			);
			// #2187 Step 6c1 (section 2): the held list keeps both coins.
			expect(
				await selectDirect(c, R, 2_000n, 2_500, { confirmedOnly: true })
			).to.deep.equal([
				'refused: insufficient wallet funds for fee-bump: need 3284 sats (amount + fee), have 0 sats in spendable P2WPKH UTXOs'
			]);
			const sent = c.spends(R, change).length;
			await stall(c, h + 13);
			await stall(c, h + 14);
			expect(c.spends(R, change)).to.have.length(sent);
			const fresh = c.fund(R, 20_000);
			await stall(c, h + 18, { skip: true });
			const kids = children(c, R, claim);
			expect(kids).to.have.length(3);
			// #2187 Step 6c3 (1.4): child 1's coins, by name, before the fresh one.
			expect(kids[2].ins.map(pointOf)).to.deep.equal([
				`${claim.getId()}:1`,
				six,
				other,
				`${fresh.getId()}:0`
			]);
			expect(pooled(c, R, kids[2])).to.equal(true);
			for (const x of [six, other]) {
				const [txid, index] = x.split(':');
				expect(c.frozen(R, { txid, index: Number(index) }), x).to.equal(true);
			}
			// Restored through spentBy as this provider's held pledge (1.4).
			expect(
				c.restores[R].slice(restored).some(
					(x) => x.ok && x.inputs.includes(six) && !!x.spentBy?.length
				)
			).to.equal(true);
		});
	});

	it('K3 (v1.1 MUST-3). C1 to child 0: at h + 7 its output frozen, and a direct selection with no options is refused it', async () => {
		await withPaymentsSwitch(async () => {
			c = await raiseWorld(s, { generation: 5, coins: { R: [50_000] } });
			const R = c.R;
			const { claim, h } = await stalledClaim(c);
			await stall(c, h + 6, { skip: true });
			const [k] = children(c, R, claim);
			expect(k, 'child 0').to.not.equal(undefined);
			await stall(c, h + 7);
			expect(c.frozen(R, outpointOf(k, 0))).to.equal(true);
			const took = await selectDirect(c, R, 1_000n, 2_500);
			expect(took).to.have.length(1);
			expect(took[0]).to.match(/^refused: /);
		});
	});

	it("W1. R's wallet lists no unconfirmed coin to h + 6: one T6 + T8 line, no record; listed again: child 0 at h + 7", async () => {
		await withPaymentsSwitch(async () => {
			c = await raiseWorld(s, { generation: 5, coins: { R: [50_000] } });
			const R = c.R;
			const { claim, h } = await stalledClaim(c);
			const wallet = c.wallet[R].wallet as Any;
			const list = wallet.listUtxos.bind(wallet);
			wallet.listUtxos = (): Any[] =>
				list().filter((u: { height: number }) => u.height > 0);
			try {
				await stall(c, h + 6);
			} finally {
				wallet.listUtxos = list;
			}
			expect(raiseLines(c, R, T8)).to.have.length(1);
			expect(raiseLines(c, R)).to.have.length(1);
			expect(children(c, R, claim)).to.deep.equal([]);
			await stall(c, h + 7);
			const kids = children(c, R, claim);
			expect(kids).to.have.length(1);
			expect(kids[0].locktime).to.equal(h + 7);
			expect(pooled(c, R, kids[0])).to.equal(true);
		});
	});

	it("W2. R's fee wallet taken after h + 5: at h + 6 T6 + T4, no record, nothing sent but the claim", async () => {
		await withPaymentsSwitch(async () => {
			c = await raiseWorld(s, { generation: 5, coins: { R: [50_000] } });
			const R = c.R;
			const { claim, h } = await stalledClaim(c);
			await stall(c, h + 5);
			c.takeWallet(R);
			await stall(c, h + 6);
			expect(raiseLines(c, R, T4)).to.have.length(1);
			expect(raiseLines(c, R)).to.have.length(1);
			expect(children(c, R, claim)).to.deep.equal([]);
			expect(
				c
					.published(R)
					.filter((t) =>
						t.ins.some((i) => pointOf(i).startsWith(claim.getId()))
					)
			).to.deep.equal([]);
		});
	});
});
