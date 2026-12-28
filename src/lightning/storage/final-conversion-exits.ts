/**
 * A pending conversion's exits (#2151 step 2b): the parent branch, of the
 * channel's current type, and the candidate branch, of the other type, each
 * the commitments at the conversion's state number on its own funding
 * output. They live in the device-journal scope `conversion`, which nothing
 * that reads `asset-splice` sees. Step 4 writes them while signing a
 * conversion. Since Step 5a the scope also holds the candidate's lock
 * events and the host's confirmation; the adoption itself is the
 * `channel-type` record, in its own scope.
 */
import { Transaction } from 'bitcoinjs-lib';
import type { IAssetSpliceLockEvent } from '../channel/asset-splice-lock';
import { isFinalTaprootTypeHex } from '../channel/commitment-profile';
import {
	buildFinalCommitmentView,
	type IFinalCommitmentType,
	type IFinalCommitmentView,
	type IFinalOpeningTerms
} from '../channel/final-opening-commitment';
import type {
	IFinalFundingReference,
	IFinalSpliceCandidate,
	IFinalSpliceTerms
} from '../channel/final-splice-candidate';
import { taprootKeySpendSighash } from '../script/funding-taproot';
import { ASSET_SPLICE_RECOVERY_TYPE_HEX as ASSET_BRANCH_TYPE } from '../features/asset-opening';
import { validateFundingWitness } from '../interactive-tx/funding-witness';
import {
	validateAssetExitBranch,
	type IAssetSpliceExitBranch
} from './asset-splice-exit-proofs';
import {
	canonicalSpliceFunding,
	spliceRecoveryView
} from './asset-splice-recovery';
import type { IFinalOpeningCandidate } from './final-opening-candidate';

/** One holder's view of a plain branch's commitment at the conversion's height. */
export interface IPlainHolderRecovery {
	point: string;
	localBalanceMsat: string;
	remoteBalanceMsat: string;
	feeratePerKw: number;
	htlcs: [];
}
export interface IPlainExitBranch {
	type: 'plain';
	channelType: string;
	minimumDepth: number;
	funding: IFinalFundingReference;
	fundingTxid: string;
	outputIndex: number;
	localCommitment: string;
	remoteCommitment: string;
	localRecovery: IPlainHolderRecovery;
	remoteRecovery: IPlainHolderRecovery;
}
/**
 * A conversion's asset branch: the exit proofs' branch, which stays
 * unchanged, with the feerate its commitments were signed at, since the
 * branch alone does not carry it.
 */
export type IAssetExitBranch = {
	type: 'asset';
	feeratePerKw: number;
} & IAssetSpliceExitBranch;
export type IFinalExitBranch = IAssetExitBranch | IPlainExitBranch;

/** The `conversion-exits` event: the parent has the current type and the candidate the other one. */
export interface IFinalConversionExits {
	stateNumber: string;
	digest: string;
	parent: IFinalExitBranch;
	candidate: IFinalExitBranch;
}
/**
 * The terms fields of a released candidate (#2151 Step 4c1, section 6.1):
 * what the rebuild, `verifyFinalSpliceContribution` and
 * `assembleFinalSplice` read, keys and transactions in hex, the sats in
 * decimal strings.
 */
export interface IFinalConversionFundingTerms {
	parent: string;
	parentIndex: number;
	oldLocalKey: string;
	oldPeerKey: string;
	newLocalKey: string;
	newPeerKey: string;
	/** The conversion's one asset root: the parent's or the candidate's. */
	conversionRoots: { parent?: string; candidate?: string };
	localIsSpliceInitiator: boolean;
	localDelta: string;
	peerDelta: string;
	localFeeBudget: string;
	feerate: number;
	dust: string;
	locktime: number;
}

/**
 * A release's `funding` (#2151 Step 4c1, section 6.1):
 * our exact `tx_signatures`, at the taker the giver's packet and the
 * assembled candidate, and the replay facts.
 */
export interface IFinalConversionFunding {
	role: 'giver' | 'taker';
	/** Our exact tx_signatures, hex. */
	wire: string;
	/** The giver's packet, at the taker only. */
	peerWire?: string;
	/** The assembled, fully signed candidate, at the taker only. */
	transaction?: string;
	/** The unsigned candidate. */
	unsigned: string;
	fundingIndex: number;
	sharedIndex: number;
	localInputs: number[];
	peerInputs: number[];
	/** Every prevout's script, hex, and value, decimal sats. */
	scripts: string[];
	values: string[];
	/** The shared funding nonces. */
	localNonce: string;
	peerNonce: string;
	/** Both tx_complete payloads: the commit nonces at N and N+1. */
	localTxComplete: string;
	peerTxComplete: string;
	/**
	 * The peer's candidate `commitment_signed` payload, hex, exactly as it
	 * arrived (#2151 Step 5a, section 1): the plain seed's `local.signed`.
	 */
	peerCommit: string;
	/** The released attempt's 32-byte id, hex (#2151 Step 5a, section 1). */
	attempt: string;
	terms: IFinalConversionFundingTerms;
	/**
	 * This side's own outputs of the candidate with no asset units, by
	 * index (#2151 Step 6d, section 2): the outputs a fee payer's child may
	 * spend. A release written before Step 6d has none and is never bumped.
	 */
	localOutputs?: number[];
}

