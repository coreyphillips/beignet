import {
	acceptAssetSpliceReestablish,
	assetSpliceReconnectStartTxid
} from '../storage/asset-splice-reestablish';
import {
	channelTypeRecordsOf,
	currentKindOf,
	type IFinalChannelTypeRecord
} from '../storage/final-channel-type';
import { decodeStartBatchMessage } from '../message/splice';
import {
	SPLICE_ENDED,
	type FinalSpliceTransport
} from './final-splice-transport';
import type { IFinalCloseRequest } from '../storage/final-simple-close';
import { FinalCloseProtocolError } from '../storage/final-simple-close';
import {
	FinalCommitmentTransport,
	isFinalCommitmentUpdate
} from './final-commitment-transport';
import {
	FinalUpdateDataLossError,
	FinalUpdateProtocolError
} from '../storage/final-channel-updates';
import {
	finalSignerLost,
	provesFinalDataLoss
} from '../storage/final-data-loss';
import { Transaction } from 'bitcoinjs-lib';
import { isValidPublicKey } from '../crypto/ecdh';
import { ChannelState } from './types';
import type { IFundingProvider } from '../node/types';
import { MessageType } from '../message/types';
import {
	decodeTxCompleteMessage,
	encodeTxAbortMessage,
	decodeTxAbortMessage
} from '../message/interactive-tx';
import {
	decodeChannelReestablishMessage,
	encodeChannelReestablishMessage
} from '../message/channel-reestablish';
import { FinalChannelReadyProtocolError } from '../storage/final-opening-ready';
import type { IFinalOpeningCandidate } from '../storage/final-opening-candidate';
import {
	finalChannelKeys,
	finalNetworkOf,
	finalNodeKeys
} from '../storage/final-wallet-network';
import type { IChannelManagerConfig } from './channel-manager';
import {
	localSendsFirst,
	noteHostSigning,
	resumeFinalOpening,
	type IFinalOpeningMessage,
	type IFinalOpeningRuntime
} from './final-opening-runtime';

/**
 * The most messages of a channel that wait for their turn, or for the depth.
 * More are refused, so that a peer cannot fill the memory.
 * No honest peer gets there: after 483 adds and 483 ends it needs an answer.
 */
const MAX_WAITING = 1024;
/**
 * The most bytes of a channel that wait, for their turn and for the depth
 * together. An honest peer needs an answer after 2.6 MB at most: 483 adds of
 * 1.5 KB, 483 ends of 1.3 KB, and a commitment_signed of 62 KB for each of 20
 * fundings.
 */
const MAX_WAITING_BYTES = 4 * 1024 * 1024;
const TOO_MANY_PENDING = 'Too many pending opening messages';
const TOO_MANY_PARKED =
	'Too many final commitment messages awaiting funding depth';

interface IOpeningQueue {
	peer: string;
	tail: Promise<void>;
	pending: number;
	bytes: number;
	/** A step that takes a splice on waits or runs. */
	resuming?: boolean;
}

const bytesOf = (messages: (IFinalOpeningMessage | undefined)[] = []): number =>
	messages
		.flatMap((m) => m?.signatureBatch ?? m?.payload ?? [])
		.reduce((sum, { length }) => sum + length, 0);

interface IOpeningConnection {
	peer: string;
	established: boolean;
	readySent: boolean;
	pendingAssetReady?: Buffer;
	openingRbfRefused?: boolean;
	peerReestablish?: Buffer;
	deferred?: IFinalOpeningMessage[];
	deferredSplice?: IFinalOpeningMessage[];
	/** `assetUsable` was told on this connection. */
	assetTold?: boolean;
	/** What this side has to send of a close went out on this connection. */
	closeReplayed?: boolean;
}

/** The asset conversion's reconnect hooks (#2151 Step 4c1, section 11). */
export interface IFinalConversionReconnect {
	/** Our channel_reestablish's conversion fields (11.1), or none. */
	fields(
		id: string,
		peer: string
	):
		| { nextFundingTxid: Buffer; nextFundingRetransmitFlags: number }
		| undefined;
	/**
	 * A peer channel_reestablish (11.2): the payload the branch validates,
	 * with a next_funding_txid the conversion takes stripped, or null once it
	 * was refused. `known` says whether the branch's own validator reads a txid.
	 */
	reconnect(
		id: string,
		peer: string,
		payload: Buffer,
		known: (txid: Buffer) => boolean
	): Buffer | null;
	/** The connection is established: the conversion's answer goes out. */
	established(id: string, peer: string): void;
	/** Whether the peer holds a release that is not funded here, and so takes no close (#2454). */
	peerHolds?(id: string): boolean;
	/** Our TLV 5 in place of `current` while a released candidate is locked, or undefined to keep it (#2151 Step 5a). */
	locked?(
		id: string,
		peer: string,
		current: { txid: Buffer; retransmitFlags: number } | undefined
	): { txid: Buffer; retransmitFlags: number } | undefined;
}

function abortReason(payload: Buffer): string {
	const { data } = decodeTxAbortMessage(payload);
	const text = data.subarray(0, 240).toString('utf8');
	return 'Peer aborted the opening' + (text ? ': ' + text : '');
}

/** Bind the durable opening transcript to one peer and serialize wallet and chain lookups. */
export class FinalOpeningTransport {
	private readonly commitments: FinalCommitmentTransport;
	private readonly queues = new Map<string, IOpeningQueue>();
	private readonly connections = new Map<string, IOpeningConnection>();
	private readonly confirmed = new Set<string>();
	/** When a channel's peer first said in this run how far it is, 0 for one opened in it. */
	private readonly heard = new Map<string, number>();
	private readonly openingsByPeer = new Map<string, Set<string>>();

	constructor(
		private readonly runtime: IFinalOpeningRuntime,
		private readonly verifyInput: NonNullable<
			IChannelManagerConfig['verifyRemoteFundingInput']
		>,
		private readonly wallet: () => IFundingProvider | null,
		private readonly send: (
			peer: string,
			type: MessageType,
			payload: Buffer
		) => void,
		private readonly funded: (
			candidate: IFinalOpeningCandidate,
			tx: Buffer
		) => void,
		private readonly refuse: (id: Buffer, reason: string) => void,
		private readonly negotiated: (peer: string) => {
			alias: boolean;
			splice: boolean;
		} = () => ({ alias: false, splice: false }),
		private readonly fail?: (peer: string, id: Buffer, reason: string) => void,
		deliver: (id: string, message: IFinalOpeningMessage) => void = () =>
			undefined,
		private readonly permitUpdates: (id: string) => boolean = () => true,
		private readonly closeContext?: () => Omit<
			IFinalCloseRequest,
			'message' | 'start'
		>,
		private readonly broadcastClose?: (tx: Buffer) => void,
		private readonly splice?: FinalSpliceTransport,
		private readonly reconnectFunding?: (peer: string) => void,
		private readonly resumeAssetSplice?: (
			peer: string,
			id: string,
			peerCurrent?: boolean
		) => void,
		held?: (id: string) => boolean,
		/** Why a conversion refuses every local update, or nothing (#2151 Steps 4a and 5b). */
		refusal?: (id: string) => string | undefined,
		/** The channel's updates are ready again (#2187 Step 1, section 1). */
		private readonly usable?: (peer: string, id: string) => void,
		/** The opening's depth is set (#2187 Step 7, 7c, 1.4 (a)). */
		private readonly verified?: (id: string) => void,
		/** An asset channel's ready is exchanged on this connection (#2238). */
		private readonly assetUsable?: (id: string) => void,
		/** Whether an asset channel's live funding takes updates now. Never throws. */
		private readonly assetFunded: (id: string) => boolean = () => false,
		/** The asset splice gate went from closed to open (#2324). Never throws. */
		private readonly assetSpliceOpened?: (id: string) => void,
		/** An unsigned opening ended and its inputs are free (#2311). Never throws. */
		private readonly abandoned?: (
			candidate: IFinalOpeningCandidate,
			reason: string
		) => void
	) {
		this.commitments = new FinalCommitmentTransport(
			runtime,
			(id) => this.updatesReady(id),
			(id, msg) =>
				this.send(this.connections.get(id)!.peer, msg.type, msg.payload),
			deliver,
			held,
			refusal
		);
		const { storage } = runtime;
		for (const { channelId: id } of storage.loadFinalOpenings()) {
			const session = storage.loadFinalOpeningSession(id);
			if (!session) continue;
			let exiting = false;
			try {
				exiting = !!storage.loadFinalDaemonOpening(id)?.exitToBroadcast;
			} catch {
				// One unreadable exit must not stop the node's construction. The
				// channel stays tracked: the start and its reconnect read it again
				// and report it.
			}
			if (!exiting) this.track(session.peer, id);
		}
	}

