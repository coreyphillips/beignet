import {
	encodeStartBatchMessage,
	decodeStartBatchMessage
} from '../message/splice';
import {
	assetUpdateHistory,
	rememberedAssetUpdate,
	wholeRound,
	type AssetUpdateEndRecord,
	type IAssetUpdatePeerRecord
} from '../storage/asset-update-history';
import { declineReason, encodeBolt1String } from '../message/field-rules';
import { sha256 } from '../crypto/provider';
import { decodeCommitmentSignedMessage } from '../message/channel-commitment';
import {
	ASSET_OPEN_OBJECT_LIMIT,
	ASSET_OPEN_CHUNK_SIZE,
	AssetOpenObjectReceiver,
	type IAssetOpenFrame,
	decodeAssetOpenFrame,
	encodeAssetOpenFrame
} from '../message/asset-open';
import {
	BEIGNET_CUSTOM_MESSAGE_TYPE,
	BeignetCustomSubtype,
	encodeCustomMessage
} from '../message/custom';
import { MessageType as M } from '../message/types';
import {
	AssetUpdateFundingUnavailable,
	AssetUpdateRefused,
	type AssetSpliceUpdateBatch
} from './asset-splice-update-batch';
import { AssetUpdateFundingBusy } from './asset-splice-update-ledger';
import { completeAssetOpeningHost } from './asset-opening-coordinator';
import { completeAssetSpliceHost } from './asset-splice-transport';
import { mostAssetPayments } from '../storage/final-wallet-network';
import type { IAuxiliaryDualFunding } from './asset-opening-provider';
import type { IFinalOpeningRuntime } from './final-opening-runtime';
import { ASSET_CONVERSION_TEXTS } from './asset-conversion-terms';
import {
	encodeAssetUpdateIntent,
	malformedAsAssetUpdateFail,
	readAssetUpdateIntent,
	type AssetUpdateIntentVersion
} from './asset-splice-update-intent';
import type {
	IAssetSpliceUpdateHost,
	AssetUpdateChange
} from './asset-splice-update-provider';
import {
	ASSET_UPDATE_FAIL_BACK,
	ASSET_UPDATE_OUTBOX_TEXTS,
	assetUpdateAdmissionLedger,
	assetUpdateAdmissionRefusal,
	formAssetUpdateRound,
	stalledAssetUpdate,
	type AssetUpdateAdmission,
	type AssetUpdateOutboxChange,
	type IAssetUpdateOutcome,
	type IAssetUpdatePaymentsPort
} from './asset-splice-update-outbox';
import {
	assetUpdateDeliveries,
	assetUpdateOutbox,
	type AssetUpdateCloseCause,
	type IAssetUpdateClosedRecord,
	type IAssetUpdateDeliveredRecord,
	type IAssetUpdateDeliveryStartRecord,
	type IAssetUpdateOutboxRecord,
	type IAssetUpdateRoundDeliveredRecord,
	type IAssetUpdateChainToldRecord
} from '../storage/asset-update-outbox';

type Phase = 'layout' | 'layout_ack' | 'authorization' | 'exit' | 'final';
type Entry = IAssetUpdatePeerRecord;
type Session = {
	id: string;
	peer: string;
	entry: Entry;
	/** The intent's version, for a batch built after a reconnect (#2187 Step 3a, v1.1 SHOULD-6). */
	version: AssetUpdateIntentVersion;
	changes: AssetUpdateChange[];
	ack: boolean;
	batch?: AssetSpliceUpdateBatch;
	sent: Set<string>;
	received: Map<Phase, Buffer>;
	chunks: Map<Phase, AssetOpenObjectReceiver>;
	peerFrames: Buffer[];
	sentBatch?: Buffer[];
	awaitingAdmission?: boolean;
	peerRevocation?: Buffer;
	waitingForFunding?: boolean;
	fundingRetry?: { current: () => boolean };
	retained: boolean;
	completed: boolean;
};
interface Params {
	peer: string;
	originalInitiator: boolean;
	/**
	 * Both live inits carry bit 465 with the build switch on (#2187 Step 3a,
	 * section 1): new rounds are version 2. Read at each start, layout,
	 * refusal, resume and block; absent is false.
	 */
	payments?: boolean;
}
/** What a recorded cooperative close forbids (#2226). */
export interface IAssetUpdateShutdown {
	/** The peer's `shutdown` is on record. */
	peer: boolean;
	/** This side signed the close. */
	signed: boolean;
}
/** The texts of a closing channel (#2226). */
export const ASSET_UPDATE_SHUTDOWN_TEXTS = {
	adds: 'Asset channel is closing: no HTLC is added',
	signed: 'Asset channel close is signed: no update is made'
} as const;
/** The report of a message no stored opening or round takes. */
export const OUTSIDE_STORED_OPENING =
	'Message is outside the stored final opening';
/**
 * What the peer sent before this side read its reestablish: a frame of this
 * transport, a whole `commitment_signed` batch, or a `revoke_and_ack`.
 */
type Early = { frame: Buffer } | { batch: Buffer[] } | { revocation: Buffer };
/** The update host, with the payments declaration and pre-check it may have (#2187 Step 3a, section 2). */
type UpdateHost = IAssetSpliceUpdateHost &
	Partial<
		Pick<
			IAuxiliaryDualFunding,
			'assetSplicePaymentsVersion' | 'checkAssetUpdate'
		>
	>;
const limit = 20;
/** The most messages kept for a channel's reestablish. */
const EARLY_MESSAGES = 160;
const phaseLimit = (phase: Phase) =>
	phase === 'layout'
		? 65536
		: phase === 'authorization'
		? 8192
		: ASSET_OPEN_OBJECT_LIMIT;
const heightBytes = (n: bigint) => {
	const b = Buffer.alloc(8);
	b.writeBigUInt64BE(n);
	return b;
};
/** The longest `layout_refused` reason (#2187 Step 3a, 5.1). */
const REFUSAL_LIMIT = 256;
/**
 * A refusal's text as `layout_refused` carries it (#2187 Step 3a, 5.1 with
 * v1.1 SHOULD-3): under BOLT 1's string rules, else escaped as the
 * conversion's reply escapes its reason, cut at 256 bytes on a code point
 * boundary; never empty.
 */
export function refusalReason(text: string): Buffer {
	let b: Buffer;
	try {
		b = encodeBolt1String(text, 'layout_refused reason');
	} catch {
		b = Buffer.from(declineReason(Buffer.from(text, 'utf8')), 'utf8');
	}
	let n = Math.min(b.length, REFUSAL_LIMIT);
	while (n > 0 && n < b.length && (b[n] & 0xc0) === 0x80) n--;
	return n ? b.subarray(0, n) : Buffer.from('Asset update refused');
}
function attempt(id: string, height: bigint, intent: Buffer) {
	return sha256(
		Buffer.concat([
			Buffer.from('asset-update-peer/v1\0'),
			Buffer.from(id, 'hex'),
			heightBytes(height),
			intent
		])
	);
}
export function hasAssetUpdateHost(h: unknown): h is IAssetSpliceUpdateHost {
	const a = h as Partial<IAssetSpliceUpdateHost> | undefined;
	return (
		!!a &&
		typeof a.signAssetUpdateViews === 'function' &&
		typeof a.signAssetUpdateHtlcs === 'function' &&
		typeof a.verifyAssetUpdateViews === 'function' &&
		typeof a.retainAssetUpdateViews === 'function'
	);
}
/**
 * Advertise routed asset payments only for a host complete for recovery
 * that declares the payments version and judges rounds (#2187 Step 3a,
 * section 1), and retires a dead payout (#2187 Step 6d, section 5: without
 * it a claim whose coin another spend took keeps a dead payout, and its
 * HTLC is lost at its deadline).
 */
export function completeAssetSplicePaymentsHost(host: unknown): boolean {
	const h = host as Partial<IAuxiliaryDualFunding> | undefined;
	return (
		completeAssetSpliceRecoveryHost(host) &&
		h?.assetSplicePaymentsVersion === 1 &&
		typeof h.checkAssetUpdate === 'function' &&
		typeof h.retireHtlcPayout === 'function'
	);
}
/** Advertise the recovery profile only when the wallet can resolve every negotiated output. */
export function completeAssetSpliceRecoveryHost(host: unknown): boolean {
	const provider = host as Partial<IAuxiliaryDualFunding> | undefined;
	return (
		provider?.assetSpliceRecoveryVersion === 1 &&
		typeof provider.recoverHtlc === 'function' &&
		typeof provider.outputRecoveryReceipt === 'function' &&
		typeof provider.restoreOutputReceipt === 'function' &&
		completeAssetOpeningHost(provider as IAuxiliaryDualFunding) &&
		completeAssetSpliceHost(provider) &&
		hasAssetUpdateHost(provider) &&
		typeof (provider as Partial<IAssetSpliceUpdateHost>)
			.retainAssetUpdatePeerViews === 'function'
	);
}
function checkAuthor(
	changes: readonly AssetUpdateChange[],
	local: boolean,
	originalInitiator: boolean
) {
	const author = local ? 'local' : 'peer';
	for (const v of changes) {
		if (
			v.kind === 'fee'
				? local !== originalInitiator
				: v.kind === 'add'
				? v.htlc.offeredBy !== author
				: v.offeredBy === author
		)
			throw Error('Peer cannot authorize another wallet commitment change');
	}
}
/** An add needs more than 24 blocks: the ledger's 18 and 6 for a round (#2187 Step 3b, section 4). */
const ADD_MARGIN = 24;
/** The winner's yield (#2187 Step 3b, section 6). */
const YIELD_MS = 1000;
/** The host refusals that stop a pass of its stream, as the overlay's (#2187 Step 4a, section 5). */
const OUTCOME_REFUSALS = 8;
/** This side's stages of a round at a height, from a history read (#2187 Step 4a, section 6). */
const stagesAt = (
	stages: ReadonlyMap<string, string>,
	height: string
): number =>
	[...stages.keys()].filter((k): boolean => k.startsWith(height + '/')).length;
const errorText = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);
/** The ids of this side's adds among a round's changes. */
function localAdds(changes: readonly AssetUpdateChange[]): bigint[] {
	return changes.flatMap((c): bigint[] =>
		c.kind === 'add' && c.htlc.offeredBy === 'local' ? [c.htlc.id] : []
	);
}

