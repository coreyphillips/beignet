/**
 * #2187 Step 7, contract section 9 with v1.1 (7a): forwards between an
 * asset channel of the overlay (E to B) and a channel of the private
 * splice profile (B to C), named and by a quote, in the mixed world
 * (helpers/asset-payments-mixed.ts).
 *
 * - X1 (5, 6): E, then B, then C, named: asked once with outgoing.kind
 *   'profile'; the overlay entry's ask and taken marks, then the row's
 *   out, the link and the outbox add; C paid, E COMPLETED, both ends
 *   fulfilled once, the row retired, one history row.
 * - X2 (5, 6): C, then B, then E, named: the row's ask with in, then
 *   taken with the worth, then the overlay add with its link; E's fulfil:
 *   the preimage, C's outbox fulfil, then the link's delete with one
 *   history row; after one block both ends once.
 * - X3: E, then B, then the profile by a quote (M1's P3 case, moved): no
 *   outgoing in the ask; 5a's pre-checks after the terms; placed and paid.
 * - X4: C, then B, then the overlay by a quote (I2's case, moved): the
 *   overlay's checks after the terms; placed and paid.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log.
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { ASSET, withPaymentsSwitch } from './helpers/asset-payments-round';
import { internals } from './helpers/asset-payments-node';
import { withAssetForwards, withAssetOpens } from './helpers/auxiliary-nodes';
import {
	QUOTE,
	cRowOf,
	orderOf,
	writesOf,
	type IProfileForwardWorld
} from './helpers/asset-payments-forward';
import {
	endsText,
	hex8,
	plain,
	reasonsSince
} from './helpers/asset-payments-forward-across';
import { mixedWorld, type IMixedWorld } from './helpers/asset-payments-mixed';

const hex = (b: Buffer): string => b.toString('hex');
const SEVEN = [{ assetId: ASSET, units: 7n }];

/** B's manager's forward marks on the overlay channel from now on: "ask <id>", "taken <id>". */
function marksOf(m: IMixedWorld): string[] {
	const into: string[] = [];
	const cm = m.w.B.manager as unknown as Record<
		string,
		(id: Buffer, htlcId: bigint, ...a: unknown[]) => unknown
	>;
	for (const [name, tag] of [
		['recordForwardAsk', 'ask'],
		['recordForwardTaken', 'taken']
	] as const) {
		const call = cm[name].bind(m.w.B.manager);
		cm[name] = (id: Buffer, htlcId: bigint, ...a: unknown[]): unknown => {
			if (id.equals(m.overlayId)) into.push(`${tag} ${htlcId}`);
			return call(id, htlcId, ...a);
		};
	}
	return into;
}

/** The history row without its id and time, as plain data. */
function historyOf(w: IProfileForwardWorld): unknown[] {
	return w.history().map((h): unknown => {
		const { id: _id, settledAt: _at, ...row } = h;
		void _id;
		void _at;
		return plain(row);
	});
}

