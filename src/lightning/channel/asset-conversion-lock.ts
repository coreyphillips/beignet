/**
 * #2151 Step 5a: the lock of a released conversion candidate and its
 * adoption. One entry per released, unconfirmed conversion, keyed
 * `channel/txid`, runs `AssetSpliceLock` unchanged over its own journal:
 * the lock events are `conversion-lock` rows of the `conversion` scope, and
 * the adoption is the channel's `channel-type` record, read back as one
 * synthesized `adopt`. From the record on, the attempt record's close, the
 * host's confirmation and the told pass are derived from it, each repeated
 * until its own write is on disk. Modelled on
 * `AssetSpliceConfirmationCoordinator`.
 */
import type { BIP32Interface } from 'bip32';
import {
	decodeSpliceLockedMessage,
	encodeSpliceLockedMessage
} from '../message/splice';
import type { IFinalBranchReaders } from '../storage/final-branch-readers';
import type { SqliteStorage } from '../storage/sqlite-storage';
import type {
	IAssetConversionFundingConfirmation,
	IAssetConversionHost
} from './asset-opening-provider';
import type { IWalletSpliceLock } from './asset-splice-confirmation';
import {
	AssetSpliceLock,
	type IAssetSpliceAnchor,
	type IAssetSpliceLockEvent,
	type IAssetSpliceLockTerms
} from './asset-splice-lock';

export const CONVERSION_LOCK_TEXTS = {
	differs: 'Verified chain transaction differs from asset conversion funding',
	verifyFailed: 'Asset conversion host verify failed: ',
	noInclusion: 'Asset conversion lock needs a chain inclusion lookup',
	adoptionRefused: 'Asset conversion adoption was refused: ',
	confirmFailed: 'Asset conversion host confirm failed: ',
	leftChain: 'Asset conversion funding left the chain after adoption',
	historyChanged: 'Asset conversion lock history changed',
	invalidJournal: 'Invalid asset conversion lock journal',
	expired: 'Asset conversion chain observation expired',
	noHost: 'Asset conversion host is unavailable',
	noRoot: 'Channel type record requires the wallet root',
	notAdoptedAttempt: 'Asset conversion attempt record is not the adopted one',
	/** #2151 Step 5b (section 9): the host's retraction threw; the message follows. */
	retractFailed: 'Asset conversion host retract failed: '
} as const;
const T = CONVERSION_LOCK_TEXTS;

/** The candidate's inclusion at a height, proved over the accepted chain. */
export type ConversionInclusionLookup = (
	height: number
) => Promise<IAssetSpliceAnchor>;

/** A released entry as the lock reads it. */
export interface IConversionLockSource {
	peer: string;
	digest: string;
	/** The candidate's txid, display order. */
	candidate: string;
	fundingIndex: number;
	/** The released attempt's id, hex, from the release. */
	attempt: string;
	direction: 'to-asset' | 'to-bitcoin';
}

export interface IConversionLockDeps {
	storage: SqliteStorage;
	readers: () => IFinalBranchReaders | undefined;
	host: () => Partial<IAssetConversionHost> | undefined;
	root: () => BIP32Interface | undefined;
	send: (peer: string, raw: Buffer) => void;
	report: (id: string, text: string) => void;
	/** A requested exit, or a close other than a superseded mempool-only close of the parent (2.4, 2.7). */
	closed: (id: string) => boolean;
	/** Parking of the peer's messages starts (true) or ends with a refusal of what it held (false) (4.6, v2.1 items 1 and 4). */
	parking: (id: string, on: boolean) => void;
	/** `conversion-confirmed` is on disk: the transport's synchronous step (4.5), with our lock's block height. */
	confirmed: (id: string, txid: string, height: number) => void;
}

interface ISample {
	height: number;
	prove: ConversionInclusionLookup;
	current: () => boolean;
}

