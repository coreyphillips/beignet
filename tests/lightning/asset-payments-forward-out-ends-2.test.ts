/**
 * #2187 Step 5a, contract section 16 with v1.1 MUST-1: the rows of
 * forwards out over an asset channel of the private splice profile end and
 * retire, with and without a host that takes leg ends, and a closed id is
 * taken again (helpers/asset-payments-forward.ts).
 *
 * - E4 (5): without onForwardLegResolved, after a settle, a fail and a
 *   close by expiry, B holds no asset_forward:row: key after the next block,
 *   and the forward after the close takes the same id. With the hook, the
 *   next forward at that id is not refused, and over three blocks the host
 *   hears never-offered once.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { closesOf } from './helpers/asset-payments-outbox';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	QUOTE,
	profileForwardWorld,
	type IProfileForwardWorld
} from './helpers/asset-payments-forward';

const TCF = 0x1000 | 7;
const INCORRECT_OR_UNKNOWN_PAYMENT_DETAILS = 0x4000 | 15;

/** One forward from the lane by a quote to C's invoice. */
async function forward(
	w: IProfileForwardWorld,
	o: { outgoingCltv?: number; cut?: boolean } = {}
): Promise<void> {
	const inv = w.invoice();
	w.lane.add({
		scid: QUOTE,
		hash: inv.paymentHash,
		secret: inv.paymentSecret,
		...(o.outgoingCltv !== undefined && { outgoingCltv: o.outgoingCltv })
	});
	if (o.cut) {
		w.cut();
		return;
	}
	await w.settle();
	await w.settle();
}

/** O1's settle, O7's fail and O8's close by expiry; returns the closed id. */
async function settledFailedClosed(w: IProfileForwardWorld): Promise<bigint> {
	await forward(w);
	expect(w.lane.fulfilled.length).to.equal(1);
	const value = w.pair.valuation.value;
	w.pair.valuation.value = (): unknown => {
		throw new Error('not for this payee');
	};
	await forward(w);
	w.pair.valuation.value = value;
	expect(w.lane.failed).to.deep.equal([
		`1 origin 1 code ${INCORRECT_OR_UNKNOWN_PAYMENT_DETAILS}`
	]);
	const k = w.nextId();
	await forward(w, { outgoingCltv: w.tip() + 26, cut: true });
	await w.block();
	await w.block();
	expect(closesOf(w.B.store, w.p.id).map((c) => c.cause)).to.deep.equal([
		'expiry'
	]);
	expect(w.lane.failed[1]).to.equal(`2 origin 0 code ${TCF}`);
	await w.reconnect();
	return k;
}

describe('Routed asset payments: forward rows retire, and a closed id is taken again (#2187 Step 5a, section 16 with v1.1 MUST-1, E4)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-forward-out-ends-2-');
	afterEach(() => s.release());

	it('E4 (v1.1 MUST-1). without onForwardLegResolved, after a settle, a fail and a close by expiry, no asset_forward:row: key is left after the next block, and the forward after the close takes the same id', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, legEnds: false });
			const k = await settledFailedClosed(w);
			await w.block();
			expect(w.rows()).to.deep.equal([]);
			expect(w.nextId()).to.equal(k);
			await forward(w);
			expect(w.lane.fulfilled.length).to.equal(2);
			expect(w.lane.fulfilled[1].startsWith('3 ')).to.equal(true);
			expect(w.history().map((h) => h.outChannelId)).to.deep.equal([
				w.p.id,
				w.p.id
			]);
			await w.block();
			expect(w.rows()).to.deep.equal([]);
			w.close();
		});
	});

	it('E4 (v1.1 MUST-1). with the hook: after the close is told, the next forward at that id is not refused, and over three blocks the host hears never-offered once', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const k = await settledFailedClosed(w);
			for (let i = 0; i < 3; i++) await w.block();
			const neverOffered = (): number =>
				w.endCalls.filter(
					(e) => e.leg === 'outgoing' && e.outcome === 'never-offered'
				).length;
			expect(neverOffered()).to.equal(1);
			expect(w.rows()).to.deep.equal([]);
			expect(w.nextId()).to.equal(k);
			await forward(w);
			expect(
				w.logs.filter((l) => l.action === 'forward_refused')
			).to.deep.equal([]);
			expect(w.lane.fulfilled.length).to.equal(2);
			for (let i = 0; i < 3; i++) await w.block();
			expect(neverOffered()).to.equal(1);
			expect(w.rows()).to.deep.equal([]);
			w.close();
		});
	});
});
