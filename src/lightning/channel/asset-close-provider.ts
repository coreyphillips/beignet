import type { AssetOpenPair } from './asset-opening-provider';

/**
 * The host contract of a cooperative close of an asset channel of the
 * private splice profile (#2226). Pairs are in the channel opener's order:
 * the opener proposes the close and pays its fee.
 */

/** The channel state a close pays out. */
export interface IAssetCloseParent {
	/** The live funding output: its txid in internal byte order. */
	oldOutpoint: { hash: Buffer; index: number };
	stateNumber: bigint;
	/** As an asset splice's: none at state 0. */
	priorDigest?: Buffer;
}

export interface IAssetCloseContext extends IAssetCloseParent {
	channelId: string;
	peer: string;
	/** 32 bytes, the same on both sides, bound to the opener's fresh nonce. */
	attempt: Buffer;
	/** This side opened the channel. */
	isInitiator: boolean;
	walletGeneration: 5;
	/** The device's state now, or nothing once the close cannot go on. */
	currentParent(): IAssetCloseParent | undefined;
}

/** The engine's facts of a close. */
export interface IAssetCloseBitcoin {
	fundingKeys: AssetOpenPair<Buffer>;
	fundingRoot: Buffer;
	fundingSats: bigint;
	/** Whole satoshis of each side's balance, before the fee. */
	balances: AssetOpenPair<bigint>;
	/** Where each side's bitcoin goes: its `shutdown` script. */
	scripts: AssetOpenPair<Buffer>;
	/** The fee the opener pays covers at least this rate over the weight. */
	feeratePerKw: number;
}

/** A close not yet on record, at the channel's last committed state. */
export interface IAssetCloseCheckContext
	extends Omit<IAssetCloseContext, 'attempt' | 'currentParent'> {
	/** Who asks for it: this side, or the peer with its `shutdown`. */
	startedBy: 'local' | 'peer';
}

/** What the engine knows of a close before it is on record. */
export interface IAssetCloseCheckBitcoin
	extends Omit<IAssetCloseBitcoin, 'scripts' | 'feeratePerKw'> {
	/** The peer's is undefined until its `shutdown` is here. */
	scripts: AssetOpenPair<Buffer | undefined>;
	/** What this side would offer now. The opener's layout sets the real one. */
	feeratePerKw: number;
}

/** One output of the closing transaction, in transaction order. */
export interface IAssetCloseOutput {
	owner: 'initiator' | 'acceptor';
	/** `asset` carries units in a taproot output; `bitcoin` pays the owner's `shutdown` script. */
	kind: 'asset' | 'bitcoin';
	valueSats: bigint;
	/** 32 bytes: the owner's asset keys and tree, or the hash of the `shutdown` script. */
	descriptorHash: Buffer;
	/** The units an `asset` output carries. Empty for `bitcoin`. */
	units: readonly { assetId: string; units: bigint }[];
}

export interface IAssetCloseDescription {
	outputs: readonly IAssetCloseOutput[];
	/** The units of each holder at `stateNumber`, from this host's own ledger. */
	parentUnits: readonly {
		assetId: string;
		initiator: bigint;
		acceptor: bigint;
	}[];
}

export interface IAssetCloseFinal {
	layoutDigest: Buffer;
	/** Unsigned: one input, the funding output, with sequence 0xfffffffd, version 2 and locktime 0. */
	transaction: Buffer;
	/** 32 bytes, equal on both sides: the proofs of every asset output. */
	proofDigest: Buffer;
}

export interface IAssetClosePlan {
	/** 32 bytes. Both hosts derive it from the proposals and the layout digest. */
	digest: Buffer;
	/** This side's 64-byte consent to the agreement. */
	consent(): Promise<Buffer>;
	/** This side's asset authorizations, given both consents. */
	authorize(consents: AssetOpenPair<Buffer>): Promise<Buffer>;
	finalize(
		consents: AssetOpenPair<Buffer>,
		authorizations: AssetOpenPair<Buffer>
	): Promise<IAssetCloseFinal>;
}

