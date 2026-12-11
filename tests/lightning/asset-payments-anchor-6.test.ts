/**
 * #2187 Step 6d, contract section 11 with v1.1 (3.1, NIT-12 and NIT-13):
 * an anchor group ends when an asset splice spends its funding outpoint 6
 * deep, on 6c4's held world (helpers/asset-payments-anchor.ts) with an
 * asset splice of the channel (helpers/asset-payments-anchor-6d.ts). S pays
 * R HTLC 0, settled, then HTLC 1 (a 1,100 sat carrier), which R decides
 * and S's host refuses to fulfil; S starts an asset splice of the channel
 * and both sides hold its assembled child, out of the mempools; S's
 * commitment of the old funding is broadcast through R's backend and R
 * records child 0 of its anchor on it.
 *
 * - A1 (5): the splice is mined instead: at 5 deep no end; 6 deep the end
 *   of the funding outpoint (`asset-anchor-ended/<txid>:<index>`) is
 *   written with the splice's raw; one block later (NIT-12, the next
 *   block's renewal) child 0's coins and output leave R's held set. The
 *   variant, CA's `endAnchorGroups` called directly: a spender of another
 *   outpoint (child 0 itself) writes no end; an outpoint with no stored
 *   commitment fetches no spender.
 * - A1b (6, NIT-13): A1 with a restart of R after the splice confirms and
 *   before it is 6 deep: the end is still written at 6 deep, with the
 *   splice's raw, and the group leaves the held set a block later.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import type { Transaction } from 'bitcoinjs-lib';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { pay } from './helpers/asset-payments-sponsor';
import {
	heldWorld,
	held,
	turns,
	type IHeldWorld
} from './helpers/asset-payments-held';
import {
	anchorEndedKey,
	anchorKids,
	block,
	evict,
	inMempool,
	inputText
} from './helpers/asset-payments-anchor';
import {
	fundingOf,
	managerStore,
	splicedChild
} from './helpers/asset-payments-anchor-6d';
import {
	countManagerEnds,
	endAnchorGroupsOf
} from './helpers/asset-payments-drain';

/** Side i's ends of `funding` (`txid:index`), raw. */
function endsOf(c: IHeldWorld, i: 0 | 1, funding: string): string[] {
	const [txid, index] = funding.split(':');
	const key = anchorEndedKey(txid, Number(index));
	return c
		.records(i)
		.filter((r) => r.template === key)
		.map((r) => r.raw);
}

/** Child 0's group: its coins and its output 0. */
const groupOf = (k0: Transaction): string[] => [
	...k0.ins.slice(1).map(inputText),
	k0.getId() + ':0'
];

/**
 * The staged world: HTLC 0 settled, HTLC 1 decided by R with its fulfil
 * refused, the splice assembled and out of the mempools, S's commitment
 * of the old funding in R's mempool with child 0 recorded.
 */
async function staged(
	c: IHeldWorld,
	label: string
): Promise<{ splice: Transaction; parent: Transaction; k0: Transaction }> {
	await pay(c, 0);
	c.refuseFulfils(c.R);
	await pay(c, 1);
	const splice = await splicedChild(c, label);
	const parent = await inMempool(c, c.S);
	const [k0] = anchorKids(c, c.R, parent);
	expect(k0, 'child 0').to.not.equal(undefined);
	expect(splice.ins.map(inputText), 'the splice spends the funding').to.include(
		fundingOf(parent)
	);
	return { splice, parent, k0 };
}

describe('Routed asset payments: an anchor group ends on an asset splice of its funding (#2187 Step 6d, section 11 with v1.1, A1, A1b)', function () {
	this.timeout(90000);
	withAssetOpens();
	const s = scratch('asset-payments-anchor-6-');
	let c: IHeldWorld | undefined;
	afterEach(() => {
		c?.close();
		c = undefined;
		s.release();
	});

	it("A1 (5). the splice mined instead: 6 deep the end is written with the splice's raw, and a block later child 0's coins and output leave the held set; CA's end refuses a spender of another outpoint and fetches none for an outpoint with no group", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 5,
				coins: { R: [4_100, 4_100, 4_100, 4_100] }
			});
			const R = c.R;
			const { splice, parent, k0 } = await staged(c, 'a1');
			const funding = fundingOf(parent);
			// The variant: CA's end read directly.
			const end = endAnchorGroupsOf();
			const store = managerStore(c, R);
			let fetched = 0;
			await end(store, c.w.p.id, funding, async (): Promise<Buffer> => {
				fetched++;
				return k0.toBuffer();
			});
			expect(fetched, 'a group of the outpoint: its spender fetched').to.equal(
				1
			);
			expect(
				endsOf(c, R, funding),
				'a spender of another outpoint ends nothing'
			).to.deep.equal([]);
			let other = 0;
			await end(
				store,
				c.w.p.id,
				'ab'.repeat(32) + ':0',
				async (): Promise<Buffer> => {
					other++;
					return splice.toBuffer();
				}
			);
			expect(other, 'no group of the outpoint: nothing fetched').to.equal(0);
			// The group is held (the control).
			await block(c, c.book.tip + 1);
			await turns();
			for (const x of groupOf(k0))
				expect(held(c, R).has(x), 'held ' + x).to.equal(true);
			evict(c, R, k0.getId());
			evict(c, R, parent.getId());
			const H = await c.mine(splice);
			const calls = countManagerEnds(c.manager(R));
			await block(c, H + 5);
			expect(endsOf(c, R, funding), '5 deep').to.deep.equal([]);
			await block(c, H + 6);
			expect(endsOf(c, R, funding), '6 deep').to.deep.equal([splice.toHex()]);
			const at6 = calls.get(funding) ?? 0;
			expect(at6, "the scan's end at 6 deep").to.be.above(0);
			await block(c, H + 7);
			await turns();
			for (const x of groupOf(k0))
				expect(held(c, R).has(x), 'freed ' + x).to.equal(false);
			// Pins (the worker's mutants log names each): the scan ends an
			// outpoint once a process, and CA's end fetches nothing once the
			// end is written.
			await block(c, H + 8);
			expect(calls.get(funding), 'no call after the end').to.equal(at6);
			let again = 0;
			await end(store, c.w.p.id, funding, async (): Promise<Buffer> => {
				again++;
				return splice.toBuffer();
			});
			expect(again, 'the end written: nothing fetched').to.equal(0);
		});
	});

	it("A1b (6). a restart of R after the splice confirms and before 6 deep: the end is still written at 6 deep with the splice's raw", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 6,
				coins: { R: [4_100, 4_100, 4_100, 4_100] }
			});
			const R = c.R;
			const { splice, parent, k0 } = await staged(c, 'a1b');
			const funding = fundingOf(parent);
			evict(c, R, k0.getId());
			evict(c, R, parent.getId());
			const H = await c.mine(splice);
			await block(c, H + 2);
			await c.restart(R);
			await block(c, H + 5);
			expect(endsOf(c, R, funding), '5 deep').to.deep.equal([]);
			await block(c, H + 6);
			expect(endsOf(c, R, funding), '6 deep').to.deep.equal([splice.toHex()]);
			await block(c, H + 7);
			await turns();
			for (const x of groupOf(k0))
				expect(held(c, R).has(x), 'freed ' + x).to.equal(false);
		});
	});
});
