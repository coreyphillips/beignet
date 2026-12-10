/**
 * #2187 Step 6c1, contract section 10 with v1.1 (MUST-3, MUST-6,
 * SHOULD-3): the provider's kept set across reads, a rule or a freeze
 * that fails, and T1 at a directed selection and a funding build, through
 * the real `WalletFundingProvider` over `chainWallet` (no node).
 *
 * - W9: four reads in a row keep the same two coins, with no freeze or
 *   unfreeze write after the first.
 * - W10: a rule that throws first, and a wallet that refuses the kept
 *   freeze once: a fee bump and a splice-in answer as without a rule; the
 *   next read keeps the coin; a rule that throws after an answer counts
 *   as that answer.
 * - W11: a directed splice-in naming a kept coin: T1 naming the outpoint.
 * - W12: `buildFundingTransaction` of the free balance plus one sat with
 *   two coins kept: T1 with need and free, then the wallet's own text
 *   (diff review NOTE-2, also for a send that fails for another reason);
 *   beyond the kept coins too, the wallet's own text alone.
 * - W17, W18 (recheck R-2): a block renewal called before a queued
 *   selection whose prune reads a fresher rule (two coins kept; X held)
 *   does not undo that read when its task runs.
 * - W19 (recheck R-1): the first block renewal finds an empty listing (a
 *   wallet not loaded yet), so the owed renewal behind it pledges nothing:
 *   a later fee bump does not keep and take the owed coin X.
 * - W16 (diff review NOTE-4): with no final opening, a rule answering
 *   undefined (the switch off) queues no selection task at a block
 *   renewal, as with no rule; a rule that answers queues one each.
 * - W15 (diff review NOTE-3): a directed splice-in naming a held coin with
 *   nothing kept: T1 names the coin as held.
 * - W14 (diff review MUST-1): a coin a transaction still owes, adopted by
 *   a new provider at a restart, is not kept for a fee bump queued before
 *   the first block renewal (refused, as without a rule); after that
 *   renewal an adopted pledge nothing renewed may be kept and taken.
 * - W13 (pin): a kept coin an owed transaction renews through
 *   `pledgeTransactionInputs` leaves the kept set, and the next read keeps
 *   another; the renewed coin stays pledged.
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
import { member } from '../helpers/asset-payments-held';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const key = (t: Transaction, n = 0): string => `${t.getId()}:${n}`;
const err = (message: string): Any => ({
	isErr: (): boolean => true,
	isOk: (): boolean => false,
	error: { message }
});

interface IRule {
	held: Set<string>;
	spends: number;
	coinSatoshis: bigint;
}

interface IWorld {
	w: IChainWallet;
	p: Any;
	coins: Record<string, Transaction>;
	/** Freeze writes that added an entry, and unfreezes that lifted one. */
	writes: string[];
	/** Outpoints whose next freeze the wallet refuses, once. */
	refuse: Set<string>;
}

function world(tag: string, values: number[]): IWorld {
	const chain = new TestChain();
	const w = chainWallet(chain, tag);
	w.attach(new TestChainBackend(chain));
	const coins: Record<string, Transaction> = {};
	for (const v of values) coins[v] = w.fund(v);
	const writes: string[] = [];
	const refuse = new Set<string>();
	const freeze = w.wallet.freezeUtxoIfUnfrozen!.bind(w.wallet);
	w.wallet.freezeUtxoIfUnfrozen = async (o: Any): Promise<Any> => {
		const k = `${o.txid}:${o.index}`;
		if (refuse.delete(k)) return err('test: the freeze is refused');
		const res: Any = await freeze(o);
		if (res.isOk() && res.value.created) writes.push('freeze ' + k);
		return res;
	};
	const unfreeze = w.wallet.unfreezeUtxoIfTagged!.bind(w.wallet);
	w.wallet.unfreezeUtxoIfTagged = async (o: Any): Promise<Any> => {
		const res: Any = await unfreeze(o);
		if (res.isOk() && res.value.unfrozen)
			writes.push(`unfreeze ${o.txid}:${o.index}`);
		return res;
	};
	return { w, p: w.provider(), coins, writes, refuse };
}

const give = (p: Any, r: () => IRule | undefined): void =>
	member<(rule: () => IRule | undefined) => void>(p, 'keepSponsorCoins')(r);

const frozen = (x: IWorld, t: Transaction): boolean =>
	x.w.wallet.isUtxoFrozen!(t.getId(), 0);

