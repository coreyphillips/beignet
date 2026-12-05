/**
 * #2187 Step 4b, contract section 18 with v1.1: holds over an asset channel
 * of the private splice profile.
 *
 * - D1 (5, 6): parked with hold:accepted, then settleHeldHtlc: the record
 *   COMPLETED and the preimage on disk when the fulfil is appended.
 * - D2: the settle refused with Q2 (the window, and now stubbed false),
 *   nothing written and the part held; it passes once the peer fails the
 *   HTLC in the window. In 4a's node world.
 * - D3: a parked part stays held across blocks, and is cancelled at 19
 *   blocks before its expiry through the outbox.
 * - D4: cancelHeldHtlc through the outbox.
 * - D5 (v1.1 MUST-3): a held settle whose fulfil throws once: the next
 *   block admits it, hold:settled once, nothing cancels it.
 * - D5b (v1.1 MUST-3, the worker's): a part held with its COMPLETED record
 *   (the stop between the record and the held map, by hand) while the
 *   re-drive cannot read the channel: neither the cancel nor the give-up
 *   meets it at 19 or 18.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import {
	ASSET,
	hashOf,
	readIntent,
	withPaymentsSwitch
} from './helpers/asset-payments-round';
import { changeText, pendingOf } from './helpers/asset-payments-outbox';
import {
	internals,
	payInvoice,
	peerAdd,
	profileNodePair,
	profileNodeWorld,
	stubReceiving,
	type IProfileNodePair
} from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import type { ChannelResult } from '../../src/lightning/channel/types';
import type { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import type { IPaymentInfo } from '../../src/lightning/node/types';

const Q2 =
	'settleHeldHtlc: a part on a channel of the private splice profile cannot take its fulfil now; the parts stay held';
const Q4 = 'asset_fulfill_not_admitted';
const INCORRECT_OR_UNKNOWN_PAYMENT_DETAILS = 0x4000 | 15;

type Node = IProfileNodePair['receiver']['node'];
const paymentOf = (node: Node, hash: Buffer): IPaymentInfo | undefined =>
	internals(node).payments.get(hash.toString('hex'));
const heldOf = (node: Node): Map<string, unknown[]> =>
	(node as unknown as { heldHtlcs: Map<string, unknown[]> }).heldHtlcs;
const hex8 = (b: Buffer): string => b.toString('hex').slice(0, 8);

/** Each outbox record a store appends, decoded, with the stored record and preimage of `hash` then. */
function outboxAppends(
	store: SqliteStorage,
	id: string,
	hash: Buffer
): { changes: string[]; stored?: IPaymentInfo; preimage: boolean }[] {
	const initiator = store.loadFinalOpening(id)!.isInitiator;
	const hex = hash.toString('hex');
	const into: {
		changes: string[];
		stored?: IPaymentInfo;
		preimage: boolean;
	}[] = [];
	const own = store as unknown as {
		appendAssetSpliceEvent(...a: unknown[]): unknown;
	};
	const append = own.appendAssetSpliceEvent.bind(store);
	own.appendAssetSpliceEvent = (...a: unknown[]): unknown => {
		const record = a[2] as { kind?: string; bytes?: string };
		if (a[0] === id && record?.kind === 'asset-update-outbox')
			into.push({
				changes: readIntent(
					id,
					initiator,
					Buffer.from(record.bytes!, 'hex')
				).changes.map(changeText),
				stored: store.loadPayment(hex) ?? undefined,
				preimage: store.loadPreimage(hex) !== null
			});
		return append(...a);
	};
	return into;
}

/**
 * A node's hold events, as "<name> <state> <htlcCount> <auxiliary>" (a
 * cancel's reason and htlcsFailed in place of the state and count).
 */
function holdEvents(node: Node): string[] {
	const into: string[] = [];
	for (const name of ['hold:accepted', 'hold:settled', 'hold:cancelled'])
		node.on(
			name as never,
			((e: {
				state?: string;
				htlcCount?: number;
				htlcsFailed?: number;
				reason?: string;
				auxiliary?: true;
			}) =>
				into.push(
					`${name} ${String(e.state ?? e.reason)} ${String(
						e.htlcCount ?? e.htlcsFailed
					)} ${String(e.auxiliary)}`
				)) as never
		);
	return into;
}

