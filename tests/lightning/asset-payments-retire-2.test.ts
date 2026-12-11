/**
 * #2187 Step 6c3, contract section 8 with v1.1: the coin check that reads
 * alive, the kept selection with no payout, the readers by generation
 * (sections 1.4, 2.2 to 2.4 with v1.1 SHOULD-2 and NIT-8), on the test
 * chain, in probe 6c3-3's world (helpers/asset-payments-retire.ts): R's
 * coins 50,000 and 40,000 unless a case says otherwise.
 *
 * - D6: the payout dropped and its coin listed again, held: at each of two
 *   passes alive through 1.4's exception (a restore with `spentBy` [the
 *   payout], restored), the payout sent again byte for byte; no T5, no
 *   host retirement, no record.
 * - D7 (a): the host answers null at the claim, so a kept selection with no
 *   payout; its coin spent elsewhere, mined at T0: T5 thrown at T0 and
 *   nothing sent; at T0 + 1 one host retirement, generation 1 of the other
 *   coin, the retirement record raw the selection, the payout in slot 1
 *   broadcast and mined.
 * - D7 (b): as (a) with no host member: T5 thrown at T0, T0 + 1 and
 *   T0 + 2, nothing sent, no record (red at base: the held coin restores
 *   there and the claim is sent).
 * - D8 (5, 6): D1 to its retirement, then a restart: the start renewal
 *   pledges generation 1's selection and not generation 0's; the claim
 *   sent again is slot 1's payout, byte for byte, alive; no T5, no other
 *   host retirement.
 * - D9 (v1.1 NIT-8): the coin hidden from R's listing for two passes (the
 *   payout dropped before each): retired at the second; the coin listed
 *   again, generation 1's payout dropped and the valid generation 0
 *   payout mined at M: imported by generation 0's receipt; at M + 6 the
 *   claim ends and generation 1's coin is unfrozen.
 * - D11: D1 to its retirement, then the first raise at T0 + 7: child 0
 *   under generation 1's payout txid, of its change; none under the dead
 *   payout's; a prune holds child 0's output and generation 1's change.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { carrierSat, outputOfValue } from './helpers/asset-payments-chain';
import { outpointOf, pay } from './helpers/asset-payments-sponsor';
import {
	children,
	pointOf,
	stall,
	stalledClaim
} from './helpers/asset-payments-raise';
import {
	endedOf,
	heldWorld,
	held,
	point,
	prune,
	turns,
	type IHeldWorld
} from './helpers/asset-payments-held';
import {
	generationOf,
	goneClaim,
	goneCoin,
	hideCoins,
	recordOf,
	restoresOf,
	retiredKey,
	retiring,
	selectionKeyAt,
	slotOf,
	t5
} from './helpers/asset-payments-retire';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

describe('Routed asset payments: the coin check, a kept selection and the readers by generation (#2187 Step 6c3, section 8 with v1.1, D6 to D9, D11)', function () {
	this.timeout(90000);
	withAssetOpens();
	const s = scratch('asset-payments-retire-2-');
	let c: IHeldWorld | undefined;
	afterEach(() => {
		c?.close();
		c = undefined;
		s.release();
	});

	/** D7's world: the host answers null at h, the selection's coin gone at T0. */
	async function keptGone(w: IHeldWorld): Promise<{
		sel0: Transaction;
		at: { txid: string; index: number };
		other: string;
		w: number;
		T0: number;
	}> {
		const R = w.R;
		const coins = w.wallet[R].coins().map((u) => `${u.tx_hash}:${u.tx_pos}`);
		w.refuseFulfils(R);
		await pay(w, 0);
		const parent = w.exit(w.S);
		const at = outpointOf(parent, outputOfValue(parent, carrierSat(0)));
		w.host[R].nullFor = 1;
		await w.mine(parent);
		const [sel0] = w.selections(R);
		expect(sel0, 'the kept selection').to.not.equal(undefined);
		expect(w.spends(R, at)).to.deep.equal([]);
		const first = pointOf(sel0.ins[1]);
		await prune(w, R);
		expect(held(w, R).has(first)).to.equal(true);
		const n = w.waits(R).length;
		await goneCoin(w, sel0);
		return {
			sel0,
			at,
			other: coins.find((p) => p !== first)!,
			w: n,
			T0: w.book.tip
		};
	}

	it('D6. the payout dropped, its coin listed again and held: alive at two passes through the exception, sent again byte for byte; no T5, no retirement', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 6,
				coins: { R: [50_000, 40_000] }
			});
			const R = c.R;
			const host = retiring(c, R);
			const { claim, at } = await stalledClaim(c);
			const coin = pointOf(claim.ins[1]);
			await prune(c, R);
			expect(held(c, R).has(coin)).to.equal(true);
			const w = c.waits(R).length;
			for (let k = 0; k < 2; k++) {
				c.drop(R, claim.getId());
				expect(
					c.wallet[R].coins().some((u) => `${u.tx_hash}:${u.tx_pos}` === coin),
					'listed again'
				).to.equal(true);
				const n = c.spends(R, at).length;
				await stall(c, c.book.tip + 1);
				expect(
					c
						.spends(R, at)
						.slice(n)
						.map((t) => t.toHex())
				).to.deep.equal([claim.toHex()]);
			}
			expect(restoresOf(c, R, coin)).to.deep.equal([
				{ spentBy: [claim.getId()], ok: true },
				{ spentBy: [claim.getId()], ok: true }
			]);
			expect(c.waits(R).slice(w)).to.deep.equal([]);
			expect(host.calls).to.deep.equal([]);
			expect(generationOf(c, R, at)).to.equal(0);
			expect(recordOf(c, R, selectionKeyAt(at, 1))).to.equal(undefined);
		});
	});

	it('D7 (a). a kept selection with no payout, its coin gone: T5 thrown at T0, nothing sent; at T0 + 1 retired to generation 1 of the other coin, the record raw the selection, slot 1 broadcast and mined', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 5,
				coins: { R: [50_000, 40_000] }
			});
			const R = c.R;
			const id = c.w.p.id;
			const host = retiring(c, R);
			const g = await keptGone(c);
			const at = `${g.at.txid}:${g.at.index}`;
			expect(c.waits(R).slice(g.w)).to.deep.equal([t5(id, g.at)]);
			expect(c.spends(R, g.at)).to.deep.equal([]);
			expect(host.calls).to.deep.equal([]);
			await stall(c, g.T0 + 1);
			expect(host.calls).to.deep.equal([`${id} ${at}`]);
			expect(generationOf(c, R, g.at)).to.equal(1);
			expect(recordOf(c, R, retiredKey(g.at, 0))).to.equal(g.sel0.toHex());
			const sel1 = Transaction.fromHex(
				recordOf(c, R, selectionKeyAt(g.at, 1))!
			);
			expect(sel1.ins.map(pointOf)).to.deep.equal([at, g.other]);
			const p1 = Transaction.fromBuffer(slotOf(c, R, g.at, 1)!);
			expect(p1.ins.map(pointOf)).to.deep.equal([at, g.other]);
			const sent = c.spends(R, g.at);
			expect(sent.map((t) => t.getId())).to.deep.equal([p1.getId()]);
			await c.mineSpend(R, g.at);
			expect(
				c.book.confirmed.some((x) => x.tx.getId() === p1.getId())
			).to.equal(true);
		});
	});

	it('D7 (b). as (a) with no host member: T5 thrown at T0, T0 + 1 and T0 + 2, nothing sent, nothing retired', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 5,
				coins: { R: [50_000, 40_000] }
			});
			const R = c.R;
			// #2187 Step 6d (MUST-5): the helper hosts gained a no-op
			// retireHtlcPayout, and bit 465 is read at construction, so the
			// case deletes R's member after the build.
			delete (c.w.p.dualFunding[R] as unknown as Record<string, unknown>)
				.retireHtlcPayout;
			const id = c.w.p.id;
			const g = await keptGone(c);
			await stall(c, g.T0 + 1);
			await stall(c, g.T0 + 2);
			expect(c.waits(R).slice(g.w)).to.deep.equal([
				t5(id, g.at),
				t5(id, g.at),
				t5(id, g.at)
			]);
			expect(c.spends(R, g.at)).to.deep.equal([]);
			expect(generationOf(c, R, g.at)).to.equal(0);
			expect(recordOf(c, R, selectionKeyAt(g.at, 1))).to.equal(undefined);
			expect(c.selections(R)).to.have.length(1);
		});
	});

	for (const gen of [5, 6] as const)
		it(`D8 (${gen}). a restart after D1's retirement: the start renewal pledges generation 1's selection only; the claim sent again is slot 1's payout, alive; no T5, no other retirement`, async () => {
			await withPaymentsSwitch(async () => {
				c = await heldWorld(s, {
					generation: gen,
					coins: { R: [50_000, 40_000] }
				});
				const R = c.R;
				const host = retiring(c, R);
				const g = await goneClaim(c);
				await stall(c, g.T0 + 1);
				expect(generationOf(c, R, g.at)).to.equal(1);
				const p1 = Transaction.fromBuffer(slotOf(c, R, g.at, 1)!);
				const sel0 = recordOf(c, R, selectionKeyAt(g.at, 0))!;
				const sel1 = recordOf(c, R, selectionKeyAt(g.at, 1))!;
				expect(sel1).to.not.equal(undefined);
				await prune(c, R);
				const p = c.pledges[R].length;
				const w = c.waits(R).length;
				const n = c.spends(R, g.at).length;
				await c.restart(R);
				const renewed = c.pledges[R].slice(p);
				expect(renewed).to.include(sel1);
				expect(renewed).to.not.include(sel0);
				c.drop(R, p1.getId());
				await stall(c, c.book.tip + 1);
				const again = c.spends(R, g.at).slice(n);
				expect(again.length).to.be.at.least(1);
				for (const t of again) expect(t.toHex()).to.equal(p1.toHex());
				expect(
					restoresOf(c, R, g.other!).filter((x) => x.spentBy)
				).to.deep.include({ spentBy: [p1.getId()], ok: true });
				expect(c.waits(R).slice(w)).to.deep.equal([]);
				expect(host.calls).to.have.length(1);
				expect(generationOf(c, R, g.at)).to.equal(1);
			});
		});

	it("D9 (v1.1 NIT-8). the coin hidden two passes: retired; the valid generation 0 payout mined at M: imported by generation 0's receipt; at M + 6 the claim ends and generation 1's coin is unfrozen", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 5,
				coins: { R: [50_000, 40_000] }
			});
			const R = c.R;
			const id = c.w.p.id;
			const host = retiring(c, R);
			const imported: string[] = [];
			(c.w.p.dualFunding[R] as Any).restoreOutputReceipt = async (
				...a: Any[]
			): Promise<void> => {
				imported.push(
					(a[3] as Transaction).getId() + ' ' + (a[4] as Buffer).toString('hex')
				);
			};
			const hidden = hideCoins(c, R);
			const coins = c.wallet[R].coins().map((u) => `${u.tx_hash}:${u.tx_pos}`);
			const { claim, at } = await stalledClaim(c);
			const first = pointOf(claim.ins[1]);
			const other = coins.find((p) => p !== first)!;
			await prune(c, R);
			expect(held(c, R).has(first)).to.equal(true);
			const w = c.waits(R).length;
			hidden.add(first);
			c.drop(R, claim.getId());
			await stall(c, c.book.tip + 1);
			expect(c.waits(R).slice(w)).to.deep.equal([t5(id, at)]);
			expect(host.calls).to.deep.equal([]);
			c.drop(R, claim.getId());
			await stall(c, c.book.tip + 1);
			expect(host.calls).to.have.length(1);
			expect(generationOf(c, R, at)).to.equal(1);
			const p1 = Transaction.fromBuffer(slotOf(c, R, at, 1)!);
			expect(pointOf(p1.ins[1])).to.equal(other);
			hidden.delete(first);
			c.drop(R, p1.getId());
			const M = await c.book.mine(claim);
			await c.advanceTo(M + 5);
			expect(imported).to.include(claim.getId() + ' ' + claim.getId());
			expect(imported.some((x) => x.startsWith(p1.getId()))).to.equal(false);
			expect(c.frozen(R, point(other)), 'at M + 5').to.equal(true);
			await c.advanceTo(M + 6);
			await turns();
			expect(endedOf(c, R, at)).to.not.equal(undefined);
			expect(c.frozen(R, point(other)), 'at M + 6').to.equal(false);
		});
	});

	it("D11. a raise of generation 1's payout: child 0 at T0 + 7 under its txid, of its change; none under the dead payout's; child 0 held", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 5,
				coins: { R: [50_000, 40_000] }
			});
			const R = c.R;
			retiring(c, R);
			const g = await goneClaim(c);
			await stall(c, g.T0 + 1);
			expect(generationOf(c, R, g.at)).to.equal(1);
			const p1 = Transaction.fromBuffer(slotOf(c, R, g.at, 1)!);
			await stall(c, g.T0 + 7, { skip: true });
			const kids = children(c, R, p1);
			expect(kids).to.have.length(1);
			expect(kids[0].ins.map(pointOf)).to.deep.equal([`${p1.getId()}:1`]);
			expect(children(c, R, g.claim)).to.deep.equal([]);
			await prune(c, R);
			expect(held(c, R).has(`${kids[0].getId()}:0`)).to.equal(true);
			expect(held(c, R).has(`${p1.getId()}:1`)).to.equal(true);
		});
	});
});
