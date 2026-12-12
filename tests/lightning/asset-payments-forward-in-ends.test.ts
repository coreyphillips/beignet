/**
 * #2187 Step 5b1, contract section 13 with v1.1 SHOULD-1: the incoming
 * leg's end of a forward from C over the profile through B toward the
 * stand-in plain final lane G (helpers/asset-payments-forward.ts,
 * `outLane`), from B's own admission and the manager's read; the counts;
 * history.
 *
 * - E1: B's host takes leg ends only: no outcomes start is written; the
 *   incoming end is told once at the round's end (#2187 Step 7, 7c),
 *   fulfilled, with allocations.
 * - E2: with the host's hook throwing: forwardsInFlight while G's HTLC is
 *   out; after the round undeliveredForwardLegEnds 1 (the incoming end),
 *   one forward_leg_end_refused a block; lifted, told once, the key gone.
 * - E4: the resolution's row write throws (P9): the end is still told
 *   once, from the kept resolution, at the round's end (7c), failed in
 *   S1's flow.
 * - H1 (5, 6): I1's history row after a restart: inAllocations with bigint
 *   units, its column's JSON with decimal strings, inAuxiliaryAmount and
 *   inWireAmountMsat; the frame round-trips.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import {
	ASSET,
	preimageOf,
	recordOf,
	withPaymentsSwitch
} from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	feeOf,
	profileForwardWorld,
	type IProfileForwardWorld
} from './helpers/asset-payments-forward';
import {
	decodeFrame,
	encodeFrame
} from '../../src/lightning/recovery/frame-codec';
import type { RecoveryFrame } from '../../src/lightning/recovery/types';

const P8 = 'forward_leg_end_refused';
const P9 = 'asset_forward_row_failed';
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
const endsText = (w: IProfileForwardWorld, leg?: string): string[] =>
	w.ends
		.filter((e) => leg === undefined || e.leg === leg)
		.map(
			(e) =>
				`${String(e.leg)} ${String(e.outcome)} ${
					e.channelId ? hex8(e.channelId as Buffer) : '-'
				}`
		);
const infoOf = (w: IProfileForwardWorld): Record<string, unknown> =>
	w.B.node.getAuxiliaryChannelInfo(w.p.channelId) as unknown as Record<
		string,
		unknown
	>;
const count = (w: IProfileForwardWorld, action: string): number =>
	w.logs.filter((l) => l.action === action).length;

/** One forward from C through B toward G, fulfilled by D, its rounds settled. */
async function forwardFulfilled(
	w: IProfileForwardWorld,
	n: number,
	o: {
		allocations?: { assetId: string; units: bigint }[];
		hostRecord?: Buffer;
	} = {}
): Promise<{ id: bigint; hash: Buffer; preimage: Buffer }> {
	const preimage = preimageOf(n);
	const out = w.outLane.next;
	const add = w.cAdd({ scid: w.outLane.alias, preimage, ...o });
	await w.settle();
	expect(w.outLane.offered.has(out)).to.equal(true);
	w.outLane.fulfil(out, preimage);
	await w.settle();
	return { id: add.id, hash: add.hash, preimage };
}

