/**
 * Small helpers Channel shares with the modules it delegates to.
 */

import * as bitcoin from 'bitcoinjs-lib';
import { generateFromSeed, MAX_INDEX } from '../keys/shachain';
import { perCommitmentPointFromSecret } from '../keys/derivation';
import type { MessageType } from '../message/types';
import type { ISendMessageAction } from './channel-actions';
import { ChannelActionType } from './channel-actions';
import type {
	IAdoptedSpliceConflict,
	IChannelState,
	ISplicePreviousFunding
} from './channel-state';

export function getPerCommitmentPoint(
	seed: Buffer,
	commitmentNumber: bigint
): Buffer {
	const index = MAX_INDEX - commitmentNumber;
	const secret = generateFromSeed(seed, index);
	return perCommitmentPointFromSecret(secret);
}

export function getPerCommitmentSecret(
	seed: Buffer,
	commitmentNumber: bigint
): Buffer {
	const index = MAX_INDEX - commitmentNumber;
	return generateFromSeed(seed, index);
}

export function sendMsg(
	messageType: MessageType,
	payload: Buffer
): ISendMessageAction {
	return { type: ChannelActionType.SEND_MESSAGE, messageType, payload };
}

export function bigIntMax(a: bigint, b: bigint): bigint {
	return a > b ? a : b;
}

export function bigIntMin(a: bigint, b: bigint): bigint {
	return a < b ? a : b;
}

/**
 * What a zero-conf splice's adoption retires (issue #2248): the earlier
 * funding and our commitment on it, read from `before`, the state still on
 * that funding, and `adopted`, the fields the adoption is about to write.
 * Undefined when the adoption moves no funding.
 *
 * Kept: the funding outpoint and value, the peer's funding key, the balance
 * offsets, the peer's signatures with the feerate and lease height they
 * cover, and our commitment number. Our own funding key and the remote
 * commitment number are not: every splice session takes our key from the
 * live basepoints, and the remote number is no part of our commitment.
 */
export function capturePreviousFunding(
	before: Readonly<IChannelState>,
	adopted: Readonly<Partial<IChannelState>>
): ISplicePreviousFunding | undefined {
	if (
		!before.fundingTxid ||
		!before.remoteBasepoints ||
		!adopted.fundingTxid ||
		adopted.fundingTxid.equals(before.fundingTxid)
	) {
		return undefined;
	}
	const previous: ISplicePreviousFunding = {
		fundingTxid: Buffer.from(before.fundingTxid),
		fundingOutputIndex: before.fundingOutputIndex,
		fundingSatoshis: before.fundingSatoshis,
		remoteFundingPubkey: Buffer.from(before.remoteBasepoints.fundingPubkey),
		localOffsetMsat:
			before.localBalanceMsat -
			(adopted.localBalanceMsat ?? before.localBalanceMsat),
		remoteOffsetMsat:
			before.remoteBalanceMsat -
			(adopted.remoteBalanceMsat ?? before.remoteBalanceMsat),
		localCommitmentNumber: before.localCommitmentNumber
	};
	if (before.remoteCommitmentSignature) {
		previous.remoteCommitmentSignature = Buffer.from(
			before.remoteCommitmentSignature
		);
		previous.remoteHtlcSignatures = before.remoteHtlcSignatures.map((s) =>
			Buffer.from(s)
		);
		if (before.lastSignedCommitFeeratePerKw !== undefined) {
			previous.lastSignedCommitFeeratePerKw =
				before.lastSignedCommitFeeratePerKw;
		}
		if (before.lastSignedCommitLeaseBlockheight !== undefined) {
			previous.lastSignedCommitLeaseBlockheight =
				before.lastSignedCommitLeaseBlockheight;
		}
	}
	return previous;
}

/**
 * The channel on the funding that entry `index` of `unconfirmedSpliceTxs`
 * spent (issue #2248): the live state with that funding's outpoint, value
 * and peer funding key, the peer's kept signatures with the feerate and
 * lease height they cover, and balances equal to live plus the offsets of
 * that entry and of every later one (each later zero-conf splice on top
 * moved the live balances again). The commitment numbers, the HTLC set and
 * every other field are live, so the commitment it builds is ours on that
 * funding only while `localCommitmentNumber` still equals the entry's; the
 * kept signatures are what proves it.
 *
 * Null when the entry keeps no signatures, or when an entry from `index` on
 * kept no offsets. A view for building from: it shares the live HTLC map,
 * and nothing writes through it.
 */
