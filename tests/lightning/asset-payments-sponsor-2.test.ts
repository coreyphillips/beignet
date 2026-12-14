/**
 * #2187 Step 6b, contract section 12 with v1.1: the coin on the claims of
 * this side's own commitment and on the penalties (sections 2.1 and 2.2),
 * on the test chain (helpers/asset-payments-sponsor.ts). Carriers are
 * 1,000 sat; the watcher's rate is its default 10 sat/vB.
 *
 * - K3: R's own commitment: the second-level success with a coin through
 *   `sponsorFinalClaim` (as at the base), then after the delay the delayed
 *   claim of its output with a second coin; both taken.
 * - K4: S's commitment of the state before HTLC 1's round, which holds
 *   HTLC 0, mined: R's penalty of HTLC 0's output, key path, with a coin,
 *   taken.
 * - K5: K4 with R's penalty held, then S's second-level timeout of HTLC 0
 *   mined at E: R's penalty of its output with a coin, taken before S's
 *   delay. S's builder builds nothing on its own revoked commitment, so
 *   its second-level timeout is the template R's host was given, with a
 *   fee coin added, stood in (a deviation from the contract's text).
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	carrierSat,
	outputOfValue,
	PERMISSIVE
} from './helpers/asset-payments-chain';
import { assetUpdateHistory } from '../../src/lightning/storage/asset-update-history';
import {
	expiryOf,
	outpointOf,
	pay,
	sponsorWorld,
	type ISponsorWorld
} from './helpers/asset-payments-sponsor';

/** R's view of S's commitment at the state that holds HTLC 0 alone. */
function revokedOfS(c: ISponsorWorld): Transaction {
	const history = assetUpdateHistory(c.store(c.R), c.w.p.id);
	const n = [...history.states.keys()].find((k) => {
		const htlcs = history.states.get(k)!.htlcs;
		return htlcs.length === 1 && htlcs[0].id === '0';
	})!;
	return Transaction.fromHex(
		history.states.get(n)!.members[0].remoteCommitment
	);
}

