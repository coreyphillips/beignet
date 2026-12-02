/**
 * #2151 Step 6b: the shared set-up of the conflict exchange tests. A
 * released pair (conversion-two-exits' `releasedPair`) whose managers each
 * have a fake chain port attached, the frames of the exchange, and the
 * readers the cases compare.
 *
 * Every new source member is reached through a narrow cast or a lazy
 * require, so on the base a case fails at the assertion that names the
 * member ("not implemented: ..."), not at load. Names the contract leaves
 * open are assumed here, in one place:
 * - the new module `src/lightning/channel/asset-conversion-conflict`
 *   exports `attachConversionChain(cm, chain)`, which returns the handle
 *   `{ verdict(id, candidate, conflictTxid, inputIndex, height) }`
 *   (section 1, v1.1 item 5), and the three constants of section 6;
 * - the chain port is `{ watch(id, candidate, input), unwatch(id,
 *   candidate), verify(unsigned, conflictTxid, sharedIndex) }`, `input`
 *   being `{ txid, vout, script, inputIndex }` with the txid in display
 *   order (v1.1 item 12) and the script a Buffer or hex, and `verify`
 *   answering as `ChainWatcher.verifySpliceInputConflict` does;
 * - the manager keeps the exchange as its private `conversionConflict`,
 *   whose `deps.timeoutMs` and `deps.backoffMs` are the test-only deps of
 *   v1.1 item 10, read when a timer is armed, and whose `exchanges` map
 *   holds one entry per (channel, digest) with its `timer` and
 *   `backoffUntil` while either is set (v1.1 item 2);
 * - the manager's dry refusal is its private `revertRefusal(id)` (section
 *   6);
 * - the store's branch readers gain `recordConversionConflict(id, digest,
 *   conflict)` (false for an identical repeat, v1.1 item 15),
 *   `conversionConflict(id, digest)` and the writer's dry checks,
 *   `revertFinalConversionRefusal(id, digest)`, with `conflict` the 6a
 *   `{ txid, inputIndex, height }`.
 * The texts are the contract's (section 10), as literals.
 */
import { expect } from 'chai';
import path from 'path';
import * as bitcoin from 'bitcoinjs-lib';
import type { ChannelManager } from '../../../src/lightning/channel/channel-manager';
import {
	BEIGNET_CUSTOM_MESSAGE_TYPE,
	BeignetCustomSubtype,
	decodeCustomMessage,
	encodeCustomMessage
} from '../../../src/lightning/message/custom';
import {
	decodeSpliceConflict,
	decodeSpliceConflictAck,
	encodeSpliceConflict,
	encodeSpliceConflictAck
} from '../../../src/lightning/message/splice-conflict';
import { finalBranchReaders } from '../../../src/lightning/storage/final-branch-readers';
import type { SqliteStorage } from '../../../src/lightning/storage/sqlite-storage';
import type { Scratch } from './channel-type-pairs';
import {
	fundingPair,
	giverSide,
	kindsOf,
	releaseOf,
	startFunding
} from './conversion-funding';
import {
	PAIR_HEIGHT,
	stubTwoCoinDescription,
	type IConversionPair,
	type IPairOptions,
	type IWireMessage
} from './conversion-managers';
import { conversionEvents } from './conversion-signing';
import {
	branchesOf,
	releasedPair,
	settleLong,
	watchedAsset,
	type IExitPair
} from './conversion-two-exits';
import { digestOf } from './conversion-revert';
import { lockRun, type ILockRun } from './conversion-lock';

// ---------------------------------------------------------------------------
// Texts (section 10, as amended)
// ---------------------------------------------------------------------------

