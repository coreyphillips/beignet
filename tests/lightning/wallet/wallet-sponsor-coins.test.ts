/**
 * #2187 Step 6c1, contract section 10 with v1.1 (MUST-3, MUST-6, SHOULD-1,
 * SHOULD-2, SHOULD-6, NIT-7): the wallet funding provider's sponsor rule,
 * the kept coins and the held coins, through the real
 * `WalletFundingProvider` over `chainWallet` (no node). The rule is given
 * through `keepSponsorCoins`, and every read is a prune.
 *
 * - W1: rule spends 2, coin 3,330; coins 2,000, 4,000, 5,000, 60,000, an
 *   unconfirmed 7,000, a P2TR 3,400 and a user-frozen 3,500: kept 4,000
 *   and 5,000 at the first prune, frozen; `sponsorCoinsReady(3,330)` 3.
 * - W2: coins 2,000, 4,000, 5,000 and 60,000 (probe 6c-1's), the same
 *   rule: `selectSpliceInputs(62,000)` throws T1 with need 65,170 and free
 *   62,000; `selectSpliceInputs(50,000)` takes 60,000; `quoteDualFundingMax`
 *   spendable 62,000.
 * - W3: W2 with the 60,000 coin pledged elsewhere: a fee bump takes the
 *   free 2,000 first, then the kept 5,000 (the selection's own order,
 *   SHOULD-2); the next prune keeps 4,000 only.
 * - W4: spends 2 to 1: 5,000 released, 4,000 kept; to 0: both released;
 *   another selection's pledge untouched.
 * - W5: held X spent by T in the mempool; 61 minutes, a prune: X pledged
 *   and frozen; T dropped: X frozen and refused to a selection;
 *   `releaseInputPledges([X])` a no-op.
 * - W6: W5 then a new provider over the wallet: the first prune keeps X;
 *   the claim's restore of X succeeds.
 * - W7: X leaves `held`: released at the next read; another selection's
 *   10-minute pledge untouched.
 * - W8 (guard, green at base): no rule, and a rule answering undefined
 *   (where the provider takes one): W2's selections and expiry exactly as
 *   at base. Control: W2 and W4 with a rule that answers.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import * as bitcoin from 'bitcoinjs-lib';
import { Transaction } from 'bitcoinjs-lib';
import { TestChain, TestChainBackend } from '../helpers/auxiliary-chain';
import {
	chainWallet,
	type IChainWallet
} from '../helpers/auxiliary-fee-wallet';
import { member, unconfirmed } from '../helpers/asset-payments-held';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const RBF = 0xfffffffd;
const key = (t: Transaction, n = 0): string => `${t.getId()}:${n}`;

interface IRule {
	held: Set<string>;
	spends: number;
	coinSatoshis: bigint;
}

interface IWorld {
	chain: TestChain;
	backend: TestChainBackend;
	w: IChainWallet;
	p: Any;
	coins: Record<string, Transaction>;
}

/** A wallet with `values` as confirmed coins, keyed by value. */
function world(tag: string, values: number[]): IWorld {
	const chain = new TestChain();
	const backend = new TestChainBackend(chain);
	const w = chainWallet(chain, tag);
	w.attach(backend);
	const coins: Record<string, Transaction> = {};
	for (const v of values) coins[v] = w.fund(v);
	return { chain, backend, w, p: w.provider(), coins };
}

/** Give provider `p` a rule that answers `r` (read live). */
const give = (p: Any, r: () => IRule | undefined): void =>
	member<(rule: () => IRule | undefined) => void>(p, 'keepSponsorCoins')(r);

const frozen = (x: IWorld, t: Transaction): boolean =>
	x.w.wallet.isUtxoFrozen!(t.getId(), 0);

/** The outpoints a selection took, or its refusal; its own pledges released after. */
async function took(
	p: Any,
	sel: Promise<Any>,
	release = true
): Promise<string[]> {
	return sel.then(
		async (v: Any): Promise<string[]> => {
			const pts = (v.inputs ?? []).map((i: Any) => ({
				txid: Transaction.fromBuffer(i.prevTx).getId(),
				vout: i.prevOutputIndex
			}));
			if (release) await p.releaseInputPledges(pts);
			return pts.map((x: Any) => `${x.txid}:${x.vout}`);
		},
		(e: Error): string[] => ['refused: ' + e.message]
	);
}

