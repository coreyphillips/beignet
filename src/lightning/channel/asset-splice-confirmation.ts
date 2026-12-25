import type { IAssetSpliceInclusionRecovery } from '../chain/asset-splice-inclusion';
import { channelTypeRecordsOf } from '../storage/final-channel-type';
import { decodeSpliceLockedMessage } from '../message/splice';
import {
	publishableAssetSpliceEvidence,
	type AssetSpliceExitEvent,
	type IAssetSpliceExitProofs
} from '../storage/asset-splice-exit-proofs';
import type { SqliteStorage } from '../storage/sqlite-storage';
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
	verifySpliceFunding(ctx: IAssetSpliceConfirmation): Promise<void>;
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
interface Entry {
	terms: IAssetSpliceLockTerms;
	peer: string;
	parent: string;
	parentFunding: IFinalFundingReference;
	mempoolParentCurrent?: () => boolean;
	lock: AssetSpliceLock;
	ticket: number;
	verified?: { blockHash: string; height: number };
	mined?: boolean;
	sample?: {
		height: number;
		prove: AssetSpliceInclusionLookup;
		current: () => boolean;
	};
	imported?: string;
	retracted?: string;
	sent?: string;
	/** The wallet's steps run one at a time. */
	chain: Promise<void>;
	/** The one step waiting its turn: a newer observation takes its place. */
	pending?: {
		step: () => Promise<void>;
		current: () => boolean;
		settle: (end?: Promise<void>) => void;
	};
	/** The wallet call still out. */
	asking?: { method: keyof IAssetSpliceConfirmationProvider };
	/** The proved observation whose wallet steps have not ended. */
	unanswered?: number;
}
const key = (channel: string, txid: string) => channel + '/' + txid;

