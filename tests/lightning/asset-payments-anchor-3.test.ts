/**
 * #2187 Step 6c4, contract section 11 with v1.1 (MUST-1): the anchor child
 * of a revoked commitment, across a restart, with two HTLCs, and after a
 * broadcast that throws, on the test chain
 * (helpers/asset-payments-anchor.ts). The watcher's rate is 10 sat/vB
 * unless set.
 *
 * - N11 (5): a revoked commitment of S (6b's K4 state) in R's mempool:
 *   read before the pass, its penalty counts 4 and the anchor 2; child 0
 *   of `anchorRemote`; the anchor counts 0 after it.
 * - N11b (5, a mutant pin): a revoked commitment of S with no HTLC output
 *   (the state HTLC 0's failure left) in R's mempool: no tally opens at
 *   height 0, so `needed` keeps the ledger's 4 for R's decided HTLC 1; no
 *   child.
 * - N12 (6, v1.1 MUST-1): R restarts with child 0 in the mempool: the
 *   held list holds child 0's coins and output at the first read; no child
 *   before the due pass, counted from child 0's locktime (the rate 20 from
 *   h + 1); then N3's re-bid at h + 6.
 * - N12b (5, v1.1 MUST-1): R restarts with the commitment in the mempool
 *   and child 0 not: the first pass sends child 0 again, no child 1.
 * - N13 (5): two HTLCs, HTLC 1 paid 10 blocks after HTLC 0: `needed` 6
 *   before and in the mempool (the first selection refused), one child,
 *   4 after it; the cadence's deadline is the earlier expiry: child 1 at
 *   20 sat/vB 18 blocks before HTLC 0's expiry, and child 2 at 30 sat/vB
 *   two blocks later (by HTLC 1's expiry it would wait 6).
 * - N14 (6, v1.1 MUST-1): child 0's broadcast throws once after its
 *   record: `needed` 2 after the pass; at the next pass child 0 is sent
 *   again and stands, no child 1.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { chainOf, PERMISSIVE } from './helpers/asset-payments-chain';
import { assetUpdateHistory } from '../../src/lightning/storage/asset-update-history';
import { expiryOf, pay } from './helpers/asset-payments-sponsor';
import { pooled } from './helpers/asset-payments-raise';
import {
	heldWorld,
	held,
	linesOf,
	prune,
	revokedOfS,
	status,
	type IHeldWorld
} from './helpers/asset-payments-held';
import {
	ANCHOR_WAITS,
	anchorClaimOf,
	anchorKids,
	anchorOf,
	block,
	builderClaims,
	passes,
	inMempool,
	inputText
} from './helpers/asset-payments-anchor';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const backendOf = (c: IHeldWorld, i: 0 | 1): Any =>
	(c.node(i) as Any)._chainBackend;

/** S pays R HTLC 0, decided, its fulfil refused; S's commitment in R's mempool; child 0 at the next pass. */
async function childZero(c: IHeldWorld): Promise<{
	parent: Transaction;
	k0: Transaction;
	h: number;
}> {
	c.refuseFulfils(c.R);
	await pay(c, 0);
	const parent = await inMempool(c, c.S);
	const [k0] = anchorKids(c, c.R, parent);
	if (!k0) throw new Error('anchor: no child 0');
	return { parent, k0, h: c.book.tip };
}

