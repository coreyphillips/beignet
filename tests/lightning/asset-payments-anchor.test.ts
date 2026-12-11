/**
 * #2187 Step 6c4, contract section 11 with v1.1 (MUST-1, item 4, NIT-2):
 * the anchor child of a commitment of the profile in R's mempool, on the
 * test chain (helpers/asset-payments-anchor.ts). S pays R HTLC 0 (a 1,000
 * sat carrier), R decides it and S's host refuses the fulfil; the
 * commitment is broadcast through R's backend and stays in R's mempool
 * across blocks (`stall`). Its entry in the mempool starts the first
 * pass. The watcher's rate is 10 sat/vB unless set.
 *
 * - G1 (5, 6) (guard, green at base; control N1): the switch off after
 *   the payment: S's commitment in R's mempool two blocks; the builder's
 *   list (read directly) has no anchor claim, nothing spends the anchor,
 *   `needed` 0.
 * - N1 (5): R's coins 4,100 x 4 (kept 4, none pays child 0 alone). At the
 *   first pass child 0: input 0 R's `anchorRemote` at 0xfffffffd, version
 *   2, locktime the tip, two kept coins (`'first'`), one output to the
 *   selection's change script; the key path signature verifies against
 *   the anchor's output key; the fee exactly ceil(10 (283 + measured)) -
 *   288 (NIT-2) and the signed package at least 10 sat/vB; the
 *   commitment's raw and child 0 on record before its broadcast; `needed`
 *   4 before the pass and 2 after; the held list holds both coins and
 *   child 0's output.
 * - N2 (6): N1 for R's own commitment: `anchorLocal`, signed by the
 *   delayed key at the commitment's point.
 * - N3 (5): a re-bid. A free 50,000 beside the four kept coins; the rate
 *   20 from h + 1: no new child at h + 1 to h + 5 (child 0 sent again, a
 *   duplicate); at h + 6 child 1 on the anchor and child 0's coins
 *   restored by name (`spentBy` child 0), a free coin added (`'never'`),
 *   its fee at least child 0's plus its vsize at a higher rate; child 1
 *   stands, child 0 is gone. At h + 12 with the rate unchanged: no child,
 *   no line.
 * - N4 (6): child 0 at the commitment's entry; within 18 blocks of HTLC
 *   0's expiry a re-bid every 2 blocks while the rate rises: children at
 *   E - 18 (20 sat/vB), E - 16 (30) and E - 14 (45), none in between.
 * - N5 (5, v1.1 MUST-1): child 0 dropped from R's mempool: at the next
 *   pass child 0 again, its coins restored by name through 6c3's
 *   exception, no new coin and no child 1; at the due pass with the rate
 *   unchanged no child either (a mutant pin).
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { ecc } from '../../src/utils/ecc';
import { scratch } from './helpers/channel-type-pairs';
import {
	withPaymentsSwitch,
	withPaymentsSwitchOff
} from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { chainOf } from './helpers/asset-payments-chain';
import { expiryOf, pay } from './helpers/asset-payments-sponsor';
import { paid, pooled } from './helpers/asset-payments-raise';
import {
	heldWorld,
	held,
	kept,
	linesOf,
	prune,
	status,
	type IHeldWorld
} from './helpers/asset-payments-held';
import {
	ANCHOR_WAITS,
	anchorChildKey,
	anchorKids,
	anchorOf,
	anchorSpends,
	block,
	builderClaims,
	commitmentFee,
	fundingValueOf,
	inMempool,
	inputText,
	measuredChild,
	optsRecorder,
	packageRate
} from './helpers/asset-payments-anchor';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const RBF = 0xfffffffd;

/** The previous output of `input` on side i's chain. */
function prevOut(
	c: IHeldWorld,
	i: 0 | 1,
	input: { hash: Buffer; index: number }
): { script: Buffer; value: number } {
	const [txid, n] = inputText(input).split(':');
	const tx = chainOf(c.node(i)).transaction(txid);
	if (!tx) throw new Error('prevOut: no ' + txid);
	return tx.outs[Number(n)];
}