/** Bearer of no funding keys. Peer locks and wallet imports are bound to each original-device funding receipt. */
export class AssetSpliceConfirmationCoordinator {
	private entries = new Map<string, Entry>();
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
		/** The wallet's steps for the current observation ended, whatever their result. */
		private readonly answered?: (id: string, txid: string) => void
	) {}

	private walletAction(
		e: Entry,
		method: keyof IAssetSpliceConfirmationProvider,
		ctx: IAssetSpliceConfirmation
	): Promise<void> {
		const action = this.wallet?.[method];
		if (!action) throw new Error('Splice proof wallet is unavailable');
		const answer = action.call(this.wallet, ctx);
		const call = { method };
		e.asking = call;
		const ended = (): void => {
			if (e.asking === call) e.asking = undefined;
		};
		void Promise.resolve(answer).then(ended, ended);
		return answer;
	}

	private events(terms: IAssetSpliceLockTerms) {
		const head = this.store.readAssetSpliceJournal<LockEvent>(terms.channelId);
		const locks = head.records.filter(
			(v) => v.kind === 'asset-splice-lock' && v.event.terms.txid === terms.txid
		);
		return { head, locks };
	}
	private register(
		e: IAssetSpliceExitProofs,
		peer: string,
		start: boolean
	): void {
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
			if (start) this.watch(id, b.funding, terms.minimumDepth);
			return;
		}
		const parent = e.parent.fundingTxid + ':' + e.parent.outputIndex;
		const entry: Entry = {
			terms,
			peer,
			parent,
			parentFunding: e.parent.funding,
			ticket: 0,
			chain: Promise.resolve(),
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
					const sample = entry.sample;
					if (!sample?.current())
						throw new Error('Asset splice chain observation expired');
					await this.walletAction(
						entry,
						'verifySpliceFunding',
						this.context(entry, anchor.blockHash, sample.height)
					);
					if (!sample.current())
						throw new Error('Asset splice chain observation expired');
				},
				() => !this.store.assetSpliceUpdateHead(id).inProgress
			)
		};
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
	 * `start`: the chain watcher started and holds no watch, so an entry kept
	 * from before is watched again.
	 */
	restore(id?: string, start = false): void {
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
			for (const e of era) this.register(e, session.peer, start);
		}
	}
	/**
	 * `stopped`: the chain watch ended. The wallet may have lost the call still
	 * out, and its context has expired, so the next watch asks again.
	 */
	suspend(id: string, txid: string, stopped = false): void {
		const e = this.entries.get(key(id, txid));
		if (!e) return;
		if (stopped) this.release(e);
		++e.ticket;
		e.lock.suspend();
		e.verified = undefined;
		e.sample = undefined;
		e.mined = false;
	}
	hasChannel(id: string): boolean {
		for (const e of this.entries.values())
			if (e.terms.channelId === id) return true;
		return false;
	}
	/** Whether both sides locked one of the channel's registered splices, imported or not. */
	hasAdopted(id: string): boolean {
		for (const e of this.entries.values())
			if (e.terms.channelId === id && e.lock.state().adopted) return true;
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
	/** Whether the wallet has yet to answer for the current inclusion. */
	awaitsWallet(id: string, txid: string): boolean {
		const e = this.entries.get(key(id, txid));
		return (
			!!e && e.unanswered === e.ticket && this.hasCurrentInclusion(id, txid)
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
				!!e.sample?.current() &&
				!!e.verified &&
				e.imported === e.verified.blockHash
		};
	}
	private context(
		e: Entry,
		blockHash: string,
		blockHeight: number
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
					e.ticket !== ticket ||
					this.entries.get(key(t.channelId, t.txid)) !== e ||
					(e.sample && !e.sample.current())
				)
					return;
				const h = e.lock.state(),
					local = this.localBlock(e);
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
	private async settled(e: Entry, ticket: number): Promise<void> {
		const h = e.lock.state(),
			local = this.localBlock(e);
		if (!local) return;
		if (h.needsReconciliation) {
			if (e.retracted === local.blockHash) return;
			await this.walletAction(
				e,
				'retractSpliceFunding',
				this.context(e, local.blockHash, local.height)
			);
			if (ticket === e.ticket) e.retracted = local.blockHash;
			return;
		}
		const wire = e.lock.outboundLock();
		if (!wire || !e.verified) return;
		if (
			h.adopted &&
			e.imported !== local.blockHash &&
			!this.store.assetSpliceUpdateHead(e.terms.channelId).inProgress
		) {
			await this.walletAction(
				e,
				'confirmSpliceFunding',
				this.context(e, local.blockHash, local.height)
			);
			if (
				ticket !== e.ticket ||
				!e.sample?.current() ||
				e.lock.state().needsReconciliation
			)
				return;
			const { channelId, txid, finalDigest } = e.terms;
			const head = this.store.readAssetSpliceJournal<{
				kind: string;
				txid?: string;
				blockHash?: string;
				finalDigest?: string;
			}>(channelId);
			if (
				!head.records.some(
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
		}
		if (
			ticket === e.ticket &&
			e.sample?.current() &&
			e.sent !== local.blockHash
		) {
			this.send(e.peer, wire);
			e.sent = local.blockHash;
		}
	}
	/**
	 * Read what the chain says of a candidate, then hand it to the wallet.
	 * `proved` is called in between: from there on `hasCurrentInclusion` and a
	 * lost block are known without the wallet, which may never answer.
	 */
	async observe(
		id: string,
		txid: string,
		height: number | undefined,
		prove: AssetSpliceInclusionLookup,
		current: () => boolean,
		proveMempoolParent?: AssetSpliceParentLookup,
		proved?: () => void
	): Promise<void> {
		const e = this.entries.get(key(id, txid));
		if (!e || !current()) return;
		const ticket = ++e.ticket;
		const live = (): boolean =>
			ticket === e.ticket && current() && this.entries.get(key(id, txid)) === e;
		e.lock.suspend();
		e.verified = undefined;
		e.mined = false;
		e.mempoolParentCurrent = undefined;
		e.sample = height && height > 0 ? { height, prove, current } : undefined;
		if (!e.sample) {
			e.lock.observeChain(null);
			if (
				(height === 0 || height === -1) &&
				proveMempoolParent &&
				!e.lock.state().adopted
			) {
				const confirmed = await proveMempoolParent(e.parentFunding, {
					store: this.store,
					channelId: id,
					finalDigest: e.terms.finalDigest
				});
				if (!live()) return;
				if (confirmed) e.mempoolParentCurrent = live;
			}
			proved?.();
			return this.queued(e, current, () => this.verified(e, ticket, live));
		}
		const anchor = await prove(e.sample.height, {
			store: this.store,
			channelId: id,
			finalDigest: e.terms.finalDigest
		});
		if (!live()) return;
		if (anchor.txid !== txid)
			throw new Error('Verified chain transaction differs from splice funding');
		e.mined =
			/^[0-9a-f]{64}$/.test(anchor.blockHash) &&
			Number.isSafeInteger(anchor.confirmations) &&
			anchor.confirmations > 0;
		// A close seen spending this candidate's output before the splice
		// locks leaves nothing to lock: the wallet would refuse to verify the
		// spent funding on every block. A reorg or eviction that leaves the
		// output unspent clears the close, and the next observation verifies.
		if (
			!e.lock.state().adopted &&
			this.closedBy?.(id, e.terms.txid + ':' + e.terms.outputIndex)
		)
			return;
		e.lock.observeChain(anchor);
		e.unanswered = ticket;
		proved?.();
		return this.queued(e, current, () =>
			this.verified(e, ticket, live, anchor)
		);
	}

	/** The entry's next step waits for none before it. */
	private release(e: Entry): void {
		e.asking = undefined;
		e.pending = undefined;
		e.chain = Promise.resolve();
	}

	/**
	 * Run `step` after the entry's earlier one. A wallet that does not answer
	 * then holds one call and one waiting step, however many blocks pass.
	 */
	private queued(
		e: Entry,
		current: () => boolean,
		step: () => Promise<void>
	): Promise<void> {
		// The verification still out is of a block the funding has left, so the
		// retraction does not wait for it. It does wait for an import, which
		// would otherwise land after it.
		if (
			e.asking?.method === 'verifySpliceFunding' &&
			e.lock.state().needsReconciliation
		)
			this.release(e);
		let settle!: (end?: Promise<void>) => void;
		const ended = new Promise<void>((resolve) => (settle = resolve));
		const waiting = e.pending;
		if (waiting) {
			// A check whose tip has passed ends here, or a wallet that never answers
			// would keep one caller for each. A check still current was replaced by a
			// peer's lock or reconnect, and its refresh lasts until the wallet's answer.
			waiting.settle(waiting.current() ? ended : undefined);
			Object.assign(waiting, { step, current, settle });
			return ended;
		}
		const pending = { step, current, settle };
		e.pending = pending;
		e.chain = e.chain.then(() => {
			if (e.pending === pending) e.pending = undefined;
			const run = pending.step();
			pending.settle(run);
			return run.catch((): void => undefined);
		});
		return ended;
	}

	/** The wallet's part of an observation: its verification, then the import, the retraction or our lock. */
	private async verified(
		e: Entry,
		ticket: number,
		live: () => boolean,
		anchor?: IAssetSpliceAnchor
	): Promise<void> {
		if (!live()) return;
		const { channelId, txid } = e.terms;
		try {
			if (anchor) {
				await e.lock.observe(anchor);
				if (!live()) return;
				if (e.lock.outboundLock())
					e.verified = {
						blockHash: anchor.blockHash,
						height: e.sample!.height
					};
			}
			await this.settled(e, ticket);
		} catch (error) {
			if (live()) throw error;
		} finally {
			if (live()) {
				e.unanswered = undefined;
				this.answered?.(channelId, txid);
			}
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
		e.verified = undefined;
		++e.ticket;
		await e.lock.peerLocked(txid);
		if (sample?.current())
			await this.observe(id, txid, sample.height, sample.prove, sample.current);
		return true;
	}
	/** Complete a crossing lock only after the update batch and its revocations are durable. */
	async retry(id: string): Promise<void> {
		if (this.store.assetSpliceUpdateHead(id).inProgress) return;
		for (const e of this.entries.values()) {
			if (e.terms.channelId !== id) continue;
			// The call still out reads the completed update once it is answered.
			// Waiting for it here would hold the channel's later updates.
			if (e.asking) continue;
			const lock = e.lock.state();
			// A completed update can release a deferred lock or wallet import.
			// An imported generation still follows its independent chain watch.
			if (
				!lock.peerLocked ||
				(lock.adopted && e.imported && !lock.needsReconciliation)
			)
				continue;
			const sample = e.sample;
			if (sample?.current())
				await this.observe(
					id,
					e.terms.txid,
					sample.height,
					sample.prove,
					sample.current
				);
		}
	}
	async reconnected(peer: string): Promise<void> {
		// Together: one channel's wallet call may never end, and the peer still
		// needs the other channels' locks.
		await Promise.all(
			[...this.entries.values()].map(async (e): Promise<void> => {
				if (e.peer !== peer) return;
				e.sent = undefined;
				const sample = e.sample;
				if (sample?.current())
					await this.observe(
						e.terms.channelId,
						e.terms.txid,
						sample.height,
						sample.prove,
						sample.current
					);
			})
		);
	}
	disconnected(peer: string): void {
		// The independent chain watch still establishes which funding can be spent offline.
		for (const e of this.entries.values())
			if (e.peer === peer) e.sent = undefined;
	}
}
