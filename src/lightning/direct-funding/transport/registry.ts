/**
 * The transport registry: lane selection, and the seam #533 registers into.
 *
 * This file imports NO lane. Lanes arrive through `register`, each with a
 * config gate and a loader that is called at most once and only when a
 * descriptor of its type is actually selected. That is what makes an optional
 * lane optional: a build without the dependency loads, serves every other lane,
 * and skips the missing one by name.
 *
 * Two rules from rev 2 live here rather than in the caller, because a caller
 * that gets either wrong loses money rather than a connection:
 *
 *  - Only connection-establishment failures fall through to a later
 *    descriptor. Once any frame has been put on a lane, that lane owns the
 *    exchange: re-running it elsewhere would offer the same coin twice.
 *  - A descriptor type nobody claims is SKIPPED, by its length prefix, not
 *    treated as an error. Type 4 is exactly that until #533 lands.
 */

import type {
	DfTransportDescriptor,
	IDfDirectPeerTransport,
	IDfIrohOnionTransport,
	IDfIrohRelayTransport,
	IDfOnionTransport,
	IDfRelayTransport
} from '../types';
import {
	DfTransportType,
	DirectFundingError,
	DirectFundingErrorCode
} from '../types';
import type {
	DfFrameHandler,
	DfTransportLog,
	IDfLaneFactory,
	IDfLaneRegistration,
	IDfOpenContext,
	IDfTransport,
	IDfWarmResult
} from './types';
import { DF_LOG_LANE_SKIPPED, DfLaneSkipReason } from './types';

/** A registration plus whatever its loader has produced so far. */
interface IResolvedRegistration extends IDfLaneRegistration {
	factory?: IDfLaneFactory;
	/**
	 * The load in flight. Recorded before the first await, so two first uses
	 * that overlap share one factory: a second one would install a second set of
	 * listeners, and `destroy` could only ever reach the last one stored.
	 */
	loading?: Promise<IDfLaneFactory>;
	/** Set once the loader has thrown; it is never called a second time. */
	unavailable?: boolean;
}

/**
 * What the registry may ask about the node it runs in. Both are optional so
 * the registry stays constructible bare (tests, the swarm plugin seam).
 */
export interface IDfRegistryPeerView {
	/** Is the payer already connected to this node id (hex)? */
	isPeerConnected?(peerPubkeyHex: string): boolean;
	/** This node's own id, to recognise a relay descriptor naming itself. */
	nodeId?(): Buffer;
	/**
	 * Dial a peer without making it an auto-reconnect target. Without it `warm`
	 * starts nothing.
	 */
	connectPeer?(
		peerPubkeyHex: string,
		host: string,
		port: number,
		timeoutMs?: number
	): Promise<void>;
}

// The Iroh descriptors change how the peer is reached. Both use the same
// message handlers, reply paths and exchange limits as the TCP descriptors.
function laneType(type: number): number {
	if (type === DfTransportType.IROH_ONION) return DfTransportType.ONION_MESSAGE;
	if (type === DfTransportType.IROH_RELAY) return DfTransportType.LSP_RELAY;
	return type;
}

export class DfTransportRegistry {
	private readonly lanes = new Map<number, IResolvedRegistration>();

	constructor(
		private readonly log: DfTransportLog = (): void => undefined,
		private readonly peerView: IDfRegistryPeerView = {}
	) {}

	/** Register a lane. A second registration of a type replaces the first. */
	register(registration: IDfLaneRegistration): void {
		this.lanes.set(registration.type, { ...registration });
	}

	/** Whether a lane of this type is registered and switched on. */
	isEnabled(type: number): boolean {
		return this.lanes.get(laneType(type))?.enabled === true;
	}

	/** Registered and enabled types, in registration order. */
	enabledTypes(): number[] {
		return [...this.lanes.values()].filter((r) => r.enabled).map((r) => r.type);
	}

	/**
	 * Attach every enabled lane's receiving side to one sink and return a
	 * single detach. A lane whose loader throws is logged and skipped; the
	 * others still serve, which is the whole point of the loader.
	 */
	async attachInbound(sink: DfFrameHandler): Promise<() => void> {
		const detachers: Array<() => void> = [];
		for (const registration of this.lanes.values()) {
			if (!registration.enabled) continue;
			const factory = await this.resolve(registration);
			if (!factory) continue;
			detachers.push(factory.attachInbound(sink));
		}
		return () => {
			for (const detach of detachers) detach();
		};
	}

