/**
 * Under mainnet's rules, the coins of an opening or a splice whose funding can
 * never confirm, since something else spent one of its inputs. The wallet's own
 * inputs and the coins of a child on its commitment are let go once that other
 * spend is 6 blocks deep and its block is proved. They are set aside again when
 * a reorganisation takes the spend back. Only the hold ends: the record, the
 * watch and what goes to the server at each tip stay as they were.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { computeScriptHash } from '../../src/lightning/chain/chain-watcher';
import { AssetSpliceTipChangedError } from '../../src/lightning/chain/asset-splice-inclusion';
import { unansweredRead } from '../../src/lightning/chain/unanswered-read';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { conversionInit } from './helpers/conversion-managers';
import {
	exitWorld,
	idle,
	sent,
	told,
	type ExitWorld,
	type IExitWorldOptions
} from './helpers/final-exit-world';

const GONE = 'bad-txns-inputs-missingorspent';

const frozen = (w: ExitWorld): string[] =>
	w.fees.wallet.listFrozenUtxos!().map((u) => `${u.tx_hash}:${u.tx_pos}`);

/** A transaction of somebody else, or of this wallet elsewhere, that spends these. */
const spendOf = (...outpoints: string[]): Transaction => {
	const tx = new Transaction();
	tx.version = 2;
	for (const outpoint of outpoints) {
		const [txid, index] = outpoint.split(':');
		tx.addInput(Buffer.from(txid, 'hex').reverse(), Number(index));
	}
	tx.addOutput(Buffer.concat([Buffer.of(0, 20), Buffer.alloc(20, 9)]), 900);
	return tx;
};

/** The lines of the log about coins that wait for a proof. */
const heldLines = (w: ExitWorld): Record<string, unknown>[] =>
	w.logs
		.filter(({ action }) => action === 'coins_held_unproven')
		.map(({ data }) => data);

/** How often the history of what output 0 of `tx` pays is asked for, from now on. */
const readsOf = (w: ExitWorld, tx: Transaction): (() => number) => {
	const { backend } = w.started!;
	const hash = computeScriptHash(tx.outs[0].script);
	const read = backend.getScriptHashHistory.bind(backend);
	let times = 0;
	backend.getScriptHashHistory = (script): ReturnType<typeof read> => {
		if (script === hash) times++;
		return read(script);
	};
	return () => times;
};

/** The server does not take what spends an output that is gone. */
const refuse = (w: ExitWorld): void => {
	w.refuse = (): string => GONE;
	w.refusePackage = (): string => GONE;
};

let s: Scratch;
before((): void => {
	conversionInit();
});
beforeEach((): void => {
	s = scratch('final-lost-funding-');
});
afterEach((): void => s.release());