interface IEntry {
	id: string;
	source: IConversionLockSource;
	terms: IAssetSpliceLockTerms;
	lock: AssetSpliceLock;
	/** The per-entry chain: observations, and the confirmation's write. */
	chain: Promise<void>;
	ticket: number;
	sample?: ISample;
	/** The block our host verified in this process: it is not asked again for it. */
	verified?: string;
	/** The block of the splice_locked sent on this connection. */
	sent?: string;
	/** The block whose host confirmation is pending. */
	confirming?: string;
	/** The error of the last `peer` write, set synchronously by the journal. */
	peerWriteError?: unknown;
	/**
	 * The one observation queued and not yet started (v2.5 item 2): a newer
	 * call replaces its arguments and shares its promise.
	 */
	pending?: { args: IObservationArgs; promise: Promise<void> };
}

interface IObservationArgs {
	height: number | undefined;
	prove: ConversionInclusionLookup | undefined;
	fresh: () => boolean;
}

/** A refusal reported once per channel and text; the observation ends with no throw. */
class LockReport extends Error {}

const key = (channel: string, txid: string): string => channel + '/' + txid;
const message = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);

/** Bearer of no funding keys: the lock events, the adoption and its derived steps. */
export class ConversionLockCoordinator {
	private readonly entries = new Map<string, IEntry>();
	/** The texts reported, per channel, in this process. */
	private readonly reported = new Map<string, Set<string>>();

	constructor(private readonly deps: IConversionLockDeps) {}

	private readers(): IFinalBranchReaders {
		const readers = this.deps.readers();
		if (!readers) throw new Error(T.invalidJournal);
		return readers;
	}

	/** Report `text` once per channel; a report never throws. */
	private reportOnce(id: string, text: string): void {
		let seen = this.reported.get(id);
		if (!seen) this.reported.set(id, (seen = new Set()));
		if (seen.has(text)) return;
		seen.add(text);
		try {
			this.deps.report(id, text);
		} catch {
			// Contained.
		}
	}

	/** Run `step` on the entry's chain; the chain goes on after a throw, which the caller sees. */
	private run(e: IEntry, step: () => Promise<void>): Promise<void> {
		const next = e.chain.then(step);
		e.chain = next.catch((): void => undefined);
		return next;
	}

	/** The lock entry of a released conversion, once per candidate. A throw leaves none. */
	register(id: string, source: IConversionLockSource): void {
		const k = key(id, source.candidate);
		if (this.entries.has(k)) return;
		const state = this.readers().conversionLockState(id, source.digest);
		if (!state || state.dropped || state.confirmed) return;
		const terms: IAssetSpliceLockTerms = {
			channelId: id,
			txid: source.candidate,
			outputIndex: source.fundingIndex,
			finalDigest: source.digest,
			minimumDepth: state.minimumDepth
		};
		const entry = { id, source, terms, chain: Promise.resolve(), ticket: 0 };
		const e = entry as IEntry;
		e.lock = new AssetSpliceLock(
			terms,
			{
				read: (): IAssetSpliceLockEvent[] => this.journal(e),
				append: (event, expectedLength): void =>
					this.append(e, event, expectedLength)
			},
			(_terms, anchor): Promise<void> => this.verify(e, anchor),
			(): boolean => !this.deps.closed(id)
		);
		this.entries.set(k, e);
	}

	/** The candidate has an entry whose journal reads (2.5: an unreadable one takes nothing). */
	has(id: string, txid: string): boolean {
		const e = this.entries.get(key(id, txid));
		if (!e) return false;
		try {
			this.journal(e);
			return true;
		} catch {
			return false;
		}
	}

	hasChannel(id: string): boolean {
		for (const e of this.entries.values()) if (e.id === id) return true;
		return false;
	}

	private entryOf(id: string): IEntry | undefined {
		for (const e of this.entries.values()) if (e.id === id) return e;
		return undefined;
	}

