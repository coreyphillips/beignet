/**
 * #2151 Step 6c1: the shared set-up of the cancel tests. A released pair
 * (6b's `conflictPair` shape) whose managers each have a chain port with
 * the timeout's `find` and the added inputs' `fetch`, the signed cancels
 * the host stub returns (P6's `cancelOf`) and their invalid variants, and
 * the readers the cases compare.
 *
 * Every new source member is reached through a narrow cast, so on the
 * base a case fails at the step that names the member ("not implemented:
 * ..."), not at load. Names the contract leaves open are assumed here, in
 * one place:
 * - the manager's public `cancelConversion(channelId: Buffer, options?:
 *   { feeratePerKw?: number })` (section 3) answers section 4's result
 *   without `broadcastOk` and `broadcastError` (v1.1 item 17), and throws
 *   its refusal's text;
 * - the node's `cancelConversion(channelId, options)` adds them, reading
 *   only `channelManager`, `storage`, `chainWatcher` and `_chainBackend`;
 * - the manager's private `revertRefusal(id)` answers `{ kind, text }`
 *   (v1.1 item 6), and its private `revertChecks(id)` is the hook's own
 *   check, whose unexpected throw is the `other` kind;
 * - the branch readers gain `recordConversionCancelled(id, digest, {
 *   transaction, cause, fee })`, false for an identical repeat, and
 *   `conversionCancelled(id, digest)`, `{ transaction, cause, fee }` or
 *   undefined, the transaction as lowercase hex and the fee a decimal
 *   string (section 2, v1.3 item 4);
 * - the parser's state gains `cancelled: { transaction, cause, fee }`;
 * - the chain port gains `find(candidate, parent, script)` and
 *   `fetch(txid)` (v1.1 items 1 and 8), each optional.
 * The texts are the contract's (section 9 as amended), as literals.
 */
import { expect } from 'chai';
import * as bitcoin from 'bitcoinjs-lib';
import { createHash } from 'crypto';
import type { ChannelManager } from '../../../src/lightning/channel/channel-manager';
import { finalBranchReaders } from '../../../src/lightning/storage/final-branch-readers';
import type { SqliteStorage } from '../../../src/lightning/storage/sqlite-storage';
import type { Scratch } from './channel-type-pairs';
import {
	conversionDeps,
	PAIR_HEIGHT,
	stubCancelTransaction,
	stubCoinScript,
	type IConversionCancelContext,
	type IConversionCancelSigned,
	type IConversionPair,
	type IPairOptions,
	type IStubCancelInput
} from './conversion-managers';
import {
	fundingPair,
	giverSide,
	kindsOf,
	startFunding
} from './conversion-funding';
import { conversionEvents } from './conversion-signing';
import {
	branchesOf,
	candidateTx,
	settleLong,
	watchedAsset,
	type IExitPair
} from './conversion-two-exits';
import { digestOf } from './conversion-revert';
import {
	conflictOptions,
	factsOf,
	FakeChainPort,
	type IConflictPair
} from './conversion-conflict';

// ---------------------------------------------------------------------------
// Texts (section 9, v1.1 items 11, 20 and 21, v1.2 item 4)
// ---------------------------------------------------------------------------

/** The cancel's refusals, exact; the four with a suffix end in ': '. */
export const CANCEL_TEXTS = {
	notOffered: 'Asset conversion is not offered by this node',
	noReleased: 'This channel has no released asset conversion to cancel',
	reverted: 'Asset conversion was reverted',
	unreadable: 'Asset conversion records cannot be read: ',
	noInput:
		'This side added no input to the conversion, so only the peer can cancel it',
	lockOnDisk: 'Asset conversion cannot be cancelled once its lock is on disk',
	exitRequested:
		'Asset conversion cannot be cancelled once an exit is requested',
	closeStarted: 'Asset conversion cannot be cancelled once a close started',
	inBlock: 'Asset conversion cannot be cancelled: its candidate is in a block',
	closedChannel: 'Asset conversion cannot be cancelled on a closed channel',
	conflicted:
		'Asset conversion is already conflicted; it reverts once the peer agrees',
	noChain: 'Asset conversion cannot be cancelled without a chain backend',
	noFeerate: 'Asset conversion requires a feerate estimate',
	hostFailed: 'Asset conversion host could not sign the cancel: ',
	invalid: 'Asset conversion host returned an invalid cancel: '
} as const;