	/** Drop every loaded lane's registrations. */
	destroy(): void {
		for (const registration of this.lanes.values()) {
			registration.factory?.destroy?.();
		}
	}

	/**
	 * Walk the receiver's descriptors in ITS stated order, open the first lane
	 * that establishes, and run the exchange on it. The lane is closed when the
	 * exchange settles, so nothing survives this call.
	 *
	 * A later descriptor is tried only when nothing was exchanged: either the
	 * lane never opened, or it opened and `exchange` failed before either side
	 * had put a frame on it. Any failure after the first frame belongs to that
	 * lane and propagates.
	 */
	async run<T>(
		transports: readonly DfTransportDescriptor[],
		ctx: IDfOpenContext,
		exchange: (lane: IDfTransport) => Promise<T>
	): Promise<T> {
		let attempted = 0;
		// Why each lane that was tried refused, for the UNREACHABLE raised when
		// none carried a frame: a payer whose onion send was refused locally
		// should read that reason, not a bare "every transport failed".
		const refusals: string[] = [];
		const self = this.peerView.nodeId?.();
		const awaiting = new Set<DfTransportDescriptor>();
		const runCtx: IDfOpenContext = { ...ctx, failedDials: new Set<string>() };
		for (const descriptor of this.withExistingConnection(
			withAwaitedReceiver(withSynthesizedRelay(transports), self, awaiting),
			ctx.receiverNodeId
		)) {
			// A relay or onion descriptor naming the payer's own node is the
			// ordinary case for a home node paying its own lightning-first wallets
			// (it IS their liquidity peer). Dialing it meant two minutes of the
			// node resetting its own connection before EXCHANGE_TIMEOUT. The
			// receiver's way in is its own connection to this node, and
			// withAwaitedReceiver has already put a direct lane that waits for
			// that connection ahead of these.
			const selfReason = self ? namesSelf(descriptor, self) : null;
			if (selfReason) {
				this.skip(descriptor.type, selfReason);
				continue;
			}
			const registration = this.lanes.get(laneType(descriptor.type));
			if (!registration) {
				this.skip(descriptor.type, DfLaneSkipReason.UNKNOWN_TYPE);
				continue;
			}
			if (!registration.enabled) {
				this.skip(descriptor.type, DfLaneSkipReason.DISABLED);
				continue;
			}
			const factory = await this.resolve(registration);
			if (!factory) continue;
			// Establishment spends the offer window. A lane opened after it closed
			// would put an offer on the wire only to time it out at once.
			if (ctx.deadline !== undefined && Date.now() >= ctx.deadline) {
				throw new DirectFundingError(
					DirectFundingErrorCode.UNREACHABLE,
					'the offer window closed before any transport carried the offer' +
						(refusals.length > 0 ? ` (${refusals.join('; ')})` : '')
				);
			}

			let lane: IDfTransport | null = null;
			try {
				lane = await factory.open(
					descriptor,
					awaiting.has(descriptor)
						? { ...runCtx, awaitReceiverConnection: true }
						: runCtx
				);
			} catch (err) {
				// A throw out of open() and a null return mean the same thing:
				// nothing reached the wire, so trying the next descriptor cannot
				// duplicate an exchange.
				this.skip(descriptor.type, DfLaneSkipReason.NOT_ESTABLISHED, {
					error: errorText(err)
				});
				refusals.push(`${laneName(descriptor.type)}: ${errorText(err)}`);
				continue;
			}
			if (!lane) {
				this.skip(descriptor.type, DfLaneSkipReason.NOT_ESTABLISHED);
				refusals.push(`${laneName(descriptor.type)}: not established`);
				continue;
			}
			attempted++;
			try {
				return await exchange(lane);
			} catch (err) {
				if (lane.framesExchanged() > 0) throw err;
				this.skip(descriptor.type, DfLaneSkipReason.NO_FRAME_EXCHANGED, {
					error: errorText(err)
				});
				refusals.push(`${laneName(descriptor.type)}: ${errorText(err)}`);
			} finally {
				lane.close();
			}
		}
		throw new DirectFundingError(
			DirectFundingErrorCode.UNREACHABLE,
			attempted === 0
				? 'no usable transport in the payment request'
				: 'every transport in the payment request failed to carry a frame' +
				  (refusals.length > 0 ? ` (${refusals.join('; ')})` : '')
		);
	}

