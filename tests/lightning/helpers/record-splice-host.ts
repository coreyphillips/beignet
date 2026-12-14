/**
 * #2151 Step 5c2b1, contract section 9: a minimal asset splice host for a
 * converted channel's asset era. It plans a splice-in of
 * `RECORD_SPLICE.delta` sat by the initiator from one stub coin (P2TR key
 * path, signed by `stubCoinWitnesses`), describes, prepares and finalizes
 * it, and builds the exit evidence and the proof receipt.
 *
 * It reads only the context, the views the engine passes and the stored
 * parent member: the member of the latest secured state on the context's
 * old outpoint, which is the record's funding or an adopted in-era child.
 * A real host finds the same parent in its own conversion and round
 * results (contract section 10).
 *
 * It is installed on a conversion pair over the host object each manager
 * runs with, which the managers read at call time (`installRecordSplice`),
 * so the manager's own transport drives it. Every call is logged by name.
 *
 * Fixture traps (section 9): the pair's update host asserts one funding
 * member, so a round while an in-era candidate is pending needs
 * `updateMembers(p, 2)`; and the pair's restart reconnects before
 * `restoreFinalOpeningBroadcasts`, so a splice_locked retransmitted across
 * a restart can be reported once as outside the stored final opening.
 *
 * #2151 Step 5c2b2 (contract v1.1 items 3 and 9): at a record's seed the
 * host answers no HTLC signatures for a seed member's parent (decision 2),
 * and keeps the lookup for a parent that is an in-era child, whose
 * splice's frame carries them. A test may change the exit evidence a side
 * answers (`ExitAnswer`).
 */
import { createHash } from 'crypto';
import { Transaction } from 'bitcoinjs-lib';
import type { AssetSpliceHost } from '../../../src/lightning/channel/asset-splice-transport';
import type {
	IAssetSpliceContext,
	IAssetSpliceDescription
} from '../../../src/lightning/channel/asset-splice-agreement';
import type {
	IAssetSpliceExitEvidence,
	IAssetSpliceHostExitViews
} from '../../../src/lightning/channel/asset-splice-signature-round';
import { buildFinalSpliceCandidate } from '../../../src/lightning/channel/final-splice-candidate';
import { decodeCommitmentSignedMessage } from '../../../src/lightning/message/channel-commitment';
import { createTaprootFundingScript } from '../../../src/lightning/script/funding-taproot';
import {
	assetUpdateFundingMembers,
	type IAssetSpliceExitBranch
} from '../../../src/lightning/storage/asset-splice-exit-proofs';
import type { SqliteStorage } from '../../../src/lightning/storage/sqlite-storage';
import { assetUpdateTestHost } from './asset-splice-update';
import {
	stubCoinScript,
	stubCoinWitnesses,
	type IConversionPair
} from './conversion-managers';

/** The splice every record splice host plans. */
export const RECORD_SPLICE = {
	/** The initiator's contribution, in sat. */
	delta: 10_000n,
	coinSats: 20_500,
	change: 10_000n,
	feeBudget: 500n,
	feerate: 253,
	candidateRoot: Buffer.alloc(32, 43),
	proofs: 'b0c1'
} as const;

/** One stub wallet coin of the initiator, its own by its label. */
export function spliceCoin(label: string): Transaction {
	const tx = new Transaction();
	tx.version = 2;
	tx.addInput(
		createHash('sha256')
			.update('record splice coin ' + label)
			.digest(),
		0,
		0xfffffffd
	);
	tx.addOutput(stubCoinScript(), RECORD_SPLICE.coinSats);
	return tx;
}

/**
 * The stored parent member on `outpoint`: a member of the latest secured
 * state, its round's own or, for an in-era child no round has signed
 * since its splice, the child its receipt at that state adds
 * (`assetUpdateFundingMembers`).
 */
export function parentMember(
	store: SqliteStorage,
	id: string,
	outpoint: IAssetSpliceContext['oldOutpoint']
): IAssetSpliceExitBranch {
	const txid = Buffer.from(outpoint.hash).reverse().toString('hex');
	const committed = store.assetSpliceUpdateHead(id).committed;
	const member = (
		committed ? assetUpdateFundingMembers(store, id, committed) : []
	).find(
		(b): boolean => b.fundingTxid === txid && b.outputIndex === outpoint.index
	);
	if (!member) throw new Error('record splice host: no parent member');
	return JSON.parse(JSON.stringify(member)) as IAssetSpliceExitBranch;
}

