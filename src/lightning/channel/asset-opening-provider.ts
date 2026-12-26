import type { Transaction } from 'bitcoinjs-lib';
import type {
	IOpenChannel2Message,
	IAcceptChannel2Message
} from '../message/dual-funding';
import type { IFinalOpeningCandidate } from '../storage/final-opening-candidate';
import type {
	IFinalOpeningTerms,
	IFinalCommitmentView
} from './final-opening-commitment';
import type { IAssetConversionTerms } from './asset-conversion-terms';
import type { IAssetOpenLayout } from './asset-opening-manifest';
import type { IAssetSpliceDescription } from './asset-splice-agreement';
import type { IAssetSpliceWireRecordLimit } from '../features/asset-splice';
import type { IFinalExitBranch } from '../storage/final-conversion-exits';
import type { IAssetSpliceHostHolder } from './asset-splice-signature-round';
import type { IFinalFundingReference } from './final-splice-candidate';
import type { IAssetSpliceConfirmation } from './asset-splice-confirmation';

export interface IAssetOpenContext {
	/** Local original-device enrollment. Never sourced from the peer. */
	walletGeneration?: 4 | 5;
	peer: string;
	isInitiator: boolean;
	channelId: Buffer;
	attempt: Buffer;
	open: IOpenChannel2Message;
	accept: IAcceptChannel2Message;
}

export type AssetOpenPair<T> = readonly [initiator: T, acceptor: T];

export interface IAssetOpenDescription {
	inputs: (IAssetOpenLayout['inputs'][number] & { prevTx: Buffer })[];
	outputs: IAssetOpenLayout['outputs'];
}

export interface IAssetOpenPlan {
	/** Covers the engine layout, each per-issuance allocation and the unsigned transfers. */
	digest: Buffer;
	consent(): Promise<Buffer>;
	authorize(consents: AssetOpenPair<Buffer>): Promise<Buffer>;
	finalize(
		consents: AssetOpenPair<Buffer>,
		authorizations: AssetOpenPair<Buffer>
	): Promise<IAssetOpenFunding>;
}

export interface IAssetOpenFunding {
	transaction: Buffer;
	fundingRoot: Buffer;
	/** Digest independently reconstructed from both parties' finished funding proofs. */
	proofDigest: Buffer;
	fundingProofs: Buffer;
}

export interface IAssetOpenExitContext {
	opening: IAssetOpenContext;
	funding: IAssetOpenFunding;
	candidate: IFinalOpeningCandidate;
	terms: IFinalOpeningTerms;
	/** Bitcoin views before asset leaves are attached, in local and remote holder order. */
	local: IFinalCommitmentView;
	remote: IFinalCommitmentView;
}

export interface IAssetOpenExit {
	toLocal?: { script: string; leafVersion?: number };
	toRemote?: { script: string; leafVersion?: number };
	proofs: string;
}

/** One device-authorized splice linking the original opening to a confirmed payout. */
export interface IAssetFundingLineageEntry {
	parentTxid: string;
	parentOutputIndex: number;
	fundingTxid: string;
	fundingOutputIndex: number;
	fundingTxHex: string;
}

export interface IAssetOpeningPayout {
	fundingLineage?: readonly IAssetFundingLineageEntry[];
	walletGeneration?: 5;
	virtualPayout?: import('./asset-payout-revocation').IAssetPayoutScope;
	revocation?: { signVirtual(assetId: string, digest: Buffer): Buffer };
	update?: {
		roundDigest: string;
		stateNumber: string;
		fundingTxid: string;
		fundingOutputIndex: number;
	};
	/** Present when the observed commitment matches a retained splice generation. */
	splice?: {
		finalDigest: string;
		stateNumber: string;
		generation: 'parent' | 'candidate';
		fundingTxid: string;
		fundingOutputIndex: number;
	};
	candidate: IFinalOpeningCandidate;
	fundingProofs: Buffer;
	exitProofs: Buffer;
	holder: 'local' | 'remote';
	parent: Transaction;
	outputIndex: number;
	delay: number;
	feeRate: number;
	/** Signs only this output, for its verified script tree and exact transaction. */
	signSweep(unsigned: Transaction, prevTxs: readonly Transaction[]): Buffer[];
}

export interface IAssetHtlcVirtualSpend {
	assetId: string;
	stage: 'commitment' | 'second-level';
	inputRoot: Buffer;
	outputRoot: Buffer;
	lockTime: number;
	sequence: number;
}

export interface IAssetOpeningHtlcPayout {
	fundingLineage?: readonly IAssetFundingLineageEntry[];
	walletGeneration: 5;
	candidate: IFinalOpeningCandidate;
	virtualPayout: import('./asset-payout-revocation').IAssetPayoutScope;
	fundingProofs: Buffer;
	exitProofs: Buffer;
	commitment: Transaction;
	parent: Transaction;
	holder: 'local' | 'remote';
	commitmentOutputIndex: number;
	outputIndex: number;
	kind: Exclude<
		import('./auxiliary').AuxiliarySpendKind,
		'to_local_delayed' | 'to_local_revocation' | 'to_remote'
	>;
	htlc: import('./asset-splice-update-provider').IAssetUpdateHtlc;
	keys: IFinalCommitmentView['keys'];
	toSelfDelay: number;
	preimage?: Buffer;
	peerHtlcSignatures?: Buffer;
	childSignatureIndex: number;
	secondLevelTemplate: Transaction;
	transaction: Transaction;
	/**
	 * The wallet coins that pay the claim's fee, present only when the
	 * carrier cannot pay it (#2187 Step 6b, sections 1 and 9): inputs 1 to n
	 * of `transaction`, `hash` in the order of `Transaction.ins`. Output 0
	 * is the carrier whole and output 1 the wallet's P2WPKH change. The host
	 * sets output 0's script, calls `signSweep`, keeps every other input and
	 * output as given (their witnesses empty: the wallet signs them after)
	 * and accounts no units to output 1.
	 */
	feeInputs?: {
		hash: Buffer;
		index: number;
		sequence: number;
		script: Buffer;
		value: bigint;
	}[];
	signSweep(tx: Transaction): Buffer[];
	signVirtual(spend: IAssetHtlcVirtualSpend): Buffer;
}

