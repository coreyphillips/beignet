/**
 * #2187 Step 6b2, contract section 9 with v1.1: the raise's cadence on
 * each kind of sponsored claim, and its rate (sections 2.2 to 2.4), on the
 * test chain (helpers/asset-payments-raise.ts).
 *
 * - C3 (v1.1 SHOULD-1): S's own payment's timeout claim (6b's K2 world, out
 *   at E) stalled: children at E + 6 and E + 12; with S's forward read
 *   throwing (read as forwarded), the next at E + 14; S's node reads a
 *   forward's link of HTLC 0 as forwarded.
 * - C4: R's own commitment (6b's K3 world): the zero-fee second-level
 *   success stalled 8 blocks: child 0 at h + 6 and no other spend of it
 *   (#2187 Step 6c2 raises it); the delayed claim of its
 *   output, then a crash: its child at its due height + 6 (none from + 1 to
 *   + 5), its due height read from the second-level transaction's.
 * - C5: R's penalty of S's second-level output (6b's K5 world) stalled from
 *   h2: a child at h2 + 6, at D - 20, then every 2 from D - 18 (D = h2 plus
 *   the world's delay).
 * - R1: R's coins 60,000 and 50,000 (50,000 and 25,000 until #2187 Step
 *   6c3); R's rate 40 at h + 6: package 40; back to 10: 60 at h + 12, 90
 *   at h + 18, 100 at h + 24 (the cap); at h + 30 no child, T6 + T7 and
 *   the top sent again; the rate at 150: 150 at h + 36 with the 60,000 sat
 *   coin as input 1. Since #2187 Step 6c3 (1.2) the claim takes the
 *   smaller kept coin that pays alone, the 50,000, and leaves the 60,000:
 *   with 50,000 and 25,000 it took the 25,000, so from 90 sat/vB the
 *   children took the 50,000 coin and the top at the cap had two inputs,
 *   which is never sent again. (Not section 9's 20,000: the wallet's
 *   selection prices its own input and a change output at the target
 *   rate, and refuses 20,000 at 150 sat/vB, needing 20,494.)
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
	PERMISSIVE,
	carrierSat,
	outputOfValue
} from './helpers/asset-payments-chain';
import { assetUpdateHistory } from '../../src/lightning/storage/asset-update-history';
import { expiryOf, outpointOf, pay } from './helpers/asset-payments-sponsor';
import {
	RBF,
	T7,
	children,
	claimFee,
	paid,
	pkg,
	pointOf,
	pooled,
	raiseLines,
	raiseWorld,
	stall,
	stalledClaim,
	type IRaiseWorld
} from './helpers/asset-payments-raise';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/** R's view of S's commitment at the state that holds HTLC 0 alone (6b's K4). */
function revokedOfS(c: IRaiseWorld): Transaction {
	const history = assetUpdateHistory(c.store(c.R), c.w.p.id);
	const n = [...history.states.keys()].find((k) => {
		const htlcs = history.states.get(k)!.htlcs;
		return htlcs.length === 1 && htlcs[0].id === '0';
	})!;
	return Transaction.fromHex(
		history.states.get(n)!.members[0].remoteCommitment
	);
}

/** Stall to each of `heights`; at each, side i's children of `claim` number `counts[k]`. */
async function expectChildren(
	c: IRaiseWorld,
	i: 0 | 1,
	claim: Transaction,
	heights: number[],
	counts: number[],
	skip = false
): Promise<void> {
	for (const [k, t] of heights.entries()) {
		await stall(c, t, { skip });
		expect(children(c, i, claim), 'children at ' + t).to.have.length(counts[k]);
	}
}

