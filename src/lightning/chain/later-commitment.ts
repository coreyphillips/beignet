/**
 * A commitment that both sides have signed and that this side's data does not
 * have (#2434): the data is older than the channel, as after a disk or a
 * virtual machine was put back to an earlier day. The channel's keys alone tell
 * what of it is this side's, each output by its exact script: the balance and
 * the anchor, and on the peer's commitment also the payments that the data has,
 * where the peer has named the point of that state. The claims are then made as
 * those of any other commitment.
 */
import { Transaction } from 'bitcoinjs-lib';
import { ecc } from '../../utils/ecc';
import { getPerCommitmentPoint } from '../channel/channel-helpers';
import {
	channelBasepoints,
	paymentTree,
	paymentView,
	type IFinalCommitmentHtlc,
	type IFinalCommitmentView
} from '../channel/final-opening-commitment';
import { deriveCommitmentKeys } from '../channel/commitment-builder';
import type { IFinalOpeningRuntime } from '../channel/final-opening-runtime';
import {
	buildTaprootAnchorOutput,
	buildTaprootToLocalOutput,
	buildTaprootToRemoteOutput
} from '../script/commitment-taproot';
import {
	finalBranchReaders,
	type IFinalFundingSource
} from '../storage/final-branch-readers';
import { finalDataLoss } from '../storage/final-data-loss';
import {
	finalChannelKeys,
	finalNetworkOf
} from '../storage/final-wallet-network';
import { extractCommitmentNumber } from './output-resolver';

/** An anchor's value (BOLT 3). */
const ANCHOR_SATS = 330;

export interface ILaterCommitment {
	/** Its payments are those of the data here that it still has. */
	view: IFinalCommitmentView;
	holder: 'local' | 'remote';
	point: Buffer;
	later: {
		/** How many payments are open on it that cannot be told, at least. */
		unknownPayments: number;
	};
}

/** The form of a commitment (BOLT 3), which no close has. */
export function hasCommitmentForm(tx: Transaction): boolean {
	return (
		tx.ins.length === 1 &&
		tx.locktime >>> 24 === 0x20 &&
		tx.ins[0].sequence >>> 24 === 0x80
	);
}

/** The one of `fundings` that `tx` spends, where the key of that output has signed it. */
function signingFunding(
	tx: Transaction,
	fundings: readonly IFinalFundingSource[]
): IFinalFundingSource | undefined {
	const [{ hash, index, witness }] = tx.ins;
	const txid = Buffer.from(hash).reverse().toString('hex');
	const funding = fundings.find(
		(f) => f.txid === txid && f.outputIndex === index
	);
	if (!funding || witness.length !== 1 || witness[0].length !== 64)
		return undefined;
	const { script, value } = Transaction.fromHex(funding.ref.fundingTxHex).outs[
		index
	];
	const digest = tx.hashForWitnessV1(
		0,
		[script],
		[value],
		Transaction.SIGHASH_DEFAULT
	);
	return ecc.verifySchnorr(digest, script.subarray(2), witness[0])
		? funding
		: undefined;
}

/**
 * What this side's keys tell of `parent`, or undefined where it is not a signed
 * commitment of the channel that is newer than all that the data has. `known`
 * are the payments that a plain channel's data has, each as often as a state
 * of it has the payment.
 */
export function laterCommitment(
	{ storage, root }: IFinalOpeningRuntime,
	id: string,
	parent: Transaction,
	known?: readonly IFinalCommitmentHtlc[]
): ILaterCommitment | undefined {
	const session = storage.loadFinalOpeningSession(id);
	const readers = finalBranchReaders(storage);
	if (!session || !readers || !hasCommitmentForm(parent)) return undefined;
	const fundings = readers.finalFundingReferences(id);
	// The side that starts a splice can give it that form too.
	if (fundings.some(({ txid }) => txid === parent.getId())) return undefined;
	const { terms } = session;
	const local = channelBasepoints(terms.localBasepoints);
	const remote = channelBasepoints(terms.remoteBasepoints);
	const [opener, acceptor] = storage.loadFinalOpening(id)!.isInitiator
		? [local, remote]
		: [remote, local];
	const height = extractCommitmentNumber(
		parent,
		opener.paymentBasepoint,
		acceptor.paymentBasepoint
	);
	const funding = signingFunding(parent, fundings);
	// A splice keeps the number: on a funding after it, none is in the data here.
	if (
		!funding ||
		(funding.source !== 'later' && height <= readers.finalOwnStates(id).signed)
	)
		return undefined;

	const read = (holder: 'local' | 'remote', point: Buffer) => {
		const own = holder === 'local';
		const keys = deriveCommitmentKeys(local, remote, point, own);
		const toSelfDelay = own ? terms.remoteToSelfDelay : terms.localToSelfDelay;
		const taken = new Set<number>();
		const find = (output: Buffer, value?: number): number | undefined => {
			const index = parent.outs.findIndex(
				(out, i) =>
					!taken.has(i) &&
					out.script.equals(output) &&
					(value === undefined || out.value === value)
			);
			if (index < 0) return undefined;
			taken.add(index);
			return index;
		};
		const other = (own ? remote : local).paymentBasepoint;
		const view: IFinalCommitmentView = {
			tx: parent,
			keys,
			toSelfDelay,
			outputMap: {
				htlcs: [],
				htlcOriginalIndices: [],
				toLocal: find(
					buildTaprootToLocalOutput(
						keys.revocationPubkey,
						keys.localDelayedPubkey,
						toSelfDelay,
						undefined,
						'final'
					).output
				),
				toRemote: find(
					buildTaprootToRemoteOutput(other, undefined, 'final').output
				),
				anchorLocal: find(
					buildTaprootAnchorOutput(keys.localDelayedPubkey).output
				),
				anchorRemote: find(buildTaprootAnchorOutput(other).output)
			},
			htlcs: []
		};
		/** What is left of it, with the holder's balance where that is not told. */
		const later = (told: boolean): ILaterCommitment => {
			const rest = parent.outs.filter(
				({ value }, i) => !taken.has(i) && value !== ANCHOR_SATS
			);
			return {
				view,
				holder,
				point,
				later: {
					unknownPayments: Math.max(0, rest.length - (told ? 0 : 1))
				}
			};
		};
		return { view, find, later };
	};

	const { perCommitmentSeed } = finalChannelKeys(
		finalNetworkOf(storage),
		root,
		session.channelKeyIndex
	);
	const ours = read('local', getPerCommitmentPoint(perCommitmentSeed, height));
	if (ours.view.outputMap.anchorLocal !== undefined) return ours.later(!!known);

	const point = finalDataLoss(storage, id)?.point;
	const { view, find, later } = read(
		'remote',
		point ?? remote.firstPerCommitmentPoint
	);
	// The peer's anchor shows that the point is this commitment's.
	const told = view.outputMap.anchorLocal !== undefined;
	const payments = new Map(
		known?.map((htlc) => [htlc.offeredBy + '/' + htlc.id, htlc])
	);
	for (const htlc of told ? payments.values() : []) {
		const offered = htlc.offeredBy === 'peer';
		const tree = paymentTree(view.keys, htlc, offered);
		const amount = htlc.amountMsat / 1000n;
		const index = find(tree.output, Number(amount));
		if (index !== undefined)
			view.htlcs.push(
				paymentView(parent, view.keys, view.toSelfDelay, index, {
					htlc,
					offered,
					tree,
					amount
				})
			);
	}
	return later(told && !!known);
}
