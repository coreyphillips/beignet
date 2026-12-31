import type { Transaction } from 'bitcoinjs-lib';
import { randomBytes, sha256 } from '../crypto/provider';
import {
	ASSET_OPEN_CHUNK_SIZE,
	ASSET_OPEN_OBJECT_LIMIT,
	AssetOpenObjectReceiver,
	decodeAssetOpenConsent,
	decodeAssetOpenFrame,
	encodeAssetOpenConsent,
	encodeAssetOpenFrame,
	type IAssetOpenFrame
} from '../message/asset-open';
import { decodeShutdownMessage } from '../message/channel-close';
import { declineReason } from '../message/field-rules';
import {
	BEIGNET_CUSTOM_MESSAGE_TYPE,
	BeignetCustomSubtype,
	encodeCustomMessage
} from '../message/custom';
import { MessageType } from '../message/types';
import {
	assetCloseFunding,
	readPeerAssetShutdown,
	type IAssetCloseAgreed,
	type IAssetCloseFunding
} from '../storage/asset-close';
import type { IFinalSimpleCloseState } from '../storage/final-simple-close';
import { finalNetworkOf } from '../storage/final-wallet-network';
import {
	ASSET_CLOSE_MAX_FEERATE,
	ASSET_CLOSE_MIN_FEERATE,
	assetCloseFacts,
	prepareAssetCloseAgreement
} from './asset-close-agreement';
import type {
	IAssetCloseBitcoin,
	IAssetCloseCheckBitcoin,
	IAssetCloseCheckContext,
	IAssetCloseContext,
	IAssetCloseHost,
	IAssetCloseParent
} from './asset-close-provider';
import type { AssetOpenPair } from './asset-opening-provider';
import { refusalReason } from './asset-splice-update-transport';
import type { IFinalOpeningRuntime } from './final-opening-runtime';
import { isValidShutdownScript } from './validation';

/** The phases one side waits for, in order. */
type Phase =
	| 'layout'
	| 'layout_ack'
	| 'consent'
	| 'authorization'
	| 'final_ack';
type ObjectPhase = 'layout' | 'authorization' | 'final';

const LAYOUT_LIMIT = 64 * 1024;
/** A nonce, then the feerate. */
const LAYOUT_HEADER = 36;
/** Blocks before a stalled or refused negotiation is tried again. */
const RETRY_BLOCKS = 6;
/** Frames kept for a channel whose reestablish is still being read. */
const EARLY_FRAMES = 8;

export const ASSET_CLOSE_TEXTS = {
	unsupported:
		'Asset channel needs a connected peer and wallets that close asset channels cooperatively. Force close it instead',
	splice: 'Asset close refused: a splice of the channel is in flight',
	/** Before the host's text, when it refuses the peer's `shutdown`. */
	peer: 'Asset close that the peer asked for was refused: '
} as const;

export interface IAssetClosePorts {
	/** The peer, while the channel is established with it and both sides negotiated the close. */
	peer(id: string): string | undefined;
	/** The channel's peer, whatever the connection's state. */
	knownPeer(id: string): string | undefined;
	/**
	 * The peer, while every condition of `peer` holds but the connection's,
	 * which has not yet read the peer's channel_reestablish.
	 */
	reestablishing(id: string): string | undefined;
	/** The live funding output is verified on chain. */
	live(id: string): boolean;
	/** A splice or a conversion under way, or a settle or fail still owed. */
	busy(id: string): boolean;
	splicing(id: string): boolean;
	terms(): { script: Buffer; feeratePerKw: number };
	height(): number;
	send(peer: string, type: number, payload: Buffer): void;
	broadcast(raw: Buffer): void;
	report(id: string, reason: string): void;
	/** A close is on record: this side's adds no commitment holds go back. */
	closing(id: string): void;
}

interface ISession {
	id: string;
	peer: string;
	attempt: Buffer;
	isInitiator: boolean;
	height: number;
	ctx: IAssetCloseContext;
	facts: IAssetCloseBitcoin;
	/** The opener's layout object, with its nonce and feerate. */
	offered?: Buffer;
	proposal: Buffer;
	inbox: Map<Phase, Buffer>;
	waiting: Map<
		Phase,
		{ resolve(value: Buffer): void; reject(error: Error): void }
	>;
	receivers: Map<ObjectPhase, AssetOpenObjectReceiver>;
	/** The host is keeping the proofs: a release goes after it. */
	retaining?: Promise<void>;
}

const errorText = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);
const pair = <T>(first: boolean, ours: T, theirs: T): AssetOpenPair<T> =>
	first ? [ours, theirs] : [theirs, ours];
