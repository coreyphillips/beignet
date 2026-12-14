/**
 * #2187 Step 6c4, contract v1.1 (MUST-1, SHOULD-1, item 4): the top sent
 * again, a top that cannot be sent, the other commitment's coins reused
 * and the owner's coin order in child 0, on the test chain
 * (helpers/asset-payments-anchor.ts). S pays R HTLC 0 (a 1,000 sat
 * carrier), R decides it and S's host refuses the fulfil.
 *
 * - N15 (5, v1.1 MUST-1): child 1 recorded at the due pass (the rate 20)
 *   while child 0 stands, its broadcast throwing once: at the next pass
 *   child 1 is sent and replaces child 0; at the next due pass with the
 *   rate unchanged, no child and no line.
 * - N15b (6, v1.1 MUST-1): child 0 dropped and one of its coins taken by
 *   another spend after a hand unfreeze: child 0 is not sent again; at the
 *   due pass, the rate unchanged at 10, child 1 priced from the commitment
 *   alone above child 0 (BIP 125), on child 0's other coin and a free
 *   coin, without the taken one.
 * - N15c (5, v1.1 MUST-1, 3.2; the diff review's MUST-1): child 0
 *   dropped; at the due pass the rate is 20 and every selection is
 *   refused, so no pass builds a child: T1 once a pass, and child 0, whose
 *   coins restore by name, is sent again at each.
 * - N3b (6, MUST-1's named limit, a mutant pin): the top's one-call
 *   restore fails once at the due pass (a server fault) while child 0
 *   stands: child 1, priced from the commitment alone, pays child 0's fee
 *   and its own vsize on child 0's coins, each restored by name (spent by
 *   the standing child 0; one of them unfrozen by hand, which the
 *   owned-pledge restore would refuse), and replaces it.
 * - N3c (5, 3.4, a pin of the worker's mutant K-OLDER): child 0's
 *   second coin fails to restore at child 1's due pass (a server fault),
 *   so child 1 is built without it; at child 2's due pass the rate is 40,
 *   the top's coins are dust, and that coin of child 0 is restored by
 *   name before any new coin.
 * - N1b (5, NIT-1, a mutant pin): another scan of the funding output
 *   starts while the first pass's hook selects child 0's coins: the
 *   superseded pass records child 0 and broadcasts nothing; after the
 *   provider's next read a later pass sends it.
 * - N2b (5, the diff review's NOTE-4, a pin of the worker's mutant
 *   A-SCRIPT): `assetAnchorClaim` with S's commitment's match and R's
 *   keys builds R's anchor claim; over a copy of the commitment whose
 *   anchor output is another key's anchor, it builds none.
 * - N16 (5, v1.1 SHOULD-1): child 0 on S's commitment, then both dropped;
 *   R's own commitment at height 0: child 0 of `anchorLocal` on S's child
 *   0's two coins restored by name (no selection), the kept coins
 *   unchanged; R's commitment mined, 6 deep: the end frees both groups.
 * - N17 (6, v1.1 item 4 and SHOULD-4): a free 100,000 and four kept 4,030
 *   coins: child 0 spends two kept coins, its change (3,498 at the probe's
 *   commitment) frozen, the 100,000 coin free and unfrozen.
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
import { electrumScriptHash } from './helpers/auxiliary-chain';
import { pay } from './helpers/asset-payments-sponsor';
import { paid, pooled } from './helpers/asset-payments-raise';
import { assetAnchorClaim } from '../../src/lightning/chain/asset-anchor-child';
import { matchedAssetPayoutViews } from '../../src/lightning/chain/asset-splice-output-view';
import { deriveChannelKeys } from '../../src/lightning/keys/wallet-keys';
import { getPublicKey } from '../../src/lightning/crypto/ecdh';
import { buildTaprootAnchorOutput } from '../../src/lightning/script/commitment-taproot';
import { createHash } from 'crypto';
import {
	heldWorld,
	held,
	kept,
	linesOf,
	prune,
	status,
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
	commitmentFee,
	evict,
	fundingValueOf,
	inMempool,
	inputText,
	measuredChild,
	passes
} from './helpers/asset-payments-anchor';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/** S pays R HTLC 0, decided, its fulfil refused; S's commitment in R's mempool; child 0 at the next pass. */
async function childZero(c: IHeldWorld): Promise<{
	parent: Transaction;
	index: number;
	k0: Transaction;
	h: number;
}> {
	c.refuseFulfils(c.R);
	await pay(c, 0);
	const parent = await inMempool(c, c.S);
	const [k0] = anchorKids(c, c.R, parent);
	if (!k0) throw new Error('anchor: no child 0');
	return { parent, index: anchorOf(c, c.R, parent).index, k0, h: c.book.tip };
}

