/**
 * #2187 Step 5b1, contract section 13 with v1.1: an asset HTLC that comes
 * in over a channel of the private splice profile from C to B and goes out
 * as a bitcoin HTLC over the stand-in plain final lane G from B to D
 * (helpers/asset-payments-forward.ts, `outLane`), node to node.
 *
 * - G1 guard (green at base; control: E1): built inside the switch with G
 *   and B's host taking leg ends only, the switch then off: a block and a
 *   restart append no delivery start to B's profile journal and read or
 *   write no asset_forward key.
 * - G2 guard (green at base; control: I1): with asset forwards off, then
 *   on with no host prepareForward, C's add naming G's alias is refused
 *   unasked, 4103 at C.
 * - I1 (5, 6): 4b's NOTE-3 as a live forward: the host asked once with the
 *   profile's incoming leg, the row (ask, in), the row (taken, worth), the
 *   link, G's add with no forwardOf; D fulfils: the preimage, then the
 *   outbox's fulfil, then the link's delete with one history row; each
 *   leg's end once; the row retires; B's default fee.
 * - I2: the mixes: an onion naming an overlay channel (P3 before the ask),
 *   a quote naming it (P3 after the terms), naming the profile channel
 *   itself, naming a stand-in second channel of the profile (rewritten by
 *   #2187 Step 5b2, section 11: no longer P10, but P5 after the terms, as
 *   the stand-in has no channel info).
 * - I3: refusals before the mark: a delta of 39, G not usable, the
 *   profile's leg ends full, the rows unread.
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
import { internals } from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	PAYEE,
	QUOTE,
	cRowOf,
	feeOf,
	orderOf,
	profileForwardWorld,
	standInOverlay,
	type IProfileForwardWorld
} from './helpers/asset-payments-forward';
import { auxiliaryForwards } from '../../src/lightning/channel/auxiliary-switch';
import { ChannelState } from '../../src/lightning/channel/types';
import { sha256 } from '../../src/lightning/crypto/provider';

const NEVER_FORWARDED = 'an HTLC of an asset channel is never forwarded';
const P3 =
	'a forward between an asset channel of the overlay and a channel of the private splice profile is not taken';
const P5 =
	'the outgoing channel of the private splice profile takes no new HTLC now';
const CAME_IN_ON = 'outgoingChannel is the asset channel the HTLC came in on';
const TAKES_NONE = 'the outgoing channel takes no new HTLC now';
const MARK = 'the incoming channel could not write that its host is asked';
const TCF = 0x1000 | 7;
const INCORRECT_CLTV = 0x1000 | 13;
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
/** A value as JSON data: bigints, Maps and Buffers as text, key order free. */
const plain = (v: unknown): unknown => JSON.parse(json(v));
const hex = (b: Buffer): string => b.toString('hex');
const hex8 = (b: Buffer): string => b.toString('hex').slice(0, 8);

/** B's reasons of `action` from log `from` on. */
const reasonsSince = (
	w: IProfileForwardWorld,
	from: number,
	action = 'asset_forward_declined'
): string[] =>
	w.logs
		.slice(from)
		.filter((l) => l.action === action)
		.map((l) => String(l.data.reason));

/** The ends B's host took, as "<leg> <outcome> <channel hex8>". */
const endsText = (w: IProfileForwardWorld, from = 0): string[] =>
	w.ends
		.slice(from)
		.map(
			(e) =>
				`${String(e.leg)} ${String(e.outcome)} ${
					e.channelId ? hex8(e.channelId as Buffer) : '-'
				}`
		);

