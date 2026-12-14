/**
 * #2151 Step 6c2: the shared set-up of the tests of a dropped candidate's
 * rebroadcast, a released conversion's end at its parent's close, and the
 * stuck case after an adoption (contract sections 1 to 3, as amended by
 * v1.1, v1.2 and v1.3).
 *
 * Every new source member is reached through a narrow cast, so on the base
 * a case fails at the step that names the member ("not implemented: ..."),
 * not at load. Names the contract leaves open are assumed here, in one
 * place:
 * - the branch readers gain `recordConversionParentClosed(id, digest, {
 *   txid, height })` (section 2.2), false for an identical repeat;
 *   `closeParentClosedConversionAttempt(id, sequence)`;
 *   `endedConversions(id)` (section 2.4); `reconciledConversion(id)`
 *   (section 3.1); `recordConversionStuck(id, digest, { txid, inputIndex,
 *   height })` (section 3.2), false when a stuck row is on disk;
 *   `conversionRebroadcastState(id, digest)`, `{ cancelled, conflict,
 *   adopted }` (v1.1 item 6); `conversionExitOrClosing(id)` (v1.1 item 1);
 *   and `candidateOwnRevocation(id, height)`, `'revoked' | 'unrevoked' |
 *   'unread'` (v1.1 item 12), which reads through the store's private
 *   `candidateOwnRevoked(id, height, unread)`, so a stub of that read
 *   answering `unread` is a read that throws for the offer and the report
 *   alike;
 * - the parser's state gains `parentClosed: { closeTxid, height }` and
 *   `stuck: { conflictTxid, inputIndex, height }`;
 * - the handle's `verdict` takes `current` as a sixth argument (v1.3 item
 *   1), and the manager's private `_tipSeq` counts its blocks.
 * The texts are the contract's (section 5 as amended), as literals.
 */
import { expect } from 'chai';
import * as bitcoin from 'bitcoinjs-lib';
import type { ChannelManager } from '../../../src/lightning/channel/channel-manager';
import type { IFinalOutputClaim } from '../../../src/lightning/chain/final-output-claims';
import { finalBranchReaders } from '../../../src/lightning/storage/final-branch-readers';
import type { SqliteStorage } from '../../../src/lightning/storage/sqlite-storage';
import type { Scratch } from './channel-type-pairs';
import { valueOutputs } from './channel-type-record';
import {
	PAIR_HEIGHT,
	type IConversionPair,
	type IPairOptions
} from './conversion-managers';
import { eventOf } from './conversion-funding';
import { conversionEvents } from './conversion-signing';
import {
	adoptBoth,
	lockRunOf,
	lockSide,
	remine,
	type ILockRun
} from './conversion-lock';
import {
	conflictLockRun,
	conflictTx,
	handleOf,
	inputsOf,
	twoCoins,
	type IConflictPair
} from './conversion-conflict';
import {
	cancelFor,
	cancelPair,
	cancelPortOf,
	cancelled,
	coinInput,
	contextInputs,
	hostAnswers,
	hostCoin,
	reservedOutpoints,
	sleep,
	type ICancelPair,
	type ICancelPairOptions
} from './conversion-cancel';
import type { IConversionCancelSigned } from './conversion-managers';
import {
	claimView,
	revertCallsOf,
	revertCtxOf,
	type IClaimView
} from './conversion-revert';
import {
	closeOf,
	dispatcher,
	dropCandidate,
	exitOn,
	report,
	listedState,
	parentOutpoint,
	parentTx,
	settleLong,
	spendWatch,
	spent,
	watchOf,
	type IExitPair
} from './conversion-two-exits';

// ---------------------------------------------------------------------------
// Texts (section 5, v1.1 items 11 and 12, v1.2 item 1)
// ---------------------------------------------------------------------------

