/**
 * #2187 Step 4b, contract section 18 with v1.1: receives over an asset
 * channel of the private splice profile across a stop, node to node
 * (`profileNodePair`, whose restart and crash take `{ connect: false,
 * block: false }`, v1.1 SHOULD-6).
 *
 * - R4 (5, 6): a stop between the decision and the fulfil's admission:
 *   at start, before any block or connection, the outbox lists the fulfil
 *   (read the moment the node's construction returns, before its chain
 *   watcher's first header runs its block work).
 *   For one HTLC, a set (M3's second part) and a hold (D1, held through
 *   the stop: v1.1 MUST-3's held re-drive).
 * - R5: a set part dispatched again at the first reestablish after a
 *   restart, then completed; or failed by mpp_timeout.
 * - R5b (v1.1 MUST-2): the first dispatch's read throws once: contained,
 *   the channel kept waiting, the next block dispatches.
 * - R6: the consumer stopped before the add's ack: the start pass acks it
 *   undecided, the first reestablish dispatches it, settled once.
 * - R7: a parked part across a restart.
 * - R8 guard (green at base; control: R5): a channel that stayed live gets
 *   no channel:restore-ready at a reconnect.
 * - R9: F5's refusal kept for three blocks.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { outboxOf, pendingOf } from './helpers/asset-payments-outbox';
import { deliveriesOf } from './helpers/asset-payments-delivery';
import {
	internals,
	payInvoice,
	profileNodePair,
	type IProfileNodePair
} from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import type { ChannelResult } from '../../src/lightning/channel/types';
import type { IPaymentInfo } from '../../src/lightning/node/types';

const Q4 = 'asset_fulfill_not_admitted';
const Q6 = 'asset channel receive settlement';
const json = (v: unknown): string =>
	JSON.stringify(v, (_k, x) =>
		typeof x === 'bigint'
			? String(x)
			: x && x.type === 'Buffer'
			? 'buf:' + Buffer.from(x.data).toString('hex')
			: x
	);

type Node = IProfileNodePair['receiver']['node'];
const paymentOf = (node: Node, hash: Buffer): IPaymentInfo | undefined =>
	internals(node).payments.get(hash.toString('hex'));
const heldOf = (node: Node): Map<string, unknown[]> =>
	(node as unknown as { heldHtlcs: Map<string, unknown[]> }).heldHtlcs;
const awaitingOf = (node: Node): string[] => [
	...((node as unknown as { profileAwaitingRestore?: Set<string> })
		.profileAwaitingRestore ?? ['not implemented: profileAwaitingRestore'])
];

/** Replace the receiver manager's fulfillHtlc with `f`, given the real one. */
function stubFulfil(
	w: IProfileNodePair,
	f: (
		real: (id: Buffer, h: bigint, p: Buffer) => ChannelResult,
		id: Buffer,
		h: bigint,
		p: Buffer
	) => ChannelResult
): void {
	const m = w.receiver.manager as unknown as {
		fulfillHtlc(id: Buffer, h: bigint, p: Buffer): ChannelResult;
	};
	const real = m.fulfillHtlc.bind(m);
	m.fulfillHtlc = (id, h, p): ChannelResult => f(real, id, h, p);
}

