/**
 * The way out for a held row adopted before the earlier funding's record was
 * kept (issue #2248, part d): the peer exports its own cached signature over
 * our commitment on the funding the held splice spent, and our node imports
 * it as the record part a would have written.
 *
 * The peer can sign any commitment of ours at our number over that funding,
 * so the import takes nothing from the file but the peer's two signatures.
 * The key comes from our own kept splice, the value is pinned by our own
 * signature on it, and the split by our own cached signature over the peer's
 * earlier commitment, or else by the operator. The helpers here read the
 * file and those pins; Channel.importEarlierSignature runs them in order.
 */
import * as bitcoin from 'bitcoinjs-lib';
import { verify } from '../crypto/ecdh';
import { verifyCommitmentSignature } from '../keys/signer';
import { previousFundingView } from './channel-helpers';
import type { IChannelState, ISplicePreviousFunding } from './channel-state';
import { buildRemoteCommitment } from './commitment-builder';
import { ChannelRole } from './types';

/**
 * The peer's export (issue #2248, d): its cached signatures over our
 * commitment, read from `lastSentCommitmentSigned` and
 * `lastSentHtlcSignatures`, with what an operator reads them against. Hex
 * throughout, the number a decimal string. The importer cross-checks
 * `fundingPubkey` against the key its own splice pins and uses nothing else
 * of the file but the two signatures.
 */
export interface IEarlierSignatureExport {
	version: 1;
	channelId: string;
	commitmentSignature: string;
	htlcSignatures: string[];
	remoteCommitmentNumber: string;
	lastSentWasRevoke: boolean;
	fundingPubkey: string;
}

/**
 * The operator's own values for an import (issue #2248, d), never taken from
 * the export file: the earlier funding's value in satoshis, and our side's
 * offset in millisatoshis as a signed decimal string. An offset is the
 * earlier funding's balance minus the adopted one's, so a splice-in of ours
 * gives a negative `localOffsetMsat`.
 */
export interface IEarlierSignatureOperatorValues {
	earlierFundingSatoshis?: number;
	localOffsetMsat?: string;
}

/** The prefix of every refusal of the import. */
export const EARLIER_SIGNATURE_IMPORT_REFUSED =
	'Cannot import the earlier funding signature: ';

/** The prefix of every refusal of the export. */
export const EARLIER_SIGNATURE_EXPORT_REFUSED =
	'Cannot export the earlier funding signature: ';

const EXPORT_KEYS: ReadonlyArray<string> = [
	'version',
	'channelId',
	'commitmentSignature',
	'htlcSignatures',
	'remoteCommitmentNumber',
	'lastSentWasRevoke',
	'fundingPubkey'
];

const OPERATOR_KEYS: ReadonlyArray<string> = [
	'earlierFundingSatoshis',
	'localOffsetMsat'
];

/** The file and the operator's values, read. */
export interface IEarlierSignatureImportRead {
	commitmentSignature: Buffer;
	htlcSignatures: Buffer[];
	remoteCommitmentNumber: bigint;
	fundingPubkey: Buffer;
	earlierFundingSatoshis?: bigint;
	localOffsetMsat?: bigint;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return (
		typeof value === 'object' &&
		value !== null &&
		!Array.isArray(value) &&
		Object.getPrototypeOf(value) === Object.prototype
	);
}

function isHex(value: unknown, bytes: number): value is string {
	return (
		typeof value === 'string' &&
		value.length === bytes * 2 &&
		/^[0-9a-fA-F]*$/.test(value)
	);
}

/**
 * Check 1 of the import: the export file, exactly its seven keys, for the
 * channel `channelIdHex`, then the operator's values. The reason names the
 * first field that fails.
 */
