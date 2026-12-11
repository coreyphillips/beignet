/**
 * #2187 Step 6c3, contract section 8 with v1.1: the dead payout's
 * retirement (sections 2.2, 2.3 and 2.6 with v1.1 SHOULD-2 to SHOULD-4),
 * on the test chain, in probe 6c3-3's world (helpers/asset-payments-retire.ts):
 * R's coins 50,000 and 40,000, the claim stalled, held by a prune, then
 * its payout dropped and its coin spent by another transaction, mined at
 * T0. The pass at T0 is the first to read the coin gone.
 *
 * - D1: with the host's `retireHtlcPayout`: at T0 the dead payout sent and
 *   T5 once, nothing retired; at T0 + 1 one host retirement (id, parent,
 *   index), one selection, generation 1's of R's other coin, the
 *   retirement record of generation 0 (raw the dead payout), a new payout
 *   in slot 1, broadcast, the host keeping it; a prune holds generation
 *   1's coin and not generation 0's. The slot (2.6): the base's call reads
 *   slot 0; generation 0.5 and 65536 throw T10, and a positive generation
 *   with no output index (v1.1 NIT-2).
 * - D2 (5, 6): R's own commitment, R's coins 2,500 and 2,500: the
 *   sponsored second-level spend takes both; one gone at T0 and 20,000
 *   funded: at T0 + 1 the spend of generation 1 under its selection key
 *   with the 20,000 coin, in slot 1 and broadcast; no recovery receipt
 *   asked for either spend (v1.1 SHOULD-4); from generation 1 no pledge of
 *   generation 0's spend, generation 1's sent again from slot 1, and the
 *   other 2,500 coin not held, unfrozen 61 minutes on (v1.1 SHOULD-3).
 * - D3: no host member: T5 once a pass at T0, T0 + 1 and T0 + 2, the dead
 *   payout sent at each, no retirement record, no new selection.
 * - D4: the host's retirement throws once: at T0 + 1 its text reported,
 *   the dead payout sent, nothing selected or retired; at T0 + 2 retired.
 * - D5: R's one coin of 50,000: at T0 + 1 the host retires, the wallet's
 *   refusal (have 0 sats) is reported and nothing is retired; 20,000
 *   funded, retired at T0 + 2 with it.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { carrierSat, outputOfValue } from './helpers/asset-payments-chain';
import { T1, outpointOf, pay } from './helpers/asset-payments-sponsor';
import { pointOf, stall } from './helpers/asset-payments-raise';
import {
	heldWorld,
	held,
	point,
	prune,
	type IHeldWorld
} from './helpers/asset-payments-held';
import {
	T10,
	generationOf,
	goneClaim,
	goneCoin,
	recordOf,
	retiredKey,
	retiring,
	selectionKeyAt,
	slotOf,
	t5
} from './helpers/asset-payments-retire';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const ids = (txs: Transaction[]): string[] => txs.map((t) => t.getId());
/** What `fn` throws, or "no throw". */
function throwsOf(fn: () => unknown): string {
	try {
		fn();
		return 'no throw';
	} catch (e) {
		return (e as Error).message;
	}
}