/** The new texts of section 10, exact (v1.1 item 1 drops `mismatch`). */
export const CONFLICT_TEXTS = {
	unknown: 'Asset conversion candidate is not released here',
	shared: 'Asset conversion conflict names the shared input',
	notInput: 'Asset conversion conflict names no input of the candidate',
	noChain: 'Asset conversion cannot verify a conflict without a chain backend',
	chainFailed: 'Asset conversion conflict check failed: ',
	notDeep: 'Asset conversion conflict is not confirmed at depth here',
	conflicted:
		'Asset conversion funding was spent elsewhere; asking the peer to revert',
	reverted: 'Asset conversion reverted: its funding was spent elsewhere',
	refused: 'Asset conversion peer did not revert: ',
	cannotRevert: 'Asset conversion peer reverted, but this side cannot: ',
	lockedReverted: 'Asset conversion peer reports a reverted candidate as locked'
} as const;

/** The texts the exchange passes through or meets (ACT's and 6a's). */
export const CONFLICT_BASE_TEXTS = {
	unreadable: 'Asset conversion records cannot be read: ',
	invalidExits: 'Invalid conversion exits',
	releasedUpdate:
		'Peer updated a channel whose asset conversion funding is released',
	unanswered:
		'Asset conversion funding is unanswered; the channel stays quiet until the conversion is cancelled',
	unknownCandidate: 'Asset conversion candidate is not funded here',
	notReestablished: 'Reestablish does not match the first funding candidate',
	unknownFunding: 'Asset reconnect announced an unknown funding',
	notReleased: 'Conversion exits were not released'
} as const;

/** The three constants of section 6. */
export const CONFLICT_CONSTANTS = {
	CONVERSION_CONFLICT_TIMEOUT_MS: 60_000,
	CONVERSION_CONFLICT_BACKOFF_MS: 600_000,
	CONVERSION_CONFLICT_REFUTATION_TTL_MS: 30_000
} as const;

// ---------------------------------------------------------------------------
// The module and its chain port
// ---------------------------------------------------------------------------

/** One input watch as the port is asked for it. */
export interface IConversionChainInput {
	txid: string;
	vout: number;
	script: Buffer | string;
	inputIndex: number;
}

/** What `verify` answers (`ChainWatcher.verifySpliceInputConflict`'s shape). */
export type ConflictVerdict = {
	inputIndex: number;
	height: number;
	depth: number;
} | null;

/** The chain port of section 1. */
export interface IConversionChainPort {
	watch(id: string, candidate: string, input: IConversionChainInput): void;
	unwatch(id: string, candidate: string): void;
	verify(
		unsigned: string,
		conflictTxid: string,
		sharedIndex: number
	): Promise<ConflictVerdict>;
}

/** The handle `attachConversionChain` returns (v1.1 item 5). */
export interface IConversionChainHandle {
	verdict(
		id: string,
		candidate: string,
		conflictTxid: string,
		inputIndex: number,
		height: number
	): void;
}

interface IConflictModule {
	attachConversionChain(
		cm: ChannelManager,
		chain: IConversionChainPort
	): IConversionChainHandle;
	CONVERSION_CONFLICT_TIMEOUT_MS?: number;
	CONVERSION_CONFLICT_BACKOFF_MS?: number;
	CONVERSION_CONFLICT_REFUTATION_TTL_MS?: number;
}

const MODULE = path.join(
	__dirname,
	'..',
	'..',
	'..',
	'src',
	'lightning',
	'channel',
	'asset-conversion-conflict'
);
const NOT_MODULE =
	'not implemented: src/lightning/channel/asset-conversion-conflict';

/** ACC (section 1), or a throw naming it while it does not exist. */
export function conflictModule(): IConflictModule {
	let mod: IConflictModule;
	try {
		mod = require(MODULE) as IConflictModule;
	} catch (error) {
		const e = error as NodeJS.ErrnoException;
		if (e?.code === 'MODULE_NOT_FOUND' && String(e.message).includes(MODULE))
			throw new Error(NOT_MODULE);
		throw error;
	}
	if (typeof mod.attachConversionChain !== 'function')
		throw new Error('not implemented: attachConversionChain');
	return mod;
}

/** A watch the port holds, its script as hex. */
export interface IArmedWatch {
	id: string;
	candidate: string;
	txid: string;
	vout: number;
	script: string;
	inputIndex: number;
}