/** The new texts, exact. */
export const STUCK_TEXTS = {
	/** The report at the parent-close row (section 2.5). */
	parentClosed: 'Asset conversion ended by a close of its parent',
	/** The writers' refusal after the row (section 2.2, v1.1 item 7). */
	ended: 'Conversion exits ended by a close of their parent',
	/** The parent-close writer on an adopted digest (section 2.2). */
	parentAdopted: 'An adopted conversion does not end by a parent close',
	/** The stuck writer on a digest that is not adopted and reconciled (section 3.2). */
	notStuck:
		'Asset conversion funding did not leave the chain after its adoption',
	/** The attempt record twin's refusal (section 2.2). */
	notParentClosed:
		'Asset conversion attempt record is not the parent-closed one',
	/** The attempt record's canonical reason (section 2.2). */
	reason: 'Asset conversion ended by a parent close',
	/** The stuck reports (section 3.6, v1.1 item 12). */
	stuck:
		"Asset conversion funding was double-spent after its adoption; this side's parent exit is open",
	stuckRevoked:
		"Asset conversion funding was double-spent after its adoption; this side's parent commitment is revoked, so its parent exit stays closed",
	stuckUnread:
		"Asset conversion funding was double-spent after its adoption; this side's revocation state cannot be read, so its parent exit stays closed",
	/** The receiver's check across a header, after `chainFailed` (v1.2 item 1). */
	tipMoved: 'the chain tip moved during the check'
} as const;

/** The texts the cases meet from earlier steps, unchanged. */
export const STUCK_BASE_TEXTS = {
	invalidExits: 'Invalid conversion exits',
	reverted: 'Conversion exits were reverted',
	notReverted: 'Conversion exits were not reverted',
	notReleased: 'Conversion exits were not released',
	hostFailed: 'Asset conversion host revert failed: ',
	chainFailed: 'Asset conversion conflict check failed: ',
	noReleased: 'This channel has no released asset conversion to cancel',
	lockOnDisk: 'Asset conversion cannot be cancelled once its lock is on disk',
	noInput:
		'This side added no input to the conversion, so only the peer can cancel it',
	exitMismatch: 'Requested exit does not match a current funding commitment',
	revocationRefused:
		'Current force-close path does not yet select every secured asset exit',
	reverted6b: 'Asset conversion reverted: its funding was spent elsewhere',
	conflicted:
		'Asset conversion funding was spent elsewhere; asking the peer to revert',
	unknown: 'Asset conversion candidate is not released here',
	lookupFailed: 'Asset conversion candidate lookup failed: ',
	switchFailed: 'Asset conversion exit switch failed: '
} as const;

/** The depth a parent close ends a conversion at (SPLICE_CONFLICT_DEPTH). */
export const PARENT_CLOSE_DEPTH = 6;

// ---------------------------------------------------------------------------
// The new branch readers, by narrow casts
// ---------------------------------------------------------------------------

function readerMember<T>(store: SqliteStorage, name: string): T {
	const readers = finalBranchReaders(store) as unknown as
		| Record<string, unknown>
		| undefined;
	const fn = readers?.[name];
	if (typeof fn !== 'function')
		throw new Error('not implemented: IFinalBranchReaders.' + name);
	return fn as T;
}

const outcome = (run: () => unknown): string => {
	try {
		return 'ok: ' + String(run());
	} catch (e) {
		return 'throws: ' + (e instanceof Error ? e.message : String(e));
	}
};

/** The released digest of side i, or its retained one when it never released. */
export function digestAt(x: Pick<IExitPair, 'p'>, i: 0 | 1): string {
	const released = eventOf(x.p.stores[i], x.p.id, 'conversion-released');
	const retained = eventOf(x.p.stores[i], x.p.id, 'conversion-exits');
	return String((released ?? retained)!.digest);
}

/** The close a parent-close row records. */
export interface IParentClose {
	txid: string;
	height: number;
}

