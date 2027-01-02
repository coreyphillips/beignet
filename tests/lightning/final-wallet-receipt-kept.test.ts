/**
 * What came in over a plain final channel and was taken keeps its record, and
 * the preimage with it, for as long as the channel has no fulfil of it: a
 * record that is old enough to be pruned as well.
 */
import { expect } from 'chai';
import { sha256 } from '../../src/lightning/crypto/provider';
import { ChannelState } from '../../src/lightning/channel/types';
import { PaymentStatus } from '../../src/lightning/node/types';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { conversionInit } from './helpers/conversion-managers';
import { existingNodes, type IExistingNodes } from './helpers/existing-wallet';

const MSAT = 12_000_000n;
const LATER = 25 * 60 * 60_000;

describe('A receipt over a final channel that has no fulfil of it yet', function () {
	this.timeout(240_000);
	let s: Scratch;
	let live: IExistingNodes;
	let final: Buffer;
	let hash: Buffer;
	before((): void => {
		conversionInit();
	});
	beforeEach(async (): Promise<void> => {
		s = scratch('receipt-kept-');
		live = await existingNodes(s);
		live.upgrade(0);
		live.upgrade(1);
		await live.meet();
		final = Buffer.from(await live.openFinal(600_000), 'hex');
		const [payer, own] = live.nodes.map(({ node }) => node);
		const manager = own.getChannelManager() as unknown as {
			fulfillHtlc?: () => unknown;
		};
		manager.fulfillHtlc = (): unknown => ({
			ok: false,
			actions: [],
			error: 'Stopped'
		});
		const invoice = own.createInvoice({ amountMsat: MSAT, description: 'in' });
		hash = invoice.paymentHash;
		payer.sendPaymentToRoute(
			{
				hops: [
					{
						pubkey: Buffer.from(own.getNodeId(), 'hex'),
						shortChannelId: Buffer.from(
							payer.getChannel(final)!.shortChannelId!,
							'hex'
						),
						amountToForwardMsat: MSAT,
						outgoingCltvValue: 144
					}
				]
			},
			hash,
			144,
			invoice.paymentSecret,
			MSAT
		);
		await live.pump();
		delete manager.fulfillHtlc;
		const record = own.getPayment(hash)!;
		expect(record.status).to.equal(PaymentStatus.COMPLETED);
		record.completedAt! -= LATER;
		own.pruneCompletedPayments();
	});
	afterEach((): void => {
		live.close();
		s.release();
	});

	it('is fulfilled when the peer comes back, and its record goes after that', async () => {
		await live.meet();
		const [payer, own] = live.nodes.map(({ node }) => node);
		expect(payer.getPayment(hash)!.status).to.equal(PaymentStatus.COMPLETED);
		expect(own.getChannel(final)!.localBalanceMsat).to.equal(MSAT);
		expect(own.pruneCompletedPayments()).to.equal(1);
	});

	it('is claimed where the peer closes the channel', async () => {
		live.nodes[0].node.forceCloseChannel(
			final,
			Buffer.from('0014' + '11'.repeat(20), 'hex')
		);
		await live.mine(8);
		const claims = [...live.chain.confirmed.values()].filter(({ tx }) =>
			tx.ins.some(({ witness }) =>
				witness.some((e) => e.length === 32 && sha256(e).equals(hash))
			)
		);
		expect(claims).to.have.length(1);
	});

	it('closes the channel in time for the claim where the peer stays away', async () => {
		live.restart(1);
		const own = live.nodes[1].node;
		own.getPayment(hash)!.completedAt! -= LATER;
		own.pruneCompletedPayments();
		const { cltvExpiry } = own
			.getChannelManager()
			.finalReceivedHtlc(final, 0n, true)!;
		const closed = (): boolean =>
			own.getChannel(final)!.state === ChannelState.FORCE_CLOSED;
		while (!closed() && live.chain.height < cltvExpiry) await live.mine(1);
		expect(closed()).to.equal(true);
		expect(live.chain.height).to.be.below(cltvExpiry);
	});
});
