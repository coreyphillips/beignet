import { Transaction } from 'bitcoinjs-lib';
import { getPerCommitmentPoint } from '../channel/channel-helpers';
import {
	buildFinalOpeningCommitment,
	buildFinalCommitmentView,
	type IFinalCommitmentHtlc,
	type IFinalCommitmentView
} from '../channel/final-opening-commitment';
import type { IFinalOpeningRuntime } from '../channel/final-opening-runtime';
import { derivePrivateKey, deriveRevocationPrivkey } from '../keys/derivation';
import {
	buildTaprootToLocalOutput,
	buildTaprootSecondLevelOutput,
	tweakTaprootKeyPathPrivkey,
	buildTaprootToRemoteOutput,
	type ITaprootLeafSpend
} from '../script/commitment-taproot';
import { signTaprootHtlcLeaf, tapleafHash } from '../script/htlc-taproot';
import { decodeCommitmentSignedMessage } from '../message/channel-commitment';
import { sha256 } from '../crypto/provider';
import type { IFinalFundingReference } from '../channel/final-splice-candidate';
import { attachFeeInputsToZeroFeeHtlcTx } from './sweep';
import { FIXED_OUTPUT_FEE_TIMING, satPerVbyteToSatPerKw } from './types';
import { assetAnchorClaim } from './asset-anchor-child';
import { afterFee, leastFees } from './final-claim-fees';
import { markFinalClose, partsOfCommitment } from './final-close';
import {
	CLAIM_COIN_VBYTES,
	claimCanWait,
	plainExitWorth,
	type IExitWorth
} from './exit-child-price';
import {
	type ClaimAt,
	fundedClaim,
	orGiveBack,
	restingClaim,
	risingClaim,
	type ClaimFee,
	type ClaimWalletCalls,
	type IFinalClaimRules,
	type IGivenBack,
	type IRisingClaim
} from './claim-raise';
import type { IAuxiliaryDualFunding } from '../channel/asset-opening-provider';
import type { IFinalCommitmentType } from '../channel/final-opening-commitment';
import {
	finalBranchReaders,
	type FinalResolutionStates,
	type IFinalChannelFunding
} from '../storage/final-branch-readers';
import { finalDataLoss } from '../storage/final-data-loss';
import {
	finalChannelKeys,
	finalNetworkOf
} from '../storage/final-wallet-network';
import {
	finalSpendBranch,
	hasFinalBranchRows,
	spendsBranch
} from './final-spend-branch';
import { laterCommitment } from './later-commitment';

type AssetClaimBuilder =
	typeof import('./asset-opening-claims').assetOpeningOutputClaims;
type ProfileClaims = import('./asset-htlc-claims').IProfileClaims;

/**
 * The depth at which an offered asset HTLC of the private splice profile
 * ends failed on the chain (#2187 Step 6a, section 4.1): the node's
 * ASSET_FORWARD_FAIL_BACK_DEPTH.
 */
export const ASSET_HTLC_FAIL_BACK_DEPTH = 6;