/** Side i's `recordConversionParentClosed`: 'ok: true|false' or 'throws: <message>'. */
export function writeParentClosed(
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1,
	close: IParentClose,
	digest = digestAt(x, i)
): string {
	const write = readerMember<
		(id: string, digest: string, close: IParentClose) => boolean
	>(x.p.stores[i], 'recordConversionParentClosed');
	return outcome((): boolean => write(x.p.id, digest, close));
}

/** The conflict a stuck row records. */
export interface IStuckConflict {
	txid: string;
	inputIndex: number;
	height: number;
}

/** Side i's `recordConversionStuck`: 'ok: true|false' or 'throws: <message>'. */
export function writeStuck(
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1,
	conflict: IStuckConflict,
	digest = digestAt(x, i)
): string {
	const write = readerMember<
		(id: string, digest: string, conflict: IStuckConflict) => boolean
	>(x.p.stores[i], 'recordConversionStuck');
	return outcome((): boolean => write(x.p.id, digest, conflict));
}

/** Side i's `closeParentClosedConversionAttempt`: 'ok: undefined' or 'throws: <message>'. */
export function closeParentClosedAttempt(
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1,
	sequence: number
): string {
	const close = readerMember<(id: string, sequence: number) => void>(
		x.p.stores[i],
		'closeParentClosedConversionAttempt'
	);
	return outcome((): void => close(x.p.id, sequence));
}

/** One ended conversion, as `endedConversions` answers it (section 2.4). */
export interface IEndedView {
	digest: string;
	candidate: string;
	cause: string;
	conflict: { txid: string; inputIndex: number; height: number };
	localInput: boolean;
	told: boolean;
}

/** Side i's `endedConversions`, the fields the cases compare. */
export function endedOf(x: Pick<IExitPair, 'p'>, i: 0 | 1): IEndedView[] {
	const read = readerMember<(id: string) => IEndedView[]>(
		x.p.stores[i],
		'endedConversions'
	);
	return read(x.p.id).map(
		(e): IEndedView => ({
			digest: e.digest,
			candidate: e.candidate,
			cause: e.cause,
			conflict: { ...e.conflict },
			localInput: e.localInput,
			told: e.told
		})
	);
}

/** Side i's `reconciledConversion`: its candidate and stuck row, or undefined. */
export function reconciledOf(
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1
): { candidate: string; stuck?: unknown } | undefined {
	const read = readerMember<
		(id: string) => { candidate: string; stuck?: unknown } | undefined
	>(x.p.stores[i], 'reconciledConversion');
	const r = read(x.p.id);
	return r
		? {
				candidate: r.candidate,
				...(r.stuck !== undefined && { stuck: r.stuck })
		  }
		: undefined;
}

/** The FBR member the rebroadcast reads strictly (v1.1 item 6), named for its stub. */
export const REBROADCAST_STATE = 'conversionRebroadcastState';

/** The store's own method behind an FBR member, asserted present (the stubs go there). */
export function storeMember(store: SqliteStorage, name: string): void {
	readerMember(store, name);
	if (typeof (store as unknown as Record<string, unknown>)[name] !== 'function')
		throw new Error('not implemented: SqliteStorage.' + name);
}

// ---------------------------------------------------------------------------
// Rows, reports, host calls
// ---------------------------------------------------------------------------

/** Side i's rows of `kind`, as written. */
export const rowsOf = (
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1,
	kind: string
): Record<string, unknown>[] =>
	conversionEvents(x.p.stores[i], x.p.id)
		.filter((e): boolean => e.kind === kind)
		.map(
			(e): Record<string, unknown> => ({
				...(e as unknown as Record<string, unknown>)
			})
		);

/** Side i's `conversion-parent-closed` rows. */
export const parentClosedRows = (
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1
): Record<string, unknown>[] => rowsOf(x, i, 'conversion-parent-closed');

