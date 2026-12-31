/**
 * #2187 Step 6c4, contract section 11 with v1.1: the anchor child's waits,
 * its price floor and its end, on the test chain
 * (helpers/asset-payments-anchor.ts). S pays R HTLC 0 (a 1,000 sat
 * carrier), R decides it and S's host refuses the fulfil; a commitment is
 * broadcast through R's backend and stays in R's mempool across blocks.
 *
 * - N6 (6): R's one coin of 4,100: child 0's selection refused: T1 with the
 *   wallet's refusal once a pass, `needed` keeps the child's 2 (4); a
 *   20,000 coin funded: child 0 at the next pass.
 * - N7 (5): R with no fee wallet: T1 `the node has no fee wallet` once a
 *   pass, `needed` keeps the child's 2 (4).
 * - N8 (6): the rate set to 1, below the commitment's own (1.018), R's own
 *   commitment (whose sponsored second-level spend counts 2 at any rate;
 *   at 1 sat/vB a 1,000 sat carrier pays S's commitment's success claim):
 *   no child, no line; `needed` counts `assetAnchorCoins(1, 1)`, 1 (3);
 *   mined with no child recorded, the anchor counts 0 (a mutant pin).
 * - N9 (5): child 0, then a block mines the commitment and child 0: the
 *   anchor counts 0 at once; 6 deep the end of the funding outpoint
 *   (`assetAnchorEndedKey`, raw the commitment): its first write throws,
 *   reports T2 and the next pass writes it; a later pass writes nothing;
 *   at the renewal child 0's output is freed.
 * - N10 (6): the other commitment wins: child 0 on S's commitment, then
 *   S's commitment and child 0 dropped and R's own mined: 6 deep R's own
 *   commitment's anchor claim writes the end, and S's commitment's child's
 *   coins are freed (listed, not held, frozen only if kept).
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import type { Transaction } from 'bitcoinjs-lib';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { pay } from './helpers/asset-payments-sponsor';
import { pooled } from './helpers/asset-payments-raise';
import {
	heldWorld,
	held,
	kept,
	linesOf,
	member,
	status,
	T2,
	turns,
	type IHeldWorld
} from './helpers/asset-payments-held';
import {
	ANCHOR_WAITS,
	anchorEndedKey,
	anchorKids,
	anchorOf,
	anchorSpends,
	block,
	inMempool,
	passes,
	inputText
} from './helpers/asset-payments-anchor';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/** S pays R HTLC 0, decided, its fulfil refused; `holder`'s commitment in R's mempool. */
async function staged(
	c: IHeldWorld,
	holder: 'S' | 'R'
): Promise<{ parent: Transaction; index: number }> {
	c.refuseFulfils(c.R);
	await pay(c, 0);
	const parent = await inMempool(c, holder === 'S' ? c.S : c.R);
	return { parent, index: anchorOf(c, c.R, parent).index };
}

/** Side i's last tally of the channel, by output. */
const needsOf = (c: IHeldWorld, i: 0 | 1): Map<string, number> =>
	member<Map<string, Map<string, number>>>(
		(c.node(i) as Any).chainWatcher,
		'finalSponsorNeeds'
	).get(c.w.p.id) ?? new Map();

/** T1's suffix for the channel and `parent`. */
const suffix = (c: IHeldWorld, parent: Transaction): string =>
	` (channel ${c.w.p.id}, commitment ${parent.getId()})`;

/** Side i's final storage, as the node's claims read it. */
const storeOf = (c: IHeldWorld, i: 0 | 1): Any =>
	(c.node(i) as Any).channelManager['config'].finalOpening.storage;