/** Whether input 0's key path signature verifies against `parent`'s output `index`. */
function anchorSigned(
	c: IHeldWorld,
	i: 0 | 1,
	parent: Transaction,
	index: number,
	child: Transaction
): boolean {
	const prev = child.ins.map((x) => prevOut(c, i, x));
	const digest = child.hashForWitnessV1(
		0,
		prev.map((p) => p.script),
		prev.map((p) => p.value),
		Transaction.SIGHASH_DEFAULT
	);
	const sig = child.ins[0].witness[0];
	return (
		child.ins[0].witness.length === 1 &&
		sig.length === 64 &&
		ecc.verifySchnorr(digest, parent.outs[index].script.subarray(2), sig)
	);
}

/** S pays R HTLC 0, decided, its fulfil refused; `holder`'s commitment in R's mempool. */
async function staged(
	c: IHeldWorld,
	holder: 'S' | 'R'
): Promise<{ parent: Transaction; index: number; holder: string }> {
	c.refuseFulfils(c.R);
	await pay(c, 0);
	const parent = await inMempool(c, holder === 'S' ? c.S : c.R);
	return { parent, ...anchorOf(c, c.R, parent) };
}

describe('Routed asset payments: the anchor child (#2187 Step 6c4, section 11 with v1.1, G1, N1 to N5)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-anchor-');
	let c: IHeldWorld | undefined;
	afterEach(() => {
		c?.close();
		c = undefined;
		s.release();
	});

	for (const gen of [5, 6] as const)
		it(`G1 (${gen}) (guard, green at base; control N1). the switch off: S's commitment in R's mempool two blocks: no anchor claim, nothing spends the anchor, needed 0`, async () => {
			await withPaymentsSwitch(async () => {
				c = await heldWorld(s, { generation: gen, coins: { R: [50_000] } });
				c.refuseFulfils(c.R);
				await pay(c, 0);
			});
			// #2187 Step 6d (4.3): the switch is on by default, so the guard
			// turns it off itself after the build.
			await withPaymentsSwitchOff(async () => {
				const w = c!;
				const R = w.R;
				const parent = await inMempool(w, w.S);
				const { index } = anchorOf(w, R, parent);
				await block(w, w.book.tip + 1);
				await block(w, w.book.tip + 1);
				expect(
					builderClaims(w, R, parent).filter((x) => 'anchor' in x)
				).to.deep.equal([]);
				expect(anchorSpends(w, R, parent, index)).to.deep.equal([]);
				expect(status(w, R).needed).to.equal(0);
			});
		});

	it("N1 (5). child 0 of R's anchor on S's commitment: two kept coins, signed, priced at 10 sat/vB, recorded before its broadcast; needed 4 then 2; its coins and output held", async () => {
		await withPaymentsSwitch(async () => {
			const rec = optsRecorder();
			c = await heldWorld(s, {
				generation: 5,
				coins: { R: [4_100, 4_100, 4_100, 4_100] },
				wrap: rec.wrap
			});
			const R = c.R;
			c.refuseFulfils(R);
			await pay(c, 0);
			const parent = c.exit(c.S);
			const { index, holder } = anchorOf(c, R, parent);
			expect(holder).to.equal('remote');
			expect(status(c, R).needed, 'before the pass').to.equal(4);
			await prune(c, R);
			const keptBefore = kept(c, R);
			expect(keptBefore.size, 'kept 4').to.equal(4);
			// The records a broadcast of the anchor's spend finds.
			const backend = (c.node(R) as Any)._chainBackend;
			const send = backend.broadcastTransaction.bind(backend);
			const seen: string[] = [];
			backend.broadcastTransaction = async (raw: string): Promise<string> => {
				const tx = Transaction.fromHex(raw);
				if (inputText(tx.ins[0]) === parent.getId() + ':' + index) {
					const records = c!.records(R);
					const at = (k: string): string | undefined =>
						records.find((r) => r.template === k)?.raw;
					seen.push(
						String(at(parent.getId()) === parent.toHex()) +
							' ' +
							String(at(anchorChildKey(parent.getId(), 0)) === raw)
					);
				}
				return send(raw);
			};
			const tip = c.book.tip;
			expect((await inMempool(c, c.S)).getId()).to.equal(parent.getId());
			const kids = anchorKids(c, R, parent);
			expect(kids, 'child 0 recorded').to.have.length(1);
			const [k0] = kids;
			expect(anchorSpends(c, R, parent, index)).to.include(k0.getId());
			expect(seen[0], 'recorded before the broadcast').to.equal('true true');
			expect(k0.version).to.equal(2);
			expect(k0.locktime).to.equal(tip);
			expect(inputText(k0.ins[0])).to.equal(parent.getId() + ':' + index);
			expect(k0.ins.map((x) => x.sequence)).to.deep.equal([RBF, RBF, RBF]);
			const coins = k0.ins.slice(1).map(inputText);
			expect(
				coins.every((x) => keptBefore.has(x)),
				'two kept coins'
			).to.equal(true);
			expect(k0.outs).to.have.length(1);
			expect(k0.outs[0].script.equals(c.wallet[R].script)).to.equal(true);
			expect(anchorSigned(c, R, parent, index, k0), 'key path').to.equal(true);
			const fv = fundingValueOf(c, R);
			const fee = paid(c, R, k0);
			expect(fee).to.equal(
				Math.ceil(10 * (parent.virtualSize() + measuredChild(2))) -
					commitmentFee(parent, fv)
			);
			expect(packageRate(parent, fv, k0, fee)).to.be.at.least(10);
			expect(rec.opts[R].map((o) => o?.sponsorCoins)).to.deep.equal(['first']);
			expect(rec.opts[R][0].confirmedOnly).to.equal(true);
			expect(status(c, R).needed, 'after the pass').to.equal(2);
			await prune(c, R);
			const h = held(c, R);
			for (const x of [...coins, k0.getId() + ':0'])
				expect(h.has(x), 'held ' + x).to.equal(true);
			expect(h.has(parent.getId() + ':' + index), 'never the anchor').to.equal(
				false
			);
		});
	});

	it("N2 (6). R's own commitment: child 0 of `anchorLocal`, signed by the delayed key at its point", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 6,
				coins: { R: [4_100, 4_100, 4_100, 4_100] }
			});
			const R = c.R;
			const { parent, index, holder } = await staged(c, 'R');
			expect(holder).to.equal('local');
			const [k0] = anchorKids(c, R, parent);
			expect(k0, 'child 0').to.not.equal(undefined);
			expect(inputText(k0.ins[0])).to.equal(parent.getId() + ':' + index);
			expect(anchorSigned(c, R, parent, index, k0), 'key path').to.equal(true);
			expect(pooled(c, R, k0)).to.equal(true);
			expect(status(c, R).needed).to.equal(2);
		});
	});

	it("N3 (5). a re-bid at the due pass at 20 sat/vB on child 0's coins restored by name and a free coin; none at the next due pass with the rate unchanged", async () => {
		await withPaymentsSwitch(async () => {
			const rec = optsRecorder();
			c = await heldWorld(s, {
				generation: 5,
				// At 20 sat/vB the two 8,000 coins are the kept ones, so the
				// 50,000 coin stays free for a re-bid's 'never'.
				coins: { R: [4_100, 4_100, 4_100, 4_100, 8_000, 8_000, 50_000] },
				wrap: rec.wrap
			});
			const R = c.R;
			const { parent } = await staged(c, 'S');
			const h = c.book.tip;
			const [k0] = anchorKids(c, R, parent);
			expect(k0.ins).to.have.length(3);
			c.rate[R] = 20;
			for (let x = h + 1; x <= h + 5; x++) {
				await block(c, x);
				expect(anchorKids(c, R, parent), 'no child at ' + x).to.have.length(1);
			}
			expect(linesOf(c, R, ANCHOR_WAITS)).to.deep.equal([]);
			await block(c, h + 6);
			const kids = anchorKids(c, R, parent);
			expect(kids, 'child 1').to.have.length(2);
			const k1 = kids[1];
			expect(inputText(k1.ins[0])).to.equal(inputText(k0.ins[0]));
			const reused = k0.ins.slice(1).map(inputText);
			expect(k1.ins.slice(1, 3).map(inputText)).to.deep.equal(reused);
			expect(k1.ins, 'a free coin added').to.have.length(4);
			expect(
				c.restores[R].some(
					(r) =>
						r.ok &&
						r.spentBy?.includes(k0.getId()) &&
						reused.every((x) => r.inputs.includes(x))
				),
				'restored by name'
			).to.equal(true);
			expect(rec.opts[R].map((o) => o?.sponsorCoins)).to.deep.equal([
				'first',
				'never'
			]);
			const f0 = paid(c, R, k0);
			const f1 = paid(c, R, k1);
			expect(f1).to.be.at.least(f0 + k1.virtualSize());
			expect(f1 / k1.virtualSize()).to.be.above(f0 / k0.virtualSize());
			expect(pooled(c, R, k1)).to.equal(true);
			expect(pooled(c, R, k0)).to.equal(false);
			await block(c, h + 12);
			expect(anchorKids(c, R, parent)).to.have.length(2);
			expect(linesOf(c, R, ANCHOR_WAITS)).to.deep.equal([]);
			expect(pooled(c, R, k1)).to.equal(true);
		});
	});

	it("N4 (6). within 18 blocks of HTLC 0's expiry: a re-bid every 2 blocks while the rate rises", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 6,
				// Kept at 20 sat/vB the 8,000 coins, at 30 the 12,000 ones.
				coins: {
					R: [4_100, 4_100, 4_100, 4_100, 8_000, 8_000, 12_000, 12_000, 50_000]
				}
			});
			const R = c.R;
			const { parent } = await staged(c, 'S');
			const E = expiryOf(c, 0);
			expect(anchorKids(c, R, parent), 'child 0').to.have.length(1);
			c.rate[R] = 20;
			await block(c, E - 18, { skip: true });
			expect(anchorKids(c, R, parent), 'child 1').to.have.length(2);
			c.rate[R] = 30;
			await block(c, E - 17);
			expect(anchorKids(c, R, parent), 'not due at 1 block').to.have.length(2);
			await block(c, E - 16);
			expect(anchorKids(c, R, parent), 'child 2 at 2 blocks').to.have.length(3);
			c.rate[R] = 45;
			await block(c, E - 15);
			expect(anchorKids(c, R, parent)).to.have.length(3);
			await block(c, E - 14);
			const kids = anchorKids(c, R, parent);
			expect(kids, 'child 3 at 2 blocks').to.have.length(4);
			expect(kids.slice(1).map((k) => k.locktime)).to.deep.equal([
				E - 18,
				E - 16,
				E - 14
			]);
			expect(pooled(c, R, kids[3])).to.equal(true);
		});
	});

	it('N5 (5, v1.1 MUST-1). child 0 dropped: at the next pass child 0 again on its coins restored by name, no new coin, no child 1', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 5,
				coins: { R: [4_100, 4_100, 4_100, 4_100, 20_000] }
			});
			const R = c.R;
			const { parent, index } = await staged(c, 'S');
			const [k0] = anchorKids(c, R, parent);
			c.drop(R, k0.getId());
			expect(pooled(c, R, k0)).to.equal(false);
			// The provider's next read holds child 0's coins from its record.
			await prune(c, R);
			const selects = c.selects[R].length;
			const sent = anchorSpends(c, R, parent, index).length;
			const restores = c.restores[R].length;
			await block(c, c.book.tip + 1);
			expect(anchorKids(c, R, parent), 'no child 1').to.have.length(1);
			expect(pooled(c, R, k0), 'child 0 again').to.equal(true);
			expect(anchorSpends(c, R, parent, index).length).to.be.above(sent);
			expect(c.selects[R].length, 'no new coin').to.equal(selects);
			const coins = k0.ins.slice(1).map(inputText);
			expect(
				c.restores[R].slice(restores).some(
					(r) =>
						r.ok &&
						r.spentBy?.includes(k0.getId()) &&
						coins.every((x) => r.inputs.includes(x))
				),
				'restored by name'
			).to.equal(true);
			expect(linesOf(c, R, ANCHOR_WAITS)).to.deep.equal([]);
			// A pin of the worker's mutant P-FIRST: at the due pass with the
			// rate unchanged the package pays the deadline rate: no child 1.
			await block(c, k0.locktime + 6);
			expect(anchorKids(c, R, parent), 'none at the due pass').to.have.length(
				1
			);
			expect(pooled(c, R, k0)).to.equal(true);
			expect(linesOf(c, R, ANCHOR_WAITS)).to.deep.equal([]);
		});
	});
});
