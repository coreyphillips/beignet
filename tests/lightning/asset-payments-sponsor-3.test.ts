/**
 * #2187 Step 6b, contract section 12 with v1.1: the coin path's waits, its
 * retained selection, its one call at a time, its single signature and its
 * check (sections 2.3, 3 and 4), on the test chain
 * (helpers/asset-payments-sponsor.ts). R's decided HTLC 0 (1,000 sat) on
 * S's commitment, at the watcher's default 10 sat/vB.
 *
 * - W1: R with no fee wallet: nothing broadcast, one T1 line with T4 a
 *   block for 3 blocks, no `output-claim` record; an empty wallet: T1 with
 *   the wallet's refusal; a coin funded: claimed at the next block.
 * - W2 (as the review gives it): two 2,500 sat coins: both taken as inputs
 *   1 and 2, `feeInputs` names both, the payout taken.
 * - P1: the host answers null for 3 blocks: one selection call, one
 *   selection record, the coin frozen at each block and refused to a
 *   direct selection; the 4th block's payout spends it.
 * - C1: the host's first call held across 2 blocks: one host call, one
 *   selection; released, the payout taken.
 * - L1 (limit): the payout dropped from the mempool and the rate at 50
 *   sat/vB: the same payout broadcast again byte for byte, no second host
 *   call.
 * - S1: a host that changes output 1's value, input 1's sequence, output
 *   0's value or puts a witness on input 1: "Wallet returned an
 *   unauthorized asset HTLC transaction", nothing broadcast, the selection
 *   kept; `signSweep` on the transaction without the coin throws "Invalid
 *   Bitcoin asset HTLC payout template".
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
import { satPerVbyteToSatPerKw } from '../../src/lightning/chain/types';
import {
	INVALID_TEMPLATE,
	T1,
	T4,
	UNAUTHORIZED,
	outpointOf,
	pay,
	sponsorWorld,
	type IOutpoint,
	type ISponsorWorld,
	type ISponsorWorldOptions
} from './helpers/asset-payments-sponsor';

interface IClaimWorld {
	c: ISponsorWorld;
	parent: Transaction;
	at: IOutpoint;
}

/** R's decided HTLC 0 on S's commitment, not yet mined. */
async function world(
	s: ReturnType<typeof scratch>,
	o: Omit<ISponsorWorldOptions, 'generation'>
): Promise<IClaimWorld> {
	const c = await sponsorWorld(s, { generation: 5, ...o });
	c.refuseFulfils(c.R);
	await pay(c, 0);
	const parent = c.exit(c.S);
	return {
		c,
		parent,
		at: outpointOf(parent, outputOfValue(parent, carrierSat(0)))
	};
}

const suffix = (x: IClaimWorld): string =>
	` (channel ${x.c.w.p.id}, output ${x.at.txid}:${x.at.index})`;

