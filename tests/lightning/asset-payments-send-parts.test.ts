/**
 * #2187 Step 4a, contract section 17 with v1.1: sends in parts from a
 * LightningNode over an asset channel of the private splice profile
 * (`sendInParts`), the payment's own outgoing view of a part, and
 * getAuxiliaryPaymentHtlcs, the peer's manager standing in for the final
 * hop (helpers/asset-payments-node.ts).
 *
 * - M1 (5, 6): two parts under one total, both committed and fulfilled.
 * - M2, M2b and M2c (5): a part refused at admission after its record, a
 *   stale expectedHtlcId, an add that throws, and a refused part beside a
 *   committed sibling.
 * - E3 and E3b (5): the outgoing view of a part, the duplicate send and the
 *   stuck sweep.
 * - E4 (5): getAuxiliaryPaymentHtlcs.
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
	withPaymentsSwitch
} from './helpers/asset-payments-round';
import {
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

const T2 = 'Asset HTLC adds need the payments pair with the peer';
const NOT_ADMITTED = (reason: string): string =>
	`ASSET_HTLC_NOT_ADMITTED The channel did not take the HTLC: ${reason}. Nothing of it was sent`;
const SECRET = Buffer.alloc(32, 9);
const PARTS = { sendInParts: true };
const json = (v: unknown): string =>
	JSON.stringify(v, (_k, x) =>
		typeof x === 'bigint'
			? String(x)
			: x && x.type === 'Buffer'
			? 'buf:' + Buffer.from(x.data).toString('hex').slice(0, 8)
			: x
	);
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
/** A part of payment `n` worth `amountMsat` of the total `totalMsat`. */
const part = (
	w: IProfileNodeWorld,
	n: number,
	amountMsat: bigint,
	totalMsat: bigint,
	extra: Parameters<typeof sendProfile>[2] = {}
): string =>
	attempt(() =>
		sendProfile(w, n, { amountMsat, totalMsat, secret: SECRET, ...extra })
	);
/** Make the store's loadFinalDaemonOpening throw once inside the manager's next addHtlc. */
function throwAtNextAdd(w: IProfileNodeWorld): () => void {
	const store = w.store(w.N) as unknown as {
		loadFinalDaemonOpening(id: string): unknown;
	};
	const load = store.loadFinalDaemonOpening.bind(store);
	const m = w.manager as unknown as { addHtlc(...a: unknown[]): unknown };
	const add = m.addHtlc.bind(w.manager);
	m.addHtlc = (...a: unknown[]): unknown => {
		let once = true;
		store.loadFinalDaemonOpening = (id: string): unknown => {
			if (once) {
				once = false;
				throw new Error('disk I/O error (test)');
			}
			return load(id);
		};
		try {
			return add(...a);
		} finally {
			delete (store as unknown as Record<string, unknown>)
				.loadFinalDaemonOpening;
		}
	};
	return (): void => {
		delete (m as unknown as Record<string, unknown>).addHtlc;
	};
}