const scriptHex = (s: Buffer | string): string =>
	Buffer.isBuffer(s) ? s.toString('hex') : String(s);

/**
 * A fake chain port (section 13): it records every watch, unwatch and
 * verify, keeps the live watches, and answers `verify` with `answer`
 * (null by default: not deep). With `forward`, it also passes every call
 * to a real chain watcher's members.
 */
export class FakeChainPort implements IConversionChainPort {
	readonly watches: IArmedWatch[] = [];
	readonly unwatches: { id: string; candidate: string }[] = [];
	readonly verifies: {
		unsigned: string;
		conflictTxid: string;
		sharedIndex: number;
	}[] = [];
	readonly armed = new Map<string, IArmedWatch>();
	answer: (
		unsigned: string,
		conflictTxid: string,
		sharedIndex: number
	) => Promise<ConflictVerdict> = async (): Promise<ConflictVerdict> => null;
	private target?: {
		watch(id: string, candidate: string, input: IArmedWatch): void;
		unwatch(id: string, candidate: string): void;
		verify(
			unsigned: string,
			conflictTxid: string,
			sharedIndex: number
		): Promise<ConflictVerdict>;
	};

	watch(id: string, candidate: string, input: IConversionChainInput): void {
		const w: IArmedWatch = {
			id,
			candidate,
			txid: input.txid,
			vout: input.vout,
			script: scriptHex(input.script),
			inputIndex: input.inputIndex
		};
		this.watches.push(w);
		this.armed.set(id + ':' + candidate + ':' + input.inputIndex, w);
		this.target?.watch(id, candidate, w);
	}

	unwatch(id: string, candidate: string): void {
		this.unwatches.push({ id, candidate });
		for (const [k, w] of [...this.armed])
			if (w.id === id && w.candidate === candidate) this.armed.delete(k);
		this.target?.unwatch(id, candidate);
	}

	verify(
		unsigned: string,
		conflictTxid: string,
		sharedIndex: number
	): Promise<ConflictVerdict> {
		this.verifies.push({ unsigned, conflictTxid, sharedIndex });
		return this.target
			? this.target.verify(unsigned, conflictTxid, sharedIndex)
			: this.answer(unsigned, conflictTxid, sharedIndex);
	}

	/** The live watches of channel `id`, sorted by input index. */
	armedFor(id: string): IArmedWatch[] {
		return [...this.armed.values()]
			.filter((w): boolean => w.id === id)
			.sort((a, b): number => a.inputIndex - b.inputIndex);
	}

	/** Pass every call to `target` from now on, the live watches first. */
	forward(target: NonNullable<FakeChainPort['target']>): void {
		this.target = target;
		for (const w of this.armed.values()) target.watch(w.id, w.candidate, w);
	}
}

/** A verify answer at depth for input `inputIndex` and block `height`. */
export const deep =
	(inputIndex: number, height: number): (() => Promise<ConflictVerdict>) =>
	async (): Promise<ConflictVerdict> => ({ inputIndex, height, depth: 6 });

// ---------------------------------------------------------------------------
// The pair
// ---------------------------------------------------------------------------

export interface IConflictPair extends IExitPair {
	/** Each side's fake port; `undefined` for a side built with none. */
	ports: [FakeChainPort | undefined, FakeChainPort | undefined];
	/** Each side's handle from its latest build (undefined on the base). */
	handles: [
		IConversionChainHandle | undefined,
		IConversionChainHandle | undefined
	];
	/** Why the attach failed on the base, if it did. */
	attachError?: string;
}

/**
 * Pair options that attach `ports[i]` to side i's manager at each build.
 * On the base the attach fails; the pair is still built, and the first
 * case step that needs the handle throws the failure.
 */
