import {
	encodeStartBatchMessage,
	decodeStartBatchMessage
} from '../message/splice';
import {
	assetUpdateHistory,
	rememberedAssetUpdate,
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
/** The update host, with the payments declaration and pre-check it may have (#2187 Step 3a, section 2). */
type UpdateHost = IAssetSpliceUpdateHost &
	Partial<
		Pick<
			IAuxiliaryDualFunding,
			'assetSplicePaymentsVersion' | 'checkAssetUpdate'
		>
	>;
const limit = 20;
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
function refusalReason(text: string): Buffer {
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
 * section 1).
 */
export function completeAssetSplicePaymentsHost(host: unknown): boolean {
	const h = host as Partial<IAuxiliaryDualFunding> | undefined;
	return (
		completeAssetSpliceRecoveryHost(host) &&
		h?.assetSplicePaymentsVersion === 1 &&
		typeof h.checkAssetUpdate === 'function'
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
	private early = new Map<
		string,
		{ peer: string; frames: Buffer[]; bytes: number }
	>();
	private batches = new Map<
		string,
		{ id: string; size: number; parts: Buffer[] }
	>();
	private connections = new Map<string, symbol>();
	private queues = new Map<string, { tail: Promise<void>; pending: number }>();
	/** Heights whose round failed at or after this side's offer (#2187 Step 3a, 5.5). */
	private stuck = new Map<string, bigint>();
	/** Channels whose dropped intent's replacement waits (#2187 Step 3a, 4.7 and 4.8). */
	private replacing = new Set<string>();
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
			| undefined => undefined
	) {}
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
		// ids, and a fee round is version 2 (#2187 Step 3a, 4.1).
		if (p.payments && changes.some((c): boolean => c.kind !== 'fee'))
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
		if (h.inProgress)
			throw Error('Another asset update is awaiting settlement');
		const s = this.remember(id, p, h.nextNumber, true, raw);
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
		return 'Asset update refused by the peer: ' + declineReason(f.bytes);
	}
	/**
	 * A failed step is reported; one at or after this side's offer marks its
	 * height as stuck (#2187 Step 3a, 5.5).
	 */
	private failed(id: string, error: unknown): void {
		const s = this.sessions.get(id);
		try {
			if (
				s &&
				assetUpdateHistory(this.runtime.storage, id).stages.has(
					s.entry.height + '/offer'
				)
			)
				this.stuck.set(id, BigInt(s.entry.height));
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
	 * head passes it (#2187 Step 3a, 5.5). In memory: unset after a restart
	 * until the replay fails again.
	 */
	roundStuck(id: string): bigint | undefined {
		const height = this.stuck.get(id);
		if (height === undefined) return undefined;
		if (this.head(id).nextNumber > height) {
			this.stuck.delete(id);
			return undefined;
		}
		return height;
	}
	private async drive(s: Session, p: Params): Promise<void> {
		if (
			this.sessions.get(s.id) !== s ||
			s.completed ||
			this.channel(s.id)?.peer !== s.peer
		)
			return;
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
			const batch = s.batch;
			if (!batch || !s.retained || this.sessions.get(s.id) !== s) return;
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
				await this.afterSettlement(s.id);
			}
		} catch (error) {
			if (!(error instanceof AssetUpdateFundingUnavailable)) throw error;
			s.waitingForFunding = true;
		}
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
		s.batch ??= this.runtime.storage.assetSpliceUpdateBatch(
			s.id,
			this.runtime.root,
			BigInt(s.entry.height),
			s.changes,
			() =>
				this.sessions.get(s.id) === s ? this.currentHeight(s.id) : undefined,
			s.version
		);
		const b = s.batch;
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
			state = history.states.get(height);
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

	custom(peer: string, raw: Buffer) {
		if (raw.length < 114) return;
		const id = raw.subarray(0, 32).toString('hex'),
			p = this.channel(id);
		if (p?.peer !== peer) {
			// Authenticated Noise peers can send immediately after their own reestablish finishes.
			if (!p && this.knownPeer(id, peer)) {
				const pending = this.early.get(id) ?? { peer, frames: [], bytes: 0 };
				if (
					pending.peer !== peer ||
					pending.frames.length >= 160 ||
					pending.bytes + raw.length > ASSET_OPEN_OBJECT_LIMIT
				) {
					this.report(
						id,
						'Too many asset update frames before reestablishment'
					);
					return;
				}
				pending.frames.push(Buffer.from(raw));
				pending.bytes += raw.length;
				this.early.set(id, pending);
			}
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
					s = this.remember(id, p, height, false, Buffer.from(intent));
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
				const s = this.sessions.get(id);
				void this.run(id, async () => {
					if (!s || this.sessions.get(id) !== s || s.completed) return;
					const previousHeight = BigInt(s.entry.height) - 1n;
					const previous =
						previousHeight > 0n &&
						assetUpdateHistory(this.runtime.storage, id).states.get(
							previousHeight
						)?.peerCommitments;
					if (
						previous &&
						previous.length === active.parts.length &&
						previous.every(
							(wire, i) => wire === active.parts[i].toString('hex')
						)
					)
						return;
					if (!s.batch || active.size !== s.batch.fundingCount)
						throw Error(
							'Asset commitment batch does not cover the elected funding set'
						);
					if (
						s.peerFrames.length &&
						!s.peerFrames.every((wire, i) => wire.equals(active.parts[i]))
					)
						throw Error('Conflicting asset commitment batch replay');
					s.peerFrames = active.parts;
					const p = this.channel(id);
					if (p?.peer === peer) await this.drive(s, p);
				}).catch((err): void => this.failed(id, err));
			}
			return true;
		}
		if (type !== M.START_BATCH || raw.length < 32) return false;
		const id = raw.subarray(0, 32).toString('hex');
		if (this.channel(id)?.peer !== peer || !this.sessions.has(id)) return false;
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
	handle(peer: string, type: number, raw: Buffer) {
		if (this.collect(peer, type, raw)) return true;
		if (
			(type !== M.COMMITMENT_SIGNED && type !== M.REVOKE_AND_ACK) ||
			raw.length < 32
		)
			return false;
		const id = raw.subarray(0, 32).toString('hex'),
			s = this.sessions.get(id),
			p = this.channel(id);
		if (!s || p?.peer !== peer) return false;
		// A reconnect also replays prior opening and splice signatures. Only update members carry the wallet's HTLC record.
		if (
			type === M.COMMITMENT_SIGNED &&
			!decodeCommitmentSignedMessage(raw, {
				customRecords: true
			}).customRecords?.has(65537n)
		)
			return false;
		if (type === M.COMMITMENT_SIGNED && s.completed) {
			const prior = assetUpdateHistory(this.runtime.storage, id).states.get(
				BigInt(s.entry.height)
			);
			// A subsequent interactive splice also tags its HTLC signatures. It has its own funding txid.
			return prior?.peerCommitments.includes(raw.toString('hex')) === true;
		}
		const msg = Buffer.from(raw);
		void this.run(id, async () => {
			if (this.sessions.get(id) !== s || !s.batch) return;
			if (type === M.REVOKE_AND_ACK) {
				const history = assetUpdateHistory(this.runtime.storage, id);
				const height = BigInt(s.entry.height);
				if (
					history.stages.get(height - 1n + '/peer-revoke') ===
					msg.toString('hex')
				)
					return;
				// A restarted device can already have secured this exact round.
				if (history.states.has(height)) s.retained = true;
				if (
					!s.retained &&
					!(
						s.waitingForFunding &&
						s.sentBatch &&
						s.peerFrames.length === s.sentBatch.length
					)
				)
					throw Error(
						'Asset update revocation preceded the complete peer batch'
					);
				if (s.peerRevocation && !s.peerRevocation.equals(msg))
					throw Error('Conflicting asset update revocation replay');
				s.peerRevocation = msg;
				await this.drive(s, p);
				return;
			}
			if (!s.completed)
				throw Error(
					'Asset commitment signature arrived outside its declared batch'
				);
		}).catch((e): void => this.failed(id, e));
		return true;
	}
	disconnected(peer: string) {
		this.connections.delete(peer);
		this.batches.delete(peer);
		for (const [id, intent] of this.intents)
			if (intent.peer === peer) this.intents.delete(id);
		for (const [id, p] of this.early)
			if (p.peer === peer) this.early.delete(id);
		for (const [id, s] of this.sessions)
			if (s.peer === peer) {
				this.sessions.delete(id);
				this.intents.delete(id);
			}
	}
	resume(peer: string, id: string) {
		const p = this.channel(id);
		if (p?.peer !== peer) return;
		const current = this.connectionCurrent(id, peer);
		void this.run(id, async () => {
			if (!current()) return;
			const head = this.head(id),
				height = head.inProgress?.stateNumber ?? head.nextNumber,
				e = this.remembered(id, height);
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
			const early = this.early.get(id);
			if (early?.peer === peer) {
				this.early.delete(id);
				for (const frame of early.frames) this.custom(peer, frame);
			}
		}).catch((e): void => this.failed(id, e));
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
				if (!p || !(this.replacing.has(id) || p.payments)) continue;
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
	}
}