export interface IFinalOutputClaim {
	outputIndex: number;
	relativeDelay: number;
	absoluteHeight: number;
	/** Absent when the output is uneconomic at the current rate but its spend still settles a payment. */
	tx: Transaction | null;
	/** Builds an asset-preserving payout only once the exact outpoint is spendable. */
	recover?: (
		sponsored?: Transaction,
		at?: ClaimAt
	) => Promise<Transaction | null>;
	/** Asset HTLC proofs must bind a confirmed block and its observed parent. */
	confirmedOnly?: boolean;
	/** The reconstructed local balance output of a dual-funded asset opening. */
	assetBalanceOutput?: boolean;
	/** Recognizes the authorized payout of this balance outpoint after restart. */
	matchesAssetPayout?: (spend: Transaction) => boolean;
	/** Import an exact confirmed terminal payout using its original-device receipt. */
	confirmAssetPayout?: (spend: Transaction) => Promise<boolean>;
	/**
	 * #2360 review SHOULD-1: beside `confirmAssetPayout`, whether a spend is
	 * a payout of this node's by txid; undefined when it cannot tell. Read
	 * only by the watcher's recovered-close verdict.
	 */
	ownAssetPayout?: (spend: Transaction) => boolean | undefined;
	sponsor?: boolean;
	/** What the wallet's coins pay for it, by their number, in place of the pass's rate. */
	sponsorRate?: (coins: number) => number;
	paymentHash?: Buffer;
	htlcId?: bigint;
	/** The depth at which a spend of this offered asset HTLC's output that shows no preimage ends it failed (#2187 Step 6a). */
	failBackDepth?: number;
	/**
	 * A received asset HTLC of the private splice profile on a commitment
	 * that is not revoked (#2187 Step 6b, section 5.1): a spend of its
	 * output ends it, fulfilled with the preimage or failed without, at
	 * `failBackDepth` (6) deep. A revoked commitment's received HTLCs are
	 * not marked: they end failed, absent, 6 deep.
	 */
	received?: true;
	/**
	 * Raises a claim the wallet's coins paid while it waits in the mempool
	 * (#2187 Step 6b2): given the claim as the watcher reads it from the
	 * output's history, the height of the output's transaction and the tip,
	 * the wallet child of the claim's change to broadcast, or null. Called
	 * only for a spend at height 0 or below. A claim with `bid` that pays
	 * from its own output gives its replacement. With `refused` the claim is
	 * one that the server did not take alone, and the child goes with it;
	 * where no such pair was `offered` to a server so far, the last child
	 * stays as it is.
	 */
	raise?: (
		spend: Transaction,
		at: {
			sourceHeight: number;
			tip: number;
			refused?: boolean;
			offered?: boolean;
		}
	) => Promise<Transaction | null>;
	/**
	 * Under mainnet's rules, the claim to send while its output is unspent, at
	 * the rate it has reached, in place of `tx`; null where none is worth it,
	 * and while one without a deadline waits for an estimate.
	 */
	bid?: (at: {
		sourceHeight: number;
		tip: number;
	}) => Promise<Transaction | null>;
	/**
	 * Under mainnet's rules, what goes where the server refused `tx`, a claim
	 * without a deadline: the same at 1 sat/vB above the estimate, whose
	 * decimals the wallet has cut. Null where that costs too much.
	 */
	above?: () => Transaction | null;
	child?: (tx: Transaction, inputIndex: number) => IFinalOutputClaim | null;
	/**
	 * The coins this claim of the private splice profile may still take
	 * from the fee wallet (#2187 Step 6c1, section 1.4): the spend with a
	 * deadline and its child coin, one less once its own coin is kept. Read
	 * when the watcher passes the output.
	 */
	need?: number;
	/**
	 * Marks the end of a claim of the private splice profile (#2187 Step
	 * 6c1, section 2.1): given a spend of its output 6 deep, the coins its
	 * claims hold are released. Throws when the mark is not written; the
	 * watcher calls it again at its next pass.
	 */
	ended?: (spend: Transaction) => void;
	/**
	 * #2187 Step 6c4: a wallet child of this node's anchor on a commitment
	 * of the private splice profile in the mempool (CPFP): given the tip
	 * and the funding output's value, a new child, or the top again, to
	 * broadcast, or null. Called once a pass while the commitment is at
	 * height 0; at a height above, the claim's `ended` marks the end.
	 */
	anchor?: (at: {
		tip: number;
		fundingValue: number;
		/** Under mainnet's rules, the server has just refused the commitment alone. */
		refused?: boolean;
		/** False when the last child never went to a server with it: it does not rise then. */
		offered?: boolean;
		/** The child that went with it before, if the server has not shown it since. */
		went?: string;
		/** Under mainnet's rules, told what keeps the two from a higher rate. */
		waits?: (what: 'coin' | 'fee' | 'server', why: string) => void;
	}) => Promise<Transaction | null>;
}

/** The fee at a rate in sat/vB, or by a rule of its own, which can give none. */
const feeOf = (fee: number | ClaimFee, vsize: number): number =>
	typeof fee === 'number' ? Math.ceil(vsize * fee) : fee(vsize) ?? Infinity;

/**
 * Price the exact witness and destination before signing a wallet-owned
 * leaf. With `whole` (#2187 Step 6b, section 2.1) an output that cannot pay
 * its own fee gives the unsigned template at its whole value, for a wallet
 * coin to pay.
 */
export function finalLeafClaim(
	parent: Transaction,
	index: number,
	outputScript: Buffer,
	leaf: ITaprootLeafSpend,
	privateKey: Buffer,
	destination: Buffer,
	feeRate: number | ClaimFee,
	delay: number,
	height = 0,
	stack: Buffer[] = [],
	whole = false
): IFinalOutputClaim | null {
	const output = parent.outs[index];
	if (
		!output?.script.equals(outputScript) ||
		(typeof feeRate === 'number' && !(Number.isFinite(feeRate) && feeRate > 0))
	)
		return null;
	const tx = new Transaction();
	tx.version = 2;
	tx.locktime = height;
	tx.addInput(parent.getHash(), index, delay);
	tx.addOutput(destination, output.value);
	const tail = [...stack, leaf.script, leaf.controlBlock];
	tx.setWitness(0, [Buffer.alloc(64), ...tail]);
	const amount = afterFee(
		output.value,
		feeOf(feeRate, tx.virtualSize()),
		destination
	);
	if (amount === undefined)
		return whole
			? { outputIndex: index, relativeDelay: delay, absoluteHeight: height, tx }
			: null;
	tx.outs[0].value = amount;
	const digest = tx.hashForWitnessV1(
		0,
		[output.script],
		[output.value],
		Transaction.SIGHASH_DEFAULT,
		tapleafHash(leaf.script, leaf.leafVersion)
	);
	tx.setWitness(0, [signTaprootHtlcLeaf(digest, privateKey), ...tail]);
	return {
		outputIndex: index,
		relativeDelay: delay,
		absoluteHeight: height,
		tx
	};
}

/** Sweep a breached HTLC or its delayed child through the Taproot internal
 * revocation key; with `whole`, as finalLeafClaim's (#2187 Step 6b, 2.1). */