export function conflictOptions(
	ports: IConflictPair['ports'],
	handles: IConflictPair['handles'],
	failed: { error?: string },
	extra: IPairOptions = {}
): IPairOptions {
	return {
		...extra,
		built: (manager: ChannelManager, i: 0 | 1): void => {
			extra.built?.(manager, i);
			const port = ports[i];
			if (!port) return;
			try {
				handles[i] = conflictModule().attachConversionChain(manager, port);
			} catch (error) {
				handles[i] = undefined;
				failed.error = error instanceof Error ? error.message : String(error);
			}
		}
	};
}

/**
 * A released pair of `kind` (side 0 starts, the opener gives) with a fake
 * chain port on each side (`withPort[i]` false leaves side i without one).
 */
export async function conflictPair(
	s: Scratch,
	kind: 'plain' | 'asset',
	options: IPairOptions = {},
	withPort: [boolean, boolean] = [true, true],
	prepare?: (p: IConversionPair) => void
): Promise<IConflictPair> {
	const ports: IConflictPair['ports'] = [
		withPort[0] ? new FakeChainPort() : undefined,
		withPort[1] ? new FakeChainPort() : undefined
	];
	const handles: IConflictPair['handles'] = [undefined, undefined];
	const failed: { error?: string } = {};
	const pairOptions = conflictOptions(ports, handles, failed, options);
	let x: IExitPair;
	if (!prepare) x = await releasedPair(s, kind, pairOptions);
	else {
		// releasedPair's steps, with `prepare` before the start.
		const p = await fundingPair(s, kind, pairOptions);
		prepare(p);
		const G = giverSide(p);
		const K = (1 - G) as 0 | 1;
		await startFunding(p, 0);
		for (const i of [G, K])
			expect(kindsOf(p, i), 'side ' + i + ' released').to.include(
				'conversion-released'
			);
		x = { p, kind, G, K, ...branchesOf(p.stores[G], p.id) };
		if (kind === 'asset') for (const i of [G, K]) await watchedAsset(x, i);
	}
	const out: IConflictPair = { ...x, ports, handles };
	Object.defineProperty(out, 'attachError', {
		get: (): string | undefined => failed.error
	});
	return out;
}

/** A lock run (conversion-lock's `lockRun`) with a fake chain port on each side. */
export async function conflictLockRun(
	s: Scratch,
	kind: 'plain' | 'asset',
	options: IPairOptions = {}
): Promise<
	ILockRun & Pick<IConflictPair, 'ports' | 'handles' | 'attachError'>
> {
	const ports: IConflictPair['ports'] = [
		new FakeChainPort(),
		new FakeChainPort()
	];
	const handles: IConflictPair['handles'] = [undefined, undefined];
	const failed: { error?: string } = {};
	const r = await lockRun(
		s,
		kind,
		conflictOptions(ports, handles, failed, options)
	);
	const out = { ...r, ports, handles } as ILockRun &
		Pick<IConflictPair, 'ports' | 'handles' | 'attachError'>;
	Object.defineProperty(out, 'attachError', {
		get: (): string | undefined => failed.error
	});
	return out;
}

/** Both hosts describe the two-coin layout: the taker adds a coin too (D4, v1.1 item 1). */
export function twoCoins(p: IConversionPair): void {
	for (const h of p.hosts)
		h.describe = (ctx, _proposals, facts): unknown =>
			stubTwoCoinDescription(ctx, h.termsFor(ctx), facts);
}

/** Side i's port, asserted present. */
export function portOf(
	x: Pick<IConflictPair, 'ports'>,
	i: 0 | 1
): FakeChainPort {
	const port = x.ports[i];
	if (!port) throw new Error('fixture: side ' + i + ' has no port');
	return port;
}

/** Side i's handle, or a throw naming what is missing. */
export function handleOf(
	x: Pick<IConflictPair, 'handles' | 'attachError'>,
	i: 0 | 1
): IConversionChainHandle {
	const h = x.handles[i];
	if (!h) throw new Error(x.attachError ?? NOT_MODULE);
	return h;
}

// ---------------------------------------------------------------------------
// The release's inputs and a real conflicting transaction
// ---------------------------------------------------------------------------

