/**
 * #2187 Step 4a, contract section 17 with v1.1: sends of one HTLC from a
 * LightningNode over an asset channel of the private splice profile, the
 * peer's manager standing in for the final hop
 * (helpers/asset-payments-node.ts), and the node's info and listing of
 * such a channel.
 *
 * - G1 guard (green at base; control: S1): with the switch off, both hosts
 *   declaring the version, the profile id has no info and no alias in its
 *   row, and a send in today's overlay form throws
 *   ASSET_PAYMENT_CHANNEL_MISMATCH with nothing recorded; neither reads the
 *   asset journal.
 * - V4 (5, 6): getAuxiliaryChannelInfo answers for the profile. The
 *   overlay's half (guard, green at base; control: the profile's half) and
 *   U1's overlay half (guard; control: U1) share the overlay pair, where S2
 *   also checks N2.
 * - V5 (5): the listing row carries the local alias.
 * - S1 (5 from the opener, 6 from the acceptor), S2, S3, S4, S4b and S5.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import {
	ASSET,
	hashOf,
	preimageOf,
	recordOf,
	withPaymentsSwitch,
	withPaymentsSwitchOff
} from './helpers/asset-payments-round';
import { nextIdOf, outboxOf } from './helpers/asset-payments-outbox';
import { receivedHtlcOf } from './helpers/asset-payments-delivery';
import {
	attempt,
	internals,
	outgoingText,
	paymentText,
	profileNodeWorld,
	sendProfile,
	type IProfileInfo,
	type IProfileNodeWorld
} from './helpers/asset-payments-node';
import {
	assetHost,
	connectHosts,
	openAssetChannel,
	payAssetUnits,
	turns,
	withAssetOpens,
	type IAssetHost
} from './helpers/auxiliary-nodes';
import type { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import type { IPaymentInfo } from '../../src/lightning/node/types';

const N1 =
	'An asset payment over a channel of the private splice profile carries allocations, at most a 1,024-byte host record and a bitcoin amount above zero, and no custom records';
const N2 =
	'An asset payment carries allocations and a host record only over a channel of the private splice profile';
const MISMATCH =
	"ASSET_PAYMENT_CHANNEL_MISMATCH The asset payment's channel is not an asset channel to the route's first hop";
const ID_LINKED =
	'ASSET_HTLC_NOT_ADMITTED The outgoing HTLC id is still linked; nothing was offered';
const T1 = 'Asset HTLC parameters cannot be admitted';
const T2 = 'Asset HTLC adds need the payments pair with the peer';
const ASSET_B = '4d'.repeat(32);
const TWO = [
	{ assetId: ASSET, units: 7n },
	{ assetId: ASSET_B, units: 2n }
];
const json = (v: unknown): string =>
	JSON.stringify(v, (_k, x) =>
		typeof x === 'bigint'
			? String(x)
			: x && x.type === 'Buffer'
			? 'buf:' + Buffer.from(x.data).toString('hex').slice(0, 8)
			: x
	);

/** Journal records of `kind` on a store. */
const recordsOf = (store: SqliteStorage, id: string, kind: string): number =>
	store
		.readAssetSpliceJournal<{ kind: string }>(id)
		.records.filter((r) => r.kind === kind).length;
/** Count the store's asset journal reads while `f` runs. */
function journalReads(store: SqliteStorage, f: () => void): number {
	const s = store as unknown as { readAssetSpliceJournal: unknown };
	const own = Object.prototype.hasOwnProperty.call(s, 'readAssetSpliceJournal');
	const before = s.readAssetSpliceJournal;
	const read = (before as (...a: unknown[]) => unknown).bind(store);
	let n = 0;
	s.readAssetSpliceJournal = (...a: unknown[]): unknown => {
		n++;
		return read(...a);
	};
	try {
		f();
	} finally {
		if (own) s.readAssetSpliceJournal = before;
		else delete (s as Record<string, unknown>).readAssetSpliceJournal;
	}
	return n;
}
/** The node's payment events of hash `n`, as "<event> <status>". */
function paymentEvents(w: IProfileNodeWorld, n: number): string[] {
	const into: string[] = [];
	for (const e of ['payment:sent', 'payment:failed'])
		w.node.on(
			e as never,
			((x: IPaymentInfo) => {
				if (x.paymentHash.equals(hashOf(n))) into.push(e + ' ' + x.status);
			}) as never
		);
	return into;
}
/** The node's host outcome contexts as text. */
const outcomeTexts = (w: IProfileNodeWorld): string[] =>
	w.outcomes.map(
		(o) =>
			`${String(o.outcome)} ${String(o.htlcId)} ${String(
				o.auxiliaryAmount
			)} ${json(o.allocations)} ${'state' in o ? 'state' : 'no state'}`
	);