describe('Routed asset payments: the dead payout retired (#2187 Step 6c3, section 8 with v1.1, D1 to D5)', function () {
	this.timeout(90000);
	withAssetOpens();
	const s = scratch('asset-payments-retire-');
	let c: IHeldWorld | undefined;
	afterEach(() => {
		c?.close();
		c = undefined;
		s.release();
	});

	it('D1. the coin gone, the host retiring: T5 at T0 with the dead payout sent; at T0 + 1 retired to generation 1 with the other coin, slot 1 broadcast and kept by the host; the held list moves; the slot reads by generation', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 5,
				coins: { R: [50_000, 40_000] }
			});
			const R = c.R;
			const id = c.w.p.id;
			const host = retiring(c, R);
			const g = await goneClaim(c);
			const at = `${g.at.txid}:${g.at.index}`;
			expect(ids(c.spends(R, g.at).slice(g.n))).to.deep.equal([
				g.claim.getId()
			]);
			// SHOULD-2: the first pass that reads it gone only reports.
			expect(c.waits(R).slice(g.w)).to.deep.equal([t5(id, g.at)]);
			expect(host.calls).to.deep.equal([]);
			expect(generationOf(c, R, g.at)).to.equal(0);
			const selects = c.selects[R].length;
			await stall(c, g.T0 + 1);
			expect(host.calls).to.deep.equal([`${id} ${at}`]);
			expect(c.selects[R].length - selects).to.equal(1);
			const sel1 = Transaction.fromHex(
				recordOf(c, R, selectionKeyAt(g.at, 1))!
			);
			expect(sel1.ins.map(pointOf)).to.deep.equal([at, g.other]);
			expect(recordOf(c, R, retiredKey(g.at, 0))).to.equal(g.claim.toHex());
			expect(generationOf(c, R, g.at)).to.equal(1);
			const p1 = Transaction.fromBuffer(slotOf(c, R, g.at, 1)!);
			expect(p1.getId()).to.not.equal(g.claim.getId());
			expect(p1.ins.map(pointOf)).to.deep.equal([at, g.other]);
			const sent = c.spends(R, g.at);
			expect(sent[sent.length - 1].toHex()).to.equal(p1.toHex());
			// The host keeps its payout as it returned it, before the wallet signs.
			expect(Transaction.fromBuffer(c.host[R].kept.get(at)!).getId()).to.equal(
				p1.getId()
			);
			// Nothing more reported at the retirement's pass.
			expect(c.waits(R).slice(g.w)).to.deep.equal([t5(id, g.at)]);
			// 2.6: the base's call reads slot 0; T10 for a bad generation.
			const store = c.store(R) as Any;
			expect(
				Transaction.fromBuffer(
					store.assetOpeningPayout(id, g.at.txid, undefined, g.at.index)
				).getId()
			).to.equal(g.claim.getId());
			for (const bad of [0.5, 65_536])
				expect(
					throwsOf(() =>
						store.assetOpeningPayout(
							id,
							g.at.txid,
							undefined,
							g.at.index,
							undefined,
							bad
						)
					),
					'generation ' + bad
				).to.equal(T10);
			expect(
				throwsOf(() =>
					store.assetOpeningPayout(
						id,
						g.at.txid,
						undefined,
						undefined,
						undefined,
						1
					)
				),
				'NIT-2: no output index'
			).to.equal(T10);
			// 2.4: generation 0's group is held no more.
			await prune(c, R);
			expect(held(c, R).has(g.first)).to.equal(false);
			expect(held(c, R).has(g.other!)).to.equal(true);
			expect(held(c, R).has(p1.getId() + ':1')).to.equal(true);
		});
	});

	for (const gen of [5, 6] as const)
		it(`D2 (${gen}). the sponsored second-level spend of R's own commitment: retired at T0 + 1 to generation 1 under its selection key, in slot 1 with no receipt; from generation 1 no pledge of generation 0's spend, its other coin freed`, async () => {
			await withPaymentsSwitch(async () => {
				c = await heldWorld(s, {
					generation: gen,
					coins: { R: [2_500, 2_500] }
				});
				const R = c.R;
				const id = c.w.p.id;
				const host = retiring(c, R);
				const dual = c.w.p.dualFunding[R] as Any;
				const receipt = dual.outputRecoveryReceipt.bind(dual);
				const receipts: string[] = [];
				dual.outputRecoveryReceipt = (...a: Any[]): Any => {
					receipts.push(pointOf((a[3] as Transaction).ins[0]));
					return receipt(...a);
				};
				c.refuseFulfils(R);
				await pay(c, 0);
				const parent = c.exit(R);
				const at = outpointOf(parent, outputOfValue(parent, carrierSat(0)));
				const out = `${at.txid}:${at.index}`;
				await c.mine(parent);
				const [spend] = c.spends(R, at);
				expect(spend.ins, 'both small coins').to.have.length(3);
				const stays = pointOf(spend.ins[2]);
				await prune(c, R);
				expect(held(c, R).has(stays)).to.equal(true);
				const w = c.waits(R).length;
				const n = c.spends(R, at).length;
				await goneCoin(c, spend, { n: 1 });
				const fresh = c.fund(R, 20_000);
				const T0 = c.book.tip;
				expect(ids(c.spends(R, at).slice(n))).to.deep.equal([spend.getId()]);
				expect(c.waits(R).slice(w)).to.deep.equal([t5(id, at)]);
				expect(host.calls).to.deep.equal([]);
				await stall(c, T0 + 1);
				expect(host.calls).to.deep.equal([`${id} ${out}`]);
				expect(generationOf(c, R, at)).to.equal(1);
				expect(recordOf(c, R, retiredKey(at, 0))).to.equal(spend.toHex());
				const s1 = Transaction.fromHex(recordOf(c, R, selectionKeyAt(at, 1))!);
				expect(s1.ins.map(pointOf)).to.deep.equal([out, `${fresh.getId()}:0`]);
				expect(slotOf(c, R, at, 1)?.toString('hex')).to.equal(s1.toHex());
				const sent = c.spends(R, at);
				expect(sent[sent.length - 1].toHex()).to.equal(s1.toHex());
				// SHOULD-4: no recovery receipt for a sponsored spend.
				expect(receipts.filter((x) => x === out)).to.deep.equal([]);
				// SHOULD-3: generation 0's group freed, never pledged again.
				await prune(c, R);
				expect(held(c, R).has(stays)).to.equal(false);
				expect(held(c, R).has(`${fresh.getId()}:0`)).to.equal(true);
				const p = c.pledges[R].length;
				c.drop(R, s1.getId());
				await stall(c, T0 + 2);
				const again = c.spends(R, at);
				expect(again[again.length - 1].toHex()).to.equal(s1.toHex());
				expect(c.pledges[R].slice(p)).to.not.include(spend.toHex());
				expect(c.pledges[R].slice(p)).to.include(s1.toHex());
				expect(c.waits(R).slice(w)).to.deep.equal([t5(id, at)]);
				const realNow = Date.now;
				Date.now = (): number => realNow() + 61 * 60_000;
				try {
					await prune(c, R);
				} finally {
					Date.now = realNow;
				}
				expect(c.frozen(R, point(stays))).to.equal(false);
				expect(c.frozen(R, point(`${fresh.getId()}:0`))).to.equal(true);
			});
		});

	it('D3. no host member: T5 once a pass at T0, T0 + 1 and T0 + 2, the dead payout sent at each; no retirement record, no new selection', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 5,
				coins: { R: [50_000, 40_000] }
			});
			const R = c.R;
			// #2187 Step 6d (MUST-5): the helper hosts gained a no-op
			// retireHtlcPayout, and bit 465 is read at construction, so the
			// case deletes R's member after the build.
			delete (c.w.p.dualFunding[R] as unknown as Record<string, unknown>)
				.retireHtlcPayout;
			const id = c.w.p.id;
			const g = await goneClaim(c);
			const selects = c.selects[R].length;
			await stall(c, g.T0 + 1);
			await stall(c, g.T0 + 2);
			expect(c.waits(R).slice(g.w)).to.deep.equal([
				t5(id, g.at),
				t5(id, g.at),
				t5(id, g.at)
			]);
			expect(ids(c.spends(R, g.at).slice(g.n))).to.deep.equal([
				g.claim.getId(),
				g.claim.getId(),
				g.claim.getId()
			]);
			expect(generationOf(c, R, g.at)).to.equal(0);
			expect(recordOf(c, R, retiredKey(g.at, 0))).to.equal(undefined);
			expect(recordOf(c, R, selectionKeyAt(g.at, 1))).to.equal(undefined);
			expect(c.selects[R].length).to.equal(selects);
			expect(c.selections(R)).to.have.length(1);
		});
	});

	it("D4. the host's retirement throws once: at T0 + 1 its text reported, the dead payout sent, nothing selected or retired; at T0 + 2 retired", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 6,
				coins: { R: [50_000, 40_000] }
			});
			const R = c.R;
			const id = c.w.p.id;
			const host = retiring(c, R);
			host.throwOnce = true;
			const g = await goneClaim(c);
			const at = `${g.at.txid}:${g.at.index}`;
			const selects = c.selects[R].length;
			await stall(c, g.T0 + 1);
			expect(host.calls).to.deep.equal([`${id} ${at}`]);
			expect(c.waits(R).slice(g.w)).to.deep.equal([
				t5(id, g.at),
				`${T1}test: retire throws once (channel ${id}, output ${at})`
			]);
			expect(ids(c.spends(R, g.at).slice(g.n))).to.deep.equal([
				g.claim.getId(),
				g.claim.getId()
			]);
			expect(c.selects[R].length, 'no selection before the host').to.equal(
				selects
			);
			expect(recordOf(c, R, selectionKeyAt(g.at, 1))).to.equal(undefined);
			expect(generationOf(c, R, g.at)).to.equal(0);
			await stall(c, g.T0 + 2);
			expect(host.calls).to.have.length(2);
			expect(generationOf(c, R, g.at)).to.equal(1);
			const p1 = Transaction.fromBuffer(slotOf(c, R, g.at, 1)!);
			expect(p1.ins.map(pointOf)).to.deep.equal([at, g.other]);
			const sent = c.spends(R, g.at);
			expect(sent[sent.length - 1].toHex()).to.equal(p1.toHex());
		});
	});

	it("D5. no other coin: at T0 + 1 the host retires, the wallet's refusal is reported and nothing retired; 20,000 funded, retired at T0 + 2 with it", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, { generation: 5, coins: { R: [50_000] } });
			const R = c.R;
			const id = c.w.p.id;
			const host = retiring(c, R);
			const g = await goneClaim(c);
			expect(g.other).to.equal(undefined);
			const at = `${g.at.txid}:${g.at.index}`;
			await stall(c, g.T0 + 1);
			const lines = c.waits(R).slice(g.w);
			expect(lines).to.have.length(2);
			expect(lines[0]).to.equal(t5(id, g.at));
			expect(lines[1]).to.match(
				new RegExp(
					'^Asset HTLC claim waits for a wallet coin: insufficient wallet funds for fee-bump: need \\d+ sats \\(amount \\+ fee\\), have 0 sats in spendable P2WPKH UTXOs \\(channel ' +
						id +
						', output ' +
						at +
						'\\)$'
				)
			);
			expect(host.calls).to.deep.equal([`${id} ${at}`]);
			expect(generationOf(c, R, g.at)).to.equal(0);
			expect(recordOf(c, R, selectionKeyAt(g.at, 1))).to.equal(undefined);
			expect(ids(c.spends(R, g.at).slice(g.n))).to.deep.equal([
				g.claim.getId(),
				g.claim.getId()
			]);
			const fresh = c.fund(R, 20_000);
			await stall(c, g.T0 + 2);
			expect(host.calls).to.have.length(2);
			expect(generationOf(c, R, g.at)).to.equal(1);
			expect(recordOf(c, R, retiredKey(g.at, 0))).to.equal(g.claim.toHex());
			const p1 = Transaction.fromBuffer(slotOf(c, R, g.at, 1)!);
			expect(p1.ins.map(pointOf)).to.deep.equal([at, `${fresh.getId()}:0`]);
			const sent = c.spends(R, g.at);
			expect(sent[sent.length - 1].toHex()).to.equal(p1.toHex());
		});
	});
});
