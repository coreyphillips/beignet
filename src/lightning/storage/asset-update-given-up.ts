import { isDeepStrictEqual } from 'util';
import { Transaction } from 'bitcoinjs-lib';
import type { IAssetSpliceExitBranch } from './asset-splice-exit-proofs';
import { CUT_RECORD, type ICuttingRecord } from './final-device-journal';
import type {
	AssetUpdateEvent,
	IAssetUpdatePeerExit,
	IAssetUpdateSecured
} from './asset-update-history';

/**
 * A round that both sides have given up (#2187), and what of it stays. The
 * peer's commitment of it can come on the chain at any time and has to be
 * punished then: its half stays, with the payments, the digest and the rate,
 * and so do the rows of the round's intent and of both revocations, the peer's
 * secret among them. This side's commitment of it is never claimed once it is
 * revoked, and only an older copy of this wallet can send it: its half goes, but
 * for the txid that it is known by. The stages that led to the two halves go too.
 */
export interface IAssetUpdateGivenUp
	extends Omit<
		IAssetUpdateSecured,
		'kind' | 'members' | 'peerCommitments' | 'localCommitments'
	> {
	kind: 'asset-update-given-up';
	members: (IAssetUpdatePeerExit & { localTxid: string })[];
}
/** A round of the history: whole, or given up. */
export type AssetUpdateState = IAssetUpdateSecured | IAssetUpdateGivenUp;

/** The stages that only the round itself and a peer behind it need. */
export const SIGNING_STAGES: readonly string[] = [
	'offer',
	'peer-offer',
	'local-shares',
	'joint-shares',
	'local-htlcs',
	'verified',
	'peer-exits',
	'local-commits'
];

/** A funding of a round: both halves, or the peer's alone. */
export type AssetUpdateMember = AssetUpdateState['members'][number];
/** Whether this side's half of a member is there. */
export const isWhole = (m: AssetUpdateMember): m is IAssetSpliceExitBranch =>
	'localCommitment' in m;
/** The txid of a holder's commitment of a member. */
export const commitmentTxid = (
	m: AssetUpdateMember,
	holder: 'local' | 'remote'
): string =>
	holder === 'local' && !isWhole(m)
		? m.localTxid
		: Transaction.fromHex(
				holder === 'local' && isWhole(m)
					? m.localCommitment
					: m.remoteCommitment
		  ).getId();

type StoredMember = Omit<IAssetUpdatePeerExit, 'remoteProofs'> & {
	/** The peer's exit proofs in base64, two thirds of their hex. */
	proofs: string;
	localTxid: string;
};
export type IAssetUpdateStoredRound = Omit<
	IAssetUpdateGivenUp,
	'kind' | 'id' | 'members'
> & { members: StoredMember[] };
/** What is kept of given up rounds, in place of the journal's rows `cuts`. */
export interface IAssetUpdateSettled extends ICuttingRecord {
	id: string;
	rounds: IAssetUpdateStoredRound[];
}

/** What is kept of a round. Each member names its funding's bundle as the round does. */
export function storedRound(s: IAssetUpdateSecured): IAssetUpdateStoredRound {
	const { kind, id, members, peerCommitments, localCommitments, ...rest } = s;
	void [kind, id, peerCommitments, localCommitments];
	return {
		...rest,
		members: members.map((m): StoredMember => {
			const {
				localCommitment,
				localProofs,
				localRecovery,
				remoteProofs,
				...peer
			} = m;
			void [localProofs, localRecovery];
			return {
				...peer,
				proofs: Buffer.from(remoteProofs, 'hex').toString('base64'),
				localTxid: Transaction.fromHex(localCommitment).getId()
			};
		})
	};
}

/** The round that was kept so, in the form of the history. */
export function givenUpRound(
	id: string,
	{ members, ...rest }: IAssetUpdateStoredRound
): IAssetUpdateGivenUp {
	return {
		kind: 'asset-update-given-up',
		id,
		...rest,
		members: members.map(({ proofs, ...m }) => ({
			...m,
			remoteProofs: Buffer.from(proofs, 'base64').toString('hex')
		}))
	};
}

/** Whether `round` has all of `s` but this side's half, both ways of its form. */
export function keepsRound(
	round: IAssetUpdateStoredRound,
	s: IAssetUpdateSecured
): boolean {
	return (
		isDeepStrictEqual(storedRound(s), round) &&
		givenUpRound(s.id, round).members.every(
			(m, i): boolean => m.remoteProofs === s.members[i].remoteProofs
		)
	);
}

/** The rounds of a settled record. One that is not in the form it was written in has none, and stands for nothing. */
export function roundsOf(
	record: Partial<IAssetUpdateSettled>
): readonly IAssetUpdateStoredRound[] {
	const rounds: unknown = record.rounds;
	const whole =
		Array.isArray(rounds) &&
		(rounds as (Partial<IAssetUpdateStoredRound> | null)[]).every(
			(r) =>
				/^[1-9][0-9]*$/.test(String(r?.height)) &&
				Array.isArray(r!.members) &&
				r!.members.every((m) => !!m && typeof m.proofs === 'string')
		);
	return whole ? (rounds as IAssetUpdateStoredRound[]) : [];
}

/**
 * Whether `record` may stand for `rows`: the signing stages and the secured state
 * of its rounds, all that it keeps of them compared. In a database that was put
 * back from before, some of the rows can be there and others be cut: the signer
 * cut those after this same comparison, and its word is taken for them.
 */
export function standsFor(
	record: IAssetUpdateSettled,
	rows: readonly unknown[]
): boolean {
	const stored = roundsOf(record);
	const rounds = new Map(stored.map((r) => [r.height, r]));
	const secured = new Set<string>();
	const there = rows.filter((row) => row !== CUT_RECORD) as AssetUpdateEvent[];
	for (const row of there) {
		const round = rounds.get(row.height);
		if (!round || row.id !== record.id || row.digest !== round.digest)
			return false;
		if (row.kind === 'asset-update-secured') {
			if (secured.has(row.height) || !keepsRound(round, row)) return false;
			secured.add(row.height);
		} else if (
			row.kind !== 'asset-update-stage' ||
			!SIGNING_STAGES.includes(row.stage)
		)
			return false;
	}
	return (
		rounds.size > 0 &&
		rounds.size === stored.length &&
		(there.length < rows.length || secured.size === rounds.size)
	);
}
