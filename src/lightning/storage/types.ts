/**
 * Storage backend interface for Lightning node persistence.
 *
 * All state changes are written synchronously so the DB always
 * reflects the latest in-memory state.
 */

import type { IPeerTransportOptions } from '../transport/duplex-transport';
import type { IFforVoucherArchive } from '../ffor/voucher-archive';
import type { ICompositeSpliceRecord } from '../channel/composite-splice-record';
import type { IAuxiliaryCommitmentData } from '../channel/auxiliary';
import type { IChannelState } from '../channel/channel-state';
import type { IPaymentInfo } from '../node/payment-types';
import type { IChainMonitorState } from '../chain/chain-monitor';
import type { IGraphChannel, IGraphNode } from '../gossip/types';
import type {
	IWatchtowerSession,
	IWatchtowerUpdate
} from '../watchtower/types';

/**
 * One page of stored gossip rows (loadGossipChannelsAfter). `cursor` is the
 * last row read, a corrupt one included, where the next page starts after;
 * `done` is set once a page comes back short, so no rows are left.
 */
export interface IGossipRowPage<T> {
	rows: T[];
	cursor: number;
	done: boolean;
}

/**
 * The members every storage backend implements: channels, payments,
 * preimages, invoices, HTLC bookkeeping, chain monitors, gossip, peers, key
 * indices, metadata and the transaction wrapper.
 *
 * Every member is synchronous, and must stay so: persist-before-send relies
 * on a transaction that has committed by the time transaction() returns,
 * before any wire message it justifies is sent.
 */
export interface IStorageCore {
	open(): void;
	close(): void;

	// ─── Channels ───
	/**
	 * Persist a channel. Its revokedHtlcSnapshots are ADDED to the ones already
	 * stored for the channel rather than replacing them: a journal delta
	 * carries only the snapshots its commit wrote, and the penalty path needs
	 * every one the channel ever signed. Loading returns the full set.
	 */
	saveChannel(id: string, state: IChannelState, peerPubkey: string): void;
	loadChannel(id: string): { state: IChannelState; peerPubkey: string } | null;
	loadAllChannels(): Array<{
		channelId: string;
		state: IChannelState;
		peerPubkey: string;
	}>;
	/**
	 * Delete a channel with its HTLC snapshots and its recovery outbox rows:
	 * penalties and retransmission both need the channel row. Its key index
	 * stays, as the high-water mark that prevents key reuse.
	 */
	deleteChannel(id: string): void;

	// ─── Payments ───
	savePayment(paymentHash: string, payment: IPaymentInfo): void;
	loadPayment(paymentHash: string): IPaymentInfo | null;
	loadAllPayments(): Array<{ paymentHash: string; payment: IPaymentInfo }>;
	deletePayment(paymentHash: string): void;

	// ─── Preimages ───
	savePreimage(paymentHash: string, preimage: Buffer): void;
	loadPreimage(paymentHash: string): Buffer | null;
	loadAllPreimages(): Array<{ paymentHash: string; preimage: Buffer }>;
	/**
	 * Delete a stored preimage. Used by the issued-invoice sweep for expired,
	 * never-paid BOLT 12 invoices; a settled payment's preimage is never
	 * deleted this way. REQUIRED (not optional): a backend that skipped it
	 * would leave an orphaned preimage row that a restart restores without
	 * the invoice's bolt12 marker or expected path_id, making the hash
	 * claimable outside the fail-closed path-id check.
	 */
	deletePreimage(paymentHash: string): void;

	// ─── SCID Mappings ───
	saveScidMapping(scidHex: string, channelId: Buffer): void;
	loadAllScidMappings(): Array<{ scidHex: string; channelId: Buffer }>;

	// ─── HTLC Payment Map ───
	saveHtlcPaymentMapping(key: string, paymentHashHex: string): void;
	loadAllHtlcPaymentMappings(): Array<{ key: string; paymentHashHex: string }>;
	deleteHtlcPaymentMapping(key: string): void;

	// ─── Forwarded HTLCs ───
	saveForwardedHtlc(
		outKey: string,
		inChannelId: Buffer,
		inHtlcId: bigint
	): void;
	loadAllForwardedHtlcs(): Array<{
		outKey: string;
		inChannelId: Buffer;
		inHtlcId: bigint;
	}>;
	deleteForwardedHtlc(outKey: string): void;

	// ─── Chain Monitors ───
	saveChainMonitor(channelId: string, state: IChainMonitorState): void;
	loadChainMonitor(channelId: string): IChainMonitorState | null;
	loadAllChainMonitors(): Array<{
		channelId: string;
		state: IChainMonitorState;
	}>;

