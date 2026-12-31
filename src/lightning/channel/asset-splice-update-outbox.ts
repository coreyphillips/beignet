import { Channel } from './channel';
import {
	applyAssetChanges,
	assetUpdateSources,
	readUpdateHtlc,
	type UpdateSource
} from './asset-splice-update-ledger';
import {
	encodeAssetUpdateIntent,
	malformedAsAssetUpdateFail,
	readAssetUpdateIntent,
	type AssetUpdateIntentVersion
} from './asset-splice-update-intent';
import type {
	AssetUpdateChange,
	IAssetUpdateHtlc
} from './asset-splice-update-provider';
import { ASSET_CONVERSION_TEXTS } from './asset-conversion-terms';
import type { HtlcDirection } from './types';
import type {
	AssetUpdateCloseCause,
	assetUpdateOutbox
} from '../storage/asset-update-outbox';
import {
	assetUpdateHistory,
	inFlightAssetUpdates,
	type IAssetUpdateSavedHtlc
} from '../storage/asset-update-history';
import type { SqliteStorage } from '../storage/sqlite-storage';

/** What the outbox takes: an add of this side, or its resolution of a peer HTLC (#2187 Step 3b, section 2). */
export type AssetUpdateOutboxChange = Exclude<
	AssetUpdateChange,
	{ kind: 'fee' }
>;
/** The manager's answer to an admission (#2187 Step 3b, section 2). */
export type AssetUpdateAdmission = { ok: true } | { ok: false; error: string };
/**
 * One delivery to the payment layer (#2187 Step 3b, sections 5 and 8): an
 * add of this side never offered, or what a round committed for the peer,
 * each as the manager's event of that kind.
 */
export type IAssetUpdateDelivery =
	| { kind: 'never-offered'; htlcId: bigint }
	| {
			kind: 'forwarded';
			htlcId: bigint;
			amountMsat: bigint;
			paymentHash: Buffer;
	  }
	| { kind: 'fulfilled'; htlcId: bigint; preimage: Buffer }
	| { kind: 'failed'; htlcId: bigint; reason: Buffer }
	| {
			kind: 'malformed';
			htlcId: bigint;
			sha256OfOnion: Buffer;
			failureCode: number;
	  };
/**
 * One removal of an asset HTLC for the host (#2187 Step 3b, section 8):
 * the overlay's outcome, its amount the sum of the HTLC's units.
 */
export interface IAssetUpdateOutcome {
	htlcId: bigint;
	direction: HtlcDirection;
	paymentHash: Buffer;
	auxiliaryAmount: bigint;
	/** The removed HTLC's units by issuance (#2187 Step 4a, section 5). */
	allocations: { assetId: string; units: bigint }[];
	outcome: 'fulfilled' | 'failed';
	/**
	 * A chain end's failed HTLC whose preimage this node had decided or
	 * fulfilled with (#2187 Step 6b, section 6), as the overlay's.
	 */
	preimageRevealed?: true;
}
/**
 * The manager's side of the outbox (#2187 Step 3b, section 4 with v1.1
 * NIT-2 and SHOULD-6): its predicate for a channel of the profile, its block
 * height, its own HTLC bound, the payment layer's consumer and the host's.
 */
export interface IAssetUpdatePaymentsPort {
	enabled(id: string): boolean;
	tip(): number;
	maxHtlcs(): number;
	deliver(id: string, d: IAssetUpdateDelivery): void;
	/**
	 * The host's consumer of outcomes (#2187 Step 3b, section 8), read at
	 * each pass: none for a host without onHtlcResolved, which is owed none
	 * (v1.1 NIT-6).
	 */
	outcome?(id: string, o: IAssetUpdateOutcome): void;
	/**
	 * Whether a close of the channel is observed, on the chain or in the
	 * mempool, with no exit of this side (#2187 Step 6a, diff review MUST-1):
	 * no round runs again, so the adds no commitment holds close as at an exit.
	 */
	closing?(id: string): boolean;
}
/** The outbox's own texts (#2187 Step 3b, section 12). */
export const ASSET_UPDATE_OUTBOX_TEXTS = {
	parameters: 'Asset HTLC parameters cannot be admitted',
	ids: 'Asset HTLC ids wait for never-offered deliveries',
	exit: 'Asset channel exit requested: no change is admitted',
	notIncoming: 'Asset HTLC is not incoming',
	barred: 'Asset update carries an add closed as never offered',
	neverOffered: 'Asset HTLC never-offered delivery failed: ',
	/** The ledger's window text, which closes nothing (v1.1 SHOULD-2). */
	window: 'A pending asset HTLC needs a timely chain exit',
	pair: 'Asset HTLC adds need the payments pair with the peer',
	twice: 'Multiple resolutions for one HTLC',
	delivery: 'Asset update delivery failed: ',
	outcome: 'Asset HTLC outcome not taken by the host: '
} as const;
const TEXTS = ASSET_UPDATE_OUTBOX_TEXTS;
/**
 * A peer's version 1 add's fail-back (#2187 Step 3b, section 8):
 * temporary_channel_failure with an empty channel_update, bare, since an
 * add with no onion gives no shared secret to wrap it under.
 */