export type FinalConversionEvent =
	| ({ kind: 'conversion-exits' } & IFinalConversionExits)
	/** The local wallet inputs, `<txid>:<vout>`, written before the host signs them (#2151 Step 4c1). */
	| { kind: 'funding-reserved'; digest: string; localOutpoints: string[] }
	| {
			kind: 'conversion-released';
			digest: string;
			funding: IFinalConversionFunding;
	  }
	/** The giver's fully signed candidate, from the taker's packet or the chain. */
	| { kind: 'conversion-funded'; digest: string; transaction: string }
	/** The giver's timer, or a taker tx_abort, after the giver's release. */
	| { kind: 'conversion-unanswered'; digest: string }
	/**
	 * Every end of an attempt before its release drops its retained
	 * candidate: it can never confirm. Since #2151 Step 4c1 the drop names
	 * the attempt whose withdrawal wrote it.
	 */
	| { kind: 'conversion-dropped'; digest: string; attempt?: string }
	/** The host heard of a dropped candidate's end (#2151 Step 4c1, section 12). */
	| { kind: 'conversion-told'; digest: string }
	/**
	 * A lock event of the released candidate (#2151 Step 5a, section 2.2):
	 * `peer`, `local` (with its block height) or `reconcile`.
	 */
	| {
			kind: 'conversion-lock';
			digest: string;
			event: IAssetSpliceLockEvent;
			blockHeight?: number;
	  }
	/** The host confirmed the adopted candidate (#2151 Step 5a, section 4.3). */
	| {
			kind: 'conversion-confirmed';
			digest: string;
			txid: string;
			blockHash: string;
	  }
	/**
	 * The released candidate was reverted (#2151 Step 6a, section 1): a
	 * conflict spending one of its non-shared inputs reached its depth on
	 * our chain view; `height` is the conflict's block height (#2151 Step
	 * 6b, section 2). Not a drop: a deeper reorganisation can still confirm
	 * the candidate.
	 */
	| {
			kind: 'conversion-reverted';
			digest: string;
			/** The conflict's txid, display order. */
			conflictTxid: string;
			/** The candidate's input the conflict spends. */
			inputIndex: number;
			height: number;
	  }
	/**
	 * Our own chain view's verdict on the released candidate (#2151 Step 6b,
	 * section 2): a conflict spending one of its non-shared inputs reached
	 * its depth; `height` is the conflict's block height. Kept so a
	 * restarted requester still holds it; a later row replaces it.
	 */
	| {
			kind: 'conversion-conflict';
			digest: string;
			/** The conflict's txid, display order. */
			conflictTxid: string;
			/** The candidate's input the conflict spends. */
			inputIndex: number;
			height: number;
	  }
	/** The host heard of the revert (#2151 Step 6a, section 4). */
	| { kind: 'conversion-revert-told'; digest: string }
	/**
	 * This side's own signed cancel of the released candidate (#2151 Step
	 * 6c1, section 2): the first one recorded, which every broadcast of a
	 * cancel reads. `fee` is its fee in sats, decimal, from the prevouts
	 * checked at the record, so a repeat needs no fetch of added inputs
	 * (v1.3 item 4).
	 */
	| ({ kind: 'conversion-cancelled'; digest: string } & IConversionCancelled)
	/**
	 * This side's own child of the released candidate, the fee payer's
	 * CPFP (#2151 Step 6d, section 3): at most one per digest, which every
	 * broadcast of the child reads. `fee` is its fee in sats, decimal, from
	 * the prevouts checked at the record, so a repeat needs no read of them;
	 * `feeratePerKw` is the target it was signed for.
	 */
	| ({ kind: 'conversion-bumped'; digest: string } & IConversionBumped)
	/**
	 * The reverted candidate was seen at a block height after all (#2151
	 * Step 6a, section 5 and v1.4 item 1): the residual. `txid` is the
	 * candidate's, display order.
	 */
	| {
			kind: 'conversion-reverted-confirmed';
			digest: string;
			txid: string;
			height: number;
	  }
	/**
	 * A close of the released candidate's parent output reached 6 blocks
	 * deep (#2151 Step 6c2, section 2.1): the candidate can never confirm,
	 * and the release ends. `closeTxid` is the close's txid, display order;
	 * `height` its block height.
	 */
	| {
			kind: 'conversion-parent-closed';
			digest: string;
			closeTxid: string;
			height: number;
	  }
	/**
	 * After an adoption a reorganisation undid (a `reconcile` on disk), a
	 * conflict 6 blocks deep spends one of the adopted candidate's own
	 * inputs (#2151 Step 6c2, section 3.2): it can never confirm. Each side
	 * records its own verdict; there is no exchange.
	 */
	| {
			kind: 'conversion-stuck';
			digest: string;
			/** The conflict's txid, display order. */
			conflictTxid: string;
			/** The candidate's input the conflict spends. */
			inputIndex: number;
			height: number;
	  }
	/**
	 * The released candidate's adoption was refused by a rule of the record
	 * writer with the candidate in a block at its lock depth (#2366): the
	 * channel is held while it stands. `blockHash` is the anchor's block,
	 * display order, and `height` the candidate's block height.
	 */
	| {
			kind: 'conversion-adoption-refused';
			digest: string;
			blockHash: string;
			height: number;
	  }
	/** The refused candidate left the chain (#2366): the standing refusal ends. */
	| { kind: 'conversion-refused-left'; digest: string }
	/**
	 * Our lock stands on the confirmed candidate and the peer's is overdue
	 * (#2317): the channel is held until the peer's `peer` lock event.
	 */
	| { kind: 'conversion-peer-overdue'; digest: string };

/** A recorded cancel (#2151 Step 6c1, section 2 and v1.3 item 4). */
export interface IConversionCancelled {
	/** The signed cancel, lowercase hex. */
	transaction: string;
	cause: 'operator' | 'timeout';
	/** Its fee in sats, decimal. */
	fee: string;
}

/** A recorded bump (#2151 Step 6d, section 3). */
export interface IConversionBumped {
	/** The signed child, lowercase hex. */
	transaction: string;
	/** Its fee in sats, decimal. */
	fee: string;
	/** The target it was signed for. */
	feeratePerKw: number;
}

/** A retained conversion with whether it was released or dropped, and what followed. */
export type IFinalConversionState = IFinalConversionExits & {
	released: boolean;
	dropped: boolean;
	/** The `funding-reserved` outpoints, once reserved. */
	reserved?: string[];
	/** The release's funding, once released. */
	funding?: IFinalConversionFunding;
	/** The giver's `conversion-funded` transaction, hex. */
	funded?: string;
	unanswered?: boolean;
	/** The attempt id of the withdrawal that dropped it, when the drop names one. */
	dropAttempt?: string;
	told?: boolean;
	/** The released candidate's lock events, in order (#2151 Step 5a, 2.2). */
	locks: IAssetSpliceLockEvent[];
	/** Each lock event's block height, when it carries one: a `local` only. */
	lockHeights: (number | undefined)[];
	/** The host's confirmation of the adopted candidate (4.3). */
	confirmed?: { txid: string; blockHash: string };
	/** The last `conversion-conflict`, our own verdict (#2151 Step 6b, section 2). */
	conflict?: { conflictTxid: string; inputIndex: number; height: number };
	/** The revert's conflict (#2151 Step 6a, section 1). */
	reverted?: { conflictTxid: string; inputIndex: number; height: number };
	/** The host heard of the revert (section 4). */
	revertTold?: boolean;
	/** This side's recorded cancel (#2151 Step 6c1, section 2). */
	cancelled?: IConversionCancelled;
	/** The reverted candidate's later confirmation, the residual (section 5). */
	revertedConfirmed?: { txid: string; height: number };
	/** A close of the parent ended the release, 6 blocks deep (#2151 Step 6c2, section 2.1). */
	parentClosed?: { closeTxid: string; height: number };
	/** The adopted candidate's input was spent elsewhere after its reconcile (#2151 Step 6c2, section 3.2). */
	stuck?: { conflictTxid: string; inputIndex: number; height: number };
	/** This side's recorded bump, its last row (#2151 Step 6d, section 3). */
	bumped?: IConversionBumped;
	/** The standing refusal of the candidate's adoption (#2366), until it left the chain. */
	adoptionRefused?: { blockHash: string; height: number };
	/** The peer's lock is overdue (#2317), until it arrives. */
	peerOverdue?: boolean;
};

