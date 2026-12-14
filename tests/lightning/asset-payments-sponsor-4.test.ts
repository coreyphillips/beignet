/**
 * #2187 Step 6b, contract section 12 with v1.1 MUST-2: a fee rate change
 * never wedges a claim between the one-input path and the coin path, on
 * the test chain (helpers/asset-payments-sponsor.ts). S pays R's decided
 * HTLC 0 on S's commitment.
 *
 * - L2: R's selection kept (the host null at 10 sat/vB), the watcher at 1
 *   sat/vB at the next block: the same coin and transaction to the host,
 *   `signSweep` signs it, the payout taken.
 * - L3: a 2,500 sat carrier at 10 sat/vB, the host keeps its one-input
 *   payout and the engine's retain throws once, then `crash()` with the
 *   watcher at 20 sat/vB: the host's kept payout is taken by the one-input
 *   rule. Deviation from the review's text: 2.3's order selects a coin
 *   before the host is asked, so one selection is made; its coin goes when
 *   its pledge expires, as MUST-2's own text says.
 * - D3 (diff review SHOULD-1): L3, its one-input payout mined, then
 *   `crash()` with the clock 2 hours on: the start renewal leaves the
 *   selection out, so a direct selection of R's provider is given the
 *   coin.
 * - D6 (diff review recheck R-1): a kept sponsored selection whose claim
 *   the peer's timeout took, then `crash()` 2 hours on with the start's
 *   payout read throwing once, the peer's timeout 5 deep: the selection is
 *   still pledged (a read that throws keeps it, and #2187 Step 6c1 holds
 *   it), so a direct selection is refused its coin; at 6 deep the ended
 *   record is written and the coin given.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { payInvoice } from './helpers/asset-payments-node';
import { carrierSat, outputOfValue } from './helpers/asset-payments-chain';
import { Transaction } from 'bitcoinjs-lib';
import { satPerVbyteToSatPerKw } from '../../src/lightning/chain/types';
import {
	expiryOf,
	outpointOf,
	pay,
	sponsorWorld,
	type IOutpoint,
	type ISponsorWorld
} from './helpers/asset-payments-sponsor';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/** L3's world: R's 2,500 sat carrier claimed by the host's kept one-input payout after a selection was made. */
async function oneInputEnd(
	c: ISponsorWorld
): Promise<{ at: IOutpoint; h: number }> {
	const R = c.R;
	c.refuseFulfils(R);
	const inv = c.w.receiver.node.createInvoice({
		amountMsat: 5000n,
		description: 'sponsor L3'
	});
	payInvoice(c.w, inv, { wireAmountMsat: 2_500_000n });
	await c.w.settle();
	const parent = c.exit(c.S);
	const at = outpointOf(parent, outputOfValue(parent, 2_500));
	c.host[R].receiptThrowsOnce = true;
	const h = await c.mine(parent);
	expect(c.host[R].contexts.map((x) => x.ins)).to.deep.equal([1]);
	expect(c.spends(R, at)).to.deep.equal([]);
	c.rate[R] = 20;
	await c.crash(R);
	await c.advanceTo(h + 1);
	return { at, h };
}

