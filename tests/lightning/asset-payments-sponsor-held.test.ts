/**
 * #2187 Step 6c1, contract section 10 with v1.1 (sections 2.1 to 2.3 and
 * 3.3): the claims' held coins stay frozen until the HTLC output they
 * serve is spent 6 deep, and are released then, on the test chain
 * (helpers/asset-payments-held.ts). Carriers are 1,000 sat; the watcher's
 * rate is its default 10 sat/vB. Claims and children a case confirms are
 * mined through `mineSpend`.
 *
 * - H1 (generations 5 and 6): R's sponsored claim stalled 8 blocks, then
 *   it and its child dropped 61 minutes on: its coin and change frozen
 *   throughout; a selection is refused the coin. Since #2187 Step 6c3
 *   (1.2, 1.5) the claim takes the kept 20,000 coin and, its first raise
 *   recorded, no coin stays kept for it, so the selection of 30,000 takes
 *   the free 50,000 coin, not the claim's.
 * - H2: the claim and child 0 mined at h + 7: the coin, the change and
 *   child 0's output 0 held to h + 12; at h + 13 (6 deep) the ended
 *   record written and those released, nothing else.
 * - H3: D6's world (the host answers nothing; the contract names L3's,
 *   whose end is the one-input payout): the peer's timeout 6 deep, the
 *   selection's coin released; `crash(R)` 2 hours on: not pledged at
 *   start, given to a direct selection.
 * - H4: 6b's K3: the second-level spend's coin and change held until the
 *   HTLC output is 6 deep, the delayed claim's coin and change until its
 *   own output is.
 *
 * Mutants are listed in the worker's mutants log (the worker's
 * mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { carrierSat, outputOfValue } from './helpers/asset-payments-chain';
import {
	expiryOf,
	outpointOf,
	pay,
	type IOutpoint
} from './helpers/asset-payments-sponsor';
import {
	children,
	pointOf,
	selectDirect,
	stall,
	stalledClaim
} from './helpers/asset-payments-raise';
import {
	endedOf,
	held,
	heldWorld,
	minedAtSeven,
	point,
	text,
	turns,
	type IHeldWorld
} from './helpers/asset-payments-held';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/** Side i's frozen outpoints. */
const frozenSet = (c: IHeldWorld, i: 0 | 1): string[] =>
	c.wallet[i].wallet.listFrozenUtxos!()
		.map((f) => f.tx_hash + ':' + f.tx_pos)
		.sort();

