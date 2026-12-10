/**
 * #2187 Step 6c3, contract section 8 with v1.1: the interrupted
 * retirement and the start order (section 2.3 with v1.1 MUST-1, SHOULD-2
 * and SHOULD-6), on the test chain, in probe 6c3-3's world
 * (helpers/asset-payments-retire.ts): R's coins 50,000 and 40,000, the
 * host retiring.
 *
 * - D10 (a): the retirement record's write throws once at T0 + 1: its
 *   text reported, generation 1's selection of the other coin recorded,
 *   generation 0 kept; a prune holds that coin (the pending group); at
 *   T0 + 2 the stored selection taken (one selection in all), the record
 *   written, the payout of the stored coin in slot 1, broadcast.
 * - D10 (b): (a) to T0 + 1, then a crash 11 minutes on: the stored coin
 *   still frozen and held, a direct selection does not take it; within
 *   two passes generation 1 with the stored coin, no new selection.
 * - D10 (c): (a) to T0 + 1, then the stored coin spent by another
 *   transaction, mined at T0 + 2: generation 1 recorded at that pass, T5;
 *   20,000 funded, at T0 + 3 retired to generation 2 of it, the record of
 *   generation 1 raw the stored selection.
 * - D12 (v1.1 SHOULD-6): a crash with the payout out of the mempool and
 *   its coin listed (6b's R5 world): at the restart's pass and the next,
 *   alive (restored through `spentBy`), the payout sent byte for byte; no
 *   host retirement, no record, no T5.
 * - D13 (pin of the worker's mutant R-SAMETIP, v1.1 SHOULD-2): the coin
 *   gone at T0, then the watcher's recheck at the same tip reads it gone
 *   again: nothing retired until T0 + 1.
 * - D14 (pin of the worker's mutant R-NOCLEAR, v1.1 SHOULD-2): the coin
 *   hidden from R's listing for one pass, listed at the next, hidden again
 *   at the third: T5 at the first and third, alive at the second, nothing
 *   retired.
 * - D15 (pin of the worker's mutant R-RECCLEAR, v1.1 SHOULD-2): D1 to
 *   generation 1, then generation 1's coin gone too: T5 at its first gone
 *   pass, still generation 1; generation 2 at the pass after.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { T1 } from './helpers/asset-payments-sponsor';
import {
	pointOf,
	selectDirect,
	stall,
	stalledClaim
} from './helpers/asset-payments-raise';
import {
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
	t5,
	type IRetireHost
} from './helpers/asset-payments-retire';

const realNow = Date.now;

describe('Routed asset payments: the interrupted retirement and the start order (#2187 Step 6c3, section 8 with v1.1, D10, D12)', function () {
	this.timeout(90000);
	withAssetOpens();
	const s = scratch('asset-payments-retire-3-');
	let c: IHeldWorld | undefined;
	afterEach(() => {
		Date.now = realNow;
		c?.close();
		c = undefined;
		s.release();
	});

	/** D10's start: D1's world to T0 + 1, the retirement record's write throwing there once. */
	async function interrupted(w: IHeldWorld): Promise<
		Awaited<ReturnType<typeof goneClaim>> & {
			host: IRetireHost;
			sel1: Transaction;
			selects: number;
		}
	> {
		const R = w.R;
		const id = w.w.p.id;
		const host = retiring(w, R);
		const g = await goneClaim(w);
		const at = `${g.at.txid}:${g.at.index}`;
		const st = w.store(R) as unknown as Record<
			string,
			(...a: unknown[]) => unknown
		>;
		const write = st.finalSponsoredClaim.bind(st);
		let thrown = 0;
		st.finalSponsoredClaim = (...a: unknown[]): unknown => {
			if (!thrown && a[1] === retiredKey(g.at, 0) && a[2]) {
				thrown++;
				throw new Error('test: record throws once');
			}
			return write(...a);
		};
		const selects = w.selects[R].length;
		try {
			await stall(w, g.T0 + 1);
		} finally {
			delete st.finalSponsoredClaim;
		}
		expect(thrown, 'the record write tried').to.equal(1);
		expect(w.waits(R).slice(g.w)).to.deep.equal([
			t5(id, g.at),
			`${T1}test: record throws once (channel ${id}, output ${at})`
		]);
		expect(generationOf(w, R, g.at)).to.equal(0);
		const raw = recordOf(w, R, selectionKeyAt(g.at, 1));
		expect(raw, "generation 1's selection").to.not.equal(undefined);
		const sel1 = Transaction.fromHex(raw!);
		expect(sel1.ins.map(pointOf)).to.deep.equal([at, g.other]);
		expect(w.selects[R].length - selects).to.equal(1);
		return { ...g, host, sel1, selects };
	}

	it('D10 (a). the record write throws once: at T0 + 2 the stored selection taken, the record written, its coin paid in slot 1; one selection', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 6,
				coins: { R: [50_000, 40_000] }
			});
			const R = c.R;
			const g = await interrupted(c);
			const at = `${g.at.txid}:${g.at.index}`;
			await prune(c, R);
			expect(held(c, R).has(g.other!), 'the pending group held').to.equal(true);
			await stall(c, g.T0 + 2);
			expect(generationOf(c, R, g.at)).to.equal(1);
			expect(recordOf(c, R, retiredKey(g.at, 0))).to.equal(g.claim.toHex());
			expect(c.selects[R].length - g.selects, 'one selection').to.equal(1);
			expect(g.host.calls).to.have.length(2);
			const p1 = Transaction.fromBuffer(slotOf(c, R, g.at, 1)!);
			expect(p1.ins.map(pointOf)).to.deep.equal([at, g.other]);
			const sent = c.spends(R, g.at);
			expect(sent[sent.length - 1].toHex()).to.equal(p1.toHex());
		});
	});

	it('D10 (b). (a) to T0 + 1, a crash 11 minutes on: the stored coin frozen and held, a direct selection does not take it; generation 1 with it within two passes, no new selection', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 6,
				coins: { R: [50_000, 40_000] }
			});
			const R = c.R;
			const g = await interrupted(c);
			const at = `${g.at.txid}:${g.at.index}`;
			Date.now = (): number => realNow() + 11 * 60_000;
			await c.crash(R);
			await prune(c, R);
			expect(c.frozen(R, point(g.other!))).to.equal(true);
			expect(held(c, R).has(g.other!)).to.equal(true);
			const selects = c.selects[R].length;
			expect(
				await selectDirect(c, R, 30_000n, 2_500, { confirmedOnly: true })
			).to.not.include(g.other);
			const direct = c.selects[R].length;
			for (let k = 0; k < 2 && generationOf(c, R, g.at) === 0; k++)
				await stall(c, c.book.tip + 1);
			expect(generationOf(c, R, g.at)).to.equal(1);
			expect(c.selects[R].length, 'no new selection').to.equal(direct);
			expect(direct - selects).to.equal(1);
			const p1 = Transaction.fromBuffer(slotOf(c, R, g.at, 1)!);
			expect(p1.ins.map(pointOf)).to.deep.equal([at, g.other]);
			const sent = c.spends(R, g.at);
			expect(sent[sent.length - 1].toHex()).to.equal(p1.toHex());
		});
	});

	it('D10 (c). (a) to T0 + 1, the stored coin spent elsewhere at T0 + 2: generation 1 recorded there with T5; at T0 + 3 retired to generation 2 of a fresh coin', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 6,
				coins: { R: [50_000, 40_000] }
			});
			const R = c.R;
			const id = c.w.p.id;
			const g = await interrupted(c);
			const at = `${g.at.txid}:${g.at.index}`;
			const w = c.waits(R).length;
			await goneCoin(c, g.sel1);
			expect(c.book.tip).to.equal(g.T0 + 2);
			expect(generationOf(c, R, g.at)).to.equal(1);
			expect(c.waits(R).slice(w)).to.deep.equal([t5(id, g.at)]);
			expect(recordOf(c, R, selectionKeyAt(g.at, 2))).to.equal(undefined);
			const fresh = c.fund(R, 20_000);
			await stall(c, g.T0 + 3);
			expect(generationOf(c, R, g.at)).to.equal(2);
			expect(recordOf(c, R, retiredKey(g.at, 1))).to.equal(g.sel1.toHex());
			const sel2 = Transaction.fromHex(
				recordOf(c, R, selectionKeyAt(g.at, 2))!
			);
			expect(sel2.ins.map(pointOf)).to.deep.equal([at, `${fresh.getId()}:0`]);
			const p2 = Transaction.fromBuffer(slotOf(c, R, g.at, 2)!);
			expect(p2.ins.map(pointOf)).to.deep.equal([at, `${fresh.getId()}:0`]);
			const sent = c.spends(R, g.at);
			expect(sent[sent.length - 1].toHex()).to.equal(p2.toHex());
			expect(g.host.calls).to.have.length(3);
		});
	});

	it('D12 (v1.1 SHOULD-6). a crash with the payout out of the mempool and its coin listed: alive at the restart and the next pass, sent byte for byte; no retirement, no record, no T5', async () => {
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
			const w = c.waits(R).length;
			const n = c.spends(R, at).length;
			await c.crash(R);
			expect(
				c
					.spends(R, at)
					.slice(n)
					.map((t) => t.toHex())
			).to.deep.equal([claim.toHex()]);
			expect(restoresOf(c, R, coin)).to.deep.equal([
				{ spentBy: [claim.getId()], ok: true }
			]);
			c.drop(R, claim.getId());
			await stall(c, c.book.tip + 1);
			expect(
				c
					.spends(R, at)
					.slice(n)
					.map((t) => t.toHex())
			).to.deep.equal([claim.toHex(), claim.toHex()]);
			expect(restoresOf(c, R, coin)).to.deep.equal([
				{ spentBy: [claim.getId()], ok: true },
				{ spentBy: [claim.getId()], ok: true }
			]);
			expect(host.calls).to.deep.equal([]);
			expect(c.waits(R).slice(w)).to.deep.equal([]);
			expect(generationOf(c, R, at)).to.equal(0);
		});
	});

	it('D13 (SHOULD-2). the coin gone at T0, a recheck at the same tip: still generation 0, retired at T0 + 1', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 6,
				coins: { R: [50_000, 40_000] }
			});
			const R = c.R;
			const host = retiring(c, R);
			const g = await goneClaim(c);
			expect(c.waits(R).slice(g.w)).to.deep.equal([t5(c.w.p.id, g.at)]);
			(
				c.node(R) as unknown as {
					chainWatcher: { recheckAllWatches(): void };
				}
			).chainWatcher.recheckAllWatches();
			await turns();
			await turns();
			expect(host.calls).to.deep.equal([]);
			expect(generationOf(c, R, g.at)).to.equal(0);
			await stall(c, g.T0 + 1);
			expect(host.calls).to.have.length(1);
			expect(generationOf(c, R, g.at)).to.equal(1);
		});
	});

	it('D14 (SHOULD-2). gone, alive, gone at three passes: T5 at the first and third, nothing retired', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 6,
				coins: { R: [50_000, 40_000] }
			});
			const R = c.R;
			const id = c.w.p.id;
			const host = retiring(c, R);
			const hidden = hideCoins(c, R);
			const { claim, at } = await stalledClaim(c);
			const first = pointOf(claim.ins[1]);
			await prune(c, R);
			expect(held(c, R).has(first)).to.equal(true);
			const w = c.waits(R).length;
			for (const hide of [true, false, true]) {
				if (hide) hidden.add(first);
				else hidden.delete(first);
				c.drop(R, claim.getId());
				await stall(c, c.book.tip + 1);
			}
			expect(c.waits(R).slice(w)).to.deep.equal([t5(id, at), t5(id, at)]);
			expect(host.calls).to.deep.equal([]);
			expect(generationOf(c, R, at)).to.equal(0);
		});
	});

	it("D15 (SHOULD-2). retired to generation 1, then generation 1's coin gone: T5 at its first pass, generation 2 at the next", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 6,
				coins: { R: [50_000, 40_000, 30_000] }
			});
			const R = c.R;
			const id = c.w.p.id;
			const host = retiring(c, R);
			const g = await goneClaim(c);
			await stall(c, g.T0 + 1);
			expect(generationOf(c, R, g.at)).to.equal(1);
			const p1 = Transaction.fromBuffer(slotOf(c, R, g.at, 1)!);
			await prune(c, R);
			expect(held(c, R).has(pointOf(p1.ins[1]))).to.equal(true);
			const w = c.waits(R).length;
			await goneCoin(c, p1);
			expect(c.waits(R).slice(w)).to.deep.equal([t5(id, g.at)]);
			expect(generationOf(c, R, g.at)).to.equal(1);
			expect(host.calls).to.have.length(1);
			await stall(c, c.book.tip + 1);
			expect(generationOf(c, R, g.at)).to.equal(2);
			expect(host.calls).to.have.length(2);
		});
	});
});
