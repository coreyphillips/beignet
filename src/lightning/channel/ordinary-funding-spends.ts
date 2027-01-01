/**
 * What the wallet knows of the transactions that can spend a funding output of
 * an ordinary channel: its splices and closes, the newest commitment of each
 * side, and by their txids those that the peer has revoked. The chain watcher
 * asks the server for them while it has no answer for the funding.
 */
import { payments, Transaction } from 'bitcoinjs-lib';
import { txidToDisplayHex } from '../../utils/identifiers';
import type { IFundingSpends } from '../chain/chain-watcher';
import type { ICommitmentBroadcast } from '../chain/types';
import { buildAnchorOutput, buildToRemoteAnchorOutput } from '../script/anchor';
import {
	buildTaprootAnchorOutput,
	buildTaprootToRemoteOutput
} from '../script/commitment-taproot';
import type { IChannelState } from './channel-state';
import { getPerCommitmentPoint, previousFundingView } from './channel-helpers';
import { buildLocalCommitment } from './commitment-builder';
import { isAnchorChannel, isTaprootChannel } from './types';

/** The part of a channel that this reads. */
export interface IOrdinaryChannel {
	getFullState(): Readonly<IChannelState>;
	getSplicedStateForSigning(): IChannelState | null;
	isFundingKnownOnChain(): boolean;
}

type Outpoint = { txid: string; outputIndex: number };

/** What a row cannot give, as one from an older version, is left out. */
const known = <T>(read: () => T[]): T[] => {
	try {
		return read();
	} catch {
		return [];
	}
};

/**
 * Scripts that every commitment of the peer pays, in whatever state: this
 * side's balance, and the anchors whose keys do not change. An anchor channel
 * has both of its anchors on this side's commitments, too.
 */
function sharedScripts(state: Readonly<IChannelState>): Buffer[] {
	const { paymentBasepoint, fundingPubkey } = state.localBasepoints;
	if (isTaprootChannel(state.channelType))
		return [
			buildTaprootToRemoteOutput(paymentBasepoint).output,
			buildTaprootAnchorOutput(paymentBasepoint).output
		];
	if (isAnchorChannel(state.channelType))
		return [
			buildToRemoteAnchorOutput(paymentBasepoint).script,
			...[fundingPubkey, state.remoteBasepoints?.fundingPubkey].flatMap(
				(key) => (key ? [buildAnchorOutput(key).script] : [])
			)
		];
	return [payments.p2wpkh({ pubkey: paymentBasepoint }).output!];
}

function ownCommitment(view: IChannelState): Transaction {
	const { localPerCommitmentSeed: seed, localCommitmentNumber } = view;
	const point = getPerCommitmentPoint(seed, localCommitmentNumber);
	return buildLocalCommitment(view, point, undefined, true).result.tx;
}

/**
 * For the outputs `at` of one channel. `recorded` is the spend that its monitor
 * has, and `list` gives the txids that the store keeps for a funding.
 */
export function ordinaryFundingSpends(
	channel: IOrdinaryChannel,
	at: readonly Outpoint[],
	recorded: ICommitmentBroadcast | null | undefined,
	list: (funding: string) => Buffer | undefined
): IFundingSpends {
	const state = channel.getFullState();
	const fundings = at.map(({ txid, outputIndex }) => txid + ':' + outputIndex);
	const isOne = ({ txid, outputIndex }: Outpoint): boolean =>
		fundings.includes(txid + ':' + outputIndex);
	const spends = (tx: Transaction): boolean =>
		tx.ins.some(({ hash, index }) =>
			isOne({ txid: txidToDisplayHex(hash), outputIndex: index })
		);
	const { spentOutpoint } = recorded ?? {};
	const record =
		recorded && (!spentOutpoint || isOne(spentOutpoint)) ? recorded : undefined;
	const current =
		!!state.fundingTxid &&
		isOne({
			txid: txidToDisplayHex(state.fundingTxid),
			outputIndex: state.fundingOutputIndex
		});
	return {
		first: () => [
			...(record ? [record.txid] : []),
			...(state.preSpliceSpendWatches ?? [])
				.filter(isOne)
				.map(({ spliceTxid }) => spliceTxid),
			...[
				state.spliceInFlight?.spliceTxHex,
				...(state.unconfirmedSpliceTxs ?? []).map(({ txHex }) => txHex),
				state.lastCooperativeCloseTxHex,
				...(state.externalClose?.transactions ?? []).map(({ txHex }) => txHex)
			]
				.flatMap((hex) => known(() => (hex ? [Transaction.fromHex(hex)] : [])))
				.concat(
					[
						state,
						channel.getSplicedStateForSigning(),
						previousFundingView(state)
					].flatMap((view) => known(() => (view ? [ownCommitment(view)] : []))),
					[...(state.watchtowerRemoteCommitmentTxs?.values() ?? [])]
						.flat()
						.flatMap((raw) => known(() => [Transaction.fromBuffer(raw)]))
				)
				.filter(spends)
				.map((tx) => tx.getId())
		],
		rest: () =>
			Buffer.concat(
				fundings.map((funding) => list(funding) ?? Buffer.alloc(0))
			),
		// The peer waits this side's delay before its own balance is free.
		within: Math.max(1, Math.floor(state.localConfig.toSelfDelay / 2)),
		scripts: () => known(() => sharedScripts(state)),
		inBlock: () =>
			current &&
			channel.isFundingKnownOnChain() &&
			!(state.unconfirmedSpliceTxs ?? []).some(({ txid }) =>
				txid.equals(state.fundingTxid!)
			),
		height: (txid) =>
			record?.txid === txid && record.blockHeight > 0
				? record.blockHeight
				: undefined
	};
}