/** A released, undropped candidate as the transport's released entries read it (section 6.3). */
export interface IReleasedFinalConversion {
	digest: string;
	/** The candidate's txid, display order. */
	candidate: string;
	funding: IFinalConversionFunding;
	/** The giver's `conversion-funded` transaction, hex. */
	funded?: string;
	unanswered?: boolean;
}

export const FINAL_CONVERSION_TEXTS = {
	reserved: 'Asset conversion funding input is already reserved',
	walletHeld: 'Asset conversion records cannot be read; wallet funding is held',
	/** An exit asked of a channel with a released candidate names no funding (#2151 Step 4c2, 1.1). */
	exitChoice: 'Asset conversion exit needs its funding outpoint named',
	/** A scope that does not read, before its message: the start's report and a restore's result (#2151 Step 7, 4.2). */
	unreadable: 'Asset conversion records cannot be read: '
} as const;

/**
 * The texts of a conversion's revert (#2151 Step 6a, sections 1, 4 and 5
 * and v1.4 item 5). The attempt record's close has its own canonical
 * reason, `CONVERSION_REVERTED_REASON`.
 */
export const CONVERSION_REVERT_TEXTS = {
	/** A writer of a row the parser refuses after the revert (v1.1 items 2 and 6). */
	reverted: 'Conversion exits were reverted',
	/** The record writer and its input never adopt a reverted candidate (v1.1 item 6). */
	typeReverted: 'Asset conversion was reverted',
	/** The revert writer: a `local`, `reconcile` or `conversion-confirmed` row, or an adoption (Q4). */
	locked: 'Asset conversion cannot revert once its lock is on disk',
	exitRequested: 'Asset conversion cannot revert once an exit is requested',
	closing: 'Asset conversion cannot revert once a close started',
	/** The hook: the candidate at a height or at depth on our chain view, or in a lock sample (Q4, v1.1 item 4). */
	inBlock: 'Asset conversion cannot revert a candidate seen in a block',
	/** The hook: an observed close other than a mempool-only close of the parent (v1.1 item 4). */
	closed: 'Asset conversion cannot revert a closed channel',
	/** The late confirmation's report and the hold's refusal (section 5, v1.1 item 8). */
	confirmedLate: 'Asset conversion funding confirmed after its revert',
	/** The host's `revertConversionFunding` threw; the message follows (section 4). */
	hostFailed: 'Asset conversion host revert failed: '
} as const;

/** The texts of a released conversion's end at its parent's close (#2151 Step 6c2, sections 2 and 5). */
export const CONVERSION_PARENT_CLOSE_TEXTS = {
	/** The report at the row's write (section 2.5). */
	parentClosed: 'Asset conversion ended by a close of its parent',
	/** A writer of a row the parser refuses after the row (section 2.2, v1.1 item 7). */
	ended: 'Conversion exits ended by a close of their parent',
	/** The row's writer on an adopted digest (section 2.2). */
	parentAdopted: 'An adopted conversion does not end by a parent close'
} as const;

/**
 * The stuck case's texts (#2151 Step 6c2, sections 3 and 5, v1.1 items 11
 * and 12): the reports at the row's write, by our commitment at N's
 * revocation, and the row writer's refusal.
 */
export const CONVERSION_STUCK_TEXTS = {
	stuck:
		"Asset conversion funding was double-spent after its adoption; this side's parent exit is open",
	stuckRevoked:
		"Asset conversion funding was double-spent after its adoption; this side's parent commitment is revoked, so its parent exit stays closed",
	stuckUnread:
		"Asset conversion funding was double-spent after its adoption; this side's revocation state cannot be read, so its parent exit stays closed",
	notStuck:
		'Asset conversion funding did not leave the chain after its adoption'
} as const;

function invalid(): never {
	throw new Error('Invalid conversion exits');
}
function hex(v: unknown, bytes?: number): string {
	if (
		typeof v !== 'string' ||
		!v.length ||
		v.length % 2 ||
		!/^[0-9a-f]+$/.test(v) ||
		(bytes !== undefined && v.length !== bytes * 2)
	)
		invalid();
	return v;
}
function decimal(v: unknown): string {
	if (typeof v !== 'string' || !/^(0|[1-9][0-9]*)$/.test(v)) invalid();
	return v;
}
function signedDecimal(v: unknown): string {
	if (typeof v !== 'string' || !/^(0|-?[1-9][0-9]*)$/.test(v)) invalid();
	return v;
}
function index(v: unknown, below: number): number {
	if (!Number.isSafeInteger(v) || (v as number) < 0 || (v as number) >= below)
		invalid();
	return v as number;
}
function count(v: unknown): number {
	if (!Number.isSafeInteger(v) || (v as number) < 0) invalid();
	return v as number;
}
function transaction(v: unknown): Transaction {
	try {
		return Transaction.fromHex(hex(v));
	} catch {
		invalid();
	}
}
function keysOf(v: object, names: string[]): void {
	const keys = Object.keys(v);
	if (keys.length !== names.length || !names.every((k) => keys.includes(k)))
		invalid();
}
const OUTPOINT = /^[0-9a-f]{64}:(0|[1-9][0-9]*)$/;

/** `<txid>:<vout>` of each input index, in that order, as FSF names the local wallet inputs. */
export function conversionInputOutpoints(
	tx: Transaction,
	indices: readonly number[]
): string[] {
	return indices.map(
		(i) =>
			Buffer.from(tx.ins[i].hash).reverse().toString('hex') +
			':' +
			tx.ins[i].index
	);
}

/** The outpoints of a `funding-reserved` event, checked. */
function outpoints(v: unknown): string[] {
	if (
		!Array.isArray(v) ||
		v.some((o) => typeof o !== 'string' || !OUTPOINT.test(o)) ||
		new Set(v).size !== v.length
	)
		invalid();
	return [...(v as string[])];
}

