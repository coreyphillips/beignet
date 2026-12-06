/**
 * #2187 Step 4b, contract section 18 with v1.1: asset invoices whose hint
 * ends at the peer of an asset channel of the private splice profile
 * (section 10), node to node (`profileNodePair`).
 *
 * - I1: made connected and with the link cut; refused with the existing
 *   text when connected without the payments pair, and with an exit.
 * - I2: minFinalCltvExpiry 24 throws Q1; 25 and the default pass.
 * - I3 (v1.1 NIT-1): basic_mpp offered with receiveInParts and both sides'
 *   limits of 2 or more; not with a limit of 1 (assetPaymentsReceiving
 *   stubbed), inParts: false or a hold.
 * - I4 guard (green at base; control: I1): the node's ordinary invoice
 *   carries no hint for the profile channel and raises no NO_ROUTING_HINTS.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { requestExit } from './helpers/asset-payments-outbox';
import {
	profileNodePair,
	stubReceiving,
	type IProfileNodePair
} from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { featureBitsOf, hintsOf } from './helpers/auxiliary-invoice';
import { FeatureFlags } from '../../src/lightning/features/flags';
import type { ICreateInvoiceOptions } from '../../src/lightning/node/types';

const Q1 =
	'An asset invoice whose routing hint ends at a peer with a channel of the private splice profile takes a minFinalCltvExpiry above 24';
const HINT = (peer: string): string =>
	`A routing hint of an asset invoice ends at ${peer}, which has no asset channel with this node that takes HTLCs`;
const NO_HINTS = 'Invoice created without routing hints';
/** basic_mpp, optional. */
const MPP_BIT = 17;
/** The payments pair's optional bit. */
const PAYMENTS_BIT = 465;

/**
 * The receiver's asset invoice with one hint ending at the sender: its
 * BOLT 11, or what it threw as "<code> <option> <message>".
 */
function assetInvoice(
	w: IProfileNodePair,
	extra: Partial<ICreateInvoiceOptions> = {},
	terms: Record<string, unknown> = {}
): { bolt11?: string; refusal?: string } {
	try {
		return {
			bolt11: w.receiver.node.createInvoice({
				amountMsat: 5_000n,
				description: 'an asset invoice',
				assetInvoice: terms,
				extraRoutingHints: [
					[
						{
							pubkey: Buffer.from(w.p.nodeIds[w.sender.side], 'hex'),
							shortChannelId: Buffer.alloc(8, 3),
							feeBaseMsat: 0,
							feeProportionalMillionths: 0,
							cltvExpiryDelta: 40
						}
					]
				],
				...extra
			} as unknown as ICreateInvoiceOptions).bolt11
		};
	} catch (e) {
		const err = e as { code?: string; option?: string; message: string };
		return {
			refusal: `${String(err.code)} ${String(err.option)} ${err.message}`
		};
	}
}

describe('Routed asset payments: asset invoices over the profile (#2187 Step 4b, section 18 with v1.1, I1 to I3 and the I4 guard)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-receive-invoice-');
	afterEach(() => s.release());

	it('I1. a hint ending at the peer of a profile channel is taken connected and with the link cut; refused with the existing text connected without the payments pair, and with an exit', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, { generation: 5 });
			const peer = w.p.nodeIds[w.sender.side];
			const made = assetInvoice(w);
			expect(made.refusal, 'connected').to.equal(undefined);
			expect(hintsOf(made.bolt11!).map((h) => h[0].pubkey)).to.deep.equal([
				peer
			]);
			w.cut();
			expect(assetInvoice(w).refusal, 'the link cut').to.equal(undefined);
			// Back without the payments pair: the peer's init loses 465.
			const lacking = FeatureFlags.fromBuffer(
				w.p.inits[w.sender.side].toBuffer()
			);
			lacking.clearBit(PAYMENTS_BIT);
			w.p.inits[w.sender.side] = lacking;
			await w.reconnect();
			expect(assetInvoice(w).refusal, 'without the pair').to.equal(
				`ASSET_INVOICE_INVALID extraRoutingHints ${HINT(
					peer
				)} (extraRoutingHints)`
			);
			// With an exit.
			requestExit(w.receiver.store, w.p.id);
			expect(assetInvoice(w).refusal, 'with an exit').to.equal(
				`ASSET_INVOICE_INVALID extraRoutingHints ${HINT(
					peer
				)} (extraRoutingHints)`
			);
			w.close();
		});
	});

	it('I2. minFinalCltvExpiry 24 over such a hint throws Q1 before anything is kept; 25 and the default pass', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, { generation: 5 });
			const invoices = (
				w.receiver.node as unknown as { invoices: Map<string, unknown> }
			).invoices;
			const before = invoices.size;
			expect(assetInvoice(w, { minFinalCltvExpiry: 24 }).refusal).to.equal(
				`ASSET_INVOICE_INVALID minFinalCltvExpiry ${Q1} (minFinalCltvExpiry)`
			);
			expect(invoices.size).to.equal(before);
			expect(assetInvoice(w, { minFinalCltvExpiry: 25 }).refusal).to.equal(
				undefined
			);
			expect(assetInvoice(w).refusal).to.equal(undefined);
			w.close();
		});
	});

	it('I3 (v1.1 NIT-1). basic_mpp is offered with receiveInParts and both limits 2 or more; not with a limit of 1, inParts: false or a hold', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, { generation: 5 });
			const mpp = (made: { bolt11?: string; refusal?: string }): boolean => {
				expect(made.refusal, 'made').to.equal(undefined);
				return featureBitsOf(made.bolt11!).includes(MPP_BIT);
			};
			expect(mpp(assetInvoice(w)), 'offered').to.equal(true);
			expect(mpp(assetInvoice(w, {}, { inParts: false }))).to.equal(false);
			expect(mpp(assetInvoice(w, { hold: true }))).to.equal(false);
			stubReceiving(w.receiver.manager, (id, original) => {
				const real = original(id);
				return real && { ...real, maxHtlcs: 1 };
			});
			expect(mpp(assetInvoice(w)), 'a limit of 1').to.equal(false);
			w.close();
		});
	});

	it('I4 guard (green at base; control: I1). the ordinary invoice of a node with only the profile channel carries no hint for it and raises no NO_ROUTING_HINTS', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, { generation: 5 });
			const R = w.receiver.side;
			const before = w.nodeErrors[R].length;
			const made = w.receiver.node.createInvoice({
				amountMsat: 5_000n,
				description: 'i4'
			});
			expect(hintsOf(made.bolt11)).to.deep.equal([]);
			expect(
				w.nodeErrors[R].slice(before).filter((e) => e.startsWith(NO_HINTS))
			).to.deep.equal([]);
			w.close();
		});
	});
});
