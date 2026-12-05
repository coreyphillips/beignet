/**
 * #2187 Step 4a, contract section 17 with v1.1: the ends of a send from a
 * LightningNode over an asset channel of the private splice profile that
 * never left, and a restart, the peer's manager standing in for the final
 * hop (helpers/asset-payments-node.ts).
 *
 * - E1 (5, 6) and E1b (5): a part closed as never offered by an exit and
 *   by its expiry; the id again once the ack is written.
 * - E2 and E2b (5): the listener's write and the ack's append failing once;
 *   a host that throws on 'never-sent'.
 * - R1 (5): a part recorded and never added, and a part at a closed id
 *   whose delivery a crash left unacked.
 * - R2 guard (5, 6; green at base; control: R1, which kills the mutant that
 *   reads a pending outbox add as never sent): an add admitted under a
 *   record and mapping written by hand commits under its id after a crash.
 * - R3 (5): a part whose fulfil is irrevocable and undelivered keeps the
 *   payment live while its sibling is closed as never offered, and at a
 *   restart.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import {
	hashOf,
	preimageOf,
	withPaymentsSwitch
} from './helpers/asset-payments-round';
import {
	acksOf,
	closesOf,
	nextIdOf,
	outboxOf,
	profileAdd,
	requestExit
} from './helpers/asset-payments-outbox';
import {
	attempt,
	internals,
	outgoingText,
	paymentText,
	profileNodeWorld,
	recordByHand,
	sendProfile,
	type IProfileNodeWorld
} from './helpers/asset-payments-node';
import type { IPaymentInfo } from '../../src/lightning/node/types';

const NEVER_SENT =
	'The asset payment was recorded and never sent: its HTLC did not enter the channel';
const N3 = 'Could not record an asset payment part that was never offered';
const T3 = 'Asset HTLC ids wait for never-offered deliveries';
const ID_LINKED =
	'ASSET_HTLC_NOT_ADMITTED The outgoing HTLC id is still linked; nothing was offered';
const SECRET = Buffer.alloc(32, 9);
const payment = (w: IProfileNodeWorld, n: number): IPaymentInfo | undefined =>
	internals(w.node).payments.get(hashOf(n).toString('hex'));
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
/** The host's never-sent contexts as "<id> <hash8> <state or no state>". */
const neverSentTold = (w: IProfileNodeWorld): string[] =>
	w.outcomes
		.filter((o) => o.outcome === 'never-sent')
		.map(
			(o) =>
				`${String(o.htlcId)} ${(o.paymentHash as Buffer)
					.toString('hex')
					.slice(0, 8)} ${'state' in o ? 'state' : 'no state'} ${String(
					o.auxiliaryAmount
				)}`
		);
const h8 = (n: number): string => hashOf(n).toString('hex').slice(0, 8);
/** Send payment `n` admitted with the link cut before its round forms. */
function admittedThenCut(
	w: IProfileNodeWorld,
	n: number,
	o: Parameters<typeof sendProfile>[2] = {}
): void {
	expect(attempt(() => sendProfile(w, n, o))).to.equal('returned PENDING');
	w.cut();
}
/** The node's 'error' reports (its manager's), from `from` on. */
const reportsSince = (w: IProfileNodeWorld, from: number): string[] =>
	w.n.errors.slice(from);

