/**
 * #2187 Step 6c1, contract section 10 with v1.1 (NIT-1, SHOULD-6): the
 * guards of the sponsor rule, and the ledger count at generation 5, on the
 * test chain (helpers/asset-payments-held.ts). Carriers are 1,000 sat;
 * the watcher's rate is its default 10 sat/vB (coin 4,030 sat).
 *
 * - G1 (guard, green at base; control H3): the switch off after R's
 *   decided HTLC, S's commitment mined: the rule answers undefined at
 *   every read (where given), `needed` 0 (on the code), nothing frozen; a
 *   selection given R's coin, as at base.
 * - G2 (guard, green on the code): switch on, a node with no channel of
 *   the profile (R's predicate answers no) and four coins, a decided HTLC
 *   on its channel: `needed` 0; the rule's `held` empty and `spends` 0;
 *   nothing frozen; a max selection takes all four.
 * - N5 (diff review NOTE-5): every provider's rule setter throws once:
 *   the node gives the rule again at the next block, and it is read.
 * - N5b (recheck R-e): every provider's rule setter always throws: the
 *   node tries it at every block and reports it once.
 * - S1 at generation 5: R's decided HTLC 2, two 4, an undecided hold 0;
 *   S's own payment 0; a forward across B 4; ready 2, shortfall 0 and 2.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { scratch } from './helpers/channel-type-pairs';
import {
	withPaymentsSwitch,
	withPaymentsSwitchOff
} from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { pay } from './helpers/asset-payments-sponsor';
import { selectDirect } from './helpers/asset-payments-raise';
import {
	heldWorld,
	prune,
	rule,
	s1Case,
	status,
	type IHeldWorld
} from './helpers/asset-payments-held';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

describe('Routed asset payments: the sponsor rule behind the switch, and the ledger count (#2187 Step 6c1, section 10 with v1.1, G1, G2, S1 at 5)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-sponsor-status-');
	let c: IHeldWorld | undefined;
	const realNow = Date.now;
	afterEach(() => {
		Date.now = realNow;
		c?.close();
		c = undefined;
		s.release();
	});

	it("G1 (guard; control H3). the switch off after R's decided HTLC: the rule answers undefined at every read, needed 0, nothing frozen; S's commitment mined: R's coin given to a selection, as at base", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 5,
				coins: { R: [50_000, 20_000] }
			});
			c.refuseFulfils(c.R);
			await pay(c, 0);
		});
		// #2187 Step 6d (4.3): the switch is on by default, so the guard
		// turns it off itself after the build.
		await withPaymentsSwitchOff(async () => {
			const w = c!;
			const R = w.R;
			const before = w.answers[R].length;
			const parent = w.exit(w.S);
			const h = await w.mine(parent);
			await w.advanceTo(h + 1);
			await w.advanceTo(h + 2);
			const p = (w.node(R) as Any).fundingProvider;
			if (typeof p.keepSponsorCoins === 'function') {
				await prune(w, R);
				expect(w.answers[R].length, 'read after the switch').to.be.above(
					before
				);
				expect(
					w.answers[R].slice(before).every((a) => a === undefined),
					'the rule answers undefined'
				).to.equal(true);
				expect(p.sponsorKept.size).to.equal(0);
				expect((w.node(R) as Any).getFinalSponsorStatus().needed).to.equal(0);
			}
			expect(w.wallet[R].wallet.listFrozenUtxos!()).to.deep.equal([]);
			const coin = w.wallet[R].coins().find((x) => x.value === 50_000)!;
			expect(
				await selectDirect(w, R, 30_000n, 2_500, { confirmedOnly: true })
			).to.deep.equal([coin.tx_hash + ':' + coin.tx_pos]);
		});
	});

	it('G2 (guard). switch on, no channel of the profile, four coins and a decided HTLC: needed 0, the rule empty, nothing frozen, a max selection takes all four', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 5,
				coins: { R: [2_000, 5_000, 20_000, 50_000] }
			});
			const R = c.R;
			c.refuseFulfils(R);
			await pay(c, 0);
			(c.node(R) as Any).profileChannel = (): boolean => false;
			expect(status(c, R).needed).to.equal(0);
			await prune(c, R);
			const r = rule(c, R)!;
			expect([r.held.size, r.spends]).to.deep.equal([0, 0]);
			expect(c.wallet[R].wallet.listFrozenUtxos!()).to.deep.equal([]);
			const all = await (c.node(R) as Any).fundingProvider
				.selectMaxDualFundingInputs()
				.then((x: { inputs: { prevTx: Buffer }[] }) =>
					x.inputs.map((i) => Transaction.fromBuffer(i.prevTx).outs[0].value)
				);
			expect(all.sort((a: number, b: number) => a - b)).to.deep.equal([
				2_000, 5_000, 20_000, 50_000
			]);
		});
	});

	it('N5 (diff review NOTE-5). a provider whose rule setter throws once is given the rule at the next block', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 5,
				coins: { R: [50_000] },
				wrap: (p: Any): void => {
					const keep = p.keepSponsorCoins?.bind(p);
					if (!keep) return;
					let thrown = false;
					p.keepSponsorCoins = (given: unknown): void => {
						if (!thrown) {
							thrown = true;
							throw new Error('test: the setter fails once');
						}
						keep(given);
					};
				}
			});
			const R = c.R;
			status(c, R);
			await c.advanceTo(c.book.tip + 1);
			expect(c.reads[R], 'the rule read after the retry').to.be.above(0);
		});
	});

	it('N5b (recheck R-e). a provider whose rule setter always throws is tried at every block and reported once', async () => {
		const calls: [number, number] = [0, 0];
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 5,
				coins: { R: [50_000] },
				wrap: (p: Any, i: 0 | 1): void => {
					if (!p.keepSponsorCoins) return;
					p.keepSponsorCoins = (): void => {
						calls[i]++;
						throw new Error('test: the setter always fails');
					};
				}
			});
			const R = c.R;
			// The first report fell during the build: count from a fresh mark.
			(c.node(R) as Any).sponsorSetterReported = false;
			const lines = c.w.nodeErrors[R].length;
			const before = calls[R];
			for (let n = 1; n <= 3; n++) await c.advanceTo(c.book.tip + 1);
			expect(calls[R] - before, 'tried at each block').to.be.at.least(3);
			expect(
				c.w.nodeErrors[R].slice(lines).filter(
					(m) => m === 'test: the setter always fails'
				)
			).to.have.length(1);
		});
	});

	it("S1 (generation 5). R's decided HTLCs 2 and 4, an undecided hold 0, S's own payment 0, a forward across B 4; ready 2, shortfall 0 and 2", async () => {
		await s1Case(s, 5);
	});
});
