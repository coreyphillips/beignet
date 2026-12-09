/**
 * #2187 Step 5a, contract section 16 with v1.1: the leg ends told to the
 * host, the counts, history and the manager's read of an offered HTLC's
 * end, for a forward from the lane F at B out over an asset channel of the
 * private splice profile to C (helpers/asset-payments-forward.ts), and in
 * 4a's node world (K1).
 *
 * - E2: forwardsInFlight in flight; with the host's hook throwing, the
 *   ends counted in undeliveredForwardLegEnds and one forward_leg_end_refused
 *   a block, the row kept; told once when it takes them, the key gone;
 *   eight tried a pass.
 * - E3: the lane's incoming end and the outgoing end, fulfilled and failed.
 * - H1 (5, 6): the history row after a restart, its column's JSON, a
 *   malformed field left out, and the frame codec's round trip.
 * - K1 (with v1.1 MUST-4 and SHOULD-1): assetPaymentsOfferedEnd's answers,
 *   a reused id and an id only an earlier close names; undefined and no
 *   read with the switch off.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import {
	ASSET,
	hashOf,
	paymentsSwitch,
	preimageOf,
	recordOf,
	withPaymentsSwitch
} from './helpers/asset-payments-round';
import { closesOf } from './helpers/asset-payments-outbox';
import {
	attempt,
	internals,
	profileNodeWorld,
	sendProfile
} from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	QUOTE,
	endText,
	offeredEndOf,
	profileForwardWorld,
	type IProfileForwardWorld
} from './helpers/asset-payments-forward';
import {
	decodeFrame,
	encodeFrame
} from '../../src/lightning/recovery/frame-codec';
import type { RecoveryFrame } from '../../src/lightning/recovery/types';
import type { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';

const P8 = 'forward_leg_end_refused';
const ASSET_B = '4d'.repeat(32);
const TWO = [
	{ assetId: ASSET, units: 7n },
	{ assetId: ASSET_B, units: 2n }
];

const json = (v: unknown): string =>
	JSON.stringify(v, (_k, x) =>
		typeof x === 'bigint'
			? String(x)
			: x instanceof Map
			? { map: [...x.entries()] }
			: x && x.type === 'Buffer'
			? 'buf:' + Buffer.from(x.data).toString('hex')
			: x
	);
const plain = (v: unknown): unknown => JSON.parse(json(v));
const hex = (b: Buffer): string => b.toString('hex');
const hex8 = (b: Buffer): string => b.toString('hex').slice(0, 8);
const infoOf = (w: IProfileForwardWorld): Record<string, unknown> =>
	w.B.node.getAuxiliaryChannelInfo(w.p.channelId) as unknown as Record<
		string,
		unknown
	>;
const refusals = (w: IProfileForwardWorld): Record<string, unknown>[] =>
	w.logs.filter((l) => l.action === P8).map((l) => l.data);

/** Count a store's calls of `methods` while `f` runs. */
async function callsOf(
	store: SqliteStorage,
	methods: string[],
	f: () => unknown
): Promise<number> {
	const own = store as unknown as Record<string, unknown>;
	let n = 0;
	const kept = methods.map((name): [string, boolean, unknown] => [
		name,
		Object.prototype.hasOwnProperty.call(own, name),
		own[name]
	]);
	for (const [name, , before] of kept) {
		const call = (before as (...a: unknown[]) => unknown).bind(store);
		own[name] = (...a: unknown[]): unknown => {
			n++;
			return call(...a);
		};
	}
	try {
		await f();
	} finally {
		for (const [name, has, before] of kept)
			if (has) own[name] = before;
			else delete own[name];
	}
	return n;
}

/** One forward from the lane by a quote to C's invoice, settled. */
async function forwardSettled(
	w: IProfileForwardWorld,
	o: { hold?: boolean } = {}
): Promise<{ paymentHash: Buffer; paymentSecret: Buffer }> {
	const inv = w.invoice(o);
	w.lane.add({ scid: QUOTE, hash: inv.paymentHash, secret: inv.paymentSecret });
	await w.settle();
	await w.settle();
	return inv;
}

