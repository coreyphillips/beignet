/**
 * #2151 Step 6d: the shared set-up of the bump tests. A cancel pair
 * (6c1's `cancelPair`) whose hosts describe the giver's change paying the
 * stub coins' key (`bumpable`), so the stub's member 16 can sign a child
 * of it; the children the cases build; and the readers they compare.
 *
 * Every new source member is reached through a narrow cast, so on the
 * base a case fails at the step that names the member ("not implemented:
 * ..."), not at load. Names the contract leaves open are chosen here, in
 * one place:
 * - the manager's public `bumpConversion(channelId: Buffer, options?:
 *   { feeratePerKw?: number })` (section 4) answers section 5's result
 *   without `broadcastOk` and `broadcastError`, and throws its refusal's
 *   text; the node's `bumpConversion(channelId, options)` adds them;
 * - the branch readers gain `recordConversionBumped(id, digest, {
 *   transaction, fee, feeratePerKw })`, false for an identical repeat, and
 *   `conversionBumped(id, digest)`, the same shape or undefined (section
 *   3); `conversionRebroadcastState` also answers `child`, the row's
 *   transaction as lowercase hex;
 * - the parser's state gains `bumped: { transaction, fee, feeratePerKw }`;
 * - the release's funding gains `localOutputs` (section 2 as M1 amends it);
 * - member 15's context gains `child` (S4).
 * The texts are the contract's (section 12 as amended by v1.1: M1's
 * noOutput, S8's other reason, N2's walletHeld row), as literals.
 */
import { expect } from 'chai';
import * as bitcoin from 'bitcoinjs-lib';
import * as ecc from '@bitcoinerlab/secp256k1';
import { createHash } from 'crypto';
import type { ChannelManager } from '../../../src/lightning/channel/channel-manager';
import { finalBranchReaders } from '../../../src/lightning/storage/final-branch-readers';
import type { SqliteStorage } from '../../../src/lightning/storage/sqlite-storage';
import type { Scratch } from './channel-type-pairs';
import {
	stubBumpTransaction,
	stubCoinKey,
	stubCoinScript,
	stubSellerCoin,
	type IConversionBumpContext,
	type IConversionBumpSigned,
	type IConversionCancelContext,
	type IConversionCancelSigned,
	type IConversionPair,
	type IPairOptions,
	type IStubCancelInput
} from './conversion-managers';
import type { IConversionDescription } from './conversion-modules';
import { releaseOf } from './conversion-funding';
import { conversionEvents } from './conversion-signing';
import { settleLong, type IExitPair } from './conversion-two-exits';
import { digestOf } from './conversion-revert';
import { factsOf } from './conversion-conflict';
import {
	cancelPair,
	type ICancelPair,
	type ICancelPairOptions
} from './conversion-cancel';

// ---------------------------------------------------------------------------
// Texts (section 12 as amended by v1.1)
// ---------------------------------------------------------------------------

/** The bump's refusals, exact; the three with a suffix end in ': '. */
export const BUMP_TEXTS = {
	notOffered: 'Asset conversion is not offered by this node',
	noMember: 'Asset conversion host cannot bump a conversion',
	noReleased: 'This channel has no released asset conversion to bump',
	reverted: 'Asset conversion was reverted',
	unreadable: 'Asset conversion records cannot be read: ',
	/** N2: the held-set read's own text, the unreadable refusal alone. */
	walletHeld: 'Asset conversion records cannot be read; wallet funding is held',
	notPayer:
		"This side does not pay the conversion's funding fee, so only the peer can bump it",
	/** M1's text. */
	noOutput:
		'This side has no output of the candidate without asset units to bump it with',
	notSigned: 'Asset conversion candidate is not fully signed on this side yet',
	lockOnDisk: 'Asset conversion cannot be bumped once its lock is on disk',
	exitRequested: 'Asset conversion cannot be bumped once an exit is requested',
	closeStarted: 'Asset conversion cannot be bumped once a close started',
	inBlock: 'Asset conversion cannot be bumped: its candidate is in a block',
	closedChannel: 'Asset conversion cannot be bumped on a closed channel',
	cancelled:
		'Asset conversion was cancelled on this side; it reverts once the cancel is 6 blocks deep',
	conflicted:
		'Asset conversion is already conflicted; it reverts once the peer agrees',
	noFeerate: 'Asset conversion requires a feerate estimate',
	notAbove: 'Asset conversion candidate already pays at least that feerate',
	hostFailed: 'Asset conversion host could not sign the bump: ',
	invalid: 'Asset conversion host returned an invalid bump: '
} as const;