	connected(id: string): boolean {
		return !!this.connections.get(id)?.established;
	}
	/**
	 * Our channel_reestablish went out on this connection and the peer's is
	 * not read: it can wait on the channel's queue behind messages the peer
	 * sent after it.
	 */
	reestablishing(id: string): boolean {
		const connection = this.connections.get(id);
		return !!connection && !connection.established;
	}
	/** Resolves once the channel's queue has run what it held when called. Side-effect free. */
	settled(id: string): Promise<void> {
		const queue = this.queues.get(id);
		return queue
			? queue.tail.then(
					() => undefined,
					() => undefined
			  )
			: Promise.resolve();
	}
	updatesReady(id: string): boolean {
		const connection = this.connections.get(id);
		if (
			!this.runtime.storage.canUpdateFinalCommitments ||
			!connection?.established ||
			!connection.readySent ||
			!this.confirmed.has(id) ||
			!this.permitUpdates(id) ||
			// Asked before the load below, which selects the exit: a throw there
			// would hold the funding's confirmation (#2293).
			this.runtime.storage.finalOpeningExitRequested(id)
		)
			return false;
		const opening = this.runtime.storage.loadFinalDaemonOpening(id);
		// An asset session stores updateLimits too: only a channel whose current
		// type is plain takes plain updates.
		return (
			(!!opening?.readyExchanged || !!this.recordedType(id, 'plain')) &&
			!!opening &&
			currentKindOf(
				this.runtime.storage,
				id,
				opening.session.assetEvidence ? 'asset' : 'plain'
			) === 'plain'
		);
	}

	/**
	 * `updatesReady` for a channel whose current type is asset (#2238). A mined
	 * replacement funding takes updates before its lock sets the depth again.
	 */
	private assetReady(id: string): boolean {
		const connection = this.connections.get(id);
		if (
			!connection?.established ||
			(!(connection.readySent && this.confirmed.has(id)) &&
				!this.assetFunded(id))
		)
			return false;
		const { storage } = this.runtime;
		const opening = storage.loadFinalDaemonOpening(id);
		return (
			!!opening?.readyExchanged &&
			!opening.exitToBroadcast &&
			currentKindOf(
				storage,
				id,
				opening.session.assetEvidence ? 'asset' : 'plain'
			) === 'asset'
		);
	}

	/**
	 * Told once a connection, since a funding sample that expires and is
	 * verified again sets the depth again. A failed read is contained: in the
	 * import's tail it would read as a failed import and unset the depth.
	 */
	tellAssetUsable(id: string): void {
		const connection = this.connections.get(id);
		if (!connection || connection.assetTold) return;
		try {
			if (!this.assetReady(id)) return;
		} catch {
			// Told at the next funding report or reconnect.
			return;
		}
		connection.assetTold = true;
		this.assetUsable?.(id);
	}

	/** A conversion adopted the channel's asset type on a live connection (#2238). */
	assetAdopted(id: string): void {
		const connection = this.connections.get(id);
		if (connection) connection.assetTold = false;
		this.tellAssetUsable(id);
	}

	/** The channel's latest `channel-type` record when it is of `kind` (#2151). */
	private recordedType(
		id: string,
		kind: 'plain' | 'asset'
	): IFinalChannelTypeRecord | undefined {
		const latest = channelTypeRecordsOf(this.runtime.storage, id).at(-1);
		return latest?.type === kind ? latest : undefined;
	}

	private renewConnection(connection: IOpeningConnection): void {
		connection.established = false;
		this.reconnectFunding?.(connection.peer);
	}

	private reconnectAfterFundingReplay(id: string): boolean {
		const conn = this.connections.get(id);
		if (
			!conn ||
			!this.runtime.storage.loadFinalUpdateStatus(id)?.awaitingFundingNonce
		)
			return false;
		// The witness owner has queued the original tx_signatures; a new socket now exchanges both funding nonces.
		this.renewConnection(conn);
		return true;
	}

	/**
	 * Whether a message of the peer's splice crossed an update of ours on the way.
	 * The peer takes no update while its splice waits, so only a new connection
	 * brings the round to its end. It ends that splice too, and the peer starts it
	 * again.
	 */
	private updateCrossed(id: string): boolean {
		const { storage } = this.runtime;
		return storage.loadFinalUpdateStatus(id)?.pending?.direction === 'local';
	}

	initiateShutdown(id: string, script: Buffer): void {
		// A close that is asked for again before its replay goes on whole.
		this.replayClose(id);
		this.driveClose(id, undefined, script);
	}

	private driveClose(
		id: string,
		message?: IFinalOpeningMessage,
		script?: Buffer
	): void {
		if (!this.closeContext || !this.updatesReady(id))
			throw new Error(
				'Final close requires live funding and an authenticated peer'
			);
		const request = this.closeContext();
		const { storage, root } = this.runtime;
		const result = storage.finalSimpleCloseStep(id, root, {
			...request,
			...(script && { script, start: true }),
			message
		});
		const connection = this.connections.get(id)!;
		connection.closeReplayed = true;
		if (result.transaction) this.broadcastClose?.(result.transaction);
		for (const response of result.messages)
			this.send(connection.peer, response.type, response.payload);
	}

	/** A stored close goes on, once what held it back is over. Never throws. */
	resumeClose(id: string): void {
		try {
			this.replayClose(id);
		} catch (error) {
			this.refuse(Buffer.from(id, 'hex'), String(error));
		}
	}

	/** Once for each connection, as soon as its channel takes updates and its peer a close. */
	private replayClose(id: string): void {
		const connection = this.connections.get(id);
		if (
			!connection ||
			connection.closeReplayed ||
			!this.updatesReady(id) ||
			this.conversion?.peerHolds?.(id)
		)
			return;
		connection.closeReplayed = true;
		const close = this.runtime.storage.loadFinalSimpleClose(id);
		if (!close) return;
		const { peer } = connection;
		for (const [type, hex] of [
			[MessageType.SHUTDOWN, close.localShutdown],
			[MessageType.CLOSING_COMPLETE, close.localProposal],
			[MessageType.CLOSING_SIG, close.localReply]
		] as const)
			if (hex) this.send(peer, type, Buffer.from(hex, 'hex'));
		if (!close.localProposal && !close.localReply) this.driveClose(id);
	}

	private readonly batches = new Map<
		string,
		{ id: string; size: number; parts: Buffer[] }
	>();

