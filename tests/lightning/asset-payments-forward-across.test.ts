/**
 * #2187 Step 5b2, contract section 11 with v1.1: an asset HTLC that comes
 * in over one channel of the private splice profile (ch1, from C to B) and
 * goes out over another (ch2, from B to D), node to node with D a bare
 * manager (helpers/asset-payments-forward-across.ts).
 *
 * - G1 guard (green at base; control: F1): built inside the switch with ch2
 *   and B's host taking leg ends only, the switch then off: a block and a
 *   restart of B append no delivery start to either channel's journal and
 *   touch no asset_forward key.
 * - F1 (5, 6): the onion names ch2's alias: the host asked once with both
 *   legs of the profile (outgoing kind 'profile'); the row (ask, in), the
 *   row (taken, worth), the row (out), the link, ch2's outbox add at its
 *   next id; D lists the host's allocations and record. D fulfils: the
 *   preimage twice, ch1's outbox fulfil, the link's delete with one history
 *   row; C fulfilled once; each end once; the row retires; history with
 *   both allocations, carriers and units at B's default fee, the same
 *   after a restart.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import {
	ASSET,
	paymentsSwitch,
	preimageOf,
	recordOf,
	withPaymentsSwitch,
	withPaymentsSwitchOff
} from './helpers/asset-payments-round';
import { receivedOf } from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { HOST_RECORD, feeOf, orderOf } from './helpers/asset-payments-forward';
import {
	OUT_CARRIER,
	TWO,
	acrossWorld,
	endsText,
	forwardKeyCalls,
	hex8,
	plain,
	startsOf
} from './helpers/asset-payments-forward-across';
import type { IForwardingEvent } from '../../src/lightning/storage/types';

const hex = (b: Buffer): string => b.toString('hex');
const SIX = [{ assetId: ASSET, units: 6n }];
/** A history row without its id and time. */
const kept = (h: IForwardingEvent): unknown => {
	const { id: _id, settledAt: _at, ...rest } = h;
	void _id;
	void _at;
	return plain(rest);
};