export function readEarlierSignatureImport(
	file: unknown,
	channelIdHex: string,
	operator: unknown
):
	| ({ ok: true } & IEarlierSignatureImportRead)
	| { ok: false; reason: string } {
	const malformed = (field: string): { ok: false; reason: string } => ({
		ok: false,
		reason: `the file is malformed (${field})`
	});
	if (!isPlainObject(file)) return malformed('file');
	if (file.version !== 1) return malformed('version');
	if (
		typeof file.channelId !== 'string' ||
		file.channelId.toLowerCase() !== channelIdHex.toLowerCase()
	) {
		return malformed('channelId');
	}
	if (!isHex(file.commitmentSignature, 64)) {
		return malformed('commitmentSignature');
	}
	if (
		!Array.isArray(file.htlcSignatures) ||
		!file.htlcSignatures.every((s) => isHex(s, 64))
	) {
		return malformed('htlcSignatures');
	}
	if (
		typeof file.remoteCommitmentNumber !== 'string' ||
		!/^\d{1,20}$/.test(file.remoteCommitmentNumber)
	) {
		return malformed('remoteCommitmentNumber');
	}
	if (typeof file.lastSentWasRevoke !== 'boolean') {
		return malformed('lastSentWasRevoke');
	}
	if (!isHex(file.fundingPubkey, 33)) return malformed('fundingPubkey');
	const extra = Object.keys(file).find((k) => !EXPORT_KEYS.includes(k));
	if (extra !== undefined) return malformed(extra);

	const operatorMalformed = (field: string): { ok: false; reason: string } => ({
		ok: false,
		reason: `the operator value is malformed (${field})`
	});
	const values = operator ?? {};
	if (!isPlainObject(values)) return operatorMalformed('operator');
	const unknown = Object.keys(values).find(
		(k) => !OPERATOR_KEYS.includes(k) && values[k] !== undefined
	);
	if (unknown !== undefined) return operatorMalformed(unknown);
	const read: IEarlierSignatureImportRead = {
		commitmentSignature: Buffer.from(file.commitmentSignature, 'hex'),
		htlcSignatures: (file.htlcSignatures as string[]).map((s) =>
			Buffer.from(s, 'hex')
		),
		remoteCommitmentNumber: BigInt(file.remoteCommitmentNumber),
		fundingPubkey: Buffer.from(file.fundingPubkey, 'hex')
	};
	const sats = values.earlierFundingSatoshis;
	if (sats !== undefined) {
		if (typeof sats !== 'number' || !Number.isSafeInteger(sats) || sats < 0) {
			return operatorMalformed('earlierFundingSatoshis');
		}
		read.earlierFundingSatoshis = BigInt(sats);
	}
	const offset = values.localOffsetMsat;
	if (offset !== undefined) {
		if (typeof offset !== 'string' || !/^-?\d{1,24}$/.test(offset)) {
			return operatorMalformed('localOffsetMsat');
		}
		read.localOffsetMsat = BigInt(offset);
	}
	return { ok: true, ...read };
}

const displayTxid = (txid: Buffer): string =>
	Buffer.from(txid).reverse().toString('hex');

/**
 * The pre-splice spend watch of entry 0 of `unconfirmedSpliceTxs`: the leg
 * whose `spliceTxid` names that entry, display byte order. Null without one.
 */
export function earlierFundingLeg(state: Readonly<IChannelState>): {
	txid: string;
	outputIndex: number;
	script: string;
} | null {
	const entry = state.unconfirmedSpliceTxs?.[0];
	if (!entry) return null;
	const spliceTxid = displayTxid(entry.txid);
	const leg = (state.preSpliceSpendWatches ?? []).find(
		(w) => w.spliceTxid === spliceTxid
	);
	return leg
		? { txid: leg.txid, outputIndex: leg.outputIndex, script: leg.script }
		: null;
}

/** The kept splice's input spending the earlier funding, opened. */
export interface IEarlierFundingInput {
	tx: bitcoin.Transaction;
	inputIndex: number;
	witnessScript: Buffer;
	/** The witness script's key other than ours: the peer's earlier key. */
	remoteFundingPubkey: Buffer;
	/** Our own signature in that input's witness, DER with its hash type. */
	ourSignature: Buffer;
}

/**
 * Check 4's pin of the key: the input of the kept splice `txHex` that spends
 * the leg's outpoint, with the 2-of-2 witness (an empty item, two signatures
 * and the script), whose script's P2WSH output is the leg's `script` and
 * one of whose keys is `localFundingPubkey`. Null when any of that fails.
 */