function keyPathClaim(
	parent: Transaction,
	index: number,
	output: { output: Buffer; merkleRoot: Buffer },
	secret: Buffer,
	destination: Buffer,
	feeRate: number | ClaimFee,
	whole = false,
	height = 0
): IFinalOutputClaim | null {
	const coin = parent.outs[index];
	if (!coin?.script.equals(output.output)) return null;
	const tx = new Transaction();
	tx.version = 2;
	tx.locktime = height;
	tx.addInput(parent.getHash(), index, 0xfffffffd);
	tx.addOutput(destination, coin.value);
	tx.setWitness(0, [Buffer.alloc(64)]);
	const amount = afterFee(
		coin.value,
		feeOf(feeRate, tx.virtualSize()),
		destination
	);
	if (amount === undefined)
		return whole
			? { outputIndex: index, relativeDelay: 0, absoluteHeight: 0, tx }
			: null;
	tx.outs[0].value = amount;
	const key = tweakTaprootKeyPathPrivkey(secret, output.merkleRoot);
	const digest = tx.hashForWitnessV1(
		0,
		[coin.script],
		[coin.value],
		Transaction.SIGHASH_DEFAULT
	);
	tx.setWitness(0, [signTaprootHtlcLeaf(digest, key)]);
	return { outputIndex: index, relativeDelay: 0, absoluteHeight: 0, tx };
}

/**
 * Claims for one final channel, by that channel's own kind: a plain channel
 * from the plain builder, an asset channel from the asset builder, and an
 * unknown channel from neither. A wallet that runs both kinds of channel
 * decides per channel, not once per wallet.
 *
 * A channel with a `channel-type` record or a conversion exit is claimed by
 * the branch the commitment spends (#2151 step 2b): the type and era of that
 * funding output decide the builder and its views, and an outpoint the
 * channel never had gives no claim. Every other channel takes today's path
 * after one row count.
 */
export function finalChannelOutputClaims(
	runtime: IFinalOpeningRuntime,
	id: Buffer,
	parent: Transaction,
	destination: Buffer,
	feeRate: number,
	provider: IAuxiliaryDualFunding | undefined,
	trimmed:
		| ((hash: Buffer, htlcId: bigint, preimage?: Buffer) => void)
		| undefined,
	kindOf: (channelId: string) => 'plain' | 'asset' | null,
	builders: {
		plain?: typeof finalOpeningOutputClaims;
		asset?: AssetClaimBuilder;
	} = {},
	branch?: IFinalChannelFunding | null,
	/** A forward's preimage owed on a received HTLC (#2187 Step 1, section 5). */
	owedPreimage?: (hash: Buffer, htlcId: bigint) => Buffer | undefined,
	/** The profile's claim by decision and absent report (#2187 Step 6a, section 3). */
	payments?: ProfileClaims,
	rules?: IFinalClaimRules
): IFinalOutputClaim[] {
	const channelId = id.toString('hex');
	const spend =
		branch !== undefined
			? branch
			: hasFinalBranchRows(runtime.storage, channelId)
			? finalSpendBranch(runtime.storage, channelId, parent)
			: undefined;
	if (spend === null) {
		// On a funding that came after all that the data here has.
		const later = laterCommitment(runtime, channelId, parent);
		return later
			? commitmentClaims(
					runtime,
					channelId,
					parent,
					destination,
					feeRate,
					rules,
					{ ...later, preimageOf: () => undefined }
			  )
			: [];
	}
	// One claim build reads each source of peer secrets once.
	const readers = spend && finalBranchReaders(runtime.storage);
	if (readers)
		return readers.finalPeerSecretScope(() =>
			dispatch(
				spend,
				kindOf,
				builders,
				runtime,
				id,
				parent,
				destination,
				feeRate,
				provider,
				trimmed,
				owedPreimage,
				payments,
				rules
			)
		);
	return dispatch(
		spend,
		kindOf,
		builders,
		runtime,
		id,
		parent,
		destination,
		feeRate,
		provider,
		trimmed,
		owedPreimage,
		payments,
		rules
	);
}

function dispatch(
	spend: IFinalChannelFunding | undefined,
	kindOf: (channelId: string) => 'plain' | 'asset' | null,
	builders: {
		plain?: typeof finalOpeningOutputClaims;
		asset?: AssetClaimBuilder;
	},
	runtime: IFinalOpeningRuntime,
	id: Buffer,
	parent: Transaction,
	destination: Buffer,
	feeRate: number,
	provider: IAuxiliaryDualFunding | undefined,
	trimmed:
		| ((hash: Buffer, htlcId: bigint, preimage?: Buffer) => void)
		| undefined,
	owedPreimage?: (hash: Buffer, htlcId: bigint) => Buffer | undefined,
	payments?: ProfileClaims,
	rules?: IFinalClaimRules
): IFinalOutputClaim[] {
	const kind = spend ? spend.type : kindOf(id.toString('hex'));
	// The branch goes positionally, possibly undefined, so the owed preimage
	// and the profile's claims never land in it (#2187 Step 1, NIT 3).
	if (kind === 'plain')
		return (builders.plain ?? finalOpeningOutputClaims)(
			runtime,
			id,
			parent,
			destination,
			feeRate,
			trimmed,
			spend,
			owedPreimage,
			rules
		);
	if (kind === 'asset')
		return (
			builders.asset ??
			// Loaded on use: the asset builder imports this module's leaf claims.
			(
				require('./asset-opening-claims') as typeof import('./asset-opening-claims')
			).assetOpeningOutputClaims
		)(
			runtime,
			id,
			parent,
			destination,
			feeRate,
			provider,
			trimmed,
			spend,
			payments,
			rules
		);
	return [];
}

/**
 * A channel with a `channel-type` record is claimed by branch (#2151 step
 * 2b): a builder called without a branch gives it no claims, as in step 2a.
 */
