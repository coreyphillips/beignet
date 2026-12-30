/**
 * Under mainnet's rules, the wallet's coins pay 25,000 sats at most for one
 * claim of an asset payment with its raises, and for one channel 25,000 and
 * 15,000 more for each payment open in the commitment (the network's record).
 * At the cap a claim keeps its rate.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { anchorKids, inMempool } from './helpers/asset-payments-anchor';
import { carrierSat, outputOfValue } from './helpers/asset-payments-chain';
import {
	children,
	claimFee,
	paid,
	raiseWorld,
	stall,
	stalledClaim,
	type IRaiseWorld
} from './helpers/asset-payments-raise';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { outpointOf, pay } from './helpers/asset-payments-sponsor';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { scratch } from './helpers/channel-type-pairs';
import { records } from './helpers/final-network';

const CLAIM_CAP = 25_000;
const PAYMENT_CAP = 15_000;

describe("Mainnet's rules: what the wallet's coins pay for an asset channel's claims", function () {
	this.timeout(60_000);
	withAssetOpens();
	const s = scratch('final-claim-cap-');
	let c: IRaiseWorld | undefined;
	afterEach(() => {
		c?.close();
		c = undefined;
		s.release();
	});
	const world = async (rules: boolean): Promise<IRaiseWorld> => {
		c = await raiseWorld(s, {
			generation: 6,
			coins: { R: [90_000, 90_000, 90_000, 90_000] }
		});
		if (rules) {
			records().turnOnMainnetRules(c.w.p.stores[c.R]);
			// A node reads this once, and the world has made its nodes by now.
			(c.node(c.R) as unknown as { finalRules: boolean }).finalRules = true;
		}
		return c;
	};
	/** What `claim` pays with the last of its children. */
	const total = (w: IRaiseWorld, claim: Transaction): number => {
		const top = children(w, w.R, claim).at(-1);
		return claimFee(w, w.R, claim) + (top ? paid(w, w.R, top) : 0);
	};

	for (const rules of [false, true])
		it(`one claim with its raises ${
			rules ? 'pays 25,000 sats at most' : 'has no such cap without the rules'
		}`, () =>
			withPaymentsSwitch(async () => {
				const w = await world(rules);
				const { claim, h, E } = await stalledClaim(w);
				for (const at of [
					h + 6,
					h + 12,
					E - 20,
					E - 18,
					E - 16,
					E - 14,
					E - 12
				])
					await stall(w, at, { skip: true });
				const all = total(w, claim);
				if (rules) expect(all).to.be.within(CLAIM_CAP - 300, CLAIM_CAP);
				else expect(all).to.be.above(CLAIM_CAP);
			}));

	for (const [title, ours] of [
		["the peer's commitment", false],
		['its own commitment', true]
	] as const)
		it(`the first claim on ${title} pays 25,000 sats at most, whatever the rate`, () =>
			withPaymentsSwitch(async () => {
				const w = await world(true);
				w.refuseFulfils(w.R);
				await pay(w, 0);
				w.rate[w.R] = 200;
				const parent = w.exit(ours ? w.R : w.S);
				await w.mine(parent);
				const [claim] = w.spends(
					w.R,
					outpointOf(parent, outputOfValue(parent, carrierSat(0)))
				);
				expect(claimFee(w, w.R, claim)).to.be.within(
					CLAIM_CAP - 300,
					CLAIM_CAP
				);
			}));

	it("the commitment's child pays 25,000 sats at most, whatever the rate", () =>
		withPaymentsSwitch(async () => {
			const w = await world(true);
			w.refuseFulfils(w.R);
			await pay(w, 0);
			w.rate[w.R] = 200;
			const parent = await inMempool(w, w.S);
			const [child] = anchorKids(w, w.R, parent);
			expect(paid(w, w.R, child)).to.be.within(CLAIM_CAP - 300, CLAIM_CAP);
		}));

	for (const payments of [3, 4])
		it(`the claims of a channel with ${payments} payments pay ${
			25 + 15 * payments
		},000 sats at most`, () =>
			withPaymentsSwitch(async () => {
				const w = await world(true);
				w.refuseFulfils(w.R);
				const all = [...Array(payments).keys()];
				for (const n of all) await pay(w, n);
				w.rate[w.R] = 50;
				const parent = w.exit(w.S);
				const h = await w.mine(parent);
				for (const at of [h + 6, h + 12, h + 18])
					await stall(w, at, { skip: true });
				const totals = all.map((n) => {
					const sent = w.spends(
						w.R,
						outpointOf(parent, outputOfValue(parent, carrierSat(n)))
					);
					return sent.length ? total(w, sent.at(-1)!) : 0;
				});
				expect(Math.max(...totals)).to.be.at.most(CLAIM_CAP);
				const most = CLAIM_CAP + payments * PAYMENT_CAP;
				const paidInAll = totals.reduce((a, b) => a + b, 0);
				expect(paidInAll).to.be.within(most - 1_000, most);
			}));
});