describe("Mainnet's rules: the coins of an opening that can never confirm", function () {
	this.timeout(180_000);

	/** What the opening spends of each side, on the chain. The wallet lists its own. */
	const inputsOf = (w: ExitWorld): { own: Transaction; peers: Transaction } => {
		const [own, peers] = w.store
			.loadFinalOpening(w.id)!
			.inputs.map(({ prevTxHex }) => Transaction.fromHex(prevTxHex));
		for (const tx of [own, peers]) w.inBlock(tx, 100);
		const { wallet } = w.fees;
		const list = wallet.listUtxos!.bind(wallet);
		const [any] = list();
		wallet.listUtxos = (): ReturnType<typeof list> => [
			...list(),
			...(w.chain.output(own.getId(), 0)
				? [
						{
							...any,
							tx_hash: own.getId(),
							tx_pos: 0,
							value: own.outs[0].value,
							height: 100
						}
				  ]
				: [])
		];
		return { own, peers };
	};

	interface ILost {
		w: ExitWorld;
		/** The wallet's own input of the opening. */
		own: string;
		/** The coin of the exit's child. */
		child: string;
		/** The peer's input, and what spends it in the block of the height `at`. */
		peers: Transaction;
		spend: Transaction;
		at: number;
	}

	/**
	 * The opening's funding waits, and this side has asked for its exit, whose
	 * child holds a coin. Then a block has another spend of the peer's input.
	 */
	const lost = async ({
		proves = true,
		...options
	}: Partial<IExitWorldOptions> & {
		proves?: boolean;
	} = {}): Promise<ILost> => {
		const w = exitWorld(s, {
			rules: true,
			reserves: true,
			unfunded: true,
			packages: 'taken',
			estimate: 15,
			coins: [200_000],
			...options
		});
		const { own, peers } = inputsOf(w);
		if (proves) w.proveBlocks();
		await w.start();
		await w.block();
		expect(w.forceClose()).to.deep.equal({ ok: true });
		await idle();
		const [made] = w.children(w.take(), w.ours);
		const coin = made?.tx.ins[1];
		w.forgetAll();
		refuse(w);
		const spend = spendOf(peers.getId() + ':0');
		const at = w.chain.height + 1;
		w.inBlock(spend, at);
		await w.block();
		return {
			w,
			own: own.getId() + ':0',
			child: coin
				? Buffer.from(coin.hash).reverse().toString('hex') + ':' + coin.index
				: '',
			peers,
			spend,
			at
		};
	};

	it('are free once the other spend is 6 blocks deep, and not before', async () => {
		const { w, own, child, at } = await lost();
		await w.block(5);
		expect(w.chain.height - at).to.equal(5);
		expect(frozen(w)).to.have.members([own, child]);
		await w.block();
		expect(frozen(w)).to.deep.equal([]);
		await w.block(3);
		expect(frozen(w), 'and stay so').to.deep.equal([]);
	});

	for (const generation of [1, 3] as const)
		it(`are free in a wallet of generation ${generation} too, which has no child`, async () => {
			const { w, own, child } = await lost({ generation });
			expect(child).to.equal('');
			await w.block(5);
			expect(frozen(w)).to.deep.equal([own]);
			await w.block();
			expect(frozen(w)).to.deep.equal([]);
			expect(
				told(w.take()).filter((line) => !line.endsWith(GONE)),
				'nothing but the refusals of the server'
			).to.deep.equal([]);
		});

	it('are all that changes: the same goes to the server, and the record stands', async () => {
		const { w } = await lost();
		const record = (): unknown => ({
			opening: w.store.loadFinalOpening(w.id),
			daemon: w.store.loadFinalDaemonOpenings(),
			exits: w.store.loadFinalFundingExits(w.id),
			asked: w.store.finalOpeningExitRequested(w.id),
			row: { ...w.row }
		});
		const watches = (): string[] => {
			const { chainWatcher } = w.started!.node as unknown as {
				chainWatcher: { watchedFundings: Map<string, unknown> };
			};
			return [...chainWatcher.watchedFundings.keys()];
		};
		await w.block(4);
		w.take();
		await w.block();
		const [before, sends, watched] = [record(), sent(w.take()), watches()];
		expect(sends).to.include.members(['the funding', 'our commitment']);
		await w.block();
		expect(frozen(w)).to.deep.equal([]);
		w.take();
		await w.block();
		expect(sent(w.take())).to.deep.equal(sends);
		expect(record()).to.deep.equal(before);
		expect(watches()).to.deep.equal(watched);
	});

	it('are set aside at a start until the server has answered', async () => {
		const { w, own, child, peers } = await lost();
		await w.block(6);
		expect(frozen(w)).to.deep.equal([]);
		w.leaveUnread(peers, 0, ['getScriptHashHistory']);
		w.stop();
		await w.start();
		expect(frozen(w)).to.have.members([own, child]);
		w.answerAll();
		await w.block();
		expect(frozen(w)).to.deep.equal([]);
	});

	it('are set aside again when a reorganisation takes the other spend back', async () => {
		const { w, own, child, spend } = await lost();
		await w.block(6);
		expect(frozen(w)).to.deep.equal([]);
		w.forget(spend.getId());
		await w.block();
		expect(frozen(w)).to.have.members([own, child]);
		// And once more, for good.
		w.inBlock(spend, w.chain.height);
		await w.block(5);
		expect(frozen(w)).to.have.members([own, child]);
		await w.block();
		expect(frozen(w)).to.deep.equal([]);
	});

	it('are for the child of the exit alone when the funding confirms after all', async () => {
		const { w, child, spend } = await lost();
		await w.block(6);
		expect(frozen(w)).to.deep.equal([]);
		w.forget(spend.getId());
		w.refuse = undefined;
		w.refusePackage = undefined;
		w.take();
		w.inBlock(w.funding, w.chain.height);
		await w.block();
		expect(sent(w.take())).to.include('child of our commitment');
		expect(frozen(w)).to.deep.equal([child]);
		expect([...w.provider.heldSponsorCoins()]).to.include(child);
		expect(w.chain.mempool.has(w.ours.getId())).to.equal(true);
	});

	for (const back of [false, true])
		it(`are asked for no more once they were used, ${
			back ? 'also when the other spend is taken back' : 'nor is another coin'
		}`, async () => {
			const { w, own, child, spend } = await lost({
				coins: [200_000, 150_000]
			});
			await w.block(6);
			expect(frozen(w)).to.deep.equal([]);
			w.inBlock(spendOf(own, child), w.chain.height);
			if (back) w.forget(spend.getId());
			w.take();
			await w.block(3);
			expect(frozen(w)).to.deep.equal([]);
			w.stop();
			await w.start();
			await w.block(3);
			expect(frozen(w)).to.deep.equal([]);
			// The server refuses the funding and the exit, as it did before.
			expect(
				told(w.take()).filter((line) => !line.includes('BROADCAST_FAILED'))
			).to.deep.equal([]);
		});

	it('stay set aside where the server proves no block, with one line in the log', async () => {
		const { w, own, child } = await lost({ proves: false });
		await w.block(5);
		expect(heldLines(w)).to.deep.equal([]);
		await w.block(4);
		expect(frozen(w)).to.have.members([own, child]);
		expect(heldLines(w)).to.deep.equal([
			{
				channelId: w.id,
				fundingTxid: w.funding.getId(),
				reason: 'No proof of a block from this server'
			}
		]);
	});

	it('stay set aside where the block is not proved, until it is', async () => {
		const { w, own, child } = await lost();
		const proof = w.proof!;
		w.proof = async (): Promise<never> => {
			throw new Error('claims too little work');
		};
		await w.block(8);
		expect(frozen(w)).to.have.members([own, child]);
		expect(heldLines(w).map(({ reason }) => reason)).to.deep.equal([
			'claims too little work'
		]);
		w.proof = async (txid, height): ReturnType<typeof proof> => ({
			...(await proof(txid, height)),
			confirmations: 6
		});
		await w.block();
		expect(frozen(w), 'not as deep as the server says').to.have.members([
			own,
			child
		]);
		w.proof = proof;
		await w.block();
		expect(frozen(w)).to.deep.equal([]);
	});

	for (const [name, error] of [
		['has no answer', (): Error => unansweredRead(new Error('busy'))],
		['is of an older tip', (): Error => new AssetSpliceTipChangedError()]
	] as const)
		it(`wait for the next tip where the proof ${name}, and no line says so`, async () => {
			const { w, own, child } = await lost();
			const proof = w.proof!;
			w.proof = async (): Promise<never> => {
				throw error();
			};
			await w.block(7);
			expect(frozen(w)).to.have.members([own, child]);
			w.proof = proof;
			await w.block();
			expect(frozen(w)).to.deep.equal([]);
			expect(heldLines(w)).to.deep.equal([]);
		});

	it('do not change while the history of an input has no answer', async () => {
		const { w, own, child, peers, spend } = await lost();
		w.leaveUnread(peers, 0, ['getScriptHashHistory']);
		await w.block(8);
		expect(frozen(w)).to.have.members([own, child]);
		w.answerAll();
		await w.block();
		expect(frozen(w)).to.deep.equal([]);
		w.leaveUnread(peers, 0, ['getScriptHashHistory']);
		w.forget(spend.getId());
		await w.block(2);
		expect(frozen(w)).to.deep.equal([]);
		w.answerAll();
		await w.block();
		expect(frozen(w)).to.have.members([own, child]);
	});

	it('stay set aside for a transaction that does not spend the input', async () => {
		const { w, own, child, peers, spend } = await lost();
		w.forget(spend.getId());
		// From the output beside it, to the same script, and what spends that, both deep.
		const other = spendOf(peers.getId() + ':1');
		other.outs[0].script = peers.outs[0].script;
		const from = spendOf(other.getId() + ':0');
		w.inBlock(other, w.chain.height);
		w.inBlock(from, w.chain.height);
		// The server's word alone makes this one spend it.
		const { backend } = w.started!;
		const read = backend.getScriptHashHistory.bind(backend);
		const hash = computeScriptHash(peers.outs[0].script);
		const lie = 'cd'.repeat(32);
		backend.getScriptHashHistory = async (script): ReturnType<typeof read> => [
			...(await read(script)),
			...(script === hash ? [{ txid: lie, height: 110 }] : [])
		];
		const get = backend.getTransaction.bind(backend);
		backend.getTransaction = async (txid): Promise<Buffer> =>
			txid === lie ? spend.toBuffer() : get(txid);
		await w.block(8);
		expect(frozen(w)).to.have.members([own, child]);
		expect(heldLines(w)).to.deep.equal([]);
	});

	it('are asked after once at each tip', async () => {
		const { w, peers } = await lost();
		const reads = readsOf(w, peers);
		for (const n of [1, 2, 3]) {
			await w.block();
			await w.minute();
			await w.minute();
			expect(reads()).to.equal(n);
		}
		// And no more once the server has the funding.
		w.inBlock(w.funding, w.chain.height);
		await w.block(3);
		expect(reads()).to.equal(3);
	});

	it('are held as before without the rules, and nothing asks', async () => {
		const { w, own, peers } = await lost({ rules: false });
		const reads = readsOf(w, peers);
		await w.block(9);
		expect(reads()).to.equal(0);
		expect(frozen(w)).to.deep.equal([own]);
	});
});

