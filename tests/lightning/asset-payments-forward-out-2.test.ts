/**
 * #2187 Step 5a, contract section 16 with v1.1: the placement's refusals
 * at the add, ids, the outgoing leg's ends, the gate and the mixes, for a
 * forward from the lane F at B out over an asset channel of the private
 * splice profile to C (helpers/asset-payments-forward.ts).
 *
 * - O5: the admission refuses at the add (a carrier of 300 sat, a
 *   conversion's hold): its text in forward_refused, the committed link
 *   deleted on disk, the row's out gone, 4103, the host told.
 * - O6: ids k and k + 1 for two forwards, k + 2 for B's own send after
 *   them; a link written by hand at the next id refuses the next forward.
 * - O7: C's refusal read as the leg failed at its delivery; a fulfil whose
 *   delivery B's consumer refused once is never read as a fail.
 * - O8 (v1.1 MUST-6), in two worlds: a close by an exit before the round
 *   fails F and tells the host never-offered with no htlcId; a close by
 *   expiry, and the next forward at the same id once the ack is written.
 * - O9 (6): C's init loses 465 with the forward in flight; C's fulfil, in
 *   a version 1 round, settles F.
 * - M1: P3 (overlay in, profile out, by internals), P4 named (before the
 *   ask) and by a quote (after the terms), with a stand-in overlay channel.
 * - E1: the gate sees the outgoing leg as an asset leg with its carrier; a
 *   refusal places nothing.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { createHash } from 'crypto';
import { scratch } from './helpers/channel-type-pairs';
import {
	ASSET,
	hashOf,
	withPaymentsSwitch
} from './helpers/asset-payments-round';
import { closesOf, requestExit } from './helpers/asset-payments-outbox';
import { internals, payInvoice } from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	QUOTE,
	endText,
	offeredEndOf,
	outboxCount,
	profileForwardWorld,
	standInOverlay,
	writesOf,
	type IProfileForwardWorld
} from './helpers/asset-payments-forward';
import { FeatureFlags } from '../../src/lightning/features/flags';
import { assetSpliceUpdateHead } from '../../src/lightning/storage/asset-update-history';
import { rememberedOf } from './helpers/asset-payments-round';

const P3 =
	'a forward between an asset channel of the overlay and a channel of the private splice profile is not taken';
const P4 =
	'a forward from a plain final channel goes on only over a channel of the private splice profile';
const PARAMETERS = 'Asset HTLC parameters cannot be admitted';
const HELD = 'A conversion of this channel is in progress';
const ID_LINKED = 'The outgoing HTLC id is still linked; nothing was offered';
const TCF = 0x1000 | 7;
const INCORRECT_OR_UNKNOWN_PAYMENT_DETAILS = 0x4000 | 15;
const PAYMENTS_BIT = 465;

const hex = (b: Buffer): string => b.toString('hex');
const hex8 = (b: Buffer): string => b.toString('hex').slice(0, 8);
const declinedSince = (w: IProfileForwardWorld, from: number): string[] =>
	w.logs
		.slice(from)
		.filter((l) => l.action === 'asset_forward_declined')
		.map((l) => String(l.data.reason));
const endsText = (w: IProfileForwardWorld): string[] =>
	w.ends.map(
		(e) =>
			`${String(e.leg)} ${String(e.outcome)} ${
				e.channelId ? hex8(e.channelId as Buffer) : '-'
			}`
	);
const storedLinks = (w: IProfileForwardWorld): string[] =>
	w.B.store.loadAllForwardedHtlcs().map((l) => l.outKey.split(':')[1]);
/** B's node, for the private reads these tests make. */
const nodeB = (
	w: IProfileForwardWorld
): Record<string, (...a: unknown[]) => unknown> =>
	internals(w.B.node) as unknown as Record<
		string,
		(...a: unknown[]) => unknown
	>;

