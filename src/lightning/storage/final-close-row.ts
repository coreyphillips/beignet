/**
 * Where a wallet keeps what the chain shows of a closed final channel: one
 * `metadata` row for each (channel/final-closes.ts).
 */
import type { SqliteStorage } from './sqlite-storage';

export const FINAL_CLOSE_ROWS = 'final-close/';

/** This deep a transaction counts as there to stay, as in the claims of an asset channel. */
export const FINAL_CLOSE_DEPTH = 6;

/** Whether a close of channel `id` is on record with nothing more to come of it, as of the last tip. */
export function finalCloseIsOver(
	store: Pick<SqliteStorage, 'loadMetadata'>,
	id: string
): boolean {
	const row = store.loadMetadata(FINAL_CLOSE_ROWS + id);
	if (!row) return false;
	const { close } = JSON.parse(row) as {
		close?: { end?: { depth: number } };
	};
	return !!close?.end && close.end.depth >= FINAL_CLOSE_DEPTH;
}