	/**
	 * Start the connection the first lane `run` would open for these
	 * descriptors, and return without waiting for it. Opens no lane and sends
	 * nothing. A send made while the dial is running asks the peer layer for
	 * the same address and joins it there, so dialing early costs it nothing.
	 *
	 * The walk skips what `run` skips before opening anything. A lane that
	 * later refuses to open is not foreseen, so this can warm a connection the
	 * send ends up not using.
	 */
	warm(
		transports: readonly DfTransportDescriptor[],
		receiverNodeId: Buffer,
		timeoutMs?: number
	): IDfWarmResult {
		const self = this.peerView.nodeId?.();
		const awaiting = new Set<DfTransportDescriptor>();
		const receiverHex = receiverNodeId.toString('hex');
		for (const descriptor of this.withExistingConnection(
			withAwaitedReceiver(withSynthesizedRelay(transports), self, awaiting),
			receiverNodeId
		)) {
			if (self && namesSelf(descriptor, self)) continue;
			const registration = this.lanes.get(laneType(descriptor.type));
			if (!registration?.enabled || registration.unavailable) continue;
			if (awaiting.has(descriptor)) {
				return { connection: 'awaiting_receiver', peerNodeId: receiverHex };
			}
			const target = dialTarget(descriptor, receiverHex);
			if (!target) return { connection: 'none' };
			if (this.peerView.isPeerConnected?.(target.peer)) {
				return { connection: 'connected', peerNodeId: target.peer };
			}
			// Pasting a request is not consent to contact its Iroh endpoint.
			if (!('host' in target)) return { connection: 'none' };
			const connectPeer = this.peerView.connectPeer;
			if (!connectPeer) return { connection: 'none' };
			// Nobody awaits this dial. A failure is the send's to meet, and it dials
			// again on its own.
			try {
				connectPeer(target.peer, target.host, target.port, timeoutMs).catch(
					() => undefined
				);
			} catch {
				return { connection: 'none' };
			}
			return { connection: 'connecting', peerNodeId: target.peer };
		}
		return { connection: 'none' };
	}

	// ─────────────── Internals ───────────────

	/** Load a lane at most once, and at most once more after a failure never. */
	private async resolve(
		registration: IResolvedRegistration
	): Promise<IDfLaneFactory | null> {
		if (registration.factory) return registration.factory;
		if (registration.unavailable) return null;
		if (!registration.loading) {
			// Through a promise rather than a bare call, so a loader that throws
			// synchronously fails the same way an async one does.
			registration.loading = (async () => registration.load())();
		}
		try {
			registration.factory = await registration.loading;
		} catch (err) {
			registration.unavailable = true;
			this.skip(registration.type, DfLaneSkipReason.MODULE_UNAVAILABLE, {
				error: errorText(err)
			});
			return null;
		}
		return registration.factory;
	}

	/**
	 * A connection the payer already holds to the receiver is the best lane
	 * there is, whatever the receiver published: it needs no dial, no relay
	 * and no onion path. When one exists and the receiver listed no direct
	 * descriptor (a wallet with no address to advertise), a direct descriptor
	 * is tried FIRST. The direct lane's open() never dials a connected peer,
	 * so the placeholder address is never used; should the connection drop in
	 * between, the dial fails and the receiver's own descriptors follow.
	 */
	private withExistingConnection(
		ordered: DfTransportDescriptor[],
		receiverNodeId: Buffer
	): DfTransportDescriptor[] {
		if (ordered.some((t) => t.type === DfTransportType.DIRECT_PEER)) {
			return ordered;
		}
		const direct = this.lanes.get(DfTransportType.DIRECT_PEER);
		if (!direct?.enabled) return ordered;
		const connected = this.peerView.isPeerConnected?.(
			receiverNodeId.toString('hex')
		);
		if (!connected) return ordered;
		return [
			{ type: DfTransportType.DIRECT_PEER, host: '', port: 0 },
			...ordered
		];
	}

	private skip(
		type: number,
		reason: DfLaneSkipReason,
		extra: Record<string, unknown> = {}
	): void {
		try {
			this.log(DF_LOG_LANE_SKIPPED, { transportType: type, reason, ...extra });
		} catch {
			// A throwing log observer must not abandon a payment.
		}
	}
}

function errorText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/** The enum's name for a transport type, or its number for one it lacks. */
function laneName(type: number): string {
	return DfTransportType[type] ?? String(type);
}