/** Peer-authenticated private control messages precede a standard ordered commitment_signed batch and revoke_and_ack. */
export class AssetSpliceUpdateTransport {
	private sessions = new Map<string, Session>();
	private intents = new Map<
		string,
		{
			peer: string;
			height: bigint;
			attempt: string;
			receiver: AssetOpenObjectReceiver;
		}
	>();
	/** What waits for the peer's reestablish, in arrival order (#2327). */
	private early = new Map<
		string,
		{ peer: string; messages: Early[]; bytes: number }
	>();
	/**
	 * Channels whose resume, or a message kept for it, still waits in the
	 * queue: a BOLT message read now finds its session at its turn (#2327).
	 */
	private resuming = new Map<string, { peer: string }>();
	private batches = new Map<
		string,
		{ id: string; size: number; parts: Buffer[] }
	>();
	private connections = new Map<string, symbol>();
	private queues = new Map<string, { tail: Promise<void>; pending: number }>();
	/**
	 * Heights whose round failed at or after this side's offer (#2187 Step
	 * 3a, 5.5), with this side's stages there when marked: a later stage
	 * there is progress, which clears the mark (#2187 Step 4a, section 6).
	 */
	private stuck = new Map<string, { height: bigint; stages: number }>();
	/** Channels whose dropped intent's replacement waits (#2187 Step 3a, 4.7 and 4.8). */
	private replacing = new Set<string>();
	/** Channels the pump runs for at each block (#2187 Step 3b, section 4). */
	private outboxed = new Set<string>();
	/** Channels with a pump step queued: one step reads everything again. */
	private pumps = new Set<string>();
	/**
	 * Channels with a block's round pass queued and not yet started: one
	 * pass reads both streams again (#2187 Step 4a, section 5).
	 */
	private roundPasses = new Set<string>();
	/**
	 * The last outcome a host stream's pass tried, as `height/index`, when
	 * eight refusals stopped it: the next pass starts behind it (#2187 Step
	 * 4a, section 5).
	 */
	private outcomeTriedLast = new Map<string, string>();
	/** The opener's crossing wins, by height (#2187 Step 3b, section 6). */
	private won = new Map<string, bigint>();
	/** The winner's yield after that height's round (section 6). */
	private yields = new Map<
		string,
		{ peer: string; until: number; timer: ReturnType<typeof setTimeout> }
	>();
	/** Never-offered passes running, against reentry (section 5). */
	private delivering = new Set<string>();
	/** Round passes running, against reentry (#2187 Step 3b, section 8). */
	private passes = new Set<string>();
	/**
	 * The peer HTLCs admit resolved while a round pass runs, by channel: a
	 * later delivery of their adds in that pass is acked with no event
	 * (#2187 Step 4b, section 8: MUST 2 within one pass).
	 */
	private passResolved = new Map<string, Set<bigint>>();
	/** Channels whose last round pass left a delivery or an outcome unacked: each block tries again (section 8). */
	private unacked = new Set<string>();
	/** The refusal last reported for each fail-back, by channel, height and index (section 8 with v1.1 SHOULD-4 (b)). */
	private failBacks = new Map<string, string>();
	/** The height of a round that ended while its pass failed, by channel: the next pass's start when none is written (v1.1 MUST-7). */
	private ended = new Map<string, bigint>();
	/** The last pump report of each channel, with its height (v1.1 NIT-8). */
	private reported = new Map<string, string>();
	/**
	 * #2187 Step 6d (1.2 with v1.1 MUST-1): the head's next height at the
	 * end of each channel's last resume task in this process.
	 */
	private resumed = new Map<string, bigint>();
	/**
	 * The resume tasks of each channel that ended with the peer asking for
	 * this side's last revocation again, in this process (#2187 Step 6d,
	 * diff review MUST-1).
	 */
	private behind = new Map<string, number>();
	constructor(
		private readonly runtime: IFinalOpeningRuntime,
		private readonly host: UpdateHost,
		private readonly channel: (id: string) => Params | undefined,
		private readonly currentHeight: (id: string) => number | undefined,
		private readonly send: (peer: string, type: number, raw: Buffer) => void,
		private readonly afterSettlement: (id: string) => Promise<void>,
		private readonly report: (id: string, error: string) => void,
		private readonly knownPeer: (id: string, peer: string) => boolean = () =>
			false,
		/** A conversion holds the channel against local adds and fee changes (#2151). */
		private readonly held: (id: string) => boolean = () => false,
		/**
		 * Why a conversion refuses every local change, or nothing: an attempt
		 * on disk keeps the channel quiet (#2151 Step 4a), and a conversion
		 * whose funding left the chain after its adoption holds it (#2151
		 * Step 5b, 6.4).
		 */
		private readonly refusal: (id: string) => string | undefined = ():
			| string
			| undefined => undefined,
		/**
		 * The outbox's port to the manager (#2187 Step 3b, section 4). Absent,
		 * nothing is admitted or delivered.
		 */
		private readonly payments?: IAssetUpdatePaymentsPort,
		/**
		 * A cooperative close on record (#2226): this side adds nothing more,
		 * the peer nothing once its `shutdown` is here, and a signed close
		 * ends every round. Fulfils and fails go on until then.
		 */
		private readonly shutting: (
			id: string
		) => IAssetUpdateShutdown | undefined = ():
			| IAssetUpdateShutdown
			| undefined => undefined,
		/**
		 * Every condition of `channel` holds for this peer but the
		 * connection's, which has not yet read the peer's
		 * channel_reestablish (#2327).
		 */
		private readonly reestablishing: (
			id: string,
			peer: string
		) => boolean = () => false
	) {}
	/** A recorded close hands back this side's adds no commitment holds. Never throws. */
	shutdown(id: string): void {
		try {
			if (!this.payments?.enabled(id)) return;
			this.outboxed.add(id);
			this.queuePump(id);
		} catch (error) {
			this.failed(id, error);
		}
	}
	/** Resolves once the channel's queue has run what it held when called. Side-effect free. */
	settled(id: string): Promise<void> {
		const q = this.queues.get(id);
		return q ? q.tail.then(() => undefined) : Promise.resolve();
	}
	private connectionCurrent(id: string, peer: string): () => boolean {
		let token = this.connections.get(peer);
		if (!token) {
			token = Symbol();
			this.connections.set(peer, token);
		}
		return () =>
			this.connections.get(peer) === token && this.channel(id)?.peer === peer;
	}
	private run(id: string, action: () => Promise<void>) {
		const q = this.queues.get(id) ?? { tail: Promise.resolve(), pending: 0 };
		if (q.pending >= 160)
			return Promise.reject(new Error('Too many queued asset update frames'));
		q.pending++;
		this.queues.set(id, q);
		const result = q.tail.then(action);
		q.tail = result
			.catch(() => undefined)
			.finally(() => {
				if (--q.pending === 0 && this.queues.get(id) === q)
					this.queues.delete(id);
			});
		return result;
	}
	private head(id: string) {
		return this.runtime.storage.assetSpliceUpdateHead(id);
	}
	/** The standing record at a height: refused and dropped attempts are skipped (#2187 Step 3a, 3.6). */
	private remembered(id: string, height: bigint) {
		return rememberedAssetUpdate(this.runtime.storage, id, height);
	}
	/** An intent stage of either version at a height, read from the history (#2187 Step 3a, 4.6). */
	private staged(id: string, height: bigint): boolean {
		const stages = assetUpdateHistory(this.runtime.storage, id).stages;
		return stages.has(height + '/intent') || stages.has(height + '/intent-v2');
	}
	/** Any record of an attempt at a height, refused or not (#2187 Step 3a, 5.2). */
	private recorded(id: string, height: bigint, digest: string): boolean {
		return this.runtime.storage
			.readAssetSpliceJournal<Entry>(id)
			.records.some(
				(r): boolean =>
					r.kind === 'asset-update-peer' &&
					r.height === String(height) &&
					r.attempt === digest
			);
	}
	/**
	 * This side's own intent at a height when an `asset-update-dropped` of
	 * it follows it, the last record there (#2187 Step 3a, 4.7 with v1.1
	 * SHOULD-1): the trigger of its replacement, read from the journal.
	 */
	private droppedAt(id: string, height: bigint): Entry | undefined {
		const records = this.runtime.storage
			.readAssetSpliceJournal<Entry | AssetUpdateEndRecord>(id)
			.records.filter(
				(r): boolean =>
					(r.kind === 'asset-update-peer' ||
						r.kind === 'asset-update-dropped') &&
					r.height === String(height)
			);
		let last = -1;
		for (const [i, r] of records.entries())
			if (r.kind === 'asset-update-peer') last = i;
		const entry = records[last] as Entry | undefined;
		return entry?.origin &&
			records
				.slice(last + 1)
				.some(
					(r): boolean =>
						r.kind === 'asset-update-dropped' && r.attempt === entry.attempt
				)
			? entry
			: undefined;
	}
	private session(id: string, p: Params, entry: Entry) {
		const existing = this.sessions.get(id);
		if (existing?.entry.attempt === entry.attempt) return existing;
		const { version, changes } = readAssetUpdateIntent(
			id,
			p.originalInitiator,
			Buffer.from(entry.bytes, 'hex')
		);
		checkAuthor(changes, entry.origin, p.originalInitiator);
		const s: Session = {
			id,
			peer: p.peer,
			entry,
			version,
			changes,
			ack: false,
			sent: new Set(),
			received: new Map(),
			chunks: new Map(),
			peerFrames: [],
			retained: false,
			completed: false
		};
		this.sessions.set(id, s);
		return s;
	}
	/** Why a recorded close refuses a round of this author, if it does. */
	private shutdownRefusal(
		id: string,
		changes: readonly AssetUpdateChange[],
		local: boolean
	): string | undefined {
		const closing = this.shutting(id);
		if (closing?.signed) return ASSET_UPDATE_SHUTDOWN_TEXTS.signed;
		return closing &&
			(local || closing.peer) &&
			changes.some((c): boolean => c.kind === 'add')
			? ASSET_UPDATE_SHUTDOWN_TEXTS.adds
			: undefined;
	}
	private remember(
		id: string,
		p: Params,
		height: bigint,
		origin: boolean,
		bytes: Buffer
	) {
		const digest = attempt(id, height, bytes).toString('hex'),
			existing = this.remembered(id, height);
		const e: Entry = {
			kind: 'asset-update-peer',
			height: String(height),
			attempt: digest,
			origin,
			bytes: bytes.toString('hex')
		};
		const { version, changes } = readAssetUpdateIntent(
			id,
			p.originalInitiator,
			bytes
		);
		checkAuthor(changes, origin, p.originalInitiator);
		let session: Session | null = null;
		const batch = this.runtime.storage.assetSpliceUpdateBatch(
			id,
			this.runtime.root,
			height,
			changes,
			() =>
				!session || this.sessions.get(id) === session
					? this.currentHeight(id)
					: undefined,
			version
		);
		if (existing?.entry.attempt !== digest) {
			const closing = this.shutdownRefusal(id, changes, origin);
			if (closing) throw new AssetUpdateRefused(closing);
			// Crossed unsigned requests are sequenced by the original channel opener. Published offers can only replay.
			// The stage is read directly, since the head also counts a peer's
			// standing version 2 record (#2187 Step 3a, 4.5 and 4.6). The
			// acceptor takes the opener's next layout over the opener's own
			// unstaged version 2 record, which the opener dropped (4.7).
			if (
				existing &&
				(this.staged(id, height) ||
					(existing.entry.origin === p.originalInitiator &&
						!(!p.originalInitiator && !origin && existing.version === 2)))
			)
				throw Error('Another asset update has priority at this height');
			// Under mainnet's rules no commitment holds more payments than the
			// wallet's coins can claim, not even until this side has failed them:
			// the peer can publish it once it is revoked. A peer under the same
			// rules never offers so many.
			const most = mostAssetPayments(this.runtime.storage);
			if (
				!origin &&
				batch.peerHtlcs > most &&
				changes.some((c): boolean => c.kind === 'add')
			)
				throw new AssetUpdateRefused(
					`The round would leave ${batch.peerHtlcs} asset HTLCs of its sender open, and this wallet takes ${most} at most`
				);
			// The host judges each new attempt before its record (#2187 Step 3a, section 2).
			batch.check(this.host);
			this.runtime.storage.appendAssetSpliceEvent(
				id,
				this.runtime.storage.readAssetSpliceJournal(id),
				e
			);
		}
		session = this.session(
			id,
			p,
			existing?.entry.attempt === digest ? existing.entry : e
		);
		session.batch ??= batch;
		session.awaitingAdmission = false;
		return session;
	}
	private emit(s: Session, k: string, type: number, wire: Buffer) {
		if (this.sessions.get(s.id) !== s || s.sent.has(k)) return;
		this.send(s.peer, type, wire);
		s.sent.add(k);
	}
	private object(s: Session, phase: Phase, bytes: Buffer) {
		if (s.sent.has(phase)) return;
		const ack = phase === 'layout_ack',
			digest = ack ? bytes : sha256(bytes),
			total = ack ? 0 : bytes.length;
		if (total > phaseLimit(phase) || !bytes.length)
			throw Error('Invalid asset update object size');
		const header = Buffer.concat([
			Buffer.from(s.id, 'hex'),
			heightBytes(BigInt(s.entry.height))
		]);
		for (
			let offset = 0;
			offset < Math.max(total, 1);
			offset += ASSET_OPEN_CHUNK_SIZE
		) {
			const frame = encodeAssetOpenFrame({
				phase,
				attempt: Buffer.from(s.entry.attempt, 'hex'),
				digest,
				total,
				offset,
				bytes: ack
					? Buffer.alloc(0)
					: bytes.subarray(offset, offset + ASSET_OPEN_CHUNK_SIZE)
			});
			this.emit(
				s,
				phase + '/' + offset,
				BEIGNET_CUSTOM_MESSAGE_TYPE,
				encodeCustomMessage(
					BeignetCustomSubtype.ASSET_UPDATE,
					Buffer.concat([header, frame])
				)
			);
		}
		s.sent.add(phase);
	}
	async start(id: string, changes: readonly AssetUpdateChange[]) {
		const p = this.ready(id);
		// With the payments pair the payment layer owns every HTLC and its
		// ids, and a fee round is version 2 (#2187 Step 3a, 4.1). On a channel
		// of the profile the outbox is the only author of this side's adds
		// and resolutions, pair or not (#2187 Step 3b, v1.1 MUST-3).
		if (
			(p.payments || !!this.payments?.enabled(id)) &&
			changes.some((c): boolean => c.kind !== 'fee')
		)
			throw Error(
				'Asset update starts take fee changes only with the payments pair'
			);
		await this.begin(id, p, changes, p.payments ? 2 : 1);
	}
	/**
	 * A round of the payment layer (#2187 Step 3a, 4.1): with the payments
	 * pair version 2 and any change; without it version 1, with no add, and
	 * each malformed fail as its 34-byte fail. Internal: tests call it now
	 * and the outbox will.
	 */
	async startPaymentRound(
		id: string,
		changes: readonly AssetUpdateChange[]
	): Promise<void> {
		const p = this.ready(id);
		if (!p.payments && changes.some((c): boolean => c.kind === 'add'))
			throw Error('Asset HTLC adds need the payments pair with the peer');
		await this.begin(id, p, ...this.versioned(p, changes));
	}
	/** A local start's channel and funding (#2187 Step 3a, 4.1). */
	private ready(id: string): Params {
		const p = this.channel(id);
		if (!p)
			throw Error('Asset update requires an established enrolled channel');
		// A conversion's quiet window keeps its own text while the funding
		// waits for its confirmation (#2151 Step 5a, 4.1), as its hold does
		// (#2151 Step 5b, 6.4).
		if (!this.currentHeight(id))
			throw Error(
				this.refusal(id) ?? 'Asset update is waiting for verified live funding'
			);
		return p;
	}
	/** The version the pair gives, and a malformed fail without it as its 34-byte fail (#2187 Step 3a, 4.1). */
	private versioned(
		p: Params,
		changes: readonly AssetUpdateChange[]
	): [readonly AssetUpdateChange[], AssetUpdateIntentVersion] {
		return p.payments
			? [changes, 2]
			: [
					changes.map(
						(c): AssetUpdateChange =>
							c.kind === 'malformed' ? malformedAsAssetUpdateFail(c) : c
					),
					1
			  ];
	}
	private async begin(
		id: string,
		p: Params,
		changes: readonly AssetUpdateChange[],
		version: AssetUpdateIntentVersion
	): Promise<void> {
		checkAuthor(changes, true, p.originalInitiator);
		const raw = encodeAssetUpdateIntent(
			id,
			p.originalInitiator,
			changes,
			version
		);
		const current = this.connectionCurrent(id, p.peer);
		await this.run(
			id,
			(): Promise<void> => this.local(id, p, raw, changes, current)
		);
	}
	/** A local round's admission in the channel's queue (#2187 Step 3a, 4.1). */
	private async local(
		id: string,
		p: Params,
		raw: Buffer,
		changes: readonly AssetUpdateChange[],
		current: () => boolean
	): Promise<void> {
		const refused = this.refusal(id);
		if (refused) throw Error(refused);
		if (
			this.held(id) &&
			changes.some((c): boolean => c.kind === 'add' || c.kind === 'fee')
		)
			throw Error(ASSET_CONVERSION_TEXTS.held);
		if (!current())
			throw Error('Asset update channel disconnected before admission');
		const h = this.head(id);
		// The opener forms over the acceptor's stalled record (#2187 Step 3b,
		// v1.1 MUST-5).
		if (h.inProgress && !this.stalledPeer(id, p, h.nextNumber))
			throw Error('Another asset update is awaiting settlement');
		const s = this.remember(id, p, h.nextNumber, true, raw);
		// #2187 Step 6a (v1.1 SHOULD-4): the pump's block step reads this
		// side's record until it stages, so a stalled one is dropped
		// whatever the outbox holds.
		try {
			if (s.version === 2 && this.payments?.enabled(id)) this.outboxed.add(id);
		} catch {
			// A predicate that throws leaves the channel to its next trigger.
		}
		await this.drive(s, p);
	}
	/**
	 * The replacement of this side's dropped version 2 intent at the head's
	 * next height (#2187 Step 3a, 4.7 with v1.1 SHOULD-1): its fulfils,
	 * fails and fee, else a fee round at the committed feerate, formed as
	 * `startPaymentRound` would. Read from the journal, so a restart still
	 * forms it; a head past that height ends it. Runs in the queue.
	 */
	private async replace(
		id: string,
		p: Params,
		current: () => boolean
	): Promise<void> {
		const head = this.head(id);
		const dropped = this.droppedAt(id, head.nextNumber);
		if (!dropped) {
			this.replacing.delete(id);
			return;
		}
		this.replacing.add(id);
		const kept = readAssetUpdateIntent(
			id,
			p.originalInitiator,
			Buffer.from(dropped.bytes, 'hex')
		).changes.filter((c): boolean => c.kind !== 'add');
		const feeratePerKw =
			head.committed?.feerate ??
			this.runtime.storage.loadFinalOpeningSession(id)!.terms
				.commitmentFeeratePerKw;
		if (!this.currentHeight(id))
			throw Error(
				this.refusal(id) ?? 'Asset update is waiting for verified live funding'
			);
		const [changes, version] = this.versioned(
			p,
			kept.length ? kept : [{ kind: 'fee', feeratePerKw }]
		);
		const raw = encodeAssetUpdateIntent(
			id,
			p.originalInitiator,
			changes,
			version
		);
		await this.local(id, p, raw, changes, current);
		this.replacing.delete(id);
	}
	private sendCommitments(s: Session, wires: Buffer[]) {
		this.emit(
			s,
			'start-batch',
			M.START_BATCH,
			encodeStartBatchMessage({
				channelId: Buffer.from(s.id, 'hex'),
				batchSize: wires.length,
				messageType: M.COMMITMENT_SIGNED
			})
		);
		for (const [i, wire] of wires.entries())
			this.emit(s, 'commit/' + i, M.COMMITMENT_SIGNED, wire);
	}
	/**
	 * A channel of the profile has its live funding verified: a restored
	 * channel's (#2187 Step 7, 7c, 1.5 with v1.1 MUST-1), or an asset
	 * splice's again, at its gate's reopening or at the end of a chain
	 * check that proved it (#2324). What waited for that funding goes now,
	 * not at the next block: a round waiting for it, a dropped intent's
	 * replacement, and the outbox's pump. Never throws.
	 */
	fundingVerified(id: string): void {
		try {
			this.fundingObserved(
				id,
				(): boolean => this.currentHeight(id) !== undefined
			);
			// The replacement step is block()'s own for one channel.
			const p = this.replacing.has(id) ? this.channel(id) : undefined;
			if (p) {
				const current = this.connectionCurrent(id, p.peer);
				void this.run(id, async (): Promise<void> => {
					if (current() && this.replacing.has(id))
						await this.replace(id, p, current);
				}).catch((e): void => this.failed(id, e));
			}
			if (this.outboxed.has(id)) this.queuePump(id);
		} catch (error) {
			this.failed(id, error);
		}
	}
	/** A current chain observation can wake an admitted round without another peer frame. */
	fundingObserved(id: string, current: () => boolean): void {
		const s = this.sessions.get(id);
		if (
			!s ||
			s.completed ||
			(!s.waitingForFunding && !this.queues.has(id)) ||
			!current()
		)
			return;
		if (s.fundingRetry) {
			s.fundingRetry.current = current;
			return;
		}
		const retry = { current };
		s.fundingRetry = retry;
		void this.run(id, async () => {
			s.fundingRetry = undefined;
			const p = this.channel(id);
			if (s.waitingForFunding && p?.peer === s.peer && retry.current())
				await this.drive(s, p);
		}).catch((error) => {
			if (s.fundingRetry === retry) s.fundingRetry = undefined;
			this.failed(id, error);
		});
	}
	/**
	 * A peer layout this side does not take now (#2187 Step 3a, 5.2), at the
	 * intake or at a deferred admission (v1.1 MUST-1). A passing reason keeps
	 * it: an expired funding sample, and with the payments pair a busy
	 * funding. Otherwise it throws, after answering a lasting refusal with
	 * `layout_refused` when the peer reads one (the pair, or a version 2
	 * layout) and this side recorded and staged nothing of it there.
	 */
	private declined(
		id: string,
		p: Params,
		height: bigint,
		digest: Buffer,
		version: AssetUpdateIntentVersion | undefined,
		error: unknown,
		lasting: boolean
	): void {
		if (
			error instanceof AssetUpdateFundingUnavailable ||
			(p.payments && error instanceof AssetUpdateFundingBusy)
		)
			return;
		const identity = digest.toString('hex');
		if (
			(lasting || error instanceof AssetUpdateRefused) &&
			(p.payments || version === 2) &&
			!this.recorded(id, height, identity) &&
			!this.staged(id, height)
		) {
			// Sent with no session, in object()'s framing (v1.1 NIT-3).
			const reason = refusalReason((error as Error).message);
			this.send(
				p.peer,
				BEIGNET_CUSTOM_MESSAGE_TYPE,
				encodeCustomMessage(
					BeignetCustomSubtype.ASSET_UPDATE,
					Buffer.concat([
						Buffer.from(id, 'hex'),
						heightBytes(height),
						encodeAssetOpenFrame({
							phase: 'layout_refused',
							attempt: digest,
							digest,
							total: reason.length,
							offset: 0,
							bytes: reason
						})
					])
				)
			);
			if (this.sessions.get(id)?.entry.attempt === identity)
				this.sessions.delete(id);
		}
		throw error;
	}
	/**
	 * The origin's reading of a peer's `layout_refused` (#2187 Step 3a, 5.3):
	 * taken for this side's own standing record of that attempt, version 2
	 * or with the pair, before its acknowledgement and any stage. Returns
	 * the report.
	 */
	private refused(
		id: string,
		p: Params,
		height: bigint,
		f: IAssetOpenFrame
	): string {
		const digest = f.attempt.toString('hex');
		// The frame matches its definition first, as the ack's reader does
		// (#2187 Step 3b, section 7, NOTE-3): a refusal now closes adds.
		if (!f.digest.equals(f.attempt)) return 'Unmatched asset update refusal';
		const e = this.remembered(id, height);
		if (
			!e?.entry.origin ||
			e.entry.attempt !== digest ||
			(!p.payments && e.version !== 2)
		)
			return 'Unmatched asset update refusal';
		const s = this.sessions.get(id);
		if ((s?.entry.attempt === digest && s.ack) || this.staged(id, height))
			return 'Asset update refusal after its acknowledgement';
		this.runtime.storage.appendAssetSpliceEvent(
			id,
			this.runtime.storage.readAssetSpliceJournal(id),
			{
				kind: 'asset-update-refused',
				height: String(height),
				attempt: digest,
				reason: f.bytes.toString('hex')
			} satisfies AssetUpdateEndRecord
		);
		if (s?.entry.attempt === digest) this.sessions.delete(id);
		// The refused round's adds close, with every later one; its
		// resolutions go next at the freed height. A refusal for another
		// HTLC's window only waits (#2187 Step 3b, section 5 with v1.1
		// SHOULD-2), and the next trigger forms again.
		if (
			this.payments?.enabled(id) &&
			!f.bytes.equals(Buffer.from(ASSET_UPDATE_OUTBOX_TEXTS.window)) &&
			!this.closedSince(id, e.entry, e.changes)
		)
			this.closeAdds(id, e.changes, 'refused');
		return 'Asset update refused by the peer: ' + declineReason(f.bytes);
	}
	/**
	 * A failed step is reported; one at or after this side's offer marks its
	 * height as stuck (#2187 Step 3a, 5.5).
	 */
	private failed(id: string, error: unknown): void {
		const s = this.sessions.get(id);
		try {
			const stages = s && assetUpdateHistory(this.runtime.storage, id).stages;
			if (stages && stages.has(s.entry.height + '/offer'))
				this.stuck.set(id, {
					height: BigInt(s.entry.height),
					stages: stagesAt(stages, s.entry.height)
				});
		} catch {
			// An unreadable history marks nothing, and the step's own error is
			// still reported once: this runs inside every step's catch, so a
			// throw here would be an unhandled rejection (#2187 Step 3a, 5.2
			// and 5.5).
		}
		this.report(id, String(error));
	}
	/**
	 * The height whose round failed at or after this side's offer, until the
	 * head passes it (#2187 Step 3a, 5.5) or the round writes another stage
	 * of this side there (#2187 Step 4a, section 6). In memory: unset after a
	 * restart until the replay fails again. A read that throws keeps the
	 * mark (v1.1 NIT-7).
	 */
	roundStuck(id: string): bigint | undefined {
		const mark = this.stuck.get(id);
		if (mark === undefined) return undefined;
		try {
			if (
				this.head(id).nextNumber > mark.height ||
				stagesAt(
					assetUpdateHistory(this.runtime.storage, id).stages,
					String(mark.height)
				) > mark.stages
			) {
				this.stuck.delete(id);
				return undefined;
			}
		} catch {
			// Unread, the round may still be stuck.
		}
		return mark.height;
	}
	/**
	 * Whether the channel takes an add now (#2187 Step 4a, v1.1 SHOULD-2):
	 * the pair on the connection, and no conversion refusal or hold.
	 */
	takesAdds(id: string): boolean {
		return (
			!!this.channel(id)?.payments &&
			this.refusal(id) === undefined &&
			!this.held(id) &&
			!this.shutting(id)
		);
	}
	private async drive(s: Session, p: Params): Promise<void> {
		if (
			this.sessions.get(s.id) !== s ||
			s.completed ||
			this.channel(s.id)?.peer !== s.peer
		)
			return;
		// The bar (#2187 Step 3b, section 5): no stage of a round that carries
		// an add closed as never offered.
		if (this.barred(s)) {
			this.sessions.delete(s.id);
			this.report(s.id, String(Error(ASSET_UPDATE_OUTBOX_TEXTS.barred)));
			return;
		}
		s.waitingForFunding = !this.currentHeight(s.id);
		if (s.waitingForFunding) return;
		try {
			if (s.awaitingAdmission) {
				const height = BigInt(s.entry.height);
				const head = this.head(s.id);
				if (
					height !== head.nextNumber &&
					height !== head.inProgress?.stateNumber
				)
					throw Error('Invalid deferred asset update height');
				try {
					this.remember(
						s.id,
						p,
						height,
						false,
						Buffer.from(s.entry.bytes, 'hex')
					);
				} catch (error) {
					// Classified as at the intake (#2187 Step 3a, v1.1 MUST-1).
					this.declined(
						s.id,
						p,
						height,
						Buffer.from(s.entry.attempt, 'hex'),
						s.version,
						error,
						false
					);
					// Kept: a busy funding waits for the next block.
					if (error instanceof AssetUpdateFundingUnavailable)
						s.waitingForFunding = true;
					return;
				}
			}
			if (!s.retained) await this.advance(s, p);
			if (!s.retained || this.sessions.get(s.id) !== s) return;
			const batch = this.batchOf(s);
			this.emit(s, 'revocation', M.REVOKE_AND_ACK, batch.revocation());
			if (s.peerRevocation) {
				try {
					batch.receiveRevocation(s.peerRevocation);
				} catch (error) {
					if (!(error instanceof AssetUpdateFundingUnavailable))
						s.peerRevocation = undefined;
					throw error;
				}
				s.completed = true;
				// Irrevocable here: its deliveries first, from this round's
				// height when the channel has no start (#2187 Step 3b, section
				// 8 with v1.1 MUST-7).
				this.deliverRounds(s.id, BigInt(s.entry.height));
				await this.afterSettlement(s.id);
				this.roundEnded(s.id, s.peer, BigInt(s.entry.height));
				this.closeRounds(s.id);
			}
		} catch (error) {
			if (!(error instanceof AssetUpdateFundingUnavailable)) throw error;
			s.waitingForFunding = true;
		}
	}
	/** The rounds that both sides gave up leave what can still be needed of them. A round does not fail over it: the next one tries again. */
	private closeRounds(id: string): void {
		try {
			this.runtime.storage.settleAssetUpdates(id);
		} catch (error) {
			this.report(id, `Settled asset rounds stay whole: ${errorText(error)}`);
		}
	}
	private batchOf(s: Session): NonNullable<Session['batch']> {
		return (s.batch ??= this.runtime.storage.assetSpliceUpdateBatch(
			s.id,
			this.runtime.root,
			BigInt(s.entry.height),
			s.changes,
			() =>
				this.sessions.get(s.id) === s ? this.currentHeight(s.id) : undefined,
			s.version
		));
	}
	private async advance(s: Session, p: Params): Promise<void> {
		if (s.entry.origin)
			this.object(s, 'layout', Buffer.from(s.entry.bytes, 'hex'));
		else this.object(s, 'layout_ack', Buffer.from(s.entry.attempt, 'hex'));
		if (s.entry.origin && !s.ack) return;
		// A version 2 receiver stages nothing until the origin's offer
		// arrives, so an origin with no stage knows its peer has none
		// (#2187 Step 3a, 4.4).
		if (!s.entry.origin && s.version === 2 && !s.received.get('authorization'))
			return;
		const b = this.batchOf(s);
		this.object(s, 'authorization', b.offer());
		const peerOffer = s.received.get('authorization');
		if (!peerOffer) return;
		b.acceptOffer(peerOffer);
		const own = await b.signAssetShares(this.host);
		if (this.sessions.get(s.id) !== s) return;
		this.object(s, 'exit', own);
		const peer = s.received.get('exit');
		if (!peer) return;
		const ordered = (local: Buffer, remote: Buffer) =>
			p.originalInitiator
				? ([local, remote] as const)
				: ([remote, local] as const);
		const joint = ordered(own, peer);
		const signature = await b.signAssetHtlcs(this.host, joint);
		if (this.sessions.get(s.id) !== s) return;
		this.object(s, 'final', signature);
		const peerChild = s.received.get('final');
		if (!peerChild) return;
		if (!s.sentBatch) {
			await b.verifyAssetShares(
				this.host,
				joint,
				ordered(signature, peerChild)
			);
			if (this.sessions.get(s.id) !== s) return;
			s.sentBatch = b.commitments();
		}
		this.sendCommitments(s, s.sentBatch);
		if (s.peerFrames.length !== s.sentBatch.length) return;
		try {
			await b.acceptCommitments(this.host, s.peerFrames);
		} catch (error) {
			if (!(error instanceof AssetUpdateFundingUnavailable)) s.peerFrames = [];
			throw error;
		}
		s.retained = true;
	}
	private replaySettled(
		id: string,
		p: Params,
		height: bigint,
		frame: IAssetOpenFrame
	): boolean {
		const digest = frame.attempt;
		const head = this.head(id);
		// The stage, not a peer's standing record (#2187 Step 3a, 4.5).
		if (this.staged(id, head.nextNumber) || head.nextNumber !== height + 1n)
			return false;
		const entry = this.remembered(id, height)?.entry;
		if (!entry || entry.attempt !== digest.toString('hex')) return false;
		const history = assetUpdateHistory(this.runtime.storage, id),
			state = wholeRound(history.states.get(height));
		const stage = (name: string) => history.stages.get(height + '/' + name);
		const revoke = stage('local-revoke');
		if (!state || !revoke || !stage('peer-revoke')) return false;
		const live = this.sessions.get(id);
		if (live && BigInt(live.entry.height) > height) {
			// A completed peer proof can be delayed past our next layout. Only a
			// replay of the preceding negotiation can signal a missing revocation.
			const layout = Buffer.from(entry.bytes, 'hex');
			const request = entry.origin
				? frame.phase === 'layout_ack' && frame.digest.equals(digest)
				: frame.phase === 'layout' &&
				  frame.total === layout.length &&
				  frame.digest.equals(sha256(layout)) &&
				  frame.bytes.equals(
						layout.subarray(frame.offset, frame.offset + frame.bytes.length)
				  );
			if (request && !live.sent.has('previous-revocation')) {
				this.emit(
					live,
					'previous-revocation',
					M.REVOKE_AND_ACK,
					Buffer.from(revoke, 'hex')
				);
				if (live.entry.origin && !live.ack) {
					for (const key of live.sent)
						if (key === 'layout' || key.startsWith('layout/'))
							live.sent.delete(key);
					this.object(live, 'layout', Buffer.from(live.entry.bytes, 'hex'));
				}
			}
			return true;
		}
		const s = this.session(id, p, entry);
		if (s.sent.has('history')) return true;
		if (entry.origin) this.object(s, 'layout', Buffer.from(entry.bytes, 'hex'));
		else this.object(s, 'layout_ack', digest);
		for (const [field, name] of [
			['authorization', 'offer'],
			['exit', 'local-shares'],
			['final', 'local-htlcs']
		] as const) {
			const raw = stage(name);
			if (!raw) throw Error('Incomplete historic asset commitment exchange');
			this.object(s, field, Buffer.from(raw, 'hex'));
		}
		this.sendCommitments(
			s,
			state.localCommitments.map((wire) => Buffer.from(wire, 'hex'))
		);
		this.emit(s, 'revocation', M.REVOKE_AND_ACK, Buffer.from(revoke, 'hex'));
		s.completed = true;
		s.sent.add('history');
		return true;
	}

