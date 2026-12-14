/**
 * #2187 Step 6c4, contract v1.1 item 4 (the owner's extended `'first'`)
 * and MUST-2's pin: the provider's coin order through the real
 * `WalletFundingProvider` over `chainWallet` (no node), at 10 sat/vB
 * (2,500 sat/kW) unless named. The ask of 3,202 sat is child 0's of a
 * commitment of one HTLC (283 vB, fee 288) with the anchor alone: one
 * input and change need 4,486 sat, two 5,166.
 *
 * - W11: kept 4,030 x 4 and a free 100,000, 'first': no kept coin pays
 *   alone, two do: the two smallest kept coins (by outpoint among equals);
 *   the 100,000 coin stays free.
 * - W11b: kept 3,000, 4,030, 4,030 and 9,000 and a free 100,000, an ask of
 *   8,000 (9,284 alone, 9,964 for two): no single coin pays, the 9,000 and
 *   a 4,030 do: the fewest (2), the first consecutive pair that pays (the
 *   later 4,030 by outpoint, and the 9,000).
 * - W11c (guard, green at base; control W11): W11's world with 'never' and
 *   with no option: the 100,000 coin, as at the base.
 * - P1b (v1.1 MUST-2, the R1-shaped pin): at 51 sat/vB a commitment of 6
 *   HTLCs (498 vB, fee 504): `assetAnchorCoins(6, 51)` coins of the size,
 *   all kept, are what the real selection takes for child 0's ask (29,613
 *   sat), and one kept coin fewer is refused.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { TestChain, TestChainBackend } from '../helpers/auxiliary-chain';
import {
	chainWallet,
	type IChainWallet
} from '../helpers/auxiliary-fee-wallet';
import { claimsExport, member } from '../helpers/asset-payments-held';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const key = (t: Transaction, n = 0): string => `${t.getId()}:${n}`;
const RATE = 2_500;
const ASK = 3_202n;

interface IWorld {
	w: IChainWallet;
	p: Any;
	all: Transaction[];
}

function world(tag: string, values: number[]): IWorld {
	const chain = new TestChain();
	const w = chainWallet(chain, tag);
	w.attach(new TestChainBackend(chain));
	const all = values.map((v) => w.fund(v));
	return { w, p: w.provider(), all };
}

/** A rule keeping `spends` coins of at least `coin` sat, holding none. */
async function keep(x: IWorld, spends: number, coin: number): Promise<void> {
	member<(rule: () => unknown) => void>(
		x.p,
		'keepSponsorCoins'
	)(() => ({
		held: new Set<string>(),
		spends,
		coinSatoshis: BigInt(coin)
	}));
	await x.p.prunePledges();
}

const keptOf = (x: IWorld): string[] =>
	[...member<Set<string>>(x.p, 'sponsorKept')].sort();

/** A fee bump's selection, its pledges released: the outpoints it took, or its refusal. */
async function took(
	x: IWorld,
	target: bigint,
	opts: Any,
	rate = RATE
): Promise<string[]> {
	return x.p.selectFeeBumpInputs(target, rate, opts).then(
		async (v: Any): Promise<string[]> => {
			const pts = (v.inputs ?? []).map((i: Any) => ({
				txid: Transaction.fromBuffer(i.prevTx).getId(),
				vout: i.prevOutputIndex
			}));
			await x.p.releaseInputPledges(pts);
			return pts.map((q: Any) => `${q.txid}:${q.vout}`);
		},
		(e: Error): string[] => ['refused: ' + e.message]
	);
}

describe("Fee wallet: the owner's extended coin order and the anchor count's pin (#2187 Step 6c4, v1.1 item 4 and MUST-2, W11 to W11c, P1b)", function () {
	this.timeout(30_000);

	it('W11. kept 4,030 x 4 and a free 100,000: the two smallest kept coins, the 100,000 free', async () => {
		const x = world('w11', [4_030, 4_030, 4_030, 4_030, 100_000]);
		await keep(x, 4, 4_030);
		const kept = x.all
			.slice(0, 4)
			.map((t) => key(t))
			.sort();
		expect(keptOf(x)).to.deep.equal(kept);
		const got = await took(x, ASK, {
			confirmedOnly: true,
			sponsorCoins: 'first'
		});
		expect([...got].sort()).to.deep.equal(kept.slice(0, 2));
		expect(got).to.not.include(key(x.all[4]));
	});

	it('W11b. kept 3,000, 4,030, 4,030 and 9,000: the fewest (2), the first consecutive pair that pays', async () => {
		const x = world('w11b', [3_000, 4_030, 4_030, 9_000, 100_000]);
		await keep(x, 4, 3_000);
		expect(keptOf(x)).to.deep.equal(
			x.all
				.slice(0, 4)
				.map((t) => key(t))
				.sort()
		);
		const fours = [key(x.all[1]), key(x.all[2])].sort();
		const got = await took(x, 8_000n, {
			confirmedOnly: true,
			sponsorCoins: 'first'
		});
		expect([...got].sort()).to.deep.equal([fours[1], key(x.all[3])].sort());
	});

	it('W11c (guard, green at base; control W11). W11\'s world with "never" and with no option: the 100,000 coin, as at the base', async () => {
		const x = world('w11c', [4_030, 4_030, 4_030, 4_030, 100_000]);
		await keep(x, 4, 4_030);
		expect(
			await took(x, ASK, { confirmedOnly: true, sponsorCoins: 'never' })
		).to.deep.equal([key(x.all[4])]);
		expect(await took(x, ASK, { confirmedOnly: true })).to.deep.equal([
			key(x.all[4])
		]);
		expect(await took(x, ASK, undefined)).to.deep.equal([key(x.all[4])]);
	});

	it("P1b (v1.1 MUST-2). at (6, 51) the count's coins are what the real selection takes for child 0, one fewer is refused", async () => {
		const rate = 51;
		const coin = Math.ceil(370 * rate) + 330;
		const C = 240 + 43 * 6;
		const F = Math.ceil(1.012 * C);
		const fee = (vsize: number): number =>
			Math.max(Math.ceil(rate * (C + vsize)) - F, vsize);
		const ask = Math.max(1, -(330 - fee(99)));
		expect(ask).to.equal(29_613);
		const n = claimsExport<(h: number, r: number) => number>(
			'assetAnchorCoins'
		)(6, rate);
		expect(n).to.equal(3);
		const kw = Math.ceil((rate * 1000) / 4);
		const x = world('p1b', [coin, coin + 1, coin + 2].slice(0, n));
		await keep(x, n, coin);
		expect(keptOf(x)).to.have.length(n);
		const got = await took(
			x,
			BigInt(ask),
			{ confirmedOnly: true, sponsorCoins: 'first' },
			kw
		);
		expect([...got].sort()).to.deep.equal(x.all.map((t) => key(t)).sort());
		// The child of the n coins pays and keeps its change.
		const value = n * coin + 3 + 330 - fee(99 + 68 * n);
		expect(value).to.be.at.least(294);
		const y = world('p1b-short', [coin, coin + 1, coin + 2].slice(0, n - 1));
		await keep(y, n - 1, coin);
		const short = await took(
			y,
			BigInt(ask),
			{ confirmedOnly: true, sponsorCoins: 'first' },
			kw
		);
		expect(short[0]).to.match(
			/^refused: insufficient wallet funds for fee-bump/
		);
	});
});
