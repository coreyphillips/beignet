/**
 * #2151 Step 6a: the shared set-up of the revert tests. A released pair
 * (conversion-two-exits' `releasedPair`) whose conversion one side or both
 * revert through the test hook, and the readers the cases compare: the
 * scope's three new rows, the attempt record's close, the host's member 14
 * and the claims on the candidate's funding.
 *
 * Every new source member is reached through a cast, so on the base a case
 * fails at the assertion that names the member ("not implemented: ..."),
 * not at load. Names the contract leaves open are assumed here, in one
 * place:
 * - the hook is the private `ChannelManager.revertConversion(id,
 *   conflict)` (contract section 8, v1.1 items 3 and 4), with `conflict`
 *   the conflict's `{ txid, inputIndex, height }`; it refuses by throwing,
 *   and may return a promise;
 * - the SS writer is `revertFinalConversion(id, digest, conflict)` with the
 *   same `conflict`, reached through `finalBranchReaders` (section 1, v1.1
 *   item 3);
 * - member 14's context carries the property names of
 *   `IConversionRevertContext` (conversion-managers.ts, v1.1 item 15);
 * - the texts the contract leaves to the code are `REVERT_TEXTS`' named
 *   members below, one constant each.
 */
import { expect } from 'chai';
import * as bitcoin from 'bitcoinjs-lib';
import type { ChannelManager } from '../../../src/lightning/channel/channel-manager';
import type { IFinalOutputClaim } from '../../../src/lightning/chain/final-output-claims';
import { finalBranchReaders } from '../../../src/lightning/storage/final-branch-readers';
import type { SqliteStorage } from '../../../src/lightning/storage/sqlite-storage';
import type { Scratch } from './channel-type-pairs';
import { assetReporting, valueOutputs } from './channel-type-record';
import { attemptEvents } from './conversion-attempts';
import { eventOf, kindsOf, releaseOf } from './conversion-funding';
import { DIRECTION } from './conversion-lock';
import {
	PAIR_HEIGHT,
	type IConversionHostCall,
	type IConversionRevertContext,
	type IPairOptions
} from './conversion-managers';
import { conversionEvents } from './conversion-signing';
import {
	candidateTx,
	closeOf,
	dispatcher,
	listedState,
	releasedPair,
	settleLong,
	spendWatch,
	watchOf,
	type IExitPair
} from './conversion-two-exits';

// ---------------------------------------------------------------------------
// Texts
// ---------------------------------------------------------------------------

/**
 * The texts of the revert, exact. The contract gives four
 * (`reverted`, `typeReverted`, `hostFailed`, v1.1 items 2 and 6 and
 * section 4; `notReleased` is the base's); the rest it leaves to the code
 * ("each with its own text named in the code commit"), and they are named
 * here once:
 * - `locked`: the SS writer's refusal of a conversion with a lock row on
 *   disk (`local`, `reconcile`, `conversion-confirmed`) or adopted by a
 *   record (section 1, Q4, v1.1 item 6);
 * - `exitRequested` and `closing`: the SS writer's refusals of an exit
 *   requested and of a simple close started (v1.1 item 4);
 * - `inBlock`: the hook's refusal of a candidate at a height above 0 on
 *   our chain view, in `finalObservedFunding`, in `finalDepthByChannel`
 *   or in the lock entry's sample (v1.1 item 4, Q4);
 * - `closed`: the hook's refusal of an observed close other than a
 *   mempool-only close of the parent (v1.1 item 4);
 * - `reason`: the attempt record's close (the canonical reason of section
 *   1's twin of `closeAdoptedConversionAttempt`);
 * - `confirmedLate`: the hold after a reverted candidate's spend of the
 *   parent is seen, as its report and as the refusal of updates (section 5
 *   "updates are refused with a new text", v1.1 item 8).
 */
export const REVERT_TEXTS = {
	reverted: 'Conversion exits were reverted',
	typeReverted: 'Asset conversion was reverted',
	hostFailed: 'Asset conversion host revert failed: ',
	notReleased: 'Conversion exits were not released',
	locked: 'Asset conversion cannot revert once its lock is on disk',
	exitRequested: 'Asset conversion cannot revert once an exit is requested',
	closing: 'Asset conversion cannot revert once a close started',
	inBlock: 'Asset conversion cannot revert a candidate seen in a block',
	closed: 'Asset conversion cannot revert a closed channel',
	reason: 'Asset conversion reverted',
	confirmedLate: 'Asset conversion funding confirmed after its revert'
} as const;