describe('Routed asset payments: the anchor child of a revoked commitment, across a restart, with two HTLCs (#2187 Step 6c4, section 11 with v1.1, N11 to N14)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-anchor-3-');
	let c: IHeldWorld | undefined;
	afterEach(() => {
		c?.close();
		c = undefined;
		s.release();
	});

	it("N11 (5). a revoked commitment of S: its penalty counts 4 and the anchor 2; child 0 of R's anchorRemote", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, { generation: 5, coins: { R: [50_000] } });
			const R = c.R;
			await pay(c, 0, true);
			await pay(c, 1, true);
			const revoked = revokedOfS(c);
			const { index, holder } = anchorOf(c, R, revoked);
			expect(holder).to.equal('remote');
			const needs = builderClaims(c, R, revoked)
				.filter((x) => !('anchor' in x) && (x.need ?? 0) > 0)
				.map((x) => x.need);
			expect(needs, 'the penalty').to.deep.equal([4]);
			expect(anchorClaimOf(c, R, revoked).need, 'the anchor').to.equal(2);
			// R's view of S's commitment, unsigned: admitted as 6b's K4 mines it.
			chainOf(c.node(R)).admit(revoked, PERMISSIVE);
			await passes(c);
			const [k0] = anchorKids(c, R, revoked);
			expect(k0, 'child 0').to.not.equal(undefined);
			expect(inputText(k0.ins[0])).to.equal(revoked.getId() + ':' + index);
			expect(pooled(c, R, k0)).to.equal(true);
			expect(anchorClaimOf(c, R, revoked).need, 'after child 0').to.equal(0);
		});
	});

	it("N11b (5, a pin of the worker's mutant N-ONLYBESIDE). a revoked commitment of S with no HTLC output in R's mempool: no tally opens at height 0, needed keeps the ledger's 4, no child", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, { generation: 5, coins: { R: [50_000] } });
			const R = c.R;
			const { hash } = await pay(c, 0, true);
			expect(c.node(R).cancelHoldInvoice(hash)).to.deep.equal({
				htlcsFailed: 1
			});
			await c.w.settle();
			c.refuseFulfils(R);
			await pay(c, 1);
			expect(status(c, R).needed, 'the ledger').to.equal(4);
			// The state HTLC 0's failure left with no HTLC, revoked by HTLC 1's.
			const history = assetUpdateHistory(c.store(R), c.w.p.id);
			const n = [...history.states.keys()].find(
				(k) => history.states.get(k)!.htlcs.length === 0
			)!;
			const revoked = Transaction.fromHex(
				history.states.get(n)!.members[0].remoteCommitment
			);
			chainOf(c.node(R)).admit(revoked, PERMISSIVE);
			await passes(c);
			await block(c, c.book.tip + 1);
			expect(status(c, R).needed, 'no tally at height 0').to.equal(4);
			expect(anchorKids(c, R, revoked)).to.deep.equal([]);
		});
	});

	it('N12 (6, v1.1 MUST-1). a restart with child 0 in the mempool: held at the first read; no child before the due pass; then the re-bid', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 6,
				coins: { R: [4_100, 4_100, 4_100, 4_100, 8_000, 8_000, 50_000] }
			});
			const R = c.R;
			const { parent, k0, h } = await childZero(c);
			await c.restart(R);
			// The network's mempool still holds both.
			await backendOf(c, R).broadcastTransaction(parent.toHex());
			await backendOf(c, R).broadcastTransaction(k0.toHex());
			await passes(c);
			await prune(c, R);
			const first = held(c, R);
			for (const x of [...k0.ins.slice(1).map(inputText), k0.getId() + ':0'])
				expect(first.has(x), 'held at the first read ' + x).to.equal(true);
			c.rate[R] = 20;
			for (let x = h + 1; x <= h + 5; x++) {
				await block(c, x);
				expect(anchorKids(c, R, parent), 'no child at ' + x).to.have.length(1);
			}
			await block(c, h + 6);
			const kids = anchorKids(c, R, parent);
			expect(kids, 'child 1 at h + 6').to.have.length(2);
			expect(kids[1].ins.slice(1, 3).map(inputText)).to.deep.equal(
				k0.ins.slice(1).map(inputText)
			);
			expect(pooled(c, R, kids[1])).to.equal(true);
			expect(linesOf(c, R, ANCHOR_WAITS)).to.deep.equal([]);
		});
	});

	it('N12b (5, v1.1 MUST-1). a restart with child 0 not in the mempool: the first pass sends child 0 again', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 5,
				coins: { R: [4_100, 4_100, 4_100, 4_100, 50_000] }
			});
			const R = c.R;
			const { parent, k0 } = await childZero(c);
			await c.restart(R);
			await backendOf(c, R).broadcastTransaction(parent.toHex());
			expect(pooled(c, R, k0)).to.equal(false);
			await passes(c);
			await prune(c, R);
			await block(c, c.book.tip + 1);
			expect(pooled(c, R, k0), 'child 0 again').to.equal(true);
			expect(anchorKids(c, R, parent)).to.have.length(1);
		});
	});

	it('N13 (5). two HTLCs: needed 6 before and in the mempool, one child, 4 after it; the cadence by the earlier expiry', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 5,
				coins: {
					R: [...Array(6).fill(4_100), 8_000, 8_000, 8_000, 8_000, 50_000]
				}
			});
			const R = c.R;
			c.refuseFulfils(R);
			await pay(c, 0);
			await block(c, c.book.tip + 10);
			await pay(c, 1);
			const E = expiryOf(c, 0);
			expect(expiryOf(c, 1)).to.equal(E + 10);
			expect(status(c, R).needed, 'before').to.equal(6);
			c.failSelects[R] = 1;
			const parent = await inMempool(c, c.S);
			expect(anchorKids(c, R, parent)).to.deep.equal([]);
			expect(linesOf(c, R, ANCHOR_WAITS)).to.have.length(1);
			expect(status(c, R).needed, 'in the mempool').to.equal(6);
			await block(c, c.book.tip + 1);
			expect(anchorKids(c, R, parent), 'one child').to.have.length(1);
			expect(status(c, R).needed, 'after it').to.equal(4);
			c.rate[R] = 20;
			await block(c, E - 18, { skip: true });
			expect(anchorKids(c, R, parent), 'child 1').to.have.length(2);
			c.rate[R] = 30;
			await block(c, E - 17);
			expect(anchorKids(c, R, parent)).to.have.length(2);
			await block(c, E - 16);
			expect(
				anchorKids(c, R, parent),
				'child 2 two blocks on, by the earlier expiry'
			).to.have.length(3);
			// A pin of the worker's mutant N-HTLCS: the count reads every HTLC
			// output; at 3 sat/vB two need 2 coins where one needs 1. Read on
			// R's own commitment, whose sponsored second-level spends count at
			// any rate (at 3 sat/vB the carriers pay S's commitment's claims).
			expect(anchorClaimOf(c, R, c.exit(R), 3).need).to.equal(2);
		});
	});

	it('N14 (6, v1.1 MUST-1). the broadcast throws once after the record: at the next pass child 0 is sent again and stands', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 6,
				coins: { R: [4_100, 4_100, 4_100, 4_100, 50_000] }
			});
			const R = c.R;
			c.refuseFulfils(R);
			await pay(c, 0);
			const parent = c.exit(c.S);
			const { index } = anchorOf(c, R, parent);
			const backend = backendOf(c, R);
			const send = backend.broadcastTransaction.bind(backend);
			let throwOnce = true;
			backend.broadcastTransaction = async (raw: string): Promise<string> => {
				const tx = Transaction.fromHex(raw);
				if (
					throwOnce &&
					inputText(tx.ins[0]) === parent.getId() + ':' + index
				) {
					throwOnce = false;
					throw new Error('test: no broadcast');
				}
				return send(raw);
			};
			await inMempool(c, c.S);
			const [k0] = anchorKids(c, R, parent);
			expect(k0, 'child 0 recorded').to.not.equal(undefined);
			expect(throwOnce).to.equal(false);
			expect(pooled(c, R, k0)).to.equal(false);
			expect(status(c, R).needed, 'after the record').to.equal(2);
			await prune(c, R);
			await block(c, c.book.tip + 1);
			expect(pooled(c, R, k0), 'sent again').to.equal(true);
			expect(anchorKids(c, R, parent), 'no child 1').to.have.length(1);
		});
	});
});