describe('Routed asset payments: the ends of a send that never left, and restarts (#2187 Step 4a, section 17, E1, E1b, E2, E2b, R1, R2 guard and R3)', function () {
	this.timeout(60000);
	const s = scratch('asset-payments-send-ends-');
	afterEach(() => s.release());

	for (const gen of [5, 6] as const)
		it(`E1 (${gen}). a part admitted, the link cut before its round forms and an exit requested: the close is delivered, the payment FAILED as never sent, the mapping gone, and the host told 'never-sent' with no state`, async () => {
			await withPaymentsSwitch(async () => {
				const w = await profileNodeWorld(s, { generation: gen });
				const store = w.store(w.N);
				const events = paymentEvents(w, 1);
				admittedThenCut(w, 1);
				await w.settle();
				expect(outboxOf(store, w.p.id).adds).to.have.length(1);
				expect(outgoingText(w, 1)).to.equal('offered/false');
				requestExit(store, w.p.id);
				await w.block();
				expect(closesOf(store, w.p.id).map((c) => c.cause)).to.deep.equal([
					'exit'
				]);
				expect(acksOf(store, w.p.id)).to.deep.equal([{ closed: 1, index: 0 }]);
				expect(paymentText(w, 1)).to.equal('FAILED mapped=[]');
				expect(payment(w, 1)!.failureReason).to.equal(NEVER_SENT);
				expect(payment(w, 1)!.metadata!._auxiliaryPartAmounts).to.equal(
					undefined
				);
				expect(events).to.deep.equal(['payment:failed FAILED']);
				expect(neverSentTold(w)).to.deep.equal([`0 ${h8(1)} no state 0`]);
				expect(payment(w, 1)!.metadata!._auxiliaryNeverSent).to.equal(
					undefined
				);
				w.close();
			});
		});

	it('E1b (5). a part closed by its expiry while the link is cut fails as never sent, and the next send after reconnecting takes the same id once the ack is written', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodeWorld(s, { generation: 5 });
			const store = w.store(w.N);
			const events = paymentEvents(w, 1);
			admittedThenCut(w, 1, { cltvDelta: 26 });
			await w.block();
			expect(closesOf(store, w.p.id)).to.deep.equal([]);
			await w.block();
			expect(closesOf(store, w.p.id).map((c) => c.cause)).to.deep.equal([
				'expiry'
			]);
			expect(acksOf(store, w.p.id)).to.deep.equal([{ closed: 1, index: 0 }]);
			expect(paymentText(w, 1)).to.equal('FAILED mapped=[]');
			expect(payment(w, 1)!.failureReason).to.equal(NEVER_SENT);
			expect(events).to.deep.equal(['payment:failed FAILED']);
			expect(neverSentTold(w)).to.deep.equal([`0 ${h8(1)} no state 0`]);
			await w.reconnect();
			expect(nextIdOf(store, w.p.id)).to.equal(0n);
			expect(attempt(() => sendProfile(w, 2))).to.equal('returned PENDING');
			expect(paymentText(w, 2)).to.equal('PENDING mapped=[offered-0]');
			await w.settle();
			w.peer.fulfillHtlc(w.p.channelId, 0n, preimageOf(2));
			await w.settle();
			expect(paymentText(w, 2)).to.equal('COMPLETED mapped=[]');
			w.close();
		});
	});

	it("E2. the listener's write fails once: N3 is reported, the delivery stays unacked and the id held (idLinked, nothing recorded), and the next pass ends the part", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodeWorld(s, { generation: 5 });
			const store = w.store(w.N);
			const events = paymentEvents(w, 1);
			admittedThenCut(w, 1);
			requestExit(store, w.p.id);
			const node = w.node as unknown as {
				commitMutations(label: string, ...a: unknown[]): boolean;
			};
			const commit = node.commitMutations.bind(w.node);
			let failWrite = true;
			node.commitMutations = (label: string, ...a: unknown[]): boolean => {
				if (failWrite && label === 'end an asset payment that never left') {
					failWrite = false;
					return false;
				}
				return commit(label, ...a);
			};
			const mark = w.n.errors.length;
			await w.block();
			expect(reportsSince(w, mark)).to.include(
				'Error: Asset HTLC never-offered delivery failed: ' + N3
			);
			expect(acksOf(store, w.p.id)).to.deep.equal([]);
			expect(paymentText(w, 1)).to.equal('PENDING mapped=[offered-0]');
			expect(payment(w, 1)!.metadata!._auxiliaryPartAmounts).to.not.equal(
				undefined
			);
			expect(events).to.deep.equal([]);
			expect(attempt(() => sendProfile(w, 2))).to.equal(ID_LINKED);
			expect(payment(w, 2)).to.equal(undefined);
			await w.block();
			expect(acksOf(store, w.p.id)).to.deep.equal([{ closed: 1, index: 0 }]);
			expect(paymentText(w, 1)).to.equal('FAILED mapped=[]');
			expect(events).to.deep.equal(['payment:failed FAILED']);
			delete (node as unknown as Record<string, unknown>).commitMutations;
			w.close();
		});
	});

	it("E2, the host's half. a host that throws on 'never-sent' is reported with the existing line, the delivery is acked, a send at that id throws idLinked until the host is told at the next block, and a restart tells nothing again", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodeWorld(s, { generation: 5 });
			const store = w.store(w.N);
			admittedThenCut(w, 1, { cltvDelta: 26 });
			w.hostDown.value = true;
			await w.block();
			await w.block();
			expect(acksOf(store, w.p.id)).to.deep.equal([{ closed: 1, index: 0 }]);
			expect(paymentText(w, 1)).to.equal('FAILED mapped=[]');
			expect(w.nodeErrors).to.include(
				`Asset resolution callback failed for a payment that never left (channel ${w.p.id}): host down`
			);
			expect(neverSentTold(w)).to.deep.equal([]);
			expect(payment(w, 1)!.metadata!._auxiliaryNeverSent).to.not.equal(
				undefined
			);
			await w.reconnect();
			expect(attempt(() => sendProfile(w, 2))).to.equal(ID_LINKED);
			expect(payment(w, 2)).to.equal(undefined);
			w.hostDown.value = false;
			await w.block();
			expect(neverSentTold(w)).to.deep.equal([`0 ${h8(1)} no state 0`]);
			expect(payment(w, 1)!.metadata!._auxiliaryNeverSent).to.equal(undefined);
			expect(attempt(() => sendProfile(w, 2))).to.equal('returned PENDING');
			// Told once: a restart tells nothing again.
			await w.restart();
			expect(neverSentTold(w)).to.have.length(1);
			w.close();
		});
	});

	it("E2, the restart's half. a host that throws on 'never-sent' through every block is told again at a restart", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodeWorld(s, { generation: 5 });
			admittedThenCut(w, 1, { cltvDelta: 26 });
			w.hostDown.value = true;
			await w.block();
			await w.block();
			await w.block();
			expect(neverSentTold(w)).to.deep.equal([]);
			w.hostDown.value = false;
			await w.restart();
			expect(neverSentTold(w)).to.deep.equal([`0 ${h8(1)} no state 0`]);
			w.close();
		});
	});

	it("E2b. the listener commits and the ack's append fails: a send meanwhile is refused after its record (T3), and the next pass acks with no second event", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodeWorld(s, { generation: 5 });
			const store = w.store(w.N);
			const first = paymentEvents(w, 1);
			const second = paymentEvents(w, 2);
			admittedThenCut(w, 1, { cltvDelta: 26 });
			const st = store as unknown as {
				appendAssetSpliceEvent(...a: unknown[]): unknown;
			};
			const append = st.appendAssetSpliceEvent.bind(store);
			let failAck = true;
			st.appendAssetSpliceEvent = (...a: unknown[]): unknown => {
				const e = a[2] as { kind?: string; closed?: number };
				if (
					failAck &&
					e?.kind === 'asset-update-delivered' &&
					e.closed !== undefined
				)
					throw new Error('disk I/O error (test)');
				return append(...a);
			};
			await w.block();
			await w.block();
			expect(paymentText(w, 1)).to.equal('FAILED mapped=[]');
			expect(acksOf(store, w.p.id)).to.deep.equal([]);
			expect(first).to.deep.equal(['payment:failed FAILED']);
			await w.reconnect();
			expect(attempt(() => sendProfile(w, 2))).to.equal('returned FAILED');
			expect(payment(w, 2)!.failureReason).to.equal(T3);
			expect(payment(w, 2)!.metadata!._auxiliaryAdmissionRejected).to.equal(
				'true'
			);
			expect(second).to.deep.equal(['payment:failed FAILED']);
			failAck = false;
			await w.block();
			expect(acksOf(store, w.p.id)).to.deep.equal([{ closed: 1, index: 0 }]);
			expect(first).to.deep.equal(['payment:failed FAILED']);
			expect(neverSentTold(w)).to.deep.equal([`0 ${h8(1)} no state 0`]);
			delete (st as unknown as Record<string, unknown>).appendAssetSpliceEvent;
			expect(attempt(() => sendProfile(w, 3))).to.equal('returned PENDING');
			expect(paymentText(w, 3)).to.equal('PENDING mapped=[offered-0]');
			w.close();
		});
	});

	it("R1. a send whose add wrote nothing (a stop between the record and the add) fails as never sent at a restart, its host told; a part at a closed id whose delivery a crash left unacked is dropped once, and the start pass's delivery is acked with no second event", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodeWorld(s, { generation: 5 });
			const store = w.store(w.N);
			const m = w.manager as unknown as Record<string, unknown>;
			m.addHtlc = (): unknown => ({ ok: true, actions: [] });
			expect(attempt(() => sendProfile(w, 1))).to.equal('returned PENDING');
			delete m.addHtlc;
			expect(paymentText(w, 1)).to.equal('PENDING mapped=[offered-0]');
			expect(outboxOf(store, w.p.id).entries).to.have.length(0);
			await w.restart();
			expect(paymentText(w, 1)).to.equal('FAILED mapped=[]');
			expect(payment(w, 1)!.failureReason).to.equal(NEVER_SENT);
			expect(neverSentTold(w)).to.deep.equal([`0 ${h8(1)} no state 0`]);
			// A part at a closed id, its never-offered delivery lost to a crash.
			admittedThenCut(w, 2, { cltvDelta: 26 });
			const mm = w.manager as unknown as {
				emit(e: string, ...a: unknown[]): boolean;
			};
			const emit = mm.emit.bind(w.manager);
			mm.emit = (e: string, ...a: unknown[]): boolean => {
				if (e === 'htlc:never-offered') throw new Error('stopped (test)');
				return emit(e, ...a);
			};
			await w.block();
			await w.block();
			expect(closesOf(store, w.p.id)).to.have.length(1);
			expect(acksOf(store, w.p.id)).to.deep.equal([]);
			expect(paymentText(w, 2)).to.equal('PENDING mapped=[offered-0]');
			await w.crash();
			expect(paymentText(w, 2)).to.equal('FAILED mapped=[]');
			expect(payment(w, 2)!.failureReason).to.equal(NEVER_SENT);
			expect(acksOf(store, w.p.id)).to.deep.equal([{ closed: 1, index: 0 }]);
			expect(neverSentTold(w)).to.deep.equal([
				`0 ${h8(1)} no state 0`,
				`0 ${h8(2)} no state 0`
			]);
			await w.block();
			expect(w.paymentLog).to.deep.equal([
				`payment:failed ${h8(1)} FAILED`,
				`payment:failed ${h8(2)} FAILED`
			]);
			expect(neverSentTold(w)).to.have.length(2);
			w.close();
		});
	});

	for (const gen of [5, 6] as const)
		it(`R2 guard (${gen}; green at base; control: R1). an add admitted under a record and mapping, the link cut before its round, then a crash: the add commits under its id after the reconnect, and the peer's fulfil completes the payment`, async () => {
			await withPaymentsSwitch(async () => {
				const w = await profileNodeWorld(s, { generation: gen });
				const store = w.store(w.N);
				// The record and mapping by hand, as review probe R3 writes them,
				// so the case reads the same at the base.
				const id = nextIdOf(store, w.p.id);
				recordByHand(w, 1, id);
				expect(
					profileAdd(w.manager, w.p.channelId, id, 1, {
						cltvExpiry: w.tip() + 144
					})
				).to.deep.equal({ ok: true, actions: [] });
				w.cut();
				await w.settle();
				expect(outboxOf(store, w.p.id).adds).to.have.length(1);
				await w.crash();
				expect(paymentText(w, 1)).to.equal(`PENDING mapped=[offered-${id}]`);
				expect(outboxOf(store, w.p.id).adds).to.have.length(0);
				expect(
					(store.assetSpliceUpdateHead(w.p.id).committed?.htlcs ?? []).map(
						(h) => h.offeredBy + '/' + h.id
					)
				).to.deep.equal([`local/${id}`]);
				w.peer.fulfillHtlc(w.p.channelId, id, preimageOf(1));
				await w.settle();
				expect(paymentText(w, 1)).to.equal('COMPLETED mapped=[]');
				expect(w.paymentLog).to.deep.equal([`payment:sent ${h8(1)} COMPLETED`]);
				w.close();
			});
		});

	it("R3. a part whose fulfil is irrevocable but undelivered keeps the payment PENDING when its sibling is closed as never offered, and the next block's delivery completes it; the same across a crash", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodeWorld(s, {
				generation: 5,
				auxiliary: { sendInParts: true }
			});
			const store = w.store(w.N);
			const events = paymentEvents(w, 1);
			const part = (amountMsat: bigint, o = {}): string =>
				attempt(() =>
					sendProfile(w, 1, {
						amountMsat,
						totalMsat: 5_000n,
						secret: SECRET,
						...o
					})
				);
			expect(part(3_000n)).to.equal('returned PENDING');
			await w.settle();
			// The peer fulfils A while the node cannot record its preimage.
			const m = w.manager as unknown as {
				recordPreimage(h: Buffer, p: Buffer): void;
			};
			let down = true;
			const record = m.recordPreimage.bind(w.manager);
			m.recordPreimage = (h: Buffer, p: Buffer): void => {
				if (down) throw new Error('disk I/O error (test)');
				record(h, p);
			};
			w.peer.fulfillHtlc(w.p.channelId, 0n, preimageOf(1));
			await w.settle();
			expect(
				(store.assetSpliceUpdateHead(w.p.id).committed?.htlcs ?? []).length
			).to.equal(0);
			expect(paymentText(w, 1)).to.equal('PENDING mapped=[offered-0]');
			// B, admitted with the link cut before its round, closes by expiry.
			expect(part(2_000n, { cltvDelta: 26 })).to.equal('returned PENDING');
			w.cut();
			await w.block();
			await w.block();
			expect(closesOf(store, w.p.id).map((c) => c.cause)).to.deep.equal([
				'expiry'
			]);
			expect(acksOf(store, w.p.id)).to.deep.equal([{ closed: 1, index: 0 }]);
			expect(paymentText(w, 1)).to.equal('PENDING mapped=[offered-0]');
			expect(
				Object.keys(JSON.parse(payment(w, 1)!.metadata!._auxiliaryPartAmounts!))
			).to.deep.equal([`${w.p.id}:offered-0`]);
			expect(events).to.deep.equal([]);
			down = false;
			await w.block();
			expect(paymentText(w, 1)).to.equal('COMPLETED mapped=[]');
			expect(events).to.deep.equal(['payment:sent COMPLETED']);
			// Across a crash: the restore's pass fails nothing, and the start
			// pass completes it.
			await w.reconnect();
			const again = paymentEvents(w, 2);
			const part2 = (amountMsat: bigint): string =>
				attempt(() =>
					sendProfile(w, 2, {
						amountMsat,
						totalMsat: 5_000n,
						secret: SECRET
					})
				);
			expect(part2(3_000n)).to.equal('returned PENDING');
			await w.settle();
			const k = nextIdOf(store, w.p.id) - 1n;
			down = true;
			w.peer.fulfillHtlc(w.p.channelId, k, preimageOf(2));
			await w.settle();
			expect(paymentText(w, 2)).to.equal(`PENDING mapped=[offered-${k}]`);
			// B recorded and never added.
			const mm = w.manager as unknown as Record<string, unknown>;
			mm.addHtlc = (): unknown => ({ ok: true, actions: [] });
			expect(part2(2_000n)).to.equal('returned PENDING');
			delete mm.addHtlc;
			await w.crash();
			await w.settle();
			expect(paymentText(w, 2)).to.equal('COMPLETED mapped=[]');
			expect(again).to.deep.equal([]);
			expect(w.paymentLog.filter((e) => e.includes(h8(2)))).to.deep.equal([
				`payment:sent ${h8(2)} COMPLETED`
			]);
			expect(
				w.node.getPayment(hashOf(2))!.metadata!._auxiliaryPartAmounts
			).to.not.include(`offered-${k + 1n}`);
			w.close();
		});
	});
});
