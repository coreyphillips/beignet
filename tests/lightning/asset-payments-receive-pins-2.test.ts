/**
 * #2187 Step 4b: more pins for the survivors of the worker's mutation
 * check (the worker's mutants-<head>.log names each), over an asset
 * channel of the private splice profile, in 4a's node world.
 *
 * - P7: the final hop dispatches no add this side resolved and none under
 *   another hash.
 * - P8: an add with a link is not dispatched.
 * - P9: a decided add delivered again is fulfilled, not asked again.
 * - P10: no fulfil of a decided HTLC past its expiry, delivered again or
 *   re-driven.
 * - P11: a hash whose record is not incoming is failed back with no
 *   decision written.
 * - P12: the decision drops the record's `unresolved`.
 * - P13: a fulfil that throws after the decision is logged, with no
 *   delivery fault.
 * - P14: `part`: a set part owed a fail, and a held part whose fail was
 *   admitted meanwhile.
 * - P15: a read that throws while a set is judged refuses it `channel`.
 * - P16: one info read per channel while a set's last part is dispatched.
 * - P26: a payment's one key on a channel whose read throws keeps the
 *   payment live in the never-sent pass.
 *
 * Texts are literals.
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import {
	hashOf,
	preimageOf,
	withPaymentsSwitch
} from './helpers/asset-payments-round';
import { pendingOf } from './helpers/asset-payments-outbox';
import {
	internals,
	payInvoice,
	peerAdd,
	profileNodePair,
	profileNodeWorld,
	recordLogs,
	type ILogged,
	type IProfileNodeWorld
} from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import type { ChannelResult } from '../../src/lightning/channel/types';
import type { IPaymentInfo } from '../../src/lightning/node/types';

type Private = {
	handleIncomingHtlc(c: Buffer, id: bigint, msat: bigint, hash: Buffer): void;
	fulfillPayment(
		c: Buffer,
		id: bigint,
		hash: Buffer,
		preimage: Buffer,
		declared: bigint,
		htlc: bigint
	): void;
	fulfillSettledProfileHtlcs(): void;
	profileAwaitingRestore: Set<string>;
	forwardedHtlcs: Map<string, unknown>;
	owedHeldForwardFailures: Map<string, unknown>;
	pendingMppPayments: Map<string, unknown>;
};
const priv = (w: IProfileNodeWorld): Private => w.node as unknown as Private;

/**
 * A node world whose host is counted and values a part at its onion's
 * amount. Without `verifyAtBuild` its restore pass is held (#2187 Step 7,
 * 7c), so its first dispatch waits for a block.
 */
async function countedWorld(
	s: Parameters<typeof profileNodeWorld>[0],
	verifyAtBuild: boolean
): Promise<{ w: IProfileNodeWorld; asked: Record<string, unknown>[] }> {
	const asked: Record<string, unknown>[] = [];
	const w = await profileNodeWorld(s, {
		generation: 5,
		verifyAtBuild,
		restoreHeld: !verifyAtBuild,
		auxiliary: {
			receiveInParts: true,
			valueIncomingHtlc: (c: Record<string, unknown>): bigint => {
				asked.push(c);
				return (c.hopPayload as { amountToForwardMsat: bigint })
					.amountToForwardMsat;
			}
		}
	});
	return { w, asked };
}

/** Replace the manager's fulfillHtlc with `f`, given the real one. */
function stubFulfil(
	w: IProfileNodeWorld,
	f: (
		real: (id: Buffer, h: bigint, p: Buffer) => ChannelResult,
		id: Buffer,
		h: bigint,
		p: Buffer
	) => ChannelResult
): void {
	const m = w.manager as unknown as {
		fulfillHtlc(id: Buffer, h: bigint, p: Buffer): ChannelResult;
	};
	const real = m.fulfillHtlc.bind(m);
	m.fulfillHtlc = (id, h, p): ChannelResult => f(real, id, h, p);
}

