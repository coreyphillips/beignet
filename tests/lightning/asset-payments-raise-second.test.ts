/**
 * #2187 Step 6c2, contract section 10 with v1.1: the raise of the zero-fee
 * second-level spends from this node's own commitment (sections 4.1 to
 * 4.3), in 6c1's S5 world: S pays R HTLC 0, R decides it and S's host
 * refuses the fulfil; R's own commitment mined at h; R's sponsored
 * second-level success waits in R's mempool. Carriers 1,000 sat; the
 * watcher's rate 10 sat/vB.
 * - G4 (guard, green at base; control L1): paid with the switch on, then
 *   off: the spend stalled 8 blocks: no child, no coin record, no claim
 *   with `raise`.
 * - L1 (5, 6): child 0 at h + 6 (locktime h + 6, input 0 the spend's
 *   change, the change's script), none before; the package at least 1.5
 *   times the spend's first rate; its record under the child's key.
 * - L2: the coin's previous transaction recorded under its txid at the
 *   spend's selection.
 * - L2b (v1.1 SHOULD-3): the profile predicate throwing once at the
 *   selection: the record written all the same, and child 0 at h + 6.
 * - L1b (4.3, a mutant pin): the spend retained after its due height (its
 *   coin funded after h): child 0 six blocks after it was sent, none
 *   before.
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
import { carrierSat, outputOfValue } from './helpers/asset-payments-chain';
import { outpointOf, pay } from './helpers/asset-payments-sponsor';
import {
	children,
	claimFee,
	paid,
	pkg,
	pointOf,
	pooled,
	stall
} from './helpers/asset-payments-raise';
import { heldWorld, type IHeldWorld } from './helpers/asset-payments-held';
import { ownSpend } from './helpers/asset-payments-refusals';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const idOf = (hash: Buffer): string =>
	Buffer.from(hash).reverse().toString('hex');

/** Side R's own records keyed by their own txid (coins' previous transactions). */
const coinRecords = (c: IHeldWorld): string[] =>
	c
		.records(c.R)
		.filter((r) => r.template === Transaction.fromHex(r.raw).getId())
		.map((r) => r.template);

describe('Routed asset payments: the raise of the second-level spends from the own commitment (#2187 Step 6c2, section 10 with v1.1, G4, L1, L2)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-raise-second-');
	let c: IHeldWorld | undefined;
	afterEach(() => {
		c?.close();
		c = undefined;
		s.release();
	});

	it('G4 (guard, green at base; control L1). paid with the switch on, then off: the spend stalled 8 blocks: no child, no coin record, no claim with raise', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, { generation: 5, coins: { R: [50_000, 40_000] } });
			c.refuseFulfils(c.R);
			await pay(c, 0);
		});
		// #2187 Step 6d (4.3, SHOULD-8): the switch is on by default, so the
		// guard turns it off itself after the pay.
		await withPaymentsSwitchOff(async () => {
			const w = c!;
			const R = w.R;
			const parent = w.exit(R);
			const at = outpointOf(parent, outputOfValue(parent, carrierSat(0)));
			expect(w.claimsOf(R, parent, 10).filter((k) => !!k.raise)).to.deep.equal(
				[]
			);
			const h = await w.mine(parent);
			await stall(w, h + 8);
			for (const spend of w.spends(R, at))
				expect(children(w, R, spend)).to.deep.equal([]);
			expect(coinRecords(w)).to.deep.equal([]);
		});
	});

	for (const gen of [5, 6] as const)
		it(`L1 (${gen}). child 0 at h + 6, none before: locktime h + 6, input 0 the change, the change's script; the package at least 1.5 times the first rate; its record`, async () => {
			await withPaymentsSwitch(async () => {
				c = await heldWorld(s, {
					generation: gen,
					coins: { R: [50_000, 40_000] }
				});
				const R = c.R;
				const { h, spend } = await ownSpend(c);
				expect(spend.ins).to.have.length(2);
				expect(spend.outs).to.have.length(2);
				await stall(c, h + 5);
				expect(children(c, R, spend)).to.deep.equal([]);
				await stall(c, h + 6);
				const kids = children(c, R, spend);
				expect(kids).to.have.length(1);
				const [k] = kids;
				expect(k.locktime).to.equal(h + 6);
				expect(pointOf(k.ins[0])).to.equal(spend.getId() + ':1');
				expect(k.outs[0].script.equals(spend.outs[1].script)).to.equal(true);
				const fee = claimFee(c, R, spend);
				const first = fee / spend.virtualSize();
				expect(pkg(spend, fee, k, paid(c, R, k))).to.be.at.least(1.5 * first);
				expect(pooled(c, R, k)).to.equal(true);
			});
		});

	it("L2. the coin's previous transaction recorded under its txid at the spend's selection", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, { generation: 5, coins: { R: [50_000, 40_000] } });
			const { spend } = await ownSpend(c);
			const coin = idOf(spend.ins[1].hash);
			expect(coinRecords(c)).to.deep.equal([coin]);
		});
	});

	it('L2b (v1.1 SHOULD-3). the profile predicate throwing once at the selection: the record written, and child 0 at h + 6', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, { generation: 5, coins: { R: [50_000, 40_000] } });
			const R = c.R;
			const node = c.node(R) as Any;
			const own = node.profileChannel.bind(node);
			let thrown = 0;
			node.profileChannel = (id: Buffer): boolean => {
				if (
					thrown === 0 &&
					String(new Error().stack).includes('claimFinalOutput')
				) {
					thrown++;
					throw new Error('test: the predicate throws');
				}
				return own(id);
			};
			const { h, spend } = await ownSpend(c);
			expect(thrown).to.equal(1);
			expect(coinRecords(c)).to.deep.equal([idOf(spend.ins[1].hash)]);
			await stall(c, h + 6);
			expect(children(c, R, spend)).to.have.length(1);
		});
	});

	it('L1b (4.3, mutant pin). the spend retained later than its due height (its coin funded after h): child 0 six blocks after it was sent, none before', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, { generation: 5 });
			const R = c.R;
			c.refuseFulfils(R);
			await pay(c, 0);
			const parent = c.exit(R);
			const at = outpointOf(parent, outputOfValue(parent, carrierSat(0)));
			const h = await c.mine(parent);
			expect(c.spends(R, at), 'no coin at h').to.deep.equal([]);
			c.fund(R, 50_000);
			let sentAt = 0;
			for (let x = h + 1; x <= h + 4 && !sentAt; x++) {
				await stall(c, x);
				if (c.spends(R, at).length) sentAt = x;
			}
			expect(sentAt, 'the spend sent after h').to.be.above(h);
			const spend = c.spends(R, at).slice(-1)[0];
			await stall(c, sentAt + 5, { skip: true });
			expect(
				children(c, R, spend),
				'none before its sent height + 6'
			).to.deep.equal([]);
			await stall(c, sentAt + 6);
			expect(children(c, R, spend).map((k) => k.locktime)).to.deep.equal([
				sentAt + 6
			]);
		});
	});
});
