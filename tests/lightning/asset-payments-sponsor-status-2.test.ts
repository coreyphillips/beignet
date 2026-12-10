/**
 * #2187 Step 6c1, contract section 10 with v1.1 (MUST-1, MUST-2,
 * SHOULD-4, SHOULD-6): the sponsor count at generation 6, from the
 * watcher once a commitment is on the chain, and a ledger read that
 * throws, on the test chain (helpers/asset-payments-held.ts). Carriers
 * are 1,000 sat; the watcher's rate is its default 10 sat/vB.
 *
 * - S1 at generation 6, as at 5.
 * - S2: S's commitment mined, R's first selection failing: `needed` 2
 *   for R's claim with no coin kept, 1 once its selection is kept and the
 *   claim waits in the mempool, 0 once its output is spent 6 deep.
 * - S3: the ledger read throws twice: T3 once, the last count answered;
 *   pin (NIT-5): at the watcher's rate of 20 sat/vB the status says 20
 *   and a coin of 7,730 sat.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { carrierSat, outputOfValue } from './helpers/asset-payments-chain';
import { outpointOf, pay } from './helpers/asset-payments-sponsor';
import { stall } from './helpers/asset-payments-raise';
import {
	heldWorld,
	linesOf,
	s1Case,
	status,
	T3,
	type IHeldWorld
} from './helpers/asset-payments-held';

describe('Routed asset payments: the sponsor count from the chain and its faults (#2187 Step 6c1, section 10 with v1.1, S1 at 6, S2, S3)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-sponsor-status-2-');
	let c: IHeldWorld | undefined;
	afterEach(() => {
		c?.close();
		c = undefined;
		s.release();
	});

	it("S1 (generation 6). R's decided HTLCs 2 and 4, an undecided hold 0, S's own payment 0, a forward across B 4; ready 2, shortfall 0 and 2", async () => {
		await s1Case(s, 6);
	});

	it("S2. S's commitment mined: needed 2 for R's claim, 1 once its selection is kept, 0 once its output is spent 6 deep", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, { generation: 5, coins: { R: [50_000] } });
			const R = c.R;
			c.refuseFulfils(R);
			await pay(c, 0);
			expect(status(c, R).needed, 'from the ledger').to.equal(2);
			const parent = c.exit(c.S);
			const at = outpointOf(parent, outputOfValue(parent, carrierSat(0)));
			// The first selection fails, so the claim waits a block for its coin.
			c.failSelects[R] = 1;
			const h = await c.mine(parent);
			expect(c.spends(R, at), 'no claim yet').to.deep.equal([]);
			expect(status(c, R).needed, 'no coin kept').to.equal(2);
			// The pass that selects reads the need before it: the next one counts the kept coin.
			await stall(c, h + 1);
			expect(c.spends(R, at), 'the claim').to.have.length(1);
			await stall(c, h + 2);
			expect(status(c, R).needed, 'the claim in the mempool').to.equal(1);
			await stall(c, h + 3);
			expect(status(c, R).needed, 'still in the mempool').to.equal(1);
			const m = await c.mineSpend(R, at);
			await c.advanceTo(m + 6);
			expect(status(c, R).needed, 'spent 6 deep').to.equal(0);
		});
	});

	it('S3. the ledger read throws twice: T3 once, the last count answered', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, { generation: 5, coins: { R: [50_000] } });
			const R = c.R;
			c.refuseFulfils(R);
			await pay(c, 0);
			expect(status(c, R).needed).to.equal(2);
			const st = c.store(R) as unknown as Record<
				string,
				(...a: unknown[]) => unknown
			>;
			st.readAssetSpliceJournal = (): never => {
				throw new Error('test: the ledger read fails');
			};
			try {
				expect(status(c, R).needed).to.equal(2);
				expect(status(c, R).needed).to.equal(2);
			} finally {
				delete st.readAssetSpliceJournal;
			}
			expect(linesOf(c, R, T3)).to.deep.equal([
				T3 + 'test: the ledger read fails'
			]);
			expect(status(c, R).needed).to.equal(2);
			// Pin (v1.1 NIT-5): the rate and the coin are the watcher's.
			c.rate[R] = 20;
			const at20 = status(c, R);
			expect([at20.ratePerVbyte, at20.coinSatoshis]).to.deep.equal([
				20,
				7_730n
			]);
		});
	});
});