type Holder = 'local' | 'remote';

/** The holder's role in the splice: 0 for the initiator's, 1 for the acceptor's. */
const roleOf = (ctx: IAssetSpliceContext, holder: Holder): 0 | 1 =>
	(holder === 'local') === ctx.isInitiator ? 0 : 1;

/**
 * The parent's HTLC signatures of `holder` at the secured state.
 * - A seed member, a member of the record's own state N that a conversion
 *   created, matched by txid and output index: none (contract decision 2;
 *   v1.1 item 9 and the recheck's RN-2).
 * - Any other member of the state: record 65537 of the state's
 *   commitment_signed wire for that member.
 * - A parent that is no member of the state, an in-era child no round has
 *   signed since its splice: a stand-in, which equals the record its
 *   splice's frame carries (the candidate's own stand-in, v1.1 item 3).
 */
function parentHtlcSignatures(
	store: SqliteStorage,
	id: string,
	member: IAssetSpliceExitBranch,
	holder: Holder,
	fallback: string
): string | undefined {
	const head = store.assetSpliceUpdateHead(id).committed;
	const index =
		head?.members.findIndex(
			(b): boolean =>
				b.fundingTxid === member.fundingTxid &&
				b.outputIndex === member.outputIndex
		) ?? -1;
	if (
		index >= 0 &&
		head!.height === store.loadFinalChannelTypeRecords(id).at(-1)?.stateNumber
	)
		return undefined;
	const wire =
		index < 0
			? undefined
			: (holder === 'local' ? head!.peerCommitments : head!.localCommitments)[
					index
			  ];
	if (!wire) return fallback;
	return (
		decodeCommitmentSignedMessage(Buffer.from(wire, 'hex'), {
			customRecords: true
		})
			.customRecords?.get(65537n)
			?.toString('hex') ?? fallback
	);
}

/** A record splice host's calls, by name, in order. */
export type RecordSpliceCalls = string[];

/** The exit evidence a record splice host answers in `verifySpliceExits`. */
export type RecordSpliceExits = Record<
	'parent' | 'candidate',
	Record<Holder, IAssetSpliceExitEvidence>
>;

/**
 * A change a test makes to the exit evidence one side's host answers
 * (#2151 Step 5c2b2, M3): it gets the host's own answer and returns the
 * answer sent to the engine.
 */
export type ExitAnswer = (exits: RecordSpliceExits) => RecordSpliceExits;

/**
 * The host of one side over `store`, splicing in from `coin`; `answer`
 * changes its `verifySpliceExits` answer. The child's funding output
 * follows its change output (serial ids 4 and 6), so it is at index 1;
 * with `fundingFirst` it comes first (serial ids 4 and 6 swapped), at
 * index 0, the index of a conversion's funding output (#2151 Step 5c2b2,
 * the survivors Q10 and R4).
 */