	// ─── Gossip ───
	saveGossipChannel(scidHex: string, channel: IGraphChannel): void;
	loadAllGossipChannels(): IGraphChannel[];
	saveGossipNode(nodeIdHex: string, node: IGraphNode): void;
	loadAllGossipNodes(): IGraphNode[];

	// ─── Payment Secrets ───
	savePaymentSecret(paymentHashHex: string, secret: Buffer): void;
	loadAllPaymentSecrets(): Array<{ paymentHashHex: string; secret: Buffer }>;
	deletePaymentSecret(paymentHashHex: string): void;

	/**
	 * Delete the expected path_id of a BOLT 12 invoice we issued.
	 * REQUIRED even though saving and loading them is optional
	 * (IInvoicePathIdStorage): a backend that persisted path_ids but could
	 * not delete them would accumulate rows forever, the amplification the
	 * issued-invoice sweep exists to stop. Backends that do not persist
	 * path_ids implement this as a no-op.
	 */
	deleteInvoicePathId(paymentHashHex: string): void;

	// ─── Invoices ───
	saveInvoice(paymentHashHex: string, invoice: IInvoiceInfo): void;
	loadAllInvoices(): Array<{ paymentHashHex: string; invoice: IInvoiceInfo }>;
	deleteInvoice(paymentHashHex: string): void;

	// ─── Mission Control ───
	saveMissionControl(json: string): void;
	loadMissionControl(): string | null;

	// ─── Peer Addresses ───
	savePeerAddress(
		pubkey: string,
		host: string,
		port: number,
		transport?: IPeerTransportOptions
	): void;
	loadAllPeerAddresses(): Array<{
		pubkey: string;
		host: string;
		port: number;
		transport?: IPeerTransportOptions;
	}>;
	deletePeerAddress(pubkey: string): void;

	// ─── Channel Key Indices ───
	saveChannelKeyIndex(channelId: string, channelIndex: number): void;
	loadChannelKeyIndex(channelId: string): number | null;
	loadNextChannelIndex(): number;

	// ─── Metadata (key/value) ───
	saveMetadata(key: string, value: string): void;
	loadMetadata(key: string): string | null;

	// ─── Transaction wrapper ───
	/**
	 * Run `fn` atomically: if it throws, every write it made is undone and
	 * the error rethrown. Nesting is not promised (see
	 * withStorageTransaction).
	 */
	transaction<T>(fn: () => T): T;

	// ─── HTLC Shared Secrets ───
	/** Save an HTLC shared secret for failure decryption. */
	saveHtlcSharedSecret(key: string, secret: Buffer): void;
	/** Delete an HTLC shared secret after cleanup. */
	deleteHtlcSharedSecret(key: string): void;
	/** Load all persisted HTLC shared secrets. */
	loadAllHtlcSharedSecrets(): Array<{ key: string; secret: Buffer }>;
}

/**
 * FFOR voucher archive custody. saveFforVoucher merges with the stored
 * record (mergeFforVoucherArchive), so a save can add evidence but never
 * drop it. Required for FFOR archive custody and journal snapshots that
 * contain it.
 */
export interface IFforStorage {
	saveFforVoucher(record: IFforVoucherArchive): void;
	loadFforVoucher(id: string): IFforVoucherArchive | null;
	loadAllFforVouchers(): IFforVoucherArchive[];
}

/**
 * Composite splice-out records (issue #1922, docs/MULTI-CHANNEL-SPLICE-OUT.md
 * section 5): one row per operation, keyed by its id, replaced whole at every
 * stage change. Written through the `composite_splice` recovery mutation so
 * a stage rides the channel transaction that causes it. Required for a node
 * to start a composite splice; absent, the feature is refused.
 */
export interface ICompositeSpliceStorage {
	saveCompositeSplice(record: ICompositeSpliceRecord): void;
	loadCompositeSplice(id: string): ICompositeSpliceRecord | null;
	loadAllCompositeSplices(): ICompositeSpliceRecord[];
	/** Drop a terminal record past its retention window; unknown ids are no-ops. */
	deleteCompositeSplice(id: string): void;
}

/**
 * The expected blinded-path path_id of each BOLT 12 invoice WE issued, the
 * receive-side authentication analogue of a BOLT 11 payment secret.
 * Written in the same transaction as the invoice's preimage so
 * authentication state can never be lost while the payment stays claimable.
 *
 * Optional so partial test backends keep compiling, but MANDATORY for
 * journal-capable storage: journalSupported() refuses a backend without it,
 * because a snapshot or restore that drops path_ids leaves claimable BOLT 12
 * invoices permanently unpayable (every incoming HTLC fails
 * payment_path_id_mismatch), silently (issue #316). Deleting is in
 * IStorageCore.
 */