export function recordedChannelType(
	storage: IFinalOpeningRuntime['storage'],
	channelId: string
): boolean {
	const records = (
		storage as {
			loadFinalChannelTypeRecords?: (id: string) => readonly unknown[];
		}
	).loadFinalChannelTypeRecords;
	return (
		typeof records === 'function' && records.call(storage, channelId).length > 0
	);
}

/** Rebuild only a journaled commitment, including every eligible output of revoked remote states. */
export function finalOpeningOutputClaims(
	runtime: IFinalOpeningRuntime,
	id: Buffer,
	parent: Transaction,
	destination: Buffer,
	feeRate: number,
	trimmed?: (hash: Buffer, htlcId: bigint, preimage?: Buffer) => void,
	branch?: IFinalChannelFunding,
	/** A forward's preimage owed on a received HTLC (#2187 Step 1, section 5). */
	owedPreimage?: (hash: Buffer, htlcId: bigint) => Buffer | undefined,
	rules?: IFinalClaimRules
): IFinalOutputClaim[] {
	const storage = runtime.storage;
	if (
		!storage.canUpdateFinalCommitments ||
		!Number.isFinite(feeRate) ||
		feeRate <= 0
	)
		return [];
	const channelId = id.toString('hex'),
		session = storage.loadFinalOpeningSession(channelId);
	let ledger: ReturnType<typeof storage.loadFinalResolutionStates>;
	let as: IFinalCommitmentType | undefined;
	let peerSecret:
		| ((s: { height: bigint; point: Buffer }) => Buffer | undefined)
		| undefined;
	let ownRevoked = (_height: bigint): boolean => false;
	if (!branch) {
		if (recordedChannelType(storage, channelId)) return [];
		// Plain channels only: an asset channel is claimed by assetOpeningOutputClaims.
		if (!session || session.assetEvidence) return [];
		ledger = storage.loadFinalResolutionStates(channelId, true);
	} else {
		// A plain branch of any era: its views, its type, and the store's secrets.
		const readers = finalBranchReaders(storage);
		if (
			!session ||
			!readers ||
			branch.type !== 'plain' ||
			!spendsBranch(parent, branch)
		)
			return [];
		if (branch.source === 'conversion') {
			ledger = conversionResolutionStates(
				storage,
				channelId,
				readers.finalConversion(channelId, branch.digest ?? ''),
				'candidate'
			);
			// A candidate branch at N is revoked as the parent's commitments
			// at N are (#2151 Step 6a, v1.1 item 10): the peer's by the store's
			// secret at N, ours once the parent's local height passed N. While
			// a candidate is released no round passes N, and an adopted one is
			// claimed as its record's branch.
			peerSecret = (s): Buffer | undefined =>
				readers.loadFinalPeerSecret(channelId, s.height, s.point).secret ??
				undefined;
			// A failed read counts as unrevoked: our claim is built (v1.5 item 1).
			ownRevoked = (height): boolean =>
				readers.candidateOwnRevoked(channelId, height);
		} else {
			const era = branch.era ?? 0;
			ledger = readers.loadFinalEraResolutionStates(channelId, era);
			// A plain parent's commitment at a conversion's N, which the era's
			// rows do not hold (#2151 Step 5c1, section 2 and v1.2 item 2): a
			// splice writes no plain journal row, so after a splice with no
			// round since, only the conversion's retained parent holds it. It
			// goes through the secret lookup and the revoked check below.
			if (!ledger || !holdsCommitment(ledger, parent)) {
				const retained = conversionResolutionStates(
					storage,
					channelId,
					readers.finalConversionOfParent(
						channelId,
						{ txid: branch.txid, outputIndex: branch.outputIndex },
						parent.getId()
					),
					'parent'
				);
				if (retained) ledger = retained;
			}
			peerSecret = (s): Buffer | undefined =>
				readers.loadFinalPeerSecret(channelId, s.height, s.point).secret ??
				undefined;
			ownRevoked = (height): boolean =>
				readers.finalOwnCommitmentRevoked(channelId, era, height);
		}
		as = readers.finalPlainBranchType(channelId, branch);
		if (!ledger && (branch.source !== 'opening' || session.assetEvidence))
			return [];
	}
	// The exit is not selected here: a commitment is claimed also while the
	// requested exit cannot be (#2363).
	const opening =
		ledger || !storage.loadFinalFundingTransaction(channelId)
			? null
			: storage.loadFinalOpening(channelId);
	if (!ledger && !opening) return [];
	type Resolution = NonNullable<typeof ledger>;
	const openingView = (side: 'local' | 'remote'): Resolution['local'] => {
		const candidate = opening!;
		const terms = session.terms;
		const rootKeys = finalChannelKeys(
			finalNetworkOf(storage),
			runtime.root,
			session.channelKeyIndex
		);
		const point =
			side === 'local'
				? getPerCommitmentPoint(rootKeys.perCommitmentSeed, 0n)
				: Buffer.from(terms.remoteBasepoints.firstPerCommitmentPoint, 'hex');
		const tx = buildFinalOpeningCommitment(candidate, terms, side);
		return {
			height: 0n,
			feeratePerKw: terms.commitmentFeeratePerKw,
			point,
			tx: tx.toBuffer(),
			htlcs: [],
			localBalanceMsat: BigInt(candidate.localContributionSats) * 1000n,
			remoteBalanceMsat: BigInt(candidate.remoteContributionSats) * 1000n,
			secret: undefined,
			commitmentSigned: undefined
		};
	};
	const states: Resolution = ledger ?? {
		candidate: opening!,
		terms: session.terms,
		local: openingView('local'),
		locals: [],
		remote: [openingView('remote')],
		revoked: [],
		preimages: []
	};
	const matches = (s: typeof states.local): boolean =>
		Transaction.fromBuffer(s.tx).getId() === parent.getId();
	const local = (states.locals?.length ? states.locals : [states.local]).find(
		matches
	);
	let state:
		| (typeof states.local & { funding?: IFinalFundingReference })
		| undefined =
		local ?? states.revoked.find(matches) ?? states.remote.find(matches);
	const claimsOf = (
		commitment: Pick<
			IClaimedCommitment,
			'view' | 'holder' | 'point' | 'secret' | 'signatures' | 'later'
		>
	): IFinalOutputClaim[] =>
		commitmentClaims(runtime, channelId, parent, destination, feeRate, rules, {
			...commitment,
			// A received HTLC also takes a preimage owed upstream on it.
			preimageOf: (h) =>
				states.preimages.find((p): boolean =>
					sha256(p).equals(h.paymentHash)
				) ??
				(h.offeredBy === 'peer'
					? owedPreimage?.(h.paymentHash, h.id)
					: undefined)
		});
	if (!state) {
		const known = [states.local, ...states.remote].flatMap((s) => s.htlcs);
		const later = laterCommitment(runtime, channelId, parent, known);
		return later ? claimsOf(later) : [];
	}
	// A branch's peer commitment is revoked when any ledger holds its height's
	// secret; our own commitment revoked since by a later era is never claimed.
	if (local && ownRevoked(state.height)) return [];
	if (!local && peerSecret) {
		const secret = peerSecret(state) ?? state.secret;
		if (secret) state = { ...state, secret };
	}
	const { candidate, terms } = states;
	const view = buildFinalCommitmentView(
		candidate,
		{ ...terms, commitmentFeeratePerKw: state.feeratePerKw },
		local ? 'local' : 'remote',
		state.point,
		state.height,
		state,
		state.htlcs,
		state.funding,
		...(as ? [as] : [])
	);
	if (view.tx.getId() !== parent.getId())
		throw new Error('Final commitment does not match its resolution data');
	// What became of a payment since is not in data that is older than the peer's.
	if (trimmed && !finalDataLoss(storage, channelId)) {
		const offeredOutputs = new Set(
			view.htlcs
				.filter((h) => h.htlc.offeredBy === 'local')
				.map((h) => h.htlc.id)
		);
		for (const htlc of state.htlcs) {
			if (htlc.offeredBy !== 'local' || offeredOutputs.has(htlc.id)) continue;
			const preimage = states.preimages.find((p) =>
				sha256(p).equals(htlc.paymentHash)
			);
			trimmed(htlc.paymentHash, htlc.id, preimage);
		}
	}
	return claimsOf({
		view,
		holder: local ? 'local' : 'remote',
		point: state.point,
		secret: state.secret,
		signatures:
			local?.commitmentSigned &&
			decodeCommitmentSignedMessage(local.commitmentSigned).htlcSignatures
	});
}

