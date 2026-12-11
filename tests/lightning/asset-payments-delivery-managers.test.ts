/**
 * #2187 Step 3b2, contract section 15 with v1.1: delivery between two
 * channel managers (helpers/conversion-managers.ts), with both live inits
 * carrying the pair and both hosts declaring the payments version, and in
 * the asset era a conversion made (6c: `lockRun(s, 'plain', { payments:
 * true })` and `adoptBoth(r)`).
 *
 * - D1 guard (green at base; control: D6 and D8): with the switch off a
 *   peer's version 1 add round writes no delivery record, emits no event
 *   and is not failed back.
 * - D8 (5, 6): delivered at a round's end, at the start pass after a
 *   restart before any peer, and at a reestablish.
 * - D10 (5): a channel the start pass did not cover delivers the peer's
 *   add of its first round: the start is that round's height (v1.1
 *   MUST-7).
 * - K2 (6): a conversion refused T15 with a round delivery undelivered and
 *   with an outcome its host has not taken, and started once both are.
 * - D2 (6c): each kind once and in order in the era, the fulfil's preimage
 *   recorded before its event; the host's outcomes carry no state.
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import {
	PAIR_HEIGHT,
	agreeOnTerms,
	conversionPair,
	startConversion,
	track,
	type IConversionPair
} from './helpers/conversion-managers';
import { adoptBoth, lockRun } from './helpers/conversion-lock';
import { settleLong } from './helpers/conversion-two-exits';
import {
	ASSET,
	hashOf,
	paymentsSwitch,
	preimageOf,
	withPaymentsSwitch,
	withPaymentsSwitchOff
} from './helpers/asset-payments-round';
import {
	deliverAllOf,
	nextIdOf,
	pendingOf,
	profileAdd
} from './helpers/asset-payments-outbox';
import {
	deliveryEvents,
	deliveryRecordsOf,
	hostOutcomes
} from './helpers/asset-payments-delivery';
import type { AssetUpdateChange } from '../../src/lightning/channel/asset-splice-update-provider';

const T12 = 'Error: Asset update delivery failed: listener down';
const T15 = 'Asset conversion requires every asset update delivered';
const SHA = Buffer.alloc(32, 0x44);
const REASON = Buffer.alloc(292, 9);
const ok = { ok: true, actions: [] };
const hex8 = (b: Buffer): string => b.toString('hex').slice(0, 8);
const forwarded = (id: bigint, n: number): string =>
	`forwarded ${id} 1000000 ${hex8(hashOf(n))}`;

/** Both hosts declare the payments version (the stub host gains it only here). */
function declare(p: IConversionPair): void {
	for (const h of p.dualFunding)
		(
			h as unknown as { assetSplicePaymentsVersion?: number }
		).assetSplicePaymentsVersion = 1;
}
const headOf = (p: IConversionPair, i: 0 | 1): string => {
	const h = p.stores[i].assetSpliceUpdateHead(p.id);
	return `next=${h.nextNumber} inProgress=${!!h.inProgress}`;
};
const tipOf = (p: IConversionPair, i: 0 | 1): number =>
	(p.managers[i] as unknown as { _currentBlockHeight: number })
		._currentBlockHeight;
/** Side i admits an add at its next id, payment `n`. */
function addAt(p: IConversionPair, i: 0 | 1, n: number): bigint {
	const id = nextIdOf(p.stores[i], p.id);
	expect(
		profileAdd(p.managers[i], p.channelId, id, n, {
			cltvExpiry: tipOf(p, i) + 400
		})
	).to.deep.equal(ok);
	return id;
}
/** Start a conversion from the opener and give its error, if any. */
async function convert(p: IConversionPair): Promise<string | undefined> {
	agreeOnTerms(p);
	const t = track(
		startConversion(p.managers[p.opener], p.channelId, {
			reference: Buffer.alloc(8, 3)
		})
	);
	await settleLong(p);
	await t.done;
	return t.error;
}

