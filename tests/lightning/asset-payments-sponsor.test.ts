/**
 * #2187 Step 6b, contract section 12 with v1.1: a wallet coin pays the
 * claim an HTLC output of the private splice profile cannot (sections 1
 * and 2), on the test chain, which judges every spend by its own rules
 * (helpers/asset-payments-sponsor.ts). S pays R over 1,000 sat carriers;
 * the watcher's rate is its default 10 sat/vB unless a case says otherwise.
 *
 * - G1 (guard, green at base; control K1): the switch off: R's builder on
 *   S's commitment at 10 sat/vB builds no claim of the HTLC, at 1 sat/vB
 *   the base's one (`claimBytes`); S's commitment mined and 3 blocks: R's
 *   wallet never asked, its coin unspent.
 * - G2 (guard, green at base): switch on, R's watcher at 1 sat/vB: the
 *   host's context has one input, one output and no fee inputs; the wallet
 *   never asked; the payout taken.
 * - K1 (5, 6): R's decided HTLC, S's commitment mined: one selection; the
 *   host gets two inputs (input 1 the coin) and two outputs (output 0 the
 *   carrier whole, output 1 the change) with `feeInputs` naming the coin;
 *   the payout taken by the chain at 10 sat/vB or more; mined: the coin
 *   spent, the change R's.
 * - K2 (5, 6): S's offered HTLC, R's commitment mined: S's timeout claim
 *   with a coin, nothing broadcast before E, taken at E.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import {
	paymentsSwitch,
	withPaymentsSwitch,
	withPaymentsSwitchOff
} from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { claimBytes } from './helpers/channel-type-record';
import { carrierSat, outputOfValue } from './helpers/asset-payments-chain';
import {
	feeOf,
	outpointOf,
	pay,
	sponsorWorld,
	type ISponsorWorld
} from './helpers/asset-payments-sponsor';

describe('Routed asset payments: a wallet coin pays the claim of an HTLC output of the private splice profile (#2187 Step 6b, section 12 with v1.1, G1, G2, K1, K2)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-sponsor-');
	let c: ISponsorWorld | undefined;
	afterEach(() => {
		c?.close();
		c = undefined;
		s.release();
	});

	it("G1 (guard; control K1). the switch off: R's builder on S's commitment builds no HTLC claim at 10 sat/vB and the base's one at 1; S's commitment mined and 3 blocks: R's wallet never asked, its coin unspent", async () => {
		await withPaymentsSwitch(async () => {
			c = await sponsorWorld(s, { generation: 5, coins: { R: [50_000] } });
			c.refuseFulfils(c.R);
			await pay(c, 0);
		});
		// #2187 Step 6d (4.3): the switch is on by default, so the guard
		// turns it off itself after the build.
		await withPaymentsSwitchOff(async () => {
			const w = c!;
			expect(paymentsSwitch().enabled).to.equal(false);
			const parent = w.exit(w.S);
			const at = outputOfValue(parent, carrierSat(0));
			const on = (rate: number): unknown[] =>
				claimBytes(
					w.claimsOf(w.R, parent, rate).filter((x) => x.outputIndex === at)
				);
			expect(on(10)).to.deep.equal([]);
			expect(on(1)).to.deep.equal([
				{
					outputIndex: at,
					relativeDelay: 1,
					absoluteHeight: 0,
					tx: null,
					confirmedOnly: true,
					assetBalanceOutput: false,
					sponsor: false,
					paymentHash: null,
					htlcId: null,
					recover: true,
					matchesAssetPayout: false,
					confirmAssetPayout: true,
					child: false
				}
			]);
			const coin = w.wallet[w.R].coins()[0];
			const h = await w.mine(parent);
			await w.advanceTo(h + 3);
			expect(w.selects[w.R]).to.deep.equal([]);
			expect(w.spends(w.R, outpointOf(parent, at))).to.deep.equal([]);
			expect(w.wallet[w.R].coins().map((x) => x.tx_hash)).to.include(
				coin.tx_hash
			);
		});
	});

	it("G2 (guard). switch on, R's watcher at 1 sat/vB: the host's context has one input and one output and no fee inputs; the wallet never asked; the payout taken", async () => {
		await withPaymentsSwitch(async () => {
			c = await sponsorWorld(s, { generation: 5, coins: { R: [50_000] } });
			c.refuseFulfils(c.R);
			await pay(c, 0);
			c.rate[c.R] = 1;
			const parent = c.exit(c.S);
			const at = outputOfValue(parent, carrierSat(0));
			const h = await c.mine(parent);
			await c.advanceTo(h + 1);
			const contexts = c.host[c.R].contexts;
			expect(contexts).to.have.length(1);
			expect([contexts[0].ins, contexts[0].outs]).to.deep.equal([1, 1]);
			expect(contexts[0].feeInputs).to.equal(undefined);
			expect(c.selects[c.R]).to.deep.equal([]);
			const spends = c.spends(c.R, outpointOf(parent, at));
			expect(spends).to.have.length.at.least(1);
			await c.mineSpend(c.R, outpointOf(parent, at));
			expect(c.book.confirmed.map((x) => x.tx.getId())).to.include(
				spends[spends.length - 1].getId()
			);
		});
	});

	for (const g of [5, 6] as const)
		it(`K1 (${g}). R's decided HTLC, S's commitment mined: one selection; the host gets the coin as input 1, output 0 the carrier whole and output 1 the change, feeInputs naming the coin; taken at 10 sat/vB or more; the coin spent, the change R's`, async () => {
			await withPaymentsSwitch(async () => {
				c = await sponsorWorld(s, { generation: g, coins: { R: [50_000] } });
				c.refuseFulfils(c.R);
				await pay(c, 0);
				const coin = c.wallet[c.R].coins()[0];
				const parent = c.exit(c.S);
				const at = outputOfValue(parent, carrierSat(0));
				const h = await c.mine(parent);
				await c.advanceTo(h + 1);
				expect(c.selects[c.R]).to.have.length(1);
				expect(c.selections(c.R)).to.have.length(1);
				const ctx = c.host[c.R].contexts;
				expect(ctx).to.have.length(1);
				expect([ctx[0].kind, ctx[0].ins, ctx[0].outs]).to.deep.equal([
					'htlc_success',
					2,
					2
				]);
				const sent = c.spends(c.R, outpointOf(parent, at));
				expect(sent).to.have.length.at.least(1);
				const payout = sent[sent.length - 1];
				expect(
					Buffer.from(payout.ins[1].hash).reverse().toString('hex')
				).to.equal(coin.tx_hash);
				expect(payout.outs[0].value).to.equal(carrierSat(0));
				expect(payout.outs[1].script.equals(c.wallet[c.R].script)).to.equal(
					true
				);
				expect(
					(ctx[0].feeInputs ?? []).map(
						(f) =>
							`${Buffer.from(f.hash).reverse().toString('hex')}:${f.index} ${
								f.value
							}`
					)
				).to.deep.equal([`${coin.tx_hash}:${coin.tx_pos} 50000`]);
				const fee = feeOf(payout, [carrierSat(0), 50_000]);
				expect(fee).to.be.at.least(10 * payout.virtualSize());
				await c.mineSpend(c.R, outpointOf(parent, at));
				const left = c.wallet[c.R].coins();
				expect(left.map((x) => x.tx_hash)).to.deep.equal([payout.getId()]);
				expect(left[0].value).to.equal(payout.outs[1].value);
			});
		});

	for (const g of [5, 6] as const)
		it(`K2 (${g}). S's offered HTLC, R's commitment mined: S's timeout claim with a coin, nothing before E, taken at E`, async () => {
			await withPaymentsSwitch(async () => {
				c = await sponsorWorld(s, { generation: g, coins: { S: [50_000] } });
				await pay(c, 0, true);
				const E = c.w.sender.manager.assetPaymentsOffered(c.w.p.channelId)!
					.htlcs[0].cltvExpiry;
				const parent = c.exit(c.R);
				const at = outputOfValue(parent, carrierSat(0));
				await c.mine(parent);
				await c.advanceTo(E - 1);
				expect(c.spends(c.S, outpointOf(parent, at))).to.deep.equal([]);
				await c.advanceTo(E);
				const sent = c.spends(c.S, outpointOf(parent, at));
				expect(sent).to.have.length.at.least(1);
				const payout = sent[sent.length - 1];
				expect([
					payout.ins.length,
					payout.outs.length,
					payout.locktime
				]).to.deep.equal([2, 2, E]);
				expect(c.host[c.S].contexts.map((x) => x.kind)).to.deep.equal([
					'htlc_timeout'
				]);
				await c.mineSpend(c.S, outpointOf(parent, at));
				expect(c.wallet[c.S].coins().map((x) => x.tx_hash)).to.deep.equal([
					payout.getId()
				]);
			});
		});
});