export interface IInvoicePathIdStorage {
	saveInvoicePathId(paymentHashHex: string, pathId: Buffer): void;
	loadAllInvoicePathIds(): Array<{ paymentHashHex: string; pathId: Buffer }>;
}

/**
 * Reconnect fallbacks from a channel peer's signature-verified
 * node_announcement, kept separate from peer_addresses: those hold
 * last-known-good addresses proven by a successful outbound dial, while
 * these are unproven claims that the peer's next announcement (tracked by
 * its timestamp) supersedes, including down to an empty list.
 */
export interface IAnnouncedPeerAddressStorage {
	/** Persist the newest announced address set for a channel peer. */
	saveAnnouncedPeerAddresses(
		pubkey: string,
		timestamp: number,
		addresses: Array<{ host: string; port: number }>
	): void;
	/** Load every persisted announced address set. */
	loadAllAnnouncedPeerAddresses(): Array<{
		pubkey: string;
		timestamp: number;
		addresses: Array<{ host: string; port: number }>;
	}>;
}

/** The key-index table read whole, deleted channels' rows included. */
export interface IChannelKeyIndexHistoryStorage {
	/**
	 * Whether the key-index table holds ANY row, deleted channels included.
	 * loadNextChannelIndex answers 1 both for an empty table and for one
	 * whose highest index is 0, and only the empty one has no high-water
	 * mark at all: that is the boot whose next index is floored at the
	 * chain tip (issue #906). Without it the node falls back to
	 * loadAllChannelKeyIndices, then to the next index itself.
	 */
	hasChannelKeyIndices(): boolean;
	/**
	 * Every stored key-index row, INCLUDING entries whose channel was
	 * deleted (deletion keeps them: they are the high-water mark that
	 * prevents key reuse). MANDATORY for journal-capable storage:
	 * journalSupported() refuses a backend without it, because a snapshot
	 * that can only enumerate live channels hands reconstruction a reset
	 * next-index and reopens key reuse.
	 */
	loadAllChannelKeyIndices(): Array<{
		channelId: string;
		channelIndex: number;
	}>;
}

/**
 * Metadata enumeration and deletion. A ledger store without them keeps its
 * id index instead.
 */
export interface IMetadataScanStorage {
	/** Every metadata row whose key starts with `prefix`, in key order. */
	loadMetadataByPrefix(prefix: string): Array<{ key: string; value: string }>;
	/** Delete one metadata row; a missing key is not an error. */
	deleteMetadata(key: string): void;
}

/** On-chain wallet data, key/value. */
export interface IWalletDataStorage {
	/** Persist one on-chain wallet data value (JSON string) under its key. */
	saveWalletData(key: string, value: string): void;
	/** Load one on-chain wallet data value, or null when absent. */
	loadWalletData(key: string): string | null;
}

/**
 * The network map read a page at a time. Without these a restore reads it
 * whole.
 */
export interface IGossipPagingStorage {
	/**
	 * Up to `limit` stored channel rows after the row `afterRowid`, in the
	 * order loadAllGossipChannels reads them. Start from 0.
	 */
	loadGossipChannelsAfter(
		afterRowid: number,
		limit: number
	): IGossipRowPage<IGraphChannel>;
	/** loadGossipChannelsAfter, for the stored node rows. */
	loadGossipNodesAfter(
		afterRowid: number,
		limit: number
	): IGossipRowPage<IGraphNode>;
}

/** Gossip deletion, used by graph pruning. */
export interface IGossipPruningStorage {
	/** Delete a gossip channel by SCID hex. */
	deleteGossipChannel(scidHex: string): void;
	/** Delete a gossip node by node id hex once its last channel goes (issue #447). */
	deleteGossipNode(nodeIdHex: string): void;
}

/** Per-channel routing-policy overrides. */
export interface IChannelPolicyStorage {
	/** Save a per-channel routing-policy override (msat fields as strings). */
	saveChannelPolicy(channelId: string, policy: IPersistedChannelPolicy): void;
	/** Load all persisted routing-policy overrides. */
	loadAllChannelPolicies(): Array<{
		channelId: string;
		policy: IPersistedChannelPolicy;
	}>;
	/** Delete a per-channel routing-policy override. */
	deleteChannelPolicy(channelId: string): void;
}