/** The base's texts these cases meet. */
export const REVERT_BASE_TEXTS = {
	invalidExits: 'Invalid conversion exits',
	releasedClose:
		'This channel cannot close while its asset conversion funding is released; cancel the conversion or wait for it to confirm',
	cannotDrop:
		'Asset conversion withdrawal could not be recorded: Released conversion exits cannot be dropped',
	restart: 'Asset conversion ended by a restart',
	inProgress: 'A conversion of this channel is in progress',
	releasedUpdate:
		'Peer updated a channel whose asset conversion funding is released'
} as const;

/** The three new rows of the `conversion` scope (section 1, v1.1 item 7). */
export const REVERT_KINDS = [
	'conversion-reverted',
	'conversion-revert-told',
	'conversion-reverted-confirmed'
] as const;

// ---------------------------------------------------------------------------
// The conflict, the hook and the writer
// ---------------------------------------------------------------------------

/** The conflict a revert records (section 1): its txid, the input it spends and its height. */
export interface IRevertConflict {
	txid: string;
	inputIndex: number;
	height: number;
}

/** A conflicting transaction's txid (display order); never a candidate's. */
export const CONFLICT_TXID = 'c0'.repeat(32);
/** The height the conflict reached 6 deep at, on our chain view. */
export const CONFLICT_HEIGHT = PAIR_HEIGHT + 7;

/** Side i's release: its input indices, from the `conversion-released` row. */
export function releaseInputs(
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1
): { local: number[]; peer: number[]; shared: number } {
	const f = releaseOf(x.p.stores[i], x.p.id) as unknown as {
		localInputs: number[];
		peerInputs: number[];
		sharedIndex: number;
	};
	return { local: f.localInputs, peer: f.peerInputs, shared: f.sharedIndex };
}

/**
 * The conflict on the candidate's one non-shared input on side i (section
 * 0: the fixtures' candidate spends the shared input and the giver's
 * coin), at `CONFLICT_HEIGHT`.
 */
export function conflictOf(
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1,
	options: Partial<IRevertConflict> = {}
): IRevertConflict {
	const inputs = releaseInputs(x, i);
	const index = [...inputs.local, ...inputs.peer][0];
	if (index === undefined) throw new Error('fixture: no non-shared input');
	return {
		txid: CONFLICT_TXID,
		inputIndex: index,
		height: CONFLICT_HEIGHT,
		...options
	};
}

type RevertHook = (id: string, conflict: IRevertConflict) => unknown;

/** The manager's private hook (section 8, v1.1 item 3), asserted present. */
export function revertHook(m: ChannelManager): RevertHook {
	const fn = (m as unknown as { revertConversion?: RevertHook })
		.revertConversion;
	expect(fn, 'not implemented: ChannelManager.revertConversion').to.be.a(
		'function'
	);
	return fn!.bind(m);
}

/** Side i reverts through the hook: 'ok' or 'throws: <message>'. */
export async function revertSide(
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1,
	conflict: IRevertConflict = conflictOf(x, i)
): Promise<string> {
	const hook = revertHook(x.p.managers[i]);
	try {
		await hook(x.p.id, conflict);
		return 'ok';
	} catch (e) {
		return 'throws: ' + (e instanceof Error ? e.message : String(e));
	}
}

/** Both sides revert, the giver first, asserted; the link runs between them. */
export async function revertBoth(x: IExitPair): Promise<void> {
	for (const i of [x.G, x.K]) {
		expect(await revertSide(x, i), 'side ' + i + ' reverts').to.equal('ok');
		await settleLong(x.p);
	}
}

/** A released pair of `kind` that both sides reverted. */
export async function revertedPair(
	s: Scratch,
	kind: 'plain' | 'asset',
	options: IPairOptions = {}
): Promise<IExitPair> {
	const x = await releasedPair(s, kind, options);
	await revertBoth(x);
	return x;
}

type RevertWriter = (
	id: string,
	digest: string,
	conflict: IRevertConflict
) => unknown;

