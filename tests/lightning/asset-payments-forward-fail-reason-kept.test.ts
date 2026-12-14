/**
 * #2187 Step 7, 7e: the profile shapes of a forward fail kept when its
 * upstream fail is refused on arrival (forward-fail-reason-kept.test.ts
 * has the ordinary shape, K1 to K4).
 *
 * A fail over a channel of the private splice profile reaches the
 * forwarder B only in a secured round, so the outgoing leg already reads
 * failed for good as it arrives and handleHtlcFailed relays it at once.
 * When the inbound cannot take the fail then, B now keeps C's bytes on the
 * linkage and relays them once it can, so the payer reads C's own
 * failure, not B's synthesized temporary_channel_failure.
 *
 * - K5: R's O3-crossing. A pays over an ordinary channel to B, out over
 *   the profile to C, whose hold invoice is cancelled while the ordinary
 *   channel reestablishes (both channel_reestablish messages held on the
 *   wire). Once it has, A reads C's incorrect_or_unknown_payment_details
 *   (origin 1), once.
 * - K6: the same from the plain final lane F (failFinalInbound's refusal):
 *   F refuses the fail when it arrives; the next block's owed pass relays
 *   C's code, once.
 *
 * Texts are literals.
 */
import { expect } from 'chai';
import crypto from 'crypto';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	QUOTE,
	feeOf,
	profileForwardWorld,
	type IProfileForwardWorld
} from './helpers/asset-payments-forward';
import { LightningNode } from '../../src/lightning/node/lightning-node';
import type { INodeConfig } from '../../src/lightning/node/types';
import { Network } from '../../src/lightning/invoice/types';
import {
	ChannelState,
	DEFAULT_CHANNEL_CONFIG
} from '../../src/lightning/channel/types';
import { MessageType } from '../../src/lightning/message/types';
import { decodeUpdateFailHtlcMessage } from '../../src/lightning/message/channel-update';
import {
	constructOnionPacket,
	encodeOnionPacket
} from '../../src/lightning/onion/construct';
import { computeSharedSecrets } from '../../src/lightning/onion/sphinx-crypto';
import { decryptFailureMessage } from '../../src/lightning/onion/failures';
import { getPublicKey } from '../../src/lightning/crypto/ecdh';
import { settle as waitUntil } from './helpers/settle';

const INCORRECT_OR_UNKNOWN_PAYMENT_DETAILS = 0x4000 | 15;

/** B's forward_fail_deferred logs: none when a fail is terminal on arrival. */
const deferred = (w: IProfileForwardWorld): unknown[] =>
	w.logs.filter((l) => l.action === 'forward_fail_deferred');

/** The session key of A's onion. */
const A_SESSION = Buffer.alloc(32, 0xa5);

async function waitFor(
	predicate: () => boolean,
	what: string,
	timeoutMs = 20_000
): Promise<void> {
	try {
		await waitUntil(predicate, timeoutMs);
	} catch {
		throw new Error(`timed out waiting for ${what} (${timeoutMs}ms)`);
	}
}

const key = (label: string): Buffer =>
	crypto.createHash('sha256').update(`fwd-fail-kept-payer-${label}`).digest();

/** A plain node with no storage: the payer A. */
function payerConfig(): INodeConfig {
	const point = (i: number): Buffer => getPublicKey(key(`basepoint-${i}`));
	return {
		nodePrivateKey: key('node-identity'),
		network: Network.REGTEST,
		channelConfig: { ...DEFAULT_CHANNEL_CONFIG },
		channelBasepoints: {
			fundingPubkey: point(0),
			revocationBasepoint: point(1),
			paymentBasepoint: point(2),
			delayedPaymentBasepoint: point(3),
			htlcBasepoint: point(4),
			firstPerCommitmentPoint: Buffer.alloc(33)
		},
		perCommitmentSeed: key('per-commitment'),
		fundingPrivkey: key('basepoint-0'),
		htlcBasepointSecret: key('basepoint-4')
	};
}