describe('Routed asset payments: forwards between the overlay and the private splice profile, named and by a quote (#2187 Step 7, section 9 with v1.1, X1 to X4)', function () {
	this.timeout(120000);
	withAssetOpens();
	withAssetForwards();
	const s = scratch('asset-payments-mixed-');
	afterEach(() => s.release());

	for (const generation of [5, 6] as const)
		it(`X1 (${generation}). E, then B, then C, named: asked once with outgoing.kind 'profile'; the overlay entry's marks, then the row's out, the link and the outbox add; C paid, E COMPLETED, both ends fulfilled once, the row retired, one history row`, async () => {
			await withPaymentsSwitch(async () => {
				const m = await mixedWorld(s, { generation });
				const { w } = m;
				const marks = marksOf(m);
				const writes = writesOf(w);
				const linked: string[][] = [];
				w.B.node.on('htlc:forward', (): void => {
					linked.push(w.links());
				});
				const k = w.nextId();
				const send = m.eSend();
				await m.settle(2);
				expect(send.threw).to.equal(undefined);
				expect(w.asks.length).to.equal(1);
				expect(plain(w.asks[0].outgoing)).to.deep.equal(
					plain({
						channelId: w.p.channelId,
						peerPubkey: w.p.nodeIds[w.C.side],
						auxiliaryChannel: true,
						kind: 'profile'
					})
				);
				expect((w.asks[0].incoming as { kind?: string }).kind).to.equal(
					undefined
				);
				expect(marks).to.deep.equal(['ask 0', 'taken 0']);
				expect(writes.slice(0, writes.indexOf('outbox') + 1)).to.deep.equal([
					'row:out',
					'link',
					'outbox'
				]);
				expect(linked).to.deep.equal([
					[`offered-${k} <- ${hex8(m.overlayId)}:0`]
				]);
				await m.settle();
				expect(w.pair.received[w.C.side]).to.deep.equal([hex8(send.hash)]);
				expect(m.ePayment(send.hash)).to.equal('COMPLETED');
				expect(m.overlayHtlcs()).to.deep.equal([]);
				expect(endsText(w).sort()).to.deep.equal([
					`incoming fulfilled ${hex8(m.overlayId)}`,
					`outgoing fulfilled ${hex8(w.p.channelId)}`
				]);
				expect(w.rows()).to.deep.equal([]);
				expect(w.links()).to.deep.equal([]);
				expect(historyOf(w)).to.deep.equal([
					plain({
						inChannelId: hex(m.overlayId),
						outChannelId: w.p.id,
						amountInMsat: 6_000n,
						amountOutMsat: 5_000n,
						feeMsat: 1_000n,
						auxiliary: true,
						inAuxiliaryAmount: 5n,
						inWireAmountMsat: 354_000n,
						outAuxiliaryAmount: 7n,
						outWireAmountMsat: 1_000_000n,
						nextHopScid: hex(w.alias()),
						outAllocations: SEVEN
					})
				]);
				await m.block();
				expect(w.ends.length).to.equal(2);
				m.close();
			});
		});

	for (const generation of [5, 6] as const)
		it(`X2 (${generation}). C, then B, then E, named: the row's ask with in, taken with the worth, the overlay add with its link; E's fulfil: the preimage, C's outbox fulfil, the link's delete with one history row; after one block both ends once`, async () => {
			await withPaymentsSwitch(async () => {
				const m = await mixedWorld(s, { generation });
				const { w } = m;
				const order = orderOf(w);
				const add = m.cToE({ hold: true });
				expect(add.ok).to.equal(true);
				await m.settle();
				expect(w.asks.length).to.equal(1);
				expect((w.asks[0].incoming as { kind?: string }).kind).to.equal(
					'profile'
				);
				expect(
					(w.asks[0].outgoing as { channelId: Buffer }).channelId.equals(
						m.overlayId
					)
				).to.equal(true);
				const first = order.findIndex((x) => x.startsWith('row'));
				expect(
					order.slice(
						first,
						order.indexOf(
							'commit channel_state,channel_key_index,forwarded_htlc'
						) + 1
					)
				).to.deep.equal([
					'row +ask +in.allocations +in.wireAmountMsat',
					'row +in.valueMsat +taken',
					// The overlay add with its link in one write (#2098).
					'commit channel_state,channel_key_index,forwarded_htlc'
				]);
				expect(plain(cRowOf(w, add.id)!.ask)).to.deep.equal({
					shortChannelId: hex(m.overlayAlias()),
					amountToForwardMsat: '5000'
				});
				expect(
					(cRowOf(w, add.id) as Record<string, { valueMsat?: string }>).in
						.valueMsat
				).to.equal('6000');
				expect(w.links()).to.deep.equal([
					`offered-0 <- ${hex8(w.p.channelId)}:${add.id}`
				]);
				const out = w.B.manager
					.getChannel(m.overlayId)!
					.getFullState()
					.htlcs.get('offered-0')!;
				expect(out.forwardOf?.channelId.equals(w.p.channelId)).to.equal(true);
				expect(out.forwardOf?.htlcId).to.equal(add.id);
				expect(out.forwardTerms?.incomingValueMsat).to.equal(6_000n);
				// E's fulfil.
				const mark = order.length;
				expect(m.e.node.settleHeldHtlc(add.hash)).to.equal(true);
				await m.settle();
				expect(
					order
						.slice(mark)
						.filter(
							(x) =>
								x.startsWith('outbox') ||
								/payment_preimage|forwarded_htlc|forwarding_event/.test(x)
						)
				).to.deep.equal([
					// As 5b1's I1: the preimage, then C's outbox fulfil.
					'commit payment_preimage',
					'commit payment_preimage',
					`outbox fulfill ${add.id}`,
					'commit delete_forwarded_htlc,forwarding_event'
				]);
				const preimage = internals(m.e.node).preimages.get(hex(add.hash))!;
				expect(w.cFulfilled).to.deep.equal([`${add.id} ${hex8(preimage)}`]);
				expect(w.links()).to.deep.equal([]);
				expect(historyOf(w)).to.deep.equal([
					plain({
						inChannelId: w.p.id,
						outChannelId: hex(m.overlayId),
						amountInMsat: 6_000n,
						amountOutMsat: 5_000n,
						feeMsat: 1_000n,
						auxiliary: true,
						inAuxiliaryAmount: 7n,
						inWireAmountMsat: 1_000_000n,
						inAllocations: SEVEN,
						outAuxiliaryAmount: 5n,
						outWireAmountMsat: 354_000n,
						nextHopScid: hex(m.overlayAlias())
					})
				]);
				await m.block();
				expect(endsText(w).sort()).to.deep.equal([
					`incoming fulfilled ${hex8(w.p.channelId)}`,
					`outgoing fulfilled ${hex8(m.overlayId)}`
				]);
				expect(w.rows()).to.deep.equal([]);
				m.close();
			});
		});

	it("X3. E, then B, then the profile by a quote (M1's P3 case, moved): no outgoing in the ask, the quote names the profile, 5a's pre-checks after the terms; placed and paid", async () => {
		await withPaymentsSwitch(async () => {
			const m = await mixedWorld(s, { generation: 5 });
			const { w } = m;
			// 5a's pre-check after the terms: the out's sponsor coins, read once
			// for the profile channel after the host answered.
			const checked: string[] = [];
			const node = internals(w.B.node) as unknown as Record<
				string,
				(...a: unknown[]) => unknown
			>;
			const pre = node.profileForwardChannelRefusal.bind(w.B.node);
			node.profileForwardChannelRefusal = (...a: unknown[]): unknown => {
				checked.push(`asks ${w.asks.length}`);
				return pre(...a);
			};
			const n0 = w.logs.length;
			const send = m.eSend({ scid: QUOTE });
			await m.settle();
			expect(w.asks.length).to.equal(1);
			expect(w.asks[0].outgoing).to.equal(undefined);
			expect(checked).to.deep.equal(['asks 1']);
			expect(reasonsSince(w, n0)).to.deep.equal([]);
			expect(w.pair.received[w.C.side]).to.deep.equal([hex8(send.hash)]);
			expect(m.ePayment(send.hash)).to.equal('COMPLETED');
			expect(w.history().map((h) => h.nextHopScid)).to.deep.equal([hex(QUOTE)]);
			expect(endsText(w).sort()).to.deep.equal([
				`incoming fulfilled ${hex8(m.overlayId)}`,
				`outgoing fulfilled ${hex8(w.p.channelId)}`
			]);
			m.close();
		});
	});

	it("X4. C, then B, then the overlay by a quote (I2's case, moved): the overlay's checks after the terms; placed and paid", async () => {
		await withPaymentsSwitch(async () => {
			const m = await mixedWorld(s, { generation: 5 });
			const { w } = m;
			const checked: string[] = [];
			const node = internals(w.B.node) as unknown as Record<
				string,
				(...a: unknown[]) => unknown
			>;
			const pre = node.assetForwardChannelRefusal.bind(w.B.node);
			node.assetForwardChannelRefusal = (...a: unknown[]): unknown => {
				if ((a[0] as Buffer).equals(m.overlayId))
					checked.push(`asks ${w.asks.length}`);
				return pre(...a);
			};
			const n0 = w.logs.length;
			const add = m.cToE({ scid: QUOTE, hold: true });
			await m.settle();
			expect(w.asks.length).to.equal(1);
			expect(w.asks[0].outgoing).to.equal(undefined);
			expect(checked).to.deep.equal(['asks 1']);
			expect(reasonsSince(w, n0)).to.deep.equal([]);
			expect(w.links()).to.deep.equal([
				`offered-0 <- ${hex8(w.p.channelId)}:${add.id}`
			]);
			expect(m.e.node.settleHeldHtlc(add.hash)).to.equal(true);
			await m.settle();
			expect(w.cFulfilled.length).to.equal(1);
			expect(w.history().map((h) => h.nextHopScid)).to.deep.equal([hex(QUOTE)]);
			await m.block();
			expect(endsText(w).sort()).to.deep.equal([
				`incoming fulfilled ${hex8(w.p.channelId)}`,
				`outgoing fulfilled ${hex8(m.overlayId)}`
			]);
			m.close();
		});
	});
});
