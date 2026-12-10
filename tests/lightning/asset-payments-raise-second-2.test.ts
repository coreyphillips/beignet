/**
 * #2187 Step 6c2, contract section 10 with v1.1: the cadence, the held
 * list, the tally and the limits of the second-level raises (sections 4.1,
 * 4.2, 4.4 to 4.6), in 6c1's S5 world (R's own commitment mined at h, R's
 * sponsored second-level success in R's mempool) unless a case says
 * otherwise. Carriers 1,000 sat; the watcher's rate 10 sat/vB.
 * - L3: within 18 blocks of the HTLC's expiry E a child every 2 blocks;
 *   before, every 6.
 * - L4 (v1.1 MUST-2): S's own commitment with S's own payment's HTLC held
 *   at R: S's second-level timeout sponsored at E, children at E + 6 and
 *   E + 12; with S's forward read true (6b2's C3 override), the next at
 *   E + 14.
 * - L5: child 0's output 0 held with the spend's coin and change until the
 *   HTLC output is spent 6 deep, then released with the ended record.
 * - L6: `needed` 1 while the spend waits in the mempool, 0 once mined.
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { carrierSat, outputOfValue } from './helpers/asset-payments-chain';
import { expiryOf, outpointOf, pay } from './helpers/asset-payments-sponsor';
import { children, pointOf, stall } from './helpers/asset-payments-raise';
import {
	endedOf,
	heldWorld,
	held,
	status,
	turns,
	type IHeldWorld
} from './helpers/asset-payments-held';
import { ownSpend } from './helpers/asset-payments-refusals';
import type { Transaction } from 'bitcoinjs-lib';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/** Stall to each of `heights`; at each, side i's children of `spend` number `counts[k]`. */
async function expectChildren(
	c: IHeldWorld,
	i: 0 | 1,
	spend: Transaction,
	heights: number[],
	counts: number[],
	skip = false
): Promise<void> {
	for (const [k, t] of heights.entries()) {
		await stall(c, t, { skip });
		expect(children(c, i, spend), 'children at ' + t).to.have.length(counts[k]);
	}
}

describe('Routed asset payments: the cadence, the held list and the tally of the second-level raises (#2187 Step 6c2, section 10 with v1.1, L3 to L6)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-raise-second-2-');
	let c: IHeldWorld | undefined;
	afterEach(() => {
		c?.close();
		c = undefined;
		s.release();
	});

	it('L3. within 18 blocks of the expiry a child every 2 blocks; before, every 6', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, { generation: 5, coins: { R: [50_000, 40_000] } });
			const R = c.R;
			const { h, spend, E } = await ownSpend(c);
			expect(E - 30).to.be.above(h + 6);
			await expectChildren(c, R, spend, [h + 6], [1], true);
			await expectChildren(c, R, spend, [E - 30], [2], true);
			await expectChildren(
				c,
				R,
				spend,
				[E - 29, E - 28, E - 27, E - 26, E - 25, E - 24],
				[2, 2, 2, 2, 2, 3]
			);
			await expectChildren(c, R, spend, [E - 18], [4], true);
			await expectChildren(c, R, spend, [E - 17, E - 16], [4, 5]);
			expect(children(c, R, spend).map((k) => k.locktime)).to.deep.equal([
				h + 6,
				E - 30,
				E - 24,
				E - 18,
				E - 16
			]);
		});
	});

	it("L4 (v1.1 MUST-2). S's own commitment, S's own payment held at R: the second-level timeout sponsored at E, children at E + 6 and E + 12; S's forward read true: the next at E + 14", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, { generation: 5, coins: { S: [50_000] } });
			const S = c.S;
			await pay(c, 0, true);
			const E = expiryOf(c, 0);
			const parent = c.exit(S);
			const at = outpointOf(parent, outputOfValue(parent, carrierSat(0)));
			await c.mine(parent);
			await c.advanceTo(E);
			const sent = c.spends(S, at);
			expect(sent, 'the second-level timeout at E').to.have.length.at.least(1);
			const spend = sent[sent.length - 1];
			expect(spend.ins).to.have.length(2);
			expect(spend.locktime).to.equal(E);
			await expectChildren(
				c,
				S,
				spend,
				[E + 1, E + 2, E + 3, E + 4, E + 5, E + 6],
				[0, 0, 0, 0, 0, 1]
			);
			await expectChildren(c, S, spend, [E + 11, E + 12], [1, 2], true);
			const node = c.node(S) as Any;
			const own = node.profileClaims.bind(node);
			node.profileClaims = (...a: unknown[]): unknown => {
				const rules = own(...a);
				return rules && { ...rules, forwarded: (): boolean => true };
			};
			await expectChildren(c, S, spend, [E + 13, E + 14], [2, 3]);
			expect(children(c, S, spend).map((k) => k.locktime)).to.deep.equal([
				E + 6,
				E + 12,
				E + 14
			]);
		});
	});

	it("L5. child 0's output 0 held with the spend's coin and change until the HTLC output is spent 6 deep; then released with the ended record", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, { generation: 5, coins: { R: [50_000, 40_000] } });
			const R = c.R;
			const { h, at, spend } = await ownSpend(c);
			await stall(c, h + 6, { skip: true });
			const [k0] = children(c, R, spend);
			expect(k0, 'child 0').to.not.equal(undefined);
			const change = outpointOf(spend, 1);
			const group = [
				pointOf(spend.ins[1]),
				change.txid + ':1',
				k0.getId() + ':0'
			];
			// The held list is the rule's, read at the next prune (a block).
			expect(await c.mineSpend(R, at)).to.equal(h + 7);
			expect(await c.mineSpend(R, change)).to.equal(h + 7);
			for (let x = h + 8; x <= h + 12; x++) {
				await c.advanceTo(x);
				expect([...held(c, R)], 'held at h + ' + (x - h)).to.include.members(
					group
				);
				expect(endedOf(c, R, at)).to.equal(undefined);
			}
			await c.advanceTo(h + 13);
			await turns();
			expect(endedOf(c, R, at)).to.equal(spend.toHex());
			for (const g of group) expect([...held(c, R)]).to.not.include(g);
		});
	});

	it('L6. needed 1 while the spend waits in the mempool; 0 once mined', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, { generation: 5, coins: { R: [50_000, 40_000] } });
			const R = c.R;
			const { h, at } = await ownSpend(c);
			await stall(c, h + 1);
			expect(status(c, R).needed, 'in the mempool').to.equal(1);
			await stall(c, h + 2);
			expect(status(c, R).needed, 'still in the mempool').to.equal(1);
			await c.mineSpend(R, at);
			await c.advanceTo(c.book.tip + 1);
			expect(status(c, R).needed, 'mined').to.equal(0);
		});
	});
});