interface IOrdinaryPayer {
	node: LightningNode;
	channelId: Buffer;
	/** Every update_fail_htlc B sent A, read under A's session key: "<id> origin <i> code <c>". */
	reads(): string[];
	/** A's add to B over the ordinary channel, its onion naming QUOTE at B, then C. */
	add(hash: Buffer, secret: Buffer): void;
	/** The link goes down: both managers see the disconnect. */
	drop(): Promise<void>;
	/**
	 * The link comes back with both channel_reestablish messages held on
	 * the wire, so the channel stays reestablishing until `release`.
	 */
	reconnect(): void;
	/** The held messages delivered in order: both ends reestablish. */
	release(): Promise<void>;
	close(): void;
}

/**
 * The payer A with an ordinary channel to the profile world's forwarder B,
 * wired as the mixed world wires its overlay peer: B's messages to A leave
 * by B's manager's peer manager stub or B's node's message:outbound.
 */
async function ordinaryPayer(w: IProfileForwardWorld): Promise<IOrdinaryPayer> {
	const a = new LightningNode(payerConfig());
	a.on('node:error', () => {});
	const aId = a.getNodeId();
	const b = w.B.node;
	const bId = b.getNodeId();
	const link = { up: true, hold: false, queue: [] as (() => void)[] };
	const fromB: { type: number; p: Buffer }[] = [];
	const carry = (f: () => void): void => {
		if (!link.up) return;
		if (link.hold) link.queue.push(f);
		else f();
	};
	const toA = (type: number, payload: Buffer): void => {
		fromB.push({ type, p: Buffer.from(payload) });
		carry(() => a.handlePeerMessage(bId, type, payload));
	};
	const pm = (
		w.B.manager as unknown as {
			peerManager: {
				sendToPeer(peer: string, type: number, payload: Buffer): unknown;
			};
		}
	).peerManager;
	const send = pm.sendToPeer.bind(pm);
	pm.sendToPeer = (peer: string, type: number, payload: Buffer): unknown =>
		peer === aId ? toA(type, payload) : send(peer, type, payload);
	b.on('message:outbound', (peer: string, type: number, payload: Buffer) => {
		if (peer === aId) toA(type, payload);
	});
	a.on('message:outbound', (peer: string, type: number, payload: Buffer) => {
		if (peer === bId) carry(() => b.handlePeerMessage(aId, type, payload));
	});
	a.handleNewBlock(w.tip());
	const channel = a.openChannel(bId, 1_000_000n);
	const channelId = a.createFunding(
		channel,
		crypto.randomBytes(32),
		0,
		crypto.randomBytes(64)
	)!;
	await waitFor(
		() => channel.getState() !== ChannelState.SENT_FUNDING_CREATED,
		'funding_signed from B'
	);
	a.handleFundingConfirmed(channelId);
	b.handleFundingConfirmed(channelId);
	await waitFor(
		() =>
			channel.getState() === ChannelState.NORMAL &&
			w.B.manager.getChannel(channelId)?.getState() === ChannelState.NORMAL,
		'the ordinary channel NORMAL at both ends'
	);
	const keys = [
		Buffer.from(w.p.nodeIds[w.B.side], 'hex'),
		Buffer.from(w.p.nodeIds[w.C.side], 'hex')
	];
	const secrets = computeSharedSecrets(A_SESSION, keys).sharedSecrets;
	return {
		node: a,
		channelId,
		reads: (): string[] =>
			fromB
				.filter((m) => m.type === MessageType.UPDATE_FAIL_HTLC)
				.map((m) => {
					const fail = decodeUpdateFailHtlcMessage(m.p);
					const read = decryptFailureMessage(secrets, fail.reason);
					return `${fail.id} origin ${String(read?.originIndex)} code ${String(
						read?.failure.failureCode
					)}`;
				}),
		add: (hash: Buffer, secret: Buffer): void => {
			const amountMsat = 5_000n;
			const outgoingCltv = w.tip() + 144;
			const onion = encodeOnionPacket(
				constructOnionPacket(
					A_SESSION,
					[
						{
							pubkey: keys[0],
							payload: {
								amountToForwardMsat: amountMsat,
								outgoingCltvValue: outgoingCltv,
								shortChannelId: QUOTE
							}
						},
						{
							pubkey: keys[1],
							payload: {
								amountToForwardMsat: amountMsat,
								outgoingCltvValue: outgoingCltv,
								paymentSecret: secret,
								totalMsat: amountMsat
							}
						}
					],
					hash
				)
			);
			const result = a
				.getChannelManager()
				.addHtlc(
					channelId,
					amountMsat + feeOf(amountMsat),
					hash,
					outgoingCltv + 40,
					onion
				);
			expect(result.ok, `A's add: ${String(result.error)}`).to.equal(true);
		},
		drop: async (): Promise<void> => {
			link.up = false;
			a.getChannelManager().handlePeerDisconnected(bId);
			w.B.manager.handlePeerDisconnected(aId);
			await w.settle();
		},
		reconnect: (): void => {
			link.up = true;
			link.hold = true;
			a.getChannelManager().handlePeerReconnected(bId);
			w.B.manager.handlePeerReconnected(aId);
		},
		release: async (): Promise<void> => {
			while (link.queue.length > 0) link.queue.shift()!();
			link.hold = false;
			await w.settle();
			await w.settle();
		},
		close: (): void => {
			a.removeAllListeners();
			a.destroy();
		}
	};
}

