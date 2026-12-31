/**
 * Under mainnet's rules, the coins of the claims on an asset channel's
 * commitment that a reorganisation took out of the chain. Only one of the
 * channel's commitments can be in a block, so the claims on the one that is
 * there take those coins first. The claims on the others end with it, once it
 * is 6 blocks deep. Where none comes back for 6 blocks, the channel goes on
 * and its claims hold nothing.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { endAnchorGroups } from '../../src/lightning/chain/asset-anchor-child';
import { finalBranchReaders } from '../../src/lightning/storage/final-branch-readers';
import { passes } from './helpers/asset-payments-anchor';
import { outputOfValue, PERMISSIVE } from './helpers/asset-payments-chain';
import {
	crowdWorld,
	keepRules,
	offer,
	statesOf
} from './helpers/asset-payments-crowd';
import {
	children,
	pointOf,
	stall,
	type IRaiseWorld
} from './helpers/asset-payments-raise';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { outpointOf } from './helpers/asset-payments-sponsor';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { scratch } from './helpers/channel-type-pairs';
import { curveOnce } from './helpers/curve-once';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/** The payments of these channels, and the coins that claim them. */
const COUNT = 5;
const COINS = Array<number>(COUNT).fill(200_000);

/** A reorganisation takes `tx` out of its block, and with it all that spends it. */
function takeBack(c: IRaiseWorld, tx: Transaction): void {
	const gone = new Set([tx.getId()]);
	for (const chain of c.book.chains.values()) {
		const { mempool, confirmed, spentBy, outputs, byScript } = chain as Any;
		const drop = (txid: string): void => {
			const of = (confirmed.get(txid) ?? mempool.get(txid))?.tx as
				| Transaction
				| undefined;
			if (!of) return;
			gone.add(txid);
			for (const n of of.outs.keys()) {
				const by = spentBy.get(`${txid}:${n}`);
				if (by) drop(by);
				outputs.delete(`${txid}:${n}`);
			}
			for (const input of of.ins)
				if (spentBy.get(pointOf(input)) === txid)
					spentBy.delete(pointOf(input));
			for (const known of byScript.values()) known.delete(txid);
			mempool.delete(txid);
			confirmed.delete(txid);
		};
		drop(tx.getId());
	}
	const { confirmed } = c.book;
	confirmed.splice(
		0,
		confirmed.length,
		...confirmed.filter((x) => !gone.has(x.tx.getId()))
	);
}