/** The store's private writer through its branch readers (section 1, v1.1 item 3), asserted present. */
export function revertWriter(store: SqliteStorage): RevertWriter {
	const readers = finalBranchReaders(store) as unknown as
		| { revertFinalConversion?: RevertWriter }
		| undefined;
	expect(
		readers?.revertFinalConversion,
		'not implemented: IFinalBranchReaders.revertFinalConversion'
	).to.be.a('function');
	return readers!.revertFinalConversion!;
}

/** The released digest of side i (its `conversion-released` row). */
export const digestOf = (x: Pick<IExitPair, 'p'>, i: 0 | 1): string =>
	String(eventOf(x.p.stores[i], x.p.id, 'conversion-released')!.digest);

/** Side i's writer call, as 'ok' or 'throws: <message>'. */
export function writeRevert(
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1,
	conflict: IRevertConflict = conflictOf(x, i)
): string {
	const write = revertWriter(x.p.stores[i]);
	try {
		write(x.p.id, digestOf(x, i), conflict);
		return 'ok';
	} catch (e) {
		return 'throws: ' + (e instanceof Error ? e.message : String(e));
	}
}

// ---------------------------------------------------------------------------
// Readers
// ---------------------------------------------------------------------------

/** Side i's rows of one of the three new kinds, as written. */
export function revertRows(
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1,
	kind: (typeof REVERT_KINDS)[number] = 'conversion-reverted'
): Record<string, unknown>[] {
	return conversionEvents(x.p.stores[i], x.p.id)
		.filter((e) => e.kind === kind)
		.map((e) => ({ ...(e as unknown as Record<string, unknown>) }));
}

/** The `conversion-reverted` row side i should write for `conflict` (section 1, v1.1 item 7). */
export function expectedRevertRow(
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1,
	conflict: IRevertConflict = conflictOf(x, i)
): Record<string, unknown> {
	return {
		kind: 'conversion-reverted',
		digest: digestOf(x, i),
		conflictTxid: conflict.txid,
		inputIndex: conflict.inputIndex,
		height: conflict.height
	};
}

/** Side i's scope kinds, as conversion-funding's `kindsOf`. */
export const scopeKinds = (x: Pick<IExitPair, 'p'>, i: 0 | 1): string[] =>
	kindsOf(x.p, i);

/** Side i's last attempt row, and the scope's count. */
export function lastAttemptRow(
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1
): { count: number; kind?: string; reason?: string; attempt?: string } {
	const events = attemptEvents(x.p.stores[i], x.p.id) as unknown as {
		kind: string;
		reason?: string;
		attempt?: string;
	}[];
	const last = events.at(-1);
	return {
		count: events.length,
		...(last && { kind: last.kind }),
		...(last?.reason !== undefined && { reason: last.reason }),
		...(last?.attempt !== undefined && { attempt: last.attempt })
	};
}

/** The released attempt's id on side i (its release's `attempt`). */
export const releasedAttemptOf = (x: Pick<IExitPair, 'p'>, i: 0 | 1): string =>
	String((releaseOf(x.p.stores[i], x.p.id) as { attempt?: string }).attempt);

/** Side i's strict reads of the scope still go: 'ok' or 'throws: <message>'. */
export function scopeReads(x: Pick<IExitPair, 'p'>, i: 0 | 1): string {
	try {
		x.p.stores[i].releasedFinalConversions(x.p.id);
		x.p.stores[i].loadFinalSpliceWalletOutpoints();
		return 'ok';
	} catch (e) {
		return 'throws: ' + (e instanceof Error ? e.message : String(e));
	}
}

// ---------------------------------------------------------------------------
// The host's member 14 (section 4, v1.1 item 15)
// ---------------------------------------------------------------------------

/** Side i's revertConversionFunding calls. */
export const revertCallsOf = (
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1
): IConversionHostCall[] => x.p.hosts[i].calls('revertConversionFunding');

/**
 * A member 14 call's context, its attempt as hex. With `withCause` (#2151
 * Step 6c2, H2) it carries `cause` too; without it the fields are 6a's, so
 * the 6a, 6b and 6c1 pins read the same before and after `cause` exists.
 */