describe('Routed asset payments: the anchor child waits and ends (#2187 Step 6c4, section 11 with v1.1, N6 to N10)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-anchor-2-');
	let c: IHeldWorld | undefined;
	afterEach(() => {
		c?.close();
		c = undefined;
		s.release();
	});

	it("N6 (6). no coin pays: T1 with the wallet's refusal once a pass, needed keeps the child's 2; a coin funded: child 0 at the next pass", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, { generation: 6, coins: { R: [4_100] } });
			const R = c.R;
			const { parent } = await staged(c, 'S');
			await block(c, c.book.tip + 1);
			const lines = linesOf(c, R, ANCHOR_WAITS);
			expect(lines, 'once a pass').to.have.length(2);
			for (const line of lines) {
				expect(line).to.match(
					/^The child of a commitment waits: insufficient wallet funds for fee-bump: /
				);
				expect(line.endsWith(suffix(c, parent))).to.equal(true);
			}
			expect(anchorKids(c, R, parent)).to.deep.equal([]);
			expect(status(c, R).needed, "the child's 2 kept").to.equal(4);
			c.fund(R, 20_000);
			await block(c, c.book.tip + 1);
			const [k0] = anchorKids(c, R, parent);
			expect(k0, 'child 0').to.not.equal(undefined);
			expect(pooled(c, R, k0)).to.equal(true);
			expect(linesOf(c, R, ANCHOR_WAITS)).to.have.length(2);
		});
	});

	it("N7 (5). no fee wallet: T1 once a pass, needed keeps the child's 2", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, { generation: 5, noWallet: 'R' });
			const R = c.R;
			const { parent } = await staged(c, 'S');
			await block(c, c.book.tip + 1);
			expect(linesOf(c, R, ANCHOR_WAITS)).to.deep.equal([
				ANCHOR_WAITS + 'the node has no fee wallet' + suffix(c, parent),
				ANCHOR_WAITS + 'the node has no fee wallet' + suffix(c, parent)
			]);
			expect(status(c, R).needed).to.equal(4);
		});
	});

	it("N8 (6). the rate at 1, below the commitment's own: no child, no line; the anchor counts 1", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, { generation: 6, coins: { R: [50_000] } });
			const R = c.R;
			c.rate[R] = 1;
			c.refuseFulfils(R);
			await pay(c, 0);
			expect(status(c, R).needed, 'the ledger').to.equal(3);
			// R's own commitment: its sponsored second-level spend counts 2 at
			// any rate, where at 1 sat/vB the carrier pays a success claim.
			const parent = await inMempool(c, R);
			const { index } = anchorOf(c, R, parent);
			expect(status(c, R).needed, 'in the mempool').to.equal(3);
			await block(c, c.book.tip + 1);
			await block(c, c.book.tip + 1);
			expect(anchorKids(c, R, parent)).to.deep.equal([]);
			expect(anchorSpends(c, R, parent, index)).to.deep.equal([]);
			expect(linesOf(c, R, ANCHOR_WAITS)).to.deep.equal([]);
			expect(needsOf(c, R).get(parent.getId() + ':' + index)).to.equal(1);
			expect(status(c, R).needed).to.equal(3);
			// A pin of the worker's mutant N-CONFIRMED: mined with no child
			// recorded, the anchor counts 0.
			await c.mine(parent);
			await passes(c);
			expect(needsOf(c, R).get(parent.getId() + ':' + index)).to.equal(0);
		});
	});

	it("N9 (5). mined with child 0: the anchor counts 0 at once; 6 deep the end of the funding outpoint, its first write throwing (T2), written at the next pass and once; child 0's output freed", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 5,
				coins: { R: [4_100, 4_100, 4_100, 4_100] }
			});
			const R = c.R;
			const { parent, index } = await staged(c, 'S');
			const [k0] = anchorKids(c, R, parent);
			expect(k0, 'child 0').to.not.equal(undefined);
			const H = await c.mine(parent);
			await passes(c);
			expect(
				needsOf(c, R).get(parent.getId() + ':' + index),
				'at once'
			).to.equal(0);
			const funding = inputText(parent.ins[0]);
			const [ftxid, fvout] = funding.split(':');
			const key = anchorEndedKey(ftxid, Number(fvout));
			const store = storeOf(c, R);
			const claim = store.finalSponsoredClaim.bind(store);
			let throwOnce = true;
			let writes = 0;
			store.finalSponsoredClaim = (
				id: string,
				k: string,
				raw?: string
			): unknown => {
				if (k === key && raw !== undefined) {
					writes++;
					if (throwOnce) {
						throwOnce = false;
						throw new Error('test: no end');
					}
				}
				return claim(id, k, raw);
			};
			const ended = (): string[] =>
				c!
					.records(R)
					.filter((r) => r.template === key)
					.map((r) => r.raw);
			await block(c, H + 5);
			expect(ended(), 'not before 6 deep').to.deep.equal([]);
			await block(c, H + 6);
			expect(linesOf(c, R, T2)).to.deep.equal([
				`${T2}test: no end (channel ${c.w.p.id}, output ${funding})`
			]);
			expect(ended()).to.deep.equal([]);
			await block(c, H + 7);
			expect(ended(), 'written at the next pass').to.deep.equal([
				parent.toHex()
			]);
			await block(c, H + 8);
			expect(writes, 'once').to.equal(2);
			await turns();
			const out = k0.getId() + ':0';
			expect(held(c, R).has(out), 'freed').to.equal(false);
			expect(c.frozen(R, { txid: k0.getId(), index: 0 })).to.equal(
				kept(c, R).has(out)
			);
		});
	});

	it("N10 (6). R's own commitment wins over S's with child 0: 6 deep R's anchor claim writes the end of the funding outpoint, and S's child's coins are freed", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 6,
				coins: { R: [4_100, 4_100, 4_100, 4_100, 50_000] }
			});
			const R = c.R;
			const { parent } = await staged(c, 'S');
			const [k0] = anchorKids(c, R, parent);
			expect(k0, 'child 0').to.not.equal(undefined);
			const coins = k0.ins.slice(1).map(inputText);
			c.drop(R, k0.getId());
			c.drop(R, parent.getId());
			const own = c.exit(R);
			const H = await c.mine(own);
			const funding = inputText(own.ins[0]);
			expect(funding).to.equal(inputText(parent.ins[0]));
			const [ftxid, fvout] = funding.split(':');
			await block(c, H + 6);
			expect(
				c
					.records(R)
					.filter((r) => r.template === anchorEndedKey(ftxid, Number(fvout)))
					.map((r) => r.raw)
			).to.deep.equal([own.toHex()]);
			await turns();
			const listed = new Set(
				c.wallet[R].coins().map((u) => u.tx_hash + ':' + u.tx_pos)
			);
			const keptNow = kept(c, R);
			for (const x of coins) {
				const [txid, n] = x.split(':');
				expect(held(c, R).has(x), 'not held ' + x).to.equal(false);
				expect(listed.has(x), 'listed ' + x).to.equal(true);
				expect(
					c.frozen(R, { txid, index: Number(n) }),
					'frozen only if kept'
				).to.equal(keptNow.has(x));
			}
		});
	});
});
