/**
 * #2187 Step 6d: the step's new members, reached by name, so that a test
 * of a member the build lacks fails with "not implemented: <name>" and
 * every file still compiles on the base. Texts are literals.
 */
import * as anchorChildModule from '../../../src/lightning/chain/asset-anchor-child';
import * as claimsModule from '../../../src/lightning/chain/asset-htlc-claims';
import type { IFinalOutputClaim } from '../../../src/lightning/chain/final-output-claims';
import type { ChannelManager } from '../../../src/lightning/channel/channel-manager';
import type { LightningNode } from '../../../src/lightning/node/lightning-node';
import * as historyModule from '../../../src/lightning/storage/asset-update-history';
import * as sqliteModule from '../../../src/lightning/storage/sqlite-storage';
import type { SqliteStorage } from '../../../src/lightning/storage/sqlite-storage';

/** Fail cleanly where the build lacks a member of the step. */
export function notImplemented(name: string): never {
	throw new Error('not implemented: ' + name);
}

// ---------------------------------------------------------------------------
// Texts (section 6 with v1.1)
// ---------------------------------------------------------------------------

/** T1, CM's `error` while the opener's fee round cannot start (1.2). */
export const T1_DRAIN =
	"Drained stop could not move past this side's asset update record: ";
/** The hold names, in the read's order (1.1). */
export const HOLDS = [
	'htlcs',
	'undeliveredOutcomes',
	'forwardsInFlight',
	'undeliveredForwardLegEnds',
	'outbox',
	'undelivered',
	'roundInProgress',
	'chainClaims',
	'reconnect',
	'unreadable'
] as const;
/** The zero id a whole read's throw answers (v1.1 MUST-2). */
export const ZERO_ID = Buffer.alloc(32);
/** NIT-7's structured log, at construction. */
export const NOT_ADVERTISED = 'asset_payments_not_advertised';

// ---------------------------------------------------------------------------
// The drained stop (section 1 with v1.1 MUST-1 to MUST-3)
// ---------------------------------------------------------------------------

export interface IDrainEntry {
	channelId: Buffer;
	holds: string[];
}

/** LN's `assetPaymentsDrain(move)`. */
export function drainOf(node: LightningNode, move = false): IDrainEntry[] {
	const f = (node as unknown as Record<string, unknown>).assetPaymentsDrain as
		| ((move: boolean) => IDrainEntry[])
		| undefined;
	if (typeof f !== 'function') notImplemented('assetPaymentsDrain');
	return f.call(node, move);
}

/** The read as `{ <id hex8>: holds }`, for a compact assertion. */
export function drainMap(
	node: LightningNode,
	move = false
): Record<string, string[]> {
	const out: Record<string, string[]> = {};
	for (const e of drainOf(node, move))
		out[e.channelId.toString('hex').slice(0, 8)] = [...e.holds];
	return out;
}

/** The holds of one channel in the read, `[]` when it is not listed. */
export function holdsOf(
	node: LightningNode,
	channelId: Buffer,
	move = false
): string[] {
	return [
		...(drainOf(node, move).find((e): boolean => e.channelId.equals(channelId))
			?.holds ?? [])
	];
}

export interface IDrainRead {
	own?: 'opener' | 'acceptor';
	resumedAt?: bigint;
	nextHeight: bigint;
}

/** CM's private `assetPaymentsDrainRead(channelId, move)` (v1.1 NIT-1). */
export function drainReadOf(
	m: ChannelManager,
	channelId: Buffer,
	move = false
): IDrainRead | undefined {
	const f = (m as unknown as Record<string, unknown>).assetPaymentsDrainRead as
		| ((id: Buffer, move: boolean) => IDrainRead | undefined)
		| undefined;
	if (typeof f !== 'function') notImplemented('assetPaymentsDrainRead');
	return f.call(m, channelId, move);
}

