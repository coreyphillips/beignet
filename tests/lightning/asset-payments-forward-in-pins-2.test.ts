/**
 * #2187 Step 5b1: pins for the mutation checks (the worker's
 * mutants-<head>.log names each), on a forward from C over the profile
 * through B toward the stand-in plain final lane G
 * (helpers/asset-payments-forward.ts, `outLane`).
 *
 * - N9 (v1.1 SHOULD-3): a history fault never holds the fulfil back.
 * - N10 (section 4): the settlement's preimage commit refused: nothing is
 *   admitted, and the next block settles.
 * - N11 (section 4): the settle refuses another hash and a fail of ours.
 * - N12 (section 4, v1.1 MUST-1 and SHOULD-1): right after D's fulfil, the
 *   resolution is on the row and the outgoing end told.
 * - N13 (section 6): no incoming end while the forward is in flight.
 * - N14 (section 7): the forwarded log carries inAllocations.
 * - N15 (v1.1 NIT-1): forwardHasAssetLeg's inbound term on a read that
 *   throws is no asset leg.
 * - N16 (section 5): the owed pass keeps a profile inbound's link on a read
 *   that throws.
 * - N17 (v1.1 SHOULD-1): the incoming end is failed as the node resolved
 *   it, written or held in memory, though the hash's preimage is stored.
 * - N18 (section 5): the restore-ready owed pass and the scan's arm are
 *   contained.
 * - N23 (section 5): the scan's arm at the claim buffer plus one with G
 *   still offered writes no decision and tells no end.
 * - N25 (section 4): failForwardUpstream with G still offered fails
 *   nothing: the fail judges the outgoing leg itself.
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import {
	ASSET,
	paymentsSwitch,
	preimageOf,
	withPaymentsSwitch
} from './helpers/asset-payments-round';
import { pendingOf } from './helpers/asset-payments-outbox';
import { internals } from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	cRowOf,
	profileForwardWorld,
	refuseProfileB,
	type IProfileForwardWorld
} from './helpers/asset-payments-forward';
import { sha256 } from '../../src/lightning/crypto/provider';

const P9 = 'asset_forward_row_failed';
const ASSET_B = '4d'.repeat(32);
const TWO = [
	{ assetId: ASSET, units: 7n },
	{ assetId: ASSET_B, units: 2n }
];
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
const count = (w: IProfileForwardWorld, action: string): number =>
	w.logs.filter((l) => l.action === action).length;
const pending = (w: IProfileForwardWorld, change: string): number =>
	pendingOf(w.B.store, w.p.id).filter((c) => c === change).length;

type Link = { inChannelId: Buffer; inHtlcId: bigint };
/** B's node internals these pins reach. */
interface IPinInternals {
	forwardedHtlcs: Map<string, Link>;
	preimages: Map<string, Buffer>;
	commitMutations(label: string, mutations: unknown[], c?: unknown): boolean;
	buildForwardingEvent(...a: unknown[]): unknown;
	settleProfileInbound(
		outKey: string,
		forward: Link,
		preimage: Buffer,
		hash: Buffer
	): boolean;
	settleForwardsOwedUpstream(id: Buffer): void;
	forwardHasAssetLeg(outKey: string): boolean;
	isOutgoingLegTerminallyFailed(outKey: string, hash: Buffer): boolean;
	redispatchUnresolvedReceivedHtlcs(id: Buffer): void;
	scanProfileForwardTimeouts(height: number): void;
	failForwardUpstream(
		outKey: string,
		forward: Link,
		outChannelId: Buffer,
		outHtlcId: bigint,
		reason: Buffer,
		preWrapped?: boolean
	): boolean;
}
const pin = (w: IProfileForwardWorld): IPinInternals =>
	internals(w.B.node) as unknown as IPinInternals;
