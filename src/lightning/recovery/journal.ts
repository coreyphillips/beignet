/**
 * RecoveryJournal: the append-only, node-wide, hash-chained journal of every
 * safety-critical transition (docs/RECOVERY-PROTOCOL.md 5.3, Phase 2).
 *
 * Frames are appended INSIDE the storage transaction of the transition they
 * record, via RecoveryManager.commit: a transition and its frame are one
 * atomic unit, and a journal failure rolls the transition back. The chain is
 * SHA-256 over each frame's plaintext, linked through previousFrameHash; the
 * payload is AEAD-encrypted (AES-256-GCM) with a per-epoch key whose
 * associated data binds (nodeId, writerEpoch, sequence, previousFrameHash),
 * so a frame cannot be transplanted across epochs or positions.
 *
 * Honest scoping of the hash chain, per the spec: it detects tampering and
 * reordering relative to a known tip. It does NOT by itself prevent rollback;
 * a stale replica can serve a truncated but internally valid chain.
 * Anti-rollback comes from the externally anchored head (guardian receipts,
 * Phase 4+). Until then, the tip in recovery_meta gives the local process
 * truncation detection and channel_reestablish remains the safety net.
 *
 * Snapshots and compaction: every snapshotIntervalFrames deltas the journal
 * emits a full-state snapshot frame (all safety-critical tables, spec 5.3)
 * and prunes the deltas below it. Reconstruction is snapshot + later deltas,
 * replayed through the SAME RecoveryManager code path that produced the
 * originals, which is what makes the rebuilt tables byte-identical.
 */

import {
	finalWalletStorage,
	requireLegacyWallet,
	requireOrdinaryChannels
} from '../storage/wallet-format-guard';
import { assertLegacyCommitmentProfile } from '../channel/commitment-profile';
import type { IChannelState } from '../channel/channel-state';
import { aes256GcmDecrypt, aes256GcmEncrypt } from '../crypto/provider';
import { WIRE_SAFETY_POLICY_VERSION } from '../channel/channel-actions';
import { deriveFrameIv } from './guardian-wire';
import { hkdfKey } from '../storage/encryption';
import { usesCompactHtlcHistory } from '../storage/htlc-history';
import type { IStorageBackend, IStoredRecoveryFrame } from '../storage/types';
import { CorruptRecoveryRowError } from '../storage/types';
import {
	storedFrameAt,
	storedFrameHeaderAt,
	storedFrameSpan
} from './frame-reads';
import {
	isStorageTransactionActive,
	withStorageTransaction
} from '../storage/transaction';
import {
	decodeFrame,
	encodeFrame,
	encodedMutationBytes,
	frameVersionForContent,
	hashFrame
} from './frame-codec';
import { PaymentDirection, PaymentStatus } from '../node/payment-types';
import { RecoveryManager } from './recovery-manager';
import type {
	IRecoveryJournalSink,
	RecoveryDurability,
	RecoveryFrame,
	RecoveryMutation,
	RecoveryOutboundMessage,
	RecoverySnapshot,
	VerifiedRecoveryChain
} from './types';
import { RecoveryCriticality } from './types';

const IV_LENGTH = 12;
const TAG_LENGTH = 16;
/** A stored frame's ciphertext is its plaintext plus the IV and tag. */
const FRAME_CIPHERTEXT_OVERHEAD = IV_LENGTH + TAG_LENGTH;
/** 32 zero bytes: previousFrameHash of the first frame in a chain. */
const GENESIS_HASH = Buffer.alloc(32);

/**
 * Decode a stored hash EXACTLY 32 hex bytes or throw. Buffer.from(s, 'hex')
 * silently truncates at the first malformed byte, so a corrupt stored hash
 * would otherwise be coerced into a short buffer and surface as a misleading
 * chain-verification failure instead of the corruption it is (issue #317).
 */
export function decodeStoredHashHex(value: string, field: string): Buffer {
	if (!/^[0-9a-f]{64}$/i.test(value)) {
		throw new CorruptRecoveryRowError(`${field} is not 32 hex bytes`);
	}
	return Buffer.from(value, 'hex');
}

/** recovery_meta keys owned by the journal. */
const META_TIP_SEQUENCE = 'journal_tip_sequence';
const META_TIP_HASH = 'journal_tip_hash';
const META_WRITER_EPOCH = 'journal_writer_epoch';
const META_LAST_SNAPSHOT = 'journal_last_snapshot_sequence';
const META_DELTA_BYTES = 'journal_delta_bytes_since_snapshot';
/**
 * The newest snapshot frame WRITTEN, which is not always the newest snapshot
 * pruned to. Snapshot cadence is measured against this; the verified base
 * (META_LAST_SNAPSHOT) only moves when compaction actually runs.
 */
const META_LAST_SNAPSHOT_WRITTEN = 'journal_last_snapshot_written';
/**
 * The newest snapshot WRITTEN as a group, JSON `{ sequence, groupEnd,
 * frameHash, endHash }`: groupEnd is its last page frame, or the snapshot
 * itself when unpaged, and endHash that frame's hash. The replicator reads
 * it to tell guardians they may free the records below it
 * (guardian-replication.ts retainFloor), which is only safe once every
 * guardian holds the whole group.
 */
export const META_LAST_SNAPSHOT_GROUP = 'journal_last_snapshot_group';
/**
 * Snapshot content versioning. '2' = snapshots carry the WHOLE
 * channel_key_indices table, including entries whose channel was deleted
 * (the high-water mark that prevents key reuse). Snapshots written before
 * this omitted them, so a guardian head compacted by an older release can
 * restore a reset key index; snapshotSchemaRepair() closes that on the
 * first startup of a release that knows better.
 */
const META_SNAPSHOT_SCHEMA = 'journal_snapshot_schema';
export const SNAPSHOT_SCHEMA_VERSION = '2';
/**
 * Declared instead by a snapshot whose rows spilled into page frames (see
 * pageSnapshotRows). Its content is schema 2, but a release that predates
 * pageFrames would restore it without the pages a guardian never received,
 * so those releases must read it as a schema they cannot restore.
 */
const PAGED_SNAPSHOT_SCHEMA_VERSION = '2+pages';
export const FFOR_SNAPSHOT_SCHEMA_VERSION = '2+ffor-vouchers';
const FFOR_PAGED_SNAPSHOT_SCHEMA_VERSION = '2+ffor-vouchers+pages';
export const COMPACT_SNAPSHOT_SCHEMA_VERSION = '2+ffor-vouchers+htlc-history';
const COMPACT_PAGED_SNAPSHOT_SCHEMA_VERSION =
	'2+ffor-vouchers+htlc-history+pages';
function currentSnapshotSchema(marker: string | null | undefined): boolean {
	return (
		marker === SNAPSHOT_SCHEMA_VERSION ||
		marker === FFOR_SNAPSHOT_SCHEMA_VERSION ||
		marker === COMPACT_SNAPSHOT_SCHEMA_VERSION
	);
}
/**
 * The EXACT marker strings this release knows how to migrate from. An
 * absent or empty marker (a journal written before versioning existed)
 * is also migratable. Anything else, including malformed numerics such
 * as '-1', '1e0', '0x1' or '01', is either a future release's marker or
 * corruption; both are unknowable and must refuse, never migrate.
 */
const MIGRATABLE_SNAPSHOT_SCHEMAS = new Set(['1']);

/**
 * The one compatibility predicate, shared by the journal's local-marker
 * checks and by reconstruction's authenticated-snapshot check: absent or
 * empty (pre-versioning legacy), the current version, or an exact known
 * older version. Everything else is a future release or corruption.
 */
function snapshotSchemaKnown(marker: string | null | undefined): boolean {
	if (marker == null || marker === '') return true;
	if (currentSnapshotSchema(marker)) return true;
	return MIGRATABLE_SNAPSHOT_SCHEMAS.has(marker);
}
/**
 * Monotonic record that this journal has written at least one `quorum` frame
 * (Phase 6, spec 5.8). Only ever set, never cleared: it is the writer's own
 * memory of a promise it made to every future restore of this chain.
 */
const META_DURABILITY_FLOOR = 'journal_durability_floor';
/**
 * Compaction pruned frames the quorum had not received, so those frames exist
 * nowhere: not locally, and not at any guardian that could have served a
 * repair. Set once, never cleared, because it records something irreversible
 * about the NAMESPACE rather than a condition that can improve.
 */
const META_BACKFILL_LOST = 'journal_backfill_lost';
/**
 * How far replication has provably got (written by GuardianReplicator; owned
 * here so the journal's own checks and the replicator share one constant).
 */
export const META_REPLICATED_THROUGH = 'guardian_replicated_through';
/**
 * The frame hash the replication watermark was receipted AT (written by
 * GuardianReplicator beside guardian_replicated_through). Binds the
 * watermark to a specific history instead of a bare height: a positive
 * watermark is only ever trusted when this hash exists and resolves against
 * the retained frame store (see resolveWatermarkAnchor).
 */
export const META_REPLICATED_THROUGH_HASH = 'guardian_replicated_through_hash';
/** The guardian-set generation (wire 5.9); absent reads as 1. */
const META_GUARDIAN_GENERATION = 'guardian_generation_v1';
/**
 * The rest of a guardian-set rotation's metadata (wire 5.9), named here
 * only so the empty-store check below can admit it: the modules that write
 * these keys (guardian-rotation.ts, guardian-replication.ts) import this
 * one, so the names are repeated rather than imported, and the phase 2
 * tests pin each copy to its writer's constant. Not exported: the recovery
 * barrel already exports the writers' names.
 */
const META_ROTATION_PENDING = 'guardian_rotation_pending_v1';
const META_RETIRE_PENDING = 'guardian_retire_pending_v1';
const META_GUARDIAN_SET_ENTRIES = 'guardian_set_v1';

/**
 * The frame hash a watermark at `sequence` must have been receipted at, from
 * the retained store alone, or null when the store cannot prove one.
 *
 * Two rows can prove it: the stored frame at `sequence` itself, or, when
 * compaction legitimately pruned that frame, the retained BASE snapshot at
 * `sequence + 1` whose cleartext previousFrameHash names exactly the frame
 * that was pruned. The successor row only counts when it IS the recorded
 * base (META_LAST_SNAPSHOT): a gap that is not the recorded base is a
 * damaged store, not a compacted one. previousFrameHash is trustworthy
 * without decryption because it is bound into the frame's AEAD associated
 * data and verified by every full chain verification.
 */
export function resolveWatermarkAnchor(
	storage: IStorageBackend,
	sequence: bigint
): Buffer | null {
	if (sequence < 1n) return null;
	const receipted = storedFrameHeaderAt(storage, sequence);
	if (receipted) return receipted.frameHash;
	const successor = storedFrameHeaderAt(storage, sequence + 1n);
	if (!successor) return null;
	const base = storage.getRecoveryMeta?.(META_LAST_SNAPSHOT);
	if (base == null || !/^[1-9]\d*$/.test(base)) return null;
	if (BigInt(base) !== sequence + 1n) return null;
	return successor.previousFrameHash;
}

/**
 * Every recovery_meta key that only ever exists because FRAMES existed. A
 * store with ZERO frames must carry none of them: any survivor means the
 * frames were destroyed around it, and rewriting from "fresh" would fork
 * the chain from every replica still holding the erased history. The
 * writer epoch is deliberately NOT here: lease acquisition legitimately
 * records it before the first frame is ever written.
 */
const FRAME_DERIVED_META_KEYS = [
	META_TIP_SEQUENCE,
	META_TIP_HASH,
	META_LAST_SNAPSHOT,
	META_DELTA_BYTES,
	META_LAST_SNAPSHOT_WRITTEN,
	META_LAST_SNAPSHOT_GROUP,
	META_SNAPSHOT_SCHEMA,
	META_DURABILITY_FLOOR,
	META_BACKFILL_LOST
] as const;

/** Every journal-owned key, for restore-target emptiness checks. */
const JOURNAL_META_RESIDUE_KEYS = [
	...FRAME_DERIVED_META_KEYS,
	META_WRITER_EPOCH
] as const;

/**
 * The recovery_meta keys that may legitimately exist BEFORE a journal's
 * first frame, WITH the exact value shapes they may legitimately hold:
 * lease acquisition and namespace registration run ahead of the first
 * commit, and the node's startup repair marker is written before restore,
 * but only as the bare 'owed' sentinel (a numeric receipt target implies
 * frames existed, so it can never precede frame 1). A guardian-set
 * rotation can run before the first frame too (issue #862): its intent,
 * and after the switch the generation, the configured set and the
 * retirement owed to the outgoing set. Everything else present over an
 * EMPTY frame store, and every allowed key holding a value outside its
 * legitimate shape, is residue of destroyed history. That includes every
 * replication watermark, main or a rotation's prefixed copy: nothing
 * receipted is ABSENCE, so a watermark exists only because frames did.
 * The scan refuses BY PRESENCE: an explicitly stored empty string is
 * presence, not absence.
 */
const isJsonObject = (value: string): boolean => {
	try {
		const parsed: unknown = JSON.parse(value);
		return parsed !== null && typeof parsed === 'object';
	} catch {
		return false;
	}
};
/** A persisted rotation record: exactly what its loader accepts (version 1). */
const isVersionOneRecord = (value: string): boolean => {
	try {
		const parsed: unknown = JSON.parse(value);
		return (
			parsed !== null &&
			typeof parsed === 'object' &&
			!Array.isArray(parsed) &&
			(parsed as { version?: unknown }).version === 1
		);
	} catch {
		return false;
	}
};
/** A configured guardian set: a non-empty list of entries naming a guardian. */
const isGuardianSetEntries = (value: string): boolean => {
	try {
		const parsed: unknown = JSON.parse(value);
		return (
			Array.isArray(parsed) &&
			parsed.length > 0 &&
			parsed.every(
				(entry: unknown) =>
					entry !== null &&
					typeof entry === 'object' &&
					typeof (entry as { guardianId?: unknown }).guardianId === 'string'
			)
		);
	} catch {
		return false;
	}
};
const EMPTY_STORE_ALLOWED_META: ReadonlyMap<
	string,
	(value: string) => boolean
> = new Map([
	[META_WRITER_EPOCH, (value: string): boolean => /^[1-9]\d*$/.test(value)],
	// The lease and the pending records are JSON artifacts; a value their
	// loaders could never parse is residue or corruption, not a
	// legitimate pre-frame state.
	['writer_lease_v1', isJsonObject],
	['restore_pending_acquisition_v1', isJsonObject],
	['guardian_pending_registration_v1', isJsonObject],
	['startup_repair_tail', (value: string): boolean => value === 'owed'],
	// A rotation's intent survives an abort by design, so a restart resumes
	// it (wire 5.9); the switch records the rest, and the boot follow loop
	// records the generation and the set a rotation moved to. A generation
	// is only ever written as g+1, so 1 is never a stored value.
	[META_ROTATION_PENDING, isVersionOneRecord],
	[META_RETIRE_PENDING, isVersionOneRecord],
	[
		META_GUARDIAN_GENERATION,
		(value: string): boolean => /^(?:[2-9]|[1-9]\d+)$/.test(value)
	],
	[META_GUARDIAN_SET_ENTRIES, isGuardianSetEntries]
]);

/**
 * The journal's recovery_meta keys, exported for the capsule (spec 5.4),
 * which snapshots them alongside the stored frames so a restore can install
 * a verifiable journal into an empty database.
 */