/** Side i's release funding facts the cases read. */
export interface IReleaseFacts {
	unsigned: bitcoin.Transaction;
	/** The release's `unsigned`, hex, as stored. */
	unsignedHex: string;
	sharedIndex: number;
	localInputs: number[];
	peerInputs: number[];
	scripts: string[];
	values: string[];
}

export function factsOf(x: Pick<IExitPair, 'p'>, i: 0 | 1): IReleaseFacts {
	const f = releaseOf(x.p.stores[i], x.p.id) as unknown as {
		unsigned: string;
		sharedIndex: number;
		localInputs: number[];
		peerInputs: number[];
		scripts: string[];
		values: string[];
	};
	return {
		...f,
		unsigned: bitcoin.Transaction.fromHex(f.unsigned),
		unsignedHex: f.unsigned
	};
}

/** Side i's non-shared input indices, ascending. */
export function inputsOf(x: Pick<IExitPair, 'p'>, i: 0 | 1): number[] {
	const f = factsOf(x, i);
	return [...f.localInputs, ...f.peerInputs]
		.filter((n): boolean => n !== f.sharedIndex)
		.sort((a, b): number => a - b);
}

/** The outpoint (display txid) of the candidate's input `index`. */
export function inputOutpoint(
	x: Pick<IExitPair, 'p'>,
	index: number
): { txid: string; vout: number } {
	const input = factsOf(x, 0).unsigned.ins[index];
	return {
		txid: Buffer.from(input.hash).reverse().toString('hex'),
		vout: input.index
	};
}

/**
 * A real transaction spending the candidate's inputs `indices` (default
 * the first non-shared one) to a new output, so its txid reads differently
 * in the two byte orders (6a's `'c0'.repeat(32)` cannot pin the order).
 */
export function conflictTx(
	x: Pick<IExitPair, 'p'>,
	indices: number[] = [inputsOf(x, 0)[0]],
	salt = 0
): bitcoin.Transaction {
	const f = factsOf(x, 0);
	const tx = new bitcoin.Transaction();
	tx.version = 2;
	let value = 0;
	for (const n of indices) {
		const input = f.unsigned.ins[n];
		tx.addInput(Buffer.from(input.hash), input.index, 0xfffffffd);
		value += Number(f.values[n]);
	}
	tx.addOutput(
		Buffer.from('0014' + 'ab'.repeat(19) + (0x10 + salt).toString(16), 'hex'),
		value - 3000
	);
	indices.forEach((_n, k): void => tx.setWitness(k, [Buffer.alloc(64, k)]));
	expect(
		tx.getId(),
		'fixture: the conflict txid is not byte-symmetric'
	).to.not.equal(Buffer.from(tx.getId(), 'hex').reverse().toString('hex'));
	return tx;
}

/** The conflict's block height (6 deep at `CONFLICT_TIP`), as the watcher reports it (P5). */
export const CONFLICT_HEIGHT = PAIR_HEIGHT + 2;
export const CONFLICT_TIP = CONFLICT_HEIGHT + 5;

/** Side i's watcher reports a verdict through its handle (section 2). */
export function verdictOn(
	x: Pick<IConflictPair, 'p' | 'cand' | 'handles' | 'attachError'>,
	i: 0 | 1,
	conflict: string,
	inputIndex: number,
	height = CONFLICT_HEIGHT,
	candidate = x.cand
): void {
	handleOf(x, i).verdict(x.p.id, candidate, conflict, inputIndex, height);
}

/** Both managers see block `height`, then the link settles. */
export async function blockBoth(
	x: Pick<IExitPair, 'p'>,
	height: number
): Promise<void> {
	for (const m of x.p.managers) m.handleNewBlock(height);
	await settleLong(x.p);
}

/** Side i alone sees block `height`, then the link settles. */
export async function blockOn(
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1,
	height: number
): Promise<void> {
	x.p.managers[i].handleNewBlock(height);
	await settleLong(x.p);
}