/** The invalid cancel's reasons (section 3 step 4, v1.1 items 8 and 20). */
export const CANCEL_REASONS = {
	prevouts: 'its prevouts do not match its inputs',
	none: "it spends none of this side's reserved inputs",
	shared: 'it spends the shared input or a peer input',
	another: 'it spends another reserved input',
	twice: 'it spends an input twice or an output of the candidate',
	witness: 'a witness does not verify',
	final: 'it is not final',
	feeBelow: (n: bigint | number): string => 'its fee is below ' + n + ' sats',
	feerate: "its feerate is not above the candidate's",
	weight: 'its weight is not standard',
	/** v1.2 item 4: a fetch that throws, after `hostFailed`. */
	fetchFailed: 'its prevouts could not be fetched: ',
	/**
	 * A host call that ends at the 15 s bound with no answer (section 3 step
	 * 3): the contract names no message, so this is chosen here.
	 */
	timedOut: 'timed out'
} as const;

/** The reports (section 9, as 6b's: the manager's `error` event). */
export const CANCEL_REPORTS = {
	cancelled:
		'Asset conversion cancelled; the channel reverts once the cancel is 6 blocks deep',
	timeoutCancel:
		'Asset conversion funding is unanswered and not on chain; cancelling it',
	cancelLost: 'Asset conversion cancel lost: its candidate is in a block',
	lookupFailed: 'Asset conversion candidate lookup failed: '
} as const;

/** The texts the cases meet from earlier steps. */
export const CANCEL_BASE_TEXTS = {
	invalidExits: 'Invalid conversion exits',
	exitsReverted: 'Conversion exits were reverted',
	unanswered:
		'Asset conversion funding is unanswered; the channel stays quiet until the conversion is cancelled',
	takerFunding: 'Asset conversion taker funding is invalid: ',
	/** Section 8: the new cooperative close refusal. */
	releasedClose:
		'This channel cannot close while its asset conversion funding is released; cancel the conversion or wait for it to confirm',
	/** The close refusal before 6c1, which section 8 replaces. */
	releasedCloseBefore:
		'This channel cannot close while its asset conversion funding is released',
	revertLocked: 'Asset conversion cannot revert once its lock is on disk',
	revertExit: 'Asset conversion cannot revert once an exit is requested',
	revertClosing: 'Asset conversion cannot revert once a close started',
	revertInBlock: 'Asset conversion cannot revert a candidate seen in a block',
	revertClosed: 'Asset conversion cannot revert a closed channel'
} as const;

/** The depth section 4's result names. */
export const REVERTS_AT_DEPTH = 6;

// ---------------------------------------------------------------------------
// The chain port with `find` and `fetch`
// ---------------------------------------------------------------------------

/**
 * 6b's fake port with the timeout's `find` and the added inputs' `fetch`
 * (v1.1 items 1 and 8) and the exchange's `log`. `find` answers
 * `findAnswer` (null by default: absent); `fetch` answers `fetchAnswer`
 * when set, else the transactions offered to it, else null.
 */
export class CancelPort extends FakeChainPort {
	readonly finds: { candidate: string; parent: string; script: string }[] = [];
	readonly fetches: string[] = [];
	readonly logs: { action: string; data: Record<string, unknown> }[] = [];
	readonly offered = new Map<string, Buffer>();
	findAnswer: (
		candidate: string,
		parent: string,
		script: Buffer
	) => Promise<Buffer | null> = async (): Promise<Buffer | null> => null;
	fetchAnswer?: (txid: string) => Promise<Buffer | null>;
	/** While held, a lookup is recorded and waits; `open()` lets it answer. */
	private gate: Promise<void> = Promise.resolve();
	private opener?: () => void;

	async find(
		candidate: string,
		parent: string,
		script: Buffer
	): Promise<Buffer | null> {
		this.finds.push({
			candidate,
			parent,
			script: Buffer.from(script).toString('hex')
		});
		await this.gate;
		if (this.history) return this.fromHistory(candidate, parent);
		return this.findAnswer(candidate, parent, script);
	}

	/**
	 * A script history the lookup reads instead of `findAnswer`, as the
	 * node's own `find` reads it (v1.1 item 1): a listed candidate is
	 * found (its transaction from those offered), the parent listed without
	 * it is an absence, and a history that does not list the parent throws.
	 */
	history?: { txid: string; height: number }[];