/** Side i's `conversion-stuck` rows. */
export const stuckRows = (
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1
): Record<string, unknown>[] => rowsOf(x, i, 'conversion-stuck');

/** Side i's member 14 contexts with their cause (H2). */
export const revertContexts = (
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1
): Record<string, unknown>[] =>
	revertCallsOf(x, i).map((c): Record<string, unknown> => revertCtxOf(c, true));

/** How many of side i's reserved outpoints the wallet holds. */
export function reservedHeld(x: IExitPair, i: 0 | 1): number {
	const held = x.p.stores[i].loadFinalSpliceWalletOutpoints();
	return reservedOutpoints(x, i).filter((o): boolean => held.has(o)).length;
}

/** Whether the wallet holds `outpoint` (`<txid>:<vout>`) on side i. */
export const holds = (x: IExitPair, i: 0 | 1, outpoint: string): boolean =>
	x.p.stores[i].loadFinalSpliceWalletOutpoints().has(outpoint);

/** The released entry of side i's transport, its timer and flags, or undefined. */
export function entryOf(
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1
): { timer: boolean; unanswered: boolean } | undefined {
	const e = (
		x.p.managers[i] as unknown as {
			assetConversion?: {
				released: Map<string, { timer?: unknown; unanswered?: boolean }>;
			};
		}
	).assetConversion?.released.get(x.p.id);
	return e ? { timer: !!e.timer, unanswered: !!e.unanswered } : undefined;
}

/** Side i's manager tip sequence (v1.3 item 1), or a throw naming it. */
export function tipSeqOf(m: ChannelManager): number {
	const v = (m as unknown as { _tipSeq?: number })._tipSeq;
	if (typeof v !== 'number')
		throw new Error('not implemented: ChannelManager._tipSeq');
	return v;
}

// ---------------------------------------------------------------------------
// The chain, as the watcher reports it (P7 and P9 driven by hand)
// ---------------------------------------------------------------------------

/**
 * The watcher's absent report of side i's candidate at `tip` (CW:2808-2826,
 * P7): the manager's block first, as the watcher's header does, then the
 * conversion case with no height, then (unless `report` is false) the
 * funding report with none. `txid` and `fresh` default to the candidate
 * and a live check.
 */
export async function absentOn(
	x: IExitPair,
	i: 0 | 1,
	tip: number,
	options: {
		txid?: string;
		fresh?: () => boolean;
		report?: boolean;
		block?: boolean;
	} = {}
): Promise<void> {
	const m = x.p.managers[i];
	const txid = options.txid ?? x.cand;
	if (options.block !== false) m.handleNewBlock(tip);
	await m.observeConversionFunding(
		x.p.id,
		txid,
		undefined,
		// An inclusion lookup, never called with no height, so the lock
		// reports no missing lookup.
		(): Promise<never> =>
			Promise.reject(new Error('fixture: no inclusion at no height')),
		options.fresh ?? ((): boolean => true),
		tip
	);
	if (options.report !== false)
		m.observeFinalFunding(x.p.id, txid, undefined, false);
	await settleLong(x.p);
}

/**
 * A close of the parent reported to `sides` at `height`, each side's tip at
 * `tip`, as the watcher's per-block spend scan does (CW:2901-2902, CW:3572;
 * P9). `height` 0 is the mempool.
 */
export async function closeAt(
	x: IExitPair,
	sides: readonly (0 | 1)[],
	close: bitcoin.Transaction,
	height: number,
	tip: number
): Promise<void> {
	for (const i of sides) {
		x.p.managers[i].handleNewBlock(tip);
		spent(x, i, close, height, parentOutpoint(x));
	}
	await settleLong(x.p);
}

/**
 * P9's ladder: the close confirmed at `height`, reported on both sides at
 * each depth of `depths` (the tip `height + depth - 1`).
 */