/** A draft spending each coin's output 0, as a renewal pledges it. */
const draftOf = (script: Buffer, ...coins: Transaction[]): string => {
	const d = new Transaction();
	for (const c of coins) d.addInput(c.getHash(), 0);
	d.addOutput(script, 0);
	return d.toHex();
};

const T1 =
	'SPONSOR_COINS_RESERVED: the wallet keeps 2 confirmed coin(s) of at least 3330 sat for asset HTLC claims on the chain; ';

/** W5's world: held X spent by a claim T in the mempool. */
async function heldInPool(tag: string): Promise<{
	x: IWorld;
	X: Transaction;
	T: Transaction;
	rule: IRule;
}> {
	const x = world(tag, [20_000, 30_000, 40_000]);
	const X = x.coins[20_000];
	const rule: IRule = {
		held: new Set([key(X)]),
		spends: 0,
		coinSatoshis: 3_330n
	};
	give(x.p, () => rule);
	const T = new Transaction();
	T.version = 2;
	T.addInput(X.getHash(), 0, RBF);
	T.addOutput(x.w.script, 18_000);
	await x.p.pledgeTransactionInputs(T.toHex());
	const [signer] = await x.p.restoreFeeBumpInputs([
		{ prevTx: X.toBuffer(), prevOutputIndex: 0, sequence: RBF }
	]);
	T.setWitness(0, signer.signWitness(T, 0, signer.value));
	await x.backend.broadcastTransaction(T.toHex());
	return { x, X, T, rule };
}

