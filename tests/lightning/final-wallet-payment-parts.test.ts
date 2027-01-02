/**
 * A payment in parts of which some leave over a final channel, where an
 * ordinary channel to the same peer is there too. What a single payment over a
 * final channel asks before its HTLC leaves, each part asks as well.
 */
import { expect } from 'chai';
import { MessageType } from '../../src/lightning/message/types';
import { PaymentStatus } from '../../src/lightning/node/types';
import type { LightningNode } from '../../src/lightning/node/lightning-node';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { conversionInit } from './helpers/conversion-managers';
import { existingNodes, type IExistingNodes } from './helpers/existing-wallet';

/** What the router and the store of a node are reached by here. */
interface INodeInside {
	sendPaymentMpp(
		bolt11: string,
		invoice: object,
		route: object,
		finalCltv: number
	): void;
	commitMutations(why: string, ...rest: unknown[]): boolean;
	forwardedHtlcs: Map<string, { inChannelId: Buffer; inHtlcId: bigint }>;
	channelManager: {
		finalUpdateStatus(id: string): { nextLocalHtlcId: bigint };
	};
}

describe('A payment in parts over a final channel', function () {
	this.timeout(240_000);
	let s: Scratch;
	let live: IExistingNodes;
	let final: string;
	let payer: LightningNode;
	let inside: INodeInside;
	beforeEach(async (): Promise<void> => {
		conversionInit();
		s = scratch('payment-parts-');
		live = await existingNodes(s);
		live.pay(0, 100_000);
		await live.pump();
		live.upgrade(0);
		live.upgrade(1);
		await live.meet();
		final = await live.openFinal(600_000);
		payer = live.nodes[0].node;
		inside = payer as unknown as INodeInside;
	});
	afterEach((): void => {
		live.close();
		s.release();
	});

	/** The payer's sats in the ordinary channel, and in the final one. */
	const has = (): number[] =>
		[live.id, final].map((id) =>
			Number(payer.getChannel(Buffer.from(id, 'hex'))!.localBalanceMsat / 1000n)
		);
	const offered = (): number =>
		live.sent.filter(
			({ from, type }) => from === 0 && type === MessageType.UPDATE_ADD_HTLC
		).length;
	/** What the router gives where the way goes on behind the peer: parts that leave over one channel. */
	const send = async (
		...parts: number[]
	): Promise<{ status?: PaymentStatus; left: number; why?: string }> => {
		const before = offered();
		const payee = live.nodes[1].node;
		const msat = (sats: number): bigint => BigInt(sats) * 1000n;
		const amountMsat = msat(parts.reduce((sum, part) => sum + part, 0));
		const { bolt11, paymentHash, paymentSecret } = payee.createInvoice({
			amountMsat,
			description: 'parts'
		});
		const shortChannelId = Buffer.from(
			payer.getChannel(Buffer.from(final, 'hex'))!.shortChannelId!,
			'hex'
		);
		inside.sendPaymentMpp(
			bolt11,
			{ paymentHash, paymentSecret, amountMsat },
			{
				parts: parts.map((part) => ({
					hops: [
						{
							pubkey: Buffer.from(payee.getNodeId(), 'hex'),
							shortChannelId,
							amountToForwardMsat: msat(part),
							outgoingCltvValue: 40,
							feeBaseMsat: 0,
							feeProportionalMillionths: 0,
							cltvExpiryDelta: 0
						}
					],
					totalAmountMsat: msat(part),
					totalCltvDelta: 40,
					totalFeeMsat: 0n
				})),
				totalAmountMsat: amountMsat,
				totalFeeMsat: 0n
			},
			40
		);
		await live.pump();
		const { status, failureReason } = payer.getPayment(paymentHash)!;
		return {
			status,
			left: offered() - before,
			...(failureReason && { why: failureReason })
		};
	};

	it('takes two parts over the one channel, the second behind the first', async () => {
		expect(await send(250_000, 310_000)).to.deep.equal({
			status: PaymentStatus.COMPLETED,
			left: 2
		});
		expect(has()).to.deep.equal([300_000, 40_000]);
	});

	it('sends nothing while a forward is linked at the next id of the channel', async () => {
		const { nextLocalHtlcId } = inside.channelManager.finalUpdateStatus(final);
		inside.forwardedHtlcs.set(`${final}:offered-${nextLocalHtlcId}`, {
			inChannelId: Buffer.from(live.id, 'hex'),
			inHtlcId: 777n
		});
		const { status, left, why } = await send(250_000);
		expect([status, left]).to.deep.equal([PaymentStatus.FAILED, 0]);
		expect(why).to.match(/^Local failure: MPP part could not be dispatched/);
		expect(has()).to.deep.equal([300_000, 600_000]);
	});

	it('sends nothing where the record of the part is not stored', async () => {
		const commit = inside.commitMutations.bind(inside);
		inside.commitMutations = (why, ...rest): boolean =>
			why !== 'saveHtlcPaymentMapping' && commit(why, ...rest);
		const { status, left } = await send(250_000);
		expect([status, left]).to.deep.equal([PaymentStatus.FAILED, 0]);
		expect(has()).to.deep.equal([300_000, 600_000]);
	});
});