export function recordSpliceHost(
	store: SqliteStorage,
	id: string,
	coin: Transaction,
	calls: RecordSpliceCalls = [],
	answer?: ExitAnswer,
	fundingFirst = false
): AssetSpliceHost {
	let depth = 0;
	const plan = (
		ctx: IAssetSpliceContext,
		keys: readonly [Buffer, Buffer]
	): {
		m: IAssetSpliceExitBranch;
		parent: Transaction;
		value: bigint;
		inputs: Parameters<typeof buildFinalSpliceCandidate>[1];
		outputs: Parameters<typeof buildFinalSpliceCandidate>[2];
	} => {
		const m = parentMember(store, id, ctx.oldOutpoint);
		const parent = Transaction.fromHex(m.funding.fundingTxHex);
		const value = BigInt(parent.outs[m.outputIndex].value);
		type Output = Parameters<typeof buildFinalSpliceCandidate>[2][number];
		const change = (serialId: bigint): Output => ({
			serialId,
			scriptPubkey: stubCoinScript(),
			amountSats: RECORD_SPLICE.change
		});
		const funding = (serialId: bigint): Output => ({
			serialId,
			scriptPubkey: createTaprootFundingScript(
				keys[0],
				keys[1],
				undefined,
				RECORD_SPLICE.candidateRoot
			).p2trOutput,
			amountSats: value + RECORD_SPLICE.delta
		});
		return {
			m,
			parent,
			value,
			inputs: [
				{
					serialId: 0n,
					prevTxid: parent.getHash(),
					prevOutputIndex: m.outputIndex,
					sequence: 0xfffffffd,
					isShared: true
				},
				{
					serialId: 2n,
					prevTxid: coin.getHash(),
					prevTx: coin.toBuffer(),
					prevOutputIndex: 0,
					sequence: 0xfffffffd
				}
			],
			outputs: fundingFirst
				? [funding(4n), change(6n)]
				: [change(4n), funding(6n)]
		};
	};
	const leaves = (
		ctx: IAssetSpliceContext,
		m: IAssetSpliceExitBranch,
		holder: Holder,
		candidate: boolean
	): IAssetSpliceExitEvidence => {
		const r = holder === 'local' ? m.localRecovery : m.remoteRecovery;
		const stand = '120' + roleOf(ctx, holder);
		const htlcSignatures =
			ctx.stateNumber > 0n
				? candidate
					? stand
					: parentHtlcSignatures(store, id, m, holder, stand)
				: undefined;
		return {
			toLocal: r.toLocal!,
			toRemote: r.toRemote!,
			proofs: candidate
				? 'c' + (1 + roleOf(ctx, holder))
				: holder === 'local'
				? m.localProofs
				: m.remoteProofs,
			htlcs: [],
			...(htlcSignatures !== undefined && { htlcSignatures })
		};
	};
	const evidence = (ctx: IAssetSpliceContext): RecordSpliceExits => {
		const m = parentMember(store, id, ctx.oldOutpoint);
		const of = (
			candidate: boolean
		): Record<Holder, IAssetSpliceExitEvidence> => ({
			local: leaves(ctx, m, 'local', candidate),
			remote: leaves(ctx, m, 'remote', candidate)
		});
		return { parent: of(false), candidate: of(true) };
	};
	const host = {
		proposeSplice: async (ctx: IAssetSpliceContext): Promise<Buffer> =>
			Buffer.from([75 + (ctx.isInitiator ? 0 : 1)]),
		spliceContribution: (ctx: IAssetSpliceContext): bigint =>
			ctx.isInitiator ? RECORD_SPLICE.delta : 0n,
		abandonSplice: async (): Promise<void> => undefined,
		describeSplice: async (
			ctx: IAssetSpliceContext,
			_proposals: unknown,
			bitcoin: { fundingKeys: readonly Buffer[]; minimumDepth: number }
		): Promise<unknown> => {
			depth = bitcoin.minimumDepth;
			const p = plan(ctx, [bitcoin.fundingKeys[0], bitcoin.fundingKeys[1]]);
			return {
				inputs: p.inputs.map((i) => ({
					serialId: i.serialId,
					txid: i.prevTxid,
					vout: i.prevOutputIndex,
					sequence: i.sequence,
					isShared: !!i.isShared,
					prevTx: i.prevTx
				})),
				// In serial order; the change output's descriptor is 79, the
				// funding output's 80, whichever comes first.
				outputs: p.outputs.map(
					(o): IAssetSpliceDescription['outputs'][number] => {
						const change = o.scriptPubkey.equals(stubCoinScript());
						return {
							serialId: o.serialId,
							kind: change ? 'change' : 'funding',
							valueSats: o.amountSats,
							descriptorHash: Buffer.alloc(32, change ? 79 : 80)
						};
					}
				),
				movements: [],
				parentBalances: {
					issuances: [
						{
							assetId: Buffer.alloc(32, 76).toString('hex'),
							funding: 20n,
							initiator: 11n,
							acceptor: 9n
						}
					],
					// The secured state's HTLCs, which the parent carries.
					htlcs: (store.assetSpliceUpdateHead(id).committed?.htlcs ?? []).map(
						(h) => ({
							offeredBy:
								(h.offeredBy === 'local') === ctx.isInitiator
									? ('initiator' as const)
									: ('acceptor' as const),
							id: BigInt(h.id),
							paymentHash: h.paymentHash,
							cltvExpiry: h.cltvExpiry,
							amountMsat: BigInt(h.amountMsat),
							allocations: h.allocations.map((a) => ({
								assetId: a.assetId,
								units: BigInt(a.units)
							}))
						})
					)
				},
				feeBudgets: [RECORD_SPLICE.feeBudget, 0n],
				relativeSatoshis: [RECORD_SPLICE.delta, 0n],
				commitmentRecordLimits: [
					[{ type: 65537n, maxBytes: 900 }],
					[{ type: 65537n, maxBytes: 900 }]
				]
			};
		},
		prepareSplice: async (
			ctx: IAssetSpliceContext,
			_proposals: unknown,
			bitcoin: { fundingKeys: readonly Buffer[]; lockTime: number },
			layoutDigest: Buffer
		): Promise<unknown> => {
			const p = plan(ctx, [bitcoin.fundingKeys[0], bitcoin.fundingKeys[1]]);
			const local = Buffer.from(p.m.funding.localFundingPubkey, 'hex'),
				remote = Buffer.from(p.m.funding.remoteFundingPubkey, 'hex');
			const candidate = buildFinalSpliceCandidate(
				{
					parent: p.parent,
					parentIndex: p.m.outputIndex,
					oldLocalKey: ctx.isInitiator ? local : remote,
					oldPeerKey: ctx.isInitiator ? remote : local,
					newLocalKey: bitcoin.fundingKeys[0],
					newPeerKey: bitcoin.fundingKeys[1],
					localIsSpliceInitiator: true,
					localDelta: RECORD_SPLICE.delta,
					peerDelta: 0n,
					localFeeBudget: RECORD_SPLICE.feeBudget,
					feerate: RECORD_SPLICE.feerate,
					dust: 546n,
					locktime: bitcoin.lockTime,
					assetFundingRoots: {
						parent: Buffer.from(p.m.fundingRoot, 'hex'),
						candidate: RECORD_SPLICE.candidateRoot
					}
				},
				p.inputs,
				p.outputs
			);
			const i = ctx.isInitiator ? 0 : 1;
			return {
				digest: Buffer.alloc(32, 77),
				consent: async (): Promise<Buffer> => Buffer.alloc(64, 81 + i),
				authorize: async (): Promise<Buffer> => Buffer.alloc(32, 83 + i),
				finalize: async (): Promise<unknown> => ({
					transaction: candidate.tx.toBuffer(),
					fundingRoot: RECORD_SPLICE.candidateRoot,
					proofDigest: Buffer.alloc(32, 85),
					fundingProofs: Buffer.from(RECORD_SPLICE.proofs, 'hex'),
					layoutDigest
				})
			};
		},
		signSpliceExits: async (ctx: IAssetSpliceContext): Promise<Buffer> =>
			Buffer.of(1 + (ctx.isInitiator ? 0 : 1)),
		signSpliceExitHtlcs: async (ctx: IAssetSpliceContext): Promise<Buffer> =>
			Buffer.of(3 + (ctx.isInitiator ? 0 : 1)),
		verifySpliceExits: async (
			ctx: IAssetSpliceContext
		): Promise<RecordSpliceExits> =>
			answer ? answer(evidence(ctx)) : evidence(ctx),
		retainSpliceExits: async (
			ctx: IAssetSpliceContext,
			views: IAssetSpliceHostExitViews,
			exact: { candidate: Record<Holder, Transaction> }
		): Promise<unknown> => {
			const m = parentMember(store, id, ctx.oldOutpoint);
			const ours = evidence(ctx).candidate;
			const recovery = (holder: Holder): unknown => {
				const v = views.candidate[holder];
				const l = ours[holder];
				const leaf = (
					x: { script: string; leafVersion?: number } | undefined
				): unknown =>
					x ? { script: x.script, leafVersion: x.leafVersion } : null;
				return {
					point: v.point.toString('hex'),
					localBalanceMsat: String(v.localBalanceMsat),
					remoteBalanceMsat: String(v.remoteBalanceMsat),
					ownedOutputIndex:
						(holder === 'local' ? v.outputMap.toLocal : v.outputMap.toRemote) ??
						null,
					toLocal: leaf(l.toLocal as never),
					toRemote: leaf(l.toRemote as never),
					// The view's HTLCs with their outputs; no HTLC carries units.
					htlcs: v.htlcs.map((h) => ({
						id: String(h.id),
						offeredBy: h.offeredBy,
						amountMsat: String(h.amountMsat),
						paymentHash: h.paymentHash.toString('hex'),
						cltvExpiry: h.cltvExpiry,
						outputIndex:
							v.htlcOutputs.find(
								(x) => x.htlc.id === h.id && x.htlc.offeredBy === h.offeredBy
							)?.outputIndex ?? null,
						outputLeaf: null,
						secondLevelLeaf: null
					}))
				};
			};
			const funding = views.candidate.funding;
			return {
				minimumDepth: depth,
				channelId: id,
				finalDigest: views.finalDigest.toString('hex'),
				stateNumber: String(ctx.stateNumber),
				...(ctx.stateNumber > 0n && {
					priorDigest: ctx.priorDigest!.toString('hex')
				}),
				parent: m,
				candidate: {
					minimumDepth: depth,
					funding: { ...funding },
					localRecovery: recovery('local'),
					remoteRecovery: recovery('remote'),
					fundingTxid: Transaction.fromHex(funding.fundingTxHex).getId(),
					outputIndex: funding.fundingOutputIndex,
					fundingRoot: RECORD_SPLICE.candidateRoot.toString('hex'),
					fundingProofs: RECORD_SPLICE.proofs,
					localCommitment: exact.candidate.local.toHex(),
					remoteCommitment: exact.candidate.remote.toHex(),
					localProofs: ours.local.proofs,
					remoteProofs: ours.remote.proofs
				}
			};
		},
		signSpliceFunding: async (
			_ctx: IAssetSpliceContext,
			_digest: Buffer,
			tx: Transaction,
			indices: readonly number[],
			prevouts: { scripts: Buffer[]; values: bigint[] }
		): Promise<Buffer[][]> => stubCoinWitnesses(tx, [...indices], prevouts),
		verifySpliceFunding: async (): Promise<void> => undefined,
		confirmSpliceFunding: async (): Promise<void> => undefined,
		retractSpliceFunding: async (): Promise<void> => undefined
	};
	// Every call but the contribution's is logged by name, in order.
	const logged = host as unknown as Record<
		string,
		(...a: unknown[]) => unknown
	>;
	for (const [name, fn] of Object.entries(logged))
		if (name !== 'spliceContribution')
			logged[name] = (...a: unknown[]): unknown => {
				calls.push(name);
				return fn(...a);
			};
	return host as unknown as AssetSpliceHost;
}