export async function closeLadder(
	x: IExitPair,
	close: bitcoin.Transaction,
	height: number,
	depths: readonly number[],
	sides: readonly (0 | 1)[] = [x.G, x.K]
): Promise<void> {
	for (const d of depths)
		await closeAt(x, sides, close, height, height + d - 1);
}

/** Side `holder`'s parent commitment at N, from its retained exits (P10). */
export function parentCommitmentOf(
	x: Pick<IExitPair, 'p'>,
	holder: 0 | 1
): bitcoin.Transaction {
	const ev = eventOf(
		x.p.stores[holder],
		x.p.id,
		'conversion-exits'
	) as unknown as {
		parent: { localCommitment: string };
	};
	return bitcoin.Transaction.fromHex(ev.parent.localCommitment);
}

/** Side `holder`'s candidate commitment at N + 1, from its retained exits. */
export function candidateCommitmentOf(
	x: Pick<IExitPair, 'p'>,
	holder: 0 | 1
): bitcoin.Transaction {
	const ev = eventOf(
		x.p.stores[holder],
		x.p.id,
		'conversion-exits'
	) as unknown as {
		candidate: { localCommitment: string };
	};
	return bitcoin.Transaction.fromHex(ev.candidate.localCommitment);
}

/** The display txid of the funding `raw`'s first input spends. */
export const fundingOf = (raw: Buffer | bitcoin.Transaction): string =>
	Buffer.from(
		(Buffer.isBuffer(raw) ? bitcoin.Transaction.fromBuffer(raw) : raw).ins[0]
			.hash
	)
		.reverse()
		.toString('hex');

// ---------------------------------------------------------------------------
// P9's world: a parent close of a released conversion
// ---------------------------------------------------------------------------

/** P9's two modes: the giver's reply timer at 1 h with the taker's cancel recorded, or the giver unanswered with its lookup failing. */
export type P9Mode = 'timer' | 'lookup';

export interface IP9World {
	x: ICancelPair;
	mode: P9Mode;
	/** The taker's recorded cancel (timer mode), else ''. */
	cancelTxid: string;
	/** The host coin the taker's cancel added (timer mode with `added`). */
	coin?: bitcoin.Transaction;
	/** The taker's parent commitment at N: the close. */
	close: bitcoin.Transaction;
	/** The mempool block and the close's block. */
	H0: number;
	H: number;
}

/**
 * P9's world: the two-coin layout, the taker's tx_signatures held (the
 * giver released and unfunded), so each side holds one reserved coin. In
 * timer mode the taker's operator cancel is recorded (with `added`, one
 * adding a host coin, 6c1's K10 recipe); in lookup mode the giver is
 * unanswered and its `find` throws.
 */
export async function p9World(
	s: Scratch,
	kind: 'plain' | 'asset',
	mode: P9Mode = 'timer',
	added = false
): Promise<IP9World> {
	const x = await cancelPair(
		s,
		kind,
		{},
		{
			shape: 'taker-held',
			prepare: twoCoins,
			giverReplyMs: mode === 'timer' ? 3_600_000 : 30,
			holdFinds: mode === 'lookup'
		}
	);
	let cancelTxid = '';
	let coin: bitcoin.Transaction | undefined;
	if (mode === 'timer') {
		if (added) {
			const c = hostCoin('6c2 p9 ' + kind, 50_000n);
			coin = c;
			cancelPortOf(x, x.K).offer(c);
			hostAnswers(
				x,
				x.K,
				(ctx): IConversionCancelSigned =>
					cancelFor(ctx, [...contextInputs(ctx), coinInput(c)])
			);
		}
		cancelTxid = (await cancelled(x, x.K)).cancelTxid;
	} else {
		const port = cancelPortOf(x, x.G);
		port.findAnswer = (): Promise<Buffer | null> =>
			Promise.reject(new Error('fixture: lookup down'));
		port.open();
		await sleep(80);
		await settleLong(x.p);
	}
	const close = bitcoin.Transaction.fromBuffer(exitOn(x, x.K, x.parent));
	return {
		x,
		mode,
		cancelTxid,
		...(coin && { coin }),
		close,
		H0: PAIR_HEIGHT + 7,
		H: PAIR_HEIGHT + 8
	};
}

