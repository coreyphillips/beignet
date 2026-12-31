/**
 * How long the coins of a child are set aside where the channel has more than
 * one funding, as while a splice waits. One commitment of a channel at most
 * can ever be in a block, whatever its funding: so a child on one of them can
 * take the coins of a child on another, and the close that is 6 blocks deep
 * lets go of them all. A splice in a block is no close.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { assetAnchorEndedKey } from '../../src/lightning/chain/anchor-children';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { conversionInit } from './helpers/conversion-managers';
import { exitWorld, idle, type ExitWorld } from './helpers/final-exit-world';

const OURS = 'our commitment';
const SPLICES = "the splice's commitment";

/** The wallet's coins that a child spends beside the anchor. */
const coinsOf = (tx: Transaction): string[] =>
	tx.ins
		.slice(1)
		.map(
			({ hash, index }) =>
				Buffer.from(hash).reverse().toString('hex') + ':' + index
		);
const frozen = (w: ExitWorld): string[] =>
	w.fees.wallet.listFrozenUtxos!().map((u) => `${u.tx_hash}:${u.tx_pos}`);

describe("Mainnet's rules: the coins of a child while a splice waits", function () {
	this.timeout(180_000);
	let s: Scratch;
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('final-exit-hold-');
	});
	afterEach((): void => s.release());

	/** A splice waits, and the owner closes by force: the child that goes, for `parent`. */
	const closed = async (
		parent: string,
		{
			start,
			close
		}: Record<string, (w: ExitWorld, splice: Transaction) => void> = {}
	): Promise<{ w: ExitWorld; splice: Transaction; child: Transaction }> => {
		const w = exitWorld(s, {
			rules: true,
			packages: 'taken',
			estimate: 15,
			coins: [200_000]
		});
		const splice = await w.splice();
		start?.(w, splice);
		await w.start();
		await w.block(2);
		close?.(w, splice);
		w.take();
		expect(w.forceClose()).to.deep.equal({ ok: true });
		await idle();
		const [child] = childrenIn(w, parent);
		expect(coinsOf(child), parent).to.have.length(1);
		return { w, splice, child };
	};
	const childrenIn = (w: ExitWorld, parent: string): Transaction[] =>
		w
			.take()
			.filter(({ what }) => what.endsWith(`child of ${parent}`))
			.map(({ tx }) => tx!);

	/** The server does not take the splice, so the exit is on the funding before it. */
	const notTaken = {
		start: (w: ExitWorld, splice: Transaction): void => {
			w.floor = 12;
			w.refuse = (tx): string | undefined =>
				tx.getId() === splice.getId() ? 'min relay fee not met' : undefined;
		}
	};

	/** The child is the splice's, and the funding before it closes instead. */
	const closedBefore = async (): Promise<{ w: ExitWorld; held: string[] }> => {
		const { w, child } = await closed(SPLICES);
		const held = coinsOf(child);
		expect(frozen(w)).to.include.members(held);
		w.forgetAll();
		await w.mine(w.peers);
		return { w, held };
	};

	it('are free once a close on the funding before it is 6 blocks deep', async () => {
		const { w, held } = await closedBefore();
		await w.block(5);
		expect(frozen(w), '6 blocks').to.include.members(held);
		await w.block(2);
		expect(frozen(w)).to.deep.equal([]);
	});

	it('are free also when the wallet was stopped 3 blocks after that close', async () => {
		const { w, held } = await closedBefore();
		await w.block(2);
		w.stop();
		await w.start();
		expect(frozen(w)).to.include.members(held);
		await w.block(6);
		expect(frozen(w)).to.deep.equal([]);
	});

	it('are free also when that close has no anchor of this side', async () => {
		const { w, child } = await closed(SPLICES);
		w.forgetAll();
		const close = new Transaction();
		close.addInput(w.funding.getHash(), w.fundingIndex);
		close.addOutput(w.peers.outs[0].script, 100_000);
		w.inBlock(close, w.chain.height);
		await w.block(5);
		expect(frozen(w), '6 blocks').to.include.members(coinsOf(child));
		await w.block(2);
		expect(frozen(w)).to.deep.equal([]);
	});

	it('are free at the start that finds that close deep', async () => {
		const { w } = await closedBefore();
		w.stop();
		await w.start();
		w.stop();
		w.chain.height += 10;
		await w.start();
		await w.block(1);
		expect(frozen(w)).to.deep.equal([]);
	});

	it('pay at once for the commitment on the funding before it, when the splice falls out', async () => {
		const { w, child } = await closed(SPLICES, {
			close: (world): void => void (world.floor = 12)
		});
		w.forgetAll();
		await w.block(1);
		const [next] = childrenIn(w, OURS);
		expect(next && coinsOf(next)).to.deep.equal(coinsOf(child));
		expect(w.chain.mempool.has(w.ours.getId())).to.equal(true);
	});

	it("pay at once for the splice's commitment, when the splice is in a block after all", async () => {
		const { w, splice, child } = await closed(OURS, notTaken);
		w.forgetAll();
		w.refuse = undefined;
		await w.mine(splice);
		const [next] = childrenIn(w, SPLICES);
		expect(next && coinsOf(next)).to.deep.equal(coinsOf(child));
	});

	it('stay set aside for the commitment that waits, when the splice below it is 6 blocks deep', async () => {
		const { w, splice } = await closed(OURS, notTaken);
		w.forgetAll();
		w.refuse = undefined;
		await w.mine(splice);
		const [next] = childrenIn(w, SPLICES);
		// The server lets go of both, and takes nothing more.
		w.forgetAll();
		w.floor = 1000;
		await w.block(6);
		// The splice ends what went for the funding that it spent, and no other.
		const ended = (tx: Transaction, index: number): boolean =>
			!!w.store.finalSponsoredClaim(
				w.id,
				assetAnchorEndedKey(tx.getId(), index)
			);
		expect(ended(w.funding, w.fundingIndex)).to.equal(true);
		expect(splice.outs.some((_, n) => ended(splice, n))).to.equal(false);
		await w.block(3);
		expect(frozen(w)).to.include.members(coinsOf(next));
	});
});