/** A release's `funding` object, its shape checked (section 6.2), not its signatures. */
export function checkedConversionFunding(
	v: unknown
): IFinalConversionFunding & { tx: Transaction } {
	if (!v || typeof v !== 'object' || Array.isArray(v)) invalid();
	const f = v as IFinalConversionFunding;
	if (f.role !== 'giver' && f.role !== 'taker') invalid();
	const taker = f.role === 'taker';
	hex(f.wire);
	if (taker) {
		hex(f.peerWire);
		transaction(f.transaction);
	} else if (f.peerWire !== undefined || f.transaction !== undefined) invalid();
	const tx = transaction(f.unsigned);
	const inputs = tx.ins.length;
	index(f.fundingIndex, tx.outs.length);
	index(f.sharedIndex, inputs);
	for (const list of [f.localInputs, f.peerInputs])
		if (!Array.isArray(list)) invalid();
	for (const i of [...f.localInputs, ...f.peerInputs]) index(i, inputs);
	if (
		!Array.isArray(f.scripts) ||
		!Array.isArray(f.values) ||
		f.scripts.length !== inputs ||
		f.values.length !== inputs
	)
		invalid();
	for (const script of f.scripts) hex(script);
	for (const value of f.values) decimal(value);
	hex(f.localNonce, 66);
	hex(f.peerNonce, 66);
	hex(f.localTxComplete);
	hex(f.peerTxComplete);
	hex(f.peerCommit);
	hex(f.attempt, 32);
	const t = f.terms;
	if (!t || typeof t !== 'object') invalid();
	transaction(t.parent);
	count(t.parentIndex);
	for (const key of [t.oldLocalKey, t.oldPeerKey, t.newLocalKey, t.newPeerKey])
		hex(key, 33);
	const roots = t.conversionRoots;
	if (
		!roots ||
		typeof roots !== 'object' ||
		(roots.parent === undefined) === (roots.candidate === undefined)
	)
		invalid();
	hex(roots.parent ?? roots.candidate, 32);
	if (typeof t.localIsSpliceInitiator !== 'boolean') invalid();
	signedDecimal(t.localDelta);
	signedDecimal(t.peerDelta);
	decimal(t.localFeeBudget);
	decimal(t.dust);
	count(t.feerate);
	count(t.locktime);
	// #2151 Step 6d (section 2): this side's own outputs, when the release
	// names them, are distinct outputs of the candidate other than its
	// funding output.
	const own: unknown = f.localOutputs;
	if (own !== undefined) {
		if (!Array.isArray(own) || new Set(own).size !== own.length) invalid();
		for (const n of own)
			if (index(n, tx.outs.length) === f.fundingIndex) invalid();
	}
	return { ...f, tx };
}

/**
 * A release's facts as the funding code reads them (#2151 Step 4c1): the
 * candidate, its digest the shared input's key-path sighash, the terms and
 * both shared nonces. Throws "Invalid conversion exits" on a bad shape.
 */
export function conversionFundingFacts(funding: IFinalConversionFunding): {
	c: IFinalSpliceCandidate;
	terms: IFinalSpliceTerms;
	localNonce: Buffer;
	peerNonce: Buffer;
} {
	const f = checkedConversionFunding(funding);
	const t = f.terms;
	const scripts = f.scripts.map((s) => Buffer.from(s, 'hex'));
	const values = f.values.map(Number);
	let digest: Buffer;
	try {
		digest = taprootKeySpendSighash(f.tx, f.sharedIndex, scripts, values);
	} catch {
		invalid();
	}
	const root = (r?: string): Buffer | undefined =>
		r === undefined ? undefined : Buffer.from(r, 'hex');
	return {
		c: {
			tx: f.tx,
			fundingIndex: f.fundingIndex,
			sharedIndex: f.sharedIndex,
			scripts,
			values,
			localInputs: [...f.localInputs],
			peerInputs: [...f.peerInputs],
			outputOwners: [false, false],
			digest
		},
		terms: {
			conversionRoots: {
				...(t.conversionRoots.parent !== undefined && {
					parent: root(t.conversionRoots.parent)
				}),
				...(t.conversionRoots.candidate !== undefined && {
					candidate: root(t.conversionRoots.candidate)
				})
			},
			parent: Transaction.fromHex(t.parent),
			parentIndex: t.parentIndex,
			oldLocalKey: Buffer.from(t.oldLocalKey, 'hex'),
			oldPeerKey: Buffer.from(t.oldPeerKey, 'hex'),
			newLocalKey: Buffer.from(t.newLocalKey, 'hex'),
			newPeerKey: Buffer.from(t.newPeerKey, 'hex'),
			localIsSpliceInitiator: t.localIsSpliceInitiator,
			localDelta: BigInt(t.localDelta),
			peerDelta: BigInt(t.peerDelta),
			localFeeBudget: BigInt(t.localFeeBudget),
			feerate: t.feerate,
			dust: BigInt(t.dust),
			locktime: t.locktime
		},
		localNonce: Buffer.from(f.localNonce, 'hex'),
		peerNonce: Buffer.from(f.peerNonce, 'hex')
	};
}
function plainHolder(v: IPlainHolderRecovery): IPlainHolderRecovery {
	if (
		!v ||
		typeof v !== 'object' ||
		!Number.isSafeInteger(v.feeratePerKw) ||
		v.feeratePerKw < 0 ||
		!Array.isArray(v.htlcs) ||
		v.htlcs.length
	)
		invalid();
	return {
		point: hex(v.point, 33),
		localBalanceMsat: decimal(v.localBalanceMsat),
		remoteBalanceMsat: decimal(v.remoteBalanceMsat),
		feeratePerKw: v.feeratePerKw,
		htlcs: []
	};
}
function plainBranch(v: IPlainExitBranch): IPlainExitBranch {
	if (
		!isFinalTaprootTypeHex(v.channelType) ||
		!Number.isSafeInteger(v.minimumDepth) ||
		v.minimumDepth < 1 ||
		!Number.isSafeInteger(v.outputIndex) ||
		v.outputIndex < 0
	)
		invalid();
	const fundingTxid = hex(v.fundingTxid, 32);
	const commitment = (raw: string, local: boolean): string => {
		let tx: Transaction;
		try {
			tx = Transaction.fromHex(hex(raw));
		} catch {
			invalid();
		}
		if (
			tx.toHex() !== raw ||
			tx.ins.length !== 1 ||
			tx.ins[0].index !== v.outputIndex ||
			!tx.ins[0].hash.equals(Buffer.from(fundingTxid, 'hex').reverse()) ||
			(local ? !tx.hasWitnesses() : tx.hasWitnesses())
		)
			invalid();
		return raw;
	};
	return {
		type: 'plain',
		channelType: v.channelType,
		minimumDepth: v.minimumDepth,
		funding: canonicalSpliceFunding(v.funding),
		fundingTxid,
		outputIndex: v.outputIndex,
		localCommitment: commitment(v.localCommitment, true),
		remoteCommitment: commitment(v.remoteCommitment, false),
		localRecovery: plainHolder(v.localRecovery),
		remoteRecovery: plainHolder(v.remoteRecovery)
	};
}

/** The canonical form of a branch: the asset branch checks of the exit proofs, or the plain shape. */
export function canonicalFinalExitBranch(
	v: IFinalExitBranch
): IFinalExitBranch {
	if (!v || typeof v !== 'object') invalid();
	if (v.type === 'plain') return plainBranch(v);
	if (v.type !== 'asset') invalid();
	const { type: _type, feeratePerKw, ...rest } = v;
	if (!Number.isSafeInteger(feeratePerKw) || feeratePerKw < 0) invalid();
	return { type: 'asset', feeratePerKw, ...validateAssetExitBranch(rest) };
}