const releaseKey = (id: string, attempt: Buffer): string =>
	id + ':' + attempt.toString('hex');
const u64 = (n: bigint): Buffer => {
	const b = Buffer.alloc(8);
	b.writeBigUInt64BE(n);
	return b;
};
/** What a refusal of a `shutdown` names: no attempt exists yet. */
const shutdownDigest = (shutdown: Buffer): Buffer =>
	sha256(Buffer.concat([Buffer.from('asset-close-shutdown/v1\0'), shutdown]));
const parentState = (now: IAssetCloseFunding): IAssetCloseParent => ({
	oldOutpoint: {
		hash: Buffer.from(now.hash),
		index: now.funding.fundingOutputIndex
	},
	stateNumber: BigInt(now.stateNumber),
	...(now.priorDigest && {
		priorDigest: Buffer.from(now.priorDigest, 'hex')
	})
});
/** The facts of a close that the channel's own state gives. */
const channelFacts = (
	parent: IAssetCloseFunding
): Omit<IAssetCloseBitcoin, 'scripts' | 'feeratePerKw'> => ({
	fundingKeys: pair(
		parent.isInitiator,
		Buffer.from(parent.funding.localFundingPubkey, 'hex'),
		Buffer.from(parent.funding.remoteFundingPubkey, 'hex')
	),
	fundingRoot: Buffer.from(parent.fundingRoot, 'hex'),
	fundingSats: BigInt(parent.value),
	balances: pair(
		parent.isInitiator,
		parent.localBalanceMsat / 1000n,
		parent.remoteBalanceMsat / 1000n
	)
});

/**
 * The cooperative close of an asset channel of the private splice profile
 * (#2226). Both sides send `shutdown`, the channel drains, and the opener
 * offers a layout. The hosts agree one closing transaction and keep its
 * proofs, the opener signs it, and the acceptor completes and broadcasts it.
 *
 * Until the opener signs, a disconnect or a fault drops the layout and the
 * opener offers another. Afterwards both devices hold the one transaction,
 * and the signatures are sent again on every connection until both have it.
 */
export class AssetCloseTransport {
	private readonly sessions = new Map<string, ISession>();
	/** An opener's layout this side is not ready for. */
	private readonly offers = new Map<
		string,
		{ peer: string; attempt: Buffer; receiver: AssetOpenObjectReceiver } & {
			bytes?: Buffer;
		}
	>();
	/**
	 * What the peer sent before this side read its reestablish, in order: its
	 * frames, and its `shutdown` (no subtype).
	 */
	private readonly early = new Map<
		string,
		{ peer: string; frames: { subtype?: number; raw: Buffer }[] }
	>();
	/**
	 * The peer's `shutdown`s with nothing of them on record: this side's host
	 * has not agreed, or a splice is not over here (`retryAt` 0). The peer
	 * sends its `shutdown` once a connection, so a later start of this side
	 * takes it from here.
	 */
	private readonly refused = new Map<
		string,
		{ peer: string; raw: Buffer; retryAt: number }
	>();
	/** Signature objects arriving for the fixed close. */
	private readonly finals = new Map<string, AssetOpenObjectReceiver>();
	/** Channels with a close on record and not yet signed by both. */
	private readonly open = new Set<string>();
	/** Channels whose `shutdown` went out on this connection. */
	private readonly told = new Set<string>();
	/** Channels whose signature went out since the last block. */
	private readonly signed = new Set<string>();
	private readonly retryAt = new Map<string, number>();
	/** Releases the host has not finished, by channel and attempt. */
	private readonly releases = new Map<string, Promise<void>>();

	constructor(
		private readonly runtime: IFinalOpeningRuntime,
		private readonly host: IAssetCloseHost,
		private readonly ports: IAssetClosePorts
	) {}

	private get store(): IFinalOpeningRuntime['storage'] {
		return this.runtime.storage;
	}

	/**
	 * Throws when a local close cannot start, or when its host refuses it.
	 * HTLCs and a round only delay one.
	 */
	assertCanStart(id: string, script: Buffer): void {
		this.assertStartable(id);
		const close = this.store.loadFinalSimpleClose(id);
		// Once an address of this side is on record, no other is taken. The
		// peer's `shutdown` alone can be there while a round is under way.
		if (close?.localShutdown || close?.requestedScript) return;
		if (!isValidShutdownScript(script, true, false))
			throw new Error('Invalid local asset close destination');
		const theirs = close?.peerShutdown
			? Buffer.from(close.peerShutdown, 'hex')
			: this.refused.get(id)?.raw;
		const refusal = this.ask(
			id,
			'local',
			script,
			theirs && readPeerAssetShutdown(id, theirs).scriptPubkey
		);
		if (refusal !== undefined) throw new Error(refusal);
	}