/** A signed commitment of a channel, as its claims need it. */
export interface IClaimedCommitment {
	view: IFinalCommitmentView;
	holder: 'local' | 'remote';
	/** The holder's per-commitment point. */
	point: Buffer;
	/** The peer's secret, where it has revoked it. */
	secret?: Buffer;
	/** The peer's signatures for this side's second-level transactions. */
	signatures?: readonly Buffer[];
	/** The preimage of a payment, where this side has it. */
	preimageOf: (htlc: IFinalCommitmentHtlc) => Buffer | undefined;
	/** The data here does not have it (chain/later-commitment.ts). */
	later?: { unknownPayments: number };
	/** It is an asset channel's. */
	asset?: true;
}

/** The claims of every output without units that is this side's on `parent`. */
export function commitmentClaims(
	{ storage, root }: IFinalOpeningRuntime,
	channelId: string,
	parent: Transaction,
	destination: Buffer,
	feeRate: number,
	rules: IFinalClaimRules | undefined,
	commitment: IClaimedCommitment
): IFinalOutputClaim[] {
	const { view, holder, point, secret, signatures, preimageOf } = commitment;
	const { later, asset } = commitment;
	const local = holder === 'local';
	const keys = finalChannelKeys(
		finalNetworkOf(storage),
		root,
		storage.loadFinalOpeningSession(channelId)!.channelKeyIndex
	);
	const delayedKey = derivePrivateKey(
		keys.delayedPaymentBasepointSecret,
		point,
		keys.channelBasepoints.delayedPaymentBasepoint
	);
	const htlcKey = derivePrivateKey(
		keys.htlcBasepointSecret,
		point,
		keys.channelBasepoints.htlcBasepoint
	);
	const revoked =
		secret &&
		deriveRevocationPrivkey(
			keys.revocationBasepointSecret,
			secret,
			keys.channelBasepoints.revocationBasepoint,
			point
		);
	const toLocal = buildTaprootToLocalOutput(
		view.keys.revocationPubkey,
		view.keys.localDelayedPubkey,
		view.toSelfDelay,
		undefined,
		'final'
	);
	const toRemote = buildTaprootToRemoteOutput(
		keys.channelBasepoints.paymentBasepoint,
		undefined,
		'final'
	);
	const second = buildTaprootSecondLevelOutput(
		view.keys.revocationPubkey,
		view.keys.localDelayedPubkey,
		view.toSelfDelay,
		undefined,
		'final'
	);
	const claims: IFinalOutputClaim[] = [];
	const add = (c: IFinalOutputClaim | null): void => {
		if (c) claims.push(c);
	};
	const index = (script: Buffer): number =>
		parent.outs.findIndex((out) => out.script.equals(script));
	const mine = index(local ? toLocal.output : toRemote.output);
	if (local)
		add(
			resting(parent, mine, feeRate, rules, (rest) =>
				finalLeafClaim(
					parent,
					mine,
					toLocal.output,
					toLocal.delay,
					delayedKey,
					destination,
					rest,
					view.toSelfDelay
				)
			)
		);
	else {
		add(
			resting(parent, mine, feeRate, rules, (rest) =>
				finalLeafClaim(
					parent,
					mine,
					toRemote.output,
					toRemote.spend,
					keys.paymentBasepointSecret,
					destination,
					rest,
					1
				)
			)
		);
		if (revoked)
			add(
				rising(
					{
						rules,
						rate: feeRate,
						source: parent,
						index: index(toLocal.output),
						kind: 'second_level_revocation',
						toSelfDelay: view.toSelfDelay
					},
					(fee, height) =>
						finalLeafClaim(
							parent,
							index(toLocal.output),
							toLocal.output,
							toLocal.revoke,
							revoked,
							destination,
							fee,
							0,
							height
						)
				)
			);
	}
	const open: Parameters<typeof plainExitWorth>[2][number][] = [];
	const known = new Set<number>();
	for (const [n, h] of view.htlcs.entries()) {
		const preimage = preimageOf(h.htlc);
		const claim = finalHtlcClaim({
			h,
			parent,
			local,
			revoked,
			delayedKey,
			htlcKey,
			destination,
			feeRate,
			preimage,
			peerSignature: signatures?.[n],
			second,
			toSelfDelay: view.toSelfDelay,
			...(rules && { mainnet: { rules, storage, id: channelId } })
		});
		if (preimage) known.add(h.outputIndex);
		open.push({ htlc: h.htlc, outputIndex: h.outputIndex, claim });
	}
	// The wallet's coins pay for the claims on this side's own commitment, one
	// after the other: first for those that end soon and can pay today's rate,
	// then for the others with a deadline, then for those that can wait, and of
	// each kind for the one that is worth most.
	if (rules && local) {
		type Open = (typeof open)[number];
		const worthOf = ({ outputIndex }: Open): number =>
			parent.outs[outputIndex].value;
		const today = Math.max(feeRate, rules.live ?? 0);
		const turn = (one: Open): number => {
			const { offeredBy, cltvExpiry } = one.htlc;
			if (claimCanWait(one.htlc, rules.forwarded)) return 2;
			const soon =
				offeredBy === 'local' ||
				cltvExpiry - (rules.tip ?? 0) <=
					FIXED_OUTPUT_FEE_TIMING.nearDeadlineBlocks;
			const vsize = (one.claim?.tx?.virtualSize() ?? 0) + CLAIM_COIN_VBYTES;
			return soon && worthOf(one) / 2 >= today * vsize ? 0 : 1;
		};
		open.sort((a, b) => turn(a) - turn(b) || worthOf(b) - worthOf(a));
	}
	for (const { claim } of open) add(claim);
	markFinalClose(claims, {
		...partsOfCommitment({
			view,
			of: local ? 'local' : revoked ? 'revoked' : 'remote',
			paymentBasepoint: keys.channelBasepoints.paymentBasepoint,
			destination,
			least: leastFees(!!rules, feeRate),
			known: ({ outputIndex }) => known.has(outputIndex)
		}),
		...(later && { later }),
		...(asset && { asset })
	});
	if (!rules) return claims;
	// All that a revoked one holds is this side's, and has no deadline before
	// a block has it.
	const worth: IExitWorth = revoked
		? {
				rest: claims.reduce(
					(a, c): number => a + parent.outs[c.outputIndex].value,
					0
				)
		  }
		: plainExitWorth(parent, mine, open, rules.forwarded);
	add(
		assetAnchorClaim({
			storage,
			id: channelId,
			parent,
			match: { view, holder, point },
			keys,
			rate: feeRate,
			payments: rules,
			claims: [],
			mainnet: { rules, worth: () => worth }
		}) ?? null
	);
	return claims;
}

