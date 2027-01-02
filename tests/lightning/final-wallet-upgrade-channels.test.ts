/**
 * An existing wallet with an open channel becomes one that can hold assets:
 * the same node, and the channel comes back and pays both ways, whatever was
 * under way in it. Two whole nodes over databases, each on a fake chain that
 * judges what they publish.
 */
import { payments } from 'bitcoinjs-lib';
import { expect } from 'chai';
import { ChannelState } from '../../src/lightning/channel/types';
import { getPublicKey } from '../../src/lightning/crypto/ecdh';
import { Feature, FeatureFlags } from '../../src/lightning/features/flags';
import { decode, encode } from '../../src/lightning/invoice';
import { PaymentStatus } from '../../src/lightning/node/types';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { conversionInit } from './helpers/conversion-managers';
import { existingNodes, type IExistingNodes } from './helpers/existing-wallet';

const ELSEWHERE = payments.p2wpkh({
	pubkey: getPublicKey(Buffer.alloc(32, 99))
}).output!;

describe('An existing wallet with a channel that is upgraded', function () {
	this.timeout(120_000);
	let s: Scratch;
	const lives: IExistingNodes[] = [];
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('existing-wallet-');
	});
	afterEach((): void => {
		for (const live of lives.splice(0)) live.close();
		s.release();
	});

	const opened = async (): Promise<IExistingNodes> => {
		const live = await existingNodes(s);
		lives.push(live);
		const paid = live.pay(0, 100_000);
		await live.pump();
		expect(paid.status()).to.equal(PaymentStatus.COMPLETED);
		return live;
	};
	/** A payment each way, and what both have after it. */
	const payBothWays = async (live: IExistingNodes): Promise<void> => {
		const [before] = live.agree();
		const paid = [live.pay(0, 3_000), live.pay(1, 1_000)];
		await live.pump();
		for (const each of paid)
			expect(each.status()).to.equal(PaymentStatus.COMPLETED);
		const [after] = live.agree();
		expect(after - before).to.equal(-2_000_000n);
	};

	for (const sides of [[0], [1], [0, 1]] as (0 | 1)[][])
		it(`comes back and pays both ways, side ${sides.join(
			' and '
		)} upgraded`, async () => {
			const live = await opened();
			const ids = live.nodes.map(({ node }) => node.getNodeId());
			const had = live.agree();
			for (const i of sides) live.upgrade(i);
			await live.meet();
			expect(live.nodes.map(({ node }) => node.getNodeId())).to.deep.equal(ids);
			expect(live.agree()).to.deep.equal(had);
			await payBothWays(live);
		});

	it('goes on with a payment that is held on either side', async () => {
		const live = await opened();
		const held = [live.pay(0, 20_000, true), live.pay(1, 5_000, true)];
		const back = [live.pay(0, 7_000, true), live.pay(1, 4_000, true)];
		await live.pump();
		const [had] = live.agree();
		live.upgrade(0);
		live.upgrade(1);
		await live.meet();
		for (const each of [...held, ...back])
			expect(each.status()).to.equal(PaymentStatus.PENDING);
		for (const [from, { hash }] of held.entries())
			expect(live.nodes[1 - from].node.settleHeldHtlc(hash)).to.equal(true);
		for (const [from, { hash }] of back.entries())
			expect(live.nodes[1 - from].node.cancelHoldInvoice(hash)).to.deep.equal({
				htlcsFailed: 1
			});
		await live.pump();
		for (const each of held)
			expect(each.status()).to.equal(PaymentStatus.COMPLETED);
		for (const each of back)
			expect(each.status()).to.equal(PaymentStatus.FAILED);
		// What a payment in flight has is no side's: what came back is side 0's again.
		const [after] = live.agree();
		expect(after - had).to.equal(5_000_000n + 7_000_000n);
		await payBothWays(live);
	});

	it('goes on with a payment whose connection broke after any message', async () => {
		const live = await opened();
		// How many messages a payment takes, when none is lost.
		const from = live.sent.length;
		live.pay(0, 1_000);
		await live.pump();
		const messages = live.sent.length - from;
		expect(messages).to.be.greaterThan(8);
		for (const payer of [0, 1] as const)
			for (let heard = 0; heard < messages; heard++) {
				const [had] = live.agree();
				const start = live.sent.length;
				const paid = live.pay(payer, 1_000);
				await live.pump((): boolean => live.sent.length - start > heard);
				live.upgrade(0);
				live.upgrade(1);
				await live.meet();
				expect(paid.status(), `payer ${payer}, message ${heard}`).to.equal(
					PaymentStatus.COMPLETED
				);
				const [after] = live.agree();
				expect(after - had).to.equal(payer ? 1_000_000n : -1_000_000n);
				live.downgrade(0);
				live.downgrade(1);
				await live.meet();
			}
		await payBothWays(live);
	});

	/** Side 0 takes `sats` out of the ordinary channel. */
	const spliceOut = (live: IExistingNodes, sats: bigint): void => {
		const id = Buffer.from(live.id, 'hex');
		expect(
			live.nodes[0].node.spliceOut(id, sats, 1000, ELSEWHERE)
		).to.deep.equal({ ok: true });
	};
	const states = (live: IExistingNodes): ChannelState[] =>
		live.nodes.map(
			({ node }) => node.getChannel(Buffer.from(live.id, 'hex'))!.state
		);

	it('goes on with a splice that waits for its blocks', async () => {
		const live = await opened();
		const [had] = live.agree();
		spliceOut(live, 50_000n);
		await live.pump();
		expect(live.chain.mempool.size, 'the splice on the chain').to.equal(1);
		expect(states(live)).to.deep.equal([
			ChannelState.SPLICING,
			ChannelState.SPLICING
		]);
		await live.mine();
		live.upgrade(0);
		live.upgrade(1);
		await live.meet();
		expect(states(live)).to.deep.equal([
			ChannelState.SPLICING,
			ChannelState.SPLICING
		]);
		await live.mine(8);
		expect(states(live)).to.deep.equal([
			ChannelState.NORMAL,
			ChannelState.NORMAL
		]);
		const [after] = live.agree();
		// What was taken out, and the fee of its transaction.
		expect(Number(had - after)).to.be.within(50_000_000, 51_000_000);
		await payBothWays(live);
	});

	it('goes on with a splice whose connection broke after any message', async () => {
		const live = await opened();
		const from = live.sent.length;
		spliceOut(live, 10_000n);
		await live.pump();
		const messages = live.sent.length - from;
		expect(messages).to.be.greaterThan(10);
		await live.mine(8);
		const done: boolean[] = [];
		for (let heard = 0; heard < messages; heard++) {
			const [had] = live.agree();
			const start = live.sent.length;
			spliceOut(live, 10_000n);
			await live.pump((): boolean => live.sent.length - start > heard);
			live.upgrade(0);
			live.upgrade(1);
			await live.meet();
			// Both forget a splice that one of them has not signed yet.
			for (const { errors } of live.nodes)
				expect(
					errors.splice(0).filter((e) => !e.startsWith('Remote tx_abort: '))
				).to.deep.equal([]);
			await live.mine(8);
			expect(states(live), `message ${heard}`).to.deep.equal([
				ChannelState.NORMAL,
				ChannelState.NORMAL
			]);
			// It is there on both sides, or on neither.
			const [after] = live.agree();
			done.push(after !== had);
			if (after !== had)
				expect(Number(had - after)).to.be.within(10_000_000, 11_000_000);
			await payBothWays(live);
			live.downgrade(0);
			live.downgrade(1);
			await live.meet();
		}
		// As after a plain restart: once both have signed it, it goes through.
		expect(done.indexOf(true), 'the first that goes on').to.equal(messages - 3);
		expect(done.slice(-3)).to.deep.equal([true, true, true]);
	});

	it('claims what an earlier force close left to wait for', async () => {
		const live = await opened();
		live.nodes[0].node.forceCloseChannel(
			Buffer.from(live.id, 'hex'),
			ELSEWHERE
		);
		await live.pump();
		const [exit] = [...live.chain.mempool.values()].map(({ tx }) => tx);
		expect(exit.outs.map(({ value }) => value)).to.include(100_000);
		await live.mine(2);
		live.upgrade(0);
		live.upgrade(1);
		await live.meet();
		for (let n = 0; n < 4; n++) {
			live.chain.advance(144);
			await live.pump();
		}
		const claimed = new Set(
			[...live.chain.confirmed.values()]
				.flatMap(({ tx }) => tx.ins)
				.filter((i) => i.hash.equals(exit.getHash()))
				.map((i) => i.index)
		);
		// Both balances; an anchor is worth nothing.
		const balances = exit.outs.flatMap((o, i) => (o.value > 330 ? [i] : []));
		expect(balances).to.have.length(2);
		for (const i of balances) expect([...claimed]).to.include(i);
	});

	it('closes its ordinary channel together with the peer', async () => {
		const live = await opened();
		live.upgrade(0);
		live.upgrade(1);
		await live.meet();
		const id = Buffer.from(live.id, 'hex');
		live.nodes[0].node.closeChannel(id, ELSEWHERE);
		await live.pump();
		await live.mine(7);
		expect(states(live)).to.deep.equal([
			ChannelState.CLOSED,
			ChannelState.CLOSED
		]);
	});

	describe('with a final channel beside the ordinary one, to the same peer', () => {
		let live: IExistingNodes;
		let final: string;
		beforeEach(async () => {
			live = await opened();
			const had = live.agree();
			live.upgrade(0);
			live.upgrade(1);
			await live.meet();
			final = await live.openFinal(600_000);
			expect(live.agree()).to.deep.equal(had);
			expect(has()).to.deep.equal([300_000, 600_000]);
		});
		/** What side 0 has in each of the two, in sats. */
		const has = (): number[] =>
			[live.id, final].map((id) =>
				Number(
					live.nodes[0].node.getChannel(Buffer.from(id, 'hex'))!
						.localBalanceMsat / 1000n
				)
			);
		const settled = async (
			from: 0 | 1,
			sats: number,
			status = PaymentStatus.COMPLETED,
			end?: (hash: Buffer) => Promise<void>
		): Promise<void> => {
			const paid = live.pay(from, sats, !!end);
			await live.pump();
			if (end) {
				expect(paid.status()).to.equal(PaymentStatus.PENDING);
				await end(paid.hash);
				await live.pump();
			}
			expect(paid.status(), `${sats} from side ${from}`).to.equal(status);
		};

		it('tells the two apart', () => {
			for (const { node } of live.nodes)
				expect(
					node
						.listChannels()
						.map((c) => [c.channelId.toString('hex'), c.kind, c.assetIds])
				).to.have.deep.members([
					[live.id, 'ordinary', undefined],
					[final, 'final', undefined]
				]);
		});

		it('pays over the final one what the ordinary one does not have', async () => {
			await settled(0, 400_000);
			expect(has()).to.deep.equal([300_000, 200_000]);
			await settled(1, 350_000);
			expect(has()).to.deep.equal([300_000, 550_000]);

			// The same to a payee that takes no payment in parts.
			const { node } = live.nodes[1];
			const made = node.createInvoice({
				amountMsat: 400_000_000n,
				description: 'whole'
			});
			const featureBits = FeatureFlags.empty();
			featureBits.setCompulsory(Feature.TLV_ONION);
			featureBits.setCompulsory(Feature.PAYMENT_SECRET);
			const whole = encode({
				...decode(made.bolt11),
				featureBits,
				privateKey: (node as unknown as { nodePrivkey: Buffer }).nodePrivkey
			});
			const payer = live.nodes[0].node;
			expect(payer.estimatePayment(whole)).to.not.equal(null);
			payer.sendPayment(whole);
			await live.pump();
			expect(payer.getPayment(made.paymentHash)!.status).to.equal(
				PaymentStatus.COMPLETED
			);
			expect(has()).to.deep.equal([300_000, 150_000]);
			live.agree();
		});

		it('pays in parts over both what neither has alone', async () => {
			await settled(0, 850_000);
			expect(has()[0] + has()[1]).to.equal(50_000);
			await settled(1, 750_000);
			const before = has();
			expect(before[0] + before[1]).to.equal(800_000);
			await settled(0, 750_000, PaymentStatus.FAILED, async (hash) => {
				expect(live.nodes[1].node.cancelHoldInvoice(hash)).to.deep.equal({
					htlcsFailed: 2
				});
			});
			expect(has()).to.deep.equal(before);
			await settled(0, 750_000, PaymentStatus.COMPLETED, async (hash) => {
				for (const i of [0, 1] as const) live.restart(i);
				await live.meet();
				expect(live.nodes[1].node.settleHeldHtlc(hash)).to.equal(true);
			});
			expect(has()[0] + has()[1]).to.equal(50_000);
			live.agree();
		});
	});
});