/** The attempt a conversion host call concerns (#2151). */
export interface IAssetConversionContext {
	channelId: string;
	peer: string;
	/** The attempt id, from the channel, the parent outpoint, the terms digest, the initiator's role and the initiator's 32-byte nonce. */
	attempt: Buffer;
	isInitiator: boolean;
	/** Whether this side opened the channel: the role the terms name it by. */
	isOpener: boolean;
	parent: {
		txid: string;
		outputIndex: number;
		stateNumber: string;
		type: 'plain' | 'asset';
		channelType: string;
	};
	direction: 'to-plain' | 'to-asset';
	/**
	 * A fee-only replacement (#2241): the released candidate it replaces, by
	 * its attempt, final digest, txid (display order) and unsigned
	 * transaction. The trade, its inputs and every output are to be kept,
	 * except the fee payer's change without units and the outputs' scripts.
	 */
	replaces?: {
		attempt: Buffer;
		finalDigest: string;
		candidateTxid: string;
		candidate: Transaction;
	};
}

/**
 * The parent's facts the engine checks a conversion's terms against (#2151
 * E1, A3.1), from the read its checks make, named by opening role in the
 * terms' own forms: decimal strings by role, where `IAssetConversionBitcoin`
 * gives the same limits as bigint pairs, initiator first.
 */
export interface IAssetConversionParentFacts {
	/** Lowercase hex; the terms' `targetType` must equal it. */
	targetType: string;
	/** Decimal sats; the terms' `candidate.dustLimitSats` must equal it. */
	dustLimitSats: { opener: string; acceptor: string };
	/** The terms' `candidate.maxAcceptedHtlcs` must equal it. */
	maxAcceptedHtlcs: { opener: number; acceptor: number };
	/** The terms' `firstCommitment.commitmentFeeratePerKw` must equal it. */
	commitmentFeeratePerKw: number;
	/** Decimal sats: the parent funding output's value, which layout checks 6 and 8 add both contributions to. */
	parentValueSats: string;
	/**
	 * Decimal msat: each role's balance at state N before the commitment fee
	 * and the anchors. The engine reads them in two checks only: the
	 * candidate's two balances must add up to `parentValueSats` plus both
	 * contributions, times 1000 (layout check 8), and a role whose candidate
	 * balance is below its fact here keeps its reserve on the candidate
	 * (check 12's trade rule). How the trade splits them is the hosts'
	 * agreement.
	 */
	balanceMsat: { opener: string; acceptor: string };
}

/** The context of the two terms calls (#2151 E1, A3.1): the attempt's, with the parent's facts. */
export interface IAssetConversionTermsContext extends IAssetConversionContext {
	facts: IAssetConversionParentFacts;
}

/** What the engine knows of a conversion's bitcoin side, initiator first where paired (#2151). */
export interface IAssetConversionBitcoin {
	/** The candidate funding keys, initiator first. */
	fundingKeys: AssetOpenPair<Buffer>;
	/** `splice_init.locktime`. */
	lockTime: number;
	/** The terms' lock depth. */
	minimumDepth: number;
	/** The terms' funding feerate. */
	feeratePerKw: number;
	parent: {
		type: 'plain' | 'asset';
		channelType: string;
		/** The live funding output's value. */
		valueSats: bigint;
		/** The parent funding keys, initiator first. */
		fundingKeys: AssetOpenPair<Buffer>;
		/** An asset parent's funding root, and only there. */
		root?: Buffer;
	};
	candidate: {
		type: 'plain' | 'asset';
		channelType: string;
		maxAcceptedHtlcs: AssetOpenPair<number>;
		dustLimitSats: AssetOpenPair<bigint>;
	};
}

/** Units of one issuance that move in a conversion. */
export interface IAssetConversionMovement {
	/** 64 lowercase hex characters. */
	assetId: string;
	/** The side whose units move: from its channel balance (to bitcoin) or its own inputs (to an asset). */
	from: 'initiator' | 'acceptor';
	/** The output that receives them. */
	outputSerial: bigint;
	units: bigint;
}

/** The host's description of a conversion's layout, initiator first where paired. */
export interface IAssetConversionDescription {
	inputs: IAssetSpliceDescription['inputs'];
	outputs: IAssetSpliceDescription['outputs'];
	movements: readonly IAssetConversionMovement[];
	/** To bitcoin: the parent's funded issuances by holder. To an asset: empty. */
	parentUnits: readonly {
		assetId: string;
		initiator: bigint;
		acceptor: bigint;
	}[];
	/** Two, initiator first. */
	feeBudgets: readonly bigint[];
	/** Two, initiator first. */
	relativeSatoshis: readonly bigint[];
	/** To an asset only: each holder's commitment record limits, initiator first. Absent to bitcoin. */
	commitmentRecordLimits?: readonly (readonly IAssetSpliceWireRecordLimit[])[];
}

/**
 * Both hosts derive `digest` from the proposals and the layout digest, so it
 * is equal on both sides. Since Step 4b the plan also consents, authorizes
 * the assets and freezes the funding transaction.
 */
export interface IAssetConversionPlan {
	/** 32 bytes. */
	digest: Buffer;
	/** This side's 64-byte consent to the agreement. */
	consent(): Promise<Buffer>;
	/** This side's asset authorizations, 1 byte to 4 MiB, given both consents in initiator order. */
	authorize(consents: AssetOpenPair<Buffer>): Promise<Buffer>;
	/** The unsigned funding transaction both hosts build from the layout and both authorizations. */
	finalize(
		consents: AssetOpenPair<Buffer>,
		authorizations: AssetOpenPair<Buffer>
	): Promise<IAssetConversionFunding>;
}

/** The plan's frozen funding (#2151 Step 4b). */
export interface IAssetConversionFunding {
	layoutDigest: Buffer;
	transaction: Buffer;
	/**
	 * To an asset: the transfer proofs into the candidate's funding. To
	 * bitcoin: those of the withdrawals. 32 bytes. To an asset it must be
	 * sha256(fundingProofs) (#2151 Step 4c1, section 12), so equal final_acks mean
	 * byte-equal candidate proofs: both hosts must build byte-identical
	 * `fundingProofs`, and hosts that do not fail at the final_ack.
	 */
	proofDigest: Buffer;
	/** To an asset only: the candidate's funding root, 32 bytes. */
	fundingRoot?: Buffer;
	/** To an asset only: the candidate's funding proofs, 1 byte to 4 MiB. */
	fundingProofs?: Buffer;
}

