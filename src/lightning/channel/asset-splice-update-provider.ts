import type { Transaction } from 'bitcoinjs-lib';
import type { ITaprootAuxLeaf } from '../script/commitment-taproot';
import type { AssetOpenPair } from './asset-opening-provider';
import type { IFinalFundingReference } from './final-splice-candidate';
import type {
	IFinalBalances,
	IFinalCommitmentHtlc,
	IFinalCommitmentView,
	IFinalOpeningTerms
} from './final-opening-commitment';

export interface IAssetUpdateAmount {
	assetId: string;
	units: bigint;
}
export interface IAssetUpdateHtlc extends IFinalCommitmentHtlc {
	allocations: readonly IAssetUpdateAmount[];
}
type Offerer = IAssetUpdateHtlc['offeredBy'];
/**
 * One change of an update round. A version 2 round (#2187 Step 3a, 3.1)
 * carries each add's onion and host record on the change, never on its
 * HTLC, so the secured record keeps neither, and a malformed fail as its
 * own change.
 */
export type AssetUpdateChange =
	| {
			kind: 'add';
			htlc: IAssetUpdateHtlc;
			onion?: Buffer;
			hostRecord?: Buffer;
	  }
	| { kind: 'fulfill'; offeredBy: Offerer; id: bigint; preimage: Buffer }
	| { kind: 'fail'; offeredBy: Offerer; id: bigint; reason: Buffer }
	| {
			kind: 'malformed';
			offeredBy: Offerer;
			id: bigint;
			sha256OfOnion: Buffer;
			failureCode: number;
	  }
	| { kind: 'fee'; feeratePerKw: number };

export interface IAssetUpdateHolderView extends IFinalBalances {
	point: Buffer;
	tx: Transaction;
	keys: IFinalCommitmentView['keys'];
	toSelfDelay: number;
	outputMap: IFinalCommitmentView['outputMap'];
	htlcs: readonly IAssetUpdateHtlc[];
	/** Bitcoin-only input transactions, output indexes and spend leaves before adding the host's asset roots. */
	htlcOutputs: IFinalCommitmentView['htlcs'];
}
export interface IAssetUpdateMemberView {
	/** Canonical display txid:vout. */
	outpoint: string;
	funding: IFinalFundingReference;
	fundingRoot: Buffer;
	fundingProofs: Buffer;
	local: IAssetUpdateHolderView;
	remote: IAssetUpdateHolderView;
}
export interface IAssetUpdateRound {
	walletGeneration?: 5;
	channelId: string;
	localIsInitiator: boolean;
	stateNumber: bigint;
	digest: Buffer;
	priorDigest?: Buffer;
	changes: readonly AssetUpdateChange[];
	terms: IFinalOpeningTerms;
	members: readonly IAssetUpdateMemberView[];
}
export interface IAssetUpdateHolderEvidence {
	toLocal?: ITaprootAuxLeaf;
	toRemote?: ITaprootAuxLeaf;
	htlcs: readonly {
		id: bigint;
		offeredBy: Offerer;
		output: ITaprootAuxLeaf;
		secondLevel: ITaprootAuxLeaf;
	}[];
	/** Proofs for the balances and each enforceable HTLC and second-level spend. */
	proofs: Buffer;
	/** Exact auxiliary commitment_signed TLV 65537 from the counterparty of this holder. */
	htlcSignatures: Buffer;
}
export interface IAssetUpdateMemberEvidence {
	outpoint: string;
	local: IAssetUpdateHolderEvidence;
	remote: IAssetUpdateHolderEvidence;
}
export interface IAssetUpdateSignedMember {
	outpoint: string;
	local: Transaction;
	remote: Transaction;
	localEvidence: IAssetUpdateHolderEvidence;
	remoteEvidence: IAssetUpdateHolderEvidence;
}
/** The peer's exact unsigned commitment on one member, before this device signs it. */
export interface IAssetUpdatePeerMember {
	outpoint: string;
	remote: Transaction;
	remoteEvidence: IAssetUpdateHolderEvidence;
}
export interface IAssetUpdateHtlcSigner {
	signHtlc(
		hash: Buffer,
		point: Buffer,
		htlcBasepoint: Buffer,
		outpoint: string,
		offeredBy: IAssetUpdateHtlc['offeredBy'],
		htlcId: bigint,
		assetId: string
	): Buffer;
}
export interface IAssetSpliceUpdateHost {
	signAssetUpdateViews(round: IAssetUpdateRound): Promise<Buffer>;
	signAssetUpdateHtlcs(
		round: IAssetUpdateRound,
		jointShares: AssetOpenPair<Buffer>,
		signer: IAssetUpdateHtlcSigner
	): Promise<Buffer>;
	verifyAssetUpdateViews(
		round: IAssetUpdateRound,
		jointShares: AssetOpenPair<Buffer>,
		htlcShares: AssetOpenPair<Buffer>
	): Promise<readonly IAssetUpdateMemberEvidence[]>;
	retainAssetUpdateViews(
		round: IAssetUpdateRound,
		members: readonly IAssetUpdateSignedMember[]
	): Promise<void>;
	/**
	 * Retain the peer's commitment on every member before this device releases
	 * its signature for it. The peer can publish that commitment before it
	 * returns its own signatures, so the host must be able to recover its
	 * balance and HTLC outputs from it. Required by the recovery profile.
	 */
	retainAssetUpdatePeerViews?(
		round: IAssetUpdateRound,
		members: readonly IAssetUpdatePeerMember[]
	): Promise<void>;
}
