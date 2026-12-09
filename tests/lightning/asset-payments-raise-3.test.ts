/**
 * #2187 Step 6b2, contract section 9 with v1.1: the coins a child keeps and
 * takes, and the wallet's waits (sections 2.4, 2.5 and 3), on the test
 * chain (helpers/asset-payments-raise.ts).
 *
 * - K1: R's coins 6,000, 6,000 and 3,500: the claim takes 6,000 (change
 *   3,410); child 0 at h + 6 of the change alone (465 out); child 1 at
 *   h + 12 `[change, 6,000]` (2,167 out); at h + 18 T6 with the wallet's
 *   refusal and no child 2; R funded 20,000: at h + 19 child 2
 *   `[change, 6,000, 20,000]`, the change and the 6,000 coin restored
 *   through `spentBy`, taken.
 * - K2 (v1.1 MUST-1): K1 to child 1, a prune, then the claim and child 1
 *   dropped and the claim sent again; a direct selection takes the 6,000
 *   coin: at the next two passes child 1 is not sent again; at h + 18
 *   child 2 spends the change and a fresh coin only; the 6,000 coin still
 *   frozen and never restored.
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

	it("K1. coins 6,000, 6,000, 3,500: child 0 of the change, child 1 [change, 6,000], at h + 18 the wallet's refusal; funded 20,000: at h + 19 child 2 [change, 6,000, 20,000], restored through spentBy", async () => {
		await withPaymentsSwitch(async () => {
			c = await raiseWorld(s, {
				generation: 5,
				coins: { R: [6_000, 6_000, 3_500] }
			});
			const R = c.R;
			const { claim, h } = await stalledClaim(c);
			expect(claim.outs[1].value).to.equal(3_410);
			await stall(c, h + 6, { skip: true });
			let kids = children(c, R, claim);
			expect(kids).to.have.length(1);
			expect(kids[0].ins).to.have.length(1);
			expect(kids[0].outs[0].value).to.equal(465);
			await stall(c, h + 12, { skip: true });
			kids = children(c, R, claim);
			expect(kids).to.have.length(2);
			const six = pointOf(kids[1].ins[1]);
			expect(kids[1].ins.map(pointOf)).to.deep.equal([
				`${claim.getId()}:1`,
				six
			]);
			expect(kids[1].outs[0].value).to.equal(2_167);
			expect(pooled(c, R, kids[1])).to.equal(true);
			const before = raiseLines(c, R).length;
			await stall(c, h + 18, { skip: true });
			expect(children(c, R, claim)).to.have.length(2);
			const lines = raiseLines(c, R).slice(before);
			expect(lines).to.have.length(1);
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
				six,
				`${coin.getId()}:0`
			]);
			const spent = c.restores[R].filter((x) => x.ok && x.spentBy?.length).map(
				(x) => x.inputs[0]
			);
			expect(spent).to.include(`${claim.getId()}:1`);
			expect(spent).to.include(six);
			expect(pooled(c, R, kids[2])).to.equal(true);
			expect(pooled(c, R, kids[1])).to.equal(false);
		});
	});

	it('K2 (v1.1 MUST-1). K1 to child 1, dropped with the claim, the claim back alone and its 6,000 coin taken by a direct selection: child 1 not sent again; child 2 of the change and a fresh coin; the 6,000 coin still frozen, never restored', async () => {
		await withPaymentsSwitch(async () => {
			c = await raiseWorld(s, {
				generation: 5,
				coins: { R: [6_000, 6_000, 3_500] }
			});
			const R = c.R;
			const { claim, h, change } = await stalledClaim(c);
			await stall(c, h + 6, { skip: true });
			await stall(c, h + 12, { skip: true });
			const [, k1] = children(c, R, claim);
			const six = pointOf(k1.ins[1]);
			// A prune while child 1 holds the coin.
			await selectDirect(c, R, 100_000n, 2_500, { confirmedOnly: true });
			c.drop(R, k1.getId());
			c.drop(R, claim.getId());
			await (c.node(R) as Any)._chainBackend.broadcastTransaction(
				claim.toHex()
			);
			expect(
				await selectDirect(c, R, 2_000n, 2_500, { confirmedOnly: true })
			).to.deep.equal([six]);
			const sent = c.spends(R, change).length;
			await stall(c, h + 13);
			await stall(c, h + 14);
			expect(c.spends(R, change)).to.have.length(sent);
			const fresh = c.fund(R, 20_000);
			await stall(c, h + 18, { skip: true });
			const kids = children(c, R, claim);
			expect(kids).to.have.length(3);
			expect(kids[2].ins.map(pointOf)).to.deep.equal([
				`${claim.getId()}:1`,
				`${fresh.getId()}:0`
			]);
			expect(pooled(c, R, kids[2])).to.equal(true);
			const [txid, index] = six.split(':');
			expect(c.frozen(R, { txid, index: Number(index) })).to.equal(true);
			expect(
				c.restores[R].filter((x) => x.ok && x.inputs.includes(six))
			).to.deep.equal([]);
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
			const list = wallet.listUtxos;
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