/**
 * One branch of a conversion's exits as the host sees it: its type, funding
 * and both holders' views, built without leaves. `minimumDepth` is the depth
 * the retained branch must carry: the terms' lock depth for the candidate,
 * and for the parent the opening's, or for an asset parent on a later funding
 * the depth that funding was agreed at. Engines up to 0.47.7 leave it out, and
 * a host then assumes 3, the depth their acceptors send.
 */
export type IAssetConversionHostBranch =
	| {
			type: 'plain';
			channelType: string;
			minimumDepth?: number;
			funding: IFinalFundingReference;
			local: IAssetSpliceHostHolder;
			remote: IAssetSpliceHostHolder;
	  }
	| {
			type: 'asset';
			channelType: string;
			minimumDepth?: number;
			funding: IFinalFundingReference;
			fundingRoot: Buffer;
			local: IAssetSpliceHostHolder;
			remote: IAssetSpliceHostHolder;
	  };

/** To bitcoin: one withdrawal movement of the layout, at its output in the frozen funding. */
export interface IAssetConversionWithdrawal {
	assetId: string;
	/** The side whose units move. */
	from: 'initiator' | 'acceptor';
	outputSerial: bigint;
	/** The output's index in the frozen funding transaction. */
	outputIndex: number;
	units: bigint;
	/** The output's owner by serial parity: the buyer. */
	owner: 'local' | 'remote';
}

/** What both hosts sign and verify a conversion's exits against. */
export interface IAssetConversionHostExitViews {
	/** The candidate's commitment terms: the channel's, at the terms' commitment feerate. */
	terms: IFinalOpeningTerms;
	originalInitiator: boolean;
	finalDigest: Buffer;
	layoutDigest: Buffer;
	fundingFeeratePerkw: number;
	/** Initiator first. */
	paymentBasepoints: AssetOpenPair<Buffer>;
	/** The current type at N on the live funding. */
	parent: IAssetConversionHostBranch;
	/** The target type at N on the candidate's funding. */
	candidate: IAssetConversionHostBranch;
	/** To bitcoin: the layout's withdrawal movements. Absent to an asset. */
	withdrawals?: readonly IAssetConversionWithdrawal[];
}

/** The host's verified exit evidence: an asset branch's holder leaves and proofs; null for a plain branch. */
export interface IAssetConversionExitEvidence {
	parent: Record<'local' | 'remote', IAssetOpenExit> | null;
	candidate: Record<'local' | 'remote', IAssetOpenExit> | null;
}

/** To bitcoin on the buyer's side: one withdrawal's signed transfer and proof as the host persisted them. */
export interface IAssetConversionWithdrawalReceipt {
	outputIndex: number;
	assetId: string;
	/** Decimal. */
	units: string;
	/** Lowercase hex, 1 byte to 4 MiB. */
	proof: string;
}

/** What the host retained for a conversion's exits. */
export interface IAssetConversionExitReceipt {
	channelId: string;
	/** Lowercase hex. */
	finalDigest: string;
	/** Decimal. */
	stateNumber: string;
	parent: IFinalExitBranch;
	candidate: IFinalExitBranch;
	/** To bitcoin on the buyer's side: one receipt per withdrawal it owns. Otherwise empty. */
	withdrawals: readonly IAssetConversionWithdrawalReceipt[];
}

/**
 * The conversion surface of a host (#2151): the terms calls, the planner
 * calls, since Step 4b, the exit calls and, since Step 4c1, the funding
 * call: the quote giver signs its wallet inputs first, the taker second.
 */