/**
 * The scope's conversions, read strictly (#2151 Steps 4b and 4c1, section
 * 6.2): per digest, its `conversion-exits`, then optionally its
 * `funding-reserved`, then either its drop (then optionally
 * `conversion-told`) or its release (then, at a giver, a
 * `conversion-funded` and a `conversion-unanswered`, each at most once, in
 * either order). A release needs its reservation, whose outpoints are
 * exactly those its `funding.localInputs` name; a funded transaction is the
 * released candidate. Since #2151 Step 5a a release is followed by its lock
 * events, in an order the lock's own history accepts and with the
 * release's terms, and then by at most one `conversion-confirmed`, once
 * both a `local` and a `peer` are in and before any `reconcile`; since
 * Step 5b one `reconcile` may follow the confirmation, and nothing after
 * it. Since Step 6a (section 1, v1.1 items 2 and 7) a release with no
 * `local`, no `reconcile` and no confirmation may be followed by one
 * `conversion-reverted`, naming a conflict other than the candidate on
 * one of the release's non-shared inputs at a block height; after it only
 * `conversion-revert-told` and `conversion-reverted-confirmed` (naming the
 * candidate), each at most once, in either order. Since Step 6b (section
 * 2) a release with no revert and no confirmation may be followed by any
 * number of `conversion-conflict` rows, each naming a conflict as the
 * revert does; the last one is kept. Since Step 6c2 (sections 2.1 and 3.2,
 * v1.1 item 10) a release with no revert, no confirmation and no
 * `reconcile` may be followed by one `conversion-parent-closed`, naming a
 * close other than the candidate and the parent at a block height; and a
 * release with a `reconcile` by one `conversion-stuck`, naming a conflict
 * as the revert does. After either only `conversion-revert-told`, once.
 * Since Step 6d (section 3) a release whose funding names this side's own
 * outputs, at a giver once funded, with no revert, confirmation, end, cancel
 * of ours, verdict, `local` or `reconcile`, may be followed by one
 * `conversion-bumped`: a child that spends no outpoint twice, no input of
 * the candidate and at least one candidate output, each of them this side's
 * own, with a canonical fee and a target of 1 to 250,000 sat/kw. It adds no
 * rule to any other row. Since #2366 a release with no revert, end,
 * confirmation or `reconcile` may be followed by one
 * `conversion-adoption-refused` at a block hash and height, and while it
 * stands by no `local`; one `conversion-refused-left` ends it, before any
 * revert or end, and another refusal may follow. Since #2317 a release
 * whose only lock events are `local` ones, with no revert, end or standing
 * refusal, may be followed by one `conversion-peer-overdue`, which the
 * `peer` lock event ends. The shapes are checked, not the signatures, and
 * the channel id is the writer's to check. Anything else, and any other
 * kind, throws "Invalid conversion exits".
 */