// ---------------------------------------------------------------------------
// The frames (subtypes 64 and 65, txids in internal order)
// ---------------------------------------------------------------------------

const internalOf = (display: string): Buffer =>
	Buffer.from(display, 'hex').reverse();
const displayOf = (hash: Buffer): string =>
	Buffer.from(hash).reverse().toString('hex');

export const isRequest = (m: IWireMessage): boolean =>
	m.name === 'custom:' + BeignetCustomSubtype.SPLICE_CONFLICT;
export const isAck = (m: IWireMessage): boolean =>
	m.name === 'custom:' + BeignetCustomSubtype.SPLICE_CONFLICT_ACK;

/** A request as the cases compare it: txids in display order, and the raw ones. */
export interface IRequestView {
	channelId: string;
	candidate: string;
	conflict: string;
	inputIndex: number;
	rawCandidate: string;
	rawConflict: string;
}
export interface IAckView {
	channelId: string;
	candidate: string;
	agreed: boolean;
	reason: string;
	rawCandidate: string;
}

export function readRequest(m: IWireMessage): IRequestView {
	const r = decodeSpliceConflict(decodeCustomMessage(m.payload).payload);
	return {
		channelId: r.channelId.toString('hex'),
		candidate: displayOf(r.spliceTxid),
		conflict: displayOf(r.conflictTxid),
		inputIndex: r.inputIndex,
		rawCandidate: r.spliceTxid.toString('hex'),
		rawConflict: r.conflictTxid.toString('hex')
	};
}
export function readAck(m: IWireMessage): IAckView {
	const a = decodeSpliceConflictAck(decodeCustomMessage(m.payload).payload);
	return {
		channelId: a.channelId.toString('hex'),
		candidate: displayOf(a.spliceTxid),
		agreed: a.agreed,
		reason: a.reason,
		rawCandidate: a.spliceTxid.toString('hex')
	};
}

/** The requests side i put on the link since `mark` (dropped and held ones included). */
export const requestsFrom = (
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1,
	mark = 0
): IRequestView[] =>
	x.p.link.sent
		.slice(mark)
		.filter((m): boolean => m.from === i && isRequest(m))
		.map(readRequest);
/** The acks side i put on the link since `mark`. */
export const acksFrom = (
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1,
	mark = 0
): IAckView[] =>
	x.p.link.sent
		.slice(mark)
		.filter((m): boolean => m.from === i && isAck(m))
		.map(readAck);

/** The custom envelope of a `splice_conflict`. */
export function requestPayload(
	x: Pick<IExitPair, 'p'>,
	candidate: string,
	conflict: string,
	inputIndex: number
): Buffer {
	return encodeCustomMessage(
		BeignetCustomSubtype.SPLICE_CONFLICT,
		encodeSpliceConflict({
			channelId: Buffer.from(x.p.id, 'hex'),
			spliceTxid: internalOf(candidate),
			conflictTxid: internalOf(conflict),
			inputIndex
		})
	);
}
/** The custom envelope of a `splice_conflict_ack`. */
export function ackPayload(
	x: Pick<IExitPair, 'p'>,
	candidate: string,
	agreed: boolean,
	reason = ''
): Buffer {
	return encodeCustomMessage(
		BeignetCustomSubtype.SPLICE_CONFLICT_ACK,
		encodeSpliceConflictAck({
			channelId: Buffer.from(x.p.id, 'hex'),
			spliceTxid: internalOf(candidate),
			agreed,
			reason
		})
	);
}

/** Side `from` sends a request on the link, as its exchange would. */
export function injectRequest(
	x: Pick<IExitPair, 'p'>,
	from: 0 | 1,
	candidate: string,
	conflict: string,
	inputIndex: number
): void {
	x.p.link.inject(
		from,
		BEIGNET_CUSTOM_MESSAGE_TYPE,
		requestPayload(x, candidate, conflict, inputIndex)
	);
}
/** Side `from` sends an ack on the link. */
export function injectAck(
	x: Pick<IExitPair, 'p'>,
	from: 0 | 1,
	candidate: string,
	agreed: boolean,
	reason = ''
): void {
	x.p.link.inject(
		from,
		BEIGNET_CUSTOM_MESSAGE_TYPE,
		ackPayload(x, candidate, agreed, reason)
	);
}