export interface IAssetConversionHost {
	assetConversionVersion: 1;
	/**
	 * The host takes a fee-only replacement of a released conversion (#2241);
	 * without it the engine starts and accepts none. `conversionTerms` is not
	 * called for one: `verifyConversionTerms` confirms its terms on both
	 * sides, with `ctx.replaces` set in that and every planner call, and
	 * `signConversionFunding` signs the same wallet inputs again. To bitcoin,
	 * the withdrawal receipts are retained for each candidate, by its final
	 * digest. The replaced candidate stays live until one of them confirms,
	 * so the host keeps what it retained for each: `abandonConversion` for a
	 * replacement releases the replacement's own and never what the replaced
	 * candidate shares. `confirmConversionFunding` names the one that
	 * confirmed and ends the others. `revertConversionFunding` is called for
	 * each.
	 */
	assetConversionReplacementVersion?: 1;
	/** The engine's floor is its own estimate less this margin, in sat/kw, so that two engines whose estimates differ do not deadlock. */
	conversionFeerateMarginPerKw: number;
	/** The initiator's terms of a conversion under the host's agreement `reference`. */
	conversionTerms(
		ctx: Omit<IAssetConversionTermsContext, 'attempt'>,
		request: { reference: Buffer }
	): Promise<IAssetConversionTerms>;
	/** Confirm the exact canonical terms and their digest. Only `true` confirms. */
	verifyConversionTerms(
		ctx: IAssetConversionTermsContext,
		terms: IAssetConversionTerms,
		digest: Buffer
	): Promise<boolean>;
	/** Called once for an attempt this host verified, with the end's text: when the attempt ends, or, for an attempt that sends its own tx_abort, as soon as its withdrawal is on disk, with the tx_abort's text. The channel can then stay held for up to 30 seconds, until the peer echoes the tx_abort or its bound expires, so a new conversion or update of the channel may be refused with the in-progress text until then. After a restart it may also be called for an attempt from before it, which this process never saw, and may then repeat a call made before the restart; it must be idempotent per attempt id. It is final, even while a planner call is pending. Since Step 4c1 it can arrive while `signConversionFunding` is still pending, and the engine then discards that answer; it never comes for an attempt whose funding was released. Since Step 4b it also releases what the host retained for the attempt's candidate, its exits and, to bitcoin, the withdrawal receipts: the candidate was dropped and can never confirm, and a retain that finishes after this call is released too. An attempt id repeats only if a peer reuses its nonce for an attempt this side never recorded, one that ended before this side's `layout_ack`: this side never repeats its own ids and refuses a peer's id it has recorded, and the call stays idempotent per attempt id. The final digest names the candidate. */
	abandonConversion(
		ctx: IAssetConversionContext,
		reason: string
	): void | Promise<void>;
	/** This side's proposal, 1 byte to 4 MiB, sent to the peer as its layout. */
	proposeConversion(
		ctx: IAssetConversionContext,
		terms: IAssetConversionTerms
	): Promise<Buffer>;
	/** The layout both proposals describe. */
	describeConversion(
		ctx: IAssetConversionContext,
		proposals: AssetOpenPair<Buffer>,
		bitcoin: IAssetConversionBitcoin
	): Promise<IAssetConversionDescription>;
	/** The plan for the layout the engine checked and hashed. */
	prepareConversion(
		ctx: IAssetConversionContext,
		proposals: AssetOpenPair<Buffer>,
		bitcoin: IAssetConversionBitcoin,
		layoutDigest: Buffer
	): Promise<IAssetConversionPlan>;
	/**
	 * This side's exit share, 1 byte to 4 MiB. It signs only the candidate's
	 * exits and, to bitcoin, a seller's withdrawal transfers and proofs for
	 * the buyer. It must never sign a new transfer over the parent's
	 * commitment outputs at N, which stay broadcastable until N is revoked.
	 */
	signConversionExits(
		ctx: IAssetConversionContext,
		views: IAssetConversionHostExitViews
	): Promise<Buffer>;
	/** Verify both shares, in initiator order, against the views. */
	verifyConversionExits(
		ctx: IAssetConversionContext,
		views: IAssetConversionHostExitViews,
		shares: AssetOpenPair<Buffer>
	): Promise<IAssetConversionExitEvidence>;
	/** Persist this side's exits and, to bitcoin on the buyer's side, each withdrawal's signed transfer and proof, then return them. */
	retainConversionExits(
		ctx: IAssetConversionContext,
		views: IAssetConversionHostExitViews,
		exact: Record<
			'parent' | 'candidate',
			Record<'local' | 'remote', Transaction>
		>
	): Promise<IAssetConversionExitReceipt>;
	/**
	 * Sign this side's own wallet inputs of the candidate funding (#2151 Step
	 * 4c1): one witness stack per entry of `indices`, in order, and `[]` when
	 * `indices` is empty. It is the host's last check before a witness
	 * leaves, on both sides: the host checks `unsigned` against the layout it
	 * prepared and the terms it agreed (the outputs, its own inputs, the
	 * candidate funding output and the fee) and its own expiry, signs only its
	 * own wallet inputs, and a throw is a decline. The engine verifies every
	 * witness before it sends one. Once it returns witnesses, the host keeps
	 * those inputs unspent until the candidate is adopted or the conversion
	 * cancelled, since spending one cancels the candidate. If the attempt
	 * ends before its release, `abandonConversion` follows; after a release
	 * it never comes, and the channel stays quiet, also with no host.
	 */
	signConversionFunding(
		ctx: IAssetConversionContext,
		finalDigest: Buffer,
		unsigned: Transaction,
		indices: number[],
		prevouts: { scripts: Buffer[]; values: bigint[] }
	): Promise<Buffer[][]>;
	/** #2151 Step 5a: the host's check of a released candidate at the terms' lock depth, before this side's splice_locked. A throw is a refusal; it is asked again at the next observation. */
	verifyConversionFunding(
		ctx: IAssetConversionFundingConfirmation
	): Promise<void>;
	/** At adoption: to an asset, import the candidate's confirmed proofs; to bitcoin, confirm the buyer's withdrawal receipts. Called again on each start until the engine records it, so it must be idempotent per final digest and block hash. A throw is a refusal, asked again at the next observation; one whose message ends with "Original device lock disagrees with the candidate or chain", because newer observations ended the context's `currentLock()` during the call, is asked again at once, a bounded number of times (#2312). */
	confirmConversionFunding(
		ctx: IAssetConversionFundingConfirmation
	): Promise<void>;
	/**
	 * #2151 Step 5b: the adopted candidate left the chain, or moved to
	 * another block, after its adoption, before or after the host's
	 * confirmation. The host drops what `confirmConversionFunding` imported
	 * for the context's block: to an asset, the imported proofs; to
	 * bitcoin, the withdrawal receipts' confirmation. It is called once per
	 * lock block per process, after any confirmation of that block still in
	 * flight, and again after a restart or a throw, and it may come for a
	 * block whose confirmation never came, so it must be idempotent per
	 * final digest and block hash. The channel takes no update from then on.
	 */
	retractConversionFunding(
		ctx: IAssetConversionFundingConfirmation
	): Promise<void>;
	/**
	 * #2151 Step 6a: a released or adopted conversion ended, and the
	 * context's `cause` says how (#2151 Step 6c2); `localInput` says whether
	 * the input the conflict spends is this side's own, as after this side's
	 * cancel.
	 * - `'conflict'`: The released candidate was reverted: a conflict 6
	 *   blocks deep spends one of its inputs. Release what you reserved for
	 *   the conversion, and keep the candidate's exits, its proofs and, to
	 *   bitcoin, the buyer's withdrawal receipts, since a deeper
	 *   reorganisation can still confirm it. The channel goes on in the
	 *   parent's type.
	 * - `'parent-close'`: A close of the parent, 6 blocks deep, ended the
	 *   released conversion. `conflictTxid` and `conflictHeight` are the
	 *   close's, `inputIndex` is the candidate's shared input and
	 *   `localInput` is false. Release what you reserved, and keep the
	 *   candidate's exits, proofs and receipts and, from an asset parent,
	 *   what `recoverOutput` needs for the close's outputs. The channel is
	 *   closed: it goes on in neither type.
	 * - `'stuck'`: The adopted candidate left the chain after its adoption
	 *   (after `retractConversionFunding`; `confirmConversionFunding` may
	 *   never have come), and a conflict 6 blocks deep spends one of its
	 *   inputs, so it can never confirm. Release anything you still hold
	 *   for the conversion. If `confirmConversionFunding` never came for
	 *   it, the inputs you signed (`signConversionFunding`) are yours again
	 *   now: the conflict spends one of them, and the candidate can never
	 *   confirm. Keep the parent's exits and, from an asset parent, what
	 *   `recoverOutput` needs for the parent's commitments: this side's and
	 *   the peer's at N, and the peer's revoked ones. The channel stays
	 *   held; it does not go back to the parent's type.
	 *
	 * It is called once per ended conversion, and again on each start until
	 * the engine records that it answered; a throw is reported and retried
	 * at the next start. It must accept a repeat: idempotent per final
	 * digest.
	 */
	revertConversionFunding(ctx: IAssetConversionRevert): Promise<void>;
	/**
	 * #2151 Step 6c1: cancel a released conversion. The host builds and
	 * signs a transaction that spends at least one entry of `inputs`, this
	 * side's reserved inputs, and no input of the candidate other than
	 * those. Its outputs are the host's own; to an asset, an asset input's
	 * units are re-anchored there with their proofs. It may add wallet inputs
	 * of its own, with their prevouts. Inputs it adds must be confirmed
	 * (Core refuses a replacement that adds an unconfirmed input). It pays
	 * at least `candidateFeeSats` plus 1 sat per vbyte of its own size, and
	 * at least `feeratePerKw`. The candidate's fee is a floor: Core also
	 * counts every descendant of the candidate, which a cancel that wins
	 * evicts. A throw is a decline.
	 *
	 * On a reserved input the engine accepts a key-path spend with
	 * SIGHASH_DEFAULT or SIGHASH_ALL (P2TR), SIGHASH_ALL (P2WPKH) or the
	 * bare 2-of-2; a script path is refused. The cancel must be final at the
	 * node's own height: version 1 or 2 (version 3 brings TRUC's limits,
	 * which the engine does not check), a locktime of 0 or at most the
	 * node's tip (not one block ahead of it), and no BIP 68 lock on any
	 * input.
	 *
	 * From its return, the host keeps the spent inputs for this transaction,
	 * since the engine may broadcast it at any time. The engine broadcasts
	 * only a transaction it records, and records at most one per digest. It
	 * may ask again after an answer it refused or did not record, or after a
	 * restart. An answer that is not recorded is never broadcast, and its
	 * inputs are the host's again once a later call answers or the
	 * conversion ends (`confirmConversionFunding` or
	 * `revertConversionFunding`). After a revert whose conflict is not your
	 * cancel (`localInput: false`), a cancel you returned stays valid and
	 * spends your reserved input. Spend that input again, or keep it for the
	 * cancel, before treating it as free.
	 *
	 * A child of a bump this side recorded counts as part of the candidate:
	 * its fee is in `candidateFeeSats`, and the cancel's feerate must be
	 * above the candidate's own and above the candidate's and the child's
	 * (`child`) together (#2151 Step 6d).
	 */
	signConversionCancel(
		ctx: IAssetConversionCancel
	): Promise<IAssetConversionCancelSigned>;
	/**
	 * #2151 Step 6d: raise a released conversion's fee with a child of this
	 * side's own candidate output (CPFP). Optional: a host without it keeps
	 * bit 463, and the engine refuses a bump. It is asked only on the side
	 * that pays the funding fee (a positive fee budget) and holds the
	 * candidate fully signed. The host builds and signs a transaction that
	 * spends at least one entry of `outputs`, this side's own outputs of the
	 * candidate, and no other output or input of the candidate. It spends
	 * only entries of `outputs`: it must not add inputs of its own. Its
	 * outputs are its own. `outputs` lists only this side's change outputs
	 * that the layout credits with no asset units; a withdrawal is never
	 * listed. An entry that carries units the layout does not name (the
	 * host's own) must not be spent. The candidate and the child together
	 * pay at least `feeratePerKw` over their combined weight, and the child
	 * alone at least 1 sat per vbyte. A throw is a decline.
	 *
	 * On a candidate output the engine accepts a key-path spend with
	 * SIGHASH_DEFAULT or SIGHASH_ALL (P2TR), SIGHASH_ALL (P2WPKH) or the
	 * bare 2-of-2; a script path is refused. The child must be final at the node's own height:
	 * version 1 or 2, a locktime of 0 or at most the node's tip, and no BIP
	 * 68 lock on any input.
	 *
	 * From its return the host keeps the child's inputs for it, since the
	 * engine may broadcast it after the candidate at any start or block until
	 * the conversion ends. Until the conversion ends, do not spend the
	 * child's outputs: a spend of them is a descendant this side's cancel
	 * must outbid, which the engine does not count. The engine broadcasts
	 * only a child it records, and records at most one per digest. It may
	 * ask again after an answer it refused or did not record, or after a
	 * restart. The inputs of an answer it did not record are the host's
	 * again once a later call answers or the conversion ends
	 * (`confirmConversionFunding` or `revertConversionFunding`). A cancel
	 * the engine records (`signConversionCancel`) evicts the child with the
	 * candidate.
	 */
	signConversionBump?(
		ctx: IAssetConversionBump
	): Promise<IAssetConversionBumpSigned>;
}

