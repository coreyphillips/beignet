/**
 * A final channel whose data here is older than its peer's (#2434), as after a
 * disk or a virtual machine was put back to an earlier day. Every commitment
 * that this side could send may be one that it has revoked since, so the
 * channel is marked for good: it signs nothing more, and only the peer can
 * close it. Two things prove it. The peer's channel_reestablish, which shows a
 * secret that only this side's revocation can have given it. And a commitment
 * on the chain that the funding key has signed and the data here does not have
 * (chain/later-commitment.ts): this side stores what it signs before it signs.
 */
import type { BIP32Interface } from 'bip32';
import { isValidPublicKey } from '../crypto/ecdh';
import { MAX_INDEX, generateFromSeed } from '../keys/shachain';
import type { IChannelReestablishMessage } from '../message/channel-reestablish';
import { finalBranchReaders } from './final-branch-readers';
import { finalChannelKeys, finalNetworkOf } from './final-wallet-network';
import type { SqliteStorage } from './sqlite-storage';

/** The `metadata` row that keeps the mark of channel `id`. */
export const finalDataLossKey = (id: string): string => 'final-data-loss/' + id;

/** What it keeps: the peer's per-commitment point of the state that it proved. */
export const finalDataLossRow = (point?: Buffer): string =>
	JSON.stringify(point ? { point: point.toString('hex') } : {});

/** The mark of channel `id`. One of an earlier release is in its ledger alone. */
export function finalDataLoss(
	store: Pick<SqliteStorage, 'loadMetadata'>,
	id: string
): { point?: Buffer } | undefined {
	const row = store.loadMetadata(finalDataLossKey(id));
	if (!row) return undefined;
	const { point } = JSON.parse(row) as { point?: string };
	return point ? { point: Buffer.from(point, 'hex') } : {};
}

/**
 * Whether the data here is known to be older than the peer's, also by this
 * channel_reestablish: it names a revocation of the newest state that this side
 * has, or of a later one, and shows this side's own secret for it. The channel
 * is marked then. A number alone proves nothing.
 */
export function provesFinalDataLoss(
	store: SqliteStorage,
	id: string,
	root: BIP32Interface,
	msg: IChannelReestablishMessage
): boolean {
	const marked = !!finalDataLoss(store, id);
	const session = store.loadFinalOpeningSession(id);
	const readers = finalBranchReaders(store);
	const { nextRevocationNumber: next } = msg;
	if (
		!session ||
		!readers ||
		msg.channelId.toString('hex') !== id ||
		next > MAX_INDEX ||
		next <= readers.finalOwnStates(id).revoked
	)
		return marked;
	const { perCommitmentSeed } = finalChannelKeys(
		finalNetworkOf(store),
		root,
		session.channelKeyIndex
	);
	const secret = generateFromSeed(perCommitmentSeed, MAX_INDEX - next + 1n);
	if (!secret.equals(msg.yourLastPerCommitmentSecret)) return marked;
	const point = msg.myCurrentPerCommitmentPoint;
	readers.markFinalDataLoss(id, isValidPublicKey(point) ? point : undefined);
	return !!finalDataLoss(store, id);
}
