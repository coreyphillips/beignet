import { Transaction } from 'bitcoinjs-lib';
import { getPublicKey } from '../crypto/ecdh';
import type { ISpliceWalletInput } from '../channel/channel';
import { isDustOutput } from './closing';
import type { ITaprootLeafSpend } from '../script/commitment-taproot';
import {
	signTaprootHtlcLeaf,
	tapleafHash,
	verifyTaprootHtlcLeaf
} from '../script/htlc-taproot';

/** A fee wallet may append inputs and outputs. SIGHASH_SINGLE preserves the original pair. */
export function checkSponsoredHtlc(
	template: Transaction,
	sponsored?: Transaction
): void {
	const first = template.ins[0],
		input = sponsored?.ins[0];
	if (
		!sponsored ||
		!input ||
		sponsored.version !== template.version ||
		sponsored.locktime !== template.locktime ||
		!input.hash.equals(first.hash) ||
		input.index !== first.index ||
		input.sequence !== first.sequence ||
		!input.script.equals(first.script) ||
		!sponsored.outs[0]?.script.equals(template.outs[0].script) ||
		sponsored.outs[0].value !== template.outs[0].value ||
		input.witness.length !== first.witness.length ||
		input.witness.some((v, n) => !v.equals(first.witness[n]))
	)
		throw Error('Fee-sponsored asset HTLC changed its signed input or output');
}

/**
 * The wallet coins of an asset HTLC claim and its change (#2187 Step 6b,
 * section 1 with v1.1 SHOULD-1 and NIT-5): inputs 1 to n, and output 1, a
 * P2WPKH change of the wallet's own, so the host needs no proof for it.
 */
export interface IAssetHtlcFee {
	inputs: readonly {
		hash: Buffer;
		index: number;
		sequence: number;
		script: Buffer;
		value: number;
	}[];
	change: { script: Buffer; value: number };
}

/** The index of a sponsored claim's change: the host never reorders or adds outputs. */
export const ASSET_HTLC_CHANGE_OUTPUT = 1;

/** Local signatures bind one measured value and a P2TR output. Verify an
 * already signed wallet receipt after interruption before the engine journal.
 * With `fee` (#2187 Step 6b, section 1) the wallet coins follow the HTLC
 * input, the carrier is whole in output 0 and the coins pay the fee. */
export function assetHtlcSweepSigner(
	template: Transaction,
	coin: Transaction['outs'][number],
	secret: Buffer,
	leaf?: ITaprootLeafSpend,
	fee?: IAssetHtlcFee
) {
	const first = template.ins[0],
		authorizedTail = first.witness.slice(1);
	let signedId: string | undefined;
	const matches = (tx: Transaction): boolean =>
		tx.version === template.version &&
		tx.locktime === template.locktime &&
		tx.ins.length === 1 + (fee?.inputs.length ?? 0) &&
		tx.outs.length === (fee ? 2 : 1) &&
		tx.ins[0].hash.equals(first.hash) &&
		tx.ins[0].index === first.index &&
		tx.ins[0].sequence === first.sequence &&
		!tx.ins[0].script.length &&
		tx.outs[0].script.length === 34 &&
		tx.outs[0].script.subarray(0, 2).equals(Buffer.of(0x51, 32)) &&
		(!fee ||
			(fee.inputs.every(
				(f, n): boolean =>
					tx.ins[n + 1].hash.equals(f.hash) &&
					tx.ins[n + 1].index === f.index &&
					tx.ins[n + 1].sequence === f.sequence &&
					!tx.ins[n + 1].script.length
			) &&
				tx.outs[ASSET_HTLC_CHANGE_OUTPUT].script.equals(fee.change.script) &&
				tx.outs[ASSET_HTLC_CHANGE_OUTPUT].value === fee.change.value)) &&
		(!signedId || tx.getId() === signedId);
	const digest = (tx: Transaction): Buffer =>
		tx.hashForWitnessV1(
			0,
			[coin.script, ...(fee?.inputs.map((f): Buffer => f.script) ?? [])],
			[coin.value, ...(fee?.inputs.map((f): number => f.value) ?? [])],
			Transaction.SIGHASH_DEFAULT,
			leaf && tapleafHash(leaf.script, leaf.leafVersion)
		);
	// The fee is taken from the coins: the carrier stays whole in output 0.
	const paid = (tx: Transaction): boolean => {
		if (!fee) return tx.outs[0].value >= 330 && tx.outs[0].value < coin.value;
		const coins = fee.inputs.reduce((sum, f): number => sum + f.value, 0);
		return (
			tx.outs[0].value === coin.value &&
			fee.change.value < coins &&
			coin.value + coins - tx.outs[0].value - fee.change.value > 0 &&
			tx.ins.slice(1).every((input): boolean => !input.witness.length)
		);
	};
	return {
		sign(tx: Transaction): Buffer[] {
			if (!matches(tx) || tx.outs[0].value !== template.outs[0].value)
				throw Error('Invalid Bitcoin asset HTLC payout template');
			signedId = tx.getId();
			return [
				signTaprootHtlcLeaf(digest(tx), secret),
				...authorizedTail.map((v) => Buffer.from(v))
			];
		},
		accepts(tx: Transaction): boolean {
			if (!matches(tx) || !paid(tx)) return false;
			const stack = tx.ins[0].witness;
			return (
				stack.length === authorizedTail.length + 1 &&
				stack[0].length === 64 &&
				authorizedTail.every((b, i) => b.equals(stack[i + 1])) &&
				verifyTaprootHtlcLeaf(digest(tx), getPublicKey(secret), stack[0])
			);
		}
	};
}

/**
 * #2187 Step 6b (section 1): the unsigned claim a wallet coin pays: the
 * template's HTLC input with its stub stack, the wallet's inputs at their
 * own sequences, the carrier whole in output 0 and the change in output 1,
 * the fee measured with a 64-byte signature on input 0 and a 72-byte
 * signature and 33-byte key on each wallet input. Null when the change is
 * dust or not P2WPKH (NIT-5).
 */
export function fundAssetHtlcClaim(
	template: Transaction,
	inputs: readonly ISpliceWalletInput[],
	changeScript: Buffer,
	rate: number
): Transaction | null {
	if (
		changeScript.length !== 22 ||
		changeScript[0] !== 0x00 ||
		changeScript[1] !== 0x14
	)
		return null;
	const tx = new Transaction();
	tx.version = template.version;
	tx.locktime = template.locktime;
	const first = template.ins[0];
	tx.addInput(first.hash, first.index, first.sequence);
	tx.setWitness(0, [
		Buffer.alloc(64),
		...first.witness.slice(1).map((v): Buffer => Buffer.from(v))
	]);
	for (const [n, input] of inputs.entries()) {
		tx.addInput(
			Transaction.fromBuffer(input.prevTx).getHash(),
			input.prevOutputIndex,
			input.sequence
		);
		tx.setWitness(n + 1, [Buffer.alloc(72), Buffer.alloc(33)]);
	}
	tx.addOutput(template.outs[0].script, template.outs[0].value);
	tx.addOutput(changeScript, 0);
	const coins = inputs.reduce((sum, i): number => sum + Number(i.value), 0);
	const change = coins - Math.ceil(tx.virtualSize() * rate);
	if (
		!Number.isSafeInteger(change) ||
		change <= 0 ||
		isDustOutput(changeScript, BigInt(change))
	)
		return null;
	tx.outs[ASSET_HTLC_CHANGE_OUTPUT].value = change;
	for (let n = 1; n < tx.ins.length; n++) tx.setWitness(n, []);
	return tx;
}