export function checkedFinalConversions(
	events: readonly unknown[]
): IFinalConversionState[] {
	const out: IFinalConversionState[] = [];
	const byDigest = new Map<string, IFinalConversionState>();
	const retained = (digest: unknown): IFinalConversionState => {
		const c = byDigest.get(hex(digest, 32));
		if (!c) invalid();
		return c;
	};
	for (const e of events) {
		if (!e || typeof e !== 'object') invalid();
		const event = e as FinalConversionEvent;
		if (event.kind === 'conversion-exits') {
			const c: IFinalConversionState = {
				stateNumber: event.stateNumber,
				digest: event.digest,
				parent: event.parent,
				candidate: event.candidate,
				released: false,
				dropped: false,
				locks: [],
				lockHeights: []
			};
			out.push(c);
			byDigest.set(event.digest, c);
		} else if (event.kind === 'funding-reserved') {
			keysOf(event, ['kind', 'digest', 'localOutpoints']);
			const c = retained(event.digest);
			if (c.reserved || c.released || c.dropped) invalid();
			c.reserved = outpoints(event.localOutpoints);
		} else if (event.kind === 'conversion-released') {
			keysOf(event, ['kind', 'digest', 'funding']);
			const c = retained(event.digest);
			if (c.released || c.dropped || !c.reserved) invalid();
			const f = checkedConversionFunding(event.funding);
			const named = conversionInputOutpoints(f.tx, f.localInputs);
			if (
				named.length !== c.reserved.length ||
				named.some((o, i) => o !== c.reserved![i])
			)
				invalid();
			c.released = true;
			c.funding = event.funding;
		} else if (event.kind === 'conversion-funded') {
			keysOf(event, ['kind', 'digest', 'transaction']);
			const c = retained(event.digest);
			if (!c.released || c.funding?.role !== 'giver' || c.funded !== undefined)
				invalid();
			// Nothing of the funding step follows a revert (#2151 Step 6a, v1.1
			// item 2), nor either end of #2151 Step 6c2 (sections 2.1 and 3.2).
			if (c.reverted || ended(c)) invalid();
			if (
				transaction(event.transaction).getId() !==
				Transaction.fromHex(c.funding.unsigned).getId()
			)
				invalid();
			c.funded = event.transaction;
		} else if (event.kind === 'conversion-unanswered') {
			keysOf(event, ['kind', 'digest']);
			const c = retained(event.digest);
			if (!c.released || c.funding?.role !== 'giver' || c.unanswered) invalid();
			if (c.reverted || ended(c)) invalid();
			c.unanswered = true;
		} else if (event.kind === 'conversion-dropped') {
			const keys = Object.keys(event);
			if (keys.length === 3) keysOf(event, ['kind', 'digest', 'attempt']);
			else if (keys.length !== 2) invalid();
			const c = retained(event.digest);
			if (c.dropped || c.released) invalid();
			if (keys.length === 3) c.dropAttempt = hex(event.attempt, 32);
			c.dropped = true;
		} else if (event.kind === 'conversion-told') {
			keysOf(event, ['kind', 'digest']);
			const c = retained(event.digest);
			if (!c.dropped || c.told) invalid();
			c.told = true;
		} else if (event.kind === 'conversion-lock') {
			const keys = Object.keys(event);
			keysOf(
				event,
				keys.includes('blockHeight')
					? ['kind', 'digest', 'event', 'blockHeight']
					: ['kind', 'digest', 'event']
			);
			const c = retained(event.digest);
			if (!c.released || c.dropped || !c.funding) invalid();
			// A reverted candidate is never locked (#2151 Step 6a, section 1),
			// nor one a parent close ended (#2151 Step 6c2, section 2.1). A
			// stuck row follows a `reconcile`, after which the lock event's
			// own check refuses every lock event.
			if (c.reverted || c.parentClosed) invalid();
			const lock = checkedLockEvent(event.event, c);
			// No lock of ours on a refused candidate (#2366).
			if (c.adoptionRefused && lock.kind === 'local') invalid();
			// After the confirmation only one `reconcile` (#2151 Step 5b, 6.2):
			// the lock event's own check refuses anything after a reconcile.
			if (c.confirmed && lock.kind !== 'reconcile') invalid();
			// A `local` carries its block height, which the writer always
			// writes; no other event has one (#2151 Step 5a, v2.4 item 7).
			if (
				lock.kind === 'local'
					? !Number.isSafeInteger(event.blockHeight) ||
					  (event.blockHeight as number) < 1
					: event.blockHeight !== undefined
			)
				invalid();
			c.locks.push(lock);
			c.lockHeights.push(event.blockHeight);
			if (lock.kind === 'peer') delete c.peerOverdue;
		} else if (event.kind === 'conversion-reverted') {
			keysOf(event, ['kind', 'digest', 'conflictTxid', 'inputIndex', 'height']);
			const c = retained(event.digest);
			// Only the release sets the funding (#2151 Step 6a, section 1).
			// Never after a parent close (#2151 Step 6c2, section 2.1); a stuck
			// row needs the `reconcile` refused below.
			const f = c.funding;
			if (!f || c.reverted || c.parentClosed) invalid();
			// Never once our own lock or a reconcile is on disk, nor after the
			// confirmation (Q4): the peer adopts only after our `local`, so its
			// `peer` row alone does not refuse it (N7).
			if (
				c.confirmed ||
				c.locks.some(
					(l): boolean => l.kind === 'local' || l.kind === 'reconcile'
				)
			)
				invalid();
			// The conflict is another transaction, on a non-shared input of the
			// release, at a block height (v1.1 item 7).
			if (hex(event.conflictTxid, 32) === c.candidate.fundingTxid) invalid();
			if (
				event.inputIndex === f.sharedIndex ||
				![...f.localInputs, ...f.peerInputs].includes(event.inputIndex)
			)
				invalid();
			if (!Number.isSafeInteger(event.height) || event.height < 1) invalid();
			c.reverted = {
				conflictTxid: event.conflictTxid,
				inputIndex: event.inputIndex,
				height: event.height
			};
		} else if (event.kind === 'conversion-conflict') {
			keysOf(event, ['kind', 'digest', 'conflictTxid', 'inputIndex', 'height']);
			const c = retained(event.digest);
			// After the release only, and never once reverted or confirmed: the
			// verdict is what a revert would record (#2151 Step 6b, section 2).
			const f = c.funding;
			if (!f || c.reverted || c.confirmed) invalid();
			// Nor after either end of #2151 Step 6c2 (sections 2.1 and 3.2).
			if (ended(c)) invalid();
			if (hex(event.conflictTxid, 32) === c.candidate.fundingTxid) invalid();
			if (
				event.inputIndex === f.sharedIndex ||
				![...f.localInputs, ...f.peerInputs].includes(event.inputIndex)
			)
				invalid();
			if (!Number.isSafeInteger(event.height) || event.height < 1) invalid();
			c.conflict = {
				conflictTxid: event.conflictTxid,
				inputIndex: event.inputIndex,
				height: event.height
			};
		} else if (event.kind === 'conversion-cancelled') {
			keysOf(event, ['kind', 'digest', 'transaction', 'cause', 'fee']);
			const c = retained(event.digest);
			// After the release only: only the release sets the funding, and
			// a released digest is never dropped.
			const f = c.funding;
			if (!f) invalid();
			// The first cancel is the one every broadcast reads: a second,
			// even an identical one, is refused (its writer skips a repeat).
			// Never after a parent close (#2151 Step 6c2, section 2.1); a stuck
			// row needs the `reconcile` refused below.
			if (c.cancelled || c.parentClosed) invalid();
			// A cancel after the revert or our own lock could never undo
			// anything: the revert refuses from our `local` on (Q4). A
			// `peer` row alone does not refuse it (N7). The confirmation
			// needs our `local`, so its check is a guard only.
			if (
				c.reverted ||
				c.confirmed ||
				c.locks.some(
					(l): boolean => l.kind === 'local' || l.kind === 'reconcile'
				)
			)
				invalid();
			if (event.cause !== 'operator' && event.cause !== 'timeout') invalid();
			decimal(event.fee);
			const tx = transaction(event.transaction);
			// It spends one of this side's reserved coins, so 6b's input watch
			// sees it, and no other input of the candidate: the shared input
			// and the peer's inputs are not ours to spend.
			const unsigned = Transaction.fromHex(f.unsigned);
			const candidate = new Set(
				conversionInputOutpoints(
					unsigned,
					unsigned.ins.map((_i, n): number => n)
				)
			);
			const local = new Set(conversionInputOutpoints(unsigned, f.localInputs));
			const spends = conversionInputOutpoints(
				tx,
				tx.ins.map((_i, n): number => n)
			);
			if (!spends.some((o): boolean => (c.reserved ?? []).includes(o)))
				invalid();
			if (spends.some((o): boolean => candidate.has(o) && !local.has(o)))
				invalid();
			c.cancelled = {
				transaction: event.transaction,
				cause: event.cause,
				fee: event.fee
			};
		} else if (event.kind === 'conversion-bumped') {
			keysOf(event, ['kind', 'digest', 'transaction', 'fee', 'feeratePerKw']);
			const c = retained(event.digest);
			// After a release that names this side's own outputs (#2151 Step
			// 6d, section 2): one written before 6d is never bumped. Only the
			// release sets the funding, and a released digest is never
			// dropped.
			const f = c.funding;
			const own = f?.localOutputs;
			if (!f || !own) invalid();
			// A giver holds its candidate signed from its funded row.
			if (f.role === 'giver' && c.funded === undefined) invalid();
			// One child per digest (M3): every broadcast reads it. None after an
			// end, our cancel or our verdict, which a child could only make
			// dearer, nor once our lock or a reconcile is on disk. A `peer` row
			// alone is no bar, as for the cancel.
			if (
				c.bumped ||
				c.reverted ||
				c.confirmed ||
				ended(c) ||
				c.cancelled ||
				c.conflict ||
				c.locks.some(
					(l): boolean => l.kind === 'local' || l.kind === 'reconcile'
				)
			)
				invalid();
			decimal(event.fee);
			// The bump's target is capped as the cancel's is, at 250,000 sat/kw.
			const rate: unknown = event.feeratePerKw;
			if (
				!Number.isSafeInteger(rate) ||
				(rate as number) < 1 ||
				(rate as number) > 250_000
			)
				invalid();
			const tx = transaction(event.transaction);
			const unsigned = Transaction.fromHex(f.unsigned);
			const candidate = unsigned.getId();
			const inputs = new Set(
				conversionInputOutpoints(
					unsigned,
					unsigned.ins.map((_i, n): number => n)
				)
			);
			const spends = conversionInputOutpoints(
				tx,
				tx.ins.map((_i, n): number => n)
			);
			// A child spends no outpoint twice and no input of the candidate:
			// that would be a cancel or a conflict, never a bump.
			if (
				new Set(spends).size !== spends.length ||
				spends.some((o): boolean => inputs.has(o))
			)
				invalid();
			// At least one candidate output, each of them this side's own.
			const outputs = tx.ins
				.filter(
					(i): boolean =>
						Buffer.from(i.hash).reverse().toString('hex') === candidate
				)
				.map((i): number => i.index);
			if (!outputs.length || outputs.some((n): boolean => !own.includes(n)))
				invalid();
			c.bumped = {
				transaction: event.transaction,
				fee: event.fee,
				feeratePerKw: event.feeratePerKw
			};
		} else if (event.kind === 'conversion-revert-told') {
			keysOf(event, ['kind', 'digest']);
			const c = retained(event.digest);
			// After a revert, or since #2151 Step 6c2 (sections 2.1 and 3.2) a
			// parent close or a stuck row: once, whichever ended it.
			if (!(c.reverted || ended(c)) || c.revertTold) invalid();
			c.revertTold = true;
		} else if (event.kind === 'conversion-reverted-confirmed') {
			keysOf(event, ['kind', 'digest', 'txid', 'height']);
			const c = retained(event.digest);
			if (!c.reverted || c.revertedConfirmed) invalid();
			if (hex(event.txid, 32) !== c.candidate.fundingTxid) invalid();
			if (!Number.isSafeInteger(event.height) || event.height < 1) invalid();
			c.revertedConfirmed = { txid: event.txid, height: event.height };
		} else if (event.kind === 'conversion-confirmed') {
			keysOf(event, ['kind', 'digest', 'txid', 'blockHash']);
			const c = retained(event.digest);
			if (!c.released || c.dropped || c.confirmed || !c.funding) invalid();
			// Never after a revert (#2151 Step 6a, section 1), nor a parent
			// close (#2151 Step 6c2, section 2.1); a stuck row needs the
			// `reconcile` refused below.
			if (c.reverted || c.parentClosed) invalid();
			if (
				hex(event.txid, 32) !==
					Transaction.fromHex(c.funding.unsigned).getId() ||
				!c.locks.some((l): boolean => l.kind === 'local') ||
				!c.locks.some((l): boolean => l.kind === 'peer') ||
				// Never after a reconcile (#2151 Step 5b, v1.1 item 13).
				c.locks.some((l): boolean => l.kind === 'reconcile')
			)
				invalid();
			c.confirmed = { txid: event.txid, blockHash: hex(event.blockHash, 32) };
		} else if (event.kind === 'conversion-parent-closed') {
			keysOf(event, ['kind', 'digest', 'closeTxid', 'height']);
			const c = retained(event.digest);
			// After the release, which alone sets the funding (#2151 Step 6c2,
			// section 2.1). Lock rows before it are no bar: with the parent's
			// output spent 6 deep the candidate can never confirm, whatever
			// either side locked. A `reconcile` is (v1.1 item 10): it implies
			// a record, which the writer refuses, and a stuck row needs one.
			const f = c.funding;
			if (!f || c.reverted || c.confirmed || c.parentClosed) invalid();
			if (c.locks.some((l): boolean => l.kind === 'reconcile')) invalid();
			// The close is another transaction than the candidate and the
			// parent, at a block height.
			const close = hex(event.closeTxid, 32);
			if (close === c.candidate.fundingTxid) invalid();
			if (close === Transaction.fromHex(f.terms.parent).getId()) invalid();
			if (!Number.isSafeInteger(event.height) || event.height < 1) invalid();
			c.parentClosed = { closeTxid: event.closeTxid, height: event.height };
		} else if (event.kind === 'conversion-stuck') {
			keysOf(event, ['kind', 'digest', 'conflictTxid', 'inputIndex', 'height']);
			const c = retained(event.digest);
			// After a `reconcile` of the digest only (#2151 Step 6c2, section
			// 3.2), and once. A revert and a parent close never meet a
			// `reconcile`: each refuses the other's rows.
			const f = c.funding;
			if (!f || !c.locks.some((l): boolean => l.kind === 'reconcile'))
				invalid();
			if (c.stuck) invalid();
			// The conflict is another transaction, on a non-shared input of the
			// release, at a block height, as a revert's is.
			if (hex(event.conflictTxid, 32) === c.candidate.fundingTxid) invalid();
			if (
				event.inputIndex === f.sharedIndex ||
				![...f.localInputs, ...f.peerInputs].includes(event.inputIndex)
			)
				invalid();
			if (!Number.isSafeInteger(event.height) || event.height < 1) invalid();
			c.stuck = {
				conflictTxid: event.conflictTxid,
				inputIndex: event.inputIndex,
				height: event.height
			};
		} else if (event.kind === 'conversion-adoption-refused') {
			keysOf(event, ['kind', 'digest', 'blockHash', 'height']);
			const c = retained(event.digest);
			// After the release and before any end, confirmation or
			// `reconcile`, and one at a time (#2366): its `conversion-refused-left`
			// ends it.
			if (!c.funding || c.reverted || ended(c) || c.confirmed) invalid();
			if (c.locks.some((l): boolean => l.kind === 'reconcile')) invalid();
			if (c.adoptionRefused) invalid();
			hex(event.blockHash, 32);
			if (!Number.isSafeInteger(event.height) || event.height < 1) invalid();
			c.adoptionRefused = { blockHash: event.blockHash, height: event.height };
		} else if (event.kind === 'conversion-refused-left') {
			keysOf(event, ['kind', 'digest']);
			const c = retained(event.digest);
			if (!c.adoptionRefused || c.reverted || ended(c)) invalid();
			delete c.adoptionRefused;
		} else if (event.kind === 'conversion-peer-overdue') {
			keysOf(event, ['kind', 'digest']);
			const c = retained(event.digest);
			if (!c.funding || c.reverted || ended(c) || c.adoptionRefused) invalid();
			// Our own lock alone: a `peer` leaves nothing overdue, and a
			// confirmation or a `reconcile` follows one.
			if (!c.locks.length || c.locks.some((l): boolean => l.kind !== 'local'))
				invalid();
			if (c.peerOverdue) invalid();
			c.peerOverdue = true;
		} else invalid();
	}
	return out;
}

