/**
 * #2151 Step 5a: the shared set-up of the lock and adoption tests. A
 * released pair (conversion-two-exits' `releasedPair`) with regtest headers
 * that place the candidate at `height`, deep enough for the terms'
 * `lockDepth`, and the readers the cases compare: the scope's lock events,
 * the `channel-type` records, the attempt record, the host's two new calls
 * and the splice_locked each side sent.
 *
 * Every new source member is reached through a cast or `method`, so on the
 * base a case fails at the assertion that names the member, not at load.
 * Names the contract leaves open are assumed here, in one place:
 * - the manager's `observeConversionFunding(id, txid, height, prove, fresh)`
 *   and `hasConversionLock(id, txid)` (2.3);
 * - the store's `conversionTypeInput(id, digest)`, `checkFinalChannelType(id,
 *   input, root)`, `recordFinalConversionLock(id, digest, event,
 *   blockHeight?)`, `closeAdoptedConversionAttempt(id, sequence)` and
 *   `recordFinalConversionConfirmed(id, digest, txid, blockHash)` (sections
 *   2.2, 3, 4.2, 4.3 and v2.1 item 4);
 * - the lock events are `conversion-lock` rows of the `conversion` scope,
 *   with the ASL event in `event` (2.2), and the confirmation is a
 *   `conversion-confirmed` row (4.3);
 * - reports reach the manager's contained 'error' events, which the pair
 *   collects in `p.errors`.
 */
import { createHash } from 'crypto';
import { Transaction } from 'bitcoinjs-lib';
import { expect } from 'chai';
import type { BIP32Interface } from 'bip32';
import { CONVERSION_LOCK_TEXTS } from '../../../src/lightning/channel/asset-conversion-lock';
import type { ChannelManager } from '../../../src/lightning/channel/channel-manager';
import { decodeChannelReestablishMessage } from '../../../src/lightning/message/channel-reestablish';
import { encodeSpliceLockedMessage } from '../../../src/lightning/message/splice';
import { ChannelState } from '../../../src/lightning/channel/types';
import { finalBranchReaders } from '../../../src/lightning/storage/final-branch-readers';
import {
	SqliteStorage as SqliteStorageClass,
	type SqliteStorage
} from '../../../src/lightning/storage/sqlite-storage';
import type { IAssetSpliceAnchor } from '../../../src/lightning/channel/asset-splice-lock';
import { assetSpliceUpdateHead } from '../../../src/lightning/storage/asset-update-history';
import {
	assetTypePair,
	plainTypePair,
	type Scratch
} from './channel-type-pairs';
import {
	deviceAuthority,
	openingParent,
	typed,
	type IChannelTypeRecord
} from './channel-type-record';
import { attemptEvents, conversionQuiet } from './conversion-attempts';
import {
	eventOf,
	fundingPair,
	kindsOf,
	MessageType,
	releaseOf,
	startFunding,
	warningsFrom,
	type IFundingRun
} from './conversion-funding';
import {
	abandoned,
	PAIR_HEIGHT,
	STUB_COIN,
	type ConversionHostCallName,
	type IConversionFundingContext,
	type IConversionHostCall,
	type IPairOptions
} from './conversion-managers';
import { plainUpdates, plainWire } from './final-plain-wire';
import { method } from './conversion-modules';
import { conversionEvents } from './conversion-signing';
import {
	branchesOf,
	exitBroadcasts,
	HeaderChain,
	releasedPair,
	settleLong,
	watchedAsset,
	type IExitPair
} from './conversion-two-exits';
import {
	BEIGNET_CUSTOM_MESSAGE_TYPE,
	decodeCustomMessage
} from '../../../src/lightning/message/custom';
import type { IConversionPair, IWireMessage } from './conversion-managers';
import { giverSide } from './conversion-funding';

// ---------------------------------------------------------------------------
// Texts (section 10 and v2.1)
// ---------------------------------------------------------------------------

/** The new texts of section 10 and amendment v2.1, exact. */
export const LOCK_TEXTS = {
	differs: 'Verified chain transaction differs from asset conversion funding',
	verifyFailed: 'Asset conversion host verify failed: ',
	noInclusion: 'Asset conversion lock needs a chain inclusion lookup',
	adoptionRefused: 'Asset conversion adoption was refused: ',
	needsRecords: 'Asset conversion adoption needs its released records',
	notAdoptedAttempt: 'Asset conversion attempt record is not the adopted one',
	adoptedReason: 'Asset conversion adopted',
	confirmFailed: 'Asset conversion host confirm failed: ',
	notAdopted: 'Asset conversion is not adopted',
	leftChain: 'Asset conversion funding left the chain after adoption',
	alreadyAdopted: 'Asset conversion is already adopted',
	historyChanged: 'Asset conversion lock history changed',
	invalidJournal: 'Invalid asset conversion lock journal',
	copies: "This engine cannot read its conversion wallet's records",
	attemptOpen: 'Asset conversion attempt record is still open'
} as const;

/** The base's texts these cases meet. */
export const LOCK_BASE_TEXTS = {
	invalidRecord: 'Invalid channel type record',
	invalidExits: 'Invalid conversion exits',
	inProgress: 'A conversion of this channel is in progress',
	releasedUpdate:
		'Peer updated a channel whose asset conversion funding is released',
	unknownLocked: 'Peer named an unknown locked funding transaction'
} as const;

export const PAIRS = ['plain', 'asset'] as const;
export type PairKind = (typeof PAIRS)[number];
/** The conversion each pair runs: the plain parent to an asset, the asset parent to bitcoin. */
export const DIRECTION = { plain: 'to-asset', asset: 'to-bitcoin' } as const;
/** The record type each pair adopts. */
export const NEW_TYPE = { plain: 'asset', asset: 'plain' } as const;

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

export interface ILockRun extends IExitPair {
	chain: HeaderChain;
	/** The candidate's block height. */
	height: number;
	/** The terms' lockDepth, from the retained candidate branch. */
	depth: number;
	/** The conversion's final digest. */
	digest: string;
}

/** The retained candidate branch's `minimumDepth` (the terms' lockDepth). */
export function lockDepthOf(store: SqliteStorage, id: string): number {
	const exits = eventOf(store, id, 'conversion-exits') as
		| { candidate: { minimumDepth: number } }
		| undefined;
	if (!exits) throw new Error('fixture: nothing retained');
	return exits.candidate.minimumDepth;
}

