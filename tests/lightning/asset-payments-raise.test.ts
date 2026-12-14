/**
 * #2187 Step 6b2, contract section 9 with v1.1: a wallet child of a
 * sponsored asset HTLC claim's change raises the claim while it waits in
 * the mempool (sections 1 and 2), on the test chain, which judges every
 * transaction (helpers/asset-payments-raise.ts). S pays R one 1,000 sat
 * carrier; R's watcher rate is 10 sat/vB unless a case says otherwise; S's
 * commitment is mined at h and R's claim goes out at h's pass.
 *
 * - G1 (guard, green at base; control C1): the switch off, R at 1 sat/vB:
 *   the base's one-input claim stalled 8 blocks: R sends only the claim; no
 *   restore with options, no release, no `output-claim` record; R's claims
 *   carry no `raise`.
 * - G2 (guard, green at base): switch on, R at 1 sat/vB: the one-input
 *   payout stalled 8 blocks: no child, no child record, no pledge of a
 *   transaction spending its outputs, no fault (the pin of mutant O-2).
 * - C1 (5, 6): R's sponsored claim stalled: h + 1 to h + 5 no child and the
 *   change pledged at each pass; at h + 6 child 0: input `<claim>:1` at
 *   sequence 0xfffffffd, one output to the claim's change script, locktime
 *   h + 6, fee `ceil(15 * (Vc + V)) - Fc`; taken; the claim, the host's one
 *   context and the one selection unchanged; mined: its output R's.
 * - C2: C1 stalled with skips to h + 6, h + 12, E - 20, E - 18, E - 16,
 *   E - 14, E - 12, E - 10: children at the first six, rates 15, 22.5,
 *   33.75, 50.625, 75.94 and 100, each locktime its height; at E - 12 and
 *   E - 10 no child and one T6 + T7 line each; R's chain refused none.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { scratch } from './helpers/channel-type-pairs';
import {
	paymentsSwitch,
	withPaymentsSwitch,
	withPaymentsSwitchOff
} from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { carrierSat, outputOfValue } from './helpers/asset-payments-chain';
import { outpointOf, pay } from './helpers/asset-payments-sponsor';
import {
	RBF,
	T7,
	childKey,
	children,
	claimFee,
	measured,
	paid,
	pkg,
	pointOf,
	pooled,
	raiseLines,
	raiseWorld,
	refusedOf,
	stall,
	stalledClaim,
	type IRaiseWorld
} from './helpers/asset-payments-raise';

/** Whether any of `txs` spends an output of `tx`. */
const spendsOutputOf = (txs: Transaction[], tx: Transaction): boolean =>
	txs.some((t) => t.ins.some((i) => pointOf(i).startsWith(tx.getId() + ':')));