describe('Routed asset payments: sends in parts and the outgoing view from a node (#2187 Step 4a, section 17, M1, M2, M2b, M2c, E3, E3b and E4)', function () {
	this.timeout(60000);
	const s = scratch('asset-payments-send-parts-');
	afterEach(() => s.release());

	for (const gen of [5, 6] as const)
		it(`M1 (${gen}). two parts over the profile under one total take ids k and k + 1, both commit, and the peer's fulfils complete the payment once, with the parts' figures as on the overlay`, async () => {
			await withPaymentsSwitch(async () => {
				const w = await profileNodeWorld(s, {
					generation: gen,
					auxiliary: PARTS
				});
				const store = w.store(w.N);
				const events = paymentEvents(w, 1);
				const k = nextIdOf(store, w.p.id);
				expect(
					part(w, 1, 3_000n, 5_000n, { hostRecord: recordOf(1, 8) })
				).to.equal('returned PENDING');
				expect(part(w, 1, 2_000n, 5_000n)).to.equal('returned PENDING');
				await w.settle();
				expect(paymentText(w, 1)).to.equal(
					`PENDING mapped=[offered-${k},offered-${k + 1n}]`
				);
				const committed = (
					store.assetSpliceUpdateHead(w.p.id).committed?.htlcs ?? []
				)
					.filter((h) => h.offeredBy === 'local')
					.map((h) => h.id);
				expect(committed).to.deep.equal([String(k), String(k + 1n)]);
				expect(outgoingText(w, 1)).to.equal('offered/false,offered/false');
				const pay = payment(w, 1)!;
				expect([pay.amountMsat, pay.auxiliaryValueMsat]).to.deep.equal([
					2_000_000n,
					5_000n
				]);
				expect(
					json(
						w.node
							.getAuxiliaryPaymentHtlcs(hashOf(1))
							.map((h) => [
								h.htlcId,
								h.amountMsat,
								h.routeAmountMsat,
								h.wireAmountMsat,
								h.failed ?? false
							])
					)
				).to.equal(
					json([
						[k, 3_000n, 3_000n, 1_000_000n, false],
						[k + 1n, 2_000n, 2_000n, 1_000_000n, false]
					])
				);
				w.peer.fulfillHtlc(w.p.channelId, k, preimageOf(1));
				w.peer.fulfillHtlc(w.p.channelId, k + 1n, preimageOf(1));
				await w.settle();
				expect(paymentText(w, 1)).to.equal('COMPLETED mapped=[]');
				expect(events).to.deep.equal(['payment:sent COMPLETED']);
				expect(
					w.outcomes.map((o) => `${String(o.outcome)} ${String(o.htlcId)}`)
				).to.deep.equal([`fulfilled ${k}`, `fulfilled ${k + 1n}`]);
				w.close();
			});
		});

	it("M2 and M2b. a part refused at admission after its record (the peer away, and an add that throws) throws ASSET_HTLC_NOT_ADMITTED with the refusal's text and leaves the record; a stale expectedHtlcId throws ASSET_PAYMENT_CIRCUIT_CHANGED; the next send takes the same id", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodeWorld(s, { generation: 5, auxiliary: PARTS });
			const store = w.store(w.N);
			const writes = outboxOf(store, w.p.id).entries.length;
			w.cut();
			const events = paymentEvents(w, 1);
			expect(part(w, 1, 5_000n, 5_000n)).to.equal(NOT_ADMITTED(T2));
			expect(paymentText(w, 1)).to.equal('FAILED mapped=[]');
			expect(payment(w, 1)!.failureReason).to.equal(T2);
			expect(payment(w, 1)!.metadata!._auxiliaryPartAmounts).to.equal(
				undefined
			);
			expect(
				JSON.parse(payment(w, 1)!.metadata!._auxiliaryPartsSent!)
			).to.deep.equal({});
			expect(events).to.deep.equal(['payment:failed FAILED']);
			await w.reconnect();
			expect(part(w, 2, 5_000n, 5_000n, { expectedHtlcId: 3n })).to.equal(
				"ASSET_PAYMENT_CIRCUIT_CHANGED The asset payment was prepared for HTLC 3 and the channel's next is 0"
			);
			expect(payment(w, 2)).to.equal(undefined);
			// M2b: the store throws once at the add, after the record.
			const restore = throwAtNextAdd(w);
			expect(part(w, 3, 5_000n, 5_000n)).to.equal(
				NOT_ADMITTED('disk I/O error (test)')
			);
			restore();
			expect(paymentText(w, 3)).to.equal('FAILED mapped=[]');
			expect(outboxOf(store, w.p.id).entries).to.have.length(writes);
			expect(part(w, 4, 5_000n, 5_000n)).to.equal('returned PENDING');
			expect(paymentText(w, 4)).to.equal('PENDING mapped=[offered-0]');
			w.close();
		});
	});

	it("M2c. a part refused at admission beside a committed sibling leaves the record PENDING, and the sibling's fulfil completes it", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodeWorld(s, { generation: 5, auxiliary: PARTS });
			const events = paymentEvents(w, 1);
			expect(part(w, 1, 3_000n, 5_000n)).to.equal('returned PENDING');
			await w.settle();
			expect(outgoingText(w, 1)).to.equal('offered/false');
			w.cut();
			expect(part(w, 1, 2_000n, 5_000n)).to.equal(NOT_ADMITTED(T2));
			expect(paymentText(w, 1)).to.equal('PENDING mapped=[offered-0]');
			expect(events).to.deep.equal([]);
			await w.reconnect();
			w.peer.fulfillHtlc(w.p.channelId, 0n, preimageOf(1));
			await w.settle();
			expect(paymentText(w, 1)).to.equal('COMPLETED mapped=[]');
			expect(events).to.deep.equal(['payment:sent COMPLETED']);
			w.close();
		});
	});

	it('E3. a part reads offered, not terminal, while pending, committed, and failed irrevocably with its delivery held; a send of its hash meanwhile throws DUPLICATE_PAYMENT; fulfilled, terminal, after its fulfil; onchain-pending after an exit request', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodeWorld(s, { generation: 5 });
			const store = w.store(w.N);
			w.p.link.hold((m) => m.from === w.P);
			expect(attempt(() => sendProfile(w, 1))).to.equal('returned PENDING');
			await w.settle();
			expect(outboxOf(store, w.p.id).adds).to.have.length(1);
			expect(outgoingText(w, 1)).to.equal('offered/false');
			w.p.link.clearRules();
			w.p.link.release();
			await w.settle();
			expect(outboxOf(store, w.p.id).adds).to.have.length(0);
			expect(outgoingText(w, 1)).to.equal('offered/false');
			const view = w.node.getOutgoingHtlcs(hashOf(1));
			expect([
				view.htlcs[0].amountMsat,
				view.htlcs[0].cltvExpiry,
				view.resolved
			]).to.deep.equal([1_000_000n, w.tip() + 144, false]);
			// A record a wall clock failed while the part is out: the view
			// still holds the hash.
			const pay = payment(w, 1)!;
			pay.status = 'FAILED' as IPaymentInfo['status'];
			expect(attempt(() => sendProfile(w, 1))).to.equal(
				'DUPLICATE_PAYMENT Payment already in flight for this invoice'
			);
			pay.status = 'PENDING' as IPaymentInfo['status'];
			expect(w.node.hasHtlcInFlight(hashOf(1))).to.equal(true);
			// Failed irrevocably by the peer while the node's delivery throws.
			const node = w.node as unknown as {
				handleHtlcFailed(...a: unknown[]): unknown;
			};
			const fail = node.handleHtlcFailed.bind(w.node);
			node.handleHtlcFailed = (): never => {
				throw new Error('payment layer down');
			};
			w.peer.failHtlc(w.p.channelId, 0n, Buffer.alloc(292, 7));
			await w.settle();
			delete (node as unknown as Record<string, unknown>).handleHtlcFailed;
			expect(
				(store.assetSpliceUpdateHead(w.p.id).committed?.htlcs ?? []).length
			).to.equal(0);
			expect(paymentText(w, 1)).to.equal('PENDING mapped=[offered-0]');
			expect(outgoingText(w, 1)).to.equal('offered/false');
			expect(fail).to.be.a('function');
			await w.block();
			expect(paymentText(w, 1)).to.equal('FAILED mapped=[]');
			expect(outgoingText(w, 1)).to.equal('');
			// Fulfilled, terminal.
			expect(attempt(() => sendProfile(w, 2))).to.equal('returned PENDING');
			await w.settle();
			w.peer.fulfillHtlc(w.p.channelId, 1n, preimageOf(2));
			await w.settle();
			expect(paymentText(w, 2)).to.equal('COMPLETED mapped=[]');
			// The mapping is gone, so the view lists nothing; with it held
			// back, a stored preimage reads fulfilled and terminal.
			internals(w.node).htlcPaymentMap.set(
				`${w.p.id}:offered-1`,
				hashOf(2).toString('hex')
			);
			expect(outgoingText(w, 2)).to.equal('fulfilled/true');
			internals(w.node).htlcPaymentMap.delete(`${w.p.id}:offered-1`);
			// onchain-pending once an exit is requested.
			expect(attempt(() => sendProfile(w, 3))).to.equal('returned PENDING');
			await w.settle();
			requestExit(store, w.p.id);
			expect(outgoingText(w, 3)).to.equal('onchain-pending/false');
			expect(w.node.hasHtlcInFlight(hashOf(3))).to.equal(true);
			w.close();
		});
	});

	it('E3b. a committed part on a record eleven minutes old is left PENDING by the stuck sweep, and with the view read throwing it reads offered, not terminal, and the call returns', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodeWorld(s, { generation: 5 });
			const store = w.store(w.N);
			const events = paymentEvents(w, 1);
			const id = nextIdOf(store, w.p.id);
			recordByHand(w, 1, id, Date.now() - 11 * 60 * 1000);
			expect(
				profileAdd(w.manager, w.p.channelId, id, 1, {
					cltvExpiry: w.tip() + 144
				})
			).to.deep.equal({ ok: true, actions: [] });
			await w.settle();
			expect(outgoingText(w, 1)).to.equal('offered/false');
			internals(w.node).scanStuckPayments();
			expect(paymentText(w, 1)).to.equal(`PENDING mapped=[offered-${id}]`);
			expect(events).to.deep.equal([]);
			const m = w.manager as unknown as Record<string, unknown>;
			m.assetPaymentsOffered = (): never => {
				throw new Error('disk I/O error (test)');
			};
			const view = w.node.getOutgoingHtlcs(hashOf(1));
			expect(
				view.htlcs.map((h) => h.state + '/' + String(h.terminal))
			).to.deep.equal(['offered/false']);
			expect(view.htlcs[0].amountMsat).to.equal(1_000_000n);
			internals(w.node).scanStuckPayments();
			delete m.assetPaymentsOffered;
			expect(paymentText(w, 1)).to.equal(`PENDING mapped=[offered-${id}]`);
			w.peer.fulfillHtlc(w.p.channelId, id, preimageOf(1));
			await w.settle();
			expect(paymentText(w, 1)).to.equal('COMPLETED mapped=[]');
			expect(events).to.deep.equal(['payment:sent COMPLETED']);
			w.close();
		});
	});

	it("E4. getAuxiliaryPaymentHtlcs gives a part's HTLC with its allocations and record while pending and committed, and none once it has ended", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodeWorld(s, { generation: 5 });
			const allocations = [
				{ assetId: ASSET, units: 7n },
				{ assetId: '4d'.repeat(32), units: 1n }
			];
			w.p.link.hold((m) => m.from === w.P);
			sendProfile(w, 1, { allocations, hostRecord: recordOf(1, 16) });
			await w.settle();
			const expected = json([
				{
					channelId: w.p.channelId,
					htlcId: 0n,
					amountMsat: 5_000n,
					htlc: {
						htlcId: 0n,
						direction: 'offered',
						paymentHash: hashOf(1),
						wireAmountMsat: 1_000_000n,
						cltvExpiry: w.tip() + 144,
						auxiliaryAmount: 8n,
						customRecords: new Map(),
						allocations,
						hostRecord: recordOf(1, 16)
					}
				}
			]);
			expect(json(w.node.getAuxiliaryPaymentHtlcs(hashOf(1)))).to.equal(
				expected
			);
			w.p.link.clearRules();
			w.p.link.release();
			await w.settle();
			expect(outboxOf(w.store(w.N), w.p.id).adds).to.have.length(0);
			expect(json(w.node.getAuxiliaryPaymentHtlcs(hashOf(1)))).to.equal(
				expected
			);
			w.peer.fulfillHtlc(w.p.channelId, 0n, preimageOf(1));
			await w.settle();
			expect(json(w.node.getAuxiliaryPaymentHtlcs(hashOf(1)))).to.equal(
				json([{ channelId: w.p.channelId, htlcId: 0n, amountMsat: 5_000n }])
			);
			w.close();
		});
	});
});