function storePreimage(
	w: IProfileForwardWorld,
	preimage: Buffer,
	hash: Buffer
): void {
	const n = pin(w);
	expect(
		n.commitMutations('savePreimage', [
			{ type: 'payment_preimage', paymentHash: hex(hash), preimage }
		])
	).to.equal(true);
	n.preimages.set(hex(hash), preimage);
}
/** B's row writes that carry `in.resolution` throw while armed. */
function resolutionWritesThrow(w: IProfileForwardWorld): {
	armed: boolean;
	lift(): void;
} {
	const store = w.B.store as unknown as Record<
		string,
		(...a: unknown[]) => unknown
	>;
	const save = store.saveMetadata.bind(w.B.store);
	const state = {
		armed: true,
		lift(): void {
			delete store.saveMetadata;
		}
	};
	store.saveMetadata = (
		key: unknown,
		value: unknown,
		...a: unknown[]
	): unknown => {
		if (
			state.armed &&
			String(key).startsWith('asset_forward:row:') &&
			(JSON.parse(String(value)) as { in?: { resolution?: string } }).in
				?.resolution !== undefined
		)
			throw new Error('store busy');
		return save(key, value, ...a);
	};
	return state;
}

describe('Routed asset payments: forwards in over the private splice profile, pins (#2187 Step 5b1, N9 to N18, N23, N25)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-forward-in-pins-2-');
	afterEach(() => s.release());

	it('N9 (v1.1 SHOULD-3). a history builder that throws writes no history row (P9) and the fulfil goes on: C fulfilled, the link gone', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			const preimage = preimageOf(111);
			const a = w.cAdd({ scid: w.outLane.alias, preimage });
			await w.settle();
			(pin(w) as unknown as Record<string, unknown>).buildForwardingEvent =
				(): unknown => {
					throw new Error('history down');
				};
			const p9 = count(w, P9);
			w.outLane.fulfil(0n, preimage);
			expect(count(w, P9)).to.equal(p9 + 1);
			expect(w.links()).to.deep.equal([]);
			await w.settle();
			expect(w.cFulfilled).to.deep.equal([`${a.id} ${hex8(preimage)}`]);
			expect(w.history()).to.deep.equal([]);
			w.close();
		});
	});

	it("N10 (section 4). the settlement's preimage commit refused: nothing admitted, the link kept; the next block settles once", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			const preimage = preimageOf(112);
			const a = w.cAdd({ scid: w.outLane.alias, preimage });
			await w.settle();
			const recovery = (
				w.B.node as unknown as {
					recovery: {
						commit: (input: { mutations: { type: string }[] }) => unknown;
					};
				}
			).recovery;
			const commit = recovery.commit.bind(recovery);
			let seen = 0;
			recovery.commit = (input): unknown => {
				const types = input.mutations.map((m) => m.type).join(',');
				// The fulfil's own commit of the preimage first, then the settlement's.
				if (types === 'payment_preimage' && ++seen === 2)
					return { committed: false, error: new Error('stop'), released: [] };
				return commit(input);
			};
			w.outLane.fulfil(0n, preimage);
			expect(seen).to.be.greaterThan(1);
			expect(pending(w, `fulfill ${a.id}`)).to.equal(0);
			expect(w.links().length).to.equal(1);
			await w.block();
			await w.settle();
			expect(w.cFulfilled).to.deep.equal([`${a.id} ${hex8(preimage)}`]);
			expect(w.history().length).to.equal(1);
			w.close();
		});
	});

	it('N11 (section 4). the settle refuses another hash, and a fail of ours that stands, admitting nothing and logging nothing', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			const n = pin(w);
			const preimage = preimageOf(113);
			const a = w.cAdd({ scid: w.outLane.alias, preimage });
			await w.settle();
			const outKey = `${hex(w.outLane.id)}:offered-0`;
			const forward = n.forwardedHtlcs.get(outKey);
			expect(forward, 'the link on G').to.not.equal(undefined);
			const other = preimageOf(114);
			expect(
				n.settleProfileInbound(outKey, forward!, other, sha256(other))
			).to.equal(false);
			expect(count(w, 'asset_fulfill_not_admitted')).to.equal(0);
			expect(pendingOf(w.B.store, w.p.id)).to.deep.equal([]);
			// The fail of ours stands.
			w.outLane.fail(0n);
			expect(pending(w, `fail ${a.id}`)).to.equal(1);
			expect(
				n.settleProfileInbound(outKey, forward!, preimage, a.hash)
			).to.equal(false);
			expect(count(w, 'asset_fulfill_not_admitted')).to.equal(0);
			expect(pending(w, `fulfill ${a.id}`)).to.equal(0);
			w.close();
		});
	});

	it("N12 (section 4, v1.1 MUST-1 and SHOULD-1). right after D's fulfil, before any block: the resolution on the row and the outgoing end told", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			const preimage = preimageOf(115);
			const a = w.cAdd({ scid: w.outLane.alias, preimage });
			await w.settle();
			w.outLane.fulfil(0n, preimage);
			expect(
				(cRowOf(w, a.id)?.in as { resolution?: string } | undefined)?.resolution
			).to.equal('fulfill');
			expect(endsText(w)).to.deep.equal([
				`outgoing fulfilled ${hex8(w.outLane.id)}`
			]);
			w.close();
		});
	});

	it('N13 (section 6). a forward in flight across two blocks: no incoming end is told', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			w.cAdd({ scid: w.outLane.alias, preimage: preimageOf(116) });
			await w.settle();
			await w.block();
			await w.block();
			expect(w.links().length).to.equal(1);
			expect(w.ends).to.deep.equal([]);
			w.close();
		});
	});

	it("N14 (section 7). B's forwarded log carries inAllocations with units as decimal strings", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			const preimage = preimageOf(117);
			w.cAdd({ scid: w.outLane.alias, preimage, allocations: TWO });
			await w.settle();
			w.outLane.fulfil(0n, preimage);
			const logged = w.logs.filter((l) => l.action === 'forwarded');
			expect(logged.length).to.equal(1);
			expect(logged[0].data.inAllocations).to.deep.equal([
				{ assetId: ASSET, units: '7' },
				{ assetId: ASSET_B, units: '2' }
			]);
			w.close();
		});
	});

	it("N15 (v1.1 NIT-1). forwardHasAssetLeg: a link on G whose inbound's profile read throws is no asset leg", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			const n = pin(w);
			const key = `${hex(w.outLane.id)}:offered-5`;
			n.forwardedHtlcs.set(key, {
				inChannelId: Buffer.from(w.p.channelId),
				inHtlcId: 5n
			});
			const m = w.B.manager as unknown as Record<
				string,
				(id: Buffer) => unknown
			>;
			const receiving = m.assetPaymentsReceiving.bind(w.B.manager);
			try {
				expect(n.forwardHasAssetLeg(key)).to.equal(true);
				// The profile's read throws; G's, which 5a's outgoing term reads,
				// does not.
				m.assetPaymentsReceiving = (id: Buffer): unknown => {
					if (id.equals(w.p.channelId)) throw new Error('store busy');
					return receiving(id);
				};
				expect(n.forwardHasAssetLeg(key)).to.equal(false);
			} finally {
				delete (m as Record<string, unknown>).assetPaymentsReceiving;
				n.forwardedHtlcs.delete(key);
			}
			w.close();
		});
	});

	it("N16 (section 5). the owed pass keeps a profile inbound's link when its read throws once (the direct read lists it) and twice (P9); the next block settles once", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			const n = pin(w);
			const preimage = preimageOf(118);
			const a = w.cAdd({ scid: w.outLane.alias, preimage });
			await w.settle();
			refuseProfileB(w, 'fulfillHtlc');
			w.outLane.fulfil(0n, preimage);
			expect(w.links().length).to.equal(1);
			const m = w.B.manager as unknown as Record<
				string,
				(id: Buffer, ...x: unknown[]) => unknown
			>;
			const read = m.assetPaymentsReceivedHtlc.bind(w.B.manager);
			let throws = 0;
			m.assetPaymentsReceivedHtlc = (id: Buffer, ...x: unknown[]): unknown => {
				if (throws > 0) {
					throws--;
					throw new Error('store busy');
				}
				return read(id, ...x);
			};
			const owed = n.settleForwardsOwedUpstream.bind(n);
			let arm = 0;
			n.settleForwardsOwedUpstream = (id: Buffer): void => {
				throws = arm;
				arm = 0;
				owed(id);
				throws = 0;
			};
			arm = 1;
			await w.block();
			expect(w.links().length, 'one throw').to.equal(1);
			arm = 2;
			const p9 = count(w, P9);
			await w.block();
			expect(w.links().length, 'two throws').to.equal(1);
			expect(count(w, P9)).to.be.greaterThan(p9);
			await w.settle();
			expect(w.cFulfilled).to.deep.equal([]);
			await w.block();
			await w.settle();
			expect(w.cFulfilled).to.deep.equal([`${a.id} ${hex8(preimage)}`]);
			expect(w.history().length).to.equal(1);
			w.close();
		});
	});

	it("N17 (v1.1 SHOULD-1). the incoming end is failed as the node resolved it, though a later try stored the hash's preimage: with the resolution written, and held in memory when its write threw", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			// The resolution written.
			const p1 = preimageOf(119);
			const a = w.cAdd({ scid: w.outLane.alias, preimage: p1 });
			await w.settle();
			w.outLane.fail(0n);
			await w.settle();
			storePreimage(w, p1, a.hash);
			await w.block();
			expect(endsText(w, 'incoming')).to.deep.equal([
				`incoming failed ${hex8(w.p.channelId)}`
			]);
			// The resolution's write threw: held in memory.
			const p2 = preimageOf(120);
			const b = w.cAdd({ scid: w.outLane.alias, preimage: p2 });
			await w.settle();
			const spy = resolutionWritesThrow(w);
			w.outLane.fail(1n);
			await w.settle();
			spy.armed = false;
			spy.lift();
			expect(
				(cRowOf(w, b.id)?.in as { resolution?: string } | undefined)?.resolution
			).to.equal(undefined);
			storePreimage(w, p2, b.hash);
			await w.block();
			expect(endsText(w, 'incoming')).to.deep.equal([
				`incoming failed ${hex8(w.p.channelId)}`,
				`incoming failed ${hex8(w.p.channelId)}`
			]);
			w.close();
		});
	});

	it("N18 (section 5). the restore-ready owed pass that throws is reported, not thrown out of its tick; the scan's arm on a read that throws is reported", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			const n = pin(w);
			const a = w.cAdd({ scid: w.outLane.alias, preimage: preimageOf(121) });
			await w.settle();
			const errors = w.pair.nodeErrors[w.B.side];
			const owed = n.settleForwardsOwedUpstream;
			n.settleForwardsOwedUpstream = (): void => {
				throw new Error('owed pass down');
			};
			n.redispatchUnresolvedReceivedHtlcs(Buffer.from(w.p.channelId));
			await new Promise((r) => setImmediate(r));
			await new Promise((r) => setImmediate(r));
			n.settleForwardsOwedUpstream = owed;
			expect(errors).to.include('owed pass down');
			// The scan's arm, at the claim buffer plus one.
			const failed = n.isOutgoingLegTerminallyFailed;
			n.isOutgoingLegTerminallyFailed = (): boolean => {
				throw new Error('scan down');
			};
			expect(() => n.scanProfileForwardTimeouts(a.cltv - 19)).to.not.throw();
			n.isOutgoingLegTerminallyFailed = failed;
			expect(errors).to.include('scan down');
			expect(paymentsSwitch().enabled).to.equal(true);
			w.close();
		});
	});

	it("N23 (section 5). the scan's arm at the claim buffer plus one with G still offered: nothing failed, no decision written, no end told", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			const n = pin(w);
			const a = w.cAdd({ scid: w.outLane.alias, preimage: preimageOf(122) });
			await w.settle();
			n.scanProfileForwardTimeouts(a.cltv - 19);
			expect(pendingOf(w.B.store, w.p.id)).to.deep.equal([]);
			expect(
				(cRowOf(w, a.id)?.in as { decision?: string } | undefined)?.decision
			).to.equal(undefined);
			expect(w.ends).to.deep.equal([]);
			expect(w.links().length).to.equal(1);
			w.close();
		});
	});

	it("N25 (section 4). failForwardUpstream with G still offered and no preimage fails nothing, the link kept: the fail judges the outgoing leg itself; D's fail then fails C once", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			const n = pin(w);
			const a = w.cAdd({ scid: w.outLane.alias, preimage: preimageOf(123) });
			await w.settle();
			const outKey = `${hex(w.outLane.id)}:offered-0`;
			const forward = n.forwardedHtlcs.get(outKey);
			expect(forward, 'the link on G').to.not.equal(undefined);
			expect(
				n.failForwardUpstream(
					outKey,
					forward!,
					w.outLane.id,
					0n,
					Buffer.alloc(256),
					true
				)
			).to.equal(false);
			expect(pendingOf(w.B.store, w.p.id)).to.deep.equal([]);
			expect(w.links().length).to.equal(1);
			w.outLane.fail(0n);
			await w.settle();
			expect(w.cFailed.length).to.equal(1);
			expect(w.cFailed[0].startsWith(`${a.id} origin 1`)).to.equal(true);
			w.close();
		});
	});
});