describe('Routed asset payments: forwards out over a channel of the private splice profile, the add and the ends (#2187 Step 5a, section 16 with v1.1, O5 to O9, M1 and E1)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-forward-out-2-');
	afterEach(() => s.release());

	it("O5. the admission refuses at the add (a carrier of 300 sat, a conversion's hold): its text in forward_refused with auxiliary, the committed link deleted on disk, the row's out gone, 4103, the host told", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const t = (
				w.B.manager as unknown as { assetUpdates: Record<string, unknown> }
			).assetUpdates;
			const held = t.held;
			// The hold begins while the host is asked: the pre-checks of a
			// named channel come before the ask and refuse a hold already
			// standing (P5), so it reaches the add only then.
			const cases: [string, () => void, string, Buffer][] = [
				[
					'a carrier of 300 sat',
					(): void => {
						w.answer.terms = (r): unknown =>
							w.terms(r, { wireAmountMsat: 300_000n });
					},
					PARAMETERS,
					QUOTE
				],
				[
					"a conversion's hold, begun while the host is asked",
					(): void => {
						w.answer.terms = (r): unknown => {
							t.held = (): boolean => true;
							return w.terms(r);
						};
					},
					HELD,
					w.alias()
				]
			];
			for (const [i, [label, arrange, text, scid]] of cases.entries()) {
				arrange();
				const writes = writesOf(w);
				const appended = outboxCount(w);
				const n0 = w.logs.length;
				const told = w.ends.length;
				w.lane.add({ scid, hash: hashOf(i + 1) });
				await w.settle();
				const refused = w.logs
					.slice(n0)
					.filter((l) => l.action === 'forward_refused');
				expect(
					refused.map((l) => [l.data.reason, l.data.auxiliary]),
					label
				).to.deep.equal([[text, true]]);
				expect(
					writes.filter((x) => x === 'link' || x === 'unlink'),
					label
				).to.deep.equal(['link', 'unlink']);
				expect(
					writes.filter((x) => x === 'outbox'),
					label
				).to.deep.equal([]);
				expect(outboxCount(w), label).to.equal(appended);
				expect(storedLinks(w), label).to.deep.equal([]);
				expect(w.links(), label).to.deep.equal([]);
				expect(
					w.rows().filter((r) => r.row.out),
					label
				).to.deep.equal([]);
				expect(w.lane.failed[i], label).to.equal(`${i} origin 0 code ${TCF}`);
				expect(endsText(w).slice(told), label).to.include(
					`outgoing never-offered ${hex8(w.p.channelId)}`
				);
			}
			t.held = held;
			w.close();
		});
	});

	it("O6. two forwards in flight take ids k and k + 1, each its own link; B's own send after them takes k + 2; a link written by hand at the next id refuses the next forward idLinked, nothing appended", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const k = w.nextId();
			const one = w.invoice({ hold: true });
			const two = w.invoice({ hold: true });
			w.lane.add({
				scid: QUOTE,
				hash: one.paymentHash,
				secret: one.paymentSecret
			});
			w.lane.add({
				scid: QUOTE,
				hash: two.paymentHash,
				secret: two.paymentSecret
			});
			expect(w.links()).to.deep.equal([
				`offered-${k} <- F:0`,
				`offered-${k + 1n} <- F:1`
			]);
			expect(w.rows().map((r) => r.row.out!.htlcId)).to.deep.equal([
				String(k),
				String(k + 1n)
			]);
			await w.settle();
			expect(payInvoice(w.pair, w.invoice({ hold: true })).status).to.equal(
				'PENDING'
			);
			expect(
				[...internals(w.B.node).htlcPaymentMap.keys()].map(
					(x) => x.split(':')[1]
				)
			).to.deep.equal([`offered-${k + 2n}`]);
			await w.settle();
			// A link written by hand at the view's next id.
			(
				w.B.node as unknown as {
					forwardedHtlcs: Map<
						string,
						{ inChannelId: Buffer; inHtlcId: bigint }
					>;
				}
			).forwardedHtlcs.set(`${w.p.id}:offered-${k + 3n}`, {
				inChannelId: Buffer.alloc(32, 0xee),
				inHtlcId: 0n
			});
			expect(w.nextId()).to.equal(k + 3n);
			const appended = outboxCount(w);
			const n0 = w.logs.length;
			const told = w.ends.length;
			w.lane.add({ scid: QUOTE, hash: hashOf(9) });
			await w.settle();
			expect(
				w.logs
					.slice(n0)
					.filter((l) => l.action === 'forward_refused')
					.map((l) => [l.data.reason, l.data.auxiliary])
			).to.deep.equal([[ID_LINKED, true]]);
			expect(outboxCount(w)).to.equal(appended);
			expect(w.lane.failed).to.deep.equal([`2 origin 0 code ${TCF}`]);
			expect(endsText(w).slice(told)).to.include(
				`outgoing never-offered ${hex8(w.p.channelId)}`
			);
			w.close();
		});
	});

	it("O7. C's host refuses: B's delivery reads the leg failed (no forward_fail_deferred), F fails with C's code from origin 1; B's consumer refusing C's fulfil once leaves it fulfil-undelivered, the owed pass reads no failure, and the next pass settles F once", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const value = w.pair.valuation.value;
			w.pair.valuation.value = (): unknown => {
				throw new Error('not for this payee');
			};
			const inv = w.invoice();
			const n0 = w.logs.length;
			w.lane.add({
				scid: QUOTE,
				hash: inv.paymentHash,
				secret: inv.paymentSecret
			});
			await w.settle();
			await w.settle();
			expect(w.lane.failed).to.deep.equal([
				`0 origin 1 code ${INCORRECT_OR_UNKNOWN_PAYMENT_DETAILS}`
			]);
			expect(
				w.logs.slice(n0).filter((l) => l.action === 'forward_fail_deferred')
			).to.deep.equal([]);
			expect(w.links()).to.deep.equal([]);
			// B's consumer refuses C's fulfil once.
			w.pair.valuation.value = value;
			const node = nodeB(w);
			const own = node.handleHtlcFulfilled.bind(w.B.node);
			let once = true;
			node.handleHtlcFulfilled = (...a: unknown[]): unknown => {
				if (once) {
					once = false;
					throw new Error('consumer down');
				}
				return own(...a);
			};
			const two = w.invoice();
			const k = w.nextId();
			w.lane.add({
				scid: QUOTE,
				hash: two.paymentHash,
				secret: two.paymentSecret
			});
			await w.settle();
			await w.settle();
			expect(once).to.equal(false);
			// #2187 Step 6b (section 7, NOTE-5): the answer carries the
			// delivery's preimage, C's own for the hash.
			const preimage = internals(w.C.node).preimages.get(
				two.paymentHash.toString('hex')
			)!;
			expect(
				createHash('sha256').update(preimage).digest().equals(two.paymentHash)
			).to.equal(true);
			const undelivered = offeredEndOf(
				w.B.manager,
				w.p.channelId,
				k,
				two.paymentHash
			);
			expect(endText(undelivered)).to.equal(
				`fulfil-undelivered ${hex8(preimage)}`
			);
			expect(undelivered?.preimage).to.deep.equal(preimage);
			expect(
				node.isOutgoingLegTerminallyFailed(
					`${w.p.id}:offered-${k}`,
					two.paymentHash
				)
			).to.equal(false);
			node.settleForwardsOwedUpstream(w.lane.id);
			await w.settle();
			expect(w.lane.failed.length).to.equal(1);
			expect(w.lane.fulfilled).to.deep.equal([]);
			await w.block();
			expect(w.lane.fulfilled.length).to.equal(1);
			expect(w.lane.fulfilled[0].startsWith('1 ')).to.equal(true);
			await w.block();
			expect(w.lane.fulfilled.length).to.equal(1);
			expect(w.lane.failed.length).to.equal(1);
			w.close();
		});
	});

	it("O8a (v1.1 MUST-6). a close by an exit requested before the forward's round: htlc:never-offered fails F (4103), the link goes, the host told never-offered with no htlcId", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const inv = w.invoice();
			w.lane.add({
				scid: QUOTE,
				hash: inv.paymentHash,
				secret: inv.paymentSecret
			});
			w.cut();
			await w.settle();
			expect(w.links()).to.deep.equal([`offered-0 <- F:0`]);
			requestExit(w.B.store, w.p.id);
			await w.block();
			expect(closesOf(w.B.store, w.p.id).map((c) => c.cause)).to.deep.equal([
				'exit'
			]);
			expect(w.lane.failed).to.deep.equal([`0 origin 0 code ${TCF}`]);
			expect(w.links()).to.deep.equal([]);
			expect(storedLinks(w)).to.deep.equal([]);
			const out = w.ends.filter((e) => e.leg === 'outgoing');
			expect(out.length).to.equal(1);
			expect(out[0].outcome).to.equal('never-offered');
			expect('htlcId' in out[0]).to.equal(false);
			expect('allocations' in out[0]).to.equal(false);
			expect((out[0].channelId as Buffer).equals(w.p.channelId)).to.equal(true);
			expect(out[0].valueMsat).to.equal(5_000n);
			w.close();
		});
	});

	it('O8b (v1.1 MUST-6). a close by expiry while the link is cut fails F; after the reconnect the next forward takes the same id once the ack is written, and C is paid', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const k = w.nextId();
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
			expect(w.lane.failed).to.deep.equal([`0 origin 0 code ${TCF}`]);
			expect(w.links()).to.deep.equal([]);
			await w.reconnect();
			expect(w.nextId()).to.equal(k);
			const two = w.invoice();
			w.lane.add({
				scid: QUOTE,
				hash: two.paymentHash,
				secret: two.paymentSecret
			});
			expect(w.links()).to.deep.equal([`offered-${k} <- F:1`]);
			await w.settle();
			await w.settle();
			expect(w.lane.fulfilled.length).to.equal(1);
			expect(w.lane.fulfilled[0].startsWith('1 ')).to.equal(true);
			w.close();
		});
	});

	it("O9 (6). C's init loses 465 with the forward's HTLC in flight: C's fulfil goes in a version 1 round, which B delivers, and F is settled", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 6 });
			const cm = w.C.manager as unknown as {
				fulfillHtlc: (...a: unknown[]) => unknown;
			};
			const fulfil = cm.fulfillHtlc.bind(w.C.manager);
			let holding = true;
			cm.fulfillHtlc = (...a: unknown[]): unknown =>
				holding ? { ok: false, actions: [], error: 'held back' } : fulfil(...a);
			const inv = w.invoice();
			w.lane.add({
				scid: QUOTE,
				hash: inv.paymentHash,
				secret: inv.paymentSecret
			});
			await w.settle();
			await w.settle();
			expect(w.lane.fulfilled).to.deep.equal([]);
			expect(w.links()).to.deep.equal(['offered-0 <- F:0']);
			// Back without the payments pair: C's init loses 465, as B reads it,
			// and C, which no longer sets it, takes no pair either (each side's
			// pair is read from the other side's init in this world).
			w.cut();
			for (const side of [w.C.side, w.B.side]) {
				const lacking = FeatureFlags.fromBuffer(w.p.inits[side].toBuffer());
				lacking.clearBit(PAYMENTS_BIT);
				w.p.inits[side] = lacking;
			}
			await w.reconnect();
			holding = false;
			await w.block();
			await w.settle();
			await w.settle();
			const head = assetSpliceUpdateHead(w.C.store, w.p.id);
			expect(
				rememberedOf(w.C.store, w.p.id, head.nextNumber - 1n)?.version
			).to.equal(1);
			expect(w.lane.fulfilled.length).to.equal(1);
			expect(w.lane.failed).to.deep.equal([]);
			expect(w.links()).to.deep.equal([]);
			expect(w.history().length).to.equal(1);
			w.close();
		});
	});

	it('M1. with a stand-in overlay channel: a quote naming the profile for an overlay incoming leg is refused P3 after the terms; the lane naming the overlay channel is refused P4 before the ask, and a quote naming it P4 after the terms; nothing placed, the host told only after terms', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const overlay = standInOverlay(w);
			const m = w.B.manager as unknown as Record<string, unknown>;
			const kept = [
				'recordForwardAsk',
				'recordForwardTaken',
				'recordForwardNeverOffered'
			].map((name): [string, unknown] => [name, m[name]]);
			const told: string[] = [];
			m.recordForwardAsk = (): boolean => true;
			m.recordForwardTaken = (): boolean => true;
			m.recordForwardNeverOffered = (...a: unknown[]): void => {
				told.push(a[3] ? hex8(a[3] as Buffer) : '-');
			};
			w.answer.terms = (): unknown => ({
				outgoingChannel: {
					channelId: Buffer.from(w.p.channelId),
					peerPubkey: w.p.nodeIds[w.C.side]
				},
				incomingValueMsat: 10_000n,
				outgoingHtlc: {
					customRecords: new Map(),
					wireAmountMsat: 1_000_000n,
					allocations: [{ assetId: ASSET, units: 7n }]
				}
			});
			const failed: number[] = [];
			const appended = outboxCount(w);
			let n0 = w.logs.length;
			nodeB(w).forwardAssetIntoAsset({
				inChannelId: overlay.id,
				inHtlcId: 0n,
				paymentHash: hashOf(1),
				incomingAmountMsat: 1_000_000n,
				incomingCltvExpiry: w.tip() + 184,
				incoming: {
					auxiliaryAmount: 5n,
					customRecords: new Map([[65543n, Buffer.from('aa', 'hex')]])
				},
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
				onMarked: (): void => undefined,
				onAsk: (): void => undefined
			});
			expect(declinedSince(w, n0)).to.deep.equal([P3]);
			expect(failed).to.deep.equal([TCF]);
			expect(told).to.deep.equal([hex8(w.p.channelId)]);
			expect(w.asks.length).to.equal(1);
			for (const [name, f] of kept) m[name] = f;
			// The lane naming the overlay channel: P4 before the ask.
			n0 = w.logs.length;
			w.lane.add({ scid: overlay.alias, hash: hashOf(2) });
			await w.settle();
			expect(declinedSince(w, n0)).to.deep.equal([P4]);
			expect(w.lane.failed).to.deep.equal([`0 origin 0 code ${TCF}`]);
			expect(w.asks.length).to.equal(1);
			expect(w.ends).to.deep.equal([]);
			expect(w.rows()).to.deep.equal([]);
			// A quote naming the overlay channel: P4 after the terms.
			w.answer.terms = (): unknown => ({
				outgoingChannel: {
					channelId: Buffer.from(overlay.id),
					peerPubkey: overlay.peer
				},
				outgoingHtlc: {
					customRecords: new Map([[65543n, Buffer.from('aa', 'hex')]]),
					wireAmountMsat: 1_000_000n
				}
			});
			n0 = w.logs.length;
			w.lane.add({ scid: QUOTE, hash: hashOf(3) });
			await w.settle();
			expect(declinedSince(w, n0)).to.deep.equal([P4]);
			expect(w.lane.failed[1]).to.equal(`1 origin 0 code ${TCF}`);
			expect(w.asks.length).to.equal(2);
			expect(endsText(w)).to.include(
				`outgoing never-offered ${hex8(overlay.id)}`
			);
			expect(w.rows().filter((r) => r.row.out)).to.deep.equal([]);
			expect(w.links()).to.deep.equal([]);
			expect(outboxCount(w)).to.equal(appended);
			w.close();
		});
	});

	it('E1. the forward gate sees the outgoing leg of the profile as an asset leg with its carrier; a refusal places nothing, 4103, the host told', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const seen: Record<string, Record<string, unknown>>[] = [];
			w.B.node.setAuxiliaryForwardGate((f: unknown): undefined => {
				seen.push(f as Record<string, Record<string, unknown>>);
				return undefined;
			});
			const inv = w.invoice();
			w.lane.add({
				scid: QUOTE,
				hash: inv.paymentHash,
				secret: inv.paymentSecret
			});
			await w.settle();
			await w.settle();
			expect(seen.length).to.equal(1);
			expect(seen[0].outgoing.auxiliaryChannel).to.equal(true);
			expect(seen[0].outgoing.wireAmountMsat).to.equal(1_000_000n);
			expect(seen[0].outgoing.amountMsat).to.equal(5_000n);
			expect(hex(seen[0].outgoing.channelId as Buffer)).to.equal(w.p.id);
			expect(seen[0].incoming.auxiliaryChannel).to.equal(false);
			expect(w.lane.fulfilled.length).to.equal(1);
			// A refusal.
			w.B.node.setAuxiliaryForwardGate((): string => 'no');
			const writes = writesOf(w);
			const appended = outboxCount(w);
			const n0 = w.logs.length;
			const told = w.ends.length;
			w.lane.add({ scid: QUOTE, hash: hashOf(9) });
			await w.settle();
			expect(declinedSince(w, n0)).to.deep.equal([
				'the gate refused the forward: no'
			]);
			expect(w.lane.failed).to.deep.equal([`1 origin 0 code ${TCF}`]);
			expect(outboxCount(w)).to.equal(appended);
			expect(
				writes.filter((x) => x === 'link' || x === 'row:out')
			).to.deep.equal([]);
			expect(endsText(w).slice(told)).to.include(
				`outgoing never-offered ${hex8(w.p.channelId)}`
			);
			w.close();
		});
	});
});