/** Peer storage blobs (BOLT 1 option_provide_storage), one per peer. */
export interface IPeerStorageBlobStorage {
	/** Persist the latest peer_storage blob for a peer. */
	savePeerStorageBlob(
		peerPubkey: string,
		blob: Buffer,
		receivedAt: number
	): void;
	/** Load the stored peer_storage blob for a peer. */
	loadPeerStorageBlob(
		peerPubkey: string
	): { blob: Buffer; receivedAt: number } | null;
	/** Delete the stored peer_storage blob for a peer. */
	deletePeerStorageBlob(peerPubkey: string): void;
}

/**
 * The settled-forward ledger. Since issue #2098, step 7, a backend keeps the
 * fields that mark a forward with an asset leg (IForwardingEvent.auxiliary
 * and the fields beside it) and lists them back as saved, and its summary
 * counts such forwards apart (IForwardingSummary.auxiliary).
 */
export interface IForwardingStorage {
	/** Persist one settled forward (both legs fulfilled). */
	saveForwardingEvent(event: Omit<IForwardingEvent, 'id'>): void;
	/** List settled forwards, newest first. */
	listForwardingEvents(filter?: IForwardingEventFilter): IForwardingEvent[];
	/** Aggregate totals over settled forwards. */
	getForwardingSummary(options?: { since?: number }): IForwardingSummary;
}

/** The structured action log. */
export interface IActionLogStorage {
	/** Save a structured log entry. Capped at maxRows (default 10000). */
	saveActionLog(entry: {
		category: string;
		action: string;
		timestamp: number;
		data: string;
	}): void;
	/** Load action log entries with optional filters. */
	loadActionLog(options?: {
		category?: string;
		since?: number;
		limit?: number;
	}): Array<{
		category: string;
		action: string;
		timestamp: number;
		data: string;
	}>;
}

/** Watchtower sessions and justice updates (LND altruist client). */
export interface IWatchtowerStorage {
	/** Persist a negotiated tower session plus its per-session Noise key. */
	saveWatchtowerSession(session: IWatchtowerSession, sessionKey: Buffer): void;
	/** Load all persisted tower sessions with their session keys. */
	loadWatchtowerSessions(): Array<IWatchtowerSession & { sessionKey: Buffer }>;
	/** Advance a session's shipped/acked sequence counters. */
	setWatchtowerSessionProgress(
		sessionId: string,
		seqNum: number,
		lastApplied: number
	): void;
	/** Drop all sessions + queued updates for a removed tower. */
	deleteWatchtowerTower(towerUri: string): void;
	/** Queue an un-acked justice update; returns its row id. */
	addWatchtowerUpdate(update: IWatchtowerUpdate): number;
	/** Load the un-acked backlog (oldest first). */
	loadPendingWatchtowerUpdates(): Array<IWatchtowerUpdate & { id: number }>;
	/** Mark a queued update acked at the given sequence number. */
	markWatchtowerUpdateAcked(id: number, seqNum: number): void;
}

/**
 * The recovery outbox (docs/RECOVERY-PROTOCOL.md 5.2). A row commits in the
 * SAME transaction as the state that makes its message necessary, and the
 * socket write happens only after that commit. Optional rather than
 * required because a backend without it degrades to reconstructing
 * retransmissions from channel state, which is exactly the pre-outbox
 * behavior; the atomicity fixes in RecoveryManager hold either way.
 * Contrast deletePreimage, which is required because its absence would
 * leave a claimable hash behind.
 */
export interface IRecoveryOutboxStorage {
	/** Persist one outbound message; returns the new row id. */
	saveOutboxMessage(message: IRecoveryOutboxMessage): number;
	/** Load retained rows, oldest first, optionally for one channel. */
	loadOutboxMessages(channelId?: string): IRecoveryOutboxStoredMessage[];
	/**
	 * Count a channel's retained rows. Kept separate from loadOutboxMessages
	 * so the per-channel row cap can be enforced without decrypting every
	 * retained wire message just to take the length of the result.
	 */
	countOutboxMessages(channelId: string): number;
	/** Advance one row's disposition (e.g. after the socket write). */
	setOutboxDisposition(
		id: number,
		disposition: 'pending_send' | 'sent_unacked' | 'superseded'
	): void;
	/**
	 * Delete a channel's rows, optionally only those of the given message
	 * types. Used when reestablish proves the peer already holds them.
	 */
	deleteOutboxMessages(channelId: string, messageTypes?: number[]): void;
	/** Keep only the newest `keepNewest` rows for a channel. */
	pruneOutboxMessages(channelId: string, keepNewest: number): void;
}

/**
 * The recovery journal (docs/RECOVERY-PROTOCOL.md 5.3): append-only
 * hash-chained frames plus the journal's own metadata (tip, epoch, last
 * snapshot). Rows are written INSIDE the same transaction as the transition
 * they record; the ciphertext arrives already AEAD-encrypted with the
 * per-epoch frame key, so a backend stores it as it is.
 */