/**
 * The claim that `make` builds of an output without a deadline: at `rate`, or
 * under mainnet's rules at the live rate, once there is one (#2442).
 */
export function resting(
	source: Transaction,
	index: number,
	rate: number,
	rules: IFinalClaimRules | undefined,
	make: (fee: number | ClaimFee) => IFinalOutputClaim | null
): IFinalOutputClaim | null {
	return rules ? restingClaim(rules, source, index, make) : make(rate);
}

/** The claim that `make` builds, under mainnet's rules one that rises while it waits. */
export function rising(
	o: Omit<IRisingClaim, 'rules'> & { rules?: IFinalClaimRules },
	make: (fee: number | ClaimFee, height?: number) => IFinalOutputClaim | null
): IFinalOutputClaim | null {
	const { rules } = o;
	return rules ? risingClaim({ ...o, rules }, make) : make(o.rate);
}

/** Whether `states` hold `parent` as the claim below looks it up: our commitment, or the peer's revoked or current one. */
function holdsCommitment(
	states: NonNullable<FinalResolutionStates>,
	parent: Transaction
): boolean {
	const matches = (s: { tx: Buffer }): boolean =>
		Transaction.fromBuffer(s.tx).getId() === parent.getId();
	return (
		(states.locals?.length ? states.locals : [states.local]).some(matches) ||
		states.revoked.some(matches) ||
		states.remote.some(matches)
	);
}