	/** Collect at the peer demultiplexer before unrelated per-channel queues can reorder frames. */
	collectCommitmentBatch(peer: string, type: number, payload: Buffer): boolean {
		const active = this.batches.get(peer);
		if (active) {
			if (
				type !== MessageType.COMMITMENT_SIGNED ||
				payload.length < 32 ||
				payload.subarray(0, 32).toString('hex') !== active.id
			) {
				this.batches.delete(peer);
				this.queue(peer, active.id, {
					type: MessageType.START_BATCH,
					payload: Buffer.from(active.id, 'hex'),
					batchError: 'Unexpected message inside final funding commitment batch'
				});
				return true;
			}
			active.parts.push(Buffer.from(payload));
			if (active.parts.length === active.size) {
				this.batches.delete(peer);
				this.queue(peer, active.id, {
					type: MessageType.COMMITMENT_SIGNED,
					payload: active.parts[0],
					signatureBatch: active.parts
				});
			}
			return true;
		}
		if (
			type !== MessageType.START_BATCH ||
			!this.runtime.storage.canUpdateFinalCommitments ||
			payload.length < 32
		)
			return false;
		const id = payload.subarray(0, 32).toString('hex');
		const opening = this.runtime.storage.loadFinalDaemonOpening(id);
		if (
			!(opening?.readyExchanged || this.recordedType(id, 'plain')) ||
			!opening ||
			opening.session.peer !== peer ||
			currentKindOf(
				this.runtime.storage,
				id,
				opening.session.assetEvidence ? 'asset' : 'plain'
			) !== 'plain'
		)
			return false;
		try {
			const msg = decodeStartBatchMessage(payload);
			if (msg.batchSize > 20)
				throw new Error('Final commitment batch exceeds 20 messages');
			if (
				msg.batchSize > 1 &&
				msg.messageType === MessageType.COMMITMENT_SIGNED
			)
				this.batches.set(peer, { id, size: msg.batchSize, parts: [] });
		} catch (error) {
			this.queue(peer, id, {
				type: MessageType.START_BATCH,
				payload: Buffer.from(payload),
				batchError: String(error)
			});
		}
		return true;
	}

	localUpdate(id: string, type: MessageType, payload: Buffer): void {
		this.commitments.local(id, type, payload);
	}

	/** Irrevocable wallet settlements survive peer disconnect, exit intent and chain spend. */
	restoreFinalSettlements(id: string): void {
		this.commitments.deliverLocked(id, true);
	}

	/** Keep a message until the depth is known, in the order of the wire. */
	private awaitDepth(
		connection: IOpeningConnection,
		message: IFinalOpeningMessage
	): void {
		const deferred = connection.deferred ?? (connection.deferred = []);
		if (deferred.length >= MAX_WAITING) throw new Error(TOO_MANY_PARKED);
		deferred.push(message);
	}

	private resumeUpdates(id: string): void {
		const connection = this.connections.get(id);
		if (!connection || !this.confirmed.has(id)) return;
		const splice = connection.deferredSplice;
		delete connection.deferredSplice;
		for (const msg of splice ?? []) this.queue(connection.peer, id, msg);
		if (this.splice?.looksFirst(id)) this.resumeSplice(id);
		const deferred = connection.deferred;
		delete connection.deferred;
		for (const msg of deferred ?? []) this.queue(connection.peer, id, msg);
		if (this.updatesReady(id)) {
			this.commitments.deliverLocked(id);
			// Told after the locked deliveries, so a listener reads them applied.
			this.usable?.(connection.peer, id);
		} else this.tellAssetUsable(id);
	}

	/** One step at a time: what comes while it runs starts no other. */
	private resumeSplice(id: string): void {
		const connection = this.connections.get(id);
		if (
			connection?.established &&
			this.splice?.resumes(id) &&
			!this.queues.get(id)?.resuming
		)
			this.enqueue(connection.peer, id, undefined, true);
	}

	/** A splice that waits for the server asks it again. Never throws. */
	block(): void {
		for (const id of this.connections.keys())
			try {
				this.resumeSplice(id);
			} catch {
				// Too much waits on the channel's queue: the next block asks again.
			}
	}

	peers(): IterableIterator<string> {
		return this.openingsByPeer.keys();
	}

	count(peer: string): number {
		return this.openingsByPeer.get(peer)?.size ?? 0;
	}

	private track(peer: string, id: string): void {
		const openings = this.openingsByPeer.get(peer) ?? new Set<string>();
		openings.add(id);
		this.openingsByPeer.set(peer, openings);
	}

	closed(peer: string, id: string): void {
		this.splice?.forget(id);
		if (this.batches.get(peer)?.id === id) this.batches.delete(peer);
		const openings = this.openingsByPeer.get(peer);
		if (!openings) return;
		openings.delete(id);
		if (!openings.size) this.openingsByPeer.delete(peer);
		this.connections.delete(id);
		this.queues.delete(id);
	}

	/**
	 * End an opening whose funding witness this side never produced, tell a
	 * connected peer, and free its wallet inputs. False when it cannot be
	 * ended, or already was.
	 */
	abandon(
		id: string,
		reason: string,
		connected = this.connections.has(id)
	): boolean {
		const { storage } = this.runtime;
		const candidate = storage.loadFinalOpening(id);
		const session = storage.loadFinalOpeningSession(id);
		if (
			!candidate ||
			!session ||
			storage.loadFinalLocalTxSignatures(id) ||
			storage.finalOpeningAbandoned(id) ||
			!storage.abandonFinalOpening(id)
		)
			return false;
		this.closed(session.peer, id);
		if (connected)
			try {
				this.sendAbort(session.peer, id);
			} catch {
				// The end is on disk: the peer's next reestablish is answered with it.
			}
		this.abandoned?.(candidate, reason);
		return true;
	}

	/**
	 * The peer has dropped the opening. Without our witness it can never
	 * confirm; once that has left, the opening stands. An echo of our refusal
	 * of a fee replacement ends nothing.
	 */
	private peerAborted(peer: string, id: string, payload: Buffer): boolean {
		const { storage } = this.runtime;
		return (
			!this.connections.get(id)?.openingRbfRefused &&
			storage.loadFinalOpeningSession(id)?.peer === peer &&
			!storage.loadFinalLocalTxSignatures(id) &&
			this.abandon(id, abortReason(payload), true)
		);
	}

	private sendAbort(peer: string, id: string): void {
		this.send(
			peer,
			MessageType.TX_ABORT,
			encodeTxAbortMessage({
				channelId: Buffer.from(id, 'hex'),
				data: Buffer.from('Opening was abandoned')
			})
		);
	}

	opened(peer: string, id: string, reconnected = false): void {
		this.track(peer, id);
		if (reconnected) {
			this.reestablish(peer, id);
			return;
		}
		this.heard.set(id, 0);
		this.connections.set(id, { peer, established: true, readySent: false });
	}

	/** Since when it is known in this run whether the data here is older than the peer's (#2434). */
	heardAt(id: string): number | undefined {
		return this.heard.get(id);
	}

	// A disconnect can replace the peer queue while the host is still signing.
	private readonly assetFunding = new Map<string, Promise<Buffer>>();
	private readonly assetSpendable = new Set<string>();
	private readonly assetDepth = new Map<
		string,
		{
			atDepth?: boolean;
			height?: number;
			imported: boolean;
			tail: Promise<void>;
		}
	>();