/** The context of `signConversionBump` (#2151 Step 6d, section 1). */
export interface IAssetConversionBump {
	channelId: string;
	peer: string;
	/** The released attempt's 32-byte id. */
	attempt: Buffer;
	direction: 'to-asset' | 'to-bitcoin';
	/** Lowercase hex. */
	finalDigest: string;
	/** The candidate's txid, display order. */
	candidateTxid: string;
	/** Fully signed, as this side holds it. */
	candidate: Transaction;
	/** This side's own outputs of the candidate (section 2): their index, script and value. */
	outputs: { outputIndex: number; script: Buffer; value: bigint }[];
	/** The candidate's whole fee. */
	candidateFeeSats: bigint;
	/** The target for the candidate and the child together. */
	feeratePerKw: number;
}

/** What `signConversionBump` returns (#2151 Step 6d, section 1). */
export interface IAssetConversionBumpSigned {
	/** Fully signed. */
	transaction: Transaction;
	/** One script and one value per input, in input order. */
	prevouts: { scripts: Buffer[]; values: bigint[] };
}

/**
 * The context of `signConversionCancel` (#2151 Step 6c1, section 1): the
 * released candidate, unsigned, this side's reserved inputs and the fee the
 * cancel must beat.
 */
export interface IAssetConversionCancel {
	channelId: string;
	peer: string;
	/** The released attempt's 32-byte id. */
	attempt: Buffer;
	direction: 'to-asset' | 'to-bitcoin';
	/** Lowercase hex. */
	finalDigest: string;
	/** The candidate's txid, display order. */
	candidateTxid: string;
	/** The candidate, with no witnesses. */
	unsigned: Transaction;
	/** This side's reserved inputs of the candidate: their outpoints (txid in display order), scripts and values. */
	inputs: {
		inputIndex: number;
		txid: string;
		vout: number;
		script: Buffer;
		value: bigint;
	}[];
	/** The candidate's whole fee, with this side's recorded bump child's fee. */
	candidateFeeSats: bigint;
	/** The target feerate. */
	feeratePerKw: number;
	/** The operator asked, or the giver's taker never answered. */
	cause: 'operator' | 'timeout';
	/** This side's recorded bump child, fully signed, which the cancel evicts (#2151 Step 6d). */
	child?: Transaction;
}