	private async fromHistory(
		candidate: string,
		parent: string
	): Promise<Buffer | null> {
		const rows = this.history ?? [];
		if (rows.some((r): boolean => r.txid === candidate))
			return this.offered.get(candidate) ?? null;
		if (!rows.some((r): boolean => r.txid === parent))
			throw new Error('the history does not list the parent');
		return null;
	}

	/** Lookups wait from now on, until `open()`. */
	holdFinds(): void {
		this.gate = new Promise((done): void => {
			this.opener = done;
		});
	}

	/** Waiting and later lookups answer `findAnswer` as it is then. */
	open(): void {
		this.opener?.();
		this.opener = undefined;
		this.gate = Promise.resolve();
	}

	fetch(txid: string): Promise<Buffer | null> {
		this.fetches.push(txid);
		if (this.fetchAnswer) return this.fetchAnswer(txid);
		return Promise.resolve(this.offered.get(txid) ?? null);
	}

	log(action: string, data: Record<string, unknown>): void {
		this.logs.push({ action, data });
	}

	/** `fetch` answers `tx` from now on. */
	offer(tx: bitcoin.Transaction): void {
		this.offered.set(tx.getId(), tx.toBuffer());
	}
}

/** What each side's chain port is: with `find` and `fetch`, 6b's without them, or none. */
export type PortKind = 'cancel' | 'plain' | 'none';

export interface ICancelPair extends IConflictPair {
	ports: [FakeChainPort | undefined, FakeChainPort | undefined];
}

/** How a cancel pair is built. */
export interface ICancelPairOptions {
	ports?: [PortKind, PortKind];
	/** Runs on the funding pair before its start (6b's `twoCoins`, for instance). */
	prepare?: (p: IConversionPair) => void;
	/** The giver's reply timer for every manager the pair builds (ACT's test dep). */
	giverReplyMs?: number;
	/**
	 * The cancel ports' lookups wait from their construction until the case
	 * calls `open()`, so a timer that fires during the set-up meets the
	 * answers and host replies the case sets after it.
	 */
	holdFinds?: boolean;
	/**
	 * The release's shape: both sides released (the default); the taker's
	 * tx_signatures held on the link, so the giver is released and
	 * unfunded; or the giver's dropped, so the taker never releases (P6b).
	 */
	shape?: 'released' | 'taker-held' | 'unreleased';
}

const sleep = (ms: number): Promise<void> =>
	new Promise((done): void => {
		setTimeout(done, ms);
	});

/**
 * A pair of `kind` with a chain port on each side, released as `shape`
 * says (side 0 starts, the opener gives). The ports are attached at every
 * build, as 6b's `conflictPair` attaches them.
 */
export async function cancelPair(
	s: Scratch,
	kind: 'plain' | 'asset',
	options: IPairOptions = {},
	how: ICancelPairOptions = {}
): Promise<ICancelPair> {
	const kinds = how.ports ?? ['cancel', 'cancel'];
	const ports = kinds.map((k): FakeChainPort | undefined =>
		k === 'cancel'
			? new CancelPort()
			: k === 'plain'
			? new FakeChainPort()
			: undefined
	) as ICancelPair['ports'];
	if (how.holdFinds)
		for (const port of ports) if (port instanceof CancelPort) port.holdFinds();
	const handles: IConflictPair['handles'] = [undefined, undefined];
	const failed: { error?: string } = {};
	const pairOptions = conflictOptions(ports, handles, failed, {
		...options,
		built: (manager: ChannelManager, i: 0 | 1): void => {
			options.built?.(manager, i);
			if (how.giverReplyMs !== undefined)
				conversionDeps(manager).giverReplyMs = how.giverReplyMs;
		}
	});
	const p = await fundingPair(s, kind, pairOptions);
	how.prepare?.(p);
	const G = giverSide(p);
	const K = (1 - G) as 0 | 1;
	const shape = how.shape ?? 'released';
	if (shape === 'taker-held') p.link.hold({ from: K, name: 'TX_SIGNATURES' });
	if (shape === 'unreleased')
		p.link.drop((m): boolean => m.from === G && m.name === 'TX_SIGNATURES');
	await startFunding(p, 0);
	if (shape === 'unreleased') {
		await sleep(50);
		await settleLong(p);
		p.link.clearRules();
	}
	const released = shape === 'unreleased' ? [G] : [G, K];
	for (const i of released)
		expect(kindsOf(p, i), 'fixture: side ' + i + ' released').to.include(
			'conversion-released'
		);
	if (shape === 'unreleased')
		expect(kindsOf(p, K), 'fixture: the taker never released').to.not.include(
			'conversion-released'
		);
	const x: IExitPair = { p, kind, G, K, ...branchesOf(p.stores[G], p.id) };
	if (kind === 'asset') for (const i of [G, K]) await watchedAsset(x, i);
	const out: ICancelPair = { ...x, ports, handles };
	Object.defineProperty(out, 'attachError', {
		get: (): string | undefined => failed.error
	});
	return out;
}

