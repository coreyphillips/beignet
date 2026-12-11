/**
 * #2187 Step 6c1, contract section 10 with v1.1 (MUST-1, MUST-2,
 * SHOULD-4, SHOULD-6): the sponsor count at generation 6, from the
 * watcher once a commitment is on the chain, and a ledger read that
 * throws, on the test chain (helpers/asset-payments-held.ts). Carriers
 * are 1,000 sat; the watcher's rate is its default 10 sat/vB.
 *
 * - S1 at generation 6, as at 5.
 * - S2: from the ledger 4 (R's claim's 2 and, from #2187 Step 6c4, its
 *   anchor child's 2); S's commitment mined, R's first selection failing:
 *   `needed` 2 for R's claim with no coin kept, 1 once its selection is kept and the
 *   claim waits in the mempool, 0 once its output is spent 6 deep.
 * - S3: the ledger read throws twice: T3 once, the last count answered
 *   (4 with Step 6c4's anchor child);
 *   pin (NIT-5): at the watcher's rate of 20 sat/vB the status says 20
 *   and a coin of 7,730 sat.
 * - S8 (diff review MUST-2): R's claim in the mempool, needed 1 and a coin
 *   kept; one pass whose listUnspent of the HTLC output throws: needed
 *   still 1 and the same coin kept.
 * - S10 (diff review MUST-2): R's claim confirmed, then the server lists a
 *   later entry of the HTLC output whose fetch throws: the confirmed spend
 *   wrote 0, so the count is 0, not the carried 1.
 * - S9 (diff review MUST-3): S's commitment confirmed with the HTLC's claim
 *   left out (as for a commitment that lacks the HTLC): 0 at 10 deep, not
 *   the ledger's 4 (2 before Step 6c4's anchor child).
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
import { createHash } from 'crypto';
import {
	heldWorld,
	kept,
	linesOf,
	prune,
	s1Case,
	status,
	T3,
	type IHeldWorld
} from './helpers/asset-payments-held';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

describe('Routed asset payments: the sponsor count from the chain and its faults (#2187 Step 6c1, section 10 with v1.1, S1 at 6, S2, S3, S8, S9, S10)', function () {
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
			// #2187 Step 6c4 (5.2): the ledger adds the anchor child's 2.
			expect(status(c, R).needed, 'from the ledger').to.equal(4);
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
			// #2187 Step 6c4 (5.2): the ledger adds the anchor child's 2.
			expect(status(c, R).needed).to.equal(4);
			const st = c.store(R) as unknown as Record<
				string,
				(...a: unknown[]) => unknown
			>;
			st.readAssetSpliceJournal = (): never => {
				throw new Error('test: the ledger read fails');
			};
			try {
				expect(status(c, R).needed).to.equal(4);
				expect(status(c, R).needed).to.equal(4);
			} finally {
				delete st.readAssetSpliceJournal;
			}
			expect(linesOf(c, R, T3)).to.deep.equal([
				T3 + 'test: the ledger read fails'
			]);
			expect(status(c, R).needed).to.equal(4);
			// Pin (v1.1 NIT-5): the rate and the coin are the watcher's.
			c.rate[R] = 20;
			const at20 = status(c, R);
			expect([at20.ratePerVbyte, at20.coinSatoshis]).to.deep.equal([
				20,
				7_730n
			]);
		});
	});

	it('S8 (diff review MUST-2). a claims pass whose read of the HTLC output throws keeps that output counted and its coin kept', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 5,
				coins: { R: [50_000, 20_000, 9_000] }
			});
			const R = c.R;
			c.refuseFulfils(R);
			await pay(c, 0);
			const parent = c.exit(c.S);
			const at = outpointOf(parent, outputOfValue(parent, carrierSat(0)));
			const h = await c.mine(parent);
			await stall(c, h + 1);
			expect(c.spends(R, at), 'the claim').to.have.length(1);
			await stall(c, h + 2);
			expect(status(c, R).needed).to.equal(1);
			await prune(c, R);
			const keptBefore = [...kept(c, R)];
			expect(keptBefore).to.have.length(1);
			const cw: Any = (c.node(R) as Any).chainWatcher;
			const target = Buffer.from(
				createHash('sha256').update(parent.outs[at.index].script).digest()
			)
				.reverse()
				.toString('hex');
			const listUnspent = cw.backend.listUnspent.bind(cw.backend);
			cw.backend.listUnspent = async (sh: string): Promise<unknown> => {
				if (sh === target) throw new Error('test: listUnspent fails');
				return listUnspent(sh);
			};
			try {
				await stall(c, h + 3);
			} finally {
				cw.backend.listUnspent = listUnspent;
			}
			expect(status(c, R).needed, 'after the faulted pass').to.equal(1);
			await prune(c, R);
			expect([...kept(c, R)]).to.deep.equal(keptBefore);
		});
	});

	it('S10 (diff review MUST-2). the claim confirmed, then a later history entry of its output whose fetch throws: 0, not the carried count', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, { generation: 5, coins: { R: [50_000] } });
			const R = c.R;
			c.refuseFulfils(R);
			await pay(c, 0);
			const parent = c.exit(c.S);
			const at = outpointOf(parent, outputOfValue(parent, carrierSat(0)));
			const h = await c.mine(parent);
			await stall(c, h + 1);
			await stall(c, h + 2);
			expect(status(c, R).needed, 'the claim in the mempool').to.equal(1);
			const m = await c.mineSpend(R, at);
			// A later entry the server lists that cannot be fetched.
			const cw: Any = (c.node(R) as Any).chainWatcher;
			const target = Buffer.from(
				createHash('sha256').update(parent.outs[at.index].script).digest()
			)
				.reverse()
				.toString('hex');
			const bogus = 'ee'.repeat(32);
			const history = cw.backend.getScriptHashHistory.bind(cw.backend);
			cw.backend.getScriptHashHistory = async (
				sh: string
			): Promise<unknown> => {
				const got = (await history(sh)) as unknown[];
				return sh === target ? [...got, { txid: bogus, height: 0 }] : got;
			};
			const fetch = cw.getHistoryTransaction.bind(cw);
			cw.getHistoryTransaction = async (
				txid: string,
				height: number
			): Promise<unknown> => {
				if (txid === bogus)
					throw new Error('test: the entry cannot be fetched');
				return fetch(txid, height);
			};
			await c.advanceTo(m + 1);
			expect(status(c, R).needed).to.equal(0);
		});
	});

	it('S9 (diff review MUST-3). a confirmed commitment with no claim of the profile counts 0, not the ledger', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, { generation: 5, coins: { R: [50_000] } });
			const R = c.R;
			c.refuseFulfils(R);
			await pay(c, 0);
			// #2187 Step 6c4 (5.2): the ledger adds the anchor child's 2.
			expect(status(c, R).needed, 'from the ledger').to.equal(4);
			// The HTLC's claim left out, as for a commitment that lacks the HTLC.
			const cw: Any = (c.node(R) as Any).chainWatcher;
			const build = cw.finalOutputClaims;
			cw.finalOutputClaims = (...a: unknown[]): unknown[] =>
				build(...a).filter((x: object): boolean => !('need' in x));
			const parent = c.exit(c.S);
			const h = await c.mine(parent);
			await c.advanceTo(h + 10);
			expect(status(c, R).needed).to.equal(0);
		});
	});
});
