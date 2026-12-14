/**
 * #2187 Step 5a, contract section 16 with v1.1: a bitcoin HTLC that comes
 * in over a plain final channel (the lane F at B, helpers/
 * asset-payments-forward.ts) and goes out over an asset channel of the
 * private splice profile from B to C, node to node.
 *
 * - G1 guard (green at base; control: O1): with the switch off (v1.1 NIT-7's
 *   setup), the lane toward B's profile alias, a quote and an overlay
 *   channel's stand-in is refused at the incoming channel's mark (4103, the
 *   host not asked; v1.1 NIT-2), and a restart and a block read and write
 *   no `asset_forward:` key.
 * - G2 (rewritten by #2187 Step 5b1, contract section 13, and by Step
 *   5b2, section 11: a profile incoming leg resolves a profile alias, and
 *   the incoming channel's own is refused before the host is asked; the
 *   other unasked half is asset-payments-forward-in's G2): with asset
 *   forwards on, a host prepareForward and the lane as a second channel,
 *   C's add naming B's alias of the channel it came in on is refused
 *   unasked, 4103 at C.
 * - O1 (5, 6): a quote; the row, the link and the outbox add in order, the
 *   view's next id, C asked with the host's allocations and record, F
 *   fulfilled, the link and the row gone, one history row.
 * - O2: B's profile alias named: the host asked with `kind: 'profile'`;
 *   without a host prepareForward, refused.
 * - O3: P1, P1's every form, and an outgoingChannel of the profile with
 *   another peer.
 * - O4: the pre-checks after the terms of a quote: P5, the maxHtlcs text,
 *   the leg-ends text, P6.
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
	recordOf,
	withPaymentsSwitch,
	withPaymentsSwitchOff
} from './helpers/asset-payments-round';
import { nextIdOf } from './helpers/asset-payments-outbox';
import { internals, payInvoice } from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	HOST_RECORD,
	QUOTE,
	feeOf,
	outboxCount,
	profileForwardWorld,
	standInOverlay,
	writesOf,
	type IProfileForwardWorld
} from './helpers/asset-payments-forward';
import {
	constructOnionPacket,
	encodeOnionPacket
} from '../../src/lightning/onion/construct';
import { computeSharedSecrets } from '../../src/lightning/onion/sphinx-crypto';
import { decryptFailureMessage } from '../../src/lightning/onion/failures';

const P1 =
	'outgoingHtlc does not carry allocations of 1 to 483 issuances, at most a 1,024-byte host record and a carrier above zero, and no custom records';
const P5 =
	'the outgoing channel of the private splice profile takes no new HTLC now';
const P6 =
	'the outgoing HTLC of a channel of the private splice profile expires 24 blocks or fewer past the tip, more than 5,040 past it, or at or above 500,000,000';
const MARK = 'the incoming channel could not write that its host is asked';
const OTHER_PEER =
	'outgoingChannel is not an asset channel of this node with the peer it names';
const NOTHING_OVER = 'nothing is forwarded over an asset channel';
/** The before-ask text of an onion naming the incoming channel (#2187 Step 5b2). */
const OWN_ALIAS = 'the onion names the asset channel the HTLC came in on';
const TCF = 0x1000 | 7;
const ASSET_B = '4d'.repeat(32);
const TWO = [
	{ assetId: ASSET, units: 7n },
	{ assetId: ASSET_B, units: 2n }
];
const SESSION = Buffer.alloc(32, 0x42);

const json = (v: unknown): string =>
	JSON.stringify(v, (_k, x) =>
		typeof x === 'bigint'
			? String(x)
			: x && x.type === 'Buffer'
			? 'buf:' + Buffer.from(x.data).toString('hex')
			: x
	);
/** A value as JSON data: bigints and Buffers as text, key order free. */
const plain = (v: unknown): unknown => JSON.parse(json(v));
const hex = (b: Buffer): string => b.toString('hex');
const hex8 = (b: Buffer): string => b.toString('hex').slice(0, 8);