/**
 * Whether a conversion's candidate can hold units the host has not taken
 * (#2403): from the release, which is on disk before our signature leaves,
 * until the host confirmed the candidate, it was reverted, or its parent was
 * closed. A confirmed one that a reorganisation took back counts again, and
 * so does a reverted one that confirmed after all.
 */
export function conversionAtStake(c: IFinalConversionState): boolean {
	if (!c.released || c.parentClosed) return false;
	if (c.reverted) return !!c.revertedConfirmed;
	return !c.confirmed || c.locks.some((l): boolean => l.kind === 'reconcile');
}

/** Either end of #2151 Step 6c2: a parent close or a stuck row; after either only `conversion-revert-told`. */
function ended(c: IFinalConversionState): boolean {
	return !!c.parentClosed || !!c.stuck;
}

/**
 * One lock event of a released candidate, checked against the release's
 * terms and the digest's earlier lock events, as the lock's own history
 * reads them (#2151 Step 5a, 2.2): one `peer` at most, a `local` on a block
 * other than the previous `local`'s, and nothing after a `reconcile`. The
 * `adopt` transition is the `channel-type` record, never a row here.
 */
function checkedLockEvent(
	v: unknown,
	c: IFinalConversionState
): IAssetSpliceLockEvent {
	if (!v || typeof v !== 'object' || Array.isArray(v)) invalid();
	const e = v as IAssetSpliceLockEvent;
	if (e.kind === 'local') keysOf(e, ['kind', 'blockHash', 'terms']);
	else if (e.kind === 'peer' || e.kind === 'reconcile')
		keysOf(e, ['kind', 'terms']);
	else invalid();
	const t = e.terms;
	if (!t || typeof t !== 'object' || Array.isArray(t)) invalid();
	keysOf(t, [
		'channelId',
		'txid',
		'outputIndex',
		'finalDigest',
		'minimumDepth'
	]);
	hex(t.channelId, 32);
	const funding = c.funding!;
	if (
		t.txid !== Transaction.fromHex(funding.unsigned).getId() ||
		t.outputIndex !== funding.fundingIndex ||
		t.finalDigest !== c.digest ||
		t.minimumDepth !== c.candidate.minimumDepth
	)
		invalid();
	const before = c.locks;
	if (before.some((l): boolean => l.kind === 'reconcile')) invalid();
	if (before.length && before[0].terms.channelId !== t.channelId) invalid();
	if (e.kind === 'peer' && before.some((l): boolean => l.kind === 'peer'))
		invalid();
	if (e.kind === 'local') {
		hex(e.blockHash, 32);
		const last = [...before].reverse().find((l): boolean => l.kind === 'local');
		if (last?.kind === 'local' && last.blockHash === e.blockHash) invalid();
	}
	return JSON.parse(JSON.stringify(e)) as IAssetSpliceLockEvent;
}