describe('Routed asset payments: the provider keeps sponsor coins and holds the claims coins (#2187 Step 6c1, section 10 with v1.1, W1 to W8)', function () {
	this.timeout(60000);
	const realNow = Date.now;
	afterEach(() => {
		Date.now = realNow;
	});

	it('W1. spends 2, coin 3,330: kept 4,000 and 5,000 at the first prune, frozen; an unconfirmed, a P2TR and a user-frozen coin neither kept nor counted; ready 3', async () => {
		const x = world('w1', [2_000, 4_000, 5_000, 60_000, 3_500]);
		unconfirmed(x.chain, x.w.script, 7_000);
		// A P2TR coin of 3,400 the wallet lists.
		const p2tr = bitcoin.address.toBech32(
			Buffer.from(
				'79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
				'hex'
			),
			1,
			'bcrt'
		);
		const list = x.w.wallet.listUtxos!.bind(x.w.wallet);
		const taproot = {
			...list()[0],
			address: p2tr,
			tx_hash: 'cd'.repeat(32),
			tx_pos: 0,
			value: 3_400
		};
		x.w.wallet.listUtxos = (): Any[] => [...list(), taproot];
		// The user froze the 3,500 coin.
		await x.w.wallet.freezeUtxoIfUnfrozen!({
			txid: x.coins[3_500].getId(),
			index: 0
		} as Any);
		give(x.p, () => ({
			held: new Set<string>(),
			spends: 2,
			coinSatoshis: 3_330n
		}));
		await x.p.prunePledges();
		expect([...member<Set<string>>(x.p, 'sponsorKept')].sort()).to.deep.equal(
			[key(x.coins[4_000]), key(x.coins[5_000])].sort()
		);
		expect(frozen(x, x.coins[4_000])).to.equal(true);
		expect(frozen(x, x.coins[5_000])).to.equal(true);
		expect(frozen(x, x.coins[60_000])).to.equal(false);
		expect(frozen(x, x.coins[2_000])).to.equal(false);
		expect(
			member<(c: bigint) => number>(x.p, 'sponsorCoinsReady')(3_330n)
		).to.equal(3);
		// The user's freeze is still the user's.
		expect(
			x.w.wallet.listFrozenUtxos!().find(
				(f) => f.tx_hash === x.coins[3_500].getId()
			)?.freezeTag
		).to.equal(undefined);
	});

	it('W2. a splice-in the kept coins would cover is refused with T1; one that leaves them takes 60,000; the max quote leaves them', async () => {
		const x = world('w2', [2_000, 4_000, 5_000, 60_000]);
		give(x.p, () => ({
			held: new Set<string>(),
			spends: 2,
			coinSatoshis: 3_330n
		}));
		expect(
			await took(x.p, x.p.selectSpliceInputs(62_000n, 2_500))
		).to.deep.equal([
			'refused: ' + T1 + 'splice-in needs 65170 sat and 62000 sat are free'
		]);
		expect(
			await took(x.p, x.p.selectSpliceInputs(50_000n, 2_500))
		).to.deep.equal([key(x.coins[60_000])]);
		expect(x.p.quoteDualFundingMax(2_500).spendableSats).to.equal(62_000n);
		// Control: a splice-in beyond the kept coins too is the wallet's funds text.
		const [far] = await took(x.p, x.p.selectSpliceInputs(80_000n, 2_500));
		expect(far).to.match(/^refused: insufficient wallet funds for splice-in: /);
	});

	it('W3. the 60,000 coin pledged elsewhere: a fee bump takes the free 2,000, then the kept 5,000; the next prune keeps 4,000 only', async () => {
		const x = world('w3', [2_000, 4_000, 5_000, 60_000]);
		give(x.p, () => ({
			held: new Set<string>(),
			spends: 2,
			coinSatoshis: 3_330n
		}));
		await x.p.pledgeTransactionInputs(draftOf(x.w.script, x.coins[60_000]));
		const got = await took(
			x.p,
			x.p.selectFeeBumpInputs(3_000n, 2_500, { confirmedOnly: true }),
			false
		);
		expect(got).to.deep.equal([key(x.coins[2_000]), key(x.coins[5_000])]);
		expect([...member<Set<string>>(x.p, 'sponsorKept')]).to.deep.equal([
			key(x.coins[4_000])
		]);
		// The taken coin is an ordinary selection pledge now.
		expect(x.p.renewedPledges.has(key(x.coins[5_000]))).to.equal(false);
		expect(x.p.pledged.has(key(x.coins[5_000]))).to.equal(true);
		await x.p.prunePledges();
		expect([...member<Set<string>>(x.p, 'sponsorKept')]).to.deep.equal([
			key(x.coins[4_000])
		]);
		expect(frozen(x, x.coins[4_000])).to.equal(true);
	});

	it('W4. spends 2 to 1 releases 5,000 and keeps 4,000; to 0 releases both; another selection pledge untouched', async () => {
		const x = world('w4', [2_000, 4_000, 5_000, 60_000]);
		const rule: IRule = {
			held: new Set<string>(),
			spends: 2,
			coinSatoshis: 3_330n
		};
		give(x.p, () => rule);
		const other = await took(
			x.p,
			x.p.selectSpliceInputs(50_000n, 2_500),
			false
		);
		expect(other).to.deep.equal([key(x.coins[60_000])]);
		rule.spends = 1;
		await x.p.prunePledges();
		expect(frozen(x, x.coins[5_000])).to.equal(false);
		expect(x.p.pledged.has(key(x.coins[5_000]))).to.equal(false);
		expect(frozen(x, x.coins[4_000])).to.equal(true);
		expect([...member<Set<string>>(x.p, 'sponsorKept')]).to.deep.equal([
			key(x.coins[4_000])
		]);
		rule.spends = 0;
		await x.p.prunePledges();
		expect(frozen(x, x.coins[4_000])).to.equal(false);
		expect(member<Set<string>>(x.p, 'sponsorKept').size).to.equal(0);
		expect(frozen(x, x.coins[60_000])).to.equal(true);
		expect(x.p.pledged.has(key(x.coins[60_000]))).to.equal(true);
	});

	it('W5. held X spent in the mempool: kept through a prune 61 minutes on; T dropped: X frozen and refused; releaseInputPledges([X]) a no-op', async () => {
		const { x, X, T } = await heldInPool('w5');
		Date.now = (): number => realNow() + 61 * 60_000;
		await x.p.prunePledges();
		expect(x.p.pledged.has(key(X))).to.equal(true);
		expect(frozen(x, X)).to.equal(true);
		const c = x.chain as Any;
		c.mempool.delete(T.getId());
		c.spentBy.delete(key(X));
		expect(
			x.w.coins().some((u) => `${u.tx_hash}:${u.tx_pos}` === key(X))
		).to.equal(true);
		expect(frozen(x, X)).to.equal(true);
		// 30,000 + 40,000 fall short; only X would cover it.
		const [refused] = await took(
			x.p,
			x.p.selectFeeBumpInputs(72_000n, 2_500, { confirmedOnly: true })
		);
		expect(refused).to.match(
			/^refused: insufficient wallet funds for fee-bump: /
		);
		await x.p.releaseInputPledges([{ txid: X.getId(), vout: 0 }]);
		expect(x.p.pledged.has(key(X))).to.equal(true);
		expect(frozen(x, X)).to.equal(true);
	});

	it("W6. W5, then a new provider over the wallet: its first prune keeps X; the claim's restore of X succeeds", async () => {
		const { x, X, T, rule } = await heldInPool('w6');
		Date.now = (): number => realNow() + 61 * 60_000;
		await x.p.prunePledges();
		const c = x.chain as Any;
		c.mempool.delete(T.getId());
		c.spentBy.delete(key(X));
		Date.now = (): number => realNow() + 3 * 3600_000;
		const p: Any = x.w.provider();
		give(p, () => rule);
		await p.prunePledges();
		expect(p.pledged.has(key(X))).to.equal(true);
		expect(p.ownedFreezes.has(key(X))).to.equal(true);
		expect(frozen(x, X)).to.equal(true);
		const restored = await p
			.restoreFeeBumpInputs([
				{ prevTx: X.toBuffer(), prevOutputIndex: 0, sequence: RBF }
			])
			.then(
				(): string => 'restored',
				(e: Error): string => e.message
			);
		expect(restored).to.equal('restored');
	});

	it("W7. X leaves held: released at the next read; another selection's 10-minute pledge untouched", async () => {
		const x = world('w7', [20_000, 30_000, 40_000]);
		const X = x.coins[20_000];
		const rule: IRule = {
			held: new Set([key(X)]),
			spends: 0,
			coinSatoshis: 3_330n
		};
		give(x.p, () => rule);
		await x.p.prunePledges();
		expect(frozen(x, X)).to.equal(true);
		const other = await took(
			x.p,
			x.p.selectFeeBumpInputs(25_000n, 2_500, { confirmedOnly: true }),
			false
		);
		expect(other).to.deep.equal([key(x.coins[40_000])]);
		rule.held = new Set();
		await x.p.prunePledges();
		expect(frozen(x, X)).to.equal(false);
		expect(x.p.pledged.has(key(X))).to.equal(false);
		expect(frozen(x, x.coins[40_000])).to.equal(true);
		expect(x.p.pledged.has(key(x.coins[40_000]))).to.equal(true);
	});

	it('W8 (guard). no rule, and a rule answering undefined: the selections and the expiry exactly as at base', async () => {
		const run = async (tag: string, answer: boolean): Promise<string[]> => {
			const x = world(tag, [2_000, 4_000, 5_000, 60_000]);
			if (answer && typeof x.p.keepSponsorCoins === 'function')
				x.p.keepSponsorCoins((): undefined => undefined);
			const seen: string[] = [];
			const name = (o: string): string =>
				String(
					Object.entries(x.coins).find(([, t]) => o === key(t))?.[0] ??
						o.slice(0, 9)
				);
			const show = (r: string[]): string =>
				r.map((o) => (o.startsWith('refused') ? o : name(o))).join(',');
			seen.push(show(await took(x.p, x.p.selectSpliceInputs(62_000n, 2_500))));
			seen.push(String(x.p.quoteDualFundingMax(2_500).spendableSats));
			seen.push(
				show(
					await took(
						x.p,
						x.p.selectFeeBumpInputs(3_000n, 2_500, { confirmedOnly: true }),
						false
					)
				)
			);
			seen.push(String(frozen(x, x.coins[60_000])));
			Date.now = (): number => realNow() + 11 * 60_000;
			await x.p.prunePledges();
			seen.push(String(frozen(x, x.coins[60_000])));
			Date.now = realNow;
			return seen;
		};
		const base = ['60000,5000,4000', '71000', '60000', 'true', 'false'];
		expect(await run('w8a', false)).to.deep.equal(base);
		expect(await run('w8b', true)).to.deep.equal(base);
	});
});
