/**
 * #2187 Step 5b1: pins for the mutation checks (the worker's
 * mutants-<head>.log names each), on a forward from C over the profile
 * through B toward the stand-in plain final lane G
 * (helpers/asset-payments-forward.ts, `outLane`).
 *
 * - N1 (section 1, v1.1 NIT-2): a row's decision drives the next dispatch
 *   unasked, the secret goes and the resolution is written; a fail that
 *   throws there is contained.
 * - N2 (sections 3 and 6): a refusal after the terms tells the incoming end
 *   once, at its round's end (#2187 Step 7, 7c), failed even with the
 *   hash's preimage stored before that round ended.
 * - N3 (section 3): the outgoing end taken before the first block after
 *   the round; the incoming end is still told then.
 * - N4 (v1.1 SHOULD-2): a store fault in the retire rule's read keeps the
 *   row at the round's pass (7c); the next block retires it.
 * - N5 (v1.1 MUST-1): a new answer clears an earlier try's out end, its
 *   untold never-offered end and one held in memory.
 * - N6 (section 3): failAskedForward writes the decision in a profile row.
 * - N7 (section 3): the row codec's `in`, every field and a malformed one.
 * - N8 (section 2): a listing read of G that throws refuses the forward.
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import {
	ASSET,
	preimageOf,
	withPaymentsSwitch
} from './helpers/asset-payments-round';
import { internals } from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	cRowOf,
	onOutboxChange,
	profileForwardWorld,
	refuseProfileB,
	rowsApiOf,
	type IProfileForwardWorld
} from './helpers/asset-payments-forward';
import { assetForwardCodec } from '../../src/lightning/node/asset-forward-rows';

const TCF = 0x1000 | 7;
const P9 = 'asset_forward_row_failed';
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

/** B's node internals these pins reach. */
interface IPinInternals {
	receivedHtlcSharedSecrets: Map<string, Buffer>;
	preimages: Map<string, Buffer>;
	forwardRowEndsUnwritten: Map<string, unknown>;
	commitMutations(label: string, mutations: unknown[], c?: unknown): boolean;
	handleIncomingHtlc(
		channelId: Buffer,
		htlcId: bigint,
		amountMsat: bigint,
		paymentHash: Buffer
	): void;
	markForwardTaken(
		inChannelId: Buffer,
		inHtlcId: bigint,
		terms: Record<string, unknown>
	): boolean;
	failAskedForward(
		channelId: Buffer,
		htlcId: bigint,
		paymentHash: Buffer,
		askedBefore: boolean,
		fail: () => unknown
	): void;
}
const pin = (w: IProfileForwardWorld): IPinInternals =>
	internals(w.B.node) as unknown as IPinInternals;
/** Commit `preimage` at B, as a later try of the same hash would. */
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