/** A released candidate's view for the released entries (section 6.3). */
export function releasedFinalConversion(
	c: IFinalConversionState
): IReleasedFinalConversion {
	const funding = JSON.parse(
		JSON.stringify(c.funding)
	) as IFinalConversionFunding;
	return {
		digest: c.digest,
		candidate: Transaction.fromHex(funding.unsigned).getId(),
		funding,
		...(c.funded !== undefined && { funded: c.funded }),
		...(c.unanswered && { unanswered: true })
	};
}

/** The canonical form of a `conversion-exits` input. */
export function canonicalFinalConversionExits(
	v: IFinalConversionExits
): IFinalConversionExits {
	if (!v || typeof v !== 'object') invalid();
	return {
		stateNumber: decimal(v.stateNumber),
		digest: hex(v.digest, 32),
		parent: canonicalFinalExitBranch(v.parent),
		candidate: canonicalFinalExitBranch(v.candidate)
	};
}

/** What a branch's recovery view is built against: the opening, its terms and its own root. */
export interface IConversionViewContext {
	candidate: IFinalOpeningCandidate;
	terms: IFinalOpeningTerms;
	/** The opening's own asset root, absent for a plain opening. */
	openingRoot?: Buffer;
}

/** The context a conversion's branches are rebuilt against: the opening, its terms and its own root. */
export function conversionViewContext(
	candidate: IFinalOpeningCandidate,
	terms: IFinalOpeningTerms,
	openingRoot: string | undefined
): IConversionViewContext {
	return {
		candidate,
		terms,
		...(openingRoot && { openingRoot: Buffer.from(openingRoot, 'hex') })
	};
}

export type IConversionRecoveryView =
	| {
			type: 'plain';
			view: IFinalCommitmentView;
			recovery: IPlainHolderRecovery;
	  }
	| ({ type: 'asset' } & ReturnType<typeof spliceRecoveryView>);

/** The commitment type a branch's builder passes, with the opening's own root. */
export function branchCommitmentType(
	channelType: string,
	openingRoot?: Buffer
): IFinalCommitmentType {
	return { channelType, ...(openingRoot && { openingRoot }) };
}

/**
 * Rebuild one holder's commitment of a branch: a plain branch with the plain
 * builder and its own type, an asset branch through spliceRecoveryView with
 * the opening's own root and the branch's root in its assets. Throws when the
 * branch's bytes are not what its builder builds.
 */
export function conversionRecoveryView(
	ctx: IConversionViewContext,
	branch: IFinalExitBranch,
	holder: 'local' | 'remote',
	stateNumber: string
): IConversionRecoveryView {
	const local = holder === 'local';
	if (branch.type === 'plain') {
		const recovery = local ? branch.localRecovery : branch.remoteRecovery;
		const view = buildFinalCommitmentView(
			ctx.candidate,
			{ ...ctx.terms, commitmentFeeratePerKw: recovery.feeratePerKw },
			holder,
			Buffer.from(recovery.point, 'hex'),
			BigInt(stateNumber),
			{
				localBalanceMsat: BigInt(recovery.localBalanceMsat),
				remoteBalanceMsat: BigInt(recovery.remoteBalanceMsat)
			},
			[],
			branch.funding,
			branchCommitmentType(branch.channelType, ctx.openingRoot)
		);
		const signed = Transaction.fromHex(
			local ? branch.localCommitment : branch.remoteCommitment
		);
		if (view.tx.getId() !== signed.getId())
			throw new Error(
				'Conversion commitment differs from the reconstructed transaction'
			);
		return { type: 'plain', view, recovery };
	}
	// An asset branch is rebuilt at its own feerate.
	const { type: _type, feeratePerKw, ...member } = branch;
	return {
		type: 'asset',
		...spliceRecoveryView(
			ctx.candidate,
			{ ...ctx.terms, commitmentFeeratePerKw: feeratePerKw },
			ctx.openingRoot ? ctx.openingRoot.toString('hex') : '',
			member,
			holder,
			stateNumber,
			branchCommitmentType(
				// An asset branch runs the recoverable asset type.
				ASSET_BRANCH_TYPE,
				ctx.openingRoot
			)
		)
	};
}

/** A plain branch's local commitment carries a witness that spends its funding output. */
export function verifyPlainBranchWitness(branch: IPlainExitBranch): void {
	const commitment = Transaction.fromHex(branch.localCommitment);
	const funding = Transaction.fromHex(branch.funding.fundingTxHex);
	const coin = funding.outs[branch.outputIndex];
	if (
		!coin ||
		funding.getId() !== branch.fundingTxid ||
		branch.funding.fundingOutputIndex !== branch.outputIndex ||
		validateFundingWitness(commitment, 0, commitment.ins[0].witness, {
			scripts: [coin.script],
			values: [BigInt(coin.value)]
		})
	)
		throw new Error('Conversion commitment witness does not verify');
}