describe("Mainnet's rules: the coins of a splice that can never confirm", function () {
	this.timeout(180_000);

	const world = (options: Partial<IExitWorldOptions> = {}): ExitWorld => {
		const w = exitWorld(s, {
			rules: true,
			reserves: true,
			packages: 'taken',
			estimate: 15,
			coins: [200_000],
			...options
		});
		w.proveBlocks();
		return w;
	};
	const spliced = (w: ExitWorld): string[] => [
		...w.store.loadFinalSpliceWalletOutpoints()
	];

	it('are free once a spend of one of them is 6 blocks deep, and the channel goes on', async () => {
		const w = world();
		const coins = [20_000, 30_000].map((sat) => w.fees.fund(sat));
		const [kept, used] = coins.map((tx) => tx.getId() + ':0');
		const splice = await w.splice(false, coins);
		await w.start();
		await w.block();
		const { state } = w.row;
		expect(w.chain.mempool.has(splice.getId())).to.equal(true);
		w.forgetAll();
		refuse(w);
		await w.block();
		expect(frozen(w)).to.have.members([kept, used]);
		const spend = spendOf(used);
		w.inBlock(spend, w.chain.height + 1);
		await w.block(6);
		expect(frozen(w)).to.deep.equal([kept]);
		await w.block();
		expect(frozen(w)).to.deep.equal([]);
		expect(spliced(w)).to.deep.equal([]);
		const [attempt] = w.store.loadFinalSpliceAttempts(w.id);
		expect(attempt.aborted).to.equal(undefined);
		expect(w.row.state).to.equal(state);
		w.forget(spend.getId());
		await w.block();
		expect(frozen(w)).to.have.members([kept, used]);
	});

	for (const paid of [false, true])
		it(`are free with those of a child on it, ${
			paid
				? 'but for one that pays for an exit on its parent too'
				: 'while an exit on its parent waits'
		}`, async () => {
			const w = world();
			const coin = w.fees.fund(30_000);
			await w.splice(false, [coin]);
			await w.start();
			await w.block();
			w.take();
			expect(w.forceClose()).to.deep.equal({ ok: true });
			await idle();
			const [, exit] = w.known.find(
				([name]) => name === "the splice's commitment"
			)!;
			const [{ tx }] = w.children(w.take(), exit);
			const { hash, index } = tx.ins[1];
			const child = Buffer.from(hash).reverse().toString('hex') + ':' + index;
			// At the lowest rate the exit on the parent needs no child.
			if (!paid) w.estimate.satPerVbyte = 1;
			w.forgetAll();
			w.refuse = w.refusePackage = (each): string | undefined => {
				if (each.getId() !== w.ours.getId()) return GONE;
				return paid ? 'min relay fee not met' : undefined;
			};
			w.inBlock(spendOf(coin.getId() + ':0'), w.chain.height + 1);
			await w.block(6);
			expect(frozen(w)).to.deep.equal([child]);
			await w.block();
			expect(frozen(w)).to.deep.equal(paid ? [child] : []);
			expect(w.chain.mempool.has(w.ours.getId())).to.equal(!paid);
		});

	it('are free where it is the opening that can never confirm', async () => {
		const w = world({ unfunded: true });
		const coin = w.fees.fund(30_000);
		const own = coin.getId() + ':0';
		await w.splice(false, [coin]);
		const [, peers] = w.store
			.loadFinalOpening(w.id)!
			.inputs.map(({ prevTxHex }) => Transaction.fromHex(prevTxHex));
		w.inBlock(peers, 100);
		refuse(w);
		await w.start();
		const spend = spendOf(peers.getId() + ':0');
		w.inBlock(spend, w.chain.height + 1);
		await w.block(6);
		expect(frozen(w)).to.deep.equal([own]);
		await w.block(2);
		expect(frozen(w)).to.deep.equal([]);
		w.forget(spend.getId());
		await w.block(2);
		expect(frozen(w)).to.deep.equal([own]);
	});

	it('stay with it while nothing else spends them, also when the server drops it', async () => {
		const w = world();
		const coin = w.fees.fund(30_000);
		const own = [coin.getId() + ':0'];
		const splice = await w.splice(false, [coin]);
		await w.start();
		w.forgetAll();
		refuse(w);
		await w.block(8);
		expect(frozen(w)).to.deep.equal(own);
		// Its own spend of the coin is no other.
		w.inBlock(splice, w.chain.height);
		await w.block(8);
		expect(spliced(w)).to.deep.equal(own);
	});
});