describe('Routed asset payments: more pins of the Step 4b mutation check (#2187 Step 4b, P7 to P16 and P26)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-receive-pins-2-');
	afterEach(() => s.release());

	it('P7. the final hop dispatches no add this side resolved and none under another hash', async () => {
		await withPaymentsSwitch(async () => {
			const { w, asked } = await countedWorld(s, false);
			const invs = [0, 1].map((n) =>
				w.node.createInvoice({ amountMsat: 5_000n, description: 'p7 ' + n })
			);
			for (const inv of invs)
				expect(
					peerAdd(w, { hash: inv.paymentHash, secret: inv.paymentSecret }).ok
				).to.equal(true);
			await w.settle();
			// Built with its restore pass held: the adds wait.
			expect(asked.length).to.equal(0);
			priv(w).profileAwaitingRestore.clear();
			expect(
				w.manager.failHtlc(w.p.channelId, 0n, Buffer.from('10070000', 'hex')).ok
			).to.equal(true);
			priv(w).handleIncomingHtlc(
				w.p.channelId,
				0n,
				1_000_000n,
				invs[0].paymentHash
			);
			priv(w).handleIncomingHtlc(w.p.channelId, 1n, 1_000_000n, hashOf(99));
			expect(asked.length).to.equal(0);
			priv(w).handleIncomingHtlc(
				w.p.channelId,
				1n,
				1_000_000n,
				invs[1].paymentHash
			);
			expect(asked.length).to.equal(1);
			w.close();
		});
	});

	it('P8. an add a forward link names is not dispatched', async () => {
		await withPaymentsSwitch(async () => {
			const { w, asked } = await countedWorld(s, true);
			const inv = w.node.createInvoice({
				amountMsat: 5_000n,
				description: 'p8'
			});
			const link = 'ee'.repeat(32) + ':offered-0';
			priv(w).forwardedHtlcs.set(link, {
				inChannelId: w.p.channelId,
				inHtlcId: 0n
			});
			expect(
				peerAdd(w, { hash: inv.paymentHash, secret: inv.paymentSecret }).ok
			).to.equal(true);
			await w.settle();
			priv(w).forwardedHtlcs.delete(link);
			expect(asked.length).to.equal(0);
			expect(pendingOf(w.store(w.N), w.p.id)).to.deep.equal([]);
			w.close();
		});
	});

	it('P9. a decided add delivered again (a later consumer threw) is fulfilled again, and the host is not asked again', async () => {
		await withPaymentsSwitch(async () => {
			const { w, asked } = await countedWorld(s, true);
			let fail = 1;
			w.manager.on('htlc:forwarded', (): void => {
				if (fail-- > 0) throw new Error('a later consumer stops');
			});
			const inv = w.node.createInvoice({
				amountMsat: 5_000n,
				description: 'p9'
			});
			expect(
				peerAdd(w, { hash: inv.paymentHash, secret: inv.paymentSecret }).ok
			).to.equal(true);
			await w.settle();
			expect(asked.length).to.equal(1);
			await w.block();
			await w.settle();
			expect(asked.length).to.equal(1);
			expect(
				internals(w.node).payments.get(inv.paymentHash.toString('hex'))?.status
			).to.equal('COMPLETED');
			w.close();
		});
	});

	it('P10. no fulfil of a decided HTLC once its expiry has passed, delivered again or re-driven', async () => {
		await withPaymentsSwitch(async () => {
			const { w } = await countedWorld(s, true);
			const tried: string[] = [];
			stubFulfil(w, (_real, _id, h) => {
				tried.push(String(h));
				return { ok: false, actions: [], error: 'refused for the test' };
			});
			const inv = w.node.createInvoice({
				amountMsat: 5_000n,
				description: 'p10'
			});
			const expiry = w.tip() + 144;
			expect(
				peerAdd(w, {
					hash: inv.paymentHash,
					secret: inv.paymentSecret,
					cltvExpiry: expiry
				}).ok
			).to.equal(true);
			await w.settle();
			expect(tried).to.deep.equal(['0']);
			internals(w.node).currentBlockHeight = expiry;
			priv(w).fulfillSettledProfileHtlcs();
			priv(w).handleIncomingHtlc(
				w.p.channelId,
				0n,
				1_000_000n,
				inv.paymentHash
			);
			expect(tried).to.deep.equal(['0']);
			internals(w.node).currentBlockHeight = w.tip();
			priv(w).fulfillSettledProfileHtlcs();
			expect(tried).to.deep.equal(['0', '0']);
			w.close();
		});
	});

	it('P11. a hash whose record is not incoming is failed back with no decision written', async () => {
		await withPaymentsSwitch(async () => {
			const { w } = await countedWorld(s, false);
			expect(
				peerAdd(w, { hash: hashOf(110), secret: Buffer.alloc(32, 9) }).ok
			).to.equal(true);
			await w.settle();
			const hex = hashOf(110).toString('hex');
			const outgoing = {
				paymentHash: hashOf(110),
				amountMsat: 5_000n,
				status: 'PENDING',
				direction: 'OUTGOING',
				createdAt: Date.now()
			} as unknown as IPaymentInfo;
			internals(w.node).payments.set(hex, outgoing);
			priv(w).fulfillPayment(
				w.p.channelId,
				0n,
				hashOf(110),
				preimageOf(110),
				5_000n,
				5_000n
			);
			expect(pendingOf(w.store(w.N), w.p.id)).to.deep.equal(['fail 0']);
			expect(outgoing.status).to.equal('PENDING');
			w.close();
		});
	});

	it("P12 and P13. the decision drops the record's `unresolved`; a fulfil that throws after it is logged, with no delivery fault, and received once", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, { generation: 5 });
			const R = w.receiver.side;
			const m = w.receiver.manager as unknown as {
				fulfillHtlc(id: Buffer, h: bigint, p: Buffer): ChannelResult;
			};
			const real = m.fulfillHtlc.bind(m);
			let fail = 1;
			m.fulfillHtlc = (id, h, p): ChannelResult => {
				if (fail-- > 0) throw new Error('the manager stops');
				return real(id, h, p);
			};
			const inv = w.receiver.node.createInvoice({
				amountMsat: 5_000n,
				description: 'p12'
			});
			const hex = inv.paymentHash.toString('hex');
			(
				internals(w.receiver.node).payments.get(hex) as unknown as {
					unresolved?: true;
				}
			).unresolved = true;
			expect(payInvoice(w, inv).status).to.equal('PENDING');
			await w.settle();
			const stored = w.receiver.store.loadPayment(hex)!;
			expect([stored.status, 'unresolved' in stored]).to.deep.equal([
				'COMPLETED',
				false
			]);
			expect(w.managerErrors[R]).to.deep.equal([]);
			expect(
				w.logs[R].filter((l) => l.action === 'asset_fulfill_not_admitted').map(
					(l) => l.data.error
				)
			).to.deep.equal(['the manager stops']);
			expect(w.received[R].length).to.equal(1);
			w.close();
		});
	});

	it('P14 (owed). a set whose first part is owed a fail is refused `part` with no record', async () => {
		await withPaymentsSwitch(async () => {
			const { w } = await countedWorld(s, true);
			const logs: ILogged[] = [];
			recordLogs(w.node, logs);
			const inv = w.node.createInvoice({
				amountMsat: 5_000n,
				description: 'p14 owed'
			});
			const part = (): boolean =>
				peerAdd(w, {
					hash: inv.paymentHash,
					secret: inv.paymentSecret,
					amountMsat: 2_500n,
					totalMsat: 5_000n
				}).ok;
			expect(part()).to.equal(true);
			await w.settle();
			priv(w).owedHeldForwardFailures.set(`${w.p.id}:0`, {
				inChannelIdHex: w.p.id,
				fail: (): boolean => false
			});
			expect(part()).to.equal(true);
			await w.settle();
			priv(w).owedHeldForwardFailures.delete(`${w.p.id}:0`);
			expect(
				logs
					.filter((l) => l.action === 'asset_set_not_settled')
					.map((l) => l.data.reason)
			).to.deep.equal(['part']);
			expect(
				w.store(w.N).loadPayment(inv.paymentHash.toString('hex'))?.status
			).to.equal('PENDING');
			w.close();
		});
	});

	it('P14 (resolved). a held part whose fail was admitted meanwhile is refused by settleHeldHtlc (Q2), with nothing written', async () => {
		await withPaymentsSwitch(async () => {
			const { w } = await countedWorld(s, true);
			const inv = w.node.createInvoice({
				amountMsat: 5_000n,
				description: 'p14 resolved',
				hold: true
			});
			expect(
				peerAdd(w, { hash: inv.paymentHash, secret: inv.paymentSecret }).ok
			).to.equal(true);
			await w.settle();
			w.p.link.hold((msg) => msg.from === w.N);
			expect(
				w.manager.failHtlc(w.p.channelId, 0n, Buffer.from('10070000', 'hex')).ok
			).to.equal(true);
			let message = 'returned';
			try {
				w.node.settleHeldHtlc(inv.paymentHash);
			} catch (e) {
				message = (e as Error).message;
			}
			expect(message).to.equal(
				'settleHeldHtlc: a part on a channel of the private splice profile cannot take its fulfil now; the parts stay held'
			);
			expect(
				w.store(w.N).loadPayment(inv.paymentHash.toString('hex'))?.status
			).to.equal('PENDING');
			w.p.link.clearRules();
			w.p.link.release();
			await w.settle();
			w.close();
		});
	});

	for (const where of ['profileFulfilRefusal', 'assetChannelPartsNotSettled'])
		it(`P15 (${where}). a read that throws while a set is judged refuses it \`channel\``, async () => {
			await withPaymentsSwitch(async () => {
				const { w } = await countedWorld(s, true);
				const logs: ILogged[] = [];
				recordLogs(w.node, logs);
				const inv = w.node.createInvoice({
					amountMsat: 5_000n,
					description: 'p15'
				});
				const part = (): boolean =>
					peerAdd(w, {
						hash: inv.paymentHash,
						secret: inv.paymentSecret,
						amountMsat: 2_500n,
						totalMsat: 5_000n
					}).ok;
				expect(part()).to.equal(true);
				await w.settle();
				const m = w.manager as unknown as Record<string, unknown>;
				const name =
					where === 'profileFulfilRefusal'
						? 'assetPaymentsChannelInfo'
						: 'assetPaymentsReceiving';
				const real = (m[name] as (...a: unknown[]) => unknown).bind(m);
				m[name] = (...a: unknown[]): unknown => {
					const stack = String(new Error().stack);
					if (
						stack.includes(where) &&
						(where === 'profileFulfilRefusal' ||
							!stack.includes('profileFulfilRefusal'))
					)
						throw new Error('store down');
					return real(...a);
				};
				expect(part()).to.equal(true);
				await w.settle();
				delete m[name];
				expect(
					logs
						.filter((l) => l.action === 'asset_set_not_settled')
						.map((l) => l.data.reason)
				).to.deep.equal(['channel']);
				w.close();
			});
		});

	it("P16 (v1.1 NIT-8). the dispatch of a set's last part reads the channel's info once for its units", async () => {
		await withPaymentsSwitch(async () => {
			const { w } = await countedWorld(s, true);
			const inv = w.node.createInvoice({
				amountMsat: 5_000n,
				description: 'p16'
			});
			const part = (): boolean =>
				peerAdd(w, {
					hash: inv.paymentHash,
					secret: inv.paymentSecret,
					amountMsat: 2_500n,
					totalMsat: 5_000n
				}).ok;
			expect(part()).to.equal(true);
			await w.settle();
			const m = w.manager as unknown as Record<string, unknown>;
			const real = (
				m.assetPaymentsChannelInfo as (...a: unknown[]) => unknown
			).bind(m);
			const callers: string[] = [];
			m.assetPaymentsChannelInfo = (...a: unknown[]): unknown => {
				const stack = String(new Error().stack);
				callers.push(
					stack.includes('receivedHtlcCarriesUnits') ? 'units' : 'other'
				);
				return real(...a);
			};
			expect(part()).to.equal(true);
			await w.settle();
			delete m.assetPaymentsChannelInfo;
			expect(callers.filter((c) => c === 'units').length).to.equal(1);
			expect(
				internals(w.node).payments.get(inv.paymentHash.toString('hex'))?.status
			).to.equal('COMPLETED');
			w.close();
		});
	});

	it("P26 (section 12). a payment's one key on a channel whose read throws keeps the payment live while its other key ends as never sent", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodeWorld(s, { generation: 5 });
			const FAKE_HEX = 'fc'.repeat(32);
			const m = w.manager as unknown as {
				assetPaymentsOffered(id: Buffer): unknown;
			};
			const offered = m.assetPaymentsOffered.bind(m);
			m.assetPaymentsOffered = (id: Buffer): unknown => {
				if (id.toString('hex') === FAKE_HEX) throw new Error('store down');
				return offered(id);
			};
			const node = internals(w.node);
			const hex = hashOf(120).toString('hex');
			const fakeKey = FAKE_HEX + ':offered-0';
			const realKey = w.p.id + ':offered-0';
			const payment = {
				paymentHash: hashOf(120),
				amountMsat: 5_000n,
				status: 'PENDING',
				direction: 'OUTGOING',
				createdAt: Date.now(),
				auxiliary: true,
				metadata: {
					_auxiliaryChannelId: w.p.id,
					_auxiliaryPartAmounts: JSON.stringify({
						[fakeKey]: '2500',
						[realKey]: '2500'
					})
				}
			} as unknown as IPaymentInfo;
			node.payments.set(hex, payment);
			node.htlcPaymentMap.set(fakeKey, hex);
			node.htlcPaymentMap.set(realKey, hex);
			await w.block();
			expect(node.htlcPaymentMap.has(realKey)).to.equal(false);
			expect(node.htlcPaymentMap.has(fakeKey)).to.equal(true);
			expect(node.payments.get(hex)?.status).to.equal('PENDING');
			w.close();
		});
	});
});
