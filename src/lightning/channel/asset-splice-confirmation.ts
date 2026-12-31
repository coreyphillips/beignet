import {
	AssetSpliceTipChangedError,
	type IAssetSpliceInclusionRecovery
} from '../chain/asset-splice-inclusion';
import { channelTypeRecordsOf } from '../storage/final-channel-type';
import { decodeSpliceLockedMessage } from '../message/splice';
import {
	publishableAssetSpliceEvidence,
	type AssetSpliceExitEvent,
	type IAssetSpliceExitProofs
} from '../storage/asset-splice-exit-proofs';
import type { IFinalJournalHead } from '../storage/final-device-journal';
import {
	DEEP_BLOCKS,
	underMainnetRules
} from '../storage/final-wallet-network';
import type { SqliteStorage } from '../storage/sqlite-storage';
import { AssetHostVerify } from './asset-host-verify';
import type { IFinalFundingReference } from './final-splice-candidate';
import {
	AssetSpliceLock,
	type IAssetSpliceAnchor,
	type IAssetSpliceLockEvent,
	type IAssetSpliceLockTerms
} from './asset-splice-lock';

export interface IWalletSpliceLock {
	channelId: string;
	finalDigest: string;
	fundingTxid: string;
	fundingOutputIndex: number;
	localBlockHash?: string;
	peerFundingTxid?: string;
	adopted: boolean;
	needsReconciliation: boolean;
}
export interface IAssetSpliceConfirmation {
	channelId: string;
	finalDigest: string;
	fundingTxid: string;
	fundingOutputIndex: number;
	blockHash: string;
	blockHeight: number;
	currentLock(): IWalletSpliceLock | undefined;
}
export interface IAssetSpliceConfirmationProvider {
	/** Check the splice's funding at its block. Asked at each observation until a close of the channel is 6 deep and no import or retraction is owed, but not again while it works: its answer is the newest observation's that finds the splice in that block. A throw is a refusal, asked again at the next observation, or at once if a new tip came during the call; one whose `code` is `ERR_BEIGNET_LN_RECOVERY`, or whose message names it, is final for the channel in this process: it is reported once and no splice of the channel is verified again (#2319). */
	verifySpliceFunding(ctx: IAssetSpliceConfirmation): Promise<void>;
	/** At adoption: import the splice's confirmed proofs at the lock block. An answer means the import is done. It is asked again on each start, and at later observations until it answers in this process, so it must be idempotent per final digest and block hash. A throw is a refusal, asked again at the next observation; one whose message ends with "Original device lock disagrees with the candidate or chain", because a newer observation ended the context's `currentLock()` during the call, is asked again at once by that observation, a bounded number of times, or once an asset update in progress ends (#2344). One ends it that finds the splice's output spent, or unspent again; after a tip not known to build on the last, or an observation that no longer finds the splice in the block, it answers nothing until one does; the others leave it, however long the call takes. A host that looks at it and writes in the same turn never has to undo the write itself: `retractSpliceFunding` follows if the splice has left the block. */
	confirmSpliceFunding(ctx: IAssetSpliceConfirmation): Promise<void>;
	retractSpliceFunding(ctx: IAssetSpliceConfirmation): Promise<void>;
}
export type AssetSpliceInclusionLookup = (
	height: number,
	recovery: IAssetSpliceInclusionRecovery
) => Promise<IAssetSpliceAnchor>;
export type AssetSpliceParentLookup = (
	parent: IFinalFundingReference,
	recovery: IAssetSpliceInclusionRecovery
) => Promise<boolean>;
interface LockEvent {
	kind: 'asset-splice-lock';
	event: IAssetSpliceLockEvent;
	blockHeight?: number;
}
interface ImportedRecord {
	kind: 'asset-splice-imported';
	txid?: string;
	blockHash?: string;
	finalDigest?: string;
}
/**
 * One channel's lock and import records, as read at its journal's head
 * (#2338). Frozen: only this class reads them.
 */