/** The invalid bump's reasons (section 12.1 as amended: no replace, S8's other). */
export const BUMP_REASONS = {
	prevouts: 'its prevouts do not match its inputs',
	twice: 'it spends an input twice',
	input: 'it spends an input of the candidate',
	foreign: 'it spends the funding output or a peer output',
	none: "it spends none of this side's candidate outputs",
	another: 'it spends another reserved input',
	/** S8: the child spends only entries of `outputs`. */
	other: "it spends an input other than this side's candidate outputs",
	witness: 'a witness does not verify',
	final: 'it is not final',
	feeBelow: (n: bigint | number): string => 'its fee is below ' + n + ' sats',
	weight: 'its weight is not standard',
	/** The host call's 15 s bound, as the cancel's. */
	timedOut: 'timed out'
} as const;

/** The texts the cases meet from earlier steps. */
export const BUMP_BASE_TEXTS = {
	invalidExits: 'Invalid conversion exits',
	exitsReverted: 'Conversion exits were reverted',
	parentEnded: 'Conversion exits ended by a close of their parent',
	cancelBelow: (n: bigint | number): string =>
		'Asset conversion host returned an invalid cancel: its fee is below ' +
		n +
		' sats',
	cancelFeerate:
		"Asset conversion host returned an invalid cancel: its feerate is not above the candidate's"
} as const;

/**
 * The target the cases bump at, 5,000 sat/kw (20 sat/vB): above the stub
 * candidate's own rate (1,800 sats over about 212 vB plain, 255 vB asset),
 * and within what the giver's change can pay (section 13's cap, S8).
 */
export const BUMP_FEERATE = 5000;

// ---------------------------------------------------------------------------
// The pair
// ---------------------------------------------------------------------------

const tagHash = (tag: string): Buffer =>
	createHash('sha256')
		.update('stub conversion ' + tag)
		.digest();
/** The descriptors of the giver's change: to an asset, and to bitcoin. */
const GIVER_CHANGE = [tagHash('change'), tagHash('giver change')];

/**
 * Section 15's `bumpable(p)`, a `prepare` for `cancelPair`: both hosts'
 * description gives the giver's change the descriptor hash
 * `stubCoinScript().subarray(2)`, so it pays `stubCoinScript()` and the
 * stub key signs a child of it. Both hosts describe the same layout, so
 * the agreement holds. It wraps whatever `describe` the hosts have, so it
 * composes after `twoCoins`.
 */
export function bumpable(p: IConversionPair): void {
	const key = stubCoinScript().subarray(2);
	for (const h of p.hosts) {
		const describe = h.describe;
		h.describe = (ctx, proposals, facts): unknown =>
			Promise.resolve(describe(ctx, proposals, facts)).then(
				(d): IConversionDescription => {
					const out = d as IConversionDescription;
					return {
						...out,
						outputs: out.outputs.map((o) =>
							GIVER_CHANGE.some((t): boolean =>
								Buffer.from(o.descriptorHash).equals(t)
							)
								? { ...o, descriptorHash: Buffer.from(key) }
								: o
						)
					};
				}
			);
	}
}

/**
 * A `prepare` that gives the giver `sats` more: its wallet coin (a stub
 * key coin of 10,000 + `sats`) and its change grow by the same amount, so
 * every balance of the layout holds. Both hosts describe it. A child of
 * that change can then pay for a weight over the standard limit (section
 * 4.4 step 11), which the stub's 10,000-sat coin never could.
 */
export function bigChange(p: IConversionPair, sats: bigint): void {
	for (const h of p.hosts) {
		const describe = h.describe;
		h.describe = (ctx, proposals, facts): unknown =>
			Promise.resolve(describe(ctx, proposals, facts)).then(
				(d): IConversionDescription => {
					const out = d as IConversionDescription;
					const small = stubSellerCoin();
					const big = new bitcoin.Transaction();
					big.version = 2;
					big.addInput(tagHash('big coin input'), 0, 0xfffffffd);
					big.addOutput(
						stubCoinScript(),
						Number(BigInt(small.outs[0].value) + sats)
					);
					return {
						...out,
						inputs: out.inputs.map((i) =>
							i.prevTx && Buffer.from(i.prevTx).equals(small.toBuffer())
								? { ...i, txid: big.getHash(), prevTx: big.toBuffer() }
								: i
						),
						outputs: out.outputs.map((o) =>
							GIVER_CHANGE.some((t): boolean =>
								Buffer.from(o.descriptorHash).equals(t)
							)
								? { ...o, valueSats: o.valueSats + sats }
								: o
						)
					};
				}
			);
	}
}