// ---------------------------------------------------------------------------
// Rows, readers and the new private members
// ---------------------------------------------------------------------------

/** Side i's `conversion-conflict` rows, as written. */
export const conflictRows = (
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1
): Record<string, unknown>[] =>
	conversionEvents(x.p.stores[i], x.p.id)
		.filter((e): boolean => e.kind === 'conversion-conflict')
		.map(
			(e): Record<string, unknown> => ({
				...(e as unknown as Record<string, unknown>)
			})
		);

/** The `conversion-conflict` row side i should write. */
export function expectedConflictRow(
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1,
	conflict: string,
	inputIndex: number,
	height = CONFLICT_HEIGHT
): Record<string, unknown> {
	return {
		kind: 'conversion-conflict',
		digest: digestOf(x, i),
		conflictTxid: conflict,
		inputIndex,
		height
	};
}

/** Side i's `conversion-reverted` rows, as `{ conflictTxid, inputIndex, height }`. */
export const revertedRows = (
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1
): Record<string, unknown>[] =>
	conversionEvents(x.p.stores[i], x.p.id)
		.filter((e): boolean => e.kind === 'conversion-reverted')
		.map((e): Record<string, unknown> => {
			const r = e as unknown as Record<string, unknown>;
			return {
				conflictTxid: r.conflictTxid,
				inputIndex: r.inputIndex,
				height: r.height
			};
		});

/** The conflict a revert records, as the 6a hook and writer take it. */
export interface IConflictRecord {
	txid: string;
	inputIndex: number;
	height: number;
}

type ConflictWriter = (
	id: string,
	digest: string,
	conflict: IConflictRecord
) => boolean;
type ConflictReader = (
	id: string,
	digest: string
) => IConflictRecord | undefined;
type DryWriter = (id: string, digest: string) => string | undefined;

function readerMember<T>(store: SqliteStorage, name: string): T {
	const readers = finalBranchReaders(store) as unknown as
		| Record<string, unknown>
		| undefined;
	const fn = readers?.[name];
	expect(fn, 'not implemented: IFinalBranchReaders.' + name).to.be.a(
		'function'
	);
	return fn as T;
}

/** The private row writer (section 2), asserted present. */
export const conflictWriter = (store: SqliteStorage): ConflictWriter =>
	readerMember<ConflictWriter>(store, 'recordConversionConflict');
/** The private row reader (section 2), asserted present. */
export const conflictReader = (store: SqliteStorage): ConflictReader =>
	readerMember<ConflictReader>(store, 'conversionConflict');
/** The SS writer's checks, dry (section 6), asserted present. */
export const dryWriter = (store: SqliteStorage): DryWriter =>
	readerMember<DryWriter>(store, 'revertFinalConversionRefusal');

/** Side i writes the row: 'ok: true|false' or 'throws: <message>'. */
export function writeConflict(
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1,
	conflict: IConflictRecord,
	digest = digestOf(x, i)
): string {
	const write = conflictWriter(x.p.stores[i]);
	try {
		return 'ok: ' + String(write(x.p.id, digest, conflict));
	} catch (e) {
		return 'throws: ' + (e instanceof Error ? e.message : String(e));
	}
}

/**
 * The manager's private dry refusal (section 6), asserted present: its
 * text. Since #2151 Step 6c1 (v1.1 item 6) the member answers `{ kind,
 * text }`; either shape gives the text here, so 6b's pins read the same.
 */
export function revertRefusalOf(
	m: ChannelManager,
	id: string
): string | undefined {
	const fn = (m as unknown as { revertRefusal?: (id: string) => unknown })
		.revertRefusal;
	expect(fn, 'not implemented: ChannelManager.revertRefusal').to.be.a(
		'function'
	);
	const out = fn!.call(m, id);
	if (out && typeof out === 'object') return (out as { text?: string }).text;
	return out as string | undefined;
}