describe('Routed asset payments: forward leg ends, history and the offered end (#2187 Step 5a, section 16 with v1.1, E2, E3, H1 and K1)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-forward-out-ends-');
	afterEach(() => s.release());

	it('E2. forwardsInFlight in flight; with the hook throwing, undeliveredForwardLegEnds 1 and one forward_leg_end_refused a block with the row kept; told once at the next block it takes them, the key gone; nine ends, eight tried a pass', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const inv = await forwardSettled(w, { hold: true });
			expect(infoOf(w).forwardsInFlight).to.equal(1);
			expect(infoOf(w).undeliveredForwardLegEnds).to.equal(undefined);
			w.endsDown.value = true;
			expect(w.C.node.settleHeldHtlc(inv.paymentHash)).to.equal(true);
			await w.settle();
			await w.settle();
			expect(w.lane.fulfilled.length).to.equal(1);
			expect(infoOf(w).forwardsInFlight).to.equal(undefined);
			expect(infoOf(w).undeliveredForwardLegEnds).to.equal(1);
			expect(w.rows().length).to.equal(1);
			const r0 = refusals(w).length;
			await w.block();
			expect(refusals(w).length).to.equal(r0 + 1);
			const last = refusals(w)[r0];
			expect(last.error).to.equal('ends down');
			expect(last.held).to.equal(2);
			await w.block();
			expect(refusals(w).length).to.equal(r0 + 2);
			expect(w.rows().length).to.equal(1);
			// Lifted: told once at the next block, the key gone.
			w.endsDown.value = false;
			const e0 = w.ends.length;
			await w.block();
			expect(w.ends.length).to.equal(e0 + 2);
			expect(w.rows()).to.deep.equal([]);
			expect(infoOf(w).undeliveredForwardLegEnds).to.equal(undefined);
			await w.block();
			expect(w.ends.length).to.equal(e0 + 2);
			// Nine forwards refused (a carrier of 0), each with its ends held.
			w.endsDown.value = true;
			w.answer.terms = (r): unknown => w.terms(r, { wireAmountMsat: 0n });
			for (let i = 0; i < 9; i++) {
				w.lane.add({ scid: QUOTE, hash: hashOf(40 + i) });
				await w.settle();
			}
			expect(infoOf(w).undeliveredForwardLegEnds).to.equal(9);
			const c0 = w.endCalls.length;
			await w.block();
			expect(w.endCalls.length - c0).to.equal(8);
			const c1 = w.endCalls.length;
			await w.block();
			expect(w.endCalls.length - c1).to.equal(8);
			w.close();
		});
	});

	it("E3. the lane's incoming end, fulfilled and failed, with F's channel and its amount and no allocations; the outgoing end with the allocations, units, the amount to forward and the next hop", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const k = w.nextId();
			const inv = await forwardSettled(w);
			expect(w.lane.fulfilled.length).to.equal(1);
			const leg = (l: string, h: Buffer): Record<string, unknown> =>
				w.ends.find((e) => e.leg === l && (e.paymentHash as Buffer).equals(h))!;
			const common = (h: Buffer, id: bigint): Record<string, unknown> => ({
				paymentHash: h,
				incomingChannelId: w.lane.id,
				incomingHtlcId: id,
				onChain: false,
				shortChannelId: QUOTE
			});
			for (const [h, id, outcome, out] of [
				[inv.paymentHash, 0n, 'fulfilled', k],
				[undefined, 1n, 'failed', k + 1n]
			] as const) {
				let hash = h as Buffer | undefined;
				if (!hash) {
					w.pair.valuation.value = (): unknown => {
						throw new Error('not for this payee');
					};
					hash = (await forwardSettled(w)).paymentHash;
					expect(w.lane.failed.length).to.equal(1);
				}
				const incoming = leg('incoming', hash);
				expect(incoming.customRecords).to.be.instanceOf(Map);
				expect((incoming.customRecords as Map<unknown, unknown>).size).to.equal(
					0
				);
				expect(plain(incoming), outcome).to.deep.equal(
					plain({
						...common(hash, id),
						leg: 'incoming',
						channelId: w.lane.id,
						htlcId: id,
						outcome,
						customRecords: new Map(),
						valueMsat: 6_000n
					})
				);
				const outgoing = leg('outgoing', hash);
				expect(plain(outgoing), outcome).to.deep.equal(
					plain({
						...common(hash, id),
						leg: 'outgoing',
						channelId: w.p.channelId,
						htlcId: out,
						outcome,
						auxiliaryAmount: 7n,
						allocations: [{ assetId: ASSET, units: 7n }],
						customRecords: new Map(),
						valueMsat: 5_000n
					})
				);
			}
			w.close();
		});
	});

	for (const gen of [5, 6] as const)
		it(`H1 (${gen}). the history row after a restart carries outAllocations with bigint units, its column's JSON with decimal strings; a malformed field leaves the row readable without it; the frame codec round-trips the allocations`, async () => {
			await withPaymentsSwitch(async () => {
				const w = await profileForwardWorld(s, { generation: gen });
				w.answer.terms = (r): unknown =>
					w.terms(r, { allocations: TWO, hostRecord: recordOf(4, 100) });
				await forwardSettled(w);
				expect(w.lane.fulfilled.length).to.equal(1);
				await w.restart();
				const [row] = w.history();
				expect(plain(row.outAllocations)).to.deep.equal(plain(TWO));
				expect(
					(row.outAllocations ?? []).map((a) => typeof a.units)
				).to.deep.equal(['bigint', 'bigint']);
				expect(row.inAllocations).to.equal(undefined);
				const db = (
					w.B.store as unknown as {
						db: {
							prepare(q: string): {
								all(): { auxiliary_json: string }[];
								run(...a: unknown[]): unknown;
							};
						};
					}
				).db;
				const stored = JSON.parse(
					db.prepare('SELECT auxiliary_json FROM forwarding_events').all()[0]
						.auxiliary_json
				) as Record<string, unknown>;
				expect(stored.outAllocations).to.deep.equal([
					{ assetId: ASSET, units: '7' },
					{ assetId: ASSET_B, units: '2' }
				]);
				db.prepare('UPDATE forwarding_events SET auxiliary_json = ?').run(
					JSON.stringify({
						...stored,
						outAllocations: [{ assetId: 'zz', units: 'x' }]
					})
				);
				const [read] = w.history();
				expect(read.outAllocations).to.equal(undefined);
				expect(read.outAuxiliaryAmount).to.equal(9n);
				expect(read.auxiliary).to.equal(true);
				// The frame codec, both ways.
				const event = {
					settledAt: 1_700_000_000_002,
					inChannelId: hex(w.lane.id),
					outChannelId: w.p.id,
					amountInMsat: 6_000n,
					amountOutMsat: 5_000n,
					feeMsat: 1_000n,
					auxiliary: true as const,
					inAllocations: [{ assetId: ASSET, units: 3n }],
					outAuxiliaryAmount: 9n,
					outWireAmountMsat: 1_000_000n,
					outAllocations: TWO,
					nextHopScid: hex(QUOTE)
				};
				const frame: RecoveryFrame = {
					version: 1,
					writerEpoch: 1n,
					sequence: 43n,
					previousFrameHash: Buffer.alloc(32, 1),
					timestamp: 1_700_000_000_000,
					mutations: [{ type: 'forwarding_event', event }],
					outboundMessages: []
				};
				const plaintext = encodeFrame(frame);
				const decoded = decodeFrame(plaintext);
				expect(encodeFrame(decoded).equals(plaintext)).to.equal(true);
				expect(
					(decoded.mutations[0] as { event: unknown }).event
				).to.deep.equal(event);
				w.close();
			});
		});

	it('K1 (v1.1 MUST-4, SHOULD-1). assetPaymentsOfferedEnd answers offered (pending, then committed), fulfil-undelivered, fulfilled with its preimage, failed, closed and none, a reused id failed and an id only an earlier close names; undefined and no read with the switch off', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodeWorld(s, { generation: 5 });
			const m = w.manager;
			const ch = w.p.channelId;
			const store = w.store(w.N);
			const end = (id: bigint, n?: number): string =>
				endText(
					offeredEndOf(m, ch, id, n === undefined ? undefined : hashOf(n))
				);
			// With the switch off: undefined, and nothing read.
			paymentsSwitch().enabled = false;
			let off = '';
			const reads = await callsOf(
				store,
				[
					'readAssetSpliceJournal',
					'loadFinalDaemonOpening',
					'loadFinalOpening'
				],
				() => {
					off = end(0n, 1);
				}
			);
			paymentsSwitch().enabled = true;
			expect([off, reads]).to.deep.equal(['undefined', 0]);
			// Offered: pending, then committed.
			expect(attempt(() => sendProfile(w, 1))).to.equal('returned PENDING');
			expect(end(0n, 1)).to.equal('offered');
			expect(end(0n, 9)).to.equal('none');
			await w.settle();
			expect(end(0n, 1)).to.equal('offered');
			expect(end(0n)).to.equal('offered');
			// The peer's fulfil, its delivery refused once by the node.
			const node = internals(w.node) as unknown as Record<
				string,
				(...a: unknown[]) => unknown
			>;
			const own = node.handleHtlcFulfilled.bind(w.node);
			let once = true;
			node.handleHtlcFulfilled = (...a: unknown[]): unknown => {
				if (once) {
					once = false;
					throw new Error('consumer down');
				}
				return own(...a);
			};
			expect(w.peer.fulfillHtlc(ch, 0n, preimageOf(1)).ok).to.equal(true);
			await w.settle();
			expect(once).to.equal(false);
			// #2187 Step 6b (section 7, NOTE-5): the answer carries the
			// delivery's preimage, the peer's fulfil's.
			expect(end(0n, 1)).to.equal(`fulfil-undelivered ${hex8(preimageOf(1))}`);
			expect(offeredEndOf(m, ch, 0n, hashOf(1))?.preimage).to.deep.equal(
				preimageOf(1)
			);
			await w.block();
			expect(end(0n, 1)).to.equal(`fulfilled ${hex8(preimageOf(1))}`);
			// The peer's fail.
			expect(attempt(() => sendProfile(w, 2))).to.equal('returned PENDING');
			await w.settle();
			expect(w.peer.failHtlc(ch, 1n, Buffer.alloc(292, 7)).ok).to.equal(true);
			await w.settle();
			await w.block();
			expect(end(1n, 2)).to.equal('failed');
			// A close by expiry at id 2, the link cut.
			expect(attempt(() => sendProfile(w, 3, { cltvDelta: 26 }))).to.equal(
				'returned PENDING'
			);
			w.cut();
			await w.block();
			await w.block();
			expect(closesOf(store, w.p.id).map((c) => c.ids)).to.deep.equal([['2']]);
			expect(end(2n, 3)).to.equal('closed');
			expect(end(2n, 9)).to.equal('none');
			await w.reconnect();
			// Id 2 reused, committed and failed.
			expect(attempt(() => sendProfile(w, 4))).to.equal('returned PENDING');
			await w.settle();
			expect(end(2n, 4)).to.equal('offered');
			expect(end(2n, 3)).to.equal('closed');
			expect(w.peer.failHtlc(ch, 2n, Buffer.alloc(292, 7)).ok).to.equal(true);
			await w.settle();
			await w.block();
			expect(end(2n, 4)).to.equal('failed');
			expect(end(2n, 3)).to.equal('closed');
			expect(end(2n, 9)).to.equal('none');
			expect(end(7n, 9)).to.equal('none');
			w.close();
		});
	});
});
