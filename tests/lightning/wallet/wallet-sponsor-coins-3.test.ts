/**
 * #2187 Step 6c3, contract section 8 with v1.1: the provider's coin order
 * for `sponsorCoins` (1.1, 1.2) and its restore by name of a held coin
 * (1.4 with v1.1 SHOULD-1, MUST-1), through the real
 * `WalletFundingProvider` over `chainWallet` (no node), at 10 sat/vB
 * (2,500 sat/kW): a target of 2,000 sat with one input and change needs
 * 3,284 sat.
 *
 * - GW (guard, green at base; control W1): no option: the free coins
 *   largest first, then the kept ones largest first.
 * - W1: 'first', kept 5,000 and 50,000, free 100,000: 5,000 alone.
 * - W2: 'first', kept 3,000 (below 3,284) and 50,000: 50,000.
 * - W3 (guard, green at base; control W1): 'first', kept 1,500 and 1,500,
 *   free 100,000 (two kept coins do not pay together either): as without,
 *   100,000. From #2187 Step 6c4 (v1.1 item 4) kept 3,000 and 3,000, which
 *   pay together though neither pays alone: the two kept coins.
 * - W4: 'never', kept 5,000 and 50,000, free 2,000: the wallet's refusal,
 *   have 2000 sats.
 * - W5: 'first' with `excludeTxids` naming the 5,000 coin: 50,000.
 * - W6 (v1.1 SHOULD-1): `restoreFeeBumpInputs` with `spentBy` restores a
 *   listed coin that is the provider's owned pledge held by the rule, no
 *   named transaction spending it; with the server's lookup failing once,
 *   still restored.
 * - W7 (guard, green at base; control W6): that coin spent by a
 *   transaction the wallet did not name (unlisted, still held and
 *   frozen): refused; a listed coin that is no owned pledge: refused.
 * - W8 (v1.1 SHOULD-6, MUST-1's premise): a selected coin the rule does
 *   not hold: refused by the `spentBy` form; held, restored.
 * - W9 (pin of the worker's mutant W-REUSED, v1.1 NIT-1): 'first' with
 *   `replacementInputs` selects as without it: the reused 5,000 coin and
 *   the free 100,000, not the kept 4,100 coin alone.
 * - W10 (the diff review's NOTE-3): W6's held coin, unfrozen and frozen
 *   again by the user under a tag of their own: the `spentBy` form refuses
 *   it, as the base's owned-pledge restore does, and it stays frozen under
 *   the user's tag.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { createHash } from 'crypto';
import { Transaction } from 'bitcoinjs-lib';
import { TestChain, TestChainBackend } from '../helpers/auxiliary-chain';
import {
	chainWallet,
	type IChainWallet
} from '../helpers/auxiliary-fee-wallet';
import { member } from '../helpers/asset-payments-held';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const key = (t: Transaction, n = 0): string => `${t.getId()}:${n}`;
const RATE = 2_500;
const NOT_OWNED = 'Replacement fee input is not an owned pledge';

interface IRule {
	held: Set<string>;
	spends: number;
	coinSatoshis: bigint;
}

interface IWorld {
	chain: TestChain;
	w: IChainWallet;
	p: Any;
	/** The coins by value; a repeated value keeps the last. */
	coins: Record<number, Transaction>;
	all: Transaction[];
}

function world(tag: string, values: number[]): IWorld {
	const chain = new TestChain();
	const w = chainWallet(chain, tag);
	w.attach(new TestChainBackend(chain));
	const coins: Record<number, Transaction> = {};
	const all: Transaction[] = [];
	for (const v of values) all.push((coins[v] = w.fund(v)));
	return { chain, w, p: w.provider(), coins, all };
}

const give = (p: Any, r: () => IRule | undefined): void =>
	member<(rule: () => IRule | undefined) => void>(p, 'keepSponsorCoins')(r);

/** A rule keeping `spends` coins of at least `coin` sat, holding `held`. */
async function keep(
	x: IWorld,
	spends: number,
	coin: number,
	held: Set<string> = new Set()
): Promise<void> {
	give(x.p, () => ({ held, spends, coinSatoshis: BigInt(coin) }));
	await x.p.prunePledges();
}

const keptOf = (x: IWorld): string[] =>
	[...member<Set<string>>(x.p, 'sponsorKept')].sort();