	private assertStartable(id: string): void {
		if (!this.ports.peer(id)) throw new Error(ASSET_CLOSE_TEXTS.unsupported);
		if (this.ports.splicing(id) || this.parent(id)?.splicing)
			throw new Error(ASSET_CLOSE_TEXTS.splice);
		if (!this.ports.live(id))
			throw new Error('Asset close is waiting for verified live funding');
	}

	/** Records the close `assertCanStart` allowed. */
	start(id: string, script: Buffer): void {
		this.assertStartable(id);
		this.store.assetCloseStep(id, this.runtime.root, (close) =>
			close.shutdown({
				script,
				start: true,
				message: this.refused.get(id)?.raw
			})
		);
		this.retryAt.delete(id);
		this.recorded(id);
	}

	/** Why the host refuses a close, if it does. A throw is the engine's own. */
	private ask(
		id: string,
		startedBy: 'local' | 'peer',
		ours: Buffer,
		theirs?: Buffer
	): string | undefined {
		const { host } = this;
		if (typeof host.checkClose !== 'function') return undefined;
		const parent = this.parent(id);
		if (!parent)
			throw new Error('Funding is unavailable for cooperative close');
		const first = parent.isInitiator;
		const ctx: IAssetCloseCheckContext = {
			...parentState(parent),
			channelId: id,
			peer: this.ports.knownPeer(id)!,
			isInitiator: first,
			walletGeneration: 5,
			startedBy
		};
		const bitcoin: IAssetCloseCheckBitcoin = {
			...channelFacts(parent),
			scripts: pair(first, Buffer.from(ours), theirs),
			feeratePerKw: this.feerate()
		};
		let answer: unknown;
		try {
			answer = host.checkClose(ctx, bitcoin);
		} catch (error) {
			return errorText(error) || 'Asset close refused by its host';
		}
		if (answer === undefined) return undefined;
		// A promise's later rejection must not go unhandled.
		const then = (answer as { then?: unknown } | null)?.then;
		if (typeof then === 'function')
			then.call(answer, undefined, (): void => undefined);
		return 'Asset close check must be synchronous';
	}

	/** The peer's `shutdown`. False when this side does not negotiate the close. */
	shutdown(peer: string, id: string, payload: Buffer): boolean {
		if (this.ports.peer(id) !== peer) {
			// Read in the turn of the peer's reestablish, which the channel's
			// queue takes later: kept for it, as the frames are.
			// A full store refuses it, so the dispatch reports it as before.
			return (
				this.ports.reestablishing(id) === peer &&
				this.keep(id, peer, { raw: payload })
			);
		}
		try {
			const { script } = this.ports.terms();
			const close = this.store.loadFinalSimpleClose(id);
			if (!close) {
				const theirs = readPeerAssetShutdown(id, payload).scriptPubkey;
				const refused = this.refused.get(id);
				if (refused) {
					// Sent again on one connection: `block` asks about the newest.
					refused.raw = Buffer.from(payload);
					return true;
				}
				const held = {
					peer,
					raw: Buffer.from(payload),
					retryAt: this.ports.height() + RETRY_BLOCKS
				};
				// Kept until the host agrees: a throw from here on asks again too.
				this.refused.set(id, held);
				// A splice brings the funding key that this side's nonce is made
				// with, and the balances that the host is asked about.
				if (this.parent(id)?.splicing) {
					held.retryAt = 0;
					return true;
				}
				const refusal = this.ask(id, 'peer', script, theirs);
				if (refusal !== undefined) {
					this.sendRefusal(id, peer, shutdownDigest(payload), refusal);
					throw new Error(ASSET_CLOSE_TEXTS.peer + refusal);
				}
				this.refused.delete(id);
			}
			// The one on record asks the signer only for our own, once that may go.
			if (
				close?.peerShutdown !== payload.toString('hex') ||
				!(close.localShutdown || this.parent(id)?.updating)
			)
				this.store.assetCloseStep(id, this.runtime.root, (c) =>
					c.shutdown({ script, message: payload })
				);
			this.recorded(id);
		} catch (error) {
			this.ports.report(id, errorText(error));
		}
		return true;
	}

	private recorded(id: string): void {
		this.refused.delete(id);
		this.ports.closing(id);
		this.wake(id);
	}

	/** The peer reestablished the channel. */
	resume(peer: string, id: string): void {
		const early = this.early.get(id);
		this.early.delete(id);
		this.retryAt.delete(id);
		this.wake(id);
		if (early?.peer === peer)
			for (const { subtype, raw } of early.frames)
				if (subtype === undefined) this.shutdown(peer, id, raw);
				else this.frame(peer, subtype, raw);
	}