describe('Routed asset payments: the raise by kind and its rate (#2187 Step 6b2, section 9 with v1.1, C3, C4, C5, R1)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-raise-2-');
	let c: IRaiseWorld | undefined;
	afterEach(() => {
		c?.close();
		c = undefined;
		s.release();
	});

	it("C3 (v1.1 SHOULD-1). S's own payment's timeout claim stalled: children at E + 6 and E + 12; S's forward read throwing: the next at E + 14; a forward's link reads as forwarded", async () => {
		await withPaymentsSwitch(async () => {
			c = await raiseWorld(s, { generation: 5, coins: { S: [50_000] } });
			const S = c.S;
			await pay(c, 0, true);
			const E = expiryOf(c, 0);
			const parent = c.exit(c.R);
			const at = outpointOf(parent, outputOfValue(parent, carrierSat(0)));
			await c.mine(parent);
			await c.advanceTo(E);
			const sent = c.spends(S, at);
			expect(sent, 'the timeout claim at E').to.have.length.at.least(1);
			const claim = sent[sent.length - 1];
			expect(claim.ins).to.have.length(2);
			await expectChildren(
				c,
				S,
				claim,
				[E + 1, E + 2, E + 3, E + 4, E + 5, E + 6],
				[0, 0, 0, 0, 0, 1]
			);
			await expectChildren(c, S, claim, [E + 11, E + 12], [1, 2], true);
			expect(children(c, S, claim).map((k) => k.locktime)).to.deep.equal([
				E + 6,
				E + 12
			]);
			const node = c.node(S) as Any;
			const own = node.profileClaims.bind(node);
			node.profileClaims = (...a: unknown[]): unknown => {
				const rules = own(...a);
				return (
					rules && {
						...rules,
						forwarded: (): boolean => {
							throw new Error('test: the forward read throws');
						}
					}
				);
			};
			await expectChildren(c, S, claim, [E + 13, E + 14], [2, 3]);
			delete node.profileClaims;
			const k = children(c, S, claim)[2];
			expect(k.locktime).to.equal(E + 14);
			expect(pooled(c, S, k)).to.equal(true);
			const key = c.w.p.id + ':offered-0';
			expect(own(c.w.p.channelId).forwarded(0n)).to.equal(false);
			node.forwardedHtlcs.set(key, {
				inChannelId: Buffer.alloc(32),
				inHtlcId: 0n
			});
			try {
				expect(own(c.w.p.channelId).forwarded(0n)).to.equal(true);
			} finally {
				node.forwardedHtlcs.delete(key);
			}
		});
	});

	it("C4. R's own commitment: the zero-fee second-level success stalled 8 blocks: no child of it; the delayed claim, then a crash: its child at its due height + 6, none before", async () => {
		await withPaymentsSwitch(async () => {
			c = await raiseWorld(s, {
				generation: 5,
				coins: { R: [50_000, 40_000] }
			});
			const R = c.R;
			c.refuseFulfils(R);
			await pay(c, 0);
			const parent = c.exit(R);
			const at = outpointOf(parent, outputOfValue(parent, carrierSat(0)));
			const h = await c.mine(parent);
			const sent = c.spends(R, at);
			expect(sent, 'the second-level success').to.have.length.at.least(1);
			const second = sent[sent.length - 1];
			// #2187 Step 6c2 (4.1): the spend is raised; child 0 at h + 6 is
			// the only spend of it by h + 8.
			await stall(c, h + 8);
			const kids = children(c, R, second);
			expect(kids.map((k) => k.locktime)).to.deep.equal([h + 6]);
			expect([
				...new Set(
					c
						.published(R)
						.filter((t) =>
							t.ins.some((i) => pointOf(i).startsWith(second.getId()))
						)
						.map((t) => t.getId())
				)
			]).to.deep.equal([kids[0].getId()]);
			const h2 = await c.mineSpend(R, at);
			const delay = c.store(R).loadFinalDaemonOpening(c.w.p.id)!.session.terms
				.remoteToSelfDelay;
			const due = h2 + delay - 1;
			await c.advanceTo(due);
			const out = outpointOf(second, 0);
			const delayed = c.spends(R, out);
			expect(
				delayed,
				'the delayed claim at its due height'
			).to.have.length.at.least(1);
			const claim = delayed[delayed.length - 1];
			expect(claim.ins).to.have.length(2);
			await c.crash(R);
			await expectChildren(
				c,
				R,
				claim,
				[due + 1, due + 2, due + 3, due + 4, due + 5, due + 6],
				[0, 0, 0, 0, 0, 1]
			);
			const [k] = children(c, R, claim);
			expect(k.locktime).to.equal(due + 6);
			expect(k.ins.map((i) => `${pointOf(i)} ${i.sequence}`)).to.deep.equal([
				`${claim.getId()}:1 ${RBF}`
			]);
			expect(pooled(c, R, k)).to.equal(true);
		});
	});

	it("C5. R's penalty of S's second-level output stalled from h2: a child at h2 + 6, at D - 20, then every 2 from D - 18", async () => {
		await withPaymentsSwitch(async () => {
			c = await raiseWorld(s, {
				generation: 5,
				coins: { R: [50_000, 40_000] }
			});
			const R = c.R;
			await pay(c, 0, true);
			await pay(c, 1, true);
			const E = expiryOf(c, 0);
			const revoked = revokedOfS(c);
			const at = outpointOf(revoked, outputOfValue(revoked, carrierSat(0)));
			c.host[R].nullWhen = (x): boolean =>
				x.outpoint === `${at.txid}:${at.index}`;
			await c.mine(revoked, PERMISSIVE);
			const asked = c.host[R].contexts.find(
				(x) => x.outpoint === `${at.txid}:${at.index}`
			);
			expect(asked?.kind).to.equal('htlc_revocation');
			await c.advanceTo(E);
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
			const sent = c.spends(R, outpointOf(timeout, 0));
			expect(
				sent,
				"R's penalty of the second-level output"
			).to.have.length.at.least(1);
			const claim = sent[sent.length - 1];
			expect(claim.ins).to.have.length(2);
			const delay = c.store(c.S).loadFinalDaemonOpening(c.w.p.id)!.session.terms
				.remoteToSelfDelay;
			const D = h2 + delay;
			expect(delay).to.be.above(40);
			await expectChildren(
				c,
				R,
				claim,
				[h2 + 1, h2 + 2, h2 + 3, h2 + 4, h2 + 5, h2 + 6],
				[0, 0, 0, 0, 0, 1]
			);
			await expectChildren(
				c,
				R,
				claim,
				[D - 20, D - 19, D - 18, D - 17, D - 16],
				[2, 2, 3, 3, 4],
				true
			);
			expect(children(c, R, claim).map((k) => k.locktime)).to.deep.equal([
				h2 + 6,
				D - 20,
				D - 18,
				D - 16
			]);
			expect(pooled(c, R, children(c, R, claim)[3])).to.equal(true);
		});
	});

	it('R1. the rate: 40 at h + 6 at a rate of 40; 60, 90, 100 at a rate of 10; at h + 30 the cap (T7); 150 at h + 36 at a rate of 150 with the 60,000 sat coin as input 1', async () => {
		await withPaymentsSwitch(async () => {
			c = await raiseWorld(s, {
				generation: 5,
				coins: { R: [60_000, 50_000] }
			});
			const R = c.R;
			const fifty = c.wallet[R].coins().find((u) => u.value === 50_000)!;
			const { claim, h } = await stalledClaim(c);
			// #2187 Step 6c3 (1.2): the claim takes the smaller kept coin that
			// pays alone, the 50,000, and leaves the 60,000 coin.
			expect(pointOf(claim.ins[1])).to.equal(
				`${fifty.tx_hash}:${fifty.tx_pos}`
			);
			const coin = c.wallet[R].coins().find((u) => u.value === 60_000)!;
			expect(coin, 'the 60,000 sat coin left to R').to.not.equal(undefined);
			const Fc = claimFee(c, R, claim);
			const rateAt = (n: number): number => {
				const k = children(c!, R, claim)[n];
				return pkg(claim, Fc, k, paid(c!, R, k));
			};
			c.rate[R] = 40;
			await stall(c, h + 6, { skip: true });
			expect(rateAt(0)).to.be.within(40, 40.3);
			c.rate[R] = 10;
			for (const [n, [t, r]] of [
				[h + 12, 60],
				[h + 18, 90],
				[h + 24, 100]
			].entries()) {
				await stall(c, t, { skip: true });
				expect(children(c, R, claim)).to.have.length(n + 2);
				expect(rateAt(n + 1), 'the package at ' + t).to.be.within(
					r,
					r * 1.005 + 0.01
				);
			}
			const sent = c.spends(R, { txid: claim.getId(), index: 1 }).length;
			await stall(c, h + 30, { skip: true });
			expect(children(c, R, claim)).to.have.length(4);
			expect(raiseLines(c, R, T7)).to.have.length(1);
			// At the cap the top is still sent (the pin of mutants T-8, T-9).
			const again = c.spends(R, { txid: claim.getId(), index: 1 });
			expect(again).to.have.length(sent + 1);
			expect(again[again.length - 1].getId()).to.equal(
				children(c, R, claim)[3].getId()
			);
			c.rate[R] = 150;
			await stall(c, h + 36, { skip: true });
			const kids = children(c, R, claim);
			expect(kids).to.have.length(5);
			expect(rateAt(4)).to.be.within(150, 150 * 1.005 + 0.01);
			expect(kids[4].ins.map(pointOf)).to.deep.equal([
				`${claim.getId()}:1`,
				`${coin.tx_hash}:${coin.tx_pos}`
			]);
			expect(pooled(c, R, kids[4])).to.equal(true);
		});
	});
});
