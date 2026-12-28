/**
 * #2151 Step 5a: the lock of a released conversion candidate and its
 * adoption. One entry per released conversion, keyed `channel/txid`, runs
 * `AssetSpliceLock` unchanged over its own journal: the lock events are
 * `conversion-lock` rows of the `conversion` scope, and the adoption is the
 * channel's `channel-type` record, read back as one synthesized `adopt`.
 * From the record on, the attempt record's close, the host's confirmation
 * and the told pass are derived from it, each repeated until its own write
 * is on disk. Modelled on `AssetSpliceConfirmationCoordinator`.
 *
 * #2151 Step 5b: the entry lives past the confirmation, so a reorganisation
 * that moves or removes the adopted candidate is observed (6.1) until the
 * candidate is deeper than the inclusion window. An adopted entry writes
 * `reconcile` only on positive evidence (v1.1 item 1), and a reconciled one
 * reports, rebroadcasts the candidate and asks the host to retract (6.3).
 *
 * #2366: a rule of the record writer that refuses the adoption, dry before
 * our lock or at the adoption, with the candidate in a block at its lock
 * depth, is final: its `conversion-adoption-refused` row holds the channel,
 * and the entry asks nothing more until the candidate leaves the chain, or
 * a start finds the rules passing, when `conversion-refused-left` gives the
 * channel back.
 *
 * #2317: a candidate that stays on our lock `PEER_LOCK_BLOCKS` past its
 * lock depth with no lock from the peer holds the channel too: the parent's
 * output is spent, and a peer that adopted and was then reconciled never
 * locks. The peer's lock ends that hold, and the adoption goes on.
 *
 * #2383: a confirmed entry whose output is spent, found at the height of
 * its last sighting on tips each known to build on the last, is looked up
 * no more while a close of its channel, or the channel's newer unspent
 * funding, is 6 deep. A header or merkle read the server answers with an
 * error is no answer: the next observation asks again, and it is reported
 * only once it fails `UNANSWERED_READS_REPORTED` current lookups of the
 * entry in a row.
 */
import type { BIP32Interface } from 'bip32';
import {
	decodeSpliceLockedMessage,
	encodeSpliceLockedMessage
} from '../message/splice';
import {
	isUnansweredRead,
	UNANSWERED_READS_REPORTED
} from '../chain/unanswered-read';
import type { IFinalBranchReaders } from '../storage/final-branch-readers';
import {
	DEEP_BLOCKS,
	underMainnetRules
} from '../storage/final-wallet-network';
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
	/** In its place once our lock block is too deep for a reorganisation, under the rules for real blocks: the channel is not held. */
	leftOut:
		'Asset conversion funding locked 144 or more blocks ago but the server does not list it',
	historyChanged: 'Asset conversion lock history changed',
	invalidJournal: 'Invalid asset conversion lock journal',
	expired: 'Asset conversion chain observation expired',
	noHost: 'Asset conversion host is unavailable',
	noRoot: 'Channel type record requires the wallet root',
	notAdoptedAttempt: 'Asset conversion attempt record is not the adopted one',
	/** #2151 Step 5b (section 9): the host's retraction threw; the message follows. */
	retractFailed: 'Asset conversion host retract failed: ',
	/** #2366: the hold's report and refusal once a rule of the record writer refused the confirmed candidate. */
	refusedHeld:
		'Asset conversion funding confirmed but its adoption was refused',
	/** #2317: the hold's report and refusal while the peer's lock of the confirmed candidate is overdue. */
	peerOverdue:
		'Asset conversion funding confirmed but the peer has not locked it'
} as const;
const T = CONVERSION_LOCK_TEXTS;

/**
 * How a host's refusal ends, after any error code of its own, when the
 * context's `currentLock()` no longer answers as the call needs (#2312).
 */
const HOST_LOCK_MOVED =
	'Original device lock disagrees with the candidate or chain';
/**
 * The most confirmations one observation leads to while newer ones cross
 * each call (#2312): a restart's burst is a few observations (the watcher's
 * start, the reconnect, the peer's lock), each able to cross one call.
 */
const CONFIRM_ATTEMPTS = 5;

/**
 * The inclusion lookup's header window (`chain/asset-splice-inclusion.ts`):
 * a funding deeper than this below the tip cannot be proved without a
 * recovery path, which the conversion's lookup never passes. It is regtest's:
 * the rules for real blocks prove a funding of any depth.
 */
const INCLUSION_WINDOW = 2016;