/**
 * A released pair of `kind` with headers that place the candidate at
 * PAIR_HEIGHT + 1 and reach `lockDepth` confirmations (`extra` more).
 */
export async function lockRun(
	s: Scratch,
	kind: PairKind,
	options: IPairOptions = {},
	extra = 0
): Promise<ILockRun> {
	const x = await releasedPair(s, kind, options);
	const depth = lockDepthOf(x.p.stores[x.G], x.p.id);
	const height = PAIR_HEIGHT + 1;
	const chain = new HeaderChain();
	chain.include(x.cand, height, height + depth - 1 + extra);
	const digest = String(
		eventOf(x.p.stores[x.G], x.p.id, 'conversion-released')!.digest
	);
	return { ...x, chain, height, depth, digest };
}

/** A lock run over a pair both sides already released, built as `releasedPair` builds one. */
export async function lockRunOf(
	p: IConversionPair,
	extra = 0
): Promise<ILockRun> {
	const G = giverSide(p);
	const K = (1 - G) as 0 | 1;
	const x: IExitPair = {
		p,
		kind: p.kind,
		G,
		K,
		...branchesOf(p.stores[G], p.id)
	};
	if (p.kind === 'asset') for (const i of [G, K]) await watchedAsset(x, i);
	const depth = lockDepthOf(p.stores[G], p.id);
	const height = PAIR_HEIGHT + 1;
	const chain = new HeaderChain();
	chain.include(x.cand, height, height + depth - 1 + extra);
	const digest = String(
		eventOf(p.stores[G], p.id, 'conversion-released')!.digest
	);
	return { ...x, chain, height, depth, digest };
}

/**
 * Deliver `messages` to side `to` in one synchronous turn, as the pair's
 * link delivers one message (custom frames to `handleAssetOpenFrame`, the
 * rest to `handleMessage`), with no turn between them (the 4.6 burst).
 */
export function deliverNow(
	r: Pick<IExitPair, 'p'>,
	to: 0 | 1,
	messages: readonly Pick<IWireMessage, 'type' | 'payload'>[]
): void {
	const m = r.p.managers[to];
	const peer = r.p.nodeIds[1 - to];
	for (const w of messages) {
		if (w.type === BEIGNET_CUSTOM_MESSAGE_TYPE) {
			const { subtype, payload } = decodeCustomMessage(w.payload);
			m.handleAssetOpenFrame(peer, subtype, payload);
		} else m.handleMessage(peer, w.type, w.payload);
	}
}

/**
 * The manager's `observeConversionFunding`. #2151 Step 5b (contract v1.1
 * item 1, v1.2 item 7): the chain watcher's tip is passed as an appended
 * sixth argument, assumed here in one place; the base ignores it.
 */
type Observe = (
	id: string,
	txid: string,
	height: number | undefined,
	prove: (height: number, recovery?: unknown) => Promise<IAssetSpliceAnchor>,
	fresh: () => boolean,
	tip?: number
) => Promise<void>;

/** The manager's new `observeConversionFunding` (2.3), asserted present. */
export function observeOf(m: ChannelManager): Observe {
	const fn = (m as unknown as { observeConversionFunding?: Observe })
		.observeConversionFunding;
	expect(
		fn,
		'not implemented: ChannelManager.observeConversionFunding'
	).to.be.a('function');
	return fn!.bind(m);
}

/** The manager's new `hasConversionLock(id, txid)` (2.3). */
export function hasConversionLock(
	m: ChannelManager,
	id: string,
	txid: string
): boolean {
	const fn = (
		m as unknown as {
			hasConversionLock?: (id: string, txid: string) => boolean;
		}
	).hasConversionLock;
	expect(fn, 'not implemented: ChannelManager.hasConversionLock').to.be.a(
		'function'
	);
	return fn!.call(m, id, txid);
}

/**
 * Side i observes the candidate as the chain watcher's conversion case
 * does: at `height` (default the run's), proved from the run's headers.
 * Returns 'ok' or 'throws: <message>'. The funding report follows when
 * `report` is set, as the watcher's `observeFinalFunding` does. The tip
 * (default the headers' tip) is the manager's block and, since #2151 Step
 * 5b, the observation's appended tip argument.
 */
export async function lockSide(
	r: ILockRun,
	i: 0 | 1,
	options: {
		height?: number;
		prove?: (height: number) => Promise<IAssetSpliceAnchor>;
		fresh?: () => boolean;
		report?: boolean;
		settle?: boolean;
		tip?: number;
	} = {}
): Promise<string> {
	const observe = observeOf(r.p.managers[i]);
	const height = 'height' in options ? options.height : r.height;
	const tip = options.tip ?? r.chain.tipHeight;
	// The manager's tip is the headers' tip, as the chain watcher reports it.
	r.p.managers[i].handleNewBlock(tip);
	let out = 'ok';
	try {
		await observe(
			r.p.id,
			r.cand,
			height,
			options.prove ??
				((h: number): Promise<IAssetSpliceAnchor> => r.chain.prove(r.cand, h)),
			options.fresh ?? ((): boolean => true),
			tip
		);
	} catch (e) {
		out = 'throws: ' + (e instanceof Error ? e.message : String(e));
	}
	if (options.report !== false && height !== undefined && height > 0)
		r.p.managers[i].observeFinalFunding(r.p.id, r.cand, height, false);
	if (options.settle !== false) await settleLong(r.p);
	return out;
}

/** Both sides lock, `first` first, and the link delivers between them. */
export async function lockBoth(r: ILockRun, first: 0 | 1 = r.G): Promise<void> {
	const second = (1 - first) as 0 | 1;
	expect(await lockSide(r, first), 'side ' + first + ' observes').to.equal(
		'ok'
	);
	expect(await lockSide(r, second), 'side ' + second + ' observes').to.equal(
		'ok'
	);
	await settleLong(r.p);
}

// ---------------------------------------------------------------------------
// Readers
// ---------------------------------------------------------------------------

/** The `conversion-lock` rows of side i, as `[kind, blockHash?, blockHeight?]`. */
export function lockRows(
	r: Pick<IExitPair, 'p'>,
	i: 0 | 1
): { kind: string; blockHash?: string; blockHeight?: number; txid?: string }[] {
	return conversionEvents(r.p.stores[i], r.p.id)
		.filter((e) => e.kind === 'conversion-lock')
		.map((e) => {
			const event = e.event as {
				kind: string;
				blockHash?: string;
				terms?: { txid: string };
			};
			return {
				kind: event.kind,
				...(event.blockHash !== undefined && { blockHash: event.blockHash }),
				...(typeof e.blockHeight === 'number' && {
					blockHeight: e.blockHeight
				}),
				...(event.terms && { txid: event.terms.txid })
			};
		});
}
export const lockKinds = (r: Pick<IExitPair, 'p'>, i: 0 | 1): string[] =>
	lockRows(r, i).map((e) => e.kind);