export interface IRecoveryJournalStorage {
	/** Append one encrypted frame. Throws if the sequence already exists. */
	saveRecoveryFrame(frame: IStoredRecoveryFrame): void;
	/** Load frames in sequence order, optionally after a given sequence. */
	loadRecoveryFrames(afterSequence?: number): IStoredRecoveryFrame[];
	/** Load the one frame stored at exactly this sequence, or null. */
	loadRecoveryFrame(sequence: number): IStoredRecoveryFrame | null;
	/**
	 * The cleartext columns of the frame at exactly this sequence, without
	 * reading its ciphertext, or null. Lets a per-write check that only
	 * compares hashes skip copying a frame that can be a full channel state.
	 */
	loadRecoveryFrameHeader(sequence: number): IStoredRecoveryFrameHeader | null;
	/**
	 * Compaction: drop every frame with sequence below the given one. Part of
	 * the journalSupported contract, not a nice-to-have: verification requires
	 * the first retained frame to BE the recorded snapshot, which only holds
	 * when snapshots prune the deltas below them.
	 */
	deleteRecoveryFramesBelow(sequence: number): void;
	/** Stamp outbox rows with the journal frame that carried their insert. */
	setOutboxFrameSequence(ids: number[], frameSequence: number): void;
	/** Read one journal metadata value (tip hash, epoch, snapshot marker). */
	getRecoveryMeta(key: string): string | null;
	/** Write one journal metadata value. */
	setRecoveryMeta(key: string, value: string): void;
	/** Remove one journal metadata value. */
	deleteRecoveryMeta(key: string): void;
	/**
	 * Enumerate every stored recovery metadata key. Restore-target
	 * emptiness checks prefer this over a known-key list, so residue under
	 * ANY key (a writer lease, a repair marker) refuses the restore.
	 */
	listRecoveryMetaKeys(): string[];
	/**
	 * Row-count and sequence span of the stored recovery frames (null when
	 * none). Lets per-write chain invariants prove retained-chain
	 * contiguity without loading every ciphertext.
	 */
	recoveryFrameStats(): {
		count: number;
		minSequence: number;
		maxSequence: number;
	} | null;
}

/** The recovery outbox and journal together; see hasRecoveryStorage. */
export interface IRecoveryStorage
	extends IRecoveryOutboxStorage,
		IRecoveryJournalStorage {}

/** Created BOLT 12 offers. */
export interface IOfferStorage {
	/**
	 * Persist a created offer. The bech32m encoding is the authoritative
	 * artifact (offer, TLV bytes and offer id are all re-derived from it on
	 * load); pathId is the secret bound into the offer's blinded paths, null
	 * for offers without one. Saving an offer id again keeps its createdAt,
	 * and keeps its pathId when the new one is null.
	 */
	saveOffer(
		offerIdHex: string,
		encoded: string,
		pathId: Buffer | null,
		createdAt: number,
		asyncHold?: boolean
	): void;
	/** Load every persisted offer. */
	loadAllOffers(): Array<{
		offerIdHex: string;
		encoded: string;
		pathId: Buffer | null;
		createdAt: number;
		asyncHold?: boolean;
	}>;
	/** Delete a persisted offer. */
	deleteOffer(offerIdHex: string): void;
}

/**
 * The txid of every commitment of the peer that this side signed on an
 * ordinary channel, by the funding output that it spends. A backend with this
 * group adds those of `state.watchtowerRemoteCommitmentTxs` in the transaction
 * of `saveChannel`, and drops them with the channel. An old one is then found
 * by its txid also while the chain server has no answer for the funding.
 * Without the group, or for one signed before it was there, only the outputs
 * that all of them have in common can show it.
 */
export interface IPeerCommitmentTxidStorage {
	/**
	 * 32 bytes each in display byte order, the oldest first. `funding` is
	 * `txid:index`.
	 */
	loadPeerCommitmentTxids(channelId: string, funding: string): Buffer;
	/** For a funding that is spent for good. An unknown one is a no-op. */
	deletePeerCommitmentTxids(channelId: string, funding: string): void;
}

/**
 * The optional capability groups by name, as hasStorageCapability takes
 * them. The library probes for a group before using it and degrades, or
 * refuses the feature, without it. A backend should implement a group whole
 * or not at all; runStorageConformanceSuite fails one that implements part
 * of a group.
 */