interface JournalView {
	head: IFinalJournalHead;
	records: readonly (LockEvent | ImportedRecord)[];
}
/** A record and everything in it, frozen. */
function frozen<T>(value: T): T {
	if (value && typeof value === 'object' && !Object.isFrozen(value)) {
		for (const v of Object.values(value)) frozen(v);
		Object.freeze(value);
	}
	return value;
}
interface Entry {
	terms: IAssetSpliceLockTerms;
	peer: string;
	parent: string;
	parentFunding: IFinalFundingReference;
	mempoolParentCurrent?: () => boolean;
	lock: AssetSpliceLock;
	ticket: number;
	/** The last result, and the ticket of the check that proved it. */
	verified?: { blockHash: string; height: number; ticket: number };
	mined?: boolean;
	/** The block the last lookup found the splice in, while each new tip is known to build on the last (#2319), and whether a scan has it elsewhere since. */
	anchored?: { blockHash: string; height: number; left?: true };
	/** Whether the last scan found the splice's output unspent, so any close still recorded for the channel is stale (#2319). */
	unspent?: boolean;
	/** How often a scan found that otherwise than the one before. */
	turns: number;
	hostVerify: AssetHostVerify;
	/** The highest tip an observation came at (#2417): a lower one is a lagging server's. At a start, the tip our own lock saw. */
	tip: number;
	/** The last tip that found the splice on our lock's block at the lock's depth, or at a start the tip our own lock saw. */
	sighting: number;
	/** The tip of the first absence since that counts. */
	absent?: number;
	/** `LEFT_OUT` was reported. */
	leftOut?: boolean;
	sample?: {
		height: number;
		prove: AssetSpliceInclusionLookup;
		current: () => boolean;
		tip: number;
	};
	imported?: string;
	retracted?: string;
	sent?: string;
	/** The import, out or answered, and the asks its burst of crossing observations made, this one included (#2344). */
	importing?: { block: string; pending: Promise<void>; attempt: number };
}
const key = (channel: string, txid: string) => channel + '/' + txid;
/** Lookups of one observation when each fails only because the tip moved (#2286). */
const TIP_CHANGED_ATTEMPTS = 3;
/**
 * How a host's refusal ends, after any error code of its own, when the
 * context's `currentLock()` no longer answers as the call needs: the text
 * the conversion lock reads too (#2312, #2344).
 */
const HOST_LOCK_MOVED =
	'Original device lock disagrees with the candidate or chain';
/**
 * The most imports one burst of crossing observations leads to (#2344): a
 * restart's burst is a few observations of each splice (the watcher's
 * start, the reconnect, the peer's lock, an update's retry), each able to
 * cross one call.
 */
const CONFIRM_ATTEMPTS = 5;
/** An adopted splice's absence once our lock's block is too deep for a reorganisation, under the rules for real blocks (#2417). */
const LEFT_OUT =
	'Asset splice funding locked 144 or more blocks ago but the server does not list it';
/** The code of a host's refusal to verify a restored channel, which only recovers (#2319). */
const HOST_RECOVERY = 'ERR_BEIGNET_LN_RECOVERY';
const message = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);
/** Matched whole: a longer code that starts with this one is another refusal. */
const isRecoveryRefusal = (error: unknown): boolean =>
	(error as { code?: unknown } | undefined)?.code === HOST_RECOVERY ||
	new RegExp(`\\b${HOST_RECOVERY}\\b`).test(message(error));

/** Bearer of no funding keys. Peer locks and wallet imports are bound to each original-device funding receipt. */
export class AssetSpliceConfirmationCoordinator {
	private entries = new Map<string, Entry>();
	/** Each channel's view, while it has an entry (#2338). */
	private views = new Map<string, JournalView>();
	/** Each restored channel's Recovery refusal, thrown in place of asking the host again (#2319). */
	private recovery = new Map<string, { error: unknown; reported: boolean }>();
	constructor(
		private readonly store: SqliteStorage,
		private readonly wallet:
			| Partial<IAssetSpliceConfirmationProvider>
			| undefined,
		private readonly watch: (
			id: string,
			funding: IFinalFundingReference,
			depth: number
		) => void,
		private readonly send: (peer: string, raw: Buffer) => void,
		private readonly adopted?: (id: string, txid: string) => void,
		/** Whether a close seen for the channel spends this funding outpoint (`txid:index`). */
		private readonly closedBy?: (id: string, outpoint: string) => boolean,
		/**
		 * A settle landed a splice's import, which changes what the channel's
		 * depth gate reads (#2333): the first import, or one the journal
		 * already held and the wallet confirmed again, as after a restart.
		 * Told after our own lock is sent. Never throws.
		 */
		private readonly imported?: (id: string) => void,
		/**
		 * Whether the chain watcher is checking this funding outpoint
		 * (`txid:index`) now, with no failure yet. A check ends the last
		 * sample when it starts, before it observes here (#2304).
		 */
		private readonly checking?: (id: string, outpoint: string) => boolean,
		/**
		 * Whether a close of the channel is at its depth and does not spend
		 * `parent` (`txid:index`), the funding a splice spends (#2319). A splice
		 * found in a block shows that a close of its own parent is stale.
		 */
		private readonly closedAtDepth?: (id: string, parent: string) => boolean
	) {}