	/**
	 * The lock events as `AssetSpliceLock` reads them (2.2): the digest's
	 * rows, then, when a record adopts the candidate, one `adopt` right after
	 * the last `local` or `peer` before the first `reconcile`, with the block
	 * of the last `local` before it. A record with no `local` and `peer`
	 * before it is a journal no production path writes.
	 */
	private journal(e: IEntry): IAssetSpliceLockEvent[] {
		const state = this.readers().conversionLockState(e.id, e.source.digest);
		if (!state) throw new Error(T.invalidJournal);
		const events = state.locks.map((l): IAssetSpliceLockEvent => l.event);
		if (!state.adopted) return events;
		const reconcile = events.findIndex((v): boolean => v.kind === 'reconcile');
		const head = reconcile < 0 ? events : events.slice(0, reconcile);
		const tail = reconcile < 0 ? [] : events.slice(reconcile);
		const local = [...head].reverse().find((v): boolean => v.kind === 'local');
		if (
			local?.kind !== 'local' ||
			!head.some((v): boolean => v.kind === 'peer')
		)
			throw new Error(T.invalidJournal);
		return [
			...head,
			{ kind: 'adopt', blockHash: local.blockHash, terms: e.terms },
			...tail
		];
	}

	private append(
		e: IEntry,
		event: IAssetSpliceLockEvent,
		expectedLength: number
	): void {
		if (this.journal(e).length !== expectedLength)
			throw new Error(T.historyChanged);
		if (event.kind === 'adopt') {
			this.adopt(e);
			return;
		}
		try {
			this.readers().recordFinalConversionLock(
				e.id,
				e.source.digest,
				event,
				event.kind === 'local' ? e.sample?.height : undefined
			);
		} catch (error) {
			if (event.kind === 'peer') e.peerWriteError = error;
			throw error;
		}
	}

	/** The adoption: the record's input from disk, then the writer. A throw past the device slot that left the record counts as written (N6). */
	private adopt(e: IEntry): void {
		let failure: unknown;
		try {
			const root = this.deps.root();
			if (!root) throw new Error(T.noRoot);
			const input = this.readers().conversionTypeInput(e.id, e.source.digest);
			this.deps.storage.appendFinalChannelType(e.id, input, root);
			return;
		} catch (error) {
			failure = error;
		}
		let written = false;
		try {
			written = this.adopted(e);
		} catch {
			written = false;
		}
		if (written) return;
		throw new LockReport(T.adoptionRefused + message(failure));
	}

	private adopted(e: IEntry): boolean {
		return !!this.readers().conversionLockState(e.id, e.source.digest)?.adopted;
	}

	/**
	 * Verify, before our `local` (2.4 step 3, v2.1 items 4 and 7): the host's
	 * check of the anchor, then the record writer's checks dry. Once a record
	 * exists nothing is asked, and a block verified in this process is not
	 * asked again.
	 */
	private async verify(e: IEntry, anchor: IAssetSpliceAnchor): Promise<void> {
		const sample = e.sample;
		if (!sample?.current()) throw new Error(T.expired);
		if (this.adopted(e) || e.verified === anchor.blockHash) return;
		const before = this.journal(e).length;
		const host = this.deps.host();
		try {
			if (typeof host?.verifyConversionFunding !== 'function')
				throw new Error(T.noHost);
			await host.verifyConversionFunding(
				this.context(e, anchor.blockHash, sample.height)
			);
		} catch (error) {
			if (!sample.current()) throw new Error(T.expired);
			throw new LockReport(T.verifyFailed + message(error));
		}
		if (!sample.current()) throw new Error(T.expired);
		if (this.journal(e).length !== before) throw new Error(T.historyChanged);
		try {
			const root = this.deps.root();
			if (!root) throw new Error(T.noRoot);
			const readers = this.readers();
			readers.checkFinalChannelType(
				e.id,
				this.readers().conversionTypeInput(e.id, e.source.digest),
				root
			);
		} catch (error) {
			throw new LockReport(T.adoptionRefused + message(error));
		}
		e.verified = anchor.blockHash;
	}