/** Side i's `channel-type` records. */
export const recordsOf = (
	r: Pick<IExitPair, 'p'>,
	i: 0 | 1
): IChannelTypeRecord[] =>
	typed(r.p.stores[i]).loadFinalChannelTypeRecords(r.p.id);

/** The funding txid (display order) of a record. */
export const recordTxid = (rec: IChannelTypeRecord): string =>
	Transaction.fromHex(
		(rec.funding as unknown as { fundingTxHex: string }).fundingTxHex
	).getId();

/** Side i has a record whose funding is the candidate. */
export const adopted = (r: ILockRun | IExitPair, i: 0 | 1): boolean =>
	recordsOf(r, i).some((rec) => recordTxid(rec) === r.cand);

/** Side i's `conversion-confirmed` rows. */
export const confirmedRows = (
	r: Pick<IExitPair, 'p'>,
	i: 0 | 1
): { digest: string; txid?: string; blockHash?: string }[] =>
	conversionEvents(r.p.stores[i], r.p.id)
		.filter((e) => e.kind === 'conversion-confirmed')
		.map((e) => ({
			digest: e.digest,
			...(typeof e.txid === 'string' && { txid: e.txid }),
			...(typeof e.blockHash === 'string' && { blockHash: e.blockHash })
		}));

/** Side i's attempt scope: its row count and its last record. */
export function attemptState(
	r: Pick<IExitPair, 'p'>,
	i: 0 | 1
): {
	count: number;
	last?: { kind: string; reason?: string; attempt?: string };
} {
	const events = attemptEvents(r.p.stores[i], r.p.id) as unknown as {
		kind: string;
		reason?: string;
		attempt?: string;
	}[];
	return { count: events.length, last: events.at(-1) };
}

/** The open attempt record's attempt id (hex), read before adoption. */
export const openAttempt = (
	r: Pick<IExitPair, 'p'>,
	i: 0 | 1
): string | undefined => {
	const a = attemptState(r, i);
	return a.count % 2 === 1 ? a.last?.attempt : undefined;
};

/** Side i's host calls of `name`. */
export const callsOf = (
	r: Pick<IExitPair, 'p'>,
	i: 0 | 1,
	name: ConversionHostCallName
): IConversionHostCall[] => r.p.hosts[i].calls(name);
export const ctxOf = (call: IConversionHostCall): IConversionFundingContext =>
	call.args[0] as IConversionFundingContext;

/** The display txids of the splice_locked side `from` put on the link since `mark`. */
export const lockedSent = (
	r: Pick<IExitPair, 'p'>,
	from: 0 | 1,
	mark = 0
): string[] =>
	r.p.link.sent
		.slice(mark)
		.filter((m) => m.from === from && m.type === MessageType.SPLICE_LOCKED)
		.map((m) =>
			Buffer.from(m.payload.subarray(32, 64)).reverse().toString('hex')
		);

/** A splice_locked for the channel naming `txid` (display order). */
export const spliceLockedFor = (
	r: Pick<IExitPair, 'p'>,
	txid: string
): Buffer =>
	encodeSpliceLockedMessage({
		channelId: r.p.channelId,
		fundingTxid: Buffer.from(txid, 'hex').reverse()
	});

/** Side i's reports that start with `text`. */
export const reportsOf = (
	r: Pick<IExitPair, 'p'>,
	i: 0 | 1,
	text: string
): string[] => r.p.errors[i].filter((e) => e.startsWith(text));

/** Side i is quiet (the manager's conversionQuiet). */
export const quietOf = (r: Pick<IExitPair, 'p'>, i: 0 | 1): boolean =>
	conversionQuiet(r.p.managers[i], r.p.id);

/** The warnings side i sent since `mark`. */
export const warnings = (
	r: Pick<IExitPair, 'p'>,
	i: 0 | 1,
	mark = 0
): string[] => warningsFrom(r.p, i, mark);

/** The release's `peerCommit` and `attempt` on side i (section 1). */
export function releaseFields(
	r: Pick<IExitPair, 'p'>,
	i: 0 | 1
): { peerCommit?: unknown; attempt?: unknown } {
	const f = releaseOf(r.p.stores[i], r.p.id) as
		| { peerCommit?: unknown; attempt?: unknown }
		| undefined;
	return { peerCommit: f?.peerCommit, attempt: f?.attempt };
}

/** The store's new member `name`, bound, or a 'not implemented' throw. */
export function storeMethod<A extends unknown[], R>(
	store: SqliteStorage,
	name: string
): (...args: A) => R {
	expect(
		typeof (store as unknown as Record<string, unknown>)[name],
		'not implemented: SqliteStorage.' + name
	).to.equal('function');
	return method<A, R>(store, name, 'SqliteStorage');
}

/** `conversionTypeInput(id, digest)` on side i (section 3). */
export const typeInputOf = (r: ILockRun, i: 0 | 1): Record<string, unknown> =>
	storeMethod<[string, string], Record<string, unknown>>(
		r.p.stores[i],
		'conversionTypeInput'
	)(r.p.id, r.digest);

/** `checkFinalChannelType(id, input, root)` on side i (v2.1 item 4). */
export const checkTypeOf = (
	r: ILockRun,
	i: 0 | 1,
	input: unknown,
	root: BIP32Interface = r.p.roots[i]
): unknown =>
	storeMethod<[string, unknown, BIP32Interface], unknown>(
		r.p.stores[i],
		'checkFinalChannelType'
	)(r.p.id, input, root);

/** Run `run`, returning 'ok' or 'throws: <message>'. */
export function outcome(run: () => unknown): string {
	try {
		run();
		return 'ok';
	} catch (e) {
		return 'throws: ' + (e instanceof Error ? e.message : String(e));
	}
}

