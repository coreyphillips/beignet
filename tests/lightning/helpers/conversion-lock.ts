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
import { encodeSpliceLockedMessage } from '../../../src/lightning/message/splice';
import { finalBranchReaders } from '../../../src/lightning/storage/final-branch-readers';
import type { SqliteStorage } from '../../../src/lightning/storage/sqlite-storage';
import type { IAssetSpliceAnchor } from '../../../src/lightning/channel/asset-splice-lock';
import type { Scratch } from './channel-type-pairs';
import { typed, type IChannelTypeRecord } from './channel-type-record';
import { attemptEvents, conversionQuiet } from './conversion-attempts';
import {
	eventOf,
	MessageType,
	releaseOf,
	warningsFrom
} from './conversion-funding';
import {
	PAIR_HEIGHT,
	type ConversionHostCallName,
	type IConversionFundingContext,
	type IConversionHostCall,
	type IPairOptions
} from './conversion-managers';
import { method } from './conversion-modules';
import { conversionEvents } from './conversion-signing';
import {
	branchesOf,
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

/** One full adoption: both lock, the giver first, and both confirm. */
export async function adoptBoth(
	r: ILockRun,
	first: 0 | 1 = r.G
): Promise<void> {
	await lockBoth(r, first);
	for (const i of [0, 1] as const) {
		expect(adopted(r, i), 'side ' + i + ' adopted').to.equal(true);
		expect(confirmedRows(r, i), 'side ' + i + ' confirmed').to.have.length(1);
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

export { PAIR_HEIGHT, settleLong };
