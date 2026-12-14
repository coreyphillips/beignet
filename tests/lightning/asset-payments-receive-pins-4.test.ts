/**
 * #2187 Step 4b: pins of the diff review's fixes, over an asset channel of
 * the private splice profile, node to node.
 *
 * - P27: a held settle whose units read throws after its decision commits
 *   leaves nothing marked resolving: the cancel refuses the COMPLETED hash
 *   and the next block admits the fulfil (section 6, v1.1 MUST-3).
 * - P28: a cancel whose units read throws leaves nothing marked resolving:
 *   it is asked again and fails the part (section 9).
 * - P29: a set whose first fulfil throws after its record commits fires
 *   payment:received and invoice:settled, and the next block admits that
 *   fulfil (section 5, as v1.1 SHOULD-1 for a single HTLC).
 * - P30: a parked part restarted inside its final CLTV is not dispatched
 *   again at the first reestablish (section 7: the first dispatch skips a
 *   held HTLC).
 * - P31: an mpp_timeout fail refused once stays owed, with its secret, and
 *   the next block's owed retry admits it (section 5; section 9's skip of
 *   an HTLC owed a fail).
 *
 * Texts are literals.
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { readIntent, withPaymentsSwitch } from './helpers/asset-payments-round';
import { changeText } from './helpers/asset-payments-outbox';
import {
	internals,
	payInvoice,
	profileNodePair,
	type IProfileNodePair
} from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import type { ChannelResult } from '../../src/lightning/channel/types';
import type { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import type { IPaymentInfo } from '../../src/lightning/node/types';

type Node = IProfileNodePair['receiver']['node'];
type Private = {
	heldHtlcs: Map<string, unknown[]>;
	resolvingHeldHtlcs: Set<string>;
	pendingMppPayments: Map<string, { createdAt: number }>;
	owedHeldForwardFailures: Map<string, unknown>;
	receivedHtlcSharedSecrets: Map<string, Buffer>;
};
const priv = (node: Node): Private => node as unknown as Private;
const paymentOf = (node: Node, hash: Buffer): IPaymentInfo | undefined =>
	internals(node).payments.get(hash.toString('hex'));

/** Every outbox change a store appends for a channel, as text. */
function appended(store: SqliteStorage, id: string): string[] {
	const initiator = store.loadFinalOpening(id)!.isInitiator;
	const into: string[] = [];
	const own = store as unknown as {
		appendAssetSpliceEvent(...a: unknown[]): unknown;
	};
	const append = own.appendAssetSpliceEvent.bind(store);
	own.appendAssetSpliceEvent = (...a: unknown[]): unknown => {
		const record = a[2] as { kind?: string; bytes?: string };
		if (a[0] === id && record?.kind === 'asset-update-outbox')
			into.push(
				...readIntent(
					id,
					initiator,
					Buffer.from(record.bytes!, 'hex')
				).changes.map(changeText)
			);
		return append(...a);
	};
	return into;
}

/** The receiver manager's info read throws once, at its `nth` call from now. */
function infoThrowsAt(w: IProfileNodePair, nth: number): void {
	const m = w.receiver.manager as unknown as Record<string, unknown>;
	const real = (m.assetPaymentsChannelInfo as (id: Buffer) => unknown).bind(
		w.receiver.manager
	);
	let calls = 0;
	m.assetPaymentsChannelInfo = (id: Buffer): unknown => {
		if (++calls === nth) throw new Error('store busy');
		return real(id);
	};
}

/** A call's answer, or its throw as text. */
function attempt(f: () => unknown): string {
	try {
		return 'returned ' + String(f());
	} catch (e) {
		return 'threw ' + (e as Error).message;
	}
}

