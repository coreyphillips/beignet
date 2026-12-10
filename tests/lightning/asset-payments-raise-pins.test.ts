/**
 * #2187 Step 6b2: pins of the mutants that section 9's cases left alive
 * (the worker's mutants-<head>.log names each), on the test chain
 * (helpers/asset-payments-raise.ts).
 *
 * - N1 (v1.1 NIT-1): the host answers null for 3 blocks, so the claim goes
 *   out at h + 3: no child to h + 8, child 0 at h + 9.
 * - N2 (2.5 step 4): the renewal throws once at h + 6: reported with T6,
 *   and child 0 still goes out at h + 6.
 * - N3 (v1.1 NIT-4): R's raise given a spend of the HTLC output that is not
 *   the claim: null, no wallet call, no record.
 * - R2 (2.4, BIP 125): R's rate 99.72 at h + 6, back to 10 at h + 12: child
 *   1, at the cap, pays child 0's fee plus its own vsize at least, and is
 *   taken.
 * - K1's world is 6,000, 6,000 and 4,100 with a pass at h + 7 since #2187
 *   Step 6c3 (section 8's recipe).
 * - K4 (v1.1 MUST-1, 2.5 step 4): K1's world to child 1, a prune, the claim
 *   and child 1 dropped and the claim sent again, then a pass: the 6,000
 *   coin child 1 held is not pledged again, so a direct selection takes it.
 * - K5 (2.4): K1's world with an unconfirmed 20,000 sat coin of R's at
 *   h + 18: the selection takes confirmed coins only, so no child 2.
 *
 * Texts are literals.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	PERMISSIVE,
	carrierSat,
	chainOf,
	outputOfValue,
	standIn
} from './helpers/asset-payments-chain';
import { outpointOf, pay } from './helpers/asset-payments-sponsor';
import {
	children,
	paid,
	pointOf,
	pooled,
	raiseLines,
	raiseWorld,
	selectDirect,
	stall,
	stalledClaim,
	type IRaiseWorld
} from './helpers/asset-payments-raise';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

describe('Routed asset payments: pins of the raise (#2187 Step 6b2, N1 to N3, R2, K4, K5)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-raise-pins-');
	let c: IRaiseWorld | undefined;
	afterEach(() => {
		c?.close();
		c = undefined;
		s.release();
	});

	/** K1's world (coins 6,000, 6,000 and 4,100 since #2187 Step 6c3) to child 1 at h + 12. */
	async function toChildOne(w: IRaiseWorld): Promise<{
		claim: Transaction;
		h: number;
		six: string;
		k1: Transaction;
	}> {
		const { claim, h } = await stalledClaim(w);
		await stall(w, h + 6, { skip: true });
		// #2187 Step 6c3 (1.5): the count falls a pass after child 0.
		await stall(w, h + 7);
		await stall(w, h + 12, { skip: true });
		const kids = children(w, w.R, claim);
		expect(kids, 'child 1').to.have.length(2);
		return { claim, h, six: pointOf(kids[1].ins[1]), k1: kids[1] };
	}

	it('N1 (v1.1 NIT-1). the claim out at h + 3: no child to h + 8, child 0 at h + 9', async () => {
		await withPaymentsSwitch(async () => {
			c = await raiseWorld(s, { generation: 5, coins: { R: [50_000] } });
			const R = c.R;
			c.refuseFulfils(R);
			await pay(c, 0);
			const parent = c.exit(c.S);
			const at = outpointOf(parent, outputOfValue(parent, carrierSat(0)));
			c.host[R].nullFor = 3;
			const h = await c.mine(parent);
			await stall(c, h + 2);
			expect(c.spends(R, at), 'no claim to h + 2').to.deep.equal([]);
			await stall(c, h + 3);
			const sent = c.spends(R, at);
			expect(sent, 'the claim at h + 3').to.have.length.at.least(1);
			const claim = sent[sent.length - 1];
			for (let t = h + 4; t <= h + 8; t++) {
				await stall(c, t);
				expect(children(c, R, claim), 'no child at ' + t).to.deep.equal([]);
			}
			await stall(c, h + 9);
			const kids = children(c, R, claim);
			expect(kids).to.have.length(1);
			expect(kids[0].locktime).to.equal(h + 9);
		});
	});

	it('N2 (2.5 step 4). the renewal throws once at h + 6: reported with T6, child 0 still at h + 6', async () => {
		await withPaymentsSwitch(async () => {
			c = await raiseWorld(s, { generation: 5, coins: { R: [50_000] } });
			const R = c.R;
			const { claim, h } = await stalledClaim(c);
			await stall(c, h + 5);
			c.failPledge[R] = (raw): boolean =>
				Transaction.fromHex(raw).ins.some(
					(i) => pointOf(i) === `${claim.getId()}:1`
				);
			await stall(c, h + 6);
			expect(c.failPledge[R], 'the pledge thrown').to.equal(undefined);
			expect(raiseLines(c, R, 'test: no pledge')).to.have.length(1);
			const kids = children(c, R, claim);
			expect(kids).to.have.length(1);
			expect(pooled(c, R, kids[0])).to.equal(true);
		});
	});

	it("N3 (v1.1 NIT-4). R's raise given a spend of the HTLC output that is not the claim: null, no wallet call, no record", async () => {
		await withPaymentsSwitch(async () => {
			c = await raiseWorld(s, { generation: 5, coins: { R: [50_000] } });
			const R = c.R;
			const { claim, h, parent, at } = await stalledClaim(c);
			await stall(c, h + 6, { skip: true });
			expect(children(c, R, claim)).to.have.length(1);
			const claim0 = c
				.claimsOf(R, parent, 10)
				.find((x) => x.outputIndex === at.index) as Any;
			expect(typeof claim0?.raise).to.equal('function');
			const pledges = c.pledges[R].length;
			const restores = c.restores[R].length;
			const got = await claim0.raise(standIn(parent, at.index), {
				sourceHeight: h,
				tip: h + 12
			});
			expect(got).to.equal(null);
			expect(c.pledges[R]).to.have.length(pledges);
			expect(c.restores[R]).to.have.length(restores);
			expect(children(c, R, claim)).to.have.length(1);
		});
	});

	it("R2 (2.4, BIP 125). rate 99.72 at h + 6, 10 at h + 12: child 1 at the cap pays child 0's fee plus its vsize, taken", async () => {
		await withPaymentsSwitch(async () => {
			c = await raiseWorld(s, { generation: 5, coins: { R: [50_000] } });
			const R = c.R;
			const { claim, h } = await stalledClaim(c);
			c.rate[R] = 99.72;
			await stall(c, h + 6, { skip: true });
			c.rate[R] = 10;
			await stall(c, h + 12, { skip: true });
			const [k0, k1] = children(c, R, claim);
			expect(k1, 'child 1').to.not.equal(undefined);
			expect(paid(c, R, k1)).to.be.at.least(paid(c, R, k0) + k1.virtualSize());
			expect(pooled(c, R, k1)).to.equal(true);
			expect(pooled(c, R, k0)).to.equal(false);
		});
	});

	it('K4 (v1.1 MUST-1). K1 to child 1, a prune, both dropped and the claim back alone, then a pass: the 6,000 coin stays held (#2187 Step 6c1), a direct selection is refused it', async () => {
		await withPaymentsSwitch(async () => {
			c = await raiseWorld(s, {
				generation: 5,
				coins: { R: [6_000, 6_000, 4_100] }
			});
			const R = c.R;
			const { claim, h, six, k1 } = await toChildOne(c);
			await selectDirect(c, R, 100_000n, 2_500, { confirmedOnly: true });
			c.drop(R, k1.getId());
			c.drop(R, claim.getId());
			await (c.node(R) as Any)._chainBackend.broadcastTransaction(
				claim.toHex()
			);
			await stall(c, h + 13);
			// #2187 Step 6c1 (2.2, 3.3): the top's other input stays held after
			// the eviction, frozen and refused.
			expect(
				c.frozen(R, {
					txid: six.split(':')[0],
					index: Number(six.split(':')[1])
				})
			).to.equal(true);
			expect(
				await selectDirect(c, R, 2_000n, 2_500, { confirmedOnly: true })
			).to.not.include(six);
		});
	});

	it("K5 (2.4). K1's world with an unconfirmed 20,000 sat coin of R's at h + 18: confirmed coins only, so no child 2", async () => {
		await withPaymentsSwitch(async () => {
			c = await raiseWorld(s, {
				generation: 5,
				coins: { R: [6_000, 6_000, 4_100] }
			});
			const R = c.R;
			const { claim, h } = await toChildOne(c);
			const from = c.fund(c.S, 25_000);
			const coin = new Transaction();
			coin.version = 2;
			coin.addInput(from.getHash(), 0, 0xffffffff);
			coin.addOutput(Buffer.from(c.wallet[R].script), 20_000);
			coin.setWitness(0, [Buffer.alloc(64)]);
			chainOf(c.node(R)).admit(coin, PERMISSIVE);
			expect(
				c.wallet[R].coins().some((u) => u.tx_hash === coin.getId())
			).to.equal(true);
			const before = raiseLines(c, R).length;
			await stall(c, h + 18, { skip: true });
			expect(children(c, R, claim)).to.have.length(2);
			expect(raiseLines(c, R).slice(before)).to.have.length(1);
		});
	});
});