	private context(
		e: IEntry,
		blockHash: string,
		blockHeight: number
	): IAssetConversionFundingConfirmation {
		const t = e.terms,
			ticket = e.ticket;
		const identity = {
			channelId: t.channelId,
			finalDigest: t.finalDigest,
			fundingTxid: t.txid,
			fundingOutputIndex: t.outputIndex
		};
		return {
			...identity,
			blockHash,
			blockHeight,
			peer: e.source.peer,
			attempt: Buffer.from(e.source.attempt, 'hex'),
			direction: e.source.direction,
			currentLock: (): IWalletSpliceLock | undefined => {
				if (
					e.ticket !== ticket ||
					this.entries.get(key(t.channelId, t.txid)) !== e ||
					(e.sample && !e.sample.current())
				)
					return undefined;
				const h = e.lock.state(),
					local = this.lastLocal(e);
				return {
					...identity,
					...(local && { localBlockHash: local.blockHash }),
					...(h.peerLocked && { peerFundingTxid: t.txid }),
					adopted: h.adopted,
					needsReconciliation: h.needsReconciliation
				};
			}
		};
	}

	/** Our last `local` with its height, from disk. */
	private lastLocal(
		e: IEntry
	): { blockHash: string; height: number } | undefined {
		const state = this.readers().conversionLockState(e.id, e.source.digest);
		const last = state?.locks
			.filter((l): boolean => l.event.kind === 'local')
			.at(-1);
		return last?.event.kind === 'local' && last.blockHeight
			? { blockHash: last.event.blockHash, height: last.blockHeight }
			: undefined;
	}

	/**
	 * An observation of the candidate (2.3, 2.4), on the entry's chain: the
	 * anchor at a height above 0, no lock while exited or closed before the
	 * record, then the lock and what follows it. An anchor for another txid
	 * throws to the caller; the other refusals are reported once.
	 */
	observe(
		id: string,
		txid: string,
		height: number | undefined,
		prove: ConversionInclusionLookup | undefined,
		fresh: () => boolean
	): Promise<void> {
		const e = this.entries.get(key(id, txid));
		if (!e || !fresh()) return Promise.resolve();
		// At most one observation waits on the entry's chain: while a host
		// verify is out, each later check replaces the waiting one's
		// arguments, so the chain does not grow (#2151 Step 5a, v2.5 item 2).
		const args: IObservationArgs = { height, prove, fresh };
		if (e.pending) {
			e.pending.args = args;
			return e.pending.promise;
		}
		const pending = { args, promise: Promise.resolve() };
		e.pending = pending;
		pending.promise = this.run(e, (): Promise<void> => {
			if (e.pending === pending) e.pending = undefined;
			const a = pending.args;
			return this.observed(e, a.height, a.prove, a.fresh);
		});
		return pending.promise;
	}

	private async observed(
		e: IEntry,
		height: number | undefined,
		prove: ConversionInclusionLookup | undefined,
		fresh: () => boolean
	): Promise<void> {
		if (this.entries.get(key(e.id, e.terms.txid)) !== e || !fresh()) return;
		const ticket = ++e.ticket;
		e.lock.suspend();
		if (!prove) {
			e.sample = undefined;
			this.reportOnce(e.id, T.noInclusion);
			return;
		}
		e.sample =
			height !== undefined && height > 0
				? { height, prove, current: fresh }
				: undefined;
		const current = (): boolean => ticket === e.ticket && fresh();
		try {
			if (!e.sample) {
				// No height: an adopted lock that lost its anchor needs reconciliation.
				await e.lock.observe(null);
				if (current()) await this.settled(e);
				return;
			}
			let anchor: IAssetSpliceAnchor;
			try {
				anchor = await prove(e.sample.height);
			} catch (error) {
				if (current()) this.reportOnce(e.id, message(error));
				return;
			}
			if (!current()) return;
			if (anchor.txid !== e.terms.txid) throw new Error(T.differs);
			// No lock while exited or closed, before the record only (2.4 step 2).
			if (!this.adopted(e) && this.deps.closed(e.id)) return;
			await e.lock.observe(anchor);
			if (current()) await this.settled(e);
		} catch (error) {
			if (error instanceof LockReport) {
				if (current()) this.refused(e, error.message);
				return;
			}
			if (current()) throw error;
		}
	}

