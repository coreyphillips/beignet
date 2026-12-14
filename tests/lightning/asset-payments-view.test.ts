/**
 * #2187 Step 4a, contract section 17 with v1.1: the view of an asset
 * channel of the private splice profile, the manager's info, `roundStuck`
 * and the host's outcome stream, on managers
 * (helpers/conversion-managers.ts) and on transports
 * (helpers/asset-payments-outbox.ts).
 *
 * - V1 (5, 6): assetPaymentsChannelInfo, with SHOULD-2's state. The 6c
 *   half is in asset-payments-view-era.test.ts.
 * - V2 (5): the view's HTLCs, outbox, undelivered and outcomes.
 * - V3 (5): roundInProgress.
 * - K1 (5): roundStuck clears on progress at its height.
 * - U1 (5): outcomes carry the allocations, with no state. The overlay's
 *   half is in asset-payments-send.test.ts, the 6c half in the era file.
 * - U2 and U3 are in asset-payments-view-stream.test.ts, so each file runs
 *   under about 60 s alone (v1.1 SHOULD-4).
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import {
	PAIR_HEIGHT,
	conversionPair,
	type IConversionPair
} from './helpers/conversion-managers';
import { settleLong } from './helpers/conversion-two-exits';
import {
	ASSET,
	PHASE,
	fulfil,
	hashOf,
	paymentsHost,
	preimageOf,
	recordOf,
	v2Add,
	withPaymentsSwitch,
	withPaymentsSwitchOff,
	type IAddOptions
} from './helpers/asset-payments-round';
import {
	nextIdOf,
	outboxWorld,
	profileAdd,
	type IOutboxWorld
} from './helpers/asset-payments-outbox';
import { channelViewOf, profileInfoOf } from './helpers/asset-payments-node';
import type { AssetUpdateChange } from '../../src/lightning/channel/asset-splice-update-provider';

const ASSET_B = '4d'.repeat(32);
const TWO = [
	{ assetId: ASSET, units: 7n },
	{ assetId: ASSET_B, units: 2n }
];
const hex8 = (b: Buffer): string => b.toString('hex').slice(0, 8);
const json = (v: unknown): string =>
	JSON.stringify(v, (_k, x) =>
		typeof x === 'bigint'
			? String(x)
			: x && x.type === 'Buffer'
			? 'buf:' +
			  Buffer.from(x.data).length +
			  ':' +
			  Buffer.from(x.data).toString('hex').slice(0, 8)
			: x
	);
const ok = { ok: true, actions: [] };

/** Both hosts declare the payments version (the stub host gains it only here). */
function declare(p: IConversionPair): void {
	for (const h of p.dualFunding)
		(
			h as unknown as { assetSplicePaymentsVersion?: number }
		).assetSplicePaymentsVersion = 1;
}
const add = (
	id: bigint,
	n: number,
	record?: Buffer,
	options: IAddOptions = {}
): AssetUpdateChange =>
	v2Add(id, n, record, { amountMsat: 1_000_000n, ...options });
/** Side `from` admits `changes` (adds at their own ids). */
function admitAll(
	w: IOutboxWorld,
	from: number,
	changes: AssetUpdateChange[]
): void {
	for (const c of changes)
		expect(
			w.admit(from, c, c.kind === 'add' ? c.htlc.id : undefined),
			JSON.stringify(c.kind)
		).to.deep.equal({ ok: true });
}
/** Side i's view HTLCs as "<offeredBy>/<id> <units> <record bytes>". */
const htlcsOf = (w: IOutboxWorld, i: number): string[] =>
	channelViewOf(w.store(i), w.id).htlcs.map(
		(h) =>
			`${h.offeredBy}/${h.id} ${h.allocations
				.map((a) => a.assetId.slice(0, 2) + ':' + a.units)
				.join('+')} ${h.hostRecord ? h.hostRecord.length : 'none'}`
	);