export const ASSET_UPDATE_FAIL_BACK = Buffer.from('10070000', 'hex');
/** The onion of a version 2 add (#2187 Step 3a, 3.2). */
const ONION_BYTES = 1366;
/** The largest host record of a version 2 add (#2187 Step 3a, 3.2). */
const HOST_RECORD_LIMIT = 1024;
/** A round's change bound, as the intent's. */
const ROUND_CHANGES = 967;
/** An add needs more than 24 blocks: the ledger's 18 and 6 for a round (the note, "Limits"). */
const ADD_MARGIN = 24;
/** The ledger's window. */
const WINDOW = 18;
export type AssetUpdateOutbox = ReturnType<typeof assetUpdateOutbox>;

/** The manager-side facts admission reads (#2187 Step 3b, section 2). */
export interface IAssetUpdateAdmissionContext {
	/** The pair on the current connection. */
	paired: boolean;
	/** The conversion's refusal of every local change. */
	refusal?: string;
	/** The conversion's hold of adds. */
	held: boolean;
	tip: number;
	maxHtlcs: number;
	/** The host's outcomes not yet taken, read only for an add (section 8). */
	outcomes(): number;
}

const isAdd = (
	c: AssetUpdateChange
): c is Extract<AssetUpdateChange, { kind: 'add' }> => c.kind === 'add';
/** Fresh sources for each ledger run: the ledger moves their balances (v1.1 SHOULD-5). */
const fresh = (sources: readonly UpdateSource[]): UpdateSource[] =>
	sources.map((s): UpdateSource => ({ ...s, funding: { ...s.funding } }));

/** The same resolution (#2187 Step 3b, section 2 check 8): a malformed also equals its 34-byte fail. */
function sameResolution(a: AssetUpdateChange, b: AssetUpdateChange): boolean {
	const plain = (c: AssetUpdateChange): AssetUpdateChange =>
		c.kind === 'malformed' ? malformedAsAssetUpdateFail(c) : c;
	const x = plain(a),
		y = plain(b);
	if (x.kind !== y.kind) return false;
	if (x.kind === 'fulfill' && y.kind === 'fulfill')
		return x.preimage.equals(y.preimage);
	if (x.kind === 'fail' && y.kind === 'fail') return x.reason.equals(y.reason);
	return false;
}

/**
 * Admission's checks 1 to 8 (#2187 Step 3b, section 2 with v1.1 NIT-1), and
 * section 8's bound after check 7, in order: the first failure answers
 * with its text. 'known' is a resolution this side already holds (check
 * 8), answered ok with nothing written.
 */
