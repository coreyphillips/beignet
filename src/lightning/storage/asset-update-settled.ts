import {
	roundsOf,
	standsFor,
	storedRound,
	type IAssetUpdateSettled
} from './asset-update-given-up';
import {
	assetUpdateHistory,
	type AssetUpdateEvent,
	type IAssetUpdateSavedHtlc,
	type IAssetUpdateSecured
} from './asset-update-history';
import {
	CUT_RECORD,
	cutsOf,
	type FinalDeviceJournal
} from './final-device-journal';
import type { SqliteStorage } from './sqlite-storage';

/**
 * How many of an asset channel's newest rounds stay whole, the last one that both
 * sides acknowledged included, how many older ones there are before they are
 * closed, and how many one record closes. A module object, so a test can set it.
 */
export const settledRounds = { whole: 2, from: 8, most: 16 };

type Row = AssetUpdateEvent | IAssetUpdateSettled;

/** Each store's records that did not fit the rows they stand for when both were read again. */
const unfit = new WeakMap<SqliteStorage, Set<string>>();

/** The state numbers in what a splice, a switch or a type record wrote: they read those rounds whole. */
function namedStates(value: unknown, out: Set<string>): void {
	if (!value || typeof value !== 'object') return;
	for (const [key, v] of Object.entries(value))
		if (/^(?:state|stateNumber)$/.test(key) && /^[0-9]+$/.test(String(v)))
			out.add(String(v));
		else namedStates(v, out);
}

/**
 * Close the rounds of the channel's asset era after which both sides have
 * acknowledged at least `settledRounds.whole` more, and whose payments have all
 * come to their end (asset-update-given-up.ts). First one record of what stays
 * is appended, in the signer and in the database. Then, by itself, it is read
 * from the files again with the rows it stands for, and compared, and the rows
 * are cut: in the database, and after that in the signer, which has whole what
 * the database has whole. A stop in between leaves more, and the next call goes
 * on. A record that does not have all of its rounds, or cannot be read, stands
 * for nothing: their rows stay, and the log says so. True when there are more
 * rounds to close.
 */
export function settleAssetUpdates(
	store: SqliteStorage,
	journal: FinalDeviceJournal,
	id: string,
	others: () => readonly unknown[],
	log?: (message: string) => void
): boolean {
	const { states, stages, latest, seedHeight } = assetUpdateHistory(store, id);
	const head = store.readAssetSpliceJournal<Row>(id);
	const { records } = head;
	const cut = (at: number): void => {
		let bad = unfit.get(store);
		if (!bad) unfit.set(store, (bad = new Set()));
		const key = id + '/' + at;
		if (bad.has(key) || journal.cutRows(id, at, standsFor)) return;
		bad.add(key);
		log?.(
			`Record ${at} of the asset journal of channel ${id} does not fit the records it stands for: they stay`
		);
	};
	const closed = new Set<string>();
	for (const [i, r] of records.entries()) {
		if (r.kind !== 'asset-update-settled') continue;
		for (const { height } of roundsOf(r)) closed.add(height);
		const cuts = cutsOf(r, i + 1);
		if (
			!cuts.length ||
			cuts.some((n) => (records[n - 1] as unknown) !== CUT_RECORD) ||
			journal.holdsText(id, cuts)
		)
			cut(i + 1);
	}
	const acknowledged = (h: bigint): boolean =>
		stages.has(h + '/local-revoke') && stages.has(h + '/peer-revoke');
	const newest = latest ? BigInt(latest.height) : 0n;
	const last = acknowledged(newest) ? newest : newest - 1n;
	// A payment without an end is in the newest rounds.
	const name = (h: IAssetUpdateSavedHtlc): string => h.offeredBy + '/' + h.id;
	const pending = new Set(
		[...states].flatMap(([h, s]) => (h < last ? [] : s.htlcs.map(name)))
	);
	const due = [...states]
		.filter(
			([h, { kind, height, htlcs }]): boolean =>
				kind === 'asset-update-secured' &&
				h > (seedHeight ?? 0n) &&
				h + BigInt(settledRounds.whole) <= last &&
				!closed.has(height) &&
				!htlcs.some((x) => pending.has(name(x))) &&
				acknowledged(h + 1n) &&
				acknowledged(h + 2n)
		)
		.map(([, { height }]): string => height);
	if (due.length < settledRounds.from) return false;
	const named = new Set<string>();
	for (const r of records)
		if (!r.kind.startsWith('asset-update-')) namedStates(r, named);
	namedStates(others(), named);
	const rows = new Map<string, number[]>(
		due.filter((h) => !named.has(h)).map((h) => [h, []])
	);
	const secured = new Map<string, IAssetUpdateSecured>();
	for (const [i, r] of records.entries()) {
		if (r.kind === 'asset-update-secured') secured.set(r.height, r);
		else if (
			r.kind !== 'asset-update-stage' ||
			/^(?:intent|intent-v2|local-revoke|peer-revoke)$/.test(r.stage)
		)
			continue;
		rows.get(r.height)?.push(i + 1);
	}
	if (rows.size < settledRounds.from) return false;
	const heights = [...rows.keys()].slice(0, settledRounds.most);
	const { sequence } = store.appendAssetSpliceEvent(id, head, {
		kind: 'asset-update-settled',
		id,
		cuts: heights.flatMap((h) => rows.get(h)!),
		rounds: heights.map((h) => storedRound(secured.get(h)!))
	} satisfies IAssetUpdateSettled);
	cut(sequence);
	return rows.size - heights.length >= settledRounds.from;
}
