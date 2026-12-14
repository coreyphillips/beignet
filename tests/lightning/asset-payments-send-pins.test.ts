/**
 * #2187 Step 4a: pins for the survivors of the worker's mutation check of
 * the view, the info, the outcome stream and the sends over an asset
 * channel of the private splice profile (the worker's mutants-<head>.log
 * names each). Each case names the mutants it kills.
 *
 * Texts are literals.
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
	hashOf,
	v2Add,
	withPaymentsSwitch
} from './helpers/asset-payments-round';
import {
	nextIdOf,
	outboxWorld,
	profileAdd,
	requestExit,
	type IOutboxWorld
} from './helpers/asset-payments-outbox';
import {
	attempt,
	internals,
	outgoingText,
	paymentText,
	profileInfoOf,
	profileNodeWorld,
	recordByHand,
	sendProfile,
	type IProfileNodeWorld
} from './helpers/asset-payments-node';
import {
	assetHost,
	connectHosts,
	openAssetChannel,
	withAssetOpens
} from './helpers/auxiliary-nodes';
import type { IPaymentInfo } from '../../src/lightning/node/types';

const ID_LINKED =
	'ASSET_HTLC_NOT_ADMITTED The outgoing HTLC id is still linked; nothing was offered';
const NEVER_SENT =
	'The asset payment was recorded and never sent: its HTLC did not enter the channel';
const N3 = 'Could not record an asset payment part that was never offered';
const SECRET = Buffer.alloc(32, 9);
const h8 = (n: number): string => hashOf(n).toString('hex').slice(0, 8);
const payment = (w: IProfileNodeWorld, n: number): IPaymentInfo | undefined =>
	internals(w.node).payments.get(hashOf(n).toString('hex'));
function declare(p: IConversionPair): void {
	for (const h of p.dualFunding)
		(
			h as unknown as { assetSplicePaymentsVersion?: number }
		).assetSplicePaymentsVersion = 1;
}

describe('Routed asset payments: mutation pins of the view, the info and the sends (#2187 Step 4a)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-send-pins-');
	afterEach(() => s.release());
	let w: IOutboxWorld | undefined;
	afterEach(() => {
		w?.close();
		w = undefined;
	});

	it("kills UT17, UT18, CM10, CM16 and CM17: the info's state follows the row and the transport's refusal and hold, and it reports a round in progress and a stuck round", async () => {
		await withPaymentsSwitch(async () => {
			const p = await conversionPair(s, 'asset', {
				generations: [5, 5],
				payments: true
			});
			declare(p);
			const O = p.opener,
				A = (1 - O) as 0 | 1;
			const m = p.managers[O];
			const t = (m as unknown as { assetUpdates: Record<string, unknown> })
				.assetUpdates;
			expect(profileInfoOf(m, p.channelId)!.state).to.equal('NORMAL');
			const refusal = t.refusal,
				held = t.held;
			t.refusal = (): string => 'refused (test)';
			expect(profileInfoOf(m, p.channelId)!.state).to.equal('CHANNEL_READY');
			t.refusal = refusal;
			t.held = (): boolean => true;
			expect(profileInfoOf(m, p.channelId)!.state).to.equal('CHANNEL_READY');
			t.held = held;
			const info = m.finalOpeningInfo.bind(m);
			(m as unknown as Record<string, unknown>).finalOpeningInfo = (
				id?: Buffer
			): unknown => info(id).map((r) => ({ ...r, state: 'SPLICING' }));
			expect(profileInfoOf(m, p.channelId)!.state).to.equal('SPLICING');
			delete (m as unknown as Record<string, unknown>).finalOpeningInfo;
			expect(profileInfoOf(m, p.channelId)!.state).to.equal('NORMAL');
			// A round in progress, and a stuck mark at the next height.
			p.link.hold((x) => x.from === A);
			const id = nextIdOf(p.stores[O], p.id);
			expect(
				profileAdd(m, p.channelId, id, 1, { cltvExpiry: PAIR_HEIGHT + 400 })
			).to.deep.equal({ ok: true, actions: [] });
			await settleLong(p);
			const busy = profileInfoOf(m, p.channelId)!;
			expect([
				busy.roundInProgress,
				busy.outbox,
				busy.roundStuck
			]).to.deep.equal([true, 1, undefined]);
			const next = p.stores[O].assetSpliceUpdateHead(p.id).nextNumber;
			(t.stuck as Map<string, unknown>).set(p.id, { height: next, stages: 99 });
			expect(profileInfoOf(m, p.channelId)!.roundStuck).to.equal(true);
			p.link.clearRules();
			p.link.release();
			await settleLong(p);
			const done = profileInfoOf(m, p.channelId)!;
			expect([
				done.roundInProgress,
				done.outbox,
				done.roundStuck
			]).to.deep.equal([undefined, undefined, undefined]);
		});
	});

	it('kills UT15 and UT19: a stuck mark survives a history read that throws, and admission answers a predicate that throws as a refusal, with nothing written', async () => {
		await withPaymentsSwitch(async () => {
			w = await outboxWorld({ payments: [true, true] });
			w.dropPhases(1, PHASE.authorization, PHASE.exit, PHASE.final);
			const add = v2Add(0n, 1, undefined, { amountMsat: 1_000_000n });
			expect(w.admit(0, add, 0n)).to.deep.equal({ ok: true });
			await w.drain();
			expect(w.stages(0, 1)).to.include('offer');
			const attemptId = Buffer.from(w.remembered(0, 1)!.entry.attempt, 'hex');
			const h = Buffer.alloc(8);
			h.writeBigUInt64BE(1n);
			const frame = Buffer.alloc(74);
			frame[0] = 1;
			frame[1] = PHASE.layout_ack;
			attemptId.copy(frame, 2);
			Buffer.alloc(32, 0x42).copy(frame, 34);
			w.inject(1, Buffer.concat([Buffer.from(w.id, 'hex'), h, frame]));
			await w.drain();
			expect(w.stuck(0)).to.equal(1n);
			const store = w.store(0) as unknown as Record<string, unknown>;
			store.readAssetSpliceJournal = (): never => {
				throw new Error('disk I/O error (test)');
			};
			expect(w.stuck(0)).to.equal(1n);
			delete store.readAssetSpliceJournal;
			// The predicate throws at admission.
			const port = (
				w.sides[0] as unknown as { payments: Record<string, unknown> }
			).payments;
			const enabled = port.enabled;
			port.enabled = (): never => {
				throw new Error('disk I/O error (test)');
			};
			const records = w.outboxRecords(0);
			expect(
				w.admit(0, v2Add(1n, 2, undefined, { amountMsat: 1_000_000n }), 1n)
			).to.deep.equal({ ok: false, error: 'disk I/O error (test)' });
			port.enabled = enabled;
			expect(w.outboxRecords(0)).to.equal(records);
		});
	});

	it('kills CM05, LN16, LN17, LN25, OS05 and LN51: an observed close reads onchain-pending, units at 2^64 - 1 pass the form, a forward link holds an id, an id reused after a close takes its new record, and a part closed on a record already failed fails nothing again', async () => {
		await withPaymentsSwitch(async () => {
			const node = await profileNodeWorld(s, { generation: 5 });
			const wn = node;
			expect(attempt(() => sendProfile(wn, 1))).to.equal('returned PENDING');
			await wn.settle();
			expect(outgoingText(wn, 1)).to.equal('offered/false');
			const closes = (
				wn.manager as unknown as { finalObservedClose: Map<string, unknown> }
			).finalObservedClose;
			closes.set(wn.p.id, { txid: 'ab'.repeat(32), state: 'FORCE_CLOSED' });
			expect(outgoingText(wn, 1)).to.equal('onchain-pending/false');
			closes.delete(wn.p.id);
			// A forward's link at the next id holds it.
			const links = (
				wn.node as unknown as {
					forwardedHtlcs: Map<
						string,
						{ inChannelId: Buffer; inHtlcId: bigint }
					>;
				}
			).forwardedHtlcs;
			const key = `${wn.p.id}:offered-1`;
			links.set(key, { inChannelId: Buffer.alloc(32, 3), inHtlcId: 0n });
			expect(attempt(() => sendProfile(wn, 2))).to.equal(ID_LINKED);
			expect(payment(wn, 2)).to.equal(undefined);
			links.delete(key);
			// Units at the bound pass the form; the link down refuses at admission.
			wn.cut();
			expect(
				attempt(() =>
					sendProfile(wn, 3, {
						allocations: [{ assetId: ASSET, units: 2n ** 64n - 1n }]
					})
				)
			).to.equal('returned FAILED');
			expect(payment(wn, 3)!.failureReason).to.equal(
				'Asset HTLC adds need the payments pair with the peer'
			);
			await wn.reconnect();
			// OS05: an id reused after a close takes its new add's record.
			expect(
				attempt(() =>
					sendProfile(wn, 5, {
						cltvDelta: 26,
						hostRecord: Buffer.alloc(8, 0x51)
					})
				)
			).to.equal('returned PENDING');
			wn.cut();
			await wn.block();
			await wn.block();
			expect(paymentText(wn, 5)).to.equal('FAILED mapped=[]');
			await wn.reconnect();
			// The same payment again, at the same id, with another record.
			expect(
				attempt(() => sendProfile(wn, 5, { hostRecord: Buffer.alloc(8, 0x52) }))
			).to.equal('returned PENDING');
			await wn.settle();
			const reused = (
				wn.node.getAuxiliaryChannelInfo(wn.p.channelId)!.htlcs as {
					htlcId: bigint;
					hostRecord?: Buffer;
				}[]
			).map((x) => `${x.htlcId} ${x.hostRecord?.toString('hex')}`);
			expect(reused).to.deep.equal(['0 undefined', `1 ${'52'.repeat(8)}`]);
			// A part admitted, its record failed by a wall clock, then closed.
			expect(attempt(() => sendProfile(wn, 4))).to.equal('returned PENDING');
			wn.cut();
			const pay = payment(wn, 4)!;
			pay.status = 'FAILED' as IPaymentInfo['status'];
			pay.failureReason = 'timed out (test)';
			requestExit(wn.store(wn.N), wn.p.id);
			await wn.block();
			expect(paymentText(wn, 4)).to.equal('FAILED mapped=[]');
			expect(payment(wn, 4)!.failureReason).to.equal('timed out (test)');
			expect(wn.paymentLog.filter((e) => e.includes(h8(4)))).to.deep.equal([]);
			wn.close();
		});
	});

	it("kills CM07: a peer HTLC at a part's id and hash is not the part, which a restart ends as never sent", async () => {
		await withPaymentsSwitch(async () => {
			// The restore pass held (#2187 Step 7, 7c): the peer HTLC stays
			// unresolved for the restart's never-sent read.
			const wn = await profileNodeWorld(s, {
				generation: 5,
				restoreHeld: true
			});
			recordByHand(wn, 1, 0n);
			const peerId = nextIdOf(wn.store(wn.P), wn.p.id);
			expect(
				profileAdd(wn.peer, wn.p.channelId, peerId, 1, {
					cltvExpiry: wn.tip() + 144
				})
			).to.deep.equal({ ok: true, actions: [] });
			await wn.settle();
			expect(
				(
					wn.store(wn.N).assetSpliceUpdateHead(wn.p.id).committed?.htlcs ?? []
				).map((x) => x.offeredBy + '/' + x.id)
			).to.deep.equal([`peer/${peerId}`]);
			await wn.restart();
			expect(paymentText(wn, 1)).to.equal('FAILED mapped=[]');
			expect(payment(wn, 1)!.failureReason).to.equal(NEVER_SENT);
			wn.close();
		});
	});

	it('kills LN30, LN32, CM08, LN47 and LN48: a part counts the pending adds against maxHtlcs, a held id refuses a part before the gate, a pending part reads its expiry, and closing a part as never offered fails its payment when the other part was failed back or never sent', async () => {
		await withPaymentsSwitch(async () => {
			const wn = await profileNodeWorld(s, {
				generation: 5,
				auxiliary: { sendInParts: true, maxHtlcs: 2 }
			});
			const part = (n: number, amountMsat: bigint, o = {}): string =>
				attempt(() =>
					sendProfile(wn, n, {
						amountMsat,
						totalMsat: 5_000n,
						secret: SECRET,
						...o
					})
				);
			// LN47: A failed back by the peer (its mapping gone), then B, held
			// in the outbox by a conversion's hold, closed.
			const t = (
				wn.manager as unknown as { assetUpdates: Record<string, unknown> }
			).assetUpdates;
			const held = t.held;
			expect(part(1, 3_000n)).to.equal('returned PENDING');
			await wn.settle();
			expect(part(1, 2_000n, { cltvDelta: 26 })).to.equal('returned PENDING');
			t.held = (): boolean => true;
			await wn.settle();
			expect(
				wn.node.getOutgoingHtlcs(hashOf(1)).htlcs.map((x) => x.cltvExpiry)
			).to.deep.equal([wn.tip() + 144, wn.tip() + 26]);
			expect(
				attempt(() =>
					sendProfile(wn, 9, {
						amountMsat: 1_000n,
						totalMsat: 1_000n,
						secret: SECRET
					})
				)
			).to.equal(
				'ASSET_HTLC_LIMIT_REACHED This node has 2 asset HTLCs of its own open on the channel and offers no more than 2 at once: the payment can be sent once one of them has ended'
			);
			// A held id refuses a part before the gate.
			const key = `${wn.p.id}:offered-2`;
			internals(wn.node).htlcPaymentMap.set(key, 'ab'.repeat(32));
			wn.node.setAuxiliaryPaymentGate((): string => 'refused (test)');
			const ids = wn.manager as unknown as Record<string, unknown>;
			const info = (
				wn.manager as unknown as {
					assetPaymentsChannelInfo(id: Buffer): Record<string, unknown>;
				}
			).assetPaymentsChannelInfo.bind(wn.manager);
			ids.assetPaymentsChannelInfo = (id: Buffer): unknown => ({
				...info(id),
				htlcs: []
			});
			expect(
				attempt(() =>
					sendProfile(wn, 9, {
						amountMsat: 1_000n,
						totalMsat: 1_000n,
						secret: SECRET
					})
				)
			).to.equal(ID_LINKED);
			delete ids.assetPaymentsChannelInfo;
			wn.node.setAuxiliaryPaymentGate(undefined);
			internals(wn.node).htlcPaymentMap.delete(key);
			wn.peer.failHtlc(wn.p.channelId, 0n, Buffer.alloc(292, 7));
			await wn.settle();
			expect(paymentText(wn, 1)).to.equal('PENDING mapped=[offered-1]');
			wn.cut();
			t.held = held;
			await wn.block();
			await wn.block();
			expect(paymentText(wn, 1)).to.equal('FAILED mapped=[]');
			expect(payment(wn, 1)!.failureReason).to.equal(NEVER_SENT);
			await wn.reconnect();
			// LN48: B admitted, A recorded and never added, then B closed.
			const k = nextIdOf(wn.store(wn.N), wn.p.id);
			expect(part(2, 2_000n, { cltvDelta: 26 })).to.equal('returned PENDING');
			wn.cut();
			const m = wn.manager as unknown as Record<string, unknown>;
			m.addHtlc = (): unknown => ({ ok: true, actions: [] });
			expect(part(2, 3_000n)).to.equal('returned PENDING');
			delete m.addHtlc;
			expect(paymentText(wn, 2)).to.equal(
				`PENDING mapped=[offered-${k},offered-${k + 1n}]`
			);
			await wn.block();
			await wn.block();
			// The part never added ends at the same block (the diff review's
			// SHOULD-1), so its mapping no longer holds the id.
			expect(paymentText(wn, 2)).to.equal('FAILED mapped=[]');
			expect(payment(wn, 2)!.failureReason).to.equal(NEVER_SENT);
			wn.close();
		});
	});

	it('kills LN35, LN36 and LN37: a never-offered part whose mapping names no outgoing payment, or a payment without it, has its mapping deleted alone, and a delete that does not commit is reported and kept', async () => {
		await withPaymentsSwitch(async () => {
			const wn = await profileNodeWorld(s, { generation: 5 });
			const node = internals(wn.node);
			expect(attempt(() => sendProfile(wn, 1, { cltvDelta: 26 }))).to.equal(
				'returned PENDING'
			);
			expect(attempt(() => sendProfile(wn, 2, { cltvDelta: 26 }))).to.equal(
				'returned PENDING'
			);
			wn.cut();
			// Payment 1's record is gone; payment 2's no longer lists its part.
			node.payments.delete(hashOf(1).toString('hex'));
			const two = payment(wn, 2)!;
			two.metadata = { ...two.metadata, _auxiliaryPartAmounts: '{}' };
			const commit = node.commitMutations.bind(wn.node);
			let fail = true;
			(node as unknown as Record<string, unknown>).commitMutations = (
				label: string,
				mutations: unknown[],
				criticality?: unknown
			): boolean => {
				if (fail && label === 'release a never-offered asset part') {
					fail = false;
					return false;
				}
				return commit(label, mutations, criticality);
			};
			const mark = wn.n.errors.length;
			await wn.block();
			await wn.block();
			expect(wn.n.errors.slice(mark)).to.include(
				'Error: Asset HTLC never-offered delivery failed: ' + N3
			);
			expect([...node.htlcPaymentMap.keys()]).to.deep.equal([
				`${wn.p.id}:offered-0`,
				`${wn.p.id}:offered-1`
			]);
			await wn.block();
			delete (node as unknown as Record<string, unknown>).commitMutations;
			expect([...node.htlcPaymentMap.keys()]).to.deep.equal([]);
			expect(payment(wn, 2)!.status).to.equal('PENDING');
			expect(wn.paymentLog).to.deep.equal([]);
			wn.close();
		});
	});

	it('kills LN40: a block tells nothing of a never-sent part owed on an overlay channel, which only a restore tells, as before', async () => {
		await withPaymentsSwitch(async () => {
			const told: Record<string, unknown>[] = [];
			const alice = assetHost('aux-4a-pins', 1, {
				onHtlcResolved: (c) => {
					told.push(c as unknown as Record<string, unknown>);
				}
			});
			const bob = assetHost('aux-4a-pins', 2, {});
			s.closing(() => {
				for (const h of [alice, bob]) h.node.destroy();
			});
			connectHosts(alice, bob);
			const channelId = await openAssetChannel(alice, bob, {
				tag: 'aux-4a-pins',
				openerUnits: 9000n,
				acceptorUnits: 1000n
			});
			// An overlay part owed its 'never-sent' report, as a restore whose
			// host threw leaves it.
			const hex = hashOf(70).toString('hex');
			const key = `${channelId.toString('hex')}:offered-5`;
			internals(alice.node).payments.set(hex, {
				paymentHash: hashOf(70),
				amountMsat: 354_000n,
				status: 'FAILED',
				direction: 'OUTGOING',
				createdAt: Date.now(),
				auxiliary: true,
				metadata: {
					_auxiliaryChannelId: channelId.toString('hex'),
					_auxiliaryNeverSent: JSON.stringify({ [key]: '5000' })
				}
			} as unknown as IPaymentInfo);
			alice.node.handleNewBlock(800);
			alice.node.handleNewBlock(801);
			expect(told.filter((c) => c.outcome === 'never-sent')).to.deep.equal([]);
		});
	});

	it("the diff review's SHOULD-1 and SHOULD-2: a part whose add answered ok with nothing written ends as never sent at the next block, freeing the id; a host that retries from payment:failed after a never-offered close finds the id free", async () => {
		await withPaymentsSwitch(async () => {
			const wn = await profileNodeWorld(s, { generation: 5 });
			const store = wn.store(wn.N);
			const st = store as unknown as Record<string, unknown>;
			const append = (
				st.appendAssetSpliceEvent as (...a: unknown[]) => unknown
			).bind(store);
			const read = (
				st.readAssetSpliceJournal as (...a: unknown[]) => unknown
			).bind(store);
			// The outbox record's append throws, and so does the read after it.
			let readFails = false;
			st.appendAssetSpliceEvent = (...a: unknown[]): unknown => {
				if ((a[2] as { kind?: string })?.kind === 'asset-update-outbox') {
					readFails = true;
					throw new Error('disk I/O error (test)');
				}
				return append(...a);
			};
			st.readAssetSpliceJournal = (...a: unknown[]): unknown => {
				if (readFails) {
					readFails = false;
					throw new Error('disk I/O error (test)');
				}
				return read(...a);
			};
			expect(attempt(() => sendProfile(wn, 1))).to.equal('returned PENDING');
			delete st.appendAssetSpliceEvent;
			delete st.readAssetSpliceJournal;
			expect(nextIdOf(store, wn.p.id)).to.equal(0n);
			expect(attempt(() => sendProfile(wn, 2))).to.equal(ID_LINKED);
			await wn.block();
			expect(paymentText(wn, 1)).to.equal('FAILED mapped=[]');
			expect(payment(wn, 1)!.failureReason).to.equal(NEVER_SENT);
			expect(
				wn.outcomes
					.filter((o) => o.outcome === 'never-sent')
					.map((o) => (o.paymentHash as Buffer).toString('hex').slice(0, 8))
			).to.deep.equal([h8(1)]);
			expect(attempt(() => sendProfile(wn, 2))).to.equal('returned PENDING');
			expect(paymentText(wn, 2)).to.equal('PENDING mapped=[offered-0]');
			await wn.settle();
			// A retry from payment:failed after a never-offered close.
			const retried: string[] = [];
			wn.node.on('payment:failed', (p: IPaymentInfo) => {
				if (p.paymentHash.equals(hashOf(3)))
					retried.push(attempt(() => sendProfile(wn, 4)));
			});
			expect(attempt(() => sendProfile(wn, 3, { cltvDelta: 26 }))).to.equal(
				'returned PENDING'
			);
			wn.cut();
			await wn.block();
			await wn.block();
			expect(paymentText(wn, 3)).to.equal('FAILED mapped=[]');
			expect(retried).to.deep.equal(['returned FAILED']);
			expect(payment(wn, 4)!.failureReason).to.equal(
				'Asset HTLC adds need the payments pair with the peer'
			);
			wn.close();
		});
	});

	it("the diff review's NOTE-4: a never-sent part owed to a host with no onHtlcResolved holds no id", async () => {
		await withPaymentsSwitch(async () => {
			const wn = await profileNodeWorld(s, {
				generation: 5,
				auxiliary: { onHtlcResolved: undefined }
			});
			// A part at the channel's next id owed its 'never-sent' report, as
			// a restore under a host that had the callback leaves it.
			const key = `${wn.p.channelId.toString('hex')}:offered-0`;
			internals(wn.node).payments.set(hashOf(80).toString('hex'), {
				paymentHash: hashOf(80),
				amountMsat: 5_000n,
				status: 'FAILED',
				direction: 'OUTGOING',
				createdAt: Date.now(),
				auxiliary: true,
				metadata: {
					_auxiliaryChannelId: wn.p.channelId.toString('hex'),
					_auxiliaryNeverSent: JSON.stringify({ [key]: '5000' })
				}
			} as unknown as IPaymentInfo);
			expect(attempt(() => sendProfile(wn, 1))).to.equal('returned PENDING');
			expect(paymentText(wn, 1)).to.equal('PENDING mapped=[offered-0]');
			wn.close();
		});
	});
});
