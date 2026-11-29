/**
 * The writer's checks of a conversion release (#2151 Step 4c1, section
 * 6.1): the release's facts rebuild the retained candidate, our
 * `tx_signatures` verifies against them, and at the taker the giver's packet
 * verifies and the assembled candidate carries valid witnesses. The strict
 * reader checks only shapes and order; these checks run once, when the
 * release is written.
 */
import { Transaction } from 'bitcoinjs-lib';
import { ecc } from '../../utils/ecc';
import { verifyFinalSpliceContribution } from '../channel/final-splice-funding';
import { validateFundingWitness } from '../interactive-tx/funding-witness';
import { isFinalCommitmentSigned } from './final-channel-type';
import {
	conversionFundingFacts,
	conversionInputOutpoints,
	type IFinalConversionExits,
	type IFinalConversionFunding
} from './final-conversion-exits';

const INVALID = 'Invalid conversion exits';

/**
 * `tx` is the released candidate, fully signed: the same txid, the shared
 * input a key-path signature under the parent's output key, and every other
 * input a wallet witness that verifies against its prevout. Throws
 * "Invalid conversion exits" otherwise.
 */
export function verifyConversionCandidateTransaction(
	funding: IFinalConversionFunding,
	tx: Transaction
): void {
	const { c } = conversionFundingFacts(funding);
	if (tx.getId() !== c.tx.getId() || tx.ins.length !== c.tx.ins.length)
		throw new Error(INVALID);
	const shared = tx.ins[c.sharedIndex].witness;
	if (
		shared.length !== 1 ||
		shared[0].length !== 64 ||
		!ecc.verifySchnorr(
			c.digest,
			c.scripts[c.sharedIndex].subarray(2),
			shared[0]
		)
	)
		throw new Error(INVALID);
	const prevouts = { scripts: c.scripts, values: c.values.map(BigInt) };
	for (let i = 0; i < tx.ins.length; i++) {
		if (i === c.sharedIndex) continue;
		if (validateFundingWitness(tx, i, tx.ins[i].witness, prevouts))
			throw new Error(INVALID);
	}
}

/**
 * The writer's checks of a release against the retained exits and the
 * reservation: the facts rebuild the retained candidate (txid, funding
 * output and the shared input on the parent), the reservation is exactly
 * the local inputs, `wire` verifies as ours, and at the taker `peerWire`
 * verifies as the giver's and `transaction` is the signed candidate. Since
 * #2151 Step 5a, `peerCommit` is the peer's candidate `commitment_signed`
 * for the channel and `attempt` an attempt id; the writer checks that the
 * id is the open record's.
 */
export function verifyConversionRelease(
	channelId: string,
	exits: IFinalConversionExits,
	reserved: readonly string[],
	funding: IFinalConversionFunding
): void {
	let facts: ReturnType<typeof conversionFundingFacts>;
	try {
		facts = conversionFundingFacts(funding);
	} catch {
		throw new Error(INVALID);
	}
	const { c, terms, localNonce, peerNonce } = facts;
	if (
		!isFinalCommitmentSigned(funding.peerCommit, channelId, c.tx.getHash()) ||
		!/^[0-9a-f]{64}$/.test(funding.attempt)
	)
		throw new Error(INVALID);
	const shared = c.tx.ins[c.sharedIndex];
	const parentOut = terms.parent.outs[terms.parentIndex];
	const named = conversionInputOutpoints(c.tx, c.localInputs);
	if (
		c.tx.getId() !== exits.candidate.fundingTxid ||
		c.fundingIndex !== exits.candidate.outputIndex ||
		terms.parent.getId() !== exits.parent.fundingTxid ||
		terms.parentIndex !== exits.parent.outputIndex ||
		!parentOut ||
		!shared.hash.equals(terms.parent.getHash()) ||
		shared.index !== terms.parentIndex ||
		!c.scripts[c.sharedIndex].equals(parentOut.script) ||
		c.values[c.sharedIndex] !== parentOut.value ||
		named.length !== reserved.length ||
		named.some((o, i) => o !== reserved[i]) ||
		new Set([...c.localInputs, ...c.peerInputs, c.sharedIndex]).size !==
			c.localInputs.length + c.peerInputs.length + 1
	)
		throw new Error(INVALID);
	const id = Buffer.from(channelId, 'hex');
	try {
		verifyFinalSpliceContribution(
			c,
			terms,
			id,
			Buffer.from(funding.wire, 'hex'),
			true,
			localNonce,
			peerNonce
		);
		if (funding.role === 'taker')
			verifyFinalSpliceContribution(
				c,
				terms,
				id,
				Buffer.from(funding.peerWire!, 'hex'),
				false,
				localNonce,
				peerNonce
			);
	} catch {
		throw new Error(INVALID);
	}
	if (funding.role === 'taker')
		verifyConversionCandidateTransaction(
			funding,
			Transaction.fromHex(funding.transaction!)
		);
}
