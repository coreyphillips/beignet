/**
 * Small helpers Channel shares with the modules it delegates to.
 */

import { generateFromSeed, MAX_INDEX } from '../keys/shachain';
import { perCommitmentPointFromSecret } from '../keys/derivation';
import type { MessageType } from '../message/types';
import type { ISendMessageAction } from './channel-actions';
import { ChannelActionType } from './channel-actions';
import type { IChannelState, ISplicePreviousFunding } from './channel-state';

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