export function previousFundingView(
	state: Readonly<IChannelState>,
	index = 0
): IChannelState | null {
	const entries = state.unconfirmedSpliceTxs ?? [];
	const previous = entries[index]?.previous;
	if (!previous?.remoteCommitmentSignature || !state.remoteBasepoints) {
		return null;
	}
	let localOffsetMsat = 0n;
	let remoteOffsetMsat = 0n;
	for (const entry of entries.slice(index)) {
		if (!entry.previous) return null;
		localOffsetMsat += entry.previous.localOffsetMsat;
		remoteOffsetMsat += entry.previous.remoteOffsetMsat;
	}
	return {
		...state,
		fundingTxid: Buffer.from(previous.fundingTxid),
		fundingOutputIndex: previous.fundingOutputIndex,
		fundingSatoshis: previous.fundingSatoshis,
		remoteBasepoints: {
			...state.remoteBasepoints,
			fundingPubkey: Buffer.from(previous.remoteFundingPubkey)
		},
		remoteCommitmentSignature: Buffer.from(previous.remoteCommitmentSignature),
		remoteHtlcSignatures: (previous.remoteHtlcSignatures ?? []).map((s) =>
			Buffer.from(s)
		),
		lastSignedCommitFeeratePerKw:
			previous.lastSignedCommitFeeratePerKw ??
			state.lastSignedCommitFeeratePerKw,
		lastSignedCommitLeaseBlockheight:
			previous.lastSignedCommitLeaseBlockheight ??
			state.lastSignedCommitLeaseBlockheight,
		localBalanceMsat: state.localBalanceMsat + localOffsetMsat,
		remoteBalanceMsat: state.remoteBalanceMsat + remoteOffsetMsat
	};
}

/**
 * Delete the kept signatures of every `previous` whose commitment number
 * `state.localCommitmentNumber` has passed, keeping the rest of each record
 * (issue #2248): the secret for that number has been sent, so they now sign
 * a revoked commitment. Leaves the entries untouched when none qualifies.
 */
export function retirePassedPreviousSignatures(state: IChannelState): void {
	const entries = state.unconfirmedSpliceTxs;
	const passed = (p: ISplicePreviousFunding | undefined): boolean =>
		p !== undefined &&
		state.localCommitmentNumber > p.localCommitmentNumber &&
		(p.remoteCommitmentSignature !== undefined ||
			p.remoteHtlcSignatures !== undefined);
	if (!entries?.some((e) => passed(e.previous))) return;
	state.unconfirmedSpliceTxs = entries.map((e) => {
		if (!passed(e.previous)) return e;
		const kept = { ...e.previous! };
		delete kept.remoteCommitmentSignature;
		delete kept.remoteHtlcSignatures;
		return { ...e, previous: kept };
	});
}

/** Display byte order of an internal-order txid. */
function displayTxid(txid: Buffer): string {
	return Buffer.from(txid).reverse().toString('hex');
}

/**
 * The entry of `unconfirmedSpliceTxs` whose conflict holds the channel
 * (issue #2248): the earliest one carrying a recorded competing spend, with
 * its index. Every entry from that index on is dead, since each later
 * splice spends the output of the one before it. Null when none is held.
 */
export function heldSpliceEntry(state: Readonly<IChannelState>): {
	index: number;
	txid: Buffer;
	txHex: string;
	conflict: IAdoptedSpliceConflict;
	previous?: ISplicePreviousFunding;
} | null {
	const entries = state.unconfirmedSpliceTxs ?? [];
	for (let index = 0; index < entries.length; index++) {
		const entry = entries[index];
		if (!entry.conflict) continue;
		return {
			index,
			txid: entry.txid,
			txHex: entry.txHex,
			conflict: entry.conflict,
			...(entry.previous ? { previous: entry.previous } : {})
		};
	}
	return null;
}

/**
 * Why a held channel refuses (issue #2248), the core of every refusal text
 * the full hold gives: the held splice, the input spent elsewhere, the
 * spender and its height, txids in display order. Null when nothing is
 * held.
 */
export function fundingConflictReason(
	state: Readonly<IChannelState>
): string | null {
	const held = heldSpliceEntry(state);
	if (!held) return null;
	return (
		`the funding transaction ${displayTxid(held.txid)} can never confirm: ` +
		`its input ${held.conflict.inputIndex} was spent by ${held.conflict.txid} ` +
		`at height ${held.conflict.height}`
	);
}

/**
 * The inputs of entry `index` of `unconfirmedSpliceTxs` to watch for a
 * confirmed competing spend (issue #2248): every input but the shared one,
 * this node's own wallet inputs included, since the only legitimate spender
 * of a coin pledged to an adopted splice is the splice itself.
 *
 * The shared input spends the whole outpoint of the pre-splice leg whose
 * `spliceTxid` names the entry, so a wallet coin that spends another output
 * of the same predecessor stays watched. With no such leg (a row from
 * before the legs, or one retired), only the inputs spending an output of a
 * txid the channel funded on are skipped: the retired fundings and the
 * entries before this one. `shared` is the leg's input, or null without a
 * leg. Empty when the entry does not parse.
 */