/** B's asset_forward_declined reasons from log `from` on. */
const declinedSince = (w: IProfileForwardWorld, from: number): string[] =>
	w.logs
		.slice(from)
		.filter((l) => l.action === 'asset_forward_declined')
		.map((l) => String(l.data.reason));

/** The ends B's host took, as "<leg> <outcome> <channel hex8>". */
const endsText = (w: IProfileForwardWorld): string[] =>
	w.ends.map(
		(e) =>
			`${String(e.leg)} ${String(e.outcome)} ${
				e.channelId ? hex8(e.channelId as Buffer) : '-'
			}`
	);

/** Count the calls a store makes of asset_forward keys while `f` runs. */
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

describe('Routed asset payments: forwards out over a channel of the private splice profile (#2187 Step 5a, section 16 with v1.1, G1, G2, O1 to O4)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-forward-out-');
	afterEach(() => s.release());

	it("G1 guard (green at base; control: O1). with the switch off, the lane toward B's profile alias, a quote and an overlay channel is refused at the incoming channel's mark, the host unasked, and a restart and a block touch no asset_forward key", async () => {
		const w = await withPaymentsSwitch(() =>
			profileForwardWorld(s, { generation: 5 })
		);
		// v1.1 NIT-7: built inside the switch, which is off before the adds.
		// #2187 Step 6d (4.3): the switch is on by default, so the guard
		// turns it off itself after the build.
		await withPaymentsSwitchOff(async () => {
			expect(paymentsSwitch().enabled).to.equal(false);
			const overlay = standInOverlay(w);
			const calls = await forwardKeyCalls(w, async () => {
				const n0 = w.logs.length;
				for (const scid of [w.alias(), QUOTE, overlay.alias])
					w.lane.add({ scid, hash: hashOf(scid[0]) });
				await w.settle();
				expect(w.lane.failed).to.deep.equal([
					`0 origin 0 code ${TCF}`,
					`1 origin 0 code ${TCF}`,
					`2 origin 0 code ${TCF}`
				]);
				expect(declinedSince(w, n0)).to.deep.equal([MARK, MARK, MARK]);
				expect(w.asks).to.deep.equal([]);
				await w.restart();
				standInOverlay(w);
				await w.block();
				w.lane.add({ scid: w.alias(), hash: hashOf(77) });
				await w.settle();
				expect(w.lane.failed[3]).to.equal(`3 origin 0 code ${TCF}`);
			});
			expect(calls).to.deep.equal([]);
			w.close();
		});
	});

	it("G2 (rewritten by #2187 Step 5b1 and Step 5b2). with asset forwards on, a host prepareForward and the lane as a second channel, C's add naming B's alias of the channel it came in on is refused before the host is asked, 4103 at C", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const keyB = Buffer.from(w.p.nodeIds[w.B.side], 'hex');
			const keyC = Buffer.from(w.p.nodeIds[w.C.side], 'hex');
			const out = w.tip() + 100;
			const onion = encodeOnionPacket(
				constructOnionPacket(
					SESSION,
					[
						{
							pubkey: keyB,
							payload: {
								amountToForwardMsat: 5000n,
								outgoingCltvValue: out,
								shortChannelId: w.alias()
							}
						},
						{
							pubkey: keyC,
							payload: { amountToForwardMsat: 5000n, outgoingCltvValue: out }
						}
					],
					hashOf(5)
				)
			);
			const failed: string[] = [];
			w.C.manager.on(
				'htlc:failed',
				(_id: Buffer, htlcId: bigint, reason: Buffer): void => {
					const read = decryptFailureMessage(
						computeSharedSecrets(SESSION, [keyB]).sharedSecrets,
						reason
					);
					failed.push(
						`${htlcId} origin ${String(read?.originIndex)} code ${String(
							read?.failure.failureCode
						)}`
					);
				}
			);
			const n0 = w.logs.length;
			const add = (
				w.C.manager.addHtlc.bind(w.C.manager) as unknown as (
					...a: unknown[]
				) => { ok: boolean }
			)(
				w.p.channelId,
				1_000_000n,
				hashOf(5),
				w.tip() + 160,
				onion,
				undefined,
				undefined,
				{
					expectedHtlcId: nextIdOf(w.C.store, w.p.id),
					allocations: [{ assetId: ASSET, units: 3n }]
				}
			);
			expect(add.ok).to.equal(true);
			await w.settle();
			await w.block();
			expect(failed).to.deep.equal([`0 origin 0 code ${TCF}`]);
			// Refused before the ask (#2187 Step 5b2): the host is not asked.
			expect(w.asks).to.deep.equal([]);
			expect(declinedSince(w, n0)).to.deep.equal([OWN_ALIAS]);
			expect(
				w.logs.slice(n0).filter((l) => l.action === 'refused_by_asset_provider')
			).to.deep.equal([]);
			w.close();
		});
	});

	for (const gen of [5, 6] as const)
		it(`O1 (${gen}). a quote: the row, the link and the outbox add in that order at the view's next id; C asked with the host's allocations and record and settles; F fulfilled, the link and the row gone; one history row at the node's default fee`, async () => {
			await withPaymentsSwitch(async () => {
				const w = await profileForwardWorld(s, { generation: gen });
				const record = recordOf(4, 100);
				w.answer.terms = (r): unknown =>
					w.terms(r, { allocations: TWO, hostRecord: record });
				const inv = w.invoice();
				const k = w.nextId();
				const writes = writesOf(w);
				const forwarded: Record<string, unknown>[] = [];
				const forward: string[] = [];
				w.B.node.on('htlc:forwarded', (e: Record<string, unknown>) =>
					forwarded.push(e)
				);
				w.B.node.on('htlc:forward', (...a: unknown[]) =>
					forward.push(hex8(a[1] as Buffer))
				);
				w.lane.add({
					scid: QUOTE,
					hash: inv.paymentHash,
					secret: inv.paymentSecret
				});
				// Section 6: the row, then the link, then the outbox add.
				expect(writes.slice(0, writes.indexOf('outbox') + 1)).to.deep.equal([
					'row:ask',
					'row:taken',
					'row:out',
					'link',
					'outbox'
				]);
				expect(w.links()).to.deep.equal([`offered-${k} <- F:0`]);
				const placed = w.rows();
				expect(placed.map((r) => r.key)).to.deep.equal([
					`asset_forward:row:${hex(w.lane.id)}:0`
				]);
				expect(placed[0].row.out!.htlcId).to.equal(String(k));
				expect(forward).to.deep.equal([hex8(w.p.channelId)]);
				await w.settle();
				await w.settle();
				// C, asked once with the host's allocations and record.
				const asked = w.pair.asked[w.C.side];
				expect(asked.length).to.equal(1);
				expect(json(asked[0].allocations)).to.equal(json(TWO));
				expect((asked[0].hostRecord as Buffer).equals(record)).to.equal(true);
				const preimage = internals(w.C.node).preimages.get(
					hex(inv.paymentHash)
				)!;
				expect(w.lane.fulfilled).to.deep.equal([`0 ${hex8(preimage)}`]);
				expect(w.lane.failed).to.deep.equal([]);
				expect(w.links()).to.deep.equal([]);
				expect(w.rows()).to.deep.equal([]);
				// One history row, at the node's default fee.
				const history = w.history();
				expect(history.length).to.equal(1);
				const { id: _id, settledAt: _at, ...row } = history[0];
				void _id;
				void _at;
				expect(plain(row)).to.deep.equal(
					plain({
						inChannelId: hex(w.lane.id),
						outChannelId: w.p.id,
						amountInMsat: 5_000n + feeOf(5_000n),
						amountOutMsat: 5_000n,
						feeMsat: feeOf(5_000n),
						auxiliary: true,
						outAuxiliaryAmount: 9n,
						outWireAmountMsat: 1_000_000n,
						nextHopScid: hex(QUOTE),
						outAllocations: TWO
					})
				);
				expect(forwarded.length).to.equal(1);
				expect(json(forwarded[0].outAllocations)).to.equal(json(TWO));
				expect(forwarded[0].outAuxiliaryAmount).to.equal(9n);
				// The host's ends (E3 reads them whole).
				expect(endsText(w).sort()).to.deep.equal([
					`incoming fulfilled ${hex8(w.lane.id)}`,
					`outgoing fulfilled ${hex8(w.p.channelId)}`
				]);
				w.close();
			});
		});

	it("O2. B's profile alias named: the host asked with the profile channel as kind 'profile', terms without outgoingChannel taken; without a host prepareForward, refused 'nothing is forwarded over an asset channel', 4103", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const inv = w.invoice();
			w.lane.add({
				scid: w.alias(),
				hash: inv.paymentHash,
				secret: inv.paymentSecret
			});
			await w.settle();
			await w.settle();
			expect(w.asks.length).to.equal(1);
			const outgoing = w.asks[0].outgoing as Record<string, unknown>;
			expect(plain(outgoing)).to.deep.equal(
				plain({
					channelId: w.p.channelId,
					peerPubkey: w.p.nodeIds[w.C.side],
					auxiliaryChannel: true,
					kind: 'profile'
				})
			);
			expect(w.lane.fulfilled.length).to.equal(1);
			expect(w.history().map((h) => h.nextHopScid)).to.deep.equal([
				hex(w.alias())
			]);
			// Without a host prepareForward.
			delete (
				internals(w.B.node) as unknown as {
					auxiliaryChannels: Record<string, unknown>;
				}
			).auxiliaryChannels.prepareForward;
			const n0 = w.logs.length;
			const appended = outboxCount(w);
			w.lane.add({ scid: w.alias(), hash: hashOf(8) });
			await w.settle();
			expect(w.lane.failed).to.deep.equal([`1 origin 0 code ${TCF}`]);
			expect(declinedSince(w, n0)).to.deep.equal([NOTHING_OVER]);
			expect(outboxCount(w)).to.equal(appended);
			expect(w.links()).to.deep.equal([]);
			w.close();
		});
	});

	it('O3. P1 for each malformed outgoingHtlc, and an outgoingChannel of the profile with another peer: nothing placed, 4103, the host told never-offered with the profile channel', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const many = Array.from({ length: 484 }, (_x, i) => ({
				assetId: i.toString(16).padStart(64, '0'),
				units: 1n
			}));
			const custom = new Map([[65543n, Buffer.from('aa', 'hex')]]);
			const cases: [string, Record<string, unknown>][] = [
				['custom records', { customRecords: custom, allocations: undefined }],
				['no allocations', { allocations: undefined }],
				['484 issuances', { allocations: many }],
				['units of 0', { allocations: [{ assetId: ASSET, units: 0n }] }],
				['a 1,025-byte record', { hostRecord: Buffer.alloc(1025, 1) }],
				['a carrier of 0', { wireAmountMsat: 0n }],
				['both forms', { customRecords: custom }]
			];
			const appended = outboxCount(w);
			const k = w.nextId();
			for (const [i, [label, x]] of cases.entries()) {
				w.answer.terms = (r): unknown => w.terms(r, x);
				const n0 = w.logs.length;
				const told = w.ends.length;
				w.lane.add({ scid: QUOTE, hash: hashOf(i + 1) });
				await w.settle();
				expect(w.lane.failed[i], label).to.equal(`${i} origin 0 code ${TCF}`);
				expect(declinedSince(w, n0), label).to.deep.equal([
					`the terms are refused: ${P1}`
				]);
				expect(endsText(w).slice(told), label).to.include(
					`outgoing never-offered ${hex8(w.p.channelId)}`
				);
			}
			// An outgoingChannel of the profile with another peer.
			const other = '02' + '44'.repeat(32);
			w.answer.terms = (): unknown => ({
				outgoingChannel: {
					channelId: Buffer.from(w.p.channelId),
					peerPubkey: other
				},
				outgoingHtlc: {
					customRecords: new Map(),
					wireAmountMsat: 1_000_000n,
					allocations: [{ assetId: ASSET, units: 7n }]
				}
			});
			const n0 = w.logs.length;
			const told = w.ends.length;
			w.lane.add({ scid: QUOTE, hash: hashOf(20) });
			await w.settle();
			expect(w.lane.failed[cases.length]).to.equal(
				`${cases.length} origin 0 code ${TCF}`
			);
			expect(declinedSince(w, n0)).to.deep.equal([
				`the terms are refused: ${OTHER_PEER}`
			]);
			expect(endsText(w).slice(told)).to.include(
				`outgoing never-offered ${hex8(w.p.channelId)}`
			);
			// No row out, no link, no outbox append.
			expect(w.rows().filter((r) => r.row.out)).to.deep.equal([]);
			expect(w.links()).to.deep.equal([]);
			expect(outboxCount(w)).to.equal(appended);
			expect(w.nextId()).to.equal(k);
			w.close();
		});
	});

	it("O4. a quote's pre-checks after its terms: P5 with the link cut, the maxHtlcs text, the leg-ends text and P6, each before the outbox, 4103, the host told", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const profile = hex8(w.p.channelId);
			const appended = (): number => outboxCount(w);
			const refusedWith = async (
				expected: string,
				add: () => void
			): Promise<void> => {
				const n0 = w.logs.length;
				const told = w.ends.length;
				const before = appended();
				const failed = w.lane.failed.length;
				add();
				await w.settle();
				expect(appended(), expected).to.equal(before);
				expect(w.lane.failed.slice(failed), expected).to.deep.equal([
					`${w.lane.next - 1n} origin 0 code ${TCF}`
				]);
				expect(declinedSince(w, n0), expected).to.deep.equal([expected]);
				expect(endsText(w).slice(told), expected).to.include(
					`outgoing never-offered ${profile}`
				);
			};
			// P5: the link cut.
			w.cut();
			await refusedWith(P5, () => w.lane.add({ scid: QUOTE, hash: hashOf(1) }));
			await w.reconnect();
			// The maxHtlcs text: one send of B's own pending.
			(
				internals(w.B.node) as unknown as {
					auxiliaryChannels: Record<string, unknown>;
				}
			).auxiliaryChannels.maxHtlcs = 1;
			expect(payInvoice(w.pair, w.invoice({ hold: true })).status).to.equal(
				'PENDING'
			);
			await w.settle();
			await refusedWith(
				'the node has 1 asset HTLCs open on the outgoing channel and offers no more than 1 at once',
				() => w.lane.add({ scid: QUOTE, hash: hashOf(2) })
			);
			(
				internals(w.B.node) as unknown as {
					auxiliaryChannels: Record<string, unknown>;
				}
			).auxiliaryChannels.maxHtlcs = 8;
			// The leg-ends text: 1,000 ends stubbed on the profile channel.
			const m = w.B.manager as unknown as {
				undeliveredForwardLegEnds(id: Buffer): number;
			};
			const ends = m.undeliveredForwardLegEnds.bind(w.B.manager);
			m.undeliveredForwardLegEnds = (id: Buffer): number =>
				id.equals(w.p.channelId) ? 1000 : ends(id);
			await refusedWith(
				'the outgoing channel holds 1000 ends of forward legs that its host has not taken',
				() => w.lane.add({ scid: QUOTE, hash: hashOf(3) })
			);
			m.undeliveredForwardLegEnds = ends;
			// P6: the outgoing HTLC at the tip plus 24.
			await refusedWith(P6, () =>
				w.lane.add({
					scid: QUOTE,
					hash: hashOf(4),
					outgoingCltv: w.tip() + 24
				})
			);
			expect(HOST_RECORD.length).to.equal(2);
			w.close();
		});
	});
});