export const JOURNAL_META_KEYS = {
	tipSequence: META_TIP_SEQUENCE,
	tipHash: META_TIP_HASH,
	writerEpoch: META_WRITER_EPOCH,
	lastSnapshot: META_LAST_SNAPSHOT,
	lastSnapshotWritten: META_LAST_SNAPSHOT_WRITTEN,
	durabilityFloor: META_DURABILITY_FLOOR,
	backfillLost: META_BACKFILL_LOST,
	/** The guardian-set generation (wire 5.9); absent reads as 1. */
	generation: META_GUARDIAN_GENERATION
} as const;

/**
 * Keep the longest tail of `rows` (oldest first, so the newest) under which
 * the frame fits, applying each trial through `apply`; returns how many were
 * kept. Rows encode to similar sizes, so the average predicts the count and
 * each correction drops at least one more.
 */
function keepNewestThatFit<T>(
	rows: T[],
	apply: (kept: T[]) => void,
	size: () => number,
	ceiling: number
): number {
	const full = size();
	if (full <= ceiling) return rows.length;
	apply([]);
	const bare = size();
	if (bare >= ceiling) return 0;
	const perRow = (full - bare) / rows.length;
	let kept = Math.min(rows.length - 1, Math.floor((ceiling - bare) / perRow));
	while (kept > 0) {
		apply(rows.slice(rows.length - kept));
		const over = size() - ceiling;
		if (over <= 0) return kept;
		kept -= Math.max(1, Math.ceil(over / perRow));
	}
	apply([]);
	return 0;
}

/** Deltas between full-state snapshot frames. */
const DEFAULT_SNAPSHOT_INTERVAL_FRAMES = 256;
/** Delta plaintext bytes between snapshots (spec 5.3: N frames OR M bytes). */
const DEFAULT_SNAPSHOT_INTERVAL_BYTES = 4 * 1024 * 1024;
/** Frames compaction will hold back for a lagging replica before forcing. */
const DEFAULT_MAX_RETAINED_FRAME_GAP = 1024;

export interface IRecoveryJournalOptions {
	/**
	 * The durability mode the writer is operating under (spec 5.8, Phase 6).
	 * Stamped onto every frame this journal writes, which is what lets a
	 * restore PROVE that the state it recovered covers everything a peer could
	 * have seen. Omit for a journal-only node that configured no mode; its
	 * frames carry no declaration, which reads exactly like `local`.
	 */
	durability?: RecoveryDurability;
	/**
	 * Called when a configured downgrade away from `quorum` is refused because
	 * the journal already contains quorum frames (see stickyQuorum below).
	 * Purely for operator visibility; the refusal is not optional.
	 */
	onDurabilityRefused?: (detail: string) => void;
	/**
	 * The lowest frame sequence that must SURVIVE compaction, because a
	 * replica still needs it (Phase 6). Guardians hold an immutable chain from
	 * a root-committed origin and accept only `logHead.sequence + 1`
	 * (docs/RECOVERY-GUARDIAN-WIRE.md, ORIGIN is "IMMUTABLE... never changing
	 * for the life of the namespace"), so a frame pruned before it replicated
	 * can never be delivered: that guardian sits one behind forever, every
	 * later record is refused with a sequence gap, and in quorum mode every
	 * barrier on the node blocks permanently.
	 *
	 * Return `replicatedThrough() + 1`. Omit for a journal with no replicas,
	 * which compacts exactly as it did before Phase 6.
	 */
	retainFrom?: () => bigint;
	/**
	 * Ceiling on the SEQUENCE GAP compaction will hold back waiting for a
	 * replica, after which it prunes anyway. Without it a permanently dead
	 * guardian would grow the journal without bound. Default 1024 outside
	 * quorum mode, and NO ceiling at all in quorum mode.
	 *
	 * A gap rather than a frame count, and the distinction is deliberate: past
	 * compactions mean the retained rows are at most the gap, never more, so
	 * measuring the gap trips the ceiling no later than counting rows would.
	 *
	 * The asymmetry between the modes is the important part. Crossing the
	 * ceiling deletes frames that, by definition, `required` guardians never
	 * accepted, so they exist nowhere: no guardian can repair another from
	 * records none of them hold. The namespace is then finished, because the
	 * origin is immutable and every guardian behind that point refuses every
	 * later record with a sequence gap. Under a quorum barrier that is not a
	 * degraded node, it is a permanently frozen one. Unbounded disk is
	 * recoverable; a dead namespace is not. Quorum mode also throttles itself
	 * while the quorum is behind, which is exactly the pressure the ceiling
	 * exists to relieve in the other modes, so setting one here is opting in
	 * to destroying the namespace and must be explicit.
	 */
	maxRetainedFrameGap?: number;
	/** Compaction pruned frames a replica had not yet received. */
	onCompactionForced?: (detail: string) => void;
	/**
	 * Reader for the ACTIVE writer-lease epoch, injected by the owner
	 * (import-cycle-free: the lease module imports from this one). When
	 * present, every frame's epoch must EQUAL the lease epoch; a mismatch
	 * means guardians would receipt ciphertext under an epoch a restore
	 * later reconstructs differently, making the receipted frame
	 * undecryptable. Return null when no lease exists; throw on a corrupt
	 * lease to refuse the write.
	 */
	activeLeaseEpoch?: () => bigint | null;
	/** Append a snapshot frame after this many delta frames. Default 256. */
	snapshotIntervalFrames?: number;
	/**
	 * Append a snapshot frame once this many delta plaintext bytes have
	 * accumulated since the last snapshot, whichever of the two limits trips
	 * first. Default 4 MiB. Bounds journal growth when individual transitions
	 * are large (a busy channel's full state per frame).
	 */
	snapshotIntervalBytes?: number;
	/**
	 * The largest record ciphertext every replica accepts (the smallest
	 * `maxCiphertextBytes` the guardian set advertises). A guardian refuses a
	 * bigger record and, accepting only `logHead.sequence + 1`, every record
	 * after it, for good. Snapshots are held under it by dropping their oldest
	 * history (see fitSnapshotUnderCeiling). Omit for a journal with no
	 * replicas.
	 */
	maxFrameCiphertextBytes?: () => number;
	/**
	 * The ceiling above cost a snapshot some of its history (`trimmed`), or
	 * a frame is over it with nothing left to drop (`oversized`: the
	 * guardians will refuse it).
	 */
	onFrameCeiling?: (event: {
		outcome: 'trimmed' | 'oversized';
		detail: string;
	}) => void;
}

/**
 * Derive the recovery master key from the node's root secret
 * (spec 5.3 key derivation; info strings verified non-colliding with 3.6).
 */
export function deriveRecoveryMasterKey(secret: Buffer): Buffer {
	return hkdfKey(secret, 'beignet-recovery-v1');
}

/** Per-epoch frame key: HKDF(master, info || nodeId || writerEpoch). */
export function deriveFrameKey(
	masterKey: Buffer,
	nodeId: Buffer,
	writerEpoch: bigint
): Buffer {
	const epoch = Buffer.alloc(8);
	epoch.writeBigUInt64BE(writerEpoch);
	return hkdfKey(
		masterKey,
		'beignet-recovery-frame-v1' + nodeId.toString('hex') + epoch.toString('hex')
	);
}

/** AAD binding a frame to its node, epoch, position and predecessor. */
export function frameAad(
	nodeId: Buffer,
	writerEpoch: bigint,
	sequence: bigint,
	previousFrameHash: Buffer
): Buffer {
	const numbers = Buffer.alloc(16);
	numbers.writeBigUInt64BE(writerEpoch, 0);
	numbers.writeBigUInt64BE(sequence, 8);
	return Buffer.concat([nodeId, numbers, previousFrameHash]);
}

/**
 * Encrypt one frame under an EXPLICIT 96-bit IV. From wire spec revision 4
 * the journal derives it deterministically (deriveFrameIv over recovery_id,
 * epoch, sequence and frame hash) instead of drawing it from the CSPRNG: a
 * VM snapshot rollback that replays RNG state can repeat a random IV under
 * the same key across DIFFERENT plaintexts, while the deterministic form
 * can only collide by encrypting the identical plaintext at the identical
 * position, which is harmless. The IV travels with the ciphertext, so
 * frames written before the switch stay decryptable forever.
 */
export function encryptFrame(
	frameKey: Buffer,
	plaintext: Buffer,
	aad: Buffer,
	iv: Buffer
): Buffer {
	if (iv.length !== IV_LENGTH) {
		throw new Error(`Frame IV must be ${IV_LENGTH} bytes, got ${iv.length}`);
	}
	const sealed = aes256GcmEncrypt(frameKey, iv, plaintext, aad);
	return Buffer.concat([
		iv,
		sealed.subarray(sealed.length - TAG_LENGTH),
		sealed.subarray(0, sealed.length - TAG_LENGTH)
	]);
}

export function decryptFrame(
	frameKey: Buffer,
	payload: Buffer,
	aad: Buffer
): Buffer {
	if (payload.length < IV_LENGTH + TAG_LENGTH) {
		throw new Error('Recovery frame ciphertext is truncated');
	}
	const iv = payload.subarray(0, IV_LENGTH);
	const tag = payload.subarray(IV_LENGTH, IV_LENGTH + TAG_LENGTH);
	const ciphertext = payload.subarray(IV_LENGTH + TAG_LENGTH);
	return aes256GcmDecrypt(frameKey, iv, Buffer.concat([ciphertext, tag]), aad);
}

/**
 * True when the backend can persist journal frames. Compaction
 * (deleteRecoveryFramesBelow) is required, not optional: verification demands
 * the first retained frame BE the recorded snapshot, which only holds when
 * snapshots actually prune the deltas below them.
 */
export function journalSupported(storage: IStorageBackend): boolean {
	return (
		// Older adapters with no archive support can still journal ordinary
		// channels. Partial support can silently omit custody and is refused.
		([
			storage.saveFforVoucher,
			storage.loadFforVoucher,
			storage.loadAllFforVouchers
		].every((m) => typeof m === 'function') ||
			[
				storage.saveFforVoucher,
				storage.loadFforVoucher,
				storage.loadAllFforVouchers
			].every((m) => m === undefined)) &&
		typeof storage.saveRecoveryFrame === 'function' &&
		typeof storage.loadRecoveryFrames === 'function' &&
		typeof storage.deleteRecoveryFramesBelow === 'function' &&
		typeof storage.getRecoveryMeta === 'function' &&
		typeof storage.setRecoveryMeta === 'function' &&
		// Snapshots must be able to carry EVERY key-index row, deleted
		// channels included: a backend that can only enumerate live
		// channels would hand reconstruction a reset next-index and reopen
		// key reuse, so it does not get a journal at all.
		typeof storage.loadAllChannelKeyIndices === 'function' &&
		// Snapshots must carry EVERY BOLT 12 invoice path_id row and a
		// restore must be able to write them back: a backend that cannot
		// persist or enumerate path_ids would restore claimable preimages
		// whose invoices can never be authenticated (every incoming HTLC
		// fails payment_path_id_mismatch), so it does not get a journal.
		typeof storage.saveInvoicePathId === 'function' &&
		typeof storage.loadAllInvoicePathIds === 'function' &&
		// The write gate's empty-store scan must be able to see EVERY
		// metadata key: a backend that cannot enumerate cannot reveal
		// unknown residue of destroyed history, so it does not get a
		// journal either.
		typeof storage.listRecoveryMetaKeys === 'function' &&
		// Compaction that destroys the replication watermark's anchor must
		// be able to RESET the watermark keys atomically; a backend that
		// cannot delete metadata would leave a positive mark behind that
		// resolves against nothing, permanently refusing every later write.
		typeof storage.deleteRecoveryMeta === 'function'
	);
}

/**
 * What the journal's newest frame declares about the mode it was written
 * under. `unreadable` is kept distinct from `absent` because they justify
 * different conclusions: nothing was ever written, versus something was and we
 * cannot see what.
 */
export type TipDurability =
	| { tip: 'absent' }
	| { tip: 'present'; durability: RecoveryDurability | undefined }
	| { tip: 'unreadable'; reason: string };

/** Read the durability declaration off the newest stored frame. */
export function readTipDurability(
	storage: IStorageBackend,
	masterKey: Buffer,
	nodeId: Buffer
): TipDurability {
	const tipSequence = storage.getRecoveryMeta?.(META_TIP_SEQUENCE);
	if (tipSequence == null) return { tip: 'absent' };
	// Only the tip row: sequence > tip-1 is exactly the newest frame.
	const rows = storage.loadRecoveryFrames?.(Number(BigInt(tipSequence) - 1n));
	const row = rows?.[rows.length - 1];
	if (!row) {
		return { tip: 'unreadable', reason: `no stored frame at ${tipSequence}` };
	}
	try {
		const writerEpoch = BigInt(row.writerEpoch);
		const plaintext = decryptFrame(
			deriveFrameKey(masterKey, nodeId, writerEpoch),
			row.ciphertext,
			frameAad(nodeId, writerEpoch, BigInt(row.sequence), row.previousFrameHash)
		);
		return { tip: 'present', durability: decodeFrame(plaintext).durability };
	} catch (error) {
		return {
			tip: 'unreadable',
			reason: error instanceof Error ? error.message : String(error)
		};
	}
}

/**
 * The page count a stored frame's snapshot declares (0 when unpaged), or
 * null when the frame does not decrypt and hash to a snapshot.
 */
export function readSnapshotPageCount(
	row: IStoredRecoveryFrame,
	masterKey: Buffer,
	nodeId: Buffer
): number | null {
	try {
		const writerEpoch = BigInt(row.writerEpoch);
		const plaintext = decryptFrame(
			deriveFrameKey(masterKey, nodeId, writerEpoch),
			row.ciphertext,
			frameAad(nodeId, writerEpoch, BigInt(row.sequence), row.previousFrameHash)
		);
		if (!hashFrame(plaintext).equals(row.frameHash)) return null;
		const snapshot = decodeFrame(plaintext).snapshot;
		return snapshot ? snapshot.pageFrames ?? 0 : null;
	} catch {
		return null;
	}
}

/**
 * Decide the mode this journal will actually stamp, enforcing the ONE rule
 * that keeps the wire-safety proof honest: quorum is STICKY.
 *
 * A restore concludes "this state is exact, resume the channels" from a
 * certified head frame that declares `quorum`. That conclusion is only valid
 * if every frame ABOVE the head was barriered too, because an unbarriered
 * frame could have put state on the wire that the head does not contain. The
 * cheapest way to guarantee that is to forbid the transition entirely: once a
 * chain contains a quorum frame, every later frame in that chain is quorum as
 * well. Upgrades are free and need no rule, since they only add barriers.
 *
 * Evidence comes from two independent places, and either one is enough:
 * the newest frame's own declaration, and a monotonic recovery_meta floor
 * written in the same transaction as the first quorum frame. Two sources
 * because each covers the other's blind spot: a locally corrupted tip frame
 * may still be intact at the guardians (so the tip alone can be lost), and a
 * meta row is not part of the authenticated chain (so meta alone is weaker
 * evidence). An unreadable tip with no floor is deliberately NOT treated as
 * quorum: freezing a node whose journal is merely damaged would time out live
 * HTLCs, and that node's chain cannot be verified by a restorer anyway.
 *
 * The practical consequence to document for operators: to leave quorum mode
 * you start a new namespace, you do not flip a config value.
 */
