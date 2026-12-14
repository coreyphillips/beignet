/**
 * #2187 Step 6b, contract section 12 with v1.1: a received HTLC of the
 * private splice profile ends exactly on the chain (section 5): by this
 * side's success spend or the payer's timeout, 6 deep, and the host hears
 * it (section 6), on the test chain (helpers/asset-payments-sponsor.ts).
 * S pays R over 1,000 sat carriers.
 *
 * - G3 (guard, green at base; control N1): the switch off: S's commitment
 *   mined, a stand-in spend of R's HTLC with the preimage 6 deep: no chain
 *   end record, no host outcome.
 * - N1 (5, 6): K1's payout mined at h: nothing at h + 5; at h + 6 R's host
 *   told fulfilled, RECEIVED, its allocations, no preimageRevealed; one
 *   end record and one ack; nothing more at h + 7.
 * - N2: R's decided HTLC with no coin; S's stand-in timeout at E + 1, 6
 *   deep: failed with preimageRevealed.
 * - N3: a held HTLC on S's commitment: R's tracking claim; S's stand-in
 *   timeout 6 deep: failed, no preimageRevealed.
 * - N4: R's own commitment: R's second-level success 6 deep fulfilled; a
 *   second HTLC the payer timed out on R's commitment, 6 deep: failed.
 * - N5: an HTLC R received in the round above the commitment that
 *   confirmed: at 6 deep failed.
 * - N6: S's revoked commitment (K4): each received HTLC of R's
 *   acknowledged state told failed at 6 deep; R's penalty claims carry no
 *   received mark.
 * - N7 (v1.1 MUST-3): R fulfils HTLC 0 in a round whose revocation S
 *   withholds; S's commitment of that round mined: at 6 deep R's host told
 *   fulfilled, no preimageRevealed.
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
import {
	carrierSat,
	outputOfValue,
	PERMISSIVE
} from './helpers/asset-payments-chain';
import { assetUpdateHistory } from '../../src/lightning/storage/asset-update-history';
import {
	chainEndText,
	expiryOf,
	outcomeText,
	outpointOf,
	pay,
	sponsorWorld,
	type ISponsorWorld
} from './helpers/asset-payments-sponsor';

const REVOKE_AND_ACK = 133;

/** R's host outcomes of received HTLCs, as text. */
const received = (c: ISponsorWorld): string[] =>
	c.outcomes[c.R]
		.filter((x) => x.direction === 'RECEIVED')
		.map((x) => outcomeText(x));