export interface IStorageCapabilities {
	ffor: IFforStorage;
	compositeSplices: ICompositeSpliceStorage;
	invoicePathIds: IInvoicePathIdStorage;
	announcedPeerAddresses: IAnnouncedPeerAddressStorage;
	channelKeyIndexHistory: IChannelKeyIndexHistoryStorage;
	metadataScan: IMetadataScanStorage;
	walletData: IWalletDataStorage;
	gossipPaging: IGossipPagingStorage;
	gossipPruning: IGossipPruningStorage;
	channelPolicies: IChannelPolicyStorage;
	peerStorageBlobs: IPeerStorageBlobStorage;
	forwarding: IForwardingStorage;
	actionLog: IActionLogStorage;
	watchtower: IWatchtowerStorage;
	recoveryOutbox: IRecoveryOutboxStorage;
	recoveryJournal: IRecoveryJournalStorage;
	offers: IOfferStorage;
	peerCommitmentTxids: IPeerCommitmentTxidStorage;
}

/** A name in IStorageCapabilities. */
export type StorageCapability = keyof IStorageCapabilities;

/**
 * Abstract storage backend: IStorageCore plus any of the capability groups
 * in IStorageCapabilities, each optional. SqliteStorage and MemoryStorage
 * implement all of them. runStorageConformanceSuite checks a custom backend
 * against the same contract.
 */
export interface IStorageBackend
	extends IStorageCore,
		Partial<IFforStorage>,
		Partial<ICompositeSpliceStorage>,
		Partial<IInvoicePathIdStorage>,
		Partial<IAnnouncedPeerAddressStorage>,
		Partial<IChannelKeyIndexHistoryStorage>,
		Partial<IMetadataScanStorage>,
		Partial<IWalletDataStorage>,
		Partial<IGossipPagingStorage>,
		Partial<IGossipPruningStorage>,
		Partial<IChannelPolicyStorage>,
		Partial<IPeerStorageBlobStorage>,
		Partial<IForwardingStorage>,
		Partial<IActionLogStorage>,
		Partial<IWatchtowerStorage>,
		Partial<IRecoveryOutboxStorage>,
		Partial<IRecoveryJournalStorage>,
		Partial<IOfferStorage>,
		Partial<IPeerCommitmentTxidStorage> {
	/**
	 * The object saveChannel and the channel loaders record saved HTLC
	 * snapshots against (htlc-snapshots.ts). A caller that records them
	 * itself, as RecoveryManager does, has to use the same one, or each of
	 * its saves looks like a first save into another store and rewrites the
	 * whole history. That happens when the caller holds a wrapper whose
	 * methods run on the backend underneath. Without this method the
	 * backend is its own identity.
	 */
	revokedHtlcSnapshotStore?(): object;
	/**
	 * The view of one revoked commitment of an asset channel, from the store
	 * of revoked views, or null. A backend that has this method writes the
	 * views in `state.auxiliaryState.revokedCommitments` to that store in
	 * the transaction of `saveChannel`, and drops them with the channel: the
	 * engine then lets them go from memory and from later rows. A backend
	 * without it keeps every view in the channel row.
	 */
	loadAuxiliaryRevokedCommitment?(
		channelId: string,
		commitmentNumber: bigint
	): IAuxiliaryCommitmentData | null;
	/**
	 * How large the store of revoked views of one channel is: the rows it
	 * holds, one for each commitment of the peer whose asset side is kept,
	 * and the bytes their values take in the database. The store grows by
	 * a row with every commitment the peer revokes and is never trimmed
	 * while the channel lives, since any of those commitments may still be
	 * published and has to stay punishable. Only on a backend that has
	 * `loadAuxiliaryRevokedCommitment`.
	 */
	auxiliaryRevokedCommitmentsSize?(channelId: string): {
		rows: number;
		bytes: number;
	};
	/** True while any transaction is open on this backend, however opened. */
	inTransaction?(): boolean;
	/** Checkpoint the WAL file, flushing pending writes to the main database. */
	checkpoint?(): void;
	/**
	 * Whether secrets written through this backend are protected at rest.
	 * The writer lease (recovery 5.6) keeps a signing key, so it refuses to
	 * persist into a backend that cannot answer true. A backend that does
	 * not implement this is treated as UNABLE to make the guarantee: the
	 * lease fails closed rather than assuming.
	 */
	secretsEncryptedAtRest?(): boolean;
	/**
	 * Total rows skipped by the forgiving loaders since this backend was
	 * opened. Recovery-critical readers (snapshot capture, restore-target
	 * emptiness checks) sample this before and after loading so a skipped
	 * row fails the operation closed instead of silently vanishing from the
	 * state they act on.
	 */
	corruptRowCount?(): number;
	/**
	 * Channel ids of the asset channel rows the last loadAllChannels skipped
	 * because they did not decode. Only a backend that skips undecodable
	 * rows has anything to report; one that throws on them needs no answer
	 * here.
	 */
	unreadableAssetChannelIds?(): string[];
}