function resolveDurability(
	storage: IStorageBackend,
	masterKey: Buffer,
	nodeId: Buffer,
	configured: RecoveryDurability | undefined,
	onRefused?: (detail: string) => void
): RecoveryDurability | undefined {
	if (configured === 'quorum') return 'quorum';
	const floor = storage.getRecoveryMeta?.(META_DURABILITY_FLOOR);
	const tip = readTipDurability(storage, masterKey, nodeId);
	const sticky =
		floor === 'quorum' ||
		(tip.tip === 'present' && tip.durability === 'quorum');
	if (!sticky) return configured;
	onRefused?.(
		`this journal already contains quorum frames, so the configured durability ` +
			`'${String(
				configured ?? 'none'
			)}' is refused and the writer stays in quorum mode; ` +
			`a certified head that reads 'quorum' must never be followed by an unbarriered frame`
	);
	return 'quorum';
}

/**
 * Has this database ever promised quorum durability?
 *
 * Callable WITHOUT constructing a journal, which is the point: the sticky
 * rule is enforced inside RecoveryJournal, so a run that builds no journal at
 * all (recovery disabled, or a backend without frame support) escapes it
 * entirely. Such a node keeps operating its channels while appending nothing,
 * so its state advances past a certified head that still reads 'quorum', and
 * a later restore of that chain would claim an exactness it does not have.
 * The node asks this at construction so it can refuse instead.
 *
 * The frame check is skipped when the backend cannot serve frames, which is
 * also the only case where the meta floor is the sole evidence available.
 */
export function chainPromisedQuorum(
	storage: IStorageBackend,
	masterKey: Buffer,
	nodeId: Buffer
): boolean {
	if (storage.getRecoveryMeta?.(META_DURABILITY_FLOOR) === 'quorum')
		return true;
	if (typeof storage.loadRecoveryFrames !== 'function') return false;
	const tip = readTipDurability(storage, masterKey, nodeId);
	return tip.tip === 'present' && tip.durability === 'quorum';
}

/**
 * Has compaction ever pruned frames the quorum never received? Returns the
 * recorded detail, or null.
 *
 * Journal free, like chainPromisedQuorum and for the same reason: the fact
 * outlives the object that recorded it and has to be readable by a barrier and
 * an operator surface that hold no journal. It is also the reason the fact is
 * PERSISTED at all. Before this, a forced prune was a log line, and the next
 * process start could not tell a permanently dead namespace from a guardian
 * set that was merely unreachable, which is precisely the pair a node must
 * distinguish: one waits, and the other never will.
 */
export function chainLostBackfill(storage: IStorageBackend): string | null {
	return storage.getRecoveryMeta?.(META_BACKFILL_LOST) ?? null;
}

/**
 * The highest frame sequence this database can SHOW, or null when the
 * journal's own bookkeeping and the frames on disk disagree.
 *
 * A replication watermark is only ever a statement about frames this device
 * can produce, so this is the ceiling one has to be checked against. The
 * recorded tip and the newest stored ROW must agree on sequence AND frame
 * hash: rows are AEAD bound to (nodeId, epoch, sequence, previousFrameHash),
 * so anyone without the frame key can DELETE frames but never forge a higher
 * one, and deletion is exactly the rollback this is looking for.
 *
 * Callable without a journal object and without the frame key, because the
 * caller that needs it holds neither, and cheap enough for startup: one meta
 * read and one row, no decryption and no chain walk.
 */
export function storedTipSequence(storage: IStorageBackend): bigint | null {
	const tip = storage.getRecoveryMeta?.(META_TIP_SEQUENCE);
	const tipHash = storage.getRecoveryMeta?.(META_TIP_HASH);
	const span = storedFrameSpan(storage);
	if (tip == null || tipHash == null || !/^\d+$/.test(tip)) {
		// A virgin database is the only honest reading of "no tip", so a frame
		// underneath one means the bookkeeping does not describe the frames.
		return span == null ? 0n : null;
	}
	const sequence = BigInt(tip);
	if (sequence === 0n) return span == null ? 0n : null;
	// The newest row must BE the tip: a row above it is as much a mismatch
	// as a missing one.
	if (span == null || BigInt(span.maxSequence) !== sequence) return null;
	const row = storedFrameHeaderAt(storage, sequence);
	if (!row) return null;
	let recorded: Buffer;
	try {
		// Strict: bare Buffer.from would decode a valid prefix of a malformed
		// record and prove the tip with it (issue #317). Malformed bookkeeping
		// is UNPROVABLE, not a throw: both callers fail closed on null with
		// their own refusal messages.
		recorded = decodeStoredHashHex(tipHash, 'journal tip hash');
	} catch {
		return null;
	}
	return row.frameHash.equals(recorded) ? sequence : null;
}

export class RecoveryJournal implements IRecoveryJournalSink {
	private readonly storage: IStorageBackend;
	private readonly masterKey: Buffer;
	private readonly nodeId: Buffer;
	private readonly recoveryId: Buffer;
	private readonly snapshotInterval: number;
	private readonly snapshotIntervalBytes: number;
	/** The mode every frame this journal writes declares (spec 5.8). */
	private readonly durability: RecoveryDurability | undefined;
	private readonly retainFrom: (() => bigint) | undefined;
	/** null means no ceiling: the prune is never forced. */
	private readonly maxRetainedFrameGap: number | null;
	private readonly onCompactionForced: ((detail: string) => void) | undefined;
	private readonly maxFrameCiphertextBytes: (() => number) | undefined;
	private readonly onFrameCeiling: IRecoveryJournalOptions['onFrameCeiling'];
	/** Set once this run's first append has re-based the chain (see appendFrame). */
	private rebasedThisRun = false;
	/**
	 * The last frame of the newest snapshot this run wrote, its last page
	 * when paged. The frame interval counts from here: counting from the
	 * snapshot itself, a snapshot with an interval's worth of pages would
	 * be rewritten on every append. Every run writes a snapshot before its
	 * first interval check, so memory is enough.
	 */
	private snapshotGroupEnd: bigint | null = null;
	/** One-shot: the write boundary validated the stored schema marker. */
	private writeSchemaChecked = false;
	/**
	 * The highest tip sequence this run has OBSERVED in storage. Only ever
	 * raised at check time (never on our own writes, so a rolled-back
	 * transaction cannot wedge it): a stored tip below it, or a vanished
	 * tip after it moved past zero, means the store was rewritten under
	 * this writer's feet.
	 */
	private tipFloor = 0n;
	/**
	 * The exact tip this run last WROTE successfully, cleared by
	 * onCommitRollback when the surrounding transaction failed: the next
	 * write requires the stored tip to still BE this tip, so frames or
	 * metadata destroyed under a live writer refuse the next commit
	 * instead of silently re-basing.
	 */
	private lastWrittenTip: { sequence: bigint; hashHex: string } | null = null;
	/**
	 * The first retained sequence this run VERIFIED (one-shot) or produced
	 * (compaction). Together with the tip and the primary key's uniqueness,
	 * an exact count against this minimum proves the retained chain lost
	 * nothing: not its tail, not an interior frame, and not its prefix.
	 */
	private expectedRetainedMin: bigint | null = null;
	/**
	 * The highest writer epoch this run has observed or written. The epoch
	 * defaulting to 1 when its record is missing is only safe on a journal
	 * that never had one: after that, a vanished or regressed epoch means
	 * the next frame would encrypt under the wrong key while guardians
	 * receipt it under the active lease epoch, leaving a receipted frame a
	 * restore cannot decrypt.
	 */
	private epochFloor = 1n;
	/** Injected reader for the active writer-lease epoch (cycle-free). */
	private readonly activeLeaseEpoch?: () => bigint | null;

	/**
	 * @param recoveryId The guardian namespace (wire spec 1.1): the x-only
	 *   recovery root public key. It keys the DETERMINISTIC frame IV
	 *   (wire 3.2) and is deliberately NOT the Lightning node id: every
	 *   other IV input is visible in a stored record, so a node-id-keyed IV
	 *   would let anyone test a candidate Lightning identity against a
	 *   record and break unlinkability.
	 */
	constructor(
		storage: IStorageBackend,
		masterKey: Buffer,
		nodeId: Buffer,
		recoveryId: Buffer,
		options: IRecoveryJournalOptions = {}
	) {
		requireOrdinaryChannels(storage);
		if (!journalSupported(storage)) {
			throw new Error('Storage backend does not support the recovery journal');
		}
		if (recoveryId.length !== 32) {
			throw new Error('recoveryId must be 32 bytes (x-only recovery root)');
		}
		this.storage = storage;
		this.masterKey = masterKey;
		this.nodeId = nodeId;
		this.recoveryId = recoveryId;
		this.snapshotInterval =
			options.snapshotIntervalFrames ?? DEFAULT_SNAPSHOT_INTERVAL_FRAMES;
		this.snapshotIntervalBytes =
			options.snapshotIntervalBytes ?? DEFAULT_SNAPSHOT_INTERVAL_BYTES;
		this.durability = resolveDurability(
			storage,
			masterKey,
			nodeId,
			options.durability,
			options.onDurabilityRefused
		);
		if (
			(storage as { [finalWalletStorage]?: boolean })[finalWalletStorage] ===
				true &&
			this.durability !== 'local'
		) {
			throw new Error(
				'Final wallet recovery journal supports local (peer-storage) durability only'
			);
		}
		this.retainFrom = options.retainFrom;
		// `this.durability` is already resolved above, sticky rule included, so
		// a chain that was forced into quorum mode also loses the ceiling.
		this.maxRetainedFrameGap =
			options.maxRetainedFrameGap ??
			(this.durability === 'quorum' ? null : DEFAULT_MAX_RETAINED_FRAME_GAP);
		this.onCompactionForced = options.onCompactionForced;
		this.maxFrameCiphertextBytes = options.maxFrameCiphertextBytes;
		this.onFrameCeiling = options.onFrameCeiling;
		this.activeLeaseEpoch = options.activeLeaseEpoch;
	}

	/** The mode this journal stamps on its frames, after the sticky rule. */
	getDurability(): RecoveryDurability | undefined {
		return this.durability;
	}

	/**
	 * Snapshot of every mutable in-memory field, taken when a write attempt
	 * BEGINS. The journal owns its own attempt lifecycle: the checkpoint is
	 * discarded when the surrounding transaction commits and fully restored
	 * when it rolls back OR when the attempt's own guards refuse, so a
	 * failure can neither erase evidence (a refusal must not clear the
	 * expected tip) nor leave phantoms (a rolled-back re-base must not stay
	 * marked as re-based, a rolled-back interval snapshot must not keep a
	 * raised floor).
	 */
	private writeAttemptCheckpoint: {
		lastWrittenTip: { sequence: bigint; hashHex: string } | null;
		tipFloor: bigint;
		epochFloor: bigint;
		expectedRetainedMin: bigint | null;
		rebasedThisRun: boolean;
		snapshotGroupEnd: bigint | null;
		writeSchemaChecked: boolean;
	} | null = null;

	private beginWriteAttempt(): void {
		// The floors captured here are RAISED to what durable storage holds
		// at this instant, BEFORE the attempt writes anything: an
		// observation of pre-transaction state is a fact about disk, and a
		// later rollback of the attempt must not un-know it (that is
		// exactly how a failed write let a lost journal restart at frame 1).
		let durableTip = 0n;
		const tipSeq = this.storage.getRecoveryMeta!(META_TIP_SEQUENCE);
		if (tipSeq != null && /^\d+$/.test(tipSeq)) durableTip = BigInt(tipSeq);
		let durableEpoch = 1n;
		const epochRaw = this.storage.getRecoveryMeta!(META_WRITER_EPOCH);
		if (epochRaw != null && /^[1-9]\d*$/.test(epochRaw)) {
			durableEpoch = BigInt(epochRaw);
		}
		const maxBig = (a: bigint, b: bigint): bigint => (a > b ? a : b);
		this.writeAttemptCheckpoint = {
			lastWrittenTip: this.lastWrittenTip,
			tipFloor: maxBig(this.tipFloor, durableTip),
			epochFloor: maxBig(this.epochFloor, durableEpoch),
			expectedRetainedMin: this.expectedRetainedMin,
			rebasedThisRun: this.rebasedThisRun,
			snapshotGroupEnd: this.snapshotGroupEnd,
			writeSchemaChecked: this.writeSchemaChecked
		};
	}

	private settleWriteAttempt(committed: boolean): void {
		const checkpoint = this.writeAttemptCheckpoint;
		this.writeAttemptCheckpoint = null;
		if (committed || !checkpoint) return;
		this.lastWrittenTip = checkpoint.lastWrittenTip;
		this.tipFloor = checkpoint.tipFloor;
		this.epochFloor = checkpoint.epochFloor;
		this.expectedRetainedMin = checkpoint.expectedRetainedMin;
		this.rebasedThisRun = checkpoint.rebasedThisRun;
		this.snapshotGroupEnd = checkpoint.snapshotGroupEnd;
		this.writeSchemaChecked = checkpoint.writeSchemaChecked;
	}

	/**
	 * The surrounding commit COMMITTED: the attempt's state is now durable,
	 * so the checkpoint is discarded.
	 */
	onCommitCommitted(): void {
		this.settleWriteAttempt(true);
	}

	/**
	 * The surrounding commit ROLLED BACK (or failed before reaching the
	 * journal at all, in which case no checkpoint exists and this is a
	 * no-op): restore every in-memory field to its pre-attempt value. This
	 * is deliberately a full restore, never a clear: clearing evidence on
	 * a refusal is exactly how a forked frame 1 slipped past a retry.
	 */
	onCommitRollback(): void {
		this.settleWriteAttempt(false);
	}

	/**
	 * Journal one transition. Runs INSIDE RecoveryManager.commit's storage
	 * transaction: the frame commits with the transition or not at all, and
	 * the tip in recovery_meta always matches the last committed frame.
	 *
	 * The tip is read from recovery_meta on every append rather than cached:
	 * inside the transaction the read is consistent, and a rollback discards
	 * the tip update with everything else, so there is no cache to un-poison.
	 *
	 * A journal that has never written (no tip) starts with a BOOTSTRAP
	 * snapshot instead of a delta: the node may carry state that predates
	 * journaling, and deltas alone could never rebuild it. The snapshot is
	 * taken after this transition's mutations have applied (commit order), so
	 * it already contains their effects and the delta itself is not appended;
	 * reconstruction applies a snapshot and only the frames AFTER it.
	 *
	 * The FIRST append of each process run over an existing journal also
	 * snapshots instead of appending a delta. The journal is opt-in config, so
	 * the tables may have drifted while it was disabled; a delta would chain
	 * cleanly onto the stale tip and reconstruction would then verify and
	 * silently miss the drift. Re-basing on the current tables (this
	 * transition's effects included, exactly like bootstrap) makes a clean
	 * verification mean a complete one again, whatever happened between runs.
	 */
	appendFrame(
		mutations: RecoveryMutation[],
		outboundMessages: RecoveryOutboundMessage[]
	): bigint {
		// The attempt lifecycle is the journal's own: checkpoint everything
		// mutable NOW; the manager signals commit or rollback afterwards.
		this.beginWriteAttempt();
		const tipSequence = this.storage.getRecoveryMeta!(META_TIP_SEQUENCE);
		if (tipSequence == null) {
			// The bootstrap snapshot CONTAINS this transition's effects, so the
			// snapshot frame is the one that carries it, together with any page
			// frames its rows spilled into.
			const last = this.appendSnapshotFrame(1n, GENESIS_HASH);
			this.rebasedThisRun = true;
			return last;
		}
		if (!this.rebasedThisRun) {
			const rebaseSequence = BigInt(tipSequence) + 1n;
			const last = this.appendSnapshotFrame(
				rebaseSequence,
				this.storedTipHash()
			);
			this.rebasedThisRun = true;
			return last;
		}

		const delta: RecoveryFrame = {
			version: 1,
			writerEpoch: this.writerEpoch(),
			sequence: BigInt(tipSequence) + 1n,
			previousFrameHash: this.storedTipHash(),
			timestamp: Date.now(),
			mutations,
			outboundMessages
		};
		const labelled = this.moveLabelsOutOfDelta(delta);
		let { frameHash, plaintextBytes } = this.writeFrame(delta);
		let sequence = delta.sequence;
		// Each labelled row follows in a frame of its own, in this same
		// transaction, so the transition is durable once its labels are.
		for (const row of labelled) {
			sequence += 1n;
			const written = this.writeFrame({
				version: 1,
				writerEpoch: delta.writerEpoch,
				sequence,
				previousFrameHash: frameHash,
				timestamp: delta.timestamp,
				mutations: [row],
				outboundMessages: []
			});
			frameHash = written.frameHash;
			plaintextBytes += written.plaintextBytes;
		}

		// Snapshot on whichever bound trips first (spec 5.3): N delta frames
		// or M bytes of delta plaintext since the last snapshot.
		// Cadence follows snapshots WRITTEN, not the verified base: a base held
		// back for a lagging replica would otherwise read as "no snapshot for
		// ages" and fire one on every single append.
		const lastSnapshot =
			this.snapshotGroupEnd ??
			BigInt(
				this.storage.getRecoveryMeta!(META_LAST_SNAPSHOT_WRITTEN) ??
					this.storage.getRecoveryMeta!(META_LAST_SNAPSHOT) ??
					'0'
			);
		const deltaBytes =
			Number(this.storage.getRecoveryMeta!(META_DELTA_BYTES) ?? '0') +
			plaintextBytes;
		this.storage.setRecoveryMeta!(META_DELTA_BYTES, String(deltaBytes));
		if (
			sequence - lastSnapshot >= BigInt(this.snapshotInterval) ||
			deltaBytes >= this.snapshotIntervalBytes
		) {
			this.appendSnapshotFrame(sequence + 1n, frameHash);
		}
		return sequence;
	}

