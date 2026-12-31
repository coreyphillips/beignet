/**
 * How long the coins of a child are set aside when its commitment leaves the
 * server and the channel goes on. No block can have it for now, so they are
 * free 6 blocks after the first that shows no commitment. A server without an
 * answer says nothing of it. A commitment that comes back has them again, and
 * so has an exit that this side asks for.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { finalBranchReaders } from '../../src/lightning/storage/final-branch-readers';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { conversionInit } from './helpers/conversion-managers';
import {
	exitWorld,
	frozen,
	given,
	idle,
	owing,
	spendOf,
	type ExitWorld
} from './helpers/final-exit-world';

const OURS = 'our commitment';
/** Without a payment the peer's old commitment is its present one. */
const THEIRS = "the peer's old commitment";
const ON_SPLICE = "the peer's commitment on the splice";

/** The wallet's coins that a child spends beside the anchor. */
const coinsOf = (tx: Transaction): string[] =>
	tx.ins
		.slice(1)
		.map(
			({ hash, index }) =>
				Buffer.from(hash).reverse().toString('hex') + ':' + index
		);
const childrenIn = (w: ExitWorld, parent: string): Transaction[] =>
	w
		.take()
		.filter(({ what }) => what.endsWith(`child of ${parent}`))
		.map(({ tx }) => tx!);
const idsOf = (all: readonly Transaction[]): string[] =>
	all.map((tx) => tx.getId());