interface IExchangeView {
	timer?: unknown;
	backoffUntil?: unknown;
}
interface IConflictInternals {
	deps: { timeoutMs?: number; backoffMs?: number };
	exchanges: Map<string, IExchangeView>;
}

/** The manager's exchange (`conversionConflict`), asserted present. */
export function conflictInternals(m: ChannelManager): IConflictInternals {
	const c = (m as unknown as { conversionConflict?: IConflictInternals })
		.conversionConflict;
	expect(c, 'not implemented: ChannelManager.conversionConflict').to.be.an(
		'object'
	);
	return c!;
}

/** Shorten side i's request timeout and backoff (v1.1 item 10). */
export function shortenTimers(
	m: ChannelManager,
	timeoutMs: number,
	backoffMs: number
): void {
	const deps = conflictInternals(m).deps;
	deps.timeoutMs = timeoutMs;
	deps.backoffMs = backoffMs;
}

/** The exchange entries of channel `id` that still hold a timer or a backoff. */
export function liveTimers(m: ChannelManager, id: string): string[] {
	const out: string[] = [];
	for (const [k, v] of conflictInternals(m).exchanges)
		if (
			k.startsWith(id) &&
			(v.timer !== undefined || v.backoffUntil !== undefined)
		)
			out.push(k);
	return out;
}

/**
 * Side i's own `local` lock row, written through the branch readers' lock
 * writer with no lock entry sample (v1.2 item 1's second G3 row, as 6a's
 * built states do), at block `PAIR_HEIGHT + 1`.
 */
export function writeLocalLockRow(x: IExitPair, i: 0 | 1): void {
	const store = x.p.stores[i];
	const exits = conversionEvents(store, x.p.id).find(
		(e): boolean => e.kind === 'conversion-exits'
	) as unknown as { candidate: { minimumDepth: number } };
	const readers = finalBranchReaders(store) as unknown as {
		recordFinalConversionLock(
			id: string,
			digest: string,
			event: unknown,
			blockHeight?: number
		): void;
	};
	readers.recordFinalConversionLock(
		x.p.id,
		digestOf(x, i),
		{
			kind: 'local',
			blockHash: 'ab'.repeat(32),
			terms: {
				channelId: x.p.id,
				txid: x.cand,
				outputIndex: x.candIndex,
				finalDigest: digestOf(x, i),
				minimumDepth: exits.candidate.minimumDepth
			}
		},
		PAIR_HEIGHT + 1
	);
}

/** Plant a started simple close on side i, as its own record would read (6a's W4). */
export function plantSimpleClose(x: Pick<IExitPair, 'p'>, i: 0 | 1): void {
	const journal = (
		x.p.stores[i] as unknown as {
			finalJournal(): {
				read(scope: string, id: string): unknown;
				append(scope: string, id: string, head: unknown, event: unknown): void;
			};
		}
	).finalJournal();
	journal.append('simple-close', x.p.id, journal.read('simple-close', x.p.id), {
		requestedScript: '0014' + '22'.repeat(20)
	});
}

/** Side i's reports since `mark`. */
export const reportsSince = (
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1,
	mark: number
): string[] => x.p.errors[i].slice(mark);

/** How often side i reported exactly `text` since `mark`. */
export const countOf = (
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1,
	text: string,
	mark = 0
): number => reportsSince(x, i, mark).filter((e): boolean => e === text).length;

/** Each side's reports, recycles and sent-message count right now. */
export function marksNow(x: Pick<IExitPair, 'p'>): {
	errors: [number, number];
	recycled: [number, number];
	sent: number;
} {
	return {
		errors: [x.p.errors[0].length, x.p.errors[1].length],
		recycled: [x.p.recycled[0].length, x.p.recycled[1].length],
		sent: x.p.link.sent.length
	};
}