	/** The sequence the next appended frame will take (1 on bootstrap). */
	nextSequence(): bigint {
		const tip = this.storage.getRecoveryMeta!(META_TIP_SEQUENCE);
		return tip == null ? 1n : BigInt(tip) + 1n;
	}

	/**
	 * Encoded bytes one mutation can take in a frame of its own without a
	 * guardian refusing the frame, or undefined with no replicas. Measured
	 * with the widest header storage can hold, so it holds for a delta at
	 * any sequence and for a snapshot page alike.
	 */
	mutationRoom(): number | undefined {
		const ceiling = this.maxFrameCiphertextBytes?.();
		if (ceiling === undefined) return undefined;
		const widest = BigInt(Number.MAX_SAFE_INTEGER);
		const frame: RecoveryFrame = {
			version: 1,
			writerEpoch: widest,
			sequence: widest,
			previousFrameHash: GENESIS_HASH,
			timestamp: Number.MAX_SAFE_INTEGER,
			mutations: [],
			outboundMessages: []
		};
		this.stampFramePolicy(frame);
		return ceiling - encodeFrame(frame).length - FRAME_CIPHERTEXT_OVERHEAD;
	}

	/** The journal tip, or null when nothing has been journaled. */
	getTip(): { sequence: bigint; frameHash: Buffer } | null {
		const sequence = this.storage.getRecoveryMeta!(META_TIP_SEQUENCE);
		const hash = this.storage.getRecoveryMeta!(META_TIP_HASH);
		if (sequence == null || hash == null) return null;
		return {
			sequence: BigInt(sequence),
			frameHash: decodeStoredHashHex(hash, 'journal tip hash')
		};
	}

	/** The stored tip hash, strictly decoded; GENESIS_HASH before any frame. */
	private storedTipHash(): Buffer {
		const hash = this.storage.getRecoveryMeta!(META_TIP_HASH);
		if (hash == null) return GENESIS_HASH;
		return decodeStoredHashHex(hash, 'journal tip hash');
	}

	/**
	 * Decrypt and verify the stored chain against the recorded tip.
	 *
	 * Detects: a tampered payload (AEAD failure), a reordered or transplanted
	 * frame (AAD sequence binding plus previousFrameHash linkage), a frame
	 * whose plaintext does not match its recorded hash, a gap in the sequence,
	 * and a truncated tail (chain ends below the recorded tip). Throws on the
	 * first violation; returns the decoded frames on success.
	 */
	loadVerifiedFrames(): VerifiedRecoveryChain {
		return verifyFrameChain(
			this.storage.loadRecoveryFrames!(),
			{
				tipSequence: this.storage.getRecoveryMeta!(META_TIP_SEQUENCE),
				tipHash: this.storage.getRecoveryMeta!(META_TIP_HASH),
				lastSnapshotSequence: this.storage.getRecoveryMeta!(META_LAST_SNAPSHOT)
			},
			this.masterKey,
			this.nodeId
		);
	}

	/**
	 * Re-base the chain on the current tables NOW, in its own transaction,
	 * instead of waiting for this run's first append to do it. Called before
	 * the first capsule of a run is composed (spec 5.4): a journal left stale
	 * by a recovery-disabled period must never be replicated, or the capsule's
	 * SCB and its inline Tier 2 journal would describe different points in
	 * time and a restore inside the refresh-throttle window would resurrect
	 * the stale state. Idempotent per run; appendFrame's own per-run re-base
	 * is skipped once this ran. Throws when the frame store cannot accept the
	 * snapshot (corrupt metadata); callers degrade to an SCB-only capsule.
	 */
	prepareForReplication(): void {
		if (this.rebasedThisRun) return;
		this.assertOwnsTransaction('prepareForReplication');
		// This path OWNS its transaction, so it owns the attempt lifecycle
		// too: a rollback restores every in-memory field (a failed re-base
		// must not leave rebasedThisRun true or a phantom written tip).
		this.beginWriteAttempt();
		try {
			this.storage.transaction(() => {
				const tipSequence = this.storage.getRecoveryMeta!(META_TIP_SEQUENCE);
				if (tipSequence == null) {
					this.appendSnapshotFrame(1n, GENESIS_HASH);
				} else {
					this.appendSnapshotFrame(
						BigInt(tipSequence) + 1n,
						this.storedTipHash()
					);
				}
			});
		} catch (err) {
			this.settleWriteAttempt(false);
			throw err;
		}
		this.settleWriteAttempt(true);
		this.rebasedThisRun = true;
	}

	// ─────────────── internals ───────────────

	private writerEpoch(): bigint {
		const stored = this.storage.getRecoveryMeta!(META_WRITER_EPOCH);
		const lease = this.activeLeaseEpoch?.() ?? null;
		if (stored == null) {
			// Defaulting to 1 is only safe on a journal that never HAD an
			// epoch: with a lease active, or after a higher epoch was
			// observed, a missing record means it was destroyed.
			if (lease != null || this.epochFloor > 1n) {
				throw new Error(
					'recovery: the journal writer epoch record is missing; ' +
						'refusing to write'
				);
			}
			return 1n;
		}
		if (!/^[1-9]\d*$/.test(stored)) {
			throw new Error(
				`recovery: the journal writer epoch record ('${stored}') is ` +
					`malformed; refusing to write`
			);
		}
		const epoch = BigInt(stored);
		if (epoch < this.epochFloor) {
			throw new Error(
				`recovery: the journal writer epoch regressed (${epoch} after ` +
					`${this.epochFloor}); refusing to write`
			);
		}
		if (lease != null && epoch !== lease) {
			throw new Error(
				`recovery: the journal writer epoch (${epoch}) does not match ` +
					`the active lease epoch (${lease}); refusing to write`
			);
		}
		this.epochFloor = epoch;
		return epoch;
	}

	/**
	 * ONE-SHOT compatibility gate at the TRUE write boundary: every delta,
	 * bootstrap snapshot, per-run re-base, interval snapshot, schema-repair
	 * snapshot and replication re-base funnels through writeFrame, so this
	 * is the one place a rewrite of the journal can be refused before it
	 * begins. Two independent sources must both agree:
	 *
	 * 1. The LOCAL marker (fast, but unauthenticated recovery_meta: with it
	 *    removed, a future journal would read as migratable legacy).
	 * 2. The AUTHENTICATED retained base: the newest decodable snapshot
	 *    among the stored frames declares, under the frame AEAD, which
	 *    schema actually wrote this journal. Re-basing over a future base
	 *    and compacting it away would destroy state this release cannot
	 *    even read completely.
	 *
	 * Frames this run writes afterwards are current-schema by construction,
	 * so one check per run suffices.
	 */
	private assertSchemaCompatibleForWrite(): void {
		if (this.writeSchemaChecked) return;
		this.assertSnapshotSchemaMigratable(
			this.storage.getRecoveryMeta!(META_SNAPSHOT_SCHEMA)
		);
		// FULL chain verification, not just decryption: the rewrite this
		// gate protects will COMPACT whatever it re-bases over, so the
		// stored chain must prove sequence continuity, hash linkage, AEAD
		// integrity and binding to the recorded tip in BOTH directions (a
		// recorded tip without frames, and frames without a recorded tip,
		// are both an emptied or truncated journal, not a fresh one). Any
		// row this release cannot decrypt OR decode fails verification,
		// which is exactly right: an AEAD-valid future frame must not be
		// skipped in favor of an older readable snapshot and compacted
		// away. A truly fresh journal (no frames AND no metadata) passes.
		let frames: VerifiedRecoveryChain;
		try {
			frames = this.loadVerifiedFrames();
		} catch (err) {
			throw new Error(
				`recovery: the stored journal fails verification (${
					err instanceof Error ? err.message : String(err)
				}); refusing to rewrite it`
			);
		}
		// The VERIFIED chain is the authority for what this run may build
		// on: the retained span it proves is what every later write must
		// still find, and the highest epoch it contains is a floor no
		// metadata deletion can lower (a rebase under a lower epoch would
		// compact real history into a chain a receipted restore cannot
		// decrypt).
		if (frames.length > 0) {
			this.expectedRetainedMin = frames[0].sequence;
			for (const frame of frames) {
				if (frame.writerEpoch > this.epochFloor) {
					this.epochFloor = frame.writerEpoch;
				}
			}
		} else {
			this.expectedRetainedMin = null;
		}
		let sawSnapshot = frames.length === 0;
		for (let i = frames.length - 1; i >= 0 && !sawSnapshot; i--) {
			if (!frames[i].snapshot) continue;
			sawSnapshot = true;
			const declared = frames[i].snapshot!.schemaVersion;
			if (
				declared !== PAGED_SNAPSHOT_SCHEMA_VERSION &&
				declared !== FFOR_PAGED_SNAPSHOT_SCHEMA_VERSION &&
				declared !== COMPACT_PAGED_SNAPSHOT_SCHEMA_VERSION &&
				!snapshotSchemaKnown(declared)
			) {
				throw new Error(
					`recovery: the journal's retained base snapshot declares ` +
						`schema '${declared}', which is not one this release can ` +
						`migrate; refusing to rewrite the journal`
				);
			}
		}
		if (!sawSnapshot) {
			// Frames exist but none of them is a snapshot: the base
			// invariant (first retained frame IS the base snapshot) is
			// broken, so nothing sound can be built on top.
			throw new Error(
				'recovery: no base snapshot among the stored frames; ' +
					'refusing to rewrite the journal'
			);
		}
		this.writeSchemaChecked = true;
	}

	/**
	 * Cheap invariants revalidated at EVERY write, unlike the one-shot
	 * chain verification: a store rewritten DURING this process (frames or
	 * tip metadata deleted, tip hash swapped, watermark left dangling)
	 * must refuse the next commit, not silently re-base and fork from the
	 * replicas holding the erased history.
	 */
	private assertWriteInvariants(): void {
		const tipSeq = this.storage.getRecoveryMeta!(META_TIP_SEQUENCE);
		const tipHash = this.storage.getRecoveryMeta!(META_TIP_HASH);
		if ((tipSeq != null) !== (tipHash != null)) {
			throw new Error(
				'recovery: journal tip metadata is partial; refusing to write'
			);
		}
		// The strongest invariant first: whatever this run last wrote must
		// still be EXACTLY the stored tip (a rolled-back commit clears the
		// record via onCommitRollback, so a legitimate retry is not
		// refused).
		if (
			this.lastWrittenTip !== null &&
			(tipSeq == null ||
				BigInt(tipSeq) !== this.lastWrittenTip.sequence ||
				tipHash !== this.lastWrittenTip.hashHex)
		) {
			throw new Error(
				`recovery: the journal tip changed outside this writer (wrote ` +
					`${this.lastWrittenTip.sequence}, found ${tipSeq ?? 'nothing'}); ` +
					`refusing to write`
			);
		}
		if (tipSeq == null) {
			if (this.tipFloor > 0n) {
				throw new Error(
					`recovery: the journal tip (last observed at ${this.tipFloor}) ` +
						`disappeared; refusing to write`
				);
			}
			// A genuinely fresh journal: no frames, and no metadata beyond
			// what legitimately precedes the first frame, each holding a
			// value inside its legitimate shape. PRESENCE is what is
			// checked: an explicitly stored empty value is still residue.
			const validateAllowed = (key: string): void => {
				const validate = EMPTY_STORE_ALLOWED_META.get(key);
				if (!validate) {
					throw new Error(
						`recovery: the frame store is empty but recovery ` +
							`metadata ('${key}') survives; refusing to write`
					);
				}
				const value = this.storage.getRecoveryMeta!(key);
				if (value == null || !validate(value)) {
					throw new Error(
						`recovery: pre-frame recovery metadata ('${key}') holds ` +
							`an illegitimate value; refusing to write`
					);
				}
			};
			const listed = this.storage.listRecoveryMetaKeys?.();
			if (listed !== undefined) {
				for (const key of listed) {
					validateAllowed(key);
				}
			} else {
				// A non-enumerating backend cannot reveal unknown residue,
				// but every key this codebase writes is still checked: the
				// disallowed ones for absence, the allowed ones for their
				// exact legitimate value shape.
				for (const key of [
					...FRAME_DERIVED_META_KEYS,
					META_REPLICATED_THROUGH,
					META_REPLICATED_THROUGH_HASH
				]) {
					if (this.storage.getRecoveryMeta!(key) != null) {
						throw new Error(
							`recovery: the frame store is empty but recovery ` +
								`metadata ('${key}') survives; refusing to write`
						);
					}
				}
				for (const [key, validate] of EMPTY_STORE_ALLOWED_META) {
					const value = this.storage.getRecoveryMeta!(key);
					if (value != null && !validate(value)) {
						throw new Error(
							`recovery: pre-frame recovery metadata ('${key}') ` +
								`holds an illegitimate value; refusing to write`
						);
					}
				}
			}
			if (storedFrameSpan(this.storage) != null) {
				throw new Error(
					'recovery: frames exist without a recorded tip; refusing to write'
				);
			}
			return;
		}
		const sequence = BigInt(tipSeq);
		if (sequence < this.tipFloor) {
			throw new Error(
				`recovery: the journal tip moved backwards (${sequence} after ` +
					`${this.tipFloor}); refusing to write`
			);
		}
		// The replication watermark is a PROMISE about frames guardians
		// hold; it can never legitimately exceed the local tip, and letting
		// a raised one stand would release the next frames without any
		// receipt behind them.
		const watermark = this.storage.getRecoveryMeta!(META_REPLICATED_THROUGH);
		if (
			watermark != null &&
			(!/^\d+$/.test(watermark) || BigInt(watermark) > sequence)
		) {
			throw new Error(
				`recovery: the replication watermark ('${watermark}') exceeds ` +
					`the journal tip ${sequence}; refusing to write`
			);
		}
		// The recorded tip must be BACKED by its stored rows, exactly and
		// CONTIGUOUSLY, against the span the VERIFIED chain established:
		// the primary key makes sequences unique, so a matching minimum,
		// maximum and exact count prove the retained chain lost nothing (a
		// deleted tail, a deleted PREFIX, or a deleted middle frame all
		// fail here on the very next write instead of after a restart).
		const stats = storedFrameSpan(this.storage);
		const expectedMin = this.expectedRetainedMin;
		if (
			stats == null ||
			expectedMin == null ||
			BigInt(stats.minSequence) !== expectedMin ||
			BigInt(stats.maxSequence) !== sequence ||
			BigInt(stats.count) !== sequence - expectedMin + 1n
		) {
			throw new Error(
				`recovery: the stored frames do not match the recorded tip ` +
					`${sequence}; refusing to write`
			);
		}
		const tipRow = storedFrameAt(this.storage, sequence);
		if (
			tipRow == null ||
			!tipRow.frameHash.equals(
				decodeStoredHashHex(tipHash!, 'journal tip hash')
			)
		) {
			throw new Error(
				`recovery: the stored frames do not match the recorded tip ` +
					`${sequence}; refusing to write`
			);
		}
		// AUTHENTICATE the tip row's content, not just its bookkeeping: a
		// frame-hash column is only a claim until the ciphertext behind it
		// decrypts and hashes to it (the storage layer additionally refuses
		// UPDATEs on frame rows outright).
		let tipPlaintext: Buffer;
		try {
			const tipEpoch = BigInt(tipRow.writerEpoch);
			tipPlaintext = decryptFrame(
				deriveFrameKey(this.masterKey, this.nodeId, tipEpoch),
				tipRow.ciphertext,
				frameAad(this.nodeId, tipEpoch, sequence, tipRow.previousFrameHash)
			);
		} catch {
			throw new Error(
				`recovery: the tip frame ${sequence} fails authentication; ` +
					`refusing to write`
			);
		}
		if (!hashFrame(tipPlaintext).equals(tipRow.frameHash)) {
			throw new Error(
				`recovery: the tip frame ${sequence} does not match its ` +
					`recorded hash; refusing to write`
			);
		}
		// The watermark is a receipt for THIS history, not for a height: a
		// recorded receipted-frame hash must resolve against the retained
		// store, either at the stored frame itself or, when compaction
		// legitimately pruned it, at the retained base snapshot's
		// previousFrameHash. A hash that resolves nowhere, or to a different
		// frame, means the receipts belong to a chain this store no longer
		// holds. A watermark WITHOUT a hash is not validated here: it is
		// already untrusted (replicatedThrough reads it as 0), and refusing
		// it would brick journals written before the binding existed.
		if (watermark != null) {
			const receipted = BigInt(watermark);
			const receiptedHash = this.storage.getRecoveryMeta!(
				META_REPLICATED_THROUGH_HASH
			);
			if (receiptedHash != null && receipted >= 1n) {
				const anchor = resolveWatermarkAnchor(this.storage, receipted);
				if (anchor == null || anchor.toString('hex') !== receiptedHash) {
					throw new Error(
						`recovery: the stored frame at the replication watermark ` +
							`${receipted} is not the receipted frame; refusing to write`
					);
				}
			}
		}
		this.tipFloor = sequence;
	}