/**
 * A retained plain branch's views: a pending candidate's, or since #2151
 * Step 5c1 (section 2) a conversion's parent, with its local and remote
 * commitments at the conversion's height, and no revoked state.
 */
function conversionResolutionStates(
	storage: IFinalOpeningRuntime['storage'],
	channelId: string,
	exits: ReturnType<
		NonNullable<ReturnType<typeof finalBranchReaders>>['finalConversion']
	>,
	side: 'parent' | 'candidate'
): ReturnType<typeof storage.loadFinalResolutionStates> {
	const candidate = storage.loadFinalOpening(channelId),
		session = storage.loadFinalOpeningSession(channelId);
	const branch = exits?.[side];
	if (!candidate || !session || !exits || branch?.type !== 'plain') return null;
	const height = BigInt(exits.stateNumber);
	type View = NonNullable<
		ReturnType<typeof storage.loadFinalResolutionStates>
	>['local'];
	const view = (holder: 'local' | 'remote'): View => {
		const r = holder === 'local' ? branch.localRecovery : branch.remoteRecovery;
		return {
			feeratePerKw: r.feeratePerKw,
			height,
			funding: branch.funding,
			point: Buffer.from(r.point, 'hex'),
			tx: Buffer.from(
				holder === 'local' ? branch.localCommitment : branch.remoteCommitment,
				'hex'
			),
			localBalanceMsat: BigInt(r.localBalanceMsat),
			remoteBalanceMsat: BigInt(r.remoteBalanceMsat),
			htlcs: [],
			commitmentSigned: undefined as Buffer | undefined,
			secret: undefined as Buffer | undefined
		};
	};
	const local = view('local');
	return {
		candidate,
		terms: session.terms,
		local,
		locals: [local],
		remote: [view('remote')],
		revoked: [],
		preimages: []
	};
}

export function finalHtlcClaim(params: {
	h: IFinalCommitmentView['htlcs'][number];
	parent: Transaction;
	local: boolean;
	revoked?: Buffer;
	delayedKey: Buffer;
	htlcKey: Buffer;
	destination: Buffer;
	feeRate: number;
	preimage?: Buffer;
	peerSignature?: Buffer;
	second: ReturnType<typeof buildTaprootSecondLevelOutput>;
	toSelfDelay: number;
	/** #2187 Step 6b (2.1): a claim the output cannot pay is the whole template. */
	whole?: boolean;
	/**
	 * #2360: a second-level output of ours that the rate cannot sweep now
	 * is still a child claim, with nothing to build (the profile's rules).
	 */
	keepSecondLevel?: boolean;
	/** For a plain channel under mainnet's rules. */
	mainnet?: {
		rules: IFinalClaimRules;
		storage: IFinalOpeningRuntime['storage'];
		id: string;
	};
	/** What the output of this side's own second-level transaction pays on an asset channel under them. */
	delayedRate?: number;
	/** What it pays there where the server has refused that. */
	aboveRate?: number;
}): IFinalOutputClaim | null {
	const {
		h,
		parent,
		local,
		revoked,
		delayedKey,
		htlcKey,
		destination,
		feeRate,
		preimage,
		peerSignature,
		second,
		toSelfDelay,
		whole = false,
		keepSecondLevel = false,
		mainnet,
		delayedRate = feeRate,
		aboveRate
	} = params;
	const { outputIndex, htlc, tree } = h;
	const offered = htlc.offeredBy === 'local';
	const terms = {
		rules: mainnet?.rules,
		rate: feeRate,
		source: parent,
		index: outputIndex,
		cltvExpiry: htlc.cltvExpiry,
		toSelfDelay,
		...(offered && { htlcId: htlc.id })
	};
	let claim: IFinalOutputClaim | null;
	if (revoked) {
		claim = rising({ ...terms, kind: 'htlc_revocation' }, (fee, height) =>
			keyPathClaim(
				parent,
				outputIndex,
				tree,
				revoked,
				destination,
				fee,
				whole,
				height
			)
		);
	} else if (!offered && !preimage) {
		return null;
	} else if (!local) {
		const leaf = offered ? tree.timeout : tree.success;
		claim = rising(
			{ ...terms, kind: offered ? 'htlc_timeout' : 'htlc_success' },
			(fee, height = 0) =>
				finalLeafClaim(
					parent,
					outputIndex,
					tree.output,
					leaf,
					htlcKey,
					destination,
					fee,
					1,
					offered ? Math.max(height, htlc.cltvExpiry) : height,
					offered ? [] : [preimage!],
					whole
				)
		);
	} else {
		if (!peerSignature)
			throw new Error('Missing authenticated peer HTLC signature');
		const flag = Buffer.of(0x83);
		const remoteSig = Buffer.concat([peerSignature, flag]),
			ours = Buffer.concat([signTaprootHtlcLeaf(h.digest, htlcKey), flag]);
		const child = h.secondLevelTx.clone();
		child.setWitness(0, [
			remoteSig,
			ours,
			...(!offered ? [preimage!] : []),
			h.leaf.script,
			h.leaf.controlBlock
		]);
		const funded = {
			outputIndex,
			relativeDelay: 1,
			absoluteHeight: offered ? htlc.cltvExpiry : 0,
			tx: child,
			sponsor: true
		};
		claim = mainnet
			? fundedClaim(funded, {
					...terms,
					...mainnet,
					kind: offered
						? 'htlc_second_level_timeout'
						: 'htlc_second_level_success'
			  })
			: funded;
	}
	if (!claim) {
		if (!offered && !revoked) return null;
		claim = { outputIndex, absoluteHeight: 0, relativeDelay: 0, tx: null };
	}
	if (offered) {
		claim.paymentHash = htlc.paymentHash;
		if (!revoked) claim.htlcId = htlc.id;
	}
	if (local || revoked)
		claim.child = (spender, inputIndex): IFinalOutputClaim | null => {
			// SIGHASH_SINGLE fixes the delayed output at the spending input's index,
			// including transactions aggregated with other HTLCs and wallet inputs.
			if (
				!spender.outs[inputIndex]?.script.equals(second.output) ||
				spender.outs[inputIndex].value !== parent.outs[outputIndex].value
			)
				return null;
			const delayed = (rest: number | ClaimFee): IFinalOutputClaim | null =>
				finalLeafClaim(
					spender,
					inputIndex,
					second.output,
					second.delay,
					delayedKey,
					destination,
					rest,
					toSelfDelay,
					0,
					[],
					whole
				);
			const built = revoked
				? rising(
						{
							...terms,
							source: spender,
							index: inputIndex,
							kind: 'second_level_revocation'
						},
						(fee, height) =>
							keyPathClaim(
								spender,
								inputIndex,
								second,
								revoked,
								destination,
								fee,
								whole,
								height
							)
				  )
				: resting(spender, inputIndex, delayedRate, mainnet?.rules, delayed);
			if (built && !revoked && aboveRate !== undefined)
				built.above = (): Transaction | null => delayed(aboveRate)?.tx ?? null;
			// #2360: the watcher builds nothing for it, and a recovered close
			// waits for its spend.
			if (built || !keepSecondLevel) return built;
			return {
				outputIndex: inputIndex,
				relativeDelay: revoked ? 0 : toSelfDelay,
				absoluteHeight: 0,
				tx: null
			};
		};
	return claim;
}