export interface IAssetCloseReceipt {
	channelId: string;
	peer: string;
	attempt: Buffer;
	/** Lowercase hex: the agreement, the transaction and its proofs. */
	finalDigest: string;
	/** Display order. */
	txid: string;
}

/** The host members of a cooperative close. All but `checkClose` are required for bit 467. */
export interface IAssetCloseHost {
	assetCloseVersion: 1;
	/**
	 * Optional and synchronous. Whether this host can close the channel, asked
	 * before anything of the close is on record: at a local start, and at the
	 * peer's `shutdown` when this side has not started one. A throw refuses it
	 * with its message, and this side's channel stays open. A refused
	 * `shutdown` is asked about again on the next connection or 6 blocks later,
	 * however often the peer sends it. HTLCs, a round or a splice under way can
	 * still change the state and the balances.
	 *
	 * It is also asked at a local start while the peer's close on record waits
	 * for a round, since no address of this side is fixed yet. A throw then
	 * refuses that start alone: the peer's close goes on, to the wallet's own
	 * address.
	 */
	checkClose?(
		ctx: IAssetCloseCheckContext,
		bitcoin: IAssetCloseCheckBitcoin
	): void;
	/**
	 * This side's keys and scripts for its asset outputs, at most 64 KiB. A
	 * throw declines the close, as `describeClose`'s does.
	 */
	proposeClose(
		ctx: IAssetCloseContext,
		bitcoin: IAssetCloseBitcoin
	): Promise<Buffer>;
	/** The whole payout, from both proposals. A throw declines the close. */
	describeClose(
		ctx: IAssetCloseContext,
		proposals: AssetOpenPair<Buffer>,
		bitcoin: IAssetCloseBitcoin
	): Promise<IAssetCloseDescription>;
	prepareClose(
		ctx: IAssetCloseContext,
		proposals: AssetOpenPair<Buffer>,
		bitcoin: IAssetCloseBitcoin,
		layoutDigest: Buffer
	): Promise<IAssetClosePlan>;
	/**
	 * Persist the close's proofs before this side acknowledges or signs it.
	 * From its return the peer may broadcast the transaction at any time, so
	 * the proofs stay at least until `confirmClose` or `abandonClose`.
	 * Idempotent.
	 */
	retainClose(receipt: IAssetCloseReceipt): Promise<void>;
	/**
	 * The transaction is 6 blocks deep: import this side's outputs. Called
	 * again after a restart, and when a reorganisation brings the close back,
	 * so it is idempotent. A throw is tried again at the next block.
	 */
	confirmClose(
		receipt: IAssetCloseReceipt & { transaction: Buffer }
	): Promise<void>;
	/**
	 * Release an attempt that can no longer confirm. While the funding output
	 * is unspent that is one no signature of this side went out for, and never
	 * the last close agreed, which can still be signed. The last one, signed or
	 * not, is named once another transaction, such as a commitment, spent the
	 * funding output 6 blocks deep: at the next block again after a throw, and
	 * no more once this returned. It can come after `confirmClose` too, when a
	 * reorganisation put another transaction in the place of a close that had
	 * confirmed: what the host imported is then gone.
	 *
	 * Nothing that the other transaction's outputs need may go with it, since
	 * the claims of those can come long after. The spender and its depth are
	 * what the wallet's server says, without a proof, and a deeper
	 * reorganisation can bring the close back, which `confirmClose` then names.
	 * A host that lets the close's proofs go loses its units if the close
	 * confirms after all, so it is safest to keep them.
	 *
	 * The attempt is not proposed again until this returns. Idempotent, and may
	 * name an attempt this process never saw.
	 */
	abandonClose(
		ctx: Pick<IAssetCloseReceipt, 'channelId' | 'peer' | 'attempt'>,
		reason: string
	): void | Promise<void>;
}

export function completeAssetCloseHost(host: unknown): host is IAssetCloseHost {
	const h = host as Partial<IAssetCloseHost> | undefined;
	return (
		h?.assetCloseVersion === 1 &&
		(
			[
				'proposeClose',
				'describeClose',
				'prepareClose',
				'retainClose',
				'confirmClose',
				'abandonClose'
			] as const
		).every((m) => typeof h[m] === 'function')
	);
}