	/** Encode, hash, encrypt and store one frame; advance the tip. */
	private writeFrame(frame: RecoveryFrame): {
		frameHash: Buffer;
		plaintextBytes: number;
	} {
		// One-shot verification first: it establishes the verified span and
		// epoch floor the per-write invariants then hold every write to.
		this.assertSchemaCompatibleForWrite();
		this.assertWriteInvariants();
		// The frame's epoch was computed BEFORE the verified chain could
		// raise the floor (callers evaluate writerEpoch() while building
		// the frame), so it is re-validated here: writing below the chain's
		// own epoch would compact real history into frames a receipted
		// restore cannot decrypt.
		if (frame.writerEpoch < this.epochFloor) {
			throw new Error(
				`recovery: frame epoch ${frame.writerEpoch} is below the ` +
					`verified chain's epoch ${this.epochFloor}; refusing to write`
			);
		}
		this.stampFramePolicy(frame);
		const plaintext = encodeFrame(frame);
		const ceiling = this.maxFrameCiphertextBytes?.();
		if (
			ceiling !== undefined &&
			plaintext.length + FRAME_CIPHERTEXT_OVERHEAD > ceiling
		) {
			// Written anyway: refusing would roll back the transition and stop
			// every channel locally, which is worse than a replica stuck behind.
			this.onFrameCeiling?.({
				outcome: 'oversized',
				detail:
					`frame ${frame.sequence} is ` +
					`${plaintext.length + FRAME_CIPHERTEXT_OVERHEAD} ciphertext bytes ` +
					`against the ${ceiling} byte guardian record limit with nothing ` +
					`left to drop; the guardians will refuse it and every frame after it`
			});
		}
		const frameHash = hashFrame(plaintext);
		const key = deriveFrameKey(this.masterKey, this.nodeId, frame.writerEpoch);
		const aad = frameAad(
			this.nodeId,
			frame.writerEpoch,
			frame.sequence,
			frame.previousFrameHash
		);
		// Deterministic IV (wire 3.2): namespace-bound, RNG-rollback-proof,
		// and collision-free except for the identical plaintext at the
		// identical position, which re-encrypts identically.
		const iv = deriveFrameIv(
			this.recoveryId,
			frame.writerEpoch,
			frame.sequence,
			frameHash
		);
		this.storage.saveRecoveryFrame!({
			sequence: Number(frame.sequence),
			writerEpoch: Number(frame.writerEpoch),
			frameHash,
			previousFrameHash: frame.previousFrameHash,
			ciphertext: encryptFrame(key, plaintext, aad, iv),
			createdAt: frame.timestamp
		});
		this.storage.setRecoveryMeta!(META_TIP_SEQUENCE, frame.sequence.toString());
		this.storage.setRecoveryMeta!(META_TIP_HASH, frameHash.toString('hex'));
		this.lastWrittenTip = {
			sequence: frame.sequence,
			hashHex: frameHash.toString('hex')
		};
		// A bootstrap (or first-ever) write establishes the retained span.
		if (this.expectedRetainedMin == null) {
			this.expectedRetainedMin = frame.sequence;
		}
		// The floor rides the SAME transaction as the frame that raises it, so
		// a chain can never contain a durable quorum frame without the record
		// that forbids a later downgrade.
		if (
			this.durability === 'quorum' &&
			this.storage.getRecoveryMeta!(META_DURABILITY_FLOOR) !== 'quorum'
		) {
			this.storage.setRecoveryMeta!(META_DURABILITY_FLOOR, 'quorum');
		}
		if (this.storage.getRecoveryMeta!(META_WRITER_EPOCH) == null) {
			this.storage.setRecoveryMeta!(
				META_WRITER_EPOCH,
				frame.writerEpoch.toString()
			);
		}
		return { frameHash, plaintextBytes: plaintext.length };
	}

	/**
	 * Format and durability are stamped on newly written frames, so that
	 * deltas, bootstrap snapshots, per-run re-base snapshots and interval
	 * snapshots all carry the same declaration; a snapshot that omitted it
	 * would be a certified head that says nothing about what its writer
	 * promised.
	 */
	private stampFramePolicy(frame: RecoveryFrame): void {
		frame.version = frameVersionForContent(frame);
		if (!this.durability) return;
		frame.durability = this.durability;
		// Only quorum frames carry a policy stamp, because only they make a
		// claim about which messages waited. Local and async-remote frames
		// keep exactly the bytes they had before.
		if (this.durability === 'quorum') {
			frame.durabilityPolicy = WIRE_SAFETY_POLICY_VERSION;
		}
	}

	/**
	 * Hold a delta under the replicas' record ceiling when only the labels
	 * on its payment rows put it over (issue #1954), and return the rows
	 * whose labels were taken out, unchanged, for the caller to write in
	 * frames of their own right after it.
	 *
	 * A settled payment row rides the channel transition that fulfils its
	 * HTLC, so its frame holds the channel's state beside the row, and the
	 * row checks size the row alone. Over the ceiling, the frame keeps each
	 * row with only its engine keys (the `_` ones: the payment proof's
	 * invoice, the keysend classification), so the status, preimage and
	 * every other part of the transition still commit together, and the
	 * label arrives one frame later as an ordinary upsert. A restore that
	 * stops between the two has the settled row without its label.
	 *
	 * Nothing moves when the frame fits, or when it is still over without
	 * the labels: writeFrame reports that one as before.
	 */
	private moveLabelsOutOfDelta(frame: RecoveryFrame): RecoveryMutation[] {
		const ceiling = this.maxFrameCiphertextBytes?.();
		if (ceiling === undefined) return [];
		this.stampFramePolicy(frame);
		const size = (): number =>
			encodeFrame(frame).length + FRAME_CIPHERTEXT_OVERHEAD;
		if (size() <= ceiling) return [];
		const moved: RecoveryMutation[] = [];
		const unlabelled = frame.mutations.map((mutation): RecoveryMutation => {
			const metadata =
				mutation.type === 'payment_state'
					? mutation.payment.metadata
					: undefined;
			if (mutation.type !== 'payment_state' || !metadata) return mutation;
			const engine = Object.entries(metadata).filter(([key]) =>
				key.startsWith('_')
			);
			if (engine.length === Object.keys(metadata).length) return mutation;
			moved.push(mutation);
			return {
				...mutation,
				payment: {
					...mutation.payment,
					metadata: engine.length ? Object.fromEntries(engine) : undefined
				}
			};
		});
		if (moved.length === 0) return [];
		const original = frame.mutations;
		frame.mutations = unlabelled;
		if (size() > ceiling) {
			frame.mutations = original;
			return [];
		}
		return moved;
	}

	/**
	 * Hold a snapshot under the replicas' record ceiling by dropping history
	 * no safety path reads, oldest first, and say what went. First the
	 * forwarding ledger, then failed payment records: failed receives, and
	 * failed sends with no preimage and no live HTLC (a failed hash stays
	 * retryable anyway).
	 * Payment records are what grow without bound, a few hundred bytes to a
	 * few KB each. Completed payments always stay. The double-pay guard
	 * (issue #975) reads the completed sends after a restore, and a completed
	 * receive is what refuses a second HTLC for a paid hash and keeps a
	 * settled hold invoice disarmed. A snapshot still over after both is
	 * reported by writeFrame.
	 */
	private fitSnapshotUnderCeiling(frame: RecoveryFrame): string[] {
		const ceiling = this.maxFrameCiphertextBytes?.();
		if (ceiling === undefined) return [];
		this.stampFramePolicy(frame);
		const size = (): number =>
			encodeFrame(frame).length + FRAME_CIPHERTEXT_OVERHEAD;
		if (size() <= ceiling) return [];
		const snapshot = frame.snapshot!;
		const dropped: string[] = [];

		// captureSnapshot orders the ledger oldest first.
		const events = snapshot.forwardingEvents;
		const keptEvents = keepNewestThatFit(
			events,
			(kept) => {
				snapshot.forwardingEvents = kept;
			},
			size,
			ceiling
		);
		if (keptEvents < events.length) {
			dropped.push(
				`the oldest ${events.length - keptEvents} of ${events.length} ` +
					`forwarding events`
			);
		}
		if (size() <= ceiling) return dropped;

		const payments = snapshot.payments;
		const preimages = new Set(snapshot.preimages.map((p) => p.paymentHash));
		// A send marked failed can still be fulfilled while its HTLC is live,
		// and the double-pay guard needs the row when that happens.
		const inFlight = new Set(
			snapshot.htlcPaymentMappings.map((m) => m.paymentHash)
		);
		const history = payments
			.filter(
				({ paymentHash, payment }) =>
					payment.status === PaymentStatus.FAILED &&
					(payment.direction === PaymentDirection.INCOMING ||
						(payment.preimage === undefined &&
							!preimages.has(paymentHash) &&
							!inFlight.has(paymentHash)))
			)
			.sort((a, b) => a.payment.createdAt - b.payment.createdAt);
		const historic = new Set(history);
		const keptHistory = keepNewestThatFit(
			history,
			(kept) => {
				const keep = new Set(kept);
				snapshot.payments = payments.filter(
					(p) => !historic.has(p) || keep.has(p)
				);
			},
			size,
			ceiling
		);
		if (keptHistory < history.length) {
			dropped.push(
				`the oldest ${history.length - keptHistory} of ${history.length} ` +
					`failed payments`
			);
		}
		return dropped;
	}

	/**
	 * Append a full-state snapshot frame and prune the deltas below it
	 * (spec 5.3, snapshots and compaction). Runs inside the caller's
	 * transaction: the tables it reads already include the current
	 * transition's writes, so the snapshot is exact as of this sequence.
	 */
	/**
	 * One-time snapshot-content repair (see META_SNAPSHOT_SCHEMA). A head
	 * compacted by an older release omitted deleted channels' key-index
	 * rows; append a fresh full snapshot so the guardian head regains the
	 * burned indices, and record coverage so this runs once. Returns the
	 * snapshot's last frame (its last page, when paged) for receipt gating,
	 * or null when already covered or when nothing was ever journaled (the
	 * first real snapshot will carry the full table by construction).
	 */
	snapshotSchemaRepair(): bigint | null {
		const marker = this.storage.getRecoveryMeta!(META_SNAPSHOT_SCHEMA);
		if (currentSnapshotSchema(marker)) return null;
		this.assertSnapshotSchemaMigratable(marker);
		const tip = this.storage.getRecoveryMeta!(META_TIP_SEQUENCE);
		const tipHash = this.storage.getRecoveryMeta!(META_TIP_HASH);
		if (tip == null || tipHash == null) {
			// Nothing written yet: the first real snapshot stamps the
			// current schema itself, so there is nothing to repair.
			return null;
		}
		const sequence = BigInt(tip) + 1n;
		// ATOMIC: the snapshot frame, its tip advance, the compaction
		// metadata and the schema marker land together or roll back
		// together. A partial write (frame stored, tip metadata stale)
		// would leave the whole journal unverifiable, which is strictly
		// worse than the gap this repair closes. The attempt lifecycle is
		// owned here too: a rollback restores every in-memory field.
		this.assertOwnsTransaction('snapshotSchemaRepair');
		this.beginWriteAttempt();
		let last = sequence;
		try {
			this.storage.transaction(() => {
				last = this.appendSnapshotFrame(
					sequence,
					decodeStoredHashHex(tipHash, 'journal tip hash')
				);
			});
		} catch (err) {
			this.settleWriteAttempt(false);
			throw err;
		}
		this.settleWriteAttempt(true);
		return last;
	}

	/**
	 * Read-only probe: would snapshotSchemaRepair() act on this journal?
	 * Lets the caller persist its repair intent BEFORE the marker or any
	 * other trigger is consumed. This is ALSO the fail-closed compatibility
	 * gate, and it must run before any restore mutation: restoration can
	 * journal deletions, and a journal write that triggers a snapshot
	 * would stamp the current schema over a marker this release never
	 * validated, silently downgrading a future release's journal.
	 */
	needsSnapshotSchemaRepair(): boolean {
		const marker = this.storage.getRecoveryMeta!(META_SNAPSHOT_SCHEMA);
		this.assertSnapshotSchemaMigratable(marker);
		if (this.storage.getRecoveryMeta!(META_TIP_SEQUENCE) == null) {
			// No frames yet: the bootstrap snapshot will be current-schema.
			return false;
		}
		return !currentSnapshotSchema(marker);
	}