export function adoptedSpliceWatchedInputs(
	state: Readonly<IChannelState>,
	index: number
): {
	spliceTxid: string;
	shared: number | null;
	inputs: Array<{ inputIndex: number; txid: string; vout: number }>;
} {
	const entries = state.unconfirmedSpliceTxs ?? [];
	const entry = entries[index];
	const none = {
		spliceTxid: entry ? displayTxid(entry.txid) : '',
		shared: null,
		inputs: []
	};
	if (!entry) return none;
	let tx: bitcoin.Transaction;
	try {
		tx = bitcoin.Transaction.fromHex(entry.txHex);
	} catch {
		return none;
	}
	const spliceTxid = displayTxid(entry.txid);
	const leg = (state.preSpliceSpendWatches ?? []).find(
		(w) => w.spliceTxid === spliceTxid
	);
	const funded = new Set<string>([
		...(state.previousFundingTxids ?? []).map(displayTxid),
		...entries.slice(0, index).map((e) => displayTxid(e.txid))
	]);
	let shared: number | null = null;
	const inputs: Array<{ inputIndex: number; txid: string; vout: number }> = [];
	tx.ins.forEach((input, inputIndex) => {
		const txid = displayTxid(input.hash);
		if (leg) {
			if (txid === leg.txid && input.index === leg.outputIndex) {
				shared = inputIndex;
				return;
			}
		} else if (funded.has(txid)) {
			return;
		}
		inputs.push({ inputIndex, txid, vout: input.index });
	});
	return { spliceTxid, shared, inputs };
}

/**
 * The funding entry `index` of `unconfirmedSpliceTxs` spent (issue #2248),
 * internal byte order: the kept record's, else the pre-splice leg's, else
 * the splice input spending the entry before it or a retired funding. Null
 * when the row names none of them.
 */
export function adoptedSplicePredecessor(
	state: Readonly<IChannelState>,
	index: number
): { txid: Buffer; outputIndex: number; inputIndex?: number } | null {
	const entries = state.unconfirmedSpliceTxs ?? [];
	const entry = entries[index];
	if (!entry) return null;
	if (entry.previous) {
		return {
			txid: Buffer.from(entry.previous.fundingTxid),
			outputIndex: entry.previous.fundingOutputIndex
		};
	}
	const spliceTxid = displayTxid(entry.txid);
	const leg = (state.preSpliceSpendWatches ?? []).find(
		(w) => w.spliceTxid === spliceTxid
	);
	if (leg) {
		return {
			txid: Buffer.from(leg.txid, 'hex').reverse(),
			outputIndex: leg.outputIndex
		};
	}
	let tx: bitcoin.Transaction;
	try {
		tx = bitcoin.Transaction.fromHex(entry.txHex);
	} catch {
		return null;
	}
	const candidates =
		index > 0
			? [entries[index - 1].txid]
			: [...(state.previousFundingTxids ?? [])];
	for (let inputIndex = 0; inputIndex < tx.ins.length; inputIndex++) {
		const input = tx.ins[inputIndex];
		if (candidates.some((c) => Buffer.from(input.hash).equals(c))) {
			return {
				txid: Buffer.from(input.hash),
				outputIndex: input.index,
				inputIndex
			};
		}
	}
	return null;
}

/**
 * Our balance on the funding a held channel's dead splice spent (issue
 * #2248): the live local balance plus the kept offsets of the held entry
 * and of every later one, the conservative side, as a splice is counted at
 * the lower of its two fundings. A splice-in's other coins come back on
 * chain as their pledges lapse, and its conflicting coin was spent
 * elsewhere. `includesSplice` when an entry from the held one on kept no
 * offsets (adopted before they were kept): the live figure then stands, and
 * still counts what the splice moved.
 */
export function conflictedLocalBalanceMsat(
	state: Readonly<IChannelState>
): { msat: bigint; includesSplice: boolean } | null {
	const held = heldSpliceEntry(state);
	if (!held) return null;
	let offset = 0n;
	for (const entry of (state.unconfirmedSpliceTxs ?? []).slice(held.index)) {
		if (!entry.previous) {
			return { msat: state.localBalanceMsat, includesSplice: true };
		}
		offset += entry.previous.localOffsetMsat;
	}
	return {
		msat: bigIntMax(0n, state.localBalanceMsat + offset),
		includesSplice: false
	};
}