	/**
	 * Kept until the peer's reestablish is read, at most EARLY_FRAMES a
	 * channel. False when the store is full.
	 */
	private keep(
		id: string,
		peer: string,
		item: { subtype?: number; raw: Buffer }
	): boolean {
		const early = this.early.get(id) ?? { peer, frames: [] };
		if (early.frames.length >= EARLY_FRAMES) return false;
		early.frames.push({ ...item, raw: Buffer.from(item.raw) });
		this.early.set(id, early);
		return true;
	}

	disconnected(peer: string): void {
		const gone = new Error('Asset close peer disconnected');
		for (const s of [...this.sessions.values()])
			if (s.peer === peer) this.end(s, gone);
		for (const [id, offer] of this.offers)
			if (offer.peer === peer) this.offers.delete(id);
		for (const [id, early] of this.early)
			if (early.peer === peer) this.early.delete(id);
		for (const [id, refused] of this.refused)
			if (refused.peer === peer) this.refused.delete(id);
		for (const id of [...this.told, ...this.signed, ...this.finals.keys()])
			if (this.ports.knownPeer(id) === peer) {
				this.told.delete(id);
				this.signed.delete(id);
				this.finals.delete(id);
			}
	}

	destroy(): void {
		for (const s of [...this.sessions.values()])
			this.end(s, new Error('Asset close stopped'));
	}

	block(): void {
		const height = this.ports.height();
		for (const s of [...this.sessions.values()])
			if (height - s.height >= RETRY_BLOCKS) {
				this.refuse(s, new Error('Asset close negotiation timed out'));
				this.retryAt.delete(s.id);
			}
		for (const [id, at] of this.retryAt)
			if (height >= at) this.retryAt.delete(id);
		// Not while a splice or a conversion has the channel, or a close that was
		// seen and may go away again.
		for (const [id, { peer, raw, retryAt }] of [...this.refused])
			if (
				height >= retryAt &&
				!this.ports.busy(id) &&
				this.ports.peer(id) === peer
			) {
				this.refused.delete(id);
				this.shutdown(peer, id, raw);
			}
		for (const id of [...this.open]) {
			// An unanswered signature goes again: the acceptor may have failed
			// on it, and answers a repeat with what it answered before.
			this.signed.delete(id);
			this.wake(id);
		}
	}

	/**
	 * Take the next step the stored close allows. Called at every event that
	 * can settle the channel; never throws. With `again` our `shutdown` goes out
	 * once more, as it is stored.
	 */
	wake(id: string, again = false): void {
		if (again) this.told.delete(id);
		try {
			const held = this.refused.get(id);
			if (
				held?.retryAt === 0 &&
				this.ports.peer(id) === held.peer &&
				!this.parent(id)?.splicing
			) {
				this.refused.delete(id);
				this.shutdown(held.peer, id, held.raw);
			} else this.advance(id);
		} catch (error) {
			this.ports.report(id, errorText(error));
		}
	}

	private advance(id: string): void {
		let close = this.store.loadFinalSimpleClose(id);
		if (!close || close.localTransaction) {
			this.open.delete(id);
			return;
		}
		this.open.add(id);
		const peer = this.ports.peer(id);
		if (!peer) return;
		if (!this.told.has(id)) {
			let shutdown =
				close.localShutdown && Buffer.from(close.localShutdown, 'hex');
			if (!shutdown && !this.parent(id)?.updating)
				shutdown = this.store.assetCloseStep(id, this.runtime.root, (c) =>
					c.shutdown({ script: this.ports.terms().script })
				);
			if (!shutdown) return;
			this.told.add(id);
			this.ports.send(peer, MessageType.SHUTDOWN, shutdown);
			close = this.store.loadFinalSimpleClose(id)!;
		}
		if (!close.peerShutdown || close.peerTransaction) return;
		if (this.store.assetCloseSigning(id)) {
			if (close.localProposal || this.parent(id)?.isInitiator)
				this.offerSignature(id, peer);
			return;
		}
		if (this.sessions.has(id)) return;
		const parent = this.parent(id);
		if (!parent || !this.drained(id, parent)) return;
		if (!parent.isInitiator) {
			const offer = this.offers.get(id);
			if (!offer?.bytes) return;
			this.offers.delete(id);
			this.begin(id, peer, close, parent, offer.bytes, offer.attempt);
			return;
		}
		if (this.retryAt.has(id)) return;
		const header = Buffer.concat([randomBytes(32), Buffer.alloc(4)]);
		header.writeUInt32BE(this.feerate(), 32);
		this.begin(id, peer, close, parent, header);
	}