/**
 * The blocks past the lock depth the peer has to lock a candidate our own
 * lock stands on (#2317). Both sides read one chain, so an online peer
 * locks within a block or two. The bound is short since the hold costs a
 * late peer nothing: the channel takes no update before its lock anyway.
 */
const PEER_LOCK_BLOCKS = 6;

/** A funding at `height` is deeper than the inclusion window below `tip` (#2151 Step 5b, v1.1 item 6); no tip known is never past it. */
const pastWindow = (
	height: number,
	tip: number,
	storage: SqliteStorage
): boolean =>
	tip > 0 && tip - height + 1 > INCLUSION_WINDOW && !underMainnetRules(storage);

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
	/** The chain watcher's tip as the manager last heard it, for an observation that carries none (#2151 Step 5b, v1.2 item 7). */
	tip?: () => number;
	/** Hand a transaction to the chain backend (#2151 Step 5b, 6.3). */
	broadcast?: (raw: Buffer) => void;
	/** A `reconcile` of the channel is on disk (#2151 Step 5b, 6.4): the hold's memo is read again. */
	reconciled?: (id: string) => void;
	/** A record adopted the conversion (#2151 Step 5c2b1, v1.1 item 18): the earlier era's asset splice entries go, as a start drops them. */
	adopted?: (id: string) => void;
	/** A refused adoption's hold (#2366) or an overdue peer lock's (#2317), or its end, is on disk: the hold's memo is read again. */
	heldChanged?: (id: string) => void;
	/** A close of the channel, or another of its unspent fundings above `height`, is 6 deep (#2383): what buries a confirmed candidate found at `height`. */
	buried?: (id: string, txid: string, height: number) => boolean;
}

interface ISample {
	height: number;
	prove: ConversionInclusionLookup;
	current: () => boolean;
	/** The tip the sample was taken at (#2151 Step 5b, v1.2 item 7). */
	tip: number;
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
	/** `conversion-confirmed` is on disk (#2151 Step 5b, 6.1): the entry lives on, quiet unless reconciled. */
	confirmed: boolean;
	/** The highest tip an observation carried (v1.1 item 1). */
	tip?: number;
	/** The tip of the first counted absence since the last good anchor (v1.1 item 1). */
	absent?: number;
	/**
	 * The tip of the last observation that found the funding on our lock
	 * block at the lock depth (v1.4 item 2): an absence counts only above
	 * it. At a start, the tip our own lock saw.
	 */
	sighting?: number;
	/** The host confirmation in flight and its block (v1.1 item 2). */
	confirmation?: { block: string; promise: Promise<void> };
	/** The ticket of the last observation that would have asked for the confirmation, but found one in flight (#2312). */
	unasked?: number;
	/** The lock block whose retraction resolved in this process (6.3). */
	retracted?: string;
	/** The lock block whose retraction is out. */
	retracting?: string;
	/** The candidate was handed to the backend in this process (6.3). */
	rebroadcast?: boolean;
	/** The standing refusal of the adoption, from disk (#2366): nothing is asked while it stands. */
	refused?: IRefusedAt;
	/** The tip at which this process first found our lock waiting for the peer's (#2317). */
	waiting?: number;
	/** The overdue peer lock's hold is on disk (#2317). */
	overdue?: boolean;
	/** The height of the last sighting, while each new tip is known to build on the last (#2383). */
	anchoredAt?: number;
	/** Whether the last scan found the candidate's output unspent, the live funding (#2383). */
	unspent?: boolean;
	/** Current lookups in a row whose read had no answer (#2383). */
	unanswered?: number;
}

/** Where a final refusal met the candidate (#2366): the anchor's block and the candidate's height. */
interface IRefusedAt {
	blockHash: string;
	height: number;
}

interface IObservationArgs {
	height: number | undefined;
	prove: ConversionInclusionLookup | undefined;
	fresh: () => boolean;
	tip: number;
}

/**
 * A refusal reported once per channel and text; the observation ends with
 * no throw. `refused` names where a final refusal met the candidate
 * (#2366), which holds the channel.
 */
