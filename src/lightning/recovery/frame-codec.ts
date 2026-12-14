/**
 * Recovery frame codec (docs/RECOVERY-PROTOCOL.md 5.3, Phase 2).
 *
 * Encodes a RecoveryFrame's typed payload (mutations, outbound messages, and
 * an optional full-state snapshot) to a deterministic JSON byte string and
 * back. The codec reuses the storage layer's serializers for every
 * state-bearing shape, which is what makes reconstruction byte-identical to
 * direct writes: a channel state decoded from a frame is EXACTLY the object
 * `saveChannel` would have been handed at commit time, so the row it produces
 * is the row the live node wrote.
 *
 * The frame hash is computed over these plaintext bytes; encode once, store,
 * decode on replay. JSON key order follows object insertion order, which this
 * module keeps fixed, so hashing the encoded bytes is stable.
 */

import type { IFforVoucherArchive } from '../ffor/voucher-archive';
import { validateFforVoucherArchive } from '../ffor/voucher-archive';
import { validateCompositeSpliceRecord } from '../channel/composite-splice-record';
import { sha256 } from '../crypto/provider';
import type {
	ISerializedChannelState,
	ISerializedPaymentInfo
} from '../storage/serialization';
import {
	serializeChannelState,
	deserializeChannelState,
	serializeChainMonitorState,
	deserializeChainMonitorState,
	serializePaymentInfo,
	deserializePaymentInfo,
	serializedChannelCarriesAssetState
} from '../storage/serialization';
import { isOverlayChannel } from '../channel/types';
import {
	addWithoutOnion,
	hasReferencedAddOnions,
	restoreAddOnion
} from '../storage/add-onion';
import { usesCompactHtlcHistory } from '../storage/htlc-history';
import type {
	IForwardingEvent,
	IInvoiceInfo,
	IRecoveryOutboxMessage
} from '../storage/types';
import type {
	IOriginalDeviceStreamHead,
	IOriginalDeviceStreamHeads,
	RecoveryDurability,
	RecoveryFrame,
	RecoveryMutation,
	RecoveryOutboundMessage,
	RecoverySnapshot
} from './types';

/** JSON-safe encoding of one RecoveryMutation. */
interface IEncodedMutation {
	type: RecoveryMutation['type'];
	[key: string]: unknown;
}

interface IEncodedOutboundMessage {
	peerId: string;
	channelId?: string;
	messageType: number;
	wireMessage: string;
	disposition: IRecoveryOutboxMessage['disposition'];
	/** Version 4 snapshots: an add without the onion its channel's HTLC holds. */
	onionFromHtlc?: true;
}

interface IEncodedSnapshot {
	fforVouchers?: IFforVoucherArchive[];
	/** Snapshot content schema, authenticated by the frame hash. Written
	 *  first so its bytes sit at a stable position; conditional so frames
	 *  captured before the field existed re-encode byte-identically. */
	schemaVersion?: string;
	/** Conditional for the same reason: only a paged snapshot carries it. */
	pageFrames?: number;
	channels: Array<{
		channelId: string;
		state: ISerializedChannelState;
		peerPubkey: string;
	}>;
	keyIndices: Array<{ channelId: string; channelIndex: number }>;
	chainMonitors: Array<{ channelId: string; state: string }>;
	preimages: Array<{ paymentHash: string; preimage: string }>;
	payments: Array<{ paymentHash: string; payment: ISerializedPaymentInfo }>;
	paymentSecrets: Array<{ paymentHash: string; secret: string }>;
	htlcPaymentMappings: Array<{ key: string; paymentHash: string }>;
	forwardedHtlcs: Array<{
		outKey: string;
		inChannelId: string;
		inHtlcId: string;
	}>;
	htlcSharedSecrets: Array<{ key: string; secret: string }>;
	invoices: Array<{ paymentHash: string; invoice: IEncodedInvoice }>;
	invoicePathIds: Array<{ paymentHash: string; pathId: string }>;
	forwardingEvents: IEncodedForwardingEvent[];
	outbox: Array<IEncodedOutboundMessage & { frameSequence: number | null }>;
}

/** IInvoiceInfo with its one bigint field made JSON-safe. */
type IEncodedInvoice = Omit<IInvoiceInfo, 'amountMsat'> & {
	amountMsat?: string;
};

type IEncodedForwardingEvent = Omit<
	Omit<IForwardingEvent, 'id'>,
	| 'amountInMsat'
	| 'amountOutMsat'
	| 'feeMsat'
	| 'inAuxiliaryAmount'
	| 'inWireAmountMsat'
	| 'outAuxiliaryAmount'
	| 'outWireAmountMsat'