describe('Routed asset payments: forwards in over the private splice profile, pins (#2187 Step 5b1, N1 to N8)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-forward-in-pins-');
	afterEach(() => s.release());

	it("N1 (section 1, v1.1 NIT-2). a row's decision, its fail refused, drives the next dispatch unasked: the fail, the secret gone, the resolution written; a fail that throws there is contained", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			const n = pin(w);
			// The terms refused (taken), the fail refused once.
			w.answer.terms = (): unknown => ({ incomingValueMsat: 0n });
			refuseProfileB(w, 'failHtlc');
			const a = w.cAdd({ scid: w.outLane.alias, preimage: preimageOf(101) });
			await w.settle();
			expect(w.asks.length).to.equal(1);
			expect(w.cFailed).to.deep.equal([]);
			const key = `${w.p.id}:${a.id}`;
			expect(n.receivedHtlcSharedSecrets.has(key)).to.equal(true);
			expect(
				(cRowOf(w, a.id)?.in as { decision?: string; resolution?: string })
					.resolution
			).to.equal(undefined);
			n.handleIncomingHtlc(w.p.channelId, a.id, 1_000_000n, a.hash);
			expect(w.asks.length).to.equal(1);
			expect(n.receivedHtlcSharedSecrets.has(key)).to.equal(false);
			expect(
				(cRowOf(w, a.id)?.in as { resolution?: string }).resolution
			).to.equal('fail');
			await w.settle();
			expect(w.cFailed).to.deep.equal([`${a.id} origin 0 code ${TCF}`]);
			// A fail that throws at the dispatch's drive is contained.
			w.answer.terms = (): unknown => {
				throw new Error('host down');
			};
			refuseProfileB(w, 'failHtlc');
			const b = w.cAdd({ scid: w.outLane.alias, preimage: preimageOf(102) });
			await w.settle();
			expect(w.asks.length).to.equal(2);
			const m = w.B.manager as unknown as Record<
				string,
				(id: Buffer, ...x: unknown[]) => unknown
			>;
			const fail = m.failHtlc;
			m.failHtlc = (): unknown => {
				throw new Error('store busy');
			};
			const p9 = count(w, P9);
			expect(() =>
				n.handleIncomingHtlc(w.p.channelId, b.id, 1_000_000n, b.hash)
			).to.not.throw();
			m.failHtlc = fail;
			expect(count(w, P9)).to.equal(p9 + 1);
			expect(w.asks.length).to.equal(2);
			w.close();
		});
	});

	it("N2 (sections 3 and 6, v1.1 SHOULD-1). a refusal after the terms tells the incoming end once at its round's end (7c), failed although the hash's preimage was stored before that round ended", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			w.answer.terms = (): unknown => ({ incomingValueMsat: 0n });
			const preimage = preimageOf(103);
			const a = w.cAdd({ scid: w.outLane.alias, preimage });
			// #2187 Step 7, 7c (v1.1 NIT-3): the preimage is stored at B's
			// outbox append of the fail, before the fail's round can end.
			let stored = 0;
			const lift = onOutboxChange(w, (c): void => {
				if (c !== `fail ${a.id}`) return;
				stored++;
				storePreimage(w, preimage, a.hash);
			});
			await w.settle();
			lift();
			expect(stored).to.equal(1);
			expect(w.cFailed).to.deep.equal([`${a.id} origin 0 code ${TCF}`]);
			expect(endsText(w, 'incoming')).to.deep.equal([
				`incoming failed ${hex8(w.p.channelId)}`
			]);
			expect(w.rows()).to.deep.equal([]);
			await w.block();
			await w.block();
			expect(endsText(w, 'incoming')).to.deep.equal([
				`incoming failed ${hex8(w.p.channelId)}`
			]);
			w.close();
		});
	});

	it('N3 (section 3). the outgoing end refused at the fulfil and taken at the first block after the round: the incoming end is still told at that block, and the row retires', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			const preimage = preimageOf(104);
			w.cAdd({ scid: w.outLane.alias, preimage });
			await w.settle();
			w.endsDown.value = true;
			w.outLane.fulfil(0n, preimage);
			await w.settle();
			w.endsDown.value = false;
			expect(w.ends).to.deep.equal([]);
			await w.block();
			expect(endsText(w).sort()).to.deep.equal([
				`incoming fulfilled ${hex8(w.p.channelId)}`,
				`outgoing fulfilled ${hex8(w.outLane.id)}`
			]);
			expect(w.rows()).to.deep.equal([]);
			w.close();
		});
	});

	it("N4 (v1.1 SHOULD-2). a profile inbound's read that throws in the retire rule keeps a row with an ask mark (P9) at the round's pass (7c); the next block retires it", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			w.answer.terms = (): unknown => {
				throw new Error('host down');
			};
			const a = w.cAdd({ scid: w.outLane.alias, preimage: preimageOf(105) });
			const m = w.B.manager as unknown as Record<
				string,
				(id: Buffer, ...x: unknown[]) => unknown
			>;
			// #2187 Step 7, 7c (v1.1 NIT-3): armed at B's outbox append of
			// the fail, before the fail's round and its close pass.
			let armed = 0;
			const lift = onOutboxChange(w, (c): void => {
				if (c !== `fail ${a.id}`) return;
				armed++;
				m.assetPaymentsReceivedHtlc = (): unknown => {
					throw new Error('store busy');
				};
			});
			const p9 = count(w, P9);
			await w.settle();
			lift();
			delete m.assetPaymentsReceivedHtlc;
			expect(armed).to.equal(1);
			expect(w.cFailed.length).to.equal(1);
			expect(count(w, P9)).to.be.greaterThan(p9);
			expect(cRowOf(w, a.id)?.ask).to.not.equal(undefined);
			await w.block();
			expect(cRowOf(w, a.id)).to.equal(undefined);
			w.close();
		});
	});

	it("N5 (v1.1 MUST-1). a new answer clears an earlier try's plain final out end, its untold never-offered end and one held in memory, and keeps the worth", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			const n = pin(w);
			const rows = rowsApiOf(w);
			const id = `${w.p.id}:7`;
			const end = {
				paymentHash: Buffer.alloc(32, 3),
				incomingChannelId: Buffer.from(w.p.channelId),
				incomingHtlcId: 7n,
				leg: 'outgoing',
				channelId: Buffer.from(w.outLane.id),
				outcome: 'never-offered',
				onChain: false,
				customRecords: new Map()
			};
			rows.put({
				id,
				state: 'open',
				paymentHash: Buffer.alloc(32, 3),
				inChannelId: Buffer.from(w.p.channelId),
				inHtlcId: 7n,
				ask: {
					shortChannelId: Buffer.from(w.outLane.alias),
					amountToForwardMsat: 5_000n
				},
				in: {
					wireAmountMsat: 1_000_000n,
					allocations: [{ assetId: ASSET, units: 7n }],
					outEnded: 'never-offered'
				},
				taken: {},
				ends: { outgoing: end }
			});
			n.forwardRowEndsUnwritten.set(id, { base: rows.get(id), end });
			expect(
				n.markForwardTaken(Buffer.from(w.p.channelId), 7n, {
					shortChannelId: Buffer.from(w.outLane.alias),
					amountToForwardMsat: 5_000n,
					incomingValueMsat: 6_000n
				})
			).to.equal(true);
			const row = rows.get(id) as Record<string, Record<string, unknown>>;
			expect(row.in.outEnded).to.equal(undefined);
			expect(row.in.valueMsat).to.equal(6_000n);
			expect(row.ends?.outgoing).to.equal(undefined);
			expect(n.forwardRowEndsUnwritten.has(id)).to.equal(false);
			w.close();
		});
	});

	it('N6 (section 3). failAskedForward writes the decision in a profile row before its fail', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			const n = pin(w);
			const rows = rowsApiOf(w);
			const id = `${w.p.id}:9`;
			rows.put({
				id,
				state: 'open',
				paymentHash: Buffer.alloc(32, 4),
				inChannelId: Buffer.from(w.p.channelId),
				inHtlcId: 9n,
				ask: {
					shortChannelId: Buffer.from(w.outLane.alias),
					amountToForwardMsat: 5_000n
				},
				in: {
					wireAmountMsat: 1_000_000n,
					allocations: [{ assetId: ASSET, units: 7n }]
				}
			});
			let decided: unknown;
			n.failAskedForward(
				Buffer.from(w.p.channelId),
				9n,
				Buffer.alloc(32, 4),
				true,
				(): unknown => {
					decided = (rows.get(id) as Record<string, Record<string, unknown>>).in
						.decision;
					return { ok: false };
				}
			);
			expect(decided).to.equal('fail');
			w.close();
		});
	});

	it('N7 (section 3). the row codec keeps every field of `in` and refuses a malformed one', () => {
		const row = {
			id: `${'ab'.repeat(32)}:3`,
			state: 'open' as const,
			paymentHash: Buffer.alloc(32, 1),
			inChannelId: Buffer.alloc(32, 0xab),
			inHtlcId: 3n,
			in: {
				wireAmountMsat: 1_000_000n,
				allocations: [{ assetId: ASSET, units: 7n }],
				hostRecord: Buffer.from('abcd', 'hex'),
				valueMsat: 6_000n,
				decision: 'fail' as const,
				resolution: 'fail' as const,
				outEnded: 'never-offered' as const,
				ended: 'failed' as const
			}
		};
		const raw = assetForwardCodec.encode(row);
		expect(assetForwardCodec.decode(raw)).to.deep.equal(row);
		for (const [field, value] of [
			['decision', 'settle'],
			['resolution', 'settle'],
			['outEnded', 'gone'],
			['ended', 'never-offered'],
			['valueMsat', '-1'],
			['wireAmountMsat', 'x']
		] as const) {
			const bad = JSON.parse(raw) as { in: Record<string, unknown> };
			bad.in[field] = value;
			expect(assetForwardCodec.decode(JSON.stringify(bad)), field).to.equal(
				null
			);
		}
	});

	it("N8 (section 2). G's listing read that throws refuses the forward before the mark: 'the outgoing channel takes no new HTLC now', 4103, no row", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			const m = w.B.manager as unknown as Record<
				string,
				(id?: Buffer) => unknown
			>;
			const info = m.finalOpeningInfo;
			m.finalOpeningInfo = (id?: Buffer): unknown => {
				if (id && id.equals(w.outLane.id)) throw new Error('store busy');
				return info(id);
			};
			const n0 = w.logs.length;
			const a = w.cAdd({ scid: w.outLane.alias, preimage: preimageOf(106) });
			await w.settle();
			m.finalOpeningInfo = info;
			expect(
				w.logs
					.slice(n0)
					.filter((l) => l.action === 'asset_forward_declined')
					.map((l) => l.data.reason)
			).to.deep.equal(['the outgoing channel takes no new HTLC now']);
			expect(w.cFailed).to.deep.equal([`${a.id} origin 0 code ${TCF}`]);
			expect(cRowOf(w, a.id)).to.equal(undefined);
			expect(w.asks).to.deep.equal([]);
			w.close();
		});
	});
});
