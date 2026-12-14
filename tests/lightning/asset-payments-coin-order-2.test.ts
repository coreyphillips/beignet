/**
 * #2187 Step 6c3, contract section 8 with v1.1: the coins of the raises
 * (sections 1.4, 1.5) and the selections that pass no option (sections
 * 1.3, 5), on the test chain (helpers/asset-payments-raise.ts,
 * helpers/asset-payments-held.ts). The watcher's rate is its default 10
 * sat/vB, so the coin size is 4,030 sat.
 *
 * - G2 (guard, green at base; control O2): with two coins kept (5,000 and
 *   50,000) and 100,000 free, (a) a plain final channel's sponsored spend
 *   (`sponsorFinalClaim` with no `record`) and (b) the manager's
 *   'htlc-fee-attach' fee bump take the 100,000 coin, and no selection
 *   passes `sponsorCoins`.
 * - G3 (guard, green at base; control O2): the switch on, R's node with no
 *   channel of the profile (its profile read answering no), R's own
 *   commitment mined: R's sponsored second-level spend's selection passes
 *   no `sponsorCoins` and takes the largest free coin.
 * - O5: K2's world (6b2's K1 with coins 6,000, 6,000 and 4,100): child 1
 *   `[change, 6,000, 6,000]` dropped with the claim, the claim back
 *   alone; at h + 18 child 2 reuses child 1's two coins, restored through
 *   `spentBy` by 1.4's exception, before the fresh 20,000 coin it still
 *   needs: `[change, 6,000, 6,000, fresh]`.
 * - O6: coins 4,100, 6,000 (A) and 9,000 (B): child 0 `[change, A]`
 *   dropped, A's restore refused once by a provider wrap, so child 1 is
 *   `[change, B]`; child 1 dropped and a free 50,000 coin funded; at
 *   h + 18 child 2, still dust with B, reuses A before any new coin:
 *   `[change, B, A]`, A restored through `spentBy`.
 * - O6b (pin of the worker's mutant C-OLDER-ALWAYS): O6 with B 40,000:
 *   at h + 18 child 2 `[change, B]` is not dust, so A is not reused.
 * - O7: a penalty of S's revoked commitment's HTLC output: once its first
 *   raise is recorded, R's `needed` reads 2 (4 less the kept coin and the
 *   first raise).
 * - O8: S's two offered HTLCs, both a forward's out (A due at its expiry
 *   E0, B at E1, 20 blocks later; 6 needed on the ledger, the anchor
 *   child's 2 from #2187 Step 6c4), S's coins four of 4,100 (each claim's
 *   change too small for its first raise), no free coin. A's claim and
 *   child 0 each take a kept coin; at A's next due pass child 1 needs a
 *   coin: refused with the wallet's text (have 0 sats), 'never' passed,
 *   and B's two kept coins stay; at E1 B's claim takes a kept coin;
 *   funded 20,000, A's child 1 takes it.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { createHash } from 'crypto';
import { Transaction } from 'bitcoinjs-lib';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	carrierOf,
	carrierSat,
	outputOfValue,
	PERMISSIVE
} from './helpers/asset-payments-chain';
import { expiryOf, outpointOf, pay } from './helpers/asset-payments-sponsor';
import { payInvoice } from './helpers/asset-payments-node';
import {
	children,
	pointOf,
	raiseLines,
	raiseWorld,
	selectDirect,
	stall,
	stalledClaim,
	type IRaiseWorld
} from './helpers/asset-payments-raise';
import {
	heldWorld,
	kept,
	member,
	prune,
	revokedOfS,
	status,
	type IHeldWorld
} from './helpers/asset-payments-held';
import { TestChain, TestChainBackend } from './helpers/auxiliary-chain';
import { chainWallet } from './helpers/auxiliary-fee-wallet';
import { COMMIT_ALL } from './helpers/channel-persistence';
import { sponsorFinalClaim } from '../../src/lightning/chain/final-output-claims';
import { ChannelManager } from '../../src/lightning/channel/channel-manager';
import { ChainActionType } from '../../src/lightning/chain/types';
import { getPublicKey } from '../../src/lightning/crypto/ecdh';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const sha = (text: string): Buffer =>
	createHash('sha256').update(text).digest();

/** Each side's fee bump selections' options, in call order. */
type Opts = [Record<string, unknown>[], Record<string, unknown>[]];