export function assetUpdateAdmissionRefusal(
	store: SqliteStorage,
	id: string,
	outbox: AssetUpdateOutbox,
	change: AssetUpdateOutboxChange,
	expectedHtlcId: bigint | undefined,
	ctx: IAssetUpdateAdmissionContext
): string | 'known' | undefined {
	const adding = change.kind === 'add';
	// 1. Every caller prepares its record by the id (Step 1's lesson).
	if (adding && expectedHtlcId !== outbox.nextLocalHtlcId)
		return TEXTS.parameters;
	// 4, before 2 (v1.1 NIT-1): no round can carry a change after an exit.
	// A resolution is still written, never sent, so the claim reads this
	// side's decision from the journal (#2187 Step 6a, section 1).
	const opening = store.loadFinalDaemonOpening(id);
	if (opening?.exitToBroadcast && adding) return TEXTS.exit;
	// 2. Resolutions go as version 1 without the pair.
	if (adding && !ctx.paired) return TEXTS.pair;
	// 3. The conversion's quiet window and holds.
	if (ctx.refusal) return ctx.refusal;
	if (adding && ctx.held) return ASSET_CONVERSION_TEXTS.held;
	if (change.kind !== 'add') {
		// 8. One resolution per HTLC, idempotent.
		const known = outbox.ownResolutions.get('peer/' + change.id);
		if (known) return sameResolution(known, change) ? 'known' : TEXTS.twice;
		return undefined;
	}
	// 5. Ids are reused only once every close is delivered (section 5).
	if (outbox.undelivered.length) return TEXTS.ids;
	// 6. The add's own parameters, the count of issuances among them: the
	// ledger below runs at block 0, and takes an add with none.
	const h = change.htlc,
		terms = opening!.session.terms,
		c = h.cltvExpiry,
		tip = ctx.tip;
	if (
		h.allocations.length < 1 ||
		h.allocations.length > 483 ||
		change.onion?.length !== ONION_BYTES ||
		(change.hostRecord?.length ?? 0) > HOST_RECORD_LIMIT ||
		h.amountMsat / 1000n <
			BigInt(
				Math.max(terms.localDustLimitSatoshis, terms.remoteDustLimitSatoshis)
			) ||
		tip < 1 ||
		!Number.isSafeInteger(c) ||
		c <= tip + ADD_MARGIN ||
		c >= 500000000 ||
		c > tip + Channel.MAX_HTLC_CLTV_EXPIRY_DELTA
	)
		return TEXTS.parameters;
	// 7. The node's own HTLCs, committed and pending.
	const own =
		(outbox.head.committed?.htlcs ?? []).filter(
			(v): boolean => v.offeredBy === 'local'
		).length + outbox.adds.length;
	if (own >= ctx.maxHtlcs)
		return `This node has ${own} asset HTLCs of its own open on the channel and offers no more than ${ctx.maxHtlcs} at once: the payment can be sent once one of them has ended`;
	// The host's outcomes not taken bound the node's adds, as the overlay's
	// (#2187 Step 3b, section 8).
	const outcomes = ctx.outcomes();
	if (outcomes > Channel.AUXILIARY_MAX_UNDELIVERED_OUTCOMES)
		return `The channel holds ${outcomes} outcomes of asset HTLCs that its host has not taken (onHtlcResolved), and offers no further asset HTLC until it has`;
	return undefined;
}

/**
 * Admission's check 9 (#2187 Step 3b, section 2 with v1.1 SHOULD-3 and
 * SHOULD-5): the ledger after every pending change, at block 0, since its
 * window test runs before the reserves and another HTLC's window must not
 * refuse an add. A resolution runs after the pending resolutions only:
 * formation sends every resolution first. Throws the ledger's text, or
 * `AssetUpdateFundingBusy`'s.
 */
export function assetUpdateAdmissionLedger(
	store: SqliteStorage,
	id: string,
	outbox: AssetUpdateOutbox,
	change: AssetUpdateOutboxChange
): void {
	const { sources, opening } = assetUpdateSources(
		store,
		id,
		outbox.head.committed
	);
	applyAssetChanges(
		[
			...outbox.resolutions.map((e): AssetUpdateChange => e.change),
			...(isAdd(change)
				? outbox.adds.map((e): AssetUpdateChange => e.change)
				: []),
			change
		],
		outbox.head.committed,
		fresh(sources),
		opening.candidate,
		opening.session.terms,
		opening.session.updateLimits!,
		0,
		2
	);
}

/** The committed HTLCs a round's changes leave in its next state (#2187 Step 6a, section 2). */
function keptAssetHtlcs(
	committed: readonly IAssetUpdateSavedHtlc[],
	changes: readonly AssetUpdateChange[]
): IAssetUpdateSavedHtlc[] {
	return committed.filter(
		(h): boolean =>
			!changes.some(
				(c): boolean =>
					c.kind !== 'add' &&
					c.kind !== 'fee' &&
					c.offeredBy === h.offeredBy &&
					String(c.id) === h.id
			)
	);
}

/**
 * Whether a version 2 round can never be staged (#2187 Step 3b, v1.1
 * MUST-5): an add within the ledger's window of the tip, or, since #2187
 * Step 6a (v1.1 SHOULD-4), any committed HTLC its changes keep there, as
 * the batch's stage check refuses it.
 */