/** Side i's port with `find` and `fetch`, asserted. */
export function cancelPortOf(
	x: Pick<ICancelPair, 'ports'>,
	i: 0 | 1
): CancelPort {
	const port = x.ports[i];
	if (!(port instanceof CancelPort))
		throw new Error('fixture: side ' + i + ' has no cancel port');
	return port;
}

// ---------------------------------------------------------------------------
// The new members, by narrow casts
// ---------------------------------------------------------------------------

/** Section 4's result, as the manager answers it. */
export interface ICancelResultView {
	cancelled: true;
	repeated: boolean;
	channelId: string;
	candidateTxid: string;
	cancelTxid: string;
	spends: string[];
	feeSats: number;
	satsPerVbyte: number;
	broadcastOk?: boolean;
	broadcastError?: string;
	revertsAtDepth: number;
}

type CancelFn = (
	channelId: Buffer,
	options?: { feeratePerKw?: number }
) => Promise<ICancelResultView>;

/** The manager's `cancelConversion` (section 3), or a throw naming it. */
export function cancelFnOf(m: ChannelManager): CancelFn {
	const fn = (m as unknown as { cancelConversion?: CancelFn }).cancelConversion;
	if (typeof fn !== 'function')
		throw new Error('not implemented: ChannelManager.cancelConversion');
	return fn.bind(m);
}

/** What a cancel answered: its result, or its refusal's text. */
export interface ICancelOutcome {
	result?: ICancelResultView;
	error?: string;
}

/** Side i cancels; a missing member throws its "not implemented" here. */
export async function cancelOn(
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1,
	options: { feeratePerKw?: number } = {}
): Promise<ICancelOutcome> {
	const fn = cancelFnOf(x.p.managers[i]);
	try {
		return { result: await fn(x.p.channelId, options) };
	} catch (e) {
		return { error: e instanceof Error ? e.message : String(e) };
	}
}

/** Side i's cancel, asserted to go; its result. */
export async function cancelled(
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1,
	options: { feeratePerKw?: number } = {}
): Promise<ICancelResultView> {
	const out = await cancelOn(x, i, options);
	expect(out.error, 'side ' + i + "'s cancel goes").to.equal(undefined);
	await settleLong(x.p);
	return out.result!;
}

/** Section 4's result as the node answers it, with `broadcastOk`. */
type NodeCancelFn = (
	channelId: Buffer,
	options?: { feeratePerKw?: number }
) => Promise<ICancelResultView>;

/** The node's `cancelConversion` (section 4), or a throw naming it. */
export function nodeCancelOf(node: object): NodeCancelFn {
	const fn = (node as { cancelConversion?: NodeCancelFn }).cancelConversion;
	if (typeof fn !== 'function')
		throw new Error('not implemented: LightningNode.cancelConversion');
	return fn.bind(node);
}

/** A dry refusal with its kind (v1.1 item 6). */
export interface IRefusalKind {
	kind: string;
	text: string;
}

/** The manager's `revertRefusal(id)` as `{ kind, text }`, or a throw naming the shape. */
export function refusalKindOf(
	m: ChannelManager,
	id: string
): IRefusalKind | undefined {
	const fn = (m as unknown as { revertRefusal?: (id: string) => unknown })
		.revertRefusal;
	if (typeof fn !== 'function')
		throw new Error('not implemented: ChannelManager.revertRefusal');
	const out = fn.call(m, id);
	if (out === undefined) return undefined;
	if (!out || typeof out !== 'object')
		throw new Error('not implemented: revertRefusal { kind, text }');
	const { kind, text } = out as IRefusalKind;
	return { kind, text };
}