	private releaseAssetFunding(
		id: string,
		peer: string,
		candidate: IFinalOpeningCandidate
	): Promise<Buffer> | undefined {
		const { storage, root, dualFunding } = this.runtime;
		if (
			!storage.canOpenDualFundedAssets ||
			!storage.loadFinalOpeningExit(id) ||
			!storage.loadFinalPeerCommitment(id) ||
			(!localSendsFirst(
				candidate,
				finalNodeKeys(finalNetworkOf(storage), root).nodePublicKey,
				peer
			) &&
				!storage.loadFinalPeerTxSignatures(id))
		)
			return;
		const previous = this.assetFunding.get(id);
		if (previous) return previous;
		const evidence = storage.loadAssetOpeningEvidence(id);
		if (!dualFunding || !evidence)
			throw new Error('Missing asset funding provider or proof material');
		const pending = (async () => {
			const inputs = storage.prepareAssetOpeningWitnesses(id);
			for (const [i, input] of inputs.tx.ins.entries()) {
				const result = await this.verifyInput({
					txid: input.hash,
					vout: input.index,
					scriptPubKey: inputs.prevouts.scripts[i]
				});
				if (result !== 'unspent')
					throw new Error('Opening input is not verified unspent');
			}
			if (
				storage.loadFinalDaemonOpening(id)?.exitToBroadcast ||
				storage.finalOpeningAbandoned(id)
			)
				throw new Error('Asset opening is closing');
			const signing = dualFunding.signFunding(
				candidate,
				Buffer.from(evidence.fundingProofs, 'hex'),
				inputs.tx,
				inputs.local,
				inputs.prevouts
			);
			noteHostSigning(dualFunding, id, signing);
			return storage.storeAssetOpeningWitnesses(id, await signing);
		})().finally(() => this.assetFunding.delete(id));
		this.assetFunding.set(id, pending);
		return pending;
	}

	/** Channel readiness needs an unspent output as well as accepted proof imports. */
	assetFundingSpendable(id: string, spendable: boolean): void {
		if (spendable) this.assetSpendable.add(id);
		else this.assetSpendable.delete(id);
		const ready = spendable && !!this.assetDepth.get(id)?.imported;
		if (this.hasDepth(id) !== ready) this.setDepth(id, ready);
		const connection = this.connections.get(id);
		if (ready && connection?.pendingAssetReady) {
			const payload = connection.pendingAssetReady;
			delete connection.pendingAssetReady;
			this.queue(connection.peer, id, {
				type: MessageType.CHANNEL_READY,
				payload
			});
		}
	}

	/**
	 * The splice wallet verifies and imports its own proofs before passing
	 * true here. A write that opens the gate is told after the depth's own
	 * wakes, whichever writer it is (#2324); a write that changes nothing
	 * tells nothing.
	 */
	assetSpliceSpendable(id: string, ready: boolean): void {
		this.assetSpendable.delete(id);
		if (this.hasDepth(id) === ready) return;
		this.setDepth(id, ready);
		if (ready) this.assetSpliceOpened?.(id);
	}

	/** A replacement tip can move the same transaction into another block at the same height. */
	invalidateAssetFundingAnchor(id: string): void {
		const old = this.assetDepth.get(id);
		if (!old) return;
		this.assetDepth.set(id, { tail: old.tail, imported: false });
		this.assetFundingSpendable(id, false);
	}

	/** Proof ownership follows accepted funding history, including after a unilateral spend. */
	assetFundingAnchor(id: string, atDepth: boolean, height?: number): void {
		const prior = this.assetDepth.get(id);
		if (prior?.atDepth === atDepth && (!atDepth || prior.height === height))
			return;
		const { storage, dualFunding } = this.runtime;
		if (!storage.canOpenDualFundedAssets || !dualFunding) return;
		const candidate = storage.loadFinalOpening(id);
		const evidence = storage.loadAssetOpeningEvidence(id);
		// The opening's anchor is the current era's only while no record exists.
		if (!candidate || !evidence || channelTypeRecordsOf(storage, id).length)
			return;
		const proof = Buffer.from(evidence.fundingProofs, 'hex');
		const state = { atDepth, height, imported: false, tail: Promise.resolve() };
		this.assetDepth.set(id, state);
		this.assetFundingSpendable(id, this.assetSpendable.has(id));
		state.tail = (prior?.tail ?? Promise.resolve())
			.then(async () => {
				if (!atDepth) {
					await dualFunding.retractFunding(candidate);
					return;
				}
				if (this.assetDepth.get(id) !== state) return;
				if (!storage.loadFinalFundingTransaction(id))
					throw new Error('Asset funding witnesses are incomplete');
				await dualFunding.confirmFunding(candidate, proof);
				if (this.assetDepth.get(id) !== state) return;
				state.imported = true;
				this.assetFundingSpendable(id, this.assetSpendable.has(id));
			})
			.catch((error) => {
				if (this.assetDepth.get(id) === state) {
					this.assetDepth.delete(id);
					this.setDepth(id, false);
				}
				this.refuse(Buffer.from(id, 'hex'), String(error));
			});
	}

	fundingDepth(id: string, confirmed: boolean): void {
		// The asset anchor follows the current type: a channel recorded as plain takes the plain path.
		if (
			this.runtime.storage.canOpenDualFundedAssets &&
			this.runtime.storage.loadAssetOpeningEvidence(id) &&
			currentKindOf(this.runtime.storage, id, 'asset') === 'asset'
		) {
			this.assetFundingSpendable(id, confirmed);
			this.assetFundingAnchor(id, confirmed);
			return;
		}
		this.splice?.fundingDepth(id, confirmed);
		this.setDepth(id, confirmed);
	}

	/**
	 * The plain gate, whatever the current kind (#2151 Step 5c2a, v1.1 item
	 * 1): the depth of a plain funding, chosen by that funding's own type, as
	 * a plain record's or a plain release parent's on an asset opening. The
	 * splice transport hears every evaluation, so it has its depth evidence
	 * when a plain record lands on a depth an asset gate already set; the
	 * channel's depth changes only on a change.
	 */
	plainFundingDepth(id: string, confirmed: boolean): void {
		this.splice?.fundingDepth(id, confirmed);
		if (this.hasDepth(id) !== confirmed) this.setDepth(id, confirmed);
	}

	private setDepth(id: string, confirmed: boolean): void {
		if (confirmed) {
			this.confirmed.add(id);
			this.sendReady(id);
			this.resumeUpdates(id);
			// A connection made before the depth was known has not sent it yet.
			this.resumeClose(id);
			// Contained: in the import's tail a throw would read as a failed
			// import, unset the depth and refuse the channel (#2187 Step 7,
			// 7c, 1.4 (a)).
			try {
				this.verified?.(id);
			} catch {
				// The manager's call never throws; nothing more to do here.
			}
		} else {
			this.confirmed.delete(id);
			const connection = this.connections.get(id);
			if (connection) connection.readySent = false;
		}
	}

	hasDepth(id: string): boolean {
		return this.confirmed.has(id);
	}

	state(id: string, funded: boolean, exchanged: boolean): ChannelState {
		if (!funded) return ChannelState.AWAITING_TX_SIGNATURES;
		if (!this.confirmed.has(id)) return ChannelState.AWAITING_FUNDING_CONFIRMED;
		const connection = this.connections.get(id);
		if (exchanged && !connection?.established)
			return ChannelState.AWAITING_REESTABLISH;
		return exchanged && connection?.readySent
			? ChannelState.CHANNEL_READY
			: ChannelState.AWAITING_CHANNEL_READY;
	}