/**
 * Lifecycle of a recovery outbox row.
 *
 * `pending_send`   committed, not yet written to the socket
 * `sent_unacked`   written to the socket, peer has not proven receipt
 * `superseded`     the reestablish exchange proved the peer holds it
 */
export type RecoveryOutboxDisposition =
	| 'pending_send'
	| 'sent_unacked'
	| 'superseded';

/**
 * A stored recovery row does not decode EXACTLY: wrong column type, wrong
 * hash length, malformed hex or base64, out-of-range integer. Thrown instead
 * of coercing or skipping, so chain verification and restore checks always
 * see the true physical state of the row (issue #317).
 */
export class CorruptRecoveryRowError extends Error {
	constructor(message: string) {
		super(`recovery row is corrupt: ${message}`);
		this.name = 'CorruptRecoveryRowError';
	}
}

/**
 * An outbound wire message whose durability is tied to the state that makes it
 * necessary (docs/RECOVERY-PROTOCOL.md 5.2). Defined here, in the layer that
 * owns the row, and re-exported from src/lightning/recovery under its
 * spec name.
 *
 * `wireMessage` holds the EXACT encoded bytes rather than the material needed
 * to re-encode them. That is load-bearing: a retransmitted commitment_signed
 * must be byte-identical, because re-signing would bind a fresh MuSig2 secret
 * nonce to material the peer may already hold under the old one.
 */
/**
 * One recovery journal frame as stored (docs/RECOVERY-PROTOCOL.md 5.3).
 * Sequence and epoch are plain numbers at this layer (SQLite INTEGER);
 * the journal converts to bigint at its boundary.
 */
export interface IStoredRecoveryFrame {
	sequence: number;
	writerEpoch: number;
	/** SHA-256 of the plaintext frame bytes. */
	frameHash: Buffer;
	previousFrameHash: Buffer;
	/** AES-256-GCM: iv || authTag || ciphertext, keyed per epoch. */
	ciphertext: Buffer;
	createdAt: number;
}

/** A stored frame's cleartext columns, as loadRecoveryFrameHeader returns. */
export type IStoredRecoveryFrameHeader = Pick<
	IStoredRecoveryFrame,
	'sequence' | 'writerEpoch' | 'frameHash' | 'previousFrameHash'
>;

export interface IRecoveryOutboxMessage {
	/** Peer node id, hex. */
	peerId: string;
	/** Channel this message belongs to, hex. Absent for node-level messages. */
	channelId?: string;
	/** BOLT message type. */
	messageType: number;
	/** Exact encoded wire bytes, message type prefix excluded. */
	wireMessage: Buffer;
	disposition: RecoveryOutboxDisposition;
}

/** A persisted outbox row: the message plus its storage identity. */
export interface IRecoveryOutboxStoredMessage extends IRecoveryOutboxMessage {
	id: number;
	/** Journal frame that carried this row. Always null until Phase 2. */
	frameSequence: number | null;
	/** ms since epoch, for diagnostics and bounded-retention pruning. */
	createdAt: number;
}

/**
 * JSON-safe shape of a per-channel routing-policy override. Msat fields are
 * decimal strings because they are bigint in the node layer.
 */
export interface IPersistedChannelPolicy {
	feeBaseMsat?: number;
	feeProportionalMillionths?: number;
	cltvExpiryDelta?: number;
	htlcMinimumMsat?: string;
	htlcMaximumMsat?: string;
}

/**
 * One settled forward: an HTLC we relayed whose downstream fulfill completed
 * both legs. Msat fields are bigint in the library (strings in JSON surfaces).
 */