const point = (x: string): { txid: string; index: number } => {
	const [txid, n] = x.split(':');
	return { txid, index: Number(n) };
};

describe('Routed asset payments: the anchor child sent again, the other commitment and the coin order (#2187 Step 6c4, v1.1, N15 to N17)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-anchor-5-');
	let c: IHeldWorld | undefined;
	afterEach(() => {
		c?.close();
		c = undefined;
		s.release();
	});

	it('N15 (5, v1.1 MUST-1). child 1 recorded, its broadcast throwing once: sent at the next pass, replacing child 0; none at the next due pass', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 5,
				coins: { R: [4_100, 4_100, 4_100, 4_100, 8_000, 8_000, 50_000] }
			});
			const R = c.R;
			const { parent, index, k0, h } = await childZero(c);
			c.rate[R] = 20;
			await block(c, h + 5, { skip: true });
			const backend = (c.node(R) as Any)._chainBackend;
			const send = backend.broadcastTransaction.bind(backend);
			let throwOnce = true;
			backend.broadcastTransaction = async (raw: string): Promise<string> => {
				const tx = Transaction.fromHex(raw);
				if (
					throwOnce &&
					tx.getId() !== k0.getId() &&
					inputText(tx.ins[0]) === parent.getId() + ':' + index
				) {
					throwOnce = false;
					throw new Error('test: no broadcast');
				}
				return send(raw);
			};
			await block(c, h + 6);
			const kids = anchorKids(c, R, parent);
			expect(kids, 'child 1 recorded').to.have.length(2);
			const k1 = kids[1];
			expect(throwOnce).to.equal(false);
			expect(pooled(c, R, k1)).to.equal(false);
			expect(pooled(c, R, k0), 'child 0 stands').to.equal(true);
			await prune(c, R);
			await block(c, h + 7);
			expect(pooled(c, R, k1), 'child 1 sent').to.equal(true);
			expect(pooled(c, R, k0), 'replaced').to.equal(false);
			await block(c, h + 12);
			expect(anchorKids(c, R, parent)).to.have.length(2);
			expect(linesOf(c, R, ANCHOR_WAITS)).to.deep.equal([]);
			expect(pooled(c, R, k1)).to.equal(true);
		});
	});

	it('N15b (6, v1.1 MUST-1). a coin of dropped child 0 spent elsewhere after a hand unfreeze: not sent again; at the due pass child 1 from the commitment alone, without that coin', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 6,
				coins: { R: [4_100, 4_100, 4_100, 4_100, 8_000, 8_000, 50_000] }
			});
			const R = c.R;
			const { parent, index, k0, h } = await childZero(c);
			const [a, b] = k0.ins.slice(1).map(inputText);
			c.drop(R, k0.getId());
			await prune(c, R);
			// The user unfreezes coin a and spends it elsewhere.
			const wallet = c.wallet[R].wallet as Any;
			const entry = wallet
				.listFrozenUtxos()
				.find((f: Any) => f.tx_hash + ':' + f.tx_pos === a);
			await wallet.unfreezeUtxoIfTagged({
				txid: point(a).txid,
				index: point(a).index,
				tag: entry?.freezeTag
			});
			const other = new Transaction();
			other.version = 2;
			other.addInput(
				Buffer.from(point(a).txid, 'hex').reverse(),
				point(a).index
			);
			other.addOutput(
				Buffer.concat([Buffer.of(0, 20), Buffer.alloc(20, 9)]),
				3_000
			);
			chainOf(c.node(R)).admit(other, PERMISSIVE);
			const sent = anchorSpends(c, R, parent, index).length;
			for (let x = h + 1; x <= h + 5; x++) await block(c, x);
			expect(
				anchorKids(c, R, parent),
				'no child before the due pass'
			).to.have.length(1);
			expect(
				anchorSpends(c, R, parent, index).length,
				'not sent again'
			).to.equal(sent);
			await block(c, h + 6);
			const kids = anchorKids(c, R, parent);
			expect(kids, 'child 1').to.have.length(2);
			const k1 = kids[1];
			const coins = k1.ins.slice(1).map(inputText);
			expect(coins).to.include(b);
			expect(coins).to.not.include(a);
			const f0 = paid(c, R, k0);
			const f1 = paid(c, R, k1);
			expect(f1).to.be.at.least(f0 + k1.virtualSize());
			expect(f1 / k1.virtualSize()).to.be.above(f0 / k0.virtualSize());
			expect(pooled(c, R, k1)).to.equal(true);
		});
	});

	it('N15c (5, v1.1 MUST-1, 3.2; the diff review MUST-1). child 0 dropped; at the due pass the rate 20 and every selection refused: T1 once a pass, and child 0 sent again at each', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 5,
				coins: { R: [4_100, 4_100, 4_100, 4_100, 50_000] }
			});
			const R = c.R;
			const { parent, k0, h } = await childZero(c);
			await block(c, h + 5, { skip: true });
			expect(pooled(c, R, k0), 'child 0 stands').to.equal(true);
			c.drop(R, k0.getId());
			// A wallet spent down to its kept coins: a re-bid's 'never' finds
			// no coin, so no pass builds a child.
			c.rate[R] = 20;
			c.failSelects[R] = 1_000;
			const t1 = linesOf(c, R, ANCHOR_WAITS).length;
			for (const x of [h + 6, h + 7]) {
				await block(c, x);
				expect(anchorKids(c, R, parent), 'no child 1 at ' + x).to.have.length(
					1
				);
				expect(pooled(c, R, k0), 'child 0 sent again at ' + x).to.equal(true);
				c.drop(R, k0.getId());
			}
			expect(
				linesOf(c, R, ANCHOR_WAITS).length - t1,
				'T1 once a pass'
			).to.equal(2);
		});
	});

	it("N3b (6, v1.1 MUST-1's named limit; a pin of the worker's mutant K-REUSE-NOSPENT). a server fault on the top's one-call restore at the due pass: child 1 priced from the commitment alone over child 0, on child 0's coins each restored by name while child 0 stands", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 6,
				coins: { R: [4_100, 4_100, 4_100, 4_100, 8_000, 8_000, 50_000] }
			});
			const R = c.R;
			const { parent, k0, h } = await childZero(c);
			const p = (c.node(R) as Any).fundingProvider;
			const restore = p.restoreFeeBumpInputs.bind(p);
			let fault = false;
			p.restoreFeeBumpInputs = (inputs: unknown[], o?: unknown): unknown => {
				if (fault && inputs.length > 1) {
					fault = false;
					return Promise.reject(new Error('test: the server fails'));
				}
				return restore(inputs, o);
			};
			await block(c, h + 5, { skip: true });
			expect(anchorKids(c, R, parent)).to.have.length(1);
			// Child 0's first coin unfrozen by hand while child 0 stands: only
			// its restore by name (spent by a recorded child that stands)
			// gives it back, not the owned-pledge restore.
			const [a] = k0.ins.slice(1).map(inputText);
			const wallet = c.wallet[R].wallet as Any;
			const entry = wallet
				.listFrozenUtxos()
				.find((f: Any) => f.tx_hash + ':' + f.tx_pos === a);
			expect(entry, 'coin a frozen').to.not.equal(undefined);
			await wallet.unfreezeUtxoIfTagged({
				txid: point(a).txid,
				index: point(a).index,
				tag: entry.freezeTag
			});
			fault = true;
			await block(c, h + 6);
			expect(fault, 'the one-call restore failed').to.equal(false);
			const kids = anchorKids(c, R, parent);
			expect(kids, 'child 1').to.have.length(2);
			const k1 = kids[1];
			expect(k1.ins.slice(1).map(inputText)).to.deep.equal(
				k0.ins.slice(1).map(inputText)
			);
			const f0 = paid(c, R, k0);
			const f1 = paid(c, R, k1);
			// BIP 125 over child 0, at the measured size (3.3).
			expect(f1).to.equal(f0 + measuredChild(2));
			expect(pooled(c, R, k1), 'replaces child 0').to.equal(true);
			expect(pooled(c, R, k0)).to.equal(false);
		});
	});

	it("N3c (5, 3.4's older children; a pin of the worker's mutant K-OLDER). child 0's second coin does not restore at child 1's pass (a server fault): child 1 without it; at child 2's pass, the top's coins dust at 40 sat/vB, that coin restored by name before any new one", async () => {
		await withPaymentsSwitch(async () => {
			let fault: string | undefined;
			c = await heldWorld(s, {
				generation: 5,
				coins: { R: [4_100, 4_100, 4_100, 4_100, 9_000, 9_000] },
				wrap: (p: Any): void => {
					const restore = p.restoreFeeBumpInputs.bind(p);
					p.restoreFeeBumpInputs = (
						inputs: { prevTx: Buffer; prevOutputIndex: number }[],
						o?: unknown
					): Promise<unknown> =>
						fault &&
						inputs.some(
							(x) =>
								Transaction.fromBuffer(x.prevTx).getId() +
									':' +
									x.prevOutputIndex ===
								fault
						)
							? Promise.reject(new Error('test: the server fails'))
							: restore(inputs, o);
				}
			});
			const R = c.R;
			const { parent, k0, h } = await childZero(c);
			const [a, b] = k0.ins.slice(1).map(inputText);
			await block(c, h + 5, { skip: true });
			c.rate[R] = 20;
			fault = b;
			await block(c, h + 6);
			fault = undefined;
			const k1 = anchorKids(c, R, parent)[1];
			expect(k1, 'child 1').to.not.equal(undefined);
			const one = k1.ins.slice(1).map(inputText);
			expect(one).to.include(a);
			expect(one, 'child 1 without the coin that failed').to.not.include(b);
			expect(pooled(c, R, k1)).to.equal(true);
			c.rate[R] = 40;
			await block(c, h + 12);
			const k2 = anchorKids(c, R, parent)[2];
			expect(k2, 'child 2').to.not.equal(undefined);
			const two = k2.ins.slice(1).map(inputText);
			expect(two.slice(0, one.length), "the top's coins first").to.deep.equal(
				one
			);
			expect(two[one.length], "child 0's coin, before any new one").to.equal(b);
			expect(pooled(c, R, k2)).to.equal(true);
		});
	});

	it("N1b (5, v1.1 NIT-1; a pin of the worker's mutant W-SUPERSEDED). a pass superseded while its hook builds child 0: recorded, not broadcast; a later pass sends it", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 5,
				coins: { R: [4_100, 4_100, 4_100, 4_100, 50_000] }
			});
			const R = c.R;
			c.refuseFulfils(R);
			await pay(c, 0);
			const p = (c.node(R) as Any).fundingProvider;
			const select = p.selectFeeBumpInputs.bind(p);
			let entered: () => void = (): void => undefined;
			const reached = new Promise<void>((r): void => {
				entered = r;
			});
			let release: () => void = (): void => undefined;
			const gate = new Promise<void>((r): void => {
				release = r;
			});
			p.selectFeeBumpInputs = async (...a: unknown[]): Promise<unknown> => {
				entered();
				await gate;
				return select(...a);
			};
			const parent = c.exit(c.S);
			const chain = chainOf(c.node(R)) as Any;
			await (c.node(R) as Any)._chainBackend.broadcastTransaction(
				parent.toHex()
			);
			await reached;
			// Another scan of the funding output starts: the first is superseded.
			const funding = parent.ins[0];
			const prev = chain.transaction(
				Buffer.from(funding.hash).reverse().toString('hex')
			) as Transaction;
			chain.announce(
				[electrumScriptHash(prev.outs[funding.index].script)],
				false
			);
			await c.w.settle();
			release();
			await passes(c);
			const [k0] = anchorKids(c, R, parent);
			expect(k0, 'child 0 recorded').to.not.equal(undefined);
			expect(pooled(c, R, k0), 'not broadcast by the superseded pass').to.equal(
				false
			);
			await prune(c, R);
			await block(c, c.book.tip + 1);
			expect(pooled(c, R, k0), 'a later pass sends it').to.equal(true);
			expect(anchorKids(c, R, parent)).to.have.length(1);
		});
	});

	it("N2b (5, the diff review's NOTE-4; a pin of the worker's mutant A-SCRIPT). an anchor output of another key builds no anchor claim", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, { generation: 5, coins: { R: [50_000] } });
			const R = c.R;
			c.refuseFulfils(R);
			await pay(c, 0);
			const parent = c.exit(c.S);
			const store = c.store(R);
			const id = c.w.p.id;
			const [match] = matchedAssetPayoutViews(store, id, parent);
			const opening = store.loadFinalDaemonOpening(id)!;
			const keys = deriveChannelKeys(
				(c.manager(R) as Any).config.finalOpening.root,
				1,
				opening.session.channelKeyIndex
			);
			const claim = (tx: Transaction): unknown =>
				assetAnchorClaim({
					storage: store,
					id,
					parent: tx,
					match,
					keys,
					rate: 10,
					payments: { decided: (): undefined => undefined },
					claims: []
				});
			const { index } = anchorOf(c, R, parent);
			expect(
				(claim(parent) as { outputIndex?: number } | undefined)?.outputIndex,
				"R's anchor"
			).to.equal(index);
			const other = Transaction.fromBuffer(parent.toBuffer());
			other.outs[index].script = buildTaprootAnchorOutput(
				getPublicKey(createHash('sha256').update('another key').digest())
			).output;
			expect(claim(other), "another key's anchor").to.equal(undefined);
		});
	});

	it("N16 (5, v1.1 SHOULD-1). R's own commitment after S's and its child left: child 0 of anchorLocal on S's child's coins restored by name; the end frees both groups", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 5,
				coins: { R: [4_100, 4_100, 4_100, 4_100, 50_000] }
			});
			const R = c.R;
			const { parent, k0 } = await childZero(c);
			const coins = k0.ins.slice(1).map(inputText);
			evict(c, R, k0.getId());
			evict(c, R, parent.getId());
			await prune(c, R);
			const keptBefore = [...kept(c, R)].sort();
			const selects = c.selects[R].length;
			const restores = c.restores[R].length;
			const own = await inMempool(c, c.R);
			const { index, holder } = anchorOf(c, R, own);
			expect(holder).to.equal('local');
			const [mine] = anchorKids(c, R, own);
			expect(mine, "child 0 of R's own").to.not.equal(undefined);
			expect(inputText(mine.ins[0])).to.equal(own.getId() + ':' + index);
			expect(mine.ins.slice(1).map(inputText)).to.deep.equal(coins);
			expect(c.selects[R].length, 'no selection').to.equal(selects);
			for (const x of coins)
				expect(
					c.restores[R].slice(restores).some(
						(r) =>
							r.ok && r.spentBy?.includes(k0.getId()) && r.inputs.includes(x)
					),
					'restored by name ' + x
				).to.equal(true);
			expect(pooled(c, R, mine)).to.equal(true);
			await prune(c, R);
			expect([...kept(c, R)].sort(), 'kept unchanged').to.deep.equal(
				keptBefore
			);
			const H = await c.mine(own);
			await block(c, H + 6);
			const funding = point(inputText(own.ins[0]));
			expect(
				c
					.records(R)
					.some(
						(r) => r.template === anchorEndedKey(funding.txid, funding.index)
					)
			).to.equal(true);
			await turns();
			const h = held(c, R);
			for (const x of [...coins, mine.getId() + ':0', k0.getId() + ':0'])
				expect(h.has(x), 'freed ' + x).to.equal(false);
		});
	});

	it('N17 (6, v1.1 item 4 and SHOULD-4). a free 100,000 and four kept 4,030 coins: child 0 spends two kept coins, its change frozen, the 100,000 free', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 6,
				coins: { R: [4_030, 4_030, 4_030, 4_030, 100_000] }
			});
			const R = c.R;
			c.refuseFulfils(R);
			await pay(c, 0);
			expect(status(c, R).needed).to.equal(4);
			await prune(c, R);
			const keptBefore = kept(c, R);
			expect(keptBefore.size).to.equal(4);
			const big = c.wallet[R].coins().find((u) => u.value === 100_000)!;
			const bigAt = big.tx_hash + ':' + big.tx_pos;
			expect(keptBefore.has(bigAt)).to.equal(false);
			const parent = await inMempool(c, c.S);
			const [k0] = anchorKids(c, R, parent);
			expect(k0, 'child 0').to.not.equal(undefined);
			const coins = k0.ins.slice(1).map(inputText);
			expect(coins).to.have.length(2);
			expect(
				coins.every((x) => keptBefore.has(x)),
				'two kept coins'
			).to.equal(true);
			const fee =
				Math.ceil(10 * (parent.virtualSize() + measuredChild(2))) -
				commitmentFee(parent, fundingValueOf(c, R));
			expect(k0.outs[0].value).to.equal(2 * 4_030 + 330 - fee);
			await prune(c, R);
			expect(
				c.frozen(R, { txid: k0.getId(), index: 0 }),
				'the change'
			).to.equal(true);
			expect(held(c, R).has(k0.getId() + ':0')).to.equal(true);
			expect(c.frozen(R, point(bigAt)), 'the 100,000 free').to.equal(false);
			expect(
				c.wallet[R].coins().some((u) => u.tx_hash + ':' + u.tx_pos === bigAt)
			).to.equal(true);
		});
	});
});