	private feerate(): number {
		return Math.min(
			ASSET_CLOSE_MAX_FEERATE,
			Math.max(
				ASSET_CLOSE_MIN_FEERATE,
				Math.ceil(this.ports.terms().feeratePerKw)
			)
		);
	}

	private parent(id: string): IAssetCloseFunding | undefined {
		return assetCloseFunding(this.store, id);
	}

	private drained(id: string, parent: IAssetCloseFunding): boolean {
		return (
			!parent.updating &&
			!parent.splicing &&
			!parent.htlcs &&
			this.ports.live(id) &&
			!this.ports.busy(id)
		);
	}

	private begin(
		id: string,
		peer: string,
		close: IFinalSimpleCloseState,
		parent: IAssetCloseFunding,
		offered: Buffer,
		claimed?: Buffer
	): void {
		const first = parent.isInitiator;
		const shutdowns = pair(
			first,
			Buffer.from(close.localShutdown!, 'hex'),
			Buffer.from(close.peerShutdown!, 'hex')
		);
		const stateNumber = BigInt(parent.stateNumber);
		const priorDigest = parent.priorDigest
			? Buffer.from(parent.priorDigest, 'hex')
			: undefined;
		const index = Buffer.alloc(4);
		index.writeUInt32BE(parent.funding.fundingOutputIndex);
		const attempt = sha256(
			Buffer.concat([
				Buffer.from('asset-close-attempt/v1\0'),
				Buffer.from(id, 'hex'),
				parent.hash,
				index,
				u64(stateNumber),
				priorDigest ?? Buffer.alloc(32),
				...shutdowns.map((s) => sha256(s)),
				offered.subarray(0, LAYOUT_HEADER)
			])
		);
		const s: ISession = {
			id,
			peer,
			attempt,
			isInitiator: first,
			height: this.ports.height(),
			ctx: {
				...parentState(parent),
				channelId: id,
				peer,
				attempt: Buffer.from(attempt),
				isInitiator: first,
				walletGeneration: 5,
				currentParent: () => {
					if (this.sessions.get(id) !== s) return undefined;
					const now = this.parent(id);
					return now && this.drained(id, now) ? parentState(now) : undefined;
				}
			},
			facts: {
				...channelFacts(parent),
				scripts: [
					decodeShutdownMessage(shutdowns[0]).scriptPubkey,
					decodeShutdownMessage(shutdowns[1]).scriptPubkey
				],
				feeratePerKw: offered.readUInt32BE(32)
			},
			offered,
			proposal: Buffer.alloc(0),
			inbox: new Map(),
			waiting: new Map(),
			receivers: new Map()
		};
		this.sessions.set(id, s);
		void this.negotiate(s, claimed).catch((error): void => {
			if (this.sessions.get(id) === s) this.refuse(s, error);
		});
	}

	/** One layout, from both proposals to the opener's signature. */
	private async negotiate(s: ISession, claimed?: Buffer): Promise<void> {
		const { host } = this;
		const first = s.isInitiator;
		if (claimed && !claimed.equals(s.attempt)) {
			// The refusal answers the attempt the peer named.
			s.attempt = claimed;
			throw new Error('Asset close names another channel state');
		}
		const releasing = this.releases.get(releaseKey(s.id, s.attempt));
		if (releasing) {
			await releasing;
			this.alive(s);
		}
		// Each layout has its own attempt. An agreed one is not negotiated again.
		if (this.agreedTo(s.id, s.attempt))
			throw new Error('Asset close layout was already agreed');
		const mine = Buffer.from(
			await host.proposeClose(s.ctx, assetCloseFacts(s.facts))
		);
		this.alive(s);
		let theirs: Buffer;
		if (first) {
			this.object(s, 'layout', Buffer.concat([s.offered!, mine]));
			theirs = await this.take(s, 'layout');
		} else {
			theirs = s.offered!.subarray(LAYOUT_HEADER);
			this.object(s, 'layout', mine);
		}
		const agreement = await prepareAssetCloseAgreement(
			host,
			s.ctx,
			s.facts,
			pair(first, mine, theirs),
			finalNetworkOf(this.store)
		);
		this.alive(s);
		this.ack(s, 'layout_ack', agreement.agreement);
		if (!(await this.take(s, 'layout_ack')).equals(agreement.agreement))
			throw new Error('Asset close layout acknowledgement differs');
		const consent = await agreement.consent();
		this.alive(s);
		this.consent(s, agreement.agreement, consent);
		const consents = pair(first, consent, await this.take(s, 'consent'));
		const authorization = await agreement.authorize(consents);
		this.alive(s);
		this.object(s, 'authorization', authorization);
		const { transaction, finalDigest } = await agreement.finalize(
			consents,
			pair(first, authorization, await this.take(s, 'authorization'))
		);
		this.alive(s);
		s.retaining = host.retainClose(
			this.receipt(s, finalDigest.toString('hex'), transaction)
		);
		await s.retaining;
		this.alive(s);
		this.agree(s, transaction, finalDigest);
		this.ack(s, 'final_ack', finalDigest);
		if (first) {
			if (!(await this.take(s, 'final_ack')).equals(finalDigest))
				throw new Error('Asset close final acknowledgement differs');
			this.alive(s);
			this.sessions.delete(s.id);
			// The session is over: a fault here is the stored close's, and the
			// next block signs it again or offers another layout.
			try {
				this.offerSignature(s.id, s.peer);
			} catch (error) {
				this.ports.report(s.id, errorText(error));
			}
		} else this.sessions.delete(s.id);
	}