/** A recorded cancel, as the reader answers it; `fee` is its fee in sats, decimal (v1.3 item 4). */
export interface ICancelRow {
	transaction: string;
	cause: 'operator' | 'timeout';
	fee: string;
}

type CancelWriter = (id: string, digest: string, cancel: ICancelRow) => boolean;
type CancelReader = (id: string, digest: string) => ICancelRow | undefined;

function readerMember<T>(store: SqliteStorage, name: string): T {
	const readers = finalBranchReaders(store) as unknown as
		| Record<string, unknown>
		| undefined;
	const fn = readers?.[name];
	if (typeof fn !== 'function')
		throw new Error('not implemented: IFinalBranchReaders.' + name);
	return fn as T;
}

/** The private row writer (section 2), or a throw naming it. */
export const cancelWriterOf = (store: SqliteStorage): CancelWriter =>
	readerMember<CancelWriter>(store, 'recordConversionCancelled');
/** The private row reader (section 2), or a throw naming it. */
export const cancelReaderOf = (store: SqliteStorage): CancelReader =>
	readerMember<CancelReader>(store, 'conversionCancelled');

/** Side i writes a cancel row: 'ok: true|false' or 'throws: <message>'. */
export function writeCancel(
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1,
	cancel: ICancelRow,
	digest = digestOf(x, i)
): string {
	const write = cancelWriterOf(x.p.stores[i]);
	try {
		return 'ok: ' + String(write(x.p.id, digest, cancel));
	} catch (e) {
		return 'throws: ' + (e instanceof Error ? e.message : String(e));
	}
}

/** Side i's recorded cancel through the reader. */
export const readCancel = (
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1,
	digest = digestOf(x, i)
): ICancelRow | undefined => cancelReaderOf(x.p.stores[i])(x.p.id, digest);

/** Side i's `conversion-cancelled` rows, as written. */
export const cancelRows = (
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1
): Record<string, unknown>[] =>
	conversionEvents(x.p.stores[i], x.p.id)
		.filter((e): boolean => e.kind === 'conversion-cancelled')
		.map(
			(e): Record<string, unknown> => ({
				...(e as unknown as Record<string, unknown>)
			})
		);

/** The port's `find`, as the node wires it (v1.1 item 1, v1.2 item 3). */
export type FindFn = (
	candidate: string,
	parent: string,
	script: Buffer
) => Promise<Buffer | null>;

/** A port's `find`, or a throw naming it. */
export function findOf(port: unknown): FindFn {
	const fn = (port as { find?: FindFn } | undefined)?.find;
	if (typeof fn !== 'function')
		throw new Error('not implemented: IConversionChain.find');
	return fn.bind(port);
}

/** A port's `fetch`, or a throw naming it. */
export function fetchOf(
	port: unknown
): (txid: string) => Promise<Buffer | null> {
	const fn = (
		port as { fetch?: (txid: string) => Promise<Buffer | null> } | undefined
	)?.fetch;
	if (typeof fn !== 'function')
		throw new Error('not implemented: IConversionChain.fetch');
	return fn.bind(port);
}

// ---------------------------------------------------------------------------
// The candidate, the cancel and the host's answers
// ---------------------------------------------------------------------------

/** The candidate's whole fee and its vsizes, signed and unsigned (section 3 step 2). */
export function candidateFee(x: IExitPair): {
	fee: bigint;
	vsize: number;
	unsignedVsize: number;
} {
	const f = factsOf(x, x.G);
	const total = f.values.reduce((a, v): bigint => a + BigInt(v), 0n);
	const outs = f.unsigned.outs.reduce(
		(a, o): bigint => a + BigInt(o.value),
		0n
	);
	return {
		fee: total - outs,
		vsize: candidateTx(x).virtualSize(),
		unsignedVsize: f.unsigned.virtualSize()
	};
}

/** The cancel side i recorded, decoded. */
export function recordedCancel(
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1
): bitcoin.Transaction {
	const rows = cancelRows(x, i);
	expect(rows, 'side ' + i + ' recorded one cancel').to.have.length(1);
	return bitcoin.Transaction.fromHex(String(rows[0].transaction));
}