/**
 * Install a record splice host on both sides of `p`, splicing in from a
 * coin of `label`, side i's `verifySpliceExits` answer changed by
 * `answers[i]` when given, the child's funding output first with
 * `fundingFirst`; returns each side's call log. The pair keeps the host
 * across restarts.
 */
export function installRecordSplice(
	p: IConversionPair,
	label: string,
	answers: readonly [ExitAnswer?, ExitAnswer?] = [],
	fundingFirst = false
): [RecordSpliceCalls, RecordSpliceCalls] {
	const coin = spliceCoin(label);
	const calls: [RecordSpliceCalls, RecordSpliceCalls] = [[], []];
	for (const i of [0, 1] as const)
		Object.assign(
			p.dualFunding[i],
			recordSpliceHost(
				p.stores[i],
				p.id,
				coin,
				calls[i],
				answers[i],
				fundingFirst
			)
		);
	return calls;
}

/** The outpoint (`txid:0`) of the coin of `label`, the splice-in's wallet input. */
export const spliceCoinOutpoint = (label: string): string =>
	spliceCoin(label).getId() + ':0';

/**
 * The pair's update host, asserting `members` funding members per round:
 * 2 while an in-era candidate is pending, 1 otherwise (section 9).
 */
export function updateMembers(p: IConversionPair, members: 1 | 2): void {
	for (const i of [0, 1] as const)
		Object.assign(p.dualFunding[i], assetUpdateTestHost(i, [], members), {
			retainAssetUpdatePeerViews: async (): Promise<void> => undefined
		});
}
