/**
 * #2187 Step 4b: pins of holds, re-drives, scans and invoices for the
 * survivors of the worker's mutation check (the worker's
 * mutants-<head>.log names each), over an asset channel of the private
 * splice profile, node to node.
 *
 * - P17: a held part decided but past its expiry takes no fulfil.
 * - P18: a cancel bound to a profile part is retried at the next block.
 * - P19: the hold sweeper's read throwing keeps the part held, and the
 *   block goes on.
 * - P20: the settled re-drive's held settle throwing is contained.
 * - P21: the first dispatch after a restart waits while the channel cannot
 *   take a fulfil now.
 * - P22: the first dispatch skips an HTLC with a link and one owed a fail.
 * - P23: a decided HTLC whose fulfil is not admitted keeps its record.
 * - P24: the fail by time keeps the shared secret until it is admitted.
 * - P25: an asset invoice's hint ending at a node with no channel is
 *   refused.
 *
 * Texts are literals.
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { pendingOf } from './helpers/asset-payments-outbox';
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
import { computeSharedSecrets } from '../../src/lightning/onion/sphinx-crypto';
import { decryptFailureMessage } from '../../src/lightning/onion/failures';
import { getPublicKey } from '../../src/lightning/crypto/ecdh';
import type { ChannelResult } from '../../src/lightning/channel/types';
import type { ICreateInvoiceOptions } from '../../src/lightning/node/types';

const EXPIRY_TOO_SOON = 0x1000 | 14;
const INCORRECT_OR_UNKNOWN_PAYMENT_DETAILS = 0x4000 | 15;

type Node = IProfileNodePair['receiver']['node'];
type Private = {
	heldHtlcs: Map<string, unknown[]>;
	heldResolutions: Map<string, unknown>;
	forwardedHtlcs: Map<string, unknown>;
	owedHeldForwardFailures: Map<string, unknown>;
	owesSettledFulfill(payment: unknown): boolean;
	settleHeldHtlc(hash: Buffer): boolean;
	mppTimeoutMs: number;
};
const priv = (node: Node): Private => node as unknown as Private;

/** The receiver's record of `hash` written COMPLETED by hand, as a held settle's step 2 does. */
function decideByHand(w: IProfileNodePair, hash: Buffer): void {
	const node = internals(w.receiver.node);
	const hex = hash.toString('hex');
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
}

/** A hold invoice paid by the sender and parked at the receiver. */
async function parked(
	w: IProfileNodePair,
	cltvDelta = 144
): Promise<{ paymentHash: Buffer; paymentSecret: Buffer }> {
	const inv = w.receiver.node.createInvoice({
		amountMsat: 5_000n,
		description: 'held',
		hold: true
	});
	expect(payInvoice(w, inv, { cltvDelta }).status).to.equal('PENDING');
	await w.settle();
	expect(
		priv(w.receiver.node).heldHtlcs.has(inv.paymentHash.toString('hex'))
	).to.equal(true);
	return inv;
}