/** What `signConversionCancel` returns (#2151 Step 6c1, section 1). */
export interface IAssetConversionCancelSigned {
	/** Fully signed. */
	transaction: Transaction;
	/** One script and one value per input, in input order. */
	prevouts: { scripts: Buffer[]; values: bigint[] };
}

/**
 * A recorded cancel (#2151 Step 6c1, section 4). A repeat answers the one
 * recorded first, with `repeated` set, and never signs another.
 */
export interface IConversionCancelResult {
	cancelled: true;
	repeated: boolean;
	channelId: string;
	/** Display order. */
	candidateTxid: string;
	/** Display order. */
	cancelTxid: string;
	/** `<txid>:<vout>` of this side's reserved inputs the cancel spends. */
	spends: string[];
	feeSats: number;
	/** The fee over the cancel's vsize, to one decimal. */
	satsPerVbyte: number;
	broadcastOk: boolean;
	/** The backend's reason when `broadcastOk` is false. */
	broadcastError?: string;
	/** The cancel's depth at which both sides revert. */
	revertsAtDepth: number;
}

/**
 * What `startConversion` returns (#2151 E1, A1.2): the attempt its terms
 * were sent under, their digest and the direction, the ids in lowercase
 * hex.
 */
export interface IConversionStartResult {
	started: true;
	channelId: string;
	attempt: string;
	termsDigest: string;
	direction: 'to-plain' | 'to-asset';
}

/**
 * A final channel's conversion status on its listing row (#2151 E1b, B2),
 * of its newest attempt. Ids and txids are lowercase hex, the txids in
 * display order.
 */
export interface IConversionStatus {
	state:
		| 'pending'
		| 'withdrawn'
		| 'released'
		| 'funded'
		| 'cancelled'
		| 'adopted'
		| 'reverted'
		| 'parent-closed'
		| 'stuck'
		| 'unreadable';
	/** Absent for `unreadable` and for a live attempt before its terms pass the engine's checks. */
	attempt?: string;
	/** Absent for `unreadable` and for a live attempt before its parent read. */
	direction?: 'to-plain' | 'to-asset';
	/** The terms' quote giver and this side's role, with the attempt. */
	giver?: 'opener' | 'acceptor';
	isInitiator?: boolean;
	/** The agreement digest this side sent in its `layout_ack`, from its record only. */
	agreementDigest?: string;
	/** The candidate's txid, from the release on. */
	candidateTxid?: string;
	/** The candidate is a fee-only replacement (#2241) of this one. */
	replacesTxid?: string;
	/** A fee-only replacement of the candidate is being negotiated (#2241). */
	replacing?: true;
	/** `withdrawn` only: the end's text. A peer's decline is the peer's own text, so it is untrusted. */
	reason?: string;
	/** `pending` from the store only: the record is open and no live attempt holds it. */
	orphan?: true;
	/** `released` at the giver once the taker's packet went unanswered. */
	unanswered?: true;
	/** `released`, `funded` or `cancelled` only: our verdict is on disk, so a cancel is refused; one held only in memory is not shown. */
	conflicted?: true;
	/** This side's recorded fee-bump child. */
	bumpTxid?: string;
	/** This side's recorded cancel, in any state after it. */
	cancelTxid?: string;
	/** From the records: the conversion holds the channel, so it is listed ERRORED (after a reconcile, also once stuck, or a reverted candidate's residual, an earlier conversion's too). */
	held?: true;
	/** `reverted` only: the reverted candidate confirmed later. */
	revertedConfirmed?: true;
}

/** A fee-only replacement under negotiation (#2241): its terms are on the wire. */
export interface IConversionReplaceResult {
	replacing: true;
	channelId: string;
	/** The replacement's attempt id, lowercase hex. */
	attempt: string;
	/** Lowercase hex. */
	termsDigest: string;
	direction: 'to-plain' | 'to-asset';
	/** The released candidate it replaces, display order. */
	candidateTxid: string;
	/** The replacement's funding feerate. */
	feeratePerKw: number;
}

/**
 * A recorded bump (#2151 Step 6d, section 5). A repeat answers the one
 * recorded, with `repeated` set, and never signs another.
 */
export interface IConversionBumpResult {
	bumped: true;
	repeated: boolean;
	channelId: string;
	/** Display order. */
	candidateTxid: string;
	/** Display order. */
	childTxid: string;
	/** `<txid>:<vout>` of the candidate outputs the child spends. */
	spends: string[];
	/** The child's fee. */
	feeSats: number;
	/** The candidate's fee plus the child's. */
	packageFeeSats: number;
	/** `packageFeeSats` over both vsizes, to one decimal. */
	packageSatsPerVbyte: number;
	/** The child's send; false also when the candidate's failed (S5). */
	broadcastOk: boolean;
	/** The backend's reason when `broadcastOk` is false; the candidate's after "candidate: ". */
	broadcastError?: string;
}