> & {
	amountInMsat: string;
	amountOutMsat: string;
	feeMsat: string;
	inAuxiliaryAmount?: string;
	inWireAmountMsat?: string;
	outAuxiliaryAmount?: string;
	outWireAmountMsat?: string;
};

function encodeInvoice(invoice: IInvoiceInfo): IEncodedInvoice {
	const { amountMsat, ...rest } = invoice;
	return amountMsat != null
		? { ...rest, amountMsat: amountMsat.toString() }
		: { ...rest };
}

function decodeInvoice(encoded: IEncodedInvoice): IInvoiceInfo {
	const { amountMsat, ...rest } = encoded;
	return amountMsat != null
		? { ...rest, amountMsat: BigInt(amountMsat) }
		: { ...rest };
}

/**
 * Issue #2098, step 7: the bigint fields of a forward with an asset leg,
 * written as decimal strings like the amounts. A decoder that does not know
 * them spreads them as strings, and its storage names its own columns.
 */
const FORWARDING_EVENT_AUXILIARY_AMOUNTS = [
	'inAuxiliaryAmount',
	'inWireAmountMsat',
	'outAuxiliaryAmount',
	'outWireAmountMsat'
] as const;

/**
 * #2187 Step 5a (section 9): a leg's allocations of the private splice
 * profile, their units as decimal strings, since the frame's JSON cannot
 * carry a bigint inside an array. A decoder that does not know them spreads
 * them as they are, and its storage ignores them.
 */
const FORWARDING_EVENT_ALLOCATIONS = [
	'inAllocations',
	'outAllocations'
] as const;

function encodeForwardingEvent(
	event: Omit<IForwardingEvent, 'id'>
): IEncodedForwardingEvent {
	const encoded: Record<string, unknown> = {
		...event,
		amountInMsat: event.amountInMsat.toString(),
		amountOutMsat: event.amountOutMsat.toString(),
		feeMsat: event.feeMsat.toString()
	};
	for (const key of FORWARDING_EVENT_AUXILIARY_AMOUNTS) {
		const value = event[key];
		if (value !== undefined) encoded[key] = value.toString();
	}
	for (const key of FORWARDING_EVENT_ALLOCATIONS) {
		const value = event[key];
		if (value !== undefined)
			encoded[key] = value.map((a): { assetId: string; units: string } => ({
				assetId: a.assetId,
				units: a.units.toString()
			}));
	}
	return encoded as unknown as IEncodedForwardingEvent;
}

function decodeForwardingEvent(
	encoded: IEncodedForwardingEvent
): Omit<IForwardingEvent, 'id'> {
	const decoded: Record<string, unknown> = {
		...encoded,
		amountInMsat: BigInt(encoded.amountInMsat),
		amountOutMsat: BigInt(encoded.amountOutMsat),
		feeMsat: BigInt(encoded.feeMsat)
	};
	for (const key of FORWARDING_EVENT_AUXILIARY_AMOUNTS) {
		const value = (encoded as unknown as Record<string, unknown>)[key];
		if (typeof value === 'string') decoded[key] = BigInt(value);
	}
	for (const key of FORWARDING_EVENT_ALLOCATIONS) {
		const value = (encoded as unknown as Record<string, unknown>)[key];
		if (Array.isArray(value))
			decoded[key] = value.map(
				(a: {
					assetId: string;
					units: string;
				}): {
					assetId: string;
					units: bigint;
				} => ({ assetId: a.assetId, units: BigInt(a.units) })
			);
	}
	return decoded as unknown as Omit<IForwardingEvent, 'id'>;
}

interface IEncodedFrame {
	version: RecoveryFrame['version'];
	writerEpoch: string;
	sequence: string;
	previousFrameHash: string;
	timestamp: number;
	mutations: IEncodedMutation[];
	outboundMessages: IEncodedOutboundMessage[];
	durability?: RecoveryDurability;
	durabilityPolicy?: number;
	snapshot?: IEncodedSnapshot;
	originalDeviceChannel?: RecoveryFrame['originalDeviceChannel'];
}

/** The only durability values a frame may declare (spec 5.8). */
const DURABILITY_VALUES: readonly RecoveryDurability[] = [
	'local',
	'async-remote',
	'quorum'
];