describe('Routed asset payments: a forward fail over the profile kept when its upstream fail is refused on arrival (#2187 Step 7, 7e)', function () {
	this.timeout(90000);
	withAssetOpens();
	const s = scratch('asset-payments-forward-fail-reason-kept-');
	afterEach(() => s.release());

	it("K5. R's O3-crossing: A's ordinary channel to B still reestablishes when C's cancel of its hold reaches B in a secured round; once it has, A reads C's incorrect_or_unknown_payment_details from origin 1, once", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const payer = await ordinaryPayer(w);
			const inv = w.invoice({ hold: true });
			payer.add(inv.paymentHash, inv.paymentSecret);
			await w.settle();
			await w.settle();
			await waitFor(
				() => w.C.node.listHoldInvoices().some((h) => h.state === 'ACCEPTED'),
				'C to hold the HTLC'
			);
			expect(w.links().length, "B's link of the forward").to.equal(1);

			await payer.drop();
			payer.reconnect();
			expect(
				w.B.manager.getChannel(payer.channelId)?.getState(),
				"B's end of A's channel"
			).to.equal(ChannelState.AWAITING_REESTABLISH);
			w.C.node.cancelHoldInvoice(inv.paymentHash);
			await w.settle();
			await w.settle();
			expect(
				payer.reads(),
				'nothing while the channel reestablishes'
			).to.deep.equal([]);
			expect(w.links().length, 'the refused fail keeps the link').to.equal(1);
			expect(deferred(w), "C's fail was terminal on arrival").to.deep.equal([]);

			await payer.release();
			await waitFor(
				() => payer.reads().length > 0,
				"B's fail of A's HTLC after the reestablish"
			);
			await w.settle();
			expect(payer.reads()).to.deep.equal([
				`0 origin 1 code ${INCORRECT_OR_UNKNOWN_PAYMENT_DETAILS}`
			]);
			expect(w.links()).to.deep.equal([]);
			await w.block();
			expect(payer.reads().length, 'once').to.equal(1);
			payer.close();
			w.close();
		});
	});

	it("K6. the plain final lane F refuses the fail when C's cancel reaches B: the next block's owed pass fails F with C's incorrect_or_unknown_payment_details from origin 1, once, not B's 4103", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const inv = w.invoice({ hold: true });
			w.lane.add({
				scid: QUOTE,
				hash: inv.paymentHash,
				secret: inv.paymentSecret
			});
			await w.settle();
			await w.settle();
			await waitFor(
				() => w.C.node.listHoldInvoices().some((h) => h.state === 'ACCEPTED'),
				'C to hold the HTLC'
			);
			w.lane.refuseRemovals = 1;
			w.C.node.cancelHoldInvoice(inv.paymentHash);
			await w.settle();
			await w.settle();
			expect(w.lane.refuseRemovals, "F refused B's fail").to.equal(0);
			expect(w.lane.failed).to.deep.equal([]);
			expect(w.links(), 'the refused fail keeps the link').to.deep.equal([
				'offered-0 <- F:0'
			]);
			expect(deferred(w), "C's fail was terminal on arrival").to.deep.equal([]);

			await w.block();
			await w.settle();
			expect(w.lane.failed).to.deep.equal([
				`0 origin 1 code ${INCORRECT_OR_UNKNOWN_PAYMENT_DETAILS}`
			]);
			expect(w.links()).to.deep.equal([]);
			await w.block();
			expect(w.lane.failed.length, 'once').to.equal(1);
			w.close();
		});
	});
});