async function took(p: Any, sel: Promise<Any>): Promise<string[]> {
	return sel.then(
		async (v: Any): Promise<string[]> => {
			const pts = (v.inputs ?? []).map((i: Any) => ({
				txid: Transaction.fromBuffer(i.prevTx).getId(),
				vout: i.prevOutputIndex
			}));
			await p.releaseInputPledges(pts);
			return pts.map((x: Any) => `${x.txid}:${x.vout}`);
		},
		(e: Error): string[] => ['refused: ' + e.message]
	);
}

const T1 = (n: number): string =>
	`SPONSOR_COINS_RESERVED: the wallet keeps ${n} confirmed coin(s) of at least 3330 sat for asset HTLC claims on the chain; `;

describe('Routed asset payments: the kept set across reads, faults and T1 sites (#2187 Step 6c1, section 10 with v1.1, W9 to W19)', function () {
	this.timeout(60000);

	it('W9. four reads in a row keep the same two coins, with no freeze or unfreeze write after the first', async () => {
		const x = world('w9', [2_000, 4_000, 5_000, 60_000]);
		give(x.p, () => ({
			held: new Set<string>(),
			spends: 2,
			coinSatoshis: 3_330n
		}));
		await x.p.prunePledges();
		const first = [...x.writes];
		expect(first.sort()).to.deep.equal(
			['freeze ' + key(x.coins[4_000]), 'freeze ' + key(x.coins[5_000])].sort()
		);
		for (let n = 0; n < 3; n++) {
			await x.p.prunePledges();
			expect([...member<Set<string>>(x.p, 'sponsorKept')].sort()).to.deep.equal(
				[key(x.coins[4_000]), key(x.coins[5_000])].sort()
			);
		}
		await x.p.renewFinalOpeningPledges();
		expect(x.writes.sort()).to.deep.equal(first);
	});

	it('W10. a throwing rule and a refused kept freeze fail no selection; the next read keeps the coin; a throw after an answer counts as that answer', async () => {
		const x = world('w10', [2_000, 4_000, 60_000]);
		let mode: 'throw' | 'answer' = 'throw';
		give(x.p, (): IRule => {
			if (mode === 'throw') throw new Error('test: the rule is down');
			return { held: new Set<string>(), spends: 1, coinSatoshis: 3_330n };
		});
		expect(
			await took(
				x.p,
				x.p.selectFeeBumpInputs(1_000n, 2_500, { confirmedOnly: true })
			)
		).to.deep.equal([key(x.coins[60_000])]);
		expect(
			await took(x.p, x.p.selectSpliceInputs(50_000n, 2_500))
		).to.deep.equal([key(x.coins[60_000])]);
		expect(frozen(x, x.coins[4_000])).to.equal(false);
		// The rule answers; the wallet refuses the kept freeze once.
		mode = 'answer';
		x.refuse.add(key(x.coins[4_000]));
		expect(
			await took(
				x.p,
				x.p.selectFeeBumpInputs(1_000n, 2_500, { confirmedOnly: true })
			)
		).to.deep.equal([key(x.coins[60_000])]);
		expect(frozen(x, x.coins[4_000])).to.equal(false);
		await x.p.renewFinalOpeningPledges();
		expect(frozen(x, x.coins[4_000])).to.equal(true);
		expect([...member<Set<string>>(x.p, 'sponsorKept')]).to.deep.equal([
			key(x.coins[4_000])
		]);
		// A throw now counts as the last answer: the coin stays kept, its
		// pledge renewed past the renewed pledge's 60 minutes.
		mode = 'throw';
		await x.p.prunePledges();
		expect(frozen(x, x.coins[4_000])).to.equal(true);
		expect([...member<Set<string>>(x.p, 'sponsorKept')]).to.deep.equal([
			key(x.coins[4_000])
		]);
		const realNow = Date.now;
		Date.now = (): number => realNow() + 61 * 60_000;
		try {
			await x.p.prunePledges();
		} finally {
			Date.now = realNow;
		}
		expect(frozen(x, x.coins[4_000]), '61 minutes on').to.equal(true);
	});

	it('W13 (pin). a kept coin an owed transaction renews leaves the kept set; the next read keeps another', async () => {
		const x = world('w13', [2_000, 4_000, 5_000, 60_000]);
		give(x.p, () => ({
			held: new Set<string>(),
			spends: 1,
			coinSatoshis: 3_330n
		}));
		await x.p.prunePledges();
		expect([...member<Set<string>>(x.p, 'sponsorKept')]).to.deep.equal([
			key(x.coins[4_000])
		]);
		const draft = new Transaction();
		draft.addInput(x.coins[4_000].getHash(), 0);
		draft.addOutput(x.w.script, 0);
		await x.p.pledgeTransactionInputs(draft.toHex());
		expect(member<Set<string>>(x.p, 'sponsorKept').size).to.equal(0);
		await x.p.prunePledges();
		expect([...member<Set<string>>(x.p, 'sponsorKept')]).to.deep.equal([
			key(x.coins[5_000])
		]);
		expect(frozen(x, x.coins[4_000])).to.equal(true);
		expect(x.p.pledged.has(key(x.coins[4_000]))).to.equal(true);
	});

	it('W14 (diff review MUST-1). an owed coin adopted at a restart is not kept for a fee bump queued before the first block renewal; after that renewal it may be', async () => {
		const run = async (
			rule: boolean,
			renewFirst: boolean
		): Promise<string[]> => {
			const x = world(`w14-${rule}-${renewFirst}`, [2_000, 5_000]);
			const X = x.coins[5_000];
			// Provider A selects X for a transaction it signs and still owes.
			const a = x.p;
			const sel: Any = await a.selectSpliceInputs(1_000n, 2_500);
			expect(
				sel.inputs.map(
					(i: Any): string =>
						Transaction.fromBuffer(i.prevTx).getId() + ':' + i.prevOutputIndex
				)
			).to.deep.equal([key(X)]);
			// The restart: provider B over the same wallet.
			const b: Any = x.w.provider();
			if (rule)
				give(b, () => ({
					held: new Set<string>(),
					spends: 1,
					coinSatoshis: 3_330n
				}));
			if (renewFirst) await b.renewFinalOpeningPledges();
			return took(
				b,
				b.selectFeeBumpInputs(3_000n, 2_500, { confirmedOnly: true })
			);
		};
		const refused = /^refused: insufficient wallet funds for fee-bump: /;
		// Before the first block renewal: refused, as at base (no rule).
		const [on] = await run(true, false);
		expect(on).to.match(refused);
		const [off] = await run(false, false);
		expect(off).to.match(refused);
		// From the first block renewal on, an adopted pledge nothing renewed may be kept.
		const after = await run(true, true);
		expect(after[0]).to.not.match(refused);
	});

	it('W11. a directed splice-in naming a kept coin is refused with T1 naming the outpoint', async () => {
		const x = world('w11', [2_000, 4_000, 5_000, 60_000]);
		give(x.p, () => ({
			held: new Set<string>(),
			spends: 2,
			coinSatoshis: 3_330n
		}));
		const c4 = x.coins[4_000];
		expect(
			await took(
				x.p,
				x.p.selectSpliceInputs(1_000n, 2_500, {
					utxos: [{ txid: c4.getId(), vout: 0 }]
				})
			)
		).to.deep.equal(['refused: ' + T1(2) + 'splice-in names ' + key(c4)]);
		// Control: a directed splice-in naming a free coin takes it.
		expect(
			await took(
				x.p,
				x.p.selectSpliceInputs(1_000n, 2_500, {
					utxos: [{ txid: x.coins[60_000].getId(), vout: 0 }]
				})
			)
		).to.deep.equal([key(x.coins[60_000])]);
	});

	it('W17 (recheck R-2). a block renewal called before a selection that reads a fresher rule does not release the coins it kept', async () => {
		const x = world('w17', [2_000, 4_000, 5_000, 60_000]);
		let cur: IRule = {
			held: new Set<string>(),
			spends: 0,
			coinSatoshis: 3_330n
		};
		give(x.p, () => cur);
		const sel = x.p.selectSpliceInputs(1_000n, 2_500);
		const renewal = x.p.renewFinalOpeningPledges();
		cur = { held: new Set<string>(), spends: 2, coinSatoshis: 3_330n };
		await sel;
		const keptAfterSel = [...member<Set<string>>(x.p, 'sponsorKept')].sort();
		expect(keptAfterSel).to.deep.equal(
			[key(x.coins[4_000]), key(x.coins[5_000])].sort()
		);
		await renewal;
		expect([...member<Set<string>>(x.p, 'sponsorKept')].sort()).to.deep.equal(
			keptAfterSel
		);
		expect(frozen(x, x.coins[4_000])).to.equal(true);
	});

	it('W18 (recheck R-2). a block renewal called before a selection that reads a fresher rule does not release a coin it holds', async () => {
		const x = world('w18', [6_000, 60_000]);
		const X = x.coins[6_000];
		let cur: IRule = {
			held: new Set<string>(),
			spends: 0,
			coinSatoshis: 3_330n
		};
		give(x.p, () => cur);
		const sel = x.p.selectSpliceInputs(1_000n, 2_500);
		const renewal = x.p.renewFinalOpeningPledges();
		cur = { held: new Set([key(X)]), spends: 0, coinSatoshis: 3_330n };
		await sel;
		await renewal;
		expect(frozen(x, X), 'X still held').to.equal(true);
		expect(x.p.pledged.has(key(X))).to.equal(true);
	});

	it('W19 (recheck R-1). the first block renewal on a wallet that lists nothing yet: a later fee bump does not take the owed coin X', async () => {
		const x = world('w19', [2_000, 5_000]);
		const X = x.coins[5_000];
		const sel: Any = await x.p.selectSpliceInputs(1_000n, 2_500);
		expect(
			sel.inputs.map(
				(i: Any): string =>
					Transaction.fromBuffer(i.prevTx).getId() + ':' + i.prevOutputIndex
			)
		).to.deep.equal([key(X)]);
		const owed = new Transaction();
		owed.addInput(X.getHash(), 0);
		owed.addOutput(x.w.script, 0);
		const b: Any = x.w.provider();
		give(b, () => ({
			held: new Set<string>(),
			spends: 1,
			coinSatoshis: 3_330n
		}));
		const list = x.w.wallet.listUtxos!.bind(x.w.wallet);
		x.w.wallet.listUtxos = (): Any[] => [];
		try {
			await b.renewFinalOpeningPledges();
			await b.pledgeTransactionInputs(owed.toHex());
		} finally {
			x.w.wallet.listUtxos = list;
		}
		const got = await took(
			b,
			b.selectFeeBumpInputs(3_000n, 2_500, { confirmedOnly: true })
		);
		expect(got, 'X not taken').to.not.include(key(X));
	});

	it('W16 (diff review NOTE-4). with no final opening, a rule answering undefined queues nothing at a block renewal, as no rule; one that answers does', async () => {
		const tasks = async (answer?: IRule): Promise<number> => {
			const x = world('w16-' + !!answer, [20_000]);
			if (answer !== undefined || typeof x.p.keepSponsorCoins === 'function')
				give(x.p, () => answer);
			let n = 0;
			const run = x.p.runSelection.bind(x.p);
			x.p.runSelection = (fn: () => Promise<unknown>): Promise<unknown> => {
				n++;
				return run(fn);
			};
			for (let k = 0; k < 3; k++) await x.p.renewFinalOpeningPledges();
			return n;
		};
		expect(await tasks()).to.equal(0);
		expect(
			await tasks({ held: new Set<string>(), spends: 0, coinSatoshis: 3_330n })
		).to.equal(3);
	});

	it('W15 (diff review NOTE-3). a directed splice-in naming a held coin, nothing kept: T1 names the coin as held', async () => {
		const x = world('w15', [20_000, 30_000]);
		const X = x.coins[20_000];
		give(x.p, () => ({
			held: new Set([key(X)]),
			spends: 0,
			coinSatoshis: 3_330n
		}));
		await x.p.prunePledges();
		expect(
			await took(
				x.p,
				x.p.selectSpliceInputs(1_000n, 2_500, {
					utxos: [{ txid: X.getId(), vout: 0 }]
				})
			)
		).to.deep.equal([
			'refused: SPONSOR_COINS_RESERVED: the wallet holds ' +
				key(X) +
				' for an asset HTLC claim on the chain; splice-in names it'
		]);
	});

	it("W12. a funding build of the free balance plus one sat with two coins kept: T1; beyond the kept coins, the wallet's text", async () => {
		const x = world('w12', [2_000, 4_000, 5_000, 60_000]);
		give(x.p, () => ({
			held: new Set<string>(),
			spends: 2,
			coinSatoshis: 3_330n
		}));
		x.w.wallet.send = async (): Promise<Any> =>
			err('test: not enough unfrozen funds');
		const address = bitcoin.payments.p2wsh({
			hash: Buffer.alloc(32, 5),
			network: bitcoin.networks.regtest
		}).address!;
		const build = (sat: bigint): Promise<string> =>
			x.p.buildFundingTransaction(address, sat).then(
				(): string => 'built',
				(e: Error): string => e.message
			);
		expect(await build(62_001n)).to.equal(
			T1(2) +
				'funding needs 62001 sat and 62000 sat are free: Wallet send failed: test: not enough unfrozen funds'
		);
		// Diff review NOTE-2: a send that fails for another reason still says why.
		x.w.wallet.send = async (): Promise<Any> => err('test: bad fee rate');
		expect(await build(1_000n)).to.equal(
			T1(2) +
				'funding needs 1000 sat and 62000 sat are free: Wallet send failed: test: bad fee rate'
		);
		x.w.wallet.send = async (): Promise<Any> =>
			err('test: not enough unfrozen funds');
		expect(await build(80_000n)).to.equal(
			'Wallet send failed: test: not enough unfrozen funds'
		);
	});
});