/** Side i's reserved outpoints, as `<txid>:<vout>`, in input order. */
export function reservedOutpoints(x: IExitPair, i: 0 | 1): string[] {
	const f = factsOf(x, i);
	return f.localInputs.map(
		(n): string =>
			Buffer.from(f.unsigned.ins[n].hash).reverse().toString('hex') +
			':' +
			f.unsigned.ins[n].index
	);
}

/** The outpoints a transaction spends, as `<txid>:<vout>`. */
export const spendsOf = (tx: bitcoin.Transaction): string[] =>
	tx.ins.map(
		(i): string => Buffer.from(i.hash).reverse().toString('hex') + ':' + i.index
	);

/** A host coin: one stub-key P2TR output of `value`, distinct per tag, never a candidate input. */
export function hostCoin(tag: string, value: bigint): bitcoin.Transaction {
	const tx = new bitcoin.Transaction();
	tx.version = 2;
	tx.addInput(
		createHash('sha256')
			.update('6c1 host coin ' + tag)
			.digest(),
		0,
		0xfffffffd
	);
	tx.addOutput(stubCoinScript(), Number(value));
	return tx;
}

/** A coin's output 0 as a cancel input, signed by the stub key. */
export const coinInput = (
	coin: bitcoin.Transaction,
	value?: bigint
): IStubCancelInput => ({
	txid: coin.getId(),
	vout: 0,
	script: Buffer.from(coin.outs[0].script),
	value: value ?? BigInt(coin.outs[0].value)
});

/** The context's reserved inputs as cancel inputs. */
export const contextInputs = (
	ctx: IConversionCancelContext
): IStubCancelInput[] =>
	ctx.inputs.map(
		(i): IStubCancelInput => ({
			txid: i.txid,
			vout: i.vout,
			script: Buffer.from(i.script),
			value: BigInt(i.value)
		})
	);

/** A cancel over `inputs` at the context's floor, or as `options` say. */
export function cancelFor(
	ctx: IConversionCancelContext,
	inputs: readonly IStubCancelInput[],
	options: Partial<Parameters<typeof stubCancelTransaction>[1]> = {}
): IConversionCancelSigned {
	return stubCancelTransaction(inputs, {
		candidateFeeSats: BigInt(ctx.candidateFeeSats),
		feeratePerKw: ctx.feeratePerKw,
		...options
	});
}

/** The floor section 3 step 4 checks: the candidate's fee plus 1 sat/vB, and the target feerate. */
export function floorOf(
	ctx: IConversionCancelContext,
	tx: bitcoin.Transaction
): bigint {
	const relay = BigInt(ctx.candidateFeeSats) + BigInt(tx.virtualSize());
	const target = BigInt(Math.ceil((ctx.feeratePerKw * tx.weight()) / 1000));
	return relay > target ? relay : target;
}

/** Side i's host answers member 15 with `answer`, and the calls are counted. */
export function hostAnswers(
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1,
	answer: (ctx: IConversionCancelContext) => unknown
): void {
	x.p.hosts[i].signCancel = answer;
}

/** Side i's member 15 calls. */
export const cancelCallsOf = (
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1
): IConversionCancelContext[] =>
	x.p.hosts[i]
		.calls('signConversionCancel')
		.map(
			(c): IConversionCancelContext => c.args[0] as IConversionCancelContext
		);

/** Side i's broadcasts of `txid` so far. */
export const castsOf = (
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1,
	txid: string
): number =>
	x.p.broadcasts[i].filter((raw): boolean => {
		try {
			return bitcoin.Transaction.fromBuffer(raw).getId() === txid;
		} catch {
			return false;
		}
	}).length;

/** A promise and its settle functions. */
export function held<T>(): {
	promise: Promise<T>;
	resolve: (v: T) => void;
	reject: (e: Error) => void;
} {
	let resolve!: (v: T) => void;
	let reject!: (e: Error) => void;
	const promise = new Promise<T>((ok, fail): void => {
		resolve = ok;
		reject = fail;
	});
	return { promise, resolve, reject };
}

/** Wait until `done()` or `ms` passed, letting the link run. */
export async function until(
	x: Pick<IExitPair, 'p'>,
	done: () => boolean,
	ms = 3000
): Promise<boolean> {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (done()) return true;
		await sleep(10);
		await x.p.settle();
	}
	return done();
}

export { sleep, PAIR_HEIGHT };
