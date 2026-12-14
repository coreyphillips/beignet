/**
 * #2187 Step 5a: more pins the mutation checks asked for (the worker's
 * mutants-<head>.log names each), in the world of
 * helpers/asset-payments-forward.ts.
 *
 * - N21: P6's upper bound while the node's tip is 0 (not yet known).
 * - N22: a carrier above a u64 is refused P1.
 * - N23: P2, a quote naming an overlay channel with allocations.
 * - N24: with the switch off, an overlay answer carrying allocations is
 *   read as before (no P2).
 * - N25: the placement's view read throwing refuses P5 after the ask.
 * - N26: an unended row at the next id holds it (v1.1 MUST-1).
 * - N27: the row's out write throwing refuses P7 with nothing offered.
 * - N28: a link commit that answers false refuses linkNotRetained, and the
 *   next forward takes the same id.
 * - N29: an add that throws whose link's delete does not commit keeps the
 *   id held until the block drops the link.
 * - N30: the forwarded log carries outAllocations.
 * - N31: with the host down, a closed id's row keeps its end, and the next
 *   forward at that id is not refused.
 * - N32: a history row's malformed asset id leaves outAllocations out.
 * - N33: the rows' ends on the channel count toward the leg-ends bound.
 * - N35 (v1.1 MUST-3): with the rows unread, a placement over the profile is
 *   refused P7.
 *
 * Texts are literals.
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import {
	ASSET,
	hashOf,
	paymentsSwitch,
	withPaymentsSwitch,
	withPaymentsSwitchOff
} from './helpers/asset-payments-round';
import { closesOf } from './helpers/asset-payments-outbox';
import { internals } from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	QUOTE,
	outboxCount,
	profileForwardWorld,
	rowsApiOf,
	standInOverlay,
	type IProfileForwardWorld
} from './helpers/asset-payments-forward';

const P1 =
	'outgoingHtlc does not carry allocations of 1 to 483 issuances, at most a 1,024-byte host record and a carrier above zero, and no custom records';
const P2 =
	'outgoingHtlc carries allocations or a host record, which only a channel of the private splice profile takes';
const P5 =
	'the outgoing channel of the private splice profile takes no new HTLC now';
const P6 =
	'the outgoing HTLC of a channel of the private splice profile expires 24 blocks or fewer past the tip, more than 5,040 past it, or at or above 500,000,000';
const P7 = 'the terms of the forward could not be kept; nothing was offered';
const ID_LINKED = 'The outgoing HTLC id is still linked; nothing was offered';
const NOT_RETAINED = 'Forward link could not be retained; nothing was offered';
const TCF = 0x1000 | 7;

const hex = (b: Buffer): string => b.toString('hex');
const declinedSince = (w: IProfileForwardWorld, from: number): string[] =>
	w.logs
		.slice(from)
		.filter((l) => l.action === 'asset_forward_declined')
		.map((l) => String(l.data.reason));
const refusedSince = (w: IProfileForwardWorld, from: number): unknown[] =>
	w.logs
		.slice(from)
		.filter((l) => l.action === 'forward_refused')
		.map((l) => l.data.reason);
const links = (w: IProfileForwardWorld): Map<string, unknown> =>
	(w.B.node as unknown as { forwardedHtlcs: Map<string, unknown> })
		.forwardedHtlcs;
/** One forward from the lane by a quote to C's invoice. */
async function forward(
	w: IProfileForwardWorld,
	o: { hold?: boolean; outgoingCltv?: number } = {}
): Promise<{ paymentHash: Buffer; paymentSecret: Buffer }> {
	const inv = w.invoice(o);
	w.lane.add({
		scid: QUOTE,
		hash: inv.paymentHash,
		secret: inv.paymentSecret,
		...(o.outgoingCltv !== undefined && { outgoingCltv: o.outgoingCltv })
	});
	await w.settle();
	await w.settle();
	return inv;
}
/** A row with an outgoing leg at `htlcId`, written by hand. */
const handRow = (
	w: IProfileForwardWorld,
	inHtlcId: bigint,
	htlcId: bigint,
	extra: Record<string, unknown> = {}
): Record<string, unknown> => ({
	id: `${hex(w.lane.id)}:${inHtlcId}`,
	state: 'open',
	paymentHash: hashOf(Number(inHtlcId % 200n) + 1),
	inChannelId: Buffer.from(w.lane.id),
	inHtlcId,
	out: {
		channelId: Buffer.from(w.p.channelId),
		htlcId,
		shortChannelId: Buffer.from(QUOTE),
		amountToForwardMsat: 5_000n,
		incomingValueMsat: 6_000n,
		wireAmountMsat: 1_000_000n,
		allocations: [{ assetId: ASSET, units: 7n }]
	},
	...extra
});