/** The node and address a lane for this descriptor dials; null for a type it cannot name. */
function dialTarget(
	descriptor: DfTransportDescriptor,
	receiverHex: string
): { peer: string; host: string; port: number } | { peer: string } | null {
	switch (descriptor.type) {
		case DfTransportType.IROH_ONION:
			return {
				peer: (descriptor as IDfIrohOnionTransport).introNodeId.toString('hex')
			};
		case DfTransportType.IROH_RELAY:
			return {
				peer: (descriptor as IDfIrohRelayTransport).relayNodeId.toString('hex')
			};
		case DfTransportType.DIRECT_PEER: {
			const { host, port } = descriptor as IDfDirectPeerTransport;
			return { peer: receiverHex, host, port };
		}
		case DfTransportType.ONION_MESSAGE: {
			const onion = descriptor as IDfOnionTransport;
			return {
				peer: onion.introNodeId.toString('hex'),
				host: onion.host,
				port: onion.port
			};
		}
		case DfTransportType.LSP_RELAY: {
			const relay = descriptor as IDfRelayTransport;
			return {
				peer: relay.relayNodeId.toString('hex'),
				host: relay.host,
				port: relay.port
			};
		}
		default:
			return null;
	}
}

/**
 * The skip reason for a descriptor that routes through this node itself, or
 * null for one that does not.
 */
function namesSelf(
	descriptor: DfTransportDescriptor,
	self: Buffer
): DfLaneSkipReason | null {
	if (
		laneType(descriptor.type) === DfTransportType.LSP_RELAY &&
		(
			descriptor as IDfRelayTransport | IDfIrohRelayTransport
		).relayNodeId.equals(self)
	) {
		return DfLaneSkipReason.SELF_RELAY;
	}
	if (
		laneType(descriptor.type) === DfTransportType.ONION_MESSAGE &&
		(
			descriptor as IDfOnionTransport | IDfIrohOnionTransport
		).introNodeId.equals(self)
	) {
		return DfLaneSkipReason.SELF_INTRODUCTION;
	}
	return null;
}

/**
 * The descriptors with a direct lane that WAITS for the receiver placed just
 * ahead of the first one naming this node as its introduction node or relay.
 *
 * Such a receiver reaches the world through this node, so the connection
 * between them is the only carrier there is, and when the payer starts the
 * receiver may simply not be connected yet: a phone wallet drops its
 * connection in the background, which is exactly where it sits while its
 * owner pays it from another app. The waiting lane holds the offer inside the
 * offer window and sends it the moment the receiver connects; if the receiver
 * never does, no frame was exchanged and the refusal is still pre-witness.
 * The placeholders are recorded in `awaiting`, which is how `run` tells this
 * lane from the existing-connection one, which dials or falls through.
 */
function withAwaitedReceiver(
	ordered: DfTransportDescriptor[],
	self: Buffer | undefined,
	awaiting: Set<DfTransportDescriptor>
): DfTransportDescriptor[] {
	if (!self) return ordered;
	const at = ordered.findIndex((t) => namesSelf(t, self) !== null);
	if (at < 0) return ordered;
	const placeholder: DfTransportDescriptor = {
		type: DfTransportType.DIRECT_PEER,
		host: '',
		port: 0
	};
	awaiting.add(placeholder);
	return [...ordered.slice(0, at), placeholder, ...ordered.slice(at)];
}

/**
 * The receiver's descriptors, plus a relay descriptor synthesized from the
 * onion introduction node when it published an onion transport and no relay.
 *
 * A single LSP that is both the blinded path's introduction node and the blind
 * relay only has to appear once in the envelope, which is what keeps a request
 * inside a scannable QR. The synthesized descriptor goes LAST: the receiver did
 * not state it, so it cannot claim a position in the receiver's preference
 * order.
 */
export function withSynthesizedRelay(
	transports: readonly DfTransportDescriptor[]
): DfTransportDescriptor[] {
	const ordered = [...transports];
	if (ordered.some((t) => laneType(t.type) === DfTransportType.LSP_RELAY))
		return ordered;
	const onion = ordered.find(
		(t) => laneType(t.type) === DfTransportType.ONION_MESSAGE
	) as IDfOnionTransport | IDfIrohOnionTransport | undefined;
	if (!onion) return ordered;
	if (onion.type === DfTransportType.IROH_ONION) {
		ordered.push({
			type: DfTransportType.IROH_RELAY,
			relayNodeId: onion.introNodeId,
			iroh: onion.iroh
		});
		return ordered;
	}
	const synthesized: IDfRelayTransport = {
		type: DfTransportType.LSP_RELAY,
		relayNodeId: onion.introNodeId,
		host: onion.host,
		port: onion.port
	};
	ordered.push(synthesized);
	return ordered;
}