function encodeMutation(
	mutation: RecoveryMutation,
	version: RecoveryFrame['version'] = 2
): IEncodedMutation {
	switch (mutation.type) {
		case 'ffor_voucher':
			return {
				type: mutation.type,
				record: validateFforVoucherArchive(mutation.record)
			};
		case 'composite_splice':
			return {
				type: mutation.type,
				record: validateCompositeSpliceRecord(mutation.record)
			};
		case 'channel_state':
			return {
				type: mutation.type,
				channelId: mutation.channelId,
				// Only the snapshots this commit writes: the snapshot frame and
				// the deltas before this one carry the rest.
				state: serializeChannelState(mutation.state, {
					legacyHtlcHistory: version === 1,
					htlcHistory: 'unsaved',
					addOnionsByReference: version >= 4
				}),
				peerPubkey: mutation.peerPubkey
			};
		case 'channel_key_index':
			return {
				type: mutation.type,
				channelId: mutation.channelId,
				channelIndex: mutation.channelIndex
			};
		case 'chain_monitor':
			return {
				type: mutation.type,
				channelId: mutation.channelId,
				state: serializeChainMonitorState(mutation.state)
			};
		case 'payment_preimage':
			return {
				type: mutation.type,
				paymentHash: mutation.paymentHash,
				preimage: mutation.preimage.toString('hex')
			};
		case 'htlc_payment_mapping':
			return {
				type: mutation.type,
				htlcKey: mutation.htlcKey,
				paymentHash: mutation.paymentHash
			};
		case 'delete_htlc_payment_mapping':
			return { type: mutation.type, htlcKey: mutation.htlcKey };
		case 'htlc_shared_secret':
			return {
				type: mutation.type,
				key: mutation.key,
				secret: mutation.secret.toString('hex')
			};
		case 'delete_htlc_shared_secret':
			return { type: mutation.type, key: mutation.key };
		case 'forwarded_htlc':
			return {
				type: mutation.type,
				outKey: mutation.outKey,
				inChannelId: mutation.inChannelId.toString('hex'),
				inHtlcId: mutation.inHtlcId.toString()
			};
		case 'delete_forwarded_htlc':
			return { type: mutation.type, outKey: mutation.outKey };
		case 'payment_state':
			return {
				type: mutation.type,
				paymentHash: mutation.paymentHash,
				payment: serializePaymentInfo(mutation.payment)
			};
		case 'payment_secret':
			return {
				type: mutation.type,
				paymentHash: mutation.paymentHash,
				secret: mutation.secret.toString('hex')
			};
		case 'delete_payment_secret':
		case 'delete_payment':
		case 'delete_preimage':
		case 'delete_invoice':
		case 'delete_invoice_path_id':
			return { type: mutation.type, paymentHash: mutation.paymentHash };
		case 'invoice_state':
			return {
				type: mutation.type,
				paymentHash: mutation.paymentHash,
				invoice: encodeInvoice(mutation.invoice)
			};
		case 'invoice_path_id':
			return {
				type: mutation.type,
				paymentHash: mutation.paymentHash,
				pathId: mutation.pathId.toString('hex')
			};
		case 'forwarding_event':
			return {
				type: mutation.type,
				event: encodeForwardingEvent(mutation.event)
			};
		case 'channel_closed':
			return { type: mutation.type, channelId: mutation.channelId };
		case 'outbox_supersede':
			return {
				type: mutation.type,
				channelId: mutation.channelId,
				messageTypes: mutation.messageTypes
			};
	}
}

