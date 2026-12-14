/**
 * #2187 Step 4b, contract section 18 with v1.1: sets (`receiveInParts`)
 * over an asset channel of the private splice profile, and the never-sent
 * passes' containment (4a's NOTE-8).
 *
 * - M3 (5, 6): two parts, node to node: the second ask lists the first,
 *   the set's record is on disk before either fulfil, both fulfils go in
 *   one round, the sender completes once.
 * - M4: the set's completion refused with no record written, as
 *   asset_set_not_settled: `window` (Q5, v1.1 MUST-5), `expiry` and
 *   `channel`, in 4a's node world.
 * - M5: a mixed set, a profile part beside a stand-in overlay part from the
 *   same peer, settles as one (v1.1 NIT-4).
 * - M7: one of two parts, then failTimedOutMppPayments: mpp_timeout
 *   through the outbox, the sender's payment FAILED.
 * - M8: a payment's never-sent passes with assetPaymentsOffered throwing
 *   for one channel (section 12, v1.1 NIT-8). In the node world, which
 *   sends.
 *
 * No M6: v1.1 item 7 fails a plain HTLC of the profile back unasked (F3).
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
import { deliveryRecordsOf } from './helpers/asset-payments-delivery';
import {
	internals,
	payInvoice,
	peerAdd,
	profileNodePair,
	profileNodeWorld,
	recordLogs,
	stubReceiving,
	type ILogged,
	type IProfileNodeWorld
} from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { computeSharedSecrets } from '../../src/lightning/onion/sphinx-crypto';
import { decryptFailureMessage } from '../../src/lightning/onion/failures';
import { RecoveryCriticality } from '../../src/lightning/recovery/types';
import type { ChannelResult } from '../../src/lightning/channel/types';
import type { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import type { IPaymentInfo } from '../../src/lightning/node/types';

const SET_LOG = 'asset_set_not_settled';
const SET_COMMIT = 'commit a set of asset parts';
const INCORRECT_OR_UNKNOWN_PAYMENT_DETAILS = 0x4000 | 15;
const TEMPORARY_NODE_FAILURE = 0x2000 | 2;
const SESSION = Buffer.alloc(32, 0x42);

const json = (v: unknown): string =>
	JSON.stringify(v, (_k, x) =>
		typeof x === 'bigint'
			? String(x)
			: x && x.type === 'Buffer'
			? 'buf:' + Buffer.from(x.data).toString('hex')
			: x
	);
const paymentOf = (
	node: IProfileNodeWorld['node'],
	hash: Buffer
): IPaymentInfo | undefined =>
	internals(node).payments.get(hash.toString('hex'));

/** Each outbox record a store appends, decoded, with the stored record of `hash` then. */
function outboxAppends(
	store: SqliteStorage,
	id: string,
	hash: Buffer
): { changes: string[]; stored?: IPaymentInfo }[] {
	const initiator = store.loadFinalOpening(id)!.isInitiator;
	const into: { changes: string[]; stored?: IPaymentInfo }[] = [];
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
				stored: store.loadPayment(hash.toString('hex')) ?? undefined
			});
		return append(...a);
	};
	return into;
}

/** The labels of a node's commits. */
function commitLabels(node: IProfileNodeWorld['node']): string[] {
	const n = internals(node);
	const commit = n.commitMutations.bind(node);
	const labels: string[] = [];
	n.commitMutations = (label, mutations, criticality): boolean => {
		labels.push(label);
		return commit(label, mutations, criticality);
	};
	return labels;
}

/** The failures the peer manager is delivered, decrypted under peerAdd's session key. */
function peerFailures(w: IProfileNodeWorld): string[] {
	const into: string[] = [];
	const nodeKey = Buffer.from(w.p.nodeIds[w.N], 'hex');
	(
		w.peer as unknown as {
			on(e: string, f: (...a: unknown[]) => void): void;
		}
	).on('htlc:failed', (_c, id, reason, code): void => {
		if (code !== undefined) {
			into.push(`malformed ${String(id)} ${String(code)}`);
			return;
		}
		const read = decryptFailureMessage(
			computeSharedSecrets(SESSION, [nodeKey]).sharedSecrets,
			reason as Buffer
		);
		into.push(`failed ${String(id)} ${String(read?.failure.failureCode)}`);
	});
	return into;
}