/** A cancel pair with `bumpable` after any `prepare` of `how`. */
export function bumpPair(
	s: Scratch,
	kind: 'plain' | 'asset',
	options: IPairOptions = {},
	how: ICancelPairOptions = {}
): Promise<ICancelPair> {
	return cancelPair(s, kind, options, {
		...how,
		prepare: (p): void => {
			how.prepare?.(p);
			bumpable(p);
		}
	});
}

// ---------------------------------------------------------------------------
// The new members, by narrow casts
// ---------------------------------------------------------------------------

/** Section 5's result, as the manager answers it (v1.1: no `replaces`). */
export interface IBumpResultView {
	bumped: true;
	repeated: boolean;
	channelId: string;
	candidateTxid: string;
	childTxid: string;
	spends: string[];
	feeSats: number;
	packageFeeSats: number;
	packageSatsPerVbyte: number;
	broadcastOk?: boolean;
	broadcastError?: string;
}

type BumpFn = (
	channelId: Buffer,
	options?: { feeratePerKw?: number }
) => Promise<IBumpResultView>;

/** The manager's `bumpConversion` (section 4), or a throw naming it. */
export function bumpFnOf(m: ChannelManager): BumpFn {
	const fn = (m as unknown as { bumpConversion?: BumpFn }).bumpConversion;
	if (typeof fn !== 'function')
		throw new Error('not implemented: ChannelManager.bumpConversion');
	return fn.bind(m);
}

/** What a bump answered: its result, or its refusal's text. */
export interface IBumpOutcome {
	result?: IBumpResultView;
	error?: string;
}

/**
 * Side i bumps (at `BUMP_FEERATE` unless `options` says otherwise); a
 * missing member rejects with its "not implemented" here. A case may hold
 * the promise across awaits, so on a base without the member its
 * rejection is marked handled here, and awaiting it still throws.
 */
export function bumpOn(
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1,
	options: { feeratePerKw?: number } = { feeratePerKw: BUMP_FEERATE }
): Promise<IBumpOutcome> {
	const run = (async (): Promise<IBumpOutcome> => {
		const fn = bumpFnOf(x.p.managers[i]);
		try {
			return { result: await fn(x.p.channelId, options) };
		} catch (e) {
			return { error: e instanceof Error ? e.message : String(e) };
		}
	})();
	run.catch((): undefined => undefined);
	return run;
}

/** Side i's bump, asserted to go; its result. */
export async function bumped(
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1,
	options: { feeratePerKw?: number } = { feeratePerKw: BUMP_FEERATE }
): Promise<IBumpResultView> {
	const out = await bumpOn(x, i, options);
	expect(out.error, 'side ' + i + "'s bump goes").to.equal(undefined);
	await settleLong(x.p);
	return out.result!;
}

/** The node's `bumpConversion` (section 5), or a throw naming it. */
export function nodeBumpOf(node: object): BumpFn {
	const fn = (node as { bumpConversion?: BumpFn }).bumpConversion;
	if (typeof fn !== 'function')
		throw new Error('not implemented: LightningNode.bumpConversion');
	return fn.bind(node);
}

/** A recorded child, as the reader answers it (section 3). */
export interface IBumpRow {
	transaction: string;
	fee: string;
	feeratePerKw: number;
}

type BumpWriter = (id: string, digest: string, bump: IBumpRow) => boolean;
type BumpReader = (id: string, digest: string) => IBumpRow | undefined;

function readerMember<T>(store: SqliteStorage, name: string): T {
	const readers = finalBranchReaders(store) as unknown as
		| Record<string, unknown>
		| undefined;
	const fn = readers?.[name];
	if (typeof fn !== 'function')
		throw new Error('not implemented: IFinalBranchReaders.' + name);
	return fn as T;
}

/** The private row writer (section 3), or a throw naming it. */
export const bumpWriterOf = (store: SqliteStorage): BumpWriter =>
	readerMember<BumpWriter>(store, 'recordConversionBumped');
