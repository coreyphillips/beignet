/**
 * #2187 Step 6b, contract section 12 with v1.1: the coin and the payout
 * kept across a restart (sections 2.3, 2.4 and 2.7), on the test chain
 * (helpers/asset-payments-sponsor.ts). R's decided HTLC 0 (1,000 sat) on
 * S's commitment, at the watcher's default 10 sat/vB; R's fee wallet is
 * one wallet for every build, so its frozen coins outlive a crash.
 *
 * - R1 (5, 6): the host throws once after the selection, then `crash()`:
 *   the same coin, the host's transaction byte for byte, the payout taken.
 * - R2: the engine's retain throws once after the host kept its payout,
 *   then `crash()`: the host returns its kept payout, the engine accepts
 *   it, signs and retains it; taken.
 * - R3: `crash()` after the engine's retain (the new chain has no
 *   mempool): no host call, the retained payout broadcast again byte for
 *   byte, the coin pledged again.
 * - R4 (v1.1 MUST-1): two decided HTLCs, A's host null so A's selection
 *   is kept, B's first selection refused; `crash()` with the clock 11
 *   minutes on, B first in the pass: B's selection names the other coin;
 *   both payouts taken.
 * - D4 (the diff review's fold, round 3): R4 with A's sponsored payout
 *   retained and broadcast before the crash: the start renewal still
 *   pledges A's coin (its retained payout spends it), so B's selection
 *   names the other coin.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import type { Transaction } from 'bitcoinjs-lib';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { carrierSat, outputOfValue } from './helpers/asset-payments-chain';
import {
	outpointOf,
	pay,
	sponsorWorld,
	type IOutpoint,
	type ISponsorWorld
} from './helpers/asset-payments-sponsor';

const coinOf = (tx: Transaction): string =>
	Buffer.from(tx.ins[1].hash).reverse().toString('hex') + ':' + tx.ins[1].index;
const key = (o: IOutpoint): string => `${o.txid}:${o.index}`;
const inputOf = (tx: Transaction): string =>
	Buffer.from(tx.ins[0].hash).reverse().toString('hex') + ':' + tx.ins[0].index;

describe('Routed asset payments: the coin and the payout kept across a restart (#2187 Step 6b, section 12 with v1.1, R1, R2, R3, R4, D4)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-sponsor-restart-');
	let c: ISponsorWorld | undefined;
	const realNow = Date.now;
	afterEach(() => {
		Date.now = realNow;
		c?.close();
		c = undefined;
		s.release();
	});

	/** R's decided HTLC 0 on S's commitment, mined; returns its outpoint and height. */
	async function claimed(
		g: 5 | 6,
		before: (c: ISponsorWorld) => void
	): Promise<{ at: IOutpoint; h: number }> {
		c = await sponsorWorld(s, { generation: g, coins: { R: [50_000] } });
		c.refuseFulfils(c.R);
		await pay(c, 0);
		const parent = c.exit(c.S);
		before(c);
		const h = await c.mine(parent);
		return { at: outpointOf(parent, outputOfValue(parent, carrierSat(0))), h };
	}

	for (const g of [5, 6] as const)
		it(`R1 (${g}). the host throws once after the selection, then crash(): the same coin, the host's transaction byte for byte, the payout taken`, async () => {
			await withPaymentsSwitch(async () => {
				const { at, h } = await claimed(g, (x) => {
					x.host[x.R].throwOnce = true;
				});
				const w = c!;
				const R = w.R;
				expect(w.selections(R)).to.have.length(1);
				expect(w.spends(R, at)).to.deep.equal([]);
				await w.crash(R);
				await w.advanceTo(h + 1);
				const contexts = w.host[R].contexts;
				expect(contexts.length).to.be.at.least(2);
				expect(contexts[1].hex).to.equal(contexts[0].hex);
				expect(w.selects[R]).to.have.length(1);
				const sent = w.spends(R, at);
				expect(sent).to.have.length.at.least(1);
				expect(coinOf(sent[sent.length - 1])).to.equal(
					coinOf(w.selections(R)[0])
				);
				await w.mineSpend(R, at);
			});
		});

	it('R2. the retain throws once after the host kept its payout, then crash(): the host returns its kept payout, the engine accepts, signs and retains it; taken', async () => {
		await withPaymentsSwitch(async () => {
			const { at, h } = await claimed(5, (x) => {
				x.host[x.R].receiptThrowsOnce = true;
			});
			const w = c!;
			const R = w.R;
			expect(w.spends(R, at)).to.deep.equal([]);
			expect(w.host[R].kept.size).to.equal(1);
			await w.crash(R);
			await w.advanceTo(h + 1);
			expect(w.host[R].contexts.length).to.be.at.least(2);
			const sent = w.spends(R, at);
			expect(sent).to.have.length.at.least(1);
			const payout = sent[sent.length - 1];
			const kept = [...w.host[R].kept.values()][0];
			expect(payout.ins[1].witness.length).to.equal(2);
			payout.setWitness(1, []);
			expect(payout.toHex()).to.equal(kept.toString('hex'));
			expect(w.selects[R]).to.have.length(1);
			await w.mineSpend(R, at);
		});
	});

	it('R3. crash() after the retain: no host call, the retained payout again byte for byte, the coin pledged again', async () => {
		await withPaymentsSwitch(async () => {
			const { at } = await claimed(5, () => undefined);
			const w = c!;
			const R = w.R;
			const first = w.spends(R, at);
			expect(first).to.have.length(1);
			const pledged = w.pledges[R].length;
			await w.crash(R);
			const again = w.spends(R, at);
			expect(again.map((t) => t.toHex())).to.deep.equal([
				first[0].toHex(),
				first[0].toHex()
			]);
			expect(w.host[R].contexts).to.have.length(1);
			expect(w.pledges[R].length).to.be.above(pledged);
			await w.mineSpend(R, at);
		});
	});

	it("R4 (v1.1 MUST-1). A's selection kept, crash() 11 minutes on, B first in the pass: B's selection names the other coin; both payouts taken", async () => {
		await withPaymentsSwitch(async () => {
			c = await sponsorWorld(s, {
				generation: 5,
				coins: { R: [50_000, 40_000] }
			});
			const w = c;
			const R = w.R;
			w.refuseFulfils(R);
			await pay(w, 0);
			await pay(w, 1);
			const parent = w.exit(w.S);
			const htlcs = [0, 1]
				.map((n) => outpointOf(parent, outputOfValue(parent, carrierSat(n))))
				.sort((a, b) => a.index - b.index);
			const [B, A] = htlcs;
			// Before the crash: B's selection refused, A's kept with no payout.
			w.failSelects[R] = 1;
			w.host[R].nullWhen = (x): boolean => x.outpoint === key(A);
			const h = await w.mine(parent);
			const kept = w.selections(R);
			expect(kept.map((t) => inputOf(t))).to.deep.equal([key(A)]);
			const coinA = coinOf(kept[0]);
			w.host[R].nullWhen = undefined;
			const offset = 11 * 60_000;
			Date.now = (): number => realNow() + offset;
			await w.crash(R);
			await w.advanceTo(h + 1);
			const a = w.spends(R, A),
				b = w.spends(R, B);
			expect(a, "A's payout").to.have.length.at.least(1);
			expect(b, "B's payout").to.have.length.at.least(1);
			expect(coinOf(a[a.length - 1])).to.equal(coinA);
			expect(coinOf(b[b.length - 1])).to.not.equal(coinA);
			await w.mineSpend(R, A);
			await w.mineSpend(R, B);
		});
	});

	it("D4 (the fold, round 3). R4 with A's sponsored payout retained before the crash: A's coin is still pledged at start, so B's selection names the other coin", async () => {
		await withPaymentsSwitch(async () => {
			c = await sponsorWorld(s, {
				generation: 5,
				coins: { R: [50_000, 40_000] }
			});
			const w = c;
			const R = w.R;
			w.refuseFulfils(R);
			await pay(w, 0);
			await pay(w, 1);
			const parent = w.exit(w.S);
			const [B, A] = [0, 1]
				.map((n) => outpointOf(parent, outputOfValue(parent, carrierSat(n))))
				.sort((x, y) => x.index - y.index);
			// Before the crash: B's selection refused, A's payout retained.
			w.failSelects[R] = 1;
			await w.mine(parent);
			const a = w.spends(R, A);
			expect(a, "A's payout").to.have.length(1);
			expect(a[0].ins).to.have.length(2);
			const coinA = coinOf(a[0]);
			Date.now = (): number => realNow() + 11 * 60_000;
			await w.crash(R);
			const b = w.spends(R, B);
			expect(b, "B's payout").to.have.length.at.least(1);
			expect(coinOf(b[b.length - 1])).to.not.equal(coinA);
		});
	});
});