	/** A reported refusal; one of the adoption after the peer's lock is the fault state of v2.1 item 4. */
	private refused(e: IEntry, text: string): void {
		this.reportOnce(e.id, text);
		if (!text.startsWith(T.adoptionRefused)) return;
		let peer = false;
		try {
			peer = e.lock.state().peerLocked;
		} catch {
			peer = true;
		}
		if (peer) this.contained(e.id, (): void => this.deps.parking(e.id, false));
	}

	private contained(id: string, run: () => void): void {
		try {
			run();
		} catch (error) {
			this.reportOnce(id, message(error));
		}
	}

	/**
	 * After an observation (2.6): before the record our lock goes once per
	 * connection while the peer has not locked; from the record the derived
	 * steps run in order; a reconciliation sends and adopts nothing more.
	 */
	private async settled(e: IEntry): Promise<void> {
		const st = e.lock.state();
		if (st.needsReconciliation) {
			if (st.adopted) this.reportOnce(e.id, T.leftChain);
			return;
		}
		const local = this.lastLocal(e);
		if (!local) return;
		if (st.adopted) {
			this.contained(e.id, (): void => this.deps.parking(e.id, true));
			this.derived(e, local);
			return;
		}
		const wire = e.lock.outboundLock();
		if (!wire || st.peerLocked || e.sent === local.blockHash) return;
		if (!e.sample?.current()) return;
		e.sent = local.blockHash;
		this.contained(e.id, (): void => this.deps.send(e.source.peer, wire));
	}

	/** 4.2, then 4.3: the attempt record's close, then the host's confirmation. */
	private derived(
		e: IEntry,
		local: { blockHash: string; height: number }
	): void {
		const readers = this.readers();
		if (readers.conversionAttemptOpen(e.id)) {
			try {
				// An odd count whose open record does not read is reported with
				// the close's refusal, not left silent (v2.4 item 7).
				const open = readers.openConversionAttempt(e.id);
				if (!open) throw new Error(T.notAdoptedAttempt);
				readers.closeAdoptedConversionAttempt(e.id, open.sequence);
			} catch (error) {
				this.reportOnce(e.id, message(error));
				return;
			}
			if (readers.conversionAttemptOpen(e.id)) return;
		}
		if (e.confirming === local.blockHash) return;
		e.confirming = local.blockHash;
		const host = this.deps.host();
		const ctx = this.context(e, local.blockHash, local.height);
		void (async (): Promise<void> => {
			try {
				if (typeof host?.confirmConversionFunding !== 'function')
					throw new Error(T.noHost);
				await host.confirmConversionFunding(ctx);
			} catch (error) {
				if (e.confirming === local.blockHash) e.confirming = undefined;
				this.reportOnce(e.id, T.confirmFailed + message(error));
				return;
			}
			await this.run(e, (): Promise<void> => this.writeConfirmed(e, local));
		})().catch((error: unknown): void => {
			if (e.confirming === local.blockHash) e.confirming = undefined;
			this.reportOnce(e.id, message(error));
		});
	}

	/**
	 * `conversion-confirmed` (4.3), on the entry's chain, while the lock is
	 * still adopted on that block. Then our lock once on this connection, the
	 * entry's end and the transport's step (4.5).
	 */
	private async writeConfirmed(
		e: IEntry,
		local: { blockHash: string; height: number }
	): Promise<void> {
		const k = key(e.id, e.terms.txid);
		if (this.entries.get(k) !== e) return;
		const st = e.lock.state();
		if (
			!st.adopted ||
			st.needsReconciliation ||
			this.lastLocal(e)?.blockHash !== local.blockHash
		) {
			e.confirming = undefined;
			return;
		}
		this.readers().recordFinalConversionConfirmed(
			e.id,
			e.source.digest,
			e.terms.txid,
			local.blockHash
		);
		if (e.sent !== local.blockHash) {
			e.sent = local.blockHash;
			const wire = encodeSpliceLockedMessage({
				channelId: Buffer.from(e.id, 'hex'),
				fundingTxid: Buffer.from(e.terms.txid, 'hex').reverse()
			});
			this.contained(e.id, (): void => this.deps.send(e.source.peer, wire));
		}
		this.entries.delete(k);
		this.deps.confirmed(e.id, e.terms.txid, local.height);
	}