	private receipt(
		s: ISession,
		finalDigest: string,
		transaction: Transaction
	): Parameters<IAssetCloseHost['retainClose']>[0] {
		return {
			channelId: s.id,
			peer: s.peer,
			attempt: Buffer.from(s.attempt),
			finalDigest,
			txid: transaction.getId()
		};
	}

	/**
	 * The close is on disk before this side acknowledges it: the peer may
	 * sign at that acknowledgement, and a restart must still answer it.
	 */
	private agree(s: ISession, tx: Transaction, finalDigest: Buffer): void {
		const before = this.store.loadFinalSimpleClose(s.id)?.asset?.agreed;
		const agreed: IAssetCloseAgreed = {
			attempt: s.attempt.toString('hex'),
			finalDigest: finalDigest.toString('hex'),
			transaction: tx.toHex(),
			stateNumber: String(s.ctx.stateNumber),
			...(s.ctx.priorDigest && {
				priorDigest: s.ctx.priorDigest.toString('hex')
			})
		};
		this.store.assetCloseStep(s.id, this.runtime.root, (close) =>
			close.agree(agreed)
		);
		if (before && before.attempt !== agreed.attempt)
			this.abandon(
				s.id,
				s.peer,
				Buffer.from(before.attempt, 'hex'),
				'Asset close layout was replaced'
			);
	}

	/** The opener's signature, sent once a block until it is answered. */
	private offerSignature(id: string, peer: string): void {
		if (this.signed.has(id)) return;
		const proposal = this.store.assetCloseStep(id, this.runtime.root, (close) =>
			close.offer()
		);
		this.signed.add(id);
		this.sendFinal(id, peer, proposal);
	}

	private sendFinal(id: string, peer: string, bytes: Buffer): void {
		const { attempt, finalDigest } =
			this.store.loadFinalSimpleClose(id)!.asset!.agreed;
		this.sendObject(
			id,
			peer,
			Buffer.from(attempt, 'hex'),
			'final',
			Buffer.concat([Buffer.from(finalDigest, 'hex'), bytes])
		);
	}

	/**
	 * A signature object, read against the stored close alone, so it needs no
	 * live negotiation: the acceptor answers again what it answered before.
	 */
	private final(id: string, peer: string, f: IAssetOpenFrame): void {
		const agreed = this.store.loadFinalSimpleClose(id)?.asset?.agreed;
		if (!agreed || agreed.attempt !== f.attempt.toString('hex'))
			throw new Error('Unmatched asset close signature');
		let receiver = this.finals.get(id);
		if (!receiver) {
			receiver = new AssetOpenObjectReceiver(f.attempt, 'final', 130);
			this.finals.set(id, receiver);
		}
		const bytes = receiver.receive(f);
		if (!bytes) return;
		this.finals.delete(id);
		const digest = bytes.subarray(0, 32),
			signature = bytes.subarray(32);
		if (signature.length === 98) {
			const { reply, transaction } = this.store.assetCloseStep(
				id,
				this.runtime.root,
				(close) => close.answer(digest, signature)
			);
			this.ports.broadcast(transaction);
			this.sendFinal(id, peer, reply);
		} else
			this.ports.broadcast(
				this.store.assetCloseStep(id, this.runtime.root, (close) =>
					close.complete(digest, signature)
				)
			);
	}