describe('Routed asset payments: receive pins of the diff review (#2187 Step 4b, P27 to P30)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-receive-pins-4-');
	afterEach(() => s.release());

	it('P27. a held settle whose units read throws after the decision commits marks nothing resolving: the cancel refuses the COMPLETED hash, and the next block admits the fulfil', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, { generation: 5 });
			const inv = w.receiver.node.createInvoice({
				amountMsat: 5_000n,
				description: 'p27',
				hold: true
			});
			const hex = inv.paymentHash.toString('hex');
			expect(payInvoice(w, inv, { cltvDelta: 60 }).status).to.equal('PENDING');
			await w.settle();
			const changes = appended(w.receiver.store, w.p.id);
			// Step 1's read, step 2's read, then the units read of the fulfils.
			infoThrowsAt(w, 3);
			expect(
				attempt(() => w.receiver.node.settleHeldHtlc(inv.paymentHash))
			).to.equal('threw store busy');
			expect(w.receiver.store.loadPayment(hex)?.status).to.equal('COMPLETED');
			expect(priv(w.receiver.node).resolvingHeldHtlcs.has(hex)).to.equal(false);
			expect(
				attempt(() => w.receiver.node.cancelHeldHtlc(inv.paymentHash))
			).to.equal('returned false');
			expect(changes).to.deep.equal([]);
			await w.block();
			await w.settle();
			expect(changes).to.deep.equal(['fulfill 0']);
			expect(priv(w.receiver.node).heldHtlcs.has(hex)).to.equal(false);
			expect(paymentOf(w.sender.node, inv.paymentHash)?.status).to.equal(
				'COMPLETED'
			);
			w.close();
		});
	});

	it('P28. a cancel whose units read throws marks nothing resolving: asked again, it fails the part through the outbox', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, { generation: 5 });
			const inv = w.receiver.node.createInvoice({
				amountMsat: 5_000n,
				description: 'p28',
				hold: true
			});
			const hex = inv.paymentHash.toString('hex');
			expect(payInvoice(w, inv, { cltvDelta: 60 }).status).to.equal('PENDING');
			await w.settle();
			const changes = appended(w.receiver.store, w.p.id);
			infoThrowsAt(w, 1);
			expect(
				attempt(() => w.receiver.node.cancelHeldHtlc(inv.paymentHash))
			).to.equal('threw store busy');
			expect(priv(w.receiver.node).resolvingHeldHtlcs.has(hex)).to.equal(false);
			expect(
				attempt(() => w.receiver.node.cancelHeldHtlc(inv.paymentHash))
			).to.equal('returned true');
			expect(changes).to.deep.equal(['fail 0']);
			await w.settle();
			expect(paymentOf(w.sender.node, inv.paymentHash)?.status).to.equal(
				'FAILED'
			);
			w.close();
		});
	});

	it('P29. a set whose first fulfil throws after its record commits fires payment:received and invoice:settled once, and the next block admits that fulfil', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, {
				generation: 5,
				auxiliary: { sendInParts: true }
			});
			const R = w.receiver.side;
			const inv = w.receiver.node.createInvoice({
				amountMsat: 5_000n,
				description: 'p29'
			});
			const m = w.receiver.manager as unknown as {
				fulfillHtlc(id: Buffer, h: bigint, p: Buffer): ChannelResult;
			};
			const fulfil = m.fulfillHtlc.bind(m);
			let fail = 1;
			m.fulfillHtlc = (id, h, p): ChannelResult => {
				if (fail-- > 0) throw new Error('the manager stops');
				return fulfil(id, h, p);
			};
			const settled: string[] = [];
			w.receiver.node.on('invoice:settled', (): void => {
				settled.push('invoice:settled');
			});
			for (let part = 0; part < 2; part++) {
				expect(
					payInvoice(w, inv, { amountMsat: 2_500n, totalMsat: 5_000n }).status
				).to.equal('PENDING');
				await w.settle();
			}
			await w.settle();
			expect(paymentOf(w.receiver.node, inv.paymentHash)?.status).to.equal(
				'COMPLETED'
			);
			expect(w.received[R].length).to.equal(1);
			expect(settled).to.deep.equal(['invoice:settled']);
			await w.block();
			await w.settle();
			expect(paymentOf(w.sender.node, inv.paymentHash)?.status).to.equal(
				'COMPLETED'
			);
			expect(w.received[R].length).to.equal(1);
			w.close();
		});
	});

	it('P30. a parked part restarted 35 blocks before its expiry, inside its final CLTV, is not dispatched again at the first reestablish: no fail, still held', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, { generation: 5 });
			const inv = w.receiver.node.createInvoice({
				amountMsat: 5_000n,
				description: 'p30',
				hold: true
			});
			const hex = inv.paymentHash.toString('hex');
			expect(payInvoice(w, inv, { cltvDelta: 50 }).status).to.equal('PENDING');
			await w.settle();
			const expiry = w.tip() + 50;
			while (w.tip() < expiry - 35) await w.block();
			const changes = appended(w.receiver.store, w.p.id);
			await w.restart(w.receiver.side);
			await w.settle();
			expect(expiry - w.tip()).to.equal(35);
			expect(changes).to.deep.equal([]);
			expect(priv(w.receiver.node).heldHtlcs.has(hex)).to.equal(true);
			w.close();
		});
	});

	it('P31. an mpp_timeout fail refused once stays owed with its secret, and the next block admits it', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, {
				generation: 5,
				auxiliary: { sendInParts: true }
			});
			const inv = w.receiver.node.createInvoice({
				amountMsat: 5_000n,
				description: 'p31'
			});
			const hex = inv.paymentHash.toString('hex');
			expect(
				payInvoice(w, inv, { amountMsat: 2_500n, totalMsat: 5_000n }).status
			).to.equal('PENDING');
			await w.settle();
			const node = priv(w.receiver.node);
			node.pendingMppPayments.get(hex)!.createdAt = 0;
			const m = w.receiver.manager as unknown as {
				failHtlc(id: Buffer, h: bigint, r: Buffer): ChannelResult;
			};
			const fail = m.failHtlc.bind(m);
			let refuse = 1;
			m.failHtlc = (id, h, r): ChannelResult =>
				refuse-- > 0
					? { ok: false, actions: [], error: 'held for a moment' }
					: fail(id, h, r);
			const changes = appended(w.receiver.store, w.p.id);
			const key = w.p.id + ':0';
			w.receiver.node.failTimedOutMppPayments();
			expect(changes).to.deep.equal([]);
			expect(node.owedHeldForwardFailures.has(key)).to.equal(true);
			await w.block();
			expect(changes).to.deep.equal(['fail 0']);
			expect(node.owedHeldForwardFailures.has(key)).to.equal(false);
			await w.settle();
			const sender = paymentOf(w.sender.node, inv.paymentHash);
			// mpp_timeout (PERM|23), read under the secret the owed fail kept.
			expect([sender?.status, sender?.failureCode]).to.deep.equal([
				'FAILED',
				0x4000 | 23
			]);
			w.close();
		});
	});
});