describe("Mainnet's rules: the coins of a child whose commitment has left the server", function () {
	this.timeout(180_000);
	let s: Scratch;
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('final-exit-hold-ends-');
	});
	afterEach((): void => s.release());

	const world = (
		coins: readonly number[] = [200_000],
		reserves = false
	): ExitWorld =>
		exitWorld(s, {
			rules: true,
			packages: 'taken',
			estimate: 15,
			coins,
			reserves
		});

	/** The server shows `commitment`, which gets a child of this side. */
	const shown = async (
		w: ExitWorld,
		commitment: Transaction,
		name: string
	): Promise<Transaction> => {
		w.take();
		w.chain.admit(commitment);
		await idle();
		const [child] = childrenIn(w, name);
		expect(coinsOf(child), name).to.have.length(1);
		expect(frozen(w)).to.include.members(coinsOf(child));
		return child;
	};

	/** The peer's commitment had a child, and one block has passed without it. */
	const left = async (
		coins?: readonly number[],
		reserves?: boolean
	): Promise<{ w: ExitWorld; child: Transaction; held: string[] }> => {
		const w = world(coins, reserves);
		await w.start();
		await w.block(1);
		const child = await shown(w, w.peers, THEIRS);
		w.forgetAll();
		await w.block(1);
		return { w, child, held: coinsOf(child) };
	};

	it('are free 6 blocks after the first that shows none', async () => {
		const { w, held } = await left();
		await w.block(5);
		expect(frozen(w), '5 blocks').to.include.members(held);
		await w.block(1);
		expect(frozen(w)).to.deep.equal([]);
		await w.block(3);
		expect(frozen(w), 'and stay so').to.deep.equal([]);
	});

	it('are free also where the wallet runs for a moment now and then', async () => {
		const { w, held } = await left();
		w.stop();
		w.chain.height += 5;
		await w.start();
		expect(frozen(w), '5 blocks').to.include.members(held);
		w.stop();
		w.chain.height += 1;
		await w.start();
		expect(frozen(w)).to.deep.equal([]);
	});

	it('wait for an answer of the server', async () => {
		const { w, held } = await left();
		w.leaveUnread(w.funding, w.fundingIndex);
		await w.block(9);
		expect(frozen(w)).to.include.members(held);
		w.answerAll();
		await w.block(1);
		expect(frozen(w)).to.deep.equal([]);
	});

	it('wait for one at a start as well', async () => {
		const { w, held } = await left();
		w.stop();
		w.chain.height += 9;
		w.leaveUnread(w.funding, w.fundingIndex);
		await w.start();
		await w.block(1);
		expect(frozen(w)).to.include.members(held);
		w.answerAll();
		await w.block(1);
		expect(frozen(w)).to.deep.equal([]);
	});

	it('are counted anew when it comes back meanwhile', async () => {
		const { w, child, held } = await left();
		await w.block(3);
		expect(idsOf([await shown(w, w.peers, THEIRS)])).to.deep.equal(
			idsOf([child])
		);
		w.forgetAll();
		await w.block(6);
		expect(frozen(w), '5 blocks').to.include.members(held);
		await w.block(1);
		expect(frozen(w)).to.deep.equal([]);
	});

	it('go with the same child when it comes back, though an attempt that is over names them', async () => {
		const w = world();
		const [{ tx_hash, tx_pos }] = w.fees.wallet.listUtxos!();
		const coin = `${tx_hash}:${tx_pos}`;
		w.prepare = (node): void => {
			const owes = node as unknown as {
				coinsOwed(all?: boolean): Set<string>;
			};
			const read = owes.coinsOwed.bind(node);
			// Nothing sets the coin aside for it any more, so the child could take it.
			owes.coinsOwed = (all): Set<string> => {
				const owed = read(all);
				return all ? owed.add(coin) : owed;
			};
		};
		await w.start();
		await w.block(1);
		const child = await shown(w, w.peers, THEIRS);
		expect(coinsOf(child)).to.deep.equal([coin]);
		w.forgetAll();
		await w.block(1);
		expect(idsOf([await shown(w, w.peers, THEIRS)])).to.deep.equal(
			idsOf([child])
		);
	});

	it('pay for it again when it comes back later', async () => {
		const { w, child, held } = await left();
		await w.block(7);
		expect(frozen(w)).to.deep.equal([]);
		expect(idsOf([await shown(w, w.peers, THEIRS)])).to.deep.equal(
			idsOf([child])
		);
		expect(w.chain.mempool.has(child.getId())).to.equal(true);
		// And as before once a block has it.
		await w.mine();
		await w.block(5);
		expect(w.store.loadMetadataByPrefix('final-quiet/')).to.deep.equal([]);
		expect(coinsOf(child)).to.deep.equal(held);
	});

	it('leave it to another coin where they were spent meanwhile', async () => {
		const { w, held } = await left([200_000, 150_000]);
		await w.block(7);
		expect(frozen(w)).to.deep.equal([]);
		const [txid, index] = held[0].split(':');
		const spend = new Transaction();
		spend.addInput(Buffer.from(txid, 'hex').reverse(), Number(index));
		spend.addOutput(w.peers.outs[0].script, 100_000);
		w.inBlock(spend, w.chain.height);
		const next = await shown(w, w.peers, THEIRS);
		expect(coinsOf(next)).to.not.deep.equal(held);
		expect(w.chain.mempool.has(next.getId())).to.equal(true);
	});

	it('stay set aside while an exit that this side asked for waits', async () => {
		const { w, held } = await left();
		w.floor = 1000;
		expect(w.forceClose()).to.deep.equal({ ok: true });
		await idle();
		await w.block(10);
		expect(frozen(w)).to.include.members(held);
	});

	it('stay set aside also while the store cannot give that exit', async () => {
		const { w, held } = await left();
		w.floor = 1000;
		expect(w.forceClose()).to.deep.equal({ ok: true });
		await idle();
		const { store } = w;
		const one = store.loadFinalDaemonOpening.bind(store);
		const all = store.loadFinalDaemonOpenings.bind(store);
		// What counts the coins that are held reads the list of all channels.
		let listing = false;
		store.loadFinalDaemonOpening = (id): ReturnType<typeof one> => {
			if (!listing) throw new Error('test: no read');
			return one(id);
		};
		store.loadFinalDaemonOpenings = (): ReturnType<typeof all> => {
			listing = true;
			try {
				return all();
			} finally {
				listing = false;
			}
		};
		w.take();
		await w.block(10);
		expect(w.sends()).to.not.include(OURS);
		expect(frozen(w)).to.include.members(held);
		store.loadFinalDaemonOpening = one;
		await w.block(1);
		expect(w.sends()).to.include(OURS);
	});

	it('pay for an exit that this side asks for once they are free', async () => {
		const { w, held } = await left();
		await w.block(7);
		w.take();
		// The server takes the exit only with a child.
		w.floor = 12;
		expect(w.forceClose()).to.deep.equal({ ok: true });
		await idle();
		const [next] = childrenIn(w, OURS);
		expect(next && coinsOf(next)).to.deep.equal(held);
		expect(w.chain.mempool.has(w.ours.getId())).to.equal(true);
		w.forgetAll();
		w.floor = 1000;
		await w.block(10);
		expect(frozen(w)).to.include.members(held);
	});

	for (const dropped of [false, true])
		it(`are free also on a splice that ${
			dropped ? 'is gone as well' : 'waits still'
		}`, async () => {
			const w = world();
			const splice = await w.splice();
			const theirs = w.pair.stores[1]
				.loadFinalFundingExits(w.id)
				.map(({ exit }) => Transaction.fromBuffer(exit))
				.find((tx) => tx.ins[0].hash.equals(splice.getHash()))!;
			w.known.push([ON_SPLICE, theirs]);
			await w.start();
			await w.block(2);
			const child = await shown(w, theirs, ON_SPLICE);
			if (dropped) {
				w.forgetAll();
				w.refuse = (tx): string | undefined =>
					tx.getId() === splice.getId() ? 'missingorspent' : undefined;
			} else {
				w.forget(child.getId());
				w.forget(theirs.getId());
			}
			await w.block(6);
			expect(frozen(w), '5 blocks').to.include.members(coinsOf(child));
			await w.block(1);
			expect(w.chain.mempool.has(splice.getId())).to.equal(!dropped);
			expect(frozen(w)).to.deep.equal([]);
		});

	describe('that something else has since', () => {
		type Owner = (w: ExitWorld, coin: string) => void;
		const funding: Owner = (w, coin) => {
			w.prepare = owing(spendOf(coin));
			w.prepare(w.started!.node);
		};
		const opening: Owner = ({ store }, coin) => {
			const readers = finalBranchReaders(store)!;
			const read = readers.fundableOpenings.bind(readers);
			readers.fundableOpenings = (): ReturnType<typeof read> => {
				const [one] = read();
				return [
					one,
					{
						...one,
						fundingTxHex: spendOf(coin).toHex(),
						inputs: [{ ...one.inputs[0], isLocal: true }]
					}
				];
			};
		};
		const splice: Owner = ({ store }, coin) => {
			const read = store.loadFinalSpliceWalletOutpoints.bind(store);
			store.loadFinalSpliceWalletOutpoints = (how): Set<string> =>
				read(how).add(coin);
		};

		const owned = async (
			by = funding,
			coins?: readonly number[]
		): Promise<{ w: ExitWorld; held: string[] }> => {
			const { w, held } = await left(coins, true);
			await w.block(6);
			expect(frozen(w)).to.deep.equal([]);
			by(w, held[0]);
			await w.block(1);
			expect(frozen(w)).to.deep.equal(held);
			return { w, held };
		};

		for (const busy of [false, true])
			it(`stay with a signed funding at a start${
				busy ? ' with a busy server' : ''
			}`, async () => {
				const { w, held } = await owned();
				w.stop();
				if (busy) w.leaveUnread(w.funding, w.fundingIndex);
				await w.start();
				if (busy) {
					w.answerAll();
					await w.minute();
				}
				expect(frozen(w)).to.deep.equal(held);
				expect(await given(w, 20_000n), 'an opening').to.deep.equal([]);
				await w.block(2);
				expect(frozen(w)).to.deep.equal(held);
			});

		it('are not let go in between where a read of what is owed has failed', async () => {
			const { w, held } = await owned(funding, [200_000, 150_000]);
			await shown(w, w.peers, THEIRS);
			const { wallet } = w.fees;
			const unfreeze = wallet.unfreezeUtxoIfTagged!.bind(wallet);
			const letGo: string[] = [];
			wallet.unfreezeUtxoIfTagged = (coin): ReturnType<typeof unfreeze> => {
				letGo.push(coin.txid + ':' + coin.index);
				return unfreeze(coin);
			};
			let fails = true;
			Object.assign(w.started!.node, {
				swapLedger: {
					unresolved: (): [] => {
						if (fails) throw new Error('the disk fails');
						return [];
					}
				}
			});
			await w.block();
			fails = false;
			await w.block();
			expect(letGo).to.not.include(held[0]);
			expect(frozen(w)).to.include.members(held);
		});

		for (const [name, by] of [
			['a signed funding', funding],
			['a final opening', opening],
			['a final splice', splice]
		] as const) {
			it(`stay with ${name} when the commitment comes back, which has another one`, async () => {
				const { w, held } = await owned(by, [200_000, 150_000]);
				const child = await shown(w, w.peers, THEIRS);
				expect(coinsOf(child)).to.not.deep.equal(held);
				expect(w.chain.mempool.has(child.getId())).to.equal(true);
				expect(frozen(w)).to.include.members([...held, ...coinsOf(child)]);
				await w.block(2);
				expect(frozen(w)).to.include.members(held);
			});

			it(`stay with ${name} also where the commitment that comes back has none then`, async () => {
				const { w, held } = await owned(by);
				w.take();
				w.chain.admit(w.peers);
				await idle();
				await w.block(2);
				expect(childrenIn(w, THEIRS)).to.deep.equal([]);
				expect(frozen(w)).to.deep.equal(held);
			});
		}
	});

	it('leave no line in the store for a channel without a child', async () => {
		const w = world();
		await w.start();
		await w.block(8);
		expect(w.store.loadMetadataByPrefix('final-quiet/')).to.deep.equal([]);
	});
});