	/** A frame of subtype 101 or 102, its channel id in front. Never throws. */
	frame(peer: string, subtype: number, raw: Buffer): void {
		if (raw.length < 32) return;
		const id = raw.subarray(0, 32).toString('hex');
		if (this.ports.knownPeer(id) !== peer) return;
		try {
			if (this.ports.peer(id) !== peer) {
				// The peer finished its reestablish ahead of this side.
				this.keep(id, peer, { subtype, raw });
				return;
			}
			const body = Buffer.from(raw.subarray(32));
			if (subtype === BeignetCustomSubtype.ASSET_CLOSE_CONSENT) {
				const { attempt, digest, signature } = decodeAssetOpenConsent(body);
				const s = this.current(id, attempt);
				if (!s) return;
				if (!s.inbox.get('layout_ack')?.equals(digest))
					throw new Error('Asset close consent names another agreement');
				this.put(s, 'consent', signature);
				return;
			}
			const f = decodeAssetOpenFrame(body);
			if (f.phase === 'final') this.final(id, peer, f);
			else if (f.phase === 'layout_refused') {
				if (this.offers.get(id)?.attempt.equals(f.attempt))
					this.offers.delete(id);
				const s = this.current(id, f.attempt);
				const refusal =
					'Asset close refused by the peer: ' + declineReason(f.bytes);
				if (s) this.fail(s, new Error(refusal));
				else if (this.unanswered(id)?.equals(f.attempt))
					this.ports.report(id, refusal);
			} else if (f.phase === 'layout' && !this.parent(id)?.isInitiator)
				this.offer(id, peer, f);
			else this.negotiated(id, f);
		} catch (error) {
			const s = this.sessions.get(id);
			if (s) this.refuse(s, error);
			else this.ports.report(id, errorText(error));
		}
	}

	/** What the peer's refusal of this side's `shutdown` names, until it answers. */
	private unanswered(id: string): Buffer | undefined {
		const close = this.store.loadFinalSimpleClose(id);
		return close?.localShutdown && !close.peerShutdown
			? shutdownDigest(Buffer.from(close.localShutdown, 'hex'))
			: undefined;
	}

	private current(id: string, attempt: Buffer): ISession | undefined {
		const s = this.sessions.get(id);
		// A frame of a layout this side dropped is answered by its refusal.
		return s?.attempt.equals(attempt) ? s : undefined;
	}

	private negotiated(id: string, f: IAssetOpenFrame): void {
		const s = this.current(id, f.attempt);
		if (!s) return;
		if (f.phase === 'layout_ack' || f.phase === 'final_ack') {
			this.put(s, f.phase, f.digest);
			return;
		}
		if (f.phase !== 'layout' && f.phase !== 'authorization')
			throw new Error('Unexpected asset close frame');
		let receiver = s.receivers.get(f.phase);
		if (!receiver) {
			receiver = new AssetOpenObjectReceiver(
				f.attempt,
				f.phase,
				f.phase === 'layout' ? LAYOUT_LIMIT : ASSET_OPEN_OBJECT_LIMIT
			);
			s.receivers.set(f.phase, receiver);
		}
		const bytes = receiver.receive(f);
		if (bytes) this.put(s, f.phase, bytes);
	}

	/** The opener's layout: it replaces the one this side was working on. */
	private offer(id: string, peer: string, f: IAssetOpenFrame): void {
		let offer = this.offers.get(id);
		if (!offer?.attempt.equals(f.attempt)) {
			offer = {
				peer,
				attempt: Buffer.from(f.attempt),
				receiver: new AssetOpenObjectReceiver(
					f.attempt,
					'layout',
					LAYOUT_LIMIT + LAYOUT_HEADER
				)
			};
			this.offers.set(id, offer);
		}
		const bytes = offer.receiver.receive(f);
		if (!bytes) return;
		if (bytes.length <= LAYOUT_HEADER) {
			this.offers.delete(id);
			throw new Error('Invalid asset close layout');
		}
		offer.bytes = bytes;
		const s = this.sessions.get(id);
		if (s) this.end(s, new Error('Asset close layout was replaced'));
		this.wake(id);
	}

	private put(s: ISession, phase: Phase, value: Buffer): void {
		const held = s.inbox.get(phase);
		if (held) {
			if (!held.equals(value))
				throw new Error('Conflicting asset close ' + phase);
			return;
		}
		s.inbox.set(phase, Buffer.from(value));
		const waiting = s.waiting.get(phase);
		s.waiting.delete(phase);
		waiting?.resolve(Buffer.from(value));
	}

	private take(s: ISession, phase: Phase): Promise<Buffer> {
		this.alive(s);
		const held = s.inbox.get(phase);
		if (held) return Promise.resolve(Buffer.from(held));
		return new Promise((resolve, reject) =>
			s.waiting.set(phase, { resolve, reject })
		);
	}

	private alive(s: ISession): void {
		if (this.sessions.get(s.id) !== s)
			throw new Error('Asset close negotiation ended');
	}