function decodeMutation(encoded: IEncodedMutation): RecoveryMutation {
	switch (encoded.type) {
		case 'ffor_voucher':
			return {
				type: encoded.type,
				record: validateFforVoucherArchive(encoded.record)
			};
		case 'composite_splice':
			return {
				type: encoded.type,
				record: validateCompositeSpliceRecord(encoded.record)
			};
		case 'channel_state':
			return {
				type: encoded.type,
				channelId: encoded.channelId as string,
				state: deserializeChannelState(
					encoded.state as ISerializedChannelState
				),
				peerPubkey: encoded.peerPubkey as string
			};
		case 'channel_key_index':
			return {
				type: encoded.type,
				channelId: encoded.channelId as string,
				channelIndex: encoded.channelIndex as number
			};
		case 'chain_monitor':
			return {
				type: encoded.type,
				channelId: encoded.channelId as string,
				state: deserializeChainMonitorState(encoded.state as string)
			};
		case 'payment_preimage':
			return {
				type: encoded.type,
				paymentHash: encoded.paymentHash as string,
				preimage: Buffer.from(encoded.preimage as string, 'hex')
			};
		case 'htlc_payment_mapping':
			return {
				type: encoded.type,
				htlcKey: encoded.htlcKey as string,
				paymentHash: encoded.paymentHash as string
			};
		case 'delete_htlc_payment_mapping':
			return { type: encoded.type, htlcKey: encoded.htlcKey as string };
		case 'htlc_shared_secret':
			return {
				type: encoded.type,
				key: encoded.key as string,
				secret: Buffer.from(encoded.secret as string, 'hex')
			};
		case 'delete_htlc_shared_secret':
			return { type: encoded.type, key: encoded.key as string };
		case 'forwarded_htlc':
			return {
				type: encoded.type,
				outKey: encoded.outKey as string,
				inChannelId: Buffer.from(encoded.inChannelId as string, 'hex'),
				inHtlcId: BigInt(encoded.inHtlcId as string)
			};
		case 'delete_forwarded_htlc':
			return { type: encoded.type, outKey: encoded.outKey as string };
		case 'payment_state':
			return {
				type: encoded.type,
				paymentHash: encoded.paymentHash as string,
				payment: deserializePaymentInfo(
					encoded.payment as ISerializedPaymentInfo
				)
			};
		case 'payment_secret':
			return {
				type: encoded.type,
				paymentHash: encoded.paymentHash as string,
				secret: Buffer.from(encoded.secret as string, 'hex')
			};
		case 'delete_payment_secret':
		case 'delete_payment':
		case 'delete_preimage':
		case 'delete_invoice':
		case 'delete_invoice_path_id':
			return { type: encoded.type, paymentHash: encoded.paymentHash as string };
		case 'invoice_state':
			return {
				type: encoded.type,
				paymentHash: encoded.paymentHash as string,
				invoice: decodeInvoice(encoded.invoice as IEncodedInvoice)
			};
		case 'invoice_path_id':
			return {
				type: encoded.type,
				paymentHash: encoded.paymentHash as string,
				pathId: Buffer.from(encoded.pathId as string, 'hex')
			};
		case 'forwarding_event':
			return {
				type: encoded.type,
				event: decodeForwardingEvent(encoded.event as IEncodedForwardingEvent)
			};
		case 'channel_closed':
			return { type: encoded.type, channelId: encoded.channelId as string };
		case 'outbox_supersede':
			return {
				type: encoded.type,
				channelId: encoded.channelId as string,
				messageTypes: encoded.messageTypes as number[] | undefined
			};
		default:
			throw new Error(
				`Unknown recovery mutation type: ${String(encoded.type)}`
			);
	}
}

function encodeOutboundMessage(
	message: RecoveryOutboundMessage
): IEncodedOutboundMessage {
	return {
		peerId: message.peerId,
		channelId: message.channelId,
		messageType: message.messageType,
		wireMessage: message.wireMessage.toString('hex'),
		disposition: message.disposition
	};
}

function decodeOutboundMessage(
	encoded: IEncodedOutboundMessage
): RecoveryOutboundMessage {
	return {
		peerId: encoded.peerId,
		channelId: encoded.channelId,
		messageType: encoded.messageType,
		wireMessage: Buffer.from(encoded.wireMessage, 'hex'),
		disposition: encoded.disposition
	};
}

function encodeSnapshot(
	snapshot: RecoverySnapshot,
	version: RecoveryFrame['version']
): IEncodedSnapshot {
	return {
		// Pure passthrough, no default: a decoded pre-field frame must
		// re-encode to its stored hash byte for byte.
		...(snapshot.schemaVersion !== undefined
			? { schemaVersion: snapshot.schemaVersion }
			: {}),
		...(snapshot.pageFrames !== undefined
			? { pageFrames: snapshot.pageFrames }
			: {}),
		...(snapshot.fforVouchers !== undefined
			? { fforVouchers: snapshot.fforVouchers.map(validateFforVoucherArchive) }
			: {}),
		channels: snapshot.channels.map((c) => ({
			channelId: c.channelId,
			state: serializeChannelState(c.state, {
				legacyHtlcHistory: version === 1,
				addOnionsByReference: version >= 4
			}),
			peerPubkey: c.peerPubkey
		})),
		keyIndices: snapshot.keyIndices,
		chainMonitors: snapshot.chainMonitors.map((m) => ({
			channelId: m.channelId,
			state: serializeChainMonitorState(m.state)
		})),
		preimages: snapshot.preimages.map((p) => ({
			paymentHash: p.paymentHash,
			preimage: p.preimage.toString('hex')
		})),
		payments: snapshot.payments.map((p) => ({
			paymentHash: p.paymentHash,
			payment: serializePaymentInfo(p.payment)
		})),
		paymentSecrets: snapshot.paymentSecrets.map((s) => ({
			paymentHash: s.paymentHash,
			secret: s.secret.toString('hex')
		})),
		htlcPaymentMappings: snapshot.htlcPaymentMappings,
		forwardedHtlcs: snapshot.forwardedHtlcs.map((f) => ({
			outKey: f.outKey,
			inChannelId: f.inChannelId.toString('hex'),
			inHtlcId: f.inHtlcId.toString()
		})),
		htlcSharedSecrets: snapshot.htlcSharedSecrets.map((s) => ({
			key: s.key,
			secret: s.secret.toString('hex')
		})),
		invoices: snapshot.invoices.map((i) => ({
			paymentHash: i.paymentHash,
			invoice: encodeInvoice(i.invoice)
		})),
		invoicePathIds: snapshot.invoicePathIds.map((i) => ({
			paymentHash: i.paymentHash,
			pathId: i.pathId.toString('hex')
		})),
		forwardingEvents: snapshot.forwardingEvents.map(encodeForwardingEvent),
		outbox: snapshot.outbox.map((row) => {
			const rest = version >= 4 ? outboxAddWithoutOnion(snapshot, row) : null;
			return {
				...encodeOutboundMessage(row),
				...(rest
					? { wireMessage: rest.toString('hex'), onionFromHtlc: true as const }
					: {}),
				frameSequence: row.frameSequence
			};
		})
	};
}