/** A fee bump's selection, its pledges released: the outpoints it took, or its refusal. */
async function took(x: IWorld, target: bigint, opts: Any): Promise<string[]> {
	return x.p.selectFeeBumpInputs(target, RATE, opts).then(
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

/** A fee bump's selection kept pledged: its one outpoint. */
async function pledged(x: IWorld, target: bigint): Promise<Transaction> {
	const v = await x.p.selectFeeBumpInputs(target, RATE, {
		confirmedOnly: true
	});
	expect(v.inputs).to.have.length(1);
	const txid = Transaction.fromBuffer(v.inputs[0].prevTx).getId();
	return x.all.find((t) => t.getId() === txid)!;
}

const spec = (t: Transaction): Any => [
	{ prevTx: t.toBuffer(), prevOutputIndex: 0, sequence: 0xfffffffd }
];
const NAMED = createHash('sha256').update('a transaction named').digest('hex');

async function restore(x: IWorld, t: Transaction): Promise<string> {
	return x.p.restoreFeeBumpInputs(spec(t), { spentBy: [NAMED] }).then(
		(v: Any[]): string => 'restored ' + v.length,
		(e: Error): string => 'refused: ' + e.message
	);
}

describe('Routed asset payments: the coin order and the restore of a held coin (#2187 Step 6c3, section 8 with v1.1, GW, W1 to W10)', function () {
	this.timeout(60000);

	it('GW (guard; control W1). no option: the free coins largest first, then the kept ones largest first', async () => {
		const x = world('gw', [5_000, 50_000, 60_000, 100_000]);
		await keep(x, 2, 4_030);
		expect(keptOf(x)).to.deep.equal(
			[key(x.coins[5_000]), key(x.coins[50_000])].sort()
		);
		expect(await took(x, 208_000n, { confirmedOnly: true })).to.deep.equal([
			key(x.coins[100_000]),
			key(x.coins[60_000]),
			key(x.coins[50_000]),
			key(x.coins[5_000])
		]);
		expect(await took(x, 2_000n, { confirmedOnly: true })).to.deep.equal([
			key(x.coins[100_000])
		]);
	});

	it("W1. 'first', kept 5,000 and 50,000, free 100,000: the 5,000 coin alone", async () => {
		const x = world('w1', [5_000, 50_000, 100_000]);
		await keep(x, 2, 4_030);
		expect(keptOf(x)).to.deep.equal(
			[key(x.coins[5_000]), key(x.coins[50_000])].sort()
		);
		expect(
			await took(x, 2_000n, { confirmedOnly: true, sponsorCoins: 'first' })
		).to.deep.equal([key(x.coins[5_000])]);
	});

	it("W2. 'first', kept 3,000 (below 3,284) and 50,000, free 100,000: the 50,000 coin", async () => {
		const x = world('w2', [3_000, 50_000, 100_000]);
		await keep(x, 2, 3_000);
		expect(keptOf(x)).to.deep.equal(
			[key(x.coins[3_000]), key(x.coins[50_000])].sort()
		);
		expect(
			await took(x, 2_000n, { confirmedOnly: true, sponsorCoins: 'first' })
		).to.deep.equal([key(x.coins[50_000])]);
	});

	it("W3 (guard; control W1). 'first', kept 1,500 and 1,500, free 100,000: as without, the 100,000 coin; kept 3,000 and 3,000 (Step 6c4): the two together", async () => {
		const x = world('w3', [1_500, 1_500, 100_000]);
		await keep(x, 2, 1_500);
		expect(keptOf(x)).to.have.length(2);
		expect(
			await took(x, 2_000n, { confirmedOnly: true, sponsorCoins: 'first' })
		).to.deep.equal([key(x.coins[100_000])]);
		// #2187 Step 6c4 (v1.1 item 4): no kept coin pays alone (3,284), two
		// pay together (3,964): the two kept coins, not the free one.
		const y = world('w3 together', [3_000, 3_000, 100_000]);
		await keep(y, 2, 3_000);
		const keptY = keptOf(y);
		expect(keptY).to.have.length(2);
		expect(
			(
				await took(y, 2_000n, { confirmedOnly: true, sponsorCoins: 'first' })
			).sort()
		).to.deep.equal(keptY);
	});

	it("W4. 'never', kept 5,000 and 50,000, free 2,000: the wallet's refusal, have 2000 sats", async () => {
		const x = world('w4', [2_000, 5_000, 50_000]);
		await keep(x, 2, 4_030);
		expect(keptOf(x)).to.deep.equal(
			[key(x.coins[5_000]), key(x.coins[50_000])].sort()
		);
		const got = await took(x, 2_000n, {
			confirmedOnly: true,
			sponsorCoins: 'never'
		});
		expect(got).to.have.length(1);
		expect(got[0]).to.match(
			/^refused: insufficient wallet funds for fee-bump: need \d+ sats \(amount \+ fee\), have 2000 sats in spendable P2WPKH UTXOs$/
		);
		// Without it the kept coins are taken, as at the base.
		expect(await took(x, 2_000n, { confirmedOnly: true })).to.deep.equal([
			key(x.coins[2_000]),
			key(x.coins[50_000])
		]);
	});

	it("W5. 'first' with the 5,000 coin's transaction excluded: the next kept coin, 50,000", async () => {
		const x = world('w5', [5_000, 50_000, 100_000]);
		await keep(x, 2, 4_030);
		expect(
			await took(x, 2_000n, {
				confirmedOnly: true,
				sponsorCoins: 'first',
				excludeTxids: [x.coins[5_000].getId()]
			})
		).to.deep.equal([key(x.coins[50_000])]);
	});

	it("W6 (v1.1 SHOULD-1). the spentBy form restores a listed owned pledge the rule holds, no named transaction spending it; the server's lookup failing once, still restored", async () => {
		const x = world('w6', [5_000, 100_000]);
		const coin = await pledged(x, 2_000n);
		expect(coin.getId()).to.equal(x.coins[100_000].getId());
		await keep(x, 0, 4_030, new Set([key(coin)]));
		expect(x.w.wallet.isUtxoFrozen!(coin.getId(), 0)).to.equal(true);
		expect(await restore(x, coin)).to.equal('restored 1');
		const electrum = x.w.wallet.electrum as Any;
		const lookup = electrum.getTransactions.bind(electrum);
		let fail = 1;
		electrum.getTransactions = async (a: Any): Promise<Any> => {
			if (fail-- > 0)
				return {
					isErr: (): boolean => true,
					isOk: (): boolean => false,
					error: { message: 'test: no lookup' }
				};
			return lookup(a);
		};
		expect(await restore(x, coin)).to.equal('restored 1');
		// Still pledged and frozen: nothing released.
		expect(x.w.wallet.isUtxoFrozen!(coin.getId(), 0)).to.equal(true);
	});

	it('W7 (guard; control W6). the held coin spent by a transaction the wallet did not name: refused; a listed coin that is no owned pledge: refused', async () => {
		const x = world('w7', [5_000, 100_000]);
		const coin = await pledged(x, 2_000n);
		await keep(x, 0, 4_030, new Set([key(coin)]));
		const other = new Transaction();
		other.version = 2;
		other.addInput(coin.getHash(), 0);
		other.addOutput(Buffer.from('0014' + 'ae'.repeat(20), 'hex'), 90_000);
		x.chain.mine(other, () => undefined);
		expect(x.w.coins().some((u) => u.tx_hash === coin.getId())).to.equal(false);
		expect(x.w.wallet.isUtxoFrozen!(coin.getId(), 0)).to.equal(true);
		expect(await restore(x, coin)).to.equal('refused: ' + NOT_OWNED);
		expect(await restore(x, x.coins[5_000])).to.equal('refused: ' + NOT_OWNED);
	});

	it("W8 (v1.1 SHOULD-6). a fee bump's selected coin the rule does not hold: refused by the spentBy form; held, restored", async () => {
		const x = world('w8', [5_000, 100_000]);
		const coin = await pledged(x, 2_000n);
		await keep(x, 0, 4_030);
		expect(await restore(x, coin)).to.equal('refused: ' + NOT_OWNED);
		await keep(x, 0, 4_030, new Set([key(coin)]));
		expect(await restore(x, coin)).to.equal('restored 1');
	});

	it("W9 (NIT-1). 'first' with replacementInputs selects as without it: the reused coin alone, not a kept coin", async () => {
		const x = world('w9', [5_000, 4_100, 50_000, 100_000]);
		const reused = await pledged(x, 1_000n);
		expect(reused.getId()).to.equal(x.coins[100_000].getId());
		await keep(x, 2, 4_030);
		expect(keptOf(x)).to.deep.equal(
			[key(x.coins[4_100]), key(x.coins[5_000])].sort()
		);
		// The reused coin keeps its pledge between the two selections.
		const pick = async (o: Any): Promise<string[]> => {
			const v = await x.p.selectFeeBumpInputs(1_000n, RATE, {
				confirmedOnly: true,
				replacementInputs: [
					{ txid: reused.getId(), vout: 0, sequence: 0xfffffffd }
				],
				...o
			});
			const got = (v.inputs as Any[]).map(
				(i: Any): string =>
					`${Transaction.fromBuffer(i.prevTx).getId()}:${i.prevOutputIndex}`
			);
			await x.p.releaseInputPledges(
				got
					.filter((g): boolean => g !== key(reused))
					.map((g): Any => ({ txid: g.split(':')[0], vout: 0 }))
			);
			return got;
		};
		expect(await pick({})).to.deep.equal([key(reused)]);
		expect(await pick({ sponsorCoins: 'first' })).to.deep.equal([key(reused)]);
	});

	it("W10 (NOTE-3). a held coin the user froze again under a tag of their own: refused by the spentBy form, still frozen under the user's tag", async () => {
		const x = world('w10', [5_000, 100_000]);
		const coin = await pledged(x, 2_000n);
		await keep(x, 0, 4_030, new Set([key(coin)]));
		expect(await restore(x, coin)).to.equal('restored 1');
		const w = x.w.wallet as Any;
		const tag = (
			w.listFrozenUtxos() as { tx_hash: string; freezeTag?: string }[]
		).find((f) => f.tx_hash === coin.getId())!.freezeTag;
		await w.unfreezeUtxoIfTagged({ txid: coin.getId(), index: 0, tag });
		await w.freezeUtxoIfUnfrozen({
			txid: coin.getId(),
			index: 0,
			tag: 'the user'
		});
		expect(await restore(x, coin)).to.equal('refused: ' + NOT_OWNED);
		expect(x.w.wallet.isUtxoFrozen!(coin.getId(), 0)).to.equal(true);
		expect(
			(w.listFrozenUtxos() as { tx_hash: string; freezeTag?: string }[]).find(
				(f) => f.tx_hash === coin.getId()
			)?.freezeTag
		).to.equal('the user');
	});
});