describe('Routed asset payments: pins of holds, re-drives, scans and invoices (#2187 Step 4b, P17 to P25)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-receive-pins-3-');
	afterEach(() => s.release());

	it('P17. a held part with its COMPLETED record but past its expiry takes no fulfil at a settle', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, { generation: 5 });
			const inv = await parked(w, 50);
			decideByHand(w, inv.paymentHash);
			const node = internals(w.receiver.node);
			node.currentBlockHeight = w.tip() + 50;
			expect(w.receiver.node.settleHeldHtlc(inv.paymentHash)).to.equal(false);
			node.currentBlockHeight = w.tip();
			expect(pendingOf(w.receiver.store, w.p.id)).to.deep.equal([]);
			w.close();
		});
	});

	it('P18. a cancel bound to a profile part after a refused fail is retried at the next block', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, { generation: 5 });
			const inv = await parked(w);
			const m = w.receiver.manager as unknown as {
				failHtlc(...a: unknown[]): ChannelResult;
			};
			const real = m.failHtlc.bind(m);
			let refusing = true;
			m.failHtlc = (...a: unknown[]): ChannelResult =>
				refusing
					? { ok: false, actions: [], error: 'refused for the test' }
					: real(...a);
			expect(
				w.receiver.node.cancelHeldHtlc(
					inv.paymentHash,
					INCORRECT_OR_UNKNOWN_PAYMENT_DETAILS,
					'api',
					true
				)
			).to.equal(false);
			refusing = false;
			await w.block();
			expect(
				priv(w.receiver.node).heldHtlcs.has(inv.paymentHash.toString('hex'))
			).to.equal(false);
			await w.settle();
			expect(
				internals(w.sender.node).payments.get(inv.paymentHash.toString('hex'))
					?.status
			).to.equal('FAILED');
			w.close();
		});
	});

	it("P19. the hold sweeper's read of a profile part throwing keeps the part held, and the block goes on", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, { generation: 5 });
			const inv = await parked(w);
			const m = w.receiver.manager as unknown as Record<string, unknown>;
			m.assetPaymentsReceivedHtlc = (): never => {
				throw new Error('store down');
			};
			await w.block();
			delete m.assetPaymentsReceivedHtlc;
			expect(
				priv(w.receiver.node).heldHtlcs.has(inv.paymentHash.toString('hex'))
			).to.equal(true);
			w.close();
		});
	});

	it("P20. the settled re-drive's held settle throwing is logged, and the block goes on", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, { generation: 5 });
			const R = w.receiver.side;
			const inv = await parked(w);
			decideByHand(w, inv.paymentHash);
			const own = w.receiver.node as unknown as Record<string, unknown>;
			own.settleHeldHtlc = (): never => {
				throw new Error('store down');
			};
			await w.block();
			delete own.settleHeldHtlc;
			expect(
				w.logs[R].filter(
					(l) => l.action === 'held_resolution_retry_failed'
				).map((l) => l.data.error)
			).to.include('store down');
			w.close();
		});
	});

	it('P21. after a restart the first dispatch waits while the channel cannot take a fulfil now, then the block dispatches', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, {
				generation: 5,
				auxiliary: { sendInParts: true }
			});
			const R = w.receiver.side;
			const inv = w.receiver.node.createInvoice({
				amountMsat: 5_000n,
				description: 'p21'
			});
			expect(
				payInvoice(w, inv, { amountMsat: 2_500n, totalMsat: 5_000n }).status
			).to.equal('PENDING');
			await w.settle();
			await w.restart(R, { connect: false });
			stubReceiving(w.receiver.manager, (id, original) => {
				const real = original(id);
				return real && { ...real, now: false };
			});
			await w.reconnect();
			expect(w.asked[R].length).to.equal(1);
			delete (w.receiver.manager as unknown as Record<string, unknown>)
				.assetPaymentsReceiving;
			await w.block();
			expect(w.asked[R].length).to.equal(2);
			w.close();
		});
	});

	it('P22. the first dispatch after a restart skips an HTLC with a link and one owed a fail', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, {
				generation: 5,
				auxiliary: { sendInParts: true }
			});
			const R = w.receiver.side;
			const invs = [0, 1].map((n) =>
				w.receiver.node.createInvoice({
					amountMsat: 5_000n,
					description: 'p22 ' + n
				})
			);
			for (const inv of invs) {
				expect(
					payInvoice(w, inv, { amountMsat: 2_500n, totalMsat: 5_000n }).status
				).to.equal('PENDING');
				await w.settle();
			}
			expect(w.asked[R].length).to.equal(2);
			await w.restart(R, { connect: false });
			const link = 'ee'.repeat(32) + ':offered-0';
			priv(w.receiver.node).forwardedHtlcs.set(link, {
				inChannelId: w.p.channelId,
				inHtlcId: 0n
			});
			priv(w.receiver.node).owedHeldForwardFailures.set(`${w.p.id}:1`, {
				inChannelIdHex: w.p.id,
				fail: (): boolean => false
			});
			await w.reconnect();
			priv(w.receiver.node).forwardedHtlcs.delete(link);
			priv(w.receiver.node).owedHeldForwardFailures.delete(`${w.p.id}:1`);
			expect(w.asked[R].length).to.equal(2);
			w.close();
		});
	});

	it('P23. a decided HTLC whose fulfil is not admitted keeps its record from the prune', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, { generation: 5 });
			const m = w.receiver.manager as unknown as {
				fulfillHtlc(...a: unknown[]): ChannelResult;
			};
			m.fulfillHtlc = (): ChannelResult => ({
				ok: false,
				actions: [],
				error: 'refused for the test'
			});
			const inv = w.receiver.node.createInvoice({
				amountMsat: 5_000n,
				description: 'p23'
			});
			expect(payInvoice(w, inv).status).to.equal('PENDING');
			await w.settle();
			const payment = internals(w.receiver.node).payments.get(
				inv.paymentHash.toString('hex')
			);
			expect(payment?.status).to.equal('COMPLETED');
			expect(priv(w.receiver.node).owesSettledFulfill(payment)).to.equal(true);
			w.close();
		});
	});

	it('P24. the fail by time keeps the shared secret until its admission: a refused fail is made again at the next block, readable', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodeWorld(s, {
				generation: 5,
				verifyAtBuild: true,
				auxiliary: {
					receiveInParts: true,
					valueIncomingHtlc: (c: Record<string, unknown>): bigint =>
						(c.hopPayload as { amountToForwardMsat: bigint })
							.amountToForwardMsat
				}
			});
			(w.node as unknown as Private).mppTimeoutMs = 1e12;
			const failures: string[] = [];
			const nodeKey = Buffer.from(w.p.nodeIds[w.N], 'hex');
			(
				w.peer as unknown as {
					on(e: string, f: (...a: unknown[]) => void): void;
				}
			).on('htlc:failed', (_c, id, reason): void => {
				const read = decryptFailureMessage(
					computeSharedSecrets(Buffer.alloc(32, 0x42), [nodeKey]).sharedSecrets,
					reason as Buffer
				);
				failures.push(`${String(id)} ${String(read?.failure.failureCode)}`);
			});
			const inv = w.node.createInvoice({
				amountMsat: 5_000n,
				description: 'p24'
			});
			const expiry = w.tip() + 50;
			expect(
				peerAdd(w, {
					hash: inv.paymentHash,
					secret: inv.paymentSecret,
					amountMsat: 2_500n,
					totalMsat: 5_000n,
					cltvExpiry: expiry
				}).ok
			).to.equal(true);
			await w.settle();
			while (w.tip() < expiry - 20) await w.block();
			const m = w.manager as unknown as {
				failHtlc(...a: unknown[]): ChannelResult;
			};
			const real = m.failHtlc.bind(m);
			let refuse = 1;
			m.failHtlc = (...a: unknown[]): ChannelResult =>
				refuse-- > 0
					? { ok: false, actions: [], error: 'refused for the test' }
					: real(...a);
			await w.block();
			expect(failures).to.deep.equal([]);
			await w.block();
			await w.settle();
			expect(failures).to.deep.equal([`0 ${EXPIRY_TOO_SOON}`]);
			w.close();
		});
	});

	it('P25. an asset invoice whose hint ends at a node with no channel of this node is refused', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, { generation: 5 });
			const stranger = getPublicKey(Buffer.alloc(32, 0x31));
			let message = 'made';
			try {
				w.receiver.node.createInvoice({
					amountMsat: 5_000n,
					description: 'p25',
					assetInvoice: {},
					extraRoutingHints: [
						[
							{
								pubkey: stranger,
								shortChannelId: Buffer.alloc(8, 3),
								feeBaseMsat: 0,
								feeProportionalMillionths: 0,
								cltvExpiryDelta: 40
							}
						]
					]
				} as unknown as ICreateInvoiceOptions);
			} catch (e) {
				message = (e as Error).message;
			}
			expect(message).to.equal(
				`A routing hint of an asset invoice ends at ${stranger.toString(
					'hex'
				)}, which has no asset channel with this node that takes HTLCs (extraRoutingHints)`
			);
			w.close();
		});
	});
});