describe("Routed asset payments: the claims' held coins until the HTLC output is 6 deep (#2187 Step 6c1, section 10 with v1.1, H1 to H4)", function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-sponsor-held-');
	let c: IHeldWorld | undefined;
	const realNow = Date.now;
	afterEach(() => {
		Date.now = realNow;
		c?.close();
		c = undefined;
		s.release();
	});

	async function h1(generation: 5 | 6): Promise<void> {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation,
				coins: { R: [50_000, 20_000] }
			});
			const R = c.R;
			const fifty = c.wallet[R].coins().find((u) => u.value === 50_000)!;
			const twenty = c.wallet[R].coins().find((u) => u.value === 20_000)!;
			const { claim, h, change } = await stalledClaim(c);
			const coin = point(pointOf(claim.ins[1]));
			// #2187 Step 6c3 (1.2): the smallest kept coin that pays alone.
			expect(text(coin)).to.equal(`${twenty.tx_hash}:${twenty.tx_pos}`);
			for (let x = h + 1; x <= h + 8; x++) {
				await stall(c, x);
				expect(c.frozen(R, coin), 'the coin at h + ' + (x - h)).to.equal(true);
				expect(c.frozen(R, change), 'the change at h + ' + (x - h)).to.equal(
					true
				);
			}
			Date.now = (): number => realNow() + 61 * 60_000;
			for (const k of children(c, R, claim)) c.drop(R, k.getId());
			c.drop(R, claim.getId());
			const got = await selectDirect(c, R, 30_000n, 2_500, {
				confirmedOnly: true
			});
			expect(got).to.not.include(text(coin));
			// #2187 Step 6c3 (1.5): nothing kept after the first raise.
			expect(got).to.deep.equal([`${fifty.tx_hash}:${fifty.tx_pos}`]);
			expect(c.frozen(R, coin)).to.equal(true);
			expect(c.frozen(R, change)).to.equal(true);
		});
	}

	it('H1 (generation 5). a claim stalled 8 blocks then dropped 61 minutes on: its coin and change frozen throughout; a selection refused the coin', async () => {
		await h1(5);
	});

	it('H1 (generation 6). as at 5', async () => {
		await h1(6);
	});

	it("H2. the claim and child 0 mined at h + 7: the coin, the change and child 0's output 0 held to h + 12; at h + 13 the ended record written and those released, nothing else", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 5,
				coins: { R: [50_000, 20_000] }
			});
			const R = c.R;
			const { claim, h, at, k0, group } = await minedAtSeven(c);
			for (let x = h + 8; x <= h + 12; x++) {
				await c.advanceTo(x);
				expect([...held(c, R)], 'held at h + ' + (x - h)).to.include.members(
					group
				);
				expect(endedOf(c, R, at)).to.equal(undefined);
			}
			expect(c.frozen(R, outpointOf(k0, 0))).to.equal(true);
			const before = frozenSet(c, R);
			await c.advanceTo(h + 13);
			await turns();
			expect(endedOf(c, R, at)).to.equal(claim.toHex());
			for (const g of group) expect([...held(c, R)]).to.not.include(g);
			expect(c.frozen(R, outpointOf(k0, 0))).to.equal(false);
			expect(frozenSet(c, R)).to.deep.equal(
				before.filter((x) => !group.includes(x))
			);
		});
	});

	it('H3. the peer timeout 6 deep: the selection coin released; crash(R) 2 hours on: not pledged at start, given to a direct selection', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, { generation: 5, coins: { R: [50_000] } });
			const R = c.R;
			c.refuseFulfils(R);
			await pay(c, 0);
			const E = expiryOf(c, 0);
			c.host[R].nullWhen = (): boolean => true;
			const parent = c.exit(c.S);
			const at = outpointOf(parent, outputOfValue(parent, carrierSat(0)));
			await c.mine(parent);
			expect(c.selections(R)).to.have.length(1);
			const coin = point(pointOf(c.selections(R)[0].ins[1]));
			await c.advanceTo(E);
			const t = await c.standIn(parent, at.index);
			await c.advanceTo(t + 5);
			expect(c.frozen(R, coin), 'at t + 5').to.equal(true);
			expect([...held(c, R)]).to.include(text(coin));
			await c.advanceTo(t + 6);
			await turns();
			expect(endedOf(c, R, at)).to.not.equal(undefined);
			expect(c.frozen(R, coin), 'at t + 6').to.equal(false);
			Date.now = (): number => realNow() + 2 * 3600_000;
			await c.crash(R);
			await c.advanceTo(t + 7);
			expect(
				(c.node(R) as Any).fundingProvider.pledged.has(text(coin))
			).to.equal(false);
			expect(
				await selectDirect(c, R, 1_000n, 2_500, { confirmedOnly: true })
			).to.deep.equal([text(coin)]);
		});
	});

	it("H4. R's own commitment: the second-level spend's coin and change held until the HTLC output is 6 deep, the delayed claim's until its own output is", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 5,
				coins: { R: [50_000, 40_000] }
			});
			const R = c.R;
			c.refuseFulfils(R);
			await pay(c, 0);
			const parent = c.exit(R);
			const at = outpointOf(parent, outputOfValue(parent, carrierSat(0)));
			const h = await c.mine(parent);
			await c.advanceTo(h + 1);
			const sent = c.spends(R, at);
			const second = sent[sent.length - 1];
			expect(second.ins.length).to.equal(2);
			const coinA = pointOf(second.ins[1]);
			const changeA: IOutpoint = outpointOf(second, second.outs.length - 1);
			const h2 = await c.mineSpend(R, at);
			const delay = c.store(R).loadFinalDaemonOpening(c.w.p.id)!.session.terms
				.remoteToSelfDelay;
			expect(delay, 'the delay outlasts the end').to.be.above(8);
			await c.advanceTo(h2 + 5);
			expect([...held(c, R)]).to.include.members([coinA, text(changeA)]);
			expect(c.frozen(R, changeA)).to.equal(true);
			await c.advanceTo(h2 + 6);
			await turns();
			expect(endedOf(c, R, at)).to.equal(second.toHex());
			expect([...held(c, R)]).to.not.include(coinA);
			expect([...held(c, R)]).to.not.include(text(changeA));
			expect(c.frozen(R, changeA)).to.equal(false);
			await c.advanceTo(h2 + delay - 1);
			const out = outpointOf(second, 0);
			const all = c.spends(R, out);
			const delayed = all[all.length - 1];
			expect(delayed.ins.length).to.equal(2);
			const coinB = pointOf(delayed.ins[1]);
			const changeB = outpointOf(delayed, 1);
			const h3 = await c.mineSpend(R, out);
			await c.advanceTo(h3 + 5);
			expect([...held(c, R)]).to.include.members([coinB, text(changeB)]);
			expect(c.frozen(R, changeB)).to.equal(true);
			await c.advanceTo(h3 + 6);
			await turns();
			expect(endedOf(c, R, out)).to.equal(delayed.toHex());
			expect([...held(c, R)]).to.not.include(text(changeB));
			expect(c.frozen(R, changeB)).to.equal(false);
		});
	});
});