/**
 * The context of `revertConversionFunding` (#2151 Step 6a, section 4 and
 * v1.1 item 15): the channel, the peer, the released attempt, how the
 * conversion ended (#2151 Step 6c2), the direction and final digest, the
 * candidate's funding output, and the conflict: its txid, its block height
 * and the candidate's input it spends. For a parent close the conflict is
 * the close.
 */
export interface IAssetConversionRevert {
	channelId: string;
	peer: string;
	/** The released attempt's 32-byte id. */
	attempt: Buffer;
	/**
	 * How the conversion ended (#2151 Step 6c2): reverted on a conflict, a
	 * close of its parent 6 blocks deep, or a conflict after an adoption a
	 * reorganisation undid.
	 */
	cause: 'conflict' | 'parent-close' | 'stuck';
	direction: 'to-asset' | 'to-bitcoin';
	/** Lowercase hex. */
	finalDigest: string;
	/** The candidate's txid, display order. */
	fundingTxid: string;
	fundingOutputIndex: number;
	/** The conflict's txid, display order; for `'parent-close'` the close's. */
	conflictTxid: string;
	/**
	 * The conflict's block height: the block that holds it (#2151 Step 6b,
	 * section 2); for `'parent-close'` the close's.
	 */
	conflictHeight: number;
	/** The candidate's input the conflict spends; for `'parent-close'` its shared input, which the close spent. */
	inputIndex: number;
	/** That input is this side's own wallet input; false for `'parent-close'`. */
	localInput: boolean;
}

/**
 * The context of a conversion's lock and adoption calls (#2151 Step 5a,
 * section 8): the splice confirmation's, with the peer, the released
 * attempt's id and the conversion's direction.
 */
export interface IAssetConversionFundingConfirmation
	extends IAssetSpliceConfirmation {
	peer: string;
	attempt: Buffer;
	direction: 'to-asset' | 'to-bitcoin';
	/**
	 * The HTLC id each side's next add takes in the new type, from the
	 * adopted record's seed: decimal strings by opening role, as the seed's
	 * digest hashes them. Ids continue across a conversion, so they start at
	 * 0 only when no earlier type carried an HTLC. Absent from
	 * `verifyConversionFunding`, which comes before the record, and from
	 * engines up to 0.47.7.
	 */
	nextHtlcIds?: { opener: string; acceptor: string };
}