/** The private row reader (section 3), or a throw naming it. */
export const bumpReaderOf = (store: SqliteStorage): BumpReader =>
	readerMember<BumpReader>(store, 'conversionBumped');

/** Side i writes a bump row: 'ok: true|false' or 'throws: <message>'. */
export function writeBump(
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1,
	bump: IBumpRow,
	digest = digestOf(x, i)
): string {
	const write = bumpWriterOf(x.p.stores[i]);
	try {
		return 'ok: ' + String(write(x.p.id, digest, bump));
	} catch (e) {
		return 'throws: ' + (e instanceof Error ? e.message : String(e));
	}
}

/** Side i's recorded child through the reader. */
export const readBump = (
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1,
	digest = digestOf(x, i)
): IBumpRow | undefined => bumpReaderOf(x.p.stores[i])(x.p.id, digest);

/** Side i's `conversion-bumped` rows, as written. */
export const bumpRows = (
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1
): Record<string, unknown>[] =>
	conversionEvents(x.p.stores[i], x.p.id)
		.filter((e): boolean => e.kind === 'conversion-bumped')
		.map(
			(e): Record<string, unknown> => ({
				...(e as unknown as Record<string, unknown>)
			})
		);

/** The child side i recorded, decoded. */
export function recordedChild(
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1
): bitcoin.Transaction {
	const rows = bumpRows(x, i);
	expect(rows, 'side ' + i + ' recorded one child').to.have.length(1);
	return bitcoin.Transaction.fromHex(String(rows[0].transaction));
}

/** The strict rebroadcast read's `child` (section 3): undefined on a base without it. */
export function rebroadcastChildOf(
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1,
	digest = digestOf(x, i)
): string | undefined {
	const read = readerMember<
		(id: string, digest: string) => Record<string, unknown>
	>(x.p.stores[i], 'conversionRebroadcastState');
	return read(x.p.id, digest).child as string | undefined;
}

// ---------------------------------------------------------------------------
// The release, the candidate and the host's answers
// ---------------------------------------------------------------------------

/** Side i's release `localOutputs` as written, or undefined (section 2). */
export function localOutputsOf(x: Pick<IExitPair, 'p'>, i: 0 | 1): unknown {
	return (
		releaseOf(x.p.stores[i], x.p.id) as unknown as Record<string, unknown>
	).localOutputs;
}

/** Side i's own signed candidate: the taker's assembled one, the giver's funded row. */
export function signedCandidate(
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1
): bitcoin.Transaction {
	const r = x.p.stores[i].releasedFinalConversions(x.p.id)[0];
	const raw =
		r.funding.role === 'taker' ? r.funding.transaction : (r.funded as string);
	if (!raw)
		throw new Error('fixture: side ' + i + ' holds no signed candidate');
	return bitcoin.Transaction.fromHex(raw);
}

/** The candidate's own fee (its prevouts less its outputs), section 4.4 step 10. */
export function candidateOwnFee(x: Pick<IExitPair, 'p'>, i: 0 | 1): bigint {
	const f = factsOf(x, i);
	return (
		f.values.reduce((a, v): bigint => a + BigInt(v), 0n) -
		f.unsigned.outs.reduce((a, o): bigint => a + BigInt(o.value), 0n)
	);
}

/** The candidate's output `n` as a child input (unsigned when `sign` is false). */
export function candidateOutput(
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1,
	n: number,
	value?: bigint
): IStubCancelInput {
	const unsigned = factsOf(x, i).unsigned;
	return {
		txid: unsigned.getId(),
		vout: n,
		script: Buffer.from(unsigned.outs[n].script),
		value: value ?? BigInt(unsigned.outs[n].value)
	};
}

/** The context's outputs as child inputs. */
export const contextOutputs = (
	ctx: IConversionBumpContext
): IStubCancelInput[] =>
	ctx.outputs.map(
		(o): IStubCancelInput => ({
			txid: ctx.candidateTxid,
			vout: o.outputIndex,
			script: Buffer.from(o.script),
			value: BigInt(o.value)
		})
	);