/** P9's mempool step: each side's block H0, the candidate absent, the close in the mempool. */
export async function p9Mempool(w: IP9World): Promise<void> {
	const { x } = w;
	for (const i of [x.G, x.K]) {
		x.p.managers[i].handleNewBlock(w.H0);
		report(x, i, x.cand, undefined);
		spent(x, i, w.close, 0, parentOutpoint(x));
	}
	await settleLong(x.p);
}

/** P9's step at `depth`: each side's block H + depth - 1, the close reported at H. */
export async function p9Depth(
	w: IP9World,
	depth: number,
	sides: readonly (0 | 1)[] = [w.x.G, w.x.K]
): Promise<void> {
	await closeAt(w.x, sides, w.close, w.H, w.H + depth - 1);
}

// ---------------------------------------------------------------------------
// The handle's verdict with `current` (v1.3 item 1)
// ---------------------------------------------------------------------------

type VerdictWithCurrent = (
	id: string,
	candidate: string,
	conflictTxid: string,
	inputIndex: number,
	height: number,
	current?: boolean
) => void;

/** Side i's handle, its verdict with the sixth argument. */
export function verdictWith(
	x: Pick<IConflictPair, 'handles' | 'attachError'>,
	i: 0 | 1
): VerdictWithCurrent {
	const h = handleOf(x, i) as unknown as { verdict: VerdictWithCurrent };
	return h.verdict.bind(h);
}

// ---------------------------------------------------------------------------
// The stuck state (P8) and probe E's world
// ---------------------------------------------------------------------------

export type IStuckRun = ILockRun &
	Pick<IConflictPair, 'ports' | 'handles' | 'attachError'>;

/**
 * P8's state: a lock run with a fake chain port per side, both adopted with
 * `conversion-confirmed`, then the candidate's block re-mined and both
 * reconciled. `pay` makes one payment in the new type before the re-mine
 * (probe D1, v1.1 item 8). The reconciling observation is not followed by
 * the funding report at a height P8's `lockSide` adds: v1.1 item 15 drops
 * the input watches at such a report, and the stuck state is one whose
 * candidate left the chain.
 */
export async function stuckRun(
	s: Scratch,
	kind: 'plain' | 'asset',
	options: IPairOptions = {},
	pay?: (r: IStuckRun) => Promise<void>
): Promise<IStuckRun> {
	const r = await conflictLockRun(s, kind, options);
	await adoptBoth(r);
	if (pay) await pay(r);
	remine(r);
	for (const i of [0, 1] as const)
		expect(
			await lockSide(r, i, { report: false }),
			'fixture: side ' + i + ' reconciles'
		).to.equal('ok');
	return r;
}

/** Side i's final transport failure hook (4c2's C2): the default force close's third site. */
export function failHook(
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1,
	reason: string
): void {
	(
		x.p.managers[i] as unknown as {
			finalTransport: { fail(peer: string, id: Buffer, reason: string): void };
		}
	).finalTransport.fail(x.p.nodeIds[1 - i], x.p.channelId, reason);
}

/** The stuck conflict: a real double-spend of the candidate's input `index` (default the giver's coin). */
export function stuckConflict(
	r: Pick<IExitPair, 'p'>,
	index = inputsOf(r, 0)[0]
): { tx: bitcoin.Transaction; index: number; height: number } {
	return { tx: conflictTx(r, [index]), index, height: PAIR_HEIGHT + 3 };
}

/** Side i's watcher reports the stuck conflict 6 deep through its handle (P8). */
export function stuckVerdict(
	r: IStuckRun | (ICancelPair & ILockRun),
	i: 0 | 1,
	conflict = stuckConflict(r),
	candidate = r.cand
): void {
	handleOf(r, i).verdict(
		r.p.id,
		candidate,
		conflict.tx.getId(),
		conflict.index,
		conflict.height
	);
}

