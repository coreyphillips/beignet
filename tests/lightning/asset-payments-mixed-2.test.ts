/**
 * #2187 Step 7, contract section 9 with v1.1 (7a): the mixed world's
 * fails and refusals (helpers/asset-payments-mixed.ts).
 *
 * - X5 (5, 6): fail each way: C's cancel fails E; E's cancel fails C, only
 *   once the overlay out reads failed; both ends failed, no history row.
 * - X6 (guard, green at base; control X3): a profile inbound's quote
 *   naming its own channel is still refused with its text.
 * - X7: P2 still refuses an overlay leg answered with allocations, the
 *   host told never-offered.
 * - X8 (guard, green at base; control X1): an overlay inbound naming the
 *   outLane's plain final alias is asked as a quote; terms naming that
 *   plain final channel are refused with the limit's text, nothing placed
 *   (SPLIT call 4).
 *
 * Texts are literals. Mutants are listed in the worker's mutants log.
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { ASSET, withPaymentsSwitch } from './helpers/asset-payments-round';
import { withAssetForwards, withAssetOpens } from './helpers/auxiliary-nodes';
import { PAYEE, QUOTE, cRowOf } from './helpers/asset-payments-forward';
import {
	TCF,
	endsText,
	hex8,
	reasonsSince
} from './helpers/asset-payments-forward-across';
import {
	OVERLAY_CARRIER,
	mixedWorld,
	unitsRecord
} from './helpers/asset-payments-mixed';

const P2 =
	'outgoingHtlc carries allocations or a host record, which only a channel of the private splice profile takes';
const CAME_IN_ON = 'outgoingChannel is the asset channel the HTLC came in on';
const NOT_AN_ASSET_CHANNEL =
	'outgoingChannel is not an asset channel of this node with the peer it names';

describe('Routed asset payments: the mixed forwards fail each way, and the refusals that stay (#2187 Step 7, section 9 with v1.1, X5 to X8)', function () {
	this.timeout(120000);
	withAssetOpens();
	withAssetForwards();
	const s = scratch('asset-payments-mixed-2-');
	afterEach(() => s.release());

	for (const generation of [5, 6] as const)
		it(`X5 (${generation}). C's cancel fails E; E's cancel fails C only once the overlay out reads failed; both ends failed, no history row`, async () => {
			await withPaymentsSwitch(async () => {
				const m = await mixedWorld(s, { generation });
				const { w } = m;
				// Overlay in, profile out: C cancels.
				const send = m.eSend({ hold: true });
				await m.settle();
				expect(w.links().length).to.equal(1);
				w.C.node.cancelHeldHtlc(send.hash);
				await m.settle();
				await m.block();
				expect(m.ePayment(send.hash)).to.equal('FAILED');
				expect(endsText(w).sort()).to.deep.equal([
					`incoming failed ${hex8(m.overlayId)}`,
					`outgoing failed ${hex8(w.p.channelId)}`
				]);
				expect(w.rows()).to.deep.equal([]);
				expect(w.links()).to.deep.equal([]);
				expect(w.history()).to.deep.equal([]);
				// Profile in, overlay out: E cancels.
				const seen: string[][] = [];
				const cm = w.B.manager as unknown as Record<
					string,
					(id: Buffer, ...a: unknown[]) => unknown
				>;
				const fail = cm.failHtlc.bind(w.B.manager);
				cm.failHtlc = (id: Buffer, ...a: unknown[]): unknown => {
					if (id.equals(w.p.channelId)) seen.push(m.overlayHtlcs());
					return fail(id, ...a);
				};
				const add = m.cToE({ hold: true });
				await m.settle();
				expect(m.overlayHtlcs()).to.deep.equal(['offered-0 COMMITTED']);
				expect(w.cFailed).to.deep.equal([]);
				const ends = w.ends.length;
				m.e.node.cancelHeldHtlc(add.hash);
				await m.settle();
				await m.block();
				expect(seen.length).to.equal(1);
				expect(seen[0]).to.not.include('offered-0 COMMITTED');
				expect(w.cFailed.map((f) => f.split(' ')[0])).to.deep.equal([
					String(add.id)
				]);
				expect(endsText(w, ends).sort()).to.deep.equal([
					`incoming failed ${hex8(w.p.channelId)}`,
					`outgoing failed ${hex8(m.overlayId)}`
				]);
				expect(cRowOf(w, add.id)).to.equal(undefined);
				expect(w.links()).to.deep.equal([]);
				expect(w.history()).to.deep.equal([]);
				m.close();
			});
		});

	it('X6 (guard, green at base; control X3). a profile inbound whose quote names its own channel is refused with its text after the terms, 4103, the host told never-offered', async () => {
		await withPaymentsSwitch(async () => {
			const m = await mixedWorld(s, { generation: 5 });
			const { w } = m;
			w.answer.terms = (r): unknown => w.terms(r);
			const n0 = w.logs.length;
			const add = m.cToE({ scid: QUOTE });
			await m.settle();
			expect(w.asks.length).to.equal(1);
			expect(reasonsSince(w, n0)).to.deep.equal([CAME_IN_ON]);
			expect(w.cFailed).to.deep.equal([`${add.id} origin 0 code ${TCF}`]);
			expect(endsText(w)).to.include(
				`outgoing never-offered ${hex8(w.p.channelId)}`
			);
			expect(m.overlayHtlcs()).to.deep.equal([]);
			expect(w.links()).to.deep.equal([]);
			m.close();
		});
	});

	it('X7. P2 still refuses an overlay leg answered with allocations: profile in, the overlay named; 4103, the host told never-offered, nothing placed', async () => {
		await withPaymentsSwitch(async () => {
			const m = await mixedWorld(s, { generation: 5 });
			const { w } = m;
			w.answer.terms = (): unknown => ({
				incomingValueMsat: 6_000n,
				outgoingHtlc: {
					customRecords: new Map(),
					wireAmountMsat: OVERLAY_CARRIER,
					allocations: [{ assetId: ASSET, units: 5n }]
				}
			});
			const n0 = w.logs.length;
			const add = m.cToE();
			await m.settle();
			expect(w.asks.length).to.equal(1);
			expect(reasonsSince(w, n0)).to.deep.equal([
				`the terms are refused: ${P2}`
			]);
			expect(w.cFailed).to.deep.equal([`${add.id} origin 0 code ${TCF}`]);
			expect(endsText(w)).to.include(
				`outgoing never-offered ${hex8(m.overlayId)}`
			);
			expect(m.overlayHtlcs()).to.deep.equal([]);
			expect(w.links()).to.deep.equal([]);
			m.close();
		});
	});

	it("X8 (guard, green at base; control X1). an overlay inbound naming the outLane's plain final alias is asked as a quote; terms naming that plain final channel are refused with the limit's text, nothing placed", async () => {
		await withPaymentsSwitch(async () => {
			const m = await mixedWorld(s, { generation: 5, outLane: true });
			const { w } = m;
			w.answer.terms = (): unknown => ({
				incomingValueMsat: 6_000n,
				outgoingChannel: {
					channelId: Buffer.from(w.outLane.id),
					peerPubkey: PAYEE
				},
				outgoingHtlc: {
					customRecords: unitsRecord(5n),
					wireAmountMsat: OVERLAY_CARRIER
				}
			});
			const n0 = w.logs.length;
			const send = m.eSend({ scid: w.outLane.alias });
			await m.settle();
			expect(w.asks.length).to.equal(1);
			expect(w.asks[0].outgoing).to.equal(undefined);
			expect(
				(w.asks[0].shortChannelId as Buffer).equals(w.outLane.alias)
			).to.equal(true);
			expect(reasonsSince(w, n0)).to.deep.equal([
				`the terms are refused: ${NOT_AN_ASSET_CHANNEL}`
			]);
			expect(w.outLane.adds).to.deep.equal([]);
			expect(w.rows().filter((r) => r.row.out)).to.deep.equal([]);
			expect(w.links()).to.deep.equal([]);
			expect(m.ePayment(send.hash)).to.equal('FAILED');
			m.close();
		});
	});
});