export function stalledAssetUpdate(
	changes: readonly AssetUpdateChange[],
	tip: number,
	committed: readonly IAssetUpdateSavedHtlc[] = []
): boolean {
	return (
		changes.some(
			(c): boolean => isAdd(c) && c.htlc.cltvExpiry <= tip + WINDOW
		) ||
		keptAssetHtlcs(committed, changes).some(
			(h): boolean => h.cltvExpiry <= tip + WINDOW
		)
	);
}

/**
 * #2187 Step 6a (section 2 with v1.1): whether a channel of the private
 * splice profile goes to the chain at `tip`, whatever the connection, from
 * its outbox and, with a round in progress, its history:
 * - a received HTLC at its expiry less the claim buffer, which this side
 *   fulfilled or `decided` settles (one it failed the payer takes back);
 * - an offered HTLC at its expiry plus the grace, of the acknowledged
 *   state or of any state above it, which one side can still broadcast;
 * - a round past this side's offer whose next state keeps an HTLC within
 *   the ledger's window: no later stage of it can run.
 *
 * Returns the reason that the close is listed with. `goes` says whether the
 * exit goes out that a payment wants from block `due` on, and is asked from
 * `ahead` blocks before that on, since the exit may have to wait (#2434).
 */
export function assetUpdateExitDue(
	store: SqliteStorage,
	id: string,
	outbox: AssetUpdateOutbox,
	tip: number,
	claimMargin: number,
	offeredGrace: number,
	decided: (htlcId: bigint, hash: Buffer) => boolean,
	goes: (htlc: IAssetUpdateHtlc, due: number) => boolean = (): boolean => true,
	ahead = 0
): 'HTLC_CLAIM_FORCE_CLOSE' | 'HTLC_EXPIRY_FORCE_CLOSE' | undefined {
	const head = outbox.head;
	const committed = head.committed?.htlcs ?? [];
	for (const h of committed) {
		const due = h.cltvExpiry - claimMargin;
		if (h.offeredBy !== 'peer' || tip < due - ahead) continue;
		const own = outbox.ownResolutions.get('peer/' + h.id);
		if (
			(own
				? own.kind === 'fulfill'
				: decided(BigInt(h.id), Buffer.from(h.paymentHash, 'hex'))) &&
			goes(readUpdateHtlc(h), due)
		)
			return 'HTLC_CLAIM_FORCE_CLOSE';
	}
	const offeredDue = (htlcs: readonly IAssetUpdateSavedHtlc[]): boolean =>
		htlcs.some((h): boolean => {
			const due = h.cltvExpiry + offeredGrace;
			return (
				h.offeredBy === 'local' &&
				tip >= due - ahead &&
				goes(readUpdateHtlc(h), due)
			);
		});
	if (offeredDue(committed)) return 'HTLC_EXPIRY_FORCE_CLOSE';
	const round = head.inProgress;
	if (!round) return undefined;
	const history = assetUpdateHistory(store, id);
	if (
		[...history.states.values()].some(
			(s): boolean => BigInt(s.height) >= head.nextNumber && offeredDue(s.htlcs)
		) ||
		[...inFlightAssetUpdates(history).values()].some((s): boolean =>
			offeredDue(s.htlcs)
		)
	)
		return 'HTLC_EXPIRY_FORCE_CLOSE';
	return history.stages.has(head.nextNumber + '/offer') &&
		[
			...keptAssetHtlcs(committed, round.changes).map(readUpdateHtlc),
			...round.changes.flatMap((c) => (isAdd(c) ? [c.htlc] : []))
		].some((h): boolean => {
			const due = h.cltvExpiry - WINDOW;
			return tip >= due - ahead && goes(h, due);
		})
		? 'HTLC_EXPIRY_FORCE_CLOSE'
		: undefined;
}

/**
 * Issue #2404: the height at which the pump closes this side's pending add
 * `htlcId` as never offered, for an add that no round of this side has
 * carried since it was admitted; undefined for any other. A round's record
 * is written before its first byte goes out, so an add in none was never on
 * the wire, and one in a record may have been, whatever became of the round.
 */