	/** End a negotiation and tell the peer why. */
	private refuse(s: ISession, error: unknown): void {
		if (this.ports.peer(s.id) === s.peer)
			this.sendRefusal(s.id, s.peer, s.attempt, error);
		this.fail(s, error);
	}

	private sendRefusal(
		id: string,
		peer: string,
		attempt: Buffer,
		error: unknown
	): void {
		const reason = refusalReason(errorText(error));
		this.sendFrame(id, peer, {
			phase: 'layout_refused',
			attempt,
			digest: attempt,
			total: reason.length,
			offset: 0,
			bytes: reason
		});
	}

	private fail(s: ISession, error: unknown): void {
		this.retryAt.set(s.id, this.ports.height() + RETRY_BLOCKS);
		this.ports.report(s.id, errorText(error));
		this.end(s, error instanceof Error ? error : new Error(String(error)));
	}

	private end(s: ISession, error: Error): void {
		if (this.sessions.get(s.id) === s) this.sessions.delete(s.id);
		for (const waiting of s.waiting.values()) waiting.reject(error);
		s.waiting.clear();
		this.abandon(s.id, s.peer, s.ctx.attempt, error.message, s.retaining);
	}

	/** Whether the stored close is this attempt's: its signature may still come. */
	private agreedTo(id: string, attempt: Buffer): boolean {
		return (
			this.store.loadFinalSimpleClose(id)?.asset?.agreed.attempt ===
			attempt.toString('hex')
		);
	}

	/**
	 * Release an attempt's proofs, unless the stored close is that attempt's:
	 * the next agreement releases that one. A store that does not read
	 * releases nothing. An attempt is negotiated only once its release is
	 * done, so one under way is enough.
	 */
	private abandon(
		id: string,
		peer: string,
		attempt: Buffer,
		reason: string,
		retaining?: Promise<void>
	): void {
		const key = releaseKey(id, attempt);
		if (this.releases.has(key)) return;
		const report = (error: unknown): void =>
			this.ports.report(id, errorText(error));
		try {
			if (this.agreedTo(id, attempt)) return;
		} catch (error) {
			return report(error);
		}
		const release = async (): Promise<void> => {
			if (retaining) await retaining.catch(() => undefined);
			await this.host.abandonClose(
				{ channelId: id, peer, attempt: Buffer.from(attempt) },
				reason
			);
		};
		this.releases.set(
			key,
			release()
				.catch(report)
				.finally(() => this.releases.delete(key))
		);
	}

	private ack(
		s: ISession,
		phase: 'layout_ack' | 'final_ack',
		digest: Buffer
	): void {
		this.sendFrame(s.id, s.peer, {
			phase,
			attempt: s.attempt,
			digest,
			total: 0,
			offset: 0,
			bytes: Buffer.alloc(0)
		});
	}

	private consent(s: ISession, digest: Buffer, signature: Buffer): void {
		this.ports.send(
			s.peer,
			BEIGNET_CUSTOM_MESSAGE_TYPE,
			encodeCustomMessage(
				BeignetCustomSubtype.ASSET_CLOSE_CONSENT,
				Buffer.concat([
					Buffer.from(s.id, 'hex'),
					encodeAssetOpenConsent({ attempt: s.attempt, digest, signature })
				])
			)
		);
	}

	private object(s: ISession, phase: ObjectPhase, bytes: Buffer): void {
		const limit =
			phase === 'layout'
				? LAYOUT_LIMIT + (s.isInitiator ? LAYOUT_HEADER : 0)
				: ASSET_OPEN_OBJECT_LIMIT;
		if (!bytes.length || bytes.length > limit)
			throw new Error('Invalid asset close object size');
		this.sendObject(s.id, s.peer, s.attempt, phase, bytes);
	}

	private sendObject(
		id: string,
		peer: string,
		attempt: Buffer,
		phase: ObjectPhase,
		bytes: Buffer
	): void {
		const digest = sha256(bytes);
		for (let offset = 0; offset < bytes.length; offset += ASSET_OPEN_CHUNK_SIZE)
			this.sendFrame(id, peer, {
				phase,
				attempt,
				digest,
				total: bytes.length,
				offset,
				bytes: bytes.subarray(offset, offset + ASSET_OPEN_CHUNK_SIZE)
			});
	}

	private sendFrame(id: string, peer: string, f: IAssetOpenFrame): void {
		this.ports.send(
			peer,
			BEIGNET_CUSTOM_MESSAGE_TYPE,
			encodeCustomMessage(
				BeignetCustomSubtype.ASSET_CLOSE,
				Buffer.concat([Buffer.from(id, 'hex'), encodeAssetOpenFrame(f)])
			)
		);
	}
}