describe('Routed asset payments: forwards out over a channel of the private splice profile, pins (#2187 Step 5a, N21 to N35)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-forward-out-pins-3-');
	afterEach(() => s.release());

	it("N21. P6 reads its upper bound against the node's tip even while that tip is 0 (not yet known, when the dispatch's own bound is skipped): an expiry of 5,041 is refused, nothing offered", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const node = internals(w.B.node) as unknown as {
				currentBlockHeight: number;
			};
			const tip = node.currentBlockHeight;
			const n0 = w.logs.length;
			node.currentBlockHeight = 0;
			try {
				w.lane.add({ scid: QUOTE, hash: hashOf(4), outgoingCltv: 5041 });
				await w.settle();
			} finally {
				node.currentBlockHeight = tip;
			}
			expect(declinedSince(w, n0)).to.deep.equal([P6]);
			expect(w.links()).to.deep.equal([]);
			expect(w.lane.failed.length).to.equal(1);
			w.close();
		});
	});

	it('N22, N23. P1 for a carrier above a u64; P2 for a quote naming an overlay channel with allocations', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			let n0 = w.logs.length;
			w.answer.terms = (r): unknown =>
				w.terms(r, { wireAmountMsat: 0x10000000000000000n });
			w.lane.add({ scid: QUOTE, hash: hashOf(2) });
			await w.settle();
			expect(declinedSince(w, n0)).to.deep.equal([
				`the terms are refused: ${P1}`
			]);
			const overlay = standInOverlay(w);
			w.answer.terms = (): unknown => ({
				outgoingChannel: {
					channelId: Buffer.from(overlay.id),
					peerPubkey: overlay.peer
				},
				outgoingHtlc: {
					customRecords: new Map([[65543n, Buffer.from('aa', 'hex')]]),
					wireAmountMsat: 1_000_000n,
					allocations: [{ assetId: ASSET, units: 7n }]
				}
			});
			n0 = w.logs.length;
			w.lane.add({ scid: QUOTE, hash: hashOf(3) });
			await w.settle();
			expect(declinedSince(w, n0)).to.deep.equal([
				`the terms are refused: ${P2}`
			]);
			expect(w.lane.failed.length).to.equal(2);
			w.close();
		});
	});

	it('N24. with the switch off, an overlay answer that also carries allocations is read as before: no P2, and the forward reaches the add', async () => {
		const w = await withPaymentsSwitch(() =>
			profileForwardWorld(s, { generation: 5 })
		);
		// #2187 Step 6d (4.3): the switch is on by default, so the guard
		// turns it off itself after the build.
		await withPaymentsSwitchOff(async () => {
			expect(paymentsSwitch().enabled).to.equal(false);
			const overlay = standInOverlay(w);
			const inbound = Buffer.alloc(32, 0xb1);
			const m = w.B.manager as unknown as Record<string, unknown>;
			const getChannel = (m.getChannel as (id: Buffer) => unknown).bind(
				w.B.manager
			);
			m.getChannel = (id: Buffer): unknown =>
				Buffer.isBuffer(id) && id.equals(inbound)
					? { getFullState: (): unknown => ({ htlcs: new Map() }) }
					: getChannel(id);
			m.recordForwardAsk = (): boolean => true;
			m.recordForwardTaken = (): boolean => true;
			m.recordForwardNeverOffered = (): void => undefined;
			w.answer.terms = (): unknown => ({
				outgoingChannel: {
					channelId: Buffer.from(overlay.id),
					peerPubkey: overlay.peer
				},
				outgoingHtlc: {
					customRecords: new Map([[65543n, Buffer.from('aa', 'hex')]]),
					wireAmountMsat: 1_000_000n,
					allocations: [{ assetId: ASSET, units: 7n }]
				}
			});
			const failed: number[] = [];
			const n0 = w.logs.length;
			(
				internals(w.B.node) as unknown as Record<
					string,
					(...a: unknown[]) => unknown
				>
			).forwardOverAssetChannel({
				inChannelId: inbound,
				inHtlcId: 0n,
				paymentHash: hashOf(4),
				incomingAmountMsat: 1_000_000n,
				incomingCltvExpiry: w.tip() + 184,
				forwardAmountMsat: 5_000n,
				forwardCltv: w.tip() + 144,
				shortChannelId: QUOTE,
				nextPacket: {
					version: 0,
					ephemeralKey: Buffer.alloc(33, 2),
					routingInfo: Buffer.alloc(1300),
					hmac: Buffer.alloc(32)
				},
				failIncoming: (code: number): boolean => {
					failed.push(code);
					return true;
				},
				onAsk: (): void => undefined
			});
			expect(w.asks.length).to.equal(1);
			expect(
				declinedSince(w, n0).filter((r) =>
					r.startsWith('the terms are refused')
				)
			).to.deep.equal([]);
			expect(refusedSince(w, n0).length).to.equal(1);
			expect(failed).to.deep.equal([TCF]);
			w.close();
		});
	});

	it('N25, N26. the view read throwing at the placement refuses P5 after the ask; an unended row at the next id holds it (idLinked)', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const m = w.B.manager as unknown as Record<string, unknown>;
			m.assetPaymentsOffered = (): never => {
				throw new Error('read down');
			};
			let n0 = w.logs.length;
			w.lane.add({ scid: w.alias(), hash: hashOf(5) });
			await w.settle();
			delete m.assetPaymentsOffered;
			expect(declinedSince(w, n0)).to.deep.equal([P5]);
			expect(w.asks.length).to.equal(1);
			expect(w.lane.failed).to.deep.equal([`0 origin 0 code ${TCF}`]);
			const k = w.nextId();
			rowsApiOf(w).put(handRow(w, 90n, k));
			const appended = outboxCount(w);
			n0 = w.logs.length;
			w.lane.add({ scid: QUOTE, hash: hashOf(6) });
			await w.settle();
			expect(refusedSince(w, n0)).to.deep.equal([ID_LINKED]);
			expect(outboxCount(w)).to.equal(appended);
			w.close();
		});
	});

	it("N27, N28. the row's out write throwing refuses P7 with no link and nothing appended; a link commit that answers false refuses linkNotRetained, and the next forward takes the same id", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const k = w.nextId();
			const appended = outboxCount(w);
			const store = w.B.store as unknown as Record<
				string,
				(...a: unknown[]) => unknown
			>;
			const save = store.saveMetadata.bind(w.B.store);
			let refuseOut = true;
			store.saveMetadata = (key: unknown, value: unknown): unknown => {
				if (
					refuseOut &&
					String(key).startsWith('asset_forward:row:') &&
					(JSON.parse(String(value)) as { out?: unknown }).out
				)
					throw new Error('store down');
				return save(key, value);
			};
			let n0 = w.logs.length;
			w.lane.add({ scid: QUOTE, hash: hashOf(7) });
			await w.settle();
			refuseOut = false;
			expect(declinedSince(w, n0)).to.deep.equal([P7]);
			expect(links(w).size).to.equal(0);
			expect(outboxCount(w)).to.equal(appended);
			// The link's commit answers false once.
			const recovery = (
				w.B.node as unknown as {
					recovery: {
						commit: (i: { mutations: { type: string }[] }) => unknown;
					};
				}
			).recovery;
			const commit = recovery.commit.bind(recovery);
			let refuseLink = true;
			recovery.commit = (input): unknown => {
				if (
					refuseLink &&
					input.mutations.some((x) => x.type === 'forwarded_htlc')
				) {
					refuseLink = false;
					return { committed: false, error: new Error('no'), released: [] };
				}
				return commit(input);
			};
			n0 = w.logs.length;
			w.lane.add({ scid: QUOTE, hash: hashOf(8) });
			await w.settle();
			expect(refusedSince(w, n0)).to.deep.equal([NOT_RETAINED]);
			expect(links(w).size).to.equal(0);
			expect(outboxCount(w)).to.equal(appended);
			expect(w.rows().filter((r) => r.row.out)).to.deep.equal([]);
			const inv = await forward(w);
			expect(w.lane.fulfilled.length).to.equal(1);
			expect(w.history().length).to.equal(1);
			expect(w.nextId()).to.equal(k + 1n);
			expect(inv.paymentHash.length).to.equal(32);
			w.close();
		});
	});

	it("N29. an add that throws once, whose link's delete does not commit: the memory link holds the id, the next forward is refused idLinked, and the block drops the link and fails the first inbound back", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const k = w.nextId();
			const m = w.B.manager as unknown as {
				addHtlc: (id: Buffer, ...a: unknown[]) => unknown;
			};
			const add = m.addHtlc.bind(w.B.manager);
			let throwAdd = true;
			m.addHtlc = (id: Buffer, ...a: unknown[]): unknown => {
				if (throwAdd && id.equals(w.p.channelId)) {
					throwAdd = false;
					throw new Error('boom');
				}
				return add(id, ...a);
			};
			const store = w.B.store as unknown as Record<string, unknown>;
			const del = (store.deleteForwardedHtlc as (k: string) => void).bind(
				w.B.store
			);
			let refuseDelete = true;
			store.deleteForwardedHtlc = (key: string): void => {
				if (refuseDelete) {
					refuseDelete = false;
					throw new Error('store down');
				}
				del(key);
			};
			w.lane.add({ scid: QUOTE, hash: hashOf(9) });
			expect(w.lane.threw).to.deep.equal(['boom']);
			expect([...links(w).keys()]).to.deep.equal([`${w.p.id}:offered-${k}`]);
			const n0 = w.logs.length;
			w.lane.add({ scid: QUOTE, hash: hashOf(10) });
			await w.settle();
			expect(refusedSince(w, n0)).to.deep.equal([ID_LINKED]);
			await w.block();
			expect(links(w).size).to.equal(0);
			expect(w.lane.failed.map((f) => f.split(' ')[0])).to.deep.equal([
				'1',
				'0'
			]);
			await forward(w);
			expect(w.lane.fulfilled.length).to.equal(1);
			delete store.deleteForwardedHtlc;
			w.close();
		});
	});

	it('N30, N32. the forwarded log carries outAllocations as decimal strings; a stored row whose asset id is malformed reads without outAllocations', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			await forward(w);
			const logged = w.logs.find((l) => l.action === 'forwarded')!;
			expect(logged.data.outAllocations).to.deep.equal([
				{ assetId: ASSET, units: '7' }
			]);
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
			db.prepare('UPDATE forwarding_events SET auxiliary_json = ?').run(
				JSON.stringify({
					...stored,
					outAllocations: [{ assetId: 'zz', units: '7' }]
				})
			);
			const [read] = w.history();
			expect(read.outAllocations).to.equal(undefined);
			expect(read.outAuxiliaryAmount).to.equal(7n);
			// Units that are not a decimal string are left out too.
			db.prepare('UPDATE forwarding_events SET auxiliary_json = ?').run(
				JSON.stringify({
					...stored,
					outAllocations: [{ assetId: ASSET, units: 'x' }]
				})
			);
			expect(w.history()[0].outAllocations).to.equal(undefined);
			w.close();
		});
	});

	it('N31 (v1.1 MUST-1). with the host down, a close by expiry leaves the row holding its end; the next forward at that id is not refused', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const k = w.nextId();
			w.endsDown.value = true;
			const inv = w.invoice();
			w.lane.add({
				scid: QUOTE,
				hash: inv.paymentHash,
				secret: inv.paymentSecret,
				outgoingCltv: w.tip() + 26
			});
			w.cut();
			await w.block();
			await w.block();
			expect(closesOf(w.B.store, w.p.id).map((c) => c.cause)).to.deep.equal([
				'expiry'
			]);
			await w.reconnect();
			expect(
				w.rows().map((r) => [r.row.out?.ended, Object.keys(r.row.ends ?? {})])
			).to.deep.equal([['never-offered', ['incoming', 'outgoing']]]);
			expect(w.nextId()).to.equal(k);
			const n0 = w.logs.length;
			await forward(w);
			expect(refusedSince(w, n0)).to.deep.equal([]);
			expect(w.lane.fulfilled.length).to.equal(1);
			w.close();
		});
	});

	it('N35 (v1.1 MUST-3). with the rows unread after a restart, a quote toward the profile for an inbound with a Channel is refused P7 at its placement, after the terms', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const store = w.B.store as unknown as Record<
				string,
				(...a: unknown[]) => unknown
			>;
			const scan = store.loadMetadataByPrefix.bind(w.B.store);
			store.loadMetadataByPrefix = (prefix: unknown): unknown => {
				if (String(prefix).startsWith('asset_forward'))
					throw new Error('store down');
				return scan(prefix);
			};
			await w.restart();
			const inbound = Buffer.alloc(32, 0xb2);
			const m = w.B.manager as unknown as Record<string, unknown>;
			const getChannel = (m.getChannel as (id: Buffer) => unknown).bind(
				w.B.manager
			);
			m.getChannel = (id: Buffer): unknown =>
				Buffer.isBuffer(id) && id.equals(inbound)
					? { getFullState: (): unknown => ({ htlcs: new Map() }) }
					: getChannel(id);
			m.recordForwardAsk = (): boolean => true;
			m.recordForwardTaken = (): boolean => true;
			m.recordForwardNeverOffered = (): void => undefined;
			const failed: number[] = [];
			const n0 = w.logs.length;
			(
				internals(w.B.node) as unknown as Record<
					string,
					(...a: unknown[]) => unknown
				>
			).forwardOverAssetChannel({
				inChannelId: inbound,
				inHtlcId: 0n,
				paymentHash: hashOf(12),
				incomingAmountMsat: 1_000_000n,
				incomingCltvExpiry: w.tip() + 184,
				forwardAmountMsat: 5_000n,
				forwardCltv: w.tip() + 144,
				shortChannelId: QUOTE,
				nextPacket: {
					version: 0,
					ephemeralKey: Buffer.alloc(33, 2),
					routingInfo: Buffer.alloc(1300),
					hmac: Buffer.alloc(32)
				},
				failIncoming: (code: number): boolean => {
					failed.push(code);
					return true;
				},
				onAsk: (): void => undefined
			});
			expect(w.asks.length).to.equal(1);
			expect(declinedSince(w, n0)).to.deep.equal([P7]);
			expect(failed).to.deep.equal([TCF]);
			delete store.loadMetadataByPrefix;
			w.close();
		});
	});

	it('N33. the rows ends on the outgoing channel count toward the leg-ends bound', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const rows = rowsApiOf(w);
			for (let i = 0; i < 1000; i++) {
				const row = handRow(w, 1000n + BigInt(i), 500n + BigInt(i));
				const out = row.out as Record<string, unknown>;
				rows.put({
					...row,
					out: { ...out, ended: 'never-offered' },
					ends: {
						outgoing: {
							paymentHash: row.paymentHash,
							incomingChannelId: Buffer.from(w.lane.id),
							incomingHtlcId: row.inHtlcId,
							leg: 'outgoing',
							channelId: Buffer.from(w.p.channelId),
							outcome: 'never-offered',
							onChain: false,
							customRecords: new Map()
						}
					}
				});
			}
			const n0 = w.logs.length;
			w.lane.add({ scid: QUOTE, hash: hashOf(11) });
			await w.settle();
			expect(declinedSince(w, n0)).to.deep.equal([
				'the outgoing channel holds 1000 ends of forward legs that its host has not taken'
			]);
			w.close();
		});
	});
});
