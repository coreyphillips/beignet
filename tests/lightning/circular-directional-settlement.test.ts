/**
 * Circular self-payments (where this node both issued the invoice and sent
 * the outgoing HTLC for the same payment hash): independent directional
 * settlement accounting, preimage-possession safety, restart/replay recovery,
 * private splice profile receive settlement, and opt-in single-HTLC circular
 * asset sends under `sendInParts: true`.
 */

import { expect } from 'chai';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { IAuxiliaryForwardTerms } from '../../src/lightning/channel/auxiliary-forward';
import { ChannelState } from '../../src/lightning/channel/types';
import { MessageType } from '../../src/lightning/message/types';
import type { LightningNode } from '../../src/lightning/node/lightning-node';
import {
	AuxiliaryPaymentError,
	PaymentDirection,
	PaymentStatus,
	type IPaymentHtlcResolvedEvent,
	type IPaymentInfo
} from '../../src/lightning/node/types';
import {
	deserializePaymentInfo,
	serializePaymentInfo
} from '../../src/lightning/storage/serialization';
import {
	assetHost,
	fixRandomness,
	openAssetChannel,
	reconnectHosts,
	restoreRandomness,
	SEND_IN_PARTS,
	turns,
	withAssetForwards,
	withAssetOpens,
	withAssetPartsSent,
	type IAssetHost
} from './helpers/auxiliary-nodes';
import { amountRecord, hash } from './helpers/auxiliary-pair';
import { openReadyChannel, scidForIndex } from './helpers/loopback-nodes';

const CARRIER_MSAT = 354_000n;
const OUTGOING_BTC_MSAT = 5_010_000n;
const INVOICE_MSAT = 5_000_000n;
const UNITS = 5_000n;
const QUOTE_SCID = hash('circular-quote-scid').subarray(0, 8);

interface ILoopController {
	pauseBtcFulfill: boolean;
	releasePaused(): void;
	pausedCount(): number;
}

function connectControlled(
	alice: IAssetHost,
	bob: IAssetHost,
	btcChannelRef: { id?: Buffer }
): ILoopController {
	const paused: Array<() => void> = [];
	const ctrl: ILoopController = {
		pauseBtcFulfill: false,
		releasePaused: (): void => {
			ctrl.pauseBtcFulfill = false;
			while (paused.length > 0) {
				paused.shift()!();
			}
		},
		pausedCount: (): number => paused.length
	};
	let holdingBtcChannel = false;
	alice.node.on(
		'message:outbound',
		(pubkey: string, type: number, payload: Buffer) => {
			if (pubkey === bob.node.getNodeId()) {
				bob.node.handlePeerMessage(alice.node.getNodeId(), type, payload);
			}
		}
	);
	bob.node.on(
		'message:outbound',
		(pubkey: string, type: number, payload: Buffer) => {
			if (pubkey !== alice.node.getNodeId()) return;
			const onBtcChannel =
				btcChannelRef.id !== undefined &&
				payload.length >= 32 &&
				payload.subarray(0, 32).equals(btcChannelRef.id);
			if (
				ctrl.pauseBtcFulfill &&
				onBtcChannel &&
				(type === MessageType.UPDATE_FULFILL_HTLC || holdingBtcChannel)
			) {
				holdingBtcChannel = true;
				paused.push(() => {
					holdingBtcChannel = false;
					alice.node.handlePeerMessage(bob.node.getNodeId(), type, payload);
				});
				return;
			}
			alice.node.handlePeerMessage(bob.node.getNodeId(), type, payload);
		}
	);
	return ctrl;
}

function registerDirectScids(
	alice: LightningNode,
	bob: LightningNode,
	btcChannelId: Buffer,
	assetChannelId: Buffer
): { btcScid: Buffer; assetScid: Buffer } {
	const btcScid = scidForIndex(0);
	const assetScid = scidForIndex(1);
	alice.registerChannelScid(btcChannelId, btcScid);
	bob.registerChannelScid(btcChannelId, btcScid);
	alice.registerChannelScid(assetChannelId, assetScid);
	bob.registerChannelScid(assetChannelId, assetScid);
	return { btcScid, assetScid };
}

