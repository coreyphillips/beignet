/**
 * The txid of every commitment of the peer that this side signed on an
 * ordinary channel, by the funding output that it spends. The channel's row
 * has the transactions only until the peer revokes them, and an old one cannot
 * be built again. By its txid the server can still be asked for it while it
 * has no answer for the funding (chain/close-search.ts).
 *
 * 32 bytes each in display byte order, the oldest first, in chunks that fit
 * one page of the database: however long the list, a save writes one chunk.
 */
import { Transaction } from 'bitcoinjs-lib';
import type Database from 'better-sqlite3';
import type { IChannelState } from '../channel/channel-state';
import { txidToDisplayHex } from '../../utils/identifiers';

const TXID_BYTES = 32;
const CHUNK_BYTES = 120 * TXID_BYTES;
/** 300,000 txids for each funding. The oldest go first. */
const CHUNKS_KEPT = 2500;
export const PEER_COMMITMENT_TXIDS_KEPT =
	(CHUNKS_KEPT * CHUNK_BYTES) / TXID_BYTES;

interface IChunk {
	chunk: number;
	txids: Buffer;
}

interface IPeerCommitment {
	/** `txid:index` of the output that it spends. */
	funding: string;
	txid: Buffer;
}

/** The bytes of a commitment stay the same objects while its row is saved again. */
const read = new WeakMap<Buffer, IPeerCommitment>();

/** The txids of the peer's commitments in a channel's row, by funding, the oldest first. */
export function peerCommitmentTxids(
	state: IChannelState
): Map<string, Buffer[]> {
	const byFunding = new Map<string, Buffer[]>();
	const rows = [...(state.watchtowerRemoteCommitmentTxs?.values() ?? [])];
	for (const raw of rows.flat()) {
		let commitment = read.get(raw);
		if (!commitment) {
			try {
				const tx = Transaction.fromBuffer(raw);
				const { hash, index } = tx.ins[0];
				commitment = {
					funding: `${txidToDisplayHex(hash)}:${index}`,
					txid: tx.getHash().reverse()
				};
			} catch {
				// The row takes these bytes as they are, and so must its save.
				continue;
			}
			read.set(raw, commitment);
		}
		const { funding, txid } = commitment;
		byFunding.set(funding, [...(byFunding.get(funding) ?? []), txid]);
	}
	return byFunding;
}

/** Whether a list has this txid. */
export function hasTxid(txids: Buffer, txid: Buffer): boolean {
	for (let at = 0; at < txids.length; at += TXID_BYTES)
		if (txids.compare(txid, 0, TXID_BYTES, at, at + TXID_BYTES) === 0)
			return true;
	return false;
}

/** The lists in a SQLite database, in statements of the caller's transaction. */
export class PeerCommitmentTxids {
	constructor(
		private readonly statement: (sql: string) => Database.Statement
	) {}

	/** Adds the peer's commitments that a channel's row has and its list does not. */
	add(channelId: string, state: IChannelState): void {
		for (const [funding, txids] of peerCommitmentTxids(state)) {
			// The row has a few of the newest, so that the last chunks tell.
			const last = this.statement(
				'SELECT chunk, txids FROM peer_commitment_txids ' +
					'WHERE channel_id = ? AND funding = ? ORDER BY chunk DESC LIMIT 2'
			).all(channelId, funding) as IChunk[];
			const added = txids.filter(
				(txid) => !last.some((row) => hasTxid(row.txids, txid))
			);
			if (!added.length) continue;
			let { chunk, txids: kept } = last[0] ?? {
				chunk: 0,
				txids: Buffer.alloc(0)
			};
			for (const txid of added) {
				if (kept.length >= CHUNK_BYTES) {
					this.write(channelId, funding, { chunk: chunk++, txids: kept });
					kept = Buffer.alloc(0);
				}
				kept = Buffer.concat([kept, txid]);
			}
			this.write(channelId, funding, { chunk, txids: kept });
			if (chunk >= CHUNKS_KEPT)
				this.statement(
					'DELETE FROM peer_commitment_txids ' +
						'WHERE channel_id = ? AND funding = ? AND chunk <= ?'
				).run(channelId, funding, chunk - CHUNKS_KEPT);
		}
	}

	private write(channelId: string, funding: string, row: IChunk): void {
		// This update in place writes one page more in a save, a replace five.
		this.statement(
			'INSERT INTO peer_commitment_txids ' +
				'(channel_id, funding, chunk, txids) VALUES (?, ?, ?, ?) ' +
				'ON CONFLICT (channel_id, funding, chunk) ' +
				'DO UPDATE SET txids = excluded.txids'
		).run(channelId, funding, row.chunk, row.txids);
	}

	load(channelId: string, funding: string): Buffer {
		const rows = this.statement(
			'SELECT txids FROM peer_commitment_txids ' +
				'WHERE channel_id = ? AND funding = ? ORDER BY chunk'
		).all(channelId, funding) as { txids: Buffer }[];
		return Buffer.concat(rows.map(({ txids }) => txids));
	}

	/** Drops the list of one funding, or all those of a channel. */
	delete(channelId: string, funding?: string): void {
		if (funding === undefined)
			this.statement(
				'DELETE FROM peer_commitment_txids WHERE channel_id = ?'
			).run(channelId);
		else
			this.statement(
				'DELETE FROM peer_commitment_txids ' +
					'WHERE channel_id = ? AND funding = ?'
			).run(channelId, funding);
	}
}
