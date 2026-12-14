/**
 * #2187 Step 4b, contract section 18 with v1.1: the fail by time of a
 * received HTLC of a channel of the private splice profile (section 9), in
 * 4a's node world, the peer's manager adding (`peerAdd`).
 *
 * - X1: an undecided HTLC (a set part, the MPP timeout raised) is not
 *   failed at 20 blocks before its expiry, and is failed expiry_too_soon at
 *   19 through the outbox, whose round commits.
 * - X2 (v1.1 NIT-5): at 19, the scan leaves a decided HTLC (its fulfil
 *   refused), a parked one, one owed a fail and one with a link written by
 *   hand, and fails an undecided set part beside them.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { pendingOf } from './helpers/asset-payments-outbox';
import {
	internals,
	peerAdd,
	profileNodeWorld,
	type IProfileNodeWorld
} from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { computeSharedSecrets } from '../../src/lightning/onion/sphinx-crypto';
import { decryptFailureMessage } from '../../src/lightning/onion/failures';
import type { ChannelResult } from '../../src/lightning/channel/types';

const EXPIRY_TOO_SOON = 0x1000 | 14;
const SESSION = Buffer.alloc(32, 0x42);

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

const scanWorld = (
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
/** Raise the node's MPP timeout, so only the scan fails a set part. */
const raiseMppTimeout = (w: IProfileNodeWorld): void => {
	(
		internals(w.node) as unknown as { mppTimeoutMs: number }
	).mppTimeoutMs = 1e12;
};

describe('Routed asset payments: the fail by time over the profile (#2187 Step 4b, section 18 with v1.1, X1 and X2)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-receive-scans-');
	afterEach(() => s.release());

	it('X1. an undecided set part is not failed at 20 blocks before its expiry, and is failed expiry_too_soon at 19 through the outbox, whose round commits', async () => {
		await withPaymentsSwitch(async () => {
			const w = await scanWorld(s);
			raiseMppTimeout(w);
			const failures = peerFailures(w);
			const inv = w.node.createInvoice({
				amountMsat: 5_000n,
				description: 'x1'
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
			expect(
				(
					internals(w.node) as unknown as {
						pendingMppPayments: Map<string, unknown>;
					}
				).pendingMppPayments.has(inv.paymentHash.toString('hex')),
				'collected'
			).to.equal(true);
			while (w.tip() < expiry - 20) await w.block();
			expect(failures, 'not at 20').to.deep.equal([]);
			expect(pendingOf(w.store(w.N), w.p.id)).to.deep.equal([]);
			await w.block();
			expect(expiry - w.tip()).to.equal(19);
			await w.settle();
			expect(failures).to.deep.equal([`failed 0 ${EXPIRY_TOO_SOON}`]);
			expect(pendingOf(w.store(w.N), w.p.id)).to.deep.equal([]);
			w.close();
		});
	});

	it('X2 (v1.1 NIT-5). at 19 the scan leaves a decided HTLC, a parked one, one owed a fail and one with a link, and fails the undecided part beside them', async () => {
		await withPaymentsSwitch(async () => {
			const w = await scanWorld(s);
			raiseMppTimeout(w);
			const expiry = w.tip() + 60;
			const m = w.manager as unknown as {
				fulfillHtlc(id: Buffer, h: bigint, p: Buffer): ChannelResult;
			};
			const fulfil = m.fulfillHtlc.bind(m);
			m.fulfillHtlc = (id, h, p): ChannelResult =>
				h === 0n
					? { ok: false, actions: [], error: 'refused for the test' }
					: fulfil(id, h, p);
			const add = (
				inv: { paymentHash: Buffer; paymentSecret: Buffer },
				o: { amountMsat?: bigint; totalMsat?: bigint } = {}
			): boolean =>
				peerAdd(w, {
					hash: inv.paymentHash,
					secret: inv.paymentSecret,
					cltvExpiry: expiry,
					...o
				}).ok;
			// 0, decided: its fulfil refused after the decision.
			const decided = w.node.createInvoice({
				amountMsat: 5_000n,
				description: 'a'
			});
			expect(add(decided)).to.equal(true);
			await w.settle();
			expect(
				w.store(w.N).loadPayment(decided.paymentHash.toString('hex'))?.status
			).to.equal('COMPLETED');
			// 1, parked.
			const held = w.node.createInvoice({
				amountMsat: 5_000n,
				description: 'b',
				hold: true
			});
			expect(add(held)).to.equal(true);
			await w.settle();
			// 2, the undecided set part, the control.
			const part = w.node.createInvoice({
				amountMsat: 5_000n,
				description: 'd'
			});
			expect(add(part, { amountMsat: 2_500n, totalMsat: 5_000n })).to.equal(
				true
			);
			await w.settle();
			// 3 and 4, never dispatched: one owed a fail, one with a link.
			w.manager.prependListener('htlc:forwarded', (): void => {
				throw new Error('consumer down');
			});
			const owed = w.node.createInvoice({
				amountMsat: 5_000n,
				description: 'e'
			});
			expect(add(owed)).to.equal(true);
			const linked = w.node.createInvoice({
				amountMsat: 5_000n,
				description: 'c'
			});
			expect(add(linked)).to.equal(true);
			await w.settle();
			const node = w.node as unknown as {
				owedHeldForwardFailures: Map<string, unknown>;
				forwardedHtlcs: Map<string, unknown>;
				scanExpiringHtlcs(height: number): void;
			};
			node.owedHeldForwardFailures.set(`${w.p.id}:3`, {
				inChannelIdHex: w.p.id,
				fail: (): boolean => false
			});
			node.forwardedHtlcs.set('ff'.repeat(32) + ':offered-0', {
				inChannelId: w.p.channelId,
				inHtlcId: 4n
			});
			expect(pendingOf(w.store(w.N), w.p.id)).to.deep.equal([]);
			node.scanExpiringHtlcs(expiry - 20);
			expect(pendingOf(w.store(w.N), w.p.id), 'nothing at 20').to.deep.equal(
				[]
			);
			node.scanExpiringHtlcs(expiry - 19);
			expect(pendingOf(w.store(w.N), w.p.id)).to.deep.equal(['fail 2']);
			node.owedHeldForwardFailures.delete(`${w.p.id}:3`);
			node.forwardedHtlcs.delete('ff'.repeat(32) + ':offered-0');
			w.close();
		});
	});
});