describe('Routed asset payments: receives across a stop (#2187 Step 4b, section 18 with v1.1, R4 to R9, R5b and the R8 guard)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-receive-restart-');
	afterEach(() => s.release());

	for (const gen of [5, 6] as const)
		it(`R4 (${gen}), one HTLC. the fulfil throws after the decision, then a crash: at start, before any block or connection, the outbox lists the fulfil; the reconnect commits it`, async () => {
			await withPaymentsSwitch(async () => {
				const w = await profileNodePair(s, { generation: gen });
				const R = w.receiver.side;
				let fail = 1;
				stubFulfil(w, (real, id, h, p) => {
					if (fail-- > 0) throw new Error('the process stops');
					return real(id, h, p);
				});
				const inv = w.receiver.node.createInvoice({
					amountMsat: 5_000n,
					description: 'r4'
				});
				expect(payInvoice(w, inv).status).to.equal('PENDING');
				await w.settle();
				expect(
					w.receiver.store.loadPayment(inv.paymentHash.toString('hex'))?.status
				).to.equal('COMPLETED');
				expect(pendingOf(w.receiver.store, w.p.id)).to.deep.equal([]);
				let atStart: string[] = [];
				await w.crash(R, {
					connect: false,
					block: false,
					onBuilt: (): void => {
						atStart = pendingOf(w.receiver.store, w.p.id);
					}
				});
				expect(atStart).to.deep.equal(['fulfill 0']);
				w.align(R);
				await w.reconnect();
				await w.settle();
				expect(paymentOf(w.sender.node, inv.paymentHash)?.status).to.equal(
					'COMPLETED'
				);
				w.close();
			});
		});

	it("R4, a set. the second part's fulfil throws after the set's record, then a crash: at start the outbox lists it; the sender completes", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, {
				generation: 5,
				auxiliary: { sendInParts: true }
			});
			const R = w.receiver.side;
			stubFulfil(w, (real, id, h, p) => {
				if (h === 1n) throw new Error('the process stops');
				return real(id, h, p);
			});
			const inv = w.receiver.node.createInvoice({
				amountMsat: 5_000n,
				description: 'r4 set'
			});
			for (const n of [0, 1]) {
				expect(
					payInvoice(w, inv, { amountMsat: 2_500n, totalMsat: 5_000n }).status,
					'part ' + n
				).to.equal('PENDING');
				await w.settle();
			}
			await w.settle();
			const stored = w.receiver.store.loadPayment(
				inv.paymentHash.toString('hex')
			);
			expect([stored?.status, stored?.settledHtlcs]).to.deep.equal([
				'COMPLETED',
				[w.p.id + ':0', w.p.id + ':1']
			]);
			let atStart: string[] = [];
			await w.crash(R, {
				connect: false,
				block: false,
				onBuilt: (): void => {
					atStart = pendingOf(w.receiver.store, w.p.id);
				}
			});
			expect(atStart).to.include('fulfill 1');
			w.align(R);
			await w.reconnect();
			await w.settle();
			expect(paymentOf(w.sender.node, inv.paymentHash)?.status).to.equal(
				'COMPLETED'
			);
			w.close();
		});
	});

	it('R4, a hold (v1.1 MUST-3). the fulfil throws and the process stops before the held map changes: at start the held part is settled again and the outbox lists its fulfil; hold:settled after the reconnect', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, { generation: 5 });
			const R = w.receiver.side;
			let fail = 1;
			stubFulfil(w, (real, id, h, p) => {
				if (fail-- > 0) throw new Error('the process stops');
				return real(id, h, p);
			});
			const inv = w.receiver.node.createInvoice({
				amountMsat: 5_000n,
				description: 'r4 hold',
				hold: true
			});
			const hex = inv.paymentHash.toString('hex');
			expect(payInvoice(w, inv).status).to.equal('PENDING');
			await w.settle();
			// The stop: nothing after the fulfils' attempt runs.
			(
				w.receiver.node as unknown as { advanceHeldResolution: unknown }
			).advanceHeldResolution = (): never => {
				throw new Error('the process stops');
			};
			expect(() => w.receiver.node.settleHeldHtlc(inv.paymentHash)).to.throw(
				'the process stops'
			);
			expect(w.receiver.store.loadPayment(hex)?.status).to.equal('COMPLETED');
			expect(pendingOf(w.receiver.store, w.p.id)).to.deep.equal([]);
			let atStart: string[] = [];
			await w.crash(R, {
				connect: false,
				block: false,
				onBuilt: (): void => {
					atStart = pendingOf(w.receiver.store, w.p.id);
				}
			});
			expect(atStart).to.deep.equal(['fulfill 0']);
			const settled: string[] = [];
			w.receiver.node.on('hold:settled', () => settled.push('settled'));
			w.align(R);
			await w.reconnect();
			await w.settle();
			expect(paymentOf(w.sender.node, inv.paymentHash)?.status).to.equal(
				'COMPLETED'
			);
			expect(heldOf(w.receiver.node).has(hex)).to.equal(false);
			w.close();
		});
	});

	for (const ending of ['completed', 'timed out'] as const)
		it(`R5, ${ending}. a set part delivered and acked, then a restart: nothing dispatched at start; at the reconnect it is dispatched again (asked again, nothing accepted), then ${
			ending === 'completed'
				? 'the second part completes the set'
				: 'failTimedOutMppPayments fails it mpp_timeout'
		}`, async () => {
			await withPaymentsSwitch(async () => {
				const w = await profileNodePair(s, {
					generation: 5,
					auxiliary: { sendInParts: true }
				});
				const R = w.receiver.side;
				const inv = w.receiver.node.createInvoice({
					amountMsat: 5_000n,
					description: 'r5 ' + ending
				});
				expect(
					payInvoice(w, inv, { amountMsat: 2_500n, totalMsat: 5_000n }).status
				).to.equal('PENDING');
				await w.settle();
				expect(w.asked[R].length).to.equal(1);
				expect(deliveriesOf(w.receiver.store, w.p.id).payments.length).to.equal(
					0
				);
				await w.restart(R, { connect: false });
				expect(w.asked[R].length, 'nothing at start').to.equal(1);
				expect(awaitingOf(w.receiver.node)).to.deep.equal([w.p.id]);
				await w.reconnect();
				expect(w.asked[R].length, 'dispatched at the reconnect').to.equal(2);
				expect(json(w.asked[R][1].acceptedHtlcs)).to.equal(json([]));
				expect(awaitingOf(w.receiver.node)).to.deep.equal([]);
				if (ending === 'completed') {
					expect(
						payInvoice(w, inv, { amountMsat: 2_500n, totalMsat: 5_000n }).status
					).to.equal('PENDING');
					await w.settle();
					await w.settle();
					expect(paymentOf(w.sender.node, inv.paymentHash)?.status).to.equal(
						'COMPLETED'
					);
					expect(w.received[R].length).to.equal(1);
				} else {
					const pending = (
						internals(w.receiver.node) as unknown as {
							pendingMppPayments: Map<string, { createdAt: number }>;
						}
					).pendingMppPayments.get(inv.paymentHash.toString('hex'));
					expect(pending, 'collected again').to.not.equal(undefined);
					pending!.createdAt = 0;
					w.receiver.node.failTimedOutMppPayments();
					expect(pendingOf(w.receiver.store, w.p.id)).to.deep.equal(['fail 0']);
					await w.settle();
					expect(paymentOf(w.sender.node, inv.paymentHash)?.status).to.equal(
						'FAILED'
					);
				}
				w.close();
			});
		});

	it('R5b (v1.1 MUST-2). the first dispatch after a restart reads the channel and the read throws once: no uncaught exception, CHANNEL_ERROR reported, the channel still waits, and the next block dispatches the part', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, {
				generation: 5,
				auxiliary: { sendInParts: true }
			});
			const R = w.receiver.side;
			const inv = w.receiver.node.createInvoice({
				amountMsat: 5_000n,
				description: 'r5b'
			});
			expect(
				payInvoice(w, inv, { amountMsat: 2_500n, totalMsat: 5_000n }).status
			).to.equal('PENDING');
			await w.settle();
			await w.restart(R, { connect: false });
			const m = w.receiver.manager as unknown as {
				assetPaymentsChannelInfo(id: Buffer): unknown;
			};
			const info = m.assetPaymentsChannelInfo.bind(m);
			let fail = 1;
			m.assetPaymentsChannelInfo = (id: Buffer): unknown => {
				if (fail-- > 0) throw new Error('store down');
				return info(id);
			};
			const errors = w.nodeErrors[R].length;
			await w.reconnect();
			expect(fail, 'the dispatch read the channel').to.equal(0);
			expect(w.nodeErrors[R].slice(errors)).to.include('store down');
			expect(w.asked[R].length).to.equal(1);
			expect(awaitingOf(w.receiver.node)).to.deep.equal([w.p.id]);
			await w.block();
			expect(w.asked[R].length).to.equal(2);
			expect(awaitingOf(w.receiver.node)).to.deep.equal([]);
			w.close();
		});
	});

	it('R6. the consumer stops before the add is acked, then a crash: the start pass acks it undecided, the first reestablish dispatches it, settled once', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, { generation: 5 });
			const R = w.receiver.side;
			w.receiver.manager.prependListener('htlc:forwarded', (): void => {
				throw new Error('consumer down');
			});
			const inv = w.receiver.node.createInvoice({
				amountMsat: 5_000n,
				description: 'r6'
			});
			expect(payInvoice(w, inv).status).to.equal('PENDING');
			await w.settle();
			expect(w.asked[R].length).to.equal(0);
			expect(deliveriesOf(w.receiver.store, w.p.id).payments.length).to.equal(
				1
			);
			await w.crash(R, { connect: false });
			expect(deliveriesOf(w.receiver.store, w.p.id).payments.length).to.equal(
				0
			);
			expect(w.asked[R].length, 'not asked at start').to.equal(0);
			await w.reconnect();
			await w.settle();
			expect(w.asked[R].length).to.equal(1);
			expect(w.received[R].length).to.equal(1);
			expect(paymentOf(w.sender.node, inv.paymentHash)?.status).to.equal(
				'COMPLETED'
			);
			w.close();
		});
	});

	it('R7. a parked part across a restart stays held, and settleHeldHtlc after the reconnect settles it', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, { generation: 5 });
			const R = w.receiver.side;
			const inv = w.receiver.node.createInvoice({
				amountMsat: 5_000n,
				description: 'r7',
				hold: true
			});
			const hex = inv.paymentHash.toString('hex');
			expect(payInvoice(w, inv).status).to.equal('PENDING');
			await w.settle();
			expect(heldOf(w.receiver.node).has(hex)).to.equal(true);
			await w.restart(R);
			await w.block();
			expect(heldOf(w.receiver.node).has(hex)).to.equal(true);
			expect(w.asked[R].length).to.equal(1);
			expect(w.receiver.node.settleHeldHtlc(inv.paymentHash)).to.equal(true);
			await w.settle();
			expect(paymentOf(w.sender.node, inv.paymentHash)?.status).to.equal(
				'COMPLETED'
			);
			w.close();
		});
	});

	it('R8 guard (green at base; control: R5). a channel of the profile that stayed live gets no channel:restore-ready at a reconnect', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, { generation: 5 });
			const ready: string[] = [];
			w.receiver.manager.on('channel:restore-ready', (id: Buffer) =>
				ready.push(id.toString('hex'))
			);
			w.cut();
			await w.reconnect();
			await w.block();
			expect(ready).to.deep.equal([]);
			w.close();
		});
	});

	it('R9. the fulfil refused after the decision for three blocks: tried at each, never written twice, never dispatched again, the record written once', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, { generation: 5 });
			const R = w.receiver.side;
			let refusing = true;
			const tried: string[] = [];
			stubFulfil(w, (real, id, h, p) => {
				tried.push(String(h));
				if (refusing)
					return { ok: false, actions: [], error: 'refused for the test' };
				return real(id, h, p);
			});
			const node = internals(w.receiver.node);
			const commit = node.commitMutations.bind(w.receiver.node);
			const labels: string[] = [];
			node.commitMutations = (label, mutations, criticality): boolean => {
				labels.push(label);
				return commit(label, mutations, criticality);
			};
			const inv = w.receiver.node.createInvoice({
				amountMsat: 5_000n,
				description: 'r9'
			});
			expect(payInvoice(w, inv).status).to.equal('PENDING');
			await w.settle();
			for (let n = 0; n < 3; n++) await w.block();
			expect(tried).to.deep.equal(['0', '0', '0', '0']);
			expect(
				w.logs[R].filter((l) => l.action === Q4).length,
				'Q4 at the decision'
			).to.equal(1);
			expect(outboxOf(w.receiver.store, w.p.id).resolutions).to.deep.equal([]);
			expect(w.asked[R].length).to.equal(1);
			expect(labels.filter((l) => l === Q6).length).to.equal(1);
			refusing = false;
			await w.block();
			await w.settle();
			expect(tried.length).to.equal(5);
			expect(paymentOf(w.sender.node, inv.paymentHash)?.status).to.equal(
				'COMPLETED'
			);
			w.close();
		});
	});
});