class LockReport extends Error {
	constructor(
		text: string,
		readonly refused?: IRefusedAt
	) {
		super(text);
	}
}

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

	/**
	 * The lock entry of a released conversion, once per candidate. A throw
	 * leaves none. Since #2151 Step 5b (6.1) a confirmed conversion is taken
	 * too, except, at a start with the tip known (v1.2 item 8), one whose
	 * last `local` is past the inclusion window and that is not reconciled.
	 * An entry with a `local` on disk starts with the tip that lock saw
	 * (the diff review's D1), so a view below it after a start is a lower
	 * tip, never a first absence.
	 */
	register(id: string, source: IConversionLockSource, tip = 0): void {
		const k = key(id, source.candidate);
		if (this.entries.has(k)) return;
		const state = this.readers().conversionLockState(id, source.digest);
		if (!state || state.dropped) return;
		const local = state.locks
			.filter((l): boolean => l.event.kind === 'local')
			.at(-1)?.blockHeight;
		if (
			state.confirmed &&
			!state.locks.some((l): boolean => l.event.kind === 'reconcile') &&
			local !== undefined &&
			pastWindow(local, tip, this.deps.storage)
		)
			return;
		const terms: IAssetSpliceLockTerms = {
			channelId: id,
			txid: source.candidate,
			outputIndex: source.fundingIndex,
			finalDigest: source.digest,
			minimumDepth: state.minimumDepth
		};
		// Our own lock, or a final refusal (#2366), proved the chain at its
		// block plus the lock depth less one, the terms' lockDepth being
		// `minimumDepth`: the highest tip seen and the last sighting at a start
		// (v1.4 items 1 and 2).
		const proved = Math.max(local ?? 0, state.refused?.height ?? 0);
		const entry = {
			id,
			source,
			terms,
			chain: Promise.resolve(),
			ticket: 0,
			confirmed: !!state.confirmed,
			...(proved > 0 && {
				tip: proved + state.minimumDepth - 1,
				sighting: proved + state.minimumDepth - 1
			}),
			...(state.refused && { refused: { ...state.refused } }),
			...(state.overdue && { overdue: true })
		};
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
		// A standing refusal is checked again once at a start (#2366): rules
		// that now pass, with the root and the input in hand, end it, so a
		// refusal that a restart or a later build clears does not hold the
		// channel for good. The next observation at the lock depth asks again.
		if (e.refused && this.rulesAnswer(e) === 'passed') this.endRefusal(e);
	}

	/**
	 * The candidate's conversion was reverted (#2151 Step 6a, section 3 and
	 * v1.1 item 4): its entry goes, its ticket is bumped and its lock
	 * suspended, so a running observation ends at its next check with no
	 * host call and no write. Parking is not touched: the transport dropped
	 * what the entry parked, with no refusal.
	 */
	unregister(id: string, txid: string): void {
		const k = key(id, txid);
		const e = this.entries.get(k);
		if (!e) return;
		this.entries.delete(k);
		e.ticket++;
		e.lock.suspend();
	}

	/**
	 * The candidate's latest observation sampled it at a block height (#2151
	 * Step 6a, v1.1 item 4): an observation takes a sample only above 0.
	 */
	sampled(id: string, txid: string): boolean {
		return !!this.entries.get(key(id, txid))?.sample;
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

	/** The channel's unconfirmed entry: a confirmed one reads as none here (#2151 Step 5b, 6.1). */
	private entryOf(id: string): IEntry | undefined {
		for (const e of this.entries.values())
			if (e.id === id && !e.confirmed) return e;
		return undefined;
	}

	/**
	 * At a start (#2151 Step 5b, 6.1): the entry of the conversion the
	 * channel's latest record adopted, its source read from disk and the
	 * peer the session's, registered before the record funding's watch; a
	 * reconciled one rebroadcasts its candidate (6.3).
	 */
	restoreAdopted(id: string, peer: string, txid: string, tip: number): void {
		const c = this.readers().conversionOfFunding(id, txid);
		if (!c) return;
		this.register(
			id,
			{
				peer,
				digest: c.digest,
				candidate: txid,
				fundingIndex: c.fundingIndex,
				attempt: c.attempt,
				direction: c.direction
			},
			tip
		);
		const e = this.entries.get(key(id, txid));
		if (!e) return;
		const st = e.lock.state();
		if (st.adopted && st.needsReconciliation) this.rebroadcast(e);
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
			this.contained(e.id, (): void => this.deps.adopted?.(e.id));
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
		} finally {
			// The peer's lock ends the hold of an overdue one (#2317), in this
			// turn, so what the peer sends next is parked and not refused. Also
			// after a throw, which can leave the row written.
			if (event.kind === 'peer' && e.overdue)
				this.contained(e.id, (): void => this.deps.heldChanged?.(e.id));
		}
		// The hold is read from disk again (#2151 Step 5b, 6.4).
		if (event.kind === 'reconcile')
			this.contained(e.id, (): void => this.deps.reconciled?.(e.id));
	}

	/**
	 * The adoption: the record's input from disk, then the writer. A throw
	 * past the device slot that left the record counts as written (N6). A
	 * refusal whose rules then refuse dry too is final (#2366), at our last
	 * lock's block; one whose rules pass is the append's and can clear.
	 */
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
		const block = this.lastLocal(e)?.blockHash;
		const height = e.sample?.height;
		throw new LockReport(
			T.adoptionRefused + message(failure),
			block && height !== undefined && this.rulesAnswer(e) === 'refused'
				? { blockHash: block, height }
				: undefined
		);
	}

	/**
	 * The record writer's rules, dry (#2366): 'refused' when one refuses
	 * with the root and the record's input in hand, 'passed' when none
	 * does, and undefined when the root or the input is not there, since
	 * either can come back.
	 */
	private rulesAnswer(e: IEntry): 'refused' | 'passed' | undefined {
		let root: BIP32Interface | undefined;
		let input: ReturnType<IFinalBranchReaders['conversionTypeInput']>;
		try {
			root = this.deps.root();
			if (!root) return undefined;
			input = this.readers().conversionTypeInput(e.id, e.source.digest);
		} catch {
			return undefined;
		}
		try {
			this.readers().checkFinalChannelType(e.id, input, root);
			return 'passed';
		} catch {
			return 'refused';
		}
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
		// The root and the record's input can come back; a rule of the record
		// writer, with both in hand, is final (#2366).
		let root: BIP32Interface;
		let input: ReturnType<IFinalBranchReaders['conversionTypeInput']>;
		try {
			const known = this.deps.root();
			if (!known) throw new Error(T.noRoot);
			root = known;
			input = this.readers().conversionTypeInput(e.id, e.source.digest);
		} catch (error) {
			throw new LockReport(T.adoptionRefused + message(error));
		}
		try {
			this.readers().checkFinalChannelType(e.id, input, root);
		} catch (error) {
			throw new LockReport(T.adoptionRefused + message(error), {
				blockHash: anchor.blockHash,
				height: sample.height
			});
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
		const nextHtlcIds = this.readers().conversionSeedHtlcIds(
			e.id,
			e.source.digest
		);
		return {
			...identity,
			blockHash,
			blockHeight,
			peer: e.source.peer,
			attempt: Buffer.from(e.source.attempt, 'hex'),
			direction: e.source.direction,
			...(nextHtlcIds && { nextHtlcIds }),
			currentLock: (): IWalletSpliceLock | undefined => {
				if (
					e.ticket !== ticket ||
					this.entries.get(key(t.channelId, t.txid)) !== e
				)
					return undefined;
				const h = e.lock.state();
				// A reconciled entry takes no new sample, and nothing follows its
				// `reconcile`: its lock stands past the last sample's tip.
				if (!h.needsReconciliation && e.sample && !e.sample.current())
					return undefined;
				const local = this.lastLocal(e);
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
		fresh: () => boolean,
		// The chain watcher's tip (#2151 Step 5b, v1.1 item 1). APPENDED.
		tip?: number,
		// What the watcher's scan read (#2383), absent when a sample is
		// proved again. APPENDED.
		unspent?: boolean
	): Promise<void> {
		const e = this.entries.get(key(id, txid));
		if (!e || !fresh()) return Promise.resolve();
		if (unspent !== undefined) e.unspent = unspent;
		// At most one observation waits on the entry's chain: while a host
		// verify is out, each later check replaces the waiting one's
		// arguments, so the chain does not grow (#2151 Step 5a, v2.5 item 2).
		const args: IObservationArgs = {
			height,
			prove,
			fresh,
			tip: tip ?? this.deps.tip?.() ?? 0
		};
		this.contained(e.id, (): void => this.awaitPeer(e, height, args.tip));
		if (e.pending) {
			e.pending.args = args;
			return e.pending.promise;
		}
		const pending = { args, promise: Promise.resolve() };
		e.pending = pending;
		pending.promise = this.run(e, (): Promise<void> => {
			if (e.pending === pending) e.pending = undefined;
			return this.observed(e, pending.args);
		});
		return pending.promise;
	}

	private async observed(e: IEntry, a: IObservationArgs): Promise<void> {
		const { height, prove, fresh, tip } = a;
		if (this.entries.get(key(e.id, e.terms.txid)) !== e || !fresh()) return;
		const ticket = ++e.ticket;
		e.lock.suspend();
		const current = (): boolean => ticket === e.ticket && fresh();
		// #2151 Step 5b (v1.1 item 1): the highest tip seen; a lower one is
		// a lagging server.
		const lower = e.tip !== undefined && tip < e.tip;
		if (!lower) e.tip = tip;
		try {
			const st = e.lock.state();
			// A reconciled entry observes nothing more: its report, rebroadcast
			// and retraction run (6.3, v1.2 item 3).
			if (st.needsReconciliation) {
				if (current()) await this.settled(e);
				return;
			}
			// A refused adoption asks nothing while it stands (#2366).
			if (e.refused) {
				this.refusedObserved(e, a, lower);
				return;
			}
			// An adopted entry's guard: a lower tip writes nothing and ends,
			// before `settled` (v1.1 item 1, v1.2 item 3).
			if (lower && st.adopted) return;
			if (e.confirmed && this.retired(e, height, tip)) return;
			if (!prove) {
				e.sample = undefined;
				this.reportOnce(e.id, T.noInclusion);
				return;
			}
			e.sample =
				height !== undefined && height > 0
					? { height, prove, current: fresh, tip }
					: undefined;
			// Nothing left to prove (#2383): the skip stands for the sighting
			// the lookup would make. Read at each observation, so a
			// reorganisation of the close or of the spend resumes the lookups.
			if (e.sample && this.buried(e, e.sample.height)) {
				e.sighting = tip;
				return;
			}
			e.anchoredAt = undefined;
			if (!e.sample) {
				// No height: an adopted lock that lost its anchor needs
				// reconciliation, on a second absence at a higher tip with no
				// good anchor between (v1.1 item 1). An absence counts only at a
				// tip above the last sighting: a notification can carry the tip
				// at which the funding was just seen (v1.4 item 2).
				if (st.adopted) {
					if (e.sighting !== undefined && tip <= e.sighting) return;
					if (e.absent === undefined) e.absent = tip;
					if (tip <= e.absent) return;
					// Too deep for a reorganisation: the server leaves it out,
					// unless it left the chain while the wallet was away. The
					// channel has no funding depth until it is listed again.
					const lock = this.lastLocal(e);
					if (
						lock &&
						tip - lock.height >= DEEP_BLOCKS &&
						underMainnetRules(this.deps.storage)
					) {
						this.reportOnce(e.id, T.leftOut);
						return;
					}
				}
				await e.lock.observe(null);
				if (current()) await this.settled(e);
				return;
			}
			const at = e.sample.height;
			let anchor: IAssetSpliceAnchor;
			try {
				anchor = await prove(at);
			} catch (error) {
				if (!current()) return;
				// No answer: the next observation asks again, and a read that
				// fails that many current lookups in a row is reported (#2383).
				if (isUnansweredRead(error)) {
					e.unanswered = (e.unanswered ?? 0) + 1;
					if (e.unanswered < UNANSWERED_READS_REPORTED) return;
				} else e.unanswered = undefined;
				this.reportOnce(e.id, message(error));
				return;
			}
			e.unanswered = undefined;
			if (!current()) return;
			if (anchor.txid !== e.terms.txid) throw new Error(T.differs);
			// On our lock's block, an adopted entry takes only an anchor with
			// the lock depth (a lagging server writes nothing), and that good
			// anchor clears the recorded absence; another block reaches the
			// lock, which reconciles at once (v1.1 item 1).
			if (st.adopted && anchor.blockHash === this.lastLocal(e)?.blockHash) {
				if (
					!Number.isSafeInteger(anchor.confirmations) ||
					anchor.confirmations < e.terms.minimumDepth
				)
					return;
				e.absent = undefined;
			}
			// No lock while exited or closed, before the record only (2.4 step 2).
			if (!this.adopted(e) && this.deps.closed(e.id)) return;
			await e.lock.observe(anchor);
			// A sighting: the funding on our lock block at the lock depth (v1.4
			// item 2), also the one that wrote our lock.
			if (
				current() &&
				Number.isSafeInteger(anchor.confirmations) &&
				anchor.confirmations >= e.terms.minimumDepth &&
				this.lastLocal(e)?.blockHash === anchor.blockHash
			) {
				e.sighting = tip;
				e.anchoredAt = at;
				e.waiting ??= tip;
			}
			if (current()) await this.settled(e);
		} catch (error) {
			if (error instanceof LockReport) {
				if (current()) this.refused(e, error.message, error.refused, tip);
				return;
			}
			if (current()) throw error;
		}
	}

	/**
	 * An observation of a candidate whose refusal stands (#2366): no host
	 * call, no dry run and no report. In a block it is a sighting. At no
	 * block height, at a tip above the last sighting and with no exit or
	 * close, the candidate left the chain: `conversion-refused-left` ends
	 * the hold, and the next observation at the lock depth asks again. A
	 * lower tip is a lagging view and changes nothing.
	 */
	private refusedObserved(
		e: IEntry,
		a: IObservationArgs,
		lower: boolean
	): void {
		const { height, prove, fresh, tip } = a;
		if (height !== undefined && height > 0) {
			e.sample = prove ? { height, prove, current: fresh, tip } : undefined;
			if (!lower && (e.sighting === undefined || tip > e.sighting))
				e.sighting = tip;
			return;
		}
		e.sample = undefined;
		if (lower || (e.sighting !== undefined && tip <= e.sighting)) return;
		if (this.deps.closed(e.id)) return;
		this.endRefusal(e);
	}

	/**
	 * The standing refusal ends (#2366): its `conversion-refused-left`, then
	 * the hold's memo read again. A write that fails is reported once and
	 * keeps the refusal.
	 */
	private endRefusal(e: IEntry): void {
		try {
			this.readers().recordConversionRefusedLeft(e.id, e.source.digest);
		} catch (error) {
			this.reportOnce(e.id, message(error));
			return;
		}
		e.refused = undefined;
		e.verified = undefined;
		this.contained(e.id, (): void => this.deps.heldChanged?.(e.id));
	}

	/**
	 * Hold the channel when the candidate is reported `PEER_LOCK_BLOCKS` past
	 * its lock depth, our lock is on disk and the peer's is not (#2317). Never
	 * at the first tip this process sees our lock at, so a start, or a first
	 * look at a candidate already deep, leaves the peer a block to answer. It
	 * runs before the proof and the host's check: our lock already proved the
	 * candidate, and either can fail for good. A row that cannot be written is
	 * reported once and tried again at the next observation.
	 */
	private awaitPeer(e: IEntry, height: number | undefined, tip: number): void {
		if (e.overdue || e.refused || e.confirmed) return;
		if (!height || height < 0 || (e.tip !== undefined && tip < e.tip)) return;
		const st = e.lock.state();
		if (!st.localLocked || st.peerLocked || st.needsReconciliation) return;
		if (this.deps.closed(e.id)) return;
		e.waiting ??= tip;
		if (
			tip <= e.waiting ||
			tip - height + 1 < e.terms.minimumDepth + PEER_LOCK_BLOCKS
		)
			return;
		try {
			this.readers().recordConversionPeerOverdue(e.id, e.source.digest);
		} catch (error) {
			// A throw past the device slot that left the row counts as written.
			if (!this.readers().conversionPeerOverdue(e.id)) {
				this.reportOnce(e.id, message(error));
				return;
			}
		}
		e.overdue = true;
		// The memo first, so a host that lists the channel from the report reads
		// it held.
		this.contained(e.id, (): void => this.deps.heldChanged?.(e.id));
		// Not `reportOnce`: a later conversion of the channel has its own hold.
		this.contained(e.id, (): void => this.deps.report(e.id, T.peerOverdue));
	}

	/**
	 * Whether a confirmed candidate found at `height` is buried (#2383): its
	 * output spent, so it is not the live funding; its last sighting at this
	 * height, with every tip since known to build on the last; and a close
	 * of the channel, or its newer unspent funding, 6 deep. Nothing is owed:
	 * its confirm answered, and a reconciled or refused entry proves nothing.
	 */
	private buried(e: IEntry, height: number): boolean {
		return (
			e.confirmed &&
			e.unspent === false &&
			e.anchoredAt === height &&
			!!this.deps.buried?.(e.id, e.terms.txid, height)
		);
	}

	/** A tip not known to build on the last one (#2383): each candidate's block is looked up again. */
	tipUnlinked(): void {
		for (const e of this.entries.values()) e.anchoredAt = undefined;
	}

	/**
	 * A confirmed entry whose funding is deeper than the inclusion window
	 * retires (#2151 Step 5b, v1.1 item 6): its reorganisation check cannot
	 * run, so it ends with no report; every watch, exit and remedy stays, and
	 * a hold already on disk stays. The funding's observed height, else our
	 * lock's.
	 */
	private retired(e: IEntry, height: number | undefined, tip: number): boolean {
		const at =
			height !== undefined && height > 0 ? height : this.lastLocal(e)?.height;
		if (at === undefined || !pastWindow(at, tip, this.deps.storage))
			return false;
		this.entries.delete(key(e.id, e.terms.txid));
		return true;
	}

	/**
	 * A reported refusal; one of the adoption after the peer's lock is the
	 * fault state of v2.1 item 4. A final one holds the channel first
	 * (#2366), so what parking held is dropped under the hold.
	 */
	private refused(
		e: IEntry,
		text: string,
		at: IRefusedAt | undefined,
		tip: number
	): void {
		this.reportOnce(e.id, text);
		if (!text.startsWith(T.adoptionRefused)) return;
		if (at) this.hold(e, at, tip);
		let peer = false;
		try {
			peer = e.lock.state().peerLocked;
		} catch {
			peer = true;
		}
		if (peer) this.contained(e.id, (): void => this.deps.parking(e.id, false));
	}

	/**
	 * A final refusal at `at` (#2366): its row, then the hold's report once
	 * and the hold's memo read again. A row that cannot be written holds
	 * nothing, and the next observation refuses again.
	 */
	private hold(e: IEntry, at: IRefusedAt, tip: number): void {
		try {
			this.readers().recordConversionAdoptionRefused(
				e.id,
				e.source.digest,
				at.blockHash,
				at.height
			);
		} catch (error) {
			this.reportOnce(e.id, message(error));
			return;
		}
		e.refused = { ...at };
		e.verified = undefined;
		if (e.sighting === undefined || tip > e.sighting) e.sighting = tip;
		this.reportOnce(e.id, T.refusedHeld);
		this.contained(e.id, (): void => this.deps.heldChanged?.(e.id));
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
	 * steps run in order; a reconciliation sends and adopts nothing more,
	 * and a confirmed entry does nothing more (#2151 Step 5b, 6.1).
	 */
	private async settled(e: IEntry): Promise<void> {
		const st = e.lock.state();
		if (st.needsReconciliation) {
			if (st.adopted) this.reconciled(e);
			return;
		}
		if (e.confirmed) return;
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

	/**
	 * An adopted entry that needs reconciliation (#2151 Step 5b, 6.3 and
	 * v1.2 item 4): the report once per channel, then at once the
	 * candidate's rebroadcast once per process, and the host's retraction
	 * off the entry's chain. Before the confirmation parking ends, and the
	 * hold drops what it held (v1.1 item 7). Nothing is sent, adopted or
	 * confirmed again.
	 */
	private reconciled(e: IEntry): void {
		this.reportOnce(e.id, T.leftChain);
		if (!e.confirmed)
			this.contained(e.id, (): void => this.deps.parking(e.id, false));
		this.rebroadcast(e);
		this.retract(e);
	}

	/**
	 * The candidate as this side holds it signed, once per process (6.3,
	 * v1.1 item 9); a side with none sends nothing, and none goes once its
	 * stuck row is on disk, since one of its inputs is spent 6 deep (#2151
	 * Step 6c2, v1.1 item 9). A stuck read that throws counts as none.
	 */
	private rebroadcast(e: IEntry): void {
		if (e.rebroadcast) return;
		e.rebroadcast = true;
		let raw: string | undefined;
		try {
			const r = this.readers().reconciledConversion(e.id);
			if (r?.stuck && r.candidate === e.terms.txid) return;
		} catch {
			// Sent as before.
		}
		try {
			raw = this.readers().conversionOfFunding(e.id, e.terms.txid)?.transaction;
		} catch {
			raw = undefined;
		}
		if (raw)
			this.contained(
				e.id,
				(): void => this.deps.broadcast?.(Buffer.from(raw!, 'hex'))
			);
	}

	/**
	 * The host's retraction at our last lock block, once per block per
	 * process (6.3): after a confirmation of that block still in flight
	 * (v1.1 item 2), off the entry's chain, so neither the watcher nor the
	 * rebroadcast waits on it. It counts as done only when it resolved with
	 * the entry's ticket unchanged; a throw is reported once and the next
	 * observation asks again.
	 */
	private retract(e: IEntry): void {
		let local: { blockHash: string; height: number } | undefined;
		try {
			local = this.lastLocal(e);
		} catch {
			return;
		}
		if (!local) return;
		const block = local.blockHash;
		if (e.retracted === block || e.retracting === block) return;
		e.retracting = block;
		const ticket = e.ticket;
		const host = this.deps.host();
		const confirming =
			e.confirmation?.block === block ? e.confirmation.promise : undefined;
		void (async (): Promise<void> => {
			try {
				if (confirming)
					await confirming.then(
						(): void => undefined,
						(): void => undefined
					);
				if (typeof host?.retractConversionFunding !== 'function')
					throw new Error(T.noHost);
				// Built after the wait: an observation during it bumps the ticket,
				// which would end a context made before.
				await host.retractConversionFunding(
					this.context(e, block, local.height)
				);
				if (ticket === e.ticket) e.retracted = block;
			} catch (error) {
				this.reportOnce(e.id, T.retractFailed + message(error));
			} finally {
				if (e.retracting === block) e.retracting = undefined;
			}
		})();
	}

	/**
	 * 4.2, then 4.3: the attempt record's close, then the host's
	 * confirmation. `attempt` counts the confirmations one observation led to
	 * (#2312).
	 */
	private derived(
		e: IEntry,
		local: { blockHash: string; height: number },
		attempt = 1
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
		if (e.confirming === local.blockHash) {
			e.unasked = e.ticket;
			return;
		}
		// Before `confirming` is set: the context reads the store, and a throw
		// after it would keep the host from being asked again.
		const ctx = this.context(e, local.blockHash, local.height);
		const ticket = e.ticket;
		e.confirming = local.blockHash;
		const host = this.deps.host();
		// The confirmation in flight, which a retraction of its block waits
		// for (#2151 Step 5b, v1.1 item 2).
		const confirmation = {
			block: local.blockHash,
			promise: (async (): Promise<void> => {
				if (typeof host?.confirmConversionFunding !== 'function')
					throw new Error(T.noHost);
				await host.confirmConversionFunding(ctx);
			})()
		};
		e.confirmation = confirmation;
		void (async (): Promise<void> => {
			try {
				await confirmation.promise;
			} catch (error) {
				if (e.confirmation === confirmation) e.confirmation = undefined;
				if (e.confirming === local.blockHash) e.confirming = undefined;
				// Refused only because newer observations ended the context during
				// the call: the newest of them, if it is done and still current,
				// found this call out and asked for nothing, so its confirmation
				// is asked for now, not at the next observation, a bounded number
				// of times (#2312). One still running asks when it is done, and
				// this refusal is reported below. Any other refusal stands.
				if (
					attempt < CONFIRM_ATTEMPTS &&
					message(error).endsWith(HOST_LOCK_MOVED) &&
					e.ticket !== ticket &&
					e.unasked === e.ticket &&
					e.sample?.current()
				) {
					this.derived(e, local, attempt + 1);
					return;
				}
				this.reportOnce(e.id, T.confirmFailed + message(error));
				return;
			}
			if (e.confirmation === confirmation) e.confirmation = undefined;
			// A confirmation that lands after a retraction of its block: the
			// next observation retracts again (v1.1 item 2).
			if (e.retracted === local.blockHash) e.retracted = undefined;
			await this.run(e, (): Promise<void> => this.writeConfirmed(e, local));
		})().catch((error: unknown): void => {
			if (e.confirming === local.blockHash) e.confirming = undefined;
			this.reportOnce(e.id, message(error));
		});
	}

	/**
	 * `conversion-confirmed` (4.3), on the entry's chain, while the lock is
	 * still adopted on that block. Then our lock once on this connection and
	 * the transport's step (4.5). Since #2151 Step 5b (6.1) the entry stays,
	 * confirmed, so a later reorganisation is observed.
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
		e.confirmed = true;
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

	/**
	 * The peer locked `txid` (its splice_locked, or its TLV 5 naming the
	 * candidate, section 7). A confirmed entry takes nothing (#2151 Step 5b,
	 * v1.1 item 6): no suspend, no ticket and no observation.
	 */
	peerLocked(id: string, peer: string, txid: string): boolean {
		const e = this.entries.get(key(id, txid));
		if (!e || e.source.peer !== peer || e.confirmed) return false;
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
				sample.current,
				sample.tip
			).then(undefined, (error: unknown): void =>
				this.reportOnce(id, message(error))
			);
		return true;
	}

	/**
	 * Whether our TLV 5 names the candidate (4.6, v2.1 item 4): our `local`
	 * is written, and the peer has not locked. Once confirmed the record's
	 * funding is the channel's, and the entry reads as none here.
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

	/** A new connection: our lock may go again, once on it (section 7); a confirmed entry only forgets its send (#2151 Step 5b, v1.1 item 6). */
	async reconnected(peer: string): Promise<void> {
		for (const e of [...this.entries.values()])
			if (e.source.peer === peer) {
				e.sent = undefined;
				if (e.confirmed) continue;
				const sample = e.sample;
				if (sample?.current())
					await this.observe(
						e.id,
						e.terms.txid,
						sample.height,
						sample.prove,
						sample.current,
						sample.tip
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