describe('Routed asset payments: the coin path waits, keeps its selection, runs once at a time and signs once (#2187 Step 6b, section 12 with v1.1, W1, W2, P1, C1, L1, S1)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-sponsor-3-');
	let c: ISponsorWorld | undefined;
	afterEach(() => {
		c?.close();
		c = undefined;
		s.release();
	});

	it('W1. no fee wallet: one T1 line with T4 a block for 3 blocks, nothing broadcast, no record; an empty wallet: the refusal; a coin funded: claimed at the next block', async () => {
		await withPaymentsSwitch(async () => {
			const x = await world(s, { noWallet: 'R' });
			c = x.c;
			const R = c.R;
			const h = await c.mine(x.parent);
			expect(c.waits(R)).to.deep.equal([T1 + T4 + suffix(x)]);
			await c.advanceTo(h + 1);
			await c.advanceTo(h + 2);
			expect(c.waits(R)).to.deep.equal(Array(3).fill(T1 + T4 + suffix(x)));
			expect(c.spends(R, x.at)).to.deep.equal([]);
			expect(c.records(R)).to.deep.equal([]);
			c.giveWallet(R, true);
			await c.advanceTo(h + 3);
			const last = c.waits(R).slice(3);
			expect(last).to.have.length(1);
			expect(last[0].startsWith(T1)).to.equal(true);
			expect(last[0].endsWith(suffix(x))).to.equal(true);
			expect(last[0]).to.not.include(T4);
			expect(c.records(R)).to.deep.equal([]);
			c.fund(R, 50_000);
			await c.advanceTo(h + 4);
			expect(c.waits(R)).to.have.length(4);
			const sent = c.spends(R, x.at);
			expect(sent).to.have.length.at.least(1);
			expect(sent[sent.length - 1].ins).to.have.length(2);
			await c.mineSpend(R, x.at);
		});
	});

	it('W2 (as the review gives it). two 2,500 sat coins: both taken as inputs 1 and 2, feeInputs names both, the payout taken', async () => {
		await withPaymentsSwitch(async () => {
			const x = await world(s, { coins: { R: [2_500, 2_500] } });
			c = x.c;
			const R = c.R;
			const h = await c.mine(x.parent);
			await c.advanceTo(h + 1);
			expect(c.waits(R)).to.deep.equal([]);
			const sent = c.spends(R, x.at);
			expect(sent).to.have.length.at.least(1);
			const payout = sent[sent.length - 1];
			expect([payout.ins.length, payout.outs.length]).to.deep.equal([3, 2]);
			expect(c.host[R].contexts[0].feeInputs).to.have.length(2);
			await c.mineSpend(R, x.at);
			expect(c.wallet[R].coins().map((y) => y.tx_hash)).to.deep.equal([
				payout.getId()
			]);
		});
	});

	it('P1. the host answers null for 3 blocks: one selection, the coin frozen and refused to a direct selection at each block; the 4th block spends it', async () => {
		await withPaymentsSwitch(async () => {
			const x = await world(s, { coins: { R: [50_000] } });
			c = x.c;
			const R = c.R;
			c.host[R].nullFor = 3;
			const coin = c.wallet[R].coins()[0];
			const h = await c.mine(x.parent);
			for (const n of [0, 1, 2]) {
				if (n) await c.advanceTo(h + n);
				expect(c.selects[R], 'block ' + n).to.have.length(1);
				expect(c.selections(R)).to.have.length(1);
				expect(
					c.frozen(R, { txid: coin.tx_hash, index: coin.tx_pos })
				).to.equal(true);
				const direct = await c.wallet[R].provider()
					.selectFeeBumpInputs(1_000n, satPerVbyteToSatPerKw(10), {
						confirmedOnly: true
					})
					.then(
						() => 'given',
						() => 'refused'
					);
				expect(direct).to.equal('refused');
				expect(c.spends(R, x.at)).to.deep.equal([]);
			}
			await c.advanceTo(h + 3);
			expect(c.host[R].contexts).to.have.length(4);
			expect(new Set(c.host[R].contexts.map((y) => y.hex)).size).to.equal(1);
			const sent = c.spends(R, x.at);
			expect(sent).to.have.length.at.least(1);
			expect(
				Buffer.from(sent[sent.length - 1].ins[1].hash)
					.reverse()
					.toString('hex')
			).to.equal(coin.tx_hash);
			await c.mineSpend(R, x.at);
		});
	});

	it("C1. the host's first call held across 2 blocks: one host call, one selection; released, the payout taken", async () => {
		await withPaymentsSwitch(async () => {
			const x = await world(s, { coins: { R: [50_000] } });
			c = x.c;
			const R = c.R;
			const release = c.host[R].hold();
			const h = await c.mine(x.parent);
			await c.advanceTo(h + 1);
			await c.advanceTo(h + 2);
			expect(c.host[R].contexts).to.have.length(1);
			expect(c.selects[R]).to.have.length(1);
			expect(c.spends(R, x.at)).to.deep.equal([]);
			release();
			await c.w.settle();
			await c.advanceTo(h + 3);
			expect(c.selects[R]).to.have.length(1);
			const sent = c.spends(R, x.at);
			expect(sent).to.have.length.at.least(1);
			await c.mineSpend(R, x.at);
		});
	});

	it('L1 (limit). the payout dropped from the mempool and the rate at 50 sat/vB: the same payout again byte for byte, no second host call', async () => {
		await withPaymentsSwitch(async () => {
			const x = await world(s, { coins: { R: [50_000] } });
			c = x.c;
			const R = c.R;
			const h = await c.mine(x.parent);
			const first = c.spends(R, x.at);
			expect(first).to.have.length(1);
			c.drop(R, first[0].getId());
			c.rate[R] = 50;
			await c.advanceTo(h + 1);
			const again = c.spends(R, x.at);
			expect(again.map((t) => t.toHex())).to.deep.equal([
				first[0].toHex(),
				first[0].toHex()
			]);
			expect(c.host[R].contexts).to.have.length(1);
			expect(c.selects[R]).to.have.length(1);
		});
	});

	it("S1. a host that changes output 1, input 1, output 0 or input 1's witness: unauthorized, nothing broadcast, the selection kept; signSweep on the transaction without the coin throws", async () => {
		await withPaymentsSwitch(async () => {
			const x = await world(s, { coins: { R: [50_000] } });
			c = x.c;
			const R = c.R;
			const host = c.host[R];
			const thrown: string[] = [];
			host.onContext = (ctx): void => {
				const bare = Transaction.fromBuffer(
					(ctx.transaction as Transaction).toBuffer()
				);
				bare.ins.splice(1);
				bare.outs.splice(1);
				bare.outs[0].script = Buffer.concat([
					Buffer.of(0x51, 32),
					Buffer.alloc(32, 7)
				]);
				try {
					ctx.signSweep(bare);
					thrown.push('signed');
				} catch (e) {
					thrown.push((e as Error).message);
				}
			};
			const mutations: ((tx: Transaction) => void)[] = [
				(tx): void => {
					tx.outs[1].value -= 1;
				},
				(tx): void => {
					tx.ins[1].sequence = 0xffffffff;
				},
				(tx): void => {
					tx.outs[0].value -= 1;
				},
				(tx): void => {
					tx.setWitness(1, [Buffer.alloc(72), Buffer.alloc(33, 2)]);
				}
			];
			let h = 0;
			for (const [n, mutate] of mutations.entries()) {
				host.kept.clear();
				host.mutate = mutate;
				const before = c.w.nodeErrors[R].length;
				if (n === 0) h = await c.mine(x.parent);
				else await c.advanceTo(h + n);
				expect(
					c.w.nodeErrors[R].slice(before).filter((m) =>
						m.includes(UNAUTHORIZED)
					),
					'mutation ' + n
				).to.have.length(1);
				expect(c.spends(R, x.at)).to.deep.equal([]);
				expect(c.selections(R)).to.have.length(1);
				expect(c.selects[R]).to.have.length(1);
			}
			expect(thrown[0]).to.equal(INVALID_TEMPLATE);
		});
	});
});