/** Wrap CM's private drain read to count its calls (G3). */
export function countDrainReads(m: ChannelManager): { calls: number } {
	const count = { calls: 0 };
	const own = m as unknown as Record<string, unknown>;
	const f = own.assetPaymentsDrainRead as
		| ((...a: unknown[]) => unknown)
		| undefined;
	if (typeof f !== 'function') notImplemented('assetPaymentsDrainRead');
	own.assetPaymentsDrainRead = function (...a: unknown[]): unknown {
		count.calls++;
		return f.apply(m, a);
	};
	return count;
}

/** The transport of asset updates of a manager. */
export function updatesOf(m: ChannelManager): Record<string, unknown> {
	const t = (m as unknown as { assetUpdates?: Record<string, unknown> })
		.assetUpdates;
	if (!t) throw new Error('the manager has no asset update transport');
	return t;
}

/** AST's `resumedAt(id)` (v1.1 MUST-1). */
export function resumedAtOf(m: ChannelManager, id: string): bigint | undefined {
	const t = updatesOf(m);
	const f = t.resumedAt as ((id: string) => bigint | undefined) | undefined;
	if (typeof f !== 'function') notImplemented('resumedAt');
	return f.call(t, id);
}

/**
 * Wrap AST's `resume(peer, id)` so a test sees when each call's queued
 * task has run: `ended` counts the tasks that ended, by polling the
 * transport's queue for the channel (the wrap resolves after the task).
 */
export function wrapResume(m: ChannelManager): {
	calls: number;
	ended: number;
	idle(): Promise<void>;
} {
	const t = updatesOf(m) as Record<string, unknown> & {
		resume(peer: string, id: string, peerCurrent?: boolean): void;
		queues: Map<string, { tail: Promise<void> }>;
	};
	const state = { calls: 0, ended: 0, pending: [] as Promise<void>[] };
	const resume = t.resume.bind(t);
	t.resume = (peer: string, id: string, peerCurrent?: boolean): void => {
		state.calls++;
		resume(peer, id, peerCurrent);
		const tail = t.queues.get(id)?.tail ?? Promise.resolve();
		state.pending.push(
			tail.then((): void => {
				state.ended++;
			})
		);
	};
	return {
		get calls(): number {
			return state.calls;
		},
		get ended(): number {
			return state.ended;
		},
		async idle(): Promise<void> {
			await Promise.all(state.pending);
		}
	};
}

/** `ownRefusedAt(store, id, height)` of `storage/asset-update-history.ts` (v1.1 MUST-3). */
export function ownRefusedAtOf(
	store: SqliteStorage,
	id: string,
	height: bigint
): unknown {
	const f = (historyModule as unknown as Record<string, unknown>)
		.ownRefusedAt as
		| ((s: SqliteStorage, id: string, h: bigint) => unknown)
		| undefined;
	if (typeof f !== 'function') notImplemented('ownRefusedAt');
	return f(store, id, height);
}

/**
 * The peer manager a node's channel manager holds, with `recyclePeer`
 * wrapped to count by peer (the drained stop's recycle, 1.1 with v1.1
 * MUST-1).
 */
export function countRecycles(m: ChannelManager): Map<string, number> {
	const counts = new Map<string, number>();
	const pm = (m as unknown as { peerManager: Record<string, unknown> | null })
		.peerManager;
	if (!pm) throw new Error('the manager has no peer manager');
	const recycle = pm.recyclePeer as (peer: string, ms?: number) => void;
	pm.recyclePeer = (peer: string, ms?: number): void => {
		counts.set(peer, (counts.get(peer) ?? 0) + 1);
		recycle.call(pm, peer, ms);
	};
	return counts;
}

/** The sum of a recycle count. */
export const recycled = (counts: Map<string, number>): number =>
	[...counts.values()].reduce((a, b): number => a + b, 0);

// ---------------------------------------------------------------------------
// The openings (section 2 with v1.1 NIT-2 and SHOULD-4)
// ---------------------------------------------------------------------------