/** A world wrap recording each `selectFeeBumpInputs` call's options. */
function recording(opts: Opts): (p: Any, i: 0 | 1) => void {
	return (p: Any, i: 0 | 1): void => {
		const select = p.selectFeeBumpInputs.bind(p);
		p.selectFeeBumpInputs = (
			target: bigint,
			rate: number,
			o?: Record<string, unknown>
		): Promise<unknown> => {
			opts[i].push({ ...(o ?? {}) });
			return select(target, rate, o);
		};
	};
}

/** Side i's listed coin of `value` sat, as an outpoint. */
function coinOf(c: IRaiseWorld, i: 0 | 1, value: number): string {
	const u = c.wallet[i].coins().find((x) => x.value === value);
	if (!u) throw new Error('no coin of ' + value);
	return u.tx_hash + ':' + u.tx_pos;
}

/**
 * A provider over `chainWallet` (no node) with the 5,000 and 50,000 coins
 * kept and 100,000 free, each selection's options recorded.
 */
async function keptWallet(tag: string): Promise<{
	p: Any;
	coins: Record<number, Transaction>;
	opts: Record<string, unknown>[];
}> {
	const chain = new TestChain();
	const w = chainWallet(chain, tag);
	w.attach(new TestChainBackend(chain));
	const coins: Record<number, Transaction> = {};
	for (const v of [5_000, 50_000, 100_000]) coins[v] = w.fund(v);
	const p = w.provider() as Any;
	member<(rule: () => unknown) => void>(
		p,
		'keepSponsorCoins'
	)(() => ({
		held: new Set<string>(),
		spends: 2,
		coinSatoshis: 4_030n
	}));
	await p.prunePledges();
	expect([...member<Set<string>>(p, 'sponsorKept')].sort()).to.deep.equal(
		[`${coins[5_000].getId()}:0`, `${coins[50_000].getId()}:0`].sort()
	);
	const opts: Record<string, unknown>[] = [];
	const select = p.selectFeeBumpInputs.bind(p);
	p.selectFeeBumpInputs = (
		target: bigint,
		rate: number,
		o?: Record<string, unknown>
	): Promise<unknown> => {
		opts.push({ ...(o ?? {}) });
		return select(target, rate, o);
	};
	return { p, coins, opts };
}

/** A zero-fee second-level HTLC transaction with a stand-in witness. */
function zeroFeeHtlc(tag: string): Transaction {
	const tx = new Transaction();
	tx.version = 2;
	tx.addInput(sha('htlc ' + tag), 0, 1);
	tx.addOutput(Buffer.concat([Buffer.of(0, 32), sha('p2wsh ' + tag)]), 50_000);
	tx.setWitness(0, [
		Buffer.alloc(0),
		Buffer.concat([Buffer.alloc(71, 0xab), Buffer.from([0x83])]),
		Buffer.concat([Buffer.alloc(71, 0xcd), Buffer.from([0x83])]),
		Buffer.alloc(0),
		Buffer.from('5187', 'hex')
	]);
	return tx;
}

