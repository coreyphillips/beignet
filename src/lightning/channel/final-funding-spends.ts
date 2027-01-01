/**
 * What the wallet knows of the transactions that can spend a funding output of
 * a private final channel, as `ordinaryFundingSpends` has it for an ordinary
 * one. The store holds every commitment of the peer, so all of them are known.
 */
import { Transaction } from 'bitcoinjs-lib';
import { txidToDisplayHex } from '../../utils/identifiers';
import type { IFundingSpends } from '../chain/chain-watcher';
import {
	buildTaprootAnchorOutput,
	buildTaprootToRemoteOutput
} from '../script/commitment-taproot';
import { finalBranchReaders } from '../storage/final-branch-readers';
import { finalDataLoss } from '../storage/final-data-loss';
import {
	finalPeerCommitments,
	latestFinalPeerCommitments
} from '../storage/final-peer-commitments';
import type { SqliteStorage } from '../storage/sqlite-storage';
import { channelBasepoints } from './final-opening-commitment';
import { finalEndings, type ContainedRead } from './final-resend';

/**
 * For the outputs `at` of one channel, each as `txid:index`. `close` is the one
 * that is on record.
 */
export function finalFundingSpends(
	store: SqliteStorage,
	id: string,
	at: readonly string[],
	close:
		| { txid: string; height: number; spends: readonly string[] }
		| undefined,
	inBlock: () => boolean,
	contained: ContainedRead
): IFundingSpends | undefined {
	const session = contained(() => store.loadFinalOpeningSession(id));
	const readers = finalBranchReaders(store);
	if (!session || !readers) return undefined;
	const exits = (): string[] =>
		// One whose data is older than its peer's sends none.
		(finalDataLoss(store, id) ? [] : store.loadFinalFundingExits(id))
			.map(({ exit }) => Transaction.fromBuffer(exit))
			.filter(({ ins }) =>
				at.includes(txidToDisplayHex(ins[0].hash) + ':' + ins[0].index)
			)
			.map((tx) => tx.getId());
	const successors = (): string[] =>
		readers
			.finalChannelFundings(id)
			.filter(
				({ parent }) =>
					parent && at.includes(parent.txid + ':' + parent.outputIndex)
			)
			.map(({ txid }) => txid);
	return {
		first: () => [
			...(close?.spends.some((spent) => at.includes(spent))
				? [close.txid]
				: []),
			...at
				.flatMap((outpoint) => finalEndings(store, id, outpoint, contained))
				.map((tx) => tx.getId()),
			...(contained(successors) ?? []),
			...(contained(() => latestFinalPeerCommitments(store, id, at)) ?? []),
			...(contained(exits) ?? [])
		],
		rest: () => finalPeerCommitments(store, id, at, contained),
		// The peer waits this side's delay before its own balance is free.
		within: Math.max(1, Math.floor(session.terms.localToSelfDelay / 2)),
		// Every state that this side has is known by its txid. A later one pays
		// this side's balance and its anchor to the same scripts, too.
		scripts: () => {
			const { paymentBasepoint } = channelBasepoints(
				session.terms.localBasepoints
			);
			return [
				buildTaprootToRemoteOutput(paymentBasepoint, undefined, 'final').output,
				buildTaprootAnchorOutput(paymentBasepoint).output
			];
		},
		inBlock,
		height: (txid) =>
			close?.txid === txid && close.height > 0 ? close.height : undefined
	};
}