/**
 * A snapshot's outbox row for an add its channel's pending adds also carry,
 * without the onion that channel's HTLC entry holds. Null for any other row.
 */
function outboxAddWithoutOnion(
	snapshot: RecoverySnapshot,
	row: RecoveryOutboundMessage
): Buffer | null {
	const channel = snapshot.channels.find((c) => c.channelId === row.channelId);
	if (!channel) return null;
	return addWithoutOnion(channel.state.htlcs, row.messageType, row.wireMessage);
}

function decodeSnapshot(encoded: IEncodedSnapshot): RecoverySnapshot {
	// Only a truly ABSENT property means pre-versioning. A declaration that
	// is present but null, non-string or empty is not a legacy shape, it is
	// malformed or evasive (a way to smuggle an unknown snapshot shape past
	// the schema gate); refuse the frame outright.
	if (
		'schemaVersion' in encoded &&
		(typeof encoded.schemaVersion !== 'string' || encoded.schemaVersion === '')
	) {
		throw new Error(
			'Recovery snapshot schemaVersion, when present, must be a nonempty string'
		);
	}
	const hasArchiveSchema =
		encoded.schemaVersion === '2+ffor-vouchers' ||
		encoded.schemaVersion === '2+ffor-vouchers+pages' ||
		encoded.schemaVersion === '2+ffor-vouchers+htlc-history' ||
		encoded.schemaVersion === '2+ffor-vouchers+htlc-history+pages';
	if (
		hasArchiveSchema !== (encoded.fforVouchers !== undefined) ||
		(encoded.fforVouchers !== undefined && !Array.isArray(encoded.fforVouchers))
	) {
		throw new Error(
			'Recovery snapshot FFOR custody does not match its declared schema'
		);
	}
	// Restore trusts this count to say whether the snapshot is whole.
	if (
		'pageFrames' in encoded &&
		(!Number.isSafeInteger(encoded.pageFrames) || encoded.pageFrames! < 1)
	) {
		throw new Error(
			'Recovery snapshot pageFrames, when present, must be a positive integer'
		);
	}
	const channels = encoded.channels.map((c) => ({
		channelId: c.channelId,
		state: deserializeChannelState(c.state),
		peerPubkey: c.peerPubkey
	}));
	return {
		...(encoded.schemaVersion !== undefined
			? { schemaVersion: encoded.schemaVersion }
			: {}),
		...(encoded.pageFrames !== undefined
			? { pageFrames: encoded.pageFrames }
			: {}),
		...(encoded.fforVouchers !== undefined
			? { fforVouchers: encoded.fforVouchers.map(validateFforVoucherArchive) }
			: {}),
		channels,
		keyIndices: encoded.keyIndices,
		chainMonitors: encoded.chainMonitors.map((m) => ({
			channelId: m.channelId,
			state: deserializeChainMonitorState(m.state)
		})),
		preimages: encoded.preimages.map((p) => ({
			paymentHash: p.paymentHash,
			preimage: Buffer.from(p.preimage, 'hex')
		})),
		payments: encoded.payments.map((p) => ({
			paymentHash: p.paymentHash,
			payment: deserializePaymentInfo(p.payment)
		})),
		paymentSecrets: encoded.paymentSecrets.map((s) => ({
			paymentHash: s.paymentHash,
			secret: Buffer.from(s.secret, 'hex')
		})),
		htlcPaymentMappings: encoded.htlcPaymentMappings,
		forwardedHtlcs: encoded.forwardedHtlcs.map((f) => ({
			outKey: f.outKey,
			inChannelId: Buffer.from(f.inChannelId, 'hex'),
			inHtlcId: BigInt(f.inHtlcId)
		})),
		htlcSharedSecrets: encoded.htlcSharedSecrets.map((s) => ({
			key: s.key,
			secret: Buffer.from(s.secret, 'hex')
		})),
		invoices: encoded.invoices.map((i) => ({
			paymentHash: i.paymentHash,
			invoice: decodeInvoice(i.invoice)
		})),
		invoicePathIds: encoded.invoicePathIds.map((i) => ({
			paymentHash: i.paymentHash,
			pathId: Buffer.from(i.pathId, 'hex')
		})),
		forwardingEvents: encoded.forwardingEvents.map(decodeForwardingEvent),
		outbox: encoded.outbox.map((row) => {
			const message = decodeOutboundMessage(row);
			if (row.onionFromHtlc === true) {
				const channel = channels.find((c) => c.channelId === row.channelId);
				if (!channel) {
					throw new Error('An outbox add without its onion names no channel');
				}
				message.wireMessage = restoreAddOnion(
					channel.state.htlcs,
					row.messageType,
					row.wireMessage
				);
			}
			return { ...message, frameSequence: row.frameSequence };
		})
	};
}