/** A node world whose host values each part at its onion's amount, and collects sets. */
const setWorld = (
	s: Parameters<typeof profileNodeWorld>[0]
): ReturnType<typeof profileNodeWorld> =>
	profileNodeWorld(s, {
		generation: 5,
		verifyAtBuild: true,
		auxiliary: {
			receiveInParts: true,
			valueIncomingHtlc: (c: Record<string, unknown>): bigint =>
				(c.hopPayload as { amountToForwardMsat: bigint }).amountToForwardMsat
		}
	});

describe('Routed asset payments: sets received over the profile (#2187 Step 4b, section 18 with v1.1, M3 to M5, M7 and M8)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-receive-sets-');
	afterEach(() => s.release());

	for (const gen of [5, 6] as const)
		it(`M3 (${gen}). two parts node to node: the second ask lists the first, the record is on disk before either fulfil, both fulfils go in one round, the sender completes once`, async () => {
			await withPaymentsSwitch(async () => {
				const w = await profileNodePair(s, {
					generation: gen,
					auxiliary: { sendInParts: true }
				});
				const R = w.receiver.side;
				const inv = w.receiver.node.createInvoice({
					amountMsat: 5_000n,
					description: 'm3'
				});
				const appends = outboxAppends(
					w.receiver.store,
					w.p.id,
					inv.paymentHash
				);
				const sent: string[] = [];
				w.sender.node.on('payment:sent', (x: IPaymentInfo) =>
					sent.push(x.status)
				);
				expect(
					payInvoice(w, inv, { amountMsat: 2_500n, totalMsat: 5_000n }).status
				).to.equal('PENDING');
				await w.settle();
				expect(
					payInvoice(w, inv, { amountMsat: 2_500n, totalMsat: 5_000n }).status
				).to.equal('PENDING');
				await w.settle();
				await w.settle();
				expect(w.asked[R].length).to.equal(2);
				expect(json(w.asked[R][0].acceptedHtlcs)).to.equal(json([]));
				expect(json(w.asked[R][1].acceptedHtlcs)).to.equal(
					json([{ channelId: w.p.channelId, htlcId: 0n, amountMsat: 2_500n }])
				);
				// The record before either fulfil.
				expect(appends.map((a) => a.changes)).to.deep.equal([
					['fulfill 0'],
					['fulfill 1']
				]);
				for (const { stored } of appends) {
					expect([stored?.status, stored?.settledHtlcs]).to.deep.equal([
						'COMPLETED',
						[w.p.id + ':0', w.p.id + ':1']
					]);
					expect(
						JSON.parse(String(stored?.metadata?._auxiliaryReceivedParts))
					).to.deep.equal({
						[w.p.id + ':0']: '2500',
						[w.p.id + ':1']: '2500'
					});
				}
				// One round: the sender acks both fulfils at one height.
				const acks = deliveryRecordsOf(w.sender.store, w.p.id).filter(
					(r) => r.startsWith('ack') && !r.endsWith('outcomes')
				);
				expect(acks.length).to.equal(2);
				expect(acks[0].split('/')[0]).to.equal(acks[1].split('/')[0]);
				expect(sent).to.deep.equal(['COMPLETED']);
				expect(paymentOf(w.receiver.node, inv.paymentHash)?.status).to.equal(
					'COMPLETED'
				);
				expect(w.received[R].length).to.equal(1);
				w.close();
			});
		});

	it('M4 window (v1.1 MUST-5). the node offers an HTLC the peer leaves; two parts stay undelivered behind a throwing consumer until the offered HTLC is 18 blocks from its expiry; restarted, the set collected at the reconnect is refused `window` with no record, both fails in the outbox', async () => {
		await withPaymentsSwitch(async () => {
			const w = await setWorld(s);
			const inv = w.node.createInvoice({
				amountMsat: 5_000n,
				description: 'm4'
			});
			// The node's own HTLC, which the peer manager leaves.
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
			w.manager.prependListener('htlc:forwarded', (): void => {
				throw new Error('consumer down');
			});
			for (const n of [0, 1])
				expect(
					peerAdd(w, {
						hash: inv.paymentHash,
						secret: inv.paymentSecret,
						amountMsat: 2_500n,
						totalMsat: 5_000n
					}).ok,
					'part ' + n
				).to.equal(true);
			await w.settle();
			while (w.tip() < expiry - 18) await w.block();
			expect(expiry - w.tip()).to.equal(18);
			await w.restart({ connect: false });
			const logs: ILogged[] = [];
			recordLogs(w.node, logs);
			const labels = commitLabels(w.node);
			await w.p.reconnect();
			await w.settle();
			const refused = logs.filter((l) => l.action === SET_LOG);
			expect(refused.map((l) => [l.data.reason, l.data.parts])).to.deep.equal([
				['window', '2']
			]);
			expect(labels).to.not.include(SET_COMMIT);
			expect(
				w.store(w.N).loadPayment(inv.paymentHash.toString('hex'))?.status
			).to.equal('PENDING');
			// Both fails wait in the outbox: no round commits inside the window.
			await w.settle();
			expect(pendingOf(w.store(w.N), w.p.id)).to.deep.equal([
				'fail 0',
				'fail 1'
			]);
			w.close();
		});
	});

	it('M4 expiry. the node at its claim buffer from a collected part (its height set by hand, no block work): the set is refused `expiry` with incorrect_or_unknown_payment_details and no record', async () => {
		await withPaymentsSwitch(async () => {
			const w = await setWorld(s);
			const logs: ILogged[] = [];
			recordLogs(w.node, logs);
			const labels = commitLabels(w.node);
			const failures = peerFailures(w);
			const inv = w.node.createInvoice({
				amountMsat: 5_000n,
				description: 'm4e'
			});
			const tip = w.tip();
			expect(
				peerAdd(w, {
					hash: inv.paymentHash,
					secret: inv.paymentSecret,
					amountMsat: 2_500n,
					totalMsat: 5_000n,
					cltvExpiry: tip + 45
				}).ok
			).to.equal(true);
			await w.settle();
			internals(w.node).currentBlockHeight = tip + 45 - 18;
			expect(
				peerAdd(w, {
					hash: inv.paymentHash,
					secret: inv.paymentSecret,
					amountMsat: 2_500n,
					totalMsat: 5_000n,
					cltvExpiry: tip + 144
				}).ok
			).to.equal(true);
			await w.settle();
			internals(w.node).currentBlockHeight = tip;
			await w.settle();
			expect(
				logs.filter((l) => l.action === SET_LOG).map((l) => l.data.reason)
			).to.deep.equal(['expiry']);
			expect(labels).to.not.include(SET_COMMIT);
			expect(failures).to.deep.equal([
				`failed 0 ${INCORRECT_OR_UNKNOWN_PAYMENT_DETAILS}`,
				`failed 1 ${INCORRECT_OR_UNKNOWN_PAYMENT_DETAILS}`
			]);
			w.close();
		});
	});

	it('M4 channel. a channel that cannot take a fulfil now (now stubbed false): the set is refused `channel` with temporary_node_failure and no record', async () => {
		await withPaymentsSwitch(async () => {
			const w = await setWorld(s);
			const logs: ILogged[] = [];
			recordLogs(w.node, logs);
			const labels = commitLabels(w.node);
			const failures = peerFailures(w);
			const inv = w.node.createInvoice({
				amountMsat: 5_000n,
				description: 'm4c'
			});
			stubReceiving(w.manager, (id, original) => {
				const real = original(id);
				return real && { ...real, now: false };
			});
			for (const n of [0, 1])
				expect(
					peerAdd(w, {
						hash: inv.paymentHash,
						secret: inv.paymentSecret,
						amountMsat: 2_500n,
						totalMsat: 5_000n
					}).ok,
					'part ' + n
				).to.equal(true);
			await w.settle();
			await w.settle();
			expect(
				logs.filter((l) => l.action === SET_LOG).map((l) => l.data.reason)
			).to.deep.equal(['channel']);
			expect(labels).to.not.include(SET_COMMIT);
			expect(failures).to.deep.equal([
				`failed 0 ${TEMPORARY_NODE_FAILURE}`,
				`failed 1 ${TEMPORARY_NODE_FAILURE}`
			]);
			w.close();
		});
	});

	it('M5 (v1.1 NIT-4). a profile part beside a stand-in overlay part from the same peer settles as one set: the record lists both before either fulfil', async () => {
		await withPaymentsSwitch(async () => {
			const w = await setWorld(s);
			const FAKE = Buffer.alloc(32, 0xfa);
			const peer = w.p.nodeIds[w.P];
			const inv = w.node.createInvoice({
				amountMsat: 5_000n,
				description: 'm5'
			});
			const hex = inv.paymentHash.toString('hex');
			const entry = {
				id: 7n,
				direction: 'RECEIVED',
				state: 'COMMITTED',
				amountMsat: 1_000_000n,
				paymentHash: inv.paymentHash,
				cltvExpiry: w.tip() + 144,
				onionRoutingPacket: Buffer.alloc(1366),
				addLocallyRevoked: true,
				addRemotelyRevoked: true,
				auxiliaryAmount: 3n
			};
			const fake = {
				getFullState: (): unknown => ({
					channelId: FAKE,
					state: 'NORMAL',
					htlcs: new Map([['received-7', entry]]),
					auxiliaryState: {}
				}),
				getState: (): string => 'NORMAL',
				canFulfillHtlc: (): boolean => true,
				auxiliaryFulfilRefusal: (): null => null
			};
			const m = w.manager as unknown as {
				getChannel(id: Buffer): unknown;
				getPeerForChannel(id: Buffer): string | undefined;
				fulfillHtlc(id: Buffer, h: bigint, p: Buffer): ChannelResult;
			};
			const getChannel = m.getChannel.bind(m);
			m.getChannel = (id: Buffer): unknown =>
				id.equals(FAKE) ? fake : getChannel(id);
			const getPeer = m.getPeerForChannel.bind(m);
			m.getPeerForChannel = (id: Buffer): string | undefined =>
				id.equals(FAKE) ? peer : getPeer(id);
			const fulfil = m.fulfillHtlc.bind(m);
			const fulfils: string[] = [];
			m.fulfillHtlc = (id, h, p): ChannelResult => {
				fulfils.push(
					`${id.equals(FAKE) ? 'overlay' : 'profile'} ${String(h)} ${String(
						w.store(w.N).loadPayment(hex)?.status
					)}`
				);
				return fulfil(id, h, p);
			};
			// The overlay part, already collected.
			(
				internals(w.node) as unknown as {
					pendingMppPayments: Map<string, unknown>;
				}
			).pendingMppPayments.set(hex, {
				paymentSecret: inv.paymentSecret,
				totalMsat: 5_000n,
				receivedParts: [
					{
						partIndex: 0,
						channelId: FAKE,
						htlcId: 7n,
						amountMsat: 2_500n,
						htlcAmountMsat: 1_000_000n,
						status: 'PENDING'
					}
				],
				createdAt: Date.now()
			});
			expect(
				peerAdd(w, {
					hash: inv.paymentHash,
					secret: inv.paymentSecret,
					amountMsat: 2_500n,
					totalMsat: 5_000n
				}).ok
			).to.equal(true);
			await w.settle();
			expect(fulfils).to.deep.equal([
				'overlay 7 COMPLETED',
				'profile 0 COMPLETED'
			]);
			const stored = w.store(w.N).loadPayment(hex)!;
			expect(stored.settledHtlcs).to.deep.equal([
				FAKE.toString('hex') + ':7',
				w.p.id + ':0'
			]);
			expect(
				JSON.parse(String(stored.metadata?._auxiliaryReceivedParts))
			).to.deep.equal({
				[FAKE.toString('hex') + ':7']: '2500',
				[w.p.id + ':0']: '2500'
			});
			expect(paymentOf(w.node, inv.paymentHash)?.status).to.equal('COMPLETED');
			w.close();
		});
	});

	it('M7. one of two parts, then failTimedOutMppPayments: mpp_timeout through the outbox, and the sender FAILED', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, {
				generation: 5,
				auxiliary: { sendInParts: true }
			});
			const inv = w.receiver.node.createInvoice({
				amountMsat: 5_000n,
				description: 'm7'
			});
			const hex = inv.paymentHash.toString('hex');
			expect(
				payInvoice(w, inv, { amountMsat: 2_500n, totalMsat: 5_000n }).status
			).to.equal('PENDING');
			await w.settle();
			const pending = (
				internals(w.receiver.node) as unknown as {
					pendingMppPayments: Map<string, { createdAt: number }>;
				}
			).pendingMppPayments.get(hex);
			expect(pending, 'the part is collected').to.not.equal(undefined);
			pending!.createdAt = 0;
			w.receiver.node.failTimedOutMppPayments();
			expect(pendingOf(w.receiver.store, w.p.id)).to.deep.equal(['fail 0']);
			await w.settle();
			await w.settle();
			expect(paymentOf(w.sender.node, inv.paymentHash)?.status).to.equal(
				'FAILED'
			);
			expect(paymentOf(w.receiver.node, inv.paymentHash)?.status).to.equal(
				'PENDING'
			);
			w.close();
		});
	});

	it("M8 (section 12, v1.1 NIT-8). assetPaymentsOffered throwing for one channel: the never-sent pass keeps that channel's key, read once, and ends the other's; the report skips the throwing key and tells it at the next block", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodeWorld(s, { generation: 5 });
			const FAKE = Buffer.alloc(32, 0xfb);
			const FAKE_HEX = FAKE.toString('hex');
			const peer = w.p.nodeIds[w.P];
			const m = w.manager as unknown as {
				assetPaymentsOffered(id: Buffer): unknown;
				getPeerForChannel(id: Buffer): string | undefined;
			};
			const offered = m.assetPaymentsOffered.bind(m);
			const throwing = new Set<string>();
			const reads: string[] = [];
			m.assetPaymentsOffered = (id: Buffer): unknown => {
				const hex = id.toString('hex');
				reads.push(hex === FAKE_HEX ? 'fake' : 'real');
				if (throwing.has(hex)) throw new Error('store down');
				return hex === FAKE_HEX
					? { htlcs: [], nextLocalHtlcId: 0n }
					: offered(id);
			};
			const getPeer = m.getPeerForChannel.bind(m);
			m.getPeerForChannel = (id: Buffer): string | undefined =>
				id.equals(FAKE) ? peer : getPeer(id);
			const node = internals(w.node);
			const record = (
				n: number,
				metadata: Record<string, string>,
				mapped: string[]
			): void => {
				const hex = hashOf(n).toString('hex');
				const payment = {
					paymentHash: hashOf(n),
					amountMsat: 5_000n,
					status: 'PENDING',
					direction: 'OUTGOING',
					createdAt: Date.now(),
					auxiliary: true,
					metadata: { _auxiliaryChannelId: w.p.id, ...metadata }
				} as unknown as IPaymentInfo;
				node.payments.set(hex, payment);
				for (const key of mapped) node.htlcPaymentMap.set(key, hex);
				expect(
					node.commitMutations(
						'test record',
						[
							{ type: 'payment_state', paymentHash: hex, payment },
							...mapped.map((key) => ({
								type: 'htlc_payment_mapping',
								htlcKey: key,
								paymentHash: hex
							}))
						],
						RecoveryCriticality.SafetyCritical
					)
				).to.equal(true);
			};
			// The drop pass: the fake channel's key (two of them) throws; the
			// real channel's key, never sent, ends.
			const fakeKeys = [FAKE_HEX + ':offered-0', FAKE_HEX + ':offered-1'];
			const realKey = w.p.id + ':offered-0';
			record(
				1,
				{
					_auxiliaryPartAmounts: JSON.stringify({
						[fakeKeys[0]]: '1000',
						[fakeKeys[1]]: '1500',
						[realKey]: '2500'
					})
				},
				[...fakeKeys, realKey]
			);
			throwing.add(FAKE_HEX);
			reads.length = 0;
			await w.block();
			const one = paymentOf(w.node, hashOf(1))!;
			expect(one.status).to.equal('PENDING');
			expect(
				JSON.parse(String(one.metadata?._auxiliaryPartAmounts))
			).to.deep.equal({
				[fakeKeys[0]]: '1000',
				[fakeKeys[1]]: '1500'
			});
			expect(node.htlcPaymentMap.has(realKey)).to.equal(false);
			expect(fakeKeys.map((k) => node.htlcPaymentMap.has(k))).to.deep.equal([
				true,
				true
			]);
			// The fake channel read once a key by the block's pass of mapped
			// parts (4a's, a throw caught per key), and once by the drop
			// pass for both its keys (v1.1 NIT-8).
			expect(reads.filter((r) => r === 'fake').length).to.equal(3);
			// The report: the real channel's key throws, the fake one's is told,
			// and the real one's is told at the next block.
			throwing.clear();
			const told = (): string[] =>
				w.outcomes
					.filter(
						(c) =>
							c.outcome === 'never-sent' &&
							(c.paymentHash as Buffer).equals(hashOf(2))
					)
					.map((c) => ((c.channelId as Buffer).equals(FAKE) ? 'fake' : 'real'));
			record(
				2,
				{
					_auxiliaryNeverSent: JSON.stringify({
						[w.p.id + ':offered-5']: '2500',
						[FAKE_HEX + ':offered-5']: '2500'
					})
				},
				[]
			);
			throwing.add(w.p.id);
			await w.block();
			expect(told()).to.deep.equal(['fake']);
			expect(
				Object.keys(
					JSON.parse(
						String(paymentOf(w.node, hashOf(2))!.metadata?._auxiliaryNeverSent)
					)
				)
			).to.deep.equal([w.p.id + ':offered-5']);
			throwing.clear();
			await w.block();
			expect(told()).to.deep.equal(['fake', 'real']);
			expect(
				paymentOf(w.node, hashOf(2))!.metadata?._auxiliaryNeverSent
			).to.equal(undefined);
			w.close();
		});
	});
});