describe('Routed asset payments: the coins of the raises and the selections with no option (#2187 Step 6c3, section 8 with v1.1, G2, G3, O5 to O8)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-coin-order-2-');
	let c: IRaiseWorld | undefined;
	afterEach(() => {
		c?.close();
		c = undefined;
		s.release();
	});

	it("G2 (guard; control O2). kept coins present: a plain final channel's sponsored spend and the manager's fee bump take the largest free coin, no sponsorCoins", async () => {
		const a = await keptWallet('g2a');
		const records = new Map<string, Buffer>();
		const runtime = {
			storage: {
				finalSponsoredClaim: (
					_channel: string,
					key: string,
					raw?: string
				): Buffer | null => {
					if (raw && !records.has(key))
						records.set(key, Buffer.from(raw, 'hex'));
					return records.get(key) ?? null;
				}
			}
		} as Any;
		const spend = await sponsorFinalClaim(
			runtime,
			a.p,
			Buffer.alloc(32, 1),
			zeroFeeHtlc('g2a'),
			10
		);
		expect(spend.ins.slice(1).map(pointOf)).to.deep.equal([
			`${a.coins[100_000].getId()}:0`
		]);
		expect(a.opts).to.have.length(1);
		expect(a.opts.filter((o) => 'sponsorCoins' in o)).to.deep.equal([]);
		const b = await keptWallet('g2b');
		const p = (seed: string, i: number): Buffer =>
			getPublicKey(sha(`${seed}-${i}`));
		const cm = new ChannelManager({
			localBasepoints: {
				fundingPubkey: p('g2', 0),
				revocationBasepoint: p('g2', 1),
				paymentBasepoint: p('g2', 2),
				delayedPaymentBasepoint: p('g2', 3),
				htlcBasepoint: p('g2', 4),
				firstPerCommitmentPoint: Buffer.alloc(33)
			},
			localPerCommitmentSeed: sha('g2 seed'),
			localFundingPrivkey: sha('g2 funding'),
			persistence: COMMIT_ALL
		} as Any);
		cm.on('error', (): void => undefined);
		cm.setFundingProvider(b.p);
		const broadcasts: Buffer[] = [];
		cm.on('broadcast:tx', (tx: Buffer): void => {
			broadcasts.push(tx);
		});
		await (cm as Any)._handleFeeBumpAndBroadcast(Buffer.alloc(32, 1), {
			type: ChainActionType.FEE_BUMP_AND_BROADCAST,
			kind: 'htlc-fee-attach',
			tx: zeroFeeHtlc('g2b').toBuffer(),
			description: 'HTLC-timeout',
			feeratePerVbyte: 10
		});
		expect(broadcasts).to.have.length(1);
		expect(
			Transaction.fromBuffer(broadcasts[0]).ins.slice(1).map(pointOf)
		).to.deep.equal([`${b.coins[100_000].getId()}:0`]);
		expect(b.opts).to.have.length(1);
		expect(b.opts.filter((o) => 'sponsorCoins' in o)).to.deep.equal([]);
	});

	it("G3 (guard; control O2). the switch on, R's node with no channel of the profile: R's sponsored second-level spend passes no sponsorCoins and takes the largest free coin", async () => {
		const opts: Opts = [[], []];
		await withPaymentsSwitch(async () => {
			const w: IHeldWorld = await heldWorld(s, {
				generation: 6,
				coins: { R: [100_000, 50_000, 5_000] },
				wrap: recording(opts)
			});
			c = w;
			const R = w.R;
			const big = coinOf(w, R, 100_000);
			w.refuseFulfils(R);
			await pay(w, 0);
			(w.node(R) as Any).profileChannel = (): boolean => false;
			await prune(w, R);
			const parent = w.exit(R);
			const at = outpointOf(parent, outputOfValue(parent, carrierSat(0)));
			await w.mine(parent);
			const second = w.spends(R, at).slice(-1)[0];
			expect(second, 'the second-level spend').to.not.equal(undefined);
			expect(second.ins.slice(1).map(pointOf)).to.deep.equal([big]);
			expect(opts[R].length).to.be.at.least(1);
			expect(opts[R].filter((o) => 'sponsorCoins' in o)).to.deep.equal([]);
		});
	});

	it("O5. K2's world: child 1 [change, 6,000, 6,000] dropped with the claim; at h + 18 child 2 reuses child 1's coins through spentBy before the fresh coin it still needs", async () => {
		await withPaymentsSwitch(async () => {
			c = await raiseWorld(s, {
				generation: 5,
				coins: { R: [6_000, 6_000, 4_100] }
			});
			const R = c.R;
			const small = coinOf(c, R, 4_100);
			const { claim, h, change } = await stalledClaim(c);
			// 1.2: the smallest kept coin that pays alone.
			expect(pointOf(claim.ins[1])).to.equal(small);
			await stall(c, h + 6, { skip: true });
			// 1.5: the count falls one pass after child 0.
			await stall(c, h + 7);
			await stall(c, h + 12, { skip: true });
			const [, k1] = children(c, R, claim);
			expect(k1.ins).to.have.length(3);
			const six = pointOf(k1.ins[1]);
			const other = pointOf(k1.ins[2]);
			await selectDirect(c, R, 100_000n, 2_500, { confirmedOnly: true });
			const restored = c.restores[R].length;
			c.drop(R, k1.getId());
			c.drop(R, claim.getId());
			await (c.node(R) as Any)._chainBackend.broadcastTransaction(
				claim.toHex()
			);
			const sent = c.spends(R, change).length;
			await stall(c, h + 13);
			await stall(c, h + 14);
			// Child 1 is not sent again.
			expect(c.spends(R, change)).to.have.length(sent);
			const fresh = c.fund(R, 20_000);
			await stall(c, h + 18, { skip: true });
			const kids = children(c, R, claim);
			expect(kids).to.have.length(3);
			expect(kids[2].ins.map(pointOf)).to.deep.equal([
				`${claim.getId()}:1`,
				six,
				other,
				`${fresh.getId()}:0`
			]);
			const after = c.restores[R].slice(restored);
			for (const x of [six, other])
				expect(
					after.some(
						(r) => r.ok && r.inputs.includes(x) && !!r.spentBy?.length
					),
					x
				).to.equal(true);
		});
	});

	it("O6. child 0 [change, A] dropped, A's restore refused once: child 1 [change, B]; child 1 dropped, a free coin funded: at h + 18 child 2 still dust with B reuses A before any new coin", async () => {
		const refuse = new Set<string>();
		await withPaymentsSwitch(async () => {
			c = await raiseWorld(s, {
				generation: 6,
				coins: { R: [4_100, 6_000, 9_000] },
				wrap: (p: Any): void => {
					const restore = p.restoreFeeBumpInputs.bind(p);
					p.restoreFeeBumpInputs = async (
						inputs: { prevTx: Buffer; prevOutputIndex: number }[],
						o?: unknown
					): Promise<unknown> => {
						for (const x of inputs) {
							const point =
								Transaction.fromBuffer(x.prevTx).getId() +
								':' +
								x.prevOutputIndex;
							if (refuse.delete(point))
								throw new Error('test: the restore is refused once');
						}
						return restore(inputs, o);
					};
				}
			});
			const R = c.R;
			const A = coinOf(c, R, 6_000);
			const B = coinOf(c, R, 9_000);
			const small = coinOf(c, R, 4_100);
			const { claim, h } = await stalledClaim(c);
			const change = `${claim.getId()}:1`;
			expect(pointOf(claim.ins[1])).to.equal(small);
			await stall(c, h + 6, { skip: true });
			const [k0] = children(c, R, claim);
			expect(k0.ins.map(pointOf)).to.deep.equal([change, A]);
			c.drop(R, k0.getId());
			await stall(c, h + 7);
			refuse.add(A);
			await stall(c, h + 12, { skip: true });
			const k1 = children(c, R, claim)[1];
			expect(k1, 'child 1').to.not.equal(undefined);
			expect(k1.ins.map(pointOf)).to.deep.equal([change, B]);
			expect(refuse.size, 'A refused once').to.equal(0);
			c.drop(R, k1.getId());
			const restored = c.restores[R].length;
			const fresh = c.fund(R, 50_000);
			await stall(c, h + 18, { skip: true });
			const kids = children(c, R, claim);
			expect(kids).to.have.length(3);
			expect(kids[2].ins.map(pointOf)).to.deep.equal([change, B, A]);
			expect(kids[2].ins.map(pointOf)).to.not.include(`${fresh.getId()}:0`);
			expect(
				c.restores[R].slice(restored).some(
					(r) => r.ok && r.inputs.includes(A) && !!r.spentBy?.length
				)
			).to.equal(true);
		});
	});

	it("O6b (pin of the worker's mutant C-OLDER-ALWAYS). O6 with B 40,000: at h + 18 child 2 is not dust with B, so A is not reused", async () => {
		const refuse = new Set<string>();
		await withPaymentsSwitch(async () => {
			c = await raiseWorld(s, {
				generation: 6,
				coins: { R: [4_100, 6_000, 40_000] },
				wrap: (p: Any): void => {
					const restore = p.restoreFeeBumpInputs.bind(p);
					p.restoreFeeBumpInputs = async (
						inputs: { prevTx: Buffer; prevOutputIndex: number }[],
						o?: unknown
					): Promise<unknown> => {
						for (const x of inputs) {
							const point =
								Transaction.fromBuffer(x.prevTx).getId() +
								':' +
								x.prevOutputIndex;
							if (refuse.delete(point))
								throw new Error('test: the restore is refused once');
						}
						return restore(inputs, o);
					};
				}
			});
			const R = c.R;
			const A = coinOf(c, R, 6_000);
			const B = coinOf(c, R, 40_000);
			const small = coinOf(c, R, 4_100);
			const { claim, h } = await stalledClaim(c);
			const change = `${claim.getId()}:1`;
			expect(pointOf(claim.ins[1])).to.equal(small);
			await stall(c, h + 6, { skip: true });
			const [k0] = children(c, R, claim);
			expect(k0.ins.map(pointOf)).to.deep.equal([change, A]);
			c.drop(R, k0.getId());
			await stall(c, h + 7);
			refuse.add(A);
			await stall(c, h + 12, { skip: true });
			const k1 = children(c, R, claim)[1];
			expect(k1, 'child 1').to.not.equal(undefined);
			expect(k1.ins.map(pointOf)).to.deep.equal([change, B]);
			expect(refuse.size, 'A refused once').to.equal(0);
			c.drop(R, k1.getId());
			const restored = c.restores[R].length;
			c.fund(R, 50_000);
			await stall(c, h + 18, { skip: true });
			const kids = children(c, R, claim);
			expect(kids).to.have.length(3);
			// 1.4: the older children's coins only before a new coin, when dust.
			expect(kids[2].ins.map(pointOf)).to.deep.equal([change, B]);
			expect(
				c.restores[R].slice(restored).some((r) => r.inputs.includes(A))
			).to.equal(false);
		});
	});

	it("O7. a penalty of S's revoked commitment's HTLC output: its first raise recorded, R's needed reads 2", async () => {
		await withPaymentsSwitch(async () => {
			const w: IHeldWorld = await heldWorld(s, {
				generation: 5,
				coins: { R: [50_000] }
			});
			c = w;
			const R = w.R;
			await pay(w, 0, true);
			await pay(w, 1, true);
			const revoked = revokedOfS(w);
			const at = outpointOf(revoked, outputOfValue(revoked, carrierSat(0)));
			const h = await w.mine(revoked, PERMISSIVE);
			await stall(w, h + 1);
			const penalty = w.spends(R, at).slice(-1)[0];
			expect(penalty, 'the penalty').to.not.equal(undefined);
			expect(penalty.ins).to.have.length(2);
			await stall(w, h + 2);
			expect(status(w, R).needed, 'kept, not raised').to.equal(3);
			for (let x = h + 3; x <= h + 8 && !children(w, R, penalty).length; x++)
				await stall(w, x);
			expect(children(w, R, penalty), 'child 0').to.have.length(1);
			await stall(w, w.book.tip + 1);
			expect(status(w, R).needed, 'kept and raised').to.equal(2);
		});
	});

	it("O8. two of S's forwards' outs, four coins of 4,100 kept, none free: A's child 1 refused with the wallet's text and 'never', B's kept coins stay; B's claim takes its kept coin; funded 20,000, A's child 1 takes it", async () => {
		const opts: Opts = [[], []];
		await withPaymentsSwitch(async () => {
			const w: IHeldWorld = await heldWorld(s, {
				generation: 6,
				coins: { S: [4_100, 4_100, 4_100, 4_100] },
				wrap: recording(opts)
			});
			c = w;
			const S = w.S;
			const node = w.node(S) as Any;
			await pay(w, 0, true);
			await w.advanceTo(w.book.tip + 20);
			const inv = w.w.receiver.node.createInvoice({
				amountMsat: 5000n,
				description: 'coin order 1',
				hold: true
			});
			payInvoice(w.w, inv, { wireAmountMsat: carrierOf(1) });
			await w.w.settle();
			// Both of S's offered HTLCs are forwards' outs (6b2's C3 reads),
			// marked once offered.
			for (const n of [0, 1])
				node.forwardedHtlcs.set(w.w.p.id + ':offered-' + n, {
					inChannelId: Buffer.alloc(32),
					inHtlcId: BigInt(n)
				});
			const E0 = expiryOf(w, 0);
			const E1 = expiryOf(w, 1);
			expect(E1 - E0).to.be.at.least(20);
			await prune(w, S);
			// #2187 Step 6c4 (5.2): the ledger adds the anchor child's 2; once
			// R's commitment is mined the anchor counts 0.
			expect(status(w, S).needed, 'two forwards out').to.equal(6);
			const parent = w.exit(w.R);
			const atA = outpointOf(parent, outputOfValue(parent, carrierSat(0)));
			const atB = outpointOf(parent, outputOfValue(parent, carrierSat(1)));
			await w.mine(parent);
			await w.advanceTo(E0);
			const claimA = w.spends(S, atA).slice(-1)[0];
			expect(claimA, "A's claim at E0").to.not.equal(undefined);
			expect(claimA.ins).to.have.length(2);
			let k = children(w, S, claimA);
			for (let x = E0 + 1; x <= E0 + 6 && !k.length; x++) {
				await stall(w, x);
				k = children(w, S, claimA);
			}
			expect(k, 'child 0').to.have.length(1);
			// Child 0 takes a coin: the change alone does not pay it.
			expect(k[0].ins).to.have.length(2);
			const coinA = pointOf(claimA.ins[1]);
			const coin0 = pointOf(k[0].ins[1]);
			await stall(w, w.book.tip + 1);
			await prune(w, S);
			const keptForB = [...kept(w, S)].sort();
			expect(keptForB, "B's two kept coins").to.have.length(2);
			for (const x of keptForB) expect([coinA, coin0]).to.not.include(x);
			const lines = raiseLines(w, S).length;
			const picks = opts[S].length;
			for (let x = w.book.tip + 1; raiseLines(w, S).length === lines; x++) {
				if (x > E0 + 14) throw new Error('no raise of child 1 by E0 + 14');
				await stall(w, x);
				expect(children(w, S, claimA), 'no child 1').to.have.length(1);
			}
			const refused = raiseLines(w, S).slice(lines);
			expect(refused[0]).to.match(
				new RegExp(
					'^Asset HTLC claim raise waits: insufficient wallet funds for fee-bump: need \\d+ sats \\(amount \\+ fee\\), have 0 sats in spendable P2WPKH UTXOs \\(channel ' +
						w.w.p.id +
						', output ' +
						atA.txid +
						':' +
						atA.index +
						'\\)$'
				)
			);
			expect(opts[S].slice(picks).map((o) => o.sponsorCoins)).to.include(
				'never'
			);
			await prune(w, S);
			expect([...kept(w, S)].sort(), "B's kept coins stay").to.deep.equal(
				keptForB
			);
			await stall(w, E1, { skip: true });
			const claimB = w.spends(S, atB).slice(-1)[0];
			expect(claimB, "B's claim at E1").to.not.equal(undefined);
			expect(keptForB).to.include(pointOf(claimB.ins[1]));
			const fresh = w.fund(S, 20_000);
			for (
				let x = E1 + 1;
				x <= E1 + 4 && children(w, S, claimA).length < 2;
				x++
			)
				await stall(w, x);
			const kids = children(w, S, claimA);
			expect(kids, 'child 1').to.have.length(2);
			expect(kids[1].ins.map(pointOf)).to.include(`${fresh.getId()}:0`);
		});
	});
});