/**
 * A zero-fee HTLC spend of a final channel funded by a wallet coin and
 * retained under its template's key, the first record winning. With
 * `record` (#2187 Step 6c2, 4.2: a channel of the private splice profile),
 * each selected coin's previous transaction is written first under its own
 * txid, the first record winning, so the spend's raises can price it,
 * and the smallest kept sponsor coin that pays alone is taken first
 * (#2187 Step 6c3, 1.3). `key` is the record's key, the template's id
 * unless a generation's (#2187 Step 6c3, 2.3 step 3).
 */
export async function sponsorFinalClaim(
	runtime: IFinalOpeningRuntime,
	wallet: Pick<
		ClaimWalletCalls,
		'selectFeeBumpInputs' | 'pledgeTransactionInputs' | 'recheck'
	> | null,
	id: Buffer,
	child: Transaction,
	/** In sat/vB, or by the number of the wallet's coins. */
	rate: number | ((coins: number) => number),
	record?: boolean,
	key = child.getId(),
	/** Under mainnet's rules: who has the coins again where the child is not made. */
	back?: IGivenBack
): Promise<Transaction> {
	const channel = id.toString('hex');
	const retained = runtime.storage.finalSponsoredClaim(channel, key);
	if (retained) {
		await wallet?.pledgeTransactionInputs?.(retained.toString('hex'));
		return Transaction.fromBuffer(retained);
	}
	if (!wallet?.selectFeeBumpInputs)
		throw new Error('No fee wallet available for final HTLC child');
	const rateWith = (coins: number): number =>
		typeof rate === 'number' ? rate : rate(coins);
	const { inputs, changeScript } = await wallet.selectFeeBumpInputs(
		BigInt(Math.ceil(child.virtualSize() * rateWith(1))),
		satPerVbyteToSatPerKw(rateWith(1)),
		{
			confirmedOnly: true,
			excludeTxids: [Buffer.from(child.ins[0].hash).reverse().toString('hex')],
			...(record && { sponsorCoins: 'first' as const })
		}
	);
	return orGiveBack(back, inputs, () => {
		const { tx } = attachFeeInputsToZeroFeeHtlcTx({
			htlcTx: child,
			htlcWitness: child.ins[0].witness,
			walletInputs: inputs,
			changeScript,
			feeratePerVbyte: rateWith(inputs.length)
		});
		wallet.recheck?.(inputs, child.ins[0]);
		if (record)
			for (const input of inputs) {
				const prev = Transaction.fromBuffer(input.prevTx);
				runtime.storage.finalSponsoredClaim(
					channel,
					prev.getId(),
					prev.toHex()
				);
			}
		const raw = runtime.storage.finalSponsoredClaim(channel, key, tx.toHex());
		if (!raw) throw new Error('Could not retain signed final HTLC child');
		return Transaction.fromBuffer(raw);
	});
}