describe('Routed asset payments: the view, the info, roundStuck and the outcome stream (#2187 Step 4a, section 17, V1, V2, V3, K1 and U1)', function () {
	this.timeout(60000);
	const s = scratch('asset-payments-view-');
	afterEach(() => s.release());
	let w: IOutboxWorld | undefined;
	afterEach(() => {
		w?.close();
		w = undefined;
	});

	for (const gen of [5, 6] as const)
		it(`V1 (${gen}). the manager's info is undefined with the switch off, for a host without the version and for a plain channel; with both it answers for the profile, NORMAL with the pair, CHANNEL_READY with the peer's init without 465 and AWAITING_REESTABLISH with the link cut`, async () => {
			// #2187 Step 6d (4.3): the switch is on by default, so the guard
			// builds its world with the switch off itself, as at the base.
			await withPaymentsSwitchOff(async () => {
				const p = await conversionPair(s, 'asset', {
					generations: [gen, gen],
					payments: true
				});
				const O = p.opener,
					A = (1 - O) as 0 | 1;
				const m = p.managers[O];
				declare(p);
				expect(profileInfoOf(m, p.channelId)).to.equal(undefined);
				await withPaymentsSwitch(async () => {
					for (const h of p.dualFunding)
						delete (h as unknown as Record<string, unknown>)
							.assetSplicePaymentsVersion;
					expect(profileInfoOf(m, p.channelId)).to.equal(undefined);
					declare(p);
					const info = profileInfoOf(m, p.channelId)!;
					const terms = p.stores[O].loadFinalDaemonOpening(p.id)!.session.terms;
					expect(info.kind).to.equal('profile');
					expect(info.channelId.equals(p.channelId)).to.equal(true);
					expect(info.temporaryChannelId.equals(p.channelId)).to.equal(true);
					expect(info.peerPubkey).to.equal(p.nodeIds[A]);
					expect(info.channelData).to.deep.equal(Buffer.alloc(0));
					expect(info).to.not.have.property('localAssetBalance');
					expect(info).to.not.have.property('remoteAssetBalance');
					expect(info.dustLimitSatoshis).to.equal(
						BigInt(
							Math.max(
								terms.localDustLimitSatoshis,
								terms.remoteDustLimitSatoshis
							)
						)
					);
					expect(info.nextLocalHtlcId).to.equal(nextIdOf(p.stores[O], p.id));
					expect(
						info.shortChannelId!.equals(m.finalAliases(p.channelId)[0].local!)
					).to.equal(true);
					const row = m.finalOpeningInfo(p.channelId)[0];
					expect([info.localBalanceMsat, info.remoteBalanceMsat]).to.deep.equal(
						[row.localBalanceMsat, row.remoteBalanceMsat]
					);
					expect(row.state).to.equal('CHANNEL_READY');
					expect(info.state).to.equal('NORMAL');
					p.inits[A].clearBit(465);
					expect(profileInfoOf(m, p.channelId)!.state).to.equal(
						'CHANNEL_READY'
					);
					p.inits[A].setBit(465);
					p.disconnect();
					expect(profileInfoOf(m, p.channelId)!.state).to.equal(
						'AWAITING_REESTABLISH'
					);
					if (gen === 6) {
						const plain = await conversionPair(s, 'plain', { payments: true });
						declare(plain);
						expect(profileInfoOf(plain.managers[0], plain.channelId)).to.equal(
							undefined
						);
					}
				});
			});
		});

	it("V2 (5). the view lists both sides' HTLCs with their allocations and records, a pending add, and no peer HTLC this side resolved; it counts the outbox, the deliveries not acked and the outcomes not taken", async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true], outcomes: true });
			admitAll(w, 0, [
				add(0n, 1, recordOf(1, 1024), { allocations: TWO }),
				add(1n, 2)
			]);
			await w.drain();
			admitAll(w, 1, [
				add(0n, 3, recordOf(3, 1024)),
				add(1n, 4, undefined, { allocations: TWO })
			]);
			await w.drain();
			expect(htlcsOf(w, 0).sort()).to.deep.equal([
				'local/0 4c:7+4d:2 1024',
				'local/1 4c:3 none',
				'peer/0 4c:3 1024',
				'peer/1 4c:7+4d:2 none'
			]);
			const v = channelViewOf(w.store(0), w.id);
			const local0 = v.htlcs.find(
				(h) => h.offeredBy === 'local' && h.id === 0n
			)!;
			expect(local0.hostRecord!.equals(recordOf(1, 1024))).to.equal(true);
			expect(local0.paymentHash.equals(hashOf(1))).to.equal(true);
			expect([local0.amountMsat, local0.cltvExpiry]).to.deep.equal([
				1_000_000n,
				601_000
			]);
			const peer0 = v.htlcs.find((h) => h.offeredBy === 'peer' && h.id === 0n)!;
			expect(peer0.hostRecord!.equals(recordOf(3, 1024))).to.equal(true);
			expect([
				v.nextLocalHtlcId,
				v.outbox,
				v.undelivered,
				v.outcomes,
				v.roundInProgress
			]).to.deep.equal([2n, 0, 0, 0, false]);
			// A pending add is listed; a peer HTLC with this side's fulfil in
			// the outbox is not.
			w.dropPhases(1);
			admitAll(w, 0, [fulfil(0n, 3), add(2n, 5, recordOf(5, 16))]);
			await w.drain();
			expect(htlcsOf(w, 0)).to.deep.equal([
				'local/0 4c:7+4d:2 1024',
				'local/1 4c:3 none',
				'peer/1 4c:7+4d:2 none',
				'local/2 4c:3 16'
			]);
			const pending = channelViewOf(w.store(0), w.id);
			expect([pending.nextLocalHtlcId, pending.outbox]).to.deep.equal([3n, 2]);
			// The fulfil commits while side 0's host refuses its outcome.
			w.outcomesDown[0] = true;
			w.deliverAll();
			await w.reconnect();
			expect(w.queued(0)).to.deep.equal([]);
			const told = channelViewOf(w.store(0), w.id);
			expect([told.outbox, told.outcomes]).to.deep.equal([0, 1]);
			// A round delivery and a never-offered delivery, each unacked.
			w.roundsDown[0] = true;
			admitAll(w, 1, [add(2n, 6)]);
			await w.drain();
			admitAll(w, 0, [add(3n, 7, undefined, { cltvExpiry: 600_926 })]);
			w.away[0] = true;
			w.throwNext(0);
			w.tips[0] = 600_903;
			w.block(0);
			await w.drain();
			expect(w.closes(0).map((c) => c.cause)).to.deep.equal(['expiry']);
			const owed = channelViewOf(w.store(0), w.id);
			expect([owed.undelivered, owed.outcomes, owed.outbox]).to.deep.equal([
				2, 1, 0
			]);
		});
	});

	it("V3 (5). roundInProgress: false when idle; true with this side's unacked record at the next height, the peer's standing version 2 record, an intent stage, and this side's refused record; false once the head passes", async () => {
		await withPaymentsSwitch(async () => {
			let refusing = false;
			w = await outboxWorld({
				payments: [true, true],
				hosts: (i) =>
					paymentsHost(
						i,
						i === 1
							? {
									refuse: (): string | undefined =>
										refusing ? 'No units' : undefined
							  }
							: {}
					)
			});
			const rip = (i: number): boolean =>
				channelViewOf(w!.store(i), w!.id).roundInProgress;
			expect([rip(0), rip(1)]).to.deep.equal([false, false]);
			// The origin's record with no ack, and the receiver's standing one.
			w.dropPhases(1);
			admitAll(w, 0, [add(0n, 1)]);
			await w.drain();
			expect(w.records(0, 'asset-update-peer', 1)).to.have.length(1);
			expect(w.stages(1, 1)).to.deep.equal([]);
			expect([rip(0), rip(1)]).to.deep.equal([true, true]);
			// An intent stage.
			w.dropPhases(1, PHASE.exit, PHASE.final);
			await w.reconnect();
			expect(w.stages(0, 1)).to.include('intent-v2');
			expect([rip(0), rip(1)]).to.deep.equal([true, true]);
			w.deliverAll();
			await w.reconnect();
			expect(w.headText(0)).to.equal('next=2 inProgress=false');
			expect([rip(0), rip(1)]).to.deep.equal([false, false]);
			// This side's refused record at the next height.
			refusing = true;
			admitAll(w, 0, [add(1n, 2)]);
			await w.drain();
			expect(w.records(0, 'asset-update-refused', 2)).to.have.length(1);
			expect(w.headText(0)).to.equal('next=2 inProgress=false');
			expect(rip(0)).to.equal(true);
			refusing = false;
			admitAll(w, 0, [add(1n, 3)]);
			await w.drain();
			expect(w.headText(0)).to.equal('next=3 inProgress=false');
			expect([rip(0), rip(1)]).to.deep.equal([false, false]);
		});
	});

	it("K1 (5). a peer frame that fails its checks after this side's offer marks roundStuck; the mark clears once the round writes its next stage, before the head passes; a second fault after progress marks it again; a host fault after the offer stays marked across a replay until the head passes", async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			// The round stalls after side 0's offer: side 1 sends nothing past its ack.
			w.dropPhases(1, PHASE.authorization, PHASE.exit, PHASE.final);
			admitAll(w, 0, [add(0n, 1)]);
			await w.drain();
			expect(w.stages(0, 1)).to.include('offer');
			const stray = (): void => {
				const attempt = Buffer.from(w!.remembered(0, 1)!.entry.attempt, 'hex');
				const h = Buffer.alloc(8);
				h.writeBigUInt64BE(1n);
				const frame = Buffer.alloc(74);
				frame[0] = 1;
				frame[1] = PHASE.layout_ack;
				attempt.copy(frame, 2);
				Buffer.alloc(32, 0x42).copy(frame, 34);
				w!.inject(1, Buffer.concat([Buffer.from(w!.id, 'hex'), h, frame]));
			};
			stray();
			await w.drain();
			expect(w.errors[0]).to.include(
				'Error: Unmatched asset update acknowledgement'
			);
			expect(w.stuck(0)).to.equal(1n);
			// Progress at the height: side 1's offer arrives, side 0 writes its
			// next stage, and the round still has not committed.
			const before = w.stages(0, 1).length;
			w.dropPhases(1, PHASE.exit, PHASE.final);
			await w.reconnect();
			expect(w.stages(0, 1).length).to.be.above(before);
			expect(w.headText(0)).to.equal('next=1 inProgress=true');
			expect(w.stuck(0)).to.equal(undefined);
			// A second fault after progress marks the height again.
			stray();
			await w.drain();
			expect(w.stuck(0)).to.equal(1n);
			w.deliverAll();
			await w.reconnect();
			expect(w.headText(0)).to.equal('next=2 inProgress=false');
			expect(w.stuck(0)).to.equal(undefined);
			w.close();
			// 3a L4's fault: the host's, after the offer, replayed unchanged.
			w = await outboxWorld({ payments: [true, true] });
			const host = w.hosts[1];
			const sign = host.signAssetUpdateViews.bind(host);
			let faulty = true;
			host.signAssetUpdateViews = async (round): Promise<Buffer> => {
				if (faulty) throw new Error('The host fault');
				return sign(round);
			};
			admitAll(w, 0, [add(0n, 2)]);
			await w.drain();
			expect(w.stuck(1)).to.equal(1n);
			await w.reconnect();
			expect(w.stuck(1)).to.equal(1n);
			faulty = false;
			await w.reconnect();
			expect(w.headText(1)).to.equal('next=2 inProgress=false');
			expect(w.stuck(1)).to.equal(undefined);
		});
	});

	it("U1 (5). the host's outcomes carry the removed HTLC's allocations in both directions, and no state", async () => {
		await withPaymentsSwitch(async () => {
			const p = await conversionPair(s, 'asset', {
				generations: [5, 5],
				payments: true
			});
			declare(p);
			const O = p.opener,
				A = (1 - O) as 0 | 1;
			const told: Record<string, unknown>[][] = [[], []];
			for (const i of [0, 1] as const)
				(
					p.managers[i] as unknown as {
						config: { auxiliaryChannels: Record<string, unknown> };
					}
				).config.auxiliaryChannels.onHtlcResolved = (
					c: Record<string, unknown>
				): void => {
					told[i].push(c);
				};
			const tip = PAIR_HEIGHT + 400;
			const id = nextIdOf(p.stores[A], p.id);
			expect(
				profileAdd(p.managers[A], p.channelId, id, 1, {
					cltvExpiry: tip,
					allocations: TWO
				})
			).to.deep.equal(ok);
			await settleLong(p);
			expect(
				p.managers[O].fulfillHtlc(p.channelId, id, preimageOf(1))
			).to.deep.equal(ok);
			await settleLong(p);
			const text = (c: Record<string, unknown>): string =>
				`${String(c.outcome)} ${String(c.direction)} ${String(
					c.htlcId
				)} ${String(c.auxiliaryAmount)} ${json(c.allocations)} ${hex8(
					c.paymentHash as Buffer
				)} ${'state' in c ? 'state' : 'no state'} ${String(c.peerPubkey).slice(
					0,
					8
				)}`;
			expect(told[A].map(text)).to.deep.equal([
				`fulfilled OFFERED ${id} 9 ${json(TWO)} ${hex8(
					hashOf(1)
				)} no state ${p.nodeIds[O].slice(0, 8)}`
			]);
			expect(told[O].map(text)).to.deep.equal([
				`fulfilled RECEIVED ${id} 9 ${json(TWO)} ${hex8(
					hashOf(1)
				)} no state ${p.nodeIds[A].slice(0, 8)}`
			]);
		});
	});
});