export function assetUpdateUnofferedDue(
	store: SqliteStorage,
	id: string,
	outbox: AssetUpdateOutbox,
	htlcId: bigint,
	paymentHash: Buffer
): number | undefined {
	const add = outbox.adds.find(
		(e): boolean =>
			e.change.htlc.id === htlcId &&
			e.change.htlc.paymentHash.equals(paymentHash)
	);
	if (!add) return undefined;
	const { isInitiator } = store.loadFinalOpening(id)!;
	const carried = store
		.readAssetSpliceJournal<{ kind: string; bytes: string }>(id)
		.records.slice(add.seq)
		.some(
			(r): boolean =>
				r.kind === 'asset-update-peer' &&
				readAssetUpdateIntent(
					id,
					isInitiator,
					Buffer.from(r.bytes, 'hex')
				).changes.some(
					(c): boolean =>
						isAdd(c) && c.htlc.offeredBy === 'local' && c.htlc.id === htlcId
				)
		);
	return carried ? undefined : add.change.htlc.cltvExpiry - ADD_MARGIN;
}

/** What the pump's formation gives (#2187 Step 3b, section 4 steps 5 to 7). */
export type AssetUpdateFormation =
	| {
			kind: 'round';
			changes: readonly AssetUpdateChange[];
			version: AssetUpdateIntentVersion;
	  }
	| { kind: 'close'; from: bigint; cause: AssetUpdateCloseCause }
	| undefined;

/**
 * The pump's candidates, bounds and longest prefix (#2187 Step 3b, section 4
 * steps 5 to 7 as renumbered by v1.1 MUST-1, with MUST-2 and MUST-4): the
 * pending resolutions in journal order, then the pending adds in id order;
 * the longest prefix within a round's bounds that the ledger accepts at
 * the tip. A close is returned for the pump to write before it forms again.
 */
export function formAssetUpdateRound(
	store: SqliteStorage,
	id: string,
	outbox: AssetUpdateOutbox,
	options: {
		payments: boolean;
		held: boolean;
		block: number;
		initiator: boolean;
	}
): AssetUpdateFormation {
	// Without the pair the peer reads no version 2 intent, and such a channel
	// carries no routed payment: its adds close (v1.1 MUST-2).
	if (!options.payments && outbox.adds.length)
		return {
			kind: 'close',
			from: outbox.adds[0].change.htlc.id,
			cause: 'dropped'
		};
	const version: AssetUpdateIntentVersion = options.payments ? 2 : 1;
	const candidates = [
		...outbox.resolutions.map(
			(e): AssetUpdateChange =>
				!options.payments && e.change.kind === 'malformed'
					? malformedAsAssetUpdateFail(e.change)
					: e.change
		),
		...(options.held ? [] : outbox.adds.map((e): AssetUpdateChange => e.change))
	];
	if (!candidates.length) return undefined;
	// The longest prefix within 967 changes and the intent's bytes.
	const fits = (n: number): boolean => {
		try {
			encodeAssetUpdateIntent(
				id,
				options.initiator,
				candidates.slice(0, n),
				version
			);
			return true;
		} catch {
			return false;
		}
	};
	let lo = 1,
		hi = Math.min(candidates.length, ROUND_CHANGES);
	while (lo < hi) {
		const mid = Math.ceil((lo + hi) / 2);
		if (fits(mid)) lo = mid;
		else hi = mid - 1;
	}
	const bounded = lo;
	const { sources, opening } = assetUpdateSources(
		store,
		id,
		outbox.head.committed
	);
	const accepts = (
		changes: readonly AssetUpdateChange[],
		block: number
	): boolean => {
		try {
			applyAssetChanges(
				changes,
				outbox.head.committed,
				fresh(sources),
				opening.candidate,
				opening.session.terms,
				opening.session.updateLimits!,
				block,
				version
			);
			return true;
		} catch {
			return false;
		}
	};
	// The longest prefix first: the ledger refuses a round that removes one
	// of two HTLCs inside its window and commits one that removes both.
	let accepted = bounded;
	while (accepted > 0 && !accepts(candidates.slice(0, accepted), options.block))
		accepted--;
	// An add next to the accepted prefix, or a lone first add, is refused
	// by itself when the ledger refuses it at block 0 too (v1.1 MUST-4); a
	// cut only by another HTLC's window waits.
	const next = candidates[accepted];
	if (
		accepted < bounded &&
		isAdd(next) &&
		!accepts(candidates.slice(0, accepted + 1), 0)
	)
		return { kind: 'close', from: next.htlc.id, cause: 'ledger' };
	if (!accepted) return undefined;
	return { kind: 'round', changes: candidates.slice(0, accepted), version };
}
