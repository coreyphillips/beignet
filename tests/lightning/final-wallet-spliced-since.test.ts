/**
 * A wallet that was put back from a copy of a day before a splice. Its data
 * names no funding but the one that the splice spent, and the peer closes the
 * channel on the funding after it. What is this side's there comes home.
 */
import path from 'path';
import { Transaction } from 'bitcoinjs-lib';
import { expect } from 'chai';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { conversionInit } from './helpers/conversion-managers';
import { existingNodes, type IExistingNodes } from './helpers/existing-wallet';
import { connectManagers, spliceCoin } from './helpers/final-life';
import { copyWallet } from './helpers/wallet-files';

describe('A wallet put back from a copy of before a splice', function () {
	this.timeout(240_000);
	let s: Scratch;
	let live: IExistingNodes;
	beforeEach((): void => {
		conversionInit();
		s = scratch('spliced-since-');
	});
	afterEach((): void => {
		live.close();
		s.release();
	});

	/** Side `mover` runs the copy. `splices` came after it, and then a payment of side 1 where `paid`. */
	const run = async (
		mover: 0 | 1,
		{ splices = 1, paid = false, restarts = false } = {}
	): Promise<{ row: unknown; home: number[] }> => {
		live = await existingNodes(s);
		live.pay(0, 100_000);
		await live.pump();
		live.upgrade(0);
		live.upgrade(1);
		await live.meet();
		const id = Buffer.from(await live.openFinal(600_000), 'hex');
		// The ordinary channel has 300,000 sats, so this takes the final one.
		live.pay(0, 350_000);
		await live.pump();
		const fund = (coin: ReturnType<typeof spliceCoin>): void => {
			live.chain.seed(coin.coin);
			connectManagers(live, coin.provider);
			for (const { node } of live.nodes)
				Object.assign(
					(node as unknown as { fundingProvider: object }).fundingProvider,
					coin.provider,
					{
						quoteSpliceIn: (): object => ({
							feeSats: 200n,
							maxAmountSats: 299_800n,
							spendableSats: 300_000n,
							inputCount: 1
						})
					}
				);
		};
		let old = '';
		live.change(mover, ({ file }) => {
			old = copyWallet(file, path.join(s.dir(), 'elsewhere', 'lightning.db'));
		});
		await live.meet();
		for (let n = 0; n < splices; n++) {
			fund(spliceCoin(300_000 + n));
			expect(live.nodes[0].node.spliceIn(id, 100_000n, 1000).ok).to.equal(true);
			await live.pump();
			await live.mine(7);
		}
		if (paid) live.pay(1, 320_000);
		await live.pump();
		const { localBalanceMsat } = live.nodes[mover].node.getChannel(id)!;
		const mined = new Set(live.chain.confirmed.keys());
		live.change(mover, (wallet) => {
			wallet.file = old;
			wallet.onlyCopy = true;
		});
		await live.meet();
		await live.pump();
		if (restarts) {
			live.restart(mover);
			await live.meet();
		}
		await live.mine(8);
		live.chain.advance(144);
		await live.pump();
		await live.mine(2);
		live.chain.advance(600);
		await live.pump();
		await live.mine(2);
		const { state, localDataLoss, closeStatus } =
			live.nodes[mover].node.getChannel(id)!;
		const { closer, resolution, outputs = [] } = closeStatus ?? {};
		// No commitment of the copy leaves: what it publishes anew spends the close.
		const spent = live.backends[mover].published
			.map((raw) => Transaction.fromHex(raw))
			.filter((tx) => !mined.has(tx.getId()))
			.map(({ ins }) => Buffer.from(ins[0].hash).reverse().toString('hex'));
		expect([...new Set(spent)]).to.deep.equal([closeStatus?.closingTxid]);
		return {
			row: { state, localDataLoss, closer, resolution },
			home: [
				Number(localBalanceMsat / 1000n),
				...outputs.map(({ valueSats }) => Number(valueSats))
			]
		};
	};
	const ENDED = {
		state: 'FORCE_CLOSED',
		localDataLoss: true,
		closer: 'remote',
		resolution: 'resolved'
	};
	/** What the side that opened the channel pays for its commitment: the fee and two anchors. */
	const COST = 1_628;

	for (const [mover, paid, had] of [
		[0, false, 350_000],
		[0, true, 670_000],
		[1, false, 350_000],
		[1, true, 30_000]
	] as [0 | 1, boolean, number][])
		it(`pays side ${mover} what it had${
			paid ? ', after a payment since' : ''
		}`, async () => {
			const { row, home } = await run(mover, { paid });
			expect(row).to.deep.equal(ENDED);
			expect(home).to.deep.equal([had, mover === 0 ? had - COST : had]);
		});

	it('takes a payment from an output of the splice for no close', async () => {
		await run(0);
		const { node } = live.nodes[0];
		const [id] = node
			.listChannels()
			.filter(({ kind }) => kind === 'final')
			.map(({ channelId }) => channelId);
		const before = node.getChannel(id);
		const close = live.chain.confirmed.get(before!.closeStatus!.closingTxid!)!;
		const [{ hash, index }] = close.tx.ins;
		const payment = new Transaction();
		payment.addInput(hash, index);
		payment.addOutput(close.tx.outs[0].script, 50_000);
		node
			.getChannelManager()
			.handleFundingSpent(id, payment, 400, Buffer.alloc(0));
		expect(node.getChannel(id)).to.deep.equal(before);
	});

	it('pays it after a start between the two, and after two splices', async () => {
		const { row, home } = await run(0, { splices: 2, restarts: true });
		expect(row).to.deep.equal(ENDED);
		expect(home).to.deep.equal([450_000, 450_000 - COST]);
	});
});