/** Count the calls a store makes of asset_forward keys while `f` runs (5a's G1 spies). */
async function forwardKeyCalls(
	w: IProfileForwardWorld,
	f: () => Promise<unknown>
): Promise<string[]> {
	const into: string[] = [];
	const store = w.B.store as unknown as Record<
		string,
		(...a: unknown[]) => unknown
	>;
	const kept: [string, boolean, unknown][] = [];
	for (const name of [
		'loadMetadataByPrefix',
		'saveMetadata',
		'deleteMetadata'
	]) {
		kept.push([
			name,
			Object.prototype.hasOwnProperty.call(store, name),
			store[name]
		]);
		const call = store[name].bind(w.B.store);
		store[name] = (key: unknown, ...a: unknown[]): unknown => {
			if (String(key).startsWith('asset_forward'))
				into.push(`${name} ${String(key)}`);
			return call(key, ...a);
		};
	}
	try {
		await f();
	} finally {
		for (const [name, has, before] of kept)
			if (has) store[name] = before as never;
			else delete store[name];
	}
	return into;
}

/** The delivery starts in B's profile journal. */
const startsOf = (w: IProfileForwardWorld): number =>
	w.B.store
		.readAssetSpliceJournal<{ kind: string }>(w.p.id)
		.records.filter((r) => r.kind === 'asset-update-delivery-start').length;