	/** `peerCurrent` is what the peer's reestablish showed, when it is the caller. */
	private sendReady(id: string, peerCurrent?: boolean): void {
		const connection = this.connections.get(id);
		if (
			!connection?.established ||
			connection.readySent ||
			!this.confirmed.has(id)
		)
			return;
		const { storage, root } = this.runtime;
		// The exit is not selected here: a throw would hold the funding's
		// confirmation, and a closing channel sends no ready anyway (#2293).
		if (
			!storage.loadFinalFundingTransaction(id) ||
			storage.finalOpeningExitRequested(id)
		)
			return;
		const status =
			storage.canUpdateFinalCommitments && storage.loadFinalUpdateStatus(id);
		// A recorded type change follows channel_ready: none is resent.
		if (
			(status && (status.localHeight > 0n || status.remoteHeight > 0n)) ||
			channelTypeRecordsOf(storage, id).length
		) {
			connection.readySent = true;
			return;
		}
		const payload = storage.finalOpeningChannelReady(id, root);
		// Mark before synchronous transport observers can re-enter this path.
		connection.readySent = true;
		try {
			this.send(connection.peer, MessageType.CHANNEL_READY, payload);
			this.resumeAssetSplice?.(connection.peer, id, peerCurrent);
		} catch (error) {
			connection.readySent = false;
			throw error;
		}
	}

	disconnected(peer: string): void {
		this.batches.delete(peer);
		for (const [id, connection] of this.connections) {
			if (connection.peer !== peer) continue;
			this.connections.delete(id);
			this.splice?.disconnected(id);
		}
		for (const [id, queue] of this.queues) {
			if (queue.peer === peer) this.queues.delete(id);
		}
	}

	/** The asset conversion's reconnect hooks (#2151 Step 4c1, section 11), set once by the manager. */
	private conversion?: IFinalConversionReconnect;
	setConversionReconnect(hook: IFinalConversionReconnect): void {
		this.conversion = hook;
	}

	/**
	 * Our reestablish with the conversion's fields (11.1), unless another
	 * sender already names a candidate, and its TLV 5 while a released
	 * candidate is locked (#2151 Step 5a, 4.6).
	 */
	private withConversion<
		T extends {
			nextFundingTxid?: Buffer;
			myCurrentFundingLocked?: { txid: Buffer; retransmitFlags: number };
		}
	>(id: string, peer: string, fields: T): T {
		const extra = this.conversion?.fields(id, peer);
		const out =
			!extra || fields.nextFundingTxid ? fields : { ...fields, ...extra };
		const locked = this.conversion?.locked?.(
			id,
			peer,
			out.myCurrentFundingLocked
		);
		return locked ? { ...out, myCurrentFundingLocked: locked } : out;
	}

	reconnected(peer: string, onlyId?: string): void {
		for (const id of this.openingsByPeer.get(peer) ?? [])
			if (!onlyId || id === onlyId)
				try {
					this.reestablish(peer, id);
				} catch (error) {
					// Reported, and held to that channel: the peer's other openings
					// still reestablish.
					this.refuse(
						Buffer.from(id, 'hex'),
						error instanceof Error ? error.message : String(error)
					);
				}
	}

	/** Read how far the peer says it is: whether that proves the data here to be older. */
	private provesDataLoss(id: string, payload: Buffer): boolean {
		let msg: ReturnType<typeof decodeChannelReestablishMessage>;
		try {
			msg = decodeChannelReestablishMessage(payload, { finalTaproot: true });
		} catch {
			// The channel's own reading of it says what is wrong with it.
			return false;
		}
		const { storage, root } = this.runtime;
		const older = provesFinalDataLoss(storage, id, root, msg);
		if (!this.heard.has(id)) this.heard.set(id, Date.now());
		return older;
	}

	/** Our channel_reestablish for one opening, unless it is closing or already connected. */
	private reestablish(peer: string, id: string): void {
		const { storage } = this.runtime;
		const opening = storage.loadFinalDaemonOpening(id)!;
		const { session, candidate } = opening;
		if (session.peer !== peer) throw new Error('Final opening peer changed');
		if (opening.exitToBroadcast || this.connections.has(id)) return;
		if (finalSignerLost(storage, id)) {
			// A channel whose original signer was replaced never touches the new
			// signer; declare BOLT 2 data loss so the peer closes on chain.
			const payload = encodeChannelReestablishMessage({
				channelId: Buffer.from(id, 'hex'),
				nextCommitmentNumber: 0n,
				nextRevocationNumber: 0n,
				yourLastPerCommitmentSecret: Buffer.alloc(32),
				myCurrentPerCommitmentPoint: Buffer.from(
					session.terms.localBasepoints.firstPerCommitmentPoint,
					'hex'
				)
			});
			this.connections.set(id, { peer, established: false, readySent: false });
			this.send(peer, MessageType.CHANNEL_REESTABLISH, payload);
			return;
		}
		// A channel whose data is older than the peer's says so at each connection:
		// it is the peer that has to close it (#2434).
		const update =
			storage.canUpdateFinalCommitments &&
			storage.loadFinalUpdateStatus(id, true);
		// With a plain record the channel takes the plain path in the record's era.
		const recorded = this.recordedType(id, 'plain');
		if (
			update &&
			(update.pending ||
				update.last ||
				recorded ||
				storage.loadFinalSpliceAttempts(id).length)
		) {
			const fields = storage.finalUpdateReestablish(id, this.runtime.root);
			const attempts = storage.loadFinalSpliceAttempts(id);
			const adopted = [...attempts].reverse().find((a) => a.adopted);
			// TLV 5 names the live funding: the era's adopted splice, ahead of
			// the record's funding it spent (#2151 Step 5c2a, section 7).
			const fundingTxid = Transaction.fromHex(
				adopted?.candidate?.funding.fundingTxHex ??
					recorded?.funding.fundingTxHex ??
					candidate.fundingTxHex
			).getHash();
			const locked = this.confirmed.has(id) && this.negotiated(peer).splice;
			const payload = encodeChannelReestablishMessage(
				this.withConversion(id, peer, {
					...fields,
					...(locked && {
						myCurrentFundingLocked: { txid: fundingTxid, retransmitFlags: 0 }
					}),
					...this.splice?.reconnectFields(id)
				})
			);
			this.connections.set(id, {
				peer,
				established: false,
				readySent: false
			});
			this.send(peer, MessageType.CHANNEL_REESTABLISH, payload);
			return;
		}
		const recordedAsset = this.recordedType(id, 'asset');
		if (
			(session.assetEvidence || recordedAsset) &&
			currentKindOf(storage, id, 'asset') === 'asset' &&
			storage.canSpliceDualFundedAssets &&
			opening.funding &&
			opening.readyExchanged &&
			this.negotiated(peer).splice
		) {
			const fields = storage.assetSpliceReconnect(
				id,
				this.runtime.root,
				this.confirmed.has(id)
			);
			this.connections.set(id, {
				peer,
				established: false,
				readySent: false
			});
			this.send(
				peer,
				MessageType.CHANNEL_REESTABLISH,
				encodeChannelReestablishMessage(this.withConversion(id, peer, fields))
			);
			return;
		}
		if (
			session.assetEvidence &&
			!channelTypeRecordsOf(storage, id).length &&
			storage.canOpenDualFundedAssets
		) {
			// Admission and nonce persistence can be separated by a power cut.
			// Reestablish must carry the verification nonce promised during construction.
			if (!storage.loadFinalLocalTxComplete(id)) {
				const keys = finalChannelKeys(
					finalNetworkOf(storage),
					this.runtime.root,
					session.channelKeyIndex
				);
				storage.finalOpeningTxComplete(id, keys.fundingPrivkey);
			}
			if (!storage.loadFinalPeerTxComplete(id)) {
				const promised = storage.loadAssetOpenStage(id, 'peerNonce');
				if (promised) storage.rememberFinalPeerTxComplete(id, promised);
			}
		}
		const nonce = storage.loadFinalLocalTxComplete(id);
		const pair =
			nonce && decodeTxCompleteMessage(nonce, { taproot: true }).commitNonces;
		const fundingTxid = Transaction.fromHex(candidate.fundingTxHex).getHash();
		const missingCommitment =
			!opening.funding && !storage.loadFinalOpeningExit(id);
		const next = opening.funding
			? storage.renewFinalReestablishNonce(id, this.runtime.root)
			: pair && pair.next;
		const locked =
			this.confirmed.has(id) &&
			this.negotiated(peer).splice &&
			storage.loadFinalLocalChannelReady(id);
		const base = {
			channelId: Buffer.from(id, 'hex'),
			// Interactive retransmission is requested by the flag and TLV 24.
			// The next update after commitment zero remains commitment one.
			nextCommitmentNumber: 1n,
			nextRevocationNumber: 0n,
			yourLastPerCommitmentSecret: Buffer.alloc(32),
			myCurrentPerCommitmentPoint: Buffer.from(
				session.terms.localBasepoints.firstPerCommitmentPoint,
				'hex'
			),
			...(!opening.funding && {
				nextFundingTxid: fundingTxid,
				nextFundingRetransmitFlags: missingCommitment && pair ? 1 : 0,
				...(missingCommitment && pair && { currentCommitNonce: pair.current })
			}),
			...(next && { nextLocalNonces: [{ fundingTxid, nonce: next }] }),
			...(locked && {
				myCurrentFundingLocked: { txid: fundingTxid, retransmitFlags: 0 }
			})
		};
		// Only once the opening is funded: before, next_funding_txid names it.
		const payload = encodeChannelReestablishMessage(
			opening.funding ? this.withConversion(id, peer, base) : base
		);
		this.connections.set(id, { peer, established: false, readySent: false });
		this.send(peer, MessageType.CHANNEL_REESTABLISH, payload);
	}