	private walletAction(
		method: keyof IAssetSpliceConfirmationProvider,
		ctx: IAssetSpliceConfirmation
	): Promise<void> {
		const action = this.wallet?.[method];
		if (!action) throw new Error('Splice proof wallet is unavailable');
		return action.call(this.wallet, ctx);
	}
	private async verifyFunding(ctx: IAssetSpliceConfirmation): Promise<void> {
		const id = ctx.channelId;
		if (!this.recovery.has(id))
			try {
				return await this.walletAction('verifySpliceFunding', ctx);
			} catch (error) {
				if (!isRecoveryRefusal(error)) throw error;
				if (!this.recovery.has(id))
					this.recovery.set(id, { error, reported: false });
			}
		throw this.recovery.get(id)!.error;
	}
	/** Throw the channel's Recovery refusal, the first time only. */
	private reportRecovery(id: string): void {
		const held = this.recovery.get(id);
		if (!held || held.reported) return;
		held.reported = true;
		throw held.error;
	}

	/**
	 * The channel's lock and import records (#2338): the journal is verified
	 * on every call as a whole read verifies it, but only the records after
	 * the head held here are returned, and the view starts over from every
	 * record when the journal no longer extends that head.
	 */
	private view(id: string): JournalView {
		const held = this.views.get(id);
		const tail = this.store.readAssetSpliceJournalAfter<
			LockEvent | ImportedRecord
		>(id, held?.head);
		const added = tail.records.filter(
			(r): boolean =>
				r.kind === 'asset-splice-lock' || r.kind === 'asset-splice-imported'
		);
		const view: JournalView = {
			head: { sequence: tail.sequence, hash: tail.hash },
			records:
				held && tail.after === held.head.sequence
					? [...held.records, ...added.map(frozen)]
					: added.map(frozen)
		};
		this.views.set(id, view);
		return view;
	}
	private events(terms: IAssetSpliceLockTerms) {
		const { head, records } = this.view(terms.channelId);
		const locks = records.filter(
			(v): v is LockEvent =>
				v.kind === 'asset-splice-lock' && v.event.terms.txid === terms.txid
		);
		return { head, locks };
	}
	private register(e: IAssetSpliceExitProofs, peer: string): void {
		const b = e.candidate,
			id = e.channelId;
		const terms = {
			channelId: id,
			txid: b.fundingTxid,
			outputIndex: b.outputIndex,
			finalDigest: e.finalDigest,
			minimumDepth: e.minimumDepth
		};
		const k = key(id, terms.txid);
		const existing = this.entries.get(k);
		if (existing) {
			if (
				existing.terms.finalDigest !== terms.finalDigest ||
				existing.terms.outputIndex !== terms.outputIndex ||
				existing.terms.minimumDepth !== terms.minimumDepth
			)
				throw new Error('Conflicting watch for the same splice funding');
			return;
		}
		const parent = e.parent.fundingTxid + ':' + e.parent.outputIndex;
		const entry: Entry = {
			terms,
			peer,
			parent,
			parentFunding: e.parent.funding,
			ticket: 0,
			turns: 0,
			hostVerify: new AssetHostVerify(),
			tip: 0,
			sighting: 0,
			lock: new AssetSpliceLock(
				terms,
				{
					read: () => this.events(terms).locks.map((v) => v.event),
					append: (event, expectedLength) => {
						const { head, locks } = this.events(terms);
						if (locks.length !== expectedLength)
							throw new Error('Asset splice lock history changed');
						if (
							event.kind === 'adopt' &&
							[...this.entries.values()].some(
								(other) =>
									other !== entry &&
									other.terms.channelId === id &&
									other.parent === parent &&
									other.lock.state().adopted
							)
						)
							throw new Error(
								'A competing splice already adopted this funding input'
							);
						const height = entry.sample?.height;
						this.store.appendAssetSpliceEvent(id, head, {
							kind: 'asset-splice-lock',
							event,
							...(event.kind === 'local' && { blockHeight: height })
						});
					}
				},
				async (_terms, anchor) => {
					const { sample, ticket } = entry;
					if (
						!sample?.current() ||
						!(await entry.hostVerify.hear(
							anchor.blockHash,
							sample.tip,
							(): boolean => ticket === entry.ticket && sample.current(),
							(stands): Promise<void> =>
								this.verifyFunding(
									this.context(entry, anchor.blockHash, sample.height, stands)
								)
						))
					)
						throw new Error('Asset splice chain observation expired');
				},
				() => !this.store.assetSpliceUpdateHead(id).inProgress
			)
		};
		const local = this.localBlock(entry);
		if (local)
			entry.tip = entry.sighting = local.height + terms.minimumDepth - 1;
		this.entries.set(k, entry);
		try {
			this.watch(id, b.funding, terms.minimumDepth);
		} catch (err) {
			this.entries.delete(k);
			throw err;
		}
	}