describe("Mainnet's rules: the claims on a commitment that a reorganisation took away", function () {
	this.timeout(240_000);
	withAssetOpens();
	const s = scratch('asset-other-commitment-');
	let world: IRaiseWorld | undefined;
	afterEach(() => {
		world?.close();
		world = undefined;
		s.release();
	});
	const test = (title: string, run: () => Promise<void>): void => {
		it(title, () => withPaymentsSwitch(() => curveOnce(run)));
	};

	/**
	 * `R` has `coins`, and has settled the payments of `S`, who does not hear
	 * of it. Who reads `own` asks for R's exit.
	 */
	const start = async ({
		coins = COINS,
		count = COUNT,
		rules = true
	} = {}): Promise<{
		c: IRaiseWorld;
		theirs: Transaction;
		readonly own: Transaction;
		/** R's claim of each payment on `parent` that it sent last. */
		claimsOn: (parent: Transaction) => Transaction[];
	}> => {
		const c = (world = await crowdWorld(s, { R: coins }));
		const { R, S } = c;
		if (rules) keepRules(c, R);
		const all = Array.from({ length: count }, (_, n) =>
			offer(c, S, 1_000 + n, BigInt(40 - n))
		);
		await c.w.settle();
		c.refuseFulfils(R);
		for (const { paymentHash } of all)
			expect(c.w.receiver.node.settleHeldHtlc(paymentHash)).to.equal(true);
		await c.w.settle();
		return {
			c,
			theirs: c.exit(S),
			get own(): Transaction {
				return c.exit(R);
			},
			claimsOn: (parent) => claimsOf(c, parent, count)
		};
	};
	const claimsOf = (
		c: IRaiseWorld,
		parent: Transaction,
		count = COUNT
	): Transaction[] =>
		Array.from(
			{ length: count },
			(_, n) =>
				c
					.spends(c.R, outpointOf(parent, outputOfValue(parent, 1_000 + n)))
					.at(-1) ?? []
		).flat();
	const mined = async (
		c: IRaiseWorld,
		tx: Transaction,
		judge?: typeof PERMISSIVE
	): Promise<number> => {
		const height = await c.mine(tx, judge);
		await passes(c);
		return height;
	};
	const advanced = async (c: IRaiseWorld, height: number): Promise<void> => {
		await c.advanceTo(height);
		await passes(c);
	};
	const coinsOf = (all: readonly Transaction[]): string[] =>
		all.flatMap(({ ins }) => ins.slice(1).map(pointOf)).sort();
	const heldOf = (c: IRaiseWorld): string[] =>
		c.wallet[c.R].wallet.listFrozenUtxos!().map(
			({ tx_hash, tx_pos }) => `${tx_hash}:${tx_pos}`
		);
	/** What R's claims hold, and how many coins its wallet keeps for payments. */
	const claimed = (c: IRaiseWorld): string[] => [
		...(c.node(c.R) as Any).sponsorCount().rule.held
	];
	const kept = (c: IRaiseWorld): number =>
		(c.node(c.R) as Any).sponsorCount().rule.spends;
	/** The child that R sent last for a commitment that waits. */
	const childOf = (
		c: IRaiseWorld,
		parent: Transaction
	): Transaction | undefined =>
		c
			.published(c.R)
			.filter(({ ins }) => ins[0].hash.equals(parent.getHash()))
			.filter(({ outs }) => outs.length === 1)
			.at(-1);
	const taken = (c: IRaiseWorld, all: readonly Transaction[]): void => {
		const { chain } = (c.node(c.R) as Any)._chainBackend;
		for (const tx of all)
			expect(chain.transaction(tx.getId()), 'taken').to.not.equal(undefined);
	};

	test('give their coins to those on the other, each once', async () => {
		const { c, theirs, own, claimsOn } = await start();
		await mined(c, theirs);
		const first = claimsOn(theirs);
		expect(first.length, 'on the first').to.equal(COUNT);
		takeBack(c, theirs);
		await mined(c, own);
		const second = claimsOn(own);
		expect(second.length, 'on the second').to.equal(COUNT);
		expect(coinsOf(second)).to.deep.equal(coinsOf(first));
		expect(new Set(coinsOf(second)).size).to.equal(COUNT);
		taken(c, second);
		expect(c.waits(c.R)).to.deep.equal([]);
	});

	test('give them after a start as well, one of them to the child of the exit', async () => {
		const { c, theirs, own, claimsOn } = await start({
			coins: [...COINS, 300_000]
		});
		await mined(c, theirs);
		const first = claimsOn(theirs);
		const [{ tx_hash, tx_pos }] = c.wallet[c.R].coins();
		takeBack(c, theirs);
		await c.restart(c.R);
		keepRules(c, c.R);
		await mined(c, own);
		const second = claimsOn(own);
		expect(second.length).to.equal(COUNT);
		const child = childOf(c, own)!;
		expect(coinsOf(first)).to.include.members(coinsOf([child]));
		expect(coinsOf([...second, child])).to.deep.equal(
			[...coinsOf(first), `${tx_hash}:${tx_pos}`].sort()
		);
	});

	test('give one to the child of another that waits for a block', async () => {
		const { c, theirs, own, claimsOn } = await start({
			coins: [200_000],
			count: 1
		});
		await mined(c, theirs);
		const coins = coinsOf(claimsOn(theirs));
		expect(coins.length).to.equal(1);
		takeBack(c, theirs);
		for (const chain of c.book.chains.values()) chain.admit(own);
		await stall(c, c.book.tip + 1);
		await passes(c);
		const child = childOf(c, own);
		expect(child && coinsOf([child])).to.deep.equal(coins);
		taken(c, [child!]);
	});

	test('give none of them without the rules', async () => {
		const { c, theirs, own, claimsOn } = await start({ rules: false });
		await mined(c, theirs);
		expect(claimsOn(theirs).length).to.equal(COUNT);
		takeBack(c, theirs);
		const height = await mined(c, own);
		await advanced(c, height + 4);
		expect(claimsOn(own)).to.deep.equal([]);
	});

	test('leave it to the wallet to add what they do not reach', async () => {
		const { c, theirs, own, claimsOn } = await start({
			coins: COINS.slice(1)
		});
		await mined(c, theirs);
		const first = claimsOn(theirs);
		expect(first.length, 'a coin is missing').to.equal(COUNT - 1);
		takeBack(c, theirs);
		const more = `${c.fund(c.R, 200_000).getId()}:0`;
		await mined(c, own);
		const second = claimsOn(own);
		expect(second.length).to.equal(COUNT);
		expect(coinsOf(second)).to.deep.equal([...coinsOf(first), more].sort());
	});

	test('give the coins of their raises as well', async () => {
		const { c, theirs, own, claimsOn } = await start({
			coins: [5_000, 100_000],
			count: 1
		});
		/** Blocks that leave the claim in the mempool, until its child takes a coin. */
		const raised = async (parent: Transaction): Promise<Transaction> => {
			await mined(c, parent);
			const [claim] = claimsOn(parent);
			expect(claim, 'claim').to.not.equal(undefined);
			for (let n = 0; n < 30; n++) {
				await stall(c, c.book.tip + 1);
				await passes(c);
				const child = children(c, c.R, claim).at(-1);
				if (child && child.ins.length > 1) return child;
			}
			throw new Error('no child with a coin');
		};
		const first = await raised(theirs);
		takeBack(c, theirs);
		expect(coinsOf([await raised(own)])).to.deep.equal(coinsOf([first]));
	});

	test('never give what a claim that is gone gave back, where it had paid for the next one', async () => {
		const { c, theirs, own, claimsOn } = await start({
			coins: [200_000],
			count: 2
		});
		await mined(c, theirs);
		const [first, none] = claimsOn(theirs);
		expect(none, 'one coin').to.equal(undefined);
		const { wallet } = c.wallet[c.R];
		const list = wallet.listUtxos!.bind(wallet);
		let before = list();
		wallet.listUtxos = (): typeof before => {
			const now = list();
			if (now.some(({ tx_hash }) => tx_hash === first.getId())) before = now;
			return now;
		};
		await advanced(c, (await mined(c, first)) + 6);
		const [, second] = claimsOn(theirs);
		expect(coinsOf([second])[0].split(':')[0]).to.equal(first.getId());
		// The wallet hears of the last two blocks late.
		wallet.listUtxos = (): typeof before => before;
		takeBack(c, theirs);
		await mined(c, own);
		expect(coinsOf(claimsOn(own))).to.deep.equal([]);
		wallet.listUtxos = list;
		await advanced(c, c.book.tip + 1);
		const [again] = claimsOn(own);
		expect(coinsOf([again])).to.deep.equal(coinsOf([first]));
		taken(c, [again]);
	});

	test('go again byte for byte once it is back', async () => {
		const { c, theirs, own, claimsOn } = await start();
		await mined(c, theirs);
		const first = claimsOn(theirs).map((tx) => tx.toHex());
		takeBack(c, theirs);
		await mined(c, own);
		expect(claimsOn(own).length).to.equal(COUNT);
		takeBack(c, own);
		const sent = c.published(c.R).length;
		await mined(c, theirs);
		const again = c.published(c.R).slice(sent);
		expect(again.map((tx) => tx.toHex())).to.include.members(first);
		const last = claimsOn(theirs);
		expect(last.map((tx) => tx.toHex())).to.deep.equal(first);
		taken(c, last);
	});

	test('end once another is 6 blocks deep, and not before', async () => {
		const c = (world = await crowdWorld(s, { R: COINS }));
		const { R, S } = c;
		keepRules(c, R);
		const all = Array.from({ length: COUNT }, (_, n) =>
			offer(c, S, 1_000 + n, BigInt(40 - n))
		);
		await c.w.settle();
		const state = [...statesOf(c, R).values()].at(-1)!;
		const old = Transaction.fromHex(state.members[0].remoteCommitment);
		// The peer has revoked this one when it publishes it.
		for (const { paymentHash } of all)
			expect(c.w.receiver.node.cancelHoldInvoice(paymentHash)).to.not.equal(
				null
			);
		await c.w.settle();
		await mined(c, old, PERMISSIVE);
		const coins = coinsOf(claimsOf(c, old));
		expect(coins.length).to.equal(COUNT);

		takeBack(c, old);
		const height = await mined(c, c.exit(R));
		await advanced(c, height + 5);
		expect(heldOf(c), '5 deep').to.include.members(coins);
		await advanced(c, height + 6);
		await advanced(c, height + 7);
		for (const coin of coins) expect(heldOf(c), '6 deep').to.not.include(coin);
		await c.restart(R);
		keepRules(c, R);
		await advanced(c, height + 8);
		for (const coin of coins)
			expect(heldOf(c), 'after a start').to.not.include(coin);
	});

	test('end also with a close that this side claims nothing from', async () => {
		const { c, theirs, claimsOn } = await start();
		const { R } = c;
		await mined(c, theirs);
		const coins = coinsOf(claimsOn(theirs));
		expect(coins.length).to.equal(COUNT);
		takeBack(c, theirs);
		const [funding] = theirs.ins;
		const close = new Transaction();
		close.addInput(funding.hash, funding.index);
		close.addOutput(c.wallet[R].script, 10_000);
		let reads = 0;
		const end = (known?: string): Promise<void> =>
			endAnchorGroups(
				c.store(R),
				c.w.p.id,
				pointOf(funding),
				async () => {
					reads++;
					return close.toBuffer();
				},
				known
			);
		// The payments are open still, so the wallet keeps these coins for them.
		await end();
		expect(reads, "no word that it is the channel's close").to.equal(0);
		expect(claimed(c)).to.include.members(coins);
		await end(close.getId());
		for (const coin of coins) expect(claimed(c)).to.not.include(coin);
		reads = 0;
		await end(close.getId());
		expect(reads, 'once').to.equal(0);
	});

	test('hold nothing once no commitment has been there for 6 blocks', async () => {
		const { c, theirs, claimsOn } = await start();
		const height = await mined(c, theirs);
		const claims = claimsOn(theirs);
		const coins = coinsOf(claims);
		expect(coins.length).to.equal(COUNT);
		takeBack(c, theirs);
		await advanced(c, height + 1);
		await advanced(c, height + 6);
		expect(claimed(c), '5 blocks').to.include.members(coins);
		await advanced(c, height + 7);
		expect(claimed(c)).to.deep.equal([]);
		// The payments go on, and the wallet keeps coins for them.
		expect(kept(c)).to.be.greaterThan(0);
		expect(heldOf(c).length).to.equal(Math.min(kept(c), COUNT));

		// It is in a block after all.
		await mined(c, theirs);
		expect(claimed(c)).to.include.members(coins);
		expect(claimsOn(theirs).map((tx) => tx.toHex())).to.deep.equal(
			claims.map((tx) => tx.toHex())
		);
		taken(c, claims);
	});

	test('hold for good without the rules, as before', async () => {
		const { c, theirs, claimsOn } = await start({ rules: false });
		const height = await mined(c, theirs);
		const coins = coinsOf(claimsOn(theirs));
		takeBack(c, theirs);
		await advanced(c, height + 1);
		await advanced(c, height + 9);
		expect(claimed(c)).to.include.members(coins);
	});

	test('keep no coin once their payments end off the chain', async () => {
		const c = (world = await crowdWorld(s, { R: [] }));
		const { R, S } = c;
		keepRules(c, R);
		const { paymentHash } = offer(c, S, 1_000, 40n);
		await c.w.settle();
		const lift = c.refuseFulfils(R);
		expect(c.w.receiver.node.settleHeldHtlc(paymentHash)).to.equal(true);
		await c.w.settle();
		const state = [...statesOf(c, R).values()].at(-1)!;
		const theirs = Transaction.fromHex(state.members[0].remoteCommitment);
		await mined(c, theirs, PERMISSIVE);
		expect(kept(c), 'a claim waits for a coin').to.be.greaterThan(0);
		takeBack(c, theirs);
		await advanced(c, c.book.tip + 1);
		lift();
		for (let n = 0; n < 3; n++) await advanced(c, c.book.tip + 1);
		expect([...statesOf(c, R).values()].at(-1)!.htlcs, 'open').to.deep.equal(
			[]
		);
		expect(kept(c)).to.equal(0);
		c.fund(R, 200_000);
		await advanced(c, c.book.tip + 1);
		expect(heldOf(c)).to.deep.equal([]);
	});

	test('keep no coin while the funding can never confirm', async () => {
		const { c } = await start();
		const store = c.store(c.R);
		const { id } = c.w.p;
		const coins = kept(c);
		expect(coins).to.be.greaterThan(0);
		const { noteFundingLost } = finalBranchReaders(store)!;
		const funding = Transaction.fromHex(
			store.loadFinalOpening(id)!.fundingTxHex
		).getId();
		expect(noteFundingLost(id, funding, true)).to.equal(true);
		expect(kept(c)).to.equal(0);
		noteFundingLost(id, funding, false);
		expect(kept(c)).to.equal(coins);
	});

	/**
	 * The wallet's first answer is late, so the next pass comes to another
	 * claim while this one still waits for its coin.
	 */
	const overlap = async (
		c: IRaiseWorld,
		tx: Transaction,
		meanwhile: () => void = (): void => undefined
	): Promise<void> => {
		const provider = (c.node(c.R) as Any).fundingProvider;
		const restore = provider.restoreFeeBumpInputs.bind(provider);
		let answer: (() => void) | undefined;
		provider.restoreFeeBumpInputs = async (...asked: Any[]): Promise<Any> => {
			const coins = await restore(...asked);
			if (!answer)
				await new Promise<void>((resolve) => {
					answer = resolve;
				});
			return coins;
		};
		const now = c.mine(tx);
		for (let n = 0; !answer; n++) {
			if (n > 10_000) throw new Error('the wallet was never asked');
			await new Promise(setImmediate);
		}
		meanwhile();
		const next = c.advanceTo(c.book.tip + 1);
		await c.w.settle();
		answer();
		await Promise.all([now, next]);
		await passes(c);
		await advanced(c, c.book.tip + 1);
	};
	const eachOnce = (c: IRaiseWorld, all: readonly Transaction[]): void => {
		expect(all.length).to.equal(COUNT);
		expect(new Set(coinsOf(all)).size, 'coins').to.equal(COUNT);
		taken(c, all);
	};

	test('never have one twice where two passes overlap', async () => {
		const { c, theirs, own, claimsOn } = await start();
		await mined(c, own);
		takeBack(c, own);
		await overlap(c, theirs);
		eachOnce(c, claimsOn(theirs));
	});

	test("never have one twice on this side's own, where the second pass cannot read the first claim", async () => {
		const { c, theirs, own, claimsOn } = await start();
		await mined(c, theirs);
		takeBack(c, theirs);
		const backend = (c.node(c.R) as Any)._chainBackend;
		const listUnspent = backend.listUnspent.bind(backend);
		let asked = '';
		let refuse = false;
		backend.listUnspent = async (script: string): Promise<Any> => {
			if (refuse && script === asked) {
				refuse = false;
				throw new Error('test: no answer');
			}
			if (!refuse) asked = script;
			return listUnspent(script);
		};
		await overlap(c, own, () => {
			refuse = true;
		});
		eachOnce(c, claimsOn(own));
	});
});