	/**
	 * Only the current marker, an EXACT known-older marker, or no marker at
	 * all may proceed. A higher or unrecognized marker was written by a
	 * newer release whose snapshot shape this build cannot reproduce;
	 * compacting with our shape and rewriting the marker would
	 * destructively downgrade the journal. Malformed markers are just as
	 * unknowable. Fail closed, journal untouched.
	 */
	private assertSnapshotSchemaMigratable(
		marker: string | null | undefined
	): void {
		if (snapshotSchemaKnown(marker)) return;
		throw new Error(
			`recovery: journal snapshot schema '${marker}' is not one ` +
				`this release can migrate; refusing to rewrite the journal`
		);
	}

	/**
	 * Move a snapshot's per-payment rows (payments, preimages, payment
	 * secrets, invoices and their path ids) into page frames when the
	 * snapshot is still over the ceiling after fitSnapshotUnderCeiling. Those
	 * tables grow with the payment count, and their completed rows are what
	 * the double-pay guard and the paid-hash refusal read after a restore, so
	 * they are carried rather than dropped: as ordinary upserts in frames
	 * written right after the snapshot, each packed to the ceiling, which
	 * reconstruction replays like any delta. The snapshot records how many
	 * follow so a restore can tell a whole snapshot from one whose pages never
	 * reached the guardian. A snapshot over the ceiling even without these
	 * rows is left whole for writeFrame to report.
	 */
	private pageSnapshotRows(frame: RecoveryFrame): RecoveryMutation[][] {
		const ceiling = this.maxFrameCiphertextBytes?.();
		if (ceiling === undefined) return [];
		const bytes = (f: RecoveryFrame): number =>
			encodeFrame(f).length + FRAME_CIPHERTEXT_OVERHEAD;
		if (bytes(frame) <= ceiling) return [];
		const snapshot = frame.snapshot!;
		// applySnapshot's order.
		const rows: RecoveryMutation[] = [
			...(snapshot.fforVouchers ?? []).map(
				(record): RecoveryMutation => ({ type: 'ffor_voucher', record })
			),
			...snapshot.preimages.map(
				(p): RecoveryMutation => ({
					type: 'payment_preimage',
					paymentHash: p.paymentHash,
					preimage: p.preimage
				})
			),
			...snapshot.payments.map(
				(p): RecoveryMutation => ({
					type: 'payment_state',
					paymentHash: p.paymentHash,
					payment: p.payment
				})
			),
			...snapshot.paymentSecrets.map(
				(s): RecoveryMutation => ({
					type: 'payment_secret',
					paymentHash: s.paymentHash,
					secret: s.secret
				})
			),
			...snapshot.invoices.map(
				(i): RecoveryMutation => ({
					type: 'invoice_state',
					paymentHash: i.paymentHash,
					invoice: i.invoice
				})
			),
			...snapshot.invoicePathIds.map(
				(i): RecoveryMutation => ({
					type: 'invoice_path_id',
					paymentHash: i.paymentHash,
					pathId: i.pathId
				})
			)
		];
		if (rows.length === 0) return [];

		// Any 32 bytes size a page: the hash encodes as 64 hex characters.
		const room = (index: number): number =>
			ceiling - bytes(this.pageFrame(frame, index, GENESIS_HASH, []));
		const pages: RecoveryMutation[][] = [];
		let page: RecoveryMutation[] = [];
		let used = 0;
		let capacity = room(0);
		for (const row of rows) {
			const size = encodedMutationBytes(row);
			// +1 for the comma before every row but a page's first.
			if (page.length > 0 && used + 1 + size > capacity) {
				pages.push(page);
				page = [];
				capacity = room(pages.length);
			}
			used = page.length === 0 ? size : used + 1 + size;
			page.push(row);
		}
		pages.push(page);

		const paged: RecoverySnapshot = {
			...snapshot,
			schemaVersion:
				snapshot.schemaVersion === COMPACT_SNAPSHOT_SCHEMA_VERSION
					? COMPACT_PAGED_SNAPSHOT_SCHEMA_VERSION
					: snapshot.schemaVersion === FFOR_SNAPSHOT_SCHEMA_VERSION
					? FFOR_PAGED_SNAPSHOT_SCHEMA_VERSION
					: PAGED_SNAPSHOT_SCHEMA_VERSION,
			...(snapshot.fforVouchers !== undefined ? { fforVouchers: [] } : {}),
			pageFrames: pages.length,
			preimages: [],
			payments: [],
			paymentSecrets: [],
			invoices: [],
			invoicePathIds: []
		};
		if (bytes({ ...frame, snapshot: paged }) > ceiling) return [];
		frame.snapshot = paged;
		return pages;
	}

	/** The `index`th page frame after a paged snapshot frame. */
	private pageFrame(
		snapshotFrame: RecoveryFrame,
		index: number,
		previousFrameHash: Buffer,
		mutations: RecoveryMutation[]
	): RecoveryFrame {
		const frame: RecoveryFrame = {
			version: 1,
			writerEpoch: snapshotFrame.writerEpoch,
			sequence: snapshotFrame.sequence + BigInt(index) + 1n,
			previousFrameHash,
			timestamp: snapshotFrame.timestamp,
			mutations,
			outboundMessages: []
		};
		this.stampFramePolicy(frame);
		return frame;
	}

	/**
	 * Returns the last sequence written: the snapshot's, or its last page
	 * frame's.
	 */
	private appendSnapshotFrame(
		sequence: bigint,
		previousFrameHash: Buffer
	): bigint {
		const frame: RecoveryFrame = {
			version: 1,
			writerEpoch: this.writerEpoch(),
			sequence,
			previousFrameHash,
			timestamp: Date.now(),
			mutations: [],
			outboundMessages: [],
			snapshot: this.captureSnapshot()
		};
		const dropped = this.fitSnapshotUnderCeiling(frame);
		const pages = this.pageSnapshotRows(frame);
		let { frameHash } = this.writeFrame(frame);
		const snapshotHash = frameHash;
		for (let i = 0; i < pages.length; i++) {
			({ frameHash } = this.writeFrame(
				this.pageFrame(frame, i, frameHash, pages[i])
			));
		}
		this.storage.setRecoveryMeta!(
			META_LAST_SNAPSHOT_GROUP,
			JSON.stringify({
				sequence: sequence.toString(),
				groupEnd: (sequence + BigInt(pages.length)).toString(),
				frameHash: snapshotHash.toString('hex'),
				endHash: frameHash.toString('hex')
			})
		);
		if (dropped.length > 0) {
			this.onFrameCeiling?.({
				outcome: 'trimmed',
				detail:
					`snapshot ${sequence} dropped ${dropped.join(' and ')} to fit ` +
					`the guardian record limit; a restore from it will not have them`
			});
		}
		// Cadence is measured against snapshots WRITTEN. The verified base only
		// moves when the deltas below it are actually pruned, which a lagging
		// replica can postpone (see compactTo).
		this.storage.setRecoveryMeta!(
			META_LAST_SNAPSHOT_WRITTEN,
			sequence.toString()
		);
		this.storage.setRecoveryMeta!(META_DELTA_BYTES, '0');
		// Every snapshot this release writes carries the whole key-index
		// table, so it IS current-schema by construction; stamping here
		// means a fresh journal is never seen as needing the repair.
		this.storage.setRecoveryMeta!(
			META_SNAPSHOT_SCHEMA,
			frame.snapshot?.channels.some((channel) =>
				usesCompactHtlcHistory(channel.state)
			)
				? COMPACT_SNAPSHOT_SCHEMA_VERSION
				: frame.snapshot?.fforVouchers !== undefined
				? FFOR_SNAPSHOT_SCHEMA_VERSION
				: SNAPSHOT_SCHEMA_VERSION
		);
		this.compactTo(sequence);
		this.snapshotGroupEnd = sequence + BigInt(pages.length);
		return this.snapshotGroupEnd;
	}

	/**
	 * Prune below a snapshot, unless a replica still needs frames down there.
	 *
	 * The base the chain verifies against (META_LAST_SNAPSHOT) advances only
	 * when the prune runs, so verifyFrameChain's "first retained frame IS the
	 * recorded base snapshot" invariant holds either way: either we pruned to
	 * this snapshot and it is now the base, or we kept everything and the
	 * previous base is still the first retained frame. A snapshot left
	 * unpruned mid-chain costs nothing at restore time, since
	 * reconstructFromFrames replays from the NEWEST snapshot it finds.
	 */
	private compactTo(snapshotSequence: bigint): void {
		const floor = this.retainFrom?.();
		if (floor !== undefined && floor < snapshotSequence) {
			const ceiling = this.maxRetainedFrameGap;
			const held = snapshotSequence - floor;
			if (ceiling === null || held <= BigInt(ceiling)) return;
			// Nothing behind this point is coming back, from anywhere. The
			// floor is the QUORUM watermark, so the frames about to go were
			// accepted by fewer than `required` guardians and no guardian can
			// repair another from records none of them hold. The origin is
			// immutable and every guardian behind this point refuses every
			// later record with a sequence gap, so the namespace is finished:
			// a new one needs a new node identity or operator deletion at every
			// guardian, which is not something the writer can do for itself.
			const detail =
				`compaction pruned to frame ${snapshotSequence} while the quorum had ` +
				`only reached frame ${
					floor - 1n
				}: the ${held} frame gap exceeded the ` +
				`${ceiling} frame retention ceiling, so those frames now exist nowhere ` +
				`and no guardian behind that point can ever be backfilled. This ` +
				`recovery namespace is finished; a new one needs a new node identity ` +
				`or operator deletion at every guardian`;
			// Recorded BEFORE the delete and inside the caller's transaction, so
			// a compaction that rolls back cannot leave a node believing it lost
			// a backfill it still has. Set once: the first loss is the one that
			// killed the namespace.
			if (this.storage.getRecoveryMeta!(META_BACKFILL_LOST) == null) {
				this.storage.setRecoveryMeta!(META_BACKFILL_LOST, detail);
			}
			this.onCompactionForced?.(detail);
		}
		// A prune that reaches past watermark + 1 destroys the watermark's
		// anchor: neither the receipted frame nor a base snapshot naming it
		// survives, so the binding can never be evaluated again. Reset BOTH
		// keys atomically (a bare positive height would otherwise linger,
		// resolvable by nothing) and record the loss: the pruned frames were
		// never receipted by the quorum, so no guardian behind that point can
		// ever be backfilled. This branch is reachable only through forced
		// compaction (which recorded the loss above) or a writer with no
		// retention floor at all; the normal floor holds the prune at
		// watermark + 1, where the base snapshot still anchors the mark.
		const watermarkRaw = this.storage.getRecoveryMeta!(META_REPLICATED_THROUGH);
		if (
			watermarkRaw != null &&
			/^\d+$/.test(watermarkRaw) &&
			BigInt(watermarkRaw) > 0n &&
			BigInt(watermarkRaw) < snapshotSequence - 1n
		) {
			if (this.storage.getRecoveryMeta!(META_BACKFILL_LOST) == null) {
				this.storage.setRecoveryMeta!(
					META_BACKFILL_LOST,
					`compaction pruned to frame ${snapshotSequence} past the ` +
						`replication watermark ${watermarkRaw}: frames the guardians ` +
						`never received now exist nowhere, so no guardian behind ` +
						`that point can ever be backfilled`
				);
			}
			this.storage.deleteRecoveryMeta!(META_REPLICATED_THROUGH);
			this.storage.deleteRecoveryMeta!(META_REPLICATED_THROUGH_HASH);
		}
		// Compaction destroys history, so it must not run over rows it never
		// decoded: the per-write invariants prove only counts, spans and the
		// tip row, and a physically corrupt OLDER frame would otherwise be
		// pruned away into a fresh chain that verifies (issue #317). The
		// strict loader throws on any such row, aborting this append inside
		// its own transaction with the corrupt history left intact.
		this.storage.loadRecoveryFrames!();
		this.storage.deleteRecoveryFramesBelow!(Number(snapshotSequence));
		this.storage.setRecoveryMeta!(
			META_LAST_SNAPSHOT,
			snapshotSequence.toString()
		);
		// The prune moved the retained minimum; the per-write span check
		// holds every later write to exactly this.
		this.expectedRetainedMin = snapshotSequence;
	}

	/**
	 * Retry a compaction that a lagging replica held back. Called after the
	 * replication watermark advances; a no-op when nothing is outstanding.
	 */
	compact(): void {
		const written = this.storage.getRecoveryMeta!(META_LAST_SNAPSHOT_WRITTEN);
		if (written == null) return;
		const base = BigInt(
			this.storage.getRecoveryMeta!(META_LAST_SNAPSHOT) ?? '0'
		);
		const target = BigInt(written);
		if (target <= base) return;
		this.assertOwnsTransaction('compact');
		this.beginWriteAttempt();
		try {
			this.storage.transaction(() => this.compactTo(target));
		} catch (err) {
			this.settleWriteAttempt(false);
			throw err;
		}
		this.settleWriteAttempt(true);
	}

	/**
	 * Journal writes settle durability (and, through the barrier, wire
	 * releases) at their OWN commit boundary. Joining an outer transaction
	 * would settle before the real commit: an outer rollback then leaves
	 * no frame while everything downstream already believed there was one.
	 */
	private assertOwnsTransaction(operation: string): void {
		if (isStorageTransactionActive(this.storage)) {
			throw new Error(
				`recovery: ${operation} cannot run inside an outer storage ` +
					`transaction; journal durability settles at its own commit`
			);
		}
	}