/** The labels of a node's commits. */
function commitLabels(node: Node): string[] {
	const n = internals(node);
	const commit = n.commitMutations.bind(node);
	const labels: string[] = [];
	n.commitMutations = (label, mutations, criticality): boolean => {
		labels.push(label);
		return commit(label, mutations, criticality);
	};
	return labels;
}

/** settleHeldHtlc's answer, or its throw as text. */
function settle(node: Node, hash: Buffer): string {
	try {
		return 'returned ' + String(node.settleHeldHtlc(hash));
	} catch (e) {
		return (e as Error).message;
	}
}

describe('Routed asset payments: holds over the profile (#2187 Step 4b, section 18 with v1.1, D1 to D5 and D5b)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-receive-holds-');
	afterEach(() => s.release());

	for (const gen of [5, 6] as const)
		it(`D1 (${gen}). parked with hold:accepted (auxiliary), then settleHeldHtlc: the record COMPLETED and the preimage on disk when the fulfil is appended; hold:settled and the sender COMPLETED`, async () => {
			await withPaymentsSwitch(async () => {
				const w = await profileNodePair(s, { generation: gen });
				const R = w.receiver.side;
				const events = holdEvents(w.receiver.node);
				const inv = w.receiver.node.createInvoice({
					amountMsat: 5_000n,
					description: 'd1',
					hold: true
				});
				const appends = outboxAppends(
					w.receiver.store,
					w.p.id,
					inv.paymentHash
				);
				expect(payInvoice(w, inv).status).to.equal('PENDING');
				await w.settle();
				expect(events).to.deep.equal(['hold:accepted ACCEPTED 1 true']);
				expect(w.asked[R].length).to.equal(1);
				expect(appends).to.deep.equal([]);
				expect(settle(w.receiver.node, inv.paymentHash)).to.equal(
					'returned true'
				);
				expect(appends.map((a) => [a.changes, a.preimage])).to.deep.equal([
					[['fulfill 0'], true]
				]);
				const stored = appends[0].stored!;
				expect([
					stored.status,
					stored.settledHtlcs,
					stored.auxiliary
				]).to.deep.equal(['COMPLETED', [w.p.id + ':0'], true]);
				await w.settle();
				expect(events).to.deep.equal([
					'hold:accepted ACCEPTED 1 true',
					'hold:settled SETTLED 1 true'
				]);
				expect(paymentOf(w.sender.node, inv.paymentHash)?.status).to.equal(
					'COMPLETED'
				);
				expect(w.received[R]).to.deep.equal([hex8(inv.paymentHash)]);
				w.close();
			});
		});

	it('D2. settleHeldHtlc throws Q2 with nothing written and the part held: the node offered an HTLC the peer leaves, 18 blocks from its expiry, and with now stubbed false; it settles once the peer fails that HTLC', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodeWorld(s, {
				generation: 5,
				verifyAtBuild: true,
				auxiliary: {
					valueIncomingHtlc: (c: Record<string, unknown>): bigint =>
						(c.hopPayload as { amountToForwardMsat: bigint })
							.amountToForwardMsat
				}
			});
			const events = holdEvents(w.node);
			const inv = w.node.createInvoice({
				amountMsat: 5_000n,
				description: 'd2',
				hold: true
			});
			const offered = w.node.sendPaymentToRoute(
				{
					hops: [
						{
							pubkey: Buffer.from(w.p.nodeIds[w.P], 'hex'),
							shortChannelId: Buffer.alloc(8, 1),
							amountToForwardMsat: 5_000n,
							outgoingCltvValue: 45
						}
					]
				},
				hashOf(9),
				45,
				Buffer.alloc(32, 2),
				undefined,
				undefined,
				undefined,
				undefined,
				{
					assetPayment: {
						channelId: w.p.channelId,
						wireAmountMsat: 1_000_000n,
						customRecords: new Map(),
						allocations: [{ assetId: ASSET, units: 7n }]
					}
				} as never
			);
			expect(offered.status).to.equal('PENDING');
			await w.settle();
			const expiry = w.tip() + 45;
			expect(
				peerAdd(w, { hash: inv.paymentHash, secret: inv.paymentSecret }).ok
			).to.equal(true);
			await w.settle();
			expect(events).to.deep.equal(['hold:accepted ACCEPTED 1 true']);
			while (w.tip() < expiry - 18) await w.block();
			const labels = commitLabels(w.node);
			const hex = inv.paymentHash.toString('hex');
			// The window.
			expect(settle(w.node, inv.paymentHash)).to.equal(Q2);
			// The channel not taking a fulfil now.
			stubReceiving(w.manager, (id, original) => {
				const real = original(id);
				return real && { ...real, now: false };
			});
			expect(settle(w.node, inv.paymentHash)).to.equal(Q2);
			delete (w.manager as unknown as Record<string, unknown>)
				.assetPaymentsReceiving;
			expect(labels).to.deep.equal([]);
			expect(heldOf(w.node).get(hex)?.length).to.equal(1);
			expect(w.store(w.N).loadPayment(hex)?.status).to.equal('PENDING');
			expect(pendingOf(w.store(w.N), w.p.id)).to.deep.equal([]);
			// The peer fails the node's HTLC: its round leaves the window.
			expect(
				w.peer.failHtlc(w.p.channelId, 0n, Buffer.from('10070000', 'hex')).ok
			).to.equal(true);
			await w.settle();
			await w.settle();
			expect(settle(w.node, inv.paymentHash)).to.equal('returned true');
			expect(w.store(w.N).loadPayment(hex)?.status).to.equal('COMPLETED');
			expect(events).to.deep.equal([
				'hold:accepted ACCEPTED 1 true',
				'hold:settled SETTLED 1 true'
			]);
			w.close();
		});
	});

	it('D3. a parked part stays held across blocks; at 19 blocks before its expiry it is cancelled through the outbox, the invoice ends cancelled, and the fail commits', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, { generation: 5 });
			const events = holdEvents(w.receiver.node);
			const inv = w.receiver.node.createInvoice({
				amountMsat: 5_000n,
				description: 'd3',
				hold: true
			});
			const hex = inv.paymentHash.toString('hex');
			expect(payInvoice(w, inv, { cltvDelta: 50 }).status).to.equal('PENDING');
			await w.settle();
			const expiry = w.tip() + 50;
			expect(events).to.deep.equal(['hold:accepted ACCEPTED 1 true']);
			await w.block();
			expect(heldOf(w.receiver.node).has(hex), 'held after a block').to.equal(
				true
			);
			while (w.tip() < expiry - 20) await w.block();
			expect(heldOf(w.receiver.node).has(hex), 'held at 20').to.equal(true);
			expect(events.length).to.equal(1);
			await w.block();
			expect(expiry - w.tip()).to.equal(19);
			expect(heldOf(w.receiver.node).has(hex), 'cancelled at 19').to.equal(
				false
			);
			expect(events).to.deep.equal([
				'hold:accepted ACCEPTED 1 true',
				'hold:cancelled expiry-scan 1 true'
			]);
			await w.settle();
			expect(paymentOf(w.sender.node, inv.paymentHash)?.status).to.equal(
				'FAILED'
			);
			expect(pendingOf(w.receiver.store, w.p.id)).to.deep.equal([]);
			w.close();
		});
	});

	it('D4. cancelHeldHtlc on a profile part fails it incorrect_or_unknown_payment_details through the outbox, and the sender FAILED', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, { generation: 5 });
			const inv = w.receiver.node.createInvoice({
				amountMsat: 5_000n,
				description: 'd4',
				hold: true
			});
			expect(payInvoice(w, inv).status).to.equal('PENDING');
			await w.settle();
			expect(w.receiver.node.cancelHeldHtlc(inv.paymentHash)).to.equal(true);
			expect(pendingOf(w.receiver.store, w.p.id)).to.deep.equal(['fail 0']);
			await w.settle();
			const sender = paymentOf(w.sender.node, inv.paymentHash);
			expect([sender?.status, sender?.failureCode]).to.deep.equal([
				'FAILED',
				INCORRECT_OR_UNKNOWN_PAYMENT_DETAILS
			]);
			w.close();
		});
	});

	it('D5 (v1.1 MUST-3). a held settle whose fulfil throws once, with no stop: Q4 logged, the next block admits it, hold:settled fires once, nothing cancels it at 19 or 18', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, { generation: 5 });
			const R = w.receiver.side;
			const events = holdEvents(w.receiver.node);
			const m = w.receiver.manager as unknown as {
				fulfillHtlc(id: Buffer, h: bigint, p: Buffer): ChannelResult;
			};
			const fulfil = m.fulfillHtlc.bind(m);
			let fail = 1;
			m.fulfillHtlc = (id, h, p): ChannelResult => {
				if (fail-- > 0) throw new Error('the manager stops');
				return fulfil(id, h, p);
			};
			const inv = w.receiver.node.createInvoice({
				amountMsat: 5_000n,
				description: 'd5',
				hold: true
			});
			expect(payInvoice(w, inv, { cltvDelta: 50 }).status).to.equal('PENDING');
			await w.settle();
			const expiry = w.tip() + 50;
			expect(settle(w.receiver.node, inv.paymentHash)).to.equal(
				'returned true'
			);
			expect(
				w.logs[R].filter((l) => l.action === Q4).map((l) => l.data.error)
			).to.deep.equal(['the manager stops']);
			expect(pendingOf(w.receiver.store, w.p.id)).to.deep.equal([]);
			await w.block();
			await w.settle();
			expect(paymentOf(w.sender.node, inv.paymentHash)?.status).to.equal(
				'COMPLETED'
			);
			while (w.tip() < expiry - 18) await w.block();
			expect(events).to.deep.equal([
				'hold:accepted ACCEPTED 1 true',
				'hold:settled SETTLED 1 true'
			]);
			w.close();
		});
	});

	it('D5b (v1.1 MUST-3). a part held with its COMPLETED record, unbound and then bound to its settle, while the re-drive cannot read the channel: no cancel at 19 and no give-up at 18', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, { generation: 5 });
			const events = holdEvents(w.receiver.node);
			const inv = w.receiver.node.createInvoice({
				amountMsat: 5_000n,
				description: 'd5b',
				hold: true
			});
			const hex = inv.paymentHash.toString('hex');
			expect(payInvoice(w, inv, { cltvDelta: 50 }).status).to.equal('PENDING');
			await w.settle();
			const expiry = w.tip() + 50;
			// The record as the settle's step 2 writes it, the part still held:
			// a stop between the two.
			const node = internals(w.receiver.node);
			const record = node.payments.get(hex)!;
			Object.assign(record, {
				status: 'COMPLETED',
				preimage: node.preimages.get(hex),
				completedAt: Date.now(),
				settledHtlcs: [w.p.id + ':0'],
				auxiliary: true
			});
			expect(
				node.commitMutations('test record', [
					{ type: 'payment_state', paymentHash: hex, payment: record }
				])
			).to.equal(true);
			// The channel's info cannot be read: no re-drive reaches the part.
			const m = w.receiver.manager as unknown as Record<string, unknown>;
			m.assetPaymentsChannelInfo = (): never => {
				throw new Error('store down');
			};
			while (w.tip() < expiry - 19) await w.block();
			expect(heldOf(w.receiver.node).has(hex), 'not cancelled at 19').to.equal(
				true
			);
			// Bound to its settle, nothing resolved: no give-up at 18.
			(
				w.receiver.node as unknown as {
					heldResolutions: Map<string, unknown>;
				}
			).heldResolutions.set(hex, {
				outcome: 'settle',
				resolved: [],
				auxiliary: true
			});
			const retry = (w.receiver.node as unknown as { settleHeldHtlc: unknown })
				.settleHeldHtlc;
			(
				w.receiver.node as unknown as { settleHeldHtlc: unknown }
			).settleHeldHtlc = (): never => {
				throw new Error('store down');
			};
			await w.block();
			expect(expiry - w.tip()).to.equal(18);
			expect(heldOf(w.receiver.node).has(hex), 'not given up at 18').to.equal(
				true
			);
			expect(events).to.deep.equal(['hold:accepted ACCEPTED 1 true']);
			expect(pendingOf(w.receiver.store, w.p.id)).to.deep.equal([]);
			expect(node.preimages.has(hex)).to.equal(true);
			(
				w.receiver.node as unknown as { settleHeldHtlc: unknown }
			).settleHeldHtlc = retry;
			w.close();
		});
	});
});