/** Explicit host support for private dual-funded asset openings on regtest. */
export interface IAuxiliaryDualFunding
	extends Partial<import('./asset-splice-transport').AssetSpliceHost>,
		Partial<import('./asset-splice-update-provider').IAssetSpliceUpdateHost>,
		Partial<import('./asset-close-provider').IAssetCloseHost> {
	version: 1;
	assetSpliceRecoveryVersion?: 1;
	/** Synchronous local policy. An absent answer declines before a key is allocated. */
	contribution(
		peer: string,
		isInitiator: boolean,
		openerSats: bigint
	): bigint | undefined;
	/** Release the local reservations of a durably abandoned unsigned opening. Idempotent. */
	abandon(ctx: IAssetOpenContext): Promise<void>;
	propose(ctx: IAssetOpenContext): Promise<Buffer>;
	describe(
		ctx: IAssetOpenContext,
		proposals: AssetOpenPair<Buffer>
	): Promise<IAssetOpenDescription>;
	prepare(
		ctx: IAssetOpenContext,
		proposals: AssetOpenPair<Buffer>,
		layoutDigest: Buffer
	): Promise<IAssetOpenPlan>;
	signExits(ctx: IAssetOpenExitContext): Promise<Buffer>;
	verifyExits(
		ctx: IAssetOpenExitContext,
		signatures: AssetOpenPair<Buffer>
	): Promise<{ local: IAssetOpenExit; remote: IAssetOpenExit }>;
	signFunding(
		candidate: IFinalOpeningCandidate,
		fundingProofs: Buffer,
		tx: Transaction,
		indices: readonly number[],
		prevouts: { scripts: Buffer[]; values: bigint[] }
	): Promise<Buffer[][]>;
	/** Verify the accepted-chain anchor and import its proofs idempotently before channel_ready. */
	confirmFunding(
		candidate: IFinalOpeningCandidate,
		fundingProofs: Buffer
	): Promise<void>;
	retractFunding(candidate: IFinalOpeningCandidate): Promise<void>;
	/** Retain the sweep's proof material before returning its broadcastable transaction. */
	recoverOutput(ctx: IAssetOpeningPayout): Promise<Transaction | null>;
	/**
	 * Preserve a confirmed HTLC's asset proofs while resolving its selected
	 * spend branch. With `ctx.feeInputs` (#2187 Step 6b) the transaction has
	 * the wallet's inputs and change after the HTLC's: the host keeps them
	 * as given, and keeps its first payout of an outpoint to return again,
	 * until `retireHtlcPayout`.
	 */
	recoverHtlc?(ctx: IAssetOpeningHtlcPayout): Promise<Transaction | null>;
	/**
	 * #2187 Step 6c3: drop the payout kept for this HTLC outpoint: the node's
	 * coin for it is gone, and the next recoverHtlc names new fee inputs, whose
	 * payout the host keeps from then on. Idempotent; a throw keeps the claim
	 * on its old payout. Drops only the kept payout: a retired payout may still
	 * confirm, so restoreOutputReceipt still imports any payout of the outpoint
	 * with the receipt outputRecoveryReceipt gave for it, and
	 * outputRecoveryReceipt answers for each new payout of the outpoint. A
	 * host that proxies the store's assetOpeningPayout or
	 * assetOpeningPayoutReceipt passes every argument through, the
	 * generation included.
	 */
	retireHtlcPayout?(
		channelId: string,
		parentTxid: string,
		outputIndex: number
	): void | Promise<void>;
	/** Locators and proofs for the completed terminal sweep, exported before broadcast. */
	outputRecoveryReceipt?(
		channelId: string,
		parentTxid: string,
		outputIndex: number,
		payout: Transaction
	): Buffer | undefined;
	/** Verify the accepted-chain spend and import its outputs into the current wallet before resolving. */
	restoreOutputReceipt?(
		channelId: string,
		parentTxid: string,
		outputIndex: number,
		payout: Transaction,
		receipt: Buffer
	): Promise<void>;
	/** The initiator's terms of a conversion under the host's agreement `reference` (#2151). */
	conversionTerms?(
		ctx: Omit<IAssetConversionTermsContext, 'attempt'>,
		request: { reference: Buffer }
	): Promise<IAssetConversionTerms>;
	/** Confirm the exact canonical terms and their digest. Only `true` confirms. */
	verifyConversionTerms?(
		ctx: IAssetConversionTermsContext,
		terms: IAssetConversionTerms,
		digest: Buffer
	): Promise<boolean>;
	/** Called once for an attempt this host verified, with the end's text: when the attempt ends, or, for an attempt that sends its own tx_abort, as soon as its withdrawal is on disk, with the tx_abort's text. The channel can then stay held for up to 30 seconds, until the peer echoes the tx_abort or its bound expires, so a new conversion or update of the channel may be refused with the in-progress text until then. After a restart it may also be called for an attempt from before it, which this process never saw, and may then repeat a call made before the restart; it must be idempotent. Since Step 4b it also releases what the host retained for the attempt's candidate, its exits and, to bitcoin, the withdrawal receipts: the candidate was dropped and can never confirm, and a retain that finishes after this call is released too. An attempt id repeats only if a peer reuses its nonce for an attempt this side never recorded, one that ended before this side's `layout_ack`: this side never repeats its own ids and refuses a peer's id it has recorded, and the call stays idempotent per attempt id. The final digest names the candidate. */
	abandonConversion?(
		ctx: IAssetConversionContext,
		reason: string
	): void | Promise<void>;
	/** The conversion surface's version (#2151 step 3b). */
	assetConversionVersion?: 1;
	/**
	 * Routed asset payments on the private splice profile (#2187): the
	 * host's update members, its hooks and `checkAssetUpdate` read version 2
	 * rounds, a malformed fail, and an asset era a conversion made.
	 */
	assetSplicePaymentsVersion?: 1;
	/**
	 * Synchronous. Judges a round before either side records it: each add's
	 * allocations against the host's units, each host record, and that the
	 * host can sign rounds of this channel's era. A throw refuses the round
	 * with its message (at most 256 bytes are sent to the peer). Called once
	 * per attempt, by its origin and by its receiver; never after the round
	 * is recorded.
	 */
	checkAssetUpdate?(
		round: import('./asset-splice-update-provider').IAssetUpdateRound
	): void;
	/** See `IAssetConversionHost.conversionFeerateMarginPerKw`. */
	conversionFeerateMarginPerKw?: number;
	/** See `IAssetConversionHost.proposeConversion`. */
	proposeConversion?(
		ctx: IAssetConversionContext,
		terms: IAssetConversionTerms
	): Promise<Buffer>;
	/** See `IAssetConversionHost.describeConversion`. */
	describeConversion?(
		ctx: IAssetConversionContext,
		proposals: AssetOpenPair<Buffer>,
		bitcoin: IAssetConversionBitcoin
	): Promise<IAssetConversionDescription>;
	/** See `IAssetConversionHost.prepareConversion`. */
	prepareConversion?(
		ctx: IAssetConversionContext,
		proposals: AssetOpenPair<Buffer>,
		bitcoin: IAssetConversionBitcoin,
		layoutDigest: Buffer
	): Promise<IAssetConversionPlan>;
	/** See `IAssetConversionHost.signConversionExits` (#2151 Step 4b). */
	signConversionExits?(
		ctx: IAssetConversionContext,
		views: IAssetConversionHostExitViews
	): Promise<Buffer>;
	/** See `IAssetConversionHost.verifyConversionExits`. */
	verifyConversionExits?(
		ctx: IAssetConversionContext,
		views: IAssetConversionHostExitViews,
		shares: AssetOpenPair<Buffer>
	): Promise<IAssetConversionExitEvidence>;
	/** See `IAssetConversionHost.retainConversionExits`. */
	retainConversionExits?(
		ctx: IAssetConversionContext,
		views: IAssetConversionHostExitViews,
		exact: Record<
			'parent' | 'candidate',
			Record<'local' | 'remote', Transaction>
		>
	): Promise<IAssetConversionExitReceipt>;
	/** See `IAssetConversionHost.signConversionFunding` (#2151 Step 4c1). */
	signConversionFunding?(
		ctx: IAssetConversionContext,
		finalDigest: Buffer,
		unsigned: Transaction,
		indices: number[],
		prevouts: { scripts: Buffer[]; values: bigint[] }
	): Promise<Buffer[][]>;
	/** See `IAssetConversionHost.verifyConversionFunding` (#2151 Step 5a). */
	verifyConversionFunding?(
		ctx: IAssetConversionFundingConfirmation
	): Promise<void>;
	/** See `IAssetConversionHost.confirmConversionFunding` (#2151 Step 5a). */
	confirmConversionFunding?(
		ctx: IAssetConversionFundingConfirmation
	): Promise<void>;
	/** See `IAssetConversionHost.retractConversionFunding` (#2151 Step 5b). */
	retractConversionFunding?(
		ctx: IAssetConversionFundingConfirmation
	): Promise<void>;
	/** See `IAssetConversionHost.revertConversionFunding` (#2151 Step 6a). */
	revertConversionFunding?(ctx: IAssetConversionRevert): Promise<void>;
	/** See `IAssetConversionHost.signConversionCancel` (#2151 Step 6c1). */
	signConversionCancel?(
		ctx: IAssetConversionCancel
	): Promise<IAssetConversionCancelSigned>;
	/** See `IAssetConversionHost.assetConversionReplacementVersion` (#2241). */
	assetConversionReplacementVersion?: 1;
	/** See `IAssetConversionHost.signConversionBump` (#2151 Step 6d). */
	signConversionBump?(
		ctx: IAssetConversionBump
	): Promise<IAssetConversionBumpSigned>;
}