describe('Routed asset payments: a received HTLC of the private splice profile ends exactly on the chain (#2187 Step 6b, section 12 with v1.1, G3, N1 to N7)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-chain-received-');
	let c: ISponsorWorld | undefined;
	afterEach(() => {
		c?.close();
		c = undefined;
		s.release();
	});

	it('G3 (guard; control N1). the switch off: a stand-in spend with the preimage 6 deep: no chain end, no host outcome', async () => {
		let x: { hash: Buffer; preimage: Buffer } | undefined;
		await withPaymentsSwitch(async () => {
			c = await sponsorWorld(s, { generation: 5 });
			c.refuseFulfils(c.R);
			x = await pay(c, 0);
		});
		// #2187 Step 6d (4.3): the switch is on by default, so the guard
		// turns it off itself after the build.
		await withPaymentsSwitchOff(async () => {
			const w = c!;
			expect(paymentsSwitch().enabled).to.equal(false);
			const before = received(w).length;
			const parent = w.exit(w.S);
			await w.mine(parent);
			const h = await w.standIn(parent, outputOfValue(parent, carrierSat(0)), {
				preimage: x!.preimage
			});
			await w.advanceTo(h + 6);
			expect(w.chainEnds(w.R)).to.deep.equal([]);
			expect(received(w).length).to.equal(before);
		});
	});

	for (const g of [5, 6] as const)
		it(`N1 (${g}). K1's payout mined at h: nothing at h + 5; at h + 6 R's host told fulfilled, RECEIVED, its allocations; one end and one ack; nothing more at h + 7`, async () => {
			await withPaymentsSwitch(async () => {
				c = await sponsorWorld(s, { generation: g, coins: { R: [50_000] } });
				const R = c.R;
				c.refuseFulfils(R);
				await pay(c, 0);
				const before = received(c).length;
				const parent = c.exit(c.S);
				const at = outpointOf(parent, outputOfValue(parent, carrierSat(0)));
				const m = await c.mine(parent);
				await c.advanceTo(m + 1);
				const h = await c.mineSpend(R, at);
				await c.advanceTo(h + 5);
				expect(c.chainEnds(R)).to.deep.equal([]);
				expect(received(c).length).to.equal(before);
				await c.advanceTo(h + 6);
				expect(c.chainEnds(R).map(chainEndText)).to.deep.equal([
					'peer 0 fulfilled revealed=undefined'
				]);
				expect(c.told(R)).to.have.length(1);
				const told = c.outcomes[R].slice(-1)[0];
				expect(received(c).slice(before)).to.deep.equal([
					'RECEIVED fulfilled 0 revealed=undefined'
				]);
				expect(
					(told.allocations as { units: bigint }[]).map((a) => String(a.units))
				).to.have.length.at.least(1);
				await c.advanceTo(h + 7);
				expect(received(c).length).to.equal(before + 1);
				expect(c.chainEnds(R)).to.have.length(1);
			});
		});

	it("N2. R's decided HTLC with no coin; S's stand-in timeout at E + 1, 6 deep: failed with preimageRevealed", async () => {
		await withPaymentsSwitch(async () => {
			c = await sponsorWorld(s, { generation: 5 });
			const R = c.R;
			c.refuseFulfils(R);
			await pay(c, 0);
			const E = expiryOf(c, 0);
			const parent = c.exit(c.S);
			await c.mine(parent);
			await c.advanceTo(E);
			const h = await c.standIn(parent, outputOfValue(parent, carrierSat(0)));
			await c.advanceTo(h + 5);
			expect(c.chainEnds(R)).to.deep.equal([]);
			await c.advanceTo(h + 6);
			expect(c.chainEnds(R).map(chainEndText)).to.deep.equal([
				'peer 0 failed revealed=true'
			]);
			expect(received(c).slice(-1)).to.deep.equal([
				'RECEIVED failed 0 revealed=true'
			]);
		});
	});

	it("N3. a held HTLC on S's commitment: R's tracking claim; S's stand-in timeout 6 deep: failed, no preimageRevealed", async () => {
		await withPaymentsSwitch(async () => {
			c = await sponsorWorld(s, { generation: 5 });
			const R = c.R;
			await pay(c, 0, true);
			const E = expiryOf(c, 0);
			const parent = c.exit(c.S);
			const at = outputOfValue(parent, carrierSat(0));
			const tracking = c
				.claimsOf(R, parent, 10)
				.filter((x) => x.outputIndex === at);
			expect(
				tracking.map(
					(x) =>
						`${String(x.tx)} ${String(
							(x as unknown as { received?: true }).received
						)} ${String(x.htlcId)}`
				)
			).to.deep.equal(['null true 0']);
			await c.mine(parent);
			await c.advanceTo(E);
			const h = await c.standIn(parent, at);
			await c.advanceTo(h + 6);
			expect(c.chainEnds(R).map(chainEndText)).to.deep.equal([
				'peer 0 failed revealed=undefined'
			]);
			expect(received(c).slice(-1)).to.deep.equal([
				'RECEIVED failed 0 revealed=undefined'
			]);
		});
	});

	it("N4. R's own commitment: R's second-level success 6 deep fulfilled; a second HTLC the payer timed out on it, 6 deep: failed", async () => {
		await withPaymentsSwitch(async () => {
			c = await sponsorWorld(s, { generation: 5, coins: { R: [50_000] } });
			const R = c.R;
			c.refuseFulfils(R);
			await pay(c, 0);
			await pay(c, 1, true);
			const E = expiryOf(c, 1);
			const parent = c.exit(R);
			const zero = outpointOf(parent, outputOfValue(parent, carrierSat(0)));
			const m = await c.mine(parent);
			await c.advanceTo(m + 1);
			const h = await c.mineSpend(R, zero);
			await c.advanceTo(h + 5);
			expect(c.chainEnds(R)).to.deep.equal([]);
			await c.advanceTo(h + 6);
			expect(c.chainEnds(R).map(chainEndText)).to.deep.equal([
				'peer 0 fulfilled revealed=undefined'
			]);
			await c.advanceTo(E);
			const t = await c.standIn(parent, outputOfValue(parent, carrierSat(1)));
			await c.advanceTo(t + 6);
			expect(c.chainEnds(R).map(chainEndText)).to.deep.equal([
				'peer 0 fulfilled revealed=undefined',
				'peer 1 failed revealed=undefined'
			]);
		});
	});

	it('N5. an HTLC R received in the round above the commitment that confirmed: at 6 deep failed', async () => {
		await withPaymentsSwitch(async () => {
			c = await sponsorWorld(s, { generation: 5 });
			const R = c.R;
			const S = c.S;
			await pay(c, 0, true);
			const history = assetUpdateHistory(c.store(R), c.w.p.id);
			const acknowledged = Transaction.fromHex(
				history.latest!.members[0].remoteCommitment
			);
			c.w.p.link.drop((m) => m.from === S && m.type === REVOKE_AND_ACK);
			await pay(c, 1, true);
			expect(
				acknowledged.outs.some((o) => o.value === carrierSat(1)),
				'no output of HTLC 1'
			).to.equal(false);
			const h = await c.mine(acknowledged, PERMISSIVE);
			await c.advanceTo(h + 5);
			expect(c.chainEnds(R)).to.deep.equal([]);
			await c.advanceTo(h + 6);
			expect(c.chainEnds(R).map(chainEndText)).to.deep.equal([
				'peer 1 failed revealed=undefined'
			]);
		});
	});

	it("N6. S's revoked commitment: each received HTLC of R's acknowledged state told failed at 6 deep; R's penalty claims carry no received mark", async () => {
		await withPaymentsSwitch(async () => {
			c = await sponsorWorld(s, { generation: 5 });
			const R = c.R;
			await pay(c, 0, true);
			await pay(c, 1, true);
			const history = assetUpdateHistory(c.store(R), c.w.p.id);
			const n = [...history.states.keys()].find((k) => {
				const htlcs = history.states.get(k)!.htlcs;
				return htlcs.length === 1 && htlcs[0].id === '0';
			})!;
			const revoked = Transaction.fromHex(
				history.states.get(n)!.members[0].remoteCommitment
			);
			expect(
				c
					.claimsOf(R, revoked, 10)
					.filter((x) => (x as unknown as { received?: true }).received)
			).to.deep.equal([]);
			const h = await c.mine(revoked, PERMISSIVE);
			await c.advanceTo(h + 5);
			expect(c.chainEnds(R)).to.deep.equal([]);
			await c.advanceTo(h + 6);
			expect(c.chainEnds(R).map(chainEndText).sort()).to.deep.equal([
				'peer 0 failed revealed=undefined',
				'peer 1 failed revealed=undefined'
			]);
		});
	});

	it("N7 (v1.1 MUST-3). R fulfils HTLC 0 in a round whose revocation S withholds; S's commitment of that round mined: at 6 deep fulfilled, no preimageRevealed", async () => {
		await withPaymentsSwitch(async () => {
			c = await sponsorWorld(s, { generation: 5 });
			const R = c.R;
			const S = c.S;
			const x = await pay(c, 0, true);
			c.w.p.link.drop((m) => m.from === S && m.type === REVOKE_AND_ACK);
			expect(c.w.receiver.node.settleHeldHtlc(x.hash)).to.equal(true);
			await c.w.settle();
			const parent = c.exit(S);
			expect(
				parent.outs.some((o) => o.value === carrierSat(0)),
				'no HTLC output'
			).to.equal(false);
			const h = await c.mine(parent);
			await c.advanceTo(h + 5);
			expect(c.chainEnds(R)).to.deep.equal([]);
			await c.advanceTo(h + 6);
			expect(c.chainEnds(R).map(chainEndText)).to.deep.equal([
				'peer 0 fulfilled revealed=undefined'
			]);
			expect(received(c).slice(-1)).to.deep.equal([
				'RECEIVED fulfilled 0 revealed=undefined'
			]);
		});
	});
});