const payment = (w: IProfileNodeWorld, n: number): IPaymentInfo | undefined =>
	internals(w.node).payments.get(hashOf(n).toString('hex'));

describe('Routed asset payments: sends of one HTLC from a node (#2187 Step 4a, section 17, G1 guard, V4, V5, S1 to S5 and S4b)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-send-');
	afterEach(() => s.release());

	it('G1 guard (green at base; control: S1). with the switch off the profile id has no info and no alias, and a send in the overlay form throws ASSET_PAYMENT_CHANNEL_MISMATCH with nothing recorded; neither reads the asset journal', async () => {
		// #2187 Step 6d (4.3): the switch is on by default, so the guard
		// builds its world with the switch off itself, as at the base.
		await withPaymentsSwitchOff(async () => {
			const w = await profileNodeWorld(s, { generation: 5 });
			const store = w.store(w.N);
			let info: unknown = 'unset';
			let answer = '';
			const reads = journalReads(store, () => {
				info = w.node.getAuxiliaryChannelInfo(w.p.channelId);
				answer = attempt(() =>
					w.node.sendPaymentToRoute(
						{
							hops: [
								{
									pubkey: Buffer.from(w.p.nodeIds[w.P], 'hex'),
									shortChannelId: Buffer.alloc(8, 1),
									amountToForwardMsat: 5_000n,
									outgoingCltvValue: 144
								}
							]
						},
						hashOf(1),
						144,
						Buffer.alloc(32, 2),
						undefined,
						undefined,
						undefined,
						undefined,
						{
							assetPayment: {
								channelId: w.p.channelId,
								wireAmountMsat: 1_000_000n,
								customRecords: new Map([[65536n, Buffer.alloc(8, 1)]])
							}
						}
					)
				);
			});
			expect(info).to.equal(undefined);
			expect(answer).to.equal(MISMATCH);
			expect(reads).to.equal(0);
			expect(payment(w, 1)).to.equal(undefined);
			expect(paymentText(w, 1)).to.equal('undefined mapped=[]');
			const row = w.node
				.listChannels()
				.find((c) => c.channelId.equals(w.p.channelId))!;
			expect(row.shortChannelId).to.equal(undefined);
			w.close();
		});
	});

	it('V4 (5) and V5. the node reports the profile in its info and its listing row carries the local alias', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodeWorld(s, { generation: 5 });
			const info = w.node.getAuxiliaryChannelInfo(
				w.p.channelId
			) as unknown as IProfileInfo;
			const terms = w.store(w.N).loadFinalDaemonOpening(w.p.id)!.session.terms;
			const alias = w.manager.finalAliases(w.p.channelId)[0].local!;
			const row = w.node
				.listChannels()
				.find((c) => c.channelId.equals(w.p.channelId))!;
			expect(Object.keys(info).sort()).to.deep.equal([
				'channelData',
				'channelId',
				'dustLimitSatoshis',
				'htlcs',
				'kind',
				'localBalanceMsat',
				'nextLocalHtlcId',
				'peerPubkey',
				'remoteBalanceMsat',
				'shortChannelId',
				'state',
				'temporaryChannelId'
			]);
			expect(info.kind).to.equal('profile');
			expect(info.channelId.equals(w.p.channelId)).to.equal(true);
			expect(info.temporaryChannelId.equals(w.p.channelId)).to.equal(true);
			expect(info.peerPubkey).to.equal(w.p.nodeIds[w.P]);
			expect(info.state).to.equal('NORMAL');
			expect(info.channelData.length).to.equal(0);
			expect(info.nextLocalHtlcId).to.equal(0n);
			expect(info.dustLimitSatoshis).to.equal(
				BigInt(
					Math.max(terms.localDustLimitSatoshis, terms.remoteDustLimitSatoshis)
				)
			);
			expect([info.localBalanceMsat, info.remoteBalanceMsat]).to.deep.equal([
				row.localBalanceMsat,
				row.remoteBalanceMsat
			]);
			expect(info.shortChannelId!.equals(alias)).to.equal(true);
			expect(info.htlcs).to.deep.equal([]);
			// V5: the row's alias, and still no bitcoin route over it.
			const flags = row as unknown as {
				auxiliary?: boolean;
				htlcUsable?: boolean;
			};
			expect(row.shortChannelId).to.equal(alias.toString('hex'));
			expect([flags.auxiliary, flags.htlcUsable]).to.deep.equal([true, false]);
			// The info's HTLCs: a pending add, then committed, with its
			// allocations and record (section 2).
			w.p.link.hold((m) => m.from === w.P);
			expect(
				attempt(() =>
					sendProfile(w, 1, { allocations: TWO, hostRecord: recordOf(1, 40) })
				)
			).to.equal('returned PENDING');
			await w.settle();
			const pending = w.node.getAuxiliaryChannelInfo(
				w.p.channelId
			) as unknown as IProfileInfo;
			expect(json(pending.htlcs)).to.equal(
				json([
					{
						htlcId: 0n,
						direction: 'offered',
						paymentHash: hashOf(1),
						wireAmountMsat: 1_000_000n,
						cltvExpiry: w.tip() + 144,
						auxiliaryAmount: 9n,
						customRecords: new Map(),
						allocations: TWO,
						hostRecord: recordOf(1, 40)
					}
				])
			);
			expect([pending.nextLocalHtlcId, pending.outbox]).to.deep.equal([1n, 1]);
			w.p.link.clearRules();
			w.p.link.release();
			await w.settle();
			const committed = w.node.getAuxiliaryChannelInfo(
				w.p.channelId
			) as unknown as IProfileInfo;
			expect(json(committed.htlcs)).to.equal(json(pending.htlcs));
			expect(committed.outbox).to.equal(undefined);
			expect(committed.htlcs[0].customRecords).to.be.instanceOf(Map);
			w.close();
		});
	});

	for (const [gen, side] of [
		[5, 'opener'],
		[6, 'acceptor']
	] as const)
		it(`S1 (${gen}, from the ${side})${
			gen === 6 ? ' and V4 (6)' : ''
		}. a send with allocations and a 100-byte record commits after its record and mapping, carries the onion, allocations, record and id, and completes on the peer's fulfil with its outcome`, async () => {
			await withPaymentsSwitch(async () => {
				const w = await profileNodeWorld(s, { generation: gen, side });
				if (gen === 6)
					expect(
						(w.node.getAuxiliaryChannelInfo(w.p.channelId) as { kind?: string })
							.kind
					).to.equal('profile');
				const store = w.store(w.N);
				const events = paymentEvents(w, 1);
				const id = nextIdOf(store, w.p.id);
				// The record and mapping are on disk before the outbox add.
				const seen: string[] = [];
				const st = store as unknown as {
					appendAssetSpliceEvent(...a: unknown[]): unknown;
				};
				const append = st.appendAssetSpliceEvent.bind(store);
				st.appendAssetSpliceEvent = (...a: unknown[]): unknown => {
					const e = a[2] as { kind?: string };
					if (e?.kind === 'asset-update-outbox')
						seen.push(
							`record ${String(
								store.loadPayment(hashOf(1).toString('hex'))?.status
							)} mapping ${store
								.loadAllHtlcPaymentMappings()
								.some((x) => x.paymentHashHex === hashOf(1).toString('hex'))}`
						);
					return append(...a);
				};
				const sent = sendProfile(w, 1, {
					allocations: TWO,
					hostRecord: recordOf(1, 100)
				});
				delete (st as Record<string, unknown>).appendAssetSpliceEvent;
				expect(sent.status).to.equal('PENDING');
				expect(seen).to.deep.equal(['record PENDING mapping true']);
				const add = outboxOf(store, w.p.id).entries.at(-1)!.change;
				expect(add.kind).to.equal('add');
				if (add.kind !== 'add') return;
				expect(add.htlc.id).to.equal(id);
				expect(json(add.htlc.allocations)).to.equal(json(TWO));
				expect(add.hostRecord!.equals(recordOf(1, 100))).to.equal(true);
				expect(add.onion!.length).to.equal(1366);
				await w.settle();
				const received = receivedHtlcOf(w.store(w.P), w.p.id, id)!;
				expect(received.onion!.equals(add.onion!)).to.equal(true);
				expect(received.hostRecord!.equals(recordOf(1, 100))).to.equal(true);
				expect(json(received.allocations)).to.equal(json(TWO));
				expect(paymentText(w, 1)).to.equal(`PENDING mapped=[offered-${id}]`);
				expect(
					w.peer.fulfillHtlc(w.p.channelId, id, preimageOf(1))
				).to.deep.equal({ ok: true, actions: [] });
				await w.settle();
				expect(paymentText(w, 1)).to.equal('COMPLETED mapped=[]');
				expect(events).to.deep.equal(['payment:sent COMPLETED']);
				expect(
					internals(w.node).preimages.get(hashOf(1).toString('hex'))
				).to.deep.equal(preimageOf(1));
				expect(outcomeTexts(w)).to.deep.equal([
					`fulfilled ${id} 9 ${json(TWO)} no state`
				]);
				w.close();
			});
		});

	it('S2. each malformed profile form answers N1 with nothing recorded or written', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodeWorld(s, { generation: 5 });
			const store = w.store(w.N);
			const writes = recordsOf(store, w.p.id, 'asset-update-outbox');
			const many = Array.from({ length: 484 }, (_, k) => ({
				assetId: k.toString(16).padStart(64, '0'),
				units: 1n
			}));
			const forms: [string, Parameters<typeof sendProfile>[2]][] = [
				['no allocations', { allocations: undefined }],
				['empty allocations', { allocations: [] }],
				['484 allocations', { allocations: many }],
				[
					'a duplicate asset id',
					{
						allocations: [
							{ assetId: ASSET, units: 1n },
							{ assetId: ASSET, units: 2n }
						]
					}
				],
				[
					'an upper-case asset id',
					{ allocations: [{ assetId: 'AB'.repeat(32), units: 1n }] }
				],
				[
					'a short asset id',
					{ allocations: [{ assetId: 'ab'.repeat(31), units: 1n }] }
				],
				['units 0', { allocations: [{ assetId: ASSET, units: 0n }] }],
				['units 2^64', { allocations: [{ assetId: ASSET, units: 2n ** 64n }] }],
				['units a number', { allocations: [{ assetId: ASSET, units: 1 }] }],
				['a 1,025-byte record', { hostRecord: Buffer.alloc(1025, 1) }],
				['a record not a Buffer', { hostRecord: 'aa' }],
				[
					'custom records',
					{ customRecords: new Map([[65536n, Buffer.alloc(8)]]) }
				],
				['custom records not a map', { customRecords: [] }],
				['a zero carrier', { wireAmountMsat: 0n }],
				['a carrier over 2^64 - 1', { wireAmountMsat: 2n ** 64n }]
			];
			for (const [what, o] of forms)
				expect(
					attempt(() => sendProfile(w, 2, o)),
					what
				).to.equal('ASSET_PAYMENT_INVALID ' + N1);
			// At the bounds: 483 issuances and a 1,024-byte record pass the form.
			w.cut();
			expect(
				attempt(() =>
					sendProfile(w, 3, {
						allocations: many.slice(0, 483),
						hostRecord: Buffer.alloc(1024, 1),
						wireAmountMsat: 2n ** 64n - 1n,
						customRecords: undefined
					})
				)
			).to.equal('returned FAILED');
			expect(payment(w, 3)!.failureReason).to.equal(T2);
			expect(payment(w, 2)).to.equal(undefined);
			expect(paymentText(w, 2)).to.equal('undefined mapped=[]');
			expect(recordsOf(store, w.p.id, 'asset-update-outbox')).to.equal(writes);
			w.close();
		});
	});

	it('S3. refused before anything is recorded: maxHtlcs counting pending adds, outcomes over 1,000, another first hop, a stale expectedHtlcId and a mapping at the next id', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodeWorld(s, {
				generation: 5,
				auxiliary: { maxHtlcs: 2 }
			});
			const store = w.store(w.N);
			w.p.link.hold((m) => m.from === w.P);
			expect(attempt(() => sendProfile(w, 1))).to.equal('returned PENDING');
			expect(attempt(() => sendProfile(w, 2))).to.equal('returned PENDING');
			await w.settle();
			expect(outboxOf(store, w.p.id).adds).to.have.length(2);
			const writes = recordsOf(store, w.p.id, 'asset-update-outbox');
			const nothing = (n: number): void => {
				expect(payment(w, n)).to.equal(undefined);
				expect(recordsOf(store, w.p.id, 'asset-update-outbox')).to.equal(
					writes
				);
			};
			expect(attempt(() => sendProfile(w, 3))).to.equal(
				'ASSET_HTLC_LIMIT_REACHED This node has 2 asset HTLCs of its own open on the channel and offers no more than 2 at once: the payment can be sent once one of them has ended'
			);
			nothing(3);
			w.p.link.clearRules();
			w.p.link.release();
			await w.settle();
			// The bound counts committed ones too.
			expect(outboxOf(store, w.p.id).adds).to.have.length(0);
			expect(attempt(() => sendProfile(w, 3))).to.match(
				/^ASSET_HTLC_LIMIT_REACHED This node has 2 /
			);
			nothing(3);
			const peer = w.peer;
			peer.fulfillHtlc(w.p.channelId, 0n, preimageOf(1));
			peer.fulfillHtlc(w.p.channelId, 1n, preimageOf(2));
			await w.settle();
			expect([paymentText(w, 1), paymentText(w, 2)]).to.deep.equal([
				'COMPLETED mapped=[]',
				'COMPLETED mapped=[]'
			]);
			const m = w.manager as unknown as {
				assetPaymentsChannelInfo(id: Buffer): IProfileInfo | undefined;
			};
			const info = m.assetPaymentsChannelInfo.bind(m);
			m.assetPaymentsChannelInfo = (id: Buffer): IProfileInfo | undefined => ({
				...info(id)!,
				undeliveredOutcomes: 1001
			});
			expect(attempt(() => sendProfile(w, 3))).to.equal(
				'ASSET_OUTCOMES_UNDELIVERED The channel holds 1001 outcomes of asset HTLCs that its host has not taken (onHtlcResolved), and offers no further asset HTLC until it has'
			);
			delete (m as unknown as Record<string, unknown>).assetPaymentsChannelInfo;
			nothing(3);
			expect(
				attempt(() => sendProfile(w, 3, { firstHop: '02' + 'ab'.repeat(32) }))
			).to.equal(MISMATCH);
			nothing(3);
			expect(attempt(() => sendProfile(w, 3, { expectedHtlcId: 7n }))).to.equal(
				"ASSET_PAYMENT_CIRCUIT_CHANGED The asset payment was prepared for HTLC 7 and the channel's next is 2"
			);
			nothing(3);
			const key = `${w.p.id}:offered-2`;
			internals(w.node).htlcPaymentMap.set(key, 'ab'.repeat(32));
			expect(attempt(() => sendProfile(w, 3))).to.equal(ID_LINKED);
			internals(w.node).htlcPaymentMap.delete(key);
			nothing(3);
			expect(attempt(() => sendProfile(w, 3))).to.equal('returned PENDING');
			w.close();
		});
	});

	it('S4 and S4b. refused at admission after the record (the peer away, an expiry within 24 blocks, a 353 sat carrier, and an add that throws): FAILED, the part out of the record, the mapping gone and payment:failed, with no outbox record; the next send takes the same id', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodeWorld(s, { generation: 5 });
			const store = w.store(w.N);
			const refused = async (
				n: number,
				o: Parameters<typeof sendProfile>[2],
				text: string
			): Promise<void> => {
				const events = paymentEvents(w, n);
				const writes = recordsOf(store, w.p.id, 'asset-update-outbox');
				expect(attempt(() => sendProfile(w, n, o))).to.equal('returned FAILED');
				const pay = payment(w, n)!;
				expect(pay.failureReason).to.equal(text);
				expect(pay.metadata!._auxiliaryAdmissionRejected).to.equal('true');
				expect(pay.metadata!._auxiliaryPartAmounts).to.equal(undefined);
				expect(paymentText(w, n)).to.equal('FAILED mapped=[]');
				expect(events).to.deep.equal(['payment:failed FAILED']);
				expect(recordsOf(store, w.p.id, 'asset-update-outbox')).to.equal(
					writes
				);
				expect(nextIdOf(store, w.p.id)).to.equal(0n);
			};
			w.cut();
			await refused(1, {}, T2);
			await w.reconnect();
			await refused(2, { cltvDelta: 24 }, T1);
			await refused(3, { wireAmountMsat: 353_000n }, T1);
			// S4b: the store throws once at the add, after the record.
			const fo = store as unknown as {
				loadFinalDaemonOpening(id: string): unknown;
			};
			const load = fo.loadFinalDaemonOpening.bind(store);
			const m = w.manager as unknown as {
				addHtlc(...a: unknown[]): unknown;
			};
			const add = m.addHtlc.bind(w.manager);
			m.addHtlc = (...a: unknown[]): unknown => {
				let once = true;
				fo.loadFinalDaemonOpening = (id: string): unknown => {
					if (once) {
						once = false;
						throw new Error('disk I/O error (test)');
					}
					return load(id);
				};
				try {
					return add(...a);
				} finally {
					delete (fo as unknown as Record<string, unknown>)
						.loadFinalDaemonOpening;
				}
			};
			await refused(4, {}, 'disk I/O error (test)');
			delete (m as unknown as Record<string, unknown>).addHtlc;
			// The next send takes the same id.
			expect(attempt(() => sendProfile(w, 5))).to.equal('returned PENDING');
			expect(paymentText(w, 5)).to.equal('PENDING mapped=[offered-0]');
			await w.settle();
			expect(outgoingText(w, 5)).to.equal('offered/false');
			w.close();
		});
	});

	it('S5. the peer fails and fails malformed: FAILED, the mapping gone, and the outcome failed with the allocations', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodeWorld(s, { generation: 5 });
			const store = w.store(w.N);
			const failed = paymentEvents(w, 1);
			const malformed = paymentEvents(w, 2);
			expect(attempt(() => sendProfile(w, 1, { allocations: TWO }))).to.equal(
				'returned PENDING'
			);
			expect(attempt(() => sendProfile(w, 2))).to.equal('returned PENDING');
			await w.settle();
			expect(nextIdOf(store, w.p.id)).to.equal(2n);
			expect(
				w.peer.failHtlc(w.p.channelId, 0n, Buffer.alloc(292, 7))
			).to.deep.equal({
				ok: true,
				actions: []
			});
			expect(
				w.peer.failMalformedHtlc(
					w.p.channelId,
					1n,
					Buffer.alloc(32, 0x44),
					0x8000 | 4
				)
			).to.deep.equal({ ok: true, actions: [] });
			await w.settle();
			expect([paymentText(w, 1), paymentText(w, 2)]).to.deep.equal([
				'FAILED mapped=[]',
				'FAILED mapped=[]'
			]);
			expect(failed).to.deep.equal(['payment:failed FAILED']);
			expect(malformed).to.deep.equal(['payment:failed FAILED']);
			expect(outcomeTexts(w)).to.deep.equal([
				`failed 0 9 ${json(TWO)} no state`,
				`failed 1 7 ${json([{ assetId: ASSET, units: 7n }])} no state`
			]);
			expect(outgoingText(w, 1)).to.equal('');
			w.close();
		});
	});

	/** An overlay asset channel between two memory nodes, Alice's host recording its outcomes. */
	async function overlayPair(tag: string): Promise<{
		alice: IAssetHost;
		bob: IAssetHost;
		channelId: Buffer;
		outcomes: Record<string, unknown>[];
	}> {
		const outcomes: Record<string, unknown>[] = [];
		const alice = assetHost(tag, 1, {
			onHtlcResolved: (c) => {
				outcomes.push(c as unknown as Record<string, unknown>);
			}
		});
		const bob = assetHost(tag, 2, {
			valueIncomingHtlc: (c: { auxiliaryAmount?: bigint }) =>
				(c.auxiliaryAmount ?? 0n) * 1000n
		});
		s.closing(() => {
			for (const h of [alice, bob]) h.node.destroy();
		});
		connectHosts(alice, bob);
		const channelId = await openAssetChannel(alice, bob, {
			tag,
			openerUnits: 9000n,
			acceptorUnits: 1000n
		});
		return { alice, bob, channelId, outcomes };
	}

	it('V4 and U1, the overlay halves (guards, green at base; controls: V4 and U1 on the profile). the overlay info gains no key, and its outcomes carry no allocations', async () => {
		await withPaymentsSwitch(async () => {
			const { alice, bob, channelId, outcomes } =
				await overlayPair('aux-4a-overlay-1');
			const info = alice.node.getAuxiliaryChannelInfo(channelId)!;
			expect(Object.keys(info).sort()).to.deep.equal([
				'channelData',
				'channelId',
				'dustLimitSatoshis',
				'htlcs',
				'localAssetBalance',
				'localBalanceMsat',
				'nextLocalHtlcId',
				'peerPubkey',
				'remoteAssetBalance',
				'remoteBalanceMsat',
				'shortChannelId',
				'state',
				'temporaryChannelId'
			]);
			expect([info.localAssetBalance, info.remoteAssetBalance]).to.deep.equal([
				9000n,
				1000n
			]);
			const invoice = bob.node.createInvoice({
				amountMsat: 5_000_000n,
				description: 'overlay'
			});
			payAssetUnits(alice, bob, channelId, invoice, 5_000_000n, 5000n);
			await turns(200);
			expect(alice.node.getPayment(invoice.paymentHash)!.status).to.equal(
				'COMPLETED'
			);
			expect(outcomes).to.have.length(1);
			expect(outcomes[0]).to.not.have.property('allocations');
			expect(outcomes[0]).to.have.property('state');
		});
	});

	it('S2, the overlay half. allocations or a host record over an overlay channel answer N2, with nothing recorded', async () => {
		await withPaymentsSwitch(async () => {
			const { alice, bob, channelId } = await overlayPair('aux-4a-overlay-2');
			const send = (extra: Record<string, unknown>): string =>
				attempt(() =>
					alice.node.sendPaymentToRoute(
						{
							hops: [
								{
									pubkey: Buffer.from(bob.node.getNodeId(), 'hex'),
									shortChannelId: Buffer.alloc(8, 9),
									amountToForwardMsat: 5_000_000n,
									outgoingCltvValue: 40
								}
							]
						},
						hashOf(40),
						40,
						undefined,
						undefined,
						undefined,
						undefined,
						undefined,
						{
							assetPayment: {
								channelId,
								wireAmountMsat: 354_000n,
								customRecords: new Map([[65536n, Buffer.alloc(8, 1)]]),
								...extra
							}
						} as never
					)
				);
			// N2 comes before the overlay's own check (v1.1 NIT-1).
			expect(
				send({
					allocations: [{ assetId: ASSET, units: 1n }],
					customRecords: new Map()
				})
			).to.equal('ASSET_PAYMENT_INVALID ' + N2);
			expect(send({ hostRecord: Buffer.alloc(1) })).to.equal(
				'ASSET_PAYMENT_INVALID ' + N2
			);
			expect(alice.node.getPayment(hashOf(40))).to.equal(undefined);
			expect(
				alice.node.getAuxiliaryChannelInfo(channelId)!.htlcs
			).to.deep.equal([]);
		});
	});
});