describe('Routed asset payments: forwards in over a channel of the private splice profile, the incoming end and history (#2187 Step 5b1, section 13 with v1.1, E1, E2, E4, H1)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-forward-in-ends-');
	afterEach(() => s.release());

	it("E1 (v1.1 SHOULD-1). B's host takes leg ends only: no outcomes start is written; the incoming end is told once at the round's end (7c), fulfilled, with allocations", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, {
				generation: 5,
				outLane: true,
				auxiliary: { onHtlcResolved: undefined }
			});
			const tip = w.tip();
			const { id } = await forwardFulfilled(w, 81, { allocations: TWO });
			expect(w.cFulfilled.length).to.equal(1);
			// At the round's end, with no block (#2187 Step 7, 7c, section 3).
			expect(w.tip()).to.equal(tip);
			expect(endsText(w, 'incoming')).to.deep.equal([
				`incoming fulfilled ${hex8(w.p.channelId)}`
			]);
			const end = w.ends.find((e) => e.leg === 'incoming')!;
			expect(end.htlcId).to.equal(id);
			expect(plain(end.allocations)).to.deep.equal(plain(TWO));
			expect(end.auxiliaryAmount).to.equal(9n);
			await w.block();
			expect(endsText(w, 'incoming').length).to.equal(1);
			const starts = w.B.store
				.readAssetSpliceJournal<{ kind: string; stream?: string }>(w.p.id)
				.records.filter(
					(r) =>
						r.kind === 'asset-update-delivery-start' && r.stream === 'outcomes'
				);
			expect(starts).to.deep.equal([]);
			expect(w.rows()).to.deep.equal([]);
			w.close();
		});
	});

	it("E2. with the hook throwing: forwardsInFlight 1 while G's HTLC is out; after the round undeliveredForwardLegEnds 1 (the incoming end), one forward_leg_end_refused a block; lifted, told once at the next block, the key gone", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			w.endsDown.value = true;
			const preimage = preimageOf(82);
			w.cAdd({ scid: w.outLane.alias, preimage });
			await w.settle();
			expect(infoOf(w).forwardsInFlight).to.equal(1);
			expect(w.outLane.offered.has(0n), 'G offered').to.equal(true);
			w.outLane.fulfil(0n, preimage);
			await w.settle();
			expect(infoOf(w).forwardsInFlight).to.equal(undefined);
			await w.block();
			expect(infoOf(w).undeliveredForwardLegEnds).to.equal(1);
			const before = count(w, P8);
			await w.block();
			expect(count(w, P8) - before).to.equal(1);
			expect(infoOf(w).undeliveredForwardLegEnds).to.equal(1);
			expect(w.ends).to.deep.equal([]);
			w.endsDown.value = false;
			await w.block();
			expect(endsText(w, 'incoming')).to.deep.equal([
				`incoming fulfilled ${hex8(w.p.channelId)}`
			]);
			expect(endsText(w, 'outgoing')).to.deep.equal([
				`outgoing fulfilled ${hex8(w.outLane.id)}`
			]);
			expect(infoOf(w).undeliveredForwardLegEnds).to.equal(undefined);
			expect(w.rows()).to.deep.equal([]);
			await w.block();
			expect(endsText(w, 'incoming').length).to.equal(1);
			w.close();
		});
	});

	it("E4 (v1.1 SHOULD-1). the resolution's row write throws (P9): the end is still told once, from the kept resolution, at the round's end (7c), failed in S1's flow", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			const add = w.cAdd({ scid: w.outLane.alias, preimage: preimageOf(83) });
			await w.settle();
			// The row write that carries the resolution throws.
			const store = w.B.store as unknown as Record<
				string,
				(...a: unknown[]) => unknown
			>;
			const save = store.saveMetadata.bind(w.B.store);
			let thrown = 0;
			store.saveMetadata = (
				key: unknown,
				value: unknown,
				...a: unknown[]
			): unknown => {
				const row =
					String(key).startsWith('asset_forward:row:') &&
					(JSON.parse(String(value)) as { in?: { resolution?: string } });
				if (row && row.in?.resolution !== undefined) {
					thrown++;
					throw new Error('store busy');
				}
				return save(key, value, ...a);
			};
			const p9 = count(w, P9);
			expect(w.outLane.offered.has(0n), 'G offered').to.equal(true);
			w.outLane.fail(0n);
			await w.settle();
			expect(thrown).to.be.greaterThan(0);
			expect(count(w, P9)).to.be.greaterThan(p9);
			expect(w.cFailed.length).to.equal(1);
			// At the round's end, with no block (#2187 Step 7, 7c, section 3).
			expect(endsText(w, 'incoming')).to.deep.equal([
				`incoming failed ${hex8(w.p.channelId)}`
			]);
			expect(w.ends.find((e) => e.leg === 'incoming')!.htlcId).to.equal(add.id);
			await w.block();
			expect(endsText(w, 'incoming').length).to.equal(1);
			delete store.saveMetadata;
			w.close();
		});
	});

	for (const gen of [5, 6] as const)
		it(`H1 (${gen}). I1's history row after a restart: inAllocations with bigint units, its column's JSON with decimal strings, inAuxiliaryAmount and inWireAmountMsat; the frame codec round-trips`, async () => {
			await withPaymentsSwitch(async () => {
				const w = await profileForwardWorld(s, {
					generation: gen,
					outLane: true
				});
				await forwardFulfilled(w, 84, {
					allocations: TWO,
					hostRecord: recordOf(4, 100)
				});
				expect(w.cFulfilled.length).to.equal(1);
				await w.restart();
				const [row] = w.history();
				expect(row).to.not.equal(undefined);
				expect(plain(row.inAllocations)).to.deep.equal(plain(TWO));
				expect(
					(row.inAllocations ?? []).map((a) => typeof a.units)
				).to.deep.equal(['bigint', 'bigint']);
				expect(row.inAuxiliaryAmount).to.equal(9n);
				expect(row.inWireAmountMsat).to.equal(1_000_000n);
				expect(row.outAllocations).to.equal(undefined);
				expect(row.amountInMsat).to.equal(5_000n + feeOf(5_000n));
				expect(row.amountOutMsat).to.equal(5_000n);
				const db = (
					w.B.store as unknown as {
						db: {
							prepare(q: string): { all(): { auxiliary_json: string }[] };
						};
					}
				).db;
				const stored = JSON.parse(
					db.prepare('SELECT auxiliary_json FROM forwarding_events').all()[0]
						.auxiliary_json
				) as Record<string, unknown>;
				expect(stored.inAllocations).to.deep.equal([
					{ assetId: ASSET, units: '7' },
					{ assetId: ASSET_B, units: '2' }
				]);
				// The frame codec, both ways, with the row as it was written.
				const { id: _id, ...event } = row;
				void _id;
				const frame: RecoveryFrame = {
					version: 1,
					writerEpoch: 1n,
					sequence: 7n,
					previousFrameHash: Buffer.alloc(32, 1),
					timestamp: 1_700_000_000_000,
					mutations: [{ type: 'forwarding_event', event }],
					outboundMessages: []
				};
				const plaintext = encodeFrame(frame);
				const decoded = decodeFrame(plaintext);
				expect(encodeFrame(decoded).equals(plaintext)).to.equal(true);
				expect(
					plain((decoded.mutations[0] as { event: unknown }).event)
				).to.deep.equal(plain(event));
				expect(hex(w.outLane.id)).to.equal(row.outChannelId);
				w.close();
			});
		});
});