describe('Routed asset payments: forwards in over a channel of the private splice profile toward bitcoin (#2187 Step 5b1, section 13 with v1.1, G1, G2, I1 to I3)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-forward-in-');
	afterEach(() => s.release());

	it('G1 guard (green at base; control: E1). built with G and leg ends only, the switch then off: a block and a restart append no delivery start and touch no asset_forward key', async () => {
		const w = await withPaymentsSwitch(() =>
			profileForwardWorld(s, {
				generation: 5,
				outLane: true,
				auxiliary: { onHtlcResolved: undefined }
			})
		);
		// #2187 Step 6d (4.3): the switch is on by default, so the guard
		// turns it off itself after the build.
		await withPaymentsSwitchOff(async () => {
			expect(paymentsSwitch().enabled).to.equal(false);
			const starts = startsOf(w);
			const calls = await forwardKeyCalls(w, async () => {
				await w.block();
				await w.restart();
				await w.block();
			});
			expect(startsOf(w)).to.equal(starts);
			expect(calls).to.deep.equal([]);
			w.close();
		});
	});

	it("G2 guard (green at base; control: I1). asset forwards off, then on with no host prepareForward: C's add naming G's alias is refused 'an HTLC of an asset channel is never forwarded', unasked, 4103 at C", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, {
				generation: 5,
				outLane: true,
				prepareForward: false
			});
			const prior = auxiliaryForwards.enabled;
			try {
				for (const on of [false, true]) {
					auxiliaryForwards.enabled = on;
					const n0 = w.logs.length;
					const add = w.cAdd({
						scid: w.outLane.alias,
						preimage: preimageOf(on ? 2 : 1)
					});
					expect(add.ok).to.equal(true);
					await w.settle();
					await w.block();
					expect(
						reasonsSince(w, n0, 'refused_by_asset_provider')
					).to.deep.equal([NEVER_FORWARDED]);
				}
			} finally {
				auxiliaryForwards.enabled = prior;
			}
			expect(w.cFailed).to.deep.equal([
				`0 origin 0 code ${TCF}`,
				`1 origin 0 code ${TCF}`
			]);
			expect(w.asks).to.deep.equal([]);
			expect(w.pair.asked[w.B.side]).to.deep.equal([]);
			expect(w.outLane.adds).to.deep.equal([]);
			expect(w.rows()).to.deep.equal([]);
			w.close();
		});
	});

	for (const gen of [5, 6] as const)
		it(`I1 (${gen}). C pays through B toward G: the host asked once with the profile's leg; the row, the row with the worth, the link, G's add; D fulfils: the preimage, the outbox's fulfil, the link's delete with one history row; each end once; the row retires; B's default fee`, async () => {
			await withPaymentsSwitch(async () => {
				const w = await profileForwardWorld(s, {
					generation: gen,
					outLane: true
				});
				const record = recordOf(4, 100);
				const order = orderOf(w);
				const forwarded: Record<string, unknown>[] = [];
				w.B.node.on('htlc:forwarded', (e: Record<string, unknown>) =>
					forwarded.push(e)
				);
				const preimage = preimageOf(11);
				const add = w.cAdd({
					scid: w.outLane.alias,
					preimage,
					allocations: TWO,
					hostRecord: record
				});
				expect(add.ok).to.equal(true);
				await w.settle();
				// The host, asked once with the profile's incoming leg.
				expect(w.asks.length).to.equal(1);
				expect(plain(w.asks[0])).to.deep.equal(
					plain({
						paymentHash: add.hash,
						incoming: {
							channelId: w.p.channelId,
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
						shortChannelId: w.outLane.alias,
						amountToForwardMsat: 5_000n,
						outgoingCltvExpiry: add.outgoingCltv,
						outgoing: {
							channelId: w.outLane.id,
							peerPubkey: PAYEE,
							auxiliaryChannel: false
						}
					})
				);
				// The row (ask, in), the row (taken, worth), the link, G's add.
				// From the first row write: the shared secret's commit before it
				// is the dispatch's own.
				const first = order.findIndex((x) => x.startsWith('row'));
				expect(order.slice(first, order.indexOf('G add 0') + 1)).to.deep.equal([
					'row +ask +in.allocations +in.hostRecord +in.wireAmountMsat',
					'row +in.valueMsat +taken',
					'commit forwarded_htlc',
					'G add 0'
				]);
				expect(w.outLane.adds.length).to.equal(1);
				const out = w.outLane.adds[0];
				expect(out.answer).to.equal('ok');
				expect(out.amountMsat).to.equal(5_000n);
				expect(out.cltvExpiry).to.equal(add.outgoingCltv);
				expect(out.options?.forwardOf).to.equal(undefined);
				expect(out.options?.forwardTerms).to.equal(undefined);
				expect(out.options?.expectedHtlcId).to.equal(0n);
				expect(w.links()).to.deep.equal([
					`offered-0 <- ${hex8(w.p.channelId)}:${add.id}`
				]);
				const row = cRowOf(w, add.id)!;
				expect(row.ask).to.deep.equal({
					shortChannelId: hex(w.outLane.alias),
					amountToForwardMsat: '5000'
				});
				expect(plain((row as Record<string, unknown>).in)).to.deep.equal({
					wireAmountMsat: '1000000',
					allocations: plain(TWO),
					hostRecord: hex(record),
					valueMsat: String(5_000n + feeOf(5_000n))
				});
				// D fulfils.
				const mark = order.length;
				expect(w.outLane.offered.has(0n), 'G offered').to.equal(true);
				w.outLane.fulfil(0n, preimage);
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
				await w.settle();
				expect(w.cFulfilled).to.deep.equal([`${add.id} ${hex8(preimage)}`]);
				expect(w.cFailed).to.deep.equal([]);
				expect(w.links()).to.deep.equal([]);
				await w.block();
				// Each leg's end once, then the row retires.
				expect(endsText(w).sort()).to.deep.equal([
					`incoming fulfilled ${hex8(w.p.channelId)}`,
					`outgoing fulfilled ${hex8(w.outLane.id)}`
				]);
				const outEnd = w.ends.find((e) => e.leg === 'outgoing')!;
				expect(plain(outEnd)).to.deep.equal(
					plain({
						paymentHash: add.hash,
						incomingChannelId: w.p.channelId,
						incomingHtlcId: add.id,
						leg: 'outgoing',
						channelId: w.outLane.id,
						htlcId: 0n,
						outcome: 'fulfilled',
						onChain: false,
						customRecords: new Map(),
						shortChannelId: w.outLane.alias,
						valueMsat: 5_000n
					})
				);
				const inEnd = w.ends.find((e) => e.leg === 'incoming')!;
				expect(plain(inEnd)).to.deep.equal(
					plain({
						paymentHash: add.hash,
						incomingChannelId: w.p.channelId,
						incomingHtlcId: add.id,
						leg: 'incoming',
						channelId: w.p.channelId,
						htlcId: add.id,
						outcome: 'fulfilled',
						onChain: false,
						auxiliaryAmount: 9n,
						allocations: TWO,
						customRecords: new Map(),
						shortChannelId: w.outLane.alias,
						valueMsat: 5_000n + feeOf(5_000n)
					})
				);
				expect(w.rows()).to.deep.equal([]);
				// One history row, at B's default fee.
				const history = w.history();
				expect(history.length).to.equal(1);
				const { id: _id, settledAt: _at, ...h } = history[0];
				void _id;
				void _at;
				expect(plain(h)).to.deep.equal(
					plain({
						inChannelId: w.p.id,
						outChannelId: hex(w.outLane.id),
						amountInMsat: 5_000n + feeOf(5_000n),
						amountOutMsat: 5_000n,
						feeMsat: feeOf(5_000n),
						auxiliary: true,
						inAuxiliaryAmount: 9n,
						inWireAmountMsat: 1_000_000n,
						inAllocations: TWO,
						nextHopScid: hex(w.outLane.alias)
					})
				);
				expect(forwarded.length).to.equal(1);
				expect(json(forwarded[0].inAllocations)).to.equal(json(TWO));
				expect(sha256(preimage).equals(add.hash)).to.equal(true);
				w.close();
			});
		});

	it('I2 (rewritten by #2187 Step 5b2). the mixes: an onion naming an overlay channel, P3 before the ask; a quote naming it, P3 after the terms with the decision before the fail; a quote naming the profile channel itself; one naming a stand-in second channel of the profile, P5 after the terms; each 4103', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
			const overlay = standInOverlay(w);
			const value = 5_000n + feeOf(5_000n);
			// An onion naming the overlay channel: refused before the ask.
			let n0 = w.logs.length;
			const a = w.cAdd({ scid: overlay.alias, preimage: preimageOf(21) });
			await w.settle();
			expect(reasonsSince(w, n0)).to.deep.equal([P3]);
			expect(w.asks).to.deep.equal([]);
			expect(cRowOf(w, a.id)).to.equal(undefined);
			expect(w.cFailed).to.deep.equal([`${a.id} origin 0 code ${TCF}`]);
			// A quote naming it: P3 after the terms, the decision before the fail.
			const order = orderOf(w);
			w.answer.terms = (): unknown => ({
				outgoingChannel: {
					channelId: Buffer.from(overlay.id),
					peerPubkey: overlay.peer
				},
				incomingValueMsat: value,
				outgoingHtlc: {
					customRecords: new Map([[65543n, Buffer.from('aa', 'hex')]]),
					wireAmountMsat: 1_000_000n
				}
			});
			n0 = w.logs.length;
			let told = w.ends.length;
			const b = w.cAdd({ scid: QUOTE, preimage: preimageOf(22) });
			await w.settle();
			expect(reasonsSince(w, n0)).to.deep.equal([P3]);
			expect(w.asks.length).to.equal(1);
			expect(endsText(w, told)).to.include(
				`outgoing never-offered ${hex8(overlay.id)}`
			);
			const decided = order.indexOf('row +in.decision');
			expect(decided).to.be.greaterThan(-1);
			expect(order.indexOf(`outbox fail ${b.id}`)).to.be.greaterThan(decided);
			// A quote naming the profile channel itself.
			w.answer.terms = (r): unknown => w.terms(r);
			n0 = w.logs.length;
			const c = w.cAdd({ scid: QUOTE, preimage: preimageOf(23) });
			await w.settle();
			expect(reasonsSince(w, n0)).to.deep.equal([CAME_IN_ON]);
			// A quote naming a second channel of the profile.
			const second = {
				id: Buffer.alloc(32, 0xe2),
				peer: '02' + '55'.repeat(32)
			};
			const m = w.B.manager as unknown as Record<
				string,
				(id: Buffer) => unknown
			>;
			const receiving = m.assetPaymentsReceiving.bind(w.B.manager);
			const peer = m.getPeerForChannel.bind(w.B.manager);
			m.assetPaymentsReceiving = (id: Buffer): unknown =>
				id.equals(second.id)
					? { now: true, later: false, maxHtlcs: 8 }
					: receiving(id);
			m.getPeerForChannel = (id: Buffer): unknown =>
				id.equals(second.id) ? second.peer : peer(id);
			w.answer.terms = (): unknown => ({
				outgoingChannel: {
					channelId: Buffer.from(second.id),
					peerPubkey: second.peer
				},
				incomingValueMsat: value,
				outgoingHtlc: {
					customRecords: new Map(),
					wireAmountMsat: 1_000_000n,
					allocations: [{ assetId: ASSET, units: 7n }]
				}
			});
			n0 = w.logs.length;
			told = w.ends.length;
			const d = w.cAdd({ scid: QUOTE, preimage: preimageOf(24) });
			await w.settle();
			// #2187 Step 5b2: no longer P10; the pre-check after the terms reads
			// the stand-in, which has no channel info.
			expect(reasonsSince(w, n0)).to.deep.equal([P5]);
			expect(endsText(w, told)).to.include(
				`outgoing never-offered ${hex8(second.id)}`
			);
			expect(w.cFailed).to.deep.equal([
				`${a.id} origin 0 code ${TCF}`,
				`${b.id} origin 0 code ${TCF}`,
				`${c.id} origin 0 code ${TCF}`,
				`${d.id} origin 0 code ${TCF}`
			]);
			expect(w.outLane.adds).to.deep.equal([]);
			expect(w.links()).to.deep.equal([]);
			w.close();
		});
	});

	it("I3. before the mark: a delta of 39 (4109 with the outgoing expiry), G not usable, the profile's leg ends full, the rows unread: no row key, the host not asked", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5, outLane: true });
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
			};
			// A delta of 39.
			const outgoingCltv = w.tip() + 144;
			await refusedWith(
				'the expiry delta 39 is under 40',
				() =>
					w.cAdd({
						scid: w.outLane.alias,
						preimage: preimageOf(31),
						outgoingCltv,
						cltv: outgoingCltv + 39
					}),
				INCORRECT_CLTV
			);
			expect(w.cFailures[0].data!.readUInt32BE(0)).to.equal(outgoingCltv);
			// G not usable.
			w.outLane.state = ChannelState.SHUTTING_DOWN;
			await refusedWith(TAKES_NONE, () =>
				w.cAdd({ scid: w.outLane.alias, preimage: preimageOf(32) })
			);
			w.outLane.state = ChannelState.NORMAL;
			// The profile's leg ends full.
			const m = w.B.manager as unknown as {
				undeliveredForwardLegEnds(id: Buffer): number;
			};
			const ends = m.undeliveredForwardLegEnds.bind(w.B.manager);
			m.undeliveredForwardLegEnds = (id: Buffer): number =>
				id.equals(w.p.channelId) ? 1000 : ends(id);
			await refusedWith(
				`the channel ${w.p.id} holds ends of forward legs that its host has not taken`,
				() => w.cAdd({ scid: w.outLane.alias, preimage: preimageOf(33) })
			);
			m.undeliveredForwardLegEnds = ends;
			// The rows unread.
			const rows = (
				internals(w.B.node) as unknown as {
					assetForwardRows: { isLoaded(): boolean; load(): void };
				}
			).assetForwardRows;
			const isLoaded = rows.isLoaded.bind(rows);
			const load = rows.load.bind(rows);
			rows.isLoaded = (): boolean => false;
			rows.load = (): void => {
				throw new Error('rows unread');
			};
			await refusedWith(MARK, () =>
				w.cAdd({ scid: w.outLane.alias, preimage: preimageOf(34) })
			);
			rows.isLoaded = isLoaded;
			rows.load = load;
			expect(w.outLane.adds).to.deep.equal([]);
			expect(w.rows()).to.deep.equal([]);
			w.close();
		});
	});
});
