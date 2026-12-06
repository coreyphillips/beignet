/**
 * #2187 Step 5b2, contract section 11 with v1.1: forwards from C over ch1
 * through B toward ch2, a second channel of the private splice profile to
 * D (helpers/asset-payments-forward-across.ts): the overlay's refusals, a
 * quote naming ch2 that D fails, and the refusals before the mark.
 *
 * - G2 guard (green at base; control: F1): an onion naming a stand-in
 *   overlay channel is refused P3 before the ask, unasked, no row key; a
 *   quote naming it, P3 after the terms, the host told never-offered.
 * - F2: a quote naming ch2: no outgoing in the request; placed; D fails:
 *   the decision before ch1's outbox fail; C reads D's code from origin 1;
 *   both ends failed once each; the link goes; the row retires; no history.
 * - F3: before the mark, each with no row key, unasked, 4103 unless named:
 *   ch1's own alias; a delta of 39 (4109; an order pin, green at base); D
 *   cut (P5); an outgoing expiry 24 past the tip (P6).
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { preimageOf, withPaymentsSwitch } from './helpers/asset-payments-round';
import { receivedOf } from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	PAYEE_FAILURE,
	QUOTE,
	cRowOf,
	feeOf,
	orderOf,
	standInOverlay
} from './helpers/asset-payments-forward';
import {
	TCF,
	acrossWorld,
	endsText,
	hex8,
	reasonsSince,
	type IAcrossWorld
} from './helpers/asset-payments-forward-across';

const P3 =
	'a forward between an asset channel of the overlay and a channel of the private splice profile is not taken';
const P5 =
	'the outgoing channel of the private splice profile takes no new HTLC now';
const P6 =
	'the outgoing HTLC of a channel of the private splice profile expires 24 blocks or fewer past the tip, more than 5,040 past it, or at or above 500,000,000';
const OWN_ALIAS = 'the onion names the asset channel the HTLC came in on';
const INCORRECT_CLTV = 0x1000 | 13;

/** Nothing reached D: its next id at B unchanged, and D lists nothing there. */
const nothingAtD = (w: IAcrossWorld, k: bigint, what: string): void => {
	expect(w.second.nextId(), what).to.equal(k);
	expect(receivedOf(w.second.D, w.second.channelId, k), what).to.equal(
		undefined
	);
};