/** SS's module object `openingMemo` (2.1). */
export function openingMemo(): { held: number } {
	const m = (sqliteModule as unknown as Record<string, unknown>).openingMemo as
		| { held: number }
		| undefined;
	return m ?? notImplemented('openingMemo');
}

/** LN's private `profileCandidatesOfBlock(height)` (2.2). */
export function candidatesOfBlockOf(
	node: LightningNode,
	height: number
): Buffer[] {
	const f = (node as unknown as Record<string, unknown>)
		.profileCandidatesOfBlock as ((h: number) => Buffer[]) | undefined;
	if (typeof f !== 'function') notImplemented('profileCandidatesOfBlock');
	return f.call(node, height);
}

/** CM's private `finalChannelClosed(idHex, tip)` (2.3). */
export function finalChannelClosedOf(
	m: ChannelManager,
	idHex: string,
	tip: number
): boolean {
	const f = (m as unknown as Record<string, unknown>).finalChannelClosed as
		| ((id: string, tip: number) => boolean)
		| undefined;
	if (typeof f !== 'function') notImplemented('finalChannelClosed');
	return f.call(m, idHex, tip);
}

/** LN's process set `sponsorSettled` (2.3 with v1.1 SHOULD-4). */
export function sponsorSettledOf(node: LightningNode): Set<string> {
	const s = (node as unknown as Record<string, unknown>).sponsorSettled as
		| Set<string>
		| undefined;
	return s ?? notImplemented('sponsorSettled');
}

// ---------------------------------------------------------------------------
// The carried gaps (section 3 with v1.1 MUST-4)
// ---------------------------------------------------------------------------

export type SpenderOf = () => Promise<Buffer>;

/** CA's new export `endAnchorGroups(storage, id, outpoint, spender)` (3.1). */
export function endAnchorGroupsOf(): (
	storage: SqliteStorage,
	id: string,
	outpoint: string,
	spender: SpenderOf
) => Promise<void> {
	const f = (anchorChildModule as unknown as Record<string, unknown>)
		.endAnchorGroups as
		| ((
				storage: SqliteStorage,
				id: string,
				outpoint: string,
				spender: SpenderOf
		  ) => Promise<void>)
		| undefined;
	return f ?? notImplemented('endAnchorGroups');
}

/** CM's public `endAssetAnchorGroups(id, outpoint, spender)` (3.1). */
export function managerEndOf(
	m: ChannelManager
): (id: string, outpoint: string, spender: SpenderOf) => Promise<void> {
	const f = (m as unknown as Record<string, unknown>).endAssetAnchorGroups as
		| ((id: string, outpoint: string, spender: SpenderOf) => Promise<void>)
		| undefined;
	if (typeof f !== 'function') notImplemented('endAssetAnchorGroups');
	return f.bind(m);
}

/**
 * Wrap CM's `endAssetAnchorGroups` to count its calls by outpoint (the
 * scan's calls, 3.1).
 */
export function countManagerEnds(m: ChannelManager): Map<string, number> {
	const counts = new Map<string, number>();
	const own = m as unknown as Record<string, unknown>;
	const f = own.endAssetAnchorGroups as
		| ((id: string, outpoint: string, spender: SpenderOf) => Promise<void>)
		| undefined;
	if (typeof f !== 'function') notImplemented('endAssetAnchorGroups');
	own.endAssetAnchorGroups = (
		id: string,
		outpoint: string,
		spender: SpenderOf
	): Promise<void> => {
		counts.set(outpoint, (counts.get(outpoint) ?? 0) + 1);
		return f.call(m, id, outpoint, spender);
	};
	return counts;
}

/** AHC's internal `assetHtlcHasDeadline(claim)` (3.2). */
export function hasDeadlineOf(claim: IFinalOutputClaim): boolean {
	const f = (claimsModule as unknown as Record<string, unknown>)
		.assetHtlcHasDeadline as ((c: IFinalOutputClaim) => boolean) | undefined;
	if (typeof f !== 'function') notImplemented('assetHtlcHasDeadline');
	return f(claim);
}