	/** Kept for the peer's reestablish behind what came before it, or reported when the store is full. */
	private keep(id: string, peer: string, message: Early, bytes: number): void {
		const early = this.early.get(id) ?? { peer, messages: [], bytes: 0 };
		if (
			early.peer !== peer ||
			early.messages.length >= EARLY_MESSAGES ||
			early.bytes + bytes > ASSET_OPEN_OBJECT_LIMIT
		) {
			this.report(id, 'Too many asset update frames before reestablishment');
			return;
		}
		early.messages.push(message);
		early.bytes += bytes;
		this.early.set(id, early);
	}

	/**
	 * The session a peer's BOLT message is for, read at the message's turn in
	 * the queue. It is the one there when the message came; while the resume
	 * waits there is none yet, and it is the one the resume, or a frame ahead
	 * of the message, opened on the same connection. With no round to open,
	 * the message is reported as the dispatch reports it (#2327), also for a
	 * batch begun in that wait and ended after it.
	 */
	private sessionFor(id: string, peer: string): () => Session | undefined {
		const s = this.sessions.get(id);
		if (s) return () => (this.sessions.get(id) === s ? s : undefined);
		const waiting = this.resuming.has(id),
			current = this.connectionCurrent(id, peer);
		return () => {
			if (!current()) return undefined;
			const opened = waiting ? this.sessions.get(id) : undefined;
			if (!opened) this.report(id, OUTSIDE_STORED_OPENING);
			return opened;
		};
	}