describe('Routed asset payments: forwards between two channels of the private splice profile, the overlay, a quote and the refusals before the mark (#2187 Step 5b2, section 11 with v1.1, G2, F2, F3)', function () {
	this.timeout(120000);
	withAssetOpens();
	const s = scratch('asset-payments-forward-across-2-');
	afterEach(() => s.release());

	it('G2 guard (green at base; control: F1). an onion naming a stand-in overlay channel: P3 before the ask, unasked, no row key; a quote naming it: P3 after the terms, the decision before the fail, the host told never-offered naming it; each 4103', async () => {
		await withPaymentsSwitch(async () => {
			const w = await acrossWorld(s, { generation: 5 });
			const overlay = standInOverlay(w);
			const k = w.second.nextId();
			// The onion names the overlay channel: refused before the ask.
			let n0 = w.logs.length;
			const a = w.cAdd({ scid: overlay.alias, preimage: preimageOf(21) });
			await w.settle();
			expect(reasonsSince(w, n0)).to.deep.equal([P3]);
			expect(w.asks).to.deep.equal([]);
			expect(cRowOf(w, a.id)).to.equal(undefined);
			// A quote naming it: P3 after the terms.
			const order = orderOf(w);
			w.answer.terms = (): unknown => ({
				outgoingChannel: {
					channelId: Buffer.from(overlay.id),
					peerPubkey: overlay.peer
				},
				incomingValueMsat: 5_000n + feeOf(5_000n),
				outgoingHtlc: {
					customRecords: new Map([[65543n, Buffer.from('aa', 'hex')]]),
					wireAmountMsat: 1_000_000n
				}
			});
			n0 = w.logs.length;
			const b = w.cAdd({ scid: QUOTE, preimage: preimageOf(22) });
			await w.settle();
			expect(reasonsSince(w, n0)).to.deep.equal([P3]);
			expect(w.asks.length).to.equal(1);
			expect(endsText(w)).to.include(
				`outgoing never-offered ${hex8(overlay.id)}`
			);
			const decided = order.indexOf('row +in.decision');
			expect(decided).to.be.greaterThan(-1);
			expect(order.indexOf(`outbox fail ${b.id}`)).to.be.greaterThan(decided);
			expect(w.cFailed).to.deep.equal([
				`${a.id} origin 0 code ${TCF}`,
				`${b.id} origin 0 code ${TCF}`
			]);
			nothingAtD(w, k, 'G2');
			expect(w.links()).to.deep.equal([]);
			w.close();
		});
	});

	it("F2. a quote naming ch2: no outgoing in the request; placed; D fails: the decision before ch1's outbox fail; C reads origin 1 with D's code; both ends failed once each; the link goes; the row retires; no history row", async () => {
		await withPaymentsSwitch(async () => {
			const w = await acrossWorld(s, { generation: 5 });
			const ch1 = w.p.channelId;
			const ch2 = w.second.channelId;
			const k = w.second.nextId();
			const add = w.cAdd({ scid: QUOTE, preimage: preimageOf(23) });
			await w.settle();
			expect(w.asks.length).to.equal(1);
			expect(w.asks[0].outgoing).to.equal(undefined);
			expect(w.links()).to.deep.equal([
				`offered-${k} <- ${hex8(ch1)}:${add.id}`
			]);
			expect(receivedOf(w.second.D, ch2, k)).to.not.equal(undefined);
			const order = orderOf(w);
			expect(w.second.fail(k).ok).to.equal(true);
			await w.settle();
			const decided = order.findIndex((x) => x.includes('+in.decision'));
			expect(decided).to.be.greaterThan(-1);
			expect(order.indexOf(`outbox fail ${add.id}`)).to.be.greaterThan(decided);
			expect(w.cFailed).to.deep.equal([
				`${add.id} origin 1 code ${PAYEE_FAILURE}`
			]);
			expect(w.links()).to.deep.equal([]);
			await w.block();
			expect(endsText(w).sort()).to.deep.equal([
				`incoming failed ${hex8(ch1)}`,
				`outgoing failed ${hex8(ch2)}`
			]);
			expect(w.rows()).to.deep.equal([]);
			await w.block();
			expect(w.ends.length).to.equal(2);
			expect(w.cFailed.length).to.equal(1);
			expect(w.history()).to.deep.equal([]);
			w.close();
		});
	});

	it("F3. before the mark, each with no row key, unasked, 4103 unless named: ch1's own alias; a delta of 39 (4109, an order pin); D cut (P5); an outgoing expiry 24 past the tip (P6)", async () => {
		await withPaymentsSwitch(async () => {
			const w = await acrossWorld(s, { generation: 5 });
			const k = w.second.nextId();
			const refusedWith = async (
				expected: string,
				add: () => { id: bigint },
				code = TCF
			): Promise<void> => {
				const n0 = w.logs.length;
				const failed = w.cFailed.length;
				const { id } = add();
				await w.settle();
				expect(reasonsSince(w, n0), expected).to.deep.equal([expected]);
				expect(w.cFailed.slice(failed), expected).to.deep.equal([
					`${id} origin 0 code ${code}`
				]);
				expect(cRowOf(w, id), expected).to.equal(undefined);
				expect(w.asks, expected).to.deep.equal([]);
				nothingAtD(w, k, expected);
			};
			// ch1's own alias.
			await refusedWith(OWN_ALIAS, () =>
				w.cAdd({ scid: w.alias(), preimage: preimageOf(31) })
			);
			// A delta of 39.
			const outgoingCltv = w.tip() + 144;
			await refusedWith(
				'the expiry delta 39 is under 40',
				() =>
					w.cAdd({
						scid: w.second.alias(),
						preimage: preimageOf(32),
						outgoingCltv,
						cltv: outgoingCltv + 39
					}),
				INCORRECT_CLTV
			);
			expect(w.cFailures[1].data!.readUInt32BE(0)).to.equal(outgoingCltv);
			// D cut.
			w.second.cut();
			await refusedWith(P5, () =>
				w.cAdd({ scid: w.second.alias(), preimage: preimageOf(33) })
			);
			await w.second.reconnect();
			// An outgoing expiry 24 past the tip.
			await refusedWith(P6, () =>
				w.cAdd({
					scid: w.second.alias(),
					preimage: preimageOf(34),
					outgoingCltv: w.tip() + 24
				})
			);
			expect(w.rows()).to.deep.equal([]);
			expect(w.links()).to.deep.equal([]);
			w.close();
		});
	});
});