describe('Routed asset payments: delivery between managers (#2187 Step 3b2, section 15, D1 guard, D8, D10, K2 and D2 in the era)', function () {
	this.timeout(150000);
	const s = scratch('asset-payments-delivery-managers-');
	after(() => s.release());

	it("D1 guard (green at base; control: D6 and D8). with the switch off a peer's version 1 add round writes no delivery record, emits no event and is not failed back", async () => {
		// #2187 Step 6d (4.3): the switch is on by default, so the guard
		// builds its world with the switch off itself, as at the base.
		await withPaymentsSwitchOff(async () => {
			const p = await conversionPair(s, 'asset', {
				generations: [5, 5],
				payments: true
			});
			declare(p);
			expect(paymentsSwitch().enabled).to.equal(false);
			const O = p.opener,
				A = (1 - O) as 0 | 1;
			const events: string[] = [];
			deliveryEvents(p.managers[O], events);
			const add: AssetUpdateChange = {
				kind: 'add',
				htlc: {
					id: 0n,
					offeredBy: 'local',
					amountMsat: 1_000_000n,
					paymentHash: hashOf(1),
					cltvExpiry: PAIR_HEIGHT + 400,
					allocations: [{ assetId: ASSET, units: 3n }]
				}
			};
			await p.managers[A].startAssetSpliceUpdate(p.channelId, [add]);
			await settleLong(p);
			deliverAllOf(p.managers[O])();
			p.managers[O].handleNewBlock(PAIR_HEIGHT + 1);
			await settleLong(p);
			for (const i of [O, A]) {
				expect(headOf(p, i)).to.equal('next=2 inProgress=false');
				expect(deliveryRecordsOf(p.stores[i], p.id)).to.deep.equal([]);
			}
			expect(
				p.stores[O].assetSpliceUpdateHead(p.id).committed!.htlcs.map(
					(h) => h.offeredBy + '/' + h.id
				)
			).to.deep.equal(['peer/0']);
			expect(events).to.deep.equal([]);
			expect(pendingOf(p.stores[O], p.id)).to.deep.equal([]);
		});
	});

	for (const g of [5, 6] as const)
		it(`D8 (generation ${g}). deliveries are made at a round's end, at the start pass after a restart before any peer, and at a reestablish with no block between`, async () => {
			await withPaymentsSwitch(async () => {
				const p = await conversionPair(s, 'asset', {
					generations: [g, g],
					payments: true
				});
				declare(p);
				const O = p.opener,
					A = (1 - O) as 0 | 1;
				let down = false;
				const events: string[] = [];
				deliveryEvents(p.managers[O], events, () => down);
				// At a round's end.
				addAt(p, A, 100);
				await settleLong(p);
				expect(events).to.deep.equal([forwarded(0n, 100)]);
				// At the start pass after a restart, before any peer.
				down = true;
				addAt(p, A, 101);
				await settleLong(p);
				expect(p.errors[O]).to.include(T12);
				p.crash(O);
				const after: string[] = [];
				deliveryEvents(p.managers[O], after, () => down);
				down = false;
				deliverAllOf(p.managers[O])();
				await settleLong(p);
				expect(p.link.connected).to.equal(false);
				expect(after).to.deep.equal([forwarded(1n, 101)]);
				await p.reconnect();
				await settleLong(p);
				// At a reestablish, with no block between.
				down = true;
				addAt(p, A, 102);
				await settleLong(p);
				expect(after).to.deep.equal([forwarded(1n, 101)]);
				down = false;
				p.disconnect();
				await p.reconnect();
				await settleLong(p);
				expect(after).to.deep.equal([forwarded(1n, 101), forwarded(2n, 102)]);
				expect(
					deliveryRecordsOf(p.stores[O], p.id).filter((r) =>
						r.startsWith('ack')
					)
				).to.have.length(3);
			});
		});

	it("D10. a channel the start pass did not cover (its host declared after it) delivers the peer's add of its first round: the start is that round's height (v1.1 MUST-7)", async () => {
		await withPaymentsSwitch(async () => {
			const p = await conversionPair(s, 'asset', {
				generations: [5, 5],
				payments: true
			});
			const O = p.opener,
				A = (1 - O) as 0 | 1;
			// The start pass runs before the channel is of the profile.
			for (const i of [O, A]) deliverAllOf(p.managers[i])();
			await settleLong(p);
			expect(deliveryRecordsOf(p.stores[O], p.id)).to.deep.equal([]);
			declare(p);
			const events: string[] = [];
			deliveryEvents(p.managers[O], events);
			addAt(p, A, 100);
			await settleLong(p);
			expect(headOf(p, O)).to.equal('next=2 inProgress=false');
			expect(events).to.deep.equal([forwarded(0n, 100)]);
			expect(deliveryRecordsOf(p.stores[O], p.id)).to.deep.equal([
				'start 1',
				'ack 1/0'
			]);
			expect(deliveryRecordsOf(p.stores[A], p.id)).to.deep.equal(['start 1']);
		});
	});

	it('K2 (generation 6). a conversion is refused T15 with a round delivery undelivered, and with an outcome its host has not taken, and starts once both are delivered', async () => {
		await withPaymentsSwitch(async () => {
			const p = await conversionPair(s, 'asset', {
				generations: [6, 6],
				payments: true
			});
			declare(p);
			const O = p.opener,
				A = (1 - O) as 0 | 1;
			let listenerDown = true,
				hostDown = false;
			const events: string[] = [],
				outcomes: string[] = [];
			deliveryEvents(p.managers[O], events, () => listenerDown);
			hostOutcomes(p.managers[O], outcomes, () => hostDown);
			// The peer's fulfil of O's add, its delivery failing at O.
			const first = addAt(p, O, 1);
			await settleLong(p);
			expect(
				p.managers[A].fulfillHtlc(p.channelId, first, preimageOf(1))
			).to.deep.equal(ok);
			await settleLong(p);
			expect(
				p.stores[O].assetSpliceUpdateHead(p.id).committed!.htlcs
			).to.deep.equal([]);
			expect(outcomes).to.have.length(1);
			expect(await convert(p)).to.equal(T15);
			listenerDown = false;
			p.managers[O].handleNewBlock(PAIR_HEIGHT + 1);
			await settleLong(p);
			expect(events).to.deep.equal([
				`fulfilled ${first} ${hex8(preimageOf(1))}`
			]);
			// The peer's fail of another add, its outcome not taken at O.
			hostDown = true;
			const second = addAt(p, O, 2);
			await settleLong(p);
			expect(p.managers[A].failHtlc(p.channelId, second, REASON)).to.deep.equal(
				ok
			);
			await settleLong(p);
			expect(events).to.have.length(2);
			expect(outcomes).to.have.length(1);
			expect(await convert(p)).to.equal(T15);
			hostDown = false;
			p.managers[O].handleNewBlock(PAIR_HEIGHT + 2);
			await settleLong(p);
			expect(outcomes).to.have.length(2);
			expect(await convert(p)).to.equal(undefined);
		});
	});

	it("D2 (6c). in an asset era a conversion made, each kind is delivered once and in order, the fulfil's preimage recorded before its event, only after both revocations; the host's outcomes carry no state", async () => {
		await withPaymentsSwitch(async () => {
			const r = await lockRun(s, 'plain', { payments: true });
			await adoptBoth(r);
			const p = r.p;
			declare(p);
			const O = p.opener,
				A = (1 - O) as 0 | 1;
			const toO: string[] = [],
				toA: string[] = [],
				outcomes: string[] = [];
			deliveryEvents(p.managers[O], toO);
			deliveryEvents(p.managers[A], toA);
			hostOutcomes(p.managers[A], outcomes);
			// The fulfil's preimage is recorded before its event.
			const order: string[] = [];
			const m = p.managers[A] as unknown as {
				recordPreimage(hash: Buffer, preimage: Buffer): void;
			};
			const record = m.recordPreimage.bind(m);
			m.recordPreimage = (hash: Buffer, preimage: Buffer): void => {
				order.push('preimage ' + hex8(hash));
				record(hash, preimage);
			};
			(m as unknown as { on(e: string, f: () => void): void }).on(
				'htlc:fulfilled',
				(): void => {
					order.push('fulfilled');
				}
			);
			// A's three adds, its revocation to O held until released.
			p.link.hold((x) => x.from === A && x.name === 'REVOKE_AND_ACK', true);
			const ids = [addAt(p, A, 100), addAt(p, A, 101), addAt(p, A, 102)];
			await settleLong(p);
			expect(toO).to.deep.equal([]);
			p.link.release();
			await settleLong(p);
			expect(toO).to.deep.equal([
				`forwarded ${ids[0]} 1000000 ${hex8(hashOf(100))}`,
				`forwarded ${ids[1]} 1000000 ${hex8(hashOf(101))}`,
				`forwarded ${ids[2]} 1000000 ${hex8(hashOf(102))}`
			]);
			// O's fulfil, fail and malformed fail in one round.
			const mo = p.managers[O];
			expect(
				mo.fulfillHtlc(p.channelId, ids[0], preimageOf(100))
			).to.deep.equal(ok);
			expect(mo.failHtlc(p.channelId, ids[1], REASON)).to.deep.equal(ok);
			expect(
				mo.failMalformedHtlc(p.channelId, ids[2], SHA, 0x8000 | 4)
			).to.deep.equal(ok);
			await settleLong(p);
			expect(toA).to.deep.equal([
				`fulfilled ${ids[0]} ${hex8(preimageOf(100))}`,
				`failed ${ids[1]} 292`,
				`malformed ${ids[2]} ${hex8(SHA)} ${0x8000 | 4}`
			]);
			expect(order).to.deep.equal([
				'preimage ' + hex8(hashOf(100)),
				'fulfilled'
			]);
			const tag = hex8(p.channelId) + ' ' + p.nodeIds[O].slice(0, 8);
			expect(outcomes).to.deep.equal([
				`fulfilled OFFERED ${ids[0]} 3 ${hex8(hashOf(100))} no state ${tag}`,
				`failed OFFERED ${ids[1]} 3 ${hex8(hashOf(101))} no state ${tag}`,
				`failed OFFERED ${ids[2]} 3 ${hex8(hashOf(102))} no state ${tag}`
			]);
			// Each once: a block and a reestablish deliver nothing again.
			for (const i of [O, A]) p.managers[i].handleNewBlock(tipOf(p, i) + 1);
			p.disconnect();
			await p.reconnect();
			await settleLong(p);
			expect(toO).to.have.length(3);
			expect(toA).to.have.length(3);
			expect(outcomes).to.have.length(3);
		});
	});
});