	private validateReestablish(
		id: string,
		candidate: IFinalOpeningCandidate,
		payload: Buffer
	): boolean {
		let msg: ReturnType<typeof decodeChannelReestablishMessage>;
		try {
			msg = decodeChannelReestablishMessage(payload, { finalTaproot: true });
		} catch {
			throw new FinalChannelReadyProtocolError(
				'Malformed final channel_reestablish'
			);
		}
		const fundingTxid = Transaction.fromHex(candidate.fundingTxHex).getHash();
		if (
			msg.channelId.toString('hex') === id &&
			!msg.nextFundingTxid &&
			msg.nextCommitmentNumber === 0n &&
			msg.nextRevocationNumber === 0n &&
			msg.yourLastPerCommitmentSecret.equals(Buffer.alloc(32))
		)
			throw new FinalChannelReadyProtocolError(
				'Peer declared data loss on reconnect'
			);
		if (
			msg.channelId.toString('hex') !== id ||
			(msg.nextFundingTxid && !msg.nextFundingTxid.equals(fundingTxid)) ||
			(!msg.nextFundingTxid && msg.nextCommitmentNumber !== 1n) ||
			msg.nextCommitmentNumber > 1n ||
			msg.nextRevocationNumber !== 0n ||
			!msg.yourLastPerCommitmentSecret.equals(Buffer.alloc(32)) ||
			(msg.myCurrentFundingLocked &&
				(!msg.myCurrentFundingLocked.txid.equals(fundingTxid) ||
					msg.myCurrentFundingLocked.retransmitFlags !== 0 ||
					msg.nextFundingTxid)) ||
			msg.ffor ||
			(msg.nextFundingRetransmitFlags ?? 0) > 1
		)
			throw new Error('Reestablish does not match the first funding candidate');
		const session = this.runtime.storage.loadFinalOpeningSession(id)!;
		if (
			!isValidPublicKey(msg.myCurrentPerCommitmentPoint) ||
			(msg.nextFundingTxid &&
				msg.myCurrentPerCommitmentPoint.toString('hex') !==
					session.terms.remoteBasepoints.firstPerCommitmentPoint)
		)
			throw new Error('Reestablish changed the opening commitment point');
		const peerNonce = this.runtime.storage.loadFinalPeerTxComplete(id);
		const pair =
			peerNonce &&
			decodeTxCompleteMessage(peerNonce, { taproot: true }).commitNonces;
		if (
			((pair || !msg.nextFundingTxid) && !msg.nextLocalNonces) ||
			!!msg.currentCommitNonce !== ((msg.nextFundingRetransmitFlags ?? 0) === 1)
		)
			throw new FinalChannelReadyProtocolError(
				'Incomplete final opening reestablish nonces'
			);
		if (
			msg.nextLocalNonces &&
			(msg.nextLocalNonces.length !== 1 ||
				!msg.nextLocalNonces[0].fundingTxid.equals(fundingTxid) ||
				(msg.nextFundingTxid &&
					pair &&
					!msg.nextLocalNonces[0].nonce.equals(pair.next)))
		)
			throw new FinalChannelReadyProtocolError(
				'Invalid reestablish nonce for the opening funding'
			);
		if (
			msg.currentCommitNonce &&
			pair &&
			!msg.currentCommitNonce.equals(pair.current)
		)
			throw new Error(
				'Reestablish changed the remembered current opening nonce'
			);
		// An opening still missing witnesses must replay its original commitments.
		// A funded peer's new verification nonce is for the first update only.
		if (!msg.nextFundingTxid)
			this.runtime.storage.rememberFinalPeerReestablishNonce(
				id,
				msg.nextLocalNonces![0].nonce
			);
		return !!msg.nextFundingTxid;
	}

