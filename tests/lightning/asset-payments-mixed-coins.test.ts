/**
 * #2187 Step 7, contract section 9 with v1.1 (7a): each leg's coins in
 * the mixed world (helpers/asset-payments-mixed.ts). B's provider's
 * `getFixedOutputFeeStatus` answers a pool with no coin ready, and its
 * `sponsorCoinsReady` is stubbed (readyAt); the overlay channel is read
 * with bit 450 on B through a wrapper of its Channel's `getFullState`,
 * never written into the state (v1.1 NIT-5).
 *
 * - K1 (guard, green at base; control K3): a fixed overlay inbound, the
 *   pool short: the pool's text before the ask (named), no row key,
 *   unasked, 4103 at E.
 * - K2: an overlay inbound, sponsor coins short: T3 before the ask
 *   (named) and after the terms (quote).
 * - K3: a profile inbound toward a fixed overlay out, the pool short: the
 *   pool's text counting one more, before the ask (named) and after the
 *   terms (quote).
 * - K4 (guard, green at base; control K2): a profile inbound, sponsor
 *   coins short: T3 before the ask.
 * - K5 (pin, section 1.6): an overlay addHtlc that throws once: B's
 *   sponsor count for C's channel unchanged, the memory link gone.
 * - K6 (section 1.7a): a fixed overlay out of a profile inbound, E
 *   holding: its timeout's deadline is the inbound's expiry less 18 less 6.
 * - G1 (guard, green at base): the version deleted live from both hosts:
 *   E's HTLC naming the profile alias is asked as a quote, and terms naming
 *   the profile are refused; no row key, no outbox record.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log.
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { withAssetForwards, withAssetOpens } from './helpers/auxiliary-nodes';
import { QUOTE, cRowOf, outboxCount } from './helpers/asset-payments-forward';
import {
	TCF,
	hex8,
	reasonsSince
} from './helpers/asset-payments-forward-across';
import { readyAt, T3 } from './helpers/asset-payments-refusals';
import { mixedWorld, type IMixedWorld } from './helpers/asset-payments-mixed';
import { Feature, FeatureFlags } from '../../src/lightning/features/flags';

const POOL = (n: number): string =>
	`the fee coins ready pay for 0 spends on the chain and the forward would leave the node with ${n} to pay for`;
const NOT_AN_ASSET_CHANNEL =
	'outgoingChannel is not an asset channel of this node with the peer it names';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/** B reads the overlay channel's type with bit 450, for reads only. */
function fixedOverlay(m: IMixedWorld): () => void {
	const ch = m.w.B.manager.getChannel(m.overlayId)! as unknown as {
		getFullState(): Record<string, unknown>;
	};
	const real = ch.getFullState.bind(ch);
	const flags = FeatureFlags.fromBuffer(real().channelType as Buffer);
	flags.setBit(Feature.OPTION_ASSET_FIXED_HTLC_OUTPUTS);
	const fixed = flags.toBuffer();
	ch.getFullState = (): Record<string, unknown> => ({
		...real(),
		channelType: fixed
	});
	return (): void => {
		ch.getFullState = real;
	};
}

/**
 * B reads the overlay channel's type with bit 450 only while it decides a
 * forward (handleForwardHtlc), so the channel's own rounds sign as opened.
 */
function fixedWhileForwarding(m: IMixedWorld): void {
	const node = m.w.B.node as Any;
	const handle = node.handleForwardHtlc.bind(m.w.B.node);
	node.handleForwardHtlc = (...a: unknown[]): unknown => {
		const back = fixedOverlay(m);
		try {
			return handle(...a);
		} finally {
			back();
		}
	};
}

/** B's pool answers no coin ready. */
function poolShort(m: IMixedWorld): void {
	(m.w.B.node as Any).fundingProvider.getFixedOutputFeeStatus =
		(): unknown => ({
			available: true,
			policy: { maxFeeSatoshis: 2000, preparationFeeRatePerVbyte: 1 },
			budget: { remainingSatoshis: 1_000_000n },
			feeCoins: {
				ready: 0,
				readySatoshis: 0n,
				readyCoinSatoshis: [],
				unconfirmed: 0
			}
		});
}