describe("Routed asset payments: the coin on the claims of this side's own commitment and on the penalties (#2187 Step 6b, section 12 with v1.1, K3, K4, K5)", function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-sponsor-2-');
	let c: ISponsorWorld | undefined;
	afterEach(() => {
		c?.close();
		c = undefined;
		s.release();
	});

	it("K3. R's own commitment: the second-level success with a coin, then after the delay the delayed claim of its output with a second coin; both taken", async () => {
		await withPaymentsSwitch(async () => {
			c = await sponsorWorld(s, {
				generation: 5,
				coins: { R: [50_000, 40_000] }
			});
			c.refuseFulfils(c.R);
			await pay(c, 0);
			const parent = c.exit(c.R);
			const at = outputOfValue(parent, carrierSat(0));
			const h = await c.mine(parent);
			await c.advanceTo(h + 1);
			const second = c.spends(c.R, outpointOf(parent, at));
			expect(second, 'the second-level success').to.have.length.at.least(1);
			expect(second[second.length - 1].ins.length).to.equal(2);
			const h2 = await c.mineSpend(c.R, outpointOf(parent, at));
			const child = second[second.length - 1];
			const delay = c.store(c.R).loadFinalDaemonOpening(c.w.p.id)!.session.terms
				.remoteToSelfDelay;
			await c.advanceTo(h2 + delay - 2);
			expect(c.spends(c.R, outpointOf(child, 0))).to.deep.equal([]);
			await c.advanceTo(h2 + delay - 1);
			const delayed = c.spends(c.R, outpointOf(child, 0));
			expect(delayed, 'the delayed claim').to.have.length.at.least(1);
			const payout = delayed[delayed.length - 1];
			expect([payout.ins.length, payout.outs.length]).to.deep.equal([2, 2]);
			expect(payout.outs[0].value).to.equal(carrierSat(0));
			expect(
				c.host[c.R].contexts.map((x) => `${x.kind} ${x.ins}`)
			).to.deep.equal([
				'htlc_second_level_success 2',
				'second_level_delayed 2'
			]);
			await c.mineSpend(c.R, outpointOf(child, 0));
		});
	});

	it("K4. S's commitment of the state before HTLC 1's round mined: R's penalty of HTLC 0's output, key path, with a coin, taken", async () => {
		await withPaymentsSwitch(async () => {
			c = await sponsorWorld(s, { generation: 5, coins: { R: [50_000] } });
			await pay(c, 0, true);
			await pay(c, 1, true);
			const revoked = revokedOfS(c);
			const at = outputOfValue(revoked, carrierSat(0));
			const h = await c.mine(revoked, PERMISSIVE);
			await c.advanceTo(h + 1);
			const sent = c.spends(c.R, outpointOf(revoked, at));
			expect(sent, 'the penalty').to.have.length.at.least(1);
			const payout = sent[sent.length - 1];
			expect([payout.ins.length, payout.outs.length]).to.deep.equal([2, 2]);
			expect(payout.ins[0].witness).to.have.length(1);
			expect(payout.outs[0].value).to.equal(carrierSat(0));
			expect(
				c.host[c.R].contexts
					.filter((x) => x.outpoint === `${revoked.getId()}:${at}`)
					.map((x) => x.kind)
			).to.deep.equal(['htlc_revocation']);
			await c.mineSpend(c.R, outpointOf(revoked, at));
		});
	});

	it("K5. K4 with R's penalty held, then S's second-level timeout of HTLC 0 mined at E: R's penalty of its output with a coin, taken before S's delay", async () => {
		await withPaymentsSwitch(async () => {
			c = await sponsorWorld(s, {
				generation: 5,
				coins: { R: [50_000, 40_000] }
			});
			await pay(c, 0, true);
			await pay(c, 1, true);
			const E = expiryOf(c, 0);
			const revoked = revokedOfS(c);
			const at = outpointOf(revoked, outputOfValue(revoked, carrierSat(0)));
			// R's host answers nothing for HTLC 0's output, so S's spend wins it.
			c.host[c.R].nullWhen = (x): boolean =>
				x.outpoint === `${at.txid}:${at.index}`;
			await c.mine(revoked, PERMISSIVE);
			const asked = c.host[c.R].contexts.find(
				(x) => x.outpoint === `${at.txid}:${at.index}`
			);
			expect(asked?.kind, "R's penalty asked with a coin").to.equal(
				'htlc_revocation'
			);
			expect(asked!.ins).to.equal(2);
			await c.advanceTo(E);
			// S's builder builds nothing on its own revoked commitment, so its
			// second-level timeout stands in: the template, a fee coin added.
			const timeout = Transaction.fromHex(asked!.secondLevel!);
			const fee = c.fund(c.S, 10_000);
			timeout.addInput(fee.getHash(), 0, 0xffffffff);
			timeout.setWitness(0, [
				Buffer.alloc(64),
				Buffer.alloc(64),
				Buffer.of(0x51),
				Buffer.alloc(33, 0xc0)
			]);
			timeout.setWitness(1, [Buffer.alloc(72), Buffer.alloc(33, 2)]);
			const h2 = await c.mine(timeout, PERMISSIVE);
			await c.advanceTo(h2 + 1);
			const second = outpointOf(timeout, 0);
			const sent = c.spends(c.R, second);
			expect(
				sent,
				"R's penalty of the second-level output"
			).to.have.length.at.least(1);
			const payout = sent[sent.length - 1];
			expect([payout.ins.length, payout.outs.length]).to.deep.equal([2, 2]);
			expect(
				c.host[c.R].contexts
					.filter((x) => x.outpoint === `${second.txid}:0`)
					.map((x) => x.kind)
			).to.deep.equal(['second_level_revocation']);
			const h3 = await c.mineSpend(c.R, second);
			const delay = c.store(c.S).loadFinalDaemonOpening(c.w.p.id)!.session.terms
				.remoteToSelfDelay;
			expect(h3).to.be.below(h2 + delay);
		});
	});
});
