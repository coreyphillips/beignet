/**
 * The commitments of the peer that a final channel's store holds, by txid: of
 * every era, splice and conversion, the revoked ones too.
 */
import { Transaction } from 'bitcoinjs-lib';
import {
	buildAssetOpeningCommitment,
	buildFinalOpeningCommitment
} from '../channel/final-opening-commitment';
import type { ContainedRead } from '../channel/final-resend';
import { txidToDisplayHex } from '../../utils/identifiers';
import { assetOpeningLeaves } from './asset-opening-evidence';
import {
	publishableAssetSpliceEvidence,
	type AssetSpliceExitEvent
} from './asset-splice-exit-proofs';
import { assetEraHistory, inFlightAssetUpdates } from './asset-update-history';
import {
	finalBranchReaders,
	type IFinalBranchReaders,
	type IFinalPeerCommitment
} from './final-branch-readers';
import type { SqliteStorage } from './sqlite-storage';

/** A commitment of the peer as the records of an asset or a conversion have it. */
interface IRecorded {
	remoteCommitment: string;
	remoteRecovery: { remoteBalanceMsat: string };
}

const recorded = (
	height: bigint | string,
	members: readonly IRecorded[]
): IFinalPeerCommitment[] =>
	members.map(({ remoteCommitment, remoteRecovery }) => ({
		tx: Buffer.from(remoteCommitment, 'hex'),
		height: BigInt(height),
		remoteBalanceMsat: BigInt(remoteRecovery.remoteBalanceMsat)
	}));

/** The opening's own state, which no update wrote. */
function ofOpening(
	store: SqliteStorage,
	id: string,
	asset: boolean
): IFinalPeerCommitment {
	const opening = store.loadFinalOpening(id)!;
	const { terms, assetEvidence } = store.loadFinalOpeningSession(id)!;
	const tx = asset
		? buildAssetOpeningCommitment(
				opening,
				terms,
				'remote',
				assetOpeningLeaves(assetEvidence!, 'remote')
		  ).tx
		: buildFinalOpeningCommitment(opening, terms, 'remote');
	return {
		tx: tx.toBuffer(),
		height: 0n,
		remoteBalanceMsat: BigInt(opening.remoteContributionSats) * 1000n
	};
}

function ofEra(
	store: SqliteStorage,
	readers: IFinalBranchReaders,
	id: string,
	era: number
): IFinalPeerCommitment[] {
	const record = era ? readers.finalEraRecords(id)[era - 1] : undefined;
	const asset = record
		? record.type === 'asset'
		: !!store.loadFinalOpeningSession(id)!.assetEvidence;
	const opening = record ? [] : [ofOpening(store, id, asset)];
	if (!asset) {
		const states = readers.loadFinalEraResolutionStates(id, era);
		return [
			...opening,
			...(states ? [...states.revoked, ...states.remote] : [])
		];
	}
	const history = assetEraHistory(store, id, era);
	const rows = record
		? store.loadAssetEraRows(id, record.funding)
		: store.readAssetSpliceJournal<AssetSpliceExitEvent>(id).records;
	return [
		...opening,
		...[...history.states].flatMap(([height, { members }]) =>
			recorded(height, members)
		),
		...[...inFlightAssetUpdates(history)].flatMap(([height, { members }]) =>
			recorded(height, members)
		),
		...publishableAssetSpliceEvidence(rows, id).flatMap((e) =>
			recorded(e.stateNumber, [e.parent, e.candidate])
		)
	];
}

const ofConversions = (
	readers: IFinalBranchReaders,
	id: string
): IFinalPeerCommitment[] =>
	readers
		.finalConversionExits(id)
		.flatMap((e) => recorded(e.stateNumber, [e.parent, e.candidate]));

/** Those that spend one of `outpoints` (`txid:index`), by their txid in display byte order. */
function spending(
	states: readonly IFinalPeerCommitment[],
	outpoints: readonly string[]
): [string, IFinalPeerCommitment][] {
	return states.flatMap((state): [string, IFinalPeerCommitment][] => {
		const tx = Transaction.fromBuffer(state.tx);
		return tx.ins.some(({ hash, index }) =>
			outpoints.includes(txidToDisplayHex(hash) + ':' + index)
		)
			? [[tx.getId(), state]]
			: [];
	});
}

/**
 * The txids of all commitments of the peer on record that spend one of
 * `outpoints`, 32 bytes each: the one that gives the peer the most last, of
 * equal ones the newest.
 */
export function finalPeerCommitments(
	store: SqliteStorage,
	id: string,
	outpoints: readonly string[],
	contained: ContainedRead
): Buffer {
	const readers = finalBranchReaders(store)!;
	const eras = contained(() => readers.finalEraRecords(id).length) ?? 0;
	const found = new Map<string, IFinalPeerCommitment>();
	const read = (states: () => IFinalPeerCommitment[]): void =>
		contained(() => spending(states(), outpoints))?.forEach(([txid, state]) =>
			found.set(txid, state)
		);
	for (let era = 0; era <= eras; era++)
		read(() => ofEra(store, readers, id, era));
	read(() => ofConversions(readers, id));
	const order = [...found].sort(([, a], [, b]) => {
		const more = a.remoteBalanceMsat - b.remoteBalanceMsat;
		return Number(more || a.height - b.height);
	});
	return Buffer.from(order.map(([txid]) => txid).join(''), 'hex');
}

/**
 * The txids of those that the peer can hold unrevoked: its current state and
 * the one in flight. A plain channel's are read without its whole ledger.
 */
export function latestFinalPeerCommitments(
	store: SqliteStorage,
	id: string,
	outpoints: readonly string[]
): string[] {
	const readers = finalBranchReaders(store)!;
	const states = spending(
		[
			...(readers.finalCurrentPeerStates(id) ??
				ofEra(store, readers, id, readers.finalEraRecords(id).length)),
			...ofConversions(readers, id)
		],
		outpoints
	);
	const top = states.reduce((h, [, s]) => (s.height > h ? s.height : h), 0n);
	return states
		.filter(([, { height }]) => height >= top - 1n)
		.map(([txid]) => txid);
}