	custom(peer: string, raw: Buffer) {
		if (raw.length < 114) return;
		const id = raw.subarray(0, 32).toString('hex'),
			p = this.channel(id);
		if (p?.peer !== peer) {
			// Authenticated Noise peers can send immediately after their own reestablish finishes.
			if (!p && this.knownPeer(id, peer))
				this.keep(id, peer, { frame: Buffer.from(raw) }, raw.length);
			return;
		}
		const height = raw.readBigUInt64BE(32),
			f = decodeAssetOpenFrame(raw.subarray(40)),
			current = this.connectionCurrent(id, peer);
		void this.run(id, async () => {
			if (!current()) return;
			// Before a settled replay and the phase check (#2187 Step 3a, v1.1 NIT-3).
			if (f.phase === 'layout_refused') {
				this.report(id, String(Error(this.refused(id, p, height, f))));
				return;
			}
			if (this.replaySettled(id, p, height, f)) return;
			if (
				f.phase !== 'layout' &&
				f.phase !== 'layout_ack' &&
				f.phase !== 'authorization' &&
				f.phase !== 'exit' &&
				f.phase !== 'final'
			)
				throw Error('Unknown splice update phase');
			let s = this.sessions.get(id);
			if (f.phase === 'layout') {
				if (f.total > 65533)
					throw Error('Asset update intent exceeds its wire limit');
				const identity = f.attempt.toString('hex');
				let assembled = this.intents.get(id);
				if (!assembled) {
					assembled = {
						peer,
						height,
						attempt: identity,
						receiver: new AssetOpenObjectReceiver(f.attempt, 'layout', 65533)
					};
					this.intents.set(id, assembled);
				}
				if (assembled.height !== height || assembled.attempt !== identity)
					throw Error('Overlapping asset update intents');
				let intent: Buffer | undefined;
				try {
					intent = assembled.receiver.receive(f);
				} catch (err) {
					this.intents.delete(id);
					throw err;
				}
				if (!intent) return;
				this.intents.delete(id);
				if (!attempt(id, height, intent).equals(f.attempt))
					throw Error('Unmatched asset update digest');
				const head = this.head(id),
					known = this.remembered(id, height);
				if (
					height !== head.nextNumber &&
					height !== head.inProgress?.stateNumber
				) {
					if (known?.entry.attempt === f.attempt.toString('hex')) return;
					// A reconnected peer may have received our revocation before we
					// received theirs. Its next layout follows the missing revoke again.
					if (
						head.inProgress &&
						height === head.nextNumber + 1n &&
						assetUpdateHistory(this.runtime.storage, id).states.has(
							head.nextNumber
						)
					)
						return;
					throw Error('Invalid asset update height');
				}
				let version: AssetUpdateIntentVersion | undefined,
					lasting = true;
				try {
					const read = readAssetUpdateIntent(id, p.originalInitiator, intent);
					version = read.version;
					checkAuthor(read.changes, false, p.originalInitiator);
					// A version 2 intent needs the pair, unless it replays the
					// standing record (#2187 Step 3a, 4.2).
					if (version === 2 && !p.payments && known?.entry.attempt !== identity)
						throw Error(
							'Asset update intent version 2 needs the payments pair'
						);
					// The conversion's refusal, only where a refusal is answered
					// (#2187 Step 3a, 5.2 with v1.1 SHOULD-2).
					const refused =
						p.payments || version === 2 ? this.refusal(id) : undefined;
					if (refused) throw Error(refused);
					lasting = false;
					// The opener's own record stands here for another attempt:
					// it wins this crossing, and yields the next height (#2187
					// Step 3b, section 6).
					if (
						p.originalInitiator &&
						known?.entry.origin &&
						known.entry.attempt !== identity &&
						this.payments?.enabled(id)
					)
						this.won.set(id, height);
					s = this.remember(id, p, height, false, Buffer.from(intent));
					// A peer layout at the next height ends the yield.
					this.endYield(id);
				} catch (error) {
					this.declined(id, p, height, f.attempt, version, error, lasting);
					if (s && !s.completed && s.entry.attempt !== identity)
						throw Error('Overlapping asset update intents');
					// Keep at most one authenticated layout in memory. Recheck its
					// height and complete wallet admission before writing or replying.
					s = this.session(id, p, {
						kind: 'asset-update-peer',
						height: String(height),
						attempt: identity,
						origin: false,
						bytes: intent.toString('hex')
					});
					s.awaitingAdmission = true;
					s.waitingForFunding = true;
					return;
				}
				// With the pair, a layout it remembers and has not staged is
				// acked again: its ack may have been lost (#2187 Step 3a, 4.4
				// with v1.1 MUST-1).
				if (
					p.payments &&
					known?.entry.attempt === identity &&
					!this.staged(id, height)
				) {
					s.sent.delete('layout_ack');
					s.sent.delete('layout_ack/0');
				}
			}
			if (
				!s ||
				s.entry.height !== String(height) ||
				s.entry.attempt !== f.attempt.toString('hex')
			)
				return;
			if (s.awaitingAdmission && f.phase !== 'layout')
				throw Error('Asset update is awaiting verified funding admission');
			if (f.phase === 'layout_ack') {
				if (!s.entry.origin || !f.digest.equals(f.attempt))
					throw Error('Unmatched asset update acknowledgement');
				s.ack = true;
			} else if (f.phase !== 'layout') {
				const previous = s.received.get(f.phase);
				if (previous) {
					if (
						f.total !== previous.length ||
						!f.digest.equals(sha256(previous)) ||
						!previous
							.subarray(f.offset, f.offset + f.bytes.length)
							.equals(f.bytes)
					)
						throw Error('Changed asset update proof replay');
				} else {
					let chunks = s.chunks.get(f.phase);
					if (!chunks) {
						chunks = new AssetOpenObjectReceiver(
							f.attempt,
							f.phase,
							phaseLimit(f.phase)
						);
						s.chunks.set(f.phase, chunks);
					}
					const full = chunks.receive(f);
					if (!full) return;
					s.chunks.delete(f.phase);
					s.received.set(f.phase, full);
				}
			}
			await this.drive(s, p);
		}).catch((e): void => this.failed(id, e));
	}
	/** Called for every peer frame, before channel routing can hide an interleaved message. */
	collect(peer: string, type: number, raw: Buffer): boolean {
		const active = this.batches.get(peer);
		if (active) {
			const id = active.id;
			if (
				type !== M.COMMITMENT_SIGNED ||
				raw.length < 32 ||
				raw.subarray(0, 32).toString('hex') !== id
			) {
				this.batches.delete(peer);
				this.report(id, 'Unexpected message inside asset commitment batch');
				return true;
			}
			active.parts.push(Buffer.from(raw));
			if (active.parts.length === active.size) {
				this.batches.delete(peer);
				// Begun before the peer's reestablish is read, it may end after.
				if (this.reestablishing(id, peer))
					this.keep(
						id,
						peer,
						{ batch: active.parts },
						active.parts.reduce((n, wire): number => n + wire.length, 0)
					);
				else this.takeBatch(peer, id, active.parts);
			}
			return true;
		}
		if (type !== M.START_BATCH || raw.length < 32) return false;
		const id = raw.subarray(0, 32).toString('hex');
		if (
			this.channel(id)?.peer === peer
				? !this.sessions.has(id) && !this.resuming.has(id)
				: !this.reestablishing(id, peer)
		)
			return false;
		try {
			const m = decodeStartBatchMessage(raw);
			if (
				m.messageType !== M.COMMITMENT_SIGNED ||
				m.batchSize < 1 ||
				m.batchSize > limit
			)
				throw Error('Invalid asset commitment batch header');
			this.batches.set(peer, { id, size: m.batchSize, parts: [] });
		} catch (err) {
			this.report(id, String(err));
		}
		return true;
	}
	/** A peer's whole commitment batch, taken at its turn in the queue. */
	private takeBatch(peer: string, id: string, parts: Buffer[]): void {
		const session = this.sessionFor(id, peer);
		void this.run(id, async () => {
			const s = session();
			if (!s || s.completed) return;
			const previousHeight = BigInt(s.entry.height) - 1n;
			const previous =
				previousHeight > 0n &&
				wholeRound(
					assetUpdateHistory(this.runtime.storage, id).states.get(
						previousHeight
					)
				)?.peerCommitments;
			if (
				previous &&
				previous.length === parts.length &&
				previous.every((wire, i) => wire === parts[i].toString('hex'))
			)
				return;
			if (!s.batch || parts.length !== s.batch.fundingCount)
				throw Error(
					'Asset commitment batch does not cover the elected funding set'
				);
			if (
				s.peerFrames.length &&
				!s.peerFrames.every((wire, i) => wire.equals(parts[i]))
			)
				throw Error('Conflicting asset commitment batch replay');
			s.peerFrames = parts;
			const p = this.channel(id);
			if (p?.peer === peer) await this.drive(s, p);
		}).catch((err): void => this.failed(id, err));
	}
	/** A peer's `revoke_and_ack`, taken at its turn in the queue. */
	private takeRevocation(p: Params, id: string, msg: Buffer): void {
		const session = this.sessionFor(id, p.peer);
		void this.run(id, async () => {
			const s = session();
			if (!s) return;
			const history = assetUpdateHistory(this.runtime.storage, id);
			const height = BigInt(s.entry.height);
			// A round secured before this connection has no batch yet. A peer
			// that has gone on to its next round sends nothing else of it.
			const secured = history.states.has(height);
			if (!s.batch && !secured) return;
			if (
				history.stages.get(height - 1n + '/peer-revoke') === msg.toString('hex')
			)
				return;
			if (secured) s.retained = true;
			if (
				!s.retained &&
				!(
					s.waitingForFunding &&
					s.sentBatch &&
					s.peerFrames.length === s.sentBatch.length
				)
			)
				throw Error('Asset update revocation preceded the complete peer batch');
			if (s.peerRevocation && !s.peerRevocation.equals(msg))
				throw Error('Conflicting asset update revocation replay');
			s.peerRevocation = msg;
			await this.drive(s, p);
		}).catch((e): void => this.failed(id, e));
	}
	handle(peer: string, type: number, raw: Buffer) {
		if (this.collect(peer, type, raw)) return true;
		if (
			(type !== M.COMMITMENT_SIGNED && type !== M.REVOKE_AND_ACK) ||
			raw.length < 32
		)
			return false;
		const id = raw.subarray(0, 32).toString('hex');
		if (type === M.REVOKE_AND_ACK) {
			if (this.reestablishing(id, peer)) {
				this.keep(id, peer, { revocation: Buffer.from(raw) }, raw.length);
				return true;
			}
			const p = this.channel(id);
			if (
				p?.peer !== peer ||
				(!this.sessions.has(id) && !this.resuming.has(id))
			)
				return false;
			this.takeRevocation(p, id, Buffer.from(raw));
			return true;
		}
		const s = this.sessions.get(id);
		if (!s || this.channel(id)?.peer !== peer) return false;
		// A reconnect also replays prior opening and splice signatures. Only update members carry the wallet's HTLC record.
		if (
			!decodeCommitmentSignedMessage(raw, {
				customRecords: true
			}).customRecords?.has(65537n)
		)
			return false;
		if (s.completed) {
			const prior = wholeRound(
				assetUpdateHistory(this.runtime.storage, id).states.get(
					BigInt(s.entry.height)
				)
			);
			// A subsequent interactive splice also tags its HTLC signatures. It has its own funding txid.
			return prior?.peerCommitments.includes(raw.toString('hex')) === true;
		}
		void this.run(id, async () => {
			if (this.sessions.get(id) === s && s.batch && !s.completed)
				throw Error(
					'Asset commitment signature arrived outside its declared batch'
				);
		}).catch((e): void => this.failed(id, e));
		return true;
	}
	disconnected(peer: string) {
		for (const [id, y] of this.yields) if (y.peer === peer) this.endYield(id);
		this.connections.delete(peer);
		this.batches.delete(peer);
		for (const [id, intent] of this.intents)
			if (intent.peer === peer) this.intents.delete(id);
		for (const [id, p] of this.early)
			if (p.peer === peer) this.early.delete(id);
		for (const [id, r] of this.resuming)
			if (r.peer === peer) this.resuming.delete(id);
		for (const [id, s] of this.sessions)
			if (s.peer === peer) {
				this.sessions.delete(id);
				this.intents.delete(id);
			}
	}
	/**
	 * `peerCurrent` is whether the peer's reestablish showed it holds this
	 * side's last revocation. A resume with no reestablish behind it, as when
	 * the funding's depth returns, leaves it undefined.
	 */
	resume(peer: string, id: string, peerCurrent?: boolean) {
		const p = this.channel(id);
		if (p?.peer !== peer) return;
		const current = this.connectionCurrent(id, peer);
		const resuming = { peer };
		this.resuming.set(id, resuming);
		void this.run(id, async () => {
			// What irrevocable rounds owe goes first, whatever the connection
			// (#2187 Step 3b, section 8).
			this.deliverRounds(id);
			if (!current()) return;
			const head = this.head(id),
				height = head.inProgress?.stateNumber ?? head.nextNumber,
				e = this.remembered(id, height),
				// #2187 Step 7 (section 4): the head at the task's start.
				startNext = head.nextNumber;
			// The opener drops its own unacknowledged version 2 intent when
			// the pair is not negotiated: with no stage here, the peer staged
			// nothing of it (#2187 Step 3a, 4.4 and 4.7).
			if (
				e &&
				p.originalInitiator &&
				e.entry.origin &&
				e.version === 2 &&
				!p.payments &&
				!this.staged(id, height)
			) {
				this.runtime.storage.appendAssetSpliceEvent(
					id,
					this.runtime.storage.readAssetSpliceJournal(id),
					{
						kind: 'asset-update-dropped',
						height: e.entry.height,
						attempt: e.entry.attempt
					} satisfies AssetUpdateEndRecord
				);
				// Its adds close; its fulfils and fails go in the replacement
				// (#2187 Step 3b, section 5).
				if (this.payments?.enabled(id))
					this.closeAdds(id, e.changes, 'dropped');
				this.report(
					id,
					String(
						Error(
							'Asset update version 2 intent dropped: the payments pair is not negotiated'
						)
					)
				);
			} else if (e) await this.drive(this.session(id, p, e.entry), p);
			if (!current()) return;
			await this.replace(id, p, current).catch((error): void =>
				this.failed(id, error)
			);
			if (!current()) return;
			// After the replay and the replacement (#2187 Step 3b, section 4).
			if (this.payments?.enabled(id)) {
				this.outboxed.add(id);
				this.queuePump(id);
				// #2187 Step 6d (1.2 with v1.1 MUST-1): the replay ran on this
				// connection, so a missing revocation went again; the drained
				// stop clears its reconnect at this height. Only on a channel
				// of the profile, the stop's, so no other channel reads more. A
				// read that throws records nothing, so the stop holds.
				// #2187 Step 6d (diff review MUST-1): only when the peer's
				// reestablish showed it holds this side's last revocation; one
				// that asked for it again gets it through its own replay, which
				// this side cannot see end.
				// #2187 Step 7 (section 4, NOTE-R1): a head that moved during the
				// task names a round this replay did not cover, so nothing is
				// recorded; an older entry names an older height and never clears
				// the stop, and the next resume records.
				// With no reestablish behind this resume the peer can still lack
				// that revocation, so the record stays as it was (#2347).
				try {
					const at = this.head(id).nextNumber;
					if (peerCurrent) {
						if (at === startNext) this.resumed.set(id, at);
					} else if (peerCurrent === false) {
						this.resumed.delete(id);
						this.behind.set(id, (this.behind.get(id) ?? 0) + 1);
					}
				} catch {
					// The next resume records it.
				}
			}
		}).catch((e): void => this.failed(id, e));
		// What came before the reestablish is queued here, in the turn that
		// reads the reestablish, so arrival order is the queue's order: behind
		// the resume above, which opens the session a replayed round needs,
		// and ahead of whatever the connection reads from now on. The resume
		// never waits for the peer, so nothing it needs is behind it (#2327).
		const early = this.early.get(id);
		if (early?.peer === peer) {
			this.early.delete(id);
			for (const message of early.messages)
				try {
					if ('frame' in message) this.custom(peer, message.frame);
					else if ('batch' in message) this.takeBatch(peer, id, message.batch);
					else this.takeRevocation(p, id, message.revocation);
				} catch (error) {
					// One that does not decode is reported, and the next is taken.
					this.failed(id, error);
				}
		}
		void this.settled(id).then((): void => {
			if (this.resuming.get(id) === resuming) this.resuming.delete(id);
		});
	}
	/**
	 * The head's next height when the channel's last resume task ended, in
	 * this process (#2187 Step 6d, 1.2 with v1.1 MUST-1), on a reconnect
	 * whose peer held this side's last revocation (diff review MUST-1): the
	 * drained stop's reconnect is clear once it equals the next height with
	 * no round in progress.
	 */
	resumedAt(id: string): bigint | undefined {
		return this.resumed.get(id);
	}
	/**
	 * How many resume tasks of the channel ended with the peer behind
	 * (#2187 Step 6d, diff review MUST-1).
	 */
	resumedBehind(id: string): number {
		return this.behind.get(id) ?? 0;
	}
	/**
	 * Each block (#2187 Step 3a, 4.8 with v1.1 MUST-1): with the payments
	 * pair, an origin's layout with no ack goes again and a kept peer layout
	 * is admitted again; a dropped intent's replacement is tried again.
	 */
	block(): void {
		// Only a session that waits, or a waiting replacement, takes a step,
		// so a channel without the pair runs as before.
		const waits = (s: Session | undefined): boolean =>
			!!s &&
			!s.completed &&
			((s.entry.origin && !s.ack) || !!s.awaitingAdmission);
		for (const id of new Set([...this.sessions.keys(), ...this.replacing])) {
			// The manager calls this before every channel's block work, so one
			// channel whose callback throws is reported and the others go on
			// (#2187 Step 3a, 4.8).
			try {
				if (!this.replacing.has(id) && !waits(this.sessions.get(id))) continue;
				const p = this.channel(id);
				// A channel gone from the manager leaves the replacements; its
				// reestablish reads the trigger again (#2187 Step 3b, section
				// 7, NOTE-7).
				if (!p) {
					this.replacing.delete(id);
					continue;
				}
				if (!(this.replacing.has(id) || p.payments)) continue;
				const current = this.connectionCurrent(id, p.peer);
				void this.run(id, async (): Promise<void> => {
					if (!current()) return;
					const s = this.sessions.get(id);
					if (p.payments && s?.peer === p.peer && waits(s)) {
						if (s.entry.origin) {
							// object() returns on the bare phase key and emit() on
							// each phase/offset key (v1.1 MUST-1).
							for (const key of s.sent)
								if (key === 'layout' || key.startsWith('layout/'))
									s.sent.delete(key);
							this.object(s, 'layout', Buffer.from(s.entry.bytes, 'hex'));
						} else await this.drive(s, p);
					}
					if (this.replacing.has(id)) await this.replace(id, p, current);
				}).catch((e): void => this.failed(id, e));
			} catch (error) {
				this.failed(id, error);
			}
		}
		// The outbox's closes run whatever the connection, and its rounds
		// form when they can (#2187 Step 3b, section 4 with v1.1 MUST-1).
		// A round delivery or an outcome left unacked goes again: the host's
		// retries (section 8).
		for (const id of this.outboxed) {
			try {
				// One pass queued per channel, until it starts: it reads both
				// streams again (#2187 Step 4a, section 5).
				if (this.unacked.has(id) && !this.roundPasses.has(id)) {
					this.roundPasses.add(id);
					void this.run(id, async (): Promise<void> => {
						this.roundPasses.delete(id);
						this.deliverRounds(id);
					}).catch((e): void => {
						this.roundPasses.delete(id);
						this.failed(id, e);
					});
				}
				this.queuePump(id);
			} catch (error) {
				this.failed(id, error);
			}
		}
	}
	/**
	 * Admit one change of this side to the outbox (#2187 Step 3b, section 2
	 * with v1.1 NIT-1, SHOULD-3 and MUST-6): checked, then written as one
	 * `asset-update-outbox` record, and ok only once that write has
	 * committed. A refusal writes nothing. The pump then forms its round.
	 */
	admit(
		id: string,
		change: AssetUpdateOutboxChange,
		expectedHtlcId?: bigint
	): AssetUpdateAdmission {
		const port = this.payments;
		const store = this.runtime.storage;
		let bytes: string;
		try {
			// Inside the try: a predicate that throws answers a refusal, with
			// nothing written (#2187 Step 4a, v1.1 MUST-2).
			if (!port?.enabled(id))
				return { ok: false, error: ASSET_UPDATE_OUTBOX_TEXTS.pair };
			const outbox = assetUpdateOutbox(store, id);
			const refused = assetUpdateAdmissionRefusal(
				store,
				id,
				outbox,
				change,
				expectedHtlcId,
				{
					paired: !!this.channel(id)?.payments,
					refusal: this.refusal(id) ?? this.shutdownRefusal(id, [change], true),
					held: this.held(id),
					tip: port.tip(),
					maxHtlcs: port.maxHtlcs(),
					outcomes: (): number =>
						assetUpdateDeliveries(store, id, outbox).outcomes.length
				}
			);
			if (refused === 'known') return this.resolvedInPass(id, change);
			if (refused) return { ok: false, error: refused };
			const initiator = store.loadFinalOpening(id)!.isInitiator;
			checkAuthor([change], true, initiator);
			assetUpdateAdmissionLedger(store, id, outbox, change);
			bytes = encodeAssetUpdateIntent(id, initiator, [change], 2).toString(
				'hex'
			);
		} catch (error) {
			return { ok: false, error: errorText(error) };
		}
		const record: IAssetUpdateOutboxRecord = {
			kind: 'asset-update-outbox',
			bytes
		};
		try {
			store.appendAssetSpliceEvent(
				id,
				store.readAssetSpliceJournal(id),
				record
			);
		} catch (error) {
			// The device may have committed before the wallet's insert threw: the
			// next read copies its entry (v1.1 MUST-6). Refused only when a read
			// shows the record absent.
			let last: { kind?: string; bytes?: string } | undefined = record;
			try {
				last = store
					.readAssetSpliceJournal<{ kind?: string; bytes?: string }>(id)
					.records.at(-1);
			} catch {
				// Unread, the record may exist; a link without one is dropped at
				// the next block (the note's restart row 1).
			}
			if (last?.kind !== record.kind || last.bytes !== bytes)
				return { ok: false, error: errorText(error) };
		}
		this.outboxed.add(id);
		this.queuePump(id);
		return this.resolvedInPass(id, change);
	}
	/**
	 * An admission answered ok: a resolution of a peer HTLC is noted for
	 * the round pass running on the channel, if any (#2187 Step 4b, section
	 * 8).
	 */
	private resolvedInPass(
		id: string,
		change: AssetUpdateOutboxChange
	): AssetUpdateAdmission {
		if (change.kind !== 'add' && change.offeredBy === 'peer')
			this.passResolved.get(id)?.add(change.id);
		return { ok: true };
	}
	/**
	 * The start pass of a channel of the profile (#2187 Step 3b, section 8
	 * and v1.1 SHOULD-1): the rounds' deliveries, then the pump's closes and
	 * their deliveries, in the channel's queue, whatever the connection. The
	 * channel then runs at each block.
	 */
	deliver(id: string): void {
		if (!this.payments?.enabled(id)) return;
		this.outboxed.add(id);
		void this.run(id, async (): Promise<void> => {
			this.deliverRounds(id);
			this.closes(id);
		}).catch((e): void => this.failed(id, e));
	}
	/**
	 * Queue one pump step (#2187 Step 3b, section 4): none for a channel off
	 * the profile, which leaves the block's set before any read (v1.1
	 * SHOULD-6). A step queued already reads everything again.
	 */
	private queuePump(id: string): void {
		let enabled: boolean;
		try {
			enabled = !!this.payments?.enabled(id);
		} catch (error) {
			// A trigger never throws: admit's change is written by now, and the
			// yield's timer has no caller. The channel stays outboxed, so the
			// next block tries again (#2187 Step 3b, section 4). No step ran,
			// so no round is marked stuck.
			this.report(id, String(error));
			return;
		}
		if (!enabled) {
			this.outboxed.delete(id);
			return;
		}
		if (this.pumps.has(id)) return;
		this.pumps.add(id);
		void this.run(id, async (): Promise<void> => {
			this.pumps.delete(id);
			await this.pump(id);
		}).catch((e): void => {
			this.pumps.delete(id);
			this.failed(id, e);
		});
	}
	/** One pump step (#2187 Step 3b, section 4 as renumbered by v1.1 MUST-1). */
	private async pump(id: string): Promise<void> {
		if (!this.payments?.enabled(id)) {
			this.outboxed.delete(id);
			return;
		}
		// 1. The closes, whatever the connection or the funding.
		if (this.closes(id)) return;
		// 2. Connected, with its funding verified.
		const p = this.channel(id);
		if (!p || !this.currentHeight(id)) return;
		const current = this.connectionCurrent(id, p.peer);
		const store = this.runtime.storage;
		for (;;) {
			const outbox = assetUpdateOutbox(store, id);
			if (!outbox.outbox) return;
			const height = outbox.head.nextNumber;
			// 3. No round over a standing record of either origin or version
			// (3a's carried item 9), nor before 3a's replacement, which its own
			// triggers form.
			if (
				this.droppedAt(id, height) ||
				this.waits(id, p, height, !!outbox.head.inProgress)
			)
				return;
			// 4. The winner's yield.
			const y = this.yields.get(id);
			if (y && Date.now() < y.until) return;
			// 5 to 7. The candidates, the bounds and the longest prefix. A busy
			// funding passes, as at step 8.
			let formed: ReturnType<typeof formAssetUpdateRound>;
			try {
				formed = formAssetUpdateRound(store, id, outbox, {
					payments: !!p.payments,
					held: this.held(id) || !!this.shutting(id),
					block: this.currentHeight(id)!,
					initiator: p.originalInitiator
				});
			} catch (error) {
				if (!this.passing(id, error)) this.reportOnce(id, height, error);
				return;
			}
			if (!formed) return;
			if (formed.kind === 'close') {
				this.close(id, formed.from, formed.cause);
				continue;
			}
			// 8. The round, as startPaymentRound forms one. The own host's
			// refusal closes its adds (v1.1 NIT-3); a passing throw leaves
			// everything pending for the next trigger (v1.1 NIT-8).
			try {
				await this.local(
					id,
					p,
					encodeAssetUpdateIntent(
						id,
						p.originalInitiator,
						formed.changes,
						formed.version
					),
					formed.changes,
					current
				);
			} catch (error) {
				const refused = error instanceof AssetUpdateRefused;
				if (refused) this.closeAdds(id, formed.changes, 'host');
				if (refused || !this.passing(id, error))
					this.reportOnce(id, height, error);
			}
			return;
		}
	}
	/**
	 * The pump's step 1 (#2187 Step 3b, section 4 with v1.1 MUST-1 and
	 * MUST-5), whatever the connection or the funding. An exit closes every
	 * pending add outside a round this side signed for the peer, and ends
	 * the step. This side's own stalled version 2 record closes its adds, and
	 * the opener drops it for 3a's replacement. With no add closed so, the
	 * lowest whose expiry reaches the tip plus 24 closes, or the lowest of
	 * all once the channel is closing (#2226), unless a record standing
	 * at the next height carries it. Unacked deliveries then go again. True
	 * when the step ends here: an exit, or nothing pending or unacked.
	 */
	private closes(id: string): boolean {
		const store = this.runtime.storage;
		const outbox = assetUpdateOutbox(store, id);
		const head = outbox.head,
			height = head.nextNumber;
		const opening = store.loadFinalDaemonOpening(id);
		// An observed close ends every round as an exit does (#2187 Step 6a,
		// diff review MUST-1).
		const exiting =
			!!opening?.exitToBroadcast || !!this.payments?.closing?.(id);
		// This side's unstaged record keeps the channel (#2187 Step 6a, v1.1
		// SHOULD-4), unless an exit ends every round.
		if (
			!outbox.outbox &&
			!outbox.undelivered.length &&
			!this.unacked.has(id) &&
			(exiting || !this.ownUnstaged(id, height))
		) {
			this.outboxed.delete(id);
			return true;
		}
		if (exiting) {
			// The round at the next height may be on a commitment the peer holds
			// once this side signed it; the chain resolves its adds (Step 6).
			const signed =
				head.inProgress &&
				assetUpdateHistory(store, id).stages.has(height + '/local-commits')
					? localAdds(head.inProgress.changes)
					: [];
			const first = outbox.adds.find(
				(e): boolean => !signed.includes(e.change.htlc.id)
			);
			if (first) this.close(id, first.change.htlc.id, 'exit');
			else this.deliverCloses(id, outbox.undelivered);
			return true;
		}
		const standing = this.remembered(id, height);
		const own = standing?.entry.origin ? standing : undefined;
		const stalled = !!own && this.stalled(id, height, own);
		// A record of this side whose adds a close already names carries
		// none of the pending ones: the acceptor's stalled record stands
		// until its next round, and the ids it names may since carry new
		// adds, which close only by their own causes.
		const closed = !!own && this.closedSince(id, own.entry, own.changes);
		// A pending add's round past its margin can never be staged; no stage
		// here means none at the peer (3a 4.4). Its adds and every later one
		// are the pending tail, so nothing is left to expire. A round that
		// carries no add closes none: one that waits behind it expires below
		// (#2404).
		if (stalled && !closed) this.closeAdds(id, own!.changes, 'expiry');
		if (stalled && opening?.candidate.isInitiator) {
			store.appendAssetSpliceEvent(id, store.readAssetSpliceJournal(id), {
				kind: 'asset-update-dropped',
				height: own!.entry.height,
				attempt: own!.entry.attempt
			} satisfies AssetUpdateEndRecord);
			this.replacing.add(id);
		}
		if (stalled && !closed && localAdds(own!.changes).length) return false;
		const carried = own && !closed ? localAdds(own.changes) : [];
		const tip = this.payments!.tip();
		const closing = !!this.shutting(id);
		const expiring = outbox.adds.find(
			(e): boolean =>
				(closing || e.change.htlc.cltvExpiry <= tip + ADD_MARGIN) &&
				!carried.includes(e.change.htlc.id)
		);
		if (expiring)
			this.close(id, expiring.change.htlc.id, closing ? 'exit' : 'expiry');
		else this.deliverCloses(id, outbox.undelivered);
		return false;
	}
	/**
	 * The pump's step 3 (#2187 Step 3b, section 4 with v1.1 MUST-5): a round
	 * in progress or a standing record holds the height. A stalled version 2
	 * record is passed over by its acceptor origin, and by the opener as its
	 * receiver, whose next round then replaces it on both sides.
	 */
	private waits(
		id: string,
		p: Params,
		height: bigint,
		inProgress: boolean
	): boolean {
		const standing = this.remembered(id, height);
		if (!standing) return inProgress;
		return !(
			standing.entry.origin !== p.originalInitiator &&
			this.stalled(id, height, standing)
		);
	}
	/**
	 * A version 2 record with no stage on this side and an add within the
	 * ledger's window of the tip, which can never be staged (#2187 Step 3b,
	 * v1.1 MUST-5).
	 */
	private stalled(
		id: string,
		height: bigint,
		standing: {
			version: AssetUpdateIntentVersion;
			changes: AssetUpdateChange[];
		}
	): boolean {
		return (
			standing.version === 2 &&
			!this.staged(id, height) &&
			stalledAssetUpdate(
				standing.changes,
				this.payments!.tip(),
				// Any committed HTLC the record keeps (#2187 Step 6a, v1.1 SHOULD-4).
				this.head(id).committed?.htlcs
			)
		);
	}
	/** This side's version 2 record at a height, with no stage here (#2187 Step 6a, v1.1 SHOULD-4). */
	private ownUnstaged(id: string, height: bigint): boolean {
		const own = this.remembered(id, height);
		return !!own?.entry.origin && own.version === 2 && !this.staged(id, height);
	}
	/** The opener's own start passes over the acceptor's stalled record (#2187 Step 3b, v1.1 MUST-5). */
	private stalledPeer(id: string, p: Params, height: bigint): boolean {
		if (!p.originalInitiator || !this.payments?.enabled(id)) return false;
		const standing = this.remembered(id, height);
		return (
			!!standing && !standing.entry.origin && this.stalled(id, height, standing)
		);
	}
	/** Close the lowest of these changes' local adds and every later pending add (#2187 Step 3b, section 5). */
	private closeAdds(
		id: string,
		changes: readonly AssetUpdateChange[],
		cause: AssetUpdateCloseCause
	): void {
		const ids = localAdds(changes);
		if (ids.length)
			this.close(
				id,
				ids.reduce((a, b): bigint => (b < a ? b : a)),
				cause
			);
	}
	/**
	 * The never-offered close (#2187 Step 3b, section 5): one record names
	 * every pending add from `from` up, ascending, and each is delivered in
	 * the same step.
	 */
	private close(id: string, from: bigint, cause: AssetUpdateCloseCause): void {
		const store = this.runtime.storage;
		const outbox = assetUpdateOutbox(store, id);
		const ids = outbox.adds
			.map((e): bigint => e.change.htlc.id)
			.filter((k): boolean => k >= from);
		if (ids.length) {
			const record: IAssetUpdateClosedRecord = {
				kind: 'asset-update-closed',
				serial: outbox.closes.length + 1,
				ids: ids.map(String),
				cause,
				height: String(outbox.head.nextNumber)
			};
			store.appendAssetSpliceEvent(
				id,
				store.readAssetSpliceJournal(id),
				record
			);
		}
		this.deliverCloses(id);
	}
	/**
	 * The never-offered deliveries not yet acked, in order (#2187 Step 3b,
	 * section 5 with v1.1 SHOULD-4 (a)): each acked once its consumer
	 * returns, with the head read just before. A throw stops the pass and is
	 * reported; the pass runs again at the next trigger.
	 */
	private deliverCloses(
		id: string,
		list?: readonly { serial: number; index: number; htlcId: bigint }[]
	): void {
		const port = this.payments;
		if (!port || this.delivering.has(id)) return;
		this.delivering.add(id);
		try {
			const store = this.runtime.storage;
			for (const d of list ?? assetUpdateOutbox(store, id).undelivered) {
				try {
					port.deliver(id, { kind: 'never-offered', htlcId: d.htlcId });
				} catch (error) {
					this.report(
						id,
						String(
							Error(ASSET_UPDATE_OUTBOX_TEXTS.neverOffered + errorText(error))
						)
					);
					return;
				}
				const ack: IAssetUpdateDeliveredRecord = {
					kind: 'asset-update-delivered',
					closed: d.serial,
					index: d.index
				};
				store.appendAssetSpliceEvent(id, store.readAssetSpliceJournal(id), ack);
			}
		} finally {
			this.delivering.delete(id);
		}
	}
	/**
	 * The rounds' deliveries (#2187 Step 3b, section 8), in the channel's
	 * queue: at a round's end, at the start pass, at each reestablish and at
	 * each block while something is left. Never throws: the node's start and
	 * each round's end call it, so a fault is reported and the channel's
	 * next block tries again.
	 */
	private deliverRounds(id: string, roundEnd?: bigint): void {
		const port = this.payments;
		if (!port || this.passes.has(id)) return;
		this.passes.add(id);
		// A round this process completed is this build's even when its own
		// pass failed before the start was written (v1.1 MUST-7).
		const end = this.ended.get(id) ?? roundEnd;
		this.passResolved.set(id, new Set());
		try {
			const left = port.enabled(id) && this.roundDeliveries(id, port, end);
			this.ended.delete(id);
			if (!left) {
				this.unacked.delete(id);
				return;
			}
		} catch (error) {
			if (end !== undefined) this.ended.set(id, end);
			this.report(id, String(error));
		} finally {
			this.passes.delete(id);
			this.passResolved.delete(id);
		}
		this.unacked.add(id);
		this.outboxed.add(id);
	}
	/**
	 * One round pass (#2187 Step 3b, section 8 with v1.1 MUST-7, SHOULD-4,
	 * SHOULD-7 and NIT-6), from one read of the two streams. True when a
	 * delivery or an outcome is left unacked.
	 */
	private roundDeliveries(
		id: string,
		port: IAssetUpdatePaymentsPort,
		roundEnd?: bigint
	): boolean {
		const store = this.runtime.storage;
		const append = (
			e:
				| IAssetUpdateDeliveryStartRecord
				| IAssetUpdateRoundDeliveredRecord
				| IAssetUpdateChainToldRecord
		): void => {
			// Each write reads the head just before it: a consumer may have
			// written meanwhile (v1.1 SHOULD-4 (a)).
			store.appendAssetSpliceEvent(id, store.readAssetSpliceJournal(id), e);
		};
		let owed = assetUpdateDeliveries(store, id);
		// 1. The starts. Rounds below are never delivered; at a round's end it
		// is that round's height, since every round a running process
		// completes is this build's (v1.1 MUST-7). The host's stream starts
		// only with a host that takes outcomes (v1.1 NIT-6).
		const height = String(roundEnd ?? owed.outbox.head.nextNumber);
		const pay = owed.start === undefined;
		const tell = !!port.outcome && owed.outcomeStart === undefined;
		if (pay) append({ kind: 'asset-update-delivery-start', height });
		if (tell)
			append({
				kind: 'asset-update-delivery-start',
				height,
				stream: 'outcomes'
			});
		if (pay || tell) owed = assetUpdateDeliveries(store, id);
		const ack = (h: bigint, index: number, stream?: 'outcomes'): void =>
			append({
				kind: 'asset-update-delivered',
				height: String(h),
				index,
				...(stream && { stream })
			});
		let left = false;
		// 2. The payment stream, in order: a consumer's throw stops this
		// stream only, and it is delivered again at the next pass.
		const resolved = this.passResolved.get(id);
		for (const p of owed.payments) {
			// MUST 2 within one pass (#2187 Step 4b, section 8): an add a
			// consumer of this pass resolved is acked with no event, as the
			// walk skips one resolved before the pass.
			if (
				p.kind === 'deliver' &&
				p.delivery.kind === 'forwarded' &&
				resolved?.has(p.delivery.htlcId)
			) {
				ack(p.height, p.index);
				continue;
			}
			if (p.kind === 'deliver')
				try {
					port.deliver(id, p.delivery);
				} catch (error) {
					this.report(
						id,
						String(Error(ASSET_UPDATE_OUTBOX_TEXTS.delivery + errorText(error)))
					);
					left = true;
					break;
				}
			else if (p.kind === 'fail-back' && !this.failedBack(id, p)) {
				left = true;
				continue;
			}
			ack(p.height, p.index);
		}
		// The host stream: a throw is reported once a pass and the pass goes
		// on, so a host never holds the payment layer back. A host that no
		// longer takes outcomes has each acked at once. Eight refusals stop
		// the pass, and the next starts behind the last outcome it tried and
		// goes round, as the overlay's (#2187 Step 4a, section 5).
		// #2187 Step 6b (section 6 with v1.1 SHOULD-5): the chain ends follow
		// the round outcomes, keyed chain/<offeredBy>/<htlcId> in the
		// rotation, each acked by its own record.
		const outcomes = [
			...owed.outcomes.map(
				(o): { key: string; outcome: IAssetUpdateOutcome; ack(): void } => ({
					key: o.height + '/' + o.index,
					outcome: o.outcome,
					ack: (): void => ack(o.height, o.index, 'outcomes')
				})
			),
			...owed.chainEnds.map(
				(e): { key: string; outcome: IAssetUpdateOutcome; ack(): void } => ({
					key: 'chain/' + e.offeredBy + '/' + e.htlcId,
					outcome: e.outcome,
					ack: (): void =>
						append({
							kind: 'asset-update-chain-told',
							offeredBy: e.offeredBy,
							htlcId: e.htlcId
						})
				})
			)
		];
		const last = this.outcomeTriedLast.get(id);
		const first =
			last === undefined
				? 0
				: outcomes.findIndex((o): boolean => o.key === last) + 1;
		this.outcomeTriedLast.delete(id);
		let refused = 0;
		for (let tried = 0; tried < outcomes.length; tried++) {
			const o = outcomes[(first + tried) % outcomes.length];
			try {
				port.outcome?.(id, o.outcome);
			} catch (error) {
				if (refused++ === 0)
					this.report(
						id,
						String(Error(ASSET_UPDATE_OUTBOX_TEXTS.outcome + errorText(error)))
					);
				left = true;
				if (refused >= OUTCOME_REFUSALS) {
					if (tried + 1 < outcomes.length) this.outcomeTriedLast.set(id, o.key);
					break;
				}
				continue;
			}
			o.ack();
		}
		return left;
	}
	/**
	 * A peer's version 1 add, failed back through admit (#2187 Step 3b,
	 * section 8 with v1.1 SHOULD-4 (b) and MUST-6): done once admit answers
	 * ok (written, or already resolved) or T4 (the chain resolves it). Any
	 * other refusal is reported once and tried again at the next pass.
	 */
	private failedBack(
		id: string,
		p: { height: bigint; index: number; htlcId: bigint }
	): boolean {
		const r = this.admit(id, {
			kind: 'fail',
			offeredBy: 'peer',
			id: p.htlcId,
			reason: ASSET_UPDATE_FAIL_BACK
		});
		const key = id + '/' + p.height + '/' + p.index;
		if (r.ok || r.error === ASSET_UPDATE_OUTBOX_TEXTS.exit) {
			this.failBacks.delete(key);
			return true;
		}
		if (this.failBacks.get(key) !== r.error) {
			this.failBacks.set(key, r.error);
			this.report(id, String(Error(r.error)));
		}
		return false;
	}
	/**
	 * Whether a session's version 2 intent carries a local add that a close
	 * after its record names: the bar (#2187 Step 3b, section 5 with v1.1
	 * NIT-4). Every close is written in the channel's queue.
	 */
	private barred(s: Session): boolean {
		return s.version === 2 && this.closedSince(s.id, s.entry, s.changes);
	}
	/**
	 * Whether a close after this record names one of its local adds (#2187
	 * Step 3b, section 5): its adds are closed already, and an id it names
	 * may since carry a new add.
	 */
	private closedSince(
		id: string,
		entry: Entry,
		changes: readonly AssetUpdateChange[]
	): boolean {
		const adds = localAdds(changes).map(String);
		if (!adds.length) return false;
		const records = this.runtime.storage.readAssetSpliceJournal<{
			kind: string;
			height?: string;
			attempt?: string;
			ids?: string[];
		}>(id).records;
		let at = -1;
		for (const [i, r] of records.entries())
			if (
				r.kind === 'asset-update-peer' &&
				r.height === entry.height &&
				r.attempt === entry.attempt
			)
				at = i;
		return records
			.slice(at + 1)
			.some(
				(r): boolean =>
					r.kind === 'asset-update-closed' &&
					!!r.ids?.some((k): boolean => adds.includes(k))
			);
	}
	/** A passing throw at the pump's round (v1.1 NIT-8): the next trigger tries again. */
	private passing(id: string, error: unknown): boolean {
		const text = errorText(error);
		return (
			error instanceof AssetUpdateFundingBusy ||
			error instanceof AssetUpdateFundingUnavailable ||
			text === this.refusal(id) ||
			text === ASSET_CONVERSION_TEXTS.held ||
			text === 'Asset update channel disconnected before admission' ||
			text === 'Another asset update is awaiting settlement' ||
			text === 'Another asset update has priority at this height'
		);
	}
	/** The pump's report of a host refusal or a lasting throw, once per height (v1.1 NIT-8). */
	private reportOnce(id: string, height: bigint, error: unknown): void {
		const key = height + '/' + String(error);
		if (this.reported.get(id) === key) return;
		this.reported.set(id, key);
		this.report(id, String(error));
	}
	/**
	 * A round's end (#2187 Step 3b, sections 4 and 6): the opener that won a
	 * crossing at this height yields the next for up to a second, then the
	 * pump runs.
	 */
	private roundEnded(id: string, peer: string, height: bigint): void {
		if (this.won.get(id) === height) {
			this.won.delete(id);
			this.endYield(id);
			const timer = setTimeout((): void => {
				if (this.yields.get(id)?.timer === timer) this.yields.delete(id);
				this.queuePump(id);
			}, YIELD_MS);
			timer.unref?.();
			this.yields.set(id, { peer, until: Date.now() + YIELD_MS, timer });
		}
		this.queuePump(id);
	}
	/** The yield ends at the peer's layout or a disconnect (#2187 Step 3b, section 6). */
	private endYield(id: string): void {
		const y = this.yields.get(id);
		if (!y) return;
		clearTimeout(y.timer);
		this.yields.delete(id);
	}
}