/**
 * Throw if a mutation cannot be encoded. The storage write runs the same
 * serializers, so a mutation that fails here fails every commit it joins.
 */
export function assertMutationEncodable(mutation: RecoveryMutation): void {
	JSON.stringify(encodeMutation(mutation));
}

/**
 * The bytes a mutation adds to an encoded frame's mutations array, less the
 * separating comma: JSON.stringify writes a nested value exactly as it would
 * write it alone.
 */
export function encodedMutationBytes(mutation: RecoveryMutation): number {
	return Buffer.byteLength(JSON.stringify(encodeMutation(mutation)), 'utf8');
}

/**
 * Select the format for newly written frames. Historical frames retain theirs.
 * A channel state in a version 3 frame carries only the HTLC snapshots its
 * commit added. Releases before it replace the stored history with what a
 * frame carries, so they must refuse the version rather than replay it.
 */
export function frameVersionForContent(
	frame: RecoveryFrame
): RecoveryFrame['version'] {
	// Version 4 journals a pending add of ours without the onion its HTLC
	// entry carries, which would otherwise take every add's onion twice and
	// let one channel with hundreds of HTLCs in flight outgrow a guardian
	// record. Releases before it would replay those adds truncated.
	if (frame.originalDeviceChannel) return 6;
	const states = [
		...frame.mutations.flatMap((mutation) =>
			mutation.type === 'channel_state' ? [mutation.state] : []
		),
		...(frame.snapshot?.channels.map((channel) => channel.state) ?? [])
	];
	// Version 5 is a version 4 frame that carries the state of an asset
	// channel. A release before it reads a channel state without its asset
	// keys and would restore the channel as an ordinary one, so it must
	// refuse the version. A frame with no asset channel in it keeps the
	// version it always had.
	if (
		states.some(
			(state) =>
				state.auxiliaryState !== undefined ||
				state.fundingTaprootMerkleRoot !== undefined ||
				isOverlayChannel(state.channelType)
		)
	) {
		return 5;
	}
	if (
		states.some(hasReferencedAddOnions) ||
		frame.snapshot?.outbox.some(
			(row) => outboxAddWithoutOnion(frame.snapshot!, row) !== null
		)
	) {
		return 4;
	}
	if (frame.mutations.some((mutation) => mutation.type === 'channel_state')) {
		return 3;
	}
	return frame.snapshot?.channels.some((channel) =>
		usesCompactHtlcHistory(channel.state)
	)
		? 2
		: 1;
}

/** A generation 6 frame's stream heads in their one order (#2151 Step 7, 2.3). */
const STREAM_KEYS = ['update', 'splice', 'channelType', 'conversion'] as const;

/** The heads rebuilt in that order, each exactly `{ sequence, hash }`; any other shape is refused. */
function originalDeviceStreams(value: unknown): IOriginalDeviceStreamHeads {
	const heads = value as Record<string, Record<string, unknown> | null>;
	if (
		!heads ||
		typeof heads !== 'object' ||
		Array.isArray(heads) ||
		Object.keys(heads).length !== STREAM_KEYS.length ||
		STREAM_KEYS.some((key): boolean => {
			const head = heads[key];
			return (
				!head ||
				typeof head !== 'object' ||
				Object.keys(head).length !== 2 ||
				!Number.isSafeInteger(head.sequence) ||
				(head.sequence as number) < 0 ||
				typeof head.hash !== 'string' ||
				!/^[a-f0-9]{64}$/.test(head.hash)
			);
		})
	)
		throw Error('Invalid original-device asset channel recovery frame');
	const head = (
		key: (typeof STREAM_KEYS)[number]
	): IOriginalDeviceStreamHead => ({
		sequence: heads[key]!.sequence as number,
		hash: heads[key]!.hash as string
	});
	return {
		update: head('update'),
		splice: head('splice'),
		channelType: head('channelType'),
		conversion: head('conversion')
	};
}