	/** Serialize every safety-critical table (see RecoverySnapshot). */
	private captureSnapshot(): RecoverySnapshot {
		const storage = this.storage;
		// A row the forgiving loaders skip would silently vanish from the
		// snapshot, and the resulting frame would verify cleanly over state
		// that does not match disk (issue #317). Sample the corrupt-row
		// counter around the loads and refuse the snapshot if it moved.
		const corruptBefore = storage.corruptRowCount?.();
		const channels = storage.loadAllChannels();
		const fforVouchers = storage.loadAllFforVouchers?.() ?? [];
		const compactHistory = channels.some((channel) =>
			usesCompactHtlcHistory(channel.state)
		);
		const snapshot: RecoverySnapshot = {
			// Authenticated by the frame: restoration re-derives the local
			// schema marker from here, since recovery_meta does not ride
			// frames and would otherwise be lost with the device.
			schemaVersion: compactHistory
				? COMPACT_SNAPSHOT_SCHEMA_VERSION
				: fforVouchers.length > 0
				? FFOR_SNAPSHOT_SCHEMA_VERSION
				: SNAPSHOT_SCHEMA_VERSION,
			...(fforVouchers.length > 0 || compactHistory ? { fforVouchers } : {}),
			channels: channels.map((c) => ({
				channelId: c.channelId,
				state: c.state,
				peerPubkey: c.peerPubkey
			})),
			// The WHOLE index table, not just live channels' entries: a
			// deleted channel's index row is the high-water mark that keeps
			// the next open from reusing its keys, and a snapshot composed
			// after the deletion is the only carrier a reconstruction has.
			// journalSupported() made the enumeration mandatory.
			keyIndices: storage.loadAllChannelKeyIndices!(),
			chainMonitors: storage.loadAllChainMonitors(),
			preimages: storage.loadAllPreimages(),
			payments: storage.loadAllPayments(),
			paymentSecrets: storage.loadAllPaymentSecrets().map((s) => ({
				paymentHash: s.paymentHashHex,
				secret: s.secret
			})),
			htlcPaymentMappings: storage.loadAllHtlcPaymentMappings().map((m) => ({
				key: m.key,
				paymentHash: m.paymentHashHex
			})),
			forwardedHtlcs: storage.loadAllForwardedHtlcs(),
			htlcSharedSecrets: storage.loadAllHtlcSharedSecrets(),
			invoices: storage.loadAllInvoices().map((i) => ({
				paymentHash: i.paymentHashHex,
				invoice: i.invoice
			})),
			// journalSupported() made the enumeration mandatory.
			invoicePathIds: storage.loadAllInvoicePathIds!().map((i) => ({
				paymentHash: i.paymentHashHex,
				pathId: i.pathId
			})),
			// listForwardingEvents returns newest first; the snapshot keeps
			// insertion order so replaying it reproduces the ledger exactly.
			forwardingEvents: (storage.listForwardingEvents?.() ?? [])
				.slice()
				.reverse()
				.map(({ id: _id, ...event }) => event),
			outbox: (storage.loadOutboxMessages?.() ?? []).map((row) => ({
				peerId: row.peerId,
				channelId: row.channelId,
				messageType: row.messageType,
				wireMessage: row.wireMessage,
				disposition: row.disposition,
				frameSequence: row.frameSequence
			}))
		};
		const corruptAfter = storage.corruptRowCount?.();
		if (
			corruptBefore != null &&
			corruptAfter != null &&
			corruptAfter !== corruptBefore
		) {
			throw new CorruptRecoveryRowError(
				`recovery snapshot aborted: ${corruptAfter - corruptBefore} stored ` +
					`row(s) do not decode and were skipped; the snapshot would not ` +
					`faithfully represent stored state`
			);
		}
		return snapshot;
	}
}

/** The journal metadata a chain verification runs against. */
export interface IFrameChainMeta {
	tipSequence: string | null;
	tipHash: string | null;
	lastSnapshotSequence: string | null;
}

/**
 * Decrypt and verify a stored frame chain against its recorded metadata.
 * Pure function over (rows, meta): the journal's own loadVerifiedFrames and
 * the capsule's inline-journal validation (spec 5.4) both run EXACTLY these
 * checks, so a capsule candidate is held to the same standard as local disk.
 *
 * Detects: a tampered payload (AEAD failure), a reordered or transplanted
 * frame (AAD sequence binding plus previousFrameHash linkage), a frame whose
 * plaintext does not match its recorded hash, a gap in the sequence, a
 * truncated tail against the recorded tip, and a first retained frame that
 * is not the recorded base snapshot. Throws on the first violation.
 */
export function verifyFrameChain(
	rows: IStoredRecoveryFrame[],
	meta: IFrameChainMeta,
	masterKey: Buffer,
	nodeId: Buffer
): VerifiedRecoveryChain {
	const frames: RecoveryFrame[] = [];
	let previousHash: Buffer | null = null;
	let previousSequence: bigint | null = null;

	for (const row of rows) {
		const sequence = BigInt(row.sequence);
		const writerEpoch = BigInt(row.writerEpoch);
		if (previousSequence != null && sequence !== previousSequence + 1n) {
			throw new Error(
				`Recovery journal gap: frame ${previousSequence} is followed by ${sequence}`
			);
		}
		// The first loaded frame may follow compaction, so its predecessor
		// hash cannot be checked against a loaded frame; every later one is.
		if (previousHash != null && !row.previousFrameHash.equals(previousHash)) {
			throw new Error(
				`Recovery journal chain break at frame ${sequence}: previous hash mismatch`
			);
		}
		const key = deriveFrameKey(masterKey, nodeId, writerEpoch);
		const aad = frameAad(nodeId, writerEpoch, sequence, row.previousFrameHash);
		let plaintext: Buffer;
		try {
			plaintext = decryptFrame(key, row.ciphertext, aad);
		} catch {
			throw new Error(
				`Recovery journal frame ${sequence} failed authentication (tampered, reordered, or wrong key)`
			);
		}
		if (!hashFrame(plaintext).equals(row.frameHash)) {
			throw new Error(
				`Recovery journal frame ${sequence} hash mismatch (stored hash does not cover this payload)`
			);
		}
		const frame = decodeFrame(plaintext);
		if (
			frame.sequence !== sequence ||
			frame.writerEpoch !== writerEpoch ||
			!frame.previousFrameHash.equals(row.previousFrameHash)
		) {
			throw new Error(
				`Recovery journal frame ${sequence} header mismatch between row and payload`
			);
		}
		frames.push(frame);
		previousHash = row.frameHash;
		previousSequence = sequence;
	}

	// The tip fields are written together, so they must survive together: a
	// journal carrying one without the other is not a fresh journal, it is
	// one whose metadata was partially destroyed, and treating it as
	// tip-less would let the next rewrite re-base from genesis and fork
	// from every replica still holding the erased history.
	if ((meta.tipSequence != null) !== (meta.tipHash != null)) {
		throw new Error(
			'Recovery journal metadata is partial: tip sequence and tip hash ' +
				'must both be present or both be absent'
		);
	}
	const tip =
		meta.tipSequence != null && meta.tipHash != null
			? {
					sequence: BigInt(meta.tipSequence),
					frameHash: decodeStoredHashHex(meta.tipHash, 'journal tip hash')
			  }
			: null;
	if (!tip && frames.length === 0 && meta.lastSnapshotSequence != null) {
		// Same reasoning for the base record: it only ever exists because
		// frames did.
		throw new Error(
			'Recovery journal truncated: a base snapshot is recorded but no ' +
				'frames exist'
		);
	}
	if (tip) {
		if (frames.length === 0) {
			throw new Error(
				'Recovery journal truncated: a tip is recorded but no frames exist'
			);
		}
		const last = frames[frames.length - 1];
		if (
			last.sequence !== tip.sequence ||
			!previousHash!.equals(tip.frameHash)
		) {
			throw new Error(
				`Recovery journal truncated: chain ends at ${last.sequence}, recorded tip is ${tip.sequence}`
			);
		}
	} else if (frames.length > 0) {
		throw new Error('Recovery journal has frames but no recorded tip');
	}

	// The retained base MUST be the recorded snapshot. Compaction leaves
	// exactly one snapshot as the first frame; without this check, deleting
	// that snapshot yields a contiguous, fully authenticated suffix of
	// deltas that verifies cleanly and then reconstructs an INCOMPLETE
	// database from an empty base. An authenticated chain is not enough;
	// it must also start where the metadata says the state starts.
	if (frames.length > 0) {
		const first = frames[0];
		if (!first.snapshot) {
			throw new Error(
				`Recovery journal is missing its retained base snapshot at frame ${first.sequence}`
			);
		}
		if (
			meta.lastSnapshotSequence == null ||
			first.sequence !== BigInt(meta.lastSnapshotSequence)
		) {
			throw new Error(
				`Recovery journal base snapshot mismatch: loaded ${first.sequence}, expected ${meta.lastSnapshotSequence}`
			);
		}
	}

	return frames as VerifiedRecoveryChain;
}

/**
 * Index of the snapshot a reconstruction builds on, or -1: the newest one
 * whose page frames all follow it. A guardian can hold a snapshot without its
 * last pages (replication stopped between them), and building on that would
 * silently lose the paged rows. The state at such a head is the state before
 * that snapshot, which the previous one plus the deltas reproduce. A group
 * is written in one transaction and every run starts with a snapshot, so a
 * snapshot inside the expected page range means the group was cut off and a
 * restored writer carried on after it.
 */
function baseSnapshotIndex(frames: RecoveryFrame[]): number {
	for (let i = frames.length - 1; i >= 0; i--) {
		const snapshot = frames[i].snapshot;
		if (!snapshot) continue;
		const pages = frames.slice(i + 1, i + 1 + (snapshot.pageFrames ?? 0));
		if (
			pages.length === (snapshot.pageFrames ?? 0) &&
			pages.every((page) => !page.snapshot)
		) {
			return i;
		}
	}
	return -1;
}

/**
 * The channels reconstructFromFrames would leave in an empty target, read
 * from the decoded frames alone: the base snapshot's rows, then every
 * channel_state and channel_closed of the frames it replays, in order.
 * Nothing is written and no backend is touched, so a restore can be judged
 * by what it holds before its install transaction opens.
 */
export function channelsAfterReplay(frames: RecoveryFrame[]): Array<{
	channelId: string;
	state: IChannelState;
	peerPubkey: string;
}> {
	const base = baseSnapshotIndex(frames);
	if (base < 0) return [];
	const channels = new Map<
		string,
		{ channelId: string; state: IChannelState; peerPubkey: string }
	>();
	for (const row of frames[base].snapshot!.channels) {
		channels.set(row.channelId, {
			channelId: row.channelId,
			state: row.state,
			peerPubkey: row.peerPubkey
		});
	}
	const end = lastAppliedFrameIndex(frames);
	for (let i = base + 1; i <= end; i++) {
		for (const mutation of frames[i].mutations) {
			if (mutation.type === 'channel_state') {
				channels.set(mutation.channelId, {
					channelId: mutation.channelId,
					state: mutation.state,
					peerPubkey: mutation.peerPubkey
				});
			} else if (mutation.type === 'channel_closed') {
				channels.delete(mutation.channelId);
			}
		}
	}
	return [...channels.values()];
}

/**
 * The frames as reconstructFromFrames is to replay them when the channels
 * named are left out of a restore: no row of theirs is written. Gone are
 * their channel rows, chain monitors, outbox messages, and the HTLC rows
 * keyed by them, in the base snapshot and in every later frame. Their key
 * indices stay, so no key of theirs is ever derived for another channel,
 * and so do payments and invoices, which are the wallet's history and not a
 * channel's. The frames given are not changed, and a set that names no
 * channel is answered as it is.
 */
export function framesWithoutChannels(
	frames: RecoveryFrame[],
	channelIds: ReadonlySet<string>
): RecoveryFrame[] {
	if (channelIds.size === 0) return frames;
	const left = new Set([...channelIds].map((id) => id.toLowerCase()));
	const out = (channelId: string | undefined): boolean =>
		channelId !== undefined && left.has(channelId.toLowerCase());
	// HTLC rows are keyed by '<channel id hex>:<htlc>'.
	const keyed = (key: string): boolean => out(key.split(':')[0]);
	const keep = (mutation: RecoveryMutation): boolean => {
		switch (mutation.type) {
			case 'channel_state':
			case 'chain_monitor':
			case 'channel_closed':
			case 'outbox_supersede':
				return !out(mutation.channelId);
			case 'htlc_payment_mapping':
			case 'delete_htlc_payment_mapping':
				return !keyed(mutation.htlcKey);
			case 'htlc_shared_secret':
			case 'delete_htlc_shared_secret':
				return !keyed(mutation.key);
			case 'forwarded_htlc':
				return (
					!keyed(mutation.outKey) && !out(mutation.inChannelId.toString('hex'))
				);
			case 'delete_forwarded_htlc':
				return !keyed(mutation.outKey);
			default:
				return true;
		}
	};
	return frames.map((frame) => ({
		...frame,
		mutations: frame.mutations.filter(keep),
		outboundMessages: frame.outboundMessages.filter(
			(message) => !out(message.channelId)
		),
		...(frame.snapshot
			? {
					snapshot: {
						...frame.snapshot,
						channels: frame.snapshot.channels.filter(
							(row) => !out(row.channelId)
						),
						chainMonitors: frame.snapshot.chainMonitors.filter(
							(row) => !out(row.channelId)
						),
						htlcPaymentMappings: frame.snapshot.htlcPaymentMappings.filter(
							(row) => !keyed(row.key)
						),
						forwardedHtlcs: frame.snapshot.forwardedHtlcs.filter(
							(row) =>
								!keyed(row.outKey) && !out(row.inChannelId.toString('hex'))
						),
						htlcSharedSecrets: frame.snapshot.htlcSharedSecrets.filter(
							(row) => !keyed(row.key)
						),
						outbox: frame.snapshot.outbox.filter((row) => !out(row.channelId))
					}
			  }
			: {})
	}));
}

/**
 * Index of the last frame reconstructFromFrames applies: the head, or the
 * frame before a later snapshot cut off before its last page.
 */
export function lastAppliedFrameIndex(frames: RecoveryFrame[]): number {
	const base = baseSnapshotIndex(frames);
	const cutOff = frames.findIndex((frame, i) => i > base && frame.snapshot);
	return (cutOff < 0 ? frames.length : cutOff) - 1;
}

/**
 * Assert that a decoded frame set's base snapshot (the NEWEST whole snapshot,
 * the one a reconstruction builds from) may be restored by THIS release. Unlike
 * the write boundary's migration rule, restoration is STRICT: only the
 * exact current schema passes.
 *
 * - A FUTURE schema would deserialize with this release's shape and
 *   silently drop whatever that shape added.
 * - A LEGACY snapshot (absent or pre-2 declaration) is refused too, and
 *   deliberately so, even though a LOCAL journal of the same vintage is
 *   migratable: local migration is safe because the original
 *   channel_key_indices TABLE still holds deleted channels' burned
 *   high-water marks and the repair re-snapshots them. A remote snapshot
 *   from that era has already OMITTED those rows; rebuilding from it and
 *   then stamping the result current would launder the gap into a schema-2
 *   journal and permit key-index reuse. There is nothing to migrate FROM,
 *   so the only safe disposition is refusal (the SCB tier remains the
 *   fallback).
 *
 * Shared by reconstructFromFrames and the capsule's candidate
 * prevalidation, so an incompatible capsule is rejected BEFORE anything
 * touches the restore target.
 */
export function assertFramesReconstructable(frames: RecoveryFrame[]): void {
	const snapshot = frames[baseSnapshotIndex(frames)]?.snapshot;
	// No whole snapshot: reconstructFromFrames has its own refusal for
	// that shape, and a capsule chain without one fails the base binding.
	if (!snapshot) return;
	const declared = snapshot.schemaVersion;
	if (
		currentSnapshotSchema(declared) ||
		declared === PAGED_SNAPSHOT_SCHEMA_VERSION ||
		declared === FFOR_PAGED_SNAPSHOT_SCHEMA_VERSION ||
		declared === COMPACT_PAGED_SNAPSHOT_SCHEMA_VERSION
	) {
		return;
	}
	if (
		declared == null ||
		declared === '' ||
		MIGRATABLE_SNAPSHOT_SCHEMAS.has(declared)
	) {
		throw new Error(
			`recovery: the base snapshot predates schema ` +
				`${SNAPSHOT_SCHEMA_VERSION}: snapshots from that era omit deleted ` +
				`channels' burned key indices, and rebuilding from one could ` +
				`reuse a deleted channel's keys; refusing to reconstruct`
		);
	}
	throw new Error(
		`recovery: the base snapshot declares schema '${declared}', ` +
			`which this release cannot restore; refusing to reconstruct`
	);
}

/**
 * Rebuild every safety-critical table from a verified frame sequence
 * (spec 5.3, deterministic reconstruction).
 *
 * The LAST whole snapshot frame is the base (see baseSnapshotIndex): its
 * tables are written directly. Every frame after it replays through
 * RecoveryManager.commit on the target, i.e. through the EXACT code path that
 * produced the original writes (applyMutation plus insertOutboxRow with its
 * same-kind supersede and row cap), which is what makes the rebuilt tables
 * byte-identical rather than merely equivalent. That includes the base's own
 * page frames. Replay stops at a later snapshot, which can only be one cut
 * off before its last page: the state at that point is the state before it.
 *
 * Frames at or below the snapshot's sequence are ignored: the snapshot
 * already contains their effects.
 */