describe('circular self-payment directional settlement', function () {
	this.timeout(120_000);
	withAssetOpens();
	withAssetForwards();
	withAssetPartsSent();

	const hosts: IAssetHost[] = [];
	const tempDirs: string[] = [];

	function tempSqlitePath(name: string): string {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beignet-circular-'));
		tempDirs.push(dir);
		return path.join(dir, `${name}.sqlite`);
	}

	afterEach(() => {
		restoreRandomness();
		for (const host of hosts.splice(0)) {
			try {
				host.node.destroy();
			} catch {
				/* already destroyed */
			}
			try {
				host.storage?.close();
			} catch {
				/* already closed */
			}
		}
		for (const dir of tempDirs.splice(0)) {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it('serializes and deserializes incomingSettlement without altering non-circular rows', () => {
		const paymentHash = hash('circular-serialization');
		const base: IPaymentInfo = {
			paymentHash,
			amountMsat: OUTGOING_BTC_MSAT,
			status: PaymentStatus.PENDING,
			direction: PaymentDirection.OUTGOING,
			createdAt: 1_700_000_000_000
		};
		const plainSerialized = serializePaymentInfo(base);
		expect('incomingSettlement' in plainSerialized).to.equal(false);
		expect(deserializePaymentInfo(plainSerialized).incomingSettlement).to.equal(
			undefined
		);

		const circular: IPaymentInfo = {
			...base,
			settledHtlcs: ['aa'.repeat(32) + ':0'],
			incomingSettlement: {
				status: PaymentStatus.COMPLETED,
				amountMsat: INVOICE_MSAT,
				receivedMsat: 5_001_000n,
				auxiliary: true,
				completedAt: 1_700_000_001_000,
				settledHtlcs: ['aa'.repeat(32) + ':0']
			}
		};
		const serialized = serializePaymentInfo(circular);
		expect(serialized.incomingSettlement).to.deep.equal({
			status: PaymentStatus.COMPLETED,
			amountMsat: INVOICE_MSAT.toString(),
			receivedMsat: '5001000',
			auxiliary: true,
			completedAt: 1_700_000_001_000,
			settledHtlcs: ['aa'.repeat(32) + ':0']
		});
		const roundTripped = deserializePaymentInfo(serialized);
		expect(roundTripped.incomingSettlement).to.deep.equal(
			circular.incomingSettlement
		);
		expect(roundTripped.status).to.equal(PaymentStatus.PENDING);
		expect(roundTripped.direction).to.equal(PaymentDirection.OUTGOING);
		expect(roundTripped.auxiliary).to.equal(undefined);
	});

	it('tracks circular BTC-out / asset-in legs independently across mid-settlement, completion, missionControl, and waitForPayment', async () => {
		const tag = 'circular-btc-out-asset-in';
		fixRandomness(tag);

		const btcRef: { id?: Buffer } = {};
		const assetRef: { id?: Buffer } = {};
		let aliceId = '';

		const aliceDb = tempSqlitePath('alice-buy');
		const alice = assetHost(
			tag,
			1,
			{
				valueIncomingHtlc: (incoming) =>
					incoming.auxiliaryAmount === undefined
						? undefined
						: incoming.auxiliaryAmount * 1000n
			},
			{ sqlitePath: aliceDb }
		);
		aliceId = alice.node.getNodeId();
		const bob = assetHost(
			tag,
			2,
			{
				prepareForward: (request): IAuxiliaryForwardTerms | undefined => {
					if (!request.shortChannelId.equals(QUOTE_SCID)) return undefined;
					return {
						outgoingChannel: {
							channelId: assetRef.id!,
							peerPubkey: aliceId
						},
						outgoingHtlc: {
							customRecords: amountRecord(UNITS),
							wireAmountMsat: CARRIER_MSAT
						}
					};
				}
			},
			{ sqlite: true }
		);
		hosts.push(alice, bob);

		const ctrl = connectControlled(alice, bob, btcRef);
		const btcChannelId = openReadyChannel(alice.node, bob.node, 2_000_000n);
		btcRef.id = btcChannelId;
		const assetChannelId = await openAssetChannel(bob, alice, {
			tag: `${tag}-asset`,
			openerUnits: 20_000n,
			acceptorUnits: 0n
		});
		assetRef.id = assetChannelId;
		const { btcScid } = registerDirectScids(
			alice.node,
			bob.node,
			btcChannelId,
			assetChannelId
		);

		const invoice = alice.node.createInvoice({
			amountMsat: INVOICE_MSAT,
			description: 'circular asset receipt'
		});
		const hashHex = invoice.paymentHash.toString('hex');

		// Before dispatch: own invoice preimage is in memory, yet outgoing view
		// must NOT treat preimage possession as outgoing settlement.
		const beforeDispatch = alice.node.getDirectionalSettlement(
			invoice.paymentHash
		);
		expect(beforeDispatch.outgoing).to.equal(undefined);
		expect(beforeDispatch.incoming?.status).to.equal(PaymentStatus.PENDING);
		expect(beforeDispatch.outgoingHtlcs.preimage).to.equal(undefined);
		expect(beforeDispatch.outgoingHtlcs.status).to.equal(null);

		const receivedEvents: IPaymentInfo[] = [];
		const sentEvents: IPaymentInfo[] = [];
		const invoiceSettledEvents: Array<{
			paymentHash: Buffer;
			bolt11: string;
			amountMsat: bigint;
			auxiliary?: true;
		}> = [];
		alice.node.on('payment:received', (p) => receivedEvents.push({ ...p }));
		alice.node.on('payment:sent', (p) => sentEvents.push({ ...p }));
		alice.node.on('invoice:settled', (e) => invoiceSettledEvents.push(e));

		// Pause Bob's update_fulfill_htlc on the BTC channel so we can observe
		// the window after incoming asset settlement and before outgoing BTC fulfillment.
		ctrl.pauseBtcFulfill = true;

		alice.node.sendPaymentToRoute(
			{
				hops: [
					{
						pubkey: Buffer.from(bob.node.getNodeId(), 'hex'),
						shortChannelId: btcScid,
						amountToForwardMsat: OUTGOING_BTC_MSAT,
						outgoingCltvValue: 80
					},
					{
						pubkey: Buffer.from(aliceId, 'hex'),
						shortChannelId: QUOTE_SCID,
						amountToForwardMsat: INVOICE_MSAT,
						outgoingCltvValue: 40
					}
				]
			},
			invoice.paymentHash,
			40,
			invoice.paymentSecret,
			INVOICE_MSAT
		);
		await turns(40);

		let waitResolved = false;
		const waitPromise = alice.node
			.waitForPayment(invoice.paymentHash, 10_000)
			.then((p) => {
				waitResolved = true;
				return p;
			});
		await turns(10);

		// Mid-settlement checkpoint: incoming asset leg settled, outgoing BTC leg still offered.
		expect(ctrl.pausedCount()).to.be.greaterThan(0);
		expect(receivedEvents).to.have.lengthOf(1);
		expect(receivedEvents[0].direction).to.equal(PaymentDirection.INCOMING);
		expect(receivedEvents[0].status).to.equal(PaymentStatus.COMPLETED);
		expect(receivedEvents[0].auxiliary).to.equal(true);
		expect(receivedEvents[0].amountMsat).to.equal(INVOICE_MSAT);
		expect(invoiceSettledEvents).to.have.lengthOf(1);
		expect(invoiceSettledEvents[0].auxiliary).to.equal(true);
		expect(sentEvents).to.have.lengthOf(0);
		expect(waitResolved).to.equal(false);

		const midPayment = alice.node.getPayment(invoice.paymentHash)!;
		expect(midPayment.direction).to.equal(PaymentDirection.OUTGOING);
		expect(midPayment.status).to.equal(PaymentStatus.PENDING);
		expect(midPayment.auxiliary).to.equal(undefined);
		expect(midPayment.preimage).to.equal(undefined);
		expect(midPayment.amountMsat).to.equal(OUTGOING_BTC_MSAT);
		expect(midPayment.incomingSettlement?.status).to.equal(
			PaymentStatus.COMPLETED
		);
		expect(midPayment.incomingSettlement?.auxiliary).to.equal(true);
		expect(midPayment.incomingSettlement?.amountMsat).to.equal(INVOICE_MSAT);

		const midView = alice.node.getOutgoingHtlcs(invoice.paymentHash);
		expect(midView.status).to.equal(PaymentStatus.PENDING);
		expect(midView.preimage).to.equal(undefined);
		expect(midView.resolved).to.equal(false);
		expect(midView.htlcs).to.have.lengthOf(1);
		expect(midView.htlcs[0].state).to.equal('offered');
		expect(midView.htlcs[0].terminal).to.equal(false);

		const midDirectional = alice.node.getDirectionalSettlement(
			invoice.paymentHash
		);
		expect(midDirectional.outgoing?.status).to.equal(PaymentStatus.PENDING);
		expect(midDirectional.outgoing?.preimage).to.equal(undefined);
		expect(midDirectional.incoming?.status).to.equal(PaymentStatus.COMPLETED);
		expect(midDirectional.incoming?.auxiliary).to.equal(true);
		expect(midDirectional.outgoingHtlcs.resolved).to.equal(false);

		const midStored = alice.storage!.loadPayment(hashHex)!;
		expect(midStored.direction).to.equal(PaymentDirection.OUTGOING);
		expect(midStored.status).to.equal(PaymentStatus.PENDING);
		expect(midStored.preimage).to.equal(undefined);
		expect(midStored.auxiliary).to.equal(undefined);
		expect(midStored.incomingSettlement?.status).to.equal(
			PaymentStatus.COMPLETED
		);
		expect(midStored.incomingSettlement?.auxiliary).to.equal(true);

		// A duplicate incoming HTLC on the same hash while outgoing is still PENDING
		// must be rejected as already completed (not settled a second time).
		const dupLogs: string[] = [];
		alice.node.on('log', (entry: { action?: string }) => {
			if (entry.action) dupLogs.push(entry.action);
		});
		const internals = alice.node as unknown as {
			handleFinalHopHtlc: (
				channelId: Buffer,
				htlcId: bigint,
				amountMsat: bigint,
				paymentHash: Buffer,
				hopPayload: {
					amountToForwardMsat: bigint;
					outgoingCltvValue: number;
					paymentSecret?: Buffer;
				},
				incomingCltvExpiry: number
			) => void;
		};
		internals.handleFinalHopHtlc(
			assetChannelId,
			999n,
			INVOICE_MSAT,
			invoice.paymentHash,
			{
				amountToForwardMsat: INVOICE_MSAT,
				outgoingCltvValue: alice.node.getCurrentBlockHeight() + 40,
				paymentSecret: invoice.paymentSecret
			},
			alice.node.getCurrentBlockHeight() + 80
		);
		expect(dupLogs).to.include('payment_already_completed');
		expect(receivedEvents).to.have.lengthOf(1);

		// Release Bob's BTC fulfill: outgoing leg now completes cleanly.
		ctrl.releasePaused();
		const settledWait = await waitPromise;
		await turns(40);

		expect(waitResolved).to.equal(true);
		expect(settledWait.direction).to.equal(PaymentDirection.OUTGOING);
		expect(settledWait.status).to.equal(PaymentStatus.COMPLETED);
		expect(settledWait.preimage).to.not.equal(undefined);

		expect(sentEvents).to.have.lengthOf(1);
		expect(sentEvents[0].direction).to.equal(PaymentDirection.OUTGOING);
		expect(sentEvents[0].status).to.equal(PaymentStatus.COMPLETED);
		expect(sentEvents[0].auxiliary).to.equal(undefined);
		expect(sentEvents[0].preimage).to.not.equal(undefined);

		const finalDirectional = alice.node.getDirectionalSettlement(
			invoice.paymentHash
		);
		expect(finalDirectional.outgoing?.status).to.equal(PaymentStatus.COMPLETED);
		expect(finalDirectional.outgoing?.auxiliary).to.equal(undefined);
		expect(finalDirectional.outgoing?.preimage).to.not.equal(undefined);
		expect(finalDirectional.incoming?.status).to.equal(PaymentStatus.COMPLETED);
		expect(finalDirectional.incoming?.auxiliary).to.equal(true);
		expect(finalDirectional.outgoingHtlcs.resolved).to.equal(true);
		expect(finalDirectional.outgoingHtlcs.preimage?.toString('hex')).to.equal(
			finalDirectional.outgoing?.preimage?.toString('hex')
		);

		// Outgoing HTLC mapping cleaned up in both memory and SQLite.
		const liveMap = (
			alice.node as unknown as { htlcPaymentMap: Map<string, string> }
		).htlcPaymentMap;
		expect([...liveMap.values()]).to.not.include(hashHex);
		expect(
			alice
				.storage!.loadAllHtlcPaymentMappings()
				.filter((m) => m.paymentHashHex === hashHex)
		).to.have.lengthOf(0);

		// MissionControl recorded success on the outgoing hop SCID.
		const mcPenalties = (
			alice.node as unknown as {
				missionControl: {
					penalties: Map<string, { successCount: number }>;
				};
			}
		).missionControl.penalties;
		expect(mcPenalties.get(btcScid.toString('hex'))?.successCount).to.equal(1);
	});

	it('gates circular asset-out / BTC-in under sendInParts behind opt-in allowSelfInvoice (single-part only)', async () => {
		const tag = 'circular-asset-out-btc-in';
		fixRandomness(tag);

		const btcRef: { id?: Buffer } = {};
		const alice = assetHost(tag, 1, { ...SEND_IN_PARTS }, { sqlite: true });
		const bob = assetHost(
			tag,
			2,
			{
				valueIncomingHtlc: (incoming) =>
					incoming.auxiliaryAmount === undefined
						? undefined
						: incoming.auxiliaryAmount * 1000n,
				prepareForward: (request): IAuxiliaryForwardTerms | undefined => {
					if (request.incoming.auxiliaryAmount === undefined) return undefined;
					return {
						incomingValueMsat: request.incoming.auxiliaryAmount * 1000n
					};
				}
			},
			{ sqlite: true }
		);
		hosts.push(alice, bob);

		const ctrl = connectControlled(alice, bob, btcRef);
		const btcChannelId = openReadyChannel(bob.node, alice.node, 2_000_000n);
		btcRef.id = btcChannelId;
		const assetChannelId = await openAssetChannel(alice, bob, {
			tag: `${tag}-asset`,
			openerUnits: 20_000n,
			acceptorUnits: 0n
		});
		const { btcScid, assetScid } = registerDirectScids(
			alice.node,
			bob.node,
			btcChannelId,
			assetChannelId
		);

		const invoice = alice.node.createInvoice({
			amountMsat: INVOICE_MSAT,
			description: 'circular btc receipt'
		});
		const sellRoute = {
			hops: [
				{
					pubkey: Buffer.from(bob.node.getNodeId(), 'hex'),
					shortChannelId: assetScid,
					amountToForwardMsat: INVOICE_MSAT + 10_000n,
					outgoingCltvValue: 80
				},
				{
					pubkey: Buffer.from(alice.node.getNodeId(), 'hex'),
					shortChannelId: btcScid,
					amountToForwardMsat: INVOICE_MSAT,
					outgoingCltvValue: 40
				}
			]
		};
		const assetPayment = {
			channelId: assetChannelId,
			wireAmountMsat: CARRIER_MSAT,
			customRecords: amountRecord(UNITS + 10n)
		};

		// 1. Default (without allowSelfInvoice): refused with ASSET_PAYMENT_UNSUPPORTED.
		expect(() =>
			alice.node.sendPaymentToRoute(
				sellRoute,
				invoice.paymentHash,
				40,
				invoice.paymentSecret,
				INVOICE_MSAT,
				undefined,
				undefined,
				undefined,
				{ assetPayment }
			)
		).to.throw(AuxiliaryPaymentError, /invoice of this node/);

		// 2. Multi-part (totalMsat > final hop amount) is refused even with allowSelfInvoice.
		expect(() =>
			alice.node.sendPaymentToRoute(
				{
					hops: [
						sellRoute.hops[0],
						{
							...sellRoute.hops[1],
							amountToForwardMsat: INVOICE_MSAT / 2n
						}
					]
				},
				invoice.paymentHash,
				40,
				invoice.paymentSecret,
				INVOICE_MSAT,
				undefined,
				undefined,
				undefined,
				{ assetPayment, allowSelfInvoice: true }
			)
		).to.throw(AuxiliaryPaymentError, /invoice of this node/);

		// 3. Single-part with allowSelfInvoice: true succeeds and settles both legs independently.
		const receivedEvents: IPaymentInfo[] = [];
		const sentEvents: IPaymentInfo[] = [];
		alice.node.on('payment:received', (p) => receivedEvents.push({ ...p }));
		alice.node.on('payment:sent', (p) => sentEvents.push({ ...p }));

		expect(ctrl.pausedCount()).to.equal(0);
		alice.node.sendPaymentToRoute(
			sellRoute,
			invoice.paymentHash,
			40,
			invoice.paymentSecret,
			INVOICE_MSAT,
			undefined,
			undefined,
			undefined,
			{ assetPayment, allowSelfInvoice: true }
		);
		await turns(80);

		expect(receivedEvents).to.have.lengthOf(1);
		expect(receivedEvents[0].direction).to.equal(PaymentDirection.INCOMING);
		expect(receivedEvents[0].status).to.equal(PaymentStatus.COMPLETED);
		expect(receivedEvents[0].auxiliary).to.equal(undefined);
		expect(receivedEvents[0].amountMsat).to.equal(INVOICE_MSAT);

		expect(sentEvents).to.have.lengthOf(1);
		expect(sentEvents[0].direction).to.equal(PaymentDirection.OUTGOING);
		expect(sentEvents[0].status).to.equal(PaymentStatus.COMPLETED);
		expect(sentEvents[0].auxiliary).to.equal(true);
		expect(sentEvents[0].preimage).to.not.equal(undefined);

		const view = alice.node.getDirectionalSettlement(invoice.paymentHash);
		expect(view.outgoing?.status).to.equal(PaymentStatus.COMPLETED);
		expect(view.outgoing?.auxiliary).to.equal(true);
		expect(view.outgoing?.preimage).to.not.equal(undefined);
		expect(view.incoming?.status).to.equal(PaymentStatus.COMPLETED);
		expect(view.incoming?.auxiliary).to.equal(undefined);
		expect(view.outgoingHtlcs.resolved).to.equal(true);

		const liveMap = (
			alice.node as unknown as { htlcPaymentMap: Map<string, string> }
		).htlcPaymentMap;
		expect([...liveMap.values()]).to.not.include(
			invoice.paymentHash.toString('hex')
		);
	});

	it('recovers across restart between incoming settlement and outgoing fulfillment, and handles replay idempotently', async () => {
		const tag = 'circular-restart-recovery';
		fixRandomness(tag);

		const aliceDb = tempSqlitePath('alice-restart');
		const btcRef: { id?: Buffer } = {};
		const assetRef: { id?: Buffer } = {};
		const valueHook = {
			valueIncomingHtlc: (incoming: {
				auxiliaryAmount?: bigint;
			}): bigint | undefined =>
				incoming.auxiliaryAmount === undefined
					? undefined
					: incoming.auxiliaryAmount * 1000n
		};

		const alice1 = assetHost(tag, 1, valueHook, { sqlitePath: aliceDb });
		const aliceId = alice1.node.getNodeId();
		const bob = assetHost(
			tag,
			2,
			{
				prepareForward: (request): IAuxiliaryForwardTerms | undefined => {
					if (!request.shortChannelId.equals(QUOTE_SCID)) return undefined;
					return {
						outgoingChannel: {
							channelId: assetRef.id!,
							peerPubkey: aliceId
						},
						outgoingHtlc: {
							customRecords: amountRecord(UNITS),
							wireAmountMsat: CARRIER_MSAT
						}
					};
				}
			},
			{ sqlite: true }
		);
		hosts.push(alice1, bob);

		const ctrl = connectControlled(alice1, bob, btcRef);
		const btcChannelId = openReadyChannel(alice1.node, bob.node, 2_000_000n);
		btcRef.id = btcChannelId;
		const assetChannelId = await openAssetChannel(bob, alice1, {
			tag: `${tag}-asset`,
			openerUnits: 20_000n,
			acceptorUnits: 0n
		});
		assetRef.id = assetChannelId;
		const { btcScid } = registerDirectScids(
			alice1.node,
			bob.node,
			btcChannelId,
			assetChannelId
		);

		const invoice = alice1.node.createInvoice({
			amountMsat: INVOICE_MSAT,
			description: 'restart mid circular'
		});
		const hashHex = invoice.paymentHash.toString('hex');

		// Pause Bob's BTC fulfill so incoming asset settles and persists, then crash Alice.
		ctrl.pauseBtcFulfill = true;
		alice1.node.sendPaymentToRoute(
			{
				hops: [
					{
						pubkey: Buffer.from(bob.node.getNodeId(), 'hex'),
						shortChannelId: btcScid,
						amountToForwardMsat: OUTGOING_BTC_MSAT,
						outgoingCltvValue: 80
					},
					{
						pubkey: Buffer.from(aliceId, 'hex'),
						shortChannelId: QUOTE_SCID,
						amountToForwardMsat: INVOICE_MSAT,
						outgoingCltvValue: 40
					}
				]
			},
			invoice.paymentHash,
			40,
			invoice.paymentSecret,
			INVOICE_MSAT
		);
		await turns(40);
		expect(ctrl.pausedCount()).to.be.greaterThan(0);

		// Simulate crash before outgoing BTC fulfill reaches Alice.
		alice1.node.destroy();
		alice1.storage!.close();

		// Restart Alice from the same SQLite file (constructor restores state).
		const alice2 = assetHost(tag, 1, valueHook, { sqlitePath: aliceDb });
		hosts.push(alice2);

		const restored = alice2.node.getDirectionalSettlement(invoice.paymentHash);
		expect(restored.outgoing?.direction).to.equal(PaymentDirection.OUTGOING);
		expect(restored.outgoing?.status).to.equal(PaymentStatus.PENDING);
		expect(restored.outgoing?.preimage).to.equal(undefined);
		expect(restored.incoming?.status).to.equal(PaymentStatus.COMPLETED);
		expect(restored.incoming?.auxiliary).to.equal(true);
		expect(restored.outgoingHtlcs.preimage).to.equal(undefined);
		expect(restored.outgoingHtlcs.resolved).to.equal(false);

		// Also verify replay path idempotency on an uncleaned outgoing mapping
		// where this.preimages ALREADY holds the invoice preimage.
		const sentEvents: IPaymentInfo[] = [];
		const htlcEvents: IPaymentHtlcResolvedEvent[] = [];
		alice2.node.on('payment:sent', (p) => sentEvents.push({ ...p }));
		alice2.node.on('payment:htlc-resolved', (e) => htlcEvents.push(e));

		const liveInternals = alice2.node as unknown as {
			preimages: Map<string, Buffer>;
			htlcPaymentMap: Map<string, string>;
			handleHtlcFulfilled: (
				channelId: Buffer,
				htlcId: bigint,
				preimage: Buffer,
				replay?: boolean
			) => boolean;
		};
		const preimage = liveInternals.preimages.get(hashHex)!;
		expect(preimage).to.not.equal(undefined);
		const outEntry = [...liveInternals.htlcPaymentMap.entries()].find(
			([, h]) => h === hashHex
		);
		expect(outEntry).to.not.equal(undefined);
		const htlcId = BigInt(outEntry![0].split(':offered-')[1]);

		// First replay completes outgoing bookkeeping and deletes the mapping.
		expect(
			liveInternals.handleHtlcFulfilled(btcChannelId, htlcId, preimage, true)
		).to.equal(true);
		expect(sentEvents).to.have.lengthOf(1);
		expect(htlcEvents).to.have.lengthOf(1);
		expect(alice2.node.getPayment(invoice.paymentHash)?.status).to.equal(
			PaymentStatus.COMPLETED
		);
		expect(
			alice2.node.getPayment(invoice.paymentHash)?.preimage?.equals(preimage)
		).to.equal(true);
		expect(liveInternals.htlcPaymentMap.has(outEntry![0])).to.equal(false);
		expect(
			alice2
				.storage!.loadAllHtlcPaymentMappings()
				.filter((m) => m.paymentHashHex === hashHex)
		).to.have.lengthOf(0);

		// Second replay is a strict no-op: returns false and fires no duplicate events.
		expect(
			liveInternals.handleHtlcFulfilled(btcChannelId, htlcId, preimage, true)
		).to.equal(false);
		expect(sentEvents).to.have.lengthOf(1);
		expect(htlcEvents).to.have.lengthOf(1);

		// Reconnecting after replay keeps channels healthy without errors.
		connectControlled(alice2, bob, { id: undefined });
		await reconnectHosts(alice2, bob);
		expect(
			alice2.node.getChannelManager().getChannel(btcChannelId)?.getState()
		).to.equal(ChannelState.NORMAL);
	});

	it('settles a circular self-payment on the private splice profile path without failing back', () => {
		const tag = 'circular-profile-settle';
		fixRandomness(tag);

		const db = tempSqlitePath('profile-circular');
		const alice = assetHost(tag, 1, {}, { sqlitePath: db });
		hosts.push(alice);

		const invoice = alice.node.createInvoice({
			amountMsat: INVOICE_MSAT,
			description: 'profile circular receive'
		});
		const hashHex = invoice.paymentHash.toString('hex');
		const profileChannelId = hash('profile-channel');
		const profileChannelHex = profileChannelId.toString('hex');
		const internals = alice.node as unknown as {
			preimages: Map<string, Buffer>;
			payments: Map<string, IPaymentInfo>;
			receivedHtlcCarriesUnits: (channelId: Buffer, htlcId: bigint) => boolean;
			settleProfilePayment: (
				channelId: Buffer,
				htlcId: bigint,
				paymentHash: Buffer,
				preimage: Buffer,
				declaredMsat: bigint,
				htlcMsat: bigint
			) => void;
			decidedProfilePreimage: (
				channelHex: string,
				htlcId: bigint,
				paymentHash: Buffer
			) => Buffer | undefined;
			settledByRecord: (
				channelId: Buffer,
				htlcId: bigint,
				paymentHash: Buffer
			) => boolean;
		};
		const preimage = internals.preimages.get(hashHex)!;

		// Simulate outgoing leg already dispatched on the same hash.
		const outgoing: IPaymentInfo = {
			paymentHash: invoice.paymentHash,
			amountMsat: OUTGOING_BTC_MSAT,
			status: PaymentStatus.PENDING,
			direction: PaymentDirection.OUTGOING,
			createdAt: Date.now()
		};
		internals.payments.set(hashHex, outgoing);
		alice.storage!.savePayment(hashHex, outgoing);

		const cm = alice.node.getChannelManager() as unknown as {
			fulfillHtlc: (
				channelId: Buffer,
				htlcId: bigint,
				pre: Buffer
			) => { ok: boolean; actions: unknown[] };
			failHtlc: (
				channelId: Buffer,
				htlcId: bigint,
				reason: Buffer
			) => { ok: boolean; actions: unknown[] };
		};
		const calls: string[] = [];
		let persistedBeforeFulfill = false;
		internals.receivedHtlcCarriesUnits = (): boolean => true;
		cm.failHtlc = (): { ok: boolean; actions: unknown[] } => {
			calls.push('fail');
			return { ok: true, actions: [] };
		};
		cm.fulfillHtlc = (): { ok: boolean; actions: unknown[] } => {
			calls.push('fulfill');
			persistedBeforeFulfill =
				alice.storage!.loadPayment(hashHex)?.incomingSettlement?.status ===
				PaymentStatus.COMPLETED;
			return { ok: true, actions: [] };
		};

		const received: IPaymentInfo[] = [];
		alice.node.on('payment:received', (p) => received.push({ ...p }));

		internals.settleProfilePayment(
			profileChannelId,
			0n,
			invoice.paymentHash,
			preimage,
			INVOICE_MSAT,
			INVOICE_MSAT
		);

		expect(calls).to.deep.equal(['fulfill']);
		expect(persistedBeforeFulfill).to.equal(true);
		expect(received).to.have.lengthOf(1);
		expect(received[0].direction).to.equal(PaymentDirection.INCOMING);
		expect(received[0].status).to.equal(PaymentStatus.COMPLETED);
		expect(received[0].auxiliary).to.equal(true);
		expect(alice.node.getPayment(invoice.paymentHash)?.direction).to.equal(
			PaymentDirection.OUTGOING
		);
		expect(alice.node.getPayment(invoice.paymentHash)?.status).to.equal(
			PaymentStatus.PENDING
		);
		expect(
			internals.settledByRecord(profileChannelId, 0n, invoice.paymentHash)
		).to.equal(true);
		expect(
			internals
				.decidedProfilePreimage(profileChannelHex, 0n, invoice.paymentHash)
				?.equals(preimage)
		).to.equal(true);
	});

	it('does not misclassify a failed outgoing self-payment as fulfilled or block retry', async () => {
		const tag = 'circular-failed-retry';
		fixRandomness(tag);

		const aliceDb = tempSqlitePath('alice-fail-retry');
		const alice = assetHost(tag, 1, {}, { sqlitePath: aliceDb });
		const bob = assetHost(tag, 2, {}, { sqlite: true });
		hosts.push(alice, bob);

		const btcRef: { id?: Buffer } = {};
		connectControlled(alice, bob, btcRef);
		const btcChannelId = openReadyChannel(alice.node, bob.node, 2_000_000n);
		btcRef.id = btcChannelId;
		const btcScid = scidForIndex(0);
		alice.node.registerChannelScid(btcChannelId, btcScid);
		bob.node.registerChannelScid(btcChannelId, btcScid);

		const invoice = alice.node.createInvoice({
			amountMsat: INVOICE_MSAT,
			description: 'retryable self invoice'
		});
		const unknownScid = hash('unknown-second-hop').subarray(0, 8);

		const sendAttempt = (): void => {
			alice.node.sendPaymentToRoute(
				{
					hops: [
						{
							pubkey: Buffer.from(bob.node.getNodeId(), 'hex'),
							shortChannelId: btcScid,
							amountToForwardMsat: OUTGOING_BTC_MSAT,
							outgoingCltvValue: 80
						},
						{
							pubkey: Buffer.from(alice.node.getNodeId(), 'hex'),
							shortChannelId: unknownScid,
							amountToForwardMsat: INVOICE_MSAT,
							outgoingCltvValue: 40
						}
					]
				},
				invoice.paymentHash,
				40,
				invoice.paymentSecret,
				INVOICE_MSAT
			);
		};

		// First attempt fails at Bob (unknown next hop).
		sendAttempt();
		await turns(40);

		const failedView = alice.node.getOutgoingHtlcs(invoice.paymentHash);
		expect(failedView.status).to.equal(PaymentStatus.FAILED);
		expect(failedView.preimage).to.equal(undefined);
		expect(failedView.resolved).to.equal(true);
		expect(failedView.htlcs.every((h) => h.state !== 'fulfilled')).to.equal(
			true
		);

		// Retrying on the same self-invoice must NOT falsely throw DUPLICATE_PAYMENT
		// despite the invoice's preimage being persisted in SQLite.
		expect(() => sendAttempt()).to.not.throw();
		await turns(40);
		expect(alice.node.getOutgoingHtlcs(invoice.paymentHash).preimage).to.equal(
			undefined
		);
	});
});