function originalDeviceCheckpoint(
	frame: RecoveryFrame
): NonNullable<RecoveryFrame['originalDeviceChannel']> {
	const row = frame.originalDeviceChannel;
	if (
		!row ||
		frame.version !== 6 ||
		frame.writerEpoch !== 1n ||
		frame.sequence < 1n ||
		frame.sequence > BigInt(Number.MAX_SAFE_INTEGER) ||
		frame.previousFrameHash.length !== 32 ||
		(frame.sequence === 1n) !==
			frame.previousFrameHash.equals(Buffer.alloc(32)) ||
		!Number.isSafeInteger(frame.timestamp) ||
		frame.timestamp < 0 ||
		frame.mutations.length ||
		frame.outboundMessages.length ||
		frame.snapshot ||
		frame.durability !== 'local' ||
		frame.durabilityPolicy !== undefined ||
		!Number.isSafeInteger(row.channelIndex) ||
		row.channelIndex < 0 ||
		row.channelIndex > 0x7fffffff ||
		!Number.isSafeInteger(row.spliceSequence) ||
		row.spliceSequence < 0 ||
		typeof row.channelId !== 'string' ||
		!/^[a-f0-9]{64}$/.test(row.channelId) ||
		typeof row.spliceHash !== 'string' ||
		!/^[a-f0-9]{64}$/.test(row.spliceHash) ||
		typeof row.fundingOutpoint !== 'string' ||
		!/^[a-f0-9]{64}:(0|[1-9][0-9]{0,9})$/.test(row.fundingOutpoint) ||
		Number(row.fundingOutpoint.slice(65)) > 0xffffffff ||
		typeof row.openingRecord !== 'string' ||
		!row.openingRecord.startsWith('enc1:') ||
		typeof row.openingNonces !== 'string' ||
		!row.openingNonces.startsWith('enc1:')
	)
		throw Error('Invalid original-device asset channel recovery frame');
	return {
		channelId: row.channelId,
		channelIndex: row.channelIndex,
		fundingOutpoint: row.fundingOutpoint,
		openingRecord: row.openingRecord,
		openingNonces: row.openingNonces,
		spliceSequence: row.spliceSequence,
		spliceHash: row.spliceHash,
		// The key's presence tells the two forms apart (#2151 Step 7, 2.3):
		// a frame without it encodes byte for byte as before.
		...(row.streams !== undefined && {
			streams: originalDeviceStreams(row.streams)
		})
	};
}

/** Encode a frame to the plaintext bytes the frame hash commits to. */
export function encodeFrame(frame: RecoveryFrame): Buffer {
	const encoded: IEncodedFrame = {
		version: frame.version,
		writerEpoch: frame.writerEpoch.toString(),
		sequence: frame.sequence.toString(),
		previousFrameHash: frame.previousFrameHash.toString('hex'),
		timestamp: frame.timestamp,
		mutations: frame.mutations.map((mutation) =>
			encodeMutation(mutation, frame.version)
		),
		outboundMessages: frame.outboundMessages.map(encodeOutboundMessage)
	};
	// Key insertion order IS the byte layout the frame hash commits to, so
	// durability is written here, between outboundMessages and snapshot, on
	// every frame that declares one. A frame without a declaration encodes
	// exactly as it did before Phase 6, which is what keeps pre-existing
	// journals verifiable and their hashes stable.
	if (frame.durability) {
		encoded.durability = frame.durability;
		// The stamp sits immediately after the declaration it qualifies, and is
		// a pure passthrough with no default: re-encoding a decoded frame has
		// to reproduce its stored hash byte for byte, so the codec must never
		// invent a value the writer did not put there.
		if (frame.durabilityPolicy !== undefined) {
			encoded.durabilityPolicy = frame.durabilityPolicy;
		}
	}
	if (frame.snapshot) {
		encoded.snapshot = encodeSnapshot(frame.snapshot, frame.version);
	}
	if (frame.version === 6 || frame.originalDeviceChannel !== undefined)
		encoded.originalDeviceChannel = originalDeviceCheckpoint(frame);
	return Buffer.from(JSON.stringify(encoded), 'utf8');
}