describe('Routed asset payments: forwards between two channels of the private splice profile (#2187 Step 5b2, section 11 with v1.1, G1, F1)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-forward-across-');
	afterEach(() => s.release());

	it("G1 guard (green at base; control: F1). built with ch2 and leg ends only, the switch then off: a block and a restart of B append no delivery start to either channel's journal and touch no asset_forward key", async () => {
		const w = await withPaymentsSwitch(() =>
			acrossWorld(s, {
				generation: 5,
				auxiliary: { onHtlcResolved: undefined }
			})
		);
		// #2187 Step 6d (4.3): the switch is on by default, so the guard
		// turns it off itself after the build.
		await withPaymentsSwitchOff(async () => {
			expect(paymentsSwitch().enabled).to.equal(false);
			const starts = [startsOf(w, w.p.id), startsOf(w, w.second.id)];
			const calls = await forwardKeyCalls(w, async () => {
				await w.block();
				await w.restart();
			});
			expect([startsOf(w, w.p.id), startsOf(w, w.second.id)]).to.deep.equal(
				starts
			);
			expect(calls).to.deep.equal([]);
			w.close();
		});
	});

	for (const gen of [5, 6] as const)
		it(`F1 (${gen}). the onion names ch2's alias: the host asked once with both legs; the rows, the link, ch2's add; D fulfils: the preimage twice, ch1's fulfil, the link's delete with one history row; each end once; the row retires; history with both allocations, the same after a restart`, async () => {
			await withPaymentsSwitch(async () => {
				const w = await acrossWorld(s, { generation: gen });
				const ch1 = w.p.channelId;
				const ch2 = w.second.channelId;
				const alias2 = w.second.alias();
				const record = recordOf(4, 100);
				const order = orderOf(w);
				const forwarded: Record<string, unknown>[] = [];
				w.B.node.on('htlc:forwarded', (e: Record<string, unknown>) =>
					forwarded.push(e)
				);
				const preimage = preimageOf(11);
				const k = w.second.nextId();
				const add = w.cAdd({
					scid: alias2,
					preimage,
					allocations: TWO,
					hostRecord: record
				});
				expect(add.ok).to.equal(true);
				await w.settle();
				// The host, asked once with both legs of the profile.
				expect(w.asks.length).to.equal(1);
				expect(plain(w.asks[0])).to.deep.equal(
					plain({
						paymentHash: add.hash,
						incoming: {
							channelId: ch1,
							peerPubkey: w.p.nodeIds[w.C.side],
							htlcId: add.id,
							wireAmountMsat: 1_000_000n,
							cltvExpiry: add.cltv,
							auxiliaryAmount: 9n,
							customRecords: new Map(),
							auxiliaryChannel: true,
							kind: 'profile',
							allocations: TWO,
							hostRecord: record
						},
						shortChannelId: alias2,
						amountToForwardMsat: 5_000n,
						outgoingCltvExpiry: add.outgoingCltv,
						outgoing: {
							channelId: ch2,
							peerPubkey: w.second.peer,
							auxiliaryChannel: true,
							kind: 'profile'
						}
					})
				);
				// B's writes in order, from the first row write: the shared
				// secret's commit before it is the dispatch's own.
				const first = order.findIndex((x) => x.startsWith('row'));
				expect(
					order.slice(first, order.indexOf(`outbox2 add ${k}`) + 1)
				).to.deep.equal([
					'row +ask +in.allocations +in.hostRecord +in.wireAmountMsat',
					'row +in.valueMsat +taken',
					'row +out',
					'commit forwarded_htlc',
					`outbox2 add ${k}`
				]);
				expect(w.links()).to.deep.equal([
					`offered-${k} <- ${hex8(ch1)}:${add.id}`
				]);
				// D lists the add with the host's allocations and record.
				const atD = receivedOf(w.second.D, ch2, k)!;
				expect(atD.amountMsat).to.equal(OUT_CARRIER);
				expect(plain(atD.allocations)).to.deep.equal(plain(SIX));
				expect(atD.hostRecord?.equals(HOST_RECORD)).to.equal(true);
				expect(atD.paymentHash.equals(add.hash)).to.equal(true);
				expect(atD.cltvExpiry).to.equal(add.outgoingCltv);
				// D fulfils.
				const mark = order.length;
				expect(w.second.fulfil(k, preimage).ok).to.equal(true);
				await w.settle();
				expect(
					order
						.slice(mark)
						.filter(
							(x) =>
								x.startsWith('outbox') ||
								/payment_preimage|forwarded_htlc|forwarding_event/.test(x)
						)
				).to.deep.equal([
					'commit payment_preimage',
					'commit payment_preimage',
					`outbox fulfill ${add.id}`,
					'commit delete_forwarded_htlc,forwarding_event'
				]);
				expect(w.cFulfilled).to.deep.equal([`${add.id} ${hex8(preimage)}`]);
				expect(w.cFailed).to.deep.equal([]);
				expect(w.links()).to.deep.equal([]);
				await w.block();
				// Each end once, then the row retires.
				expect(endsText(w).sort()).to.deep.equal([
					`incoming fulfilled ${hex8(ch1)}`,
					`outgoing fulfilled ${hex8(ch2)}`
				]);
				expect(plain(w.ends.find((e) => e.leg === 'outgoing'))).to.deep.equal(
					plain({
						paymentHash: add.hash,
						incomingChannelId: ch1,
						incomingHtlcId: add.id,
						leg: 'outgoing',
						channelId: ch2,
						htlcId: k,
						outcome: 'fulfilled',
						onChain: false,
						auxiliaryAmount: 6n,
						allocations: SIX,
						customRecords: new Map(),
						shortChannelId: alias2,
						valueMsat: 5_000n
					})
				);
				expect(plain(w.ends.find((e) => e.leg === 'incoming'))).to.deep.equal(
					plain({
						paymentHash: add.hash,
						incomingChannelId: ch1,
						incomingHtlcId: add.id,
						leg: 'incoming',
						channelId: ch1,
						htlcId: add.id,
						outcome: 'fulfilled',
						onChain: false,
						auxiliaryAmount: 9n,
						allocations: TWO,
						customRecords: new Map(),
						shortChannelId: alias2,
						valueMsat: 5_000n + feeOf(5_000n)
					})
				);
				expect(w.rows()).to.deep.equal([]);
				// One history row: the worth in, the amount out, B's default fee,
				// both allocations, carriers and units.
				const expected = plain({
					inChannelId: w.p.id,
					outChannelId: w.second.id,
					amountInMsat: 5_000n + feeOf(5_000n),
					amountOutMsat: 5_000n,
					feeMsat: feeOf(5_000n),
					auxiliary: true,
					inAuxiliaryAmount: 9n,
					inWireAmountMsat: 1_000_000n,
					outAuxiliaryAmount: 6n,
					outWireAmountMsat: OUT_CARRIER,
					nextHopScid: hex(alias2),
					inAllocations: TWO,
					outAllocations: SIX
				});
				expect(w.history().map(kept)).to.deep.equal([expected]);
				expect(forwarded.length).to.equal(1);
				expect(plain(forwarded[0].inAllocations)).to.deep.equal(plain(TWO));
				expect(plain(forwarded[0].outAllocations)).to.deep.equal(plain(SIX));
				// The restart gives B the tip with its block work: nothing is told
				// again.
				await w.restart();
				expect(w.history().map(kept)).to.deep.equal([expected]);
				expect(w.ends.length).to.equal(2);
				expect(w.cFulfilled.length).to.equal(1);
				w.close();
			});
		});
});