	/**
	 * Register the current asset era's publishable splices (#2151 Step
	 * 5c2b1, section 6): the opening's with no record, an asset record's own
	 * by the era rule from its funding, and none for a plain record. A
	 * channel's entries of an earlier era go first, as a start drops them, so
	 * a call once a record adopted a conversion leaves none of them to ask
	 * the wallet, send `splice_locked` or write a lock row (v1.1 item 18).
	 */
	restore(id?: string): void {
		if (!this.store.canSpliceDualFundedAssets) return;
		for (const channel of id
			? [id]
			: this.store.loadFinalOpenings().map((c) => c.channelId)) {
			const session = this.store.loadFinalOpeningSession(channel);
			if (!session) continue;
			const record = channelTypeRecordsOf(this.store, channel).at(-1);
			const rows = record
				? record.type === 'asset'
					? this.store.loadAssetEraRows(channel, record.funding)
					: []
				: session.assetEvidence
				? this.store.readAssetSpliceJournal<AssetSpliceExitEvent>(channel)
						.records
				: [];
			const era = publishableAssetSpliceEvidence(rows, channel);
			for (const [k, e] of this.entries)
				if (
					e.terms.channelId === channel &&
					!era.some((r): boolean => r.candidate.fundingTxid === e.terms.txid)
				)
					this.entries.delete(k);
			for (const e of era) this.register(e, session.peer);
			if (!this.hasChannel(channel)) this.views.delete(channel);
		}
	}
	suspend(id: string, txid: string): void {
		const e = this.entries.get(key(id, txid));
		if (!e) return;
		++e.ticket;
		e.lock.suspend();
		e.verified = undefined;
		e.sample = undefined;
		e.mined = false;
	}
	/** The tip can belong to a replacement chain, which can hold a splice in another block. */
	tipUnlinked(): void {
		for (const e of this.entries.values()) e.anchored = undefined;
	}
	hasChannel(id: string): boolean {
		for (const e of this.entries.values())
			if (e.terms.channelId === id) return true;
		return false;
	}
	has(id: string, txid: string): boolean {
		return this.entries.has(key(id, txid));
	}
	mempoolCloseParents(id: string): Set<string> {
		const parents = new Set<string>();
		for (const e of this.entries.values())
			if (e.terms.channelId === id && e.mempoolParentCurrent?.())
				parents.add(e.parent);
		return parents;
	}
	/** Identify a spend of our watched funding before classifying a unilateral close. */
	fundingSpend(
		id: string,
		spendingTxid: string,
		inputs: readonly string[]
	): 'splice' | 'close' | undefined {
		const child = this.entries.get(key(id, spendingTxid));
		if (child && inputs.includes(child.parent)) return 'splice';
		for (const entry of this.entries.values()) {
			if (entry.terms.channelId !== id) continue;
			if (
				inputs.includes(entry.parent) ||
				inputs.includes(entry.terms.txid + ':' + entry.terms.outputIndex)
			)
				return 'close';
		}
		return undefined;
	}
	hasCurrentInclusion(id: string, txid: string, height?: number): boolean {
		const entry = this.entries.get(key(id, txid));
		return (
			!!entry?.mined &&
			!!entry.sample?.current() &&
			(height === undefined || entry.sample.height === height)
		);
	}
	/**
	 * Whether the newest check itself proved this splice, the wallet's answer
	 * about its block included. `status().available` can still rest on the
	 * check before it, and an asset update must not sign on that (#2304).
	 */
	hasCurrentProof(id: string, txid: string, height?: number): boolean {
		const entry = this.entries.get(key(id, txid));
		return (
			!!entry?.verified &&
			entry.verified.ticket === entry.ticket &&
			this.hasCurrentInclusion(id, txid, height)
		);
	}
	status(id: string, txid: string) {
		const e = this.entries.get(key(id, txid));
		if (!e) return;
		const state = e.lock.state();
		return {
			...state,
			available:
				state.adopted &&
				!state.needsReconciliation &&
				!!e.verified &&
				e.imported === e.verified.blockHash &&
				(!!e.sample?.current() ||
					!!this.checking?.(id, txid + ':' + e.terms.outputIndex))
		};
	}
	/** Its lock answers while the call `stands`, by default (a retraction) until the next observation. */
	private context(
		e: Entry,
		blockHash: string,
		blockHeight: number,
		stands?: () => boolean
	): IAssetSpliceConfirmation {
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
			currentLock: () => {
				if (
					!(stands
						? stands()
						: e.ticket === ticket && (!e.sample || e.sample.current())) ||
					this.entries.get(key(t.channelId, t.txid)) !== e
				)
					return;
				const h = e.lock.state(),
					local = this.localBlock(e);
				// Also when the splice is in the call's block again: it is taken back.
				if (stands && h.needsReconciliation) return;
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
	private localBlock(e: Entry) {
		const locals = this.events(e.terms).locks.filter(
			(r) => r.event.kind === 'local'
		);
		const last = locals[locals.length - 1];
		return last?.event.kind === 'local' && last.blockHeight
			? { blockHash: last.event.blockHash, height: last.blockHeight }
			: undefined;
	}
	/**
	 * Whether an absence reaches the lock, where it takes an adopted splice back
	 * for good: the second at a rising tip above the last sighting (#2417), as a
	 * conversion's does. One answer without the splice only makes it wait.
	 */
	private absenceCounts(e: Entry, tip: number, lower: boolean): boolean {
		const { adopted, needsReconciliation } = e.lock.state();
		if (!adopted || needsReconciliation) return true;
		if (lower || tip <= e.sighting) return false;
		e.absent ??= tip;
		if (tip <= e.absent) return false;
		// Too deep for a reorganisation: the server leaves it out, unless it left
		// the chain while the wallet was away.
		const local = this.localBlock(e);
		if (
			!local ||
			tip - local.height < DEEP_BLOCKS ||
			!underMainnetRules(this.store)
		)
			return true;
		if (e.leftOut) return false;
		e.leftOut = true;
		throw new Error(LEFT_OUT);
	}
	/** The splice on our lock's block at the lock's depth: absences count from here (#2417). */
	private sighted(e: Entry, anchor: IAssetSpliceAnchor, tip: number): void {
		if (
			!(anchor.confirmations >= e.terms.minimumDepth) ||
			this.localBlock(e)?.blockHash !== anchor.blockHash
		)
			return;
		e.sighting = Math.max(e.sighting, tip);
		// An older view does not take back what a newer one left out.
		if (e.absent !== undefined && tip >= e.absent) e.absent = undefined;
	}
	/**
	 * Whether an adopted splice's anchor is only a lagging server's view (#2417):
	 * our lock's block with too few confirmations or below a tip that left the
	 * splice out, or another at a lower tip.
	 */
	private lagging(
		e: Entry,
		anchor: IAssetSpliceAnchor,
		lower: boolean
	): boolean {
		const { adopted, needsReconciliation } = e.lock.state();
		if (!adopted || needsReconciliation) return false;
		return this.localBlock(e)?.blockHash === anchor.blockHash
			? !(anchor.confirmations >= e.terms.minimumDepth) ||
					e.absent !== undefined
			: lower;
	}
	/** Whether the host is still owed an import, or a retraction of one from another block. */
	private hostOwed(e: Entry): boolean {
		const id = e.terms.channelId,
			h = e.lock.state(),
			local = this.localBlock(e);
		if (!local) return false;
		if (h.needsReconciliation) return e.retracted !== local.blockHash;
		if (!h.adopted) return false;
		if (e.anchored?.blockHash !== local.blockHash) return true;
		return (
			e.imported !== local.blockHash &&
			!this.recovery.has(id) &&
			!this.store.assetSpliceUpdateHead(id).inProgress
		);
	}
	/**
	 * A closed channel's splice has nothing left to prove, but the claims of
	 * the close can need an import the host has not answered yet (#2319).
	 */
	private closeSettled(e: Entry): boolean {
		return (
			!e.unspent &&
			!!this.closedAtDepth?.(e.terms.channelId, e.parent) &&
			!this.hostOwed(e)
		);
	}
	private async settled(e: Entry, ticket: number): Promise<void> {
		const h = e.lock.state(),
			local = this.localBlock(e);
		if (!local) return;
		if (h.needsReconciliation) {
			if (e.retracted === local.blockHash) return;
			await this.walletAction(
				'retractSpliceFunding',
				this.context(e, local.blockHash, local.height)
			);
			if (ticket === e.ticket) e.retracted = local.blockHash;
			return;
		}
		const wire = e.lock.outboundLock();
		if (!wire || !e.verified) return;
		let landed = false;
		if (
			h.adopted &&
			e.imported !== local.blockHash &&
			!this.store.assetSpliceUpdateHead(e.terms.channelId).inProgress
		) {
			const active = e.importing;
			let attempt = 1,
				answered = false;
			// A restore that drops the entry (an era a conversion ended) moves
			// no ticket, so the waiter reads it here, as the conversion lock's
			// writeConfirmed does (#2344).
			const registered = (): boolean =>
				this.entries.get(key(e.terms.channelId, e.terms.txid)) === e;
			if (active) {
				try {
					await active.pending;
					// The host answered, and nothing landed that yet. If this
					// observation is still the newest and current, it does so below
					// rather than asking again (#2344).
					answered = true;
				} catch (error) {
					// Refused only because a newer observation ended the call's
					// context. This one began during the call and waited for it, so
					// if it is still the newest and current, it asks again now, not
					// at the next observation, a bounded number of times and not
					// while an update is in progress (#2344). Any other refusal
					// stands, and is this observation's to report.
					if (
						ticket !== e.ticket ||
						!registered() ||
						active.attempt >= CONFIRM_ATTEMPTS ||
						!message(error).endsWith(HOST_LOCK_MOVED) ||
						!e.sample?.current() ||
						this.store.assetSpliceUpdateHead(e.terms.channelId).inProgress
					)
						throw error;
					attempt = active.attempt + 1;
				}
				if (ticket !== e.ticket || !registered()) return;
			}
			if (e.imported !== local.blockHash) {
				if (!answered) {
					const { turns } = e;
					const pending = this.walletAction(
						'confirmSpliceFunding',
						this.context(
							e,
							local.blockHash,
							local.height,
							// Whatever began since, while the splice is known to be there.
							(): boolean =>
								e.anchored?.blockHash === local.blockHash &&
								!e.anchored.left &&
								e.absent === undefined &&
								e.turns === turns
						)
					);
					const task = { block: local.blockHash, pending, attempt };
					e.importing = task;
					try {
						await pending;
					} catch (error) {
						if (e.importing === task) e.importing = undefined;
						throw error;
					}
				}
				if (
					ticket !== e.ticket ||
					!e.sample?.current() ||
					e.lock.state().needsReconciliation
				)
					return;
				const { channelId, txid, finalDigest } = e.terms;
				const { head, records } = this.view(channelId);
				if (
					!records.some(
						(r) =>
							r.kind === 'asset-splice-imported' &&
							r.txid === txid &&
							r.blockHash === local.blockHash &&
							r.finalDigest === finalDigest
					)
				) {
					this.store.appendAssetSpliceEvent(channelId, head, {
						kind: 'asset-splice-imported',
						txid,
						blockHash: local.blockHash,
						finalDigest
					});
					e.imported = local.blockHash;
					this.adopted?.(channelId, txid);
				} else e.imported = local.blockHash;
				landed = true;
			}
		}
		if (
			ticket === e.ticket &&
			e.sample?.current() &&
			e.sent !== local.blockHash
		) {
			this.send(e.peer, wire);
			e.sent = local.blockHash;
		}
		// Whichever observation asked the import, the gate is evaluated at its
		// answer: no report need follow it (#2333). A settle that found the
		// import in place, or one a later observation superseded, tells nothing.
		if (landed && ticket === e.ticket) this.imported?.(e.terms.channelId);
	}
	async observe(
		id: string,
		txid: string,
		height: number | undefined,
		prove: AssetSpliceInclusionLookup,
		current: () => boolean,
		proveMempoolParent?: AssetSpliceParentLookup,
		/** What a scan read. Absent when its sample is proved again. */
		unspent?: boolean,
		/** The chain watcher's tip (#2417). Absent, the highest seen. */
		seenAt?: number,
		/** Told once the chain's part is read, before a wait for the wallet host. */
		proved?: () => void
	): Promise<void> {
		const e = this.entries.get(key(id, txid));
		if (!e || !current()) return;
		if (unspent !== undefined && unspent !== e.unspent) {
			e.unspent = unspent;
			e.turns++;
			e.hostVerify.end();
		}
		const tip = seenAt ?? e.tip;
		const lower = tip < e.tip;
		if (!lower) e.tip = tip;
		const ticket = ++e.ticket;
		const fresh = (): boolean => ticket === e.ticket && current();
		e.lock.suspend();
		// What the last check proved stands while this one proves the same
		// height again, so an adopted splice stays available (#2304). A failure
		// or another block takes it back. An asset update does not sign on it:
		// it waits for this check's own proof (`hasCurrentProof`).
		if (e.verified?.height !== height) e.verified = undefined;
		e.mined = false;
		e.mempoolParentCurrent = undefined;
		e.sample =
			height && height > 0 ? { height, prove, current, tip } : undefined;
		// An import's lock answers nothing until a lookup finds the splice there again.
		if (e.anchored && e.anchored.height !== e.sample?.height)
			e.anchored.left = true;
		if (!e.sample) {
			if (this.absenceCounts(e, tip, lower)) await e.lock.observe(null);
			if (!fresh()) return;
			// The host has something to take back of an adopted splice only.
			if (e.lock.state().adopted) proved?.();
			await this.settled(e, ticket);
			if (
				(height === 0 || height === -1) &&
				proveMempoolParent &&
				fresh() &&
				!e.lock.state().adopted
			) {
				const confirmed = await proveMempoolParent(e.parentFunding, {
					store: this.store,
					channelId: id,
					finalDigest: e.terms.finalDigest
				});
				if (confirmed && fresh()) e.mempoolParentCurrent = fresh;
			}
			return;
		}
		// Read at each observation, so a reorg of the close resumes the checks.
		// A tip not known to build on the last one can have moved the splice to
		// another block, or made the recorded close stale, so its block is
		// looked up again first.
		if (e.anchored?.height === e.sample.height && this.closeSettled(e)) {
			e.verified = undefined;
			if (e.absent !== undefined && tip >= e.absent) e.absent = undefined;
			return this.reportRecovery(id);
		}
		// A failed lookup clears the verified result, so one that fails only
		// because the tip moved under it is asked again at once, a bounded
		// number of times, rather than leaving the channel unavailable until
		// the next check (#2286). Any other failure stands. One that a newer
		// check superseded clears nothing: that check decides.
		const recovery = {
			store: this.store,
			channelId: id,
			finalDigest: e.terms.finalDigest
		};
		let anchor: IAssetSpliceAnchor;
		for (let attempt = 1; ; attempt++) {
			try {
				anchor = await prove(e.sample.height, recovery);
				break;
			} catch (error) {
				if (
					!(error instanceof AssetSpliceTipChangedError) ||
					attempt >= TIP_CHANGED_ATTEMPTS ||
					!fresh()
				) {
					if (fresh()) e.verified = undefined;
					throw error;
				}
			}
		}
		if (!fresh()) return;
		if (anchor.txid !== txid || anchor.blockHash !== e.verified?.blockHash)
			e.verified = undefined;
		if (anchor.txid !== txid)
			throw new Error('Verified chain transaction differs from splice funding');
		e.anchored = { blockHash: anchor.blockHash, height: e.sample.height };
		e.mined =
			/^[0-9a-f]{64}$/.test(anchor.blockHash) &&
			Number.isSafeInteger(anchor.confirmations) &&
			anchor.confirmations > 0;
		this.sighted(e, anchor, tip);
		// A close seen spending this candidate's output before the splice
		// locks leaves nothing to lock: the wallet would refuse to verify the
		// spent funding on every block. A reorg or eviction that leaves the
		// output unspent clears the close, and the next observation verifies.
		if (
			!e.lock.state().adopted &&
			this.closedBy?.(id, e.terms.txid + ':' + e.terms.outputIndex)
		)
			return;
		// Found in the same block: the host has nothing new to verify.
		if (this.closeSettled(e)) {
			e.verified = undefined;
			return this.reportRecovery(id);
		}
		if (this.lagging(e, anchor, lower)) {
			e.verified = undefined;
			return;
		}
		proved?.();
		try {
			await e.lock.observe(anchor).catch((error): never => {
				if (fresh()) e.verified = undefined;
				throw error;
			});
			if (!fresh()) return;
			// Also the sighting that wrote our lock.
			this.sighted(e, anchor, tip);
			e.verified = e.lock.outboundLock()
				? { blockHash: anchor.blockHash, height: e.sample.height, ticket }
				: undefined;
			await this.settled(e, ticket);
		} catch (error) {
			if (!fresh()) return;
			if (this.recovery.get(id)?.error === error)
				return this.reportRecovery(id);
			throw error;
		}
	}
	async receive(peer: string, raw: Buffer): Promise<boolean> {
		if (raw.length !== 64) return false;
		const msg = decodeSpliceLockedMessage(raw);
		const id = msg.channelId.toString('hex'),
			txid = msg.fundingTxid!.reverse().toString('hex');
		const e = this.entries.get(key(id, txid));
		if (!e || e.peer !== peer) return false;
		const sample = e.sample;
		e.lock.suspend();
		++e.ticket;
		await e.lock.peerLocked(txid);
		if (sample?.current()) await this.again(e, sample);
		return true;
	}
	/** Prove a sample again, at the tip it was taken at. */
	private again(e: Entry, s: NonNullable<Entry['sample']>): Promise<void> {
		const { channelId, txid } = e.terms;
		return this.observe(
			channelId,
			txid,
			s.height,
			s.prove,
			s.current,
			undefined,
			undefined,
			s.tip
		);
	}
	/** Complete a crossing lock only after the update batch and its revocations are durable. */
	async retry(id: string): Promise<void> {
		if (this.store.assetSpliceUpdateHead(id).inProgress) return;
		for (const e of this.entries.values()) {
			if (e.terms.channelId !== id) continue;
			const lock = e.lock.state();
			// A completed update can release a deferred lock or wallet import.
			// An imported generation still follows its independent chain watch.
			if (
				!lock.peerLocked ||
				(lock.adopted && e.imported && !lock.needsReconciliation)
			)
				continue;
			const sample = e.sample;
			if (sample?.current()) await this.again(e, sample);
		}
	}
	/**
	 * Prove each of the peer's splices again, in turn. `ended` is told at
	 * each one's own end, proved or not, so what waits for one never waits
	 * for the next one's lookup (#2304).
	 */
	async reconnected(
		peer: string,
		ended: (id: string, txid: string) => void
	): Promise<void> {
		for (const e of this.entries.values())
			if (e.peer === peer) {
				e.sent = undefined;
				const { channelId, txid } = e.terms;
				const sample = e.sample;
				try {
					// Awaited with nothing to prove too, so `ended` never runs
					// inside the caller's turn.
					await (sample?.current() ? this.again(e, sample) : undefined);
				} finally {
					ended(channelId, txid);
				}
			}
	}
	disconnected(peer: string): void {
		// The independent chain watch still establishes which funding can be spent offline.
		for (const e of this.entries.values())
			if (e.peer === peer) e.sent = undefined;
	}
}