export interface IForwardingEvent {
	id: number;
	/** When the downstream fulfill settled the forward (ms since epoch). */
	settledAt: number;
	inChannelId: string;
	outChannelId: string;
	inScid?: string;
	outScid?: string;
	/**
	 * What the incoming leg was worth. For a forward with an asset leg
	 * (`auxiliary`) that is the host's value of an incoming asset leg, or
	 * the amount of an incoming bitcoin leg, and never a carrier.
	 */
	amountInMsat: bigint;
	/**
	 * What the outgoing leg was worth. For a forward with an asset leg, the
	 * amount the onion asked the node to forward, and never a carrier.
	 */
	amountOutMsat: bigint;
	/** amountInMsat - amountOutMsat: the fee we earned. */
	feeMsat: bigint;
	/**
	 * Issue #2098, step 7: present, and true, only on a forward with an
	 * asset leg. Its amounts are then what its legs were worth, the reverse
	 * of a payment record's (where the amount is the carrier and
	 * auxiliaryValueMsat the worth), so that the fee stays in less out and a
	 * build that does not know the mark reads sensible amounts. No bitcoin
	 * total counts it (IForwardingSummary.auxiliary does).
	 */
	auxiliary?: true;
	/** The units the incoming HTLC carried: an incoming asset leg only. */
	inAuxiliaryAmount?: bigint;
	/** The bitcoin the incoming HTLC carried on the wire, its carrier: an incoming asset leg only. */
	inWireAmountMsat?: bigint;
	/** The units the outgoing HTLC carried: an outgoing asset leg only. */
	outAuxiliaryAmount?: bigint;
	/** The bitcoin the outgoing HTLC carried on the wire, its carrier: an outgoing asset leg only. */
	outWireAmountMsat?: bigint;
	/**
	 * The next hop the onion named, hex: for a forward by a quote, the short
	 * channel id its host claimed for it. A forward with an asset leg only.
	 */
	nextHopScid?: string;
	/**
	 * #2187 Step 5a: the units the incoming HTLC carried by issuance, present
	 * only for an incoming leg of the private splice profile.
	 */
	inAllocations?: readonly { assetId: string; units: bigint }[];
	/**
	 * #2187 Step 5a: the units the outgoing HTLC carried by issuance, present
	 * only for an outgoing leg of the private splice profile.
	 */
	outAllocations?: readonly { assetId: string; units: bigint }[];
}

/** A forward's history row before its write gives it an id and a time. */
export type ForwardingRow = Omit<IForwardingEvent, 'id' | 'settledAt'>;

export interface IForwardingEventFilter {
	/** Only events with settledAt >= since (ms). */
	since?: number;
	/** Only events with settledAt <= until (ms). */
	until?: number;
	limit?: number;
	offset?: number;
	/** Match events where this channel was the inbound OR outbound leg. */
	channelId?: string;
}

export interface IForwardingSummary {
	/** Ordinary forwards: a forward with an asset leg counts in `auxiliary`. */
	count: number;
	volumeOutMsat: bigint;
	feesEarnedMsat: bigint;
	/**
	 * Issue #2098, step 7: the same totals over the forwards with an asset
	 * leg, at what their legs were worth. Present only when there is one.
	 */
	auxiliary?: {
		count: number;
		volumeOutMsat: bigint;
		feesEarnedMsat: bigint;
	};
}

export interface IInvoiceInfo {
	/**
	 * Asset channels: the invoice was paid by HTLCs that hold asset units,
	 * so what it received is not bitcoin. Present, and true, only then.
	 */
	auxiliary?: true;
	paymentHash: string;
	bolt11: string;
	amountMsat?: bigint;
	description?: string;
	expiry: number;
	createdAt: number;
	/** Hold invoice — matching HTLCs are parked until settle/cancel. */
	hold?: boolean;
	/**
	 * BOLT 12-issued invoice (created for an offer's invoice_request). The
	 * receive path authenticates these by blinded-path path_id, never by
	 * payment secret, and FAILS CLOSED when the expected path_id is missing.
	 */
	bolt12?: boolean;
	/**
	 * Hold invoice cancelled (ms timestamp). Kept so a restart does not
	 * re-arm parking for a hash the operator already cancelled.
	 */
	cancelledAt?: number;
	/**
	 * JIT receive (issue #595): the LSPS2-style opening fee this invoice's LSP
	 * is allowed to skim off the delivery. The QUOTE is stored, not an amount,
	 * so the allowance is evaluated against the total the payment actually
	 * declares; an amount-less invoice can then never authorize more than the
	 * quoted fee on the amount that turns up. It rides the invoice record so a
	 * restart between issuing and payment does not reject a legitimate skim.
	 * Numbers, not bigints: this record is persisted as JSON.
	 */
	jitFee?: { flatFeeSat: number; feePpm: number };
	/**
	 * The final-CLTV delta this invoice advertised in its BOLT 11 `c` tag
	 * (issue #770). The final hop enforces it against the arriving HTLC's
	 * expiry, so it has to survive a restart between issuing and payment.
	 * Absent on a row written before it was recorded, and on an invoice that
	 * took the node default: both enforce DEFAULT_MIN_FINAL_CLTV_EXPIRY.
	 */
	minFinalCltvExpiry?: number;
	/**
	 * Hex of the BOLT 11 `m` field this invoice was issued with. The final
	 * hop requires every HTLC for the invoice to carry the same bytes as
	 * payment_metadata (onion TLV 16). Absent when the invoice had none.
	 */
	paymentMetadata?: string;
}