	/**
	 * The peer's `splice_locked` (2.5): true when it names a candidate of
	 * the peer's that has an entry, and then it is taken. Synchronous: the
	 * `peer` event is written before this returns (v2.1 item 1).
	 */
	receive(peer: string, raw: Buffer): boolean {
		if (!Buffer.isBuffer(raw) || raw.length !== 64) return false;
		let id: string, txid: string;
		try {
			const msg = decodeSpliceLockedMessage(raw);
			id = msg.channelId.toString('hex');
			txid = Buffer.from(msg.fundingTxid!).reverse().toString('hex');
		} catch {
			return false;
		}
		return this.peerLocked(id, peer, txid);
	}

	/** The peer locked `txid` (its splice_locked, or its TLV 5 naming the candidate, section 7). */
	peerLocked(id: string, peer: string, txid: string): boolean {
		const e = this.entries.get(key(id, txid));
		if (!e || e.source.peer !== peer) return false;
		const sample = e.sample;
		e.lock.suspend();
		++e.ticket;
		e.peerWriteError = undefined;
		const pending = e.lock.peerLocked(txid);
		const failed = e.peerWriteError;
		pending.catch((error: unknown): void => {
			if (error !== failed) this.reportOnce(id, message(error));
		});
		if (failed !== undefined) {
			this.reportOnce(id, message(failed));
			this.contained(id, (): void => this.deps.parking(id, false));
			return true;
		}
		// Only the new observation goes on the chain: no adoption runs in a handler.
		if (sample?.current())
			void this.observe(
				id,
				txid,
				sample.height,
				sample.prove,
				sample.current
			).then(undefined, (error: unknown): void =>
				this.reportOnce(id, message(error))
			);
		return true;
	}

	/**
	 * Whether our TLV 5 names the candidate (4.6, v2.1 item 4): our `local`
	 * is written, and the peer has not locked. Once confirmed the entry is
	 * gone and the record's funding is the channel's.
	 */
	locked(id: string): string | undefined {
		const e = this.entryOf(id);
		if (!e) return undefined;
		try {
			const st = e.lock.state();
			if (st.needsReconciliation || st.peerLocked || !this.lastLocal(e))
				return undefined;
			return e.terms.txid;
		} catch {
			return undefined;
		}
	}

	/** Whether the channel's entry is adopted, unconfirmed. */
	adoptedUnconfirmed(id: string): boolean {
		const e = this.entryOf(id);
		if (!e) return false;
		try {
			return this.adopted(e);
		} catch {
			return false;
		}
	}

	/** Whether the peer's lock of the channel's entry is on disk. */
	peerLockedOnDisk(id: string): boolean {
		const e = this.entryOf(id);
		if (!e) return false;
		try {
			return e.lock.state().peerLocked;
		} catch {
			return false;
		}
	}

	/** A new connection: our lock may go again, once on it (section 7). */
	async reconnected(peer: string): Promise<void> {
		for (const e of [...this.entries.values()])
			if (e.source.peer === peer) {
				e.sent = undefined;
				const sample = e.sample;
				if (sample?.current())
					await this.observe(
						e.id,
						e.terms.txid,
						sample.height,
						sample.prove,
						sample.current
					).catch((error: unknown): void =>
						this.reportOnce(e.id, message(error))
					);
			}
	}

	disconnected(peer: string): void {
		for (const e of this.entries.values())
			if (e.source.peer === peer) e.sent = undefined;
	}
}