export function earlierFundingInput(
	txHex: string,
	leg: { txid: string; outputIndex: number; script: string },
	localFundingPubkey: Buffer
): IEarlierFundingInput | null {
	let tx: bitcoin.Transaction;
	try {
		tx = bitcoin.Transaction.fromHex(txHex);
	} catch {
		return null;
	}
	const inputIndex = tx.ins.findIndex(
		(i) => displayTxid(i.hash) === leg.txid && i.index === leg.outputIndex
	);
	if (inputIndex < 0) return null;
	const witness = tx.ins[inputIndex].witness;
	if (witness.length !== 4) return null;
	const witnessScript = Buffer.from(witness[3]);
	let program: Buffer | undefined;
	try {
		program = bitcoin.payments.p2wsh({
			redeem: { output: witnessScript }
		}).output;
	} catch {
		return null;
	}
	if (!program || program.toString('hex') !== leg.script) return null;
	const chunks = bitcoin.script.decompile(witnessScript);
	if (
		!chunks ||
		chunks.length !== 5 ||
		chunks[0] !== bitcoin.opcodes.OP_2 ||
		chunks[3] !== bitcoin.opcodes.OP_2 ||
		chunks[4] !== bitcoin.opcodes.OP_CHECKMULTISIG
	) {
		return null;
	}
	const keys = [chunks[1], chunks[2]];
	if (!keys.every((k) => Buffer.isBuffer(k) && k.length === 33)) return null;
	const ours = (keys as Buffer[]).findIndex((k) =>
		k.equals(localFundingPubkey)
	);
	if (ours < 0) return null;
	return {
		tx,
		inputIndex,
		witnessScript,
		remoteFundingPubkey: Buffer.from(keys[1 - ours] as Buffer),
		ourSignature: Buffer.from(witness[1 + ours])
	};
}

/**
 * Check 5's pin of the value: our own signature in the kept splice's input
 * verifies over that input's BIP 143 sighash at `satoshis`. BIP 143 commits
 * to the amount, and our node signed it from its own state on that funding.
 */
export function ourSpliceSignatureCovers(
	input: IEarlierFundingInput,
	localFundingPubkey: Buffer,
	satoshis: bigint
): boolean {
	if (satoshis < 0n || satoshis > BigInt(Number.MAX_SAFE_INTEGER)) {
		return false;
	}
	try {
		const { signature, hashType } = bitcoin.script.signature.decode(
			input.ourSignature
		);
		const digest = input.tx.hashForWitnessV0(
			input.inputIndex,
			input.witnessScript,
			Number(satoshis),
			hashType
		);
		return verify(digest, localFundingPubkey, Buffer.from(signature));
	} catch {
		return false;
	}
}

/**
 * Check 6's pin (a) of the split: our own cached `lastSentCommitmentSigned`
 * verifies, under our funding key, over the peer's commitment on the earlier
 * funding rebuilt from `candidate` (entry 0 carrying the candidate record)
 * at the peer's current number and point. Our node signed those balances
 * before the splice; a cache replaced since, or a rate staged since, fails.
 */
export function ourCachedSignatureCovers(
	candidate: Readonly<IChannelState>
): boolean {
	const view = previousFundingView(candidate, 0);
	const signature = candidate.lastSentCommitmentSigned;
	const point = candidate.remoteCurrentPerCommitmentPoint;
	if (!view || !signature || !point) return false;
	try {
		const built = buildRemoteCommitment(
			view,
			point,
			candidate.remoteCommitmentNumber
		);
		return verifyCommitmentSignature(
			built.result.tx,
			signature,
			candidate.localBasepoints.fundingPubkey,
			built.fundingWitnessScript,
			built.fundingAmount
		);
	} catch {
		return false;
	}
}

/**
 * The last committed channel feerate, as commitment-builder's
 * committedFeeRate reads it: the opener's own, the acceptor's peer's.
 */
export function committedChannelFeeRate(
	state: Readonly<IChannelState>
): number {
	return state.role === ChannelRole.OPENER
		? state.localConfig.feeratePerKw
		: state.remoteConfig.feeratePerKw;
}

/** Whether a later entry's record has what the view sums. */
export function laterEntryRecorded(
	previous: ISplicePreviousFunding | undefined
): boolean {
	return (
		previous !== undefined &&
		typeof previous.fundingSatoshis === 'bigint' &&
		typeof previous.localOffsetMsat === 'bigint' &&
		typeof previous.remoteOffsetMsat === 'bigint'
	);
}