/** Both hosts' confirmation throws (probe E). */
export function confirmDown(p: IConversionPair): void {
	for (const h of p.hosts)
		h.lockConfirm = (): never => {
			throw new Error('probe: confirm down');
		};
}

export type IEWorld = ICancelPair & ILockRun;

/**
 * Probe E's world with v1.2 item 2's two-coin recipe: the two-coin layout,
 * both hosts' confirmation throwing and both locks, absences at three
 * rising tips, then `dropCandidate` on each side (the watcher's absent
 * report and LN's depth-lost listener). Only the taker adopts, with no
 * `conversion-confirmed`; the giver keeps its `local`. `before` runs on the
 * released pair before the locks (S15-E's cancel), `locked` after them and
 * before the absences that reconcile.
 */
export async function eWorld(
	s: Scratch,
	kind: 'plain' | 'asset',
	how: ICancelPairOptions = {},
	before?: (x: ICancelPair) => Promise<void>,
	locked?: (x: ICancelPair) => void
): Promise<IEWorld> {
	const x = await cancelPair(s, kind, {}, { prepare: twoCoins, ...how });
	if (before) await before(x);
	const r = await lockRunOf(x.p);
	confirmDown(r.p);
	for (const i of [r.G, r.K])
		expect(await lockSide(r, i), 'fixture: side ' + i + ' locks').to.equal(
			'ok'
		);
	await settleLong(r.p);
	locked?.(x);
	const tip = r.chain.tipHeight;
	for (const t of [tip + 1, tip + 2, tip + 3])
		for (const i of [0, 1] as const)
			expect(
				await lockSide(r, i, { height: undefined, tip: t }),
				'fixture: side ' + i + ' absent at ' + t
			).to.equal('ok');
	for (const i of [0, 1] as const) dropCandidate(r, i);
	await settleLong(r.p);
	return { ...x, ...r };
}

// ---------------------------------------------------------------------------
// The claims of a parent commitment (P10, beside claimsOnCandidate)
// ---------------------------------------------------------------------------

/**
 * Side `at`'s claims of `commit`, a commitment on the parent's funding,
 * through a chain watcher on the parent's output with its wallet's claim
 * dispatcher (P10's set-up).
 */
export async function claimsOnParent(
	r: IExitPair,
	at: 0 | 1,
	commit: bitcoin.Transaction,
	height = PAIR_HEIGHT + 30
): Promise<{
	handled: string[];
	claims: IClaimView[];
	values: number[];
	close?: { spendsCommit: boolean; state: unknown };
	listed: unknown;
}> {
	const parent = parentTx(r, r.G);
	const depth = r.p.stores[r.G].loadFinalOpening(r.p.id)!.minimumDepth;
	const w = await spendWatch(
		r.p.managers[at],
		r.p.channelId,
		watchOf(parent, r.parentIndex, depth),
		[parent, commit],
		[
			{ txid: parent.getId(), height: PAIR_HEIGHT - 10 },
			{ txid: commit.getId(), height }
		],
		height + 3,
		dispatcher(r.p.stores[at], r.p.roots[at])
	);
	try {
		const close = closeOf(r.p.managers[at], r.p.id);
		return {
			handled: w.handled.map((t): string =>
				t === commit.getId() ? 'commit' : t
			),
			claims: w.built
				.flatMap((b): IFinalOutputClaim[] => b.claims)
				.map(claimView),
			values: valueOutputs(commit),
			...(close && {
				close: {
					spendsCommit: close.txid === commit.getId(),
					state: close.state
				}
			}),
			listed: listedState(r, at)
		};
	} finally {
		w.stop();
	}
}

export { PAIR_HEIGHT, settleLong };