/** A promise the test settles. */
export function deferred<T = void>(): {
	promise: Promise<T>;
	resolve: (v: T) => void;
	reject: (e: Error) => void;
} {
	let resolve!: (v: T) => void;
	let reject!: (e: Error) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

/** A copy of a JSON value. */
export const copyOf = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** Flip the last hex digit pair of a hex string (a one-byte mutant). */
export function flipHex(hex: string, at = hex.length - 2): string {
	const byte = parseInt(hex.slice(at, at + 2), 16) ^ 1;
	return (
		hex.slice(0, at) + byte.toString(16).padStart(2, '0') + hex.slice(at + 2)
	);
}

/** Side i's `finalDepthByChannel` holds the txid, or the transport's depth. */
export function depthOf(r: Pick<IExitPair, 'p'>, i: 0 | 1): boolean {
	return (
		r.p.managers[i] as unknown as {
			finalTransport: { hasDepth(id: string): boolean };
		}
	).finalTransport.hasDepth(r.p.id);
}

/** The private `assetUpdateHeight(id)` of side i. */
export const updateHeightOf = (
	r: Pick<IExitPair, 'p'>,
	i: 0 | 1
): number | undefined =>
	(
		r.p.managers[i] as unknown as {
			assetUpdateHeight(id: string): number | undefined;
		}
	).assetUpdateHeight(r.p.id);

/** Side i's plain transport takes updates. */
export const updatesReadyOf = (r: Pick<IExitPair, 'p'>, i: 0 | 1): boolean =>
	!!(
		r.p.managers[i] as unknown as {
			finalTransport?: { updatesReady(id: string): boolean };
		}
	).finalTransport?.updatesReady(r.p.id);

/**
 * One full adoption: both lock, the giver first, and both confirm. The
 * confirmation is counted by the run's digest (#2151 Step 5c1, contract
 * v1.1 item 8), so a later conversion of a converted channel adopts the
 * same way.
 */
export async function adoptBoth(
	r: ILockRun,
	first: 0 | 1 = r.G
): Promise<void> {
	await lockBoth(r, first);
	for (const i of [0, 1] as const) {
		expect(adopted(r, i), 'side ' + i + ' adopted').to.equal(true);
		expect(
			confirmedRows(r, i).filter((c) => c.digest === r.digest),
			'side ' + i + ' confirmed'
		).to.have.length(1);
	}
}

/** The candidate's height in the run's headers, as `heightOf`. */
export const candidateHeight = (r: ILockRun): number | undefined =>
	r.chain.heightOf(r.cand);

// ---------------------------------------------------------------------------
// #2151 Step 5b: the parent through the reorganisation window
// ---------------------------------------------------------------------------

/**
 * The 5b contract's one new text (section 9), defined here once as the
 * contract gives it. The source exports it as
 * `CONVERSION_LOCK_TEXTS.retractFailed`; `exported5bTexts` reads that, so
 * R0 compares the export with this literal.
 */
export const LOCK_5B_TEXTS = {
	retractFailed: 'Asset conversion host retract failed: '
} as const;

/** The same text as the source exports it (absent on the base). */
export const exported5bTexts = (): Record<
	keyof typeof LOCK_5B_TEXTS,
	unknown
> => ({
	retractFailed: (CONVERSION_LOCK_TEXTS as Record<string, unknown>)
		.retractFailed
});

/** Base texts the 5b cases meet that no source module exports. */
export const LOCK_5B_BASE_TEXTS = {
	openChannel: 'Channel type record requires an open channel',
	inclusionHeight: 'Invalid or unsupported asset splice funding height'
} as const;

/** Side i's retractConversionFunding calls (5b contract 6.5). */
export const retractsOf = (
	r: Pick<IExitPair, 'p'>,
	i: 0 | 1
): IConversionHostCall[] => callsOf(r, i, 'retractConversionFunding');

/** A host call's context, its attempt as hex and with no `currentLock`. */
export function ctxFields(call: IConversionHostCall): Record<string, unknown> {
	const ctx = ctxOf(call);
	return {
		channelId: ctx.channelId,
		finalDigest: ctx.finalDigest,
		fundingTxid: ctx.fundingTxid,
		fundingOutputIndex: ctx.fundingOutputIndex,
		blockHash: ctx.blockHash,
		blockHeight: ctx.blockHeight,
		peer: ctx.peer,
		direction: ctx.direction,
		attempt: Buffer.isBuffer(ctx.attempt)
			? ctx.attempt.toString('hex')
			: ctx.attempt
	};
}

/** The fields 5b expects in a lock host call's context for side i at our lock block. */
export function expectedCtx(
	r: ILockRun,
	i: 0 | 1,
	blockHash: string,
	attempt: string | undefined
): Record<string, unknown> {
	return {
		channelId: r.p.id,
		finalDigest: r.digest,
		fundingTxid: r.cand,
		fundingOutputIndex: r.candIndex,
		blockHash,
		blockHeight: r.height,
		peer: r.p.nodeIds[(1 - i) as 0 | 1],
		direction: DIRECTION[r.kind],
		attempt
	};
}

/**
 * The manager's new `fundingLineageSpend(idHex, spentOutpoint,
 * spendingTxid)` (5b contract v1.1 item 4), asserted present, so on the
 * base a case fails at this assertion rather than at load.
 */
export function lineageSpend(
	m: ChannelManager,
	id: string,
	spent: { txid: string; outputIndex: number },
	spendingTxid: string
): boolean {
	const fn = (
		m as unknown as {
			fundingLineageSpend?: (
				id: string,
				spent: { txid: string; outputIndex: number },
				txid: string
			) => boolean;
		}
	).fundingLineageSpend;
	expect(fn, 'not implemented: ChannelManager.fundingLineageSpend').to.be.a(
		'function'
	);
	return fn!.call(m, id, spent, spendingTxid);
}

/** The branch readers' `conversionOfFunding` on a store (5b 6.1 extends it). */
export function conversionOfFundingOn(
	store: SqliteStorage,
	id: string,
	txid: string
): Record<string, unknown> | undefined {
	const readers = finalBranchReaders(store);
	if (!readers) throw new Error('fixture: no branch readers');
	return readers.conversionOfFunding(id, txid) as
		| Record<string, unknown>
		| undefined;
}

/** Side i's broadcasts of the candidate since `mark`. */
export const candidateBroadcasts = (
	r: Pick<IExitPair, 'p' | 'cand'>,
	i: 0 | 1,
	mark = 0
): number =>
	r.p.broadcasts[i]
		.slice(mark)
		.filter((b) => Transaction.fromBuffer(b).getId() === r.cand).length;

/** The splice_locked side `from` put on the link since `mark`, any txid. */
export const anyLockedSent = (
	r: Pick<IExitPair, 'p'>,
	from: 0 | 1,
	mark = 0
): number =>
	r.p.link.sent
		.slice(mark)
		.filter((m) => m.from === from && m.type === MessageType.SPLICE_LOCKED)
		.length;

/**
 * A re-mine of the candidate's block after both sides observed it: the
 * lock block changes, a reorganisation that keeps the candidate.
 */
export function remine(r: ILockRun): { before: string; after: string } {
	const before = r.chain.hashAt(r.height);
	r.chain.remine(r.height);
	return { before, after: r.chain.hashAt(r.height) };
}

/** The candidate's anchor on our lock block with `confirmations`, as a lagging server proves it. */
export const laggingProof =
	(r: ILockRun, blockHash: string, confirmations: number) =>
	async (): Promise<IAssetSpliceAnchor> => ({
		txid: r.cand,
		blockHash,
		confirmations
	});

const preimageTag = (tag: string): Buffer =>
	createHash('sha256')
		.update('5b payment ' + tag)
		.digest();

/** A payment preimage and its hash, from a tag. */
export function paymentOf(tag: string): { preimage: Buffer; hash: Buffer } {
	const preimage = preimageTag(tag);
	return {
		preimage,
		hash: createHash('sha256').update(preimage).digest()
	};
}

/**
 * Side i offers an HTLC in the record's type, of `hash`: the plain add,
 * or an asset update round with one add. Returns undefined when it went,
 * else the refusal text.
 */
export async function payIn(
	r: ILockRun,
	i: 0 | 1,
	hash: Buffer,
	offset = 0
): Promise<string | undefined> {
	const m = r.p.managers[i];
	try {
		if (NEW_TYPE[r.kind] === 'plain') {
			const out = m.addHtlc(
				r.p.channelId,
				1_000_000n,
				hash,
				PAIR_HEIGHT + 200,
				Buffer.alloc(1366)
			);
			return out.ok ? undefined : out.error;
		}
		const next = BigInt(
			(recordsOf(r, i).at(-1)?.seed as { nextLocalId?: string } | undefined)
				?.nextLocalId ?? '0'
		);
		const out = (await m.startAssetSpliceUpdate(r.p.channelId, [
			{
				kind: 'add',
				htlc: {
					id: next + BigInt(offset),
					offeredBy: 'local',
					amountMsat: 1_000_000n,
					paymentHash: hash,
					cltvExpiry: PAIR_HEIGHT + 200,
					allocations: []
				}
			}
		] as never)) as { ok?: boolean; error?: string } | undefined;
		return out && out.ok === false ? out.error : undefined;
	} catch (e) {
		return (e as Error).message;
	}
}

/** The listing of side i, the fields the hold changes. */
export function listingOf(
	r: Pick<IExitPair, 'p'>,
	i: 0 | 1
): {
	state: unknown;
	htlcUsable: unknown;
	localBalanceMsat: unknown;
	remoteBalanceMsat: unknown;
	htlcCount: unknown;
} {
	const info = r.p.managers[i].finalOpeningInfo(r.p.channelId)[0] as unknown as
		| Record<string, unknown>
		| undefined;
	return {
		state: info?.state,
		htlcUsable: info?.htlcUsable,
		localBalanceMsat: info?.localBalanceMsat,
		remoteBalanceMsat: info?.remoteBalanceMsat,
		htlcCount: info?.htlcCount
	};
}

// ---------------------------------------------------------------------------
// #2151 Step 5c1: a spliced plain parent, and a converted channel that
// converts again
// ---------------------------------------------------------------------------

/**
 * The texts the 5c1 cases meet, exact, kept here as literals: the
 * refusals 5c1 lifts (rule 3, the spliced parent's ledger, the adoption
 * seed's secret bound, the pending asset splice of an asset record, the
 * contained drop of a settled conversion) and those it keeps.
 */
export const LOCK_5C1_TEXTS = {
	recorded:
		'Asset conversion of a channel with a recorded type change is not supported yet',
	parentDiffers:
		"Conversion parent differs from the current ledger's commitments",
	missingSecret:
		'Asset conversion adoption was refused: Missing preceding revocation secret',
	parameters:
		'Asset conversion requires channel parameters that fit the asset type',
	pendingSplice: 'Asset conversion requires no pending splice',
	cannotDrop:
		'Asset conversion withdrawal could not be recorded: Released conversion exits cannot be dropped',
	restart: 'Asset conversion ended by a restart',
	restore:
		'Restore of a channel with a recorded type change is not supported yet',
	splice:
		'Splices of a channel with a recorded type change are not supported yet'
} as const;

/** Side i's current type: the latest record's, else the opening's. */
export function currentTypeOf(r: Pick<IExitPair, 'p'>, i: 0 | 1): PairKind {
	const record = recordsOf(r, i).at(-1);
	if (record) return record.type;
	return r.p.stores[i].loadFinalOpeningSession(r.p.id)?.assetEvidence
		? 'asset'
		: 'plain';
}

/** The asset root (hex) of an asset record's seed member. */
export const recordRootOf = (rec: IChannelTypeRecord): string =>
	(rec.seed as unknown as { members: { fundingRoot: string }[] }).members[0]
		.fundingRoot;

/**
 * Both managers observe `txid` at `height` and take its depth, as the chain
 * watcher reports a confirmed funding (contract section 0: a pair over
 * existing stores confirms only the opening; v1.1 item 8: after a restart
 * the record's funding is observed again).
 */
export function confirmFunding(
	p: IConversionPair,
	txid: string,
	height: number
): void {
	for (const m of p.managers) {
		m.observeFinalFunding(p.id, txid, height, false);
		m.handleFundingConfirmed(p.channelId, txid as never);
	}
}

/** Restart both sides, reconnect, and observe the latest record's funding again (v1.1 item 8). */
export async function restartBoth(r: ILockRun): Promise<void> {
	for (const i of [0, 1] as const) await r.p.restart(i);
	for (const i of [0, 1] as const) {
		r.p.managers[i].handleNewBlock(r.chain.tipHeight);
		r.p.managers[i].restoreFinalOpeningBroadcasts();
	}
	confirmFunding(r.p, r.cand, r.height);
	await settleLong(r.p);
}

export interface ISplicedPlainPair {
	p: IConversionPair;
	/** The adopted plain splice, the conversion's parent. */
	child: Transaction;
	childIndex: number;
	/** The opening's funding txid (display order). */
	opening: string;
}

/**
 * A full pair over a plain channel spliced out once and adopted (contract
 * section 0), with `pay` an add and fulfil before or after the splice: the
 * managers are built over those stores, the splice child is confirmed on
 * both (a pair over existing stores confirms only the opening) and both
 * reconnect, so both are ready over the splice.
 */
export async function splicedPlainPair(
	s: Scratch,
	pay: 'none' | 'before' | 'after' = 'none'
): Promise<ISplicedPlainPair> {
	const pair = plainTypePair(s, 0);
	const { id, stores, sides } = pair;
	const round = (): void => {
		const u = plainUpdates(stores, sides, id);
		u.add();
		u.fulfill();
	};
	if (pay === 'before') round();
	const wire = plainWire(stores, sides, id);
	const child = await wire.spliceOut();
	wire.adopt(child);
	wire.destroy();
	if (pay === 'after') round();
	const opening = Transaction.fromHex(
		stores[0].loadFinalOpening(id)!.fundingTxHex
	).getId();
	const childIndex = stores[0].loadFinalActiveFunding(id)!.fundingOutputIndex;
	const p = await fundingPair(s, 'plain', {
		existing: {
			id,
			stores,
			roots: sides.map((x) => x.root),
			nodeIds: [sides[0].binding.nodeId, sides[1].binding.nodeId]
		}
	});
	confirmFunding(p, child.getId(), PAIR_HEIGHT - 10);
	await p.reconnect();
	await settleLong(p);
	for (const i of [0, 1] as const)
		expect(p.ready(i), 'side ' + i + ' is ready over the splice').to.equal(
			true
		);
	return { p, child, childIndex, opening };
}

/** What a later conversion's start left on each side, past the marks. */
export interface ILaterStart {
	run: IFundingRun;
	kinds: [string[], string[]];
	abandoned: [string[], string[]];
	errors: [string[], string[]];
}

/**
 * Side `I` starts a later conversion of the channel with stub coins tagged
 * `salt` (v1.1 item 8: a settled conversion's coins stay reserved), and
 * the link runs until idle.
 */
export async function startAgain(
	p: IConversionPair,
	salt: string,
	I: 0 | 1 = 0
): Promise<ILaterStart> {
	STUB_COIN.salt = salt;
	const sides = [0, 1] as const;
	const marks = sides.map((i) => ({
		kinds: kindsOf(p, i).length,
		told: abandoned(p, i).length,
		errors: p.errors[i].length
	}));
	const run = await startFunding(p, I);
	await run.start.done;
	await settleLong(p);
	const pair = <T>(f: (i: 0 | 1) => T[]): [T[], T[]] => [f(0), f(1)];
	return {
		run,
		kinds: pair((i) => kindsOf(p, i).slice(marks[i].kinds)),
		abandoned: pair((i) => abandoned(p, i).slice(marks[i].told)),
		errors: pair((i) => p.errors[i].slice(marks[i].errors))
	};
}

/**
 * The lock run of a later conversion both sides released: its branches
 * from the giver's latest retained exits, its candidate placed on `r`'s
 * headers above their tip (v1.1 item 8), its kind the parent's type.
 */
export function laterRun(r: ILockRun, kind: PairKind): ILockRun {
	const p = r.p;
	const G = giverSide(p);
	const K = (1 - G) as 0 | 1;
	const b = branchesOf(p.stores[G], p.id);
	const depth = lockDepthOf(p.stores[G], p.id);
	const height = r.chain.tipHeight + 1;
	r.chain.include(b.cand, height, height + depth - 1);
	const digest = String(
		eventOf(p.stores[G], p.id, 'conversion-released')!.digest
	);
	return { p, kind, G, K, ...b, chain: r.chain, height, depth, digest };
}

/**
 * A later conversion of a converted channel, started by side 0 and
 * released on both sides, asserted so; its lock run follows `laterRun`.
 */
export async function convertAgain(
	r: ILockRun,
	salt: string
): Promise<{ r2: ILockRun; started: ILaterStart }> {
	const parent = currentTypeOf(r, r.G);
	const started = await startAgain(r.p, salt);
	expect(
		started.run.start.error,
		'side 0 starts the later conversion with no refusal'
	).to.equal(undefined);
	for (const i of [0, 1] as const) {
		expect(
			started.abandoned[i],
			'side ' + i + "'s host is told no abandon"
		).to.deep.equal([]);
		expect(
			started.kinds[i],
			'side ' + i + ' releases the later conversion'
		).to.include('conversion-released');
	}
	return { r2: laterRun(r, parent), started };
}

/** Side i's next local HTLC id in the plain ledger (the id its next add takes). */
function plainNextLocalId(store: SqliteStorage, id: string): bigint {
	const view = (
		store as unknown as {
			finalUpdateView(id: string): { views: { s: { nextLocalId: string } }[] };
		}
	).finalUpdateView(id);
	return BigInt(view.views[0].s.nextLocalId);
}

/** A refusal's text from a manager call's result, or undefined when it went. */
async function refusalOf(call: () => unknown): Promise<string | undefined> {
	try {
		const out = (await call()) as { ok?: boolean; error?: string } | undefined;
		return out && out.ok === false ? out.error ?? 'refused' : undefined;
	} catch (e) {
		return e instanceof Error ? e.message : String(e);
	}
}

/**
 * Side `from` pays 1,000 sat in the channel's current type and the peer
 * fulfils it, so the channel ends with no HTLC: a plain add and fulfil, or
 * an asset round with one add and one with its fulfil. Each step's refusal
 * is returned, or undefined when it went.
 */
export async function payAndSettle(
	r: Pick<IExitPair, 'p'>,
	from: 0 | 1,
	tag: string
): Promise<{ add?: string; fulfil?: string }> {
	const p = r.p;
	const to = (1 - from) as 0 | 1;
	const pm = paymentOf(tag);
	if (currentTypeOf(r, from) === 'plain') {
		const htlc = plainNextLocalId(p.stores[from], p.id);
		const add = await refusalOf(() =>
			p.managers[from].addHtlc(
				p.channelId,
				1_000_000n,
				pm.hash,
				PAIR_HEIGHT + 200,
				Buffer.alloc(1366)
			)
		);
		await settleLong(p);
		if (add !== undefined) return { add };
		const fulfil = await refusalOf(() =>
			p.managers[to].fulfillHtlc(p.channelId, htlc, pm.preimage)
		);
		await settleLong(p);
		return { fulfil };
	}
	const htlc = assetSpliceUpdateHead(p.stores[from], p.id).nextLocalId;
	const add = await refusalOf(() =>
		p.managers[from].startAssetSpliceUpdate(p.channelId, [
			{
				kind: 'add',
				htlc: {
					id: htlc,
					offeredBy: 'local',
					amountMsat: 1_000_000n,
					paymentHash: pm.hash,
					cltvExpiry: PAIR_HEIGHT + 200,
					allocations: []
				}
			}
		] as never)
	);
	await settleLong(p);
	if (add !== undefined) return { add };
	const fulfil = await refusalOf(() =>
		p.managers[to].startAssetSpliceUpdate(p.channelId, [
			{ kind: 'fulfill', offeredBy: 'peer', id: htlc, preimage: pm.preimage }
		] as never)
	);
	await settleLong(p);
	return { fulfil };
}

/**
 * Side `from` pays and the peer fulfils (`payAndSettle`), asserted: both
 * steps go, the payer's balance falls by the payment and neither side
 * lists an HTLC after.
 */
export async function expectPayment(
	r: Pick<IExitPair, 'p'>,
	from: 0 | 1,
	tag: string
): Promise<void> {
	const before = BigInt(String(listingOf(r, from).localBalanceMsat));
	const out = await payAndSettle(r, from, tag);
	expect(
		out,
		'side ' +
			from +
			' pays in the ' +
			currentTypeOf(r, from) +
			' type (' +
			tag +
			')'
	).to.deep.equal({ fulfil: undefined });
	expect(
		BigInt(String(listingOf(r, from).localBalanceMsat)),
		'side ' + from + "'s balance falls by the payment (" + tag + ')'
	).to.equal(before - 1_000_000n);
	for (const i of [0, 1] as const)
		expect(
			listingOf(r, i).htlcCount,
			'side ' + i + ' lists no HTLC after the payment (' + tag + ')'
		).to.equal(0);
}

/** A gate `updateFinalDepth` drives. */
export type DepthGate =
	| 'fundingDepth'
	| 'assetSpliceSpendable'
	| 'assetFundingSpendable';
const DEPTH_GATES: readonly DepthGate[] = [
	'fundingDepth',
	'assetSpliceSpendable',
	'assetFundingSpendable'
];

/**
 * The gates side i's `updateFinalDepth` drives for the channel in one call,
 * in order, with their values (#2151 Step 5c1, v1.2 item 1(b)). The plain
 * gate is called only on a change, so a read of the plain depth with no
 * call is listed as `fundingDepth` with the depth it kept.
 */
export function depthGates(
	r: Pick<IExitPair, 'p'>,
	i: 0 | 1
): [DepthGate, boolean][] {
	const m = r.p.managers[i] as unknown as {
		finalTransport: Record<string, (...a: unknown[]) => unknown>;
		updateFinalDepth(id: string): void;
	};
	const t = m.finalTransport;
	const id = r.p.id;
	const out: [DepthGate, boolean][] = [];
	let read = false;
	// A gate's own reads of the plain depth are not the manager's.
	let inGate = 0;
	const names = [...DEPTH_GATES, 'hasDepth'];
	const own = names.filter((n) => Object.prototype.hasOwnProperty.call(t, n));
	const originals = new Map(names.map((n) => [n, t[n]]));
	for (const n of DEPTH_GATES)
		t[n] = function (this: unknown, ...a: unknown[]): unknown {
			if (a[0] === id && !inGate) out.push([n, a[1] as boolean]);
			inGate++;
			try {
				return originals.get(n)!.apply(this, a);
			} finally {
				inGate--;
			}
		};
	t.hasDepth = function (this: unknown, ...a: unknown[]): unknown {
		if (a[0] === id && !inGate) read = true;
		return originals.get('hasDepth')!.apply(this, a);
	};
	try {
		m.updateFinalDepth(id);
	} finally {
		for (const n of names)
			if (own.includes(n)) t[n] = originals.get(n)!;
			else delete t[n];
	}
	if (read && !out.some(([n]) => n === 'fundingDepth'))
		out.push(['fundingDepth', t.hasDepth(id) as boolean]);
	return out;
}

interface IDepthMaps {
	finalDepthByChannel: Map<string, Set<string>>;
	finalObservedFunding: Map<string, Map<string, unknown>>;
	finalObservedClose: Map<string, unknown>;
}
const depthMaps = (r: Pick<IExitPair, 'p'>, i: 0 | 1): IDepthMaps =>
	r.p.managers[i] as unknown as IDepthMaps;

/**
 * Side i's view of funding `txid`, set directly: at its watch's depth, or
 * off, neither at depth nor observed (v1.3 item 2: an observed height
 * alone keeps a confirmed conversion's funding at depth).
 */
export function setFundingDepth(
	r: Pick<IExitPair, 'p'>,
	i: 0 | 1,
	txid: string,
	atDepth: boolean
): void {
	const m = depthMaps(r, i);
	let set = m.finalDepthByChannel.get(r.p.id);
	if (!set) m.finalDepthByChannel.set(r.p.id, (set = new Set()));
	if (atDepth) set.add(txid);
	else {
		set.delete(txid);
		m.finalObservedFunding.get(r.p.id)?.delete(txid);
	}
}

/** A confirmed close on side i spending `outpoint` (`txid:index`), as a watch records one. */
export function plantClose(
	r: Pick<IExitPair, 'p'>,
	i: 0 | 1,
	outpoint: string
): void {
	depthMaps(r, i).finalObservedClose.set(r.p.id, {
		txid: createHash('sha256').update('5c1 close').digest('hex'),
		state: ChannelState.FORCE_CLOSED,
		height: 10,
		spends: [outpoint]
	});
}

/** Side i's close of the channel is still recorded. */
export const closeKept = (r: Pick<IExitPair, 'p'>, i: 0 | 1): boolean =>
	depthMaps(r, i).finalObservedClose.has(r.p.id);

/**
 * The txid (display order) each side's next reestablish names in TLV 5,
 * or 'none', after a disconnect and a reconnect.
 */
export async function tlv5Names(r: ILockRun): Promise<[string, string]> {
	r.p.disconnect();
	await r.p.settle();
	const mark = r.p.link.sent.length;
	await r.p.reconnect();
	await settleLong(r.p);
	return [0, 1].map((i) => {
		const m = r.p.link.sent
			.slice(mark)
			.find((w) => w.from === i && w.type === MessageType.CHANNEL_REESTABLISH);
		if (!m) return 'none';
		const txid = decodeChannelReestablishMessage(m.payload, {
			finalTaproot: true
		}).myCurrentFundingLocked?.txid;
		return txid ? Buffer.from(txid).reverse().toString('hex') : 'none';
	}) as [string, string];
}

/** A splice_locked from side i. */
export const lockFrom =
	(i: 0 | 1) =>
	(m: IWireMessage): boolean =>
		m.from === i && m.type === MessageType.SPLICE_LOCKED;

/** Nothing failed on side i since the marks: no warning, no unknown-funding error, no exit. */
export function quietReestablish(
	r: ILockRun,
	i: 0 | 1,
	marks: { sent: number; broadcasts: number; errors: number }
): void {
	expect(warnings(r, i, marks.sent), 'no warning at ' + i).to.deep.equal([]);
	expect(
		r.p.errors[i]
			.slice(marks.errors)
			.filter((e) => e.includes(LOCK_BASE_TEXTS.unknownLocked)),
		'no unknown funding at ' + i
	).to.deep.equal([]);
	expect(
		exitBroadcasts(r, i, marks.broadcasts),
		'no exit at ' + i
	).to.deep.equal([]);
}

/** Side i's marks for `quietReestablish`. */
export const marksOf = (
	r: ILockRun,
	i: 0 | 1
): { sent: number; broadcasts: number; errors: number } => ({
	sent: r.p.link.sent.length,
	broadcasts: r.p.broadcasts[i].length,
	errors: r.p.errors[i].length
});

/**
 * A released pair over an adopted era 0 asset splice (the 5b
 * `splicedAsset` fixture, shared since 5c1): an asset channel that spliced
 * once and adopted it, then a lock run of its conversion to plain, not
 * yet locked. Its parent is the asset splice. Also returned: the opening's
 * own evidence root and the adopted splice receipt's root, read before the
 * conversion (v1.2 item 4).
 */
export async function splicedAssetRun(
	s: Scratch
): Promise<{ r: ILockRun; openingRoot: string; receiptRoot: string }> {
	const spliced = await assetTypePair(s, 0);
	await spliced.p.start();
	await spliced.p.drain();
	await spliced.p.adopt();
	const store = spliced.devices[0].store;
	const openingRoot = String(
		store.loadFinalOpeningSession(spliced.id)?.assetEvidence?.fundingRoot
	);
	const receiptRoot = String(
		store.loadAdoptedAssetSpliceReceipt(spliced.id)?.candidate.fundingRoot
	);
	const r = await lockRun(s, 'asset', {
		existing: {
			id: spliced.id,
			stores: spliced.devices.map((d) => d.store),
			roots: spliced.devices.map((d) => d.root),
			nodeIds: [spliced.bindings[0].nodeId, spliced.bindings[1].nodeId]
		}
	});
	const opening = openingParent(r.p.stores[0], r.p.id).tx.getId();
	expect(r.parent, 'the parent is the asset splice').to.not.equal(opening);
	return { r, openingRoot, receiptRoot };
}

/** The storage reader's refusal of a conversion of the channel on `store`, or undefined when it passes. */
export function assetParentError(
	store: SqliteStorage,
	id: string
): string | undefined {
	const readers = finalBranchReaders(store);
	expect(readers, 'storage readers').to.not.equal(undefined);
	try {
		readers!.assetConversionParent(id);
		return undefined;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

/**
 * Every asset root (hex) in the arguments of `calls`: the values of keys
 * that name a root, as Buffers or hex strings, sorted and unique (v1.1
 * item 4, v1.2 item 4: the roots the host is given).
 */
export function hostRoots(calls: readonly IConversionHostCall[]): string[] {
	const out = new Set<string>();
	const walk = (v: unknown, key: string, seen: Set<unknown>): void => {
		if (Buffer.isBuffer(v) || v instanceof Uint8Array) {
			if (/root/i.test(key)) out.add(Buffer.from(v).toString('hex'));
			return;
		}
		if (typeof v === 'string') {
			if (/root/i.test(key) && /^[0-9a-f]{64}$/.test(v)) out.add(v);
			return;
		}
		if (!v || typeof v !== 'object' || seen.has(v)) return;
		seen.add(v);
		for (const [k, x] of Object.entries(v)) walk(x, k, seen);
	};
	for (const c of calls) walk(c.args, '', new Set());
	return [...out].sort();
}

/** The parent root (hex) the host's `bitcoin` argument names in a describe or prepare call, or 'none'. */
export function parentRootOf(call: IConversionHostCall): string {
	const bitcoin = call.args[2] as { parent?: { root?: Buffer } } | undefined;
	return bitcoin?.parent?.root
		? Buffer.from(bitcoin.parent.root).toString('hex')
		: 'none';
}

/** The restore check of a channel on `store` (SS refuseRecordedRepair): 'ok' or 'throws: <text>'. */
export function restoreRefusal(store: SqliteStorage, id: string): string {
	const keyed = store as unknown as {
		db: unknown;
		encryptionKey?: Buffer;
		walletIdentity?: string;
	};
	return outcome(() =>
		(
			SqliteStorageClass as unknown as {
				refuseRecordedRepair(...a: unknown[]): void;
			}
		).refuseRecordedRepair(
			keyed.db,
			deviceAuthority(store),
			id,
			keyed.encryptionKey,
			keyed.walletIdentity
		)
	);
}

/**
 * v1.2 item 1(b): in a later conversion's window (released, not locked),
 * side G's depth follows record 1, the parent, by record 1's gate: record
 * 1 off (neither at depth nor observed) gives the gate false, at depth
 * true. The opening and the candidate are off throughout, so neither can
 * decide. Record 1's view is put back after.
 */
export function expectParentGate(
	r: ILockRun,
	r2: ILockRun,
	gate: DepthGate,
	label: string
): void {
	const G = r2.G;
	const record1 = r.cand;
	setFundingDepth(r2, G, r2.p.fundingTxid, false);
	setFundingDepth(r2, G, r2.cand, false);
	setFundingDepth(r2, G, record1, false);
	expect(
		depthGates(r2, G),
		label + ": G's depth with record 1 off depth, by record 1's gate"
	).to.deep.equal([[gate, false]]);
	setFundingDepth(r2, G, record1, true);
	expect(
		depthGates(r2, G),
		label + ": G's depth with record 1 at depth, by record 1's gate"
	).to.deep.equal([[gate, true]]);
	setFundingDepth(r2, G, r2.p.fundingTxid, true);
	r2.p.managers[G].observeFinalFunding(r2.p.id, record1, r.height, false);
}

export { PAIR_HEIGHT, settleLong };