describe('Routed asset payments: a fee rate change never wedges a claim between its two paths (#2187 Step 6b, section 12 with v1.1 MUST-2, L2, L3, D3, D6)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-sponsor-4-');
	let c: ISponsorWorld | undefined;
	afterEach(() => {
		c?.close();
		c = undefined;
		s.release();
	});

	it('L2. the selection kept at 10 sat/vB, the watcher at 1 sat/vB: the same coin and transaction to the host, signed, the payout taken', async () => {
		await withPaymentsSwitch(async () => {
			c = await sponsorWorld(s, { generation: 5, coins: { R: [50_000] } });
			const R = c.R;
			c.refuseFulfils(R);
			await pay(c, 0);
			const parent = c.exit(c.S);
			const at = outpointOf(parent, outputOfValue(parent, carrierSat(0)));
			c.host[R].nullFor = 1;
			const h = await c.mine(parent);
			expect(c.selections(R)).to.have.length(1);
			c.rate[R] = 1;
			await c.advanceTo(h + 1);
			const contexts = c.host[R].contexts;
			expect(contexts).to.have.length(2);
			expect(contexts[1].hex).to.equal(contexts[0].hex);
			expect([contexts[1].ins, contexts[1].outs]).to.deep.equal([2, 2]);
			const sent = c.spends(R, at);
			expect(sent).to.have.length.at.least(1);
			expect(sent[sent.length - 1].ins).to.have.length(2);
			await c.mineSpend(R, at);
		});
	});

	it("L3. a 2,500 sat carrier, the host's one-input payout kept and the retain thrown once, crash() at 20 sat/vB: the kept payout taken by the one-input rule", async () => {
		await withPaymentsSwitch(async () => {
			c = await sponsorWorld(s, { generation: 5, coins: { R: [50_000] } });
			const R = c.R;
			const { at } = await oneInputEnd(c);
			const sent = c.spends(R, at);
			expect(sent).to.have.length.at.least(1);
			const payout = sent[sent.length - 1];
			expect([payout.ins.length, payout.outs.length]).to.deep.equal([1, 1]);
			expect(payout.toHex()).to.equal(
				[...c.host[R].kept.values()][0].toString('hex')
			);
			expect(c.selects[R]).to.have.length(1);
			await c.mineSpend(R, at);
		});
	});

	it('D3 (diff review SHOULD-1). L3, its one-input payout mined, then crash() 2 hours on: the selection is not pledged again, so a direct selection is given the coin', async () => {
		const realNow = Date.now;
		try {
			await withPaymentsSwitch(async () => {
				c = await sponsorWorld(s, { generation: 5, coins: { R: [50_000] } });
				const R = c.R;
				const { at } = await oneInputEnd(c);
				expect(c.selections(R)).to.have.length(1);
				const coin = c.selections(R)[0].ins[1];
				const h = await c.mineSpend(R, at);
				Date.now = (): number => realNow() + 2 * 3600_000;
				await c.crash(R);
				await c.advanceTo(h + 1);
				const given = await (c.node(R) as Any).fundingProvider
					.selectFeeBumpInputs(1_000n, satPerVbyteToSatPerKw(10), {
						confirmedOnly: true
					})
					.then(
						(x: { inputs: { prevTx: Buffer; prevOutputIndex: number }[] }) =>
							x.inputs.map(
								(i) =>
									`${Transaction.fromBuffer(i.prevTx).getId()}:${
										i.prevOutputIndex
									}`
							),
						(e: Error) => ['refused: ' + e.message]
					);
				expect(given).to.deep.equal([
					`${Buffer.from(coin.hash).reverse().toString('hex')}:${coin.index}`
				]);
			});
		} finally {
			Date.now = realNow;
		}
	});

	it("D6 (diff review recheck R-1). a kept selection the peer's timeout beat, crash() 2 hours on at 5 deep with the start's payout read throwing once: still pledged, a direct selection is refused its coin; at 6 deep given", async () => {
		const realNow = Date.now;
		const store = (): Record<string, (...a: unknown[]) => unknown> =>
			c!.store(c!.R) as unknown as Record<string, (...a: unknown[]) => unknown>;
		try {
			await withPaymentsSwitch(async () => {
				c = await sponsorWorld(s, { generation: 5, coins: { R: [50_000] } });
				const R = c.R;
				c.refuseFulfils(R);
				await pay(c, 0);
				const E = expiryOf(c, 0);
				c.host[R].nullWhen = (): boolean => true;
				const parent = c.exit(c.S);
				const at = outpointOf(parent, outputOfValue(parent, carrierSat(0)));
				await c.mine(parent);
				expect(c.selections(R)).to.have.length(1);
				await c.advanceTo(E);
				const h = await c.standIn(parent, at.index);
				// #2187 Step 6c1 (2.1, 2.3): before 6 deep, where the coin is held
				// whatever the read.
				await c.advanceTo(h + 5);
				// The start renewal's read of the outpoint's payout throws once.
				const st = store();
				const read = st.assetOpeningPayout.bind(st);
				let thrown = 0;
				st.assetOpeningPayout = (...a: unknown[]): unknown => {
					if (
						!thrown &&
						a[1] === at.txid &&
						a[2] === undefined &&
						a[3] === at.index
					) {
						thrown++;
						throw new Error('test: payout read fails once');
					}
					return read(...a);
				};
				Date.now = (): number => realNow() + 2 * 3600_000;
				await c.crash(R);
				delete st.assetOpeningPayout;
				expect(thrown).to.equal(1);
				const got = await (c.node(R) as Any).fundingProvider
					.selectFeeBumpInputs(1_000n, satPerVbyteToSatPerKw(10), {
						confirmedOnly: true
					})
					.then(
						(x: { inputs: unknown[] }) => 'given ' + x.inputs.length,
						(e: Error) => 'refused: ' + e.message
					);
				expect(got.startsWith('refused'), got).to.equal(true);
				// #2187 Step 6c1 (2.1): at h + 6 the ended record is written and
				// the coin given.
				await c.advanceTo(h + 6);
				const given = await (c.node(R) as Any).fundingProvider
					.selectFeeBumpInputs(1_000n, satPerVbyteToSatPerKw(10), {
						confirmedOnly: true
					})
					.then(
						(x: { inputs: unknown[] }) => 'given ' + x.inputs.length,
						(e: Error) => 'refused: ' + e.message
					);
				expect(given).to.equal('given 1');
			});
		} finally {
			Date.now = realNow;
			if (c) delete store().assetOpeningPayout;
		}
	});
});
