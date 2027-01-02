/**
 * The two ways in which a store is asked for the asset journal of a channel: the
 * whole of it, or what was appended since the head its history was last read at.
 */
import sinon from 'sinon';
import type { SqliteStorage } from '../../../src/lightning/storage/sqlite-storage';

export const JOURNAL_READS = [
	'readAssetSpliceJournal',
	'readAssetSpliceJournalAfter'
] as const;

/** Counts the reads of `stores`, of both kinds. */
export function journalReads(...stores: SqliteStorage[]): {
	count: number;
	restore(): void;
} {
	const stubs: sinon.SinonStub[] = [];
	const reads = {
		count: 0,
		restore: (): void => stubs.forEach((s) => s.restore())
	};
	for (const store of stores)
		for (const name of JOURNAL_READS) {
			const read = store[name].bind(store) as (...a: unknown[]) => unknown;
			stubs.push(
				sinon.stub(store, name).callsFake(((...a: unknown[]) => {
					reads.count++;
					return read(...a);
				}) as never)
			);
		}
	return reads;
}

/** The journal of channel `id` cannot be read, as `message` says, until it is called. */
export function unreadableJournal(
	store: SqliteStorage,
	id: string,
	message: string
): () => void {
	const stubs = JOURNAL_READS.map((name) => {
		const read = store[name].bind(store) as (...a: unknown[]) => unknown;
		return sinon.stub(store, name).callsFake(((...a: unknown[]) => {
			if (a[0] === id) throw new Error(message);
			return read(...a);
		}) as never);
	});
	return () => stubs.forEach((s) => s.restore());
}