/** Decode plaintext frame bytes. Throws on any malformed content. */
export function decodeFrame(
	plaintext: Buffer,
	options?: { originalDevice: true }
): RecoveryFrame {
	const encoded = JSON.parse(plaintext.toString('utf8')) as IEncodedFrame;
	if (
		encoded.version !== 1 &&
		encoded.version !== 2 &&
		encoded.version !== 3 &&
		encoded.version !== 4 &&
		encoded.version !== 5 &&
		!(encoded.version === 6 && options?.originalDevice === true)
	) {
		throw new Error(`Unsupported recovery frame version: ${encoded.version}`);
	}
	if (encoded.version !== 6 && encoded.originalDeviceChannel !== undefined)
		throw Error('Original-device channel recovery requires a version 6 frame');
	const encodedStates = [
		...encoded.mutations.flatMap((mutation) =>
			mutation.type === 'channel_state'
				? [mutation.state as ISerializedChannelState]
				: []
		),
		...(encoded.snapshot?.channels.map((channel) => channel.state) ?? [])
	];
	// The writer marks every frame that carries asset channel state as
	// version 5, so the reader holds a frame to the same rule.
	if (
		encoded.version !== 5 &&
		encodedStates.some(serializedChannelCarriesAssetState)
	)
		throw new Error('Asset channel state requires recovery frame version 5');
	if (
		encoded.version < 4 &&
		(encodedStates.some((state) =>
			(state.pendingLocalUpdates ?? []).some((u) => u.onionFromHtlc === true)
		) ||
			encoded.snapshot?.outbox.some((row) => row.onionFromHtlc === true))
	)
		throw new Error('An add without its onion requires frame version 4');
	if (
		encoded.version === 1 &&
		(encoded.mutations.some(
			(mutation) =>
				mutation.type === 'channel_state' &&
				(mutation.state as ISerializedChannelState).compactHtlcHistory !==
					undefined
		) ||
			encoded.snapshot?.channels.some(
				(channel) => channel.state.compactHtlcHistory !== undefined
			))
	)
		throw new Error('Compact HTLC history requires recovery frame version 2');
	const frame: RecoveryFrame = {
		version: encoded.version,
		writerEpoch: BigInt(encoded.writerEpoch),
		sequence: BigInt(encoded.sequence),
		previousFrameHash: Buffer.from(encoded.previousFrameHash, 'hex'),
		timestamp: encoded.timestamp,
		mutations: encoded.mutations.map(decodeMutation),
		outboundMessages: encoded.outboundMessages.map(decodeOutboundMessage)
	};
	if (encoded.durability !== undefined) {
		// An unrecognised value is a CORRUPT frame, never a tolerated unknown.
		// The restore path reads this field to decide whether a channel may
		// resume, so silently dropping a value we cannot interpret would turn
		// a garbled frame into a downgrade nobody noticed.
		if (!DURABILITY_VALUES.includes(encoded.durability)) {
			throw new Error(
				`Unsupported recovery frame durability: ${String(encoded.durability)}`
			);
		}
		frame.durability = encoded.durability;
	}
	if (encoded.durabilityPolicy !== undefined) {
		if (
			!Number.isInteger(encoded.durabilityPolicy) ||
			encoded.durabilityPolicy < 1
		) {
			throw new Error(
				`Unsupported recovery frame durability policy: ${String(
					encoded.durabilityPolicy
				)}`
			);
		}
		frame.durabilityPolicy = encoded.durabilityPolicy;
	} else if (frame.durability === 'quorum') {
		// A quorum declaration with no stamp is CORRUPTION, not an old writer:
		// no released build has ever written a quorum frame, so nothing
		// legitimate can produce this. Structural validity throws here.
		// Whether a well formed version is one this build understands is a
		// different question, answered by a refusal in deriveWireSafetyProof,
		// so a newer writer's journal still restores down the DLP path rather
		// than failing to restore at all.
		throw new Error(
			`Recovery journal frame ${frame.sequence} declares quorum durability with no policy version`
		);
	}
	if (encoded.snapshot) {
		frame.snapshot = decodeSnapshot(encoded.snapshot);
	}
	if (encoded.version === 6) {
		frame.originalDeviceChannel = encoded.originalDeviceChannel;
		frame.originalDeviceChannel = originalDeviceCheckpoint(frame);
		if (!encodeFrame(frame).equals(plaintext))
			throw Error('Noncanonical original-device asset channel recovery frame');
	}
	return frame;
}

/** SHA-256 over the plaintext frame bytes: the hash the chain links. */
export function hashFrame(plaintext: Buffer): Buffer {
	return sha256(plaintext);
}