export function revertCtxOf(
	call: IConversionHostCall,
	withCause = false
): Record<string, unknown> {
	const ctx = call.args[0] as IConversionRevertContext;
	return {
		...(withCause && { cause: ctx.cause }),
		channelId: ctx.channelId,
		peer: ctx.peer,
		attempt: Buffer.isBuffer(ctx.attempt)
			? ctx.attempt.toString('hex')
			: ctx.attempt,
		direction: ctx.direction,
		finalDigest: ctx.finalDigest,
		fundingTxid: ctx.fundingTxid,
		fundingOutputIndex: ctx.fundingOutputIndex,
		conflictTxid: ctx.conflictTxid,
		conflictHeight: ctx.conflictHeight,
		inputIndex: ctx.inputIndex,
		localInput: ctx.localInput
	};
}

/** The context member 14 should carry on side i for `conflict` (v1.1 item 15). */
export function expectedRevertCtx(
	x: IExitPair,
	i: 0 | 1,
	conflict: IRevertConflict = conflictOf(x, i)
): Record<string, unknown> {
	return {
		channelId: x.p.id,
		peer: x.p.nodeIds[(1 - i) as 0 | 1],
		attempt: releasedAttemptOf(x, i),
		direction: DIRECTION[x.kind],
		finalDigest: digestOf(x, i),
		fundingTxid: x.cand,
		fundingOutputIndex: x.candIndex,
		conflictTxid: conflict.txid,
		conflictHeight: conflict.height,
		inputIndex: conflict.inputIndex,
		localInput: releaseInputs(x, i).local.includes(conflict.inputIndex)
	};
}

/**
 * Side i's private `conversionRefusal(id)` (#2151 Step 5b, v1.1 item 7):
 * the text a local start of the channel gets from its hold, or undefined.
 */
export function holdRefusal(
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1
): string | undefined {
	return (
		x.p.managers[i] as unknown as {
			conversionRefusal(id: string): string | undefined;
		}
	).conversionRefusal(x.p.id);
}

// ---------------------------------------------------------------------------
// The chain: the reverted candidate and commitments on it
// ---------------------------------------------------------------------------

/** The manager's `observeConversionSpend` (the chain watcher's successor test), its answer or 'throws: ...'. */
export function conversionSpend(
	x: IExitPair,
	i: 0 | 1,
	tx: bitcoin.Transaction,
	height: number
): string {
	try {
		return String(x.p.managers[i].observeConversionSpend(x.p.id, tx, height));
	} catch (e) {
		return 'throws: ' + (e instanceof Error ? e.message : String(e));
	}
}

/** One claim, by the fields the cases compare. */
export interface IClaimView {
	out: number;
	delay: number;
	tx: boolean;
	asset: boolean;
}
export function claimView(c: IFinalOutputClaim): IClaimView {
	return {
		out: c.outputIndex,
		delay: c.relativeDelay ?? 0,
		tx: !!c.tx,
		asset: assetReporting(c)
	};
}

/**
 * Side `at`'s claims of `commit`, a commitment spending the candidate's
 * funding, through a chain watcher on the candidate's output with its
 * wallet's claim dispatcher (the probe's set-up), and what the manager
 * recorded: the claimed output indices sorted, the commitment's value
 * outputs, the close and the listing.
 */
export async function claimsOnCandidate(
	x: IExitPair,
	at: 0 | 1,
	commit: bitcoin.Transaction,
	height = PAIR_HEIGHT + 20
): Promise<{
	handled: string[];
	claims: IClaimView[];
	claimed: number[];
	values: number[];
	close?: { txid: string; state: unknown };
	listed: unknown;
}> {
	const cand = candidateTx(x);
	const depth = x.p.stores[at].loadFinalOpening(x.p.id)!.minimumDepth;
	const w = await spendWatch(
		x.p.managers[at],
		x.p.channelId,
		watchOf(cand, x.candIndex, depth),
		[cand, commit],
		[
			{ txid: cand.getId(), height },
			{ txid: commit.getId(), height: height + 1 }
		],
		height + 3,
		dispatcher(x.p.stores[at], x.p.roots[at])
	);
	try {
		const claims = w.built.flatMap((b) => b.claims).map(claimView);
		const close = closeOf(x.p.managers[at], x.p.id);
		return {
			handled: w.handled,
			claims,
			claimed: [...new Set(claims.map((c) => c.out))].sort(
				(a, b): number => a - b
			),
			values: valueOutputs(commit),
			...(close && { close: { txid: close.txid, state: close.state } }),
			listed: listedState(x, at)
		};
	} finally {
		w.stop();
	}
}