describe('Routed asset payments: a wallet child raises a sponsored asset HTLC claim in the mempool (#2187 Step 6b2, section 9 with v1.1, G1, G2, C1, C2)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-raise-');
	let c: IRaiseWorld | undefined;
	afterEach(() => {
		c?.close();
		c = undefined;
		s.release();
	});

	it("G1 (guard; control C1). the switch off, R at 1 sat/vB: the base's one-input claim stalled 8 blocks: R sends only the claim; no restore with options, no release, no output-claim record; R's claims carry no raise", async () => {
		await withPaymentsSwitch(async () => {
			c = await raiseWorld(s, { generation: 5, coins: { R: [50_000] } });
			c.refuseFulfils(c.R);
			await pay(c, 0);
		});
		// #2187 Step 6d (4.3): the switch is on by default, so the guard
		// turns it off itself after the build.
		await withPaymentsSwitchOff(async () => {
			const w = c!;
			const R = w.R;
			expect(paymentsSwitch().enabled).to.equal(false);
			w.rate[R] = 1;
			const parent = w.exit(w.S);
			const at = outpointOf(parent, outputOfValue(parent, carrierSat(0)));
			const h = await w.mine(parent);
			const sent = w.spends(R, at);
			expect(sent, 'the claim at h').to.have.length.at.least(1);
			const claim = sent[sent.length - 1];
			expect(claim.ins).to.have.length(1);
			await stall(w, h + 8);
			expect(pooled(w, R, claim)).to.equal(true);
			expect(
				w.spends(R, at).every((t) => t.getId() === claim.getId())
			).to.equal(true);
			expect(spendsOutputOf(w.published(R), claim)).to.equal(false);
			expect(w.restores[R].filter((x) => x.options)).to.deep.equal([]);
			expect(w.releases[R]).to.deep.equal([]);
			expect(w.records(R)).to.deep.equal([]);
			expect(
				w
					.claimsOf(R, parent, 1)
					.filter(
						(x) => (x as unknown as { raise?: unknown }).raise !== undefined
					)
			).to.deep.equal([]);
		});
	});

	it('G2 (guard). switch on, R at 1 sat/vB: the one-input payout stalled 8 blocks: no child, no child record, no pledge of a transaction spending its outputs', async () => {
		await withPaymentsSwitch(async () => {
			c = await raiseWorld(s, { generation: 5, coins: { R: [50_000] } });
			const R = c.R;
			c.refuseFulfils(R);
			await pay(c, 0);
			c.rate[R] = 1;
			const parent = c.exit(c.S);
			const at = outpointOf(parent, outputOfValue(parent, carrierSat(0)));
			const h = await c.mine(parent);
			const sent = c.spends(R, at);
			expect(sent).to.have.length.at.least(1);
			const payout = sent[sent.length - 1];
			expect(payout.ins).to.have.length(1);
			const errors = c.w.nodeErrors[R].length;
			await stall(c, h + 8);
			// The raise neither runs nor faults on a payout with no change.
			expect(
				c.w.nodeErrors[R].slice(errors).filter(
					(m) => !m.startsWith('Stub asset host was asked to')
				)
			).to.deep.equal([]);
			expect(pooled(c, R, payout)).to.equal(true);
			expect(spendsOutputOf(c.published(R), payout)).to.equal(false);
			expect(
				c.records(R).filter((r) => r.template === childKey(payout.getId(), 0))
			).to.deep.equal([]);
			expect(
				spendsOutputOf(
					c.pledges[R].map((raw) => Transaction.fromHex(raw)),
					payout
				)
			).to.equal(false);
		});
	});

	for (const g of [5, 6] as const)
		it(`C1 (${g}). R's sponsored claim stalled: no child to h + 5 and the change pledged; at h + 6 child 0 of the change at 15 sat/vB for the package, locktime h + 6, taken; the claim, host and selection unchanged; mined: its output R's`, async () => {
			await withPaymentsSwitch(async () => {
				c = await raiseWorld(s, { generation: g, coins: { R: [50_000] } });
				const R = c.R;
				const { claim, h, at, change } = await stalledClaim(c);
				expect(claim.ins).to.have.length(2);
				for (let t = h + 1; t <= h + 5; t++) {
					await stall(c!, t);
					expect(children(c!, R, claim), 'no child at ' + t).to.deep.equal([]);
					expect(c!.frozen(R, change), 'the change pledged at ' + t).to.equal(
						true
					);
				}
				await stall(c, h + 6);
				const kids = children(c, R, claim);
				expect(kids).to.have.length(1);
				const k = kids[0];
				expect(k.ins.map((i) => `${pointOf(i)} ${i.sequence}`)).to.deep.equal([
					`${claim.getId()}:1 ${RBF}`
				]);
				expect(k.outs).to.have.length(1);
				expect(k.outs[0].script.equals(claim.outs[1].script)).to.equal(true);
				expect([k.version, k.locktime]).to.deep.equal([2, h + 6]);
				const Fc = claimFee(c, R, claim);
				const Fk = paid(c, R, k);
				expect(Fk).to.equal(
					Math.ceil(15 * (claim.virtualSize() + measured(1))) - Fc
				);
				expect(pkg(claim, Fc, k, Fk)).to.be.at.least(15);
				expect(pooled(c, R, k), 'child 0 taken').to.equal(true);
				expect(c.spends(R, change).map((t) => t.getId())).to.include(k.getId());
				expect(
					c.spends(R, at).every((t) => t.getId() === claim.getId())
				).to.equal(true);
				expect(c.host[R].contexts).to.have.length(1);
				expect(c.selects[R]).to.have.length(1);
				await c.mineSpend(R, at);
				await c.mineSpend(R, change);
				expect(
					c.wallet[R].coins().map((u) => `${u.tx_hash}:${u.tx_pos}`)
				).to.deep.equal([`${k.getId()}:0`]);
			});
		});

	it('C2. C1 stalled with skips: children at h + 6, h + 12, E - 20, E - 18, E - 16, E - 14 at 15, 22.5, 33.75, 50.625, 75.94 and 100; at E - 12 and E - 10 no child and one T6 + T7 line each; each replaces the one before', async () => {
		await withPaymentsSwitch(async () => {
			c = await raiseWorld(s, { generation: 5, coins: { R: [50_000] } });
			const R = c.R;
			const { claim, h, E } = await stalledClaim(c);
			const Fc = claimFee(c, R, claim);
			const heights = [h + 6, h + 12, E - 20, E - 18, E - 16, E - 14];
			const rates = [15, 22.5, 33.75, 50.625, 75.9375, 100];
			for (const [n, t] of heights.entries()) {
				await stall(c!, t, { skip: true });
				const kids = children(c!, R, claim);
				expect(kids, 'child ' + n + ' at ' + t).to.have.length(n + 1);
				const k = kids[n];
				expect(k.locktime).to.equal(t);
				const rate = pkg(claim, Fc, k, paid(c!, R, k));
				expect(rate, 'the package of child ' + n).to.be.within(
					rates[n],
					rates[n] * 1.005 + 0.01
				);
				expect(pooled(c!, R, k), 'child ' + n + ' taken').to.equal(true);
				if (n > 0)
					expect(
						pooled(c!, R, kids[n - 1]),
						'child ' + (n - 1) + ' replaced'
					).to.equal(false);
			}
			for (const [n, t] of [E - 12, E - 10].entries()) {
				await stall(c, t, { skip: true });
				expect(children(c, R, claim)).to.have.length(6);
				expect(raiseLines(c, R, T7), 'T7 at ' + t).to.have.length(n + 1);
			}
			const kids = children(c, R, claim).map((k) => k.getId());
			expect(refusedOf(c, R).filter((x) => kids.includes(x))).to.deep.equal([]);
			expect(raiseLines(c, R)).to.have.length(2);
		});
	});
});
