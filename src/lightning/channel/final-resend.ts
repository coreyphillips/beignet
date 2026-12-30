/**
 * What a final channel under mainnet's rules hands to the server again at each
 * tip until the chain has it: a server can refuse a transaction while blocks
 * are expensive, and forget one that it took.
 */
import { Transaction } from 'bitcoinjs-lib';
import type { SqliteStorage } from '../storage/sqlite-storage';
import {
	channelTypeRecordsOf,
	currentKindOf
} from '../storage/final-channel-type';
import { releasedAssetSpliceFundings } from '../storage/asset-splice-release-replay';
import { finalBranchReaders } from '../storage/final-branch-readers';
import { txidToDisplayHex } from '../../utils/identifiers';

/** What one check of a final channel's funding output showed. */
export interface IFinalFundingRead {
	txid: string;
	outputIndex: number;
	/**
	 * The output's height in the server's unspent list, which leaves out one
	 * that a transaction in its mempool spends. Absent when the list does not
	 * have it or did not answer.
	 */
	unspent?: number;
	/** Whether the script's history has the funding. Absent when none was read. */
	known?: boolean;
	/** What spends the output, at its height, or 0 in the mempool. */
	spentBy?: { txid: string; height: number };
}

/** Runs one read of the store. One that throws is told, and gives undefined. */
export type ContainedRead = <T>(read: () => T) => T | undefined;

const outpointsOf = (tx: Transaction): string[] =>
	tx.ins.map(({ hash, index }) => txidToDisplayHex(hash) + ':' + index);

const outpointOf = (read: IFinalFundingRead): string =>
	read.txid + ':' + read.outputIndex;

/** What a transaction gives back: of two that spend one output, the lower pays more. */
const givenBack = (tx: Transaction): number =>
	tx.outs.reduce((sum, { value }) => sum + value, 0);

/** The exit that was asked for. */
export function requestedExit(store: SqliteStorage, id: string): Transaction[] {
	if (!store.finalOpeningExitRequested(id)) return [];
	const exit = store.loadFinalDaemonOpening(id)?.exitToBroadcast;
	return exit ? [Transaction.fromBuffer(exit)] : [];
}

/** The newest signed close of each side. */
function signedCloses(store: SqliteStorage, id: string): Transaction[] {
	return store
		.finalSimpleCloseTransactions(id, true)
		.map((raw) => Transaction.fromBuffer(raw));
}

/** The opening's funding, while the channel has not moved to another type. */
function openingFunding(store: SqliteStorage, id: string): Transaction[] {
	if (channelTypeRecordsOf(store, id).length) return [];
	const funding = store.loadFinalFundingTransaction(id);
	return funding ? [Transaction.fromBuffer(funding)] : [];
}

/**
 * The conversions among `missing` that the channel moved to. One that it has
 * not moved to yet goes again by its own sender (`candidateAbsent`).
 */
function adoptedConversions(
	store: SqliteStorage,
	id: string,
	missing: ReadonlySet<string>
): Transaction[] {
	const readers = finalBranchReaders(store);
	return [...missing].flatMap((txid) => {
		const found = readers?.conversionOfFunding(id, txid);
		if (
			!found?.transaction ||
			!readers!.conversionRebroadcastState(id, found.digest).adopted
		)
			return [];
		const last = readers!.reconciledConversion(id);
		// Once stuck, it can never confirm.
		return last?.stuck && last.candidate === txid
			? []
			: [Transaction.fromHex(found.transaction)];
	});
}

/** The funded splices of a channel that create `missing`, the newest for each funding that they spend. */
function missingSplices(
	store: SqliteStorage,
	id: string,
	missing: ReadonlySet<string>
): Transaction[] {
	const splices = [
		...(currentKindOf(store, id, 'plain') === 'asset'
			? releasedAssetSpliceFundings(store, id, missing)
			: store.canUpdateFinalCommitments
			? store
					.loadFinalSpliceAttempts(id)
					.filter((a) => a.funded && a.aborted === undefined)
					.map((a) => Transaction.fromHex(a.funded!))
			: []),
		...adoptedConversions(store, id, missing)
	];
	const newest = new Map<string, Transaction>();
	for (const splice of splices)
		for (const parent of outpointsOf(splice)) newest.set(parent, splice);
	return splices.filter(
		(splice) =>
			missing.has(splice.getId()) &&
			outpointsOf(splice).every((parent) => newest.get(parent) === splice)
	);
}

/**
 * The exit that was asked for and the signed closes that spend this funding
 * output: their own outputs show its end where no read of it has an answer.
 */
export function finalEndings(
	store: SqliteStorage,
	id: string,
	outpoint: string,
	contained: ContainedRead
): Transaction[] {
	return [
		...(contained(() => requestedExit(store, id)) ?? []),
		...(contained(() => signedCloses(store, id)) ?? [])
	].filter((tx) => outpointsOf(tx).includes(outpoint));
}

/**
 * What goes to the server after the checks `reads` of a channel's fundings at
 * one tip, in the order to send it.
 *
 * An exit or a signed close goes unless a read shows its funding spent in a
 * block, or the server has that very transaction. A read with no answer holds
 * neither back, since the server refuses an input that is spent. An opening's
 * funding and a splice go only where a history leaves them out, a splice only
 * while its parent is unspent and has no exit or close of its own.
 */
export function finalResends(
	store: SqliteStorage,
	id: string,
	reads: readonly IFinalFundingRead[],
	contained: ContainedRead
): Buffer[] {
	const exits = contained(() => requestedExit(store, id));
	const closes = contained(() => signedCloses(store, id));
	const goes: Transaction[] = [];
	const missing = new Set(
		reads
			.filter((r) => r.known === false && r.unspent === undefined)
			.map((r) => r.txid)
	);
	if (missing.size) {
		goes.push(
			...(contained(() => openingFunding(store, id)) ?? []).filter((tx) =>
				missing.has(tx.getId())
			)
		);
		const ended = new Set(
			[...(exits ?? []), ...(closes ?? [])].flatMap(outpointsOf)
		);
		const listed = new Set(
			reads.filter((r) => r.unspent !== undefined).map(outpointOf)
		);
		// An exit or a close that cannot be read may be the parent's.
		const splices =
			exits && closes && contained(() => missingSplices(store, id, missing));
		for (const splice of splices ?? []) {
			const parents = outpointsOf(splice);
			if (
				parents.some((o) => listed.has(o)) &&
				!parents.some((o) => ended.has(o))
			)
				goes.push(splice);
		}
	}
	for (const read of reads) {
		const { spentBy } = read;
		if (spentBy && spentBy.height > 0) continue;
		const spends = (tx: Transaction): boolean =>
			outpointsOf(tx).includes(outpointOf(read));
		const here = (closes ?? []).filter(spends);
		const least = Math.min(...here.map(givenBack));
		const best = here.find((tx) => givenBack(tx) === least);
		const has = here.find((tx) => tx.getId() === spentBy?.txid);
		if (best && !(has && givenBack(has) === least)) goes.push(best);
		goes.push(
			...(exits ?? []).filter(
				(tx) => spends(tx) && tx.getId() !== spentBy?.txid
			)
		);
	}
	return goes.map((tx) => tx.toBuffer());
}