describe("Routed asset payments: each leg's coins in a forward between the overlay and the private splice profile (#2187 Step 7, section 9 with v1.1, K1 to K6, G1)", function () {
	this.timeout(120000);
	withAssetOpens();
	withAssetForwards();
	const s = scratch('asset-payments-mixed-coins-');
	afterEach(() => s.release());

	it('K1 (guard, green at base; control K3). a fixed overlay inbound, the pool short: the pool text before the ask (named), no row key, unasked, 4103 at E', async () => {
		await withPaymentsSwitch(async () => {
			const m = await mixedWorld(s, { generation: 5 });
			const { w } = m;
			fixedWhileForwarding(m);
			poolShort(m);
			const n0 = w.logs.length;
			const send = m.eSend();
			await m.settle();
			expect(reasonsSince(w, n0)).to.deep.equal([POOL(1)]);
			expect(w.asks).to.deep.equal([]);
			expect(w.rows()).to.deep.equal([]);
			expect(m.ePayment(send.hash)).to.equal('FAILED');
			expect(w.pair.received[w.C.side]).to.deep.equal([]);
			m.close();
		});
	});

	it('K2. an overlay inbound with sponsor coins short: T3 before the ask (named) and after the terms (quote)', async () => {
		await withPaymentsSwitch(async () => {
			const m = await mixedWorld(s, { generation: 5 });
			const { w } = m;
			readyAt(w.B.node, 1);
			let n0 = w.logs.length;
			const named = m.eSend();
			await m.settle();
			expect(reasonsSince(w, n0)).to.deep.equal([T3(1, 4)]);
			expect(w.asks).to.deep.equal([]);
			expect(m.ePayment(named.hash)).to.equal('FAILED');
			n0 = w.logs.length;
			const quote = m.eSend({ scid: QUOTE });
			await m.settle();
			expect(w.asks.length).to.equal(1);
			expect(reasonsSince(w, n0)).to.deep.equal([T3(1, 4)]);
			expect(m.ePayment(quote.hash)).to.equal('FAILED');
			expect(w.rows().filter((r) => r.row.out)).to.deep.equal([]);
			expect(w.links()).to.deep.equal([]);
			m.close();
		});
	});

	it('K3. a profile inbound toward a fixed overlay out, the pool short: the pool text counting one more, before the ask (named) and after the terms (quote)', async () => {
		await withPaymentsSwitch(async () => {
			const m = await mixedWorld(s, { generation: 5 });
			const { w } = m;
			fixedOverlay(m);
			poolShort(m);
			let n0 = w.logs.length;
			const named = m.cToE();
			await m.settle();
			expect(reasonsSince(w, n0)).to.deep.equal([POOL(1)]);
			expect(w.asks).to.deep.equal([]);
			expect(cRowOf(w, named.id)).to.equal(undefined);
			n0 = w.logs.length;
			const quote = m.cToE({ scid: QUOTE });
			await m.settle();
			expect(w.asks.length).to.equal(1);
			expect(reasonsSince(w, n0)).to.deep.equal([POOL(1)]);
			expect(w.cFailed).to.deep.equal([
				`${named.id} origin 0 code ${TCF}`,
				`${quote.id} origin 0 code ${TCF}`
			]);
			expect(m.overlayHtlcs()).to.deep.equal([]);
			m.close();
		});
	});

	it('K4 (guard, green at base; control K2). a profile inbound with sponsor coins short: T3 before the ask', async () => {
		await withPaymentsSwitch(async () => {
			const m = await mixedWorld(s, { generation: 5 });
			const { w } = m;
			readyAt(w.B.node, 1);
			const n0 = w.logs.length;
			const add = m.cToE();
			await m.settle();
			expect(reasonsSince(w, n0)).to.deep.equal([T3(1, 4)]);
			expect(w.asks).to.deep.equal([]);
			expect(cRowOf(w, add.id)).to.equal(undefined);
			expect(w.cFailed).to.deep.equal([`${add.id} origin 0 code ${TCF}`]);
			m.close();
		});
	});

	it("K5 (pin, section 1.6). an overlay addHtlc that throws once for the overlay id: B's sponsor count for C's channel is unchanged, and the memory link is gone", async () => {
		await withPaymentsSwitch(async () => {
			const m = await mixedWorld(s, { generation: 5 });
			const { w } = m;
			const taken = (): number | undefined =>
				(w.B.node as Any).sponsorTakenSince.get(w.p.id);
			const before = taken();
			const cm = w.B.manager as unknown as Record<
				string,
				(id: Buffer, ...a: unknown[]) => unknown
			>;
			const add = cm.addHtlc.bind(w.B.manager);
			let threw = 0;
			cm.addHtlc = (id: Buffer, ...a: unknown[]): unknown => {
				if (Buffer.isBuffer(id) && id.equals(m.overlayId) && threw === 0) {
					threw++;
					throw new Error('test: the add throws');
				}
				return add(id, ...a);
			};
			m.cToE();
			await m.settle();
			expect(threw).to.equal(1);
			expect(taken()).to.equal(before);
			expect(w.links()).to.deep.equal([]);
			expect(m.overlayHtlcs()).to.deep.equal([]);
			m.close();
		});
	});

	it("K6 (section 1.7a). C, then B, then a fixed overlay out to E, E holding: B's monitor of the overlay channel is given the out's deadline, the inbound's expiry less 18 less 6", async () => {
		await withPaymentsSwitch(async () => {
			const m = await mixedWorld(s, { generation: 5 });
			const { w } = m;
			const add = m.cToE({ hold: true });
			await m.settle();
			expect(m.overlayHtlcs()).to.deep.equal(['offered-0 COMMITTED']);
			const back = fixedOverlay(m);
			const given: string[] = [];
			const cm = w.B.manager as unknown as {
				setOfferedHtlcDeadlines(by: Map<string, Map<bigint, number>>): void;
			};
			const set = cm.setOfferedHtlcDeadlines.bind(w.B.manager);
			cm.setOfferedHtlcDeadlines = (by): void => {
				for (const [id, d] of by)
					for (const [htlcId, h] of d)
						given.push(`${id.slice(0, 8)} offered-${htlcId} by ${h}`);
				set(by);
			};
			(w.B.node as Any).pushForwardTimeoutDeadlines();
			back();
			expect(given).to.deep.equal([
				`${hex8(m.overlayId)} offered-0 by ${add.cltv - 18 - 6}`
			]);
			m.close();
		});
	});

	it("G1 (guard, green at base). B's host's version deleted live from the manager's host and the node's: E's HTLC naming the profile alias is asked as a quote, and terms naming the profile are refused; no row key, no outbox record", async () => {
		await withPaymentsSwitch(async () => {
			const m = await mixedWorld(s, { generation: 5 });
			const { w } = m;
			const host = w.p.dualFunding[w.B.side] as unknown as Record<
				string,
				unknown
			>;
			const nodeHost = (
				w.B.node as unknown as {
					auxiliaryChannels: { dualFunding: Record<string, unknown> };
				}
			).auxiliaryChannels.dualFunding;
			delete host.assetSplicePaymentsVersion;
			delete nodeHost.assetSplicePaymentsVersion;
			const appended = outboxCount(w);
			const n0 = w.logs.length;
			const send = m.eSend();
			await m.settle();
			expect(w.asks.length).to.equal(1);
			expect(w.asks[0].outgoing).to.equal(undefined);
			expect((w.asks[0].shortChannelId as Buffer).equals(w.alias())).to.equal(
				true
			);
			expect(reasonsSince(w, n0)).to.deep.equal([
				`the terms are refused: ${NOT_AN_ASSET_CHANNEL}`
			]);
			expect(w.rows()).to.deep.equal([]);
			expect(outboxCount(w)).to.equal(appended);
			expect(m.ePayment(send.hash)).to.equal('FAILED');
			m.close();
		});
	});
});