export function reconstructFromFrames(
	target: IStorageBackend,
	frames: RecoveryFrame[],
	options: { maxOutboxRowsPerChannel?: number } = {}
): void {
	requireLegacyWallet(target);
	const snapshotIndex = baseSnapshotIndex(frames);
	// A journal ALWAYS begins with a snapshot (bootstrap or compaction base),
	// so a frame set without one is a suffix of deltas whose base was lost:
	// replaying it into an empty database would produce an authenticated but
	// INCOMPLETE state. Fail closed. The same holds for a first snapshot cut
	// off before its last page frame.
	if (snapshotIndex < 0) {
		throw new Error(
			frames.some((frame) => frame.snapshot)
				? 'Recovery reconstruction requires an authenticated base ' +
				  'snapshot with all of its page frames'
				: 'Recovery reconstruction requires an authenticated base snapshot'
		);
	}
	// The snapshot's AUTHENTICATED schema declaration gates the restore;
	// the local marker cannot stand in for it because it does not survive
	// the loss of the device.
	assertFramesReconstructable(frames);
	const declaredSchema = frames[snapshotIndex].snapshot!.schemaVersion;
	// The local marker records content, and a paged snapshot's is schema 2.
	const snapshotSchema =
		declaredSchema === COMPACT_PAGED_SNAPSHOT_SCHEMA_VERSION
			? COMPACT_SNAPSHOT_SCHEMA_VERSION
			: declaredSchema === PAGED_SNAPSHOT_SCHEMA_VERSION
			? SNAPSHOT_SCHEMA_VERSION
			: declaredSchema === FFOR_PAGED_SNAPSHOT_SCHEMA_VERSION
			? FFOR_SNAPSHOT_SCHEMA_VERSION
			: declaredSchema;
	const replayEnd = lastAppliedFrameIndex(frames) + 1;
	for (const channel of frames[snapshotIndex].snapshot!.channels) {
		assertLegacyCommitmentProfile(channel.state);
	}
	for (let i = snapshotIndex + 1; i < replayEnd; i++) {
		for (const mutation of frames[i].mutations) {
			if (mutation.type === 'channel_state')
				assertLegacyCommitmentProfile(mutation.state);
		}
	}
	// Path_id preflight runs over the WHOLE restore set (snapshot AND replay
	// deltas) before the first write: a refusal discovered mid-replay would
	// leave the target partially populated and unretryable.
	assertPathIdsRestorable(target, frames, snapshotIndex, replayEnd);
	if (
		!target.saveFforVoucher &&
		frames
			.slice(snapshotIndex, replayEnd)
			.some(
				(frame) =>
					(frame.snapshot?.fforVouchers?.length ?? 0) > 0 ||
					frame.mutations.some((m) => m.type === 'ffor_voucher')
			)
	) {
		throw new Error('Recovery target cannot persist FFOR voucher custody');
	}
	if (
		!target.saveCompositeSplice &&
		frames
			.slice(snapshotIndex, replayEnd)
			.some((frame) =>
				frame.mutations.some((m) => m.type === 'composite_splice')
			)
	) {
		throw new Error('Recovery target cannot persist composite splice records');
	}
	// The target must be empty: applySnapshot and replay only insert and
	// replace, so rows already present that the journal never mentions would
	// silently survive into the "reconstructed" state.
	assertEmptyTarget(target);
	applySnapshot(target, frames[snapshotIndex].snapshot!);

	const manager = new RecoveryManager(target, {
		maxOutboxRowsPerChannel: options.maxOutboxRowsPerChannel
	});
	for (let i = snapshotIndex + 1; i < replayEnd; i++) {
		const frame = frames[i];
		const result = manager.commit({
			criticality: RecoveryCriticality.SafetyCritical,
			mutations: frame.mutations,
			outboundMessages: frame.outboundMessages
		});
		if (!result.committed) {
			throw new Error(
				`Reconstruction failed replaying frame ${frame.sequence}: ${result.error?.message}`
			);
		}
		// Preserve outbox provenance: the live path stamps rows with the
		// frame that carried their insert, and replaying THAT frame is what
		// just re-inserted them.
		const ids = result.released
			.map((r) => r.id)
			.filter((id): id is number => id != null);
		if (ids.length && target.setOutboxFrameSequence) {
			target.setOutboxFrameSequence(ids, Number(frame.sequence));
		}
	}
	// Reinstall the schema marker FROM the authenticated snapshot: local
	// metadata died with the lost device, and leaving the restored journal
	// marker-less would read as pre-versioning legacy, letting this or a
	// future boot migrate content it never validated. A pre-field snapshot
	// installs nothing, which is exactly the legacy shape it is.
	if (snapshotSchema != null && snapshotSchema !== '') {
		target.setRecoveryMeta?.(META_SNAPSHOT_SCHEMA, snapshotSchema);
	}
}

/**
 * Throw when the target holds ANY recovery journal state: stored frames, or
 * any of the journal's recovery_meta keys. assertEmptyTarget covers the
 * reconstructed application tables; a restore destination must ALSO be
 * clean of journal residue, or an install would silently overwrite another
 * journal's metadata (and a failed attempt could leave its frames behind).
 */
export function assertNoJournalResidue(target: IStorageBackend): void {
	// ALL stored rows, with no lower bound: loadRecoveryFrames(0) reads
	// strictly-greater-than and would miss a sequence-0 residue row, which
	// then survives the install and leaves the restored journal
	// unverifiable.
	if ((target.loadRecoveryFrames?.() ?? []).length > 0) {
		throw new Error(
			'Recovery restore requires a target with no stored recovery frames'
		);
	}
	// ALL recovery metadata, not just the journal's own keys: a restore
	// target must be a fresh database, and any surviving control record (a
	// writer lease, a startup repair marker) belongs to a previous life the
	// restore would otherwise resurrect alongside the new one. Backends
	// that can enumerate the table are checked exhaustively; the rest fall
	// back to every key this codebase writes.
	const listedKeys = target.listRecoveryMetaKeys?.();
	if (listedKeys !== undefined) {
		if (listedKeys.length > 0) {
			throw new Error(
				`Recovery restore requires a target with no recovery metadata ` +
					`('${listedKeys[0]}' is set)`
			);
		}
		return;
	}
	const residueKeys: readonly string[] = [
		...JOURNAL_META_RESIDUE_KEYS,
		'writer_lease_v1',
		'restore_pending_acquisition_v1',
		META_REPLICATED_THROUGH,
		META_REPLICATED_THROUGH_HASH,
		'guardian_pending_registration_v1',
		'startup_repair_tail'
	];
	for (const key of residueKeys) {
		// PRESENCE is residue: an explicitly stored empty value (a corrupt
		// or cleared-but-not-deleted record) still belongs to the previous
		// life and must not survive into the restored one.
		if (target.getRecoveryMeta?.(key) != null) {
			throw new Error(
				`Recovery restore requires a target with no recovery metadata ` +
					`('${key}' is set)`
			);
		}
	}
}

/** Throw when the reconstruction target already holds journaled state. */
export function assertEmptyTarget(target: IStorageBackend): void {
	requireOrdinaryChannels(target);
	if (target.saveFforVoucher && !target.loadAllFforVouchers)
		throw new Error('Restore target cannot enumerate FFOR voucher custody');
	// A target that can write path_id rows but cannot enumerate them could
	// hold rows this scan cannot see; refuse to vouch for its emptiness. A
	// target lacking BOTH methods genuinely cannot hold rows, so the ?? []
	// below stays sound for that shape (issue #316).
	if (
		typeof target.saveInvoicePathId === 'function' &&
		typeof target.loadAllInvoicePathIds !== 'function'
	) {
		throw new Error(
			'restore target can write invoice path_id rows but cannot ' +
				'enumerate them; refusing to treat its path_id table as empty'
		);
	}
	// A corrupt row is skipped by the forgiving loaders, so without the
	// counter check a target holding undecodable rows would read as empty
	// and the restore would proceed over them (issue #317).
	const corruptBefore = target.corruptRowCount?.();
	const final = target as IStorageBackend & {
		supportsAssetConversion?: boolean;
		loadFinalOpenings(): unknown[];
	};
	const dirty =
		(final.supportsAssetConversion && final.loadFinalOpenings().length > 0) ||
		(target.loadAllFforVouchers?.() ?? []).length > 0 ||
		target.loadAllChannels().length > 0 ||
		// Key indices are safety-critical residue too: an orphaned row
		// surviving a restore shifts the next channel's derivation index.
		(target.loadAllChannelKeyIndices?.() ?? []).length > 0 ||
		target.loadAllChainMonitors().length > 0 ||
		target.loadAllPreimages().length > 0 ||
		target.loadAllPayments().length > 0 ||
		target.loadAllPaymentSecrets().length > 0 ||
		target.loadAllHtlcPaymentMappings().length > 0 ||
		target.loadAllForwardedHtlcs().length > 0 ||
		target.loadAllHtlcSharedSecrets().length > 0 ||
		target.loadAllInvoices().length > 0 ||
		(target.loadAllInvoicePathIds?.() ?? []).length > 0 ||
		(target.listForwardingEvents?.() ?? []).length > 0 ||
		(target.loadOutboxMessages?.() ?? []).length > 0;
	const corruptAfter = target.corruptRowCount?.();
	if (
		corruptBefore != null &&
		corruptAfter != null &&
		corruptAfter !== corruptBefore
	) {
		throw new CorruptRecoveryRowError(
			'restore target has stored rows that do not decode; refusing to ' +
				'treat it as empty'
		);
	}
	if (dirty) {
		throw new Error(
			'Recovery reconstruction requires an EMPTY target database'
		);
	}
}

/**
 * Refuse, BEFORE the first write, a restore whose BOLT 12 path_id rows
 * cannot be persisted and rehydrated, or whose final state would hold a
 * claimable BOLT 12 invoice without its authentication path_id. The second
 * check exists for artifacts a pre-#316 writer captured through the
 * optional loader: those snapshots are authenticated, carry the invoice and
 * its preimage, and silently omit the path_id row, so the inconsistency is
 * only visible by cross-checking the tables. Pure over (target, frames):
 * nothing here touches storage.
 */
function assertPathIdsRestorable(
	target: IStorageBackend,
	frames: RecoveryFrame[],
	snapshotIndex: number,
	replayEnd: number
): void {
	const snapshot = frames[snapshotIndex].snapshot!;
	const pathIds = new Set(snapshot.invoicePathIds.map((i) => i.paymentHash));
	const invoices = new Map(
		snapshot.invoices.map((i) => [i.paymentHash, i.invoice])
	);
	const preimages = new Set(snapshot.preimages.map((p) => p.paymentHash));
	let carriesPathIds = pathIds.size > 0;
	for (let i = snapshotIndex + 1; i < replayEnd; i++) {
		for (const m of frames[i].mutations) {
			switch (m.type) {
				case 'invoice_path_id':
					carriesPathIds = true;
					pathIds.add(m.paymentHash);
					break;
				case 'delete_invoice_path_id':
					pathIds.delete(m.paymentHash);
					break;
				case 'invoice_state':
					invoices.set(m.paymentHash, m.invoice);
					break;
				case 'delete_invoice':
					invoices.delete(m.paymentHash);
					break;
				case 'payment_preimage':
					preimages.add(m.paymentHash);
					break;
				case 'delete_preimage':
					preimages.delete(m.paymentHash);
					break;
			}
		}
	}
	// Rehydration needs the loader as much as the install needs the saver:
	// rows restored through save alone would be invisible to the node's
	// startup load and the invoices just as unpayable.
	if (
		carriesPathIds &&
		(typeof target.saveInvoicePathId !== 'function' ||
			typeof target.loadAllInvoicePathIds !== 'function')
	) {
		throw new Error(
			'recovery reconstruction: the journal carries BOLT 12 invoice ' +
				'path_id row(s) the target cannot persist and rehydrate; ' +
				'restoring would leave claimable invoices without their ' +
				'authentication path_id'
		);
	}
	// The path_id, preimage and invoice rows of one hash live and die in
	// the same transactions, so a final state holding a claimable BOLT 12
	// invoice without its path_id is unfaithful capture, not history.
	for (const [hash, invoice] of invoices) {
		if (invoice.bolt12 && preimages.has(hash) && !pathIds.has(hash)) {
			throw new Error(
				`recovery reconstruction: BOLT 12 invoice ${hash} would restore ` +
					`claimable (its preimage is present) without its ` +
					`authentication path_id; the snapshot omitted the path_id ` +
					`table and is not a faithful capture`
			);
		}
	}
}

function applySnapshot(
	target: IStorageBackend,
	snapshot: RecoverySnapshot
): void {
	// Fail before the first write: silently dropping these rows would
	// restore claimable preimages whose invoices can never be authenticated
	// (issue #316). Belt to journalSupported()'s braces, for callers that
	// reach reconstruction without the structural gate.
	if (
		snapshot.invoicePathIds.length > 0 &&
		typeof target.saveInvoicePathId !== 'function'
	) {
		throw new Error(
			`recovery reconstruction: the snapshot carries ` +
				`${snapshot.invoicePathIds.length} BOLT 12 invoice path_id row(s) ` +
				`the target cannot persist; restoring would leave claimable ` +
				`invoices without their authentication path_id`
		);
	}
	// Joins the caller's transaction when one is active (a capsule install
	// wraps the whole restore in one); opens its own otherwise.
	withStorageTransaction(target, () => {
		for (const record of snapshot.fforVouchers ?? []) {
			if (!target.saveFforVoucher)
				throw new Error('Recovery target cannot persist FFOR voucher custody');
			target.saveFforVoucher(record);
		}
		for (const c of snapshot.channels) {
			target.saveChannel(c.channelId, c.state, c.peerPubkey);
		}
		for (const k of snapshot.keyIndices) {
			target.saveChannelKeyIndex(k.channelId, k.channelIndex);
		}
		for (const m of snapshot.chainMonitors) {
			target.saveChainMonitor(m.channelId, m.state);
		}
		for (const p of snapshot.preimages) {
			target.savePreimage(p.paymentHash, p.preimage);
		}
		for (const p of snapshot.payments) {
			target.savePayment(p.paymentHash, p.payment);
		}
		for (const s of snapshot.paymentSecrets) {
			target.savePaymentSecret(s.paymentHash, s.secret);
		}
		for (const m of snapshot.htlcPaymentMappings) {
			target.saveHtlcPaymentMapping(m.key, m.paymentHash);
		}
		for (const f of snapshot.forwardedHtlcs) {
			target.saveForwardedHtlc(f.outKey, f.inChannelId, f.inHtlcId);
		}
		for (const s of snapshot.htlcSharedSecrets) {
			target.saveHtlcSharedSecret(s.key, s.secret);
		}
		for (const i of snapshot.invoices) {
			target.saveInvoice(i.paymentHash, i.invoice);
		}
		for (const i of snapshot.invoicePathIds) {
			target.saveInvoicePathId!(i.paymentHash, i.pathId);
		}
		for (const event of snapshot.forwardingEvents) {
			target.saveForwardingEvent?.(event);
		}
		for (const row of snapshot.outbox) {
			const { frameSequence, ...message } = row;
			const id = target.saveOutboxMessage?.(message);
			if (id != null && frameSequence != null) {
				target.setOutboxFrameSequence?.([id], frameSequence);
			}
		}
	});
}