	queue(peer: string, id: string, message?: IFinalOpeningMessage): void {
		// Taken at receipt: behind a running task, our witness could leave first.
		if (
			message?.type === MessageType.TX_ABORT &&
			this.peerAborted(peer, id, message.payload)
		)
			return;
		this.enqueue(peer, id, message, false);
	}
	private enqueue(
		peer: string,
		id: string,
		message: IFinalOpeningMessage | undefined,
		resumeSplice: boolean
	): void {
		const active = this.queues.get(id) ?? {
			peer,
			tail: Promise.resolve(),
			pending: 0,
			bytes: 0
		};
		if (active.peer !== peer)
			throw new Error('Opening does not belong to this peer');
		if (active.pending >= MAX_WAITING) throw new Error(TOO_MANY_PENDING);
		const bytes = bytesOf([message]);
		const held = this.connections.get(id);
		const parked = bytesOf(held?.deferred) + bytesOf(held?.deferredSplice);
		if (active.bytes + parked + bytes > MAX_WAITING_BYTES)
			throw new Error(parked ? TOO_MANY_PARKED : TOO_MANY_PENDING);
		this.queues.set(id, active);
		active.pending++;
		active.bytes += bytes;
		if (resumeSplice) active.resuming = true;
		active.tail = active.tail
			.then(async () => {
				if (this.queues.get(id) !== active) return;
				const { storage } = this.runtime;
				const session = storage.loadFinalOpeningSession(id);
				if (session?.peer !== peer)
					throw new Error('Opening does not belong to this peer');
				const opening = storage.loadFinalDaemonOpening(id)!;
				if (opening.exitToBroadcast) return;
				if (!opening.funding && storage.finalOpeningAbandoned(id)) {
					// A peer that was away at the end still waits for our witness.
					if (message?.type === MessageType.CHANNEL_REESTABLISH)
						this.sendAbort(peer, id);
					return;
				}
				const candidate = opening.candidate;
				if (message?.batchError)
					throw new FinalUpdateProtocolError(message.batchError);
				const replay = message?.type === MessageType.CHANNEL_REESTABLISH;
				// Before all else that the message says, or that the channel waits for:
				// whatever else differs then does so because this side is behind.
				if (replay && this.provesDataLoss(id, message.payload))
					throw new FinalUpdateDataLossError();
				if (finalSignerLost(storage, id)) throw new FinalUpdateDataLossError();
				const connection = this.connections.get(id);
				if (resumeSplice) {
					if (!connection?.established || !this.splice?.resumes(id)) return;
					await this.splice.resume(id, () => this.queues.get(id) === active);
					if (this.queues.get(id) === active)
						this.reconnectAfterFundingReplay(id);
					return;
				}
				const update =
					storage.canUpdateFinalCommitments &&
					storage.loadFinalUpdateStatus(id);
				const splicing =
					update && storage.loadFinalSpliceAttempts(id).length > 0;
				if (!splicing && connection?.established && message) {
					if (
						message.type === MessageType.TX_INIT_RBF ||
						message.type === MessageType.TX_ACK_RBF
					) {
						connection.openingRbfRefused = true;
						this.send(
							peer,
							MessageType.TX_ABORT,
							encodeTxAbortMessage({
								channelId: Buffer.from(id, 'hex'),
								data: Buffer.from('Opening fee replacement is unavailable')
							})
						);
						return;
					}
					if (
						message.type === MessageType.TX_ABORT &&
						connection.openingRbfRefused
					) {
						decodeTxAbortMessage(message.payload);
						delete connection.openingRbfRefused;
						return;
					}
				}
				if (
					message?.type === MessageType.TX_ABORT &&
					connection?.established &&
					this.splice?.answered(id)
				) {
					decodeTxAbortMessage(message.payload);
					// While its splice waited, a peer of an earlier version lost our
					// shutdown.
					connection.closeReplayed = false;
					this.replayClose(id);
					return;
				}
				const activeUpdate =
					update &&
					(update.pending ||
						update.last ||
						splicing ||
						!!this.recordedType(id, 'plain'));
				// Behind a channel_reestablish that waits for the funding's depth the
				// splice's messages wait too, or the peer's signature is lost.
				const behindReestablish =
					!!connection?.deferred && !connection.established;
				if (
					message &&
					!message.signatureBatch &&
					!behindReestablish &&
					this.splice?.handles(id, message.type, message.payload)
				) {
					if (!connection?.established || !this.negotiated(peer).splice)
						throw new Error(
							'Splice requires an authenticated peer and negotiated features'
						);
					if (
						!this.confirmed.has(id) &&
						this.splice.requiresDepth(id, message.type)
					) {
						const deferred =
							connection.deferredSplice ?? (connection.deferredSplice = []);
						if (deferred.length >= 16)
							throw new Error(
								'Too many splice messages awaiting funding depth'
							);
						deferred.push(message);
						return;
					}
					// The stfu that starts a splice needs the depth as well. It keeps its
					// place behind the updates that came before it.
					if (
						!this.confirmed.has(id) &&
						this.splice.startsSplice(id, message.type)
					) {
						this.awaitDepth(connection, message);
						return;
					}
					if (message.type === MessageType.TX_ABORT)
						delete connection.deferredSplice;
					// The peer stopped its updates for this splice, or still has.
					if (
						(message.type === MessageType.STFU ||
							(message.type === MessageType.COMMITMENT_SIGNED &&
								this.splice.latestAborted(id))) &&
						this.updateCrossed(id)
					) {
						this.renewConnection(connection);
						return;
					}
					await this.splice.receive(
						id,
						message,
						this.updatesReady(id),
						() => this.queues.get(id) === active
					);
					if (message.type === MessageType.TX_SIGNATURES)
						this.reconnectAfterFundingReplay(id);
					if (this.splice.looksFirst(id)) this.resumeSplice(id);
					return;
				}
				const updateMessage =
					message &&
					(isFinalCommitmentUpdate(message.type) ||
						message.type === MessageType.REVOKE_AND_ACK ||
						(message.type === MessageType.COMMITMENT_SIGNED &&
							update &&
							opening.readyExchanged));
				const closeMessage =
					message?.type === MessageType.SHUTDOWN ||
					message?.type === MessageType.CLOSING_COMPLETE ||
					message?.type === MessageType.CLOSING_SIG;
				if (
					connection &&
					message &&
					!this.confirmed.has(id) &&
					((replay && activeUpdate) ||
						(behindReestablish &&
							this.splice?.handles(id, message.type, message.payload)) ||
						(opening.readyExchanged && (updateMessage || closeMessage)))
				) {
					this.awaitDepth(connection, message);
					return;
				}
				if (replay) {
					if (!connection || connection.peer !== peer)
						throw new Error('Unexpected final channel_reestablish');
					if (connection.peerReestablish?.equals(message.payload)) return;
					if (connection.established)
						throw new FinalChannelReadyProtocolError(
							'Unexpected second final channel_reestablish'
						);
					// A next_funding_txid the asset conversion takes (#2151 Step
					// 4c1, 11.2) is stripped before the branch validates; the
					// original bytes are what the connection keeps.
					const openingTxid = Transaction.fromHex(
						candidate.fundingTxHex
					).getHash();
					// The branch is chosen once, here, and the hook's `known` and the
					// choice below read the same value.
					const assetBranch =
						!activeUpdate &&
						!!(
							(session.assetEvidence || this.recordedType(id, 'asset')) &&
							currentKindOf(storage, id, 'asset') === 'asset' &&
							storage.canSpliceDualFundedAssets &&
							opening.funding &&
							opening.readyExchanged &&
							this.negotiated(peer).splice
						);
					const reestablish = this.conversion
						? this.conversion.reconnect(id, peer, message.payload, (txid) => {
								if (txid.equals(openingTxid)) return true;
								if (activeUpdate)
									return (
										!!splicing &&
										(!!this.splice?.latestAborted(id) ||
											!!this.splice?.keptByPeer(id, message.payload) ||
											!!this.splice?.reconnectTxid(id)?.equals(txid))
									);
								if (assetBranch)
									return !!assetSpliceReconnectStartTxid(storage, id)?.equals(
										txid
									);
								return false;
						  })
						: message.payload;
					if (!reestablish) return;
					if (activeUpdate) {
						// Reconnect may regenerate an outstanding commitment signature.
						if (!this.permitUpdates(id) && update.pending)
							throw new Error(
								'Final update retransmission is waiting for the funding transition'
							);
						let msg: ReturnType<typeof decodeChannelReestablishMessage>;
						try {
							msg = decodeChannelReestablishMessage(reestablish, {
								finalTaproot: true
							});
						} catch {
							throw new FinalChannelReadyProtocolError(
								'Malformed final channel_reestablish'
							);
						}
						// A splice that the peer still waits for and that is over here is
						// read as unnamed, and BOLT 2 answers it with tx_abort (#2428).
						const kept =
							!!splicing && !!this.splice?.keptByPeer(id, reestablish);
						if (kept) {
							await this.splice?.endKept(id);
							if (this.queues.get(id) !== active) return;
							delete msg.nextFundingTxid;
						}
						if (splicing) this.splice?.validateReconnect(id, msg);
						const responses = storage.acceptFinalUpdateReestablish(
							id,
							this.runtime.root,
							msg
						);
						if (splicing)
							await this.splice?.reestablished(
								id,
								msg,
								() => this.queues.get(id) === active
							);
						if (this.queues.get(id) !== active) return;
						connection.peerReestablish = Buffer.from(message.payload);
						connection.established = true;
						this.conversion?.established(id, peer);
						if (kept) this.splice?.sendAbort(id, SPLICE_ENDED);
						// BOLT 2 only retransmits channel_ready when both next counters are one.
						if (msg.nextCommitmentNumber === 1n && update.localHeight === 0n)
							this.sendReady(id);
						else connection.readySent = true;

						if (splicing && this.reconnectAfterFundingReplay(id)) return;
						if (this.queues.get(id) !== active) return;
						for (const response of responses)
							this.send(peer, response.type, response.payload);
						this.resumeUpdates(id);
						this.replayClose(id);
						return;
					}
					if (assetBranch) {
						const msg = decodeChannelReestablishMessage(reestablish, {
							finalTaproot: true
						});
						// A peer still finishing the initial exchange can request the original witnesses.
						if (
							!msg.nextFundingTxid?.equals(
								Transaction.fromHex(candidate.fundingTxHex).getHash()
							)
						) {
							const current = acceptAssetSpliceReestablish(
								storage,
								id,
								this.runtime.root,
								msg
							);
							connection.peerReestablish = Buffer.from(message.payload);
							connection.established = true;
							this.conversion?.established(id, peer);
							if (
								msg.nextCommitmentNumber === 1n &&
								!storage.assetSpliceUpdateHead(id).committed
							) {
								this.sendReady(id, current);
								if (!connection.readySent)
									this.resumeAssetSplice?.(peer, id, current);
							} else {
								connection.readySent = true;
								this.resumeAssetSplice?.(peer, id, current);
							}
							this.tellAssetUsable(id);
							return;
						}
					}
					const needsFunding = this.validateReestablish(
						id,
						candidate,
						reestablish
					);
					connection.peerReestablish = Buffer.from(message.payload);
					connection.established = true;
					this.conversion?.established(id, peer);
					if (!needsFunding) {
						this.sendReady(id);
						this.replayClose(id);
						if (opening.funding) return;
					}
					// Existing messages must also replay when an input has since been spent
					// or the chain backend is temporarily unavailable.
					for (const [type, payload] of [
						[MessageType.TX_COMPLETE, storage.loadFinalLocalTxComplete(id)],
						[
							MessageType.COMMITMENT_SIGNED,
							storage.loadFinalPeerCommitment(id)
						],
						[MessageType.TX_SIGNATURES, storage.loadFinalLocalTxSignatures(id)]
					] as const) {
						if (payload) this.send(peer, type, payload);
					}
					const full = storage.loadFinalFundingTransaction(id);
					if (full) {
						this.funded(candidate, full);
						this.sendReady(id);
					}
					if (
						storage.loadFinalLocalTxComplete(id) &&
						(!session.assetEvidence || storage.loadFinalLocalTxSignatures(id))
					)
						return;
				}
				if (connection && !connection.established)
					throw new Error('Waiting for final channel_reestablish');
				if (message?.type === MessageType.CHANNEL_READY) {
					if (!connection?.established)
						throw new Error(
							'Final channel_ready requires an established connection'
						);
					if (session.assetEvidence && !this.hasDepth(id)) {
						if (
							connection.pendingAssetReady &&
							!connection.pendingAssetReady.equals(message.payload)
						)
							throw new FinalChannelReadyProtocolError(
								'Changed asset channel_ready'
							);
						connection.pendingAssetReady = Buffer.from(message.payload);
						return;
					}
					storage.rememberFinalPeerChannelReady(
						id,
						message.payload,
						this.negotiated(peer).alias
					);
					this.sendReady(id);
					this.resumeUpdates(id);
					return;
				}
				if (closeMessage) {
					if (message.type === MessageType.SHUTDOWN) {
						await this.splice?.endForClose(id);
						if (this.queues.get(id) !== active) return;
					}
					this.driveClose(id, message);
					return;
				}
				if (updateMessage) {
					this.commitments.receive(id, message!);
					if (storage.finalSimpleCloseStarted(id)) this.driveClose(id);
					return;
				}
				// A recorded channel's opening is settled: its replay arm replays nothing.
				if (
					message &&
					channelTypeRecordsOf(storage, id).length &&
					(message.type === MessageType.TX_COMPLETE ||
						message.type === MessageType.COMMITMENT_SIGNED ||
						message.type === MessageType.TX_SIGNATURES)
				)
					return;
				if (
					storage.canSpliceDualFundedAssets &&
					opening.readyExchanged &&
					opening.funding &&
					session.assetEvidence &&
					message
				) {
					const saved =
						message.type === MessageType.TX_COMPLETE
							? storage.loadFinalPeerTxComplete(id)
							: message.type === MessageType.COMMITMENT_SIGNED
							? storage.loadReceivedOpeningCommitment(id)
							: message.type === MessageType.TX_SIGNATURES
							? storage.loadFinalPeerTxSignatures(id)
							: undefined;
					if (saved) {
						if (
							!saved.equals(message.payload) &&
							!storage.receivedAssetSpliceWire(
								id,
								message.type,
								message.payload
							)
						)
							throw Error(
								'Opening replay differs from the secured original funding'
							);
						return;
					}
				}
				// Secure the inbound commitment even if the chain verifier is offline.
				// Its peer and immutable candidate were bound before we offered a nonce.
				if (message?.type === MessageType.COMMITMENT_SIGNED)
					storage.acceptFinalPeerCommitment(
						id,
						session.terms,
						this.runtime.root,
						session.channelKeyIndex,
						message.payload
					);
				let signer;
				if (
					!session.assetEvidence &&
					storage.canSignFinalOpening &&
					!storage.loadFinalLocalTxSignatures(id)
				) {
					const wallet = this.wallet();
					if (!wallet?.resolveFinalOpeningInputs)
						throw new Error('Missing opening wallet verifier');
					const tx = Transaction.fromHex(candidate.fundingTxHex);
					for (const [i, input] of candidate.inputs.entries()) {
						const prev = Transaction.fromHex(input.prevTxHex);
						const vout = tx.ins[i].index;
						const verdict = await this.verifyInput({
							txid: prev.getHash(),
							vout,
							scriptPubKey: prev.outs[vout].script
						});
						if (verdict !== 'unspent')
							throw new Error('Opening input is not verified unspent');
					}
					signer = await wallet.resolveFinalOpeningInputs(
						candidate,
						session.terms
					);
				}
				if (this.queues.get(id) !== active) return;
				const response = resumeFinalOpening(
					this.runtime,
					peer,
					id,
					replay ? undefined : message,
					signer
				);
				for (const { type, payload } of response.messages)
					this.send(peer, type, payload);
				if (session.assetEvidence && !storage.loadFinalLocalTxSignatures(id)) {
					const released = await this.releaseAssetFunding(id, peer, candidate);
					if (
						this.queues.get(id) !== active ||
						storage.loadFinalDaemonOpening(id)?.exitToBroadcast
					)
						return;
					if (released) {
						this.send(peer, MessageType.TX_SIGNATURES, released);
						response.fundingTx =
							storage.loadFinalFundingTransaction(id) ?? undefined;
					}
				}
				if (response.fundingTx) {
					this.funded(candidate, response.fundingTx);
					this.sendReady(id);
				}
			})
			.catch((err: unknown) => {
				if (this.queues.get(id) !== active) return;
				const channelId = Buffer.from(id, 'hex');
				if (
					(err instanceof FinalChannelReadyProtocolError ||
						err instanceof FinalUpdateProtocolError ||
						err instanceof FinalCloseProtocolError) &&
					this.fail
				) {
					const connection = this.connections.get(id);
					if (connection) connection.established = false;
					try {
						this.fail(peer, channelId, err.message);
					} catch (localError) {
						this.refuse(channelId, String(localError));
					}
				} else {
					this.refuse(
						channelId,
						err instanceof Error ? err.message : String(err)
					);
				}
			})
			.finally(() => {
				active.pending--;
				active.bytes -= bytes;
				if (resumeSplice) active.resuming = false;
				if (!active.pending && this.queues.get(id) === active)
					this.queues.delete(id);
			});
	}
}