/** A child over `inputs` at the context's floor, or as `options` say. */
export function childFor(
	ctx: IConversionBumpContext,
	inputs: readonly IStubCancelInput[],
	options: Partial<Parameters<typeof stubBumpTransaction>[1]> = {}
): IConversionBumpSigned {
	return stubBumpTransaction(inputs, {
		candidateFeeSats: BigInt(ctx.candidateFeeSats),
		candidateWeight: ctx.candidate.weight(),
		feeratePerKw: ctx.feeratePerKw,
		...options
	});
}

/** Section 4.4 step 10's floor for `child` against the context. */
export function bumpFloorOf(
	ctx: IConversionBumpContext,
	child: bitcoin.Transaction
): bigint {
	const own = BigInt(child.virtualSize());
	const pkg =
		BigInt(
			Math.ceil(
				(ctx.feeratePerKw * (ctx.candidate.weight() + child.weight())) / 1000
			)
		) - BigInt(ctx.candidateFeeSats);
	return own > pkg ? own : pkg;
}

/** Side i's host answers member 16 with `answer`. */
export function hostBumps(
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1,
	answer: (ctx: IConversionBumpContext) => unknown
): void {
	x.p.hosts[i].signBump = answer;
}

/** Side i's member 16 calls. */
export const bumpCallsOf = (
	x: Pick<IExitPair, 'p'>,
	i: 0 | 1
): IConversionBumpContext[] =>
	x.p.hosts[i]
		.calls('signConversionBump')
		.map((c): IConversionBumpContext => c.args[0] as IConversionBumpContext);

/** The outpoints a transaction spends, as `<txid>:<vout>`. */
export const outpointsOf = (tx: bitcoin.Transaction): string[] =>
	tx.ins.map(
		(i): string => Buffer.from(i.hash).reverse().toString('hex') + ':' + i.index
	);

/** Side i's broadcasts since `mark`, each named: candidate, child (`child` txid), parent, or the txid. */
export function sendsSince(
	x: Pick<IExitPair, 'p' | 'cand' | 'parent'>,
	i: 0 | 1,
	mark: number,
	child?: string
): string[] {
	return x.p.broadcasts[i].slice(mark).map((raw): string => {
		let id: string;
		try {
			id = bitcoin.Transaction.fromBuffer(raw).getId();
		} catch {
			return 'undecodable';
		}
		return id === x.cand
			? 'candidate'
			: id === child
			? 'child'
			: id === x.parent
			? 'parent'
			: id;
	});
}

/** Side i's sends of the candidate and `child` since `mark`, in order. */
export const conversionSendsSince = (
	x: Pick<IExitPair, 'p' | 'cand' | 'parent'>,
	i: 0 | 1,
	mark: number,
	child?: string
): string[] =>
	sendsSince(x, i, mark, child).filter(
		(n): boolean => n === 'candidate' || n === 'child'
	);

/**
 * A signed cancel of the context's reserved inputs with `outputs` stub key
 * outputs and `fee` (N4's larger cancel), each input key-path with
 * SIGHASH_DEFAULT.
 */
export function cancelWithOutputs(
	ctx: IConversionCancelContext,
	outputs: number,
	fee: (tx: bitcoin.Transaction) => bigint
): IConversionCancelSigned {
	const { secret, script } = stubCoinKey();
	const tx = new bitcoin.Transaction();
	tx.version = 2;
	for (const input of ctx.inputs)
		tx.addInput(
			Buffer.from(input.txid, 'hex').reverse(),
			input.vout,
			0xfffffffd
		);
	const total = ctx.inputs.reduce((a, i): bigint => a + BigInt(i.value), 0n);
	for (let n = 0; n < outputs; n++) tx.addOutput(Buffer.from(script), 0);
	const scripts = ctx.inputs.map((i): Buffer => Buffer.from(i.script));
	const values = ctx.inputs.map((i): bigint => BigInt(i.value));
	const sign = (): void => {
		ctx.inputs.forEach((_i, k): void => {
			const hash = tx.hashForWitnessV1(
				k,
				scripts,
				values.map((v): number => Number(v)),
				bitcoin.Transaction.SIGHASH_DEFAULT
			);
			tx.setWitness(k, [Buffer.from(ecc.signSchnorr(hash, secret))]);
		});
	};
	sign();
	const paid = fee(tx);
	const each = (total - paid) / BigInt(outputs);
	tx.outs.forEach((o, n): void => {
		o.value = Number(
			n === 0 ? total - paid - each * BigInt(outputs - 1) : each
		);
	});
	sign();
	return { transaction: tx, prevouts: { scripts, values } };
}
